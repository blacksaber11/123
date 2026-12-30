const API = require('../../utils/api');
const share = require('../../utils/share');
const legalDocs = require('../../utils/legalDocs');
const pageCache = require('../../utils/pageCache');
const nav = require('../../utils/nav');
const tabbar = require('../../utils/tabbar');
function promoterKey() { return 'promoter:' + String((API.user && API.user.id) || 'guest'); }

const LEVEL_NAMES = { 1: 'Lv1 初级推客', 2: 'Lv2 中级推客', 3: 'Lv3 高级推客' };
const RECRUIT_WECHAT = 'suanli-service';

function money(cents) { return (Number(cents || 0) / 100).toFixed(2).replace(/\.00$/, ''); }
function pad(n) { return n < 10 ? '0' + n : String(n); }
function fmtTime(ms) {
  if (!ms) return '';
  const d = new Date(Number(ms));
  if (isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
// 页面栈满时 navigateTo 会静默失败导致“点击没反应”，统一降级为 redirectTo / reLaunch
function navTo(url) {
  wx.navigateTo({
    url,
    fail: () => {
      wx.redirectTo({ url, fail: () => wx.reLaunch({ url }) });
    }
  });
}
// 错误提示中性化：优先使用服务端中文提示，避免暴露英文错误码
function friendlyErr(e, fallback) {
  const m = String((e && e.message) || '');
  if (m && /[\u4e00-\u9fa5]/.test(m) && m.length <= 60) return m;
  const map = { BAD_REQUEST: '提交内容不符合规则，请核对后重试', CONFLICT: '操作处理中，请稍后重试', FORBIDDEN: '账号当前受限，暂不可操作', UNAUTHORIZED: '登录已失效，请重新登录', NETWORK: '网络异常，请检查网络后重试' };
  return map[e && e.code] || fallback || '操作失败，请稍后重试';
}

Page({
  data: {
    loading: true,
    opened: false,
    isEmployee: false,
    isLeader: false,
    level: 1,
    levelName: 'Lv1 初级推客',
    levelShort: 'Lv1',
    displayName: '微信用户',
    realNameVerified: false,
    openedSub: '已开通推客中心',
    memberTeamName: '',
    isRegionAgent: false,
    agentCity: '',
    agentExpireText: '',
    beansText: '0',
    beansYuan: '0.00',
    beanTotal: 0,
    beanPending: 0,
    cashYuan: '0.00',
    frozenYuan: '0.00',
    withdrawnYuan: '0.00',
    inviteCode: '',
    inviteItems: [],
    settledShareBeans: 0,
    promoCount: 0,
    directInvites: 0,
    validInvitees: 0,
    docSheet: null,
    teamSheet: null,
    acting: false,
    benefits: [
      { icon: 'gift', bg: '#FFF3EA', color: 'orange', name: '自购返利（已默认享有）', desc: '所有登录用户均可享，下单按平台返利规则获得金豆，开通 / 入团后不变' },
      { icon: 'link', bg: '#EAF2FF', color: 'blue2', name: '分享返佣', desc: '好友通过你的链接下单，按分享人等级结算，等级越高分享返佣越高' },
      { icon: 'rocket', bg: '#E7F8F1', color: 'teal', name: '推广工具解锁', desc: '商品转链、生成分享链接、文案复制、邀请好友' },
      { icon: 'chart', bg: '#F1EDFF', color: 'purple', name: '推客等级成长', desc: '按有效订单与到账金豆自动升级，等级越高分享返佣越高' }
    ],
    recruit: {
      agentLevels: [],
      regionNote: '',
      regionBenefits: [],
      leaderPlan: null,
      leaderBenefits: [],
      wechat: RECRUIT_WECHAT
    }
  },
  onLoad(query) {
    share.init(this, query);
    this._autoOpen = !!(query && query.open === '1');
    this._autoOpened = false;
    // 先用上次快照秒开推客中心：延后恢复，避免 onLoad 同步读存储 + setData 阻塞切 Tab/转场
    this._snapTimer = setTimeout(() => {
      this._snapTimer = null;
      try {
        const cached = pageCache.get(promoterKey());
        if (cached) {
          this._hasView = true;
          this.setData(Object.assign({}, cached, { loading: false, acting: false, docSheet: null, teamSheet: null }));
        }
      } catch (e) { /* 快照异常不影响正常加载 */ }
    }, 30);
  },
  onShow() {
    tabbar.setActive(this, 'promoter');
    if (this.data.docSheet || this.data.teamSheet) tabbar.setHidden(this, true);
    const pending = nav.consumePendingQuery('/pages/promoter/promoter');
    if (pending && pending.open === '1') { this._autoOpen = true; this._autoOpened = false; }
    this.refresh().then(() => {
      if (this._autoOpen && !this._autoOpened && !this.data.opened) {
        this._autoOpened = true;
        this.openNow();
      }
    });
  },
  onPullDownRefresh() {
    this.refresh().then(() => { if (wx.stopPullDownRefresh) wx.stopPullDownRefresh(); });
  },
  onReachBottom() {
    const c = this.selectComponent('#ecReco');
    if (c && c.loadMore) c.loadMore();
  },
  async refresh() {
    if (!API.token) {
      // 未登录时也先尝试静默登录，避免点“开通”时直接跳走像没反应
      if (!this._hasView) this.setData({ loading: true });
      try {
        await API.ensureLogin();
      } catch (e) {
        this.setData({ loading: false, opened: false, displayName: '未登录', realNameVerified: false });
        return;
      }
    }
    if (!this._hasView) this.setData({ loading: true });
    try {
      await API.ensureLogin();
      if (API.isEmployee()) {
        const u = API.user || {};
        this.setData({ loading: false, isEmployee: true, opened: false, displayName: u.phone || u.nickname || '员工账号' });
        return;
      }
      const [ov, pov, intro] = await Promise.all([
        API.overview().catch(() => ({})),
        API.promoterOverview().catch(() => ({})),
        API.rolesIntro().catch(() => null)
      ]);
      const opened = !!pov.opened;
      const [orders, inv, ct] = await Promise.all([
        opened ? API.promoterOrders().catch(() => []) : Promise.resolve([]),
        opened ? API.invites().catch(() => ({})) : Promise.resolve({}),
        opened ? API.currentTeam().catch(() => ({})) : Promise.resolve({})
      ]);
      const user = (ov && ov.user) || API.user || {};
      const beanAcc = (pov && pov.beanAccount) || (ov && ov.beans) || {};
      const beans = Number(beanAcc.availableBeans || 0);
      const cash = (pov && pov.cashAccount) || (ov && ov.cash) || {};
      const list = Array.isArray(orders) ? orders : (Array.isArray(orders && orders.items) ? orders.items : []);
      const settled = list
        .filter(o => o && (o.status === 'credited' || o.statusLabel === '已返利' || o.statusLabel === '已入账'))
        .reduce((sum, o) => sum + Number(o.shareBeans || 0), 0);
      const lv = Number(pov.level || 1);
      const levelName = LEVEL_NAMES[lv] || LEVEL_NAMES[1];
      // 招商合作仅保留入口，完整条件 / 年费 / 权益 / 规则在团长招募与区域代理招商页展示
      const raInfo = (intro && intro.regionAgentInfo) || null;
      const isRegionAgent = !!(intro && intro.currentRole === 'region_agent' && raInfo && raInfo.cityName);
      const agentCity = isRegionAgent ? String(raInfo.cityName || '') : '';
      const agentExpireText = isRegionAgent ? String(raInfo.expireText || '') : '';
      const recruit = { wechat: RECRUIT_WECHAT, agentCity, isRegionAgent };
      this.setData({
        loading: false,
        opened,
        recruit,
        isLeader: !!pov.isLeader,
        isRegionAgent,
        agentCity,
        agentExpireText,
        level: lv,
        levelName,
        levelShort: levelName.split(' ')[0],
        displayName: user.phone || user.nickname || '微信用户',
        realNameVerified: !!user.realNameVerified,
        memberTeamName: (ct && ct.inTeam && ct.teamName) ? ct.teamName : '',
        beansText: String(beans),
        beansYuan: (beans / 100).toFixed(2),
        beanTotal: Number(beanAcc.totalEarnedBeans || 0),
        beanPending: Number(beanAcc.pendingBeans || 0),
        cashYuan: Number(cash.availableYuan || 0).toFixed(2),
        frozenYuan: Number(cash.frozenYuan || 0).toFixed(2),
        withdrawnYuan: Number(cash.totalWithdrawnYuan || 0).toFixed(2),
        inviteCode: String((inv && inv.inviteCode) || pov.inviteCode || ''),
        inviteItems: ((inv && inv.items) || []).slice(0, 5).map((it, i) => ({
          key: 'iv_' + i, name: it.nickname || '好友', valid: !!it.valid,
          timeText: fmtTime(it.boundAt || (it.lockedUntil ? Number(it.lockedUntil) - 30 * 86400000 : 0))
        })),
        settledShareBeans: settled,
        promoCount: list.length,
        directInvites: Number(pov.directInvitees || 0),
        validInvitees: Number(pov.validInvitees || 0)
      });
      const snap = Object.assign({}, this.data, { loading: false, acting: false, docSheet: null, teamSheet: null });
      this._hasView = true;
      pageCache.set(promoterKey(), snap);
    } catch (e) {
      this.setData({ loading: false });
      if (!this._hasView) wx.showToast({ title: friendlyErr(e, '推客数据加载失败，请稍后重试'), icon: 'none' });
    }
  },
  goLogin() { nav.push('/pages/mine/mine'); },
  goOrders() { nav.push('/pages/orders/orders'); },
  goRole() {
    if (this.data.isEmployee) { wx.showToast({ title: '员工账号不展示推广与收益', icon: 'none' }); return; }
    wx.navigateTo({ url: '/pages/role-status/role-status' });
  },
  goRoleIntro() { navTo('/pages/role-intro/role-intro'); },
  goAgentConsole() {
    if (this.data.isEmployee) { wx.showToast({ title: '员工账号不展示推广与收益', icon: 'none' }); return; }
    navTo('/pages/region-agent/region-agent');
  },
  goRegionApply() {
    if (this.data.isEmployee) { wx.showToast({ title: '员工账号不支持角色申请', icon: 'none' }); return; }
    if (!API.token) { this.goLogin(); return; }
    navTo('/pages/role-apply/role-apply?role=region_agent');
  },
  goLeaderApply() {
    if (this.data.isEmployee) { wx.showToast({ title: '员工账号不支持角色申请', icon: 'none' }); return; }
    if (!API.token) { this.goLogin(); return; }
    navTo('/pages/sub/sub?type=leader-apply');
  },
  goMyTeam() {
    if (this.data.isEmployee) { wx.showToast({ title: '员工账号不展示团队信息', icon: 'none' }); return; }
    if (!API.token) { this.goLogin(); return; }
    navTo('/pages/sub/sub?type=team-center');
  },
  copyRecruitWechat() {
    wx.setClipboardData({
      data: this.data.recruit && this.data.recruit.wechat ? this.data.recruit.wechat : RECRUIT_WECHAT,
      success() { wx.showToast({ title: '平台招商微信已复制', icon: 'success' }); }
    });
  },
  goProfit() {
    if (!API.token) { this.goLogin(); return; }
    navTo('/pages/profit/profit');
  },
  goSub(e) {
    const type = e.currentTarget.dataset.type;
    if (!type) return;
    if (!API.token) { this.goLogin(); return; }
    if (!this.data.opened && (type === 'tool' || type === 'invite' || type === 'promo-orders' || type === 'wallet' || type === 'levels' || type === 'leader-apply' || type === 'leader-center')) {
      // 未开通也可进入页面查看开通提示，由子页统一展示
    }
    navTo('/pages/sub/sub?type=' + encodeURIComponent(type));
  },
  async openNow() {
    if (this._opening) return;
    if (this.data.opened) { wx.showToast({ title: '推客已开通，可直接使用推广工具', icon: 'none' }); return; }
    // 去掉前置确认弹窗（部分机型自动弹出/连续弹窗会无响应），点击后立即进入开通流程并显示加载态；
    // 页面已公开展示《推客协议》与开通条件，按钮下方注明“点击即同意”，实名条件不满足时再弹窗引导去认证。
    this._opening = true;
    this.setData({ acting: true });
    try {
      await API.ensureLogin();
      const ov = await API.overview().catch(() => ({}));
      const user = (ov && ov.user) || API.user || {};
      if (!user.realNameVerified) {
        this.setData({ acting: false, realNameVerified: false });
        this._opening = false;
        wx.showModal({
          title: '需先完成实名认证',
          content: '开通推客前需先完成实名认证（用于身份核验与提现、个税申报），认证完成后会自动为你开通推客。',
          confirmText: '去认证',
          cancelText: '稍后再说',
          success: (r) => { if (r && r.confirm) navTo('/pages/sub/sub?type=realname&pendingOpen=1'); },
          fail: () => navTo('/pages/sub/sub?type=realname&pendingOpen=1')
        });
        return;
      }
      await API.openPromoter();
      // 刷新登录态（opened/level），商品与详情页随后会重新同步并展示分享可赚金豆
      await API.ensureLogin(true).catch(() => {});
      this._opening = false;
      wx.showToast({ title: '开通成功，已解锁分享赚金豆与推广工具', icon: 'none' });
      await this.refresh();
    } catch (e) {
      // 失败时用明确弹窗提示原因，避免 toast 一闪而过看不清
      wx.showModal({
        title: '开通失败',
        content: friendlyErr(e, '请稍后重试'),
        showCancel: false,
        confirmText: '知道了'
      });
    } finally {
      this._opening = false;
      this.setData({ acting: false });
    }
  },
  /** 同步自定义 tabBar 显隐：任一弹层打开时隐藏，避免原生 tabBar 盖住弹层底部按钮 */
  syncSheetTabBar() {
    tabbar.setHidden(this, !!(this.data.docSheet || this.data.teamSheet));
  },
  openAgreement(e) {
    const name = String((e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.name) || '推客协议');
    const paragraphs = legalDocs.DOCS[name] || legalDocs.DOCS['推客协议'] || [];
    this.setData({ docSheet: { name, paragraphs } });
    this.syncSheetTabBar();
  },
  closeDoc() { this.setData({ docSheet: null }); this.syncSheetTabBar(); },
  // 复制专属邀请码
  copyInviteCode() {
    const code = String(this.data.inviteCode || '');
    if (!code) { wx.showToast({ title: '邀请码生成中，请稍后重试', icon: 'none' }); return; }
    wx.setClipboardData({ data: code, success() { wx.showToast({ title: '邀请码已复制', icon: 'success' }); } });
  },
  async openTeam() {
    const d = this.data;
    if (d.memberTeamName) {
      let ct = {};
      try { ct = await API.currentTeam(); } catch (e) { ct = {}; }
      this.setData({
        teamSheet: {
          kind: 'member',
          teamName: (ct && ct.teamName) || d.memberTeamName,
          leaderNickname: (ct && ct.leaderNickname) || '',
          joinedText: fmtTime(ct && ct.joinedAt)
        }
      });
      this.syncSheetTabBar();
      return;
    }
    if (d.isLeader) {
      let teamName = '我的团队';
      let teamCount = 0;
      try {
        const lc = await API.leaderCenter();
        teamName = (lc && lc.leader && lc.leader.teamName) || teamName;
        teamCount = ((lc && lc.teamMembers) || []).length;
      } catch (e) { /* 忽略 */ }
      this.setData({ teamSheet: { kind: 'leader', teamName, teamCount } });
      this.syncSheetTabBar();
      return;
    }
    this.setData({ teamSheet: { kind: 'none' } });
    this.syncSheetTabBar();
  },
  closeTeam() { if (!this.data.acting) { this.setData({ teamSheet: null }); this.syncSheetTabBar(); } },
  goSubFromSheet(e) {
    const type = e.currentTarget.dataset.type;
    this.setData({ teamSheet: null });
    this.syncSheetTabBar();
    if (type) navTo('/pages/sub/sub?type=' + encodeURIComponent(type));
  },
  async leaveTeam() {
    if (this.data.acting) return;
    this.setData({ acting: true });
    try {
      await API.leaveTeam();
      this.setData({ teamSheet: null });
      this.syncSheetTabBar();
      wx.showToast({ title: '已退出团队', icon: 'success' });
      await this.refresh();
    } catch (e) {
      wx.showToast({ title: friendlyErr(e, '退出团队失败，请稍后重试'), icon: 'none' });
    } finally {
      this.setData({ acting: false });
    }
  },
  onShareAppMessage() {
    const code = String(this.data.inviteCode || '') || API.myShareCode();
    const title = '算利聚合 · 0元开通推客，分享赚金豆';
    return share.friend(this, {
      title,
      path: code ? ('/pages/index/index?inviteCode=' + encodeURIComponent(code)) : '/pages/index/index'
    });
  },
  onShareTimeline() {
    const code = String(this.data.inviteCode || '') || API.myShareCode();
    return share.timeline(this, { title: '算利聚合 · 0元开通推客，分享赚金豆', code });
  }
});
