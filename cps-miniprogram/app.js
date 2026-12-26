const config = require('./config');
const API = require('./utils/api');
const userProfile = require('./utils/userProfile');
const location = require('./utils/location');

function captureInvite(options) {
  try {
    const q = (options && options.query) || {};
    let code = q.inviteCode;
    if (!code) {
      for (const k of Object.keys(q)) {
        if (k.toLowerCase() === 'invitecode') { code = q[k]; break; }
      }
    }
    if (code) API.setPendingInvite(code);
  } catch (e) { /* 忽略 */ }
}

/** 后端用户资料（gender / ageGroup）统一同步到本机推荐画像，供推荐组件冷启动使用 */
function syncUserProfile(user) {
  try {
    return userProfile.syncFromUser(user || API.user);
  } catch (e) {
    return userProfile.get();
  }
}

function flushInvite() {
  // 带着邀请码打开任意分享页时，即使还没登录也立即静默登录并按规则绑定邀请人
  if (!API.token && !API.user) {
    if (!API.hasPendingInvite || !API.hasPendingInvite()) return;
  }
  try {
    API.ensureLogin().then((u) => {
      syncUserProfile(u || API.user);
      return API.bindPendingInvite();
    }).catch(() => {});
  } catch (e) { /* 忽略 */ }
}

App({
  globalData: {
    config,
    offline: false,
    lastEntry: { path: '/pages/index/index', query: {} },
    devOverride: {},
    // 首页显示次数：搜索页 / 频道页据此判断是否从主页重新进入，从而重置搜索词与品类选择
    homeSeq: 0,
    ipReady: null,
    ipPending: false
  },
  /** 页面可在拿到后端 user 后调用，统一同步推荐画像 */
  syncUserProfile(user) {
    return syncUserProfile(user);
  },
  /**
   * 启动 / 回到前台定位：
   * 已有上次保存的位置（定位过一次后）直接复用，不重新识别、不覆盖；
   * 只有首次没有本地位置时才按请求 IP 识别所在城市。
   */
  refreshIpLocation() {
    try {
      const saved = location.cached();
      if (saved && saved.city) {
        this.globalData.ipPending = false;
        this.globalData.ipReady = Promise.resolve(saved);
        return this.globalData.ipReady;
      }
      const p = location.refreshIpCity().catch(() => null);
      this.globalData.ipPending = location.isIpRefreshing();
      const tracked = p.finally(() => { this.globalData.ipPending = false; });
      this.globalData.ipReady = tracked;
      return tracked;
    } catch (e) {
      this.globalData.ipPending = false;
      return Promise.resolve(null);
    }
  },
  onLaunch(options) {
    captureInvite(options);
    // 冷启动若已有本地 user 数据，先同步一次画像（登录/资料更新返回时会再次同步）
    if (API.user) syncUserProfile(API.user);
    flushInvite();
    // 已有保存位置直接复用；首次无位置才按 IP 识别所在城市
    this.refreshIpLocation();
    try {
      wx.getNetworkType({
        success: (res) => { this.globalData.offline = res.networkType === 'none'; }
      });
      wx.onNetworkStatusChange((res) => {
        this.globalData.offline = !res.isConnected;
        if (!res.isConnected) {
          wx.showToast({ title: '网络已断开，请检查网络', icon: 'none' });
        }
      });
      if (wx.onError) {
        wx.onError((msg) => { console.error('[mini-program error]', msg); });
      }
      if (wx.onUnhandledRejection) {
        wx.onUnhandledRejection((res) => { console.error('[mini-program unhandledRejection]', res && res.reason); });
      }
    } catch (e) { /* 基础库兼容兜底 */ }
  },
  onShow(options) {
    captureInvite(options);
    flushInvite();
    // 回到前台复用上次位置（已有位置不重新定位）
    this.refreshIpLocation();
  }
});
