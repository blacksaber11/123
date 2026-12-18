'use strict';

/**
 * 统一渠道订单同步引擎：
 * - 聚推客：复用 jutuikeSync（活动 + 订单）；
 * - 直连渠道：按 channelAdapters 适配器拉单 → 统一字段/状态 → 匹配 click_log 归因 →
 *   自动建本地订单 → 推进状态（核销 / 结算入账 / 退款冲正），无法归因进入 dead_letters。
 * - 所有真实上游调用均受 LIVE_CHANNEL_CALLS 开关约束（由管理端/定时任务判断）。
 */
const crypto = require('node:crypto');
const { decryptField } = require('../security/crypto');
const { getAdapter, resolveEndpoint, describeAdapter } = require('./channelAdapters');
const jutuikeSync = require('./jutuikeSync');

const SYSTEM_ACTOR = { type: 'system', id: 'channel_sync', name: '渠道订单同步', role: 'system' };

/** 解密渠道配置里的密文字段（密钥字段为 v1:iv:tag:data） */
function plainChannelConfig(ctx, channel) {
  const raw = (channel && channel.config) || {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string' && (v.startsWith('v1:') || v.startsWith('enc:'))) {
      try { out[k] = decryptField(v, ctx.config.fieldKey); } catch { out[k] = ''; }
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * 渠道同步能力描述（管理端列表 / 任务诊断用，不返回密钥明文）
 * @param {object} def 渠道定义
 * @param {object|null} doc 渠道配置文档
 * @param {object} cfg 服务端配置
 */
function describeChannel(def, doc, cfg) {
  const key = String((def && def.key) || (doc && doc.key) || '');
  const name = (def && def.name) || (doc && doc.name) || key;
  const rawCfg = (doc && doc.config) || {};
  const has = (f) => !!(rawCfg[f] || rawCfg[f] === 0);
  const liveEnabled = !!(cfg && cfg.liveChannelCalls);
  if (key === 'jutuike') {
    const requiredFields = ['apiKey', 'sid'];
    return {
      key, name, mode: 'pull', pull: true, kind: 'aggregator', includesActivities: true,
      requiredFields, missingFields: requiredFields.filter((f) => !has(f)),
      endpoint: 'https://api.jutuike.com', endpointEnv: '',
      note: '活动/商品同步 + 订单增量同步（含核销/结算/退款状态回传，sid 归因）',
      liveEnabled
    };
  }
  const adapter = getAdapter(key);
  if (adapter) {
    const requiredFields = adapter.requiredFields || [];
    const meta = describeAdapter(key);
    return {
      key, name, mode: 'pull', pull: true, kind: 'direct',
      requiredFields, missingFields: requiredFields.filter((f) => !has(f)),
      endpoint: resolveEndpoint(adapter, rawCfg),
      endpointEnv: adapter.endpointEnv,
      amountUnit: adapter.amountUnit,
      statusLabels: meta.statusLabels,
      linkCapability: meta.linkCapability,
      productSync: !!meta.productSync,
      note: adapter.note,
      liveEnabled
    };
  }
  return {
    key, name,
    mode: 'webhook', pull: false,
    kind: def && def.generic ? 'custom' : 'unknown',
    requiredFields: [], missingFields: [],
    endpoint: null, endpointEnv: '',
    note: '通过验签回调 /api/webhooks/channel/:channel 接收订单支付/收货/结算/退款事件，不主动拉单',
    liveEnabled
  };
}

async function findLocalOrder(ctx, key, orderSn) {
  const list = await ctx.store.findBy('orders', 'channelOrder', [key, orderSn]);
  return (list && list[0]) || null;
}

async function findClick(ctx, norm) {
  const tokenRaw = String(norm.clickToken || '').trim();
  const tokenCandidates = [];
  if (tokenRaw) {
    tokenCandidates.push(tokenRaw);
    try {
      const decoded = decodeURIComponent(tokenRaw);
      if (decoded && decoded !== tokenRaw) tokenCandidates.push(decoded);
    } catch {}
  }
  for (const token of tokenCandidates) {
    const c = await ctx.store.get('click_logs', token);
    if (c) return c;
  }
  if (tokenCandidates.length) {
    const byToken = await ctx.store.list('click_logs', (c) => tokenCandidates.includes(c.clickToken));
    if (byToken.length) return byToken.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0];
  }
  const sid = String(norm.sid || '').trim();
  if (sid) {
    const direct = await ctx.store.get('click_logs', sid);
    if (direct) return direct;
    const list = await ctx.store.list('click_logs', (c) => c.sid === sid || c.clickToken === sid);
    if (list.length) return list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0];
  }
  return null;
}

async function resolveProduct(ctx, key, click, norm) {
  if (click && click.productId) {
    const p = await ctx.store.get('products', click.productId);
    if (p) return p;
  }
  if (norm.productRef) {
    const list = await ctx.store.list('products', (p) => p.channelKey === key && (
      String(p.id) === String(norm.productRef) ||
      String(p.itemId || '') === String(norm.productRef) ||
      String(p.externalId || '') === String(norm.productRef) ||
      String(p.productId || '') === String(norm.productRef)
    ));
    if (list.length) return list[0];
  }
  return null;
}

async function recordDeadLetter(ctx, key, norm, error) {
  const dlId = 'dlq_ch_' + crypto.createHash('sha256').update(`${key}:${norm.orderSn}`).digest('hex').slice(0, 32);
  const now = Date.now();
  await ctx.store.transaction(async (tx) => {
    const existing = await tx.get('dead_letters', dlId);
    const doc = {
      queue: 'channel_order_sync',
      channelKey: key,
      refId: norm.orderSn,
      payload: { ...norm, channelKey: key, localMatched: false },
      error: String(error || 'LOCAL_ORDER_NOT_FOUND').slice(0, 300),
      updatedAt: now
    };
    if (existing) {
      await tx.update('dead_letters', dlId, { ...doc, status: existing.status === 'resolved' ? 'resolved' : 'pending' }, { expectedVersion: existing._v });
    } else {
      await tx.insert('dead_letters', dlId, { ...doc, retries: 0, status: 'pending', nextRetryAt: null, createdAt: now });
    }
  });
}

async function createOrderFromUpstream(ctx, key, channelName, norm, click, now) {
  const ordersSvc = require('../services/orders');
  const product = await resolveProduct(ctx, key, click, norm);
  if (!product) return { error: 'PRODUCT_NOT_FOUND' };
  if (click.productId && click.productId !== product.id) return { error: 'CLICK_PRODUCT_MISMATCH' };
  const buyer = await ctx.store.get('users', click.userId);
  if (!buyer) return { error: 'BUYER_NOT_FOUND' };
  const reqId = `${key.slice(0, 6)}_` + crypto.createHash('sha256').update(`${key}:${norm.orderSn}`).digest('hex').slice(0, 30);
  const res = await ordersSvc.placeOrder(ctx, buyer, {
    productId: product.id, clickToken: click.clickToken, requestId: reqId
  }, {}, { internal: true });
  const fresh = await ctx.store.get('orders', res.orderId);
  if (fresh) {
    const payCents = norm.payCents > 0 ? norm.payCents : (fresh.payAmountCents || 0);
    const commission = Math.max(0, Number(norm.commissionCents) || 0);
    await ctx.store.update('orders', fresh.id, {
      upstreamOrderId: norm.orderSn,
      upstreamStatus: norm.statusText || norm.status,
      upstreamSyncedAt: now,
      productTitle: String(norm.title || fresh.productTitle || product.title || '').slice(0, 160),
      platform: channelName || fresh.platform || '合作平台',
      payAmountCents: payCents,
      cGrossCents: commission,
      feeRateBps: 0,
      otherDeductCents: 0,
      netCCents: commission,
      savedCents: Math.max(0, (norm.orderCents || payCents) - payCents),
      timeline: [...(fresh.timeline || []), { status: 'paid', label: '上游订单已同步', at: now, note: `${channelName || key} 上游单号 ${norm.orderSn}` }],
      updatedAt: now
    }, { expectedVersion: fresh._v });
  }
  return { orderId: res.orderId };
}

async function progressOrder(ctx, orderId, norm, key, now) {
  const ordersSvc = require('../services/orders');
  let fresh = await ctx.store.get('orders', orderId);
  if (!fresh) return { action: 'missing' };
  if (norm.status === 'invalid') {
    if (!['refunded', 'reversed'].includes(fresh.status)) {
      await ordersSvc.refundOrder(ctx, {
        orderId: fresh.id, actor: SYSTEM_ACTOR, allowAny: true,
        reason: `上游订单失效${norm.invalidReason ? '：' + norm.invalidReason : ''}`.slice(0, 200)
      }, {});
      return { action: 'refunded' };
    }
    return { action: 'noop' };
  }
  if (norm.status === 'pending_settle' || norm.status === 'settled') {
    if (fresh.status === 'paid') {
      await ordersSvc.confirmReceipt(ctx, null, fresh.id, { verify: true, actor: SYSTEM_ACTOR }, {});
      fresh = await ctx.store.get('orders', fresh.id);
      if (norm.status === 'pending_settle') return { action: 'confirmed' };
    }
    if (norm.status === 'settled') {
      if (fresh && ['credited', 'completed', 'refunded', 'reversed'].includes(fresh.status)) return { action: 'noop' };
      if (fresh && fresh.status === 'pending_review') {
        // 上游已结算 = 平台已收到渠道推广费，方可发放金豆
        const sr = await ordersSvc.settleOrderInternal(ctx, fresh.id, {
          force: true, actor: SYSTEM_ACTOR, nowMs: now, channelReceived: true,
          channelReceivedCents: norm.commissionCents, channelSettleRef: `${key}:${norm.orderSn}`
        });
        if (sr && sr.ok) return { action: 'settled' };
        return { action: 'settle_failed', error: (sr && (sr.error || sr.reason)) || 'SETTLE_FAILED' };
      }
    }
  }
  return { action: 'updated' };
}

/**
 * 拉取并处理单个直连渠道的订单
 * @param {object} ctx 应用上下文
 * @param {object} channel 渠道文档（需含 key）
 * @param {object} opts { fetchImpl, nowMs, windowMinutes, maxWindows, pageSize, maxPages, endpoint, adapter }
 */
async function syncChannelOrders(ctx, channel, opts = {}) {
  const key = String((channel && channel.key) || '').trim();
  const adapter = opts.adapter || getAdapter(key);
  if (!adapter) throw new Error(`渠道 ${key} 未内置订单拉取适配器`);
  const config = { ...plainChannelConfig(ctx, channel), ...(opts.configOverride || {}) };
  const missing = (adapter.requiredFields || []).filter((f) => !(config[f] || config[f] === 0));
  if (missing.length) throw new Error(`渠道 ${key} 缺少必要配置：${missing.join('、')}`);
  const endpoint = opts.endpoint || resolveEndpoint(adapter, config);
  const channelName = opts.channelName || (channel && channel.name) || adapter.name;
  const now = opts.nowMs || Date.now();

  const windowMinutes = Math.max(5, Math.min(360, Number(opts.windowMinutes || (ctx.config && ctx.config.channelSyncWindowMinutes) || 60)));
  const windowMs = windowMinutes * 60000;
  const maxWindows = Math.max(1, Math.min(24, Number(opts.maxWindows || (ctx.config && ctx.config.channelSyncMaxWindows) || 4)));
  const pageSize = Math.max(1, Math.min(100, Number(opts.pageSize || (ctx.config && ctx.config.channelSyncPageSize) || 50)));
  const maxPages = Math.max(1, Math.min(10, Number(opts.maxPages) || 5));

  const storedChannel = channel && channel.key ? await ctx.store.get('channels', channel.key) : null;
  const cursorRaw = (channel && channel.lastOrderCursorMs) || (storedChannel && storedChannel.lastOrderCursorMs) || null;
  let cursor;
  if (cursorRaw && cursorRaw > now - 86400000) {
    cursor = cursorRaw - 60000;
  } else {
    cursor = now - windowMs;
  }
  cursor = Math.max(cursor, now - windowMs * maxWindows);
  cursor = Math.min(cursor, now - 1000);

  let windows = 0;
  let pagesFetched = 0;
  let fetched = 0;
  const rawOrders = [];
  while (cursor < now && windows < maxWindows) {
    const end = Math.min(cursor + windowMs, now);
    let page = 1;
    do {
      const res = await adapter.fetchOrders.call(adapter, {
        config, channel, startMs: cursor, endMs: end, page, pageSize, endpoint,
        fetchImpl: opts.fetchImpl, timeoutMs: opts.timeoutMs
      });
      pagesFetched += 1;
      const items = (res && Array.isArray(res.items)) ? res.items : [];
      fetched += items.length;
      for (const raw of items) rawOrders.push(raw);
      if (!res || !res.hasMore || items.length === 0) break;
      page += 1;
    } while (page <= maxPages);
    cursor = end;
    windows += 1;
  }

  let matched = 0;
  let unmatched = 0;
  let invalidSkipped = 0;
  let created = 0;
  let confirmed = 0;
  let settled = 0;
  let refunded = 0;
  const seen = new Set();

  for (const raw of rawOrders) {
    let norm = null;
    try { norm = adapter.normalizeOrder.call(adapter, raw); } catch { norm = null; }
    if (!norm || !norm.orderSn) { invalidSkipped += 1; continue; }
    if (seen.has(norm.orderSn)) continue;
    seen.add(norm.orderSn);

    let local = await findLocalOrder(ctx, key, norm.orderSn);
    if (!local) {
      if (!['paid', 'pending_settle', 'settled'].includes(norm.status)) {
        // 未支付 / 已失效且本地无订单：无需建单
        if (norm.status === 'invalid') invalidSkipped += 1;
        continue;
      }
      const click = await findClick(ctx, norm);
      let err = null;
      if (!click || !click.userId || click.shareOnly) {
        err = 'ATTRIBUTION_MISSING';
      } else {
        try {
          const res = await createOrderFromUpstream(ctx, key, channelName, norm, click, now);
          if (res.error) err = res.error;
          else { local = await ctx.store.get('orders', res.orderId); created += 1; }
        } catch (e) {
          err = e.message || 'ORDER_CREATE_FAILED';
        }
      }
      if (err) {
        unmatched += 1;
        await recordDeadLetter(ctx, key, norm, err);
        continue;
      }
      matched += 1;
    } else {
      matched += 1;
      try {
        const fresh = await ctx.store.get('orders', local.id);
        if (fresh) {
          await ctx.store.update('orders', local.id, {
            upstreamOrderId: norm.orderSn,
            upstreamStatus: norm.statusText || norm.status,
            upstreamSyncedAt: now,
            updatedAt: now
          }, { expectedVersion: fresh._v });
        }
      } catch (e) {
        await recordDeadLetter(ctx, key, norm, e.message || 'UPSTREAM_UPDATE_FAILED');
      }
    }
    if (!local) continue;
    try {
      const pr = await progressOrder(ctx, local.id, norm, key, now);
      if (pr.action === 'confirmed') confirmed += 1;
      else if (pr.action === 'settled') settled += 1;
      else if (pr.action === 'refunded') refunded += 1;
      else if (pr.action === 'settle_failed') await recordDeadLetter(ctx, key, norm, `SETTLE_FAILED:${pr.error || ''}`);
    } catch (e) {
      await recordDeadLetter(ctx, key, norm, e.message || 'ORDER_PROGRESS_FAILED');
    }
  }

  if (channel && channel.key) {
    await ctx.store.transaction(async (tx) => {
      const fresh = await tx.get('channels', channel.key);
      if (fresh) await tx.update('channels', channel.key, { lastOrderCursorMs: cursor, updatedAt: Date.now() }, { expectedVersion: fresh._v });
    });
  }

  return {
    channelKey: key, windows, pagesFetched, fetched, matched, unmatched, invalidSkipped,
    created, confirmed, settled, refunded, cursor
  };
}

/** 拉取并同步单个直连渠道的在售商品（直连优先、减少聚合抽佣补位类目） */
async function syncChannelProducts(ctx, channel, opts = {}) {
  const key = String((channel && channel.key) || '').trim();
  const adapter = opts.adapter || getAdapter(key);
  if (!adapter || typeof adapter.fetchProducts !== 'function' || typeof adapter.normalizeProduct !== 'function') {
    return { channelKey: key, skipped: true, reason: 'NO_PRODUCT_ADAPTER', pages: 0, fetched: 0, upserted: 0, skippedItems: 0 };
  }
  const config = { ...plainChannelConfig(ctx, channel), ...(opts.configOverride || {}) };
  const missing = (adapter.requiredFields || []).filter((f) => !(config[f] || config[f] === 0));
  if (missing.length) throw new Error(`渠道 ${key} 缺少必要配置：${missing.join('、')}`);
  const endpoint = opts.endpoint || resolveEndpoint(adapter, config);
  const pageSize = Math.max(1, Math.min(100, Number(opts.pageSize) || 20));
  const maxPages = Math.max(1, Math.min(10, Number(opts.maxPages) || 2));
  const now = opts.nowMs || Date.now();
  const platform = adapter.productPlatform || (channel && channel.shortName) || key;
  let pages = 0;
  let fetched = 0;
  let upserted = 0;
  let skippedItems = 0;
  let page = 1;
  const seen = new Set();
  while (page <= maxPages) {
    const res = await adapter.fetchProducts.call(adapter, {
      config, page, pageSize, endpoint, fetchImpl: opts.fetchImpl, timeoutMs: opts.timeoutMs
    });
    pages = page;
    const items = (res && Array.isArray(res.items)) ? res.items : [];
    fetched += items.length;
    for (const raw of items) {
      let norm = null;
      try { norm = adapter.normalizeProduct.call(adapter, raw); } catch { norm = null; }
      if (!norm || !norm.externalId || !norm.title) { skippedItems += 1; continue; }
      if (seen.has(norm.externalId)) continue;
      seen.add(norm.externalId);
      const id = `${key}_${norm.externalId}`.slice(0, 80);
      const existing = await ctx.store.get('products', id);
      const priceCents = Math.max(0, Number(norm.priceCents) || 0);
      const commissionCents = Math.max(0, Number(norm.commissionCents) || 0);
      const common = {
        scene: adapter.productScene || 'ec',
        platform, channelKey: key, channelType: (channel && channel.type) || 'direct',
        title: norm.title, spec: norm.spec || '直连同步 · 以原平台页面为准',
        priceCents,
        origPriceCents: Math.max(priceCents, Number(norm.origPriceCents) || 0),
        couponCents: Math.max(0, Number(norm.couponCents) || 0),
        cGrossCents: commissionCents, feeRateBps: 0, otherDeductCents: 0, netCCents: commissionCents,
        imageUrl: norm.imageUrl || '', category: norm.category || '', sold: norm.sold || '',
        platformItemId: String(norm.externalId), spuKey: `${key.toUpperCase()}-${norm.externalId}`,
        source: 'channel_sync', updatedAt: now
      };
      if (existing) {
        if (existing.status === 'deleted' || existing.manual) continue;
        await ctx.store.update('products', id, common, { expectedVersion: existing._v });
      } else {
        await ctx.store.insert('products', id, {
          id, ...common, emoji: '🛍️', tags: ['直连同步'], status: 'active', createdAt: now
        });
      }
      upserted += 1;
    }
    if (!res || !res.hasMore || items.length === 0) break;
    page += 1;
  }
  return { channelKey: key, pages, fetched, upserted, skippedItems };
}

/** 同步单个渠道（聚推客走活动+订单，直连渠道走订单适配器，可选同步商品） */
async function syncChannel(ctx, channel, opts = {}) {
  const key = String((channel && channel.key) || '').trim();
  if (key === 'jutuike') return jutuikeSync.syncAll(ctx, { ...channel, key }, opts);
  const orders = await syncChannelOrders(ctx, { ...channel, key }, opts);
  if (opts.includeProducts) {
    const adapter = getAdapter(key);
    if (adapter && typeof adapter.fetchProducts === 'function') {
      try {
        return { ...orders, products: await syncChannelProducts(ctx, { ...channel, key }, opts) };
      } catch (e) {
        return { ...orders, products: { channelKey: key, error: e.message || String(e) } };
      }
    }
  }
  return orders;
}

/** 遍历所有已接入（status=connected）渠道执行同步，单个渠道失败不影响其他渠道 */
async function syncAllChannels(ctx, opts = {}) {
  const channels = await ctx.store.list('channels');
  const connected = channels.filter((c) => c.status === 'connected');
  const results = {};
  for (const ch of connected) {
    const key = ch.key;
    try {
      if (key === 'jutuike') {
        const res = await jutuikeSync.syncAll(ctx, { ...ch, key }, opts);
        results[key] = { ok: !!res.ok, kind: 'jutuike', activities: res.activities || null, orders: res.orders || null, errors: res.errors || [] };
      } else if (getAdapter(key)) {
        const res = await syncChannelOrders(ctx, { ...ch, key }, opts);
        results[key] = { ok: true, kind: 'pull', orders: res };
      } else {
        results[key] = { ok: false, skipped: true, reason: 'NO_PULL_ADAPTER' };
      }
    } catch (e) {
      results[key] = { ok: false, error: e.message || String(e) };
    }
  }
  return { syncedAt: Date.now(), results };
}

module.exports = {
  describeChannel,
  syncChannelOrders,
  syncChannelProducts,
  syncChannel,
  syncAllChannels,
  plainChannelConfig,
  findClick,
  getAdapter
};
