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

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'cps-activity-brand-')); }

test('大牌点餐活动转链：品牌名小程序兜底 / we_app_info 异常回退 h5/copy_code / 上游异常兜底', async () => {
  const app = await createApp({
    NODE_ENV: 'test', DB_DRIVER: 'file', DATA_DIR: tmpDir(), HOST: '127.0.0.1', PORT: '0',
    APP_SECRET: 'test-app-secret-0123456789abcdef', SEED_ADMIN_USERNAME: 'admin', SEED_ADMIN_PASSWORD: '123456',
    REQUIRE_SIGNED_WRITES: 'true', COOKIE_SECURE: 'false',
    RATE_LIMIT_GLOBAL: '200000', RATE_LIMIT_LOGIN: '2000', RATE_LIMIT_USER_WRITE: '50000', RATE_LIMIT_ADMIN_WRITE: '50000',
    RATE_LIMIT_ORDER_PLACE: '5000', RATE_LIMIT_EXCHANGE: '5000', RATE_LIMIT_WITHDRAW: '5000', RATE_LIMIT_REFUND: '5000'
  });
  const addr = await app.listen(0, '127.0.0.1');
  const req = async (method, urlPath, { token, csrf, body } = {}) => {
    const headers = {};
    const raw = body !== undefined ? JSON.stringify(body) : '';
    if (raw) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    if (token && csrf && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      Object.assign(headers, buildSignHeaders(csrf, method, urlPath.split('?')[0], raw));
    }
    const res = await fetch(addr.url + urlPath, { method, headers, body: raw || undefined });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { /* ignore */ }
    return { status: res.status, data, text };
  };
  try {
    await app.ctx.store.update('channels', 'jutuike', { status: 'connected', guideOnly: false });
    const login = await req('POST', '/api/auth/wx-login', { body: { code: 'brand_user_1', agreed: true, nickname: '品牌活动测试' } });
    assert.equal(login.status, 200, login.text);
    const token = login.data.token;
    const csrf = login.data.csrfToken;
    const call = (actId, city) => req('POST', `/api/activities/${actId}/link`, { token, csrf, body: { city } });
    const now = Date.now();
    const baseActivity = {
      scene: 'groupbuy', type: 'coupon', faceValue: 0, rules: '以活动页为准', beanRule: '按活动页展示为准',
      status: 'online', source: 'jutuike', channelKey: 'jutuike', platform: '合作平台', createdAt: now, updatedAt: now
    };
    await app.ctx.store.insert('activities', 'jutuike_16', {
      ...baseActivity, id: 'jutuike_16', title: '肯德基在线点单优惠', actId: 16
    });
    await app.ctx.store.insert('activities', 'jutuike_38', {
      ...baseActivity, id: 'jutuike_38', title: '通用品牌优惠券活动', actId: 38
    });

    const jtCalls = [];
    const setGenerator = (fn) => {
      app.ctx.jutuikeClient = {
        generateLink: async ({ sid, actId }) => {
          const call = { sid, actId, order: jtCalls.length + 1 };
          jtCalls.push(call);
          return fn(call);
        }
      };
    };

    // 1) 品牌活动只有 H5（无 we_app_info）→ 品牌点餐小程序兜底，跨城不失效
    setGenerator(({ sid, actId }) => ({ h5: `https://example.test/brand/act?sid=${sid}&act_id=${actId}` }));
    let r = await call('jutuike_16', '南京市');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.linkMode, 'mini_program');
    assert.equal(r.data.targetAppId, 'wx89752980e795bfde');
    assert.equal(r.data.actionType, 'direct');
    assert.equal(r.data.city, '南京市');
    assert.equal(jtCalls.length, 1, '每次应重新请求上游，不缓存旧链接');
    r = await call('jutuike_16', '北京市');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.linkMode, 'mini_program');
    assert.equal(r.data.targetAppId, 'wx89752980e795bfde');
    assert.equal(r.data.city, '北京市');
    assert.equal(jtCalls.length, 2, '跨城应重新转链，不能沿用旧城市缓存');

    // 2) we_app_info 缺 path → 回退真实 H5（附可复制链接），不返回不可用小程序
    setGenerator(({ sid, actId }) => ({
      h5: `https://example.test/brand/fallback?sid=${sid}&act_id=${actId}`,
      we_app_info: { app_id: 'wx89752980e795bfde' }
    }));
    r = await call('jutuike_16', '上海市');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.linkMode, 'h5');
    assert.equal(r.data.actionType, 'h5');
    assert.equal(r.data.targetAppId, null);
    assert.equal(r.data.miniProgram, null);
    assert.match(r.data.url, /fallback\?sid=/);
    assert.equal(r.data.copyCode, r.data.url, 'H5 回退应支持复制链接');
    assert.match(r.data.copyLabel, /复制/);

    // 3) 上游 appId 不在白名单 → 回退 H5，不把非法 appId 下发给小程序
    setGenerator(({ sid, actId }) => ({
      h5: `https://example.test/brand/notallowed?sid=${sid}&act_id=${actId}`,
      we_app_info: { app_id: 'wx1234567890abcdef', page_path: 'pages/act/index' }
    }));
    r = await call('jutuike_16', '广州市');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.linkMode, 'h5');
    assert.equal(r.data.targetAppId, null);
    assert.equal(r.data.miniProgram, null);
    assert.match(r.data.copyCode, /notallowed\?sid=/);

    // 4) 白名单 appId + 完整 path 仍正常小程序直达，path 不被改写
    setGenerator(({ sid, actId }) => ({
      h5: `https://example.test/brand/ok?sid=${sid}&act_id=${actId}`,
      we_app_info: { app_id: 'wx89752980e795bfde', page_path: 'pages/act/index?act_id=16' }
    }));
    r = await call('jutuike_16', '深圳市');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.linkMode, 'mini_program');
    assert.equal(r.data.miniPath, 'pages/act/index?act_id=16');

    // 5) 上游异常 → 品牌活动使用平台/活动配置兜底，不直接 500/不可用链接
    setGenerator(() => { throw new Error('upstream 502 bad gateway'); });
    r = await call('jutuike_16', '杭州市');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data.linkMode, 'mini_program');
    assert.equal(r.data.targetAppId, 'wx89752980e795bfde');
    assert.equal(r.data.source, 'jutuike_act_fallback');
    assert.match(r.data.clickToken, /^f[0-9a-f]{22}$/);
    const fbClick = await app.ctx.store.get('click_logs', r.data.clickToken);
    assert.ok(fbClick && fbClick.source === 'jutuike_act_fallback' && fbClick.targetAppId === 'wx89752980e795bfde');

    // 6) 无平台/品牌兜底的通用活动上游异常 → 明确友好错误，而非 500 或空链接
    r = await call('jutuike_38', '杭州市');
    assert.equal(r.status, 400, r.text);
    assert.match(r.data.message, /活动服务暂时不可用/);
  } finally {
    try { await app.close(); } catch (e) { /* ignore */ }
  }
});
