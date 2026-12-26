const API = require('../../utils/api');
const legalDocs = require('../../utils/legalDocs');
const share = require('../../utils/share');

function money(cents) {
  return (Number(cents || 0) / 100).toFixed(2).replace(/\.00$/, '');
}
function errText(e, fallback) {
  const msg = String((e && e.message) || '');
  return /[\u4e00-\u9fa5]/.test(msg) ? msg : (fallback || '操作失败，请稍后重试');
}

const LEVEL_TABS = [
  { key: '', label: '全部' },
  { key: 'first', label: '一线' },
  { key: 'new_first', label: '新一线' },
  { key: 'second', label: '二线' },
  { key: 'third', label: '三线及以下' }
];

Page({
  data: {
    role: 'leader',
    isRegion: false,
    loading: true,
    error: '',
    isEmployee: false,
    leader: null,
    levels: [],
    currentLevel: null,
    levelTabs: LEVEL_TABS,
    activeLevel: '',
    cityKeyword: '',
    cities: [],
    citiesLoading: false,
    selectedCity: '',
    selectedPlan: null,
    contactPhone: '',
    contactWechat: '',
    submitting: false,
    agreed: false,
    docSheet: null
  },
  onLoad(query) {
    share.init(this, query);
    const role = query && query.role === 'region_agent' ? 'region_agent' : 'leader';
    this.setData({ role, isRegion: role === 'region_agent' });
    wx.setNavigationBarTitle({ title: role === 'region_agent' ? '申请区域代理' : '申请团长' });
    this.load();
  },
  onContactPhoneInput(e) {
    this.setData({ contactPhone: String((e.detail && e.detail.value) || '').trim() });
  },
  onContactWechatInput(e) {
    this.setData({ contactWechat: String((e.detail && e.detail.value) || '').trim() });
  },
  async load() {
    this.setData({ loading: true, error: '' });
    try {
      await API.ensureLogin();
      const intro = await API.rolesIntro();
      if (intro.isEmployee) {
        this.setData({ loading: false, isEmployee: true });
        return;
      }
      const lp = intro.leader;
      let leader = null;
      if (lp && lp.plan) {
        const sc = lp.plan;
        const t = sc.thresholds || {};
        const pg = lp.progress || {};
        leader = {
          name: sc.name,
          priceYuan: money(sc.priceCents),
          promoPriceYuan: sc.promoPriceCents ? money(sc.promoPriceCents) : '',
          periodDays: sc.periodDays || 365,
          eligible: !!lp.eligible,
          gaps: lp.gaps || [],
          rows: [
            { k: '已开通推客', v: pg.opened ? '已开通' : '未开通', ok: !!pg.opened },
            { k: `开通天数满 ${Number(t.openedDays || 0)} 天`, v: `${Number(pg.openedDays || 0)} 天`, ok: Number(pg.openedDays || 0) >= Number(t.openedDays || 0) },
            { k: `推客等级达到 Lv${Number(t.minLevel || 1)}`, v: `Lv${Number(pg.level || 1)}`, ok: Number(pg.level || 1) >= Number(t.minLevel || 1) },
            { k: `近 30 天团队有效订单 ${Number(t.teamOrders30d || 0)} 单`, v: `${Number(pg.teamOrderCount30d || 0)} 单`, ok: Number(pg.teamOrderCount30d || 0) >= Number(t.teamOrders30d || 0) },
            { k: `近 30 天团队 GMV ¥${money(t.teamGmv30d)}`, v: `¥${money(pg.teamGmv30d)}`, ok: Number(pg.teamGmv30d || 0) >= Number(t.teamGmv30d || 0) }
          ]
        };
      }
      const ra = intro.regionAgent || {};
      const levels = (ra.levels || []).map((lv) => {
        const plan = lv.plan || {};
        const kpi = lv.annualKpi || plan.annualKpi || {};
        const rr = lv.renewalRules || plan.renewalRules || {};
        const rate = Number(rr.discountRate || 1);
        const baseCents = Number(lv.priceCents || plan.priceCents || 0);
        return {
          cityLevel: lv.cityLevel,
          cityLevelLabel: lv.cityLevelLabel || plan.cityLevelLabel || '',
          name: plan.name || '',
          priceYuan: money(baseCents),
          renewalYuan: money(Math.round(baseCents * rate)),
          discountText: Math.round(rate * 100) / 10 + ' 折',
          targetYuan: money(kpi.annualNetCCents || 0),
          minOrders: Number(kpi.minValidOrders || 0),
          openedDays: Number((plan.thresholds || {}).openedDays || 0)
        };
      });
      this._levels = levels;
      this.setData({
        loading: false,
        leader,
        levels,
        currentLevel: levels[0] || null
      });
      if (this.data.isRegion) this.searchCities();
    } catch (e) {
      this.setData({ loading: false, error: errText(e, '加载申请信息失败，请稍后重试') });
    }
  },
  pickLevel(e) {
    const key = String(e.currentTarget.dataset.key || '');
    const lv = (this._levels || []).find(x => x.cityLevel === key);
    if (lv) this.setData({ currentLevel: lv, selectedCity: '', selectedPlan: null });
  },
  setTab(e) {
    const key = String(e.currentTarget.dataset.key || '');
    this.setData({ activeLevel: key });
    this.searchCities();
  },
  onCityInput(e) {
    const v = String((e.detail && e.detail.value) || '').trim();
    this.setData({ cityKeyword: v });
    if (this._cityTimer) clearTimeout(this._cityTimer);
    this._cityTimer = setTimeout(() => { this.searchCities(); }, 300);
  },
  async searchCities() {
    if (!this.data.isRegion) return;
    this.setData({ citiesLoading: true });
    try {
      const res = await API.roleCities({ q: this.data.cityKeyword, level: this.data.activeLevel, limit: 100 });
      const items = (res && res.items) || [];
      this._cityRows = items;
      this.setData({
        citiesLoading: false,
        cities: items.map((c, i) => ({
          key: 'c_' + i,
          name: c.name,
          province: c.province || '',
          cityLevel: c.cityLevel || '',
          cityLevelLabel: c.cityLevelLabel || '',
          hasAgent: !!c.hasAgent
        }))
      });
    } catch (e) {
      this._cityRows = [];
      this.setData({ citiesLoading: false, cities: [] });
    }
  },
  selectCity(e) {
    const name = String(e.currentTarget.dataset.name || '');
    const blocked = !!e.currentTarget.dataset.blocked;
    if (blocked) {
      wx.showToast({ title: '该城市已有生效中的区域代理', icon: 'none' });
      return;
    }
    const row = (this._cityRows || []).find(x => x.name === name);
    if (!row) return;
    const plan = (this._levels || []).find(lv => lv.cityLevel === row.cityLevel) || null;
    this.setData({ selectedCity: name, selectedPlan: plan });
  },
  toggleAgree() { this.setData({ agreed: !this.data.agreed }); },
  openDoc(e) {
    const name = String((e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.name) || (this.data.isRegion ? '区域代理合作协议' : '团长入驻协议'));
    const paragraphs = legalDocs.DOCS[name] || legalDocs.DOCS[this.data.isRegion ? '区域代理合作协议' : '团长入驻协议'] || [];
    this.setData({ docSheet: { name, paragraphs } });
  },
  closeDoc() { this.setData({ docSheet: null }); },
  async submit() {
    if (this.data.submitting) return;
    const role = this.data.role;
    const body = { role };
    if (!this.data.agreed) {
      wx.showToast({ title: `请先阅读并勾选同意《${this.data.isRegion ? '区域代理合作协议' : '团长入驻协议'}》`, icon: 'none' });
      return;
    }
    if (this.data.isRegion) {
      if (!this.data.selectedCity) { wx.showToast({ title: '请选择服务城市', icon: 'none' }); return; }
      body.cityName = this.data.selectedCity;
    } else if (this.data.leader && !this.data.leader.eligible) {
      wx.showToast({ title: '暂未满足申请条件', icon: 'none' });
      return;
    }
    const phone = String(this.data.contactPhone || '').trim().replace(/[\s-]/g, '');
    const wechat = String(this.data.contactWechat || '').trim();
    if (phone && !/^1[3-9]\d{9}$/.test(phone)) {
      wx.showToast({ title: '请填写正确的 11 位手机号', icon: 'none' });
      return;
    }
    if (!phone && !wechat) {
      wx.showToast({ title: '请填写联系电话或微信号，方便平台联系您', icon: 'none' });
      return;
    }
    if (phone) body.contactPhone = phone;
    if (wechat) body.contactWechat = wechat;
    body.agreed = true;
    this.setData({ submitting: true });
    try {
      await API.applyRole(body);
      // 记录角色入驻协议同意记录（失败不影响申请主流程）
      try {
        await API.request('POST', '/api/auth/agreements', {
          type: role === 'region_agent' ? 'region_agent_agreement' : 'leader_agreement',
          version: '1.8', agreed: true
        }, { signed: true });
      } catch (e) {}
      wx.showToast({ title: '申请已提交', icon: 'success', duration: 1200 });
      setTimeout(() => {
        wx.redirectTo({ url: '/pages/role-status/role-status', fail: () => wx.reLaunch({ url: '/pages/role-status/role-status' }) });
      }, 700);
    } catch (e) {
      wx.showToast({ title: errText(e, '提交失败，请稍后重试'), icon: 'none', duration: 2500 });
      this.setData({ submitting: false });
    }
  },
  retry() { this.load(); },
  goIntro() { wx.navigateTo({ url: '/pages/role-intro/role-intro' }); },
  onShareAppMessage() {
    const region = this.data.role === 'region_agent';
    return share.friend(this, { title: region ? '算利聚合 · 申请区域代理' : '算利聚合 · 申请团长' });
  },
  onShareTimeline() {
    const region = this.data.role === 'region_agent';
    return share.timeline(this, {
      title: region ? '算利聚合 · 申请区域代理' : '算利聚合 · 申请团长',
      query: { role: region ? 'region_agent' : 'leader' },
      replaceQuery: true
    });
  }
});
