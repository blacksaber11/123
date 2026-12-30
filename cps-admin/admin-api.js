/* 管理端真实 API 客户端：会话 Cookie/Bearer + CSRF HMAC 签名 */
(function () {
  'use strict';
  const BASE_KEY = 'cps_admin_api_base';
  const TOKEN_KEY = 'cps_admin_api_token';

  function defaultBase() {
    try {
      const qs = new URLSearchParams(location.search);
      const fromQuery = qs.get('api');
      if (fromQuery) return fromQuery.replace(/\/+$/, '');
      const saved = localStorage.getItem(BASE_KEY);
      if (saved) return saved.replace(/\/+$/, '');
    } catch (e) {}
    if (location.protocol === 'http:' || location.protocol === 'https:') {
      if (location.port === '3100') return location.origin;
      const host = location.hostname || '127.0.0.1';
      // 部署在正式域名同源路径（如 https://sljh.qining.xin/admin/）时直接走同源 /api
      if (host !== '127.0.0.1' && host !== 'localhost') return location.origin;
      return location.protocol + '//' + host + ':3100';
    }
    return 'http://127.0.0.1:3100';
  }

  const enc = new TextEncoder();
  function toHex(buf) { return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join(''); }
  async function sha256Hex(text) {
    if (window.crypto && crypto.subtle) return toHex(await crypto.subtle.digest('SHA-256', enc.encode(text)));
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return ('00000000' + h.toString(16)).slice(-8).repeat(8);
  }
  async function hmacHex(secret, message) {
    if (window.crypto && crypto.subtle) {
      const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      return toHex(await crypto.subtle.sign('HMAC', key, enc.encode(message)));
    }
    return sha256Hex(secret + '\n' + message);
  }
  function nonce() {
    if (window.crypto && crypto.getRandomValues) {
      const b = new Uint8Array(12); crypto.getRandomValues(b); return toHex(b);
    }
    return Math.random().toString(36).slice(2) + Date.now().toString(36);
  }

  const API = {
    base: defaultBase(),
    token: '',
    csrfToken: '',
    user: null,
    online: null,
    _authHandler: null,
    setBase(b) {
      this.base = String(b || '').replace(/\/+$/, '') || defaultBase();
      try { localStorage.setItem(BASE_KEY, this.base); } catch (e) {}
    },
    restore() {
      try { this.token = sessionStorage.getItem(TOKEN_KEY) || ''; } catch (e) { this.token = ''; }
    },
    _saveAuth(res) {
      this.csrfToken = res.csrfToken || this.csrfToken || '';
      this.user = res.user || this.user || null;
      if (res.token) {
        this.token = res.token;
        try { sessionStorage.setItem(TOKEN_KEY, res.token); } catch (e) {}
      }
      this.online = true;
      try { localStorage.setItem('cps_admin_api_base', this.base); } catch (e) {}
      if (this._authHandler && this.user) this._authHandler(this.user, res.expiresAt || null);
    },
    clear() {
      this.token = ''; this.csrfToken = ''; this.user = null;
      try { sessionStorage.removeItem(TOKEN_KEY); } catch (e) {}
    },
    async request(method, path, body, opts = {}) {
      const m = String(method || 'GET').toUpperCase();
      const pathname = path.split('?')[0];
      const raw = body !== undefined && body !== null ? JSON.stringify(body) : '';
      const headers = { Accept: 'application/json' };
      if (raw) headers['Content-Type'] = 'application/json';
      if (this.token) headers.Authorization = 'Bearer ' + this.token;
      const isWrite = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(m);
      if (isWrite && opts.signed !== false && this.csrfToken) {
        const ts = String(Date.now());
        const nc = nonce();
        const bodyHash = await sha256Hex(raw || '');
        const message = [m, pathname, ts, nc, bodyHash].join('\n');
        const sig = await hmacHex(this.csrfToken, message);
        headers['X-Csrf-Token'] = this.csrfToken.slice(0, 64);
        headers['X-Timestamp'] = ts;
        headers['X-Nonce'] = nc;
        headers['X-Signature'] = sig;
      }
      let res;
      try {
        res = await fetch(this.base + path, { method: m, headers, body: raw || undefined, credentials: 'include' });
        this.online = true;
      } catch (e) {
        this.online = false;
        const err = new Error('无法连接服务端（' + this.base + '），请确认 cps-server 已启动');
        err.network = true; throw err;
      }
      let json = null;
      const text = await res.text();
      try { json = text ? JSON.parse(text) : null; } catch (e) {}
      if (!res.ok) {
        if (res.status === 401 && this._onUnauthorized) this._onUnauthorized();
        const err = new Error((json && (json.message || json.error)) || ('请求失败 HTTP ' + res.status));
        err.status = res.status; err.code = json && json.code; throw err;
      }
      return json;
    },
    async login(username, password) {
      const res = await this.request('POST', '/api/admin/auth/login', { username, password }, { signed: false });
      this._saveAuth(res);
      return res;
    },
    async logout() {
      try { await this.request('POST', '/api/admin/auth/logout', {}); } catch (e) {}
      this.clear();
    },
    async me() {
      const res = await this.request('GET', '/api/admin/auth/me');
      this._saveAuth(res);
      return res;
    },
    /* 双人复核授权 */
    reviewGrant(action, target, ttlSec) {
      return this.request('POST', '/api/admin/review-grants', { action, target, ttlSec: ttlSec || 600 });
    },
    /* 渠道 */
    dashboard() { return this.request('GET', '/api/admin/dashboard'); },
    reportsOverview(days) { return this.request('GET', '/api/admin/reports/overview?days=' + (Number(days) || 7)); },
    reportsInsights(days) { return this.request('GET', '/api/admin/reports/insights?days=' + (Number(days) || 7)); },
    reportsChannels(query) { const q = query ? '?' + new URLSearchParams(query).toString() : ''; return this.request('GET', '/api/admin/reports/channels' + q); },
    reportsRealtimeCommission(days) { return this.request('GET', '/api/admin/reports/realtime-commission?days=' + (days === 0 || days === 'all' ? 0 : (Number(days) || 1)) + '&_t=' + Date.now()); },
    reportsChannelProfit(query) { const p = Object.assign({}, query || {}); if (p.preset) delete p.preset; p._t = Date.now(); return this.request('GET', '/api/admin/reports/channel-profit?' + new URLSearchParams(p).toString()); },
    reportsPromoters() { return this.request('GET', '/api/admin/reports/promoters'); },
    users(query) { return this.request('GET', '/api/admin/users?' + new URLSearchParams(query || {}).toString()); },
    userCityMap() { return this.request('GET', '/api/admin/users/city-map?t=' + Date.now()); },
    getUser(id) { return this.request('GET', '/api/admin/users/' + encodeURIComponent(id)); },
    userTeamReport(id, query) { const q = new URLSearchParams(Object.entries(query || {}).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString(); return this.request('GET', '/api/admin/users/' + encodeURIComponent(id) + '/team-report' + (q ? '?' + q : '')); },
    setUserRisk(id, payload) { return this.request('POST', '/api/admin/users/' + encodeURIComponent(id) + '/risk', payload || {}); },
    promoters(query) { return this.request('GET', '/api/admin/promoters?' + new URLSearchParams(query || {}).toString()); },
    setPromoterLevel(userId, payload) { return this.request('POST', '/api/admin/promoters/' + encodeURIComponent(userId) + '/level', payload || {}); },
    setUserCommissionOverride(userId, payload) { return this.request('POST', '/api/admin/promoters/' + encodeURIComponent(userId) + '/commission-override', payload || {}); },
    leaders() { return this.request('GET', '/api/admin/leaders'); },
    grantLeader(userId, payload) { return this.request('POST', '/api/admin/leaders/' + encodeURIComponent(userId) + '/grant', payload || {}); },
    invites() { return this.request('GET', '/api/admin/invites'); },
    tickets(params) { const q = new URLSearchParams(Object.entries(params || {}).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString(); return this.request('GET', '/api/admin/tickets' + (q ? '?' + q : '')); },
    replyTicket(id, payload) { return this.request('POST', '/api/admin/tickets/' + encodeURIComponent(id) + '/reply', payload || {}); },
    auditLogs(params) { const q = new URLSearchParams(Object.entries(params || {}).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString(); return this.request('GET', '/api/admin/audit-logs' + (q ? '?' + q : '')); },
    alerts(params) { const q = new URLSearchParams(Object.entries(params || {}).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString(); return this.request('GET', '/api/admin/alerts' + (q ? '?' + q : '')); },
    resolveAlert(id, payload) { return this.request('POST', '/api/admin/alerts/' + encodeURIComponent(id) + '/resolve', payload || {}); },
    channels() { return this.request('GET', '/api/admin/channels'); },
    saveChannel(key, payload) { return this.request('PUT', '/api/admin/channels/' + encodeURIComponent(key), payload); },
    testChannel(key) { return this.request('POST', '/api/admin/channels/' + encodeURIComponent(key) + '/test', {}); },
    channelTests() { return this.request('GET', '/api/admin/channel-tests?pageSize=50'); },
    syncTasks() { return this.request('GET', '/api/admin/sync-tasks'); },
    triggerSync(key) { return this.request('POST', '/api/admin/sync-tasks/' + encodeURIComponent(key) + '/run', {}); },
    /* 用户端频道与平台配置（动态下发，新增平台/选项无需重发小程序） */
    clientConfig() { return this.request('GET', '/api/admin/client-config'); },
    saveClientConfig(payload) { return this.request('PUT', '/api/admin/client-config', payload); },
    /* 渠道活动（CPS 政策） */
    channelCampaigns(query) { const q = new URLSearchParams(Object.entries(query || {}).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString(); return this.request('GET', '/api/admin/channel-campaigns' + (q ? '?' + q : '')); },
    createCampaign(payload) { return this.request('POST', '/api/admin/channel-campaigns', payload); },
    updateCampaign(id, payload) { return this.request('PUT', '/api/admin/channel-campaigns/' + encodeURIComponent(id), payload); },
    deleteCampaign(id) { return this.request('DELETE', '/api/admin/channel-campaigns/' + encodeURIComponent(id)); },
    verifyCampaign(id) { return this.request('POST', '/api/admin/channel-campaigns/' + encodeURIComponent(id) + '/verify', {}); },
    /* 活动中心（CPS 平台活动） */
    activities(query) { const q = new URLSearchParams(Object.entries(query || {}).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString(); return this.request('GET', '/api/admin/activities' + (q ? '?' + q : '')); },
    saveActivity(payload) { return this.request('POST', '/api/admin/activities', payload); },
    syncActivities() { return this.request('POST', '/api/admin/activities/sync', {}); },
    maintainActivities(payload) { return this.request('POST', '/api/admin/activities/maintain', payload || {}); },
    activityLink(id) { return this.request('POST', '/api/admin/activities/' + encodeURIComponent(id) + '/link', {}); },
    setActivityStatus(id, payload) { return this.request('POST', '/api/admin/activities/' + encodeURIComponent(id) + '/status', payload || {}); },
    setActivityDisplay(id, payload) { return this.request('POST', '/api/admin/activities/' + encodeURIComponent(id) + '/display', payload || {}); },
    /* 功能渠道分配 */
    featureChannels() { return this.request('GET', '/api/admin/feature-channels'); },
    saveFeatureChannel(key, payload) { return this.request('PUT', '/api/admin/feature-channels/' + encodeURIComponent(key), payload); },
    channelPool() { return this.request('GET', '/api/admin/channel-pool'); },
    saveChannelPool(payload) { return this.request('PUT', '/api/admin/channel-pool', payload); },
    runChannelPoolCompare(payload) { return this.request('POST', '/api/admin/channel-pool/compare', payload || {}); },
    channelRotation(query) { const p = Object.assign({}, query || {}); if (p.preset) delete p.preset; p._t = Date.now(); return this.request('GET', '/api/admin/channel-rotation?' + new URLSearchParams(p).toString()); },
    /* 渠道变动巡检 / 风险修复 */
    watchConfig() { return this.request('GET', '/api/admin/channel-watch/config'); },
    saveWatchConfig(payload) { return this.request('PUT', '/api/admin/channel-watch/config', payload); },
    watchStatus() { return this.request('GET', '/api/admin/channel-watch/status'); },
    watchChanges(query) { const q = new URLSearchParams(Object.entries(query || {}).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString(); return this.request('GET', '/api/admin/channel-watch/changes' + (q ? '?' + q : '')); },
    runWatch() { return this.request('POST', '/api/admin/channel-watch/run', {}); },
    resolveChange(id) { return this.request('POST', '/api/admin/channel-watch/changes/' + encodeURIComponent(id) + '/resolve', {}); },
    /* 分润 / 等级配置 */
    commissionConfig() { return this.request('GET', '/api/admin/configs/commission'); },
    publishCommissionConfig(payload) { return this.request('PUT', '/api/admin/configs/commission', payload); },
    promoterLevels() { return this.request('GET', '/api/admin/configs/promoter-levels'); },
    publishPromoterLevels(payload) { return this.request('PUT', '/api/admin/configs/promoter-levels', payload); },
    configVersions(key) { const q = key ? '?' + new URLSearchParams({ key }).toString() : ''; return this.request('GET', '/api/admin/configs/versions' + q); },
    rollbackConfig(payload) { return this.request('POST', '/api/admin/configs/rollback', payload); },
    /* 商品 */
    products(query) { return this.request('GET', '/api/admin/products?' + new URLSearchParams(query || {}).toString()); },
    createProduct(payload) { return this.request('POST', '/api/admin/products', payload); },
    updateProduct(id, payload) { return this.request('PUT', '/api/admin/products/' + encodeURIComponent(id), payload); },
    /* 订单 */
    orders(query) { return this.request('GET', '/api/admin/orders?' + new URLSearchParams(query || {}).toString()); },
    orderRecoveryPending(params) { const q = new URLSearchParams(Object.entries(params || {}).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString(); return this.request('GET', '/api/admin/order-recovery/pending' + (q ? '?' + q : '')); },
    orderRecoveryCandidates(id) { return this.request('GET', '/api/admin/order-recovery/' + encodeURIComponent(id) + '/candidates'); },
    orderRecoveryRetry(id, payload) { return this.request('POST', '/api/admin/order-recovery/' + encodeURIComponent(id) + '/retry', payload || {}); },
    orderRecoveryLookup(payload) { return this.request('POST', '/api/admin/order-recovery/lookup', payload || {}); },
    orderRecoveryResync(payload) { return this.request('POST', '/api/admin/order-recovery/resync', payload || {}); },
    order(id) { return this.request('GET', '/api/admin/orders/' + encodeURIComponent(id)); },
    refundOrder(id, payload) { return this.request('POST', '/api/admin/orders/' + encodeURIComponent(id) + '/refund', payload); },
    confirmChannelReceipt(id, payload) { return this.request('POST', '/api/admin/orders/' + encodeURIComponent(id) + '/channel-receipt', payload); },
    settleOrder(id, payload) { return this.request('POST', '/api/admin/orders/' + encodeURIComponent(id) + '/settle', payload); },
    resumeOrder(id, payload) { return this.request('POST', '/api/admin/orders/' + encodeURIComponent(id) + '/resume', payload); },
    /* 提现 */
    withdrawals(query) { return this.request('GET', '/api/admin/withdrawals?' + new URLSearchParams(query || {}).toString()); },
    approveWithdraw(id, payload) { return this.request('POST', '/api/admin/withdrawals/' + encodeURIComponent(id) + '/approve', payload || {}); },
    rejectWithdraw(id, payload) { return this.request('POST', '/api/admin/withdrawals/' + encodeURIComponent(id) + '/reject', payload || {}); },
    payWithdraw(id, payload) { return this.request('POST', '/api/admin/withdrawals/' + encodeURIComponent(id) + '/pay', payload || {}); },
    /* 本人改密 */
    changePassword(payload) { return this.request('POST', '/api/admin/me/password', payload || {}); },
    /* 角色与等级配置 */
    tierPlans() { return this.request('GET', '/api/admin/tier-plans'); },
    saveTierPlan(key, payload) { return this.request('PUT', '/api/admin/tier-plans/' + encodeURIComponent(key), payload || {}); },
    tierPlanVersions(key) { return this.request('GET', '/api/admin/tier-plans/' + encodeURIComponent(key) + '/versions'); },
    tierPaymentInfo() { return this.request('GET', '/api/admin/tier-payment-info'); },
    saveTierPaymentInfo(payload) { return this.request('PUT', '/api/admin/tier-payment-info', payload || {}); },
    recruitContent() { return this.request('GET', '/api/admin/recruit-content'); },
    saveRecruitContent(payload) { return this.request('PUT', '/api/admin/recruit-content', payload || {}); },
    /* 角色申请审核 */
    tierApplications(query) { const q = new URLSearchParams(Object.entries(query || {}).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString(); return this.request('GET', '/api/admin/tier-applications' + (q ? '?' + q : '')); },
    tierApplicationSummary() { return this.request('GET', '/api/admin/tier-applications/summary'); },
    tierApplication(id) { return this.request('GET', '/api/admin/tier-applications/' + encodeURIComponent(id)); },
    reviewApplication(id, payload) { return this.request('POST', '/api/admin/tier-applications/' + encodeURIComponent(id) + '/review', payload || {}); },
    /* 城市代理与区域经营 */
    regionAgents(query) { const q = new URLSearchParams(Object.entries(query || {}).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString(); return this.request('GET', '/api/admin/region-agents' + (q ? '?' + q : '')); },
    grantRegionAgent(userId, payload) { return this.request('POST', '/api/admin/region-agents/grant', Object.assign({}, payload || {}, { userId })); },
    renewRegionAgent(id, payload) { return this.request('POST', '/api/admin/region-agents/' + encodeURIComponent(id) + '/renew', payload || {}); },
    revokeRegionAgent(id, payload) { return this.request('POST', '/api/admin/region-agents/' + encodeURIComponent(id) + '/revoke', payload || {}); },
    regionOverview(query) { const q = new URLSearchParams(Object.entries(query || {}).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString(); return this.request('GET', '/api/admin/region-overview' + (q ? '?' + q : '')); },
    /* 员工报备与管理 */
    employeeReports(query) { const q = new URLSearchParams(Object.entries(query || {}).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString(); return this.request('GET', '/api/admin/employee-reports' + (q ? '?' + q : '')); },
    reviewEmployeeReports(payload) { return this.request('POST', '/api/admin/employee-reports/review', payload || {}); },
    employeePolicy() { return this.request('GET', '/api/admin/employee-policy'); },
    saveEmployeePolicy(payload) { return this.request('PUT', '/api/admin/employee-policy', payload || {}); },
    employees(query) { const q = new URLSearchParams(Object.entries(query || {}).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString(); return this.request('GET', '/api/admin/employees' + (q ? '?' + q : '')); },
    uploadEmployees(payload) { return this.request('POST', '/api/admin/employees/upload', payload || {}); },
    deleteEmployee(id, payload) { return this.request('POST', '/api/admin/employees/' + encodeURIComponent(id) + '/delete', payload || {}); },
    unbindEmployee(id, payload) { return this.request('POST', '/api/admin/employees/' + encodeURIComponent(id) + '/unbind', payload || {}); },
    transferEmployee(id, payload) { return this.request('POST', '/api/admin/employees/' + encodeURIComponent(id) + '/transfer', payload || {}); },
    employeeChangeRequests(query) { const q = new URLSearchParams(Object.entries(query || {}).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString(); return this.request('GET', '/api/admin/employee-change-requests' + (q ? '?' + q : '')); },
    reviewEmployeeChangeRequest(id, payload) { return this.request('POST', '/api/admin/employee-change-requests/' + encodeURIComponent(id) + '/review', payload || {}); },
    orgTargets() { return this.request('GET', '/api/admin/org-targets'); },
    /* 账号管理 */
    partners(query) { const q = new URLSearchParams(Object.entries(query || {}).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString(); return this.request('GET', '/api/admin/partners' + (q ? '?' + q : '')); },
    partnerCandidates(query) { const q = new URLSearchParams(Object.entries(query || {}).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString(); return this.request('GET', '/api/admin/partners/candidates' + (q ? '?' + q : '')); },
    createPartner(payload) { return this.request('POST', '/api/admin/partners', payload || {}); },
    accounts(query) { const q = new URLSearchParams(Object.entries(query || {}).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString(); return this.request('GET', '/api/admin/accounts' + (q ? '?' + q : '')); },
    createAccount(payload) { return this.request('POST', '/api/admin/accounts', payload || {}); },
    resetAccountPassword(id, payload) { return this.request('POST', '/api/admin/accounts/' + encodeURIComponent(id) + '/reset-password', payload || {}); },
    setAccountStatus(id, payload) { return this.request('POST', '/api/admin/accounts/' + encodeURIComponent(id) + '/status', payload || {}); },
    testAccountLogin(id) { return this.request('POST', '/api/admin/accounts/' + encodeURIComponent(id) + '/test-login', {}); },
    accountSessions(id) { return this.request('GET', '/api/admin/accounts/' + encodeURIComponent(id) + '/sessions'); }
  };

  API.restore();
  window.AdminAPI = API;

  /* 合作伙伴管理端接口（Cookie 会话 cps_partner_sid，接口独立 /api/partner/*） */
  const PARTNER_TOKEN_KEY = 'cps_partner_api_token';
  const PartnerAPI = Object.create(API);
  PartnerAPI.token = '';
  PartnerAPI.csrfToken = '';
  PartnerAPI.user = null;
  PartnerAPI.restore = function () {
    try { this.token = sessionStorage.getItem(PARTNER_TOKEN_KEY) || ''; } catch (e) { this.token = ''; }
  };
  PartnerAPI._saveAuth = function (res) {
    this.csrfToken = res.csrfToken || this.csrfToken || '';
    this.user = res.user || this.user || null;
    if (res.token) {
      this.token = res.token;
      try { sessionStorage.setItem(PARTNER_TOKEN_KEY, res.token); } catch (e) {}
    }
    if (this._authHandler && this.user) this._authHandler(this.user, res.expiresAt || null);
  };
  PartnerAPI.clear = function () {
    this.token = ''; this.csrfToken = ''; this.user = null;
    try { sessionStorage.removeItem(PARTNER_TOKEN_KEY); } catch (e) {}
  };
  PartnerAPI.login = async function (username, password) {
    const res = await this.request('POST', '/api/partner/auth/login', { username, password }, { signed: false });
    this._saveAuth(res);
    return res;
  };
  PartnerAPI.logout = async function () {
    try { await this.request('POST', '/api/partner/auth/logout', {}); } catch (e) {}
    this.clear();
  };
  PartnerAPI.me = async function () {
    const res = await this.request('GET', '/api/partner/auth/me');
    this._saveAuth(res);
    return res;
  };
  PartnerAPI.changePassword = function (payload) { return this.request('POST', '/api/partner/me/password', payload || {}); };
  PartnerAPI.overview = function (query) { const q = new URLSearchParams(Object.entries(query || {}).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString(); return this.request('GET', '/api/partner/overview' + (q ? '?' + q : '')); };
  PartnerAPI.employees = function (query) { const q = new URLSearchParams(Object.entries(query || {}).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString(); return this.request('GET', '/api/partner/employees' + (q ? '?' + q : '')); };
  PartnerAPI.reportEmployees = function (payload) { return this.request('POST', '/api/partner/employees/report', payload || {}); };
  PartnerAPI.uploadEmployees = function (payload) { return this.request('POST', '/api/partner/employees/upload', payload || {}); };
  PartnerAPI.reconciliation = function (query) { const q = new URLSearchParams(Object.entries(query || {}).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString(); return this.request('GET', '/api/partner/reconciliation' + (q ? '?' + q : '')); };
  PartnerAPI.employeeReports = function () { return this.request('GET', '/api/partner/employee-reports'); };
  PartnerAPI.requestEmployeeChange = function (employeeId, payload) { return this.request('POST', '/api/partner/employees/' + encodeURIComponent(employeeId) + '/request-change', payload || {}); };
  PartnerAPI.orders = function (query) { const q = new URLSearchParams(Object.entries(query || {}).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString(); return this.request('GET', '/api/partner/orders' + (q ? '?' + q : '')); };
  PartnerAPI.city = function (query) { const q = new URLSearchParams(Object.entries(query || {}).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString(); return this.request('GET', '/api/partner/city' + (q ? '?' + q : '')); };
  PartnerAPI.withdrawRules = function () { return this.request('GET', '/api/partner/withdraw-rules'); };
  PartnerAPI.withdrawPreview = function (amountCents) { return this.request('POST', '/api/partner/withdraw-preview', { amountCents }); };
  PartnerAPI.withdraws = function () { return this.request('GET', '/api/partner/withdraws'); };
  PartnerAPI.createWithdraw = function (payload) { return this.request('POST', '/api/partner/withdraws', payload || {}); };
  PartnerAPI.cancelWithdraw = function (id) { return this.request('POST', '/api/partner/withdraws/' + encodeURIComponent(id) + '/cancel', {}); };
  PartnerAPI.restore();
  window.PartnerAPI = PartnerAPI;
})();
