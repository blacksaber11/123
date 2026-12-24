'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ipLocate = require('../src/services/ipLocate');

function mockFetch(payload) {
  const calls = [];
  const fn = async (url) => {
    calls.push(url);
    return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
  };
  fn.calls = calls;
  return fn;
}

test('IP 定位：公网 IP 返回城市并命中缓存，重复请求不再访问上游', async () => {
  ipLocate._clearCache();
  const fetchImpl = mockFetch({ code: 0, data: { country: '中国', region: '浙江', city: '杭州', ip: '114.55.251.166' } });
  const r1 = await ipLocate.locateByIp('114.55.251.166', { fetchImpl });
  assert.deepEqual(r1, { ok: true, province: '浙江', city: '杭州', source: 'ip' });
  const r2 = await ipLocate.locateByIp('114.55.251.166', { fetchImpl });
  assert.equal(r2.city, '杭州');
  assert.equal(fetchImpl.calls.length, 1);
  assert.match(fetchImpl.calls[0], /ip\.taobao\.com\/outGetIpInfo\?ip=114\.55\.251\.166/);
});

test('IP 定位：私网与本机 IP 直接拒绝，不访问上游', async () => {
  ipLocate._clearCache();
  const fetchImpl = mockFetch({ code: 0, data: { country: '中国', region: '浙江', city: '杭州' } });
  for (const ip of ['', '127.0.0.1', '::1', '10.0.0.5', '192.168.1.20', '172.16.8.1', '::ffff:10.1.2.3', 'localhost']) {
    const r = await ipLocate.locateByIp(ip, { fetchImpl });
    assert.equal(r.ok, false, `应拒绝 ${ip}`);
    assert.equal(r.reason, 'PRIVATE_IP');
  }
  assert.equal(fetchImpl.calls.length, 0);
});

test('IP 定位：上游异常/非中国/无城市返回 ok:false', async () => {
  ipLocate._clearCache();
  const okFetch = mockFetch({ code: 0, data: { country: '中国', region: '北京', city: '北京' } });
  const r = await ipLocate.locateByIp('117.136.0.1, 10.0.0.1', { fetchImpl: okFetch });
  assert.equal(r.ok, true);
  assert.equal(r.city, '北京');

  const foreign = await ipLocate.locateByIp('8.8.8.8', { fetchImpl: mockFetch({ code: 0, data: { country: '美国', region: '', city: '' } }) });
  assert.equal(foreign.ok, false);

  const noCity = await ipLocate.locateByIp('8.8.4.4', { fetchImpl: mockFetch({ code: 0, data: { country: '中国', region: '浙江', city: '' } }) });
  assert.equal(noCity.ok, false);
  assert.equal(noCity.reason, 'NO_CITY');

  const fail = await ipLocate.locateByIp('8.8.8.8', { fetchImpl: async () => { throw new Error('network down'); } });
  assert.equal(fail.ok, false);
  assert.equal(fail.reason, 'FETCH_FAIL');
});
