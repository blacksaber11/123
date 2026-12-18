'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const jutuike = require('../src/integrations/jutuike');
const { findChannelDef, testChannel } = require('../src/domain/channels');

function mockFetch() {
  const calls = [];
  const impl = async (url, init) => {
    const u = new URL(url);
    calls.push({ path: u.pathname, method: (init && init.method) || 'GET' });
    const ok = body => ({ ok: true, status: 200, json: async () => body });
    if (u.pathname === '/union/act_category') return ok({ code: 1, msg: '【success】', data: [{ id: 2, title: '美团', sub_list: [] }] });
    if (u.pathname === '/union/act_list') return ok({ code: 1, msg: '【success】', data: { total: 1, per_page: 5, current_page: 1, last_page: 1, data: [{ act_id: 3, act_name: '饿了么红包活动' }] } });
    if (u.pathname === '/union/act') return ok({ code: 1, msg: '【success】', data: { h5: 'https://example.test/go', act_name: '饿了么红包活动' } });
    if (u.pathname === '/union/orders') return ok({ code: 0, msg: '【对应条件内无数据】', data: [] });
    return { ok: false, status: 404, json: async () => ({}) };
  };
  return { impl, calls };
}

test('聚推客客户端：分类、活动列表、转链与订单空数据', async () => {
  const { impl, calls } = mockFetch();
  const cats = await jutuike.getCategories({ apiKey: 'test-key', fetchImpl: impl });
  assert.equal(cats.length, 1);
  const acts = await jutuike.listActivities({ apiKey: 'test-key', page: 1, pageSize: 5, fetchImpl: impl });
  assert.equal(acts.total, 1);
  assert.equal(acts.items[0].act_id, 3);
  const link = await jutuike.generateLink({ apiKey: 'test-key', sid: 'suanli', actId: 3, fetchImpl: impl });
  assert.equal(link.h5, 'https://example.test/go');
  const orders = await jutuike.getOrders({ apiKey: 'test-key', startTime: Date.now() - 600000, endTime: Date.now(), fetchImpl: impl });
  assert.equal(orders.items.length, 0);
  assert.deepEqual(calls.map(c => c.path), ['/union/act_category', '/union/act_list', '/union/act', '/union/orders']);
});

test('聚推客测通：真实联调分支与密钥不泄漏', async () => {
  const { impl } = mockFetch();
  const def = findChannelDef('jutuike');
  const cfg = {
    apiKey: 'v1:encrypted-placeholder', sid: 'suanli', actId: '', enterpriseAccount: '490068',
    settlementMode: 'contract', feeRateBps: 0, enabledScenes: def.scenes, guideOnly: false
  };
  const res = await testChannel(def, cfg, { live: true, isProd: false, secrets: { apiKey: 'test-key' }, fetchImpl: impl });
  assert.equal(res.ok, true);
  assert.equal(res.mode, 'live');
  assert.equal(res.status, 'connected');
  assert.ok(res.items.some(i => i.item === '活动转链' && i.ok));

  const failing = await jutuike.testConnection({
    apiKey: 'secret-key-should-not-leak',
    fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) })
  });
  assert.equal(failing.ok, false);
  assert.ok(!JSON.stringify(failing).includes('secret-key-should-not-leak'));
});

test('聚推客工具函数：北京时间格式化与状态映射', () => {
  assert.equal(jutuike.formatDateTime('2026-12-17 10:00:00'), '2026-12-17 10:00:00');
  assert.equal(jutuike.mapOrderStatus(0), 'unpaid');
  assert.equal(jutuike.mapOrderStatus(3), 'settled');
  assert.equal(jutuike.mapOrderStatus(4), 'invalid');
});
