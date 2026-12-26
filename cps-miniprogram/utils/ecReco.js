/**
 * 底部电商推荐：
 * - 仅电商商品，单次只展示单一平台（京东/淘宝/抖音等之一，不跨平台混排比较）
 * - 该平台商品全量参与推荐，不按城市/发货地过滤
 * - 优先用户点击过的品类
 * - 其次日用品类（高佣金/高返现金豆优先）
 * - 再其次零食类、居家生活类
 */
const catalog = require('./catalog');
const reco = require('./reco');
const prefs = require('./prefs');
const userProfile = require('./userProfile');

// 日化/口腔/洗护/纸品：牙刷牙膏、洗衣液、沐浴洗发、纸品等小额高频刚需，优先展示
const CORE_DAILY_CATS = ['家庭清洁/纸品', '个人护理'];
const CORE_DAILY_RE = /牙膏|牙刷|漱口|口腔|洗发|护发|沐浴|洗衣|柔顺剂|香皂|洗手液|纸巾|抽纸|卫生纸|湿巾|卫生巾|洗洁精|消毒液|驱蚊|身体乳|洁面|洗面奶|面霜|护肤/;
// 零食类
const SNACK_CATS = ['休闲食品', '食品', '食品饮料', '水饮冲调', '生鲜', '粮油调味'];
const SNACK_RE = /零食|坚果|饼干|糕点|糖果|巧克力|薯片|辣条|肉干|果脯|饮料|牛奶|咖啡|茶饮|方便面|速食|自热/;
// 居家生活类
const HOME_CATS = ['家居', '厨具', '家用电器', '居家布艺', '厨房卫浴', '收纳用品', '床上用品', '家居饰品', '家纺', '家具', '灯饰照明', '生活日用', '餐饮具'];
// 衣服鞋子类
const APPAREL_CATS = ['服饰内衣', '女装', '男装', '鞋靴', '运动鞋', '箱包', '内衣裤袜', '童装', '运动服/休闲服装', '时尚饰品', '服饰配件/皮带/帽子/围巾', '孕妇装/孕产妇用品/营养'];
const APPAREL_RE = /T恤|卫衣|外套|夹克|羽绒服|裤|鞋|袜|帽|连衣裙|衬衫|内衣|文胸|睡衣|家居服|运动服/;
// 兼容导出：合并的日用/居家集合
const DAILY_CATS = CORE_DAILY_CATS.concat(HOME_CATS);

/** 商品归类：daily 日化/口腔/洗衣/纸品 → snack 零食 → home 居家 → apparel 衣服鞋子 → other */
function classifyCat(p) {
  const c = String((p && p.category) || '').trim();
  const t = String((p && (p.title || '')) || '');
  if (userProfile.isDigital(p)) return 'digital';
  if (CORE_DAILY_CATS.indexOf(c) >= 0 || CORE_DAILY_RE.test(t)) return 'daily';
  if (SNACK_CATS.indexOf(c) >= 0 || SNACK_RE.test(t)) return 'snack';
  if (APPAREL_CATS.indexOf(c) >= 0 || APPAREL_RE.test(t)) return 'apparel';
  if (HOME_CATS.indexOf(c) >= 0) return 'home';
  return 'other';
}

function classTier(cls) {
  return cls === 'digital' ? 200 : cls === 'daily' ? 400 : cls === 'snack' ? 320 : cls === 'home' ? 260 : cls === 'apparel' ? 200 : 100;
}

function categoryTier(p, clickedCats) {
  const c = String((p && p.category) || '').trim();
  let score = classTier(classifyCat(p));
  if (clickedCats && c && clickedCats[c]) score += 1000;
  return score;
}

/**
 * 对电商候选排序（导出便于单元测试）：
 * - 先过滤明显不合适的品类（花草种子、男性/未设性别不推卫生巾、年轻人不推轮椅等）；
 * - 冷启动（无行为数据）：按本地性别/年龄段推荐便宜的数据线、零食、日化用品；
 * - 有本地行为数据后：以用户实际点击/偏好为主，优先点击过的品类与相似商品。
 */
function rankEc(list, hist, platformLimit) {
  const history = hist || [];
  const clickedCats = {};
  history.forEach(h => { if (h && h.category) clickedCats[String(h.category)] = true; });
  const profile = userProfile.get();
  const warm = userProfile.behaviorActive(history.length, prefs.summary());
  let arr = (list || []).filter(p => p && (p.scene === 'ec' || p.scene == null));
  if (platformLimit) arr = arr.filter(p => p.platform === platformLimit);
  arr = arr.filter(p => !userProfile.isExcluded(p, profile));
  return arr
    .map((p, i) => {
      const cat = String((p && p.category) || '').trim();
      return {
        p, i,
        clicked: clickedCats[cat] ? 1 : 0,
        band: catalog.priceAcceptance ? catalog.priceAcceptance(p) : 0,
        persona: warm ? 0 : userProfile.personaScore(p, profile),
        interest: warm ? reco.interestScore(p, history) : 0,
        tier: categoryTier(p, clickedCats),
        pref: prefs.score(p),
        c: catalog.beansScore(p)
      };
    })
    .sort((a, b) => {
      if (a.clicked !== b.clicked) return b.clicked - a.clicked;
      if (!warm && a.persona !== b.persona) return b.persona - a.persona;
      if (warm && a.interest !== b.interest) return b.interest - a.interest;
      return (b.band - a.band) || (b.pref - a.pref) || (b.tier - a.tier) || (b.c - a.c) || (a.i - b.i);
    })
    .map(x => x.p);
}

/** 选出本次推荐展示的单一电商平台（优先用户点过的平台，否则京东） */
function pickPlatform(hist) {
  const platforms = (catalog.platformsForScene && catalog.platformsForScene('ec')) || ['京东', '淘宝'];
  const counts = {};
  (hist || []).forEach(h => { if (h && h.platform) counts[h.platform] = (counts[h.platform] || 0) + 1; });
  let best = platforms[0] || '京东';
  let bestCount = counts[best] || 0;
  platforms.forEach(pl => { if ((counts[pl] || 0) > bestCount) { bestCount = counts[pl]; best = pl; } });
  return best;
}

/**
 * 选出本次推荐展示的单一电商平台：在可选平台里挑商品最多的那个（同数量时再按用户点击偏好），
 * 避免锁定的平台只剩一两个商品时反复推荐同一件；仍然只展示这一个平台的商品。
 */
function pickEcPlatform(list, hist) {
  const poolCounts = {};
  (list || []).forEach(p => { if (p && p.platform) poolCounts[p.platform] = (poolCounts[p.platform] || 0) + 1; });
  const platforms = Object.keys(poolCounts);
  if (!platforms.length) return pickPlatform(hist);
  const histCounts = {};
  (hist || []).forEach(h => { if (h && h.platform) histCounts[h.platform] = (histCounts[h.platform] || 0) + 1; });
  platforms.sort((a, b) => (poolCounts[b] - poolCounts[a]) || ((histCounts[b] || 0) - (histCounts[a] || 0)) || String(a).localeCompare(String(b), 'zh-CN'));
  return platforms[0];
}

// 不同页面使用不同起始偏移（尽量错开，避免各页底部“猜你喜欢”看起来一样）
const PAGE_SHIFT = {
  orders: 0, mine: 173, promoter: 347, search: 521, home: 89, benefits: 613, groupbuy: 277,
  product: 431, 'scene-waimai': 97, 'scene-instant': 389, 'scene-groupbuy': 223,
  'scene-hotel': 467, 'scene-ticket': 149, 'scene-movie': 701,
  'scene-travel': 83, 'scene-ride': 311, 'scene-express': 577, 'scene-software': 641, rebate: 733
};

/** 未登记的页面也按页面 key 生成稳定且互不相同的偏移，避免所有新页面都从第 0 个商品开始 */
function pageShift(pageKey) {
  const key = String(pageKey || '');
  if (Object.prototype.hasOwnProperty.call(PAGE_SHIFT, key)) return PAGE_SHIFT[key];
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % 9973;
}

function rotate(arr, shift) {
  if (!arr.length) return arr;
  const s = ((shift % arr.length) + arr.length) % arr.length;
  return arr.slice(s).concat(arr.slice(0, s));
}

/**
 * 生成完整推荐序列（永不耗尽的商品池）：
 * 点击品类优先 → 日化/口腔/洗衣/纸品（3 个）穿插零食（1 个），每第 4 轮把零食位换成衣服鞋子
 * → 日化耗尽后再按 零食 → 衣服鞋子 → 居家 → 其他依次补齐。
 * 全部商品已通过价格底线过滤（比官网贵的不展示），且按接受区间 → 佣金排序。
 */
function buildStream(pageKey) {
  const hist = reco.history();
  const profile = userProfile.get();
  const warm = userProfile.behaviorActive(hist.length, prefs.summary());
  // searchProducts 已过滤价格不划算商品（含返现后仍低于原价）；电商不限城市/发货地，单次只展示单一平台
  const all = catalog.searchProducts('', 'ec').filter(p => p && p.recommendable !== false);
  const platform = pickEcPlatform(all, hist);
  const ranked = rankEc(all, hist, platform);
  if (!ranked.length) return [];
  const clickedCats = {};
  (hist || []).forEach(h => { if (h && h.category) clickedCats[String(h.category)] = true; });
  const isClicked = p => !!clickedCats[String((p && p.category) || '').trim()];
  const clicked = ranked.filter(isClicked);
  const buckets = { digital: [], daily: [], snack: [], home: [], apparel: [], other: [] };
  ranked.forEach(p => {
    if (isClicked(p)) return;
    if (userProfile.isExcluded(p, profile)) return;
    buckets[classifyCat(p)].push(p);
  });
  const bandOf = p => (catalog.priceAcceptance ? catalog.priceAcceptance(p) : 0);
  Object.keys(buckets).forEach(k => {
    buckets[k] = buckets[k].map((p, i) => ({
      p, i, band: bandOf(p), pref: prefs.score(p),
      persona: warm ? 0 : userProfile.personaScore(p, profile)
    }))
      .sort((a, b) => (warm
        ? ((b.pref - a.pref) || (b.band - a.band))
        : ((b.persona - a.persona) || (b.band - a.band))) || (a.i - b.i)).map(x => x.p);
  });
  const idx = { digital: 0, daily: 0, snack: 0, home: 0, apparel: 0, other: 0 };
  const mixed = [];
  const take = (key, count) => {
    let n = 0;
    while (n < count && idx[key] < buckets[key].length) {
      mixed.push(buckets[key][idx[key]]);
      idx[key] += 1;
      n += 1;
    }
    return n;
  };
  let round = 0;
  let guard = 0;
  while (guard < 100000) {
    guard += 1;
    const remaining = Object.keys(buckets).reduce((s, k) => s + (buckets[k].length - idx[k]), 0);
    if (!remaining) break;
    if (!warm) {
      // 冷启动：便宜数据线 1 + 零食 2 + 日化 3 依次穿插，符合“数据线 / 零食 / 日化”的默认推荐
      const took = take('digital', 1) + take('snack', 2) + take('daily', 3);
      if (!took) {
        if (!take('home', 2)) {
          if (!take('apparel', 2)) take('other', 2);
        }
      }
    } else if (idx.daily < buckets.daily.length) {
      take('daily', 3);
      const accent = (round % 4 === 3) ? 'apparel' : 'snack';
      if (!take(accent, 1)) { if (!take('snack', 1)) take('apparel', 1); }
    } else if (!take('snack', 2)) {
      if (!take('apparel', 2)) {
        if (!take('home', 2)) {
          if (!take('digital', 2)) take('other', 2);
        }
      }
    }
    round += 1;
  }
  const shift = pageShift(pageKey);
  // 默认推荐不再混入本地生活商品：本地生活页面由 recommendContextPage 按同场景/同品类单独生成
  return [...rotate(clicked, shift), ...rotate(mixed, shift)];
}

/**
 * 分页取推荐商品（底部推荐无限刷新）：
 * - pageKey 区分页面：orders / mine / promoter 起始位置不同
 * - offset 按批递增；超过商品池长度后自动换起点继续循环，永不“到头”
 */
function recommendPage(pageKey, offset, limit) {
  const n = Math.max(1, Number(limit) || 8);
  const seq = buildStream(pageKey);
  const total = seq.length;
  if (!total) return [];
  const rawOffset = Math.max(0, Number(offset) || 0);
  const cycle = Math.floor(rawOffset / total);
  let start = ((rawOffset % total) + cycle * 3) % total;
  const out = [];
  const seen = new Set();
  for (let k = 0; k < n && out.length < total; k++) {
    const item = seq[(start + k) % total];
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

/**
 * 搜索页“猜你喜欢”推荐序列：
 * - 点击过的品类优先（匹配用户习惯）
 * - 其余以零食类 / 衣服类为主交替穿插，保证品类多样
 * - 零食/衣服耗尽后回落到日用品、居家、其他
 */
function buildSearchStream(seed) {
  const hist = reco.history();
  const profile = userProfile.get();
  const warm = userProfile.behaviorActive(hist.length, prefs.summary());
  // searchProducts 已过滤价格不划算商品（含返现后仍低于原价）；电商不限城市/发货地，单次只展示单一平台
  const all = catalog.searchProducts('', 'ec').filter(p => p && p.recommendable !== false);
  const platform = pickEcPlatform(all, hist);
  const ranked = rankEc(all, hist, platform);
  if (!ranked.length) return [];
  const clickedCats = {};
  (hist || []).forEach(h => { if (h && h.category) clickedCats[String(h.category)] = true; });
  const isClicked = p => !!clickedCats[String((p && p.category) || '').trim()];
  const clicked = ranked.filter(isClicked).filter(p => !userProfile.isExcluded(p, profile));
  const buckets = { digital: [], snack: [], apparel: [], daily: [], home: [], other: [] };
  ranked.forEach(p => {
    if (isClicked(p)) return;
    if (userProfile.isExcluded(p, profile)) return;
    buckets[classifyCat(p)].push(p);
  });
  const bandOf = p => (catalog.priceAcceptance ? catalog.priceAcceptance(p) : 0);
  Object.keys(buckets).forEach(k => {
    buckets[k] = buckets[k].map((p, i) => ({
      p, i, band: bandOf(p), pref: prefs.score(p),
      persona: warm ? 0 : userProfile.personaScore(p, profile)
    }))
      .sort((a, b) => (warm
        ? ((b.pref - a.pref) || (b.band - a.band))
        : ((b.persona - a.persona) || (b.band - a.band))) || (a.i - b.i)).map(x => x.p);
  });
  const idx = { digital: 0, snack: 0, apparel: 0, daily: 0, home: 0, other: 0 };
  const s = Number(seed) || 0;
  const jump = s ? ((s * 7919) % 100003) : 0;
  const shift = pageShift('search') + jump;
  if (!warm) {
    // 冷启动：便宜数据线 + 零食 + 日化为主，衣服/居家/其他兜底
    const headCold = [];
    let guardC = 0;
    while (guardC < 100000 && (idx.digital < buckets.digital.length || idx.snack < buckets.snack.length || idx.daily < buckets.daily.length)) {
      guardC += 1;
      let got = 0;
      ['digital', 'snack', 'daily'].forEach(k => {
        const quota = k === 'digital' ? 1 : k === 'snack' ? 2 : 3;
        for (let n = 0; n < quota && idx[k] < buckets[k].length; n++) { headCold.push(buckets[k][idx[k]]); idx[k] += 1; got += 1; }
      });
      if (!got) break;
    }
    const tailCold = [];
    let guardD = 0;
    while ((idx.apparel < buckets.apparel.length || idx.home < buckets.home.length || idx.other < buckets.other.length) && guardD < 100000) {
      guardD += 1;
      let took = 0;
      if (idx.apparel < buckets.apparel.length) { tailCold.push(buckets.apparel[idx.apparel]); idx.apparel += 1; took += 1; }
      if (idx.home < buckets.home.length) { tailCold.push(buckets.home[idx.home]); idx.home += 1; took += 1; }
      if (idx.other < buckets.other.length) { tailCold.push(buckets.other[idx.other]); idx.other += 1; took += 1; }
      if (!took) break;
    }
    return [...rotate(clicked, shift), ...rotate(headCold, shift), ...tailCold];
  }
  // 行为模式主段：按本地偏好权重排序后，零食与衣服按各自数量比例均匀穿插（约 2:1）
  const head = [];
  const sn = buckets.snack.length;
  const ap = buckets.apparel.length;
  while (idx.snack < sn || idx.apparel < ap) {
    if (idx.snack >= sn) { head.push(buckets.apparel[idx.apparel]); idx.apparel += 1; continue; }
    if (idx.apparel >= ap) { head.push(buckets.snack[idx.snack]); idx.snack += 1; continue; }
    if ((idx.snack + 1) * ap <= (idx.apparel + 1) * sn) { head.push(buckets.snack[idx.snack]); idx.snack += 1; }
    else { head.push(buckets.apparel[idx.apparel]); idx.apparel += 1; }
  }
  // 兜底段：再补日化、数据线、居家、其他
  const tail = [];
  let guard2 = 0;
  while ((idx.daily < buckets.daily.length || idx.digital < buckets.digital.length || idx.home < buckets.home.length || idx.other < buckets.other.length) && guard2 < 100000) {
    guard2 += 1;
    let took = 0;
    if (idx.daily < buckets.daily.length) { tail.push(buckets.daily[idx.daily]); idx.daily += 1; took += 1; }
    if (idx.digital < buckets.digital.length) { tail.push(buckets.digital[idx.digital]); idx.digital += 1; took += 1; }
    if (idx.home < buckets.home.length) { tail.push(buckets.home[idx.home]); idx.home += 1; took += 1; }
    if (idx.other < buckets.other.length) { tail.push(buckets.other[idx.other]); idx.other += 1; took += 1; }
    if (!took) break;
  }
  return [...rotate(clicked, shift), ...rotate(head, shift), ...tail];
}

/**
 * 搜索页分页取“猜你喜欢”：
 * - seed 每次搜索重新生成，保证每次额外追加的商品起点不同、不总是一样
 * - offset 递增实现无限刷新
 */
function recommendSearchPage(offset, limit, seed) {
  const n = Math.max(1, Number(limit) || 8);
  const seq = buildSearchStream(seed);
  const total = seq.length;
  if (!total) return [];
  const rawOffset = Math.max(0, Number(offset) || 0);
  const cycle = Math.floor(rawOffset / total);
  const start = ((rawOffset % total) + cycle * 3) % total;
  const out = [];
  const seen = new Set();
  for (let k = 0; k < n && out.length < total; k++) {
    const item = seq[(start + k) % total];
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

/* ===================== 按页面已展示品类生成“猜你喜欢” ===================== */
// 本地生活场景集合（与电商完全隔离：本地生活页面推荐只补同场景/同品类本地商品，电商页面只补同品类电商商品）
const LOCAL_RECO_SCENES = ['waimai', 'groupbuy', 'instant', 'hotel', 'ticket', 'movie', 'express', 'software', 'ride', 'travel'];
// 相关场景兜底：机票火车→景区→酒店；景区→酒店；酒店→景区；电影→餐饮团购；外卖/团购/闪购互相关联；出行→景区/酒店；快递/会员→电商/闪购
const SCENE_FALLBACKS = {
  travel: ['ticket', 'hotel', 'groupbuy'],
  ticket: ['hotel', 'groupbuy'],
  hotel: ['ticket', 'groupbuy'],
  movie: ['groupbuy'],
  waimai: ['groupbuy', 'instant'],
  groupbuy: ['waimai', 'ticket'],
  instant: ['waimai', 'groupbuy'],
  ride: ['ticket', 'hotel'],
  express: ['ec', 'instant'],
  software: ['ec']
};
function parseIdSet(v) {
  if (!v) return null;
  const arr = Array.isArray(v) ? v : String(v).split(',');
  const set = new Set();
  arr.forEach(x => { const s = String(x || '').trim(); if (s) set.add(s); });
  return set.size ? set : null;
}

function sameScenePlatform(p, platform, scene) {
  if (!p || !platform) return true;
  if (scene === 'waimai' || scene === 'instant') {
    return p.platform === platform || (catalog.waimaiPlatformKey && catalog.waimaiPlatformKey(p.platform) === catalog.waimaiPlatformKey(platform));
  }
  return p.platform === platform;
}

/** 场景内商品类别：外卖/闪购按外卖品类，团购/打车按商家类别，酒店按酒店/民宿，其余直接用 product.category */
function localCategoryOf(p, scene) {
  if (!p) return '';
  if (scene === 'waimai' || scene === 'instant') return catalog.wmCategoryOf(p);
  if (scene === 'groupbuy' || scene === 'ride') return catalog.merchantCategory(p, scene);
  if (scene === 'hotel') {
    const txt = [p.title, p.brand, p.storeName, p.hotelName, p.spec, p.category].filter(Boolean).join(' ');
    return /民宿|公寓|客栈|青旅|小院|别墅|木屋|民舍|inn/i.test(txt) ? '民宿' : '酒店';
  }
  return String(p.category || '');
}

/** 取某场景下当前城市/平台可售商品（searchProducts 已做城市、价格底线过滤） */
function scenePool(scene, platform) {
  let list = (catalog.searchProducts('', scene) || []).filter(p => p && p.recommendable !== false && sameScenePlatform(p, platform, scene));
  list = catalog.dedupeOffersExact(list);
  return list;
}
/** 相关场景兜底池：优先同平台，该平台在此场景没有供给时放宽到全平台，避免相关推荐整块为空 */
function fallbackScenePool(scene, platform) {
  let list = scenePool(scene, platform);
  if (!list.length && platform) list = scenePool(scene, '');
  return list;
}

/** 单场景推荐：同品类优先 → 同场景其他品类 → 同大类场景（酒店/门票），绝不跨电商 */
function buildSceneStream(scene, platform, category, seed) {
  const hist = reco.history();
  const s = Number(seed) || 1;
  const seen = new Set();
  const out = [];
  const push = list => {
    (list || []).forEach(p => {
      if (!p || seen.has(String(p.id))) return;
      seen.add(String(p.id));
      out.push(p);
    });
  };
  if (scene === 'ec') {
    // 电商推荐单次只展示单一平台：优先页面当前平台，否则挑商品最多的平台；不按城市/发货地过滤
    const all = scenePool('ec', '');
    let ecPlat = String(platform || '').trim();
    if (!ecPlat || !all.some(p => p && p.platform === ecPlat)) ecPlat = pickEcPlatform(all, hist);
    const ranked = rankEc(all, hist, ecPlat);
    const cat = String(category || '').trim();
    if (cat && cat !== '全部') push(ranked.filter(p => String(p.category || '').trim() === cat));
    push(ranked);
    return out;
  }
  let pool = scenePool(scene, platform);
  if (!pool.length && platform) pool = scenePool(scene, '');
  // 所有本地功能统一排序：本地城市优先 → 当地销量高优先 → 用户点击习惯（不再按门店打散）
  const base = catalog.sortLocalList(pool, { seed: s, hist });
  const cat = String(category || '').trim();
  if (cat && cat !== '全部') push(base.filter(p => localCategoryOf(p, scene) === cat));
  push(base);
  (SCENE_FALLBACKS[scene] || []).forEach(fb => {
    const fbPool = fallbackScenePool(fb, platform);
    const fbBase = catalog.sortLocalList(fbPool, { seed: s, hist });
    push(fbBase);
  });
  return out;
}

/** 首页/分组推荐：按页面实际展示的分组（brand/food/fun/trip/home）取同一分类、同一平台的其他商品，品类轮询混排 */
function buildHomeStream(platform, seed, homeCatsRaw) {
  const hist = reco.history();
  const s = Number(seed) || 1;
  const keys = String(homeCatsRaw || '').split(',').map(x => x.trim()).filter(Boolean);
  const cats = keys.length ? keys : ['brand', 'food', 'fun', 'trip'];
  const lists = [];
  const seenKey = new Set();
  cats.forEach(k => {
    if (seenKey.has(k)) return;
    seenKey.add(k);
    if (k === 'brand') {
      lists.push(catalog.sortLocalList(scenePool('groupbuy', platform), { seed: s, hist }));
      return;
    }
    let pool = catalog.homeFeed(k).filter(p => p && p.recommendable !== false && (!platform || p.platform === platform));
    pool = catalog.dedupeOffersExact(pool.filter(catalog.isFairPrice));
    lists.push(catalog.sortLocalList(pool, { seed: s, hist }));
  });
  const out = [];
  const seen = new Set();
  let guard = 0;
  while (guard < 100000) {
    guard += 1;
    let took = 0;
    for (const list of lists) {
      while (list.length) {
        const p = list.shift();
        if (!p || seen.has(String(p.id))) continue;
        seen.add(String(p.id));
        out.push(p);
        took += 1;
        break;
      }
    }
    if (!took) break;
  }
  if (!out.length) {
    // 兜底：首页分组暂未就绪或当前平台无可用商品时，放宽平台限制补本地生活商品，仍为空再回退通用推荐
    const local = catalog.sortLocalList(scenePool('groupbuy', ''), { seed: s, hist });
    if (local.length) return local;
    return buildStream('home');
  }
  return out;
}

/** 分组页（人气美食/休闲玩乐/周末出游/居家好物/大牌）按页面展示的同一分类补位 */
function buildGroupStream(homeCat, platform, seed) {
  const cat = String(homeCat || '').trim();
  if (cat === 'home') return buildSceneStream('ec', platform, '', seed);
  if (cat === 'brand' || !cat) return buildSceneStream('groupbuy', platform, '', seed);
  const hist = reco.history();
  const s = Number(seed) || 1;
  let pool = catalog.homeFeed(cat).filter(p => p && p.recommendable !== false && (!platform || p.platform === platform));
  if (cat === 'food' && !pool.length) {
    // 同城美食供给不足时回退到本地生活其他品类，避免“我的”页底部推荐整块消失
    pool = catalog.homeFeed('fun').concat(catalog.homeFeed('trip')).filter(p => p && p.recommendable !== false && (!platform || p.platform === platform));
  }
  pool = catalog.dedupeOffersExact(pool.filter(catalog.isFairPrice));
  return catalog.sortLocalList(pool, { seed: s, hist });
}

function contextStream(opts) {
  const o = opts || {};
  const mode = String(o.mode || '');
  const scene = String(o.scene || '').trim();
  const platform = String(o.platform || '').trim();
  const category = String(o.category || '').trim();
  const homeCat = String(o.homeCat || '').trim();
  const seed = Number(o.seed) || 1;
  if (mode === 'home') return buildHomeStream(platform, seed, o.homeCats);
  if (mode === 'group') return buildGroupStream(homeCat, platform, seed);
  if ((mode === 'scene' || mode === 'product') && scene) return buildSceneStream(scene, platform, category, seed);
  return buildStream(o.pageKey || 'page');
}

// 推荐流构建成本较高：同上下文/同目录版本/同行为深度复用结果，最多缓存 6 份；excludeIds 在缓存后过滤
const ctxStreamCache = new Map();
function cachedContextStream(opts) {
  const o = opts || {};
  let profileStamp = '';
  try {
    const st = catalog.getState();
    const prof = userProfile.get();
    profileStamp = `${(st && st.updatedAt) || 0}|${(st && st.products && st.products.length) || 0}|${(st && st.cacheScope) || ''}|${reco.history().length}|${(prof && prof.updatedAt) || 0}`;
  } catch (e) { profileStamp = ''; }
  const key = [o.mode || '', o.scene || '', o.platform || '', o.category || '', o.homeCat || '', o.homeCats || '', Number(o.seed) || 1, profileStamp].join('|');
  if (ctxStreamCache.has(key)) {
    const hit = ctxStreamCache.get(key);
    if (hit && hit.length) return hit;
    ctxStreamCache.delete(key);
  }
  const stream = contextStream(o);
  // 不缓存空结果，避免目录尚未加载完成时把空推荐流缓存住导致“猜你喜欢”整块不显示
  if (!stream || !stream.length) return stream || [];
  if (ctxStreamCache.size >= 6) {
    const first = ctxStreamCache.keys().next().value;
    ctxStreamCache.delete(first);
  }
  ctxStreamCache.set(key, stream);
  return stream;
}

/**
 * 按页面上下文分页取“猜你喜欢”：
 * - mode=scene/product：同场景同平台、同品类优先（本地生活只补本地生活，电商只补同平台/同品类电商）
 * - mode=home：首页展示的本地生活品类
 * - mode=group：分组页同一首页分类
 * - 未指定 mode：电商推荐（仅电商商品，不混入本地生活）
 */
function recommendContextPage(opts, offset, limit) {
  const o = opts || {};
  const n = Math.max(1, Number(limit) || 8);
  let seq = cachedContextStream(o);
  if (!seq || !seq.length) return [];
  const exclude = parseIdSet(o.excludeIds);
  if (o.excludeId) {
    if (!exclude) exclude = new Set();
    exclude.add(String(o.excludeId));
  }
  if (exclude && exclude.size) seq = seq.filter(p => p && !exclude.has(String(p.id)));
  const total = seq.length;
  if (!total) return [];
  // 不整体旋转推荐流：必须保持「同品类优先 → 同场景其他 → 同大类兜底」的顺序，只按 offset 顺次分页
  const rawOffset = Math.max(0, Number(offset) || 0);
  // 有明确上下文的推荐（首页/分组/场景/搜索）商品池有限：翻到底就停止，不把同几件商品反复循环展示
  if (rawOffset >= total && (String(o.mode || '') || String(o.pageKey || '') === 'search')) return [];
  const cycle = Math.floor(rawOffset / total);
  const start = ((rawOffset % total) + cycle * 3) % total;
  const out = [];
  const seen = new Set();
  for (let k = 0; k < n && out.length < total; k++) {
    const item = seq[(start + k) % total];
    if (seen.has(String(item.id))) continue;
    seen.add(String(item.id));
    out.push(item);
  }
  return out;
}

function recommend(limit) {
  return recommendPage('mine', 0, limit);
}

module.exports = {
  recommend, recommendPage, recommendSearchPage, recommendContextPage,
  buildStream, buildSearchStream, buildSceneStream, buildHomeStream, buildGroupStream,
  rankEc, pickPlatform, pickEcPlatform, categoryTier, classifyCat, localCategoryOf,
  DAILY_CATS, SNACK_CATS, HOME_CATS, APPAREL_CATS, LOCAL_RECO_SCENES
};
