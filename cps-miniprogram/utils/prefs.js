/**
 * 本地个性化偏好（仅保存在用户本机，不上传服务器）：
 * - 记录用户点击商品详情（view，权重 1）与点击去下单/转跳（jump，权重 2.5）；
 * - 从商品标题/规格/品牌/门店/标签中提取口味/品类标签（如火锅、麻辣烫、奶茶咖啡、汉堡炸鸡、KTV 等）；
 * - 时间衰减（14 天半衰期），按最高权重归一化，避免一次点击永久霸屏；
 * - 相似标签扩散：喜欢火锅 → 同时提高麻辣烫、冒菜、麻辣香锅、烧烤、川味等的推荐权重；
 * - catalog.rankByValue / reco.rank 会读取 prefScore，在距离圈与价格带内优先展示用户偏好品类。
 */
const KEY = 'cps_mp_prefs_v1';
const HALF_LIFE_MS = 14 * 86400000;
const MAX_TAG_WEIGHT = 40;

const TAG_RULES = [
  { key: 'hotpot', re: /火锅|涮锅|涮肉|寿喜烧|海底捞|小龙坎|呷哺|楠火锅|蜀大侠|谭鸭血|凑凑|熊喵来了|火锅鸡|火锅鱼|潮汕牛肉/i },
  { key: 'malatang', re: /麻辣烫|冒菜|麻辣拌|麻辣香锅|串串|冷锅串串|张亮|杨国福|吉阿婆|觅香/i },
  { key: 'bbq', re: /烧烤|烤肉|烤串|炸串|木屋烧烤|很久以前|丰茂|喜姐|夸父/i },
  { key: 'sichuan', re: /川菜|湘菜|水煮鱼|酸菜鱼|太二|辣子鸡|回锅肉|小炒黄牛肉|川味|麻辣/i },
  { key: 'noodle', re: /拉面|米线|米粉|螺蛳粉|面条|面馆|拌面|刀削面|兰州|和府|遇见小面|米村|饺子|馄饨|包子|粥/i },
  { key: 'burger', re: /汉堡|炸鸡|披萨|薯条|汉堡王|肯德基|麦当劳|塔斯汀|华莱士|德克士|必胜客|达美乐|牛约堡/i },
  { key: 'tea', re: /奶茶|咖啡|果茶|柠檬茶|茶饮|拿铁|星巴克|瑞幸|茶百道|古茗|沪上阿姨|蜜雪|霸王茶姬|喜茶|奈雪|库迪|CoCo|一点点|乐乐茶|茉莉奶白|书亦|益禾堂|Tim|天好咖啡/i },
  { key: 'dessert', re: /甜品|蛋糕|烘焙|面包|冰淇淋|雪糕|蛋挞|甜点|糖水|芋圆|烧仙草/i },
  { key: 'buffet', re: /自助餐|海鲜自助|烤肉自助/i },
  { key: 'cjk', re: /中餐|家常菜|盖饭|煲仔|砂锅|黄焖鸡|炒菜|米饭|西贝|老乡鸡|外婆家|真功夫|永和大王|吉野家/i },
  { key: 'fun', re: /KTV|密室|桌游|台球|电竞|网咖|电影|影院|足疗|按摩|SPA|洗浴|温泉|剧本杀|酒吧|livehouse|轰趴|电玩|VR|射箭|保龄球/i },
  { key: 'beauty', re: /美发|理发|美甲|美睫|美容|皮肤管理|造型|染发|烫发/i },
  { key: 'ticket', re: /门票|景区|乐园|动物园|博物馆|海洋馆|游船|夜游|滑雪|漂流|蹦床|攀岩|展览|欢乐谷|方特/i },
  { key: 'hotel', re: /酒店|民宿|客栈|青旅|宾馆|旅馆|钟点房|大床房|双床房/i },
  { key: 'snack', re: /零食|坚果|薯片|饼干|巧克力|糖果|肉干|卤味|鸭脖|辣条|糕点/i },
  { key: 'drink', re: /饮料|汽水|可乐|雪碧|矿泉水|果汁|牛奶|酸奶|茶饮料/i },
  { key: 'daily', re: /纸巾|抽纸|洗衣液|洗衣|洗洁精|洗发水|沐浴露|牙膏|牙刷|日用|清洁|垃圾袋|湿巾|收纳|毛巾/i },
  { key: 'instant', re: /便利店|超市|闪购|水果|生鲜|蔬菜|鸡蛋|鲜花/i },
  { key: 'appliance', re: /电器|电饭煲|吹风机|风扇|充电|耳机|手机|数码|电脑|键盘|鼠标|榨汁机|空气炸锅/i },
  { key: 'clothing', re: /外套|卫衣|T恤|短袖|裤|鞋|袜|羽绒服|连衣裙|内衣|帽/i },
  { key: 'skincare', re: /面膜|护肤|化妆|口红|香水|防晒|精华|乳液|洁面/i },
  { key: 'mother', re: /母婴|奶粉|纸尿裤|玩具|童装/i },
  { key: 'fresh', re: /水果|生鲜|蔬菜|鸡蛋|海鲜|水产/i }
];

// 相似偏好：用户喜欢某种口味时，对相近品类做扩散加权（0~1）
const AFFINITY = {
  hotpot: { malatang: 0.85, bbq: 0.45, sichuan: 0.35, buffet: 0.3, noodle: 0.2, cjk: 0.15 },
  malatang: { hotpot: 0.85, noodle: 0.45, sichuan: 0.35, bbq: 0.25 },
  bbq: { hotpot: 0.4, malatang: 0.25, sichuan: 0.25, beer: 0.2 },
  sichuan: { hotpot: 0.35, malatang: 0.35, cjk: 0.3, bbq: 0.2 },
  noodle: { malatang: 0.45, cjk: 0.35, hotpot: 0.2 },
  burger: { tea: 0.2, snack: 0.2, dessert: 0.15 },
  tea: { dessert: 0.4, snack: 0.2, burger: 0.15 },
  dessert: { tea: 0.45, snack: 0.2, burger: 0.15 },
  fun: { beauty: 0.2, hotel: 0.1 },
  beauty: { fun: 0.2, skincare: 0.25 },
  ticket: { hotel: 0.25, fun: 0.2 },
  hotel: { ticket: 0.25, fun: 0.1 },
  snack: { drink: 0.35, tea: 0.2 },
  drink: { snack: 0.35, tea: 0.2 },
  daily: { instant: 0.2, skincare: 0.15, mother: 0.15 },
  instant: { fresh: 0.4, daily: 0.2, snack: 0.15 },
  fresh: { instant: 0.4, cjk: 0.1 }
};

let mem = null;
let memAt = 0;
const CACHE_MS = 1500;

// 价格带维度（与服端 searchPersonalize 保持一致）
const PRICE_BAND_KEYS = ['0-20', '20-50', '50-100', '100-200', '200+'];
const PRICE_BAND_EDGES = [20, 50, 100, 200];
// 时段维度：早餐 / 午餐 / 下午茶 / 晚餐 / 夜宵
function hourBucketOf(ms) {
  const h = new Date(ms || Date.now()).getHours();
  if (h >= 5 && h < 11) return 'breakfast';
  if (h >= 11 && h < 14) return 'lunch';
  if (h >= 14 && h < 17) return 'afternoon';
  if (h >= 17 && h < 21) return 'dinner';
  return 'latenight';
}
function priceBandOf(price) {
  const v = Number(price);
  if (!Number.isFinite(v) || v <= 0) return '';
  for (let i = 0; i < PRICE_BAND_EDGES.length; i += 1) {
    if (v < PRICE_BAND_EDGES[i]) return PRICE_BAND_KEYS[i];
  }
  return PRICE_BAND_KEYS[PRICE_BAND_KEYS.length - 1];
}
function hasPromoSignal(p) {
  if (!p) return false;
  const pr = p.promo;
  if (pr && typeof pr === 'object' && ((Number(pr.tier) || 0) > 0 || pr.label)) return true;
  if (Number(p.coupon) > 0 || Number(p.couponCents) > 0) return true;
  if (Array.isArray(p.promotionLabels) && p.promotionLabels.length) return true;
  const tagsText = Array.isArray(p.tags) ? p.tags.join(' ') : '';
  return /券|折|特价|秒杀|补贴|满减|买一送一|团购/.test(tagsText);
}

function emptyPrefs() {
  return {
    tags: {}, scenes: {}, categories: {}, brands: {},
    priceBands: {}, hours: {}, searches: {},
    intentTags: {}, intentCategories: {}, intentBrands: {},
    promoHit: 0, promoTotal: 0, nearHit: 0, nearTotal: 0,
    views: 0, jumps: 0, updatedAt: 0
  };
}

function read() {
  try {
    const raw = wx.getStorageSync(KEY);
    if (raw && typeof raw === 'object') {
      const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v)) ? v : {};
      return {
        tags: obj(raw.tags),
        scenes: obj(raw.scenes),
        categories: obj(raw.categories),
        brands: obj(raw.brands),
        priceBands: obj(raw.priceBands),
        hours: obj(raw.hours),
        searches: obj(raw.searches),
        intentTags: obj(raw.intentTags),
        intentCategories: obj(raw.intentCategories),
        intentBrands: obj(raw.intentBrands),
        promoHit: Number(raw.promoHit) || 0,
        promoTotal: Number(raw.promoTotal) || 0,
        nearHit: Number(raw.nearHit) || 0,
        nearTotal: Number(raw.nearTotal) || 0,
        views: Number(raw.views) || 0,
        jumps: Number(raw.jumps) || 0,
        updatedAt: Number(raw.updatedAt) || 0
      };
    }
  } catch (e) { /* 忽略存储异常 */ }
  return emptyPrefs();
}

function readCached() {
  const now = Date.now();
  if (mem && now - memAt < CACHE_MS) return mem;
  mem = read();
  memAt = now;
  return mem;
}

function clearCache() { mem = null; memAt = 0; }

function write(data) {
  try { wx.setStorageSync(KEY, data); } catch (e) { /* 忽略 */ }
  mem = data;
  memAt = Date.now();
}

function decayMap(map, factor, minKeep) {
  Object.keys(map).forEach(k => {
    const v = (Number(map[k]) || 0) * factor;
    if (v < minKeep) delete map[k];
    else map[k] = Math.round(v * 1000) / 1000;
  });
}

function decay(data, now) {
  const last = Number(data.updatedAt) || now;
  const dt = Math.max(0, now - last);
  if (dt > 0) {
    const f = Math.pow(0.5, dt / HALF_LIFE_MS);
    decayMap(data.tags, f, 0.08);
    decayMap(data.scenes, f, 0.05);
    decayMap(data.categories, f, 0.05);
    decayMap(data.brands, f, 0.05);
    decayMap(data.priceBands || {}, f, 0.05);
    decayMap(data.hours || {}, f, 0.05);
    decayMap(data.searches || {}, f, 0.05);
    decayMap(data.intentTags || {}, f, 0.08);
    decayMap(data.intentCategories || {}, f, 0.05);
    decayMap(data.intentBrands || {}, f, 0.05);
    ['promoHit', 'promoTotal', 'nearHit', 'nearTotal'].forEach(k => {
      const v = (Number(data[k]) || 0) * f;
      data[k] = v < 0.05 ? 0 : Math.round(v * 1000) / 1000;
    });
  }
  data.updatedAt = now;
}

function normalize(data) {
  const maxTag = Math.max(0, ...Object.keys(data.tags).map(k => Number(data.tags[k]) || 0));
  if (maxTag > MAX_TAG_WEIGHT) {
    const f = MAX_TAG_WEIGHT / maxTag;
    ['tags', 'scenes', 'categories', 'brands', 'priceBands', 'hours', 'searches', 'intentTags', 'intentCategories', 'intentBrands'].forEach((key) => {
      const m = data[key] || {};
      Object.keys(m).forEach(k => { m[k] = Math.round((Number(m[k]) || 0) * f * 1000) / 1000; });
    });
  }
  // 各维度只保留 TopN，避免本地存储无限增长
  const topKeys = (map, n) => Object.keys(map || {}).sort((a, b) => map[b] - map[a]).slice(0, n);
  const trim = (src, n) => { const out = {}; topKeys(src, n).forEach(k => { out[k] = src[k]; }); return out; };
  data.tags = trim(data.tags, 24);
  data.scenes = trim(data.scenes, 12);
  data.categories = trim(data.categories, 12);
  data.brands = trim(data.brands, 12);
  data.priceBands = trim(data.priceBands, 5);
  data.hours = trim(data.hours, 5);
  data.searches = trim(data.searches, 20);
  data.intentTags = trim(data.intentTags, 16);
  data.intentCategories = trim(data.intentCategories, 12);
  data.intentBrands = trim(data.intentBrands, 12);
  data.promoHit = Math.round((Number(data.promoHit) || 0) * 1000) / 1000;
  data.promoTotal = Math.round((Number(data.promoTotal) || 0) * 1000) / 1000;
  data.nearHit = Math.round((Number(data.nearHit) || 0) * 1000) / 1000;
  data.nearTotal = Math.round((Number(data.nearTotal) || 0) * 1000) / 1000;
  return data;
}

/** 从商品/活动文案中提取偏好标签（可能有多个，第一个通常是主标签） */
function inferTags(p) {
  if (!p) return [];
  const text = [
    p.title, p.spec, p.brand, p.storeName, p.hotelName, p.roomName, p.roomSpec,
    p.category, p.categoryName, p.pkgSpec, p.shopName, p.merchantCategory,
    Array.isArray(p.tags) ? p.tags.join(' ') : p.tags, Array.isArray(p.categoryPath) ? p.categoryPath.join(' ') : ''
  ].filter(Boolean).join(' ');
  if (!text) return [];
  const tags = [];
  TAG_RULES.forEach(rule => { if (rule.re.test(text)) tags.push(rule.key); });
  return tags.slice(0, 4);
}

function sceneOf(p) { return String((p && p.scene) || ''); }
function categoryOf(p) {
  return String((p && (p.merchantCategory || p.category || '')) || '').trim().toLowerCase().slice(0, 24);
}
function brandOf(p) { return String((p && (p.brand || p.hotelName || '')) || '').trim().slice(0, 24); }

/**
 * 记录一次本地行为
 * @param {object} p 商品/活动对象
 * @param {'view'|'jump'|'order'} kind view 点击查看=1，jump 转跳/去下单=2.5，order 下单=4
 */
function track(p, kind) {
  if (!p) return;
  const now = Date.now();
  const data = read();
  decay(data, now);
  const delta = kind === 'jump' ? 2.5 : (kind === 'order' ? 4 : 1);
  const tags = inferTags(p);
  if (tags.length) {
    tags.forEach((t, i) => {
      const inc = i === 0 ? delta : delta * 0.45;
      data.tags[t] = (Number(data.tags[t]) || 0) + inc;
    });
  }
  const sc = sceneOf(p);
  if (sc) data.scenes[sc] = (Number(data.scenes[sc]) || 0) + delta * 0.35;
  const cat = categoryOf(p);
  if (cat) data.categories[cat] = (Number(data.categories[cat]) || 0) + delta * 0.3;
  const brand = brandOf(p);
  if (brand) data.brands[brand] = (Number(data.brands[brand]) || 0) + delta * 0.2;

  // 新增维度 1：消费价格带偏好
  const band = priceBandOf(p.price);
  if (band) data.priceBands[band] = (Number(data.priceBands[band]) || 0) + delta * 0.5;
  // 新增维度 2：行为时段偏好（早餐/午餐/下午茶/晚餐/夜宵）
  const hb = hourBucketOf(now);
  data.hours[hb] = (Number(data.hours[hb]) || 0) + delta * 0.4;
  // 新增维度 3：优惠/活动敏感度
  const promoDelta = delta * 0.5;
  data.promoTotal = (Number(data.promoTotal) || 0) + promoDelta;
  if (hasPromoSignal(p)) data.promoHit = (Number(data.promoHit) || 0) + promoDelta;
  // 新增维度 4：附近消费偏好（≤3km 真实距离商品）
  const distRaw = p.distanceKm;
  const dist = (distRaw === null || distRaw === undefined || distRaw === '') ? NaN : Number(distRaw);
  if (Number.isFinite(dist) && dist >= 0) {
    const nearDelta = delta * 0.35;
    data.nearTotal = (Number(data.nearTotal) || 0) + nearDelta;
    if (dist > 0 && dist <= 3) data.nearHit = (Number(data.nearHit) || 0) + nearDelta;
  }
  // 新增维度 5：强消费意向（只有去下单/下单行为才累计，权重显著高于浏览）
  if (kind === 'jump' || kind === 'order') {
    const intentDelta = kind === 'order' ? 3 : 2;
    tags.forEach((t, i) => {
      data.intentTags[t] = (Number(data.intentTags[t]) || 0) + (i === 0 ? intentDelta : intentDelta * 0.4);
    });
    if (cat) data.intentCategories[cat] = (Number(data.intentCategories[cat]) || 0) + intentDelta * 0.8;
    if (brand) data.intentBrands[brand] = (Number(data.intentBrands[brand]) || 0) + intentDelta * 0.6;
  }
  if (kind === 'jump' || kind === 'order') data.jumps = (Number(data.jumps) || 0) + 1;
  else data.views = (Number(data.views) || 0) + 1;
  normalize(data);
  write(data);
}

function trackView(p) { track(p, 'view'); }
function trackJump(p) { track(p, 'jump'); }

/** 新增维度 6：搜索词兴趣（确认搜索/点选联想词时记录，重复搜索权重累加） */
function normalizeSearchKeyword(kw) {
  return String(kw || '').toLowerCase().replace(/[\s\r\n\t]+/g, ' ').replace(/[，。,.!?！？、~～"'“”‘’()（）【】\[\]]/g, '').trim().slice(0, 24);
}
function trackSearch(kw) {
  const k = normalizeSearchKeyword(kw);
  if (!k) return;
  const now = Date.now();
  const data = read();
  decay(data, now);
  data.searches[k] = (Number(data.searches[k]) || 0) + 1;
  normalize(data);
  write(data);
}

function trackActivity(act, kind) {
  if (!act) return;
  track({
    scene: act.sceneKey || act.scene || '',
    category: act.category || '',
    title: act.title || '',
    tags: act.tags || [],
    brand: act.platform || ''
  }, kind || 'jump');
}

/** 商品与用户当前偏好的匹配分（0~100）；无偏好记录时返回 0，保持基础排序 */
function score(p) {
  if (!p) return 0;
  const data = readCached();
  if (!data.updatedAt) return 0;
  const now = Date.now();
  const f = Math.pow(0.5, Math.max(0, now - data.updatedAt) / HALF_LIFE_MS);
  if (f <= 0) return 0;
  const tags = inferTags(p);
  const tagEff = {};
  let maxTag = 0;
  Object.keys(data.tags || {}).forEach(k => {
    const w = (Number(data.tags[k]) || 0) * f;
    if (w > 0) { tagEff[k] = w; if (w > maxTag) maxTag = w; }
  });
  let s = 0;
  if (tags.length && maxTag > 0) {
    tags.forEach((t, i) => {
      const direct = (tagEff[t] || 0) / maxTag;
      if (direct > 0) s += (i === 0 ? 1 : 0.7) * direct;
      Object.keys(AFFINITY).forEach(seed => {
        const aff = AFFINITY[seed] && AFFINITY[seed][t];
        if (!aff) return;
        const sw = (tagEff[seed] || 0) / maxTag;
        if (sw > 0) s += aff * sw * 0.85 * (i === 0 ? 1 : 0.7);
      });
    });
  }
  // 场景与品类/品牌只做小幅加分，避免压过口味标签
  const sc = sceneOf(p);
  if (sc) {
    let maxScene = 0;
    Object.keys(data.scenes || {}).forEach(k => { maxScene = Math.max(maxScene, (Number(data.scenes[k]) || 0) * f); });
    if (maxScene > 0) s += ((Number(data.scenes[sc]) || 0) * f / maxScene) * 0.18;
  }
  const cat = categoryOf(p);
  if (cat && data.categories && data.categories[cat]) {
    let maxCat = 0;
    Object.keys(data.categories).forEach(k => { maxCat = Math.max(maxCat, (Number(data.categories[k]) || 0) * f); });
    if (maxCat > 0) s += ((Number(data.categories[cat]) || 0) * f / maxCat) * 0.12;
  }
  const brand = brandOf(p);
  if (brand && data.brands && data.brands[brand]) {
    let maxBrand = 0;
    Object.keys(data.brands).forEach(k => { maxBrand = Math.max(maxBrand, (Number(data.brands[k]) || 0) * f); });
    if (maxBrand > 0) s += ((Number(data.brands[brand]) || 0) * f / maxBrand) * 0.1;
  }
  return Math.min(100, s * 60);
}

function topTags(n) {
  const data = readCached();
  const f = data.updatedAt ? Math.pow(0.5, Math.max(0, Date.now() - data.updatedAt) / HALF_LIFE_MS) : 1;
  return Object.keys(data.tags || {}).map(k => ({ key: k, weight: (Number(data.tags[k]) || 0) * f }))
    .sort((a, b) => b.weight - a.weight).slice(0, n || 6);
}

function summary() {
  const data = read();
  return { views: data.views, jumps: data.jumps, updatedAt: data.updatedAt, topTags: topTags(8) };
}

function clear() {
  try { wx.removeStorageSync(KEY); } catch (e) { /* 忽略 */ }
  clearCache();
}

// 时段与品类的常见匹配（用于搜索排序）
const TIME_TAG_HINTS = {
  breakfast: { noodle: 1, cjk: 0.8, burger: 0.8, tea: 0.7, dessert: 0.7, snack: 0.6 },
  lunch: { cjk: 1, noodle: 1, burger: 0.9, hotpot: 0.8, malatang: 0.8, bbq: 0.7 },
  afternoon: { tea: 1, dessert: 1, snack: 0.8, burger: 0.5 },
  dinner: { hotpot: 1, bbq: 1, sichuan: 0.9, buffet: 0.9, malatang: 0.8, cjk: 0.7 },
  latenight: { bbq: 1, malatang: 1, hotpot: 0.9, fun: 0.8, snack: 0.7 }
};
function soldCountOf(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  const m = String(v == null ? '' : v).match(/([\d.]+)\s*(万|w|W)?/);
  if (!m) return 0;
  let n = parseFloat(m[1]);
  if (!Number.isFinite(n)) return 0;
  if (m[2]) n *= 10000;
  return n;
}
function productPriceYuan(p) {
  const v = Number(p && p.price);
  if (Number.isFinite(v) && v > 0) return v;
  const pc = Number(p && p.priceCents);
  return Number.isFinite(pc) && pc > 0 ? pc / 100 : 0;
}

/**
 * 搜索个性化加分（0~100），用于在关键词相关度相近时把用户更可能下单的商品排前：
 * 维度：强消费意向(去下单/下单) 30 + 既有偏好 15 + 价格带 12 + 搜索词兴趣 15
 *      + 时段 8 + 附近偏好 8 + 优惠偏好 5 + 质量(评分/销量) 5 + 返利/佣金倾向 10
 */
function searchBoost(p, kw) {
  if (!p) return 0;
  const data = readCached();
  if (!data || !data.updatedAt) return 0;
  const now = Date.now();
  const f = Math.pow(0.5, Math.max(0, now - data.updatedAt) / HALF_LIFE_MS);
  if (!(f > 0)) return 0;
  const tags = inferTags(p);
  const cat = categoryOf(p);
  const brand = brandOf(p);
  let total = 0;

  // 1) 强消费意向 30：用户去下单/下单过的口味与品类重点加权
  let intent = 0;
  const itTags = data.intentTags || {};
  let maxIT = 0;
  Object.keys(itTags).forEach(k => { maxIT = Math.max(maxIT, (Number(itTags[k]) || 0) * f); });
  if (maxIT > 0) {
    tags.forEach((t, i) => {
      const factor = i === 0 ? 1 : 0.75;
      const direct = ((Number(itTags[t]) || 0) * f) / maxIT;
      if (direct > 0) intent = Math.max(intent, direct * factor);
      Object.keys(AFFINITY).forEach(seed => {
        const aff = AFFINITY[seed] && AFFINITY[seed][t];
        if (!aff) return;
        const sw = ((Number(itTags[seed]) || 0) * f) / maxIT;
        if (sw > 0) intent = Math.max(intent, sw * aff * 0.85 * factor);
      });
    });
  }
  const itCats = data.intentCategories || {};
  let maxIC = 0;
  Object.keys(itCats).forEach(k => { maxIC = Math.max(maxIC, (Number(itCats[k]) || 0) * f); });
  if (cat && maxIC > 0 && itCats[cat]) intent = Math.max(intent, 0.85 * ((Number(itCats[cat]) || 0) * f) / maxIC);
  const itBrands = data.intentBrands || {};
  let maxIB = 0;
  Object.keys(itBrands).forEach(k => { maxIB = Math.max(maxIB, (Number(itBrands[k]) || 0) * f); });
  if (brand && maxIB > 0 && itBrands[brand]) intent = Math.max(intent, 0.8 * ((Number(itBrands[brand]) || 0) * f) / maxIB);
  total += Math.min(1, intent) * 30;

  // 2) 既有浏览偏好（含口味相似扩散）
  total += Math.min(100, score(p)) * 0.15;

  // 3) 价格带偏好 12
  const pBand = priceBandOf(productPriceYuan(p));
  const pbMap = data.priceBands || {};
  let pbMax = 0;
  Object.keys(pbMap).forEach(k => { pbMax = Math.max(pbMax, (Number(pbMap[k]) || 0) * f); });
  if (pBand && pbMax > 0) {
    const pIdx = PRICE_BAND_KEYS.indexOf(pBand);
    let fit = 0;
    PRICE_BAND_KEYS.forEach((k, idx) => {
      const w = ((Number(pbMap[k]) || 0) * f) / pbMax;
      if (!(w > 0)) return;
      const gap = Math.abs(idx - pIdx);
      const fac = gap === 0 ? 1 : (gap === 1 ? 0.55 : (gap === 2 ? 0.2 : 0));
      fit = Math.max(fit, w * fac);
    });
    total += fit * 12;
  }

  // 4) 历史搜索词兴趣 15
  const sMap = data.searches || {};
  let sMax = 0;
  Object.keys(sMap).forEach(k => { sMax = Math.max(sMax, (Number(sMap[k]) || 0) * f); });
  if (sMax > 0) {
    const cur = normalizeSearchKeyword(kw);
    const text = [p.title, p.brand, p.storeName, p.hotelName, p.category, p.spec, Array.isArray(p.tags) ? p.tags.join(' ') : ''].filter(Boolean).join(' ').toLowerCase();
    let best = 0;
    Object.keys(sMap).forEach(k => {
      if (!k || k === cur) return;
      const w = ((Number(sMap[k]) || 0) * f) / sMax;
      if (w <= 0) return;
      if (text.indexOf(k) >= 0) { best = Math.max(best, w); return; }
      const termTags = inferTags({ title: k });
      if (tags.length && termTags.some(t => tags.indexOf(t) >= 0)) best = Math.max(best, w * 0.8);
    });
    total += best * 15;
  }

  // 5) 时段匹配 8
  const hb = hourBucketOf(now);
  const hMap = data.hours || {};
  let hMax = 0;
  Object.keys(hMap).forEach(k => { hMax = Math.max(hMax, (Number(hMap[k]) || 0) * f); });
  if (hMax > 0 && tags.length) {
    const pref = ((Number(hMap[hb]) || 0) * f) / hMax;
    const hints = TIME_TAG_HINTS[hb] || {};
    let match = 0;
    tags.forEach(t => { if (hints[t]) match = Math.max(match, hints[t]); });
    total += pref * match * 8;
  }

  // 6) 附近偏好 8
  const nearTotal = Number(data.nearTotal || 0) * f;
  const nearHit = Number(data.nearHit || 0) * f;
  const nearRatio = nearTotal > 0.2 ? nearHit / nearTotal : 0.4;
  const pDist = (p.distanceKm === null || p.distanceKm === undefined || p.distanceKm === '') ? NaN : Number(p.distanceKm);
  if (Number.isFinite(pDist) && pDist > 0 && pDist <= 3) total += Math.min(1, nearRatio) * 8;

  // 7) 优惠/活动偏好 5
  const promoTotal = Number(data.promoTotal || 0) * f;
  if (promoTotal > 0.2 && hasPromoSignal(p)) {
    total += Math.min(1, (Number(data.promoHit || 0) * f) / promoTotal) * 5;
  }

  // 8) 质量分 5（评分 + 销量）
  const rtMatch = String(p.rating || '').match(/[\d.]+/);
  const rt = rtMatch ? parseFloat(rtMatch[0]) : (Number(p.goodRate) > 10 ? Number(p.goodRate) / 20 : (Number(p.goodRate) || 0));
  const sold = soldCountOf(p.sold);
  const soldScore = sold >= 1000 ? 1 : (sold >= 200 ? 0.8 : (sold >= 50 ? 0.55 : (sold > 0 ? 0.3 : 0)));
  total += Math.min(1, (Math.min(5, Math.max(0, rt)) / 5) * 0.6 + soldScore * 0.4) * 5;

  // 9) 返利/佣金倾向 10（预计返现金豆占比 / 渠道佣金率越高越优先，兼顾用户实惠与平台佣金）
  const price = productPriceYuan(p);
  const beans = Number(p.estimateBeans) || 0;
  let commScore = 0;
  if (price > 0 && beans > 0) commScore = Math.min(1, (beans / (price * 100)) / 0.25);
  else if (Number(p.netCCents) > 0 && Number(p.priceCents) > 0) commScore = Math.min(1, (Number(p.netCCents) / Number(p.priceCents)) / 0.25);
  const ratePct = Number(p.commissionRate) || (Number(p.feeRateBps) / 100) || 0;
  if (ratePct > 0) commScore = Math.max(commScore, Math.min(1, ratePct / 15));
  total += commScore * 10;

  return Math.round(Math.min(100, Math.max(0, total)));
}

/** 生成给服务端搜索排序用的精简画像（只含维度权重，不含敏感信息） */
function profileForServer(nowMs) {
  const data = read();
  if (!data.updatedAt) return '';
  const now = nowMs || Date.now();
  const f = Math.pow(0.5, Math.max(0, now - data.updatedAt) / HALF_LIFE_MS);
  if (!(f > 0)) return '';
  const pairs = (map, n) => Object.keys(map || {})
    .map(k => [k, Math.round((Number(map[k]) || 0) * f * 100) / 100])
    .filter(x => x[1] > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, n);
  const round2 = v => Math.round((Number(v) || 0) * f * 100) / 100;
  const out = {
    v: 2,
    t: pairs(data.tags, 6),
    c: pairs(data.categories, 5),
    b: pairs(data.brands, 4),
    it: pairs(data.intentTags, 5),
    ic: pairs(data.intentCategories, 4),
    ib: pairs(data.intentBrands, 3),
    pb: pairs(data.priceBands, 3),
    h: pairs(data.hours, 2),
    k: pairs(data.searches, 6),
    pr: [round2(data.promoHit), round2(data.promoTotal)],
    nr: [round2(data.nearHit), round2(data.nearTotal)]
  };
  if (!out.t.length && !out.c.length && !out.b.length && !out.it.length && !out.ic.length && !out.ib.length && !out.pb.length && !out.h.length && !out.k.length) return '';
  try { return JSON.stringify(out); } catch (e) { return ''; }
}

module.exports = {
  KEY, inferTags, track, trackView, trackJump, trackActivity, trackSearch, score, searchBoost,
  profileForServer, topTags, summary, clear, AFFINITY,
  PRICE_BAND_KEYS, PRICE_BAND_EDGES, priceBandOf, hourBucketOf
};
