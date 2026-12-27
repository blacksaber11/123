'use strict';

/**
 * 渠道隔离与订单回溯测试：
 * - 美团直连点击与聚推客点击互不串用（即使 sid / 归因码相同）；
 * - 美团直连订单可自动归因建单，并在用户订单接口中展示；
 * - 无归因订单进入死信；后续出现该渠道点击后可通过死信重试回溯归因；
 * - 跨渠道点击不能用于其他渠道订单归因。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const channelSync = require('../src/integrations/channelSync');
const jutuikeSync = require('../src/integrations/jutuikeSync');
const orderRecovery = require('../src/services/orderRecovery');

process.env.HTTP_LOG = '0';
process.env.JOBS_ENABLED = 'false';

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'cps-channel-isolation-')); }

async function loginUser(base, code, nickname) {
  const res = await fetch(base + '/api/auth/wx-login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, agreed: true, nickname })
  });
  const data = await res.json();
  assert.equal(res.status, 200, JSON.stringify(data));
  return { token: data.token, csrf: data.csrfToken, user: data.user };
}

test('渠道隔离：美团直连与聚推客点击/订单互不混用，死信可按渠道回溯归因', async (t) => {
  const app = await createApp({
    NODE_ENV: 'test', DB_DRIVER: 'file', DATA_DIR: tmpDir(), HOST: '127.0.0.1', PORT: '0',
    APP_SECRET: 'test-app-secret-0123456789abcdef', SEED_ADMIN_USERNAME: 'admin', SEED_ADMIN_PASSWORD: '123456',
    REQUIRE_SIGNED_WRITES: 'true', COOKIE_SECURE: 'false',
    RATE_LIMIT_GLOBAL: '200000', RATE_LIMIT_LOGIN: '2000', RATE_LIMIT_USER_WRITE: '50000', RATE_LIMIT_ADMIN_WRITE: '50000',
    RATE_LIMIT_ORDER_PLACE: '5000', RATE_LIMIT_EXCHANGE: '5000', RATE_LIMIT_WITHDRAW: '5000', RATE_LIMIT_REFUND: '5000'
  });
  const addr = await app.listen(0, '127.0.0.1');
  const base = addr.url;
  const ctx = app.ctx;
  t.after(async () => { await app.close(); });

  const buyer = await loginUser(base, 'iso_buyer_1', '隔离测试买家');
  const meituanProduct = await ctx.store.get('products', 'p5');
  assert.ok(meituanProduct && meituanProduct.channelKey === 'meituan');

  const now = Date.now();
  const twoDaysAgo = now - 48 * 3600000;
  const mtClick = 'mt_click_iso_0001';
  const jtClick = 'jt_click_iso_0001';
  // 美团直连点击（置为 48 小时前，避免自动兜底归因干扰下面的跨渠道/死信场景）
  await ctx.store.insert('click_logs', mtClick, {
    id: mtClick, clickToken: mtClick, productId: 'p5', channelKey: 'meituan', platform: '美团',
    userId: buyer.user.id, promoterId: null, sid: mtClick, createdAt: twoDaysAgo, updatedAt: twoDaysAgo
  });
  // 聚推客点击
  await ctx.store.insert('click_logs', jtClick, {
    id: jtClick, clickToken: jtClick, productId: 'p5', channelKey: 'jutuike', platform: '美团',
    userId: buyer.user.id, promoterId: null, sid: jtClick, createdAt: now, updatedAt: now
  });

  // 1) 点击归因严格按渠道隔离
  assert.equal(await channelSync.findClick(ctx, 'meituan', { sid: jtClick }), null, '美团直连不得命中聚推客点击');
  assert.equal(await channelSync.findClick(ctx, 'jutuike', { sid: mtClick }), null, '聚推客不得命中美团直连点击');
  assert.ok(await channelSync.findClick(ctx, 'meituan', { sid: mtClick }), '美团直连应命中自身点击');
  assert.ok(await jutuikeSync.findClickBySid(ctx, jtClick), '聚推客应命中自身点击');
  assert.equal(await jutuikeSync.findClickBySid(ctx, mtClick), null, '聚推客按 sid 不得命中美团直连点击');

  const channel = await ctx.store.get('channels', 'meituan');
  assert.equal(channel.status, 'connected');

  let orderPayload = null;
  const makeFetch = () => async (url, init) => {
    const b = JSON.parse(init.body);
    const list = orderPayload && b.platform === 1 ? [orderPayload] : [];
    return { ok: true, status: 200, text: async () => JSON.stringify({ code: 0, message: 'success', data: { dataList: list } }) };
  };

  // 2) 美团订单回传的是聚推客点击的 sid → 不可跨渠道归因，进入美团渠道死信
  orderPayload = {
    orderId: 'MT-CROSS-1', status: 2, payPrice: '19.90', profit: '1.40',
    productName: '跨渠道测试套餐', productId: 'p5', sid: jtClick, payTime: Math.floor(now / 1000)
  };
  const syncCross = await channelSync.syncChannelOrders(ctx, channel, {
    fetchImpl: makeFetch(), endpoint: 'https://mock.meituan.test/cps_open/common/api/v1/query_order',
    windowMinutes: 60, maxWindows: 1
  });
  assert.equal(syncCross.unmatched, 1, JSON.stringify(syncCross));
  assert.equal(syncCross.created, 0);
  assert.equal((await ctx.store.findBy('orders', 'channelOrder', ['meituan', 'MT-CROSS-1'])).length, 0);
  const crossDead = (await ctx.store.list('dead_letters')).find((d) => d.refId === 'MT-CROSS-1');
  assert.ok(crossDead && crossDead.channelKey === 'meituan', '应写入美团渠道死信且不跨渠道归因');

  // 3) 正常美团直连订单：sid 命中美团点击 → 自动建单并可在用户订单接口看到
  const mtClick2 = 'mt_click_iso_0002';
  await ctx.store.insert('click_logs', mtClick2, {
    id: mtClick2, clickToken: mtClick2, productId: 'p5', channelKey: 'meituan', platform: '美团',
    userId: buyer.user.id, promoterId: null, sid: mtClick2, createdAt: twoDaysAgo, updatedAt: twoDaysAgo
  });
  orderPayload = {
    orderId: 'MT-OK-1', status: 2, payPrice: '19.90', profit: '1.40',
    productName: '瑞幸咖啡 生椰拿铁 2 杯', productId: 'p5', sid: mtClick2, payTime: Math.floor(now / 1000) + 5
  };
  const syncOk = await channelSync.syncChannelOrders(ctx, channel, {
    fetchImpl: makeFetch(), endpoint: 'https://mock.meituan.test/cps_open/common/api/v1/query_order',
    windowMinutes: 60, maxWindows: 1
  });
  assert.equal(syncOk.created, 1, JSON.stringify(syncOk));
  const local = (await ctx.store.findBy('orders', 'channelOrder', ['meituan', 'MT-OK-1']))[0];
  assert.ok(local, '美团直连订单应归因建单');
  assert.equal(local.channelKey, 'meituan');
  assert.equal(local.channelType, 'direct');
  assert.equal(local.buyerId, buyer.user.id);
  assert.ok(String(local.platform).includes('美团'), `平台应展示美团，实际 ${local.platform}`);

  const listRes = await fetch(`${base}/api/orders`, { headers: { Authorization: `Bearer ${buyer.token}` } });
  const listData = await listRes.json();
  assert.equal(listRes.status, 200, JSON.stringify(listData));
  const listItems = Array.isArray(listData) ? listData : (listData.items || listData.orders || []);
  const shown = listItems.find((o) => o.id === local.id);
  assert.ok(shown, '用户订单界面接口应返回美团直连订单');
  assert.ok(String(shown.platform).includes('美团'));
  assert.ok(shown.statusLabel || shown.status, '订单应带状态展示字段');

  // 4) 死信回溯：后续出现该渠道点击（同为美团渠道）后，重试死信应归因建单
  const retrySn = 'MT-RETRY-1';
  orderPayload = {
    orderId: retrySn, status: 2, payPrice: '21.90', profit: '1.55',
    productName: '麦辣鸡腿堡三件套', productId: 'p5', sid: 'mt_click_later_0003', payTime: Math.floor(now / 1000) + 10
  };
  const syncMiss = await channelSync.syncChannelOrders(ctx, channel, {
    fetchImpl: makeFetch(), endpoint: 'https://mock.meituan.test/cps_open/common/api/v1/query_order',
    windowMinutes: 60, maxWindows: 1
  });
  assert.equal(syncMiss.unmatched, 1, JSON.stringify(syncMiss));
  const retryDead = (await ctx.store.list('dead_letters')).find((d) => d.refId === retrySn);
  assert.ok(retryDead && retryDead.status !== 'resolved');
  // 此时还没有对应点击；添加该渠道点击后重试
  const laterClick = 'mt_click_later_0003';
  await ctx.store.insert('click_logs', laterClick, {
    id: laterClick, clickToken: laterClick, productId: 'p5', channelKey: 'meituan', platform: '美团',
    userId: buyer.user.id, promoterId: null, sid: laterClick, createdAt: now + 2000, updatedAt: now + 2000
  });
  const retryRes = await orderRecovery.retryDeadLetterOrder(ctx, { type: 'system', id: 'test', name: '测试' }, retryDead.id, {}, {});
  assert.equal(retryRes.ok, true, JSON.stringify(retryRes));
  const recovered = (await ctx.store.findBy('orders', 'channelOrder', ['meituan', retrySn]))[0];
  assert.ok(recovered, '死信重试应完成回溯归因建单');
  assert.equal(recovered.channelKey, 'meituan');
  assert.equal(recovered.buyerId, buyer.user.id);

  // 5) 跨渠道点击不能用于其他渠道死信手工归因
  const earlierCross = (await ctx.store.list('dead_letters')).find((d) => d.refId === 'MT-CROSS-1');
  await assert.rejects(
    () => orderRecovery.retryDeadLetterOrder(ctx, { type: 'admin', id: 'admin_test', name: '测试管理员' }, earlierCross.id, { clickToken: jtClick }, {}),
    /跨渠道|属于渠道/
  );
});

test('渠道隔离：京东直连商品回退聚推客转链的点击可按聚推客订单建单，仍拦截其它跨渠道点击', async (t) => {
  const app = await createApp({
    NODE_ENV: 'test', DB_DRIVER: 'file', DATA_DIR: tmpDir(), HOST: '127.0.0.1', PORT: '0',
    APP_SECRET: 'test-app-secret-0123456789abcdef', SEED_ADMIN_USERNAME: 'admin', SEED_ADMIN_PASSWORD: '123456',
    REQUIRE_SIGNED_WRITES: 'true', COOKIE_SECURE: 'false',
    RATE_LIMIT_GLOBAL: '200000', RATE_LIMIT_LOGIN: '2000', RATE_LIMIT_USER_WRITE: '50000', RATE_LIMIT_ADMIN_WRITE: '50000',
    RATE_LIMIT_ORDER_PLACE: '5000', RATE_LIMIT_EXCHANGE: '5000', RATE_LIMIT_WITHDRAW: '5000', RATE_LIMIT_REFUND: '5000'
  });
  const addr = await app.listen(0, '127.0.0.1');
  const base = addr.url;
  const ctx = app.ctx;
  t.after(async () => { await app.close(); });
  const ordersSvc = require('../src/services/orders');

  const buyer = await loginUser(base, 'iso_buyer_jd_fallback', '京东回退测试买家');
  const now = Date.now();
  const productId = 'jd_fallback_test_1';
  await ctx.store.insert('products', productId, {
    id: productId, scene: 'ec', platform: '京东', channelKey: 'jd', channelType: 'direct', status: 'active',
    title: '京东直连兜底商品', priceCents: 4200, origPriceCents: 18800, cGrossCents: 2104, feeRateBps: 0,
    netCCents: 2104, otherDeductCents: 0, createdAt: now, updatedAt: now
  });
  const clickOk = 'jtk_fallback_click_001';
  await ctx.store.insert('click_logs', clickOk, {
    id: clickOk, clickToken: clickOk, productId, channelKey: 'jutuike', platform: '京东',
    source: 'jutuike_ecommerce', prompt: null, userId: buyer.user.id, promoterId: null, sid: clickOk,
    createdAt: now, updatedAt: now
  });
  const buyerDoc = await ctx.store.get('users', buyer.user.id);
  // 内部订单同步（聚推客回传）按聚推客渠道建单，不再因商品原属直连渠道而失败
  const res = await ordersSvc.placeOrder(ctx, buyerDoc, {
    productId, clickToken: clickOk, requestId: 'jtk_fallback_req_001'
  }, {}, { internal: true });
  const created = await ctx.store.get('orders', res.orderId);
  assert.ok(created, '聚推客兜底订单应成功建单');
  assert.equal(created.channelKey, 'jutuike');
  assert.equal(created.buyerId, buyer.user.id);
  assert.equal(created.productId, productId);

  // 非聚推客电商兜底来源的跨渠道点击仍必须拦截
  const clickBad = 'jtk_fallback_click_002';
  await ctx.store.insert('click_logs', clickBad, {
    id: clickBad, clickToken: clickBad, productId, channelKey: 'jutuike', platform: '京东',
    source: 'jutuike_act', userId: buyer.user.id, promoterId: null, sid: clickBad,
    createdAt: now, updatedAt: now
  });
  await assert.rejects(
    () => ordersSvc.placeOrder(ctx, buyerDoc, { productId, clickToken: clickBad, requestId: 'jtk_fallback_req_002' }, {}, { internal: true }),
    /归因点击与商品所属渠道不一致/
  );
  // 非内部同步路径不允许按聚推客兜底放行跨渠道点击
  await assert.rejects(
    () => ordersSvc.placeOrder(ctx, buyerDoc, { productId, clickToken: clickOk, requestId: 'jtk_fallback_req_003' }, {}, { internal: false }),
    /归因点击与商品所属渠道不一致/
  );
});
