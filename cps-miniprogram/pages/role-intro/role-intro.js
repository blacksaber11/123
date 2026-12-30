const API = require('../../utils/api');
const share = require('../../utils/share');
const nav = require('../../utils/nav');

function money(cents) {
  return (Number(cents || 0) / 100).toFixed(2).replace(/\.00$/, '');
}

Page({
  data: {
    loading: true,
    error: '',
    loggedIn: false,
    isEmployee: false,
    currentRole: 'normal',
    currentRoleLabel: '普通用户',
    benefits: { promoter: [], leader: [], region_agent: [] },
    regionLevels: [],
    regionNote: '',
    heroLabel: '区域代理招商',
    heroTitle: '城市独家 · 享区域代理津贴',
    heroSub: '授权城市内本地生活有效订单，以用户返利为基准计算区域代理津贴 · 一城一代理',
    regionLeadText: '',
    calcTitle: '区域代理津贴怎么算？',
    calcItems: [],
    rulesItems: [],
    isRegionAgent: false,
    agentCity: '',
    agentExpireText: '',
    pendingCount: 0
  },
  onLoad() { share.init(this); this.load(); },
  onShow() { if (this._loaded) this.load(); },
  onPullDownRefresh() { this.load().then(() => { if (wx.stopPullDownRefresh) wx.stopPullDownRefresh(); }); },
  async load() {
    if (!this.data.regionLevels.length) this.setData({ loading: true, error: '' });
    try {
      await API.ensureLogin().catch(() => {});
      const intro = await API.rolesIntro();
      const ra = intro.regionAgent || {};
      const regionLevels = (ra.levels || []).map((lv, i) => {
        const plan = lv.plan || {};
        const kpi = lv.annualKpi || plan.annualKpi || {};
        const rr = lv.renewalRules || plan.renewalRules || {};
        const rate = Number(rr.discountRate || 1);
        const baseCents = Number(lv.priceCents || plan.priceCents || 0);
        const conds = [];
        if (kpi.requireNoViolation) conds.push('无违规记录');
        if (kpi.requireNoDebt) conds.push('无欠款');
        return {
          key: 'rl_' + i,
          cityLevelLabel: lv.cityLevelLabel || (plan.cityLevelLabel || ''),
          name: plan.name || '',
          priceYuan: money(baseCents),
          promoPriceYuan: plan.promoPriceCents ? money(plan.promoPriceCents) : '',
          renewalYuan: money(Math.round(baseCents * rate)),
          discountText: Math.round(rate * 100) / 10 + ' 折',
          targetYuan: money(kpi.annualNetCCents || 0),
          minOrders: Number(kpi.minValidOrders || 0),
          gaps: lv.gaps || [],
          thresholdText: '无开通推客天数与等级限制，缴费即可申请' + (conds.length ? '；' + conds.join(' · ') : '')
        };
      });
      const pendingCount = (intro.myApplications || []).filter(a => ['pending_review', 'pending_pay', 'pending_activate'].includes(a.status)).length;
      const raInfo = intro.regionAgentInfo || null;
      const isRegionAgent = !!(intro.currentRole === 'region_agent' && raInfo && raInfo.cityName);
      this._loaded = true;
      this.setData({
        loading: false,
        error: '',
        loggedIn: !!API.token,
        isEmployee: !!intro.isEmployee,
        currentRole: intro.currentRole || 'normal',
        currentRoleLabel: intro.currentRoleLabel || '普通用户',
        benefits: intro.benefits || { promoter: [], leader: [], region_agent: [] },
        regionLevels,
        regionNote: ra.note || '',
        heroLabel: ra.heroLabel || '区域代理招商',
        heroTitle: ra.heroTitle || '城市独家 · 享区域代理津贴',
        heroSub: ra.heroSub || '授权城市内本地生活有效订单，以用户返利为基准计算区域代理津贴 · 一城一代理',
        regionLeadText: ra.leadText || '',
        calcTitle: ra.calcTitle || '区域代理津贴怎么算？',
        calcItems: Array.isArray(ra.calcItems) && ra.calcItems.length ? ra.calcItems : [
          '区域代理津贴 =（用户返利 + 推客返佣 + 团长管理津贴）× 10%，约用户返利的 10%～18%（不同订单会有浮动）',
          '仅统计授权城市本地生活（到店团购、外卖、闪购、酒店、门票等）有效订单；代理本人购买或分享不发放，非本地生活订单不计',
          '代理兼团长同一订单只发区域代理津贴；退款 / 售后自动冲正，以订单结算与对账为准'
        ],
        rulesItems: (Array.isArray(ra.rulesItems) && ra.rulesItems.length) ? ra.rulesItems : ((intro.rules && Array.isArray(intro.rules.items)) ? intro.rules.items : []),
        isRegionAgent,
        agentCity: isRegionAgent ? String(raInfo.cityName || '') : '',
        agentExpireText: isRegionAgent ? String(raInfo.expireText || '') : '',
        pendingCount
      });
    } catch (e) {
      this.setData({ loading: false, error: '区域代理信息加载失败，请稍后重试' });
    }
  },
  goApply(e) {
    if (this.data.isEmployee) { wx.showToast({ title: '员工账号不支持角色申请', icon: 'none' }); return; }
    const role = e.currentTarget.dataset.role;
    if (!role) return;
    wx.navigateTo({ url: '/pages/role-apply/role-apply?role=' + encodeURIComponent(role) });
  },
  goAgentConsole() {
    nav.push('/pages/region-agent/region-agent');
  },
  goStatus() {
    if (this.data.isEmployee) { wx.showToast({ title: '员工账号不展示推广与收益', icon: 'none' }); return; }
    wx.navigateTo({ url: '/pages/role-status/role-status' });
  },
  retry() { this.load(); },
  onShareAppMessage() { return share.friend(this, { title: '算利聚合 · 推客 / 团长 / 区域代理招募' }); },
  onShareTimeline() { return share.timeline(this, { title: '算利聚合 · 推客 / 团长 / 区域代理招募' }); }
});
