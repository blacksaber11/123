const catalog = require('../../utils/catalog');
const API = require('../../utils/api');
const location = require('../../utils/location');

// 搜索结果分页渲染：每次只 setData 一页，滚动到底部继续向后端要下一页
const PAGE_SIZE = 20;
const STORE_PAGE = 8;
const PRICE_BANDS = ['不限', '0-20元', '20-50元', '50-100元', '100元以上'];
const PRICE_RANGE = { '0-20元': [0, 20], '20-50元': [20, 50], '50-100元': [50, 100], '100元以上': [100, ''] };
const SORT_OPTIONS = ['综合', '销量', '价格', '金豆'];

// 搜索分类：先选类别再搜索，只查对应场景，缩小查询范围、降低服务端压力（默认团购）
const SEARCH_TABS = [
  { key: 'groupbuy', label: '团购' },
  { key: 'waimai', label: '外卖' },
  { key: 'ec', label: '电商' }
];
const TAB_IDLE_TITLE = {
  groupbuy: '美团本地生活 · 团购精选',
  waimai: '美团外卖 · 附近精选',
  ec: '电商好物 · 精选'
};

// 未搜索时的分类精选列表：目录未更新时复用，避免每次进搜索页都重排
let idleCache = null;

function inPriceBand(p, band) {
  const v = Number(p && p.price) || 0;
  if (band === '0-20元') return v <= 20;
  if (band === '20-50元') return v > 20 && v <= 50;
  if (band === '50-100元') return v > 50 && v <= 100;
  if (band === '100元以上') return v > 100;
  return true;
}

// 搜索匹配度打分：与服务端同一套类京东/淘宝模糊搜索逻辑（分词 + 别名/拼音纠错 + 同义词 + 错字容错 + 多词 AND）
function matchScore(p, kw) {
  return catalog.searchScore(p, kw);
}

function relevanceCmp(a, b, kw) {
  const ta = matchScore(a, kw);
  const tb = matchScore(b, kw);
  if (ta !== tb) return tb - ta;
  const ra = Number(a.commissionRate) || 0;
  const rb = Number(b.commissionRate) || 0;
  if (ra !== rb) return rb - ra;
  const ca = Number(a.commissionCents) || 0;
  const cb = Number(b.commissionCents) || 0;
  if (ca !== cb) return cb - ca;
  const ba = catalog.beansScore(a);
  const bb = catalog.beansScore(b);
  if (ba !== bb) return bb - ba;
  return catalog.soldNumber(b.sold) - catalog.soldNumber(a.sold);
}

// 历史搜索记录：类京东搜索框，保留最近 10 条、页面展示 6 条
const HISTORY_KEY = 'cps_search_history_v1';
const HISTORY_MAX = 10;
const HISTORY_SHOW = 6;
function readHistory() {
  try {
    const raw = wx.getStorageSync(HISTORY_KEY);
    return Array.isArray(raw) ? raw.filter(x => typeof x === 'string' && x.trim()).slice(0, HISTORY_MAX) : [];
  } catch (e) { return []; }
}
function writeHistory(list) {
  try { wx.setStorageSync(HISTORY_KEY, (list || []).slice(0, HISTORY_MAX)); } catch (e) { /* 忽略存储异常 */ }
}

// 同匹配度下按佣金比例高 → 佣金金额高 → 金豆高 → 销量高
function sortByRelevance(list, kw) {
  return (list || []).slice().sort((a, b) => relevanceCmp(a, b, kw));
}

// 搜索范围确定后按从近到远排序：有距离的在前按距离升序，无距离的保持相关度顺序排后
function sortByDistanceRelevance(list, kw) {
  return (list || []).slice().sort((a, b) => {
    const da = Number(a && a.distanceKm);
    const db = Number(b && b.distanceKm);
    const ha = !!(a && a.distanceKm !== null && a.distanceKm !== undefined && Number.isFinite(da));
    const hb = !!(b && b.distanceKm !== null && b.distanceKm !== undefined && Number.isFinite(db));
    if (ha && hb && da !== db) return da - db;
    if (ha !== hb) return ha ? -1 : 1;
    return relevanceCmp(a, b, kw);
  });
}

function cardView(p) {
  const v = Number(p.price) || 0;
  const subBits = [p.storeName, p.rating ? '★ ' + p.rating : '', p.distanceText].filter(Boolean);
  return {
    id: p.id, title: p.title, spec: p.spec, platform: p.platform, emoji: p.emoji, bg: p.bg,
    imageUrl: p.imageUrl || '', subText: subBits.join(' · ') || p.spec,
    price: v.toFixed(v % 1 === 0 ? 0 : 1),
    origPrice: (Number(p.origPrice) || v).toFixed(1),
    tags: (p.tags || []).filter(t => t !== '直连同步' && t !== '同步' && t !== '实时数据').slice(0, 2),
    beansText: catalog.beanBadgeText(p),
    shareText: catalog.shareBadgeText(p)
  };
}

/* ===== 无结果兜底：同类 / 附近推荐（排除原关键词命中品牌，带城市/距离标签） ===== */
function fmtDist(p) {
  if (p && p.distanceText) return p.distanceText;
  const d = Number(p && p.distanceKm);
  if (!Number.isFinite(d) || p.distanceKm == null) return '';
  return d < 1 ? Math.max(1, Math.round(d * 1000)) + 'm' : d.toFixed(1) + 'km';
}
function nearbyCardView(p, label) {
  const v = cardView(p);
  const rec = p.recommendation || null;
  const city = (rec && rec.city) || p.city || '';
  const distText = (rec && rec.distanceText) || fmtDist(p);
  const recLabel = (rec && rec.label) || label || '';
  const bits = [recLabel, city ? city + '有售' : '', distText].filter(Boolean);
  const tagText = bits.filter((t, i) => bits.indexOf(t) === i).join(' · ');
  return Object.assign(v, { cityText: city, distText, recLabel, tagText });
}
function normKw(kw) { return String(kw || '').trim().toLowerCase(); }
/** 排除原关键词命中的品牌/门店（如搜“肯德基”不再只推肯德基）；若全部命中则放宽为仅排除品牌字段命中 */
function filterOutKeywordBrands(items, kw) {
  const k = normKw(kw);
  if (!k) return items;
  const brandHit = p => {
    const fields = [p && p.brand, p && p.storeName, p && p.hotelName, p && p.shopName, p && p.name].filter(Boolean);
    return fields.some(f => String(f).toLowerCase().indexOf(k) >= 0);
  };
  const titleHit = p => String((p && p.title) || '').toLowerCase().indexOf(k) >= 0;
  const strict = items.filter(p => !brandHit(p) && !titleHit(p));
  if (strict.length) return strict;
  // 严格模式为空时放宽到只排除品牌/门店字段命中，但绝不返回原关键词命中品牌本身
  return items.filter(p => !brandHit(p));
}

Page({
  data: {
    kw: '',
    history: [],
    tabs: SEARCH_TABS,
    tabIndex: 0,
    scene: 'groupbuy',
    tabLabel: SEARCH_TABS[0].label,
    idleTitle: TAB_IDLE_TITLE.groupbuy,
    searched: false,
    searching: false,
    storeMode: true,
    stores: [],
    storeTotal: 0,
    results: [],
    resultTotal: 0,
    hasMore: false,
    platforms: ['全部'],
    platform: '全部',
    platformIndex: 0,
    priceBands: PRICE_BANDS,
    priceBand: '不限',
    priceIndex: 0,
    sortOptions: SORT_OPTIONS,
    sort: '综合',
    sortIndex: 0,
    loading: true,
    // 上拉加载更多动画：触底再上滑时列表回弹一下 + 文案变旋转圆圈
    loadingMore: false,
    bounce: false,
    isEmployee: false,
    activityId: '',
    activityTitle: '',
    // 未搜索时：美团本地生活团购（避免下方空白）
    idleList: [],
    idleStores: [],
    idleStoreTotal: 0,
    idleTotal: 0,
    // 全部结果展示后：底部“猜你喜欢”的轮换起点
    recoSeed: 0,
    recoExcludeIds: '',
    fuzzyHint: '',
    nearbyList: [],
    nearbyTitle: '',
    nearbySub: ''
  },
  async onShow() {
    this._maybeResetOnHome();
    try { await catalog.load(false); } catch (e) { /* 网络异常时用已有缓存 / 空态兜底 */ }
    const emp = API.isEmployee();
    this.setData({ loading: false, isEmployee: emp, history: readHistory().slice(0, HISTORY_SHOW), sortOptions: emp ? SORT_OPTIONS.filter(s => s !== '金豆') : SORT_OPTIONS });
    if (this.data.searched && this.data.kw) {
      // 兜底推荐态不重复发起搜索，保留用户已选的平台/价格/排序
      if ((!this._items || !this._items.length) && !this._fallbackMode) this.doSearch(this.data.kw);
      return;
    }
    this.buildIdle();
  },
  /** 从主页重新进入搜索页时，清空上次搜索词、品类与搜索结果，需重新输入、重新选择 */
  _maybeResetOnHome() {
    const app = getApp();
    const seq = (app && app.globalData && app.globalData.homeSeq) || 0;
    if (this._homeSeq === seq) return;
    this._homeSeq = seq;
    const d = this.data;
    if (!d.searched && !d.kw && d.tabIndex === 0 && d.scene === 'groupbuy') return;
    this._searchToken = (this._searchToken || 0) + 1;
    this._clearLiveRefresh();
    if (this._bounceTimer) { clearTimeout(this._bounceTimer); this._bounceTimer = null; }
    if (catalog.clearRemoteSearch) catalog.clearRemoteSearch();
    this._items = [];
    this._views = [];
    this._resultAll = [];
    this._localAll = [];
    this._idleAll = null;
    this._idleShown = 0;
    this._idleStoreAll = null;
    this._idleStoreShown = 0;
    this._total = 0;
    this._page = 0;
    this._hasMore = false;
    this._serverMode = false;
    this._fallbackMode = false;
    this._fallbackRaw = [];
    this._fallbackMeta = null;
    this._fuzzy = false;
    this._fetching = false;
    this._collectPlatforms = false;
    this._platformOptions = ['全部'];
    this._liveRefreshCount = 0;
    this.setData({
      kw: '',
      searched: false,
      searching: false,
      storeMode: true,
      stores: [],
      storeTotal: 0,
      results: [],
      resultTotal: 0,
      hasMore: false,
      tabIndex: 0,
      scene: SEARCH_TABS[0].key,
      tabLabel: SEARCH_TABS[0].label,
      idleTitle: TAB_IDLE_TITLE[SEARCH_TABS[0].key],
      idleList: [],
      idleStores: [],
      idleStoreTotal: 0,
      idleTotal: 0,
      platforms: ['全部'],
      platform: '全部',
      platformIndex: 0,
      priceBand: '不限',
      priceIndex: 0,
      sort: '综合',
      sortIndex: 0,
      fuzzyHint: '',
      activityId: '',
      activityTitle: '',
      loadingMore: false,
      bounce: false,
      nearbyList: [],
      nearbyTitle: '',
      nearbySub: ''
    });
  },
  onInput(e) { this.setData({ kw: e.detail.value || '' }); },
  onConfirm() { this.doSearch(this.data.kw); },
  /** 保存历史搜索：去重、最近优先，最多保留 10 条、页面展示 6 条 */
  saveHistory(raw) {
    const kw = String(raw || '').trim();
    if (!kw) return;
    const key = kw.toLowerCase();
    const list = readHistory().filter(x => String(x).toLowerCase() !== key);
    list.unshift(kw);
    writeHistory(list);
    this.setData({ history: list.slice(0, HISTORY_SHOW) });
  },
  tapHistory(e) {
    const kw = e.currentTarget.dataset.kw || '';
    if (!kw) return;
    this.setData({ kw });
    this.doSearch(kw);
  },
  clearHistory() {
    if (!this.data.history.length) return;
    wx.showModal({
      title: '清空历史搜索',
      content: '确定清空全部历史搜索记录吗？',
      confirmText: '清空',
      confirmColor: '#E8430C',
      success: (res) => {
        if (!res.confirm) return;
        writeHistory([]);
        this.setData({ history: [] });
      }
    });
  },
  /** 切换搜索分类：团购 / 外卖 / 电商，只查当前分类，缩小搜索范围 */
  tapTab(e) {
    const idx = Number(e.currentTarget.dataset.idx) || 0;
    const tab = SEARCH_TABS[idx] || SEARCH_TABS[0];
    if (tab.key === this.data.scene) return;
    this._idleAll = null;
    this._idleShown = 0;
    this._idleStoreAll = null;
    this._idleStoreShown = 0;
    this.setData({
      tabIndex: idx,
      scene: tab.key,
      storeMode: tab.key !== 'ec',
      stores: [],
      storeTotal: 0,
      tabLabel: tab.label,
      idleTitle: TAB_IDLE_TITLE[tab.key] || TAB_IDLE_TITLE.groupbuy,
      idleList: [],
      idleStores: [],
      idleStoreTotal: 0,
      idleTotal: 0
    }, () => {
      if (this.data.searched && String(this.data.kw || '').trim()) this.doSearch(this.data.kw);
      else this.buildIdle();
    });
  },
  /** 本地生活 / 外卖：先按门店聚合，套餐可在卡片内横滑预览 */
  isStoreScene(scene) {
    const s = scene || this.data.scene || 'groupbuy';
    return s === 'groupbuy' || s === 'waimai';
  },
  buildStoreViews(list, scene) {
    const stores = catalog.wmStores(list || [], { scene: scene || this.data.scene || 'groupbuy', seed: this.data.recoSeed || 1, noSort: true });
    return stores.map((s, i) => Object.assign({}, s, { rid: 'store_' + i }));
  },
  /** 未搜索时的默认内容：当前分类的精选列表；本地生活/外卖按门店展示 */
  buildIdle() {
    if (this._idleAll) return;
    const scene = this.data.scene || 'groupbuy';
    const updatedAt = catalog.getState().updatedAt;
    const cacheKey = scene + '|' + updatedAt;
    let ranked;
    if (idleCache && idleCache.key === cacheKey) {
      ranked = idleCache.ranked;
    } else {
      let all = catalog.searchProducts('', scene);
      if (scene === 'groupbuy') all = all.filter(p => p.platform === '美团');
      const seed = this._idleSeed || (this._idleSeed = Math.floor(Math.random() * 997) + 1);
      const base = catalog.dedupeOffersExact(all);
      // 本地生活分类精选复用统一本地排序（3km 内 → 60~120 元档 → 用户习惯 → 稳定打散）；电商保持价值排序
      ranked = catalog.diversifyByStore(scene === 'ec' ? catalog.rankByValue(base, { seed }) : catalog.sortLocalList(base, { seed }));
      idleCache = { key: cacheKey, ranked };
    }
    this._idleAll = ranked;
    this._idleShown = Math.min(PAGE_SIZE, ranked.length);
    if (this.isStoreScene(scene)) {
      const stores = this.buildStoreViews(ranked, scene);
      this._idleStoreAll = stores;
      this._idleStoreShown = Math.min(STORE_PAGE, stores.length);
      this.setData({
        storeMode: true,
        idleStores: stores.slice(0, STORE_PAGE),
        idleStoreTotal: stores.length,
        idleList: [],
        idleTotal: ranked.length
      });
      return;
    }
    this.setData({
      storeMode: false,
      idleStores: [],
      idleStoreTotal: 0,
      idleList: ranked.slice(0, PAGE_SIZE).map(cardView),
      idleTotal: ranked.length
    });
  },
  loadMoreIdle() {
    if (this.isStoreScene()) {
      const allStores = this._idleStoreAll || [];
      const shown = this._idleStoreShown || 0;
      if (shown >= allStores.length) return;
      const next = allStores.slice(shown, shown + STORE_PAGE);
      const patch = {};
      next.forEach((item, i) => { patch['idleStores[' + (shown + i) + ']'] = item; });
      this._idleStoreShown = shown + next.length;
      this.setData(patch);
      return;
    }
    const all = this._idleAll || [];
    const shown = this._idleShown || 0;
    if (shown >= all.length) return;
    const next = all.slice(shown, shown + PAGE_SIZE).map(cardView);
    const patch = {};
    next.forEach((item, i) => { patch['idleList[' + (shown + i) + ']'] = item; });
    this._idleShown = shown + next.length;
    this.setData(patch);
  },
  /** 本地同场景兜底候选（排除原关键词命中品牌，优先同品类），只取当前分类场景真实数据 */
  _buildLocalNearby(kw, scene, platformOpt) {
    const localHits = catalog.searchProducts(kw, scene);
    const localIds = {};
    localHits.forEach(p => { localIds[p.id] = 1; });
    const categoryOf = p => catalog.merchantCategory ? catalog.merchantCategory(p, scene) : (p.category || '');
    const matchedCategories = Array.from(new Set(localHits.map(categoryOf).filter(Boolean)));
    let candidates = catalog.searchProducts('', scene).filter(p => !localIds[p.id]);
    const plat = platformOpt !== undefined ? platformOpt : this.data.platform;
    if (plat && plat !== '全部') candidates = candidates.filter(p => p.platform === plat);
    candidates = filterOutKeywordBrands(candidates, kw);
    const sameCat = matchedCategories.length ? candidates.filter(p => matchedCategories.indexOf(categoryOf(p)) >= 0) : [];
    const pool = sameCat.length ? sameCat : candidates;
    const label = sameCat.length ? '同类推荐' : '附近推荐';
    let ranked;
    if (scene === 'ec') {
      ranked = sortByRelevance(pool, kw);
    } else {
      const seed = this._idleSeed || (this._idleSeed = Math.floor(Math.random() * 997) + 1);
      ranked = catalog.diversifyByStore(catalog.sortLocalList(catalog.dedupeOffersExact(pool), { seed }));
    }
    return {
      list: ranked.slice(0, PAGE_SIZE).map(p => nearbyCardView(p, label)),
      label,
      title: (this.data.tabLabel || '搜索') + ' · ' + label,
      sub: label === '同类推荐' ? '同品类 · 附近可下单' : '附近可下单'
    };
  },
  /** 服务端兜底类型 → 展示标题/副标题（同类推荐 / 附近推荐） */
  _fallbackMetaOf(res, items, fbObj) {
    const prefix = this.data.tabLabel || '搜索';
    let label = '';
    let tail = '';
    let sub = '';
    if (fbObj && fbObj.type === 'same_category') {
      label = '同类推荐'; tail = '同类推荐'; sub = '同品类 · 附近可下单';
    } else if (fbObj && fbObj.type === 'nearby_city') {
      label = '附近推荐'; tail = '附近推荐';
      const cities = Array.isArray(fbObj.cities) ? fbObj.cities.map(String).filter(Boolean) : [];
      sub = cities.length ? ('附近城市：' + cities.slice(0, 3).join(' / ')) : '附近城市可下单';
    } else {
      const recLabel = items.map(p => p.recommendation && p.recommendation.label).filter(Boolean)[0] || '';
      if (/同类|同品类/.test(recLabel)) { label = '同类推荐'; tail = '同类推荐'; sub = '同品类 · 附近可下单'; }
      else { label = '附近推荐'; tail = '附近推荐'; sub = '附近可下单'; }
    }
    if (fbObj && fbObj.category) sub = (sub ? sub + ' · ' : '') + '品类：' + fbObj.category;
    return { label, title: prefix + ' · ' + tail, sub };
  },
  /** 服务端兜底候选：按平台 / 价格 / 排序筛选后展示，不混入原搜索品牌 */
  renderFallbackNearby() {
    let list = (this._fallbackRaw || []).slice();
    const platform = this.data.platform;
    if (platform && platform !== '全部') list = list.filter(p => p.platform === platform);
    const band = this.data.priceBand;
    if (band !== '不限') list = list.filter(p => inPriceBand(p, band));
    const sort = this.data.sort;
    if (sort === '销量') list.sort((a, b) => catalog.soldNumber(b.sold) - catalog.soldNumber(a.sold));
    else if (sort === '价格') list.sort((a, b) => (Number(a.price) || 0) - (Number(b.price) || 0));
    else if (sort === '金豆') list.sort((a, b) => catalog.beansScore(b) - catalog.beansScore(a));
    // 综合排序保留服务端候选顺序（附近/同品类优先），不重新打乱
    const label = this._fallbackMeta ? this._fallbackMeta.label : '推荐';
    const views = list.map(p => nearbyCardView(p, label));
    this._views = [];
    this._resultAll = [];
    this.setData({
      storeMode: this.isStoreScene(), stores: [], storeTotal: 0,
      results: [], resultTotal: 0, hasMore: false, fuzzyHint: '',
      nearbyList: views,
      nearbyTitle: this._fallbackMeta ? this._fallbackMeta.title : ('搜索 · 附近推荐'),
      nearbySub: this._fallbackMeta ? this._fallbackMeta.sub : ''
    });
  },
  /** 按当前平台 / 价格 / 排序条件刷新已加载的搜索结果 */
  applyFilters() {
    if (this._fallbackMode) {
      this._items = [];
      this.renderFallbackNearby();
      return;
    }
    let list = (this._items || []).slice();
    const platform = this.data.platform;
    if (platform && platform !== '全部') list = list.filter(p => p.platform === platform);
    const band = this.data.priceBand;
    if (band !== '不限') list = list.filter(p => inPriceBand(p, band));
    const sort = this.data.sort;
    if (sort === '销量') {
      list = list.slice().sort((a, b) => catalog.soldNumber(b.sold) - catalog.soldNumber(a.sold));
    } else if (sort === '价格') {
      list = list.slice().sort((a, b) => (Number(a.price) || 0) - (Number(b.price) || 0));
    } else if (sort === '金豆') {
      list = list.slice().sort((a, b) => catalog.beansScore(b) - catalog.beansScore(a));
    } else if (!this._serverMode) {
      // 本地兜底：本地生活类先按距离从近到远，同距离再按关键词匹配度/返利；电商类不按距离
      list = this.data.scene === 'ec' ? sortByRelevance(list, this.data.kw) : sortByDistanceRelevance(list, this.data.kw);
    }
    this.renderResults(list);
  },
  renderResults(list) {
    const views = list.map(cardView);
    this._views = views;
    this._resultAll = views;
    const storeMode = this.isStoreScene();
    const stores = storeMode ? this.buildStoreViews(list) : [];
    // 无结果时给出本地同类/附近推荐（排除原关键词命中品牌），避免空白
    let nearbyList = [];
    let nearbyTitle = '';
    let nearbySub = '';
    if (!views.length) {
      const nb = this._buildLocalNearby(this.data.kw, this.data.scene);
      nearbyList = nb.list;
      nearbyTitle = nb.title;
      nearbySub = nb.sub;
    }
    // 底部猜你喜欢排除已展示商品：只补当前分类/品类的其他商品
    const recoEx = views.slice(0, 60).map(v => v.id).filter(Boolean);
    if (!views.length) (nearbyList || []).slice(0, 60).forEach(v => { if (v && v.id) recoEx.push(String(v.id)); });
    this.setData({
      storeMode,
      stores,
      storeTotal: stores.length,
      results: storeMode ? [] : views,
      resultTotal: Math.max(Number(this._total) || 0, views.length),
      hasMore: !!this._hasMore,
      fuzzyHint: this._fuzzy ? '已为你智能匹配相关结果（支持错别字纠正、拼音首字母和同义词）' : '',
      nearbyList, nearbyTitle, nearbySub,
      recoExcludeIds: recoEx.join(',')
    });
  },
  _clearLiveRefresh() {
    if (this._liveTimer) { clearTimeout(this._liveTimer); this._liveTimer = null; }
  },
  /** 服务端标记实时检索仍在后台进行时，稍后静默刷新一次，把新检索到的商品补上 */
  scheduleLiveRefresh(token) {
    this._clearLiveRefresh();
    if ((this._liveRefreshCount || 0) >= 2) return;
    this._liveRefreshCount = (this._liveRefreshCount || 0) + 1;
    this._liveTimer = setTimeout(() => {
      this._liveTimer = null;
      if (token !== this._searchToken) return;
      this.fetchServer(1, true, { silent: true });
    }, 1200);
  },
  /** 后端全品类搜索：支持跨场景跨平台分页，默认按匹配度 + 佣金排序 */
  async fetchServer(page, reset, opts) {
    const kw = String(this.data.kw || '').trim();
    if (!kw) return;
    if (!reset && this._fetching) return;
    const silent = !!(opts && opts.silent);
    if (reset) this._searchToken = (this._searchToken || 0) + 1;
    const token = this._searchToken;
    this._fetching = true;
    if (reset && !silent) this.setData({ searching: true });
    try {
      const loc = location.cached() || location.current();
      const range = PRICE_RANGE[this.data.priceBand] || [];
      const platform = this.data.platform && this.data.platform !== '全部' ? this.data.platform : '';
      const res = await API.searchAll({
        q: kw, page, pageSize: PAGE_SIZE, sort: 'relevance', platform,
        scene: this.data.scene || 'groupbuy',
        priceMin: range.length ? range[0] : '',
        priceMax: range.length ? range[1] : '',
        loc
      });
      if (token !== this._searchToken) return;
      const rawItems = (res && Array.isArray(res.items) ? res.items : []);
      const items = rawItems.map(p => catalog.normalizeProduct(p)).filter(Boolean);
      const fbObj = res && res.fallback && typeof res.fallback === 'object' ? res.fallback : null;
      const isRecoFallback = !!(res && (res.recommendationFallback === true || (fbObj && fbObj.type) || (items.length && items.every(p => p.recommendation))));
      if (reset) {
        if (isRecoFallback) {
          // 服务端返回同类 / 附近兜底候选：作为推荐列表展示，排除原关键词命中品牌
          const candidates = filterOutKeywordBrands(items, kw);
          if (!candidates.length) {
            // 兜底候选全部是原关键词命中品牌：退出兜底态，交给本地同类/附近推荐（同样排除命中品牌）
            this._fallbackMode = false;
            this._fallbackRaw = [];
            this._fallbackMeta = null;
            this._items = [];
            this._total = 0;
            this._page = 1;
            this._hasMore = false;
            this._serverMode = true;
            this._fuzzy = false;
            this.applyFilters();
            return;
          }
          this._items = [];
          this._total = 0;
          this._page = 1;
          this._hasMore = false;
          this._serverMode = true;
          this._fallbackMode = true;
          this._fallbackRaw = candidates;
          this._fallbackMeta = this._fallbackMetaOf(res, candidates, fbObj);
          this._fuzzy = false;
          if (this._collectPlatforms) {
            const localNames = catalog.platformsFromProducts(catalog.searchProducts(kw, this.data.scene || 'groupbuy'));
            const netNames = catalog.platformsFromProducts(items);
            const names = Array.from(new Set(netNames.concat(localNames)));
            this._platformOptions = ['全部'].concat(names);
            this.setData({
              platforms: this._platformOptions,
              platformIndex: Math.max(0, this._platformOptions.indexOf(this.data.platform || '全部'))
            });
          }
          this.applyFilters();
          return;
        }
        // 非兜底正常结果：退出兜底态
        this._fallbackMode = false;
        this._fallbackRaw = [];
        this._fallbackMeta = null;
        // 服务端暂未命中但本地已有相近结果时保留本地展示，避免已出现的商品被清空
        const useLocal = !items.length && Array.isArray(this._localAll) && this._localAll.length > 0;
        this._items = useLocal ? this._localAll.slice() : items;
        this._total = useLocal ? this._items.length : (Number(res && res.total) || items.length);
        this._page = 1;
        this._hasMore = !useLocal && items.length < this._total && items.length > 0;
        this._serverMode = !useLocal;
        this._fuzzy = !useLocal && !!(res && res.fuzzy);
        if (this._collectPlatforms) {
          const localNames = catalog.platformsFromProducts(catalog.searchProducts(kw, this.data.scene || 'groupbuy'));
          const netNames = catalog.platformsFromProducts(items);
          const names = Array.from(new Set(netNames.concat(localNames)));
          this._platformOptions = ['全部'].concat(names);
          this.setData({
            platforms: this._platformOptions,
            platformIndex: Math.max(0, this._platformOptions.indexOf(this.data.platform || '全部'))
          });
        }
        this.applyFilters();
        if (res && res.livePending && !silent) this.scheduleLiveRefresh(token);
      } else if (items.length && !this._fallbackMode) {
        const before = (this._views || []).length;
        this._items = (this._items || []).concat(items);
        this._page = page;
        this._total = Math.max(Number(this._total) || 0, this._items.length);
        this._hasMore = this._items.length < this._total;
        if (this.data.sort === '综合' && !this.isStoreScene()) {
          // 综合排序沿用后端顺序，直接追加渲染，避免已滚动内容跳动
          const newViews = items.map(cardView);
          this._views = (this._views || []).concat(newViews);
          this._resultAll = this._views;
          const patch = {};
          newViews.forEach((item, i) => { patch['results[' + (before + i) + ']'] = item; });
          this.setData(Object.assign(patch, { resultTotal: this._total, hasMore: this._hasMore }));
        } else {
          this.applyFilters();
        }
      } else {
        this._hasMore = false;
        this.setData({ hasMore: false, resultTotal: this._total || (this._items || []).length });
      }
    } catch (e) {
      if (token !== this._searchToken) return;
      if (reset) {
        // 网络异常兜底：使用已缓存目录做当前分类的本地搜索（不含淘宝）
        const scene = this.data.scene || 'groupbuy';
        const localRaw = catalog.searchProducts(kw, scene);
        const local = scene === 'ec' ? sortByRelevance(localRaw, kw) : sortByDistanceRelevance(localRaw, kw);
        this._items = local;
        this._total = local.length;
        this._page = 1;
        this._hasMore = false;
        this._serverMode = false;
        this._fuzzy = false;
        const names = catalog.platformsFromProducts(local);
        this._platformOptions = ['全部'].concat(names);
        this.setData({ platforms: this._platformOptions, platformIndex: 0 });
        this.applyFilters();
      } else {
        wx.showToast({ title: '加载更多失败，请稍后重试', icon: 'none' });
      }
    } finally {
      if (token === this._searchToken) {
        this._fetching = false;
        if (reset && !silent) this.setData({ searching: false });
      }
    }
  },
  doSearch(raw) {
    const kw = String(raw || '').trim();
    if (!kw) { wx.showToast({ title: '请输入关键词', icon: 'none' }); return; }
    // 粘贴的是商品链接 / 淘口令时，直接进入“查返利”识别有没有返利
    if (/https?:\/\/\S+|(?:taobao\.com|tmall\.com|m\.tb\.cn|e\.tb\.cn|jd\.com|3\.cn|meituan\.com|dianping\.com|dpurl\.cn|yangkeduo\.com|pinduoduo\.com)\b|￥[A-Za-z0-9]{8,}￥/i.test(kw)) {
      wx.navigateTo({ url: '/pages/rebate/rebate?text=' + encodeURIComponent(kw) });
      return;
    }
    this.saveHistory(kw);
    const act = (catalog.getState().activities || []).filter(a => catalog.activityHasLink(a))[0] || null;
    // 每次搜索换一个推荐起点，底部“猜你喜欢”不重复
    let recoSeed = Math.floor(Math.random() * 997) + 1;
    if (recoSeed === this.data.recoSeed) recoSeed = (recoSeed % 997) + 1;
    // 先用本地已缓存目录立即出第一屏结果（毫秒级），服务端全量结果返回后再无缝替换；只搜当前分类
    const scene = this.data.scene || 'groupbuy';
    const localRaw = catalog.searchProducts(kw, scene);
    const local = scene === 'ec' ? sortByRelevance(localRaw, kw) : sortByDistanceRelevance(localRaw, kw);
    const localViews = local.slice(0, PAGE_SIZE).map(cardView);
    const localStoreMode = this.isStoreScene(scene);
    const localStores = localStoreMode ? this.buildStoreViews(local, scene) : [];
    this._items = local.slice();
    this._views = localViews;
    this._resultAll = localViews;
    this._total = local.length;
    this._page = 1;
    this._hasMore = local.length > PAGE_SIZE;
    this._localAll = local;
    // 无搜索命中时先用本地同场景、同品类候选兜底（排除关键词命中品牌），服务端返回 recommendationFallback 后会替换
    const localNb = local.length ? null : this._buildLocalNearby(kw, scene, '全部');
    this._collectPlatforms = true;
    this._fallbackMode = false;
    this._fallbackRaw = [];
    this._fallbackMeta = null;
    this._fuzzy = false;
    this._serverMode = false;
    this._platformOptions = ['全部'];
    this._liveRefreshCount = 0;
    this._clearLiveRefresh();
    this.setData({
      kw,
      searched: true,
      searching: true,
      storeMode: localStoreMode,
      stores: localStores,
      storeTotal: localStores.length,
      results: localStoreMode ? [] : localViews,
      resultTotal: local.length,
      hasMore: local.length > PAGE_SIZE,
      platforms: ['全部'],
      platform: '全部',
      platformIndex: 0,
      priceBand: '不限',
      priceIndex: 0,
      sort: '综合',
      sortIndex: 0,
      recoSeed,
      fuzzyHint: '',
      loadingMore: false,
      activityId: act ? act.id : '',
      activityTitle: act ? act.title : '',
      nearbyList: localNb ? localNb.list : [],
      nearbyTitle: localNb ? localNb.title : '',
      nearbySub: localNb ? localNb.sub : ''
    }, () => { this.fetchServer(1, true); });
  },
  onPlatformPick(e) {
    const idx = Number(e.detail.value) || 0;
    const platform = this._platformOptions[idx] || '全部';
    this._collectPlatforms = false;
    this.setData({ platform, platformIndex: idx }, () => {
      // 兜底推荐候选在本地按所选平台筛选，不重新请求服务端导致推荐丢失
      if (this._serverMode && !this._fallbackMode) this.fetchServer(1, true);
      else this.applyFilters();
    });
  },
  onPricePick(e) {
    const idx = Number(e.detail.value) || 0;
    this._collectPlatforms = false;
    this.setData({ priceBand: PRICE_BANDS[idx] || '不限', priceIndex: idx }, () => {
      if (this._serverMode && !this._fallbackMode) this.fetchServer(1, true);
      else this.applyFilters();
    });
  },
  onSortPick(e) {
    const idx = Number(e.detail.value) || 0;
    const sort = SORT_OPTIONS[idx] || '综合';
    this._collectPlatforms = false;
    this.setData({ sort, sortIndex: idx }, () => {
      if (sort === '综合' && this._serverMode && !this._fallbackMode) this.fetchServer(1, true);
      else this.applyFilters();
    });
  },
  triggerBounce() {
    if (this._bounceTimer) clearTimeout(this._bounceTimer);
    this.setData({ bounce: true });
    this._bounceTimer = setTimeout(() => {
      this._bounceTimer = null;
      this.setData({ bounce: false });
    }, 480);
  },
  async loadMoreServerAnimated() {
    if (!this._hasMore || this._fetching) return;
    this.triggerBounce();
    this.setData({ loadingMore: true });
    try {
      await this.fetchServer((this._page || 1) + 1, false);
    } finally {
      this.setData({ loadingMore: false });
    }
  },
  loadMoreIdleAnimated() {
    const storeMode = this.isStoreScene();
    const allLen = storeMode ? (this._idleStoreAll || []).length : (this._idleAll || []).length;
    const shown = storeMode ? (this._idleStoreShown || 0) : (this._idleShown || 0);
    if (shown >= allLen || this._idleLoading) return;
    this._idleLoading = true;
    this.triggerBounce();
    this.setData({ loadingMore: true });
    setTimeout(() => {
      this._idleLoading = false;
      this.loadMoreIdle();
      this.setData({ loadingMore: false });
    }, 260);
  },
  onReachBottom() {
    if (!this.data.searched) { this.loadMoreIdleAnimated(); return; }
    if (this._hasMore && !this._fetching) {
      this.loadMoreServerAnimated();
      return;
    }
    // 本地生活/外卖门店分组后继续加载下一页时，由服务端继续补充门店
    // 全部结果已展示：继续加载底部“猜你喜欢”
    const reco = this.selectComponent('#reco');
    if (reco) reco.loadMore();
  },
  onPullDownRefresh() {
    if (this.data.searched) this.doSearch(this.data.kw);
    else { this._idleAll = null; this._idleStoreAll = null; this._idleStoreShown = 0; this.buildIdle(); }
    wx.stopPullDownRefresh();
  },
  openProduct(e) {
    const id = e.currentTarget.dataset.id;
    if (id) wx.navigateTo({ url: '/pages/product/product?id=' + encodeURIComponent(id) });
  },
  /* 门店卡片：先进入门店页查看店内全部套餐，再点套餐进入套餐详情 */
  openStore(e) {
    const st = (e && e.detail && e.detail.store) || {};
    if (!st.sid && !st.name) return;
    const q = [
      'scene=' + encodeURIComponent(this.data.scene || 'groupbuy'),
      'sid=' + encodeURIComponent(st.sid || ''),
      'name=' + encodeURIComponent(st.name || ''),
      'platform=' + encodeURIComponent(st.platform || (this.data.platform !== '全部' ? this.data.platform : '') || '')
    ].join('&');
    wx.navigateTo({ url: '/pages/store/store?' + q });
  },
  openPkgFromStore(e) {
    const id = e && e.detail && e.detail.id;
    if (!id) return;
    wx.navigateTo({ url: '/pages/product/product?id=' + encodeURIComponent(id) });
  },
  goEc() { wx.redirectTo({ url: '/pages/scene/scene?key=ec' }); },
  goActivity() {
    if (!this.data.activityId) { this.goEc(); return; }
    wx.navigateTo({ url: '/pages/activity/activity?id=' + encodeURIComponent(this.data.activityId) });
  }
});
