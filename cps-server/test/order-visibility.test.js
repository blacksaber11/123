'use strict';

/**
 * 订单可见范围 / 返回字段清晰度 / 团长权限边界 / 金豆入账可靠性测试。
 * 使用独立临时目录，不触碰线上数据。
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

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'cps-order-visibility-')); }
function baseEnv() {
  return {
    NODE_ENV: 'test', DB_DRIVER: 'file', DATA_DIR: tmpDir(), HOST: '127.0.0.1', PORT: '0',
    APP_SECRET: 'test-app-secret-0123456789abcdef', SEED_ADMIN_USERNAME: 'admin', SEED_ADMIN_PASSWORD: '123456',
    REQUIRE_SIGNED_WRITES: 'true', COOKIE_SECURE: 'false',
    RATE_LIMIT_GLOBAL: '200000', RATE_LIMIT_LOGIN: '2000', RATE_LIMIT_USER_WRITE: '50000', RATE_LIMIT_ADMIN_WRITE: '50000',
    RATE_LIMIT_ORDER_PLACE: '5000', RATE_LIMIT_EXCHANGE: '5000', RATE_LIMIT_WITHDRAW: '5000', RATE_LIMIT_REFUND: '5000'
  };
}

test('订单可见范围与返回清晰度：买家/分享人/团长/无关用户隔离，且不泄露上游与内部备注', async (t) => {
  const app = await createApp(baseEnv());
  const ctx = app.ctx;
  const addr = await app.listen(0, '127.0.0.1');
  t.after(async () => { await app.close(); });

  async function req(method, urlPath, { token, csrf, body, sign = true } = {}) {
    const pathname = urlPath.split('?')[0];
    const raw = body !== undefined && body !== null ? JSON.stringify(body) : '';
    const headers = {};
    if (raw) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    if (token && csrf && sign && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method.toUpperCase())) {
      Object.assign(headers, buildSignHeaders(csrf, method, pathname, raw));
    }
    const res = await fetch(addr.url + urlPath, { method, headers, body: raw || undefined });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    return { status: res.status, data, text };
  }
  async function loginUser(code, nickname) {
    const r = await req('POST', '/api/auth/wx-login', { body: { code, agreed: true, nickname }, sign: false });
    assert.equal(r.status, 200, r.text);
    return { token: r.data.token, csrf: r.data.csrfToken, user: r.data.user };
  }
  async function userCall(user, method, urlPath, body) {
    return req(method, urlPath, { token: user.token, csrf: user.csrf, body, sign: method !== 'GET' });
  }

  const buyer = await loginUser('vis_buyer', '买家甲');
  const sharer = await loginUser('vis_sharer', '分享人乙');
  const leader = await loginUser('vis_leader', '团长丙');
  const member = await loginUser('vis_member', '团员丁');
  const outsider = await loginUser('vis_outsider', '路人戊');
  const now = Date.now();
  const teamId = 'team_vis_1';

  await ctx.store.insert('teams', teamId, { id: teamId, name: '可见性测试团', leaderId: leader.user.id, status: 'active', inviteCode: 'VIS1', createdAt: now, updatedAt: now });
  await ctx.store.update('users', leader.user.id, { isLeader: true, leaderStatus: 'active', leaderTeamId: teamId, roleExpireAt: now + 86400000 * 30, updatedAt: now });
  await ctx.store.update('users', buyer.user.id, { teamId, opened: true, updatedAt: now });
  await ctx.store.update('users', member.user.id, { teamId, opened: true, updatedAt: now });
  await ctx.store.update('users', sharer.user.id, { opened: true, updatedAt: now });
  await ctx.store.insert('team_members', 'tm_vis_leader', { teamId, userId: leader.user.id, role: 'leader', status: 'active', joinedAt: now });
  await ctx.store.insert('team_members', 'tm_vis_buyer', { teamId, userId: buyer.user.id, role: 'member', status: 'active', joinedAt: now });
  await ctx.store.insert('team_members', 'tm_vis_member', { teamId, userId: member.user.id, role: 'member', status: 'active', joinedAt: now });

  // 构造一笔团内订单：备注中包含上游渠道/上游单号，用于验证用户端不会泄露
  const order = {
    id: 'ord_vis_1', orderNo: 'VIS-ORDER-0001', channelKey: 'meituan', channelType: 'direct',
    buyerId: buyer.user.id, userId: buyer.user.id, sharerId: sharer.user.id,
    leaderId: leader.user.id, teamId, orderType: 'normal',
    productId: 'p1', productTitle: '测试团购双人套餐', platform: '美团', scene: 'groupbuy',
    payAmountCents: 3990, cGrossCents: 1000, netCCents: 1000, commissionSource: 'actual',
    status: 'pending_review', settleAfterDays: 15, settleAt: now + 86400000 * 15,
    requiresVerify: false, timeline: [
      { status: 'paid', label: '上游订单已同步', at: now - 2000, note: '美团联盟 上游单号 MT-INTERNAL-001' },
      { status: 'pending_review', label: '已确认收货 · 待审核', at: now - 1000, note: '售后期 15 天' }
    ],
    attribution: { clickToken: 'click_vis_1' },
    commissionSnapshot: { buyerSelfCents: 300, sharerCommissionCents: 120, leaderAwardCents: 36, chainTotalCents: 456, roles: [] },
    createdAt: now, updatedAt: now
  };
  await ctx.store.insert('orders', order.id, order);
  await ctx.store.insert('orders', 'ord_vis_paid', {
    ...order, id: 'ord_vis_paid', orderNo: 'VIS-ORDER-0002', status: 'paid', requiresVerify: true,
    settleAt: null, commissionSnapshot: null, timeline: [{ status: 'paid', label: '已购买 · 待核销', at: now }]
  });
  // 另一团队订单：团长/买家均不可越权查看
  const otherTeamOrder = {
    ...order, id: 'ord_vis_other', orderNo: 'VIS-ORDER-OTHER',
    buyerId: 'u_other_buyer', userId: 'u_other_buyer', sharerId: null,
    leaderId: 'u_other_leader', teamId: 'team_other'
  };
  await ctx.store.insert('orders', otherTeamOrder.id, otherTeamOrder);

  // 1) 买家：仅自己的订单，返回明确的阶段与下一步说明，且不含上游/渠道内部备注
  let r = await userCall({ ...buyer }, 'GET', '/api/orders/ord_vis_1');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.kind, 'self');
  assert.equal(r.data.rewardBeans, 300);
  assert.equal(r.data.settlementStage, '售后期中');
  assert.match(r.data.nextStep, /售后期/);
  assert.ok(r.data.settleAt, '应返回售后期结束时间');
  assert.ok(r.data.timeline.length >= 2);
  assert.ok(r.data.timeline.every(x => x.note === undefined), '用户端时间线不得返回内部备注');
  assert.ok(!r.text.includes('美团联盟') && !r.text.includes('MT-INTERNAL-001') && !r.text.includes('上游单号'));
  r = await userCall({ ...buyer }, 'GET', '/api/orders/ord_vis_paid');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.settlementStage, '已下单 · 待核销');
  assert.match(r.data.nextStep, /到店核销/);
  const buyerList = await userCall({ ...buyer }, 'GET', '/api/orders');
  assert.equal(buyerList.status, 200);
  assert.deepEqual(buyerList.data.map(o => o.id).sort(), ['ord_vis_1', 'ord_vis_paid']);

  // 2) 分享人：仅见本人分享单口径，买家脱敏
  r = await userCall({ ...sharer }, 'GET', '/api/orders/ord_vis_1');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.kind, 'share');
  assert.equal(r.data.rewardLabel, '本单分享佣金');
  assert.equal(r.data.rewardBeans, 120);
  assert.equal(r.data.buyerNicknameMask, '用户***');

  // 3) 团长：仅见本团订单的团长奖口径；过期后不可查看
  r = await userCall({ ...leader }, 'GET', '/api/orders/ord_vis_1');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.kind, 'team');
  assert.equal(r.data.rewardLabel, '团长管理奖');
  assert.equal(r.data.rewardBeans, 36);
  assert.ok(!r.text.includes('MT-INTERNAL-001'));
  // 其他团订单、无关用户、普通团员均不可查看
  assert.equal((await userCall({ ...leader }, 'GET', '/api/orders/ord_vis_other')).status, 403);
  assert.equal((await userCall({ ...outsider }, 'GET', '/api/orders/ord_vis_1')).status, 403);
  assert.equal((await userCall({ ...member }, 'GET', '/api/orders/ord_vis_1')).status, 403);
  // 团长过期后不可查看团内订单
  await ctx.store.update('users', leader.user.id, { roleExpireAt: now - 1000, updatedAt: now });
  assert.equal((await userCall({ ...leader }, 'GET', '/api/orders/ord_vis_1')).status, 403, '过期团长不可查看团内订单');
  await ctx.store.update('users', leader.user.id, { roleExpireAt: now + 86400000 * 30, updatedAt: now });

  // 4) 团长中心 / 我的团队：仅返回本团队脱敏汇总，并明确数据可见边界
  const lc = await userCall({ ...leader }, 'GET', '/api/leader/center');
  assert.equal(lc.status, 200, lc.text);
  assert.equal(lc.data.visibility.scope, 'own_team_only');
  assert.match(lc.data.visibility.orderInfo, /不展示团员个人订单明细/);
  assert.match(lc.data.visibility.upstreamInfo, /无上游账号权限/);
  assert.ok(!lc.text.includes('测试团购双人套餐') && !lc.text.includes('VIS-ORDER'));
  const ov = await userCall({ ...member }, 'GET', '/api/teams/overview');
  assert.equal(ov.status, 200, ov.text);
  assert.equal(ov.data.visibility.scope, 'own_team_member_summary');
  assert.match(ov.data.visibility.orderInfo, /不展示其他成员的个人订单明细/);
  assert.ok(!ov.text.includes('测试团购双人套餐') && !ov.text.includes('VIS-ORDER'));
  assert.ok(ov.data.leaderboard.every(r => !r.userId && r.nickname && r.nickname !== '团员丁' && !/买家甲/.test(r.nickname)), '排行榜仅脱敏昵称，不返回其他成员原始昵称/userId');

  // 5) 金豆入账任务：售后期已满但无结算款进入等待告警；不可入账订单不占额度且死信/告警不重复堆积
  const ordersSvc = require('../src/services/orders');
  const future = now + 86400000 * 20;
  const waitRes = await ordersSvc.settleDueOrders(ctx, { nowMs: future, limit: 500 });
  assert.equal(waitRes.processed, 0, '未确认渠道结算款的订单不应被入账任务处理');
  assert.ok(waitRes.waitingChannelReceipt >= 1, '应统计售后期已满但等待渠道结算款的订单');
  const alerts1 = (await ctx.store.list('alerts', a => a && a.refId === 'ord_vis_1' && /售后期已满/.test(a.title || '')));
  assert.equal(alerts1.length, 1, '等待渠道结算款的告警应只生成一次');
  await ordersSvc.settleDueOrders(ctx, { nowMs: future, limit: 500 });
  const alerts2 = (await ctx.store.list('alerts', a => a && a.refId === 'ord_vis_1' && /售后期已满/.test(a.title || '')));
  assert.equal(alerts2.length, 1, '重复执行任务不得重复堆积告警');

  // 快照异常订单：有到账标记 + actual，但快照校验失败 → 进入死信；重复执行死信不重复
  await ctx.store.insert('orders', 'ord_vis_bad', {
    ...order, id: 'ord_vis_bad', orderNo: 'VIS-ORDER-BAD', buyerId: outsider.user.id, userId: outsider.user.id, sharerId: null,
    leaderId: null, teamId: null, status: 'pending_review', settleAt: now - 1000, channelReceivedAt: now - 2000,
    commissionSource: 'actual', commissionSnapshot: { checks: { ok: false }, roles: [] }
  });
  const badRes = await ordersSvc.settleDueOrders(ctx, { nowMs: now + 1000, limit: 500 });
  assert.equal(badRes.processed, 1, JSON.stringify(badRes));
  assert.equal(badRes.skipped, 1, '快照校验失败应为跳过并落死信');
  const dl1 = (await ctx.store.list('dead_letters', d => d && d.refId === 'ord_vis_bad' && d.queue === 'order_credit'));
  assert.equal(dl1.length, 1);
  await ordersSvc.settleDueOrders(ctx, { nowMs: now + 1000, limit: 500 });
  const dl2 = (await ctx.store.list('dead_letters', d => d && d.refId === 'ord_vis_bad' && d.queue === 'order_credit'));
  assert.equal(dl2.length, 1, '同一订单重复失败不得生成多条死信');
});
