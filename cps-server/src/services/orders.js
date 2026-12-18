'use strict';

const crypto = require('node:crypto');
const { badRequest, forbidden, notFound, conflict, newId, yuan, nowMs, assert, startOfDayMs } = require('../util');
const { STATUS, STATUS_LABEL, assertTransition, refundable, isFinal } = require('../domain/orders');
const { computeCommission } = require('../domain/commission');
const { findChannelDef, resolveChannelDef, displayPlatform } = require('../domain/channels');
const { hmacHex, timingSafeEqualStr, decryptField } = require('../security/crypto');
const { getCommissionConfig, getSystemParams, audit, getRiskRules } = require('./config');
const { resolveTeamContext, notify, evaluatePromoterUpgrade } = require('./promoters');
const { ensureAccounts, creditCommissions, reverseOrderCommissions, insertBeanFlow, insertCashFlow, refreshPendingBeans } = require('./finance');

function timelineEntry(status, label, at, note) {
  return { status, label: label || STATUS_LABEL[status] || status, at: at || Date.now(), note: note || null };
}

function makeOrderNo(now) {
  const d = new Date(now);
  const p = n => String(n).padStart(2, '0');
  return `CPS${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${String(now % 100000).padStart(5, '0')}${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
}

async function createDeadLetter(storeOrTx, { queue, refId, payload, error }) {
  await storeOrTx.insert('dead_letters', newId('dlq'), {
    queue, refId: refId || null, payload: payload || null, error: String(error || '').slice(0, 500),
    retries: 0, status: 'pending', nextRetryAt: Date.now() + 60 * 1000, createdAt: Date.now(), updatedAt: Date.now()
  });
}

async function createAlert(storeOrTx, { level = 'warn', title, detail, refId }) {
  await storeOrTx.insert('alerts', newId('alt'), { level, title, detail: detail || '', refId: refId || null, status: 'open', createdAt: Date.now() });
}

function computeNetC(product, channel) {
  const cGross = product.cGrossCents != null ? product.cGrossCents : product.netCCents;
  const feeBps = product.feeRateBps != null ? product.feeRateBps : (channel && channel.feeRateBps) || 0;
  const other = product.otherDeductCents || 0;
  if (channel && channel.type === 'aggregator') {
    const mode = channel.settlementMode || 'percent_fee';
    const effectiveFee = mode === 'subscription' ? 0 : (channel.feeRateBps != null ? channel.feeRateBps : 1000);
    return { cGrossCents: cGross, feeRateBps: effectiveFee, otherDeductCents: other, netCCents: Math.floor((cGross * (10000 - effectiveFee)) / 10000) - other };
  }
  const net = product.netCCents != null ? product.netCCents : Math.floor((cGross * (10000 - feeBps)) / 10000) - other;
  return { cGrossCents: cGross, feeRateBps: feeBps, otherDeductCents: other, netCCents: net };
}

async function raiseRiskEvent(tx, { userId, type, level = 'medium', detail, refId, title }) {
  await tx.insert('risk_events', newId('re'), {
    userId, type, level, status: 'open', detail: detail || {}, refId: refId || null, createdAt: Date.now()
  });
  await tx.insert('alerts', newId('alt'), {
    level: 'warn', title: title || '风控事件', detail: typeof detail === 'string' ? detail : JSON.stringify(detail || {}), refId: refId || null, status: 'open', createdAt: Date.now()
  });
}

async function placeOrder(ctx, user, input, meta = {}, opts = {}) {
  const { store } = ctx;
  if (!opts.internal && ctx.config.isProd && !ctx.config.allowSimulatedOrders) {
    throw forbidden('正式环境订单以下单回调为准，已关闭用户端模拟下单');
  }
  const requestId = String(input.requestId || '').trim();
  if (!/^[a-zA-Z0-9_.:-]{6,80}$/.test(requestId)) throw badRequest('请提供合法请求号 requestId');
  const idemId = `order_place:${user.id}:${requestId}`;
  // 幂等优先：同一 requestId 重复提交直接返回首次结果，避免重复点击 / 网络重试重复下单
  const priorIdem = await store.get('idempotency_keys', idemId);
  if (priorIdem && priorIdem.status === 'done' && priorIdem.response) return priorIdem.response;
  const productId = String(input.productId || '').trim();
  if (!productId || productId.length > 80) throw badRequest('商品标识不合法');
  const clickToken = String(input.clickToken || '').trim();
  if (!/^[a-zA-Z0-9_-]{8,64}$/.test(clickToken)) throw badRequest('缺少或非法的归因点击凭证，请重新进入商品页');
  try {
    return await store.transaction(async (tx) => {
      const existingIdem = await tx.get('idempotency_keys', idemId);
      if (existingIdem) {
        if (existingIdem.status === 'done') return existingIdem.response;
        throw conflict('下单请求处理中');
      }
      await tx.insert('idempotency_keys', idemId, { scope: 'order_place', key: `${user.id}:${requestId}`, status: 'processing', createdAt: Date.now() });
      const buyer = await tx.get('users', user.id);
      if (!buyer) throw notFound('用户不存在');
      if (buyer.riskStatus === 'banned') throw forbidden('账号已被封禁');
      const product = await tx.get('products', productId);
      if (!product || product.status !== 'active') throw notFound('商品不存在或已下架');
      if (product.pending) throw badRequest('该平台待接入，不支持下单');
      const channel = await tx.get('channels', product.channelKey);
      if (!channel || channel.status !== 'connected') throw badRequest('该平台待接入，不支持下单');
      if (channel.guideOnly) throw badRequest('该场景仅导购，不支持返现与下单');
      const sysParams = await getSystemParams(tx);
      const attributionWindowMs = (sysParams.attributionWindowDays || 15) * 86400000;
      const click = await tx.get('click_logs', clickToken);
      if (!click) throw badRequest('归因点击记录不存在或已过期');
      if (click.userId !== buyer.id) throw forbidden('归因点击与下单用户不一致');
      if (Date.now() - click.createdAt > attributionWindowMs) throw badRequest('归因窗口已过期，请重新进入商品页');
      if (click.productId !== product.id) throw badRequest('归因商品与下单商品不一致');
      let sharer = null;
      if (click.promoterId && click.promoterId !== buyer.id) sharer = await tx.get('users', click.promoterId);
      else if (click.promoterId === buyer.id) sharer = buyer; // 自购从自己链接进入 → 按自购，不产生分享佣金
      const teamCtx = await resolveTeamContext(tx, buyer, sharer && sharer.id !== buyer.id ? sharer : null, Date.now());
      const cfg = await getCommissionConfig(tx);
      const net = computeNetC(product, channel);
      if (channel.type === 'aggregator' && product.forceAggregatorNetC) net.netCCents = product.netCCents;
      const now = Date.now();
      const afterSaleDays = product.afterSaleDays || sysParams.afterSaleDays || 15;
      const orderId = newId('ord');
      const upstreamOrderId = `UP${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
      const def = findChannelDef(channel.key) || { type: channel.type, shortName: channel.shortName || channel.name || product.platform };
      const isMemberOrLeader = (u, teamId) => !!u && !!teamId && (u.isLeader && u.leaderTeamId === teamId || (!u.isLeader && u.teamId === teamId && teamCtx && teamCtx.id === teamId));
      const attribution = {
        clickToken, slotId: click.slotId, promoterId: click.promoterId || null,
        buyerId: buyer.id, buyerLevel: buyer.level || 1, buyerOpened: !!buyer.opened,
        buyerIsMember: !!(teamCtx && buyer.teamId === teamCtx.id && !buyer.isLeader),
        buyerIsLeaderOfTeam: !!(teamCtx && buyer.isLeader && buyer.leaderTeamId === teamCtx.id),
        sharerId: sharer ? sharer.id : null,
        sharerLevel: sharer ? (sharer.level || 1) : null,
        sharerOpened: sharer ? !!sharer.opened : false,
        sharerIsMember: !!(sharer && teamCtx && sharer.teamId === teamCtx.id && !sharer.isLeader),
        sharerIsLeaderOfTeam: !!(sharer && teamCtx && sharer.isLeader && sharer.leaderTeamId === teamCtx.id),
        team: teamCtx ? { id: teamCtx.id, leaderId: teamCtx.leaderId, leaderLevel: teamCtx.leaderLevel, leaderQualified: teamCtx.leaderQualified, leaderFrozen: teamCtx.leaderFrozen } : null,
        configSnapshot: {
          version: cfg.version || 1,
          rSelf: { ...cfg.rSelf }, rSelfTeam: { ...cfg.rSelfTeam },
          rShareNormal: { ...cfg.rShareNormal }, rShareTeam: { ...cfg.rShareTeam }, rShare: { ...cfg.rShareNormal },
          rLeader: cfg.rLeader, capNormalBps: cfg.capNormalBps, capTeamBps: cfg.capTeamBps,
          leaderSystemEnabled: cfg.leaderSystemEnabled, activityRateBps: cfg.activityRateBps
        },
        buyerOverride: activeCommissionOverride(buyer, now),
        sharerOverride: activeCommissionOverride(sharer, now)
      };
      const order = await tx.insert('orders', orderId, {
        orderNo: makeOrderNo(now), upstreamOrderId, channelKey: channel.key, channelType: channel.type,
        userId: buyer.id, buyerId: buyer.id, sharerId: sharer && sharer.id !== buyer.id ? sharer.id : null,
        teamId: teamCtx ? teamCtx.id : null, orderType: 'normal',
        productId: product.id, productTitle: product.title, platform: displayPlatform(def, product.platform),
        platformRaw: product.platform,
        scene: product.scene, payAmountCents: product.priceCents, couponCents: product.couponCents || 0,
        savedCents: Math.max(0, (product.origPriceCents || product.priceCents) - product.priceCents),
        cGrossCents: net.cGrossCents, feeRateBps: net.feeRateBps, otherDeductCents: net.otherDeductCents, netCCents: net.netCCents,
        status: STATUS.PAID, upstreamStatus: 'PAID',
        requiresVerify: !!product.groupbuy, couponCode: product.groupbuy ? `GB${crypto.randomBytes(5).toString('hex').toUpperCase()}` : null,
        clickToken, slotId: click.slotId, attribution,
        commissionSnapshot: null, creditedBeans: 0, settleAfterDays: afterSaleDays, settleAt: null,
        channelReceivedAt: null, channelReceivedCents: null, channelSettleRef: null,
        receivedAt: null, verifiedAt: null, creditedAt: null, refundedAt: null, refundReason: null,
        partialRefundedCents: 0, refundCount: 0, riskFlag: null,
        timeline: [timelineEntry(STATUS.PAID, product.groupbuy ? '已购买 · 待核销' : '已付款 / 已下单', now)],
        createdAt: now, updatedAt: now
      });
      // 风控规则：同用户当日订单次数异常仅记录事件与告警供人工核查，不误伤正常用户
      try {
        const riskCfg = await getRiskRules(tx);
        const rule = (riskCfg.rules || []).find(r => r.enabled && r.metric === 'sameDeviceOrders');
        if (rule) {
          const limitN = Math.max(1, Number(rule.threshold) || 10);
          const todayOrders = (await tx.findBy('orders', 'buyerId', buyer.id)).filter(o => (o.createdAt || 0) >= startOfDayMs(now));
          if (todayOrders.length === limitN + 1) {
            await raiseRiskEvent(tx, {
              userId: buyer.id, type: 'frequent_orders', detail: { count: todayOrders.length, threshold: limitN, orderId }, refId: orderId,
              title: '用户当日下单次数异常'
            });
          }
        }
      } catch {}
      const idemPatch = { status: 'done', response: null, updatedAt: Date.now() };
      await tx.update('idempotency_keys', idemId, idemPatch);
      void audit;
      const response = { order: userOrderView(order, buyer), orderId: order.id, orderNo: order.orderNo };
      await tx.update('idempotency_keys', idemId, { response });
      return response;
    });
  } catch (e) {
    if (e.code === 'CONFLICT') {
      const existing = await store.get('idempotency_keys', idemId);
      if (existing && existing.status === 'done' && existing.response) return existing.response;
    }
    throw e;
  }
}

/** 读取用户生效中的专属佣金覆盖（已过期视为无覆盖） */
function activeCommissionOverride(u, now = Date.now()) {
  if (!u || !u.commissionOverride || typeof u.commissionOverride !== 'object') return null;
  const ov = u.commissionOverride;
  if (ov.startsAt && Number(ov.startsAt) > now) return null;
  if (ov.expiresAt && Number(ov.expiresAt) <= now) return null;
  const out = {};
  for (const k of ['rSelfBps', 'rShareBps', 'rShareTeamBps']) {
    if (ov[k] !== undefined && ov[k] !== null && Number.isInteger(Number(ov[k])) && Number(ov[k]) >= 0 && Number(ov[k]) <= 5000) out[k] = Number(ov[k]);
  }
  // 快照只保留比例值：历史订单按下单时生效的专属比例锁定，不因后续过期/变更而回溯
  return Object.keys(out).length ? out : null;
}

function buildSnapshotInput(order, attribution) {
  const b = order.attribution || attribution;
  return {
    netCCents: order.netCCents,
    config: b.configSnapshot,
    configVersion: b.configSnapshot.version,
    attributed: true,
    buyer: { id: b.buyerId, level: b.buyerLevel, opened: b.buyerOpened, frozen: false, isTeamMember: b.buyerIsMember, isLeaderOfTeam: b.buyerIsLeaderOfTeam, override: b.buyerOverride || null },
    sharer: b.sharerId ? { id: b.sharerId, level: b.sharerLevel, opened: b.sharerOpened, frozen: false, isTeamMember: b.sharerIsMember, isLeaderOfTeam: b.sharerIsLeaderOfTeam, override: b.sharerOverride || null } : null,
    team: b.team ? { ...b.team } : null
  };
}

/**
 * 确认收货 / 到店核销 → 进入待审核并生成不可变佣金快照
 */
async function confirmReceipt(ctx, user, orderId, { verify = false, actor = null } = {}, meta = {}) {
  const { store } = ctx;
  if (!actor && ctx.config.isProd && !ctx.config.allowSimulatedOrders) {
    throw forbidden('正式环境收货 / 核销以渠道回传为准');
  }
  return store.transaction(async (tx) => {
    const order = await tx.get('orders', orderId);
    if (!order) throw notFound('订单不存在');
    if (!actor && order.buyerId !== user.id) throw forbidden('无权操作该订单');
    if (order.requiresVerify && !verify && !actor) throw badRequest('团购订单需到店核销后进入售后期');
    if (order.status === STATUS.PENDING_REVIEW || order.status === STATUS.CREDITED || order.status === STATUS.COMPLETED) {
      return { ok: true, idempotent: true, order: actor ? adminOrderView(order) : userOrderView(order, user) };
    }
    if (order.status === STATUS.SUSPENDED) {
      if (!actor) throw conflict('异常挂起订单需平台人工核实处理，暂不可确认收货');
    } else if (order.status !== STATUS.PAID) {
      throw conflict(`当前状态不可确认：${STATUS_LABEL[order.status]}`);
    }
    const now = Date.now();
    const freshBuyer = await tx.get('users', order.buyerId);
    const freshSharer = order.sharerId ? await tx.get('users', order.sharerId) : null;
    // 以快照中的下单时等级/团状态/系数计算；风控冻结仅影响对应角色（当前状态）
    const b = order.attribution;
    const input = buildSnapshotInput(order);
    if (freshBuyer && freshBuyer.riskStatus === 'frozen') input.buyer.frozen = true;
    if (freshSharer && freshSharer.riskStatus === 'frozen') input.sharer.frozen = true;
    const calc = computeCommission(input);
    if (!calc.ok || calc.suspended) {
      await createAlert(tx, { level: 'error', title: '分润快照校验失败', detail: `${order.orderNo}: ${(calc.errors || [calc.reason]).join('; ')}`, refId: order.id });
      await createDeadLetter(tx, { queue: 'order_snapshot', refId: order.id, payload: { orderId: order.id, errors: calc.errors, reason: calc.reason }, error: 'SNAPSHOT_CHECK_FAILED' });
      const updated = await tx.update('orders', order.id, {
        status: STATUS.SUSPENDED, suspendedReason: calc.reason || (calc.errors || []).join(','),
        timeline: [...(order.timeline || []), timelineEntry(STATUS.SUSPENDED, '分润校验异常，待人工处理', now, calc.reason)]
      }, { expectedVersion: order._v });
      return { ok: false, suspended: true, order: actor ? adminOrderView(updated) : userOrderView(updated, user), errors: calc.errors };
    }
    const snap = calc.snapshot;
    // 不可变快照：同一订单只写一次
    let snapDoc = await tx.get('commission_snapshots', order.id);
    if (!snapDoc) {
      snapDoc = await tx.insert('commission_snapshots', order.id, {
        ...snap, orderId: order.id, orderNo: order.orderNo, upstreamOrderId: order.upstreamOrderId,
        channelKey: order.channelKey, channelType: order.channelType,
        cGrossCents: order.cGrossCents, feeRateBps: order.feeRateBps, otherDeductCents: order.otherDeductCents,
        netCCents: order.netCCents, configVersion: order.attribution.configSnapshot.version,
        createdAt: now
      });
    }
    const settleAt = now + (order.settleAfterDays || 15) * 86400000;
    const patch = {
      status: STATUS.PENDING_REVIEW,
      orderType: snap.orderType, teamId: snap.teamId || null, leaderId: snap.leaderId || null,
      commissionSnapshot: snap, settleAt, configVersion: snap.configVersion,
      chainTotalCents: snap.chainTotalCents, platformRetentionCents: snap.platformRetentionCents,
      [order.requiresVerify ? 'verifiedAt' : 'receivedAt']: now,
      timeline: [...(order.timeline || []), timelineEntry(STATUS.PENDING_REVIEW, order.requiresVerify ? '已到店核销 · 待审核' : '已确认收货 · 待审核', now, `售后期 ${order.settleAfterDays || 15} 天`)],
      updatedAt: now
    };
    const updated = await tx.update('orders', order.id, patch, { expectedVersion: order._v });
    for (const role of snap.roles || []) await refreshPendingBeans(tx, role.userId);
    await audit(tx, { action: 'order_confirm', module: 'orders', actor: actor || { type: 'user', id: user.id, name: user.nickname || 'user', role: 'user' }, target: order.id, detail: { status: 'pending_review', orderType: snap.orderType, chainTotalCents: snap.chainTotalCents }, ip: meta.ip, requestId: meta.requestId });
    return { ok: true, order: actor ? adminOrderView(updated) : userOrderView(updated, user) };
  });
}

async function settleOrderInternal(ctx, orderId, opts = {}) {
  const { store } = ctx;
  const now = opts.nowMs || Date.now();
  let affectedUsers = [];
  let result;
  try {
    result = await store.transaction(async (tx) => {
      const order = await tx.get('orders', orderId);
      if (!order) throw notFound('订单不存在');
      if (order.status === STATUS.CREDITED || order.status === STATUS.COMPLETED) return { ok: true, idempotent: true, order };
      if (order.status !== STATUS.PENDING_REVIEW) throw conflict(`订单状态 ${order.status} 不可入账`);
      if (!opts.force && order.settleAt && order.settleAt > now) throw conflict('售后期未结束');
      // 金豆发放以平台实际收到渠道结算款为前提：未确认到账的订单不发放金豆
      if (!order.channelReceivedAt && opts.channelReceived !== true) {
        throw conflict('渠道结算款未到账，暂不发放金豆（待渠道结算到账后自动入账）');
      }
      if (order.commissionSnapshot && order.commissionSnapshot.checks && order.commissionSnapshot.checks.ok === false) {
        await createDeadLetter(tx, { queue: 'order_credit', refId: order.id, payload: { orderId }, error: 'INVALID_SNAPSHOT' });
        throw conflict('快照校验不通过，已进入死信');
      }
      const snap = order.commissionSnapshot || { roles: [], chainTotalCents: 0 };
      const roles = snap.roles || [];
      const timeline = [...(order.timeline || [])];
      if (!order.channelReceivedAt) {
        timeline.push(timelineEntry(STATUS.PENDING_REVIEW, '渠道结算款已到账', now, opts.channelSettleRef || null));
      }
      timeline.push(timelineEntry(STATUS.CREDITED, '平台发放金豆', now));
      const patch = {
        creditedAt: now,
        timeline,
        updatedAt: now
      };
      if (!order.channelReceivedAt) {
        patch.channelReceivedAt = now;
        patch.channelReceivedCents = opts.channelReceivedCents != null ? Math.max(0, Number(opts.channelReceivedCents) || 0) : (order.netCCents || 0);
        patch.channelSettleRef = opts.channelSettleRef ? String(opts.channelSettleRef).slice(0, 120) : null;
      }
      if (roles.length === 0) {
        patch.status = STATUS.COMPLETED;
        patch.creditedBeans = 0;
        patch.timeline = [...timeline, timelineEntry(STATUS.COMPLETED, '已完成（无奖励）', now)];
        const updated = await tx.update('orders', order.id, patch, { expectedVersion: order._v });
        return { ok: true, status: STATUS.COMPLETED, credited: [] };
      }
      const { credited } = await creditCommissions(tx, order, now);
      patch.status = STATUS.CREDITED;
      patch.creditedBeans = snap.chainTotalCents || 0;
      const updated = await tx.update('orders', order.id, patch, { expectedVersion: order._v });
      for (const role of roles) await refreshPendingBeans(tx, role.userId);
      await audit(tx, { action: 'order_credit', module: 'orders', actor: { type: 'system', id: 'system', name: opts.actor ? opts.actor.name : 'settlement', role: opts.actor ? opts.actor.role : 'system' }, target: order.id, detail: { credited }, ip: null, requestId: null });
      affectedUsers = roles.map(r => r.userId);
      return { ok: true, status: STATUS.CREDITED, credited };
    });
  } catch (e) {
    if (e.status === 409) return { ok: false, skipped: true, reason: e.message };
    // 入账异常落死信与告警，供补偿任务重试
    try {
      await store.transaction(async (tx) => {
        await createDeadLetter(tx, { queue: 'order_credit', refId: orderId, payload: { orderId }, error: e.message });
        await createAlert(tx, { level: 'error', title: '订单入账失败', detail: `${orderId}: ${e.message}`, refId: orderId });
      });
    } catch {}
    return { ok: false, error: e.message };
  }
  for (const uid of Array.from(new Set(affectedUsers))) {
    try { await evaluatePromoterUpgrade(ctx, uid); } catch {}
  }
  return result;
}

async function settleDueOrders(ctx, { nowMs = Date.now(), limit = 500 } = {}) {
  const { store } = ctx;
  const due = await store.query('orders', {
    where: { status: STATUS.PENDING_REVIEW },
    range: { settleAt: { gte: 1, lte: nowMs } },
    orderBy: 'settleAt', orderDir: 'asc', limit: Math.min(1000, Math.max(1, limit)), offset: 0
  });
  const results = [];
  for (const o of due.items) {
    results.push({ orderId: o.id, ...(await settleOrderInternal(ctx, o.id, { nowMs })) });
  }
  return { processed: results.length, results };
}

async function adminSettleOrder(ctx, actor, orderId, input, meta = {}) {
  const reason = String(input.reason || '').trim();
  if (!reason) throw badRequest('人工入账需填写原因');
  const res = await settleOrderInternal(ctx, orderId, { force: true, actor, nowMs: Date.now() });
  if (!res.ok) throw conflict(res.error || res.reason || '订单入账失败');
  if (res.ok) await audit(ctx.store, { action: 'admin_order_settle', module: 'orders', actor, target: orderId, detail: { reason, force: true }, ip: meta.ip, requestId: meta.requestId });
  return res;
}

/**
 * 人工确认渠道结算款已到账：确认后该订单才允许发放金豆。
 * 结算金额以渠道实收为准，可记录结算流水号/凭证。
 */
async function adminConfirmChannelReceipt(ctx, actor, orderId, input = {}, meta = {}) {
  const { store } = ctx;
  return store.transaction(async (tx) => {
    const order = await tx.get('orders', orderId);
    if (!order) throw notFound('订单不存在');
    if (order.channelReceivedAt) return { ok: true, idempotent: true, channelReceivedAt: order.channelReceivedAt, channelReceivedCents: order.channelReceivedCents || 0 };
    if (['refunded', 'reversed'].includes(order.status)) throw conflict('已退款/冲正的订单不可确认渠道到账');
    const reason = String(input.reason || '').trim();
    const settleRef = String(input.settleRef || '').trim();
    if (!reason && !settleRef) throw badRequest('确认渠道到账需填写结算凭证号或原因');
    let receivedCents = input.amountCents !== undefined ? Math.round(Number(input.amountCents)) : (input.amount !== undefined ? Math.round(Number(input.amount) * 100) : (order.netCCents || 0));
    if (!Number.isFinite(receivedCents) || receivedCents < 0) throw badRequest('渠道到账金额不合法');
    const now = Date.now();
    const patch = {
      channelReceivedAt: now,
      channelReceivedCents: receivedCents,
      channelSettleRef: (settleRef || reason).slice(0, 120),
      timeline: [...(order.timeline || []), timelineEntry(STATUS.PENDING_REVIEW, '渠道结算款已到账（人工确认）', now, settleRef || reason || null)],
      updatedAt: now
    };
    const updated = await tx.update('orders', orderId, patch, { expectedVersion: order._v });
    await audit(tx, { action: 'admin_channel_receipt', module: 'orders', actor, target: orderId, detail: { reason, settleRef, receivedCents, netCCents: order.netCCents || 0 }, ip: meta.ip, requestId: meta.requestId });
    return { ok: true, id: orderId, channelReceivedAt: now, channelReceivedCents: receivedCents, status: updated.status };
  });
}

/**
 * 退款 / 冲正：全额或部分（按实付比例）。
 * 入账前只改状态，不产生金豆变动；入账后按各角色实际所得反向冲正。
 */
async function checkRefundRisk(tx, buyerId, orderId) {
  if (!buyerId) return;
  try {
    const cfg = await getRiskRules(tx);
    const rule = (cfg.rules || []).find(r => r.enabled && r.metric === 'refundRate');
    if (!rule) return;
    const orders = await tx.findBy('orders', 'buyerId', buyerId);
    if (orders.length < 3) return;
    const refunded = orders.filter(o => ['refunded', 'reversed'].includes(o.status)).length;
    const rate = refunded / orders.length;
    const threshold = Number(rule.threshold) || 0.3;
    if (rate >= threshold) {
      await raiseRiskEvent(tx, {
        userId: buyerId, type: 'high_refund_rate', detail: { refundRate: Number(rate.toFixed(3)), refunded, total: orders.length, threshold, orderId },
        refId: orderId, title: '用户退款率异常'
      });
    }
  } catch {}
}

async function refundOrder(ctx, { orderId, actor, user = null, reason = '', partialAmountCents = 0, allowAny = false }, meta = {}) {
  const { store } = ctx;
  if (!actor && ctx.config.isProd && !ctx.config.allowSimulatedRefund) {
    throw forbidden('正式环境退款以渠道售后回传或客服工单处理为准');
  }
  return store.transaction(async (tx) => {
    const order = await tx.get('orders', orderId);
    if (!order) throw notFound('订单不存在');
    if (!allowAny && order.buyerId !== user.id) throw forbidden('无权操作该订单');
    if (order.status === STATUS.REFUNDED || order.status === STATUS.REVERSED) {
      return { ok: true, idempotent: true, order: allowAny ? adminOrderView(order) : userOrderView(order, user) };
    }
    if (!refundable(order.status)) throw conflict('当前状态不可退款');
    const now = Date.now();
    const pay = order.payAmountCents || 0;
    const partial = Number(partialAmountCents) || 0;
    if (partial < 0 || (pay && partial > pay)) throw badRequest('退款金额不合法');
    const beforeStatus = order.status;
    const priorPartial = order.partialRefundedCents || 0;
    const remaining = Math.max(0, pay - priorPartial);
    if (partial > remaining) throw badRequest('退款金额超过剩余可退金额');
    if (partial > 0 && beforeStatus !== STATUS.CREDITED) throw badRequest('入账前仅支持全额退款');
    if (remaining <= 0) throw conflict('订单已全部退款');
    const isPartial = partial > 0 && partial < remaining;
    const snap = order.commissionSnapshot;
    const actors = snap && snap.roles ? snap.roles.map(r => r.userId) : [];
    let refundResult = null;
    if (beforeStatus === STATUS.CREDITED) {
      if (isPartial) {
        const seq = (order.refundCount || 0) + 1;
        refundResult = await reverseOrderCommissionsScaled(tx, order, partial, pay, seq, now);
        const updated = await tx.update('orders', order.id, {
          partialRefundedCents: priorPartial + partial,
          refundCount: seq, refundReason: String(reason || '').slice(0, 200),
          timeline: [...(order.timeline || []), timelineEntry(STATUS.CREDITED, `部分退款 ¥${yuan(partial)}`, now, '按比例冲正差额')],
          updatedAt: now
        }, { expectedVersion: order._v });
        for (const uid of actors) await refreshPendingBeans(tx, uid);
        await audit(tx, { action: 'order_partial_refund', module: 'orders', actor: actor || { type: 'user', id: user.id, name: user.nickname, role: 'user' }, target: order.id, detail: { partial, reason }, ip: meta.ip, requestId: meta.requestId });
        return { ok: true, partial: true, order: allowAny ? adminOrderView(updated) : userOrderView(updated, user), reversal: refundResult };
      }
      const seq = (order.refundCount || 0) + 1;
      const reverseAmount = partial > 0 ? partial : remaining;
      // 若此前已有部分退款，则仅按剩余比例冲正，避免重复冲正
      if (priorPartial > 0) refundResult = await reverseOrderCommissionsScaled(tx, order, reverseAmount, pay, seq, now);
      else refundResult = await reverseOrderCommissions(tx, order, now);
      // 保留历史发放流水不修改，新增独立冲正流水；订单置为已冲正
      const updated = await tx.update('orders', order.id, {
        status: STATUS.REVERSED, refundedAt: now, refundReason: String(reason || '').slice(0, 200), refundCount: seq,
        partialRefundedCents: priorPartial + reverseAmount,
        timeline: [...(order.timeline || []), timelineEntry(STATUS.REVERSED, '已退款并冲正', now, String(reason || ''))],
        updatedAt: now
      }, { expectedVersion: order._v });
      for (const uid of actors) await refreshPendingBeans(tx, uid);
      await checkRefundRisk(tx, order.buyerId, order.id);
      await audit(tx, { action: 'order_refund_reversal', module: 'orders', actor: actor || { type: 'user', id: user.id, name: user.nickname, role: 'user' }, target: order.id, detail: { reason, partial: false, reversal: refundResult }, ip: meta.ip, requestId: meta.requestId });
      return { ok: true, order: allowAny ? adminOrderView(updated) : userOrderView(updated, user), reversal: refundResult };
    }
    const patch = {
      status: STATUS.REFUNDED, refundedAt: now, refundReason: String(reason || '').slice(0, 200),
      timeline: [...(order.timeline || []), timelineEntry(STATUS.REFUNDED, '已退款', now, String(reason || ''))],
      updatedAt: now
    };
    const updated = await tx.update('orders', order.id, patch, { expectedVersion: order._v });
    for (const uid of actors) await refreshPendingBeans(tx, uid);
    if (snap && snap.roles) {
      for (const r of snap.roles) {
        await tx.insert('notifications', newId('ntf'), { userId: r.userId, type: 'order_refunded', title: '订单已退款', content: `订单 ${order.orderNo} 已退款，预估奖励已撤销`, read: false, createdAt: now });
      }
    }
    await checkRefundRisk(tx, order.buyerId, order.id);
    await audit(tx, { action: 'order_refund', module: 'orders', actor: actor || { type: 'user', id: user.id, name: user.nickname, role: 'user' }, target: order.id, detail: { reason, beforeStatus }, ip: meta.ip, requestId: meta.requestId });
    return { ok: true, order: allowAny ? adminOrderView(updated) : userOrderView(updated, user) };
  });
}

async function reverseOrderCommissionsScaled(tx, order, partialCents, payCents, seq, nowMs) {
  const flows = (await tx.findBy('profit_flows', 'orderId', order.id)).filter(f => ['buyer_self', 'share', 'leader_award'].includes(f.type) && f.status === 'settled');
  const reversed = [];
  for (const flow of flows) {
    const revKey = `${order.channelKey}:${order.upstreamOrderId}:reversal:${flow.id}:partial:${seq}`;
    try { await tx.reserve('flow_reversal', revKey, order.id); }
    catch (e) { if (e.code === 'CONFLICT') continue; throw e; }
    const revAmount = Math.floor((flow.amountCents * partialCents) / payCents);
    const revBeans = Math.floor((flow.beans * partialCents) / payCents);
    if (revBeans <= 0) continue;
    const { beans, cash } = await ensureAccounts(tx, flow.userId, nowMs);
    const before = beans.availableBeans || 0;
    const beanDeducted = Math.min(Math.max(0, before), revBeans);
    const newBeansAvailable = before - beanDeducted;
    const cashDeducted = Math.max(0, revBeans - before);
    if (cashDeducted > 0) {
      const newCash = (cash.availableCents || 0) - cashDeducted;
      await tx.update('cash_accounts', flow.userId, { availableCents: newCash, updatedAt: nowMs }, { expectedVersion: cash._v });
      await insertCashFlow(tx, { userId: flow.userId, type: 'refund_clawback', deltaCents: -cashDeducted, balanceAfter: newCash, refId: order.id, note: `部分退款冲正不足部分由现金余额扣回（对应分润冲正 ${revBeans} 豆）` });
    }
    const updatedBeans = await tx.update('gold_bean_accounts', flow.userId, {
      availableBeans: newBeansAvailable,
      totalEarnedBeans: (beans.totalEarnedBeans || 0) - revBeans,
      updatedAt: nowMs
    }, { expectedVersion: beans._v });
    const revFlowId = newId('pf');
    await tx.insert('profit_flows', revFlowId, {
      orderId: order.id, productId: order.productId || flow.productId || null, upstreamOrderId: order.upstreamOrderId, channelKey: order.channelKey, channelType: order.channelType,
      userId: flow.userId, role: flow.role, type: 'reversal', reversalType: flow.type,
      amountCents: -revAmount, beans: -revBeans, rateBps: flow.rateBps, rateType: flow.rateType, level: flow.level,
      netCCents: flow.netCCents, orderType: flow.orderType, teamId: flow.teamId || null,
      status: 'settled', reversalOf: flow.id, idempotencyKey: revKey, createdAt: nowMs, settledAt: nowMs
    });
    await insertBeanFlow(tx, { userId: flow.userId, type: 'refund_clawback', deltaBeans: -beanDeducted, balanceAfter: updatedBeans.availableBeans, refId: order.id, note: `部分退款比例冲正${cashDeducted > 0 ? `，不足部分现金扣回 ¥${yuan(cashDeducted)}` : ''}`, idempotencyKey: revKey });
    reversed.push({ userId: flow.userId, reversalFlowId: revFlowId, beans: revBeans, amountCents: revAmount });
  }
  return { reversed };
}

/* ---------- 序列化（用户端隔离：不暴露内部字段 / 渠道 / 分润口径） ---------- */
function userOrderView(order, user, opts = {}) {
  const buyerView = !opts.roleLabel;
  const opened = !!(user && user.opened);
  const showReward = buyerView ? opened : true;
  const snap = order.commissionSnapshot;
  const rewardBeans = buyerView
    ? (snap ? (snap.buyerSelfCents || 0) : 0)
    : (Number(opts.rewardBeans) || 0);
  const base = {
    id: order.id,
    orderNo: order.orderNo,
    status: order.status,
    statusLabel: STATUS_LABEL[order.status] || order.status,
    kind: buyerView ? 'self' : (opts.kind || 'share'),
    orderTypeLabel: buyerView ? '自购' : (opts.orderTypeLabel || '分享单'),
    productId: order.productId,
    title: order.productTitle,
    platform: order.platform,
    scene: order.scene,
    payAmount: yuan(order.payAmountCents),
    requiresVerify: !!order.requiresVerify,
    couponCode: order.requiresVerify ? order.couponCode : undefined,
    createdAt: order.createdAt,
    timeline: (order.timeline || []).map(t => ({ status: t.status, label: t.label, at: t.at, note: t.note || undefined })),
    refundedAt: order.refundedAt || undefined,
    refundReason: order.refundReason || undefined
  };
  if (!buyerView) base.buyerNicknameMask = '用户***';
  if (showReward) {
    const rewardStatus = order.status === 'credited' ? '已入账'
      : order.status === 'pending_review' ? '待结算'
        : ['refunded', 'reversed'].includes(order.status) ? '已撤销' : '预计';
    // 退款已冲正订单：展示已入账 / 已撤销口径，不展示内部净佣金
    base.rewardBeans = (['refunded', 'reversed'].includes(order.status) && buyerView) ? 0 : rewardBeans;
    base.rewardYuan = yuan(base.rewardBeans);
    base.rewardStatus = rewardStatus;
    base.rewardLabel = buyerView ? '自购返现' : (opts.rewardLabel || '本单分享佣金');
  }
  return base;
}

function adminOrderView(order) {
  return {
    id: order.id,
    orderNo: order.orderNo,
    upstreamOrderId: order.upstreamOrderId,
    channelKey: order.channelKey,
    channelType: order.channelType,
    userId: order.userId,
    buyerId: order.buyerId,
    sharerId: order.sharerId || null,
    leaderId: order.leaderId || null,
    teamId: order.teamId || null,
    orderType: order.orderType,
    status: order.status,
    statusLabel: STATUS_LABEL[order.status] || order.status,
    productId: order.productId,
    productTitle: order.productTitle,
    platform: order.platform,
    payAmount: yuan(order.payAmountCents),
    payAmountCents: order.payAmountCents,
    cGross: yuan(order.cGrossCents),
    feeRateBps: order.feeRateBps,
    otherDeductCents: order.otherDeductCents,
    netC: yuan(order.netCCents),
    netCCents: order.netCCents,
    chainTotalCents: (order.commissionSnapshot && order.commissionSnapshot.chainTotalCents) || 0,
    channelReceivedAt: order.channelReceivedAt || null,
    channelReceivedCents: order.channelReceivedCents != null ? order.channelReceivedCents : null,
    channelSettleRef: order.channelSettleRef || null,
    platformRetentionCents: (order.commissionSnapshot && order.commissionSnapshot.platformRetentionCents) || 0,
    creditedBeans: order.creditedBeans || 0,
    requiresVerify: !!order.requiresVerify,
    couponCode: order.couponCode || null,
    settleAt: order.settleAt || null,
    creditedAt: order.creditedAt || null,
    refundedAt: order.refundedAt || null,
    refundReason: order.refundReason || null,
    partialRefundedCents: order.partialRefundedCents || 0,
    clickToken: order.clickToken,
    slotId: order.slotId || null,
    attribution: order.attribution,
    commissionSnapshot: order.commissionSnapshot,
    timeline: order.timeline || [],
    createdAt: order.createdAt,
    updatedAt: order.updatedAt
  };
}

async function listUserOrders(ctx, user) {
  const orders = await ctx.store.findBy('orders', 'buyerId', user.id);
  orders.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return orders.map(o => userOrderView(o, user));
}

async function getUserOrder(ctx, user, orderId) {
  const order = await ctx.store.get('orders', orderId);
  if (!order) throw notFound('订单不存在');
  if (order.buyerId === user.id) return userOrderView(order, user);
  const snap = order.commissionSnapshot;
  if (order.sharerId && order.sharerId === user.id) {
    return userOrderView(order, user, {
      roleLabel: 'share', kind: 'share', orderTypeLabel: '分享单', rewardLabel: '本单分享佣金',
      rewardBeans: snap ? (snap.sharerCommissionCents || 0) : 0
    });
  }
  const isLeader = !!(user.isLeader && (order.leaderId === user.id || (order.teamId && user.leaderTeamId === order.teamId)));
  const leaderCanView = isLeader && snap && ['pending_review', 'credited', 'completed', 'reversed'].includes(order.status) && order.leaderId === user.id;
  if (leaderCanView) {
    return userOrderView(order, user, {
      roleLabel: 'team', kind: 'team', orderTypeLabel: '团内订单', rewardLabel: '团长管理奖',
      rewardBeans: snap ? (snap.leaderAwardCents || 0) : 0
    });
  }
  throw forbidden('无权查看该订单');
}

async function listUserVouchers(ctx, user) {
  const orders = (await ctx.store.findBy('orders', 'buyerId', user.id))
    .filter(o => o.requiresVerify && ['paid', 'pending_review', 'credited'].includes(o.status));
  orders.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return orders.map(o => ({
    id: o.id, orderNo: o.orderNo, productId: o.productId, title: o.productTitle, platform: o.platform,
    payAmount: yuan(o.payAmountCents), status: o.status, statusLabel: STATUS_LABEL[o.status] || o.status,
    couponCode: o.couponCode, requiresVerify: true, createdAt: o.createdAt
  }));
}

async function listPromoterShareOrders(ctx, user) {
  if (!user.opened) throw forbidden('推客专享');
  const orders = (await ctx.store.findBy('orders', 'sharerId', user.id)).filter(o => o.buyerId !== user.id);
  orders.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return orders.map(o => {
    const snap = o.commissionSnapshot;
    return {
      id: o.id, orderNo: o.orderNo, kind: 'share', orderTypeLabel: '分享单', title: o.productTitle, platform: o.platform,
      payAmount: yuan(o.payAmountCents), status: o.status, statusLabel: STATUS_LABEL[o.status] || o.status,
      createdAt: o.createdAt,
      shareBeans: snap ? (snap.sharerCommissionCents || 0) : 0,
      shareYuan: yuan(snap ? (snap.sharerCommissionCents || 0) : 0),
      buyerNicknameMask: '用户***'
    };
  });
}

/* ---------- 渠道回调与订单同步（独立密钥验签、来源白名单、TTL 幂等、乱序补处理、审计与死信） ---------- */
function parseWebhookIntField(input, fieldName, label, min, max) {
  if (fieldName === undefined || fieldName === null || fieldName === '') return undefined;
  const raw = input[fieldName];
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw badRequest(`回调字段 ${label} 不合法`);
  return n;
}

async function auditWebhook(ctx, info) {
  try {
    await audit(ctx.store, {
      action: 'channel_webhook', module: 'orders',
      actor: { type: 'system', id: 'webhook', name: '渠道回调', role: 'system' },
      target: info.orderId || info.upstreamOrderId || null,
      detail: { channelKey: info.channelKey, eventType: info.eventType, status: info.status, action: info.action, orderId: info.orderId || null },
      ip: info.ip || null, requestId: null
    });
  } catch {}
}

async function deferChannelEvent(store, channelKey, upstreamOrderId, input, eventType, status, now) {
  const eventKey = `${channelKey}:${upstreamOrderId}:${eventType}:${status}`;
  const id = 'wp_' + crypto.createHash('sha256').update(eventKey).digest('hex').slice(0, 40);
  try {
    await store.transaction(async (tx) => {
      await tx.insert('webhook_pending', id, {
        channelKey, upstreamOrderId, eventType, status, input,
        reason: input.reason || null, createdAt: now, expiresAt: now + 7 * 86400000
      });
    });
  } catch (e) {
    if (e.code !== 'CONFLICT') throw e;
  }
  return { ok: true, queued: true, deferred: true };
}

/**
 * 回调乱序兜底：先到的核销/退款/结算事件进入 webhook_pending，待订单创建或收货后按时间顺序补处理。
 */
async function replayPendingEvents(ctx, channelKey, upstreamOrderId) {
  const { store } = ctx;
  const pendingAll = await store.findBy('webhook_pending', 'orderEvents', [channelKey, upstreamOrderId]);
  if (!pendingAll.length) return { replayed: 0 };
  const pending = pendingAll.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  const systemActor = { type: 'system', id: 'webhook', name: '渠道回调', role: 'system' };
  let replayed = 0;
  for (const p of pending) {
    const order = (await store.findBy('orders', 'channelOrder', [channelKey, upstreamOrderId]))[0];
    if (!order) break;
    try {
      const input = p.input || {};
      if (p.eventType === 'order_receipt') {
        if (['pending_review', 'credited', 'completed'].includes(order.status)) {
          await store.remove('webhook_pending', p.id); replayed += 1;
        } else if (order.status === 'paid') {
          await confirmReceipt(ctx, null, order.id, { verify: true, actor: systemActor }, {});
          await store.remove('webhook_pending', p.id); replayed += 1;
        } else {
          await store.remove('webhook_pending', p.id); replayed += 1; // 已退款/冲正终态，忽略迟到核销
        }
      } else if (p.eventType === 'order_refund') {
        if (['paid', 'pending_review', 'credited', 'completed'].includes(order.status)) {
          await refundOrder(ctx, { orderId: order.id, actor: systemActor, allowAny: true, reason: String(input.reason || '渠道退款回调').slice(0, 200) }, {});
        }
        await store.remove('webhook_pending', p.id); replayed += 1;
      } else if (p.eventType === 'order_settle') {
        if (order.status === 'pending_review') {
          const sr = await settleOrderInternal(ctx, order.id, {
            force: true, actor: systemActor, nowMs: Date.now(), channelReceived: true,
            channelReceivedCents: order.netCCents || 0, channelSettleRef: `webhook_replay:${channelKey}:${upstreamOrderId}`
          });
          if (sr && sr.ok) { await store.remove('webhook_pending', p.id); replayed += 1; }
          // 入账失败时保留待处理记录，等待补偿/人工处理后再次触发
        } else if (['credited', 'completed', 'refunded', 'reversed'].includes(order.status)) {
          await store.remove('webhook_pending', p.id); replayed += 1;
        }
        // paid 状态保留待收货后再结算
      } else {
        await store.remove('webhook_pending', p.id); replayed += 1;
      }
    } catch (e) {
      // 保留待下次事件触发重试；写入告警便于排查
      try {
        await store.transaction(async (tx) => {
          await createAlert(tx, { level: 'warn', title: '回调乱序补处理失败', detail: `${channelKey}/${upstreamOrderId} ${p.eventType}: ${e.message}`, refId: order.id });
        });
      } catch {}
    }
  }
  return { replayed };
}

async function processChannelWebhook(ctx, channelKey, rawBody, headers, input, ip = null) {
  const { store, config } = ctx;
  const def = await resolveChannelDef(store, channelKey);
  if (!def) throw notFound('渠道不存在');
  const channel = await store.get('channels', channelKey);
  if (!channel) throw forbidden('渠道未配置，拒绝回调');
  const allowedStatus = channel.status === 'connected' || (!config.isProd && channel.env === 'sandbox');
  if (!allowedStatus) throw forbidden('渠道未接入或已停用，拒绝回调');
  // 来源 IP 白名单（全局或渠道级配置，均非空时同时满足）
  const allowList = config.webhookIpAllowlist || [];
  if (allowList.length && !allowList.includes(ip)) throw forbidden('回调来源 IP 不在白名单');
  const channelIps = channel.config && Array.isArray(channel.config.allowedIps) ? channel.config.allowedIps : [];
  if (channelIps.length && !channelIps.includes(ip)) throw forbidden('回调来源 IP 不在渠道白名单');
  // 回调字段映射可按联盟配置（默认字段兼容）
  const wcfg = channel.webhookConfig || {};
  const pick = (key, defName) => {
    const name = wcfg[key] || defName;
    return input[name];
  };
  const hdr = (key, defName) => headers[String(wcfg[key] || defName).toLowerCase()];
  const ts = Number(hdr('timestampHeader', 'x-timestamp') || input.timestamp);
  const nonce = String(hdr('nonceHeader', 'x-nonce') || input.nonce || '');
  const sign = String(hdr('signHeader', 'x-signature') || input.sign || '');
  if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > config.session.signWindowMs) throw badRequest('回调时间戳超出允许窗口');
  if (!nonce || nonce.length < 6 || nonce.length > 120) throw badRequest('回调缺少 nonce');
  // 独立渠道密钥：生产环境必须配置渠道级回调密钥；开发/测试未配置时回退全局密钥
  let secret;
  if (channel.webhookSecretEnc) {
    try { secret = decryptField(channel.webhookSecretEnc, config.fieldKey); } catch { throw forbidden('渠道回调密钥不可用'); }
  } else if (config.isProd) {
    throw forbidden('生产环境渠道未配置独立回调密钥，拒绝回调');
  } else {
    secret = config.webhookSecret;
  }
  const raw = typeof rawBody === 'string' ? rawBody : JSON.stringify(input);
  const expectWithRaw = hmacHex(secret, `${ts}\n${nonce}\n${raw}`);
  const expectWithBody = hmacHex(secret, `${ts}\n${nonce}\n${JSON.stringify(input)}`);
  if (!timingSafeEqualStr(sign, expectWithRaw) && !timingSafeEqualStr(sign, expectWithBody)) throw forbidden('回调验签失败');
  const eventType = String(pick('eventField', 'eventType') || '');
  const upstreamOrderId = String(pick('orderIdField', 'upstreamOrderId') || '');
  const ALLOWED_EVENTS = ['order_paid', 'order_create', 'order_receipt', 'order_refund', 'order_settle'];
  if (!ALLOWED_EVENTS.includes(eventType)) throw badRequest('不支持的渠道事件类型');
  if (!/^[A-Za-z0-9_.:\-]{1,80}$/.test(upstreamOrderId)) throw badRequest('上游订单号格式不合法');
  const status = String(pick('statusField', 'status') || eventType).slice(0, 40);
  const clickToken = String(pick('clickTokenField', 'clickToken') || '');
  const productId = String(pick('productIdField', 'productId') || '');
  // 金额 / 费率字段边界校验（防止被篡改的负数或超大值污染分润）
  const grossField = wcfg.grossField || 'cGrossCents';
  const feeField = wcfg.feeField || 'feeRateBps';
  const otherField = wcfg.otherField || 'otherDeductCents';
  const netField = wcfg.netField || 'netCCents';
  const cbGross = parseWebhookIntField(input, grossField, 'cGrossCents', 0, 100000000);
  const cbFee = parseWebhookIntField(input, feeField, 'feeRateBps', 0, 10000);
  const cbOther = parseWebhookIntField(input, otherField, 'otherDeductCents', 0, 100000000);
  const cbNet = parseWebhookIntField(input, netField, 'netCCents', 0, 100000000);
  if (cbGross !== undefined && cbOther !== undefined && cbOther > cbGross) throw badRequest('其他扣款超过 C_gross');
  if (cbNet !== undefined && cbGross !== undefined) {
    const maxNet = Math.floor((cbGross * (10000 - (cbFee || 0))) / 10000);
    if (cbNet > maxNet + 1) throw badRequest('净佣金超过合理上限');
  }
  const nowTs = Date.now();
  // 重放保护：渠道+nonce 唯一，TTL 自动清理
  try {
    await store.transaction(async (tx) => {
      await tx.insert('nonces', `wh:${channelKey}:${nonce}`, { scope: 'webhook', channelKey, nonce, expiresAt: nowTs + config.session.signWindowMs * 2, createdAt: nowTs });
    });
  } catch (e) {
    if (e.code === 'CONFLICT') return { ok: true, duplicate: true };
    throw e;
  }
  // 事件幂等：渠道 + 上游订单号 + 事件类型 + 状态（联合唯一，保留 7 天）
  const eventKey = `${channelKey}:${upstreamOrderId}:${eventType}:${status}`;
  const eventId = 'wt_' + crypto.createHash('sha256').update(eventKey).digest('hex').slice(0, 40);
  try {
    await store.transaction(async (tx) => {
      await tx.insert('webhook_events', eventId, { eventKey, channelKey, upstreamOrderId, eventType, status, expiresAt: nowTs + 7 * 86400000, createdAt: nowTs });
    });
  } catch (e) {
    if (e.code === 'CONFLICT') return { ok: true, duplicate: true };
    throw e;
  }
  const systemActor = { type: 'system', id: 'webhook', name: '渠道回调', role: 'system' };
  try {
    const existing = (await store.findBy('orders', 'channelOrder', [channelKey, upstreamOrderId]))[0];
    if (existing) {
      // 终态订单：迟到的支付/核销/结算回调忽略，避免状态回退与无效告警
      if (['refunded', 'reversed'].includes(existing.status) && eventType !== 'order_refund') {
        await auditWebhook(ctx, { channelKey, upstreamOrderId, eventType, status, action: 'ignored_final_state', orderId: existing.id, ip });
        return { ok: true, action: 'ignored', reason: 'FINAL_STATE' };
      }
      if (eventType === 'order_refund') {
        await refundOrder(ctx, { orderId: existing.id, actor: systemActor, allowAny: true, reason: String(input.reason || '渠道退款回调').slice(0, 200) }, {});
        await auditWebhook(ctx, { channelKey, upstreamOrderId, eventType, status, action: 'refund', orderId: existing.id, ip });
        return { ok: true, action: 'refunded', orderId: existing.id };
      }
      if (eventType === 'order_receipt') {
        if (existing.status === 'paid' || ['pending_review', 'credited', 'completed'].includes(existing.status)) {
          await confirmReceipt(ctx, null, existing.id, { verify: true, actor: systemActor }, {});
          await replayPendingEvents(ctx, channelKey, upstreamOrderId);
        }
        await auditWebhook(ctx, { channelKey, upstreamOrderId, eventType, status, action: 'receipt', orderId: existing.id, ip });
        return { ok: true, action: 'receipt', orderId: existing.id };
      }
      if (eventType === 'order_settle') {
        if (existing.status === 'pending_review') {
          const sr = await settleOrderInternal(ctx, existing.id, {
            force: true, actor: systemActor, nowMs: Date.now(), channelReceived: true,
            channelReceivedCents: existing.netCCents || 0, channelSettleRef: `webhook:${channelKey}:${status || 'settled'}`
          });
          if (!sr || !sr.ok) {
            await deferChannelEvent(store, channelKey, upstreamOrderId, input, eventType, status, nowTs);
            await auditWebhook(ctx, { channelKey, upstreamOrderId, eventType, status, action: 'deferred_settle_failed', orderId: existing.id, ip });
            return { ok: true, queued: true, deferred: true };
          }
          await replayPendingEvents(ctx, channelKey, upstreamOrderId);
        } else if (existing.status === 'paid') {
          await deferChannelEvent(store, channelKey, upstreamOrderId, input, eventType, status, nowTs);
          await auditWebhook(ctx, { channelKey, upstreamOrderId, eventType, status, action: 'deferred_settle', orderId: existing.id, ip });
          return { ok: true, queued: true, deferred: true };
        }
        await auditWebhook(ctx, { channelKey, upstreamOrderId, eventType, status, action: 'settle', orderId: existing.id, ip });
        return { ok: true, action: 'settle', orderId: existing.id };
      }
      if (eventType === 'order_paid' || eventType === 'order_create') {
        if (existing.status === STATUS.PAID) {
          const patch = { upstreamStatus: status, updatedAt: Date.now() };
          if (cbGross !== undefined) patch.cGrossCents = cbGross;
          if (cbFee !== undefined) patch.feeRateBps = cbFee;
          if (cbOther !== undefined) patch.otherDeductCents = cbOther;
          if (cbNet !== undefined) patch.netCCents = cbNet;
          await store.update('orders', existing.id, patch);
        }
        await auditWebhook(ctx, { channelKey, upstreamOrderId, eventType, status, action: 'paid_update', orderId: existing.id, ip });
        return { ok: true, action: 'updated', orderId: existing.id };
      }
      return { ok: true, action: 'updated', orderId: existing.id };
    }
    if (eventType === 'order_paid' || eventType === 'order_create') {
      const click = clickToken ? await store.get('click_logs', clickToken) : null;
      if (!click || !click.userId) {
        await store.transaction(async (tx) => {
          await createDeadLetter(tx, { queue: 'webhook_order_sync', refId: upstreamOrderId, payload: input, error: 'ATTRIBUTION_MISSING' });
          await createAlert(tx, { level: 'warn', title: '订单归因缺失进入异常队列', detail: `${channelKey}/${upstreamOrderId}`, refId: upstreamOrderId });
        });
        await auditWebhook(ctx, { channelKey, upstreamOrderId, eventType, status, action: 'queued_attribution_missing', ip });
        return { ok: true, queued: true, reason: 'ATTRIBUTION_MISSING' };
      }
      const pid = productId || click.productId || '';
      const buyer = await store.get('users', click.userId);
      const product = await store.get('products', pid);
      if (!buyer || !product) {
        await store.transaction(async (tx) => createDeadLetter(tx, { queue: 'webhook_order_sync', refId: upstreamOrderId, payload: input, error: 'PRODUCT_OR_USER_MISSING' }));
        await auditWebhook(ctx, { channelKey, upstreamOrderId, eventType, status, action: 'queued_product_missing', ip });
        return { ok: true, queued: true, reason: 'PRODUCT_OR_USER_MISSING' };
      }
      const reqId = 'wh_' + crypto.createHash('sha256').update(`${channelKey}:${upstreamOrderId}`).digest('hex').slice(0, 32);
      const res = await placeOrder(ctx, buyer, { productId: pid, clickToken, requestId: reqId }, {}, { internal: true });
      const created = await store.get('orders', res.orderId);
      if (created) {
        const patch = { upstreamOrderId, upstreamStatus: status, updatedAt: Date.now() };
        if (cbGross !== undefined) patch.cGrossCents = cbGross;
        if (cbFee !== undefined) patch.feeRateBps = cbFee;
        if (cbOther !== undefined) patch.otherDeductCents = cbOther;
        if (cbNet !== undefined) patch.netCCents = cbNet;
        await store.update('orders', created.id, patch);
        await replayPendingEvents(ctx, channelKey, upstreamOrderId);
      }
      await auditWebhook(ctx, { channelKey, upstreamOrderId, eventType, status, action: 'created', orderId: res.orderId, ip });
      return { ok: true, action: 'created', orderId: res.orderId };
    }
    // 乱序回调：订单尚未创建时先落待处理队列，待订单创建后按时间顺序补处理
    const deferred = await deferChannelEvent(store, channelKey, upstreamOrderId, input, eventType, status, nowTs);
    await auditWebhook(ctx, { channelKey, upstreamOrderId, eventType, status, action: 'deferred_no_order', ip });
    return deferred;
  } catch (e) {
    await store.transaction(async (tx) => {
      // 处理失败时释放事件幂等占位，允许渠道重试（nonce 仍保留防重放）
      await tx.remove('webhook_events', eventId);
      await createDeadLetter(tx, { queue: 'webhook_order_sync', refId: upstreamOrderId, payload: input, error: e.message });
      await createAlert(tx, { level: 'error', title: '渠道回调处理失败', detail: `${channelKey}/${upstreamOrderId}: ${e.message}`, refId: upstreamOrderId });
    });
    return { ok: false, queued: true, error: e.message };
  }
}

async function listAdminOrders(ctx, query = {}) {
  const page = Math.max(1, Number(query.page) || 1);
  const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 20));
  const where = {};
  if (query.status) where.status = String(query.status).slice(0, 30);
  if (query.channelKey) where.channelKey = String(query.channelKey).slice(0, 30);
  if (query.orderType) where.orderType = String(query.orderType).slice(0, 20);
  const keyword = String(query.keyword || '').trim().slice(0, 80);
  const res = await ctx.store.query('orders', {
    where,
    search: keyword ? { keyword, fields: ['id', 'orderNo', 'upstreamOrderId', 'buyerId', 'productTitle'] } : undefined,
    orderBy: 'createdAt', orderDir: 'desc', limit: pageSize, offset: (page - 1) * pageSize
  });
  return { total: res.total, page, pageSize, items: res.items.map(adminOrderView) };
}

module.exports = {
  timelineEntry, createDeadLetter, createAlert, computeNetC, placeOrder, confirmReceipt,
  settleOrderInternal, settleDueOrders, adminSettleOrder, adminConfirmChannelReceipt, refundOrder, userOrderView,
  adminOrderView, listUserOrders, getUserOrder, listPromoterShareOrders, listUserVouchers, processChannelWebhook, replayPendingEvents,
  listAdminOrders
};
