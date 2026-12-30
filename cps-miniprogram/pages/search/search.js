const catalog = require('../../utils/catalog');
const API = require('../../utils/api');
const share = require('../../utils/share');
const location = require('../../utils/location');
const prefs = require('../../utils/prefs');
const directJump = require('../../utils/directJump');

// 搜索结果分页渲染：每次只 setData 一页，滚动到底部继续向后端要下一页
const PAGE_SIZE = 20;
const PRICE_BANDS = ['不限', '0-20元', '20-50元', '50-100元', '100元以上'];
const PRICE_RANGE = { '0-20元': [0, 20], '20-50元': [20, 50], '50-100元': [50, 100], '100元以上': [100, ''] };
const SORT_OPTIONS = ['综合', '销量', '价格升序', '价格降序', '金豆'];

// 搜索分类：默认「全部」= 门店/本地生活跨场景检索（十足便利店、好想来等零售连锁不再被团购分类过滤）；
// 团购 / 外卖 / 电商作为进一步筛选。
const SEARCH_TABS = [
  { key: 'all', label: '全部' },
  { key: 'groupbuy', label: '团购' },
  { key: 'waimai', label: '外卖' },
  { key: 'ec', label: '电商' }
];
// 常用搜索词（输入框为空或输入时作为联想词来源，配合本地商品标题/品牌生成即时建议）
const HOT_SEARCHES = {
  all: ['奶茶', '火锅', '便利店', '超市', '零食', '水果', '咖啡', '好想来', '十足便利店', '烧烤', '自助餐', '药店'],
  groupbuy: ['奶茶', '火锅', '烧烤', '自助餐', '咖啡', '肯德基', '海底捞', '按摩足疗', '电影票', 'KTV', '面包甜点', '美发'],
  waimai: ['奶茶', '快餐', '炸鸡', '汉堡', '麻辣烫', '烧烤', '咖啡', '甜品', '早餐', '水果', '超市', '盖浇饭'],
  ec: ['抽纸', '纸巾', '洗衣液', '洗发水', '零食', '牛奶', '牙刷', '垃圾袋', '数据线', '充电宝']
};
// 门店类关键词辅助：与服务端 storeIndex 同口径，避免标题只沾边关键词的噪音（如“十足便利店”搜出“湘味十足”）
const STORE_BROAD_WORDS = new Set([
  '火锅', '烧烤', '奶茶', '咖啡', '甜品', '蛋糕', '面包', '烤肉', '自助餐', '麻辣烫', '酸菜鱼', '小龙虾',
  '海鲜', '日料', '川菜', '湘菜', '粤菜', '小吃', '快餐', '早餐', '夜宵', '水果', '生鲜', '零食', '酒水',
  '饮料', '百货', '超市', '酒店', '民宿', '门票', '电影', '足疗', '按摩', '美发', '美甲', '健身', '洗车',
  '宠物', '药店', '亲子', '游泳', '培训', '家政', '维修', '摄影', '鲜花', '双人餐', '套餐', '代金券',
  '优惠券', '团购', '外卖', '美食'
]);
function compactStoreKw(v) {
  return String(v == null ? '' : v).toLowerCase().replace(/[\s\u3000（）()【】\[\]<>《》"'“”‘’·•,，。.、;；:：!！?？/\\|\-_—]/g, '');
}
function isStoreLikeKeyword(kw) {
  const k = compactStoreKw(kw);
  if (k.length < 3) return false;
  return !STORE_BROAD_WORDS.has(k);
}
function storeNameHit(p, kw) {
  const k = compactStoreKw(kw);
  if (!k || !p) return false;
  const text = compactStoreKw([p.storeName, p.shopName, p.hotelName, p.brand, p.storeAddr, p.address, p.district, p.mallName, p.branchName, p.title].filter(Boolean).join('|'));
  if (text.indexOf(k) >= 0) return true;
  return k.length >= 4 && isSubsequenceKw(k, text);
}
function compactSuggest(s) {
  return String(s == null ? '' : s).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
}
function highlightSegs(text, kw) {
  const raw = String(text || '');
  const k = compactSuggest(kw);
  if (!k) return [{ t: raw, h: false }];
  const lower = raw.toLowerCase();
  const kl = k.toLowerCase();
  const out = [];
  let i = 0;
  while (i < raw.length) {
    const idx = lower.indexOf(kl, i);
    if (idx < 0) {
      if (i < raw.length) out.push({ t: raw.slice(i), h: false });
      break;
    }
    if (idx > i) out.push({ t: raw.slice(i, idx), h: false });
    out.push({ t: raw.slice(idx, idx + k.length), h: true });
    i = idx + k.length;
  }
  const segs = out.filter(x => x.t);
  if (segs.some(x => x.h)) return segs;
  // 模糊联想（非连续子序列）：按字符顺序逐个高亮命中的字
  const kc = compactStoreKw(kw);
  if (kc.length < 2) return [{ t: raw, h: false }];
  const pos = [];
  for (let idx = 0; idx < raw.length; idx += 1) {
    const c = compactStoreKw(raw[idx]);
    if (c) pos.push({ idx, c });
  }
  let j = 0;
  const hit = new Set();
  for (let p = 0; p < pos.length && j < kc.length; p += 1) {
    if (pos[p].c === kc[j]) { hit.add(pos[p].idx); j += 1; }
  }
  if (j < kc.length) return [{ t: raw, h: false }];
  const fuzzy = [];
  for (let idx = 0; idx < raw.length; idx += 1) {
    const h = hit.has(idx);
    const last = fuzzy[fuzzy.length - 1];
    if (last && last.h === h) last.t += raw[idx];
    else fuzzy.push({ t: raw[idx], h });
  }
  return fuzzy;
}
function isSubsequenceKw(needle, text) {
  if (!needle) return false;
  let j = 0;
  for (let i = 0; i < text.length && j < needle.length; i += 1) {
    if (text[i] === needle[j]) j += 1;
  }
  return j === needle.length;
}
function charOverlapRatio(needle, text) {
  if (!needle || !text) return 0;
  const cnt = {};
  for (let i = 0; i < text.length; i += 1) cnt[text[i]] = (cnt[text[i]] || 0) + 1;
  let hit = 0;
  for (let i = 0; i < needle.length; i += 1) {
    const ch = needle[i];
    if (cnt[ch] > 0) { cnt[ch] -= 1; hit += 1; }
  }
  return hit / needle.length;
}
const TAB_IDLE_TITLE = {
  all: '附近门店 · 本地生活精选',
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
  const otherCity = catalog.isOtherCityProduct(p);
  const cityTag = otherCity ? (String((p.recommendation && p.recommendation.city) || p.city || '').replace(/市$/, '') + '有售') : '';
  const subBits = [p.storeName, p.rating ? '★ ' + p.rating : '', p.distanceText, cityTag].filter(Boolean);
  const hasFinal = Number(p.estimateBeans) > 0 && p.finalPrice !== undefined && p.finalPrice !== '';
  return {
    id: p.id, title: p.title, spec: p.spec, platform: p.platform, emoji: p.emoji, bg: p.bg,
    imageUrl: p.imageUrl || '', subText: subBits.join(' · ') || p.spec,
    price: v.toFixed(v % 1 === 0 ? 0 : 1),
    origPrice: (Number(p.origPrice) || v).toFixed(1),
    tags: (p.tags || []).filter(t => t !== '直连同步' && t !== '同步' && t !== '实时数据').slice(0, 2),
    beansText: catalog.beanBadgeText(p),
    shareText: catalog.shareBadgeText(p),
    finalPrice: hasFinal ? String(p.finalPrice) : '',
    finalText: hasFinal ? ('预计到手约 ¥' + p.finalPrice) : ''
  };
}

/** 按门店聚合当前筛选后的套餐：门店内按预计到手价升序，便于直接挑便宜套餐 */
function groupStoreViews(list) {
  const map = new Map();
  (list || []).forEach((p) => {
    if (!p || p.price == null) return;
    const storeName = String(p.storeName || p.shopName || p.brand || '').trim();
    const storeId = String(p.storeId || '').trim();
    if (!storeName && !storeId) return;
    const key = storeId ? ('id:' + storeId) : ('nm:' + storeName + '|' + String(p.storeAddr || ''));
    let g = map.get(key);
    if (!g) {
      g = { key, storeId, storeName: storeName || '商家', storeAddr: p.storeAddr || '', rating: p.rating || '', packages: [] };
      map.set(key, g);
    }
    const finalNum = Number(p.finalPrice);
    const finalCents = Number.isFinite(finalNum) && finalNum >= 0
      ? Math.round(finalNum * 100)
      : Math.max(0, Math.round((Number(p.price) || 0) * 100) - (Number(p.estimateBeans) || 0));
    const v = cardView(p);
    g.packages.push(Object.assign(v, { finalCents, finalPrice: (finalCents / 100).toFixed(2) }));
  });
  const groups = [];
  map.forEach((g) => {
    if (!g.packages.length) return;
    g.packages.sort((a, b) => (a.finalCents - b.finalCents) || ((Number(b.beansText ? 1 : 0) - Number(a.beansText ? 1 : 0))) || ((Number(a.price) || 0) - (Number(b.price) || 0)));
    g.packageCount = g.packages.length;
    g.lowestFinalPrice = (g.packages[0].finalCents / 100).toFixed(2);
    g.bestBeans = g.packages.reduce((m, p) => Math.max(m, Number((String(p.beansText || '').match(/\d+/) || [0])[0]) || 0), 0);
    groups.push(g);
  });
  groups.sort((a, b) => (Number(a.packages[0].finalCents) - Number(b.packages[0].finalCents)) || (b.packageCount - a.packageCount));
  return groups;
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
    tabLabels: SEARCH_TABS.map(t => t.label),
    focusInput: false,
    inputFocused: false,
    suggestOpen: false,
    suggestList: [],
    tabIndex: 0,
    scene: SEARCH_TABS[0].key,
    tabLabel: SEARCH_TABS[0].label,
    idleTitle: TAB_IDLE_TITLE[SEARCH_TABS[0].key],
    searched: false,
    searching: false,
    liveHint: false,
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
    sortMenuOpen: false,
    filterDrawerOpen: false,
    pddSortMenuOptions: [],
    pddCurrentSortKey: '综合',
    pddComprehensiveActive: true,
    pddSoldActive: false,
    pddPriceDir: '',
    pddActiveFilterCount: 0,
    pddPriceBandLabel: '',
    pddPlatformLabel: '',
    pddPlatformOptions: ['全部'],
    loading: true,
    // 上拉加载更多动画：触底再上滑时列表回弹一下 + 文案变旋转圆圈
    loadingMore: false,
    bounce: false,
    isEmployee: false,
    activityId: '',
    activityTitle: '',
    // 未搜索时：当前分类精选商品（避免下方空白）
    idleList: [],
    idleTotal: 0,
    idleExcludeIds: '',
    // 全部结果展示后：底部“猜你喜欢”的轮换起点
    recoSeed: 0,
    recoExcludeIds: '',
    fuzzyHint: '',
    nearbyList: [],
    nearbyTitle: '',
    nearbySub: ''
  },
  onLoad(query) {
    share.init(this, query);
  },
  onShow() {
    share.enableShareMenu();
    this._maybeResetOnHome();
    const emp = API.isEmployee();
    this.setData({ isEmployee: emp, history: readHistory().slice(0, HISTORY_SHOW), sortOptions: emp ? SORT_OPTIONS.filter(s => s !== '金豆') : SORT_OPTIONS });
    const apply = () => {
      this.setData({ loading: false });
      if (this.data.suggestOpen) this.setData({ suggestList: this.buildSuggestions(this.data.kw) });
      if (this.data.searched && this.data.kw) {
        // 兜底推荐态不重复发起搜索，保留用户已选的平台/价格/排序
        if ((!this._items || !this._items.length) && !this._fallbackMode && !this._fetching) this.doSearch(this.data.kw);
        return;
      }
      this.buildIdle();
    };
    // 有本地目录就先按本地数据立即渲染，不等待完整目录网络同步
    const st = catalog.getState ? catalog.getState() : null;
    if (st && st.loaded) apply();
    else this.setData({ loading: true });
    const loadP = catalog.load(false).catch(() => null);
    if (st && st.loaded) {
      loadP.then(() => {
        if (this.data.searched && this.data.kw) return;
        this.setData({ loading: false });
        this.buildIdle();
      });
    } else {
      let done = false;
      const off = catalog.onUpdate(() => {
        const stNow = catalog.getState() || {};
        if (!stNow.loaded && !(stNow.products && stNow.products.length)) return;
        if (done) return;
        done = true;
        if (off) off();
        apply();
      });
      loadP.then(() => {
        if (done) return;
        done = true;
        if (off) off();
        apply();
      });
    }
  },
  /** 从主页重新进入搜索页时，清空上次搜索词、品类与搜索结果，需重新输入、重新选择 */
  _maybeResetOnHome() {
    const app = getApp();
    const seq = (app && app.globalData && app.globalData.homeSeq) || 0;
    if (this._homeSeq === seq) return;
    this._homeSeq = seq;
    const d = this.data;
    if (!d.searched && !d.kw && d.tabIndex === 0 && d.scene === SEARCH_TABS[0].key) return;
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
      liveHint: false,
      results: [],
      storeGroups: [],
      resultTotal: 0,
      hasMore: false,
      tabIndex: 0,
      scene: SEARCH_TABS[0].key,
      tabLabel: SEARCH_TABS[0].label,
      idleTitle: TAB_IDLE_TITLE[SEARCH_TABS[0].key],
      idleList: [],
      idleTotal: 0,
      idleExcludeIds: '',
      platforms: ['全部'],
      platform: '全部',
      platformIndex: 0,
      priceBand: '不限',
      priceIndex: 0,
      sort: '综合',
      sortIndex: 0,
      sortMenuOpen: false,
      filterDrawerOpen: false,
      suggestOpen: false,
      inputFocused: false,
      focusInput: false,
      pddSortMenuOptions: [],
      pddCurrentSortKey: '综合',
      pddComprehensiveActive: true,
      pddSoldActive: false,
      pddPriceDir: '',
      pddActiveFilterCount: 0,
      pddPriceBandLabel: '',
      pddPlatformLabel: '',
      pddPlatformOptions: ['全部'],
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
  /* ===== 拼多多式吸顶搜索框：点击编辑 + 边输入边联想常用搜索 ===== */
  goBack() {
    wx.navigateBack({
      fail: () => wx.switchTab({ url: '/pages/index/index' })
    });
  },
  _buildSuggestCandidates() {
    const scene = this.data.scene || SEARCH_TABS[0].key;
    const state = (catalog.getState && catalog.getState()) || {};
    const key = scene + '|' + (state.updatedAt || 0);
    if (this._suggestCache && this._suggestCache.key === key) return this._suggestCache;
    const hot = HOT_SEARCHES[scene] || HOT_SEARCHES.all;
    const words = [];
    const phrases = [];
    const seenW = new Set();
    const seenP = new Set();
    const pushW = (w, max) => {
      const t = compactSuggest(w).slice(0, max || 18);
      if (t.length < 2 || seenW.has(t)) return;
      seenW.add(t);
      words.push(t);
    };
    const pushP = (w) => {
      const t = compactSuggest(w).slice(0, 28);
      if (t.length < 2 || seenP.has(t)) return;
      seenP.add(t);
      phrases.push(t);
    };
    hot.forEach(h => pushW(h));
    let list = [];
    try {
      list = scene === 'all'
        ? ((catalog.getState().products || []).filter(p => p && p.scene !== 'ec'))
        : (catalog.byScene(scene) || []);
    } catch (e) { list = []; }
    (list || []).slice(0, 2200).forEach((p) => {
      if (!p) return;
      pushW(p.brand); pushW(p.storeName); pushW(p.hotelName); pushW(p.category);
      pushP(p.title); pushP(p.storeName); pushP(p.shopName); pushP(p.hotelName);
    });
    this._suggestCache = { key, hot, words, phrases };
    return this._suggestCache;
  },
  buildSuggestions(kw) {
    const k = compactSuggest(kw).toLowerCase();
    const cand = this._buildSuggestCandidates();
    const out = [];
    const seen = new Set();
    const push = (text, type, score) => {
      const clean = compactSuggest(text);
      if (!clean) return;
      const key = clean.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ text: clean, type: type || '', score: score || 0, segs: highlightSegs(clean, kw) });
    };
    const hist = this.data.history || [];
    if (!k) {
      hist.slice(0, 4).forEach(h => push(h, 'history', 0));
      cand.hot.forEach(h => push(h, 'hot', 10));
      return out.slice(0, 12);
    }
    const kc = compactStoreKw(kw);
    const rows = [];
    const consider = (text, type, base) => {
      const t = text.toLowerCase();
      const tc = compactStoreKw(text);
      if (!tc) return;
      let sc = 0;
      const idx = tc.indexOf(kc);
      if (idx >= 0) {
        sc = base;
        if (idx === 0) sc += 40;
        if (tc === kc) sc += 100;
        sc -= Math.min(30, Math.max(0, tc.length - kc.length) * 0.4);
      } else if (kc.length >= 2 && isSubsequenceKw(kc, tc)) {
        // 模糊联想：输入的字按顺序出现在候选中即可（如 王和李环 → 王和李…环宇城店）
        sc = base * 0.55 - Math.min(24, Math.max(0, tc.length - kc.length) * 0.35);
      } else if (kc.length >= 3) {
        // 错字 / 漏字容错：字符重合度高时给出弱联想
        const ratio = charOverlapRatio(kc, tc);
        if (ratio >= 0.72 && Math.abs(tc.length - kc.length) <= Math.max(4, kc.length)) {
          sc = base * 0.32 - Math.min(18, Math.max(0, tc.length - kc.length) * 0.3);
        }
      }
      if (sc > 0) rows.push({ text, type, sc });
    };
    hist.forEach(h => consider(h, 'history', 100));
    cand.hot.forEach(h => consider(h, 'hot', 70));
    cand.words.forEach(w => consider(w, 'word', 50));
    cand.phrases.forEach(p => consider(p, 'phrase', 20));
    rows.sort((a, b) => (b.sc - a.sc) || (a.text.length - b.text.length));
    rows.forEach(r => push(r.text, r.type, r.sc));
    return out.slice(0, 12);
  },
  _refreshSuggestions(kw) {
    this.setData({ suggestList: this.buildSuggestions(kw === undefined ? this.data.kw : kw) });
  },
  onSearchFocus() {
    if (this._blurTimer) { clearTimeout(this._blurTimer); this._blurTimer = null; }
    this.setData({
      inputFocused: true, focusInput: true, suggestOpen: true,
      suggestList: this.buildSuggestions(this.data.kw)
    });
  },
  onSearchBlur() {
    this.setData({ inputFocused: false, focusInput: false });
    if (this._blurTimer) clearTimeout(this._blurTimer);
    this._blurTimer = setTimeout(() => {
      this._blurTimer = null;
      if (!this._pickingSuggestion) this.setData({ suggestOpen: false });
    }, 220);
  },
  onInput(e) {
    const kw = e.detail.value || '';
    // 边输入边出联想词（历史 / 热门 / 本地商品标题与品牌都能即时匹配），点选后立即搜索
    this.setData({
      kw,
      suggestOpen: true,
      suggestList: this.buildSuggestions(kw)
    });
  },
  onConfirm() {
    if (this._blurTimer) { clearTimeout(this._blurTimer); this._blurTimer = null; }
    this.setData({ suggestOpen: false, inputFocused: false, focusInput: false });
    if (wx.hideKeyboard) wx.hideKeyboard({ fail: () => {} });
    this.doSearch(this.data.kw);
  },
  clearSearchInput() {
    if (this._blurTimer) { clearTimeout(this._blurTimer); this._blurTimer = null; }
    this.setData({
      kw: '', focusInput: true, inputFocused: true, suggestOpen: true,
      suggestList: this.buildSuggestions('')
    });
  },
  selectSuggestion(e) {
    const kw = e.currentTarget.dataset.kw || '';
    if (!kw) return;
    this._pickingSuggestion = true;
    if (this._blurTimer) { clearTimeout(this._blurTimer); this._blurTimer = null; }
    if (wx.hideKeyboard) wx.hideKeyboard({ fail: () => {} });
    this.setData({ kw, suggestOpen: false, inputFocused: false, focusInput: false });
    this._pickingSuggestion = false;
    this.doSearch(kw);
  },
  onTabPick(e) {
    const idx = Number(e.detail.value) || 0;
    this.tapTab({ currentTarget: { dataset: { idx } } });
  },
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
    if (wx.hideKeyboard) wx.hideKeyboard({ fail: () => {} });
    this.setData({ kw, suggestOpen: false, inputFocused: false, focusInput: false });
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
    this.setData({
      tabIndex: idx,
      scene: tab.key,
      tabLabel: tab.label,
      idleTitle: TAB_IDLE_TITLE[tab.key] || TAB_IDLE_TITLE.all,
      liveHint: false,
      idleList: [],
      idleTotal: 0
    }, () => {
      if (this.data.suggestOpen) this.setData({ suggestList: this.buildSuggestions(this.data.kw) });
      if (this.data.searched && String(this.data.kw || '').trim()) this.doSearch(this.data.kw);
      else this.buildIdle();
    });
  },
  /** 未搜索时的默认内容：当前分类的精选商品列表 */
  buildIdle() {
    if (this._idleAll) return;
    const scene = this.data.scene || SEARCH_TABS[0].key;
    const updatedAt = catalog.getState().updatedAt;
    const cacheKey = scene + '|' + updatedAt;
    let ranked;
    if (idleCache && idleCache.key === cacheKey) {
      ranked = idleCache.ranked;
    } else {
      let all = catalog.searchProducts('', scene === 'all' ? '' : scene);
      if (scene === 'all') all = all.filter(p => p.scene !== 'ec');
      if (scene === 'groupbuy') all = all.filter(p => p.platform === '美团');
      const seed = this._idleSeed || (this._idleSeed = Math.floor(Math.random() * 997) + 1);
      const base = catalog.dedupeOffersExact(all);
      // 本地生活分类精选复用统一本地排序（本地优先 → 当地销量高优先 → 用户习惯）；电商保持价值排序
      ranked = scene === 'ec' ? catalog.rankByValue(base, { seed }) : catalog.sortLocalList(base, { seed });
      idleCache = { key: cacheKey, ranked };
    }
    this._idleAll = ranked;
    this._idleShown = Math.min(PAGE_SIZE, ranked.length);
    this.setData({
      idleList: ranked.slice(0, PAGE_SIZE).map(cardView),
      idleTotal: ranked.length,
      // 本地精选展示完后底部承接同场景“猜你喜欢”，继续从服务端分页无限加载
      idleExcludeIds: ranked.slice(0, 120).map(p => p && p.id).filter(Boolean).join(','),
      recoSeed: this.data.recoSeed || Math.floor(Math.random() * 997) + 1
    });
  },
  loadMoreIdle() {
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
    const localScene = scene === 'all' ? '' : scene;
    const dropEc = (list) => (scene === 'all' ? list.filter(p => p.scene !== 'ec') : list);
    const localHits = dropEc(catalog.searchProducts(kw, localScene));
    const localIds = {};
    localHits.forEach(p => { localIds[p.id] = 1; });
    const categoryOf = p => catalog.merchantCategory ? catalog.merchantCategory(p, scene) : (p.category || '');
    const matchedCategories = Array.from(new Set(localHits.map(categoryOf).filter(Boolean)));
    let candidates = dropEc(catalog.searchProducts('', localScene)).filter(p => !localIds[p.id]);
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
      ranked = catalog.sortLocalList(catalog.dedupeOffersExact(pool), { seed });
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
    else if (sort === '价格' || sort === '价格升序') list.sort((a, b) => (Number(a.price) || 0) - (Number(b.price) || 0));
    else if (sort === '价格降序') list.sort((a, b) => (Number(b.price) || 0) - (Number(a.price) || 0));
    else if (sort === '金豆') list.sort((a, b) => catalog.beansScore(b) - catalog.beansScore(a));
    // 综合排序保留服务端候选顺序（附近/同品类优先），不重新打乱
    const label = this._fallbackMeta ? this._fallbackMeta.label : '推荐';
    const views = list.map(p => nearbyCardView(p, label));
    this._views = [];
    this._resultAll = [];
    this.setData(Object.assign({
      results: [], resultTotal: 0, hasMore: false, fuzzyHint: '', storeGroups: [],
      nearbyList: views,
      nearbyTitle: this._fallbackMeta ? this._fallbackMeta.title : ('搜索 · 相近推荐'),
      nearbySub: this._fallbackMeta ? this._fallbackMeta.sub : '',
      recoExcludeIds: views.slice(0, 120).map(v => v.id).filter(Boolean).join(',')
    }, this._pddState()));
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
    } else if (sort === '价格' || sort === '价格升序') {
      list = list.slice().sort((a, b) => (Number(a.price) || 0) - (Number(b.price) || 0));
    } else if (sort === '价格降序') {
      list = list.slice().sort((a, b) => (Number(b.price) || 0) - (Number(a.price) || 0));
    } else if (sort === '金豆') {
      list = list.slice().sort((a, b) => catalog.beansScore(b) - catalog.beansScore(a));
    }
    // 综合排序保留“相关度 + 个性化画像”排序（本地与服务端同一口径），不再被纯距离重排覆盖
    this.renderResults(list);
  },
  renderResults(list) {
    const views = list.map(cardView);
    this._views = views;
    this._resultAll = views;
    // 无结果时给出本地同类/附近推荐（排除原关键词命中品牌），避免空白
    let nearbyList = [];
    let nearbyTitle = '';
    let nearbySub = '';
    // 门店类关键词在检索中/实时补齐中先不塞“附近推荐”，避免“十足便利店”还没返回就被无关推荐占位
    if (!views.length && !this.data.searching && !this.data.liveHint) {
      const nb = this._buildLocalNearby(this.data.kw, this.data.scene);
      nearbyList = nb.list;
      nearbyTitle = nb.title;
      nearbySub = nb.sub;
    }
    // 底部猜你喜欢排除已展示商品：只补当前分类/品类的其他商品
    const recoEx = views.slice(0, 60).map(v => v.id).filter(Boolean);
    if (!views.length) (nearbyList || []).slice(0, 60).forEach(v => { if (v && v.id) recoEx.push(String(v.id)); });
    // 门店套餐分组：本地生活/外卖搜索时按门店聚合，套餐按预计到手价从低到高排序
    const storeGroups = (this.data.scene !== 'ec' && String(this.data.kw || '').trim() && views.length)
      ? groupStoreViews(list)
      : [];
    this.setData(Object.assign({
      results: views,
      storeGroups,
      resultTotal: Math.max(Number(this._total) || 0, views.length),
      hasMore: !!this._hasMore,
      fuzzyHint: this._fuzzy ? '已为你智能匹配相关结果（支持错别字纠正、拼音首字母和同义词）' : '',
      nearbyList, nearbyTitle, nearbySub,
      recoExcludeIds: recoEx.join(',')
    }, this._pddState()));
  },
  _clearLiveRefresh() {
    if (this._liveTimer) { clearTimeout(this._liveTimer); this._liveTimer = null; }
  },
  /** 服务端标记实时检索仍在后台进行时，稍后静默刷新一次，把新检索到的商品补上 */
  scheduleLiveRefresh(token) {
    this._clearLiveRefresh();
    if ((this._liveRefreshCount || 0) >= 5) {
      // 重试耗尽：关闭“正在补充”提示并恢复本地兜底推荐
      if (token === this._searchToken) this.setData({ liveHint: false }, () => { if (token === this._searchToken) this.applyFilters(); });
      return;
    }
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
    // 第一阶段快速搜索：跳过同城实时门店检索，只取少量本地库结果先展示；随后再拉完整结果
    const quick = !!(opts && opts.quick);
    if (reset) this._searchToken = (this._searchToken || 0) + 1;
    const token = this._searchToken;
    this._fetching = true;
    let quickFailed = false;
    if (reset && !silent) this.setData({ searching: true });
    try {
      const loc = location.cached() || location.current();
      const range = PRICE_RANGE[this.data.priceBand] || [];
      const platform = this.data.platform && this.data.platform !== '全部' ? this.data.platform : '';
      const sceneParam = this.data.scene || SEARCH_TABS[0].key;
      const res = await API.searchAll({
        q: kw, page, pageSize: quick ? 8 : PAGE_SIZE, sort: 'relevance', platform,
        // 全部：不传 scene → 服务端跨场景检索；团购/外卖/电商才限定场景
        scene: sceneParam === 'all' ? '' : sceneParam,
        city: (loc && (loc.city || loc.cityName)) || '',
        priceMin: range.length ? range[0] : '',
        priceMax: range.length ? range[1] : '',
        profile: typeof prefs.profileForServer === 'function' ? prefs.profileForServer() : '',
        skipLiveSearch: quick ? '1' : '',
        quickSearch: quick ? '1' : '',
        loc
      });
      if (token !== this._searchToken) return;
      const rawItems = (res && Array.isArray(res.items) ? res.items : []);
      const items = rawItems.map(p => catalog.normalizeProduct(p)).filter(Boolean);
      const fbObj = res && res.fallback && typeof res.fallback === 'object' ? res.fallback : null;
      const isRecoFallback = !!(res && (res.recommendationFallback === true || (fbObj && fbObj.type)
        || (items.length && items.every(p => p.recommendation && p.recommendation.type !== 'other_city'))));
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
            const localScene = this.data.scene === 'all' ? '' : (this.data.scene || 'groupbuy');
            const localNames = catalog.platformsFromProducts(catalog.searchProducts(kw, localScene));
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
        // 门店名搜索：服务端清掉噪音后返回空是在等实时检索，不用本地兜底把噪音又塞回来
        const useLocal = !items.length && !isStoreLikeKeyword(kw) && Array.isArray(this._localAll) && this._localAll.length > 0;
        const pageSizeUsed = quick ? 8 : PAGE_SIZE;
        const serverTotal = Number(res && res.total) || 0;
        this._items = useLocal ? this._localAll.slice() : items;
        this._total = useLocal ? this._items.length : Math.max(serverTotal, items.length);
        this._page = 1;
        // 是否还有下一页：本页已满或服务端 total 显示还有更多；服务端 total 为近似值时不会提前判定“已全部加载”
        this._hasMore = !useLocal && rawItems.length > 0 && (rawItems.length >= pageSizeUsed || serverTotal > pageSizeUsed);
        this._serverMode = !useLocal;
        this._fuzzy = !useLocal && !!(res && res.fuzzy);
        if (this._collectPlatforms) {
          const localScene = this.data.scene === 'all' ? '' : (this.data.scene || 'groupbuy');
          const localNames = catalog.platformsFromProducts(catalog.searchProducts(kw, localScene));
          const netNames = catalog.platformsFromProducts(items);
          const names = Array.from(new Set(netNames.concat(localNames)));
          this._platformOptions = ['全部'].concat(names);
          this.setData({
            platforms: this._platformOptions,
            platformIndex: Math.max(0, this._platformOptions.indexOf(this.data.platform || '全部'))
          });
        }
        const pendingHint = !!(res && res.livePending);
        if (pendingHint) {
          // 先标 liveHint 再渲染，空结果时不会立刻塞入“附近推荐”
          if (!silent || !this.data.liveHint) this.setData({ liveHint: true });
          this.applyFilters();
          this.scheduleLiveRefresh(token);
        } else {
          if (this.data.liveHint) this.setData({ liveHint: false });
          this.applyFilters();
        }
      } else if (items.length && !this._fallbackMode) {
        const before = (this._views || []).length;
        this._items = (this._items || []).concat(items);
        this._page = page;
        this._total = Math.max(Number(this._total) || 0, this._items.length);
        // 本页满 20 条即认为还有下一页，避免 total 为近似值时提前停止加载
        this._hasMore = rawItems.length > 0 && (rawItems.length >= PAGE_SIZE || this._total > page * PAGE_SIZE);
        if (this.data.sort === '综合') {
          // 综合排序沿用后端顺序，直接追加渲染，避免已滚动内容跳动
          const newViews = items.map(cardView);
          this._views = (this._views || []).concat(newViews);
          this._resultAll = this._views;
          const patch = {};
          newViews.forEach((item, i) => { patch['results[' + (before + i) + ']'] = item; });
          const exSet = new Set(String(this.data.recoExcludeIds || '').split(',').filter(Boolean));
          newViews.forEach(v => { if (v && v.id) exSet.add(String(v.id)); });
          patch.recoExcludeIds = Array.from(exSet).slice(-240).join(',');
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
        if (quick) quickFailed = true;
        // 网络异常兜底：使用已缓存目录做当前分类的本地搜索（不含淘宝）
        const scene = this.data.scene || SEARCH_TABS[0].key;
        const localRaw = catalog.searchProducts(kw, scene === 'all' ? '' : scene);
        let local = localRaw.slice();
        if (scene === 'all') local = local.filter(p => p.scene !== 'ec');
        if (isStoreLikeKeyword(kw)) {
          const hits = local.filter(p => storeNameHit(p, kw));
          local = hits;
        }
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
      const continueFull = quick && !quickFailed && token === this._searchToken;
      if (token === this._searchToken) {
        this._fetching = false;
        // 快速结果展示后保持 searching，等待第二阶段完整结果返回再结束
        if (reset && !silent && !continueFull) this.setData({ searching: false });
      }
      if (continueFull) {
        const kwAt = kw;
        setTimeout(() => {
          if (token !== this._searchToken) return;
          if (String(this.data.kw || '').trim() !== kwAt) return;
          // 第二阶段：完整搜索结果（含同城实时门店），期间已展示的少量商品保留给用户看
          this.fetchServer(1, true, {});
        }, 30);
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
    // 记录搜索词兴趣维度（用于后续搜索/推荐个性化排序）
    try { prefs.trackSearch(kw); } catch (e) { /* 忽略 */ }
    const act = (catalog.getState().activities || []).filter(a => catalog.activityHasLink(a))[0] || null;
    // 每次搜索换一个推荐起点，底部“猜你喜欢”不重复
    let recoSeed = Math.floor(Math.random() * 997) + 1;
    if (recoSeed === this.data.recoSeed) recoSeed = (recoSeed % 997) + 1;
    // 先用本地已缓存目录立即出第一屏结果（毫秒级），服务端全量结果返回后再无缝替换
    const scene = this.data.scene || SEARCH_TABS[0].key;
    const storeLike = isStoreLikeKeyword(kw);
    const localRaw = catalog.searchProducts(kw, scene === 'all' ? '' : scene);
    let local = localRaw.slice();
    if (scene === 'all') local = local.filter(p => p.scene !== 'ec');
    // 门店名搜索：本地有店名命中才先展示；没有命中时不把标题沾边噪音当首屏，等实时检索门店
    if (storeLike) {
      local = local.filter(p => storeNameHit(p, kw));
      if (!local.length) this._localAll = [];
    }
    const localViews = local.slice(0, PAGE_SIZE).map(cardView);
    this._items = local.slice();
    this._views = localViews;
    this._resultAll = localViews;
    this._total = local.length;
    this._page = 1;
    this._hasMore = local.length > PAGE_SIZE;
    this._localAll = local;
    // 无搜索命中时先用本地同场景、同品类候选兜底（排除关键词命中品牌），服务端返回 recommendationFallback 后会替换
    const localNb = local.length ? null : (storeLike ? null : this._buildLocalNearby(kw, scene, '全部'));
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
      liveHint: false,
      results: localViews,
      resultTotal: local.length,
      hasMore: local.length > PAGE_SIZE,
      platforms: ['全部'],
      platform: '全部',
      platformIndex: 0,
      priceBand: '不限',
      priceIndex: 0,
      sort: '综合',
      sortIndex: 0,
      sortMenuOpen: false,
      filterDrawerOpen: false,
      suggestOpen: false,
      inputFocused: false,
      focusInput: false,
      pddActiveFilterCount: 0,
      pddPriceBandLabel: '',
      pddPlatformLabel: '',
      recoSeed,
      fuzzyHint: '',
      loadingMore: false,
      activityId: act ? act.id : '',
      activityTitle: act ? act.title : '',
      nearbyList: localNb ? localNb.list : [],
      nearbyTitle: localNb ? localNb.title : '',
      nearbySub: localNb ? localNb.sub : ''
    }, () => {
      if (act && act.id) directJump.prefetchActivity(act.id).catch(() => null);
      // 普通关键词先快速展示本地结果；门店名类关键词直接走完整检索（含实时门店），避免先闪一堆无关噪音
      this.fetchServer(1, true, { quick: !storeLike });
    });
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
  /* ===== 拼多多式筛选栏：综合▾ / 销量 / 价格⇅ / 筛选 ===== */
  _pddState() {
    const sort = this.data.sort || '综合';
    const opts = this.data.sortOptions || SORT_OPTIONS;
    const menu = [{ key: '综合', label: '综合排序' }];
    if (opts.indexOf('金豆') >= 0) menu.push({ key: '金豆', label: '金豆优先' });
    const menuKeys = menu.map(m => m.key);
    const platform = this.data.platform || '全部';
    const priceBand = this.data.priceBand || '不限';
    const platformOptions = (this._platformOptions && this._platformOptions.length)
      ? this._platformOptions
      : (this.data.platforms && this.data.platforms.length ? this.data.platforms : ['全部']);
    return {
      pddSortMenuOptions: menu,
      pddCurrentSortKey: menuKeys.indexOf(sort) >= 0 ? sort : '',
      pddComprehensiveActive: menuKeys.indexOf(sort) >= 0,
      pddSoldActive: sort === '销量',
      pddPriceDir: sort === '价格升序' ? 'asc' : (sort === '价格降序' ? 'desc' : ''),
      pddActiveFilterCount: (platform !== '全部' ? 1 : 0) + (priceBand !== '不限' ? 1 : 0),
      pddPriceBandLabel: priceBand !== '不限' ? priceBand : '',
      pddPlatformLabel: platform !== '全部' ? platform : '',
      pddPlatformOptions: platformOptions
    };
  },
  toggleSortMenu() {
    this.setData({ sortMenuOpen: !this.data.sortMenuOpen, filterDrawerOpen: false });
  },
  closePddMenus() {
    if (this.data.sortMenuOpen) this.setData({ sortMenuOpen: false });
  },
  pickSortOption(e) {
    const sort = e.currentTarget.dataset.value || '综合';
    const idx = Math.max(0, (this.data.sortOptions || SORT_OPTIONS).indexOf(sort));
    this._collectPlatforms = false;
    this.setData({ sort, sortIndex: idx, sortMenuOpen: false }, () => {
      if (sort === '综合' && this._serverMode && !this._fallbackMode) this.fetchServer(1, true);
      else this.applyFilters();
    });
  },
  pddSortSold() {
    const idx = Math.max(0, (this.data.sortOptions || SORT_OPTIONS).indexOf('销量'));
    this._collectPlatforms = false;
    this.setData({ sort: '销量', sortIndex: idx, sortMenuOpen: false }, () => this.applyFilters());
  },
  pddSortPrice() {
    const next = this.data.sort === '价格升序' ? '价格降序' : '价格升序';
    const idx = Math.max(0, (this.data.sortOptions || SORT_OPTIONS).indexOf(next));
    this._collectPlatforms = false;
    this.setData({ sort: next, sortIndex: idx, sortMenuOpen: false }, () => this.applyFilters());
  },
  openFilterDrawer() {
    this.setData({ filterDrawerOpen: true, sortMenuOpen: false, pddPlatformOptions: this._pddState().pddPlatformOptions });
  },
  closeFilterDrawer() {
    if (this.data.filterDrawerOpen) this.setData({ filterDrawerOpen: false });
  },
  setPddPlatform(e) {
    const platform = e.currentTarget.dataset.value || '全部';
    const idx = Math.max(0, (this.data.platforms || ['全部']).indexOf(platform));
    this._collectPlatforms = false;
    this.setData({ platform, platformIndex: idx }, () => {
      if (this._serverMode && !this._fallbackMode) this.fetchServer(1, true);
      else this.applyFilters();
    });
  },
  setPddPriceBand(e) {
    const band = e.currentTarget.dataset.value || '不限';
    const idx = Math.max(0, PRICE_BANDS.indexOf(band));
    this._collectPlatforms = false;
    this.setData({ priceBand: band, priceIndex: idx }, () => {
      if (this._serverMode && !this._fallbackMode) this.fetchServer(1, true);
      else this.applyFilters();
    });
  },
  resetPddFilters() {
    this._collectPlatforms = false;
    this.setData({ platform: '全部', platformIndex: 0, priceBand: '不限', priceIndex: 0 }, () => {
      if (this._serverMode && !this._fallbackMode) this.fetchServer(1, true);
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
    const allLen = (this._idleAll || []).length;
    const shown = this._idleShown || 0;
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
    if (!this.data.searched) {
      const idleAll = this._idleAll || [];
      if ((this._idleShown || 0) < idleAll.length) { this.loadMoreIdleAnimated(); return; }
      // 本地精选已全部展示：继续加载底部“猜你喜欢”的服务端分页
      const idleReco = this.selectComponent('#idleReco');
      if (idleReco && idleReco.loadMore) idleReco.loadMore();
      return;
    }
    if (this._hasMore && !this._fetching) {
      this.loadMoreServerAnimated();
      return;
    }
    // 全部结果已展示：继续加载底部“猜你喜欢”
    const reco = this.selectComponent('#reco');
    if (reco) reco.loadMore();
  },
  onPullDownRefresh() {
    if (this.data.searched) this.doSearch(this.data.kw);
    else { this._idleAll = null; this.buildIdle(); }
    wx.stopPullDownRefresh();
  },
  openProduct(e) {
    const id = e.currentTarget.dataset.id;
    if (id) wx.navigateTo({ url: '/pages/product/product?id=' + encodeURIComponent(id) });
  },
  goEc() { wx.redirectTo({ url: '/pages/scene/scene?key=ec' }); },
  goActivity() {
    const id = this.data.activityId;
    if (!id) { this.goEc(); return; }
    if (directJump.openActivity(id)) return;
    directJump.prefetchActivity(id).catch(() => null);
    wx.navigateTo({ url: '/pages/activity/activity?id=' + encodeURIComponent(id) + '&go=1' });
  },
  onShareAppMessage() {
    const kw = String(this.data.kw || '').trim();
    return share.friend(this, {
      title: kw ? (kw + ' · 算利聚合搜优惠') : '算利聚合 · 搜优惠领券',
      path: '/pages/search/search' + (kw ? ('?kw=' + encodeURIComponent(kw)) : '')
    });
  },
  onShareTimeline() {
    const kw = String(this.data.kw || '').trim();
    return share.timeline(this, {
      title: kw ? (kw + ' · 算利聚合搜优惠') : '算利聚合 · 搜优惠领券',
      query: kw ? { kw } : {},
      replaceQuery: true
    });
  }
});
