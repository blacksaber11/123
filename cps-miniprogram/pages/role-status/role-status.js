const API = require('../../utils/api');
const share = require('../../utils/share');

function money(cents) {
  return (Number(cents || 0) / 100).toFixed(2).replace(/\.00$/, '');
}
function fmtTime(ms) {
  const n = Number(ms || 0);
  if (!n) return '';
  const d = new Date(n + 8 * 3600000);
  const p = (x) => (x < 10 ? '0' + x : String(x));
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}
function errText(e, fallback) {
  const msg = String((e && e.message) || '');
  return /[\u4e00-\u9fa5]/.test(msg) ? msg : (fallback || '操作失败，请稍后重试');
}
const STATUS_CLS = {
  pending_review: 'orange', pending_pay: 'orange', pending_activate: 'orange',
  active: 'green', rejected: 'red', cancelled: ''
};

Page({
  data: {
    loading: true,
    error: '',
    isEmployee: false,
    role: null,
    metrics: null,
    applications: [],
    paymentInfo: '',
    submittingId: '',
    previewUrl: '',
    contactAppId: '',
    contactAppStatus: '',
    contactPhone: '',
    contactWechat: '',
    contactMissing: false,
    savingContact: false
  },
  onLoad() { share.init(this); this.load(); },
  onShow() { if (this._loaded) this.load(); },
  onPullDownRefresh() { this.load().then(() => { if (wx.stopPullDownRefresh) wx.stopPullDownRefresh(); }); },
  async load() {
    if (!this.data.role) this.setData({ loading: true, error: '' });
    try {
      await API.ensureLogin();
      if (API.isEmployee()) {
        this.setData({ loading: false, isEmployee: true, role: null, applications: [] });
        return;
      }
      const [me, apps, intro] = await Promise.all([
        API.myRole(),
        API.roleApplications().catch(() => []),
        API.rolesIntro().catch(() => null)
      ]);
      const list = (Array.isArray(apps) ? apps : []).map((a, i) => ({
        key: 'app_' + (a.id || i),
        id: a.id,
        roleLabel: a.roleLabel || '',
        cityName: a.cityName || '',
        planName: a.planName || '',
        priceYuan: a.priceYuan || money(a.priceCents),
        status: a.status,
        statusLabel: a.statusLabel || a.status,
        statusCls: STATUS_CLS[a.status] !== undefined ? STATUS_CLS[a.status] : '',
        payContent: (a.payInfo && a.payInfo.content) || (intro && intro.paymentInfo && intro.paymentInfo.content) || '',
        proofUrl: (a.proof && a.proof.voucherUrl) || '',
        proofRejectReason: (a.proof && a.proof.rejectReason) || '',
        rejectReason: a.rejectReason || '',
        reviewNote: a.reviewNote || '',
        contactPhone: a.contactPhone || '',
        contactWechat: a.contactWechat || '',
        createdAtText: fmtTime(a.createdAt),
        expireAtText: a.expireAt ? new Date(Number(a.expireAt)).toISOString().slice(0, 10) : '',
        canProof: ['pending_pay', 'pending_activate'].includes(a.status),
        canReapply: ['rejected', 'cancelled'].includes(a.status)
      }));
      const role = {
        role: me.role,
        roleLabel: me.roleLabel || '普通用户',
        opened: !!me.opened,
        level: Number(me.level) || 1,
        expireAtText: me.expireAtText || '',
        serviceCity: me.serviceCity || '',
        isLeader: !!me.isLeader
      };
      const rawM = me.metrics || null;
      const metrics = rawM ? {
        openedDays: Number(rawM.openedDays || 0),
        teamCount: Number(rawM.teamCount || 0),
        teamOrderCount30d: Number(rawM.teamOrderCount30d || 0),
        teamGmvYuan: money(rawM.teamGmv30d),
        totalValidOrders: Number(rawM.totalValidOrders || 0)
      } : null;
      this._loaded = true;
      const pendingApp = list.find(a => ['pending_review', 'pending_pay', 'pending_activate'].includes(a.status)) || null;
      this.setData({
        loading: false,
        error: '',
        isEmployee: false,
        role,
        metrics,
        applications: list,
        paymentInfo: (intro && intro.paymentInfo && intro.paymentInfo.content) || '',
        contactAppId: pendingApp ? pendingApp.id : '',
        contactAppStatus: pendingApp ? pendingApp.status : '',
        contactPhone: pendingApp ? (pendingApp.contactPhone || '') : '',
        contactWechat: pendingApp ? (pendingApp.contactWechat || '') : '',
        contactMissing: pendingApp ? (!pendingApp.contactPhone && !pendingApp.contactWechat) : false
      });
    } catch (e) {
      this.setData({ loading: false, error: errText(e, '加载角色信息失败，请稍后重试') });
    }
  },
  async uploadProof(e) {
    const id = String(e.currentTarget.dataset.id || '');
    const app = this.data.applications.find(a => a.id === id);
    if (!app || this.data.submittingId) return;
    if (app.status === 'pending_activate') {
      wx.showToast({ title: '凭证已提交，等待平台确认收款', icon: 'none' });
      return;
    }
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sizeType: ['compressed'],
      success: async (res) => {
        const file = (res.tempFiles || [])[0];
        if (!file || !file.tempFilePath) return;
        this.setData({ submittingId: id });
        wx.showLoading({ title: '上传中…', mask: true });
        try {
          const up = await API.uploadVoucher(file.tempFilePath);
          if (!up || !up.url) throw new Error('凭证上传失败，请重试');
          await API.submitRoleProof(id, { voucherUrl: up.url, method: 'wechat' });
          wx.hideLoading();
          wx.showToast({ title: '凭证已提交', icon: 'success' });
          await this.load();
        } catch (err) {
          wx.hideLoading();
          wx.showToast({ title: errText(err, '上传失败，请稍后重试'), icon: 'none', duration: 2200 });
        } finally {
          this.setData({ submittingId: '' });
        }
      }
    });
  },
  previewProof(e) {
    const url = String(e.currentTarget.dataset.url || '');
    if (!url) return;
    wx.previewImage({ urls: [url], current: url });
  },
  goRegionAgent() {
    wx.navigateTo({ url: '/pages/region-agent/region-agent' });
  },
  onContactPhoneInput(e) {
    this.setData({ contactPhone: String((e.detail && e.detail.value) || '').trim() });
  },
  onContactWechatInput(e) {
    this.setData({ contactWechat: String((e.detail && e.detail.value) || '').trim() });
  },
  async saveContact() {
    const id = this.data.contactAppId;
    if (!id || this.data.savingContact) return;
    const phone = String(this.data.contactPhone || '').trim().replace(/[\s-]/g, '');
    const wechat = String(this.data.contactWechat || '').trim();
    if (phone && !/^1[3-9]\d{9}$/.test(phone)) { wx.showToast({ title: '请填写正确的 11 位手机号', icon: 'none' }); return; }
    if (!phone && !wechat) { wx.showToast({ title: '请填写联系电话或微信号', icon: 'none' }); return; }
    this.setData({ savingContact: true });
    try {
      const body = { contactPhone: phone, contactWechat: wechat };
      await API.updateRoleContact(id, body);
      wx.showToast({ title: '联系方式已保存', icon: 'success' });
      await this.load();
    } catch (e) {
      wx.showToast({ title: errText(e, '保存失败，请稍后重试'), icon: 'none' });
    } finally {
      this.setData({ savingContact: false });
    }
  },
  reapply(e) {
    const role = String(e.currentTarget.dataset.role || '');
    if (!role) return;
    wx.navigateTo({ url: '/pages/role-apply/role-apply?role=' + encodeURIComponent(role) });
  },
  goApps() {
    wx.navigateTo({ url: '/pages/role-intro/role-intro' });
  },
  retry() { this.load(); },
  copyPay() {
    if (!this.data.paymentInfo) return;
    wx.setClipboardData({ data: this.data.paymentInfo });
  },
  onShareAppMessage() { return share.friend(this, { title: '算利聚合 · 身份与收益' }); },
  onShareTimeline() { return share.timeline(this, { title: '算利聚合 · 身份与收益' }); }
});
