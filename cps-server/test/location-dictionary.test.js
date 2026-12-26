'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const dict = require('../src/services/locationDictionary');

function makeStore() {
  const map = new Map();
  return {
    map,
    async get(col, id) { return map.get(id) || null; },
    async insert(col, id, doc) { map.set(id, Object.assign({ _v: 1 }, doc)); return doc; },
    async update(col, id, patch) {
      const cur = map.get(id) || {};
      map.set(id, Object.assign({}, cur, patch));
      return map.get(id);
    },
    async query(col, opts) {
      const where = (opts && opts.where) || {};
      const items = Array.from(map.values()).filter((d) => Object.keys(where).every((k) => d[k] === where[k]));
      return { items };
    }
  };
}

test('地址解析：识别省 / 市 / 区县 / 街道', () => {
  const p = dict.parseAdmin('江苏省南京市浦口区泰山街道大桥北路58号明发银河城');
  assert.equal(p.province, '江苏省');
  assert.equal(p.city, '南京市');
  assert.equal(p.district, '浦口区');
  assert.equal(p.street, '泰山街道');

  const onlyDistrict = dict.parseAdmin('浦口区大桥北路', '南京市');
  assert.equal(onlyDistrict.city, '南京市');
  assert.equal(onlyDistrict.district, '浦口区');
  assert.equal(onlyDistrict.street, '');
});

test('微信选点归一化：地址城市优先于当前缓存城市，poi 级保留坐标', () => {
  const loc = dict.canonicalize({
    name: '明发银河城',
    address: '江苏省南京市浦口区大桥北路58号',
    city: '杭州市',
    lat: 32.1122,
    lng: 118.6321,
    accuracy: 'poi',
    source: 'wx_choose'
  });
  assert.equal(loc.city, '南京市');
  assert.equal(loc.province, '江苏省');
  assert.equal(loc.district, '浦口区');
  assert.equal(loc.community, '明发银河城');
  assert.equal(loc.accuracy, 'poi');
  assert.equal(loc.precise, true);
  assert.equal(loc.lat, 32.1122);
  assert.equal(loc.lng, 118.6321);
  assert.equal(loc.label, '南京市 · 浦口区 · 明发银河城');
  assert.equal(loc.shortLabel, '浦口区 · 明发银河城');
  assert.equal(loc.radius, 3.5);
});

test('精度降级：区县 / 城市级不带坐标，poi 缺坐标降级为区县', () => {
  const district = dict.canonicalize({ city: '南京市', district: '浦口区', accuracy: 'district' });
  assert.equal(district.accuracy, 'district');
  assert.equal(district.precise, false);
  assert.equal(district.lat, null);
  assert.equal(district.lng, null);
  assert.equal(district.shortLabel, '浦口区');
  assert.equal(district.radius, 0);

  const city = dict.canonicalize({ city: '南京市', accuracy: 'city' });
  assert.equal(city.accuracy, 'city');
  assert.equal(city.shortLabel, '南京市');
  assert.ok(city.displayHint.indexOf('城市') >= 0);

  const downgraded = dict.canonicalize({ name: '明发银河城', city: '南京市', district: '浦口区', accuracy: 'poi' });
  assert.equal(downgraded.accuracy, 'district');
  assert.equal(downgraded.precise, false);
  assert.equal(downgraded.lat, null);

  const street = dict.canonicalize({
    city: '南京市', district: '浦口区', street: '泰山街道', lat: 32.115, lng: 118.64, accuracy: 'street'
  });
  assert.equal(street.accuracy, 'street');
  assert.equal(street.precise, true);
  assert.equal(street.shortLabel, '浦口区 · 泰山街道');
});

test('离线最近城市：无地图 Key 按内置城市坐标落城市级', () => {
  const near = dict.nearestCity(32.06, 118.78);
  assert.ok(near && near.city === '南京市');
  const rev = dict.reverseByDictionary({ lat: 32.06, lng: 118.78 });
  assert.equal(rev.ok, true);
  assert.equal(rev.city, '南京市');
  assert.equal(rev.district, '');
  assert.equal(rev.street, '');
  assert.equal(rev.precise, false);
  assert.equal(rev.accuracy, 'city');
});

test('共享地点字典：保存后可按关键词搜索，优先返回带坐标候选', async () => {
  const ctx = { store: makeStore() };
  const saved = await dict.savePlace(ctx, dict.canonicalize({
    name: '明发银河城',
    address: '江苏省南京市浦口区大桥北路58号',
    lat: 32.1122,
    lng: 118.6321,
    accuracy: 'poi',
    source: 'wx_choose'
  }), { source: 'wx_choose', userId: 'u1' });
  assert.ok(saved && saved.id);
  assert.equal(saved.city, '南京市');

  const hits = await dict.searchPlaces(ctx, { keyword: '明发', city: '南京市' });
  assert.ok(hits.length >= 1);
  assert.equal(hits[0].name, '明发银河城');
  assert.equal(hits[0].accuracy, 'poi');
  assert.equal(hits[0].source, 'shared');
  assert.equal(hits[0].lat, 32.1122);

  const districtHits = await dict.searchPlaces(ctx, { keyword: '浦口', city: '南京市' });
  const dHit = districtHits.find((c) => c.name === '浦口区');
  assert.ok(dHit, '应包含行政区划区县候选');
  assert.equal(dHit.accuracy, 'district');
  assert.equal(dHit.lat, null);

  // 重复保存同一地点合并计数，不新增记录
  await dict.savePlace(ctx, dict.canonicalize({
    name: '明发银河城', address: '江苏省南京市浦口区大桥北路58号',
    lat: 32.1122, lng: 118.6321, accuracy: 'poi'
  }));
  assert.equal(ctx.store.map.size, 1);
  const again = await dict.searchPlaces(ctx, { keyword: '明发', city: '南京市' });
  assert.ok(again[0].useCount === undefined || again[0].useCount >= 1);
});

test('街道列表：来自共享地点字典，无需任何地图 Key', async () => {
  const ctx = { store: makeStore() };
  await dict.savePlace(ctx, dict.canonicalize({
    name: '泰山街道', city: '南京市', district: '浦口区', lat: 32.115, lng: 118.64, accuracy: 'street'
  }));
  const streets = await dict.listStreets(ctx, { city: '南京市', district: '浦口区' });
  assert.equal(streets.length, 1);
  assert.equal(streets[0].name, '泰山街道');
  assert.equal(streets[0].accuracy, 'street');
  assert.equal(streets[0].lat, 32.115);
  const empty = await dict.listStreets(ctx, { city: '南京市', district: '鼓楼区' });
  assert.equal(empty.length, 0);
});

test('区域标签匹配：小区 > 街道 > 区县 > 城市，电商不参与', () => {
  const loc = dict.canonicalize({
    name: '明发银河城', city: '南京市', district: '浦口区', street: '泰山街道',
    lat: 32.1122, lng: 118.6321, accuracy: 'poi'
  });
  assert.equal(dict.matchProductLevel({ city: '南京市', district: '浦口区', street: '泰山街道', community: '明发银河城' }, loc), 'poi');
  assert.equal(dict.matchProductLevel({ city: '南京市', district: '浦口区', street: '泰山街道' }, loc), 'street');
  assert.equal(dict.matchProductLevel({ city: '南京市', district: '浦口区', street: '顶山街道' }, loc), 'district');
  assert.equal(dict.matchProductLevel({ city: '南京市', district: '鼓楼区' }, loc), 'city');
  assert.equal(dict.matchProductLevel({ city: '杭州市' }, loc), '');
});
