const h5 = require('../../utils/h5');
const API = require('../../utils/api');
const share = require('../../utils/share');

function parsePayload(raw) {
  const text = String(raw || '');
  if (!text || text.length > 4096) return {};
  const candidates = [];
  try { candidates.push(decodeURIComponent(text)); } catch (e) { /* 框架可能已解码 */ }
  candidates.push(text);
  for (let i = 0; i < candidates.length; i++) {
    try {
      const obj = JSON.parse(candidates[i]);
      if (obj && typeof obj === 'object') return obj;
    } catch (e) { /* 尝试下一种 */ }
  }
  return {};
}

Page({
  data: {
    title: '算利聚合',
    text: '',
    pageType: '',
    path: '',
    error: ''
  },
  onLoad(query) {
    share.init(this, query);
    const p = parsePayload(query && query.payload);
    const pageType = String(p.page || '');
    const id = h5.safeToken(p.id);
    const ct = h5.safeToken(p.ct);
    const code = h5.safeToken(p.code);
    const title = String(p.title || '算利聚合').slice(0, 60);
    const text = String(p.text || '').slice(0, 180);
    let path = '';
    if (pageType === 'product' && id && ct) {
      path = '/pages/product/product?id=' + encodeURIComponent(id) + '&ct=' + encodeURIComponent(ct);
    } else if (pageType === 'activity' && id && ct) {
      path = '/pages/activity/activity?id=' + encodeURIComponent(id) + '&ct=' + encodeURIComponent(ct);
    } else if (pageType === 'team-join' && code) {
      path = '/pages/team-join/team-join?code=' + encodeURIComponent(code);
    }
    if (!path) {
      this.setData({ error: '分享参数无效或已过期，请返回重新生成分享链接。' });
      return;
    }
    this.setData({ title, text, pageType, path });
  },
  onShareAppMessage() {
    if (this.data.error) {
      return share.friend(this, { title: '算利聚合 · 领券省钱 · 自购返现', path: '/pages/index/index' });
    }
    return share.friend(this, { title: this.data.title || '算利聚合', path: this.data.path });
  },
  onShareTimeline() {
    const title = this.data.error ? '算利聚合 · 领券省钱 · 自购返现' : (this.data.title || '算利聚合');
    return share.timeline(this, { title });
  },
  back() {
    const pages = getCurrentPages();
    if (pages.length > 1) wx.navigateBack({ delta: 1 });
    else wx.reLaunch({ url: '/pages/index/index' });
  }
});
