const config = require('../../config');
const share = require('../../utils/share');

function parsePayload(raw) {
  const text = String(raw || '');
  if (!text) return {};
  const candidates = [];
  try { candidates.push(decodeURIComponent(text)); } catch (e) { /* 已被框架解码 */ }
  candidates.push(text);
  for (const item of candidates) {
    try {
      const obj = JSON.parse(item);
      if (obj && typeof obj === 'object') return obj;
    } catch (e) { /* 尝试下一种 */ }
  }
  return {};
}

Page({
  data: {
    appId: '',
    path: '',
    title: '',
    platform: '精选优惠',
    price: '',
    exact: true,
    fallbackUrl: '',
    clickToken: '',
    error: '',
    opening: false
  },
  onLoad(query) {
    share.init(this, query);
    const p = parsePayload(query && query.payload);
    const appId = String(p.appId || '');
    const path = String(p.path || '').replace(/^\/+/, '');
    const validAppId = /^wx[0-9a-fA-F]{16}$/.test(appId);
    const validPath = !!path && config.isSafeMiniPath(path);
    let envVersion = 'release';
    try { envVersion = (wx.getAccountInfoSync().miniProgram.envVersion) || 'release'; } catch (e) {}
    const whitelist = Array.isArray(config.TARGET_APP_IDS) ? config.TARGET_APP_IDS : [];
    let error = '';
    if (!validAppId || !validPath) error = '缺少有效的跳转参数，请返回重新点击去下单。';
    else if (whitelist.length && whitelist.indexOf(appId) < 0) {
      error = '暂时无法前往该页面，请返回重试。';
    } else if (!whitelist.length && envVersion === 'release') {
      error = '目标小程序白名单尚未配置，请联系运营配置后再试。';
    }
    let fallbackUrl = String(p.fallbackUrl || '').slice(0, 600);
    if (!/^https:\/\//i.test(fallbackUrl)) fallbackUrl = '';
    this.setData({
      appId,
      path,
      title: String(p.title || '商品 / 套餐').slice(0, 60),
      platform: String(p.platform || '精选优惠').slice(0, 20),
      price: p.price == null ? '' : String(p.price).slice(0, 20),
      exact: p.exact !== false,
      fallbackUrl,
      clickToken: String(p.clickToken || '').slice(0, 40),
      error
    });
  },
  openTarget() {
    const { appId, path, error, opening } = this.data;
    if (error || opening) return;
    this.setData({ opening: true });
    wx.navigateToMiniProgram({
      appId,
      path,
      extraData: { clickToken: this.data.clickToken || '' },
      envVersion: 'release',
      success: () => { this.setData({ opening: false }); },
      fail: (err) => {
        this.setData({ opening: false });
        const msg = (err && err.errMsg) || '跳转失败';
        const hasFallback = !!this.data.fallbackUrl;
        wx.showModal({
          title: '打开未成功',
          content: hasFallback
            ? `${msg}\n可点击「打开备用链接」在微信内直接打开，或返回重试。`
            : `${msg}\n请返回重试，或在对应小程序中手动选择商品。`,
          confirmText: hasFallback ? '打开备用链接' : '知道了',
          showCancel: hasFallback,
          success: (res) => {
            if (res.confirm && hasFallback) this.openFallback();
          }
        });
      }
    });
  },
  // 页面内直接打开备用链接（微信内置网页容器），无需用户自己打开手机浏览器
  openFallback() {
    const url = String(this.data.fallbackUrl || '').trim();
    if (!/^https?:\/\//i.test(url)) return;
    wx.navigateTo({
      url: '/pages/webview/webview?url=' + encodeURIComponent(url) + '&title=' + encodeURIComponent(this.data.title || '活动页')
    });
  },
  copyFallback() {
    if (!this.data.fallbackUrl) return;
    wx.setClipboardData({
      data: this.data.fallbackUrl,
      success: () => wx.showToast({ title: '备用链接已复制', icon: 'none' })
    });
  },
  backToApp() {
    const pages = getCurrentPages();
    if (pages.length > 1) {
      wx.navigateBack({ delta: 1 });
    } else {
      wx.reLaunch({ url: '/pages/index/index' });
    }
  },
  onShareAppMessage() { return share.friend(this, { title: '算利聚合 · 领券省钱 · 自购返现' }); },
  onShareTimeline() { return share.timeline(this, { title: '算利聚合 · 领券省钱 · 自购返现' }); }
});
