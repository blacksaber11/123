const API = require('../../utils/api');
const location = require('../../utils/location');
const share = require('../../utils/share');

const pageCache = require('../../utils/pageCache');
const nav = require('../../utils/nav');
const tabbar = require('../../utils/tabbar');
const LEVEL_NAMES = { 1: 'Lv1 初级推客', 2: 'Lv2 中级推客', 3: 'Lv3 高级推客' };
function mineKey() { return 'mine:' + String((API.user && API.user.id) || 'guest'); }

function statePill(pov, isEmployee) {
  if (isEmployee) return '员工账号';
  if (!pov || !pov.opened) return '未开通推客';
  if (pov.isLeader) return '推客团长';
  const short = (LEVEL_NAMES[Number(pov.level) || 1] || LEVEL_NAMES[1]).split(' ')[0];
  return short + (pov.team ? ' 团员' : ' 推客');
}

Page({
  data: {
    loading: true,
    loggedIn: false,
    opened: false,
    isLeader: false,
    isEmployee: false,
    roleLabel: '普通用户',
    avatarUrl: '',
    displayName: '微信用户',
    statePill: '未开通推客',
    cityLabel: '定位中…',
    realNameText: '未实名',
    savedYuan: '0.00',
    totalBeans: 0,
    beansText: '0',
    beanPendingText: '0',
    inviteCount: 0,
    selfOrderCount: 0,
    shareOrderCount: 0,
    claimsTotal: 0,
    unreadCount: 0,
    acting: false
  },
  onLoad() {
    share.init(this);
    // 先用上次快照秒开页面：延后到转场开始后再恢复，避免 onLoad 同步读存储 + setData 阻塞切 Tab/转场
    this._snapTimer = setTimeout(() => {
      this._snapTimer = null;
      try {
        const cached = pageCache.get(mineKey());
        if (cached) {
          this._hasView = true;
          this.setData(Object.assign({}, cached, { loading: false, acting: false }));
        } else if (API.token) {
          // 冷启动已恢复本地用户资料时先渲染头部，避免进入“我的”长时间空白
          const u = API.user || {};
          this.setData({
            loading: false, loggedIn: true,
            displayName: u.phone || u.nickname || '微信用户',
            avatarUrl: u.avatar || '',
            roleLabel: u.roleLabel || '普通用户',
            realNameText: u.realNameVerified ? '已实名' : '未实名'
          });
        }
      } catch (e) { /* 快照异常不影响正常加载 */ }
    }, 30);
  },
  onShow() {
    tabbar.setActive(this, 'mine');
    this.refresh();
  },
  async refresh() {
    const app = getApp();
    if (app && app.globalData && app.globalData.ipPending && app.globalData.ipReady) {
      try { await app.globalData.ipReady; } catch (e) { /* 忽略 */ }
    }
    let city = ((location.current() || location.cached() || {}).city) || '';
    try {
      const saved = wx.getStorageSync('cps_mp_city_v1');
      if (saved && !city) city = String(saved).split(' · ')[0];
    } catch (e) { /* 忽略 */ }
    this.setData({ cityLabel: city || '定位中…' });
    if (!API.token) {
      this.setData({ loading: false, loggedIn: false });
      return;
    }
    if (!this._hasView) this.setData({ loading: true });
    try {
      await API.ensureLogin();
      // 总览与推客数据并行请求，减少串行等待；任一失败不阻塞另一项渲染
      let ovErr = null;
      const [ov, povRaw] = await Promise.all([
        API.overview().catch((e) => { ovErr = e; return null; }),
        API.promoterOverview().catch(() => null)
      ]);
      if (!ov) throw ovErr || new Error('加载失败');
      const emp = API.isEmployee() || !!(ov && ov.isEmployee);
      const pov = emp ? {} : (povRaw || {});
      const user = (ov && ov.user) || API.user || {};
      const stats = (ov && ov.stats) || {};
      const beans = (ov && ov.beans) || {};
      const p = pov || {};
      const shareOrders = Number(stats.shareOrders || p.shareOrdersCount || 0);
      this.setData({
        loading: false,
        loggedIn: true,
        isEmployee: emp,
        roleLabel: user.roleLabel || '普通用户',
        opened: emp ? false : !!(p.opened || (ov && ov.opened)),
        isLeader: emp ? false : !!p.isLeader,
        avatarUrl: user.avatar || '',
        displayName: user.phone || user.nickname || '微信用户',
        statePill: statePill(p, emp),
        realNameText: user.realNameVerified ? '已实名' : '未实名',
        savedYuan: emp ? '0.00' : Number(stats.savedYuan || 0).toFixed(2),
        totalBeans: emp ? 0 : Number(beans.totalEarnedBeans || 0),
        beansText: emp ? '0' : String(Number(beans.availableBeans || 0)),
        beanPendingText: emp ? '0' : String(Number(beans.pendingBeans || 0)),
        inviteCount: emp ? 0 : Number(p.directInvitees || 0),
        selfOrderCount: Number(stats.selfOrders || 0),
        shareOrderCount: shareOrders,
        claimsTotal: Number(stats.claimsTotal || (ov && ov.claims && ov.claims.total) || 0),
        unreadCount: emp ? 0 : Number(stats.unreadNotifications || 0)
      });
      // 员工首次进入展示一次模式说明（以服务端 employeeNoticeAck 为准）
      if (emp && user.employeeNoticeAck === false && !this._empNoticeShown) {
        this._empNoticeShown = true;
        wx.showModal({
          title: '员工账号说明',
          content: '当前账号已实名作为企业员工，可用于日常领券与下单。为遵守平台推广规范，员工账号不展示佣金、返利、金豆、推客中心、提现与团队拓展入口；消费与拓展贡献由所属组织统一结算。',
          showCancel: false,
          confirmText: '我知道了',
          success: () => {
            API.ackEmployeeNotice().then(() => {
              if (API.user) API.user.employeeNoticeAck = true;
            }).catch(() => {});
          }
        });
      }
      const snap = Object.assign({}, this.data, { loading: false, acting: false });
      this._hasView = true;
      pageCache.set(mineKey(), snap);
    } catch (e) {
      // 接口异常时保留登录态/已有快照并提示，不暴露英文错误码
      this.setData({ loading: false, loggedIn: !!API.token });
      if (!this._hasView) wx.showToast({ title: '加载失败，请检查网络后重试', icon: 'none' });
    }
  },
  async loginNow() {
    if (this.data.acting) return;
    this.setData({ acting: true });
    let loginOk = false;
    try {
      await API.login({ force: true });
      loginOk = true;
      await this.refresh();
    } catch (e) {
      const msg = String((e && e.message) || '');
      if (loginOk) {
        this.setData({ loggedIn: !!API.token, loading: false });
        wx.showToast({ title: '登录成功，数据刷新失败，请稍后重试', icon: 'none' });
      } else {
        wx.showToast({ title: /[\u4e00-\u9fa5]/.test(msg) ? msg : '登录失败，请检查网络后重试', icon: 'none' });
      }
    } finally {
      this.setData({ acting: false });
    }
  },
  goOrders() {
    if (!this.data.loggedIn) { this.loginNow(); return; }
    nav.push('/pages/orders/orders');
  },
  goPromoter() {
    if (this.data.isEmployee) { wx.showToast({ title: '员工账号不展示推广与收益', icon: 'none' }); return; }
    if (!this.data.loggedIn) { this.loginNow(); return; }
    const url = '/pages/promoter/promoter' + (this.data.opened ? '' : '?open=1');
    wx.navigateTo({ url, fail: () => wx.redirectTo({ url, fail: () => wx.reLaunch({ url }) }) });
  },
  goRole() {
    if (this.data.isEmployee) return;
    if (!this.data.loggedIn) { this.loginNow(); return; }
    wx.navigateTo({ url: '/pages/role-status/role-status' });
  },
  goNotifications() {
    if (!this.data.loggedIn) { this.loginNow(); return; }
    wx.navigateTo({ url: '/pages/notifications/notifications' });
  },
  goSub(e) {
    if (!this.data.loggedIn) { this.loginNow(); return; }
    const type = e.currentTarget.dataset.type;
    if (!type) return;
    if (this.data.isEmployee && ['exchange', 'withdraw', 'invite'].indexOf(type) >= 0) {
      wx.showToast({ title: '员工账号不展示该功能', icon: 'none' });
      return;
    }
    wx.navigateTo({ url: '/pages/sub/sub?type=' + encodeURIComponent(type) });
  },
  onReachBottom() {
    const c = this.selectComponent('#ecReco');
    if (c && c.loadMore) c.loadMore();
  },
  onShareAppMessage() {
    return share.friend(this, { title: '算利聚合 · 领券省钱 · 自购返现', path: '/pages/index/index' });
  },
  onShareTimeline() {
    return share.timeline(this, { title: '算利聚合 · 领券省钱 · 自购返现' });
  }
});
