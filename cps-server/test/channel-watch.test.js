'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const { buildSignHeaders } = require('../src/http/signing');
const channelWatch = require('../src/services/channelWatch');
const { jobChannelWatch } = require('../src/jobs');

process.env.HTTP_LOG = '0';
process.env.JOBS_ENABLED = 'false';

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'cps-channel-watch-')); }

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

test('渠道活动台账 + 渠道变动巡检 / 风险修复 / SLA 闭环', async (t) => {
  const app = await createApp({
    NODE_ENV: 'test', DB_DRIVER: 'file', DATA_DIR: tmpDir(), HOST: '127.0.0.1', PORT: '0',
    APP_SECRET: 'test-app-secret-0123456789abcdef', SEED_ADMIN_USERNAME: 'admin', SEED_ADMIN_PASSWORD: '123456',
    REQUIRE_SIGNED_WRITES: 'true', COOKIE_SECURE: 'false',
    RATE_LIMIT_GLOBAL: '200000', RATE_LIMIT_LOGIN: '2000', RATE_LIMIT_USER_WRITE: '50000', RATE_LIMIT_ADMIN_WRITE: '50000',
    RATE_LIMIT_ORDER_PLACE: '5000', RATE_LIMIT_EXCHANGE: '5000', RATE_LIMIT_WITHDRAW: '5000', RATE_LIMIT_REFUND: '5000'
  });
  const addr = await app.listen(0, '127.0.0.1');
  const req = makeReq(addr.url);
  const ctx = app.ctx;
  t.after(async () => { ctx.config.liveChannelCalls = false; await app.close(); });

  // 管理员登录
  const login = await req('POST', '/api/admin/auth/login', { body: { username: 'admin', password: '123456' }, sign: false });
  assert.equal(login.status, 200, login.text);
  const admin = { token: login.data.token, csrf: login.data.csrfToken };
  const adminCall = (method, urlPath, body) => req(method, urlPath, { token: admin.token, csrf: admin.csrf, body, sign: method !== 'GET' });

  const now = Date.now();

  // 1) 新增美团外卖满单加价活动
  let r = await adminCall('POST', '/api/admin/channel-campaigns', {
    channelKey: 'meituan',
    title: '美团外卖满 100 单每单额外奖励 0.5 元',
    type: 'bonus',
    ruleText: '活动期间有效外卖订单满 100 单，每单额外奖励 0.5 元，以官方结算单为准',
    thresholdOrders: 100,
    bonusPerOrderCents: 50,
    startAt: now - 3600000,
    endAt: now + 2 * 86400000,
    status: 'active'
  });
  assert.equal(r.status, 200, r.text);
  const mtCampaign = r.data;
  assert.equal(mtCampaign.channelKey, 'meituan');
  assert.equal(mtCampaign.effectiveStatus, 'active');
  assert.ok(String(mtCampaign.summary).includes('满 100 单'));
  assert.ok(String(mtCampaign.summary).includes('0.50'));
  assert.equal(mtCampaign.bonusPerOrderYuan, 0.5);

  // 参数校验
  r = await adminCall('POST', '/api/admin/channel-campaigns', { channelKey: 'meituan', title: '', ruleText: 'x' });
  assert.equal(r.status, 400, r.text);
  r = await adminCall('POST', '/api/admin/channel-campaigns', { channelKey: 'not_exist', title: '测试', ruleText: '测试规则' });
  assert.equal(r.status, 400, r.text);

  // 列表筛选
  r = await adminCall('GET', '/api/admin/channel-campaigns?channelKey=meituan');
  assert.equal(r.status, 200);
  assert.equal(r.data.items.length, 1);
  assert.equal(r.data.summary.active, 1);

  // 核实活动
  r = await adminCall('POST', `/api/admin/channel-campaigns/${mtCampaign.id}/verify`, {});
  assert.equal(r.status, 200, r.text);
  assert.ok(r.data.verifiedAt);

  // 编辑活动
  r = await adminCall('PUT', `/api/admin/channel-campaigns/${mtCampaign.id}`, { bonusPerOrderCents: 60, note: '以官方活动页为准' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.bonusPerOrderCents, 60);

  // 2) 巡检后台配置
  r = await adminCall('PUT', '/api/admin/channel-watch/config', { checkIntervalMinutes: 5, repairSlaMinutes: 15, autoFixEnabled: true, probeResponse: true });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.config.repairSlaMinutes, 15);
  assert.equal(r.data.config.checkIntervalMinutes, 5);
  r = await adminCall('GET', '/api/admin/channel-watch/config');
  assert.equal(r.status, 200);
  assert.equal(r.data.config.repairSlaMinutes, 15);

  // 3) 过期活动自动下架 + 手动巡检
  const expired = await channelWatch.createCampaign(ctx, { type: 'admin', id: 'admin_test', name: '测试管理员', role: 'super_admin' }, {
    channelKey: 'pdd', title: '拼多多过期补贴活动', type: 'subsidy', ruleText: '已过期活动',
    startAt: now - 2 * 86400000, endAt: now - 3600000, status: 'active'
  }, {});
  assert.equal(expired.effectiveStatus, 'ended');

  r = await adminCall('POST', '/api/admin/channel-watch/run', {});
  assert.equal(r.status, 200, r.text);
  assert.ok(Array.isArray(r.data.autoFixed));
  const fixed = r.data.autoFixed.find((c) => c.type === 'campaign_expired' && c.channelKey === 'pdd');
  assert.ok(fixed, '过期活动应被自动修复');
  assert.equal(fixed.status, 'auto_fixed');
  assert.equal(fixed.withinSla, true);
  const afterFix = await ctx.store.get('channel_campaigns', expired.id);
  assert.equal(afterFix.status, 'ended');

  // 测通过期风险已生成 open change / alert
  const staleChg = (await ctx.store.list('channel_changes')).find((c) => c.channelKey === 'pdd' && c.type === 'test_stale');
  assert.ok(staleChg && staleChg.status === 'open');
  assert.ok(staleChg.slaDueAt > staleChg.detectedAt);

  // 4) 上游响应结构变动探测 + 恢复自动闭环（服务层注入 mock 上游）
  ctx.config.liveChannelCalls = true;
  const basePdd = () => ({ order_list_get_response: { total_count: 1, order_list: [{ order_sn: 'PDD-1', order_status: 1, pay_amount: 100 }] } });
  const baseMt = () => ({ code: 0, msg: 'ok', data: { total: 0, list: [] } });
  const makeFetch = (pddPayload) => async (url) => {
    const u = String(url);
    const payload = u.includes('pinduoduo') ? pddPayload : (u.includes('meituan') ? baseMt() : { code: 0, data: { list: [] } });
    return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
  };
  const t1 = now + 1000;
  // 首次巡检建立上游响应指纹；同时把 pdd 测通标记为刚通过，验证后续自动修复
  await ctx.store.transaction(async (tx) => {
    const ch = await tx.get('channels', 'pdd');
    await tx.update('channels', 'pdd', { lastTestAt: t1, lastTestOk: true }, { expectedVersion: ch._v });
  });
  let scan = await channelWatch.runChannelWatch(ctx, { fetchImpl: makeFetch(basePdd()), nowMs: t1 });
  assert.equal(scan.states.find((s) => s.channelKey === 'pdd').lastProbeOk, true);

  // 第二次巡检：上游订单字段新增 promotion_amount → 检测为 high 风险
  const t2 = t1 + 5 * 60000;
  const changedPayload = { order_list_get_response: { total_count: 1, order_list: [{ order_sn: 'PDD-1', order_status: 1, pay_amount: 100, promotion_amount: 20 }] } };
  scan = await channelWatch.runChannelWatch(ctx, { fetchImpl: makeFetch(changedPayload), nowMs: t2 });
  const upChg = scan.changes.find((c) => c.channelKey === 'pdd' && c.type === 'upstream_response_changed');
  assert.ok(upChg, '应检测到上游响应结构变动');
  assert.equal(upChg.severity, 'high');
  assert.equal(upChg.slaDueAt, t2 + 15 * 60000);
  const alert = (await ctx.store.list('alerts', (a) => a.refId === 'watch:pdd:upstream_response_changed' && a.status === 'open'))[0];
  assert.ok(alert, '应生成渠道变动告警');

  // 之前 pdd 的 test_stale 已在测通恢复后自动闭环
  const staleFresh = await ctx.store.get('channel_changes', staleChg.id);
  assert.equal(staleFresh.status, 'resolved');
  assert.equal(staleFresh.withinSla, true);
  assert.ok(staleFresh.repairMinutes >= 0);

  // 第三次巡检：上游字段持续存在，不重复新增（更新 lastSeenAt）
  const t3 = t2 + 5 * 60000;
  scan = await channelWatch.runChannelWatch(ctx, { fetchImpl: makeFetch(changedPayload), nowMs: t3 });
  const openUp = (await ctx.store.list('channel_changes', (c) => c.channelKey === 'pdd' && c.type === 'upstream_response_changed' && c.status === 'open'));
  assert.equal(openUp.length, 1);

  // 第四次巡检：上游恢复原字段 → 风险自动闭环并标记 SLA 内修复
  const t4 = t3 + 5 * 60000;
  scan = await channelWatch.runChannelWatch(ctx, { fetchImpl: makeFetch(basePdd()), nowMs: t4 });
  const resolvedUp = await ctx.store.get('channel_changes', upChg.id);
  assert.equal(resolvedUp.status, 'resolved');
  assert.equal(resolvedUp.withinSla, true);
  const alertAfter = (await ctx.store.list('alerts', (a) => a.refId === 'watch:pdd:upstream_response_changed' && a.status === 'open'));
  assert.equal(alertAfter.length, 0);

  // 5) 状态接口 & 变更列表 & 定时任务节流/关闭
  r = await adminCall('GET', '/api/admin/channel-watch/status');
  assert.equal(r.status, 200, r.text);
  assert.ok(Array.isArray(r.data.channels) && r.data.channels.length >= 9);
  assert.ok(r.data.campaignSummary.total >= 2);
  assert.ok(Array.isArray(r.data.recentChanges));
  r = await adminCall('GET', '/api/admin/channel-watch/changes?channelKey=pdd');
  assert.equal(r.status, 200);
  assert.ok(r.data.items.length >= 2);

  let jobRes = await jobChannelWatch(ctx, { force: true });
  assert.equal(jobRes.skipped, false);
  assert.ok(jobRes.checkedAt);

  await channelWatch.updateWatchConfig(ctx, { type: 'admin', id: 'admin_test', name: '测试管理员', role: 'super_admin' }, { enabled: false }, {});
  jobRes = await jobChannelWatch(ctx, { force: true });
  assert.equal(jobRes.skipped, true);
  assert.equal(jobRes.reason, 'watch_disabled');
});
