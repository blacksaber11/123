'use strict';

/**
 * 附近商品目录：按用户真实经纬度（约 1 公里网格）拉取美团「附近」供给：
 *  - 外卖：multipleSupplyList（到家/外卖）按经纬度 + searchId 翻页，过滤出配送范围（默认 5 公里）内商品
 *  - 到店：searchText + sortField=6（离我最近），按经纬度返回附近门店套餐
 * 商品写入 products 并标记 catalogScope='nearby' + nearbyGrid，与城市目录隔离；附近目录按网格缓存 2 小时。
 */
const crypto = require('node:crypto');
const AREAS = require('../data/meituanAreas.json');
const CITIES = require('../data/meituanCities.json');
const cityCatalog = require('./cityCatalog');
const channelSync = require('../integrations/channelSync');
const storeIndex = require('./storeIndex');

const NEARBY_TTL_MS = 6 * 60 * 60 * 1000;
const RETRY_COOLDOWN_MS = 60 * 1000;
const FEED_CONCURRENCY = 3;
const GRID_CONCURRENCY = 2;
const DEFAULT_RADIUS_KM = 5;
const MAX_RADIUS_KM = 20;
const DISTANCE_BUFFER_KM = 1.2;
// 附近目录版本：升级后已有网格会按扩充后的关键词重新拉取
const NEARBY_VERSION = 12;
const SEARCH_PAGE_SIZE = 40;
const SEARCH_MAX_PAGES = 1;

const uniqKeywords = (list) => Array.from(new Set(list.map(k => String(k || '').trim()).filter(Boolean)));

const NEARBY_KEYWORDS = uniqKeywords([
  '美食', '火锅', '烧烤', '自助餐', '奶茶', '咖啡', '快餐', '小吃', '早餐', '甜品',
  '面馆', '川菜', '日料', '烤肉', '海鲜', '休闲娱乐', '丽人', '美发', '美甲', '亲子',
  '按摩', '足疗', '健身', 'KTV', '洗浴', '酒店', '超市', '水果',
  '湘菜', '粤菜', '西餐', '韩餐', '披萨', '汉堡', '炸鸡', '饺子', '粥', '卤味', '家常菜',
  '米线', '麻辣烫', '冒菜', '串串', '烤鱼', '酸菜鱼', '小龙虾', '东北菜', '云南菜',
  '面包', '蛋糕', '烘焙', '冰淇淋', '茶饮', '夜宵', '包子', '馄饨', '牛肉面',
  '美容', '美睫', '理发', '染发', '烫发', '养发', '头疗', '口腔', '体检', '儿童乐园',
  '游乐场', '密室', '剧本杀', '桌游', '网咖', '棋牌', '茶室', '酒吧', '瑜伽', '游泳',
  '羽毛球', '台球', '摄影', '宠物', '洗衣', '家政', '汽车美容', '驾校', '电影', '演出',
  '推拿', '中医理疗', '皮肤管理', '温泉', '汗蒸', '民宿', '药店', '便利店', '鲜花', '零食',
  '生鲜', '百货', '母婴', '眼镜', '洗车', '维修', '干洗', '保洁'
]);
// 外卖附近补充关键词：到家（platform=1）搜索按离用户最近排序，覆盖常见外卖品类，扩大附近外卖套餐供给
const NEARBY_WAIMAI_KEYWORDS = uniqKeywords([
  '奶茶', '快餐', '炸鸡', '汉堡', '披萨', '麻辣烫', '烧烤', '小龙虾', '咖啡', '甜品',
  '粥', '面馆', '饺子', '水果', '超市', '便利店',
  '家常菜', '川菜', '湘菜', '日料', '韩餐', '火锅', '米线', '螺蛳粉', '盖浇饭', '黄焖鸡',
  '轻食', '寿司', '蛋糕', '烘焙', '卤味', '零食',
  '早餐', '夜宵', '酸菜鱼', '烤鱼', '冒菜', '串串', '麻辣香锅', '包子', '馄饨', '煎饼',
  '米粉', '肠粉', '沙拉', '便当', '煲仔饭', '冰淇淋', '茶饮', '果汁', '生鲜', '百货',
  '母婴', '宠物', '鲜花', '药品', '鸭脖', '鸡排', '烤串', '炸串', '关东煮', '汤粉',
  '猪脚饭', '烧腊', '牛肉饭', '石锅拌饭', '铁板饭', '炒饭', '炒面', '羊肉粉', '酸辣粉',
  '土豆粉', '冷面', '凉皮', '肉夹馍', '手抓饼', '鸡蛋灌饼', '意面', '牛排'
]);

const inflight = new Map();
let runningGrids = 0;
const gridWaiters = [];
function acquireGrid() {
  if (runningGrids < GRID_CONCURRENCY) { runningGrids += 1; return Promise.resolve(); }
  return new Promise(resolve => gridWaiters.push(() => { runningGrids += 1; resolve(); }));
}
function releaseGrid() {
  runningGrids = Math.max(0, runningGrids - 1);
  const next = gridWaiters.shift();
  if (next) next();
}

function normalizeCoords(lat, lng) {
  const a = Number(lat); const b = Number(lng);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  if (a < 18 || a > 54 || b < 73 || b > 136) return null;
  return { lat: a, lng: b };
}

function clampRadius(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_RADIUS_KM;
  return Math.min(MAX_RADIUS_KM, Math.max(1, Math.round(n * 10) / 10));
}

function roundGrid(lat, lng) {
  return { lat: Math.round(lat * 100) / 100, lng: Math.round(lng * 100) / 100 };
}

function buildGridKey(cityName, gridLat, gridLng, areaId) {
  return `${cityName}_${gridLat.toFixed(2)}_${gridLng.toFixed(2)}${areaId ? '_' + areaId : ''}`;
}

function nearbyIdPrefix(cityName, gridKey) {
  const cityHash = crypto.createHash('md5').update(String(cityName)).digest('hex').slice(0, 6);
  const gridHash = crypto.createHash('md5').update(String(gridKey)).digest('hex').slice(0, 6);
  return `c${cityHash}_g${gridHash}`;
}

function listAreas(cityInput) {
  const city = cityCatalog.findCity(cityInput);
  const name = city ? city.name : String(cityInput || '').trim();
  if (!name) return [];
  const direct = AREAS[name] || AREAS[name.replace(/市$/, '')] || AREAS[name + '市'];
  if (Array.isArray(direct)) return direct;
  return [];
}

function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const toRad = d => d * Math.PI / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

/** 根据经纬度找最近的已收录城市（用于浏览器 GPS 定位） */
function resolveCityByCoords(lat, lng) {
  const coords = normalizeCoords(lat, lng);
  if (!coords) return null;
  let best = null; let bestD = Infinity;
  for (const key of Object.keys(CITIES)) {
    const c = CITIES[key];
    const clat = Number(c && c.lat); const clng = Number(c && c.lng);
    if (!Number.isFinite(clat) || !Number.isFinite(clng)) continue;
    const d = haversineKm(coords.lat, coords.lng, clat, clng);
    if (d < bestD) { bestD = d; best = key; }
  }
  if (!best) return null;
  const city = cityCatalog.findCity(best);
  if (!city) return null;
  return { ...city, distanceKm: Math.round(bestD * 10) / 10 };
}

// 新网格拉取只抓核心高频品类（每个关键词 1 页 40 条已足够形成附近供给），避免百余个关键词集中请求拖慢首次定位与压垮服务
const NEARBY_CORE_KEYWORDS = uniqKeywords([
  '美食', '火锅', '烧烤', '奶茶', '咖啡', '快餐', '小吃', '休闲娱乐',
  '按摩足疗', '超市', '水果', '甜品'
]);
const NEARBY_WAIMAI_CORE_KEYWORDS = uniqKeywords([
  '奶茶', '快餐', '炸鸡', '汉堡', '披萨', '麻辣烫', '烧烤', '小龙虾',
  '咖啡', '甜品', '粥', '水果', '超市', '便利店', '生鲜', '零食'
]);
// 闪购附近（美团到店零售门店搜索）：超市便利 / 生鲜 / 零食日用为主，药品只作为补充
const NEARBY_INSTANT_KEYWORDS = uniqKeywords([
  '纸巾', '超市', '便利店', '日用百货', '牛奶', '酒水', '水果', '零食', '生鲜'
]);
// 酒店附近关键词：公寓/酒店公寓/民宿是美团上 50~100 元低价住宿的主要供给，必须一起搜，
// 否则附近只剩 129 元以上的连锁酒店，用户会觉得贵且选择少（不能加 bizLine，否则返回全城且没有距离）
const NEARBY_HOTEL_KEYWORDS = [
  // 按覆盖量排序：酒店/民宿/公寓/宾馆优先，保证首次定位 6 秒内先落库主力住宿供给
  ['酒店', 50, 4],
  ['民宿', 40, 2],
  ['公寓', 44, 2],
  ['宾馆', 36, 2],
  ['客栈', 30, 1],
  ['青旅', 24, 1],
  ['酒店公寓', 40, 1],
  ['公寓酒店', 40, 1],
  ['电竞酒店', 30, 1],
  ['钟点房', 30, 1],
  ['商务酒店', 24, 1],
  ['主题酒店', 20, 1],
  ['度假酒店', 20, 1],
  ['青年旅舍', 24, 1]
];
const LODGING_RE = /酒店|民宿|公寓|宾馆|旅馆|客栈|旅舍|青旅|日租|短租|住宿|钟点房|别墅|轰趴/;
// 排除“皮肤管理/租车/宠物/密室/摄影/餐饮”等名字带“公寓/酒店”但并非住宿的结果
const NON_LODGING_RE = /企业宣传片|广告片|纪录片|短剧|摄影|写真|婚庆|装修|搬家|租车|电动车|皮肤管理|美容|美发|美甲|美睫|催乳|产后|宠物|密室|剧本杀|养生|按摩|足疗|健身|教育|培训|餐饮|美食|饭店|餐厅|小吃|奶茶|咖啡|火锅|烧烤|面馆|快餐|湘菜|川菜|小炒|烘焙|蛋糕|水果|超市|便利店|药房|药店|眼镜|银行/;
function isAllowedHotelItem(item) {
  const p = item && item.common ? item.common : item;
  if (!p) return false;
  const text = `${p.title || ''} ${p.storeName || ''} ${p.shopName || ''}`.trim();
  if (!text) return false;
  if (!LODGING_RE.test(text)) return false;
  return !NON_LODGING_RE.test(text);
}

function buildFeeds(radiusKm, businessAreaId) {
  const maxKm = Math.round((radiusKm + DISTANCE_BUFFER_KM) * 100) / 100;
  // 酒店：多存到 12 公里，用户选 5km/10km 时仍能按真实距离看到范围内的便宜公寓酒店（默认仍严格 3km）
  const hotelMaxKm = Math.max(maxKm, 12);
  const maxDistanceByScene = { waimai: maxKm, groupbuy: maxKm, instant: 100000, hotel: hotelMaxKm, ticket: maxKm };
  const feeds = [
    {
      name: '外卖附近',
      platform: 1,
      multipleSupplyList: [{ platform: 1, bizLineParamList: [{ bizLine: 1 }] }],
      pageSize: 50,
      maxPages: 3,
      allowedScenes: ['waimai']
    },
    // 酒店附近：美团到店搜索「酒店 / 民宿 / 公寓 / 宾馆 / 客栈 / 青旅 / 钟点房」等，sortField=6 离我最近 + 经纬度，
    // 不能带 bizLine（带 bizLine 会返回全城且无距离），结果统一按住宿关键词过滤（全国所有城市通用）；
    // 放在最前面优先同步，避免首屏等附近酒店时先落库的是其他品类
    ...NEARBY_HOTEL_KEYWORDS.map(([kw, size, pages]) => ({
      name: `酒店附近-${kw}`,
      scene: 'hotel',
      platform: 2,
      searchText: kw,
      sortField: 6,
      pageSize: size,
      maxPages: pages,
      allowedScenes: ['hotel']
    })),
    // 景点门票附近：美团到店搜索按离我最近返回，放在靠前位置让确认定位后门票功能尽快有附近景点
    ...[['景点', 30], ['乐园', 16], ['景区', 24], ['博物馆', 16], ['海洋馆', 12], ['动物园', 12]].map(([kw, size]) => ({
      name: `门票附近-${kw}`,
      scene: 'ticket',
      platform: 2,
      searchText: kw,
      sortField: 6,
      pageSize: size,
      maxPages: 1,
      allowedScenes: ['ticket']
    })),
    // 闪购超市（美团到店零售门店：大润发/永辉/十足便利/屈臣氏等超市便利/生鲜/零食/日用券）：按离用户最近返回
    ...NEARBY_INSTANT_KEYWORDS.map(kw => ({
      name: `闪购超市附近-${kw}`,
      platform: 2,
      searchText: kw,
      sortField: 6,
      pageSize: SEARCH_PAGE_SIZE,
      maxPages: SEARCH_MAX_PAGES,
      allowedScenes: ['instant']
    })),
    // 闪购医药（到家平台 bizLine=5，榜单主题 3）：全国药店 / 自营大药房发货，不受附近配送半径限制；药品只作为闪购补充
    {
      name: '闪购医药-热销',
      platform: 1,
      bizLine: 5,
      listTopiId: '3',
      pageSize: 50,
      maxPages: 1,
      allowedScenes: ['instant']
    },
    ...NEARBY_CORE_KEYWORDS.map(kw => ({
      name: `附近搜索-${kw}`,
      platform: 2,
      searchText: kw,
      sortField: 6,
      pageSize: SEARCH_PAGE_SIZE,
      maxPages: SEARCH_MAX_PAGES,
      allowedScenes: ['groupbuy', 'waimai']
    })),
    ...NEARBY_WAIMAI_CORE_KEYWORDS.map(kw => ({
      name: `外卖附近搜索-${kw}`,
      platform: 1,
      searchText: kw,
      sortField: 6,
      pageSize: SEARCH_PAGE_SIZE,
      maxPages: SEARCH_MAX_PAGES,
      allowedScenes: ['waimai', 'instant']
    }))
  ];
  return { feeds, maxDistanceByScene, businessAreaId: businessAreaId || undefined };
}

async function syncNearbyCatalog(ctx, { city, lat, lng, radiusKm, businessAreaId, timeoutMs: reqTimeoutMs }) {
  const channel = await ctx.store.get('channels', 'meituan');
  if (!channel || channel.status !== 'connected') {
    return { ok: false, error: 'CHANNEL_NOT_CONNECTED', count: 0 };
  }
  const grid = roundGrid(lat, lng);
  const gridKey = buildGridKey(city.name, grid.lat, grid.lng, businessAreaId || '');
  const idPrefix = nearbyIdPrefix(city.name, gridKey);
  const radius = clampRadius(radiusKm);
  const { feeds, maxDistanceByScene, businessAreaId: areaId } = buildFeeds(radius, businessAreaId);
  const queue = feeds.slice();
  const pendingMap = new Map();
  let okFeeds = 0;
  let fetched = 0;
  let upserted = 0;
  const errors = [];
  const now = Date.now();
  let lastFlushAt = Date.now();
  let flushChain = Promise.resolve();
  // 附近网格同步即沉淀门店索引：用户到过/定位过的片区，单店与本地小店都会进入 stores
  const storeSample = new Map();
  const flushPending = () => {
    if (pendingMap.size === 0) return flushChain;
    const batch = Array.from(pendingMap.values());
    for (const w of batch) {
      if (storeSample.size >= 1500) break;
      if (w && w.common && (w.common.storeName || w.common.shopName || w.common.hotelName)) storeSample.set(w.id, w);
    }
    pendingMap.clear();
    flushChain = flushChain.then(async () => {
      try {
        const applied = await channelSync.applyProductWrites(ctx, batch, 300, { pauseMs: 500 });
        upserted += Number(applied.upserted) || 0;
      } catch (e) {
        errors.push(`批量写入:${(e && e.message) || e}`);
      }
    });
    return flushChain;
  };
  const workers = Array.from({ length: Math.min(FEED_CONCURRENCY, queue.length) }, async () => {
    while (queue.length) {
      const feed = queue.shift();
      if (!feed) break;
      let lastErr = null;
      // 附近多路搜索并发时美团易限流 / 个别请求超时：失败退避重试一次
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const r = await channelSync.syncChannelProducts(ctx, channel, {
            ...feed,
            city: city.name,
            cityId: city.cityId,
            // 用用户真实经纬度请求美团，保证返回的门店距离与用户定位一致（网格仅用于缓存复用）
            latitude: Math.round(lat * 1000000),
            longitude: Math.round(lng * 1000000),
            idPrefix,
            nearbyGrid: gridKey,
            businessAreaId: areaId,
            maxDistanceByScene,
            deferWrites: true,
            timeoutMs: Number(reqTimeoutMs) > 0 ? Number(reqTimeoutMs) : (feed.searchText ? 9000 : 15000)
          });
          okFeeds += 1;
          fetched += Number(r.fetched) || 0;
          for (const item of (r.pendingWrites || [])) {
            // 酒店只保留真正的住宿商家（酒店/公寓/民宿/宾馆/青旅等），过滤“公寓店皮肤管理”“租车”等非住宿噪声
            if (feed.scene === 'hotel' && !isAllowedHotelItem(item)) continue;
            pendingMap.set(item.id, item);
          }
          lastErr = null;
          // 边拉边落库：新网格附近同步需要十几秒，分批早写让附近商品 2 秒内即可被目录接口读到，
          // 避免首访附近一直为空直到整轮同步结束
          if (pendingMap.size >= 800 || (pendingMap.size > 0 && Date.now() - lastFlushAt >= 2000)) {
            await flushPending();
            lastFlushAt = Date.now();
          }
          break;
        } catch (e) {
          lastErr = e;
          if (attempt < 1 && /频繁|rate|超时|timeout|稍后|fetch failed|network|ECONN|socket/i.test(String(e && e.message))) {
            await new Promise(resolve => setTimeout(resolve, 900));
            continue;
          }
          break;
        }
      }
      if (lastErr) errors.push(`${feed.name}:${(lastErr && lastErr.message) || lastErr}`);
    }
  });
  await Promise.all(workers);
  await flushPending();
  await flushChain;
  if (storeSample.size) {
    try {
      await storeIndex.upsertFromProducts(ctx, city.name, Array.from(storeSample.values()).map(w => ({ ...(w.common || {}), id: w.id })), 'nearby_sync');
    } catch (e) { /* 门店索引失败不影响附近同步 */ }
  }
  let count = 0;
  try {
    const q = await ctx.store.query('products', {
      where: { catalogScope: 'nearby', nearbyGrid: gridKey, status: 'active' }, limit: 1, offset: 0,
      forceIndex: 'idx_products_status_scope_grid_dist'
    });
    count = Number(q.total) || 0;
  } catch (e) { count = 0; }
  const prev = await ctx.store.get('nearby_catalogs', gridKey);
  const rec = {
    city: city.name, cityId: city.cityId, gridKey, lat: grid.lat, lng: grid.lng,
    areaId: businessAreaId || '', count, fetched, upserted, okFeeds, feeds: feeds.length, richVersion: NEARBY_VERSION,
    errors: errors.slice(0, 5),
    syncedAt: okFeeds > 0 ? now : ((prev && prev.syncedAt) || 0),
    failedAt: okFeeds > 0 ? 0 : now,
    updatedAt: now
  };
  try {
    if (prev) await ctx.store.update('nearby_catalogs', gridKey, rec, { expectedVersion: prev._v });
    else await ctx.store.insert('nearby_catalogs', gridKey, { id: gridKey, ...rec, createdAt: now });
  } catch (e) { /* 记录写入失败不影响本次返回 */ }
  // 附近网格同步完成后失效该城市的目录缓存，确保刚落库的附近商品立刻出现在下一次目录/增量请求里
  try { require('./catalog').clearCatalogCaches(ctx, city.name); } catch (e) { /* 缓存失效失败不影响同步结果 */ }
  return { city: city.name, gridKey, ok: okFeeds > 0, count, fetched, upserted, okFeeds, errors: errors.slice(0, 5) };
}

/**
 * 同步计算附近网格上下文（不触发拉取），让接口先用已有网格商品快速返回、拉取放后台
 */
function nearbyContext(cityOrName, lat, lng, radiusKm, businessAreaId) {
  const city = cityOrName && typeof cityOrName === 'object' ? cityOrName : cityCatalog.findCity(cityOrName || '');
  const coords = normalizeCoords(lat, lng);
  if (!city || !coords) return null;
  const radius = clampRadius(radiusKm);
  const areaId = String(businessAreaId || '').trim().slice(0, 64);
  const grid = roundGrid(coords.lat, coords.lng);
  const gridKey = buildGridKey(city.name, grid.lat, grid.lng, areaId);
  return { city, cityName: city.name, gridKey, gridLat: grid.lat, gridLng: grid.lng, radiusKm: radius, areaId };
}

/**
 * 确保某个网格的附近目录已同步（TTL 内复用、失败冷却、同网格并发去重、全局最多 2 网格并发）
 */
async function ensureNearbySynced(ctx, opts = {}) {
  const city = opts.city && typeof opts.city === 'object' ? opts.city : cityCatalog.findCity(opts.city || '');
  if (!city) return { found: false, synced: false };
  const coords = normalizeCoords(opts.lat, opts.lng);
  if (!coords) return { found: true, synced: false, reason: 'invalid_coords' };
  const radiusKm = clampRadius(opts.radiusKm);
  const businessAreaId = String(opts.businessAreaId || '').trim().slice(0, 64);
  const grid = roundGrid(coords.lat, coords.lng);
  const gridKey = buildGridKey(city.name, grid.lat, grid.lng, businessAreaId);
  const base = { found: true, city: city.name, gridKey, gridLat: grid.lat, gridLng: grid.lng, radiusKm };
  if (ctx.config && ctx.config.liveChannelCalls === false) {
    return { ...base, synced: false, reason: 'live_disabled' };
  }
  const now = Date.now();
  let prev = null;
  try { prev = await ctx.store.get('nearby_catalogs', gridKey); } catch (e) { prev = null; }
  if (prev && prev.syncedAt && now - prev.syncedAt < NEARBY_TTL_MS
    && (Number(prev.richVersion) || 0) >= NEARBY_VERSION) {
    return { ...base, synced: false, cached: true, count: Number(prev.count) || 0 };
  }
  if (prev && prev.failedAt && now - prev.failedAt < RETRY_COOLDOWN_MS) {
    return { ...base, synced: false, cooling: true, count: Number(prev.count) || 0 };
  }
  if (inflight.has(gridKey)) return inflight.get(gridKey);
  const task = (async () => {
    await acquireGrid();
    try {
      const res = await syncNearbyCatalog(ctx, {
        city, lat: coords.lat, lng: coords.lng, radiusKm, businessAreaId
      });
      return { ...base, synced: true, ok: res.ok, count: res.count, fetched: res.fetched, upserted: res.upserted, error: res.error || '' };
    } catch (e) {
      return { ...base, synced: false, ok: false, count: 0, error: (e && e.message) || String(e) };
    } finally {
      releaseGrid();
      inflight.delete(gridKey);
    }
  })();
  inflight.set(gridKey, task);
  return task;
}

module.exports = {
  NEARBY_TTL_MS,
  NEARBY_VERSION,
  DEFAULT_RADIUS_KM,
  MAX_RADIUS_KM,
  NEARBY_KEYWORDS,
  NEARBY_WAIMAI_KEYWORDS,
  normalizeCoords,
  clampRadius,
  roundGrid,
  buildGridKey,
  listAreas,
  resolveCityByCoords,
  nearbyContext,
  syncNearbyCatalog,
  ensureNearbySynced
};
