'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const cityCatalog = require('../src/services/cityCatalog');
const productPatrol = require('../src/services/productPatrol');
const jobs = require('../src/jobs');

process.env.HTTP_LOG = '0';
process.env.JOBS_ENABLED = 'false';

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'cps-product-patrol-')); }

function jsonResponse(obj) {
  return {
    ok: true, status: 200,
    json: async () => obj,
    text: async () => JSON.stringify(obj)
  };
}

function productDoc(extra = {}) {
  const now = Date.now();
  return {
    scene: 'ec', platform: '京东', channelType: 'direct', channelKey: 'jd',
    title: '京东测试商品', spec: '测试规格', priceCents: 6900, origPriceCents: 9900, couponCents: 3000,
    cGrossCents: 690, feeRateBps: 1000, netCCents: 621, status: 'active', pending: false,
    createdAt: now, updatedAt: now, ...extra
  };
}

test('商品一致性/最低价巡检：同渠道调价更新、失效下架、同款最低价标注、缺失品类补拉（受 LIVE_CHANNEL_CALLS 控制）', async () => {
  const app = await createApp({
    NODE_ENV: 'test', DB_DRIVER: 'file', DATA_DIR: tmpDir(), HOST: '127.0.0.1', PORT: '0',
    APP_SECRET: 'test-app-secret-0123456789abcdef', SEED_ADMIN_USERNAME: 'admin', SEED_ADMIN_PASSWORD: '123456',
    REQUIRE_SIGNED_WRITES: 'true', COOKIE_SECURE: 'false',
    LIVE_CHANNEL_CALLS: 'true',
    RATE_LIMIT_GLOBAL: '200000', RATE_LIMIT_LOGIN: '2000', RATE_LIMIT_USER_WRITE: '50000', RATE_LIMIT_ADMIN_WRITE: '50000',
    RATE_LIMIT_ORDER_PLACE: '5000', RATE_LIMIT_EXCHANGE: '5000', RATE_LIMIT_WITHDRAW: '5000', RATE_LIMIT_REFUND: '5000'
  });
  try {
    const ctx = app.ctx;
    ctx.config.liveChannelCalls = true;
    await ctx.store.update('channels', 'jd', { status: 'connected' });
    const now = Date.now();
    // 1) 同渠道重新拉取：JD 100001 价格由 69.00 → 59.90；JD 100002 上游返回空（查无商品）→ offline
    await ctx.store.insert('products', 'p_jd_price', productDoc({
      id: 'p_jd_price', title: '京东测试商品', platformItemId: '100001', itemId: '100001',
      priceCents: 6900, origPriceCents: 9900, couponCents: 3000,
      city: '南京市', createdAt: now - 5000, updatedAt: now - 5000
    }));
    await ctx.store.insert('products', 'p_jd_offline', productDoc({
      id: 'p_jd_offline', title: '京东下架测试商品', platformItemId: '100002', itemId: '100002',
      priceCents: 3000, origPriceCents: 3900, couponCents: 900,
      createdAt: now - 4000, updatedAt: now - 4000
    }));
    // 加密令牌 ID（真实平台商品 ID 缺失）：实时查询返回 unsupported，巡检必须跳过而不是误下架
    await ctx.store.insert('products', 'p_jd_token', productDoc({
      id: 'p_jd_token', title: '京东令牌ID测试商品', platformItemId: '', itemId: 'JD_ENCRYPTED_TOKEN_XYZ',
      priceCents: 5000, origPriceCents: 6000, couponCents: 1000,
      createdAt: now - 4500, updatedAt: now - 4500
    }));
    // 2) 同款映射：两个实际候选，最低价应为 p_map_b（4000）
    await ctx.store.insert('products', 'p_map_a', productDoc({
      id: 'p_map_a', title: '同款商品A', platform: '唯品会', channelKey: 'vipshop', scene: 'ec',
      priceCents: 5000, origPriceCents: 6000, couponCents: 1000, createdAt: now - 3000, updatedAt: now - 3000
    }));
    await ctx.store.insert('products', 'p_map_b', productDoc({
      id: 'p_map_b', title: '同款商品B', platform: '唯品会', channelKey: 'vipshop', scene: 'ec',
      priceCents: 4000, origPriceCents: 5000, couponCents: 1000, createdAt: now - 2000, updatedAt: now - 2000
    }));
    await ctx.store.insert('same_product_maps', 'map_test_1', {
      id: 'map_test_1', name: '同款测试', status: 'active',
      items: [{ platform: '唯品会', productId: 'p_map_a' }, { platform: '唯品会', productId: 'p_map_b' }],
      createdAt: now, updatedAt: now
    });
    // 3) 缺失品类/城市：南京市仅到店有商品，酒店/门票/外卖/闪购应判定缺失并触发补拉
    await ctx.store.insert('city_catalogs', '南京市', {
      id: '南京市', city: '南京市', count: 10, richVersion: 5, syncedAt: now - 3600000
    });
    await ctx.store.insert('products', 'p_nj_groupbuy', productDoc({
      id: 'p_nj_groupbuy', title: '南京到店套餐', platform: '美团', channelKey: 'meituan', scene: 'groupbuy',
      city: '南京市', createdAt: now - 1000, updatedAt: now - 1000
    }));

    const upstreamCalls = [];
    const fetchImpl = async (url, options = {}) => {
      const params = new URLSearchParams(String(options.body || ''));
      const method = params.get('method') || '';
      upstreamCalls.push(method);
      if (method === 'jd.union.open.goods.query') {
        const pj = JSON.parse(params.get('360buy_param_json') || '{}');
        const skuId = String((pj.goodsReq && pj.goodsReq.skuIds && pj.goodsReq.skuIds[0]) || '');
        if (skuId === '100001') {
          return jsonResponse({
            jd_union_open_goods_query_responce: {
              queryResult: JSON.stringify({
                code: 200,
                data: [{
                  skuId: '100001', skuName: '京东测试商品', brandName: '测试品牌',
                  shopInfo: { shopName: '测试店' }, categoryInfo: { cid1Name: '家纺' },
                  priceInfo: { price: 59.9, lowestPrice: 59.9 },
                  commissionInfo: { commissionShare: 10, commission: 5.99 },
                  imageInfo: { imageList: [{ url: 'https://example.test/a.jpg' }] }
                }]
              })
            }
          });
        }
        if (skuId === '100002') {
          return jsonResponse({
            jd_union_open_goods_query_responce: { queryResult: JSON.stringify({ code: 200, data: [] }) }
          });
        }
      }
      throw new Error(`unexpected upstream call: ${method}`);
    };

    // 拦截缺失品类补拉的真实上游调用（避免测试访问美团），记录补拉参数
    const origEnsure = cityCatalog.ensureCitySynced;
    const replenishCalls = [];
    cityCatalog.ensureCitySynced = async (c, name, opts) => {
      replenishCalls.push({ name, feeds: (opts && opts.feeds) || [] });
      return { ok: true, upserted: 2, fetched: 2, errors: [] };
    };
    let res;
    try {
      res = await productPatrol.runProductConsistencyPatrol(ctx, {
        channels: ['jd'], fetchImpl, samplePerChannel: 10, nowMs: 72_000_000,
        cities: ['南京市'], cityCheckLimit: 1, replenishLimit: 1
      });
    } finally {
      cityCatalog.ensureCitySynced = origEnsure;
    }

    // 价格变化更新并记录
    assert.equal(res.checked >= 2, true);
    const priceChange = res.priceChanges.find(c => c.productId === 'p_jd_price');
    assert.ok(priceChange, '应记录价格变化');
    assert.equal(priceChange.oldPriceCents, 6900);
    assert.equal(priceChange.newPriceCents, 5990);
    const pPrice = await ctx.store.get('products', 'p_jd_price');
    assert.equal(pPrice.priceCents, 5990);
    assert.ok(pPrice.pricePatrolledAt);

    // 失效/下架置 offline
    const offlineItem = res.offline.find(o => o.productId === 'p_jd_offline');
    assert.ok(offlineItem, '查无商品应置 offline');
    assert.equal(offlineItem.reason, 'patrol_not_found');
    const pOffline = await ctx.store.get('products', 'p_jd_offline');
    assert.equal(pOffline.status, 'offline');
    assert.equal(pOffline.offlineReason, 'patrol_not_found');
    const pToken = await ctx.store.get('products', 'p_jd_token');
    assert.equal(pToken.status, 'active', '不支持的令牌 ID 实时查询不能误下架商品');

    // 同款映射最低价标注（不跨渠道伪造：只取映射内实际商品）
    const mp = await ctx.store.get('same_product_maps', 'map_test_1');
    assert.equal(mp.lowestProductId, 'p_map_b');
    assert.equal(mp.lowestPriceCents, 4000);
    assert.ok(mp.lowestCheckedAt);
    const pMapB = await ctx.store.get('products', 'p_map_b');
    const pMapA = await ctx.store.get('products', 'p_map_a');
    assert.equal(pMapB.sameProductLowest, true);
    assert.equal(pMapB.sameProductMapId, 'map_test_1');
    assert.equal(pMapA.sameProductLowest, undefined);
    assert.ok(res.lowestMappings.some(m => m.mapId === 'map_test_1' && m.lowestProductId === 'p_map_b' && m.lowestPriceCents === 4000));

    // 缺失品类触发补拉
    const miss = res.missing.find(m => m.city === '南京市');
    assert.ok(miss, '应识别南京市缺失品类');
    assert.ok(miss.scenes.includes('hotel') && miss.scenes.includes('ticket'));
    assert.ok(!miss.scenes.includes('groupbuy'));
    assert.equal(res.replenished.length, 1);
    assert.equal(replenishCalls.length, 1);
    assert.equal(replenishCalls[0].name, '南京市');
    const feedNames = replenishCalls[0].feeds.map(f => f.name);
    assert.ok(feedNames.some(n => n.startsWith('酒店-') || n.startsWith('预热酒店-')));
    assert.ok(feedNames.some(n => n.startsWith('门票-') || n.startsWith('预热门票-')));

    // 无任何商品的已支持城市：全部本地场景缺失
    const mr = await productPatrol.detectAndReplenish(ctx, { cities: ['镇江市'], cityCheckLimit: 1, replenishLimit: 0 }, Date.now());
    assert.equal(mr.missing.length, 1);
    assert.equal(mr.missing[0].city, '镇江市');
    assert.equal(mr.missing[0].scenes.length, 5);

    // 每 10 分钟任务封装：结果写入 job_runs
    const jobRes = await jobs.jobProductPatrol(ctx, {
      channels: ['jd'], fetchImpl, samplePerChannel: 10, replenish: false
    });
    assert.equal(jobRes.skipped, false);
    const runs = await ctx.store.query('job_runs', { where: { type: 'product_patrol' }, limit: 5, offset: 0, skipCount: true });
    assert.ok((runs.items || []).length >= 1, '巡检任务应写入 job_runs');

    // LIVE_CHANNEL_CALLS=false：不请求真实上游，返回 skipped
    const callsBefore = upstreamCalls.length;
    ctx.config.liveChannelCalls = false;
    const skippedRes = await productPatrol.runProductConsistencyPatrol(ctx, {
      channels: ['jd'], fetchImpl, samplePerChannel: 10, replenish: false
    });
    assert.equal(skippedRes.skipped, true);
    assert.equal(skippedRes.reason, 'live_disabled');
    assert.equal(upstreamCalls.length, callsBefore, '真实联调关闭时不应发起上游请求');
  } finally {
    try { await app.close(); } catch (e) { /* ignore */ }
  }
});

test('直连商品同步：上游仍在售时把历史误下架商品恢复为 active', async () => {
  const app = await createApp({
    NODE_ENV: 'test', DB_DRIVER: 'file', DATA_DIR: tmpDir(), HOST: '127.0.0.1', PORT: '0',
    APP_SECRET: 'test-app-secret-0123456789abcdef', SEED_ADMIN_USERNAME: 'admin', SEED_ADMIN_PASSWORD: '123456',
    REQUIRE_SIGNED_WRITES: 'true', COOKIE_SECURE: 'false',
    RATE_LIMIT_GLOBAL: '200000', RATE_LIMIT_LOGIN: '2000', RATE_LIMIT_USER_WRITE: '50000', RATE_LIMIT_ADMIN_WRITE: '50000',
    RATE_LIMIT_ORDER_PLACE: '5000', RATE_LIMIT_EXCHANGE: '5000', RATE_LIMIT_WITHDRAW: '5000', RATE_LIMIT_REFUND: '5000'
  });
  try {
    const ctx = app.ctx;
    const now = Date.now();
    await ctx.store.insert('products', 'jd_100009', productDoc({
      id: 'jd_100009', title: '恢复测试商品', platformItemId: '100009', itemId: 'JD_ENCRYPTED_TOKEN',
      status: 'offline', offlineReason: 'patrol_not_found', offlineAt: now - 1000,
      priceCents: 1000, origPriceCents: 2000, couponCents: 1000,
      createdAt: now - 2000, updatedAt: now - 1000
    }));
    const fakeAdapter = {
      endpoint: 'https://example.test/jd', requiredFields: [], productPlatform: '京东', productScene: 'ec',
      async fetchProducts() { return { items: [{ skuId: '100009' }], hasMore: false }; },
      normalizeProduct() {
        return {
          externalId: '100009', skuId: '100009', title: '恢复测试商品',
          priceCents: 1990, origPriceCents: 2990, couponCents: 1000, commissionCents: 200
        };
      }
    };
    const channelSync = require('../src/integrations/channelSync');
    const res = await channelSync.syncChannelProducts(ctx, { key: 'jd', type: 'direct', name: '京东' }, {
      adapter: fakeAdapter, pageSize: 20, maxPages: 1
    });
    assert.equal(res.upserted, 1);
    const restored = await ctx.store.get('products', 'jd_100009');
    assert.equal(restored.status, 'active');
    assert.ok(!restored.offlineReason, '恢复在架后应清理误下架原因');
    assert.equal(restored.priceCents, 1990);
  } finally {
    try { await app.close(); } catch (e) { /* ignore */ }
  }
});
