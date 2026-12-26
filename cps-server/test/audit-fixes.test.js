'use strict';

/**
 * 本轮代码优化回归测试：
 * - 自动兜底归因仅在同一渠道候选点击唯一用户时生效，多用户候选不猜测、进入死信人工核实；
 * - 渠道回调处理失败返回 503 并释放 nonce/事件占位，渠道重投成功后自动回收死信；
 * - 回调实付金额归一化、已入账订单按 refundCents 部分退款冲正；
 * - 跨渠道同一上游订单号查重复用本地订单。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createApp } = require('../src/app');
const channelSync = require('../src/integrations/channelSync');
const orders = require('../src/services/orders');
const { hmacHex } = require('../src/security/crypto');

process.env.HTTP_LOG = '0';
process.env.JOBS_ENABLED = 'false';

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'cps-audit-fixes-')); }

async function createTestApp(t) {
  const app = await createApp({
    NODE_ENV: 'test', DB_DRIVER: 'file', DATA_DIR: tmpDir(), HOST: '127.0.0.1', PORT: '0',
    APP_SECRET: 'test-app-secret-0123456789abcdef', SEED_ADMIN_USERNAME: 'admin', SEED_ADMIN_PASSWORD: '123456',
    REQUIRE_SIGNED_WRITES: 'true', COOKIE_SECURE: 'false',
    RATE_LIMIT_GLOBAL: '200000', RATE_LIMIT_LOGIN: '2000', RATE_LIMIT_USER_WRITE: '50000', RATE_LIMIT_ADMIN_WRITE: '50000',
    RATE_LIMIT_ORDER_PLACE: '5000', RATE_LIMIT_EXCHANGE: '5000', RATE_LIMIT_WITHDRAW: '5000', RATE_LIMIT_REFUND: '5000'
  });
  const addr = await app.listen(0, '127.0.0.1');
  t.after(async () => { await app.close(); });
  return { app, base: addr.url };
}

async function loginUser(base, code, nickname) {
  const res = await fetch(base + '/api/auth/wx-login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, agreed: true, nickname })
  });
  const data = await res.json();
  assert.equal(res.status, 200, JSON.stringify(data));
  return { token: data.token, csrf: data.csrfToken, user: data.user };
}

async function postWebhook(base, app, channel, payload, opts = {}) {
  const raw = JSON.stringify(payload);
  const ts = String(opts.timestamp || Date.now());
  const nonce = opts.nonce || crypto.randomBytes(8).toString('hex');
  const sign = hmacHex(opts.secret || app.config.webhookSecret, `${ts}\n${nonce}\n${raw}`);
  const res = await fetch(`${base}/api/webhooks/channel/${channel}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-timestamp': ts, 'x-nonce': nonce, 'x-signature': sign },
    body: raw
  });
  const text = await res.text();
  let data = null; try { data = JSON.parse(text); } catch { data = null; }
  return { status: res.status, data, text };
}

function insertClick(ctx, id, userId, createdAt, extra = {}) {
  return ctx.store.insert('click_logs', id, {
    id, clickToken: id, sid: id, productId: 'p5', channelKey: 'meituan', platform: '美团',
    userId, promoterId: null, shareOnly: false, createdAt, updatedAt: createdAt, ...extra
  });
}

test('归因兜底：多用户候选不自动归属，唯一候选仍可兜底', async (t) => {
  const { app, base } = await createTestApp(t);
  const ctx = app.ctx;
  const u1 = await loginUser(base, 'audit_buyer_1', '审计买家1');
  const u2 = await loginUser(base, 'audit_buyer_2', '审计买家2');
  const now = Date.now();
  const c1 = 'audit_click_u1';
  const c2 = 'audit_click_u2';
  await insertClick(ctx, c1, u1.user.id, now - 60000);
  await insertClick(ctx, c2, u2.user.id, now - 30000);

  const channel = await ctx.store.get('channels', 'meituan');
  assert.equal(channel.status, 'connected');
  let payload = null;
  const fetchImpl = async (url, init) => {
    const b = JSON.parse(init.body);
    const list = payload && b.platform === 1 ? [payload] : [];
    return { ok: true, status: 200, text: async () => JSON.stringify({ code: 0, message: 'success', data: { dataList: list } }) };
  };

  // 1) 两个用户近期都有该渠道点击，订单无 sid → 归属不明确，不得随机归属
  payload = {
    orderId: 'MT-AUDIT-AMB-1', status: 2, payPrice: '19.90', profit: '1.40',
    productName: '审计测试套餐', productId: 'p5', payTime: Math.floor(now / 1000)
  };
  const amb = await channelSync.syncChannelOrders(ctx, channel, {
    fetchImpl, endpoint: 'https://mock.meituan.test/cps_open/common/api/v1/query_order',
    windowMinutes: 60, maxWindows: 1
  });
  assert.equal(amb.created, 0, JSON.stringify(amb));
  assert.equal(amb.unmatched, 1, JSON.stringify(amb));
  assert.equal((await ctx.store.findBy('orders', 'channelOrder', ['meituan', 'MT-AUDIT-AMB-1'])).length, 0);

  // 2) 仅剩一个候选用户时，兜底归因仍生效（不降低正常归因能力）
  await ctx.store.remove('click_logs', c2);
  payload = {
    orderId: 'MT-AUDIT-UNIQ-1', status: 2, payPrice: '19.90', profit: '1.40',
    productName: '审计测试套餐', productId: 'p5', payTime: Math.floor(now / 1000) + 5
  };
  const uniq = await channelSync.syncChannelOrders(ctx, channel, {
    fetchImpl, endpoint: 'https://mock.meituan.test/cps_open/common/api/v1/query_order',
    windowMinutes: 60, maxWindows: 1
  });
  assert.equal(uniq.created, 1, JSON.stringify(uniq));
  const order = (await ctx.store.findBy('orders', 'channelOrder', ['meituan', 'MT-AUDIT-UNIQ-1']))[0];
  assert.ok(order);
  assert.equal(order.buyerId, u1.user.id);
});

test('回调链路：失败可重投并回收死信，实付归一化、部分退款与跨渠道查重', async (t) => {
  const { app, base } = await createTestApp(t);
  const ctx = app.ctx;
  const u1 = await loginUser(base, 'audit_wh_buyer', '回调买家');
  const now = Date.now();
  const clickId = 'audit_click_wh';
  await insertClick(ctx, clickId, u1.user.id, now - 1000);

  // 1) 处理过程出现瞬时异常：返回 503 可重试，保留死信并释放 nonce
  const ts = String(Date.now());
  const nonce = 'auditnonce0001';
  const paidPayload = {
    eventType: 'order_paid', status: 'PAID', upstreamOrderId: 'WH-AUDIT-1',
    clickToken: clickId, productId: 'p5', payCents: 1500
  };
  const origFindBy = ctx.store.findBy.bind(ctx.store);
  let failOnce = true;
  ctx.store.findBy = async (...args) => {
    if (failOnce && args[1] === 'channelOrder') { failOnce = false; throw new Error('模拟存储瞬时失败'); }
    return origFindBy(...args);
  };
  const first = await postWebhook(base, app, 'meituan', paidPayload, { timestamp: ts, nonce });
  assert.equal(first.status, 503, first.text);
  assert.equal(first.data.retryable, true);
  assert.equal(first.data.ok, false);
  const dead = (await ctx.store.list('dead_letters')).find((d) => d.refId === 'WH-AUDIT-1');
  assert.ok(dead && dead.queue === 'webhook_order_sync' && dead.status === 'pending' && dead.channelKey === 'meituan');

  // 2) 渠道以同一 nonce/时间戳重投：不受 nonce 拦截，成功建单并回收死信
  const retry = await postWebhook(base, app, 'meituan', paidPayload, { timestamp: ts, nonce });
  assert.equal(retry.status, 200, retry.text);
  assert.equal(retry.data.action, 'created');
  const created = (await ctx.store.findBy('orders', 'channelOrder', ['meituan', 'WH-AUDIT-1']))[0];
  assert.ok(created);
  assert.equal(created.payAmountCents, 1500, '回调实付金额应归一化到订单');
  assert.ok(created.savedCents >= 0);
  const deadAfter = await ctx.store.get('dead_letters', dead.id);
  assert.equal(deadAfter.status, 'resolved', '重试成功后死信应自动标记已解决');

  // 3) 跨渠道查重：同上游单号在其它渠道可复用本地订单
  const across = await orders.findOrderAcrossChannels(ctx, 'jutuike', 'WH-AUDIT-1');
  assert.ok(across && across.id === created.id, '跨渠道应命中同一本地订单，避免重复建单');
  assert.equal(await orders.findOrderAcrossChannels(ctx, 'jutuike', 'WH-AUDIT-NOT-EXIST'), null);

  // 4) 已入账订单部分退款：按 refundCents 比例冲正，不整单作废
  const fresh = await ctx.store.get('orders', created.id);
  await ctx.store.update('orders', created.id, { status: 'credited' }, { expectedVersion: fresh._v });
  const partial = await postWebhook(base, app, 'meituan', {
    eventType: 'order_refund', status: 'PARTIAL_REFUNDED', upstreamOrderId: 'WH-AUDIT-1', refundCents: 500, reason: '部分退款'
  });
  assert.equal(partial.status, 200, partial.text);
  assert.equal(partial.data.action, 'refunded');
  const afterPartial = await ctx.store.get('orders', created.id);
  assert.equal(afterPartial.status, 'credited', '部分退款不应将订单整单冲正');
  assert.equal(afterPartial.partialRefundedCents, 500);
  const secondPartial = await postWebhook(base, app, 'meituan', {
    eventType: 'order_refund', status: 'PARTIAL_REFUNDED', upstreamOrderId: 'WH-AUDIT-1', refundCents: 400, reason: '第二笔部分退款'
  });
  assert.equal(secondPartial.status, 200, secondPartial.text);
  assert.equal(secondPartial.data.duplicate, undefined, '不同金额的部分退款不得被幂等键吞掉');
  const afterSecondPartial = await ctx.store.get('orders', created.id);
  assert.equal(afterSecondPartial.partialRefundedCents, 900);

  // 5) 无 refundCents 的退款按全额冲正剩余金额
  const full = await postWebhook(base, app, 'meituan', {
    eventType: 'order_refund', status: 'REFUNDED', upstreamOrderId: 'WH-AUDIT-1', reason: '全额退款'
  });
  assert.equal(full.status, 200, full.text);
  const afterFull = await ctx.store.get('orders', created.id);
  assert.equal(afterFull.status, 'reversed');
  assert.equal(afterFull.partialRefundedCents, 1500);
});

test('入账前部分退款不得按全额退款冲正，转人工核对并保留原订单', async (t) => {
  const { app, base } = await createTestApp(t);
  const ctx = app.ctx;
  const u1 = await loginUser(base, 'audit_precredit_buyer', '入账前退款买家');
  const clickId = 'audit_click_precredit';
  await insertClick(ctx, clickId, u1.user.id, Date.now() - 1000);
  const paid = await postWebhook(base, app, 'meituan', {
    eventType: 'order_paid', status: 'PAID', upstreamOrderId: 'WH-PRECREDIT-1',
    clickToken: clickId, productId: 'p5', payCents: 2000,
    cGrossCents: 1000, feeRateBps: 0, otherDeductCents: 0, netCCents: 1000
  });
  assert.equal(paid.status, 200, paid.text);
  const order = (await ctx.store.findBy('orders', 'channelOrder', ['meituan', 'WH-PRECREDIT-1']))[0];
  assert.ok(order);
  assert.equal(order.status, 'paid');

  const partial = await postWebhook(base, app, 'meituan', {
    eventType: 'order_refund', status: 'PARTIAL_REFUNDED', upstreamOrderId: 'WH-PRECREDIT-1',
    refundCents: 500, reason: '入账前部分退款'
  });
  assert.equal(partial.status, 200, partial.text);
  assert.equal(partial.data.action, 'refund_review', partial.text);
  const after = await ctx.store.get('orders', order.id);
  assert.equal(after.status, 'paid', '入账前部分退款不得整单冲正');
  assert.equal(after.netCCents, 1000, '不得清空待结算佣金');
  assert.equal(after.riskFlag, 'partial_refund_pre_credit');
  const alerts = await ctx.store.list('alerts', (a) => a && a.refId === order.id && /入账前部分退款/.test(a.title || ''));
  assert.ok(alerts.length >= 1, '应生成人工核对告警');
});
