'use strict';

/**
 * 验收补充：首页入口顺序（后台可调）、平台/活动白名单、淘宝维护期购买状态与恢复开关。
 * 对应验收方案 HOME-02/03、CAT-COMMON、TB-01/TB-06。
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

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'cps-accept-home-')); }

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

const EXPECTED = ['waimai', 'ec', 'groupbuy', 'price-tool', 'instant', 'hotel', 'movie', 'ticket', 'ride', 'express', 'software', 'travel'];

test('验收：首页入口顺序可调、平台/活动白名单、淘宝维护期降级与恢复开关', async () => {
  const app = await createApp({
    NODE_ENV: 'test', DB_DRIVER: 'file', DATA_DIR: tmpDir(), HOST: '127.0.0.1', PORT: '0',
    APP_SECRET: 'test-app-secret-0123456789abcdef', SEED_ADMIN_USERNAME: 'admin', SEED_ADMIN_PASSWORD: '123456',
    REQUIRE_SIGNED_WRITES: 'true', COOKIE_SECURE: 'false',
    RATE_LIMIT_GLOBAL: '200000', RATE_LIMIT_LOGIN: '2000', RATE_LIMIT_USER_WRITE: '50000', RATE_LIMIT_ADMIN_WRITE: '50000',
    RATE_LIMIT_ORDER_PLACE: '5000', RATE_LIMIT_EXCHANGE: '5000', RATE_LIMIT_WITHDRAW: '5000', RATE_LIMIT_REFUND: '5000'
  });
  const addr = await app.listen(0, '127.0.0.1');
  const req = makeReq(addr.url);
  const loginAdmin = async (u, p) => {
    const r = await req('POST', '/api/admin/auth/login', { body: { username: u, password: p }, sign: false });
    assert.equal(r.status, 200, r.text);
    return { token: r.data.token, csrf: r.data.csrfToken };
  };
  const admin = await loginAdmin('admin', '123456');
  const finance = await loginAdmin('finance', '123456');
  const adminCall = (who, method, urlPath, body) => req(method, urlPath, { token: who.token, csrf: who.csrf, body, sign: method !== 'GET' });
  const grantFor = async (reviewer, action, target) => {
    const r = await adminCall(reviewer, 'POST', '/api/admin/review-grants', { action, target });
    assert.equal(r.status, 200, r.text);
    return r.data.grantId;
  };

  // 1) 默认入口顺序
  let r = await req('GET', '/api/home');
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.data.scenes.map(s => s.key), EXPECTED);

  // 2) 后台调整顺序 + 非法参数拦截
  r = await adminCall(admin, 'PUT', '/api/admin/system/params', { homeSceneOrder: 'ec,waimai' });
  assert.equal(r.status, 400);
  r = await adminCall(admin, 'PUT', '/api/admin/system/params', { homeSceneOrder: ['ec', 'not-a-scene'] });
  assert.equal(r.status, 400);
  r = await adminCall(admin, 'PUT', '/api/admin/system/params', { homeSceneOrder: ['ec', 'waimai'] });
  assert.equal(r.status, 200, r.text);
  r = await req('GET', '/api/home');
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.data.scenes.slice(0, 2).map(s => s.key), ['ec', 'waimai']);
  assert.equal(r.data.scenes.length, 12);

  // 3) 聚合统称商品不对外展示
  const now = Date.now();
  await app.ctx.store.insert('products', 'legacy_hidden_1', {
    id: 'legacy_hidden_1', scene: 'waimai', platform: '合作平台', channelKey: 'jutuike', channelType: 'aggregator',
    title: '聚合遗留商品', priceCents: 1000, origPriceCents: 1200, couponCents: 0, cGrossCents: 100, netCCents: 80,
    status: 'active', createdAt: now, updatedAt: now, sortWeight: 1
  });
  r = await req('GET', '/api/products/legacy_hidden_1');
  assert.equal(r.status, 404, r.text);
  r = await req('GET', '/api/products?scene=waimai&pageSize=200');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.items.some(p => p.id === 'legacy_hidden_1' || p.platform === '合作平台'), false);

  // 4) 活动平台白名单与真实平台名
  await app.ctx.store.insert('activities', 'act_ele_1', {
    id: 'act_ele_1', title: '【饿了么】红包节', scene: 'waimai', platform: '聚推客', channelKey: 'jutuike',
    status: 'online', startAt: now - 3600000, endAt: now + 86400000, createdAt: now, rules: '外卖红包'
  });
  await app.ctx.store.insert('activities', 'act_mt_1', {
    id: 'act_mt_1', title: '【美团】神券节', scene: 'waimai', platform: '聚推客', channelKey: 'jutuike',
    status: 'online', startAt: now - 3600000, endAt: now + 86400000, createdAt: now, rules: '外卖神券天天领'
  });
  await app.ctx.store.insert('activities', 'act_pdd_1', {
    id: 'act_pdd_1', title: '拼多多百亿补贴', scene: 'ec', platform: '聚推客', channelKey: 'jutuike',
    status: 'online', startAt: now - 3600000, endAt: now + 86400000, createdAt: now, rules: '百亿补贴'
  });
  await app.ctx.store.insert('activities', 'act_hotel_fg_1', {
    id: 'act_hotel_fg_1', title: '飞猪酒店五折住', scene: 'hotel', platform: '聚推客', channelKey: 'jutuike',
    status: 'online', startAt: now - 3600000, endAt: now + 86400000, createdAt: now, rules: '酒店预订'
  });
  r = await req('GET', '/api/activities?scene=waimai');
  assert.equal(r.status, 200, r.text);
  const acts = Array.isArray(r.data) ? r.data : r.data.items;
  assert.equal(acts.some(a => a.id === 'act_ele_1'), false, '饿了么不在外卖矩阵内，不应展示');
  const mt = acts.find(a => a.id === 'act_mt_1');
  assert.ok(mt, '美团活动应展示');
  assert.equal(mt.platform, '美团');
  assert.equal(/聚推客|合作平台/.test(JSON.stringify(acts)), false);
  r = await req('GET', '/api/activities?scene=ec');
  const ecActs = (Array.isArray(r.data) ? r.data : r.data.items);
  assert.equal(ecActs.some(a => a.id === 'act_pdd_1' || /拼多多/.test(a.platform + a.title)), false);
  r = await req('GET', '/api/activities?scene=hotel');
  const hotelActs = (Array.isArray(r.data) ? r.data : r.data.items);
  assert.equal(hotelActs.some(a => a.id === 'act_hotel_fg_1'), false, '酒店仅美团，飞猪活动不展示');

  // 5) 淘宝维护期降级与恢复开关
  await app.ctx.store.insert('products', 'tb_accept_1', {
    id: 'tb_accept_1', scene: 'ec', platform: '淘宝', channelKey: 'jutuike', channelType: 'aggregator',
    ecSource: 'jutuike', goodsSource: 'taobao', goodsId: 'TB_ACCEPT_1', platformItemId: 'TB_ACCEPT_1',
    title: '淘宝测试商品', priceCents: 1990, origPriceCents: 2990, couponCents: 500, cGrossCents: 300, netCCents: 240,
    status: 'active', createdAt: now, updatedAt: now, sortWeight: 1, linkCapability: 'copy_code'
  });
  r = await req('GET', '/api/products/tb_accept_1');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.purchaseAvailable, false);
  assert.match(String(r.data.purchaseNotice), /暂时无法生成购买链接/);
  assert.equal(/聚推客|合作平台|归属|归因/.test(JSON.stringify(r.data)), false);
  // 未通过复核不得开放
  r = await adminCall(admin, 'PUT', '/api/admin/system/params', { productPolicy: { taobaoPurchaseOpen: true } });
  assert.equal(r.status, 400);
  let g = await grantFor(finance, 'product_policy_update', 'product_policy');
  r = await adminCall(admin, 'PUT', '/api/admin/system/params', { productPolicy: { taobaoPurchaseOpen: true }, reviewGrantId: g });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.productPolicy.taobaoPurchaseOpen, true);
  r = await req('GET', '/api/products/tb_accept_1');
  assert.equal(r.data.purchaseAvailable, true);
  assert.equal(r.data.purchaseNotice, '');
  // 关闭后重新降级
  g = await grantFor(finance, 'product_policy_update', 'product_policy');
  r = await adminCall(admin, 'PUT', '/api/admin/system/params', { productPolicy: { taobaoPurchaseOpen: false }, reviewGrantId: g });
  assert.equal(r.status, 200, r.text);
  r = await req('GET', '/api/products/tb_accept_1');
  assert.equal(r.data.purchaseAvailable, false);

  await app.close();
});
