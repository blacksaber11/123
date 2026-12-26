'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const geoReverse = require('../src/services/geoReverse');

function textRes(obj) {
  return { ok: true, text: async () => JSON.stringify(obj) };
}

const AMAP_POIS = {
  status: '1',
  pois: [
    {
      id: 'B0001', name: '明发银河城', address: '大桥北路58号',
      pname: '江苏省', cityname: '南京市', adname: '浦口区',
      location: '118.6321,32.1122', type: '商务住宅;住宅区'
    },
    {
      id: 'B0002', name: '明发银河城', address: '长江西路',
      pname: '安徽省', cityname: '合肥市', adname: '蜀山区',
      location: '117.2274,31.8510', type: '商务住宅;住宅区'
    }
  ]
};

test('POI 解析：标准化字段并区分小区/街道精度', () => {
  const list = geoReverse.parseAmapPoi(AMAP_POIS, 10);
  assert.equal(list.length, 2);
  assert.equal(list[0].name, '明发银河城');
  assert.equal(list[0].city, '南京市');
  assert.equal(list[0].district, '浦口区');
  assert.equal(list[0].accuracy, 'poi');
  assert.equal(list[0].source, 'amap_poi');
  assert.ok(Math.abs(list[0].lat - 32.1122) < 1e-6);
  assert.ok(Math.abs(list[0].lng - 118.6321) < 1e-6);

  const streetList = geoReverse.parseTencentPoi({
    status: 0,
    data: [{
      id: 'T1', title: '泰山街道', address: '', province: '江苏省', city: '南京市', district: '浦口区',
      location: { lat: 32.115, lng: 118.64 }, type: '道路'
    }]
  }, 10);
  assert.equal(streetList.length, 1);
  assert.equal(streetList[0].accuracy, 'street');
  assert.equal(streetList[0].source, 'tencent_poi');
  assert.equal(streetList[0].city, '南京市');
});

test('候选搜索：高德优先，只保留当前城市，同名冲突不跨城', async () => {
  geoReverse.clearCache();
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('/v3/place/text')) return textRes(AMAP_POIS);
    throw new Error('unexpected url: ' + url);
  };
  const list = await geoReverse.searchPlaces({ config: { amapWebKey: 'amap_key' }, fetchImpl }, '明发银河城', '南京市');
  assert.equal(calls.length, 1);
  assert.match(calls[0], /citylimit=true/);
  assert.equal(list.length, 1, '合肥同名地点应被过滤');
  assert.equal(list[0].district, '浦口区');
  assert.equal(list[0].accuracy, 'poi');
  // 第二次命中缓存，不再请求地图服务
  const again = await geoReverse.searchPlaces({ config: { amapWebKey: 'amap_key' }, fetchImpl }, '明发银河城', '南京市');
  assert.equal(calls.length, 1);
  assert.equal(again.length, 1);
});

test('候选搜索：高德无结果时自动回退腾讯位置服务', async () => {
  geoReverse.clearCache();
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    if (url.includes('/v3/place/text')) return textRes({ status: '1', pois: [] });
    if (url.includes('/place/v1/search')) {
      return textRes({
        status: 0,
        data: [{
          id: 'T2', title: '泰山街道', address: '', province: '江苏省', city: '南京市', district: '浦口区',
          location: { lat: 32.115, lng: 118.64 }, type: '道路'
        }]
      });
    }
    throw new Error('unexpected url: ' + url);
  };
  const list = await geoReverse.searchPlaces(
    { config: { amapWebKey: 'amap_key', tencentMapKey: 'qq_key' }, fetchImpl },
    '泰山街道', '南京市'
  );
  assert.equal(urls.length, 2);
  assert.match(urls[1], /apis\.map\.qq\.com\/ws\/place\/v1\/search/);
  assert.equal(list.length, 1);
  assert.equal(list[0].name, '泰山街道');
  assert.equal(list[0].accuracy, 'street');
  assert.equal(list[0].source, 'tencent_poi');
});

test('地址解析：POI 命中返回候选与真实坐标（poi 精度）', async () => {
  geoReverse.clearCache();
  const fetchImpl = async (url) => {
    if (url.includes('/v3/place/text')) return textRes(AMAP_POIS);
    if (url.includes('/service/regeo')) {
      return textRes({
        status: '1',
        data: {
          province: '江苏省', city: '南京市', district: '浦口区',
          road_list: [{ name: '大桥北路', distance: '120' }]
        }
      });
    }
    throw new Error('unexpected url: ' + url);
  };
  const r = await geoReverse.geocodeAddress(
    { config: { amapWebKey: 'amap_key' }, fetchImpl }, '明发银河城', '南京市'
  );
  assert.equal(r.accuracy, 'poi');
  assert.equal(r.precise, true);
  assert.equal(r.source, 'manual_poi');
  assert.equal(r.community, '明发银河城');
  assert.equal(r.district, '浦口区');
  assert.equal(r.street, '大桥北路');
  assert.equal(r.label, '南京市 · 浦口区 · 明发银河城');
  assert.equal(r.coords.lat, AMAP_POIS.pois[0].location.split(',')[1] * 1);
  assert.equal(r.candidates.length, 1);
});

test('地址解析：无候选回退地理编码，区县级结果不再标 precise', async () => {
  geoReverse.clearCache();
  const fetchImpl = async (url) => {
    if (url.includes('/v3/place/text')) return textRes({ status: '1', pois: [] });
    if (url.includes('/v3/geocode/geo')) {
      return textRes({
        status: '1',
        geocodes: [{ location: '118.78,32.06', level: '区县', province: '江苏省', city: '南京市', district: '玄武区' }]
      });
    }
    if (url.includes('/service/regeo')) {
      return textRes({ status: '1', data: { province: '江苏省', city: '南京市', district: '玄武区' } });
    }
    throw new Error('unexpected url: ' + url);
  };
  const r = await geoReverse.geocodeAddress(
    { config: { amapWebKey: 'amap_key' }, fetchImpl }, '珠江路附近', '南京市'
  );
  assert.equal(r.accuracy, 'district');
  assert.equal(r.precise, false);
  assert.equal(r.source, 'manual_address');
  assert.equal(r.candidates.length, 0);

  assert.equal(geoReverse.amapGeocodeAccuracy('兴趣点'), 'poi');
  assert.equal(geoReverse.amapGeocodeAccuracy('门牌号'), 'poi');
  assert.equal(geoReverse.amapGeocodeAccuracy('道路'), 'street');
  assert.equal(geoReverse.amapGeocodeAccuracy('区县'), 'district');
  assert.equal(geoReverse.amapGeocodeAccuracy('市'), 'city');
});

test('街道列表：高德行政区划返回街道中心坐标并按区县缓存', async () => {
  geoReverse.clearCache();
  let hits = 0;
  const fetchImpl = async (url) => {
    hits += 1;
    assert.match(url, /restapi\.amap\.com\/v3\/config\/district/);
    assert.match(url, /subdistrict=1/);
    return textRes({
      status: '1',
      districts: [{
        name: '浦口区', level: 'district',
        districts: [
          { name: '泰山街道', level: 'street', center: '118.6400,32.1200' },
          { name: '顶山街道', level: 'street', center: '118.6600,32.1000' },
          { name: '江北新区', level: 'district', center: '118.7000,32.1000' }
        ]
      }]
    });
  };
  const ctx = { config: { amapWebKey: 'amap_key' }, fetchImpl };
  const list = await geoReverse.listStreets(ctx, '南京市', '浦口区');
  assert.equal(hits, 1);
  assert.deepEqual(list.map(s => s.name), ['泰山街道', '顶山街道']);
  assert.equal(list[0].accuracy, 'street');
  assert.ok(Math.abs(list[0].lat - 32.12) < 1e-6);
  assert.ok(Math.abs(list[0].lng - 118.64) < 1e-6);
  const again = await geoReverse.listStreets(ctx, '南京市', '浦口区');
  assert.equal(hits, 1, '同一区县街道列表应命中缓存');
  assert.equal(again.length, 2);
});
