'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const catalogSvc = require('../src/services/catalog');

test('服务端推荐排序：酒店/本地生活 3 公里内优先，同距离层内按 中低→低→中→中高→高 价格带', () => {
  const mk = (id, price, distanceKm, extra = {}) => ({
    id, scene: 'hotel', platform: '美团', channelKey: 'meituan', priceCents: Math.round(price * 100),
    distanceKm, catalogScope: distanceKm == null ? 'city' : 'nearby', sold: '', rating: '', ...extra
  });
  const list = [
    mk('far-cheap', 98, null),
    mk('far-expensive', 1899, null, { sortWeight: 999 }),
    mk('near-expensive', 699, 0.9),
    mk('near-midlow', 138, 1.1),
    mk('near-low', 60, 1.5),
    mk('near-mid', 239, 1.2),
    { ...mk('fallback', 99, null), recommendation: { type: 'nearby_city' } }
  ];
  const ranked = catalogSvc.rankLocalRecommendProducts(list, 'hotel').map(p => p.id);
  assert.deepEqual(ranked, ['near-midlow', 'near-low', 'near-mid', 'near-expensive', 'far-cheap', 'far-expensive', 'fallback']);
});

test('服务端推荐排序：景点门票本市内销量高优先，其次中低价带', () => {
  const mk = (id, price, sold, distanceKm) => ({
    id, scene: 'ticket', platform: '美团', channelKey: 'meituan', priceCents: Math.round(price * 100),
    distanceKm, catalogScope: distanceKm == null ? 'city' : 'nearby', sold
  });
  const list = [
    mk('near-low-sales', 50, '热销5', 0.8),
    mk('city-hot', 128, '热销700+', null),
    mk('city-mid', 99, '热销200+', null),
    mk('city-expensive-hot', 268, '热销2000+', null)
  ];
  const ranked = catalogSvc.rankLocalRecommendProducts(list, 'ticket').map(p => p.id);
  assert.equal(ranked[0], 'city-expensive-hot');
  assert.equal(ranked[1], 'city-hot');
  assert.equal(ranked[2], 'city-mid');
  assert.equal(ranked[3], 'near-low-sales');
});

test('客户端：distanceKm=null 不再被当成 0 公里；推荐按 3 公里内+中低价格带；酒店同店聚合与 GPS 定位', async () => {
  const store = {};
  global.wx = {
    getStorageSync: (k) => store[k] || '',
    setStorageSync: (k, v) => { store[k] = v; },
    removeStorageSync: (k) => { delete store[k]; },
    getSystemInfoSync: () => ({ platform: 'devtools', windowWidth: 375, windowHeight: 667, pixelRatio: 2, SDKVersion: '3.0.0' }),
    getWindowInfo: () => ({ windowWidth: 375, windowHeight: 667, pixelRatio: 2 }),
    request: (opt) => { if (opt && typeof opt.fail === 'function') opt.fail({ errMsg: 'mock' }); },
    getAccountInfoSync: () => ({ miniProgram: { version: '1.2.7' } }),
    getLocation: (opt) => { opt.success({ latitude: 32.0603, longitude: 118.7969, accuracy: 20 }); }
  };
  const root = path.resolve(__dirname, '../../cps-miniprogram');
  const clientCatalog = require(path.join(root, 'utils/catalog.js'));
  const location = require(path.join(root, 'utils/location.js'));

  const farCity = clientCatalog.normalizeProduct({
    id: 'h-far', scene: 'hotel', platform: '美团', title: '远城酒店', price: 99, distanceKm: null
  });
  assert.equal(farCity.distanceKm, null, 'null 距离必须保持 null，不能变成 0');

  const list = [
    { ...farCity, id: 'far', title: '远城平价', price: 98, distanceKm: null },
    clientCatalog.normalizeProduct({ id: 'near-exp', scene: 'hotel', platform: '美团', title: '近处高价', price: 699, distanceKm: 0.9 }),
    clientCatalog.normalizeProduct({ id: 'near-mid', scene: 'hotel', platform: '美团', title: '近处中低', price: 138, distanceKm: 1.1 })
  ];
  const ordered = clientCatalog.sortLocalList(list, { seed: 1 }).map(p => p.id);
  assert.equal(ordered[0], 'near-mid');
  assert.equal(ordered[1], 'near-exp');
  assert.equal(ordered[2], 'far');

  const grouped = clientCatalog.groupHotelStores([
    { id: 'a1', scene: 'hotel', title: '钟点房 3小时', storeName: '某酒店', price: 99 },
    { id: 'a2', scene: 'hotel', title: '标准大床房 1晚', storeName: '某酒店', price: 199 },
    { id: 'a3', scene: 'hotel', title: '豪华套房', storeName: '某酒店', price: 699 }
  ]);
  assert.equal(grouped.length, 1);
  assert.equal(grouped[0].id, 'a2');
  assert.equal(grouped[0]._pkgCount, 3);

  // 无缓存定位时 GPS 成功：保存为 poi 精度、3.5km 半径
  const got = await location.acquireGps({ force: true });
  assert.ok(got && got.precise === true);
  assert.equal(got.accuracy, 'poi');
  assert.equal(got.city, '南京市');
  assert.ok(Math.abs(got.lat - 32.0603) < 1e-6);
  assert.equal(location.cached().precise, true);
});
