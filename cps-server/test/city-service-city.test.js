'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const cityCatalog = require('../src/services/cityCatalog');

test('地级市直接命中；县级市映射到所属地级市；其他未收录城市映射到本省服务枢纽', () => {
  const nj = cityCatalog.resolveServiceCity('南京市');
  assert.ok(nj && nj.city && nj.city.name === '南京市');
  assert.equal(nj.mapped, false);

  const yw = cityCatalog.resolveServiceCity('义乌市');
  assert.ok(yw && yw.city && yw.city.name === '金华市');
  assert.equal(yw.mapped, true);
  assert.equal(yw.inputCity, '义乌市');

  const xt = cityCatalog.resolveServiceCity('仙桃市');
  assert.ok(xt && xt.city && xt.city.name === '武汉市');
  assert.equal(xt.mapped, true);
  assert.equal(xt.inputCity, '仙桃市');

  const ks = cityCatalog.resolveServiceCity('昆山市');
  assert.ok(ks && ks.city && ks.city.name === '苏州市');
  assert.equal(ks.mapped, true);
});

test('按需快同步已扩充到 100+ 个供给请求且版本升级', () => {
  assert.ok(cityCatalog.CITY_FAST_FEEDS.length >= 100, `fast feeds=${cityCatalog.CITY_FAST_FEEDS.length}`);
  assert.ok(cityCatalog.FAST_VERSION >= 2);
});
