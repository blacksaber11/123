/**
 * 底部电商推荐：
 * - 仅电商商品（京东/淘宝，单次只展示一个平台，不跨平台混排比较）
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

// 不同页面使用不同起始偏移（尽量错开，避免各页底部“猜你喜欢”看起来一样）
const PAGE_SHIFT = {
  orders: 0, mine: 173, promoter: 347, search: 521, home: 89, benefits: 613, groupbuy: 277,
  product: 431, 'scene-waimai': 97, 'scene-instant': 389, 'scene-groupbuy': 223,
  'scene-hotel': 467, 'scene-ticket': 149, 'scene-movie': 701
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
  const platform = pickPlatform(hist);
  const profile = userProfile.get();
  const warm = userProfile.behaviorActive(hist.length, prefs.summary());
  // searchProducts 已过滤价格不划算商品（含返现后仍低于原价）
  const all = catalog.searchProducts('', 'ec');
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
  let seq = [...rotate(clicked, shift), ...rotate(mixed, shift)];
  // 所有页面底部“猜你喜欢”统一电商 + 本地生活混排（外卖 / 团购 / 闪购），点进去可直接下单
  const localPool = [];
  const seenLocal = new Set();
  ['groupbuy', 'waimai', 'instant'].forEach(sc => {
    (catalog.searchProducts('', sc) || []).forEach(p => {
      if (!p || seenLocal.has(p.id)) return;
      seenLocal.add(p.id);
      localPool.push(p);
    });
  });
  // 本地生活推荐同样遵守：3.5km内 → 3.5~10km，同距离圈优先平价划算（价格低到高）
  // 每个页面使用独立偏移后再截取，保证不同页面的“猜你喜欢”商品不重复
  const localsAll = catalog.diversifyByStore(catalog.rankByValue(catalog.dedupeOffersExact(localPool)));
  const localShift = (shift * 53 + 997) % Math.max(1, localsAll.length);
  const locals = rotate(localsAll, localShift).slice(0, 267);
  if (locals.length) {
    const out = [];
    let li = 0;
    for (let i = 0; i < seq.length; i++) {
      out.push(seq[i]);
      if ((i + 1) % 4 === 0 && li < locals.length) out.push(locals[li++]);
    }
    while (li < locals.length) out.push(locals[li++]);
    seq = out;
  }
  return seq;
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
  const platform = pickPlatform(hist);
  const profile = userProfile.get();
  const warm = userProfile.behaviorActive(hist.length, prefs.summary());
  // searchProducts 已过滤价格不划算商品（含返现后仍低于原价）
  const all = catalog.searchProducts('', 'ec');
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

function recommend(limit) {
  return recommendPage('mine', 0, limit);
}

module.exports = { recommend, recommendPage, recommendSearchPage, buildStream, buildSearchStream, rankEc, pickPlatform, categoryTier, classifyCat, DAILY_CATS, SNACK_CATS, HOME_CATS, APPAREL_CATS };
