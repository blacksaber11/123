'use strict';

/**
 * 真实佣金约束回归：
 * - 渠道回传真实佣金后订单标记 commissionSource=actual，分润/金豆以真实净佣金为基数；
 * - 只有预估佣金（未收到渠道真实佣金）时，结算回调不得发放金豆，需挂起等待真实佣金；
 * - 后续回传真实佣金后，自动重算待结算快照并按真实佣金入账。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createApp } = require('../src/app');
const { hmacHex } = require('../src/security/crypto');
const ordersSvc = require('../src/services/orders');

process.env.HTTP_LOG = '0';
process.env.JOBS_ENABLED = 'false';

async function createTestApp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cps-actual-commission-'));
  const app = await createApp({
    NODE_ENV: 'test', DB_DRIVER: 'file', DATA_DIR: dir, HOST: '127.0.0.1', PORT: '0',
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

async function postWebhook(base, app, payload) {
  const raw = JSON.stringify(payload);
  const ts = String(Date.now());
  const nonce = crypto.randomBytes(6).toString('hex');
  const sign = hmacHex(app.config.webhookSecret, `${ts}\n${nonce}\n${raw}`);
  const res = await fetch(`${base}/api/webhooks/channel/meituan`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-timestamp': ts, 'x-nonce': nonce, 'x-signature': sign },
    body: raw
  });
  const text = await res.text();
  let data = null; try { data = JSON.parse(text); } catch { data = null; }
  return { status: res.status, data, text };
}

async function insertClick(ctx, id, userId, productId) {
  const now = Date.now();
  await ctx.store.insert('click_logs', id, {
    id, clickToken: id, sid: id, productId, channelKey: 'meituan', platform: '美团',
    userId, promoterId: null, shareOnly: false, createdAt: now, updatedAt: now
  });
  return id;
}

test('实际佣金回传后以真实佣金入账；仅有预估佣金时结算回调不发放金豆', async (t) => {
  const { app, base } = await createTestApp(t);
  const ctx = app.ctx;
  const buyer = await loginUser(base, 'actual_buyer_1');

  // 场景 A：order_paid 直接带真实佣金 → 结算即使未重复带佣金，也以历史真实佣金入账
  const cA = 'click_actual_a';
  await insertClick(ctx, cA, buyer.id, 'p5');
  let wh = await postWebhook(base, app, {
    eventType: 'order_paid', status: 'PAID', upstreamOrderId: 'ACT-UP-A1', clickToken: cA,
    productId: 'p5', cGrossCents: 1000, feeRateBps: 0, otherDeductCents: 0, netCCents: 1000
  });
  assert.equal(wh.status, 200, wh.text);
  assert.equal(wh.data.action, 'created');
  let orderA = (await ctx.store.findBy('orders', 'channelOrder', ['meituan', 'ACT-UP-A1']))[0];
  assert.equal(orderA.commissionSource, 'actual');
  assert.equal(orderA.netCCents, 1000);
  wh = await postWebhook(base, app, { eventType: 'order_receipt', status: 'RECEIVED', upstreamOrderId: 'ACT-UP-A1' });
  assert.equal(wh.status, 200, wh.text);
  wh = await postWebhook(base, app, { eventType: 'order_settle', status: 'SETTLED', upstreamOrderId: 'ACT-UP-A1' });
  assert.equal(wh.status, 200, wh.text);
  orderA = await ctx.store.get('orders', orderA.id);
  assert.equal(orderA.status, 'credited');
  assert.equal(orderA.commissionSnapshot.netCCents, 1000);
  assert.equal(orderA.commissionSnapshot.commissionSource, 'actual');

  // 场景 B：只有商品页预估佣金时，order_settle 不带真实佣金 → 挂起不发放金豆，等待真实佣金
  const cB = 'click_actual_b';
  await insertClick(ctx, cB, buyer.id, 'p5');
  wh = await postWebhook(base, app, {
    eventType: 'order_paid', status: 'PAID', upstreamOrderId: 'ACT-UP-B1', clickToken: cB, productId: 'p5'
  });
  assert.equal(wh.status, 200, wh.text);
  let orderB = (await ctx.store.findBy('orders', 'channelOrder', ['meituan', 'ACT-UP-B1']))[0];
  assert.equal(orderB.commissionSource, 'estimated', '商品页预估佣金必须标记为 estimated');
  wh = await postWebhook(base, app, { eventType: 'order_receipt', status: 'RECEIVED', upstreamOrderId: 'ACT-UP-B1' });
  assert.equal(wh.status, 200, wh.text);
  orderB = await ctx.store.get('orders', orderB.id);
  assert.equal(orderB.status, 'pending_review');
  assert.equal(orderB.commissionSnapshot.commissionSource, 'estimated');

  wh = await postWebhook(base, app, { eventType: 'order_settle', status: 'SETTLED', upstreamOrderId: 'ACT-UP-B1' });
  assert.equal(wh.status, 200, wh.text);
  assert.equal(wh.data.deferred, true, '无真实佣金时结算回调应延后处理');
  orderB = await ctx.store.get('orders', orderB.id);
  assert.equal(orderB.status, 'pending_review', '不得按预估佣金入账');
  assert.equal(orderB.creditedAt || null, null);

  // 真实佣金 1200 分回传：重算待结算快照并按真实佣金入账
  wh = await postWebhook(base, app, {
    eventType: 'order_settle', status: 'SETTLED', upstreamOrderId: 'ACT-UP-B1',
    cGrossCents: 1200, feeRateBps: 0, otherDeductCents: 0, netCCents: 1200
  });
  assert.equal(wh.status, 200, wh.text);
  assert.equal(wh.data.action, 'settle', wh.text);
  orderB = await ctx.store.get('orders', orderB.id);
  assert.equal(orderB.status, 'credited');
  assert.equal(orderB.commissionSource, 'actual');
  assert.equal(orderB.netCCents, 1200);
  assert.equal(orderB.commissionSnapshot.netCCents, 1200);
  assert.equal(orderB.commissionSnapshot.commissionSource, 'actual');
  assert.equal(orderB.channelReceivedCents, 1200);
});

test('历史 0 佣金已完结订单在渠道真实佣金回传后可重新核算并入账', async (t) => {
  const { app, base } = await createTestApp(t);
  const ctx = app.ctx;
  const buyer = await loginUser(base, 'actual_buyer_revive');
  const cid = 'click_actual_revive';
  await insertClick(ctx, cid, buyer.id, 'p5');
  const wh = await postWebhook(base, app, {
    eventType: 'order_paid', status: 'PAID', upstreamOrderId: 'ACT-UP-ZERO', clickToken: cid, productId: 'p5',
    cGrossCents: 1000, feeRateBps: 0, otherDeductCents: 0, netCCents: 1000
  });
  assert.equal(wh.status, 200, wh.text);
  let order = (await ctx.store.findBy('orders', 'channelOrder', ['meituan', 'ACT-UP-ZERO']))[0];
  // 模拟历史遗留：此前渠道返回 0 佣金，订单已按 0 佣金完结（未产生任何金豆）
  order = await ctx.store.update('orders', order.id, {
    status: 'completed', cGrossCents: 0, netCCents: 0, commissionSource: 'estimated', creditedBeans: 0,
    commissionSnapshot: { ...(order.commissionSnapshot || {}), cGrossCents: 0, netCCents: 0, chainTotalCents: 0, platformRetentionCents: 0, roles: [], commissionSource: 'estimated' },
    timeline: [...(order.timeline || []), { status: 'completed', label: '历史零佣金完结', at: Date.now(), note: '测试夹具' }],
    updatedAt: Date.now()
  }, { expectedVersion: order._v });

  // 渠道之后回传真实佣金 1200 分：重新打开订单 → 按真实佣金重算快照 → 入账
  const r = await ordersSvc.applyActualCommission(ctx, order.id, {
    cGrossCents: 1200, feeRateBps: 0, otherDeductCents: 0, netCCents: 1200
  }, { source: 'test_refresh', ref: 'ACT-UP-ZERO' });
  assert.equal(r.recalculated, true, JSON.stringify(r));
  let revived = await ctx.store.get('orders', order.id);
  assert.equal(revived.status, 'pending_review');
  assert.equal(revived.netCCents, 1200);
  assert.equal(revived.commissionSource, 'actual');
  assert.equal(revived.commissionSnapshot.netCCents, 1200);
  assert.equal(revived.commissionSnapshot.commissionSource, 'actual');
  assert.ok(revived.commissionSnapshot.roles.length >= 1, '应按真实佣金重新生成分润角色');

  // 正常结算入账
  const sr = await ordersSvc.settleOrderInternal(ctx, order.id, {
    force: true, actor: { type: 'system', id: 'test', name: 'test', role: 'system' },
    nowMs: Date.now(), channelReceived: true, requireActualCommission: true,
    channelReceivedCents: 1200, channelSettleRef: 'test:ACT-UP-ZERO'
  });
  assert.equal(sr.ok, true, JSON.stringify(sr));
  revived = await ctx.store.get('orders', order.id);
  assert.equal(revived.status, 'credited');
  assert.equal(revived.commissionSnapshot.netCCents, 1200);
});

test('渠道真实佣金后续修正为 0 时必须覆盖历史 actual 金额，不得按旧金额结算', async (t) => {
  const { app, base } = await createTestApp(t);
  const ctx = app.ctx;
  const buyer = await loginUser(base, 'actual_buyer_zero_fix');
  const cid = 'click_actual_zero_fix';
  await insertClick(ctx, cid, buyer.id, 'p5');
  const wh = await postWebhook(base, app, {
    eventType: 'order_paid', status: 'PAID', upstreamOrderId: 'ACT-UP-ZEROFIX', clickToken: cid, productId: 'p5',
    cGrossCents: 1000, feeRateBps: 0, otherDeductCents: 0, netCCents: 1000
  });
  assert.equal(wh.status, 200, wh.text);
  const order = (await ctx.store.findBy('orders', 'channelOrder', ['meituan', 'ACT-UP-ZEROFIX']))[0];
  assert.equal(order.commissionSource, 'actual');
  assert.equal(order.netCCents, 1000);
  const channelSync = require('../src/integrations/channelSync');
  await channelSync.progressOrder(ctx, order.id, {
    status: 'settled', commissionCents: 0, orderSn: 'ACT-UP-ZEROFIX',
    payCents: order.payAmountCents, orderCents: order.payAmountCents
  }, 'meituan', Date.now());
  const after = await ctx.store.get('orders', order.id);
  assert.equal(after.netCCents, 0, '上游明确回传 0 佣金时应覆盖历史 actual 金额');
  assert.notEqual(after.status, 'credited', '0 佣金不得继续入账');
});
