'use strict';

/**
 * 渠道优先级与同款选源（全局唯一口径）：
 * 1) 直连优先：只要同一商品存在已接通直连渠道的在架商品，就不展示/不使用聚推客聚合的同款商品；
 * 2) 同层佣金优先：同一层级内选择净佣金（netCCents，真实返点佣金口径）更高的渠道；
 * 3) 渠道隔离：只在同一平台、同一场景、同一门店（如有）内做同款判断，不跨平台比价/不串渠道；
 * 4) 定时巡检：auditChannelPriority 抽样核对直连优先与最高佣金选源，异常写告警与任务记录。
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

/** 排序比较：负数表示 a 优先（直连优先 → 净佣金高优先 → 毛佣金高优先 → 更新时间新优先 → id 稳定排序） */
function compareOffers(a, b, channels) {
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

function pickBestOffer(list, channels) {
  const arr = (Array.isArray(list) ? list : []).filter(Boolean);
  if (!arr.length) return null;
  let best = arr[0];
  for (let i = 1; i < arr.length; i += 1) {
    if (compareOffers(arr[i], best, channels) < 0) best = arr[i];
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
    if (compareOffers(p, slots[idx].p, channels) < 0) slots[idx].p = p;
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

const CHANNEL_PLATFORM_DIRECT = { '京东': ['jd'], '淘宝': ['taobao'], '美团': ['meituan'] };
const preferredCache = new Map();

/** 清理同款直连优先查询缓存（测试用） */
function clearPreferredCache() { preferredCache.clear(); }

function channelConnectedDirect(channels, key) {
  let ch = null;
  if (channels) ch = typeof channels.get === 'function' ? channels.get(key) : channels[key];
  if (!ch) return null;
  if (ch.status !== 'connected' || ch.guideOnly) return null;
  if (ch.type === 'aggregator' || key === 'jutuike') return null;
  return ch;
}

/**
 * 读取/转链前解析同款直连替代品：若当前是聚推客聚合商品且同平台已接通直连渠道存在同款在架商品，
 * 返回直连同款（同层取净佣金最高者）；否则原样返回。短缓存避免详情/转链高频重复查询。
 */
async function findPreferredProduct(ctx, product, channels, opts = {}) {
  if (!product) return product;
  if (channelTier(product, channels) === 0) return product;
  const key = offerKey(product);
  if (!key) return product;
  const ttlMs = Math.max(5000, Number(opts.ttlMs) || 60000);
  const cached = preferredCache.get(key);
  if (cached && cached.exp > Date.now()) {
    if (!cached.id || cached.id === product.id) return product;
    const hit = await ctx.store.get('products', cached.id).catch(() => null);
    if (hit && hit.status === 'active' && !hit.synthetic) return hit;
    preferredCache.delete(key);
  }
  const platform = canonicalPlatform(product);
  const directKeys = (CHANNEL_PLATFORM_DIRECT[platform] || []).filter(k => channelConnectedDirect(channels, k));
  if (!directKeys.length) {
    preferredCache.set(key, { exp: Date.now() + ttlMs, id: null });
    return product;
  }
  const candidates = [];
  const scene = String(product.scene || '').trim();
  for (const dk of directKeys) {
    try {
      const res = await ctx.store.query('products', {
        where: { status: 'active', channelKey: dk, ...(scene ? { scene } : {}) },
        orderBy: 'sortWeight', orderDir: 'desc', limit: 200, offset: 0, skipCount: true,
        ...(scene ? { forceIndex: 'idx_products_status_scene_channel_sort' } : { forceIndex: 'idx_products_status_channel_sort' })
      });
      candidates.push(...((res && res.items) || []));
    } catch (e) { /* 单渠道查询失败继续其他直连渠道 */ }
  }
  const same = candidates.filter(c => c && c.id !== product.id && c.status === 'active' && !c.synthetic && offerKey(c) === key);
  if (!same.length) {
    if (preferredCache.size > 800) preferredCache.clear();
    preferredCache.set(key, { exp: Date.now() + ttlMs, id: null });
    return product;
  }
  const winner = pickBestOffer(same, channels);
  if (preferredCache.size > 800) preferredCache.clear();
  preferredCache.set(key, { exp: Date.now() + ttlMs, id: winner ? winner.id : null });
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
  let directPreferredGroups = 0;
  let highestCommissionWins = 0;
  let anomalies = 0;
  const anomalySamples = [];
  for (const [key, list] of groups) {
    if (list.length <= 1) continue;
    const channelSet = new Set(list.map(p => String(p.channelKey || '')));
    if (channelSet.size < 2) continue;
    crossChannelGroups += 1;
    const winner = pickBestOffer(list, channels);
    const winnerTier = channelTier(winner, channels);
    const hasDirectCand = list.some(p => channelTier(p, channels) === 0);
    if (hasDirectCand && winnerTier === 1) {
      anomalies += 1;
      if (anomalySamples.length < 5) anomalySamples.push({ key, winner: winner.id, channel: winner.channelKey });
    } else if (hasDirectCand && winnerTier === 0) {
      directPreferredGroups += 1;
    }
    const sameTier = list.filter(p => channelTier(p, channels) === winnerTier);
    const maxNet = Math.max(...sameTier.map(effectiveNetC));
    if (effectiveNetC(winner) >= maxNet) highestCommissionWins += 1;
    else anomalies += 1;
  }
  const result = {
    generatedAt: now, scanned: samples.length, groups: groups.size,
    crossChannelGroups, directPreferredGroups, highestCommissionWins, anomalies,
    anomalySamples, policy: 'direct_first_then_highest_net_commission'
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
  channelTier, isDirectOffer, offerKey, effectiveNetC, compareOffers, pickBestOffer,
  selectBestOffers, auditChannelPriority, canonicalPlatform, normText,
  buildChannelMap, findPreferredProduct, clearPreferredCache
};
