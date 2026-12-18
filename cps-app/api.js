/* 前端真实接口客户端：对接 cps-server（cookie 会话 + 写请求 CSRF 签名） */
(function () {
  const BASE_KEY = 'cps_api_base_v1';
  const TOKEN_KEY = 'cps_api_token_v1';

  function normalizeBase(v) {
    return String(v || '').trim().replace(/\/+$/, '');
  }
  function isLocalHost() {
    return /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(location.hostname || '');
  }
  function isAllowedBase(base) {
    try {
      const u = new URL(base, location.href);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
      if (u.origin === location.origin) return true;
      // 仅本地开发允许指向本机其他端口；生产环境禁止通过 ?api= 或旧缓存把凭证带到第三方域名
      if (isLocalHost() && /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(u.hostname)) return true;
      if ((location.protocol === 'http:' || location.protocol === 'https:') && location.port === '3100' && u.port === '3100' && u.hostname === location.hostname) return true;
      return false;
    } catch (e) { return false; }
  }
  function defaultBase() {
    let q = '';
    try {
      const raw = location.search || (location.hash.split('?')[1] ? '?' + location.hash.split('?')[1] : '');
      q = new URLSearchParams(raw).get('api') || '';
    } catch (e) {}
    if (q && isAllowedBase(normalizeBase(q))) {
      try { localStorage.setItem(BASE_KEY, normalizeBase(q)); } catch (e) {}
      return normalizeBase(q);
    }
    try {
      const saved = localStorage.getItem(BASE_KEY);
      if (saved && isAllowedBase(saved)) return normalizeBase(saved);
      if (saved) localStorage.removeItem(BASE_KEY);
    } catch (e) {}
    if (location.protocol === 'http:' || location.protocol === 'https:') {
      if (location.port === '3100') return location.origin;
      if (isLocalHost()) return `${location.protocol}//${location.hostname || '127.0.0.1'}:3100`;
      // 生产环境由 Nginx 同域反向代理 /api，前端默认走当前域名，避免硬编码端口或 http 降级
      return location.origin;
    }
    return 'http://127.0.0.1:3100';
  }
  const WXCODE_KEY = 'cps_wxcode_v1';
  const INVITE_KEY = 'cps_pending_invite_v1';
  function readUrlParam(name) {
    try {
      const a = new URLSearchParams(location.search).get(name);
      if (a) return a;
      return new URLSearchParams((location.hash.split('?')[1] || '')).get(name) || '';
    } catch (e) { return ''; }
  }
  try {
    const wc = readUrlParam('wxcode');
    if (wc) sessionStorage.setItem(WXCODE_KEY, wc);
    const inv = readUrlParam('inviteCode');
    if (inv) localStorage.setItem(INVITE_KEY, inv);
    // 读取后从地址栏移除 wxcode，避免登录凭证残留在 URL / 截图 / 转发中
    if (wc && history.replaceState) {
      const sp = new URLSearchParams(location.search);
      sp.delete('wxcode');
      const s = sp.toString();
      history.replaceState(null, '', location.pathname + (s ? '?' + s : '') + location.hash);
    }
  } catch (e) {}

  const API = {
    base: defaultBase(),
    token: '',
    csrfToken: '',
    user: null,
    online: false,
    lastError: '',
    requestId: 0
  };
  try { API.token = sessionStorage.getItem(TOKEN_KEY) || ''; } catch (e) {}

  const enc = new TextEncoder();
  function toHex(buf) {
    return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
  }
  async function sha256Hex(text) {
    const buf = await crypto.subtle.digest('SHA-256', enc.encode(text));
    return toHex(buf);
  }
  async function hmacHex(key, text) {
    const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const sig = await crypto.subtle.sign('HMAC', k, enc.encode(text));
    return toHex(sig);
  }
  function randomNonce() {
    const a = new Uint8Array(12);
    if (window.crypto && crypto.getRandomValues) crypto.getRandomValues(a);
    else for (let i = 0; i < a.length; i++) a[i] = Math.floor(Math.random() * 256);
    return toHex(a);
  }

  API.setBase = function (base) {
    const next = normalizeBase(base);
    if (!next || !isAllowedBase(next)) { API.base = defaultBase(); return; }
    API.base = next;
    try { localStorage.setItem(BASE_KEY, API.base); } catch (e) {}
  };
  API.saveAuth = function (data) {
    if (!data) return;
    if (data.user) API.user = data.user;
    if (data.csrfToken) API.csrfToken = data.csrfToken;
    if (data.token) {
      API.token = data.token;
      try { sessionStorage.setItem(TOKEN_KEY, data.token); } catch (e) {}
    }
  };
  API.clearAuth = function () {
    API.user = null;
    API.csrfToken = '';
    API.token = '';
    try { sessionStorage.removeItem(TOKEN_KEY); } catch (e) {}
  };

  API.request = async function (method, path, body, opts = {}) {
    const m = String(method || 'GET').toUpperCase();
    const url = new URL(path, API.base + '/');
    const rawBody = (m !== 'GET' && m !== 'HEAD' && body !== undefined && body !== null) ? JSON.stringify(body) : '';
    const headers = { Accept: 'application/json' };
    if (rawBody) headers['Content-Type'] = 'application/json';
    if (API.token) headers.Authorization = 'Bearer ' + API.token;
    if (opts.signed !== false && m !== 'GET' && m !== 'HEAD' && API.csrfToken && window.crypto && crypto.subtle) {
      const ts = String(Date.now());
      const nonce = randomNonce();
      const hash = await sha256Hex(rawBody);
      const sig = await hmacHex(API.csrfToken, `${m}\n${url.pathname}\n${ts}\n${nonce}\n${hash}`);
      headers['x-csrf-token'] = API.csrfToken;
      headers['x-timestamp'] = ts;
      headers['x-nonce'] = nonce;
      headers['x-signature'] = sig;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Number(opts.timeoutMs) || 12000);
    let res;
    try {
      res = await fetch(url.toString(), {
        method: m, headers, credentials: 'include',
        body: rawBody || undefined, signal: ctrl.signal
      });
    } catch (e) {
      API.online = false;
      API.lastError = e && e.name === 'AbortError' ? '请求超时' : '服务端连接失败';
      throw new Error(API.lastError);
    } finally {
      clearTimeout(timer);
    }
    let json = null;
    try { json = await res.json(); } catch (e) {}
    if (!res.ok || (json && json.ok === false)) {
      const msg = (json && (json.message || json.code)) || `接口错误 HTTP ${res.status}`;
      const err = new Error(msg);
      err.status = res.status;
      err.code = json && json.code;
      throw err;
    }
    API.online = true;
    API.lastError = '';
    return json;
  };

  API.hasPendingWxCode = function () {
    try { return !!sessionStorage.getItem(WXCODE_KEY); } catch (e) { return false; }
  };
  API.clearPendingWxCode = function () {
    try { sessionStorage.removeItem(WXCODE_KEY); } catch (e) {}
  };
  API.tryBindPendingInvite = async function () {
    if (!API.user) return false;
    let inv = '';
    try { inv = localStorage.getItem(INVITE_KEY) || ''; } catch (e) {}
    if (!inv) return false;
    try {
      await API.request('POST', '/api/invites/bind', { inviteCode: inv });
      try { localStorage.removeItem(INVITE_KEY); } catch (e) {}
      return true;
    } catch (e) {
      if (e && e.code === 'CONFLICT') { try { localStorage.removeItem(INVITE_KEY); } catch (e2) {} }
      return false;
    }
  };
  function devFallbackCode() {
    const localDev = isLocalHost() || location.port === '3100';
    if (localDev) {
      // 本地开发使用稳定设备标识，避免每次登录都创建新账号
      let devId = '';
      try { devId = localStorage.getItem('cps_dev_web_id_v1') || ''; } catch (e) {}
      if (!devId) {
        devId = randomNonce();
        try { localStorage.setItem('cps_dev_web_id_v1', devId); } catch (e) {}
      }
      return 'web_' + devId;
    }
    return 'web_' + Date.now() + '_' + randomNonce();
  }
  API.login = async function (code, nickname) {
    let wxcode = String(code || '').trim();
    if (!wxcode) {
      try { wxcode = sessionStorage.getItem(WXCODE_KEY) || ''; } catch (e) {}
    }
    let res;
    try {
      res = await API.request('POST', '/api/auth/wx-login', {
        code: wxcode || devFallbackCode(),
        agreed: true,
        nickname: nickname || (wxcode ? '微信用户' : '算利用户')
      }, { signed: false });
    } catch (e) {
      if (wxcode) { API.clearPendingWxCode(); e.usedWxCode = true; }
      throw e;
    }
    if (wxcode) API.clearPendingWxCode();
    API.saveAuth(res);
    try { await API.tryBindPendingInvite(); } catch (e) {}
    return res;
  };
  API.logout = async function () {
    try { if (API.user) await API.request('POST', '/api/auth/logout', {}, { signed: true }); } catch (e) {}
    API.clearAuth();
  };
  API.me = async function () {
    const res = await API.request('GET', '/api/auth/me');
    if (res && res.user) {
      API.saveAuth(res);
      try { await API.tryBindPendingInvite(); } catch (e) {}
    } else API.clearAuth();
    return res;
  };
  API.reportLocation = async function (city) {
    if (!API.user || !city) return;
    try { await API.request('POST', '/api/user/location', { city }, { signed: true }); } catch (e) {}
  };

  API.fetchAllProducts = async function () {
    const items = [];
    let page = 1;
    let lastPage = 1;
    do {
      const res = await API.request('GET', `/api/products?page=${page}&pageSize=100`);
      const pageItems = Array.isArray(res.items) ? res.items : [];
      items.push(...pageItems);
      const total = Number(res.total) || 0;
      const ps = Number(res.pageSize) || 100;
      lastPage = Math.max(1, Math.ceil(total / ps));
      page += 1;
    } while (page <= lastPage && page <= 10);
    return items;
  };

  API.loadCatalog = async function () {
    const [home, products] = await Promise.all([API.request('GET', '/api/home'), API.fetchAllProducts()]);
    const map = new Map();
    (Array.isArray(home.products) ? home.products : []).forEach(p => { if (p && p.id) map.set(p.id, p); });
    (products || []).forEach(p => { if (p && p.id) map.set(p.id, p); });
    if (home.user) {
      API.saveAuth({ user: home.user });
      try { await API.tryBindPendingInvite(); } catch (e) {}
    }
    return {
      user: home.user || null,
      scenes: home.scenes || [],
      notice: home.notice || '',
      products: Array.from(map.values()),
      activities: Array.isArray(home.activities) ? home.activities : []
    };
  };

  /* ---------- 用户 / 实名 / 推客 ---------- */
  API.realname = function (name, idNumber) {
    return API.request('POST', '/api/user/realname', { name, idNumber, realNameAgreed: true, taxAgreed: true });
  };
  API.openPromoter = function () {
    return API.request('POST', '/api/promoter/open', { agreed: true, version: '1.8' });
  };
  API.overview = function () { return API.request('GET', '/api/me/overview'); };
  API.promoterOverview = function () { return API.request('GET', '/api/promoter/overview'); };
  API.promoterOrders = async function () { return API.request('GET', '/api/promoter/orders'); };
  API.invites = function () { return API.request('GET', '/api/invites'); };
  API.currentTeam = function () { return API.request('GET', '/api/teams/current'); };
  API.teamCard = function (code) { return API.request('GET', '/api/teams/card/' + encodeURIComponent(code)); };
  API.joinTeam = function (inviteCode, agreed) { return API.request('POST', '/api/teams/join', { inviteCode, agreed: agreed === true, agreementVersion: '1.8' }); };
  API.bindInvite = function (inviteCode) { return API.request('POST', '/api/invites/bind', { inviteCode }); };
  API.promoterLevels = function () { return API.request('GET', '/api/promoter/levels'); };
  API.leaveTeam = function () { return API.request('POST', '/api/teams/leave', {}); };
  API.leaderCenter = function () { return API.request('GET', '/api/leader/center'); };
  API.leaderTeamInvite = function () { return API.request('POST', '/api/leader/team/invite', {}); };

  /* ---------- 点击 / 转链 / 下单 ---------- */
  API.createClick = function (body) { return API.request('POST', '/api/click', body || {}); };
  API.productLink = function (productId, body) { return API.request('POST', '/api/products/' + encodeURIComponent(productId) + '/link', body || {}); };
  API.promoterLink = function (body) { return API.request('POST', '/api/promoter/links', body || {}); };
  API.activityLink = function (activityId, body) {
    return API.request('POST', `/api/activities/${encodeURIComponent(activityId)}/link`, body || {});
  };
  API.placeOrder = function (body) { return API.request('POST', '/api/orders', body || {}); };
  API.orders = function () { return API.request('GET', '/api/orders'); };
  API.order = function (id) { return API.request('GET', '/api/orders/' + encodeURIComponent(id)); };
  API.confirmOrder = function (id) { return API.request('POST', `/api/orders/${encodeURIComponent(id)}/confirm`, {}); };
  API.verifyOrder = function (id) { return API.request('POST', `/api/orders/${encodeURIComponent(id)}/verify`, {}); };
  API.refundOrder = function (id, reason) {
    return API.request('POST', `/api/orders/${encodeURIComponent(id)}/refund`, { reason: reason || '用户申请退款' });
  };
  API.vouchers = function () { return API.request('GET', '/api/vouchers'); };

  /* ---------- 金豆 / 提现 ---------- */
  API.beanAccount = function () { return API.request('GET', '/api/beans/account'); };
  API.beanFlows = function () { return API.request('GET', '/api/beans/flows?page=1&pageSize=100'); };
  API.exchangeBeans = function (beans, requestId) {
    return API.request('POST', '/api/beans/exchange', { beans, requestId });
  };
  API.cashAccount = function () { return API.request('GET', '/api/cash/account'); };
  API.withdraws = function () { return API.request('GET', '/api/withdraws'); };
  API.tickets = function () { return API.request('GET', '/api/tickets'); };
  API.createTicket = function (body) { return API.request('POST', '/api/tickets', body || {}); };
  API.createWithdraw = function (amount, requestId) {
    return API.request('POST', '/api/withdraws', {
      amount, requestId, taxAgreed: true, rulesAgreed: true, payoutMethod: 'wechat'
    });
  };

  window.CPS_API = API;
})();
