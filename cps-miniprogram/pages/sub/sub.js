const API = require('../../utils/api');
const location = require('../../utils/location');
const share = require('../../utils/share');
const pageCache = require('../../utils/pageCache');
const config = require('../../config');
function subKey(type) { return 'sub:' + String(type || '') + ':' + String((API.user && API.user.id) || 'guest'); }
const catalog = require('../../utils/catalog');
const reco = require('../../utils/reco');
const userProfile = require('../../utils/userProfile');
const nav = require('../../utils/nav');
const directJump = require('../../utils/directJump');
const legalDocs = require('../../utils/legalDocs');

const TITLES = {
  claims: '我的领券',
  'promo-orders': '推广订单',
  wallet: '我的金豆',
  exchange: '金豆换钱',
  withdraw: '提现',
  realname: '实名认证',
  levels: '推客等级',
  tool: '商品转链工具',
  invite: '邀请好友',
  rules: '返利说明',
  'leader-apply': '团长招募',
  'leader-center': '团长中心',
  'team-center': '我的团队',
  settings: '设置',
  service: '客服与申诉'
};
const LEVEL_NAMES = { 1: 'Lv1 初级推客', 2: 'Lv2 中级推客', 3: 'Lv3 高级推客' };
const CITIES = ['南京市', '北京市', '上海市', '广州市', '成都市', '杭州市', '深圳市'];
const ORDER_STATUS_STYLE = {
  pending_review: '', paid: 'blue', verifying: 'blue', completed: 'blue',
  credited: 'green', refunded: '', reversed: 'red'
};
const BEAN_FLOW_LABELS = {
  order_income: '订单返现金豆入账', refund_clawback: '退款冲正扣回', exchange: '金豆换钱', adjust: '平台调整',
  buyer_self: '自购返利', share: '分享返佣', reversal: '退款冲正', leader_award: '团长管理津贴', team_bonus: '团队奖励',
  regional_award: '区域代理津贴', employee_contribution: '员工贡献佣金'
};
// 员工账号隐藏的收益/推广类子页面
const EMPLOYEE_BLOCKED_TYPES = ['wallet', 'exchange', 'withdraw', 'promo-orders', 'levels', 'tool', 'invite', 'leader-apply', 'leader-center', 'team-center', 'rules'];
const BEAN_FLOW_FILTERS = [
  { key: '', label: '全部' }, { key: 'buyer_self', label: '自购返利' }, { key: 'share', label: '分享返佣' },
  { key: 'leader_award', label: '团长管理津贴' }, { key: 'regional_award', label: '区域代理津贴' },
  { key: 'employee_contribution', label: '员工贡献' }, { key: 'exchange', label: '金豆换钱' },
  { key: 'refund', label: '退款冲正' }, { key: 'adjust', label: '调整' }
];
// 团长中心佣金记录分类（按收益来源拆分，推客 / 团员 / 团长奖励一眼看清）
const LEADER_FLOW_CATS = [
  { key: '', label: '全部' },
  { key: 'leader_award', label: '团长管理津贴' },
  { key: 'share', label: '分享返佣' },
  { key: 'buyer_self', label: '自购返利' },
  { key: 'regional_award', label: '区域代理津贴' },
  { key: 'employee_contribution', label: '员工贡献' },
  { key: 'exchange', label: '金豆换钱' },
  { key: 'refund', label: '退款冲正' },
  { key: 'other', label: '其他' }
];
function leaderFlowCatOf(type) {
  const t = String(type || '');
  if (['leader_award', 'share', 'buyer_self', 'regional_award', 'employee_contribution', 'exchange'].indexOf(t) >= 0) return t;
  if (t === 'refund_clawback' || t === 'reversal' || t === 'refund') return 'refund';
  return 'other';
}
const WITHDRAW_STATUS = {
  pending: '待审核', approved: '待打款', paying: '打款中', paid: '已到账',
  rejected: '已驳回', failed: '打款失败', cancelled: '已撤销', canceled: '已撤销'
};
const FRIENDLY_ERR = {
  BAD_REQUEST: '提交内容不符合规则，请核对后重试', CONFLICT: '操作处理中，请稍后重试',
  FORBIDDEN: '账号当前受限，暂不可操作', NOT_FOUND: '信息不存在或已失效',
  UNAUTHORIZED: '登录已失效，请重新登录', NETWORK: '网络异常，请检查网络后重试'
};
const TICKET_TYPES = [
  { value: 'order', label: '订单与返利' },
  { value: 'beans', label: '金豆与提现' },
  { value: 'promoter', label: '推客与等级' },
  { value: 'team', label: '团长与团队' },
  { value: 'account', label: '账号与实名' }
];
const DOCS = legalDocs.DOCS;
const FAQS = [
  ['返现（金豆）什么时候到账？', '本平台是第三方优惠返利工具，不参与交易。对应平台订单同步为完成后，且平台实际收到对应联盟结算款，系统才会自动发放金豆；无需在本平台确认收货或核销。'],
  ['怎么把金豆变成现金？', '100 金豆 = ¥1.00，在「金豆账户 → 金豆换钱」兑换到现金余额，再在「提现」申请打款。'],
  ['退款了会怎样？', '退款、售后请前往对应平台操作；对应平台状态同步后，对应返利按实际所得自动冲正，余额不足时形成负金豆，后续入账自动抵扣。'],
  ['未开通推客能看到返利吗？', '可以。所有登录用户自购均可按平台返利规则获得返利金豆，无需先开通推客；开通推客后额外解锁分享返佣，按分享人等级结算，等级越高分享返佣越高；仅「有返利的场景」且商品页 / 活动页展示预计返利或返利说明的订单有返利，具体金额以商品页展示与订单结算为准。'],
  ['团长怎么入驻？', '团长招募需联系平台客服付费开通：提供账号昵称或手机号，平台核实收款后在管理端为账号开通团长权限并设置有效期；开通后可在推客中心「我的团队」查看团队与团员情况。'],
  ['平台提供哪些售后？', '本平台仅处理返利、金豆、提现与账号相关问题；商品退换货、发票及对应平台售后请前往对应平台办理。']
];

function pad(n) { return n < 10 ? '0' + n : String(n); }
function fmtTime(ms) {
  if (!ms) return '';
  const d = new Date(Number(ms));
  if (isNaN(d.getTime())) return '';
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function reqId(prefix) {
  return prefix + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
}
function maskPhone(p) {
  const s = String(p || '');
  return /^\d{11}$/.test(s) ? s.slice(0, 3) + '****' + s.slice(7) : s;
}
function calcWithholding(amount) {
  const amt = Math.max(0, Math.round((Number(amount) || 0) * 100) / 100);
  const cumFee = Math.round(amt * 0.2 * 100) / 100;
  const taxable = Math.max(0, Math.round((amt - cumFee - 5000) * 100) / 100);
  const brackets = [[36000, 0.03, 0], [144000, 0.1, 2520], [300000, 0.2, 16920], [420000, 0.25, 31920], [660000, 0.3, 52920], [960000, 0.35, 85920], [Infinity, 0.45, 181920]];
  const hit = brackets.find(b => taxable <= b[0]) || brackets[brackets.length - 1];
  const tax = Math.min(amt, Math.max(0, Math.round((taxable * hit[1] - hit[2]) * 100) / 100));
  return { amount: amt, tax, net: Math.round((amt - tax) * 100) / 100 };
}
// 错误提示中性化：优先使用服务端中文提示，避免暴露英文错误码
function friendlyErr(e, fallback) {
  const m = String((e && e.message) || '');
  if (m && /[\u4e00-\u9fa5]/.test(m) && m.length <= 60) return m;
  return FRIENDLY_ERR[e && e.code] || fallback || '操作失败，请稍后重试';
}
// 金豆流水备注脱敏：不透出内部流水号 / 内部结算口径
function beanFlowNote(type, note) {
  const t = String(note || '').trim();
  if (type === 'adjust') return t.slice(0, 60);
  if (type === 'refund_clawback') {
    const m = /现金扣回\s*¥([\d.]+)/.exec(t);
    return m ? ('不足部分已从现金余额扣回 ¥' + m[1]) : '';
  }
  return '';
}

Page({
  data: {
    type: '',
    title: '',
    loading: true,
    loggedIn: false,
    employeeBlocked: false,
    opened: false,
    isLeader: false,
    level: 1,
    levelName: 'Lv1 初级推客',
    levelShort: 'Lv1',
    displayName: '微信用户',
    phoneText: '',
    phoneBinding: false,
    realNameVerified: false,
    realNameMask: '',
    city: '定位中…',
    beans: 0,
    beansYuan: '0.00',
    beanPending: 0,
    beanTotal: 0,
    beanExchanged: 0,
    oweBeans: 0,
    beanFlows: [],
    beanFlowFilters: BEAN_FLOW_FILTERS,
    beanFlowFilter: '',
    beanFlowRange: '',
    cashYuan: '0.00',
    frozenYuan: '0.00',
    orders: [],
    claims: [],
    claimStats: { total: 0, claimed: 0, ordered: 0, completed: 0, refunded: 0, savedYuan: '0.00', rebateYuan: '0.00' },
    claimFilter: '',
    orderPendingBeans: 0,
    orderSettledBeans: 0,
    orderSheet: null,
    levels: [],
    levelsNote: '',
    levelsUpgradeNote: '',
    toolProducts: [],
    inviteCode: '',
    directInvites: 0,
    validInvitees: 0,
    inviteItems: [],
    exchangeInput: '',
    exchangeOut: '0.00',
    withdrawInput: '',
    withdrawTax: '0.00',
    withdrawNet: '0.00',
    withdrawAgree: false,
    wdRules: { min: 100, max: 20000, daily: 3, feeRate: 0, payoutText: '微信零钱' },
    withdrawDayCount: 0,
    withdraws: [],
    // 提现前需绑定微信账户（用于打款到微信零钱）
    receiverBound: false,
    receiverRequired: false,
    receiverReady: false,
    receiverLastError: '',
    receiverBinding: false,
    realNameInput: '',
    idInput: '',
    leaderApply: null,
    leaderData: null,
    teamData: null,
    leaderFlowCats: LEADER_FLOW_CATS,
    leaderFlowCat: '',
    leaderFlows: [],
    faqs: FAQS,
    ticketTypes: TICKET_TYPES.map(t => t.label),
    ticketTypeIndex: 0,
    ticketDesc: '',
    tickets: [],
    docSheet: null,
    contactSheet: false,
    teamInvite: null,
    teamManage: null,
    acting: false,
    appVersion: config.APP_VERSION,
    genderLabel: '不设置',
    ageLabel: '不设置'
  },
  onLoad(query) {
    share.init(this, query);
    const type = String((query && query.type) || 'settings');
    this._pendingOpen = !!(query && query.pendingOpen === '1');
    const appVersion = config.APP_VERSION;
    const blocked = API.isEmployee() && EMPLOYEE_BLOCKED_TYPES.indexOf(type) >= 0;
    const pl = userProfile.labels();
    const docName = String((query && query.doc) || '').trim();
    const docSheet = docName && DOCS[docName] ? { name: docName, paragraphs: DOCS[docName] } : null;
    this.setData({ type, title: TITLES[type] || '算利聚合', appVersion, employeeBlocked: blocked, genderLabel: pl.gender, ageLabel: pl.ageGroup, docSheet });
    // 先用上次进入该子页的快照秒开：延后恢复，避免 onLoad 同步读存储 + setData 阻塞转场
    this._snapTimer = setTimeout(() => {
      this._snapTimer = null;
      try {
        const cached = pageCache.get(subKey(type));
        if (cached) {
          this._hasView = true;
          this.setData(Object.assign({}, cached, { type, title: TITLES[type] || '算利聚合', appVersion, loading: false, acting: false, docSheet }));
        }
      } catch (e) { /* 快照异常不影响正常加载 */ }
    }, 30);
    if (wx.setNavigationBarTitle) wx.setNavigationBarTitle({ title: TITLES[type] || '算利聚合' });
  },
  onShow() {
    if (this._loaded) return;
    this._loaded = true;
    this.load();
  },
  async load() {
    if (!API.token) { this.setData({ loading: false, loggedIn: false, employeeBlocked: false }); return; }
    if (!this._hasView) this.setData({ loading: true });
    try {
      await API.ensureLogin();
      if (API.isEmployee() && EMPLOYEE_BLOCKED_TYPES.indexOf(this.data.type) >= 0) {
        this.setData({ loading: false, loggedIn: true, employeeBlocked: true, opened: false });
        return;
      }
      const [ov, pov] = await Promise.all([
        API.overview().catch(() => ({})),
        API.promoterOverview().catch(() => ({}))
      ]);
      const user = (ov && ov.user) || API.user || {};
      // 身份画像由后端用户资料下发时同步到本机推荐画像（app 同步入口，不再要求用户手动填写）。
      const app = getApp();
      const profile = (app && app.syncUserProfile) ? app.syncUserProfile(user) : userProfile.syncFromUser(user);
      const profileLabels = userProfile.labels(profile);
      this.setData({ genderLabel: profileLabels.gender, ageLabel: profileLabels.ageGroup });
      const stats = (ov && ov.stats) || {};
      const beanAcc = (ov && ov.beans) || {};
      const cashAcc = (ov && ov.cash) || {};
      const beans = Number(beanAcc.availableBeans || 0);
      const loc = location.current() || location.cached() || {};
      let city = loc.city || user.city || '';
      try { const saved = wx.getStorageSync('cps_mp_city_v1'); if (saved && !city) city = String(saved); } catch (e) { /* 忽略 */ }
      if (!city) city = '定位中…';
      this.setData({
        loggedIn: true,
        opened: !!pov.opened,
        isLeader: !!pov.isLeader,
        level: Number(pov.level || 1),
        levelName: LEVEL_NAMES[Number(pov.level || 1)] || LEVEL_NAMES[1],
        levelShort: (LEVEL_NAMES[Number(pov.level || 1)] || LEVEL_NAMES[1]).split(' ')[0],
        displayName: user.phone || user.nickname || '微信用户',
        phoneText: user.phone || '',
        realNameVerified: !!user.realNameVerified,
        realNameMask: user.realNameMask || '',
        city,
        beans,
        beansYuan: (beans / 100).toFixed(2),
        beanPending: Number(beanAcc.pendingBeans || 0),
        beanTotal: Number(beanAcc.totalEarnedBeans || 0),
        beanExchanged: Number(beanAcc.totalExchangedBeans || 0),
        oweBeans: beans < 0 ? -beans : Math.max(0, Number(beanAcc.negativeBeans || 0)),
        cashYuan: String(cashAcc.availableYuan != null ? cashAcc.availableYuan : '0.00'),
        frozenYuan: String(cashAcc.frozenYuan != null ? cashAcc.frozenYuan : '0.00'),
        directInvites: Number(pov.directInvitees || 0)
      });
      await this.loadType(ov, pov);
      this._hasView = true;
      pageCache.set(subKey(this.data.type), Object.assign({}, this.data, { loading: false, acting: false, docSheet: null, contactSheet: false }));
    } catch (e) {
      if (!this._hasView) wx.showToast({ title: friendlyErr(e, '加载失败，请检查网络后重试'), icon: 'none' });
    } finally {
      this.setData({ loading: false });
    }
  },
  async loadType(ov, pov) {
    const type = this.data.type;
    const stats = (ov && ov.stats) || {};
    if (type === 'claims') {
      const q = { limit: 100 };
      if (this.data.claimFilter) q.status = this.data.claimFilter;
      const r = await API.claims(q).catch(() => ({}));
      const rawItems = (r && r.items) || [];
      this._claimsRaw = rawItems;
      // 预取领券记录中活动入口，点击「去使用」可直接跳目标小程序
      directJump.prefetchActivities(rawItems.filter(c => c && (c.kind === 'activity' || c.activityId)).map(c => c.activityId || c.productId).slice(0, 8));
      const modeLabel = (c) => {
        if (c.linkMode === 'mini_program') return '小程序';
        if (c.linkMode === 'coupon_link') return '平台领券';
        if (c.linkMode === 'copy_code') return c.attributionMode === 'tpwd' ? '淘口令' : '专属码';
        if (c.linkMode === 'h5') return '活动链接';
        return '站内跳转';
      };
      const numText = (cents) => {
        const v = Number(cents) / 100;
        if (!Number.isFinite(v) || v <= 0) return '';
        return v % 1 === 0 ? v.toFixed(0) : v.toFixed(1);
      };
      const list = rawItems.map(c => {
        const dm = numText(c.discountCents);
        const qm = numText(c.quotaCents);
        const couponText = dm ? ('¥' + dm + (qm ? '满¥' + qm + '可用' : '无门槛')) : '';
        const timeText = fmtTime(c.claimedAt);
        return {
          id: c.id,
          title: c.title || '优惠券',
          platform: c.platform || '精选优惠',
          modeLabel: modeLabel(c),
          subText: [couponText, couponText ? '' : modeLabel(c), timeText].filter(Boolean).join(' · '),
          actionLabel: catalog.humanizeText(c.actionLabel || ''),
          statusLabel: c.statusLabel || '已领券',
          statusCls: c.status === 'completed' ? 'green' : (c.status === 'ordered' ? 'blue' : (c.status === 'refunded' ? '' : 'orange')),
          orderNo: c.orderNo || '',
          rebateYuan: String(c.rebateYuan != null ? c.rebateYuan : '0.00'),
          savedYuan: String(c.savedYuan != null ? c.savedYuan : '0.00'),
          timeText
        };
      });
      const all = (r && r.stats) || { total: 0, claimed: 0, ordered: 0, completed: 0, refunded: 0, savedYuan: '0.00', rebateYuan: '0.00' };
      this.setData({ claims: list, claimStats: all });
    } else if (type === 'promo-orders') {
      if (!pov.opened) { this.setData({ orders: [], orderPendingBeans: 0, orderSettledBeans: 0 }); return; }
      const raw = await API.promoterOrders().catch(() => []);
      const list = (Array.isArray(raw) ? raw : (raw && raw.items) || []).map(o => ({
        id: o.id, title: o.title || '分享订单', platform: o.platform || '',
        orderNo: o.orderNo || '', buyerText: o.buyerNicknameMask || '好友',
        payAmount: String(o.payAmount != null ? o.payAmount : '0.00'),
        status: o.statusLabel || '进行中', statusKey: o.status || '',
        statusCls: ORDER_STATUS_STYLE[o.status] || '',
        shareBeans: Number(o.shareBeans || 0), shareYuan: String(o.shareYuan != null ? o.shareYuan : '0.00'),
        timeText: fmtTime(o.createdAt)
      }));
      const pending = list.filter(o => ['pending_review', 'paid', 'verifying', 'completed'].indexOf(o.statusKey) >= 0).reduce((a, o) => a + o.shareBeans, 0);
      const settled = list.filter(o => o.statusKey === 'credited').reduce((a, o) => a + o.shareBeans, 0);
      this.setData({ orders: list, orderPendingBeans: pending, orderSettledBeans: settled });
    } else if (type === 'wallet') {
      // 金豆 / 佣金记录：按收益来源分类 + 时间范围筛选（分类在端内过滤，兼容各类收益类型）
      const q = ['page=1', 'pageSize=100'];
      if (this.data.beanFlowRange) q.push('range=' + encodeURIComponent(this.data.beanFlowRange));
      const r = await API.request('GET', '/api/beans/flows?' + q.join('&')).catch(() => null);
      const rawFlows = Array.isArray(r) ? r : ((r && Array.isArray(r.items)) ? r.items : []);
      const flt = String(this.data.beanFlowFilter || '');
      const flows = !flt ? rawFlows : rawFlows.filter(f => {
        const t = String(f.type || '');
        if (flt === 'refund') return ['refund_clawback', 'reversal', 'refund'].indexOf(t) >= 0;
        return t === flt;
      });
      this.setData({
        beanFlows: flows.map(f => {
          const t = String(f.type || '');
          return {
            id: f.id,
            title: BEAN_FLOW_LABELS[t] || '金豆变动',
            noteText: beanFlowNote(t, f.note),
            delta: Number(f.deltaBeans || 0),
            balanceText: f.balanceAfter != null ? String(f.balanceAfter) : '',
            refText: f.refId ? ('关联单号 ' + f.refId) : '',
            statusText: '已入账',
            timeText: fmtTime(f.createdAt)
          };
        })
      });
    } else if (type === 'withdraw') {
      const [ws, rules, receiver] = await Promise.all([
        API.withdraws().catch(() => []),
        API.request('GET', '/api/withdraw/rules').catch(() => null),
        API.withdrawReceiver().catch(() => null)
      ]);
      const rc = receiver || {};
      const wdRules = rules ? {
        min: Number(rules.minAmountYuan || 10) || 10,
        max: Number(rules.maxAmountYuan || 20000) || 20000,
        daily: Number(rules.dailyMaxCount || 3) || 3,
        feeRate: Number(rules.feeRateBps || 0) || 0,
        payoutText: rules.payoutMethod === 'bank' ? '银行卡' : '微信零钱'
      } : this.data.wdRules;
      const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
      const todayStart = dayStart.getTime();
      this.setData({
        wdRules,
        receiverBound: !!rc.bound,
        receiverRequired: rc.required != null ? !!rc.required : !!rc.profitSharingReady,
        receiverReady: !!rc.profitSharingReady,
        receiverLastError: rc.lastError || '',
        // 今日次数仅统计有效申请（驳回 / 失败 / 撤销不计入）
        withdrawDayCount: (ws || []).filter(w => Number(w.createdAt || 0) >= todayStart && ['rejected', 'failed', 'cancelled', 'canceled'].indexOf(String(w.status || '')) < 0).length,
        withdraws: (ws || []).map(w => {
          const statusText = w.statusLabel || WITHDRAW_STATUS[String(w.status || '')] || '处理中';
          return {
            id: w.id, amount: Number(w.amountYuan || w.amount || 0).toFixed(2),
            net: w.netYuan != null ? Number(w.netYuan).toFixed(2) : '',
            tax: w.taxYuan != null ? Number(w.taxYuan).toFixed(2) : '',
            statusText,
            statusCls: /到账|已打款|成功/.test(statusText) ? 'green' : (/驳回|失败/.test(statusText) ? 'red' : ''),
            reasonText: w.reason ? String(w.reason).slice(0, 60) : '',
            timeText: fmtTime(w.createdAt),
            paidText: w.paidAt ? fmtTime(w.paidAt) : '',
            canCancel: String(w.status || '') === 'pending'
          };
        })
      });
    } else if (type === 'realname') {
      // 实名页仅依赖公共字段
    } else if (type === 'levels') {
      const r = await API.promoterLevels().catch(() => null);
      const defs = [
        { lv: 1, name: 'Lv1 初级推客', cond: '完成实名 + 同意《推客协议》+ 0 元开通，开通即 Lv1', selfR: '已享', shareR: '基础档', teamShareR: '基础档+' },
        { lv: 2, name: 'Lv2 中级推客', cond: '近 30 天有效订单 ≥ 10 单，或累计到账金豆 ≥ 1,000', selfR: '已享', shareR: '进阶档', teamShareR: '进阶档+' },
        { lv: 3, name: 'Lv3 高级推客', cond: '近 30 天有效订单 ≥ 50 单，且累计到账金豆 ≥ 8,000，且直邀有效用户 ≥ 10 人', selfR: '已享', shareR: '高阶档', teamShareR: '高阶档+' }
      ];
      this.setData({
        levels: defs,
        levelsNote: (r && r.note) || '不同商品、不同等级返现金额不同，实际以商品页展示与最终结算为准；普通推客无上级 / 三级奖',
        levelsUpgradeNote: (r && r.upgradeNote) || '按累计有效数据自动升级，只升不降；0 元开通，不按人头计酬'
      });
    } else if (type === 'tool') {
      if (!pov.opened) { this.setData({ toolProducts: [] }); return; }
      const st = await catalog.load(true);
      const list = ((st && st.products) || []).filter(p => p && p.source === 'server').slice(0, 8);
      this.setData({
        toolProducts: list.map(p => ({
          id: p.id, title: p.title, emoji: p.emoji || '🛍️', bg: p.bg,
          imageUrl: p.imageUrl || '', storeName: p.storeName || '',
          price: Number(p.price).toFixed(Number(p.price) % 1 === 0 ? 0 : 1)
        }))
      });
    } else if (type === 'invite') {
      if (!pov.opened) { this.setData({ inviteItems: [] }); return; }
      const inv = await API.invites().catch(() => ({}));
      this.setData({
        inviteCode: (inv && inv.inviteCode) || '',
        directInvites: Number((inv && inv.directInvitees) || 0),
        validInvitees: Number((inv && inv.validInvitees) || 0),
        inviteItems: ((inv && inv.items) || []).map(it => ({
          name: it.nickname || '好友', valid: !!it.valid,
          timeText: fmtTime(it.boundAt || (it.lockedUntil ? Number(it.lockedUntil) - 30 * 86400000 : 0))
        }))
      });
    } else if (type === 'rules') {
      // 静态说明
    } else if (type === 'leader-apply') {
      // 团长招募：联系客服付费开通，平台在管理端找到账号开通权限并设置有效期；完整规则放在本页
      const intro = await API.rolesIntro().catch(() => null);
      const lp = intro && intro.leader;
      if (lp && lp.plan) {
        const plan = lp.plan;
        const yuan = (c) => (Number(c || 0) / 100).toFixed(2).replace(/\.00$/, '');
        const procIcons = [['idcard', 'orange', '#FFF3EA'], ['shield', 'blue2', '#EAF2FF'], ['headset', 'teal', '#E7F8F1'], ['team', 'purple', '#F1EDFF']];
        const defProc = [
          { title: '在线提交团长申请', desc: '填写申请信息与手机号/微信号，方便审核与联系' },
          { title: '资质审核', desc: '审核推广经验与账号情况，通过后按付款说明付款并上传凭证' },
          { title: '确认收款并开通', desc: '确认收款后为账号开通团长权限并设置有效期' },
          { title: '进入团长中心', desc: '开通后可在推客中心「团长中心 / 我的团队」查看团队并邀请团员加入' }
        ];
        const rawProc = (Array.isArray(lp.process) && lp.process.length) ? lp.process : defProc;
        this.setData({
          leaderApply: {
            name: plan.name || '推客团长',
            priceYuan: yuan(plan.priceCents),
            promoPriceYuan: plan.promoPriceCents ? yuan(plan.promoPriceCents) : '',
            periodDays: Number(plan.periodDays) || 365,
            contactNote: lp.contactNote || '团长可在线提交申请：提交申请与联系方式 → 资质审核 → 按付款说明付款并上传凭证 → 确认收款后开通团长身份并设置有效期。',
            benefits: (lp.benefits && lp.benefits.length ? lp.benefits : ((intro.benefits && intro.benefits.leader) || [])),
            process: rawProc.map((p, i) => {
              const ic = procIcons[i % procIcons.length];
              return { title: `${i + 1}. ${p.title || ''}`, desc: p.desc || '', icon: ic[0], color: ic[1], bg: ic[2] };
            }),
            rulesItems: (lp.rulesItems && lp.rulesItems.length ? lp.rulesItems : ((intro.rules && Array.isArray(intro.rules.items)) ? intro.rules.items : []))
          }
        });
      } else {
        this.setData({ leaderApply: null });
      }
    } else if (type === 'team-center') {
      const ov = await API.teamOverview().catch(() => null);
      if (!ov || !ov.inTeam) { this.setData({ teamData: null }); return; }
      const ts = ov.teamStats || {};
      const ms = ov.myStats || {};
      const rules = ov.rules || {};
      this.setData({
        teamData: {
          role: ov.role === 'leader' ? 'leader' : 'member',
          teamName: ov.teamName || '我的团队',
          leaderNickname: ov.leaderNickname || '',
          joinedText: fmtTime(ov.joinedAt),
          memberCount: Number(ts.memberCount || 0),
          teamOrders: Number(ts.orders || 0),
          teamGmvYuan: String(ts.gmvYuan != null ? ts.gmvYuan : '0'),
          myOrders: Number(ms.orders || 0),
          myGmvYuan: String(ms.gmvYuan != null ? ms.gmvYuan : '0'),
          myRank: Number(ms.rank || 0),
          totalMembers: Number(ms.totalMembers || ts.memberCount || 0),
          leaderboard: (ov.leaderboard || []).map(r => ({
            rank: Number(r.rank || 0), nickname: r.nickname || '团员',
            level: Number(r.level || 1), orders: Number(r.orders || 0), isMe: !!r.isMe
          })),
          inviteCode: ov.inviteCode || '',
          teamDescription: ov.teamDescription || '',
          teamNotice: ov.teamNotice || '',
          allowMemberInvite: !!ov.allowMemberInvite,
          showLeaderboard: ov.showLeaderboard !== false,
          teamSettings: ov.teamSettings || { name: ov.teamName || '', description: ov.teamDescription || '', notice: ov.teamNotice || '', allowMemberInvite: !!ov.allowMemberInvite, showLeaderboard: ov.showLeaderboard !== false },
          bindingNote: rules.bindingNote || '加入团队后团员与团长的绑定关系长期有效，不因一段时间未下单自动解除'
        }
      });
    } else if (type === 'leader-center') {
      if (!pov.isLeader) { this.setData({ leaderData: null }); return; }
      const [lc, flowRes] = await Promise.all([
        API.leaderCenter().catch(() => null),
        API.request('GET', '/api/beans/flows?page=1&pageSize=100').catch(() => null)
      ]);
      if (!lc) { this.setData({ leaderData: null }); return; }
      const mp = lc.monthlyProgress || {};
      const asum = lc.awardSummary || {};
      const rawFlows = Array.isArray(flowRes) ? flowRes : ((flowRes && Array.isArray(flowRes.items)) ? flowRes.items : []);
      this._leaderFlows = rawFlows.map(f => {
        const t = String(f.type || '');
        const delta = Number(f.deltaBeans || 0);
        return {
          id: f.id, type: t, cat: leaderFlowCatOf(t),
          title: BEAN_FLOW_LABELS[t] || '金豆变动',
          delta, deltaText: (delta >= 0 ? '+' : '') + delta,
          positive: delta >= 0,
          timeText: fmtTime(f.createdAt)
        };
      });
      const activeCat = this.data.leaderFlowCat || '';
      const members = (lc.teamMembers || []).map(m => ({
        userId: m.userId || '',
        name: m.nickname || m.name || '团员', shortName: String(m.nickname || m.name || '团').slice(0, 1),
        level: Number(m.level || 1),
        orders: Number(m.orders || 0),
        commission: String(m.commissionYuan != null ? m.commissionYuan : '0.00'),
        downlineCount: Number(m.downlineCount || 0),
        downlines: (m.downlines || []).map(d => ({
          name: d.nickname || '好友', level: Number(d.level || 1),
          valid: !!d.valid, timeText: fmtTime(d.boundAt)
        }))
      }));
      const leaderStatus = String((lc.leader && lc.leader.status) || '');
      const teamSettings = lc.teamSettings || { name: (lc.leader && lc.leader.teamName) || '我的团队', description: '', notice: '', allowMemberInvite: false, showLeaderboard: true };
      this.setData({
        leaderData: {
          teamName: (lc.leader && lc.leader.teamName) || teamSettings.name || '我的团队',
          teamSettings,
          protected: leaderStatus === 'protected',
          suspended: leaderStatus === 'suspended',
          qualified: !!mp.qualified,
          teamCount: members.length,
          teamDownlineCount: Number(lc.teamDownlineCount || members.reduce((s, m) => s + m.downlineCount, 0)),
          monthOrders: Number(mp.teamOrders || 0),
          monthTarget: Number(mp.ordersThreshold || 100),
          awardTotalBeans: Number(asum.totalBeans || 0),
          awardSettledBeans: Number(asum.settledBeans || 0),
          awardPendingBeans: Number(asum.pendingBeans || Math.max(0, Number(asum.totalBeans || 0) - Number(asum.settledBeans || 0))),
          beans: Number(this.data.beans || 0),
          beansYuan: String(this.data.beansYuan || '0.00'),
          cashYuan: String(this.data.cashYuan || '0.00'),
          members
        },
        leaderFlowCat: activeCat,
        leaderFlows: this._leaderFlows.filter(f => !activeCat || f.cat === activeCat)
      });
    } else if (type === 'service') {
      const tk = await API.tickets().catch(() => []);
      this.setData({
        tickets: (tk || []).map(t => {
          const statusText = t.statusLabel || ({ open: '待处理', pending: '待处理', processing: '处理中', resolved: '已解决', closed: '已关闭' }[t.status]) || t.status || '待处理';
          return {
            id: t.id, title: t.title || t.type || '工单', desc: t.content || t.desc || '',
            status: statusText,
            statusCls: /已解决/.test(statusText) ? 'green' : (/关闭/.test(statusText) ? '' : 'orange'),
            timeText: fmtTime(t.createdAt || t.time),
            reply: (t.replies && t.replies.length) ? (t.replies[t.replies.length - 1].content || '') : ''
          };
        })
      });
    }
  },
  /* ===== 通用 ===== */
  async loginNow() {
    this.setData({ acting: true });
    try {
      await API.login({ force: true });
      await this.load();
    } catch (e) {
      wx.showToast({ title: (e && e.message) || '登录失败', icon: 'none' });
    } finally {
      this.setData({ acting: false });
    }
  },
  goOpenPromoter() { nav.push('/pages/promoter/promoter?open=1'); },
  useClaim(e) {
    const id = String((e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.id) || '');
    const raw = (this._claimsRaw || []).find(x => x && x.id === id);
    if (!raw) return;
    const kind = String(raw.kind || '');
    const platform = raw.platform || '对应平台';
    if (kind === 'activity') {
      const aid = raw.activityId || raw.productId;
      if (aid) {
        if (directJump.openActivity(aid, { act: { id: aid } })) return;
        directJump.prefetchActivity(aid).catch(() => null);
        wx.navigateTo({ url: '/pages/activity/activity?id=' + encodeURIComponent(aid) + '&go=1' });
        return;
      }
    }
    if (raw.productId) {
      // 领完券 / 转链后回商品详情页，点底部「去下单」完成下单（优惠与金豆返现都走本平台归因）
      wx.navigateTo({ url: '/pages/product/product?id=' + encodeURIComponent(raw.productId) });
      return;
    }
    if (raw.activityId) {
      wx.navigateTo({ url: '/pages/activity/activity?id=' + encodeURIComponent(raw.activityId) + '&go=1' });
      return;
    }
    const code = String(raw.copyCode || '').trim();
    if (code) {
      wx.setClipboardData({
        data: code,
        success: () => wx.showModal({
          title: '口令已复制',
          content: '请打开' + platform + ' App 粘贴口令完成下单；下单后订单会自动同步到本平台「订单」。',
          showCancel: false,
          confirmText: '知道了'
        })
      });
      return;
    }
    const url = String(raw.entryUrl || '').trim();
    if (/^https?:\/\//i.test(url)) {
      wx.navigateTo({
        url: '/pages/webview/webview?url=' + encodeURIComponent(url) + '&title=' + encodeURIComponent(platform + '活动')
      });
      return;
    }
    wx.showToast({ title: '商品或活动已下架，暂不可用', icon: 'none' });
  },
  async setClaimFilter(e) {
    const filter = String(e.currentTarget.dataset.filter || '');
    this.setData({ claimFilter: filter });
    try { await this.loadType({ stats: {} }, { opened: this.data.opened, isLeader: this.data.isLeader, level: this.data.level }); } catch (err) { /* 忽略 */ }
  },
  async setFlowFilter(e) {
    const key = String(e.currentTarget.dataset.key || '');
    if (key === this.data.beanFlowFilter) return;
    this.setData({ beanFlowFilter: key });
    try { await this.loadType({ stats: {} }, {}); } catch (err) { /* 忽略 */ }
  },
  async setFlowRange(e) {
    const range = String(e.currentTarget.dataset.range || '');
    if (range === this.data.beanFlowRange) return;
    this.setData({ beanFlowRange: range });
    try { await this.loadType({ stats: {} }, {}); } catch (err) { /* 忽略 */ }
  },
  goSub(e) {
    const type = e.currentTarget.dataset.type;
    if (!type) return;
    wx.navigateTo({ url: '/pages/sub/sub?type=' + encodeURIComponent(type) });
  },
  goExchange() { wx.redirectTo({ url: '/pages/sub/sub?type=exchange' }); },
  goWithdraw() { wx.redirectTo({ url: '/pages/sub/sub?type=withdraw' }); },
  goRealname() { wx.redirectTo({ url: '/pages/sub/sub?type=realname' }); },
  goRules() { wx.redirectTo({ url: '/pages/sub/sub?type=rules' }); },
  goTool() { wx.redirectTo({ url: '/pages/sub/sub?type=tool' }); },
  goLeaderCenter() { wx.redirectTo({ url: '/pages/sub/sub?type=leader-center' }); },
  goTeamCenter() { nav.push('/pages/sub/sub?type=team-center'); },
  async leaveTeamInTeamCenter() {
    if (this.data.acting) return;
    wx.showModal({
      title: '退出团队',
      content: '退出后 30 天内不可加入新团队，确定退出当前团队吗？',
      confirmText: '确定退出',
      success: async (res) => {
        if (!res || !res.confirm) return;
        this.setData({ acting: true });
        try {
          await API.leaveTeam();
          wx.showToast({ title: '已退出团队', icon: 'none' });
          await this.load();
        } catch (e) {
          wx.showToast({ title: friendlyErr(e, '退出失败，请稍后重试'), icon: 'none' });
        } finally {
          this.setData({ acting: false });
        }
      }
    });
  },
  setLeaderFlowCat(e) {
    const cat = String((e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.cat) || '');
    const all = this._leaderFlows || [];
    this.setData({ leaderFlowCat: cat, leaderFlows: all.filter(f => !cat || f.cat === cat) });
  },
  goLeaderApply() { wx.redirectTo({ url: '/pages/sub/sub?type=leader-apply' }); },
  goLeaderApplyOnline() { nav.push('/pages/role-apply/role-apply?role=leader'); },
  goService() { wx.redirectTo({ url: '/pages/sub/sub?type=service' }); },
  goAbout() {
    const url = '/pages/about/about';
    wx.navigateTo({ url, fail: () => wx.redirectTo({ url, fail: () => wx.reLaunch({ url }) }) });
  },
  copyText(text) {
    const t = String(text || '');
    if (!t) return;
    wx.setClipboardData({ data: t, success() { wx.showToast({ title: '已复制', icon: 'success' }); } });
  },
  /* ===== 推广订单 ===== */
  openOrder(e) {
    const id = e.currentTarget.dataset.id;
    const o = (this.data.orders || []).find(x => x.id === id);
    if (o) this.setData({ orderSheet: o });
  },
  closeOrder() { this.setData({ orderSheet: null }); },
  /* ===== 金豆换钱 ===== */
  onExchangeInput(e) {
    // 保留原始输入（含小数 / 符号），由提交校验拦截非整数，避免静默改写数值
    const v = String(e.detail.value || '').trim().replace(/[^\d.]/g, '');
    const n = Number(v);
    const valid = /^\d+$/.test(v) && n > 0;
    this._exReqId = ''; // 输入变更后重新生成请求号
    this.setData({ exchangeInput: v, exchangeOut: valid ? (Math.floor(n) / 100).toFixed(2) : '0.00' });
  },
  fillExchange(e) {
    const n = e.currentTarget.dataset.n === 'all' ? this.data.beans : Number(e.currentTarget.dataset.n || 0);
    const v = String(Math.max(0, Math.floor(n)));
    this._exReqId = '';
    this.setData({ exchangeInput: v, exchangeOut: (Number(v) / 100).toFixed(2) });
  },
  async doExchange() {
    if (this.data.acting) return;
    const raw = String(this.data.exchangeInput || '').trim();
    if (!raw) { wx.showToast({ title: '请输入兑换金豆数量', icon: 'none' }); return; }
    if (!/^\d+$/.test(raw)) { wx.showToast({ title: '请输入整数金豆（不支持小数或符号）', icon: 'none' }); return; }
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 100) { wx.showToast({ title: '最低 100 金豆起换，且需为整数', icon: 'none' }); return; }
    if (n > this.data.beans) { wx.showToast({ title: '可用金豆不足（当前可用 ' + this.data.beans + ' 金豆）', icon: 'none' }); return; }
    this.setData({ acting: true });
    try {
      // 防重：同一次提交失败重试时复用同一 requestId，服务端幂等返回，不重复扣豆
      if (!this._exReqId) this._exReqId = reqId('ex');
      await API.exchangeBeans(n, this._exReqId);
      this._exReqId = '';
      wx.showToast({ title: '已兑换 ¥' + (n / 100).toFixed(2) + ' 至现金余额', icon: 'none' });
      await this.load();
      wx.redirectTo({ url: '/pages/sub/sub?type=wallet' });
    } catch (e) {
      wx.showToast({ title: '兑换失败：' + friendlyErr(e, '请稍后重试'), icon: 'none' });
    } finally {
      this.setData({ acting: false });
    }
  },
  /* ===== 提现 ===== */
  onWithdrawInput(e) {
    const v = String(e.detail.value || '').trim().replace(/[^\d.]/g, '');
    const amt = Math.max(0, Math.round((Number(v) || 0) * 100) / 100);
    const t = calcWithholding(amt);
    this._wdReqId = ''; // 金额变更后重新生成请求号
    this.setData({ withdrawInput: v, withdrawTax: t.tax.toFixed(2), withdrawNet: t.net.toFixed(2) });
  },
  fillWithdraw(e) {
    const n = e.currentTarget.dataset.n === 'all' ? Number(this.data.cashYuan) : Number(e.currentTarget.dataset.n || 0);
    const v = String(Math.max(0, Math.round((Number(n) || 0) * 100) / 100));
    const t = calcWithholding(Number(v));
    this._wdReqId = '';
    this.setData({ withdrawInput: v, withdrawTax: t.tax.toFixed(2), withdrawNet: t.net.toFixed(2) });
  },
  toggleAgree() { this.setData({ withdrawAgree: !this.data.withdrawAgree }); },
  /** 提现前绑定微信账户（用于打款到微信零钱）：绑定成功后才可发起提现 */
  async bindWechatReceiver() {
    if (this.data.acting || this.data.receiverBinding) return;
    if (!this.data.realNameVerified) {
      wx.showToast({ title: '请先完成实名认证后再绑定微信账户', icon: 'none' });
      this.goRealname();
      return;
    }
    this.setData({ receiverBinding: true });
    try {
      const res = await API.bindWithdrawReceiver();
      const r = (res && res.receiver) || {};
      const bound = !!(res && (res.bound || res.ok) && (r.bound !== false));
      this.setData({
        receiverBinding: false,
        receiverBound: bound,
        receiverRequired: true,
        receiverLastError: ''
      });
      wx.showToast({ title: res && res.already ? '微信账户已绑定' : '绑定成功，可发起提现', icon: 'success' });
      await this.load();
    } catch (e) {
      const msg = friendlyErr(e, '绑定失败，请重试');
      this.setData({ receiverBinding: false, receiverLastError: msg });
      wx.showToast({ title: msg, icon: 'none' });
    }
  },
  async doWithdraw() {
    if (this.data.acting) return;
    if (!this.data.realNameVerified) {
      wx.showToast({ title: '提现前需完成实名认证', icon: 'none' });
      this.goRealname();
      return;
    }
    if (this.data.receiverRequired && !this.data.receiverBound) {
      wx.showToast({ title: '请先绑定微信账户后再提现', icon: 'none' });
      return;
    }
    const raw = String(this.data.withdrawInput || '').trim();
    const amt = Math.round((Number(raw) || 0) * 100) / 100;
    const rules = this.data.wdRules || { min: 100, max: 20000, daily: 3 };
    if (!this.data.withdrawAgree) { wx.showToast({ title: '请先阅读并勾选同意《税务授权》与《提现规则》', icon: 'none' }); return; }
    if (!raw || !isFinite(amt) || amt < rules.min) { wx.showToast({ title: '最低提现 ¥' + rules.min, icon: 'none' }); return; }
    if (amt > rules.max) { wx.showToast({ title: '单次提现上限 ¥' + Number(rules.max).toLocaleString(), icon: 'none' }); return; }
    if (amt > Number(this.data.cashYuan) + 0.001) { wx.showToast({ title: '提现金额超过可提现余额 ¥' + this.data.cashYuan, icon: 'none' }); return; }
    if (this.data.withdrawDayCount >= rules.daily) { wx.showToast({ title: '今日提现次数已达上限（' + rules.daily + ' 次）', icon: 'none' }); return; }
    this.setData({ acting: true });
    try {
      const t = calcWithholding(amt);
      // 防重：失败重试复用同一 requestId，避免重复生成提现单
      if (!this._wdReqId) this._wdReqId = reqId('wd');
      const res = await API.createWithdraw(amt, this._wdReqId);
      this._wdReqId = '';
      // 记录用户已阅读并同意《税务授权》与《提现规则》
      try {
        await API.request('POST', '/api/auth/agreements', {
          type: 'withdraw_tax_authorization', version: '1.8', agreed: true
        }, { signed: true });
      } catch (e) {}
      const net = res && res.netYuan != null ? Number(res.netYuan) : (res && res.netAmount != null ? Number(res.netAmount) : t.net);
      wx.showToast({ title: '提现申请已提交，预计到账 ¥' + net.toFixed(2), icon: 'none' });
      this.setData({ withdrawInput: '' });
      await this.load();
    } catch (e) {
      wx.showToast({ title: '提现失败：' + friendlyErr(e, '请稍后重试'), icon: 'none' });
    } finally {
      this.setData({ acting: false });
    }
  },
  cancelWithdraw(e) {
    const id = e.currentTarget.dataset.id;
    if (!id || this.data.acting) return;
    wx.showModal({
      title: '撤销提现申请',
      content: '撤销后金额将退回可提现余额，确认撤销？',
      confirmText: '确认撤销',
      success: async (r) => {
        if (!r.confirm) return;
        this.setData({ acting: true });
        try {
          await API.cancelWithdraw(id);
          wx.showToast({ title: '已撤销，金额已退回余额', icon: 'none' });
          await this.load();
        } catch (err) {
          wx.showToast({ title: friendlyErr(err, '撤销失败，请稍后重试'), icon: 'none' });
        } finally {
          this.setData({ acting: false });
        }
      }
    });
  },
  /* ===== 实名认证 ===== */
  onRealNameInput(e) { this.setData({ realNameInput: e.detail.value }); },
  onIdInput(e) { this.setData({ idInput: String(e.detail.value || '').toUpperCase() }); },
  async submitRealname() {
    if (this.data.acting) return;
    const name = String(this.data.realNameInput || '').trim();
    const id = String(this.data.idInput || '').trim();
    if (name.length < 2) { wx.showToast({ title: '请输入真实姓名', icon: 'none' }); return; }
    if (!/^[1-9]\d{14}(\d{2}[\dXx])?$/.test(id)) { wx.showToast({ title: '请输入正确的 18 位身份证号', icon: 'none' }); return; }
    this.setData({ acting: true });
    try {
      const res = await API.realname(name, id);
      if (this._pendingOpen) {
        this._pendingOpen = false;
        let openErr = '';
        try {
          await API.openPromoter();
          await API.ensureLogin(true).catch(() => {});
        } catch (e) {
          openErr = friendlyErr(e, '');
        }
        wx.showToast({ title: openErr ? ('实名成功，开通推客失败：' + openErr) : '实名成功，推客已开通', icon: 'none', duration: 2200 });
        setTimeout(() => { nav.push('/pages/promoter/promoter'); }, 700);
        return;
      }
      wx.showToast({ title: '实名认证成功', icon: 'success' });
      await this.load();
    } catch (e) {
      wx.showToast({ title: '实名认证失败：' + friendlyErr(e, '请稍后重试'), icon: 'none' });
    } finally {
      this.setData({ acting: false });
    }
  },
  /* ===== 商品转链 ===== */
  async doPromote(e) {
    const id = e.currentTarget.dataset.id;
    if (!id || this.data.acting) return;
    this.setData({ acting: true });
    try {
      const res = await API.promoterLinks(id);
      const payload = encodeURIComponent(JSON.stringify({
        page: 'product', id, ct: (res && res.clickToken) || '',
        title: ((res && res.shareText) || '算利聚合商品分享').slice(0, 60),
        text: ((res && res.shareText) || '').slice(0, 180)
      }));
      wx.navigateTo({ url: '/pages/share/share?payload=' + payload });
    } catch (e) {
      wx.showToast({ title: friendlyErr(e, '转链失败，请稍后重试'), icon: 'none' });
    } finally {
      this.setData({ acting: false });
    }
  },
  /* ===== 邀请好友 / 邀请入团 ===== */
  copyInviteCode() { this.copyText(this.data.inviteCode); },
  copyInvitePath() {
    const code = encodeURIComponent(this.data.inviteCode || '');
    if (code) this.copyText('/pages/index/index?inviteCode=' + code);
  },
  async inviteTeam() {
    if (this.data.acting) return;
    this.setData({ acting: true });
    try {
      const isMember = !!(this.data.teamData && this.data.teamData.role === 'member');
      const res = isMember ? await API.memberTeamInvite() : await API.leaderTeamInvite();
      this.setData({
        teamInvite: {
          inviteCode: (res && res.inviteCode) || '',
          teamName: (res && res.teamName) || (this.data.teamData && this.data.teamData.teamName) || (this.data.leaderData && this.data.leaderData.teamName) || '我的团队'
        }
      });
    } catch (e) {
      wx.showToast({ title: friendlyErr(e, '生成邀请失败，请稍后重试'), icon: 'none' });
    } finally {
      this.setData({ acting: false });
    }
  },
  closeTeamInvite() { this.setData({ teamInvite: null }); },
  /* ===== 管理团队 ===== */
  openTeamManage() {
    const ld = this.data.leaderData || {};
    const td = this.data.teamData || {};
    const s = ld.teamSettings || td.teamSettings || {};
    this.setData({
      teamManage: {
        name: s.name || ld.teamName || td.teamName || '',
        description: s.description || '',
        notice: s.notice || '',
        allowMemberInvite: !!s.allowMemberInvite,
        showLeaderboard: s.showLeaderboard !== false,
        saving: false
      }
    });
  },
  closeTeamManage() {
    if (this.data.teamManage && this.data.teamManage.saving) return;
    this.setData({ teamManage: null });
  },
  onTeamManageInput(e) {
    const field = e.currentTarget.dataset.field;
    if (!field) return;
    this.setData({ [`teamManage.${field}`]: e.detail.value });
  },
  onTeamManageSwitch(e) {
    const field = e.currentTarget.dataset.field;
    if (!field) return;
    this.setData({ [`teamManage.${field}`]: !!e.detail.value });
  },
  async saveTeamManage() {
    const tm = this.data.teamManage;
    if (!tm || tm.saving) return;
    const name = String(tm.name || '').trim();
    if (name.length < 2) { wx.showToast({ title: '团队名称至少 2 个字', icon: 'none' }); return; }
    if (name.length > 20) { wx.showToast({ title: '团队名称最多 20 个字', icon: 'none' }); return; }
    this.setData({ 'teamManage.saving': true });
    try {
      const res = await API.leaderTeamUpdate({
        name,
        description: String(tm.description || '').trim(),
        notice: String(tm.notice || '').trim(),
        allowMemberInvite: !!tm.allowMemberInvite,
        showLeaderboard: !!tm.showLeaderboard
      });
      const saved = (res && res.teamSettings) || {};
      wx.showToast({ title: '团队设置已保存', icon: 'success' });
      this.setData({ teamManage: null });
      await this.load();
      if (saved.name) {
        const ld = this.data.leaderData;
        if (ld) this.setData({ leaderData: Object.assign({}, ld, { teamName: saved.name, teamSettings: saved }) });
      }
    } catch (e) {
      wx.showToast({ title: friendlyErr(e, '保存失败，请稍后重试'), icon: 'none' });
      this.setData({ 'teamManage.saving': false });
    }
  },
  removeTeamMember(e) {
    const uid = String((e.currentTarget.dataset && e.currentTarget.dataset.uid) || '');
    if (!uid) return;
    const leaderData = this.data.leaderData || {};
    const member = (leaderData.members || []).find(m => m.userId === uid);
    const name = (member && member.name) || '该团员';
    wx.showModal({
      title: '移除团员',
      content: `确认将 ${name} 移出团队？移除后 30 天内不可加入新团队`,
      editable: true,
      placeholderText: '请输入移除原因（必填）',
      confirmText: '确认移除',
      confirmColor: '#E8430C',
      success: async (res) => {
        if (!res.confirm) return;
        const reason = String(res.content || '').trim();
        if (!reason) { wx.showToast({ title: '请填写移除原因', icon: 'none' }); return; }
        if (this.data.acting) return;
        this.setData({ acting: true });
        try {
          await API.leaderRemoveMember(uid, { reason });
          wx.showToast({ title: '已移除团员', icon: 'success' });
          await this.load();
        } catch (err) {
          wx.showToast({ title: friendlyErr(err, '移除失败，请稍后重试'), icon: 'none' });
        } finally {
          this.setData({ acting: false });
        }
      }
    });
  },
  goOrders() { nav.push('/pages/orders/orders'); },
  shareTeamInvite() {
    const t = this.data.teamInvite;
    if (!t) return;
    const payload = encodeURIComponent(JSON.stringify({
      page: 'team-join', code: t.inviteCode,
      title: '邀请你加入团队「' + t.teamName + '」',
      text: '好友通过团长邀请加入团队，入团后自购与分享返利按平台现有规则结算，入团免费。'
    }));
    this.setData({ teamInvite: null });
    wx.navigateTo({ url: '/pages/share/share?payload=' + payload });
  },
  /* ===== 团长入驻 ===== */
  openContact() { this.setData({ contactSheet: true }); },
  closeContact() { this.setData({ contactSheet: false }); },
  copyWechat() { this.copyText('suanli-service'); },
  /* ===== 设置 ===== */
  pickCity() {
    const that = this;
    wx.showActionSheet({
      itemList: CITIES,
      success(res) {
        const city = CITIES[res.tapIndex];
        if (!city) return;
        try { wx.setStorageSync('cps_mp_city_v1', city); } catch (e) { /* 忽略 */ }
        that.setData({ city });
        API.reportLocation(city, { address: city, source: 'manual', precise: false });
        wx.showToast({ title: '位置授权已更新：' + city, icon: 'none' });
      }
    });
  },
  /** 微信手机号授权：拿 code 上报服务端换取并绑定手机号，供管理端查看联系信息 */
  async onGetPhoneNumber(e) {
    const detail = (e && e.detail) || {};
    if (!detail.code) {
      const msg = String(detail.errMsg || '');
      if (/deny|cancel/i.test(msg)) wx.showToast({ title: '已取消手机号授权', icon: 'none' });
      else wx.showToast({ title: '未获取到手机号授权，请重试', icon: 'none' });
      return;
    }
    if (this.data.phoneBinding) return;
    this.setData({ phoneBinding: true });
    try {
      await API.ensureLogin();
      const res = await API.bindPhone(detail.code, { agreed: true });
      const u = (res && res.user) || API.user || {};
      const phoneText = u.phone || this.data.phoneText || '';
      this.setData({ phoneBinding: false, phoneText, displayName: phoneText || u.nickname || this.data.displayName });
      wx.showToast({ title: '手机号授权成功', icon: 'success' });
    } catch (err) {
      this.setData({ phoneBinding: false });
      wx.showToast({ title: String((err && err.message) || '授权失败，请重试').slice(0, 20), icon: 'none' });
    }
  },
  phoneAuthTip() {
    if (this.data.phoneText) { wx.showToast({ title: '已授权手机号：' + this.data.phoneText, icon: 'none' }); return; }
    wx.showToast({ title: '当前通过微信登录获取基础账号；手机号授权用于账号找回与通知', icon: 'none' });
  },
  openDoc(e) {
    const name = e.currentTarget.dataset.name;
    this.setData({ docSheet: { name, paragraphs: DOCS[name] || [] } });
  },
  openContactDoc(e) {
    const name = (e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.name) || '团长入驻协议';
    this.setData({ contactSheet: false, docSheet: { name, paragraphs: DOCS[name] || [] } });
  },
  closeDoc() { this.setData({ docSheet: null }); },
  async logoutNow() {
    try { await API.logout(); } catch (e) { /* 忽略 */ }
    reco.clear();
    try { require('../../utils/prefs').clear(); } catch (e) { /* 忽略 */ }
    wx.reLaunch({ url: '/pages/mine/mine' });
  },
  /* ===== 客服工单 ===== */
  onTicketType(e) { this.setData({ ticketTypeIndex: Number(e.detail.value || 0) }); },
  onTicketDesc(e) { this.setData({ ticketDesc: e.detail.value }); },
  async submitTicket() {
    if (this.data.acting) return;
    const desc = String(this.data.ticketDesc || '').trim();
    if (desc.length < 4) { wx.showToast({ title: '请填写问题描述（至少 4 个字）', icon: 'none' }); return; }
    const t = TICKET_TYPES[this.data.ticketTypeIndex] || TICKET_TYPES[0];
    this.setData({ acting: true });
    try {
      await API.createTicket({ type: t.value, title: t.label, content: desc });
      wx.showToast({ title: '工单已提交，客服会尽快处理', icon: 'none' });
      this.setData({ ticketDesc: '' });
      await this.loadType({ stats: {} }, { opened: true, isLeader: this.data.isLeader, level: this.data.level });
    } catch (e) {
      wx.showToast({ title: '提交失败：' + friendlyErr(e, '请稍后重试'), icon: 'none' });
    } finally {
      this.setData({ acting: false });
    }
  },
  onShareAppMessage() {
    const type = this.data.type;
    const title = '算利聚合 · 领券省钱 · 自购返现';
    if (type === 'invite' && this.data.inviteCode) {
      return share.friend(this, { title, path: '/pages/index/index?inviteCode=' + encodeURIComponent(this.data.inviteCode) });
    }
    return share.friend(this, { title, path: '/pages/index/index' });
  },
  onShareTimeline() {
    const title = '算利聚合 · 领券省钱 · 自购返现';
    const code = (this.data.type === 'invite' && this.data.inviteCode) ? this.data.inviteCode : '';
    return share.timeline(this, { title, code });
  }
});
