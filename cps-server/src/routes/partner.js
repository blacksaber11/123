'use strict';

const auth = require('../services/auth');
const accountsSvc = require('../services/accounts');
const employeesSvc = require('../services/employees');
const rolesSvc = require('../services/roles');
const financeSvc = require('../services/finance');
const withdrawSvc = require('../services/withdraw');
const { getWithdrawRules } = require('../services/config');
const { forbidden, notFound, yuan, maskNickname } = require('../util');

const COOKIE_PARTNER = 'cps_partner_sid';
const ORDER_STATUS_LABELS = {
  paid: '已付款', pending_review: '待审核', credited: '已结算', completed: '已完成',
  refunded: '已退款', reversed: '已冲正', suspended: '已挂起'
};

function actorOf(h) {
  return accountsSvc.partnerActorOf(h.partner);
}

function orgOf(h) {
  const raw = h.partner.partnerRole || h.partner.ownerType || '';
  const orgType = raw === 'agent' || raw === 'region_agent' ? 'region_agent' : (raw === 'leader' ? 'leader' : raw);
  const orgIds = Array.isArray(h.partner.orgIds) && h.partner.orgIds.length
    ? Array.from(new Set(h.partner.orgIds.filter(Boolean)))
    : (h.partner.orgId ? [h.partner.orgId] : []);
  const wanted = String((h.query && (h.query.agentId || h.query.orgId)) || '').trim();
  const orgId = wanted && orgIds.includes(wanted) ? wanted : (h.partner.orgId || orgIds[0] || null);
  return { orgType, orgId, orgIds, userId: h.partner.userId };
}

/** 读取账号下全部有效代理城市（region_agent 多城市授权） */
async function loadOrgCities(h, orgType, orgIds) {
  if (orgType !== 'region_agent') return [];
  const list = [];
  for (const id of orgIds) {
    const ag = await h.ctx.store.get('region_agents', id).catch(() => null);
    if (!ag || ag.status === 'revoked') continue;
    if (ag.userId && h.partner.userId && ag.userId !== h.partner.userId) continue;
    list.push({
      id: ag.id, cityName: ag.cityName || '', cityCode: ag.cityCode || null,
      cityLevel: ag.cityLevel || 'third', status: ag.status || 'active',
      expireAt: ag.expireAt || null,
      expireText: ag.expireAt ? new Date(Number(ag.expireAt)).toISOString().slice(0, 10) : '',
      planKey: ag.planKey || null
    });
  }
  list.sort((a, b) => (Number(b.expireAt) || 0) - (Number(a.expireAt) || 0));
  return list;
}

/** 按区域代理归属查询用户（users.regionAgentId 无二级索引，走 query 下推分页） */
async function listUsersByAgent(store, agentId, max = 20000) {
  if (!agentId) return [];
  const out = [];
  let offset = 0;
  const page = 1000;
  while (out.length < max) {
    let res;
    try {
      res = await store.query('users', { where: { regionAgentId: agentId }, limit: page, offset, orderBy: 'createdAt', orderDir: 'asc', skipCount: true });
    } catch (e) {
      if (offset === 0 && typeof store.list === 'function') {
        return (await store.list('users', { regionAgentId: agentId }).catch(() => [])) || [];
      }
      return out;
    }
    const items = (res && res.items) || [];
    out.push(...items);
    if (items.length < page) break;
    offset += page;
  }
  return out.slice(0, max);
}

/** 汇总区域代理名下团长团队数量、成员数与团队明细（按 users.regionAgentId 严格归属） */
async function loadRegionTeams(store, agentIds) {
  const ids = Array.from(new Set((agentIds || []).filter(Boolean)));
  const out = [];
  const seenTeam = new Set();
  for (const agentId of ids) {
    const agent = await store.get('region_agents', agentId).catch(() => null);
    const cityName = (agent && agent.cityName) || '';
    const leaders = (await listUsersByAgent(store, agentId))
      .filter(u => u && u.isLeader && u.leaderTeamId && u.role !== 'employee' && u.isEmployee !== true);
    for (const u of leaders) {
      if (seenTeam.has(u.leaderTeamId)) continue;
      const team = await store.get('teams', u.leaderTeamId).catch(() => null);
      if (!team || team.status !== 'active') continue;
      seenTeam.add(team.id);
      const members = (await store.findBy('team_members', 'teamId', team.id).catch(() => []))
        .filter(m => m.status === 'active' && m.role !== 'leader' && m.userId !== team.leaderId);
      out.push({
        teamId: team.id, teamName: team.name || '未命名团队',
        leaderUserId: u.id, leaderNickname: maskNickname(u.nickname || '团长'),
        cityName, memberCount: members.length, peopleCount: members.length + 1,
        status: team.status, allowMemberInvite: team.allowMemberInvite === true,
        showLeaderboard: team.showLeaderboard !== false,
        description: team.description || '', notice: team.notice || '',
        createdAt: team.createdAt || null
      });
    }
  }
  out.sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
  return out;
}

function registerPartnerRoutes(router) {
  /* ---------- 登录 / 会话（与平台管理端共用登录页入口，接口独立） ---------- */
  router.post('/api/partner/auth/login', { auth: 'none', rate: 'login', signed: false, publicWrite: true }, async (h) => {
    const res = await accountsSvc.partnerLogin(h.ctx, h.body, h.meta);
    h.setCookie(COOKIE_PARTNER, res.token, Math.floor((res.expiresAt - Date.now()) / 1000));
    const out = { ok: true, user: res.user, csrfToken: res.csrfToken, expiresAt: res.expiresAt, accountType: 'partner' };
    if (h.ctx.config.authExposeToken) out.token = res.token;
    return out;
  });
  router.post('/api/partner/auth/logout', { auth: 'partner', signed: true, allowMustChange: true }, async (h) => {
    await auth.logoutSession(h.ctx, 'admin_sessions', h.session.id, actorOf(h), h.meta);
    h.clearCookie(COOKIE_PARTNER);
    return { ok: true };
  });
  router.get('/api/partner/auth/me', { auth: 'partner', allowMustChange: true }, async (h) => ({
    user: accountsSvc.publicAccount(h.partner),
    csrfToken: h.session.csrfSecret,
    mustChangePassword: !!h.partner.mustChangePassword,
    accountType: 'partner'
  }));
  router.post('/api/partner/me/password', { auth: 'partner', signed: true, allowMustChange: true }, async (h) =>
    accountsSvc.changeOwnPassword(h.ctx, h.partner, h.body, { ...h.meta, sessionId: h.session.id }));

  /* ---------- 工作台总览（仅本组织数据） ---------- */
  router.get('/api/partner/overview', { auth: 'partner' }, async (h) => {
    const { orgType, orgId, orgIds, userId } = orgOf(h);
    const user = await h.ctx.store.get('users', userId).catch(() => null);
    if (!user) throw notFound('账号关联用户不存在');
    const cities = await loadOrgCities(h, orgType, orgIds);
    const activeIds = cities.length ? cities.map(c => c.id) : orgIds;
    const selectedId = cities.some(c => c.id === orgId) ? orgId : (activeIds[0] || orgId);
    const [summary, allEmployees, beanAccount, cashAccount, meRole] = await Promise.all([
      employeesSvc.countOrgEmployeeMetrics(h.ctx.store, orgType, activeIds),
      Promise.all(activeIds.map(id => h.ctx.store.findBy('employees', 'ownerId', id).then(list => list.filter(e => e.ownerType === orgType)).catch(() => []))).then(arr => arr.flat()),
      financeSvc.getBeanAccount(h.ctx, user).catch(() => null),
      financeSvc.listCashAccount(h.ctx, user).catch(() => null),
      rolesSvc.getRoleIntro(h.ctx, user).catch(() => null)
    ]);
    const pendingChangeCount = (await h.ctx.store.findBy('employee_change_requests', 'partnerAccountId', h.partner.id).catch(() => []))
      .filter(r => r.status === 'pending' && r.fromOwnerType === orgType && activeIds.includes(r.fromOwnerId)).length;
    const regionTeams = orgType === 'region_agent' ? await loadRegionTeams(h.ctx.store, activeIds) : [];
    const selectedCity = cities.find(c => c.id === selectedId) || null;
    const allCityNames = cities.map(c => c.cityName).filter(Boolean);
    return {
      account: accountsSvc.publicAccount(h.partner),
      org: {
        type: orgType,
        typeLabel: rolesSvc.ROLE_LABELS[orgType] || orgType,
        id: selectedId,
        orgIds: activeIds,
        name: h.partner.orgName || '',
        cityName: selectedCity ? selectedCity.cityName : (allCityNames.length ? allCityNames.join('、') : (h.partner.cityName || user.serviceCity || null)),
        cityNames: allCityNames,
        cities,
        cityCount: cities.length,
        selectedAgentId: selectedId,
        expireAt: h.partner.expireAt || null
      },
      user: {
        id: user.id, nickname: user.nickname, role: user.role, serviceCity: user.serviceCity || null,
        roleExpireAt: user.roleExpireAt || null
      },
      role: meRole,
      assets: {
        beansAvailable: beanAccount ? beanAccount.availableBeans : 0,
        beansPending: beanAccount ? beanAccount.pendingBeans : 0,
        cash: cashAccount
      },
      employees: {
        total: allEmployees.length,
        active: allEmployees.filter(e => e.status === 'active').length,
        pendingClaim: allEmployees.filter(e => e.status === 'pending_claim').length,
        pendingChangeRequests: pendingChangeCount,
        consumptionOrders: summary.consumptionOrders,
        expandOrders: summary.expandOrders,
        expandUsers: summary.expandUsers,
        contributionCents: summary.contributionCents,
        contributionYuan: summary.contributionYuan
      },
      teams: {
        count: regionTeams.length,
        members: regionTeams.reduce((s, t) => s + (Number(t.memberCount) || 0), 0),
        items: regionTeams
      },
      summary
    };
  });

  /* ---------- 员工管理（报备 / 列表 / 变更申请） ---------- */
  router.get('/api/partner/employees', { auth: 'partner' }, async (h) => employeesSvc.listPartnerEmployees(h.ctx, h.partner, h.query));
  router.post('/api/partner/employees/upload', { auth: 'partner', signed: true }, async (h) => employeesSvc.partnerUploadEmployees(h.ctx, h.partner, h.body, h.meta));
  router.post('/api/partner/employees/report', { auth: 'partner', signed: true }, async (h) => employeesSvc.reportEmployees(h.ctx, h.partner, h.body, h.meta));
  router.get('/api/partner/employee-reports', { auth: 'partner' }, async (h) => employeesSvc.listPartnerReports(h.ctx, h.partner, h.query));
  router.post('/api/partner/employees/:id/request-change', { auth: 'partner', signed: true }, async (h) =>
    employeesSvc.requestEmployeeChange(h.ctx, h.partner, { ...h.body, employeeId: h.params.id }, h.meta));

  /* ---------- 本组织员工订单与贡献（严格数据隔离） ---------- */
  router.get('/api/partner/orders', { auth: 'partner' }, async (h) => {
    const { orgType, orgId, orgIds } = orgOf(h);
    const limit = Math.min(100, Math.max(1, Number(h.query.limit) || 20));
    const offset = Math.max(0, Number(h.query.offset) || 0);
    const cities = await loadOrgCities(h, orgType, orgIds);
    const activeIds = cities.length ? cities.map(c => c.id) : orgIds;
    const targetIds = orgId && activeIds.includes(orgId) ? [orgId] : activeIds;
    let merged = [];
    let total = 0;
    for (const id of targetIds) {
      const res = await h.ctx.store.query('orders', {
        where: { employeeOwnerType: orgType, employeeOwnerId: id },
        orderBy: 'createdAt', orderDir: 'desc', limit: Math.min(100, offset + limit), offset: 0
      });
      total += Number(res.total) || 0;
      merged = merged.concat(res.items || []);
    }
    const seen = new Set();
    merged = merged.filter(o => { if (!o || seen.has(o.id)) return false; seen.add(o.id); return true; })
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(offset, offset + limit);
    const res = { total, items: merged };
    const items = (res.items || []).map((o) => {
      const snap = o.commissionSnapshot || null;
      const contributionCents = snap ? (Number(snap.employeeOrderContributionCents) || 0) + (Number(snap.employeeExpandContributionCents) || 0) : 0;
      return {
        id: o.id,
        orderNo: o.orderNo,
        productTitle: o.productTitle,
        platform: o.platform,
        scene: o.scene,
        payAmountCents: o.payAmountCents,
        payAmountYuan: yuan(o.payAmountCents),
        status: o.status,
        statusLabel: ORDER_STATUS_LABELS[o.status] || o.status,
        productCity: o.productCity || null,
        employeeId: o.employeeId || null,
        employeeOwnerType: o.employeeOwnerType || null,
        contributionCents,
        contributionYuan: yuan(contributionCents),
        createdAt: o.createdAt,
        settledAt: o.creditedAt || null
      };
    });
    return {
      total: Number(res.total) || 0, limit, offset, items,
      // 上游/区域代理侧数据边界：仅本组织员工关联订单的脱敏贡献，不返回买家身份、平台佣金与渠道信息
      visibility: {
        scope: 'own_org_employees_only',
        orderInfo: '仅返回本组织员工关联订单的商品、平台场景、实付金额、订单状态与贡献金额（脱敏），不返回买家身份、手机号、实名、平台佣金与上游渠道信息',
        upstreamInfo: '上游渠道账号、全平台订单与渠道结算数据仅平台授权管理端可见，合作伙伴账号无权访问平台管理端接口'
      }
    };
  });

  /* ---------- 城市经营（区域代理KPI / 团长团队） ---------- */
  router.get('/api/partner/city', { auth: 'partner' }, async (h) => {
    const { orgType, orgId, orgIds, userId } = orgOf(h);
    if (orgType === 'region_agent') {
      // 支持一个账号代理多个城市：读取账号下全部有效城市，按 agentId / cityName 切换当前城市
      const cities = await loadOrgCities(h, orgType, orgIds);
      if (!cities.length) throw notFound('区域代理授权不存在');
      const wantedName = String((h.query && h.query.cityName) || '').trim();
      const wantedId = String((h.query && h.query.agentId) || orgId || '').trim();
      const chosen = cities.find(c => c.id === wantedId)
        || (wantedName ? cities.find(c => c.cityName === wantedName || c.cityName.includes(wantedName)) : null)
        || cities[0];
      const agent = await h.ctx.store.get('region_agents', chosen.id).catch(() => null);
      if (!agent || agent.status === 'revoked' || (agent.userId && agent.userId !== userId)) throw notFound('区域代理授权不存在');
      const rawKpi = await rolesSvc.getAgentKpi(h.ctx.store, agent, Date.now());
      // 仅下发考核结果与津贴金额，不下发佣金总额 / 目标等内部结算字段
      const kpi = {
        agentId: rawKpi.agentId, userId: rawKpi.userId, cityName: rawKpi.cityName,
        cityLevel: rawKpi.cityLevel, cityLevelLabel: rawKpi.cityLevelLabel,
        planKey: rawKpi.planKey, planName: rawKpi.planName, status: rawKpi.status,
        cycleStart: rawKpi.cycleStart, cycleEnd: rawKpi.cycleEnd,
        cycleStartText: rawKpi.cycleStartText, cycleEndText: rawKpi.cycleEndText,
        daysToExpire: rawKpi.daysToExpire,
        minValidOrdersTarget: rawKpi.minValidOrdersTarget, validOrders: rawKpi.validOrders,
        orderProgressBps: rawKpi.orderProgressBps,
        violationFlag: rawKpi.violationFlag, debtCents: rawKpi.debtCents, debtYuan: rawKpi.debtYuan,
        qualified: rawKpi.qualified, discountRate: rawKpi.discountRate,
        fullPriceCents: rawKpi.fullPriceCents, fullPriceYuan: rawKpi.fullPriceYuan,
        quoteCents: rawKpi.quoteCents, quoteYuan: rawKpi.quoteYuan, quoteLabel: rawKpi.quoteLabel,
        regionalAwardCents: rawKpi.regionalAwardCents, regionalAwardYuan: rawKpi.regionalAwardYuan
      };
      // 本城市全部团长与全部用户（严格按 regionAgentId 归属过滤：每个账号只隶属于一个区域代理）
      const { maskNickname, maskPhone } = require('../util');
      const bound = (await listUsersByAgent(h.ctx.store, agent.id))
        .filter(u => u && u.role !== 'employee' && u.isEmployee !== true);
      const teams = await loadRegionTeams(h.ctx.store, [agent.id]);
      const teamByLeader = new Map(teams.map(t => [t.leaderUserId, t]));
      const leaders = [];
      for (const u of bound.filter(x => x.isLeader)) {
        const tm = teamByLeader.get(u.id) || null;
        leaders.push({
          userId: u.id, nickname: maskNickname(u.nickname || '团长'), phoneMask: maskPhone(u.phone || ''),
          level: Number(u.level) || 1, city: u.city || agent.cityName || '',
          leaderStatus: u.leaderStatus || 'active', teamName: tm ? tm.teamName : '',
          teamId: tm ? tm.teamId : null, teamMemberCount: tm ? tm.memberCount : 0,
          allowMemberInvite: tm ? tm.allowMemberInvite : false,
          expireAt: u.roleExpireAt || null,
          expireDateText: u.roleExpireAt ? new Date(Number(u.roleExpireAt)).toISOString().slice(0, 10) : '',
          createdAt: u.createdAt || null
        });
      }
      leaders.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      const users = bound.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).map(u => ({
        userId: u.id, nickname: maskNickname(u.nickname || '用户'), phoneMask: maskPhone(u.phone || ''),
        level: Number(u.level) || 1, city: u.city || agent.cityName || '',
        opened: !!u.opened, isLeader: !!u.isLeader, role: u.role || 'normal',
        createdAt: u.createdAt || null
      }));
      return {
        orgType, agent, kpi, leaders, users, teams,
        counts: {
          leaders: leaders.length, users: users.length,
          teams: teams.length, teamMembers: teams.reduce((s, t) => s + (Number(t.memberCount) || 0), 0)
        },
        cities, cityCount: cities.length, selectedAgentId: agent.id,
        cityNames: cities.map(c => c.cityName).filter(Boolean)
      };
    }
    const team = await h.ctx.store.get('teams', orgId).catch(() => null);
    const members = (await h.ctx.store.findBy('team_members', 'teamId', orgId).catch(() => [])).filter(m => m.status === 'active');
    return { orgType, team: team ? { id: team.id, name: team.name, status: team.status, leaderId: team.leaderId, createdAt: team.createdAt } : null, memberCount: members.length, cities: [], cityCount: 0 };
  });

  /* ---------- 对账管理（区域代理津贴 / 员工贡献 / 提现，按月汇总） ---------- */
  router.get('/api/partner/reconciliation', { auth: 'partner' }, async (h) => {
    const { orgType, orgId, orgIds, userId } = orgOf(h);
    const cities = await loadOrgCities(h, orgType, orgIds);
    const activeIds = cities.length ? cities.map(c => c.id) : orgIds;
    const selectedId = cities.some(c => c.id === orgId) ? orgId : (activeIds[0] || orgId);
    return rolesSvc.getPartnerReconciliation(h.ctx, {
      userId, orgType, orgIds: activeIds, selectedAgentId: selectedId,
      year: h.query && h.query.year, month: h.query && h.query.month
    });
  });

  /* ---------- 提现（与小程序共用同一余额与提现记录，需登录密码二次确认） ---------- */
  router.get('/api/partner/withdraw-rules', { auth: 'partner' }, async (h) => getWithdrawRules(h.ctx.store));
  router.post('/api/partner/withdraw-preview', { auth: 'partner', signed: true }, async (h) => {
    const user = await h.ctx.store.get('users', h.partner.userId);
    if (!user) throw notFound('账号关联用户不存在');
    return withdrawSvc.withdrawPreview(h.ctx, user, Number(h.body && h.body.amountCents));
  });
  router.get('/api/partner/withdraws', { auth: 'partner' }, async (h) => {
    const user = await h.ctx.store.get('users', h.partner.userId);
    if (!user) throw notFound('账号关联用户不存在');
    return withdrawSvc.listUserWithdraws(h.ctx, user);
  });
  router.post('/api/partner/withdraws', { auth: 'partner', signed: true, finRate: 'withdrawPerMin' }, async (h) => {
    const user = await h.ctx.store.get('users', h.partner.userId);
    if (!user) throw notFound('账号关联用户不存在');
    if (!h.body || !h.body.confirmPassword) throw forbidden('请输入登录密码确认提现');
    return withdrawSvc.createWithdraw(h.ctx, user, h.body, h.meta, { partner: h.partner });
  });
  router.post('/api/partner/withdraws/:id/cancel', { auth: 'partner', signed: true }, async (h) => {
    const user = await h.ctx.store.get('users', h.partner.userId);
    if (!user) throw notFound('账号关联用户不存在');
    return withdrawSvc.cancelWithdraw(h.ctx, user, h.params.id, h.meta);
  });
}

module.exports = { registerPartnerRoutes, loadRegionTeams };
