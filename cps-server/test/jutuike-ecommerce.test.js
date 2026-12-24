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

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'cps-jutuike-ec-')); }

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

test('京东电商聚合闭环：商品同步 → 点击转链（sid）→ 统一订单按 sid 归因建单', async () => {
  const app = await createApp({
    NODE_ENV: 'test', DB_DRIVER: 'file', DATA_DIR: tmpDir(), HOST: '127.0.0.1', PORT: '0',
    APP_SECRET: 'test-app-secret-0123456789abcdef', SEED_ADMIN_USERNAME: 'admin', SEED_ADMIN_PASSWORD: '123456',
    REQUIRE_SIGNED_WRITES: 'true', COOKIE_SECURE: 'false', LIVE_CHANNEL_CALLS: 'true',
    RATE_LIMIT_GLOBAL: '200000', RATE_LIMIT_LOGIN: '2000', RATE_LIMIT_USER_WRITE: '50000', RATE_LIMIT_ADMIN_WRITE: '50000',
    RATE_LIMIT_ORDER_PLACE: '5000', RATE_LIMIT_EXCHANGE: '5000', RATE_LIMIT_WITHDRAW: '5000', RATE_LIMIT_REFUND: '5000'
  });
  const addr = await app.listen(0, '127.0.0.1');
  const req = makeReq(addr.url);

  // 聚推客渠道：接入并配置 pub_id
  const ch = await app.ctx.store.get('channels', 'jutuike');
  assert.ok(ch, 'jutuike 渠道应存在');
  await app.ctx.store.update('channels', 'jutuike', {
    status: 'connected',
    config: Object.assign({}, ch.config || {}, { enterpriseAccount: '490068', pubId: '490068', sid: 'suanli' }),
    updatedAt: Date.now()
  }, { expectedVersion: ch._v });

  // 1) 商品同步（上游分类 / 列表桩）
  const goodsId = 'JD_GOODS_TEST_001';
  const syncFetch = async (url) => {
    const u = new URL(url);
    if (u.pathname === '/union/goods_category') {
      return { ok: true, status: 200, json: async () => ({ code: 1, msg: 'success', data: { 1: '推荐' } }) };
    }
    if (u.pathname === '/union/query_goods') {
      const page = Number(u.searchParams.get('page'));
      const items = page === 1 ? [{
        goodsName: '测试京东自营商品 500ml', goodsThumbUrl: 'http://img14.360buyimg.com/pop/test.jpg',
        marketPrice: 29.9, price: 19.9, discount: 5, sales_tip: 300, goodsId,
        commissionRate: '6.00', commission: '1.19', shopName: '测试京东自营旗舰店'
      }] : [];
      return { ok: true, status: 200, json: async () => ({ code: 1, msg: 'success', data: items, total_results: 1 }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  const channel = await app.ctx.store.get('channels', 'jutuike');
  const synced = await jutuikeSync.syncEcommerce(app.ctx, { ...channel, key: 'jutuike' }, {
    sources: ['jd'], pagesPerCat: 1, fetchImpl: syncFetch
  });
  assert.equal(synced.upserted, 1, JSON.stringify(synced));
  const productId = jutuikeSync.ecProductId('jd', goodsId);
  const product = await app.ctx.store.get('products', productId);
  assert.ok(product, '电商商品应写入目录');
  assert.equal(product.scene, 'ec');
  assert.equal(product.platform, '京东');
  assert.equal(product.channelKey, 'jutuike');
  assert.equal(product.goodsId, goodsId);
  assert.equal(product.imageUrl.startsWith('https://'), true, '图片地址应升级为 https');
  assert.equal(product.priceCents, 1990);
  assert.equal(product.couponCents, 500);

  // 2) 用户登录 + 商品目录 + 点击转链
  const login = await req('POST', '/api/auth/wx-login', { body: { code: 'jtk_ec_user_1', agreed: true, nickname: '电商买家' }, sign: false });
  assert.equal(login.status, 200, login.text);
  const token = login.data.token; const csrf = login.data.csrfToken; const userId = login.data.user.id;

  const list = await req('GET', '/api/products?scene=ec&platform=' + encodeURIComponent('京东'));
  assert.equal(list.status, 200, list.text);
  const view = list.data.items.find(x => x.id === productId);
  assert.ok(view, '目录接口应返回电商商品');
  assert.equal(view.platform, '京东');

  const convertCalls = [];
  app.ctx.jutuikeClient = {
    convertEcommerceGoods: async ({ pubId, source, goodsId: gid, sid }) => {
      convertCalls.push({ pubId, source, gid, sid });
      return {
        goodsName: '测试京东自营商品 500ml',
        url: `https://u.jd.com/test?sid=${sid}`,
        we_app_info: { app_id: 'wx91d27dbf599dff74', page_path: `pages/h5_wv_independ/pages/union/index?spreadUrl=https://u.jd.com/test?sid=${sid}` }
      };
    }
  };
  const link = await req('POST', `/api/products/${encodeURIComponent(productId)}/link`, {
    token, csrf, body: { platform: '京东' }
  });
  assert.equal(link.status, 200, link.text);
  assert.equal(link.data.linkMode, 'mini_program');
  assert.equal(link.data.targetAppId, 'wx91d27dbf599dff74');
  assert.ok(link.data.miniPath.includes('u.jd.com/test'), '应返回京东小程序指定商品路径');
  assert.equal(convertCalls.length, 1);
  assert.equal(convertCalls[0].pubId, '490068');
  assert.equal(convertCalls[0].source, 'jd');
  assert.equal(convertCalls[0].gid, goodsId);
  const sid = convertCalls[0].sid;
  assert.ok(sid, '转链必须携带本次点击 sid');
  const click = await app.ctx.store.get('click_logs', sid);
  assert.ok(click, '点击应按 sid 落 click_log');
  assert.equal(click.userId, userId);
  assert.equal(click.productId, productId);

  // 3) 统一订单（brand_id=4 京东）按 sid 归因建单，使用点击指向的商品
  const orderSn = 'JT-EC-ORDER-0001';
  const orderFetch = async (url) => {
    const u = new URL(url);
    if (u.pathname !== '/union/orders') return { ok: false, status: 404, json: async () => ({}) };
    return {
      ok: true, status: 200,
      json: async () => ({
        code: 1, msg: '【success】',
        data: {
          total: 1, per_page: 100, current_page: 1, last_page: 1,
          data: [{
            order_sn: orderSn, sid, act_id: 19, brand_id: 4, order_title: '测试京东自营商品 500ml',
            status: 1, status_desc: '已付款', pay_price: '19.90', order_price: '29.90', jtk_share_fee: '1.19',
            create_time: '2026-12-20 10:00:00', pay_time: '2026-12-20 10:01:00'
          }]
        }
      })
    };
  };
  const chan2 = await app.ctx.store.get('channels', 'jutuike');
  const orderSync = await jutuikeSync.syncOrders(app.ctx, { ...chan2, key: 'jutuike' }, { fetchImpl: orderFetch, nowMs: Date.now() });
  assert.equal(orderSync.created, 1, JSON.stringify(orderSync));
  assert.equal(orderSync.matched, 1);
  const order = (await app.ctx.store.findBy('orders', 'channelOrder', ['jutuike', orderSn]))[0];
  assert.ok(order, '应按 sid 自动建单');
  assert.equal(order.buyerId, userId);
  assert.equal(order.productId, productId);
  assert.equal(order.platform, '京东');
  assert.equal(order.status, 'paid');
  assert.equal(order.payAmountCents, 1990);
  assert.equal(order.netCCents, 119);

  await app.close();
});
