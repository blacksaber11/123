const API = require('../../utils/api');
const share = require('../../utils/share');

Page({
  data: {
    message: '正在重新登录并恢复访问…',
    loading: true,
    failed: false
  },
  onLoad(query) {
    share.init(this, query);
    let redirect = '/pages/index/index';
    if (query && query.redirect) {
      try { redirect = decodeURIComponent(String(query.redirect)); } catch (e) { redirect = '/pages/index/index'; }
    }
    if (!/^\/pages\//.test(redirect)) redirect = '/pages/index/index';
    this._redirect = redirect;
    this.refresh();
  },
  async refresh() {
    this.setData({ loading: true, failed: false, message: '正在重新登录并恢复访问…' });
    try {
      await API.login({ force: true });
      wx.reLaunch({
        url: this._redirect || '/pages/index/index',
        fail: () => wx.reLaunch({ url: '/pages/index/index' })
      });
    } catch (e) {
      this.setData({ loading: false, failed: true, message: (e && e.message) || '登录失败，请检查网络后重试' });
    }
  },
  goHome() { wx.reLaunch({ url: '/pages/index/index' }); },
  onShareAppMessage() { return share.friend(this, { title: '算利聚合 · 领券省钱 · 自购返现', path: '/pages/index/index' }); },
  onShareTimeline() { return share.timeline(this, { title: '算利聚合 · 领券省钱 · 自购返现', replaceQuery: true }); }
});
