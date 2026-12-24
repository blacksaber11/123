const config = require('./config');
const API = require('./utils/api');
const userProfile = require('./utils/userProfile');

function captureInvite(options) {
  try {
    const q = (options && options.query) || {};
    if (q.inviteCode) API.setPendingInvite(q.inviteCode);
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
  if (!API.token && !API.user) return;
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
    homeSeq: 0
  },
  /** 页面可在拿到后端 user 后调用，统一同步推荐画像 */
  syncUserProfile(user) {
    return syncUserProfile(user);
  },
  onLaunch(options) {
    captureInvite(options);
    // 冷启动若已有本地 user 数据，先同步一次画像（登录/资料更新返回时会再次同步）
    if (API.user) syncUserProfile(API.user);
    flushInvite();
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
  }
});
