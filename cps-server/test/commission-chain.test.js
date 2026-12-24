/**
 * 金豆完整链路验收（净佣金 → 返佣比例 → 返佣金额 → 金豆 → 返佣系统）：
 * 商品预估 → 点击归因 → 渠道回调带实际佣金建单 → 确认收货生成快照 → 渠道结算回调更新实际佣金并重算快照
 * → 入账 profit_flows / gold_bean_accounts / gold_bean_flows → 兑换进现金 → 退款冲正。
 * 使用独立临时数据目录，不触碰运行中的 3100 服务与本地数据文件。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createApp } = require('../src/app');
const { buildSignHeaders } = require('../src/http/signing');
const { hmacHex } = require('../src/security/crypto');

process.env.HTTP_LOG = '0';
process.env.JOBS_ENABLED = 'false';

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'cps-commission-chain-')); }
function baseEnv() {
  return {
    NODE_ENV: 'test', DB_DRIVER: 'file', DATA_DIR: tmpDir(), HOST: '127.0.0.1', PORT: '0',
    APP_SECRET: 'test-app-secret-0123456789abcdef', SEED_ADMIN_USERNAME: 'admin', SEED_ADMIN_PASSWORD: '123456',
    REQUIRE_SIGNED_WRITES: 'true', COOKIE_SECURE: 'false',
    RATE_LIMIT_GLOBAL: '200000', RATE_LIMIT_LOGIN: '2000', RATE_LIMIT_USER_WRITE: '50000', RATE_LIMIT_ADMIN_WRITE: '50000',
    RATE_LIMIT_ORDER_PLACE: '5000', RATE_LIMIT_EXCHANGE: '5000', RATE_LIMIT_WITHDRAW: '5000', RATE_LIMIT_REFUND: '5000'
  };
}

test('金豆完整链路：实际佣金回写 → 返佣比例 → 返佣金额 → 金豆 → 兑换 → 冲正', async (t) => {
  const app = await createApp(baseEnv());
  // p1 原为拼多多（公开渠道暂不展示），测试改挂已直连的美团渠道，净佣金参数保持 720 分
  await app.ctx.store.update('products', 'p1', {
    platform: '美团', channelKey: 'meituan', channelType: 'direct',
    compares: [{ platform: '美团', priceCents: 5900, note: '券后价' }]
  });
  const addr = await app.listen(0, '127.0.0.1');
  const base = addr.url;
  t.after(async () => { await app.close(); });

  async function req(method, urlPath, { token, csrf, body, sign = true, headers = {} } = {}) {
    const pathname = urlPath.split('?')[0];
    const raw = body !== undefined && body !== null ? JSON.stringify(body) : '';
    const hdrs = { ...headers };
    if (raw) hdrs['Content-Type'] = 'application/json';
    if (token) hdrs.Authorization = `Bearer ${token}`;
    if (token && csrf && sign && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method.toUpperCase())) {
      Object.assign(hdrs, buildSignHeaders(csrf, method, pathname, raw));
    }
    const res = await fetch(base + urlPath, { method, headers: hdrs, body: raw || undefined });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    return { status: res.status, data, text };
  }
  async function loginAdmin(username = 'admin', password = '123456') {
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
  async function postWebhook(channel, payload) {
    const raw = JSON.stringify(payload);
    const ts = String(Date.now());
    const nonce = crypto.randomBytes(8).toString('hex');
    const sign = hmacHex(app.config.webhookSecret, `${ts}\n${nonce}\n${raw}`);
    const res = await fetch(`${base}/api/webhooks/channel/${channel}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-timestamp': ts, 'x-nonce': nonce, 'x-signature': sign },
      body: raw
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    return { status: res.status, data, text };
  }

  const superAdmin = await loginAdmin();
  // 买家（未开通推客，自购仍返现）与分享人（已开通推客 Lv1）
  const buyer = await loginUser('chain-buyer-1', '链路买家');
  const sharer = await loginUser('chain-sharer-1', '链路分享人');
  let r = await userCall(sharer, 'POST', '/api/auth/phone', { phone: '13800009901', agreed: true });
  assert.equal(r.status, 200, r.text);
  r = await userCall(sharer, 'POST', '/api/user/realname', { name: '链路分享人', idNumber: '110101199001017777', realNameAgreed: true, taxAgreed: true });
  assert.equal(r.status, 200, r.text);
  r = await userCall(sharer, 'POST', '/api/promoter/open', { agreed: true, version: '1.8' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.opened, true);

  // 1) 商品预估：p1 净佣金 C = 720 分，自购 45% → 324 豆（所有登录用户可见）
  r = await userCall(buyer, 'GET', '/api/products/p1');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.estimateBeans, 324);
  // 分享人视角：自购 324 豆 + 分享预估 20% × 720 = 144 豆
  r = await userCall(sharer, 'GET', '/api/products/p1');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.estimateBeans, 324);
  assert.equal(r.data.shareEstimateBeans, 144);
  assert.equal(r.data.shareOpened, true);

  // 2) 买家通过分享人点击商品归因，随后渠道 order_paid 回调带回实际佣金 1000 分（下单基数以实际佣金为准）
  r = await userCall(buyer, 'POST', '/api/click', { productId: 'p1', promoterId: sharer.user.id });
  assert.equal(r.status, 200, r.text);
  const clickToken = r.data.clickToken;
  const upstreamOrderId = 'CHAIN-UP-0001';
  let wh = await postWebhook('meituan', {
    eventType: 'order_paid', status: 'PAID', upstreamOrderId, clickToken, productId: 'p1',
    cGrossCents: 1000, feeRateBps: 0, otherDeductCents: 0, netCCents: 1000
  });
  assert.equal(wh.status, 200, wh.text);
  assert.equal(wh.data.action, 'created');
  const orders1 = await app.ctx.store.list('orders', o => o.upstreamOrderId === upstreamOrderId);
  assert.equal(orders1.length, 1);
  const order = orders1[0];
  assert.equal(order.netCCents, 1000, '下单后应以渠道实际净佣金 1000 分为分润基数');
  assert.equal(order.cGrossCents, 1000);
  assert.equal(order.buyerId, buyer.user.id);
  assert.equal(order.sharerId, sharer.user.id);

  // 3) 渠道核销回调 → 确认收货进入待审核，按实际佣金 1000 分生成快照
  wh = await postWebhook('meituan', { eventType: 'order_receipt', status: 'RECEIVED', upstreamOrderId });
  assert.equal(wh.status, 200, wh.text);
  assert.equal(wh.data.action, 'receipt', wh.text);
  let stored = await app.ctx.store.get('orders', order.id);
  assert.equal(stored.status, 'pending_review');
  assert.equal(stored.commissionSnapshot.netCCents, 1000);
  assert.equal(stored.commissionSnapshot.buyerSelfCents, 450, '自购 45% × 1000 = 450 分 = 450 豆');
  assert.equal(stored.commissionSnapshot.sharerCommissionCents, 200, '分享 Lv1 20% × 1000 = 200 分 = 200 豆');
  assert.equal(stored.commissionSnapshot.chainTotalCents, 650);
  assert.equal(stored.commissionSnapshot.platformRetentionCents, 350);
  let buyerAcc = await userCall(buyer, 'GET', '/api/beans/account');
  assert.equal(buyerAcc.data.pendingBeans, 450);
  let sharerAcc = await userCall(sharer, 'GET', '/api/beans/account');
  assert.equal(sharerAcc.data.pendingBeans, 200);

  // 4) 渠道结算回调带回最终实际佣金 1200 分：先重算待结算快照，再入账
  wh = await postWebhook('meituan', {
    eventType: 'order_settle', status: 'SETTLED', upstreamOrderId,
    cGrossCents: 1200, feeRateBps: 0, otherDeductCents: 0, netCCents: 1200
  });
  assert.equal(wh.status, 200, wh.text);
  assert.equal(wh.data.action, 'settle');
  stored = await app.ctx.store.get('orders', order.id);
  assert.equal(stored.status, 'credited');
  assert.equal(stored.netCCents, 1200);
  assert.equal(stored.channelReceivedCents, 1200);
  assert.equal(stored.creditedBeans, 780);
  const snap = stored.commissionSnapshot;
  assert.equal(snap.netCCents, 1200);
  assert.equal(snap.roles.length, 2);
  const buyerRole = snap.roles.find(x => x.role === 'buyer');
  const sharerRole = snap.roles.find(x => x.role === 'sharer');
  assert.deepEqual([buyerRole.rateBps, buyerRole.amountCents, buyerRole.beans], [4500, 540, 540]);
  assert.deepEqual([sharerRole.rateBps, sharerRole.amountCents, sharerRole.beans], [2000, 240, 240]);
  assert.equal(snap.chainTotalCents, 780);
  assert.equal(snap.platformRetentionCents, 420);

  // 不可变快照留档修订历史
  const snapDoc = await app.ctx.store.get('commission_snapshots', order.id);
  assert.equal(snapDoc.netCCents, 1200);
  assert.equal(snapDoc.revisions.length, 1);
  assert.equal(snapDoc.revisions[0].netCCents, 1000);
  assert.equal(snapDoc.revisions[0].chainTotalCents, 650);

  // 分润流水 / 金豆流水 / 账户余额三方对账
  const flows = await app.ctx.store.list('profit_flows', f => f.orderId === order.id);
  assert.equal(flows.length, 2);
  for (const f of flows) {
    assert.equal(f.netCCents, 1200);
    assert.equal(f.amountCents, f.beans, '1 分返佣 = 1 金豆');
    assert.equal(f.status, 'settled');
  }
  assert.equal(flows.find(f => f.type === 'buyer_self').beans, 540);
  assert.equal(flows.find(f => f.type === 'share').beans, 240);
  buyerAcc = await userCall(buyer, 'GET', '/api/beans/account');
  assert.equal(buyerAcc.data.availableBeans, 540);
  assert.equal(buyerAcc.data.pendingBeans, 0);
  assert.equal(buyerAcc.data.totalEarnedBeans, 540);
  sharerAcc = await userCall(sharer, 'GET', '/api/beans/account');
  assert.equal(sharerAcc.data.availableBeans, 240);
  assert.equal(sharerAcc.data.pendingBeans, 0);
  const bFlows = await app.ctx.store.list('gold_bean_flows', f => f.userId === buyer.user.id && f.type === 'order_income');
  assert.equal(bFlows.length, 1);
  assert.equal(bFlows[0].deltaBeans, 540);
  assert.equal(bFlows[0].balanceAfter, 540);
  assert.equal(bFlows[0].refId, order.id);

  // 后台订单详情可直接核对：毛佣金 / 净佣金 / 各角色返佣比例、金额、金豆
  r = await adminCall(superAdmin, 'GET', `/api/admin/orders/${order.id}`);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.cGrossCents, 1200);
  assert.equal(r.data.netCCents, 1200);
  assert.equal(r.data.creditedBeans, 780);
  assert.ok(r.data.commissionRevisedAt);
  assert.deepEqual(r.data.immutableSnapshot.roles.map(x => [x.type, x.rateBps, x.amountCents, x.beans]), [
    ['buyer_self', 4500, 540, 540], ['share', 2000, 240, 240]
  ]);
  assert.equal(r.data.flows.length, 2);
  const audits = await app.ctx.store.list('audit_logs', a => a.action === 'order_commission_revised' && a.target === order.id);
  assert.equal(audits.length, 1);

  // 5) 金豆兑换进现金：100 豆 = ¥1.00
  r = await userCall(buyer, 'POST', '/api/beans/exchange', { beans: 200, requestId: 'chain-ex-0001' });
  assert.equal(r.status, 200, r.text);
  assert.equal(Number(r.data.amountYuan), 2);
  assert.equal(r.data.beanAvailable, 340);
  const cash = await userCall(buyer, 'GET', '/api/cash/account');
  assert.equal(Number(cash.data.availableYuan), 2);
  const exFlows = await app.ctx.store.list('gold_bean_flows', f => f.userId === buyer.user.id && f.type === 'exchange');
  assert.equal(exFlows.length, 1);
  assert.equal(exFlows[0].deltaBeans, -200);

  // 6) 已入账后渠道再次回报不同佣金：不改已发金豆，写入不一致告警
  const { applyActualCommission } = require('../src/services/orders');
  const res = await applyActualCommission(app.ctx, order.id, { netCCents: 1300, cGrossCents: 1300, feeRateBps: 0, otherDeductCents: 0 }, { source: 'test_late_sync', ref: 'late' });
  assert.equal(res.ok, true);
  assert.equal(res.ignored, 'FINAL_STATE');
  const afterOrder = await app.ctx.store.get('orders', order.id);
  assert.equal(afterOrder.netCCents, 1200, '已入账订单佣金基数不被改写');
  const alerts = await app.ctx.store.list('alerts', a => a.title === '渠道实际佣金与已入账快照不一致' && a.refId === order.id);
  assert.equal(alerts.length, 1);
  assert.ok(alerts[0].detail.includes('100 分'));

  // 7) 全额退款冲正：先扣可用金豆，不足部分从已兑换现金余额扣回
  r = await adminCall(superAdmin, 'POST', `/api/admin/orders/${order.id}/refund`, { reason: '链路退款冲正测试' });
  assert.equal(r.status, 200, r.text);
  buyerAcc = await userCall(buyer, 'GET', '/api/beans/account');
  assert.equal(buyerAcc.data.availableBeans, 0);
  const cashAfter = await userCall(buyer, 'GET', '/api/cash/account');
  assert.equal(Number(cashAfter.data.availableYuan), 0, '已兑换的 ¥2.00 现金被冲正扣回');
  const clawFlows = await app.ctx.store.list('cash_flows', f => f.userId === buyer.user.id && f.type === 'refund_clawback');
  assert.equal(clawFlows.length, 1);
  assert.equal(clawFlows[0].deltaCents, -200);
  sharerAcc = await userCall(sharer, 'GET', '/api/beans/account');
  assert.equal(sharerAcc.data.availableBeans, 0);
  const allFlows = await app.ctx.store.list('profit_flows', f => f.orderId === order.id);
  const reversals = allFlows.filter(f => f.type === 'reversal');
  assert.equal(reversals.length, 2);
  assert.equal(reversals.find(f => f.userId === buyer.user.id).beans, -540);
  assert.equal(reversals.find(f => f.userId === sharer.user.id).beans, -240);
  assert.equal(allFlows.length, 4, '历史发放流水保留 + 独立负向冲正流水');
});
