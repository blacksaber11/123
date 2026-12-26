'use strict';

/**
 * 功能渠道分配：管理端可以为每个功能（电商 / 外卖 / 到店团购 / 酒店 / 门票等）
 * 单独指定优先渠道（如聚推客聚合、京东直连、美团直连），用于降低渠道成本；
 * 若所选渠道对该商品/活动不可用，转链逻辑会自动回落，不影响用户下单与归因。
 */
const { badRequest } = require('../util');
const { audit } = require('./config');
const { CHANNEL_DEFS } = require('../domain/channels');
const channelRotation = require('./channelRotation');

const PARAM_ID = 'feature_channels';
const CACHE_TTL = 15000;
const cache = new Map();

const FEATURES = [
  { key: 'ec', name: '电商隐藏券', desc: '京东 / 淘宝 / 抖音商品链接优先走哪个渠道', defaultChannel: 'auto' },
  { key: 'waimai', name: '外卖', desc: '外卖套餐与领券链接优先走哪个渠道', defaultChannel: 'auto' },
  { key: 'groupbuy', name: '到店团购 / 品牌点单', desc: '到店团购商品与品牌在线点单优先走哪个渠道', defaultChannel: 'auto' },
  { key: 'instant', name: '闪购 / 即时零售', desc: '闪购、买药等即时零售优先走哪个渠道', defaultChannel: 'auto' },
  { key: 'hotel', name: '酒店民宿', desc: '酒店民宿预订优先走哪个渠道', defaultChannel: 'auto' },
  { key: 'ticket', name: '景点门票', desc: '景点门票与演出优先走哪个渠道', defaultChannel: 'auto' },
  { key: 'movie', name: '电影票 / 会员卡券', desc: '电影票、会员卡券优先走哪个渠道', defaultChannel: 'auto' },
  { key: 'ride', name: '打车出行', desc: '打车、加油、充电等出行优先走哪个渠道', defaultChannel: 'auto' },
  { key: 'express', name: '寄件', desc: '寄件优惠优先走哪个渠道', defaultChannel: 'auto' },
  { key: 'activity', name: '领券活动 / 活动页', desc: '首页与频道领券活动优先走哪个渠道', defaultChannel: 'auto' }
];

const FEATURE_KEYS = new Set(FEATURES.map(f => f.key));

function invalidateCache() { cache.clear(); }

async function getFeatureMap(ctx) {
  const key = ctx;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL) return hit.value;
  const doc = await ctx.store.get('system_params', PARAM_ID);
  const value = (doc && doc.value && typeof doc.value === 'object') ? doc.value : {};
  cache.set(key, { at: Date.now(), value });
  return value;
}

async function ruleFor(ctx, featureKey) {
  const k = String(featureKey || '').trim();
  const def = FEATURES.find(f => f.key === k);
  const dft = def ? def.defaultChannel : 'auto';
  if (!k) return { channelKey: 'auto', fallback: true };
  try {
    const map = await getFeatureMap(ctx);
    const row = map[k];
    if (!row) return { channelKey: dft, fallback: true };
    return { channelKey: row.channelKey || dft, fallback: row.fallback !== false };
  } catch (e) {
    return { channelKey: dft, fallback: true };
  }
}

async function channelFor(ctx, featureKey) {
  const rule = await ruleFor(ctx, featureKey);
  return rule.channelKey;
}

async function listFeatureChannels(ctx) {
  const map = await getFeatureMap(ctx);
  const stored = await ctx.store.list('channels');
  const byKey = new Map(stored.map(c => [c.key, c]));
  const defByKey = new Map(CHANNEL_DEFS.map(d => [d.key, d]));
  const channels = [];
  for (const d of CHANNEL_DEFS) {
    const rec = byKey.get(d.key);
    channels.push({
      key: d.key,
      name: d.name,
      shortName: d.shortName || d.name,
      status: rec ? rec.status : 'pending',
      connected: !!(rec && rec.status === 'connected' && !rec.guideOnly),
      guideOnly: !!(rec && rec.guideOnly),
      feeRateBps: Number(rec && rec.feeRateBps) || 0,
      settlementMode: (rec && rec.settlementMode) || ''
    });
  }
  for (const rec of stored) {
    if (defByKey.has(rec.key)) continue;
    channels.push({
      key: rec.key,
      name: rec.name || rec.key,
      shortName: rec.shortName || rec.name || rec.key,
      status: rec.status || 'pending',
      connected: rec.status === 'connected' && !rec.guideOnly,
      guideOnly: !!rec.guideOnly,
      feeRateBps: Number(rec.feeRateBps) || 0,
      settlementMode: rec.settlementMode || ''
    });
  }
  const features = FEATURES.map(f => {
    const cfg = map[f.key] || {};
    return {
      key: f.key,
      name: f.name,
      desc: f.desc,
      defaultChannel: f.defaultChannel,
      channelKey: cfg.channelKey || f.defaultChannel,
      fallback: cfg.fallback !== false,
      updatedAt: cfg.updatedAt || null,
      updatedBy: cfg.updatedBy || ''
    };
  });
  return { features, channels };
}

async function saveFeatureChannel(ctx, actor, featureKey, input = {}, meta = {}) {
  const key = String(featureKey || '').trim();
  if (!FEATURE_KEYS.has(key)) throw badRequest('未知功能项');
  const channelKey = String(input.channelKey || 'auto').trim() || 'auto';
  if (channelKey !== 'auto') {
    const known = CHANNEL_DEFS.some(d => d.key === channelKey);
    if (!known) {
      const ch = await ctx.store.get('channels', channelKey);
      if (!ch) throw badRequest('未找到所选渠道');
    }
  }
  const fallback = input.fallback !== false;
  const res = await ctx.store.transaction(async (tx) => {
    const existing = await tx.get('system_params', PARAM_ID);
    const value = (existing && existing.value && typeof existing.value === 'object') ? { ...existing.value } : {};
    const now = Date.now();
    const prevRow = value[key] && typeof value[key] === 'object' ? value[key] : {};
    const prevChannelKey = prevRow.channelKey || 'auto';
    value[key] = { channelKey, fallback, updatedAt: now, updatedBy: actor.id };
    if (existing) {
      await tx.update('system_params', PARAM_ID, { key: PARAM_ID, value, updatedAt: now }, { expectedVersion: existing._v });
    } else {
      await tx.insert('system_params', PARAM_ID, { key: PARAM_ID, value, createdAt: now, updatedAt: now });
    }
    await audit(tx, {
      action: 'feature_channel_update', module: 'channels', actor, target: key,
      detail: { channelKey, fallback, prevChannelKey }, ip: meta.ip, requestId: meta.requestId
    });
    return { ok: true, key, channelKey, fallback, prevChannelKey };
  });
  // 功能优先渠道发生变化时记录渠道轮换（含人工从自动切到指定渠道、或切换渠道）
  if (res && res.prevChannelKey !== channelKey) {
    try {
      const def = FEATURES.find(f => f.key === key);
      await channelRotation.recordFeatureChange(ctx, {
        key, name: def ? def.name : key,
        fromChannel: res.prevChannelKey, toChannel: channelKey,
        actor, reason: '功能渠道分配人工调整'
      });
    } catch (e) { /* 轮换记录失败不影响渠道分配保存 */ }
  }
  invalidateCache();
  return { ok: true, key: res.key, channelKey: res.channelKey, fallback: res.fallback };
}

module.exports = {
  FEATURES, listFeatureChannels, saveFeatureChannel, channelFor, ruleFor, getFeatureMap, invalidateCache
};
