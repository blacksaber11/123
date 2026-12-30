'use strict';

const { newId, prevMonthKey, monthKey } = require('./util');
const ordersSvc = require('./services/orders');
const adminSvc = require('./services/admin');
const promotersSvc = require('./services/promoters');
const jutuikeSync = require('./integrations/jutuikeSync');
const channelSync = require('./integrations/channelSync');
const channelAdapters = require('./integrations/channelAdapters');
const activityMaintenance = require('./services/activityMaintenance');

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
    if (res.processed > 0 || res.waitingChannelReceipt > 0) {
      await recordJobRun(ctx, 'settle_due_orders', {
        processed: res.processed, credited: res.credited || 0,
        skipped: res.skipped || 0, failed: res.failed || 0,
        waitingChannelReceipt: res.waitingChannelReceipt || 0
      });
    }
    return res;
  });
}

async function jobRetryDeadLetters(ctx) {
  return withLock(ctx, 'job:retry_dead_letters', 55000, async () => {
    const now = Date.now();
    const systemActor = { type: 'system', id: 'scheduler', name: 'scheduler', role: 'system' };
    const results = [];
    const dlq = await ctx.store.list('dead_letters', d => d.status === 'pending' && d.queue === 'order_credit' && (d.nextRetryAt || 0) <= now && (d.retries || 0) < 5);
    for (const d of dlq.slice(0, 50)) {
      try {
        const r = await adminSvc.retryDeadLetter(ctx, systemActor, d.id, {});
        results.push({ id: d.id, queue: d.queue, ok: !!(r && r.ok) });
      } catch (e) {
        results.push({ id: d.id, queue: d.queue, ok: false, error: e.message });
      }
    }
    // 订单同步待归因记录：自动重试归因与补单（退避重试，最多 8 次）
    const orderRecovery = require('./services/orderRecovery');
    const dlOrders = await ctx.store.list('dead_letters', d =>
      d.status === 'pending' && orderRecovery.ORDER_SYNC_QUEUES.includes(d.queue) &&
      (d.nextRetryAt || 0) <= now && (d.retries || 0) < orderRecovery.MAX_AUTO_RETRY
    );
    for (const d of dlOrders.slice(0, 30)) {
      try {
        const r = await orderRecovery.retryDeadLetterOrder(ctx, systemActor, d.id, {}, {});
        results.push({ id: d.id, queue: d.queue, ok: !!(r && r.ok), error: r && r.ok ? undefined : (r && r.error) });
      } catch (e) {
        results.push({ id: d.id, queue: d.queue, ok: false, error: e.message });
      }
    }
    if (results.length) await recordJobRun(ctx, 'retry_dead_letters', { processed: results.length, results });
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

async function jobExpireInviteRelations(ctx) {
  return withLock(ctx, 'job:expire_invite_relations', 55000, async () => {
    const now = Date.now();
    const list = await ctx.store.list('user_relations', (r) => r.status === 'active');
    if (!list.length) return { expired: 0, cleared: 0 };
    let expired = 0;
    const invitees = new Set();
    for (const rel of list) {
      let expiresAt = Number(rel.expiresAt) || 0;
      let lastOrderAt = Number(rel.lastOrderAt) || 0;
      if (!expiresAt) {
        // 兼容旧关系：按绑定时间与历史有效订单推算 15 天有效期
        try {
          const orders = await ctx.store.findBy('orders', 'buyerId', rel.inviteeId);
          for (const o of orders) {
            if (o && !['refunded', 'reversed'].includes(o.status)) lastOrderAt = Math.max(lastOrderAt, Number(o.createdAt) || 0);
          }
        } catch (e) { /* 忽略订单查询异常 */ }
        expiresAt = Math.max(Number(rel.boundAt || rel.createdAt) || 0, lastOrderAt) + 15 * 86400000;
        try {
          const cur = await ctx.store.get('user_relations', rel.id);
          if (cur && cur._v === rel._v) {
            await ctx.store.update('user_relations', rel.id, { expiresAt, ...(lastOrderAt ? { lastOrderAt } : {}) }, { expectedVersion: rel._v });
          }
        } catch (e) { /* 兼容补写失败不阻断过期处理 */ }
      }
      if (expiresAt <= now) {
        try {
          const cur = await ctx.store.get('user_relations', rel.id);
          if (cur && cur.status === 'active') {
            await ctx.store.update('user_relations', rel.id, {
              status: 'expired', expiredAt: now, expireReason: 'inactive_15d', expiresAt, updatedAt: now
            }, { expectedVersion: cur._v });
            expired += 1;
            invitees.add(rel.inviteeId);
          }
        } catch (e) { /* 单条过期失败不影响其它关系 */ }
      }
    }
    let cleared = 0;
    for (const inviteeId of invitees) {
      try {
        const rels = await ctx.store.findBy('user_relations', 'inviteeId', inviteeId);
        if (rels.some(r => r.status === 'active')) continue;
        const u = await ctx.store.get('users', inviteeId);
        if (u && u.inviterId) {
          await ctx.store.update('users', inviteeId, {
            inviterId: null, inviterInviteCode: null, boundAt: null, bindSource: null, inviterExpiresAt: null, updatedAt: now
          }, { expectedVersion: u._v });
          cleared += 1;
        }
      } catch (e) { /* 忽略单个用户清理失败 */ }
    }
    if (expired || cleared) await recordJobRun(ctx, 'expire_invite_relations', { expired, cleared });
    return { expired, cleared };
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

// 淘宝直连切换成功后，分批下架此前由聚推客聚合入库的淘宝商品，避免用户端出现重复商品
async function offlineJutuikeTaobaoProducts(ctx) {
  // 只加载聚推客渠道的电商商品轻量字段（走索引），再筛出淘宝来源，避免整表扫描
  const active = await jutuikeSync.listActiveSceneProducts(ctx.store, 'ec', {
    channelKey: 'jutuike', fields: ['id', 'status', 'ecSource', 'goodsSource']
  });
  const targets = active.filter(p => p && p.status === 'active' && p.ecSource === 'jutuike' && p.goodsSource === 'taobao');
  let offline = 0;
  const batchSize = 300;
  for (let i = 0; i < targets.length; i += batchSize) {
    const batch = targets.slice(i, i + batchSize);
    await ctx.store.transaction(async (tx) => {
      for (const old of batch) {
        const cur = await tx.get('products', old.id);
        if (cur && cur.status === 'active') {
          await tx.update('products', cur.id, { status: 'offline', offlineReason: 'direct_replaced', updatedAt: Date.now() }, { expectedVersion: cur._v });
          offline += 1;
        }
      }
    });
  }
  return offline;
}

// 淘宝直连商品池上限：默认不限制（0=全量导入），可通过环境变量 TAOBAO_MAX_ACTIVE_PRODUCTS 配置上限
const TAOBAO_MAX_ACTIVE_PRODUCTS = Number.isFinite(Number(process.env.TAOBAO_MAX_ACTIVE_PRODUCTS))
  ? Math.max(0, Math.floor(Number(process.env.TAOBAO_MAX_ACTIVE_PRODUCTS)))
  : 0;
async function pruneTaobaoDirectProducts(ctx, maxActive = TAOBAO_MAX_ACTIVE_PRODUCTS) {
  if (!(Number(maxActive) > 0)) return 0;
  let all = [];
  try {
    // 分页 + 轻量字段投影，避免一次性加载数十万条淘宝直连完整商品文档
    const pageSize = 2000;
    for (let offset = 0; offset < 400000; offset += pageSize) {
      const res = await ctx.store.query('products', {
        where: { status: 'active', channelKey: 'taobao', scene: 'ec' },
        fields: ['id', 'commissionRate', 'updatedAt'],
        orderBy: 'id', orderDir: 'asc', limit: pageSize, offset, skipCount: true
      });
      const items = (res && res.items) || [];
      all.push(...items);
      if (items.length < pageSize) break;
    }
  } catch (e) { return 0; }
  if (all.length <= maxActive) return 0;
  const ranked = all.slice().sort((a, b) => {
    const ca = Number(a.commissionRate) || 0;
    const cb = Number(b.commissionRate) || 0;
    if (cb !== ca) return cb - ca;
    return (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0);
  });
  const drop = ranked.slice(maxActive);
  let offline = 0;
  const BATCH = 250;
  for (let i = 0; i < drop.length; i += BATCH) {
    const batch = drop.slice(i, i + BATCH);
    await ctx.store.transaction(async (tx) => {
      for (const old of batch) {
        const cur = await tx.get('products', old.id);
        if (cur && cur.status === 'active') {
          await tx.update('products', cur.id, { status: 'offline', offlineReason: 'catalog_trimmed', updatedAt: Date.now() }, { expectedVersion: cur._v });
          offline += 1;
        }
      }
    });
  }
  return offline;
}

// 淘宝商品：优先走淘宝联盟直连；直连不可用（接口权限 / 授权 / 无数据）时自动回退聚推客聚合
async function jobSyncJutuikeEcommerce(ctx) {
  if (!ctx.config.liveChannelCalls) return { skipped: true, reason: 'live_disabled' };
  const tbKeywords = channelAdapters.TAOBAO_UPGRADE_KEYWORDS || [];
  // 每 4 小时轮换一个品类关键词深度翻页，逐步扩大淘宝直连商品覆盖
  const tbKeyword = tbKeywords.length ? tbKeywords[Math.floor(Date.now() / (4 * 3600 * 1000)) % tbKeywords.length] : '';
  return withLock(ctx, 'job:sync_jutuike_ecommerce', 30 * 60000, async () => {
    let directError = '';
    const tb = await ctx.store.get('channels', 'taobao');
    if (tb && tb.status === 'connected' && !tb.guideOnly) {
      try {
        const direct = await channelSync.syncChannelProducts(ctx, { ...tb, key: 'taobao' }, {
          pageSize: 100, maxPages: 50, delayMs: 40, deferWrites: true, searchText: tbKeyword
        });
        if (direct && !direct.skipped && Array.isArray(direct.pendingWrites) && direct.pendingWrites.length) {
          const applied = await channelSync.applyProductWrites(ctx, direct.pendingWrites, 300);
          const upserted = applied.upserted || 0;
          if (upserted > 0) {
            const offline = await offlineJutuikeTaobaoProducts(ctx);
            const pruned = await pruneTaobaoDirectProducts(ctx);
            await recordJobRun(ctx, 'ecommerce_sync', { mode: 'direct', keyword: direct.keyword || tbKeyword, pages: direct.pages, fetched: direct.fetched, upserted, offlineJutuike: offline, pruned }, {
              channelKey: 'taobao', status: 'success', actorId: 'scheduler',
              note: String(`淘宝直连商品同步 ${upserted} 个（关键词 ${direct.keyword || tbKeyword || '-'}，${direct.pages || 0} 页${offline ? `，下架聚推客旧商品 ${offline} 个` : ''}${pruned ? `，超出上限裁剪 ${pruned} 个` : ''}）`).slice(0, 300)
            });
            /* 商品缓存采用短 TTL + stale-while-revalidate，同步后不暴力清空 catalog: 前缀，避免同步期间缓存持续失效 */
            return { mode: 'direct', channelKey: 'taobao', keyword: direct.keyword || tbKeyword, pages: direct.pages, fetched: direct.fetched, upserted, offlineJutuike: offline, pruned };
          }
          directError = '直连未返回可入库商品';
        } else {
          directError = (direct && direct.skipped && direct.reason) || '直连未返回商品';
        }
      } catch (e) {
        directError = (e && e.message) || String(e);
      }
    } else {
      directError = '淘宝直连渠道未连接';
    }
    // 直连不可用：回退聚推客聚合，保证淘宝商品目录与转链不受影响
    const ch = await ctx.store.get('channels', 'jutuike');
    if (!ch || ch.status !== 'connected') {
      await recordJobRun(ctx, 'ecommerce_sync', { mode: 'skipped', directError }, {
        channelKey: 'taobao', status: 'error', actorId: 'scheduler',
        note: String(`淘宝直连不可用（${directError}），且聚推客渠道未连接`).slice(0, 300)
      });
      return { skipped: true, reason: 'channel_not_connected', directError };
    }
    const res = await jutuikeSync.syncEcommerce(ctx, { ...ch, key: 'jutuike' }, { pagesPerCat: 10, sources: ['taobao'] });
    const hasError = !!(res.errors && res.errors.length);
    await recordJobRun(ctx, 'ecommerce_sync', { mode: 'jutuike_fallback', directError, upserted: res.upserted || 0 }, {
      channelKey: 'jutuike', status: res.upserted > 0 || !hasError ? 'success' : 'error', actorId: 'scheduler',
      note: String(`淘宝直连不可用（${directError.slice(0, 80)}），已回退聚推客聚合：商品 ${res.upserted || 0} 个`).slice(0, 300)
    });
    /* 商品缓存采用短 TTL + stale-while-revalidate，同步后不暴力清空 catalog: 前缀，避免同步期间缓存持续失效 */
    return { mode: 'jutuike_fallback', directError, ...res };
  });
}

async function jobSyncDouyinProducts(ctx) {
  if (!ctx.config.liveChannelCalls) return { skipped: true, reason: 'live_disabled' };
  return withLock(ctx, 'job:sync_douyin_products', 30 * 60000, async () => {
    const ch = await ctx.store.get('channels', 'jutuike');
    if (!ch || ch.status !== 'connected') return { skipped: true, reason: 'channel_not_connected' };
    const res = await jutuikeSync.syncDouyin(ctx, { ...ch, key: 'jutuike' }, { pagesPerCat: 1, maxCategories: 6, pagesPerCity: 2 });
    const hasError = !!(res.errors && res.errors.length);
    await recordJobRun(ctx, 'douyin_sync', {
      channelKey: 'jutuike',
      status: res.upserted > 0 || !hasError ? 'success' : 'skipped',
      actorId: 'scheduler',
      note: String(`抖音电商 ${res.ecommerce ? res.ecommerce.upserted || 0 : 0} 个 / 抖音团购 ${res.local ? res.local.upserted || 0 : 0} 个${hasError ? '；' + res.errors.slice(0, 2).join('；') : ''}`).slice(0, 300)
    });
    /* 商品缓存采用短 TTL + stale-while-revalidate，同步后不暴力清空 catalog: 前缀，避免同步期间缓存持续失效 */
    return res;
  });
}

async function jobSyncJutuikePddProducts(ctx) {
  if (!ctx.config.liveChannelCalls) return { skipped: true, reason: 'live_disabled' };
  return withLock(ctx, 'job:sync_jutuike_pdd', 20 * 60000, async () => {
    const ch = await ctx.store.get('channels', 'jutuike');
    if (!ch || ch.status !== 'connected') return { skipped: true, reason: 'channel_not_connected' };
    const res = await jutuikeSync.syncEcommerce(ctx, { ...ch, key: 'jutuike' }, {
      sources: ['pdd'], pagesPerCat: 50, pageSize: 20, delayMs: 30
    });
    const hasError = !!(res.errors && res.errors.length);
    await recordJobRun(ctx, 'pdd_sync', { upserted: res.upserted || 0, fetched: res.fetched || 0 }, {
      channelKey: 'jutuike',
      status: res.upserted > 0 || !hasError ? 'success' : 'error',
      actorId: 'scheduler',
      note: String(`拼多多聚合商品同步 ${res.upserted || 0} 个（拉取 ${res.fetched || 0} 条 / ${res.pages || 0} 页，下架 ${res.offlineOld || 0}）${hasError ? '；' + res.errors.slice(0, 2).join('；') : ''}`).slice(0, 300)
    });
    /* 商品缓存采用短 TTL + stale-while-revalidate，同步后不暴力清空 catalog: 前缀，避免同步期间缓存持续失效 */
    return res;
  });
}

/** 香折联盟：拼多多商品同步（免费开放 API，按佣金排序；作为拼多多主/备选渠道，与聚推客同池比价） */
async function jobSyncHaojingkeProducts(ctx) {
  if (!ctx.config.liveChannelCalls) return { skipped: true, reason: 'live_disabled' };
  return withLock(ctx, 'job:sync_haojingke', 20 * 60000, async () => {
    const ch = await ctx.store.get('channels', 'haojingke');
    if (!ch || ch.status !== 'connected') return { skipped: true, reason: 'channel_not_connected' };
    // 香折开放 API 共约 6000+ 拼多多商品：按 100 条/页拉取最多 60 页（6000 条），先全量入库；
    // 同步使用延迟批量写入与节流，避免大量写库影响用户端首屏/搜索查询
    const res = await channelSync.syncChannelProducts(ctx, { ...ch, key: 'haojingke' }, {
      pageSize: 100, maxPages: 60, delayMs: 80, deferWrites: true
    });
    const writes = res.pendingWrites || [];
    const applied = await channelSync.applyProductWrites(ctx, writes, 300, { pauseMs: 150 });
    let reconcile = null;
    if (writes.length && res.completed === true) {
      try {
        reconcile = await channelSync.offlineStaleChannelProducts(ctx, 'haojingke', writes.map(w => ({ id: w.id })), { minSeenRatio: 0.5 });
      } catch (e) {
        reconcile = { error: (e && e.message) || String(e) };
      }
    } else if (writes.length) {
      reconcile = { skipped: true, reason: 'incomplete_enumeration' };
    }
    const summary = {
      channelKey: 'haojingke', fetched: res.fetched || 0, upserted: applied.upserted || 0,
      pages: res.pages || 0, skippedItems: res.skippedItems || 0,
      offline: Number(reconcile && reconcile.offline) || 0, reconcile
    };
    const hjkHasError = !!(res.errors && res.errors.length);
    await recordJobRun(ctx, 'haojingke_sync', summary, {
      channelKey: 'haojingke', status: hjkHasError ? 'error' : 'success',
      actorId: 'scheduler',
      note: String(`香折联盟拼多多商品全量检索：上新/更新 ${summary.upserted} 个（拉取 ${summary.fetched} 条 / ${summary.pages} 页${summary.offline ? `，下架失效 ${summary.offline} 个` : ''}${reconcile && reconcile.skipped ? `，失效对账跳过(${reconcile.reason})` : ''}${reconcile && reconcile.error ? `，对账异常(${reconcile.error})` : ''}）`).slice(0, 300)
    });
    return summary;
  });
}

async function jobSyncJdProducts(ctx, opts = {}) {
  if (!ctx.config.liveChannelCalls) return { skipped: true, reason: 'live_disabled' };
  return withLock(ctx, 'job:sync_jd_products', 20 * 60000, async () => {
    const ch = await ctx.store.get('channels', 'jd');
    if (!ch || ch.status !== 'connected' || ch.guideOnly) return { skipped: true, reason: 'channel_not_connected' };
    const res = await channelSync.syncChannel(ctx, { ...ch, key: 'jd' }, {
      includeProducts: true, pageSize: 50, maxPages: 250, multiElite: true, reconcileOffline: true
    });
    const products = res.products || null;
    const rec = (products && products.reconcile) || {};
    const offlineCount = Number(rec.offline) || 0;
    const eliteFailed = !!(rec.skipped && rec.reason === 'elite_errors');
    const failed = !!(products && products.error) || eliteFailed;
    await recordJobRun(ctx, 'jd_product_sync', { products, fetched: res.fetched || 0 }, {
      channelKey: 'jd', status: failed ? 'error' : 'success', actorId: opts.actorId || 'scheduler',
      note: String(products
        ? (products.error
          ? `京东直连商品同步失败：${products.error}`
          : `京东直连商品全量检索：上新/更新 ${products.upserted || 0} 个（跳过未变化 ${products.skipped || 0}${offlineCount ? `，下架失效 ${offlineCount} 个` : ''}${rec.error ? `，失效对账异常(${rec.error})` : (rec.skipped ? `，失效对账跳过(${rec.reason}${eliteFailed && rec.errors && rec.errors[0] ? ':' + String(rec.errors[0]).slice(0, 60) : ''})` : '')}）`)
        : '京东直连商品同步完成').slice(0, 300)
    });
    /* 商品缓存采用短 TTL + stale-while-revalidate，同步后不暴力清空 catalog: 前缀，避免同步期间缓存持续失效 */
    return res;
  });
}

async function jobSyncJutuikeJdProducts(ctx) {
  if (!ctx.config.liveChannelCalls) return { skipped: true, reason: 'live_disabled' };
  return withLock(ctx, 'job:sync_jutuike_jd', 30 * 60000, async () => {
    const ch = await ctx.store.get('channels', 'jutuike');
    if (!ch || ch.status !== 'connected') return { skipped: true, reason: 'channel_not_connected' };
    const res = await jutuikeSync.syncEcommerce(ctx, { ...ch, key: 'jutuike' }, {
      sources: ['jd'], pagesPerCat: 300, pageSize: 20, batchSize: 300, delayMs: 30
    });
    const hasError = !!(res.errors && res.errors.length);
    await recordJobRun(ctx, 'jutuike_jd_sync', { upserted: res.upserted || 0, fetched: res.fetched || 0 }, {
      channelKey: 'jutuike',
      status: res.upserted > 0 || !hasError ? 'success' : 'error',
      actorId: 'scheduler',
      note: String(`京东聚合商品同步 ${res.upserted || 0} 个（拉取 ${res.fetched || 0} 条 / ${res.pages || 0} 页，下架 ${res.offlineOld || 0}）${hasError ? '；' + res.errors.slice(0, 2).join('；') : ''}`).slice(0, 300)
    });
    /* 商品缓存采用短 TTL + stale-while-revalidate，同步后不暴力清空 catalog: 前缀，避免同步期间缓存持续失效 */
    return res;
  });
}

/**
 * 聚推客延迟订单回补：聚推客部分活动（美团霸王餐 / 试吃官 / 赏金红包等）订单回传延迟较长且链接不带 sid，
 * 常规同步的 6 小时支付时间回扫可能错过延迟入账；这里每 3 小时按支付时间 + 更新时间回扫过去 46 小时（避开最近 6 小时由常规任务覆盖），
 * 找到延迟订单后走同一套归因/建单/推进逻辑，不修改正常同步游标。
 */
async function jobJutuikeDelayedOrders(ctx) {
  if (!ctx.config.liveChannelCalls) return { skipped: true, reason: 'live_disabled' };
  return withLock(ctx, 'job:jutuike_delayed_orders', 30 * 60000, async () => {
    const ch = await ctx.store.get('channels', 'jutuike');
    if (!ch || ch.status !== 'connected') return { skipped: true, reason: 'channel_not_connected' };
    const now = Date.now();
    const end = now - 6 * 3600000;
    const start = end - 46 * 3600000;
    const res = await jutuikeSync.syncOrders(ctx, { ...ch, key: 'jutuike' }, {
      rangeStartMs: start, rangeEndMs: end, sweepPayTime: true, queryType: 2,
      includeDouyinLocal: false, skipCursorUpdate: true
    });
    const finishedAt = Date.now();
    try {
      await ctx.store.transaction(async (tx) => {
        await tx.insert('job_runs', newId('jr'), {
          type: 'jutuike_order_backfill', channelKey: 'jutuike', status: 'success',
          note: String(`延迟订单回补：拉取 ${res.fetched} 条（新建 ${res.created}，匹配 ${res.matched}，待归因 ${res.unmatched}）`).slice(0, 300),
          result: res, createdAt: finishedAt, actorId: 'scheduler'
        });
      });
    } catch (e) { /* 记录失败不影响回补结果 */ }
    return res;
  });
}

/**
 * 聚推客长尾佣金刷新：美团赚等活动真实佣金可能延迟结算（如次月入账），
 * 每 6 小时回查近 60 天内佣金仍为 0 或仍为预估的订单，拿到真实佣金后重新核算并补入账。
 */
async function jobJutuikeCommissionRefresh(ctx) {
  if (!ctx.config.liveChannelCalls) return { skipped: true, reason: 'live_disabled' };
  return withLock(ctx, 'job:jutuike_commission_refresh', 20 * 60000, async () => {
    const res = await jutuikeSync.refreshOrderCommissions(ctx, { days: 60, maxOrders: 120 });
    const finishedAt = Date.now();
    try {
      await ctx.store.transaction(async (tx) => {
        await tx.insert('job_runs', newId('jr'), {
          type: 'jutuike_commission_refresh', channelKey: 'jutuike', status: 'success',
          note: String(`长尾佣金刷新：回查 ${res.checked || 0} 单（更新 ${res.updated || 0}，入账 ${res.settled || 0}）`).slice(0, 300),
          result: res, createdAt: finishedAt, actorId: 'scheduler'
        });
      });
    } catch (e) { /* 记录失败不影响刷新结果 */ }
    return res;
  });
}

/**
 * 渠道优先级定时巡检：抽样核对「直连优先 → 同层净佣金最高」是否被严格遵守，
 * 发现同款已有直连渠道却选到聚合渠道等异常时写告警与 job_runs 记录。
 */
async function jobChannelPriorityCheck(ctx) {
  const channelPriority = require('./services/channelPriority');
  const channelPool = require('./services/channelPool');
  return withLock(ctx, 'job:channel_priority_check', 15 * 60000, async () => {
    const winners = await channelPool.getWinnerMap(ctx).catch(() => null);
    const res = await channelPriority.auditChannelPriority(ctx, {
      perChannel: 400,
      winnerFor: channelPool.makeWinnerFor(winners)
    });
    const now = Date.now();
    try {
      await ctx.store.transaction(async (tx) => {
        await tx.insert('job_runs', newId('jr'), {
          type: 'channel_priority_check', channelKey: null,
          status: res.anomalies > 0 ? 'error' : 'success',
          note: String(`渠道优先级巡检：抽样 ${res.scanned || 0} 个，同款跨渠道 ${res.crossChannelGroups || 0} 组（直连优先 ${res.directPreferredGroups || 0} 组，异常 ${res.anomalies || 0} 组）`).slice(0, 300),
          result: res, createdAt: now, actorId: 'scheduler'
        });
      });
    } catch (e) { /* 记录失败不影响巡检 */ }
    return res;
  });
}

/**
 * 渠道池定时比较：每 10 分钟检查哪些「场景+平台」渠道池到期，抽样对比后记录推荐渠道。
 * 间隔由中台「渠道池比较」配置控制（默认：外卖/团购/闪购 2h，酒店/门票 3h，电商 4h，电影/其它 6h）。
 */
async function jobChannelPoolCompare(ctx) {
  const channelPool = require('./services/channelPool');
  return withLock(ctx, 'job:channel_pool_compare', 15 * 60000, async () => {
    const res = await channelPool.runDueComparisons(ctx, { maxPools: 4 });
    if (res && res.compared > 0) {
      const now = Date.now();
      try {
        await ctx.store.transaction(async (tx) => {
          await tx.insert('job_runs', newId('jr'), {
            type: 'channel_pool_compare', channelKey: null, status: 'success',
            note: String(`渠道池定时比较：本轮 ${res.compared} 组（待接入/无数据 ${res.pending || 0} 组，剩余 ${res.dueRemaining || 0} 组下轮继续）`).slice(0, 300),
            result: res.results || [], createdAt: now, actorId: 'scheduler'
          });
        });
      } catch (e) { /* 任务记录失败不影响比较结果 */ }
    }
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
          // 活动列表补齐全部页（最多 10 页 × 100 条），避免每 10 分钟同步只取前 5 页导致长尾活动缺失
          res = await jutuikeSync.syncAll(ctx, { ...ch, key }, { maxPages: 10 });
          ok = !!res.ok;
          note = ok
            ? `商品/活动 ${res.activities ? res.activities.upserted : 0} 个，订单 ${res.orders ? res.orders.fetched : 0} 条（匹配 ${res.orders ? res.orders.matched : 0}，待归因 ${res.orders ? res.orders.unmatched : 0}）`
            : (res.errors || []).join('；');
        } else {
          // 京东 / 淘宝由各自任务同步；美团商品由同城目录按城市全量同步（不能落成无城市商品），这里不再重复拉取
          const includeProducts = !(key === 'jd' || key === 'taobao' || key === 'meituan');
          const r = await channelSync.syncChannel(ctx, { ...ch, key }, { includeProducts });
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
    /* 商品缓存采用短 TTL + stale-while-revalidate，同步后不暴力清空 catalog: 前缀，避免同步期间缓存持续失效 */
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

const JOB_FAIL_TITLE_PREFIX = '定时任务失败：';
/** 启动补跑包装名（xxx_startup）与定时任务名归并为同一任务，避免告警重复 */
function baseJobName(name) {
  return String(name || '').replace(/_startup$/, '');
}

async function listOpenJobFailureAlerts(ctx, baseName) {
  const r = await ctx.store.query('alerts', { where: { status: 'open' }, limit: 200, offset: 0 });
  const items = (r && r.items) || [];
  return items.filter(a => a && typeof a.title === 'string' && (baseName
    ? a.title === `${JOB_FAIL_TITLE_PREFIX}${baseName}`
    : a.title.startsWith(JOB_FAIL_TITLE_PREFIX)));
}

/** 任务失败告警：同一任务只保留一条 open 告警并累加失败次数，避免重复堆积；任务下次成功自动闭环 */
async function jobReportFailure(ctx, name, error) {
  const base = baseJobName(name);
  const title = `${JOB_FAIL_TITLE_PREFIX}${base}`;
  const detail = String((error && error.message) || error || '').slice(0, 300);
  const now = Date.now();
  try {
    const open = await listOpenJobFailureAlerts(ctx, base);
    if (open.length) {
      const keep = open[0];
      const extras = open.slice(1);
      await ctx.store.transaction(async (tx) => {
        await tx.update('alerts', keep.id, {
          detail,
          failCount: (Number(keep.failCount) || 1) + 1,
          lastAt: now,
          updatedAt: now
        }, { expectedVersion: keep._v });
        for (const a of extras) {
          await tx.update('alerts', a.id, {
            status: 'resolved', resolvedBy: 'scheduler_dedupe', resolvedAt: now, updatedAt: now
          }, { expectedVersion: a._v });
        }
      });
      return;
    }
    await ctx.store.insert('alerts', newId('alt'), {
      level: 'error', title, detail, failCount: 1, lastAt: now, status: 'open', createdAt: now, updatedAt: now
    });
  } catch {}
}

/** 任务成功后自动闭环该任务的失败告警 */
async function jobClearFailure(ctx, name) {
  const base = baseJobName(name);
  try {
    const open = await listOpenJobFailureAlerts(ctx, base);
    if (!open.length) return;
    const now = Date.now();
    await ctx.store.transaction(async (tx) => {
      for (const a of open) {
        await tx.update('alerts', a.id, {
          status: 'resolved', resolvedBy: 'scheduler', resolvedAt: now, updatedAt: now
        }, { expectedVersion: a._v });
      }
    });
  } catch {}
}

// 核心大牌点餐活动（聚推客 actId）：每 10 分钟维护前检查是否缺失，缺失时补拉完整活动列表
const CORE_BRAND_ACT_IDS = [16, 38, 46, 33, 58];
async function jobMaintainActivities(ctx, opts = {}) {
  return withLock(ctx, 'job:maintain_activities', 110000, async () => {
    let activitySync = null;
    if (ctx.config.liveChannelCalls && opts.syncMissing !== false) {
      try {
        const ch = await ctx.store.get('channels', 'jutuike');
        if (ch && ch.status === 'connected' && !ch.guideOnly) {
          const acts = await ctx.store.list('activities', (a) => a && a.source === 'jutuike');
          const actIds = new Set(acts.map(a => Number(a.actId)).filter(n => Number.isFinite(n) && n > 0));
          const missing = CORE_BRAND_ACT_IDS.filter(id => !actIds.has(id));
          if (missing.length) {
            const r = await jutuikeSync.syncActivities(ctx, ch, { maxPages: 10, pageSize: 100 });
            activitySync = { missingBefore: missing, fetched: r.fetched, upserted: r.upserted, offline: r.offline };
          }
        }
      } catch (e) {
        activitySync = { error: (e && e.message) || String(e) };
      }
    }
    const summary = await activityMaintenance.runActivityMaintenance(ctx, { probeLimit: 6 });
    if (activitySync) summary.activitySync = activitySync;
    await recordJobRun(ctx, 'maintain_activities', summary);
    return summary;
  });
}

/** 商品一致性/最低价巡检（每 10 分钟）：同渠道重新拉取比对价格/状态、同款最低价标注、缺失品类补拉；结果写入 job_runs */
async function jobProductPatrol(ctx, opts = {}) {
  if (!ctx.config.liveChannelCalls && !opts.forceLocal) return { skipped: true, reason: 'live_disabled' };
  return withLock(ctx, 'job:product_patrol', 10 * 60000, async () => {
    const productPatrol = require('./services/productPatrol');
    const res = await productPatrol.runProductConsistencyPatrol(ctx, opts);
    const note = `抽查 ${res.checked || 0} 个商品，调价 ${(res.priceChanges || []).length}，下架 ${(res.offline || []).length}，同款最低价标注 ${(res.lowestMappings || []).length}，缺失品类补拉 ${(res.replenished || []).length} 城`;
    await recordJobRun(ctx, 'product_patrol', {
      checked: res.checked || 0,
      priceChanges: res.priceChanges || [],
      offline: res.offline || [],
      lowestChanged: res.lowestChanged || [],
      lowestMappings: (res.lowestMappings || []).length,
      missing: res.missing || [],
      replenished: res.replenished || [],
      errors: (res.errors || []).slice(0, 5)
    }, {
      status: (res.errors || []).length ? 'error' : 'success',
      note: String(note).slice(0, 300),
      actorId: opts.actorId || 'scheduler'
    });
    return { skipped: false, ...res };
  });
}

async function latestJobSuccessAt(ctx, type) {
  try {
    const r = await ctx.store.query('job_runs', {
      where: { type }, orderBy: 'createdAt', orderDir: 'desc', limit: 5, offset: 0, skipCount: true
    });
    const hit = ((r && r.items) || []).find(it => it && (it.status === 'success' || it.status == null));
    return hit ? Number(hit.createdAt) || 0 : 0;
  } catch (e) { return 0; }
}

function summarizeMaintenanceStep(key, res) {
  const r = res || {};
  if (r.skipped) return { skipped: true, skippedReason: r.reason || '', note: '' };
  if (key === 'jd') {
    const p = r.products || {};
    const rec = p.reconcile || {};
    const upserted = Number(p.upserted) || 0;
    const offline = Number(rec.offline) || 0;
    return { upserted, offline, note: `更新${upserted}/下架${offline}` };
  }
  if (key === 'taobao') {
    const upserted = Number(r.upserted) || 0;
    const offline = Number(r.offlineJutuike) || 0;
    return { upserted, offline, mode: r.mode || '', note: `更新${upserted}/下架重复${offline}` };
  }
  if (key === 'pdd') {
    const upserted = Number(r.upserted) || 0;
    const offline = Number(r.offlineOld) || 0;
    return { upserted, offline, note: `更新${upserted}/下架${offline}` };
  }
  if (key === 'haojingke') {
    const upserted = Number(r.upserted) || 0;
    const offline = Number(r.offline) || 0;
    return { upserted, offline, note: `更新${upserted}/下架${offline}` };
  }
  if (key === 'meituan') {
    const refreshed = Array.isArray(r.refreshed) ? r.refreshed.length : 0;
    const upserted = Number(r.upserted) || 0;
    return { upserted, offline: 0, refreshed, note: `城市${refreshed}/更新${upserted}` };
  }
  return {};
}

/**
 * 商品库定期维护（每 15 分钟检查一次，各渠道按到期时间触发）：
 * - 京东直连（6h）：36 个京粉精选资源位全量检索，上新/更新/下架失效对账（京粉接口限额 5000 次/天，单轮约 700 次）；
 * - 淘宝（4h）：轮换类目关键词直连检索，上新/更新，自动下架已由直连替代的聚推客旧商品（直连不可用回退聚推客）；
 * - 拼多多（6h）：聚推客 pdd 源全分类检索（自带失效下架）+ 香折联盟全量检索（上新/更新/失效对账下架）；
 * - 美团（45min）：热门城市目录同步（更新价格/销量，下架上游不可售商品）；全部城市每天由 daily_refresh 兜底刷新；
 * - 渠道池比较：每轮检查到期池，刷新各「场景+平台」winner，用户端目录选源与转链自动优先 winner。
 * 商品抽样巡检（product_patrol，每 10 分钟）与同款最低价标注继续由既有任务负责。
 */
async function jobProductLibraryMaintenance(ctx, opts = {}) {
  if (!ctx.config.liveChannelCalls && !opts.force) return { skipped: true, reason: 'live_disabled' };
  return withLock(ctx, 'job:product_library_maintenance', 60 * 60000, async () => {
    const now = Date.now();
    const out = { checkedAt: now, jd: null, taobao: null, pdd: null, haojingke: null, meituan: null, pool: null, errors: [] };
    const minMs = 10 * 60000;
    const iv = (v, def) => Math.max(minMs, Number(v) || def);
    const plan = [
      { key: 'jd', type: 'jd_product_sync', interval: iv(opts.jdIntervalMs, 6 * 3600 * 1000), fn: () => jobSyncJdProducts(ctx, opts) },
      { key: 'taobao', type: 'ecommerce_sync', interval: iv(opts.taobaoIntervalMs, 4 * 3600 * 1000), fn: () => jobSyncJutuikeEcommerce(ctx, opts) },
      { key: 'pdd', type: 'pdd_sync', interval: iv(opts.pddIntervalMs, 6 * 3600 * 1000), fn: () => jobSyncJutuikePddProducts(ctx, opts) },
      { key: 'haojingke', type: 'haojingke_sync', interval: iv(opts.haojingkeIntervalMs, 6 * 3600 * 1000), fn: () => jobSyncHaojingkeProducts(ctx, opts) },
      { key: 'meituan', type: 'hot_city_refresh', interval: iv(opts.meituanIntervalMs, 45 * 60000), fn: () => jobHotCityRefresh(ctx, opts) }
    ];
    for (const step of plan) {
      const forceThis = opts.forceAll === true || (step.key === 'jd' && opts.forceJd === true);
      const last = await latestJobSuccessAt(ctx, step.type);
      if (!forceThis && last > 0 && now - last < step.interval) {
        out[step.key] = { skipped: true, reason: 'recently_synced', lastRunAt: last };
        continue;
      }
      const t0 = Date.now();
      try {
        const res = await step.fn();
        out[step.key] = { ok: true, elapsedMs: Date.now() - t0, ...summarizeMaintenanceStep(step.key, res) };
      } catch (e) {
        const msg = (e && e.message) || String(e);
        out[step.key] = { ok: false, elapsedMs: Date.now() - t0, error: msg };
        out.errors.push(`${step.key} 维护失败：${msg}`);
      }
    }
    // 渠道池到期比较（按各池 intervalMinutes 自动判定是否到期：电商 2h、外卖/闪购 30min 等）
    try {
      const poolRes = await jobChannelPoolCompare(ctx);
      out.pool = {
        compared: (poolRes && poolRes.compared) || 0,
        results: ((poolRes && poolRes.results) || []).map(r => ({
          key: r.key, winner: r.winner, winnerName: r.winnerName, winnerScore: r.winnerScore
        }))
      };
    } catch (e) {
      out.errors.push(`渠道池比较失败：${(e && e.message) || e}`);
    }
    const labels = { jd: '京东', taobao: '淘宝', pdd: '拼多多', haojingke: '香折拼多多', meituan: '美团' };
    const actedKeys = ['jd', 'taobao', 'pdd', 'haojingke', 'meituan'].filter(k => out[k] && out[k].ok && !out[k].skipped);
    const poolActed = !!(out.pool && out.pool.compared > 0);
    if (actedKeys.length || poolActed || out.errors.length) {
      await recordJobRun(ctx, 'product_library_maintenance', {
        steps: { jd: out.jd, taobao: out.taobao, pdd: out.pdd, haojingke: out.haojingke, meituan: out.meituan },
        pool: out.pool, errors: out.errors.slice(0, 5)
      }, {
        status: out.errors.length ? 'error' : 'success',
        actorId: opts.actorId || 'scheduler',
        note: String(`商品库维护：${actedKeys.length ? actedKeys.map(k => `${labels[k]}${out[k].note ? '(' + out[k].note + ')' : ''}`).join('、') : '各渠道未到期'}；渠道池比较 ${out.pool ? out.pool.compared : 0} 组${out.errors.length ? '；' + out.errors.slice(0, 2).join('；') : ''}`).slice(0, 300)
      });
    }
    return out;
  });
}

// 每日核对与刷新：活动（外卖券/打车/直领券）全量同步与链接核验 + 电商商品价格核对 + 本地城市目录刷新
async function jobDailyRefresh(ctx, opts = {}) {
  const dailyRefresh = require('./services/dailyRefresh');
  const now = Date.now();
  const bj = new Date(now + 8 * 3600000);
  const dayKey = bj.toISOString().slice(0, 10);
  const hour = bj.getUTCHours();
  if (!opts.force && hour < 3) return { skipped: true, reason: 'before_window' };
  const markerId = `daily_refresh:${dayKey}`;
  const attemptId = `daily_refresh_attempt:${dayKey}`;
  const MAX_ATTEMPTS = 3;
  if (!opts.force && await ctx.store.get('job_runs', markerId)) return { skipped: true, reason: 'already_ran' };
  if (!opts.force) {
    const prevAttempt = await ctx.store.get('job_runs', attemptId).catch(() => null);
    if (prevAttempt && Number(prevAttempt.attempts || 0) >= MAX_ATTEMPTS) return { skipped: true, reason: 'max_attempts' };
  }
  return withLock(ctx, 'job:daily_refresh', 4 * 3600 * 1000, async () => {
    if (!opts.force && await ctx.store.get('job_runs', markerId)) return { skipped: true, reason: 'already_ran' };
    const report = await dailyRefresh.runDailyRefresh(ctx, opts);
    const finishedAt = Date.now();
    const failed = report.errors.length > 0;
    const prevAttempt = await ctx.store.get('job_runs', attemptId).catch(() => null);
    const attempts = Number((prevAttempt && prevAttempt.attempts) || 0) + 1;
    // 失败时最多重试 3 次（每次 30 分钟检查窗口），避免单日异常被永久跳过；成功或达到上限后写当日已完成标记
    const writeMarker = !failed || attempts >= MAX_ATTEMPTS || opts.force;
    try {
      await ctx.store.transaction(async (tx) => {
        await tx.insert('job_runs', newId('jr'), {
          type: 'daily_refresh', status: failed ? 'error' : 'success',
          note: String(report.summary || '').slice(0, 300), result: report,
          createdAt: finishedAt, actorId: opts.actorId || 'scheduler'
        });
        if (failed && !writeMarker) {
          if (prevAttempt) {
            await tx.update('job_runs', attemptId, { attempts, lastErrors: report.errors.slice(0, 3), updatedAt: finishedAt }, { expectedVersion: prevAttempt._v });
          } else {
            await tx.insert('job_runs', attemptId, { type: 'daily_refresh_attempt', day: dayKey, attempts, lastErrors: report.errors.slice(0, 3), createdAt: finishedAt, updatedAt: finishedAt });
          }
        } else {
          await tx.insert('job_runs', markerId, {
            type: 'daily_refresh_marker', day: dayKey, result: { elapsedMs: report.elapsedMs, errors: report.errors.length, attempts }, createdAt: finishedAt
          });
        }
      });
    } catch (e) { /* 记录失败不影响已完成的刷新结果 */ }
    return { skipped: false, attempts, ...report };
  });
}

// 热门城市目录高频刷新：每 45 分钟优先刷新热门城市，普通城市继续每日轮转
async function jobHotCityRefresh(ctx, opts = {}) {
  return withLock(ctx, 'job:hot_city_refresh', 20 * 60000, async () => {
    const dailyRefresh = require('./services/dailyRefresh');
    const res = await dailyRefresh.refreshHotCities(ctx, { concurrency: 2, timeBudgetMs: 10 * 60 * 1000, ...opts });
    const errors = res.errors || [];
    await recordJobRun(ctx, 'hot_city_refresh', {
      refreshed: (res.refreshed || []).length,
      skipped: res.skipped || 0,
      deferred: res.deferred || 0,
      upserted: res.upserted || 0,
      errors: errors.slice(0, 3),
      targets: res.targets || []
    }, { status: errors.length ? 'error' : 'success' });
    return res;
  });
}

async function jobRegionAgentMaintenance(ctx) {
  return withLock(ctx, 'job:region_agent_maintenance', 55000, async () => {
    const rolesSvc = require('./services/roles');
    const res = await rolesSvc.runRegionAgentMaintenance(ctx, Date.now());
    if (res && (res.agentsReleased || res.agentReminders || res.leadersExpired || res.leaderReminders || res.accountsDisabled)) {
      await recordJobRun(ctx, 'region_agent_maintenance', res);
    }
    return res;
  });
}

async function jobRefreshProductStats(ctx) {
  return withLock(ctx, 'job:refresh_product_stats', 180000, async () => {
    const doc = await ctx.store.get('configs', 'admin_product_stats').catch(() => null);
    const age = doc ? Date.now() - Number(doc.updatedAt || 0) : Infinity;
    // 3 次百万级索引分桶开销较大：24 小时内的统计直接复用，避免定时任务把数据库 IO 打满
    if (doc && age < 24 * 60 * 60 * 1000) return { skipped: true, reason: 'fresh', updatedAt: doc.updatedAt };
    const catalogSvc = require('./services/catalog');
    return catalogSvc.refreshAdminProductStats(ctx);
  });
}

// 提现微信自动打款：后台开关开启且微信支付参数配置完整时，自动发起/续查微信商家转账
async function jobAutoPayoutWithdraws(ctx) {
  const withdrawSvc = require('./services/withdraw');
  const { getWithdrawRules } = require('./services/config');
  const rules = await getWithdrawRules(ctx.store);
  if (!rules.autoPayoutEnabled) return { skipped: true, reason: 'auto_payout_disabled' };
  return withLock(ctx, 'job:auto_payout_withdraws', 120000, async () => {
    const res = await withdrawSvc.runAutoWechatPayout(ctx);
    if (!res.skipped && (res.processed > 0 || res.errors.length)) await recordJobRun(ctx, 'auto_payout_withdraws', res);
    return res;
  });
}

function createScheduler(ctx, opts = {}) {
  const intervalMs = Math.max(1000, Number(opts.intervalMs || 60000));
  const timers = [];
  let running = false;
  const inflight = new Set();
  const wrap = (name, fn) => async () => {
    // 修复：调度器启动后应正常执行任务；仅在已停止或同一任务上次尚未结束时跳过
    if (!running || inflight.has(name)) return;
    inflight.add(name);
    try {
      await fn();
      await jobClearFailure(ctx, name);
    } catch (e) {
      await jobReportFailure(ctx, name, e);
      console.error(JSON.stringify({ level: 'error', job: name, message: e.message }));
    }
    finally { inflight.delete(name); }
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
      // 聚推客延迟订单回补（3 小时一次）：覆盖霸王餐/试吃官等链接无 sid、上游延迟回传的场景
      timers.push(setInterval(wrap('jutuike_delayed_orders', () => jobJutuikeDelayedOrders(ctx)), Math.max(60000, intervalMs * 180)));
      // 聚推客长尾佣金刷新（6 小时一次）：回查延迟结算/零佣金订单，真实佣金回传后自动重算
      timers.push(setInterval(wrap('jutuike_commission_refresh', () => jobJutuikeCommissionRefresh(ctx)), Math.max(60000, intervalMs * 360)));
      // 商品库定期维护（每 15 分钟检查到期渠道）：京东 6h / 淘宝 4h / 拼多多 6h（聚推客+香折）/ 美团热门城市 45min + 渠道池到期比较选优
      timers.push(setInterval(wrap('product_library_maintenance', () => jobProductLibraryMaintenance(ctx)), Math.max(60000, intervalMs * 15)));
      // 聚推客京东聚合商品（补位直连未覆盖 SKU）：每天同步一次，分页限速 + 分批事务
      timers.push(setInterval(wrap('sync_jutuike_jd', () => jobSyncJutuikeJdProducts(ctx)), Math.max(60000, intervalMs * 1440)));
      // 抖音电商（精选联盟/穿山甲 CPS）+ 抖音团购：每 12 小时低频同步一次，未开通权限时自动跳过
      timers.push(setInterval(wrap('sync_douyin_products', () => jobSyncDouyinProducts(ctx)), Math.max(60000, intervalMs * 720)));
      // 渠道变动巡检 / 风险修复：每分钟检查是否到达后台配置的巡检周期
      timers.push(setInterval(wrap('channel_watch', () => jobChannelWatch(ctx)), 60000));
      // 渠道优先级巡检（30 分钟一次）：直连优先 + 同层净佣金最高选源核对
      timers.push(setInterval(wrap('channel_priority_check', () => jobChannelPriorityCheck(ctx)), Math.max(60000, intervalMs * 30)));
      // 渠道池定时比较：每 10 分钟检查到期池（每个池按各自间隔自动到期比较，新接入渠道下一次到期自动纳入）
      timers.push(setInterval(wrap('channel_pool_compare', () => jobChannelPoolCompare(ctx)), Math.max(60000, intervalMs * 10)));
      // 活动与领券渠道维护：每 10 分钟下线过期活动、清理失效合成商品、抽样巡检活动链接，并补拉缺失核心活动
      timers.push(setInterval(wrap('maintain_activities', () => jobMaintainActivities(ctx)), Math.max(60000, intervalMs * 10)));
      // 商品一致性/最低价巡检：每 10 分钟抽查同渠道价格与状态、同款最低价标注、缺失品类补拉
      timers.push(setInterval(wrap('product_patrol', () => jobProductPatrol(ctx)), Math.max(60000, intervalMs * 10)));
      // 每日核对与刷新：每天凌晨 3 点后执行一次（活动全量核验 + 商品价格核对 + 本地城市目录刷新）
      timers.push(setInterval(wrap('daily_refresh', () => jobDailyRefresh(ctx)), Math.max(60000, intervalMs * 30)));
      // 上下级绑定过期检查：15 天内未使用小程序下单自动解绑为无归属账号
      timers.push(setInterval(wrap('expire_invite_relations', () => jobExpireInviteRelations(ctx)), Math.max(60000, intervalMs * 10)));
      // 区域代理/团长年度维护：到期释放城市、禁用伙伴账号、到期前 30 天提醒
      timers.push(setInterval(wrap('region_agent_maintenance', () => jobRegionAgentMaintenance(ctx)), Math.max(60000, intervalMs * 360)));
      // 管理端商品统计缓存：每 10 分钟后台刷新一次（全量 GROUP BY 较慢，接口只读缓存）
      // 商品全量统计（百万级分桶扫描，约 60 秒）：降低为每 30 分钟一次，避免频繁重扫描拖慢数据库
      timers.push(setInterval(wrap('refresh_product_stats', () => jobRefreshProductStats(ctx)), Math.max(60000, intervalMs * 30)));
      // 微信商家转账自动打款：每分钟检查一次（开关关闭/未配置时直接跳过）
      timers.push(setInterval(wrap('auto_payout_withdraws', () => jobAutoPayoutWithdraws(ctx)), Math.max(15000, intervalMs)));
      for (const t of timers) if (t.unref) t.unref();
      const trackTimeout = (fn, delayMs) => {
        const t = setTimeout(fn, delayMs);
        if (t.unref) t.unref();
        timers.push(t);
        return t;
      };
      // 启动后延迟执行一次补偿任务
      trackTimeout(() => { wrap('settle_due_orders_startup', () => jobSettleDueOrders(ctx))(); }, Math.min(5000, intervalMs));
      // 启动后延迟执行一次活动/链接维护，保证重启后尽快清理过期活动与失效商品
      trackTimeout(() => { wrap('maintain_activities_startup', () => jobMaintainActivities(ctx))(); }, Math.min(20000, intervalMs));
      // 启动后检查每日核对是否已执行（如当天凌晨 3 点后尚未执行则补跑）
      trackTimeout(() => { wrap('daily_refresh_startup', () => jobDailyRefresh(ctx))(); }, 8 * 60 * 1000);
      // 启动后尽快预热商品统计缓存，避免首个管理端请求触发全表扫描
      trackTimeout(() => { wrap('refresh_product_stats_startup', () => jobRefreshProductStats(ctx))(); }, 15000);
      // 商品同步补跑：服务重启会重置长周期定时器，启动后按上次执行时间补跑（错峰延迟、各自加锁，避免拖慢接口）
      const catchUp = (jobName, runType, everyMs, delayMs, fn) => {
        trackTimeout(async () => {
          try {
            const r = await ctx.store.query('job_runs', { where: { type: runType }, orderBy: 'createdAt', orderDir: 'desc', limit: 1 });
            const last = Number(((r && r.items && r.items[0]) || {}).createdAt) || 0;
            if (Date.now() - last < everyMs * 0.8) return;
            await wrap(jobName, fn)();
          } catch {}
        }, delayMs);
      };
      catchUp('sync_jd_products_startup', 'jd_product_sync', 6 * 3600 * 1000, 60000, () => jobSyncJdProducts(ctx));
      catchUp('sync_jutuike_jd_startup', 'jutuike_jd_sync', 24 * 3600 * 1000, 180000, () => jobSyncJutuikeJdProducts(ctx));
      catchUp('sync_jutuike_ecommerce_startup', 'ecommerce_sync', 4 * 3600 * 1000, 300000, () => jobSyncJutuikeEcommerce(ctx));
      catchUp('sync_douyin_products_startup', 'douyin_sync', 12 * 3600 * 1000, 360000, () => jobSyncDouyinProducts(ctx));
      catchUp('sync_jutuike_pdd_startup', 'pdd_sync', 6 * 3600 * 1000, 300000, () => jobSyncJutuikePddProducts(ctx));
      catchUp('sync_haojingke_startup', 'haojingke_sync', 6 * 3600 * 1000, 420000, () => jobSyncHaojingkeProducts(ctx));
      catchUp('product_patrol_startup', 'product_patrol', 10 * 60 * 1000, 120000, () => jobProductPatrol(ctx));
      catchUp('jutuike_delayed_orders_startup', 'jutuike_order_backfill', 3 * 3600 * 1000, 240000, () => jobJutuikeDelayedOrders(ctx));
      catchUp('jutuike_commission_refresh_startup', 'jutuike_commission_refresh', 6 * 3600 * 1000, 300000, () => jobJutuikeCommissionRefresh(ctx));
      catchUp('channel_priority_check_startup', 'channel_priority_check', 30 * 60 * 1000, 180000, () => jobChannelPriorityCheck(ctx));
      catchUp('hot_city_refresh_startup', 'hot_city_refresh', 45 * 60 * 1000, 420000, () => jobHotCityRefresh(ctx));
    },
    stop() {
      running = false;
      for (const t of timers) clearInterval(t);
      timers.length = 0;
    }
  };
}

module.exports = {
  acquireLock, withLock, jobSettleDueOrders, jobRetryDeadLetters, jobReplayPendingWebhooks, jobCleanupNonces,
  jobMonthlyLeaderReview, jobSyncJutuikeEcommerce, jobSyncJutuikeJdProducts, jobSyncJutuikePddProducts, jobSyncHaojingkeProducts, jobSyncJdProducts, jobSyncDouyinProducts, jobSyncChannels, jobJutuikeDelayedOrders, jobJutuikeCommissionRefresh, jobChannelPriorityCheck, jobChannelPoolCompare, jobChannelWatch,
  jobMaintainActivities, jobDailyRefresh, jobHotCityRefresh, jobExpireInviteRelations, jobRegionAgentMaintenance, jobRefreshProductStats, jobAutoPayoutWithdraws,
  jobProductPatrol, jobProductLibraryMaintenance, jobReportFailure, jobClearFailure, createScheduler
};
