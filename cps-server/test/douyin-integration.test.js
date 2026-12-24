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

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'cps-douyin-')); }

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

function jsonRes(payload, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => payload };
}

test('抖音接入：抖音电商（精选联盟）+ 抖音团购商品同步、口令转链、订单按 sid 归因', async () => {
  const app = await createApp({
    NODE_ENV: 'test', DB_DRIVER: 'file', DATA_DIR: tmpDir(), HOST: '127.0.0.1', PORT: '0',
    APP_SECRET: 'test-app-secret-0123456789abcdef', SEED_ADMIN_USERNAME: 'admin', SEED_ADMIN_PASSWORD: '123456',
    REQUIRE_SIGNED_WRITES: 'true', COOKIE_SECURE: 'false', LIVE_CHANNEL_CALLS: 'true',
    RATE_LIMIT_GLOBAL: '200000', RATE_LIMIT_LOGIN: '2000', RATE_LIMIT_USER_WRITE: '50000', RATE_LIMIT_ADMIN_WRITE: '50000',
    RATE_LIMIT_ORDER_PLACE: '5000', RATE_LIMIT_EXCHANGE: '5000', RATE_LIMIT_WITHDRAW: '5000', RATE_LIMIT_REFUND: '5000'
  });
  const addr = await app.listen(0, '127.0.0.1');
  const req = makeReq(addr.url);
  try {
  const ch = await app.ctx.store.get('channels', 'jutuike');
  assert.ok(ch, 'jutuike 渠道应存在');
  await app.ctx.store.update('channels', 'jutuike', {
    status: 'connected',
    config: Object.assign({}, ch.config || {}, { enterpriseAccount: '490068', pubId: '490068', sid: 'suanli' }),
    updatedAt: Date.now()
  }, { expectedVersion: ch._v });
  const channel = await app.ctx.store.get('channels', 'jutuike');

  // 1) 抖音电商商品同步（dyfx product_category / product_search）
  const ecGoodsId = '3455938529937469044';
  const ecFetch = async (url) => {
    const u = new URL(url);
    if (u.pathname === '/dyfx/product_category') {
      return jsonRes({ code: 1, msg: 'success', data: [{ id: 20018, name: '零食/坚果/特产', level: 1 }] });
    }
    if (u.pathname === '/dyfx/product_search') {
      const page = Number(u.searchParams.get('page'));
      const items = page === 1 ? [{
        product_id: ecGoodsId, title: '麻辣牛肉干 200g', price: 2990, coupon_price: 1990,
        cos_fee: 450, cos_ratio: 15, sales: 14414784, cover: 'http://p9-aio.ecombdimg.com/obj/test.jpg',
        shop_name: '佳仙食品旗舰店', first_cid: 20018, detail_url: 'https://haohuo.jinritemai.com/views/product/item2?id=' + ecGoodsId
      }] : [];
      return jsonRes({ code: 1, msg: 'success', total_results: 1, data: items });
    }
    return jsonRes({ code: 0, msg: 'unknown' }, 404);
  };
  const ecSync = await jutuikeSync.syncDouyinEcommerce(app.ctx, { ...channel, key: 'jutuike' }, { pagesPerCat: 1, fetchImpl: ecFetch });
  assert.equal(ecSync.upserted, 1, JSON.stringify(ecSync));
  const ecId = jutuikeSync.ecProductId('douyin', ecGoodsId);
  const ecProduct = await app.ctx.store.get('products', ecId);
  assert.ok(ecProduct, '抖音电商商品应写入目录');
  assert.equal(ecProduct.scene, 'ec');
  assert.equal(ecProduct.platform, '抖音');
  assert.equal(ecProduct.goodsSource, 'douyin');
  assert.equal(ecProduct.channelKey, 'jutuike');
  assert.equal(ecProduct.priceCents, 1990);
  assert.equal(ecProduct.origPriceCents, 2990);
  assert.equal(ecProduct.netCCents, 450);
  assert.equal(ecProduct.category, '零食/坚果/特产');
  assert.equal(ecProduct.imageUrl.startsWith('https://'), true);

  // 2) 抖音团购商品同步（douyin/search_product_list）
  const localId = '1794113188887579';
  const localFetch = async (url, init) => {
    const u = new URL(url);
    if (u.pathname !== '/douyin/search_product_list') return jsonRes({ code: 0 }, 404);
    const body = String((init && init.body) || '');
    assert.ok(body.includes('city_code=320100'), '抖音团购同步必须带城市编码');
    // 第一页带游标，第二页结束
    const isSecond = String(global.__douyinLocalCall = (global.__douyinLocalCall || 0) + 1) !== '1';
    if (isSecond) return jsonRes({ code: 1, msg: 'success', data: { cursor: '', has_more: false, product_list: [] } });
    return jsonRes({
      code: 1, msg: 'success',
      data: {
        cursor: '103', has_more: true,
        product_list: [{
          id: localId, name: '超值凉皮夹馍双人餐', type: 1,
          product_img: { url_list: ['https://p3-sign.douyinpic.com/test.jpg'] },
          price: 290, origin_price: 500, commission_rate: 500, commission_amount: 180,
          first_category: { id: 1000000, name: '美食' },
          second_category: { id: 1017000, name: '快餐小吃' },
          third_category: { id: 1017001, name: '快餐' },
          nearest_poi: { name: '魏家凉皮(十里河店)', poi_id: 1 },
          poi_count: 20, dy_h5_url: 'https://life.scsjsd.com/falcon/poi_mwa/trade_detail?activity_id=' + localId,
          sold_info: { blurred_sold_count: '3000+' }, sale_tags: ['免预约', '随时退·过期退']
        }]
      }
    });
  };
  global.__douyinLocalCall = 0;
  const localSync = await jutuikeSync.syncDouyinLocal(app.ctx, { ...channel, key: 'jutuike' }, { pagesPerCity: 2, fetchImpl: localFetch });
  assert.equal(localSync.upserted, 1, JSON.stringify(localSync));
  const localProducts = await app.ctx.store.list('products', p => p && p.goodsSource === 'douyin_local');
  const localProduct = localProducts[0];
  assert.ok(localProduct, '抖音团购商品应写入目录');
  assert.equal(localProduct.scene, 'groupbuy');
  assert.equal(localProduct.platform, '抖音团购');
  assert.equal(localProduct.channelKey, 'jutuike');
  assert.equal(localProduct.category, '美食');
  assert.equal(localProduct.brand, '魏家凉皮');
  assert.equal(localProduct.priceCents, 290);
  assert.equal(localProduct.origPriceCents, 500);
  assert.equal(localProduct.netCCents, 180);
  assert.equal(localProduct.availablePoiNum, 20);
  assert.equal(localProduct.sold, 3000);

  // 用户端商品视图：抖音团购必须展示真实平台名（不能落成内部平台统称），文案为抖音口令
  const localView = await req('GET', `/api/products/${encodeURIComponent(localProduct.id)}`, { sign: false });
  assert.equal(localView.status, 200, localView.text);
  assert.equal(localView.data.platform, '抖音团购');
  assert.ok(/抖音口令/.test(localView.data.actionLabel || ''), '抖音团购商品应提示复制抖音口令');
  const ecView = await req('GET', `/api/products/${encodeURIComponent(ecId)}`, { sign: false });
  assert.equal(ecView.status, 200, ecView.text);
  assert.equal(ecView.data.platform, '抖音');
  assert.ok(/抖音口令/.test(ecView.data.actionLabel || ''), '抖音电商商品应提示复制抖音口令');

  // 3) 口令转链：抖音电商 / 抖音团购
  const login = await req('POST', '/api/auth/wx-login', { body: { code: 'douyin_user_1', agreed: true, nickname: '抖音买家' }, sign: false });
  assert.equal(login.status, 200, login.text);
  const token = login.data.token; const csrf = login.data.csrfToken; const userId = login.data.user.id;

  const convertEcCalls = [];
  const convertLocalCalls = [];
  app.ctx.jutuikeClient = {
    convertDouyinEcGoods: async ({ pubId, goodsId, sid }) => {
      convertEcCalls.push({ pubId, goodsId, sid });
      return { dy_password: '抖音口令-EC-' + sid, dy_deeplink: 'snssdk1128://ec_goods_detail/?promotion_id=1' };
    },
    convertDouyinLocalProduct: async ({ productId, sid }) => {
      convertLocalCalls.push({ productId, sid });
      return { dy_password: '抖音口令-团购-' + sid, share_link: 'https://life.scsjsd.com/share?activity_id=' + productId };
    }
  };

  const ecLink = await req('POST', `/api/products/${encodeURIComponent(ecId)}/link`, { token, csrf, body: { platform: '抖音' } });
  assert.equal(ecLink.status, 200, ecLink.text);
  assert.equal(ecLink.data.linkMode, 'copy_code');
  assert.ok(ecLink.data.copyCode.includes('抖音口令-EC-'));
  assert.ok(/抖音口令/.test(ecLink.data.copyLabel), '抖音电商应使用抖音口令文案');
  assert.equal(convertEcCalls.length, 1);
  assert.equal(convertEcCalls[0].pubId, '490068');
  assert.equal(convertEcCalls[0].goodsId, ecGoodsId);

  const localLink = await req('POST', `/api/products/${encodeURIComponent(localProduct.id)}/link`, { token, csrf, body: {} });
  assert.equal(localLink.status, 200, localLink.text);
  assert.equal(localLink.data.linkMode, 'copy_code');
  assert.ok(localLink.data.copyCode.includes('抖音口令-团购-'));
  assert.ok(localLink.data.actionLabel.includes('抖音'), '抖音团购按钮应为抖音口令文案');
  assert.equal(convertLocalCalls.length, 1);
  assert.equal(convertLocalCalls[0].productId, localId);
  const localSid = convertLocalCalls[0].sid;
  const click = await app.ctx.store.get('click_logs', localSid);
  assert.ok(click && click.userId === userId && click.productId === localProduct.id, '抖音团购点击应按 sid 落 click_log');

  // 4) 抖音本地生活订单回流：按 sid 归因建单、写回实际佣金、已核销已结算 → 入账
  const orderSn = '800003121247767040213391909';
  const orderFetch = async (url) => {
    const u = new URL(url);
    if (u.pathname === '/union/orders') {
      return jsonRes({ code: 1, msg: '【success】', data: { total: 0, per_page: 100, current_page: 1, last_page: 1, data: [] } });
    }
    if (u.pathname === '/douyin/life_orders') {
      return jsonRes({
        code: 1, msg: '【success】',
        data: {
          total: 1, per_page: 20, current_page: 1, last_page: 1,
          data: [{
            item_order_id: orderSn, root_order_id: 'R1', sid: localSid, jtk_share_rate: '0.620',
            jtk_share_fee: '1.80', product_name: '超值凉皮夹馍双人餐', pay_amount: '2.90',
            pay_time: '2026-12-20 10:00:00', update_time: '2026-12-20 10:05:00',
            status: 3, payoff: 1, payoff_time: '2026-12-20 10:06:00'
          }]
        }
      });
    }
    return jsonRes({ code: 0 }, 404);
  };
  const chan2 = await app.ctx.store.get('channels', 'jutuike');
  const orderSync = await jutuikeSync.syncOrders(app.ctx, { ...chan2, key: 'jutuike' }, { fetchImpl: orderFetch, nowMs: Date.now(), maxWindows: 1 });
  assert.equal(orderSync.created, 1, JSON.stringify(orderSync));
  assert.deepEqual(orderSync.douyinErrors, []);
  const order = (await app.ctx.store.findBy('orders', 'channelOrder', ['jutuike', orderSn]))[0];
  assert.ok(order, '抖音团购订单应按 sid 自动建单');
  assert.equal(order.buyerId, userId);
  assert.equal(order.productId, localProduct.id);
  assert.equal(order.platform, '抖音团购');
  assert.equal(order.payAmountCents, 290);
  assert.equal(order.netCCents, 180, '订单结算基数应为抖音团购实际佣金');
  assert.ok(['pending_review', 'credited', 'completed'].includes(order.status), '订单应进入待结算或已入账: ' + order.status);
  } finally {
    await app.close();
  }
});

test('抖音未开通权限：接口空返回时不清空旧目录并给出提示', async () => {
  const app = await createApp({
    NODE_ENV: 'test', DB_DRIVER: 'file', DATA_DIR: tmpDir(), HOST: '127.0.0.1', PORT: '0',
    APP_SECRET: 'test-app-secret-0123456789abcdef', SEED_ADMIN_USERNAME: 'admin', SEED_ADMIN_PASSWORD: '123456',
    REQUIRE_SIGNED_WRITES: 'true', COOKIE_SECURE: 'false', LIVE_CHANNEL_CALLS: 'true',
    RATE_LIMIT_GLOBAL: '200000', RATE_LIMIT_LOGIN: '2000', RATE_LIMIT_USER_WRITE: '50000', RATE_LIMIT_ADMIN_WRITE: '50000'
  });
  await app.listen(0, '127.0.0.1');
  const ch = await app.ctx.store.get('channels', 'jutuike');
  await app.ctx.store.update('channels', 'jutuike', {
    status: 'connected',
    config: Object.assign({}, ch.config || {}, { enterpriseAccount: '490068', pubId: '490068' }),
    updatedAt: Date.now()
  }, { expectedVersion: ch._v });
  const channel = await app.ctx.store.get('channels', 'jutuike');
  const emptyFetch = async (url) => {
    const u = new URL(url);
    if (u.pathname.startsWith('/dyfx/')) {
      // 模拟聚推客未开通抖音精选联盟权限：HTTP 200 空响应体
      return { ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected end of JSON input'); } };
    }
    if (u.pathname === '/douyin/search_product_list') return jsonRes({ code: 1, msg: '【success】', data: null });
    return jsonRes({ code: 0 }, 404);
  };
  const res = await jutuikeSync.syncDouyin(app.ctx, { ...channel, key: 'jutuike' }, { fetchImpl: emptyFetch });
  assert.equal(res.upserted, 0);
  assert.ok(res.errors.length >= 1, '应返回未开通权限提示');
  assert.ok(res.ecommerce.permissionDenied === true, '抖音电商应标记权限疑似未开通');
  assert.ok(/未开通|暂无/.test(res.errors.join('；')));
  await app.close();
});
