'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createApp } = require('../src/app');
const { buildSignHeaders } = require('../src/http/signing');
const { buildConfig } = require('../src/env');
const { jobSettleDueOrders } = require('../src/jobs');

process.env.HTTP_LOG = '0';
process.env.JOBS_ENABLED = 'false';

let app; let base; let superAdmin; let financeId; let serviceId; let financeAdmin; let opsAdmin;
const counters = {};

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'cps-server-test-')); }

async function rawReq(method, urlPath, { token, csrf, body, headers = {}, rawBody, sign = true, nonce } = {}) {
  const pathname = urlPath.split('?')[0];
  const raw = rawBody !== undefined ? rawBody : (body !== undefined && body !== null ? JSON.stringify(body) : '');
  const hdrs = { ...headers };
  if (raw) hdrs['Content-Type'] = 'application/json';
  if (token) hdrs.Authorization = `Bearer ${token}`;
  if (token && csrf && sign && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method.toUpperCase()) && !hdrs['x-signature'] && !hdrs['x-timestamp']) {
    Object.assign(hdrs, buildSignHeaders(csrf, method, pathname, raw, { nonce }));
  }
  const res = await fetch(base + urlPath, { method, headers: hdrs, body: raw || undefined });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = null; }
  return { status: res.status, data, text, headers: res.headers };
}

async function loginAdmin(username = 'admin', password = '123456') {
  const res = await rawReq('POST', '/api/admin/auth/login', { body: { username, password }, sign: false });
  assert.equal(res.status, 200, `admin login failed: ${res.text}`);
  return { token: res.data.token, csrf: res.data.csrfToken, user: res.data.user };
}

async function grantFor(reviewer, action, target) {
  const res = await adminCall(reviewer, 'POST', '/api/admin/review-grants', { action, target });
  assert.equal(res.status, 200, `create review grant ${action}:${target} failed: ${res.text}`);
  return res.data.grantId;
}

async function postWebhook(channel, payload, opts = {}) {
  const { hmacHex } = require('../src/security/crypto');
  const raw = JSON.stringify(payload);
  const ts = String(opts.timestamp || Date.now());
  const nonce = opts.nonce || crypto.randomBytes(8).toString('hex');
  const secret = opts.secret || app.config.webhookSecret;
  const sign = hmacHex(secret, `${ts}\n${nonce}\n${raw}`);
  const headerStyle = opts.headerStyle || 'default';
  const headers = headerStyle === 'tb'
    ? { 'x-tb-ts': ts, 'x-tb-nonce': nonce, 'x-tb-sign': sign }
    : { 'x-timestamp': ts, 'x-nonce': nonce, 'x-signature': sign };
  return rawReq('POST', `/api/webhooks/channel/${channel}`, { rawBody: raw, sign: false, headers });
}

async function adminCall(admin, method, urlPath, body, opts = {}) {
  const query = opts.query ? '?' + new URLSearchParams(opts.query).toString() : '';
  const res = await rawReq(method, urlPath + query, { token: admin.token, csrf: admin.csrf, body, sign: method !== 'GET' });
  return res;
}

async function loginUser(code, opts = {}) {
  const res = await rawReq('POST', '/api/auth/wx-login', { body: { code, agreed: true, nickname: opts.nickname || `测试用户${code}` }, sign: false });
  assert.equal(res.status, 200, `user login failed: ${res.text}`);
  return { token: res.data.token, csrf: res.data.csrfToken, user: res.data.user };
}

async function userCall(user, method, urlPath, body, opts = {}) {
  const query = opts.query ? '?' + new URLSearchParams(opts.query).toString() : '';
  const res = await rawReq(method, urlPath + query, { token: user.token, csrf: user.csrf, body, sign: method !== 'GET', headers: opts.headers });
  return res;
}

async function createPromoterUser(code, { nickname, phoneSuffix = '0001', level } = {}) {
  const u = await loginUser(code, { nickname });
  const suffix = String(phoneSuffix).padStart(4, '0').slice(-4);
  let r = await userCall(u, 'POST', '/api/auth/phone', { phone: `1380000${suffix}`, agreed: true });
  assert.equal(r.status, 200, `bind phone: ${r.text}`);
  counters.idNo = (counters.idNo || 0) + 1;
  const uniqueIdNo = '110101199001' + String(counters.idNo).padStart(6, '0');
  r = await userCall(u, 'POST', '/api/user/realname', { name: '测试实名', idNumber: uniqueIdNo, realNameAgreed: true, taxAgreed: true });
  assert.equal(r.status, 200, `realname: ${r.text}`);
  r = await userCall(u, 'POST', '/api/promoter/open', { agreed: true, version: '1.8' });
  assert.equal(r.status, 200, `open promoter: ${r.text}`);
  u.user = { ...u.user, opened: true, level: 1 };
  if (level) {
    const g = await grantFor(opsAdmin, 'promoter_level_adjust', u.user.id);
    const r2 = await adminCall(superAdmin, 'POST', `/api/admin/promoters/${u.user.id}/level`, { level, reason: '测试调级', reviewGrantId: g });
    assert.equal(r2.status, 200, `adjust level: ${r2.text}`);
    u.user.level = level;
  }
  return u;
}

async function clickAndOrder(buyer, productId, promoterId, requestId) {
  let r = await userCall(buyer, 'POST', '/api/click', { productId, ...(promoterId ? { promoterId } : {}) });
  assert.equal(r.status, 200, `click: ${r.text}`);
  const clickToken = r.data.clickToken;
  r = await userCall(buyer, 'POST', '/api/orders', { productId, clickToken, requestId });
  assert.equal(r.status, 200, `order: ${r.text}`);
  return r.data;
}

async function confirmAndSettle(buyer, orderId, { admin = superAdmin } = {}) {
  let r = await userCall(buyer, 'POST', `/api/orders/${orderId}/confirm`, {});
  assert.equal(r.status, 200, `confirm: ${r.text}`);
  assert.equal(r.data.order.status, 'pending_review', `pending review expected: ${JSON.stringify(r.data)}`);
  // 先确认渠道结算款到账，平台收到钱后才允许发放金豆
  r = await adminCall(admin, 'POST', `/api/admin/orders/${orderId}/channel-receipt`, { settleRef: 'TEST-SETTLE-001', reason: '测试渠道到账确认' });
  assert.equal(r.status, 200, `channel-receipt: ${r.text}`);
  r = await adminCall(admin, 'POST', `/api/admin/orders/${orderId}/settle`, { reason: '测试售后期结束入账' });
  assert.equal(r.status, 200, `settle: ${r.text}`);
  assert.equal(r.data.ok, true);
  return r.data;
}

test('CPS 后端全链路与安全验收', async (t) => {
  const dir = tmpDir();
  const driver = process.env.TEST_DB_DRIVER || 'file';
  app = await createApp({
    NODE_ENV: 'test', DB_DRIVER: driver, DATA_DIR: dir, HOST: '127.0.0.1', PORT: '0',
    APP_SECRET: 'test-app-secret-0123456789abcdef', SEED_ADMIN_USERNAME: 'admin', SEED_ADMIN_PASSWORD: '123456',
    REQUIRE_SIGNED_WRITES: 'true', COOKIE_SECURE: 'false',
    RATE_LIMIT_GLOBAL: '200000', RATE_LIMIT_LOGIN: '2000', RATE_LIMIT_USER_WRITE: '50000', RATE_LIMIT_ADMIN_WRITE: '50000',
    RATE_LIMIT_ORDER_PLACE: '5000', RATE_LIMIT_EXCHANGE: '5000', RATE_LIMIT_WITHDRAW: '5000', RATE_LIMIT_REFUND: '5000',
    CORS_ORIGINS: 'http://allowed.example',
    ...(driver === 'mysql' ? {
      MYSQL_HOST: process.env.TEST_MYSQL_HOST || '127.0.0.1',
      MYSQL_PORT: process.env.TEST_MYSQL_PORT || '33307',
      MYSQL_USER: process.env.TEST_MYSQL_USER || 'root',
      MYSQL_PASSWORD: process.env.TEST_MYSQL_PASSWORD || '',
      MYSQL_DATABASE: process.env.TEST_MYSQL_DATABASE || 'cps_test_api',
      MYSQL_POOL_SIZE: '4'
    } : {})
  });
  // 合规变更：拼多多渠道已从公开端下线，主流程测试商品 p1 改由已接入且合规的美团渠道承载（财务参数保持不变）
  await app.ctx.store.update('products', 'p1', {
    platform: '美团', channelKey: 'meituan', channelType: 'direct',
    compares: [{ platform: '美团', priceCents: 5900, note: '券后价' }]
  });
  await app.ctx.store.update('products', 'p2', {
    platform: '美团', channelKey: 'meituan', channelType: 'direct',
    compares: [{ platform: '美团', priceCents: 3990, note: '券后价' }]
  });
  await app.ctx.store.update('products', 'p25', {
    platform: '美团', channelKey: 'meituan', channelType: 'direct'
  });
  const addr = await app.listen(0, '127.0.0.1');
  base = addr.url;
  superAdmin = await loginAdmin('admin', '123456');
  const adminsList = await adminCall(superAdmin, 'GET', '/api/admin/admin-users');
  financeId = adminsList.data.find(a => a.username === 'finance').id;
  serviceId = adminsList.data.find(a => a.username === 'service').id;
  financeAdmin = await loginAdmin('finance', '123456');
  let setupR = await adminCall(superAdmin, 'POST', '/api/admin/admin-users', { username: 'ops1', password: 'Ops123456', role: 'ops', name: '运营复核' });
  assert.equal(setupR.status, 200, setupR.text);
  opsAdmin = await loginAdmin('ops1', 'Ops123456');

  await t.test('健康检查与安全响应头', async () => {
    const h = await rawReq('GET', '/healthz', { sign: false });
    assert.equal(h.status, 200);
    assert.equal(h.data.ok, true);
    assert.equal(h.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(h.headers.get('x-frame-options'), 'DENY');
    assert.ok(h.headers.get('content-security-policy').includes("frame-ancestors 'none'"));
    assert.ok(h.headers.get('referrer-policy'));
    const r = await rawReq('GET', '/readyz', { sign: false });
    assert.equal(r.status, 200);
    assert.equal(r.data.store.driver, app.store.driver);
  });

  await t.test('中台登录失败锁定 60 秒与 RBAC', async () => {
    let r = await adminCall(superAdmin, 'POST', '/api/admin/admin-users', { username: 'locktest', password: 'Test123456', role: 'service', name: '锁定测试' });
    assert.equal(r.status, 200, r.text);
    for (let i = 0; i < 4; i += 1) {
      const res = await rawReq('POST', '/api/admin/auth/login', { body: { username: 'locktest', password: 'wrong' }, sign: false });
      assert.equal(res.status, 401);
    }
    const fifth = await rawReq('POST', '/api/admin/auth/login', { body: { username: 'locktest', password: 'wrong' }, sign: false });
    assert.equal(fifth.status, 423);
    const blocked = await rawReq('POST', '/api/admin/auth/login', { body: { username: 'locktest', password: 'Test123456' }, sign: false });
    assert.equal(blocked.status, 423);
    assert.ok(Number(blocked.headers.get('retry-after')) > 0);
    // 服务角色越权尝试
    const svc = await loginAdmin('service', '123456');
    r = await adminCall(svc, 'GET', '/api/admin/withdrawals');
    assert.equal(r.status, 200);
    r = await adminCall(svc, 'POST', '/api/admin/admin-users', { username: 'x123', password: 'Test123456', role: 'ops', name: 'x' });
    assert.equal(r.status, 403);
    r = await adminCall(svc, 'PUT', '/api/admin/channels/pdd', { config: { pId: 'x' } });
    assert.equal(r.status, 403);
  });

  await t.test('写接口签名防重放与渠道密钥加密掩码', async () => {
    let r = await rawReq('PUT', '/api/admin/channels/pdd', { token: superAdmin.token, body: { config: { pId: 'new_pid' } }, sign: false });
    assert.equal(r.status, 401);
    assert.equal(r.data.code, 'CSRF_INVALID');
    // 没有一次性复核授权：即使携带 reviewerId 也不能绕过
    r = await adminCall(superAdmin, 'PUT', '/api/admin/channels/pdd', { config: { pId: 'bypass_try' }, reviewerId: opsAdmin.user.id });
    assert.equal(r.status, 400);
    const chGrant = await grantFor(opsAdmin, 'channel_config_save', 'pdd');
    r = await rawReq('PUT', '/api/admin/channels/pdd', { token: superAdmin.token, csrf: superAdmin.csrf, body: { config: { pId: 'new_pid_2001', appSecret: 'new_super_secret_9876' }, reviewGrantId: chGrant }, nonce: 'fixednonce123456' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.ok, true);
    assert.equal(r.data.channel.secretMasks.appSecret, '••••••••9876');
    // 密钥变更后渠道自动降级，未重新测通前不应对用户展示价格/接收回调
    assert.equal(r.data.channel.status, 'degraded');
    // 同一复核授权不可复用
    const reuse = await adminCall(superAdmin, 'PUT', '/api/admin/channels/pdd', { config: { pId: 'reuse_try' }, reviewGrantId: chGrant });
    assert.equal(reuse.status, 400);
    // 由同一管理员生成的授权不能自己使用
    const selfGrant = await grantFor(superAdmin, 'channel_config_save', 'pdd');
    const selfUse = await adminCall(superAdmin, 'PUT', '/api/admin/channels/pdd', { config: { pId: 'self_try' }, reviewGrantId: selfGrant });
    assert.equal(selfUse.status, 400);
    // 重放同一 nonce
    const replay = await rawReq('PUT', '/api/admin/channels/pdd', { token: superAdmin.token, csrf: superAdmin.csrf, body: { config: { pId: 'new_pid_2001' } }, nonce: 'fixednonce123456' });
    assert.equal(replay.status, 409);
    assert.equal(replay.data.code, 'NONCE_REPLAY');
    // 错签名
    const bad = await rawReq('PUT', '/api/admin/channels/pdd', { token: superAdmin.token, csrf: superAdmin.csrf, body: { config: { pId: 'x' } }, headers: { 'x-timestamp': String(Date.now()), 'x-nonce': 'abcdefgh123', 'x-signature': '0'.repeat(64) } });
    assert.equal(bad.status, 401);
    // 读取渠道：密钥仅掩码，不含明文
    r = await adminCall(superAdmin, 'GET', '/api/admin/channels');
    assert.equal(r.status, 200);
    assert.ok(!r.text.includes('new_super_secret_9876'));
    assert.ok(!r.text.includes('demo_pdd_secret'));
    const pdd = r.data.find(c => c.key === 'pdd');
    assert.equal(pdd.secretMasks.appSecret, '••••••••9876');
    // 测通（本地配置完整性校验）
    r = await adminCall(superAdmin, 'POST', '/api/admin/channels/pdd/test', {});
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.ok, true);
    // 拼多多为待接入渠道：非 live 联调仅返回 sandbox 本地校验，不自动标记 connected
    assert.equal(r.data.mode, 'sandbox');
    r = await adminCall(superAdmin, 'GET', '/api/admin/channels');
    const pddAfterTest = r.data.find(c => c.key === 'pdd');
    assert.equal(pddAfterTest.status, 'degraded');
    assert.equal(pddAfterTest.lastTestOk, true);
    // 搜索配置管理与用户端热搜词（不泄露敏感词库）
    r = await adminCall(superAdmin, 'PUT', '/api/admin/search/config', { hotKeywords: ['抽纸', '麦当劳'], maxResults: 20 });
    assert.equal(r.status, 200, r.text);
    r = await rawReq('GET', '/api/search/meta', { sign: false });
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.hotKeywords, ['抽纸', '麦当劳']);
    assert.equal(r.data.maxResults, 20);
    assert.ok(!r.text.includes('sensitive'));
    // 渠道未接入不可启用 / 未接入渠道不产生商品价格
    const tbGrant = await grantFor(opsAdmin, 'channel_config_save', 'taobao');
    r = await adminCall(superAdmin, 'PUT', '/api/admin/channels/taobao', { config: { appKey: 'k', pid: 'p' }, status: 'connected', reviewGrantId: tbGrant });
    assert.equal(r.status, 400);
  });

  const users = {};
  await t.test('用户注册 / 手机授权 / 实名 / 0 元开通与未开通口径', async () => {
    // 未开通游客视角：商品不暴露返现、金豆与内部字段
    let r = await rawReq('GET', '/api/products/p1', { sign: false });
    assert.equal(r.status, 200);
    assert.equal(r.data.price, 59);
    assert.equal(r.data.estimateBeans, undefined);
    assert.ok(!r.text.includes('netC'));
    assert.ok(!r.text.includes('channelKey'));
    assert.ok(!r.text.includes('rSelf'));
    r = await rawReq('GET', '/api/products/p1', { sign: true });
    assert.equal(r.status, 200);
    // 用户 U1
    const u1 = await loginUser('user-u1', { nickname: '用户一' });
    users.u1 = u1;
    // 自购返现对所有登录用户开放：未开通推客也可查看金豆账户（余额 0）
    r = await userCall(u1, 'GET', '/api/beans/account');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.availableBeans, 0);
    // 手机授权 + 实名 + 开通
    r = await userCall(u1, 'POST', '/api/auth/phone', { phone: '13800000001', agreed: true });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.user.phone, '138****0001');
    r = await userCall(u1, 'POST', '/api/user/realname', { name: '张三', idNumber: '110101199001019999', realNameAgreed: true, taxAgreed: true });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.verified, true);
    assert.ok(!r.text.includes('110101199001019999'));
    // 同一身份证号不允许重复绑定多个账号（防批量注册套利）
    const dupUser = await loginUser('user-dup-id', { nickname: '重复实名用户' });
    r = await userCall(dupUser, 'POST', '/api/user/realname', { name: '张三', idNumber: '110101199001019999', realNameAgreed: true, taxAgreed: true });
    assert.equal(r.status, 409, r.text);
    r = await userCall(u1, 'POST', '/api/promoter/open', { agreed: true });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.opened, true);
    assert.equal(r.data.level, 1);
    // 付费开通被拒绝
    const u2 = await loginUser('user-u2', { nickname: '用户二' });
    users.u2 = u2;
    await userCall(u2, 'POST', '/api/auth/phone', { phone: '13800000002', agreed: true });
    await userCall(u2, 'POST', '/api/user/realname', { name: '李四', idNumber: '110101199001018888', realNameAgreed: true, taxAgreed: true });
    r = await userCall(u2, 'POST', '/api/promoter/open', { agreed: true, feePaid: true });
    assert.equal(r.status, 400);
    r = await userCall(u2, 'POST', '/api/promoter/open', { agreed: false });
    assert.equal(r.status, 400);
    r = await userCall(u2, 'POST', '/api/promoter/open', { agreed: true });
    assert.equal(r.status, 200);
    users.u2.user = { ...u2.user, opened: true };
    // 自定义用户昵称带公式注入，用于后续导出测试
    const evil = await loginUser('user-evil', { nickname: '=cmd|calc' });
    users.evil = evil;
    // 我的页概览：所有登录用户均展示金豆/现金统计（自购返现开放）；未开通用户 opened=false
    r = await userCall(u1, 'GET', '/api/me/overview');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.opened, true);
    assert.ok(r.data.beans && r.data.cash);
    assert.equal(r.data.stats.selfOrders, 0);
    r = await userCall(users.evil, 'GET', '/api/me/overview');
    assert.equal(r.status, 200);
    assert.equal(r.data.opened, false);
    assert.ok(r.data.beans && r.data.cash);
    assert.equal(r.data.beans.availableBeans, 0);
    assert.equal(r.data.stats.shareOrders, 0);
    // 商品视角对所有登录用户展示预计自购返现（35% × C = 252 豆），但不含比例 / 内部字段
    r = await userCall(u1, 'GET', '/api/products/p1');
    assert.equal(r.status, 200);
    assert.equal(r.data.estimateBeans, 252);
    const evilView = await userCall(users.evil, 'GET', '/api/products/p1');
    assert.equal(evilView.data.estimateBeans, 252);
    for (const term of ['云瞻', 'C_gross', '净佣金', '平台留存', '分账系数', '应得佣金', '四海通', '技术服务费', '渠道服务费', 'netC', 'channelKey', 'rSelf']) {
      assert.ok(!r.text.includes(term), `用户端商品接口泄露内部词: ${term}`);
    }
  });

  await t.test('自购下单 → 确认收货 → 分润快照 → 入账幂等（C=¥7.20，自购统一 35% = 252 豆）', async () => {
    const u1 = users.u1;
    const placed = await clickAndOrder(u1, 'p1', null, 'order-req-0001');
    const orderId = placed.orderId;
    assert.equal(placed.order.status, 'paid');
    // 用户订单不暴露内部字段
    for (const term of ['netC', 'channelKey', 'commissionSnapshot', 'platformRetention', 'upstreamOrderId', 'cGross', 'leaderAward']) {
      assert.ok(!JSON.stringify(placed).includes(term), `用户订单响应泄露: ${term}`);
    }
    // 相同 requestId 幂等
    const again = await userCall(u1, 'POST', '/api/orders', { productId: 'p1', clickToken: 'x', requestId: 'order-req-0001' });
    assert.equal(again.status, 200);
    assert.equal(again.data.orderId, orderId);
    let r = await userCall(u1, 'GET', '/api/orders');
    assert.equal(r.data.filter(o => o.orderNo === placed.order.orderNo).length, 1);
    // 确认收货
    r = await userCall(u1, 'POST', `/api/orders/${orderId}/confirm`, {});
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.order.status, 'pending_review');
    // 重复确认幂等
    const confirm2 = await userCall(u1, 'POST', `/api/orders/${orderId}/confirm`, {});
    assert.equal(confirm2.status, 200);
    assert.equal(confirm2.data.idempotent, true);
    // 售后期未结束不可自动入账
    const early = await app.ctx.store.list('orders');
    const beforeSettle = await userCall(u1, 'GET', `/api/beans/account`);
    assert.equal(beforeSettle.data.availableBeans, 0);
    assert.equal(beforeSettle.data.pendingBeans, 252);
    // 渠道结算款未到账：即使人工点击入账也不得发放金豆
    r = await adminCall(superAdmin, 'POST', `/api/admin/orders/${orderId}/settle`, { reason: '未到账时尝试入账' });
    assert.equal(r.status, 409, r.text);
    assert.equal((await userCall(u1, 'GET', '/api/beans/account')).data.availableBeans, 0);
    // 确认渠道结算款到账后再入账
    r = await adminCall(superAdmin, 'POST', `/api/admin/orders/${orderId}/channel-receipt`, { settleRef: 'PDD-SETTLE-001', reason: '渠道对账单确认到账', amount: 7.2 });
    assert.equal(r.status, 200, r.text);
    r = await adminCall(superAdmin, 'POST', `/api/admin/orders/${orderId}/settle`, { reason: '售后期结束核对入账' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.ok, true);
    r = await userCall(u1, 'GET', '/api/beans/account');
    assert.equal(r.data.availableBeans, 252);
    assert.equal(r.data.totalEarnedBeans, 252);
    // 重复入账幂等
    const settle2 = await adminCall(superAdmin, 'POST', `/api/admin/orders/${orderId}/settle`, { reason: '重复触发' });
    assert.equal(settle2.status, 200);
    assert.equal(settle2.data.idempotent, true);
    r = await userCall(u1, 'GET', '/api/beans/account');
    assert.equal(r.data.availableBeans, 252);
    // 分润流水与不可变快照
    const o = await app.ctx.store.get('orders', orderId);
    assert.equal(o.commissionSnapshot.netCCents, 720);
    assert.equal(o.commissionSnapshot.buyerSelfCents, 252);
    assert.equal(o.commissionSnapshot.buyerRateBps, 3500);
    assert.equal(o.commissionSnapshot.chainTotalCents + o.commissionSnapshot.platformRetentionCents, 720);
    const flows = await app.ctx.store.list('profit_flows', f => f.orderId === orderId);
    assert.equal(flows.length, 1);
    assert.equal(flows[0].type, 'buyer_self');
    assert.equal(flows[0].beans, 252);
    // 用户端订单展示已入账金豆，仍无内部字段
    r = await userCall(u1, 'GET', `/api/orders/${orderId}`);
    assert.equal(r.data.status, 'credited');
    assert.equal(r.data.rewardBeans, 252);
    for (const term of ['netC', 'channelKey', 'commissionSnapshot', '平台留存', '净佣金']) assert.ok(!r.text.includes(term));
    // 越权查看他人订单
    const other = await userCall(users.u2, 'GET', `/api/orders/${orderId}`);
    assert.equal(other.status, 403);
  });

  await t.test('推客等级自动升级（发布等级条件 + 风控双人复核）与配置校验', async () => {
    // 非法分润配置（rLeader 非 30%）被拦截
    let g = await grantFor(financeAdmin, 'publish_commission_config', 'commission');
    let r = await adminCall(superAdmin, 'PUT', '/api/admin/configs/commission', { config: { rLeader: 3500 }, reason: '非法测试', reviewGrantId: g });
    assert.equal(r.status, 400);
    // 复核人不能与操作人相同
    g = await grantFor(superAdmin, 'publish_commission_config', 'commission');
    r = await adminCall(superAdmin, 'PUT', '/api/admin/configs/commission', { config: { rLeader: 3000 }, reason: '单人复核', reviewGrantId: g });
    assert.equal(r.status, 400);
    // 合法发布等级配置：Lv2 条件调低为 1 单 50 豆，验证升级
    g = await grantFor(financeAdmin, 'publish_promoter_levels', 'promoter_levels');
    r = await adminCall(superAdmin, 'PUT', '/api/admin/configs/promoter-levels', { levels: { 2: { minOrders: 1, minBeans: 50, minInvitees: 0 } }, reviewGrantId: g });
    assert.equal(r.status, 200, r.text);
    assert.ok(r.data.version >= 2);
    // U1 已 1 单 252 豆 → 再次结算触发升级检查
    // 先下一个新单并结算，入账后 evaluatePromoterUpgrade 自动执行
    const u1 = users.u1;
    const placed = await clickAndOrder(u1, 'p1', null, 'order-req-0002');
    await confirmAndSettle(u1, placed.orderId);
    const u = await app.ctx.store.get('users', u1.user.id);
    assert.equal(u.level, 2);
    // 自购返现不因等级/开通变化，始终 35% = 252 豆
    const acc = await userCall(u1, 'GET', '/api/beans/account');
    assert.equal(acc.data.availableBeans, 252 + 252);
    const last = await app.ctx.store.get('orders', placed.orderId);
    assert.equal(last.commissionSnapshot.buyerSelfCents, 252);
    // 升 Lv2 后的新订单：自购仍 35% = 252 豆
    const placed3 = await clickAndOrder(u1, 'p1', null, 'order-req-0003');
    await confirmAndSettle(u1, placed3.orderId);
    const acc2 = await userCall(u1, 'GET', '/api/beans/account');
    assert.equal(acc2.data.availableBeans, 252 + 252 + 252);
    const last3 = await app.ctx.store.get('orders', placed3.orderId);
    assert.equal(last3.commissionSnapshot.buyerSelfCents, 252);
  });

  await t.test('团长开通（双人复核 / 条件校验）+ 入团确认 + 三级分润算例', async () => {
    // 创建团长 L、团员 B、买家 C
    const L = await createPromoterUser('user-leader', { nickname: '团长L', phoneSuffix: '0010', level: 3 });
    users.L = L;
    const B = await createPromoterUser('user-member', { nickname: '团员B', phoneSuffix: '0011', level: 3 });
    users.B = B;
    const C = await createPromoterUser('user-buyerC', { nickname: '买家C', phoneSuffix: '0012' });
    users.C = C;
    // 非合规开通（无复核）被拒
    let r = await adminCall(superAdmin, 'POST', `/api/admin/leaders/${L.user.id}/action`, { action: 'approve', reason: '不满足条件' });
    assert.equal(r.status, 400);
    // 有复核授权但未满足条件且未豁免 → 拒绝
    let lg = await grantFor(opsAdmin, 'leader_approve', L.user.id);
    r = await adminCall(superAdmin, 'POST', `/api/admin/leaders/${L.user.id}/action`, { action: 'approve', reason: '不满足条件', reviewGrantId: lg });
    assert.equal(r.status, 400);
    // 豁免开通：需双人复核 + 原因
    lg = await grantFor(opsAdmin, 'leader_approve', L.user.id);
    r = await adminCall(superAdmin, 'POST', `/api/admin/leaders/${L.user.id}/action`, { action: 'approve', reason: '平台核实并豁免订单门槛', reviewGrantId: lg, override: true, teamName: '测试团队', agreementConfirmed: true });
    assert.equal(r.status, 200, r.text);
    const teamId = r.data.teamId;
    // 团长生成团队邀请卡片
    r = await userCall(L, 'POST', '/api/leader/team/invite', {});
    assert.equal(r.status, 200, r.text);
    const inviteCode = r.data.inviteCode;
    // 未勾选协议入团被拒
    r = await userCall(B, 'POST', '/api/teams/join', { inviteCode, agreed: false });
    assert.equal(r.status, 400);
    // 团员 B 确认入团
    r = await userCall(B, 'POST', '/api/teams/join', { inviteCode, agreed: true, agreementVersion: '1.8' });
    assert.equal(r.status, 200, r.text);
    // 不可重复加入同一团
    r = await userCall(B, 'POST', '/api/teams/join', { inviteCode, agreed: true });
    assert.equal(r.status, 409);
    // 入团卡片信息不含团长奖励构成
    r = await userCall(C, 'GET', `/api/teams/card/${inviteCode}`);
    assert.equal(r.status, 200);
    assert.equal(r.data.noLeaderRewardShown, true);
    assert.equal(r.data.leaderNickname.includes('L'), true);
    assert.ok(!r.text.includes('30%'));
    // 团内场景：B（团员 Lv3）分享 → C（普通 Lv1 已开通）下单：
    // C 自购 252 + B 加团分享 35% = 252 + L 管理奖 10% = 72 → 合计 576 超 75% 封顶 540，管理奖削减至 36
    const shared = await clickAndOrder(C, 'p1', B.user.id, 'order-req-team-0001');
    r = await userCall(C, 'POST', `/api/orders/${shared.orderId}/confirm`, {});
    assert.equal(r.status, 200, r.text);
    r = await adminCall(superAdmin, 'POST', `/api/admin/orders/${shared.orderId}/channel-receipt`, { settleRef: 'TEAM-SETTLE-001', reason: '团内订单渠道到账' });
    assert.equal(r.status, 200, r.text);
    r = await adminCall(superAdmin, 'POST', `/api/admin/orders/${shared.orderId}/settle`, { reason: '团内订单结算' });
    assert.equal(r.status, 200, r.text);
    const teamOrder = await app.ctx.store.get('orders', shared.orderId);
    assert.equal(teamOrder.orderType, 'team');
    assert.equal(teamOrder.commissionSnapshot.buyerSelfCents, 252);
    assert.equal(teamOrder.commissionSnapshot.sharerCommissionCents, 252);
    assert.equal(teamOrder.commissionSnapshot.leaderAwardCents, 36);
    assert.equal(teamOrder.commissionSnapshot.chainTotalCents, 540);
    assert.equal(teamOrder.commissionSnapshot.platformRetentionCents, 180);
    assert.equal((await userCall(C, 'GET', '/api/beans/account')).data.availableBeans, 252);
    assert.equal((await userCall(B, 'GET', '/api/beans/account')).data.availableBeans, 252);
    assert.equal((await userCall(L, 'GET', '/api/beans/account')).data.availableBeans, 36);
    // 团员 C 入团 + 升 Lv3 → 自购仍 252 + B 加团分享 252 + L 管理奖 36 = 540（75% 封顶）
    r = await userCall(C, 'POST', '/api/teams/join', { inviteCode, agreed: true, agreementVersion: '1.8' });
    assert.equal(r.status, 200, r.text);
    const cg = await grantFor(opsAdmin, 'promoter_level_adjust', C.user.id);
    r = await adminCall(superAdmin, 'POST', `/api/admin/promoters/${C.user.id}/level`, { level: 3, reason: '测试调级至 Lv3', reviewGrantId: cg });
    assert.equal(r.status, 200, r.text);
    C.user.level = 3;
    const maxShared = await clickAndOrder(C, 'p1', B.user.id, 'order-req-team-0002');
    await confirmAndSettle(C, maxShared.orderId);
    const maxOrder = await app.ctx.store.get('orders', maxShared.orderId);
    assert.equal(maxOrder.commissionSnapshot.buyerSelfCents, 252);
    assert.equal(maxOrder.commissionSnapshot.sharerCommissionCents, 252);
    assert.equal(maxOrder.commissionSnapshot.leaderAwardCents, 36);
    assert.equal(maxOrder.commissionSnapshot.chainTotalCents, 540);
    assert.equal(maxOrder.commissionSnapshot.platformRetentionCents, 180);
    assert.equal(maxOrder.commissionSnapshot.capCents, 540);
    // 订单详情按参与角色隔离展示：分享人 / 团长仅见自己角色奖励，无内部字段
    r = await userCall(B, 'GET', `/api/orders/${maxShared.orderId}`);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.kind, 'share');
    assert.equal(r.data.rewardLabel, '本单分享佣金');
    assert.equal(r.data.rewardBeans, 252);
    assert.ok(!r.text.includes('净佣金') && !r.text.includes('platformRetention'));
    r = await userCall(L, 'GET', `/api/orders/${maxShared.orderId}`);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.kind, 'team');
    assert.equal(r.data.rewardLabel, '团长管理奖');
    assert.equal(r.data.rewardBeans, 36);
    assert.ok(!r.text.includes('净佣金') && !r.text.includes('C_gross'));
    r = await userCall(users.u1, 'GET', `/api/orders/${maxShared.orderId}`);
    assert.equal(r.status, 403);
    // 团长中心：团队与团员汇总，无敏感信息与内部系数
    r = await userCall(L, 'GET', '/api/leader/center');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.teamMembers.length, 2);
    assert.equal(r.data.awardFlows.length, 2);
    for (const term of ['netCCents', 'platformRetention', '平台留存', '净佣金', '云瞻', 'C_gross', '分账系数', '四海通', '技术服务费', '渠道服务费']) {
      assert.ok(!r.text.includes(term), `团长中心泄露内部词: ${term}`);
    }
    // 我的团队信息（脱敏团长昵称）与团长移除团员（需原因、通知、申诉入口）
    r = await userCall(C, 'GET', '/api/teams/current');
    assert.equal(r.status, 200);
    assert.equal(r.data.inTeam, true);
    assert.equal(r.data.teamName, '测试团队');
    r = await userCall(L, 'POST', `/api/leader/team/members/${C.user.id}/remove`, { reason: '' });
    assert.equal(r.status, 400);
    r = await userCall(L, 'POST', `/api/leader/team/members/${C.user.id}/remove`, { reason: '异常刷单待核查' });
    assert.equal(r.status, 200, r.text);
    r = await userCall(C, 'GET', '/api/teams/current');
    assert.equal(r.data.inTeam, false);
    // 被移除后 30 天内不可加入新团
    r = await userCall(C, 'POST', '/api/teams/join', { inviteCode, agreed: true });
    assert.equal(r.status, 409);
    // B 推广订单列表（隔离展示，仅分享单）
    r = await userCall(B, 'GET', '/api/promoter/orders');
    assert.equal(r.status, 200);
    assert.equal(r.data.length, 2);
    assert.equal(r.data[0].shareBeans, 252);
    // C 的「我的订单」只含本人自购订单，不含分享订单混排
    r = await userCall(B, 'GET', '/api/orders');
    assert.equal(r.status, 200);
    assert.equal(r.data.length, 0);
  });

  await t.test('金豆换钱、提现预扣、冻结 / 驳回 / 失败解冻与幂等', async () => {
    const L = users.L;
    // 团长 L 现有 36+36=72 豆；测试充值 100000 豆以覆盖兑换/提现全流程（最低提现 100 元）
    const topGrant = await grantFor(financeAdmin, 'beans_adjust', L.user.id);
    let r = await adminCall(superAdmin, 'POST', '/api/admin/beans/adjust', { userId: L.user.id, direction: 'credit', beans: 100000, reason: '测试充值：覆盖提现流程', approvalNo: 'AP-LEADER-001', reviewGrantId: topGrant });
    assert.equal(r.status, 200, r.text);
    // 兑换 100 豆 = ¥1.00
    r = await userCall(L, 'POST', '/api/beans/exchange', { beans: 100, requestId: 'ex-req-0001' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.beans, 100);
    assert.equal(r.data.amountYuan, 1);
    const same = await userCall(L, 'POST', '/api/beans/exchange', { beans: 100, requestId: 'ex-req-0001' });
    assert.equal(same.status, 200);
    assert.equal(same.data.exchangeId, r.data.exchangeId);
    let acc = await userCall(L, 'GET', '/api/beans/account');
    assert.equal(acc.data.availableBeans, 72 + 100000 - 100);
    // 非法金额
    r = await userCall(L, 'POST', '/api/beans/exchange', { beans: 99, requestId: 'ex-req-0002' });
    assert.equal(r.status, 400);
    r = await userCall(L, 'POST', '/api/beans/exchange', { beans: 99999, requestId: 'ex-req-0003' });
    assert.equal(r.status, 400);
    // 再兑换 20000 豆 → 现金 ¥201，用于后续 ¥100 以上提现流程
    r = await userCall(L, 'POST', '/api/beans/exchange', { beans: 20000, requestId: 'ex-req-0004b' });
    assert.equal(r.status, 200, r.text);
    // 提现前置：未实名 / 未勾选税务授权
    r = await userCall(L, 'POST', '/api/withdraws', { amount: 100, requestId: 'wd-req-bad', taxAgreed: false, rulesAgreed: true });
    assert.equal(r.status, 400);
    // 正常提现 ¥100（混合模式默认大额复核阈值 ¥5000 内自动审核通过）
    r = await userCall(L, 'POST', '/api/withdraws', { amount: 100, requestId: 'wd-req-0001', taxAgreed: true, rulesAgreed: true, payoutMethod: 'wechat' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.status, 'approved');
    const wdId = r.data.withdrawId;
    assert.equal(r.data.amountYuan, 100);
    assert.equal(r.data.netYuan, 100);
    const again = await userCall(L, 'POST', '/api/withdraws', { amount: 100, requestId: 'wd-req-0001', taxAgreed: true, rulesAgreed: true });
    assert.equal(again.status, 200);
    assert.equal(again.data.withdrawId, wdId);
    let cash = await userCall(L, 'GET', '/api/cash/account');
    assert.equal(cash.data.availableYuan, 101);
    assert.equal(cash.data.frozenYuan, 100);
    // 管理员审核通过 / 打款成功
    let wg = await grantFor(financeAdmin, 'withdraw_pay', wdId);
    r = await adminCall(superAdmin, 'POST', `/api/admin/withdrawals/${wdId}/pay`, { success: true, reviewGrantId: wg });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.status, 'paid');
    cash = await userCall(L, 'GET', '/api/cash/account');
    assert.equal(cash.data.frozenYuan, 0);
    assert.equal(cash.data.totalWithdrawnYuan, 100);
    // 税务台账留存
    const tax = await app.ctx.store.list('tax_records', t => t.userId === L.user.id && t.type === 'withholding');
    assert.equal(tax.length, 1);
    assert.equal(tax[0].amountCents, 10000);
    // 切换人工审核，测试驳回 & 打款失败解冻
    let wrGrant = await grantFor(financeAdmin, 'withdraw_rules_update', 'withdraw_rules');
    r = await adminCall(superAdmin, 'PUT', '/api/admin/withdraw-rules', { approvalMode: 'human', dailyMaxCount: 20, reviewGrantId: wrGrant });
    assert.equal(r.status, 200, r.text);
    r = await userCall(L, 'POST', '/api/beans/exchange', { beans: 30000, requestId: 'ex-req-0004' });
    assert.equal(r.status, 200, r.text);
    cash = await userCall(L, 'GET', '/api/cash/account');
    assert.equal(cash.data.availableYuan, 401);
    r = await userCall(L, 'POST', '/api/withdraws', { amount: 200, requestId: 'wd-req-0002', taxAgreed: true, rulesAgreed: true });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.status, 'pending');
    const wd2 = r.data.withdrawId;
    r = await adminCall(superAdmin, 'POST', `/api/admin/withdrawals/${wd2}/reject`, { reason: '' });
    assert.equal(r.status, 400);
    r = await adminCall(superAdmin, 'POST', `/api/admin/withdrawals/${wd2}/reject`, { reason: '资料需核对' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.status, 'rejected');
    cash = await userCall(L, 'GET', '/api/cash/account');
    assert.equal(cash.data.availableYuan, 401);
    assert.equal(cash.data.frozenYuan, 0);
    // 再次申请 → 审核通过 → 打款失败解冻
    r = await userCall(L, 'POST', '/api/withdraws', { amount: 300, requestId: 'wd-req-0003', taxAgreed: true, rulesAgreed: true });
    assert.equal(r.status, 200, r.text);
    const wd3 = r.data.withdrawId;
    r = await adminCall(superAdmin, 'POST', `/api/admin/withdrawals/${wd3}/approve`, { reason: '通过' });
    assert.equal(r.status, 200, r.text);
    wg = await grantFor(financeAdmin, 'withdraw_pay', wd3);
    r = await adminCall(superAdmin, 'POST', `/api/admin/withdrawals/${wd3}/pay`, { success: false, reason: '通道超时', reviewGrantId: wg });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.status, 'failed');
    cash = await userCall(L, 'GET', '/api/cash/account');
    assert.equal(cash.data.availableYuan, 401);
    assert.equal(cash.data.frozenYuan, 0);
    // 打款批次
    wrGrant = await grantFor(financeAdmin, 'withdraw_rules_update', 'withdraw_rules');
    r = await adminCall(superAdmin, 'PUT', '/api/admin/withdraw-rules', { approvalMode: 'hybrid', reviewGrantId: wrGrant });
    assert.equal(r.status, 200);
    r = await userCall(L, 'POST', '/api/withdraws', { amount: 100, requestId: 'wd-req-0004', taxAgreed: true, rulesAgreed: true });
    assert.equal(r.status, 200, r.text);
    // 批量打款必须显式确认（ids 或 all=true），防误操作
    r = await adminCall(superAdmin, 'POST', '/api/admin/withdraw-batches', {});
    assert.equal(r.status, 400);
    r = await adminCall(superAdmin, 'POST', '/api/admin/withdraw-batches', { all: true });
    assert.equal(r.status, 200, r.text);
    const batchId = r.data.id;
    const bg = await grantFor(financeAdmin, 'payout_batch_pay', batchId);
    r = await adminCall(superAdmin, 'POST', `/api/admin/withdraw-batches/${batchId}/pay`, { reviewGrantId: bg });
    assert.equal(r.status, 200, r.text);
    const batch = await app.ctx.store.get('withdraw_batches', batchId);
    assert.equal(batch.status, 'paid');
  });

  await t.test('退款冲正：已入账负余额抵扣与未入账仅改状态', async () => {
    const C = users.C;
    // C 有两笔已入账自购：252 + 252 = 504 豆；全部兑换 → 现金 ¥5.04
    let r = await userCall(C, 'GET', '/api/beans/account');
    assert.equal(r.data.availableBeans, 504);
    r = await userCall(C, 'POST', '/api/beans/exchange', { beans: 504, requestId: 'ex-req-c-0001' });
    assert.equal(r.status, 200, r.text);
    let cash = await userCall(C, 'GET', '/api/cash/account');
    assert.equal(cash.data.availableYuan, 5.04);
    // 第二笔团内订单（buyerSelf 252 豆）退款冲正：可用金豆 0，不足 252 分从现金余额扣回
    let orders = await userCall(C, 'GET', '/api/orders');
    const sorted = orders.data.slice().sort((a, b) => b.rewardBeans - a.rewardBeans);
    const target = sorted.find(o => o.rewardBeans === 252);
    assert.ok(target);
    r = await userCall(C, 'POST', `/api/orders/${target.id}/refund`, { reason: '用户退款测试' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.order.status, 'reversed');
    const beans = await userCall(C, 'GET', '/api/beans/account');
    assert.equal(beans.data.availableBeans, 0);
    cash = await userCall(C, 'GET', '/api/cash/account');
    assert.equal(cash.data.availableYuan, 2.52);
    // 重复退款幂等
    const again = await userCall(C, 'POST', `/api/orders/${target.id}/refund`, {});
    assert.equal(again.status, 200);
    assert.equal(again.data.idempotent, true);
    cash = await userCall(C, 'GET', '/api/cash/account');
    assert.equal(cash.data.availableYuan, 2.52);
    // 冲正流水独立记录、不改历史发放记录（买家 / 分享人 / 团长各一条反向流水）
    const flows = await app.ctx.store.list('profit_flows', f => f.orderId === target.id);
    const reversals = flows.filter(f => f.type === 'reversal');
    assert.equal(reversals.length, 3);
    assert.equal(flows.filter(f => f.type === 'buyer_self').length, 1);
    const rev = reversals.find(f => f.userId === C.user.id);
    assert.equal(rev.beans, -252);
    assert.equal(rev.amountCents, -252);
    assert.equal(flows.find(f => f.type === 'buyer_self').beans, 252);
    // 未入账订单退款只改状态，不产生金豆变动
    const paid = await clickAndOrder(users.u1, 'p1', null, 'order-req-refund-pre');
    r = await userCall(users.u1, 'POST', `/api/orders/${paid.orderId}/refund`, {});
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.order.status, 'refunded');
    const preFlows = await app.ctx.store.list('profit_flows', f => f.orderId === paid.orderId);
    assert.equal(preFlows.length, 0);
    // 部分退款：按实付比例冲正（50% → 买家自购 252 豆冲回 126 豆，订单保持已入账并累计部分退款）
    const u2 = users.u2;
    const partPlaced = await clickAndOrder(u2, 'p1', null, 'order-req-partial-0001');
    await confirmAndSettle(u2, partPlaced.orderId);
    let u2acc = await userCall(u2, 'GET', '/api/beans/account');
    assert.ok(u2acc.data.availableBeans >= 252);
    const beforePartial = u2acc.data.availableBeans;
    r = await adminCall(superAdmin, 'POST', `/api/admin/orders/${partPlaced.orderId}/refund`, { partialAmount: 29.5, reason: '部分退款测试' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.partial, true);
    assert.equal(r.data.order.status, 'credited');
    assert.equal(r.data.order.partialRefundedCents, 2950);
    u2acc = await userCall(u2, 'GET', '/api/beans/account');
    assert.equal(u2acc.data.availableBeans, beforePartial - 126);
    const partFlows = await app.ctx.store.list('profit_flows', f => f.orderId === partPlaced.orderId);
    assert.equal(partFlows.filter(f => f.type === 'reversal').length, 1);
    assert.equal(partFlows.find(f => f.type === 'reversal').beans, -126);
  });

  await t.test('团购核销状态机、死信/对账/告警与 CSV 防注入', async () => {
    const B = users.B;
    // 团购商品 p19：下单待核销，未核销不可直接确认收货
    const placed = await clickAndOrder(B, 'p19', null, 'order-req-gb-0001');
    assert.equal(placed.order.requiresVerify, true);
    let r = await userCall(B, 'POST', `/api/orders/${placed.orderId}/confirm`, {});
    assert.equal(r.status, 400);
    r = await userCall(B, 'POST', `/api/orders/${placed.orderId}/verify`, {});
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.order.status, 'pending_review');
    r = await userCall(B, 'GET', '/api/vouchers');
    assert.equal(r.status, 200);
    assert.ok(r.data.some(v => v.id === placed.orderId && v.couponCode));
    // 渠道回调验签与归因缺失死信
    const payload = { eventType: 'order_paid', status: 'PAID', upstreamOrderId: 'UP-EXT-001', channel: 'meituan' };
    const raw = JSON.stringify(payload);
    const ts = String(Date.now());
    const nonce = 'wh-nonce-000001';
    const { hmacHex } = require('../src/security/crypto');
    const sign = hmacHex(app.config.webhookSecret, `${ts}\n${nonce}\n${raw}`);
    let wh = await rawReq('POST', '/api/webhooks/channel/meituan', { rawBody: raw, sign: false, headers: { 'x-timestamp': ts, 'x-nonce': nonce, 'x-signature': sign } });
    assert.equal(wh.status, 200, wh.text);
    assert.equal(wh.data.ok, true);
    // 重放同一 nonce
    wh = await rawReq('POST', '/api/webhooks/channel/meituan', { rawBody: raw, sign: false, headers: { 'x-timestamp': ts, 'x-nonce': nonce, 'x-signature': sign } });
    assert.equal(wh.data.duplicate, true);
    // 错签名被拒绝
    wh = await rawReq('POST', '/api/webhooks/channel/meituan', { rawBody: raw, sign: false, headers: { 'x-timestamp': ts, 'x-nonce': 'wh-nonce-000002', 'x-signature': 'f'.repeat(64) } });
    assert.equal(wh.status, 403);
    // 归因缺失进入死信
    r = await adminCall(superAdmin, 'GET', '/api/admin/dead-letters');
    assert.ok(r.data.some(d => d.queue === 'dead_letters' || d.queue === 'webhook_order_sync' && d.refId === 'UP-EXT-001'));
    const dl = r.data.find(d => d.refId === 'UP-EXT-001');
    assert.ok(dl);
    r = await adminCall(superAdmin, 'POST', `/api/admin/dead-letters/${dl.id}/resolve`, { reason: '人工确认归因缺失，按仅导购处理' });
    assert.equal(r.status, 200, r.text);
    // 对账差异 → 告警 → 处理
    r = await adminCall(superAdmin, 'POST', '/api/admin/reconciliations/run', { channelKey: 'pdd', period: '2026-01', batchNo: 'REC-TEST-1', actualNetCCents: 1 });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.reconciliation.status, 'open');
    const reconId = r.data.reconciliation.id;
    // 幂等
    const recon2 = await adminCall(superAdmin, 'POST', '/api/admin/reconciliations/run', { channelKey: 'pdd', period: '2026-01', batchNo: 'REC-TEST-1', actualNetCCents: 1 });
    assert.equal(recon2.data.idempotent, true);
    r = await adminCall(superAdmin, 'POST', `/api/admin/reconciliations/${reconId}/resolve`, { note: '已核对差异为测试账单差额' });
    assert.equal(r.status, 200);
    // 资金对账 / 报表 / 导出
    r = await adminCall(superAdmin, 'GET', '/api/admin/fund-reconciliation');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.cash.ok, true, JSON.stringify(r.data.cash));
    assert.equal(r.data.beans.ok, true, JSON.stringify(r.data.beans));
    r = await adminCall(superAdmin, 'GET', '/api/admin/reports/finance');
    assert.equal(r.status, 200);
    assert.ok(r.data.summary.netCYuan >= 0);
    r = await adminCall(superAdmin, 'GET', '/api/admin/reports/export', null, { query: { type: 'users' } });
    assert.equal(r.status, 200);
    assert.ok(r.headers.get('content-type').includes('text/csv'));
    assert.ok(r.text.includes("'=cmd|calc"));
    assert.ok(!r.text.includes('\n=cmd'));
    // 工单回复流转
    r = await rawReq('POST', '/api/tickets', { token: users.evil.token, csrf: users.evil.csrf, body: { title: '金豆未到账', content: '测试工单' } });
    // evil 未开通推客但仍可提交工单（登录即可）
    assert.equal(r.status, 200, r.text);
    const ticketId = r.data.id;
    r = await adminCall(superAdmin, 'GET', `/api/admin/tickets/${ticketId}`);
    assert.equal(r.status, 200);
    r = await adminCall(superAdmin, 'POST', `/api/admin/tickets/${ticketId}/reply`, { content: '已为您核实处理', status: 'resolved' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.status, 'resolved');
    r = await rawReq('GET', '/api/tickets', { token: users.evil.token, sign: false });
    assert.equal(r.data[0].replies.length, 1);
  });

  await t.test('团长月度考核：未达标暂停、连续 2 月退出并解除团队', async () => {
    const L = users.L;
    let r = await adminCall(superAdmin, 'POST', '/api/admin/leader-reviews/run', { month: '2025-01' });
    assert.equal(r.status, 200, r.text);
    const first = r.data.results.find(x => x.leaderId === L.user.id);
    assert.equal(first.result, 'suspended');
    let u = await app.ctx.store.get('users', L.user.id);
    assert.equal(u.leaderStatus, 'suspended');
    // 同月重复考核幂等跳过
    r = await adminCall(superAdmin, 'POST', '/api/admin/leader-reviews/run', { month: '2025-01' });
    assert.equal(r.data.results.find(x => x.leaderId === L.user.id).skipped, true);
    // 第二个月仍未达标 → 退出团长并解除团队
    r = await adminCall(superAdmin, 'POST', '/api/admin/leader-reviews/run', { month: '2025-02' });
    const second = r.data.results.find(x => x.leaderId === L.user.id);
    assert.equal(second.result, 'revoked');
    u = await app.ctx.store.get('users', L.user.id);
    assert.equal(u.isLeader, false);
    assert.equal(u.leaderStatus, 'revoked');
    const B = await app.ctx.store.get('users', users.B.user.id);
    assert.equal(B.teamId, null);
    // 历史订单不回溯；此前一笔团内订单退款已按流水冲正 L 的团长管理奖（-36 豆）
    const acc = await userCall(L, 'GET', '/api/beans/account');
    assert.equal(acc.data.availableBeans, 72 + 100000 - 100 - 20000 - 30000 - 36);
    const lFlows = await app.ctx.store.list('profit_flows', f => f.userId === L.user.id && f.type === 'leader_award');
    assert.equal(lFlows.length, 2); // 历史发放流水不可修改
    const lRev = await app.ctx.store.list('profit_flows', f => f.userId === L.user.id && f.type === 'reversal');
    assert.equal(lRev.length, 1);
    assert.equal(lRev[0].beans, -36);
  });

  await t.test('高并发资金安全：兑换/提现/入账/退款并发防重复、防超提', async () => {
    const U3 = await createPromoterUser('user-u3', { nickname: '并发用户', phoneSuffix: '0013' });
    users.u3 = U3;
    // 重复绑定已被占用的手机号（唯一索引冲突）
    const U4 = await loginUser('user-u4', { nickname: '重复手机号用户' });
    let r = await userCall(U4, 'POST', '/api/auth/phone', { phone: '13800000001', agreed: true });
    assert.equal(r.status, 409);
    // 管理员双人复核调整金豆：+200000 豆
    const ag = await grantFor(financeAdmin, 'beans_adjust', U3.user.id);
    r = await adminCall(superAdmin, 'POST', '/api/admin/beans/adjust', { userId: U3.user.id, direction: 'credit', beans: 200000, reason: '并发测试充值', approvalNo: 'AP-CONC-001', reviewGrantId: ag });
    assert.equal(r.status, 200, r.text);
    let acc = await userCall(U3, 'GET', '/api/beans/account');
    assert.equal(acc.data.availableBeans, 200000);
    // 相同 requestId 并发兑换 10 次（10000 豆 = ¥100）：只成功一次、只生成一条兑换记录
    const sameReq = await Promise.all(Array.from({ length: 10 }, () => userCall(U3, 'POST', '/api/beans/exchange', { beans: 10000, requestId: 'ex-conc-same-001' })));
    const okSame = sameReq.filter(x => x.status === 200);
    assert.ok(okSame.length >= 1, JSON.stringify(sameReq.map(x => x.status)));
    const exId = okSame[0].data.exchangeId;
    assert.ok(okSame.every(x => x.data.exchangeId === exId));
    acc = await userCall(U3, 'GET', '/api/beans/account');
    assert.equal(acc.data.availableBeans, 190000);
    const exRecords = await app.ctx.store.findBy('exchange_records', 'userId', U3.user.id);
    assert.equal(exRecords.filter(e => e.requestId === 'ex-conc-same-001').length, 1);
    // 不同 requestId 并发兑换 20000 豆 × 10：余额 190000 仅能成功 9 次，不得透支
    const diffReq = await Promise.all(Array.from({ length: 10 }, (_, i) => userCall(U3, 'POST', '/api/beans/exchange', { beans: 20000, requestId: `ex-conc-diff-${String(i).padStart(3, '0')}` })));
    const okDiff = diffReq.filter(x => x.status === 200);
    const failDiff = diffReq.filter(x => x.status === 400);
    assert.equal(okDiff.length, 9);
    assert.equal(failDiff.length, 1);
    acc = await userCall(U3, 'GET', '/api/beans/account');
    assert.equal(acc.data.availableBeans, 10000);
    let cash = await userCall(U3, 'GET', '/api/cash/account');
    assert.equal(cash.data.availableYuan, 100 + 1800);
    // 放开每日次数限制后并发提现：现金 ¥1900，10 笔各 ¥120，同一时间仅允许一笔处理中提现，不得重复冻结/超提
    const wrGrant2 = await grantFor(financeAdmin, 'withdraw_rules_update', 'withdraw_rules');
    r = await adminCall(superAdmin, 'PUT', '/api/admin/withdraw-rules', { dailyMaxCount: 20, approvalMode: 'hybrid', reviewGrantId: wrGrant2 });
    assert.equal(r.status, 200, r.text);
    const wdResults = await Promise.all(Array.from({ length: 10 }, (_, i) => userCall(U3, 'POST', '/api/withdraws', { amount: 120, requestId: `wd-conc-${String(i).padStart(4, '0')}`, taxAgreed: true, rulesAgreed: true })));
    const wdOk = wdResults.filter(x => x.status === 200);
    const wdFail = wdResults.filter(x => x.status === 409);
    assert.equal(wdOk.length, 1);
    assert.equal(wdFail.length, 9);
    cash = await userCall(U3, 'GET', '/api/cash/account');
    assert.equal(cash.data.availableYuan, 1780);
    assert.equal(cash.data.frozenYuan, 120);
    const u3Withdraws = (await app.ctx.store.findBy('withdraws', 'userId', U3.user.id)).filter(w => ['pending', 'approved', 'paying', 'paid'].includes(w.status));
    assert.equal(u3Withdraws.length, 1);
    assert.equal(u3Withdraws.reduce((sum, w) => sum + w.amountCents, 0), 12000);
    // 并发入账 / 并发退款：只入账一次、只冲正一次
    const u2 = users.u2;
    const u2Before = (await userCall(u2, 'GET', '/api/beans/account')).data.availableBeans;
    const placed = await clickAndOrder(u2, 'p1', null, 'order-req-conc-0001');
    r = await userCall(u2, 'POST', `/api/orders/${placed.orderId}/confirm`, {});
    assert.equal(r.status, 200, r.text);
    r = await adminCall(superAdmin, 'POST', `/api/admin/orders/${placed.orderId}/channel-receipt`, { settleRef: 'CONC-SETTLE-001', reason: '并发测试渠道到账' });
    assert.equal(r.status, 200, r.text);
    const settleResults = await Promise.all([
      adminCall(superAdmin, 'POST', `/api/admin/orders/${placed.orderId}/settle`, { reason: '并发入账测试1' }),
      adminCall(superAdmin, 'POST', `/api/admin/orders/${placed.orderId}/settle`, { reason: '并发入账测试2' })
    ]);
    assert.ok(settleResults.every(x => x.status === 200), JSON.stringify(settleResults.map(x => ({ s: x.status, t: x.text }))));
    let u2acc = await userCall(u2, 'GET', '/api/beans/account');
    assert.equal(u2acc.data.availableBeans, u2Before + 252); // 自购统一 35% → 252 豆
    let flows = await app.ctx.store.findBy('profit_flows', 'orderId', placed.orderId);
    assert.equal(flows.filter(f => f.type === 'buyer_self').length, 1);
    const refundResults = await Promise.all([
      adminCall(superAdmin, 'POST', `/api/admin/orders/${placed.orderId}/refund`, { reason: '并发退款测试1' }),
      adminCall(superAdmin, 'POST', `/api/admin/orders/${placed.orderId}/refund`, { reason: '并发退款测试2' })
    ]);
    assert.ok(refundResults.every(x => x.status === 200), JSON.stringify(refundResults.map(x => ({ s: x.status, t: x.text }))));
    u2acc = await userCall(u2, 'GET', '/api/beans/account');
    assert.equal(u2acc.data.availableBeans, u2Before);
    flows = await app.ctx.store.findBy('profit_flows', 'orderId', placed.orderId);
    assert.equal(flows.filter(f => f.type === 'reversal').length, 1);
    const finalOrder = await app.ctx.store.get('orders', placed.orderId);
    assert.equal(finalOrder.status, 'reversed');
  });

  await t.test('中台运营模块 CRUD 与风控/系统接口回归', async () => {
    let r = await rawReq('GET', '/api/admin/channels', { sign: false });
    assert.equal(r.status, 401);
    // 同款映射库：新建 → 待审核 → 审核通过
    r = await adminCall(superAdmin, 'POST', '/api/admin/mappings', { type: 'spu', name: '心相印抽纸同款', spuKey: 'SPU-MAP-TEST-1', items: [{ platform: '拼多多', productId: 'p1' }] });
    assert.equal(r.status, 200, r.text);
    const mapId = r.data.id;
    assert.equal(r.data.status, 'pending');
    r = await adminCall(superAdmin, 'GET', '/api/admin/mappings', null, { query: { keyword: '心相印抽纸同款' } });
    assert.equal(r.status, 200, r.text);
    assert.ok(Array.isArray(r.data) && r.data.some(m => m.id === mapId));
    r = await adminCall(superAdmin, 'POST', `/api/admin/mappings/${mapId}/review`, { action: 'approve', reason: '核对一致' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.status, 'active');
    // 活动 / 资源位 / 搜索敏感词与内容巡检
    r = await adminCall(superAdmin, 'POST', '/api/admin/activities', { id: 'act_test_1', title: '回归测试活动', scene: 'ec', faceValue: 10, status: 'online' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.id, 'act_test_1');
    r = await adminCall(superAdmin, 'POST', '/api/admin/activities', { title: '非法面值', faceValue: 'abc' });
    assert.equal(r.status, 400);
    r = await adminCall(superAdmin, 'GET', '/api/admin/activities');
    assert.ok(Array.isArray(r.data) && r.data.some(a => a.id === 'act_test_1'));
    r = await adminCall(superAdmin, 'POST', '/api/admin/resource-slots', { id: 'slot_test_1', name: '测试资源位', position: 'home', productIds: ['p1', 'p2'] });
    assert.equal(r.status, 200, r.text);
    r = await adminCall(superAdmin, 'GET', '/api/admin/resource-slots');
    assert.ok(r.data.some(s => s.id === 'slot_test_1'));
    r = await adminCall(superAdmin, 'POST', '/api/admin/sensitive-words', { word: '保本保息' });
    assert.equal(r.status, 200, r.text);
    const swId = r.data.id;
    r = await adminCall(superAdmin, 'POST', '/api/admin/content/inspect', { text: '这个商品保本保息稳赚不赔' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.passed, false);
    assert.ok(r.data.hits.includes('保本保息'));
    r = await adminCall(superAdmin, 'DELETE', `/api/admin/sensitive-words/${swId}`);
    assert.equal(r.status, 200, r.text);
    // 渠道推广位 / 供应场景 / 同步任务 / 测查记录
    r = await adminCall(superAdmin, 'POST', '/api/admin/slots', { id: 'slot_crud_test', name: '测试推广位', channelKey: 'pdd', ownerType: 'platform', param: 'test_slot' });
    assert.equal(r.status, 200, r.text);
    r = await adminCall(superAdmin, 'GET', '/api/admin/slots', null, { query: { channelKey: 'pdd', page: '1', pageSize: '10' } });
    assert.equal(r.status, 200, r.text);
    assert.ok(r.data.items.some(s => s.id === 'slot_crud_test'));
    r = await adminCall(superAdmin, 'DELETE', '/api/admin/slots/slot_crud_test');
    assert.equal(r.status, 200, r.text);
    r = await adminCall(superAdmin, 'GET', '/api/admin/supply');
    assert.equal(r.status, 200, r.text);
    const supplyId = r.data.find(x => x.channelKey === 'pdd' && x.scene === 'ec').id;
    r = await adminCall(superAdmin, 'PUT', `/api/admin/supply/${supplyId}`, { enabled: false, note: '维护测试' });
    assert.equal(r.status, 200, r.text);
    r = await adminCall(superAdmin, 'PUT', `/api/admin/supply/${supplyId}`, { enabled: true, note: '' });
    assert.equal(r.status, 200, r.text);
    r = await adminCall(superAdmin, 'POST', '/api/admin/sync-tasks/pdd/run', {});
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.channelKey, 'pdd');
    r = await adminCall(superAdmin, 'GET', '/api/admin/sync-tasks');
    assert.equal(r.status, 200);
    assert.ok(r.data.some(x => x.channelKey === 'pdd' && x.lastRun));
    r = await adminCall(superAdmin, 'GET', '/api/admin/channel-tests', null, { query: { channelKey: 'pdd' } });
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.data));
    // 商品管理：创建 / 校验 / 更新 / 列表与用户端缓存失效
    // 商品佣金/价格参数需财务复核授权，防止运营单人篡改佣金参数套利
    r = await adminCall(superAdmin, 'POST', '/api/admin/products', { id: 'p_crud_test', title: '回归测试商品 抽纸', scene: 'ec', platform: '美团', channelKey: 'meituan', price: 19.9, origPrice: 29.9, cGross: 5, feeRateBps: 1000, netC: 4.5 });
    assert.equal(r.status, 400);
    let pg = await grantFor(financeAdmin, 'product_create', 'new_product');
    r = await adminCall(superAdmin, 'POST', '/api/admin/products', { id: 'p_crud_test', title: '回归测试商品 抽纸', scene: 'ec', platform: '美团', channelKey: 'meituan', price: 19.9, origPrice: 29.9, cGross: 5, feeRateBps: 1000, netC: 4.5, reviewGrantId: pg });
    assert.equal(r.status, 200, r.text);
    r = await adminCall(superAdmin, 'POST', '/api/admin/products', { title: 'NaN 价格测试', price: 'abc', channelKey: 'pdd' });
    assert.equal(r.status, 400);
    pg = await grantFor(financeAdmin, 'product_update', 'p_crud_test');
    r = await adminCall(superAdmin, 'PUT', '/api/admin/products/p_crud_test', { price: 29.9, title: '回归测试商品 抽纸 新', reviewGrantId: pg });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.priceCents, 2990);
    r = await rawReq('GET', '/api/products?keyword=回归测试商品', { sign: false });
    assert.equal(r.status, 200, r.text);
    assert.ok(r.data.items.some(p => p.id === 'p_crud_test'));
    r = await rawReq('GET', '/api/products/p_crud_test', { sign: false });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.price, 29.9);
    // 风控规则 / 事件处理 / 用户冻结解冻
    r = await adminCall(superAdmin, 'GET', '/api/admin/risk-rules');
    assert.equal(r.status, 200);
    const rules = r.data.rules;
    r = await adminCall(superAdmin, 'PUT', '/api/admin/risk-rules', { rules, reason: '回归测试保存规则' });
    assert.equal(r.status, 200, r.text);
    const u4Id = users.evil.user.id;
    r = await adminCall(superAdmin, 'POST', `/api/admin/users/${u4Id}/risk`, { action: 'freeze', reason: '风险测试冻结' });
    assert.equal(r.status, 200, r.text);
    r = await adminCall(superAdmin, 'GET', '/api/admin/risk-events', null, { query: { userId: u4Id } });
    assert.equal(r.status, 200);
    assert.ok(r.data.length >= 1);
    const evId = r.data[0].id;
    r = await adminCall(superAdmin, 'POST', `/api/admin/risk-events/${evId}/handle`, { reason: '已核实处理' });
    assert.equal(r.status, 200, r.text);
    r = await adminCall(superAdmin, 'POST', `/api/admin/users/${u4Id}/risk`, { action: 'unfreeze', reason: '解除测试冻结' });
    assert.equal(r.status, 200, r.text);
    // 告警 / 系统参数 / 渠道费用 / 批次列表
    r = await adminCall(superAdmin, 'GET', '/api/admin/alerts');
    assert.equal(r.status, 200);
    if (r.data.length) {
      const alertId = r.data[0].id;
      r = await adminCall(superAdmin, 'POST', `/api/admin/alerts/${alertId}/resolve`, {});
      assert.equal(r.status, 200, r.text);
    }
    r = await adminCall(superAdmin, 'GET', '/api/admin/system/params');
    assert.equal(r.status, 200);
    r = await adminCall(superAdmin, 'PUT', '/api/admin/system/params', { siteName: '算利聚合', afterSaleDays: 15, attributionWindowDays: 15 });
    assert.equal(r.status, 200, r.text);
    r = await adminCall(superAdmin, 'POST', '/api/admin/reconciliations/run', { channelKey: 'pdd', period: '2026-01-02', batchNo: 'REC-DAY-1', actualNetCCents: 0 });
    assert.equal(r.status, 200, r.text);
    r = await adminCall(superAdmin, 'POST', '/api/admin/reconciliations/run', { channelKey: 'pdd', period: '2026-01-01~2026-01-03', batchNo: 'REC-RANGE-1', actualNetCCents: 0 });
    assert.equal(r.status, 200, r.text);
    r = await adminCall(superAdmin, 'POST', '/api/admin/reconciliations/run', { channelKey: 'pdd', period: '2026/01', batchNo: 'REC-BAD-1' });
    assert.equal(r.status, 400);
    r = await adminCall(superAdmin, 'POST', '/api/admin/channel-fees', { channelKey: 'pdd', type: 'annual_fee', period: '2026', amount: 1000, note: '测试年费' });
    assert.equal(r.status, 200, r.text);
    r = await adminCall(superAdmin, 'GET', '/api/admin/channel-fees');
    assert.equal(r.status, 200);
    assert.ok(r.data.length >= 1);
    r = await adminCall(superAdmin, 'GET', '/api/admin/withdraw-batches');
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.data) && r.data.length >= 1);
    r = await adminCall(superAdmin, 'GET', '/api/admin/promoters', null, { query: { page: '1', pageSize: '5' } });
    assert.equal(r.status, 200, r.text);
    assert.ok(r.data.total >= 1 && r.data.items.length <= 5);
    r = await adminCall(superAdmin, 'GET', '/api/admin/invites');
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.data));
    r = await adminCall(superAdmin, 'GET', '/api/admin/leader-reviews');
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.data));
    r = await adminCall(superAdmin, 'GET', '/api/admin/leader-reviews', null, { query: { leaderId: users.L.user.id } });
    assert.equal(r.status, 200);
    assert.ok(r.data.length >= 2);
    // 用户端通知全部已读 / 注销申请 / 粘贴查券
    r = await userCall(users.u1, 'POST', '/api/notifications/read-all', {});
    assert.equal(r.status, 200, r.text);
    r = await userCall(users.u1, 'GET', '/api/notifications');
    assert.ok(Array.isArray(r.data));
    // TTL 批量清理能力（索引化 purgeBefore，定时任务每轮批量删除）
    await app.ctx.store.insert('nonces', 'expired_smoke_nonce', { expiresAt: Date.now() - 10000, createdAt: Date.now() - 20000 });
    const purged = await app.ctx.store.purgeBefore('nonces', 'expiresAt', Date.now(), 100);
    assert.ok(purged >= 1);
    assert.equal(await app.ctx.store.get('nonces', 'expired_smoke_nonce'), null);
    r = await userCall(users.u1, 'POST', '/api/user/cancellation', { reason: '回归测试注销登记' });
    assert.equal(r.status, 200, r.text);
    assert.ok(r.data.ticketId);
    r = await rawReq('POST', '/api/search/lookup', { body: { text: '【淘宝】￥abc￥ 心相印抽纸 24 包 https://m.tb.cn/x' }, sign: false });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.sourcePlatform, '淘宝');
    r = await rawReq('GET', '/api/compare?type=hotel&key=HT-301', { sign: false });
    assert.equal(r.status, 200, r.text);
    assert.ok(Array.isArray(r.data.items));
    // 权限隔离：客服角色看不到用户分润流水明细
    const svc = await loginAdmin('service', '123456');
    r = await adminCall(svc, 'GET', `/api/admin/users/${u3IdForUi()}`, null);
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.data.recentFlows, []);
  });

  function u3IdForUi() {
    const found = users.u3 && users.u3.user;
    return found ? found.id : 'none';
  }

  await t.test('前台与中台页面接口覆盖、查询下推与缓存回归', async () => {
    // 用户端公开目录接口
    let r = await rawReq('GET', '/api/home', { sign: false });
    assert.equal(r.status, 200, r.text);
    assert.ok(Array.isArray(r.data.products) && r.data.products.length > 0);
    assert.ok(Array.isArray(r.data.scenes) && r.data.scenes.length >= 7);
    r = await rawReq('GET', '/api/search?q=抽纸', { sign: false });
    assert.equal(r.status, 200, r.text);
    assert.ok(r.data.total >= 1 && r.data.items.length <= 20);
    assert.ok(r.data.items.every(p => p.pending || p.price != null));
    r = await rawReq('GET', '/api/compare?type=spu&key=SPU-TISSUE-XXY-24', { sign: false });
    assert.equal(r.status, 200, r.text);
    assert.ok(r.data.items.length >= 1);
    r = await rawReq('GET', '/api/products?scene=ec&sort=price_asc&page=1&pageSize=2', { sign: false });
    assert.equal(r.status, 200, r.text);
    assert.ok(r.data.items.length <= 2);
    assert.ok(r.data.total >= 3);
    // 中台工作台 / 报表（聚合 + 缓存）
    r = await adminCall(superAdmin, 'GET', '/api/admin/dashboard');
    assert.equal(r.status, 200, r.text);
    assert.ok(r.data.kpis && r.data.todos && Array.isArray(r.data.channelHealth));
    assert.ok(r.data.kpis.totalOrders >= 1);
    r = await adminCall(superAdmin, 'GET', '/api/admin/reports/overview', null, { query: { days: '3' } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.series.length, 3);
    r = await adminCall(superAdmin, 'GET', '/api/admin/reports/channels', null, { query: { groupBy: 'channel' } });
    assert.equal(r.status, 200, r.text);
    assert.ok(Array.isArray(r.data) && r.data.some(x => x.key === 'meituan'));
    r = await adminCall(superAdmin, 'GET', '/api/admin/reports/channels', null, { query: { groupBy: 'product' } });
    assert.equal(r.status, 200, r.text);
    assert.ok(Array.isArray(r.data) && r.data.some(x => x.key === 'p1'));
    r = await adminCall(superAdmin, 'GET', '/api/admin/reports/promoters');
    assert.equal(r.status, 200, r.text);
    assert.ok(Array.isArray(r.data));
    r = await adminCall(superAdmin, 'GET', '/api/admin/reports/finance');
    assert.equal(r.status, 200, r.text);
    assert.ok(r.data.summary.platformRetentionYuan >= 0);
    // 中台列表查询分页下推
    r = await adminCall(superAdmin, 'GET', '/api/admin/users', null, { query: { page: '1', pageSize: '5', keyword: '并发' } });
    assert.equal(r.status, 200, r.text);
    assert.ok(r.data.total >= 1 && r.data.items.length <= 5);
    const u3row = r.data.items.find(x => x.nickname === '并发用户');
    assert.ok(u3row);
    r = await adminCall(superAdmin, 'GET', `/api/admin/users/${u3row.id}`);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.stats.withdraws >= 1, true);
    assert.ok(Array.isArray(r.data.recentOrders));
    r = await adminCall(superAdmin, 'GET', '/api/admin/products', null, { query: { page: '1', pageSize: '5', keyword: '抽纸' } });
    assert.equal(r.status, 200, r.text);
    assert.ok(r.data.total >= 1 && r.data.items.length <= 5);
    r = await adminCall(superAdmin, 'GET', '/api/admin/withdrawals', null, { query: { page: '1', pageSize: '5' } });
    assert.equal(r.status, 200, r.text);
    assert.ok(r.data.total >= 3 && r.data.items.length <= 5);
    r = await adminCall(superAdmin, 'GET', '/api/admin/leaders');
    assert.equal(r.status, 200, r.text);
    assert.ok(Array.isArray(r.data.leaders));
    r = await adminCall(superAdmin, 'GET', '/api/admin/slots', null, { query: { page: '1', pageSize: '5' } });
    assert.equal(r.status, 200, r.text);
    assert.ok(Array.isArray(r.data.items));
    r = await adminCall(superAdmin, 'GET', '/api/admin/tickets', null, { query: { page: '1', pageSize: '5' } });
    assert.equal(r.status, 200, r.text);
    assert.ok(Array.isArray(r.data.items) && r.data.total >= 1);
    r = await adminCall(superAdmin, 'GET', '/api/admin/audit-logs', null, { query: { page: '1', pageSize: '5' } });
    assert.equal(r.status, 200, r.text);
    assert.ok(r.data.total > 0 && r.data.items.length <= 5);
    r = await adminCall(superAdmin, 'GET', '/api/admin/profit-flows', null, { query: { page: '1', limit: '5' } });
    assert.equal(r.status, 200, r.text);
    assert.ok(r.data.total > 0 && r.data.items.length <= 5);
    r = await adminCall(superAdmin, 'GET', '/api/admin/bean-accounts', null, { query: { page: '1', pageSize: '5' } });
    assert.equal(r.status, 200, r.text);
    assert.ok(Array.isArray(r.data.items) && r.data.total >= 1);
    r = await adminCall(superAdmin, 'GET', '/api/admin/tax-records', null, { query: { page: '1', pageSize: '5' } });
    assert.equal(r.status, 200, r.text);
    assert.ok(Array.isArray(r.data.items));
    r = await adminCall(superAdmin, 'GET', '/api/admin/roles');
    assert.equal(r.status, 200, r.text);
    assert.ok(r.data.some(x => x.role === 'super_admin'));
  });

  await t.test('CPS 商品策略：已接入平台筛选、无券返利与粘贴链接解析', async () => {
    let r = await adminCall(superAdmin, 'GET', '/api/admin/system/params');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.productPolicy.onlyConnectedPlatforms, true);
    assert.equal(r.data.productPolicy.allowNoCouponProducts, true);
    assert.equal(r.data.productPolicy.noCouponRebateEnabled, true);
    // 缺第二复核授权应拦截
    r = await adminCall(superAdmin, 'PUT', '/api/admin/system/params', { productPolicy: { resolveCacheTtlSec: 600 } });
    assert.equal(r.status, 400, r.text);
    // 类型不合法应拦截
    let g = await grantFor(financeAdmin, 'product_policy_update', 'product_policy');
    r = await adminCall(superAdmin, 'PUT', '/api/admin/system/params', { productPolicy: { pasteLookupEnabled: 'yes' }, reviewGrantId: g });
    assert.equal(r.status, 400, r.text);
    // 合法更新并持久化
    g = await grantFor(financeAdmin, 'product_policy_update', 'product_policy');
    r = await adminCall(superAdmin, 'PUT', '/api/admin/system/params', { productPolicy: { resolveCacheTtlSec: 600, lookupMaxResults: 10 }, reviewGrantId: g });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.productPolicy.resolveCacheTtlSec, 600);
    assert.equal(r.data.productPolicy.lookupMaxResults, 10);
    r = await adminCall(superAdmin, 'GET', '/api/admin/system/params');
    assert.equal(r.data.productPolicy.resolveCacheTtlSec, 600);
    // 商品列表仅展示已接入可售平台，待接入平台不返回价格，无券商品照常展示
    r = await rawReq('GET', '/api/products?pageSize=100', { sign: false });
    assert.equal(r.status, 200, r.text);
    assert.ok(r.data.items.length > 0);
    assert.ok(r.data.items.every(p => !p.pending && p.price != null && !['淘宝', '京东', '抖音团购'].includes(p.platform)));
    const noCoupon = r.data.items.find(p => p.id === 'p1');
    assert.ok(noCoupon && noCoupon.coupon === 0 && noCoupon.hasCoupon === false);
    // 已开通用户查看无券商品：仍展示按净佣金计算的预计返利
    r = await userCall(users.u1, 'GET', '/api/products/p1');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.coupon, 0);
    assert.equal(r.data.hasCoupon, false);
    assert.ok(r.data.estimateBeans > 0 && r.data.estimateAmount > 0);
    // 粘贴拼多多链接：合规下线渠道，识别平台与商品 ID 但不返回任何匹配与返利
    r = await rawReq('POST', '/api/search/lookup', { token: users.u1.token, body: { text: '【拼多多】心相印抽纸 24 包 https://mobile.yangkeduo.com/goods.html?goods_id=123456789' }, sign: false });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.sourcePlatform, '拼多多');
    assert.equal(r.data.platformKey, 'pdd');
    assert.equal(r.data.itemId, '123456789');
    assert.equal(r.data.connected, false);
    assert.equal(r.data.supported, false);
    assert.equal(r.data.reason, 'platform_not_connected');
    assert.equal(r.data.matches.length, 0);
    assert.ok(r.data.note.includes('暂未接入'));
    // 粘贴未接入平台链接：明确拦截且不返回虚假返利
    r = await rawReq('POST', '/api/search/lookup', { body: { text: '【淘宝】心相印抽纸 24 包 https://item.taobao.com/item.htm?id=987654321' }, sign: false });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.platformKey, 'taobao');
    assert.equal(r.data.itemId, '987654321');
    assert.equal(r.data.connected, false);
    assert.equal(r.data.supported, false);
    assert.equal(r.data.reason, 'platform_not_connected');
    assert.equal(r.data.matches.length, 0);
    // 未识别平台链接时按关键词回退到已接入商品
    r = await rawReq('POST', '/api/search/lookup', { body: { text: '心相印抽纸 24 包' }, sign: false });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.reason, 'keyword_search');
    assert.ok(r.data.matches.length >= 1);
    // 比价仅包含已接入合规平台且仅展示单一平台，不含拼多多等下线 / 待接入平台
    r = await rawReq('GET', '/api/compare?type=spu&key=SPU-TISSUE-XXY-24', { sign: false });
    assert.equal(r.status, 200, r.text);
    assert.ok(r.data.items.length <= 1);
    assert.ok(r.data.items.every(p => !p.pending && p.platform === '美团'));
  });

  await t.test('查返利：粘贴链接直接给出有没有返利与预计金豆', async () => {
    const now = Date.now();
    const base = {
      id: 'lp_test_deal_1', scene: 'groupbuy', platform: '美团', channelKey: 'meituan', channelType: 'direct',
      title: '查返利测试团购套餐', spec: '', priceCents: 1990, origPriceCents: 3990, couponCents: 2000,
      cGrossCents: 800, feeRateBps: 0, otherDeductCents: 0, netCCents: 800,
      imageUrl: '', category: '到餐', sold: '', groupbuy: true, platformItemId: '987654321',
      source: 'channel_sync', status: 'active', createdAt: now, updatedAt: now
    };
    await app.ctx.store.insert('products', 'lp_test_deal_1', base);
    try {
      // 精确命中：直接告诉用户有返利、预计返多少金豆
      let r = await rawReq('POST', '/api/search/lookup', { token: users.u1.token, body: { text: 'https://www.meituan.com/deal/987654321.html' }, sign: false });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.data.sourcePlatform, '美团');
      assert.equal(r.data.itemId, '987654321');
      assert.equal(r.data.verdict, 'has_rebate');
      assert.equal(r.data.hasRebate, true);
      assert.ok(/有返利/.test(r.data.summary) && /金豆/.test(r.data.summary));
      assert.equal(r.data.matches.length, 1);
      assert.equal(r.data.matches[0].id, 'lp_test_deal_1');
      assert.ok(r.data.matches[0].estimateBeans > 0);
      assert.equal(r.data.matches[0].rebateAvailable, true);
      // 未登录查询：也能判断“有没有返利”，但不返回金额
      r = await rawReq('POST', '/api/search/lookup', { body: { text: 'https://www.meituan.com/deal/987654321.html' }, sign: false });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.data.verdict, 'has_rebate');
      assert.equal(r.data.hasRebate, true);
      assert.ok(/登录后/.test(r.data.summary));
      assert.equal(r.data.matches[0].estimateBeans, undefined);
      // 未收录商品：不返回虚假匹配或返利结论
      r = await rawReq('POST', '/api/search/lookup', { token: users.u1.token, body: { text: 'https://www.meituan.com/deal/111111.html' }, sign: false });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.data.verdict, 'not_found');
      assert.equal(r.data.hasRebate, null);
      assert.equal(r.data.matches.length, 0);
      // 不支持的链接：不按平台名乱匹配
      r = await rawReq('POST', '/api/search/lookup', { body: { text: 'https://example.com/item/123' }, sign: false });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.data.verdict, 'need_text');
      assert.equal(r.data.matches.length, 0);
    } finally {
      await app.ctx.store.remove('products', 'lp_test_deal_1');
    }
  });

  await t.test('CPS 回调乱序补处理、渠道独立密钥与可配置字段映射、邀请循环绑定防护', async () => {
    const u1 = users.u1;
    // 1) 退款回调先于下单回调：进入待处理队列，订单创建后自动补退款
    let r = await userCall(u1, 'POST', '/api/click', { productId: 'p1' });
    assert.equal(r.status, 200, r.text);
    const ct1 = r.data.clickToken;
    r = await postWebhook('meituan', { eventType: 'order_refund', status: 'REFUNDED', upstreamOrderId: 'UP-REV-001', reason: '乱序退款' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.deferred, true);
    r = await postWebhook('meituan', { eventType: 'order_paid', status: 'PAID', upstreamOrderId: 'UP-REV-001', clickToken: ct1, productId: 'p1' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.action, 'created');
    let order = (await app.ctx.store.findBy('orders', 'channelOrder', ['meituan', 'UP-REV-001']))[0];
    assert.ok(order);
    assert.equal(order.status, 'refunded');
    // 同事件重放（新 nonce）仍按事件幂等拒绝重复处理
    const dup = await postWebhook('meituan', { eventType: 'order_refund', status: 'REFUNDED', upstreamOrderId: 'UP-REV-001', reason: '乱序退款' });
    assert.equal(dup.data.duplicate, true);
    // 终态订单收到迟到核销回调：忽略，不回退状态
    const stale = await postWebhook('meituan', { eventType: 'order_receipt', status: 'RECEIVED', upstreamOrderId: 'UP-REV-001' });
    assert.equal(stale.status, 200, stale.text);
    assert.equal(stale.data.action, 'ignored');
    order = await app.ctx.store.get('orders', order.id);
    assert.equal(order.status, 'refunded');
    // 2) 核销回调先于下单回调：订单创建后自动推进到待审核
    r = await userCall(u1, 'POST', '/api/click', { productId: 'p1' });
    const ct2 = r.data.clickToken;
    r = await postWebhook('meituan', { eventType: 'order_receipt', status: 'RECEIVED', upstreamOrderId: 'UP-RCP-001' });
    assert.equal(r.data.deferred, true);
    r = await postWebhook('meituan', { eventType: 'order_paid', status: 'PAID', upstreamOrderId: 'UP-RCP-001', clickToken: ct2, productId: 'p1' });
    assert.equal(r.status, 200, r.text);
    const order2 = (await app.ctx.store.findBy('orders', 'channelOrder', ['meituan', 'UP-RCP-001']))[0];
    assert.ok(order2);
    assert.equal(order2.status, 'pending_review');
    // 3) 渠道独立回调密钥 + 字段映射配置（以沙箱渠道 taobao 验证，不影响 pdd 交易）
    const tbGrant = await grantFor(opsAdmin, 'channel_config_save', 'taobao');
    r = await adminCall(superAdmin, 'PUT', '/api/admin/channels/taobao', {
      webhookSecret: 'taobao_channel_secret_2026',
      webhookConfig: { eventField: 'evt', orderIdField: 'oid', statusField: 'st', signHeader: 'x-tb-sign', timestampHeader: 'x-tb-ts', nonceHeader: 'x-tb-nonce' },
      reviewGrantId: tbGrant
    });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.channel.webhookSecretMasked, true);
    assert.ok(!r.text.includes('taobao_channel_secret_2026'));
    // 用全局密钥签名（错误密钥）应被拒绝
    r = await postWebhook('taobao', { evt: 'order_refund', st: 'REFUNDED', oid: 'TB-UNKNOWN-1' }, { headerStyle: 'tb' });
    assert.equal(r.status, 403, r.text);
    // 用渠道独立密钥 + 配置字段签名应通过，并进入乱序待处理队列
    r = await postWebhook('taobao', { evt: 'order_refund', st: 'REFUNDED', oid: 'TB-UNKNOWN-1' }, { headerStyle: 'tb', secret: 'taobao_channel_secret_2026' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.deferred, true);
    const pending = await app.ctx.store.findBy('webhook_pending', 'orderEvents', ['taobao', 'TB-UNKNOWN-1']);
    assert.equal(pending.length, 1);
    // 3.5) 自定义联盟：无需修改核心代码，双人复核创建渠道定义 → 配置 → 测通 → 独立密钥回调
    let cg = await grantFor(opsAdmin, 'channel_def_create', 'testmall');
    r = await adminCall(superAdmin, 'POST', '/api/admin/channels/custom', {
      key: 'testmall', name: '测试联盟', shortName: '测试商城', type: 'direct',
      configFields: ['appKey', 'appSecret', 'callbackParam'], secretFields: ['appSecret'], scenes: ['ec'], reviewGrantId: cg
    });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.def.generic, true);
    cg = await grantFor(opsAdmin, 'channel_config_save', 'testmall');
    r = await adminCall(superAdmin, 'PUT', '/api/admin/channels/testmall', {
      config: { appKey: 'tm_key', appSecret: 'tm_secret_1234', callbackParam: 'ct' },
      webhookSecret: 'testmall_webhook_secret_123', reviewGrantId: cg
    });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.channel.status, 'degraded');
    r = await adminCall(superAdmin, 'POST', '/api/admin/channels/testmall/test', {});
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.ok, true);
    assert.equal(r.data.mode, 'config_verified');
    r = await adminCall(superAdmin, 'GET', '/api/admin/channels');
    const tm = r.data.find(c => c.key === 'testmall');
    assert.ok(tm);
    assert.equal(tm.configured, true);
    assert.equal(tm.status, 'connected');
    r = await postWebhook('testmall', { eventType: 'order_refund', status: 'REFUNDED', upstreamOrderId: 'TM-UNKNOWN-1', reason: '自定义联盟乱序退款' }, { secret: 'testmall_webhook_secret_123' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.deferred, true);
    const tmPending = await app.ctx.store.findBy('webhook_pending', 'orderEvents', ['testmall', 'TM-UNKNOWN-1']);
    assert.equal(tmPending.length, 1);
    // 4) 邀请循环绑定防护：A 绑定 B 后，B 再绑定 A 必须被拒绝
    const A = await loginUser('cycle-a', { nickname: '循环A' });
    const B = await loginUser('cycle-b', { nickname: '循环B' });
    r = await userCall(A, 'POST', '/api/invites/bind', { inviteCode: B.user.inviteCode });
    assert.equal(r.status, 200, r.text);
    r = await userCall(B, 'POST', '/api/invites/bind', { inviteCode: A.user.inviteCode });
    assert.equal(r.status, 400);
    assert.ok(r.data.message.includes('循环'));
  });

  await t.test('异常挂起订单人工恢复与退款兜底', async () => {
    const u1 = users.u1;
    // 场景1：下单后因异常被挂起 → 用户不可自行确认 → 中台填写原因恢复 → 进入待审核
    const p1 = await clickAndOrder(u1, 'p1', null, 'order-req-susp-0001');
    await app.ctx.store.update('orders', p1.orderId, { status: 'suspended', suspendedReason: '风控测试挂起' });
    let r = await userCall(u1, 'POST', `/api/orders/${p1.orderId}/confirm`, {});
    assert.equal(r.status, 409, r.text);
    r = await adminCall(superAdmin, 'POST', `/api/admin/orders/${p1.orderId}/resume`, {});
    assert.equal(r.status, 400);
    r = await adminCall(superAdmin, 'POST', `/api/admin/orders/${p1.orderId}/resume`, { reason: '人工核查订单真实有效，恢复处理' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.order.status, 'pending_review');
    // 场景2：挂起订单可直接由中台人工退款
    const p2 = await clickAndOrder(u1, 'p1', null, 'order-req-susp-0002');
    await app.ctx.store.update('orders', p2.orderId, { status: 'suspended', suspendedReason: '风控测试挂起' });
    r = await adminCall(superAdmin, 'POST', `/api/admin/orders/${p2.orderId}/refund`, { reason: '挂起订单人工退款' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.order.status, 'refunded');
    const logs = await adminCall(superAdmin, 'GET', '/api/admin/audit-logs', null, { query: { action: 'admin_order_resume' } });
    assert.ok(logs.data.total >= 1);
  });

  await t.test('退出登录使会话失效与审计日志', async () => {
    const u = users.u2;
    let r = await userCall(u, 'POST', '/api/auth/logout', {});
    assert.equal(r.status, 200, r.text);
    r = await userCall(u, 'GET', '/api/auth/me');
    assert.equal(r.data.user, null);
    r = await userCall(u, 'GET', '/api/orders');
    assert.equal(r.status, 401);
    const auditRes = await adminCall(superAdmin, 'GET', '/api/admin/audit-logs', null, { query: { module: 'finance' } });
    assert.equal(auditRes.status, 200);
    assert.ok(auditRes.data.total > 0);
    const loginAudit = await adminCall(superAdmin, 'GET', '/api/admin/audit-logs', null, { query: { action: 'admin_login_failed' } });
    assert.ok(loginAudit.data.total >= 5);
  });

  await t.test('存储持久化、备份与恢复校验', async () => {
    if (app.store.driver === 'file') {
      const backupDir = path.join(dir, 'backups');
      const result = await app.store.backupTo(backupDir);
      assert.ok(fs.existsSync(result.file));
      assert.equal(result.checksum.length, 64);
      // 快照文件 checksum 校验
      const snap = JSON.parse(fs.readFileSync(path.join(dir, 'cps-data.json'), 'utf8'));
      assert.equal(snap.format, 1);
      assert.ok(snap.data.orders && Object.keys(snap.data.orders).length > 0);
    } else {
      const ping = await app.store.ping();
      assert.equal(ping.ok, true);
      assert.equal(ping.driver, 'mysql');
      const orders = await app.store.list('orders');
      assert.ok(orders.length > 0);
      const snap = await app.store.get('commission_snapshots', orders.find(o => o.status === 'credited').id);
      assert.ok(snap);
    }
  });

  await app.close();
});
