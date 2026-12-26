'use strict';

/**
 * 渠道轮换记录：
 * - 渠道池每轮比较后，若某功能池的主渠道发生变化（首次确定 / 更换 / 清空），写入一条轮换记录；
 * - 运营在「功能渠道分配」中人工切换功能优先渠道时，也写入一条轮换记录；
 * - 供管理端「渠道轮换与收益」页面展示：各功能当前渠道、最近更换时间、轮换变更记录。
 *
 * 存储沿用 system_params（id=channel_pool_rotations），无需新增表结构。
 */

const { newId } = require('../util');
const { CHANNEL_DEFS } = require('../domain/channels');

const ROTATIONS_ID = 'channel_pool_rotations';
const REPORT_ID = 'channel_pool_report';
const MAX_ROTATIONS = 500;

function clip(v, max = 80) {
  return String(v == null ? '' : v).trim().slice(0, max);
}

function normalizeValue(val) {
  const src = val && typeof val === 'object' ? val : {};
  return {
    version: 1,
    items: Array.isArray(src.items) ? src.items : [],
    baselineSeededAt: src.baselineSeededAt || null,
    updatedAt: src.updatedAt || null
  };
}

async function readStore(ctx) {
  try {
    const doc = await ctx.store.get('system_params', ROTATIONS_ID);
    if (doc && doc.value) return normalizeValue(doc.value);
  } catch (e) { /* 读取失败按空记录处理 */ }
  return normalizeValue(null);
}

async function appendRotations(ctx, entries) {
  const list = (Array.isArray(entries) ? entries : []).filter(Boolean);
  if (!list.length) return [];
  const now = Date.now();
  const normalized = list.map((e) => ({
    id: e.id || newId('rot'),
    at: Number(e.at) || now,
    targetType: e.targetType === 'feature' ? 'feature' : 'pool',
    targetKey: clip(e.targetKey, 60),
    targetName: clip(e.targetName || e.targetKey, 100),
    scene: clip(e.scene, 40),
    platform: clip(e.platform, 40),
    kind: ['initial', 'switch', 'cleared'].includes(e.kind) ? e.kind : 'switch',
    trigger: ['auto', 'manual', 'baseline'].includes(e.trigger) ? e.trigger : 'auto',
    fromChannel: clip(e.fromChannel, 40),
    fromName: clip(e.fromName || e.fromChannel, 80),
    toChannel: clip(e.toChannel, 40),
    toName: clip(e.toName || e.toChannel, 80),
    actorId: clip(e.actorId || '', 60),
    actorName: clip(e.actorName || '', 80),
    reason: clip(e.reason || '', 200),
    scores: e.scores && typeof e.scores === 'object'
      ? { from: e.scores.from == null ? null : Number(e.scores.from), to: e.scores.to == null ? null : Number(e.scores.to) }
      : null
  })).filter((e) => e.targetKey && (e.toChannel || e.fromChannel));

  if (!normalized.length) return [];
  await ctx.store.transaction(async (tx) => {
    const existing = await tx.get('system_params', ROTATIONS_ID);
    const cur = normalizeValue(existing && existing.value);
    const items = cur.items.slice();
    const seen = new Set(items.map((x) => x && x.id).filter(Boolean));
    for (const ev of normalized) {
      if (seen.has(ev.id)) continue;
      items.push(ev);
      seen.add(ev.id);
    }
    const value = {
      version: 1,
      items: items.slice(-MAX_ROTATIONS),
      baselineSeededAt: cur.baselineSeededAt || now,
      updatedAt: now
    };
    if (existing) {
      await tx.update('system_params', ROTATIONS_ID, { key: ROTATIONS_ID, value, updatedAt: now }, { expectedVersion: existing._v });
    } else {
      await tx.insert('system_params', ROTATIONS_ID, { key: ROTATIONS_ID, value, createdAt: now, updatedAt: now });
    }
  });
  return normalized;
}

/** 首次启用轮换记录时，把当前渠道池报告里的主渠道写入基线记录，避免历史空白 */
async function ensureBaseline(ctx, prevPools) {
  const cur = await readStore(ctx);
  if (cur.baselineSeededAt) return;
  let pools = prevPools;
  if (!pools || typeof pools !== 'object') {
    try {
      const doc = await ctx.store.get('system_params', REPORT_ID);
      pools = (doc && doc.value && doc.value.pools && typeof doc.value.pools === 'object') ? doc.value.pools : {};
    } catch (e) { pools = {}; }
  }
  const now = Date.now();
  const entries = [];
  for (const [key, p] of Object.entries(pools || {})) {
    if (!p || !p.winner) continue;
    entries.push({
      id: newId('rot'),
      at: Number(p.comparedAt) || now,
      targetType: 'pool', targetKey: key, targetName: clip(p.name || key, 100),
      scene: p.scene || '', platform: p.platform || '',
      kind: 'initial', trigger: 'baseline',
      fromChannel: '', fromName: '',
      toChannel: p.winner, toName: clip(p.winnerName || p.winner, 80),
      actorId: 'system', actorName: '系统初始化',
      reason: '上线初始化：记录当前渠道池主渠道',
      scores: { from: null, to: Number(p.winnerScore) || 0 }
    });
  }
  await ctx.store.transaction(async (tx) => {
    const existing = await tx.get('system_params', ROTATIONS_ID);
    const value = normalizeValue(existing && existing.value);
    if (value.baselineSeededAt) return;
    const items = value.items.slice();
    for (const ev of entries) items.push(ev);
    const next = {
      version: 1,
      items: items.slice(-MAX_ROTATIONS),
      baselineSeededAt: now,
      updatedAt: now
    };
    if (existing) {
      await tx.update('system_params', ROTATIONS_ID, { key: ROTATIONS_ID, value: next, updatedAt: now }, { expectedVersion: existing._v });
    } else {
      await tx.insert('system_params', ROTATIONS_ID, { key: ROTATIONS_ID, value: next, createdAt: now, updatedAt: now });
    }
  });
}

/**
 * 渠道池比较完成后调用：对比上一轮与新结果的主渠道，产生轮换记录。
 * @param {object} params { prevPools, results, actor, trigger }
 */
async function recordPoolResults(ctx, params = {}) {
  const prevPools = params.prevPools || {};
  const results = Array.isArray(params.results) ? params.results : [];
  const actor = params.actor || null;
  const trigger = params.trigger === 'manual' ? 'manual' : 'auto';
  await ensureBaseline(ctx, prevPools);
  const now = Date.now();
  const entries = [];
  for (const res of results) {
    if (!res || !res.key || res.status === 'error') continue;
    const prev = prevPools[res.key] || {};
    const prevWinner = prev.winner || null;
    const newWinner = res.winner || null;
    if (prevWinner === newWinner) continue;
    const prevName = prev.winnerName || prevWinner || '';
    let scoreFrom = null;
    let scoreTo = null;
    const ranking = Array.isArray(res.channels) ? res.channels : [];
    if (prevWinner) {
      const a = ranking.find((c) => c && c.key === prevWinner);
      if (a) scoreFrom = Number(a.score) || 0;
    }
    if (newWinner) {
      const b = ranking.find((c) => c && c.key === newWinner);
      if (b) scoreTo = Number(b.score) || 0;
    }
    const toName = res.winnerName || newWinner || '';
    entries.push({
      id: newId('rot'),
      at: now,
      targetType: 'pool', targetKey: res.key, targetName: clip(res.name || res.key, 100),
      scene: res.scene || '', platform: res.platform || '',
      kind: newWinner ? (prevWinner ? 'switch' : 'initial') : 'cleared',
      trigger,
      fromChannel: prevWinner || '', fromName: clip(prevName, 80),
      toChannel: newWinner || '', toName: clip(toName, 80),
      actorId: (actor && actor.id) || 'scheduler',
      actorName: (actor && (actor.name || actor.id)) || (trigger === 'manual' ? '管理员' : '系统自动比较'),
      reason: newWinner
        ? (prevWinner
          ? `渠道池比较更优：${prevName} → ${toName}`
          : '渠道接入/产出后首次确定主渠道')
        : '候选渠道暂无可用供给，主渠道清空',
      scores: { from: scoreFrom, to: scoreTo }
    });
  }
  if (entries.length) await appendRotations(ctx, entries);
  return entries;
}

async function channelNameMap(ctx) {
  const map = new Map();
  for (const d of CHANNEL_DEFS) map.set(d.key, d.shortName || d.name || d.key);
  try {
    const list = await ctx.store.list('channels');
    for (const c of list) if (c && c.key) map.set(c.key, c.name || c.shortName || c.key);
  } catch (e) { /* 忽略 */ }
  return map;
}

/** 人工在「功能渠道分配」切换优先渠道时记录轮换 */
async function recordFeatureChange(ctx, params = {}) {
  const from = clip(params.fromChannel || 'auto', 40);
  const to = clip(params.toChannel || 'auto', 40);
  if (!params.key || from === to) return null;
  const names = await channelNameMap(ctx);
  const fromName = from === 'auto' ? '自动（系统默认）' : (names.get(from) || from);
  const toName = to === 'auto' ? '自动（系统默认）' : (names.get(to) || to);
  const actor = params.actor || {};
  const ev = {
    id: newId('rot'),
    at: Date.now(),
    targetType: 'feature', targetKey: clip(params.key, 60), targetName: clip(params.name || params.key, 100),
    scene: '', platform: '',
    kind: to === 'auto' ? 'cleared' : 'switch',
    trigger: 'manual',
    fromChannel: from, fromName,
    toChannel: to, toName,
    actorId: clip(actor.id || '', 60),
    actorName: clip(actor.name || actor.id || '管理员', 80),
    reason: clip(params.reason || '功能渠道分配人工调整', 200),
    scores: null
  };
  await appendRotations(ctx, [ev]);
  return ev;
}

async function listRotations(ctx, query = {}) {
  await ensureBaseline(ctx);
  const store = await readStore(ctx);
  let items = store.items.slice().reverse();
  const type = clip(query.targetType, 20);
  const key = clip(query.targetKey, 60);
  const channelKey = clip(query.channelKey, 40);
  if (type) items = items.filter((e) => e.targetType === type);
  if (key) items = items.filter((e) => e.targetKey === key);
  if (channelKey) items = items.filter((e) => e.fromChannel === channelKey || e.toChannel === channelKey);
  const total = items.length;
  const limit = Math.max(1, Math.min(300, Number(query.limit) || 100));
  return { items: items.slice(0, limit), total, baselineSeededAt: store.baselineSeededAt || null };
}

/** 每个渠道池最近一次轮换记录（用于「各功能当前渠道」列表展示最近更换时间） */
function latestByPool(rotations) {
  const map = new Map();
  for (const e of rotations || []) {
    if (!e || e.targetType !== 'pool' || !e.targetKey) continue;
    const prev = map.get(e.targetKey);
    if (!prev || (Number(e.at) || 0) > (Number(prev.at) || 0)) map.set(e.targetKey, e);
  }
  return map;
}

module.exports = {
  ROTATIONS_ID, MAX_ROTATIONS,
  readStore, listRotations, latestByPool,
  recordPoolResults, recordFeatureChange, ensureBaseline
};
