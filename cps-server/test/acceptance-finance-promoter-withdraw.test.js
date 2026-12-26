'use strict';

/**
 * 验收自动化（docs/验收方案.md 第 14~18 节 P0 用例）：
 * BEAN 金豆 / PROMO 推客关系与分佣 / WITHDRAW 提现 / ADMIN 后台权限与审计。
 * 使用独立临时数据目录启动完整应用，不触碰运行中的 3100 服务与本地数据文件。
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

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'cps-acceptance-fpw-')); }
function baseEnv() {
  return {
    NODE_ENV: 'test', DB_DRIVER: 'file', DATA_DIR: tmpDir(), HOST: '127.0.0.1', PORT: '0',
    APP_SECRET: 'test-app-secret-0123456789abcdef', SEED_ADMIN_USERNAME: 'admin', SEED_ADMIN_PASSWORD: '123456',
    REQUIRE_SIGNED_WRITES: 'true', COOKIE_SECURE: 'false',
    RATE_LIMIT_GLOBAL: '200000', RATE_LIMIT_LOGIN: '2000', RATE_LIMIT_USER_WRITE: '50000', RATE_LIMIT_ADMIN_WRITE: '50000',
    RATE_LIMIT_ORDER_PLACE: '5000', RATE_LIMIT_EXCHANGE: '5000', RATE_LIMIT_WITHDRAW: '5000', RATE_LIMIT_REFUND: '5000'
  };
}

function makeClient(base) {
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
    return { status: res.status, data, text, headers: res.headers };
  }
  return req;
}

test('后端验收：金豆 / 推客 / 提现 / 后台（BEAN、PROMO、WITHDRAW、ADMIN）', async (t) => {
  const app = await createApp(baseEnv());
  // 与主流程测试保持一致：p1 由合规的美团渠道承载（净佣金参数与原测试商品相同：netC=720）
  await app.ctx.store.update('products', 'p1', {
    platform: '美团', channelKey: 'meituan', channelType: 'direct',
    compares: [{ platform: '美团', priceCents: 5900, note: '券后价' }]
  });
  const addr = await app.listen(0, '127.0.0.1');
  const req = makeClient(addr.url);
  t.after(async () => { await app.close(); });

  async function loginAdmin(username, password) {
    const r = await req('POST', '/api/admin/auth/login', { body: { username, password }, sign: false });
    assert.equal(r.status, 200, r.text);
    return { token: r.data.token, csrf: r.data.csrfToken, user: r.data.user };
  }
  async function adminCall(admin, method, urlPath, body, query) {
    const qs = query ? `?${new URLSearchParams(query).toString()}` : '';
    return req(method, urlPath + qs, { token: admin.token, csrf: admin.csrf, body, sign: method !== 'GET' });
  }
  async function loginUser(code, nickname) {
    const r = await req('POST', '/api/auth/wx-login', { body: { code, agreed: true, nickname }, sign: false });
    assert.equal(r.status, 200, r.text);
    return { token: r.data.token, csrf: r.data.csrfToken, user: r.data.user };
  }
  async function userCall(user, method, urlPath, body, query) {
    const qs = query ? `?${new URLSearchParams(query).toString()}` : '';
    return req(method, urlPath + qs, { token: user.token, csrf: user.csrf, body, sign: method !== 'GET' });
  }
  async function grantFor(reviewer, action, target) {
    const r = await adminCall(reviewer, 'POST', '/api/admin/review-grants', { action, target });
    assert.equal(r.status, 200, r.text);
    return r.data.grantId;
  }

  const superAdmin = await loginAdmin('admin', '123456');
  const financeAdmin = await loginAdmin('finance', '123456');
  const serviceAdmin = await loginAdmin('service', '123456');
  let r = await adminCall(superAdmin, 'POST', '/api/admin/admin-users', { username: 'opsacc', password: 'Ops123456', role: 'ops', name: '运营验收' });
  assert.equal(r.status, 200, r.text);
  const opsAdmin = await loginAdmin('opsacc', 'Ops123456');

  let idSeq = 0;
  async function registerUser(code, nickname, { phone, realname, open } = {}) {
    const u = await loginUser(code, nickname);
    if (phone) {
      const r0 = await userCall(u, 'POST', '/api/auth/phone', { phone, agreed: true });
      assert.equal(r0.status, 200, r0.text);
    }
    if (realname) {
      idSeq += 1;
      const r1 = await userCall(u, 'POST', '/api/user/realname', { name: realname, idNumber: '110101199001' + String(100000 + idSeq).padStart(6, '0'), realNameAgreed: true, taxAgreed: true });
      assert.equal(r1.status, 200, r1.text);
    }
    if (open) {
      const r2 = await userCall(u, 'POST', '/api/promoter/open', { agreed: true, version: '1.8' });
      assert.equal(r2.status, 200, r2.text);
    }
    return u;
  }
  async function clickAndOrder(buyer, productId, requestId, promoterId) {
    let rr = await userCall(buyer, 'POST', '/api/click', { productId, ...(promoterId ? { promoterId } : {}) });
    assert.equal(rr.status, 200, rr.text);
    rr = await userCall(buyer, 'POST', '/api/orders', { productId, clickToken: rr.data.clickToken, requestId });
    assert.equal(rr.status, 200, rr.text);
    return rr.data;
  }
  async function confirmAndSettle(buyer, orderId, settleRef) {
    let rr = await userCall(buyer, 'POST', `/api/orders/${orderId}/confirm`, {});
    assert.equal(rr.status, 200, rr.text);
    assert.equal(rr.data.order.status, 'pending_review');
    rr = await adminCall(superAdmin, 'POST', `/api/admin/orders/${orderId}/channel-receipt`, { settleRef, reason: '渠道到账核对' });
    assert.equal(rr.status, 200, rr.text);
    rr = await adminCall(superAdmin, 'POST', `/api/admin/orders/${orderId}/settle`, { reason: '售后期结束结算' });
    assert.equal(rr.status, 200, rr.text);
    assert.equal(rr.data.ok, true);
    return rr.data;
  }
  async function adjustBeans(admin, userId, direction, beans, approvalNo, reason, grantBy) {
    const g = await grantFor(grantBy || financeAdmin, 'beans_adjust', userId);
    return adminCall(admin, 'POST', '/api/admin/beans/adjust', { userId, direction, beans, reason, approvalNo, reviewGrantId: g });
  }
  async function setWithdrawRules(patch) {
    const g = await grantFor(financeAdmin, 'withdraw_rules_update', 'withdraw_rules');
    return adminCall(superAdmin, 'PUT', '/api/admin/withdraw-rules', { ...patch, reviewGrantId: g });
  }
  async function setRisk(userId, action, reason) {
    return adminCall(superAdmin, 'POST', `/api/admin/users/${userId}/risk`, { action, reason });
  }

  /* ======================================================================
   * ADMIN / 提现规则：默认值（最低 10 元 / 单笔 20000 元 / 大额 5000 元）
   * ==================================================================== */
  await t.test('WITHDRAW-01/12 提现规则默认值与设计文档一致', async () => {
    const u = await registerUser('acc-rule-u', '规则查看用户', { phone: '13900000001' });
    let rr = await userCall(u, 'GET', '/api/withdraw/rules');
    assert.equal(rr.status, 200, rr.text);
    assert.equal(rr.data.minAmountYuan, 10);
    assert.equal(rr.data.maxAmountYuan, 20000);
    assert.equal(rr.data.dailyMaxAmountYuan, 20000);
    assert.equal(rr.data.dailyMaxCount, 3);
    assert.equal(rr.data.dailyAutoApproveThresholdYuan, 5000);
    assert.equal(rr.data.largeAmountReviewThresholdYuan, 5000);
    assert.equal(rr.data.payoutMethod, 'wechat');
    rr = await adminCall(superAdmin, 'GET', '/api/admin/withdraw-rules');
    assert.equal(rr.status, 200, rr.text);
    assert.equal(rr.data.minAmountCents, 1000);
    assert.equal(rr.data.maxAmountCents, 2000000);
    assert.equal(rr.data.dailyMaxAmountCents, 2000000);
    assert.equal(rr.data.dailyAutoApproveThresholdCents, 500000);
  });

  /* ======================================================================
   * BEAN：金豆账户 / 兑换 / 风控 / 调账 / 流水 / 退款冲正与欠款抵扣
   * ==================================================================== */
  const E = await registerUser('acc-e', '普通买家戊', { phone: '13900000002', realname: '实名戊' });
  await t.test('BEAN-01/02/04/05/13/14/15/16 金豆入账、兑换幂等与流水一致', async () => {
    // 未开通推客 E 自购 p1 → 确认收货前待结算、结算后可用 252 豆
    const placed = await clickAndOrder(E, 'p1', 'acc-e-order-0001');
    let rr = await userCall(E, 'POST', `/api/orders/${placed.orderId}/confirm`, {});
    assert.equal(rr.status, 200, rr.text);
    let acc = await userCall(E, 'GET', '/api/beans/account');
    assert.equal(acc.data.pendingBeans, 252, '待结算金豆应计入 pendingBeans，不计入可用');
    assert.equal(acc.data.availableBeans, 0);
    // 订单页（未确认收货）展示预计自购返现 252 金豆
    rr = await userCall(E, 'GET', `/api/orders/${placed.orderId}`);
    assert.equal(rr.status, 200, rr.text);
    assert.equal(rr.data.rewardBeans, 252);
    assert.equal(rr.data.rewardStatus, '待结算');
    // 渠道到账 → 结算入账
    rr = await adminCall(superAdmin, 'POST', `/api/admin/orders/${placed.orderId}/channel-receipt`, { settleRef: 'ACC-E-1', reason: '渠道到账' });
    assert.equal(rr.status, 200, rr.text);
    rr = await adminCall(superAdmin, 'POST', `/api/admin/orders/${placed.orderId}/settle`, { reason: '结算' });
    assert.equal(rr.status, 200, rr.text);
    acc = await userCall(E, 'GET', '/api/beans/account');
    assert.equal(acc.data.availableBeans, 252);
    assert.equal(acc.data.pendingBeans, 0);
    assert.equal(acc.data.totalEarnedBeans, 252);
    assert.equal(acc.data.negativeBeans, 0);
    // 重复结算回调幂等，不重复入账
    rr = await adminCall(superAdmin, 'POST', `/api/admin/orders/${placed.orderId}/settle`, { reason: '重复回调' });
    assert.equal(rr.status, 200, rr.text);
    assert.equal(rr.data.idempotent, true);
    assert.equal((await userCall(E, 'GET', '/api/beans/account')).data.availableBeans, 252);
    // 订单页展示已入账返现，不含内部字段
    rr = await userCall(E, 'GET', `/api/orders/${placed.orderId}`);
    assert.equal(rr.data.rewardBeans, 252);
    assert.equal(rr.data.rewardStatus, '已入账');
    for (const term of ['netC', 'channelKey', 'commissionSnapshot', 'rSelf']) assert.ok(!rr.text.includes(term));

    // 非法兑换拦截
    for (const [body, why] of [
      [{ beans: 99, requestId: 'acc-ex-bad1' }, '低于最低 100'],
      [{ beans: 100.5, requestId: 'acc-ex-bad2' }, '非整数'],
      [{ beans: 99999, requestId: 'acc-ex-bad3' }, '超过可用']
    ]) {
      rr = await userCall(E, 'POST', '/api/beans/exchange', body);
      assert.equal(rr.status, 400, `${why}: ${rr.text}`);
    }
    // 100 金豆 = ¥1，重复同一 requestId 幂等
    rr = await userCall(E, 'POST', '/api/beans/exchange', { beans: 100, requestId: 'acc-ex-0001' });
    assert.equal(rr.status, 200, rr.text);
    assert.equal(rr.data.beans, 100);
    assert.equal(rr.data.amountYuan, 1);
    const exId = rr.data.exchangeId;
    const same = await userCall(E, 'POST', '/api/beans/exchange', { beans: 100, requestId: 'acc-ex-0001' });
    assert.equal(same.status, 200, same.text);
    assert.equal(same.data.exchangeId, exId);
    acc = await userCall(E, 'GET', '/api/beans/account');
    assert.equal(acc.data.availableBeans, 152);
    assert.equal(acc.data.totalExchangedBeans, 100);
    const cash = await userCall(E, 'GET', '/api/cash/account');
    assert.equal(cash.data.availableYuan, 1);
    assert.equal(cash.data.totalExchangedYuan, 1);
    // 兑换记录 / 金豆流水 / 现金流水三者金额一致
    const exRecords = (await app.ctx.store.findBy('exchange_records', 'userId', E.user.id)).filter(x => x.requestId === 'acc-ex-0001');
    assert.equal(exRecords.length, 1);
    assert.equal(exRecords[0].beans, 100);
    assert.equal(exRecords[0].amountCents, 100);
    const cashFlows = await app.ctx.store.findBy('cash_flows', 'userId', E.user.id);
    const exCash = cashFlows.filter(f => f.type === 'exchange');
    assert.equal(exCash.length, 1);
    assert.equal(exCash[0].deltaCents, 100);
    // 账户汇总 = 全部金豆流水之和
    const beanFlows = await app.ctx.store.findBy('gold_bean_flows', 'userId', E.user.id);
    const flowSum = beanFlows.reduce((s, f) => s + (f.deltaBeans || 0), 0);
    assert.equal(flowSum, acc.data.availableBeans);
    assert.equal(beanFlows.filter(f => f.type === 'order_income').reduce((s, f) => s + f.deltaBeans, 0), 252);
    assert.equal(beanFlows.filter(f => f.type === 'exchange').reduce((s, f) => s + f.deltaBeans, 0), -100);
    // 用户端金豆明细字段白名单（不泄露幂等键/操作人/渠道内部字段）
    rr = await userCall(E, 'GET', '/api/beans/flows');
    assert.equal(rr.status, 200, rr.text);
    assert.ok(rr.data.items.length >= 2);
    for (const item of rr.data.items) {
      assert.ok(item.id && item.deltaBeans !== undefined && item.balanceAfter !== undefined && item.status && item.createdAt);
      assert.equal(item.idempotencyKey, undefined);
      assert.equal(item.operatorId, undefined);
    }
    // 冻结账号兑换拦截（BEAN-13）
    rr = await setRisk(E.user.id, 'freeze', '风控冻结测试');
    assert.equal(rr.status, 200, rr.text);
    rr = await userCall(E, 'POST', '/api/beans/exchange', { beans: 100, requestId: 'acc-ex-frozen' });
    assert.ok([401, 403].includes(rr.status), rr.text);
    rr = await setRisk(E.user.id, 'unfreeze', '解除冻结');
    assert.equal(rr.status, 200, rr.text);
    // 封禁账号兑换拦截
    rr = await setRisk(E.user.id, 'ban', '封禁测试');
    assert.equal(rr.status, 200, rr.text);
    rr = await userCall(E, 'POST', '/api/beans/exchange', { beans: 100, requestId: 'acc-ex-banned' });
    assert.ok([401, 403].includes(rr.status), rr.text);
    rr = await setRisk(E.user.id, 'unban', '解封');
    assert.equal(rr.status, 200, rr.text);
  });

  await t.test('BEAN-11 后台调账：原因/审批单/双人复核/操作人/流水/审计', async () => {
    const target = await registerUser('acc-adjust', '调账用户', { phone: '13900000003' });
    // 缺原因 / 缺审批单 / 缺双人复核
    let rr = await adjustBeans(superAdmin, target.user.id, 'credit', 300, 'AP-ACC-001', '');
    assert.equal(rr.status, 400, rr.text);
    const g = await grantFor(financeAdmin, 'beans_adjust', target.user.id);
    rr = await adminCall(superAdmin, 'POST', '/api/admin/beans/adjust', { userId: target.user.id, direction: 'credit', beans: 300, reason: '缺审批单', reviewGrantId: g });
    assert.equal(rr.status, 400, rr.text);
    rr = await adminCall(superAdmin, 'POST', '/api/admin/beans/adjust', { userId: target.user.id, direction: 'credit', beans: 300, reason: '缺复核', approvalNo: 'AP-ACC-000' });
    assert.equal(rr.status, 400, rr.text);
    // 正常正向补豆 300
    rr = await adjustBeans(superAdmin, target.user.id, 'credit', 300, 'AP-ACC-001', '客诉补偿补豆');
    assert.equal(rr.status, 200, rr.text);
    assert.equal(rr.data.balanceAfter, 300);
    // 同一审批单幂等（仍需一次性复核授权，但不会重复加豆）
    const gDup = await grantFor(financeAdmin, 'beans_adjust', target.user.id);
    const dup = await adminCall(superAdmin, 'POST', '/api/admin/beans/adjust', { userId: target.user.id, direction: 'credit', beans: 300, reason: '客诉补偿补豆', approvalNo: 'AP-ACC-001', reviewGrantId: gDup });
    assert.equal(dup.status, 200, dup.text);
    assert.equal((await userCall(target, 'GET', '/api/beans/account')).data.availableBeans, 300);
    // 负向扣豆 120（允许扣成负数也记录）
    rr = await adjustBeans(superAdmin, target.user.id, 'debit', 120, 'AP-ACC-002', '误发扣回');
    assert.equal(rr.status, 200, rr.text);
    assert.equal((await userCall(target, 'GET', '/api/beans/account')).data.availableBeans, 180);
    // 流水记录原因/操作人/方向，汇总=流水之和
    const flows = await app.ctx.store.findBy('gold_bean_flows', 'userId', target.user.id);
    assert.equal(flows.filter(f => f.type === 'adjust').length, 2);
    assert.ok(flows.every(f => f.type !== 'adjust' || (f.operatorId && f.note)));
    const sum = flows.reduce((s, f) => s + f.deltaBeans, 0);
    assert.equal(sum, 180);
    // 审计日志可追溯（含操作人与原因）
    rr = await adminCall(superAdmin, 'GET', '/api/admin/audit-logs', null, { action: 'beans_adjust' });
    assert.equal(rr.status, 200, rr.text);
    const adjs = rr.data.items.filter(a => a.target === target.user.id);
    assert.equal(adjs.length, 2);
    assert.ok(adjs.every(a => a.actorId && a.detail && a.detail.reason));
    // 后台金豆账户查询与用户端一致
    rr = await adminCall(superAdmin, 'GET', '/api/admin/bean-accounts', null, { userId: target.user.id });
    assert.equal(rr.status, 200, rr.text);
    const adminAcc = rr.data.items.find(a => a.userId === target.user.id);
    assert.ok(adminAcc, '后台金豆账户列表应包含目标用户');
    assert.equal(adminAcc.availableBeans, 180);
  });

  const G = await registerUser('acc-g', '退款庚', { phone: '13900000004', realname: '实名庚' });
  await t.test('BEAN-09/10 + ORDER-07 退款冲正：现金扣回形成欠款，后续入账自动抵扣，对账平衡', async () => {
    const o1 = await clickAndOrder(G, 'p1', 'acc-g-order-0001');
    await confirmAndSettle(G, o1.orderId, 'ACC-G-1');
    const o2 = await clickAndOrder(G, 'p1', 'acc-g-order-0002');
    await confirmAndSettle(G, o2.orderId, 'ACC-G-2');
    assert.equal((await userCall(G, 'GET', '/api/beans/account')).data.availableBeans, 504);
    // 后台扣回 500 豆（模拟已消耗）：余 4 豆、现金 ¥0
    let rr = await adjustBeans(superAdmin, G.user.id, 'debit', 500, 'AP-G-DEBIT-1', '模拟已消耗扣减');
    assert.equal(rr.status, 200, rr.text);
    assert.equal((await userCall(G, 'GET', '/api/beans/account')).data.availableBeans, 4);
    // 第一单退款冲正 252 豆：可用 4 豆不足，先扣 4 豆，再从现金扣回 248 分 → 现金 -¥2.48（欠款）
    rr = await userCall(G, 'POST', `/api/orders/${o1.orderId}/refund`, { reason: '退货款测试' });
    assert.equal(rr.status, 200, rr.text);
    assert.equal(rr.data.order.status, 'reversed');
    assert.equal((await userCall(G, 'GET', '/api/beans/account')).data.availableBeans, 0);
    let cash = await userCall(G, 'GET', '/api/cash/account');
    assert.equal(cash.data.availableYuan, -2.48);
    assert.equal(cash.data.negativeYuan, 2.48);
    // 冲正流水独立生成，不修改原发放记录
    const pflows = await app.ctx.store.list('profit_flows', f => f.orderId === o1.orderId);
    assert.equal(pflows.filter(f => f.type === 'buyer_self').length, 1);
    assert.equal(pflows.filter(f => f.type === 'reversal')[0].beans, -252);
    // 重复退款幂等
    const again = await userCall(G, 'POST', `/api/orders/${o1.orderId}/refund`, {});
    assert.equal(again.status, 200, again.text);
    assert.equal(again.data.idempotent, true);
    assert.equal((await userCall(G, 'GET', '/api/cash/account')).data.availableYuan, -2.48);
    // 后续新订单入账 252 豆：先自动抵扣现金欠款 248 分，剩余 4 豆入账
    const o3 = await clickAndOrder(G, 'p1', 'acc-g-order-0003');
    await confirmAndSettle(G, o3.orderId, 'ACC-G-3');
    const acc = await userCall(G, 'GET', '/api/beans/account');
    assert.equal(acc.data.availableBeans, 4);
    cash = await userCall(G, 'GET', '/api/cash/account');
    assert.equal(cash.data.availableYuan, 0);
    const flows = await userCall(G, 'GET', '/api/beans/flows');
    const latestIncome = flows.data.items.find(i => i.type === 'order_income');
    assert.equal(latestIncome.deltaBeans, 4);
    assert.ok(String(latestIncome.note).includes('抵扣历史欠款'));
    // 金豆账户汇总仍等于流水之和
    const allFlows = await app.ctx.store.findBy('gold_bean_flows', 'userId', G.user.id);
    assert.equal(allFlows.reduce((s, f) => s + f.deltaBeans, 0), 4);
  });

  /* ======================================================================
   * PROMO：绑定 / 防篡改 / 脱敏 / 分佣场景 / 封禁 / 明细
   * ==================================================================== */
  const A = await registerUser('acc-a', '推客甲', { phone: '13900000011', realname: '实名甲', open: true });
  const B = await registerUser('acc-b', '好友乙', { phone: '13900000012', realname: '实名乙' });
  const C = await registerUser('acc-c', '买家丙', { phone: '13900000013', realname: '实名丙' });
  const D = await registerUser('acc-d', '未开通丁', { phone: '13900000014' });
  let aInviteCode;
  await t.test('PROMO-05/06/11/12/13 绑定写入字段、不可改绑、防自绑/循环/篡改、邀请列表脱敏', async () => {
    let rr = await userCall(A, 'GET', '/api/invites');
    assert.equal(rr.status, 200, rr.text);
    aInviteCode = rr.data.inviteCode;
    assert.ok(aInviteCode);
    rr = await userCall(C, 'GET', '/api/invites');
    const cInviteCode = rr.data.inviteCode;
    // 篡改/不存在的邀请码
    rr = await userCall(B, 'POST', '/api/invites/bind', { inviteCode: 'NO_SUCH_CODE_XXXX' });
    assert.equal(rr.status, 404, rr.text);
    rr = await userCall(B, 'POST', '/api/invites/bind', { inviteCode: '' });
    assert.equal(rr.status, 400, rr.text);
    // 自绑拦截
    rr = await userCall(C, 'POST', '/api/invites/bind', { inviteCode: cInviteCode });
    assert.equal(rr.status, 400, rr.text);
    // B 通过 A 的分享绑定 A：写入 inviterId / inviteCode / boundAt / bindSource
    rr = await userCall(B, 'POST', '/api/invites/bind', { inviteCode: aInviteCode, bindSource: 'share_card' });
    assert.equal(rr.status, 200, rr.text);
    assert.equal(rr.data.inviterId, A.user.id);
    const bDoc = await app.ctx.store.get('users', B.user.id);
    assert.equal(bDoc.inviterId, A.user.id);
    assert.equal(bDoc.inviterInviteCode, aInviteCode);
    assert.equal(bDoc.bindSource, 'share_card');
    assert.ok(bDoc.boundAt > 0);
    assert.equal(bDoc.inviteCode, B.user.inviteCode, '被邀请人自己的推广码不被覆盖');
    const bRel = (await app.ctx.store.findBy('user_relations', 'inviteeId', B.user.id)).find(x => x.status === 'active');
    assert.equal(bRel.inviterId, A.user.id);
    assert.equal(bRel.inviteCode, aInviteCode);
    assert.equal(bRel.bindSource, 'share_card');
    assert.ok(bRel.boundAt > 0);
    // 首次绑定后不可改绑（抢绑拦截）
    rr = await userCall(B, 'POST', '/api/invites/bind', { inviteCode: cInviteCode, bindSource: 'link' });
    assert.equal(rr.status, 409, rr.text);
    assert.equal((await app.ctx.store.get('users', B.user.id)).inviterId, A.user.id);
    // PROMO-07 永久绑定：锁定期（30 天）过后仍不可改绑，关系不被置为 expired
    await app.ctx.store.update('user_relations', bRel.id, { lockedUntil: Date.now() - 1000 });
    rr = await userCall(B, 'POST', '/api/invites/bind', { inviteCode: cInviteCode, bindSource: 'link' });
    assert.equal(rr.status, 409, rr.text);
    const bRelAfter = await app.ctx.store.get('user_relations', bRel.id);
    assert.equal(bRelAfter.status, 'active');
    assert.equal(bRelAfter.inviterId, A.user.id);
    assert.equal((await app.ctx.store.get('users', B.user.id)).inviterId, A.user.id);
    const bRels = await app.ctx.store.findBy('user_relations', 'inviteeId', B.user.id);
    assert.equal(bRels.length, 1, '一人一条绑定关系，不得生成第二条');
    // 历史 expired 关系同样不可改绑（一人一条，即使档案 inviterId 被清空）
    const K = await registerUser('acc-k', '历史绑定客', { phone: '13900000017' });
    rr = await userCall(K, 'POST', '/api/invites/bind', { inviteCode: aInviteCode, bindSource: 'link' });
    assert.equal(rr.status, 200, rr.text);
    const kRel = (await app.ctx.store.findBy('user_relations', 'inviteeId', K.user.id))[0];
    await app.ctx.store.update('user_relations', kRel.id, { status: 'expired', expiredAt: Date.now() - 1000 });
    await app.ctx.store.update('users', K.user.id, { inviterId: null });
    rr = await userCall(K, 'POST', '/api/invites/bind', { inviteCode: cInviteCode, bindSource: 'link' });
    assert.equal(rr.status, 409, rr.text);
    assert.equal((await app.ctx.store.findBy('user_relations', 'inviteeId', K.user.id)).length, 1);
    // 循环绑定拦截：A 尝试绑定自己的下级 B
    const bInviteCode = (await app.ctx.store.get('users', B.user.id)).inviteCode;
    rr = await userCall(A, 'POST', '/api/invites/bind', { inviteCode: bInviteCode });
    assert.equal(rr.status, 400, rr.text);
    // 邀请列表脱敏：只显示脱敏昵称，不泄露完整昵称/手机号
    rr = await userCall(A, 'GET', '/api/invites');
    assert.equal(rr.status, 200, rr.text);
    // K 的历史关系已置 expired 不再计入有效直邀，仅展示有效邀请人 B（脱敏）
    assert.equal(rr.data.directInvitees, 1);
    assert.equal(rr.data.items.length, 1);
    for (const item of rr.data.items) {
      assert.ok(item.nickname.includes('*'));
      assert.equal(item.phone, undefined);
    }
    assert.ok(!rr.text.includes('好友乙') && !rr.text.includes('历史绑定客'));
    assert.ok(String(rr.data.note).includes('首次绑定后不可改绑'));
    // 后台可查询绑定关系（含来源/时间/邀请码）
    rr = await adminCall(superAdmin, 'GET', '/api/admin/invites');
    assert.equal(rr.status, 200, rr.text);
    const adminRel = rr.data.find(x => x.inviteeId === B.user.id);
    assert.equal(adminRel.inviterId, A.user.id);
    assert.equal(adminRel.bindSource, 'share_card');
    assert.equal(adminRel.inviteCode, aInviteCode);
  });

  let bOrderId;
  await t.test('PROMO-19/20/21/22/24/25 A/B/C 分佣、封禁/未开通不发分享佣金、单层、退款冲正与明细', async () => {
    // B 绑定 A，下单（未通过其他推客链接，自然进入）：B 自购 252 + A 直邀分享佣金 144
    const placed = await clickAndOrder(B, 'p1', 'acc-b-order-0001');
    bOrderId = placed.orderId;
    // 已付款但未确认收货/未结算，也应视为已完成首单（上级邀请列表不再显示“待首单”）
    let invAfterOrder = await userCall(A, 'GET', '/api/invites');
    assert.equal(invAfterOrder.status, 200, invAfterOrder.text);
    assert.equal(invAfterOrder.data.items.find(i => i.inviteeId === B.user.id).valid, true, '下单后应显示已完成首单');
    assert.equal(invAfterOrder.data.validInvitees, 1);
    let ovAfterOrder = await userCall(A, 'GET', '/api/promoter/overview');
    assert.equal(ovAfterOrder.status, 200, ovAfterOrder.text);
    assert.equal(ovAfterOrder.data.validInvitees, 1, '推客概览直邀有效用户应同步包含已下单用户');
    await confirmAndSettle(B, bOrderId, 'ACC-B-1');
    let bAcc = await userCall(B, 'GET', '/api/beans/account');
    assert.equal(bAcc.data.availableBeans, 252);
    let aAcc = await userCall(A, 'GET', '/api/beans/account');
    assert.equal(aAcc.data.availableBeans, 144, 'A 获得直邀分享佣金 Lv1 20% = 144 豆');
    const o1 = await app.ctx.store.get('orders', bOrderId);
    assert.equal(o1.commissionSnapshot.buyerSelfCents, 252);
    assert.equal(o1.commissionSnapshot.sharerCommissionCents, 144);
    assert.equal(o1.sharerId, A.user.id);
    // 收益明细字段：订单号、脱敏买家、订单金额、佣金、状态、时间
    let rr = await userCall(A, 'GET', '/api/promoter/orders');
    assert.equal(rr.status, 200, rr.text);
    const shareItem = rr.data.find(x => x.orderNo === o1.orderNo);
    assert.ok(shareItem);
    assert.equal(shareItem.shareBeans, 144);
    assert.equal(shareItem.shareYuan, 1.44);
    assert.equal(shareItem.payAmount, 59);
    assert.ok(shareItem.buyerNicknameMask.includes('*'));
    assert.ok(shareItem.createdAt > 0);
    assert.ok(shareItem.statusLabel);
    assert.ok(!rr.text.includes('好友乙'));

    // C 未绑定 A，自购结算：仅 C 得 252 自购返现，A 不得 C 的分享佣金（单层、非多级）
    const aBefore = aAcc.data.availableBeans;
    const oC = await clickAndOrder(C, 'p1', 'acc-c-order-0001');
    await confirmAndSettle(C, oC.orderId, 'ACC-C-1');
    const cAcc = await userCall(C, 'GET', '/api/beans/account');
    assert.equal(cAcc.data.availableBeans, 252);
    aAcc = await userCall(A, 'GET', '/api/beans/account');
    assert.equal(aAcc.data.availableBeans, aBefore, 'A 不得 C 的分享佣金');

    // 未开通推客 D：他人绑定 D 的邀请码可记录关系，但 D 未开通期间不计佣
    const dInviteCode = (await app.ctx.store.get('users', D.user.id)).inviteCode;
    const F = await registerUser('acc-f', '绑定己', { phone: '13900000015' });
    rr = await userCall(F, 'POST', '/api/invites/bind', { inviteCode: dInviteCode, bindSource: 'qrcode' });
    assert.equal(rr.status, 200, rr.text);
    const oF = await clickAndOrder(F, 'p1', 'acc-f-order-0001');
    await confirmAndSettle(F, oF.orderId, 'ACC-F-1');
    assert.equal((await userCall(F, 'GET', '/api/beans/account')).data.availableBeans, 252);
    assert.equal((await userCall(D, 'GET', '/api/beans/account')).data.availableBeans, 0, '未开通推客不获分享佣金');
    const dShare = await app.ctx.store.findBy('profit_flows', 'orderId', oF.orderId);
    assert.equal(dShare.filter(f => f.type === 'share').length, 0);

    // 已开通推客 A 被封禁：被邀请人新订单不再给 A 分享佣金
    rr = await setRisk(A.user.id, 'ban', '推广违规封禁');
    assert.equal(rr.status, 200, rr.text);
    const H = await registerUser('acc-h', '新客辛', { phone: '13900000016' });
    rr = await userCall(H, 'POST', '/api/invites/bind', { inviteCode: aInviteCode, bindSource: 'link' });
    assert.equal(rr.status, 200, rr.text);
    const oH = await clickAndOrder(H, 'p1', 'acc-h-order-0001');
    await confirmAndSettle(H, oH.orderId, 'ACC-H-1');
    assert.equal((await userCall(H, 'GET', '/api/beans/account')).data.availableBeans, 252);
    const aBeanDoc = await app.ctx.store.get('gold_bean_accounts', A.user.id);
    assert.equal(aBeanDoc.availableBeans, aBefore, '封禁推客不发分享佣金');
    const hFlows = await app.ctx.store.findBy('profit_flows', 'orderId', oH.orderId);
    assert.equal(hFlows.filter(f => f.type === 'share' && f.userId === A.user.id).length, 0);
    // 封禁推客不可推广转链（封禁会话被鉴权拦截 401，或业务层 403）
    rr = await userCall(A, 'POST', '/api/promoter/links', { productId: 'p1' });
    assert.ok([401, 403].includes(rr.status), rr.text);
    rr = await setRisk(A.user.id, 'unban', '解除封禁');
    assert.equal(rr.status, 200, rr.text);

    // 退款冲正：B 订单退款后 B 自购 252 与 A 分享 144 均冲正
    rr = await userCall(B, 'POST', `/api/orders/${bOrderId}/refund`, { reason: 'B 退款' });
    assert.equal(rr.status, 200, rr.text);
    bAcc = await userCall(B, 'GET', '/api/beans/account');
    aAcc = await userCall(A, 'GET', '/api/beans/account');
    assert.equal(bAcc.data.availableBeans, 0);
    assert.equal(aAcc.data.availableBeans, aBefore - 144);
    const revs = await app.ctx.store.list('profit_flows', f => f.orderId === bOrderId);
    assert.equal(revs.filter(f => f.type === 'reversal').length, 2);
    assert.deepEqual(revs.filter(f => f.type === 'reversal').map(f => f.beans).sort((x, y) => x - y), [-252, -144]);
    // 收益明细与订单状态/金额一致：冲正后分享佣金为 0、状态已撤销
    rr = await userCall(A, 'GET', '/api/promoter/orders');
    const reversedItem = rr.data.find(x => x.orderNo === o1.orderNo);
    assert.equal(reversedItem.shareBeans, 0);
    assert.equal(reversedItem.shareStatus, '已撤销');
    assert.equal(reversedItem.status, 'reversed');
  });

  /* ======================================================================
   * WITHDRAW：申请 / 冻结 / 单笔处理中 / 撤销 / 驳回 / 失败 / 回填打款 / 大额 / 上限 / 风控 / 对账
   * ==================================================================== */
  const W = await registerUser('acc-w', '提现辛', { phone: '13900000021', realname: '实名辛' });
  let wdPaidId;
  await t.test('WITHDRAW-02/03/04/05/06/07/09/11 提现全链路与撤销', async () => {
    // 放宽每日次数（默认 3 次，本用例需覆盖多次申请场景）；最低/上限/大额阈值保持默认
    let rr = await setWithdrawRules({ dailyMaxCount: 20 });
    assert.equal(rr.status, 200, rr.text);
    // 充值 120000 豆 → 兑换 100000 豆 = ¥1000 现金
    rr = await adjustBeans(superAdmin, W.user.id, 'credit', 120000, 'AP-ACC-W01', '提现测试充值');
    assert.equal(rr.status, 200, rr.text);
    rr = await userCall(W, 'POST', '/api/beans/exchange', { beans: 100000, requestId: 'acc-w-ex-0001' });
    assert.equal(rr.status, 200, rr.text);
    let cash = await userCall(W, 'GET', '/api/cash/account');
    assert.equal(cash.data.availableYuan, 1000);
    // 低于最低 / 超过可用 / 非整数拦截
    rr = await userCall(W, 'POST', '/api/withdraws', { amount: 9, requestId: 'acc-wd-bad1', taxAgreed: true, rulesAgreed: true });
    assert.equal(rr.status, 400, rr.text);
    rr = await userCall(W, 'POST', '/api/withdraws', { amount: 10000, requestId: 'acc-wd-bad2', taxAgreed: true, rulesAgreed: true });
    assert.equal(rr.status, 400, rr.text);
    rr = await userCall(W, 'POST', '/api/withdraws', { amount: 1000.5, requestId: 'acc-wd-bad3', taxAgreed: true, rulesAgreed: true });
    assert.equal(rr.status, 400, rr.text);

    // 申请 ¥120：混合模式未达大额复核阈值 → 自动通过待打款；冻结可用
    rr = await userCall(W, 'POST', '/api/withdraws', { amount: 120, requestId: 'acc-wd-0001', taxAgreed: true, rulesAgreed: true, payoutMethod: 'wechat' });
    assert.equal(rr.status, 200, rr.text);
    assert.equal(rr.data.status, 'approved');
    wdPaidId = rr.data.withdrawId;
    assert.ok(rr.data.withdrawNo || wdPaidId);
    cash = await userCall(W, 'GET', '/api/cash/account');
    assert.equal(cash.data.availableYuan, 880);
    assert.equal(cash.data.frozenYuan, 120);
    // 同一 requestId 幂等，不重复冻结
    const dup = await userCall(W, 'POST', '/api/withdraws', { amount: 120, requestId: 'acc-wd-0001', taxAgreed: true, rulesAgreed: true });
    assert.equal(dup.status, 200, dup.text);
    assert.equal(dup.data.withdrawId, wdPaidId);
    assert.equal((await userCall(W, 'GET', '/api/cash/account')).data.frozenYuan, 120);
    // 同一时间只允许一笔处理中提现：不同 requestId 被拦截（409），不重复扣减
    rr = await userCall(W, 'POST', '/api/withdraws', { amount: 100, requestId: 'acc-wd-0002', taxAgreed: true, rulesAgreed: true });
    assert.equal(rr.status, 409, rr.text);
    assert.equal((await userCall(W, 'GET', '/api/cash/account')).data.frozenYuan, 120);
    // 待打款不可由用户撤销
    rr = await userCall(W, 'POST', `/api/withdraws/${wdPaidId}/cancel`, {});
    assert.equal(rr.status, 409, rr.text);

    // 财务回填打款单号/金额/时间/凭证核销到账（双人复核）
    // 先验证金额不一致被拦截
    let g = await grantFor(financeAdmin, 'withdraw_pay', wdPaidId);
    rr = await adminCall(superAdmin, 'POST', `/api/admin/withdrawals/${wdPaidId}/pay`, { success: true, channelTxnId: 'PAY-TXN-ACC-1', paidAmountCents: 11000, reviewGrantId: g });
    assert.equal(rr.status, 400, rr.text);
    const paidAt = Date.now() - 60000;
    g = await grantFor(financeAdmin, 'withdraw_pay', wdPaidId);
    rr = await adminCall(superAdmin, 'POST', `/api/admin/withdrawals/${wdPaidId}/pay`, {
      success: true, channelTxnId: 'PAY-TXN-ACC-1', paidAmountCents: 12000, paidAt, voucher: 'https://voucher.example/acc-1', reviewGrantId: g
    });
    assert.equal(rr.status, 200, rr.text);
    assert.equal(rr.data.status, 'paid');
    const wdDoc = await app.ctx.store.get('withdraws', wdPaidId);
    assert.equal(wdDoc.status, 'paid');
    assert.equal(wdDoc.payChannelTxnId, 'PAY-TXN-ACC-1');
    assert.equal(wdDoc.paidAmountCents, 12000);
    assert.equal(wdDoc.paidAt, paidAt);
    assert.equal(wdDoc.payVoucher, 'https://voucher.example/acc-1');
    cash = await userCall(W, 'GET', '/api/cash/account');
    assert.equal(cash.data.availableYuan, 880);
    assert.equal(cash.data.frozenYuan, 0);
    assert.equal(cash.data.totalWithdrawnYuan, 120);

    // 切换人工审核：驳回释放、用户撤销释放且不可重复撤销
    rr = await setWithdrawRules({ approvalMode: 'human' });
    assert.equal(rr.status, 200, rr.text);
    rr = await userCall(W, 'POST', '/api/withdraws', { amount: 200, requestId: 'acc-wd-0003', taxAgreed: true, rulesAgreed: true });
    assert.equal(rr.status, 200, rr.text);
    assert.equal(rr.data.status, 'pending');
    const wdRejectId = rr.data.withdrawId;
    cash = await userCall(W, 'GET', '/api/cash/account');
    assert.equal(cash.data.availableYuan, 680);
    assert.equal(cash.data.frozenYuan, 200);
    rr = await adminCall(superAdmin, 'POST', `/api/admin/withdrawals/${wdRejectId}/reject`, { reason: '资料需核对' });
    assert.equal(rr.status, 200, rr.text);
    assert.equal(rr.data.status, 'rejected');
    cash = await userCall(W, 'GET', '/api/cash/account');
    assert.equal(cash.data.availableYuan, 880);
    assert.equal(cash.data.frozenYuan, 0);

    // 待审核提现：用户撤销 → 释放冻结；不可重复撤销；后台不可再驳回
    rr = await userCall(W, 'POST', '/api/withdraws', { amount: 300, requestId: 'acc-wd-0004', taxAgreed: true, rulesAgreed: true });
    assert.equal(rr.status, 200, rr.text);
    const wdCancelId = rr.data.withdrawId;
    assert.equal((await userCall(W, 'GET', '/api/cash/account')).data.availableYuan, 580);
    // 他人越权撤销被拒
    rr = await userCall(C, 'POST', `/api/withdraws/${wdCancelId}/cancel`, {});
    assert.equal(rr.status, 404, rr.text);
    rr = await userCall(W, 'POST', `/api/withdraws/${wdCancelId}/cancel`, { reason: '临时不需要提现' });
    assert.equal(rr.status, 200, rr.text);
    assert.equal(rr.data.status, 'cancelled');
    cash = await userCall(W, 'GET', '/api/cash/account');
    assert.equal(cash.data.availableYuan, 880);
    assert.equal(cash.data.frozenYuan, 0);
    // 重复撤销被拒绝且不再释放
    rr = await userCall(W, 'POST', `/api/withdraws/${wdCancelId}/cancel`, {});
    assert.equal(rr.status, 409, rr.text);
    assert.equal((await userCall(W, 'GET', '/api/cash/account')).data.availableYuan, 880);
    rr = await adminCall(superAdmin, 'POST', `/api/admin/withdrawals/${wdCancelId}/reject`, { reason: '已撤销不可驳回' });
    assert.equal(rr.status, 409, rr.text);
    // 撤销流水与审计、通知
    const cashFlows = await app.ctx.store.findBy('cash_flows', 'userId', W.user.id);
    assert.ok(cashFlows.some(f => f.type === 'withdraw_return' && f.refId === wdCancelId));
    const ntf = (await app.ctx.store.findBy('notifications', 'userId', W.user.id)).filter(n => n.type === 'withdraw_cancelled');
    assert.equal(ntf.length, 1);

    // 打款失败可重新申请（解冻退回余额）
    rr = await userCall(W, 'POST', '/api/withdraws', { amount: 150, requestId: 'acc-wd-0005', taxAgreed: true, rulesAgreed: true });
    assert.equal(rr.status, 200, rr.text);
    const wdFailId = rr.data.withdrawId;
    rr = await adminCall(superAdmin, 'POST', `/api/admin/withdrawals/${wdFailId}/approve`, { reason: '审核通过' });
    assert.equal(rr.status, 200, rr.text);
    g = await grantFor(financeAdmin, 'withdraw_pay', wdFailId);
    rr = await adminCall(superAdmin, 'POST', `/api/admin/withdrawals/${wdFailId}/pay`, { success: false, reason: '通道超时', reviewGrantId: g });
    assert.equal(rr.status, 200, rr.text);
    assert.equal(rr.data.status, 'failed');
    cash = await userCall(W, 'GET', '/api/cash/account');
    assert.equal(cash.data.availableYuan, 880);
    assert.equal(cash.data.frozenYuan, 0);
    // 失败后重新申请成功
    rr = await userCall(W, 'POST', '/api/withdraws', { amount: 150, requestId: 'acc-wd-0006', taxAgreed: true, rulesAgreed: true });
    assert.equal(rr.status, 200, rr.text);
    assert.equal(rr.data.status, 'pending');
    const wdRetryId = rr.data.withdrawId;
    rr = await userCall(W, 'POST', `/api/withdraws/${wdRetryId}/cancel`, {});
    assert.equal(rr.status, 200, rr.text);

    // 恢复混合模式：大额（累计达到 ¥5000 复核阈值）转人工审核
    rr = await setWithdrawRules({ approvalMode: 'hybrid' });
    assert.equal(rr.status, 200, rr.text);
    rr = await adjustBeans(superAdmin, W.user.id, 'credit', 500000, 'AP-ACC-W02', '大额提现测试充值');
    assert.equal(rr.status, 200, rr.text);
    rr = await userCall(W, 'POST', '/api/beans/exchange', { beans: 500000, requestId: 'acc-w-ex-0002' });
    assert.equal(rr.status, 200, rr.text);
    cash = await userCall(W, 'GET', '/api/cash/account');
    assert.equal(cash.data.availableYuan, 5880);
    rr = await userCall(W, 'POST', '/api/withdraws', { amount: 5000, requestId: 'acc-wd-0007', taxAgreed: true, rulesAgreed: true });
    assert.equal(rr.status, 200, rr.text);
    assert.equal(rr.data.status, 'pending', '达到大额复核阈值需人工审核');
    const wdBigId = rr.data.withdrawId;
    rr = await adminCall(superAdmin, 'POST', `/api/admin/withdrawals/${wdBigId}/reject`, { reason: '大额测试驳回' });
    assert.equal(rr.status, 200, rr.text);

    // 单日累计上限（后台阈值）：当日已付 ¥120，累计上限调为 ¥1000 后 ¥900 被拦截，¥880 通过
    rr = await setWithdrawRules({ dailyMaxAmountCents: 100000 });
    assert.equal(rr.status, 200, rr.text);
    rr = await userCall(W, 'POST', '/api/withdraws', { amount: 900, requestId: 'acc-wd-0008', taxAgreed: true, rulesAgreed: true });
    assert.equal(rr.status, 400, rr.text);
    rr = await userCall(W, 'POST', '/api/withdraws', { amount: 880, requestId: 'acc-wd-0009', taxAgreed: true, rulesAgreed: true });
    assert.equal(rr.status, 200, rr.text);
    const wdDayId = rr.data.withdrawId;
    g = await grantFor(financeAdmin, 'withdraw_pay', wdDayId);
    rr = await adminCall(superAdmin, 'POST', `/api/admin/withdrawals/${wdDayId}/pay`, { success: true, channelTxnId: 'PAY-TXN-ACC-2', reviewGrantId: g });
    assert.equal(rr.status, 200, rr.text);
    // 超出单笔上限（> ¥20000）拦截（需先有足够可用余额，这里直接用首页规则校验金额上限先于余额）
    rr = await userCall(W, 'POST', '/api/withdraws', { amount: 20000.01, requestId: 'acc-wd-0010', taxAgreed: true, rulesAgreed: true });
    assert.equal(rr.status, 400, rr.text);
    assert.ok(String(rr.data.message).includes('单次最高'));
    rr = await setWithdrawRules({ dailyMaxAmountCents: 2000000 });
    assert.equal(rr.status, 200, rr.text);

    // 冻结 / 封禁账号提现拦截
    rr = await setRisk(W.user.id, 'freeze', '提现风控冻结');
    assert.equal(rr.status, 200, rr.text);
    rr = await userCall(W, 'POST', '/api/withdraws', { amount: 100, requestId: 'acc-wd-0011', taxAgreed: true, rulesAgreed: true });
    assert.equal(rr.status, 403, rr.text);
    rr = await setRisk(W.user.id, 'unfreeze', '解冻');
    assert.equal(rr.status, 200, rr.text);
    rr = await setRisk(W.user.id, 'ban', '提现封禁');
    assert.equal(rr.status, 200, rr.text);
    rr = await userCall(W, 'POST', '/api/withdraws', { amount: 100, requestId: 'acc-wd-0012', taxAgreed: true, rulesAgreed: true });
    assert.ok([401, 403].includes(rr.status), rr.text);
    rr = await setRisk(W.user.id, 'unban', '解封');
    assert.equal(rr.status, 200, rr.text);

    // 审计日志：提现打款/撤销/驳回均有记录
    rr = await adminCall(superAdmin, 'GET', '/api/admin/audit-logs', null, { module: 'withdraw' });
    assert.equal(rr.status, 200, rr.text);
    const actions = new Set(rr.data.items.map(a => a.action));
    assert.ok(actions.has('withdraw_cancel'));
    assert.ok(actions.has('withdraw_reject'));
    assert.ok(actions.has('withdraw_paid'));
    const paidAudit = rr.data.items.find(a => a.action === 'withdraw_paid' && a.target === wdPaidId);
    assert.equal(paidAudit.detail.channelTxnId, 'PAY-TXN-ACC-1');
  });

  await t.test('WITHDRAW-13 资金对账关系一致（含已提现/冻结/兑换/退款扣回/欠款抵扣）', async () => {
    const rr = await adminCall(superAdmin, 'GET', '/api/admin/fund-reconciliation');
    assert.equal(rr.status, 200, rr.text);
    assert.equal(rr.data.cash.ok, true, JSON.stringify(rr.data.cash));
    assert.equal(rr.data.cash.cashEquationCheck.diff, 0, JSON.stringify(rr.data.cash.cashEquationCheck));
    assert.equal(rr.data.beans.diff, 0, JSON.stringify(rr.data.beans));
    assert.equal(rr.data.beans.ok, true, JSON.stringify(rr.data.beans));
  });

  /* ======================================================================
   * ADMIN：权限分离 / 敏感信息 / 筛选导出 / 查询一致
   * ==================================================================== */
  await t.test('ADMIN-01~09 后台权限分离、敏感信息不回显、提现筛选导出与查询一致', async () => {
    // 运营：仅可读提现/金豆，不可审核打款/调账/改提现规则
    let rr = await adminCall(opsAdmin, 'GET', '/api/admin/withdrawals');
    assert.equal(rr.status, 200, rr.text);
    rr = await adminCall(opsAdmin, 'POST', `/api/admin/withdrawals/${wdPaidId}/pay`, { success: true });
    assert.equal(rr.status, 403, rr.text);
    rr = await adminCall(opsAdmin, 'POST', `/api/admin/withdrawals/${wdPaidId}/reject`, { reason: '越权驳回' });
    assert.equal(rr.status, 403, rr.text);
    rr = await adminCall(opsAdmin, 'PUT', '/api/admin/withdraw-rules', { minAmountCents: 1 });
    assert.equal(rr.status, 403, rr.text);
    rr = await adminCall(opsAdmin, 'POST', '/api/admin/beans/adjust', { userId: E.user.id, direction: 'credit', beans: 100, reason: '越权调账', approvalNo: 'AP-X' });
    assert.equal(rr.status, 403, rr.text);
    rr = await adminCall(opsAdmin, 'GET', '/api/admin/audit-logs');
    assert.equal(rr.status, 200, rr.text);
    // 财务：可处理提现与调账，不可操作风控/渠道/管理员
    rr = await adminCall(financeAdmin, 'GET', '/api/admin/withdrawals', null, { status: 'paid' });
    assert.equal(rr.status, 200, rr.text);
    assert.ok(rr.data.items.every(w => w.status === 'paid'));
    rr = await adminCall(financeAdmin, 'POST', `/api/admin/users/${W.user.id}/risk`, { action: 'freeze', reason: '越权' });
    assert.equal(rr.status, 403, rr.text);
    rr = await adminCall(financeAdmin, 'POST', '/api/admin/admin-users', { username: 'xbypass', password: 'Test123456', role: 'super_admin', name: '越权' });
    assert.equal(rr.status, 403, rr.text);
    // 客服：只读提现，不可审核
    rr = await adminCall(serviceAdmin, 'GET', '/api/admin/withdrawals');
    assert.equal(rr.status, 200, rr.text);
    rr = await adminCall(serviceAdmin, 'POST', `/api/admin/withdrawals/${wdPaidId}/approve`, { reason: '越权通过' });
    assert.equal(rr.status, 403, rr.text);

    // 敏感信息不回显：渠道密钥仅掩码，系统参数不含 appSecret/apiKey
    rr = await adminCall(superAdmin, 'GET', '/api/admin/channels');
    assert.equal(rr.status, 200, rr.text);
    assert.ok(!rr.text.includes('demo_meituan_secret'));
    assert.ok(!rr.text.includes('demo_pdd_secret'));
    for (const c of rr.data) {
      for (const k of ['appSecret', 'apiKey', 'secret', 'webhookSecret']) {
        if (c.config && c.config[k]) assert.ok(String(c.config[k]).startsWith('••••'), `${c.key}.${k} 未掩码`);
      }
      if (c.webhookSecretMask) assert.ok(String(c.webhookSecretMask).startsWith('••••'));
    }
    const mt = rr.data.find(c => c.key === 'meituan');
    assert.ok(mt && mt.secretMasks && mt.secretMasks.secret && mt.secretMasks.secret.startsWith('••••'));
    assert.ok(String(mt.config.secret).startsWith('••••'));
    rr = await adminCall(superAdmin, 'GET', '/api/admin/system/params');
    assert.equal(rr.status, 200, rr.text);
    assert.ok(!rr.text.includes('appSecret') && !rr.text.includes('apiKey') && !rr.text.includes('secret'));
    // 提现管理筛选：按状态/用户/时间范围；导出 CSV 与筛选一致
    const start = Date.now() - 86400000;
    const end = Date.now() + 3600000;
    rr = await adminCall(superAdmin, 'GET', '/api/admin/withdrawals', null, { status: 'paid', userId: W.user.id, start: String(start), end: String(end) });
    assert.equal(rr.status, 200, rr.text);
    assert.ok(rr.data.items.length >= 2);
    assert.ok(rr.data.items.every(w => w.status === 'paid' && w.userId === W.user.id));
    const filtered = rr.data.items.length;
    rr = await adminCall(superAdmin, 'GET', '/api/admin/withdrawals', null, { status: 'paid', userId: W.user.id, start: String(Date.now() + 3600000) });
    assert.equal(rr.status, 200, rr.text);
    assert.equal(rr.data.items.length, 0);
    const csv = await req('GET', `/api/admin/reports/export?type=withdrawals&status=paid&userId=${encodeURIComponent(W.user.id)}`, { token: superAdmin.token });
    assert.equal(csv.status, 200, csv.text);
    assert.ok(String(csv.headers.get('content-type')).includes('text/csv'));
    const lines = csv.text.trim().split(/\r?\n/);
    assert.equal(lines.length - 1, filtered, '导出条数应与筛选结果一致');
    assert.ok(lines[0].includes('申请单号') && lines[0].includes('实付'));
    assert.ok(lines.every(l => !l.includes('demo_meituan_secret')));
    // 后台金豆 / 推客查询与用户端一致
    rr = await adminCall(superAdmin, 'GET', '/api/admin/bean-accounts');
    assert.equal(rr.status, 200, rr.text);
    const userBean = await userCall(W, 'GET', '/api/beans/account');
    const adminBean = rr.data.items.find(a => a.userId === W.user.id);
    assert.ok(adminBean, '后台金豆账户列表应包含 W');
    assert.equal(adminBean.availableBeans, userBean.data.availableBeans);
    rr = await adminCall(superAdmin, 'GET', '/api/admin/promoters', null, { keyword: A.user.id });
    assert.equal(rr.status, 200, rr.text);
    const aRow = (rr.data.items || rr.data).find(x => x.userId === A.user.id || x.id === A.user.id);
    assert.ok(aRow);
    assert.equal(aRow.opened, true);
    assert.equal(aRow.level, (await app.ctx.store.get('users', A.user.id)).level);
  });
});

test('WITHDRAW-01 历史 system_params 旧提现规则读取时迁移为新默认规则', async () => {
  const app = await createApp(baseEnv());
  const addr = await app.listen(0, '127.0.0.1');
  const req = makeClient(addr.url);
  try {
    // 模拟旧版本落库的默认规则（未带 rulesVersion，仍为旧默认值）
    await app.ctx.store.update('system_params', 'withdraw_rules', {
      value: {
        minAmountCents: 100, maxAmountCents: 500000, dailyMaxCount: 5, dailyAutoApproveThresholdCents: 50000,
        feeRateBps: 0, approvalMode: 'hybrid', payoutMethod: 'wechat', note: '旧默认规则'
      }
    });
    const r0 = await req('POST', '/api/auth/wx-login', { body: { code: 'acc-mig-u', agreed: true, nickname: '迁移用户' }, sign: false });
    assert.equal(r0.status, 200, r0.text);
    const rules = await req('GET', '/api/withdraw/rules', { token: r0.data.token });
    assert.equal(rules.status, 200, rules.text);
    assert.equal(rules.data.minAmountYuan, 10);
    assert.equal(rules.data.maxAmountYuan, 20000);
    assert.equal(rules.data.dailyMaxCount, 3);
    assert.equal(rules.data.largeAmountReviewThresholdYuan, 5000);
    // 后台已自定义过的值不被迁移覆盖
    await app.ctx.store.update('system_params', 'withdraw_rules', {
      value: {
        minAmountCents: 20000, maxAmountCents: 500000, dailyMaxCount: 5, dailyAutoApproveThresholdCents: 50000, feeRateBps: 0, approvalMode: 'human', payoutMethod: 'wechat'
      }
    });
    const rules2 = await req('GET', '/api/withdraw/rules', { token: r0.data.token });
    assert.equal(rules2.status, 200, rules2.text);
    assert.equal(rules2.data.minAmountYuan, 200, '后台自定义的最低金额保持不被覆盖');
    assert.equal(rules2.data.maxAmountYuan, 20000, '仍为旧默认值的单笔上限升级为新默认');
  } finally {
    await app.close();
  }
});
