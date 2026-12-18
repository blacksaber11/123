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

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'cps-deeplink-')); }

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

function productDoc(extra = {}) {
  const now = Date.now();
  return {
    scene: 'waimai', platform: '美团', channelKey: 'meituan', channelType: 'direct',
    title: '测试外卖套餐', spec: '双人餐', priceCents: 3990, origPriceCents: 6800, couponCents: 0,
    cGrossCents: 300, feeRateBps: 1000, netCCents: 270, status: 'active',
    createdAt: now, updatedAt: now, ...extra
  };
}

test('商品镜像直达：运营绑定 appId+path / 美团动态转链 / 聚推客活动 / 通用券降级', async () => {
  const app = await createApp({
    NODE_ENV: 'test', DB_DRIVER: 'file', DATA_DIR: tmpDir(), HOST: '127.0.0.1', PORT: '0',
    APP_SECRET: 'test-app-secret-0123456789abcdef', SEED_ADMIN_USERNAME: 'admin', SEED_ADMIN_PASSWORD: '123456',
    REQUIRE_SIGNED_WRITES: 'true', COOKIE_SECURE: 'false',
    RATE_LIMIT_GLOBAL: '200000', RATE_LIMIT_LOGIN: '2000', RATE_LIMIT_USER_WRITE: '50000', RATE_LIMIT_ADMIN_WRITE: '50000',
    RATE_LIMIT_ORDER_PLACE: '5000', RATE_LIMIT_EXCHANGE: '5000', RATE_LIMIT_WITHDRAW: '5000', RATE_LIMIT_REFUND: '5000'
  });
  const addr = await app.listen(0, '127.0.0.1');
  const req = makeReq(addr.url);

  const login = await req('POST', '/api/auth/wx-login', { body: { code: 'dl_user_1', agreed: true, nickname: '直达测试用户' }, sign: false });
  assert.equal(login.status, 200, login.text);
  const user = { token: login.data.token, csrf: login.data.csrfToken, user: login.data.user };
  async function userCall(method, urlPath, body) {
    return req(method, urlPath, { token: user.token, csrf: user.csrf, body, sign: method !== 'GET' });
  }
  async function adminCall(method, urlPath, body) {
    return req(method, urlPath, { token: admin.token, csrf: admin.csrf, body, sign: method !== 'GET' });
  }

  const now = Date.now();
  // 1) 运营绑定镜像目标：appId + 指定套餐路径 + H5 兜底
  await app.ctx.store.insert('products', 'p_mirror', productDoc({
    id: 'p_mirror', title: '美团外卖 双人套餐（镜像）',
    mirrorAppId: 'wx1234567890abcdef',
    mirrorPath: '/pages/food/index?sku=SKU-001&storeId=S1',
    mirrorH5Url: 'https://example.test/meituan/item/SKU-001'
  }));

  let r = await userCall('POST', '/api/products/p_mirror/link', {});
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.linkMode, 'mini_program');
  assert.equal(r.data.generic, false);
  assert.equal(r.data.exact, true);
  assert.equal(r.data.targetAppId, 'wx1234567890abcdef');
  assert.equal(r.data.miniPath, 'pages/food/index?sku=SKU-001&storeId=S1');
  assert.equal(r.data.miniProgram.path, 'pages/food/index?sku=SKU-001&storeId=S1');
  assert.equal(r.data.fallbackUrl, 'https://example.test/meituan/item/SKU-001');
  assert.ok(r.data.clickToken, '应写入归因 clickToken');
  const click1 = await app.ctx.store.get('click_logs', r.data.clickToken);
  assert.ok(click1);
  assert.equal(click1.userId, user.user.id);
  assert.equal(click1.productId, 'p_mirror');

  // 2) 美团联盟动态转链：productViewSign + linkType=4 → 小程序路径
  await app.ctx.store.insert('products', 'p_mt', productDoc({
    id: 'p_mt', title: '美团外卖 动态直达套餐',
    productViewSign: 'PVS-MT-001', mirrorPlatform: 1, mirrorBizLine: 5, mirrorLinkType: 4
  }));
  const meituanCalls = [];
  app.ctx.meituanClient = {
    getReferralLink: async (opts) => {
      meituanCalls.push(opts);
      return { data: { linkType: 4, link: '/pages/food/index?sku=MT-001', wxAppId: 'wx1234567890abcdef' } };
    }
  };
  r = await userCall('POST', '/api/products/p_mt/link', {});
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.linkMode, 'mini_program');
  assert.equal(r.data.exact, true);
  assert.equal(r.data.targetAppId, 'wx1234567890abcdef');
  assert.equal(r.data.miniPath, 'pages/food/index?sku=MT-001');
  assert.equal(r.data.source, 'meituan_api');
  assert.equal(meituanCalls.length, 1);
  assert.equal(meituanCalls[0].productViewSign, 'PVS-MT-001');
  assert.equal(meituanCalls[0].platform, 1);
  assert.equal(meituanCalls[0].bizLine, 5);
  assert.equal(meituanCalls[0].linkType, 4);
  assert.equal(meituanCalls[0].appKey, 'demo_meituan_appkey', '服务端应解密渠道 appKey');
  assert.equal(meituanCalls[0].secret, 'demo_meituan_secret', '服务端应解密渠道 secret');
  assert.equal(meituanCalls[0].sid, 'demo_sid_2001');

  // 2b) 美团只返回 H5 → 明确为 h5 模式，不伪造小程序直达
  app.ctx.meituanClient = {
    getReferralLink: async () => ({ data: { linkType: 1, link: 'https://i.meituan.com/awp/redirect?item=MT-001' } })
  };
  r = await userCall('POST', '/api/products/p_mt/link', {});
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.linkMode, 'h5');
  assert.equal(r.data.exact, true);
  assert.equal(r.data.url, 'https://i.meituan.com/awp/redirect?item=MT-001');
  assert.equal(r.data.miniProgram, null);

  // 2c) 美团上游报错 → 明确降级通用券并附原因
  app.ctx.meituanClient = {
    getReferralLink: async () => { throw new Error('美团联盟转链失败：供应商未签约'); }
  };
  r = await userCall('POST', '/api/products/p_mt/link', {});
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.linkMode, 'generic');
  assert.equal(r.data.generic, true);
  assert.match(r.data.fallbackReason, /供应商未签约/);
  assert.match(r.data.message, /降级为平台通用优惠券/);

  // 3) 聚推客活动：按 we_app_info 返回小程序页；无 we_app_info 则为 H5 活动页且 exact=false
  await app.ctx.store.insert('activities', 'jutuike_998', {
    id: 'jutuike_998', title: '测试聚推客活动', scene: 'ec', type: 'coupon', faceValue: 0,
    rules: '测试规则', beanRule: '按商品页展示为准', status: 'online', source: 'jutuike',
    channelKey: 'jutuike', platform: '聚推客', actId: 998, createdAt: now, updatedAt: now
  });
  const { ensureActivityProduct } = require('../src/services/activityLinks');
  await ensureActivityProduct(app.ctx.store, await app.ctx.store.get('activities', 'jutuike_998'), { actId: 998 });
  const jtCalls = [];
  app.ctx.jutuikeClient = {
    generateLink: async ({ sid, actId }) => {
      jtCalls.push({ sid, actId });
      return {
        h5: `https://example.test/union/act?sid=${sid}&act_id=${actId}`,
        we_app_info: { app_id: 'wxabcdef1234567890', page_path: 'pages/act/index?act_id=998' }
      };
    }
  };
  r = await userCall('POST', '/api/products/jutuike_998/link', {});
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.linkMode, 'mini_program');
  assert.equal(r.data.exact, false);
  assert.equal(r.data.targetAppId, 'wxabcdef1234567890');
  assert.equal(r.data.miniPath, 'pages/act/index?act_id=998');
  assert.equal(r.data.url, r.data.fallbackUrl);
  const clickJt = await app.ctx.store.get('click_logs', r.data.clickToken);
  assert.ok(clickJt && clickJt.actId === 998);

  app.ctx.jutuikeClient = {
    generateLink: async ({ sid, actId }) => ({ h5: `https://example.test/union/act?sid=${sid}&act_id=${actId}` })
  };
  r = await userCall('POST', '/api/products/jutuike_998/link', {});
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.linkMode, 'h5');
  assert.equal(r.data.exact, false);
  assert.equal(r.data.miniProgram, null);
  assert.match(r.data.note, /非指定商品直达/);

  // 4) 无直达能力的商品 → 通用优惠券明确降级，且必须给出可执行下一步（复制商品名 / 平台入口）
  await app.ctx.store.insert('products', 'p_generic', productDoc({ id: 'p_generic', title: '无直达能力商品', brand: '测试品牌' }));
  r = await userCall('POST', '/api/products/p_generic/link', {});
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.linkMode, 'generic');
  assert.equal(r.data.generic, true);
  assert.equal(r.data.exact, false);
  assert.ok(r.data.clickToken);
  assert.equal(r.data.actionType, 'copy_search');
  assert.ok(r.data.actionLabel);
  assert.match(r.data.copyText, /无直达能力商品/);
  assert.equal(r.data.entryUrl, 'https://m.meituan.com/');
  const clickGeneric = await app.ctx.store.get('click_logs', r.data.clickToken);
  assert.ok(clickGeneric && clickGeneric.productId === 'p_generic');

  // 4b) 无直达但同场景有可转链活动 → 降级为真实活动链接，而不是死路
  await app.ctx.store.insert('activities', 'jutuike_997', {
    id: 'jutuike_997', title: '电影票活动兜底', scene: 'movie', type: 'coupon', faceValue: 0,
    rules: '测试规则', beanRule: '按商品页展示为准', status: 'online', source: 'jutuike',
    channelKey: 'jutuike', platform: '聚推客', actId: 997, createdAt: now, updatedAt: now
  });
  await app.ctx.store.insert('products', 'p_movie_fb', productDoc({
    id: 'p_movie_fb', scene: 'movie', platform: '合作平台', channelKey: 'jutuike', channelType: 'aggregator',
    title: '电影通兑券（无直达）'
  }));
  app.ctx.jutuikeClient = {
    generateLink: async ({ sid, actId }) => ({
      h5: `https://example.test/union/act?sid=${sid}&act_id=${actId}`,
      we_app_info: { app_id: 'wxabcdef1234567890', page_path: 'pages/act/index?act_id=997' }
    })
  };
  r = await userCall('POST', '/api/products/p_movie_fb/link', {});
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.generic, true);
  assert.equal(r.data.exact, false);
  assert.equal(r.data.actionType, 'activity');
  assert.equal(r.data.source, 'activity_fallback');
  assert.equal(r.data.activityId, 'jutuike_997');
  assert.equal(r.data.linkMode, 'mini_program');
  assert.ok(r.data.miniProgram && r.data.actionLabel.includes('电影票活动兜底'));

  // 4c) 淘宝 / 天猫：不跳转，只复制淘口令（渠道未测通也可生成复制动作）
  await app.ctx.store.insert('products', 'p_tb', productDoc({
    id: 'p_tb', scene: 'ec', platform: '淘宝', channelKey: 'taobao', channelType: 'direct',
    title: '淘宝测试商品', spec: '测试规格', copyCode: '￥AbCdEf123456￥'
  }));
  r = await userCall('POST', '/api/products/p_tb/link', {});
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.linkMode, 'copy_code');
  assert.equal(r.data.actionType, 'copy_code');
  assert.equal(r.data.copyCode, '￥AbCdEf123456￥');
  assert.equal(r.data.copyText, '￥AbCdEf123456￥');
  assert.match(r.data.actionLabel, /淘口令/);
  assert.ok(!r.data.url && !r.data.miniProgram, '淘宝不应返回跳转链接');
  r = await req('GET', '/api/products/p_tb');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.linkCapability, 'copy_code');
  assert.equal(r.data.actionType, 'copy_code');
  assert.match(r.data.capabilityLabel, /淘口令/);

  // 5) 中台保存镜像字段 + 非法 AppID 校验
  const adminLogin = await req('POST', '/api/admin/auth/login', { body: { username: 'admin', password: '123456' }, sign: false });
  assert.equal(adminLogin.status, 200, adminLogin.text);
  const admin = { token: adminLogin.data.token, csrf: adminLogin.data.csrfToken };
  r = await adminCall('PUT', '/api/admin/products/p_generic', {
    mirrorAppId: 'wx1234567890abcdef',
    mirrorPath: '/pages/pkg/index?pkg=PKG-9',
    mirrorH5Url: 'https://example.test/pkg/PKG-9',
    productViewSign: 'PVS-9',
    mirrorPlatform: 2,
    mirrorBizLine: 1,
    mirrorLinkType: 4
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.mirrorAppId, 'wx1234567890abcdef');
  assert.equal(r.data.mirrorPath, 'pages/pkg/index?pkg=PKG-9');
  assert.equal(r.data.mirrorPlatform, 2);
  assert.equal(r.data.productViewSign, 'PVS-9');

  r = await adminCall('PUT', '/api/admin/products/p_generic', { mirrorAppId: 'wxbad' });
  assert.equal(r.status, 400, r.text);
  assert.match(r.text, /AppID/);

  // 中台更新后用户端立刻拿到绑定的小程序直达
  r = await userCall('POST', '/api/products/p_generic/link', {});
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.linkMode, 'mini_program');
  assert.equal(r.data.targetAppId, 'wx1234567890abcdef');
  assert.equal(r.data.miniPath, 'pages/pkg/index?pkg=PKG-9');

  // 6) 公开商品视图带 linkCapability，便于前端展示直达能力
  r = await req('GET', '/api/products/p_mirror');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.linkMode, 'direct');
  assert.equal(r.data.linkCapability, 'mini_program');
  r = await req('GET', '/api/products/p_generic');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.linkCapability, 'mini_program'); // 上一步刚绑定镜像

  await app.close();
});
