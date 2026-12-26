'use strict';

/**
 * 验收测试：商品新鲜度/丰富度、价格保护、佣金预估与实际校验。
 * 覆盖：
 * 1) 门店实时套餐搜索：按门店聚合、套餐按预计到手价排序、缓存、异常降级；
 * 2) 价格保护默认开启 + 预计到手价字段；
 * 3) 热门城市高频刷新目标 + 本地场景配额提升；
 * 4) 佣金预估与实际差异审计 + 订单展示口径。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const liveStoreSearch = require('../src/services/liveStoreSearch');
const cityCatalog = require('../src/services/cityCatalog');
const catalog = require('../src/services/catalog');
const configSvc = require('../src/services/config');
const ordersSvc = require('../src/services/orders');
const commAudit = require('../src/services/commissionAudit');
const dailyRefresh = require('../src/services/dailyRefresh');
const jobs = require('../src/jobs');
const { DEFAULT_CONFIG } = require('../src/domain/commission');

function jsonResponse(payload) {
  return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
}

function rawCoupon(over = {}) {
  const detail = Object.assign({
    name: '双人火锅套餐', sellPrice: 120, originalPrice: 168, platform: 2, bizLine: 1,
    saleStatus: true, categoryName: '美食', saleVolume: '100', specification: '2人餐'
  }, over.detail || {});
  const poi = Object.assign({
    poiId: over.poiId || 'poi1', poiName: over.poiName || '测试火锅店', poiAddress: '南京市玄武区测试路1号', deliveryDistance: 800
  }, over.poi || {});
  return {
    productViewSign: over.sign || 'sign-1',
    couponPackDetail: detail,
    deliverablePoiInfo: poi,
    brandInfo: { brandName: over.brand || '测试品牌' },
    commissionInfo: { commissionPercent: 800, commission: 9.6 }
  };
}

function fakeCtx(fetchImpl) {
  const channel = {
    key: 'meituan', status: 'connected', guideOnly: false, type: 'direct',
    config: { appKey: 'ak_test', secret: 'sk_test', sid: 'sid_test', couponPlatform: 2 }
  };
  return {
    config: { liveChannelCalls: true },
    fetchImpl,
    store: {
      get: async (col) => (col === 'channels' ? channel : null),
      list: async (col) => (col === 'channels' ? [channel] : []),
      insert: async () => null,
      update: async () => null,
      bulkUpsert: async () => ({ upserted: 1, skipped: 0 }),
      transaction: async (fn) => fn({ get: async () => null, update: async () => null })
    }
  };
}

test('门店套餐聚合：按门店分组，组内套餐按预计到手价从低到高排序', () => {
  const views = [
    { id: 'a1', storeId: 's1', storeName: '甲火锅', storeAddr: 'A路', brand: '甲', platform: '美团', price: 120, estimateBeans: 500, title: '三人餐', pending: false },
    { id: 'a2', storeId: 's1', storeName: '甲火锅', storeAddr: 'A路', brand: '甲', platform: '美团', price: 80, estimateBeans: 1000, title: '双人餐', pending: false },
    { id: 'b1', storeId: 's2', storeName: '乙烤肉', storeAddr: 'B路', brand: '乙', platform: '美团', price: 99, estimateBeans: 300, title: '烤肉套餐', pending: false }
  ];
  const groups = liveStoreSearch.buildStoreGroups(views);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].storeName, '甲火锅', '最低到手价更低的门店排前');
  assert.equal(groups[0].packageCount, 2);
  assert.equal(groups[0].packages[0].id, 'a2', '同店双人餐到手约70元，排在三人餐115元前');
  assert.equal(groups[0].packages[1].id, 'a1');
  assert.equal(groups[0].lowestFinalPrice, '70.00');
  assert.equal(groups[1].packages[0].finalPrice, '96.00');
});

test('门店实时搜索：实时查询美团套餐、按城市+关键词缓存、上游异常时优雅降级', async () => {
  let calls = 0;
  const fetchImpl = async (url, init) => {
    calls += 1;
    const body = JSON.parse(init.body || '{}');
    assert.equal(body.platform, 2, '团购搜索查询到店平台');
    assert.equal(body.searchText, '测试火锅');
    assert.equal(body.cityId, cityCatalog.findCity('南京市').cityId);
    assert.equal(body.bizLine, undefined, '不限定业务线，覆盖该店全部到店套餐');
    return jsonResponse({ code: 0, data: [rawCoupon()] });
  };
  const ctx = fakeCtx(fetchImpl);
  const opts = { endpoint: 'https://mock.meituan.test/cps_open/common/api/v1/query_order', fetchImpl };
  const r1 = await cityCatalog.searchCityLive(ctx, '南京市', '测试火锅', { ...opts, scene: 'groupbuy' });
  assert.equal(r1.ok, true);
  assert.equal(r1.items.length, 1);
  assert.equal(r1.items[0].storeId, 'poi1');
  assert.equal(r1.items[0].priceCents, 12000);
  assert.equal(r1.items[0].scene, 'groupbuy');
  const r2 = await cityCatalog.searchCityLive(ctx, '南京市', '测试火锅', { ...opts, scene: 'groupbuy' });
  assert.equal(r2.cached, true, '20分钟内相同关键词+城市命中缓存');
  assert.equal(r2.items.length, 1, '缓存命中仍返回门店套餐供聚合展示');
  assert.equal(calls, 1, '缓存命中不得重复请求上游');
  // 上游异常降级（不抛出；searchProducts 仍可返回本地结果）
  const failCtx = fakeCtx(async () => { throw new Error('upstream down'); });
  const fail = await cityCatalog.searchCityLive(failCtx, '南京市', '异常门店', { ...opts, fetchImpl: async () => { throw new Error('upstream down'); }, scene: 'groupbuy' });
  assert.equal(fail.ok, false);
  assert.deepEqual(fail.items, []);
});

test('价格保护：默认开启；平台到手价低于美团会员基准才可推荐；用户视图返回预计到手价与说明', () => {
  const policy = configSvc.normalizeProductPolicy(null, undefined);
  assert.equal(policy.meituanPriceGuardEnabled, true, '价格保护默认开启');
  const p = {
    id: 'm1', scene: 'groupbuy', channelKey: 'meituan', channelType: 'direct', platform: '美团',
    title: '双人套餐', priceCents: 10000, origPriceCents: 12800, couponCents: 2800,
    cGrossCents: 1000, feeRateBps: 0, otherDeductCents: 0, netCCents: 1000, status: 'active', updatedAt: Date.now()
  };
  const user = { id: 'u1', role: 'user', level: 1, opened: true, status: 'active' };
  const channels = { meituan: { key: 'meituan', type: 'direct', status: 'connected', shortName: '美团' } };
  const viewFail = catalog.userProductView(p, { user, config: DEFAULT_CONFIG, channels, policy, nowMs: Date.now() });
  // 佣金10元，自购45%=450金豆(¥4.50)，到手95.50 > 会员基准95.00 → 不推荐
  assert.equal(Number(viewFail.finalPrice), 95.5);
  assert.equal(viewFail.priceVerdict, 'fail');
  assert.equal(viewFail.recommendable, false);
  assert.match(viewFail.priceNote, /预计到手价/);
  // 佣金20元，自购900金豆(¥9.00)，到手91.00 < 95.00 → 可推荐
  const viewPass = catalog.userProductView({ ...p, id: 'm2', cGrossCents: 2000, netCCents: 2000 }, { user, config: DEFAULT_CONFIG, channels, policy, nowMs: Date.now() });
  assert.equal(Number(viewPass.finalPrice), 91);
  assert.equal(viewPass.priceVerdict, 'pass');
  assert.equal(viewPass.recommendable, true);
});

test('刷新与丰富度：热门城市45分钟高频刷新目标、每日轮转城市数提升、场景配额提升', async () => {
  assert.ok(dailyRefresh.HOT_CITY_REFRESH_LIST.includes('南京市'));
  assert.ok(dailyRefresh.HOT_CITY_REFRESH_LIST.length >= 10);
  const dry = await dailyRefresh.refreshHotCities({}, { dryRun: true });
  assert.ok(dry.targets.includes('北京市'));
  assert.equal(typeof jobs.jobHotCityRefresh, 'function', '热门城市刷新任务已注册导出');
  assert.equal(jobs.jobHotCityRefresh.name, 'jobHotCityRefresh');
  // 场景配额相较旧值提升
  assert.ok(catalog.SYNC_LIGHT_QUOTA.groupbuy > 540);
  assert.ok(catalog.SYNC_LIGHT_QUOTA.waimai > 400);
  assert.ok(catalog.SYNC_LIGHT_QUOTA.instant > 260);
  assert.ok(catalog.SYNC_LIGHT_LOCAL_LIMITS.groupbuy > 820);
  assert.ok(catalog.SYNC_LIGHT_LOCAL_LIMITS.hotel > 380);
  // 客户端搜索页已接入门店套餐分组与价格说明
  const root = path.resolve(__dirname, '../../cps-miniprogram');
  const searchWxml = fs.readFileSync(path.join(root, 'pages/search/search.wxml'), 'utf8');
  assert.match(searchWxml, /门店套餐 · 按预计到手价从低到高/);
  const productWxml = fs.readFileSync(path.join(root, 'pages/product/product.wxml'), 'utf8');
  assert.match(productWxml, /预计到手/);
  assert.match(productWxml, /以美团下单页为准/);
});

test('佣金准确性：预估与实际差异审计、严重差异降权、订单展示区分预计/实际', async () => {
  const severe = commAudit.evaluateCommissionDiff({ estimatedNetCents: 1000, actualNetCents: 500 });
  assert.equal(severe.severe, true);
  assert.equal(severe.level, 'severe');
  assert.equal(severe.diffCents, -500);
  const notice = commAudit.evaluateCommissionDiff({ estimatedNetCents: 1000, actualNetCents: 850 });
  assert.equal(notice.level, 'notice');
  assert.equal(notice.severe, false);
  const ok = commAudit.evaluateCommissionDiff({ estimatedNetCents: 1000, actualNetCents: 980 });
  assert.equal(ok.level, 'ok');
  // 严重差异自动降权商品
  let patched = null;
  const tx = {
    get: async () => ({ id: 'p1', sortWeight: 100, _v: 1 }),
    update: async (col, id, patch) => { patched = { col, id, patch }; }
  };
  const flagged = await commAudit.flagProductCommissionRisk(tx, 'p1', severe);
  assert.equal(flagged, true);
  assert.equal(patched.col, 'products');
  assert.equal(patched.patch.commissionRisk, 'severe');
  assert.equal(patched.patch.sortWeight, 70);
  // 订单视图区分预计与实际
  const baseOrder = {
    id: 'o1', orderNo: 'N1', status: 'paid', buyerId: 'u1', productId: 'p1', productTitle: '双人套餐',
    platform: '美团', payAmountCents: 10000, createdAt: Date.now(), attribution: {}, netCCents: 1000,
    commissionSnapshot: { buyerSelfCents: 200 }, commissionSource: 'actual'
  };
  const actualView = ordersSvc.userOrderView(baseOrder, { id: 'u1', role: 'user' });
  assert.equal(actualView.rewardBasis, 'actual');
  assert.match(actualView.rewardNote, /实际佣金/);
  const estView = ordersSvc.userOrderView({ ...baseOrder, commissionSource: 'estimated' }, { id: 'u1', role: 'user' });
  assert.equal(estView.rewardBasis, 'estimated');
  assert.match(estView.rewardNote, /最终结算/);
  const ordersJs = fs.readFileSync(path.resolve(__dirname, '../../cps-miniprogram/pages/orders/orders.js'), 'utf8');
  assert.match(ordersJs, /按渠道实际佣金核算/);
  assert.match(ordersJs, /预计返现/);
});
