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

function emptyPrefs() {
  return { tags: {}, scenes: {}, categories: {}, brands: {}, views: 0, jumps: 0, updatedAt: 0 };
}

function read() {
  try {
    const raw = wx.getStorageSync(KEY);
    if (raw && typeof raw === 'object') {
      return {
        tags: raw.tags && typeof raw.tags === 'object' ? raw.tags : {},
        scenes: raw.scenes && typeof raw.scenes === 'object' ? raw.scenes : {},
        categories: raw.categories && typeof raw.categories === 'object' ? raw.categories : {},
        brands: raw.brands && typeof raw.brands === 'object' ? raw.brands : {},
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
  }
  data.updatedAt = now;
}

function normalize(data) {
  const maxTag = Math.max(0, ...Object.keys(data.tags).map(k => Number(data.tags[k]) || 0));
  if (maxTag > MAX_TAG_WEIGHT) {
    const f = MAX_TAG_WEIGHT / maxTag;
    Object.keys(data.tags).forEach(k => { data.tags[k] = Math.round((Number(data.tags[k]) || 0) * f * 1000) / 1000; });
    Object.keys(data.scenes).forEach(k => { data.scenes[k] = Math.round((Number(data.scenes[k]) || 0) * f * 1000) / 1000; });
    Object.keys(data.categories).forEach(k => { data.categories[k] = Math.round((Number(data.categories[k]) || 0) * f * 1000) / 1000; });
    Object.keys(data.brands).forEach(k => { data.brands[k] = Math.round((Number(data.brands[k]) || 0) * f * 1000) / 1000; });
  }
  // 最多保留前 24 个标签 / 12 个场景与品类，避免本地存储无限增长
  const topKeys = (map, n) => Object.keys(map).sort((a, b) => map[b] - map[a]).slice(0, n);
  const tags = {}, scenes = {}, cats = {}, brands = {};
  topKeys(data.tags, 24).forEach(k => { tags[k] = data.tags[k]; });
  topKeys(data.scenes, 12).forEach(k => { scenes[k] = data.scenes[k]; });
  topKeys(data.categories, 12).forEach(k => { cats[k] = data.categories[k]; });
  topKeys(data.brands, 12).forEach(k => { brands[k] = data.brands[k]; });
  data.tags = tags; data.scenes = scenes; data.categories = cats; data.brands = brands;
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
  if (kind === 'jump' || kind === 'order') data.jumps = (Number(data.jumps) || 0) + 1;
  else data.views = (Number(data.views) || 0) + 1;
  normalize(data);
  write(data);
}

function trackView(p) { track(p, 'view'); }
function trackJump(p) { track(p, 'jump'); }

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

module.exports = {
  KEY, inferTags, track, trackView, trackJump, trackActivity, score, topTags, summary, clear, AFFINITY
};
