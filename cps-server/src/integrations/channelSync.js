'use strict';

/**
 * 统一渠道订单同步引擎：
 * - 聚推客：复用 jutuikeSync（活动 + 订单）；
 * - 直连渠道：按 channelAdapters 适配器拉单 → 统一字段/状态 → 匹配 click_log 归因 →
 *   自动建本地订单 → 推进状态（核销 / 结算入账 / 退款冲正），无法归因进入 dead_letters。
 * - 所有真实上游调用均受 LIVE_CHANNEL_CALLS 开关约束（由管理端/定时任务判断）。
 */
const crypto = require('node:crypto');
const { decryptField, encryptField } = require('../security/crypto');
const { getAdapter, resolveEndpoint, describeAdapter } = require('./channelAdapters');
const jutuikeSync = require('./jutuikeSync');
const { productSortWeight } = require('../util');

const SYSTEM_ACTOR = { type: 'system', id: 'channel_sync', name: '渠道订单同步', role: 'system' };

function clip(v, max = 160) { return String(v === undefined || v === null ? '' : v).trim().slice(0, max); }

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

/** 点击日志是否属于指定渠道（渠道隔离：严禁跨渠道复用点击记录做归因） */
function isClickInChannel(click, key) {
  return !!(click && key && String(click.channelKey || '') === String(key));
}

async function findClick(ctx, key, norm) {
  if (!key) return null;
  const pickLatest = (list) => {
    const hit = (list || []).filter((c) => isClickInChannel(c, key));
    if (!hit.length) return null;
    return hit.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0];
  };
  // 上游可能回传单个 sid、逗号分隔多个 sid 或 sidList 数组，逐个拆分尝试匹配
  const tokenCandidates = [];
  const sidCandidates = [];
  const addCandidate = (arr, raw) => {
    const s = String(raw || '').trim();
    if (!s) return;
    if (!arr.includes(s)) arr.push(s);
    try {
      const decoded = decodeURIComponent(s);
      if (decoded && decoded !== s && !arr.includes(decoded)) arr.push(decoded);
    } catch {}
  };
  for (const raw of [norm.clickToken, norm.sid]) {
    for (const piece of String(raw || '').split(/[\s,;|]+/)) {
      addCandidate(tokenCandidates, piece);
      addCandidate(sidCandidates, piece);
    }
  }
  for (const token of tokenCandidates) {
    const c = await ctx.store.get('click_logs', token);
    if (isClickInChannel(c, key)) return c;
  }
  if (tokenCandidates.length) {
    const byToken = await ctx.store.list('click_logs', (c) =>
      isClickInChannel(c, key) && (
        tokenCandidates.includes(c.clickToken) ||
        tokenCandidates.includes(String(c.exclusiveCode || '')) ||
        tokenCandidates.includes(String(c.copyCode || '')) ||
        tokenCandidates.includes(String(c.tpwd || ''))
      )
    );
    if (byToken.length) return pickLatest(byToken);
  }
  for (const sid of sidCandidates) {
    const direct = await ctx.store.get('click_logs', sid);
    if (isClickInChannel(direct, key)) return direct;
    const list = await ctx.store.list('click_logs', (c) => isClickInChannel(c, key) && (c.sid === sid || c.clickToken === sid));
    if (list.length) return pickLatest(list);
    if (/^[a-zA-Z0-9]{12,}$/.test(sid)) {
      const fuzzy = await ctx.store.list('click_logs', (c) =>
        isClickInChannel(c, key) && (
          (c.sid && String(c.sid).startsWith(sid)) || (c.clickToken && String(c.clickToken).startsWith(sid))
        )
      );
      if (fuzzy.length) return pickLatest(fuzzy);
    }
  }
  // 专属码 / 口令 / 自定义带参码归因：平台回传或用户订单携带 code 时按码回溯点击日志
  const codes = [];
  for (const raw of [norm.exclusiveCode, norm.copyCode, norm.code, norm.tpwd, norm.token]) {
    const s = String(raw || '').trim();
    if (!s) continue;
    codes.push(s);
    try {
      const decoded = decodeURIComponent(s);
      if (decoded && decoded !== s) codes.push(decoded);
    } catch {}
  }
  if (codes.length) {
    const directHit = [];
    for (const code of codes) {
      const c = await ctx.store.get('click_logs', code);
      if (isClickInChannel(c, key)) directHit.push(c);
    }
    if (directHit.length) return pickLatest(directHit);
    const list = await ctx.store.list('click_logs', (c) =>
      isClickInChannel(c, key) && (
        codes.includes(String(c.exclusiveCode || '')) ||
        codes.includes(String(c.copyCode || '')) ||
        codes.includes(String(c.tpwd || '')) ||
        (c.sid && codes.includes(String(c.sid))) ||
        (c.clickToken && codes.includes(String(c.clickToken)))
      )
    );
    if (list.length) return pickLatest(list);
  }
  return null;
}

/**
 * 兜底自动归因：上游订单未回传 sid/clickToken（或回传值无法匹配）时，
 * 按「订单支付/创建时间前 24 小时内」该渠道的最近有效点击匹配，优先平台特征匹配，避免订单被丢弃。
 */
async function findFallbackClick(ctx, key, norm) {
  let ts = Date.parse(norm && (norm.payTime || norm.createTime || '')) || Date.now();
  if (!Number.isFinite(ts)) ts = Date.now();
  const minTs = ts - 24 * 3600000;
  const maxTs = ts + 5 * 60000;
  const clicks = await ctx.store.list('click_logs', (c) => c
    && c.channelKey === key && c.userId && !c.shareOnly
    && Number(c.createdAt) >= minTs && Number(c.createdAt) <= maxTs);
  if (!clicks.length) return null;
  // 仅当候选点击全部指向同一用户时才允许自动兜底；出现多个候选用户说明归属不明确，
  // 宁可进入待归因队列人工核实，也不把订单错误归属给某个无关用户。
  const pickUnique = (list) => {
    const ordered = list.slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    if (!ordered.length) return null;
    const before = ordered.filter((c) => Number(c.createdAt) <= ts + 60000);
    const pool = before.length ? before : ordered;
    const userIds = new Set(pool.map((c) => c.userId));
    if (userIds.size !== 1) return null;
    return pool[0];
  };
  const text = `${(norm && norm.title) || ''} ${(norm && norm.productRef) || ''}`;
  const hints = ['美团', '京东', '淘宝', '拼多多', '抖音', '饿了么', '唯品会'];
  const hint = hints.find((p) => text.includes(p));
  if (hint) {
    const byPlatform = pickUnique(clicks.filter((c) => String(c.platform || '').includes(hint)));
    if (byPlatform) return byPlatform;
  }
  return pickUnique(clicks);
}

async function resolveDeadLetters(ctx, key, orderSn, orderId) {
  try {
    const dlId = 'dlq_ch_' + crypto.createHash('sha256').update(`${key}:${orderSn}`).digest('hex').slice(0, 32);
    const dl = await ctx.store.get('dead_letters', dlId);
    if (dl && dl.status !== 'resolved') {
      const ts = Date.now();
      await ctx.store.update('dead_letters', dlId, {
        status: 'resolved', resolvedAt: ts, resolvedOrderId: orderId || null,
        resolution: 'channel_order_synced', updatedAt: ts
      }, { expectedVersion: dl._v });
    }
  } catch { /* 死信状态回写失败不影响订单同步 */ }
}

async function resolveProduct(ctx, key, click, norm) {
  if (click && click.productId) {
    const p = await ctx.store.get('products', click.productId);
    // 渠道隔离：点击关联的商品必须属于当前渠道（仅兼容历史无 channelKey 的商品，建单后会回写渠道）
    if (p && (!p.channelKey || String(p.channelKey) === String(key))) return p;
  }
  if (norm.productRef) {
    const ref = String(norm.productRef);
    // 精确点查 + 平台商品 ID 生成列索引查询，避免为匹配单个订单商品整表加载全部商品
    const directIds = [ref, `${key}_${ref}`];
    for (const id of directIds) {
      try {
        const p = await ctx.store.get('products', id);
        if (p && p.channelKey === key) return p;
      } catch (e) { /* 忽略单条点查异常 */ }
    }
    for (const field of ['platformItemId', 'itemId', 'skuId']) {
      try {
        const r = await ctx.store.query('products', {
          where: { channelKey: key, [field]: ref, status: 'active' }, limit: 1, offset: 0, skipCount: true
        });
        const hit = (r && r.items && r.items[0]) || null;
        if (hit) return hit;
      } catch (e) { /* 字段不存在时忽略，继续尝试其他字段 */ }
    }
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
  if (/ATTRIBUTION/i.test(String(error || ''))) {
    try {
      const ordersSvc = require('../services/orders');
      const open = await ctx.store.list('alerts', (a) => a.refId === norm.orderSn && a.status === 'open');
      if (!open.length) {
        await ordersSvc.createAlert(ctx.store, {
          level: 'error',
          title: '订单归因失败：未匹配到点击记录',
          detail: `${key} 渠道订单 ${norm.orderSn} 无法匹配用户点击（sid=${norm.sid || '空'}），已进入待归因队列，请到管理端处理`,
          refId: norm.orderSn
        });
      }
    } catch (e) { /* 告警写入失败不影响死信记录 */ }
  }
}

/**
 * 本地生活/团购订单页面价可能与平台实付不同：佣金未回传时按实付金额等比例估算净佣金，
 * 确保预估金豆基于实际付款金额；后续渠道回传真实佣金时仍以真实佣金覆盖。
 */
function estimateNetCommissionByPaid(order, product, targetPayCents) {
  const targetPay = Number(targetPayCents) || 0;
  if (!(targetPay > 0)) return 0;
  const baseNet = Number(order && order.netCCents) || 0;
  const basePay = Number(order && order.payAmountCents) || Number(product && product.priceCents) || 0;
  if (baseNet > 0 && basePay > 0) return Math.max(0, Math.round(baseNet * targetPay / basePay));
  const rate = Number(product && product.commissionRate) || 0;
  if (rate > 0) return Math.max(0, Math.round(targetPay * rate / 100));
  return Math.max(0, baseNet);
}

async function createOrderFromUpstream(ctx, key, channelName, norm, click, now) {
  const ordersSvc = require('../services/orders');
  if (click && click.channelKey && String(click.channelKey) !== String(key)) return { error: 'CLICK_CHANNEL_MISMATCH' };
  const product = await resolveProduct(ctx, key, click, norm);
  if (!product) return { error: 'PRODUCT_NOT_FOUND' };
  if (product.channelKey && String(product.channelKey) !== String(key)) return { error: 'PRODUCT_CHANNEL_MISMATCH' };
  if (click.productId && click.productId !== product.id) return { error: 'CLICK_PRODUCT_MISMATCH' };
  const buyer = await ctx.store.get('users', click.userId);
  if (!buyer) return { error: 'BUYER_NOT_FOUND' };
  const reqId = `${key.slice(0, 6)}_` + crypto.createHash('sha256').update(`${key}:${norm.orderSn}`).digest('hex').slice(0, 30);
  const res = await ordersSvc.placeOrder(ctx, buyer, {
    productId: product.id, clickToken: click.clickToken || click.sid || click.id, requestId: reqId
  }, {}, { internal: true, allowInactiveProduct: !!(click.productId && click.productId === product.id) });
  const fresh = await ctx.store.get('orders', res.orderId);
  if (fresh) {
    const payCents = norm.payCents > 0 ? norm.payCents : (fresh.payAmountCents || 0);
    const commission = Math.max(0, Number(norm.commissionCents) || 0);
    // 上游刚同步时佣金可能尚未结算（返回 0）：按实付金额估算净佣金，待 pending_settle/settled 再以真实佣金覆盖
    let commissionPatch = {};
    let payEstimateNote = '';
    if (commission > 0) {
      commissionPatch = { cGrossCents: commission, feeRateBps: 0, otherDeductCents: 0, netCCents: commission, commissionSource: 'actual' };
    } else {
      const estNet = estimateNetCommissionByPaid(fresh, product, payCents);
      if (estNet > 0 && estNet !== fresh.netCCents) {
        commissionPatch = { cGrossCents: estNet, feeRateBps: 0, otherDeductCents: 0, netCCents: estNet, commissionSource: 'estimated' };
        payEstimateNote = `；按实付 ¥${(payCents / 100).toFixed(2)} 估算佣金（待渠道真实佣金同步）`;
      }
    }
    await ctx.store.update('orders', fresh.id, {
      // 渠道隔离：直连渠道订单固定归属当前渠道，避免历史商品 channelKey 缺失时串到聚推客
      channelKey: key,
      channelType: 'direct',
      upstreamOrderId: norm.orderSn,
      upstreamStatus: norm.statusText || norm.status,
      upstreamSyncedAt: now,
      productTitle: String(norm.title || fresh.productTitle || product.title || '').slice(0, 160),
      platform: (fresh.platform && fresh.platform !== '合作平台' ? fresh.platform : null) || product.platform || channelName || '合作平台',
      payAmountCents: payCents,
      ...commissionPatch,
      savedCents: Math.max(0, (norm.orderCents || payCents) - payCents),
      timeline: [...(fresh.timeline || []), { status: 'paid', label: '上游订单已同步', at: now, note: `${channelName || key} 上游单号 ${norm.orderSn}${payEstimateNote}` }],
      updatedAt: now
    }, { expectedVersion: fresh._v });
  }
  return { orderId: res.orderId };
}

async function progressOrder(ctx, orderId, norm, key, now) {
  const ordersSvc = require('../services/orders');
  let fresh = await ctx.store.get('orders', orderId);
  if (!fresh) return { action: 'missing' };
  // 平台实付金额可能随订单同步更新（团购/外卖实付与页面参考价不同）：先同步实付金额，再按实付重算佣金与金豆
  const prevPay = Number(fresh.payAmountCents) || 0;
  const nextPay = Number(norm.payCents) > 0 ? Number(norm.payCents) : prevPay;
  const payChanged = nextPay > 0 && nextPay !== prevPay;
  if (payChanged) {
    await ctx.store.update('orders', fresh.id, {
      payAmountCents: nextPay,
      savedCents: Math.max(0, (Number(norm.orderCents) || nextPay) - nextPay),
      timeline: [...(fresh.timeline || []), {
        status: fresh.status, label: '上游实付金额已更新', at: now,
        note: `实付 ¥${(nextPay / 100).toFixed(2)}${Number(norm.orderCents) > 0 ? ' · 订单金额 ¥' + (Number(norm.orderCents) / 100).toFixed(2) : ''}`
      }],
      updatedAt: now
    }, { expectedVersion: fresh._v });
    fresh = await ctx.store.get('orders', fresh.id);
  }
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
    // 以渠道订单同步返回的实际佣金作为分润基数回写订单；
    // 实际佣金缺失时保留预估逻辑；已回写 actual 的订单若上游修正为 0 佣金，必须按 0 覆盖避免错佣结算
    const hasCommissionValue = norm.commissionCents !== undefined && norm.commissionCents !== null && norm.commissionCents !== '';
    const actualCommission = Number(norm.commissionCents);
    const hasActualCommission = hasCommissionValue && Number.isFinite(actualCommission) && actualCommission > 0;
    const zeroActualCorrection = hasCommissionValue && Number.isFinite(actualCommission) && actualCommission === 0
      && fresh.commissionSource === 'actual' && Number(fresh.netCCents) > 0;
    if (hasActualCommission || zeroActualCorrection) {
      // 渠道真实佣金回写（入账唯一依据）
      await ordersSvc.applyActualCommission(ctx, fresh.id, {
        cGrossCents: actualCommission, feeRateBps: 0, otherDeductCents: 0, netCCents: actualCommission
      }, { source: `channel_sync:${key}`, ref: norm.orderSn, nowMs: now });
      fresh = await ctx.store.get('orders', fresh.id);
    } else if (payChanged && prevPay > 0) {
      // 渠道佣金暂未回传时，仅按最新实付重算“预估”佣金用于待结算展示，标记 estimated，不用于最终入账
      const oldNet = Number(fresh.netCCents) || 0;
      const estNet = oldNet > 0 ? Math.max(1, Math.round(oldNet * nextPay / prevPay)) : 0;
      if (estNet > 0) {
        await ordersSvc.applyActualCommission(ctx, fresh.id, {
          cGrossCents: estNet, feeRateBps: 0, otherDeductCents: 0, netCCents: estNet
        }, { source: `channel_sync:${key}:pay_estimate`, ref: norm.orderSn, nowMs: now, estimated: true });
        fresh = await ctx.store.get('orders', fresh.id);
      }
    }
    if (fresh.status === 'paid') {
      await ordersSvc.confirmReceipt(ctx, null, fresh.id, { verify: true, actor: SYSTEM_ACTOR }, {});
      fresh = await ctx.store.get('orders', fresh.id);
      if (norm.status === 'pending_settle') return { action: 'confirmed' };
    }
    if (norm.status === 'settled') {
      if (fresh && ['credited', 'completed', 'refunded', 'reversed'].includes(fresh.status)) return { action: 'noop' };
      // 上游已结算但真实佣金未回传：不得按预估佣金发金豆，挂起待下次同步带回真实佣金后再入账
      if (!fresh || fresh.commissionSource !== 'actual' || !(Number(fresh.netCCents) > 0)) {
        return { action: 'settle_deferred', reason: 'ACTUAL_COMMISSION_MISSING' };
      }
      if (fresh && fresh.status === 'pending_review') {
        // 上游已结算 = 平台已收到渠道推广费，方可发放金豆（且必须基于渠道真实佣金）
        const sr = await ordersSvc.settleOrderInternal(ctx, fresh.id, {
          force: true, actor: SYSTEM_ACTOR, nowMs: now, channelReceived: true, requireActualCommission: true,
          channelReceivedCents: fresh.netCCents != null ? fresh.netCCents : norm.commissionCents, channelSettleRef: `${key}:${norm.orderSn}`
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
  const isTaobao = key === 'taobao';
  // 淘宝推广者授权自动续期：无 session 或临近过期（24 小时有效期）时先刷新并回写加密配置
  if (isTaobao && config.refreshToken && (
    !config.sessionKey ||
    (Number(config.sessionExpiresAt) > 0 && Date.now() >= Number(config.sessionExpiresAt) - TAOBAO_SESSION_REFRESH_MARGIN_MS)
  )) {
    await refreshTaobaoSession(ctx, channel, config, opts);
  }
  let taobaoSessionRefreshed = false;

  const windowMinutes = Math.max(5, Math.min(360, Number(opts.windowMinutes || (ctx.config && ctx.config.channelSyncWindowMinutes) || 60)));
  const maxWindowMs = Number(adapter.maxWindowMs) > 0 ? Number(adapter.maxWindowMs) : windowMinutes * 60000;
  const windowMs = Math.min(windowMinutes * 60000, maxWindowMs);
  const manualStart = Number(opts.rangeStartMs) > 0 ? Number(opts.rangeStartMs) : 0;
  const manualEnd = Number(opts.rangeEndMs) > 0 ? Math.min(Number(opts.rangeEndMs), now) : 0;
  const manual = !!(manualStart && manualEnd && manualEnd > manualStart);
  const maxWindows = Math.max(1, Math.min(manual ? 48 : 24, Number(opts.maxWindows || (ctx.config && ctx.config.channelSyncMaxWindows) || 12)));
  const pageSize = Math.max(1, Math.min(100, Number(opts.pageSize || (ctx.config && ctx.config.channelSyncPageSize) || 50)));
  const maxPages = Math.max(1, Math.min(10, Number(opts.maxPages) || 5));

  const storedChannel = channel && channel.key ? await ctx.store.get('channels', channel.key) : null;
  const cursorRaw = (channel && channel.lastOrderCursorMs) || (storedChannel && storedChannel.lastOrderCursorMs) || null;
  let cursor;
  if (manual) {
    cursor = manualStart;
  } else if (cursorRaw && cursorRaw > now - 86400000) {
    cursor = cursorRaw - 60000;
  } else {
    // 游标缺失或过旧：回补 maxWindows 个窗口，避免中间时段订单被永久跳过
    cursor = now - windowMs * maxWindows;
  }
  if (!manual) {
    cursor = Math.max(cursor, now - windowMs * maxWindows);
    cursor = Math.min(cursor, now - 1000);
  }
  const endLimit = manual ? manualEnd : now;

  let windows = 0;
  let pagesFetched = 0;
  let fetched = 0;
  const rawOrders = [];
  while (cursor < endLimit && windows < maxWindows) {
    const end = Math.min(cursor + windowMs, endLimit);
    let page = 1;
    do {
      const fetchPage = () => adapter.fetchOrders.call(adapter, {
        config, channel, startMs: cursor, endMs: end, page, pageSize, endpoint,
        fetchImpl: opts.fetchImpl, timeoutMs: opts.timeoutMs
      });
      let res = null;
      try {
        res = await fetchPage();
      } catch (e) {
        const msg = String((e && e.message) || e || '');
        const invalidSession = !!(e && (e.code === 'INVALID_SESSION' || /invalid[\s-]?session|sessionkey.*(过期|非法)/i.test(msg)));
        // 授权过期（Invalid session）：用 refreshToken 自动刷新一次并重试，避免订单同步中断
        if (isTaobao && invalidSession && config.refreshToken && !taobaoSessionRefreshed) {
          taobaoSessionRefreshed = true;
          await refreshTaobaoSession(ctx, channel, config, opts);
          res = await fetchPage();
        } else {
          throw e;
        }
      }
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
  let autoAttributed = 0;
  const seen = new Set();

  for (const raw of rawOrders) {
    let norm = null;
    try { norm = adapter.normalizeOrder.call(adapter, raw); } catch { norm = null; }
    if (!norm || !norm.orderSn) { invalidSkipped += 1; continue; }
    if (seen.has(norm.orderSn)) continue;
    seen.add(norm.orderSn);

    let local = await findLocalOrder(ctx, key, norm.orderSn);
    if (!local) {
      // 跨渠道查重：同一上游单已在其它渠道建单时复用，避免重复建单与重复计佣
      local = await require('../services/orders').findOrderAcrossChannels(ctx, key, norm.orderSn);
    }
    if (!local) {
      if (!['paid', 'pending_settle', 'settled'].includes(norm.status)) {
        // 未支付 / 已失效且本地无订单：无需建单
        if (norm.status === 'invalid') invalidSkipped += 1;
        continue;
      }
      let click = await findClick(ctx, key, norm);
      let usedFallback = false;
      if (!click || !click.userId || click.shareOnly) {
        const fb = await findFallbackClick(ctx, key, norm);
        if (fb && fb.userId && !fb.shareOnly) { click = fb; usedFallback = true; }
      }
      let err = null;
      if (!click || !click.userId || click.shareOnly) {
        err = 'ATTRIBUTION_MISSING';
      } else {
        try {
          const res = await createOrderFromUpstream(ctx, key, channelName, norm, click, now);
          if (res.error) err = res.error;
          else {
            local = await ctx.store.get('orders', res.orderId);
            created += 1;
            if (usedFallback) autoAttributed += 1;
            await resolveDeadLetters(ctx, key, norm.orderSn, res.orderId);
          }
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
      await resolveDeadLetters(ctx, key, norm.orderSn, local.id);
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

  if (channel && channel.key && !opts.skipCursorUpdate) {
    await ctx.store.transaction(async (tx) => {
      const fresh = await tx.get('channels', channel.key);
      if (fresh) await tx.update('channels', channel.key, { lastOrderCursorMs: cursor, updatedAt: Date.now() }, { expectedVersion: fresh._v });
    });
  }

  return {
    channelKey: key, windows, pagesFetched, fetched, matched, unmatched, invalidSkipped,
    created, confirmed, settled, refunded, autoAttributed, cursor
  };
}

const TAOBAO_OAUTH_TOKEN_URL = 'https://oauth.taobao.com/token';
const TAOBAO_SESSION_REFRESH_MARGIN_MS = 5 * 60 * 1000;

/**
 * 淘宝联盟 OAuth 推广者授权续期：用 refreshToken 换新 access_token / refresh_token，
 * 加密回写渠道配置（sessionKey / refreshToken / 过期时间），返回更新后的明文 token 供本次调用重试。
 * 仅刷新淘宝授权，不改变任何订单/归因数据；刷新失败时抛错由调用方明确提示。
 */
async function refreshTaobaoSession(ctx, channel, config, opts = {}) {
  if (!config) throw new Error('淘宝联盟渠道配置为空，无法刷新授权');
  if (!config.refreshToken) throw new Error('淘宝联盟未配置 refreshToken，无法刷新推广者授权');
  if (!config.appKey || !config.appSecret) throw new Error('淘宝联盟缺少 appKey / appSecret，无法刷新授权');
  const fetchImpl = opts.fetchImpl || ctx.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('当前运行环境不支持 fetch，无法刷新淘宝授权');
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: config.appKey,
    client_secret: config.appSecret,
    refresh_token: config.refreshToken,
    view: 'json'
  });
  let json = null;
  try {
    const res = await fetchImpl(TAOBAO_OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString()
    });
    const txt = res && typeof res.text === 'function' ? await res.text() : '';
    try { json = txt ? JSON.parse(txt) : null; } catch { json = null; }
    if (!res || res.ok === false || !json || !json.access_token) {
      const reason = (json && (json.error_description || json.error || json.msg)) || `HTTP ${res && res.status}`;
      throw new Error(`淘宝授权刷新失败：${reason}`);
    }
  } catch (e) {
    if (e && /^淘宝授权刷新失败/.test(e.message || '')) throw e;
    if (e && e.name === 'AbortError') throw new Error('淘宝授权刷新失败：请求超时');
    throw new Error(`淘宝授权刷新失败：${(e && e.message) || e}`);
  }
  const now = Date.now();
  const sessionKey = String(json.access_token);
  const refreshToken = String(json.refresh_token || config.refreshToken);
  const expiresIn = Number(json.expires_in) > 0 ? Number(json.expires_in) : 86400;
  const reExpiresIn = Number(json.re_expires_in) > 0 ? Number(json.re_expires_in) : 0;
  config.sessionKey = sessionKey;
  config.refreshToken = refreshToken;
  config.sessionUpdatedAt = now;
  config.sessionExpiresAt = now + expiresIn * 1000;
  if (reExpiresIn) config.refreshTokenExpiresAt = now + reExpiresIn * 1000;
  if (channel && channel.key && ctx.store) {
    const fieldKey = ctx.config && ctx.config.fieldKey;
    await ctx.store.transaction(async (tx) => {
      const fresh = await tx.get('channels', channel.key);
      if (!fresh) return;
      const rawCfg = (fresh.config && typeof fresh.config === 'object') ? fresh.config : {};
      const nextCfg = {
        ...rawCfg,
        sessionKey: fieldKey ? encryptField(sessionKey, fieldKey) : sessionKey,
        refreshToken: fieldKey ? encryptField(refreshToken, fieldKey) : refreshToken,
        sessionUpdatedAt: now,
        sessionExpiresAt: config.sessionExpiresAt,
        refreshTokenExpiresAt: config.refreshTokenExpiresAt || 0,
        lastSessionRefreshAt: now
      };
      await tx.update('channels', channel.key, { config: nextCfg, lastAuthRefreshAt: now, updatedAt: now }, { expectedVersion: fresh._v });
    });
  }
  return {
    refreshed: true,
    sessionKey,
    refreshToken,
    sessionUpdatedAt: config.sessionUpdatedAt,
    sessionExpiresAt: config.sessionExpiresAt,
    refreshTokenExpiresAt: config.refreshTokenExpiresAt || 0
  };
}

// 实测当前生效的京粉精选资源位（eliteId 101-426 为全量探测新增），合并去重扩大京东直连商品覆盖
const DEFAULT_JD_ELITE_IDS = [1, 2, 3, 4, 8, 9, 10, 15, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 40, 41, 101, 108, 109, 110, 129, 153, 210, 213, 238, 341, 343, 406, 407, 426];

function parseEliteIds(raw) {
  if (Array.isArray(raw)) return raw.map(Number).filter(n => Number.isInteger(n) && n > 0);
  return String(raw || '').split(/[,\s]+/).map(Number).filter(n => Number.isInteger(n) && n > 0);
}

/**
 * 全量检索后的失效商品对账下架：仅处理指定渠道在架且非人工商品，
 * 未出现在本轮上游完整返回集合中的商品置为 offline（reason=upstream_removed）。
 * 防护：上游返回条数过少（低于当前在架的一定比例）时跳过，避免上游偶发不全导致误下架。
 */
async function offlineStaleChannelProducts(ctx, channelKey, writes, opts = {}) {
  const now = opts.nowMs || Date.now();
  const seen = new Set((writes || []).map(w => w && w.id).filter(Boolean));
  if (!seen.size) return { skipped: true, reason: 'no_seen', seen: 0, active: 0, offline: 0 };
  const fields = ['id', 'manual', 'title', 'platformItemId'];
  const active = [];
  const pageSize = 2000;
  for (let offset = 0; offset < 60000; offset += pageSize) {
    const res = await ctx.store.query('products', {
      where: { status: 'active', channelKey },
      fields, orderBy: 'sortWeight', orderDir: 'desc',
      limit: pageSize, offset, skipCount: true,
      forceIndex: 'idx_products_status_channel_sort', maxExecutionMs: 5000
    });
    const items = (res && res.items) || [];
    active.push(...items);
    if (items.length < pageSize) break;
  }
  const rawRatio = Number(opts.minSeenRatio);
  const minRatio = Number.isFinite(rawRatio) && rawRatio > 0 ? Math.min(1, rawRatio) : 0.6;
  if (active.length && seen.size < active.length * minRatio) {
    return { skipped: true, reason: 'seen_too_few', seen: seen.size, active: active.length, offline: 0 };
  }
  const stale = active.filter(p => p && !p.manual && !seen.has(p.id));
  let offline = 0;
  const batchSize = 200;
  const patch = { status: 'offline', offlineReason: 'upstream_removed', offlineAt: now, updatedAt: now };
  for (let i = 0; i < stale.length; i += batchSize) {
    const batch = stale.slice(i, i + batchSize);
    let applied = 0;
    try {
      await ctx.store.transaction(async (tx) => {
        for (const old of batch) {
          const cur = await tx.get('products', old.id);
          if (cur && cur.status === 'active' && !cur.manual) {
            await tx.update('products', cur.id, patch, { expectedVersion: cur._v });
            applied += 1;
          }
        }
      });
      offline += applied;
    } catch (e) {
      // 整批回滚（通常是巡检等任务并发更新导致个别商品版本冲突）：降级为逐条下架，单条冲突重试一次
      for (const old of batch) {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            const cur = await ctx.store.get('products', old.id);
            if (!cur || cur.status !== 'active' || cur.manual) break;
            await ctx.store.update('products', old.id, patch, { expectedVersion: cur._v });
            offline += 1;
            break;
          } catch (err) { /* 单条冲突忽略，下一轮巡检/同步再处理 */ }
        }
      }
    }
  }
  return { seen: seen.size, active: active.length, stale: stale.length, offline };
}

/** 拉取并同步单个直连渠道的在售商品（直连优先、减少聚合抽佣补位类目） */
async function syncChannelProducts(ctx, channel, opts = {}) {
  const key = String((channel && channel.key) || '').trim();
  const adapter = opts.adapter || getAdapter(key);
  if (!adapter || typeof adapter.fetchProducts !== 'function' || typeof adapter.normalizeProduct !== 'function') {
    return { channelKey: key, skipped: true, reason: 'NO_PRODUCT_ADAPTER', pages: 0, fetched: 0, upserted: 0, skippedItems: 0 };
  }
  // 京东：按多个精选资源位（eliteId）合并拉取，扩大商品覆盖；跨资源位按商品 id 去重后一次性落库
  if (key === 'jd' && !opts.singleElite && (opts.multiElite || opts.eliteIds)) {
    const ids = parseEliteIds(opts.eliteIds).length ? parseEliteIds(opts.eliteIds) : DEFAULT_JD_ELITE_IDS;
    const deferWrites = opts.deferWrites === true;
    const aggregate = {
      channelKey: key, pages: 0, fetched: 0, upserted: 0, skippedItems: 0, filtered: 0,
      pendingWrites: [], byElite: {}
    };
    const byId = new Map();
    for (const eliteId of ids) {
      try {
        const r = await syncChannelProducts(ctx, channel, {
          ...opts, multiElite: false, eliteIds: null, singleElite: true, deferWrites: true,
          configOverride: { ...(opts.configOverride || {}), eliteId }
        });
        aggregate.pages += r.pages || 0;
        aggregate.fetched += r.fetched || 0;
        aggregate.skippedItems += r.skippedItems || 0;
        aggregate.filtered += r.filtered || 0;
        aggregate.byElite[eliteId] = { pages: r.pages || 0, fetched: r.fetched || 0, items: (r.pendingWrites || []).length };
        for (const w of (r.pendingWrites || [])) byId.set(w.id, w);
      } catch (e) {
        aggregate.byElite[eliteId] = { error: (e && e.message) || String(e) };
      }
    }
    const writes = Array.from(byId.values());
    if (deferWrites) {
      aggregate.pendingWrites = writes;
    } else {
      const applied = await applyProductWrites(ctx, writes);
      aggregate.upserted = applied.upserted || 0;
      aggregate.skipped = applied.skipped || 0;
    }
    // 全量检索后对账：上游资源位已不再返回的在架商品下架（无效/已下架/过期），仅在所有资源位都成功时执行
    if (opts.reconcileOffline && writes.length) {
      const eliteErrors = Object.entries(aggregate.byElite || {}).filter(([, v]) => v && v.error);
      if (!eliteErrors.length) {
        try {
          aggregate.reconcile = await offlineStaleChannelProducts(ctx, key, writes, {
            now: opts.nowMs || Date.now(),
            ...(typeof opts.reconcileOffline === 'object' && opts.reconcileOffline ? opts.reconcileOffline : {})
          });
        } catch (e) {
          aggregate.reconcile = { error: (e && e.message) || String(e) };
        }
      } else {
        aggregate.reconcile = { skipped: true, reason: 'elite_errors', errors: eliteErrors.map(([k, v]) => `${k}:${v.error}`).slice(0, 5) };
      }
    }
    return aggregate;
  }
  const config = { ...plainChannelConfig(ctx, channel), ...(opts.configOverride || {}) };
  const missing = (adapter.requiredFields || []).filter((f) => !(config[f] || config[f] === 0));
  if (missing.length) throw new Error(`渠道 ${key} 缺少必要配置：${missing.join('、')}`);
  const endpoint = opts.endpoint || resolveEndpoint(adapter, config);
  const pageSize = Math.max(1, Math.min(100, Number(opts.pageSize) || 20));
  const maxPages = Math.max(1, Math.min(250, Number(opts.maxPages) || 2));
  const delayMs = Math.max(0, Math.min(2000, Number(opts.delayMs) || 0));
  const now = opts.nowMs || Date.now();
  const platform = adapter.productPlatform || (channel && channel.shortName) || key;
  let pages = 0;
  let fetched = 0;
  let upserted = 0;
  let skippedItems = 0;
  let filtered = 0;
  let page = 1;
  let searchId = opts.searchId || '';
  const seen = new Set();
  const seenIds = new Set();
  let completed = false;
  // 上游明确标记「已下架 / 不可售」的商品 externalId：供同城目录同步把本地旧商品一并下架
  const unavailableIds = [];
  const deferWrites = opts.deferWrites === true;
  const pendingWrites = [];
  const idPrefix = String(opts.idPrefix || '').trim();
  const maxDistanceKm = Number(opts.maxDistanceKm) > 0 ? Number(opts.maxDistanceKm) : 0;
  const allowedScenes = Array.isArray(opts.allowedScenes) && opts.allowedScenes.length ? new Set(opts.allowedScenes) : null;
  const meta = {
    scene: opts.scene || '', city: opts.city || '',
    platform: opts.platform, bizLine: opts.bizLine
  };
  while (page <= maxPages) {
    let res = null;
    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        res = await adapter.fetchProducts.call(adapter, {
          config, page, pageSize, endpoint, fetchImpl: opts.fetchImpl, timeoutMs: opts.timeoutMs, searchText: opts.searchText || '',
          platform: opts.platform, bizLine: opts.bizLine, listTopiId: opts.listTopiId, cityId: opts.cityId,
          latitude: opts.latitude, longitude: opts.longitude, sortField: opts.sortField, ascDescOrder: opts.ascDescOrder,
          searchId: searchId || undefined, multipleSupplyList: opts.multipleSupplyList, businessAreaId: opts.businessAreaId
        });
        break;
      } catch (e) {
        lastErr = e;
        // 淘宝联盟等接口翻页超过上限会返回 50001（无结果）：视为已到末页正常结束，不重试也不报错
        if (e && (String(e.code) === '50001' || /无结果/.test(String(e.message || '')))) {
          res = { items: [], hasMore: false, noResult: true };
          break;
        }
        if (attempt < 3) await new Promise(r => setTimeout(r, 350 * attempt));
      }
    }
    if (!res) throw lastErr || new Error('上游商品接口请求失败');
    if (res.noResult) { completed = true; break; }
    pages = page;
    const items = (res && Array.isArray(res.items)) ? res.items : [];
    fetched += items.length;
    let newOnPage = 0;
    for (const raw of items) {
      let norm = null;
      try { norm = adapter.normalizeProduct.call(adapter, raw, meta); } catch { norm = null; }
      if (!norm || !norm.externalId) { skippedItems += 1; continue; }
      if (norm.unavailable) {
        if (!seen.has(norm.externalId)) { seen.add(norm.externalId); unavailableIds.push(String(norm.externalId)); }
        continue;
      }
      if (!norm.title) { skippedItems += 1; continue; }
      if (seen.has(norm.externalId)) continue;
      seen.add(norm.externalId);
      newOnPage += 1;
      const scene = norm.scene || meta.scene || adapter.productScene || 'ec';
      if (allowedScenes && !allowedScenes.has(scene)) { filtered += 1; continue; }
      const sceneLimit = opts.maxDistanceByScene && Number(opts.maxDistanceByScene[scene]);
      const limitKm = sceneLimit > 0 ? sceneLimit : maxDistanceKm;
      if (limitKm && norm.distanceKm != null && Number.isFinite(Number(norm.distanceKm)) && Number(norm.distanceKm) > limitKm) { filtered += 1; continue; }
      const id = `${key}_${idPrefix ? idPrefix + '_' : ''}${norm.externalId}`.slice(0, 80);
      seenIds.add(id);
      const priceCents = Math.max(0, Number(norm.priceCents) || 0);
      const commissionCents = Math.max(0, Number(norm.commissionCents) || 0);
      const common = {
        scene,
        platform, channelKey: key, channelType: (channel && channel.type) || 'direct',
        title: norm.title, spec: norm.spec || (scene === 'ec' ? '' : '优惠套餐 · 以商家页面为准'),
        priceCents,
        origPriceCents: Math.max(priceCents, Number(norm.origPriceCents) || 0),
        couponCents: Math.max(0, Number(norm.couponCents) || 0),
        cGrossCents: commissionCents, feeRateBps: 0, otherDeductCents: 0, netCCents: commissionCents,
        imageUrl: norm.imageUrl || '', category: norm.category || '', sold: norm.sold || '',
        brand: norm.brand || '', storeId: clip(norm.storeId || '', 80), storeName: norm.storeName || '', rating: norm.rating || '',
        images: Array.isArray(norm.images) ? norm.images.slice(0, 8) : [],
        categoryPath: Array.isArray(norm.categoryPath) ? norm.categoryPath.slice(0, 4) : [],
        shopName: norm.shopName || norm.storeName || '',
        shop: norm.shop && typeof norm.shop === 'object' ? norm.shop : null,
        comments: Number(norm.comments) || 0,
        goodRate: Number(norm.goodRate) || 0,
        couponList: Array.isArray(norm.couponList) ? norm.couponList.slice(0, 4) : [],
        promotionLabels: Array.isArray(norm.promotionLabels) ? norm.promotionLabels.slice(0, 4) : [],
        purchasePriceCents: Number(norm.purchasePriceCents) || 0,
        thresholdPriceCents: Number(norm.thresholdPriceCents) || 0,
        commissionRate: Number(norm.commissionRate) || 0,
        sortWeight: (norm.sortWeight !== undefined && norm.sortWeight !== null && Number.isFinite(Number(norm.sortWeight)))
          ? Number(norm.sortWeight)
          : productSortWeight(norm.commissionRate, norm.sold),
        materialUrl: norm.materialUrl || '', itemId: norm.itemId || '', skuId: norm.skuId || '',
        tags: Array.isArray(norm.tags) ? norm.tags.slice(0, 4) : [],
        validity: norm.validity || '', pkgSpec: norm.pkgSpec || '',
        availablePoiNum: Number(norm.availablePoiNum) || 0,
        availablePoiCityNum: Number(norm.availablePoiCityNum) || 0,
        city: norm.city || meta.city || '',
        district: clip(norm.district || '', 30),
        street: clip(norm.street || '', 30),
        community: clip(norm.community || '', 30),
        storeAddr: clip(norm.address || norm.storeAddr || '', 120),
        // 距离仅在按用户真实坐标同步的附近网格中展示；城市中心同步得到的距离仅用于同城筛选，不展示给用户，避免与美团小程序定位距离不一致
        distanceKm: opts.nearbyGrid ? (norm.distanceKm == null ? null : Number(norm.distanceKm)) : null,
        distanceText: opts.nearbyGrid ? (norm.distanceText || '') : '',
        deliveryFeeCents: Number(norm.deliveryFeeCents) || 0,
        deliveryDuration: Number(norm.deliveryDuration) || 0,
        minOrderCents: Number(norm.minOrderCents) || 0,
        groupbuy: scene === 'groupbuy',
        catalogScope: opts.nearbyGrid ? 'nearby' : 'city',
        nearbyGrid: opts.nearbyGrid || '',
        platformItemId: String(norm.skuId || norm.externalId), spuKey: `${key.toUpperCase()}-${norm.externalId}`,
        tbkClickUrl: norm.tbkClickUrl || '', tbkCouponUrl: norm.tbkCouponUrl || '',
        source: 'channel_sync', updatedAt: now
      };
      if (norm.platformNum) common.mirrorPlatform = norm.platformNum;
      if (norm.bizLineNum) common.mirrorBizLine = norm.bizLineNum;
      if (deferWrites) {
        pendingWrites.push({ id, common });
        continue;
      }
      const existing = await ctx.store.get('products', id);
      if (existing) {
        if (existing.status === 'deleted' || existing.manual) continue;
        // 上游仍在售：历史因巡检/临时失效下架的商品必须恢复在架，避免商品池只减不增
        await ctx.store.update('products', id, {
          ...common, status: 'active', offlineReason: null, offlineAt: null
        }, { expectedVersion: existing._v });
      } else {
        await ctx.store.insert('products', id, {
          id, ...common, emoji: '🛍️', tags: (common.tags && common.tags.length ? common.tags : ['直连同步']), status: 'active', createdAt: now
        });
      }
      upserted += 1;
    }
    // 末页判定：hasMore=false 或本页不足一页，视为本轮枚举完整（供失效商品对账下架使用）
    if (!res.hasMore || items.length < pageSize) completed = true;
    if (!res || !res.hasMore || items.length === 0 || newOnPage === 0) break;
    // searchId 作为会话标识透传（多业务供给翻页期间通常保持不变），按 pageNo 翻页；
    // 本页没有新商品（newOnPage=0）时停止，避免上游忽略分页导致重复拉取同一页
    const nextSearchId = res.searchId || '';
    if (nextSearchId) searchId = nextSearchId;
    if (delayMs) await new Promise(r => setTimeout(r, delayMs));
    page += 1;
  }
  const result = { channelKey: key, pages, fetched, upserted, skippedItems, filtered, pendingWrites, unavailableIds, completed };
  // 全量枚举类渠道（如香折联盟）同步后对账：上游已移除的在架商品下架；仅在完整枚举且未截断时执行
  if (opts.reconcileOffline && seenIds.size) {
    if (!completed) {
      result.reconcile = { skipped: true, reason: 'incomplete_enumeration' };
    } else if (!deferWrites) {
      try {
        result.reconcile = await offlineStaleChannelProducts(ctx, key, Array.from(seenIds).map(id => ({ id })), {
          now: opts.nowMs || Date.now(),
          ...(typeof opts.reconcileOffline === 'object' && opts.reconcileOffline ? opts.reconcileOffline : {})
        });
      } catch (e) {
        result.reconcile = { error: (e && e.message) || String(e) };
      }
    }
  }
  return result;
}

/** 批量落库商品写入（分批事务）：供同城目录/直连商品一次同步多路供给后统一提交，避免超大单事务长时间锁表影响线上请求 */
async function applyProductWrites(ctx, items, batchSize = 300, opts = {}) {
  if (!Array.isArray(items) || items.length === 0) return { upserted: 0, skipped: 0 };
  const size = Math.max(50, Math.min(500, Number(batchSize) || 300));
  // 批量写入之间留出磁盘空闲窗口：云盘写入带宽有限，全量同步持续写满会导致线上搜索查询被 IO 拖到十几秒
  const pauseMs = Math.max(0, Math.min(3000, Number(opts.pauseMs) || 0));
  let upserted = 0;
  let skipped = 0;
  for (let i = 0; i < items.length; i += size) {
    const batch = items.slice(i, i + size);
    if (pauseMs > 0 && i > 0) await new Promise(r => setTimeout(r, pauseMs));
    if (typeof ctx.store.bulkUpsert === 'function') {
      // 批量多行写入：商品表单条插入需维护 20+ 个索引，逐条写入单城需数分钟，批量写入可缩短到秒级
      const r = await ctx.store.bulkUpsert('products', batch.map(item => ({
        id: item.id,
        patch: { ...item.common, status: 'active', offlineReason: null, offlineAt: null },
        insert: () => ({
          ...item.common, emoji: '🛍️', tags: (item.common.tags && item.common.tags.length ? item.common.tags : ['直连同步']), status: 'active', createdAt: item.common.updatedAt || Date.now()
        })
      })), {
        skipExisting: (d) => d.status === 'deleted' || d.manual,
        // 同一商品会在多个关键词/榜单/距离排序供给里重复出现：内容未变化时跳过写入，避免重复更新放大写压力
        unchanged: (ex, patch) => ex.status === 'active'
          && ex.title === patch.title && ex.priceCents === patch.priceCents
          && ex.origPriceCents === patch.origPriceCents && ex.couponCents === patch.couponCents
          && ex.cGrossCents === patch.cGrossCents && ex.sold === patch.sold
          && ex.imageUrl === patch.imageUrl && ex.rating === patch.rating
          && ex.sortWeight === patch.sortWeight
          && ex.distanceKm === patch.distanceKm && ex.city === patch.city,
        lockExisting: false
      });
      upserted += Number(r.upserted || 0);
      skipped += Number(r.skipped || 0);
      continue;
    }
    await ctx.store.transaction(async (tx) => {
      for (const item of batch) {
        const existing = await tx.get('products', item.id);
        if (existing) {
          if (existing.status === 'deleted' || existing.manual) { skipped += 1; continue; }
          await tx.update('products', item.id, {
            ...item.common, status: 'active', offlineReason: null, offlineAt: null
          }, { expectedVersion: existing._v });
        } else {
          await tx.insert('products', item.id, {
            id: item.id, ...item.common, emoji: '🛍️', tags: (item.common.tags && item.common.tags.length ? item.common.tags : ['直连同步']), status: 'active', createdAt: item.common.updatedAt || Date.now()
          });
        }
        upserted += 1;
      }
    });
  }
  return { upserted, skipped };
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
  offlineStaleChannelProducts,
  applyProductWrites,
  syncChannel,
  syncAllChannels,
  plainChannelConfig,
  refreshTaobaoSession,
  findClick,
  resolveProduct,
  getAdapter,
  findLocalOrder,
  createOrderFromUpstream,
  progressOrder,
  recordDeadLetter
};
