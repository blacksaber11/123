'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const { buildSignHeaders } = require('../src/http/signing');

process.env.HTTP_LOG = '0';
process.env.JOBS_ENABLED = 'false';

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'cps-commission-v2-')); }

test('分润 v2：未开通用户自购返现、分享需开通推客、单人专属佣金覆盖', async (t) => {
  const app = await createApp({
    NODE_ENV: 'test', DB_DRIVER: 'file', DATA_DIR: tmpDir(), HOST: '127.0.0.1', PORT: '0',
    APP_SECRET: 'test-app-secret-0123456789abcdef', SEED_ADMIN_USERNAME: 'admin', SEED_ADMIN_PASSWORD: '123456',
    REQUIRE_SIGNED_WRITES: 'true', COOKIE_SECURE: 'false',
    RATE_LIMIT_GLOBAL: '200000', RATE_LIMIT_LOGIN: '2000', RATE_LIMIT_USER_WRITE: '50000', RATE_LIMIT_ADMIN_WRITE: '50000',
    RATE_LIMIT_ORDER_PLACE: '5000', RATE_LIMIT_EXCHANGE: '5000', RATE_LIMIT_WITHDRAW: '5000', RATE_LIMIT_REFUND: '5000'
  });
  // 合规变更：拼多多渠道已从公开端下线，分润测试商品 p1 改由已接入且合规的美团渠道承载（净佣金参数不变）
  await app.ctx.store.update('products', 'p1', {
    platform: '美团', channelKey: 'meituan', channelType: 'direct',
    compares: [{ platform: '美团', priceCents: 5900, note: '券后价' }]
  });
  const addr = await app.listen(0, '127.0.0.1');
  const base = addr.url;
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
    const res = await fetch(base + urlPath, { method, headers, body: raw || undefined });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    return { status: res.status, data, text };
  }
  async function loginAdmin(username, password) {
    const r = await req('POST', '/api/admin/auth/login', { body: { username, password }, sign: false });
    assert.equal(r.status, 200, r.text);
    return { token: r.data.token, csrf: r.data.csrfToken, user: r.data.user };
  }
  async function adminCall(admin, method, urlPath, body) {
    return req(method, urlPath, { token: admin.token, csrf: admin.csrf, body, sign: method !== 'GET' });
  }
  async function loginUser(code, nickname) {
    const r = await req('POST', '/api/auth/wx-login', { body: { code, agreed: true, nickname }, sign: false });
    assert.equal(r.status, 200, r.text);
    return { token: r.data.token, csrf: r.data.csrfToken, user: r.data.user };
  }
  async function userCall(user, method, urlPath, body) {
    return req(method, urlPath, { token: user.token, csrf: user.csrf, body, sign: method !== 'GET' });
  }
  async function grantFor(reviewer, action, target) {
    const r = await adminCall(reviewer, 'POST', '/api/admin/review-grants', { action, target });
    assert.equal(r.status, 200, r.text);
    return r.data.grantId;
  }

  const superAdmin = await loginAdmin('admin', '123456');
  const financeAdmin = await loginAdmin('finance', '123456');

  // 默认分润配置为 v5 单层规则（自购 45% 全等级一致）
  let r = await adminCall(superAdmin, 'GET', '/api/admin/configs/commission');
  assert.equal(r.status, 200, r.text);
  const cfg = r.data.config;
  assert.equal(cfg.version, 5);
  assert.deepEqual(cfg.rSelf, { 1: 4500, 2: 4500, 3: 4500 });
  assert.deepEqual(cfg.rShareNormal, { 1: 2000, 2: 2500, 3: 3000 });
  assert.deepEqual(cfg.rShareTeam, { 1: 2000, 2: 2500, 3: 3000 });
  assert.equal(cfg.rLeader, 500);
  assert.equal(cfg.rRegional, 1000);
  assert.equal(cfg.capNormalBps, 7500);
  assert.equal(cfg.capTeamBps, 8000);

  // 未开通推客的普通用户 B1：只能自购拿返现，不能生成推广分享链接
  const B1 = await loginUser('cv2-buyer1', '未开通买家');
  r = await userCall(B1, 'GET', '/api/products/p1');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.estimateBeans, 324, '未开通用户也应看到自购预估返现 45% = 324 豆');
  r = await userCall(B1, 'POST', '/api/promoter/links', { productId: 'p1' });
  assert.equal(r.status, 403, r.text);
  assert.ok(String(r.data.message).includes('开通推客'));

  // 未开通用户自购下单并结算 → 324 豆到账
  r = await userCall(B1, 'POST', '/api/click', { productId: 'p1' });
  assert.equal(r.status, 200, r.text);
  const clickToken1 = r.data.clickToken;
  r = await userCall(B1, 'POST', '/api/orders', { productId: 'p1', clickToken: clickToken1, requestId: 'cv2-b1-order-1' });
  assert.equal(r.status, 200, r.text);
  const order1 = r.data.orderId;
  r = await userCall(B1, 'POST', `/api/orders/${order1}/confirm`, {});
  assert.equal(r.status, 200, r.text);
  r = await adminCall(superAdmin, 'POST', `/api/admin/orders/${order1}/channel-receipt`, { settleRef: 'CV2-S1', reason: '渠道到账' });
  assert.equal(r.status, 200, r.text);
  r = await adminCall(superAdmin, 'POST', `/api/admin/orders/${order1}/settle`, { reason: '结算入账' });
  assert.equal(r.status, 200, r.text);
  r = await userCall(B1, 'GET', '/api/beans/account');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.availableBeans, 324);
  const o1 = await app.ctx.store.get('orders', order1);
  assert.equal(o1.commissionSnapshot.buyerSelfCents, 324);
  assert.equal(o1.commissionSnapshot.buyerRateBps, 4500);

  // 开通推客的分享人 A：分享给未开通用户 B2 下单 → B2 自购 324 + A 普通分享 Lv1 20% = 144
  const A = await loginUser('cv2-sharer', '推客A');
  await userCall(A, 'POST', '/api/auth/phone', { phone: '13800003001', agreed: true });
  await userCall(A, 'POST', '/api/user/realname', { name: '推客甲', idNumber: '110101199001017701', realNameAgreed: true, taxAgreed: true });
  r = await userCall(A, 'POST', '/api/promoter/open', { agreed: true, version: '1.8' });
  assert.equal(r.status, 200, r.text);
  r = await userCall(A, 'POST', '/api/promoter/links', { productId: 'p1' });
  assert.equal(r.status, 200, r.text);

  const B2 = await loginUser('cv2-buyer2', '好友B2');
  r = await userCall(B2, 'POST', '/api/click', { productId: 'p1', promoterId: A.user.id });
  assert.equal(r.status, 200, r.text);
  const clickToken2 = r.data.clickToken;
  r = await userCall(B2, 'POST', '/api/orders', { productId: 'p1', clickToken: clickToken2, requestId: 'cv2-b2-order-1' });
  assert.equal(r.status, 200, r.text);
  const order2 = r.data.orderId;
  r = await userCall(B2, 'POST', `/api/orders/${order2}/confirm`, {});
  assert.equal(r.status, 200, r.text);
  r = await adminCall(superAdmin, 'POST', `/api/admin/orders/${order2}/channel-receipt`, { settleRef: 'CV2-S2', reason: '渠道到账' });
  assert.equal(r.status, 200, r.text);
  r = await adminCall(superAdmin, 'POST', `/api/admin/orders/${order2}/settle`, { reason: '结算入账' });
  assert.equal(r.status, 200, r.text);
  const o2 = await app.ctx.store.get('orders', order2);
  assert.equal(o2.commissionSnapshot.buyerSelfCents, 324);
  assert.equal(o2.commissionSnapshot.sharerCommissionCents, 144);
  assert.equal(o2.commissionSnapshot.sharerRateType, 'r_share_normal');
  assert.equal(o2.commissionSnapshot.chainTotalCents, 468);
  assert.equal((await userCall(B2, 'GET', '/api/beans/account')).data.availableBeans, 324);
  assert.equal((await userCall(A, 'GET', '/api/beans/account')).data.availableBeans, 144);

  // 后台给 A 设置单人专属分享佣金 10%：仅影响生效后的新订单，仍受封顶约束
  // 管理端调整已改为单管理员确认+审计留痕（双人复核简化）
  let g = await grantFor(financeAdmin, 'commission_override', A.user.id);
  r = await adminCall(superAdmin, 'POST', `/api/admin/promoters/${A.user.id}/commission-override`, { rShareBps: 1000, reason: '核心推广者测试', reviewGrantId: g });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.commissionOverride.rShareBps, 1000);

  const B3 = await loginUser('cv2-buyer3', '好友B3');
  r = await userCall(B3, 'POST', '/api/click', { productId: 'p1', promoterId: A.user.id });
  assert.equal(r.status, 200, r.text);
  const clickToken3 = r.data.clickToken;
  r = await userCall(B3, 'POST', '/api/orders', { productId: 'p1', clickToken: clickToken3, requestId: 'cv2-b3-order-1' });
  assert.equal(r.status, 200, r.text);
  const order3 = r.data.orderId;
  r = await userCall(B3, 'POST', `/api/orders/${order3}/confirm`, {});
  assert.equal(r.status, 200, r.text);
  r = await adminCall(superAdmin, 'POST', `/api/admin/orders/${order3}/channel-receipt`, { settleRef: 'CV2-S3', reason: '渠道到账' });
  assert.equal(r.status, 200, r.text);
  r = await adminCall(superAdmin, 'POST', `/api/admin/orders/${order3}/settle`, { reason: '结算入账' });
  assert.equal(r.status, 200, r.text);
  const o3 = await app.ctx.store.get('orders', order3);
  assert.equal(o3.commissionSnapshot.buyerSelfCents, 324);
  assert.equal(o3.commissionSnapshot.sharerCommissionCents, 72, '专属 10% 分享佣金 = 72 豆');
  assert.equal(o3.commissionSnapshot.sharerRateType, 'r_share_override');
  assert.equal((await userCall(A, 'GET', '/api/beans/account')).data.availableBeans, 144 + 72);

  // 清除专属覆盖后恢复 Lv1 默认 20%
  g = await grantFor(financeAdmin, 'commission_override', A.user.id);
  r = await adminCall(superAdmin, 'POST', `/api/admin/promoters/${A.user.id}/commission-override`, { clear: true, reason: '恢复默认', reviewGrantId: g });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.commissionOverride, null);

  // 专属佣金支持生效开始时间：开始时间未到时仍按下单时默认等级比例计算
  g = await grantFor(financeAdmin, 'commission_override', A.user.id);
  r = await adminCall(superAdmin, 'POST', `/api/admin/promoters/${A.user.id}/commission-override`, {
    rShareBps: 1000, startsAt: Date.now() + 3600000, reason: '定时生效测试', reviewGrantId: g
  });
  assert.equal(r.status, 200, r.text);
  const B4 = await loginUser('cv2-buyer4', '好友B4');
  r = await userCall(B4, 'POST', '/api/click', { productId: 'p1', promoterId: A.user.id });
  const clickToken4 = r.data.clickToken;
  r = await userCall(B4, 'POST', '/api/orders', { productId: 'p1', clickToken: clickToken4, requestId: 'cv2-b4-order-1' });
  const order4 = r.data.orderId;
  await userCall(B4, 'POST', `/api/orders/${order4}/confirm`, {});
  await adminCall(superAdmin, 'POST', `/api/admin/orders/${order4}/channel-receipt`, { settleRef: 'CV2-S4', reason: '渠道到账' });
  await adminCall(superAdmin, 'POST', `/api/admin/orders/${order4}/settle`, { reason: '结算入账' });
  const o4 = await app.ctx.store.get('orders', order4);
  assert.equal(o4.commissionSnapshot.sharerCommissionCents, 144, '未到生效时间仍按 Lv1 默认 20%');
  assert.equal(o4.commissionSnapshot.sharerRateType, 'r_share_normal');
});
