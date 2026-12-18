/* 核心：状态、路由、通用 UI、弹层 */
(function () {
  const KEY = 'cps_app_state_v2';
  const META_KEY = 'cps_app_meta_v2';
  const GUEST_KEY = KEY + ':guest';
  const accountKey = uid => KEY + ':' + String(uid);
  const App = {
    pages: {},
    state: null,
    current: null,
    _storeKey: GUEST_KEY
  };
  window.App = App;

  function defaultState() {
    return {
      loggedIn: false, opened: false, level: 1, realName: false,
      team: null, isLeader: false,
      beans: 0, cash: 0, frozen: 0,
      orders: [], beanTx: [], cashTx: [], withdraws: [], tickets: [],
      directInvites: 3,
      stats: { validOrders: 0, beansEarned: 0 },
      leaderData: null,
      pendingOpen: false,
      pendingJoin: false,
      province: '浙江省', city: '杭州市 · 西湖区', cityName: '杭州市', district: '西湖区', fullAddress: '浙江省杭州市西湖区', locAuth: false,
      phone: '', phoneAuth: false, authDone: false,
      favs: [], favProducts: [], favPages: [], history: [],
      settings: { orderNotify: true, promoNotify: true, couponNotify: true, homeSortDefault: '综合' },
      taxCumIncome: 0, taxCumTax: 0, taxMonths: 1
    };
  }
  function safeJsonParse(raw, fallback) {
    try {
      const v = JSON.parse(raw, (k, val) => (k === '__proto__' || k === 'constructor' || k === 'prototype') ? undefined : val);
      return (v && typeof v === 'object') ? v : fallback;
    } catch (e) { return fallback; }
  }
  App.load = function () {
    let uid = '';
    try {
      const meta = safeJsonParse(localStorage.getItem(META_KEY) || '', null);
      uid = meta && meta.userId ? String(meta.userId) : '';
    } catch (e) { uid = ''; }
    if (!uid) {
      // 未登录 / 旧版迁移：仅保留设备级偏好，丢弃历史个人缓存（订单、收藏、浏览、工单等）
      let legacy = null;
      try { legacy = safeJsonParse(localStorage.getItem(KEY) || '', null); } catch (e) { legacy = null; }
      const base = defaultState();
      if (legacy) {
        ['province', 'city', 'cityName', 'district', 'fullAddress', 'locAuth', 'settings'].forEach(k => { if (legacy[k] !== undefined) base[k] = legacy[k]; });
        try { localStorage.removeItem(KEY); } catch (e) {}
      }
      App._storeKey = GUEST_KEY;
      App.state = base;
      return App.state;
    }
    App._storeKey = accountKey(uid);
    let raw = null;
    try { raw = localStorage.getItem(App._storeKey); } catch (e) { raw = null; }
    const parsed = raw ? safeJsonParse(raw, null) : null;
    App.state = parsed ? Object.assign(defaultState(), parsed) : defaultState();
    App.state.apiUserId = uid;
    App.state.loggedIn = true;
    if (!App.state.stats) App.state.stats = { validOrders: 0, beansEarned: 0 };
    ['orders', 'beanTx', 'cashTx', 'withdraws', 'tickets', 'favProducts', 'favPages', 'history', 'favs', 'waimaiCoupons'].forEach(k => { if (!Array.isArray(App.state[k])) App.state[k] = []; });
    // 兼容历史缓存：订单状态统一为只读进度口径（原平台同步）
    const legacyStatus = { '待收货': '进行中', '待核销': '待使用', '待审核': '待结算', '已入账': '已返利', '已冲正': '已退款' };
    App.state.orders.forEach(o => { if (o && legacyStatus[o.status]) o.status = legacyStatus[o.status]; });
    if (!App.state.province || !App.state.cityName || !App.state.district) {
      const parts = String(App.state.city || '杭州市 · 西湖区').split(' · ');
      App.state.cityName = App.state.cityName || parts[0] || '杭州市';
      App.state.district = App.state.district || parts[1] || '西湖区';
      const pvReg = DATA.REGIONS.find(r => r.cities.some(c => c.city === App.state.cityName));
      App.state.province = App.state.province || (pvReg ? pvReg.province : '浙江省');
      App.state.fullAddress = App.state.province + App.state.cityName + App.state.district;
    }
    if (!App.state.settings) App.state.settings = {};
    const sd = { orderNotify: true, promoNotify: true, couponNotify: true, homeSortDefault: '综合' };
    Object.keys(sd).forEach(k => { if (App.state.settings[k] === undefined) App.state.settings[k] = sd[k]; });
    return App.state;
  };
  App.save = function () {
    try { localStorage.setItem(App._storeKey || GUEST_KEY, JSON.stringify(App.state)); } catch (e) {}
  };
  /* 账号级本地缓存隔离：每个用户独立 key；退出登录即清除该账号本地缓存 */
  App.bindAccount = function (userId) {
    const uid = userId ? String(userId) : '';
    if (!uid) return;
    if (App.state && App.state.apiUserId === uid && App._storeKey === accountKey(uid)) {
      App.state.loggedIn = true;
      return;
    }
    const guest = App.state || {};
    try { if (App._storeKey) localStorage.setItem(App._storeKey, JSON.stringify(guest)); } catch (e) {}
    App._storeKey = accountKey(uid);
    let raw = null;
    try { raw = localStorage.getItem(App._storeKey); } catch (e) { raw = null; }
    let parsed = raw ? safeJsonParse(raw, null) : null;
    if (!parsed) {
      const base = defaultState();
      ['province', 'city', 'cityName', 'district', 'fullAddress', 'locAuth', 'settings'].forEach(k => { if (guest[k] !== undefined) base[k] = guest[k]; });
      parsed = base;
    }
    App.state = Object.assign(defaultState(), parsed);
    App.state.apiUserId = uid;
    App.state.loggedIn = true;
    try { localStorage.setItem(META_KEY, JSON.stringify({ userId: uid })); } catch (e) {}
    App.save();
  };
  App.resetDemo = function () {
    App.state = defaultState();
    App.state.loggedIn = true;
    App.save();
    App.closeSheet();
    App.go('auth');
    App.toast('数据已重置');
  };

  /* ---------- utils ---------- */
  App.esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  App.money = n => '¥' + (Math.round((Number(n) || 0) * 100) / 100).toFixed(2);
  App.time = ts => {
    const d = new Date(ts || Date.now());
    const p = n => String(n).padStart(2, '0');
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };
  App.levelName = lv => (DATA.LEVELS[lv] || DATA.LEVELS[1]).name;
  App.beanYuan = beans => App.money((Number(beans) || 0) / 100);
  /* 劳务报酬累计预扣法（与 PRD 4.5 / 财务口径一致的简化试算；页面提示以实际申报为准） */
  App.calcWithholding = function (amount) {
    const s = App.state || defaultState();
    const amt = Math.max(0, Math.round((Number(amount) || 0) * 100) / 100);
    const prevIncome = Math.max(0, Math.round((Number(s.taxCumIncome) || 0) * 100) / 100);
    const prevTax = Math.max(0, Math.round((Number(s.taxCumTax) || 0) * 100) / 100);
    const cumIncome = Math.round((prevIncome + amt) * 100) / 100;
    const cumFee = Math.round(cumIncome * 0.2 * 100) / 100;
    const months = Math.max(1, Math.floor(Number(s.taxMonths) || 1));
    const cumDeduct = 5000 * months;
    const taxable = Math.max(0, Math.round((cumIncome - cumFee - cumDeduct) * 100) / 100);
    const brackets = [[36000, 0.03, 0], [144000, 0.1, 2520], [300000, 0.2, 16920], [420000, 0.25, 31920], [660000, 0.3, 52920], [960000, 0.35, 85920], [Infinity, 0.45, 181920]];
    const hit = brackets.find(b => taxable <= b[0]) || brackets[brackets.length - 1];
    const cumTax = Math.max(0, Math.round((taxable * hit[1] - hit[2]) * 100) / 100);
    const tax = Math.min(amt, Math.max(0, Math.round((cumTax - prevTax) * 100) / 100));
    return { amount: amt, tax, net: Math.round((amt - tax) * 100) / 100, cumIncome, cumTax };
  };
  App.openedGate = function (title) {
    return {
      title: title || '推客专享', back: true, tab: false,
      html: `<div class="page">${App.empty('coin', '该功能仅对已开通推客开放', '开通推客后可解锁该功能；自购返现规则不受影响')}<button class="btn" onclick="App.go('promoter')">去开通推客</button></div>`
    };
  };
  App.statePill = function () {
    const s = App.state;
    if (!s.opened) return '未开通推客';
    if (s.isLeader) return '推客团长';
    if (s.team) return App.levelName(s.level).split(' ')[0] + ' 团员';
    return App.levelName(s.level).split(' ')[0] + ' 推客';
  };
  App.selfRebate = function (p) {
    const s = App.state;
    // 自购返现对所有登录用户开放（未开通推客也可享，开通/加团后自购不变）
    if (p && p.source === 'server') {
      // 服务端仅返回预计到账金额；未登录或不可返利时不展示本地估算
      if (s.loggedIn && Number.isFinite(Number(p.estimateBeans))) {
        return { beans: Number(p.estimateBeans), amount: Number(p.estimateAmount) || Number(p.estimateBeans) / 100 };
      }
      return null;
    }
    return DATA.calc(p, 'self', s.level || 1);
  };
  App.shareRebate = function (p) {
    const s = App.state;
    // 分享佣金需开通推客；加团分享按加团权益，未加团按普通分享权益
    if (!s.opened) return null;
    if (p && p.source === 'server') {
      // 服务端按用户真实权益计算后返回预估金额，前端不做比例推算
      if (Number.isFinite(Number(p.shareEstimateBeans))) {
        return { beans: Number(p.shareEstimateBeans), amount: Number(p.shareEstimateAmount) || Number(p.shareEstimateBeans) / 100 };
      }
      return null;
    }
    return DATA.calc(p, (s.team || s.isLeader) ? 'shareTeam' : 'share', s.level || 1);
  };

  /* ---------- icons ---------- */
  /* 统一线性图标（开源 Lucide 风格，24×24，圆角描边） */
  const ICONS = {
    home: '<path d="M3 10.5 12 3l9 7.5"/><path d="M5.5 9.5V20h5v-5.5h3V20h5V9.5"/>',
    users: '<circle cx="9" cy="8" r="3.2"/><path d="M3 19c.4-3.2 2.8-5 6-5s5.6 1.8 6 5"/><path d="M16 5.6a3 3 0 0 1 0 5.8"/><path d="M17.5 14.4c2 .5 3.3 2.3 3.5 4.6"/>',
    list: '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M8 9h8M8 12.5h8M8 16h5"/>',
    user: '<circle cx="12" cy="8" r="3.4"/><path d="M5 20c.5-3.6 3.3-5.6 7-5.6s6.5 2 7 5.6"/>',
    search: '<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.4 4.4"/>',
    back: '<path d="m14.5 5-7 7 7 7"/>',
    chev: '<path d="m9 5 7 7-7 7"/>',
    check: '<path d="m4 12.5 5 5L20 6.5"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 10.5V17"/><circle cx="12" cy="7.4" r=".6" fill="currentColor" stroke="none"/>',
    shield: '<path d="M12 3 4.5 6v6c0 4.6 3.2 8 7.5 9 4.3-1 7.5-4.4 7.5-9V6z"/><path d="m8.8 12 2.3 2.3 4-4.2"/>',
    share: '<circle cx="6" cy="12" r="2.5"/><circle cx="17" cy="6" r="2.5"/><circle cx="17" cy="18" r="2.5"/><path d="m8.2 10.9 6.6-3.8M8.2 13.1l6.6 3.8"/>',
    star: '<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3 6.4 20.2l1.1-6.2L3 9.6l6.2-.9z"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5.4l3.4 2"/>',
    doc: '<path d="M6 3.5h8l4 4V20H6z"/><path d="M14 3.5V8h4M9 12h6M9 15.5h6"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    mapPin: '<path d="M12 21s7-6.1 7-11a7 7 0 1 0-14 0c0 4.9 7 11 7 11Z"/><circle cx="12" cy="10" r="2.6"/>',
    ticket: '<path d="M3 8.5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v1.7a1.8 1.8 0 0 0 0 3.6v1.7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-1.7a1.8 1.8 0 0 0 0-3.6V8.5Z"/><path d="M15 7v2M15 11v2M15 15v2"/>',
    bowl: '<path d="M4 11h16a8 8 0 0 1-16 0Z"/><path d="M3 20h18"/><path d="M9 7c0-1.4 1.1-1.8 1.1-3M13.2 7c0-1.4 1.1-1.8 1.1-3"/>',
    bag: '<path d="M6 8h12l1 12H5L6 8Z"/><path d="M9 8V6a3 3 0 0 1 6 0v2"/>',
    hotel: '<path d="M4 21V5a1 1 0 0 1 1-1h9a1 1 0 0 1 1 1v16"/><path d="M15 10h4a1 1 0 0 1 1 1v10"/><path d="M3 21h18"/><path d="M8 8h3M8 12h3M8 16h3"/>',
    car: '<path d="M4 16v-3.2L6 8h12l2 4.8V16"/><path d="M4 16h16M6 16v2.5h2.5V16M15.5 16v2.5H18V16"/><path d="M7 12.5h10"/>',
    plane: '<path d="M21 15.5 3.5 9.2l1.8-1.8 5.2 1.4L15 4l2 1.5-2.8 5.2 4 1.1 1.8-1.3 1.5 1.5-1.8 4.5Z"/><path d="m5 19 4-4"/>',
    zap: '<path d="M13 2 4.5 13.5H11l-1 8.5 9-12h-6.5L13 2Z"/>',
    phone: '<rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M10.5 18.3h3"/>',
    parcel: '<path d="M3 7.5 12 3l9 4.5v9L12 21l-9-4.5v-9Z"/><path d="M3 7.5 12 12l9-4.5M12 12v9M7.5 5.2l9 4.6"/>',
    software: '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8M12 17v4"/><path d="m10 8 4 2.5-4 2.5Z"/>',
    store: '<path d="M4 10v10h16V10"/><path d="M3 10l2-6h14l2 6"/><path d="M3 10h18"/><path d="M9 20v-5h6v5"/><path d="M8 4v2M12 4v2M16 4v2"/>',
    film: '<rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M8 5v14M16 5v14M3 9.5h5M3 14.5h5M16 9.5h5M16 14.5h5"/>',
    coin: '<circle cx="12" cy="12" r="8.6"/><path d="M9 8.2l3 4.2 3-4.2M12 12.4V16M9.2 12.8h5.6M9.2 15h5.6"/>',
    flame: '<path d="M12 3c1 3.4 5 5 5 9a5 5 0 0 1-10 0c0-2 1-3.4 2-4.4.5 1.4 1.2 1.9 1.9 1.9 0-2.4-.4-4.4 1.1-6.5Z"/>',
    gift: '<rect x="3" y="8" width="18" height="12" rx="2"/><path d="M3 12h18M12 8v12"/><path d="M12 8c-1.5-3-5-3-5-1s2.5 1.5 5 1ZM12 8c1.5-3 5-3 5-1s-2.5 1.5-5 1Z"/>',
    crown: '<path d="M4 18h16l1-10-5 3-4-6-4 6-5-3 1 10Z"/><path d="M5 21h14"/>',
    medal: '<circle cx="12" cy="14" r="5"/><path d="M8.5 9.5 6 3h4l2 5.2M15.5 9.5 18 3h-4l-2 5.2"/><path d="m12 11.8.8 1.6 1.8.2-1.3 1.2.4 1.8-1.7-.9-1.7.9.4-1.8-1.3-1.2 1.8-.2.8-1.6Z"/>',
    link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1.5 1.5"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1.5-1.5"/>',
    megaphone: '<path d="M3 11v2a1 1 0 0 0 1 1h2l5 4V6l-5 4H4a1 1 0 0 0-1 1Z"/><path d="M15 8.5a5 5 0 0 1 0 7M18 5.5a9 9 0 0 1 0 13"/>',
    book: '<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v16H6.5A2.5 2.5 0 0 0 4 21.5v-16Z"/><path d="M4 19a2.5 2.5 0 0 1 2.5-2.5H20"/>',
    wallet: '<path d="M3 7.5A2.5 2.5 0 0 1 5.5 5H18a2 2 0 0 1 2 2v1H3V7.5Z"/><rect x="3" y="8" width="18" height="11" rx="2.5"/><path d="M16 13.5h2"/>',
    receipt: '<path d="M6 3h12v18l-2-1.5L14 21l-2-1.5L10 21l-2-1.5L6 21V3Z"/><path d="M9 8h6M9 12h6M9 16h4"/>',
    team: '<circle cx="9" cy="8" r="3"/><path d="M3 19c.4-3 2.7-4.8 6-4.8s5.6 1.8 6 4.8"/><path d="M16 5.5a3 3 0 0 1 0 5.5M17.5 14.5c2 .5 3.3 2.2 3.5 4.5"/>',
    chart: '<path d="M4 20V4M4 20h16M8 16v-4M12 16V8M16 16v-6"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z"/>',
    headset: '<path d="M4 14a8 8 0 0 1 16 0"/><rect x="3" y="13" width="4" height="6" rx="1.5"/><rect x="17" y="13" width="4" height="6" rx="1.5"/><path d="M19 19v1a2 2 0 0 1-2 2h-3"/>',
    map: '<path d="m3 6 6-3 6 3 6-3v15l-6 3-6-3-6 3V6Z"/><path d="M9 3v15M15 6v15"/>',
    exchange: '<path d="M4 8h14M14 4l4 4-4 4M20 16H6M10 12l-4 4 4 4"/>',
    bank: '<path d="M3 10 12 4l9 6"/><path d="M5 10v8M9.5 10v8M14.5 10v8M19 10v8M3 20h18"/>',
    idcard: '<rect x="3" y="5" width="18" height="14" rx="2.5"/><circle cx="8.5" cy="11" r="2"/><path d="M5.5 16c.4-1.5 1.6-2.2 3-2.2s2.6.7 3 2.2M14 10h4M14 13.5h3"/>',
    clipboard: '<rect x="6" y="4" width="12" height="17" rx="2"/><path d="M9 4V3h6v1M9 9h6M9 13h6M9 17h4"/>',
    rocket: '<path d="M12 15c-1.5-1.5-2-3-2-5 0-3 2-6 6-7 1 1 1.5 3 1 5.5S15 13 12 15Z"/><path d="M9.5 12.5 6 14l1.5-4M11.5 14.5 10 18l4-1.5"/><circle cx="14.5" cy="7.5" r="1"/>',
    sparkle: '<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3Z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8L19 15Z"/>',
    arrowRight: '<path d="M5 12h14M14 7l5 5-5 5"/>'
  };
  App.icon = (name, cls) => `<svg class="ic ${cls || ''}" viewBox="0 0 24 24">${ICONS[name] || ''}</svg>`;
  App.tabIcon = name => `<svg viewBox="0 0 24 24">${ICONS[name] || ''}</svg>`;
  App.iconTile = (name, bg, color, cls) => `<span class="icon-tile ${cls || ''}" style="background:${bg || '#FFF3EA'};color:${color || '#FF5A1F'}">${App.icon(name)}</span>`;

  /* ---------- shared components ---------- */
  App.prodCard = function (p) {
    const s = App.state;
    const pending = DATA.isPending(p);
    const rb = App.selfRebate(p);
    const saved = Math.max(0, p.origPrice - p.price);
    return `<div class="prod-card" onclick="App.go('product/${p.id}')">
      <div class="prod-pic" style="background:${p.bg}">
        <span>${p.emoji}</span>
        ${pending ? `<span class="pic-tag">暂不可售</span>` : (saved > 0 ? `<span class="pic-tag">券 ¥${saved.toFixed(1)}</span>` : '')}
      </div>
      <div class="prod-info">
        <div class="pt">${App.esc(p.title)}</div>
        <div class="prod-tags">
          <span class="badge">${App.esc(p.platform)}</span>
          ${pending ? `<span class="badge" style="background:#EEF1F5;color:#5B6472">暂不可售</span>` : (() => {
            const info = DATA.actionInfo(p, p.platform);
            if (info.type === 'copy_code') return `<span class="badge" style="background:#FFF3E8;color:#D95F00">复制淘口令</span>`;
            if (info.type === 'direct') return `<span class="badge" style="background:#EAF2FF;color:#3B7BFF">直达</span>`;
            return `<span class="badge" style="background:#EEF1F5;color:#5B6472">领券 / 搜索</span>`;
          })() + p.tags.slice(0, 2).map(t => `<span class="badge orange">${App.esc(t)}</span>`).join('')}
        </div>
        <div class="prod-bottom">
          <div>
            ${pending ? `<span class="price" style="font-size:13px;color:#8A93A0">暂不可售</span><span class="sold" style="margin-left:4px">所属平台暂未接入</span>` : `<span class="price"><small>¥</small>${p.price.toFixed(p.price % 1 === 0 ? 0 : 1)}</span>${p.origPrice > p.price ? `<span class="price-ori">¥${p.origPrice.toFixed(1)}</span>` : `<span class="badge" style="margin-left:5px;background:#EEF1F5;color:#5B6472">日常价</span>`}`}
          </div>
          ${pending ? `<span class="sold">暂未开放</span>` : (rb ? `<span class="rebate-line">${App.icon('coin')} ${rb.beans} 金豆 ≈ ${App.money(rb.amount)}</span>` : `<span class="sold">已售 ${p.sold}</span>`)}
        </div>
      </div>
    </div>`;
  };
  App.notOpenedBanner = function () { return ''; };
  App.sceneSourceBar = function (sceneKey, extra) {
    const ss = DATA.sourceSummary(sceneKey);
    return `<div class="tip" style="margin-bottom:10px">${App.icon('info')}<span><b>比价来源：</b>${App.esc(ss.text)}${extra ? '；' + extra : ''}</span></div>`;
  };
  const EMOJI_ICON = { '🧾':'receipt', '📣':'megaphone', '🪙':'coin', '👑':'crown', '🏅':'medal', '🔗':'link', '👥':'team', '🔍':'search', '🪪':'idcard', '🗺️':'map', '📖':'book' };
  App.empty = (icon, title, sub) => {
    const name = ICONS[icon] ? icon : EMOJI_ICON[icon];
    const inner = name ? `<span class="empty-ic">${App.icon(name)}</span>` : icon;
    return `<div class="empty"><div class="e-ic">${inner}</div><b>${title}</b><div class="small">${sub || ''}</div></div>`;
  };
  App.kv = (k, v) => `<div class="kv-row"><span>${k}</span><b>${v}</b></div>`;

  /* ---------- navigation / sheet / toast ---------- */
  App.navStack = [];
  App.go = function (path, opts) {
    App.closeSheet();
    const target = '#/' + path;
    if (location.hash === target) { App.render(); return; }
    if (!(opts && opts.replace)) App.navStack.push(location.hash || '#/home');
    location.hash = target;
  };
  App.tabGo = function (path) {
    App.navStack = [];
    App.closeSheet();
    const target = '#/' + path;
    if (location.hash === target) App.render(); else location.hash = target;
  };
  App.back = function () {
    App.closeSheet();
    const prev = App.navStack.pop();
    if (prev && prev !== location.hash) { location.hash = prev; return; }
    if (location.hash !== '#/home') { location.hash = '#/home'; return; }
    App.render();
  };
  App.selCompare = {};
  App.selectedOffer = function (p) {
    const cps = DATA.compares(p);
    const avail = cps.filter(c => !c.pending && c.price != null);
    if (!avail.length) return cps[0] || { platform: p.platform, price: null, pending: true };
    const chosen = App.selCompare[p.id] ? avail.find(c => c.platform === App.selCompare[p.id]) : null;
    if (chosen) return chosen;
    // 电商不做同款比价：默认展示该商品自身平台，从电商列表进入时按用户所点平台
    if (p.scene === 'ec') {
      const own = avail.find(c => c.platform === p.platform);
      if (own) return own;
    }
    return avail.reduce((a, b) => (b.price < a.price ? b : a), avail[0]);
  };
  App.selectOffer = function (id, platform) {
    const p = DATA.product(id);
    const off = p ? DATA.compares(p).find(c => c.platform === platform) : null;
    if (off && (off.pending || off.price == null)) { App.toast(platform + ' 暂不可售'); return; }
    App.selCompare[id] = platform;
    App.render();
    App.toast('已选择 ' + platform + '，将按该平台券后价下单');
  };
  App.openCapsule = function () {
    const s = App.state;
    const isProd = (location.hash || '').startsWith('#/product/');
    const faved = isProd
      ? (s.favProducts || []).includes((location.hash || '').split('/')[2])
      : (s.favPages || []).some(x => x.hash === location.hash);
    App.openSheet(`
      <h3>小程序菜单</h3>
      <div class="sheet-sub">算利聚合 · 优惠返利</div>
      <div class="card" style="padding:4px 14px">
        <div class="row-link" onclick="App.copyText(location.href)"><span class="row-ic">${App.icon('share')}</span><div class="row-tx"><b>转发给朋友</b><span>复制当前页面链接，可粘贴发送给好友</span></div><span class="chev">${App.icon('chev')}</span></div>
        <div class="row-link" onclick="App.toggleFav()"><span class="row-ic">${App.icon('star')}</span><div class="row-tx"><b>${faved ? '取消收藏当前页面' : '收藏当前页面'}</b><span>收藏后可在这里再次管理</span></div><span class="chev">${App.icon('chev')}</span></div>
        <div class="row-link" onclick="App.copyText(location.href)"><span class="row-ic">${App.icon('link')}</span><div class="row-tx"><b>复制页面链接</b><span>${A_esc(location.hash || '#/home')}</span></div><span class="chev">${App.icon('chev')}</span></div>
        <div class="row-link" onclick="App.tabGo('home')"><span class="row-ic">${App.icon('home')}</span><div class="row-tx"><b>返回首页</b><span>回到购物首页</span></div><span class="chev">${App.icon('chev')}</span></div>
        <div class="row-link" onclick="App.go('rules')"><span class="row-ic">${App.icon('book')}</span><div class="row-tx"><b>关于算利聚合</b><span>查看返现规则与使用说明</span></div><span class="chev">${App.icon('chev')}</span></div>
      </div>
      <button class="btn ghost" style="margin-top:8px" onclick="App.closeSheet()">关闭</button>
    `);
  };
  App.toggleFav = function () {
    const s = App.state;
    const h = location.hash || '#/home';
    if (h.startsWith('#/product/')) {
      const id = h.split('/')[2];
      App.toggleFavProduct(id);
      return;
    }
    s.favPages = s.favPages || [];
    const i = s.favPages.findIndex(x => x.hash === h);
    if (i >= 0) { s.favPages.splice(i, 1); App.toast('已取消收藏'); }
    else {
      const title = (document.querySelector('.nav-title') || {}).textContent || '收藏页面';
      s.favPages.unshift({ hash: h, title, time: Date.now() });
      App.toast('已收藏当前页面');
    }
    App.save(); App.closeSheet(); App.render();
  };
  App.toggleFavProduct = function (id) {
    const s = App.state;
    s.favProducts = s.favProducts || [];
    const i = s.favProducts.indexOf(id);
    if (i >= 0) { s.favProducts.splice(i, 1); App.toast('已取消收藏'); }
    else { s.favProducts.unshift(id); App.toast('已收藏商品'); }
    App.save(); App.render();
  };
  App.recordHistory = function (id) {
    const s = App.state;
    s.history = s.history || [];
    const i = s.history.indexOf(id);
    if (i >= 0) s.history.splice(i, 1);
    s.history.unshift(id);
    if (s.history.length > 30) s.history.length = 30;
    App.save();
  };
  App.clearHistory = function () {
    App.state.history = [];
    App.save(); App.render();
    App.toast('浏览记录已清空');
  };
  App.toggleSetting = function (key, label) {
    const s = App.state;
    s.settings = s.settings || {};
    s.settings[key] = !s.settings[key];
    App.save(); App.render();
    App.toast((label || '设置') + (s.settings[key] ? '已开启' : '已关闭'));
  };
  App.setSetting = function (key, val, label) {
    const s = App.state;
    s.settings = s.settings || {};
    s.settings[key] = val;
    if (key === 'homeSortDefault') App.homeSort = val;
    App.save(); App.render();
    App.toast((label || '设置') + '已更新：' + val);
  };
  App.confirmClearCache = function () {
    App.openSheet(`
      <h3>清除缓存</h3>
      <div class="sheet-sub">将清理浏览记录等本地临时数据，不影响订单、金豆与收藏</div>
      <div class="tip orange" style="margin-bottom:12px">${App.icon('info')}<span>当前浏览记录 ${(App.state.history || []).length} 条，清除后不可恢复。</span></div>
      <button class="btn" onclick="App.doClearCache()">确认清除</button>
      <button class="btn ghost" style="margin-top:8px" onclick="App.closeSheet()">取消</button>
    `);
  };
  App.doClearCache = function () {
    App.state.history = [];
    App.save(); App.closeSheet(); App.render();
    App.toast('缓存已清除');
  };
  App.openDoc = function (type) {
    const docs = {
      '用户协议': '欢迎使用算利聚合。本平台仅提供优惠信息展示、跨平台比价与导购服务，商品交易、支付与售后均在原平台完成。开通推客后可按平台规则查看本单预计返现金额与金豆；预估金额以最终结算为准。请勿利用平台进行虚假交易、套现或违规推广。',
      '隐私政策': '我们仅在为你提供位置推荐、账号登录、订单通知与提现服务时使用必要信息：位置信息（经你授权后用于本地优惠推荐）、手机号（经你授权后用于登录与账户安全）。未经授权不会采集，也不会向第三方出售。你可以随时在「设置 → 位置与授权」查看或管理授权状态。',
      '推客协议': `算利聚合推客合作协议（生效日期：2026年1月1日）

一、协议主体与接受方式
1. 本协议由算利聚合平台运营方（以下简称“平台”）与申请开通推客服务的用户（以下简称“推客”）共同订立。
2. 推客完成实名认证、勾选同意本协议并点击开通后，本协议立即生效；推客应认真阅读全部条款，特别是加粗/标明的佣金结算、违规处理、税务与个人信息条款。

二、服务内容与开通条件
1. 推客服务为 0 元开通，平台不收取开通费、保证金或培训费。
2. 开通条件：年满 18 周岁、完成实名认证、绑定本人微信及手机号、同意本协议及隐私政策；同一身份证仅可绑定一个推客账号。
3. 平台提供商品/活动信息展示、跨平台同款比价、专属推广链接或口令生成、订单跟踪、金豆与现金收益展示、提现申请等工具服务；商品交易、支付、配送、开票与售后由原商品/服务平台提供，平台不承接交易与售后。

三、推客等级与权益
1. 等级分为 Lv1 初级、Lv2 中级、Lv3 高级，按累计有效订单数、累计到账金豆及直邀有效用户数自动评定，只升不降；达到升级条件后系统自动生效。
2. 推客权益包括：自购返现（所有登录用户均可享，开通或入团后规则不变）、分享成交佣金（需开通推客，等级越高分享佣金越高，加入团队后更有优势）、团长奖励（针对团内其他成员订单，团长本人购买或直接分享不重复享受）及平台提供的推广工具。不同商品、品类、活动、渠道的返现金额可能不同，以商品页展示及最终结算为准；具体返佣比例与结算口径属于平台内部规则，不对外公示；所有链路仅一层，不设二级 / 三级分佣。
3. 平台可能根据业务运营、渠道政策调整等级权益或活动规则，调整前通过页面公告或站内通知公示；已产生的有效订单按订单确认时规则结算。

四、佣金计算、金豆与结算
1. 页面展示的预计返现金额、金豆数量均为预估值，按商品实际结算基数、推客身份、所在团队、活动规则及平台系数计算，最终以订单完成售后期后的结算结果为准。
2. 金豆为平台内收益计量单位，100 金豆 = 人民币 1.00 元；推客可将金豆兑换为现金余额并申请提现，提现规则、最低金额、单笔/每日限额以页面展示及平台公告为准。
3. 订单有效条件：通过推客专属链接/口令/分享卡片完成下单，订单确认收货（团购为到店核销）并经过售后期且无退款、无违规风控拦截，方可结算入账。
4. 订单发生全额或部分退款、渠道扣罚、违规取消等情形时，平台有权按实际退款比例冲正已入账或待入账的收益；金豆不足时从现金余额扣回，并有权追偿。
5. 推客收益属于个人劳务报酬/经营所得性质，平台依法代扣代缴或协助申报相应税费；推客应提供真实、准确的身份与税务信息，因信息不实导致的税务责任由推客承担。

五、团队关系与团长规则
1. 团队关系仅通过团长发送的微信小程序邀请卡片建立，好友点击卡片、阅读并确认入团协议后生效；推客不能自行搜索或直接加入团队。
2. 同一用户同一时间只能加入一个团队；入团后锁定期 30 天，锁定期内不可退出或变更团队；退出/被移除后再次入团按平台冷却期规则执行。
3. 自购返现规则不因开通推客或入团而改变；加入团队后分享佣金按团内权益计算，等级越高分享佣金越高。团长奖励仅针对符合资格团长的团内其他成员订单，团长本人购买或直接分享的订单不重复享受；具体返佣口径与结算标准以平台内部规则为准，不对外公示。
4. 团长资格需经平台审核/客服核实，不得转让、售卖或出借；团长未达到月度考核要求的，平台可暂停其团长资格或团长奖励，具体以团长规则页面为准。

六、推客行为规范（禁止事项）
1. 禁止虚假交易、刷单、自买自卖、恶意套现、拆分订单、伪造订单或利用技术手段篡改订单/归因/金额；
2. 禁止通过批量注册账号、冒用他人身份、重复实名、控制多账号互刷等方式套取返利；
3. 禁止诱导分享、强制转发、虚假宣传、夸大收益、承诺保底收益或冒充平台/官方客服；
4. 禁止使用外挂、爬虫、脚本、劫持链接、劫持唤端、篡改推广参数、劫持他人客户等不正当手段推广；
5. 禁止推广国家法律法规禁止的商品或服务，禁止侵害平台、渠道、商家或消费者合法权益；
6. 推客应遵守微信小程序平台规则及各 CPS 联盟规则，不得发布违反公序良俗或侵犯他人隐私的内容。

七、违规处理与责任
1. 推客违反本协议或平台规则的，平台有权视情节采取警告、删除违规推广内容、冻结金豆/现金余额、暂停或取消返利、撤销推客/团长资格、解除团队关系、终止本协议等措施，并保留追偿损失及追究法律责任的权利。
2. 因推客违规导致平台或第三方被投诉、处罚、索赔的，推客应承担相应赔偿责任；涉嫌违法犯罪的，平台将依法向有关机关举报。
3. 平台有权对异常订单、异常归因、异常提现进行风控审核，审核期间相关收益可暂缓结算。

八、个人信息与数据保护
1. 平台仅在提供推客服务、实名核验、提现与税务申报所必需的范围内收集、使用推客姓名、身份证号、手机号、收款账户等信息，并采取加密、脱敏等安全措施。
2. 推客可在「我的 → 设置」管理授权、查看协议或申请注销账号；注销前应结清相关收益与税费，法律法规要求留存的记录除外。

九、协议变更、终止与争议解决
1. 平台有权根据法律法规、监管要求或业务调整修订本协议，修订版本在平台公示后生效；推客继续使用推客服务视为接受修订内容。
2. 推客可随时停止推广并申请退出；推客严重违规或被主管机关要求时，平台可立即暂停或终止服务。
3. 因本协议发生的争议，双方应友好协商；协商不成的，提交平台运营方所在地有管辖权的人民法院诉讼解决（法律另有强制规定的除外）。

十、其他
1. 本协议与《用户协议》《隐私政策》《团长规则》及平台公示的活动规则共同构成完整约定；不一致处以专项规则或最新公示为准。
2. 平台客服渠道：小程序「我的 → 客服与申诉」；推客应妥善保管账号、验证码及支付密码，因自身保管不善造成的损失由推客自行承担。`
    };
    App.openSheet(`
      <h3>${type}</h3>
      <div class="sheet-sub">算利聚合 · ${type}${type === '推客协议' ? ' · 完整版' : ''}</div>
      <div class="card" style="max-height:54vh;overflow:auto;background:#FAFBFD">
        <div class="small" style="line-height:1.9;color:var(--ink2);white-space:pre-line">${docs[type] || ''}</div>
      </div>
      <button class="btn" onclick="App.closeSheet()">我已阅读</button>
    `);
  };
  function A_esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  App.openSheet = function (html) {
    document.getElementById('sheet').innerHTML = html;
    document.getElementById('sheetMask').classList.add('on');
  };
  App.closeSheet = function (e) {
    if (e && e.target && e.target.id !== 'sheetMask') return;
    document.getElementById('sheetMask').classList.remove('on');
  };
  let toastTimer = null;
  App.toast = function (msg) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('on'), 2200);
  };

  /* ---------- 位置选择（省 / 市 / 区三级分轨联动，定位到地址并匹配当地资源） ---------- */
  App.location = function () {
    const s = App.state || {};
    const cityName = s.cityName || String(s.city || '杭州市 · 西湖区').split(' · ')[0];
    const district = s.district || String(s.city || '').split(' · ')[1] || '西湖区';
    const pvReg = DATA.REGIONS.find(r => r.cities.some(c => c.city === cityName));
    const province = s.province || (pvReg ? pvReg.province : '浙江省');
    return { province, cityName, district, city: `${cityName} · ${district}`, fullAddress: `${province}${cityName}${district}` };
  };
  App.openLocationPicker = function () {
    const cur = App.location();
    App._loc = { province: cur.province, cityName: cur.cityName, district: cur.district };
    App.openSheet(`
      <h3>选择位置</h3>
      <div class="sheet-sub">省 / 市 / 区三级选择 · 当前位置：${App.esc(cur.fullAddress)}</div>
      <div class="search-head" style="margin-bottom:10px">
        <input class="input" id="locSearch" placeholder="搜索省 / 市 / 区，例如 江苏 / 南京 / 鼓楼" oninput="App.filterLocation(this.value)">
      </div>
      <div id="locCascade">${App.locationCascadeHtml()}</div>
      <div id="locSearchResults"></div>
      <button class="btn soft" style="margin-top:6px" onclick="App.useCurrentLocation()">使用当前定位（自动匹配最近城市）</button>
    `);
  };
  App.locationCascadeHtml = function () {
    const pick = App._loc || App.location();
    const reg = DATA.REGIONS.find(x => x.province === pick.province) || DATA.REGIONS[0];
    const cityObj = reg.cities.find(x => x.city === pick.cityName) || reg.cities[0];
    const districts = cityObj.districts || [];
    const dist = districts.includes(pick.district) ? pick.district : districts[0];
    const col = (items, current, fn) => `<div class="loc-col">${items.map(x => `<button class="loc-opt ${x === current ? 'on' : ''}" onclick="${fn}('${App.esc(x)}')">${App.esc(x)}</button>`).join('')}</div>`;
    return `
      <div class="loc-crumb">已选：${App.esc(pick.province)} · ${App.esc(pick.cityName)} · ${App.esc(dist)}</div>
      <div class="loc-cascade">
        ${col(DATA.REGIONS.map(x => x.province), pick.province, 'App.locPickProvince')}
        ${col(reg.cities.map(x => x.city), pick.cityName, 'App.locPickCity')}
        ${col(districts, dist, 'App.locPickDistrict')}
      </div>
      <div class="loc-col-head"><span>省</span><span>市</span><span>区 / 县</span></div>
      <button class="btn primary" style="margin-top:8px" onclick="App.locConfirm()">定位到该地址</button>
    `;
  };
  App.refreshLocCascade = function () {
    const box = document.getElementById('locCascade');
    if (box) box.innerHTML = App.locationCascadeHtml();
    const sres = document.getElementById('locSearchResults');
    if (sres) sres.innerHTML = '';
  };
  App.locPickProvince = function (province) {
    const reg = DATA.REGIONS.find(x => x.province === province) || DATA.REGIONS[0];
    App._loc = { province: reg.province, cityName: reg.cities[0].city, district: reg.cities[0].districts[0] };
    App.refreshLocCascade();
  };
  App.locPickCity = function (city) {
    const pick = App._loc || App.location();
    const reg = DATA.REGIONS.find(x => x.province === pick.province) || DATA.REGIONS[0];
    const ct = reg.cities.find(x => x.city === city) || reg.cities[0];
    App._loc = { province: reg.province, cityName: ct.city, district: ct.districts[0] };
    App.refreshLocCascade();
  };
  App.locPickDistrict = function (district) {
    const pick = App._loc || App.location();
    const reg = DATA.REGIONS.find(x => x.province === pick.province) || DATA.REGIONS[0];
    const ct = reg.cities.find(x => x.city === pick.cityName) || reg.cities[0];
    App._loc = { province: reg.province, cityName: ct.city, district: ct.districts.includes(district) ? district : ct.districts[0] };
    App.refreshLocCascade();
  };
  App.locConfirm = function () {
    const pick = App._loc || App.location();
    App.setLocation(pick.province, pick.cityName, pick.district);
  };
  App.filterLocation = function (kw) {
    const k = String(kw || '').trim().toLowerCase();
    const cascade = document.getElementById('locCascade');
    const res = document.getElementById('locSearchResults');
    if (!res) return;
    if (!k) {
      if (cascade) cascade.style.display = '';
      res.innerHTML = '';
      return;
    }
    if (cascade) cascade.style.display = 'none';
    const hits = [];
    DATA.REGIONS.forEach(reg => reg.cities.forEach(ct => ct.districts.forEach(d => {
      const full = reg.province + ct.city + d;
      if (full.toLowerCase().includes(k)) hits.push({ province: reg.province, city: ct.city, district: d });
    })));
    if (!hits.length) { res.innerHTML = `<div class="small muted" style="text-align:center;padding:16px 0">未找到匹配地址，请尝试其他省 / 市 / 区</div>`; return; }
    res.innerHTML = `<div style="max-height:42vh;overflow:auto;margin-top:4px">${hits.slice(0, 30).map(h => `<button class="btn ghost sm" style="width:100%;justify-content:flex-start;margin-bottom:6px" onclick="App.setLocation('${App.esc(h.province)}','${App.esc(h.city)}','${App.esc(h.district)}')">${App.esc(h.province)} · ${App.esc(h.city)} · ${App.esc(h.district)}</button>`).join('')}</div>`;
  };
  App.setLocation = function (province, cityName, district) {
    if (!cityName && !district) { // 兼容旧调用：传入 "城市 · 区县"
      const parts = String(province || '').split(' · ');
      cityName = parts[0] || '杭州市'; district = parts[1] || '西湖区'; province = App.location().province;
    }
    const reg = DATA.REGIONS.find(x => x.province === province);
    const ct = reg ? (reg.cities.find(x => x.city === cityName) || reg.cities[0]) : null;
    const prov = reg ? reg.province : (province || '浙江省');
    const city = ct ? ct.city : (cityName || '杭州市');
    const dist = (ct && ct.districts.includes(district)) ? district : (ct ? ct.districts[0] : (district || '西湖区'));
    const s = App.state;
    s.province = prov; s.cityName = city; s.district = dist;
    s.city = `${city} · ${dist}`;
    s.fullAddress = `${prov}${city}${dist}`;
    s.locAuth = true;
    App.save();
    App.closeSheet();
    App.render();
    App.toast('已定位到 ' + s.fullAddress + '，已匹配当地优惠');
  };
  App.useCurrentLocation = function () {
    const finish = (lat, lng) => {
      let best = null, bestD = Infinity;
      DATA.REGIONS.forEach(reg => reg.cities.forEach(ct => {
        if (ct.lat == null) return;
        const d = Math.pow(ct.lat - lat, 2) + Math.pow(ct.lng - lng, 2);
        if (d < bestD) { bestD = d; best = { province: reg.province, cityName: ct.city, district: ct.districts[0] }; }
      }));
      if (!best) best = { province: '浙江省', cityName: '杭州市', district: '西湖区' };
      App.setLocation(best.province, best.cityName, best.district);
    };
    if (typeof navigator !== 'undefined' && navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(
        pos => finish(pos.coords.latitude, pos.coords.longitude),
        () => finish(30.2741, 120.1551),
        { timeout: 1500, maximumAge: 60000 }
      );
    } else finish(30.2741, 120.1551);
  };

  /* ---------- 真实数据接入 ---------- */
  App.api = { online: false, user: null, productCount: 0, activityCount: 0, notice: '', lastSyncAt: 0, lastError: '' };
  App.loadRemoteData = async function (options = {}) {
    if (!window.CPS_API) return false;
    try {
      try { await CPS_API.me(); } catch (e) {}
      const cat = await CPS_API.loadCatalog();
      const accountUser = cat.user || CPS_API.user || null;
      if (accountUser && accountUser.id) App.bindAccount(accountUser.id);
      const applied = DATA.applyServerCatalog({ products: cat.products, activities: cat.activities });
      App.api = {
        online: true, user: cat.user || CPS_API.user || null,
        productCount: applied.products, activityCount: applied.activities,
        notice: cat.notice || '',
        lastSyncAt: Date.now(), lastError: ''
      };
      if (cat.user) {
        App.state.loggedIn = true;
        App.state.authDone = true;
        App.state.apiUserId = cat.user.id;
        App.state.phone = cat.user.phone || App.state.phone;
        if (cat.user.phone) App.state.phoneAuth = true;
        App.save();
      }
      if (cat.user) {
        try { await App.syncRemoteAccount(); } catch (e) {}
      }
      if (!options.silent) App.toast(`已加载实时数据：${applied.products} 个商品 / ${applied.activities} 个活动`);
      return true;
    } catch (e) {
      App.api.online = false;
      App.api.lastError = (e && e.message) || '服务端连接失败';
      if (!options.silent) App.toast('实时数据加载失败：' + App.api.lastError);
      return false;
    }
  };
  App.refreshRemoteData = async function () {
    App.toast('正在刷新实时数据…');
    const ok = await App.loadRemoteData({ silent: true });
    if (ok) App.render(); else App.toast('刷新失败：' + (App.api.lastError || '服务端未启动'));
  };

  /* ---------- login ---------- */
  App.login = async function () {
    const agree = document.getElementById('loginAgree');
    if (agree && !agree.classList.contains('on')) { App.toast('请先阅读并同意《用户协议》《隐私政策》'); return; }
    if (!window.CPS_API) { App.toast('登录服务不可用，请稍后重试'); return; }
    if (App._loggingIn) return;
    App._loggingIn = true;
    try {
      const res = await CPS_API.login();
      if (!res || !res.user) throw new Error('登录响应异常');
      App.state.phone = res.user.phone || App.state.phone;
      if (res.user.phone) App.state.phoneAuth = true;
      App.state.apiUserId = res.user.id;
      App.state.loggedIn = true;
      App.state.authDone = true;
      App.api.online = true;
      App.api.user = res.user;
      App.api.lastError = '';
      App.save();
      await App.loadRemoteData({ silent: true });
      let next = '';
      try { next = sessionStorage.getItem('cps_next_hash_v1') || ''; sessionStorage.removeItem('cps_next_hash_v1'); } catch (e) {}
      if (next && next.startsWith('#/') && !next.startsWith('#/login')) {
        App.navStack = [];
        location.hash = next;
        if (location.hash !== next) App.render();
      } else {
        App.go('home');
      }
      App.toast('登录成功');
    } catch (e) {
      App.api.online = false;
      App.api.lastError = (e && e.message) || '服务端连接失败';
      if (e && e.usedWxCode && A.isMiniProgramEnv && A.isMiniProgramEnv()) {
        // 小程序登录 code 5 分钟有效且一次性：失败后跳中转页重新 wx.login 获取新 code
        App.toast('微信登录凭证已过期，正在重新获取…');
        try {
          const ok = await A.loadWxSdk();
          if (ok && window.wx && wx.miniProgram && wx.miniProgram.navigateTo) {
            wx.miniProgram.navigateTo({ url: '/pages/relogin/relogin' });
          }
        } catch (e2) {}
      } else {
        App.toast('登录失败：' + App.api.lastError);
      }
    } finally {
      App._loggingIn = false;
    }
  };
  App.logout = async function () {
    const prev = App.state || {};
    if (window.CPS_API) { try { await CPS_API.logout(); } catch (e) {} }
    // 清除当前账号本地缓存，避免同设备多账号信息串用
    if (prev.apiUserId) { try { localStorage.removeItem(accountKey(prev.apiUserId)); } catch (e) {} }
    try { localStorage.removeItem(META_KEY); } catch (e) {}
    const shell = defaultState();
    ['province', 'city', 'cityName', 'district', 'fullAddress', 'locAuth', 'settings'].forEach(k => { if (prev[k] !== undefined) shell[k] = prev[k]; });
    App._storeKey = GUEST_KEY;
    App.state = shell;
    try { localStorage.setItem(GUEST_KEY, JSON.stringify(shell)); } catch (e) {}
    App.closeSheet();
    App.go('login');
  };

  /* ---------- promoter open ---------- */
  App.openPromoter = async function () {
    const s = App.state;
    if (s.opened) {
      if (s.pendingJoin) { s.pendingJoin = false; App.save(); App.go('join-confirm'); return; }
      App.toast('你已经是推客了'); return;
    }
    if (!s.realName) {
      s.pendingOpen = true;
      App.save();
      App.toast('开通推客需先完成实名认证');
      App.go('realname');
      return;
    }
    if (!window.CPS_API || !CPS_API.user) { App.toast('请先登录后再开通推客'); return; }
    try {
      const res = await CPS_API.openPromoter();
      s.opened = true;
      s.level = res.level || 1;
      s.pendingOpen = false;
      App.save();
      await App.syncRemoteAccount();
      if (s.pendingJoin) {
        s.pendingJoin = false;
        App.save();
        App.toast('开通成功，请确认是否加入团队');
        App.go('join-confirm');
        return;
      }
      App.toast('开通成功，已解锁本单预计返现与推广工具');
      App.go('promoter');
    } catch (e) {
      App.toast('开通失败：' + ((e && e.message) || '请稍后重试'));
    }
  };
  /* ---------- 真实账户数据同步 ---------- */
  App.STATUS_STYLE = { '进行中': 'orange', '待使用': 'purple', '待结算': 'blue', '已返利': 'green', '已完成': 'green', '已退款': 'red', '同步中': 'blue' };
  App.sceneVisual = function (scene) {
    const sc = DATA.scene(scene) || {};
    return { emoji: sc.emoji || '🧾', bg: sc.bg || 'linear-gradient(140deg,#F3F5F9,#E8ECF3)' };
  };
  App.mapOrderStatus = function (raw) {
    switch (raw.status) {
      case 'paid': return (raw.requiresVerify || raw.couponCode) ? '待使用' : '进行中';
      case 'pending_review': return '待结算';
      case 'credited': return '已返利';
      case 'completed': return '已完成';
      case 'reversed': case 'refunded': return '已退款';
      case 'suspended': return '同步中';
      default: return raw.statusLabel || raw.status || '进行中';
    }
  };
  App.mapServerOrder = function (raw, roleHint) {
    const kind = raw.kind || roleHint || 'self';
    const type = kind === 'share' ? 'share' : kind === 'team' ? 'team' : 'self';
    const vis = App.sceneVisual(raw.scene);
    return {
      id: raw.id, orderNo: raw.orderNo || raw.id, productId: raw.productId, title: raw.title || raw.productTitle || '订单商品',
      emoji: vis.emoji, bg: vis.bg, platform: raw.platform || '合作平台',
      price: Number(raw.payAmount != null ? raw.payAmount : raw.price) || 0,
      saved: 0, type, kind: type === 'share' ? 'share' : type === 'team' ? 'team' : (raw.rewardLabel ? 'self' : kind),
      status: App.mapOrderStatus(raw), statusCode: raw.status,
      groupbuy: !!(raw.requiresVerify || raw.couponCode), voucherCode: raw.couponCode || '',
      beans: Number(raw.rewardBeans != null ? raw.rewardBeans : 0) || 0,
      rebate: Number(raw.rewardYuan != null ? raw.rewardYuan : 0) || 0,
      createdAt: raw.createdAt || Date.now(),
      timeline: (raw.timeline || []).map(t => ({ label: t.label || t.status || '订单更新', time: t.at || raw.createdAt || Date.now(), note: t.note || '' })),
      server: true
    };
  };
  App.mapPromoterOrder = function (raw) {
    const vis = App.sceneVisual(raw.scene);
    return {
      id: raw.id, orderNo: raw.orderNo || raw.id, productId: raw.productId, title: raw.title || '分享订单',
      emoji: vis.emoji, bg: vis.bg, platform: raw.platform || '合作平台',
      price: Number(raw.payAmount) || 0, saved: 0, type: 'share', kind: 'share',
      status: App.mapOrderStatus(raw), statusCode: raw.status, groupbuy: false, voucherCode: '',
      beans: Number(raw.shareBeans) || 0, rebate: Number(raw.shareYuan) || 0,
      createdAt: raw.createdAt || Date.now(),
      timeline: [{ label: '好友通过你的链接下单', time: raw.createdAt || Date.now() }],
      server: true
    };
  };
  App.refreshAccount = async function () {
    App._pageSyncKey = '';
    await App.syncRemoteAccount();
    App.render();
  };
  App.syncRemoteAccount = async function () {
    if (!window.CPS_API || !CPS_API.user) return false;
    const s = App.state;
    const guard = p => p.catch(() => null);
    const [ov, orders, promoOrders, beanAcc, flows, cash, wds, promoOv, inv, team, leader, tickets] = await Promise.all([
      guard(CPS_API.overview()), guard(CPS_API.orders()), guard(CPS_API.promoterOrders()),
      guard(CPS_API.beanAccount()), guard(CPS_API.beanFlows()), guard(CPS_API.cashAccount()),
      guard(CPS_API.withdraws()), guard(CPS_API.promoterOverview()), guard(CPS_API.invites()),
      guard(CPS_API.currentTeam()), guard(CPS_API.leaderCenter()), guard(CPS_API.tickets())
    ]);
    const u = (ov && ov.user) || (promoOv && promoOv.user) || CPS_API.user;
    if (u) {
      CPS_API.user = Object.assign({}, CPS_API.user || {}, u);
      s.realName = !!u.realNameVerified;
      s.realName_ = u.realNameMask || s.realName_ || '';
      s.opened = !!u.opened;
      if (u.level) s.level = u.level;
      s.isLeader = !!u.isLeader;
      s.inviteCode = u.inviteCode || s.inviteCode || '';
      if (u.phone) s.phone = u.phone;
    }
    if (promoOv) {
      s.opened = !!promoOv.opened;
      s.level = promoOv.level || s.level;
      s.isLeader = !!promoOv.isLeader;
      if (promoOv.isLeader && leader && leader.leader) {
        s.leaderData = {
          teamName: leader.leader.teamName, teamCount: (leader.teamMembers || []).length,
          monthOrders: (leader.monthlyProgress && leader.monthlyProgress.teamOrders) || 0,
          monthIncome: Number(leader.monthlyProgress && leader.monthlyProgress.teamIncomeYuan) || 0,
          inviteCode: leader.leader.inviteCode || '',
          qualified: !!(leader.monthlyProgress && leader.monthlyProgress.qualified),
          status: leader.leader.status,
          members: (leader.teamMembers || []).map(m => ({ userId: m.userId, name: m.nickname || m.name || '团员', level: m.level, orders: m.orders || 0, commission: Number(m.commissionYuan) || 0 })),
          awardFlows: leader.awardFlows || [],
          awardTotalBeans: (leader.awardSummary && leader.awardSummary.totalBeans) || 0,
          awardSettledBeans: (leader.awardSummary && leader.awardSummary.settledBeans) || 0,
          monthlyProgress: leader.monthlyProgress || null,
          rules: leader.rules || null
        };
      } else if (promoOv.isLeader) {
        s.leaderData = s.leaderData || { teamName: '我的团队', teamCount: 0, monthOrders: 0, monthIncome: 0, members: [], awardFlows: [] };
      } else {
        s.leaderData = null;
      }
      s.stats.validOrders = promoOv.validOrders || 0;
      s.stats.beansEarned = (promoOv.beanAccount && promoOv.beanAccount.totalEarnedBeans) || 0;
      s.inviteCode = promoOv.inviteCode || s.inviteCode;
      s.directInvites = promoOv.directInvitees || 0;
      s.validInvitees = promoOv.validInvitees || 0;
      if (promoOv.beanAccount) s.beans = promoOv.beanAccount.availableBeans || 0;
      s.pendingBeans = promoOv.beanAccount ? (promoOv.beanAccount.pendingBeans || 0) : 0;
      s.shareOrdersCount = promoOv.shareOrdersCount || 0;
      s.shareIncomeBeans = promoOv.shareIncomeBeans || 0;
    }
    if (inv) {
      s.inviteCode = inv.inviteCode || s.inviteCode;
      s.inviteLink = inv.inviteLink || '';
      s.invitePath = inv.invitePath || '';
      s.invitedList = (inv.items || []).map(i => ({ id: i.inviteeId, name: i.nickname, time: i.lockedUntil || Date.now(), valid: !!i.valid }));
      s.directInvites = inv.directInvitees != null ? inv.directInvitees : s.invitedList.length;
      s.validInvitees = inv.validInvitees || 0;
    }
    if (team) {
      s.team = team.inTeam || team.teamId ? {
        teamId: team.teamId, teamName: team.teamName || '我的团队', role: team.role || 'member',
        leaderNickname: team.leaderNickname || '', joinedAt: team.joinedAt || null, lockUntil: team.lockUntil || null,
        inviteCode: team.inviteCode || null
      } : null;
    }
    if (beanAcc) {
      s.beans = beanAcc.availableBeans || 0;
      s.pendingBeans = beanAcc.pendingBeans || 0;
      s.stats.beansEarned = beanAcc.totalEarnedBeans || s.stats.beansEarned;
    }
    if (flows && Array.isArray(flows.items)) {
      s.beanTx = flows.items.map(f => ({
        id: f.id, type: (f.deltaBeans || 0) >= 0 ? 'in' : 'out',
        title: f.note || ({ exchange:'金豆换钱', refund_clawback:'退款冲正' }[f.type] || '金豆变动'),
        sub: f.refId || '', beans: f.deltaBeans || 0, time: f.createdAt || Date.now()
      }));
    }
    if (cash) {
      s.cash = Number(cash.availableYuan) || 0;
      s.frozen = Number(cash.frozenYuan) || 0;
      s.cashAccount = cash;
    }
    if (wds) {
      s.withdraws = (Array.isArray(wds) ? wds : []).map(w => ({
        id: w.id, amount: Number(w.amountYuan) || 0, tax: Number(w.taxYuan) || 0, net: Number(w.netYuan) || 0,
        status: w.statusLabel || w.status, statusCode: w.status, time: w.createdAt || Date.now(), server: true
      }));
    }
    if (Array.isArray(tickets)) {
      const statusMap = { open: '待处理', processing: '处理中', resolved: '已解决', closed: '已关闭' };
      s.tickets = tickets.map(t => ({
        id: t.id, type: t.title || t.type || '工单', title: t.title || '工单', desc: t.content || '',
        status: statusMap[t.status] || t.status || '待处理', statusCode: t.status, replies: t.replies || [],
        time: t.createdAt || Date.now()
      }));
    }
    if (Array.isArray(orders)) {
      const shareOrders = Array.isArray(promoOrders) ? promoOrders.map(App.mapPromoterOrder) : [];
      const selfOrders = orders.map(o => App.mapServerOrder(o, 'self'));
      // 订单只来自服务端同步，清除历史本地模拟订单
      s.orders = [...shareOrders, ...selfOrders];
    }
    App._lastAccountSyncAt = Date.now();
    App.save();
    return true;
  };
  App.ensurePageSync = function (name, param) {
    const s = App.state;
    if (!s.loggedIn || !s.authDone || !window.CPS_API || !CPS_API.user) return;
    const pages = ['orders', 'vouchers', 'order', 'promo-orders', 'wallet', 'exchange', 'withdraw', 'promoter', 'tool', 'invite', 'realname', 'join-confirm', 'service'];
    if (!pages.includes(name)) return;
    const key = name + ':' + param;
    if (App._pageSyncKey === key || App._pageSyncing) return;
    App._pageSyncKey = key;
    App._pageSyncing = true;
    App.syncRemoteAccount().then(() => {
      App._pageSyncing = false;
      if (App.current && (App.current.name + ':' + App.current.param) === key) App.render();
    }).catch(() => { App._pageSyncing = false; });
  };
  App.startJoinOpen = function () {
    App.state.pendingJoin = true;
    App.save();
    App.openPromoter();
  };

  /* ---------- render ---------- */
  App.registerPage = function (name, fn) { App.pages[name] = fn; };
  App.hashQuery = function () {
    const out = {};
    const raw = (location.hash || '').split('?')[1] || '';
    if (!raw) return out;
    try { new URLSearchParams(raw).forEach((v, k) => { out[k] = v; }); } catch (e) {}
    return out;
  };
  App.parseRoute = function () {
    let raw = (location.hash || '#/home').replace(/^#\/?/, '') || 'home';
    const qi = raw.indexOf('?');
    if (qi >= 0) raw = raw.slice(0, qi);
    return raw.split('/').filter(Boolean).map(p => { try { return decodeURIComponent(p); } catch (e) { return p; } });
  };
  App.render = function () {
    const s = App.state;
    const parts = App.parseRoute();
    let name = parts[0], param = parts[1] || '';
    if (!s.loggedIn && name !== 'login') {
      try {
        const cur = location.hash || '';
        if (cur && !cur.startsWith('#/login')) sessionStorage.setItem('cps_next_hash_v1', cur);
      } catch (e) {}
      location.replace('#/login');
      name = 'login'; parts[0] = 'login'; param = '';
    }
    const removedPages = { favs: 'mine', history: 'mine', map: 'mine', vouchers: 'orders' };
    if (removedPages[name]) { location.replace('#/' + removedPages[name]); return; }
    if (s.loggedIn && name === 'login') {
      // 已登录不再停留在登录页；授权页改为「我的 → 位置与授权」里的可选入口，不再强制拦截主流程
      location.replace('#/home');
      name = 'home'; parts[0] = 'home'; param = '';
    }
    const fn = App.pages[name] || App.pages.home;
    const page = fn(param, parts) || {};
    const topbar = document.getElementById('topbar');
    const view = document.getElementById('view');
    const tabbar = document.getElementById('tabbar');
    const appEl = document.getElementById('app');
    const isTab = page.tab !== false && page.tab;
    appEl.className = 'app' + (page.tab === false ? ' no-tab' : '');
    topbar.innerHTML = `
      <div class="wx-status">
        <span>9:41</span>
        <div class="ws-r">
          <span class="ws-sig"><i style="height:4px"></i><i style="height:6px"></i><i style="height:7px"></i><i style="height:9px"></i></span>
          <span>5G</span><span class="ws-batt"></span>
        </div>
      </div>
      <div class="wx-nav">
        <div class="nav-left">${page.back ? `<button class="nav-back" onclick="App.back()">${App.icon('back')}<span>返回</span></button>` : ''}</div>
        <div class="nav-title">${page.title || '算利聚合'}</div>
        <div class="nav-right">
          <div class="capsule">
            <button onclick="App.openCapsule()"><svg viewBox="0 0 24 24"><circle cx="7" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="17" cy="12" r="1.5" fill="currentColor" stroke="none"/></svg></button>
            <span class="cap-sep"></span>
            <button onclick="App.openCapsule()"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2.4" fill="currentColor" stroke="none"/></svg></button>
          </div>
        </div>
      </div>`;
    view.innerHTML = page.html || '';
    view.scrollTop = 0;
    tabbar.className = 'tabbar' + (page.tab === false ? ' hide' : '');
    const tab = page.tab || '';
    const selfPending = s.orders.some(o => o.type === 'self' && o.status === '待结算');
    tabbar.innerHTML = [
      ['home', '首页', 'home'],
      ['promoter', '推客中心', 'users'],
      ['orders', '订单', 'list'],
      ['mine', '我的', 'user']
    ].map(t => `<div class="tb ${tab === t[0] ? 'on' : ''}" onclick="App.tabGo('${t[0]}')">${App.tabIcon(t[2])}<span>${t[1]}</span>${t[0] === 'orders' && selfPending ? '<i class="dot"></i>' : ''}</div>`).join('');
    App.current = { name, param };
    if (page.after) page.after();
    App.ensurePageSync(name, param);
  };
})();
