'use strict';

const auth = require('../services/auth');
const catalog = require('../services/catalog');
const promoters = require('../services/promoters');
const ordersSvc = require('../services/orders');
const finance = require('../services/finance');
const withdrawSvc = require('../services/withdraw');
const adminSvc = require('../services/admin');
const activityLinks = require('../services/activityLinks');
const { getPromoterLevels, getCommissionConfig, getWithdrawRules, getSystemParams, audit } = require('../services/config');
const { badRequest, forbidden, notFound, conflict, yuan } = require('../util');
const { safeJsonParse } = require('../util');

function assertNoClientTransaction(h) {
  // 平台为第三方返利工具，不参与交易：正式环境禁止用户端创建/确认/核销/退款订单，订单进度以渠道接口回传为准
  if (h.ctx.config.isProd && !h.ctx.config.allowSimulatedOrders) {
    throw forbidden('本平台不参与交易与售后，请在原平台操作，订单进度将自动同步');
  }
}

function attachSessionCookie(h, name, token, maxAgeSec) {
  h.setCookie(name, token, maxAgeSec);
}

const SCENES = [
  { key: 'waimai', name: '外卖红包', desc: '天天神券 · 同店套餐' },
  { key: 'groupbuy', name: '团购核销', desc: '到店核销 · 美团/抖音团购' },
  { key: 'hotel', name: '酒店门票', desc: '同房型比价 · 到店核销' },
  { key: 'movie', name: '电影票', desc: '观影券 · 双人套餐' },
  { key: 'ec', name: '电商隐藏券', desc: '隐藏优惠券 · 全网比价' },
  { key: 'ride', name: '打车加油', desc: '出行券 · 加油立减' },
  { key: 'express', name: '快递优惠券', desc: '寄件立减 · 快递会员' },
  { key: 'software', name: '软件会员', desc: '视频 / 音乐 / 办公 / 网盘会员' },
  { key: 'price-tool', name: '查券比价', desc: '关键词比价 · 粘贴查券' }
];

function registerUserRoutes(router) {

  /* ---------- 认证 ---------- */
  router.post('/api/auth/wx-login', { auth: 'none', rate: 'login', signed: false, publicWrite: true }, async (h) => {
    const res = await auth.userWxLogin(h.ctx, h.body, h.meta);
    h.setCookie('cps_sid', res.token, Math.floor((res.expiresAt - Date.now()) / 1000));
    const out = { ok: true, user: res.user, csrfToken: res.csrfToken, expiresAt: res.expiresAt };
    if (h.ctx.config.authExposeToken) out.token = res.token;
    return out;
  });
  router.post('/api/auth/refresh', { auth: 'none', rate: 'login', signed: false }, async (h) => {
    const token = h.getToken('user');
    const res = await auth.refreshUserSession(h.ctx, token, h.meta);
    h.setCookie('cps_sid', res.token, Math.floor((res.expiresAt - Date.now()) / 1000));
    const out = { ok: true, user: res.user, csrfToken: res.csrfToken, expiresAt: res.expiresAt };
    if (h.ctx.config.authExposeToken) out.token = res.token;
    return out;
  });
  router.post('/api/auth/logout', { auth: 'user', signed: true }, async (h) => {
    await auth.logoutSession(h.ctx, 'user_sessions', h.session.id, { type: 'user', id: h.user.id, name: h.user.nickname, role: 'user' }, h.meta);
    h.clearCookie('cps_sid');
    return { ok: true };
  });
  router.get('/api/auth/me', { auth: 'user_optional' }, async (h) => {
    if (!h.user) return { user: null, csrfToken: null };
    return { user: auth.publicUser(h.user), csrfToken: h.session ? h.session.csrfSecret : null };
  });
  router.post('/api/auth/phone', { auth: 'user', signed: true }, async (h) => {
    const user = await auth.bindPhone(h.ctx, h.user, h.body, h.meta);
    return { ok: true, user };
  });
  router.post('/api/auth/agreements', { auth: 'user', signed: true }, async (h) => {
    const doc = await auth.recordAgreement(h.ctx, h.user, h.body, h.meta);
    return { ok: true, agreementId: doc.id, type: doc.type, version: doc.version };
  });
  router.post('/api/user/location', { auth: 'user', signed: true }, async (h) => {
    const city = String(h.body.city || '').trim().slice(0, 40);
    if (!city) throw badRequest('位置城市不能为空');
    const updated = await h.ctx.store.transaction(tx => tx.update('users', h.user.id, { city, updatedAt: Date.now() }));
    return { ok: true, city: updated.city };
  });
  router.post('/api/user/realname', { auth: 'user', signed: true }, async (h) => {
    const res = await auth.verifyRealName(h.ctx, h.user, h.body, h.meta);
    return { ok: true, ...res };
  });
  router.get('/api/me/overview', { auth: 'user' }, async (h) => {
    const { store } = h.ctx;
    const user = h.user;
    const selfOrders = await store.findBy('orders', 'buyerId', user.id);
    const vouchers = selfOrders.filter(o => o.requiresVerify);
    const base = {
      user: auth.publicUser(user),
      opened: !!user.opened,
      stats: {
        selfOrders: selfOrders.length,
        vouchers: vouchers.length,
        pendingVouchers: vouchers.filter(o => o.status === 'paid').length
      }
    };
    // 自购返现对所有登录用户开放（无需开通推客），因此金豆/现金资产对所有用户展示；
    // 分享佣金仍仅已开通推客可获得。
    const [beanAccount, cashAccount, shareOrders, notifications] = await Promise.all([
      finance.getBeanAccount(h.ctx, user),
      finance.listCashAccount(h.ctx, user),
      store.findBy('orders', 'sharerId', user.id),
      store.findBy('notifications', 'userId', user.id)
    ]);
    const validSelfOrders = selfOrders.filter(o => !['refunded', 'reversed'].includes(o.status));
    const savedCents = validSelfOrders.reduce((sum, o) => sum + (o.savedCents || 0), 0);
    return {
      ...base,
      stats: {
        ...base.stats,
        shareOrders: user.opened ? shareOrders.filter(o => o.buyerId !== user.id).length : 0,
        savedYuan: yuan(savedCents),
        unreadNotifications: notifications.filter(n => !n.read).length
      },
      beans: beanAccount,
      cash: cashAccount
    };
  });

  /* ---------- 首页 / 商品 / 搜索 ---------- */
  router.get('/api/home', { auth: 'user_optional' }, async (h) => {
    const catalogData = await catalog.getHomeCatalog(h.ctx, h.user);
    return {
      user: h.user ? auth.publicUser(h.user) : null,
      opened: !!(h.user && h.user.opened),
      scenes: SCENES,
      products: catalogData.products,
      activities: catalogData.activities,
      notice: '本平台仅提供优惠信息，交易在原平台完成；预估以最终结算为准'
    };
  });
  router.get('/api/products', { auth: 'user_optional' }, async (h) => catalog.listProductsPublic(h.ctx, h.user, h.query));
  router.get('/api/products/:id', { auth: 'user_optional' }, async (h) => catalog.getProductPublic(h.ctx, h.user, h.params.id));
  router.post('/api/products/:id/link', { auth: 'user', signed: true }, async (h) => activityLinks.createProductLink(h.ctx, h.user, h.params.id, h.body, h.meta));
  router.get('/api/compare', { auth: 'user_optional' }, async (h) => catalog.getCompare(h.ctx, h.user, h.query));
  router.get('/api/search', { auth: 'user_optional' }, async (h) => catalog.searchProducts(h.ctx, h.user, h.query));
  router.post('/api/search/lookup', { auth: 'user_optional', signed: false, publicWrite: true }, async (h) => catalog.lookupPaste(h.ctx, h.user, h.body));
  router.get('/api/search/meta', { auth: 'user_optional' }, async (h) => {
    const cfg = await adminSvc.getSearchConfig(h.ctx);
    return { hotKeywords: cfg.hotKeywords, recommendKeywords: cfg.recommendKeywords, maxResults: cfg.maxResults, notice: cfg.notice };
  });
  router.get('/api/activities', { auth: 'user_optional' }, async (h) => {
    const items = await catalog.listActivities(h.ctx, { publicOnly: true, scene: h.query.scene });
    if (h.query.scene) return items.filter(a => a.scene === h.query.scene);
    return items;
  });
  router.post('/api/activities/:id/link', { auth: 'user', signed: true }, async (h) => activityLinks.createActivityLink(h.ctx, h.user, h.params.id, h.body, h.meta));
  router.post('/api/click', { auth: 'user', signed: true }, async (h) => promoters.createClick(h.ctx, h.user, h.body, h.meta));

  /* ---------- 订单 ---------- */
  router.post('/api/orders', { auth: 'user', signed: true, idempotent: true, finRate: 'orderPlacePerMin' }, async (h) => {
    assertNoClientTransaction(h);
    return ordersSvc.placeOrder(h.ctx, h.user, h.body, h.meta);
  });
  router.get('/api/orders', { auth: 'user' }, async (h) => ordersSvc.listUserOrders(h.ctx, h.user));
  router.get('/api/orders/:id', { auth: 'user' }, async (h) => ordersSvc.getUserOrder(h.ctx, h.user, h.params.id));
  router.post('/api/orders/:id/confirm', { auth: 'user', signed: true }, async (h) => {
    assertNoClientTransaction(h);
    return ordersSvc.confirmReceipt(h.ctx, h.user, h.params.id, { verify: h.body.verify === true }, h.meta);
  });
  router.post('/api/orders/:id/verify', { auth: 'user', signed: true }, async (h) => {
    assertNoClientTransaction(h);
    return ordersSvc.confirmReceipt(h.ctx, h.user, h.params.id, { verify: true }, h.meta);
  });
  router.post('/api/orders/:id/refund', { auth: 'user', signed: true, finRate: 'refundPerMin' }, async (h) => {
    assertNoClientTransaction(h);
    const partial = h.body.partialAmount !== undefined ? Math.round(Number(h.body.partialAmount) * 100) : 0;
    return ordersSvc.refundOrder(h.ctx, { orderId: h.params.id, user: h.user, reason: String(h.body.reason || '用户申请退款'), partialAmountCents: partial }, h.meta);
  });

  router.get('/api/vouchers', { auth: 'user' }, async (h) => ordersSvc.listUserVouchers(h.ctx, h.user));
  router.post('/api/user/cancellation', { auth: 'user', signed: true }, async (h) => {
    const reason = String(h.body.reason || '').trim().slice(0, 300) || '用户申请注销账号';
    const ticket = await adminSvc.createTicket(h.ctx, h.user, {
      type: 'account_cancel', title: '账号注销申请',
      content: `用户申请注销账号。原因：${reason}。注销前需结清未完成订单、提现与税务留存义务，平台将在 15 个工作日内核实处理。`
    }, h.meta);
    return { ok: true, ticketId: ticket.id, note: '注销申请已登记，平台将按合规流程核实处理' };
  });

  /* ---------- 推客 ---------- */
  router.get('/api/promoter/overview', { auth: 'user' }, async (h) => promoters.promoterOverview(h.ctx, h.user));
  router.post('/api/promoter/open', { auth: 'user', signed: true }, async (h) => promoters.openPromoter(h.ctx, h.user, h.body, h.meta));
  router.get('/api/promoter/levels', { auth: 'user_optional' }, async (h) => {
    const levels = await getPromoterLevels(h.ctx.store);
    return {
      levels: [1, 2, 3].map(lv => ({ level: lv, ...levels.levels[lv] })),
      note: '不同商品、不同等级返现金额不同，实际以商品页展示与最终结算为准；普通推客无上级 / 三级奖',
      upgradeNote: '按累计有效数据自动升级，只升不降；0 元开通，不按人头计酬'
    };
  });
  router.post('/api/promoter/links', { auth: 'user', signed: true }, async (h) => promoters.createPromoterLink(h.ctx, h.user, h.body, h.meta));
  router.get('/api/promoter/orders', { auth: 'user' }, async (h) => ordersSvc.listPromoterShareOrders(h.ctx, h.user));
  router.get('/api/invites', { auth: 'user' }, async (h) => {
    const relations = (await h.ctx.store.findBy('user_relations', 'inviterId', h.user.id)).filter(r => r.status === 'active');
    const items = [];
    for (const r of relations) {
      const u = await h.ctx.store.get('users', r.inviteeId);
      if (!u) continue;
      const valid = (await h.ctx.store.findBy('orders', 'buyerId', u.id)).some(o => o.status === 'credited');
      items.push({ inviteeId: u.id, nickname: require('../util').maskNickname(u.nickname), lockedUntil: r.lockedUntil, valid, status: r.status });
    }
    const code = encodeURIComponent(h.user.inviteCode || '');
    return {
      inviteCode: h.user.inviteCode,
      invitePath: `/login?inviteCode=${code}`,
      miniPath: `/pages/index/index?inviteCode=${code}`,
      inviteLink: '',
      directInvitees: items.length, validInvitees: items.filter(i => i.valid).length, items,
      note: '邀请仅用于等级统计（直邀有效用户），不产生人头奖励，邀请关系锁定 30 天'
    };
  });
  router.post('/api/invites/bind', { auth: 'user', signed: true }, async (h) => promoters.bindInvite(h.ctx, h.user, h.body, h.meta));

  /* ---------- 团长 / 团队 ---------- */
  router.get('/api/leader/apply', { auth: 'user' }, async (h) => {
    if (!h.user.opened) throw forbidden('请先 0 元开通推客');
    return promoters.leaderApplyProgress(h.ctx, h.user);
  });
  router.post('/api/leader/contact', { auth: 'user', signed: true }, async (h) => promoters.registerLeaderContact(h.ctx, h.user, h.body, h.meta));
  router.get('/api/leader/center', { auth: 'user' }, async (h) => promoters.leaderCenter(h.ctx, h.user));
  router.post('/api/leader/team/invite', { auth: 'user', signed: true }, async (h) => promoters.leaderGenerateInvite(h.ctx, h.user, h.meta));
  router.get('/api/teams/card/:code', { auth: 'user_optional' }, async (h) => promoters.getTeamCard(h.ctx, h.params.code));
  router.get('/api/teams/current', { auth: 'user' }, async (h) => promoters.currentTeam(h.ctx, h.user));
  router.post('/api/teams/join', { auth: 'user', signed: true }, async (h) => promoters.joinTeam(h.ctx, h.user, h.body, h.meta));
  router.post('/api/teams/leave', { auth: 'user', signed: true }, async (h) => promoters.leaveTeam(h.ctx, h.user, h.meta));
  router.post('/api/leader/team/members/:userId/remove', { auth: 'user', signed: true }, async (h) => promoters.leaderRemoveMember(h.ctx, h.user, h.params.userId, h.body, h.meta));

  /* ---------- 金豆 / 现金 / 提现 ---------- */
  router.get('/api/beans/account', { auth: 'user' }, async (h) => finance.getBeanAccount(h.ctx, h.user));
  router.get('/api/beans/flows', { auth: 'user' }, async (h) => finance.listBeanFlows(h.ctx, h.user, h.query));
  router.post('/api/beans/exchange', { auth: 'user', signed: true, finRate: 'exchangePerMin' }, async (h) => finance.exchangeBeans(h.ctx, h.user, h.body, h.meta));
  router.get('/api/cash/account', { auth: 'user' }, async (h) => {
    return finance.listCashAccount(h.ctx, h.user);
  });
  router.get('/api/withdraw/rules', { auth: 'user' }, async (h) => {
    const rules = await getWithdrawRules(h.ctx.store);
    return {
      minAmountYuan: yuan(rules.minAmountCents), maxAmountYuan: yuan(rules.maxAmountCents),
      dailyMaxCount: rules.dailyMaxCount, dailyAutoApproveThresholdYuan: yuan(rules.dailyAutoApproveThresholdCents),
      feeRateBps: rules.feeRateBps, payoutMethod: rules.payoutMethod,
      note: '需完成实名认证并同意税务授权；税前金额冻结，按累计预扣法预扣个税，实际到账以打款与申报为准'
    };
  });
  router.get('/api/withdraw/preview', { auth: 'user' }, async (h) => {
    const amountYuan = Number(h.query.amount);
    if (!Number.isFinite(amountYuan) || amountYuan <= 0) throw badRequest('金额不合法');
    return withdrawSvc.withdrawPreview(h.ctx, h.user, Math.round(amountYuan * 100));
  });
  router.get('/api/withdraws', { auth: 'user' }, async (h) => withdrawSvc.listUserWithdraws(h.ctx, h.user));
  router.post('/api/withdraws', { auth: 'user', signed: true, finRate: 'withdrawPerMin' }, async (h) => withdrawSvc.createWithdraw(h.ctx, h.user, h.body, h.meta));

  /* ---------- 工单 / 通知 ---------- */
  router.get('/api/tickets', { auth: 'user' }, async (h) => adminSvc.listUserTickets(h.ctx, h.user));
  router.post('/api/tickets', { auth: 'user', signed: true }, async (h) => adminSvc.createTicket(h.ctx, h.user, h.body, h.meta));
  router.get('/api/tickets/:id', { auth: 'user' }, async (h) => adminSvc.getTicket(h.ctx, h.params.id, h.user));
  router.post('/api/tickets/:id/reply', { auth: 'user', signed: true }, async (h) => adminSvc.replyTicket(h.ctx, { type: 'user', id: h.user.id, name: h.user.nickname, role: 'user' }, h.params.id, h.body, h.meta));
  router.get('/api/notifications', { auth: 'user' }, async (h) => {
    const list = await h.ctx.store.findBy('notifications', 'userId', h.user.id);
    list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return list.slice(0, 50);
  });
  router.post('/api/notifications/read-all', { auth: 'user', signed: true }, async (h) => {
    const list = (await h.ctx.store.findBy('notifications', 'userId', h.user.id)).filter(n => !n.read);
    for (const n of list) await h.ctx.store.update('notifications', n.id, { read: true });
    return { ok: true, count: list.length };
  });
}

module.exports = { registerUserRoutes, SCENES };
