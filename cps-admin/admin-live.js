/* 管理端真实数据接入：真实 /api/admin/* 页面 + CSRF 签名 + 双人复核 */
(function () {
  'use strict';
  const LIVE_PAGES = ['dash-home', 'rp-overview', 'rp-realtime', 'ch-list', 'ch-assign', 'ch-pool', 'ch-rotation', 'pr-activities', 'pr-goods', 'pr-platforms', 'us-list', 'us-promoters', 'or-list', 'or-recovery', 'wd-review', 'rk-tickets', 'sy-audit', 'fi-config'];
  window.ADMIN_F = { goodsChannel: 'all', goodsScene: 'all', goodsKw: '', goodsPage: 1, ordersChannel: 'all', ordersStatus: 'all', ordersKw: '', userKw: '', userRisk: 'all', userOpened: '', promoterLevel: 'all', promoterKw: '', campaignChannel: 'all', campaignStatus: 'all', actScene: 'all', actStatus: 'all', actSource: 'all', actKw: '', recStatus: 'pending', recQueue: '', recKw: '' };
  try { if (typeof CUSTOM_TAB_PAGES !== 'undefined') LIVE_PAGES.forEach(p => { if (!CUSTOM_TAB_PAGES.includes(p)) CUSTOM_TAB_PAGES.push(p); }); } catch (e) {}

  const settle = p => p.then(v => ({ ok: true, v })).catch(e => ({ ok: false, e }));

  /* 按页面懒加载：首屏只拉工作台核心数据，其它页面打开时再按需拉取，避免一次性并发 20+ 重接口 */
  const PAGE_LOADERS = {
    'dash-home': function () {
      return settle(AdminAPI.dashboard()).then(r => {
        if (r.ok) this.data.dashboard = r.v;
        else this.data.errors = [((r.e && r.e.message) || '工作台加载失败')];
        return this.data;
      });
    },
    'rp-overview': function () {
      return Promise.all([settle(AdminAPI.reportsOverview(7)), settle(AdminAPI.reportsChannels()), settle(AdminAPI.reportsPromoters())]).then(([rov, rch, rpr]) => {
        const d = this.data;
        if (rov.ok) d.reportOverview = rov.v;
        if (rch.ok) d.reportChannels = Array.isArray(rch.v) ? rch.v : [];
        if (rpr.ok) d.reportPromoters = Array.isArray(rpr.v) ? rpr.v : [];
        return d;
      });
    },
    'ch-list': function () {
      return Promise.all([settle(AdminAPI.channels()), settle(AdminAPI.reportsChannels()), settle(AdminAPI.products({ pageSize: 1 })), settle(AdminAPI.reportsChannelProfit(chProfitQuery())), settle(AdminAPI.syncTasks())]).then(([chs, rch, prods, chp, tasks]) => {
        const d = this.data;
        if (chs.ok) d.channels = Array.isArray(chs.v) ? chs.v : (chs.v.items || []);
        if (rch.ok) d.reportChannels = Array.isArray(rch.v) ? rch.v : [];
        if (prods.ok && prods.v && prods.v.stats) d.productStats = prods.v.stats;
        if (chp.ok && chp.v) d.reportChannelProfit = chp.v;
        if (tasks.ok) d.syncTasks = Array.isArray(tasks.v) ? tasks.v : (tasks.v.items || []);
        return d;
      });
    },
    'ch-assign': function () {
      return Promise.all([settle(AdminAPI.featureChannels()), settle(AdminAPI.products({ pageSize: 1 })), settle(AdminAPI.reportsChannelProfit(chProfitPresetRange('30d')))]).then(([r, prods, chp]) => {
        if (r.ok && r.v) this.data.featureChannels = r.v;
        if (prods.ok && prods.v && prods.v.stats) this.data.productStats = prods.v.stats;
        if (chp.ok && chp.v) this.data.reportChannelProfit = chp.v;
        return this.data;
      });
    },
    'ch-pool': function () {
      return settle(AdminAPI.channelPool()).then(r => { if (r.ok && r.v) this.data.channelPool = r.v; return this.data; });
    },
    'ch-rotation': function () {
      return settle(AdminAPI.channelRotation(chRotationQuery())).then(r => { if (r.ok && r.v) this.data.channelRotation = r.v; return this.data; });
    },
    'pr-activities': function () {
      return settle(AdminAPI.activities()).then(r => { if (r.ok) this.data.activities = Array.isArray(r.v) ? r.v : (r.v.items || []); return this.data; });
    },
    'or-recovery': function () {
      return Promise.all([
        settle(AdminAPI.orderRecoveryPending({ status: window.ADMIN_F.recStatus || 'pending', queue: window.ADMIN_F.recQueue || '', keyword: window.ADMIN_F.recKw || '' })),
        settle(AdminAPI.channels()), settle(AdminAPI.channelCampaigns())
      ]).then(([rec, chs, camps]) => {
        const d = this.data;
        if (rec.ok && rec.v) d.orderRecovery = rec.v;
        if (chs.ok) d.channels = Array.isArray(chs.v) ? chs.v : (chs.v.items || []);
        if (camps.ok) d.campaigns = Array.isArray(camps.v) ? camps.v : (camps.v.items || []);
        return d;
      });
    },
    'pr-goods': function () {
      return settle(AdminAPI.products({ pageSize: 100 })).then(prods => {
        const d = this.data;
        if (prods.ok) {
          d.products = (prods.v.items || []);
          d.productsTotal = Number(prods.v.total != null ? prods.v.total : d.products.length);
          d.productsTotalApprox = prods.v.totalApprox === true || prods.v.total == null;
          if (prods.v.stats) d.productStats = prods.v.stats;
          window.ADMIN_F.goodsPage = Number(prods.v.page) || 1;
        }
        return d;
      });
    },
    'pr-platforms': function () {
      window.ADMIN_CLIENT_CFG_DRAFT = null;
      return settle(AdminAPI.clientConfig()).then(r => {
        if (r.ok && r.v) { this.data.clientConfig = r.v; this.data.clientConfigError = ''; }
        else this.data.clientConfigError = (r.e && r.e.message) || '加载失败';
        return this.data;
      });
    },
    'us-list': function () {
      return Promise.all([settle(AdminAPI.users({ pageSize: 500 })), settle(AdminAPI.leaders())]).then(([r, lds]) => {
        if (r.ok) { this.data.users = r.v.items || []; this.data.usersTotal = r.v.total || this.data.users.length; }
        if (lds.ok) { this.data.leaders = lds.v.leaders || []; this.data.leaderApplies = lds.v.applies || []; this.data.leaderSummary = lds.v.summary || null; this.data.teamGroups = lds.v.byAgent || []; }
        return this.data;
      });
    },
    'us-promoters': function () {
      return Promise.all([settle(AdminAPI.promoters({ pageSize: 100 })), settle(AdminAPI.reportPromoters()), settle(AdminAPI.leaders()), settle(AdminAPI.invites())]).then(([prs, rpr, lds, invs]) => {
        const d = this.data;
        if (prs.ok) { d.promoters = prs.v.items || []; d.promotersTotal = prs.v.total || d.promoters.length; }
        if (rpr.ok) d.reportPromoters = Array.isArray(rpr.v) ? rpr.v : [];
        if (lds.ok) { d.leaders = lds.v.leaders || []; d.leaderApplies = lds.v.applies || []; d.leaderSummary = lds.v.summary || null; d.teamGroups = lds.v.byAgent || []; }
        if (invs.ok) d.invites = Array.isArray(invs.v) ? invs.v : (invs.v.items || []);
        return d;
      });
    },
    'or-list': function () {
      return settle(AdminAPI.orders({ pageSize: 300 })).then(r => { if (r.ok) this.data.orders = r.v.items || []; return this.data; });
    },
    'wd-review': function () {
      return settle(AdminAPI.withdrawals({ pageSize: 200 })).then(r => { if (r.ok) this.data.withdrawals = r.v.items || []; return this.data; });
    },
    'rk-tickets': function () {
      return settle(AdminAPI.tickets({ pageSize: 100 })).then(r => { if (r.ok) this.data.tickets = r.v.items || []; return this.data; });
    },
    'sy-audit': function () {
      return Promise.all([settle(AdminAPI.auditLogs({ pageSize: 100 })), settle(AdminAPI.alerts({ limit: 100 }))]).then(([audits, alerts]) => {
        if (audits.ok) this.data.auditLogs = audits.v.items || [];
        if (alerts.ok) this.data.alerts = Array.isArray(alerts.v) ? alerts.v : (alerts.v.items || []);
        return this.data;
      });
    },
    'fi-config': function () {
      return Promise.all([settle(AdminAPI.commissionConfig()), settle(AdminAPI.promoterLevels()), settle(AdminAPI.configVersions())]).then(([ccfg, plevels, cvers]) => {
        const d = this.data;
        if (ccfg.ok && ccfg.v) d.commissionConfig = ccfg.v.config || ccfg.v;
        if (plevels.ok && plevels.v) d.promoterLevels = plevels.v.levels || plevels.v;
        if (cvers.ok) d.configVersions = Array.isArray(cvers.v) ? cvers.v : (cvers.v.items || []);
        return d;
      });
    }
  };

  const Live = {
    data: { loaded: false, dashboard: null, channels: [], syncTasks: [], products: [], productsTotal: 0, productsTotalApprox: false, productStats: null, orders: [], withdrawals: [], channelTests: [], tickets: [], auditLogs: [], alerts: [], reportOverview: null, reportChannels: [], reportChannelProfit: null, reportPromoters: [], users: [], usersTotal: 0, promoters: [], promotersTotal: 0, leaders: [], leaderApplies: [], invites: [], commissionConfig: null, promoterLevels: null, configVersions: [], campaigns: [], watchConfig: null, watchStatus: null, watchChanges: [], activities: [], featureChannels: null, orderRecovery: null, clientConfig: null, clientConfigError: '', channelPool: null, channelRotation: null },
    loading: false,
    _promise: null,
    _pageLoaded: {},
    _pagePromises: {},
    _extrasPromise: null,
    isReady(page) {
      if (page === 'dash-home') return !!this.data.dashboard;
      return !!this._pageLoaded[page];
    },
    isLoading(page) {
      return !!this._pagePromises[page];
    },
    ensurePage(page, force) {
      if (!window.AdminAPI || !AAuth) return Promise.resolve(this.data);
      if (!LIVE_PAGES.includes(page)) return Promise.resolve(this.data);
      if (force) {
        this._pageLoaded[page] = false;
        this._pagePromises[page] = null;
        if (page === 'dash-home') { this._extrasPromise = null; this.data.dashboard = null; this.data.loaded = false; }
      }
      if (this._pageLoaded[page]) return Promise.resolve(this.data);
      if (this._pagePromises[page]) return this._pagePromises[page];
      const loader = PAGE_LOADERS[page];
      if (!loader) { this._pageLoaded[page] = true; return Promise.resolve(this.data); }
      if (page === 'dash-home') this.loading = true;
      const p = loader.call(this).then(() => {
        this._pageLoaded[page] = true;
        if (page === 'dash-home') { this.loading = false; this.data.loaded = true; }
        if (typeof activePage !== 'undefined' && activePage === page && typeof renderPage === 'function') renderPage();
        if (page === 'dash-home') this.loadDashboardExtras();
        return this.data;
      }).catch(e => {
        this._pageLoaded[page] = true;
        if (page === 'dash-home') { this.loading = false; this.data.errors = [((e && e.message) || '加载失败')]; }
        if (typeof activePage !== 'undefined' && activePage === page && typeof renderPage === 'function') renderPage();
        return this.data;
      });
      this._pagePromises[page] = p;
      p.then(() => { this._pagePromises[page] = null; }, () => { this._pagePromises[page] = null; });
      return p;
    },
    loadDashboardExtras() {
      if (this._extrasPromise) return this._extrasPromise;
      this._extrasPromise = Promise.all([
        settle(AdminAPI.channels()), settle(AdminAPI.reportsOverview(7)), settle(AdminAPI.reportsChannels()), settle(AdminAPI.reportsPromoters()),
        settle(AdminAPI.orders({ pageSize: 50 })), settle(AdminAPI.withdrawals({ pageSize: 50 })), settle(AdminAPI.tickets({ pageSize: 50 })),
        settle(AdminAPI.alerts({ limit: 50 })), settle(AdminAPI.users({ pageSize: 500 })), settle(AdminAPI.promoters({ pageSize: 100 })),
        settle(AdminAPI.leaders()), settle(AdminAPI.invites()), settle(AdminAPI.auditLogs({ pageSize: 50 }))
      ]).then(([chs, rov, rch, rpr, ords, wds, tks, alerts, us, prs, lds, invs, audits]) => {
        const d = this.data;
        if (chs.ok) d.channels = Array.isArray(chs.v) ? chs.v : (chs.v.items || []);
        if (rov.ok) d.reportOverview = rov.v;
        if (rch.ok) d.reportChannels = Array.isArray(rch.v) ? rch.v : [];
        if (rpr.ok) d.reportPromoters = Array.isArray(rpr.v) ? rpr.v : [];
        if (ords.ok) d.orders = (ords.v.items || []);
        if (wds.ok) d.withdrawals = (wds.v.items || []);
        if (tks.ok) d.tickets = (tks.v.items || []);
        if (alerts.ok) d.alerts = Array.isArray(alerts.v) ? alerts.v : (alerts.v.items || []);
        if (us.ok) { d.users = us.v.items || []; d.usersTotal = us.v.total || d.users.length; }
        if (prs.ok) { d.promoters = prs.v.items || []; d.promotersTotal = prs.v.total || d.promoters.length; }
        if (lds.ok) { d.leaders = lds.v.leaders || []; d.leaderApplies = lds.v.applies || []; d.leaderSummary = lds.v.summary || null; d.teamGroups = lds.v.byAgent || []; }
        if (invs.ok) d.invites = Array.isArray(invs.v) ? invs.v : (invs.v.items || []);
        if (audits.ok) d.auditLogs = (audits.v.items || []);
        d.errors = [chs, rov, rch, rpr, ords, wds, tks, alerts, us, prs, lds, invs, audits].filter(x => !x.ok).map(x => (x.e && x.e.message) || '加载失败');
        if (typeof activePage !== 'undefined' && activePage === 'dash-home' && typeof renderPage === 'function') renderPage();
        return d;
      });
      return this._extrasPromise;
    },
    hydrate() { return this.ensurePage('dash-home'); },
    refresh() {
      const page = (typeof activePage !== 'undefined' && activePage) || 'dash-home';
      this.loading = false; this._promise = null;
      if (LIVE_PAGES.includes(page)) {
        return this.ensurePage(page, true).then(() => { if (typeof renderPage === 'function') renderPage(); });
      }
      if (window.AdminExt && AdminExt.reload) AdminExt.reload(page);
      return Promise.resolve();
    },
    loadGoods(page) {
      const F = window.ADMIN_F || {};
      const p = Math.max(1, Number(page) || Number(F.goodsPage) || 1);
      const q = { page: p, pageSize: 100 };
      if (F.goodsChannel && F.goodsChannel !== 'all') q.channelKey = F.goodsChannel;
      if (F.goodsScene && F.goodsScene !== 'all') q.scene = F.goodsScene;
      if (F.goodsKw) q.keyword = F.goodsKw;
      return AdminAPI.products(q).then(v => {
        this.data.products = (v && v.items) || [];
        this.data.productsTotal = Number((v && v.total) || 0);
        this.data.productsTotalApprox = !!(v && (v.totalApprox === true || v.total == null));
        if (v && v.stats) this.data.productStats = v.stats;
        F.goodsPage = Number((v && v.page) || p);
        return v;
      }).catch(e => { toast('商品加载失败：' + ((e && e.message) || e)); return null; });
    },
    // 已取消二次密码验证与双人复核：管理端修改操作直接执行
    requireGrant(action, target) {
      return Promise.resolve('');
    },
    requirePassword(msg) {
      return Promise.resolve('');
    },
    storeGrant(action, target, grantId, expiresAt) {
      let map = {};
      try { map = JSON.parse(localStorage.getItem('cps_admin_review_grants') || '{}'); } catch (e) { map = {}; }
      map[action + ':' + target] = { grantId, expiresAt, at: Date.now() };
      try { localStorage.setItem('cps_admin_review_grants', JSON.stringify(map)); } catch (e) {}
    }
  };
  window.AdminLive = Live;
  /* 渠道利润表：时间段选择与加载 */
  function chProfitPresetRange(preset) {
    const now = Date.now();
    const p = preset || '30d';
    if (p === 'today') {
      const d = new Date();
      return { start: new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(), end: now };
    }
    if (p === '7d') return { start: now - 7 * 86400000, end: now };
    if (p === '30d') return { start: now - 30 * 86400000, end: now };
    if (p === 'month') {
      const d = new Date();
      return { start: new Date(d.getFullYear(), d.getMonth(), 1).getTime(), end: now };
    }
    if (p === 'all') return { start: 0, end: now };
    return { start: now - 30 * 86400000, end: now };
  }
  function chProfitQuery() {
    const F = window.ADMIN_F || {};
    if ((F.channelProfitPreset || '30d') === 'custom' && F.channelProfitStart != null && F.channelProfitEnd != null && F.channelProfitEnd > F.channelProfitStart) {
      return { start: F.channelProfitStart, end: F.channelProfitEnd };
    }
    return chProfitPresetRange(F.channelProfitPreset || '30d');
  }
  function chProfitDateInput(ms) {
    if (!ms) return '';
    const d = new Date(Number(ms));
    const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }
  function loadChannelProfit() {
    if (!window.AdminAPI) return Promise.resolve();
    return AdminAPI.reportsChannelProfit(chProfitQuery()).then(v => {
      Live.data.reportChannelProfit = v;
      if (typeof renderPage === 'function') renderPage();
    }).catch(e => toast('渠道利润加载失败：' + ((e && e.message) || e)));
  }
  window.adminChannelProfitPreset = function (val) {
    const F = window.ADMIN_F;
    F.channelProfitPreset = val || '30d';
    if (F.channelProfitPreset !== 'custom') { delete F.channelProfitStart; delete F.channelProfitEnd; }
    loadChannelProfit();
  };
  window.adminChannelProfitApply = function () {
    const F = window.ADMIN_F;
    const sEl = document.getElementById('chProfitStart');
    const eEl = document.getElementById('chProfitEnd');
    const s = sEl && sEl.value ? new Date(sEl.value + 'T00:00:00').getTime() : NaN;
    const e = eEl && eEl.value ? new Date(eEl.value + 'T23:59:59.999').getTime() : NaN;
    if (!Number.isFinite(s) || !Number.isFinite(e) || s >= e) { toast('请选择正确的起止日期'); return; }
    F.channelProfitPreset = 'custom';
    F.channelProfitStart = s;
    F.channelProfitEnd = e;
    loadChannelProfit();
  };
  /* 渠道轮换与收益：时间段选择与加载（与渠道利润表分开保存筛选条件） */
  function chRotationQuery() {
    const F = window.ADMIN_F || {};
    if ((F.rotationPreset || '30d') === 'custom' && F.rotationStart != null && F.rotationEnd != null && F.rotationEnd > F.rotationStart) {
      return { start: F.rotationStart, end: F.rotationEnd };
    }
    return chProfitPresetRange(F.rotationPreset || '30d');
  }
  function loadChannelRotation() {
    if (!window.AdminAPI) return Promise.resolve();
    return AdminAPI.channelRotation(chRotationQuery()).then(v => {
      Live.data.channelRotation = v;
      if (typeof renderPage === 'function') renderPage();
    }).catch(e => toast('渠道轮换数据加载失败：' + ((e && e.message) || e)));
  }
  window.adminChannelRotationPreset = function (val) {
    const F = window.ADMIN_F;
    F.rotationPreset = val || '30d';
    if (F.rotationPreset !== 'custom') { delete F.rotationStart; delete F.rotationEnd; }
    loadChannelRotation();
  };
  window.adminChannelRotationApply = function () {
    const F = window.ADMIN_F;
    const sEl = document.getElementById('chRotStart');
    const eEl = document.getElementById('chRotEnd');
    const s = sEl && sEl.value ? new Date(sEl.value + 'T00:00:00').getTime() : NaN;
    const e = eEl && eEl.value ? new Date(eEl.value + 'T23:59:59.999').getTime() : NaN;
    if (!Number.isFinite(s) || !Number.isFinite(e) || s >= e) { toast('请选择正确的起止日期'); return; }
    F.rotationPreset = 'custom';
    F.rotationStart = s;
    F.rotationEnd = e;
    loadChannelRotation();
  };
  function syncRunBadge(status) {
    const map = { success: ['成功', 'ok'], error: ['失败', 'off'], skipped: ['已跳过', 'warn'] };
    const pair = map[status] || [status || '—', 'off'];
    return H.badge(pair[0], pair[1]);
  }
  function toLocalInput(ms) {
    if (!ms) return '';
    const d = new Date(Number(ms));
    const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
  }
  function renderCampaignCard() {
    const all = Live.data.campaigns || [];
    const F = window.ADMIN_F;
    const chKeys = Array.from(new Set(all.map(c => c.channelKey)));
    const list = all.filter(c => (F.campaignChannel === 'all' || c.channelKey === F.campaignChannel) && (F.campaignStatus === 'all' || (c.effectiveStatus || c.status) === F.campaignStatus));
    const stMap = { active: ['进行中', 'ok'], upcoming: ['未开始', 'warn'], paused: ['已暂停', 'warn'], draft: ['草稿', 'info'], ended: ['已结束', 'off'] };
    const chOpts = `<option value="all">全部渠道</option>` + chKeys.map(k => `<option value="${escAttr(k)}" ${F.campaignChannel === k ? 'selected' : ''}>${esc(channelName(k))}</option>`).join('');
    const stOpts = ['all', 'active', 'upcoming', 'paused', 'draft', 'ended'].map(s => `<option value="${s}" ${F.campaignStatus === s ? 'selected' : ''}>${s === 'all' ? '全部状态' : (stMap[s] ? stMap[s][0] : s)}</option>`).join('');
    const rows = list.map(c => {
      const st = c.effectiveStatus || c.status;
      const si = stMap[st] || [st, 'info'];
      const bonus = c.bonusPerOrderCents ? `每单额外 +¥${(c.bonusPerOrderCents / 100).toFixed(2)}${c.thresholdOrders ? `（满 ${c.thresholdOrders} 单）` : ''}` : (c.bonusCapCents ? `奖励封顶 ¥${(c.bonusCapCents / 100).toFixed(2)}` : '—');
      const valid = `${c.startAt ? new Date(c.startAt).toLocaleDateString() : '长期'} ~ ${c.endAt ? new Date(c.endAt).toLocaleDateString() : '长期'}`;
      return H.tr([
        `<span class="strong">${esc(channelName(c.channelKey))}</span><div class="small muted">${esc(c.channelKey)}</div>`,
        `<span class="strong">${esc(c.title)}</span><div class="small muted">${esc(c.ruleText || '')}</div>${c.docUrl ? `<div class="small"><a href="${esc(c.docUrl)}" target="_blank" rel="noopener">官方活动页</a></div>` : ''}`,
        `<span class="strong">${esc(bonus)}</span>`,
        `<span class="small">${esc(valid)}</span>${c.daysLeft !== null && c.daysLeft !== undefined && st !== 'ended' ? `<div class="small muted">剩余 ${c.daysLeft} 天</div>` : ''}`,
        `${H.badge(si[0], si[1])}<div class="small muted">${c.verifiedAt ? '已核实 ' + new Date(c.verifiedAt).toLocaleString() : '待核实'}</div>`,
        `<button class="btn sm" onclick="adminVerifyCampaign('${escAttr(c.id)}')">核实</button> <button class="btn sm" onclick="adminOpenCampaign('${escAttr(c.id)}')">编辑</button> <button class="btn sm" onclick="adminDeleteCampaign('${escAttr(c.id)}')">删除</button>`
      ]);
    });
    const active = all.filter(c => (c.effectiveStatus || c.status) === 'active').length;
    const expiring = all.filter(c => (c.effectiveStatus || c.status) === 'active' && c.endAt && c.endAt - Date.now() <= 7 * 86400000).length;
    const unverified = all.filter(c => (c.effectiveStatus || c.status) === 'active' && !c.verifiedAt).length;
    const body = rows.length
      ? H.table(['渠道', '活动 / 政策', '奖励口径', '有效期', '状态 / 核实', '操作'], rows)
      : '<div class="small muted" style="padding:10px 0">暂无活动。点击右上角「新增渠道活动」录入各平台 CPS 政策，例如：美团外卖满 100 单，每单额外 +¥0.50。</div>';
    return H.card('各平台 CPS 活动 / 奖励政策', `<div class="filters" style="margin-bottom:8px"><select class="select" onchange="ADMIN_F.campaignChannel=this.value;renderPage()">${chOpts}</select><select class="select" onchange="ADMIN_F.campaignStatus=this.value;renderPage()">${stOpts}</select><span class="spacer"></span><button class="btn primary" onclick="adminOpenCampaign()">新增渠道活动</button></div>${body}`, { plain: true, sub: `共 ${all.length} 条 · 进行中 ${active} · 7 天内到期 ${expiring} · 待核实 ${unverified} · 过期活动巡检会自动下架` });
  }
  function renderWatchCards() {
    const cfg = Live.data.watchConfig || {};
    const st = Live.data.watchStatus || {};
    const healthMap = { healthy: ['健康', 'ok'], warning: ['有风险', 'warn'], critical: ['高风险', 'off'], unknown: ['未巡检', 'off'] };
    const cfgHtml = `<div class="form-grid">
      <div class="field"><label>巡检开关</label><label class="small"><input type="checkbox" id="wc_enabled" ${cfg.enabled !== false ? 'checked' : ''}> 启用定时巡检与自动修复</label></div>
      <div class="field"><label>巡检周期（分钟）</label><input class="input" id="wc_interval" type="number" min="1" max="1440" value="${Number(cfg.checkIntervalMinutes) || 10}"></div>
      <div class="field"><label>同步超时阈值（分钟）</label><input class="input" id="wc_sync_stale" type="number" min="5" max="1440" value="${Number(cfg.syncStaleMinutes) || 60}"></div>
      <div class="field"><label>测通过期（小时）</label><input class="input" id="wc_test_stale_h" type="number" min="1" max="720" value="${Number(cfg.testStaleHours) || 24}"></div>
      <div class="field"><label>活动待核实阈值（小时）</label><input class="input" id="wc_camp_hours" type="number" min="1" max="720" value="${Number(cfg.campaignVerifyHours) || 24}"></div>
      <div class="field"><label>修复 SLA（分钟）</label><input class="input" id="wc_sla" type="number" min="1" max="1440" value="${Number(cfg.repairSlaMinutes) || 30}"></div>
      <div class="field"><label>上游响应结构探测</label><label class="small"><input type="checkbox" id="wc_probe" ${cfg.probeResponse !== false ? 'checked' : ''}> 真实联调开启时探测上游订单字段变动</label></div>
      <div class="field"><label>自动修复</label><label class="small"><input type="checkbox" id="wc_autofix" ${cfg.autoFixEnabled !== false ? 'checked' : ''}> 自动下架过期活动 / 风险恢复后自动闭环</label></div>
    </div>
    <div class="mt8"><button class="btn primary" onclick="adminSaveWatchConfig()">保存巡检配置</button> <button class="btn" onclick="adminRunWatch()">立即巡检</button></div>`;
    const channels = st.channels || [];
    const chRows = channels.map(c => {
      const hi = healthMap[c.health] || [c.health || '未巡检', 'off'];
      const issueHtml = (c.openIssues || []).length
        ? c.openIssues.map(i => `<div class="small">${H.badge(i.severity, (i.severity === 'high' || i.severity === 'critical') ? 'off' : 'warn')} ${esc(i.type)}${i.slaDueAt ? ` · SLA ${new Date(i.slaDueAt).toLocaleTimeString()}` : ''}</div>`).join('')
        : '<span class="small muted">无</span>';
      return H.tr([
        `<span class="strong">${esc(c.name || c.channelKey)}</span><div class="small muted">${esc(c.channelKey)}</div>`,
        badgeOf(c.status),
        H.badge(hi[0], hi[1]),
        issueHtml,
        c.lastCheckAt ? `<span class="small">${dt(c.lastCheckAt)}</span>` : '<span class="small muted">未巡检</span>',
        `<span class="small">同步：${c.lastSyncAt ? dt(c.lastSyncAt) : '—'}<br>测通：${c.lastTestAt ? `${dt(c.lastTestAt)} ${c.lastTestOk ? '通过' : '失败'}` : '未测通'}</span>`,
        c.lastProbeAt ? `<span class="small">${c.lastProbeOk ? '正常' : '失败'}<br>${dt(c.lastProbeAt)}</span>` : '<span class="small muted">—</span>'
      ]);
    });
    const changes = Live.data.watchChanges || st.recentChanges || [];
    const chgRows = changes.slice(0, 30).map(c => {
      const statusMap = { open: ['处理中', 'warn'], resolved: ['已修复', 'ok'], auto_fixed: ['自动修复', 'ok'] };
      const si = statusMap[c.status] || [c.status, 'info'];
      const sev = (c.severity === 'high' || c.severity === 'critical') ? 'off' : (c.severity === 'warn' ? 'warn' : 'info');
      const sla = c.status === 'open'
        ? (c.slaDueAt ? `SLA 截止 ${new Date(c.slaDueAt).toLocaleString()}` : '')
        : `${c.repairMinutes !== undefined && c.repairMinutes !== null ? c.repairMinutes + ' 分钟' : ''}${c.withinSla === true ? ' · SLA 内' : (c.withinSla === false ? ' · 超 SLA' : '')}`;
      return H.tr([
        `<span class="small">${dt(c.detectedAt || c.createdAt)}</span>`,
        `<span class="strong">${esc(channelName(c.channelKey))}</span><div class="small muted">${esc(c.channelKey)}</div>`,
        `${H.badge(c.severity || 'info', sev)}<div class="small muted">${esc(c.type || '')}</div>`,
        `<span class="strong">${esc(c.title || '')}</span><div class="small muted">${esc((c.detail || '').slice(0, 160))}</div>`,
        `${H.badge(si[0], si[1])}<div class="small muted">${esc(sla)}</div>`,
        c.status === 'open' ? `<button class="btn sm" onclick="adminResolveChange('${escAttr(c.id)}')">标记已处理</button>` : '<span class="small muted">—</span>'
      ]);
    });
    const lastRun = st.lastRun;
    const runNote = lastRun ? `最近巡检：${new Date(lastRun.createdAt).toLocaleString()} · ${esc(String(lastRun.note || '').slice(0, 160))}` : '尚未执行巡检';
    const healthText = !lastRun ? '未巡检' : ((st.openChanges && st.openChanges.length) ? '存在未闭环风险' : '全部健康');
    return H.card('渠道变动监控与风险修复（定时巡检 + SLA）', `${cfgHtml}<div class="small muted" style="margin:8px 0">${runNote} · 当前状态：${esc(healthText)}</div>` + (chRows.length ? H.table(['渠道', '接入', '健康度', '未闭环风险', '最近巡检', '最近同步 / 测通', '上游探测'], chRows) : '<div class="small muted">暂无巡检数据</div>'), { plain: true, sub: `后台可配置巡检周期、同步/测通阈值、修复 SLA 与自动修复；定时任务按配置周期巡检，风险超时前提醒并统计修复时长` }) +
      H.card('渠道变动 / 风险处理记录', chgRows.length ? H.table(['发现时间', '渠道', '级别 / 类型', '事件', '状态 / 修复时长', '操作'], chgRows) : '<div class="small muted">暂无变动记录</div>', { plain: true, sub: '记录适配器规格变动、上游接口字段变动、测通/同步异常、死信积压、活动到期与未核实等；支持人工确认已处理' });
  }

  const yuan = v => '¥' + (Number(v) || 0).toFixed(2);
  function dt(ts) { return window.fmtTime ? fmtTime(ts) : (ts ? new Date(ts).toLocaleString() : '—'); }
  function badgeOf(status) {
    const ok = ['connected', 'active', 'credited', 'completed', 'approved', 'paid', 'settled', 'online'];
    const warn = ['pending', 'paying', 'pending_review', 'suspended', 'init', 'unconfigured', 'offline'];
    const bad = ['failed', 'rejected', 'refunded', 'reversed', 'banned', 'disabled', 'error'];
    const t = ok.includes(status) ? 'ok' : warn.includes(status) ? 'warn' : bad.includes(status) ? 'off' : 'info';
    return H.badge(status || '—', t);
  }
  function loadingHtml(title) {
    return H.head(title, '正在从 /api/admin/* 加载实时数据…') + H.card('', `<div class="notice blue">加载中…</div>`);
  }
  function channelName(key) {
    const c = (Live.data.channels || []).find(x => x.key === key);
    return c ? c.name : (key || '未分类');
  }
  function ynum(v) { return '¥' + (Number(v) || 0).toFixed(2); }
  function filterChips(options, current, handler) {
    return `<div class="pill-row" style="display:flex;gap:6px;flex-wrap:wrap;margin:8px 0">${options.map(o => `<button class="btn sm${o[0] === current ? ' primary' : ''}" onclick="${handler}('${escAttr(o[0])}')">${esc(o[1])}</button>`).join('')}</div>`;
  }

  /* ===== 工作台 ===== */
  RENDER['dash-home'] = () => {
    const d = Live.data.dashboard;
    if (!d) return Live.data.loaded ? H.head('工作台', '实时数据未加载') + H.card('', `<div class="notice red">${esc((Live.data.errors || []).join('；') || '请刷新重试')}</div>`) : loadingHtml('工作台');
    const k = d.kpis || {};
    const todos = d.todos || {};
    const knownTodo = [
      ['pendingWithdrawals', '待审提现', 'wd-review'], ['pendingWithdrawalCount', '待审提现', 'wd-review'],
      ['suspendedOrders', '异常订单', 'or-list'], ['openTickets', '客诉工单', 'rk-tickets']
    ];
    const todoRows = knownTodo.filter(t => todos[t[0]] != null && Number(todos[t[0]]) > 0).map(t => `<div class="todo" onclick="go('${t[2]}')"><div class="ic">待</div><div style="min-width:0"><b>${t[1]}</b><small>${esc(t[0])}</small></div><div class="cnt">${esc(todos[t[0]])}</div></div>`).join('');
    return H.head('工作台', `实时数据 · 更新于 ${dt(d.generatedAt)}`, [`<button class="btn" onclick="AdminLive.refresh()">刷新数据</button>`]) +
      H.kpis([
        ['今日 GMV', yuan(k.todayGmvYuan), `${k.todayOrders || 0} 单`],
        ['今日预估净佣金 C', yuan(k.todayEstimatedCYuan), '真实订单汇总'],
        ['累计佣金总合（净佣金 C）', yuan(k.totalNetCYuan), `毛佣金 ${yuan(k.totalGrossYuan)} · 含不分佣商品`],
        ['不分佣商品佣金（全额留存）', yuan(k.excludedNetCYuan), `今日 ${yuan(k.todayExcludedNetCYuan)}`],
        ['平台留存（累计）', yuan(k.platformRetentionYuan), `总订单 ${k.totalOrders || 0}`],
        ['已发金豆', `${k.creditedBeans || 0} 豆`, '已入账'],
        ['待结算金豆', `${k.pendingBeans || 0} 豆`, '售后期内'],
        ['提现待审金额', yuan(k.pendingWithdrawYuan), '待处理'],
        ['退款率', `${((Number(k.refundRate) || 0) * 100).toFixed(2)}%`, '全量订单'],
        ['活跃推客', k.activePromoters || 0, '已开通推客']
      ]) +
      H.card('待办中心', todoRows ? `<div class="todo-grid">${todoRows}</div>` : '<div class="small muted">暂无待办</div>', { plain: true, sub: '点击卡片直达处理页面' }) +
      H.note('真实接口：GET /api/admin/dashboard；数据来自服务端订单、金豆、提现与风控集合。');
  };

  /* ===== 渠道管理（配置 + 渠道经营数据） ===== */
  RENDER['ch-list'] = () => {
    if (!Live.isReady('ch-list')) return loadingHtml('渠道管理');
    const chs = Live.data.channels || [];
    const stats = new Map((Live.data.reportChannels || []).map(r => [r.key, r]));
    const connected = chs.filter(c => c.status === 'connected').length;
    const pending = chs.filter(c => c.status !== 'connected').length;
    const lastOk = chs.filter(c => c.lastTestOk).length;
    const prodCount = key => ((Live.data.productStats && Live.data.productStats.byChannel) || {})[key] || 0;
    const cpMap = new Map(((Live.data.reportChannelProfit && Live.data.reportChannelProfit.rows) || []).map(r => [r.channelKey, r]));
    return H.head('渠道管理', '渠道配置、测通与渠道经营数据 · 密钥仅展示掩码', [
      `<button class="btn" onclick="AdminLive.refresh()">刷新</button>`
    ]) +
      H.notice('真实接口：GET/PUT /api/admin/channels/:key、POST /api/admin/channels/:key/test、GET /api/admin/reports/channels、GET /api/admin/reports/channel-profit。', 'blue') +
      H.kpis([
        ['渠道总数', chs.length, '直连 + 聚合 + 自定义'],
        ['已接入', connected, 'status=connected'],
        ['待配置 / 待接入', pending, '含沙箱'],
        ['最近测通通过', lastOk, 'lastTestOk=true']
      ]) +
      (() => {
        const cp = Live.data.reportChannelProfit || { rows: [], totals: {}, note: '' };
        const cpRows = cp.rows || [];
        const t = cp.totals || {};
        const F = window.ADMIN_F || {};
        const curPreset = F.channelProfitPreset || '30d';
        const presetOpts = [['today', '今日'], ['7d', '近7天'], ['30d', '近30天'], ['month', '本月'], ['all', '全部'], ['custom', '自定义']]
          .map(([k, l]) => `<option value="${k}" ${curPreset === k ? 'selected' : ''}>${l}</option>`).join('');
        const startVal = curPreset === 'all' ? '' : chProfitDateInput(cp.start);
        const endVal = curPreset === 'all' ? '' : chProfitDateInput(cp.end);
        const rowCells = r => [
          `<span class="strong">${esc(r.channelName || r.channelKey)}</span><div class="small muted">${esc(r.channelKey)}</div>`,
          `${r.validOrders || 0} / ${r.orders || 0}${r.refundedOrders ? `<div class="small muted">退款 ${r.refundedOrders}</div>` : ''}`,
          yuan(r.gmvYuan),
          yuan(r.cGrossYuan),
          yuan(r.feeYuan),
          `<span class="strong">${yuan(r.netCYuan)}</span>`,
          yuan(r.fixedFeeYuan),
          yuan(r.rebateTotalYuan),
          `<span class="strong">${yuan(r.platformProfitYuan)}</span>`,
          yuan(r.pendingRebateYuan),
          yuan(r.settledIncomeYuan),
          yuan(r.withdrawnYuan),
          yuan(r.unwithdrawnYuan)
        ];
        const staticTr = cells => H.tr(cells).replace('<tr>', '<tr data-static="1">');
        const totalRow = `<tr data-static="1" style="font-weight:700;background:#f8fafc">${rowCells(Object.assign({}, t, { channelName: '全部渠道合计', channelKey: 'TOTAL' })).map(c => `<td>${c}</td>`).join('')}</tr>`;
        // 渠道商品与收益总览：每个渠道的商品数量 + 渠道收益（净佣金 C）/ 平台净收益 / 用户返利成本
        const allKeys = Array.from(new Set([].concat(
          cpRows.map(r => r.channelKey),
          chs.map(c => c.key),
          Object.keys((Live.data.productStats && Live.data.productStats.byChannel) || {})
        ))).filter(k => k && k !== '__other__');
        const chNameOf = k => { const c = chs.find(x => x.key === k); const r = cpMap.get(k); return (c && c.name) || (r && r.channelFullName) || k; };
        const totalProd = Number((Live.data.productStats && Live.data.productStats.total) || 0);
        const overviewRows = allKeys.map(k => {
          const r = cpMap.get(k) || {};
          const cnt = prodCount(k);
          return {
            key: k,
            name: chNameOf(k),
            products: cnt,
            productShare: totalProd > 0 ? ((cnt / totalProd) * 100).toFixed(1) + '%' : '—',
            orders: r.validOrders || 0,
            gmvYuan: r.gmvYuan || '¥0.00',
            netCYuan: r.netCYuan || '¥0.00',
            platformProfitYuan: r.platformProfitYuan || '¥0.00',
            rebateTotalYuan: r.rebateTotalYuan || '¥0.00'
          };
        }).sort((a, b) => (b.products - a.products) || (Number(b.netCYuan.replace(/[^\d.-]/g, '')) || 0) - (Number(a.netCYuan.replace(/[^\d.-]/g, '')) || 0));
        const overviewTotal = {
          name: '全部渠道合计',
          products: totalProd,
          productShare: '100%',
          orders: t.validOrders || 0,
          gmvYuan: yuan(t.gmvYuan),
          netCYuan: yuan(t.netCYuan),
          platformProfitYuan: yuan(t.platformProfitYuan),
          rebateTotalYuan: yuan(t.rebateTotalYuan)
        };
        const ovCells = r => [
          `<span class="strong">${esc(r.name)}</span><div class="small muted">${esc(r.key || 'TOTAL')}</div>`,
          `<span class="strong">${Number(r.products || 0).toLocaleString()}</span><div class="small muted">占比 ${esc(r.productShare || '—')}</div>`,
          `${r.orders || 0}`,
          yuan(r.gmvYuan),
          `<span class="strong">${yuan(r.netCYuan)}</span>`,
          yuan(r.platformProfitYuan),
          yuan(r.rebateTotalYuan)
        ];
        const overviewCard = H.card('渠道商品与收益总览', H.table(['渠道', '商品数量', '有效订单', 'GMV', '渠道收益（净佣金C）', '平台净收益', '用户返利成本'],
          overviewRows.length ? [...overviewRows.map(r => staticTr(ovCells(r))), `<tr data-static="1" style="font-weight:700;background:#f8fafc">${ovCells(overviewTotal).map(c => `<td>${c}</td>`).join('')}</tr>`]
            : [staticTr(['<span class="small muted">暂无数据</span>', '', '', '', '', '', ''])]),
          { plain: true, sub: `商品数量来自全库商品统计（共 ${totalProd.toLocaleString()} 个）· 收益按所选时间段 ${esc(cp.startText || '')} ~ ${esc(cp.endText || '')} 统计` });
        return overviewCard + H.card('渠道利润表',
          `<div class="filters" style="margin-bottom:10px">
            <select class="select" data-no-table-filter="1" style="width:120px" onchange="adminChannelProfitPreset(this.value)">${presetOpts}</select>
            <input class="input" data-no-table-filter="1" type="date" id="chProfitStart" style="width:150px" value="${escAttr(startVal)}">
            <span class="small muted">至</span>
            <input class="input" data-no-table-filter="1" type="date" id="chProfitEnd" style="width:150px" value="${escAttr(endVal)}">
            <button class="btn primary" onclick="adminChannelProfitApply()">查询</button>
            <button class="btn ghost" onclick="adminChannelProfitPreset('30d')">重置</button>
            <span class="spacer"></span>
            <span class="small muted">${esc(cp.startText || '')} ~ ${esc(cp.endText || '')}</span>
          </div>` +
          H.kpis([
            ['区间渠道总收益（净佣金C）', yuan(t.netCYuan), '毛佣金 - 渠道费用'],
            ['区间平台净收益', yuan(t.platformProfitYuan), '净佣金 - 用户返利 - 固定渠道费'],
            ['用户返利成本', yuan(t.rebateTotalYuan), '含待结算 ' + yuan(t.pendingRebateYuan)],
            ['已提现金额', yuan(t.withdrawnYuan), '已打款提现按渠道收益占比分摊'],
            ['未提现金额', yuan(t.unwithdrawnYuan), '已结算用户收益 - 已提现']
          ]) +
          H.table(['渠道', '有效 / 总订单', 'GMV', '毛佣金', '渠道费用', '净佣金C（总收益）', '固定渠道费', '用户返利成本', '平台净收益', '待结算返利', '用户已结算收益', '已提现金额', '未提现金额'],
            cpRows.length ? [...cpRows.map(r => staticTr(rowCells(r))), totalRow] : [staticTr(['<span class="small muted">所选时间段暂无数据</span>', '', '', '', '', '', '', '', '', '', '', '', ''])]) +
          (cp.note ? `<div class="small muted" style="padding:8px 12px 0">${esc(cp.note)}</div>` : ''),
          { plain: true, sub: `共 ${cpRows.length} 个渠道 · 区间 ${esc(cp.startText || '')} ~ ${esc(cp.endText || '')}` });
      })() +
      H.card('渠道列表与配置', H.table(['渠道', '类型', '状态', '商品数量', '渠道收益（区间）', '密钥 / 关键配置', '最近测通', '操作'], chs.map(c => H.tr([
        `<span class="strong">${esc(c.name)}</span><div class="small muted">${esc(c.key)} · ${esc(c.env || '')} · ${esc(c.authType || '')}</div><div class="small muted">指定商品转链：${c.syncCapability && c.syncCapability.linkCapability === 'direct_api' ? '官方 API 实时生成' : (c.syncCapability && c.syncCapability.pull ? '运营绑定镜像 / 通用券兜底' : '活动页转链 / 回调')}</div>`,
        `<span class="small">${esc(c.type === 'aggregator' ? '聚合' : c.type === 'direct' ? '直连' : (c.type || '—'))}</span>`,
        badgeOf(c.status) + (c.guideOnly ? ' ' + H.badge('仅导购', 'warn') : ''),
        `<span class="strong">${prodCount(c.key).toLocaleString()}</span>`,
        (() => { const r = cpMap.get(c.key); return r ? `<span class="strong">${yuan(r.netCYuan)}</span><div class="small muted">平台净收益 ${yuan(r.platformProfitYuan)}</div>` : '<span class="small muted">¥0.00</span>'; })(),
        `<span class="small">${(c.configFields || []).slice(0, 4).map(f => `${esc(f)}: ${esc(c.config && c.config[f] !== undefined && c.config[f] !== '' ? c.config[f] : '—')}`).join('<br>')}</span>`,
        c.lastTestAt ? `${H.badge(c.lastTestOk ? '通过' : '失败', c.lastTestOk ? 'ok' : 'off')}<div class="small muted">${dt(c.lastTestAt)}</div><div class="small muted">${esc(typeof c.lastTestSummary === 'string' ? c.lastTestSummary.slice(0, 80) : (c.lastTestSummary ? JSON.stringify(c.lastTestSummary).slice(0, 60) : ''))}</div>` : '<span class="small muted">未测通</span>',
        `<button class="btn sm" onclick="adminOpenChannelConfig('${escAttr(c.key)}')">配置</button> <button class="btn sm" onclick="adminTestChannel('${escAttr(c.key)}')">测通</button>${(c.syncCapability && c.syncCapability.pull) ? ` <button class="btn sm" onclick="adminTriggerSync('${escAttr(c.key)}')">同步订单</button>` : ''}`
      ]))), { plain: true, sub: `共 ${chs.length} 个渠道` }) +
      H.card('订单同步任务（渠道适配器）', H.table(['渠道', '接入状态', '同步方式', '凭证完整性', '最近同步', '最近任务', '操作'], (Live.data.syncTasks || []).map(t => H.tr([
        `<span class="strong">${esc(t.name || t.channelKey)}</span><div class="small muted">${esc(t.channelKey)}${t.endpoint ? ' · ' + esc(t.endpoint) : ''}</div>`,
        badgeOf(t.status),
        t.pull
          ? `${H.badge('主动拉单', 'ok')}${t.productSync ? ' ' + H.badge('支持商品同步', 'info') : ''}<div class="small muted">${esc((t.syncNote || '').slice(0, 90))}</div>`
          : `${H.badge('回调接入', 'warn')}<div class="small muted">${esc((t.syncNote || '').slice(0, 90))}</div>`,
        (t.missingFields && t.missingFields.length)
          ? `<span class="small" style="color:#b45309">缺少：${esc(t.missingFields.join('、'))}</span>`
          : `<span class="small muted">${t.pull ? '已配置' : '—'}</span>`,
        t.lastSyncAt ? `<span class="small">${dt(t.lastSyncAt)}</span>` : '<span class="small muted">—</span>',
        t.lastRun
          ? `${syncRunBadge(t.lastRun.status)}<div class="small muted">${esc(String(t.lastRun.note || '').slice(0, 100))}</div><div class="small muted">${dt(t.lastRun.createdAt)}</div>`
          : '<span class="small muted">暂无记录</span>',
        t.pull
          ? `<button class="btn sm" onclick="adminTriggerSync('${escAttr(t.channelKey)}')">立即同步</button>`
          : '<span class="small muted">—</span>'
      ]))), { plain: true, sub: `真实联调开关 LIVE_CHANNEL_CALLS=${Live.data.syncTasks && Live.data.syncTasks.length ? (Live.data.syncTasks[0].liveEnabled ? '已开启' : '未开启（仅记录任务）') : '未知'} · 拉单后自动归因建单、核销、结算入账、退款冲正` }) +
      renderCampaignCard() +
      renderWatchCards() +
      H.note('未接入渠道不会展示给用户端下单；聚推客需配置 apiKey + sid 并测通后，活动转链与订单同步才会生效。直连渠道（拼多多/美团/淘宝/京东/飞猪/抖音/唯品会）已内置订单查询适配器：配置凭证并将 LIVE_CHANNEL_CALLS 设为 true 后，可直接手动或定时拉单；未归因订单进入死信队列。');
  };

  /* ===== 功能渠道分配 ===== */
  const FEATURE_SCENE_LABEL = { ec: '电商隐藏券', waimai: '外卖', groupbuy: '到店团购/品牌点单', instant: '闪购/即时零售', hotel: '酒店民宿', ticket: '景点门票', movie: '电影票/会员卡券', ride: '打车出行', express: '寄件', software: '会员卡券', travel: '机票火车票' };
  function chStateBadge(ch) {
    const st = ch.connected ? '已接通' : (ch.status === 'degraded' ? '需重测' : (ch.status === 'pending' ? '待配置' : (ch.status === 'disabled' ? '已停用' : (ch.status || '未接入'))));
    return H.badge(st, ch.connected ? 'ok' : (ch.status === 'degraded' ? 'warn' : 'off'));
  }
  function featureChannelOptions(current, channels) {
    const cur = current || 'auto';
    const head = `<option value="auto" ${cur === 'auto' ? 'selected' : ''}>自动（系统默认：直连优先，缺失走聚合）</option>`;
    return head + channels.map(c => `<option value="${escAttr(c.key)}" ${cur === c.key ? 'selected' : ''}>${esc(c.name)}（${c.connected ? '已接通' : (c.status || '未接入')}${c.feeRateBps ? ' · 费率 ' + (c.feeRateBps / 100).toFixed(2) + '%' : ''}）</option>`).join('');
  }
  RENDER['ch-assign'] = () => {
    if (!Live.isReady('ch-assign')) return loadingHtml('功能渠道分配');
    const fc = Live.data.featureChannels || { features: [], channels: [] };
    const channels = fc.channels || [];
    const cpRowsAssign = (Live.data.reportChannelProfit && Live.data.reportChannelProfit.rows) || [];
    const cpMapAssign = new Map(cpRowsAssign.map(r => [r.channelKey, r]));
    const prodByChAssign = (Live.data.productStats && Live.data.productStats.byChannel) || {};
    const rows = (fc.features || []).map(f => H.tr([
      `<span class="strong">${esc(f.name)}</span><div class="small muted">${esc(f.key)}</div>`,
      `<span class="small muted">${esc(f.desc || '')}</span>`,
      `<select class="select" id="fc-ch-${escAttr(f.key)}">${featureChannelOptions(f.channelKey || f.defaultChannel || 'auto', channels)}</select>`,
      `<label class="small"><input type="checkbox" id="fc-fb-${escAttr(f.key)}" ${f.fallback !== false ? 'checked' : ''} /> 不可用时自动回落</label>`,
      f.updatedAt ? `<span class="small muted">${dt(f.updatedAt)}</span>` : '<span class="small muted">默认</span>',
      `<button class="btn sm primary" onclick="adminSaveFeatureChannel('${escAttr(f.key)}')">保存</button>`
    ]));
    return H.head('功能渠道分配', '每个功能可单独指定优先渠道，后续有更划算的渠道可随时切换，降低渠道成本', [
      `<button class="btn" onclick="AdminLive.refresh()">刷新</button>`
    ]) + H.notice('说明：选「自动」保持现有逻辑；电商选聚推客/京东/淘宝按所选渠道优先；外卖、团购、酒店、闪购、门票切到聚推客时优先匹配同场景活动聚合转链（带 sid 归因），没有可用活动会自动回落当前直连渠道，不影响下单与归因。保存后约 15 秒内生效。', 'blue') +
      H.card('渠道状态与费率参考', H.table(['渠道', '状态', '商品数量', '渠道收益（近30天）', '平台净收益（近30天）', '结算模式', '渠道费率', '仅导购'], channels.map(c => H.tr([
        `<span class="strong">${esc(c.name)}</span><div class="small muted">${esc(c.key)}</div>`,
        chStateBadge(c),
        `<span class="strong">${Number(prodByChAssign[c.key] || 0).toLocaleString()}</span>`,
        (() => { const r = cpMapAssign.get(c.key); return r ? `<span class="strong">${yuan(r.netCYuan)}</span>` : '<span class="small muted">¥0.00</span>'; })(),
        (() => { const r = cpMapAssign.get(c.key); return r ? yuan(r.platformProfitYuan) : '<span class="small muted">¥0.00</span>'; })(),
        esc(c.settlementMode || '—'),
        c.feeRateBps ? (c.feeRateBps / 100).toFixed(2) + '%' : '—',
        c.guideOnly ? H.badge('仅导购', 'warn') : '—'
      ]))), { plain: true, sub: '费率以各渠道结算单为准，仅作选择渠道时的参考' }) +
      H.card('功能渠道分配', H.table(['功能', '说明', '优先渠道', '回落策略', '最近修改', '操作'], rows), { plain: true, sub: '共 ' + (fc.features || []).length + ' 个功能 · 保存后立即调用真实接口 /api/admin/feature-channels' });
  };
  window.adminSaveFeatureChannel = async function (key) {
    const sel = document.getElementById('fc-ch-' + key);
    const fb = document.getElementById('fc-fb-' + key);
    if (!sel) return;
    const channelKey = sel.value || 'auto';
    const fallback = !fb || fb.checked;
    try {
      await AdminAPI.saveFeatureChannel(key, { channelKey, fallback });
      toast('已保存：' + key + ' → ' + channelKey);
      await AdminLive.refresh();
    } catch (e) { alert('保存失败：' + ((e && e.message) || e)); }
  };

  /* ===== 活动中心（CPS 平台活动广场） ===== */
  const ACT_TYPE_LABEL = { coupon: '优惠券', bonus: '奖励', commission_boost: '加佣', subsidy: '补贴', policy: '政策', other: '其他' };
  function actSourceLabel(a) {
    const s = String((a && a.source) || '');
    if (s === 'jutuike') return 'CPS平台同步';
    if (s === 'manual') return '手动创建';
    if (s === 'official_site') return '官方站点';
    return s || '平台活动';
  }
  function actStatusInfo(a) {
    const now = Date.now();
    if (a.status === 'online') {
      if (a.endAt && Number(a.endAt) <= now) return ['已过期', 'warn'];
      if (a.startAt && Number(a.startAt) > now) return ['未开始', 'info'];
      return ['在线', 'ok'];
    }
    if (a.offlineReason === 'expired') return ['已过期', 'off'];
    if (a.offlineReason === 'upstream_unavailable' || a.offlineReason === 'upstream_removed') return ['上游失效', 'off'];
    if (a.offlineReason === 'admin_offline') return ['已手动下架', 'off'];
    return ['已下线', 'off'];
  }
  RENDER['pr-activities'] = () => {
    if (!Live.isReady('pr-activities')) return loadingHtml('CPS活动广场');
    const all = Live.data.activities || [];
    const F = window.ADMIN_F;
    const kw = String(F.actKw || '').trim().toLowerCase();
    const scenes = Array.from(new Set(all.map(a => a.scene).filter(Boolean)));
    const list = all.filter(a => {
      if (F.actScene !== 'all' && a.scene !== F.actScene) return false;
      if (F.actSource === 'jutuike' && a.source !== 'jutuike') return false;
      if (F.actSource === 'manual' && a.source === 'jutuike') return false;
      const st = actStatusInfo(a)[0];
      if (F.actStatus === 'online' && st !== '在线' && st !== '未开始') return false;
      if (F.actStatus === 'offline' && (st === '在线' || st === '未开始')) return false;
      if (F.actStatus === 'expired' && st !== '已过期' && st !== '上游失效') return false;
      if (kw && ![a.title, a.platform, a.rules, a.id].filter(Boolean).join(' ').toLowerCase().includes(kw)) return false;
      return true;
    });
    const online = all.filter(a => actStatusInfo(a)[0] === '在线').length;
    const offline = all.length - online;
    const synced = all.filter(a => a.source === 'jutuike').length;
    const high = all.filter(a => a.highValue).length;
    const sceneOpts = `<option value="all">全部场景</option>` + scenes.map(s => `<option value="${escAttr(s)}" ${F.actScene === s ? 'selected' : ''}>${esc(FEATURE_SCENE_LABEL[s] || s)}</option>`).join('');
    const stOpts = [['all', '全部状态'], ['online', '在线 / 未开始'], ['offline', '已下线'], ['expired', '已过期 / 上游失效']].map(([v, t]) => `<option value="${v}" ${F.actStatus === v ? 'selected' : ''}>${t}</option>`).join('');
    const srcOpts = [['all', '全部来源'], ['jutuike', 'CPS平台同步'], ['manual', '手动创建']].map(([v, t]) => `<option value="${v}" ${F.actSource === v ? 'selected' : ''}>${t}</option>`).join('');
    const rows = list.slice(0, 400).map(a => {
      const st = actStatusInfo(a);
      const valid = `${a.startAt ? new Date(a.startAt).toLocaleDateString() : '长期'} ~ ${a.endAt ? new Date(a.endAt).toLocaleDateString() : '长期'}`;
      const actions = [
        `<button class="btn sm primary" onclick="adminActivityLink('${escAttr(a.id)}')">参与 / 取链</button>`,
        a.status === 'online'
          ? `<button class="btn sm" onclick="adminToggleActivity('${escAttr(a.id)}','online')">下架</button>`
          : `<button class="btn sm" onclick="adminToggleActivity('${escAttr(a.id)}','offline')">上架</button>`
      ].join(' ');
      return H.tr([
        `<span class="strong">${esc(a.title || a.id)}</span><div class="small muted">${esc(a.id)}${a.actId ? ' · actId=' + esc(a.actId) : ''}</div>${a.rules ? `<div class="small muted">${esc(String(a.rules).slice(0, 80))}</div>` : ''}`,
        esc(a.platform || '—'),
        esc(FEATURE_SCENE_LABEL[a.scene] || a.scene || '—'),
        esc(ACT_TYPE_LABEL[a.type] || a.type || '—') + (a.highValue ? ' ' + H.badge('高返', 'warn') : ''),
        `<span class="small">${esc(valid)}</span>${a.lastLinkCheckAt ? `<div class="small muted">链接巡检：${new Date(a.lastLinkCheckAt).toLocaleString()} ${a.linkOk ? '正常' : '异常'}</div>` : ''}`,
        `${H.badge(st[0], st[1])}${a.offlineReason ? `<div class="small muted">${esc(a.offlineReason)}</div>` : ''}`,
        `<span class="small">${esc(actSourceLabel(a))}</span>`,
        actions
      ]);
    });
    return H.head('CPS活动广场', '查看 CPS 平台给推广商的活动、参与活动、同步更新、清理失效活动与链接', [
      `<button class="btn primary" onclick="adminSyncActivities()">立即同步CPS活动</button>`,
      `<button class="btn" onclick="adminMaintainActivities()">清理失效 / 巡检链接</button>`,
      `<button class="btn" onclick="AdminLive.refresh()">刷新</button>`
    ]) + H.notice('活动数据来自 /api/admin/activities（含聚推客定时同步活动）；系统每 10 分钟自动下线过期活动、下架失效活动商品并抽样巡检活动链接；点「参与 / 取链」可生成管理端预览/参与链接。', 'blue') +
      H.kpis([
        ['活动总数', all.length, '含平台同步与手动活动'],
        ['在线活动', online, '用户端可见'],
        ['已下线 / 过期', offline, '已自动或手动清理'],
        ['CPS平台同步', synced, '定期自动更新'],
        ['高返活动', high, '重点推荐参与']
      ]) +
      H.card('活动列表', `<div class="filters" style="margin-bottom:8px">
        <select class="select" onchange="ADMIN_F.actScene=this.value;renderPage()">${sceneOpts}</select>
        <select class="select" onchange="ADMIN_F.actStatus=this.value;renderPage()">${stOpts}</select>
        <select class="select" onchange="ADMIN_F.actSource=this.value;renderPage()">${srcOpts}</select>
        <input class="input" style="max-width:220px" id="actKwInput" placeholder="搜索活动标题 / 平台 / ID" value="${escAttr(F.actKw || '')}" onkeydown="if(event.key==='Enter'){ADMIN_F.actKw=this.value;renderPage();}" />
        <button class="btn" onclick="ADMIN_F.actKw=document.getElementById('actKwInput').value;renderPage()">搜索</button>
      </div>${H.table(['活动', '平台', '场景', '类型', '有效期', '状态', '来源', '操作'], rows)}`, { plain: true, sub: `共 ${all.length} 条，当前筛选 ${list.length} 条（最多展示前 400 条）` }) +
      H.note('提示：上游已失效/已过期的活动会自动下线并从用户端隐藏；点「立即同步CPS活动」会实时拉取聚推客活动列表并核对上下架。');
  };
  window.adminActSetStatus = () => {};
  window.__actLinkCache = {};
  window.adminSyncActivities = async function () {
    try {
      toast('正在同步CPS活动…');
      const res = await AdminAPI.syncActivities();
      window.alert(`同步完成：拉取 ${res.fetched || 0} 条，更新 ${res.upserted || 0} 条，下线 ${res.offline || 0} 条`);
      await AdminLive.refresh();
    } catch (e) { alert('同步失败：' + ((e && e.message) || e)); }
  };
  window.adminMaintainActivities = async function () {
    try {
      toast('正在清理失效活动并巡检链接…');
      const res = await AdminAPI.maintainActivities({ probe: true, probeLimit: 6 });
      const s = (res && res.summary) || res || {};
      window.alert(`巡检完成：过期下线 ${s.expiredOffline || 0} 条，失效活动商品下架 ${s.productsOffline || 0} 个，链接巡检 ${s.linkChecked || 0} 条（上游失效 ${s.linkOffline || 0} 条）${s.skippedProbe ? '，本轮未执行外部链接探测' : ''}`);
      await AdminLive.refresh();
    } catch (e) { alert('巡检失败：' + ((e && e.message) || e)); }
  };
  window.adminActivityLink = async function (id) {
    try {
      toast('正在生成参与链接…');
      const res = await AdminAPI.activityLink(id);
      window.__actLinkCache[id] = res || {};
      const r = res || {};
      const lines = [];
      if (r.url) lines.push(`<div class="small muted">参与链接</div><div style="word-break:break-all"><a href="${escAttr(r.url)}" target="_blank" rel="noopener">${esc(r.url)}</a></div>`);
      if (r.copyCode) lines.push(`<div class="small muted" style="margin-top:8px">口令 / 专属码</div><div class="strong" style="word-break:break-all">${esc(r.copyCode)}</div>`);
      if (r.miniAppId || r.miniPath) lines.push(`<div class="small muted" style="margin-top:8px">小程序</div><div class="small">appId：${esc(r.miniAppId || '—')}<br>path：${esc(r.miniPath || '—')}</div>`);
      if (r.qrcodeUrl) lines.push(`<div class="small muted" style="margin-top:8px">活动小程序码</div><div style="word-break:break-all"><a href="${escAttr(r.qrcodeUrl)}" target="_blank" rel="noopener">${esc(r.qrcodeUrl)}</a></div>`);
      if (!lines.length) lines.push('<div class="notice blue">该活动暂无可直接打开的参与链接</div>');
      openDrawer('参与活动 · ' + (r.title || id), lines.join('') + `<div class="notice blue" style="margin-top:10px">${esc(r.message || '')}</div>`, `<button class="btn ghost" onclick="closeDrawer()">关闭</button><button class="btn" onclick="adminCopyActLink('${escAttr(id)}')">复制链接 / 口令</button><button class="btn primary" onclick="adminOpenActLink('${escAttr(id)}')">打开参与链接</button>`);
    } catch (e) { alert('生成参与链接失败：' + ((e && e.message) || e)); }
  };
  window.adminCopyActLink = function (id) {
    const r = window.__actLinkCache[id] || {};
    const txt = r.copyCode || r.url || r.miniPath || r.qrcodeUrl || '';
    if (!txt) { alert('暂无可复制内容'); return; }
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(txt).then(() => toast('已复制')).catch(() => alert(txt));
    else alert(txt);
  };
  window.adminOpenActLink = function (id) {
    const r = window.__actLinkCache[id] || {};
    if (r.url) window.open(r.url, '_blank', 'noopener');
    else if (r.copyCode) { window.adminCopyActLink(id); alert('该活动为口令形式，已尝试复制口令，请打开对应 App 参与'); }
    else if (r.miniPath) alert('小程序路径：' + r.miniPath + (r.miniAppId ? '\nAppID：' + r.miniAppId : ''));
    else alert('暂无可直接打开的链接');
  };
  window.adminToggleActivity = async function (id, currentStatus) {
    const next = currentStatus === 'online' ? 'offline' : 'online';
    try {
      await AdminAPI.setActivityStatus(id, { status: next });
      toast(next === 'online' ? '已上架' : '已下架');
      await AdminLive.refresh();
    } catch (e) { alert('操作失败：' + ((e && e.message) || e)); }
  };

  /* ===== 订单找回 / 补单 ===== */
  const REC_QUEUE_LABEL = { jutuike_order_sync: '聚合渠道', channel_order_sync: '直连渠道' };
  const REC_STATUS_LABEL = { pending: ['待归因', 'warn'], resolved: ['已补单/已处理', 'ok'], failed: ['自动重试失败', 'off'] };
  function recTs(v) {
    if (!v) return '—';
    const t = Number(v);
    if (Number.isFinite(t) && t > 0) return dt(t < 1e12 ? t * 1000 : t);
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? String(v) : d.toLocaleString();
  }
  function recCandidateList(cands, deadLetterId) {
    if (!cands || !cands.length) return '<div class="notice blue">未找到候选点击，可在下方按用户 ID 生成补录关联后补单。</div>';
    return cands.map(c => `<div style="border:1px solid #e2e8f0;border-radius:8px;padding:8px;margin-bottom:6px">
      <div class="strong">${esc(c.productTitle || '（无商品标题）')}</div>
      <div class="small muted">点击 ${esc(c.clickToken || '')} · 用户 ${esc(c.userId || '—')}${c.user && (c.user.nickname || c.user.mobile) ? '（' + esc(c.user.nickname || c.user.mobile) + '）' : ''} · ${esc(channelName(c.channelKey))} · ${esc(recTs(c.createdAt))}</div>
      <div class="small muted">归因码：${esc(c.sid || '—')} · 匹配分 ${esc(String(c.score || ''))} · ${esc((c.why || []).join('、'))}</div>
      ${deadLetterId ? `<div class="mt8"><button class="btn sm primary" onclick="adminRecoveryRetry('${escAttr(deadLetterId)}', { clickToken: '${escAttr(c.clickToken || '')}' })">关联此点击并补单</button></div>` : ''}
    </div>`).join('');
  }
  RENDER['or-recovery'] = () => {
    if (!Live.isReady('or-recovery')) return loadingHtml('订单找回 / 补单');
    const rec = Live.data.orderRecovery || { total: 0, counts: {}, items: [], channels: [] };
    const F = window.ADMIN_F;
    const counts = rec.counts || {};
    const items = rec.items || [];
    const chs = rec.channels || [];
    const stOpts = [['pending', '待归因'], ['resolved', '已补单 / 已处理'], ['failed', '自动重试失败'], ['all', '全部']]
      .map(([v, t]) => `<option value="${v}" ${F.recStatus === v ? 'selected' : ''}>${t}</option>`).join('');
    const qOpts = [['', '全部同步队列'], ['jutuike_order_sync', '聚合渠道待归因'], ['channel_order_sync', '直连渠道待归因']]
      .map(([v, t]) => `<option value="${v}" ${F.recQueue === v ? 'selected' : ''}>${t}</option>`).join('');
    const rows = items.map(d => {
      const up = d.upstream || {};
      const st = REC_STATUS_LABEL[d.status || 'pending'] || [d.status || '—', 'info'];
      return H.tr([
        `<span class="strong">${esc(up.orderSn || d.refId || d.id)}</span><div class="small muted">${esc(up.title || '—')}</div>${up.actName ? `<div class="small muted">${esc(up.actName)}</div>` : ''}`,
        `<span class="small">${esc(channelName(up.channelKey || d.channelKey) || '—')}</span><div class="small muted">${esc(REC_QUEUE_LABEL[d.queue] || d.queue || '')}</div>`,
        `<span class="strong">¥${esc(up.payYuan || '0.00')}</span><div class="small muted">预估佣金 ¥${esc(up.commissionYuan || '0.00')}</div>`,
        `<span class="small">${esc(up.statusText || up.status || '—')}</span><div class="small muted">下单 ${esc(recTs(up.payTime))}</div>`,
        `${H.badge(st[0], st[1])}<div class="small muted">重试 ${Number(d.retries) || 0} 次${d.error ? ' · ' + esc(String(d.error).slice(0, 60)) : ''}</div><div class="small muted">入队 ${esc(recTs(d.createdAt))}${d.nextRetryAt ? ' · 下次 ' + esc(recTs(d.nextRetryAt)) : ''}</div>`,
        `<button class="btn sm primary" onclick="adminRecoveryRetry('${escAttr(d.id)}')">重试补单</button> <button class="btn sm" onclick="adminRecoveryCandidates('${escAttr(d.id)}')">候选关联</button>`
      ]);
    });
    const chOptions = (rec.channels || []).map(c => `<option value="${escAttr(c.key)}" ${c.key === 'jutuike' ? 'selected' : ''}>${esc(c.name || c.key)}（${esc(c.key)}）</option>`).join('');
    const cursorRows = chs.map(c => H.tr([
      `<span class="strong">${esc(c.name || c.key)}</span><div class="small muted">${esc(c.key)}</div>`,
      `<span class="small">${esc(recTs(c.lastOrderCursorMs))}</span>`,
      `<span class="small">${esc(recTs(c.lastSyncAt))}</span>`
    ]));
    const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
    const lookupCard = H.card('按订单号找回', `<div class="form-grid">
      <div class="field"><label>上游订单号（必填）</label><input class="input" id="recLookupSn" placeholder="用户在订单页看到的订单号 / 渠道订单号"></div>
      <div class="field"><label>下单日期（北京时间）</label><input class="input" id="recLookupDate" type="date" value="${today}"></div>
      <div class="field"><label>渠道</label><select class="select" id="recLookupChannel">${chOptions || '<option value="jutuike">聚推客（jutuike）</option>'}</select></div>
      <div class="field"><label>关联点击 token（选填）</label><input class="input" id="recLookupToken" placeholder="已知点击记录时可直接绑定"></div>
      <div class="field"><label>关联用户 ID（选填）</label><input class="input" id="recLookupUid" placeholder="无法自动匹配用户时填写"></div>
    </div><div class="mt8"><button class="btn primary" onclick="adminRecoveryLookup()">查询并找回</button></div>`,
      { plain: true, sub: '向渠道上游实时查询该订单号，查到后自动尝试归因建单；无法归因时会放入待归因队列并给出候选用户' });
    const resyncCard = H.card('按时间段补拉订单', `<div class="form-grid">
      <div class="field"><label>渠道</label><select class="select" id="recResyncChannel">${chOptions || '<option value="jutuike">聚推客（jutuike）</option>'}</select></div>
      <div class="field"><label>补拉范围</label><select class="select" id="recResyncHours"><option value="1">最近 1 小时</option><option value="6" selected>最近 6 小时</option><option value="24">最近 24 小时</option><option value="72">最近 3 天</option></select></div>
    </div><div class="mt8"><button class="btn" onclick="adminRecoveryResync()">开始补拉</button></div>`,
      { plain: true, sub: '手动重新拉取指定时间段的渠道订单并重新归因，不影响定时拉单游标；单次最多 3 天' });
    return H.head('订单找回 / 补单', '检查下单回传链路、找回未显示的订单：自动重试待归因、候选点击手动关联、按订单号找回、按时间段补拉', [
      `<button class="btn" onclick="adminRecoveryLoad()">刷新</button>`
    ]) + H.notice('订单回传链路：用户下单 → 渠道按 sid 回传订单（渠道后台通常 5–10 分钟可见）→ 系统每 10 分钟拉单并按点击归因码匹配用户 → 匹配成功自动建单入账；未匹配的订单进入下方「待归因」队列，系统会按 5 分钟起指数退避自动重试（最多 8 次）。仍未匹配时可点「候选关联」手动选择下单用户补单。', 'blue') +
      H.kpis([
        ['待归因', counts.pending || 0, '等待匹配下单用户'],
        ['已补单 / 已处理', counts.resolved || 0, '含自动与手动补单'],
        ['自动重试失败', counts.failed || 0, '超过 8 次需人工处理'],
        ['拉单渠道', chs.length, '状态 connected']
      ]) +
      H.card('待归因订单', `<div class="filters" style="margin-bottom:8px">
        <select class="select" onchange="ADMIN_F.recStatus=this.value;adminRecoveryLoad()">${stOpts}</select>
        <select class="select" onchange="ADMIN_F.recQueue=this.value;adminRecoveryLoad()">${qOpts}</select>
        <input class="input" style="max-width:240px" id="recKwInput" placeholder="搜索订单号 / 商品 / 归因码" value="${escAttr(F.recKw || '')}" onkeydown="if(event.key==='Enter'){ADMIN_F.recKw=this.value;adminRecoveryLoad();}">
        <button class="btn" onclick="ADMIN_F.recKw=document.getElementById('recKwInput').value;adminRecoveryLoad()">搜索</button>
      </div>${rows.length ? H.table(['上游订单', '渠道 / 队列', '金额', '上游状态', '状态 / 重试', '操作'], rows) : '<div class="small muted" style="padding:10px 0">当前没有符合条件的待归因订单。若用户反馈已下单但订单页不显示，请用下方「按订单号找回」或「按时间段补拉订单」。</div>'}`,
        { plain: true, sub: `共 ${rec.total || 0} 条（最多展示前 100 条）` }) +
      H.card('订单拉单状态', cursorRows.length ? H.table(['渠道', '订单游标', '最近同步'], cursorRows) : '<div class="small muted">未配置已接通渠道</div>', { plain: true, sub: '定时任务每 10 分钟按游标拉取一次订单；游标停滞或停机超窗口可能漏单，可用下方补拉' }) +
      lookupCard + resyncCard +
      H.note('说明：订单在渠道后台确认（通常支付后几分钟到十几分钟）后才会回传；若刚支付请稍等片刻再查。聚推客聚合渠道支持实时按单号查询；直连渠道会先按所选日期补拉再查询。');
  };
  window.adminRecoveryLoad = async function () {
    const F = window.ADMIN_F;
    try {
      await Live.refresh();
    } catch (e) { alert('刷新失败：' + ((e && e.message) || e)); }
  };
  window.adminRecoveryRetry = async function (id, opts) {
    const body = opts || {};
    try {
      toast('正在补单…');
      const res = await AdminAPI.orderRecoveryRetry(id, body);
      if (res && res.ok) {
        if (res.orderId) alert(`补单成功：本地订单 ${res.orderId}`);
        else alert(res.note || '已处理');
      } else {
        alert((res && (res.note || res.error)) || '补单未成功');
      }
      await Live.refresh();
    } catch (e) { alert('补单失败：' + ((e && e.message) || e)); }
  };
  window.adminRecoveryCandidates = async function (id) {
    try {
      toast('正在分析候选点击…');
      const res = await AdminAPI.orderRecoveryCandidates(id);
      const dl = res.deadLetter || {};
      const up = dl.upstream || {};
      const cands = res.candidates || [];
      const body = `<div class="small muted">上游订单：${esc(up.orderSn || '')} · ${esc(up.title || '')} · ¥${esc(up.payYuan || '0.00')} · 归因码 ${esc(up.sid || '—')}</div>
        <div class="mt8">${recCandidateList(cands, id)}</div>
        <div class="field mt8"><label>或按用户 ID 补录（生成手动关联点击后补单）</label><input class="input" id="recManualUid" placeholder="用户 ID（userId）"></div>`;
      openDrawer('候选点击关联 · 待归因订单', body, `<button class="btn ghost" onclick="closeDrawer()">关闭</button><button class="btn primary" onclick="adminRecoveryRetry('${escAttr(id)}', { userId: (document.getElementById('recManualUid').value || '').trim() })">按用户 ID 补单</button>`);
    } catch (e) { alert('获取候选点击失败：' + ((e && e.message) || e)); }
  };
  window.adminRecoveryLookup = async function () {
    const val = id => { const el = document.getElementById(id); return el ? String(el.value || '').trim() : ''; };
    const orderSn = val('recLookupSn');
    if (!orderSn) { alert('请输入上游订单号'); return; }
    const payload = {
      orderSn,
      date: val('recLookupDate'),
      channelKey: val('recLookupChannel') || 'jutuike',
      clickToken: val('recLookupToken') || undefined,
      userId: val('recLookupUid') || undefined
    };
    try {
      toast('正在向渠道查询订单…');
      const res = await AdminAPI.orderRecoveryLookup(payload);
      const lines = [];
      if (res.localOrder) lines.push(`<div class="notice blue">本地订单：${esc(res.localOrder.id)} · 状态 ${esc(res.localOrder.status || '—')}</div>`);
      if (res.upstream) lines.push(`<div class="small muted" style="margin-top:8px">上游订单</div><div>${esc(res.upstream.title || '')} · ¥${esc(res.upstream.payYuan || '0.00')} · 预估佣金 ¥${esc(res.upstream.commissionYuan || '0.00')} · ${esc(res.upstream.statusText || res.upstream.status || '')}</div>`);
      if (res.deadLetterId) lines.push(`<div class="small muted" style="margin-top:8px">已加入待归因队列：${esc(res.deadLetterId)}</div>`);
      if ((res.candidates || []).length) lines.push(`<div class="small muted" style="margin-top:8px">候选下单用户（点击下方按钮关联并补单）</div>${recCandidateList(res.candidates, res.deadLetterId || (res.deadLetter && res.deadLetter.id) || '')}`);
      lines.push(`<div class="notice blue" style="margin-top:10px">${esc(res.note || '')}${res.error ? '（' + esc(res.error) + '）' : ''}</div>`);
      openDrawer('按单号找回 · ' + orderSn, lines.join(''), `<button class="btn ghost" onclick="closeDrawer()">关闭</button>${res.deadLetterId ? `<button class="btn primary" onclick="adminRecoveryCandidates('${escAttr(res.deadLetterId)}')">查看候选关联</button>` : ''}`);
      if (res.created || res.deadLetterId) await Live.refresh();
    } catch (e) { alert('查询失败：' + ((e && e.message) || e)); }
  };
  window.adminRecoveryResync = async function () {
    const val = id => { const el = document.getElementById(id); return el ? String(el.value || '').trim() : ''; };
    const channelKey = val('recResyncChannel') || 'jutuike';
    const hours = Number(val('recResyncHours') || 6);
    if (!window.confirm(`确认按最近 ${hours} 小时重新拉取 ${channelKey} 渠道订单？`)) return;
    try {
      toast('正在补拉订单…');
      const res = await AdminAPI.orderRecoveryResync({ channelKey, hours });
      const o = (res && res.result) || {};
      alert(`补拉完成：拉取 ${o.fetched || 0} 条，匹配 ${o.matched || 0} 条，新建 ${o.created || 0} 条，待归因 ${o.unmatched || 0} 条`);
      await Live.refresh();
    } catch (e) { alert('补拉失败：' + ((e && e.message) || e)); }
  };

  window.adminOpenChannelConfig = function (key) {
    const c = (Live.data.channels || []).find(x => x.key === key);
    if (!c) return;
    const secretFields = c.secretFields || [];
    const fields = (c.configFields || []).map(f => {
      const val = c.config && c.config[f] !== undefined && c.config[f] !== null ? c.config[f] : '';
      const label = (c.fieldLabels && c.fieldLabels[f]) ? `${c.fieldLabels[f]}（${f}）` : f;
      if (f === 'guideOnly') return `<div class="field"><label>${esc(label)}</label><label class="small"><input type="checkbox" id="chcfg_${escAttr(f)}" ${val ? 'checked' : ''}> 仅导购，不返现 / 不归因</label></div>`;
      if (f === 'enabledScenes') {
        const arr = Array.isArray(val) ? val : (val ? String(val).split(',') : []);
        return `<div class="field"><label>${esc(label)}</label><input class="input" id="chcfg_${escAttr(f)}" value="${esc(arr.join(','))}" placeholder="ec,local,ticket"></div>`;
      }
      if (secretFields.includes(f)) {
        return `<div class="field"><label>${esc(label)}</label><input class="input" id="chcfg_${escAttr(f)}" value="" placeholder="${esc(val || '未配置')}（留空保持不变）"></div>`;
      }
      return `<div class="field"><label>${esc(label)}</label><input class="input" id="chcfg_${escAttr(f)}" value="${esc(val)}"></div>`;
    }).join('');
    openDrawer('渠道配置 · ' + c.name, `<div class="small muted" style="margin-bottom:8px">key: ${esc(c.key)} · 状态: ${esc(c.status)} · 归因窗口: ${esc(c.windowDays || '—')}天</div>${fields}`, `<button class="btn ghost" onclick="closeDrawer()">取消</button><button class="btn primary" onclick="adminSaveChannelConfig('${escAttr(key)}')">保存</button>`);
  };
  window.adminSaveChannelConfig = async function (key) {
    const c = (Live.data.channels || []).find(x => x.key === key);
    if (!c) return;
    const config = {};
    for (const f of c.configFields || []) {
      const el = document.getElementById('chcfg_' + f);
      if (!el) continue;
      if (f === 'guideOnly') config[f] = !!el.checked;
      else if (f === 'enabledScenes') config[f] = String(el.value || '').split(/[\s,，]+/).filter(Boolean);
      else if ((c.secretFields || []).includes(f)) { if (el.value) config[f] = el.value; }
      else if (el.value !== '') config[f] = el.value;
    }
    try {
      const confirmPassword = await Live.requirePassword('保存渠道配置：请输入当前登录密码确认');
      await AdminAPI.saveChannel(key, { config, confirmPassword });
      toast('渠道配置已保存：' + key);
      closeDrawer();
      await Live.refresh();
    } catch (e) { alert('保存失败：' + ((e && e.message) || e)); }
  };
  window.adminTestChannel = async function (key) {
    try {
      toast('正在测通 ' + key + '…');
      const res = await AdminAPI.testChannel(key);
      const ok = res && res.ok !== false && !(res.channel && res.channel.lastTestOk === false);
      toast((ok ? '测通完成：' : '测通失败：') + ((res && (res.summary || res.message || res.error)) || (ok ? '通过' : '请查看渠道记录')));
      await Live.refresh();
    } catch (e) { alert('测通失败：' + ((e && e.message) || e)); }
  };
  window.adminTriggerSync = async function (key) {
    try {
      toast('正在同步 ' + key + '…');
      const run = await AdminAPI.triggerSync(key);
      const tone = run && run.status === 'error' ? '失败' : (run && run.status === 'skipped' ? '已跳过' : '成功');
      toast('同步' + tone + '：' + String((run && run.note) || '').slice(0, 120));
      await Live.refresh();
    } catch (e) { alert('同步失败：' + ((e && e.message) || e)); }
  };
  window.adminOpenCampaign = function (id) {
    const c = id ? (Live.data.campaigns || []).find(x => x.id === id) : null;
    const channels = Live.data.channels || [];
    const chOpts = channels.map(ch => `<option value="${escAttr(ch.key)}" ${c && c.channelKey === ch.key ? 'selected' : ''}>${esc(ch.name)}（${esc(ch.key)}）</option>`).join('');
    const typeOpts = [['bonus', '满单额外奖励'], ['commission_boost', '佣金加码'], ['subsidy', '平台补贴'], ['coupon', '优惠券政策'], ['policy', '规则/政策'], ['other', '其他']].map(([v, l]) => `<option value="${v}" ${c && c.type === v ? 'selected' : ''}>${l}</option>`).join('');
    const statusOpts = [['active', '进行中'], ['upcoming', '未开始'], ['paused', '已暂停'], ['draft', '草稿'], ['ended', '已结束']].map(([v, l]) => `<option value="${v}" ${c && c.status === v ? 'selected' : ''}>${l}</option>`).join('');
    const html = `<div class="form-grid">
      ${H.field('渠道平台', `<select class="select" id="cp_channel">${chOpts}</select>`, '选择该 CPS 活动所属平台', true)}
      ${H.field('活动名称', `<input class="input" id="cp_title" value="${esc(c ? c.title : '')}" placeholder="例如：美团外卖满 100 单每单额外奖励 0.5 元">`, '展示在渠道管理活动列表中', true)}
      ${H.field('活动类型', `<select class="select" id="cp_type">${typeOpts}</select>`)}
      ${H.field('状态', `<select class="select" id="cp_status">${statusOpts}</select>`)}
      ${H.field('活动规则说明', `<textarea class="input" id="cp_rule" rows="3" placeholder="描述活动门槛、奖励、结算口径与限制条件">${esc(c ? c.ruleText : '')}</textarea>`, '以官方活动页/合同为准，可附官方链接', true)}
      ${H.field('满单门槛（单）', `<input class="input" id="cp_threshold" type="number" min="0" step="1" value="${c && c.thresholdOrders !== null && c.thresholdOrders !== undefined ? c.thresholdOrders : ''}" placeholder="如 100">`, '无门槛可留空')}
      ${H.field('每单额外奖励（元）', `<input class="input" id="cp_bonus" type="number" min="0" step="0.01" value="${c && c.bonusPerOrderCents ? (c.bonusPerOrderCents / 100) : ''}" placeholder="如 0.5">`, '例如 0.5 表示每单额外 +¥0.50')}
      ${H.field('奖励封顶（元）', `<input class="input" id="cp_cap" type="number" min="0" step="0.01" value="${c && c.bonusCapCents ? (c.bonusCapCents / 100) : ''}" placeholder="可选">`, '可选，活动总奖励/单用户封顶')}
      ${H.field('开始时间', `<input class="input" id="cp_start" type="datetime-local" value="${esc(toLocalInput(c && c.startAt))}">`, '留空表示长期有效')}
      ${H.field('结束时间', `<input class="input" id="cp_end" type="datetime-local" value="${esc(toLocalInput(c && c.endAt))}">`, '到期后巡检自动下架')}
      ${H.field('官方活动页 / 文档', `<input class="input" id="cp_doc" value="${esc(c ? (c.docUrl || '') : '')}" placeholder="https://...">`, '核实口径来源', true)}
      ${H.field('备注', `<input class="input" id="cp_note" value="${esc(c ? (c.note || '') : '')}" placeholder="结算周期、是否可叠加等">`, '', true)}
    </div>`;
    openDrawer(c ? '编辑渠道活动' : '新增渠道活动', html, `<button class="btn ghost" onclick="closeDrawer()">取消</button><button class="btn primary" onclick="adminSaveCampaign('${escAttr(id || '')}')">保存</button>`);
  };
  window.adminSaveCampaign = async function (id) {
    const val = k => { const el = document.getElementById(k); return el ? el.value : ''; };
    const numOrNull = (k, scale) => {
      const raw = val(k);
      if (raw === '' || raw === null || raw === undefined) return null;
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0) return NaN;
      return Math.round(n * (scale || 1));
    };
    const threshold = numOrNull('cp_threshold', 1);
    const bonus = numOrNull('cp_bonus', 100);
    const cap = numOrNull('cp_cap', 100);
    if ([threshold, bonus, cap].some(n => Number.isNaN(n))) { alert('门槛单数与奖励金额需为非负数字'); return; }
    const startRaw = val('cp_start');
    const endRaw = val('cp_end');
    const payload = {
      channelKey: val('cp_channel'),
      title: val('cp_title').trim(),
      type: val('cp_type'),
      status: val('cp_status'),
      ruleText: val('cp_rule').trim(),
      thresholdOrders: threshold,
      bonusPerOrderCents: bonus,
      bonusCapCents: cap,
      startAt: startRaw ? Date.parse(startRaw) : null,
      endAt: endRaw ? Date.parse(endRaw) : null,
      docUrl: val('cp_doc').trim(),
      note: val('cp_note').trim()
    };
    if (!payload.title) { alert('请填写活动名称'); return; }
    if (!payload.ruleText) { alert('请填写活动规则说明'); return; }
    if (payload.startAt && payload.endAt && payload.endAt <= payload.startAt) { alert('结束时间必须晚于开始时间'); return; }
    try {
      if (id) await AdminAPI.updateCampaign(id, payload);
      else await AdminAPI.createCampaign(payload);
      toast(id ? '活动已更新' : '活动已新增');
      closeDrawer();
      await Live.refresh();
    } catch (e) { alert('保存失败：' + ((e && e.message) || e)); }
  };
  window.adminVerifyCampaign = async function (id) {
    try {
      await AdminAPI.verifyCampaign(id);
      toast('已标记为已核实');
      await Live.refresh();
    } catch (e) { alert('核实失败：' + ((e && e.message) || e)); }
  };
  window.adminDeleteCampaign = async function (id) {
    if (!window.confirm('确认删除该渠道活动？删除后不可恢复')) return;
    try {
      await AdminAPI.deleteCampaign(id);
      toast('活动已删除');
      await Live.refresh();
    } catch (e) { alert('删除失败：' + ((e && e.message) || e)); }
  };
  window.adminSaveWatchConfig = async function () {
    const val = k => { const el = document.getElementById(k); return el ? el.value : ''; };
    const chk = k => { const el = document.getElementById(k); return !!(el && el.checked); };
    const payload = {
      enabled: chk('wc_enabled'),
      checkIntervalMinutes: Number(val('wc_interval')) || 10,
      syncStaleMinutes: Number(val('wc_sync_stale')) || 60,
      testStaleHours: Number(val('wc_test_stale_h')) || 24,
      campaignVerifyHours: Number(val('wc_camp_hours')) || 24,
      repairSlaMinutes: Number(val('wc_sla')) || 30,
      probeResponse: chk('wc_probe'),
      autoFixEnabled: chk('wc_autofix')
    };
    try {
      await AdminAPI.saveWatchConfig(payload);
      toast('巡检配置已保存');
      await Live.refresh();
    } catch (e) { alert('保存失败：' + ((e && e.message) || e)); }
  };
  window.adminRunWatch = async function () {
    try {
      toast('正在巡检各渠道…');
      const res = await AdminAPI.runWatch();
      toast(`巡检完成：渠道 ${res.channelsChecked || 0} 个，变动 ${(res.changes || []).length} 条，自动修复 ${(res.autoFixed || []).length} 条，未闭环风险 ${res.openIssues || 0} 条`);
      await Live.refresh();
    } catch (e) { alert('巡检失败：' + ((e && e.message) || e)); }
  };
  window.adminResolveChange = async function (id) {
    try {
      await AdminAPI.resolveChange(id);
      toast('已标记处理并关闭告警');
      await Live.refresh();
    } catch (e) { alert('操作失败：' + ((e && e.message) || e)); }
  };

  /* ===== 分渠道商品库 ===== */
  const SCENE_LABEL = { waimai: '外卖', local: '团购到店', hotel: '酒店民宿', ticket: '景点门票', travel: '机票火车票', instant: '闪购即时零售', movie: '电影票', ec: '电商隐藏券', ride: '打车加油', express: '快递券', software: '会员卡券', compare: '查券比价' };
  const LINK_CAP_LABEL = { mini_program: '小程序指定商品', meituan_dynamic: '美团动态转链', h5: 'H5 直达', deeplink: 'Deeplink', jutuike_activity: '活动页', copy_code: '复制淘口令', generic: '通用券' };
  function linkCapBadge(p) {
    const cap = p.linkCapability || 'generic';
    const tone = (cap === 'mini_program' || cap === 'meituan_dynamic') ? 'ok' : (cap === 'generic' ? 'off' : 'warn');
    return H.badge(LINK_CAP_LABEL[cap] || cap, tone);
  }
  function goodsTable(list) {
    return H.table(['商品', '场景', '直达能力', '售价', '原价 / 券', '净佣金 C', '状态', '操作'], list.map(p => H.tr([
      `<span class="strong">${esc(p.title)}</span><div class="small muted">${esc(p.id)}${p.synthetic ? ' · 聚推客活动' : ''}</div>`,
      `<span class="small">${esc(SCENE_LABEL[p.scene] || p.scene || '—')}<br><span class="muted">${esc(p.scene || '')}</span></span>`,
      linkCapBadge(p),
      yuan(p.price),
      `<span class="small">${yuan(p.origPrice)} / 券 ${yuan(p.coupon)}</span>`,
      `<span class="strong">${yuan(p.netC)}</span>`,
      badgeOf(p.status),
      `<button class="btn sm" onclick="adminToggleProduct('${escAttr(p.id)}')">${p.status === 'active' ? '下架' : '上架'}</button> <button class="btn sm" onclick="adminEditMirror('${escAttr(p.id)}')">镜像直达</button> <button class="btn sm" onclick="adminEditProduct('${escAttr(p.id)}')">改价 / 佣金</button>`
    ])));
  }
  RENDER['pr-goods'] = () => {
    if (!Live.isReady('pr-goods')) return loadingHtml('商品库');
    const all = Live.data.products || [];
    const F = window.ADMIN_F;
    const stats = Live.data.productStats || {};
    const countByCh = stats.byChannel || {};
    const byStatus = stats.byStatus || {};
    const channelKeys = Object.keys(countByCh).sort((a, b) => countByCh[b] - countByCh[a]);
    const totalAll = stats.total != null ? Number(stats.total) : Number(Live.data.productsTotal || all.length);
    const scenes = Object.keys(stats.byScene || {}).sort();
    const pageSize = 100;
    const page = Math.max(1, Number(F.goodsPage) || 1);
    const totalFiltered = Number(Live.data.productsTotal || 0);
    const approxPrefix = Live.data.productsTotalApprox ? '约 ' : '';
    const pages = Math.max(1, Math.ceil(totalFiltered / pageSize));
    const list = all;
    const grouped = {};
    list.forEach(p => { const k = p.channelKey || 'unknown'; (grouped[k] = grouped[k] || []).push(p); });
    const groupKeys = Object.keys(grouped).sort((a, b) => grouped[b].length - grouped[a].length);
    const groupsHtml = groupKeys.map(k => {
      const arr = grouped[k];
      const sub = `本页 ${arr.length} 个 · 本页启用 ${arr.filter(p => p.status === 'active').length} · 全渠道共 ${countByCh[k] || 0} 个 · 平均净佣金 ${arr.length ? yuan(arr.reduce((s, p) => s + (Number(p.netC) || 0), 0) / arr.length) : '¥0.00'}`;
      return `<div style="margin-top:12px">${H.card(channelName(k) + ' 商品', goodsTable(arr), { plain: true, sub })}</div>`;
    }).join('');
    const pager = `<div style="display:flex;align-items:center;gap:10px;margin-top:10px;flex-wrap:wrap">
      <button class="btn sm" ${page <= 1 ? 'disabled' : ''} onclick="adminGoodsPage(${page - 1})">上一页</button>
      <span class="small muted">第 ${page} / ${pages} 页 · 当前筛选共 ${approxPrefix}${totalFiltered} 个商品 · 每页 ${pageSize} 条</span>
      <button class="btn sm" ${page >= pages ? 'disabled' : ''} onclick="adminGoodsPage(${page + 1})">下一页</button>
    </div>`;
    return H.head('商品管理', '按渠道分类管理商品 · 服务端分页（全库统计 + 按渠道 / 场景 / 关键词筛选）', [
      `<button class="btn" onclick="AdminLive.refresh()">刷新</button>`
    ]) +
      H.notice('真实接口：GET/POST/PUT /api/admin/products。商品总数 / 分渠道数量来自数据库全量统计，列表按页加载；「镜像直达」可绑定目标小程序 AppID + 页面路径或美团 productViewSign。', 'blue') +
      H.kpis([
        ['商品总数', totalAll, `覆盖 ${channelKeys.length} 个渠道（全库统计）`],
        ['启用中', Number(byStatus.active || 0), 'status=active'],
        ['已下架', Number(byStatus.offline || 0), 'status=offline'],
        ['当前筛选结果', `${approxPrefix}${totalFiltered}`, `${groupKeys.length} 个渠道 · 本页 ${list.length} 条`]
      ]) +
      H.card('筛选', `
        <div class="small muted" style="margin-bottom:2px">按渠道</div>
        ${filterChips([['all', `全部渠道 (${totalAll})`]].concat(channelKeys.map(k => [k, `${channelName(k)} (${countByCh[k]})`])), F.goodsChannel, 'adminGoodsChannel')}
        <div class="small muted" style="margin-bottom:2px">按场景</div>
        ${filterChips([['all', '全部场景']].concat(scenes.map(s => [s, `${SCENE_LABEL[s] || s} (${(stats.byScene || {})[s]})`])), F.goodsScene, 'adminGoodsScene')}
        <div style="display:flex;gap:8px;margin-top:8px">
          <input class="input" id="goodsKw" style="flex:1" placeholder="搜索商品名称 / ID" value="${escAttr(F.goodsKw)}" onkeydown="if(event.key==='Enter')adminGoodsKwSearch()">
          <button class="btn" onclick="adminGoodsKwSearch()">搜索</button>
          <button class="btn ghost" onclick="adminGoodsReset()">重置</button>
        </div>
      `, { plain: true }) +
      pager +
      (groupsHtml || H.card('商品列表', `<div class="small muted">当前筛选条件下暂无商品</div>`, { plain: true })) +
      pager +
      H.note('聚推客活动生成的活动商品用于订单归因；未接真实转链接口的渠道商品在用户端仅展示为通用优惠券。');
  };
  window.adminGoodsLoad = function (page) { return Live.loadGoods(page).then(() => { if (typeof renderPage === 'function') renderPage(); }); };
  window.adminGoodsChannel = function (v) { window.ADMIN_F.goodsChannel = v; window.ADMIN_F.goodsPage = 1; window.adminGoodsLoad(1); };
  window.adminGoodsScene = function (v) { window.ADMIN_F.goodsScene = v; window.ADMIN_F.goodsPage = 1; window.adminGoodsLoad(1); };
  window.adminGoodsKwSearch = function () { const el = document.getElementById('goodsKw'); window.ADMIN_F.goodsKw = el ? el.value.trim() : ''; window.ADMIN_F.goodsPage = 1; window.adminGoodsLoad(1); };
  window.adminGoodsReset = function () { Object.assign(window.ADMIN_F, { goodsChannel: 'all', goodsScene: 'all', goodsKw: '', goodsPage: 1 }); window.adminGoodsLoad(1); };
  window.adminGoodsPage = function (p) { window.adminGoodsLoad(p); };
  window.adminToggleProduct = async function (id) {
    const p = (Live.data.products || []).find(x => x.id === id);
    if (!p) return;
    const next = p.status === 'active' ? 'offline' : 'active';
    try {
      const confirmPassword = await Live.requirePassword(`商品${next === 'active' ? '上架' : '下架'}：请输入当前登录密码确认`);
      await AdminAPI.updateProduct(id, { status: next, confirmPassword });
      toast(`商品已${next === 'active' ? '上架' : '下架'}：${p.title}`);
      await Live.loadGoods(window.ADMIN_F.goodsPage || 1);
      if (typeof renderPage === 'function') renderPage();
    } catch (e) { alert('操作失败：' + ((e && e.message) || e)); }
  };
  window.adminEditProduct = async function (id) {
    const p = (Live.data.products || []).find(x => x.id === id);
    if (!p) return;
    const price = window.prompt('新售价（元）', p.price);
    if (price === null) return;
    const netC = window.prompt('新净佣金 C（元）', p.netC);
    if (netC === null) return;
    const patch = {};
    if (Number(price) !== Number(p.price)) patch.price = Number(price);
    if (Number(netC) !== Number(p.netC)) patch.netC = Number(netC);
    if (!Object.keys(patch).length) { toast('价格与佣金未变化'); return; }
    try {
      patch.confirmPassword = await Live.requirePassword('修改商品价格/佣金：请输入当前登录密码确认');
      await AdminAPI.updateProduct(id, patch);
      toast('商品价格 / 佣金已更新：' + p.title);
      await Live.loadGoods(window.ADMIN_F.goodsPage || 1);
      if (typeof renderPage === 'function') renderPage();
    } catch (e) { alert('保存失败：' + ((e && e.message) || e)); }
  };
  window.adminEditMirror = function (id) {
    const p = (Live.data.products || []).find(x => x.id === id);
    if (!p) return;
    const fields = [
      ['mirrorAppId', '目标小程序 AppID', p.mirrorAppId || '', 'wx 开头 18 位，例如 wx1234567890abcdef'],
      ['mirrorPath', '小程序页面路径（已选商品 / 套餐）', p.mirrorPath || '', 'pages/xxx/index?sku=...（无需前导 /）'],
      ['mirrorH5Url', 'H5 备用直达链接', p.mirrorH5Url || '', 'https://... 无法小程序直达时兜底'],
      ['mirrorDeeplink', 'Deeplink（可选）', p.mirrorDeeplink || '', 'imeituan://... 等完整 scheme'],
      ['productViewSign', '美团 productViewSign', p.productViewSign || '', '美团联盟指定商品标识，配合渠道 appKey/secret/sid 动态转链'],
      ['copyCode', '淘宝 / 天猫淘口令（可选）', p.copyCode || '', '真实淘口令，例如 ￥xxxx￥；淘宝商品不跳转，只复制淘口令/商品名去淘宝下单'],
      ['mirrorPlatform', '美团 platform', p.mirrorPlatform == null ? '' : p.mirrorPlatform, '1 到家 / 2 到店'],
      ['mirrorBizLine', '美团 bizLine', p.mirrorBizLine == null ? '' : p.mirrorBizLine, '1 到餐 / 2 到综 / 3 酒店 / 4 门票 / 5 医药'],
      ['mirrorLinkType', '美团 linkType', p.mirrorLinkType == null ? '' : p.mirrorLinkType, '默认 4（微信小程序路径）']
    ];
    const html = fields.map(([k, label, val, ph]) => `<div class="field"><label>${esc(label)}</label><input class="input" id="mirror_${k}" value="${escAttr(String(val == null ? '' : val))}" placeholder="${escAttr(ph)}"></div>`).join('') +
      `<div class="notice blue" style="margin-top:8px">当前直达能力：${esc(LINK_CAP_LABEL[p.linkCapability] || p.linkCapability || 'generic')}。填好 AppID + 路径后，用户点击下单会直接跳转到目标小程序中已选好的商品 / 套餐；未绑定则明确降级为平台通用优惠券。</div>`;
    openDrawer('商品镜像直达 · ' + p.title, html, `<button class="btn ghost" onclick="closeDrawer()">取消</button><button class="btn primary" onclick="adminSaveMirror('${escAttr(id)}')">保存直达配置</button>`);
  };
  window.adminSaveMirror = async function (id) {
    const p = (Live.data.products || []).find(x => x.id === id);
    if (!p) return;
    const keys = ['mirrorAppId', 'mirrorPath', 'mirrorH5Url', 'mirrorDeeplink', 'productViewSign', 'copyCode', 'mirrorPlatform', 'mirrorBizLine', 'mirrorLinkType'];
    const patch = {};
    for (const k of keys) {
      const el = document.getElementById('mirror_' + k);
      if (!el) continue;
      const v = String(el.value || '').trim();
      const cur = p[k] == null ? '' : String(p[k]);
      if (v === cur) continue;
      patch[k] = (k === 'mirrorPlatform' || k === 'mirrorBizLine' || k === 'mirrorLinkType') ? (v === '' ? '' : Number(v)) : v;
    }
    if (!Object.keys(patch).length) { toast('直达配置未变化'); return; }
    try {
      patch.confirmPassword = await Live.requirePassword('保存商品直达配置：请输入当前登录密码确认');
      await AdminAPI.updateProduct(id, patch);
      toast('镜像直达配置已保存：' + p.title);
      closeDrawer();
      await Live.loadGoods(window.ADMIN_F.goodsPage || 1);
      if (typeof renderPage === 'function') renderPage();
    } catch (e) { alert('保存失败：' + ((e && e.message) || e)); }
  };

  /* ===== 数据分析总览 ===== */
  RENDER['rp-overview'] = () => {
    if (!Live.isReady('rp-overview')) return loadingHtml('数据分析');
    const ov = Live.data.reportOverview || { days: 7, series: [] };
    const series = ov.series || [];
    const channels = Live.data.reportChannels || [];
    const promoters = Live.data.reportPromoters || [];
    const sumOrders = series.reduce((s, x) => s + (Number(x.orders) || 0), 0);
    const sumGmv = series.reduce((s, x) => s + (Number(x.gmvYuan) || 0), 0);
    const sumNetC = series.reduce((s, x) => s + (Number(x.netCYuan) || 0), 0);
    const sumCredited = series.reduce((s, x) => s + (Number(x.creditedOrders) || 0), 0);
    const maxOrders = Math.max(1, ...series.map(x => Number(x.orders) || 0));
    const totalChain = channels.reduce((s, c) => s + (Number(c.chainCents) || 0), 0) / 100;
    const totalRetention = channels.reduce((s, c) => s + (Number(c.platformRetentionCents) || 0), 0) / 100;
    const promoterBeans = promoters.reduce((s, p) => s + (Number(p.buyerBeans) || 0) + (Number(p.shareBeans) || 0) + (Number(p.leaderBeans) || 0), 0);
    return H.head('数据分析', `近 ${ov.days || 7} 天经营趋势 · 分渠道数据 · 推客收益排行（真实接口）`, [
      `<button class="btn" onclick="AdminLive.refresh()">刷新</button>`
    ]) +
      H.notice('数据来源：GET /api/admin/reports/overview、/reports/channels、/reports/promoters；金额均为平台口径，净佣金 C 为分润基数。', 'blue') +
      H.kpis([
        [`近 ${ov.days || 7} 天订单`, sumOrders, `已结算订单 ${sumCredited}`],
        ['有效 GMV', yuan(sumGmv), '已剔除退款 / 冲正'],
        ['净佣金 C', yuan(sumNetC), '渠道推广费基数'],
        ['分润链 / 平台留存', `${yuan(totalChain)} / ${yuan(totalRetention)}`, `推客累计金豆 ${promoterBeans}`]
      ]) +
      H.card('每日经营趋势', H.table(['日期', '订单数', '有效 GMV', '净佣金 C', '已结算单'], series.map(x => H.tr([
        `<span class="strong">${esc(x.date)}</span>`,
        `<div style="display:flex;align-items:center;gap:8px"><span class="strong">${x.orders || 0}</span><span style="height:7px;border-radius:4px;background:#3B7BFF;display:inline-block;width:${Math.max(4, Math.round((Number(x.orders) || 0) / maxOrders * 90))}px"></span></div>`,
        yuan(x.gmvYuan),
        yuan(x.netCYuan),
        String(x.creditedOrders || 0)
      ]))), { plain: true, sub: `近 ${ov.days || 7} 天` }) +
      H.card('渠道数据对比', H.table(['渠道', '订单 / 有效', 'GMV', '净佣金 C', '分润链', '平台留存', '退款'], channels.map(c => H.tr([
        `<span class="strong">${esc(c.name || channelName(c.key))}</span><div class="small muted">${esc(c.key)}</div>`,
        `${c.orders || 0} / ${c.validOrders || 0}`,
        yuan(c.gmvYuan || (c.gmvCents || 0) / 100),
        `<span class="strong">${yuan(c.netCYuan || (c.netCCents || 0) / 100)}</span>`,
        yuan(c.chainYuan || (c.chainCents || 0) / 100),
        yuan(c.platformRetentionYuan || (c.platformRetentionCents || 0) / 100),
        String(c.refunded || 0)
      ]))), { plain: true, sub: channels.length ? `共 ${channels.length} 个有订单渠道` : '暂无已结算渠道数据' }) +
      H.card('推客收益排行', H.table(['推客', '等级 / 身份', '自购单 / 分享单', '自购金豆', '分享金豆', '团长奖励', '合计金豆'], promoters.slice(0, 20).map(p => {
        const total = (Number(p.buyerBeans) || 0) + (Number(p.shareBeans) || 0) + (Number(p.leaderBeans) || 0);
        return H.tr([
          `<span class="strong">${esc(p.nickname || p.userId)}</span><div class="small muted">${esc(p.userId)}</div>`,
          `Lv${p.level || 1}${p.isLeader ? ' · 团长(' + esc(p.leaderStatus || '') + ')' : ''}`,
          `${p.selfOrders || 0} / ${p.shareOrders || 0}`,
          String(p.buyerBeans || 0), String(p.shareBeans || 0), String(p.leaderBeans || 0),
          `<span class="strong">${total}</span>`
        ]);
      })), { plain: true, sub: promoters.length ? `共 ${promoters.length} 位有收益推客` : '暂无推客收益数据' }) +
      H.note('渠道 / 商品维度的订单明细可在「订单管理」按渠道筛选查看；推客明细与团长 / 邀请关系见「推客管理」。');
  };

  /* ===== 实时佣金看板（直连平台 + 聚推客，实时聚合，不走缓存） ===== */
  const RT = window.adminRealtime = window.adminRealtime || { days: 7, data: null, loading: false, error: '', timer: null, lastFetch: 0 };
  RT.load = function () {
    if (RT.loading) return;
    RT.loading = true;
    AdminAPI.reportsRealtimeCommission(RT.days).then(d => {
      RT.data = d; RT.error = ''; RT.loading = false; RT.lastFetch = Date.now();
      if (typeof activePage !== 'undefined' && activePage === 'rp-realtime') renderPage();
    }).catch(e => {
      RT.error = (e && e.message) || '加载失败'; RT.loading = false;
      if (typeof activePage !== 'undefined' && activePage === 'rp-realtime') renderPage();
    });
  };
  RT.setDays = function (d) { if (RT.days === d) return; RT.days = d; RT.data = null; RT.load(); };
  window.adminRealtimeRefresh = function () { RT.load(); toast && toast('正在刷新实时佣金'); };
  RENDER['rp-realtime'] = () => {
    if (!RT.timer) {
      RT.timer = setInterval(() => {
        if (typeof activePage !== 'undefined' && activePage === 'rp-realtime' && !document.hidden && !RT.loading) RT.load();
      }, 10000);
    }
    if (!RT.data) {
      if (!RT.loading) setTimeout(() => RT.load(), 0);
      return loadingHtml('实时佣金看板');
    }
    const d = RT.data;
    const t = d.totals || {};
    const rows = d.rows || [];
    const periodBtns = [[1, '今日'], [7, '近 7 天'], [30, '近 30 天'], [0, '全部']].map(([v, label]) =>
      `<button class="btn ${Number(RT.days) === v ? 'primary' : ''}" onclick="window.adminRealtime.setDays(${v})">${label}</button>`).join('');
    const pct = bps => (Number(bps) || 0) / 100 + '%';
    const platLabel = r => (r.source === 'jutuike' && (!r.platform || ['合作平台', '未知', '未标注平台'].includes(r.platform))) ? '聚推客聚合' : r.platform;
    return H.head('实时佣金看板', `直连平台 + 聚推客按订单实时聚合 · 更新于 ${dt(d.generatedAt)} · 每 10 秒自动刷新`, [
      `<span class="small muted">${RT.loading ? '刷新中…' : ''}</span>`,
      `<button class="btn" onclick="window.adminRealtimeRefresh()">立即刷新</button>`
    ]) +
      H.notice('口径：毛佣金 → 扣除渠道费得到净佣金 C（我方佣金收入）→ 再扣除返利成本（用户自购返现 + 分享佣金 + 团长奖励，即分润链）→ 剩余为平台留存。已确认订单按分润快照金额；在途订单（已付款未确认）按订单归属配置实时试算返利成本并在返利成本列标注“含预估”。数据直接读订单库，不走 30 秒缓存。', 'blue') +
      `<div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px">${periodBtns}</div>` +
      (RT.error ? `<div class="notice red" style="margin-bottom:12px">实时数据加载失败：${esc(RT.error)}</div>` : '') +
      H.kpis([
        ['毛利合计', yuan(t.cGrossYuan || 0), `有效订单 ${t.validOrders || 0} 笔 · GMV ${yuan(t.gmvYuan || 0)}`],
        ['渠道费成本', yuan(t.feeYuan || 0), '上游扣点 / 渠道服务费'],
        ['返利成本', yuan(t.rebateYuan || 0), t.estimatedRebateCents ? `含在途预估 ${yuan(t.estimatedRebateCents / 100)}` : '已确认分润快照'],
        ['扣除成本后留存', yuan(t.remainYuan || 0), `净佣金 C ${yuan(t.netCYuan || 0)} · 留存率 ${pct(t.remainRateBps)}`]
      ]) +
      H.card('各平台实时佣金与留存', rows.length ? H.table(['来源 / 平台', '订单', 'GMV', '毛佣金', '渠道费', '净佣金 C', '返利成本', '扣成本后留存', '留存率'], [
        H.tr([
          '<span class="strong">合计</span>',
          `有效 ${t.validOrders || 0}${t.pendingOrders ? ` / 在途 ${t.pendingOrders}` : ''}${t.refundedOrders ? ` / 退款 ${t.refundedOrders}` : ''}`,
          `<span class="strong">${yuan(t.gmvYuan || 0)}</span>`,
          yuan(t.cGrossYuan || 0),
          yuan(t.feeYuan || 0),
          `<span class="strong">${yuan(t.netCYuan || 0)}</span>`,
          yuan(t.rebateYuan || 0),
          `<span class="strong" style="color:#e6492d">${yuan(t.remainYuan || 0)}</span>`,
          pct(t.remainRateBps)
        ]),
        ...rows.map(r => H.tr([
          `<span class="chip ${r.source === 'jutuike' ? 'warn' : ''}">${esc(r.sourceLabel)}</span> <span class="strong">${esc(platLabel(r))}</span><div class="small muted">${esc(r.channelName || r.channelKey)} · ${esc(r.channelKey)}</div>`,
          `有效 ${r.validOrders || 0}${r.pendingOrders ? `<div class="small muted">在途 ${r.pendingOrders}</div>` : ''}${r.refundedOrders ? `<div class="small muted">退款 ${r.refundedOrders}</div>` : ''}`,
          yuan(r.gmvYuan || 0),
          yuan(r.cGrossYuan || 0),
          yuan(r.feeYuan || 0),
          `<span class="strong">${yuan(r.netCYuan || 0)}</span>`,
          `${yuan(r.rebateYuan || 0)}${r.estimatedRebateCents ? `<div class="small muted">含预估 ${yuan(r.estimatedRebateCents / 100)}</div>` : ''}`,
          `<span class="strong" style="color:${r.remainCents < 0 ? '#c0392b' : '#e6492d'}">${yuan(r.remainYuan || 0)}</span>`,
          pct(r.remainRateBps)
        ]))
      ], { plain: true }) : '<div class="notice blue">所选时间范围内暂无订单。接入真实佣金回传后（直连渠道订单或聚推客订单），这里会按平台实时显示毛佣金、渠道费、返利成本与扣除成本后的留存。</div>', {
        plain: true,
        sub: `聚合 ${rows.length} 个「来源 + 平台」分组 · 金额单位：元`
      }) +
      H.note('直连平台 = 各渠道自身联盟 API 回传的订单；聚推客 = channelKey 为 jutuike 的聚推客聚合订单。若某平台订单的渠道/平台未标注，会归入“未标注平台”，可在「订单管理」中核对来源。');
  };

  /* ===== 用户管理 ===== */
  const RISK_LABEL = { normal: '正常', frozen: '已冻结', banned: '已封禁' };
  RENDER['us-list'] = () => {
    if (!Live.isReady('us-list')) return loadingHtml('用户管理');
    const all = Live.data.users || [];
    const F = window.ADMIN_F;
    const kw = String(F.userKw || '').trim().toLowerCase();
    const items = all.filter(u => {
      if (F.userRisk !== 'all' && (u.riskStatus || 'normal') !== F.userRisk) return false;
      if (F.userOpened === 'yes' && !u.opened) return false;
      if (F.userOpened === 'no' && u.opened) return false;
      if (kw && !((u.id || '') + (u.nickname || '') + (u.phoneMask || '') + (u.realNameMask || '') + (u.city || '')).toLowerCase().includes(kw)) return false;
      return true;
    });
    return H.head('用户管理', `注册用户数据 · 共 ${Live.data.usersTotal} 人 · 支持账号详情与风控处置`, [
      `<button class="btn" onclick="AdminLive.refresh()">刷新</button>`
    ]) +
      H.notice('真实接口：GET /api/admin/users、GET /api/admin/users/:id、POST /api/admin/users/:id/risk。仅展示脱敏手机号与实名信息；冻结 / 封禁会记录风控事件并通知用户。', 'blue') +
      H.kpis([
        ['用户总数', Live.data.usersTotal || all.length, '最近 100 人明细'],
        ['已开通推客', all.filter(u => u.opened).length, '本地列表统计'],
        ['已实名', all.filter(u => u.realNameVerified).length, '可提现 / 可开推客'],
        ['风控受限', all.filter(u => ['frozen', 'banned'].includes(u.riskStatus)).length, '冻结 / 封禁']
      ]) +
      H.card('筛选', `
        ${filterChips([['all', '全部风险状态'], ['normal', '正常'], ['frozen', '已冻结'], ['banned', '已封禁']], F.userRisk, 'adminUserRiskFilter')}
        ${filterChips([['', '全部用户'], ['yes', '已开通推客'], ['no', '未开通推客']], F.userOpened, 'adminUserOpenedFilter')}
        <div style="display:flex;gap:8px;margin-top:8px">
          <input class="input" id="userKw" style="flex:1" placeholder="搜索昵称 / 用户ID / 手机 / 实名" value="${escAttr(F.userKw)}" onkeydown="if(event.key==='Enter')adminUserSearch()">
          <button class="btn" onclick="adminUserSearch()">搜索</button>
          <button class="btn ghost" onclick="adminUserReset()">重置</button>
        </div>
      `, { plain: true }) +
      H.card('用户列表', H.table(['用户', '手机 / 实名', '等级与身份', '团队 / 城市', '风险状态', '注册时间', '操作'], items.map(u => H.tr([
        `<span class="strong">${esc(u.nickname || '未设置昵称')}</span><div class="small muted">${esc(u.id)}</div>`,
        `${esc(u.phoneMask || '未绑定')}<div class="small muted">${u.realNameVerified ? '已实名 · ' + esc(u.realNameMask || '') : '未实名'}</div>`,
        `Lv${u.level || 1}${u.opened ? ' · 推客' : ' · 未开推客'}${u.isLeader ? ' · 团长' : ''}<div class="small muted">${u.leaderStatus ? '团长状态：' + esc(u.leaderStatus) : ''}</div>`,
        `<span class="small">${esc(u.teamId || '未入团')}<br><span class="muted">${esc(u.city || '未知城市')}</span></span>`,
        H.badge(RISK_LABEL[u.riskStatus || 'normal'] || u.riskStatus, (u.riskStatus || 'normal') === 'normal' ? 'ok' : 'off'),
        `<span class="small">${dt(u.createdAt)}</span>`,
        `<button class="btn sm" onclick="adminOpenUserDetail('${escAttr(u.id)}')">详情</button>` +
          ((u.riskStatus || 'normal') === 'normal'
            ? ` <button class="btn sm danger" onclick="adminUserRisk('${escAttr(u.id)}','freeze')">冻结</button> <button class="btn sm danger" onclick="adminUserRisk('${escAttr(u.id)}','ban')">封禁</button>`
            : `<button class="btn sm" onclick="adminUserRisk('${escAttr(u.id)}','${u.riskStatus === 'banned' ? 'unban' : 'unfreeze'}')">解除限制</button>`)
      ]))), { plain: true, sub: `当前 ${items.length} 条 / 已加载 ${all.length} 条` });
  };
  window.adminUserRiskFilter = function (v) { window.ADMIN_F.userRisk = v; renderPage(); };
  window.adminUserOpenedFilter = function (v) { window.ADMIN_F.userOpened = v; renderPage(); };
  window.adminUserSearch = function () { const el = document.getElementById('userKw'); window.ADMIN_F.userKw = el ? el.value.trim() : ''; renderPage(); };
  window.adminUserReset = function () { Object.assign(window.ADMIN_F, { userKw: '', userRisk: 'all', userOpened: '' }); renderPage(); };
  window.adminOpenUserDetail = async function (id) {
    try {
      const d = await AdminAPI.getUser(id);
      const u = d.user || {};
      const rows = [
        ['用户', `${esc(u.nickname || '')} · ${esc(u.id)}`],
        ['手机 / 实名', `${esc(u.phoneMask || '未绑定')} / ${u.realNameVerified ? '已实名 ' + esc(u.realNameMask || '') : '未实名'}`],
        ['身份证', esc(u.idNumberMask || '—')],
        ['等级 / 身份', `Lv${u.level || 1} · ${u.opened ? '已开通推客' : '未开通推客'}${u.isLeader ? ' · 团长(' + esc(u.leaderStatus || '') + ')' : ''}`],
        ['团队 / 邀请人', `${esc(u.teamId || '未入团')} / ${esc(u.inviterId || '无')}`],
        ['城市 / 风险', `${esc(u.city || '未知')} / ${esc(RISK_LABEL[u.riskStatus] || u.riskStatus || '')}`],
        ['金豆账户', d.beans ? `可用 ${d.beans.availableBeans} · 待结算 ${d.beans.pendingBeans} · 累计 ${d.beans.totalEarnedBeans} · 已兑换 ${d.beans.totalExchangedBeans}` : '未开通'],
        ['现金账户', d.cash ? `可用 ${esc(d.cash.availableYuan)} · 冻结 ${esc(d.cash.frozenYuan)} · 累计提现 ${esc(d.cash.totalWithdrawnYuan)}` : '未开通'],
        ['统计', d.stats ? `订单 ${d.stats.orders}（已结算 ${d.stats.creditedOrders}）· 收益流水 ${d.stats.profitFlows} · 提现 ${d.stats.withdraws} · 直邀 ${d.stats.directInvitees}` : '—'],
        ['注册 / 开通推客', `${dt(u.createdAt)} / ${u.promoterActivatedAt ? dt(u.promoterActivatedAt) : '未开通'}`]
      ];
      openDrawer('用户详情 · ' + (u.nickname || u.id), H.kv(rows) +
        H.card('最近订单', H.table(['订单号', '状态', '实付', '时间'], (d.recentOrders || []).map(o => H.tr([esc(o.orderNo || o.id), badgeOf(o.status), yuan(o.payAmount), dt(o.createdAt)]))), { plain: true }) +
        H.card('最近收益流水', H.table(['类型', '金豆', '金额', '时间'], (d.recentFlows || []).slice(0, 10).map(f => H.tr([esc(f.type || ''), String(f.beans || 0), yuan(Number(f.amountCents || 0) / 100), dt(f.createdAt)]))), { plain: true }),
        `<button class="btn ghost" onclick="closeDrawer()">关闭</button>`);
    } catch (e) { alert('加载用户失败：' + ((e && e.message) || e)); }
  };
  window.adminUserRisk = async function (id, action) {
    const label = { freeze: '冻结', unfreeze: '解除冻结', ban: '封禁', unban: '解除封禁' }[action] || action;
    if (!window.confirm(`确认对用户 ${id} 执行「${label}」？`)) return;
    const reason = window.prompt('请填写操作原因（必填，将记录风控事件并通知用户）', '');
    if (!reason || !reason.trim()) return;
    try {
      await AdminAPI.setUserRisk(id, { action, reason: reason.trim() });
      toast(`用户已${label}`);
      await Live.refresh();
      renderPage();
    } catch (e) { alert('操作失败：' + ((e && e.message) || e)); }
  };

  /* ===== 推客与团长管理 ===== */
  RENDER['us-promoters'] = () => {
    if (!Live.isReady('us-promoters')) return loadingHtml('推客管理');
    const F = window.ADMIN_F;
    const list = Live.data.promoters || [];
    const report = Live.data.reportPromoters || [];
    const leaders = Live.data.leaders || [];
    const applies = Live.data.leaderApplies || [];
    const invites = Live.data.invites || [];
    const kw = String(F.promoterKw || '').trim().toLowerCase();
    const filtered = list.filter(p => {
      if (F.promoterLevel !== 'all' && Number(p.level) !== Number(F.promoterLevel)) return false;
      if (kw && !(((p.userId || p.id || '') + (p.nickname || '') + (p.phoneMask || '')).toLowerCase().includes(kw))) return false;
      return true;
    });
    const totalBeans = report.reduce((s, p) => s + (Number(p.buyerBeans) || 0) + (Number(p.shareBeans) || 0) + (Number(p.leaderBeans) || 0), 0);
    return H.head('推客管理', '推客等级与收益 · 团长 / 申请 · 邀请关系（真实接口）', [
      `<button class="btn" onclick="AdminLive.refresh()">刷新</button>`
    ]) +
      H.notice('真实接口：GET/POST /api/admin/promoters、/promoters/:userId/level、GET /api/admin/leaders、/invites。', 'blue') +
      H.kpis([
        ['推客总数', Live.data.promotersTotal || list.length, '已开通推客'],
        ['团长 / 待审申请', `${leaders.length} / ${applies.filter(a => ['pending', 'submitted'].includes(a.status)).length}`, '团长运营'],
        ['邀请关系', invites.length, '最近 300 条'],
        ['推客累计金豆', totalBeans, `收益排行 ${report.length} 人`]
      ]) +
      H.card('推客收益排行（金豆）', H.table(['推客', '等级 / 身份', '自购单 / 分享单', '自购金豆', '分享金豆', '团长奖励', '合计'], report.slice(0, 20).map(p => {
        const total = (Number(p.buyerBeans) || 0) + (Number(p.shareBeans) || 0) + (Number(p.leaderBeans) || 0);
        return H.tr([
          `<span class="strong">${esc(p.nickname || p.userId)}</span><div class="small muted">${esc(p.userId)}</div>`,
          `Lv${p.level || 1}${p.isLeader ? ' · 团长' : ''}`,
          `${p.selfOrders || 0} / ${p.shareOrders || 0}`,
          String(p.buyerBeans || 0), String(p.shareBeans || 0), String(p.leaderBeans || 0),
          `<span class="strong">${total}</span>`
        ]);
      })), { plain: true, sub: report.length ? `共 ${report.length} 位` : '暂无收益数据' }) +
      H.card('推客列表', `
        ${filterChips([['all', '全部等级'], ['1', 'Lv1'], ['2', 'Lv2'], ['3', 'Lv3']], F.promoterLevel, 'adminPromoterLevelFilter')}
        <div style="display:flex;gap:8px;margin:8px 0">
          <input class="input" id="promoterKw" style="flex:1" placeholder="搜索昵称 / 用户ID / 手机" value="${escAttr(F.promoterKw)}" onkeydown="if(event.key==='Enter')adminPromoterSearch()">
          <button class="btn" onclick="adminPromoterSearch()">搜索</button>
          <button class="btn ghost" onclick="adminPromoterReset()">重置</button>
        </div>
        ${H.table(['推客', '手机', '等级', '身份 / 团队', '有效订单', '累计金豆', '操作'], filtered.map(p => H.tr([
          `<span class="strong">${esc(p.nickname || p.userId || p.id)}</span><div class="small muted">${esc(p.userId || p.id)}</div>`,
          `<span class="small">${esc(p.phoneMask || '—')}</span>`,
          `Lv${p.level || 1}${p.commissionOverride ? `<div class="small">${H.badge('专属佣金', 'warn')}</div>` : ''}`,
          `${p.opened === false ? '未开通' : '推客'}${p.isLeader ? ' · 团长' : ''}<div class="small muted">${esc(p.teamId || p.leaderStatus || '')}</div>`,
          String(p.validOrders || p.orders || 0),
          String(p.totalEarnedBeans || p.totalEarned || 0),
          `<button class="btn sm" onclick="adminEditPromoterLevel('${escAttr(p.userId || p.id)}',${Number(p.level) || 1})">调级</button> <button class="btn sm" onclick="adminEditCommissionOverride('${escAttr(p.userId || p.id)}','${escAttr(p.nickname || '')}')">专属佣金</button>`
        ])))}
      `, { plain: true, sub: `${filtered.length} / ${list.length} 位推客` }) +
      H.card('团长与入驻申请', H.table(['类型 / 用户', '团队 / 等级', '成员 / 订单', '状态', '时间'], [
        ...leaders.map(l => H.tr([
          `<span class="strong">团长 · ${esc(l.nickname || l.userId)}</span><div class="small muted">${esc(l.userId)}</div>`,
          `Lv${l.level || 3} · ${esc(l.teamName || l.teamId || '未建团')}`,
          `${l.members || 0} 成员 / ${l.orders || 0} 单`,
          H.badge(l.leaderStatus || '—', l.leaderStatus === 'active' ? 'ok' : 'warn'),
          `<span class="small">${dt(l.leaderApprovedAt)}</span>`
        ])),
        ...applies.slice(0, 20).map(a => H.tr([
          `<span class="strong">申请 · ${esc(a.userId || a.nickname || a.id)}</span><div class="small muted">${esc(a.id || '')}</div>`,
          `<span class="small">${esc(a.teamName || a.reason || '团长入驻申请')}</span>`,
          '—',
          H.badge(a.status || '待审', a.status === 'approved' ? 'ok' : 'warn'),
          `<span class="small">${dt(a.createdAt)}</span>`
        ]))
      ]), { plain: true, sub: `团长 ${leaders.length} 人 · 申请 ${applies.length} 条` }) +
      H.card('邀请关系', H.table(['邀请人', '被邀请人', '状态', '加入时间'], invites.slice(0, 50).map(r => H.tr([
        `<span class="small">${esc(r.inviterId || '—')}</span>`,
        `<span class="small">${esc(r.inviteeId || '—')}</span>`,
        H.badge(r.status || '—', r.status === 'active' ? 'ok' : 'warn'),
        `<span class="small">${dt(r.createdAt)}</span>`
      ]))), { plain: true, sub: `最近 ${Math.min(50, invites.length)} / ${invites.length} 条` });
  };
  window.adminPromoterLevelFilter = function (v) { window.ADMIN_F.promoterLevel = v; renderPage(); };
  window.adminPromoterSearch = function () { const el = document.getElementById('promoterKw'); window.ADMIN_F.promoterKw = el ? el.value.trim() : ''; renderPage(); };
  window.adminPromoterReset = function () { Object.assign(window.ADMIN_F, { promoterLevel: 'all', promoterKw: '' }); renderPage(); };
  window.adminEditCommissionOverride = function (userId, nickname) {
    const p = (Live.data.promoters || []).find(x => (x.userId || x.id) === userId) || {};
    const ov = p.commissionOverride && typeof p.commissionOverride === 'object' ? p.commissionOverride : {};
    const pct = v => (v !== undefined && v !== null && v !== '' ? String(Number(v) / 100) : '');
    const html = `<div class="form-grid">
      ${H.field('用户', `<input class="input" value="${esc(nickname || userId)}（${esc(userId)}）" disabled>`, '个人专属佣金优先于等级默认比例；仍受全局封顶约束')}
      ${H.field('自购返现专属比例（%）', `<input class="input" id="co_self" type="number" step="0.1" min="0" max="50" value="${pct(ov.rSelfBps)}" placeholder="留空用等级默认">`, '所有用户默认 45% C；仅影响该用户生效后的新订单')}
      ${H.field('未加团分享专属比例（%）', `<input class="input" id="co_share" type="number" step="0.1" min="0" max="50" value="${pct(ov.rShareBps)}" placeholder="留空用等级默认">`, '')}
      ${H.field('加团分享专属比例（%）', `<input class="input" id="co_share_team" type="number" step="0.1" min="0" max="50" value="${pct(ov.rShareTeamBps)}" placeholder="留空用等级默认">`, '不能低于未加团分享专属比例')}
      ${H.field('生效开始时间', `<input class="input" id="co_start" type="datetime-local" value="${esc(toLocalInput(ov.startsAt))}">`, '留空表示立即生效')}
      ${H.field('失效时间', `<input class="input" id="co_expire" type="datetime-local" value="${esc(toLocalInput(ov.expiresAt))}">`, '留空表示长期有效，直到手动清除')}
      ${H.field('调整原因', `<input class="input" id="co_reason" placeholder="必填，例如：核心推广者激励">`, '写入审计日志')}
    </div>`;
    openDrawer('专属佣金设置', html, `<button class="btn ghost" onclick="closeDrawer()">取消</button><button class="btn" onclick="adminSaveCommissionOverride('${escAttr(userId)}',true)">清除覆盖</button><button class="btn primary" onclick="adminSaveCommissionOverride('${escAttr(userId)}',false)">保存专属佣金</button>`);
  };
  window.adminSaveCommissionOverride = async function (userId, clear) {
    const val = k => { const el = document.getElementById(k); return el ? el.value : ''; };
    const toBps = k => { const raw = val(k); if (raw === '' || raw === null) return null; const p = Number(raw); if (!Number.isFinite(p) || p < 0 || p > 50) return NaN; return Math.round(p * 100); };
    const reason = String(val('co_reason') || '').trim();
    if (!reason) { alert('请填写调整原因'); return; }
    const payload = { clear: !!clear, reason };
    if (!clear) {
      const rSelfBps = toBps('co_self');
      const rShareBps = toBps('co_share');
      const rShareTeamBps = toBps('co_share_team');
      if ([rSelfBps, rShareBps, rShareTeamBps].some(n => Number.isNaN(n))) { alert('佣金比例需为 0~50%'); return; }
      if (rSelfBps === null && rShareBps === null && rShareTeamBps === null) { alert('至少设置一项专属比例，或点击“清除覆盖”'); return; }
      if (rShareBps !== null && rShareTeamBps !== null && rShareTeamBps < rShareBps) { alert('加团分享专属比例不能低于未加团分享比例'); return; }
      payload.rSelfBps = rSelfBps; payload.rShareBps = rShareBps; payload.rShareTeamBps = rShareTeamBps;
      const startRaw = val('co_start');
      payload.startsAt = startRaw ? Date.parse(startRaw) : null;
      if (payload.startsAt !== null && !Number.isFinite(payload.startsAt)) { alert('生效开始时间格式不合法'); return; }
      const expireRaw = val('co_expire');
      payload.expiresAt = expireRaw ? Date.parse(expireRaw) : null;
      if (payload.expiresAt !== null && (!Number.isFinite(payload.expiresAt) || payload.expiresAt <= Date.now())) { alert('失效时间必须晚于当前时间'); return; }
      if (payload.startsAt !== null && payload.expiresAt !== null && payload.expiresAt <= payload.startsAt) { alert('失效时间必须晚于生效时间'); return; }
    }
    try {
      const confirmPassword = await Live.requirePassword('设置专属佣金：请输入当前登录密码确认');
      await AdminAPI.setUserCommissionOverride(userId, { ...payload, confirmPassword });
      toast(clear ? '已清除专属佣金覆盖' : '专属佣金已保存');
      closeDrawer();
      await Live.refresh();
      renderPage();
    } catch (e) { alert('保存失败：' + ((e && e.message) || e)); }
  };
  window.adminEditPromoterLevel = async function (userId, currentLevel) {
    const input = window.prompt(`调整推客 ${userId} 等级（1–3，当前 Lv${currentLevel}；未开通推客将自动开通）`, String(currentLevel || 1));
    if (input === null) return;
    const level = Number(input);
    if (![1, 2, 3].includes(level)) { alert('等级只能为 1–3'); return; }
    const reason = window.prompt('调级原因（必填）', '');
    if (!reason || !reason.trim()) return;
    try {
      const confirmPassword = await Live.requirePassword('调整推客等级：请输入当前登录密码确认');
      const res = await AdminAPI.setPromoterLevel(userId, { level, reason: reason.trim(), confirmPassword });
      toast(res && res.wasOpened === false ? '推客已开通并设置等级' : '推客等级已调整');
      Live._pageLoaded = {};
      await Live.refresh();
      renderPage();
    } catch (e) { alert('调级失败：' + ((e && e.message) || e)); }
  };

  /* ===== 订单管理 ===== */
  const ORDER_SORT_OPTIONS = [
    ['createdAt_desc', '下单时间：最新优先'], ['createdAt_asc', '下单时间：最早优先'],
    ['payAmount_desc', '实付金额：从高到低'], ['payAmount_asc', '实付金额：从低到高'],
    ['netC_desc', '净佣金 C：从高到低'], ['netC_asc', '净佣金 C：从低到高'],
    ['cGross_desc', '毛佣金：从高到低'], ['cGross_asc', '毛佣金：从低到高'],
    ['chainTotal_desc', '分润合计：从高到低'], ['chainTotal_asc', '分润合计：从低到高'],
    ['totalCommission_desc', '发放佣金合计：从高到低'], ['totalCommission_asc', '发放佣金合计：从低到高'],
    ['buyerSelf_desc', '自购返利：从高到低'], ['share_desc', '推客佣金：从高到低'],
    ['leader_desc', '团长佣金：从高到低'], ['regional_desc', '区域经理佣金：从高到低'],
    ['platformRetention_desc', '平台留存：从高到低'], ['status_asc', '状态']
  ];
  function orderSortVal(o, field) {
    if (field === 'createdAt') return Number(o.createdAt) || 0;
    if (field === 'status') return String(o.status || '');
    if (field === 'payAmount') return Number(o.payAmountCents != null ? o.payAmountCents : (Number(o.payAmount) || 0) * 100) || 0;
    if (field === 'netC') return Number(o.netCCents != null ? o.netCCents : (Number(o.netC) || 0) * 100) || 0;
    if (field === 'cGross') return Number(o.cGrossCents) || 0;
    if (field === 'chainTotal') return Number(o.chainTotalCents) || 0;
    if (field === 'platformRetention') return Number(o.platformRetentionCents) || 0;
    if (field === 'totalCommission') return Number(o.totalCommissionCents != null ? o.totalCommissionCents : ((Number(o.buyerSelfCents) || 0) + (Number(o.shareCents) || 0) + (Number(o.leaderCents) || 0) + (Number(o.regionalCents) || 0))) || 0;
    if (field === 'buyerSelf') return Number(o.buyerSelfCents) || 0;
    if (field === 'share') return Number(o.shareCents) || 0;
    if (field === 'leader') return Number(o.leaderCents) || 0;
    if (field === 'regional') return Number(o.regionalCents) || 0;
    return 0;
  }
  function sortOrders(list) {
    const raw = String((window.ADMIN_F && window.ADMIN_F.ordersSort) || 'createdAt_desc');
    const i = raw.lastIndexOf('_');
    const field = i > 0 ? raw.slice(0, i) : 'createdAt';
    const dir = i > 0 ? raw.slice(i + 1) : 'desc';
    return list.slice().sort((a, b) => {
      const va = orderSortVal(a, field), vb = orderSortVal(b, field);
      let c = 0;
      if (typeof va === 'number' && typeof vb === 'number') c = va - vb;
      else c = String(va).localeCompare(String(vb), 'zh-CN');
      if (c !== 0) return dir === 'asc' ? c : -c;
      return (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0);
    });
  }
  RENDER['or-list'] = () => {
    if (!Live.isReady('or-list')) return loadingHtml('订单管理');
    const all = Live.data.orders || [];
    const F = window.ADMIN_F;
    const kw = String(F.ordersKw || '').trim().toLowerCase();
    const itemsRaw = all.filter(o => {
      if (F.ordersChannel !== 'all' && (o.channelKey || 'unknown') !== F.ordersChannel) return false;
      if (F.ordersStatus && F.ordersStatus !== 'all' && o.status !== F.ordersStatus) return false;
      if (kw && !((o.orderNo || '') + (o.id || '') + (o.productTitle || '') + (o.buyerId || '') + (o.sharerId || '') + (o.upstreamOrderId || '') + (o.platform || '')).toLowerCase().includes(kw)) return false;
      return true;
    });
    const items = sortOrders(itemsRaw);
    const sortVal = F.ordersSort || 'createdAt_desc';
    const sortOpts = ORDER_SORT_OPTIONS.map(([v, t]) => `<option value="${v}" ${sortVal === v ? 'selected' : ''}>${esc(t)}</option>`).join('');
    const gmv = items.reduce((s, o) => s + (Number(o.payAmount) || 0), 0);
    const netC = items.reduce((s, o) => s + (Number(o.netC) || 0), 0);
    const pendingReview = items.filter(o => o.status === 'pending_review').length;
    const abnormal = items.filter(o => ['suspended', 'reversed', 'refunded'].includes(o.status)).length;
    const channelKeys = Array.from(new Set(all.map(o => o.channelKey || 'unknown')));
    const chSummaries = channelKeys.map(k => {
      const arr = all.filter(o => (o.channelKey || 'unknown') === k);
      return { key: k, orders: arr.length, gmv: arr.reduce((s, o) => s + (Number(o.payAmount) || 0), 0), netC: arr.reduce((s, o) => s + (Number(o.netC) || 0), 0) };
    }).sort((a, b) => b.orders - a.orders);
    return H.head('订单管理', '订单与渠道归因 · 支持按渠道筛选与汇总', [
      `<button class="btn" onclick="AdminLive.refresh()">刷新</button>`
    ]) +
      H.notice('真实接口：GET /api/admin/orders、GET /api/admin/orders/:id、POST /api/admin/orders/:id/settle / refund / resume。聚推客订单按 sid 归因后自动建单、核销、结算与分润。', 'blue') +
      H.kpis([
        ['当前订单数', items.length, `全部 ${all.length} 笔`],
        ['实付 GMV', yuan(gmv), '当前筛选口径'],
        ['净佣金 C 合计', yuan(netC), '分润基数'],
        ['待审核 / 异常', `${pendingReview} / ${abnormal}`, 'pending_review / suspended 等']
      ]) +
      H.card('渠道订单汇总', H.table(['渠道', '订单数', 'GMV', '净佣金 C'], chSummaries.map(c => H.tr([
        `<span class="strong">${esc(channelName(c.key))}</span><div class="small muted">${esc(c.key)}</div>`,
        String(c.orders), yuan(c.gmv), yuan(c.netC)
      ]))), { plain: true, sub: `共 ${chSummaries.length} 个渠道有订单` }) +
      H.card('筛选与排序', `
        ${filterChips([['all', `全部渠道 (${all.length})`]].concat(chSummaries.map(c => [c.key, `${channelName(c.key)} (${c.orders})`])), F.ordersChannel, 'adminOrdersChannel')}
        <div style="display:flex;gap:8px;margin-top:8px;flex-wrap:wrap">
          <input class="input" id="ordersKw" style="flex:1;min-width:220px" placeholder="搜索订单号 / 商品 / 买家 / 分享人 / 上游单号 / 平台" value="${escAttr(F.ordersKw || '')}" onkeydown="if(event.key==='Enter')adminOrdersSearch()">
          <select class="select" style="width:170px" onchange="adminOrdersStatus(this.value)">
            ${[['all', '全部状态'], ['paid', '已付款'], ['pending_review', '待审核'], ['credited', '已入账'], ['suspended', '异常挂起'], ['refunded', '已退款'], ['reversed', '已冲正']].map(([v, t]) => `<option value="${v}" ${(F.ordersStatus || 'all') === v ? 'selected' : ''}>${t}</option>`).join('')}
          </select>
          <select class="select" style="width:230px" onchange="adminOrdersSort(this.value)">${sortOpts}</select>
          <button class="btn" onclick="adminOrdersSearch()">搜索</button>
          <button class="btn ghost" onclick="adminOrdersReset()">重置</button>
        </div>
      `, { plain: true }) +
      H.card('订单列表', H.table(['订单号', '渠道 / 商品', '买家 / 分享人', '实付', '净佣金 C / 佣金构成', '状态', '渠道到账', '渠道 / 上游单号', '操作'], items.map(o => H.tr([
        `<span class="strong">${esc(o.orderNo || o.id)}</span><div class="small muted">${esc(o.id)}</div>`,
        `<span class="small"><b>${esc(channelName(o.channelKey))}</b><br>${esc(o.productTitle || '')}${o.platform ? `<br><span class="muted">${esc(o.platform)}</span>` : ''}</span>`,
        `<span class="small">${esc(o.buyerId || o.userId || '—')}${o.sharerId ? '<br>分享：' + esc(o.sharerId) : ''}</span>`,
        yuan(o.payAmount),
        `<span class="strong">${yuan(o.netC)}</span><div class="small muted">返利 ¥${((Number(o.buyerSelfCents) || 0) / 100).toFixed(2)} · 推客 ¥${((Number(o.shareCents) || 0) / 100).toFixed(2)}<br>团长 ¥${((Number(o.leaderCents) || 0) / 100).toFixed(2)} · 区域 ¥${((Number(o.regionalCents) || 0) / 100).toFixed(2)}</div>`,
        badgeOf(o.status) + `<div class="small muted">${esc(o.statusLabel || '')}${o.status === 'pending_review' && !o.channelReceivedAt ? ' · 待渠道到账' : ''}</div>`,
        o.channelReceivedAt
          ? `${H.badge('已到账', 'ok')}<div class="small muted">${dt(o.channelReceivedAt)} · ${yuan(Number(o.channelReceivedCents || 0) / 100)}</div>`
          : `${H.badge('未到账', 'warn')}${!['refunded', 'reversed'].includes(o.status) ? `<div style="margin-top:4px"><button class="btn sm" onclick="adminConfirmChannelReceipt('${escAttr(o.id)}')">确认到账</button></div>` : ''}`,
        `<span class="small">${esc(o.channelKey || '')}<br>${esc(o.upstreamOrderId || '')}</span>`,
        `<button class="btn sm" onclick="adminOpenOrderDetail('${escAttr(o.id)}')">详情</button>` +
          (o.status === 'pending_review' && o.channelReceivedAt ? ` <button class="btn sm" onclick="adminSettleOrder('${escAttr(o.id)}')">入账</button>` : '') +
          (!['refunded', 'reversed'].includes(o.status) ? ` <button class="btn sm danger" onclick="adminRefundOrder('${escAttr(o.id)}')">退款</button>` : '')
      ]))), { plain: true, sub: `当前 ${items.length} 笔 / 全部 ${all.length} 笔` }) +
      H.note('金豆发放必须满足：售后期结束 + 平台确认渠道结算款已到账。渠道回调 order_settle 或聚推客订单状态变为已结算时会自动记录到账；其他情况需人工核对后点“确认到账”。订单状态由服务端状态机维护，人工入账与退款写入审计日志。');
  };
  window.adminOrdersChannel = function (v) { window.ADMIN_F.ordersChannel = v; renderPage(); };
  window.adminOrdersStatus = function (v) { window.ADMIN_F.ordersStatus = v; renderPage(); };
  window.adminOrdersSort = function (v) { window.ADMIN_F.ordersSort = v; renderPage(); };
  window.adminOrdersSearch = function () { const el = document.getElementById('ordersKw'); window.ADMIN_F.ordersKw = el ? el.value.trim() : ''; renderPage(); };
  window.adminOrdersReset = function () { Object.assign(window.ADMIN_F, { ordersChannel: 'all', ordersStatus: 'all', ordersSort: 'createdAt_desc', ordersKw: '' }); renderPage(); };
  window.adminOpenOrderDetail = async function (id) {
    try {
      const d = await AdminAPI.order(id);
      const snap = d.immutableSnapshot || d.commissionSnapshot || null;
      const roles = (snap && snap.roles) || [];
      const pct = bps => `${(Number(bps || 0) / 100).toFixed(2)}%`;
      const roleName = { buyer_self: '自购返利', share: '推客（分享）佣金', leader_award: '团长佣金', regional_award: '区域经理佣金', employee_order: '员工订单贡献', employee_expand: '员工推广贡献', reversal: '冲正' };
      const people = {};
      ['buyer', 'sharer', 'inviter', 'leader', 'regionalAgent', 'employee'].forEach(k => { if (d[k] && d[k].id) people[d[k].id] = d[k]; });
      const who = (u) => u ? `<span class="strong">${esc(u.nickname || u.id)}</span><div class="small muted">${esc(u.phone || '')} · ${esc(u.roleLabel || u.role || '')}${u.level ? ' · Lv' + esc(u.level) : ''}${u.city ? ' · ' + esc(u.city) : ''}</div><div class="small muted">${esc(u.id)}</div>` : '<span class="muted">—</span>';
      const userLabel = id => { const u = people[id]; return u ? `${esc(u.nickname || id)}<div class="small muted">${esc(id)}</div>` : esc(id || '—'); };
      const rolesHtml = roles.length ? H.table(['角色 / 用户', '返佣比例', '返佣金额', '折算金豆', '等级 / 类型'], roles.map(r => H.tr([
        `<span class="strong">${esc(roleName[r.type] || r.type)}</span><div class="small muted">${userLabel(r.userId)}</div>`,
        `${pct(r.rateBps)}<div class="small muted">${esc(r.rateType || '')}</div>`,
        yuan(Number(r.amountCents || 0) / 100),
        `${Number(r.beans || 0)} 豆`,
        `Lv${esc(String(r.level || 1))}`
      ]))) : '<div class="small muted">尚无分润快照（确认收货后生成：净佣金 C × 返佣比例 = 返佣金额 = 金豆）</div>';
      const cb = d.commissionBreakdown || {};
      const breakdownHtml = `<div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-bottom:8px">
        ${[['自购返利', d.buyerSelfCents, d.buyerSelfYuan], ['推客佣金（上级分享）', d.shareCents, d.shareYuan], ['团长佣金', d.leaderCents, d.leaderYuan], ['区域经理佣金', d.regionalCents, d.regionalYuan], ['发放佣金合计', d.totalCommissionCents, d.totalCommissionYuan], ['平台留存', d.platformRetentionCents, yuan(Number(d.platformRetentionCents || 0) / 100)]].map(([label, cents, yuanText]) => `<div class="dkpi" style="padding:9px 11px"><div class="dkpi-top" style="font-size:10.5px">${esc(label)}</div><div class="dkpi-val" style="font-size:16px;margin-top:3px">${esc(yuanText || yuan(Number(cents || 0) / 100))}</div></div>`).join('')}
      </div>`;
      const flows = d.flows || [];
      const flowsHtml = flows.length ? H.table(['流水号', '用户 / 类型', '金额', '金豆', '状态', '时间'], flows.map(f => H.tr([
        `<span class="small">${esc(f.id)}</span>`,
        `<span class="small">${esc(f.userId || '')}<br>${esc(roleName[f.type] || f.type)}</span>`,
        yuan(Number(f.amountCents || 0) / 100),
        `${Number(f.beans || 0)} 豆`,
        esc(f.status || ''),
        `<span class="small">${dt(f.createdAt)}</span>`
      ]))) : '';
      const chainHtml = H.table(['角色', '用户信息', '手机 / 身份'], [
        H.tr([`<span class="strong">下单用户</span>`, who(d.buyer || { id: d.buyerId || d.userId }), `<span class="small">${esc((d.buyer && d.buyer.phone) || '—')}</span>`]),
        H.tr([`<span class="strong">上级（分享人）</span>`, who(d.sharer), `<span class="small">${d.sharer ? esc(d.sharer.phone || '—') : '无（自购 / 自然下单）'}</span>`]),
        H.tr([`<span class="strong">邀请上级</span>`, who(d.inviter), `<span class="small">${d.inviter ? esc(d.inviter.phone || '—') : '无'}</span>`]),
        H.tr([`<span class="strong">团长</span>`, who(d.leader), `<span class="small">${d.leader ? esc(d.leader.phone || '—') : '无'}</span>`]),
        H.tr([`<span class="strong">区域经理</span>`, who(d.regionalAgent), `<span class="small">${d.regionalAgent ? esc(d.regionalAgent.phone || '—') : '无'}</span>`]),
        ...(d.employee ? [H.tr([`<span class="strong">员工</span>`, who(d.employee), `<span class="small">${esc(d.employee.phone || '—')}</span>`])] : [])
      ]);
      openDrawer('订单详情 · ' + (d.orderNo || id),
        H.kv([
          ['订单号', esc(d.orderNo || d.id)], ['状态', badgeOf(d.status) + ' ' + esc(d.statusLabel || '')],
          ['商品', esc(d.productTitle || '')], ['平台', esc(d.platform || '')],
          ['实付', yuan(d.payAmount)], ['渠道 / 上游单号', esc(d.channelKey || '') + ' / ' + esc(d.upstreamOrderId || '—')],
          ['毛佣金 C_gross', `${yuan(Number(d.cGrossCents || 0) / 100)} <span class="small muted">(${esc(String(d.cGrossCents || 0))} 分)</span>`],
          ['扣费费率 / 其他扣款', `${pct(d.feeRateBps)} / ${yuan(Number(d.otherDeductCents || 0) / 100)}`],
          ['净佣金 C（分润基数）', `${yuan(Number(d.netCCents || 0) / 100)} <span class="small muted">(${esc(String(d.netCCents || 0))} 分)</span>`],
          ['分润链合计 / 平台留存', `${yuan(Number(d.chainTotalCents || 0) / 100)} / ${yuan(Number(d.platformRetentionCents || 0) / 100)}`],
          ['已发金豆', `${Number(d.creditedBeans || 0)} 豆（100 豆 = ¥1.00）`],
          ['渠道到账', d.channelReceivedAt ? `${esc(dt(d.channelReceivedAt))} · ${yuan(Number(d.channelReceivedCents || 0) / 100)} · ${esc(d.channelSettleRef || '')}` : '未到账（暂不发放金豆）'],
          ['佣金修订时间', d.commissionRevisedAt ? dt(d.commissionRevisedAt) : '未修订（按下单时商品佣金）'],
          ['创建时间', dt(d.createdAt)]
        ]) +
        H.card('下单与分润链路（谁下的单 · 上级是谁 · 各角色佣金）', breakdownHtml + chainHtml, { plain: true }) +
        H.card('返佣明细（净佣金 C × 返佣比例 = 返佣金额 = 金豆）', rolesHtml, { plain: true }) +
        (flowsHtml ? H.card('分润流水 profit_flows', flowsHtml, { plain: true }) : '') +
        (snap ? H.card('分润快照（commission_snapshots）', `<pre class="small" style="white-space:pre-wrap;word-break:break-all">${esc(JSON.stringify(snap, null, 2))}</pre>`, { plain: true }) : ''), `<button class="btn ghost" onclick="closeDrawer()">关闭</button>`);
    } catch (e) { alert('加载订单失败：' + ((e && e.message) || e)); }
  };
  window.adminConfirmChannelReceipt = async function (id) {
    const settleRef = window.prompt('渠道结算凭证号 / 账单批次号（必填）', '');
    if (!settleRef || !settleRef.trim()) return;
    const amountText = window.prompt('渠道实际到账金额（元，留空按订单净佣金 C）', '');
    if (amountText === null) return;
    const payload = { settleRef: settleRef.trim(), reason: '人工确认渠道结算款到账' };
    if (amountText.trim() !== '' && Number.isFinite(Number(amountText))) payload.amount = Number(amountText);
    try {
      await AdminAPI.confirmChannelReceipt(id, payload);
      toast('已确认渠道结算款到账，订单可发放金豆');
      await Live.refresh();
    } catch (e) { alert('确认到账失败：' + ((e && e.message) || e)); }
  };
  window.adminSettleOrder = async function (id) {
    const reason = window.prompt('人工入账原因（必填）', '售后期满人工审核入账');
    if (!reason || !reason.trim()) return;
    try {
      await AdminAPI.settleOrder(id, { reason: reason.trim() });
      toast('订单已入账并生成分润');
      await Live.refresh();
    } catch (e) { alert('入账失败：' + ((e && e.message) || e)); }
  };
  window.adminRefundOrder = async function (id) {
    const reason = window.prompt('退款原因（必填）', '');
    if (!reason || !reason.trim()) return;
    try {
      await AdminAPI.refundOrder(id, { reason: reason.trim() });
      toast('退款 / 冲正已处理');
      await Live.refresh();
    } catch (e) { alert('退款失败：' + ((e && e.message) || e)); }
  };

  /* ===== 提现审核 ===== */
  RENDER['wd-review'] = () => {
    if (!Live.isReady('wd-review')) return loadingHtml('提现审核');
    const items = Live.data.withdrawals || [];
    const pending = items.filter(w => w.status === 'pending');
    const approved = items.filter(w => w.status === 'approved');
    const sum = arr => yuan(arr.reduce((s, w) => s + (Number(w.amountYuan) || 0), 0));
    return H.head('提现审核', '真实提现申请 · 审核与打款', [
      `<button class="btn" onclick="AdminLive.refresh()">刷新</button>`
    ]) +
      H.notice('真实接口：GET /api/admin/withdrawals、POST /api/admin/withdrawals/:id/approve / reject / pay。', 'blue') +
      H.kpis([
        ['提现申请总数', items.length, '最近 200 笔'],
        ['待审核', `${pending.length} 笔`, `金额 ${sum(pending)}`],
        ['已通过待打款', `${approved.length} 笔`, `金额 ${sum(approved)}`],
        ['已打款', `${items.filter(w => w.status === 'paid').length} 笔`, '含微信零钱打款']
      ]) +
      H.card('提现列表', H.table(['申请号 / 用户', '金额 / 税费 / 实付', '状态', '收款方式', '申请时间', '操作'], items.map(w => H.tr([
        `<span class="strong">${esc(w.id)}</span><div class="small muted">${esc(w.userId || '')} · ${esc(w.realNameMask || '')}</div>`,
        `<span class="strong">${yuan(w.amountYuan)}</span><div class="small muted">税 ${yuan(w.taxYuan)} · 实付 ${yuan(w.netYuan)}</div>`,
        badgeOf(w.status) + `<div class="small muted">${esc(w.statusLabel || '')}</div>`,
        `<span class="small">${esc(w.payoutMethod || w.method || 'wechat')}</span>`,
        `<span class="small">${dt(w.createdAt)}</span>`,
        (w.status === 'pending' ? `<button class="btn sm" onclick="adminApproveWithdraw('${escAttr(w.id)}')">通过</button> <button class="btn sm danger" onclick="adminRejectWithdraw('${escAttr(w.id)}')">驳回</button>` : '') +
          (w.status === 'approved' ? ` <button class="btn sm" onclick="adminPayWithdraw('${escAttr(w.id)}')">打款</button>` : '')
      ]))), { plain: true, sub: `共 ${items.length} 笔` }) +
      H.note('驳回必须填写原因并自动解冻退回用户现金余额；打款成功写入资金流水与财税台账。');
  };
  window.adminApproveWithdraw = async function (id) {
    const reason = window.prompt('审核通过备注（可选）', '审核通过');
    if (reason === null) return;
    try {
      const confirmPassword = await Live.requirePassword('提现审核通过：请输入当前登录密码确认');
      await AdminAPI.approveWithdraw(id, { reason: reason || '审核通过', confirmPassword });
      toast('提现已审核通过，进入待打款');
      await Live.refresh();
    } catch (e) { alert('审核失败：' + ((e && e.message) || e)); }
  };
  window.adminRejectWithdraw = async function (id) {
    const reason = window.prompt('驳回原因（必填）', '');
    if (!reason || !reason.trim()) return;
    try {
      const confirmPassword = await Live.requirePassword('提现驳回：请输入当前登录密码确认');
      await AdminAPI.rejectWithdraw(id, { reason: reason.trim(), confirmPassword });
      toast('提现已驳回并解冻退回');
      await Live.refresh();
    } catch (e) { alert('驳回失败：' + ((e && e.message) || e)); }
  };
  window.adminPayWithdraw = async function (id) {
    const channelTxnId = window.prompt('打款流水号（可选，真实打款凭证）', '');
    if (channelTxnId === null) return;
    try {
      const confirmPassword = await Live.requirePassword('确认打款：请输入当前登录密码确认');
      await AdminAPI.payWithdraw(id, { success: true, channelTxnId: channelTxnId.trim(), confirmPassword });
      toast('打款成功');
      await Live.refresh();
    } catch (e) { alert('打款失败：' + ((e && e.message) || e)); }
  };

  /* ===== 工单管理（真实 /api/admin/tickets） ===== */
  const TICKET_LABEL = { open: '待处理', processing: '处理中', resolved: '已解决', closed: '已关闭' };
  RENDER['rk-tickets'] = () => {
    if (!Live.isReady('rk-tickets')) return loadingHtml('工单管理');
    const items = Live.data.tickets || [];
    const openCount = items.filter(t => t.status === 'open' || t.status === 'processing').length;
    return H.head('工单管理', '用户返利 / 提现 / 账号申诉工单 · 真实接口', [
      `<button class="btn" onclick="AdminLive.refresh()">刷新</button>`
    ]) +
      H.notice('真实接口：GET /api/admin/tickets、POST /api/admin/tickets/:id/reply。回复会写入工单并通知用户；仅处理平台返利、金豆、提现与账号问题，商品售后引导用户前往原平台。', 'blue') +
      H.kpis([
        ['工单总数', items.length, '最近 100 条'],
        ['待处理 / 处理中', openCount, '需客服跟进'],
        ['已解决', items.filter(t => t.status === 'resolved').length, '已闭环'],
        ['已关闭', items.filter(t => t.status === 'closed').length, '无需处理']
      ]) +
      H.card('工单列表', H.table(['工单号 / 用户', '问题类型', '用户描述 / 最新回复', '状态', '提交时间', '操作'], items.map(t => {
        const replies = t.replies || [];
        const last = replies[replies.length - 1];
        const st = t.status || 'open';
        return H.tr([
          `<span class="strong">${esc(t.id)}</span><div class="small muted">${esc(t.userId || '')}</div>`,
          `<span class="strong">${esc(t.title || t.type || '工单')}</span><div class="small muted">${esc(t.type || '')}</div>`,
          `<div class="small" style="max-width:360px;white-space:normal">${esc(t.content || '')}</div>` +
            (last ? `<div class="small muted" style="margin-top:4px;max-width:360px;white-space:normal">最新回复（${last.by === 'service' ? '客服' : '用户'}）：${esc(last.content || '')}</div>` : ''),
          `<span class="badge ${st === 'resolved' ? 'ok' : st === 'closed' ? 'info' : 'warn'}">${TICKET_LABEL[st] || st}</span>`,
          `<span class="small">${dt(t.createdAt)}</span>`,
          `<button class="btn sm" onclick="adminReplyTicket('${escAttr(t.id)}')">回复 / 处理</button>`
        ]);
      })), { plain: true, sub: `共 ${items.length} 条` }) +
      H.note('回复后可选择将工单标记为“已解决”或“处理中”；涉及退款、售后等交易问题请引导用户在原平台办理。');
  };
  window.adminReplyTicket = async function (id) {
    const content = window.prompt('回复用户的内容（必填）', '');
    if (!content || !content.trim()) return;
    const resolve = window.confirm('点击“确定”将工单标记为已解决；点击“取消”标记为处理中');
    try {
      await AdminAPI.replyTicket(id, { content: content.trim(), status: resolve ? 'resolved' : 'processing' });
      toast(resolve ? '已回复并标记为已解决' : '已回复，工单处理中');
      await Live.refresh();
    } catch (e) { alert('回复失败：' + ((e && e.message) || e)); }
  };

  /* ===== 运行与安全日志（真实 /api/admin/audit-logs + /api/admin/alerts） ===== */
  RENDER['sy-audit'] = () => {
    if (!Live.isReady('sy-audit')) return loadingHtml('运行与安全日志');
    const logs = Live.data.auditLogs || [];
    const alerts = Live.data.alerts || [];
    const openAlerts = alerts.filter(a => a.status === 'open');
    const loginFailed = logs.filter(a => ['admin_login_failed', 'admin_login_blocked'].includes(a.action));
    const sensitiveOps = logs.filter(a => /channel_config|product_update|withdraw_pay|channel_receipt|order_settle|order_refund|review_grant|risk_rules/.test(a.action || ''));
    return H.head('运行与安全日志', '操作审计 · 登录安全 · 系统告警（真实接口）', [
      `<button class="btn" onclick="AdminLive.refresh()">刷新</button>`
    ]) +
      H.notice('本页保留中台运行与安全必要记录：管理员登录失败/锁定、渠道配置、商品改价改佣、订单入账与退款、提现审核打款，以及系统自动产生的风险/同步告警。', 'blue') +
      H.kpis([
        ['审计日志', logs.length, '最近 100 条'],
        ['登录失败 / 锁定', loginFailed.length, '安全监控'],
        ['敏感操作日志', sensitiveOps.length, '配置 / 资金 / 权限'],
        ['未处理告警', openAlerts.length, `全部 ${alerts.length} 条`]
      ]) +
      H.card('系统告警', H.table(['级别', '告警内容', '关联对象', '时间', '状态', '操作'], alerts.map(a => H.tr([
        H.badge(a.level || 'warn', a.level === 'error' || a.level === 'critical' ? 'off' : 'warn'),
        `<div class="small" style="max-width:360px;white-space:normal"><b>${esc(a.title || '')}</b><div class="muted">${esc(String(a.detail || '').slice(0, 180))}</div></div>`,
        `<span class="small">${esc(a.refId || '—')}</span>`,
        `<span class="small">${dt(a.createdAt)}</span>`,
        `<span class="badge ${a.status === 'resolved' ? 'ok' : 'warn'}">${a.status === 'resolved' ? '已处理' : '待处理'}</span>`,
        a.status === 'resolved' ? `<span class="small muted">已处理 ${dt(a.resolvedAt)}</span>` : `<button class="btn sm" onclick="adminResolveAlert('${escAttr(a.id)}')">标记已处理</button>`
      ]))), { plain: true, sub: `共 ${alerts.length} 条` }) +
      H.card('操作审计日志', H.table(['时间', '操作人 / 角色', '动作', '模块', '对象', 'IP', '摘要'], logs.map(l => H.tr([
        `<span class="small">${dt(l.createdAt)}</span>`,
        `<span class="small"><b>${esc(l.actorName || 'system')}</b><br><span class="muted">${esc(l.actorRole || l.actorType || '')}</span></span>`,
        `<span class="strong">${esc(l.action || '')}</span>`,
        `<span class="small">${esc(l.module || '')}</span>`,
        `<span class="small">${esc(l.target || '—')}</span>`,
        `<span class="small">${esc(l.ip || '—')}</span>`,
        `<span class="small" style="max-width:260px;white-space:normal">${esc(l.detail ? JSON.stringify(l.detail).slice(0, 160) : '—')}</span>`
      ]))), { plain: true, sub: `共 ${logs.length} 条` }) +
      H.note('日志为只追加记录，不在界面提供修改/删除；告警处理后保留处理人与处理时间。');
  };
  window.adminResolveAlert = async function (id) {
    if (!window.confirm('确认该告警已核查处理？处理后将标记为已处理并写入审计日志。')) return;
    try {
      await AdminAPI.resolveAlert(id, { note: '中台人工核查处理' });
      toast('告警已标记处理');
      await Live.refresh();
    } catch (e) { alert('处理失败：' + ((e && e.message) || e)); }
  };

  /* ===== 分润配置 / 推客等级配置（真实 API + 版本化） ===== */
  function bpsPct(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return '0';
    return String(Math.round(n) / 100);
  }
  function rateRowHtml(label, map, prefix) {
    return `<div class="field"><label>${esc(label)}</label><div style="display:flex;gap:10px;flex-wrap:wrap">${[1, 2, 3].map(lv => `<label class="small">Lv${lv}<br><input class="input" id="${prefix}_${lv}" type="number" step="0.1" min="0" value="${bpsPct(map && map[lv])}" style="width:86px"></label>`).join('')}</div></div>`;
  }
  function readPctBps(id) {
    const el = document.getElementById(id);
    const p = Number(el && el.value);
    return Number.isFinite(p) && p >= 0 ? Math.round(p * 100) : 0;
  }
  function readIntInput(id) {
    const el = document.getElementById(id);
    if (!el) return NaN;
    const n = Number(el.value);
    return Number.isInteger(n) && n >= 0 ? n : NaN;
  }
  const CFG_KEY_LABEL = { commission: '分润配置', promoter_levels: '推客等级配置' };
  RENDER['fi-config'] = () => {
    if (!Live.isReady('fi-config')) return loadingHtml('分润配置');
    const cfg = Live.data.commissionConfig || {};
    const levels = (Live.data.promoterLevels && Live.data.promoterLevels.levels) || {};
    const versions = (Live.data.configVersions || []).slice(0, 30);
    const cfgCard = H.card('分润系数配置（内部）', `<div class="form-grid">
      ${H.field('自购返利比例（%，所有等级/用户统一）', `<input class="input" id="cf_self" type="number" step="0.1" min="0" max="50" value="${bpsPct(cfg.rSelf && cfg.rSelf[1])}">`, '默认 45%；未开通推客也可享，开通推客/加团/角色身份后自购不变')}
      ${rateRowHtml('分享返佣（%，Lv1/Lv2/Lv3）', cfg.rShareNormal || cfg.rShare, 'cf_share_normal')}
      ${rateRowHtml('团内分享返佣（%，Lv1/Lv2/Lv3）', cfg.rShareTeam || cfg.rShare, 'cf_share_team')}
      ${H.field('团长管理津贴（%）', `<input class="input" id="cf_leader" type="number" step="0.1" min="0" max="30" value="${bpsPct(cfg.rLeader)}">`, '默认 5%，基数为团内订单的自购返利 + 分享佣金合计（不再按订单净佣金 C）；团长本人购买/分享不叠加')}
      ${H.field('区域代理津贴（%）', `<input class="input" id="cf_regional" type="number" step="0.1" min="0" max="15" value="${bpsPct(cfg.rRegional)}">`, '默认 10%，基数为自购返利 + 分享佣金 + 团长管理津贴合计，不是订单净佣金 C 或平台留存；代理本人购买/分享不发放；津贴不计入小程序金豆，在区域代理工作台对账并按约定结算')}
      ${H.field('普通订单封顶（%）', `<input class="input" id="cf_cap_normal" type="number" step="0.1" min="50" max="90" value="${bpsPct(cfg.capNormalBps || 7500)}">`, '默认 75% C（自购45%+分享30%）；平台留存 ≥ 25% C')}
      ${H.field('团内订单封顶（%）', `<input class="input" id="cf_cap_team" type="number" step="0.1" min="50" max="90" value="${bpsPct(cfg.capTeamBps || 8000)}">`, '默认 80% C（自购45%+分享30%+团长津贴约3.75%）；平台留存 ≥ 20% C')}
      ${H.field('区域代理城市订单封顶（%）', `<input class="input" id="cf_cap_regional" type="number" step="0.1" min="50" max="90" value="${bpsPct(cfg.capRegionalBps || 9000)}">`, '默认 90% C；平台至少留存 10% C')}
      ${H.field('团长体系开关', `<label class="small"><input type="checkbox" id="cf_leader_enabled" ${cfg.leaderSystemEnabled !== false ? 'checked' : ''}> 开启团长管理奖与团内订单规则</label>`, '关闭时团内订单退回普通规则')}
      ${H.field('活动加码系数（%）', `<input class="input" id="cf_activity" type="number" step="0.1" min="0" max="10" value="${bpsPct(cfg.activityRateBps)}">`, '0~10%，默认 0')}
      ${H.field('发布原因', '<input class="input" id="cf_reason" placeholder="例如：调整 Lv2 分享佣金系数">', '写入版本记录与审计日志')}
    </div>
    <div class="mt8">
      <button class="btn primary" onclick="adminPublishCommission()">发布分润配置</button>
    </div>`, { sub: `当前生效版本 v${cfg.version || 1} · 100 金豆 = ¥1.00（1 分 C = 1 金豆）` });

    const levelRows = [2, 3].map(lv => {
      const l = levels[lv] || {};
      return H.tr([
        `Lv${lv}`,
        `<input class="input" id="pl_${lv}_orders" type="number" min="0" step="1" value="${Number(l.minOrders) || 0}" style="width:90px">`,
        `<input class="input" id="pl_${lv}_beans" type="number" min="0" step="1" value="${Number(l.minBeans) || 0}" style="width:110px">`,
        `<input class="input" id="pl_${lv}_invites" type="number" min="0" step="1" value="${Number(l.minInvitees) || 0}" style="width:90px">`,
        `<span class="small muted">${esc((l.rights || []).join('、'))}</span>`
      ]);
    });
    const levelsCard = H.card('推客等级升级条件', `${H.table(['等级', '近30天订单数', '累计金豆', '邀请人数', '权益'], levelRows)}<div class="mt8"><button class="btn primary" onclick="adminPublishPromoterLevels()">发布等级配置</button></div>`, { plain: true, sub: `当前版本 v${(Live.data.promoterLevels && Live.data.promoterLevels.version) || 1} · Lv1 默认；Lv2 达成订单数或累计金豆任一即可；Lv3 需同时满足三项；团长需 Lv3 + 人工审核 + 月度考核` });

    const versionRows = versions.map(v => H.tr([
      esc(CFG_KEY_LABEL[v.key] || v.key),
      `v${esc(v.version)}`,
      badgeOf(v.status || 'published'),
      dt(v.createdAt),
      `<span class="small">${esc(v.reason || '—')}</span>`,
      `<span class="small muted">${esc(v.publishedBy || '—')} / ${esc(v.reviewerId || '—')}</span>`,
      `<button class="btn sm" onclick="adminRollbackConfig('${escAttr(v.key)}','${escAttr(v.id)}')">回滚到此版本</button>`
    ]));
    const versionsCard = H.card('配置版本历史', H.table(['配置', '版本', '状态', '发布时间', '原因', '发布人', '操作'], versionRows), { plain: true, sub: '每次变更生成新版本，可随时回滚' });

    return H.head('分润配置', '自购返现、未加团/加团分享佣金、团长管理奖、封顶规则与推客等级升级条件 · 版本化 + 可回滚', [
      `<button class="btn" onclick="AdminLive.refresh()">刷新</button>`
    ]) +
      H.notice('真实接口：GET/PUT /api/admin/configs/commission、GET/PUT /api/admin/configs/promoter-levels、POST /api/admin/configs/rollback。个人专属佣金在「推客管理」中按人设置。', 'blue') +
      H.grid(cfgCard, levelsCard, '', 'grid-2') +
      versionsCard +
      H.note('分润硬约束（v5 单层分佣）：自购返利所有用户统一 45% C；分享返佣 Lv1/Lv2/Lv3 20%/25%/30% C；团长管理津贴 5%（团员订单净佣金 C，团长本人购买/分享不发）；区域代理津贴 10%（基数为平台实际分给用户/推客/团长的佣金：自购返利 + 分享佣金 + 团长管理津贴，不是订单净佣金 C 或平台留存；代理本人购买/分享不发，兼团长不重复发团长津贴）；普通订单整链 ≤ 75% C，团内订单 ≤ 80% C，区域代理城市本地生活订单 ≤ 90% C（平台至少留存 10%）；电影票、软件会员、大牌在线点单、打车加油、快递寄件等整单不返利（外卖/团购优惠券转链下单正常返利）；A→B→C 仅 B 与 C 订单有关，无二级分佣。');
  };
  window.adminPublishCommission = async function () {
    const selfPct = readPctBps('cf_self');
    const config = {
      rSelf: { 1: selfPct, 2: selfPct, 3: selfPct },
      rShareNormal: { 1: readPctBps('cf_share_normal_1'), 2: readPctBps('cf_share_normal_2'), 3: readPctBps('cf_share_normal_3') },
      rShareTeam: { 1: readPctBps('cf_share_team_1'), 2: readPctBps('cf_share_team_2'), 3: readPctBps('cf_share_team_3') },
      rLeader: readPctBps('cf_leader'),
      rRegional: readPctBps('cf_regional'),
      capNormalBps: readPctBps('cf_cap_normal'),
      capTeamBps: readPctBps('cf_cap_team'),
      capRegionalBps: readPctBps('cf_cap_regional'),
      leaderSystemEnabled: !!(document.getElementById('cf_leader_enabled') && document.getElementById('cf_leader_enabled').checked),
      activityRateBps: readPctBps('cf_activity')
    };
    const reason = String((document.getElementById('cf_reason') && document.getElementById('cf_reason').value) || '').trim();
    try {
      const confirmPassword = await Live.requirePassword('发布分润配置：请输入当前登录密码确认');
      await AdminAPI.publishCommissionConfig({ config, reason, confirmPassword });
      toast('分润配置已发布');
      await Live.refresh();
    } catch (e) { alert('发布失败：' + ((e && e.message) || e)); }
  };
  window.adminPublishPromoterLevels = async function () {
    const levels = {};
    for (const lv of [2, 3]) {
      const minOrders = readIntInput(`pl_${lv}_orders`);
      const minBeans = readIntInput(`pl_${lv}_beans`);
      const minInvitees = readIntInput(`pl_${lv}_invites`);
      if (!Number.isInteger(minOrders) || !Number.isInteger(minBeans) || !Number.isInteger(minInvitees)) {
        alert(`Lv${lv} 升级条件需为非负整数`);
        return;
      }
      levels[lv] = { minOrders, minBeans, minInvitees };
    }
    try {
      const confirmPassword = await Live.requirePassword('发布推客等级配置：请输入当前登录密码确认');
      await AdminAPI.publishPromoterLevels({ levels, confirmPassword });
      toast('推客等级配置已发布');
      await Live.refresh();
    } catch (e) { alert('发布失败：' + ((e && e.message) || e)); }
  };
  window.adminRollbackConfig = async function (key, versionId) {
    try {
      const confirmPassword = await Live.requirePassword('回滚配置版本：请输入当前登录密码确认');
      await AdminAPI.rollbackConfig({ key, versionId, confirmPassword });
      toast('已回滚并发布新版本');
      await Live.refresh();
    } catch (e) { alert('回滚失败：' + ((e && e.message) || e)); }
  };
  /* ===== 用户端频道与平台（真实 /api/admin/client-config，动态下发小程序，新增平台无需发版） ===== */
  function clientCfgDefaults() {
    return (Live.data.clientConfig && Live.data.clientConfig.defaults) || null;
  }
  function clientCfgCurrent() {
    if (window.ADMIN_CLIENT_CFG_DRAFT) return window.ADMIN_CLIENT_CFG_DRAFT;
    const v = Live.data.clientConfig && Live.data.clientConfig.config;
    return v || { platformTabs: {}, showPlatformTabs: {}, defaultPlatform: {}, scenePlatforms: {} };
  }
  function clientCfgSceneKeys() {
    const out = [];
    const push = k => { if (k && out.indexOf(k) < 0) out.push(k); };
    const meta = (Live.data.clientConfig && Live.data.clientConfig.scenes) || [];
    meta.forEach(s => push(s.key));
    const cfg = clientCfgCurrent();
    Object.keys(cfg.platformTabs || {}).forEach(push);
    Object.keys(cfg.scenePlatforms || {}).forEach(push);
    return out;
  }
  window.adminCfgScrape = function () {
    const cfg = JSON.parse(JSON.stringify(clientCfgCurrent()));
    cfg.platformTabs = cfg.platformTabs || {};
    cfg.showPlatformTabs = cfg.showPlatformTabs || {};
    cfg.defaultPlatform = cfg.defaultPlatform || {};
    cfg.scenePlatforms = cfg.scenePlatforms || {};
    clientCfgSceneKeys().forEach(key => {
      const oldTabs = cfg.platformTabs[key] || [];
      const rows = [];
      for (let i = 0; i < oldTabs.length; i++) {
        const valEl = document.getElementById(`cfg_tab_val_${key}_${i}`);
        if (!valEl) continue;
        const orig = oldTabs[i] || {};
        const labelEl = document.getElementById(`cfg_tab_label_${key}_${i}`);
        const colorEl = document.getElementById(`cfg_tab_color_${key}_${i}`);
        const onEl = document.getElementById(`cfg_tab_on_${key}_${i}`);
        const value = String(valEl.value || '').trim();
        rows.push({
          value,
          label: String((labelEl && labelEl.value) || '').trim() || value,
          color: String((colorEl && colorEl.value) || '').trim() || orig.color || '#374151',
          enabled: onEl ? !!onEl.checked : orig.enabled !== false
        });
      }
      cfg.platformTabs[key] = rows;
      const showEl = document.getElementById(`cfg_show_${key}`);
      if (showEl) cfg.showPlatformTabs[key] = !!showEl.checked;
      const defEl = document.getElementById(`cfg_def_${key}`);
      if (defEl) cfg.defaultPlatform[key] = String(defEl.value || '').trim();
    });
    const idsEl = document.getElementById('cfg_allowed_appids');
    if (idsEl) cfg.allowedMiniAppIds = String(idsEl.value || '').split(/[\s,;，；]+/).map(s => s.trim()).filter(Boolean);
    window.ADMIN_CLIENT_CFG_DRAFT = cfg;
    return cfg;
  };
  window.adminAddClientTab = function (key) {
    const cfg = window.adminCfgScrape();
    cfg.platformTabs[key] = cfg.platformTabs[key] || [];
    cfg.platformTabs[key].push({ value: '', label: '', color: '#374151', enabled: true });
    if (typeof renderPage === 'function') renderPage();
  };
  window.adminRemoveClientTab = function (key, idx) {
    const cfg = window.adminCfgScrape();
    if (cfg.platformTabs[key]) cfg.platformTabs[key].splice(idx, 1);
    if (typeof renderPage === 'function') renderPage();
  };
  window.adminResetClientCfg = function () {
    const defs = clientCfgDefaults();
    if (!defs) { toast('默认配置尚未加载'); return; }
    if (!window.confirm('恢复为系统默认的平台选项（点击保存后才会下发到用户端），确定继续？')) return;
    window.ADMIN_CLIENT_CFG_DRAFT = JSON.parse(JSON.stringify(defs));
    if (typeof renderPage === 'function') renderPage();
  };
  window.adminReloadClientCfg = function () {
    window.ADMIN_CLIENT_CFG_DRAFT = null;
    Live.ensurePage('pr-platforms', true).then(() => { if (typeof renderPage === 'function') renderPage(); });
  };
  window.adminSaveClientCfg = async function () {
    const cfg = window.adminCfgScrape();
    const errors = [];
    Object.keys(cfg.platformTabs || {}).forEach(key => {
      const rows = (cfg.platformTabs[key] || []).filter(r => r && (r.value || r.label));
      const seen = {};
      rows.forEach((r, i) => {
        if (!r.value) { errors.push(`${key} 第 ${i + 1} 行缺少平台标识 value`); return; }
        if (seen[r.value]) errors.push(`${key} 平台标识重复：${r.value}`);
        seen[r.value] = true;
      });
      cfg.platformTabs[key] = rows;
    });
    (cfg.allowedMiniAppIds || []).forEach(id => {
      if (!/^wx[0-9a-fA-F]{16}$/.test(id)) errors.push('直跳小程序 AppID 格式不正确：' + id);
    });
    if (errors.length) { alert('保存失败：\n' + errors.join('\n')); return; }
    try {
      const res = await AdminAPI.saveClientConfig({ config: cfg });
      window.ADMIN_CLIENT_CFG_DRAFT = null;
      if (res && res.config) {
        if (!Live.data.clientConfig) Live.data.clientConfig = { config: res.config };
        else Live.data.clientConfig.config = res.config;
      }
      toast('用户端平台配置已保存，用户端刷新/重新进入后生效');
      if (typeof renderPage === 'function') renderPage();
    } catch (e) { alert('保存失败：' + ((e && e.message) || e)); }
  };
  RENDER['pr-platforms'] = () => {
    if (!Live.isReady('pr-platforms')) return loadingHtml('用户端频道与平台');
    const cfg = clientCfgCurrent();
    const meta = (Live.data.clientConfig && Live.data.clientConfig.scenes) || [];
    const metaMap = {};
    meta.forEach(m => { metaMap[m.key] = m; });
    const keys = clientCfgSceneKeys();
    const updatedAt = cfg.updatedAt ? dt(cfg.updatedAt) : '';
    const sceneCards = keys.map(key => {
      const name = (metaMap[key] && metaMap[key].name) || key;
      const tabs = (cfg.platformTabs && cfg.platformTabs[key]) || [];
      const show = !!(cfg.showPlatformTabs && cfg.showPlatformTabs[key]);
      const defVal = (cfg.defaultPlatform && cfg.defaultPlatform[key]) || '';
      const rowsHtml = tabs.map((t, i) => H.tr([
        `<label class="small"><input type="checkbox" id="cfg_tab_on_${escAttr(key)}_${i}" ${t.enabled !== false ? 'checked' : ''}> 启用</label>`,
        `<input class="input" id="cfg_tab_val_${escAttr(key)}_${i}" value="${escAttr(t.value || '')}" placeholder="如 拼多多 / 抖音" style="width:130px">`,
        `<input class="input" id="cfg_tab_label_${escAttr(key)}_${i}" value="${escAttr(t.label || '')}" placeholder="如 抖音电商 / 抖音团购" style="width:160px">`,
        `<input class="input" id="cfg_tab_color_${escAttr(key)}_${i}" value="${escAttr(t.color || '#374151')}" placeholder="#E1251B" style="width:110px">`,
        `<button class="btn sm ghost" onclick="adminRemoveClientTab('${escAttr(key)}', ${i})">删除</button>`
      ])).join('');
      const body = `
        <div class="form-grid">
          <div class="field"><label>平台选项条</label><label class="small"><input type="checkbox" id="cfg_show_${escAttr(key)}" ${show ? 'checked' : ''}> 在用户端该频道顶部展示平台选项</label><span class="hint">关闭后不显示平台切换条，按默认平台（若配置）或该场景全部平台展示</span></div>
          ${H.field('默认平台 value', `<input class="input" id="cfg_def_${escAttr(key)}" value="${escAttr(defVal)}" placeholder="留空则取第一个启用选项">`, '需与某个启用选项的 value 一致，例如 京东 / 美团 / 抖音')}
        </div>
        ${rowsHtml ? H.table(['启用', '平台标识 value（与商品 platform 对齐）', '显示名称 label', '主题色', '操作'], rowsHtml) : '<div class="small muted">当前未配置平台选项，点击下方按钮添加；保存后该场景白名单为空，用户端不展示商品。</div>'}
        <div class="mt8" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <button class="btn sm" onclick="adminAddClientTab('${escAttr(key)}')">+ 添加平台选项</button>
          <span class="small muted">启用的选项 = 用户端可见平台与商品白名单（禁用或删除后，该平台商品不再下发到用户端）</span>
        </div>`;
      return `<div style="margin-top:12px">${H.card(`${esc(name)} <span class="small muted">${esc(key)}</span>`, body, { plain: true })}</div>`;
    }).join('');
    const appIdsCard = H.card('额外允许直跳的用户端小程序 AppID（选填）', `
      <div class="field"><label>小程序 AppID 列表（每行或逗号分隔，格式 wx + 16 位十六进制）</label>
      <textarea class="input" id="cfg_allowed_appids" rows="4" style="width:100%;font-family:ui-monospace,Menlo,monospace" placeholder="wx0000000000000000">${esc((cfg.allowedMiniAppIds || []).join('\n'))}</textarea>
      <span class="hint">后续接入拼多多 / 抖音团购 / 抖音电商等新平台时，把需要直跳的目标小程序 AppID 填在这里，用户端会按服务端下发的白名单放行，无需重新发版</span></div>`, { plain: true });
    const bottomBtn = `<div class="mt8" style="display:flex;gap:10px;align-items:center;flex-wrap:wrap"><button class="btn primary" onclick="adminSaveClientCfg()">保存并下发用户端</button><span class="small muted">保存后用户端重新进入/刷新首页或目录同步即可生效，无需重新上传小程序</span></div>`;
    return H.head('用户端频道与平台', '中台统一配置小程序各频道的平台选项、默认平台与平台白名单；后续新增平台、商品或活动只需中台设置，无需重新上传用户端小程序', [
      `<button class="btn" onclick="adminReloadClientCfg()">刷新</button>`,
      `<button class="btn" onclick="adminResetClientCfg()">恢复默认</button>`,
      `<button class="btn primary" onclick="adminSaveClientCfg()">保存并下发用户端</button>`
    ]) +
      (Live.data.clientConfigError ? H.notice('加载配置失败：' + esc(Live.data.clientConfigError), 'orange') : '') +
      H.notice('真实接口：GET/PUT /api/admin/client-config，配置保存在 system_params.client_config，并通过 /api/home 与 /api/catalog/sync 的 clientConfig 下发到小程序。新增拼多多、抖音电商、抖音团购等：①在渠道管理连接渠道并同步商品；②在本页启用/添加对应平台选项；③保存。用户端重新进入或刷新即可看到新平台与商品，活动与商品由服务端目录动态驱动。', 'blue') +
      H.note(`平台标识 value 必须与商品 platform 对齐：抖音电商 / 抖音团购统一填「抖音」，通过显示名称 label 区分（如 抖音电商 / 抖音团购）；拼多多填「拼多多」。配置更新时间：${esc(updatedAt || '尚未保存过，当前为系统默认配置')}`) +
      appIdsCard +
      sceneCards +
      bottomBtn;
  };

  /* ===== 渠道池比较（真实 /api/admin/channel-pool，按场景+平台定时比较并推荐最优渠道） ===== */
  window.adminPoolScrape = function () {
    const st = Live.data.channelPool || {};
    const cfg = JSON.parse(JSON.stringify(st.config || {}));
    cfg.pools = cfg.pools || {};
    const defs = st.defs || [];
    const globalEl = document.getElementById('pool_global_enabled');
    if (globalEl) cfg.enabled = !!globalEl.checked;
    defs.forEach(d => {
      const enEl = document.getElementById(`pool_en_${d.key}`);
      const ivEl = document.getElementById(`pool_iv_${d.key}`);
      const chEl = document.getElementById(`pool_ch_${d.key}`);
      cfg.pools[d.key] = {
        enabled: enEl ? !!enEl.checked : d.enabled !== false,
        intervalMinutes: Number(ivEl && ivEl.value) || d.intervalMinutes,
        channels: chEl ? String(chEl.value || '').split(/[\s,，+;；]+/).map(s => s.trim().toLowerCase()).filter(Boolean) : (d.channels || []).map(c => c.key)
      };
    });
    return cfg;
  };
  window.adminSaveChannelPool = async function () {
    const cfg = window.adminPoolScrape();
    try {
      const res = await AdminAPI.saveChannelPool({ config: cfg });
      if (res && res.config && Live.data.channelPool) Live.data.channelPool.config = res.config;
      toast('渠道池设置已保存');
      await AdminLive.refresh();
    } catch (e) { alert('保存失败：' + ((e && e.message) || e)); }
  };
  window.adminRunChannelPool = async function (force) {
    try {
      toast(force ? '正在重新比较全部渠道池，请稍候…' : '正在运行到期渠道池比较…');
      const res = await AdminAPI.runChannelPoolCompare({ force: !!force });
      toast('比较完成：本轮 ' + (res.compared || 0) + ' 组，待接入/无数据 ' + (res.pending || 0) + ' 组');
      await AdminLive.refresh();
    } catch (e) { alert('比较失败：' + ((e && e.message) || e)); }
  };
  RENDER['ch-pool'] = () => {
    if (!Live.isReady('ch-pool')) return loadingHtml('渠道池比较');
    const st = Live.data.channelPool || { config: {}, defs: [], report: {} };
    const cfg = st.config || {};
    const reportPools = (st.report && st.report.pools) || {};
    const defs = st.defs || [];
    const rows = defs.map(d => {
      const rep = reportPools[d.key] || {};
      const poolChannels = (d.channels || []).map(c => `${c.connected ? '●' : '○'}${esc(c.name)}${c.connected ? '' : '（' + esc(c.status || 'pending') + '）'}`).join(' / ');
      let eligibleIdx = 0;
      const rank = (rep.channels || []).map((c) => {
        if (c.eligible === false) {
          const why = (c.excludedReasons || []).map(esc).join('；');
          return `<span class="muted">✕ ${esc(c.name)} 硬前置淘汰${why ? '：' + why : ''}</span>`;
        }
        eligibleIdx += 1;
        return `${eligibleIdx === 1 ? '★' : String(eligibleIdx)} ${esc(c.name)} ${c.score}分${c.validCount ? `（${c.validCount}品` : '（无数据'}${c.overlapGroups ? `，同款胜${c.winGroups}/${c.overlapGroups}` : ''}）`;
      }).join('<br>');
      const winnerHtml = rep.winner
        ? `${H.badge('推荐 ' + (rep.winnerName || rep.winner), 'ok')}<div class="small muted">综合 ${rep.winnerScore} 分</div>`
        : (rep.status === 'blocked' ? H.badge('前置淘汰', 'danger') : (rep.status === 'pending' ? H.badge('待接入', 'warn') : (rep.status ? H.badge('暂无供给', 'off') : '<span class="small muted">未比较</span>')));
      return H.tr([
        `<label><input type="checkbox" id="pool_en_${escAttr(d.key)}" ${d.enabled ? 'checked' : ''}> 启用</label><div class="small muted">${esc(d.key)}</div>`,
        `<span class="strong">${esc(d.name)}</span><div class="small muted">${esc(d.scene)}${d.platform ? ' · ' + esc(d.platform) : ''}</div>`,
        `<input class="input" id="pool_ch_${escAttr(d.key)}" value="${escAttr((d.channels || []).map(c => c.key).join(','))}" style="width:190px"><div class="small muted">${poolChannels}</div>`,
        `<input class="input" id="pool_iv_${escAttr(d.key)}" value="${d.intervalMinutes}" style="width:64px"> 分钟`,
        winnerHtml,
        `<div class="small">${rank || '<span class="muted">暂无比较数据</span>'}</div>`,
        `<span class="small muted">${rep.comparedAt ? dt(rep.comparedAt) : '—'}</span>`
      ]);
    }).join('');
    const historyRows = ((st.report && st.report.history) || []).slice().reverse().map(h => H.tr([
      dt(h.at), `${h.compared} 组`,
      (h.winners || []).slice(0, 8).map(w => `${esc(w.key)}：${w.winner ? esc(w.winner) : '-'}${w.status === 'pending' ? '(待接入)' : (w.status === 'blocked' ? '(前置淘汰)' : '')}`).join(' · ')
    ])).join('');
    const lastGenerated = st.report && st.report.generatedAt ? dt(st.report.generatedAt) : '';
    return H.head('渠道池比较', '按「功能场景 + 平台」定时抽样比较渠道池内各渠道的价格竞争力、净佣金、商品覆盖、同款胜率与稳定性，自动给出最优渠道推荐；评优前先做硬前置筛查：渠道必须已接入且可售、开通该场景、配置齐全、具备商品回传 + 转链/归因 + 订单回传完整链路、巡检健康，任一不满足直接淘汰且不产生 winner', [
      `<button class="btn" onclick="AdminLive.refresh()">刷新</button>`,
      `<button class="btn" onclick="adminSaveChannelPool()">保存设置</button>`,
      `<button class="btn" onclick="adminRunChannelPool(false)">运行到期比较</button>`,
      `<button class="btn primary" onclick="adminRunChannelPool(true)">全部重新比较</button>`
    ]) +
      H.notice('商品详情/搜索/推荐仍逐商品按「用户到手价低 → 券高 → 直连优先 → 同层净佣金高 → 更新鲜」自动选源；本页负责按周期做渠道级体检与主渠道推荐，两者口径一致。后台任务每 10 分钟检查一次，只执行已到期的池。默认周期：外卖/闪购 1 小时，团购/酒店（含飞猪/同程/携程 OTA 候选池）/门票 2 小时，电商 4 小时（唯品会 6 小时），电影/出行/寄件/软件/旅行 6 小时。评分权重：到手价 40%、净佣金 30%、覆盖 15%、同款胜率 10%、稳定性 5%；主渠道防抖：新渠道需便宜≥1% 或净佣金高≥5%（或综合分高≥12 分）才切换；切换后 6 小时冷却，冷却期内除便宜≥2% / 佣金高≥10% / 综合分高≥20 的显著优势外不重复切换。', 'blue') +
      H.card('渠道池与周期设置', `
        <div class="field"><label><input type="checkbox" id="pool_global_enabled" ${cfg.enabled !== false ? 'checked' : ''}> 启用渠道池定时比较</label>
        <span class="hint">定时任务按每个池自己的间隔到期比较，结果保存在中台并可在此查看；候选渠道可增删（逗号分隔渠道 key，仅已连接且状态正常的渠道参与比较）。</span></div>
        ${H.table(['启用', '渠道池', '候选渠道（可调整）', '比较间隔', '推荐最优渠道', '渠道排名 / 得分', '最近比较'], rows)}`, { plain: true, sub: lastGenerated ? '最近一轮比较：' + lastGenerated : '尚未运行比较' }) +
      H.card('比较记录（最近 10 轮）', historyRows ? H.table(['时间', '比较池数', '结果摘要'], historyRows) : '<div class="small muted">暂无比较记录，点击右上角「全部重新比较」立即生成。</div>', { plain: true });
  };

  /* ===== 渠道轮换与收益（各功能当前渠道 / 更换时间 / 轮换记录 / 分渠道订单 GMV 佣金） ===== */
  RENDER['ch-rotation'] = () => {
    if (!Live.isReady('ch-rotation')) return loadingHtml('渠道轮换与收益');
    const cr = Live.data.channelRotation || { pools: [], rotations: [], rotationCount: 0, profit: { rows: [], totals: {} }, featureState: { features: [], channels: [] } };
    const pf = cr.profit || { rows: [], totals: {}, note: '' };
    const rowsProfit = pf.rows || [];
    const totals = pf.totals || {};
    const pools = cr.pools || [];
    const rotations = cr.rotations || [];
    const features = (cr.featureState && cr.featureState.features) || [];
    const chList = (cr.featureState && cr.featureState.channels) || [];
    const chName = (k) => {
      if (!k) return '—';
      if (k === 'auto') return '自动（系统默认）';
      const c = chList.find(x => x.key === k);
      return (c && c.name) || k;
    };
    const F = window.ADMIN_F || {};
    const curPreset = F.rotationPreset || '30d';
    const presetOpts = [['today', '今日'], ['7d', '近7天'], ['30d', '近30天'], ['month', '本月'], ['all', '全部'], ['custom', '自定义']]
      .map(([k, l]) => `<option value="${k}" ${curPreset === k ? 'selected' : ''}>${l}</option>`).join('');
    const startVal = curPreset === 'all' ? '' : chProfitDateInput(pf.start);
    const endVal = curPreset === 'all' ? '' : chProfitDateInput(pf.end);
    const statusLabel = { compared: ['多渠道比较', 'ok'], single: ['单渠道供给', 'info'], pending: ['待接入', 'warn'], blocked: ['前置淘汰', 'danger'], empty: ['暂无供给', 'off'], error: ['比较失败', 'danger'], never: ['未比较', 'off'] };
    const kindLabel = { initial: ['首次确定', 'ok'], switch: ['更换渠道', 'warn'], cleared: ['清空 / 回落', 'off'] };
    const triggerLabel = { auto: '自动比较', manual: '人工调整', baseline: '初始化' };
    const poolRows = pools.map(p => {
      const st = statusLabel[p.status] || [p.status || '未比较', 'off'];
      const lc = p.lastChange;
      let lastHtml = '<span class="small muted">—</span>';
      if (lc) {
        if (lc.kind === 'cleared') lastHtml = `${dt(lc.at)}<div class="small">${esc(lc.fromName || lc.fromChannel || '—')} → <span class="muted">暂无渠道</span></div>`;
        else if (lc.kind === 'initial') lastHtml = `${dt(lc.at)}<div class="small">首次确定为 <span class="strong">${esc(lc.toName || lc.toChannel)}</span></div>`;
        else lastHtml = `${dt(lc.at)}<div class="small">${esc(lc.fromName || lc.fromChannel || '—')} → <span class="strong">${esc(lc.toName || lc.toChannel)}</span></div>`;
        if (lc.trigger === 'baseline') lastHtml += '<div class="small muted">初始化基线</div>';
      } else if (p.comparedAt && p.winner) {
        lastHtml = `${dt(p.comparedAt)}<div class="small muted">首次比较确定</div>`;
      }
      const rankHtml = (p.ranking || []).length
        ? (p.ranking || []).map((c, i) => `${i === 0 ? '★' : String(i + 1)} ${esc(c.name)} ${c.score}分${c.validCount ? `（${c.validCount}品）` : '（无数据）'}`).join('<br>')
        : ((p.candidates || []).map(c => `${c.connected ? '●' : '○'}${esc(c.name)}${c.connected ? '' : '（' + esc(c.status || 'pending') + '）'}`).join(' / ') || '<span class="muted">暂无候选</span>');
      const winnerHtml = p.winner
        ? `${H.badge('当前 ' + (p.winnerName || p.winner), 'ok')}<div class="small muted">综合 ${p.winnerScore} 分${p.comparedAt ? ' · ' + dt(p.comparedAt) : ''}</div>`
        : `${H.badge(st[0], st[1])}`;
      return H.tr([
        `<span class="strong">${esc(p.name)}</span><div class="small muted">${esc(p.key)}${p.scene ? ' · ' + esc(p.scene) : ''}${p.platform ? ' · ' + esc(p.platform) : ''}</div>`,
        winnerHtml,
        lastHtml,
        `<div class="small">${rankHtml}</div>`,
        `<span class="small muted">${p.comparedAt ? dt(p.comparedAt) : '—'}</span>`
      ]);
    });
    const rotRows = rotations.length ? rotations.map(e => {
      const kl = kindLabel[e.kind] || [e.kind || '变更', 'info'];
      const fromTxt = e.fromChannel ? esc(e.fromName || e.fromChannel) : '<span class="muted">—</span>';
      const toTxt = e.toChannel ? `<span class="strong">${esc(e.toName || e.toChannel)}</span>` : '<span class="muted">暂无</span>';
      const scoreTxt = e.scores && (e.scores.from != null || e.scores.to != null)
        ? `<div class="small muted">得分 ${e.scores.from != null ? e.scores.from : '—'} → ${e.scores.to != null ? e.scores.to : '—'}</div>` : '';
      return H.tr([
        dt(e.at),
        e.targetType === 'feature' ? H.badge('功能分配', 'info') : H.badge('渠道池', 'ok'),
        `<span class="strong">${esc(e.targetName || e.targetKey)}</span><div class="small muted">${esc(e.targetKey)}${e.scene ? ' · ' + esc(e.scene) : ''}${e.platform ? ' · ' + esc(e.platform) : ''}</div>`,
        `${fromTxt} → ${toTxt}${scoreTxt}`,
        H.badge(kl[0], kl[1]),
        `<span class="small">${esc(triggerLabel[e.trigger] || e.trigger)}</span><div class="small muted">${esc(e.actorName || '')}</div>`,
        `<span class="small">${esc(e.reason || '')}</span>`
      ]);
    }) : [];
    const profitRows = rowsProfit.length ? rowsProfit.map(r => H.tr([
      `<span class="strong">${esc(r.channelFullName || r.channelName || r.channelKey)}</span><div class="small muted">${esc(r.channelKey)}</div>`,
      `<span class="strong">${r.validOrders || 0}</span> / ${r.orders || 0}${r.refundedOrders ? `<div class="small muted">退款 ${r.refundedOrders}</div>` : ''}`,
      yuan(r.gmvYuan),
      yuan(r.cGrossYuan),
      `<span class="strong">${yuan(r.netCYuan)}</span>`,
      yuan(r.platformProfitYuan)
    ])) : [H.tr(['<span class="small muted">所选时间段暂无订单数据</span>', '', '', '', '', ''])];
    const totalRow = rowsProfit.length ? `<tr style="font-weight:700;background:#f8fafc">${[
      '全部渠道合计',
      `${totals.validOrders || 0} / ${totals.orders || 0}`,
      yuan(totals.gmvYuan),
      yuan(totals.cGrossYuan),
      yuan(totals.netCYuan),
      yuan(totals.platformProfitYuan)
    ].map(c => `<td>${c}</td>`).join('')}</tr>` : '';
    const featureRows = features.map(f => H.tr([
      `<span class="strong">${esc(f.name)}</span><div class="small muted">${esc(f.key)}</div>`,
      `<span class="small">${esc(chName(f.channelKey || f.defaultChannel || 'auto'))}</span>`,
      f.fallback !== false ? H.badge('自动回落', 'ok') : H.badge('不回落', 'warn'),
      f.updatedAt ? `<span class="small muted">${dt(f.updatedAt)}</span>` : '<span class="small muted">默认</span>'
    ]));
    const winnerCount = pools.filter(p => p.winner).length;
    return H.head('渠道轮换与收益', '按功能（场景 + 平台）展示当前主渠道、最近更换时间与轮换变更记录；同时汇总各渠道产生的订单数、GMV 与佣金收益', [
      `<button class="btn" onclick="AdminLive.refresh()">刷新</button>`,
      `<button class="btn primary" onclick="adminRunChannelPool(true)">立即比较并更新渠道</button>`
    ]) +
      H.notice('主渠道由「渠道池比较」定时产出：首次接入、得分更优或候选渠道均不可用时自动写入轮换记录；在「功能渠道分配」人工切换优先渠道也会记录到这里。订单 / GMV / 佣金按所选时间范围统计，佣金含毛佣金与净佣金C（渠道总收益）。', 'blue') +
      H.kpis([
        ['当前有主渠道的功能', winnerCount + ' / ' + pools.length, '来自最近一轮渠道池比较'],
        ['累计轮换记录', cr.rotationCount || rotations.length, '含首次确定 / 更换 / 清空 / 人工调整'],
        ['区间有效订单', totals.validOrders || 0, '退款 / 冲正不计入'],
        ['区间 GMV', yuan(totals.gmvYuan), '有效订单实付金额'],
        ['区间净佣金C', yuan(totals.netCYuan), '毛佣金 ' + yuan(totals.cGrossYuan)]
      ]) +
      H.card('各功能当前主渠道与更换时间', pools.length ? H.table(['功能（场景 + 平台）', '当前主渠道', '上次更换时间 / 变更', '候选渠道与最新排名', '最近比较'], poolRows) : '<div class="small muted">暂无渠道池配置</div>', { plain: true, sub: cr.poolReportGeneratedAt ? '最近一轮渠道池比较：' + dt(cr.poolReportGeneratedAt) : '尚未运行渠道池比较；点击右上角「立即比较并更新渠道」生成' }) +
      H.card('渠道轮换变更记录', rotRows.length ? H.table(['时间', '类型', '功能 / 渠道池', '渠道变更', '变更类型', '来源 / 操作人', '说明'], rotRows) : '<div class="small muted">暂无轮换记录，渠道池比较完成后会自动记录。</div>', { plain: true, sub: '最近 ' + Math.min(200, rotations.length) + ' 条 · 共 ' + (cr.rotationCount || rotations.length) + ' 条' }) +
      H.card('分渠道订单 / GMV / 佣金', `<div class="filters" style="margin-bottom:10px">
          <select class="select" data-no-table-filter="1" style="width:120px" onchange="adminChannelRotationPreset(this.value)">${presetOpts}</select>
          <input class="input" data-no-table-filter="1" type="date" id="chRotStart" style="width:150px" value="${escAttr(startVal)}">
          <span class="small muted">至</span>
          <input class="input" data-no-table-filter="1" type="date" id="chRotEnd" style="width:150px" value="${escAttr(endVal)}">
          <button class="btn primary" onclick="adminChannelRotationApply()">查询</button>
          <button class="btn ghost" onclick="adminChannelRotationPreset('30d')">重置</button>
          <span class="spacer"></span>
          <span class="small muted">${esc(pf.startText || '')} ~ ${esc(pf.endText || '')}</span>
        </div>` +
        H.table(['渠道', '有效订单 / 总订单', 'GMV', '毛佣金', '净佣金C（渠道收益）', '平台净收益'], rowsProfit.length ? [...profitRows, totalRow] : profitRows) +
        (pf.note ? `<div class="small muted" style="padding:8px 12px 0">${esc(pf.note)}</div>` : ''),
        { plain: true, sub: '按所选时间段统计 · 共 ' + rowsProfit.length + ' 个渠道' }) +
      H.card('功能级人工优先渠道（只读）', featureRows.length ? H.table(['功能', '当前人工优先渠道', '回落策略', '最近修改'], featureRows) : '<div class="small muted">暂无人工优先渠道配置</div>', { plain: true, right: `<button class="btn sm" onclick="go('ch-assign')">去功能渠道分配调整</button>`, sub: '自动 = 系统默认（直连优先、缺失走聚合）；人工切换会记入上方轮换记录' });
  };

  /* ===== 已取消双人复核：保留空实现兼容旧按钮调用 ===== */
  window.adminGrantPreset = function () { toast('当前操作无需复核，直接保存即可'); };
  window.adminOpenReviewGrant = function () { toast('当前操作无需复核，直接操作即可'); };

  /* ===== 清除原型页残留演示数据：未接入真实接口的旧页面统一显示空态 ===== */
  try {
    Object.keys(RENDER).forEach(k => {
      if (LIVE_PAGES.includes(k)) return;
      const meta = (typeof pageMeta === 'function' && pageMeta(k)) || { page: ['', k] };
      RENDER[k] = () => H.head(meta.page[1] || k, '该页面原型演示数据已清除，真实接口待接入') +
        H.card('', '<div class="notice blue">当前运营中台仅展示真实接口数据；此页面暂无真实数据来源，已移除全部演示内容。</div>' +
        `<button class="btn" style="margin-top:10px" onclick="go('dash-home','m01')">返回工作台</button>`);
    });
  } catch (e) {}

  /* ===== 顶部待办徽标使用真实数据 ===== */
  window.updateTodoChip = function () {
    const el = document.getElementById('todoChip');
    if (!el) return;
    const t = (Live.data.dashboard && Live.data.dashboard.todos) || {};
    const count = (Number(t.pendingWithdrawalCount) || 0) + (Number(t.suspendedOrders) || 0) + (Number(t.openTickets) || 0);
    el.textContent = count > 0 ? `待办 ${count} 笔` : '暂无待办';
    el.style.opacity = count > 0 ? '' : '.62';
    el.onclick = () => go('wd-review', 'm07');
  };

  /* ===== 启动：真实会话校验 + 数据拉取 ===== */
  window.addEventListener('DOMContentLoaded', () => {
    if (!window.AdminAPI) return;
    AdminAPI._onUnauthorized = () => { if (typeof adminLogoutConfirm === 'function' && AAuth) adminLogoutConfirm(); };
    if (!AAuth) return;
    AdminAPI.me().then((meRes) => {
      const u = AdminAPI.user || {};
      AAuth = Object.assign({}, AAuth, { account: u.username || AAuth.account, name: u.name || AAuth.name, role: u.role || AAuth.role });
      try { localStorage.setItem(AUTH_KEY, JSON.stringify(AAuth)); } catch (e) {}
      syncAuthUI();
      if (window.AdminExt && AdminExt.onAuth) AdminExt.onAuth(meRes || { user: u });
      const cur = (typeof activePage !== 'undefined' && activePage) || 'dash-home';
      return Live.ensurePage(cur).then(() => { if (typeof renderPage === 'function') renderPage(); });
    }).catch(e => {
      if (e && e.status === 401) {
        try { localStorage.removeItem(AUTH_KEY); } catch (er) {}
        AAuth = null;
        document.documentElement.classList.add('no-auth');
        const errEl = document.getElementById('loginError');
        if (errEl) { errEl.textContent = '登录已过期，请重新登录'; errEl.style.display = 'block'; }
      } else {
        toast((e && e.message) || '服务端连接失败，请确认 cps-server 已启动');
      }
    });
  });
})();
