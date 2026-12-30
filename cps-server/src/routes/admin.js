'use strict';

const auth = require('../services/auth');
const configSvc = require('../services/config');
const adminSvc = require('../services/admin');
const channelWatchSvc = require('../services/channelWatch');
const clientConfigSvc = require('../services/clientConfig');
const featureChannelsSvc = require('../services/featureChannels');
const channelPoolSvc = require('../services/channelPool');
const channelRotationSvc = require('../services/channelRotation');
const adminActivitiesSvc = require('../services/adminActivities');
const catalogSvc = require('../services/catalog');
const cityCatalogSvc = require('../services/cityCatalog');
const promotersSvc = require('../services/promoters');
const ordersSvc = require('../services/orders');
const financeSvc = require('../services/finance');
const withdrawSvc = require('../services/withdraw');
const profitSharingSvc = require('../services/profitSharing');
const orderRecovery = require('../services/orderRecovery');
const rolesSvc = require('../services/roles');
const accountsSvc = require('../services/accounts');
const employeesSvc = require('../services/employees');
const { badRequest, forbidden, notFound, conflict, newId, yuan } = require('../util');

function actorOf(h) {
  return { type: 'admin', id: h.admin.id, name: h.admin.name, role: h.admin.role, username: h.admin.username };
}

function registerAdminRoutes(router) {
  /* ---------- 登录 / 会话 ---------- */
  router.post('/api/admin/auth/login', { auth: 'none', rate: 'login', signed: false, publicWrite: true }, async (h) => {
    const res = await auth.adminLogin(h.ctx, h.body, h.meta);
    h.setCookie('cps_admin_sid', res.token, Math.floor((res.expiresAt - Date.now()) / 1000));
    const out = { ok: true, user: res.user, csrfToken: res.csrfToken, expiresAt: res.expiresAt };
    if (h.ctx.config.authExposeToken) out.token = res.token;
    return out;
  });
  router.post('/api/admin/auth/logout', { auth: 'admin', signed: true, allowMustChange: true }, async (h) => {
    await auth.logoutSession(h.ctx, 'admin_sessions', h.session.id, actorOf(h), h.meta);
    h.clearCookie('cps_admin_sid');
    return { ok: true };
  });
  router.get('/api/admin/auth/me', { auth: 'admin', allowMustChange: true }, async (h) => ({
    user: auth.publicAdmin(h.admin), csrfToken: h.session.csrfSecret,
    mustChangePassword: !!h.admin.mustChangePassword, accountType: h.admin.accountType || 'platform'
  }));
  router.post('/api/admin/me/password', { auth: 'admin', signed: true, allowMustChange: true }, async (h) => accountsSvc.changeOwnPassword(h.ctx, h.admin, h.body, { ...h.meta, sessionId: h.session.id }));
  // 第二复核人生成一次性授权（需用自己的管理员会话调用）
  router.post('/api/admin/review-grants', { auth: 'admin', signed: true }, async (h) => configSvc.createReviewGrant(h.ctx, actorOf(h), h.body, h.meta));

  /* ---------- 工作台 ---------- */
  router.get('/api/admin/dashboard', { auth: 'admin', perm: 'dashboard:read' }, async (h) => adminSvc.dashboard(h.ctx));

  /* ---------- 渠道与供给 ---------- */
  router.get('/api/admin/channels', { auth: 'admin', perm: 'channels:read' }, async (h) => adminSvc.listChannels(h.ctx));
  router.post('/api/admin/channels/custom', { auth: 'admin', perm: 'channels:write', signed: true }, async (h) => adminSvc.createChannelDef(h.ctx, actorOf(h), h.body, h.meta));
  router.put('/api/admin/channels/:key', { auth: 'admin', perm: 'channels:write', signed: true }, async (h) => adminSvc.saveChannel(h.ctx, actorOf(h), h.params.key, h.body, h.meta));
  router.post('/api/admin/channels/:key/test', { auth: 'admin', perm: 'channels:write', signed: true }, async (h) => adminSvc.testChannelEndpoint(h.ctx, actorOf(h), h.params.key, h.meta));
  router.get('/api/admin/channel-tests', { auth: 'admin', perm: 'channels:read' }, async (h) => adminSvc.listChannelTests(h.ctx, h.query));
  router.get('/api/admin/slots', { auth: 'admin', perm: 'channels:read' }, async (h) => adminSvc.listSlots(h.ctx, h.query));
  router.post('/api/admin/slots', { auth: 'admin', perm: 'channels:write', signed: true }, async (h) => adminSvc.upsertSlot(h.ctx, actorOf(h), h.body, h.meta));
  router.delete('/api/admin/slots/:id', { auth: 'admin', perm: 'channels:write', signed: true }, async (h) => adminSvc.deleteSlot(h.ctx, actorOf(h), h.params.id, h.meta));
  router.get('/api/admin/supply', { auth: 'admin', perm: 'channels:read' }, async (h) => adminSvc.listSupply(h.ctx));
  router.put('/api/admin/supply/:id', { auth: 'admin', perm: 'channels:write', signed: true }, async (h) => adminSvc.updateSupply(h.ctx, actorOf(h), h.params.id, h.body, h.meta));
  router.get('/api/admin/sync-tasks', { auth: 'admin', perm: 'channels:read' }, async (h) => adminSvc.listSyncTasks(h.ctx));
  router.post('/api/admin/sync-tasks/:key/run', { auth: 'admin', perm: 'channels:write', signed: true }, async (h) => adminSvc.triggerSync(h.ctx, actorOf(h), h.params.key, { ...h.meta, searchText: h.body && h.body.searchText }));
  // 同城目录预热进度与手动控制（后台预热 356 城，可断点续跑）
  router.get('/api/admin/city-catalog', { auth: 'admin', perm: 'channels:read' }, async (h) => {
    const q = await h.ctx.store.query('city_catalogs', { limit: 400, offset: 0 });
    const items = (q.items || []).map(r => ({ city: r.city, cityId: r.cityId, count: r.count, okFeeds: r.okFeeds, feeds: r.feeds, syncedAt: r.syncedAt, failedAt: r.failedAt, errors: r.errors || [] }));
    items.sort((a, b) => (Number(b.count) || 0) - (Number(a.count) || 0));
    return { total: Number(q.total) || 0, items, warmup: cityCatalogSvc.warmupStatus() };
  });
  router.post('/api/admin/city-catalog/warmup', { auth: 'admin', perm: 'channels:write', signed: true }, async (h) => {
    const body = h.body || {};
    return cityCatalogSvc.startWarmup(h.ctx, { deep: !!body.deep, force: !!body.force, city: body.city ? String(body.city) : '' });
  });
  router.post('/api/admin/city-catalog/warmup/stop', { auth: 'admin', perm: 'channels:write', signed: true }, async () => cityCatalogSvc.stopWarmup());
  /* ---------- 渠道活动（CPS 政策）与渠道变动巡检 ---------- */
  router.get('/api/admin/channel-campaigns', { auth: 'admin', perm: 'channels:read' }, async (h) => channelWatchSvc.listCampaigns(h.ctx, h.query));
  router.post('/api/admin/channel-campaigns', { auth: 'admin', perm: 'channels:write', signed: true }, async (h) => channelWatchSvc.createCampaign(h.ctx, actorOf(h), h.body, h.meta));
  router.put('/api/admin/channel-campaigns/:id', { auth: 'admin', perm: 'channels:write', signed: true }, async (h) => channelWatchSvc.updateCampaign(h.ctx, actorOf(h), h.params.id, h.body, h.meta));
  router.delete('/api/admin/channel-campaigns/:id', { auth: 'admin', perm: 'channels:write', signed: true }, async (h) => channelWatchSvc.deleteCampaign(h.ctx, actorOf(h), h.params.id, h.meta));
  router.post('/api/admin/channel-campaigns/:id/verify', { auth: 'admin', perm: 'channels:write', signed: true }, async (h) => channelWatchSvc.verifyCampaign(h.ctx, actorOf(h), h.params.id, h.meta));
  router.get('/api/admin/channel-watch/config', { auth: 'admin', perm: 'channels:read' }, async (h) => channelWatchSvc.getWatchConfigForAdmin(h.ctx));
  router.put('/api/admin/channel-watch/config', { auth: 'admin', perm: 'channels:write', signed: true }, async (h) => channelWatchSvc.updateWatchConfig(h.ctx, actorOf(h), h.body, h.meta));
  router.get('/api/admin/channel-watch/status', { auth: 'admin', perm: 'channels:read' }, async (h) => channelWatchSvc.getWatchStatus(h.ctx));
  router.get('/api/admin/channel-watch/changes', { auth: 'admin', perm: 'channels:read' }, async (h) => channelWatchSvc.listChanges(h.ctx, h.query));
  router.post('/api/admin/channel-watch/changes/:id/resolve', { auth: 'admin', perm: 'channels:write', signed: true }, async (h) => channelWatchSvc.resolveChange(h.ctx, actorOf(h), h.params.id, h.meta));
  router.post('/api/admin/channel-watch/run', { auth: 'admin', perm: 'channels:write', signed: true }, async (h) => channelWatchSvc.triggerWatch(h.ctx, actorOf(h), h.meta));

  /* ---------- 商品与内容 ---------- */
  router.get('/api/admin/products', { auth: 'admin', perm: 'catalog:read' }, async (h) => catalogSvc.adminListProducts(h.ctx, h.query));
  router.post('/api/admin/products', { auth: 'admin', perm: 'catalog:write', signed: true }, async (h) => catalogSvc.adminCreateProduct(h.ctx, actorOf(h), h.body, h.meta));
  router.put('/api/admin/products/:id', { auth: 'admin', perm: 'catalog:write', signed: true }, async (h) => catalogSvc.adminUpdateProduct(h.ctx, actorOf(h), h.params.id, h.body, h.meta));
  router.get('/api/admin/mappings', { auth: 'admin', perm: 'catalog:read' }, async (h) => catalogSvc.listMappings(h.ctx, h.query));
  router.post('/api/admin/mappings', { auth: 'admin', perm: 'catalog:write', signed: true }, async (h) => catalogSvc.createMapping(h.ctx, actorOf(h), h.body, h.meta));
  router.post('/api/admin/mappings/:id/review', { auth: 'admin', perm: 'catalog:write', signed: true }, async (h) => catalogSvc.reviewMapping(h.ctx, actorOf(h), h.params.id, h.body.action, h.body.reason, h.meta));
  router.get('/api/admin/activities', { auth: 'admin', perm: 'catalog:read' }, async (h) => catalogSvc.listActivities(h.ctx, h.query));
  router.post('/api/admin/activities', { auth: 'admin', perm: 'catalog:write', signed: true }, async (h) => catalogSvc.adminUpsertActivity(h.ctx, actorOf(h), h.body, h.meta));
  // 管理端活动中心：同步 CPS 平台活动、清理失效活动/链接、生成参与链接
  router.post('/api/admin/activities/sync', { auth: 'admin', perm: 'catalog:write', signed: true }, async (h) => adminActivitiesSvc.syncCpsActivities(h.ctx, actorOf(h), h.meta));
  router.post('/api/admin/activities/maintain', { auth: 'admin', perm: 'catalog:write', signed: true }, async (h) => adminActivitiesSvc.maintainActivities(h.ctx, actorOf(h), h.body, h.meta));
  router.post('/api/admin/activities/:id/link', { auth: 'admin', perm: 'catalog:write', signed: true }, async (h) => adminActivitiesSvc.previewActivityLink(h.ctx, actorOf(h), h.params.id, h.meta));
  router.post('/api/admin/activities/:id/status', { auth: 'admin', perm: 'catalog:write', signed: true }, async (h) => adminActivitiesSvc.setActivityStatus(h.ctx, actorOf(h), h.params.id, h.body, h.meta));
  router.post('/api/admin/activities/:id/display', { auth: 'admin', perm: 'catalog:write', signed: true }, async (h) => adminActivitiesSvc.setActivityDisplay(h.ctx, actorOf(h), h.params.id, h.body, h.meta));
  /* ---------- 功能渠道分配（任意功能可单独设置优先渠道） ---------- */
  router.get('/api/admin/feature-channels', { auth: 'admin', perm: 'channels:read' }, async (h) => featureChannelsSvc.listFeatureChannels(h.ctx));
  router.put('/api/admin/feature-channels/:key', { auth: 'admin', perm: 'channels:write', signed: true }, async (h) => featureChannelsSvc.saveFeatureChannel(h.ctx, actorOf(h), h.params.key, h.body, h.meta));
  router.get('/api/admin/channel-pool', { auth: 'admin', perm: 'channels:read' }, async (h) => channelPoolSvc.getAdminState(h.ctx));
  router.put('/api/admin/channel-pool', { auth: 'admin', perm: 'channels:write', signed: true }, async (h) => channelPoolSvc.saveConfig(h.ctx, actorOf(h), h.body, h.meta));
  router.post('/api/admin/channel-pool/compare', { auth: 'admin', perm: 'channels:write', signed: true }, async (h) => channelPoolSvc.runCompare(h.ctx, { ...(h.body || {}), actor: actorOf(h) }));
  /* 渠道轮换与收益：各功能当前主渠道 / 最近更换时间 / 轮换变更记录 / 分渠道订单 GMV 佣金 */
  router.get('/api/admin/channel-rotation', { auth: 'admin', perm: 'channels:read' }, async (h) => {
    const ctx = h.ctx;
    const query = h.query || {};
    const [poolState, rotationList, profit, featureState] = await Promise.all([
      channelPoolSvc.getAdminState(ctx),
      channelRotationSvc.listRotations(ctx, { limit: 200 }),
      adminSvc.reportChannelProfit(ctx, query),
      featureChannelsSvc.listFeatureChannels(ctx)
    ]);
    const reportPools = (poolState.report && poolState.report.pools) || {};
    const lastMap = channelRotationSvc.latestByPool(rotationList.items);
    const pools = (poolState.defs || []).map((d) => {
      const rep = reportPools[d.key] || null;
      return {
        key: d.key,
        name: d.name,
        scene: d.scene,
        platform: d.platform || '',
        enabled: d.enabled !== false,
        intervalMinutes: d.intervalMinutes,
        candidates: d.channels || [],
        status: rep ? rep.status : 'never',
        winner: rep ? rep.winner || null : null,
        winnerName: rep ? rep.winnerName || '' : '',
        winnerScore: rep ? Number(rep.winnerScore) || 0 : 0,
        comparedAt: rep ? rep.comparedAt || null : null,
        ranking: rep && Array.isArray(rep.channels) ? rep.channels.map(c => ({
          key: c.key, name: c.name, isDirect: !!c.isDirect, type: c.type || '',
          validCount: Number(c.validCount) || 0, score: Number(c.score) || 0,
          overlapGroups: Number(c.overlapGroups) || 0, winGroups: Number(c.winGroups) || 0
        })) : [],
        lastChange: lastMap.get(d.key) || null
      };
    });
    return {
      generatedAt: Date.now(),
      pools,
      rotations: rotationList.items,
      rotationCount: rotationList.total,
      poolReportGeneratedAt: (poolState.report && poolState.report.generatedAt) || null,
      profit,
      featureState
    };
  });
  router.get('/api/admin/resource-slots', { auth: 'admin', perm: 'catalog:read' }, async (h) => catalogSvc.listResourceSlots(h.ctx));
  router.post('/api/admin/resource-slots', { auth: 'admin', perm: 'catalog:write', signed: true }, async (h) => catalogSvc.adminUpsertResourceSlot(h.ctx, actorOf(h), h.body, h.meta));
  router.get('/api/admin/sensitive-words', { auth: 'admin', perm: 'catalog:read' }, async (h) => catalogSvc.listSensitiveWords(h.ctx));
  router.post('/api/admin/sensitive-words', { auth: 'admin', perm: 'catalog:write', signed: true }, async (h) => catalogSvc.adminAddSensitiveWord(h.ctx, actorOf(h), h.body, h.meta));
  router.delete('/api/admin/sensitive-words/:id', { auth: 'admin', perm: 'catalog:write', signed: true }, async (h) => catalogSvc.adminRemoveSensitiveWord(h.ctx, actorOf(h), h.params.id, h.meta));
  router.get('/api/admin/search/config', { auth: 'admin', perm: 'catalog:read' }, async (h) => adminSvc.getSearchConfig(h.ctx));
  router.put('/api/admin/search/config', { auth: 'admin', perm: 'catalog:write', signed: true }, async (h) => adminSvc.updateSearchConfig(h.ctx, actorOf(h), h.body, h.meta));
  // 用户端动态运行配置（平台选项/白名单/默认平台）：中台保存后下发，后续加平台/改入口无需重发小程序
  router.get('/api/admin/client-config', { auth: 'admin', perm: 'catalog:read' }, async (h) => clientConfigSvc.getClientConfigForAdmin(h.ctx));
  router.put('/api/admin/client-config', { auth: 'admin', perm: 'catalog:write', signed: true }, async (h) => clientConfigSvc.updateClientConfig(h.ctx, actorOf(h), h.body, h.meta));
  router.post('/api/admin/content/inspect', { auth: 'admin', perm: 'catalog:write', signed: true }, async (h) => catalogSvc.adminContentInspect(h.ctx, actorOf(h), h.body, h.meta));
  router.get('/api/admin/content/inspections', { auth: 'admin', perm: 'catalog:read' }, async (h) => {
    const res = await h.ctx.store.query('content_inspections', { orderBy: 'createdAt', orderDir: 'desc', limit: Math.min(200, Number(h.query.limit) || 100), offset: 0 });
    return res.items;
  });

  /* ---------- 分润 / 等级配置 ---------- */
  router.get('/api/admin/configs/commission', { auth: 'admin', perm: 'config:read' }, async (h) => ({ config: await configSvc.getCommissionConfig(h.ctx.store) }));
  router.put('/api/admin/configs/commission', { auth: 'admin', perm: 'config:write', signed: true }, async (h) => configSvc.publishCommissionConfig(h.ctx, actorOf(h), h.body, h.meta));
  /* ---------- 分账系统配置（后台配置实时同步到小程序端） ---------- */
  router.get('/api/admin/profit-sharing/config', { auth: 'admin', perm: 'config:read' }, async (h) => profitSharingSvc.adminGetConfig(h.ctx));
  router.put('/api/admin/profit-sharing/config', { auth: 'admin', perm: 'config:write', signed: true }, async (h) => profitSharingSvc.updateProfitSharingConfig(h.ctx, actorOf(h), h.body, h.meta));
  router.get('/api/admin/configs/promoter-levels', { auth: 'admin', perm: 'config:read' }, async (h) => ({ levels: await configSvc.getPromoterLevels(h.ctx.store) }));
  router.put('/api/admin/configs/promoter-levels', { auth: 'admin', perm: 'config:write', signed: true }, async (h) => configSvc.publishPromoterLevels(h.ctx, actorOf(h), h.body, h.meta));
  router.get('/api/admin/configs/versions', { auth: 'admin', perm: 'config:read' }, async (h) => {
    const where = {};
    if (h.query.key) where.key = String(h.query.key).slice(0, 40);
    const res = await h.ctx.store.query('config_versions', { where, orderBy: 'createdAt', orderDir: 'desc', limit: 100, offset: 0 });
    return res.items;
  });
  router.post('/api/admin/configs/rollback', { auth: 'admin', perm: 'config:write', signed: true }, async (h) => configSvc.rollbackConfigVersion(h.ctx, actorOf(h), h.body, h.meta));

  /* ---------- 用户与推客 ---------- */
  router.get('/api/admin/users', { auth: 'admin', perm: 'users:read' }, async (h) => adminSvc.adminListUsers(h.ctx, h.query));
  // 城市用户热力地图：按市级聚合用户数 / 今日新增 / 近 7 日活跃（需在 /users/:id 之前注册，避免被当成用户 ID）
  router.get('/api/admin/users/city-map', { auth: 'admin', perm: 'users:read' }, async (h) => adminSvc.adminUserCityMap(h.ctx));
  // 用户 / 推客 / 团长 / 区域代理：按时段查看个人、团队、下游与每笔订单佣金
  router.get('/api/admin/users/:id/team-report', { auth: 'admin', perm: 'users:read' }, async (h) => adminSvc.adminUserTeamReport(h.ctx, h.params.id, h.query));
  router.get('/api/admin/users/:id', { auth: 'admin', perm: 'users:read' }, async (h) => {
    const detail = await adminSvc.adminUserDetail(h.ctx, h.params.id);
    const { hasPerm } = require('../http/permissions');
    if (!hasPerm(h.admin.role, 'finance:read')) {
      // 最小权限：无财务权限角色不返回分润流水与内部费率
      detail.recentFlows = [];
    }
    return detail;
  });
  router.post('/api/admin/users/:id/risk', { auth: 'admin', perm: 'users:write', signed: true }, async (h) => adminSvc.adminSetUserRisk(h.ctx, actorOf(h), h.params.id, h.body, h.meta));
  router.get('/api/admin/promoters', { auth: 'admin', perm: 'promoters:read' }, async (h) => promotersSvc.listPromoters(h.ctx, h.query));
  router.post('/api/admin/promoters/:userId/level', { auth: 'admin', perm: 'promoters:write', signed: true }, async (h) => promotersSvc.adminAdjustPromoterLevel(h.ctx, actorOf(h), h.params.userId, h.body, h.meta));
  router.post('/api/admin/promoters/:userId/commission-override', { auth: 'admin', perm: 'config:write', signed: true }, async (h) => promotersSvc.adminSetUserCommissionOverride(h.ctx, actorOf(h), h.params.userId, h.body, h.meta));
  router.get('/api/admin/leaders', { auth: 'admin', perm: 'leaders:read' }, async (h) => {
    const statuses = ['active', 'suspended', 'frozen', 'revoked'];
    const usersMap = new Map();
    for (const st of statuses) {
      for (const u of await h.ctx.store.findBy('users', 'leaderStatus', st)) usersMap.set(u.id, u);
    }
    const agentCache = new Map();
    const agentInfoOf = async (agentId) => {
      if (!agentId) return null;
      if (agentCache.has(agentId)) return agentCache.get(agentId);
      let info = { id: agentId, cityName: '', agentName: '', userId: null };
      try {
        const ag = await h.ctx.store.get('region_agents', agentId);
        if (ag) {
          const au = ag.userId ? await h.ctx.store.get('users', ag.userId).catch(() => null) : null;
          info = {
            id: agentId, cityName: ag.cityName || '', userId: ag.userId || null,
            agentName: (au && au.nickname) || (ag.cityName ? `${ag.cityName}区域经理` : '区域经理')
          };
        }
      } catch (e) { /* 归属区域经理缺失时仍展示未归属 */ }
      agentCache.set(agentId, info);
      return info;
    };
    const out = [];
    for (const u of usersMap.values()) {
      const team = u.leaderTeamId ? await h.ctx.store.get('teams', u.leaderTeamId) : null;
      const memberRows = team
        ? (await h.ctx.store.findBy('team_members', 'teamId', team.id)).filter(m => m.status === 'active' && m.role !== 'leader' && m.userId !== u.id)
        : [];
      const ordersAgg = team ? await h.ctx.store.aggregate('orders', { where: { teamId: team.id } }) : { count: 0 };
      const agent = await agentInfoOf(u.regionAgentId || null);
      out.push({
        userId: u.id, nickname: u.nickname, level: u.level, isLeader: !!u.isLeader, leaderStatus: u.leaderStatus || null,
        teamId: team ? team.id : null, teamName: team ? team.name : null, teamStatus: team ? team.status : null,
        teamDescription: team ? (team.description || '') : '', teamNotice: team ? (team.notice || '') : '',
        teamAllowMemberInvite: !!(team && team.allowMemberInvite === true),
        teamShowLeaderboard: !team || team.showLeaderboard !== false,
        teamCreatedAt: team ? (team.createdAt || null) : null,
        memberCount: memberRows.length, peopleCount: memberRows.length + (team && team.status === 'active' ? 1 : 0),
        regionAgentId: u.regionAgentId || null,
        regionAgentName: agent ? agent.agentName : '',
        regionAgentCity: agent ? agent.cityName : (u.regionAgentCity || ''),
        roleExpireAt: u.roleExpireAt || null, roleSource: u.roleSource || null,
        expireDateText: u.roleExpireAt ? new Date(Number(u.roleExpireAt)).toISOString().slice(0, 10) : null,
        members: memberRows.length, orders: ordersAgg.count, riskStatus: u.riskStatus,
        protectedMonth: u.protectedMonth || null, leaderApprovedAt: u.leaderApprovedAt || null, consecutiveMissed: u.leaderConsecutiveMissed || 0
      });
    }
    const activeTeams = out.filter(x => x.teamId && x.teamStatus === 'active')
      .sort((a, b) => (Number(b.teamCreatedAt) || 0) - (Number(a.teamCreatedAt) || 0));
    const groupMap = new Map();
    // 先放入所有在营区域经理（含 0 团队），便于管理端查看每位区域经理名下团队数
    try {
      const agentsRes = await h.ctx.store.query('region_agents', { where: { status: 'active' }, limit: 5000, offset: 0, skipCount: true });
      for (const ag of (agentsRes.items || [])) {
        if (!ag || !ag.id) continue;
        const info = await agentInfoOf(ag.id);
        groupMap.set(ag.id, {
          regionAgentId: ag.id,
          regionAgentName: (info && info.agentName) || ag.cityName || '区域经理',
          cityName: (info && info.cityName) || ag.cityName || '',
          teamCount: 0, memberCount: 0, teams: []
        });
      }
    } catch (e) { /* 区域经理列表读取失败不影响团长团队统计 */ }
    for (const t of activeTeams) {
      const key = t.regionAgentId || '__unassigned__';
      if (!groupMap.has(key)) {
        groupMap.set(key, {
          regionAgentId: t.regionAgentId || null,
          regionAgentName: t.regionAgentName || '未归属区域经理',
          cityName: t.regionAgentCity || '',
          teamCount: 0, memberCount: 0, teams: []
        });
      }
      const g = groupMap.get(key);
      g.teamCount += 1;
      g.memberCount += Number(t.memberCount) || 0;
      g.teams.push({
        teamId: t.teamId, teamName: t.teamName || '未命名团队',
        leaderUserId: t.userId, leaderNickname: t.nickname || '团长',
        memberCount: Number(t.memberCount) || 0, peopleCount: Number(t.peopleCount) || 0,
        allowMemberInvite: !!t.teamAllowMemberInvite, showLeaderboard: t.teamShowLeaderboard !== false,
        createdAt: t.teamCreatedAt || null
      });
    }
    const byAgent = Array.from(groupMap.values()).sort((a, b) => (b.teamCount - a.teamCount) || (b.memberCount - a.memberCount));
    const summary = {
      teams: activeTeams.length,
      teamMembers: activeTeams.reduce((s, t) => s + (Number(t.memberCount) || 0), 0),
      closedTeams: out.filter(x => x.teamId && x.teamStatus && x.teamStatus !== 'active').length,
      agentsWithTeams: byAgent.filter(g => g.regionAgentId).length,
      leadersWithTeam: activeTeams.length
    };
    const applies = await h.ctx.store.query('leader_applies', { orderBy: 'createdAt', orderDir: 'desc', limit: 100, offset: 0 });
    return { leaders: out, applies: applies.items, summary, byAgent };
  });
  router.post('/api/admin/leaders/:userId/grant', { auth: 'admin', perm: 'leaders:write', signed: true }, async (h) => rolesSvc.adminGrantLeader(h.ctx, actorOf(h), h.params.userId, h.body, h.meta));
  router.post('/api/admin/leaders/:userId/action', { auth: 'admin', perm: 'leaders:write', signed: true }, async (h) => promotersSvc.adminLeaderAction(h.ctx, actorOf(h), h.params.userId, h.body, h.meta));
  router.get('/api/admin/leader-reviews', { auth: 'admin', perm: 'leaders:read' }, async (h) => {
    const where = {};
    if (h.query.leaderId) where.leaderId = String(h.query.leaderId).slice(0, 80);
    const res = await h.ctx.store.query('leader_monthly_reviews', { where, orderBy: 'createdAt', orderDir: 'desc', limit: 200, offset: 0 });
    return res.items;
  });
  router.post('/api/admin/leader-reviews/run', { auth: 'admin', perm: 'leaders:write', signed: true }, async (h) => promotersSvc.runLeaderMonthlyReview(h.ctx, { month: h.body.month, actor: actorOf(h) }));
  router.get('/api/admin/invites', { auth: 'admin', perm: 'promoters:read' }, async (h) => {
    const res = await h.ctx.store.query('user_relations', { orderBy: 'createdAt', orderDir: 'desc', limit: 300, offset: 0 });
    return res.items;
  });

  /* ---------- 订单与归因 ---------- */
  router.get('/api/admin/orders', { auth: 'admin', perm: 'orders:read' }, async (h) => ordersSvc.listAdminOrders(h.ctx, h.query));
  router.get('/api/admin/orders/:id', { auth: 'admin', perm: 'orders:read' }, async (h) => {
    const o = await h.ctx.store.get('orders', h.params.id);
    if (!o) throw notFound('订单不存在');
    const flows = await h.ctx.store.findBy('profit_flows', 'orderId', o.id).catch(() => []);
    const snapshot = (await h.ctx.store.get('commission_snapshots', o.id).catch(() => null)) || o.commissionSnapshot || null;
    // 订单全链路角色信息：下单用户、上级（分享人 / 邀请人）、团长、区域经理、员工
    const { decryptField } = require('../security/crypto');
    const roleOf = d => d.role || (d.isEmployee ? 'employee' : (d.isLeader ? 'leader' : (d.opened ? 'promoter' : 'normal')));
    const roleLabels = { normal: '普通用户', promoter: '推客', leader: '团长', region_agent: '区域代理', employee: '员工' };
    const viewUser = (d) => {
      if (!d) return null;
      let fullPhone = '';
      if (d.phoneEnc) { try { fullPhone = decryptField(d.phoneEnc, h.ctx.config.fieldKey); } catch (e) { /* 解密失败回退脱敏 */ } }
      const role = roleOf(d);
      return {
        id: d.id, nickname: d.nickname || '', phone: fullPhone || d.phoneMask || '', phoneMask: d.phoneMask || '',
        role, roleLabel: roleLabels[role] || role, level: Number(d.level || 1), isLeader: !!d.isLeader, opened: !!d.opened,
        city: d.serviceCity || d.city || ''
      };
    };
    const buyerDoc = o.buyerId ? await h.ctx.store.get('users', o.buyerId).catch(() => null) : null;
    const sharerDoc = o.sharerId ? await h.ctx.store.get('users', o.sharerId).catch(() => null) : null;
    const inviterId = (buyerDoc && buyerDoc.inviterId) || null;
    const inviterDoc = inviterId ? await h.ctx.store.get('users', inviterId).catch(() => null) : null;
    const leaderId = o.leaderId || (snapshot && snapshot.leaderId) || null;
    const leaderDoc = leaderId ? await h.ctx.store.get('users', leaderId).catch(() => null) : null;
    const regionalAgentId = o.regionalAgentId || (snapshot && snapshot.regionalAgentId) || null;
    const agentDoc = regionalAgentId ? await h.ctx.store.get('users', regionalAgentId).catch(() => null) : null;
    const employeeDoc = o.employeeId ? await h.ctx.store.get('users', o.employeeId).catch(() => null) : null;
    const baseView = ordersSvc.adminOrderView(o);
    return {
      ...baseView, immutableSnapshot: snapshot, flows,
      buyer: viewUser(buyerDoc), sharer: viewUser(sharerDoc), inviter: viewUser(inviterDoc),
      leader: viewUser(leaderDoc), regionalAgent: viewUser(agentDoc), employee: viewUser(employeeDoc),
      commissionBreakdown: {
        buyerSelfCents: baseView.buyerSelfCents, shareCents: baseView.shareCents, leaderCents: baseView.leaderCents,
        regionalCents: baseView.regionalCents, totalCommissionCents: baseView.totalCommissionCents,
        chainTotalCents: baseView.chainTotalCents, platformRetentionCents: baseView.platformRetentionCents,
        buyerSelfYuan: baseView.buyerSelfYuan, shareYuan: baseView.shareYuan, leaderYuan: baseView.leaderYuan,
        regionalYuan: baseView.regionalYuan, totalCommissionYuan: baseView.totalCommissionYuan,
        chainTotalYuan: yuan(baseView.chainTotalCents), platformRetentionYuan: yuan(baseView.platformRetentionCents)
      }
    };
  });
  router.post('/api/admin/orders/:id/refund', { auth: 'admin', perm: 'orders:write', signed: true }, async (h) => {
    const reason = String(h.body.reason || '').trim();
    if (!reason) throw badRequest('中台退款必须填写原因');
    const partial = h.body.partialAmount !== undefined ? Math.round(Number(h.body.partialAmount) * 100) : 0;
    if (h.body.partialAmount !== undefined && (!Number.isFinite(Number(h.body.partialAmount)) || Number(h.body.partialAmount) < 0)) throw badRequest('部分退款金额不合法');
    return ordersSvc.refundOrder(h.ctx, { orderId: h.params.id, actor: actorOf(h), allowAny: true, reason, partialAmountCents: partial }, h.meta);
  });
  router.post('/api/admin/orders/:id/channel-receipt', { auth: 'admin', perm: 'orders:write', signed: true }, async (h) => ordersSvc.adminConfirmChannelReceipt(h.ctx, actorOf(h), h.params.id, h.body, h.meta));
  router.post('/api/admin/orders/:id/settle', { auth: 'admin', perm: 'orders:write', signed: true }, async (h) => ordersSvc.adminSettleOrder(h.ctx, actorOf(h), h.params.id, h.body, h.meta));
  router.post('/api/admin/orders/:id/resume', { auth: 'admin', perm: 'orders:write', signed: true }, async (h) => {
    const reason = String(h.body.reason || '').trim();
    if (!reason) throw badRequest('恢复异常挂起订单必须填写原因');
    const order = await h.ctx.store.get('orders', h.params.id);
    if (!order) throw notFound('订单不存在');
    if (order.status !== 'suspended') throw conflict('仅异常挂起订单可执行恢复');
    const res = await ordersSvc.confirmReceipt(h.ctx, null, h.params.id, { verify: true, actor: actorOf(h) }, h.meta);
    await configSvc.audit(h.ctx.store, { action: 'admin_order_resume', module: 'orders', actor: actorOf(h), target: h.params.id, detail: { reason, ok: !!(res && res.ok), errors: res && res.errors ? res.errors : null }, ip: h.meta.ip, requestId: h.meta.requestId });
    if (!res.ok) throw conflict('订单恢复失败，分润快照校验仍未通过：' + ((res.errors && res.errors.join('；')) || '请检查配置与订单数据'));
    return res;
  });
  router.get('/api/admin/attribution/anomalies', { auth: 'admin', perm: 'orders:read' }, async (h) => {
    const [susp, dlq] = await Promise.all([
      h.ctx.store.query('orders', { where: { status: 'suspended' }, orderBy: 'createdAt', orderDir: 'desc', limit: 100, offset: 0 }),
      h.ctx.store.query('dead_letters', { in: { queue: ['webhook_order_sync', 'order_snapshot'] }, orderBy: 'createdAt', orderDir: 'desc', limit: 100, offset: 0 })
    ]);
    return { suspendedOrders: susp.items.map(ordersSvc.adminOrderView), pendingAttribution: dlq.items };
  });
  router.get('/api/admin/click-logs', { auth: 'admin', perm: 'orders:read' }, async (h) => {
    const keyword = String(h.query.keyword || '').trim().slice(0, 80);
    const res = await h.ctx.store.query('click_logs', {
      search: keyword ? { keyword, fields: ['clickToken', 'userId', 'promoterId', 'productId'] } : undefined,
      orderBy: 'createdAt', orderDir: 'desc', limit: 200, offset: 0
    });
    return res.items;
  });
  router.get('/api/admin/refunds', { auth: 'admin', perm: 'orders:read' }, async (h) => {
    const [refunded, partial, rev] = await Promise.all([
      h.ctx.store.query('orders', { in: { status: ['refunded', 'reversed'] }, orderBy: 'createdAt', orderDir: 'desc', limit: 100, offset: 0 }),
      h.ctx.store.query('orders', { range: { partialRefundedCents: { gt: 0 } }, orderBy: 'createdAt', orderDir: 'desc', limit: 100, offset: 0 }),
      h.ctx.store.query('profit_flows', { where: { type: 'reversal' }, orderBy: 'createdAt', orderDir: 'desc', limit: 200, offset: 0 })
    ]);
    const map = new Map();
    for (const o of [...refunded.items, ...partial.items]) map.set(o.id, o);
    const orders = Array.from(map.values()).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 150);
    return { orders: orders.map(ordersSvc.adminOrderView), reversals: rev.items };
  });
  router.get('/api/admin/dead-letters', { auth: 'admin', perm: 'dlq:read' }, async (h) => adminSvc.listDeadLetters(h.ctx, h.query));
  router.post('/api/admin/dead-letters/:id/retry', { auth: 'admin', perm: 'dlq:write', signed: true }, async (h) => adminSvc.retryDeadLetter(h.ctx, actorOf(h), h.params.id, h.meta));
  router.post('/api/admin/dead-letters/:id/resolve', { auth: 'admin', perm: 'dlq:write', signed: true }, async (h) => adminSvc.resolveDeadLetter(h.ctx, actorOf(h), h.params.id, h.body, h.meta));
  /* ---------- 订单找回 / 补单 ---------- */
  router.get('/api/admin/order-recovery/pending', { auth: 'admin', perm: 'orders:read' }, async (h) => orderRecovery.listPending(h.ctx, h.query));
  router.get('/api/admin/order-recovery/:id/candidates', { auth: 'admin', perm: 'orders:read' }, async (h) => orderRecovery.getCandidates(h.ctx, h.params.id));
  router.post('/api/admin/order-recovery/lookup', { auth: 'admin', perm: 'orders:read', signed: true }, async (h) => orderRecovery.lookupUpstreamOrder(h.ctx, actorOf(h), h.body, h.meta));
  router.post('/api/admin/order-recovery/resync', { auth: 'admin', perm: 'orders:write', signed: true }, async (h) => orderRecovery.resyncOrders(h.ctx, actorOf(h), h.body, h.meta));
  router.post('/api/admin/order-recovery/:id/retry', { auth: 'admin', perm: 'orders:write', signed: true }, async (h) => orderRecovery.retryDeadLetterOrder(h.ctx, actorOf(h), h.params.id, h.body, h.meta));
  router.get('/api/admin/reconciliations', { auth: 'admin', perm: 'recon:read' }, async (h) => adminSvc.listReconciliations(h.ctx, h.query));
  router.post('/api/admin/reconciliations/run', { auth: 'admin', perm: 'recon:write', signed: true }, async (h) => adminSvc.runReconciliation(h.ctx, actorOf(h), h.body, h.meta));
  router.post('/api/admin/reconciliations/:id/resolve', { auth: 'admin', perm: 'recon:write', signed: true }, async (h) => adminSvc.resolveReconciliation(h.ctx, actorOf(h), h.params.id, h.body, h.meta));
  router.get('/api/admin/channel-fees', { auth: 'admin', perm: 'recon:read' }, async (h) => {
    const res = await h.ctx.store.query('channel_fee_records', { orderBy: 'createdAt', orderDir: 'desc', limit: 200, offset: 0 });
    return res.items;
  });
  router.post('/api/admin/channel-fees', { auth: 'admin', perm: 'recon:write', signed: true }, async (h) => {
    const channelKey = String(h.body.channelKey || '');
    if (!(await require('../domain/channels').resolveChannelDef(h.ctx.store, channelKey))) throw badRequest('渠道不合法');
    const amount = Math.round(Number(h.body.amount) * 100);
    if (!Number.isFinite(amount) || amount < 0) throw badRequest('金额不合法');
    return h.ctx.store.transaction(async (tx) => {
      const doc = await tx.insert('channel_fee_records', newId('cfr'), {
        channelKey, type: h.body.type === 'annual_fee' ? 'annual_fee' : 'service_fee', period: String(h.body.period || '').slice(0, 20),
        amountCents: amount, note: String(h.body.note || '').slice(0, 200), createdBy: actorOf(h).id, createdAt: Date.now()
      });
      await configSvc.audit(tx, { action: 'channel_fee_create', module: 'finance', actor: actorOf(h), target: doc.id, detail: { channelKey, amountCents: amount }, ip: h.meta.ip, requestId: h.meta.requestId });
      return doc;
    });
  });

  /* ---------- 分润流水 / 金豆 ---------- */
  router.get('/api/admin/profit-flows', { auth: 'admin', perm: 'finance:read' }, async (h) => {
    const page = Math.max(1, Number(h.query.page) || 1);
    const limit = Math.min(500, Math.max(1, Number(h.query.limit) || 100));
    const where = {};
    if (h.query.orderId) where.orderId = String(h.query.orderId).slice(0, 80);
    if (h.query.userId) where.userId = String(h.query.userId).slice(0, 80);
    if (h.query.type) where.type = String(h.query.type).slice(0, 30);
    const res = await h.ctx.store.query('profit_flows', { where, orderBy: 'createdAt', orderDir: 'desc', limit, offset: (page - 1) * limit });
    return { total: res.total, page, pageSize: limit, items: res.items.map(f => ({ ...f, amountYuan: yuan(f.amountCents), netCYuan: yuan(f.netCCents), orderTypeLabel: f.orderType === 'team' ? '团内' : '普通' })) };
  });
  router.get('/api/admin/bean-accounts', { auth: 'admin', perm: 'finance:read' }, async (h) => {
    const page = Math.max(1, Number(h.query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(h.query.pageSize) || 50));
    const res = await h.ctx.store.query('gold_bean_accounts', { orderBy: 'availableBeans', orderDir: 'desc', limit: pageSize, offset: (page - 1) * pageSize });
    const out = [];
    for (const a of res.items) {
      const u = await h.ctx.store.get('users', a.userId);
      out.push({ ...a, nickname: u ? u.nickname : '', phoneMask: u ? u.phoneMask : '', level: u ? u.level : null });
    }
    return { total: res.total, page, pageSize, items: out };
  });
  router.get('/api/admin/bean-flows', { auth: 'admin', perm: 'finance:read' }, async (h) => {
    const where = {};
    if (h.query.userId) where.userId = String(h.query.userId).slice(0, 80);
    if (h.query.type) where.type = String(h.query.type).slice(0, 30);
    const res = await h.ctx.store.query('gold_bean_flows', { where, orderBy: 'createdAt', orderDir: 'desc', limit: 300, offset: 0 });
    return res.items;
  });
  router.get('/api/admin/exchanges', { auth: 'admin', perm: 'finance:read' }, async (h) => {
    const res = await h.ctx.store.query('exchange_records', { orderBy: 'createdAt', orderDir: 'desc', limit: 200, offset: 0 });
    return res.items.map(e => ({ ...e, amountYuan: yuan(e.amountCents) }));
  });
  router.post('/api/admin/beans/adjust', { auth: 'admin', perm: 'finance:write', signed: true }, async (h) => financeSvc.adminAdjustBeans(h.ctx, actorOf(h), h.body, h.meta));

  /* ---------- 提现与财税 ---------- */
  router.get('/api/admin/withdrawals', { auth: 'admin', perm: 'withdraw:read' }, async (h) => withdrawSvc.adminListWithdraws(h.ctx, h.query));
  router.post('/api/admin/withdrawals/:id/approve', { auth: 'admin', perm: 'withdraw:write', signed: true }, async (h) => withdrawSvc.adminApproveWithdraw(h.ctx, actorOf(h), h.params.id, h.body, h.meta));
  router.post('/api/admin/withdrawals/:id/reject', { auth: 'admin', perm: 'withdraw:write', signed: true }, async (h) => withdrawSvc.adminRejectWithdraw(h.ctx, actorOf(h), h.params.id, h.body, h.meta));
  router.post('/api/admin/withdrawals/:id/pay', { auth: 'admin', perm: 'withdraw:write', signed: true }, async (h) => withdrawSvc.adminPayWithdraw(h.ctx, actorOf(h), h.params.id, h.body, h.meta));
  router.get('/api/admin/withdraw-rules', { auth: 'admin', perm: 'withdraw:read' }, async (h) => {
    const rules = await configSvc.getWithdrawRules(h.ctx.store);
    const wechatTransfer = require('../integrations/wechatTransfer');
    return { ...rules, autoPayoutChannel: wechatTransfer.describeConfig(h.ctx.config) };
  });
  router.put('/api/admin/withdraw-rules', { auth: 'admin', perm: 'withdraw:write', signed: true }, async (h) => adminSvc.updateWithdrawRules(h.ctx, actorOf(h), h.body, h.meta));
  router.get('/api/admin/withdraw-batches', { auth: 'admin', perm: 'withdraw:read' }, async (h) => withdrawSvc.listWithdrawBatches(h.ctx));
  router.post('/api/admin/withdraw-batches', { auth: 'admin', perm: 'withdraw:write', signed: true }, async (h) => withdrawSvc.createPayoutBatch(h.ctx, actorOf(h), h.body, h.meta));
  router.post('/api/admin/withdraw-batches/:id/pay', { auth: 'admin', perm: 'withdraw:write', signed: true }, async (h) => withdrawSvc.payPayoutBatch(h.ctx, actorOf(h), h.params.id, h.body, h.meta));
  router.get('/api/admin/tax-records', { auth: 'admin', perm: 'tax:read' }, async (h) => withdrawSvc.listTaxRecords(h.ctx, h.query));
  router.get('/api/admin/fund-reconciliation', { auth: 'admin', perm: 'withdraw:read' }, async (h) => withdrawSvc.fundReconciliation(h.ctx));

  /* ---------- 风控 / 工单 ---------- */
  router.get('/api/admin/risk-rules', { auth: 'admin', perm: 'risk:read' }, async (h) => configSvc.getRiskRules(h.ctx.store));
  router.put('/api/admin/risk-rules', { auth: 'admin', perm: 'risk:write', signed: true }, async (h) => adminSvc.updateRiskRules(h.ctx, actorOf(h), h.body, h.meta));
  router.get('/api/admin/risk-events', { auth: 'admin', perm: 'risk:read' }, async (h) => adminSvc.listRiskEvents(h.ctx, h.query));
  router.post('/api/admin/risk-events/:id/handle', { auth: 'admin', perm: 'risk:write', signed: true }, async (h) => adminSvc.handleRiskEvent(h.ctx, actorOf(h), h.params.id, h.body, h.meta));
  router.get('/api/admin/tickets', { auth: 'admin', perm: 'tickets:read' }, async (h) => adminSvc.adminListTickets(h.ctx, h.query));
  router.get('/api/admin/tickets/:id', { auth: 'admin', perm: 'tickets:read' }, async (h) => adminSvc.getTicket(h.ctx, h.params.id, null));
  router.post('/api/admin/tickets/:id/reply', { auth: 'admin', perm: 'tickets:write', signed: true }, async (h) => adminSvc.replyTicket(h.ctx, actorOf(h), h.params.id, h.body, h.meta));

  /* ---------- 数据报表 ---------- */
  router.get('/api/admin/reports/overview', { auth: 'admin', perm: 'reports:read' }, async (h) => adminSvc.reportOverview(h.ctx, h.query));
  router.get('/api/admin/reports/channels', { auth: 'admin', perm: 'reports:read' }, async (h) => adminSvc.reportByChannelOrProduct(h.ctx, h.query));
  router.get('/api/admin/reports/realtime-commission', { auth: 'admin', perm: 'reports:read' }, async (h) => adminSvc.reportRealtimeCommission(h.ctx, h.query));
  router.get('/api/admin/reports/insights', { auth: 'admin', perm: 'reports:read' }, async (h) => adminSvc.reportInsights(h.ctx, h.query));
  router.get('/api/admin/reports/channel-profit', { auth: 'admin', perm: 'reports:read' }, async (h) => adminSvc.reportChannelProfit(h.ctx, h.query));
  router.get('/api/admin/reports/promoters', { auth: 'admin', perm: 'reports:read' }, async (h) => adminSvc.reportPromoters(h.ctx));
  router.get('/api/admin/reports/finance', { auth: 'admin', perm: 'reports:read' }, async (h) => adminSvc.reportFinance(h.ctx, h.query));
  router.get('/api/admin/reports/export', { auth: 'admin', perm: 'reports:export' }, async (h) => {
    const type = String(h.query.type || 'orders');
    const { filename, csv } = await adminSvc.exportCsv(h.ctx, actorOf(h), type, h.query, h.meta);
    return { __raw: true, status: 200, contentType: 'text/csv; charset=utf-8', body: csv, headers: { 'Content-Disposition': `attachment; filename="${filename}"` } };
  });

  /* ---------- 系统与权限 ---------- */
  router.get('/api/admin/system/params', { auth: 'admin', perm: 'system:read' }, async (h) => adminSvc.getSystemAdmin(h.ctx));
  router.put('/api/admin/system/params', { auth: 'admin', perm: 'system:write', signed: true }, async (h) => adminSvc.updateSystemParams(h.ctx, actorOf(h), h.body, h.meta));
  router.get('/api/admin/admin-users', { auth: 'admin', perm: 'system:read' }, async (h) => adminSvc.listAdminUsers(h.ctx));
  router.get('/api/admin/roles', { auth: 'admin', perm: 'system:read' }, async () => {
    const { listRoles } = require('../http/permissions');
    return listRoles();
  });
  router.get('/api/admin/settlement-batches', { auth: 'admin', perm: 'recon:read' }, async (h) => {
    const res = await h.ctx.store.query('settlement_batches', { orderBy: 'createdAt', orderDir: 'desc', limit: 200, offset: 0 });
    return res.items;
  });
  router.post('/api/admin/admin-users', { auth: 'admin', perm: 'admins:write', signed: true }, async (h) => adminSvc.createAdminUser(h.ctx, actorOf(h), h.body, h.meta));
  router.put('/api/admin/admin-users/:id', { auth: 'admin', perm: 'admins:write', signed: true }, async (h) => adminSvc.updateAdminUser(h.ctx, actorOf(h), h.params.id, h.body, h.meta));
  router.get('/api/admin/audit-logs', { auth: 'admin', perm: 'system:read' }, async (h) => adminSvc.listAuditLogs(h.ctx, h.query));
  router.get('/api/admin/alerts', { auth: 'admin', perm: 'system:read' }, async (h) => adminSvc.listAlerts(h.ctx, h.query));
  router.post('/api/admin/alerts/:id/resolve', { auth: 'admin', perm: 'system:write', signed: true }, async (h) => adminSvc.resolveAlert(h.ctx, actorOf(h), h.params.id, h.meta));

  /* ---------- 四级角色：套餐配置 ---------- */
  router.get('/api/admin/tier-plans', { auth: 'admin', perm: 'roles:read' }, async (h) => ({ items: await rolesSvc.getTierPlans(h.ctx.store) }));
  router.put('/api/admin/tier-plans/:key', { auth: 'admin', perm: 'roles:write', signed: true }, async (h) => rolesSvc.saveTierPlan(h.ctx, actorOf(h), { ...(h.body || {}), key: h.params.key }, h.meta));
  router.get('/api/admin/tier-plans/:key/versions', { auth: 'admin', perm: 'roles:read' }, async (h) => rolesSvc.getPlanVersions(h.ctx, h.params.key));
  router.get('/api/admin/tier-payment-info', { auth: 'admin', perm: 'roles:read' }, async (h) => rolesSvc.getPaymentInfo(h.ctx));
  router.put('/api/admin/tier-payment-info', { auth: 'admin', perm: 'roles:write', signed: true }, async (h) => rolesSvc.adminSavePaymentInfo(h.ctx, actorOf(h), h.body, h.meta));
  router.get('/api/admin/recruit-content', { auth: 'admin', perm: 'roles:read' }, async (h) => rolesSvc.getRecruitContent(h.ctx));
  router.put('/api/admin/recruit-content', { auth: 'admin', perm: 'roles:write', signed: true }, async (h) => rolesSvc.adminSaveRecruitContent(h.ctx, actorOf(h), h.body, h.meta));

  /* ---------- 角色申请审核 ---------- */
  router.get('/api/admin/tier-applications', { auth: 'admin', perm: 'applications:read' }, async (h) => rolesSvc.adminListApplications(h.ctx, h.query));
  router.get('/api/admin/tier-applications/summary', { auth: 'admin', perm: 'applications:read' }, async (h) => rolesSvc.adminApplicationSummary(h.ctx));
  router.get('/api/admin/tier-applications/:id', { auth: 'admin', perm: 'applications:read' }, async (h) => rolesSvc.adminGetApplication(h.ctx, h.admin, h.params.id));
  router.post('/api/admin/tier-applications/:id/review', { auth: 'admin', perm: 'applications:write', signed: true }, async (h) => rolesSvc.adminReviewApplication(h.ctx, actorOf(h), h.params.id, h.body, h.meta));

  /* ---------- 城市代理 / 续费 KPI / 区域经营总览 ---------- */
  router.get('/api/admin/region-agents', { auth: 'admin', perm: 'regions:read' }, async (h) => rolesSvc.adminListRegionAgents(h.ctx, h.query));
  router.post('/api/admin/region-agents/grant', { auth: 'admin', perm: 'regions:write', signed: true }, async (h) => rolesSvc.adminGrantRegionAgent(h.ctx, actorOf(h), h.body.userId, h.body, h.meta));
  router.post('/api/admin/region-agents/:id/renew', { auth: 'admin', perm: 'regions:write', signed: true }, async (h) => rolesSvc.adminRenewRegionAgent(h.ctx, actorOf(h), h.params.id, h.body, h.meta));
  router.post('/api/admin/region-agents/:id/revoke', { auth: 'admin', perm: 'regions:write', signed: true }, async (h) => rolesSvc.adminRevokeRegionAgent(h.ctx, actorOf(h), h.params.id, h.body, h.meta));
  router.get('/api/admin/region-overview', { auth: 'admin', perm: 'regions:read' }, async (h) => rolesSvc.getRegionOverview(h.ctx, h.query));

  /* ---------- 员工报备 / 员工管理 ---------- */
  router.get('/api/admin/employee-reports', { auth: 'admin', perm: 'employees:read' }, async (h) => employeesSvc.adminListReports(h.ctx, h.query));
  router.post('/api/admin/employee-reports/review', { auth: 'admin', perm: 'employees:write', signed: true }, async (h) => employeesSvc.adminReviewReports(h.ctx, actorOf(h), h.body, h.meta));
  router.get('/api/admin/employee-policy', { auth: 'admin', perm: 'employees:read' }, async (h) => employeesSvc.getEmployeePolicy(h.ctx));
  router.put('/api/admin/employee-policy', { auth: 'admin', perm: 'employees:write', signed: true }, async (h) => employeesSvc.saveEmployeePolicy(h.ctx, actorOf(h), h.body, h.meta));
  router.get('/api/admin/employees', { auth: 'admin', perm: 'employees:read' }, async (h) => employeesSvc.adminListEmployees(h.ctx, h.query));
  router.post('/api/admin/employees/upload', { auth: 'admin', perm: 'employees:write', signed: true }, async (h) => employeesSvc.adminUploadEmployees(h.ctx, actorOf(h), h.body, h.meta));
  router.post('/api/admin/employees/:id/delete', { auth: 'admin', perm: 'employees:write', signed: true }, async (h) => employeesSvc.adminDeleteEmployee(h.ctx, actorOf(h), h.params.id, h.body, h.meta));
  router.post('/api/admin/employees/:id/unbind', { auth: 'admin', perm: 'employees:write', signed: true }, async (h) => employeesSvc.adminUnbindEmployee(h.ctx, actorOf(h), h.params.id, h.body, h.meta));
  router.post('/api/admin/employees/:id/transfer', { auth: 'admin', perm: 'employees:write', signed: true }, async (h) => employeesSvc.adminTransferEmployee(h.ctx, actorOf(h), h.params.id, h.body, h.meta));
  router.get('/api/admin/employee-change-requests', { auth: 'admin', perm: 'employees:read' }, async (h) => employeesSvc.adminListEmployeeChangeRequests(h.ctx, h.query));
  router.post('/api/admin/employee-change-requests/:id/review', { auth: 'admin', perm: 'employees:write', signed: true }, async (h) => employeesSvc.adminReviewEmployeeChangeRequest(h.ctx, actorOf(h), h.params.id, h.body, h.meta));
  router.get('/api/admin/org-targets', { auth: 'admin', perm: 'employees:read' }, async (h) => employeesSvc.listOrgTargets(h.ctx));

  /* ---------- 账号管理（平台角色 + 合作伙伴账号） ---------- */
  router.get('/api/admin/partners', { auth: 'admin', perm: 'partners:read' }, async (h) => accountsSvc.listAccounts(h.ctx, { ...h.query, accountType: 'partner' }));
  router.get('/api/admin/partners/candidates', { auth: 'admin', perm: 'partners:read' }, async (h) => accountsSvc.listPartnerCandidates(h.ctx, h.query));
  router.post('/api/admin/partners', { auth: 'admin', perm: 'partners:write', signed: true }, async (h) => accountsSvc.createPartnerAccount(h.ctx, actorOf(h), h.body, h.meta));
  router.get('/api/admin/accounts', { auth: 'admin', perm: 'accounts:read' }, async (h) => accountsSvc.listAccounts(h.ctx, h.query));
  router.post('/api/admin/accounts', { auth: 'admin', perm: 'accounts:write', signed: true }, async (h) => accountsSvc.createPlatformAccount(h.ctx, actorOf(h), h.body, h.meta));
  router.post('/api/admin/accounts/:id/reset-password', { auth: 'admin', perm: 'accounts:write', signed: true }, async (h) => accountsSvc.resetAccountPassword(h.ctx, actorOf(h), h.params.id, h.body, h.meta));
  router.post('/api/admin/accounts/:id/status', { auth: 'admin', perm: 'accounts:write', signed: true }, async (h) => accountsSvc.updateAccountStatus(h.ctx, actorOf(h), h.params.id, h.body, h.meta));
  router.post('/api/admin/accounts/:id/test-login', { auth: 'admin', perm: 'accounts:write', signed: true }, async (h) => accountsSvc.testLogin(h.ctx, actorOf(h), h.params.id, h.meta));
  router.get('/api/admin/accounts/:id/sessions', { auth: 'admin', perm: 'accounts:read' }, async (h) => accountsSvc.listAccountSessions(h.ctx, h.params.id));
}

module.exports = { registerAdminRoutes, actorOf };
