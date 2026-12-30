const API = require('../../utils/api');
const share = require('../../utils/share');
const pageCache = require('../../utils/pageCache');
const nav = require('../../utils/nav');
const tabbar = require('../../utils/tabbar');
function ordersKey() { return 'orders:' + String((API.user && API.user.id) || 'guest'); }

function pad(n) { return n < 10 ? '0' + n : String(n); }
function fmtTime(ms) {
  if (!ms) return '';
  const d = new Date(Number(ms));
  if (isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const ORDER_TABS = ['全部', '进行中', '待使用', '待结算', '已完成'];
// 错误提示中性化：优先使用服务端中文提示，避免暴露英文错误码
function friendlyErr(e, fallback) {
  const m = String((e && e.message) || '');
  if (m && /[\u4e00-\u9fa5]/.test(m) && m.length <= 60) return m;
  const map = { UNAUTHORIZED: '登录已失效，请重新登录', FORBIDDEN: '暂无权限查看该订单', NOT_FOUND: '订单不存在或已失效', NETWORK: '网络异常，请检查网络后重试' };
  return map[e && e.code] || fallback || '加载失败，请稍后重试';
}

function orderTabOf(o) {
  const s = o.status || '';
  if (o.requiresVerify && ['paid', 'pending_review'].indexOf(s) >= 0) return '待使用';
  if (['paid', 'suspended'].indexOf(s) >= 0) return '进行中';
  if (s === 'pending_review') return '待结算';
  return '已完成';
}

function orderView(o) {
  const isActual = o.rewardBasis === 'actual';
  const rewardText = o.rewardBeans != null
    ? (isActual
      ? `按渠道实际佣金核算 ${o.rewardBeans} 金豆（≈ ¥${o.rewardYuan || '0.00'}） · ${o.rewardStatus || '待结算'}`
      : `预计返现 ${o.rewardBeans} 金豆（≈ ¥${o.rewardYuan || '0.00'}） · ${o.rewardStatus || '预计'} · 以最终结算为准`)
    : '';
  return {
    id: o.id,
    orderNo: o.orderNo || '',
    title: o.title || '订单商品',
    imageUrl: o.imageUrl || '',
    productId: o.productId || '',
    activityId: o.activityId || '',
    platform: o.platform || '精选优惠',
    status: o.status || '',
    statusLabel: o.statusLabel || o.status || '处理中',
    settlementStage: o.settlementStage || '',
    nextStep: o.nextStep || '',
    orderTypeLabel: o.orderTypeLabel || '自购',
    payAmount: Number(o.payAmount || 0).toFixed(2),
    rewardText,
    timeText: fmtTime(o.createdAt),
    requiresVerify: !!o.requiresVerify,
    couponCode: o.couponCode || '',
    tabKey: orderTabOf(o)
  };
}

Page({
  data: {
    loading: true,
    error: '',
    orders: [],
    allOrders: [],
    tabs: ORDER_TABS,
    activeTab: '全部',
    detail: null,
    isEmployee: false
  },
  setTab(e) {
    const tab = e.currentTarget.dataset.tab || '全部';
    if (ORDER_TABS.indexOf(tab) < 0) return;
    this.setData({ activeTab: tab, orders: this.filterByTab(this.data.allOrders, tab) });
  },
  filterByTab(list, tab) {
    if (!tab || tab === '全部') return list;
    return list.filter(o => o.tabKey === tab);
  },
  onLoad() {
    share.init(this);
    // 先用上次订单快照秒开列表：延后恢复，避免 onLoad 同步读存储 + setData 阻塞切 Tab/转场
    this._snapTimer = setTimeout(() => {
      this._snapTimer = null;
      try {
        const cached = pageCache.get(ordersKey());
        if (cached) {
          this._hasView = true;
          this.setData(Object.assign({}, cached, { loading: false, error: '', detail: null }));
        }
      } catch (e) { /* 快照异常不影响正常加载 */ }
    }, 30);
  },
  onShow() {
    tabbar.setActive(this, 'orders');
    if (this.data.detail) tabbar.setHidden(this, true);
    this.loadOrders();
  },
  onPullDownRefresh() {
    this.loadOrders().then(() => { if (wx.stopPullDownRefresh) wx.stopPullDownRefresh(); });
  },
  onReachBottom() {
    const c = this.selectComponent('#ecReco');
    if (c && c.loadMore) c.loadMore();
  },
  loadOrders() {
    if (this._loadingP) return this._loadingP;
    // 有旧快照/已渲染内容时不再整页显示“正在加载”，只后台静默刷新最新状态
    this.setData({ loading: !this._hasView && this.data.allOrders.length === 0, error: '' });
    this._loadingP = (async () => {
      try {
        const res = await API.orders();
        const list = Array.isArray(res) ? res : (Array.isArray(res && res.items) ? res.items : []);
        const all = list.map(orderView);
        const tab = this.data.activeTab || '全部';
        this.setData({ allOrders: all, orders: this.filterByTab(all, tab), loading: false, isEmployee: API.isEmployee() });
        this._hasView = true;
        pageCache.set(ordersKey(), { activeTab: tab, tabs: this.data.tabs, orders: this.data.orders, allOrders: all });
      } catch (e) {
        this.setData({ loading: false, error: this._hasView ? '' : friendlyErr(e, '订单加载失败，请稍后重试') });
      } finally {
        this._loadingP = null;
      }
    })();
    return this._loadingP;
  },
  retry() { this.loadOrders(); },
  async openDetail(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    try {
      const o = await API.order(id);
      const v = orderView(o);
      v.timeline = (o.timeline || []).map((t, idx) => ({
        id: 'tl_' + idx,
        label: t.label || t.status || '',
        note: t.note || '',
        timeText: fmtTime(t.at)
      }));
      v.refundReason = o.refundReason || '';
      this.setData({ detail: v });
      // 自定义 tabBar 原生层级高于页面弹层，打开订单详情时隐藏，避免遮挡底部关闭按钮
      tabbar.setHidden(this, true);
    } catch (err) {
      wx.showToast({ title: friendlyErr(err, '订单详情加载失败，请稍后重试'), icon: 'none' });
    }
  },
  closeDetail() { this.setData({ detail: null }); tabbar.setHidden(this, false); },
  openOriginalPage() {
    const d = this.data.detail;
    if (!d) return;
    if (d.activityId) {
      nav.push('/pages/activity/activity?id=' + encodeURIComponent(d.activityId));
      return;
    }
    if (d.productId) {
      nav.push('/pages/product/product?id=' + encodeURIComponent(d.productId));
      return;
    }
    wx.showToast({ title: '原商品页面已失效', icon: 'none' });
  },
  goHome() { nav.push('/pages/index/index'); },
  goMine() { nav.push('/pages/mine/mine'); },
  onShareAppMessage() { return share.friend(this, { title: '算利聚合 · 订单返利随时查' }); },
  onShareTimeline() { return share.timeline(this, { title: '算利聚合 · 订单返利随时查' }); }
});
