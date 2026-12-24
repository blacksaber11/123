const catalog = require('../../utils/catalog');
const API = require('../../utils/api');
const location = require('../../utils/location');
const pageCache = require('../../utils/pageCache');
const nav = require('../../utils/nav');

// 列表分页渲染：每次只 setData 一页（美团式滚动懒加载），避免整包商品超过微信 setData 1MB 上限
const PAGE_SIZE = 20;
const STORE_PAGE = 8;

const SCENE_CATS = {
  waimai: ['全部'],
  groupbuy: ['全部'],
  hotel: ['全部'],
  ticket: ['全部', '人文景点', '游船夜游'],
  instant: ['全部', '闪购红包', '买药'],
  movie: ['全部', '单人通兑', '双人套餐'],
  ride: ['全部', '打车', '加油', '充电'],
  express: ['全部', '寄件券'],
  software: ['全部', '视频会员', '音乐会员']
};

const PLACEHOLDERS = {
  waimai: '搜门店 / 套餐，例如 麦当劳、咖啡',
  groupbuy: '搜到店团购，例如 火锅、套餐',
  hotel: '搜酒店 / 民宿，例如 全季',
  ticket: '搜景点 / 门票，例如 总统府',
  instant: '搜闪购 / 买药，例如 超市、买药',
  movie: '搜通兑券 / 套餐，例如 通兑、双人',
  ec: '搜商品，例如 抽纸 / 洗衣液 / 可乐',
  ride: '搜打车 / 加油优惠，例如 滴滴、加油券',
  express: '搜寄件券 / 快递会员',
  software: '搜会员卡券，例如 视频、音乐'
};

/* 平台 Tab 记忆：每个场景记住用户上次选择；默认外卖/本地生活/即时零售=美团、电商=京东 */
const LAST_PLATFORM_PREFIX = 'cps_last_platform_';
const DEFAULT_PLATFORM = { waimai: '美团', ec: '京东', groupbuy: '美团', instant: '美团', hotel: '美团', ticket: '美团' };
function pickPlatform(key, platforms, current) {
  const list = platforms || [];
  if (current && list.indexOf(current) >= 0) return current;
  let saved = '';
  try { saved = wx.getStorageSync(LAST_PLATFORM_PREFIX + key) || ''; } catch (e) { saved = ''; }
  if (saved && list.indexOf(saved) >= 0) return saved;
  const prefer = DEFAULT_PLATFORM[key];
  if (prefer && list.indexOf(prefer) >= 0) return prefer;
  return list[0] || '';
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
  waimai: [DEFAULT_SORT, { key: 'distance', label: '距离最近' }, { key: 'delivery', label: '配送最快' }, { key: 'minorder', label: '起送价最低' }, { key: 'sold', label: '销量优先' }],
  instant: [DEFAULT_SORT, { key: 'distance', label: '距离最近' }, { key: 'delivery', label: '配送最快' }, { key: 'minorder', label: '起送价最低' }, { key: 'sold', label: '销量优先' }],
  groupbuy: [DEFAULT_SORT, { key: 'distance', label: '距离最近' }, { key: 'sold', label: '销量优先' }, { key: 'price_asc', label: '价格最低' }, { key: 'price_desc', label: '价格最高' }, { key: 'discount', label: '优惠最大' }, { key: 'rating', label: '好评优先' }],
  hotel: [DEFAULT_SORT, { key: 'distance', label: '距离最近' }, { key: 'price_asc', label: '价格最低' }, { key: 'price_desc', label: '价格最高' }, { key: 'rating', label: '好评优先' }, { key: 'discount', label: '优惠最大' }],
  ticket: [DEFAULT_SORT, { key: 'distance', label: '距离最近' }, { key: 'price_asc', label: '价格最低' }, { key: 'price_desc', label: '价格最高' }, { key: 'rating', label: '好评优先' }, { key: 'discount', label: '优惠最大' }],
  ride: [DEFAULT_SORT, { key: 'price_asc', label: '价格最低' }, { key: 'price_desc', label: '价格最高' }, { key: 'discount', label: '优惠最大' }]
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
  { key: '3', label: '3km内', km: 3 },
  { key: '5', label: '5km内', km: 5 },
  { key: '10', label: '10km内', km: 10 }
];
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
function sortStores(stores, sortKey, seed) {
  const arr = (stores || []).slice();
  if (!sortKey || sortKey === 'default') {
    // 默认综合复用 catalog 本地统一排序：3km 内优先 → 60~120 元档套餐优先 → 用户习惯 → 同档稳定打散
    return catalog.sortLocalStores(arr, { seed });
  } else if (sortKey === 'distance') {
    arr.sort((a, b) => {
      const da = Number.isFinite(Number(a.distanceKm)) && a.distanceKm != null && Number(a.distanceKm) < 999999 ? Number(a.distanceKm) : 1e9;
      const db = Number.isFinite(Number(b.distanceKm)) && b.distanceKm != null && Number(b.distanceKm) < 999999 ? Number(b.distanceKm) : 1e9;
      return da - db;
    });
  } else if (sortKey === 'delivery') {
    arr.sort((a, b) => {
      const da = Number(a.deliveryDuration) > 0 ? Number(a.deliveryDuration) : 9999;
      const db = Number(b.deliveryDuration) > 0 ? Number(b.deliveryDuration) : 9999;
      return da - db;
    });
  } else if (sortKey === 'minorder') {
    arr.sort((a, b) => {
      const da = Number(a.minOrderCents) > 0 ? Number(a.minOrderCents) : 999999;
      const db = Number(b.minOrderCents) > 0 ? Number(b.minOrderCents) : 999999;
      return da - db;
    });
  } else if (sortKey === 'sold') {
    arr.sort((a, b) => (Number(b.sold) || 0) - (Number(a.sold) || 0));
  } else if (sortKey === 'price_asc') {
    arr.sort((a, b) => (Number(a.minPrice) || 0) - (Number(b.minPrice) || 0));
  } else if (sortKey === 'price_desc') {
    arr.sort((a, b) => (Number(b.minPrice) || 0) - (Number(a.minPrice) || 0));
  } else if (sortKey === 'discount') {
    arr.sort((a, b) => (Number(a.bestDiscount) || 99) - (Number(b.bestDiscount) || 99));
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
  const subBits = [p.storeName, p.rating ? '★ ' + p.rating : '', p.distanceText].filter(Boolean);
  const metaBits = [p.rating ? '★ ' + p.rating : '', p.distanceText, p.city].filter(Boolean);
  const isHotel = p.scene === 'hotel';
  const isTicket = p.scene === 'ticket';
  // 酒店卡：酒店名称为主标题，房型 / 套餐为副标题；门票卡：景点 / 票种为主标题，城市与距离为副信息
  const title = isHotel ? (p.hotelName || p.storeName || p.title) : p.title;
  const subText = isHotel ? p.title : (isTicket ? (p.storeName || p.category || '景点门票') : (subBits.join(' · ') || p.spec));
  const metaText = isHotel ? [p.rating ? '★ ' + p.rating : '', p.distanceText, p.roomName || ''].filter(Boolean).join(' · ') : (isTicket ? [p.rating ? '★ ' + p.rating : '', p.distanceText, p.city].filter(Boolean).join(' · ') : '');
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
  { label: '美团神价', desc: '神价频道好价', emoji: '⚡', match: (a, t) => /神价/.test(t) },
  { label: '美团买药', desc: '常用药 / 健康用品', emoji: '💊', match: (a, t) => /买药/.test(t) },
  { label: '水果生鲜', desc: '水果神券再下单', emoji: '🍉', match: (a, t) => /水果/.test(t), prefer: /水果会场/ },
  { label: '超市便利店', desc: '超市便利专场券', emoji: '🏪', match: (a, t) => /超市|便利/.test(t), prefer: /超市便利店/ },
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
  const info = catalog.actionInfo(p, o.platform);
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
    shareText: catalog.shareBadgeText(o),
    cta: info.type === 'copy_code' ? '复制淘口令' : (info.type === 'direct' ? ('去' + o.platform + '下单') : ('领券去' + o.platform))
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
    platforms: [],
    cat: '全部',
    cats: ['全部'],
    sort: '综合',
    sorts: ['综合', '券后价', '销量'],
    sortKey: 'default',
    sortOptions: DEFAULT_SORTS,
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
    wmStores: [],
    wmStoreTotal: 0,
    wmCats: ['全部'],
    wmCat: '全部',
    wmCatExpanded: false,
    wmTotal: 0,
    wmHead: '',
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
    recoExcludeIds: '',
    ptSort: '券后价',
    emptyActivityId: '',
    emptyActivityTitle: '',
    wmBannerActivityId: '',
    wmBannerTag: '外卖红包',
    wmBannerTitle: '先领外卖红包，再看今日外卖套餐',
    recoSeed: 0
  },
  onLoad(query) {
    const key = (query && query.key) || 'waimai';
    const sc = catalog.scene(key);
    // 查返利已替代原查券找券：旧入口统一跳到查返利页
    if (sc.key === 'price-tool') {
      wx.redirectTo({ url: '/pages/rebate/rebate' });
      return;
    }
    this.setData({
      key: sc.key,
      scene: sc,
      note: catalog.SCENE_NOTES[sc.key] || '',
      isTravel: sc.key === 'travel',
      isPriceTool: sc.key === 'price-tool',
      isEc: sc.key === 'ec',
      productFirst: sc.key === 'groupbuy' || sc.key === 'hotel' || sc.key === 'ticket',
      placeholder: PLACEHOLDERS[sc.key] || '搜索优惠',
      cats: SCENE_CATS[sc.key] || ['全部'],
      recoSeed: Math.floor(Math.random() * 997) + 1
    });
    wx.setNavigationBarTitle({ title: sc.name || '优惠频道' });
    // 同城 + 同频道快照秒开：先展示上次内容，再后台静默刷新，避免跳转后先看到空白页
    try {
      const loc0 = location.cached() || {};
      const cached = pageCache.get('scene:' + sc.key + ':' + String(loc0.city || ''));
      if (cached && cached.key === sc.key) {
        this._hasView = true;
        const base = this.data;
        this.setData(Object.assign({}, cached, {
          key: sc.key, scene: sc, note: catalog.SCENE_NOTES[sc.key] || '',
          isTravel: sc.key === 'travel', isPriceTool: sc.key === 'price-tool', isEc: sc.key === 'ec',
          productFirst: sc.key === 'groupbuy' || sc.key === 'hotel' || sc.key === 'ticket',
          placeholder: PLACEHOLDERS[sc.key] || '搜索优惠', cats: SCENE_CATS[sc.key] || ['全部'],
          // 沿用快照的排序 seed，刷新后列表顺序与快照一致，避免重排闪烁
          recoSeed: cached.recoSeed || base.recoSeed, loading: false, loadingText: ''
        }));
      }
    } catch (e) { /* 快照异常不影响正常加载 */ }
    // 目录后台更新（缓存秒开 / 首页兜底 / 同步完成）时自动重绘，避免页面长时间停在没有数据的状态
    this._offUpdate = catalog.onUpdate(() => {
      if (!this.data.scene || !this._loadedOnce || this._refreshing) return;
      try { this.applyFilters(); } catch (e) { /* 单个回调异常不影响页面 */ }
    });
  },
  onUnload() {
    if (this._offUpdate) { this._offUpdate(); this._offUpdate = null; }
  },
  onShow() {
    this._maybeResetOnHome();
    this.refresh(false);
  },
  /** 从主页重新进入频道页时，清空上次搜索词与品类选择，需重新输入、重新选择 */
  _maybeResetOnHome() {
    const app = getApp();
    const seq = (app && app.globalData && app.globalData.homeSeq) || 0;
    if (this._homeSeq === seq) return;
    this._homeSeq = seq;
    const d = this.data;
    if (!d.kw && d.cat === '全部' && d.wmCat === '全部' && d.movieCat === '全部' && !d.wmCatExpanded) return;
    this._searchSeq = (this._searchSeq || 0) + 1;
    if (catalog.clearRemoteSearch) catalog.clearRemoteSearch();
    this.setData({ kw: '', cat: '全部', wmCat: '全部', wmCatExpanded: false, movieCat: '全部' });
  },
  async refresh(force) {
    if (force) {
      this._nearbyCache = {};
      this._fallbackSig = '';
      this._wmFbSig = '';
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
    this.applyFilters();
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
      // 电商 Tab 活动按平台（京东 / 淘宝 / 抖音）分开展示，交由 applyFilters 统一裁剪
      this._ecActs = mappedActs;
      this._couponActs = mappedActs;
      this._couponQuick = [];
      this.setData({ actsGo, quickEntries, memberProducts }, () => { this.applyFilters(); this._saveSceneSnap(cityNow); });
      return;
    }
    // 券卡默认展示前 4 个，避免首屏被领券渠道占满；点“展开全部”查看所有领券渠道
    this._couponActs = mappedActs;
    this._couponQuick = quickEntries;
    this.setData({
      // 高返 / 新客奖励活动（含打车 CPA 券）与场景券放在一起，点击直接生成专属入口并优先跳小程序
      acts: mappedActs,
      actsGo, quickEntries, memberProducts
    });
    this.applyCouponView();
    this._saveSceneSnap(cityNow);
  },
  _saveSceneSnap(city) {
    try {
      const key = this.data.key;
      if (!key) return;
      const snap = Object.assign({}, this.data, { loading: false, loadingText: '', loadingMore: false, bounce: false });
      pageCache.set('scene:' + key + ':' + String(city || ''), snap);
    } catch (e) { /* 忽略快照写入异常 */ }
  },
  applyCouponView() {
    const LIMIT = 4;
    const expanded = !!this.data.couponExpanded;
    const key = this.data.key;
    // 外卖 / 闪购：外卖红包品类入口全部展示，不再只截前 4 个；领券通道默认展示 4 个并可展开全部
    const quickOpen = key === 'waimai' || key === 'instant';
    const actsAll = this._couponActs || [];
    const quickAll = this._couponQuick || [];
    const total = actsAll.length + quickAll.length;
    const quickShow = (expanded || quickOpen) ? quickAll : quickAll.slice(0, LIMIT);
    const remain = expanded ? actsAll.length : (quickOpen ? LIMIT : Math.max(0, LIMIT - quickShow.length));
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
    this.setData({ couponExpanded: !this.data.couponExpanded }, () => this.applyCouponView());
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
    wx.navigateTo({ url: '/pages/activity/activity?id=' + encodeURIComponent(id) + (go ? '&go=1' : '') });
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
    if (key === 'waimai' || key === 'instant' || key === 'groupbuy') return { field: 'wmStores', all: this._storeAll, shownKey: '_storeShown', size: STORE_PAGE };
    if (key === 'price-tool') return { field: 'ptResults', all: this._ptAll, shownKey: '_ptShown', size: PAGE_SIZE };
    if (key !== 'movie' && !this.data.isTravel) return { field: 'products', all: this._listAll, shownKey: '_listShown', size: PAGE_SIZE };
    return null;
  },
  appendPageAnimated() {
    const spec = this._activePageSpec();
    if (!spec || !Array.isArray(spec.all) || !spec.all.length) return;
    if ((this[spec.shownKey] || 0) >= spec.all.length || this._pageMoreTimer) return;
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
    // 有限商品列表未展示完时只继续加载本页商品；全部展示完后再加载底部“猜你喜欢”
    if (!this.data.listAllShown) return;
    const c = this.selectComponent('#ecReco');
    if (c && c.loadMore) c.loadMore();
  },
  // 有限列表分页：只展示真实商品，展示完即停止，不重复；无限下滑交由底部“猜你喜欢”承接
  appendPage(field, all, shownKey, size) {
    if (!Array.isArray(all) || !all.length) return;
    const shown = this[shownKey] || 0;
    if (shown >= all.length) return;
    const next = all.slice(shown, shown + size);
    const patch = {};
    next.forEach((item, i) => {
      patch[field + '[' + (shown + i) + ']'] = Object.assign({}, item, { rid: field + '_' + (shown + i) });
    });
    this[shownKey] = shown + next.length;
    patch.listAllShown = (shown + next.length) >= all.length;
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
    this.setData({ platform }, () => this.applyFilters());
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
    this.setData({ sortKey }, () => this.applyFilters());
  },
  setPriceBand(e) {
    const priceBand = e.currentTarget.dataset.value || '全部';
    this.setData({ priceBand }, () => this.applyFilters());
  },
  setDistBand(e) {
    const distBand = e.currentTarget.dataset.value || '不限';
    this.setData({ distBand }, () => this.applyFilters());
  },
  setWmCat(e) {
    const cat = e.currentTarget.dataset.value || '全部';
    this.setData({ wmCat: cat, wmCatExpanded: false }, () => this.applyFilters());
  },
  toggleWmCats() {
    this.setData({ wmCatExpanded: !this.data.wmCatExpanded });
  },
  resetWmCat() {
    this.setData({ wmCat: '全部', wmCatExpanded: false }, () => this.applyFilters());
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
    wx.navigateTo({ url: '/pages/activity/activity?id=' + encodeURIComponent(id) + (go ? '&go=1' : '') });
  },
  openWmDish(e) {
    const id = (e && e.detail && e.detail.id) || (e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.id);
    if (!id) return;
    wx.navigateTo({ url: '/pages/product/product?id=' + encodeURIComponent(id) });
  },
  /* 门店卡片：先进入门店页查看店内全部套餐，再由套餐进入套餐详情/购买 */
  openStore(e) {
    const st = (e && e.detail && e.detail.store) || {};
    if (!st.sid && !st.name) return;
    const q = [
      'scene=' + encodeURIComponent(this.data.key || 'groupbuy'),
      'sid=' + encodeURIComponent(st.sid || ''),
      'name=' + encodeURIComponent(st.name || ''),
      'platform=' + encodeURIComponent(st.platform || this.data.platform || '')
    ].join('&');
    wx.navigateTo({ url: '/pages/store/store?' + q });
  },
  // 外卖门店：展开/收起该店全部套餐
  toggleStorePkgs(e) {
    const idx = Number(e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.idx);
    const st = (this.data.wmStores || [])[idx];
    if (!st || !Array.isArray(st.allPkgs) || !st.allPkgs.length) return;
    const expanded = !st.expanded;
    const pkgs = expanded ? st.allPkgs : st.allPkgs.slice(0, 4);
    const moreText = st.allPkgs.length > 4 ? (expanded ? '收起套餐' : ('共 ' + st.allPkgs.length + ' 款套餐 · 点击展开全部')) : '';
    const patch = {};
    patch['wmStores[' + idx + '].pkgs'] = pkgs;
    patch['wmStores[' + idx + '].expanded'] = expanded;
    patch['wmStores[' + idx + '].moreText'] = moreText;
    this.setData(patch);
    const all = this._storeAll || [];
    const ai = all.findIndex(x => x && x.sid === st.sid);
    if (ai >= 0) all[ai] = Object.assign({}, all[ai], { pkgs, expanded, moreText });
  },
  reloadScene() {
    this.refresh(true);
  },
  clearFilters() {
    this._searchSeq = (this._searchSeq || 0) + 1;
    if (catalog.clearRemoteSearch) catalog.clearRemoteSearch();
    this.setData({
      kw: '', cat: '全部', wmCat: '全部', wmCatExpanded: false, movieCat: '全部', platform: '', sort: '综合',
      sortKey: 'default', priceBand: '全部', distBand: '不限'
    }, () => this.applyFilters());
  },
  /* ===== 空态推荐：分类/平台匹配 + 本地候选 + 服务端同场景兜底 ===== */
  _matchCat(p, cat, key) {
    if (!p || !cat || cat === '全部') return true;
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
    const ranked = catalog.diversifyByStore(catalog.sortLocalList(catalog.dedupeOffersExact(pool), { seed: this.data.recoSeed || 1 }));
    const list = ranked.slice(0, PAGE_SIZE).map((p, i) => nearbyView(p, label, i));
    return {
      list, label,
      title: (this._sceneName() ? this._sceneName() + ' · ' : '') + label,
      sub: label === '同类推荐' ? ('同场景「' + cat + '」其他可选 · 仅' + platform) : ('当前城市及周边可选 · 仅' + platform)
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
      // 同类候选内部复用本地统一排序（3km 内 → 60~120 元档 → 用户习惯 → 稳定打散）
      const sorted = catalog.sortLocalList(catalog.dedupeOffersExact(pool), { seed: this.data.recoSeed || 1 });
      const list = sorted.slice(0, PAGE_SIZE).map((p, i) => nearbyView(p, label, i));
      const cities = fb && Array.isArray(fb.cities) ? fb.cities.filter(Boolean) : [];
      let sub = '';
      if (label === '同类推荐') {
        sub = (scope.cat !== '全部' ? ('同场景 · 同类「' + scope.cat + '」') : '同场景其他可选') + ' · 仅' + scope.platform;
      } else if (cities.length) {
        sub = '附近城市：' + cities.slice(0, 3).join(' / ') + ' · 仅' + scope.platform;
      } else {
        sub = '当前城市及周边可选 · 仅' + scope.platform;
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
  _loadWmStoreFallback(scope) {
    const sig = ['wm', scope.key, scope.platform, scope.wmCat, scope.kw, scope.city].join('|');
    if (this._wmFbSig === sig) return;
    this._wmFbSig = sig;
    const seq = (this._wmFbSeq = (this._wmFbSeq || 0) + 1);
    this._fetchSceneFallback({ key: scope.key, kw: scope.kw, city: scope.city }).then(({ items }) => {
      if (seq !== this._wmFbSeq || this._wmFbSig !== sig) return;
      const samePlatform = items.filter(p => this._matchPlatform(p, scope.platform, scope.key));
      const sameCat = scope.wmCat && scope.wmCat !== '全部' ? samePlatform.filter(p => catalog.wmCategoryOf(p) === scope.wmCat) : [];
      const pool = sameCat.length ? sameCat : samePlatform;
      if (!pool.length) return; // 服务端也无数据时保留本地候选/空态
      const label = sameCat.length ? '同类推荐' : '周边推荐';
      const rankedPool = catalog.sortLocalList(catalog.dedupeOffersExact(pool), { seed: scope.seed });
      const stores = catalog.wmStores(rankedPool, { seed: scope.seed, scene: scope.key })
        .map((s, i) => Object.assign({}, s, { rid: 'store_fb_srv_' + i }));
      const wmHead = (scope.key === 'instant' ? '闪购' : scope.platform) + ' · ' + label + '（当前筛选暂无商品）';
      this._storeAll = stores;
      this._storeShown = Math.min(STORE_PAGE, stores.length);
      const recoExIds = [];
      stores.slice(0, STORE_PAGE).forEach(s => (s.allPkgs || s.pkgs || []).forEach(p => { if (p && (p.id || p.pid)) recoExIds.push(String(p.id || p.pid)); }));
      this.setData({
        wmStores: stores.slice(0, STORE_PAGE), wmStoreTotal: stores.length, wmHead,
        listAllShown: this._storeShown >= stores.length,
        recoExcludeIds: recoExIds.slice(0, 60).join(',')
      });
    }).catch(() => { /* 服务端失败保留本地兜底，不虚构数据 */ });
  },
  _cancelNearby() {
    this._fallbackSig = '';
    this._fallbackSeq = (this._fallbackSeq || 0) + 1;
  },
  applyFilters() {
    const key = this.data.key;
    if (key === 'ec') {
      // 电商隐藏券：顶部固定 京东 / 淘宝 / 抖音 三个选项，选哪个展示哪个；不混排、不跨平台比较
      const EC_TABS = ['京东', '淘宝', '抖音'];
      const platforms = EC_TABS;
      let platform = EC_TABS.indexOf(this.data.platform) >= 0 ? this.data.platform : '';
      if (!platform) platform = pickPlatform('ec', catalog.ecPlatforms(), '') || '京东';
      if (EC_TABS.indexOf(platform) < 0) platform = EC_TABS[0];
      const ecTaobao = catalog.isTaobaoPlatform(platform);
      // 仅当全部淘宝商品都暂不可购买时展示维护提示；上游恢复（后台开关打开）后自动切回常规说明
      const ecTaobaoBlocked = ecTaobao && !catalog.byScene('ec').some(p => p.platform === '淘宝' && p.purchaseAvailable !== false);
      let kw = this.data.kw;
      // 品类：仅展示当前平台可用品类，零食/日用品/居家优先
      const cats = ['全部'].concat(catalog.ecCategories(platform).slice(0, 16));
      let cat = this.data.cat || '全部';
      if (cats.indexOf(cat) < 0) cat = '全部';
      const offersAll = catalog.ecOffers({
        kw, platform, cat, sort: this.data.sort
      }).map((p, i) => Object.assign(offerView(p), { rid: 'offer_' + i }));
      this._offerAll = offersAll;
      this._offerShown = Math.min(PAGE_SIZE, offersAll.length);
      const ecAllShown = this._offerShown >= offersAll.length;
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
      const ecEmptyTitle = platform === '抖音'
        ? (kwLower ? '没有找到相关抖音商品或领券活动' : '抖音商品与领券活动暂未上新')
        : '没有找到相关商品';
      const ecEmptyTip = platform === '抖音'
        ? (kwLower ? '换个关键词试试，或清空搜索查看全部抖音好物与领券活动' : '可以先看看京东 / 淘宝隐藏券，抖音上新后会第一时间展示')
        : '';
      const recoExcludeIds = offersAll.slice(0, 60).map(o => o.pid || o.id).filter(Boolean).join(',');
      this._couponActs = ecActs;
      this._couponQuick = [];
      this.setData({
        platforms, platform, ecTaobao, ecTaobaoBlocked, ecEmptyTitle, ecEmptyTip, kw, cats, cat,
        sorts: ['综合', '券后价', '销量', '好评'],
        offers: offersAll.slice(0, PAGE_SIZE), offerTotal: offersAll.length,
        listAllShown: ecAllShown,
        recoExcludeIds,
        dyPicks: [], acts: ecActs,
        sortOptions: [], showDist: false, showFilter: false
      });
      this.applyCouponView();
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
      this.setData({
        movieCats: cats, movieCat: cat, movieActs: list.map(movieView), products: [],
        listAllShown: true, recoExcludeIds: '',
        sortOptions: DEFAULT_SORTS, sortKey: 'default', showDist: false, showFilter: false
      });
      return;
    }
    // 外卖 / 闪购：美团风格门店列表（按门店聚合 + 分类筛选），仍只展示当前单一平台
    if (key === 'waimai' || key === 'instant') {
      const seed = this.data.recoSeed || 1;
      const platforms = catalog.platformsForScene(key);
      const platform = pickPlatform(key, platforms, this.data.platform) || '美团';
      const samePlat = p => p.platform === platform || catalog.waimaiPlatformKey(p.platform) === catalog.waimaiPlatformKey(platform);
      const allSamePlat = catalog.searchProducts('', key).filter(samePlat);
      let list = catalog.searchProducts(this.data.kw, key).filter(samePlat);
      // 外卖：始终展示完整品类（含当前城市暂无商品的品类），可展开全部分类后切换
      const wmCats = key === 'waimai' ? catalog.WM_CATS.slice() : catalog.wmCategories(allSamePlat);
      let wmCat = this.data.wmCat || '全部';
      if (wmCats.indexOf(wmCat) < 0) wmCat = '全部';
      if (wmCat !== '全部') list = list.filter(p => catalog.wmCategoryOf(p) === wmCat);
      const priceBand = this.data.priceBand || '全部';
      const distBand = this.data.distBand || '不限';
      if (priceBand !== '全部') list = list.filter(p => inPriceBand(p, priceBand));
      if (distBand !== '不限') list = list.filter(p => inDistBand(p, distBand));
      const sortOptions = sortOptionsFor(key);
      let sortKey = this.data.sortKey || 'default';
      if (!sortOptions.some(o => o.key === sortKey)) sortKey = 'default';
      const hasKw = !!String(this.data.kw || '').trim();
      // 搜索时默认按距离从近到远；非搜索时按本地统一排序（3km 内 → 60~120 元档 → 用户习惯 → 同档稳定打散）
      const effectiveSort = (hasKw && sortKey === 'default') ? 'distance' : sortKey;
      let storesAll = sortStores(catalog.wmStores(catalog.rankByValue(list, { seed }), { seed, scene: key }), effectiveSort, seed)
        .map((s, i) => Object.assign({}, s, { rid: 'store_' + i }));
      let wmHead = key === 'instant'
        ? '闪购 · ' + (wmCat === '全部' ? '附近好物' : wmCat)
        : platform + ' · ' + (wmCat === '全部' ? '附近外卖套餐' : wmCat);
      let fallbackScope = null;
      if (!storesAll.length) {
        // 空态补位：先用本地同平台同场景候选（优先同分类），仍无则请求服务端同场景兜底，绝不空白
        const sameCatPool = wmCat !== '全部' ? allSamePlat.filter(p => catalog.wmCategoryOf(p) === wmCat) : [];
        const pool = sameCatPool.length ? sameCatPool : allSamePlat;
        const label = sameCatPool.length ? '同类推荐' : '周边推荐';
        const fbStores = catalog.wmStores(catalog.sortLocalList(catalog.dedupeOffersExact(pool), { seed }), { seed, scene: key })
          .map((s, i) => Object.assign({}, s, { rid: 'store_fb_' + i }));
        if (fbStores.length) {
          storesAll = sortStores(fbStores, 'default', seed);
          wmHead = (key === 'instant' ? '闪购' : platform) + ' · ' + label + '（当前筛选暂无商品）';
        }
        const cityInfo = currentCityInfo();
        fallbackScope = { key, platform, wmCat, kw: String(this.data.kw || '').trim(), city: cityInfo.city || this._locCity || '', seed };
      } else {
        this._wmFbSig = '';
        this._wmFbSeq = (this._wmFbSeq || 0) + 1;
      }
      this._storeAll = storesAll;
      this._storeShown = Math.min(STORE_PAGE, storesAll.length);
      const storesAllShown = this._storeShown >= storesAll.length;
      const hasDist = catalog.searchProducts(this.data.kw, key).some(p => Number.isFinite(Number(p.distanceKm)) && p.distanceKm != null);
      // 已展示门店套餐 id 作为推荐排除项：猜你喜欢只补同场景同品类其他商品
      const recoExcludeIds = [];
      storesAll.slice(0, STORE_PAGE).forEach(s => {
        (s.allPkgs || s.pkgs || []).forEach(p => { if (p && (p.id || p.pid)) recoExcludeIds.push(String(p.id || p.pid)); });
      });
      this.setData({
        platforms, platform, wmCats, wmCat,
        wmStores: storesAll.slice(0, STORE_PAGE), wmStoreTotal: storesAll.length, wmTotal: list.length, wmHead,
        listAllShown: storesAllShown, recoExcludeIds: recoExcludeIds.slice(0, 60).join(','),
        sortOptions, sortKey, showDist: hasDist, showFilter: true, products: [], productTotal: 0,
        nearbyProducts: [], nearbyTitle: '', nearbySub: '', nearbyLoading: false
      }, () => {
        if (fallbackScope) this._loadWmStoreFallback(fallbackScope);
      });
      return;
    }
    // 本地生活（团购）：与外卖一致，先按门店聚合展示，店内套餐可横滑预览；点门店进店，点套餐进套餐详情
    if (key === 'groupbuy') {
      const seed = this.data.recoSeed || 1;
      const platforms = catalog.platformsForScene(key);
      const platform = pickPlatform(key, platforms, this.data.platform) || '美团';
      const samePlat = p => p.platform === platform;
      const allSamePlat = catalog.searchProducts('', key).filter(samePlat);
      let list = catalog.searchProducts(this.data.kw, key).filter(samePlat);
      const cats = ['全部'].concat(catalog.categoriesFor(key));
      let cat = this.data.cat || '全部';
      if (cats.indexOf(cat) < 0) cat = '全部';
      if (cat !== '全部') list = list.filter(p => catalog.merchantCategory(p, key) === cat);
      const priceBand = this.data.priceBand || '全部';
      const distBand = this.data.distBand || '不限';
      if (priceBand !== '全部') list = list.filter(p => inPriceBand(p, priceBand));
      if (distBand !== '不限') list = list.filter(p => inDistBand(p, distBand));
      const sortOptions = sortOptionsFor(key);
      let sortKey = this.data.sortKey || 'default';
      if (!sortOptions.some(o => o.key === sortKey)) sortKey = 'default';
      const hasKw = !!String(this.data.kw || '').trim();
      const effectiveSort = (hasKw && sortKey === 'default') ? 'distance' : sortKey;
      let storesAll = sortStores(catalog.wmStores(catalog.rankByValue(list, { seed }), { seed, scene: key }), effectiveSort, seed)
        .map((s, i) => Object.assign({}, s, { rid: 'store_' + i }));
      let wmHead = platform + ' · ' + (cat === '全部' ? '附近门店套餐' : cat);
      if (!storesAll.length) {
        const sameCatPool = cat !== '全部' ? allSamePlat.filter(p => catalog.merchantCategory(p, key) === cat) : [];
        const pool = sameCatPool.length ? sameCatPool : allSamePlat;
        const label = sameCatPool.length ? '同类推荐' : '周边推荐';
        const fbStores = catalog.wmStores(catalog.sortLocalList(catalog.dedupeOffersExact(pool), { seed }), { seed, scene: key })
          .map((s, i) => Object.assign({}, s, { rid: 'store_fb_' + i }));
        if (fbStores.length) {
          storesAll = sortStores(fbStores, 'default', seed);
          wmHead = platform + ' · ' + label + '（当前筛选暂无商品）';
        }
      }
      this._storeAll = storesAll;
      this._storeShown = Math.min(STORE_PAGE, storesAll.length);
      const storesAllShown = this._storeShown >= storesAll.length;
      const hasDist = catalog.searchProducts(this.data.kw, key).some(p => Number.isFinite(Number(p.distanceKm)) && p.distanceKm != null);
      const recoExcludeIds = [];
      storesAll.slice(0, STORE_PAGE).forEach(s => {
        (s.allPkgs || s.pkgs || []).forEach(p => { if (p && (p.id || p.pid)) recoExcludeIds.push(String(p.id || p.pid)); });
      });
      this.setData({
        platforms, platform, cats, cat,
        wmStores: storesAll.slice(0, STORE_PAGE), wmStoreTotal: storesAll.length, wmTotal: list.length, wmHead,
        listAllShown: storesAllShown, recoExcludeIds: recoExcludeIds.slice(0, 60).join(','),
        sortOptions, sortKey, showDist: hasDist, showFilter: true, products: [], productTotal: 0,
        nearbyProducts: [], nearbyTitle: '', nearbySub: '', nearbyLoading: false
      });
      return;
    }
    // 通用场景：按平台分开展示，不混放、不比较
    const platforms = catalog.platformsForScene(key);
    const platform = pickPlatform(key, platforms, this.data.platform) || DEFAULT_PLATFORM[key] || '';
    const all = catalog.searchProducts('', key);
    let cats = ['全部'];
    if (key === 'groupbuy') {
      // 本地生活：始终展示全部商家类别，可切换查看各品类商品（含当前城市暂无商品的类别）
      cats = ['全部'].concat(catalog.categoriesFor(key));
    } else if (key === 'ride') {
      cats = ['全部'].concat(catalog.categoriesFor(key).filter(c => all.some(p => p.platform === platform && catalog.merchantCategory(p, key) === c)));
    } else if (key === 'hotel') {
      cats = HOTEL_CATS.slice();
    } else if (key === 'ticket') {
      cats = TICKET_CATS.slice();
    } else {
      const fixed = SCENE_CATS[key] || [];
      if (fixed.length > 1) {
        cats = ['全部'].concat(fixed.slice(1).filter(c => all.some(p => p.platform === platform && p.category === c)));
      }
    }
    let cat = this.data.cat || '全部';
    if (cats.indexOf(cat) < 0) cat = '全部';
    let list = catalog.searchProducts(this.data.kw, key).filter(p => p.platform === platform);
    if (cat !== '全部') {
      list = list.filter(p => {
        if (key === 'groupbuy' || key === 'ride') return catalog.merchantCategory(p, key) === cat;
        if (key === 'hotel') return hotelCatOf(p) === cat;
        if (key === 'ticket') return ticketCatOf(p) === cat;
        return p.category === cat;
      });
    }
    const priceBand = this.data.priceBand || '全部';
    const distBand = this.data.distBand || '不限';
    if (priceBand !== '全部') list = list.filter(p => inPriceBand(p, priceBand));
    if (distBand !== '不限') list = list.filter(p => inDistBand(p, distBand));
    const interactive = !!FILTER_SCENES[key];
    const sortOptions = interactive ? sortOptionsFor(key) : DEFAULT_SORTS;
    let sortKey = this.data.sortKey || 'default';
    if (!sortOptions.some(o => o.key === sortKey)) sortKey = 'default';
    const hasKw = !!String(this.data.kw || '').trim();
    const seed = this.data.recoSeed || 1;
    // 默认综合复用本地统一排序：3km 内优先 → 60~120 元档优先 → 用户习惯 → 同档稳定打散；
    // 搜索时保留关键词相关顺序，并将有距离信息的本地商品靠前。
    if (sortKey === 'default') {
      const base = catalog.dedupeOffersExact(list);
      // 酒店/门票按距离优先（有定位坐标时服务端会返回 distanceKm）；无距离数据时按原顺序
      const byDistFirst = key === 'hotel' || key === 'ticket';
      const ranked = (hasKw || byDistFirst) ? catalog.sortByDistance(base) : catalog.sortLocalList(base, { seed });
      list = (byDistFirst && !hasKw) ? ranked : catalog.diversifyByStore(ranked);
    } else if (interactive) list = catalog.diversifyByStore(catalog.dedupeOffersExact(sortProductList(list, sortKey)));
    else list = catalog.dedupeOffersExact(list);
    const showDist = interactive && list.some(p => Number.isFinite(Number(p.distanceKm)) && p.distanceKm != null);
    const views = list.map((p, i) => Object.assign(cardView(p), { rid: 'prod_' + i }));
    this._listAll = views;
    // 空态补位：先展示本地同平台候选（优先同分类），再异步请求服务端同场景兜底；失败保留本地候选
    let nearbyProducts = [];
    let nearbyTitle = '';
    let nearbySub = '';
    let nearbyLoading = false;
    let nearbyScope = null;
    if (!views.length) {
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
    } else {
      this._cancelNearby();
    }
    this._listShown = Math.min(PAGE_SIZE, views.length);
    const listAllShown = this._listShown >= views.length;
    // 已展示商品 id（空态兜底展示的同类推荐也计入），底部猜你喜欢只补同场景同品类的其他商品
    const recoExclude = views.slice(0, 60).map(v => v.id).filter(Boolean);
    if (!views.length) (nearbyProducts || []).slice(0, 60).forEach(v => { if (v && v.id) recoExclude.push(String(v.id)); });
    this.setData({
      platforms, platform, cats, cat,
      products: views.slice(0, PAGE_SIZE), productTotal: views.length,
      nearbyProducts, nearbyTitle, nearbySub, nearbyLoading,
      listAllShown, recoExcludeIds: recoExclude.join(','),
      sortOptions, sortKey, showDist, showFilter: interactive
    }, () => {
      if (nearbyScope) this._loadNearbyFromServer(nearbyScope);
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
    this.setData({ travelEntries: entries, travelActs: all.slice(0, 6) });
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
        const res = await API.lookupPaste(text);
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
    wx.navigateTo({ url: '/pages/activity/activity?id=' + encodeURIComponent(this.data.emptyActivityId) });
  },
  openTravelActDirect(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    wx.navigateTo({ url: '/pages/activity/activity?id=' + encodeURIComponent(id) + '&go=1' });
  },
  goOrders() { nav.push('/pages/orders/orders'); },
  tapWmBanner() {
    const id = this.data.wmBannerActivityId;
    if (id) {
      const go = this.data.wmBannerGo;
      wx.navigateTo({ url: '/pages/activity/activity?id=' + encodeURIComponent(id) + (go ? '&go=1' : '') });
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
    return { title: '算利聚合 · ' + (this.data.scene.name || '领券省钱'), path: API.sharePath('/pages/scene/scene?key=' + encodeURIComponent(this.data.key)) };
  }
});
