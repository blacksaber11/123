'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const geoReverse = require('../src/services/geoReverse');

test('街道级逆地理：高德回退返回区+最近道路，配置腾讯 Key 时优先返回乡镇/街道', async () => {
  geoReverse.clearCache();
  const amapFetch = async (url) => {
    assert.ok(/amap\.com\/service\/regeo/.test(url));
    return {
      ok: true,
      text: async () => JSON.stringify({
        status: '1',
        data: {
          province: '江苏省', city: '南京市', district: '玄武区',
          road_list: [{ name: '鸡鸣寺路', distance: '90' }]
        }
      })
    };
  };
  const r1 = await geoReverse.reverseGeocode({ config: {}, fetchImpl: amapFetch }, 32.0603, 118.7969);
  assert.equal(r1.city, '南京市');
  assert.equal(r1.district, '玄武区');
  assert.equal(r1.street, '鸡鸣寺路');
  assert.equal(r1.label, '南京市 · 玄武区 · 鸡鸣寺路');
  assert.equal(r1.precise, true);
  assert.equal(r1.source, 'amap');

  geoReverse.clearCache();
  const tencentFetch = async (url) => {
    assert.ok(/apis\.map\.qq\.com\/ws\/geocoder\/v1/.test(url));
    assert.ok(url.includes('key=test_key'));
    return {
      ok: true,
      text: async () => JSON.stringify({
        status: 0,
        result: {
          address_component: { province: '江苏省', city: '南京市', district: '鼓楼区', street: '湖南路', street_number: '18号' },
          address_reference: { town: { title: '湖南路街道' } }
        }
      })
    };
  };
  const r2 = await geoReverse.reverseGeocode({ config: { tencentMapKey: 'test_key' }, fetchImpl: tencentFetch }, 32.068, 118.778);
  assert.equal(r2.city, '南京市');
  assert.equal(r2.district, '鼓楼区');
  assert.equal(r2.street, '湖南路');
  assert.equal(r2.streetNumber, '18号');
  assert.equal(r2.source, 'tencent');
  assert.equal(r2.label, '南京市 · 鼓楼区 · 湖南路');

  geoReverse.clearCache();
  const r3 = await geoReverse.reverseGeocode({ config: {}, fetchImpl: async () => { throw new Error('network down'); } }, 32.0603, 118.7969);
  assert.equal(r3.city, '南京市');
  assert.equal(r3.precise, false);
  assert.equal(r3.label, '南京市');

  // 配置高德 Web 服务 Key（AMAP_WEB_KEY）：官方逆地理返回乡镇/街道与门牌，精确到街道级
  geoReverse.clearCache();
  const amapWebFetch = async (url) => {
    assert.ok(/restapi\.amap\.com\/v3\/geocode\/regeo/.test(url));
    assert.ok(url.includes('key=web_key'));
    return {
      ok: true,
      text: async () => JSON.stringify({
        status: '1',
        regeocode: {
          addressComponent: {
            province: '江苏省', city: '南京市', district: '玄武区', township: '梅园新村街道',
            streetNumber: { street: '中山东路', number: '100号' }
          }
        }
      })
    };
  };
  const r4 = await geoReverse.reverseGeocode({ config: { amapWebKey: 'web_key' }, fetchImpl: amapWebFetch }, 32.0415, 118.7844);
  assert.equal(r4.city, '南京市');
  assert.equal(r4.district, '玄武区');
  assert.equal(r4.street, '中山东路');
  assert.equal(r4.streetNumber, '100号');
  assert.equal(r4.source, 'amap_web');
  assert.equal(r4.precise, true);
  assert.equal(r4.label, '南京市 · 玄武区 · 中山东路');
});
