'use strict';

const crypto = require('node:crypto');
const { audit } = require('./config');
const { badRequest, notFound, conflict } = require('../util');
const jutuike = require('../integrations/jutuike');
const jutuikeSync = require('../integrations/jutuikeSync');
const channelSync = require('../integrations/channelSync');
const channelAdapters = require('../integrations/channelAdapters');
const ordersSvc = require('./orders');

const ORDER_SYNC_QUEUES = ['jutuike_order_sync', 'channel_order_sync'];
const DAY_MS = 86400000;
const MAX_MANUAL_RANGE_MS = 3 * DAY_MS;
const MAX_AUTO_RETRY = 8;
const SYNC_WINDOW_MS = 3500000;

function n(v, d = 0) {
  const x = Number(v);
  return Number.isFinite(x) ? x : d;
}

function actorOrSystem(actor) {
  return actor || { type: 'system', id: 'order_recovery', name: '订单找回', role: 'system' };
}

function parseTime(v, isEnd = false) {
  if (v === undefined || v === null || v === '') return 0;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const s = String(v).trim();
  if (!s) return 0;
  if (/^\d{10,13}$/.test(s)) {
    const x = Number(s);
    return s.length === 10 ? x * 1000 : x;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const t = Date.parse(`${s}T${isEnd ? '23:59:59' : '00:00:00'}+08:00`);
    return Number.isNaN(t) ? 0 : t;
  }
  const t = Date.parse(s);
  return Number.isNaN(t) ? 0 : t;
}

function summarizePayload(queue, p = {}) {
  const raw = (p && p.raw) || {};
  const payCents = p.payPriceCents != null ? p.payPriceCents : (p.payCents != null ? p.payCents : 0);
  return {
    orderSn: String(p.orderSn || raw.order_sn || ''),
    channelKey: String(p.channelKey || (queue === 'jutuike_order_sync' ? 'jutuike' : '')),
    title: String(p.title || raw.order_title || raw.product_name || '').slice(0, 120),
    actName: String(p.actName || '').slice(0, 60),
    payYuan: (n(payCents) / 100).toFixed(2),
    commissionYuan: (n(p.commissionCents) / 100).toFixed(2),
    status: p.status,
    statusText: String(p.statusText || p.unifiedStatus || ''),
    sid: String(p.sid || raw.sid || ''),
    payTime: p.payTime || p.createTime || null,
    source: String(p.source || '')
  };
}

function viewDeadLetter(d, withPayload = false) {
  const out = {
    id: d.id,
    queue: d.queue,
    status: d.status || 'pending',
    refId: d.refId || null,
    channelKey: d.channelKey || (d.payload && d.payload.channelKey) || (d.queue === 'jutuike_order_sync' ? 'jutuike' : null),
    error: String(d.error || ''),
    retries: n(d.retries),
    nextRetryAt: d.nextRetryAt || null,
    lastRetryAt: d.lastRetryAt || null,
    createdAt: d.createdAt || null,
    updatedAt: d.updatedAt || null,
    resolvedAt: d.resolvedAt || null,
    resolveNote: String(d.resolveNote || ''),
    upstream: summarizePayload(d.queue, d.payload || {})
  };
  if (withPayload) out.payload = d.payload || {};
  return out;
}

async function listPending(ctx, query = {}) {
  const status = String(query.status || 'pending').trim();
  const queue = String(query.queue || '').trim();
  const keyword = String(query.keyword || '').trim().toLowerCase().slice(0, 80);
  const all = await ctx.store.list('dead_letters', (d) => ORDER_SYNC_QUEUES.includes(d.queue));
  const counts = {};
  for (const d of all) {
    const k = d.status || 'pending';
    counts[k] = (counts[k] || 0) + 1;
  }
  const items = all.filter((d) => {
    if (queue && d.queue !== queue) return false;
    if (status !== 'all' && (d.status || 'pending') !== status) return false;
    if (keyword) {
      const p = d.payload || {};
      const hay = `${d.refId || ''} ${p.title || ''} ${p.actName || ''} ${p.sid || ''} ${d.error || ''}`.toLowerCase();
      if (!hay.includes(keyword)) return false;
    }
    return true;
  }).sort((a, b) => n(b.createdAt || b.updatedAt) - n(a.createdAt || a.updatedAt));

  const channels = await ctx.store.list('channels');
  return {
    total: items.length,
    counts,
    items: items.slice(0, 100).map((d) => viewDeadLetter(d, false)),
    channels: channels.filter((c) => c.status === 'connected').map((c) => ({
      key: c.key,
      name: c.name,
      lastSyncAt: c.lastSyncAt || null,
      lastOrderCursorMs: c.lastOrderCursorMs || null
    }))
  };
}

/** 渠道隔离：手动/自动归因的点击记录必须与订单所属渠道一致，禁止跨渠道串单 */
async function assertClickInChannel(ctx, click, channelKey) {
  if (!click || !channelKey) return;
  const ck = String(click.channelKey || '').trim();
  if (ck && ck !== channelKey) throw badRequest(`该点击记录属于渠道「${ck}」，不能跨渠道归因到「${channelKey}」`);
  if (channelKey === 'jutuike') return;
  if (click.productId) {
    const p = await ctx.store.get('products', click.productId);
    if (p && p.channelKey && String(p.channelKey) !== channelKey) throw badRequest('该点击关联的商品属于其他渠道，不能跨渠道归因');
  }
}

async function clickCandidates(ctx, payload = {}, anchorTs = Date.now(), limit = 12, channelKey = '') {
  const sid = String(payload.sid || (payload.raw && payload.raw.sid) || '').trim();
  const orderTs = anchorTs || parseTime(payload.payTime || payload.createTime) || Date.now();
  const from = orderTs - 3 * DAY_MS;
  const to = orderTs + DAY_MS;
  const scored = new Map();
  const add = (c, score, why) => {
    if (!c) return;
    const prev = scored.get(c.id);
    if (!prev) scored.set(c.id, { click: c, score, why: [why] });
    else {
      prev.score = Math.max(prev.score, score);
      if (!prev.why.includes(why)) prev.why.push(why);
    }
  };
  const targetChannel = String(channelKey || payload.channelKey || '').trim();
  if (sid) {
    const hit = targetChannel && targetChannel !== 'jutuike'
      ? await channelSync.findClick(ctx, targetChannel, payload)
      : await jutuikeSync.findClickBySid(ctx, sid);
    if (hit && (!targetChannel || String(hit.channelKey || '') === targetChannel)) add(hit, 100, '归因码命中');
  }
  const clicks = await ctx.store.list('click_logs', (c) =>
    !c.shareOnly && n(c.createdAt) >= from && n(c.createdAt) <= to &&
    (!targetChannel || String(c.channelKey || '') === targetChannel)
  );
  const productIds = [...new Set(clicks.map((c) => c.productId).filter(Boolean))];
  const productMap = new Map();
  for (const pid of productIds) {
    const p = await ctx.store.get('products', pid);
    if (p) productMap.set(pid, p);
  }
  for (const c of clicks) {
    let score = 0;
    const why = [];
    const csid = String(c.sid || '');
    const ctok = String(c.clickToken || '');
    if (sid && (csid.startsWith(sid) || (csid && sid.startsWith(csid)) || ctok.startsWith(sid))) {
      score += 80;
      why.push('归因码前缀匹配');
    }
    const p = productMap.get(c.productId);
    if (payload.actId && p && String(p.actId || '') === String(payload.actId)) {
      score += 50;
      why.push('同活动商品');
    }
    if (payload.title && p && p.title) {
      const t = String(p.title);
      const target = String(payload.title);
      if (t === target || t.includes(target.slice(0, 8)) || target.includes(t.slice(0, 8))) {
        score += 30;
        why.push('标题相近');
      }
    }
    if (targetChannel && c.channelKey && String(c.channelKey) === targetChannel) {
      score += 10;
      why.push('同渠道');
    }
    const diff = Math.abs(n(c.createdAt) - orderTs);
    const closeBonus = Math.max(0, 10 - Math.floor(diff / (6 * 3600000)));
    if (score > 0) add(c, score + closeBonus, why.join('+'));
  }
  const top = [...scored.values()]
    .filter((x) => x.score >= 20)
    .sort((a, b) => b.score - a.score || n(b.click.createdAt) - n(a.click.createdAt))
    .slice(0, limit);
  const users = new Map();
  for (const x of top) {
    const uid = x.click.userId;
    if (uid && !users.has(uid)) {
      const u = await ctx.store.get('users', uid);
      users.set(uid, u ? { id: u.id, nickname: u.nickname || u.nickName || u.name || '', mobile: u.mobile || '' } : null);
    }
  }
  return top.map((x) => {
    const p = productMap.get(x.click.productId);
    return {
      clickToken: x.click.clickToken || x.click.id,
      userId: x.click.userId || null,
      user: users.get(x.click.userId) || null,
      productId: x.click.productId || null,
      productTitle: p ? String(p.title || '').slice(0, 80) : '',
      channelKey: x.click.channelKey || '',
      source: x.click.source || '',
      sid: x.click.sid || '',
      createdAt: x.click.createdAt || null,
      score: x.score,
      why: x.why
    };
  });
}

async function getCandidates(ctx, id) {
  const d = await ctx.store.get('dead_letters', id);
  if (!d) throw notFound('待归因记录不存在');
  if (!ORDER_SYNC_QUEUES.includes(d.queue)) throw conflict('该记录不是订单同步待归因队列');
  const payload = d.payload || {};
  const anchor = parseTime(payload.payTime || payload.createTime) || n(d.createdAt) || Date.now();
  const channelKey = d.queue === 'jutuike_order_sync' ? 'jutuike' : String(payload.channelKey || d.channelKey || '').trim();
  return { deadLetter: viewDeadLetter(d, false), candidates: await clickCandidates(ctx, payload, anchor, 12, channelKey) };
}

async function createManualClick(ctx, payload, userId, channelKey = '') {
  const user = await ctx.store.get('users', userId);
  if (!user) throw badRequest('指定的用户不存在');
  let productId = payload.productId || null;
  // 直连渠道订单：按当前渠道 + 商品编号解析本地商品，避免死信无法手工归因补单
  const manualChannel = String(channelKey || payload.channelKey || '').trim();
  if (!productId && payload.productRef && manualChannel && manualChannel !== 'jutuike') {
    const { resolveProduct } = require('../integrations/channelSync');
    const p = await resolveProduct(ctx, manualChannel, null, payload);
    productId = p && p.id;
  }
  if (!productId && payload.actId) {
    const { ensureActivityProduct } = require('./activityLinks');
    const activity = (await ctx.store.get('activities', `jutuike_${payload.actId}`)) || null;
    const product = await ensureActivityProduct(ctx.store, activity, {
      actId: payload.actId,
      title: payload.title || payload.actName || (activity && activity.title) || `活动 ${payload.actId}`,
      actName: payload.actName,
      priceCents: n(payload.payPriceCents),
      commissionCents: n(payload.commissionCents)
    });
    productId = product && product.id;
  }
  if (!productId) throw badRequest('该订单缺少商品信息，无法按用户补录；请从候选点击中选择关联记录');
  const token = `man_${crypto.randomBytes(12).toString('hex')}`;
  const now = Date.now();
  const sidRaw = String(payload.sid || '').trim();
  const sid = sidRaw ? sidRaw.slice(0, 20) : token.slice(0, 20);
  await ctx.store.insert('click_logs', token, {
    id: token,
    clickToken: token,
    sid,
    userId: user.id,
    productId,
    channelKey: channelKey || payload.channelKey || 'jutuike',
    scene: payload.actId ? 'local' : 'ec',
    source: 'manual_bind',
    shareOnly: false,
    createdAt: now,
    updatedAt: now
  });
  return ctx.store.get('click_logs', token);
}

async function finishDeadLetter(ctx, id, actor, note, meta = {}) {
  const fresh = await ctx.store.get('dead_letters', id);
  if (!fresh) return;
  const now = Date.now();
  await ctx.store.update('dead_letters', id, {
    status: 'resolved',
    resolvedAt: now,
    resolveNote: String(note || '').slice(0, 200),
    resolvedBy: actor ? { id: actor.id || null, name: actor.name || '' } : null,
    nextRetryAt: null,
    updatedAt: now
  }, { expectedVersion: fresh._v });
  await audit(ctx.store, {
    action: 'order_recovery_resolve', module: 'orders', actor: actorOrSystem(actor),
    target: id, detail: { note: String(note || '').slice(0, 200) }, ip: meta.ip, requestId: meta.requestId
  });
}

async function markRetryFailed(ctx, d, actor, error, meta = {}) {
  const fresh = await ctx.store.get('dead_letters', d.id);
  if (!fresh) return;
  const retries = n(fresh.retries) + 1;
  const now = Date.now();
  const backoff = Math.min(6 * 3600000, 5 * 60000 * Math.pow(2, Math.min(retries - 1, 7)));
  const status = retries >= MAX_AUTO_RETRY ? 'failed' : 'pending';
  await ctx.store.update('dead_letters', d.id, {
    status,
    retries,
    lastRetryAt: now,
    nextRetryAt: status === 'pending' ? now + backoff : null,
    error: String(error || fresh.error || 'RETRY_FAILED').slice(0, 300),
    updatedAt: now
  }, { expectedVersion: fresh._v });
  await audit(ctx.store, {
    action: status === 'failed' ? 'order_recovery_failed' : 'order_recovery_retry_failed',
    module: 'orders', actor: actorOrSystem(actor), target: d.id,
    detail: { retries, error: String(error || '').slice(0, 200) }, ip: meta.ip, requestId: meta.requestId
  });
}

async function retryDeadLetterOrder(ctx, actor, id, input = {}, meta = {}) {
  const d = await ctx.store.get('dead_letters', id);
  if (!d) throw notFound('待归因记录不存在');
  if (!ORDER_SYNC_QUEUES.includes(d.queue)) throw conflict('该记录不是订单同步待归因队列');
  if (d.status === 'resolved') return { ok: true, idempotent: true, note: d.resolveNote || '已处理' };
  const queue = d.queue;
  const isChannel = queue === 'channel_order_sync';
  const payload = d.payload || {};
  const channelKey = String(payload.channelKey || d.channelKey || '').trim();
  if (isChannel && !channelKey) throw badRequest('待归因记录缺少渠道信息，无法按渠道隔离归因');
  const targetChannel = isChannel ? channelKey : 'jutuike';
  const now = Date.now();
  const manual = !!(input && (input.clickToken || input.userId));

  let click = null;
  try {
    if (input.clickToken) {
      click = await ctx.store.get('click_logs', String(input.clickToken).trim());
      if (!click) throw badRequest('指定的点击记录不存在');
      await assertClickInChannel(ctx, click, targetChannel);
    } else if (input.userId) {
      click = await createManualClick(ctx, payload, String(input.userId).trim(), targetChannel);
    } else {
      click = isChannel ? await channelSync.findClick(ctx, channelKey, payload) : await jutuikeSync.findClickBySid(ctx, payload.sid);
      if (click) await assertClickInChannel(ctx, click, targetChannel);
    }
  } catch (e) {
    if (e && e.status === 400) throw e;
    throw e;
  }

  if (!click || !click.userId || click.shareOnly) {
    if (manual) throw badRequest('指定的关联记录无效，请重新选择');
    const msg = 'ATTRIBUTION_MISSING';
    await markRetryFailed(ctx, d, actor, msg, meta);
    return { ok: false, error: msg, note: '仍未匹配到下单用户，请在“候选关联”中手动选择点击/用户后重试' };
  }

  const allowed = isChannel ? ['paid', 'pending_settle', 'settled'] : [1, 2, 3];
  if (!allowed.includes(payload.status)) {
    await finishDeadLetter(ctx, id, actor, '上游订单未支付或已失效，无需补单', meta);
    return { ok: true, skipped: true, note: '上游订单未支付或已失效，无需补单' };
  }

  try {
    let local = null;
    if (!isChannel) {
      local = (await ctx.store.findBy('orders', 'channelOrder', ['jutuike', payload.orderSn]))[0] || null;
      if (!local) {
        const res = await jutuikeSync.createOrderFromUpstream(ctx, payload, click, now);
        if (res && res.error) throw new Error(res.error);
        local = res && res.orderId ? await ctx.store.get('orders', res.orderId) : null;
      }
    } else {
      if (!channelKey) throw new Error('CHANNEL_KEY_MISSING');
      local = await channelSync.findLocalOrder(ctx, channelKey, payload.orderSn);
      if (!local) {
        const channel = await ctx.store.get('channels', channelKey);
        if (!channel) throw new Error('CHANNEL_NOT_FOUND');
        const res = await channelSync.createOrderFromUpstream(ctx, channelKey, channel.name || channelKey, payload, click, now);
        if (res && res.error) throw new Error(res.error);
        local = res && res.orderId ? await ctx.store.get('orders', res.orderId) : null;
      }
    }
    if (!local) throw new Error('ORDER_CREATE_FAILED');
    const pr = !isChannel
      ? await jutuikeSync.progressOrder(ctx, local.id, payload, now)
      : await channelSync.progressOrder(ctx, local.id, payload, channelKey, now);
    if (pr && pr.action === 'settle_failed') throw new Error(`SETTLE_FAILED:${pr.error || ''}`);
    const fresh = await ctx.store.get('orders', local.id);
    await finishDeadLetter(ctx, id, actor, `补单成功：本地订单 ${local.id}`, meta);
    return {
      ok: true,
      orderId: local.id,
      order: fresh ? ordersSvc.adminOrderView(fresh) : null,
      clickToken: click.clickToken || click.id,
      userId: click.userId,
      progress: pr && pr.action
    };
  } catch (e) {
    const msg = String((e && e.message) || e || 'ORDER_RETRY_FAILED').slice(0, 300);
    await markRetryFailed(ctx, d, actor, msg, meta);
    return { ok: false, error: msg, note: '补单失败，已记录原因，可稍后重试或检查商品/渠道状态' };
  }
}

function assertRange(startMs, endMs, maxMs) {
  if (!(startMs > 0) || !(endMs > 0)) throw badRequest('请填写有效的补拉时间范围');
  if (startMs >= endMs) throw badRequest('补拉开始时间必须早于结束时间');
  if (endMs - startMs > maxMs) throw badRequest('单次补拉时间范围过大，请缩小时间段');
}

async function resyncOrders(ctx, actor, input = {}, meta = {}) {
  const key = String(input.channelKey || 'jutuike').trim();
  const now = Date.now();
  let endMs = parseTime(input.end, true) || now;
  if (endMs > now + 60000) endMs = now;
  let startMs = parseTime(input.start, false);
  const hours = Number(input.hours);
  if (Number.isFinite(hours) && hours > 0) {
    const h = Math.max(1, Math.min(72, Math.floor(hours)));
    startMs = endMs - h * 3600000;
  }
  if (!startMs) startMs = endMs - 6 * 3600000;
  assertRange(startMs, endMs, MAX_MANUAL_RANGE_MS);

  const channel = await ctx.store.get('channels', key);
  if (!channel) throw notFound('渠道不存在');
  if (channel.status !== 'connected') throw conflict('该渠道未接入，无法补拉订单');
  let result;
  if (key === 'jutuike') {
    result = await jutuikeSync.syncOrders(ctx, channel, {
      rangeStartMs: startMs,
      rangeEndMs: endMs,
      skipCursorUpdate: true,
      maxWindows: 48,
      includeDouyinLocal: input.includeDouyinLocal !== false
    });
  } else {
    if (!channelSync.getAdapter(key)) throw badRequest('该渠道暂不支持订单补拉');
    result = await channelSync.syncChannelOrders(ctx, channel, {
      rangeStartMs: startMs,
      rangeEndMs: endMs,
      skipCursorUpdate: true,
      maxWindows: 48
    });
  }
  const ro = result && result.orders ? result.orders : (result || {});
  await audit(ctx.store, {
    action: 'order_resync', module: 'orders', actor: actorOrSystem(actor), target: key,
    detail: {
      startMs, endMs,
      fetched: ro.fetched != null ? ro.fetched : null,
      matched: ro.matched != null ? ro.matched : null,
      unmatched: ro.unmatched != null ? ro.unmatched : null,
      created: ro.created != null ? ro.created : null
    },
    ip: meta.ip, requestId: meta.requestId
  });
  return { ok: true, channelKey: key, startMs, endMs, result };
}

async function lookupUpstreamOrder(ctx, actor, input = {}, meta = {}) {
  const orderSn = String(input.orderSn || '').trim();
  if (!orderSn || orderSn.length < 4 || orderSn.length > 80) throw badRequest('请输入正确的上游订单号');
  const requested = String(input.channelKey || 'jutuike').trim() || 'jutuike';
  const now = Date.now();
  const rawDate = String(input.date || '').trim();
  const dayStart = parseTime(rawDate, false) || parseTime(new Date(now + 8 * 3600000).toISOString().slice(0, 10), false);
  let rangeStart = dayStart;
  let rangeEnd = Math.min(dayStart + DAY_MS, now + 60000);
  if (/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
    rangeStart = dayStart;
    rangeEnd = Math.min(dayStart + DAY_MS, now + 60000);
  } else if (parseTime(rawDate)) {
    rangeStart = Math.max(0, parseTime(rawDate) - 12 * 3600000);
    rangeEnd = Math.min(parseTime(rawDate) + 12 * 3600000, now + 60000);
  }
  if (rangeEnd <= rangeStart) throw badRequest('查询日期无效，请选择订单下单当天');

  // 渠道隔离：本地订单与待归因记录均按目标渠道查询，避免跨渠道同单号误命中
  const localChannel = ['jutuike', 'douyin_local'].includes(requested) ? 'jutuike' : requested;
  const dlqChannelOf = (d) => (d.queue === 'channel_order_sync'
    ? String((d.payload && d.payload.channelKey) || d.channelKey || '').trim()
    : 'jutuike');
  const localBySn = (await ctx.store.findBy('orders', 'channelOrder', [localChannel, orderSn]))[0] || null;
  const dlqBySn = (await ctx.store.list('dead_letters', (d) =>
    ORDER_SYNC_QUEUES.includes(d.queue) && String(d.refId || '') === orderSn && dlqChannelOf(d) === localChannel
  ))[0] || null;

  // 直连渠道：按时间窗补拉后再查本地/死信
  if (!['jutuike', 'douyin_local'].includes(requested) && channelAdapters.getAdapter(requested)) {
    let resyncError = '';
    try {
      await resyncOrders(ctx, actor, { channelKey: requested, start: rangeStart, end: rangeEnd }, meta);
    } catch (e) {
      resyncError = String((e && e.message) || e || 'RESYNC_FAILED');
    }
    const local = localBySn;
    const dl = dlqBySn;
    await audit(ctx.store, {
      action: 'order_lookup', module: 'orders', actor: actorOrSystem(actor), target: orderSn,
      detail: { channelKey: requested, foundLocal: !!local, foundDeadLetter: !!dl, resyncError }, ip: meta.ip, requestId: meta.requestId
    });
    return {
      ok: true,
      orderSn,
      channelKey: requested,
      found: !!(local || dl),
      created: false,
      localOrder: local ? ordersSvc.adminOrderView(local) : null,
      deadLetter: dl ? viewDeadLetter(dl, false) : null,
      candidates: dl ? await clickCandidates(ctx, dl.payload || {}, parseTime((dl.payload || {}).payTime || (dl.payload || {}).createTime) || n(dl.createdAt) || Date.now(), 12, requested) : [],
      note: resyncError ? `补拉失败：${resyncError}` : (local ? '本地已存在该订单' : (dl ? '上游订单在待归因队列中，可手动关联用户补单' : '未在本地订单与待归因队列中找到，请确认渠道与下单日期'))
    };
  }

  if (localBySn) {
    await audit(ctx.store, {
      action: 'order_lookup', module: 'orders', actor: actorOrSystem(actor), target: orderSn,
      detail: { foundLocal: true }, ip: meta.ip, requestId: meta.requestId
    });
    return {
      ok: true, orderSn, channelKey: requested, found: true, created: false,
      localOrder: ordersSvc.adminOrderView(localBySn),
      note: '该订单已在本地订单中'
    };
  }

  const channel = await ctx.store.get('channels', 'jutuike');
  if (!channel) throw badRequest('渠道配置缺失');
  const apiKey = jutuikeSync.getApiKey(ctx, channel);
  if (!apiKey) throw badRequest('渠道 API Key 未配置，无法查询上游订单');

  const foundNorms = [];
  let upstreamError = '';
  const tryWindows = async (mode) => {
    let cursor = rangeStart;
    let windows = 0;
    while (cursor < rangeEnd && windows < 26 && !foundNorms.length) {
      const end = Math.min(cursor + SYNC_WINDOW_MS, rangeEnd);
      windows += 1;
      try {
        if (mode === 'douyin_local') {
          const data = await jutuike.getDouyinLifeOrders({
            apiKey, startTime: cursor, endTime: end, queryType: 1, orderId: orderSn, page: 1, pageSize: 100
          });
          const list = (data && data.items) || [];
          for (const item of list) {
            const norm = jutuikeSync.normalizeDouyinLocalOrder(item);
            if (String(norm.orderSn || '') === orderSn) foundNorms.push(norm);
          }
        } else {
          const data = await jutuike.getOrders({
            apiKey, startTime: cursor, endTime: end, queryType: 2, orderSn, page: 1, pageSize: 100
          });
          const list = (data && data.items) || [];
          for (const item of list) {
            const norm = jutuikeSync.normalizeOrder(item);
            if (String(norm.orderSn || '') === orderSn) foundNorms.push(norm);
          }
        }
      } catch (e) {
        upstreamError = String((e && e.message) || e || 'UPSTREAM_QUERY_FAILED');
        break;
      }
      cursor = end;
    }
  };
  if (requested === 'douyin_local') {
    await tryWindows('douyin_local');
  } else {
    await tryWindows('jutuike');
    if (!foundNorms.length) await tryWindows('douyin_local');
  }

  if (!foundNorms.length) {
    if (dlqBySn) {
      return {
        ok: true, orderSn, channelKey: requested, found: true, created: false,
        deadLetter: viewDeadLetter(dlqBySn, false),
        candidates: await clickCandidates(ctx, dlqBySn.payload || {}, parseTime((dlqBySn.payload || {}).payTime || (dlqBySn.payload || {}).createTime) || n(dlqBySn.createdAt) || Date.now(), 12, 'jutuike'),
        note: '上游本次未返回该单，但待归因队列中有记录，可直接关联用户补单'
      };
    }
    await audit(ctx.store, {
      action: 'order_lookup', module: 'orders', actor: actorOrSystem(actor), target: orderSn,
      detail: { found: false, upstreamError }, ip: meta.ip, requestId: meta.requestId
    });
    return {
      ok: true, orderSn, channelKey: requested, found: false, created: false,
      note: upstreamError ? `上游查询失败：${upstreamError}` : '上游未查到该订单，请确认订单号、下单日期（订单产生后通常需几分钟才能在渠道后台查到）'
    };
  }

  const norm = foundNorms[0];
  const queue = 'jutuike_order_sync';
  if (![1, 2, 3].includes(norm.status)) {
    await audit(ctx.store, {
      action: 'order_lookup', module: 'orders', actor: actorOrSystem(actor), target: orderSn,
      detail: { found: true, local: false, invalidUpstream: true }, ip: meta.ip, requestId: meta.requestId
    });
    return {
      ok: true, orderSn, channelKey: requested, found: true, created: false,
      upstream: summarizePayload(queue, norm),
      note: '上游订单为未支付/已失效状态，无需补单'
    };
  }

  const existingLocal = (await ctx.store.findBy('orders', 'channelOrder', ['jutuike', norm.orderSn]))[0] || null;
  if (existingLocal) {
    return { ok: true, orderSn, channelKey: requested, found: true, created: false, localOrder: ordersSvc.adminOrderView(existingLocal), note: '该订单已在本地订单中' };
  }

  let click = null;
  if (input.clickToken) {
    click = await ctx.store.get('click_logs', String(input.clickToken).trim());
    if (!click) throw badRequest('指定的点击记录不存在');
    await assertClickInChannel(ctx, click, 'jutuike');
  } else {
    click = await jutuikeSync.findClickBySid(ctx, norm.sid);
    if (!click && input.userId) click = await createManualClick(ctx, norm, String(input.userId).trim(), 'jutuike');
  }
  if (click && click.userId) {
    try {
      const res = await jutuikeSync.createOrderFromUpstream(ctx, norm, click, now);
      if (res && res.error) throw new Error(res.error);
      const pr = await jutuikeSync.progressOrder(ctx, res.orderId, norm, now);
      if (pr && pr.action === 'settle_failed') throw new Error(`SETTLE_FAILED:${pr.error || ''}`);
      const local = await ctx.store.get('orders', res.orderId);
      if (dlqBySn) await finishDeadLetter(ctx, dlqBySn.id, actor, `单号找回补单成功：${res.orderId}`, meta);
      await audit(ctx.store, {
        action: 'order_lookup', module: 'orders', actor: actorOrSystem(actor), target: orderSn,
        detail: { found: true, created: true, orderId: res.orderId }, ip: meta.ip, requestId: meta.requestId
      });
      return {
        ok: true, orderSn, channelKey: requested, found: true, created: true,
        localOrder: local ? ordersSvc.adminOrderView(local) : null,
        clickToken: click.clickToken || click.id, userId: click.userId,
        note: '已通过上游订单号找回并补建本地订单'
      };
    } catch (e) {
      const msg = String((e && e.message) || e || 'ORDER_RECOVERY_FAILED');
      return { ok: false, orderSn, channelKey: requested, found: true, created: false, error: msg, note: `查到上游订单，但补单失败：${msg}` };
    }
  }

  const dlId = await jutuikeSync.recordDeadLetter(ctx, norm, 'ATTRIBUTION_MISSING');
  await audit(ctx.store, {
    action: 'order_lookup', module: 'orders', actor: actorOrSystem(actor), target: orderSn,
    detail: { found: true, local: false, unmatched: true, deadLetterId: dlId }, ip: meta.ip, requestId: meta.requestId
  });
  return {
    ok: true, orderSn, channelKey: requested, found: true, created: false, unmatched: true,
    deadLetterId: dlId,
    upstream: summarizePayload(queue, norm),
    candidates: await clickCandidates(ctx, norm, parseTime(norm.payTime || norm.createTime) || now, 12, 'jutuike'),
    note: '已查到上游订单，但无法自动匹配下单用户，已放入待归因队列，请手动关联用户补单'
  };
}

module.exports = {
  ORDER_SYNC_QUEUES,
  MAX_AUTO_RETRY,
  listPending,
  getCandidates,
  retryDeadLetterOrder,
  lookupUpstreamOrder,
  resyncOrders
};
