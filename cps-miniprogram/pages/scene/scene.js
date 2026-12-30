const catalog = require('../../utils/catalog');
const API = require('../../utils/api');
const share = require('../../utils/share');
const location = require('../../utils/location');
const pageCache = require('../../utils/pageCache');
const directJump = require('../../utils/directJump');

// 列表分页渲染：每次只 setData 一页（美团式滚动懒加载），避免整包商品超过微信 setData 1MB 上限
const PAGE_SIZE = 20;
// 电商/外卖触底继续加载服务端平台商品时每次请求的条数（大于首屏 PAGE_SIZE，减少请求次数与本地缓存重叠的翻页消耗）
const REMOTE_PAGE_SIZE = 40;
// 这些本地生活场景本地目录展示完后，继续从服务端分页补齐同城同平台商品
const LOCAL_REMOTE_SCENES = { waimai: 1, instant: 1, groupbuy: 1, hotel: 1, ticket: 1 };
function isRemoteFeedKey(key) { return key === 'ec' || !!LOCAL_REMOTE_SCENES[key]; }

const SCENE_CATS = {
  waimai: ['全部'],
  groupbuy: ['全部'],
  hotel: ['全部'],
  ticket: ['全部', '人文景点', '游船夜游'],
  instant: ['全部', '超市便利', '水果生鲜', '零食酒水', '日用百货', '买药'],
  movie: ['全部', '单人通兑', '双人套餐'],
  ride: ['全部', '打车', '加油', '充电'],
  express: ['全部', '寄件券'],
  software: ['全部', '视频会员', '音乐会员']
};

const PLACEHOLDERS = {
  waimai: '搜外卖商品，例如 麦当劳、咖啡',
  groupbuy: '搜到店团购，例如 火锅、套餐',
  hotel: '搜酒店 / 民宿，例如 全季',
  ticket: '搜景点 / 门票，例如 总统府',
  instant: '搜超市 / 闪购好物，例如 牛奶、纸巾',
  movie: '搜通兑券 / 套餐，例如 通兑、双人',
  ec: '搜商品，例如 抽纸 / 洗衣液 / 可乐',
  ride: '搜打车 / 加油优惠，例如 滴滴、加油券',
  express: '搜寄件券 / 快递会员',
  software: '搜会员卡券，例如 视频、音乐'
};

/** 重新进入功能页时的默认筛选/搜索状态：不保留上次搜索词、品类、平台、排序、价格/距离筛选与查券内容 */
function defaultSceneFilters(key) {
  return {
    kw: '', cat: '全部', movieCat: '全部',
    sort: '综合', sortKey: 'default',
    priceBand: '全部',
    // 酒店等场景默认展示全城，不再自动套用附近 5 公里筛选，由用户按需手动选择距离
    distBand: '不限',
    sortMenuOpen: false, filterDrawerOpen: false,
    ptMode: 'keyword', ptText: '', ptSearched: false, ptLoading: false,
    ptLookupNote: '', ptError: '', ptResults: [], ptResultTotal: 0, ptPlatform: '', ptPlatforms: [],
    ecTaobao: false, ecTaobaoBlocked: false, couponExpanded: false
  };
}

/* 平台 Tab 记忆：每个场景记住用户上次选择；默认平台与可选项由中台下发配置决定 */
const LAST_PLATFORM_PREFIX = 'cps_last_platform_';
function pickPlatform(key, platforms, current, ignoreSaved) {
  const list = platforms || [];
  if (current && list.indexOf(current) >= 0) return current;
  if (!ignoreSaved) {
    let saved = '';
    try { saved = wx.getStorageSync(LAST_PLATFORM_PREFIX + key) || ''; } catch (e) { saved = ''; }
    if (saved && list.indexOf(saved) >= 0) return saved;
  }
  const prefer = catalog.getDefaultPlatform(key);
  if (prefer && list.indexOf(prefer) >= 0) return prefer;
  return list[0] || '';
}

/** 解析某场景的页面平台选项（中台配置优先；未配置时从商品平台推导兜底） */
function resolvePlatformTabs(key, current, opts) {
  const ignoreSaved = !!(opts && opts.ignoreSaved);
  const show = catalog.getShowPlatformTabs(key);
  let tabs = catalog.getScenePlatformTabs(key);
  let values = tabs.map(t => t.value);
  if (!values.length) {
    const derived = catalog.platformsForScene(key);
    if (derived.length) {
      values = derived;
      tabs = derived.map(v => ({ value: v, label: v, color: '#374151', enabled: true }));
    }
  }
  let platform = '';
  if (show) {
    platform = pickPlatform(key, values, current || '', ignoreSaved) || catalog.getDefaultPlatform(key) || values[0] || '';
  } else {
    const cur = String(current || '');
    if (cur && (!values.length || values.indexOf(cur) >= 0)) platform = cur;
    if (!platform) {
      const def = catalog.getDefaultPlatform(key) || '';
      if (def && (!values.length || values.indexOf(def) >= 0)) platform = def;
    }
  }
  if (platform && values.length && values.indexOf(platform) < 0) platform = '';
  return {
    show,
    tabs: show ? tabs : [],
    values,
    platform,
    label: catalog.platformLabelOf(key, platform) || platform
  };
}

/* 抖音“商品口令”卡片属于重复的商品推荐卡片：抖音真实商品现已正常展示，领券区不再重复混入商品口令活动 */
function isDouyinProductPick(a) {
  if (!a) return false;
  return /^dy_pick_/i.test(String(a.id || '')) || /打开抖音下单|抖音下单/.test(String(a.rules || ''));
}

function money(n) {
  const v = Number(n) || 0;
  return v.toFixed(v % 1 === 0 ? 0 : 1);
}

function soldNum(t) {
  const m = String(t || '').replace(/,/g, '').match(/([\d.]+)(万)?/);
  if (!m) return 0;
  return parseFloat(m[1]) * (m[2] ? 10000 : 1);
}

const CTA_TEXT = {
  waimai: '查看套餐', groupbuy: '立即抢购', hotel: '去美团预订', ticket: '去美团购票',
  instant: '去下单', movie: '去选座购票', ride: '领券出行', express: '领寄件券',
  software: '购买会员', ec: '去看看'
};

/* 酒店 / 民宿、景点门票、电影票 的美团式分类（接口未返回二级分类时按名称关键词归类） */
const HOTEL_CATS = ['全部', '酒店', '民宿'];
function hotelCatOf(p) {
  const txt = [p && p.title, p && p.brand, p && p.storeName, p && p.hotelName, p && p.spec, p && p.category].filter(Boolean).join(' ');
  return /民宿|公寓|客栈|青旅|小院|别墅|木屋|民舍|inn/i.test(txt) ? '民宿' : '酒店';
}
const TICKET_CATS = ['全部', '主题乐园', '自然人文', '博物馆', '城市观光', '演出夜游', '其他'];
function ticketCatOf(p) {
  const txt = [p && p.title, p && p.brand, p && p.storeName, p && p.city, p && p.category, ((p && p.tags) || []).join(' ')].filter(Boolean).join(' ');
  if (/乐园|迪士尼|环球|方特|长隆|欢乐谷|水世界|海洋|动物园|植物园|马戏|戏水/.test(txt)) return '主题乐园';
  if (/博物馆|纪念馆|科技馆|美术馆|展览|展馆|艺术馆/.test(txt)) return '博物馆';
  if (/演出|剧场|秀场|音乐节|灯光秀|烟花|实景|演唱会|夜场/.test(txt)) return '演出夜游';
  if (/观光|游船|夜游|轮渡|索道|缆车|画舫|游艇|游湖|游轮/.test(txt)) return '城市观光';
  if (/山|湖|古镇|寺|庙|园林|公园|湿地|森林|峡谷|溶洞|故居|遗址|古城|塔|村|瀑|岛|谷|洞|溪|陵|墙|府/.test(txt)) return '自然人文';
  return '其他';
}
const MOVIE_CATS = ['全部', '双人套餐', '单人通兑'];
function movieCatOf(a) {
  const txt = [a && a.title, a && a.rules, a && a.category].filter(Boolean).join(' ');
  if (/双人|2人|两人|情侣|双享/.test(txt)) return '双人套餐';
  return '单人通兑';
}
function movieView(a) {
  return {
    id: a.id, title: a.title, rules: a.rules || '在线选影院、影片与场次，购券后按页面指引兑换',
    image: a.image || '', cat: movieCatOf(a)
  };
}

/* ===== 美团式排序 / 价格 / 距离筛选 ===== */
const DEFAULT_SORT = { key: 'default', label: '综合排序' };
const SORT_OPTIONS = {
  waimai: [DEFAULT_SORT, { key: 'sold', label: '销量优先' }, { key: 'price_asc', label: '价格最低' }, { key: 'price_desc', label: '价格最高' }, { key: 'distance', label: '距离最近' }, { key: 'delivery', label: '配送最快' }, { key: 'minorder', label: '起送价最低' }, { key: 'rating', label: '好评优先' }],
  instant: [DEFAULT_SORT, { key: 'sold', label: '销量优先' }, { key: 'price_asc', label: '价格最低' }, { key: 'price_desc', label: '价格最高' }, { key: 'distance', label: '距离最近' }, { key: 'delivery', label: '配送最快' }, { key: 'minorder', label: '起送价最低' }, { key: 'rating', label: '好评优先' }],
  groupbuy: [DEFAULT_SORT, { key: 'sold', label: '销量优先' }, { key: 'price_asc', label: '价格最低' }, { key: 'price_desc', label: '价格最高' }, { key: 'distance', label: '距离最近' }, { key: 'discount', label: '优惠最大' }, { key: 'rating', label: '好评优先' }],
  hotel: [DEFAULT_SORT, { key: 'sold', label: '销量优先' }, { key: 'price_asc', label: '价格最低' }, { key: 'price_desc', label: '价格最高' }, { key: 'distance', label: '距离最近' }, { key: 'rating', label: '好评优先' }, { key: 'discount', label: '优惠最大' }],
  ticket: [DEFAULT_SORT, { key: 'sold', label: '销量优先' }, { key: 'price_asc', label: '价格最低' }, { key: 'price_desc', label: '价格最高' }, { key: 'distance', label: '距离最近' }, { key: 'rating', label: '好评优先' }, { key: 'discount', label: '优惠最大' }],
  ride: [DEFAULT_SORT, { key: 'sold', label: '销量优先' }, { key: 'price_asc', label: '价格最低' }, { key: 'price_desc', label: '价格最高' }, { key: 'discount', label: '优惠最大' }, { key: 'rating', label: '好评优先' }]
};
const DEFAULT_SORTS = [DEFAULT_SORT];
const PRICE_BANDS = [
  { key: '全部', label: '价格不限' },
  { key: '0-50', label: '¥50以下', min: 0, max: 50 },
  { key: '50-100', label: '¥50-100', min: 50, max: 100 },
  { key: '100-200', label: '¥100-200', min: 100, max: 200 },
  { key: '200+', label: '¥200以上', min: 200, max: Infinity }
];
const DIST_BANDS = [
  { key: '不限', label: '距离不限' },
  { key: '1', label: '1km内', km: 1 },
  { key: '2', label: '2km内', km: 2 },
  { key: '3', label: '3km内', km: 3 },
  { key: '5', label: '5km内', km: 5 },
  { key: '10', label: '10km内', km: 10 }
];
// 进入后需要精确定位来优先推荐附近好店的场景（景点按本市销量优先，不强制 GPS）
const NEARBY_GPS_SCENES = { waimai: 1, instant: 1, groupbuy: 1, hotel: 1 };
const FILTER_SCENES = { waimai: 1, instant: 1, groupbuy: 1, hotel: 1, ticket: 1, ride: 1 };

function inPriceBand(p, bandKey) {
  const b = PRICE_BANDS.find(x => x.key === bandKey);
  if (!b || b.key === '全部') return true;
  const price = Number(p && p.price) || 0;
  return price >= b.min && price < b.max;
}
function inDistBand(p, bandKey) {
  const b = DIST_BANDS.find(x => x.key === bandKey);
  if (!b || b.key === '不限') return true;
  const d = Number(p && p.distanceKm);
  if (!Number.isFinite(d) || p.distanceKm == null) return false;
  return d <= b.km;
}
function discountScore(p) {
  const price = Number(p && p.price) || 0;
  const orig = Number(p && p.origPrice) || 0;
  return orig > price ? ((orig - price) / orig) * 100 : 0;
}
function ratingNum(p) {
  const m = String((p && p.rating) || '').match(/[\d.]+/);
  return m ? parseFloat(m[0]) : 0;
}
function sortProductList(list, sortKey) {
  const arr = (list || []).slice();
  if (sortKey === 'distance') {
    arr.sort((a, b) => {
      const da = Number.isFinite(Number(a.distanceKm)) && a.distanceKm != null ? Number(a.distanceKm) : 1e9;
      const db = Number.isFinite(Number(b.distanceKm)) && b.distanceKm != null ? Number(b.distanceKm) : 1e9;
      return da - db;
    });
  } else if (sortKey === 'price_asc') {
    arr.sort((a, b) => (Number(a.price) || 0) - (Number(b.price) || 0));
  } else if (sortKey === 'price_desc') {
    arr.sort((a, b) => (Number(b.price) || 0) - (Number(a.price) || 0));
  } else if (sortKey === 'sold') {
    arr.sort((a, b) => soldNum(b.sold) - soldNum(a.sold));
  } else if (sortKey === 'discount') {
    arr.sort((a, b) => discountScore(b) - discountScore(a));
  } else if (sortKey === 'rating') {
    arr.sort((a, b) => ratingNum(b) - ratingNum(a));
  }
  return arr;
}
function sortOptionsFor(key) {
  return SORT_OPTIONS[key] || DEFAULT_SORTS;
}

function cardView(p) {
  const isWm = p.scene === 'waimai';
  const gbTag = p.scene === 'groupbuy' ? catalog.groupbuyTag(p.platform) : '';
  const wmShort = isWm ? catalog.waimaiShortName(p.platform) : '';
  const otherCity = catalog.isOtherCityProduct(p);
  const cityTag = otherCity ? (String((p.recommendation && p.recommendation.city) || p.city || '').replace(/市$/, '') + '有售') : '';
  const subBits = [p.storeName, p.rating ? '★ ' + p.rating : '', p.distanceText, cityTag].filter(Boolean);
  const metaBits = [p.rating ? '★ ' + p.rating : '', p.distanceText, p.city].filter(Boolean);
  const isHotel = p.scene === 'hotel';
  const isTicket = p.scene === 'ticket';
  const pkgCount = Number(p._pkgCount) || 0;
  // 酒店卡：酒店名称为主标题，房型 / 套餐为副标题；门票卡：景点 / 票种为主标题，城市与距离为副信息
  const title = isHotel ? (p.hotelName || p.storeName || p.title) : p.title;
  const subText = isHotel ? p.title : (isTicket ? (p.storeName || p.category || '景点门票') : (subBits.join(' · ') || p.spec));
  const metaText = isHotel
    ? [p.rating ? '★ ' + p.rating : '', p.distanceText, p.roomName || '', pkgCount > 1 ? ('共' + pkgCount + '个房型') : ''].filter(Boolean).join(' · ')
    : (isTicket ? [p.rating ? '★ ' + p.rating : '', p.distanceText, p.city].filter(Boolean).join(' · ') : '');
  return {
    id: p.id, scene: p.scene, platform: p.platform, title, spec: p.spec,
    imageUrl: p.imageUrl || '',
    subText, metaText,
    price: money(p.price), origPrice: money(p.origPrice), emoji: p.emoji, bg: p.bg, sold: p.sold || '',
    tags: (p.tags || []).slice(0, 2), storeName: p.storeName || '', city: p.city || '',
    gbTag,
    gbCls: gbTag ? catalog.groupbuyCls(p.platform) : '',
    beansText: catalog.beanBadgeText(p),
    shareText: catalog.shareBadgeText(p),
    finalText: catalog.finalPriceBadge(p),
    cta: isWm ? ('去' + wmShort + '下单') : (isHotel ? ctaFor(p, '去美团预订') : (isTicket ? ctaFor(p, '去美团购票') : (gbTag ? ('去' + gbTag + '下单') : (CTA_TEXT[p.scene] || '去看看'))))
  };
}

function ctaFor(p, fallback) {
  if (p.scene === 'hotel' || p.scene === 'ticket') {
    const label = /美团/.test(String(p.platform || '')) ? '美团' : (p.platform || '美团');
    return fallback.replace(/美团/, label);
  }
  return fallback;
}

/* ===== 空态推荐补位（同场景服务端兜底，失败回退本地候选；不虚构数据、不混平台） ===== */
function fmtNearbyDist(p) {
  if (p && p.distanceText) return p.distanceText;
  const d = Number(p && p.distanceKm);
  if (!Number.isFinite(d) || p.distanceKm == null) return '';
  return d < 1 ? Math.max(1, Math.round(d * 1000)) + 'm' : d.toFixed(1) + 'km';
}
function nearbyView(p, label, idx) {
  const v = cardView(p);
  const rec = p.recommendation || null;
  const city = (rec && rec.city) || p.city || '';
  const distText = (rec && rec.distanceText) || fmtNearbyDist(p);
  const recLabel = (rec && rec.label) || label || '';
  const bits = [recLabel, city ? city + '有售' : '', distText].filter(Boolean);
  const tagText = bits.filter((t, i) => bits.indexOf(t) === i).join(' · ');
  return Object.assign(v, { rid: 'nearby_' + idx, cityText: city, distText, recLabel, tagText });
}
function currentCityInfo() {
  const loc = location.cached() || location.current() || {};
  return { loc: loc || {}, city: (loc && loc.city) || '' };
}

/* 会员卡券页：优先展示京东 / 淘宝在售的官方会员商品（真实商品，不伪造链接） */
function buildMemberProducts() {
  const st = catalog.getState();
  const raw = (st.products || []).filter(p => p && p.scene === 'ec'
    && p.purchaseAvailable !== false
    && /^(京东|淘宝)$/.test(String(p.platform || ''))
    && catalog.isFairPrice(p)
    && /(会员(年卡|月卡|季卡)|SVIP|Keep会员|畅练卡|网盘|视频会员|音乐会员)/i.test(String(p.title || '')));
  const seen = {};
  const list = [];
  raw.forEach(p => {
    const k = String(p.platform || '') + '|' + String(p.title || '');
    if (seen[k]) return;
    seen[k] = 1;
    list.push(p);
  });
  return catalog.rankByValue(list).slice(0, 6).map(cardView);
}

// 活动归属平台：隐藏上游渠道名，按标题识别真实平台
function actPlatform(a) {
  const p = String((a && a.platform) || '');
  if (p && !/合作平台|聚推客|上游|原平台/.test(p)) return p;
  const t = String((a && a.title) || '');
  const map = [
    [/滴滴/, '滴滴出行'], [/花小猪/, '花小猪'], [/美团/, '美团'], [/同程/, '同程旅行'],
    [/飞猪/, '飞猪'], [/携程/, '携程'], [/去哪儿/, '去哪儿'], [/京东/, '京东'], [/拼多多/, '拼多多'],
    [/淘宝|天猫/, '淘宝'], [/电影|选座/, '电影票平台'], [/高德/, '高德'], [/打车|顺风车/, '打车平台']
  ];
  for (const [re, name] of map) if (re.test(t)) return name;
  return '优惠平台';
}

// 无直连商品、以活动为主要内容、点击即转链跳转的场景
const ACTIVITY_FIRST = ['ride', 'express', 'software', 'ec'];

/* ===== 精选领券入口：外卖 / 闪购 / 酒店 / 门票把对应平台高返活动做成独立入口 ===== */
const WM_ENTRIES = [
  // 霸王餐 / 试吃官力度最大，固定排在外卖领券入口最前面并做高亮样式
  { label: '霸王餐', desc: '下单试吃得返现 · 最低1元吃外卖', emoji: '🍖', badge: '力度超大', vivid: true, match: (a, t) => /霸王餐/.test(t), prefer: /美团|试吃|返现|最低1元/ },
  { label: '试吃官', desc: '下单试吃得返现 · 最低1元吃外卖', emoji: '🍱', badge: '力度超大', vivid: true, match: (a, t) => /试吃/.test(t), prefer: /美团|试吃官|返现/ },
  { label: '美团外卖红包', desc: '先领红包再下单', emoji: '🧧', match: (a, t) => /美团/.test(t) && /外卖/.test(t), prefer: /外卖推广/, avoid: /霸王餐|试吃|赏金|私域|神券包/ },
  { label: '饿了么红包', desc: '无门槛红包 / 霸王餐', emoji: '🧧', match: (a, t) => /饿了么/.test(t), prefer: /高返|红包/, avoid: /霸王餐|试吃/ },
  { label: '京东外卖', desc: '京东外卖优惠券', emoji: '🛵', match: (a, t) => /京东/.test(t) && /外卖/.test(t), prefer: /综合/ },
  { label: '大牌饮品券', desc: '奶茶咖啡到店券', emoji: '🥤', match: (a, t) => /饮品/.test(t) },
  { label: '美团神券包', desc: '神券包 / 赏金红包', emoji: '🎫', match: (a, t) => /美团/.test(t) && /神券|赏金|红包/.test(t), prefer: /神券包/ }
];
// 外卖活动力度排序：霸王餐 / 试吃 / 免单最前，其次赏金红包 / 神券包，再按美团优先
function wmActScore(a) {
  const full = [a && a.title, a && a.rules, a && a.rewardLabel].filter(Boolean).join(' ');
  let s = 0;
  if (/霸王餐/.test(full)) s += 100;
  if (/试吃/.test(full)) s += 90;
  if (/免单/.test(full)) s += 70;
  if (/赏金/.test(full)) s += 50;
  if (/神券包/.test(full)) s += 40;
  if (/最低\s*1\s*元|1元吃/.test(full)) s += 30;
  if (/美团/.test(String((a && a.title) || ''))) s += 10;
  if (/京东/.test(String((a && a.title) || ''))) s -= 5;
  if (a && a.highValue) s += 15;
  return s;
}
const INSTANT_ENTRIES = [
  { label: '美团闪购红包', desc: '天天领红包再下单', emoji: '🧧', match: (a, t) => /美团/.test(t) && /闪购/.test(t), prefer: /红包天天领|综合会场/, avoid: /神价|买药|水果|超市|屈臣氏|精选商家/ },
  { label: '超市便利店', desc: '超市便利专场券', emoji: '🏪', match: (a, t) => /超市|便利/.test(t), prefer: /超市便利店/ },
  { label: '水果生鲜', desc: '水果神券再下单', emoji: '🍉', match: (a, t) => /水果/.test(t), prefer: /水果会场/ },
  { label: '美团神价', desc: '神价频道好价', emoji: '⚡', match: (a, t) => /神价/.test(t) },
  { label: '美团买药', desc: '常用药 / 健康用品', emoji: '💊', match: (a, t) => /买药/.test(t) },
  { label: '淘宝闪购', desc: '爆品好价 / 品牌日', emoji: '🛒', match: (a, t) => /淘宝/.test(t) && /闪购/.test(t), prefer: /综合活动/, avoid: /免单/ },
  { label: '淘宝闪购免单卡', desc: '先领卡再下单', emoji: '🎟️', match: (a, t) => /淘宝/.test(t) && /免单/.test(t) }
];
const HOTEL_ENTRIES = [
  { label: '飞猪酒店特惠', desc: '热门精选天天特惠', emoji: '🏨', match: (a, t) => /飞猪/.test(t) && /酒店/.test(t), prefer: /酒店特惠/ },
  { label: '飞猪酒店闪购', desc: '限时闪促好价', emoji: '🏨', match: (a, t) => /飞猪/.test(t) && /闪购|闪促/.test(t), prefer: /闪购/ },
  { label: '飞猪百元好房', desc: '百元住好房', emoji: '💰', match: (a, t) => /百元好房/.test(t) },
  { label: '同程特价酒店', desc: '经济酒店 / 钟点房', emoji: '🏨', match: (a, t) => /同程/.test(t) && /酒店/.test(t), prefer: /特价酒店/ },
  { label: '滴滴酒店新客', desc: '酒店新客礼', emoji: '🚕', match: (a, t) => /滴滴/.test(t) && /酒店/.test(t) }
];
const TICKET_ENTRIES = [
  { label: '飞猪特价门票', desc: '特价门票先领券', emoji: '🎫', match: (a, t) => /特价门票/.test(t) },
  { label: '大牌乐园', desc: '乐园限时热销', emoji: '🎡', match: (a, t) => /大牌乐园|乐园/.test(t), prefer: /限时热销/ },
  { label: '飞猪门票', desc: '景点门票优惠', emoji: '🎟️', match: (a, t) => /飞猪/.test(t) && /门票/.test(t), avoid: /特价/, prefer: /门票活动/ },
  { label: '飞猪度假', desc: '度假会场好价', emoji: '🏖️', match: (a, t) => /度假/.test(t) }
];

function entryScore(def, a) {
  const title = String((a && a.title) || '');
  const full = [title, a && a.rules].filter(Boolean).join(' ');
  let s = 0;
  if (def.prefer && def.prefer.test(title)) s += 20;
  else if (def.prefer && def.prefer.test(full)) s += 8;
  if (def.avoid && def.avoid.test(full)) s -= 10;
  return s;
}
function pickEntries(defs, pool) {
  const used = {};
  const out = [];
  (defs || []).forEach(def => {
    const list = (pool || []).filter(a => {
      if (!a || used[String(a.id)]) return false;
      const text = [a.platform, a.title, a.rules].filter(Boolean).join(' ');
      return def.match(a, text);
    }).slice().sort((a, b) => (entryScore(def, b) - entryScore(def, a)) || ((Number(a.actId) || 9999) - (Number(b.actId) || 9999)));
    const a = list[0];
    if (!a) return;
    used[String(a.id)] = 1;
    out.push({
      id: a.id, label: def.label, desc: def.desc, emoji: def.emoji,
      rewardLabel: def.badge || a.rewardLabel || '', go: !!a.highValue || !!def.vivid,
      hot: !!def.vivid
    });
  });
  return out;
}

function actView(a) {
  const sc = catalog.scene(a.scene || 'ec');
  const platform = actPlatform(a);
  const highValue = !!a.highValue;
  const fullText = [a.title, a.rules, a.rewardLabel].filter(Boolean).join(' ');
  // 高力度活动（霸王餐 / 试吃 / 免单 / 赏金红包等）高亮展示，让用户一眼感知优惠力度
  const hot = /霸王餐|试吃|免单/.test(fullText) || (highValue && /赏金|神券包/.test(fullText));
  return {
    id: a.id, title: a.title, rules: a.rules || '以活动页规则为准',
    image: a.image || '', sceneName: sc.name || '优惠活动',
    platform,
    highValue,
    hot,
    emoji: (() => {
      const t = String(a.title || '');
      if (/外卖/.test(t)) return '🥡';
      if (/酒店|民宿/.test(t)) return '🏨';
      if (/门票|景点|乐园|度假/.test(t)) return '🎫';
      if (/电影/.test(t)) return '🎬';
      if (/打车|出行|加油|租车/.test(t)) return '🚗';
      if (/快递|寄件/.test(t)) return '📦';
      if (/会员|视频|音乐/.test(t)) return '👑';
      if (/咖啡|奶茶|火锅|美食|霸王餐|试吃|团购|吃喝/.test(t)) return '🍔';
      if (/红包|神券|福利/.test(t)) return '🧧';
      return '🎟️';
    })(),
    rewardLabel: a.rewardLabel || (highValue ? '高返' : '')
  };
}

function compactCount(v) {
  const n = Number(String(v || '').replace(/,/g, ''));
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n >= 10000) return (Math.round(n / 1000) / 10).toFixed(1).replace(/\.0$/, '') + '万+';
  return String(Math.round(n));
}
function offerView(o) {
  const p = catalog.getProduct(o.pid) || {};
  // 服务端翻页加载的商品不在本地目录里，动作说明用 offer 自身字段兜底，避免按钮文案退化成通用“领取优惠券”
  const info = catalog.actionInfo(catalog.getProduct(o.pid) || o, o.platform);
  const coupon = Number(o.coupon || 0);
  return {
    id: o.id, pid: o.pid, platform: o.platform, title: o.title, spec: o.spec,
    imageUrl: o.imageUrl || p.imageUrl || '',
    price: money(o.price), origPrice: money(o.origPrice), emoji: o.emoji, bg: o.bg,
    brand: o.brand || p.brand || '', shopName: o.shopName || p.shopName || '',
    tags: (o.tags || []).filter(t => t && t !== '直连同步').slice(0, 2),
    couponText: coupon > 0 ? '券 ¥' + money(coupon) : '',
    promo: o.promoLabel || (o.promotionLabels && o.promotionLabels[0]) || '',
    soldText: o.sold ? '月销 ' + compactCount(o.sold) : '',
    commentsText: o.comments ? compactCount(o.comments) + '条评价' : '',
    goodRateText: o.goodRate ? o.goodRate + '%好评' : '',
    rating: o.rating ? '★ ' + o.rating : '',
    taobao: !!o.taobao,
    beansText: catalog.beanBadgeText(o),
    finalText: catalog.finalPriceBadge(o),
    shareText: catalog.shareBadgeText(o),
    cta: info.type === 'copy_code' ? '复制淘口令' : (info.type === 'direct' ? ('去' + o.platform + '下单') : ('领券去' + o.platform))
  };
}

/** 服务端分页返回的电商商品转成 ecOffers 同结构，供 offerView 统一渲染 */
function ecOfferOf(p) {
  return {
    id: p.id + '__' + p.platform, pid: p.id, scene: p.scene || 'ec', platform: p.platform,
    price: p.price, origPrice: p.origPrice, coupon: p.coupon,
    title: p.title, spec: p.spec, brand: p.brand, emoji: p.emoji, bg: p.bg, tags: p.tags,
    imageUrl: p.imageUrl || '', distanceText: p.distanceText || '', storeName: p.storeName || '',
    category: p.category, sold: p.sold, shop: p.storeName || p.brand || '',
    rating: p.rating || '', comments: p.comments || 0, goodRate: p.goodRate || 0,
    categoryPath: p.categoryPath || [], images: p.images || [], couponList: p.couponList || [],
    promotionLabels: p.promotionLabels || [], promoLabel: (p.promo && p.promo.label) || '',
    purchasePriceCents: p.purchasePriceCents || 0, thresholdPriceCents: p.thresholdPriceCents || 0,
    shopInfo: p.shop || null, purchaseAvailable: p.purchaseAvailable !== false,
    purchaseNotice: p.purchaseNotice || '', estimateBeans: p.estimateBeans || 0, estimateAmount: p.estimateAmount || '',
    shareEstimateBeans: p.shareEstimateBeans || 0, shareEstimateAmount: p.shareEstimateAmount || '',
    sharePreviewBeans: p.sharePreviewBeans || 0, sharePreviewAmount: p.sharePreviewAmount || '',
    shareOpened: p.shareOpened === true,
    taobao: catalog.isTaobaoPlatform(p.platform, p.channelKey), linkCapability: p.linkCapability
  };
}

Page({
  data: {
    key: 'waimai',
    scene: {},
    note: '',
    isTravel: false,
    isPriceTool: false,
    isEc: false,
    // 本地生活 / 酒店民宿 / 景点门票：始终展示搜索框 + 领券入口 + 品类商品，不因暂无商品隐藏
    productFirst: false,
    // 有限商品列表是否已全部展示完（全部展示完才承接底部“猜你喜欢”）
    listAllShown: true,
    loading: true,
    // 上拉加载更多动画：触底再上滑时列表回弹一下 + 文案变旋转圆圈
    loadingMore: false,
    bounce: false,
    loadingText: '',
    offline: false,
    kw: '',
    placeholder: '',
    platform: '',
    platformLabel: '',
    platforms: [],
    platformTabs: [],
    emptyTitle: '',
    emptyDesc: '',
    cat: '全部',
    cats: ['全部'],
    sort: '综合',
    sorts: ['综合', '券后价', '销量'],
    sortKey: 'default',
    sortOptions: DEFAULT_SORTS,
    sortMenuOpen: false,
    filterDrawerOpen: false,
    pddSortMenuOptions: [],
    pddCurrentSortKey: 'default',
    pddComprehensiveActive: true,
    pddSoldActive: false,
    pddPriceDir: '',
    pddActiveFilterCount: 0,
    pddPriceBandLabel: '',
    pddDistBandLabel: '',
    priceBands: PRICE_BANDS,
    priceBand: '全部',
    distBands: DIST_BANDS,
    distBand: '不限',
    showDist: false,
    showFilter: false,
    products: [],
    nearbyProducts: [],
    nearbyTitle: '',
    nearbySub: '',
    nearbyLoading: false,
    locHintAction: false,
    productTotal: 0,
    offers: [],
    offerTotal: 0,
    dyPicks: [],
    acts: [],
    actsShow: [],
    quickShow: [],
    couponMore: 0,
    couponTotal: 0,
    couponExpanded: false,
    actsGo: false,
    quickEntries: [],
    memberProducts: [],
    wmBannerGo: false,
    // 底部猜你喜欢使用的平台上下文
    recoPlatform: '',
    movieActs: [],
    movieCats: ['全部'],
    movieCat: '全部',
    /* 旅行入口 */
    travelEntries: [],
    travelActs: [],
    travelSheet: null,
    /* 查券找券 */
    ptMode: 'keyword',
    ptText: '',
    ptSearched: false,
    ptLoading: false,
    ptLookupNote: '',
    ptError: '',
    ptResults: [],
    ptResultTotal: 0,
    ptPlatform: '',
    ptPlatforms: [],
    ptTaobaoTip: true,
    ecTaobao: false,
    ecTaobaoBlocked: false,
    ecHeadShow: true,
    recoExcludeIds: '',
    ptSort: '券后价',
    emptyActivityId: '',
    emptyActivityTitle: '',
    wmBannerActivityId: '',
    wmBannerTag: '外卖红包',
    wmBannerTitle: '先领外卖红包，再看今日外卖套餐',
    recoSeed: 0,
    locHint: '按平台分开展示 · 不做跨平台混排与比较'
  },
  onLoad(query) {
    share.init(this, query);
    this._pageVisible = true;
    const key = (query && query.key) || 'waimai';
    const sc = catalog.scene(key);
    // 查返利已替代原查券找券：旧入口统一跳到查返利页
    if (sc.key === 'price-tool') {
      wx.redirectTo({ url: '/pages/rebate/rebate' });
      return;
    }
    const initPlat = resolvePlatformTabs(sc.key, '', { ignoreSaved: true });
    this.setData(Object.assign({}, defaultSceneFilters(sc.key), {
      key: sc.key,
      scene: sc,
      note: catalog.SCENE_NOTES[sc.key] || '',
      isTravel: sc.key === 'travel',
      isPriceTool: sc.key === 'price-tool',
      isEc: sc.key === 'ec',
      productFirst: sc.key === 'groupbuy' || sc.key === 'waimai' || sc.key === 'instant' || sc.key === 'hotel' || sc.key === 'ticket',
      placeholder: PLACEHOLDERS[sc.key] || '搜索优惠',
      cats: SCENE_CATS[sc.key] || ['全部'],
      platform: initPlat.platform,
      platforms: initPlat.values,
      platformTabs: initPlat.tabs,
      platformLabel: initPlat.label,
      recoSeed: Math.floor(Math.random() * 997) + 1
    }));
    wx.setNavigationBarTitle({ title: sc.name || '优惠频道' });
    // 同城 + 同频道快照秒开：延后到跳转转场开始后再恢复，避免 onLoad 里同步读存储 + 大 setData 阻塞转场（安卓点功能“卡一下才跳”）
    this._snapTimer = setTimeout(() => {
      this._snapTimer = null;
      if (this._unloaded || this._freshApplied) return;
      try {
        const loc0 = location.cached() || {};
        const cached = pageCache.get('scene:' + sc.key + ':' + String(loc0.city || ''));
        if (cached && cached.key === sc.key) {
          this._hasView = true;
          const base = this.data;
          // 重新打开功能页不保留上次搜索词/筛选条件/平台 Tab：快照只做首屏秒开，筛选与搜索状态统一回到默认
          const snap = resolvePlatformTabs(sc.key, '', { ignoreSaved: true });
          this.setData(Object.assign({}, cached, defaultSceneFilters(sc.key), {
            key: sc.key, scene: sc, note: catalog.SCENE_NOTES[sc.key] || '',
            isTravel: sc.key === 'travel', isPriceTool: sc.key === 'price-tool', isEc: sc.key === 'ec',
            productFirst: sc.key === 'groupbuy' || sc.key === 'waimai' || sc.key === 'instant' || sc.key === 'hotel' || sc.key === 'ticket',
            placeholder: PLACEHOLDERS[sc.key] || '搜索优惠', cats: SCENE_CATS[sc.key] || ['全部'],
            platform: snap.platform,
            platforms: snap.values,
            platformTabs: snap.tabs,
            platformLabel: snap.label,
            // 沿用快照的排序 seed，刷新后列表顺序与快照一致，避免重排闪烁；领券通道进入时默认折叠
            recoSeed: cached.recoSeed || base.recoSeed, couponExpanded: false, loading: false, loadingText: ''
          }), () => {
            this._couponActs = this.data.acts || [];
            this._couponQuick = this.data.quickEntries || [];
            this._userPickedDist = false;
            this._ptLookupViews = null;
            this._ptAll = null;
            this.applyCouponView();
          });
        }
      } catch (e) { /* 快照异常不影响正常加载 */ }
    }, 30);
    // 目录更新（本地缓存秒开 / 首页兜底 / 增量同步）时立即重绘，即使 refresh 仍在等待网络也让商品先进来
    this._offUpdate = catalog.onUpdate(() => {
      if (!this.data.scene) return;
      // 首次进入转场尚未完成时不重算列表，等 onReady 后的刷新统一绘制，避免阻塞跳转动画
      if (!this._ready) return;
      // 页面被更深的页面盖住时不做筛选与 setData，避免占用 JS 线程拖慢跳转；回到本页时再补算
      if (this._pageVisible === false) { this._pendingApply = true; return; }
      // bootstrap/首页兜底/增量数据到达即撤销整页 loading，不等完整目录同步完成
      const stNow = catalog.getState() || {};
      if (this.data.loading && Array.isArray(stNow.products) && stNow.products.length) {
        this.setData({ loading: false, loadingText: '' });
      }
      // 后台目录增量刷新时保留用户已上拉加载的分页进度，避免列表被重置回第一页
      if (this._loadedOnce) {
        this._keepPagesNext = {
          list: Math.max(PAGE_SIZE, this._listShown || PAGE_SIZE),
          offer: Math.max(PAGE_SIZE, this._offerShown || PAGE_SIZE)
        };
      }
      try { this.applyFilters(); } catch (e) { /* 单个回调异常不影响页面 */ }
    });
  },
  onUnload() {
    this._unloaded = true;
    if (this._snapTimer) { clearTimeout(this._snapTimer); this._snapTimer = null; }
    if (this._refreshTimer) { clearTimeout(this._refreshTimer); this._refreshTimer = null; }
    if (this._offUpdate) { this._offUpdate(); this._offUpdate = null; }
  },
  onHide() {
    this._pageVisible = false;
    if (this._refreshTimer) { clearTimeout(this._refreshTimer); this._refreshTimer = null; }
  },
  onReady() {
    // 首帧渲染（转场基本完成）后再开始目录刷新与重计算，保证点击功能后立刻有转场反馈
    this._ready = true;
    if (this._pendingShowRefresh) {
      this._pendingShowRefresh = false;
      this._scheduleRefresh(90);
    }
  },
  /** 延后到页面转场渲染完成后再跑刷新，避免在跳转瞬间做大量本地筛选阻塞转场 */
  _scheduleRefresh(delay) {
    if (this._refreshTimer) return;
    this._refreshTimer = setTimeout(() => {
      this._refreshTimer = null;
      if (this._pageVisible === false || this._unloaded) return;
      this.refresh(false);
    }, delay == null ? 60 : delay);
  },
  onShow() {
    this._pageVisible = true;
    this._maybeResetOnHome();
    // 首次进入等 onReady（转场完成）再刷新，避免刷新计算与跳转动画抢主线程
    if (!this._ready) {
      this._pendingShowRefresh = true;
    } else {
      this._scheduleRefresh(80);
    }
    if (this._pendingApply) {
      this._pendingApply = false;
      setTimeout(() => { try { if (this._pageVisible !== false) this.applyFilters(); } catch (e) { /* 忽略 */ } }, 120);
    }
  },
  /** 已关闭微信 GPS 定位申请：不触发位置权限，点击定位统一引导到城市页手动选择小区 / 街道（高德解析坐标） */
  async tapNearbyLocate() {
    const cur = location.cached() || location.current();
    if (cur && cur.precise && cur.lat != null && cur.lng != null) {
      // 已有精确位置时走非强制刷新：复用本地目录并只叠加新网格附近商品，不整页重载
      this.refresh(false);
      return;
    }
    wx.navigateTo({ url: '/pages/city/city' });
  },
  /** 从主页重新进入频道页时恢复默认状态：清空搜索词、品类、排序、价格/距离筛选与查券结果，平台回到默认 Tab */
  _maybeResetOnHome() {
    const app = getApp();
    const seq = (app && app.globalData && app.globalData.homeSeq) || 0;
    if (this._homeSeq === seq) return;
    this._homeSeq = seq;
    const d = this.data;
    if (!d.key) return;
    // 首次进入时 onLoad 已按默认筛选初始化，无需再重置一次并触发整页重算
    if (!this._ready) return;
    this._searchSeq = (this._searchSeq || 0) + 1;
    this._userPickedDist = false;
    this._ptLookupViews = null;
    this._ptAll = null;
    if (catalog.clearRemoteSearch) catalog.clearRemoteSearch();
    const snap = resolvePlatformTabs(d.key, '', { ignoreSaved: true });
    this._listShown = PAGE_SIZE;
    this._offerShown = PAGE_SIZE;
    this.setData(Object.assign({}, defaultSceneFilters(d.key), {
      platform: snap.platform,
      platforms: snap.values,
      platformTabs: snap.tabs,
      platformLabel: snap.label
    }), () => { try { this.applyFilters(); } catch (e) { /* 忽略 */ } });
  },
  async refresh(force) {
    if (force) {
      this._nearbyCache = {};
      this._fallbackSig = '';
      this._wmFbSig = '';
    }
    // 等待启动时的 IP 城市识别完成，再按 IP 城市加载当地商品
    const app = getApp();
    if (app && app.globalData && app.globalData.ipPending && app.globalData.ipReady) {
      try { await app.globalData.ipReady; } catch (e) { /* 忽略 */ }
    }
    // 后台识别到不同城市后再切换刷新
    if ((!location.cached() || (location.isIpRefreshing && location.isIpRefreshing())) && !this._cityDetectPending) {
      this._cityDetectPending = true;
      location.ensureCity().then((loc) => {
        this._cityDetectPending = false;
        const got = (loc && loc.city) || (location.current() || {}).city || '';
        if (got && got !== (this._locCity || '')) this.refresh(false);
      }).catch(() => { this._cityDetectPending = false; });
    }
    const locNow = location.cached() || location.current();
    const cityNow = (locNow && locNow.city) || '';
    const cityChanged = !!(this._locCity && cityNow && this._locCity !== cityNow);
    this._locCity = cityNow || this._locCity || '';
    // 已有快照内容时不再让整页进入 loading 占位，仅在顶部显示细进度条（切城/首次进入保底提示）
    const needProgress = cityChanged || ((!this._loadedOnce || !!force) && !this._hasView);
    if (needProgress) {
      this.setData({ loading: true, loadingText: `正在加载${cityNow || '当前城市'}优惠…` });
    }
    this._refreshing = true;
    // 首次进入且无快照：先用本地已有目录数据立即渲染一版，再等待网络增量同步刷新，避免白屏等待
    if (!this._hasView) {
      try { this.applyFilters(); } catch (e) { /* 本地数据尚未就绪时忽略 */ }
    }
    let st;
    try {
      st = await catalog.load(!!force);
    } catch (e) {
      // 网络异常不阻断页面渲染：沿用已有目录数据继续展示，避免页面停留在无商品状态
      st = catalog.getState() || {};
    } finally {
      this._refreshing = false;
    }
    this._freshApplied = true;
    this._loadedOnce = true;
    // 外卖横幅优先匹配外卖平台（当前外卖商品为美团）：优先美团外卖红包/霸王餐/试吃，不再默认跳到京东券
    const wmScore = a => {
      const t = String((a && a.title) || '');
      let s = 0;
      if (/美团/.test(t)) s += 10;
      if (/外卖|红包|神券|券|优惠/.test(t)) s += 4;
      if (/霸王餐|试吃/.test(t)) s += 20;
      if (/京东/.test(t)) s -= 6;
      return s;
    };
    const wmActs = (st.activities || []).filter(a => a && a.scene === 'waimai' && catalog.activityHasLink(a))
      .slice().sort((a, b) => wmScore(b) - wmScore(a));
    const wmAct = wmActs[0];
    const wmIsMeituan = !!(wmAct && /美团/.test(String(wmAct.title || '')));
    const wmIsJd = !!(wmAct && /京东/.test(String(wmAct.title || '')));
    const wmBannerTag = wmIsMeituan ? '美团外卖' : (wmIsJd ? '京东外卖' : '外卖红包');
    const wmBannerTitle = wmIsMeituan ? '美团外卖红包 / 霸王餐 · 先领券再下单'
      : (wmIsJd ? '京东外卖红包 · 先领券再下单' : '先领外卖红包，再看今日外卖套餐');
    this.setData({ loading: false, loadingText: '', offline: !!st.offline, wmBannerActivityId: wmAct ? wmAct.id : '', wmBannerGo: !!(wmAct && wmAct.highValue), wmBannerTag, wmBannerTitle });
    if (this.data.isTravel) { this.buildTravel(); this._saveSceneSnap(cityNow); return; }
    if (this.data.isPriceTool) { return; }
    // 各品类领券活动（打车 / 会员 / 快递 / 电商等无直连商品时由活动入口承接，转链记录用户推广位）
    const key = this.data.key;
    const linkedActs = (st.activities || []).filter(a => a && catalog.activityHasLink(a));
    // 精选领券入口：外卖 / 闪购 / 酒店 / 门票把对应平台活动前置为独立入口
    let quickEntries = [];
    // 优先使用服务端下发的场景领券入口（换活动/改文案只改服务端，无需小程序发版）；旧版/离线时回退本地规则
    const srvEntries = catalog.getServerActivityEntries ? catalog.getServerActivityEntries() : null;
    const srvFor = (k) => (srvEntries && Array.isArray(srvEntries[k]) && srvEntries[k].length ? srvEntries[k] : null);
    if (key === 'waimai') quickEntries = srvFor('waimai') || pickEntries(WM_ENTRIES, linkedActs.filter(a => a.scene === 'waimai'));
    else if (key === 'instant') quickEntries = srvFor('instant') || pickEntries(INSTANT_ENTRIES, linkedActs.filter(a => a.scene === 'instant'));
    else if (key === 'hotel') quickEntries = srvFor('hotel') || pickEntries(HOTEL_ENTRIES, linkedActs.filter(a => a.scene === 'hotel' || (a.scene === 'travel' && /酒店/.test(String(a.title || '')))));
    else if (key === 'ticket') quickEntries = srvFor('ticket') || pickEntries(TICKET_ENTRIES, linkedActs.filter(a => a.scene === 'ticket'));
    // 团购场景页不再展示“大牌点餐”入口（品牌官方点餐仅在首页入口/品牌详情页按城市可用性承接）
    const memberProducts = key === 'software' ? buildMemberProducts() : [];
    let acts = (key === 'travel' || key === 'movie')
      ? []
      : linkedActs.filter(a => a.scene === key);
    // 外卖领券活动排序：霸王餐 / 试吃等高力度活动排最前，且先排序再截断避免被截掉
    if (key === 'waimai') {
      acts = acts.slice().sort((a, b) => (wmActScore(b) - wmActScore(a)) || ((Number(a.actId) || 9999) - (Number(b.actId) || 9999)));
    }
    acts = acts.slice(0, 24);
    if (key === 'groupbuy') {
      const groupActScore = a => {
        const t = String(a.title || '');
        let s = 0;
        if (/团购|红包|神券|福利|吃喝玩乐/.test(t)) s += 5;
        if (/霸王餐|试吃|赏金|免单/.test(t)) s += 2;
        return s;
      };
      // 团购场景页不展示大牌点餐入口：过滤掉品牌官方在线点餐活动，只保留团购领券活动
      const brandNames = catalog.brandDeals().map(d => d.brand);
      acts = acts.filter(a => {
        const text = [a.platform, a.title].filter(Boolean).join(' ');
        if (/在线点餐|在线点单|点餐CPS/i.test(text)) return false;
        return !brandNames.some(b => {
          if (b === '奈雪的茶') return /奈雪/.test(text);
          if (b === '瑞幸') return /瑞幸|luckin/i.test(text);
          if (b === '库迪') return /库迪/.test(text);
          return text.indexOf(b) >= 0;
        });
      }).sort((a, b) => groupActScore(b) - groupActScore(a));
    }
    // 会员卡券：上游存在多个同名同平台的「会员卡券活动」，只保留一个卡片
    if (key === 'software') {
      const seenAct = {};
      acts = acts.filter(a => {
        const k = String(a.title || '') + '|' + String(a.platform || '');
        if (seenAct[k]) return false;
        seenAct[k] = 1;
        return true;
      });
    }
    if (quickEntries.length) {
      const usedIds = {};
      quickEntries.forEach(e => { usedIds[String(e.id)] = 1; });
      const rest = acts.filter(a => !usedIds[String(a.id)]);
      if (rest.length) acts = rest;
    }
    const cta = key === 'ride' ? '去使用' : (key === 'express' || key === 'software' ? '去领取' : '领券');
    const actsGo = ACTIVITY_FIRST.indexOf(key) >= 0;
    const mappedActs = acts.map(a => {
      const v = actView(a);
      return Object.assign(v, {
        cta: (a.highValue || v.hot) ? (key === 'ride' ? '去使用' : '去领取') : cta,
        go: actsGo || !!a.highValue || !!v.hot
      });
    });
    if (key === 'ec') {
      // 电商 Tab 活动按平台（京东 / 淘宝）分开展示，交由 applyFilters 统一裁剪
      this._ecActs = mappedActs;
      this._couponActs = mappedActs;
      this._couponQuick = [];
      // 预取领券入口：点击活动卡直接跳转对应小程序，不再经过活动详情中转页
      directJump.prefetchActivities(mappedActs.slice(0, 8));
      this.setData({ actsGo, quickEntries, memberProducts }, () => { this.applyFilters(); this._saveSceneSnap(cityNow); });
      return;
    }
    // 券卡默认折叠展示前 4 个，避免首屏被领券渠道占满；点“展开全部”查看所有领券渠道
    this._couponActs = mappedActs;
    this._couponQuick = quickEntries;
    this.setData({
      // 高返 / 新客奖励活动（含打车 CPA 券）与场景券放在一起，点击直接生成专属入口并优先跳小程序
      acts: mappedActs,
      actsGo, quickEntries, memberProducts
    });
    // 预取首屏可见领券入口的目标小程序地址：用户点击时直接跳转，无需多等一步
    directJump.prefetchActivities(quickEntries.slice(0, 4).map(e => e.id).concat(mappedActs.slice(0, 4).map(a => a.id)));
    // 先更新领券数据再计算商品列表的平台领券入口，避免切换京东 / 饿了么时取到旧活动列表为空
    this.applyCouponView();
    this.applyFilters();
    this._saveSceneSnap(cityNow);
  },
  _saveSceneSnap(city) {
    try {
      const key = this.data.key;
      if (!key) return;
      // 快照只用于首屏秒开：不保存搜索词/筛选/抽屉等临时态，数组裁到首屏长度，避免体积过大拖慢安卓端点击进入
      const d = this.data;
      const cap = (arr, n) => (Array.isArray(arr) ? arr.slice(0, n) : []);
      const snap = Object.assign({}, defaultSceneFilters(key), {
        key: d.key, scene: d.scene, note: d.note, isTravel: d.isTravel, isPriceTool: d.isPriceTool, isEc: d.isEc,
        productFirst: d.productFirst, offline: d.offline, placeholder: d.placeholder,
        platform: d.platform, platformLabel: d.platformLabel, platforms: cap(d.platforms, 12), platformTabs: cap(d.platformTabs, 12),
        cats: cap(d.cats, 12), products: cap(d.products, PAGE_SIZE), productTotal: d.productTotal,
        nearbyProducts: cap(d.nearbyProducts, PAGE_SIZE), nearbyTitle: d.nearbyTitle, nearbySub: d.nearbySub,
        locHintAction: d.locHintAction, offers: cap(d.offers, PAGE_SIZE), offerTotal: d.offerTotal,
        dyPicks: cap(d.dyPicks, 8), acts: cap(d.acts, 24), actsShow: cap(d.actsShow, 8),
        quickShow: cap(d.quickShow, 8), couponMore: d.couponMore, couponTotal: d.couponTotal,
        actsGo: d.actsGo, quickEntries: cap(d.quickEntries, 12), memberProducts: cap(d.memberProducts, 12),
        wmBannerGo: d.wmBannerGo, wmBannerActivityId: d.wmBannerActivityId,
        wmBannerTag: d.wmBannerTag, wmBannerTitle: d.wmBannerTitle,
        recoExcludeIds: d.recoExcludeIds, recoSeed: d.recoSeed, locHint: d.locHint,
        loading: false, loadingText: '', loadingMore: false, bounce: false
      });
      pageCache.set('scene:' + key + ':' + String(city || ''), snap);
    } catch (e) { /* 忽略快照写入异常 */ }
  },
  applyCouponView() {
    const LIMIT = 4;
    const key = this.data.key;
    const expanded = !!this.data.couponExpanded;
    // 所有场景（含外卖 / 闪购）进入时领券通道默认折叠：快捷入口 + 活动券合计只展示前 4 个，用户点击后再展开
    // 外卖不再按平台拆分：美团 / 饿了么 / 京东的活动合并展示
    const actsAll = this._couponActs || [];
    const quickAll = this._couponQuick || [];
    const total = actsAll.length + quickAll.length;
    const quickShow = expanded ? quickAll : quickAll.slice(0, LIMIT);
    const remain = expanded ? actsAll.length : Math.max(0, LIMIT - quickShow.length);
    const actsShow = expanded ? actsAll : actsAll.slice(0, remain);
    const hidden = total - actsShow.length - quickShow.length;
    this.setData({
      actsShow,
      quickShow,
      couponTotal: total,
      couponMore: expanded ? (hidden > 0 || total > LIMIT ? 1 : 0) : hidden,
      couponExpanded: expanded
    });
  },
  toggleCoupons() {
    // 快照秒开阶段目录还没刷新完成时，先触发刷新再展开，避免展开后列表被空数据覆盖
    if (!this._couponQuick && !this._couponActs) {
      this.setData({ couponExpanded: true });
      this.refresh(false);
      return;
    }
    const next = !this.data.couponExpanded;
    this.setData({ couponExpanded: next }, () => {
      this.applyCouponView();
      if (next) {
        const ids = (this._couponQuick || []).map(e => e.id).concat((this._couponActs || []).map(a => a.id));
        directJump.prefetchActivities(ids);
      }
    });
  },
  /** 领券活动直达：入口已预取时同步跳目标小程序；未就绪时进入活动页（点击立即领券下单也会直接打开） */
  goActivityDirect(id, go, act) {
    if (!id) return;
    if (directJump.openActivity(id, { act })) return;
    directJump.prefetchActivity(id).catch(() => null);
    wx.navigateTo({ url: '/pages/activity/activity?id=' + encodeURIComponent(id) + (go ? '&go=1' : '') });
  },
  openAct(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    const rawGo = e.currentTarget.dataset.go;
    // 显式传入 go=0 时只进活动详情（如品牌点餐），不再自动转链；未传时沿用场景默认策略
    let go;
    if (rawGo === '0' || rawGo === 0 || rawGo === false || rawGo === 'false') go = false;
    else if (rawGo === '1' || rawGo === 1 || rawGo === true || rawGo === 'true') go = true;
    else go = !!this.data.actsGo;
    const act = (this._couponQuick || []).concat(this._couponActs || []).find(x => String(x && x.id) === String(id));
    this.goActivityDirect(id, go, act);
  },
  onPullDownRefresh() {
    this.refresh(true).then(() => { if (wx.stopPullDownRefresh) wx.stopPullDownRefresh(); });
  },
  triggerBounce() {
    if (this._bounceTimer) clearTimeout(this._bounceTimer);
    this.setData({ bounce: true });
    this._bounceTimer = setTimeout(() => {
      this._bounceTimer = null;
      this.setData({ bounce: false });
    }, 480);
  },
  _activePageSpec() {
    const key = this.data.key;
    if (key === 'ec') return { field: 'offers', all: this._offerAll, shownKey: '_offerShown', size: PAGE_SIZE };
    if (key === 'price-tool') return { field: 'ptResults', all: this._ptAll, shownKey: '_ptShown', size: PAGE_SIZE };
    if (key !== 'movie' && !this.data.isTravel) return { field: 'products', all: this._listAll, shownKey: '_listShown', size: PAGE_SIZE };
    return null;
  },
  appendPageAnimated() {
    const spec = this._activePageSpec();
    if (!spec || this._pageMoreTimer) return;
    const shown = this[spec.shownKey] || 0;
    const localMore = Array.isArray(spec.all) && shown < spec.all.length;
    if (!localMore) {
      // 本地缓存商品已全部展示：电商/外卖不搜索时继续从服务端翻页加载平台商品，全部加载完才承接“猜你喜欢”
      if (this._remoteMore()) this._loadRemoteNext();
      return;
    }
    this.triggerBounce();
    this.setData({ loadingMore: true });
    this._pageMoreTimer = setTimeout(() => {
      this._pageMoreTimer = null;
      const cur = this._activePageSpec();
      if (cur) this.appendPage(cur.field, cur.all, cur.shownKey, cur.size);
      this.setData({ loadingMore: false });
    }, 260);
  },
  onReachBottom() {
    this.appendPageAnimated();
    // 商品未全部展示完时只继续加载本页商品；全部展示完后再加载底部“猜你喜欢”
    if (!this.data.listAllShown) return;
    const c = this.selectComponent('#ecReco');
    if (c && c.loadMore) c.loadMore();
  },
  /** 滚动兜底：部分机型 onReachBottom 触发不稳定，滚动接近页面底部时主动加载下一页 */
  onPageScroll(e) {
    const now = Date.now();
    if (this._scrollAt && now - this._scrollAt < 120) return;
    this._scrollAt = now;
    let winH = this._winHeight || 0;
    if (!winH) {
      try {
        const info = typeof wx.getWindowInfo === 'function' ? wx.getWindowInfo() : wx.getSystemInfoSync();
        winH = (info && info.windowHeight) || 640;
        this._winHeight = winH;
      } catch (err) { winH = 640; this._winHeight = 640; }
    }
    const top = Number(e && e.scrollTop) || 0;
    this._lastScrollTop = top;
    if (!this._pageHeight || now - (this._pageHeightAt || 0) > 1200) {
      this._pageHeightAt = now;
      try {
        wx.createSelectorQuery().in(this).select('.page').boundingClientRect((rect) => {
          if (rect && rect.height) {
            this._pageHeight = rect.height;
            if ((this._lastScrollTop || 0) + winH + 160 >= rect.height) this.loadMoreTap();
          }
        }).exec();
      } catch (err) { /* 个别基础库不支持时由 onReachBottom / 点击兜底 */ }
    }
    if (this._pageHeight && top + winH + 160 >= this._pageHeight) this.loadMoreTap();
  },
  /** 触底加载兜底：点击“上拉或点击加载更多”区域也能继续加载，避免个别机型触底事件未触发 */
  loadMoreTap() {
    const spec = this._activePageSpec();
    if (spec && ((Array.isArray(spec.all) && (this[spec.shownKey] || 0) < spec.all.length) || this._remoteMore())) {
      this.appendPageAnimated();
      return;
    }
    if (this.data.listAllShown) {
      const c = this.selectComponent('#ecReco');
      if (c && c.loadMore) c.loadMore();
    }
  },
  /* ===== 电商/外卖无限下滑：本地目录展示完后继续按页拉取服务端平台商品 ===== */
  _remoteMore() {
    const r = this._remote;
    return !!(r && r.key === this.data.key && !r.kw && !r.done);
  },
  _initRemote(ctx, localIds) {
    const sig = [ctx.key, ctx.platform || '', ctx.cat || '全部', ctx.priceBand || '全部', ctx.distBand || '不限', ctx.kw || '', ctx.sort || ctx.sortKey || ''].join('|');
    if (this._remote && this._remote.sig === sig) return this._remote;
    // 线上诊断：同一场景的远程流被重置（正常只在切换平台/筛选时发生）
    const old = this._remote;
    if (old && old.key === ctx.key) {
      this._reportRemoteDiag('reset;key=' + ctx.key + ';oldp=' + (old.page || 0) + ';oldld=' + (old.loading ? 1 : 0) + ';sig=' + sig.slice(0, 60));
    }
    const r = Object.assign({ sig, pageSize: REMOTE_PAGE_SIZE, page: 0, total: 0, done: false, loading: false, attempts: 0, items: [], seen: {} }, ctx);
    (localIds || []).forEach(id => { if (id) r.seen[String(id)] = 1; });
    this._remote = r;
    return r;
  },
  /** 轻量诊断上报：仅用于排查线上“滑到底不继续加载”问题，可通过服务端访问日志查看，不影响页面 */
  _reportRemoteDiag(info) {
    try {
      const msg = String(info || '').slice(0, 220);
      const base = API.getBase ? API.getBase() : '';
      if (!msg || !base || typeof wx === 'undefined' || typeof wx.request !== 'function') return;
      wx.request({ url: base + '/api/diag?d=' + encodeURIComponent(msg), method: 'GET', timeout: 4000, success() {}, fail() {} });
    } catch (e) { /* 忽略诊断异常 */ }
  },
  _loadRemoteNext() {
    const r = this._remote;
    if (!r || r.loading || r.done || r.kw || r.key !== this.data.key || this._unloaded) return;
    if (!isRemoteFeedKey(r.key)) return;
    r.loading = true;
    this.setData({ loadingMore: true });
    const pageSize = r.pageSize || REMOTE_PAGE_SIZE;
    const page = (r.page || 0) + 1;
    const cityInfo = currentCityInfo();
    const loc = Object.assign({}, cityInfo.loc || {});
    if (!loc.city && (cityInfo.city || this._locCity)) loc.city = cityInfo.city || this._locCity;
    const opts = { scene: r.scene || r.key, page, pageSize, loc };
    if (r.platform) opts.platform = r.platform;
    if (r.key === 'ec') {
      if (r.cat && r.cat !== '全部') opts.category = r.cat;
      if (r.sort === '价格升序') opts.sort = 'price_asc';
      else if (r.sort === '价格降序') opts.sort = 'price_desc';
      else if (r.sort === '销量') opts.sort = 'beans';
    } else {
      if (r.sortKey === 'price_asc' || r.sortKey === 'price_desc') opts.sort = r.sortKey;
      else if (r.sortKey === 'sold') opts.sort = 'beans';
    }
    const owner = r;
    API.productsPage(opts).then((res) => {
      if (this._remote !== owner || this._unloaded) {
        // 过期请求：释放 loading，避免旧状态卡住后续翻页
        owner.loading = false;
        return;
      }
      try {
        r.total = Math.max(Number(res && res.total) || 0, r.total || 0);
        const rawItems = (res && Array.isArray(res.items)) ? res.items : [];
        const raw = rawItems.map(p => catalog.normalizeProduct(p)).filter(Boolean);
        const accepted = [];
        const isLocal = r.key !== 'ec';
        raw.forEach(p => {
          if (!p || !p.id) return;
          if (String(p.scene || '') !== r.key) return;
          if (r.platform) {
            if (isLocal) { if (!this._matchPlatform(p, r.platform, r.key)) return; }
            else if (p.platform !== r.platform) return;
          }
          if (r.cat && r.cat !== '全部') {
            if (isLocal) { if (!this._matchCat(p, r.cat, r.key)) return; }
            else if (p.category !== r.cat) return;
          }
          if (r.priceBand && r.priceBand !== '全部' && !inPriceBand(p, r.priceBand)) return;
          if (isLocal && r.distBand && r.distBand !== '不限' && !inDistBand(p, r.distBand)) return;
          const pidKey = String(p.id);
          if (r.seen[pidKey]) return;
          r.seen[pidKey] = 1;
          accepted.push(p);
        });
        const spec = this._activePageSpec();
        if (!spec || !Array.isArray(spec.all)) {
          r.loading = false;
          this.setData({ loadingMore: false });
          this._reportRemoteDiag('key=' + r.key + ';p=' + page + ';raw=' + rawItems.length + ';acc=' + accepted.length + ';err=noSpec');
          return;
        }
        if (accepted.length) {
          accepted.forEach(p => r.items.push(p));
          const base = spec.all.length;
          const views = accepted.map((p, i) => Object.assign(
            r.key === 'ec' ? offerView(ecOfferOf(p)) : cardView(p),
            { rid: (spec.field === 'offers' ? 'offer_' : 'prod_') + (base + i) }
          ));
          spec.all.push.apply(spec.all, views);
          this.appendPage(spec.field, spec.all, spec.shownKey, views.length);
        }
        // 页码在成功处理（追加/过滤）后再推进：中途异常时下次可重试当前页，不会跨页丢数据
        r.page = page;
        // 服务端 total 为近似值（深浅页浮动），是否有下一页只按本页实际条数判断
        const serverMore = rawItems.length >= pageSize;
        if (!rawItems.length) {
          // 服务端该页已没有商品：说明平台商品真正加载完，后续才承接底部“猜你喜欢”
          r.attempts = 0;
          r.done = true;
        } else if (accepted.length) {
          r.attempts = 0;
          if (!serverMore) r.done = true;
        } else if (serverMore && r.attempts < 12) {
          // 本页全是本地缓存/已展示过的商品但服务端还有更多：继续翻下一页补齐，避免还没到底就停止加载
          r.attempts += 1;
          r.loading = false;
          this._loadRemoteNext();
          return;
        } else if (!serverMore) {
          r.attempts = 0;
          r.done = true;
        } else {
          // 连续重复页数较多：保持未结束状态，用户再次触底时继续往后翻，不提前判定到底
          r.attempts = 0;
        }
        r.loading = false;
        const shownNow = this[spec.shownKey] || 0;
        const totalField = spec.field === 'offers' ? 'offerTotal' : 'productTotal';
        const patch = { loadingMore: false, listAllShown: r.done && shownNow >= spec.all.length };
        patch[totalField] = r.done ? shownNow : Math.max(shownNow + 1, r.total || 0);
        this.setData(patch);
        // 只上报首页/末页/空页，避免大量刷页时产生多余请求
        if (page === 1 || r.done || !accepted.length) {
          this._reportRemoteDiag('key=' + r.key + ';p=' + page + ';raw=' + rawItems.length + ';acc=' + accepted.length + ';pg=' + r.page + ';done=' + (r.done ? 1 : 0) + ';shown=' + shownNow + ';all=' + spec.all.length);
        }
      } catch (e) {
        r.loading = false;
        if (this._remote === owner) this.setData({ loadingMore: false });
        this._reportRemoteDiag('key=' + r.key + ';p=' + page + ';err=' + String((e && e.message) || e).slice(0, 100));
      }
    }).catch((e) => {
      if (this._remote !== owner || this._unloaded) { owner.loading = false; return; }
      // 网络异常不判定“已全部加载”：保留未结束状态，下次触底可重试
      r.attempts = 0;
      r.loading = false;
      this.setData({ loadingMore: false });
      this._reportRemoteDiag('key=' + r.key + ';p=' + page + ';netErr=' + String((e && e.message) || e).slice(0, 80));
    });
  },
  // 商品列表分页：本地缓存与远程平台分页统一按页追加，不重复；全部平台商品展示完才承接底部“猜你喜欢”
  appendPage(field, all, shownKey, size) {
    if (!Array.isArray(all) || !all.length) return;
    const shown = this[shownKey] || 0;
    if (shown >= all.length) return;
    const next = all.slice(shown, shown + size);
    const patch = {};
    const newIds = [];
    next.forEach((item, i) => {
      patch[field + '[' + (shown + i) + ']'] = Object.assign({}, item, { rid: field + '_' + (shown + i) });
      if (item && item.id) newIds.push(String(item.id));
    });
    this[shownKey] = shown + next.length;
    const remotePending = !!(this._remote && this._remote.key === this.data.key && !this._remote.kw && !this._remote.done && isRemoteFeedKey(this.data.key));
    patch.listAllShown = (shown + next.length) >= all.length && !remotePending;
    const totalField = field === 'offers' ? 'offerTotal' : 'productTotal';
    if (!remotePending) patch[totalField] = all.length;
    if (newIds.length) {
      const ex = String(this.data.recoExcludeIds || '').split(',').filter(Boolean);
      const set = new Set(ex);
      newIds.forEach(id => set.add(id));
      patch.recoExcludeIds = Array.from(set).slice(-240).join(',');
    }
    this._pageHeightAt = 0;
    this.setData(patch);
  },
  onSearchInput(e) { this.setData({ kw: e.detail.value || '' }); },
  onSearch() {
    const kw = String(this.data.kw || '').trim();
    this.setData({ kw }, () => this.applyFilters());
    const seq = (this._searchSeq = (this._searchSeq || 0) + 1);
    if (!kw) { catalog.clearRemoteSearch(); return; }
    // 淘宝 / 抖音：直接筛选已接入的精选商品或领券活动，不发起全网检索
    if (this.data.key === 'ec') {
      const plat = this.data.platform || '';
      if (plat === '淘宝' || plat === '抖音') return;
    }
    // 关键词先本地秒出结果，同时请求服务端全量商品库补齐（首屏目录只采样展示，搜店名/套餐容易搜不到）
    if (!catalog.canRemoteSearch(kw, this.data.key)) return;
    this.setData({ loading: true, loadingText: '正在搜索「' + kw.slice(0, 12) + '」相关优惠…' });
    catalog.searchRemote(kw, this.data.key).then(() => {
      if (seq !== this._searchSeq) return;
      this.setData({ loading: false, loadingText: '' }, () => this.applyFilters());
    }).catch(() => {
      if (seq !== this._searchSeq) return;
      this.setData({ loading: false, loadingText: '' });
    });
  },
  onKwTap(e) {
    const kw = e.currentTarget.dataset.kw || '';
    this.setData({ kw }, () => this.applyFilters());
  },
  setPlatform(e) {
    const platform = e.currentTarget.dataset.value || '';
    if (!platform) return;
    try { wx.setStorageSync(LAST_PLATFORM_PREFIX + this.data.key, platform); } catch (err) { /* 忽略存储异常 */ }
    this._listShown = PAGE_SIZE;
    this.setData({ platform, cat: '全部' }, () => this.applyFilters());
  },
  setCat(e) {
    const cat = e.currentTarget.dataset.value || '全部';
    this.setData({ cat }, () => this.applyFilters());
  },
  resetCat() {
    this.setData({ cat: '全部' }, () => this.applyFilters());
  },
  setSort(e) {
    const sort = e.currentTarget.dataset.value || '综合';
    this.setData({ sort }, () => this.applyFilters());
  },
  setSortKey(e) {
    const sortKey = e.currentTarget.dataset.value || 'default';
    this.setData({ sortKey, sortMenuOpen: false }, () => this.applyFilters());
  },
  setPriceBand(e) {
    const priceBand = e.currentTarget.dataset.value || '全部';
    this.setData({ priceBand }, () => this.applyFilters());
  },
  _locExactNow() {
    const loc = location.cached() || location.current();
    return !!(loc && loc.precise && loc.lat != null && loc.lng != null);
  },
  /** 默认展示全城（不限距离），由用户手动筛选距离；重置筛选时也回到全城 */
  _defaultDistBand() {
    return '不限';
  },
  setDistBand(e) {
    const distBand = e.currentTarget.dataset.value || '不限';
    this._userPickedDist = true;
    if (distBand !== '不限' && !this._locExactNow()) {
      // 没定位却选了距离：先引导定位，定位成功后再按所选距离严格筛选
      this._pendingDistBand = distBand;
      wx.showModal({
        title: '先选择小区 / 街道',
        content: '选择距离筛选需要先在城市页选择区县并填写小区 / 街道，解析坐标后只展示所选距离内的好店。',
        confirmText: '去选择',
        cancelText: '取消',
        success: (r) => {
          if (r.confirm) {
            this.tapNearbyLocate();
          } else {
            this._pendingDistBand = '';
            this._userPickedDist = false;
            this.setData({ distBand: '不限' }, () => this.applyFilters());
          }
        }
      });
      return;
    }
    this.setData({ distBand }, () => this.applyFilters());
  },
  /* ===== 拼多多式筛选栏：综合▾ / 销量 / 价格⇅ / 筛选面板 ===== */
  toggleSortMenu() {
    this.setData({ sortMenuOpen: !this.data.sortMenuOpen, filterDrawerOpen: false });
  },
  closePddMenus() {
    if (this.data.sortMenuOpen) this.setData({ sortMenuOpen: false });
  },
  pickSortOption(e) {
    const value = e.currentTarget.dataset.value || '';
    if (this.data.isEc) {
      this.setData({ sort: value || '综合', sortMenuOpen: false }, () => this.applyFilters());
    } else {
      this.setData({ sortKey: value || 'default', sortMenuOpen: false }, () => this.applyFilters());
    }
  },
  pddSortSold() {
    if (this.data.isEc) {
      this.setData({ sort: '销量', sortMenuOpen: false }, () => this.applyFilters());
    } else {
      this.setData({ sortKey: 'sold', sortMenuOpen: false }, () => this.applyFilters());
    }
  },
  pddSortPrice() {
    if (this.data.isEc) {
      const next = this.data.sort === '价格升序' ? '价格降序' : '价格升序';
      this.setData({ sort: next, sortMenuOpen: false }, () => this.applyFilters());
    } else {
      const next = this.data.sortKey === 'price_asc' ? 'price_desc' : 'price_asc';
      this.setData({ sortKey: next, sortMenuOpen: false }, () => this.applyFilters());
    }
  },
  openFilterDrawer() {
    this.setData({ filterDrawerOpen: true, sortMenuOpen: false });
  },
  closeFilterDrawer() {
    if (this.data.filterDrawerOpen) this.setData({ filterDrawerOpen: false });
  },
  resetPddFilters() {
    this._userPickedDist = false;
    this.setData({ cat: '全部', priceBand: '全部', distBand: this._defaultDistBand() }, () => this.applyFilters());
  },
  setMovieCat(e) {
    const cat = e.currentTarget.dataset.value || '全部';
    this.setData({ movieCat: cat }, () => this.applyFilters());
  },
  /* 选中商品先进入详情页查看，由用户点击底部按钮再转链前往对应平台下单 */
  openProductGo(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    wx.navigateTo({ url: '/pages/product/product?id=' + encodeURIComponent(id) });
  },
  openMovieAct(e) {
    const id = e.currentTarget.dataset.id;
    const go = e.currentTarget.dataset.go;
    if (!id) return;
    this.goActivityDirect(id, !!go, null);
  },
  reloadScene() {
    this.refresh(true);
  },
  clearFilters() {
    this._searchSeq = (this._searchSeq || 0) + 1;
    this._userPickedDist = false;
    this._ptLookupViews = null;
    this._ptAll = null;
    if (catalog.clearRemoteSearch) catalog.clearRemoteSearch();
    const snap = resolvePlatformTabs(this.data.key, '', { ignoreSaved: true });
    this.setData({
      kw: '', cat: '全部', movieCat: '全部',
      platform: snap.platform, platforms: snap.values, platformTabs: snap.tabs, platformLabel: snap.label,
      sort: '综合', sortKey: 'default', priceBand: '全部', distBand: this._defaultDistBand(),
      sortMenuOpen: false, filterDrawerOpen: false,
      ptMode: 'keyword', ptText: '', ptSearched: false, ptLoading: false, ptLookupNote: '', ptError: '', ptResults: [], ptResultTotal: 0, ptPlatform: '', ptPlatforms: []
    }, () => this.applyFilters());
  },
  /* ===== 空态推荐：分类/平台匹配 + 本地候选 + 服务端同场景兜底 ===== */
  _matchCat(p, cat, key) {
    if (!p || !cat || cat === '全部') return true;
    if (key === 'instant') return catalog.instantCategoryOf(p) === cat;
    if (key === 'waimai') return catalog.wmCategoryOf(p) === cat;
    if (key === 'groupbuy' || key === 'ride') return catalog.merchantCategory(p, key) === cat;
    if (key === 'hotel') return hotelCatOf(p) === cat;
    if (key === 'ticket') return ticketCatOf(p) === cat;
    return p.category === cat;
  },
  _matchPlatform(p, platform, key) {
    if (!p || !platform) return true;
    if (key === 'waimai' || key === 'instant') {
      return p.platform === platform || catalog.waimaiPlatformKey(p.platform) === catalog.waimaiPlatformKey(platform);
    }
    return p.platform === platform;
  },
  _sceneName() { return (this.data.scene && this.data.scene.name) || ''; },
  _buildLocalNearby(key, platform, cat) {
    // 只用当前选定平台候选，不混平台；优先同分类，其次同场景其他真实商品
    const all = catalog.searchProducts('', key).filter(p => this._matchPlatform(p, platform, key));
    const sameCat = cat === '全部' ? [] : all.filter(p => this._matchCat(p, cat, key));
    const pool = sameCat.length ? sameCat : all;
    const label = (sameCat.length && cat !== '全部') ? '同类推荐' : '周边推荐';
    const ranked = catalog.sortLocalList(catalog.dedupeOffersExact(pool), { seed: this.data.recoSeed || 1 });
    const list = ranked.slice(0, PAGE_SIZE).map((p, i) => nearbyView(p, label, i));
    const showTabs = catalog.getShowPlatformTabs(key);
    const platLabel = catalog.platformLabelOf(key, platform) || platform;
    const platTail = (showTabs && platLabel) ? (' · 仅' + platLabel) : '';
    return {
      list, label,
      title: (this._sceneName() ? this._sceneName() + ' · ' : '') + label,
      sub: label === '同类推荐' ? ('同场景「' + cat + '」其他可选' + platTail) : ('当前城市及周边可选' + platTail)
    };
  },
  async _fetchSceneFallback(scope) {
    const cityInfo = currentCityInfo();
    const loc = Object.assign({}, cityInfo.loc || {});
    if (!loc.city && (scope.city || this._locCity)) loc.city = scope.city || this._locCity;
    const norm = list => (Array.isArray(list) ? list : []).map(p => catalog.normalizeProduct(p)).filter(Boolean);
    // 无关键词（如选到某县无景点）：走 /api/products 按 scene + city/lat/lng 拉同场景兜底（/api/search 必须带 q）
    if (!scope.kw) {
      const pageRes = await API.productsPage({ scene: scope.key, page: 1, pageSize: 50, loc });
      return { res: pageRes || {}, items: norm(pageRes && pageRes.items) };
    }
    // 有关键词：优先 /api/search（支持服务端 recommendationFallback），无结果/失败再回退 /api/products 同场景兜底
    let res = null;
    try {
      res = await API.searchAll({ q: scope.kw, scene: scope.key, page: 1, pageSize: PAGE_SIZE, sort: 'relevance', loc });
    } catch (e) { res = null; }
    let items = norm(res && res.items);
    if (!items.length) {
      try {
        const pageRes = await API.productsPage({ scene: scope.key, page: 1, pageSize: 50, loc });
        const pageItems = norm(pageRes && pageRes.items);
        if (pageItems.length) return { res: pageRes || {}, items: pageItems };
      } catch (e2) { /* 两次服务端请求均失败时由调用方回退本地候选 */ }
    }
    return { res: res || {}, items };
  },
  _loadNearbyFromServer(scope) {
    const sig = [scope.key, scope.platform, scope.cat, scope.kw, scope.city].join('|');
    if (this._fallbackSig === sig) return;
    this._fallbackSig = sig;
    const cache = this._nearbyCache || (this._nearbyCache = {});
    if (cache[sig]) {
      const hit = cache[sig];
      this.setData({ nearbyProducts: hit.list, nearbyTitle: hit.title, nearbySub: hit.sub, nearbyLoading: false });
      return;
    }
    const seq = (this._fallbackSeq = (this._fallbackSeq || 0) + 1);
    if (!this.data.nearbyProducts.length) this.setData({ nearbyLoading: true });
    this._fetchSceneFallback(scope).then(({ res, items }) => {
      if (seq !== this._fallbackSeq || this._fallbackSig !== sig) return;
      // 平台严格隔离：只取当前平台候选；再优先同分类
      const samePlatform = items.filter(p => this._matchPlatform(p, scope.platform, scope.key));
      const sameCat = scope.cat === '全部' ? [] : samePlatform.filter(p => this._matchCat(p, scope.cat, scope.key));
      const pool = sameCat.length ? sameCat : samePlatform;
      const fb = res && res.fallback && typeof res.fallback === 'object' ? res.fallback : null;
      let label = '';
      if (fb && fb.type === 'same_category') label = '同类推荐';
      else if (fb && fb.type === 'nearby_city') label = '周边推荐';
      else if (sameCat.length) label = '同类推荐';
      else label = '周边推荐';
      // 服务端最终仍无可用候选时保留本地候选；本地也没有则走空态文案
      if (!pool.length) {
        this.setData({ nearbyLoading: false });
        return;
      }
      // 同类候选内部复用本地统一排序（本地优先 → 当地销量高优先 → 用户习惯）
      const sorted = catalog.sortLocalList(catalog.dedupeOffersExact(pool), { seed: this.data.recoSeed || 1 });
      const list = sorted.slice(0, PAGE_SIZE).map((p, i) => nearbyView(p, label, i));
      const cities = fb && Array.isArray(fb.cities) ? fb.cities.filter(Boolean) : [];
      const showTabs = catalog.getShowPlatformTabs(scope.key);
      const platLabel = catalog.platformLabelOf(scope.key, scope.platform) || scope.platform;
      const platTail = (showTabs && platLabel) ? (' · 仅' + platLabel) : '';
      let sub = '';
      if (label === '同类推荐') {
        sub = (scope.cat !== '全部' ? ('同场景 · 同类「' + scope.cat + '」') : '同场景其他可选') + platTail;
      } else if (cities.length) {
        sub = '附近城市：' + cities.slice(0, 3).join(' / ') + platTail;
      } else {
        sub = '当前城市及周边可选' + platTail;
      }
      const title = (this._sceneName() ? this._sceneName() + ' · ' : '') + label;
      cache[sig] = { list, title, sub };
      this.setData({ nearbyProducts: list, nearbyTitle: title, nearbySub: sub, nearbyLoading: false });
    }).catch(() => {
      // 服务端失败：回退本地候选（已展示），避免空白或虚构数据
      if (seq !== this._fallbackSeq || this._fallbackSig !== sig) return;
      this.setData({ nearbyLoading: false });
    });
  },
  _cancelNearby() {
    this._fallbackSig = '';
    this._fallbackSeq = (this._fallbackSeq || 0) + 1;
  },
  applyFilters() {
    // 页面不可见（被盖住）时先记下待刷新，不再执行整表筛选与 setData
    if (this._pageVisible === false) { this._pendingApply = true; return; }
    const key = this.data.key;
    const keep = this._keepPagesNext || {};
    this._keepPagesNext = null;
    this._pageHeightAt = 0;
    if (key === 'ec') {
      // 电商隐藏券：平台选项由中台配置下发（默认 京东 / 淘宝 / 拼多多 / 抖音电商），选哪个展示哪个；不混排、不跨平台比较
      const ecInfo = resolvePlatformTabs('ec', this.data.platform);
      const platforms = ecInfo.values;
      const platformTabs = ecInfo.tabs;
      let platform = ecInfo.platform;
      if (!platform && platforms.length) platform = platforms[0];
      const ecLabel = catalog.platformLabelOf('ec', platform) || platform;
      const ecTaobao = catalog.isTaobaoPlatform(platform);
      // 仅当全部淘宝商品都暂不可购买时展示维护提示；上游恢复（后台开关打开）后自动切回常规说明
      const ecTaobaoBlocked = ecTaobao && !catalog.byScene('ec').some(p => p.platform === '淘宝' && p.purchaseAvailable !== false);
      let kw = this.data.kw;
      // 品类：仅展示当前平台可用品类，零食/日用品/居家优先
      const cats = ['全部'].concat(catalog.ecCategories(platform).slice(0, 16));
      let cat = this.data.cat || '全部';
      if (cats.indexOf(cat) < 0) cat = '全部';
      const priceBand = this.data.priceBand || '全部';
      const offersAll = catalog.ecOffers({
        kw, platform, cat, sort: this.data.sort
      }).filter(o => priceBand === '全部' || inPriceBand(o, priceBand))
        .map((p, i) => Object.assign(offerView(p), { rid: 'offer_' + i }));
      // 电商隐藏券：不搜索时本地目录展示完后继续从服务端翻页加载当前平台商品，全部加载完才承接“猜你喜欢”
      const remoteOn = !String(kw || '').trim() && !!platform && !ecTaobaoBlocked;
      const remoteCtx = { key: 'ec', scene: 'ec', platform, cat, priceBand, distBand: '不限', kw: '', sort: this.data.sort || '综合' };
      const rsig = [remoteCtx.key, remoteCtx.platform || '', remoteCtx.cat || '全部', remoteCtx.priceBand || '全部', remoteCtx.distBand || '不限', '', remoteCtx.sort || ''].join('|');
      const prevSame = !!(remoteOn && this._remote && this._remote.key === 'ec' && this._remote.sig === rsig);
      const prevShown = prevSame ? (this._offerShown || 0) : 0;
      const r = remoteOn ? this._initRemote(remoteCtx, offersAll.map(v => String(v.id || '').split('__')[0])) : (this._remote = null);
      if (remoteOn && r) offersAll.forEach(v => { const pid = String(v.id || '').split('__')[0]; if (pid) r.seen[pid] = 1; });
      if (remoteOn && r && r.items && r.items.length) {
        const ids = new Set(offersAll.map(v => String(v.id)));
        r.items.forEach(p => {
          const oid = p.id + '__' + p.platform;
          if (ids.has(oid)) return;
          ids.add(oid);
          offersAll.push(Object.assign(offerView(ecOfferOf(p)), { rid: 'offer_' + offersAll.length }));
        });
      }
      this._offerAll = offersAll;
      const offerLimit = Math.max(PAGE_SIZE, Number(keep.offer) || 0, prevShown);
      this._offerShown = Math.min(offerLimit, offersAll.length);
      const ecAllShown = this._offerShown >= offersAll.length && (!remoteOn || r.done);
      const ecTotal = (remoteOn && !r.done) ? Math.max(offersAll.length, Number(r.total) || 0, this._offerShown + 1) : offersAll.length;
      // 领券活动：京东 / 淘宝 / 抖音统一展示各自的领券渠道；抖音商品有货时与其它平台一样正常展示（商品口令类活动不重复混入）
      const allEcActs = this._ecActs || [];
      let ecActs = allEcActs.filter(a => a.platform === platform);
      const kwLower = String(kw || '').trim().toLowerCase();
      if (platform === '抖音') {
        ecActs = ecActs.filter(a => !isDouyinProductPick(a));
        if (kwLower) {
          ecActs = ecActs.filter(a => [a.title, a.rules, a.category].filter(Boolean).join(' ').toLowerCase().indexOf(kwLower) >= 0);
        }
      }
      const isCoreEc = platform === '京东' || platform === '淘宝';
      const ecEmptyTitle = kwLower
        ? ('没有找到相关' + ecLabel + '商品' + (platform === '抖音' ? '或领券活动' : ''))
        : (isCoreEc ? '没有找到相关商品' : (ecLabel + '商品与领券活动暂未上新'));
      const ecEmptyTip = kwLower
        ? ('换个关键词试试，或清空搜索查看全部' + ecLabel + '好物')
        : (isCoreEc ? '' : ('可以先看看其他平台的隐藏券，' + ecLabel + '上新后会第一时间展示'));
      const ecHeadShow = !!(offersAll.length || ecActs.length) || isCoreEc;
      const recoExcludeIds = offersAll.slice(0, 60).map(o => o.pid || o.id).filter(Boolean).join(',');
      this._couponActs = ecActs;
      this._couponQuick = [];
      const ecSort = ['综合', '好评', '销量', '价格升序', '价格降序'].indexOf(this.data.sort) >= 0 ? this.data.sort : '综合';
      const ecPriceBandLabel = priceBand !== '全部' ? ((PRICE_BANDS.find(x => x.key === priceBand) || {}).label || '') : '';
      this.setData({
        platforms, platformTabs, platformLabel: ecLabel, platform, ecTaobao, ecTaobaoBlocked, ecEmptyTitle, ecEmptyTip, ecHeadShow, kw, cats, cat, priceBand,
        sorts: ['综合', '券后价', '销量', '好评'],
        offers: offersAll.slice(0, offerLimit), offerTotal: ecTotal,
        listAllShown: ecAllShown,
        recoExcludeIds, recoPlatform: platform,
        dyPicks: [], acts: ecActs,
        sortOptions: [], showDist: false, showFilter: false,
        pddSortMenuOptions: [{ key: '综合', label: '综合排序' }, { key: '好评', label: '好评排序' }],
        pddCurrentSortKey: ecSort === '价格升序' || ecSort === '价格降序' || ecSort === '销量' ? '' : ecSort,
        pddComprehensiveActive: ecSort === '综合' || ecSort === '好评',
        pddSoldActive: ecSort === '销量',
        pddPriceDir: ecSort === '价格升序' ? 'asc' : (ecSort === '价格降序' ? 'desc' : ''),
        pddActiveFilterCount: (cat !== '全部' ? 1 : 0) + (priceBand !== '全部' ? 1 : 0),
        pddPriceBandLabel: ecPriceBandLabel,
        pddDistBandLabel: ''
      });
      this.applyCouponView();
      // 本地目录为空时也主动从服务端拉取当前平台的电商商品（不混平台）
      if (remoteOn && r && !r.done && !offersAll.length) {
        setTimeout(() => {
          if (this._remote === r && this._pageVisible !== false) this._loadRemoteNext();
        }, 30);
      }
      return;
    }
    // 电影票：以电影购票活动为入口（美团联盟商品接口暂无电影场次商品），按单人/双人套餐分类，选中后一键前往选座购票
    if (key === 'movie') {
      const st = catalog.getState();
      const all = (st.activities || []).filter(a => a && a.scene === 'movie' && catalog.activityHasLink(a));
      const cats = ['全部'].concat(MOVIE_CATS.slice(1).filter(c => all.some(a => movieCatOf(a) === c)));
      let cat = this.data.movieCat || '全部';
      if (cats.indexOf(cat) < 0) cat = '全部';
      let list = cat === '全部' ? all : all.filter(a => movieCatOf(a) === cat);
      const kw = String(this.data.kw || '').trim().toLowerCase();
      if (kw) list = list.filter(a => [a.title, a.rules, a.category].filter(Boolean).join(' ').toLowerCase().indexOf(kw) >= 0);
      const movieActs = list.map(movieView);
      this.setData({
        movieCats: cats, movieCat: cat, movieActs, products: [],
        listAllShown: true, recoExcludeIds: '', recoPlatform: '',
        sortOptions: DEFAULT_SORTS, sortKey: 'default', showDist: false, showFilter: false
      });
      directJump.prefetchActivities(movieActs.map(x => x.id).slice(0, 8));
      return;
    }
    // 通用场景：按平台分开展示，不混放、不比较（外卖 / 本地生活 / 闪购 / 酒店 / 门票均直接展示商品）
    // 平台选项 / 是否显示选项条 / 默认平台全部由中台配置下发（默认团购展示 美团 / 抖音团购）
    const platInfo = resolvePlatformTabs(key, this.data.platform);
    const showPlatTabs = platInfo.show;
    const platforms = platInfo.values;
    const platformTabs = platInfo.tabs;
    const platform = platInfo.platform;
    const platformLabel = platInfo.label;
    const all = catalog.searchProducts('', key);
    const samePlatform = p => {
      if (!platform) return true;
      return (key === 'waimai' || key === 'instant')
        ? this._matchPlatform(p, platform, key)
        : p.platform === platform;
    };
    const allPlat = all.filter(samePlatform);
    let cats = ['全部'];
    if (key === 'groupbuy') {
      cats = ['全部'].concat(catalog.categoriesFor(key));
    } else if (key === 'waimai') {
      cats = catalog.wmCategories(allPlat);
    } else if (key === 'instant') {
      cats = catalog.instantCategories(allPlat);
    } else if (key === 'ride') {
      cats = ['全部'].concat(catalog.categoriesFor(key).filter(c => allPlat.some(p => catalog.merchantCategory(p, key) === c)));
    } else if (key === 'hotel') {
      cats = HOTEL_CATS.slice();
    } else if (key === 'ticket') {
      cats = TICKET_CATS.slice();
    } else {
      const fixed = SCENE_CATS[key] || [];
      if (fixed.length > 1) {
        cats = ['全部'].concat(fixed.slice(1).filter(c => allPlat.some(p => p.category === c)));
      }
    }
    let cat = this.data.cat || '全部';
    if (cats.indexOf(cat) < 0) cat = '全部';
    let list = catalog.searchProducts(this.data.kw, key).filter(samePlatform);
    if (cat !== '全部') {
      list = list.filter(p => {
        if (key === 'instant') return catalog.instantCategoryOf(p) === cat;
        if (key === 'waimai') return catalog.wmCategoryOf(p) === cat;
        if (key === 'groupbuy' || key === 'ride') return catalog.merchantCategory(p, key) === cat;
        if (key === 'hotel') return hotelCatOf(p) === cat;
        if (key === 'ticket') return ticketCatOf(p) === cat;
        return p.category === cat;
      });
    }
    const priceBand = this.data.priceBand || '全部';
    let distBand = this.data.distBand || '不限';
    const distBandBefore = distBand;
    let distAutoWidened = false;
    // 距离筛选项是否展示：用筛选前的候选判断，避免选 1km 后筛空导致距离筛选条消失、无法切回更远距离
    const beforeBands = list;
    const hasAnyDistance = (beforeBands || []).some(p => p && p.distanceKm !== null && p.distanceKm !== undefined && Number.isFinite(Number(p.distanceKm)));
    if (priceBand !== '全部') list = list.filter(p => inPriceBand(p, priceBand));
    if (distBand !== '不限') {
      let distFiltered = list.filter(p => inDistBand(p, distBand));
      // 酒店民宿默认 5km 内没有住宿时，不直接跳回全城/市区推荐：先自动放宽到 10km 内再展示
      if (!distFiltered.length && key === 'hotel' && !this._userPickedDist) {
        for (const wider of ['5', '10']) {
          if (wider === distBand) continue;
          const w = list.filter(p => inDistBand(p, wider));
          if (w.length) { distFiltered = w; distBand = wider; distAutoWidened = true; break; }
        }
      }
      list = distFiltered;
    }
    const filterActive = priceBand !== '全部' || distBand !== '不限';
    const interactive = !!FILTER_SCENES[key];
    const sortOptions = interactive ? sortOptionsFor(key) : DEFAULT_SORTS;
    let sortKey = this.data.sortKey || 'default';
    if (!sortOptions.some(o => o.key === sortKey)) sortKey = 'default';
    const hasKw = !!String(this.data.kw || '').trim();
    const seed = this.data.recoSeed || 1;
    // 本地/附近商品始终排在其他地区推荐商品之前（推荐兜底商品保持在后，不穿插到附近商品前面）
    const localFirst = arr => {
      if (!Array.isArray(arr) || arr.length < 2) return arr;
      const local = [];
      const rec = [];
      arr.forEach(p => { if (p && (p.recommendation || catalog.isOtherCityProduct(p))) rec.push(p); else local.push(p); });
      return rec.length ? local.concat(rec) : arr;
    };
    // 默认综合：所有本地功能统一为 附近优先 → 中等偏低价格带 → 佣金高优先 → 活动/销量/习惯；
    // 搜索时保留关键词相关顺序，并将有距离信息的本地商品靠前。
    if (sortKey === 'default') {
      const base = catalog.dedupeOffersExact(list);
      list = hasKw ? catalog.sortByDistance(base) : catalog.sortLocalList(base, { seed });
      list = localFirst(list);
    } else if (interactive) {
      let arranged = sortProductList(list, sortKey);
      // 距离最近：有距离数据的附近商品按距离升序展示，不再把无距离的远城商品混在后面
      if (sortKey === 'distance') {
        const withDist = arranged.filter(p => p && p.distanceKm !== null && p.distanceKm !== undefined && Number.isFinite(Number(p.distanceKm)));
        if (withDist.length) arranged = withDist;
      }
      list = localFirst(catalog.dedupeOffersExact(arranged));
    } else {
      list = catalog.dedupeOffersExact(list);
    }
    // 酒店同店多房型聚合：每家酒店只保留一个“体面不贵”的代表房型，避免同店多个套餐霸屏、高价房型排前
    if (key === 'hotel' && list.length) list = catalog.groupHotelStores(list);
    // 团购/外卖/闪购：同门店轮流展示，避免单店多个套餐占满首屏（保留全部商品）
    if ((key === 'groupbuy' || key === 'waimai' || key === 'instant') && list.length > 1) {
      list = catalog.diversifyByStore(list);
    }
    // 景点门票：保持“本市销量优先”顺序，首屏同景点只展示一个代表票种，其余票种顺延（保留全部商品）
    if (key === 'ticket' && list.length > 1) {
      list = catalog.frontloadDistinctStores(list);
    }
    const locNow = location.cached() || location.current();
    const exactLoc = !!(locNow && locNow.precise && locNow.lat != null && locNow.lng != null);
    const areaLabel = (locNow && (locNow.community || locNow.street || locNow.district)) || (locNow && locNow.city) || '';
    const nearbyFirstScene = key === 'waimai' || key === 'instant' || key === 'groupbuy' || key === 'hotel';
    const locHintAction = !exactLoc && nearbyFirstScene;
    const locHint = nearbyFirstScene
      ? (exactLoc
        ? (distAutoWidened
          ? ('已定位' + (areaLabel ? '·' + areaLabel : '') + '：' + distBandBefore + ' 公里内住宿较少，已为你展示 ' + distBand + ' 公里内，可按距离 / 价格筛选')
          : ('已定位' + (areaLabel ? '·' + areaLabel : '') + '：优先展示 ' + (key === 'hotel' ? (distBand !== '不限' ? distBand + ' 公里内酒店民宿' : '全城酒店民宿') : '3 公里内好店') + '，可按距离 / 价格筛选'))
        : '点这里选择小区 / 街道，按位置推荐附近好店')
      : (exactLoc
        ? ('已优先推荐' + areaLabel + '附近商品' + (showPlatTabs ? ' · 按平台分开展示' : ''))
        : (showPlatTabs ? '按平台分开展示 · 不做跨平台混排与比较' : '按定位优先推荐附近商品'));
    const showDist = interactive && (hasAnyDistance || distBand !== '不限' || key === 'hotel' || key === 'waimai' || key === 'instant' || key === 'groupbuy');
    const views = list.map((p, i) => Object.assign(cardView(p), { rid: 'prod_' + i }));
    // 外卖/闪购/团购/酒店/门票：不搜索时本地目录展示完后继续从服务端翻页加载当前平台同城商品，全部加载完才承接“猜你喜欢”
    const remoteOn = !!LOCAL_REMOTE_SCENES[key] && !hasKw && !!platform;
    const remoteCtx = { key, scene: key, platform, cat, priceBand, distBand, kw: '', sortKey: sortKey || 'default' };
    const rsig = [remoteCtx.key, remoteCtx.platform || '', remoteCtx.cat || '全部', remoteCtx.priceBand || '全部', remoteCtx.distBand || '不限', '', remoteCtx.sort || remoteCtx.sortKey || 'default'].join('|');
    const prevSame = !!(remoteOn && this._remote && this._remote.key === key && this._remote.sig === rsig);
    const prevShown = prevSame ? (this._listShown || 0) : 0;
    const r = remoteOn ? this._initRemote(remoteCtx, views.map(v => v.id)) : (this._remote = null);
    if (remoteOn && r) views.forEach(v => { if (v && v.id) r.seen[String(v.id)] = 1; });
    if (remoteOn && r && r.items && r.items.length) {
      const ids = new Set(views.map(v => String(v.id)));
      r.items.forEach(p => {
        if (!p || !p.id || ids.has(String(p.id))) return;
        ids.add(String(p.id));
        views.push(Object.assign(cardView(p), { rid: 'prod_' + views.length }));
      });
    }
    this._listAll = views;
    // 空态补位：先展示本地同平台候选（优先同分类），再异步请求服务端同场景兜底；失败保留本地候选
    let nearbyProducts = [];
    let nearbyTitle = '';
    let nearbySub = '';
    let nearbyLoading = false;
    let nearbyScope = null;
    if (!views.length && !filterActive) {
      const localNearby = this._buildLocalNearby(key, platform, cat);
      nearbyProducts = localNearby.list;
      nearbyTitle = localNearby.title;
      nearbySub = localNearby.sub;
      nearbyLoading = !nearbyProducts.length;
      const cityInfo = currentCityInfo();
      nearbyScope = {
        key, platform, cat,
        kw: String(this.data.kw || '').trim(),
        city: cityInfo.city || this._locCity || ''
      };
      this._fallbackSig = '';
    } else if (!views.length && filterActive) {
      // 选了距离/价格筛选后无匹配：显示“当前筛选暂无可用商品”与重置筛选，不拿不限距离的远城商品冒充筛选结果
      this._cancelNearby();
      nearbyProducts = [];
      nearbyTitle = '';
      nearbySub = '';
      nearbyLoading = false;
    } else {
      this._cancelNearby();
    }
    const listLimit = Math.max(PAGE_SIZE, Number(keep.list) || 0, prevShown);
    this._listShown = Math.min(listLimit, views.length);
    const listAllShown = this._listShown >= views.length && (!remoteOn || r.done);
    const productTotal = (remoteOn && !r.done) ? Math.max(views.length, Number(r.total) || 0, this._listShown + 1) : views.length;
    // 已展示商品 id（空态兜底展示的同类推荐也计入），底部猜你喜欢只补同场景同品类的其他商品
    const recoExclude = views.slice(0, 60).map(v => v.id).filter(Boolean);
    if (!views.length) (nearbyProducts || []).slice(0, 60).forEach(v => { if (v && v.id) recoExclude.push(String(v.id)); });
    const pddSortMenuOptions = (sortOptions || DEFAULT_SORTS)
      .filter(o => o.key !== 'sold' && o.key !== 'price_asc' && o.key !== 'price_desc')
      .map(o => ({ key: o.key, label: o.key === 'default' ? '综合排序' : (o.key === 'rating' ? '好评排序' : o.label) }));
    const pddPriceBandLabel = priceBand !== '全部' ? ((PRICE_BANDS.find(x => x.key === priceBand) || {}).label || '') : '';
    const pddDistBandLabel = distBand !== '不限' ? ((DIST_BANDS.find(x => x.key === distBand) || {}).label || '').replace('距离', '') : '';
    // 空态文案：新接入平台暂无商品时提示“正在接入”，搜索/筛选无结果时给对应指引
    let emptyTitle = '';
    let emptyDesc = '';
    if (!views.length) {
      if (hasKw) {
        emptyTitle = '没有找到相关' + (platformLabel || '') + '商品';
        emptyDesc = '换个关键词试试，或清空搜索查看全部' + (platformLabel || '') + '商品';
      } else if (!allPlat.length && showPlatTabs && platformLabel) {
        emptyTitle = platformLabel + '商品正在接入中';
        emptyDesc = '可先切换到其他平台看看，上新后会第一时间展示';
      } else if (filterActive) {
        emptyTitle = '当前筛选暂无可用商品';
        emptyDesc = '换个筛选条件或关键词试试，也可重新加载当前城市优惠';
      }
    }
    this.setData({
      platforms, platformTabs, platformLabel, platform, cats, cat, priceBand, distBand, recoPlatform: platform,
      emptyTitle, emptyDesc,
      products: views.slice(0, listLimit), productTotal,
      nearbyProducts, nearbyTitle, nearbySub, nearbyLoading,
      listAllShown, recoExcludeIds: recoExclude.join(','),
      locHint, locHintAction, sortOptions, sortKey, showDist, showFilter: interactive,
      pddSortMenuOptions,
      pddCurrentSortKey: sortKey === 'sold' || sortKey === 'price_asc' || sortKey === 'price_desc' ? '' : sortKey,
      pddComprehensiveActive: sortKey !== 'sold' && sortKey !== 'price_asc' && sortKey !== 'price_desc',
      pddSoldActive: sortKey === 'sold',
      pddPriceDir: sortKey === 'price_asc' ? 'asc' : (sortKey === 'price_desc' ? 'desc' : ''),
      pddActiveFilterCount: (cat !== '全部' ? 1 : 0) + (priceBand !== '全部' ? 1 : 0) + (distBand !== '不限' ? 1 : 0),
      pddPriceBandLabel,
      pddDistBandLabel
    }, () => {
      this.applyCouponView();
      if (nearbyScope) this._loadNearbyFromServer(nearbyScope);
      // 本地目录为空时主动拉取当前平台服务端商品
      if (remoteOn && r && !r.done && !views.length) {
        setTimeout(() => {
          if (this._remote === r && this._pageVisible !== false) this._loadRemoteNext();
        }, 30);
      }
    });
  },
  /* ===== 机票火车票：仅活动入口，不预选班次日期 ===== */
  buildTravel() {
    const all = catalog.getState().activities
      .filter(a => a && a.scene === 'travel' && catalog.activityHasLink(a));
    const pick = (re) => all.find(a => re.test(String(a.title || '')));
    const defs = [
      { key: 'flight', name: '机票', icon: 'plane', re: /机票/, cta: '去领券购票', desc: '领机票优惠后跳转小程序选航班与日期' },
      { key: 'hotel', name: '酒店民宿', icon: 'hotel', re: /特价酒店|酒店CPS|民宿/, cta: '去订酒店', desc: '特价酒店 / 民宿优惠，跳转小程序预订' },
      { key: 'ride', name: '接送机 / 打车', icon: 'car', re: /打车|顺风车/, cta: '去领券打车', desc: '打车 / 顺风车优惠，跳转小程序使用' }
    ];
    const entries = defs.map((d) => {
      const a = pick(d.re);
      return { key: d.key, name: d.name, icon: d.icon, desc: a ? (a.title || d.desc) : d.desc, activityId: a ? a.id : '', cta: d.cta };
    });
    entries.push({ key: 'train', name: '火车票', icon: 'ticket', desc: '火车票暂未接入返现活动，请使用铁路 12306 官方渠道购票', activityId: '', cta: '' });
    const travelActs = all.slice(0, 6);
    this.setData({ travelEntries: entries, travelActs });
    directJump.prefetchActivities(entries.map(e => e.activityId).filter(Boolean).concat(travelActs.map(a => a.id)));
  },
  tapTravelEntry(e) {
    const kind = e.currentTarget.dataset.kind || 'train';
    this.setData({ travelSheet: { kind, kindLabel: kind === 'flight' ? '航班' : '车次' } });
  },
  closeSheet() { this.setData({ travelSheet: null }); },
  /* ===== 查券找券 ===== */
  setPtMode(e) {
    this._ptLookupViews = null;
    this.setData({ ptMode: e.currentTarget.dataset.mode || 'keyword', ptError: '', ptLookupNote: '', ptSearched: false, ptResults: [], ptResultTotal: 0 });
  },
  onPtInput(e) { this.setData({ ptText: e.detail.value || '' }); },
  applyPtLookup(platform, sort) {
    const all = (this._ptLookupViews || []).filter(v => v.platform === platform);
    const s = sort || '券后价';
    const list = s === '销量'
      ? all.slice().sort((a, b) => soldNum(b.sold) - soldNum(a.sold))
      : all.slice().sort((a, b) => Number(a.price) - Number(b.price));
    const views = list.map((p, i) => Object.assign({}, p, { rid: 'pt_' + i }));
    this._ptAll = views;
    this._ptShown = Math.min(PAGE_SIZE, views.length);
    this.setData({
      ptPlatform: platform || '', ptSort: s,
      ptResults: views.slice(0, PAGE_SIZE), ptResultTotal: views.length
    });
  },
  async runPtSearch() {
    const text = String(this.data.ptText || '').trim();
    if (!text) { this.setData({ ptError: '请输入商品关键词或粘贴商品链接/分享文案' }); return; }
    if (this.data.ptMode === 'paste') {
      this.setData({ ptError: '', ptLookupNote: '', ptLoading: true });
      try {
        const curCity = String(((location.cached() || location.current() || {}).city) || '').trim();
        const res = await API.lookupPaste(text, { city: curCity });
        const rawMatches = (res && Array.isArray(res.matches)) ? res.matches : [];
        const views = rawMatches.map(m => {
          const p = catalog.normalizeProduct(m);
          return p && catalog.isFairPrice(p) ? cardView(p) : null;
        }).filter(Boolean);
        const platforms = [];
        views.forEach(v => { if (v.platform && platforms.indexOf(v.platform) < 0) platforms.push(v.platform); });
        const src = res && res.sourcePlatform ? String(res.sourcePlatform) : '';
        const preferred = (src && platforms.indexOf(src) >= 0) ? src : (platforms[0] || '');
        this._ptLookupViews = views;
        this._ptKw = String((res && res.keyword) || '').slice(0, 30);
        const totalAll = views.length;
        this.applyPtLookup(preferred, this.data.ptSort || '券后价');
        this.setData({
          ptSearched: true, ptLoading: false, ptLookupNote: (res && res.note) || '',
          ptPlatforms: platforms, ptLookupTotal: totalAll,
          emptyActivityId: '', emptyActivityTitle: ''
        });
      } catch (e) {
        this._ptLookupViews = null;
        this.setData({ ptLoading: false, ptSearched: false, ptError: (e && e.message) || '识别失败，请稍后重试' });
      }
      return;
    }
    const kw = text;
    this._ptLookupViews = null;
    this.setData({ ptError: '', ptSearched: true, ptLookupNote: '' });
    await this.filterPt(kw, this.data.ptPlatform, this.data.ptSort);
  },
  async filterPt(kw, platform, sort) {
    const st = await catalog.load(false);
    const k = String(kw || '').trim().toLowerCase();
    let all = catalog.getState().products.filter(p => {
      // 淘宝联盟规范：本平台搜索工具不提供淘宝 / 天猫商品关键词搜索
      if (catalog.isTaobaoPlatform(p.platform, p.channelKey)) return false;
      // 价格底线：比官网/原价更贵（或同价且无返现）的商品不展示
      if (!catalog.isFairPrice(p)) return false;
      const txt = [p.title, p.spec, p.brand, p.platform, p.category, (p.tags || []).join('')].join(' ').toLowerCase();
      return !k || txt.indexOf(k) >= 0;
    });
    // 合规：仅按单一平台展示，不混排、不做跨平台比较
    const ptPlatforms = catalog.platformsFromProducts(all);
    let ptPlatform = platform && ptPlatforms.indexOf(platform) >= 0 ? platform : (ptPlatforms[0] || '');
    let list = all.filter(p => p.platform === ptPlatform);
    if (sort === '券后价') list = list.slice().sort((a, b) => a.price - b.price);
    if (sort === '销量') list = list.slice().sort((a, b) => soldNum(b.sold) - soldNum(a.sold));
    const acts = (st.activities || []).filter(a => catalog.activityHasLink(a));
    const act = acts[0] || null;
    this._ptKw = kw;
    const ptViews = list.map((p, i) => Object.assign(cardView(p), { rid: 'pt_' + i }));
    this._ptAll = ptViews;
    this._ptShown = Math.min(PAGE_SIZE, ptViews.length);
    this.setData({
      ptResults: ptViews.slice(0, PAGE_SIZE), ptResultTotal: ptViews.length,
      ptPlatforms, ptPlatform,
      emptyActivityId: act ? act.id : '',
      emptyActivityTitle: act ? act.title : ''
    });
  },
  setPtPlatform(e) {
    const v = e.currentTarget.dataset.value || '';
    if (!v) return;
    if (this._ptLookupViews) { this.applyPtLookup(v, this.data.ptSort); return; }
    this.setData({ ptPlatform: v }, () => { if (this.data.ptSearched) this.filterPt(this._ptKw || this.data.ptText, v, this.data.ptSort); });
  },
  setPtSort(e) {
    const v = e.currentTarget.dataset.value || '券后价';
    if (this._ptLookupViews) { this.applyPtLookup(this.data.ptPlatform, v); return; }
    this.setData({ ptSort: v }, () => { if (this.data.ptSearched) this.filterPt(this._ptKw || this.data.ptText, this.data.ptPlatform, v); });
  },
  goEc() { wx.redirectTo({ url: '/pages/scene/scene?key=ec' }); },
  goEmptyActivity() {
    if (!this.data.emptyActivityId) { this.goEc(); return; }
    this.goActivityDirect(this.data.emptyActivityId, true, null);
  },
  openTravelActDirect(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    this.goActivityDirect(id, true, null);
  },
  tapWmBanner() {
    const id = this.data.wmBannerActivityId;
    if (id) {
      const go = this.data.wmBannerGo;
      this.goActivityDirect(id, go, null);
      return;
    }
    wx.showToast({ title: '当前暂无外卖活动，可先看下方套餐', icon: 'none' });
  },
  /* ===== 跳转 ===== */
  openProduct(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    wx.navigateTo({ url: '/pages/product/product?id=' + encodeURIComponent(id) });
  },
  openOffer(e) {
    const pid = e.currentTarget.dataset.pid;
    const platform = e.currentTarget.dataset.platform;
    if (!pid) return;
    wx.navigateTo({ url: '/pages/product/product?id=' + encodeURIComponent(pid) + (platform ? '&platform=' + encodeURIComponent(platform) : '') });
  },
  // 列表页点击图片不直接预览大图，统一进入商品详情；大图预览仅在商品详情页内触发
  onShareAppMessage() {
    const title = '算利聚合 · ' + (this.data.scene.name || '领券省钱');
    return share.friend(this, { title, path: '/pages/scene/scene?key=' + encodeURIComponent(this.data.key) });
  },
  onShareTimeline() {
    const title = '算利聚合 · ' + (this.data.scene.name || '领券省钱');
    return share.timeline(this, { title, query: { key: this.data.key } });
  }
});
