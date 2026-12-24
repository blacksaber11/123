'use strict';

/**
 * 活动直连优先回归：
 * - 美团官方活动物料ID（actId）匹配：聚推客活动命中官方活动标题时走美团直连 get_referral_link，生成带 sid 的小程序路径；
 * - 直连活动商品使用直连渠道记录（channelKey=meituan），点击日志归属直连渠道，保证订单回传按 sid 归因到用户；
 * - 直连不可用（活动下架/接口失败）自动回退聚推客转链；
 * - 淘宝官方活动转链（activity.info.get）与京东活动转链（promotion）适配器就绪；
 * - 运营后台可配置活动直连字段。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const { encryptField } = require('../src/security/crypto');
const directActivities = require('../src/services/directActivities');
const activityLinks = require('../src/services/activityLinks');
const adapters = require('../src/integrations/channelAdapters');

process.env.HTTP_LOG = '0';
process.env.JOBS_ENABLED = 'false';

function mockRes(json) {
  return { ok: true, status: 200, text: async () => JSON.stringify(json), json: async () => json };
}

test('直连活动解析：美团官方活动标题匹配 + 后台显式配置优先', () => {
  const hit = directActivities.resolveDirectActivityTarget({ id: 'jutuike_160', platform: '聚推客', title: '【美团闪购】水果会场' });
  assert.equal(hit.channelKey, 'meituan');
  assert.equal(hit.actId, '638');
  const hit2 = directActivities.resolveDirectActivityTarget({ id: 'jutuike_99', platform: '聚推客', title: '【美团闪购】-屈臣氏专场' });
  assert.equal(hit2.actId, '819');
  // 美团联盟后台 2026-12-24 实际活动物料ID 匹配（聚推客同名活动）
  const expected = {
    '【美团闪购】-精选商家专场': '855',
    '【美团闪购】-神价频道页': '850',
    '【美团闪购】-红包天天领综合会场': '273',
    '【外卖】大牌饮品商品券会场': '569',
    '美团私域拉新会场': '21',
    '【美团买药】 成人会场': '732'
  };
  for (const [title, actId] of Object.entries(expected)) {
    const t = directActivities.resolveDirectActivityTarget({ id: 'x', platform: '聚推客', title });
    assert.equal(t && t.channelKey, 'meituan', title + ' 应命中美团直连');
    assert.equal(t && t.actId, actId, title + ' 应匹配美团官方活动物料ID ' + actId);
  }
  // 非美团活动不匹配
  assert.equal(directActivities.resolveDirectActivityTarget({ id: 'jutuike_124', platform: '聚推客', title: '淘宝闪购-爆品好价' }), null);
  // 后台显式配置优先
  const explicit = directActivities.resolveDirectActivityTarget({
    id: 'jutuike_124', platform: '聚推客', title: '淘宝闪购-爆品好价', directChannelKey: 'taobao', directActId: '20150318020014241'
  });
  assert.equal(explicit.channelKey, 'taobao');
  assert.equal(explicit.actId, '20150318020014241');
  assert.equal(explicit.source, 'activity_config');
});

test('美团直连活动转链：生成带 sid 的小程序入口并落直连渠道点击日志', async (t) => {
  const app = await createApp({
    NODE_ENV: 'test', DB_DRIVER: 'file', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'cps-direct-act-')),
    HOST: '127.0.0.1', PORT: '0', APP_SECRET: 'test-app-secret-0123456789abcdef',
    SEED_ADMIN_USERNAME: 'admin', SEED_ADMIN_PASSWORD: '123456', REQUIRE_SIGNED_WRITES: 'false', COOKIE_SECURE: 'false',
    RATE_LIMIT_GLOBAL: '200000', RATE_LIMIT_LOGIN: '2000', RATE_LIMIT_USER_WRITE: '50000', RATE_LIMIT_ADMIN_WRITE: '50000',
    RATE_LIMIT_ORDER_PLACE: '5000', RATE_LIMIT_EXCHANGE: '5000', RATE_LIMIT_WITHDRAW: '5000', RATE_LIMIT_REFUND: '5000'
  });
  await app.listen(0, '127.0.0.1');
  t.after(async () => { await app.close(); });
  const ctx = app.ctx;
  const now = Date.now();
  for (const key of ['meituan', 'jutuike']) {
    const ch = await ctx.store.get('channels', key);
    if (!ch) continue;
    const patch = { status: 'connected', guideOnly: false, updatedAt: now };
    if (key === 'meituan') {
      patch.config = {
        appKey: 'test-mt-app', secret: encryptField('test-mt-secret', ctx.config.fieldKey), sid: 'slot_platform'
      };
    }
    await ctx.store.update('channels', key, patch, { expectedVersion: ch._v });
  }
  // 模拟美团 get_referral_link：返回小程序路径 + H5（含本次 sid 生成的点击令牌）
  let meituanBody = null;
  ctx.fetchImpl = async (url, init) => {
    meituanBody = JSON.parse(init.body);
    return mockRes({
      code: 0, message: '成功',
      referralLinkMap: {
        4: '/index/pages/h5/h5?weburl=https%3A%2F%2Fclick.meituan.com%2Ft%3Ft%3D1%26c%3D2%26p%3Dabc&f_token=0',
        1: 'https://click.meituan.com/t?t=1&c=2&p=abc'
      }
    });
  };
  await ctx.store.insert('activities', 'jutuike_160', {
    id: 'jutuike_160', title: '【美团闪购】水果会场', platform: '聚推客', channelKey: 'jutuike',
    scene: 'instant', actId: 160, status: 'online', createdAt: now, updatedAt: now
  });
  const user = await ctx.store.insert('users', 'u_direct_1', {
    id: 'u_direct_1', nickname: '直连测试用户', role: 'user', level: 1, opened: false, status: 'active', createdAt: now, updatedAt: now
  });
  const res = await activityLinks.createActivityLink(ctx, user, 'jutuike_160', {}, {});
  assert.equal(res.source, 'meituan_activity_direct');
  assert.equal(res.linkMode, 'mini_program');
  assert.equal(res.targetAppId, 'wxde8ac0a21135c07d');
  assert.ok(String(res.miniPath).includes('index/pages/h5/h5?weburl='));
  assert.equal(meituanBody.actId, '638');
  assert.equal(meituanBody.sid, res.sid, '本次点击 sid 必须写入美团转链');
  // 点击日志与直连活动商品必须归属美团直连渠道，订单回传才能按 sid 归因
  const click = await ctx.store.get('click_logs', res.sid);
  assert.equal(click.channelKey, 'meituan');
  assert.equal(click.productId, 'direct_meituan_638');
  const product = await ctx.store.get('products', 'direct_meituan_638');
  assert.equal(product.channelKey, 'meituan');
  assert.equal(product.platform, '美团');
});

test('美团直连失败（活动已下架）自动回退聚推客聚合转链', async (t) => {
  const app = await createApp({
    NODE_ENV: 'test', DB_DRIVER: 'file', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'cps-direct-act-fb-')),
    HOST: '127.0.0.1', PORT: '0', APP_SECRET: 'test-app-secret-0123456789abcdef',
    SEED_ADMIN_USERNAME: 'admin', SEED_ADMIN_PASSWORD: '123456', REQUIRE_SIGNED_WRITES: 'false', COOKIE_SECURE: 'false',
    RATE_LIMIT_GLOBAL: '200000', RATE_LIMIT_LOGIN: '2000', RATE_LIMIT_USER_WRITE: '50000', RATE_LIMIT_ADMIN_WRITE: '50000',
    RATE_LIMIT_ORDER_PLACE: '5000', RATE_LIMIT_EXCHANGE: '5000', RATE_LIMIT_WITHDRAW: '5000', RATE_LIMIT_REFUND: '5000'
  });
  await app.listen(0, '127.0.0.1');
  t.after(async () => { await app.close(); });
  const ctx = app.ctx;
  const now = Date.now();
  for (const key of ['meituan', 'jutuike']) {
    const ch = await ctx.store.get('channels', key);
    if (!ch) continue;
    const patch = { status: 'connected', guideOnly: false, updatedAt: now };
    if (key === 'meituan') patch.config = { appKey: 'test-mt-app', secret: encryptField('test-mt-secret', ctx.config.fieldKey), sid: 'slot_platform' };
    if (key === 'jutuike') patch.config = { apiKey: encryptField('test-jtk-key', ctx.config.fieldKey) };
    await ctx.store.update('channels', key, patch, { expectedVersion: ch._v });
  }
  ctx.fetchImpl = async () => mockRes({ code: 1, message: '活动物料ID未查询到相关数据，请确认actId输入' });
  let jtkCalled = 0;
  ctx.jutuikeClient = {
    async generateLink({ actId, sid }) {
      jtkCalled += 1;
      assert.equal(actId, 160);
      assert.ok(sid);
      return { h5: 'https://m.jutuike.com/act/160?sid=' + sid, url: 'https://m.jutuike.com/act/160?sid=' + sid };
    }
  };
  await ctx.store.insert('activities', 'jutuike_160', {
    id: 'jutuike_160', title: '【美团闪购】水果会场', platform: '聚推客', channelKey: 'jutuike',
    scene: 'instant', actId: 160, status: 'online', createdAt: now, updatedAt: now
  });
  const user = await ctx.store.insert('users', 'u_direct_2', {
    id: 'u_direct_2', nickname: '回退测试用户', role: 'user', level: 1, opened: false, status: 'active', createdAt: now, updatedAt: now
  });
  const res = await activityLinks.createActivityLink(ctx, user, 'jutuike_160', {}, {});
  assert.equal(jtkCalled, 1, '直连失败应回退聚推客');
  assert.equal(res.source, 'jutuike_act');
  const click = await ctx.store.get('click_logs', res.sid);
  assert.equal(click.channelKey, 'jutuike');
});

test('淘宝/京东官方活动转链适配器：参数校验与权限错误提示', async () => {
  // 淘宝：activity.info.get + 淘口令生成
  const tbCalls = [];
  const tbFetch = async (url, init) => {
    const params = Object.fromEntries(new URLSearchParams(init.body).entries());
    tbCalls.push(params);
    if (params.method === 'taobao.tbk.activity.info.get') {
      return mockRes({
        tbk_activity_info_get_response: {
          data: { click_url: 'https://s.click.taobao.com/act?e=1', short_click_url: 'https://s.click.taobao.com/act', page_name: '双旦会场' }
        }
      });
    }
    if (params.method === 'taobao.tbk.tpwd.create') {
      return mockRes({ tbk_tpwd_create_response: { data: { model: JSON.stringify({ password_simple: '￥abcd￥', short_url: 'https://m.tb.cn/act' }) } } });
    }
    throw new Error('unexpected method ' + params.method);
  };
  const tb = await adapters.generateChannelActivityLink('taobao', {
    config: { appKey: 'k', appSecret: 's', pid: 'mm_1_2_3', adzoneId: '3' },
    activityMaterialId: '20150318020014241', clickToken: 'a' + '1'.repeat(22), title: '双旦会场', fetchImpl: tbFetch
  });
  assert.equal(tb.linkMode, 'copy_code');
  assert.equal(tb.copyCode, '￥abcd￥');
  const actCall = tbCalls.find(c => c.method === 'taobao.tbk.activity.info.get');
  assert.equal(actCall.activity_material_id, '20150318020014241');
  assert.equal(actCall.adzone_id, '3');
  assert.ok(actCall.union_id && actCall.union_id.length <= 12, 'union_id 需为 ≤12 位自定义渠道码');

  // 京东：配置 siteId（网站媒体）时走 promotion.common.get，并同时写入 subUnionId/ext1 归因
  let jdCommonReq = null;
  const jdSiteFetch = async (url, init) => {
    jdCommonReq = JSON.parse(new URLSearchParams(init.body).get('360buy_param_json'));
    return mockRes({
      jd_union_open_promotion_common_get_responce: {
        code: '0',
        getResult: JSON.stringify({ code: 200, data: [{ clickURL: 'https://u.jd.com/abc', shortURL: 'https://u.jd.com/abc' }] })
      }
    });
  };
  const jdSite = await adapters.generateChannelActivityLink('jd', {
    config: { appKey: 'k', appSecret: 's', unionId: '100', positionId: '1', siteId: '999888' },
    materialId: 'https://pro.m.jd.com/mall/active/xx/index.html', clickToken: 'jdclick001', fetchImpl: jdSiteFetch
  });
  assert.equal(jdSite.linkMode, 'h5');
  assert.equal(jdSite.url, 'https://u.jd.com/abc');
  assert.equal(jdCommonReq.promotionCodeReq.siteId, '999888');
  assert.equal(jdCommonReq.promotionCodeReq.subUnionId, 'jdclick001');
  assert.equal(jdCommonReq.promotionCodeReq.ext1, 'jdclick001');

  // 京东：bysubunionid 无权限时给出申请指引
  const jdFetch = async () => mockRes({ jd_union_open_promotion_bysubunionid_get_responce: { code: '0', getResult: JSON.stringify({ code: 403, message: '无访问权限' }) } });
  await assert.rejects(
    () => adapters.generateChannelActivityLink('jd', {
      config: { appKey: 'k', appSecret: 's', unionId: '100', positionId: '1' },
      materialId: 'https://pro.m.jd.com/mall/active/xx/index.html', clickToken: 'jdclick', fetchImpl: jdFetch
    }),
    /申请 jd\.union\.open\.promotion\.bysubunionid\.get/
  );
});
