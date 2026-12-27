'use strict';

/**
 * 渠道池比较：
 * 按「功能场景 + 平台」把能提供同一类供给的渠道（直连 / 聚合）放进同一个池子，
 * 定时抽样各渠道在架商品，按「用户到手价 → 净佣金 → 商品覆盖 → 同款胜率 → 稳定性」打分，
 * 产出当前最优渠道排名与推荐渠道，供运营切换主渠道、排查渠道质量。
 *
 * 说明：
 * - 本模块按周期比较渠道池并产出「当前最优渠道（winner）」；
 * - 用户端目录/搜索/首页读取时，会通过 getWinnerMap() 读取最近一轮 winner：
 *   同款同价优先 winner 渠道，且同一「场景+平台」分组内 winner 渠道商品优先进入配额与首屏，其余渠道作为补充供给；
 * - 商品详情/转链读取时仍使用 channelPriority 逐商品选源（用户到手价最低优先，同价再按渠道池 winner/直连/净佣金）；
 * - 未接入/未连接的渠道自动跳过；后续接入拼多多、抖音、唯品会、飞猪等渠道后无需改代码，
 *   只需渠道状态变为 connected，下一次到期比较会自动纳入。
 */

const { badRequest } = require('../util');
const { findChannelDef } = require('../domain/channels');
const { audit } = require('./config');
const channelPriority = require('./channelPriority');
const channelRotation = require('./channelRotation');

const CONFIG_ID = 'channel_pool_config';
const REPORT_ID = 'channel_pool_report';

// 渠道池评分权重（总和 1）：用户到手价 40% ＞ 净佣金 30% ＞ 商品覆盖 15% ＞ 同款胜率 10% ＞ 稳定性 5%
// 与用户端逐商品选源口径一致：先保证用户更便宜，再保证平台/返利佣金空间，覆盖与稳定性用于避免选到缺货渠道
const DEFAULT_WEIGHTS = { price: 0.40, commission: 0.30, coverage: 0.15, winRate: 0.10, stability: 0.05 };
// 主渠道防抖：候选渠道需「到手价便宜 ≥1%」或「净佣金高 ≥5%」才切换；同一池切换后 3 小时内不重复切换
const DEFAULT_THRESHOLDS = { switchPricePct: 1, switchCommissionPct: 5, cooldownMinutes: 180 };

/** 默认渠道池：按「场景 + 平台」划分，channels 为候选渠道 key（未连接自动跳过） */
const POOL_DEFS = [
  { key: 'ec_jd', name: '电商隐藏券 · 京东', scene: 'ec', platform: '京东', channels: ['jd', 'jutuike'], intervalMinutes: 120 },
  { key: 'ec_taobao', name: '电商隐藏券 · 淘宝', scene: 'ec', platform: '淘宝', channels: ['taobao', 'jutuike'], intervalMinutes: 120 },
  { key: 'ec_pdd', name: '电商隐藏券 · 拼多多', scene: 'ec', platform: '拼多多', channels: ['pdd', 'haojingke', 'jutuike'], intervalMinutes: 120 },
  { key: 'ec_douyin', name: '电商隐藏券 · 抖音电商', scene: 'ec', platform: '抖音', channels: ['douyin_ec', 'jutuike'], intervalMinutes: 120 },
  { key: 'ec_vip', name: '电商隐藏券 · 唯品会', scene: 'ec', platform: '唯品会', channels: ['vipshop', 'jutuike'], intervalMinutes: 180 },
  { key: 'waimai', name: '外卖', scene: 'waimai', platform: '美团', channels: ['meituan', 'jutuike'], intervalMinutes: 30 },
  { key: 'groupbuy_meituan', name: '到店团购 · 美团', scene: 'groupbuy', platform: '美团', channels: ['meituan', 'jutuike'], intervalMinutes: 60 },
  { key: 'groupbuy_douyin', name: '到店团购 · 抖音团购', scene: 'groupbuy', platform: '抖音', channels: ['douyin_local', 'jutuike'], intervalMinutes: 60 },
  { key: 'instant', name: '闪购 / 即时零售', scene: 'instant', platform: '美团', channels: ['meituan', 'taobao', 'jutuike'], intervalMinutes: 30 },
  { key: 'hotel_meituan', name: '酒店民宿 · 美团', scene: 'hotel', platform: '美团', channels: ['meituan', 'jutuike'], intervalMinutes: 60 },
  { key: 'hotel_fliggy', name: '酒店民宿 · 飞猪（OTA）', scene: 'hotel', platform: '飞猪', channels: ['fliggy', 'jutuike'], intervalMinutes: 60 },
  { key: 'hotel_tongcheng', name: '酒店民宿 · 同程（OTA）', scene: 'hotel', platform: '同程', channels: ['tongcheng', 'jutuike'], intervalMinutes: 60 },
  { key: 'hotel_ctrip', name: '酒店民宿 · 携程 / 去哪儿（OTA）', scene: 'hotel', platform: '携程', channels: ['ctrip', 'jutuike'], intervalMinutes: 60 },
  { key: 'ticket_meituan', name: '景点门票 · 美团', scene: 'ticket', platform: '美团', channels: ['meituan', 'jutuike'], intervalMinutes: 60 },
  { key: 'ticket_fliggy', name: '景点门票 · 飞猪', scene: 'ticket', platform: '飞猪', channels: ['fliggy', 'jutuike'], intervalMinutes: 60 },
  { key: 'movie', name: '电影票 / 会员卡券', scene: 'movie', platform: '', channels: ['meituan', 'jutuike'], intervalMinutes: 180 },
  { key: 'ride', name: '打车出行', scene: 'ride', platform: '', channels: ['jutuike'], intervalMinutes: 180 },
  { key: 'express', name: '寄件', scene: 'express', platform: '', channels: ['jutuike'], intervalMinutes: 180 },
  { key: 'software', name: '会员权益 / 软件', scene: 'software', platform: '', channels: ['jutuike'], intervalMinutes: 180 },
  { key: 'travel', name: '机票火车 / 旅行', scene: 'travel', platform: '', channels: ['jutuike', 'fliggy', 'tongcheng', 'ctrip'], intervalMinutes: 180 }
];

const POOL_MAP = new Map(POOL_DEFS.map(p => [p.key, p]));

function buildDefaultConfig() {
  const pools = {};
  for (const p of POOL_DEFS) {
    pools[p.key] = { enabled: true, intervalMinutes: p.intervalMinutes, channels: p.channels.slice() };
  }
  return {
    version: 1,
    enabled: true,
    weights: { ...DEFAULT_WEIGHTS },
    thresholds: { ...DEFAULT_THRESHOLDS },
    pools,
    updatedAt: null,
    updatedBy: ''
  };
}

const DEFAULT_CONFIG = buildDefaultConfig();

function normalizeWeights(input, fallback) {
  const src = input && typeof input === 'object' ? input : fallback;
  const out = {};
  let sum = 0;
  for (const k of Object.keys(DEFAULT_WEIGHTS)) {
    let v = Number(src && src[k]);
    if (!Number.isFinite(v) || v < 0) v = Number(fallback && fallback[k]) || 0;
    v = Math.min(1, v);
    out[k] = v;
    sum += v;
  }
  if (sum <= 0) return { ...DEFAULT_WEIGHTS };
  for (const k of Object.keys(out)) out[k] = Math.round((out[k] / sum) * 1000) / 1000;
  return out;
}

function sanitizeConfig(input, base) {
  const src = input && typeof input === 'object' ? input : {};
  const fb = (base && typeof base === 'object') ? base : DEFAULT_CONFIG;
  const pools = {};
  const srcPools = src.pools && typeof src.pools === 'object' ? src.pools : {};
  for (const def of POOL_DEFS) {
    const cur = (fb.pools && fb.pools[def.key]) || {};
    const raw = srcPools[def.key] && typeof srcPools[def.key] === 'object' ? srcPools[def.key] : cur;
    const interval = Number(raw.intervalMinutes);
    let channels = Array.isArray(raw.channels) ? raw.channels : (Array.isArray(cur.channels) ? cur.channels : def.channels);
    channels = Array.from(new Set(channels.map(x => String(x == null ? '' : x).trim().toLowerCase()).filter(x => /^[a-z0-9_]{2,32}$/.test(x)))).slice(0, 12);
    if (!channels.length) channels = def.channels.slice();
    pools[def.key] = {
      enabled: raw.enabled !== false,
      intervalMinutes: Number.isFinite(interval) ? Math.max(15, Math.min(1440, Math.round(interval))) : def.intervalMinutes,
      channels
    };
  }
  const tsrc = src.thresholds && typeof src.thresholds === 'object' ? src.thresholds : (fb.thresholds || DEFAULT_THRESHOLDS);
  const num = (v, lo, hi, dft) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : dft;
  };
  return {
    version: 1,
    enabled: src.enabled !== undefined ? src.enabled !== false : (fb.enabled !== false),
    weights: normalizeWeights(src.weights, fb.weights || DEFAULT_WEIGHTS),
    thresholds: {
      switchPricePct: num(tsrc.switchPricePct, 0, 50, DEFAULT_THRESHOLDS.switchPricePct),
      switchCommissionPct: num(tsrc.switchCommissionPct, 0, 100, DEFAULT_THRESHOLDS.switchCommissionPct),
      cooldownMinutes: num(tsrc.cooldownMinutes, 0, 1440, DEFAULT_THRESHOLDS.cooldownMinutes)
    },
    pools,
    updatedAt: (fb && fb.updatedAt) || null,
    updatedBy: (fb && fb.updatedBy) || ''
  };
}

async function readParam(ctx, id, fallback) {
  try {
    const doc = await ctx.store.get('system_params', id);
    if (doc && doc.value && typeof doc.value === 'object') return doc.value;
  } catch (e) { /* 读取失败使用默认值 */ }
  return fallback;
}

async function getConfig(ctx) {
  const saved = await readParam(ctx, CONFIG_ID, null);
  if (!saved) return { ...DEFAULT_CONFIG, pools: JSON.parse(JSON.stringify(DEFAULT_CONFIG.pools)), weights: { ...DEFAULT_CONFIG.weights }, thresholds: { ...DEFAULT_CONFIG.thresholds } };
  const merged = sanitizeConfig(saved, DEFAULT_CONFIG);
  merged.updatedAt = saved.updatedAt || null;
  merged.updatedBy = saved.updatedBy || '';
  return merged;
}

async function saveConfig(ctx, actor, body, meta = {}) {
  const input = body && body.config && typeof body.config === 'object' ? body.config : (body || {});
  const current = await getConfig(ctx);
  const next = sanitizeConfig(input, current);
  const now = Date.now();
  next.updatedAt = now;
  next.updatedBy = actor && actor.id ? agentName(actor) : '';
  await ctx.store.transaction(async (tx) => {
    const existing = await tx.get('system_params', CONFIG_ID);
    if (existing) {
      await tx.update('system_params', CONFIG_ID, { key: CONFIG_ID, value: next, updatedAt: now }, { expectedVersion: existing._v });
    } else {
      await tx.insert('system_params', CONFIG_ID, { key: CONFIG_ID, value: next, createdAt: now, updatedAt: now });
    }
    await audit(tx, {
      action: 'channel_pool_config_update', module: 'channels', actor, target: 'channel_pool',
      detail: { enabled: next.enabled, pools: Object.fromEntries(Object.entries(next.pools).map(([k, v]) => [k, `${v.enabled ? 'on' : 'off'}/${v.intervalMinutes}m/${v.channels.join('+')}`])) },
      ip: meta.ip, requestId: meta.requestId
    });
  });
  return { ok: true, config: next };
}

function agentName(actor) {
  return (actor && (actor.name || actor.username || actor.id)) || 'admin';
}

// 读取最近一轮渠道池比较产出的「各功能+平台主渠道」，供用户端目录选源/排序实时使用（60 秒内复用）
let winnerMemo = { at: 0, map: null };
async function getWinnerMap(ctx) {
  const now = Date.now();
  if (winnerMemo.map && now - winnerMemo.at < 60000) return winnerMemo.map;
  const report = await getReport(ctx).catch(() => null);
  const byPool = {};
  for (const def of POOL_DEFS) {
    const rep = report && report.pools && report.pools[def.key];
    if (!rep || !rep.winner || rep.status === 'pending' || rep.status === 'error') continue;
    const scene = String(def.scene || '').trim();
    const plat = def.platform ? channelPriority.canonicalPlatform({ platform: def.platform }) : '';
    byPool[plat ? `${scene}|${plat}` : `${scene}|*`] = String(rep.winner);
  }
  winnerMemo = { at: now, map: { byPool } };
  return winnerMemo.map;
}
function winnerChannelOf(map, scene, platform) {
  const byPool = map && map.byPool;
  if (!byPool) return '';
  const s = String(scene || '').trim();
  const plat = channelPriority.canonicalPlatform({ platform: platform || '' });
  return byPool[`${s}|${plat}`] || byPool[`${s}|*`] || '';
}
function makeWinnerFor(map) {
  return (p) => {
    if (!p) return false;
    const w = winnerChannelOf(map, p.scene, p.platform);
    return !!(w && String(p.channelKey || '') === w);
  };
}
/** 同一「场景+平台」分组内，把渠道池当前最优渠道的商品前移（不改变其他分组及相对顺序），让主渠道优先进入配额与首屏 */
function preferWinnerOrder(list, map) {
  const arr = Array.isArray(list) ? list : [];
  if (!map || !map.byPool || !Object.keys(map.byPool).length) return arr;
  const buckets = new Map();
  arr.forEach((p, i) => {
    if (!p) return;
    const plat = channelPriority.canonicalPlatform({ platform: p.platform || '' });
    const k = `${String(p.scene || '').trim()}|${plat}`;
    if (!buckets.has(k)) buckets.set(k, { indices: [], items: [] });
    const b = buckets.get(k);
    b.indices.push(i);
    b.items.push(p);
  });
  const out = arr.slice();
  buckets.forEach((b) => {
    if (b.items.length < 2) return;
    const winner = winnerChannelOf(map, b.items[0].scene, b.items[0].platform);
    if (!winner) return;
    const hasWinner = b.items.some(p => String(p.channelKey || '') === winner);
    if (!hasWinner) return;
    const ordered = b.items.filter(p => String(p.channelKey || '') === winner)
      .concat(b.items.filter(p => String(p.channelKey || '') !== winner));
    b.indices.forEach((pos, idx) => { out[pos] = ordered[idx]; });
  });
  return out;
}

async function getReport(ctx) {
  const saved = await readParam(ctx, REPORT_ID, null);
  if (!saved || typeof saved !== 'object') return { generatedAt: 0, pools: {}, history: [] };
  return {
    generatedAt: Number(saved.generatedAt) || 0,
    pools: saved.pools && typeof saved.pools === 'object' ? saved.pools : {},
    history: Array.isArray(saved.history) ? saved.history : []
  };
}

function channelMeta(key, channels) {
  const rec = channels[key] || null;
  const def = findChannelDef(key) || null;
  const name = (rec && (rec.name || rec.shortName)) || (def && (def.shortName || def.name)) || key;
  const type = (rec && rec.type) || (def && def.type) || (key === 'jutuike' ? 'aggregator' : 'direct');
  return {
    key, name,
    connected: !!(rec && rec.status === 'connected' && !rec.guideOnly && !rec.offline),
    status: rec ? rec.status : 'pending',
    type: type === 'aggregator' ? 'aggregator' : 'direct',
    isDirect: type !== 'aggregator'
  };
}

function sampleProducts(ctx, cache, scene, channelKey, limit, platform) {
  const ck = `${scene}|${channelKey}|${platform || ''}|${limit}`;
  if (cache.has(ck)) return cache.get(ck);
  const p = (async () => {
    try {
      // 抽样不排序：超大渠道（淘宝 41 万 / 美团团购 140 万）按其他排序会触发 filesort 全表扫描，
      // 直接按索引顺序取前 N 条即可满足渠道池健康度抽样，避免拖慢线上查询
      const where = { status: 'active', channelKey, scene };
      if (platform) where.platform = platform;
      const res = await ctx.store.query('products', {
        where,
        limit, offset: 0, skipCount: true, noOrder: true,
        forceIndex: 'idx_products_status_scene_channel_sort'
      });
      return (res && res.items) || [];
    } catch (e) { return []; }
  })();
  cache.set(ck, p);
  return p;
}

function median(arr) {
  const a = (arr || []).filter(Number.isFinite).sort((x, y) => x - y);
  if (!a.length) return 0;
  const mid = Math.floor(a.length / 2);
  return a.length % 2 ? a[mid] : Math.round((a[mid - 1] + a[mid]) / 2);
}

async function comparePool(ctx, def, config, channelMap, sampleCache, opts = {}) {
  const t0 = Date.now();
  const now = t0;
  // 抽样只取少量在架商品，避免对千万级商品表做重查询影响线上接口
  const limit = Math.max(10, Math.min(60, Number(opts.sampleLimit) || 30));
  const poolCfg = (config.pools && config.pools[def.key]) || { enabled: true, intervalMinutes: def.intervalMinutes, channels: def.channels };
  const candidateKeys = (poolCfg.channels && poolCfg.channels.length ? poolCfg.channels : def.channels);
  const metas = candidateKeys.map(k => channelMeta(k, channelMap));
  const connected = metas.filter(m => m.connected);
  const pendingChannels = metas.filter(m => !m.connected).map(m => ({ key: m.key, name: m.name, status: m.status }));
  const base = {
    key: def.key, name: def.name, scene: def.scene, platform: def.platform || '',
    comparedAt: now, sampleLimit: limit, pendingChannels
  };
  if (!connected.length) {
    return { ...base, status: 'pending', winner: null, winnerName: '', winnerScore: 0, channels: [], durationMs: Date.now() - t0 };
  }
  const targetPlatform = def.platform ? channelPriority.canonicalPlatform({ platform: def.platform }) : '';
  // 查询时直接按平台过滤（抖音团购在库里存的是「抖音团购」，其余平台与展示名一致），
  // 否则聚推客电商池按任意抽样会被京东商品占满，导致拼多多/抖音池误判为无数据
  const rawPlatform = def.key === 'groupbuy_douyin' ? '抖音团购' : (def.platform || '');
  const channelData = [];
  for (const meta of connected) {
    const raw = await sampleProducts(ctx, sampleCache, def.scene, meta.key, limit, rawPlatform);
    let valid = (raw || []).filter(p => p && p.status === 'active' && !p.synthetic);
    if (targetPlatform) valid = valid.filter(p => channelPriority.canonicalPlatform(p) === targetPlatform);
    const prices = [];
    const netRates = [];
    let updatedMax = 0;
    for (const p of valid) {
      const price = Number(p.priceCents) || 0;
      if (price > 0) {
        prices.push(price);
        const net = channelPriority.effectiveNetC(p);
        netRates.push((net * 10000) / price);
      }
      const u = Number(p.updatedAt) || 0;
      if (u > updatedMax) updatedMax = u;
    }
    channelData.push({
      meta,
      valid,
      validCount: valid.length,
      avgPriceCents: Math.round(median(prices)),
      avgNetRateBps: netRates.length ? Math.round(netRates.reduce((s, x) => s + x, 0) / netRates.length) : 0,
      updatedMax,
      overlapGroups: 0,
      winGroups: 0,
      overlapPriceScore: null,
      overlapCommissionScore: null
    });
  }
  // 同款分组：只把同平台同场景同门店同标题的供给视为同款，直连与聚合重叠时按统一口径判定胜负
  const keyMap = new Map();
  for (const cd of channelData) {
    for (const p of cd.valid) {
      const k = channelPriority.offerKey(p);
      if (!k) continue;
      let g = keyMap.get(k);
      if (!g) { g = { offers: {} }; keyMap.set(k, g); }
      const prev = g.offers[cd.meta.key];
      if (!prev || channelPriority.compareOffers(p, prev, channelMap) < 0) g.offers[cd.meta.key] = p;
    }
  }
  const crossGroups = [];
  for (const g of keyMap.values()) {
    if (Object.keys(g.offers).length >= 2) crossGroups.push(g);
  }
  for (const cd of channelData) {
    let overlap = 0, wins = 0;
    let priceSum = 0, commSum = 0;
    for (const g of crossGroups) {
      const mine = g.offers[cd.meta.key];
      if (!mine) continue;
      overlap += 1;
      const list = Object.values(g.offers);
      const winner = channelPriority.pickBestOffer(list, channelMap);
      if (winner && winner.channelKey === cd.meta.key) wins += 1;
      const prices = list.map(x => Number(x.priceCents) || 0).filter(x => x > 0);
      const minP = prices.length ? Math.min(...prices) : 0;
      const myP = Number(mine.priceCents) || 0;
      priceSum += (myP > 0 && minP > 0) ? Math.min(1, minP / myP) : 1;
      const netMax = Math.max(...list.map(x => channelPriority.effectiveNetC(x)), 0);
      const myNet = channelPriority.effectiveNetC(mine);
      commSum += netMax > 0 ? Math.min(1, myNet / netMax) : 1;
    }
    cd.overlapGroups = overlap;
    cd.winGroups = wins;
    if (overlap > 0) {
      cd.overlapPriceScore = priceSum / overlap;
      cd.overlapCommissionScore = commSum / overlap;
    }
  }
  const maxValid = Math.max(...channelData.map(c => c.validCount), 1);
  const avgPrices = channelData.map(c => c.avgPriceCents).filter(x => x > 0);
  const minAvg = avgPrices.length ? Math.min(...avgPrices) : 0;
  const maxRate = Math.max(...channelData.map(c => c.avgNetRateBps), 1);
  const weights = config.weights || DEFAULT_WEIGHTS;
  const ranking = channelData.map(cd => {
    const overlap = cd.overlapGroups;
    const priceScore = overlap >= 2 && cd.overlapPriceScore != null
      ? cd.overlapPriceScore
      : (minAvg > 0 && cd.avgPriceCents > 0 ? Math.min(1, minAvg / cd.avgPriceCents) : 0);
    const commissionScore = overlap >= 2 && cd.overlapCommissionScore != null
      ? cd.overlapCommissionScore
      : (maxRate > 0 ? Math.min(1, cd.avgNetRateBps / maxRate) : 0);
    const coverageScore = cd.validCount > 0 ? Math.min(1, cd.validCount / maxValid) : 0;
    const winRate = overlap >= 2 ? cd.winGroups / overlap : 0.5;
    const stability = cd.validCount > 0
      ? (cd.updatedMax && now - cd.updatedMax < 48 * 3600 * 1000 ? 1 : 0.75)
      : 0.3;
    const score = Math.round(1000 * (
      weightNum(weights.price) * priceScore +
      weightNum(weights.commission) * commissionScore +
      weightNum(weights.coverage) * coverageScore +
      weightNum(weights.winRate) * winRate +
      weightNum(weights.stability) * stability
    )) / 10;
    return {
      key: cd.meta.key, name: cd.meta.name, isDirect: cd.meta.isDirect, type: cd.meta.type,
      validCount: cd.validCount, avgPriceCents: cd.avgPriceCents, avgNetRateBps: cd.avgNetRateBps,
      priceScore: round2(priceScore), commissionScore: round2(commissionScore),
      coverageScore: round2(coverageScore), winRate: round2(winRate), stability: round2(stability),
      overlapGroups: overlap, winGroups: cd.winGroups, score
    };
  }).sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.isDirect !== b.isDirect) return a.isDirect ? -1 : 1;
    if (b.validCount !== a.validCount) return b.validCount - a.validCount;
    if (b.avgNetRateBps !== a.avgNetRateBps) return b.avgNetRateBps - a.avgNetRateBps;
    return String(a.key).localeCompare(String(b.key));
  });
  const hasData = ranking.some(r => r.validCount > 0);
  const winner = hasData ? ranking.find(r => r.validCount > 0) : null;
  return {
    ...base,
    status: !hasData ? 'empty' : (connected.length === 1 ? 'single' : 'compared'),
    winner: winner ? winner.key : null,
    winnerName: winner ? winner.name : '',
    winnerScore: winner ? winner.score : 0,
    crossGroups: crossGroups.length,
    scanned: ranking.reduce((s, r) => s + r.validCount, 0),
    channels: ranking,
    durationMs: Date.now() - t0
  };
}

function weightNum(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}
function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

/**
 * 主渠道防抖：新渠道必须在价格或佣金上明显优于旧主渠道才切换；否则保留旧主渠道并记录候选渠道，
 * 防止抽样波动导致推荐主渠道频繁来回跳动（阈值与冷却时间均来自渠道池配置）
 */
function applyWinnerHysteresis(res, prev, thresholds, poolCfg, now) {
  if (!res) return res;
  const prevWinner = prev && prev.winner ? prev.winner : null;
  const newWinner = res.winner || null;
  if (!newWinner) {
    if (prevWinner) { res.prevWinner = prevWinner; res.prevWinnerSinceAt = Number(prev.winnerSinceAt || prev.comparedAt || 0) || null; }
    return res;
  }
  if (!prevWinner || prevWinner === newWinner) {
    res.winnerSinceAt = prevWinner && prev && prev.winnerSinceAt ? Number(prev.winnerSinceAt) : now;
    return res;
  }
  const ranking = Array.isArray(res.channels) ? res.channels : [];
  const newRow = ranking.find(c => c && c.key === newWinner);
  const oldRow = ranking.find(c => c && c.key === prevWinner);
  // 旧主渠道已无有效供给（下架/断供）直接切换，不做保留
  if (!oldRow || !(Number(oldRow.validCount) > 0) || !newRow) {
    res.winnerSinceAt = now;
    return res;
  }
  const t = thresholds || DEFAULT_THRESHOLDS;
  const oldPrice = Number(oldRow.avgPriceCents) || 0;
  const newPrice = Number(newRow.avgPriceCents) || 0;
  const oldRate = Number(oldRow.avgNetRateBps) || 0;
  const newRate = Number(newRow.avgNetRateBps) || 0;
  const priceImp = oldPrice > 0 && newPrice > 0 ? (oldPrice - newPrice) / oldPrice : 0;
  const commImp = oldRate > 0 ? (newRate - oldRate) / oldRate : (newRate > 0 ? 1 : 0);
  const scoreImp = (Number(newRow.score) || 0) - (Number(oldRow.score) || 0);
  const sinceAt = Number((prev && (prev.winnerSinceAt || prev.comparedAt)) || 0);
  const cooldownMs = Math.max(0, Number(t.cooldownMinutes) || 0) * 60000;
  const inCooldown = cooldownMs > 0 && sinceAt > 0 && (now - sinceAt) < cooldownMs;
  const priceTh = (Number(t.switchPricePct) || 0) / 100;
  const commTh = (Number(t.switchCommissionPct) || 0) / 100;
  // 分数明显拉开 12 分也视为显著优势（覆盖/胜率/稳定性综合更优），否则只看价格或佣金改善幅度
  const enough = priceImp >= priceTh || commImp >= commTh || scoreImp >= 12;
  // 冷却期内只有「显著优势」（价格便宜 ≥2 倍阈值 / 佣金高 ≥2 倍阈值 / 综合分高 ≥20）才允许提前切换
  const strongEnough = priceImp >= priceTh * 2 || commImp >= commTh * 2 || scoreImp >= 20;
  const blocked = inCooldown ? !strongEnough : !enough;
  if (blocked) {
    res.candidateWinner = newWinner;
    res.candidateWinnerName = res.winnerName || newWinner;
    res.candidateWinnerScore = res.winnerScore || 0;
    res.winner = oldRow.key;
    res.winnerName = oldRow.name || oldRow.key;
    res.winnerScore = oldRow.score || 0;
    res.winnerHold = {
      reason: inCooldown ? 'cooldown' : 'threshold',
      candidate: newWinner,
      priceImpPct: round2(priceImp * 100),
      commissionImpPct: round2(commImp * 100),
      scoreImp: round2(scoreImp)
    };
    res.winnerSinceAt = sinceAt || now;
  } else {
    res.winnerSinceAt = now;
  }
  if (poolCfg && poolCfg.enabled === false) res.winnerSinceAt = sinceAt || now;
  return res;
}

async function writeReport(ctx, report) {
  const now = report.generatedAt || Date.now();
  await ctx.store.transaction(async (tx) => {
    const existing = await tx.get('system_params', REPORT_ID);
    const value = { generatedAt: now, pools: report.pools, history: report.history };
    if (existing) {
      await tx.update('system_params', REPORT_ID, { key: REPORT_ID, value, updatedAt: now }, { expectedVersion: existing._v });
    } else {
      await tx.insert('system_params', REPORT_ID, { key: REPORT_ID, value, createdAt: now, updatedAt: now });
    }
  });
}

let activeRun = null;

/**
 * 运行到期渠道池比较：
 * - force=true 时比较全部启用池；否则只比较到达各自 intervalMinutes 的池
 * - 每次默认最多比较 maxPools 个池，避免定时任务阻塞；后台管理手动“全部比较”可放开
 * - 进程内互斥：定时任务与后台手动比较不会并发打满数据库
 */
async function runDueComparisons(ctx, opts = {}) {
  if (activeRun) return { ok: true, skipped: true, reason: 'busy', compared: 0, pending: 0, results: [] };
  activeRun = runDueComparisonsInner(ctx, opts);
  try {
    return await activeRun;
  } finally {
    activeRun = null;
  }
}

async function runDueComparisonsInner(ctx, opts = {}) {
  const config = await getConfig(ctx);
  if (!config.enabled && !opts.force) return { ok: true, skipped: true, reason: 'disabled', compared: 0, results: [] };
  const report = await getReport(ctx);
  const channelList = await ctx.store.list('channels');
  const channelMap = channelPriority.buildChannelMap(channelList);
  const now = Date.now();
  const due = [];
  for (const def of POOL_DEFS) {
    const cfg = config.pools[def.key];
    if (!cfg || !cfg.enabled) continue;
    if (opts.onlyKeys && Array.isArray(opts.onlyKeys) && opts.onlyKeys.length && opts.onlyKeys.indexOf(def.key) < 0) continue;
    const prev = report.pools[def.key];
    const lastAt = prev ? Number(prev.comparedAt) || 0 : 0;
    if (!opts.force && lastAt && now - lastAt < cfg.intervalMinutes * 60000) continue;
    due.push({ def, lastAt });
  }
  due.sort((a, b) => (a.lastAt || 0) - (b.lastAt || 0));
  const maxPools = Math.max(1, Math.min(opts.force ? 30 : 6, Number(opts.maxPools) || (opts.force ? 30 : 4)));
  const targets = due.slice(0, maxPools);
  const sampleCache = new Map();
  const pools = { ...report.pools };
  const results = [];
  for (const item of targets) {
    try {
      const rawRes = await comparePool(ctx, item.def, config, channelMap, sampleCache, opts);
      const res = applyWinnerHysteresis(rawRes, report.pools[item.def.key], config.thresholds, config.pools[item.def.key] || {}, Date.now());
      pools[res.key] = res;
      results.push(res);
    } catch (e) {
      const failed = {
        key: item.def.key, name: item.def.name, scene: item.def.scene, platform: item.def.platform || '',
        status: 'error', winner: null, winnerName: '', winnerScore: 0, channels: [],
        comparedAt: Date.now(), error: String((e && e.message) || e).slice(0, 160)
      };
      pools[failed.key] = failed;
      results.push(failed);
    }
  }
  if (results.length) {
    const history = (report.history || []).slice(-29);
    history.push({
      at: now,
      compared: results.length,
      winners: results.map(r => ({ key: r.key, winner: r.winner, score: r.winnerScore, status: r.status }))
    });
    // 主渠道发生变化时记录轮换变更（首次确定 / 更换 / 清空），失败不影响比较结果落库
    try {
      await channelRotation.recordPoolResults(ctx, {
        prevPools: report.pools || {},
        results,
        actor: opts.actor || null,
        trigger: opts.force ? 'manual' : 'auto'
      });
    } catch (e) { /* 轮换记录失败不阻断比较 */ }
    await writeReport(ctx, { generatedAt: now, pools, history });
  }
  const pending = results.filter(r => r.status === 'pending' || r.status === 'empty').length;
  return {
    ok: true, skipped: false, compared: results.length, pending,
    dueRemaining: Math.max(0, due.length - targets.length),
    results: results.map(r => ({
      key: r.key, name: r.name, status: r.status, winner: r.winner, winnerName: r.winnerName,
      winnerScore: r.winnerScore, channels: r.channels.map(c => ({ key: c.key, score: c.score, validCount: c.validCount }))
    }))
  };
}

async function runCompare(ctx, body = {}) {
  const force = body.force === true || body.force === '1' || body.scope === 'all';
  return runDueComparisons(ctx, { force, maxPools: force ? 30 : 8, actor: body.actor || null });
}

async function getAdminState(ctx) {
  const config = await getConfig(ctx);
  const report = await getReport(ctx);
  let channelList = [];
  try { channelList = await ctx.store.list('channels'); } catch (e) { channelList = []; }
  const channelMap = channelPriority.buildChannelMap(channelList);
  const defs = POOL_DEFS.map(d => {
    const cfg = config.pools[d.key] || {};
    return {
      key: d.key, name: d.name, scene: d.scene, platform: d.platform || '',
      enabled: cfg.enabled !== false,
      intervalMinutes: cfg.intervalMinutes || d.intervalMinutes,
      channels: (cfg.channels && cfg.channels.length ? cfg.channels : d.channels).map(k => {
        const m = channelMeta(k, channelMap);
        return { key: m.key, name: m.name, connected: m.connected, status: m.status, type: m.type };
      })
    };
  });
  return {
    config: { enabled: config.enabled, weights: config.weights, thresholds: config.thresholds, updatedAt: config.updatedAt, updatedBy: config.updatedBy },
    defs,
    report: { generatedAt: report.generatedAt, pools: report.pools, history: report.history.slice(-10) }
  };
}

module.exports = {
  POOL_DEFS, DEFAULT_CONFIG, DEFAULT_WEIGHTS, DEFAULT_THRESHOLDS,
  applyWinnerHysteresis,
  getConfig, saveConfig, getReport, getAdminState, runCompare, runDueComparisons, comparePool, sanitizeConfig,
  getWinnerMap, winnerChannelOf, makeWinnerFor, preferWinnerOrder
};
