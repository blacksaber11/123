/**
 * 活动入口直达缓存：
 * - 页面展示领券活动时后台预取转链结果；
 * - 用户点击活动卡时若入口已就绪，直接同步调起目标小程序（无活动详情中转页、无二次点击）；
 * - 未就绪时由调用方回退到活动详情页（详情页内点击“立即领券下单”也会直接打开）。
 */
const API = require('./api');
const config = require('../config');

const ACTIVITY_TTL = 5 * 60 * 1000;
const MAX_CONCURRENT = 3;
const activityCache = new Map();
const activityInflight = new Map();
const pendingJobs = [];
let activeJobs = 0;

function activityKey(id, ct) {
  return String(id || '') + '|' + String(ct || '');
}

function miniFromActivityRes(res) {
  if (!res) return null;
  const miniRaw = res.miniProgram || {};
  const appId = String(res.targetAppId || miniRaw.appId || '').trim();
  const miniPath = String(res.miniPath || miniRaw.path || '').replace(/^\/+/, '');
  if (!appId || !config.isAllowedTargetAppId(appId) || !config.isSafeMiniPath(miniPath)) return null;
  return { appId, path: miniPath, clickToken: String(res.clickToken || res.sid || '') };
}

function getActivityRes(id, ct) {
  const hit = activityCache.get(activityKey(id, ct));
  if (!hit || Date.now() - hit.at > ACTIVITY_TTL) return null;
  return hit.res;
}

function setActivityRes(id, ct, res) {
  if (!id || !res) return;
  activityCache.set(activityKey(id, ct), { at: Date.now(), res });
}

function pump() {
  while (activeJobs < MAX_CONCURRENT && pendingJobs.length) {
    const job = pendingJobs.shift();
    activeJobs += 1;
    Promise.resolve()
      .then(job.run)
      .then(job.resolve, job.reject)
      .catch(() => null)
      .then(() => {
        activeJobs -= 1;
        pump();
      });
  }
}

/** 预取单个活动入口（带并发限制与内存缓存） */
function prefetchActivity(id, opts = {}) {
  const idStr = String(id || '');
  if (!idStr) return Promise.resolve(null);
  const ct = String(opts.ct || '');
  const key = activityKey(idStr, ct);
  const cached = getActivityRes(idStr, ct);
  if (cached) return Promise.resolve(cached);
  if (activityInflight.has(key)) return activityInflight.get(key);
  const run = () => API.ensureLogin()
    .then(() => API.activityLink(idStr, ct ? { clickToken: ct } : {}))
    .then((res) => {
      if (res) setActivityRes(idStr, ct, res);
      return res || null;
    });
  const p = new Promise((resolve, reject) => {
    pendingJobs.push({ run, resolve, reject });
    pump();
  }).finally(() => { activityInflight.delete(key); });
  activityInflight.set(key, p);
  return p;
}

/** 批量预取活动入口（去重、限量、队列执行，避免集中请求压力） */
function prefetchActivities(list, opts = {}) {
  const seen = {};
  const ids = [];
  (list || []).forEach((item) => {
    const id = String((item && typeof item === 'object') ? (item.id || item.activityId || '') : (item || ''));
    if (!id || seen[id]) return;
    seen[id] = 1;
    ids.push(id);
  });
  ids.slice(0, 12).forEach(id => { prefetchActivity(id, opts).catch(() => null); });
}

/** 若入口已预取且为白名单小程序，直接同步打开目标小程序；否则返回 false 交由调用方兜底 */
function openActivity(id, opts = {}) {
  const idStr = String(id || '');
  if (!idStr) return false;
  const ct = String(opts.ct || '');
  const res = getActivityRes(idStr, ct);
  const mini = miniFromActivityRes(res);
  if (!mini) return false;
  try { require('./prefs').trackActivity(opts.act || { id: idStr }, 'jump'); } catch (e) { /* 忽略偏好记录失败 */ }
  const fallback = () => {
    wx.navigateTo({ url: '/pages/activity/activity?id=' + encodeURIComponent(idStr) + '&go=1' });
  };
  const navOpts = {
    appId: mini.appId,
    extraData: { clickToken: mini.clickToken || '', from: 'cps_activity' },
    envVersion: 'release',
    fail: fallback
  };
  if (mini.path) navOpts.path = mini.path;
  wx.navigateToMiniProgram(navOpts);
  return true;
}

module.exports = {
  prefetchActivity,
  prefetchActivities,
  openActivity,
  getActivityRes,
  setActivityRes,
  miniFromActivityRes
};
