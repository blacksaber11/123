'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const catalogSvc = require('../src/services/catalog');
const searchPersonalize = require('../src/services/searchPersonalize');

const stored = {};
global.wx = {
  getStorageSync: (k) => stored[k] || '',
  setStorageSync: (k, v) => { stored[k] = v; },
  removeStorageSync: (k) => { delete stored[k]; },
  getSystemInfoSync: () => ({ platform: 'devtools', windowWidth: 375, windowHeight: 667, pixelRatio: 2, SDKVersion: '3.0.0' }),
  getWindowInfo: () => ({ windowWidth: 375, windowHeight: 667, pixelRatio: 2 }),
  request() {},
  getAccountInfoSync: () => ({ miniProgram: { version: '1.3.0' } })
};

const root = path.resolve(__dirname, '../../cps-miniprogram');
const prefs = require(path.join(root, 'utils/prefs.js'));
const clientCatalog = require(path.join(root, 'utils/catalog.js'));

const store = (kw, deco = {}) => ({ platform: '美团', channelKey: 'meituan', city: '南京市', scene: 'groupbuy', ...kw, ...deco });

test('个性化维度记录：搜索词/强意向/价格带/时段/附近/优惠都会进入画像并可下发给服务端', () => {
  prefs.clear();
  const hotpot = clientCatalog.normalizeProduct(store({
    id: 'hp1', title: '海底捞火锅 双人餐', price: 199, origPrice: 268, storeName: '海底捞(新街口店)',
    brand: '海底捞', rating: '4.8', sold: '2000+', distanceKm: 0.8, coupon: 20
  }));
  assert.ok(hotpot);
  prefs.trackView(hotpot);
  prefs.trackJump(hotpot);
  prefs.trackSearch('火锅');
  const p = prefs.profileForServer();
  assert.ok(p && p.length > 20);
  const obj = JSON.parse(p);
  assert.equal(obj.v, 2);
  assert.ok(obj.t.some(x => x[0] === 'hotpot'));
  assert.ok(obj.it.some(x => x[0] === 'hotpot'), '去下单应记录为强消费意向');
  assert.ok(obj.pb.some(x => x[0] === '100-200'), '价格带应记录 100-200');
  assert.ok(obj.k.some(x => x[0] === '火锅'), '搜索词应记录');
  assert.ok(obj.nr[1] > 0 && obj.nr[0] > 0, '附近维度应记录');

  // 服务端解析画像并按维度打分：命中强意向/价格带/搜索词的商品分更高
  const parsed = searchPersonalize.parseProfile(p);
  assert.ok(parsed);
  const match = searchPersonalize.bonus({
    title: '海底捞火锅 双人餐', storeName: '海底捞(新街口店)', brand: '海底捞', price: 199,
    priceCents: 19900, estimateBeans: 1200, rating: '4.8', sold: '2000+', distanceKm: 0.8
  }, parsed, { currentKw: '双人餐' });
  const other = searchPersonalize.bonus({
    title: '宠物洗护单次卡', storeName: '萌宠生活馆', brand: '萌宠', price: 68,
    priceCents: 6800, estimateBeans: 100, rating: '4.2', sold: '5', distanceKm: null
  }, parsed, { currentKw: '双人餐' });
  assert.ok(match > other + 10, `expected match bonus ${match} much higher than other ${other}`);
  assert.equal(searchPersonalize.parseProfile('not-json'), null);
  assert.equal(searchPersonalize.parseProfile(''), null);
});

test('客户端搜索排序：相关度分档 + 画像加分（同相关度下用户去下单过的品类排前）', () => {
  prefs.clear();
  const state = clientCatalog.getState();
  state.city = '南京市';
  state.cityName = '南京市';
  const hotpot = clientCatalog.normalizeProduct(store({
    id: 's-hotpot', title: '招牌双人餐 火锅套餐', price: 199, origPrice: 268, storeName: '海底捞', brand: '海底捞'
  }));
  const tea = clientCatalog.normalizeProduct(store({
    id: 's-tea', title: '招牌双人餐 奶茶套餐', price: 39, origPrice: 59, storeName: '喜茶', brand: '喜茶',
    estimateBeans: 300
  }));
  assert.ok(hotpot && tea);
  state.products = [tea, hotpot];
  state.updatedAt = Date.now();

  // 未记录偏好时两者按相关度一致；记录去下单火锅后，火锅套餐应排前
  prefs.trackJump(hotpot);
  const list = clientCatalog.searchProducts('双人餐', 'groupbuy').map(p => p.id);
  assert.equal(list[0], 's-hotpot');
  assert.ok(clientCatalog.searchProducts('双人餐', 'groupbuy').every(p => p.scene === 'groupbuy'));
});

test('模糊搜索收紧：三词只命中一个词的弱结果被过滤，两词强命中品牌仍保留', () => {
  prefs.clear();
  const state = clientCatalog.getState();
  state.city = '南京市';
  state.cityName = '南京市';
  const p = clientCatalog.normalizeProduct(store({
    id: 'f1', title: '海底捞火锅 双人餐', price: 199, origPrice: 268, storeName: '海底捞', brand: '海底捞'
  }));
  state.products = [p];
  state.updatedAt = Date.now();
  // 3 个词只命中 1 个：过于宽泛的模糊结果不再展示
  assert.equal(clientCatalog.searchProducts('海底捞 优惠券 免单', 'groupbuy').length, 0);
  // 2 个词强命中品牌「海底捞」，允许作为相近结果保留
  assert.equal(clientCatalog.searchProducts('海底捞 优惠券', 'groupbuy').length, 1);
  // 错字 2 字词不再瞎匹配
  assert.equal(clientCatalog.searchProducts('海低', 'groupbuy').length, 0);
});

test('服务端个性化排序：相关度同档内按画像分排序，但弱相关不会压过强匹配', () => {
  const profile = searchPersonalize.parseProfile(JSON.stringify({
    v: 2, it: [['hotpot', 5]], t: [['hotpot', 5]], pb: [['100-200', 2]], k: [['火锅', 2]],
    h: [['dinner', 2]], nr: [1, 1], pr: [1, 1]
  }));
  assert.ok(profile);
  const parsed = { termInfos: [{ variants: [{ text: '双人餐', weight: 1, kind: 'raw' }], weight: 1 }], raw: '双人餐' };
  // 两个都强匹配「双人餐」，海底捞火锅画像分更高 → 排前
  const a = { id: 'a', title: '海底捞火锅 双人餐', storeName: '海底捞', brand: '海底捞', price: 199, priceCents: 19900, estimateBeans: 1200, rating: '4.8', sold: '500', distanceKm: 0.8 };
  const b = { id: 'b', title: '奶茶 双人餐', storeName: '喜茶', brand: '喜茶', price: 39, priceCents: 3900, estimateBeans: 100, rating: '4.4', sold: '100', distanceKm: 2.5 };
  const ranked = catalogSvc.personalizeSearchViews([b, a], parsed, profile, { currentKw: '双人餐' });
  assert.equal(ranked[0].id, 'a');
  // 完全无关的商品即使画像分高，也不会被加进来（排序函数只重排已有结果）
  assert.equal(ranked.length, 2);
});

test('个性化附近加分跟随用户筛选半径，距离 0km 也计入附近', () => {
  const profile = searchPersonalize.parseProfile(JSON.stringify({ v: 2, nr: [1, 1] }));
  const base = {
    title: '某酒店大床房', storeName: '某酒店', brand: '某酒店', price: 100, priceCents: 10000,
    scene: 'hotel', distanceKm: 5.5, catalogScope: 'nearby'
  };
  const defaultBonus = searchPersonalize.bonus(base, profile, {});
  const wideRadiusBonus = searchPersonalize.bonus(base, profile, { radiusKm: 10 });
  assert.ok(wideRadiusBonus > defaultBonus, '酒店 5.5km 商品在 10km 半径下应获得附近加分');
  const zeroDist = { ...base, distanceKm: 0 };
  const noDist = { ...base, distanceKm: null };
  assert.ok(searchPersonalize.bonus(zeroDist, profile, {}) > searchPersonalize.bonus(noDist, profile, {}), '0km 距离应视为附近');
});
