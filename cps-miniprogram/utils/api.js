/**
 * 小程序原生接口客户端：wx.request + Bearer 会话 + 写请求 CSRF 签名（与 H5 规则一致）
 */
const config = require('../config');
const { sha256, hmacSha256 } = require('./sha256');

const TOKEN_KEY = 'cps_mp_token_v1';
const USER_KEY = 'cps_mp_user_v1';
const CSRF_KEY = 'cps_mp_csrf_v1';
const INVITE_KEY = 'cps_mp_invite_v1';
const SHARE_CODE_KEY = 'cps_mp_share_code_v1';
const SHARE_ELIGIBLE_KEY = 'cps_mp_share_eligible_v1';
const DEV_ID_KEY = 'cps_mp_dev_id_v1';

function envVersion() {
  try { return (wx.getAccountInfoSync().miniProgram.envVersion) || 'release'; } catch (e) { return 'release'; }
}
function isDev() { return envVersion() === 'develop'; }

function defaultBase() {
  let app = null;
  try { app = getApp(); } catch (e) { app = null; }
  const override = (app && app.globalData && app.globalData.devOverride) || {};
  if (isDev() && override.api) return String(override.api).replace(/\/+$/, '');
  const base = isDev() ? config.API_BASE_DEVELOP : config.API_BASE_PRODUCTION;
  return String(base || '').replace(/\/+$/, '');
}

function randomHex(n) {
  let s = '';
  const chars = '0123456789abcdef';
  for (let i = 0; i < n; i++) s += chars[Math.floor(Math.random() * 16)];
  return s;
}

function hasWx() { return typeof wx !== 'undefined'; }
function storageGet(key) {
  if (!hasWx()) return '';
  try { return wx.getStorageSync(key) || ''; } catch (e) { return ''; }
}
function storageSet(key, val) {
  if (!hasWx()) return;
  try { wx.setStorageSync(key, val); } catch (e) { /* 忽略 */ }
}
function storageRemove(key) {
  if (!hasWx()) return;
  try { wx.removeStorageSync(key); } catch (e) { /* 忽略 */ }
}

function readStoredUser() {
  const u = storageGet(USER_KEY);
  return u && typeof u === 'object' ? u : null;
}

const API = {
  base: '',
  token: storageGet(TOKEN_KEY),
  csrfToken: storageGet(CSRF_KEY),
  // 冷启动恢复上次登录用户资料：页面可立即渲染头像/昵称/订单缓存 key，不必等登录校验和接口返回
  user: readStoredUser(),
  online: false,
  lastError: ''
};

API.getBase = function () {
  API.base = defaultBase();
  return API.base;
};

API.saveAuth = function (data) {
  if (!data) return;
  if (data.user) {
    API.user = data.user;
    storageSet(USER_KEY, data.user);
    const u = data.user;
    if (u.inviteCode) storageSet(SHARE_CODE_KEY, String(u.inviteCode).trim());
    // 仅已开通推客 / 团长 / 区域代理可作为邀请人绑定下级
    const eligible = !!(u.opened || u.role === 'leader' || u.role === 'region_agent');
    storageSet(SHARE_ELIGIBLE_KEY, eligible ? '1' : '');
    // 登录 / 用户资料返回时同步后端性别、年龄段到本机推荐画像（推荐组件冷启动可用）
    try { require('./userProfile').syncFromUser(u); } catch (e) { /* 忽略画像同步异常 */ }
  }
  if (data.csrfToken) {
    API.csrfToken = data.csrfToken;
    storageSet(CSRF_KEY, data.csrfToken);
  }
  if (data.token) {
    API.token = data.token;
    storageSet(TOKEN_KEY, data.token);
  }
};

API.clearAuth = function () {
  API.user = null;
  API.csrfToken = '';
  API.token = '';
  API._verifiedAt = 0;
  storageRemove(TOKEN_KEY);
  storageRemove(USER_KEY);
  storageRemove(CSRF_KEY);
  storageRemove(SHARE_CODE_KEY);
  storageRemove(SHARE_ELIGIBLE_KEY);
};

API.setPendingInvite = function (code) {
  let v = String(code || '').trim();
  try { v = decodeURIComponent(v); } catch (e) { /* 保留原值 */ }
  v = v.trim();
  if (v) storageSet(INVITE_KEY, v);
};

API.hasPendingInvite = function () {
  return !!String(storageGet(INVITE_KEY) || '').trim();
};

/** 当前登录用户可用的分享邀请码（未开通推客时返回空，不携带无效邀请码） */
API.myShareCode = function () {
  const u = API.user || readStoredUser();
  const eligible = storageGet(SHARE_ELIGIBLE_KEY) === '1' || !!(u && (u.opened || u.role === 'leader' || u.role === 'region_agent'));
  if (!eligible) return '';
  const code = String(storageGet(SHARE_CODE_KEY) || (u && u.inviteCode) || '').trim();
  if (code) storageSet(SHARE_CODE_KEY, code);
  return code;
};

/** 为小程序分享路径追加邀请码（已存在 inviteCode 时不重复追加） */
API.sharePath = function (path) {
  const p = String(path || '/pages/index/index');
  const code = API.myShareCode();
  if (!code) return p;
  if (/[?&]inviteCode=/.test(p)) return p;
  return p + (p.indexOf('?') >= 0 ? '&' : '?') + 'inviteCode=' + encodeURIComponent(code);
};

API.bindByShare = async function (clickToken, source) {
  const ct = String(clickToken || '').trim();
  if (!ct) return { ok: true, bound: false };
  try {
    await API.ensureLogin();
    const body = { clickToken: ct };
    if (source) body.source = String(source).slice(0, 30);
    return await API.request('POST', '/api/invites/bind-share', body, { signed: true });
  } catch (e) {
    return { ok: false, bound: false, error: (e && e.message) || '' };
  }
};

let bindInviteTask = null;
API.bindPendingInvite = function () {
  if (!API.user) return Promise.resolve(false);
  const inv = storageGet(INVITE_KEY);
  if (!inv) return Promise.resolve(false);
  // 冷启动多个入口（App.onShow + 页面 onLoad）可能同时触发补绑，复用同一个请求避免重复提交与重复提示
  if (bindInviteTask) return bindInviteTask;
  bindInviteTask = (async () => {
    try {
      await API.request('POST', '/api/invites/bind', { inviteCode: inv });
      storageRemove(INVITE_KEY);
      if (typeof wx !== 'undefined' && wx.showToast) wx.showToast({ title: '已绑定邀请人', icon: 'none' });
      return true;
    } catch (e) {
      // 已绑定 / 邀请码无效 / 不可绑定等情况不再反复重试
      const code = e && e.code;
      if (code === 'CONFLICT' || code === 'NOT_FOUND' || code === 'BAD_REQUEST' || code === 'FORBIDDEN') storageRemove(INVITE_KEY);
      if (typeof wx !== 'undefined' && wx.showToast && code && code !== 'CONFLICT') {
        const msg = (e && e.message) || '邀请绑定失败';
        wx.showToast({ title: String(msg).slice(0, 18), icon: 'none' });
      }
      return false;
    } finally {
      bindInviteTask = null;
    }
  })();
  return bindInviteTask;
};

function sendOnce(m, path, rawBody, opts) {
  const pathname = String(path || '').split('?')[0];
  const headers = { Accept: 'application/json' };
  if (rawBody) headers['Content-Type'] = 'application/json';
  if (API.token) headers.Authorization = 'Bearer ' + API.token;
  if (opts.signed !== false && m !== 'GET' && m !== 'HEAD' && API.csrfToken) {
    const ts = String(Date.now());
    const nonce = randomHex(24);
    const hash = sha256(rawBody);
    headers['x-csrf-token'] = API.csrfToken;
    headers['x-timestamp'] = ts;
    headers['x-nonce'] = nonce;
    headers['x-signature'] = hmacSha256(API.csrfToken, `${m}\n${pathname}\n${ts}\n${nonce}\n${hash}`);
  }
  const base = API.getBase();
  return new Promise((resolve, reject) => {
    if (!hasWx() || typeof wx.request !== 'function') {
      reject(new Error('当前环境不支持网络请求'));
      return;
    }
    // 安全：正式环境（体验版 / 正式版）强制 HTTPS，禁止明文传输会话与定位
    if (!isDev() && !/^https:\/\//i.test(base)) {
      reject(new Error('接口地址未配置为 HTTPS 域名'));
      return;
    }
    wx.request({
      url: base + path,
      method: m,
      header: headers,
      data: rawBody || undefined,
      timeout: Number(opts.timeoutMs) || 12000,
      success: (res) => {
        let json = res.data;
        if (typeof json === 'string') { try { json = JSON.parse(json); } catch (e) { json = null; } }
        if (res.statusCode >= 200 && res.statusCode < 300 && (!json || json.ok !== false)) {
          API.online = true;
          API.lastError = '';
          resolve(json || {});
          return;
        }
        const msg = (json && (json.message || json.code)) || ('接口错误 HTTP ' + res.statusCode);
        const err = new Error(msg);
        err.status = res.statusCode;
        err.code = json && json.code;
        API.online = res.statusCode >= 500 ? false : API.online;
        API.lastError = msg;
        reject(err);
      },
      fail: (err) => {
        const raw = String((err && err.errMsg) || '').trim();
        const detail = raw.replace(/^request:fail\s*/i, '').slice(0, 120);
        let msg = '网络连接失败，请检查网络后重试';
        if (/timeout/i.test(raw)) msg = '请求超时，请检查网络后重试';
        else if (/url not in domain list/i.test(raw)) msg = '服务域名未配置，请联系客服';
        else if (/ssl|handshake|certificate|cert/i.test(raw)) msg = '安全连接失败，请稍后重试';
        else if (/abort/i.test(raw)) msg = '请求已取消';
        const e = new Error(msg);
        e.status = 0;
        e.raw = detail;
        API.online = false;
        API.lastError = detail || msg;
        reject(e);
      }
    });
  });
}

function relogin() {
  if (reloginTask) return reloginTask;
  reloginTask = (async () => {
    API.clearAuth();
    return doLogin({ force: true });
  })();
  return reloginTask.then(
    (u) => { reloginTask = null; return u; },
    (e) => { reloginTask = null; throw e; }
  );
}

API.request = function (method, path, body, opts) {
  opts = opts || {};
  const m = String(method || 'GET').toUpperCase();
  const rawBody = (m !== 'GET' && m !== 'HEAD' && body !== undefined && body !== null) ? JSON.stringify(body) : '';
  const usedToken = API.token;
  const usedCsrf = API.csrfToken;
  return sendOnce(m, path, rawBody, opts).catch(async (err) => {
    const authPath = /^\/api\/auth\/(wx-login|refresh)/.test(String(path || ''));
    // 任意 401（会话失效 / CSRF 令牌过期 / 写请求签名与会话不匹配）都静默重登并重放一次，避免“点了没反应”
    const isAuthErr = !!err && err.status === 401;
    // 会话失效（服务端重启、清理、csrf 缺失）时自动静默重登并重放一次原请求
    if (authPath || opts.noRetryAuth || !isAuthErr) throw err;
    // 并发请求同时 401：若已有其他请求完成重登，直接用新会话重放，避免重复登录
    if (API.token && (API.token !== usedToken || API.csrfToken !== usedCsrf)) {
      return sendOnce(m, path, rawBody, Object.assign({}, opts, { noRetryAuth: true }));
    }
    await relogin();
    return sendOnce(m, path, rawBody, Object.assign({}, opts, { noRetryAuth: true }));
  });
};

function getWxCode() {
  return new Promise((resolve) => {
    if (!hasWx() || typeof wx.login !== 'function') { resolve(''); return; }
    wx.login({
      success: (res) => resolve((res && res.code) || ''),
      fail: () => resolve('')
    });
  });
}

/** 采集设备与环境信息（随登录上报，供管理端完整查看用户设备/版本/网络环境） */
function collectDeviceInfo() {
  if (!hasWx()) return null;
  try {
    let info = {};
    try { if (typeof wx.getSystemInfoSync === 'function') info = wx.getSystemInfoSync() || {}; } catch (e) { info = {}; }
    const out = {
      brand: info.brand || '', model: info.model || '', system: info.system || '', platform: info.platform || '',
      language: info.language || '', version: info.version || '',
      screenWidth: info.screenWidth, screenHeight: info.screenHeight,
      windowWidth: info.windowWidth, windowHeight: info.windowHeight,
      pixelRatio: info.pixelRatio, statusBarHeight: info.statusBarHeight,
      SDKVersion: info.SDKVersion || '', networkType: info.networkType || ''
    };
    try {
      if (typeof wx.getAppBaseInfo === 'function') {
        const ab = wx.getAppBaseInfo() || {};
        out.SDKVersion = out.SDKVersion || ab.SDKVersion || '';
        out.language = out.language || ab.language || '';
        out.version = out.version || ab.version || '';
      }
    } catch (e) { /* 基础库差异忽略 */ }
    try {
      const ai = typeof wx.getAccountInfoSync === 'function' ? wx.getAccountInfoSync() : null;
      const mp = (ai && ai.miniProgram) || {};
      if (mp.version) out.appVersion = mp.version;
      if (mp.envVersion) out.envVersion = mp.envVersion;
    } catch (e) { /* 忽略 */ }
    const compact = {};
    Object.keys(out).forEach((k) => {
      const v = out[k];
      if (v !== '' && v !== undefined && v !== null) compact[k] = v;
    });
    return Object.keys(compact).length ? compact : null;
  } catch (e) { return null; }
}

function devStableCode() {
  let id = storageGet(DEV_ID_KEY);
  if (!id) {
    id = randomHex(16);
    storageSet(DEV_ID_KEY, id);
  }
  return 'mini_dev_' + id;
}

let loginTask = null;
let reloginTask = null;

async function doLogin(opts) {
  opts = opts || {};
  if (!opts.force && API.token && API.user) return API.user;
  let code = '';
  if (isDev() && !opts.useWxCode) {
    // 本地开发：服务端未配置微信密钥时按 openid 哈希建档，固定设备码避免每次启动新建账号
    code = devStableCode();
  } else {
    code = await getWxCode();
  }
  if (!code) {
    if (isDev()) code = devStableCode();
    else throw new Error('获取微信登录凭证失败，请检查网络后重试');
  }
  const postLogin = (loginCode) => API.request('POST', '/api/auth/wx-login', {
    code: loginCode, agreed: true, client: 'miniprogram', nickname: (API.user && API.user.nickname) || '微信用户',
    inviteCode: storageGet(INVITE_KEY) || undefined,
    device: collectDeviceInfo() || undefined
  }, { signed: false, noRetryAuth: true, timeoutMs: 20000 });
  let res;
  try {
    res = await postLogin(code);
  } catch (e) {
    // 弱网/并发下载导致首次登录网络失败时，重新取一次性 code 再试一次
    if (e && e.status === 0 && !isDev()) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const retryCode = await getWxCode();
      if (!retryCode) throw e;
      res = await postLogin(retryCode);
    } else {
      throw e;
    }
  }
  API.saveAuth(res);
  API._verifiedAt = Date.now();
  try { await API.bindPendingInvite(); } catch (e) { /* 忽略 */ }
  return res.user || (res && res.user);
}

API.login = function (opts) {
  if (loginTask) return loginTask;
  loginTask = doLogin(opts).then(
    (u) => { loginTask = null; return u; },
    (e) => { loginTask = null; throw e; }
  );
  return loginTask;
};

API.ensureLogin = async function (force) {
  // 本地已有会话与用户资料时直接复用，不再每次进页面都先请求 /api/auth/me 校验；
  // 会话真失效时业务请求会返回 401，由 API.request 自动静默重登并重放一次
  if (!force && API.token && API.user && API.csrfToken) return API.user;
  // 并发调用复用同一个登录流程，避免冷启动时重复 wx.login / 创建多个会话
  if (loginTask) return loginTask;
  loginTask = (async () => {
    if (!force && API.token) {
      try {
        // 向服务端校验本地会话是否仍有效，并同步最新 csrfToken
        const me = await API.request('GET', '/api/auth/me', undefined, { noRetryAuth: true });
        if (me && me.user) {
          API.saveAuth(me);
          API._verifiedAt = Date.now();
          // 冷启动复用本地会话时同样补绑待处理邀请码
          try { await API.bindPendingInvite(); } catch (e) { /* 忽略 */ }
          return API.user || me.user;
        }
      } catch (e) { /* 会话失效，重新登录 */ }
      API.clearAuth();
    }
    const user = await doLogin({ force: true });
    API._verifiedAt = Date.now();
    return user;
  })();
  try { return await loginTask; } finally { loginTask = null; }
};

API.logout = async function () {
  try {
    if (API.token) await API.request('POST', '/api/auth/logout', {}, { signed: true, noRetryAuth: true });
  } catch (e) { /* 忽略 */ }
  API.clearAuth();
};

API.me = async function () {
  const res = await API.request('GET', '/api/auth/me');
  if (res && res.user) API.saveAuth(res);
  return res;
};

/** 保存微信头像 / 昵称（小程序 chooseAvatar + nickname 输入组件） */
API.updateProfile = async function (data) {
  const res = await API.request('POST', '/api/user/profile', data || {}, { signed: true });
  if (res && res.user) API.saveAuth({ user: res.user });
  return res;
};

/** 微信手机号授权绑定（button open-type=getPhoneNumber 拿到 code 后调用） */
API.bindPhone = async function (phoneCode, rows) {
  const body = Object.assign({ agreed: true }, rows || {});
  if (phoneCode) body.phoneCode = String(phoneCode);
  const res = await API.request('POST', '/api/auth/phone', body, { signed: true });
  if (res && res.user) API.saveAuth({ user: res.user });
  return res;
};

function locQuery(loc) {
  const parts = [];
  if (loc && loc.city) parts.push('city=' + encodeURIComponent(String(loc.city)));
  const lat = Number(loc && loc.lat);
  const lng = Number(loc && loc.lng);
  // 只有用户确认过的 poi / street 级位置才携带坐标（区/城市级不带坐标，避免把城市中心当精确位置）
  if (loc && loc.precise !== false && loc.lat !== undefined && loc.lat !== null && loc.lng !== undefined && loc.lng !== null && Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) {
    parts.push('lat=' + encodeURIComponent(String(lat)));
    parts.push('lng=' + encodeURIComponent(String(lng)));
    parts.push('radius=' + encodeURIComponent(String(Number(loc.radius) || 3.5)));
  }
  // 区域标签透传：服务端与客户端按区县 / 街道 / 小区做优先推荐与全城兜底提示
  if (loc && loc.district) parts.push('district=' + encodeURIComponent(String(loc.district)));
  if (loc && loc.street) parts.push('street=' + encodeURIComponent(String(loc.street)));
  if (loc && loc.community) parts.push('community=' + encodeURIComponent(String(loc.community)));
  if (loc && loc.accuracy) parts.push('accuracy=' + encodeURIComponent(String(loc.accuracy)));
  return parts.length ? '&' + parts.join('&') : '';
}

API.fetchAllProducts = async function (loc) {
  const items = [];
  let page = 1;
  let lastPage = 1;
  const extra = locQuery(loc);
  do {
    const res = await API.request('GET', `/api/products?page=${page}&pageSize=200${extra}`);
    const pageItems = Array.isArray(res.items) ? res.items : [];
    items.push(...pageItems);
    const total = Number(res.total) || 0;
    const ps = Number(res.pageSize) || 200;
    lastPage = Math.max(1, Math.ceil(total / ps));
    page += 1;
  } while (page <= lastPage && page <= 50);
  return items;
};

/** 分页商品列表（服务端全量同城/附近商品分页，供“猜你喜欢”无限下滑） */
API.productsPage = function (opts) {
  const o = opts || {};
  const parts = [];
  parts.push('page=' + encodeURIComponent(String(o.page || 1)));
  parts.push('pageSize=' + encodeURIComponent(String(o.pageSize || 20)));
  if (o.scene) parts.push('scene=' + encodeURIComponent(String(o.scene)));
  if (o.platform) parts.push('platform=' + encodeURIComponent(String(o.platform)));
  if (o.sort) parts.push('sort=' + encodeURIComponent(String(o.sort)));
  const loc = o.loc ? locQuery(o.loc).replace(/^&/, '') : '';
  if (loc) parts.push(loc);
  return API.request('GET', '/api/products?' + parts.join('&'));
};

/** 首页信息（用户、活动、公告） */
API.home = function (loc) {
  const q = locQuery(loc).replace(/^&/, '?');
  return API.request('GET', '/api/home' + q, undefined, { timeoutMs: 15000 });
};

/**
 * 目录同步：since=0 返回当前城市/附近 + 全国全部可见商品（mode=full）；
 * since>0 仅返回变更商品（mode=delta），客户端合并到本地缓存，无需每次全量下载。
 */
API.syncCatalog = function (loc, opts) {
  opts = opts || {};
  const parts = [];
  const extra = locQuery(loc).replace(/^&/, '');
  if (extra) parts.push(extra);
  if (opts.since) parts.push('since=' + encodeURIComponent(String(opts.since)));
  if (opts.v) parts.push('v=' + encodeURIComponent(String(opts.v)));
  if (opts.light) parts.push('light=1');
  if (opts.noPriceGuard) parts.push('noPriceGuard=1');
  if (opts.bootstrap) parts.push('bootstrap=1');
  if (opts.nearbyOnly) parts.push('nearbyOnly=1');
  return API.request('GET', '/api/catalog/sync?' + parts.join('&'), undefined, { timeoutMs: Number(opts.timeoutMs) || 30000 });
};

/**
 * 城市目录静态快照：离线任务生成、Nginx/CDN 直出的整城轻量 JSON（与 /api/catalog/sync 返回结构一致）。
 * 小程序冷启动优先拉静态快照，不再占用 Node 与 MySQL；缺失或失败时自动回退实时接口。
 */
API.staticCatalog = function (city, timeoutMs) {
  const c = String(city || '').trim();
  if (!c) return Promise.reject(new Error('缺少城市'));
  const url = API.getBase() + '/catalog-static/' + encodeURIComponent(c) + '.json';
  return new Promise((resolve, reject) => {
    wx.request({
      url,
      method: 'GET',
      timeout: Number(timeoutMs) || 9000,
      header: { Accept: 'application/json' },
      dataType: 'json',
      success: (res) => {
        const d = res && res.data;
        if (res && res.statusCode === 200 && d && Array.isArray(d.items) && d.items.length) resolve(d);
        else reject(new Error('静态目录不可用'));
      },
      fail: (e) => reject(new Error((e && e.errMsg) || '静态目录请求失败'))
    });
  });
};

/** 粘贴商品链接 / 淘口令 / 分享文案识别查券（后端解析平台与商品；city 用于同城检索美团等本地生活商品） */
API.lookupPaste = function (text, opts) {
  const o = opts || {};
  const body = { text: String(text || '') };
  if (o.city) body.city = String(o.city);
  return API.request('POST', '/api/search/lookup', body, { signed: false, timeoutMs: Number(o.timeoutMs) || 20000 });
};

/** 全品类搜索：后端按关键词跨全部场景/平台检索，默认按匹配度 + 佣金优先排序 */
API.searchAll = function (opts) {
  const o = opts || {};
  const parts = [];
  if (o.q) parts.push('q=' + encodeURIComponent(String(o.q)));
  if (o.page) parts.push('page=' + encodeURIComponent(String(o.page)));
  if (o.pageSize) parts.push('pageSize=' + encodeURIComponent(String(o.pageSize)));
  if (o.sort) parts.push('sort=' + encodeURIComponent(String(o.sort)));
  if (o.platform) parts.push('platform=' + encodeURIComponent(String(o.platform)));
  if (o.scene) parts.push('scene=' + encodeURIComponent(String(o.scene)));
  if (o.city) parts.push('city=' + encodeURIComponent(String(o.city)));
  if (o.priceMin !== undefined && o.priceMin !== null && o.priceMin !== '') parts.push('priceMin=' + encodeURIComponent(String(o.priceMin)));
  if (o.priceMax !== undefined && o.priceMax !== null && o.priceMax !== '') parts.push('priceMax=' + encodeURIComponent(String(o.priceMax)));
  if (o.profile) parts.push('profile=' + encodeURIComponent(String(o.profile)));
  // 第一阶段快速搜索：只查本地商品库，不等待同城实时门店检索，先返回少量结果给用户看
  if (o.skipLiveSearch) parts.push('skipLiveSearch=1');
  if (o.quickSearch) parts.push('quickSearch=1');
  const loc = o.loc ? locQuery(o.loc).replace(/^&/, '') : '';
  if (loc) parts.push(loc);
  parts.push('excludeTaobao=1');
  return API.request('GET', '/api/search?' + parts.join('&'), undefined, { timeoutMs: 20000 });
};

/** 经纬度就近匹配已开通城市（倒排兜底） */
API.resolveGeo = function (lat, lng) {
  return API.request('GET', '/api/locations/resolve?lat=' + encodeURIComponent(String(lat)) + '&lng=' + encodeURIComponent(String(lng)));
};

API.loadCatalog = async function (loc) {
  const q = locQuery(loc).replace(/^&/, '?');
  const results = await Promise.all([
    API.request('GET', '/api/home' + q),
    API.fetchAllProducts(loc).catch(() => [])
  ]);
  const home = results[0] || {};
  const list = results[1] || [];
  if (home.user) {
    API.saveAuth({ user: home.user });
    try { await API.bindPendingInvite(); } catch (e) { /* 忽略 */ }
  }
  return {
    user: home.user || null,
    opened: !!home.opened,
    notice: home.notice || '',
    scenes: Array.isArray(home.scenes) ? home.scenes : [],
    activities: Array.isArray(home.activities) ? home.activities : [],
    activityEntries: home.activityEntries && typeof home.activityEntries === 'object' ? home.activityEntries : null,
    clientConfig: home.clientConfig && typeof home.clientConfig === 'object' ? home.clientConfig : null,
    products: Array.isArray(home.products) ? home.products : [],
    allProducts: list
  };
};

API.product = function (id) {
  return API.request('GET', '/api/products/' + encodeURIComponent(id));
};
API.productLink = async function (productId, body) {
  await API.ensureLogin();
  return API.request('POST', '/api/products/' + encodeURIComponent(productId) + '/link', body || {});
};
API.claimCoupon = async function (productId, body) {
  await API.ensureLogin();
  return API.request('POST', '/api/products/' + encodeURIComponent(productId) + '/coupon-claim', body || {});
};
API.activityLink = async function (activityId, body) {
  await API.ensureLogin();
  return API.request('POST', '/api/activities/' + encodeURIComponent(activityId) + '/link', body || {});
};
API.orders = async function () {
  await API.ensureLogin();
  return API.request('GET', '/api/orders');
};
API.order = async function (id) {
  await API.ensureLogin();
  return API.request('GET', '/api/orders/' + encodeURIComponent(id));
};
API.confirmOrder = async function (id) {
  await API.ensureLogin();
  return API.request('POST', '/api/orders/' + encodeURIComponent(id) + '/confirm', {});
};
API.refundOrder = async function (id, reason) {
  await API.ensureLogin();
  return API.request('POST', '/api/orders/' + encodeURIComponent(id) + '/refund', { reason: reason || '用户申请退款' });
};
API.overview = async function () {
  await API.ensureLogin();
  return API.request('GET', '/api/me/overview');
};
API.notifications = async function () {
  await API.ensureLogin();
  return API.request('GET', '/api/notifications');
};
API.readAllNotifications = async function () {
  await API.ensureLogin();
  return API.request('POST', '/api/notifications/read-all', {}, { signed: true });
};
API.unreadCount = async function () {
  if (!API.token) return 0;
  const res = await API.request('GET', '/api/notifications/unread-count');
  return Number((res && res.count) || 0);
};
API.claims = async function (params) {
  await API.ensureLogin();
  const q = params || {};
  const parts = [];
  ['status', 'scene', 'kind', 'platform', 'productId', 'activityId', 'limit', 'offset'].forEach((k) => {
    if (q[k] !== undefined && q[k] !== null && q[k] !== '') parts.push(k + '=' + encodeURIComponent(String(q[k])));
  });
  const qs = parts.length ? ('?' + parts.join('&')) : '';
  return API.request('GET', '/api/me/claims' + qs);
};
API.promoterOverview = async function () {
  await API.ensureLogin();
  return API.request('GET', '/api/promoter/overview');
};
API.promoterOrders = async function () {
  await API.ensureLogin();
  return API.request('GET', '/api/promoter/orders');
};
API.profitSharingOverview = async function () {
  await API.ensureLogin();
  return API.request('GET', '/api/profit-sharing/overview');
};
API.invites = async function () {
  await API.ensureLogin();
  return API.request('GET', '/api/invites');
};
API.exchangeBeans = async function (beans, requestId) {
  await API.ensureLogin();
  return API.request('POST', '/api/beans/exchange', { beans, requestId });
};
API.createWithdraw = async function (amount, requestId) {
  await API.ensureLogin();
  return API.request('POST', '/api/withdraws', { amount, requestId, taxAgreed: true, rulesAgreed: true, payoutMethod: 'wechat' });
};
API.withdrawReceiver = async function () {
  await API.ensureLogin();
  return API.request('GET', '/api/withdraw/receiver');
};
API.bindWithdrawReceiver = async function () {
  await API.ensureLogin();
  return API.request('POST', '/api/withdraw/receiver/bind', {});
};
API.cancelWithdraw = async function (id, reason) {
  await API.ensureLogin();
  return API.request('POST', '/api/withdraws/' + encodeURIComponent(String(id || '')) + '/cancel', { reason: reason || '用户主动撤销' });
};
API.beanAccount = async function () {
  await API.ensureLogin();
  return API.request('GET', '/api/beans/account');
};
API.cashAccount = async function () {
  await API.ensureLogin();
  return API.request('GET', '/api/cash/account');
};
API.openPromoter = async function () {
  await API.ensureLogin();
  return API.request('POST', '/api/promoter/open', { agreed: true, version: '1.8' });
};
API.realname = async function (name, idNumber) {
  await API.ensureLogin();
  return API.request('POST', '/api/user/realname', { name, idNumber, realNameAgreed: true, taxAgreed: true });
};
API.teamCard = function (code) {
  return API.request('GET', '/api/teams/card/' + encodeURIComponent(code));
};
API.joinTeam = async function (inviteCode) {
  await API.ensureLogin();
  return API.request('POST', '/api/teams/join', { inviteCode, agreed: true, agreementVersion: '1.8' });
};
API.vouchers = async function () {
  await API.ensureLogin();
  return API.request('GET', '/api/vouchers');
};
API.beanFlows = async function () {
  await API.ensureLogin();
  const r = await API.request('GET', '/api/beans/flows?page=1&pageSize=100');
  return Array.isArray(r) ? r : (Array.isArray(r && r.items) ? r.items : []);
};
API.withdraws = async function () {
  await API.ensureLogin();
  const r = await API.request('GET', '/api/withdraws');
  return Array.isArray(r) ? r : (Array.isArray(r && r.items) ? r.items : []);
};
API.tickets = async function () {
  await API.ensureLogin();
  const r = await API.request('GET', '/api/tickets');
  return Array.isArray(r) ? r : (Array.isArray(r && r.items) ? r.items : []);
};
API.createTicket = async function (body) {
  await API.ensureLogin();
  return API.request('POST', '/api/tickets', body || {});
};
API.currentTeam = async function () {
  await API.ensureLogin();
  return API.request('GET', '/api/teams/current');
};
API.teamOverview = async function () {
  await API.ensureLogin();
  return API.request('GET', '/api/teams/overview');
};
API.leaveTeam = async function () {
  await API.ensureLogin();
  return API.request('POST', '/api/teams/leave', {});
};
API.promoterLevels = async function () {
  await API.ensureLogin();
  return API.request('GET', '/api/promoter/levels');
};
API.leaderCenter = async function () {
  await API.ensureLogin();
  return API.request('GET', '/api/leader/center');
};
API.leaderTeamInvite = async function () {
  await API.ensureLogin();
  return API.request('POST', '/api/leader/team/invite', {});
};
API.memberTeamInvite = async function () {
  await API.ensureLogin();
  return API.request('POST', '/api/teams/invite', {});
};
API.leaderTeamUpdate = async function (payload) {
  await API.ensureLogin();
  return API.request('PUT', '/api/leader/team', payload || {});
};
API.leaderRemoveMember = async function (userId, payload) {
  await API.ensureLogin();
  return API.request('POST', '/api/leader/team/members/' + encodeURIComponent(String(userId || '')) + '/remove', payload || {});
};
API.promoterLinks = async function (productId, extra) {
  await API.ensureLogin();
  const body = Object.assign({ productId }, extra || {});
  if (body.text) body.text = String(body.text).slice(0, 300);
  return API.request('POST', '/api/promoter/links', body, { signed: true });
};
API.reportLocation = async function (city, extra) {
  if (!API.user || !city) return;
  const body = { city: String(city).slice(0, 40) };
  const ex = extra || {};
  const lat = Number(ex.lat);
  const lng = Number(ex.lng);
  const hasCoords = ex.lat !== undefined && ex.lat !== null && ex.lng !== undefined && ex.lng !== null && Number.isFinite(lat) && Number.isFinite(lng);
  if (hasCoords) { body.lat = lat; body.lng = lng; body.radius = Number(ex.radius) || 3.5; }
  if (ex.province) body.province = String(ex.province).slice(0, 30);
  const district = ex.district ? String(ex.district).slice(0, 30) : '';
  if (district) body.district = district;
  const street = ex.street ? String(ex.street).slice(0, 30) : '';
  if (street) body.street = street;
  const community = ex.community ? String(ex.community).slice(0, 48) : '';
  if (community) body.community = community;
  const address = ex.address ? String(ex.address).slice(0, 80) : [city, district, community || street].filter(Boolean).join(' · ');
  if (address) body.address = address;
  if (ex.source) body.source = String(ex.source).slice(0, 20);
  if (ex.accuracy) body.accuracy = String(ex.accuracy).slice(0, 12);
  if (ex.precise !== undefined) body.precise = !!ex.precise;
  try { await API.request('POST', '/api/user/location', body, { signed: true }); } catch (e) { /* 忽略 */ }
};
API.reverseGeo = function (lat, lng, opts) {
  const o = opts || {};
  return API.request('GET', '/api/locations/reverse?lat=' + encodeURIComponent(String(lat))
    + '&lng=' + encodeURIComponent(String(lng)) + (o.noNearby ? '&nearby=0' : ''));
};
API.resolveAddress = function (address, city) {
  const query = 'address=' + encodeURIComponent(String(address || '')) + '&city=' + encodeURIComponent(String(city || ''));
  return API.request('GET', '/api/locations/resolve?' + query);
};
/** 手动地址候选搜索：本地共享地点字典 + 行政区划，由用户点选确认（不依赖地图商 Key） */
API.searchPlaces = function (keyword, city, district) {
  const query = 'keyword=' + encodeURIComponent(String(keyword || '')) + '&city=' + encodeURIComponent(String(city || ''))
    + (district ? '&district=' + encodeURIComponent(String(district)) : '');
  return API.request('GET', '/api/locations/search?' + query);
};
/** 微信选点 / 手动选择确认：服务端归一化位置模型并沉淀到共享地点字典 */
API.confirmLocation = function (payload) {
  return API.request('POST', '/api/locations/confirm', payload || {}, { signed: false, timeoutMs: 8000 });
};
/** 手动补充小区 / 街道（需带真实坐标），提交后进入共享地点字典 */
API.submitLocation = function (payload) {
  return API.request('POST', '/api/locations/submit', payload || {}, { signed: false, timeoutMs: 8000 });
};
/** 某区县下的街道列表（服务端缓存，街道级精度） */
API.locationStreets = function (city, district) {
  const query = 'city=' + encodeURIComponent(String(city || '')) + '&district=' + encodeURIComponent(String(district || ''));
  return API.request('GET', '/api/locations/streets?' + query);
};
/** 当前城市商圈字典（美团商圈名称，用于定位弹层快捷选择） */
API.areas = function (city) {
  return API.request('GET', '/api/areas?city=' + encodeURIComponent(String(city || '')));
};
/** 合规 IP 城市定位：服务端按请求 IP 返回省/市（不调用微信精确位置接口） */
API.ipLocate = function () {
  return API.request('GET', '/api/locations/ip');
};

/* ============ 四级角色与代理商体系 ============ */
API.isEmployee = function () {
  const u = API.user || {};
  return u.isEmployee === true || u.role === 'employee';
};
API.rolesIntro = async function () {
  await API.ensureLogin();
  return API.request('GET', '/api/roles/intro');
};
API.roleCities = function (query) {
  const q = query || {};
  const parts = [];
  ['level', 'q', 'limit'].forEach((k) => {
    if (q[k] !== undefined && q[k] !== null && q[k] !== '') parts.push(k + '=' + encodeURIComponent(String(q[k])));
  });
  return API.request('GET', '/api/roles/cities' + (parts.length ? '?' + parts.join('&') : ''));
};
API.rolePaymentInfo = async function () {
  await API.ensureLogin();
  return API.request('GET', '/api/roles/payment-info');
};
API.applyRole = async function (body) {
  await API.ensureLogin();
  return API.request('POST', '/api/roles/apply', body || {}, { signed: true });
};
API.roleApplications = async function () {
  await API.ensureLogin();
  return API.request('GET', '/api/roles/applications');
};
API.updateRoleContact = async function (id, body) {
  await API.ensureLogin();
  return API.request('POST', '/api/roles/applications/' + encodeURIComponent(String(id || '')) + '/contact', body || {}, { signed: true });
};
API.submitRoleProof = async function (id, body) {
  await API.ensureLogin();
  return API.request('POST', '/api/roles/applications/' + encodeURIComponent(String(id || '')) + '/payment-proof', body || {}, { signed: true });
};
API.myRole = async function () {
  await API.ensureLogin();
  return API.request('GET', '/api/me/role');
};
API.regionAgentSummary = async function (opts) {
  await API.ensureLogin();
  const q = opts || {};
  const parts = [];
  if (q.agentId) parts.push('agentId=' + encodeURIComponent(q.agentId));
  if (q.cityName) parts.push('cityName=' + encodeURIComponent(q.cityName));
  return API.request('GET', '/api/me/region-agent/summary' + (parts.length ? '?' + parts.join('&') : ''));
};
API.setConsolePassword = async function (password, confirmPassword) {
  await API.ensureLogin();
  return API.request('POST', '/api/me/region-agent/console-password', { newPassword: String(password || ''), confirmPassword: String(confirmPassword || '') }, { signed: true });
};
API.ackEmployeeNotice = async function () {
  await API.ensureLogin();
  return API.request('POST', '/api/me/employee-notice-ack', {}, { signed: true });
};
API.uploadVoucher = async function (filePath, contentType) {
  await API.ensureLogin();
  let type = contentType;
  if (!type) {
    const p = String(filePath || '').toLowerCase();
    type = p.indexOf('.png') >= 0 ? 'image/png' : (p.indexOf('.webp') >= 0 ? 'image/webp' : 'image/jpeg');
  }
  const fs = wx.getFileSystemManager();
  const dataUrl = await new Promise((resolve, reject) => {
    fs.readFile({
      filePath,
      encoding: 'base64',
      success: (r) => resolve('data:' + type + ';base64,' + String(r.data || '')),
      fail: () => reject(new Error('图片读取失败，请重新选择'))
    });
  });
  return API.request('POST', '/api/roles/upload-voucher', { dataUrl }, { signed: true });
};

module.exports = API;
