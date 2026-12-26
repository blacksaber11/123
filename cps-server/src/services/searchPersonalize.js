'use strict';

/**
 * 搜索个性化排序（客户端 prefs.js 同口径）：
 * 客户端记录 6 类行为维度并随搜索请求附带精简画像，服务端在关键词相关度相近时按以下维度把
 * “用户更可能下单且佣金合理”的商品排前：
 * 1) 强消费意向（去下单/下单过的口味、品类、品牌）30
 * 2) 既有浏览偏好（含口味相似扩散）15
 * 3) 价格带偏好 12
 * 4) 历史搜索词兴趣 15
 * 5) 当前时段偏好 8
 * 6) 附近 3 公里偏好 8
 * 7) 优惠/活动偏好 5
 * 8) 质量分（评分+销量）5
 * 9) 返利/佣金倾向 10
 * 相关度仍由 catalog.evaluateProduct 负责，画像分只做同相关度档内的加分（最高 100），不会把无关商品顶上来。
 */

const HALF_LIFE_MS = 14 * 86400000;
const PRICE_BAND_KEYS = ['0-20', '20-50', '50-100', '100-200', '200+'];
const PRICE_BAND_EDGES = [20, 50, 100, 200];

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
const AFFINITY = {
  hotpot: { malatang: 0.85, bbq: 0.45, sichuan: 0.35, buffet: 0.3, noodle: 0.2, cjk: 0.15 },
  malatang: { hotpot: 0.85, noodle: 0.45, sichuan: 0.35, bbq: 0.25 },
  bbq: { hotpot: 0.4, malatang: 0.25, sichuan: 0.25 },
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
const TIME_TAG_HINTS = {
  breakfast: { noodle: 1, cjk: 0.8, burger: 0.8, tea: 0.7, dessert: 0.7, snack: 0.6 },
  lunch: { cjk: 1, noodle: 1, burger: 0.9, hotpot: 0.8, malatang: 0.8, bbq: 0.7 },
  afternoon: { tea: 1, dessert: 1, snack: 0.8, burger: 0.5 },
  dinner: { hotpot: 1, bbq: 1, sichuan: 0.9, buffet: 0.9, malatang: 0.8, cjk: 0.7 },
  latenight: { bbq: 1, malatang: 1, hotpot: 0.9, fun: 0.8, snack: 0.7 }
};

function hourBucketOf(ms) {
  const h = new Date((ms || Date.now()) + 8 * 3600000).getUTCHours();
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
function hasPromoSignal(p) {
  if (!p) return false;
  const pr = p.promo;
  if (pr && typeof pr === 'object' && ((Number(pr.tier) || 0) > 0 || pr.label)) return true;
  if (Number(p.coupon) > 0 || Number(p.couponCents) > 0) return true;
  if (Array.isArray(p.promotionLabels) && p.promotionLabels.length) return true;
  const tagsText = Array.isArray(p.tags) ? p.tags.join(' ') : '';
  return /券|折|特价|秒杀|补贴|满减|买一送一|团购/.test(tagsText);
}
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
function categoryOf(p) { return String((p && (p.merchantCategory || p.category || '')) || '').trim().toLowerCase().slice(0, 24); }
function brandOf(p) { return String((p && (p.brand || p.hotelName || '')) || '').trim().slice(0, 24); }
function normalizeKeyword(kw) {
  return String(kw || '').toLowerCase().replace(/[\s\r\n\t]+/g, ' ').replace(/[，。,.!?！？、~～"'“”‘’()（）【】[\]]/g, '').trim().slice(0, 24);
}

function decodeRaw(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  const s = String(raw).slice(0, 4000);
  if (!s) return null;
  try { return JSON.parse(s); } catch (e) { /* 继续尝试解码 */ }
  try { return JSON.parse(decodeURIComponent(s)); } catch (e) { return null; }
}
function toMap(pairs, lower) {
  const m = {};
  (Array.isArray(pairs) ? pairs : []).forEach((pair) => {
    if (!Array.isArray(pair) || pair[0] === undefined || pair[0] === null) return;
    const v = Number(pair[1]);
    if (!(v > 0)) return;
    let k = String(pair[0]).trim();
    if (!k) return;
    if (lower) k = k.toLowerCase();
    m[k.slice(0, 30)] = v;
  });
  return m;
}
function prepMap(map) {
  let max = 0;
  Object.keys(map).forEach(k => { if (map[k] > max) max = map[k]; });
  return { map, max };
}

/** 解析客户端传来的画像（JSON 字符串或对象）；无效/空画像返回 null */
function parseProfile(raw) {
  const obj = decodeRaw(raw);
  if (!obj || typeof obj !== 'object' || obj.v !== 2) return null;
  const profile = {
    tags: prepMap(toMap(obj.t, true)),
    cats: prepMap(toMap(obj.c, true)),
    brands: prepMap(toMap(obj.b, false)),
    intentTags: prepMap(toMap(obj.it, true)),
    intentCats: prepMap(toMap(obj.ic, true)),
    intentBrands: prepMap(toMap(obj.ib, false)),
    priceBands: toMap(obj.pb, false),
    hours: prepMap(toMap(obj.h, false)),
    searches: prepMap(toMap(obj.k, true)),
    promo: Array.isArray(obj.pr) ? [Number(obj.pr[0]) || 0, Number(obj.pr[1]) || 0] : [0, 0],
    nearby: Array.isArray(obj.nr) ? [Number(obj.nr[0]) || 0, Number(obj.nr[1]) || 0] : [0, 0]
  };
  const hasAny = [profile.tags, profile.cats, profile.brands, profile.intentTags, profile.intentCats,
    profile.intentBrands, profile.hours, profile.searches].some(m => m.max > 0)
    || Object.keys(profile.priceBands).length > 0
    || profile.promo[1] > 0 || profile.nearby[1] > 0;
  return hasAny ? profile : null;
}

/** 单商品个性化加分（0~100），与客户端 prefs.searchBoost 同口径 */
function bonus(p, profile, opts = {}) {
  if (!p || !profile) return 0;
  const tags = inferTags(p);
  const cat = categoryOf(p);
  const brand = brandOf(p);
  let total = 0;

  // 1) 强消费意向 30
  let intent = 0;
  if (tags.length && profile.intentTags.max > 0) {
    const m = profile.intentTags.map;
    tags.forEach((t, i) => {
      const factor = i === 0 ? 1 : 0.75;
      const direct = (m[t] || 0) / profile.intentTags.max;
      if (direct > 0) intent = Math.max(intent, direct * factor);
      Object.keys(AFFINITY).forEach(seed => {
        const aff = AFFINITY[seed] && AFFINITY[seed][t];
        if (!aff) return;
        const sw = (m[seed] || 0) / profile.intentTags.max;
        if (sw > 0) intent = Math.max(intent, sw * aff * 0.85 * factor);
      });
    });
  }
  if (cat && profile.intentCats.max > 0 && profile.intentCats.map[cat]) {
    intent = Math.max(intent, 0.85 * profile.intentCats.map[cat] / profile.intentCats.max);
  }
  if (brand && profile.intentBrands.max > 0 && profile.intentBrands.map[brand]) {
    intent = Math.max(intent, 0.8 * profile.intentBrands.map[brand] / profile.intentBrands.max);
  }
  total += Math.min(1, intent) * 30;

  // 2) 既有浏览偏好（含相似扩散）15
  let pref = 0;
  if (tags.length && profile.tags.max > 0) {
    const m = profile.tags.map;
    tags.forEach((t, i) => {
      const factor = i === 0 ? 1 : 0.7;
      const direct = (m[t] || 0) / profile.tags.max;
      if (direct > 0) pref = Math.max(pref, direct * factor);
      Object.keys(AFFINITY).forEach(seed => {
        const aff = AFFINITY[seed] && AFFINITY[seed][t];
        if (!aff) return;
        const sw = (m[seed] || 0) / profile.tags.max;
        if (sw > 0) pref = Math.max(pref, sw * aff * 0.85 * factor);
      });
    });
  }
  if (cat && profile.cats.max > 0 && profile.cats.map[cat]) pref = Math.max(pref, 0.6 * profile.cats.map[cat] / profile.cats.max);
  if (brand && profile.brands.max > 0 && profile.brands.map[brand]) pref = Math.max(pref, 0.5 * profile.brands.map[brand] / profile.brands.max);
  total += Math.min(1, pref) * 15;

  // 3) 价格带偏好 12
  const pBand = priceBandOf(productPriceYuan(p));
  const pbKeys = Object.keys(profile.priceBands);
  if (pBand && pbKeys.length) {
    const maxPb = Math.max(...pbKeys.map(k => profile.priceBands[k]));
    const pIdx = PRICE_BAND_KEYS.indexOf(pBand);
    let fit = 0;
    pbKeys.forEach((k) => {
      const idx = PRICE_BAND_KEYS.indexOf(k);
      if (idx < 0) return;
      const w = profile.priceBands[k] / maxPb;
      const gap = Math.abs(idx - pIdx);
      const fac = gap === 0 ? 1 : (gap === 1 ? 0.55 : (gap === 2 ? 0.2 : 0));
      fit = Math.max(fit, w * fac);
    });
    total += fit * 12;
  }

  // 4) 历史搜索词兴趣 15
  if (profile.searches.max > 0) {
    const cur = normalizeKeyword(opts.currentKw || '');
    const text = [p.title, p.brand, p.storeName, p.hotelName, p.category, p.spec, Array.isArray(p.tags) ? p.tags.join(' ') : ''].filter(Boolean).join(' ').toLowerCase();
    let best = 0;
    Object.keys(profile.searches.map).forEach((term) => {
      if (!term || term === cur) return;
      const w = profile.searches.map[term] / profile.searches.max;
      if (w <= 0) return;
      if (text.includes(term)) { best = Math.max(best, w); return; }
      const termTags = inferTags({ title: term });
      if (tags.length && termTags.some(t => tags.indexOf(t) >= 0)) best = Math.max(best, w * 0.8);
    });
    total += best * 15;
  }

  // 5) 时段匹配 8
  const hb = hourBucketOf(opts.nowMs || Date.now());
  if (profile.hours.max > 0 && tags.length) {
    const pref = (profile.hours.map[hb] || 0) / profile.hours.max;
    const hints = TIME_TAG_HINTS[hb] || {};
    let match = 0;
    tags.forEach(t => { if (hints[t]) match = Math.max(match, hints[t]); });
    total += pref * match * 8;
  }

  // 6) 附近偏好 8
  const nearRatio = profile.nearby[1] > 0.2 ? profile.nearby[0] / profile.nearby[1] : 0.4;
  const dRaw = p.distanceKm;
  const dist = (dRaw === null || dRaw === undefined || dRaw === '') ? NaN : Number(dRaw);
  // 附近加分跟随用户当前筛选半径（酒店默认 5km、其它本地场景默认 3km）；距离为 0km 也应加分
  const nearRadiusKm = Number(opts.radiusKm) > 0 ? Math.max(1, Number(opts.radiusKm)) : (p.scene === 'hotel' ? 5 : 3);
  if (Number.isFinite(dist) && dist >= 0 && dist <= nearRadiusKm && !(p.channelKey === 'meituan' && p.catalogScope && p.catalogScope !== 'nearby')) {
    total += Math.min(1, nearRatio) * 8;
  }

  // 7) 优惠偏好 5
  if (profile.promo[1] > 0.2 && hasPromoSignal(p)) {
    total += Math.min(1, profile.promo[0] / profile.promo[1]) * 5;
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

module.exports = {
  HALF_LIFE_MS, PRICE_BAND_KEYS, parseProfile, bonus, inferTags, hourBucketOf, priceBandOf
};
