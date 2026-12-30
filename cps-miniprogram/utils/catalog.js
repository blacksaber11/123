/**
 * 原生小程序商品目录：仅展示服务端实时商品与活动（无本地示例数据），统一动作能力说明。
 * 合规规则：不做多平台混放与跨平台比价，不同平台分开展示；同款只能选一家时按佣金更高者选品；淘宝 / 天猫只复制淘口令。
 */
const API = require('./api');
const location = require('./location');
const prefs = require('./prefs');
const userProfile = require('./userProfile');
const rebateRules = require('./rebateRules');
const appConfig = require('../config');

const NOTICE_DEFAULT = '平台仅提供优惠信息与导购服务，价格与售后以商家页面为准；预估返利以最终结算为准';

// 首页默认入口顺序（符合使用习惯：高频外卖/电商靠前；后台可通过 homeSceneOrder 调整）
const SCENES = [
  { key: 'waimai', name: '外卖红包', icon: 'bowl', iconColor: 'orange', image: '/assets/scene-icons/waimai.png', desc: '天天神券 · 外卖套餐', color: '#FFF1E6', ink: '#FF7A1A' },
  { key: 'ec', name: '电商隐藏券', icon: 'bag', iconColor: 'blue2', image: '/assets/scene-icons/ec.png', desc: '隐藏优惠券 · 分平台浏览', color: '#EAF2FF', ink: '#3B7BFF' },
  { key: 'groupbuy', name: '本地生活', icon: 'store', iconColor: 'pink', image: '/assets/scene-icons/groupbuy.png', desc: '餐饮 / 休闲娱乐 / 连锁到店', color: '#FFF0F0', ink: '#F0506E' },
  { key: 'price-tool', name: '查返利', icon: 'search', iconColor: 'blue2', image: '/assets/scene-icons/price-tool.png', desc: '粘贴链接或文案 · 秒查有没有返金豆', color: '#EAF2FF', ink: '#3B7BFF' },
  { key: 'instant', name: '闪购即时零售', icon: 'zap', iconColor: 'orange2', image: '/assets/scene-icons/instant.png', desc: '超市便利 · 生鲜日用 · 小时达', color: '#FFF3E8', ink: '#F97316' },
  { key: 'hotel', name: '酒店民宿', icon: 'hotel', iconColor: 'teal', image: '/assets/scene-icons/hotel.png', desc: '酒店 / 民宿 · 房型预订', color: '#E7F8F1', ink: '#12A673' },
  { key: 'movie', name: '电影票', icon: 'film', iconColor: 'pink', image: '/assets/scene-icons/movie.png', desc: '观影券 · 双人套餐', color: '#FEECEA', ink: '#F0506E' },
  { key: 'ticket', name: '景点门票', icon: 'ticket', iconColor: 'teal2', image: '/assets/scene-icons/ticket.png', desc: '城市景点 · 门票预约', color: '#E7F8F1', ink: '#0F9D7A' },
  { key: 'ride', name: '打车加油', icon: 'car', iconColor: 'gold2', image: '/assets/scene-icons/ride.png', desc: '出行券 · 加油立减', color: '#FFF5E2', ink: '#E89A17' },
  { key: 'express', name: '快递优惠券', icon: 'parcel', iconColor: 'blue3', image: '/assets/scene-icons/express.png', desc: '寄件立减 · 快递会员', color: '#EAF4FF', ink: '#2F7BE4' },
  { key: 'software', name: '会员卡券', icon: 'software', iconColor: 'purple2', image: '/assets/scene-icons/software.png', desc: '视频 / 音乐 / 工具 / 网盘会员', color: '#F1EDFF', ink: '#7C5CFC' },
  { key: 'travel', name: '机票火车票', icon: 'plane', iconColor: 'blue2', image: '/assets/scene-icons/travel.png', desc: '机票 · 火车票 · 出行预订', color: '#EAF2FF', ink: '#3B7BFF' }
];

const SCENE_NOTES = {
  waimai: '外卖套餐按门店与分类展示，不做跨平台比较；页面价格可能与平台页面略有差异，以实际下单为准；若已有优惠券，价格会更低；金豆按实际付款金额计算。',
  groupbuy: '到店团购券数量、可用门店与预约规则以券详情为准；页面价格以实际下单为准；若已有优惠券，价格会更低；金豆按实际付款金额计算。',
  hotel: '入住 / 离店日期、房型与取消政策以确认页为准；先帮你选好酒店与房型。',
  ticket: '入园日期、实名信息与预约时段在下单确认时填写；先选好景点与票种。',
  travel: '机票 / 火车票需实时班次与日期选择，本页提供出行优惠入口，点击后选择班次与日期。',
  instant: '超市便利、水果生鲜、零食日用等附近好物优先展示，药品类作为补充；部分超市便利/生鲜为门店券，配送/自提与使用范围以商家页面为准。价格以实付为准，金豆按实际付款金额计算。',
  movie: '仅提供电影通兑券 / 观影套餐，不支持选影片、影院、场次或座位；购券后按页面指引兑换。',
  ec: '商品与隐藏券按类别展示，具体规格、库存与优惠以商品页为准。',
  ride: '打车 / 加油 / 充电优惠券包；目的地与油站金额在使用时填写。',
  express: '寄件地址、重量与时效在寄件时填写；本页提供寄件券包 / 快递会员。',
  software: '会员账号与兑换方式以商品页为准。'
};

const PLATFORM_ENTRIES = {
  '京东': 'https://m.jd.com/',
  '唯品会': 'https://m.vip.com/',
  '美团': 'https://m.meituan.com/',
  '美团外卖': 'https://m.meituan.com/',
  '饿了么': 'https://h5.ele.me/',
  '飞猪': 'https://m.fliggy.com/',
  '携程': 'https://m.ctrip.com/',
  '同程': 'https://m.ly.com/',
  '去哪儿': 'https://m.qunar.com/',
  '猫眼电影': 'https://m.maoyan.com/'
};

// 暂未形成真实归因闭环、暂时隐藏的平台（与后端 HIDDEN_PLATFORM_NAMES 保持一致）
const HIDDEN_PLATFORM_NAMES = [
  '携程', '中石化', '中国石化', '中石油', '中国石油', '特来电', '星星充电',
  '万达影城', '万达电影', '猫眼电影', '猫眼', '菜鸟裹裹', '菜鸟',
  '顺丰速运', '顺丰', '腾讯视频', '网易云音乐'
];

function isHiddenPlatformText(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  return HIDDEN_PLATFORM_NAMES.some(name => s === name || s.indexOf(name) === 0);
}

/** 外卖平台标准化：美团 / 美团外卖 -> 美团；淘宝 / 淘宝闪购 -> 淘宝闪购 */
function waimaiPlatformKey(platform) {
  const s = String(platform || '').trim();
  if (!s) return '';
  if (/^美团/.test(s)) return '美团';
  if (/^淘宝/.test(s) || s === '淘宝闪购') return '淘宝闪购';
  return s;
}

/** 外卖已接入平台（未接入平台不在比价与列表中展示） */
function isWaimaiIntegrated(platform) {
  const k = waimaiPlatformKey(platform);
  return k === '美团' || k === '淘宝闪购';
}

function waimaiShortName(platform) {
  return waimaiPlatformKey(platform) || String(platform || '平台').trim();
}

/** 佣金评分：优先佣金（分），其次佣金率 × 价格；仅用于“只能选一家时选佣金更高者”的内部选品 */
function commissionScore(p) {
  if (!p) return 0;
  const cents = Number(p.commissionCents || 0);
  if (isFinite(cents) && cents > 0) return cents;
  const rate = Number(p.commissionRate || 0);
  if (isFinite(rate) && rate > 0) return rate * Number(p.price || 0) * 100;
  const raw = Number(p.commission || 0);
  return isFinite(raw) && raw > 0 ? raw : 0;
}

function pickHigherCommission(list) {
  return (list || []).reduce((best, p) => (!best || commissionScore(p) > commissionScore(best) ? p : best), null);
}

/** 从商品列表提取平台并按平台最高佣金降序排列（同佣金按商品数、平台名） */
function platformsFromProducts(list) {
  const map = {};
  (list || []).forEach(p => {
    if (!p || !p.platform) return;
    if (!map[p.platform]) map[p.platform] = { platform: p.platform, score: 0, count: 0 };
    map[p.platform].count += 1;
    map[p.platform].score = Math.max(map[p.platform].score, commissionScore(p));
  });
  return Object.keys(map).map(k => map[k])
    .sort((a, b) => (b.score - a.score) || (b.count - a.count) || a.platform.localeCompare(b.platform))
    .map(x => x.platform);
}

function platformsForScene(sceneKey, kw) {
  const list = sceneKey ? searchProducts(kw || '', sceneKey) : state.products.slice();
  return platformsFromProducts(list);
}

/** 外卖比价保留辅助校验（界面不再展示跨平台比价） */
function sameWaimaiPackage(ap, c) {
  if (!c) return false;
  const aStore = String(ap.storeId || '').trim();
  const aSpu = String(ap.spuKey || '').trim();
  const aPkg = String(ap.pkgSpec || '').trim();
  const cStore = String(c.storeId || '').trim();
  const cSpu = String(c.spuKey || '').trim();
  const cPkg = String(c.pkgSpec || '').trim();
  if (cStore && aStore && cStore !== aStore) return false;
  if (cSpu && aSpu && cSpu !== aSpu) return false;
  if (cPkg && aPkg && cPkg !== aPkg) return false;
  return true;
}

function isTaobaoPlatform(platform, channelKey) {
  if (channelKey === 'jutuike') return false;
  const s = String(platform || '').trim();
  if (!s || /^美团/.test(s)) return false;
  return s === '淘宝' || s === '天猫' || s === '淘宝闪购' || s.indexOf('天猫') === 0 || s.indexOf('淘宝') === 0;
}

function platformEntry(platform) {
  const key = String(platform || '').trim();
  if (!key || isTaobaoPlatform(key)) return '';
  const names = Object.keys(PLATFORM_ENTRIES);
  for (let i = 0; i < names.length; i++) {
    if (key.indexOf(names[i]) >= 0 || names[i].indexOf(key) >= 0) return PLATFORM_ENTRIES[names[i]];
  }
  return '';
}

function actionInfo(p, platform) {
  const pl = platform || (p && p.platform) || '精选优惠';
  const cap = p && p.linkCapability;
  if (p && p.scene === 'waimai') {
    const short = waimaiShortName(pl);
    if (isTaobaoPlatform(pl, p.channelKey)) {
      return { type: 'copy_code', label: `复制淘口令去${short}下单`, capLabel: '优惠与价格以下单页为准' };
    }
    if (/^美团/.test(pl) || cap === 'meituan_dynamic' || (cap && cap !== 'generic' && cap !== 'copy_code')) {
      return {
        type: 'direct',
        label: `去${short}下单`,
        capLabel: '优惠与价格以下单页为准'
      };
    }
    return {
      type: 'fallback',
      label: `去${short}下单`,
      capLabel: '优惠与价格以下单页为准'
    };
  }
  if (isTaobaoPlatform(pl, p && p.channelKey) || (cap === 'copy_code' && (!platform || platform === p.platform))) {
    return { type: 'copy_code', label: '复制淘口令去淘宝下单', capLabel: '优惠与价格以下单页为准' };
  }
  if (cap === 'taobao_link') {
    return { type: 'direct', label: '打开淘宝商品页', capLabel: '优惠与价格以下单页为准' };
  }
  if (cap && cap !== 'generic' && cap !== 'copy_code') {
    return {
      type: 'direct',
      label: (cap === 'mini_program' || cap === 'mini_route') ? `去${pl}下单` : `打开${pl}商品 / 活动页下单`,
      capLabel: '优惠与价格以下单页为准'
    };
  }
  return {
    type: 'fallback',
    label: '领取优惠券下单',
    capLabel: '优惠与价格以下单页为准'
  };
}

const LOCAL_PRODUCTS = [];
const LOCAL_ACTIVITIES = [];

const state = {
  loaded: false,
  loading: false,
  loadingText: '',
  offline: false,
  offlineReason: '',
  notice: NOTICE_DEFAULT,
  products: [],
  activities: [],
  user: null,
  opened: false,
  updatedAt: 0,
  // 本地缓存与增量同步状态
  cacheScope: '',
  syncedAt: 0,
  cacheMode: '',
  fromCache: false,
  needsFull: false,
  deltaCount: 0,
  cacheChunks: 0,
  syncFailed: false,
  syncError: '',
  // 当地目录快同步仍在后台分批落库：页面据此展示“继续加载更多当地商品”的柔和进度
  citySyncing: false,
  // 区域优先推荐状态：matchedLevel / fallbackLevel / hint（不伪造距离，供给不足如实回退全城）
  regionTag: '',
  locationScope: null,
  // 后台下发的首页入口顺序（空数组时使用 SCENES 默认顺序）
  sceneOrder: []
};

/* ===== 本地全量缓存（分片存储，单 key 不超过 1MB） + 增量更新 ===== */
const CACHE_VERSION = 4;
const CACHE_META_KEY = 'cps_catalog_meta_v1';
const CACHE_CHUNK_PREFIX = 'cps_catalog_chunk_v1_';
const CACHE_HOME_KEY = 'cps_catalog_home_v1';
// 增量更新层：基础分片不动，只把 API 下发有变化的商品/下架 id 写入增量层，读取时在内存合并。
// 累计变化过多时自动回落全量重写并清空增量层（控制体积与读取耗时）。
const CACHE_DELTA_KEY = 'cps_catalog_delta_v1';
const CACHE_DELTA_MAX_ITEMS = 400;
const CACHE_DELTA_MAX_BYTES = 700 * 1024;
const CHUNK_SIZE = 120;

function hasWxStorage() {
  return typeof wx !== 'undefined' && typeof wx.getStorageSync === 'function' && typeof wx.setStorageSync === 'function';
}
function cacheGet(key) {
  if (!hasWxStorage()) return null;
  try { return wx.getStorageSync(key) || null; } catch (e) { return null; }
}
function cacheSet(key, val) {
  if (!hasWxStorage()) return false;
  try { wx.setStorageSync(key, val); return true; } catch (e) { return false; }
}
function cacheRemove(key) {
  if (!hasWxStorage()) return;
  try { wx.removeStorageSync(key); } catch (e) { /* 忽略 */ }
}
function parseJson(v, fallback) {
  if (v === null || v === undefined || v === '') return fallback;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch (e) { return fallback; }
}

/** 缓存作用域：城市 + 1km 网格（两位小数，与服务端附近网格取整一致）+ 半径 */
function scopeKeyOf(loc) {
  const city = normalizeCityName((loc && loc.city) || '');
  const lat = Number(loc && loc.lat);
  const lng = Number(loc && loc.lng);
  const hasCoords = loc && loc.lat !== undefined && loc.lat !== null && loc.lng !== undefined && loc.lng !== null && Number.isFinite(lat) && Number.isFinite(lng);
  const radius = Number(loc && loc.radius) || 3.5;
  return city + '|' + (hasCoords ? (Math.round(lat * 100) / 100) + ',' + (Math.round(lng * 100) / 100) + ',' + radius : 'city');
}

/* ===== 本地生活按定位城市过滤（本地城市优先；服务端周边兜底商品与无城市的全国通用券保留） ===== */
const CITY_SCOPED_SCENES = new Set(['waimai', 'groupbuy', 'instant', 'hotel', 'ticket']);
function cityMatches(pCity, city) {
  const a = String(pCity || '').trim();
  const b = String(city || '').trim();
  if (!a || !b) return true;
  return a === b || a.replace(/市$/, '') === b.replace(/市$/, '');
}
/** 是否为外地本地生活商品（相对当前定位城市；同城结果始终优先展示） */
function isOtherCityProduct(p, loc) {
  if (!p || !CITY_SCOPED_SCENES.has(String(p.scene || ''))) return false;
  if (p.recommendation && p.recommendation.type === 'other_city') return true;
  const useLoc = loc || location.cached() || location.current();
  const city = String((useLoc && useLoc.city) || '').trim();
  const pCity = String(p.city || '').trim();
  if (!city || !pCity) return false;
  return !cityMatches(pCity, city);
}
function filterCityProducts(list, loc) {
  const useLoc = loc || location.cached() || location.current();
  const city = String((useLoc && useLoc.city) || '').trim();
  if (!city) return list || [];
  return (list || []).filter(p => {
    if (!p || !CITY_SCOPED_SCENES.has(String(p.scene || ''))) return true;
    if (!p.city) return true;
    if (p.recommendation) return true;
    return cityMatches(p.city, city);
  });
}

/* ===== 区域标签优先推荐：区县 / 街道 / 小区命中优先，供给不足时如实回退全城并给出提示（不伪造距离） ===== */
const REGION_MIN_MATCH = 8;
function regionTagOf(loc) {
  const o = loc || {};
  return [o.city, o.district, o.street, o.community, o.accuracy].map(v => String(v || '').trim()).join('|');
}
function productRegionMatchLevel(p, scope) {
  if (!p || !scope || !CITY_SCOPED_SCENES.has(String(p.scene || ''))) return '';
  const pCity = String(p.city || '').trim();
  if (pCity && scope.city && !cityMatches(pCity, scope.city)) return '';
  const pCommunity = String(p.community || '').trim();
  const pStreet = String(p.street || '').trim();
  const pDistrict = String(p.district || '').trim();
  if (scope.community && pCommunity && pCommunity === scope.community) return 'community';
  if (scope.street && pStreet && pStreet === scope.street) return 'street';
  if (scope.district && pDistrict && pDistrict === scope.district) return 'district';
  return '';
}
function computeRegionScope(products, loc) {
  const useLoc = loc || location.cached() || location.current();
  const scope = {
    city: String(useLoc.city || '').trim(),
    district: String(useLoc.district || '').trim(),
    street: String(useLoc.street || '').trim(),
    community: String(useLoc.community || '').trim()
  };
  if (!scope.city || (!scope.district && !scope.street && !scope.community)) {
    return { active: false, matchedLevel: 'city', fallbackLevel: 'city', hint: '', scope };
  }
  const local = (products || []).filter(p => p && CITY_SCOPED_SCENES.has(String(p.scene || '')));
  if (!local.length) return { active: false, matchedLevel: 'city', fallbackLevel: 'city', hint: '', scope };
  const matched = local.filter(p => !!productRegionMatchLevel(p, scope));
  if (matched.length >= REGION_MIN_MATCH) {
    const matchedLevel = matched.some(p => scope.community && String(p.community || '') === scope.community) ? 'community'
      : (matched.some(p => scope.street && String(p.street || '') === scope.street) ? 'street' : 'district');
    const label = matchedLevel === 'community' ? (scope.community || scope.district)
      : (matchedLevel === 'street' ? (scope.street || scope.district) : scope.district);
    return {
      active: true, matchedLevel, fallbackLevel: matchedLevel,
      hint: `已优先展示${label}附近的商品`,
      scope
    };
  }
  // 商品没有区县/街道标签时，按附近网格距离字段（distanceKm）判断：有附近商品就明确提示“已优先展示附近”
  const nearCount = local.filter(p => p && p.distanceKm !== null && p.distanceKm !== undefined && Number.isFinite(Number(p.distanceKm))).length;
  if (nearCount >= 4) {
    return {
      active: true, matchedLevel: 'nearby', fallbackLevel: 'nearby',
      hint: `已优先展示您附近 3 公里内的商品（共 ${nearCount} 个，其余为${scope.city}全城推荐）`,
      scope
    };
  }
  const areaName = scope.district || scope.street || scope.community;
  return {
    active: false, matchedLevel: 'city', fallbackLevel: 'city',
    hint: areaName ? `${areaName}附近可推荐商品较少，先为你展示${scope.city}全城推荐` : '',
    scope
  };
}
function applyLocationScope(loc) {
  state.regionTag = regionTagOf(loc);
  state.locationScope = computeRegionScope(state.products, loc);
  return state.locationScope;
}

function readCacheMeta() {
  return parseJson(cacheGet(CACHE_META_KEY), null);
}

function clearCacheProducts(meta) {
  const chunks = meta && Number(meta.chunks) > 0 ? Number(meta.chunks) : 0;
  if (chunks) {
    for (let i = 0; i < chunks; i++) cacheRemove(CACHE_CHUNK_PREFIX + i);
  } else if (hasWxStorage() && typeof wx.getStorageInfoSync === 'function') {
    try {
      const info = wx.getStorageInfoSync();
      (info && info.keys || []).forEach(key => {
        if (String(key).indexOf(CACHE_CHUNK_PREFIX) === 0) cacheRemove(key);
      });
    } catch (e) { /* 忽略 */ }
  }
  cacheRemove(CACHE_META_KEY);
}

function readDeltaOverlay(scopeKey) {
  const raw = parseJson(cacheGet(CACHE_DELTA_KEY), null);
  if (!raw || !scopeKey || raw.scopeKey !== scopeKey) return null;
  const items = Array.isArray(raw.items) ? raw.items.filter(p => p && p.id) : [];
  const removedIds = Array.isArray(raw.removedIds) ? raw.removedIds.map(String) : [];
  if (!items.length && !removedIds.length) return null;
  return { scopeKey, items, removedIds };
}
function clearDeltaOverlay() { cacheRemove(CACHE_DELTA_KEY); }
function applyDeltaOverlay(products, overlay) {
  if (!overlay) return products;
  const map = new Map();
  (products || []).forEach(p => { if (p && p.id) map.set(String(p.id), p); });
  overlay.items.forEach(p => { if (p && p.id) map.set(String(p.id), p); });
  overlay.removedIds.forEach(id => map.delete(String(id)));
  return Array.from(map.values());
}

function readCacheProducts(meta) {
  if (!meta || !Number.isInteger(Number(meta.chunks)) || Number(meta.chunks) <= 0) {
    clearCacheProducts(meta);
    return null;
  }
  const out = [];
  const chunks = Number(meta.chunks);
  for (let i = 0; i < chunks; i++) {
    const arr = parseJson(cacheGet(CACHE_CHUNK_PREFIX + i), null);
    if (!Array.isArray(arr)) {
      clearCacheProducts(meta);
      return null;
    }
    out.push.apply(out, arr);
  }
  if (Number(meta.total) < 0 || out.length !== Number(meta.total) || out.some(p => !p || !p.id)) {
    clearCacheProducts(meta);
    return null;
  }
  return applyDeltaOverlay(out, readDeltaOverlay(meta.scopeKey));
}

function cacheByteSize(str) {
  try {
    return typeof Buffer !== 'undefined' ? Buffer.byteLength(str, 'utf8') : unescape(encodeURIComponent(str)).length;
  } catch (e) {
    return String(str || '').length;
  }
}

/**
 * 增量写入本地缓存：只在增量层记录本次 API 返回的变化商品和下架 id，基础分片不做整包重写。
 * 返回 false 时由调用方退回 writeCache 全量重写（如基础缓存不存在或增量层累计过大）。
 */
function writeCacheDelta(scopeKey, metaObj, incoming, removedIds) {
  if (!hasWxStorage()) return false;
  const existing = readCacheMeta();
  if (!existing || existing.scopeKey !== scopeKey || Number(existing.cacheVersion) !== CACHE_VERSION || Number(existing.chunks) <= 0) return false;
  const prev = readDeltaOverlay(scopeKey) || { items: [], removedIds: [] };
  const byId = new Map();
  prev.items.forEach(p => { if (p && p.id) byId.set(String(p.id), p); });
  const removed = new Set(prev.removedIds.map(String));
  (Array.isArray(incoming) ? incoming : []).forEach(p => {
    if (!p || !p.id) return;
    const id = String(p.id);
    byId.set(id, p);
    removed.delete(id);
  });
  (Array.isArray(removedIds) ? removedIds : []).forEach(id => {
    const s = String(id);
    byId.delete(s);
    removed.add(s);
  });
  const overlay = { scopeKey, items: Array.from(byId.values()), removedIds: Array.from(removed), updatedAt: Date.now() };
  const encoded = JSON.stringify(overlay);
  if (overlay.items.length > CACHE_DELTA_MAX_ITEMS || cacheByteSize(encoded) > CACHE_DELTA_MAX_BYTES) return false;
  if (!cacheSet(CACHE_DELTA_KEY, encoded)) return false;
  const meta = Object.assign({}, existing, metaObj, {
    // 基础分片未变：chunks/total 维持基础数据数量，读取时叠加增量层
    chunks: existing.chunks,
    total: existing.total,
    overlay: overlay.items.length > 0 || overlay.removedIds.length > 0,
    updatedAt: Date.now()
  });
  if (!cacheSet(CACHE_META_KEY, JSON.stringify(meta))) { clearDeltaOverlay(); return false; }
  return true;
}

function writeCache(scopeKey, metaObj, products) {
  if (!hasWxStorage()) return;
  const oldMeta = readCacheMeta();
  const oldChunks = (oldMeta && Number(oldMeta.chunks)) || 0;
  const chunks = [];
  // 以序列化后的实际字节数分片，条数上限仅作为额外约束；避免长字段商品超出小程序单 key 限额。
  const maxChunkBytes = 900 * 1024;
  let chunk = [];
  let chunkBytes = 2;
  for (const product of products) {
    const encoded = JSON.stringify(product);
    const bytes = typeof Buffer !== 'undefined' ? Buffer.byteLength(encoded, 'utf8') : unescape(encodeURIComponent(encoded)).length;
    const addedBytes = bytes + (chunk.length ? 1 : 0);
    if (chunk.length && (chunk.length >= CHUNK_SIZE || chunkBytes + addedBytes > maxChunkBytes)) {
      chunks.push(chunk);
      chunk = [];
      chunkBytes = 2;
    }
    chunk.push(product);
    chunkBytes += bytes + (chunk.length > 1 ? 1 : 0);
  }
  if (chunk.length) chunks.push(chunk);
  try {
    for (let i = 0; i < chunks.length; i++) {
      const ok = cacheSet(CACHE_CHUNK_PREFIX + i, JSON.stringify(chunks[i]));
      if (!ok) throw new Error('STORAGE_SET_FAILED');
    }
    const meta = Object.assign({}, metaObj, {
      cacheVersion: CACHE_VERSION, scopeKey, chunks: chunks.length, total: products.length, updatedAt: Date.now()
    });
    if (!cacheSet(CACHE_META_KEY, JSON.stringify(meta))) throw new Error('STORAGE_SET_FAILED');
    for (let i = chunks.length; i < oldChunks; i++) cacheRemove(CACHE_CHUNK_PREFIX + i);
    clearDeltaOverlay();
  } catch (e) {
    // 写失败时只清理本次前缀分片，并移除元数据，避免读到混合版本。
    for (let i = 0; i < Math.max(oldChunks, chunks.length); i++) cacheRemove(CACHE_CHUNK_PREFIX + i);
    cacheRemove(CACHE_META_KEY);
    clearDeltaOverlay();
  }
}

/* ===== 按城市保存首屏快照：换城市/再次切回该城市时，先用当地首批商品秒开，再后台增量补齐 ===== */
const CITY_BOOT_PREFIX = 'cps_mp_city_boot_v2_';
const CITY_BOOT_INDEX_KEY = 'cps_mp_city_boot_index_v2';
// 保留最近访问的 8 个城市首屏快照：切回用户之前选过的城市时直接用当地快照秒开，不再整页重新加载
const CITY_BOOT_MAX_CITIES = 8;
const CITY_BOOT_ITEMS = 420;
const CITY_BOOT_FRESH_MS = 2 * 60 * 1000;
function readCityBootCache(city) {
  const key = normalizeCityName(city);
  if (!key) return null;
  const raw = parseJson(cacheGet(CITY_BOOT_PREFIX + key), null);
  if (!raw || !Array.isArray(raw.items) || !raw.items.length) return null;
  if (raw.savedAt && Date.now() - Number(raw.savedAt) > 24 * 60 * 60 * 1000) return null;
  const items = raw.items;
  // 挂上保存时间，供调用方判断快照是否足够新（足够新时先展示快照、延后完整同步）
  items.savedAt = Number(raw.savedAt) || 0;
  return items;
}
function writeCityBootCache(city, items) {
  const key = normalizeCityName(city);
  if (!key || !Array.isArray(items) || !items.length) return;
  try {
    let idx = parseJson(cacheGet(CITY_BOOT_INDEX_KEY), []);
    if (!Array.isArray(idx)) idx = [];
    idx = idx.filter(x => x && x !== key);
    idx.unshift(key);
    for (const old of idx.slice(CITY_BOOT_MAX_CITIES)) cacheRemove(CITY_BOOT_PREFIX + old);
    const payload = JSON.stringify({ city: key, savedAt: Date.now(), items: items.slice(0, CITY_BOOT_ITEMS) });
    if (cacheSet(CITY_BOOT_PREFIX + key, payload)) {
      cacheSet(CITY_BOOT_INDEX_KEY, JSON.stringify(idx.slice(0, CITY_BOOT_MAX_CITIES)));
    }
  } catch (e) { /* 快照写入失败不影响主流程 */ }
}

function readHomeCache(scopeKey) {
  const h = parseJson(cacheGet(CACHE_HOME_KEY), null);
  if (!h || h.scopeKey !== scopeKey) return null;
  return h;
}
function writeHomeCache(scopeKey, home) {
  try {
    cacheSet(CACHE_HOME_KEY, JSON.stringify({
      scopeKey,
      activities: (home && home.activities) || [],
      activityEntries: (home && home.activityEntries) || null,
      clientConfig: (home && home.clientConfig) || null,
      notice: (home && home.notice) || '',
      scenes: (home && home.scenes) || [],
      updatedAt: Date.now()
    }));
  } catch (e) { /* 忽略 */ }
}

// 服务端动态运行配置（场景可展示平台、页面平台选项、默认平台、场景领券入口）：
// 后续加平台（拼多多/抖音团购/抖音电商等）、换活动/改入口只改中台，小程序不需要重新发版
let runtimeConfig = null;
let serverActivityEntries = null;
const FALLBACK_PLATFORM_TABS = {
  ec: [
    { value: '京东', label: '京东', color: '#E1251B', enabled: true },
    { value: '淘宝', label: '淘宝', color: '#FF6A00', enabled: true },
    { value: '拼多多', label: '拼多多', color: '#E02E24', enabled: true }
  ],
  groupbuy: [
    { value: '美团', label: '美团', color: '#FFD100', enabled: true }
  ]
};
const FALLBACK_SHOW_TABS = { ec: true, groupbuy: true };
const FALLBACK_DEFAULT_PLATFORM = { ec: '京东', groupbuy: '美团', waimai: '美团', instant: '美团', hotel: '美团', ticket: '美团' };
function setRuntimeConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') return;
  const next = {};
  if (cfg.scenePlatforms && typeof cfg.scenePlatforms === 'object') next.scenePlatforms = cfg.scenePlatforms;
  if (cfg.platformTabs && typeof cfg.platformTabs === 'object') next.platformTabs = cfg.platformTabs;
  if (cfg.showPlatformTabs && typeof cfg.showPlatformTabs === 'object') next.showPlatformTabs = cfg.showPlatformTabs;
  if (cfg.defaultPlatform && typeof cfg.defaultPlatform === 'object') next.defaultPlatform = cfg.defaultPlatform;
  if (Array.isArray(cfg.allowedMiniAppIds)) next.allowedMiniAppIds = cfg.allowedMiniAppIds;
  if (Object.keys(next).length) runtimeConfig = Object.assign({}, runtimeConfig || {}, next);
  if (Array.isArray(cfg.allowedMiniAppIds)) appConfig.setDynamicTargetAppIds(cfg.allowedMiniAppIds);
}
function getRuntimeConfig() { return runtimeConfig; }
function _normPlatformTab(t) {
  if (!t) return null;
  if (typeof t === 'string') return { value: t, label: t, color: '#374151', enabled: true };
  const value = String(t.value != null ? t.value : (t.platform || t.name || '')).trim();
  if (!value) return null;
  return { value, label: String(t.label || value).trim() || value, color: t.color || '#374151', enabled: t.enabled !== false };
}
/** 取某场景页面要展示的平台选项（服务端中台配置优先，未下发时用内置兜底） */
function getScenePlatformTabs(sceneKey) {
  const rc = runtimeConfig || {};
  let tabs = rc.platformTabs && Array.isArray(rc.platformTabs[sceneKey]) ? rc.platformTabs[sceneKey] : null;
  if (!tabs) {
    if (FALLBACK_PLATFORM_TABS[sceneKey]) tabs = FALLBACK_PLATFORM_TABS[sceneKey];
    else if (rc.scenePlatforms && Array.isArray(rc.scenePlatforms[sceneKey])) {
      tabs = rc.scenePlatforms[sceneKey].map(v => ({ value: v, label: (sceneKey === 'groupbuy' && v === '抖音') ? '抖音团购' : v, color: '#374151' }));
    } else if (sceneKey === 'waimai' || sceneKey === 'instant') {
      tabs = [{ value: '美团', label: '美团', color: '#FFD100' }, { value: '淘宝闪购', label: '淘宝闪购', color: '#FF6A00' }];
    } else tabs = [];
  }
  return (tabs || []).map(_normPlatformTab).filter(t => t && t.enabled !== false);
}
function getShowPlatformTabs(sceneKey) {
  const rc = runtimeConfig || {};
  if (rc.showPlatformTabs && typeof rc.showPlatformTabs[sceneKey] === 'boolean') return rc.showPlatformTabs[sceneKey];
  if (FALLBACK_SHOW_TABS[sceneKey]) return true;
  return false;
}
function getDefaultPlatform(sceneKey) {
  const rc = runtimeConfig || {};
  return (rc.defaultPlatform && rc.defaultPlatform[sceneKey]) || FALLBACK_DEFAULT_PLATFORM[sceneKey] || '';
}
function platformLabelOf(sceneKey, value) {
  const v = String(value || '');
  if (!v) return '';
  const hit = getScenePlatformTabs(sceneKey).find(t => t.value === v);
  return hit ? hit.label : v;
}
function getServerActivityEntries() { return serverActivityEntries; }

function applyHomeData(home, fromCache) {
  if (!home) return;
  if (home.clientConfig) setRuntimeConfig(home.clientConfig);
  if (home.activityEntries && typeof home.activityEntries === 'object') serverActivityEntries = home.activityEntries;
  if (Array.isArray(home.scenes) && home.scenes.length) {
    state.sceneOrder = home.scenes.map(s => (s && s.key) || String(s || '')).filter(Boolean);
  }
  const acts = (home.activities || []).map(a => normalizeActivity(a, false)).filter(Boolean);
  const actMap = {};
  acts.forEach(a => { actMap[a.id] = a; });
  LOCAL_ACTIVITIES.map(a => normalizeActivity(a, true)).filter(Boolean).forEach(a => { if (!actMap[a.id]) actMap[a.id] = a; });
  state.activities = Object.keys(actMap).map(k => actMap[k]);
  if (home.notice) state.notice = home.notice;
  if (!fromCache) {
    state.user = home.user || API.user || state.user || null;
    state.opened = !!home.opened || !!(state.user && state.user.opened);
  } else if (!state.user) {
    state.user = API.user || null;
  }
}

function userCacheTag() {
  const u = API.user || state.user;
  if (!u) return 'guest';
  return [u.id || '', Number(u.level) || 1, u.opened ? 1 : 0].join(':');
}

function normalizeProduct(ap) {
  if (!ap || !ap.id) return null;
  if (ap.price == null) return null;
  // 不返利场景（电影票、软件会员、大牌在线点单等；外卖/团购优惠券下单正常返利）不展示金豆预估
  const rebateExcl = rebateRules.detectRebateExclusion({ scene: ap.scene || '', title: ap.title || '', platform: ap.platform || '' });
  const hideCommission = ap.hideCommission === true || API.isEmployee() || rebateExcl.excluded;
  let price = Number(ap.price);
  if (!isFinite(price)) return null;
  let origPrice = isFinite(Number(ap.origPrice)) ? Number(ap.origPrice) : price;
  const coupon = Number(ap.coupon) || 0;
  const isWaimai = ap.scene === 'waimai';
  let platform = String(ap.platform || '平台');
  // 拼多多 / 抖音电商等是否展示由中台下发的 scenePlatforms 白名单控制（不再写死屏蔽，后续接入无需重发小程序）
  // 暂未形成真实归因闭环的平台暂时隐藏，不展示其商品
  if (isHiddenPlatformText(platform) || isHiddenPlatformText(ap.brand) || isHiddenPlatformText(ap.title)) return null;
  let channelKey = ap.channelKey || '';
  let commissionCents = Number(ap.commissionCents || 0) || 0;
  let commissionRate = Number(ap.commissionRate || 0) || 0;
  // 打车加油聚合商品隐藏渠道名时，用服务商品牌（高德打车 / 中石化等）展示，明确去哪下单
  if (platform === '平台' && ap.scene === 'ride') {
    const m = String(ap.title || '').match(/^(高德打车|滴滴出行|滴滴代驾|花小猪打车|花小猪|中石化|中石油|特来电|星星充电)/);
    if (m) platform = m[1];
  }
  // 同一商品在多个平台可选时：不做多平台展示与比较，仅保留佣金更高的一家
  const options = Array.isArray(ap.platformOptions) ? ap.platformOptions.filter(o => o && o.platform) : [];
  if (options.length) {
    let best = null;
    let bestScore = -1;
    options.forEach(o => {
      const opPrice = o.price != null && isFinite(Number(o.price)) ? Number(o.price) : price;
      const cents = Number(o.commissionCents || 0);
      const rate = Number(o.commissionRate || 0);
      const score = cents > 0 ? cents : (rate > 0 ? rate * opPrice * 100 : 0);
      if (!best || score > bestScore) { best = o; bestScore = score; }
    });
    if (best) {
      const opPrice = best.price != null && isFinite(Number(best.price)) ? Number(best.price) : price;
      const opOrig = best.origPrice != null && isFinite(Number(best.origPrice)) ? Number(best.origPrice) : origPrice;
      price = opPrice;
      origPrice = opOrig < price ? price : opOrig;
      platform = String(best.platform || platform);
      if (best.channelKey) channelKey = best.channelKey;
      if (best.commissionCents != null) commissionCents = Number(best.commissionCents) || 0;
      if (best.commissionRate != null) commissionRate = Number(best.commissionRate) || 0;
    }
  }
  if (isWaimai) platform = waimaiPlatformKey(platform) || platform;
  // 统一美团系 / 抖音系子业务平台名（美团团购、美团门票、美团闪购等 -> 美团），仍按单一平台展示
  if (/^美团/.test(platform)) platform = '美团';
  else if (/^抖音/.test(platform)) platform = '抖音';
  if (isHiddenPlatformText(platform)) return null;
  // 合规拦截：用户端不展示聚合渠道的内部平台统称（平台名称必须明确、与白名单一致）
  if (/合作平台|聚推客|上游|原平台/.test(platform)) return null;
  // 平台白名单：优先使用服务端下发的 scenePlatforms（后续接入新平台只改服务端，小程序无需发版）
  const rcfg = runtimeConfig && runtimeConfig.scenePlatforms;
  const serverAllowed = rcfg && Array.isArray(rcfg[ap.scene]) ? rcfg[ap.scene] : null;
  if (serverAllowed) {
    const ok = serverAllowed.some(n => {
      const s = String(n || '');
      if (!s) return false;
      if (s.slice(-1) === '*') return platform.indexOf(s.slice(0, -1)) === 0;
      return platform === s;
    });
    if (!ok) return null;
  } else {
    // 旧版兜底白名单：电商为京东/淘宝/拼多多/抖音/唯品会，外卖仅美团/京东/淘宝闪购，本地生活仅美团/抖音，酒店/门票仅美团，闪购仅美团/淘宝闪购
    if (ap.scene === 'ec' && !/^(京东|淘宝|拼多多|抖音|唯品会)$/.test(platform)) return null;
    if (ap.scene === 'hotel' && platform !== '美团') return null;
    if (ap.scene === 'ticket' && platform !== '美团') return null;
    if (ap.scene === 'waimai' && !/^(美团|京东|淘宝闪购)$/.test(platform)) return null;
    if (ap.scene === 'groupbuy' && !/^(美团|抖音)$/.test(platform)) return null;
    if (ap.scene === 'instant' && !/^(美团|淘宝闪购|京东)$/.test(platform)) return null;
  }
  // 合规：不接收 / 不展示跨平台比价，每个商品只展示自身所选平台
  const compares = [{ platform: String(platform || '平台'), price, pending: false, note: '' }];
  // 过滤内部 / 中转感标签（直连同步、实时数据等），仅保留面向用户的优惠标签
  const INTERNAL_TAGS = { '直连同步': 1, '同步': 1, '实时数据': 1, '本地示例': 1, '演示': 1 };
  const tags = (Array.isArray(ap.tags) ? ap.tags : []).filter(t => t && !INTERNAL_TAGS[String(t).trim()]).slice(0, 4);
  if (!tags.length) tags.push('精选优惠');
  let linkCapability = ap.linkCapability || '';
  if (!linkCapability) {
    if (channelKey === 'meituan' || /^美团/.test(platform)) linkCapability = 'meituan_dynamic';
    else if (isTaobaoPlatform(platform, channelKey)) linkCapability = 'copy_code';
    else linkCapability = 'generic';
  }
  const estBeansForView = hideCommission ? 0 : beansNum(ap.estimateBeans);
  const finalPriceNum = Math.max(0, price - estBeansForView / 100);
  const finalPriceStr = (ap.finalPrice != null && ap.finalPrice !== '') ? String(ap.finalPrice) : finalPriceNum.toFixed(2);
  return {
    id: String(ap.id), scene: String(ap.scene || ''), platform, channelKey,
    brand: ap.brand || ap.title || '', title: ap.title || '未命名商品', spec: ap.spec || '',
    price, origPrice, coupon, commissionCents, commissionRate,
    emoji: ap.emoji || '🛍️', bg: ap.bg || ap.imageBg || 'linear-gradient(140deg,#EEF4FF,#DCE8FF)',
    imageUrl: ap.imageUrl || '', rating: ap.rating || '',
    images: Array.isArray(ap.images) ? ap.images.slice(0, 8) : [],
    categoryPath: Array.isArray(ap.categoryPath) ? ap.categoryPath.slice(0, 4) : [],
    shopName: ap.shopName || ap.storeName || '',
    shop: ap.shop && typeof ap.shop === 'object' ? ap.shop : null,
    comments: Number(ap.comments) || 0,
    goodRate: Number(ap.goodRate) || 0,
    couponList: Array.isArray(ap.couponList) ? ap.couponList.slice(0, 4) : [],
    promotionLabels: Array.isArray(ap.promotionLabels) ? ap.promotionLabels.slice(0, 4) : [],
    // 活动优先信息（服务端统一口径：有券/补贴/平台活动标签/官方活动 → tier 越高越优先）
    promo: ap.promo && typeof ap.promo === 'object'
      ? { tier: Number(ap.promo.tier) || 0, score: Number(ap.promo.score) || 0, label: ap.promo.label || '' }
      : null,
    purchasePriceCents: Number(ap.purchasePriceCents) || 0,
    thresholdPriceCents: Number(ap.thresholdPriceCents) || 0,
    commissionRate: Number(ap.commissionRate) || 0,
    availablePoiNum: Number(ap.availablePoiNum) || 0, availablePoiCityNum: Number(ap.availablePoiCityNum) || 0,
    sold: ap.sold || '', tags, category: ap.category || '', spuKey: ap.spuKey || ('SPU-' + ap.id), storeId: ap.storeId || '',
    merchantCategory: ap.merchantCategory || '',
    // 服务端兜底推荐标记（同场景 / 同类 / 附近城市），用于空态与搜索无结果时展示推荐来源
    recommendation: ap.recommendation && typeof ap.recommendation === 'object' ? ap.recommendation : null,
    storeName: ap.storeName || '', storeAddr: ap.storeAddr || '', city: ap.city || '', pkgSpec: ap.pkgSpec || '',
    district: ap.district || '', street: ap.street || '', community: ap.community || '',
    // 修复：distanceKm=null 时 Number(null)=0，会把全城无距离商品误判成“0 公里附近”，导致推荐不按附近排序
    distanceKm: (() => {
      const raw = ap.distanceKm;
      if (raw === null || raw === undefined || raw === '') return null;
      const d = Number(raw);
      return Number.isFinite(d) && d >= 0 ? d : null;
    })(),
    distanceText: ap.distanceText || '',
    deliveryDuration: Number(ap.deliveryDuration) || 0,
    deliveryFeeCents: Number(ap.deliveryFeeCents) || 0,
    minOrderCents: Number(ap.minOrderCents) || 0,
    hotelName: ap.hotelName || '', roomName: ap.roomName || '', roomSpec: ap.roomSpec || '',
    groupbuy: !!ap.groupbuy, validity: ap.validity || '',
    linkMode: ap.linkMode || (linkCapability === 'copy_code' ? 'copy_code' : (linkCapability === 'generic' ? 'generic' : 'direct')),
    linkCapability,
    actionType: ap.actionType || '', actionLabel: ap.actionLabel || '', capabilityLabel: ap.capabilityLabel || '',
    copyCode: ap.copyCode || '', compares,
    purchaseAvailable: ap.purchaseAvailable === false ? false : true,
    purchaseNotice: ap.purchaseNotice ? String(ap.purchaseNotice) : '',
    source: ap.local ? 'local' : 'server',
    estimate: hideCommission ? null : (ap.estimate || null),
    // 金豆预估（服务端按用户身份计算）：自购返现对所有登录用户生效；分享可赚仅已开通推客可得（未开通给预览值）
    // 员工账号（hideCommission）不展示任何收益/返利/金豆预估
    estimateBeans: estBeansForView,
    estimateAmount: hideCommission ? '' : (ap.estimateAmount || beansYuan(ap.estimateBeans)),
    // 预计到手价与价格说明：到手价=售价-预计返现金豆，实际以商家页面为准
    finalPrice: finalPriceStr,
    priceNote: ap.priceNote || '预计到手价=售价-预计返现金豆，实际价格与优惠以商家页面为准',
    shareEstimateBeans: hideCommission ? 0 : beansNum(ap.shareEstimateBeans),
    shareEstimateAmount: hideCommission ? '' : (ap.shareEstimateAmount || beansYuan(ap.shareEstimateBeans)),
    sharePreviewBeans: hideCommission ? 0 : beansNum(ap.sharePreviewBeans),
    sharePreviewAmount: hideCommission ? '' : (ap.sharePreviewAmount || beansYuan(ap.sharePreviewBeans)),
    shareOpened: hideCommission ? false : (ap.shareOpened === true),
    // 是否已带上当前登录用户的返利/分享预估（静态城市快照与未登录目录不带，登录后需后台回填）
    estEnriched: hideCommission || ap.rebateAvailable === false
      || ap.estimateBeans !== undefined || ap.shareEstimateBeans !== undefined || ap.sharePreviewBeans !== undefined,
    rebateAvailable: hideCommission ? false : (ap.rebateAvailable === true ? true : (ap.rebateAvailable === false ? false : undefined)),
    // 服务端价格治理标记：推荐位只展示 recommendable !== false 的商品（搜索主动命中不受限）
    recommendable: ap.recommendable === false ? false : true,
    priceVerdict: ap.priceVerdict || '',
    hideCommission: hideCommission
  };
}

/** 金豆数值兜底（100 金豆 = ¥1.00） */
function beansNum(v) {
  const n = Math.floor(Number(v) || 0);
  return n > 0 ? n : 0;
}
function beansYuan(v) {
  const n = beansNum(v);
  return n > 0 ? (n / 100).toFixed(2) : '';
}
/** 列表卡片：自购下单可得金豆文案（未登录/无返现时为空） */
function beanBadgeText(p) {
  if (!p || p.hideCommission || API.isEmployee()) return '';
  const n = beansNum(p && p.estimateBeans);
  return n > 0 ? ('下单得 ' + n + ' 金豆') : '';
}
/** 列表卡片：分享他人下单可赚金豆文案（已开通推客按本人预估，未开通显示预览值） */
function shareBadgeText(p) {
  if (!p || p.hideCommission || API.isEmployee()) return '';
  if (p.shareOpened) {
    const n = beansNum(p.shareEstimateBeans);
    return n > 0 ? ('分享他人下单赚 ' + n + ' 金豆') : '';
  }
  const n = beansNum(p.sharePreviewBeans);
  return n > 0 ? ('开通推客分享赚 ' + n + ' 金豆') : '';
}
/** 列表卡片：实际到手价文案（售价 − 预计返现金豆，仅登录且可返利时展示） */
function finalPriceBadge(p) {
  if (!p || p.hideCommission || API.isEmployee()) return '';
  const n = beansNum(p && p.estimateBeans);
  if (!(n > 0)) return '';
  let fp = p.finalPrice;
  if (fp === undefined || fp === null || fp === '') fp = Math.max(0, (Number(p.price) || 0) - n / 100).toFixed(2);
  return '到手约 ¥' + fp;
}

function normalizedLocal() {
  return LOCAL_PRODUCTS.map(p => normalizeProduct(Object.assign({ local: true }, p))).filter(Boolean);
}

/** 本地示例商品统一走后端转链与归因（淘宝示例的淘口令由后端样例目录下发） */
function localUsable(p) {
  return !!p;
}

/** 活动平台名识别：从标题 / 规则中识别真实平台或品牌，不向用户展示聚合渠道统称 */
// 高返 / 新客奖励活动（与后端 domain/highValue.js 保持一致）：前台只展示权益标签，不展示比例
const HIGH_VALUE_ACT_IDS = new Set([
  138, 39, 112, 59, 15, 89, 100, 28, 82, 106, 130,
  18, 24, 35, 44, 49, 53, 63, 67, 87, 95, 155, 156, 11,
  21, 29, 30, 79, 83, 91, 113, 120, 141, 143, 146, 62, 144, 148, 54,
  50, 98, 122, 76, 80, 132, 27
]);
const HIGH_VALUE_PLATFORM_OVERRIDES = { 15: '美团', 28: '美团', 95: '同程', 27: '美团', 54: '美团', 82: '美团', 106: '美团' };
const BENEFIT_GROUPS = {
  bwc: '霸王餐 / 试吃',
  coupon: '免单卡 / 神券包 / 红包',
  cpa: '新客拉新奖励',
  ride: '打车 / 代驾 / 出行',
  hotel: '酒店闪促 / 门票',
  movie: '电影票 / 会员卡券 / 寄件',
  groupbuy: '本地生活 / 连锁餐饮',
  other: '更多高返福利'
};
function hvActIdOf(a) {
  if (!a) return 0;
  const direct = Number(a.actId);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const m = String(a.id || '').match(/^jutuike_(\d+)$/);
  return m ? Number(m[1]) : 0;
}
function isHighValueActivity(a) {
  if (!a) return false;
  if (a.highValue === true) return true;
  const id = hvActIdOf(a);
  if (HIGH_VALUE_ACT_IDS.has(id)) return true;
  const rate = String(a.commissionRate || '');
  const title = String(a.title || '');
  if (/CPA/i.test(rate)) return true;
  if (/元\s*\/?\s*人|最高\s*\d+(\.\d+)?\s*元/.test(rate)) return true;
  if (/霸王餐|试吃|赏金|免单|神券包/.test(title)) return true;
  return false;
}
function rewardLabelOf(a) {
  if (!isHighValueActivity(a)) return '';
  const title = String((a && a.title) || '');
  const rate = String((a && a.commissionRate) || '');
  if (/霸王餐/.test(title)) return '霸王餐';
  if (/试吃/.test(title)) return '试吃官';
  if (/免单/.test(title)) return '免单';
  if (/神券包/.test(title)) return '神券包';
  if (/赏金/.test(title)) return '赏金红包';
  if (/CPA/i.test(rate) || /CPA/i.test(title) || /元\s*\/?\s*人|最高\s*\d+(\.\d+)?\s*元/.test(rate)) return '新客礼';
  return '高返';
}
function benefitGroupOf(a) {
  if (!isHighValueActivity(a)) return null;
  const title = String((a && a.title) || '');
  const rate = String((a && a.commissionRate) || '');
  const scene = String((a && a.scene) || '');
  if (/霸王餐|试吃/.test(title)) return { key: 'bwc', name: BENEFIT_GROUPS.bwc };
  if (/免单|神券包|赏金|红包/.test(title) || [15, 89, 100].includes(hvActIdOf(a))) return { key: 'coupon', name: BENEFIT_GROUPS.coupon };
  if (scene === 'ride') return { key: 'ride', name: BENEFIT_GROUPS.ride };
  if (scene === 'hotel' || scene === 'ticket') return { key: 'hotel', name: BENEFIT_GROUPS.hotel };
  if (scene === 'movie' || scene === 'software' || scene === 'express') return { key: 'movie', name: BENEFIT_GROUPS.movie };
  if (scene === 'groupbuy') return { key: 'groupbuy', name: BENEFIT_GROUPS.groupbuy };
  if (/CPA/i.test(rate) || /CPA/i.test(title) || /元\s*\/?\s*人|最高\s*\d+(\.\d+)?\s*元/.test(rate)) return { key: 'cpa', name: BENEFIT_GROUPS.cpa };
  return { key: 'other', name: BENEFIT_GROUPS.other };
}

function inferActivityPlatform(a) {
  const override = HIGH_VALUE_PLATFORM_OVERRIDES[hvActIdOf(a)];
  if (override) return override;
  const raw = String(a.platform || '').trim();
  const hasValidRaw = raw && !/合作平台|聚推客|上游|原平台/.test(raw);
  const title = String(a.title || '');
  const rules = [
    [/京东/, '京东'], [/淘宝|天猫/, '淘宝'], [/拼多多/, '拼多多'], [/抖音/, '抖音'], [/美团/, '美团'], [/同程/, '同程'], [/飞猪/, '飞猪'], [/去哪儿/, '去哪儿'],
    [/滴滴/, '滴滴出行'], [/花小猪/, '花小猪'], [/高德/, '高德打车'], [/饿了么/, '饿了么'],
    [/汉堡王/, '汉堡王'], [/肯德基/, '肯德基'], [/必胜客/, '必胜客'], [/华莱士/, '华莱士'], [/库迪/, '库迪咖啡'],
    [/奈雪/, '奈雪的茶'], [/瑞幸/, '瑞幸咖啡'], [/星巴克/, '星巴克'], [/喜茶/, '喜茶'], [/百果园/, '百果园'],
    [/电影/, '电影票'], [/会员|卡券/, '会员卡券'], [/快递|寄件/, '快递优惠'], [/闪购/, '闪购']
  ];
  let best = null;
  for (const [re, name] of rules) {
    const idx = title.search(re);
    if (idx >= 0 && (!best || idx < best.idx)) best = { idx, name };
  }
  if (best) return best.name;
  const text = [a.rules, hasValidRaw ? raw : ''].filter(Boolean).join(' ');
  for (const [re, name] of rules) if (re.test(text)) return name;
  if (hasValidRaw) return raw;
  return '精选活动';
}

/** 活动平台白名单：按验收方案的品类平台矩阵过滤，未接入或不在矩阵内的平台活动不展示 */
function activityAllowedForScene(scene, platform, text) {
  const s = String(scene || '');
  const p = String(platform || '');
  const t = String(text || '');
  if (/饿了么/.test(p + t)) return false;
  if (p === '精选活动') return false;
  if (s === 'waimai') return /美团/.test(p) || (/京东|淘宝/.test(p + t) && /外卖/.test(t));
  if (s === 'ec') return /^(京东|淘宝|拼多多|抖音)$/.test(p) && !/外卖|酒店|旅行|租车|签证|旅游/.test(t);
  if (s === 'hotel') return /美团/.test(p) && !/飞猪|同程|滴滴|携程/.test(t);
  if (s === 'ticket') return /美团/.test(p) && !/飞猪|同程|携程/.test(t);
  if (s === 'instant') return /美团|淘宝/.test(p) && !/飞猪|酒店/.test(t);
  if (s === 'movie') return /电影/.test(p + t) && !/拼多多|飞猪|酒店/.test(t);
  if (s === 'travel') return /同程|飞猪|去哪儿|携程/.test(p) && !/拼多多|饿了么/.test(t);
  if (s === 'ride') return /滴滴|花小猪|高德/.test(p) && !/京东|淘宝/.test(t);
  if (s === 'groupbuy') return /美团|抖音|汉堡王|肯德基|必胜客|华莱士|库迪|奈雪|瑞幸|星巴克|喜茶|百果园/.test(p) && !/京东|淘宝|飞猪|同程|拼多多/.test(p + t);
  if (s === 'express') return /快递|寄件/.test(p + t) && !/京东|淘宝|拼多多/.test(t);
  if (s === 'software') return /会员|卡券/.test(p + t) && !/京东|淘宝|拼多多|外卖/.test(t);
  return true;
}

function normalizeActivity(a, isLocal) {
  if (!a || !a.id) return null;
  if (isHiddenPlatformText(a.platform) || isHiddenPlatformText(a.title)) return null;
  // 服务端已做场景/平台过滤与隐藏判定：显式标记可见性后不再用本地旧白名单二次拦截（后续新增平台/换活动无需发版）
  if (a.visible === false) return null;
  const title = humanizeText(String(a.title || '').replace(/聚推客/g, ''))
    .replace(/\s*[（(]?\s*[+＋]?\s*(?:CPA|CPS)(?:\s*[+＋]\s*(?:CPA|CPS))?\s*[）)]?/gi, '')
    .replace(/高佣/g, '高返').replace(/返佣/g, '返利').replace(/内部优惠/g, '专属优惠').trim();
  const rules = String(a.rules || a.faceValue || '');
  // 优先信任服务端计算的高返/平台识别结果（旧缓存或本地兜底数据才走本地规则）
  const hv = typeof a.highValue === 'boolean' ? a.highValue : isHighValueActivity(a);
  // 拼多多 / 抖音等新平台活动是否展示由服务端 visible 与平台配置决定，客户端不再按标题写死屏蔽
  if (/饿了么/.test(title) && !hv) return null;
  const rawPlat = String(a.displayPlatform || a.platform || '').trim();
  const trustedPlat = rawPlat && !/合作平台|聚推客|上游|原平台/.test(rawPlat);
  const platform = trustedPlat ? rawPlat : inferActivityPlatform({ title, rules, platform: a.platform, actId: a.actId });
  const text = [title, rules].join(' ');
  if (!trustedPlat && platform === '精选活动' && !hv) return null;
  if (a.visible !== true && !activityAllowedForScene(a.scene, platform, text) && !hv) return null;
  const group = hv ? benefitGroupOf(a) : null;
  return {
    id: String(a.id), title: title || '优惠活动', scene: a.scene || '',
    faceValue: Number(a.faceValue) || 0, rules: a.rules || '以活动页实际规则为准',
    image: a.image || a.headUrl || a.picUrl || a.cover || '',
    platform, channelKey: a.channelKey || '', actId: a.actId || null,
    highValue: hv,
    rewardLabel: hv ? (a.rewardLabel || rewardLabelOf(a)) : '',
    benefitGroup: hv ? (a.benefitGroup || (group ? group.key : '')) : '',
    benefitGroupName: hv ? (a.benefitGroupName || (group ? group.name : '')) : '',
    jumpUrl: a.jumpUrl || a.h5Url || a.url || a.entryUrl || '',
    copyCode: a.copyCode || '', copyLabel: a.copyLabel || '',
    mirrorAppId: a.mirrorAppId || '', mirrorPath: a.mirrorPath || '',
    linkMode: a.linkMode || '', actionType: a.actionType || '', actionLabel: a.actionLabel || '',
    // 活动可用城市范围（后台可选下发，缺失时按全国可用处理）
    availableCities: a.availableCities || a.cities || a.cityList || a.city || '',
    source: isLocal ? 'local' : (a.source || ''),
    local: !!isLocal
  };
}

/* ===== 大牌点餐 / 品牌特惠：本地生活页与品牌详情优先展示品牌官方点餐活动 ===== */
// 品牌官方 logo（打包在 assets/brands，替代自制符号，本地生活 / 会员卡券大牌卡与品牌窗口统一使用）
const BRAND_LOGOS = {
  '肯德基': '/assets/brands/kfc.png',
  '必胜客': '/assets/brands/pizzahut.png',
  '星巴克': '/assets/brands/starbucks.png',
  '库迪': '/assets/brands/cotti.png',
  '瑞幸': '/assets/brands/luckin.png',
  '汉堡王': '/assets/brands/burgerking.png',
  '华莱士': '/assets/brands/wallace.png',
  '奈雪的茶': '/assets/brands/naixue.png',
  '喜茶': '/assets/brands/heytea.png',
  '百果园': '/assets/brands/pagoda.png',
  '麦当劳': '/assets/brands/mcdonalds.png',
  '海底捞': '/assets/brands/haidilao.png',
  '蜜雪冰城': '/assets/brands/mixue.png',
  '霸王茶姬': '/assets/brands/chagee.png',
  '茶百道': '/assets/brands/chabaidao.png',
  '德克士': '/assets/brands/dicos.png',
  '呷哺': '/assets/brands/xiabu.png',
  '绝味鸭脖': '/assets/brands/juewei.png',
  '周黑鸭': '/assets/brands/zhouheiya.png',
  '正新鸡排': '/assets/brands/zhengxin.png',
  '牛约堡': '/assets/brands/niuyuebao.png',
  '太二': '/assets/brands/taier.png',
  'CoCo都可': '/assets/brands/coco.png',
  '沪上阿姨': '/assets/brands/hushangayi.png',
  '塔斯汀': '/assets/brands/tastien.png',
  '阿水大杯茶': '/assets/brands/ashui.png',
  '夸父炸串': '/assets/brands/kuafu.png',
  '乐乐茶': '/assets/brands/lelecha.png',
  '茉莉奶白': '/assets/brands/moli.png',
  '书亦烧仙草': '/assets/brands/shuyi.png',
  'Tims天好咖啡': '/assets/brands/tims.png',
  '喜姐炸串': '/assets/brands/xijie.png',
  '杨国福': '/assets/brands/yangguofu.png',
  '益禾堂': '/assets/brands/yihetang.png',
  '张亮麻辣烫': '/assets/brands/zhangliang.png',
  '达美乐比萨': '/assets/brands/dominos.png',
  '古茗': '/assets/brands/guming.png',
  '锅圈食汇': '/assets/brands/guoquan.png',
  '老乡鸡': '/assets/brands/laoxiangji.png',
  '西贝': '/assets/brands/xibei.png',
  '紫燕百味鸡': '/assets/brands/ziyan.png',
  '1点点': '/assets/brands/yidiandian.png'
};
function brandLogoOf(name) {
  const n = String(name || '').trim();
  if (!n) return '';
  if (BRAND_LOGOS[n]) return BRAND_LOGOS[n];
  if (/瑞幸|luckin/i.test(n)) return BRAND_LOGOS['瑞幸'];
  if (/库迪|cotti/i.test(n)) return BRAND_LOGOS['库迪'];
  if (/肯德基|KFC/i.test(n)) return BRAND_LOGOS['肯德基'];
  if (/必胜客/.test(n)) return BRAND_LOGOS['必胜客'];
  if (/星巴克|Starbucks/i.test(n)) return BRAND_LOGOS['星巴克'];
  if (/汉堡王/.test(n)) return BRAND_LOGOS['汉堡王'];
  if (/华莱士/.test(n)) return BRAND_LOGOS['华莱士'];
  if (/奈雪/.test(n)) return BRAND_LOGOS['奈雪的茶'];
  if (/喜茶/.test(n)) return BRAND_LOGOS['喜茶'];
  if (/百果园/.test(n)) return BRAND_LOGOS['百果园'];
  if (/麦当劳|McDonald/i.test(n)) return BRAND_LOGOS['麦当劳'];
  if (/海底捞/.test(n)) return BRAND_LOGOS['海底捞'];
  if (/蜜雪冰城|蜜雪/.test(n)) return BRAND_LOGOS['蜜雪冰城'];
  if (/霸王茶姬/.test(n)) return BRAND_LOGOS['霸王茶姬'];
  if (/茶百道/.test(n)) return BRAND_LOGOS['茶百道'];
  if (/德克士/.test(n)) return BRAND_LOGOS['德克士'];
  if (/呷哺/.test(n)) return BRAND_LOGOS['呷哺'];
  if (/绝味/.test(n)) return BRAND_LOGOS['绝味鸭脖'];
  if (/周黑鸭/.test(n)) return BRAND_LOGOS['周黑鸭'];
  if (/正新/.test(n)) return BRAND_LOGOS['正新鸡排'];
  if (/牛约堡/.test(n)) return BRAND_LOGOS['牛约堡'];
  if (/太二/.test(n)) return BRAND_LOGOS['太二'];
  if (/CoCo都可|CoCo|都可/i.test(n)) return BRAND_LOGOS['CoCo都可'];
  if (/沪上阿姨/.test(n)) return BRAND_LOGOS['沪上阿姨'];
  if (/塔斯汀/.test(n)) return BRAND_LOGOS['塔斯汀'];
  if (/阿水/.test(n)) return BRAND_LOGOS['阿水大杯茶'];
  if (/夸父/.test(n)) return BRAND_LOGOS['夸父炸串'];
  if (/乐乐茶|LELECHA/i.test(n)) return BRAND_LOGOS['乐乐茶'];
  if (/茉莉奶白/.test(n)) return BRAND_LOGOS['茉莉奶白'];
  if (/书亦/.test(n)) return BRAND_LOGOS['书亦烧仙草'];
  if (/Tims|天好咖啡/i.test(n)) return BRAND_LOGOS['Tims天好咖啡'];
  if (/喜姐/.test(n)) return BRAND_LOGOS['喜姐炸串'];
  if (/杨国福/.test(n)) return BRAND_LOGOS['杨国福'];
  if (/益禾堂/.test(n)) return BRAND_LOGOS['益禾堂'];
  if (/张亮/.test(n)) return BRAND_LOGOS['张亮麻辣烫'];
  if (/达美乐|Domino/i.test(n)) return BRAND_LOGOS['达美乐比萨'];
  if (/古茗/.test(n)) return BRAND_LOGOS['古茗'];
  if (/锅圈/.test(n)) return BRAND_LOGOS['锅圈食汇'];
  if (/老乡鸡/.test(n)) return BRAND_LOGOS['老乡鸡'];
  if (/西贝/.test(n)) return BRAND_LOGOS['西贝'];
  if (/紫燕/.test(n)) return BRAND_LOGOS['紫燕百味鸡'];
  if (/1点点|一点点/.test(n)) return BRAND_LOGOS['1点点'];
  return '';
}

const BRAND_DEALS = [
  { name: '肯德基', re: /肯德基|KFC/i, emoji: '🍗', desc: '在线点餐 · 到店外带' },
  { name: '必胜客', re: /必胜客/, emoji: '🍕', desc: '在线点餐 · 披萨套餐' },
  { name: '星巴克', re: /星巴克|Starbucks/i, emoji: '☕', desc: '在线点餐 · 咖啡饮品' },
  { name: '库迪', re: /库迪/, emoji: '☕', desc: '在线点餐 · 咖啡饮品' },
  { name: '瑞幸', re: /瑞幸|luckin/i, emoji: '☕', desc: '在线点餐 · 咖啡饮品' },
  { name: '汉堡王', re: /汉堡王/, emoji: '🍔', desc: '在线点餐 · 汉堡套餐' },
  { name: '华莱士', re: /华莱士/, emoji: '🍔', desc: '在线点餐 · 炸鸡汉堡' },
  { name: '奈雪的茶', re: /奈雪/, emoji: '🧋', desc: '在线点餐 · 茶饮烘焙' },
  { name: '喜茶', re: /喜茶/, emoji: '🧋', desc: '在线点餐 · 茶饮' },
  { name: '百果园', re: /百果园/, emoji: '🍎', desc: '水果外送 · 到店自提' }
];
function brandDealMatched(a) {
  if (!a || a.scene !== 'groupbuy' || !activityHasLink(a)) return null;
  const title = String(a.title || '');
  // 月卡 / 会员类活动不是点餐主入口，避免顶掉常规在线点餐
  if (/月卡|会员/.test(title)) return null;
  const text = [a.platform, title].filter(Boolean).join(' ');
  for (let i = 0; i < BRAND_DEALS.length; i++) if (BRAND_DEALS[i].re.test(text)) return BRAND_DEALS[i];
  return null;
}
function brandDealScore(a) {
  const t = String((a && a.title) || '');
  let s = 0;
  if (/在线点餐|点餐/.test(t)) s += 10;
  if (/活动1/.test(t)) s += 3;
  if (/CPS/i.test(t)) s += 2;
  if (a && a.highValue) s -= 5;
  return s;
}
/** 每个品牌只取一个最合适的官方点餐活动，按固定品牌顺序返回（先大牌后小牌） */
function brandDeals() {
  const picked = {};
  (state.activities || []).forEach(a => {
    const b = brandDealMatched(a);
    if (!b) return;
    const cur = picked[b.name];
    const sa = brandDealScore(a);
    const sc = cur ? brandDealScore(cur) : -999;
    if (!cur || sa > sc || (sa === sc && (Number(a.actId) || 9999) < (Number(cur.actId) || 9999))) picked[b.name] = a;
  });
  return BRAND_DEALS.filter(b => picked[b.name]).map(b => {
    const a = picked[b.name];
    return {
      id: a.id, brand: b.name, emoji: b.emoji, desc: b.desc,
      logo: brandLogoOf(b.name),
      title: a.title, platform: a.platform || b.name,
      image: a.image || '', rules: a.rules || '以活动页规则为准',
      go: false
    };
  });
}
function brandDealOf(brand) {
  const name = String(brand || '');
  if (!name) return null;
  return brandDeals().find(d => d.brand === name || (d.brand === '奈雪的茶' && name === '奈雪')) || null;
}
function normalizeCityName(c) { return String(c || '').replace(/市$/, '').trim(); }
/** 活动是否在当前城市可用：活动未配置城市范围时视为全国可用 */
function activityAvailableInCity(a, city) {
  if (!a) return false;
  const raw = a.availableCities || a.cities || a.cityList || a.city || '';
  if (!raw) return true;
  const cityName = normalizeCityName(city);
  if (!cityName) return true;
  const arr = Array.isArray(raw) ? raw : String(raw).split(/[,，、;；\s]+/).filter(Boolean);
  if (!arr.length) return true;
  return arr.some(x => {
    const s = String(x || '');
    if (/全国|不限|全部|通用/.test(s)) return true;
    const n = normalizeCityName(s);
    return !!n && (n === cityName || n.indexOf(cityName) >= 0 || cityName.indexOf(n) >= 0);
  });
}
/**
 * 品牌官方点餐入口在当前城市是否可用：
 * 1) 活动必须支持生成链接；2) 活动配置了城市范围时须包含当前城市；
 * 3) 品牌商品有城市信息且都不在当前城市、也不属于全国通用券时，不在该城市展示点餐入口。
 */
function brandDealForCity(brand, city) {
  const deal = brandDealOf(brand);
  if (!deal) return null;
  const act = getActivity(deal.id);
  if (!act || !activityHasLink(act) || !activityAvailableInCity(act, city)) return null;
  const items = (state.products || []).filter(p => p && p.scene === 'groupbuy' && isFairPrice(p) && bigBrandOf(p) === deal.brand);
  // 本地目录尚未加载出该品牌商品时不误隐藏，以活动可用性为准
  if (!items.length) return deal;
  const cityName = normalizeCityName(city);
  if (!cityName) return deal;
  const available = items.some(p => isNationwideOffer(p) || !p.city || normalizeCityName(p.city) === cityName
    || normalizeCityName(p.city).indexOf(cityName) >= 0);
  return available ? deal : null;
}

// 并发加载去重：首屏 refresh 与定位完成后的强制刷新同时触发时，后者等待前者结束后再执行，
// 避免返回“加载中”的空状态导致页面误显示暂无商品。
let loadTask = null;
let loadGeneration = 0;
// 首次定位到新网格时，服务端附近商品可能仍在同步：短暂自动重试增量刷新，让附近商品同步完成后自动排到前面
let nearbyRetryTimer = null;
let nearbyRetryCount = 0;
let nearbyRetryScope = '';
function scheduleNearbyRetry(scopeKey) {
  if (nearbyRetryScope !== scopeKey) { nearbyRetryScope = scopeKey; nearbyRetryCount = 0; }
  if (nearbyRetryTimer || nearbyRetryCount >= 5) return;
  nearbyRetryCount += 1;
  nearbyRetryTimer = setTimeout(() => {
    nearbyRetryTimer = null;
    const curLoc = location.cached() || location.current();
    if (scopeKeyOf(curLoc) !== scopeKey) return;
    // 绕过本地缓存新鲜期，静默走一次增量同步；完成后 notifyUpdate 让页面自动重排
    state.updatedAt = 0;
    load(false).catch(() => {});
  }, 7000);
}

// 换城市 / 首次定位时，当地目录快同步正在边落库边返回：客户端自动做后台增量刷新，
// 把新落库的当地商品一批批合并进内存，用户先看着已有的慢慢挑，系统继续把更多当地商品补齐
let cityRetryTimer = null;
let cityRetryCount = 0;
let cityRetryScope = '';
function resetCityRetry(scopeKey) {
  if (!scopeKey || cityRetryScope === scopeKey) {
    cityRetryCount = 0;
    if (cityRetryTimer) { clearTimeout(cityRetryTimer); cityRetryTimer = null; }
  }
}
function scheduleCityRetry(scopeKey) {
  if (cityRetryScope !== scopeKey) { cityRetryScope = scopeKey; cityRetryCount = 0; }
  if (cityRetryTimer || cityRetryCount >= 8) return;
  cityRetryCount += 1;
  const delays = [2500, 3500, 5000, 7000, 9000, 12000, 15000, 15000];
  const delay = delays[Math.min(cityRetryCount - 1, delays.length - 1)];
  cityRetryTimer = setTimeout(() => {
    cityRetryTimer = null;
    const curLoc = location.cached() || location.current();
    if (scopeKeyOf(curLoc) !== scopeKey) return;
    state.updatedAt = 0;
    load(false).catch(() => {});
  }, delay);
}

function isCurrentLoad(scopeKey, generation) {
  if (generation !== loadGeneration) return false;
  const currentLoc = location.cached() || location.current();
  return scopeKeyOf(currentLoc) === scopeKey;
}

// 目录更新通知：本地缓存 / 首页兜底 / 后台增量同步完成时通知页面重绘（首屏先渲染，数据补齐后再刷新）
const updateListeners = new Set();
function onUpdate(fn) {
  if (typeof fn !== 'function') return () => {};
  updateListeners.add(fn);
  return () => { updateListeners.delete(fn); };
}
let notifyTimer = null;
function notifyUpdate() {
  if (notifyTimer) return;
  notifyTimer = setTimeout(() => {
    notifyTimer = null;
    updateListeners.forEach(fn => { try { fn(state); } catch (e) { /* 单个页面回调异常不影响其它页面 */ } });
  }, 0);
}

/** 资料更新后同步内存中的当前用户（头像 / 昵称 / 推客状态） */
function setUser(u) {
  if (!u) return;
  state.user = u;
  state.opened = !!u.opened;
}

// 本地目录缓存新鲜期：期间直接复用内存/本地缓存，不再每次切页都请求服务端；用户下拉刷新可强制更新
const CATALOG_FRESH_MS = 3 * 60 * 1000;
function load(force) {
  const quickLoc = location.cached() || location.current();
  const quickScope = scopeKeyOf(quickLoc);
  if (state.loaded && !force && Date.now() - state.updatedAt < CATALOG_FRESH_MS && state.cacheScope === quickScope && !state.needsFull) {
    // 仅区县 / 街道维度变化时无需重新同步目录，本地重算区域优先范围即可
    if (state.regionTag !== regionTagOf(quickLoc)) {
      applyLocationScope(quickLoc);
      notifyUpdate();
    }
    // 缓存里若还没有当前用户的返利预估（例如上次是静态快照/未登录写入的），后台静默回填
    if (productsNeedEstimateEnrich()) {
      try { maybeEnrichEstimates(quickLoc, quickScope, loadGeneration, Number(state.catalogVersion) || 8); } catch (e) { /* 忽略 */ }
    }
    return Promise.resolve(state);
  }
  if (loadTask) {
    if (!force) return loadTask;
    return loadTask.catch(() => {}).then(() => load(true));
  }
  loadTask = doLoad(force).finally(() => { loadTask = null; });
  return loadTask;
}

// 静态城市快照与未登录目录不含当前用户维度的返利/分享预估（0 金豆），
// 之前把静态快照直接当成完整目录写缓存，导致商品卡上的下单金豆/到手价/分享金豆全部消失。
// 这里在静态快照或未回填缓存展示后，后台用登录身份拉一次同城目录并只回填用户维度字段，同时更新本地缓存。
const enrichInflight = {};
function productsNeedEstimateEnrich() {
  const list = state.products || [];
  const n = Math.min(list.length, 120);
  if (!n) return false;
  let unenriched = 0;
  for (let i = 0; i < n; i++) {
    const p = list[i];
    if (!p) continue;
    // 不返利/员工隐藏商品本来就不展示金豆，跳过，不能因为样本里有一个隐藏商品就认为全部已回填
    if (p.hideCommission === true) continue;
    if (p.estEnriched === false) { unenriched += 1; continue; }
    if (p.estEnriched === true) continue;
    // 兼容旧缓存（无 estEnriched 标记）：没有任何金豆/分享预估说明还是匿名目录数据
    const hasAnyEstimate = (Number(p.estimateBeans) || 0) > 0
      || (Number(p.shareEstimateBeans) || 0) > 0 || (Number(p.sharePreviewBeans) || 0) > 0;
    if (!hasAnyEstimate) unenriched += 1;
  }
  return unenriched > 0;
}
function maybeEnrichEstimates(loc, scopeKey, generation, syncVersion) {
  const key = String(scopeKey || '');
  if (enrichInflight[key]) return enrichInflight[key];
  if (!productsNeedEstimateEnrich()) return Promise.resolve();
  const task = (async () => {
    const u = await API.ensureLogin().catch(() => null);
    if (!u) return;
    if (!productsNeedEstimateEnrich()) return;
    // noPriceGuard=1：目录口径需要全量商品（否则登录态会被推荐位价格门槛裁掉大部分本地商品），只回填用户返利预估
    const res = await API.syncCatalog(loc, { since: 0, v: Number(syncVersion) || 8, light: 1, noPriceGuard: 1, timeoutMs: 15000 }).catch(() => null);
    if (!res || !Array.isArray(res.items) || !res.items.length) return;
    if (!isCurrentLoad(scopeKey, generation)) return;
    const resNorm = new Map();
    res.items.forEach(r => {
      const np = normalizeProduct(r);
      if (np && np.id) resNorm.set(String(np.id), np);
    });
    if (!resNorm.size) return;
    let changed = false;
    const merged = [];
    const seenIds = new Set();
    (state.products || []).forEach(p => {
      if (!p || !p.id || seenIds.has(String(p.id))) return;
      seenIds.add(String(p.id));
      const np = resNorm.get(String(p.id));
      if (np) { merged.push(np); changed = true; return; }
      // 已用登录身份完成一次全量回填：未命中的历史/非活跃商品不再反复触发回填
      if (p.estEnriched !== true && p.hideCommission !== true) { p.estEnriched = true; changed = true; }
      merged.push(p);
    });
    resNorm.forEach(np => {
      const id = String(np.id);
      if (seenIds.has(id)) return;
      seenIds.add(id);
      merged.push(np);
      changed = true;
    });
    const patched = merged;
    if (!changed) return;
    state.products = patched;
    if (API.user) { state.user = API.user; state.opened = !!API.user.opened; }
    notifyUpdate();
    try {
      const oldMeta = readCacheMeta() || {};
      const baseMeta = Object.assign({}, oldMeta);
      delete baseMeta.overlay;
      writeCache(scopeKey, Object.assign({}, baseMeta, {
        catalogVersion: Number(res.catalogVersion) || Number(oldMeta.catalogVersion) || 8,
        syncedAt: state.syncedAt || Date.now(),
        userTag: userCacheTag(),
        city: (loc && loc.city) || oldMeta.city || '',
        nearby: oldMeta.nearby || res.nearby || null
      }), state.products);
      const bootCity = loc && loc.city;
      const boot = readCityBootCache(bootCity);
      if (Array.isArray(boot) && boot.length) {
        const byId = new Map(state.products.map(p => [String(p.id), p]));
        writeCityBootCache(bootCity, boot.map(p => byId.get(String(p && p.id)) || p));
      }
    } catch (e) { /* 回填缓存失败不影响展示 */ }
  })().catch(() => {}).finally(() => { delete enrichInflight[key]; });
  enrichInflight[key] = task;
  return task;
}

async function doLoad(force) {
  const generation = ++loadGeneration;
  state.loading = true;
  state.syncFailed = false;
  state.syncError = '';
  try {
    // 不强制请求定位权限：等待启动时的 IP 城市识别完成，避免先用默认/旧城市加载错商品
    let loc = location.cached() || location.current();
    if ((location.isIpRefreshing && location.isIpRefreshing()) || !(loc && loc.city)) {
      try {
        const got = await location.ensureCity();
        if (got && got.city) loc = got;
      } catch (e) { /* 忽略 */ }
      loc = (loc && loc.city) ? loc : (location.cached() || location.current());
    }
    state.regionTag = regionTagOf(loc);
    state.loadingText = `正在加载${(loc && loc.city) || '当前城市'}优惠…`;
    const scopeKey = scopeKeyOf(loc);
    const meta = readCacheMeta();
    const sameScope = !!(meta && meta.scopeKey === scopeKey && Number(meta.cacheVersion) === CACHE_VERSION);
    // 缓存元信息是否属于当前城市（同城换小区/街道时坐标变化但城市没变，可继续复用同城目录走增量）
    const metaCitySame = !!(meta && Number(meta.cacheVersion) === CACHE_VERSION && Number(meta.syncedAt) > 0
      && meta.city && normalizeCityName(meta.city) === normalizeCityName(loc.city));
    let bootFresh = false;
    let citySameRefresh = false;
    const fromBootCache = state.cacheMode === 'city-boot-cache';
    if (state.cacheScope && state.cacheScope !== scopeKey) {
      const prevCity = normalizeCityName(String(state.cacheScope).split('|')[0]);
      const nextCity = normalizeCityName(String(scopeKey).split('|')[0]);
      if (prevCity !== nextCity) {
        // 切换城市：若该城市之前访问过，直接用当地首屏快照秒开，不再先清空整页等网络
        const bootArr = readCityBootCache(loc.city);
        const bootCached = bootArr ? filterCityProducts(bootArr.map(p => normalizeProduct(p)).filter(Boolean), loc) : [];
        state.activities = [];
        if (bootCached.length) {
          state.products = bootCached;
          applyLocationScope(loc);
          state.loaded = true;
          state.fromCache = true;
          state.cacheMode = 'city-boot-cache';
          state.updatedAt = Date.now();
          state.bootSavedAt = Number(bootArr.savedAt) || 0;
          bootFresh = !!(bootArr.savedAt && Date.now() - Number(bootArr.savedAt) < CITY_BOOT_FRESH_MS);
          notifyUpdate();
        } else {
          state.products = [];
          state.bootSavedAt = 0;
          notifyUpdate();
        }
      } else {
        // 同城细化/切换位置：保留当前同城商品先展示；旧网格带距离的附近商品去掉距离（不伪造距离），
        // 随后由 nearbyOnly 轻量请求把新网格附近商品叠加进来，不再整城重新加载
        state.products = (state.products || []).map(p => (p && p.distanceKm !== null && p.distanceKm !== undefined)
          ? Object.assign({}, p, { distanceKm: null, distanceText: '' }) : p);
        citySameRefresh = true;
        bootFresh = !!(fromBootCache && state.bootSavedAt && Date.now() - Number(state.bootSavedAt) < CITY_BOOT_FRESH_MS);
      }
      state.needsFull = false;
    }
    state.cacheScope = scopeKey;

    // 1) 先读取本地全量缓存秒开（登录与网络请求都在后台进行）
    if (sameScope) {
      const cachedProducts = readCacheProducts(meta);
      if (cachedProducts && cachedProducts.length) {
        state.products = filterCityProducts(cachedProducts, loc);
        applyLocationScope(loc);
        state.syncedAt = Number(meta.syncedAt) || 0;
        state.userTag = (meta && meta.userTag) || '';
        state.fromCache = true;
        state.loaded = true;
        state.updatedAt = Date.now();
        const homeCached = readHomeCache(scopeKey);
        if (homeCached) applyHomeData(homeCached, true);
        // 有缓存先通知页面秒开，网络增量在后台继续
        notifyUpdate();
      }
    } else if (!state.products.length) {
      // 没有该城市完整缓存时，尝试用上次访问该城市保存的首屏快照秒开当地商品（不同城市互不复用）
      const cityBootItems = readCityBootCache(loc.city);
      if (cityBootItems && cityBootItems.length) {
        const bootCached = filterCityProducts(cityBootItems.map(p => normalizeProduct(p)).filter(Boolean), loc);
        if (bootCached.length) {
          state.products = bootCached;
          applyLocationScope(loc);
          state.cacheScope = scopeKey;
          state.loaded = true;
          state.updatedAt = Date.now();
          state.cacheMode = 'city-boot-cache';
          state.fromCache = true;
          state.bootSavedAt = Number(cityBootItems.savedAt) || 0;
          bootFresh = !!(cityBootItems.savedAt && Date.now() - Number(cityBootItems.savedAt) < CITY_BOOT_FRESH_MS);
          notifyUpdate();
        }
      }
    }

    // 2) 登录不阻塞首屏：先启动登录；首页请求立即发出（无缓存时用首页商品兜底）
    const loginP = API.ensureLogin().catch(() => null);
    let loginSettled = false;
    loginP.then((u) => {
      loginSettled = true;
      if (u && API.user) {
        state.user = API.user;
        state.opened = !!API.user.opened;
        notifyUpdate();
      }
    });
    let homeErr = null;
    let syncErr = null;
    const homeReq = API.home(loc).catch((e) => { homeErr = e; return null; });
    // 无本地缓存（首次打开 / 切换新城市）时，先请求极轻量的 bootstrap 首屏目录：
    // 快速返回少量商品先展示，随后再静默拉取完整城市目录；有缓存时直接秒开+后台增量
    const needBootstrap = state.products.length === 0;
    const bootReq = needBootstrap
      // bootstrap 单独给 8 秒超时：即使服务端繁忙也不让首页一直等 30 秒，超时后交给首页接口兜底
      ? API.syncCatalog(loc, { since: 0, v: Number(meta && meta.catalogVersion) || 8, light: 1, bootstrap: 1, timeoutMs: 8000 }).catch(() => null)
      : null;
    // 目录同步最多等待登录 220ms（拿到登录身份金豆预估），首屏展示不等登录、也不等完整目录
    const loginGate = loginSettled ? Promise.resolve() : Promise.race([
      loginP, new Promise((resolve) => setTimeout(resolve, 220))
    ]);
    let uTag = userCacheTag();
    // 3) 网络：目录同步（light=1 只拉列表所需字段并限额采样，首屏下载量从十几 MB 降到几百 KB）
    // 本地已有同城缓存（同坐标或同城换小区/街道）时走增量同步，不再重新全量下载整城商品
    const canDelta = (sameScope || metaCitySame) && meta && Number(meta.syncedAt) > 0 && !state.needsFull && state.products.length > 0;
    const since = canDelta ? Number(meta.syncedAt) : 0;
    // v 传服务端目录协议版本（首次无缓存用 8，之后沿用服务端返回的 catalogVersion），
    // 不能用本地缓存 CACHE_VERSION，否则服务端永远判定版本不一致而每次全量下发 2.7MB
    const syncVersion = Number(meta && meta.catalogVersion) || 8;
    // 同城切换小区/街道：主目录走增量（或首屏快照），附近商品单独走轻量 nearbyOnly 叠加当前网格，不再整城重新加载
    const hasCoords = !!(loc && loc.precise !== false && loc.lat !== null && loc.lat !== undefined && loc.lng !== null && loc.lng !== undefined);
    // 静态快照整包体积曾达数 MB，弱网/审核环境会与首屏、登录请求争抢带宽并导致超时；
    // 首屏统一走 bootstrap（约 100 条）+ 限额后的轻量目录同步（约 500 条），不再请求静态大文件
    const staticReq = null;
    const needNearOnly = !!(
      (citySameRefresh && hasCoords && (metaCitySame ? canDelta : true)) ||
      (hasCoords && staticReq)
    );
    const nearOnlyReq = needNearOnly
      ? API.syncCatalog(loc, { since: 0, v: syncVersion, light: 1, nearbyOnly: 1, timeoutMs: 8000 }).catch(() => null)
      : null;
    // 首屏快照只负责秒开：即使快照还很新也必须后台继续同步，否则快照里没抽到的场景（电商/隐藏券等）会一直为空
    const syncReq = loginGate
        .then(async () => {
          if (staticReq) {
            const snap = await Promise.race([
              staticReq,
              new Promise((resolve) => setTimeout(() => resolve(null), 1800))
            ]);
            if (snap && Array.isArray(snap.items) && snap.items.length) return snap;
          }
          uTag = userCacheTag();
          return API.syncCatalog(loc, { since, v: syncVersion, light: 1 });
        })
        .catch((e) => { syncErr = e; return null; });
    let homeApplied = false;
    let bootApplied = false;
    const applyHomeOnce = (home) => {
      if (homeApplied || !isCurrentLoad(scopeKey, generation)) return;
      homeApplied = true;
      if (!home) return;
      applyHomeData(home, false);
      writeHomeCache(scopeKey, home);
      state.user = API.user || state.user || home.user || null;
      state.opened = !!(state.user && state.user.opened);
      if (state.products.length === 0 && Array.isArray(home.products) && home.products.length) {
        state.products = filterCityProducts(home.products.map(p => normalizeProduct(p)).filter(Boolean), loc);
        state.cacheScope = scopeKey;
        state.needsFull = true;
        state.cacheMode = 'home-fallback';
        state.fromCache = false;
        state.loaded = true;
        state.updatedAt = Date.now();
      }
      notifyUpdate();
    };
    const applyBootOnce = (boot) => {
      if (bootApplied || !isCurrentLoad(scopeKey, generation)) return;
      bootApplied = true;
      if (!boot || !Array.isArray(boot.items) || !boot.items.length) return;
      // 保存该城市首屏快照，下次切换/重新进入该城市时先秒开当地商品再后台更新
      writeCityBootCache(loc.city, boot.items);
      const bootItems = filterCityProducts(boot.items.map(p => normalizeProduct(p)).filter(Boolean), loc);
      if (!bootItems.length) return;
      const seen = new Set();
      const merged = [];
      for (const p of [...bootItems, ...state.products]) {
        if (!p || seen.has(p.id)) continue;
        seen.add(p.id);
        merged.push(p);
      }
      state.products = merged;
      state.cacheScope = scopeKey;
      state.loaded = true;
      state.updatedAt = state.updatedAt || Date.now();
      state.cacheMode = state.cacheMode || 'bootstrap';
      state.fromCache = true;
      notifyUpdate();
    };
    // 首屏谁先返回就先渲染：首页接口或 bootstrap 小目录任一到达即刻展示，不再互相等待
    const firstRes = await Promise.race([
      homeReq.then((v) => ({ type: 'home', v })),
      bootReq ? bootReq.then((v) => ({ type: 'boot', v })) : new Promise(() => {})
    ]);
    if (!isCurrentLoad(scopeKey, generation)) return state;
    let home = null;
    const pendingHome = homeReq.then((v) => {
      home = v;
      if (isCurrentLoad(scopeKey, generation)) applyHomeOnce(v);
      return v;
    });
    if (firstRes.type === 'home') {
      home = firstRes.v;
      applyHomeOnce(home);
      // bootstrap 后台应用，不阻塞首页首屏
      if (bootReq) bootReq.then((b) => { if (isCurrentLoad(scopeKey, generation)) applyBootOnce(b); }).catch(() => {});
    } else {
      applyBootOnce(firstRes.v);
      pendingHome.catch(() => {});
    }
    const applySync = async (syncRes, nearOnlyRes) => {
    if (!isCurrentLoad(scopeKey, generation)) return;
    const skippedSync = !syncRes && bootFresh;
    if (!home && !syncRes && !skippedSync) throw new Error((syncErr && syncErr.message) || (homeErr && homeErr.message) || '网络异常');
    if (!syncRes && home && !skippedSync) {
      state.syncFailed = true;
      state.syncError = (syncErr && syncErr.message) || '目录同步失败';
    }
    const nearItems = filterCityProducts(((nearOnlyRes && nearOnlyRes.items) || []).map(p => normalizeProduct(p)).filter(Boolean), loc);

    if (syncRes) {
      state.syncFailed = false;
      state.syncError = '';
      if (syncRes.clientConfig) setRuntimeConfig(syncRes.clientConfig);
      const incoming = filterCityProducts((syncRes.items || []).map(p => normalizeProduct(p)).filter(Boolean), loc);
      state.regionTag = regionTagOf(loc);
      const cityStillSyncing = !!syncRes.citySyncing;
      const isDelta = syncRes.mode === 'delta' && state.products.length > 0;
      let products;
      if (isDelta) {
        const byId = new Map();
        state.products.forEach(p => { if (p && p.id) byId.set(p.id, p); });
        incoming.forEach(p => byId.set(p.id, p));
        nearItems.forEach(p => byId.set(p.id, p));
        (syncRes.removedIds || []).forEach(id => byId.delete(String(id)));
        products = Array.from(byId.values());
        // 增量包已带 removedIds 处理下架；delta 的 total 不含全国直连精选等取样差异，不能拿它和本地合并数量比较，
        // 否则每次增量都会被误判为“数量不一致”而触发全量下载，失去增量缓存意义。
        state.needsFull = false;
        state.deltaCount = incoming.length + nearItems.length;
      } else {
        // 附近网格商品与同城目录同 id 时用附近记录覆盖（补齐距离/地址字段），其余同城商品保留
        const nearById = new Map();
        nearItems.forEach(n => { if (n && n.id) nearById.set(n.id, n); });
        products = incoming.map(p => nearById.get(p.id) || p).concat(nearItems.filter(n => !incoming.some(x => x.id === n.id)));
        // 无缓存首次打开/切换城市时 bootstrap 已先展示了首批商品：若全量同步刚好在分批落库空窗期返回空，保留已有商品不闪空
        if (!products.length && state.products.length && cityStillSyncing) {
          products = state.products;
          state.needsFull = true;
        } else {
          state.needsFull = false;
        }
        state.deltaCount = products.length;
      }
      state.products = products;
      applyLocationScope(loc);
      state.cacheScope = scopeKey;
      state.userTag = uTag;
      // 留 1.5s 重叠窗口：避免服务端查询与 serverTime 之间的毫秒差导致变更商品被下一次增量漏掉
      const serverTime = Number(syncRes.serverTime) || Date.now();
      state.syncedAt = Math.max(0, serverTime - 1500);
      state.cacheMode = syncRes.mode || (isDelta ? 'delta' : 'full');
      state.fromCache = false;
      state.bootSavedAt = 0;
      state.loaded = true;
      const cacheMetaObj = {
        catalogVersion: Number(syncRes.catalogVersion) || CACHE_VERSION,
        syncedAt: state.syncedAt,
        userTag: uTag,
        city: (syncRes.city || loc.city || ''),
        nearby: syncRes.nearby || null
      };
      // 增量更新只落“有变化的商品 + 下架 id”，基础缓存分片不整包重写；累计过多时退回全量重写
      if (isDelta) {
        const deltaOk = writeCacheDelta(scopeKey, cacheMetaObj, incoming.concat(nearItems), syncRes.removedIds || []);
        if (!deltaOk) writeCache(scopeKey, cacheMetaObj, products);
      } else {
        writeCache(scopeKey, cacheMetaObj, products);
        // 首屏快照不能直接取全量前 280 条（容易混入大量电商、缺少酒店/景点/外卖/大牌）：
        // 按“大牌代表券 + 各本地场景均衡取样 + 其余补齐”生成，保证下次切回该城市或断网时各分组都能快速填满
        if (products.length) {
          const snap = [];
          const seenSnap = new Set();
          const addSnap = (p) => {
            if (!p || !p.id || seenSnap.has(p.id) || snap.length >= CITY_BOOT_ITEMS) return false;
            seenSnap.add(p.id);
            snap.push(p);
            return true;
          };
          products.forEach((p) => { if (snap.length < 40 && inHomeCategory(p, 'brand')) addSnap(p); });
          // 每个场景都保留首屏代表商品（含电商隐藏券），避免快照里某个场景一个商品都没有
          ['groupbuy', 'waimai', 'hotel', 'ticket', 'instant', 'ec'].forEach((sc) => {
            let n = 0;
            for (const p of products) {
              if (n >= 50) break;
              if (p && p.scene === sc && addSnap(p)) n += 1;
            }
          });
          for (const p of products) { if (snap.length >= CITY_BOOT_ITEMS) break; addSnap(p); }
          writeCityBootCache(loc.city, snap);
        }
      }
      const near = syncRes.nearby || null;
      if (near && near.ready === false) {
        // 附近网格还未落库：稍后自动增量刷新补上附近商品
        scheduleNearbyRetry(scopeKey);
      } else if (!near || near.ready === true) {
        nearbyRetryCount = 0;
        if (nearbyRetryTimer) { clearTimeout(nearbyRetryTimer); nearbyRetryTimer = null; }
      }
      // 当地目录快同步还在进行（或首批当地商品偏少）时，后台自动增量补齐，用户无需操作
      const hasLocalCount = syncRes.localCityCount !== null && syncRes.localCityCount !== undefined;
      const localNeedMore = hasLocalCount && Number(syncRes.localCityCount) < 60;
      const needCityRetry = cityStillSyncing || localNeedMore;
      state.citySyncing = needCityRetry;
      if (needCityRetry) scheduleCityRetry(scopeKey);
      else resetCityRetry(scopeKey);
    } else if (nearItems.length && state.products.length) {
      // 主目录请求失败/跳过时，附近商品仍可叠加到现有同城目录上
      const byId = new Map();
      state.products.forEach(p => { if (p && p.id) byId.set(p.id, p); });
      nearItems.forEach(p => byId.set(p.id, p));
      state.products = Array.from(byId.values());
      state.cacheScope = scopeKey;
      state.cacheMode = 'nearby-merge';
      state.fromCache = false;
      state.bootSavedAt = 0;
      state.loaded = true;
      applyLocationScope(loc);
      const nearTime = Number(nearOnlyRes && nearOnlyRes.serverTime);
      if (nearTime) state.syncedAt = Math.max(0, nearTime - 1500);
      try {
        writeCache(scopeKey, {
          catalogVersion: syncVersion,
          syncedAt: state.syncedAt || Date.now(),
          userTag: uTag,
          city: loc.city || '',
          nearby: (nearOnlyRes && nearOnlyRes.nearby) || null
        }, state.products);
      } catch (e) { /* 缓存写入失败不影响展示 */ }
    } else if (home && Array.isArray(home.products) && home.products.length && state.products.length === 0) {
      // 目录同步失败时的兜底：先用首页接口返回的商品渲染，下次加载自动全量补齐
      state.products = filterCityProducts(home.products.map(p => normalizeProduct(p)).filter(Boolean), loc);
      state.cacheScope = scopeKey;
      state.userTag = uTag;
      state.needsFull = true;
      state.cacheMode = 'home-fallback';
      state.fromCache = false;
      state.loaded = true;
    }

    applyLocationScope(loc);
    state.notice = state.notice || NOTICE_DEFAULT;
    state.offline = false;
    state.offlineReason = '';
    state.loaded = true;
    state.updatedAt = Date.now();
    if (syncRes && Number(syncRes.catalogVersion)) state.catalogVersion = Number(syncRes.catalogVersion);
    notifyUpdate();
    // 静态快照/未登录缓存不含用户返利预估：后台静默回填（不阻塞首屏）
    try { maybeEnrichEstimates(loc, scopeKey, generation, syncVersion); } catch (e) { /* 忽略 */ }
    };
    // 已有可展示商品（本地缓存 / 首页兜底 / bootstrap）时立即结束阻塞返回页面；
    // 完整目录/增量/附近同步在后台继续应用，打开功能页不再等整城目录下载数秒
    if (state.products.length > 0) {
      state.loading = false;
      state.loadingText = '';
      state.loaded = true;
      notifyUpdate();
      (async () => {
        if (firstRes.type !== 'home') { try { await pendingHome; } catch (e) { /* 首页兜底失败不影响目录同步 */ } }
        // 附近网格（nearbyOnly）先到先叠加：约 300~600ms 内把附近距离/附近大牌补上，不必等主增量同步完成
        const nearOnlyRes = nearOnlyReq ? await nearOnlyReq.catch(() => null) : null;
        if (nearOnlyRes && Array.isArray(nearOnlyRes.items) && nearOnlyRes.items.length && isCurrentLoad(scopeKey, generation)) {
          const quickNear = filterCityProducts(nearOnlyRes.items.map(p => normalizeProduct(p)).filter(Boolean), loc);
          if (quickNear.length) {
            const byId = new Map(state.products.map(p => [p.id, p]));
            quickNear.forEach(n => { if (n && n.id) byId.set(n.id, n); });
            state.products = Array.from(byId.values());
            applyLocationScope(loc);
            notifyUpdate();
          }
        }
        const syncRes = await syncReq.catch(() => null);
        if (!isCurrentLoad(scopeKey, generation)) return;
        await applySync(syncRes, nearOnlyRes);
        state.loaded = true;
        state.updatedAt = Date.now();
        notifyUpdate();
      })().catch(() => {});
      return state;
    }
    // 没有任何可展示内容（极端网络失败兜底）：同步等待首页与主目录
    home = await pendingHome.catch(() => null);
    const syncRes = await syncReq;
    if (!isCurrentLoad(scopeKey, generation)) return state;
    const nearOnlyRes = nearOnlyReq ? await nearOnlyReq : null;
    if (!isCurrentLoad(scopeKey, generation)) return state;
    await applySync(syncRes, nearOnlyRes);
    state.loaded = true;
    state.updatedAt = Date.now();
    notifyUpdate();
  } catch (e) {
    // 网络异常：有本地缓存时继续使用缓存，不误报离线
    state.citySyncing = false;
    state.offlineReason = (e && e.message) || '网络异常';
    state.offline = state.products.length === 0;
    if (!state.products.length) {
      state.products = normalizedLocal().filter(localUsable);
      state.activities = LOCAL_ACTIVITIES.map(a => normalizeActivity(a, true)).filter(Boolean);
      state.locationScope = null;
    }
    state.notice = state.notice || NOTICE_DEFAULT;
    state.loaded = true;
    state.updatedAt = Date.now();
    notifyUpdate();
  } finally {
    state.loading = false;
    state.loadingText = '';
    notifyUpdate();
  }
  return state;
}

function getState() { return state; }
/** 首页入口顺序：按后台下发的 sceneOrder 排序，未下发的入口按默认顺序补齐 */
function orderedScenes() {
  const order = state.sceneOrder || [];
  if (!order.length) return SCENES.slice();
  const idx = {};
  order.forEach((k, i) => { if (idx[k] === undefined) idx[k] = i; });
  return SCENES.slice().sort((a, b) => {
    const ai = idx[a.key] === undefined ? 999 : idx[a.key];
    const bi = idx[b.key] === undefined ? 999 : idx[b.key];
    return ai - bi;
  });
}
function scene(key) { return SCENES.find(s => s.key === key) || SCENES[0]; }
/* ===== 关键词全网搜索兜底：命中服务端全量商品库（不受首屏目录限额影响，不含淘宝） ===== */
const remoteSearch = { kw: '', scene: '', locKey: '', items: [], at: 0, loading: false };
function canRemoteSearch(kw, sceneKey) {
  const k = String(kw || '').trim();
  if (!k) return false;
  const sc = String(sceneKey || '');
  return sc !== 'movie' && sc !== 'travel' && sc !== 'price-tool';
}
function clearRemoteSearch() {
  remoteSearch.kw = ''; remoteSearch.scene = ''; remoteSearch.locKey = '';
  remoteSearch.items = []; remoteSearch.at = 0; remoteSearch.loading = false;
}
async function searchRemote(kw, sceneKey) {
  const k = String(kw || '').trim();
  const sc = String(sceneKey || '');
  if (!canRemoteSearch(k, sc)) return [];
  const loc = location.cached() || location.current();
  const locKey = scopeKeyOf(loc);
  if (remoteSearch.kw === k && remoteSearch.scene === sc && remoteSearch.locKey === locKey && remoteSearch.at && Date.now() - remoteSearch.at < 60000) {
    return remoteSearch.items;
  }
  remoteSearch.kw = k; remoteSearch.scene = sc; remoteSearch.locKey = locKey; remoteSearch.loading = true;
  try {
    // 带上当前场景：服务端可针对性实时检索对应美团业务线（外卖/到店等），并避免电商检索触发本地生活检索
    const res = await API.searchAll({ q: k, loc, pageSize: 100, scene: sc });
    const raw = (res && Array.isArray(res.items)) ? res.items : [];
    remoteSearch.items = filterCityProducts(raw.map(p => normalizeProduct(p)).filter(Boolean), loc);
    remoteSearch.at = Date.now();
  } catch (e) {
    remoteSearch.items = [];
  } finally {
    remoteSearch.loading = false;
  }
  notifyUpdate();
  return remoteSearch.items;
}

function getProduct(id) {
  const key = String(id);
  return state.products.find(p => p.id === key)
    || remoteSearch.items.find(p => p.id === key)
    || null;
}
function getActivity(id) { return state.activities.find(a => a.id === String(id)) || null; }
function localProducts() { return state.products; }

function byScene(sceneKey) {
  let list = state.products.filter(p => p.scene === sceneKey);
  if (CITY_SCOPED_SCENES.has(String(sceneKey || ''))) {
    list = filterCityProducts(list);
    // 区县 / 街道 / 小区标签命中足够供给时优先展示附近，否则保持全城结果并在 state.locationScope 中标记回退
    const sc = state.locationScope;
    if (sc && sc.active && sc.scope) {
      const matched = list.filter(p => !!productRegionMatchLevel(p, sc.scope));
      // 只有当前场景本身命中足够多时才收窄到区域优先：避免其他场景命中很多、本场景只命中 1 个时把整城列表裁成 1 条
      if (matched.length >= REGION_MIN_MATCH || (matched.length >= 3 && matched.length * 2 >= list.length)) list = matched;
    }
  }
  return list;
}

function textOf(p) {
  return [p.title, p.spec, p.brand, p.platform, p.category, p.storeName, p.hotelName, p.roomName, (p.tags || []).join('')].filter(Boolean).join(' ').toLowerCase();
}

/* ===== 本地模糊搜索（对齐服务端）：分词 + 别名/拼音纠错 + 同义词扩展 + 错字容错 + 多词 AND 打分 ===== */
const SEARCH_ASCII_ALIASES = [
  [/^(?:kfc|kdj|kendeji)$/, '肯德基'],
  [/^(?:mcd|mcdonalds?|mdl|maidanglao)$/, '麦当劳'],
  [/^(?:starbucks?|sbk|xbk)$/, '星巴克'],
  [/^(?:luckin|lk|rx)$/, '瑞幸'],
  [/^(?:heytea|xc)$/, '喜茶'],
  [/^(?:mixue|mxbc)$/, '蜜雪冰城'],
  [/^(?:haidilao|hdl)$/, '海底捞'],
  [/^(?:pizzahut|bsk)$/, '必胜客'],
  [/^(?:burgerking|hbw)$/, '汉堡王'],
  [/^(?:cotti|kd)$/, '库迪'],
  [/^(?:hls)$/, '华莱士'],
  [/^(?:tst)$/, '塔斯汀'],
  [/^(?:huoguo|hg)$/, '火锅'],
  [/^(?:naicha|nc)$/, '奶茶'],
  [/^(?:kafei|kf)$/, '咖啡'],
  [/^(?:shaokao|sk)$/, '烧烤'],
  [/^(?:zizhu|zzc)$/, '自助餐'],
  [/^(?:zhaji|zj)$/, '炸鸡'],
  [/^(?:malatang|mlt)$/, '麻辣烫'],
  [/^(?:suancaiyu)$/, '酸菜鱼'],
  [/^(?:xiaolongxia|xlx)$/, '小龙虾'],
  [/^(?:meijia|mj)$/, '美甲'],
  [/^(?:meifa|mf)$/, '美发'],
  [/^(?:dianying|dy)$/, '电影'],
  [/^(?:jiudian|jd)$/, '酒店'],
  [/^(?:menpiao|mp)$/, '门票'],
  [/^(?:waimai|wm)$/, '外卖'],
  [/^(?:dangao|dg)$/, '蛋糕'],
  [/^(?:kaorou|kr)$/, '烤肉'],
  [/^(?:haixian|hx)$/, '海鲜'],
  [/^(?:hanbao|hb)$/, '汉堡'],
  [/^(?:pisa|ps)$/, '披萨'],
  [/^(?:jiaozi|jz)$/, '饺子'],
  [/^(?:mianguan|mg)$/, '面馆'],
  [/^(?:anmo|am)$/, '按摩'],
  [/^(?:zuliao|zl)$/, '足疗'],
  [/^(?:jianshen|js)$/, '健身'],
  [/^(?:lifa|lf)$/, '理发'],
  [/^(?:kouqiang|kq)$/, '口腔'],
  [/^(?:qinzi|qz)$/, '亲子'],
  [/^(?:chongwu|cw)$/, '宠物'],
  [/^(?:chaoshi|cs)$/, '超市'],
  [/^(?:shuiguo|sg)$/, '水果']
];
const SEARCH_CN_ALIASES = [
  [/肯得基|肯得鸡|肯德鸡/, '肯德基'],
  [/麦当老|麦丹劳/, '麦当劳'],
  [/星吧克|星8克/, '星巴克'],
  [/瑞兴|瑞辛/, '瑞幸'],
  [/喜查/, '喜茶'],
  [/蜜雪冰成/, '蜜雪冰城'],
  [/华莱土/, '华莱士'],
  [/塔司汀/, '塔斯汀'],
  [/火窝|火郭/, '火锅'],
  [/奶荼/, '奶茶'],
  [/咖非/, '咖啡'],
  [/少烤/, '烧烤'],
  [/自组餐/, '自助餐'],
  [/炸机/, '炸鸡'],
  [/麻辣汤/, '麻辣烫']
];
const SEARCH_SYNONYM_GROUPS = [
  ['奶茶', '茶饮', '饮品', '果茶'],
  ['咖啡', '拿铁', '美式', '咖啡厅'],
  ['火锅', '涮肉', '涮锅', '火锅店'],
  ['烧烤', '烤串', '串串', '烤肉'],
  ['酒店', '宾馆', '住宿', '客栈', '民宿'],
  ['电影', '影城', '影院', '电影院'],
  ['美甲', '美睫'],
  ['蛋糕', '烘焙', '甜品'],
  ['海鲜', '生蚝', '小龙虾'],
  ['快餐', '简餐', '汉堡', '炸鸡'],
  ['门票', '景区', '乐园', '景点'],
  ['外卖', '到家'],
  ['按摩', '推拿', '足疗', 'SPA'],
  ['理发', '美发', '剪发', '烫发'],
  ['超市', '便利店', '生鲜'],
  ['自助餐', '自助'],
  ['汉堡', '汉堡包', '汉堡店'],
  ['披萨', '比萨', '披萨店'],
  ['烤鱼', '酸菜鱼'],
  ['亲子', '儿童'],
  ['宠物', '宠物店'],
  ['口腔', '牙科'],
  ['健身', '健身房'],
  ['洗车', '汽车美容'],
  ['洗衣', '干洗'],
  ['早餐', '早点'],
  ['夜宵', '宵夜'],
  ['米线', '米粉', '螺蛳粉'],
  ['饺子', '水饺', '馄饨'],
  ['面馆', '拉面', '面条']
];
const SEARCH_SYNONYM_MAP = new Map();
SEARCH_SYNONYM_GROUPS.forEach(group => {
  group.forEach(w => {
    const key = String(w).toLowerCase();
    const set = SEARCH_SYNONYM_MAP.get(key) || new Set();
    group.forEach(x => set.add(String(x).toLowerCase()));
    SEARCH_SYNONYM_MAP.set(key, set);
  });
});
const SEARCH_DICT = new Set([].concat(
  SEARCH_SYNONYM_GROUPS.reduce((acc, g) => acc.concat(g), []).map(w => String(w).toLowerCase()),
  SEARCH_CN_ALIASES.map(x => String(x[1]).toLowerCase()),
  ['单人餐', '双人餐', '三人餐', '四人餐', '套餐', '代金券', '抵用券', '优惠券', '团购', '自助', '门票', '酒店', '外卖',
    '民宿', '客栈', '钟点房', '烤肉', '火锅', '奶茶', '咖啡', '烧烤', '汉堡', '披萨', '炸鸡', '麻辣烫', '米线', '螺蛳粉',
    '蛋糕', '甜品', '面包', '超市', '便利店', '水果', '美甲', '美睫', '美发', '理发', '染发', '烫发', '按摩', '足疗', '推拿',
    '洗浴', '汗蒸', '健身', '瑜伽', '游泳', '电影', '密室', '剧本杀', '亲子', '儿童', '宠物', '洗车', '口腔', '体检', '写真',
    '摄影', '鲜花', '药店', '零食', '早餐', '午餐', '晚餐', '夜宵', '下午茶', '新客', '学生', '双人', '单人', '情侣', '家庭',
    '特惠', '特价', '限时', '秒杀', '招牌', '人气', '爆款', '推荐', '景区', '乐园', '演出', '展览', '滑雪', '温泉', '采耳',
    '纹绣', '头疗', '养发', '早教', '驾校', '家政', '维修', '眼镜', '配镜', '婚庆', '美食', '小吃', '快餐', '西餐', '日料',
    '韩餐', '川菜', '湘菜', '粤菜', '东北菜', '海鲜', '自助餐', '肯德基', '麦当劳', '星巴克', '瑞幸', '喜茶', '蜜雪冰城',
    '海底捞', '必胜客', '汉堡王', '库迪', '华莱士', '塔斯汀', '闪购']
));
function normFuzzyText(v) {
  return String(v || '').toLowerCase().replace(/[\s·\-_—，。,.!！?？、/\\()（）【】\[\]《》"'“”‘’`~@#$%^&*+=|:：;；]/g, '');
}
function correctSearchTerm(term) {
  const norm = normFuzzyText(term);
  if (!norm) return '';
  for (const [re, to] of SEARCH_ASCII_ALIASES) if (re.test(norm)) return to;
  for (const [re, to] of SEARCH_CN_ALIASES) if (re.test(norm)) return to;
  return norm;
}
function expandFuzzyQuery(kw) {
  return correctSearchTerm(kw);
}
function segmentSearchTerms(raw) {
  const text = String(raw || '').trim().toLowerCase();
  if (!text) return [];
  const parts = text.split(/[\s,，、;；/|+]+/).filter(Boolean);
  const out = [];
  parts.forEach(part => {
    if (part.length <= 2) { out.push(part); return; }
    let i = 0;
    let buf = '';
    while (i < part.length) {
      let hit = '';
      for (let len = Math.min(6, part.length - i); len >= 2; len -= 1) {
        const sub = part.slice(i, i + len);
        if (SEARCH_DICT.has(sub)) { hit = sub; break; }
      }
      if (hit) {
        if (buf) { out.push(buf); buf = ''; }
        out.push(hit);
        i += hit.length;
      } else {
        buf += part[i];
        i += 1;
      }
    }
    if (buf) out.push(buf);
  });
  return Array.from(new Set(out.filter(Boolean))).slice(0, 6);
}
function termVariants(term) {
  const primary = correctSearchTerm(term);
  const out = [];
  const seen = new Set();
  const push = (w, weight, kind) => {
    const n = normFuzzyText(w);
    if (!n || seen.has(n)) return;
    seen.add(n);
    out.push({ text: n, weight, kind });
  };
  push(primary, 1, 'primary');
  const group = SEARCH_SYNONYM_MAP.get(primary) || SEARCH_SYNONYM_MAP.get(normFuzzyText(term));
  if (group) group.forEach(w => push(w, 0.9, 'synonym'));
  return out;
}
let _lastParseKey = '';
let _lastParsed = null;
function parseSearchQuery(keyword) {
  const raw = String(keyword || '').trim();
  if (raw === _lastParseKey && _lastParsed) return _lastParsed;
  const terms = segmentSearchTerms(raw);
  const termInfos = terms.map(t => {
    const primary = correctSearchTerm(t);
    return { raw: t, primary, variants: termVariants(t) };
  }).filter(info => info.variants.length);
  const corrected = termInfos.map(i => i.primary).filter(Boolean).join(' ');
  const changed = termInfos.some(i => i.primary !== normFuzzyText(i.raw));
  _lastParseKey = raw;
  _lastParsed = { raw, terms, termInfos, corrected, changed };
  return _lastParsed;
}
function editDistance(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  if (Math.abs(a.length - b.length) > 2) return 3;
  let prev = [];
  for (let j = 0; j <= b.length; j += 1) prev[j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    const cur = [i];
    for (let j = 1; j <= b.length; j += 1) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}
function fuzzyTextScore(text, q) {
  if (!text || !q) return 0;
  if (text === q) return 360;
  if (text.startsWith(q)) return 330;
  const idx = text.indexOf(q);
  if (idx >= 0) return 300 - Math.min(60, idx * 2);
  // 纠错容错收紧：2 字词不再做错字匹配；3 字以上要求足够相似度，减少不相干模糊结果
  if (q.length < 3 || q.length > 6) return 0;
  const maxDist = q.length <= 4 ? 1 : 2;
  let best = 0;
  if (text.length >= q.length) {
    for (let i = 0; i <= text.length - q.length; i += 1) {
      const d = editDistance(text.slice(i, i + q.length), q);
      if (d <= maxDist) {
        const sim = 1 - d / q.length;
        if (sim > best) best = sim;
      }
    }
  } else {
    const d = editDistance(text, q);
    if (d <= maxDist) best = 1 - d / Math.max(q.length, text.length);
  }
  if (best < (q.length <= 4 ? 0.7 : 0.65)) return 0;
  return Math.round((110 + best * 130) * 0.9);
}
function fuzzyScoreText(text, q) {
  return fuzzyTextScore(normFuzzyText(text), normFuzzyText(q));
}
function productSearchFields(p) {
  const f = {
    title: normFuzzyText(p.title),
    brand: normFuzzyText(p.brand),
    store: normFuzzyText([p.storeName, p.hotelName, p.roomName].filter(Boolean).join(' ')),
    extra: normFuzzyText([p.spec, p.category, (p.tags || []).join(' '), p.platform].filter(Boolean).join(' '))
  };
  return f;
}
const ACCESSORY_SUFFIX_RE = /^(贴|套|袋|盒|架|膜|罩|垫|刷|夹|挂|扣|带|绳|灯|除|去|清|洗|味|臭|霉|菌|剂|液|粉|喷|布|纸|棉|铲|刀|槽|层|收纳|适用|专用|通用|配件|装饰|保护|防|盖|塞|伴侣|周边|壳|支架|充电|数据线|连接线|电源)/;
const ACCESSORY_BEFORE_RE = /(?:适用|专用|通用|用于|适配|兼容|搭配)$/;
const ACCESSORY_KW_END_RE = /(?:贴|套|袋|盒|架|膜|罩|垫|刷|夹|挂|扣|带|绳|灯|铲|刀|槽|壳|配件|周边)$/;
const SERVICE_WORD_RE = /维修|修理|加氟|加雪种|回收|安装|移机|清洗|上门|拆装|保养|检修|检测/;
function isAccessoryTitleMatch(q, title) {
  if (!q || q.length > 4 || ACCESSORY_KW_END_RE.test(q)) return false;
  const t = String(title || '');
  const idx = t.indexOf(q);
  if (idx < 0) return false;
  const after = t.slice(idx + q.length, idx + q.length + 3);
  const before = t.slice(Math.max(0, idx - 3), idx);
  if (ACCESSORY_SUFFIX_RE.test(after) || ACCESSORY_BEFORE_RE.test(before)) return true;
  if (!SERVICE_WORD_RE.test(q)) {
    const window = t.slice(Math.max(0, idx - 4), idx + q.length + 8);
    if (SERVICE_WORD_RE.test(window)) return true;
  }
  return false;
}
function termMatchScore(p, info) {
  const f = productSearchFields(p);
  let best = { score: 0, kind: '', fuzzy: false, synonym: false };
  info.variants.forEach(v => {
    const q = v.text;
    if (!q) return;
    let score = 0;
    let kind = '';
    let fuzzy = false;
    if (f.brand === q || f.store === q) { score = 1000; kind = 'brandExact'; }
    else if (f.title === q) { score = 960; kind = 'titleExact'; }
    else if (f.brand.indexOf(q) === 0 || f.store.indexOf(q) === 0) { score = 900; kind = 'brandStarts'; }
    else if (f.brand.indexOf(q) >= 0 || f.store.indexOf(q) >= 0) { score = 840; kind = 'brandContains'; }
    else if (f.title.indexOf(q) === 0) {
      if (isAccessoryTitleMatch(q, f.title)) { score = 340; kind = 'titleAccessory'; }
      else { score = 820; kind = 'titleStarts'; }
    }
    else if (f.title.indexOf(q) >= 0) {
      const idx = f.title.indexOf(q);
      // 与服务端一致：配件/周边/清洁类词组降权（搜“冰箱”时冰箱贴/除臭剂/适用密封袋排在真正冰箱后面）
      if (isAccessoryTitleMatch(q, f.title)) { score = 330 - Math.min(60, idx * 2); kind = 'titleAccessory'; }
      else {
        const endsWith = idx + q.length === f.title.length;
        score = 760 - Math.min(80, idx * 2) - Math.min(70, Math.max(0, f.title.length - q.length) * 2);
        if (endsWith) score += 70;
        kind = 'titleContains';
      }
    }
    else if (f.extra.indexOf(q) >= 0) { score = 460; kind = 'extra'; }
    else if (q.length >= 2) {
      const fz = Math.max(
        fuzzyTextScore(f.title, q),
        fuzzyTextScore(f.brand, q) * 1.05,
        fuzzyTextScore(f.store, q) * 1.05,
        fuzzyTextScore(f.extra, q) * 0.8
      );
      if (fz > 0) { score = Math.round(fz); kind = 'fuzzy'; fuzzy = true; }
    }
    if (score > 0) {
      score = Math.round(score * v.weight);
      if (score > best.score) best = { score, kind, fuzzy, synonym: v.kind === 'synonym' };
    }
  });
  return best;
}
function evaluateProduct(p, parsed) {
  const infos = (parsed && parsed.termInfos) || [];
  if (!infos.length) return { score: 0, matched: 0, allMatched: false, fuzzy: false, tier: 0 };
  let sum = 0;
  let matched = 0;
  let fuzzy = false;
  let tier = 0;
  infos.forEach(info => {
    const r = termMatchScore(p, info);
    if (r.score <= 0) return;
    matched += 1;
    sum += r.score;
    if (r.fuzzy || r.synonym) fuzzy = true;
    const t = r.kind === 'brandExact' ? 9 : r.kind === 'titleExact' ? 8
      : (r.kind === 'brandStarts' || r.kind === 'brandContains') ? 7
        : r.kind === 'titleStarts' ? 6 : r.kind === 'titleContains' ? 5 : r.kind === 'titleAccessory' ? 4 : r.kind === 'extra' ? 3 : 1;
    if (t > tier) tier = t;
  });
  if (!matched) return { score: 0, matched: 0, allMatched: false, fuzzy: true, tier: 0 };
  const allMatched = matched === infos.length;
  let score = sum;
  if (!allMatched) {
    // 模糊/部分命中收紧：多词查询至少命中一半以上，只有两词且强命中品牌/门店/标题时才允许单词残差
    const strongSingle = matched === 1 && infos.length === 2 && tier >= 5;
    const minNeed = Math.ceil(infos.length * 0.5);
    if (matched < minNeed || (!strongSingle && matched < Math.ceil(infos.length * 0.6))) {
      return { score: 0, matched, allMatched: false, fuzzy: true, tier: 0 };
    }
    score = Math.round(sum * 0.42 * (matched / infos.length));
    tier = Math.min(tier, 2);
    if (score < 120) return { score: 0, matched, allMatched: false, fuzzy: true, tier: 0 };
  } else if (infos.length > 1) {
    score += 260;
  }
  const rawNorm = normFuzzyText(parsed.raw);
  const f = productSearchFields(p);
  if (rawNorm.length >= 2 && f.title.indexOf(rawNorm) >= 0) score += 120;
  if (allMatched && tier >= 3) fuzzy = false;
  return { score, matched, allMatched, fuzzy, tier };
}
function fuzzyProductScore(p, kw) {
  const parsed = parseSearchQuery(kw);
  if (!parsed.termInfos.length) return 0;
  return evaluateProduct(p, parsed).score;
}
function productSearchScore(p, kw) {
  const parsed = parseSearchQuery(kw);
  if (!parsed.termInfos.length) return 0;
  return evaluateProduct(p, parsed).score;
}
function searchScore(p, kw) {
  return productSearchScore(p, kw);
}

function searchProducts(kw, sceneKey) {
  const k = String(kw || '').trim().toLowerCase();
  let list = filterCityProducts(sceneKey ? byScene(sceneKey) : state.products.slice()).filter(isFairPrice);
  if (k) {
    // 淘宝联盟规范：不得向用户提供基于淘宝 / 天猫商品的关键词搜索服务
    const parsed = parseSearchQuery(k);
    const localLifeSearch = !sceneKey || CITY_SCOPED_SCENES.has(sceneKey);
    // 本地生活：同城关键词命中充足（>= 8）时只看同城；同城结果少或没有时才展示外地结果，且永远排在同城之后
    const SAME_CITY_LOCAL_MIN = 8;
    const pushScored = (scored, p, seen, fallbackScore) => {
      if (!p || seen.has(p.id)) return;
      if (isTaobaoPlatform(p.platform, p.channelKey)) return;
      if (sceneKey && p.scene !== sceneKey) return;
      if (!isFairPrice(p)) return;
      const rel = evaluateProduct(p, parsed);
      const s = rel.score || fallbackScore || 0;
      if (s <= 0) return;
      const boost = typeof prefs.searchBoost === 'function' ? prefs.searchBoost(p, k) : 0;
      const other = localLifeSearch && isOtherCityProduct(p) ? 1 : 0;
      seen.add(p.id);
      scored.push({ p, s, tier: rel.tier || 0, boost, adj: s + boost * 0.6, other });
    };
    const scored = [];
    const seen = new Set();
    list.forEach(p => pushScored(scored, p, seen));
    // 合并服务端全量库搜索结果（服务端已做精确 + 近似匹配 + 个性化排序），避免首屏目录限额导致“搜不到店/套餐”
    if (remoteSearch.items.length && remoteSearch.kw === k) {
      remoteSearch.items.forEach(p => pushScored(scored, p, seen, 820));
    }
    // 搜索排序：本地生活先保证同城优先（外地补充永远排在同城之后），
    // 再按相关度分档（精确/强命中 > 标题包含/同义词 > 模糊容错），
    // 档内用“相关度 + 个性化画像加分”（下单意向/价格带/时段/附近/活动/返利）排序，让用户越用越准
    const bucketOf = x => (x.tier >= 5 ? 2 : (x.tier >= 3 ? 1 : 0));
    scored.sort((a, b) => (a.other - b.other)
      || (bucketOf(b) - bucketOf(a))
      || (b.adj - a.adj)
      || (b.s - a.s)
      || (b.boost - a.boost)
      || (beansScore(b.p) - beansScore(a.p))
      || (prefs.score(b.p) - prefs.score(a.p)));
    let finalScored = scored;
    if (localLifeSearch) {
      const sameCityLocal = scored.filter(x => x.p && CITY_SCOPED_SCENES.has(String(x.p.scene || '')) && !x.other).length;
      if (sameCityLocal >= SAME_CITY_LOCAL_MIN) finalScored = scored.filter(x => !x.other);
    }
    list = finalScored.map(x => x.p);
  }
  return list;
}

function recommended(limit) {
  const order = ['waimai', 'groupbuy', 'ticket', 'movie', 'hotel', 'instant', 'ec', 'express', 'software', 'ride'];
  const out = [];
  const profile = userProfile.get();
  order.forEach(key => {
    if (out.length >= (limit || 10)) return;
    let list = byScene(key).filter(isFairPrice);
    if (key === 'ec') list = list.filter(p => !userProfile.isExcluded(p, profile));
    if (!list.length) return;
    const picked = rankByValue(list)[0];
    if (picked && !out.some(x => x.id === picked.id)) out.push(picked);
  });
  if (out.length < (limit || 10)) {
    const rest = rankByValue(state.products.filter(isFairPrice).filter(p => p.scene !== 'ec' || !userProfile.isExcluded(p, profile)));
    rest.forEach(p => { if (out.length < (limit || 10) && !out.some(x => x.id === p.id)) out.push(p); });
  }
  return out.slice(0, limit || 10);
}

/** 电商列表：仅展示当前所选单一平台的商品，不混放、不跨平台比较 */
function ecOffers(opts) {
  opts = opts || {};
  const platforms = ecPlatforms();
  // 允许选择暂无商品的平台（如抖音）以展示对应空态，不再强制回退到其它平台
  const platform = String(opts.platform || '') || (platforms[0] || '');
  // 淘宝 / 天猫同样支持在当前已接入的精选商品内按关键词筛选（仅本地筛选，不调用淘宝搜索接口）
  const rawKw = String(opts.kw || '').trim().toLowerCase();
  const kw = rawKw;
  const cat = opts.cat && opts.cat !== '全部' ? opts.cat : '';
  const alias = { '抽纸': ['纸'], '纸巾': ['纸', '抽纸'], '纸': ['纸', '抽纸'], '可乐': ['可乐', '汽水', '饮料'], '坚果': ['坚果', '零食'], '牙刷': ['牙刷'], '喷雾': ['喷雾', '补水'] };
  const hit = kw ? Object.keys(alias).find(a => kw.indexOf(a) >= 0) : '';
  const terms = kw ? [kw].concat(hit ? alias[hit] : []) : [];
  let offers = [];
  if (!platform) return offers;
  // 关键词搜索时补充服务端全量库返回的同平台商品（首屏目录仅采样展示）
  const pool = [];
  const seenPool = new Set();
  const remoteIds = new Set();
  byScene('ec').forEach(p => { if (p && !seenPool.has(p.id)) { seenPool.add(p.id); pool.push(p); } });
  if (kw && remoteSearch.items.length && remoteSearch.kw === rawKw) {
    remoteSearch.items.forEach(p => {
      if (p && p.scene === 'ec' && p.platform === platform && !seenPool.has(p.id)) { seenPool.add(p.id); pool.push(p); remoteIds.add(p.id); }
    });
  }
  pool.forEach(p => {
    if (p.platform !== platform) return;
    // 价格底线：比官网/原价更贵（或同价且无返现）的商品不展示，避免用户觉得不划算
    if (!isFairPrice(p)) return;
    if (cat && p.category !== cat) return;
    if (kw) {
      const txt = [p.title, p.spec, p.brand, p.platform, p.category, (p.tags || []).join('')].filter(Boolean).join(' ').toLowerCase();
      const exactHit = terms.some(t => txt.indexOf(t) >= 0);
      if (!exactHit && productSearchScore(p, rawKw) <= 0 && !remoteIds.has(p.id)) return;
    }
    offers.push({
      id: p.id + '__' + p.platform, pid: p.id, scene: p.scene || 'ec', platform: p.platform, price: p.price, origPrice: p.origPrice, coupon: p.coupon,
      title: p.title, spec: p.spec, brand: p.brand, emoji: p.emoji, bg: p.bg, tags: p.tags,
      imageUrl: p.imageUrl || '', distanceText: p.distanceText || '', storeName: p.storeName || '',
      category: p.category, sold: p.sold, shop: p.storeName || p.brand || '',
      brand: p.brand || '', rating: p.rating || '', comments: p.comments || 0, goodRate: p.goodRate || 0,
      categoryPath: p.categoryPath || [], images: p.images || [], couponList: p.couponList || [],
      promotionLabels: p.promotionLabels || [], promoLabel: (p.promo && p.promo.label) || '', purchasePriceCents: p.purchasePriceCents || 0,
      thresholdPriceCents: p.thresholdPriceCents || 0, shopInfo: p.shop || null,
      purchaseAvailable: p.purchaseAvailable !== false, purchaseNotice: p.purchaseNotice || '',
      estimateBeans: p.estimateBeans || 0, estimateAmount: p.estimateAmount || '',
      shareEstimateBeans: p.shareEstimateBeans || 0, shareEstimateAmount: p.shareEstimateAmount || '',
      sharePreviewBeans: p.sharePreviewBeans || 0, sharePreviewAmount: p.sharePreviewAmount || '',
      shareOpened: p.shareOpened === true,
      taobao: isTaobaoPlatform(p.platform, p.channelKey), linkCapability: p.linkCapability
    });
  });
  const salesOf = o => soldNumber(o.sold);
  // 佣金排序取商品本体（含净佣金兜底），避免 offer 精简字段丢失佣金信息导致排序失真
  const commOf = o => beansScore(getProduct(o.pid) || o);
  // 活动优先：取服务端统一计算的活动等级/活动分（有券/补贴/平台活动标签/官方活动 → 等级越高越靠前）
  const promoOf = (o) => {
    const raw = getProduct(o.pid) || o;
    const pr = raw && raw.promo;
    return pr && typeof pr === 'object' ? pr : { tier: 0, score: 0 };
  };
  const cmpPromo = (a, b) => {
    const pa = promoOf(a);
    const pb = promoOf(b);
    return ((Number(pb.tier) || 0) - (Number(pa.tier) || 0)) || ((Number(pb.score) || 0) - (Number(pa.score) || 0));
  };
  // 中等偏低价格带优先，同价格带内佣金（预计返现金豆）高的优先
  const priceTierOf = o => mediumLowPriceTier(getProduct(o.pid) || o);
  const cmpPriceComm = (a, b) => (priceTierOf(a) - priceTierOf(b))
    || (commOf(b) - commOf(a))
    || (salesOf(b) - salesOf(a))
    || cmpPromo(a, b);
  if (opts.sort === '券后价' || opts.sort === '价格升序') {
    offers.sort((a, b) => (a.price - b.price) || cmpPromo(a, b) || (commOf(b) - commOf(a)));
  } else if (opts.sort === '价格降序') {
    offers.sort((a, b) => (b.price - a.price) || cmpPromo(a, b) || (commOf(b) - commOf(a)));
  } else if (opts.sort === '好评') {
    offers.sort((a, b) => ((b.goodRate || 0) - (a.goodRate || 0)) || ((b.comments || 0) - (a.comments || 0)) || cmpPromo(a, b) || (commOf(b) - commOf(a)));
  } else if (opts.sort === '销量') {
    offers.sort((a, b) => (salesOf(b) - salesOf(a)) || cmpPromo(a, b) || (commOf(b) - commOf(a)));
  } else if (kw) {
    // 搜索结果：中等偏低价格带优先，同带内佣金高者优先，其次活动/销量
    offers.sort((a, b) => cmpPriceComm(a, b) || cmpPromo(a, b));
    return offers;
  } else {
    // 默认浏览：中等偏低价格带 → 佣金（预计返现金豆）高 → 销量 → 活动/偏好，不把高价高佣商品排前面
    const browsing = !kw && !cat;
    if (browsing) {
      const profile = userProfile.get();
      offers = offers.filter(o => !userProfile.isExcluded(o, profile));
      const warm = userProfile.behaviorActive(0, prefs.summary());
      if (!warm) {
        offers.sort((a, b) => cmpPriceComm(a, b)
          || (userProfile.personaScore(b, profile) - userProfile.personaScore(a, profile)));
      } else {
        offers.sort((a, b) => cmpPriceComm(a, b)
          || (prefs.score(b) - prefs.score(a)));
      }
    } else {
      offers.sort((a, b) => cmpPriceComm(a, b));
    }
    return diversifyByStore(offers, x => x.brand || x.shop || x.pid);
  }
  // 其他显式排序同样做品牌/店铺多样化，避免同一品牌连续刷屏
  return diversifyByStore(offers, x => x.brand || x.shop || x.pid);
}

/** 解析“热销2k+ / 已售1.2万 / 1000+”等销量文案为数字 */
function soldNumber(v) {
  const s = String(v || '').replace(/,/g, '');
  const m = s.match(/([\d.]+)\s*(万|w|k)?/i);
  if (!m) return 0;
  let n = parseFloat(m[1]);
  if (!Number.isFinite(n)) return 0;
  const unit = String(m[2] || '').toLowerCase();
  if (unit === '万' || unit === 'w') n *= 10000;
  else if (unit === 'k') n *= 1000;
  return n;
}

// 电商品类展示优先级：零食、居家日用靠前，其余按商品数
const EC_CAT_PRIORITY = ['休闲食品', '食品', '水饮冲调', '家庭清洁/纸品', '个人护理', '家居', '厨具', '生活日用', '家用电器', '美妆', '美妆护肤', '母婴', '数码', '服饰内衣'];

/** 电商隐藏券品类列表（按当前平台可用品类，优先零食/日用品/居家） */
function ecCategories(platform) {
  const count = {};
  byScene('ec').forEach(p => {
    if (platform && p.platform !== platform) return;
    const c = String(p.category || '').trim();
    if (c) count[c] = (count[c] || 0) + 1;
  });
  return Object.keys(count).sort((a, b) => {
    const ai = EC_CAT_PRIORITY.indexOf(a);
    const bi = EC_CAT_PRIORITY.indexOf(b);
    if (ai >= 0 && bi >= 0) return ai - bi;
    if (ai >= 0) return -1;
    if (bi >= 0) return 1;
    return (count[b] - count[a]) || a.localeCompare(b, 'zh-CN');
  });
}

function ecPlatforms() {
  // 平台选项由中台动态配置下发（默认 京东 / 淘宝 / 拼多多 / 抖音电商）；即使某平台暂无商品也保留选项展示接入态
  const tabs = getScenePlatformTabs('ec').map(t => t.value);
  if (tabs.length) return tabs;
  return platformsFromProducts(byScene('ec').filter(p => p && /^(京东|淘宝|拼多多|抖音|唯品会)$/.test(String(p.platform || ''))));
}

function comparesFor(p) {
  if (!p) return [];
  return [{ platform: p.platform, price: p.price, pending: false, note: '' }];
}

function selectedPlatform(p, requested) {
  if (requested) return String(requested);
  return p ? p.platform : '';
}

function activityHasLink(a) {
  return !!(a && a.id);
}

function travelEntries() {
  return [
    {
      key: 'flight', name: '机票', desc: '选择出发地、目的地、日期与航班后下单', icon: 'plane',
      platforms: ['同程', '去哪儿', '飞猪']
    },
    {
      key: 'train', name: '火车票', desc: '选择出发站、到达站、日期与车次后下单', icon: 'ticket',
      platforms: ['同程', '去哪儿']
    }
  ];
}

// 到店团购细分：餐饮（美食/火锅/烧烤/自助餐/茶饮咖啡）+ 休闲（休闲娱乐/按摩足疗/丽人美发/亲子/KTV）+ 生活服务（配镜/口腔/体检/摄影等，绝不混入美食）
// 年轻客群偏好顺序：奶茶咖啡/小吃快餐/烧烤火锅/玩乐体验靠前，高价自助与生活服务后置
const GROUPBUY_CATS = ['茶饮咖啡', '美食', '烧烤', '火锅', 'KTV', '休闲娱乐', '按摩足疗', '丽人美发', '亲子', '自助餐', '生活服务'];
const RIDE_CATS = ['打车', '加油', '充电'];

/** 团购平台短标签：美团团购 -> 美团，抖音团购 -> 抖音 */
function groupbuyTag(platform) {
  const s = String(platform || '');
  if (s.indexOf('抖音') >= 0) return '抖音';
  if (s.indexOf('美团') >= 0) return '美团';
  return s.replace(/团购$/, '') || '精选';
}

function groupbuyCls(platform) {
  const tag = groupbuyTag(platform);
  if (tag === '抖音') return 'douyin';
  if (tag === '美团') return 'meituan';
  return 'other';
}

function inferGroupbuyCat(p) {
  if (!p) return '';
  const raw = String(p.category || '').trim();
  if (GROUPBUY_CATS.indexOf(raw) >= 0) return raw;
  const alias = { '娱乐': '休闲娱乐', '足疗': '按摩足疗', '生活服务': '生活服务', '配镜': '生活服务', '眼镜': '生活服务' };
  if (alias[raw]) return alias[raw];
  const txt = [p.title, p.brand, p.storeName, p.spec, p.category, (p.tags || []).join(' ')].filter(Boolean).join(' ');
  // 1) 休闲娱乐 / 生活服务：先按明确关键词归类，避免被默认成美食
  if (/KTV|欢唱/i.test(txt)) return 'KTV';
  if (/足疗|按摩|SPA|足道|推拿|采耳|洗浴|汗蒸|汤泉|温泉|水疗/i.test(txt)) return '按摩足疗';
  if (/美发|理发|洗剪吹|养发|美容|美肤|美甲|美睫|医美|皮肤管理|纤体|瘦身/.test(txt)) return '丽人美发';
  if (/亲子|儿童|乐园|游乐|蹦床|攀岩|水上乐园/.test(txt)) return '亲子';
  if (/影城|电影|观影|电玩|游戏|台球|保龄球|密室|棋牌|茶室|瑜伽|健身|普拉提|游泳|球馆|射箭|滑雪|桌游|剧本杀|网咖|电竞|陶艺|手工|DIY|猫咖|狗咖|娱乐/.test(txt)) return '休闲娱乐';
  if (/眼镜|配镜|镜片|镜架|验光|视力|口腔|牙科|洗牙|体检|摄影|写真|洗衣|干洗|宠物|维修|家政/.test(txt)) return '生活服务';
  if (raw === '到综') return '休闲娱乐';
  // 2) 餐饮细分：仅对到餐/美食/未标注分类的餐饮商品识别，到综绝不落入美食
  const dining = raw === '到餐' || raw === '' || /餐|美食|food/i.test(raw);
  if (dining) {
    if (/火锅|海底捞|小龙坎|呷哺/.test(txt)) return '火锅';
    if (/烧烤|烤肉|烤鱼|串/.test(txt)) return '烧烤';
    if (/自助/.test(txt)) return '自助餐';
    if (/奶茶|咖啡|拿铁|饮品|果茶|鲜奶|茶饮|喜茶|瑞幸|星巴克|蜜雪|霸王茶姬|奈雪|库迪|茶百道|古茗|沪上阿姨/.test(txt)) return '茶饮咖啡';
    return '美食';
  }
  return '生活服务';
}

function inferRideCat(p) {
  const raw = String((p && p.category) || '').trim();
  if (RIDE_CATS.indexOf(raw) >= 0) return raw;
  const txt = [p && p.title, p && p.brand, p && p.platform, p && p.category, (p && p.tags || []).join('')].filter(Boolean).join(' ');
  if (/充电/.test(txt)) return '充电';
  if (/加油|油券|中石化|中石油/.test(txt)) return '加油';
  return '打车';
}

/** 场景内商家类别（团购只按商家类别分，不按美团 / 抖音拆分类） */
function merchantCategory(p, sceneKey) {
  const key = sceneKey || (p && p.scene);
  if (key === 'groupbuy') return inferGroupbuyCat(p);
  if (key === 'ride') return inferRideCat(p);
  return (p && p.category) || '';
}

function categoriesFor(sceneKey) {
  if (sceneKey === 'groupbuy') return GROUPBUY_CATS.slice();
  if (sceneKey === 'ride') return RIDE_CATS.slice();
  return [];
}

/* ===== 首页频道分类（模仿美团首页的 5 个本地生活 / 消费分类；仍按平台分开展示，不合规混排） ===== */
const HOME_CATS = [
  { key: 'brand', name: '大牌推荐', icon: 'crown', desc: '肯德基 · 麦当劳 · 蜜雪 · 瑞幸等平价大牌，一个品牌一个窗口' },
  { key: 'food', name: '人气美食', icon: 'bowl', desc: '外卖套餐 + 奶茶咖啡 / 汉堡炸鸡 / 麻辣烫 / 火锅烧烤，平价优先' },
  { key: 'fun', name: '休闲玩乐', icon: 'film', desc: '电影通兑 · KTV · 密室桌游 · 台球 · 按摩足疗 · 学生友好价优先' },
  { key: 'trip', name: '周末出游', icon: 'hotel', desc: '青旅 / 平价民宿 / 经济酒店 · 学生票 · 乐园 / 博物馆 / 温泉，先近后划算' },
  { key: 'home', name: '居家好物', icon: 'bag', desc: '零食饮料 / 日化日用 / 平价服饰鞋包，京东 / 淘宝分平台浏览' }
];
/** 本地生活大牌白名单（只推荐到店/外卖/即时零售商品；匹配到统一品牌名，用于一个品牌一个窗口） */
const BIG_BRANDS = [
  { name: '肯德基', re: /肯德基|KFC/i },
  { name: '麦当劳', re: /麦当劳|麦咖啡|McCafé/i },
  { name: '海底捞', re: /海底捞/ },
  { name: '星巴克', re: /星巴克|Starbucks/i },
  { name: '瑞幸', re: /瑞幸|luckin/i },
  { name: '库迪', re: /库迪/ },
  { name: '必胜客', re: /必胜客/ },
  { name: '汉堡王', re: /汉堡王/ },
  { name: '霸王茶姬', re: /霸王茶姬/ },
  { name: '奈雪的茶', re: /奈雪的茶|奈雪/ },
  { name: '喜茶', re: /喜茶/ },
  { name: '蜜雪冰城', re: /蜜雪冰城|蜜雪/ },
  { name: '茶百道', re: /茶百道/ },
  { name: '古茗', re: /古茗/ },
  { name: '沪上阿姨', re: /沪上阿姨/ },
  { name: '塔斯汀', re: /塔斯汀/ },
  { name: '华莱士', re: /华莱士/ },
  { name: '正新鸡排', re: /正新鸡排|正新/ },
  { name: '德克士', re: /德克士/ },
  { name: '永和大王', re: /永和大王/ },
  { name: '杨国福', re: /杨国福/ },
  { name: '张亮麻辣烫', re: /张亮麻辣烫/ },
  { name: '绝味鸭脖', re: /绝味/ },
  { name: '周黑鸭', re: /周黑鸭/ },
  { name: '紫燕百味鸡', re: /紫燕/ },
  { name: '西贝', re: /西贝/ },
  { name: '呷哺', re: /呷哺/ },
  { name: '太二', re: /太二/ },
  { name: '木屋烧烤', re: /木屋烧烤/ },
  { name: '小龙坎', re: /小龙坎/ },
  { name: '外婆家', re: /外婆家/ },
  { name: '老乡鸡', re: /老乡鸡/ },
  { name: '吉野家', re: /吉野家/ },
  { name: '真功夫', re: /真功夫/ },
  { name: '牛约堡', re: /牛约堡/ },
  { name: '熊喵来了火锅', re: /熊喵来了/ },
  { name: 'CoCo都可', re: /CoCo都可|CoCo|都可/ },
  { name: '锅圈食汇', re: /锅圈食汇|锅圈/ },
  { name: '牛New寿喜烧', re: /牛New寿喜烧|牛New/i },
  { name: '达美乐比萨', re: /达美乐|Domino/i },
  { name: '喜姐炸串', re: /喜姐/ },
  { name: 'Tims天好咖啡', re: /Tims|天好咖啡/i },
  { name: '乐乐茶', re: /乐乐茶|LELECHA/i },
  { name: '茉莉奶白', re: /茉莉奶白/ },
  { name: '夸父炸串', re: /夸父/ },
  { name: '书亦烧仙草', re: /书亦/ },
  { name: '阿水大杯茶', re: /阿水/ },
  { name: '益禾堂', re: /益禾堂/ },
  { name: '1点点', re: /1点点|一点点/ }
];
/** 品牌知名度分层：1 一线头部连锁 → 2 全国知名连锁 → 3 区域/细分知名；首页大牌窗口按分层从大品牌到小品牌排列，同层级内按返现金豆（佣金）从高到低 */
const BRAND_TIER = {
  '星巴克': 1, '麦当劳': 1, '肯德基': 1, '瑞幸': 1, '蜜雪冰城': 1, '海底捞': 1, '必胜客': 1, '汉堡王': 1, '喜茶': 1, '奈雪的茶': 1, '霸王茶姬': 1,
  '华莱士': 2, '塔斯汀': 2, '库迪': 2, '茶百道': 2, '古茗': 2, '沪上阿姨': 2, '德克士': 2, '老乡鸡': 2, '西贝': 2, '呷哺': 2, '吉野家': 2, '真功夫': 2, '正新鸡排': 2, '永和大王': 2,
  '杨国福': 3, '张亮麻辣烫': 3, '绝味鸭脖': 3, '周黑鸭': 3, '紫燕百味鸡': 3, '太二': 3, '小龙坎': 3, '木屋烧烤': 3, '外婆家': 3,
  '牛约堡': 2, '熊喵来了火锅': 2, 'CoCo都可': 2, '锅圈食汇': 2, '牛New寿喜烧': 3,
  '达美乐比萨': 2, '喜姐炸串': 2, 'Tims天好咖啡': 2, '乐乐茶': 2, '茉莉奶白': 2, '夸父炸串': 2, '书亦烧仙草': 2,
  '阿水大杯茶': 3, '益禾堂': 2, '1点点': 2, '紫燕百味鸡': 2, '西贝': 2, '老乡鸡': 2, '张亮麻辣烫': 2, '杨国福': 2
};
function brandTier(name) { return BRAND_TIER[String(name || '')] || 3; }

// 大牌推荐只收本地生活（外卖/到店团购/即时零售），不混入电商、酒店、门票
const LOCAL_LIFE_SCENES = ['waimai', 'groupbuy', 'instant'];
// “全国可用”连锁券判定：可用城市数 ≥ 20（或可用门店数 ≥ 20）；缺失字段时按标题“全国/通用/通兑”兜底
const NATIONWIDE_MIN_CITIES = 20;
const NATIONWIDE_MIN_POIS = 20;
function isNationwideOffer(p) {
  if (!p) return false;
  const cities = Number(p.availablePoiCityNum) || 0;
  const pois = Number(p.availablePoiNum) || 0;
  if (cities > 0 || pois > 0) return cities >= NATIONWIDE_MIN_CITIES || pois >= NATIONWIDE_MIN_POIS;
  return /全国|通用|通兑/.test(String(p.title || ''));
}
/**
 * 价格不高于直接购买价：现金价必须 ≤ 原价；与原价持平也允许展示（用户可接受同价，只要不比平台原价贵）。
 */
function isFairPrice(p) {
  if (!p) return false;
  const price = Number(p.price);
  const orig = Number(p.origPrice);
  if (!(price > 0) || !(orig > 0)) return true;
  return price <= orig + 0.005;
}
/** 同一券去重：优先 spuKey，其次标题 + 价格（连锁品牌同一套餐会在多个门店重复出现） */
function dedupeOffers(list) {
  const seen = new Set();
  const out = [];
  (list || []).forEach(p => {
    const key = p.spuKey || (String(p.title || '') + '|' + Number(p.price || 0));
    if (seen.has(key)) return;
    seen.add(key);
    out.push(p);
  });
  return out;
}

/**
 * 完全同款去重（用于列表展示）：同平台 + 同门店/酒店/景点 + 同标题 + 同价格视为同一商品，
 * 避免同一景区/酒店因多条同步记录连续出现占满首屏（不同门店的同名套餐仍保留）。
 */
function dedupeOffersExact(list) {
  const indexByKey = new Map();
  const out = [];
  const hasDist = (p) => !!(p && p.distanceKm !== null && p.distanceKm !== undefined && Number.isFinite(Number(p.distanceKm)));
  (list || []).forEach(p => {
    if (!p) return;
    const key = [p.platform, p.hotelName || p.storeName || p.shopName || '', String(p.title || '').trim(), Number(p.price || 0)].join('|');
    if (indexByKey.has(key)) {
      // 同款重复时优先保留带真实距离的附近商品，避免城市商品顶掉附近商品导致附近排序失效
      const idx = indexByKey.get(key);
      if (!hasDist(out[idx]) && hasDist(p)) out[idx] = p;
      return;
    }
    indexByKey.set(key, out.length);
    out.push(p);
  });
  return out;
}
const FUN_CATS = ['休闲娱乐', '按摩足疗', '丽人美发', '亲子', 'KTV'];
const FOOD_CATS = ['美食', '火锅', '烧烤', '自助餐', '茶饮咖啡'];
// 首页一次仅展示一个已接入的 CPS 平台，不与其它平台混放
const HOME_PLATFORMS = ['美团', '淘宝闪购', '京东', '淘宝'];

function homeCategories() { return HOME_CATS.slice(); }

/** 识别本地生活大牌的统一品牌名：优先品牌字段与门店名，仅在没有品牌/门店信息时才看标题，避免“送瑞幸足道”这类误判 */
function bigBrandOf(p) {
  if (!p) return '';
  const fields = [p.brand, p.storeName];
  if (!fields[0] && !fields[1]) fields.push(p.title);
  for (let i = 0; i < fields.length; i++) {
    const s = String(fields[i] || '');
    if (!s) continue;
    for (let j = 0; j < BIG_BRANDS.length; j++) {
      if (BIG_BRANDS[j].re.test(s)) return BIG_BRANDS[j].name;
    }
  }
  return '';
}

/** 大牌窗口头像 emoji（品牌专属图标，前端无图时使用） */
const BRAND_EMOJI = {
  '海底捞': '🍲', '肯德基': '🍗', '麦当劳': '🍔', '汉堡王': '🍔', '塔斯汀': '🍔', '华莱士': '🍔',
  '星巴克': '☕', '瑞幸': '☕', '库迪': '☕', '必胜客': '🍕', '霸王茶姬': '🧋', '奈雪的茶': '🧋',
  '喜茶': '🧋', '蜜雪冰城': '🍦', '茶百道': '🧋', '古茗': '🧋', '沪上阿姨': '🧋',
  '西贝': '🍜', '呷哺': '🍲', '太二': '🐟', '木屋烧烤': '🍢', '小龙坎': '🍲', '外婆家': '🍚', '老乡鸡': '🍚', '吉野家': '🍱', '真功夫': '🍱',
  '正新鸡排': '🍗', '德克士': '🍗', '永和大王': '🍜', '杨国福': '🍜', '张亮麻辣烫': '🍜', '绝味鸭脖': '🦆', '周黑鸭': '🦆', '紫燕百味鸡': '🍗'
};

/** 佣金排序分：优先用预计返现金豆（与净佣金成正比），未登录/本地示例回退内部佣金分 */
function beansScore(p) {
  if (!p) return 0;
  const b = Number(p.estimateBeans || 0) || Number(p.shareEstimateBeans || 0) || Number(p.sharePreviewBeans || 0);
  if (b > 0) return b;
  return commissionScore(p);
}

// ===== 消费心理学到手价区间：用户“无痛下单”的价格带（不是越便宜越好，也不是佣金越高越好） =====
const PSY_SNACK_CATS = ['休闲食品', '食品', '食品饮料', '水饮冲调', '生鲜', '粮油调味'];
const PSY_DAILY_CATS = ['家庭清洁/纸品', '个人护理', '家居', '厨具', '生活日用', '居家布艺', '厨房卫浴', '收纳用品', '床上用品', '医疗保健', '家用电器', '家居饰品', '灯饰照明', '家具', '家纺'];
const PSY_HOME_CATS = ['家居', '家庭清洁/纸品', '家用电器', '厨具', '居家布艺', '厨房卫浴', '收纳用品', '床上用品', '家居饰品', '家纺', '家具', '灯饰照明', '生活日用'];
const PSY_BANDS = {
  waimai: [10, 32],             // 一人食/工作餐心理价：券后 10~32 元
  instant: [15, 60],            // 即时零售：应急日用 15~60 元
  ec_snack: [9.9, 39.9],        // 零食：9.9/19.9/29.9 冲动消费带
  ec_daily: [9.9, 45],          // 日用品：9.9~45 无痛囤货带
  ec_home: [9.9, 59.9],         // 居家生活：9.9~59.9
  ec_default: [15, 79],         // 其他电商：平价好物 15~79
  groupbuy_drink: [6, 28],      // 茶饮咖啡：学生/年轻上班族日常 6~28 元
  groupbuy_hotpot: [39, 139],   // 火锅烧烤：朋友小聚 39~139 元
  groupbuy_food: [12, 69],      // 正餐/快餐/小吃：12~69 元
  groupbuy_fun: [19.9, 129],    // 休闲玩乐（KTV/密室/台球/按摩等）：20~129 元
  groupbuy_default: [15, 99],
  hotel: [50, 180],             // 公寓式酒店/青旅/经济连锁/平价民宿：50~180 元（中低带），200+ 中高、300+ 高价后置
  ticket: [20, 150],            // 学生/年轻客群门票：20~150 元，高价套票后置
  default: [15, 79]
};

/** 本地附近场景：默认排序同时考虑“距离近 + 价格中低合适” */
const NEAR_SCENES = ['waimai', 'instant', 'groupbuy', 'hotel', 'ticket'];

function parseRating(p) {
  const m = String((p && p.rating) || '').match(/[\d.]+/);
  const n = m ? parseFloat(m[0]) : 0;
  return Number.isFinite(n) ? n : 0;
}

/**
 * 年轻用户（学生 / 刚上班）到手价分层：
 * 0 = 平价划算区间（价格 ≤ 心理价上限，含低于价格带的超值低价，优先展示，内部再按价格从低到高）；
 * 2 = 略高；3 = 高价；4 = 明显超出消费能力的高价。
 * 高价即使离得近或返利高，也排在平价之后，刷着刷着再出现。
 */
function youthPriceTier(p) {
  const price = Number(p && p.price);
  if (!Number.isFinite(price) || price <= 0) return 4;
  const band = priceBandFor(p);
  const high = band[1];
  if (price <= high) return 0;
  if (price <= high * 1.5) return 2;
  if (price <= high * 2.5) return 3;
  return 4;
}

/**
 * 距离分层（用户定位后）：先看 3 公里内，看完再逐步扩展更大范围：
 * 0 = 3 公里以内（首要推荐）；1 = 3~6 公里；2 = 6~10 公里；3 = 10 公里以上；4 = 无距离（同城目录其余商品，最后）。
 * 3 公里内不再按 1 公里硬切层，避免“0.9 公里的高价酒店压过 1.1 公里的中低价好店”。
 */
function distanceTierFor(p) {
  const raw = p ? p.distanceKm : null;
  if (raw === null || raw === undefined || raw === '') return 4;
  const d = Number(raw);
  if (!Number.isFinite(d)) return 4;
  if (d <= LOCAL_NEAR_KM) return 0;
  if (d <= 6) return 1;
  if (d <= 10) return 2;
  return 3;
}

/**
 * 年轻客群兴趣分（仅本地生活/门票）：
 * 爱吃：奶茶咖啡、汉堡炸鸡、麻辣烫米线、烧烤火锅、甜品小吃；
 * 爱玩：KTV、密室桌游、台球电竞、电影、按摩足疗、乐园/动物园/博物馆/温泉/夜游；
 * 住宿：青旅、平价民宿、经济型连锁优先，高星奢华酒店降权；
 * 用于“同距离、同价格带”内的次序，不会把高价商品提到前面。
 */
function interestScore(p) {
  if (!p) return 0;
  const scene = p.scene;
  const txt = [p.title, p.brand, p.storeName, p.hotelName, p.category, p.spec, p.pkgSpec, (p.tags || []).join(' ')].filter(Boolean).join(' ');
  let s = 0;
  if (scene === 'groupbuy') {
    const cat = inferGroupbuyCat(p);
    const map = { '茶饮咖啡': 6, '美食': 5, '烧烤': 5, '火锅': 5, 'KTV': 5, '休闲娱乐': 5, '按摩足疗': 3, '丽人美发': 3, '亲子': 3, '自助餐': 2, '生活服务': 2 };
    s = map[cat] || 2;
    if (/学生|校园|单人|一人|小份|特惠|秒杀|爆款|新品|双人|闺蜜|情侣|生日|夜宵|小吃/.test(txt)) s += 2;
    if (/奶茶|咖啡|柠檬茶|果茶|冰淇淋|甜品|炸鸡|汉堡|披萨|麻辣烫|米线|烤串|烧烤|火锅|桌游|剧本杀|密室|台球|电竞|网咖/.test(txt)) s += 1;
  } else if (scene === 'ticket') {
    if (/学生票|学生|青春|特惠|半价|早鸟|夜场|1元|9\.9|19\.9|29\.9/.test(txt)) s += 5;
    if (/乐园|水世界|水上乐园|动物园|博物馆|科技馆|海洋馆|游船|夜游|温泉|漂流|滑雪|蹦床|攀岩|欢乐谷|方特/.test(txt)) s += 4;
    if (/公园|古镇|老街|寺|湖|山/.test(txt)) s += 2;
  } else if (scene === 'hotel') {
    if (/青年旅舍|青旅|青年|民宿|客栈/.test(txt)) s += 5;
    if (/如家|汉庭|7天|锦江之星|城市便捷|格林豪泰|尚客优|华驿|速8|布丁|怡莱|99旅馆|莫泰|云栖|轻住|驿居/.test(txt)) s += 4;
    if (/钟点房|单晚|1晚|特惠|学生|周末不加价|可拆分/.test(txt)) s += 2;
    if (/洲际|华尔道夫|香格里拉|朗廷|丽思|万豪|希尔顿|凯悦|四季|瑰丽|悦榕庄|安缦|凯宾斯基|威斯汀/.test(txt)) s -= 5;
  } else if (scene === 'waimai') {
    const cat = wmCategoryOf(p);
    const map = { '奶茶饮品': 6, '汉堡快餐': 5, '炸鸡披萨': 5, '麻辣烫米线': 5, '正餐美食': 4, '甜品烘焙': 4, '水果生鲜': 3, '早餐': 2, '超市便利': 2 };
    s = map[cat] || 2;
    if (/单人|一人|特惠|秒杀|套餐|爆款|新品|双人|闺蜜/.test(txt)) s += 1;
  } else if (scene === 'instant') {
    if (/零食|饮料|纸巾|日用|洗漱|面膜|应急/.test(txt)) s += 3;
    if (/单件|特惠|折扣|满减/.test(txt)) s += 1;
  }
  return s;
}

function priceBandFor(p) {
  if (!p) return PSY_BANDS.default;
  const scene = p.scene;
  if (scene === 'waimai') return PSY_BANDS.waimai;
  if (scene === 'instant') return PSY_BANDS.instant;
  if (scene === 'hotel') return PSY_BANDS.hotel;
  if (scene === 'ticket') return PSY_BANDS.ticket;
  if (scene === 'ec') {
    const c = String(p.category || '').trim();
    if (PSY_DAILY_CATS.indexOf(c) >= 0) return PSY_BANDS.ec_daily;
    if (PSY_SNACK_CATS.indexOf(c) >= 0) return PSY_BANDS.ec_snack;
    if (PSY_HOME_CATS.indexOf(c) >= 0) return PSY_BANDS.ec_home;
    return PSY_BANDS.ec_default;
  }
  if (scene === 'groupbuy') {
    const cat = inferGroupbuyCat(p);
    if (cat === '茶饮咖啡') return PSY_BANDS.groupbuy_drink;
    if (cat === '火锅' || cat === '烧烤' || cat === '自助餐') return PSY_BANDS.groupbuy_hotpot;
    if (cat === '美食') return PSY_BANDS.groupbuy_food;
    if (['休闲娱乐', '按摩足疗', '丽人美发', '亲子', 'KTV', '生活服务'].indexOf(cat) >= 0) return PSY_BANDS.groupbuy_fun;
    return PSY_BANDS.groupbuy_default;
  }
  return PSY_BANDS.default;
}

/**
 * 心理价格接受度分层（兼容旧调用）：3=平价划算（含超值低价）；1=略高于价格带；0=高价。
 */
function priceAcceptance(p) {
  const tier = youthPriceTier(p);
  if (tier === 0) return 3;
  if (tier === 2) return 1;
  return 0;
}

/**
 * “性价比”价格分层（推荐列表默认展示顺序，兼顾实惠与品质感，避免平台显得廉价）：
 * 0 = 中低：落在场景目标价带内（优先推荐，体面又不贵）；
 * 1 = 低：低于目标价带（亲民实惠，排在适中带之后，避免一屏全是超低价）；
 * 2 = 中：略高于目标价带上限（≤1.25 倍）；
 * 3 = 中高：1.25~1.6 倍上限；
 * 4 = 高：超过 1.6 倍上限（高价商品靠后，用户看完实惠好店后再展示）。
 */
function mediumLowPriceTier(p) {
  const v = Number(p && p.price);
  if (!Number.isFinite(v) || v <= 0) return 4;
  const band = priceBandFor(p);
  const low = Number(band[0]) || 0;
  const high = Number(band[1]) || 0;
  if (!high) return 4;
  if (v >= low && v <= high) return 0;
  if (v < low) return 1;
  if (v <= high * 1.25) return 2;
  if (v <= high * 1.6) return 3;
  return 4;
}

/* ===== 本地生活统一排序（团购 / 外卖 / 闪购 / 酒店 / 景点等所有本地列表复用） =====
 * 规则：
 * 1) 本地城市商品优先于周边兜底商品；
 * 2) 当地销量高优先：按商品 sold 从高到低；
 * 3) 销量相同时按用户习惯：reco.history 点击记录 + prefs 本机口味偏好；
 * 4) 再按活动/价格档/距离/评分排序，同层用可注入 seed 的稳定打散，页面内顺序稳定不乱闪；
 * 5) 电商列表（scene=ec）不套用本地排序。
 */
const LOCAL_SORT_SCENES = ['waimai', 'instant', 'groupbuy', 'hotel', 'ticket', 'ride'];
const LOCAL_NEAR_KM = 3;
const LOCAL_PREFER_PRICE_MIN = 60;
const LOCAL_PREFER_PRICE_MAX = 120;
const HABIT_HISTORY_KEY = 'cps_mp_click_history_v2';
let localSortSeed = 0;
let habitHistCache = null;
let habitHistCacheAt = 0;

function setLocalSortSeed(seed) { localSortSeed = Number(seed) || 0; }
function localDaySeed() {
  const d = new Date();
  return (Number(d.getFullYear()) * 10000) + ((Number(d.getMonth()) + 1) * 100) + Number(d.getDate());
}
function effectiveLocalSeed(seed) {
  if (seed !== undefined && seed !== null && seed !== '') return seed;
  return localSortSeed || localDaySeed();
}
function hashToUint(str) {
  let h = 2166136261;
  const s = String(str || '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}
function stableShuffle(seed, key) {
  return (hashToUint(String(seed) + '|' + String(key || '')) % 100000) / 100000;
}
function readHabitHistory() {
  const now = Date.now();
  if (habitHistCache && now - habitHistCacheAt < 1500) return habitHistCache;
  let arr = [];
  try {
    const raw = wx.getStorageSync(HABIT_HISTORY_KEY);
    if (Array.isArray(raw)) arr = raw;
  } catch (e) { arr = []; }
  habitHistCache = arr;
  habitHistCacheAt = now;
  return arr;
}
/** 用户点击习惯 + 本机口味偏好分（只读本机记录，不改变平台隔离/GMV 规则） */
function habitScoreOf(p, hist) {
  if (!p) return 0;
  const list = hist || readHabitHistory();
  const now = Date.now();
  const pm = p.scene === 'groupbuy' ? merchantCategory(p, 'groupbuy') : '';
  let score = 0;
  (list || []).forEach(h => {
    if (!h) return;
    const days = Math.max(0, (now - Number(h.ts || 0)) / 86400000);
    const w = Math.max(0.15, Math.exp(-days / 12)) * Math.min(3, Number(h.count) || 1);
    if (h.id && h.id === p.id && h.platform === p.platform) { score += 60 * w; return; }
    if (h.merchantCategory && pm && h.merchantCategory === pm) score += 16 * w;
    if (h.brand && p.brand && h.brand === p.brand) score += 18 * w;
    if (h.storeId && p.storeId && h.storeId === p.storeId) score += 14 * w;
    if (h.category && p.category && h.category === p.category) score += 12 * w;
    if (Array.isArray(h.tags) && Array.isArray(p.tags)) {
      let overlap = 0;
      h.tags.forEach(t => { if (p.tags.indexOf(t) >= 0) overlap += 1; });
      score += overlap * 4 * w;
    }
  });
  return score + prefs.score(p);
}
/** 本地场景“中等偏低价格优先”分层（保留旧导出名兼容） */
function localPriceTier(p) {
  return mediumLowPriceTier(p);
}

/** 酒店同店多房型聚合：同一家酒店只展示一个“体面不贵”的代表房型，避免同店多个套餐霸屏、高价房型排前 */
function isHourlyHotelPkg(p) {
  const text = [p && p.title, p && p.roomName, p && p.roomSpec, p && p.spec, p && p.pkgSpec].filter(Boolean).join(' ');
  return /钟点房|小时房|午休|休息|2小时|3小时|4小时|5小时/.test(text);
}
function pickHotelRepresentative(pkgs) {
  const rows = (pkgs || []).map((p, i) => ({
    p, i,
    hourly: isHourlyHotelPkg(p) ? 1 : 0,
    pt: mediumLowPriceTier(p),
    price: Number(p && p.price) || 0
  }));
  rows.sort((a, b) => (a.hourly - b.hourly) || (a.pt - b.pt) || (a.price - b.price) || (a.i - b.i));
  return rows.length ? rows[0].p : null;
}
function groupHotelStores(list) {
  const map = new Map();
  const order = [];
  (list || []).forEach((p) => {
    if (!p) return;
    const k = String(p.storeId || p.storeName || p.hotelName || p.brand || p.id || '');
    if (!map.has(k)) { map.set(k, []); order.push(k); }
    map.get(k).push(p);
  });
  return order.map((k) => {
    const pkgs = map.get(k) || [];
    const rep = pickHotelRepresentative(pkgs);
    if (!rep) return null;
    return Object.assign({}, rep, { _pkgCount: pkgs.length });
  }).filter(Boolean);
}
/** 销量分档（避免单个超高销量商品长期霸榜，同档内再比价格带/评分） */
function soldTierOf(p) {
  const n = soldNumber(p && p.sold);
  if (n >= 5000) return 0;
  if (n >= 1000) return 1;
  if (n >= 300) return 2;
  if (n >= 100) return 3;
  if (n >= 30) return 4;
  if (n >= 10) return 5;
  if (n > 0) return 6;
  return 7;
}
function buildLocalSortRow(p, i, seed, hist) {
  const habit = habitScoreOf(p, hist);
  const key = (p && (p.id || p.sid || p.storeId || p.title || p.name)) + '|' + (p && (p.scene || '')) + '|' + (p && (p.platform || ''));
  const pr = (p && p.promo && typeof p.promo === 'object') ? p.promo : null;
  const rawDist = p && p.distanceKm;
  const distNum = (rawDist === null || rawDist === undefined || rawDist === '') ? NaN : Number(rawDist);
  const hasDist = Number.isFinite(distNum) && distNum >= 0;
  // 闪购以超市便利 / 生鲜日用为主：药品单独靠后，避免闪购列表被药品占满
  const instMed = (p && p.scene === 'instant' && instantCategoryOf(p) === '买药') ? 1 : 0;
  return {
    p, i,
    sc: (p && p.scene) || '',
    // 本地城市商品优先于周边兜底商品
    fb: p && p.recommendation ? 1 : 0,
    med: instMed,
    // 定位后先 3 公里内，再 3~6km、6~10km，最后同城无距离商品
    dt: distanceTierFor(p),
    dist: hasDist ? distNum : 1e9,
    // 性价比价格带：中低 → 低 → 中 → 中高 → 高
    pt: mediumLowPriceTier(p),
    // 销量分档（景点门票首排序，其它场景作为同价带内排序）
    st: soldTierOf(p),
    // 佣金（预计返现金豆）高的优先（仅同层排序，不压过距离/价格带/评分）
    comm: beansScore(p),
    // 活动优先：同价格带/同评分档内把有券/补贴/活动标签的商品排前
    pm: pr ? (Number(pr.tier) || 0) : 0,
    pmS: pr ? (Number(pr.score) || 0) : 0,
    hb: habit >= 40 ? 0 : (habit >= 12 ? 1 : 2),
    habit,
    jitter: stableShuffle(seed, key),
    it: interestScore(p),
    rt: parseRating(p),
    sold: soldNumber(p && p.sold)
  };
}
function cmpLocalRow(a, b) {
  const base = (a.fb - b.fb) || (a.med - b.med);
  if (base !== 0) return base;
  // 景点门票：本市内优先推荐销量高的（销量分档 → 中低价带 → 评分 → 距离 → 活动/佣金）
  if (a.sc === 'ticket' && b.sc === 'ticket') {
    return (a.st - b.st)
      || (a.pt - b.pt)
      || (b.rt - a.rt)
      || (a.dt - b.dt)
      || (b.pm - a.pm)
      || (b.pmS - a.pmS)
      || (b.comm - a.comm)
      || (a.dist - b.dist)
      || (b.it - a.it)
      || (a.hb - b.hb)
      || (b.habit - a.habit)
      || (a.jitter - b.jitter)
      || (a.i - b.i);
  }
  // 外卖/团购/闪购/酒店：附近3公里优先 → 同距离层内 中低→低→中→中高→高 → 评分/销量/活动/佣金
  return (a.dt - b.dt)
    || (a.pt - b.pt)
    || (b.rt - a.rt)
    || (a.st - b.st)
    || (b.pm - a.pm)
    || (b.pmS - a.pmS)
    || (b.comm - a.comm)
    || (a.dist - b.dist)
    || (b.sold - a.sold)
    || (b.it - a.it)
    || (a.hb - b.hb)
    || (b.habit - a.habit)
    || (a.jitter - b.jitter)
    || (a.i - b.i);
}
/**
 * 本地生活列表统一排序函数（所有本地场景复用）
 * @param {Array} list 商品 / 门店代理对象
 * @param {{seed?:number|string, hist?:Array}} opts seed 可注入，同一页面稳定；不传用全局 seed 或当日 seed
 */
function sortLocalList(list, opts) {
  const o = opts || {};
  const seed = effectiveLocalSeed(o.seed);
  const hist = o.hist || readHabitHistory();
  const rows = (list || []).map((p, i) => buildLocalSortRow(p, i, seed, hist));
  rows.sort(cmpLocalRow);
  return rows.map(x => x.p);
}
/** 外卖 / 闪购门店复用同一本地排序：用门店代理对象喂给 sortLocalList 后还原门店 */
function sortLocalStores(stores, opts) {
  const o = opts || {};
  const seed = effectiveLocalSeed(o.seed);
  const hist = o.hist || readHabitHistory();
  const rows = (stores || []).map((s, i) => {
    const first = (s && s.pkgs && s.pkgs[0]) || {};
    const pkgList = (s && (s.allPkgs || s.pkgs)) || [];
    let repPrice = Number(s.minPrice) || Number(first.price) || 0;
    const preferBand = priceBandFor(Object.assign({}, first, { scene: o.scene || first.scene || 'waimai', title: first.title || s.name || '' }));
    for (let k = 0; k < pkgList.length; k++) {
      const v = Number(pkgList[k] && pkgList[k].price);
      if (v >= preferBand[0] && v <= preferBand[1]) { repPrice = v; break; }
    }
    const proxy = {
      id: s.sid || s.storeId || s.name || ('store_' + i),
      scene: o.scene || first.scene || 'waimai',
      platform: first.platform || '',
      title: first.title || s.name || '',
      brand: first.brand || s.name || '',
      storeName: s.name || first.storeName || '',
      storeId: s.sid || first.storeId || '',
      category: s.cat || first.category || '',
      price: repPrice,
      origPrice: Number(first.origPrice) || 0,
      distanceKm: s.distanceKm,
      rating: s.rating,
      sold: s.sold,
      tags: []
    };
    return { p: proxy, i, raw: s, row: buildLocalSortRow(proxy, i, seed, hist) };
  });
  rows.sort((a, b) => cmpLocalRow(a.row, b.row));
  return rows.map(x => x.raw);
}

/**
 * 综合排序：
 * 1) 本地生活（外卖/团购/闪购/酒店/门票）：统一走 sortLocalList（本地城市优先 → 当地销量高优先 → 用户习惯 → 活动/价格/距离）；
 * 2) 非本地场景（电商等）：中低合适价格带优先 → 用户偏好 → 兴趣/返利/销量，不套用本地排序；
 * 3) 返利（金豆）只做同层级的加分，不再压过销量、价格档与个人偏好。
 */
function rankByValue(list, opts) {
  const arr = list || [];
  if (!arr.length) return [];
  if (arr.every(p => p && NEAR_SCENES.indexOf(p.scene) >= 0)) return sortLocalList(arr, opts);
  const o = opts || {};
  const seed = effectiveLocalSeed(o.seed);
  const hist = o.hist || readHabitHistory();
  const rows = arr.map((p, i) => {
    const scene = (p && p.scene) || '';
    const local = NEAR_SCENES.indexOf(scene) >= 0;
    const price = Number(p && p.price) || 0;
    const b = beansScore(p);
    const rate = price > 0 ? b / price : 0;
    if (local) {
      const lr = buildLocalSortRow(p, i, seed, hist);
      return { p, i, local, scene, lr, dt: lr.dt, pt: lr.pt, pref: prefs.score(p), price, it: lr.it, rt: lr.rt, sold: lr.sold, b, rate };
    }
    const pr = (p && p.promo && typeof p.promo === 'object') ? p.promo : null;
    return {
      p, i, local, scene, lr: null,
      pm: pr ? (Number(pr.tier) || 0) : 0,
      pmS: pr ? (Number(pr.score) || 0) : 0,
      pt: youthPriceTier(p), dt: 9,
      pref: prefs.score(p), price,
      it: 0, rt: parseRating(p), sold: soldNumber(p && p.sold), b, rate
    };
  });
  rows.sort((a, b) => {
    if (a.local && b.local) return cmpLocalRow(a.lr, b.lr);
    if (a.local !== b.local) {
      if (a.dt !== b.dt) return a.dt - b.dt;
      return a.local ? -1 : 1;
    }
    // 电商等商品：活动商品优先（同层净佣金高者在前），再按价格带/偏好/返利/销量
    return (b.pm - a.pm) || (b.pmS - a.pmS) || (a.pt - b.pt) || (b.pref - a.pref) || (b.it - a.it) || (b.b - a.b) || (b.rate - a.rate) || (a.i - b.i);
  });
  return rows.map(x => x.p);
}

/** 搜索结果按从近到远排序：有距离信息的在前按距离升序，无距离信息的保持原顺序排后 */
function sortByDistance(list) {
  return (list || []).map((p, i) => {
    const d = Number(p && p.distanceKm);
    const has = !!(p && p.distanceKm !== undefined && p.distanceKm !== null && Number.isFinite(d));
    return { p, i, d: has ? d : Infinity, has };
  }).sort((a, b) => {
    if (a.has && b.has && a.d !== b.d) return a.d - b.d;
    if (a.has !== b.has) return a.has ? -1 : 1;
    return a.i - b.i;
  }).map(x => x.p);
}

/** 按佣金从高到低排序（同佣金保持原顺序；保留用于特殊场景，如按品牌内最高佣金展示） */
function rankByBeans(list) {
  return (list || []).map((p, i) => ({ p, i, s: beansScore(p) }))
    .sort((a, b) => (b.s - a.s) || (a.i - b.i))
    .map(x => x.p);
}

/** 首屏优先展示不同门店/景点各一个代表，其余同店商品保持原顺序排在后面（用于景点市区销量排序，不改变销量优先顺序） */
function frontloadDistinctStores(list, keyOf) {
  const getKey = keyOf || (p => p.storeId || p.storeName || p.hotelName || p.brand || p.id);
  const seen = new Set();
  const first = [];
  const rest = [];
  (list || []).forEach((p) => {
    if (!p) return;
    const k = String(getKey(p) || '');
    if (!seen.has(k)) { seen.add(k); first.push(p); } else { rest.push(p); }
  });
  return first.concat(rest);
}
function diversifyFlat(list, keyOf) {
  const getKey = keyOf || (p => p.storeId || p.storeName || p.brand || p.id);
  const groups = new Map();
  const order = [];
  (list || []).forEach(p => {
    const k = getKey(p) || p.id;
    if (!groups.has(k)) { groups.set(k, []); order.push(k); }
    groups.get(k).push(p);
  });
  const out = [];
  let round = 0;
  let left = true;
  while (left) {
    left = false;
    for (let i = 0; i < order.length; i++) {
      const g = groups.get(order[i]);
      if (round < g.length) {
        out.push(g[round]);
        if (round + 1 < g.length) left = true;
      }
    }
    round += 1;
  }
  return out;
}

/**
 * 门店/店铺多样化：按门店分组后轮流取，避免同一家店连续占满半页（保留全部商品，不丢项）。
 * 本地生活列表先在各自距离圈（3.5km内 / 3.5~10km / 10km外 / 无距离）内做门店轮流，
 * 不跨距离圈穿插，避免 5km 外的店被提前到 3.5km 内的店前面。
 */
function diversifyByStore(list, keyOf) {
  const arr = list || [];
  const hasLocal = arr.some(p => p && NEAR_SCENES.indexOf(p.scene) >= 0);
  if (!hasLocal) return diversifyFlat(arr, keyOf);
  const buckets = [[], [], [], [], []];
  arr.forEach(p => {
    const local = p && NEAR_SCENES.indexOf(p.scene) >= 0;
    const dt = local ? distanceTierFor(p) : 1;
    buckets[dt].push(p);
  });
  return buckets.reduce((out, b) => out.concat(diversifyFlat(b, keyOf)), []);
}

function inHomeCategory(p, catKey) {
  if (!p) return false;
  if (catKey === 'brand') {
    // 本地生活连锁大牌：既包含全国通用连锁券，也包含用户附近门店的大牌套餐（定位后优先展示附近门店，不再把门店券过滤掉）
    if (LOCAL_LIFE_SCENES.indexOf(p.scene) < 0) return false;
    if (!bigBrandOf(p)) return false;
    return isFairPrice(p);
  }
  if (catKey === 'food') {
    if (p.scene === 'waimai') return true;
    if (p.scene === 'groupbuy') return FOOD_CATS.indexOf(merchantCategory(p, 'groupbuy')) >= 0;
    return false;
  }
  if (catKey === 'fun') {
    if (p.scene === 'movie') return true;
    if (p.scene === 'groupbuy') return FUN_CATS.indexOf(merchantCategory(p, 'groupbuy')) >= 0;
    return false;
  }
  if (catKey === 'trip') return p.scene === 'hotel' || p.scene === 'ticket';
  if (catKey === 'home') return p.scene === 'ec';
  return false;
}

/** 首页分类商品池：按分类匹配，平台维度由页面再按单平台筛选（不混放、不比较）；统一高佣金优先 */
function homeFeed(catKey) {
  let list = state.products.filter(p => HOME_PLATFORMS.indexOf(p.platform) >= 0 && inHomeCategory(p, catKey));
  if (catKey === 'brand') {
    // 大牌保留门店维度（同一套餐不同门店均有最近距离），仅去除完全同店同价重复
    list = dedupeOffersExact(list);
  } else {
    // 本地生活 / 电商同样只展示不高于直接购买价（含返现后更低）的商品
    list = dedupeOffersExact(list.filter(isFairPrice));
  }
  return rankByValue(list);
}

/** 大牌品牌窗口：一个品牌一个窗口；定位后优先展示附近有门店的大牌（按最近门店距离分层），再按品牌知名度与返现金豆排序 */
function homeBrands(platform, opts) {
  const o = opts || {};
  const map = new Map();
  homeFeed('brand').forEach(p => {
    if (platform && p.platform !== platform) return;
    const brand = bigBrandOf(p);
    if (!brand) return;
    let st = map.get(brand);
    if (!st) {
      st = {
        name: brand, count: 0, bestScore: 0, bestBeans: 0, beansText: '', cover: '',
        emoji: BRAND_EMOJI[brand] || '🍽️', bg: p.bg || 'linear-gradient(140deg,#FFF4E5,#FFE7CC)',
        sampleTitle: p.title || '', cityCount: 0, poiCount: 0,
        nearestKm: null, nearestStore: '', nearbyCount: 0
      };
      map.set(brand, st);
    }
    st.count += 1;
    // 附近门店距离：取该品牌所有附近商品中的最近距离，用于「附近大牌」排序与卡片展示
    if (p.distanceKm !== null && p.distanceKm !== undefined && Number.isFinite(Number(p.distanceKm))) {
      const d = Number(p.distanceKm);
      st.nearbyCount += 1;
      if (st.nearestKm === null || d < st.nearestKm) {
        st.nearestKm = d;
        st.nearestStore = p.storeName || p.shopName || st.nearestStore || '';
      }
    }
    // 品牌排序同样看“接受区间内的返利”：超出消费区间的高价高佣套餐降权
    const accept = priceAcceptance(p);
    const score = beansScore(p) * (accept >= 2 ? 1 : (accept === 1 ? 0.45 : 0.2));
    if (score > st.bestScore) {
      st.bestScore = score;
      st.bestBeans = Number(p.estimateBeans) || 0;
      st.beansText = st.bestBeans > 0 ? ('最高返 ' + st.bestBeans + ' 金豆') : '';
      st.emoji = BRAND_EMOJI[brand] || st.emoji;
      st.bg = p.bg || st.bg;
      st.sampleTitle = p.title || st.sampleTitle;
      st.cityCount = Math.max(st.cityCount, Number(p.availablePoiCityNum) || 0);
      st.poiCount = Math.max(st.poiCount, Number(p.availablePoiNum) || 0);
    }
    if (!st.cover && p.imageUrl) st.cover = p.imageUrl;
  });
  const nearTierOf = (km) => {
    if (km === null || km === undefined) return 9;
    if (km <= 1) return 0;
    if (km <= 3) return 1;
    if (km <= 5) return 2;
    if (km <= 10) return 3;
    return 4;
  };
  const list = Array.from(map.values()).filter(s => !!brandLogoOf(s.name));
  // 定位后（存在带距离的附近商品）：附近有门店的大牌优先，按最近距离分层排序；未定位商品排在后面仍可浏览
  const hasNearby = list.some(s => s.nearestKm !== null);
  list.sort((a, b) => {
    if (hasNearby && o.skipNearby !== true) {
      const na = nearTierOf(a.nearestKm); const nb = nearTierOf(b.nearestKm);
      if (na !== nb) return na - nb;
    }
    return (brandTier(a.name) - brandTier(b.name)) || (b.bestScore - a.bestScore) || (b.count - a.count) || a.name.localeCompare(b.name, 'zh-CN');
  });
  return list.map(s => ({
    name: s.name, count: s.count, bestBeans: s.bestBeans, beansText: s.beansText, cover: s.cover, emoji: s.emoji, bg: s.bg,
    logo: brandLogoOf(s.name),
    tier: brandTier(s.name), sampleTitle: s.sampleTitle, cityCount: s.cityCount, poiCount: s.poiCount,
    dealLabel: brandDealOf(s.name) ? '官方点餐' : '',
    nearestKm: s.nearestKm, nearestStore: s.nearestStore, nearby: s.nearestKm !== null,
    nearestKmText: s.nearestKm !== null ? ('距您 ' + (s.nearestKm < 1 ? Math.max(0.1, Math.round(s.nearestKm * 10) / 10) + 'km' : Math.round(s.nearestKm) + 'km')) : '',
    rangeText: s.cityCount >= NATIONWIDE_MIN_CITIES ? ('全国 ' + s.cityCount + ' 城可用') : (s.poiCount > 0 ? ('可用门店 ' + s.poiCount + ' 家') : '')
  })).slice(0, 60);
}

/** 首页可展示的单一平台列表（仅含已接入且首页有商品的平台） */
function homePlatforms() {
  return HOME_PLATFORMS.filter(pl => state.products.some(p => p.platform === pl && isFairPrice(p) && HOME_CATS.some(c => inHomeCategory(p, c.key))));
}

/* ===== 外卖：美团风格门店分组与分类（按标题 / 规格 / 门店关键词归类，不依赖接口缺失的菜品分类字段） ===== */
const WM_CATS = ['全部', '奶茶饮品', '汉堡快餐', '炸鸡披萨', '麻辣烫米线', '正餐美食', '早餐', '甜品烘焙', '超市便利', '买药', '水果生鲜', '其他'];
const WM_CAT_RULES = [
  ['奶茶饮品', /奶茶|咖啡|饮品|果茶|柠檬茶|茶饮|茶瀑布|星巴克|瑞幸|库迪|蜜雪|喜茶|奈雪|古茗|茶百道|霸王茶姬|沪上阿姨|书亦|益禾堂|甜啦啦|一点点|快乐柠檬|CoCo|都可|树夏|墨蘭|热饮|牛奶|奶绿|芋泥|酸奶|果汁|拿铁/],
  ['汉堡快餐', /汉堡|快餐|麦当劳|肯德基|KFC|华莱士|塔斯汀|德克士|汉堡王|鸡腿|鸡排|卷饼|薯条/],
  ['炸鸡披萨', /炸鸡|披萨|比萨|必胜客|达美乐|尊宝|炸串|烤翅/],
  ['麻辣烫米线', /麻辣烫|米线|米粉|炒粉|河粉|螺蛳粉|酸辣粉|粉面|拉面|面馆|拌面|小面|馄饨|云吞|水饺|饺子|冒菜|串串|麻辣香锅/],
  ['早餐', /早餐|早点|包子|粥|油条|豆浆|煎饼|肠粉/],
  ['甜品烘焙', /蛋糕|甜点|面包|烘焙|蛋挞|下午茶|冰淇淋|甜品|糖水|芋圆|仙草|桃胶|炖品|鲜炖|布丁|麻薯|奶冻/],
  ['买药', /药店|买药|药房|医药|药品|感冒|维生素|胶囊|创可贴|退烧|止咳/],
  ['超市便利', /超市|便利|闪购|百货|生鲜超市|便利店|日百/],
  ['水果生鲜', /水果|果切|草莓|生鲜|买菜|蔬菜/],
  ['正餐美食', /米饭|盖饭|盖码|炒饭|炒菜|小炒|煲仔|烤肉|火锅|寿司|日料|川菜|湘菜|粤菜|烤鱼|烧烤|小龙虾|猪脚|烧腊|卤味|鸡|鸭|鱼|肉|虾|牛排|披萨/]
];

function wmCategoryOf(p) {
  if (!p) return '其他';
  if (String(p.category || '') === '医药') return '买药';
  const txt = [p.title, p.brand, p.storeName, p.spec, p.pkgSpec, p.category, (p.tags || []).join(' ')].filter(Boolean).join(' ');
  for (const [name, re] of WM_CAT_RULES) {
    if (re.test(txt)) return name;
  }
  return '其他';
}

function wmCategories(list) {
  const seen = {};
  (list || []).forEach(p => { seen[wmCategoryOf(p)] = true; });
  return ['全部'].concat(WM_CATS.slice(1).filter(c => seen[c]));
}

/* ===== 闪购即时零售分类：以超市便利、生鲜、零食日用为主，药品单独归类并靠后 ===== */
const INSTANT_CATS = ['全部', '超市便利', '水果生鲜', '零食酒水', '日用百货', '买药', '其他'];
const INSTANT_DRUG_RE = /药店|买药|药房|医药|药品|感冒|维生素|胶囊|创可贴|退烧|止咳|消炎|眼药水|肠胃药|止痛|膏药|碘伏|体温计|血压计|计生|避孕|医疗器械/;
const INSTANT_FRESH_RE = /水果|果切|草莓|苹果|香蕉|葡萄|橙子|西瓜|生鲜|买菜|蔬菜|鸡蛋|蛋类|海鲜|水产|熟食|烘焙|面包|蛋糕/;
const INSTANT_SNACK_RE = /零食|饮料|酒水|啤酒|白酒|红酒|矿泉水|纯净水|苏打水|牛奶|酸奶|乳品|饼干|薯片|坚果|糖果|巧克力|膨化|雪糕|冰淇淋|瓜子|果干|肉干|方便面|自热|咖啡|茶叶|饮品/;
const INSTANT_DAILY_RE = /纸巾|抽纸|纸品|洗漱|洗护|洗发|沐浴|牙膏|牙刷|洗衣|清洁|日用|百货|家居|厨具|收纳|母婴|纸尿裤|奶粉|宠物|鲜花|绿植|电池|数据线|耳机|手机|口罩|雨伞|蚊香|杀虫|卫生巾/;
const INSTANT_STORE_RE = /超市|便利|闪购|购物|百货|生鲜超市|便利店|日百|永辉|盒马|大润发|沃尔玛|华润万家|罗森|全家|7-11|美宜佳|便利蜂/;

function instantCategoryOf(p) {
  if (!p) return '其他';
  const cat = String(p.category || '').trim();
  const txt = [p.title, p.brand, p.storeName, p.spec, p.pkgSpec, cat, (p.tags || []).join(' ')].filter(Boolean).join(' ');
  if (cat === '医药' || cat === '药品' || INSTANT_DRUG_RE.test(txt)) return '买药';
  if (INSTANT_FRESH_RE.test(txt)) return '水果生鲜';
  if (INSTANT_SNACK_RE.test(txt)) return '零食酒水';
  if (INSTANT_DAILY_RE.test(txt)) return '日用百货';
  if (INSTANT_STORE_RE.test(txt)) return '超市便利';
  return '其他';
}

function instantCategories(list) {
  const seen = {};
  (list || []).forEach(p => { seen[instantCategoryOf(p)] = true; });
  return ['全部'].concat(INSTANT_CATS.slice(1).filter(c => seen[c]));
}

/** 用户端文案中性化：去掉「直达 / 原平台 / 归因」等内部中转感措辞 */
function humanizeText(text) {
  return String(text == null ? '' : text)
    .replace(/非指定商品直达/g, '活动页入口')
    .replace(/指定商品直达/g, '所选商品入口')
    .replace(/小程序直达/g, '对应小程序入口')
    .replace(/按归因自动同步订单/g, '订单状态会自动同步')
    .replace(/[（(]?带本平台归因[）)]?/g, '')
    .replace(/直达/g, '前往')
    .replace(/原平台/g, '对应平台')
    .replace(/归因/g, '记录')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function numFromSold(t) {
  const m = String(t || '').replace(/,/g, '').match(/([\d.]+)(万)?/);
  if (!m) return 0;
  return parseFloat(m[1]) * (m[2] ? 10000 : 1);
}

function fmtPrice(n) {
  const v = Number(n) || 0;
  return v.toFixed(v % 1 === 0 ? 0 : 1);
}

/** 门店唯一标识：优先 storeId，其次 storeName，最后商品 id */
function storeIdOf(p) {
  return (p && (p.storeId || p.storeName || p.id)) || '';
}

/** 外卖 / 本地生活按门店聚合（美团门店列表样式）：门店头图、评分、月售、距离、配送信息与店内套餐 */
function wmStores(list, opts) {
  const wmOpts = opts || {};
  const wmSeed = effectiveLocalSeed(wmOpts.seed);
  const map = new Map();
  (list || []).forEach(p => {
    const sid = storeIdOf(p);
    let st = map.get(sid);
    if (!st) {
      st = {
        sid, name: p.storeName || p.brand || p.spec || p.platform || '精选门店', city: p.city || '', addr: p.storeAddr || '',
        cover: '', rating: '', sold: 0, distanceKm: Infinity, distanceText: '',
        deliveryDuration: 0, deliveryFeeCents: 0, minOrderCents: 0, pkgs: [], pref: 0,
        platform: p.platform || '', category: p.category || ''
      };
      map.set(sid, st);
    }
    const pp = prefs.score(p);
    if (pp > st.pref) st.pref = pp;
    if (!st.cover && p.imageUrl) st.cover = p.imageUrl;
    if (!st.rating && p.rating) st.rating = p.rating;
    st.sold += numFromSold(p.sold);
    if (!st.distanceText && (p.distanceText || (Number.isFinite(Number(p.distanceKm)) && p.distanceKm != null))) {
      const dk = Number(p.distanceKm);
      st.distanceText = p.distanceText || (dk < 1 ? Math.max(1, Math.round(dk * 1000)) + 'm' : dk.toFixed(1) + 'km');
    }
    if (Number.isFinite(Number(p.distanceKm)) && p.distanceKm != null) st.distanceKm = Math.min(st.distanceKm, Number(p.distanceKm));
    if (!st.deliveryDuration && p.deliveryDuration) st.deliveryDuration = Number(p.deliveryDuration) || 0;
    if (!st.deliveryFeeCents && p.deliveryFeeCents) st.deliveryFeeCents = Number(p.deliveryFeeCents) || 0;
    if (!st.minOrderCents && p.minOrderCents) st.minOrderCents = Number(p.minOrderCents) || 0;
    st.pkgs.push(p);
  });
  const storeRows = Array.from(map.values()).map(st => {
    const meta = [];
    if (st.rating) meta.push('★ ' + st.rating);
    if (st.sold > 0) meta.push('月售 ' + (st.sold >= 10000 ? (st.sold / 10000).toFixed(1) + '万' : Math.round(st.sold)));
    if (st.deliveryDuration) meta.push('约' + st.deliveryDuration + '分钟');
    if (st.distanceText) meta.push(st.distanceText);
    if (st.deliveryFeeCents) meta.push('配送费¥' + (st.deliveryFeeCents / 100).toFixed(1));
    if (st.minOrderCents) meta.push('起送¥' + (st.minOrderCents / 100).toFixed(0));
    // 单店同款套餐去重，复用本地统一排序：60~120 元档优先 → 用户习惯 → 稳定打散（去掉越便宜越好）
    const pkgList = sortLocalList(dedupeOffersExact(st.pkgs), { seed: wmSeed, hist: wmOpts.hist });
    const pkgRows = pkgList.map(p => {
      const priceNum = Number(p.price) || 0;
      const origNum = Number(p.origPrice) || 0;
      const hasSave = origNum > priceNum && origNum > 0;
      const off = hasSave ? (priceNum / origNum * 10) : 0;
      const discountText = hasSave && off > 0 && off < 10 ? ('低至' + (Math.round(off * 10) / 10).toFixed(1).replace(/\.0$/, '') + '折') : '';
      return {
      p,
      tier: youthPriceTier(p),
      price: priceNum,
      discountScore: hasSave ? (off > 0 ? off : 10) : 99,
      row: {
        id: p.id, title: p.title, spec: p.pkgSpec || p.spec || '',
        price: priceNum, origPrice: origNum,
        priceText: fmtPrice(p.price), origPriceText: fmtPrice(p.origPrice),
        hasSave, discountText,
        imageUrl: p.imageUrl || '', emoji: p.emoji || '🍔', bg: p.bg || '',
        sold: p.sold || '', platform: p.platform, cat: wmCategoryOf(p),
        scene: p.scene || wmOpts.scene || '',
        estimateBeans: p.estimateBeans || 0, estimateAmount: p.estimateAmount || '',
        shareEstimateBeans: p.shareEstimateBeans || 0, shareEstimateAmount: p.shareEstimateAmount || '',
        sharePreviewBeans: p.sharePreviewBeans || 0, sharePreviewAmount: p.sharePreviewAmount || '',
        shareOpened: p.shareOpened === true,
        beansText: beanBadgeText(p), shareText: shareBadgeText(p)
      }
      };
    });
    const allPkgs = pkgRows.map(x => x.row);
    const bestTier = pkgRows.length ? Math.min.apply(null, pkgRows.map(x => x.tier)) : 4;
    const minPrice = pkgRows.length ? Math.min.apply(null, pkgRows.map(x => x.price)) : 0;
    const bestDiscount = pkgRows.length ? Math.min.apply(null, pkgRows.map(x => x.discountScore)) : 99;
    // 单店默认展示 4 个套餐避免占半页，其余可点击展开查看全部（保证进店能找到所有可售券）
    const pkgs = allPkgs.slice(0, 4);
    const moreCount = Math.max(0, allPkgs.length - pkgs.length);
    const topBeans = allPkgs.length ? allPkgs.reduce((m, x) => Math.max(m, Number(x.estimateBeans) || 0), 0) : 0;
    return {
      sid: st.sid, name: st.name, cover: st.cover, city: st.city, addr: st.addr,
      rating: st.rating, metaText: meta.join(' · '), distanceKm: st.distanceKm === Infinity ? 999999 : st.distanceKm,
      sold: st.sold, deliveryDuration: st.deliveryDuration, deliveryFeeCents: st.deliveryFeeCents, minOrderCents: st.minOrderCents,
      pkgs, allPkgs, expanded: false, pkgCount: allPkgs.length, moreCount,
      moreText: moreCount > 0 ? ('共 ' + allPkgs.length + ' 款套餐 · 点击展开全部') : '',
      bestTier, minPrice, bestDiscount, bestBeans: topBeans, beansText: topBeans > 0 ? ('最高返 ' + topBeans + ' 金豆') : '',
      cat: wmCategoryOf(st.pkgs[0]), pref: st.pref,
      platform: st.platform || (st.pkgs[0] && st.pkgs[0].platform) || '',
      scene: wmOpts.scene || (st.pkgs[0] && st.pkgs[0].scene) || 'waimai',
      // 预留给 sortLocalStores 的本地排序字段（scene / 代表套餐标题）
      _scene: st.pkgs[0] && st.pkgs[0].scene ? st.pkgs[0].scene : (wmOpts.scene || 'waimai'),
      _title: st.pkgs[0] ? st.pkgs[0].title : ''
    };
  });
  // 搜索场景保持商品命中顺序，不按门店综合排序打乱；列表场景复用本地统一排序
  if (wmOpts.noSort) return storeRows;
  return sortLocalStores(storeRows.map(s => Object.assign({}, s, {
    _scene: s._scene || 'waimai',
    minPrice: s.minPrice
  })), { seed: wmSeed, hist: wmOpts.hist, scene: wmOpts.scene || (storeRows[0] && storeRows[0]._scene) || 'waimai' });
}

module.exports = {
  SCENES, SCENE_NOTES, NOTICE_DEFAULT, PLATFORM_ENTRIES, normalizeProduct,
  getServerActivityEntries, getRuntimeConfig, setRuntimeConfig, getScenePlatformTabs, getShowPlatformTabs, getDefaultPlatform, platformLabelOf,
  searchRemote, clearRemoteSearch, canRemoteSearch,
  load, getState, onUpdate, setUser, scene, orderedScenes, getProduct, getActivity, byScene, searchProducts, isOtherCityProduct, recommended,
  ecOffers, ecPlatforms, comparesFor, selectedPlatform, actionInfo, isTaobaoPlatform,
  platformEntry, activityHasLink, travelEntries,
  groupbuyTag, groupbuyCls, merchantCategory, categoriesFor,
  waimaiPlatformKey, waimaiShortName, isWaimaiIntegrated, sameWaimaiPackage,
  WM_CATS, wmCategoryOf, wmCategories, INSTANT_CATS, instantCategoryOf, instantCategories, wmStores, storeIdOf, humanizeText,
  commissionScore, beansScore, beansNum, beansYuan, rankByBeans, rankByValue, sortByDistance, priceAcceptance, priceBandFor, PSY_BANDS, youthPriceTier, mediumLowPriceTier, interestScore, distanceTierFor, diversifyByStore, pickHigherCommission, platformsFromProducts, platformsForScene, merchantCategory,
  sortLocalList, sortLocalStores, groupHotelStores, pickHotelRepresentative, isHourlyHotelPkg, frontloadDistinctStores, setLocalSortSeed, effectiveLocalSeed, habitScoreOf, localPriceTier, LOCAL_NEAR_KM,
  homeCategories, inHomeCategory, homeFeed, homeBrands, homePlatforms, HOME_PLATFORMS, bigBrandOf, brandTier, BRAND_TIER, LOCAL_LIFE_SCENES,
  isNationwideOffer, isFairPrice, dedupeOffers, dedupeOffersExact, soldNumber, ecCategories,
  beanBadgeText, shareBadgeText, finalPriceBadge, searchScore,
  isHighValueActivity, rewardLabelOf, benefitGroupOf, brandDeals, brandDealOf, brandLogoOf,
  activityAvailableInCity, brandDealForCity
};
