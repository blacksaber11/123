'use strict';

/**
 * 渠道优先级与同款选源（全局唯一口径）：
 * 1) 用户到手价最低优先：同一商品优先选用户下单总体花费最少的渠道（priceCents 更低），保证用户花最少的钱拿到同样的东西；
 * 2) 同价下可用优惠券更高优先（couponCents 更大）；
 * 3) 直连优先：到手价与券一致时，已接通直连渠道优先于聚推客聚合；
 * 4) 同层佣金优先：同一层级内选择净佣金（netCCents，真实返点佣金口径）更高的渠道（用户返现更多、平台佣金更高）；
 * 5) 渠道隔离：只在同一平台、同一场景、同一门店（如有）内做同款判断，不跨平台比价/不串渠道；
 * 6) 定时巡检：auditChannelPriority 抽样核对最低价/直连优先/最高佣金选源，异常写告警与任务记录。
 */

function channelTypeOf(key, channels) {
  const k = String(key || '').trim();
  let ch = null;
  if (channels) {
    if (typeof channels.get === 'function') ch = channels.get(k);
    else if (Object.prototype.hasOwnProperty.call(channels, k)) ch = channels[k];
  }
  const type = (ch && ch.type) || (k === 'jutuike' ? 'aggregator' : 'direct');
  return { ch, type: type === 'aggregator' ? 'aggregator' : 'direct' };
}

/** 0 = 直连渠道，1 = 聚合渠道（聚推客）；未知渠道默认按直连处理（与历史口径一致） */
function channelTier(product, channels) {
  const key = String((product && product.channelKey) || '').trim();
  const { ch, type } = channelTypeOf(key, channels);
  if (key === 'jutuike') return 1;
  if (ch && ch.type) return ch.type === 'aggregator' ? 1 : 0;
  if (product && product.channelType) return product.channelType === 'aggregator' ? 1 : 0;
  return type === 'aggregator' ? 1 : 0;
}

function isDirectOffer(product, channels) {
  return channelTier(product, channels) === 0;
}

function canonicalPlatform(product) {
  const raw = String((product && product.platform) || '').trim();
  if (!raw) return '';
  if (/^美团|^大众点评/.test(raw)) return '美团';
  if (/^抖音/.test(raw)) return '抖音';
  if (/^京东/.test(raw)) return '京东';
  if (/^淘宝|^天猫/.test(raw)) return '淘宝';
  if (/^拼多多/.test(raw)) return '拼多多';
  return raw.toLowerCase();
}

function normText(v) {
  return String(v || '')
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[，。！？、,.\-—|_/\\()（）【】\[\]·:：'"“”‘’]/g, '')
    .trim();
}

/**
 * 同款键：平台 + 场景 + 门店（如有）+ 规范化标题；
 * 有门店（本地生活/团购/酒店）必须同门店才算同款，避免不同门店同名套餐被误合并；
 * 无门店（全国电商等）按平台 + 场景 + 标题判定；
 * includeCity=true 时把城市纳入键，供跨城市落库巡检避免误合并不同城市副本。
 */
function offerKey(product, opts = {}) {
  if (!product) return '';
  const platform = canonicalPlatform(product);
  if (!platform) return '';
  const title = normText(product.title || product.name || '');
  if (!title) return '';
  const scene = String(product.scene || '').trim() || 'unknown';
  const store = normText(product.storeName || product.shopName || product.hotelName || product.poiName || '');
  let key = store
    ? `${platform}|${scene}|${store}|${title}`
    : `${platform}|${scene}|${title}`;
  if (opts.includeCity) key += `|${String(product.city || '').trim()}`;
  return key;
}

function effectiveNetC(product) {
  if (!product) return 0;
  const n = product.netCCents != null ? Number(product.netCCents) : Number(product.cGrossCents);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

/** 用户到手价（分）：取各渠道最终售价 priceCents；无有效价格的商品排最后 */
function effectivePriceCents(product) {
  const n = Number(product && product.priceCents);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : Infinity;
}

/** 用户可用优惠券（分）：同价下券更高优先；美团/京东等 couponCents 可能为门市价差，仅作同价次级比较 */
function effectiveCouponCents(product) {
  const n = Number(product && product.couponCents);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

/**
 * 排序比较：负数表示 a 优先
 * 渠道池当前最优渠道优先（强制切换到池子选出的最优渠道）→ 用户到手价低优先 → 同价下优惠券高优先
 * → 直连优先 → 同层净佣金高优先 → 毛佣金 → 更新时间 → id 稳定排序
 */
function compareOffers(a, b, channels, winnerFor) {
  // 渠道池 winner 优先：只要同款存在于池子当前最优渠道，就切换到该渠道（winner 由渠道池按价格/佣金/覆盖/胜率/稳定性综合评出）
  if (typeof winnerFor === 'function') {
    const wa = winnerFor(a) ? 1 : 0;
    const wb = winnerFor(b) ? 1 : 0;
    if (wa !== wb) return wb - wa;
  }
  const pa = effectivePriceCents(a);
  const pb = effectivePriceCents(b);
  if (pa !== pb) return pa - pb;
  const ca = effectiveCouponCents(a);
  const cb = effectiveCouponCents(b);
  if (ca !== cb) return cb - ca;
  const ta = channelTier(a, channels);
  const tb = channelTier(b, channels);
  if (ta !== tb) return ta - tb;
  const na = effectiveNetC(a);
  const nb = effectiveNetC(b);
  if (na !== nb) return nb - na;
  const ga = Number((a && a.cGrossCents) || 0) || 0;
  const gb = Number((b && b.cGrossCents) || 0) || 0;
  if (ga !== gb) return gb - ga;
  const ua = Number((a && a.updatedAt) || 0) || 0;
  const ub = Number((b && b.updatedAt) || 0) || 0;
  if (ua !== ub) return ub - ua;
  return String((a && a.id) || '').localeCompare(String((b && b.id) || ''));
}

function pickBestOffer(list, channels, winnerFor) {
  const arr = (Array.isArray(list) ? list : []).filter(Boolean);
  if (!arr.length) return null;
  let best = arr[0];
  for (let i = 1; i < arr.length; i += 1) {
    if (compareOffers(arr[i], best, channels, winnerFor) < 0) best = arr[i];
  }
  return best;
}

/**
 * 同款去重并选最优渠道：保留每个同款组最优商品，输出顺序按各组首次出现位置保持稳定。
 * 无法生成同款键的商品原样保留，不误伤。
 */
function selectBestOffers(list, channels, opts = {}) {
  const slots = [];
  const keyIndex = new Map();
  (Array.isArray(list) ? list : []).forEach((p) => {
    if (!p) return;
    const key = offerKey(p, opts);
    if (!key) { slots.push({ p }); return; }
    if (!keyIndex.has(key)) {
      keyIndex.set(key, slots.length);
      slots.push({ p });
      return;
    }
    const idx = keyIndex.get(key);
    if (compareOffers(p, slots[idx].p, channels, opts.winnerFor) < 0) slots[idx].p = p;
  });
  return slots.map(s => s.p);
}

function buildChannelMap(channelList) {
  const map = {};
  for (const ch of (channelList || [])) {
    if (ch && ch.key) map[ch.key] = ch;
  }
  return map;
}

const CHANNEL_PLATFORM_DIRECT = {
  '京东': ['jd'], '淘宝': ['taobao'], '美团': ['meituan'],
  // 酒店/门票 OTA 渠道预置：渠道未连接时 channelConnectedDirect 自动跳过，不影响当前美团主供给
  '飞猪': ['fliggy'], '同程': ['tongcheng'], '携程': ['ctrip']
};
const preferredCache = new Map();

/** 清理同款直连优先查询缓存（测试用） */
function clearPreferredCache() { preferredCache.clear(); }

function channelConnected(channels, key) {
  let ch = null;
  if (channels) ch = typeof channels.get === 'function' ? channels.get(key) : channels[key];
  return !!(ch && ch.status === 'connected' && !ch.guideOnly && !ch.offline);
}

function channelConnectedDirect(channels, key) {
  let ch = null;
  if (channels) ch = typeof channels.get === 'function' ? channels.get(key) : channels[key];
  if (!ch) return null;
  if (ch.status !== 'connected' || ch.guideOnly) return null;
  if (ch.type === 'aggregator' || key === 'jutuike') return null;
  return ch;
}

async function querySameOfferCandidates(ctx, product, channelKey) {
  const scene = String(product.scene || '').trim();
  try {
    const res = await ctx.store.query('products', {
      where: { status: 'active', channelKey, ...(scene ? { scene } : {}) },
      orderBy: 'sortWeight', orderDir: 'desc', limit: 200, offset: 0, skipCount: true,
      ...(scene ? { forceIndex: 'idx_products_status_scene_channel_sort' } : { forceIndex: 'idx_products_status_channel_sort' })
    });
    return ((res && res.items) || []);
  } catch (e) { return []; }
}

/**
 * 读取/转链前解析同款替代品：
 * 1) 渠道池当前 winner 渠道存在同款在架商品时，强制切换到 winner 渠道（渠道池校验结果直接生效）；
 * 2) 没有 winner 或 winner 渠道没有同款时，保留原有「直连同款优先」兜底；
 * 3) 无同款替代时原样返回。短缓存避免详情/转链高频重复查询。
 */
async function findPreferredProduct(ctx, product, channels, opts = {}) {
  if (!product) return product;
  const key = offerKey(product);
  if (!key) return product;
  let winnerCh = String(opts.winnerChannel || '').trim();
  if (!winnerCh && opts.usePoolWinner !== false) {
    try {
      // 延迟 require 避免 channelPool <-> channelPriority 循环依赖
      const channelPool = require('./channelPool');
      const map = await channelPool.getWinnerMap(ctx);
      winnerCh = channelPool.winnerChannelOf(map, product.scene, product.platform);
    } catch (e) { winnerCh = ''; }
  }
  const ttlMs = Math.max(5000, Number(opts.ttlMs) || 30000);
  const cacheKey = `${key}|w:${winnerCh}`;
  const cached = preferredCache.get(cacheKey);
  if (cached && cached.exp > Date.now()) {
    if (!cached.id || cached.id === product.id) return product;
    const hit = await ctx.store.get('products', cached.id).catch(() => null);
    if (hit && hit.status === 'active' && !hit.synthetic) return hit;
    preferredCache.delete(cacheKey);
  }
  const remember = (id) => {
    if (preferredCache.size > 800) preferredCache.clear();
    preferredCache.set(cacheKey, { exp: Date.now() + ttlMs, id: id || null });
  };
  if (winnerCh && winnerCh === String(product.channelKey || '')) {
    remember(null);
    return product;
  }
  if (winnerCh && channelConnected(channels, winnerCh)) {
    const winnerCandidates = await querySameOfferCandidates(ctx, product, winnerCh);
    const sameWinner = winnerCandidates.filter(c => c && c.id !== product.id && c.status === 'active' && !c.synthetic && offerKey(c) === key);
    if (sameWinner.length) {
      const winner = pickBestOffer(sameWinner, channels);
      remember(winner && winner.id !== product.id ? winner.id : null);
      return winner || product;
    }
  }
  if (channelTier(product, channels) === 0) {
    remember(null);
    return product;
  }
  const platform = canonicalPlatform(product);
  const directKeys = (CHANNEL_PLATFORM_DIRECT[platform] || []).filter(k => channelConnectedDirect(channels, k));
  if (!directKeys.length) {
    remember(null);
    return product;
  }
  const candidates = [];
  for (const dk of directKeys) {
    candidates.push(...(await querySameOfferCandidates(ctx, product, dk)));
  }
  const same = candidates.filter(c => c && c.id !== product.id && c.status === 'active' && !c.synthetic && offerKey(c) === key);
  if (!same.length) {
    remember(null);
    return product;
  }
  // 无渠道池 winner 约束时保留原有兜底：同款按用户到手价/直连/净佣金综合选择
  const winner = pickBestOffer([product, ...same], channels);
  remember(winner && winner.id !== product.id ? winner.id : null);
  return winner || product;
}

/**
 * 定时巡检（抽样）：核对同款是否严格遵守「直连优先、同层净佣金最高」。
 * 只抽样各已接通渠道最近更新的在架商品，开销可控；用户侧展示/搜索/推荐均在读取时强制执行同一套 selectBestOffers。
 */
async function auditChannelPriority(ctx, opts = {}) {
  const now = Date.now();
  const perChannel = Math.max(20, Math.min(800, Number(opts.perChannel) || 400));
  const channelList = await ctx.store.list('channels');
  const channels = buildChannelMap(channelList);
  const online = channelList.filter(ch => ch && ch.status === 'connected' && !ch.guideOnly && !ch.offline);
  const hasAggregator = online.some(ch => ch.type === 'aggregator' || ch.key === 'jutuike');
  const hasDirect = online.some(ch => ch.key !== 'jutuike' && ch.type !== 'aggregator');
  if (!hasAggregator || !hasDirect) {
    return { skipped: true, reason: 'no_cross_channel', scanned: 0, groups: 0, crossChannelGroups: 0, anomalies: 0 };
  }
  const samples = [];
  for (const ch of online) {
    try {
      const res = await ctx.store.query('products', {
        where: { status: 'active', channelKey: ch.key },
        orderBy: 'sortWeight', orderDir: 'desc', limit: perChannel, offset: 0, skipCount: true,
        forceIndex: 'idx_products_status_channel_sort'
      });
      for (const p of ((res && res.items) || [])) samples.push(p);
    } catch (e) { /* 单渠道采样失败不影响其他渠道 */ }
  }
  const groups = new Map();
  for (const p of samples) {
    const key = offerKey(p);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  }
  let crossChannelGroups = 0;
  let lowestPriceWins = 0;
  let directPreferredGroups = 0;
  let highestCommissionWins = 0;
  let anomalies = 0;
  const anomalySamples = [];
  for (const [key, list] of groups) {
    if (list.length <= 1) continue;
    const channelSet = new Set(list.map(p => String(p.channelKey || '')));
    if (channelSet.size < 2) continue;
    crossChannelGroups += 1;
    const winner = pickBestOffer(list, channels, opts.winnerFor);
    // 口径：渠道池 winner 优先 → 用户到手价最低 → 同价券更高 → 直连优先 → 同层净佣金最高
    const minPrice = Math.min(...list.map(effectivePriceCents));
    const priceCands = list.filter(p => effectivePriceCents(p) === minPrice);
    const maxCoupon = Math.max(...priceCands.map(effectiveCouponCents));
    const couponCands = priceCands.filter(p => effectiveCouponCents(p) === maxCoupon);
    const minTier = Math.min(...couponCands.map(p => channelTier(p, channels)));
    const tierCands = couponCands.filter(p => channelTier(p, channels) === minTier);
    const maxNet = Math.max(...tierCands.map(effectiveNetC));
    const winnerIsPoolWinner = typeof opts.winnerFor === 'function'
      && opts.winnerFor(winner) && list.some(p => !opts.winnerFor(p));
    const ok = winnerIsPoolWinner || (effectivePriceCents(winner) === minPrice
      && effectiveCouponCents(winner) === maxCoupon
      && channelTier(winner, channels) === minTier
      && effectiveNetC(winner) >= maxNet);
    if (ok) {
      if (effectivePriceCents(winner) === minPrice) lowestPriceWins += 1;
      if (minTier === 0 && couponCands.some(p => channelTier(p, channels) === 0)) directPreferredGroups += 1;
      if (effectiveNetC(winner) >= maxNet) highestCommissionWins += 1;
    } else {
      anomalies += 1;
      if (anomalySamples.length < 5) anomalySamples.push({ key, winner: winner.id, channel: winner.channelKey, price: effectivePriceCents(winner), minPrice });
    }
  }
  const result = {
    generatedAt: now, scanned: samples.length, groups: groups.size,
    crossChannelGroups, lowestPriceWins, directPreferredGroups, highestCommissionWins, anomalies,
    anomalySamples, policy: 'lowest_user_price_then_direct_then_highest_net_commission'
  };
  // 发现异常（例如直连同款存在但未优先）时写告警，便于后台跟进
  if (anomalies > 0) {
    try {
      const open = await ctx.store.list('alerts', (a) => a && a.status === 'open' && a.title === '渠道优先级巡检发现异常');
      if (!open.length) {
        await ctx.store.transaction(async (tx) => {
          const id = `alt_prio_${now}`;
          await tx.insert('alerts', id, {
            id, level: 'warn', title: '渠道优先级巡检发现异常',
            detail: `抽样 ${samples.length} 个商品，同款跨渠道 ${crossChannelGroups} 组，异常 ${anomalies} 组（示例：${JSON.stringify(anomalySamples.slice(0, 3))}）`,
            status: 'open', refId: null, createdAt: now, updatedAt: now
          });
        });
      }
    } catch (e) { /* 告警写入失败不影响巡检统计 */ }
  }
  return result;
}

module.exports = {
  channelTier, isDirectOffer, offerKey, effectiveNetC, effectivePriceCents, effectiveCouponCents,
  compareOffers, pickBestOffer,
  selectBestOffers, auditChannelPriority, canonicalPlatform, normText,
  buildChannelMap, findPreferredProduct, clearPreferredCache
};
