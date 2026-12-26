const API = require('../../utils/api');
const share = require('../../utils/share');

function fmtTime(ms) {
  const n = Number(ms || 0);
  if (!n) return '';
  const d = new Date(n + 8 * 3600000);
  const p = x => (x < 10 ? '0' + x : String(x));
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

Page({
  data: {
    loading: true,
    error: '',
    notAgent: false,
    summary: null,
    cities: [],
    cityCount: 0,
    selectedAgentId: '',
    switching: false,
    pwInput: '',
    pwConfirm: '',
    pwSaving: false,
    hasSavedPassword: false
  },
  onLoad() { share.init(this); this.load(); },
  onShow() { if (this._loaded) this.load(this.data.selectedAgentId); },
  onPullDownRefresh() { this.load(this.data.selectedAgentId).then(() => { if (wx.stopPullDownRefresh) wx.stopPullDownRefresh(); }); },
  async load(agentId) {
    if (!this._loaded) this.setData({ loading: true });
    try {
      await API.ensureLogin();
      const opts = {};
      if (agentId) opts.agentId = agentId;
      const d = await API.regionAgentSummary(opts);
      const k = d.kpi || {};
      const agent = d.agent || {};
      const e = d.earnings || {};
      const flows = (d.recentFlows || []).map(f => Object.assign({}, f, {
        timeText: fmtTime(f.createdAt),
        isNegative: Number(f.beans) < 0
      }));
      const totals = (e.totals || []).map(x => ({
        key: x.key, label: x.label, beans: Number(x.beans) || 0,
        amountYuan: x.amountYuan || '0.00'
      }));
      const cities = (d.cities || []).map(c => {
        const a = c.agent || {};
        return {
          id: c.agentId || a.id || '',
          cityName: a.cityName || '',
          cityLevelLabel: a.cityLevelLabel || '',
          expireText: a.expireText || '',
          status: a.status || 'active',
          leaderCount: Number((c.team || {}).leaderCount || 0),
          promoterCount: Number((c.team || {}).promoterCount || 0),
          userCount: Number((c.team || {}).userCount || 0),
          validOrders: Number((c.kpi || {}).validOrders || 0),
          annualNetCYuan: (c.kpi || {}).annualNetCYuan || '0.00'
        };
      });
      const selectedId = d.selectedAgentId || (agent && agent.id) || (cities[0] && cities[0].id) || '';
      const teamTotal = d.teamTotal || null;
      const consoleAcc = (d.console && d.console.account) || null;
      let savedPassword = '';
      if (consoleAcc && consoleAcc.username) {
        const key = this._pwKey(consoleAcc);
        if (consoleAcc.mustChangePassword) {
          // 账号被重置或首次使用，清掉本机旧密码，等待用户重新设置
          try { wx.removeStorageSync(key); } catch (e) {}
        } else {
          try { savedPassword = wx.getStorageSync(key) || ''; } catch (e) { savedPassword = ''; }
        }
      }
      this._savedPassword = savedPassword;
      this._loaded = true;
      this.setData({
        loading: false,
        switching: false,
        error: '',
        notAgent: false,
        cities,
        cityCount: Number(d.cityCount || cities.length || 0),
        selectedAgentId: selectedId,
        hasSavedPassword: !!savedPassword,
        summary: {
          agent: Object.assign({}, agent, { expireText: agent.expireText || k.cycleEndText || '' }),
          kpi: Object.assign({}, k, {
            netPct: Math.min(100, (Number(k.progressBps) || 0) / 100),
            orderPct: Math.min(100, (Number(k.orderProgressBps) || 0) / 100)
          }),
          team: d.team || { leaderCount: 0, promoterCount: 0, userCount: 0 },
          teamTotal: teamTotal || d.team || { leaderCount: 0, promoterCount: 0, userCount: 0 },
          earnings: Object.assign({}, e, { totals }),
          flows,
          console: d.console || {}
        }
      });
    } catch (e) {
      this._loaded = true;
      const msg = (e && e.message) || '区域代理数据加载失败';
      const notAgent = (e && e.status === 403) || /区域代理/.test(msg);
      this.setData({ loading: false, switching: false, error: notAgent ? '' : msg, notAgent });
    }
  },
  selectCity(e) {
    const id = (e.currentTarget.dataset && e.currentTarget.dataset.id) || '';
    if (!id || id === this.data.selectedAgentId || this.data.switching) return;
    this.setData({ switching: true, selectedAgentId: id });
    this.load(id);
  },
  copyText(text, tip) {
    if (!text) return;
    wx.setClipboardData({
      data: String(text),
      success: () => wx.showToast({ title: tip || '已复制', icon: 'none' })
    });
  },
  copyAccount() {
    const acc = ((this.data.summary || {}).console || {}).account || {};
    this.copyText(acc.username, '账号已复制');
  },
  _pwKey(acc) {
    const a = acc || {};
    return 'ra_console_pw_' + (a.accountId || a.username || 'default');
  },
  _getSavedPassword() {
    const acc = ((this.data.summary || {}).console || {}).account || {};
    if (acc.mustChangePassword) return '';
    if (this._savedPassword) return this._savedPassword;
    try { this._savedPassword = wx.getStorageSync(this._pwKey(acc)) || ''; } catch (e) { this._savedPassword = ''; }
    return this._savedPassword;
  },
  onPwInput(e) { this.setData({ pwInput: (e.detail && e.detail.value) || '' }); },
  onPwConfirm(e) { this.setData({ pwConfirm: (e.detail && e.detail.value) || '' }); },
  async submitPassword() {
    if (this.data.pwSaving) return;
    const pwd = String(this.data.pwInput || '');
    const confirm = String(this.data.pwConfirm || '');
    if (!pwd) { wx.showToast({ title: '请输入新密码', icon: 'none' }); return; }
    if (pwd.length < 10 || pwd.length > 64) { wx.showToast({ title: '密码长度需为 10-64 位', icon: 'none' }); return; }
    if (!/[A-Za-z]/.test(pwd) || !/\d/.test(pwd)) { wx.showToast({ title: '密码需同时包含字母和数字', icon: 'none' }); return; }
    if (pwd !== confirm) { wx.showToast({ title: '两次输入的密码不一致', icon: 'none' }); return; }
    this.setData({ pwSaving: true });
    try {
      await API.setConsolePassword(pwd, confirm);
      const s = this.data.summary || {};
      const acc = Object.assign({}, (s.console || {}).account || {}, { mustChangePassword: false, password: '' });
      try { wx.setStorageSync(this._pwKey(acc), pwd); } catch (e) {}
      this._savedPassword = pwd;
      this.setData({
        pwSaving: false,
        pwInput: '',
        pwConfirm: '',
        hasSavedPassword: true,
        summary: Object.assign({}, s, { console: Object.assign({}, s.console || {}, { account: acc }) })
      });
      wx.showToast({ title: '密码已设置，可复制去登录', icon: 'none' });
    } catch (e) {
      this.setData({ pwSaving: false });
      wx.showToast({ title: (e && e.message) || '密码设置失败，请重试', icon: 'none' });
    }
  },
  copyPassword() {
    const acc = ((this.data.summary || {}).console || {}).account || {};
    if (acc.mustChangePassword) { wx.showToast({ title: '请先设置管理端登录密码', icon: 'none' }); return; }
    const pwd = this._getSavedPassword();
    if (!pwd) { wx.showToast({ title: '本机未保存密码，请使用已设置的密码登录；忘记可联系平台重置', icon: 'none' }); return; }
    this.copyText(pwd, '密码已复制，去管理端粘贴登录');
  },
  copyAllAccount() {
    const acc = ((this.data.summary || {}).console || {}).account || {};
    if (!acc.username) return;
    const pwd = acc.mustChangePassword ? '' : this._getSavedPassword();
    const text = pwd ? `账号：${acc.username}\n密码：${pwd}` : `账号：${acc.username}`;
    this.copyText(text, pwd ? '账号密码已复制，可直接粘贴登录' : '账号已复制');
  },
  goConsole() {
    const s = this.data.summary || {};
    const acc = (s.console || {}).account || {};
    if (acc.username && acc.mustChangePassword) {
      wx.showToast({ title: '请先设置管理端登录密码', icon: 'none' });
      return;
    }
    const city = (s.agent && s.agent.cityName) || '';
    const title = city ? city + '代理管理端' : '区域经理管理端';
    const url = (s.console && s.console.url) || 'https://sljh.qining.xin/admin/partner.html';
    wx.navigateTo({ url: '/pages/webview/webview?url=' + encodeURIComponent(url) + '&title=' + encodeURIComponent(title) });
  },
  goIntro() {
    wx.navigateTo({ url: '/pages/role-intro/role-intro' });
  },
  retry() { this.load(this.data.selectedAgentId); },
  onShareAppMessage() { return share.friend(this, { title: '算利聚合 · 区域代理数据' }); },
  onShareTimeline() { return share.timeline(this, { title: '算利聚合 · 区域代理数据' }); }
});
