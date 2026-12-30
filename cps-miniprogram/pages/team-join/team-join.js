const API = require('../../utils/api');
const share = require('../../utils/share');
const legalDocs = require('../../utils/legalDocs');
const h5 = require('../../utils/h5');
const nav = require('../../utils/nav');

// 错误提示中性化：优先使用服务端中文提示，避免暴露英文错误码
function friendlyErr(e, fallback) {
  const m = String((e && e.message) || '');
  if (m && /[\u4e00-\u9fa5]/.test(m) && m.length <= 60) return m;
  const map = { // 常见错误码兜底文案
    BAD_REQUEST: '邀请码格式不正确或不可用，请核对后重试', CONFLICT: '当前已绑定其他邀请人，或团队关系处于锁定期',
    FORBIDDEN: '当前账号暂不可绑定邀请关系', NOT_FOUND: '邀请码无效或已过期', UNAUTHORIZED: '登录已失效，请重新登录',
    NETWORK: '网络异常，请检查网络后重试'
  };
  return map[e && e.code] || fallback || '操作失败，请稍后重试';
}

Page({
  data: {
    loading: true,
    error: '',
    code: '',
    card: null,
    agreed: false,
    acting: false,
    joined: false,
    message: '',
    bindCode: '',
    bindMsg: '',
    bindOk: false,
    binding: false,
    docSheet: null
  },
  onLoad(query) {
    share.init(this, query);
    const code = h5.safeToken(query && query.code ? String(query.code) : '');
    this._code = code.toUpperCase();
    this.setData({ code: this._code });
    if (!this._code) {
      // 无团队邀请码时展示手动输入邀请码绑定好友
      this.setData({ loading: false });
      return;
    }
    this.loadCard();
  },
  async loadCard() {
    this.setData({ loading: true, error: '' });
    try {
      await API.ensureLogin();
      const card = await API.teamCard(this._code);
      this.setData({
        loading: false,
        card: {
          teamName: card.teamName || '团队',
          leaderNickname: card.leaderNickname || '团长',
          memberCount: card.memberCount != null ? card.memberCount : '',
          teamDescription: card.teamDescription || '',
          leaderInitial: String(card.leaderNickname || '团').slice(0, 1)
        }
      });
    } catch (e) {
      this.setData({ loading: false, error: friendlyErr(e, '团队邀请加载失败，请稍后重试') });
    }
  },
  /* ===== 手动输入邀请码绑定好友（不改变团队关系） ===== */
  onBindCodeInput(e) {
    const v = String((e.detail && e.detail.value) || '').trim().toUpperCase();
    this.setData({ bindCode: v, bindMsg: '', bindOk: false });
  },
  async bindInvite() {
    if (this.data.binding) return;
    const code = String(this.data.bindCode || '').trim().toUpperCase();
    if (!code) { this.setData({ bindMsg: '请先输入邀请码', bindOk: false }); return; }
    if (code.length < 4 || code.length > 16) { this.setData({ bindMsg: '邀请码格式不正确，请核对后重新输入', bindOk: false }); return; }
    this.setData({ binding: true, bindMsg: '', bindOk: false });
    try {
      await API.ensureLogin();
      await API.request('POST', '/api/invites/bind', { inviteCode: code });
      this.setData({ bindOk: true, bindMsg: '绑定成功：15 天内下单计入归因与等级统计（不按人头计酬）；期间不可改绑，超过 15 天未下单自动解绑后可重新绑定。' });
      wx.showToast({ title: '绑定成功', icon: 'success' });
    } catch (e) {
      // 无效码 / 自己邀请自己 / 已绑定 / 锁定期等由服务端中文提示，英文错误码兜底
      this.setData({ bindMsg: friendlyErr(e, '绑定失败，请核对邀请码后重试'), bindOk: false });
    } finally {
      this.setData({ binding: false });
    }
  },
  toggleAgree() { this.setData({ agreed: !this.data.agreed }); },
  openDoc(e) {
    const name = String((e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.name) || '团规');
    const paragraphs = legalDocs.DOCS[name] || legalDocs.DOCS['团规'] || [];
    this.setData({ docSheet: { name, paragraphs } });
  },
  closeDoc() { this.setData({ docSheet: null }); },
  async join() {
    if (this.data.acting || this.data.joined) return;
    if (!this.data.agreed) {
      wx.showToast({ title: '请先阅读并勾选同意《团规》与《信息授权》', icon: 'none' });
      return;
    }
    this.setData({ acting: true });
    try {
      await API.ensureLogin();
      const me = await API.overview();
      const u = (me && me.user) || API.user || {};
      if (!u.realNameVerified) {
        const msg = '加入团队前需先完成实名认证';
        this.setData({ message: msg });
        wx.showToast({ title: msg, icon: 'none' });
        wx.navigateTo({ url: '/pages/sub/sub?type=realname' });
        return;
      }
      if (!me.opened) await API.openPromoter();
      await API.joinTeam(this._code);
      this.setData({ joined: true, message: '已成功加入团队，团内分享佣金按团内权益计算。' });
      wx.showToast({ title: '已加入团队', icon: 'success' });
    } catch (e) {
      const msg = friendlyErr(e, '加入团队失败，请稍后重试');
      this.setData({ message: msg });
      wx.showModal({ title: '未能加入团队', content: msg, showCancel: false });
    } finally {
      this.setData({ acting: false });
    }
  },
  goHome() { wx.reLaunch({ url: '/pages/index/index' }); },
  goOrders() { nav.push('/pages/orders/orders'); },
  retry() {
    if (!this._code) { this.setData({ loading: false, error: '缺少团队邀请码，请通过团长发送的邀请卡片进入' }); return; }
    this.loadCard();
  },
  onShareAppMessage() {
    return share.friend(this, { title: '算利聚合 · 领券省钱 · 自购返现', path: '/pages/index/index' });
  },
  onShareTimeline() {
    return share.timeline(this, { title: '算利聚合 · 领券省钱 · 自购返现' });
  }
});
