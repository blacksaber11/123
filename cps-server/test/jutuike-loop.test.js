'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const { buildSignHeaders } = require('../src/http/signing');
const jutuikeSync = require('../src/integrations/jutuikeSync');

process.env.HTTP_LOG = '0';
process.env.JOBS_ENABLED = 'false';

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'cps-jutuike-loop-')); }

function makeReq(base) {
  return async function req(method, urlPath, { token, csrf, body, sign = true } = {}) {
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
  };
}

test('聚推客真实交易闭环：活动转链 sid → click_log → 订单归因 → 自动建单/核销/结算/分润', async () => {
  const app = await createApp({
    NODE_ENV: 'test', DB_DRIVER: 'file', DATA_DIR: tmpDir(), HOST: '127.0.0.1', PORT: '0',
    APP_SECRET: 'test-app-secret-0123456789abcdef', SEED_ADMIN_USERNAME: 'admin', SEED_ADMIN_PASSWORD: '123456',
    REQUIRE_SIGNED_WRITES: 'true', COOKIE_SECURE: 'false',
    RATE_LIMIT_GLOBAL: '200000', RATE_LIMIT_LOGIN: '2000', RATE_LIMIT_USER_WRITE: '50000', RATE_LIMIT_ADMIN_WRITE: '50000',
    RATE_LIMIT_ORDER_PLACE: '5000', RATE_LIMIT_EXCHANGE: '5000', RATE_LIMIT_WITHDRAW: '5000', RATE_LIMIT_REFUND: '5000'
  });
  const addr = await app.listen(0, '127.0.0.1');
  const req = makeReq(addr.url);

  async function loginUser(code, nickname) {
    const r = await req('POST', '/api/auth/wx-login', { body: { code, agreed: true, nickname }, sign: false });
    assert.equal(r.status, 200, r.text);
    return { token: r.data.token, csrf: r.data.csrfToken, user: r.data.user };
  }
  async function userCall(u, method, urlPath, body) {
    return req(method, urlPath, { token: u.token, csrf: u.csrf, body, sign: method !== 'GET' });
  }

  // 推客账号：实名 + 0 元开通
  const promoter = await loginUser('jtk_promoter_1', '推客甲');
  let r = await userCall(promoter, 'POST', '/api/auth/phone', { phone: '13800001111', agreed: true });
  assert.equal(r.status, 200, r.text);
  r = await userCall(promoter, 'POST', '/api/user/realname', { name: '测试实名', idNumber: '110101199001010011', realNameAgreed: true, taxAgreed: true });
  assert.equal(r.status, 200, r.text);
  r = await userCall(promoter, 'POST', '/api/promoter/open', { agreed: true, version: '1.8' });
  assert.equal(r.status, 200, r.text);

  const friend = await loginUser('jtk_friend_1', '好友乙');

  // 准备一条已同步的聚推客活动
  const now = Date.now();
  await app.ctx.store.insert('activities', 'jutuike_999', {
    id: 'jutuike_999', title: '测试聚推客活动', scene: 'ec', type: 'coupon', faceValue: 0,
    rules: '测试规则', beanRule: '按商品页展示为准', status: 'online', source: 'jutuike',
    channelKey: 'jutuike', platform: '聚推客', actId: 999, createdAt: now, updatedAt: now
  });

  // 上游转链客户端桩：校验 apiKey 存在且记录 sid / actId
  const generateCalls = [];
  app.ctx.jutuikeClient = {
    generateLink: async ({ apiKey, sid, actId }) => {
      assert.ok(apiKey, 'apiKey 必须注入上游');
      generateCalls.push({ sid, actId });
      return { h5: `https://example.test/union/act?sid=${sid}&act_id=${actId}`, act_name: '测试聚推客活动' };
    }
  };

  // 1) 推客生成分享凭证
  r = await userCall(promoter, 'POST', '/api/activities/jutuike_999/link', { share: true });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.shareOnly, true);
  const shareToken = r.data.clickToken;
  assert.ok(shareToken && r.data.sharePath.includes(shareToken));

  // 2) 好友带分享凭证换取真实 sid 链接
  r = await userCall(friend, 'POST', '/api/activities/jutuike_999/link', { clickToken: shareToken });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.ok, true);
  assert.ok(r.data.url.includes(r.data.sid), '上游链接应带 sid');
  assert.equal(generateCalls.length, 1);
  assert.equal(generateCalls[0].actId, 999);
  const sid = r.data.sid;

  // sid 已落 click_log，绑定好友为买家、推客为分享人
  const click = await app.ctx.store.get('click_logs', sid);
  assert.ok(click, 'click_log 应存在');
  assert.equal(click.userId, friend.user.id);
  assert.equal(click.promoterId, promoter.user.id);
  assert.equal(click.actId, 999);

  // 3) 拉取订单按 sid 归因自动建单
  const orderSn = 'JT-ORDER-0001';
  let upstreamStatus = 1;
  const fetchImpl = async (url) => {
    const u = new URL(url);
    if (u.pathname !== '/union/orders') return { ok: false, status: 404, json: async () => ({}) };
    const data = {
      total: 1, per_page: 100, current_page: 1, last_page: 1,
      data: [{
        order_sn: orderSn, sid, act_id: 999, act_name: '测试聚推客活动', order_title: '测试聚推客活动 · 门票套餐',
        status: upstreamStatus, status_desc: ['未支付', '已付款', '待结算', '已结算', '已失效'][upstreamStatus],
        pay_price: '99.00', order_price: '120.00', jtk_share_fee: '10.00',
        create_time: '2026-12-17 10:00:00', pay_time: '2026-12-17 10:01:00'
      }]
    };
    return { ok: true, status: 200, json: async () => ({ code: 1, msg: '【success】', data }) };
  };
  const channel = await app.ctx.store.get('channels', 'jutuike');
  let sync = await jutuikeSync.syncOrders(app.ctx, { ...channel, key: 'jutuike' }, { fetchImpl, nowMs: Date.now() });
  assert.equal(sync.created, 1, JSON.stringify(sync));
  assert.equal(sync.matched, 1);
  let order = (await app.ctx.store.findBy('orders', 'channelOrder', ['jutuike', orderSn]))[0];
  assert.ok(order, '应按 sid 自动建单');
  assert.equal(order.buyerId, friend.user.id);
  assert.equal(order.sharerId, promoter.user.id);
  assert.equal(order.status, 'paid');
  assert.equal(order.payAmountCents, 9900);
  assert.equal(order.netCCents, 1000);

  // 4) 上游待结算 → 自动核销进入待审核并生成分润快照
  upstreamStatus = 2;
  sync = await jutuikeSync.syncOrders(app.ctx, { ...channel, key: 'jutuike' }, { fetchImpl, nowMs: Date.now() });
  assert.equal(sync.confirmed, 1, JSON.stringify(sync));
  order = await app.ctx.store.get('orders', order.id);
  assert.equal(order.status, 'pending_review');
  assert.ok(order.commissionSnapshot, '应生成分润快照');
  assert.ok(order.commissionSnapshot.chainTotalCents > 0, '分润链金额应大于 0');

  // 5) 上游已结算 → 自动结算入账（推客获得佣金）
  upstreamStatus = 3;
  sync = await jutuikeSync.syncOrders(app.ctx, { ...channel, key: 'jutuike' }, { fetchImpl, nowMs: Date.now() });
  assert.equal(sync.settled, 1, JSON.stringify(sync));
  order = await app.ctx.store.get('orders', order.id);
  assert.equal(order.status, 'credited');
  const promoOrder = await req('GET', '/api/promoter/orders', { token: promoter.token });
  assert.equal(promoOrder.status, 200, promoOrder.text);
  assert.ok(promoOrder.data.some(o => o.id === order.id && o.shareBeans > 0), '分享人应获得分享佣金');

  // 6) 上游失效 → 自动冲正（订单置为已冲正）
  upstreamStatus = 4;
  sync = await jutuikeSync.syncOrders(app.ctx, { ...channel, key: 'jutuike' }, { fetchImpl, nowMs: Date.now() });
  assert.equal(sync.refunded, 1, JSON.stringify(sync));
  order = await app.ctx.store.get('orders', order.id);
  assert.equal(order.status, 'reversed');

  // 7) 无归因 sid 的订单进入死信，不误建单
  const unknownFetch = async (url) => {
    const u = new URL(url);
    if (u.pathname !== '/union/orders') return { ok: false, status: 404, json: async () => ({}) };
    return {
      ok: true, status: 200, json: async () => ({
        code: 1, msg: '【success】',
        data: { total: 1, per_page: 100, current_page: 1, last_page: 1, data: [{ order_sn: 'JT-NO-SID-1', sid: 'unknown_sid', act_id: 999, status: 1, pay_price: '10.00', jtk_share_fee: '1.00', pay_time: '2020-01-01 00:00:00', create_time: '2020-01-01 00:00:00' }] }
      })
    };
  };
  const ch2 = await app.ctx.store.get('channels', 'jutuike');
  sync = await jutuikeSync.syncOrders(app.ctx, { ...ch2, key: 'jutuike', lastOrderCursorMs: undefined }, { fetchImpl: unknownFetch, nowMs: Date.now() });
  assert.equal(sync.unmatched, 1, JSON.stringify(sync));
  const dl = (await app.ctx.store.list('dead_letters')).find(d => d.refId === 'JT-NO-SID-1');
  assert.ok(dl && dl.error === 'ATTRIBUTION_MISSING');

  await app.close();
});
