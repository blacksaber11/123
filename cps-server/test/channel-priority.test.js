'use strict';

/**
 * 渠道优先级强约束回归：
 * - 同款商品存在直连渠道时，直连优先（即使聚推客佣金更高）
 * - 同层级渠道之间取净佣金最高者
 * - 不同平台、不同门店不算同款（渠道隔离）
 * - 列表/搜索读取时强制选源；直连下架后聚推客可兜底
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const channelPriority = require('../src/services/channelPriority');
const catalog = require('../src/services/catalog');

process.env.HTTP_LOG = '0';
process.env.JOBS_ENABLED = 'false';

test('渠道优先级：直连优先、同层净佣金最高、平台/门店隔离', () => {
  const channels = {
    jd: { key: 'jd', type: 'direct', status: 'connected' },
    taobao: { key: 'taobao', type: 'direct', status: 'connected' },
    jutuike: { key: 'jutuike', type: 'aggregator', status: 'connected' }
  };
  const directLow = { id: 'jd_low', channelKey: 'jd', channelType: 'direct', platform: '京东', scene: 'ec', title: '测试同款蓝牙耳机', netCCents: 500, cGrossCents: 500, updatedAt: 1 };
  const directHigh = { id: 'jd_high', channelKey: 'jd', channelType: 'direct', platform: '京东', scene: 'ec', title: '测试同款蓝牙耳机', netCCents: 900, cGrossCents: 900, updatedAt: 2 };
  const aggVeryHigh = { id: 'jtk_high', channelKey: 'jutuike', channelType: 'aggregator', platform: '京东', scene: 'ec', title: '测试同款蓝牙耳机', netCCents: 5000, cGrossCents: 5000, updatedAt: 3 };
  const tbSameTitle = { id: 'tb_same', channelKey: 'taobao', channelType: 'direct', platform: '淘宝', scene: 'ec', title: '测试同款蓝牙耳机', netCCents: 8000, updatedAt: 4 };
  const storeA = { id: 'mt_a', channelKey: 'jutuike', channelType: 'aggregator', platform: '美团', scene: 'groupbuy', title: '双人火锅套餐', storeName: 'A店', netCCents: 500 };
  const storeB = { id: 'mt_b', channelKey: 'meituan', channelType: 'direct', platform: '美团', scene: 'groupbuy', title: '双人火锅套餐', storeName: 'B店', netCCents: 600 };

  // 直连即使佣金低也压过聚推客；不跨平台合并淘宝同名商品
  let out = channelPriority.selectBestOffers([aggVeryHigh, directLow, tbSameTitle], channels);
  assert.equal(out.find(p => p.channelKey === 'jutuike'), undefined, '直连同款存在时聚推客不应展示');
  const ecWinners = out.map(p => p.id);
  assert.ok(ecWinners.includes('jd_low'));
  assert.ok(ecWinners.includes('tb_same'), '不同平台不合并');
  // 两个直连同款取净佣金更高的
  out = channelPriority.selectBestOffers([directLow, directHigh, aggVeryHigh], channels);
  assert.equal(out.length, 1);
  assert.equal(out[0].id, 'jd_high');
  // 只有聚合渠道时，取净佣金最高的聚合商品
  const aggLow = { ...aggVeryHigh, id: 'jtk_low', netCCents: 300, cGrossCents: 300 };
  out = channelPriority.selectBestOffers([aggLow, aggVeryHigh], channels);
  assert.equal(out.length, 1);
  assert.equal(out[0].id, 'jtk_high');
  // 不同门店不算同款，不互相覆盖（渠道隔离）
  out = channelPriority.selectBestOffers([storeA, storeB], channels);
  assert.equal(out.length, 2);
  // 城市维度可选隔离（跨城市落库巡检用）
  const mtCity1 = { ...storeB, id: 'mt_c1', channelKey: 'jutuike', channelType: 'aggregator', city: '南京市', netCCents: 999 };
  const mtCity2 = { ...storeB, id: 'mt_c2', channelKey: 'meituan', city: '苏州市' };
  out = channelPriority.selectBestOffers([mtCity1, mtCity2], channels, { includeCity: true });
  assert.equal(out.length, 2, 'includeCity 时不同城市副本不合并');
});

test('同款选源：用户到手价最低优先（同价再比券/直连/净佣金）', () => {
  const channels = {
    jd: { key: 'jd', type: 'direct', status: 'connected' },
    jutuike: { key: 'jutuike', type: 'aggregator', status: 'connected' }
  };
  const base = { channelType: 'direct', platform: '京东', scene: 'ec', title: '同款到手价测试耳机', origPriceCents: 12000, netCCents: 500, cGrossCents: 500 };
  const direct = { ...base, id: 'jd_1', channelKey: 'jd', priceCents: 10000, couponCents: 1000 };
  const aggCheaper = { ...base, id: 'jtk_1', channelKey: 'jutuike', channelType: 'aggregator', priceCents: 9000, couponCents: 1000, netCCents: 300 };
  const aggPricier = { ...base, id: 'jtk_2', channelKey: 'jutuike', channelType: 'aggregator', priceCents: 12000, couponCents: 1000, netCCents: 9000 };
  // 用户到手价更低的渠道优先（即使它是聚推客、佣金更低）
  let out = channelPriority.selectBestOffers([direct, aggCheaper], channels);
  assert.equal(out.length, 1);
  assert.equal(out[0].id, 'jtk_1', '用户到手价更低的渠道应优先');
  // 到手价更高的聚合商品不能压过直连
  out = channelPriority.selectBestOffers([direct, aggPricier], channels);
  assert.equal(out[0].id, 'jd_1');
  // 同价下券更高优先
  const aggBigCoupon = { ...aggCheaper, id: 'jtk_3', priceCents: 10000, couponCents: 2000 };
  out = channelPriority.selectBestOffers([direct, aggBigCoupon], channels);
  assert.equal(out[0].id, 'jtk_3', '同价下优惠券更高的渠道应优先');
  // 价格与券一致：直连优先，同层再取净佣金最高
  const aggSame = { ...aggCheaper, id: 'jtk_4', priceCents: 10000, couponCents: 1000, netCCents: 9000 };
  out = channelPriority.selectBestOffers([direct, aggSame], channels);
  assert.equal(out[0].id, 'jd_1', '同价同券时直连优先');
});

test('目录与搜索接口读取时强制执行渠道优先级：直连下架后聚推客可兜底', async (t) => {
  const app = await createApp({
    NODE_ENV: 'test', DB_DRIVER: 'file', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'cps-chan-prio-')),
    HOST: '127.0.0.1', PORT: '0', APP_SECRET: 'test-app-secret-0123456789abcdef',
    SEED_ADMIN_USERNAME: 'admin', SEED_ADMIN_PASSWORD: '123456', REQUIRE_SIGNED_WRITES: 'true', COOKIE_SECURE: 'false',
    RATE_LIMIT_GLOBAL: '200000', RATE_LIMIT_LOGIN: '2000', RATE_LIMIT_USER_WRITE: '50000', RATE_LIMIT_ADMIN_WRITE: '50000',
    RATE_LIMIT_ORDER_PLACE: '5000', RATE_LIMIT_EXCHANGE: '5000', RATE_LIMIT_WITHDRAW: '5000', RATE_LIMIT_REFUND: '5000'
  });
  await app.listen(0, '127.0.0.1');
  t.after(async () => { await app.close(); });
  const ctx = app.ctx;
  for (const key of ['jd', 'jutuike', 'taobao']) {
    const ch = await ctx.store.get('channels', key);
    if (!ch) continue;
    if (ch.status !== 'connected') await ctx.store.update('channels', key, { status: 'connected', guideOnly: false, updatedAt: Date.now() }, { expectedVersion: ch._v });
  }
  const now = Date.now();
  const base = {
    status: 'active', scene: 'ec', platform: '京东', channelType: 'direct', spec: '', origPriceCents: 12000,
    priceCents: 10000, couponCents: 2000, feeRateBps: 0, otherDeductCents: 0, tags: ['精选'], city: '',
    imageUrl: '', category: '数码', spuKey: '', updatedAt: now, createdAt: now
  };
  await ctx.store.insert('products', 'jd_prio_direct', { ...base, id: 'jd_prio_direct', channelKey: 'jd', title: '优先级测试智能手表', cGrossCents: 500, netCCents: 500 });
  await ctx.store.insert('products', 'jutuike_prio_agg', { ...base, id: 'jutuike_prio_agg', channelKey: 'jutuike', channelType: 'aggregator', title: '优先级测试智能手表', cGrossCents: 3000, netCCents: 3000, ecSource: 'jutuike', goodsSource: 'jd' });

  // 直连同款解析：详情/转链若指向聚推客同款，应切换到直连同款
  channelPriority.clearPreferredCache();
  const chMap = channelPriority.buildChannelMap(await ctx.store.list('channels'));
  const aggProd = await ctx.store.get('products', 'jutuike_prio_agg');
  const preferred = await channelPriority.findPreferredProduct(ctx, aggProd, chMap);
  assert.equal(preferred.id, 'jd_prio_direct');
  catalog.clearCatalogCaches(ctx);
  const detail = await catalog.getProductPublic(ctx, null, 'jutuike_prio_agg');
  assert.equal(detail.id, 'jd_prio_direct', '聚推客同款详情应切换到直连同款');

  catalog.clearCatalogCaches(ctx);
  let res = await catalog.listProductsPublic(ctx, null, { scene: 'ec', pageSize: 100, sort: 'default' });
  let hits = (res.items || []).filter(x => String(x.title).includes('优先级测试智能手表'));
  assert.equal(hits.length, 1, '同款只应展示一个');
  assert.equal(hits[0].id, 'jd_prio_direct', '即使聚推客佣金更高，直连同款也必须优先');

  // 搜索同样强制执行
  res = await catalog.listProductsPublic(ctx, null, { keyword: '优先级测试智能手表', scene: 'ec', pageSize: 100, sort: 'relevance' });
  hits = (res.items || []).filter(x => String(x.title).includes('优先级测试智能手表'));
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, 'jd_prio_direct');

  // 直连商品下架后，聚推客同款可兜底展示
  const direct = await ctx.store.get('products', 'jd_prio_direct');
  await ctx.store.update('products', 'jd_prio_direct', { status: 'offline', offlineReason: 'test', updatedAt: now + 1 }, { expectedVersion: direct._v });
  channelPriority.clearPreferredCache();
  catalog.clearCatalogCaches(ctx);
  res = await catalog.listProductsPublic(ctx, null, { scene: 'ec', pageSize: 100, sort: 'default' });
  hits = (res.items || []).filter(x => String(x.title).includes('优先级测试智能手表'));
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, 'jutuike_prio_agg');
});
