'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const { buildSignHeaders } = require('../src/http/signing');
const channelAdapters = require('../src/integrations/channelAdapters');
const channelSync = require('../src/integrations/channelSync');
const { findChannelDef, testChannel } = require('../src/domain/channels');

process.env.HTTP_LOG = '0';
process.env.JOBS_ENABLED = 'false';

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'cps-direct-ch-')); }

test('直连渠道真实测通：调用官方订单接口，成功/失败均如实返回', async () => {
  const def = findChannelDef('pdd');
  const cfg = { appKey: 'k_test', pId: 'p_test', appSecret: 'v1:aaa:bbb:ccc' };
  const okFetch = async (url, init) => {
    const body = new URLSearchParams(init.body);
    assert.equal(body.get('type'), 'pdd.ddk.order.list.increment.get');
    assert.equal(body.get('client_id'), 'k_test');
    assert.ok(body.get('sign'), '应携带 MD5 签名');
    return { ok: true, status: 200, text: async () => JSON.stringify({ order_list_get_response: { total_count: 0, order_list: [] } }) };
  };
  const ok = await testChannel(def, cfg, { live: true, isProd: true, secrets: { appSecret: 's_test' }, fetchImpl: okFetch, endpoint: 'https://mock.pdd.test/api/router' });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.mode, 'live');
  assert.equal(ok.status, 'connected');
  assert.ok(ok.items.some(i => i.item === '官方接口连通与签名校验' && i.ok));

  const failFetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ error_response: { error_code: 10019, message: 'client_id 无效' } }) });
  const fail = await testChannel(def, cfg, { live: true, isProd: true, secrets: { appSecret: 's_test' }, fetchImpl: failFetch, endpoint: 'https://mock.pdd.test/api/router' });
  assert.equal(fail.ok, false);
  assert.equal(fail.status, 'error');
  assert.match(fail.message, /client_id 无效/);

  // 未开启真实联调且在待接入状态 → 仅沙箱校验，不伪造 connected
  const taobaoDef = findChannelDef('taobao');
  const sandbox = await testChannel(taobaoDef, { appKey: 'k', pid: 'p', adzoneId: 'a', appSecret: 'v1:aaa:bbb:ccc' }, { live: false, isProd: false });
  assert.equal(sandbox.mode, 'sandbox');
  assert.equal(sandbox.status, 'pending');
});

test('直连渠道指定商品转链：拼多多 / 京东 / 淘宝 签名请求与结果解析', async () => {
  const pdd = channelAdapters.getAdapter('pdd');
  let pddBody = null;
  const pddRes = await pdd.generateLink.call(pdd, {
    config: { appKey: 'pdd_k', appSecret: 'pdd_s', pId: '1001' },
    product: { platformItemId: '990001', title: '测试商品' }, clickToken: 'ct_abc', endpoint: 'https://mock.pdd.test/api/router',
    fetchImpl: async (url, init) => {
      pddBody = new URLSearchParams(init.body);
      return {
        ok: true, status: 200, text: async () => JSON.stringify({
          goods_promotion_url_generate_response: {
            goods_promotion_url_list: [{
              we_app_info: { app_id: 'wx32540bd863b27570', page_path: 'pages/goods_detail/index?goods_id=990001' },
              mobile_short_url: 'https://mobile.yangkeduo.com/duo_coupon_landing.html?goods_id=990001'
            }]
          }
        })
      };
    }
  });
  assert.equal(pddBody.get('type'), 'pdd.ddk.goods.promotion.url.generate');
  assert.equal(pddBody.get('p_id'), '1001');
  assert.equal(pddBody.get('goods_id_list'), '["990001"]');
  assert.equal(pddBody.get('custom_parameters'), 'ct_abc');
  assert.ok(pddBody.get('sign'));
  assert.equal(pddRes.linkMode, 'mini_program');
  assert.equal(pddRes.weAppInfo.app_id, 'wx32540bd863b27570');

  const jd = channelAdapters.getAdapter('jd');
  let jdReq = null;
  const jdRes = await jd.generateLink.call(jd, {
    config: { appKey: 'jd_k', appSecret: 'jd_s', unionId: '2038979053', positionId: '12345' },
    product: { platformItemId: '100012043978', title: '京东测试商品' }, clickToken: 'ct_jd_1', endpoint: 'https://mock.jd.test/api',
    fetchImpl: async (url, init) => {
      jdReq = new URLSearchParams(init.body);
      return {
        ok: true, status: 200, text: async () => JSON.stringify({
          jd_union_open_promotion_bysubunionid_get_responce: {
            getResult: JSON.stringify({ code: 200, data: [{ clickURL: 'https://u.jd.com/abc', shortURL: 'https://u.jd.com/abc' }] })
          }
        })
      };
    }
  });
  assert.equal(jdReq.get('method'), 'jd.union.open.promotion.bysubunionid.get');
  const jdParam = JSON.parse(jdReq.get('360buy_param_json'));
  assert.equal(jdParam.promotionCodeReq.materialId, 'https://item.jd.com/100012043978.html');
  assert.ok(jdReq.get('sign'));
  assert.equal(jdRes.linkMode, 'h5');
  assert.equal(jdRes.url, 'https://u.jd.com/abc');

  const tb = channelAdapters.getAdapter('taobao');
  const tbMethods = [];
  const tbRes = await tb.generateLink.call(tb, {
    config: { appKey: 'tb_k', appSecret: 'tb_s', pid: 'mm_1_2_3', adzoneId: '116361400309' },
    product: { platformItemId: '654321', title: '淘宝测试商品' }, clickToken: 'ct_tb', endpoint: 'https://mock.tb.test/router/rest',
    fetchImpl: async (url, init) => {
      const body = new URLSearchParams(init.body);
      tbMethods.push(body.get('method'));
      assert.ok(body.get('sign'));
      if (body.get('method') === 'taobao.tbk.item.convert') {
        assert.equal(body.get('num_iids'), '654321');
        assert.equal(body.get('adzone_id'), '116361400309');
        return { ok: true, status: 200, text: async () => JSON.stringify({ tbk_item_convert_response: { results: { n_tbk_item: [{ click_url: 'https://s.click.taobao.com/xyz' }] } } }) };
      }
      assert.equal(body.get('method'), 'taobao.tbk.tpwd.create');
      assert.equal(body.get('url'), 'https://s.click.taobao.com/xyz');
      return { ok: true, status: 200, text: async () => JSON.stringify({ tbk_tpwd_create_response: { data: { model: JSON.stringify({ tpwd: '￥ABCD1234￥', short_url: 'https://s.click.taobao.com/xyz' }) } } }) };
    }
  });
  assert.deepEqual(tbMethods, ['taobao.tbk.item.convert', 'taobao.tbk.tpwd.create']);
  assert.equal(tbRes.linkMode, 'copy_code');
  assert.equal(tbRes.copyCode, '￥ABCD1234￥');
});

test('直连渠道商品同步：拼多多商品搜索 → 写入商品库并去重更新', async () => {
  const map = new Map();
  const store = {
    async get(col, id) { return map.get(`${col}:${id}`) || null; },
    async insert(col, id, doc) { map.set(`${col}:${id}`, { ...doc, _v: 1 }); return doc; },
    async update(col, id, patch) {
      const cur = map.get(`${col}:${id}`);
      map.set(`${col}:${id}`, { ...cur, ...patch, _v: (cur._v || 1) + 1 });
      return map.get(`${col}:${id}`);
    }
  };
  const ctx = { store, config: { fieldKey: 'x'.repeat(64) } };
  const channel = {
    key: 'pdd', name: '拼多多（多多进宝）', type: 'direct', status: 'connected',
    config: { appKey: 'k_pdd', appSecret: 's_pdd', pId: '1001' }
  };
  let seenBody = null;
  const fetchImpl = async (url, init) => {
    seenBody = new URLSearchParams(init.body);
    return {
      ok: true, status: 200, text: async () => JSON.stringify({
        goods_search_response: {
          total_count: 2,
          goods_list: [
            { goods_id: 990001, goods_name: '测试抽纸 24 包', min_group_price: 4590, min_normal_price: 5990, coupon_discount: 500, promotion_rate: 200, goods_thumbnail_url: 'https://img.test/a.jpg', sales_tip: '1万+' },
            { goods_id: 990002, goods_name: '测试饮料整箱', min_group_price: 2990, min_normal_price: 3590, coupon_discount: 0, promotion_rate: 100, sales_tip: '2000+' }
          ]
        }
      })
    };
  };
  const r1 = await channelSync.syncChannelProducts(ctx, channel, { fetchImpl, endpoint: 'https://mock.pdd.test/api/router', maxPages: 1 });
  assert.equal(seenBody.get('type'), 'pdd.ddk.goods.search');
  assert.equal(seenBody.get('client_id'), 'k_pdd');
  assert.ok(seenBody.get('sign'));
  assert.equal(r1.fetched, 2);
  assert.equal(r1.upserted, 2);
  const p1 = await store.get('products', 'pdd_990001');
  assert.ok(p1, '应写入商品库');
  assert.equal(p1.channelKey, 'pdd');
  assert.equal(p1.platformItemId, '990001');
  assert.equal(p1.priceCents, 4590);
  assert.equal(p1.commissionCents, undefined);
  assert.equal(p1.cGrossCents, 918, '4590 × 200‰ = 918 分');
  assert.equal(p1.status, 'active');
  assert.equal(p1.source, 'channel_sync');

  // 再次同步应更新而非重复插入
  const r2 = await channelSync.syncChannelProducts(ctx, channel, { fetchImpl, endpoint: 'https://mock.pdd.test/api/router', maxPages: 1 });
  assert.equal(r2.upserted, 2);
  const all = [...map.keys()].filter(k => k.startsWith('products:'));
  assert.equal(all.length, 2);
});

test('用户端商品转链：拼多多直连 API 生成小程序直达，上游报错时降级且附原因', async () => {
  const app = await createApp({
    NODE_ENV: 'test', DB_DRIVER: 'file', DATA_DIR: tmpDir(), HOST: '127.0.0.1', PORT: '0',
    APP_SECRET: 'test-app-secret-0123456789abcdef', SEED_ADMIN_USERNAME: 'admin', SEED_ADMIN_PASSWORD: '123456',
    REQUIRE_SIGNED_WRITES: 'true', COOKIE_SECURE: 'false',
    RATE_LIMIT_GLOBAL: '200000', RATE_LIMIT_LOGIN: '2000', RATE_LIMIT_USER_WRITE: '50000', RATE_LIMIT_ADMIN_WRITE: '50000',
    RATE_LIMIT_ORDER_PLACE: '5000', RATE_LIMIT_EXCHANGE: '5000', RATE_LIMIT_WITHDRAW: '5000', RATE_LIMIT_REFUND: '5000'
  });
  const addr = await app.listen(0, '127.0.0.1');
  try {
    const loginRes = await fetch(addr.url + '/api/auth/wx-login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'direct_link_user', agreed: true, nickname: '直连转链用户' })
    });
    const login = await loginRes.json();
    assert.equal(loginRes.status, 200, JSON.stringify(login));
    const now = Date.now();
    await app.ctx.store.insert('products', 'p_pdd_link', {
      id: 'p_pdd_link', scene: 'ec', platform: '拼多多', channelKey: 'pdd', channelType: 'direct',
      title: '拼多多测试商品', spec: '500ml', priceCents: 1990, origPriceCents: 2590, couponCents: 0,
      cGrossCents: 200, feeRateBps: 0, netCCents: 200, status: 'active', platformItemId: '990001',
      createdAt: now, updatedAt: now
    });
    const postLink = async () => {
      const raw = '{}';
      const headers = {
        'Content-Type': 'application/json', Authorization: `Bearer ${login.token}`,
        ...buildSignHeaders(login.csrfToken, 'POST', '/api/products/p_pdd_link/link', raw)
      };
      const res = await fetch(addr.url + '/api/products/p_pdd_link/link', { method: 'POST', headers, body: raw });
      const data = await res.json().catch(() => null);
      assert.equal(res.status, 200, JSON.stringify(data));
      return data;
    };

    let seenType = '';
    let seenPid = 'x';
    app.ctx.fetchImpl = async (url, init) => {
      const body = new URLSearchParams(init.body);
      seenType = body.get('type');
      seenPid = body.get('p_id');
      return {
        ok: true, status: 200, text: async () => JSON.stringify({
          goods_promotion_url_generate_response: {
            goods_promotion_url_list: [{
              we_app_info: { app_id: 'wx32540bd863b27570', page_path: 'pages/goods_detail/index?goods_id=990001' },
              mobile_short_url: 'https://mobile.yangkeduo.com/duo_coupon_landing.html?goods_id=990001'
            }]
          }
        })
      };
    };
    const linked = await postLink();
    assert.equal(seenType, 'pdd.ddk.goods.promotion.url.generate');
    assert.equal(seenPid, 'demo_pid_1001', '应使用服务端解密的渠道 pId');
    assert.equal(linked.linkMode, 'mini_program');
    assert.equal(linked.exact, true);
    assert.equal(linked.source, 'pdd_api');
    assert.equal(linked.miniPath, 'pages/goods_detail/index?goods_id=990001');

    app.ctx.fetchImpl = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ error_response: { error_code: 50001, message: 'p_id 不存在' } }) });
    const fallback = await postLink();
    assert.equal(fallback.linkMode, 'generic');
    assert.match(fallback.fallbackReason, /p_id 不存在/);
  } finally {
    await app.close();
  }
});
