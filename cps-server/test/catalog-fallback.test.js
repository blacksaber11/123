'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');

process.env.HTTP_LOG = '0';
process.env.JOBS_ENABLED = 'false';

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'cps-fallback-')); }

function productDoc(extra = {}) {
  const now = Date.now();
  return {
    scene: 'groupbuy', platform: '美团', channelType: 'direct', channelKey: 'meituan',
    title: '测试商品', spec: '双人餐', priceCents: 9900, origPriceCents: 16800, couponCents: 0,
    cGrossCents: 800, feeRateBps: 1000, netCCents: 720, status: 'active',
    catalogScope: 'city', city: '南京市',
    createdAt: now, updatedAt: now, ...extra
  };
}

test('无结果兜底：搜索无结果→周边城市同品类推荐（排除原品牌），本地场景无商品→周边城市回填', async () => {
  const app = await createApp({
    NODE_ENV: 'test', DB_DRIVER: 'file', DATA_DIR: tmpDir(), HOST: '127.0.0.1', PORT: '0',
    APP_SECRET: 'test-app-secret-0123456789abcdef', SEED_ADMIN_USERNAME: 'admin', SEED_ADMIN_PASSWORD: '123456',
    REQUIRE_SIGNED_WRITES: 'true', COOKIE_SECURE: 'false',
    RATE_LIMIT_GLOBAL: '200000', RATE_LIMIT_LOGIN: '2000', RATE_LIMIT_USER_WRITE: '50000', RATE_LIMIT_ADMIN_WRITE: '50000',
    RATE_LIMIT_ORDER_PLACE: '5000', RATE_LIMIT_EXCHANGE: '5000', RATE_LIMIT_WITHDRAW: '5000', RATE_LIMIT_REFUND: '5000'
  });
  const addr = await app.listen(0, '127.0.0.1');
  const req = async (urlPath) => {
    const res = await fetch(addr.url + urlPath);
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { /* ignore */ }
    return { status: res.status, data, text };
  };
  try {
    await app.ctx.store.update('channels', 'meituan', { status: 'connected', guideOnly: false });
    const nanjing = { city: '南京市', cityId: 'TEVZU6CU6SK57HFW7DFNGMQ44A' };
    // 同品类商品（周边城市 南京市）：搜索“海底捞火锅”在滁州市无结果，应回填其它火锅品牌，且排除仍命中“海底捞”的商品
    await app.ctx.store.insert('products', 'p_hotpot_excluded', productDoc({
      id: 'p_hotpot_excluded', title: '海底捞火锅 双人套餐', brand: '海底捞', storeName: '海底捞火锅(新街口店)',
      scene: 'groupbuy', category: '到餐', ...nanjing
    }));
    await app.ctx.store.insert('products', 'p_hotpot_1', productDoc({
      id: 'p_hotpot_1', title: '小龙坎火锅双人餐', brand: '小龙坎', storeName: '小龙坎火锅(夫子庙店)',
      scene: 'groupbuy', category: '到餐', priceCents: 8800, origPriceCents: 15800, cGrossCents: 700, netCCents: 630, ...nanjing
    }));
    await app.ctx.store.insert('products', 'p_hotpot_2', productDoc({
      id: 'p_hotpot_2', title: '大龙燚火锅四人餐', brand: '大龙燚', storeName: '大龙燚火锅(南京店)',
      scene: 'groupbuy', category: '到餐', priceCents: 12800, origPriceCents: 23800, cGrossCents: 1000, netCCents: 900, ...nanjing
    }));
    // 酒店商品（周边城市 南京市）
    await app.ctx.store.insert('products', 'p_hotel_1', productDoc({
      id: 'p_hotel_1', title: '南京全季酒店大床房', brand: '全季', storeName: '全季酒店(南京新街口店)',
      scene: 'hotel', category: '酒店', platform: '美团', priceCents: 25900, origPriceCents: 35900, cGrossCents: 2000, netCCents: 1800, ...nanjing
    }));
    await app.ctx.store.insert('products', 'p_hotel_2', productDoc({
      id: 'p_hotel_2', title: '南京亚朵酒店双床房', brand: '亚朵', storeName: '亚朵酒店(南京夫子庙店)',
      scene: 'hotel', category: '酒店', platform: '美团', priceCents: 32900, origPriceCents: 45900, cGrossCents: 2500, netCCents: 2250, ...nanjing
    }));

    // 1) 关键词在本地无结果、但外地有真实命中 → 展示外地命中商品（标注其他城市），不用同类推荐替代
    const origin = encodeURIComponent('滁州市');
    let r = await req(`/api/search?q=${encodeURIComponent('海底捞火锅')}&city=${origin}&pageSize=10`);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.recommendationFallback, false);
    assert.equal(r.data.total, 1);
    assert.equal(r.data.items.length, 1);
    assert.equal(r.data.items[0].id, 'p_hotpot_excluded');
    assert.equal(r.data.items[0].recommendation.type, 'other_city');
    assert.equal(r.data.items[0].city, '南京市', '商品原始 city 不应被改写');

    // 1b) 关键词在本地与外地都无命中 → 同类推荐（同城+周边城市同场景同品类，排除原关键词命中商品）
    r = await req(`/api/search?q=${encodeURIComponent('捞王火锅')}&city=${origin}&pageSize=10`);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.recommendationFallback, true);
    assert.equal(r.data.fallback.type, 'same_category');
    assert.equal(r.data.fallback.category, '火锅');
    assert.ok(r.data.fallback.cities.includes('南京市'));
    assert.equal(r.data.total, 3, '应排除仍命中“捞王火锅”的商品，保留同品类其它品牌');
    assert.equal(r.data.items.length, 3);
    assert.ok(r.data.items.every(i => i.recommendation && i.recommendation.type === 'same_category'));
    assert.ok(r.data.items.every(i => i.recommendation.label === '同类推荐' && i.recommendation.category === '火锅'));
    assert.ok(r.data.items.every(i => i.city === '南京市'), '商品原始 city 不应被改写');
    assert.ok(r.data.items.every(i => i.platform === '美团'));
    assert.ok(r.data.items.every(i => !String(i.title).includes('捞王')));
    assert.ok(r.data.items.some(i => i.id === 'p_hotpot_1'));

    // 分页/total 正确
    r = await req(`/api/search?q=${encodeURIComponent('捞王火锅')}&city=${origin}&pageSize=1&page=1`);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.total, 3);
    assert.equal(r.data.items.length, 1);
    const firstId = r.data.items[0].id;
    r = await req(`/api/search?q=${encodeURIComponent('捞王火锅')}&city=${origin}&pageSize=1&page=2`);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.total, 3);
    assert.equal(r.data.items.length, 1);
    assert.notEqual(r.data.items[0].id, firstId);
    assert.equal(r.data.items[0].recommendation.type, 'same_category');
    assert.equal(r.data.items[0].city, '南京市');

    // 2) 本地场景无商品 → 周边城市同场景回填（/api/products）
    r = await req(`/api/products?scene=hotel&city=${origin}&pageSize=1&page=1`);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.recommendationFallback, true);
    assert.equal(r.data.fallback.type, 'nearby_city');
    assert.equal(r.data.fallback.originCity, '滁州市');
    assert.ok(r.data.fallback.cities.includes('南京市'));
    assert.equal(r.data.total, 2);
    assert.equal(r.data.items.length, 1);
    assert.equal(r.data.items[0].recommendation.type, 'nearby_city');
    assert.equal(r.data.items[0].recommendation.label, '周边城市推荐');
    assert.equal(r.data.items[0].recommendation.city, '南京市');
    assert.equal(r.data.items[0].city, '南京市');
    r = await req(`/api/products?scene=hotel&city=${origin}&pageSize=1&page=2`);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.total, 2);
    assert.equal(r.data.items.length, 1);
    assert.equal(r.data.items[0].recommendation.type, 'nearby_city');

    // 3) 关键词“民宿”推断场景/品类（且外地无该词命中商品）→ 同行同类兜底
    r = await req(`/api/search?q=${encodeURIComponent('民宿')}&city=${origin}&pageSize=10`);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.recommendationFallback, true);
    assert.equal(r.data.fallback.type, 'same_category');
    assert.equal(r.data.fallback.category, '酒店');
    assert.equal(r.data.total, 2);
    assert.ok(r.data.items.every(i => i.recommendation.type === 'same_category'));
    assert.ok(r.data.items.every(i => i.city === '南京市'));
  } finally {
    try { await app.close(); } catch (e) { /* ignore */ }
  }
});
