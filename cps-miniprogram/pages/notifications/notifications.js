const API = require('../../utils/api');
const share = require('../../utils/share');

function fmtTime(ms) {
  const n = Number(ms || 0);
  if (!n) return '';
  const d = new Date(n + 8 * 3600000);
  const p = (x) => (x < 10 ? '0' + x : String(x));
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

Page({
  data: {
    loading: true,
    items: [],
    unread: 0
  },
  onLoad() { share.init(this); this.load(); },
  onShow() { if (this._loaded) this.load(); },
  onPullDownRefresh() {
    this.load().then(() => { if (wx.stopPullDownRefresh) wx.stopPullDownRefresh(); });
  },
  async load() {
    if (!this._loaded) this.setData({ loading: true });
    try {
      await API.ensureLogin();
      const list = await API.notifications();
      const arr = (Array.isArray(list) ? list : []).map((n, i) => ({
        key: n.id || ('n' + i),
        title: n.title || '消息通知',
        content: n.content || '',
        type: n.type || '',
        read: !!n.read,
        timeText: fmtTime(n.createdAt)
      }));
      const unread = arr.filter(x => !x.read).length;
      this._loaded = true;
      this.setData({ loading: false, items: arr, unread });
      if (unread > 0) {
        try {
          await API.readAllNotifications();
          this.setData({ items: arr.map(x => Object.assign({}, x, { read: true })), unread: 0 });
        } catch (e) { /* 已读上报失败不影响消息展示 */ }
      }
    } catch (e) {
      this._loaded = true;
      this.setData({ loading: false });
      wx.showToast({ title: '加载消息失败，请稍后重试', icon: 'none' });
    }
  },
  retry() { this.load(); },
  onShareAppMessage() { return share.friend(this, { title: '算利聚合 · 消息通知' }); },
  onShareTimeline() { return share.timeline(this, { title: '算利聚合 · 消息通知' }); }
});
