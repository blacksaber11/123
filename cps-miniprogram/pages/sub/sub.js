const API = require('../../utils/api');
const pageCache = require('../../utils/pageCache');
const config = require('../../config');
function subKey(type) { return 'sub:' + String(type || '') + ':' + String((API.user && API.user.id) || 'guest'); }
const catalog = require('../../utils/catalog');
const reco = require('../../utils/reco');
const userProfile = require('../../utils/userProfile');
const nav = require('../../utils/nav');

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
  rules: '返现说明',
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
// 团长中心佣金记录分类（按收益来源拆分，老师 / 团员 / 团长奖励一眼看清）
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
const DOCS = {
  '用户协议': [
    '一、算利聚合是第三方优惠信息与返利工具，仅提供优惠信息展示、专属推广链接 / 口令与订单进度同步服务，不参与商品交易、支付、配送、开票与售后；不同平台商品分开展示，不做跨平台混排与比较。',
    '二、用户通过本平台跳转或复制口令前往对应平台下单，交易合同关系成立于用户与对应平台 / 商家之间；预估返现金额以最终结算为准。',
    '三、用户应遵守法律法规与对应平台规则，禁止刷单、套现、虚假交易、批量注册等违规行为。',
    '四、平台有权根据风控与合规要求调整功能、返利展示口径与规则，并在页面公示。'
  ],
  '隐私政策': [
    '一、我们仅在提供登录、返利记录、订单同步、提现与税务申报等必要范围内收集信息，包括微信标识、昵称、头像、位置（经授权）、手机号（经授权）、实名信息（用于提现与开户）与订单记录标识。',
    '二、位置信息仅用于展示附近门店与城市优惠，可随时在设置中管理；手机号与实名信息加密存储，不用于营销。',
    '三、账号数据按账号隔离缓存在本机，退出登录即清除本地缓存。',
    '四、未经用户授权，我们不会向无关第三方提供个人信息；对应平台订单同步仅传输必要的订单与优惠状态信息。'
  ],
  '推客协议': [
    '一、推客服务为 0 元开通，不收取开通费、保证金或培训费；开通条件为完成实名认证、同意本协议。',
    '二、推客可享自购返现、分享佣金、推广工具与等级成长；商品交易与售后仍由对应平台提供。',
    '三、等级分为 Lv1 / Lv2 / Lv3，按有效订单、到账金豆及直邀有效用户自动升级，只升不降；不设多级分销、不按人头计酬。',
    '四、团队关系仅通过团长发送的微信小程序邀请卡片建立，同一用户同一时间只能加入一个团，入团后 30 天锁定期内不可更换；团队激励遵守各联盟规则，仅限平台政策允许范围。',
    '五、禁止虚假交易、刷单、自买自返套现、拆单、机器点击、劫持流量、诱导点击 / 分享、代购 / 转售 / 二次交易、篡改或屏蔽官方推广位参数等违规行为，违规将冻结收益并追究责任。',
    '六、本平台为独立第三方导购返利平台，与美团、淘宝、京东等平台无官方隶属或代理关系；所有商标、商品信息与活动归对应平台所有，平台不参与交易与售后。'
  ],
  '平台合规说明': [
    '一、平台定位：算利聚合为独立第三方优惠导购与返利工具，不参与商品交易、支付、配送、开票与售后；所有订单均跳转或通过对应平台官方口令回到对应平台完成。',
    '二、分平台展示：按各联盟合规要求，不同平台商品分开展示、不混放、不做跨平台比价；仅展示已接入并允许推广的平台与商品，未接入平台不展示。',
    '三、淘宝联盟：遵守淘宝客推广规范，不向用户提供淘宝 / 天猫商品链接、店铺或关键词搜索服务；淘宝 / 天猫商品仅展示精选内容，通过官方淘口令复制后前往淘宝 App 下单，不篡改推广位参数。',
    '四、美团联盟：使用带官方推广位标识的转链 / 活动物料，不代购、不转售、不二次交易，不以自身名义接受消费者结算，不进行虚假交易或套现。',
    '五、京东联盟：支持自购返现与分享佣金，按京东联盟规则记录与结算；不进行虚假宣传、不承诺收益、不篡改官方推广位。',
    '六、拼多多多多进宝：其推广者规范禁止在返利渠道提供返现功能、描述及商品搜索，本平台公开展示与搜索均不包含拼多多商品。',
    '七、收益透明：返利来源于各联盟官方推广佣金，平台留存必要的技术服务与运营成本后，其余按规则发放；不宣传“零抽成”“全网最高”等虚假或绝对化用语，所有预估金额以最终结算为准。',
    '八、风控与禁止行为：禁止刷单、虚假交易、套现、机器点击、劫持流量、诱导点击 / 分享、代购转售、搬运或篡改他人推广素材；违规将冻结收益、取消推客资格并追究法律责任。'
  ]
};
const FAQS = [
  ['返现（金豆）什么时候到账？', '本平台是第三方优惠返利工具，不参与交易。对应平台订单同步为完成后，且平台实际收到对应联盟结算款，系统才会自动发放金豆；无需在本平台确认收货或核销。'],
  ['怎么把金豆变成现金？', '100 金豆 = ¥1.00，在「金豆账户 → 金豆换钱」兑换到现金余额，再在「提现」申请打款。'],
  ['退款了会怎样？', '退款、售后请前往对应平台操作；对应平台状态同步后，对应返利按实际所得自动冲正，余额不足时形成负金豆，后续入账自动抵扣。'],
  ['未开通推客能看到返现吗？', '可以。所有登录用户自购均可按平台返利规则获得返利金豆，无需先开通推客；开通推客后额外解锁分享返佣，按分享人等级结算，等级越高分享返佣越高，具体金额以商品页展示与订单结算为准。'],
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
    realNameVerified: false,
    realNameMask: '',
    city: '南京市',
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
    withdrawAgree: true,
    wdRules: { min: 100, max: 20000, daily: 3, feeRate: 0, payoutText: '微信零钱' },
    withdrawDayCount: 0,
    withdraws: [],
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
    acting: false,
    appVersion: config.APP_VERSION,
    genderLabel: '不设置',
    ageLabel: '不设置'
  },
  onLoad(query) {
    const type = String((query && query.type) || 'settings');
    this._pendingOpen = !!(query && query.pendingOpen === '1');
    const appVersion = config.APP_VERSION;
    const blocked = API.isEmployee() && EMPLOYEE_BLOCKED_TYPES.indexOf(type) >= 0;
    const pl = userProfile.labels();
    this.setData({ type, title: TITLES[type] || '算利聚合', appVersion, employeeBlocked: blocked, genderLabel: pl.gender, ageLabel: pl.ageGroup });
    // 先用上次进入该子页的快照秒开，再后台刷新，避免跳转后先看到空白加载
    const cached = pageCache.get(subKey(type));
    if (cached) {
      this._hasView = true;
      this.setData(Object.assign({}, cached, { type, title: TITLES[type] || '算利聚合', appVersion, loading: false, acting: false }));
    }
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
      let city = user.city || '南京市';
      try { const saved = wx.getStorageSync('cps_mp_city_v1'); if (saved) city = String(saved); } catch (e) { /* 忽略 */ }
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
      pageCache.set(subKey(this.data.type), Object.assign({}, this.data, { loading: false, acting: false }));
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
      const [ws, rules] = await Promise.all([
        API.withdraws().catch(() => []),
        API.request('GET', '/api/withdraw/rules').catch(() => null)
      ]);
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
          timeText: fmtTime(it.lockedUntil ? Number(it.lockedUntil) - 30 * 86400000 : 0)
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
        this.setData({
          leaderApply: {
            name: plan.name || '推客团长',
            priceYuan: yuan(plan.priceCents),
            promoPriceYuan: plan.promoPriceCents ? yuan(plan.promoPriceCents) : '',
            periodDays: Number(plan.periodDays) || 365,
            contactNote: lp.contactNote || '团长可在线提交申请：提交申请与联系方式 → 平台资质审核 → 按付款说明付款并上传凭证 → 平台确认收款后开通团长身份并设置有效期。',
            benefits: (intro.benefits && intro.benefits.leader) || [],
            process: [
              '在小程序在线提交团长申请，并填写手机号或微信号方便平台联系',
              '平台审核资质，通过后按付款说明付款并上传凭证',
              '平台确认收款后为账号开通团长权限并设置有效期',
              '开通后可在推客中心「我的团队」查看团队并邀请团员加入'
            ],
            rulesItems: (intro.rules && Array.isArray(intro.rules.items)) ? intro.rules.items : []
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
      this.setData({
        leaderData: {
          teamName: (lc.leader && lc.leader.teamName) || '我的团队',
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
  async doWithdraw() {
    if (this.data.acting) return;
    if (!this.data.realNameVerified) {
      wx.showToast({ title: '提现前需完成实名认证', icon: 'none' });
      this.goRealname();
      return;
    }
    const raw = String(this.data.withdrawInput || '').trim();
    const amt = Math.round((Number(raw) || 0) * 100) / 100;
    const rules = this.data.wdRules || { min: 100, max: 20000, daily: 3 };
    if (!this.data.withdrawAgree) { wx.showToast({ title: '请先阅读并同意《税务授权》与提现规则', icon: 'none' }); return; }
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
      const res = await API.leaderTeamInvite();
      this.setData({
        teamInvite: {
          inviteCode: (res && res.inviteCode) || '',
          teamName: (res && res.teamName) || (this.data.leaderData && this.data.leaderData.teamName) || '我的团队'
        }
      });
    } catch (e) {
      wx.showToast({ title: friendlyErr(e, '生成邀请失败，请稍后重试'), icon: 'none' });
    } finally {
      this.setData({ acting: false });
    }
  },
  closeTeamInvite() { this.setData({ teamInvite: null }); },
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
        API.reportLocation(city);
        wx.showToast({ title: '位置授权已更新：' + city, icon: 'none' });
      }
    });
  },
  phoneAuthTip() {
    if (this.data.phoneText) { wx.showToast({ title: '已授权手机号：' + this.data.phoneText, icon: 'none' }); return; }
    wx.showToast({ title: '当前通过微信登录获取基础账号；手机号授权用于账号找回与通知', icon: 'none' });
  },
  openDoc(e) {
    const name = e.currentTarget.dataset.name;
    this.setData({ docSheet: { name, paragraphs: DOCS[name] || [] } });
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
    if (type === 'invite' && this.data.inviteCode) {
      return { title: '算利聚合 · 领券省钱 · 自购返现', path: '/pages/index/index?inviteCode=' + encodeURIComponent(this.data.inviteCode) };
    }
    return { title: '算利聚合 · 领券省钱 · 自购返现', path: API.sharePath('/pages/index/index') };
  }
});
