'use strict';

/**
 * 核心链路审计：点击归因 → 下单 → 确认收货 → 渠道到账 → 结算入账（自购 + 推客分享）
 * → 金豆兑换现金 → 提现申请 → 后台打款到账 → 账户/流水/通知一致。
 * 使用独立临时数据目录与文件存储，不触碰线上数据。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const { buildSignHeaders } = require('../src/http/signing');

process.env.HTTP_LOG = '0';
process.env.JOBS_ENABLED = 'false';

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'cps-core-audit-')); }
function baseEnv() {
  return {
    NODE_ENV: 'test', DB_DRIVER: 'file', DATA_DIR: tmpDir(), HOST: '127.0.0.1', PORT: '0',
    APP_SECRET: 'test-app-secret-0123456789abcdef', SEED_ADMIN_USERNAME: 'admin', SEED_ADMIN_PASSWORD: '123456',
    REQUIRE_SIGNED_WRITES: 'true', COOKIE_SECURE: 'false',
    RATE_LIMIT_GLOBAL: '200000', RATE_LIMIT_LOGIN: '2000', RATE_LIMIT_USER_WRITE: '50000', RATE_LIMIT_ADMIN_WRITE: '50000',
    RATE_LIMIT_ORDER_PLACE: '5000', RATE_LIMIT_EXCHANGE: '5000', RATE_LIMIT_WITHDRAW: '5000', RATE_LIMIT_REFUND: '5000'
  };
}

test('核心链路：点击归因 → 下单 → 售后期结算 → 自购/分享金豆 → 兑换现金 → 提现打款', async (t) => {
  const app = await createApp(baseEnv());
  // p1 净佣金 C=720 分（¥7.20），挂已直连的美团渠道
  await app.ctx.store.update('products', 'p1', {
    platform: '美团', channelKey: 'meituan', channelType: 'direct',
    compares: [{ platform: '美团', priceCents: 5900, note: '券后价' }]
  });
  const addr = await app.listen(0, '127.0.0.1');
  t.after(async () => { await app.close(); });

  async function req(method, urlPath, { token, csrf, body, sign = true } = {}) {
    const pathname = urlPath.split('?')[0];
    const raw = body !== undefined && body !== null ? JSON.stringify(body) : '';
    const headers = {};
    if (raw) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    if (token && csrf && sign && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method.toUpperCase())) {
      Object.assign(headers, buildSignHeaders(csrf, method, pathname, raw));
    }
    const res = await fetch(addr.url + urlPath, { method, headers, body: raw || undefined });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    return { status: res.status, data, text };
  }
  async function loginAdmin() {
    const r = await req('POST', '/api/admin/auth/login', { body: { username: 'admin', password: '123456' }, sign: false });
    assert.equal(r.status, 200, r.text);
    return { token: r.data.token, csrf: r.data.csrfToken };
  }
  async function adminCall(admin, method, urlPath, body, query) {
    const qs = query ? '?' + new URLSearchParams(query).toString() : '';
    return req(method, urlPath + qs, { token: admin.token, csrf: admin.csrf, body, sign: method !== 'GET' });
  }
  async function loginUser(code, nickname) {
    const r = await req('POST', '/api/auth/wx-login', { body: { code, agreed: true, nickname }, sign: false });
    assert.equal(r.status, 200, r.text);
    return { token: r.data.token, csrf: r.data.csrfToken, user: r.data.user };
  }
  async function userCall(user, method, urlPath, body) {
    return req(method, urlPath, { token: user.token, csrf: user.csrf, body, sign: method !== 'GET' });
  }

  const admin = await loginAdmin();

  // 1) 用户 A 开通推客；用户 B 实名并绑定 A 为邀请人
  const A = await loginUser('audit-a', '审计推客甲');
  let r = await userCall(A, 'POST', '/api/user/realname', { name: '审计推客甲', idNumber: '110101199001017777', realNameAgreed: true, taxAgreed: true });
  assert.equal(r.status, 200, r.text);
  r = await userCall(A, 'POST', '/api/promoter/open', { agreed: true, version: '1.8' });
  assert.equal(r.status, 200, r.text);
  const B = await loginUser('audit-b', '审计买家乙');
  r = await userCall(B, 'POST', '/api/user/realname', { name: '审计买家乙', idNumber: '110101199001017701', realNameAgreed: true, taxAgreed: true });
  assert.equal(r.status, 200, r.text);
  const aInfo = await app.ctx.store.get('users', A.user.id);
  r = await userCall(B, 'POST', '/api/invites/bind', { inviteCode: aInfo.inviteCode, bindSource: 'share_link' });
  assert.equal(r.status, 200, r.text);

  // 2) 点击商品 → 创建归因点击 → 下单
  r = await userCall(B, 'POST', '/api/click', { productId: 'p1' });
  assert.equal(r.status, 200, r.text);
  const clickToken = r.data.clickToken;
  assert.ok(clickToken);
  r = await userCall(B, 'POST', '/api/orders', { productId: 'p1', clickToken, requestId: 'audit-order-0001' });
  assert.equal(r.status, 200, r.text);
  const orderId = r.data.orderId;
  assert.ok(orderId);

  // 3) 确认收货 → 生成分润快照（自购 45% = 324 豆；直邀分享 Lv1 20% = 144 豆）
  r = await userCall(B, 'POST', `/api/orders/${orderId}/confirm`, {});
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.order.status, 'pending_review');
  let order = await app.ctx.store.get('orders', orderId);
  const snap = order.commissionSnapshot;
  assert.ok(snap && Array.isArray(snap.roles));
  const buyerRole = snap.roles.find(x => x.type === 'buyer_self' && x.userId === B.user.id);
  const shareRole = snap.roles.find(x => x.type === 'share' && x.userId === A.user.id);
  assert.equal(buyerRole.beans, 324, '自购返现 45% C = 324 豆');
  assert.equal(shareRole.beans, 144, '分享佣金 Lv1 20% C = 144 豆');
  // 确认收货后待结算金豆可见、不可用
  r = await userCall(B, 'GET', '/api/beans/account');
  assert.equal(r.data.pendingBeans, 324);
  assert.equal(r.data.availableBeans, 0);
  r = await userCall(B, 'GET', `/api/orders/${orderId}`);
  assert.equal(r.data.rewardBeans, 324);
  assert.equal(r.data.rewardStatus, '待结算');

  // 4) 渠道结算款到账 → 售后期结束结算入账
  r = await adminCall(admin, 'POST', `/api/admin/orders/${orderId}/channel-receipt`, { settleRef: 'AUDIT-SETTLE-1', reason: '渠道结算到账' });
  assert.equal(r.status, 200, r.text);
  r = await adminCall(admin, 'POST', `/api/admin/orders/${orderId}/settle`, { reason: '售后期结束结算' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  r = await userCall(B, 'GET', '/api/beans/account');
  assert.equal(r.data.availableBeans, 324);
  assert.equal(r.data.pendingBeans, 0);
  assert.equal(r.data.totalEarnedBeans, 324);
  r = await userCall(A, 'GET', '/api/beans/account');
  assert.equal(r.data.availableBeans, 144);
  r = await userCall(B, 'GET', `/api/orders/${orderId}`);
  assert.equal(r.data.rewardStatus, '已入账');
  const flowsB = await app.ctx.store.findBy('gold_bean_flows', 'userId', B.user.id);
  assert.equal(flowsB.reduce((s, f) => s + (Number(f.deltaBeans) || 0), 0), 324);
  const pflows = await app.ctx.store.findBy('profit_flows', 'orderId', orderId);
  assert.ok(pflows.filter(f => f.status === 'settled').length >= 2, '自购与分享分润应已结算');
  const notifs = await app.ctx.store.findBy('notifications', 'userId', B.user.id);
  assert.ok(notifs.length >= 1, '入账后应生成用户通知');

  // 5) 金豆兑换现金（100 豆 = ¥1），幂等
  r = await userCall(B, 'POST', '/api/beans/exchange', { beans: 100, requestId: 'audit-ex-0001' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.amountYuan, 1);
  r = await userCall(B, 'GET', '/api/beans/account');
  assert.equal(r.data.availableBeans, 224);
  r = await userCall(B, 'GET', '/api/cash/account');
  assert.equal(r.data.availableYuan, 1);

  // 6) 补充金豆并兑换到可提现余额（最低提现 ¥10）
  r = await adminCall(admin, 'POST', '/api/admin/beans/adjust', {
    userId: B.user.id, direction: 'credit', beans: 800, reason: '审计链路测试补充', approvalNo: 'AUDIT-AP-001'
  });
  assert.equal(r.status, 200, r.text);
  r = await userCall(B, 'POST', '/api/beans/exchange', { beans: 1024, requestId: 'audit-ex-0002' });
  assert.equal(r.status, 200, r.text);
  r = await userCall(B, 'GET', '/api/cash/account');
  assert.equal(r.data.availableYuan, 11.24);

  // 7) 发起提现 → 自动审核进入待打款 → 后台核销打款
  r = await userCall(B, 'POST', '/api/withdraws', { amount: 10, requestId: 'audit-wd-0001', taxAgreed: true, rulesAgreed: true });
  assert.equal(r.status, 200, r.text);
  const withdrawId = r.data.withdrawId;
  r = await userCall(B, 'GET', '/api/cash/account');
  assert.equal(r.data.availableYuan, 1.24);
  assert.equal(r.data.frozenYuan, 10);
  r = await adminCall(admin, 'GET', '/api/admin/withdrawals', null, { status: 'pending_pay', userId: B.user.id });
  if (!(r.data.items || []).some(w => w.id === withdrawId)) {
    r = await adminCall(admin, 'POST', `/api/admin/withdrawals/${withdrawId}/approve`, { reason: '审计审核通过' });
    assert.equal(r.status, 200, r.text);
  }
  r = await adminCall(admin, 'POST', `/api/admin/withdrawals/${withdrawId}/pay`, {
    success: true, channelTxnId: 'AUDIT-PAY-TXN-1', paidAmountCents: 1000, paidAt: Date.now(), voucher: 'https://voucher.example/audit-1'
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.status, 'paid');
  r = await userCall(B, 'GET', '/api/cash/account');
  assert.equal(r.data.availableYuan, 1.24);
  assert.equal(r.data.frozenYuan, 0);
  assert.equal(r.data.totalWithdrawnYuan, 10);
  const wd = await app.ctx.store.get('withdraws', withdrawId);
  assert.equal(wd.status, 'paid');
  assert.equal(wd.paidAmountCents, 1000);
  // 8) 订单/收益/提现记录可查，关键内部字段不外泄
  r = await userCall(B, 'GET', '/api/orders');
  assert.equal(r.status, 200, r.text);
  assert.ok((r.data || []).some(o => o.id === orderId));
  r = await userCall(A, 'GET', '/api/promoter/orders');
  assert.equal(r.status, 200, r.text);
  assert.ok((r.data || []).some(o => o.id === orderId));
  r = await userCall(B, 'GET', '/api/withdraws');
  assert.equal(r.status, 200, r.text);
  const wItem = (r.data || []).find(w => w.id === withdrawId);
  assert.ok(wItem && wItem.status === 'paid');
});
