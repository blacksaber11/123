const API = require('../../utils/api');
const share = require('../../utils/share');

function pad(n) { return n < 10 ? '0' + n : String(n); }
function timeText(ts) {
  const n = Number(ts);
  if (!n) return '';
  const d = new Date(n);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

Page({
  data: {
    loading: false,
    loggedIn: false,
    acting: false,
    config: { enabled: false, mode: 'manual', modeLabel: '手动分账', autoPayoutReady: false, profitSharingReady: false, note: '' },
    summary: { totalYuan: '0.00', totalBeans: 0, pendingYuan: '0.00', pendingBeans: 0, recordsCount: 0, payoutsCount: 0 },
    records: [],
    payouts: []
  },

  onShow() {
    share.init(this);
    this.setData({ loggedIn: !!API.token });
    this.load();
  },

  async onPullDownRefresh() {
    await this.load();
    wx.stopPullDownRefresh();
  },

  async load() {
    if (!API.token) {
      this.setData({ loggedIn: false });
      return;
    }
    this.setData({ loading: true });
    try {
      const res = await API.profitSharingOverview();
      const records = (res.records || []).map(r => ({ ...r, timeText: timeText(r.creditedAt || r.createdAt) }));
      const payouts = (res.payouts || []).map(p => ({ ...p, timeText: timeText(p.paidAt || p.createdAt) }));
      this.setData({
        loggedIn: true,
        config: res.config || this.data.config,
        summary: res.summary || this.data.summary,
        records,
        payouts
      });
    } catch (e) {
      wx.showToast({ title: (e && e.message) || '加载失败，请稍后重试', icon: 'none' });
    } finally {
      this.setData({ loading: false });
    }
  },

  async loginNow() {
    if (this.data.acting) return;
    this.setData({ acting: true });
    try {
      await API.ensureLogin();
      await this.load();
    } catch (e) {
      wx.showToast({ title: (e && e.message) || '登录失败', icon: 'none' });
    } finally {
      this.setData({ acting: false });
    }
  },

  goWithdraw() {
    wx.navigateTo({ url: '/pages/sub/sub?type=withdraw' });
  },

  goOrders() {
    wx.switchTab({ url: '/pages/orders/orders', fail: () => wx.reLaunch({ url: '/pages/orders/orders' }) });
  },
  onShareAppMessage() { return share.friend(this, { title: '算利聚合 · 推广收益随时查' }); },
  onShareTimeline() { return share.timeline(this, { title: '算利聚合 · 推广收益随时查' }); }
});
