'use strict';

/**
 * 聚推客无 sid 活动（美团霸王餐 / 试吃官 / 赏金红包等）订单归因回归：
 * - 上游订单返回空 sid 时，按同活动「订单时间之前最近一次点击」归因；
 * - 最近 10 分钟内同活动出现多个不同用户点击时判定为不明确，进入待归因队列而不串户；
 * - 真实佣金大于 0 时按真实佣金写入订单。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const jutuikeSync = require('../src/integrations/jutuikeSync');

process.env.HTTP_LOG = '0';
process.env.JOBS_ENABLED = 'false';

function bjTime(ms) {
  const d = new Date(ms + 8 * 3600000);
  const p = n => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

async function createTestApp(t) {
  const app = await createApp({
    NODE_ENV: 'test', DB_DRIVER: 'file', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'cps-jtk-attr-')),
    HOST: '127.0.0.1', PORT: '0',
    APP_SECRET: 'test-app-secret-0123456789abcdef', SEED_ADMIN_USERNAME: 'admin', SEED_ADMIN_PASSWORD: '123456',
    REQUIRE_SIGNED_WRITES: 'true', COOKIE_SECURE: 'false',
    RATE_LIMIT_GLOBAL: '200000', RATE_LIMIT_LOGIN: '2000', RATE_LIMIT_USER_WRITE: '50000', RATE_LIMIT_ADMIN_WRITE: '50000',
    RATE_LIMIT_ORDER_PLACE: '5000', RATE_LIMIT_EXCHANGE: '5000', RATE_LIMIT_WITHDRAW: '5000', RATE_LIMIT_REFUND: '5000'
  });
  const addr = await app.listen(0, '127.0.0.1');
  t.after(async () => { await app.close(); });
  return { app, base: addr.url };
}

async function loginUser(base, code) {
  const res = await fetch(base + '/api/auth/wx-login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, agreed: true, nickname: code })
  });
  const data = await res.json();
  assert.equal(res.status, 200, JSON.stringify(data));
  return data.user;
}

function insertClick(ctx, id, userId, productId, createdAt) {
  return ctx.store.insert('click_logs', id, {
    id, clickToken: id, sid: id, channelKey: 'jutuike', productId, activityId: productId, actId: 138,
    platform: '美团', userId, promoterId: null, shareOnly: false, createdAt, updatedAt: createdAt
  });
}

function mockJutuikeOrder(apiKey, order) {
  const fetchImpl = async (url) => {
    assert.ok(String(url).includes('/union/orders'));
    return {
      ok: true, status: 200,
      json: async () => ({
        code: 1, msg: 'success',
        data: { total: 1, per_page: 100, current_page: 1, last_page: 1, data: [order] }
      })
    };
  };
  return fetchImpl;
}

test('无 sid 的美团霸王餐订单按同活动最近点击归因，多用户临近点击进入待归因', async (t) => {
  const { app, base } = await createTestApp(t);
  const ctx = app.ctx;
  const uHot = await loginUser(base, 'jtk_attr_hot');
  const uOld = await loginUser(base, 'jtk_attr_old');

  const orderMs = Date.now() - 30 * 60000; // 30 分钟前支付
  // uOld 2 小时前点击，uHot 订单前 5 分钟点击同一活动
  await insertClick(ctx, 'sclkold0000000000000001', uOld.id, 'jutuike_138', orderMs - 2 * 3600000);
  await insertClick(ctx, 'sclkhot0000000000000001', uHot.id, 'jutuike_138', orderMs - 5 * 60000);

  const order = {
    order_sn: 'BWC-TEST-0001', act_id: 138, act_name: '美团霸王餐活动', sid: '', brand_id: 1,
    order_title: '霸王餐测试订单', status: 3, pay_price: '19.90', order_price: '19.90',
    jtk_share_fee: '0.50', create_time: bjTime(orderMs), pay_time: bjTime(orderMs), modified_time: bjTime(orderMs)
  };
  const res = await jutuikeSync.syncOrders(ctx, { ...(await ctx.store.get('channels', 'jutuike')), key: 'jutuike' }, {
    apiKey: 'test-key', fetchImpl: mockJutuikeOrder('test-key', order),
    rangeStartMs: orderMs - 60000, rangeEndMs: orderMs + 60000,
    skipCursorUpdate: true, includeDouyinLocal: false, sweepPayTime: false
  });
  assert.equal(res.created, 1, JSON.stringify(res));
  const created = (await ctx.store.findBy('orders', 'channelOrder', ['jutuike', 'BWC-TEST-0001']))[0];
  assert.ok(created);
  assert.equal(created.userId, uHot.id, '应归属最近点击同一活动的用户');
  assert.equal(created.commissionSource, 'actual');
  assert.equal(created.netCCents, 50, '真实佣金 0.50 元 = 50 分');
  assert.match(created.timeline.map(x => x.note || '').join(' '), /自动归因/);

  // 场景二：最近 10 分钟内两个不同用户都点击同一活动 → 无法判定，不自动建单
  const order2Ms = Date.now() - 20 * 60000;
  await insertClick(ctx, 'sclka000000000000000001', uOld.id, 'jutuike_138', order2Ms - 3 * 60000);
  await insertClick(ctx, 'sclkb000000000000000002', uHot.id, 'jutuike_138', order2Ms - 1 * 60000);
  const order2 = {
    ...order, order_sn: 'BWC-TEST-0002', create_time: bjTime(order2Ms), pay_time: bjTime(order2Ms), modified_time: bjTime(order2Ms)
  };
  const res2 = await jutuikeSync.syncOrders(ctx, { ...(await ctx.store.get('channels', 'jutuike')), key: 'jutuike' }, {
    apiKey: 'test-key', fetchImpl: mockJutuikeOrder('test-key', order2),
    rangeStartMs: order2Ms - 60000, rangeEndMs: order2Ms + 60000,
    skipCursorUpdate: true, includeDouyinLocal: false, sweepPayTime: false
  });
  assert.equal(res2.created, 0, JSON.stringify(res2));
  assert.equal(res2.unmatched, 1, JSON.stringify(res2));
  assert.equal((await ctx.store.findBy('orders', 'channelOrder', ['jutuike', 'BWC-TEST-0002'])).length, 0);
});

test('无 sid 订单带活动ID但该活动无点击时不得跨活动兜底，30分钟内多用户点击判为待归因', async (t) => {
  const { app, base } = await createTestApp(t);
  const ctx = app.ctx;
  const u1 = await loginUser(base, 'jtk_attr_act_only');
  const u2 = await loginUser(base, 'jtk_attr_act_two');

  const orderMs = Date.now() - 15 * 60000;
  await insertClick(ctx, 'sclkother00000000000001', u1.id, 'jutuike_138', orderMs - 5 * 60000);

  // 场景一：订单明确是活动 999，但 999 没有任何点击（只有活动 138 有点击）→ 必须进入待归因，不能借用 138 的点击
  const orderOther = {
    order_sn: 'BWC-TEST-0003', act_id: 999, act_name: '美团霸王餐活动', sid: '', brand_id: 1,
    order_title: '霸王餐跨活动订单', status: 3, pay_price: '19.90', order_price: '19.90',
    jtk_share_fee: '0.50', create_time: bjTime(orderMs), pay_time: bjTime(orderMs), modified_time: bjTime(orderMs)
  };
  const r1 = await jutuikeSync.syncOrders(ctx, { ...(await ctx.store.get('channels', 'jutuike')), key: 'jutuike' }, {
    apiKey: 'test-key', fetchImpl: mockJutuikeOrder('test-key', orderOther),
    rangeStartMs: orderMs - 60000, rangeEndMs: orderMs + 60000,
    skipCursorUpdate: true, includeDouyinLocal: false, sweepPayTime: false
  });
  assert.equal(r1.created, 0, JSON.stringify(r1));
  assert.equal(r1.unmatched, 1, JSON.stringify(r1));
  assert.equal((await ctx.store.findBy('orders', 'channelOrder', ['jutuike', 'BWC-TEST-0003'])).length, 0);

  // 场景二：同一活动 30 分钟内两个不同用户先后点击（相隔 20 分钟），归属不明确 → 待归因
  const order2Ms = Date.now() - 10 * 60000;
  await insertClick(ctx, 'sclkfar000000000000001', u1.id, 'jutuike_138', order2Ms - 25 * 60000);
  await insertClick(ctx, 'sclknear00000000000001', u2.id, 'jutuike_138', order2Ms - 5 * 60000);
  const order2 = {
    ...orderOther, order_sn: 'BWC-TEST-0004', act_id: 138,
    create_time: bjTime(order2Ms), pay_time: bjTime(order2Ms), modified_time: bjTime(order2Ms)
  };
  const r2 = await jutuikeSync.syncOrders(ctx, { ...(await ctx.store.get('channels', 'jutuike')), key: 'jutuike' }, {
    apiKey: 'test-key', fetchImpl: mockJutuikeOrder('test-key', order2),
    rangeStartMs: order2Ms - 60000, rangeEndMs: order2Ms + 60000,
    skipCursorUpdate: true, includeDouyinLocal: false, sweepPayTime: false
  });
  assert.equal(r2.created, 0, JSON.stringify(r2));
  assert.equal(r2.unmatched, 1, JSON.stringify(r2));
  assert.equal((await ctx.store.findBy('orders', 'channelOrder', ['jutuike', 'BWC-TEST-0004'])).length, 0);
});
