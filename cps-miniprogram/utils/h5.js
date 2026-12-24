/**
 * 小程序通用路由 / 令牌校验 / 登录凭证工具（原生页面使用，不再承载 H5）
 */
const SAFE_ROUTE = /^[A-Za-z0-9_\-/]{1,160}$/;
const SAFE_TOKEN = /^[A-Za-z0-9_\-]{1,80}$/;

function envVersion() {
  try {
    return (wx.getAccountInfoSync().miniProgram.envVersion) || 'release';
  } catch (e) {
    return 'release';
  }
}

function safeRoute(route) {
  const r = String(route || 'home').replace(/^\/+/, '');
  return SAFE_ROUTE.test(r) ? r : 'home';
}

function safeToken(value) {
  const v = String(value || '');
  return SAFE_TOKEN.test(v) ? v : '';
}

function getWxCode() {
  return new Promise((resolve) => {
    if (!wx || typeof wx.login !== 'function') { resolve(''); return; }
    wx.login({
      success: (res) => resolve((res && res.code) || ''),
      fail: () => resolve('')
    });
  });
}

function rememberEntry(path, query) {
  try {
    const app = getApp();
    if (!app || !app.globalData) return;
    const clean = {};
    Object.keys(query || {}).forEach((k) => { if (k !== 'wxcode') clean[k] = query[k]; });
    app.globalData.lastEntry = { path, query: clean };
  } catch (e) { /* 忽略 */ }
}

function getLastEntry() {
  try {
    const app = getApp();
    return (app && app.globalData && app.globalData.lastEntry) || { path: '/pages/index/index', query: {} };
  } catch (e) {
    return { path: '/pages/index/index', query: {} };
  }
}

function buildQueryString(query) {
  const q = [];
  Object.keys(query || {}).forEach((k) => {
    const v = query[k];
    if (v === undefined || v === null || v === '') return;
    q.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(v)));
  });
  return q.join('&');
}

function isOffline() {
  try {
    const app = getApp();
    return !!(app && app.globalData && app.globalData.offline);
  } catch (e) { return false; }
}

module.exports = {
  envVersion,
  safeRoute,
  safeToken,
  getWxCode,
  rememberEntry,
  getLastEntry,
  buildQueryString,
  isOffline
};
