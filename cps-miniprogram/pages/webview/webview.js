const share = require('../../utils/share');

function safeDecode(v) {
  const s = String(v || '');
  try { return decodeURIComponent(s); } catch (e) { return s; }
}

function normalizeUrl(raw) {
  const u = String(raw || '').trim();
  if (/^https:\/\//i.test(u)) return u;
  if (/^http:\/\//i.test(u)) return u.replace(/^http:\/\//i, 'https://');
  return '';
}

Page({
  data: {
    url: '',
    rawUrl: '',
    title: '',
    error: false
  },
  onLoad(query) {
    share.init(this, query);
    const rawUrl = safeDecode(query && query.url);
    const url = normalizeUrl(rawUrl);
    const title = safeDecode(query && query.title).slice(0, 30) || '活动页';
    wx.setNavigationBarTitle({ title });
    if (!url) {
      this.setData({ url: '', rawUrl, title, error: true });
      return;
    }
    this.setData({ url, rawUrl, title, error: false });
  },
  onWebLoad() {
    // 网页加载成功后保持 web-view 正常展示
  },
  onWebError() {
    this.setData({ error: true });
  },
  copyLink() {
    const url = this.data.rawUrl || this.data.url;
    if (!url) return;
    wx.setClipboardData({
      data: url,
      success: () => wx.showToast({ title: '链接已复制', icon: 'none' })
    });
  },
  backToPrev() {
    const pages = getCurrentPages();
    if (pages.length > 1) wx.navigateBack({ delta: 1 });
    else wx.reLaunch({ url: '/pages/index/index' });
  },
  onShareAppMessage() { return share.friend(this, { title: this.data.title || '算利聚合 · 活动页' }); },
  onShareTimeline() { return share.timeline(this, { title: this.data.title || '算利聚合 · 活动页' }); }
});
