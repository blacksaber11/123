'use strict';

/**
 * 活动与领券渠道维护：
 * 1) 到期活动自动下线（endAt <= now）；
 * 2) 已下线/过期活动对应的合成活动商品同步下架（避免首页还剩死卡片）；
 * 3) 抽样调用上游转链接口做链接健康巡检，上游返回「活动已结束/暂停推广/不存在」时自动下线。
 */
const crypto = require('node:crypto');
const { decryptField } = require('../security/crypto');
const jutuike = require('../integrations/jutuike');

const UNAVAILABLE_RE = /未找到.*活动|暂停推广|已下线|活动结束|活动过期|活动不存在|数据返回失败/;

function getApiKey(ctx, channel) {
  const enc = channel && channel.config && channel.config.apiKey;
  if (!enc) throw new Error('聚推客 API Key 未配置');
  const key = decryptField(enc, ctx.config.fieldKey);
  if (!key) throw new Error('聚推客 API Key 解密失败');
  return key;
}

async function offlineSyntheticProducts(ctx, activities, now) {
  const byId = new Map(activities.map(a => [a.id, a]));
  const byActId = new Map();
  for (const a of activities) {
    if (a.actId) byActId.set(Number(a.actId), a);
  }
  // 合成活动商品数量少，按 status+synthetic 生成列索引 + 轻量字段查询，避免整表扫描全部商品
  let products = [];
  try {
    const res = await ctx.store.query('products', {
      where: { status: 'active', synthetic: true },
      fields: ['id', 'actId', 'activityId', 'status'], orderBy: 'id', orderDir: 'asc', limit: 2000, offset: 0, skipCount: true
    });
    products = (res && res.items) || [];
  } catch (e) { products = []; }
  let count = 0;
  for (const p of products) {
    let act = null;
    if (p.actId) act = byActId.get(Number(p.actId)) || byId.get(`jutuike_${p.actId}`) || null;
    else if (p.activityId) act = byId.get(String(p.activityId)) || null;
    const dead = !act
      || act.status !== 'online'
      || !!(act.endAt && Number(act.endAt) <= now)
      || !!(act.startAt && Number(act.startAt) > now);
    if (!dead) continue;
    try {
      await ctx.store.transaction(async (tx) => {
        const cur = await tx.get('products', p.id);
        if (!cur || cur.status !== 'active') return;
        await tx.update('products', p.id, {
          status: 'offline', offlineReason: 'activity_offline', offlineAt: now, updatedAt: now
        }, { expectedVersion: cur._v });
      });
      count += 1;
    } catch (e) { /* 单个商品并发更新冲突忽略 */ }
  }
  return count;
}

async function runActivityMaintenance(ctx, opts = {}) {
  const now = Date.now();
  const summary = {
    checkedAt: now, expiredOffline: 0, productsOffline: 0,
    linkChecked: 0, linkOffline: 0, linkErrors: [], skippedProbe: false
  };
  const acts = await ctx.store.list('activities');

  // 1) 过期活动自动下线
  for (const a of acts) {
    if (!a || a.status !== 'online' || !a.endAt || Number(a.endAt) > now) continue;
    try {
      await ctx.store.transaction(async (tx) => {
        const cur = await tx.get('activities', a.id);
        if (!cur || cur.status !== 'online') return;
        await tx.update('activities', a.id, {
          status: 'offline', offlineReason: 'expired', offlineAt: now, updatedAt: now
        }, { expectedVersion: cur._v });
      });
      a.status = 'offline';
      a.offlineReason = 'expired';
      summary.expiredOffline += 1;
    } catch (e) { /* ignore */ }
  }

  // 2) 清理已失效活动对应的合成商品（首轮）
  summary.productsOffline += await offlineSyntheticProducts(ctx, acts, now);

  // 3) 活动链接健康巡检（抽样，优先最久未检查的活动）
  if (opts.probe === false || ctx.config.liveChannelCalls === false) {
    summary.skippedProbe = true;
  } else {
    const channel = await ctx.store.get('channels', 'jutuike');
    if (!channel || channel.status !== 'connected' || channel.guideOnly) {
      summary.skippedProbe = true;
    } else {
      let apiKey = '';
      try { apiKey = getApiKey(ctx, channel); }
      catch (e) { summary.skippedProbe = true; summary.linkErrors.push(String(e.message || e)); }
      if (apiKey) {
        const limit = Math.max(1, Math.min(20, Number(opts.probeLimit) || 6));
        const candidates = acts
          .filter(a => a && a.source === 'jutuike' && a.status === 'online' && Number(a.actId) > 0)
          .sort((a, b) => (Number(a.lastLinkCheckAt) || 0) - (Number(b.lastLinkCheckAt) || 0))
          .slice(0, limit);
        for (const a of candidates) {
          summary.linkChecked += 1;
          const sid = 'chk' + crypto.randomBytes(6).toString('hex');
          try {
            await jutuike.generateLink({ apiKey, sid, actId: Number(a.actId) });
            a.lastLinkCheckAt = Date.now();
            await ctx.store.transaction(async (tx) => {
              const cur = await tx.get('activities', a.id);
              if (!cur) return;
              await tx.update('activities', a.id, {
                lastLinkCheckAt: Date.now(), linkOk: true, linkError: '', updatedAt: Date.now()
              }, { expectedVersion: cur._v });
            });
          } catch (e) {
            const msg = String((e && e.message) || '');
            const unavailable = UNAVAILABLE_RE.test(msg);
            if (unavailable) {
              summary.linkOffline += 1;
              a.status = 'offline';
              a.offlineReason = 'upstream_unavailable';
            } else {
              summary.linkErrors.push(`${a.id}:${msg.slice(0, 80)}`);
            }
            try {
              await ctx.store.transaction(async (tx) => {
                const cur = await tx.get('activities', a.id);
                if (!cur) return;
                const patch = {
                  lastLinkCheckAt: Date.now(), linkOk: false, linkError: msg.slice(0, 120), updatedAt: Date.now()
                };
                if (unavailable) {
                  patch.status = 'offline';
                  patch.offlineReason = 'upstream_unavailable';
                  patch.offlineAt = Date.now();
                }
                await tx.update('activities', a.id, patch, { expectedVersion: cur._v });
              });
            } catch (e2) { /* ignore */ }
          }
        }
      }
    }
  }

  // 4) 巡检后再次清理合成商品
  summary.productsOffline += await offlineSyntheticProducts(ctx, acts, Date.now());

  // 商品缓存按短 TTL + SWR 自动刷新，巡检后不再清空 catalog: 前缀
  return summary;
}

/**
 * 全量活动链接核验（每日核对用）：
 * - 在线聚推客活动逐个探测链接，上游返回「活动结束 / 暂停推广 / 不存在」时下线；
 * - 之前因上游不可用下线的活动（未过期）重新探测，链接恢复可用则重新上线（避免新增/恢复的活动一直不展示）；
 * - 并发受限，避免打爆上游接口。
 */
async function probeAllActivities(ctx, opts = {}) {
  const now = Date.now();
  const summary = { checked: 0, offline: 0, restored: 0, skipped: 0, errors: [] };
  const channel = await ctx.store.get('channels', 'jutuike');
  if (!channel || channel.status !== 'connected' || channel.guideOnly) {
    summary.skipped = 1;
    return summary;
  }
  let apiKey = '';
  try { apiKey = getApiKey(ctx, channel); }
  catch (e) { summary.skipped = 1; summary.errors.push(String((e && e.message) || e)); return summary; }
  const acts = await ctx.store.list('activities');
  const isJtk = (a) => a && a.source === 'jutuike' && Number(a.actId) > 0;
  const notExpired = (a) => !a.endAt || Number(a.endAt) > now;
  const online = acts.filter(a => isJtk(a) && a.status === 'online' && notExpired(a));
  const restoreCandidates = opts.restore === false ? [] : acts.filter(a => isJtk(a) && a.status !== 'online' && a.offlineReason === 'upstream_unavailable' && notExpired(a));
  const tasks = online.map(a => ({ a, action: 'verify' })).concat(restoreCandidates.map(a => ({ a, action: 'restore' })));
  if (!tasks.length) return summary;
  const concurrency = Math.max(1, Math.min(8, Number(opts.concurrency) || 4));
  let cursor = 0;
  const worker = async () => {
    while (cursor < tasks.length) {
      const task = tasks[cursor];
      cursor += 1;
      const a = task.a;
      let ok = false;
      let unavailable = false;
      let msg = '';
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const sid = 'chk' + crypto.randomBytes(6).toString('hex');
        try {
          await jutuike.generateLink({ apiKey, sid, actId: Number(a.actId) });
          ok = true;
          break;
        } catch (e) {
          msg = String((e && e.message) || '');
          unavailable = UNAVAILABLE_RE.test(msg);
          if (unavailable) break;
          if (attempt === 0) await new Promise(r => setTimeout(r, 300));
        }
      }
      summary.checked += 1;
      try {
        await ctx.store.transaction(async (tx) => {
          const cur = await tx.get('activities', a.id);
          if (!cur) return;
          const ts = Date.now();
          if (ok) {
            const patch = { lastLinkCheckAt: ts, linkOk: true, linkError: '', updatedAt: ts };
            if (task.action === 'restore' && cur.status !== 'online') {
              patch.status = 'online';
              patch.offlineReason = null;
              patch.offlineAt = null;
              summary.restored += 1;
            }
            await tx.update('activities', a.id, patch, { expectedVersion: cur._v });
          } else if (unavailable) {
            const patch = { lastLinkCheckAt: ts, linkOk: false, linkError: msg.slice(0, 120), updatedAt: ts };
            if (cur.status === 'online') {
              patch.status = 'offline';
              patch.offlineReason = 'upstream_unavailable';
              patch.offlineAt = ts;
              summary.offline += 1;
            }
            await tx.update('activities', a.id, patch, { expectedVersion: cur._v });
          } else {
            await tx.update('activities', a.id, { lastLinkCheckAt: ts, linkOk: false, linkError: msg.slice(0, 120), updatedAt: ts }, { expectedVersion: cur._v });
            summary.errors.push(`${a.id}:${msg.slice(0, 60)}`);
          }
        });
      } catch (e) {
        summary.errors.push(`${a.id}:${String((e && e.message) || e).slice(0, 60)}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, worker));
  if (summary.errors.length > 20) summary.errors.length = 20;
  return summary;
}

module.exports = { runActivityMaintenance, probeAllActivities, UNAVAILABLE_RE };
