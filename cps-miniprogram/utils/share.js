const API = require('./api');

const DEFAULT_TITLE = '算利聚合 · 领券省钱 · 自购返现';

function decodeSafe(v) {
  const raw = String(v == null ? '' : v).trim();
  if (!raw) return '';
  try { return decodeURIComponent(raw); } catch (e) { return raw; }
}

function pickInviteCode(query) {
  const q = query && typeof query === 'object' ? query : {};
  if (q.inviteCode != null && String(q.inviteCode).trim()) return decodeSafe(q.inviteCode);
  for (const k of Object.keys(q)) {
    if (k.toLowerCase() === 'invitecode' && q[k] != null && String(q[k]).trim()) return decodeSafe(q[k]);
  }
  return '';
}

function stripInviteParam(path) {
  let p = String(path || '');
  const qIndex = p.indexOf('?');
  if (qIndex < 0) return p;
  const base = p.slice(0, qIndex);
  const query = p.slice(qIndex + 1).split('&').filter((pair) => {
    if (!pair) return false;
    const key = decodeSafe(pair.split('=')[0]).toLowerCase();
    return key !== 'invitecode';
  }).join('&');
  return query ? (base + '?' + query) : base;
}

function encodeQuery(obj) {
  const parts = [];
  for (const k of Object.keys(obj || {})) {
    const v = obj[k];
    if (v === undefined || v === null || v === '') continue;
    parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(v)));
  }
  return parts.join('&');
}

function parseQueryString(str) {
  const out = {};
  String(str || '').replace(/^\?/, '').split('&').forEach((pair) => {
    if (!pair) return;
    const i = pair.indexOf('=');
    const k = decodeSafe(i >= 0 ? pair.slice(0, i) : pair);
    const v = i >= 0 ? decodeSafe(pair.slice(i + 1)) : '';
    if (k) out[k] = v;
  });
  return out;
}

function cleanQuery(query) {
  const out = {};
  const src = query && typeof query === 'object' ? query : {};
  for (const k of Object.keys(src)) {
    if (k.toLowerCase() === 'invitecode') continue;
    if (src[k] === undefined || src[k] === null || src[k] === '') continue;
    out[k] = src[k];
  }
  return out;
}

/**
 * 邀请码落库 + 立即按规则绑定（优先复用 app.js 的全局登录/绑定流程，这里只做页面级兜底）：
 * 已登录用户直接提交绑定；未登录用户静默微信登录后提交，服务端会按已有规则判断是否可绑定。
 */
function captureInvite(query) {
  const code = pickInviteCode(query);
  if (!code) return '';
  API.setPendingInvite(code);
  const bind = () => {
    if (typeof API.bindPendingInvite !== 'function') return;
    Promise.resolve(API.bindPendingInvite()).catch(() => {});
  };
  try {
    if (API.token && API.user) bind();
    else if (typeof API.ensureLogin === 'function') {
      API.ensureLogin().then(() => bind()).catch(() => {});
    }
  } catch (e) { /* 忽略 */ }
  return code;
}

/** 打开当前页右上角「分享给朋友 + 分享到朋友圈」入口 */
function enableShareMenu() {
  try {
    if (typeof wx !== 'undefined' && wx.showShareMenu) {
      wx.showShareMenu({ withShareTicket: false, menus: ['shareAppMessage', 'shareTimeline'] });
    }
  } catch (e) { /* 低版本基础库忽略 */ }
}

/** 页面 onLoad / onShow 开头调用：记录页面参数、落库邀请码并开启好友/朋友圈分享 */
function init(page, query) {
  captureInvite(query);
  if (page && typeof page === 'object') {
    const src = query && typeof query === 'object' ? query : (page.__shareQuery || {});
    page.__shareQuery = cleanQuery(src);
  }
  enableShareMenu();
}

function currentPath(page) {
  const route = page && page.route ? String(page.route) : '';
  if (!route) return '/pages/index/index';
  const q = encodeQuery(cleanQuery((page && page.__shareQuery) || {}));
  return '/' + route + (q ? '?' + q : '');
}

/** 生成「分享给好友」卡片：默认分享当前页面，自动附带当前用户可用的邀请码 */
function friend(page, opts) {
  const o = opts || {};
  const title = String(o.title || '').trim() || DEFAULT_TITLE;
  const rawPath = o.path ? String(o.path) : currentPath(page);
  const path = API.sharePath(o.path ? rawPath : stripInviteParam(rawPath));
  const out = { title, path };
  if (o.imageUrl) out.imageUrl = o.imageUrl;
  return out;
}

/** 生成「分享到朋友圈」内容：保持当前页面路径，合并页面参数并附带当前用户邀请码 */
function timeline(page, opts) {
  const o = opts || {};
  const title = String(o.title || '').trim() || DEFAULT_TITLE;
  const base = o.replaceQuery ? {} : cleanQuery((page && page.__shareQuery) || {});
  const extra = typeof o.query === 'string' ? parseQueryString(o.query) : (o.query && typeof o.query === 'object' ? o.query : {});
  const merged = Object.assign({}, base, cleanQuery(extra));
  const code = o.code || API.myShareCode();
  if (code) merged.inviteCode = code;
  const out = { title, query: encodeQuery(merged) };
  if (o.imageUrl) out.imageUrl = o.imageUrl;
  return out;
}

module.exports = {
  DEFAULT_TITLE,
  init,
  captureInvite,
  enableShareMenu,
  friend,
  timeline,
  currentPath,
  pickInviteCode
};
