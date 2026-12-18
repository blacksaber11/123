'use strict';

const { newId, prevMonthKey, monthKey } = require('./util');
const ordersSvc = require('./services/orders');
const adminSvc = require('./services/admin');
const promotersSvc = require('./services/promoters');
const jutuikeSync = require('./integrations/jutuikeSync');
const channelSync = require('./integrations/channelSync');

async function acquireLock(ctx, name, ttlMs = 55000) {
  const { store } = ctx;
  const owner = newId('lock');
  const ok = await store.transaction(async (tx) => {
    const now = Date.now();
    const existing = await tx.get('locks', name);
    if (existing && existing.expiresAt > now && existing.owner !== owner) return false;
    const doc = { name, owner, expiresAt: now + ttlMs, updatedAt: now };
    if (existing) await tx.update('locks', name, doc, { expectedVersion: existing._v });
    else await tx.insert('locks', name, { ...doc, createdAt: now });
    return true;
  });
  return ok ? owner : null;
}

async function withLock(ctx, name, ttlMs, fn) {
  const owner = await acquireLock(ctx, name, ttlMs);
  if (!owner) return { skipped: true, reason: 'locked' };
  // 锁心跳续期：避免任务执行时间超过锁 TTL 导致锁提前释放、多实例重复执行
  const renewMs = Math.max(5000, Math.floor(ttlMs / 3));
  const timer = setInterval(async () => {
    try {
      await ctx.store.transaction(async (tx) => {
        const l = await tx.get('locks', name);
        if (!l || l.owner !== owner) return;
        await tx.update('locks', name, { expiresAt: Date.now() + ttlMs, updatedAt: Date.now() }, { expectedVersion: l._v });
      });
    } catch {}
  }, renewMs);
  if (timer.unref) timer.unref();
  try {
    return await fn();
  } finally {
    clearInterval(timer);
    try {
      await ctx.store.transaction(async (tx) => {
        const l = await tx.get('locks', name);
        if (l && l.owner === owner) await tx.remove('locks', name);
      });
    } catch {}
  }
}

async function recordJobRun(ctx, type, result, extra = {}) {
  try {
    await ctx.store.insert('job_runs', newId('jr'), { type, result: typeof result === 'object' ? result : { value: result }, ...extra, createdAt: Date.now() });
  } catch {}
}

async function jobSettleDueOrders(ctx) {
  return withLock(ctx, 'job:settle_due_orders', 55000, async () => {
    const res = await ordersSvc.settleDueOrders(ctx);
    if (res.processed > 0) await recordJobRun(ctx, 'settle_due_orders', { processed: res.processed });
    return res;
  });
}

async function jobRetryDeadLetters(ctx) {
  return withLock(ctx, 'job:retry_dead_letters', 55000, async () => {
    const now = Date.now();
    const dlq = await ctx.store.list('dead_letters', d => d.status === 'pending' && d.queue === 'order_credit' && (d.nextRetryAt || 0) <= now && (d.retries || 0) < 5);
    const results = [];
    const systemActor = { type: 'system', id: 'scheduler', name: 'scheduler', role: 'system' };
    for (const d of dlq.slice(0, 50)) {
      try {
        const r = await adminSvc.retryDeadLetter(ctx, systemActor, d.id, {});
        results.push({ id: d.id, ok: !!(r && r.ok) });
      } catch (e) {
        results.push({ id: d.id, ok: false, error: e.message });
      }
    }
    if (results.length) await recordJobRun(ctx, 'retry_dead_letters', { processed: results.length });
    return { processed: results.length, results };
  });
}

async function jobReplayPendingWebhooks(ctx) {
  return withLock(ctx, 'job:replay_pending_webhooks', 55000, async () => {
    const list = await ctx.store.query('webhook_pending', { orderBy: 'createdAt', orderDir: 'asc', limit: 50, offset: 0 });
    const groups = new Map();
    for (const item of list.items) {
      const key = `${item.channelKey}|${item.upstreamOrderId}`;
      if (!groups.has(key)) groups.set(key, { channelKey: item.channelKey, upstreamOrderId: item.upstreamOrderId });
    }
    let replayed = 0;
    for (const g of groups.values()) {
      try {
        const r = await ordersSvc.replayPendingEvents(ctx, g.channelKey, g.upstreamOrderId);
        replayed += r.replayed || 0;
      } catch {}
    }
    if (groups.size) await recordJobRun(ctx, 'replay_pending_webhooks', { groups: groups.size, replayed });
    return { groups: groups.size, replayed };
  });
}

async function jobCleanupNonces(ctx) {
  return withLock(ctx, 'job:cleanup_nonces', 55000, async () => {
    const now = Date.now();
    let removed = 0;
    const plan = [
      ['nonces', now, 50000],
      ['webhook_events', now, 20000],
      ['webhook_pending', now, 20000],
      ['review_grants', now - 86400000, 5000],
      ['click_logs', now - 90 * 86400000, 10000]
    ];
    for (const [col, threshold, limit] of plan) {
      try {
        const field = col === 'click_logs' ? 'createdAt' : 'expiresAt';
        removed += await ctx.store.purgeBefore(col, field, threshold, limit);
      } catch {}
    }
    if (removed) await recordJobRun(ctx, 'cleanup_nonces', { removed });
    return { removed };
  });
}

async function jobMonthlyLeaderReview(ctx, { force = false } = {}) {
  const now = Date.now();
  const mk = monthKey(now);
  const day = new Date(now + 8 * 3600000).getUTCDate();
  if (!force && day !== 1) return { skipped: true, reason: 'not_first_day' };
  return withLock(ctx, `job:leader_review:${mk}`, 10 * 60000, async () => {
    const markerId = `leader_review:${mk}`;
    if (!force && await ctx.store.get('job_runs', markerId)) return { skipped: true, reason: 'already_ran' };
    const res = await promotersSvc.runLeaderMonthlyReview(ctx, { month: prevMonthKey(now), nowMs: now });
    try { await ctx.store.insert('job_runs', markerId, { type: 'leader_monthly_review', month: prevMonthKey(now), result: { total: res.total }, createdAt: now }); } catch {}
    return res;
  });
}

async function jobSyncJutuike(ctx) {
  if (!ctx.config.liveChannelCalls) return { skipped: true, reason: 'live_disabled' };
  return withLock(ctx, 'job:sync_jutuike', 10 * 60000, async () => {
    const ch = await ctx.store.get('channels', 'jutuike');
    if (!ch || ch.status !== 'connected') return { skipped: true, reason: 'channel_not_connected' };
    const res = await jutuikeSync.syncAll(ctx, { ...ch, key: 'jutuike' }, {});
    const now = Date.now();
    await ctx.store.transaction(async (tx) => {
      const fresh = await tx.get('channels', 'jutuike');
      if (fresh) await tx.update('channels', 'jutuike', { lastSyncAt: now, updatedAt: now }, { expectedVersion: fresh._v });
      const note = res.ok
        ? `商品/活动 ${res.activities ? res.activities.upserted : 0} 个，订单 ${res.orders ? res.orders.fetched : 0} 条（匹配 ${res.orders ? res.orders.matched : 0}，待归因 ${res.orders ? res.orders.unmatched : 0}）`
        : (res.errors || []).join('；');
      await tx.insert('job_runs', newId('jr'), {
        type: 'channel_sync', channelKey: 'jutuike', status: res.ok ? 'success' : 'error',
        note: String(note || '').slice(0, 300), result: res, createdAt: now, actorId: 'scheduler'
      });
    });
    if (ctx.cache) ctx.cache.invalidatePrefix('catalog:');
    return res;
  });
}

async function jobSyncChannels(ctx) {
  if (!ctx.config.liveChannelCalls) return { skipped: true, reason: 'live_disabled' };
  return withLock(ctx, 'job:sync_channels', 10 * 60000, async () => {
    const channels = await ctx.store.list('channels');
    const connected = channels.filter(c => c.status === 'connected');
    const now = Date.now();
    const summary = {};
    for (const ch of connected) {
      const key = ch.key;
      try {
        if (key !== 'jutuike' && !channelSync.getAdapter(key)) {
          summary[key] = { skipped: true, reason: 'no_pull_adapter' };
          continue;
        }
        let res;
        let note;
        let ok = true;
        if (key === 'jutuike') {
          res = await jutuikeSync.syncAll(ctx, { ...ch, key }, {});
          ok = !!res.ok;
          note = ok
            ? `商品/活动 ${res.activities ? res.activities.upserted : 0} 个，订单 ${res.orders ? res.orders.fetched : 0} 条（匹配 ${res.orders ? res.orders.matched : 0}，待归因 ${res.orders ? res.orders.unmatched : 0}）`
            : (res.errors || []).join('；');
        } else {
          const r = await channelSync.syncChannel(ctx, { ...ch, key }, { includeProducts: true });
          res = { ok: true, orders: r, products: r.products || null };
          const prodNote = r.products
            ? (r.products.error ? `，商品同步失败：${r.products.error}` : (r.products.skipped ? '' : `，商品 ${r.products.upserted} 个`))
            : '';
          note = `${ch.name || key} 订单 ${r.fetched} 条（匹配 ${r.matched}，新建 ${r.created}，待归因 ${r.unmatched}，核销 ${r.confirmed}，结算 ${r.settled}，冲正 ${r.refunded}）${prodNote}`;
        }
        await ctx.store.transaction(async (tx) => {
          const fresh = await tx.get('channels', key);
          if (fresh && ok) await tx.update('channels', key, { lastSyncAt: now, updatedAt: now }, { expectedVersion: fresh._v });
          await tx.insert('job_runs', newId('jr'), {
            type: 'channel_sync', channelKey: key, status: ok ? 'success' : 'error',
            note: String(note || '').slice(0, 300), result: res, createdAt: now, actorId: 'scheduler'
          });
        });
        summary[key] = { ok };
      } catch (e) {
        summary[key] = { ok: false, error: e.message || String(e) };
        try {
          await recordJobRun(ctx, 'channel_sync', { error: e.message || String(e) }, {
            channelKey: key, status: 'error', actorId: 'scheduler',
            note: String(`同步失败：${e.message || e}`).slice(0, 300)
          });
        } catch {}
      }
    }
    if (ctx.cache) ctx.cache.invalidatePrefix('catalog:');
    return { skipped: false, channels: summary };
  });
}

async function jobChannelWatch(ctx, opts = {}) {
  const channelWatch = require('./services/channelWatch');
  const cfg = await channelWatch.getWatchConfig(ctx.store);
  if (!cfg.enabled) return { skipped: true, reason: 'watch_disabled' };
  if (!opts.force && !(await channelWatch.isWatchDue(ctx, cfg))) return { skipped: true, reason: 'not_due' };
  return withLock(ctx, 'job:channel_watch', 5 * 60000, async () => {
    const res = await channelWatch.runChannelWatch(ctx, opts);
    const now = Date.now();
    const note = `巡检 ${res.channelsChecked} 个渠道，新增/变动 ${res.changes.length} 条，自动修复 ${res.autoFixed.length} 条，当前未闭环风险 ${res.openIssues} 条`;
    await ctx.store.transaction(async (tx) => {
      await tx.insert('job_runs', newId('jr'), {
        type: 'channel_watch', status: res.health === 'critical' ? 'error' : 'success',
        note: String(note).slice(0, 300),
        result: { checkedAt: res.checkedAt, health: res.health, channelsChecked: res.channelsChecked, changes: res.changes.length, autoFixed: res.autoFixed.length, openIssues: res.openIssues, issues: res.issues },
        actorId: opts.actorId || 'scheduler', createdAt: now
      });
    });
    return { skipped: false, ...res };
  });
}

async function jobReportFailure(ctx, name, error) {
  try {
    await ctx.store.insert('alerts', newId('alt'), { level: 'error', title: `定时任务失败：${name}`, detail: String(error && error.message || error).slice(0, 300), status: 'open', createdAt: Date.now() });
  } catch {}
}

function createScheduler(ctx, opts = {}) {
  const intervalMs = Math.max(1000, Number(opts.intervalMs || 60000));
  const timers = [];
  let running = false;
  const wrap = (name, fn) => async () => {
    if (running) return;
    try { await fn(); } catch (e) { await jobReportFailure(ctx, name, e); console.error(JSON.stringify({ level: 'error', job: name, message: e.message })); }
  };
  return {
    start() {
      if (running) return;
      running = true;
      timers.push(setInterval(wrap('settle_due_orders', () => jobSettleDueOrders(ctx)), Math.max(10000, Math.min(30000, intervalMs))));
      timers.push(setInterval(wrap('retry_dead_letters', () => jobRetryDeadLetters(ctx)), Math.max(5000, Math.round(intervalMs / 2))));
      timers.push(setInterval(wrap('replay_pending_webhooks', () => jobReplayPendingWebhooks(ctx)), Math.max(10000, Math.round(intervalMs / 2))));
      timers.push(setInterval(wrap('cleanup_nonces', () => jobCleanupNonces(ctx)), Math.max(30000, Math.min(60000, intervalMs))));
      timers.push(setInterval(wrap('monthly_leader_review', () => jobMonthlyLeaderReview(ctx)), Math.max(60000, intervalMs * 60)));
      timers.push(setInterval(wrap('sync_channels', () => jobSyncChannels(ctx)), Math.max(60000, intervalMs * 10)));
      // 渠道变动巡检 / 风险修复：每分钟检查是否到达后台配置的巡检周期
      timers.push(setInterval(wrap('channel_watch', () => jobChannelWatch(ctx)), 60000));
      for (const t of timers) if (t.unref) t.unref();
      // 启动后延迟执行一次补偿任务
      setTimeout(() => { wrap('settle_due_orders_startup', () => jobSettleDueOrders(ctx))(); }, Math.min(5000, intervalMs)).unref?.();
    },
    stop() {
      running = false;
      for (const t of timers) clearInterval(t);
      timers.length = 0;
    }
  };
}

module.exports = {
  acquireLock, jobSettleDueOrders, jobRetryDeadLetters, jobReplayPendingWebhooks, jobCleanupNonces,
  jobMonthlyLeaderReview, jobSyncJutuike, jobSyncChannels, jobChannelWatch, createScheduler
};
