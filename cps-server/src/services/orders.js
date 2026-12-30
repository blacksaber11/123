'use strict';

const crypto = require('node:crypto');
const { badRequest, forbidden, notFound, conflict, newId, yuan, nowMs, assert, startOfDayMs } = require('../util');
const { STATUS, STATUS_LABEL, assertTransition, refundable, isFinal, SCENE_SETTLE_DAYS } = require('../domain/orders');
const { computeCommission } = require('../domain/commission');
const rebateRules = require('../domain/rebateRules');
const { findChannelDef, resolveChannelDef, displayPlatform, isPublicChannelBlocked } = require('../domain/channels');
const { hmacHex, timingSafeEqualStr, decryptField } = require('../security/crypto');
const { getCommissionConfig, getSystemParams, audit, getRiskRules } = require('./config');
const { resolveTeamContext, notify, evaluatePromoterUpgrade } = require('./promoters');
const { ensureAccounts, creditCommissions, reverseOrderCommissions, insertBeanFlow, insertCashFlow, refreshPendingBeans, isOfflineSettlementRole } = require('./finance');

function timelineEntry(status, label, at, note) {
  return { status, label: label || STATUS_LABEL[status] || status, at: at || Date.now(), note: note || null };
}

/** 售后期天数：商品单独配置 > 场景配置（外卖默认 7 天，可在系统参数 settleAfterDaysByScene 覆盖）> 全局配置 > 15 天 */
function resolveSettleAfterDays(scene, sysParams) {
  const byScene = sysParams && sysParams.settleAfterDaysByScene;
  const custom = byScene && Number(byScene[scene]);
  if (Number.isFinite(custom) && custom > 0) return custom;
  if (SCENE_SETTLE_DAYS[scene]) return SCENE_SETTLE_DAYS[scene];
  return (sysParams && Number(sysParams.afterSaleDays)) || 15;
}

function orderProductImage(p) {
  if (!p) return '';
  return String(p.imageUrl || (Array.isArray(p.images) && p.images[0]) || '').trim();
}

function orderProductActivityId(p) {
  if (!p) return '';
  const spu = String(p.spuKey || '');
  return String(
    p.activityId ||
    (p.actId ? `jutuike_${p.actId}` : '') ||
    (spu.startsWith('ACT-') ? spu.slice(4) : '') ||
    (String(p.id || '').startsWith('jutuike_') ? p.id : '')
  ).trim();
}

function makeOrderNo(now) {
  const d = new Date(now);
  const p = n => String(n).padStart(2, '0');
  return `CPS${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${String(now % 100000).padStart(5, '0')}${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
}

async function createDeadLetter(storeOrTx, { queue, refId, payload, error, channelKey }) {
  await storeOrTx.insert('dead_letters', newId('dlq'), {
    queue, channelKey: channelKey || null, refId: refId || null, payload: payload || null, error: String(error || '').slice(0, 500),
    retries: 0, status: 'pending', nextRetryAt: Date.now() + 60 * 1000, createdAt: Date.now(), updatedAt: Date.now()
  });
}

async function createAlert(storeOrTx, { level = 'warn', title, detail, refId }) {
  await storeOrTx.insert('alerts', newId('alt'), { level, title, detail: detail || '', refId: refId || null, status: 'open', createdAt: Date.now() });
}

/** 同一订单同一队列如已有未解决死信则复用，避免定时入账失败时每轮重复堆积死信 */
async function ensureDeadLetterOnce(storeOrTx, { queue, refId, payload, error }) {
  try {
    const list = (await storeOrTx.list('dead_letters', d => d && d.refId === refId)) || [];
    const existing = list.find(d => d && d.queue === queue && ['pending', 'retrying'].includes(d.status));
    if (existing) return existing;
  } catch (e) { /* 查询失败按新建处理 */ }
  await createDeadLetter(storeOrTx, { queue, refId, payload, error });
  return null;
}

/** 同一订单同标题如已有未处理告警则复用，避免重复告警刷屏 */
async function ensureAlertOnce(storeOrTx, { level = 'warn', title, detail, refId }) {
  try {
    const list = (await storeOrTx.list('alerts', a => a && a.refId === refId)) || [];
    if (list.some(a => a && a.status === 'open' && a.title === title)) return;
  } catch (e) { /* 查询失败按新建处理 */ }
  await createAlert(storeOrTx, { level, title, detail, refId });
}

function fmtDateCn(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '';
  const d = new Date(n + 8 * 3600000);
  const p = v => String(v).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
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
  let result;
  try {
    result = await store.transaction(async (tx) => {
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
      if (!product || (product.status !== 'active' && !opts.allowInactiveProduct) || (!opts.internal && isPublicChannelBlocked(product.channelKey))) throw notFound('商品不存在或已下架');
      if (product.pending) throw badRequest('该平台待接入，不支持下单');
      const sysParams = await getSystemParams(tx);
      const attributionWindowMs = (sysParams.attributionWindowDays || 15) * 86400000;
      const click = await tx.get('click_logs', clickToken);
      if (!click) throw badRequest('归因点击记录不存在或已过期');
      if (click.userId !== buyer.id) throw forbidden('归因点击与下单用户不一致');
      if (Date.now() - click.createdAt > attributionWindowMs) throw badRequest('归因窗口已过期，请重新进入商品页');
      if (click.productId !== product.id) throw badRequest('归因商品与下单商品不一致');
      // 直连商品（如京东）直连转链不可用时回退聚推客聚合转链：点击归属聚推客、订单由聚推客回传，
      // 属正常兜底链路，允许内部订单同步按聚推客渠道建单；其余跨渠道点击仍严格拦截。
      const clickChannelKey = String(click.channelKey || '');
      const productChannelKey = String(product.channelKey || '');
      const jutuikeFallback = !!opts.internal && clickChannelKey === 'jutuike'
        && !!productChannelKey && clickChannelKey !== productChannelKey
        && click.source === 'jutuike_ecommerce';
      // 渠道隔离：点击记录所属渠道必须与商品渠道一致，禁止跨渠道归因下单
      if (clickChannelKey && productChannelKey && clickChannelKey !== productChannelKey && !jutuikeFallback) {
        throw badRequest('归因点击与商品所属渠道不一致，请重新进入商品页');
      }
      const channel = await tx.get('channels', jutuikeFallback ? 'jutuike' : product.channelKey);
      if (!channel || channel.status !== 'connected') throw badRequest('该平台待接入，不支持下单');
      if (channel.guideOnly) throw badRequest('该场景仅导购，不支持返现与下单');
      const promotersSvc = require('./promoters');
      const activeInviterRel = await promotersSvc.getActiveInviteRelation(tx, buyer.id, Date.now());
      let sharer = null;
      // 点击他人分享链接：推客佣金归对应分享人（优先于绑定上游）
      if (click.promoterId && click.promoterId !== buyer.id) sharer = await tx.get('users', click.promoterId);
      // 其余情况（含已开通推客自主打开商品/点击自己的专属链接，点击记录的 promoterId 为本人）：
      // 回退到当前有效（15 天内）的绑定上游，由绑定上游获得分享佣金；无有效绑定时按自购处理
      if (!sharer && activeInviterRel && activeInviterRel.inviterId && activeInviterRel.inviterId !== buyer.id) {
        sharer = await tx.get('users', activeInviterRel.inviterId);
      }
      const teamCtx = await resolveTeamContext(tx, buyer, sharer && sharer.id !== buyer.id ? sharer : null, Date.now());
      const cfg = await getCommissionConfig(tx);
      const net = computeNetC(product, channel);
      if (channel.type === 'aggregator' && product.forceAggregatorNetC) net.netCCents = product.netCCents;
      const now = Date.now();
      const afterSaleDays = product.afterSaleDays || resolveSettleAfterDays(product.scene, sysParams);
      const orderId = newId('ord');
      const upstreamOrderId = `UP${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
      const def = findChannelDef(channel.key) || { type: channel.type, shortName: channel.shortName || channel.name || product.platform };
      const isMemberOrLeader = (u, teamId) => !!u && !!teamId && (u.isLeader && u.leaderTeamId === teamId || (!u.isLeader && u.teamId === teamId && teamCtx && teamCtx.id === teamId));
      const rolesSvc = require('./roles');
      const roleCtx = await rolesSvc.buildOrderRoleContext(tx, {
        buyer, sharer: sharer && sharer.id !== buyer.id ? sharer : null,
        product, scene: product.scene, now
      });
      // 本地生活订单命中城市代理时，若买家尚未归属代理则绑定到该城市唯一代理（只隶属一个代理）
      if (roleCtx.regional && buyer && !buyer.regionAgentId && buyer.role !== 'employee' && !buyer.isEmployee
        && !buyer.regionAgentExempt && !buyer.noUpstream && !buyer.upstreamExempt) {
        try {
          await tx.update('users', buyer.id, {
            regionAgentId: roleCtx.regional.agentId, regionAgentCity: roleCtx.regional.cityName, regionAgentAssignedAt: now, updatedAt: now
          }, { expectedVersion: buyer._v });
        } catch (e) {}
      }
      const empOwner = (roleCtx.employee && (roleCtx.employee.buyer || roleCtx.employee.sharer)) || null;
      // 不返利场景：电影票 / 软件会员 / 大牌在线点单 / 打车加油 / 快递寄件等（外卖团购优惠券下单正常返利）
      let clickActivity = null;
      if (click.activityId) clickActivity = await tx.get('activities', click.activityId).catch(() => null);
      const exclusion = rebateRules.detectRebateExclusion({
        scene: product.scene, title: product.title, platform: product.platform,
        clickActivity
      });
      const attribution = {
        clickToken, slotId: click.slotId, promoterId: click.promoterId || null,
        rebateExcluded: !!exclusion.excluded, rebateExcludeReason: exclusion.reason || null, rebateExcludeLabel: exclusion.label || '',
        buyerId: buyer.id, buyerLevel: buyer.level || 1, buyerOpened: !!buyer.opened,
        buyerRole: roleCtx.buyerRole,
        buyerIsMember: !!(teamCtx && buyer.teamId === teamCtx.id && !buyer.isLeader),
        buyerIsLeaderOfTeam: !!(teamCtx && buyer.isLeader && buyer.leaderTeamId === teamCtx.id),
        sharerId: sharer ? sharer.id : null,
        sharerLevel: sharer ? (sharer.level || 1) : null,
        sharerOpened: sharer ? !!sharer.opened : false,
        sharerRole: roleCtx.sharerRole,
        sharerIsMember: !!(sharer && teamCtx && sharer.teamId === teamCtx.id && !sharer.isLeader),
        sharerIsLeaderOfTeam: !!(sharer && teamCtx && sharer.isLeader && sharer.leaderTeamId === teamCtx.id),
        team: teamCtx ? { id: teamCtx.id, leaderId: teamCtx.leaderId, leaderLevel: teamCtx.leaderLevel, leaderQualified: teamCtx.leaderQualified, leaderFrozen: teamCtx.leaderFrozen } : null,
        productCity: roleCtx.productCity || null,
        isLocalLife: !!roleCtx.isLocalLife,
        regional: roleCtx.regional || null,
        employee: roleCtx.employee || null,
        configSnapshot: {
          version: cfg.version || 1,
          rSelf: { ...cfg.rSelf }, rSelfTeam: { ...cfg.rSelfTeam },
          rShareNormal: { ...cfg.rShareNormal }, rShareTeam: { ...cfg.rShareTeam }, rShare: { ...cfg.rShareNormal },
          rLeader: cfg.rLeader, capNormalBps: cfg.capNormalBps, capTeamBps: cfg.capTeamBps,
          rRegional: cfg.rRegional, rEmployeeOrder: cfg.rEmployeeOrder, rEmployeeExpand: cfg.rEmployeeExpand,
          rRoleShare: cfg.rRoleShare, capRegionalBps: cfg.capRegionalBps,
          leaderSystemEnabled: cfg.leaderSystemEnabled, activityRateBps: cfg.activityRateBps
        },
        buyerOverride: activeCommissionOverride(buyer, now),
        sharerOverride: activeCommissionOverride(sharer, now)
      };
      const order = await tx.insert('orders', orderId, {
        orderNo: makeOrderNo(now), upstreamOrderId, channelKey: channel.key, channelType: channel.type,
        userId: buyer.id, buyerId: buyer.id, sharerId: sharer && sharer.id !== buyer.id ? sharer.id : null,
        teamId: teamCtx ? teamCtx.id : null, orderType: 'normal',
        productCity: roleCtx.productCity || null, isLocalLife: !!roleCtx.isLocalLife,
        regionalAgentId: roleCtx.regional ? roleCtx.regional.agentUserId : null,
        regionalCityCode: roleCtx.regional ? roleCtx.regional.cityCode : null,
        employeeId: roleCtx.employeeId || null,
        employeeOwnerType: empOwner ? empOwner.ownerType : null,
        employeeOwnerId: empOwner ? empOwner.orgId : null,
        employeeOwnerUserId: empOwner ? empOwner.ownerId : null,
        productId: product.id, productTitle: product.title, platform: displayPlatform(def, product.platform),
        platformRaw: product.platform,
        productImage: orderProductImage(product),
        activityId: orderProductActivityId(product) || null,
        scene: product.scene, payAmountCents: product.priceCents, couponCents: product.couponCents || 0,
        savedCents: Math.max(0, (product.origPriceCents || product.priceCents) - product.priceCents),
        cGrossCents: net.cGrossCents, feeRateBps: net.feeRateBps, otherDeductCents: net.otherDeductCents, netCCents: net.netCCents,
        // 佣金来源：下单初始值来自商品页预估（estimated），渠道订单回传/同步带真实佣金后改为 actual
        commissionSource: 'estimated',
        status: STATUS.PAID, upstreamStatus: 'PAID',
        rebateExcluded: !!exclusion.excluded, rebateExcludeReason: exclusion.reason || null, rebateExcludeLabel: exclusion.label || '',
        requiresVerify: !!product.groupbuy, couponCode: product.groupbuy ? `GB${crypto.randomBytes(5).toString('hex').toUpperCase()}` : null,
        clickToken, slotId: click.slotId, attribution,
        commissionSnapshot: null, creditedBeans: 0, settleAfterDays: afterSaleDays, settleAt: null,
        channelReceivedAt: null, channelReceivedCents: null, channelSettleRef: null,
        receivedAt: null, verifiedAt: null, creditedAt: null, refundedAt: null, refundReason: null,
        partialRefundedCents: 0, refundCount: 0, riskFlag: null,
        timeline: [timelineEntry(STATUS.PAID, product.groupbuy ? '已购买 · 待核销' : '已付款 / 已下单', now)],
        createdAt: now, updatedAt: now
      });
      // 下级在本平台下单：刷新上下级绑定有效期（15 天内再下单继续续期），未下单超期由定时任务自动解绑
      await promotersSvc.touchInviteRelationOnOrder(tx, buyer.id, now);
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
      const response = {
        order: userOrderView(order, buyer), orderId: order.id, orderNo: order.orderNo,
        message: order.requiresVerify ? '下单成功，请到店核销' : '下单成功，等待渠道确认后进入售后期'
      };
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
  try {
    if (result && result.orderId) {
      const ord = await store.get('orders', result.orderId);
      if (ord) await require('./claims').syncOrder(ctx, ord);
    }
  } catch (e) { /* 领券状态回写失败不影响下单结果 */ }
  return result;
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
    buyer: { id: b.buyerId, level: b.buyerLevel, opened: b.buyerOpened, frozen: false, isTeamMember: b.buyerIsMember, isLeaderOfTeam: b.buyerIsLeaderOfTeam, override: b.buyerOverride || null, role: b.buyerRole || undefined },
    sharer: b.sharerId ? { id: b.sharerId, level: b.sharerLevel, opened: b.sharerOpened, frozen: false, isTeamMember: b.sharerIsMember, isLeaderOfTeam: b.sharerIsLeaderOfTeam, override: b.sharerOverride || null, role: b.sharerRole || undefined } : null,
    team: b.team ? { ...b.team } : null,
    employee: b.employee || null,
    regional: b.regional || null,
    rebateExcluded: !!(order.rebateExcluded || b.rebateExcluded),
    rebateExcludeReason: order.rebateExcludeReason || b.rebateExcludeReason || null,
    rebateExcludeLabel: order.rebateExcludeLabel || b.rebateExcludeLabel || ''
  };
}

function normalizeCommissionFields(order, fields = {}) {
  const pickInt = (v) => {
    if (v === undefined || v === null || v === '') return undefined;
    const n = Number(v);
    return Number.isInteger(n) && n >= 0 ? n : undefined;
  };
  const fGross = pickInt(fields.cGrossCents);
  const fFee = pickInt(fields.feeRateBps);
  const fOther = pickInt(fields.otherDeductCents);
  const fNet = pickInt(fields.netCCents);
  if (fGross === undefined && fFee === undefined && fOther === undefined && fNet === undefined) return null;
  const cGrossCents = fGross !== undefined ? fGross : (order.cGrossCents != null ? order.cGrossCents : (order.netCCents || 0));
  const feeRateBps = fFee !== undefined ? fFee : (order.feeRateBps || 0);
  const otherDeductCents = fOther !== undefined ? fOther : (order.otherDeductCents || 0);
  const computedNet = Math.max(0, Math.floor((cGrossCents * (10000 - feeRateBps)) / 10000) - otherDeductCents);
  const changedBase = fGross !== undefined || fFee !== undefined || fOther !== undefined;
  const netCCents = fNet !== undefined ? fNet : (changedBase ? computedNet : (order.netCCents != null ? order.netCCents : computedNet));
  return { cGrossCents, feeRateBps, otherDeductCents, netCCents };
}

/**
 * 渠道实际佣金回写：以渠道订单同步 / 回调带回的真实佣金作为分润与金豆计算基数。
 * - paid：更新订单佣金字段，确认收货时按实际佣金生成快照
 * - pending_review（尚未入账）：按新净佣金重算分润快照并刷新待结算金豆，旧快照留档
 * - credited/completed：已发金豆不回改，仅在渠道实际佣金与已入账基数不一致时告警
 */
async function applyActualCommission(ctx, orderId, fields = {}, opts = {}) {
  const { store } = ctx;
  const now = opts.nowMs || Date.now();
  return store.transaction(async (tx) => {
    const order = await tx.get('orders', orderId);
    if (!order) return { ok: false, reason: 'NOT_FOUND' };
    const next = normalizeCommissionFields(order, fields);
    if (!next) return { ok: true, changed: false, reason: 'NO_FIELDS' };
    const before = { cGrossCents: order.cGrossCents, feeRateBps: order.feeRateBps, otherDeductCents: order.otherDeductCents, netCCents: order.netCCents };
    const same = next.cGrossCents === before.cGrossCents && next.feeRateBps === before.feeRateBps &&
      next.otherDeductCents === before.otherDeductCents && next.netCCents === before.netCCents;
    if (same) return { ok: true, changed: false, netCCents: next.netCCents };
    const source = String(opts.source || 'channel').slice(0, 60);
    const ref = opts.ref ? String(opts.ref).slice(0, 120) : null;
    // 渠道真实佣金（actual）与按实付金额估算（estimated）严格区分：estimated 不改变最终入账依据
    const commissionSource = opts.estimated === true ? 'estimated' : 'actual';
    // 佣金预估/实际差异审计：首次收到渠道真实佣金时，与下单时的预估净佣金比对；差异过大记录告警并对商品降权
    let commissionDiff = null;
    let estimatedBase = null;
    if (commissionSource === 'actual') {
      const commAudit = require('./commissionAudit');
      estimatedBase = Number(order.commissionBaselineNetCCents != null ? order.commissionBaselineNetCCents : before.netCCents) || 0;
      commissionDiff = commAudit.evaluateCommissionDiff({ estimatedNetCents: estimatedBase, actualNetCents: next.netCCents });
      if (commissionDiff.level === 'severe' || commissionDiff.level === 'notice') {
        try {
          await createAlert(tx, {
            level: commissionDiff.severe ? 'error' : 'warn',
            title: commissionDiff.severe ? '佣金预估与实际差异过大' : '佣金预估与实际存在差异',
            detail: `${order.orderNo}: 预估净佣金 ${estimatedBase} 分，渠道实际 ${next.netCCents} 分，差额 ${commissionDiff.diffCents} 分（${Math.round(commissionDiff.ratio * 100)}%），来源 ${source}${ref ? ' / ' + ref : ''}`,
            refId: order.id
          });
        } catch (e) { /* 告警失败不阻断佣金回写 */ }
        try { await commAudit.flagProductCommissionRisk(tx, order.productId, commissionDiff); } catch (e) { /* 降权失败不阻断佣金回写 */ }
      }
    }
    let reviveZeroCompleted = false;
    if (['credited', 'completed', 'refunded', 'reversed'].includes(order.status)) {
      // 历史零佣金已完结订单（渠道延迟结算导致先按 0 佣金完结）：真实佣金回传后重新打开并按真实佣金核算/入账
      const canRevive = order.status === 'completed'
        && Number(order.creditedBeans || 0) === 0
        && Number(order.netCCents || 0) === 0
        && commissionSource === 'actual'
        && Number(next.netCCents) > 0;
      if (canRevive) {
        reviveZeroCompleted = true;
      } else {
        if (['credited', 'completed'].includes(order.status)) {
          const snapNet = order.commissionSnapshot ? order.commissionSnapshot.netCCents : order.netCCents;
          if (Number(next.netCCents) !== Number(snapNet)) {
            await createAlert(tx, {
              level: 'warn', title: '渠道实际佣金与已入账快照不一致',
              detail: `${order.orderNo}: 已入账基数 ${snapNet} 分，渠道实际 ${next.netCCents} 分（来源 ${source}${ref ? ' / ' + ref : ''}），差额 ${next.netCCents - Number(snapNet)} 分，需人工核对`,
              refId: order.id
            });
          }
        }
        return { ok: true, changed: false, ignored: 'FINAL_STATE', netCCents: next.netCCents };
      }
    }
    const nextOrder = { ...order, ...next };
    if ((order.status === STATUS.PENDING_REVIEW && order.commissionSnapshot) || reviveZeroCompleted) {
      const freshBuyer = await tx.get('users', order.buyerId);
      const freshSharer = order.sharerId ? await tx.get('users', order.sharerId) : null;
      const input = buildSnapshotInput(nextOrder);
      const isRiskBlocked = (u) => !!u && (u.riskStatus === 'frozen' || u.riskStatus === 'banned');
      if (isRiskBlocked(freshBuyer)) input.buyer.frozen = true;
      if (input.sharer && isRiskBlocked(freshSharer)) input.sharer.frozen = true;
      const calc = computeCommission(input);
      if (!calc.ok || calc.suspended) {
        await createAlert(tx, { level: 'error', title: '实际佣金回写后分润快照重算失败', detail: `${order.orderNo}: ${(calc.errors || [calc.reason]).join('; ')}`, refId: order.id });
        return { ok: false, reason: 'RECALC_FAILED', errors: calc.errors };
      }
      const snap = { ...calc.snapshot, commissionSource };
      const prevSnap = order.commissionSnapshot || {};
      const oldRoles = (prevSnap.roles || []).map(r => r.userId);
      const newRoles = (snap.roles || []).map(r => r.userId);
      const snapDoc = await tx.get('commission_snapshots', order.id);
      const revision = {
        netCCents: prevSnap.netCCents != null ? prevSnap.netCCents : Number(order.netCCents) || 0,
        chainTotalCents: prevSnap.chainTotalCents || 0,
        roles: prevSnap.roles || [], revisedAt: now, source, ref
      };
      const snapPatch = {
        ...snap, orderId: order.id, orderNo: order.orderNo, upstreamOrderId: order.upstreamOrderId,
        channelKey: order.channelKey, channelType: order.channelType,
        cGrossCents: next.cGrossCents, feeRateBps: next.feeRateBps, otherDeductCents: next.otherDeductCents,
        netCCents: next.netCCents, commissionSource, configVersion: order.attribution.configSnapshot.version,
        revisions: [...((snapDoc && snapDoc.revisions) || []), revision], updatedAt: now
      };
      if (snapDoc) await tx.update('commission_snapshots', order.id, snapPatch, { expectedVersion: snapDoc._v });
      else await tx.insert('commission_snapshots', order.id, { ...snapPatch, createdAt: now });
      const updated = await tx.update('orders', order.id, {
        ...next,
        ...(reviveZeroCompleted ? { status: STATUS.PENDING_REVIEW } : {}),
        orderType: snap.orderType, teamId: snap.teamId || null, leaderId: snap.leaderId || null,
        commissionSnapshot: snap, configVersion: snap.configVersion,
        commissionSource,
        ...(commissionSource === 'actual' ? { commissionBaselineNetCCents: estimatedBase, commissionDiff } : {}),
        chainTotalCents: snap.chainTotalCents, platformRetentionCents: snap.platformRetentionCents,
        commissionRevisedAt: now,
        timeline: [...(order.timeline || []), timelineEntry(STATUS.PENDING_REVIEW, reviveZeroCompleted ? '渠道真实佣金回传，重新核算分润' : '订单结算信息已更新', now)],
        updatedAt: now
      }, { expectedVersion: order._v });
      for (const uid of Array.from(new Set([...oldRoles, ...newRoles]))) await refreshPendingBeans(tx, uid);
      await audit(tx, {
        action: reviveZeroCompleted ? 'order_commission_revived' : 'order_commission_revised', module: 'orders',
        actor: { type: 'system', id: 'commission_sync', name: '佣金同步', role: 'system' }, target: order.id,
        detail: { source, ref, beforeNetCCents: before.netCCents, afterNetCCents: next.netCCents, beforeChainTotalCents: revision.chainTotalCents, afterChainTotalCents: snap.chainTotalCents },
        ip: null, requestId: null
      });
      return { ok: true, changed: true, recalculated: true, netCCents: next.netCCents, snapshot: snap, order: updated };
    }
    await tx.update('orders', order.id, {
      ...next, commissionSource,
      ...(commissionSource === 'actual' ? { commissionBaselineNetCCents: estimatedBase, commissionDiff } : {}),
      updatedAt: now,
      timeline: [...(order.timeline || []), timelineEntry(order.status, commissionSource === 'actual' ? '渠道真实佣金已同步' : '按实付金额更新预估佣金', now)]
    }, { expectedVersion: order._v });
    await audit(tx, {
      action: 'order_commission_updated', module: 'orders',
      actor: { type: 'system', id: 'commission_sync', name: '佣金同步', role: 'system' }, target: order.id,
      detail: { source, ref, beforeNetCCents: before.netCCents, afterNetCCents: next.netCCents, status: order.status },
      ip: null, requestId: null
    });
    return { ok: true, changed: true, recalculated: false, netCCents: next.netCCents };
  });
}

/**
 * 确认收货 / 到店核销 → 进入待审核并生成不可变佣金快照
 */
async function confirmReceipt(ctx, user, orderId, { verify = false, actor = null } = {}, meta = {}) {
  const { store } = ctx;
  if (!actor && ctx.config.isProd && !ctx.config.allowSimulatedOrders) {
    throw forbidden('正式环境收货 / 核销以渠道回传为准');
  }
  const result = await store.transaction(async (tx) => {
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
    // 风控冻结或封禁：对应角色本次不发放佣金/返现（封禁推客不得获得分享佣金）
    const isRiskBlocked = (u) => !!u && (u.riskStatus === 'frozen' || u.riskStatus === 'banned');
    if (isRiskBlocked(freshBuyer)) input.buyer.frozen = true;
    if (input.sharer && isRiskBlocked(freshSharer)) input.sharer.frozen = true;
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
    const snap = { ...calc.snapshot, commissionSource: order.commissionSource || 'estimated' };
    // 不可变快照：同一订单只写一次
    let snapDoc = await tx.get('commission_snapshots', order.id);
    if (!snapDoc) {
      snapDoc = await tx.insert('commission_snapshots', order.id, {
        ...snap, orderId: order.id, orderNo: order.orderNo, upstreamOrderId: order.upstreamOrderId,
        channelKey: order.channelKey, channelType: order.channelType,
        cGrossCents: order.cGrossCents, feeRateBps: order.feeRateBps, otherDeductCents: order.otherDeductCents,
        netCCents: order.netCCents, commissionSource: order.commissionSource || 'estimated',
        configVersion: order.attribution.configSnapshot.version,
        createdAt: now
      });
    }
    const settleDays = order.settleAfterDays || resolveSettleAfterDays(order.scene, null);
    const settleAt = now + settleDays * 86400000;
    const patch = {
      status: STATUS.PENDING_REVIEW,
      orderType: snap.orderType, teamId: snap.teamId || null, leaderId: snap.leaderId || null,
      rebateExcluded: !!(snap.rebateExcluded || order.rebateExcluded), rebateExcludeReason: snap.rebateExcludeReason || order.rebateExcludeReason || null, rebateExcludeLabel: snap.rebateExcludeLabel || order.rebateExcludeLabel || '',
      commissionSnapshot: snap, settleAt, configVersion: snap.configVersion,
      chainTotalCents: snap.chainTotalCents, platformRetentionCents: snap.platformRetentionCents,
      [order.requiresVerify ? 'verifiedAt' : 'receivedAt']: now,
      timeline: [...(order.timeline || []), timelineEntry(STATUS.PENDING_REVIEW, order.requiresVerify ? '已到店核销 · 待审核' : '已确认收货 · 待审核', now, `售后期 ${settleDays} 天`)],
      updatedAt: now
    };
    const updated = await tx.update('orders', order.id, patch, { expectedVersion: order._v });
    for (const role of snap.roles || []) await refreshPendingBeans(tx, role.userId);
    await audit(tx, { action: 'order_confirm', module: 'orders', actor: actor || { type: 'user', id: user.id, name: user.nickname || 'user', role: 'user' }, target: order.id, detail: { status: 'pending_review', orderType: snap.orderType, chainTotalCents: snap.chainTotalCents }, ip: meta.ip, requestId: meta.requestId });
    return { ok: true, order: actor ? adminOrderView(updated) : userOrderView(updated, user) };
  });
  try {
    const ord = await store.get('orders', orderId);
    if (ord) await require('./claims').syncOrder(ctx, ord);
  } catch (e) { /* 领券状态回写失败不影响订单确认 */ }
  return result;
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
      // 渠道结算入账必须以渠道回传/同步的真实佣金为依据：预估佣金不得用于最终发放金豆
      if (opts.requireActualCommission === true && order.commissionSource !== 'actual') {
        throw conflict('渠道实际佣金未回传，暂不发放金豆（待渠道真实佣金同步后自动入账）');
      }
      if (order.commissionSnapshot && order.commissionSnapshot.checks && order.commissionSnapshot.checks.ok === false) {
        // 注意：必须在事务内正常 return（不能 throw 回滚），否则写入的死信/告警会随事务一起被回滚
        await ensureDeadLetterOnce(tx, { queue: 'order_credit', refId: order.id, payload: { orderId: order.id }, error: 'INVALID_SNAPSHOT' });
        await ensureAlertOnce(tx, { level: 'error', title: '订单入账快照校验失败', detail: `${order.orderNo || order.id}: 分润快照校验未通过，已进入死信`, refId: order.id });
        return { ok: false, skipped: true, reason: '快照校验不通过，已进入死信', error: '快照校验不通过，已进入死信' };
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
      // 已发金豆仅统计实际进入小程序金豆账户的金额（区域代理津贴走线下结算，不计入）
      patch.creditedBeans = roles.filter(r => !isOfflineSettlementRole(r)).reduce((s, r) => s + (Number(r.beans) || 0), 0);
      const updated = await tx.update('orders', order.id, patch, { expectedVersion: order._v });
      for (const role of roles) if (!isOfflineSettlementRole(role)) await refreshPendingBeans(tx, role.userId);
      await audit(tx, { action: 'order_credit', module: 'orders', actor: { type: 'system', id: 'system', name: opts.actor ? opts.actor.name : 'settlement', role: opts.actor ? opts.actor.role : 'system' }, target: order.id, detail: { credited }, ip: null, requestId: null });
      affectedUsers = roles.filter(r => !isOfflineSettlementRole(r)).map(r => r.userId);
      return { ok: true, status: STATUS.CREDITED, credited };
    });
  } catch (e) {
    if (e.status === 409) return { ok: false, skipped: true, reason: e.message };
    // 入账异常落死信与告警，供补偿任务重试
    try {
      await store.transaction(async (tx) => {
        await ensureDeadLetterOnce(tx, { queue: 'order_credit', refId: orderId, payload: { orderId }, error: e.message });
        await ensureAlertOnce(tx, { level: 'error', title: '订单入账失败', detail: `${orderId}: ${e.message}`, refId: orderId });
      });
    } catch {}
    return { ok: false, error: e.message };
  }
  try {
    const ord = await store.get('orders', orderId);
    if (ord) await require('./claims').syncOrder(ctx, ord);
  } catch (e) { /* 领券状态回写失败不影响订单入账 */ }
  for (const uid of Array.from(new Set(affectedUsers))) {
    try { await evaluatePromoterUpgrade(ctx, uid); } catch {}
  }
  return result;
}

async function settleDueOrders(ctx, { nowMs = Date.now(), limit = 500 } = {}) {
  const { store } = ctx;
  // 只取「售后期已满 + 渠道结算款已到账 + 真实佣金已回传」的可入账订单：
  // 避免长期等待渠道到账/真实佣金的订单占满 limit，导致后续到期订单被饿死而延迟发放金豆。
  const due = await store.query('orders', {
    where: { status: STATUS.PENDING_REVIEW, commissionSource: 'actual' },
    range: { settleAt: { gte: 1, lte: nowMs }, channelReceivedAt: { gte: 1 } },
    orderBy: 'settleAt', orderDir: 'asc', limit: Math.min(1000, Math.max(1, limit)), offset: 0
  });
  const results = [];
  for (const o of due.items) {
    results.push({ orderId: o.id, ...(await settleOrderInternal(ctx, o.id, { nowMs, requireActualCommission: true })) });
  }
  // 外卖订单闭环：美团回传「已完成」并带回真实佣金后，售后期（默认 7 天）满由系统自动确认渠道结算并入账，
  // 不再依赖人工确认「渠道结算款到账」；若美团更早回传「已结算」，progressOrder 会直接即时入账。
  try {
    const autoDue = await store.query('orders', {
      where: { status: STATUS.PENDING_REVIEW, scene: 'waimai', commissionSource: 'actual' },
      range: { settleAt: { gte: 1, lte: nowMs } },
      orderBy: 'settleAt', orderDir: 'asc', limit: Math.min(1000, Math.max(1, limit)), offset: 0
    });
    for (const o of autoDue.items) {
      if (Number(o.channelReceivedAt) >= 1) continue;
      if (!(Number(o.netCCents) > 0)) continue;
      if (o.commissionSnapshot && o.commissionSnapshot.checks && o.commissionSnapshot.checks.ok === false) continue;
      const r = await settleOrderInternal(ctx, o.id, {
        nowMs, requireActualCommission: true, channelReceived: true,
        channelReceivedCents: o.netCCents, channelSettleRef: 'auto:waimai_after_sale'
      });
      results.push({ orderId: o.id, autoChannelReceipt: true, ...r });
    }
  } catch (e) { /* 外卖自动闭环失败不影响主入账流程 */ }
  let waitingChannelReceipt = 0;
  try {
    // 售后期已满但仍缺结算款/真实佣金的订单：不静默积压，统计并生成一次告警供运营跟进取数
    const waitingRes = await store.query('orders', {
      where: { status: STATUS.PENDING_REVIEW },
      range: { settleAt: { gte: 1, lte: nowMs } },
      orderBy: 'settleAt', orderDir: 'asc', limit: 100, offset: 0
    });
    const waiting = (waitingRes.items || []).filter(o => !(Number(o.channelReceivedAt) >= 1 && o.commissionSource === 'actual'));
    waitingChannelReceipt = waiting.length;
    for (const o of waiting.slice(0, 50)) {
      const reason = o.commissionSource !== 'actual' ? '真实佣金未回传' : '渠道结算款未确认到账';
      await ensureAlertOnce(store, {
        level: 'warn', title: '售后期已满但暂不能发放金豆',
        detail: `${o.orderNo || o.id} 售后期已满，但${reason}，暂不发放金豆；请跟进渠道结算后确认到账`,
        refId: o.id
      });
    }
  } catch (e) { /* 等待项扫描失败不影响已处理入账结果 */ }
  return {
    processed: results.length,
    credited: results.filter(r => r && r.ok && ['credited', 'completed'].includes(r.status)).length,
    skipped: results.filter(r => r && r.skipped).length,
    failed: results.filter(r => r && !r.ok && !r.skipped).length,
    waitingChannelReceipt,
    results
  };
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
  const result = await store.transaction(async (tx) => {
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
    const actors = snap && snap.roles ? Array.from(new Set(snap.roles.filter(r => !isOfflineSettlementRole(r)).map(r => r.userId))) : [];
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
        if (isOfflineSettlementRole(r)) continue;
        await tx.insert('notifications', newId('ntf'), { userId: r.userId, type: 'order_refunded', title: '订单已退款', content: `订单 ${order.orderNo} 已退款，预估奖励已撤销`, read: false, createdAt: now });
      }
    }
    await checkRefundRisk(tx, order.buyerId, order.id);
    await audit(tx, { action: 'order_refund', module: 'orders', actor: actor || { type: 'user', id: user.id, name: user.nickname, role: 'user' }, target: order.id, detail: { reason, beforeStatus }, ip: meta.ip, requestId: meta.requestId });
    return { ok: true, order: allowAny ? adminOrderView(updated) : userOrderView(updated, user) };
  });
  try {
    const ord = await store.get('orders', orderId);
    if (ord) await require('./claims').syncOrder(ctx, ord);
  } catch (e) { /* 领券状态回写失败不影响退款结果 */ }
  return result;
}

async function reverseOrderCommissionsScaled(tx, order, partialCents, payCents, seq, nowMs) {
  const flows = (await tx.findBy('profit_flows', 'orderId', order.id)).filter(f => ['buyer_self', 'share', 'leader_award', 'employee_contribution'].includes(f.type) && f.status === 'settled' && !isOfflineSettlementRole(f));
  const reversed = [];
  for (const flow of flows) {
    const revKey = `${order.channelKey}:${order.upstreamOrderId}:reversal:${flow.id}:partial:${seq}`;
    try { await tx.reserve('flow_reversal', revKey, order.id); }
    catch (e) { if (e.code === 'CONFLICT') continue; throw e; }
    const totalRefunded = Math.min(payCents, Math.max(0, Number(order.partialRefundedCents) || 0) + partialCents);
    const priorTargetRefunded = Math.min(payCents, Math.max(0, Number(order.partialRefundedCents) || 0));
    const totalTargetAmount = totalRefunded >= payCents ? flow.amountCents : Math.floor((flow.amountCents * totalRefunded) / payCents);
    const priorTargetAmount = Math.floor((flow.amountCents * priorTargetRefunded) / payCents);
    const totalTargetBeans = totalRefunded >= payCents ? flow.beans : Math.floor((flow.beans * totalRefunded) / payCents);
    const priorTargetBeans = Math.floor((flow.beans * priorTargetRefunded) / payCents);
    const alreadyReversed = (await tx.findBy('profit_flows', 'reversalOf', flow.id))
      .filter(f => f.status === 'settled')
      .reduce((acc, f) => ({ amount: acc.amount - (Number(f.amountCents) || 0), beans: acc.beans - (Number(f.beans) || 0) }), { amount: 0, beans: 0 });
    const revAmount = Math.max(0, totalTargetAmount - Math.max(priorTargetAmount, alreadyReversed.amount));
    const revBeans = Math.max(0, totalTargetBeans - Math.max(priorTargetBeans, alreadyReversed.beans));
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
// 尚未生成结算快照（已付款/待确认）时，按下单时归属与配置试算分润，仅用于展示本人的“预计”分享佣金/返现，不落库、不暴露平台口径
function estimateOrderSnapshot(order) {
  if (!order || !order.attribution || !(Number(order.netCCents) > 0)) return null;
  if (['refunded', 'reversed'].includes(order.status)) return null;
  try {
    const est = computeCommission(buildSnapshotInput(order));
    return est && est.ok && est.snapshot ? est.snapshot : null;
  } catch (e) { return null; }
}

function userOrderView(order, user, opts = {}) {
  const buyerView = !opts.roleLabel;
  // 员工模式：C 端不展示佣金、返利、金豆等收益信息（贡献归集至所属组织）
  const empUser = !!(user && (user.role === 'employee' || user.isEmployee === true));
  // 自购返现对所有登录用户开放（未开通推客也可获得），订单页统一展示返现，与入账口径一致
  const showReward = !empUser;
  const snap = order.commissionSnapshot;
  let rewardBeans;
  if (buyerView) {
    if (snap) rewardBeans = snap.buyerSelfCents || 0;
    else {
      // 已付款未确认收货：按订单归属与下单时配置快照试算预计自购返现，标注以最终结算为准
      rewardBeans = 0;
      if (order.attribution && (order.netCCents || 0) > 0) {
        try {
          const est = computeCommission(buildSnapshotInput(order));
          if (est && est.ok && est.snapshot) rewardBeans = est.snapshot.buyerSelfCents || 0;
        } catch (e) { /* 试算失败不影响订单展示 */ }
      }
    }
  } else {
    rewardBeans = Number(opts.rewardBeans) || 0;
  }
  const settleAt = Number(order.settleAt) || 0;
  const settleAtText = fmtDateCn(settleAt);
  const rewardName = buyerView ? '自购返现' : (opts.rewardLabel || '奖励');
  const stage = (() => {
    switch (order.status) {
      case 'paid':
        return {
          label: order.requiresVerify ? '已下单 · 待核销' : '已下单 · 待渠道确认',
          nextStep: order.requiresVerify ? '请到店核销，核销后进入售后期' : '等待渠道确认订单，确认后进入售后期'
        };
      case 'pending_review':
        return {
          label: '售后期中',
          nextStep: order.scene === 'waimai'
            ? `订单已确认，售后期${settleAtText ? '至 ' + settleAtText : '中'}；期满系统自动核对佣金并发放${rewardName}`
            : `订单已确认，售后期${settleAtText ? '至 ' + settleAtText : '中'}；期满且平台确认结算后自动发放${rewardName}`
        };
      case 'credited':
        return { label: '奖励已发放', nextStep: `${rewardName}已入账，可在金豆余额中查看` };
      case 'completed':
        return { label: '已完成', nextStep: '订单已完成' };
      case 'refunded':
        return { label: '已退款', nextStep: '订单已退款，不再发放奖励' };
      case 'reversed':
        return { label: '已冲正', nextStep: '订单已退款/冲正，相关奖励已按规则撤销' };
      case 'suspended':
        return { label: '平台核实中', nextStep: '订单分润校验异常，平台核实后处理' };
      default:
        return { label: STATUS_LABEL[order.status] || order.status, nextStep: '请留意订单状态更新' };
    }
  })();
  const base = {
    id: order.id,
    orderNo: order.orderNo,
    status: order.status,
    statusLabel: STATUS_LABEL[order.status] || order.status,
    settlementStage: stage.label,
    nextStep: stage.nextStep,
    kind: buyerView ? 'self' : (opts.kind || 'share'),
    orderTypeLabel: buyerView ? '自购' : (opts.orderTypeLabel || '分享单'),
    productId: order.productId,
    imageUrl: opts.imageUrl || order.productImage || '',
    activityId: opts.activityId || order.activityId || '',
    title: order.productTitle,
    platform: order.platform,
    scene: order.scene,
    payAmount: yuan(order.payAmountCents),
    requiresVerify: !!order.requiresVerify,
    couponCode: order.requiresVerify ? order.couponCode : undefined,
    settleAt: settleAt || undefined,
    settleAtText: settleAtText || undefined,
    creditedAt: order.creditedAt || undefined,
    createdAt: order.createdAt,
    // 用户端仅下发可公开的节点标签与时间；不下发包含上游渠道名、上游单号、结算凭证等内部备注
    timeline: (order.timeline || []).map(t => ({ status: t.status, label: t.label, at: t.at })),
    refundedAt: order.refundedAt || undefined,
    refundReason: order.refundReason || undefined
  };
  if (!buyerView) base.buyerNicknameMask = '用户***';
  if (empUser) base.hideCommission = true;
  if (showReward) {
    const rewardStatus = order.status === 'credited' ? '已入账'
      : order.status === 'pending_review' ? '待结算'
        : ['refunded', 'reversed'].includes(order.status) ? '已撤销' : '预计';
    // 退款已冲正订单：展示已入账 / 已撤销口径，不展示内部净佣金
    base.rewardBeans = (['refunded', 'reversed'].includes(order.status) && buyerView) ? 0 : rewardBeans;
    base.rewardYuan = yuan(base.rewardBeans);
    base.rewardStatus = rewardStatus;
    base.rewardLabel = buyerView ? '自购返现' : (opts.rewardLabel || '本单分享佣金');
    // 明确区分“预计返现”与“按渠道实际佣金核算”，避免用户把预估值当成固定承诺
    base.commissionSource = order.commissionSource || 'estimated';
    base.rewardBasis = order.commissionSource === 'actual' ? 'actual' : 'estimated';
    base.rewardNote = order.commissionSource === 'actual' ? '按渠道实际佣金结算' : '预计返现，以最终结算为准';
    if (order.commissionDiff) base.commissionDiffLevel = order.commissionDiff.level;
  }
  return base;
}

function adminOrderView(order) {
  const roles = (order.commissionSnapshot && order.commissionSnapshot.roles) || [];
  const sumType = t => roles.filter(r => r.type === t).reduce((s, r) => s + (Number(r.amountCents) || 0), 0);
  const buyerSelfCents = sumType('buyer_self');
  const shareCents = sumType('share');
  const leaderCents = sumType('leader_award');
  const regionalCents = sumType('regional_award');
  const totalCommissionCents = buyerSelfCents + shareCents + leaderCents + regionalCents + sumType('employee_order') + sumType('employee_expand');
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
    productCity: order.productCity || null,
    isLocalLife: !!order.isLocalLife,
    regionalAgentId: order.regionalAgentId || null,
    regionalCityCode: order.regionalCityCode || null,
    employeeId: order.employeeId || null,
    employeeOwnerType: order.employeeOwnerType || null,
    employeeOwnerId: order.employeeOwnerId || null,
    status: order.status,
    statusLabel: STATUS_LABEL[order.status] || order.status,
    productId: order.productId,
    productTitle: order.productTitle,
    platform: order.platform,
    payAmount: yuan(order.payAmountCents),
    payAmountCents: order.payAmountCents,
    cGross: yuan(order.cGrossCents),
    cGrossCents: order.cGrossCents != null ? order.cGrossCents : null,
    feeRateBps: order.feeRateBps,
    otherDeductCents: order.otherDeductCents,
    netC: yuan(order.netCCents),
    netCCents: order.netCCents,
    commissionRevisedAt: order.commissionRevisedAt || null,
    chainTotalCents: (order.commissionSnapshot && order.commissionSnapshot.chainTotalCents) || order.chainTotalCents || 0,
    buyerSelfCents, shareCents, leaderCents, regionalCents, totalCommissionCents,
    buyerSelfYuan: yuan(buyerSelfCents), shareYuan: yuan(shareCents), leaderYuan: yuan(leaderCents), regionalYuan: yuan(regionalCents), totalCommissionYuan: yuan(totalCommissionCents),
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

async function orderLinkInfo(ctx, orders) {
  const productIds = Array.from(new Set((orders || []).map(o => o && o.productId).filter(Boolean)));
  const info = {};
  await Promise.all(productIds.map(async (pid) => {
    let p = null;
    try { p = await ctx.store.get('products', pid); } catch (e) { /* 商品缺失时仍可回退活动页 */ }
    let imageUrl = orderProductImage(p);
    let activityId = orderProductActivityId(p) || (String(pid).startsWith('jutuike_') ? String(pid) : '');
    if (!imageUrl && activityId) {
      try {
        const act = await ctx.store.get('activities', activityId);
        if (act) imageUrl = String(act.image || act.icon || act.headUrl || act.picUrl || act.cover || '').trim();
      } catch (e) { /* 活动缺失时不影响订单展示 */ }
    }
    info[pid] = { imageUrl, activityId };
  }));
  return info;
}

async function listUserOrders(ctx, user) {
  const orders = await ctx.store.findBy('orders', 'buyerId', user.id);
  orders.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  const info = await orderLinkInfo(ctx, orders);
  return orders.map(o => userOrderView(o, user, info[o.productId] || {}));
}

async function getUserOrder(ctx, user, orderId) {
  const order = await ctx.store.get('orders', orderId);
  if (!order) throw notFound('订单不存在');
  const link = (await orderLinkInfo(ctx, [order]))[order.productId] || {};
  if (order.buyerId === user.id) return userOrderView(order, user, link);
  const snap = order.commissionSnapshot;
  if (order.sharerId && order.sharerId === user.id) {
    let shareCents = 0;
    if (['refunded', 'reversed'].includes(order.status)) shareCents = 0;
    else if (snap) shareCents = (snap.sharerId && snap.sharerId !== user.id) ? 0 : (snap.sharerCommissionCents || 0);
    else {
      // 已付款未结算：按下单时归属试算预计分享佣金，避免上游此时只能看到 0
      const est = estimateOrderSnapshot(order);
      shareCents = est && est.sharerId === user.id ? (Number(est.sharerCommissionCents) || 0) : 0;
    }
    return userOrderView(order, user, {
      ...link,
      roleLabel: 'share', kind: 'share', orderTypeLabel: '分享单', rewardLabel: '本单分享佣金',
      rewardBeans: shareCents
    });
  }
  // 团长仅可查看自己当前有效团长身份下的本团订单，且仅见团长管理奖口径；过期/冻结/已撤销团长不可查看
  const viewer = await ctx.store.get('users', user.id).catch(() => null) || user;
  const leaderExpired = !!(viewer.roleExpireAt && Number(viewer.roleExpireAt) <= Date.now());
  const leaderActive = !!(viewer.isLeader && viewer.leaderStatus === 'active' && !viewer.leaderFrozen && !leaderExpired);
  const leaderCanView = leaderActive && snap && ['pending_review', 'credited', 'completed', 'reversed'].includes(order.status) && order.leaderId === viewer.id;
  if (leaderCanView) {
    return userOrderView(order, user, {
      ...link,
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
    // 收益明细与实际分润口径一致：只取本人分享角色应得金额；退款/冲正订单展示为 0（已撤销）
    // 未结算订单（已付款/待确认）按订单归属试算本人预计分享佣金，结算后自动替换为实际快照
    const reversed = ['refunded', 'reversed'].includes(o.status);
    let shareBeans = 0;
    if (!reversed) {
      if (snap) {
        const roles = Array.isArray(snap.roles) ? snap.roles : [];
        if (roles.length) {
          const shareRole = roles.find(r => r.type === 'share' && r.userId === user.id);
          shareBeans = shareRole ? (shareRole.beans || 0) : 0;
        } else {
          shareBeans = (snap.sharerId && snap.sharerId !== user.id) ? 0 : (Number(snap.sharerCommissionCents) || 0);
        }
      } else {
        const est = estimateOrderSnapshot(o);
        shareBeans = est && est.sharerId === user.id ? (Number(est.sharerCommissionCents) || 0) : 0;
      }
    }
    return {
      id: o.id, orderNo: o.orderNo, kind: 'share', orderTypeLabel: '分享单', title: o.productTitle, platform: o.platform,
      payAmount: yuan(o.payAmountCents), status: o.status, statusLabel: STATUS_LABEL[o.status] || o.status,
      createdAt: o.createdAt,
      shareBeans, shareYuan: yuan(shareBeans),
      shareStatus: o.status === 'credited' ? '已入账' : o.status === 'pending_review' ? '待结算' : reversed ? '已撤销' : '预计',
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

async function deferChannelEvent(store, channelKey, upstreamOrderId, input, eventType, status, now, commissionFields = null, amounts = {}) {
  const eventKey = `${channelKey}:${upstreamOrderId}:${eventType}:${status}`;
  const id = 'wp_' + crypto.createHash('sha256').update(eventKey).digest('hex').slice(0, 40);
  try {
    await store.transaction(async (tx) => {
      await tx.insert('webhook_pending', id, {
        channelKey, upstreamOrderId, eventType, status, input, commissionFields,
        payCents: amounts && amounts.payCents !== undefined ? amounts.payCents : undefined,
        refundCents: amounts && amounts.refundCents !== undefined ? amounts.refundCents : undefined,
        reason: input.reason || null, createdAt: now, expiresAt: now + 7 * 86400000
      });
    });
  } catch (e) {
    if (e.code !== 'CONFLICT') throw e;
  }
  return { ok: true, queued: true, deferred: true };
}

/** 渠道回调处理成功后，把此前同一上游单写入的 webhook_order_sync 死信标记为已解决 */
async function resolveWebhookDeadLetters(ctx, channelKey, upstreamOrderId) {
  try {
    const list = await ctx.store.list('dead_letters', (d) => d && d.status === 'pending' && d.queue === 'webhook_order_sync'
      && d.refId === upstreamOrderId && (!d.channelKey || d.channelKey === channelKey));
    for (const d of list) {
      try {
        await ctx.store.transaction(async (tx) => {
          const cur = await tx.get('dead_letters', d.id);
          if (!cur || cur.status !== 'pending') return;
          const ts = Date.now();
          await tx.update('dead_letters', d.id, {
            status: 'resolved', resolvedAt: ts, resolution: 'webhook_retry_success',
            resolveNote: `回调重试成功（${channelKey}）`, updatedAt: ts
          }, { expectedVersion: cur._v });
        });
      } catch (e) { /* 单条死信回写失败不影响回调结果 */ }
    }
  } catch (e) { /* 查询失败不影响回调结果 */ }
}

/** 回调实付金额归一化：仅更新已存在且未终态的订单，保持 savedCents 与原价口径一致 */
async function applyWebhookPayAmount(store, orderId, payCents) {
  const cents = Number(payCents);
  if (!Number.isFinite(cents) || cents <= 0) return null;
  try {
    return await store.transaction(async (tx) => {
      const cur = await tx.get('orders', orderId);
      if (!cur || ['refunded', 'reversed'].includes(cur.status)) return null;
      if (Number(cur.payAmountCents) === cents) return cur;
      const orig = (Number(cur.payAmountCents) || 0) + (Number(cur.savedCents) || 0);
      const now = Date.now();
      return tx.update('orders', orderId, {
        payAmountCents: cents,
        savedCents: Math.max(0, orig - cents),
        timeline: [...(cur.timeline || []), timelineEntry(cur.status, '渠道实付金额已更新', now, `实付 ¥${yuan(cents)}`)],
        updatedAt: now
      }, { expectedVersion: cur._v });
    });
  } catch (e) { return null; }
}

/** 退款回调金额：仅已入账订单支持按传入金额部分冲正，其余按全额退款处理 */
function partialRefundAmount(order, refundCents) {
  if (!order || order.status !== STATUS.CREDITED) return 0;
  const cents = Math.max(0, Number(refundCents) || 0);
  const pay = Number(order.payAmountCents) || 0;
  const remaining = Math.max(0, pay - (Number(order.partialRefundedCents) || 0));
  if (!(cents > 0) || !(remaining > 0)) return 0;
  return Math.min(cents, remaining);
}

/**
 * 入账前部分退款识别：订单尚未入账（paid / pending_review）但渠道回传的退款金额小于实付金额。
 * 这种情况不能按全额退款把订单整体冲正，应保留原单并标记人工核对，避免错误冲正已产生或待发的金豆。
 */
function preCreditPartialRefundCents(order, refundCents) {
  if (!order || order.status === STATUS.CREDITED) return 0;
  const cents = Math.max(0, Number(refundCents) || 0);
  const pay = Number(order.payAmountCents) || 0;
  if (!(cents > 0) || !(pay > 0) || cents >= pay) return 0;
  return cents;
}

async function markPreCreditPartialRefund(ctx, order, cents, reason, source) {
  const { store } = ctx;
  const now = Date.now();
  const fresh = await store.get('orders', order.id);
  if (!fresh || ['refunded', 'reversed'].includes(fresh.status)) return null;
  const updated = await store.update('orders', fresh.id, {
    riskFlag: fresh.riskFlag || 'partial_refund_pre_credit',
    timeline: [...(fresh.timeline || []), timelineEntry(fresh.status, '入账前部分退款待人工核对', now, `退款 ¥${yuan(cents)} / 实付 ¥${yuan(fresh.payAmountCents || 0)}${reason ? ' · ' + reason : ''}`)],
    updatedAt: now
  }, { expectedVersion: fresh._v });
  try {
    await store.transaction(async (tx) => {
      await createAlert(tx, {
        level: 'warn',
        title: '入账前部分退款待人工核对',
        detail: `${fresh.orderNo || fresh.id} 在入账前收到部分退款 ${cents} 分（${source || 'webhook'}），未按全额冲正，请人工核对退款与佣金`,
        refId: fresh.id
      });
    });
  } catch (e) { /* 告警失败不影响退款标记 */ }
  return updated;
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
      const fields = p.commissionFields || null;
      const applyFields = async (oid) => {
        if (!fields || !Object.keys(fields).length) return;
        await applyActualCommission(ctx, oid, fields, { source: `webhook_replay:${p.eventType}`, ref: upstreamOrderId });
      };
      if (p.payCents !== undefined) await applyWebhookPayAmount(store, order.id, p.payCents);
      if (p.eventType === 'order_receipt') {
        if (['pending_review', 'credited', 'completed'].includes(order.status)) {
          await applyFields(order.id);
          await store.remove('webhook_pending', p.id); replayed += 1;
        } else if (order.status === 'paid') {
          await applyFields(order.id);
          await confirmReceipt(ctx, null, order.id, { verify: true, actor: systemActor }, {});
          await store.remove('webhook_pending', p.id); replayed += 1;
        } else {
          await store.remove('webhook_pending', p.id); replayed += 1; // 已退款/冲正终态，忽略迟到核销
        }
      } else if (p.eventType === 'order_refund') {
        if (['paid', 'pending_review', 'credited', 'completed'].includes(order.status)) {
          const curOrder = (await store.get('orders', order.id)) || order;
          const refundRaw = p.refundCents !== undefined ? p.refundCents : input.refundCents;
          const preCreditPartial = preCreditPartialRefundCents(curOrder, refundRaw);
          if (preCreditPartial > 0) {
            await markPreCreditPartialRefund(ctx, curOrder, preCreditPartial, String(input.reason || '渠道退款回调').slice(0, 120), 'webhook_replay');
          } else {
            const partial = partialRefundAmount(curOrder, refundRaw);
            await refundOrder(ctx, { orderId: order.id, actor: systemActor, allowAny: true, partialAmountCents: partial, reason: String(input.reason || '渠道退款回调').slice(0, 200) }, {});
          }
        }
        await store.remove('webhook_pending', p.id); replayed += 1;
      } else if (p.eventType === 'order_settle') {
        if (order.status === 'pending_review') {
          await applyFields(order.id);
          const freshOrder = await store.get('orders', order.id);
          // 必须以渠道真实佣金入账：仅有预估佣金时保留待处理，等待真实佣金同步
          if (!freshOrder || freshOrder.commissionSource !== 'actual' || !(Number(freshOrder.netCCents) > 0)) {
            continue;
          }
          const sr = await settleOrderInternal(ctx, order.id, {
            force: true, actor: systemActor, nowMs: Date.now(), channelReceived: true,
            requireActualCommission: true,
            channelReceivedCents: (freshOrder && freshOrder.netCCents) || order.netCCents || 0,
            channelSettleRef: `webhook_replay:${channelKey}:${upstreamOrderId}`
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
  const channelEventId = String(pick('eventIdField', 'eventId') || '').trim().slice(0, 120);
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
  const cbFields = {};
  if (cbGross !== undefined) cbFields.cGrossCents = cbGross;
  if (cbFee !== undefined) cbFields.feeRateBps = cbFee;
  if (cbOther !== undefined) cbFields.otherDeductCents = cbOther;
  if (cbNet !== undefined) cbFields.netCCents = cbNet;
  const hasCbFields = Object.keys(cbFields).length > 0;
  // 实付金额 / 退款金额（可选，字段名可在渠道回调配置中自定义）：用于归一化订单实付与部分退款冲正
  const cbPay = parseWebhookIntField(input, wcfg.payField || 'payCents', 'payCents', 0, 100000000);
  const cbRefund = parseWebhookIntField(input, wcfg.refundField || 'refundCents', 'refundCents', 0, 100000000);
  if (cbPay !== undefined && cbRefund !== undefined && cbRefund > cbPay) throw badRequest('退款金额超过实付金额');
  const cbAmounts = { payCents: cbPay, refundCents: cbRefund };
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
  // 退款事件必须把退款金额纳入幂等键，避免同订单同状态的多笔部分退款互相吞掉。
  const eventIdentity = channelEventId || `${eventType}:${status}${eventType === 'order_refund' ? `:${cbRefund === undefined ? 'full' : cbRefund}` : ''}`;
  const eventKey = `${channelKey}:${upstreamOrderId}:${eventIdentity}`;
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
  let result;
  try {
    result = await (async () => {
    const existing = (await store.findBy('orders', 'channelOrder', [channelKey, upstreamOrderId]))[0];
    if (existing) {
      // 终态订单：迟到的支付/核销/结算回调忽略，避免状态回退与无效告警
      if (['refunded', 'reversed'].includes(existing.status) && eventType !== 'order_refund') {
        await auditWebhook(ctx, { channelKey, upstreamOrderId, eventType, status, action: 'ignored_final_state', orderId: existing.id, ip });
        return { ok: true, action: 'ignored', reason: 'FINAL_STATE' };
      }
      if (eventType === 'order_refund') {
        const curOrder = (await store.get('orders', existing.id)) || existing;
        const preCreditPartial = preCreditPartialRefundCents(curOrder, cbRefund);
        if (preCreditPartial > 0) {
          // 入账前部分退款：不能按全额退款冲正，保留订单并标记人工核对
          await markPreCreditPartialRefund(ctx, curOrder, preCreditPartial, String(input.reason || '渠道退款回调').slice(0, 120), 'webhook');
          await auditWebhook(ctx, { channelKey, upstreamOrderId, eventType, status, action: 'partial_refund_pre_credit_review', orderId: existing.id, ip });
          return { ok: true, action: 'refund_review', orderId: existing.id, reason: 'PARTIAL_REFUND_BEFORE_CREDIT' };
        }
        const partial = partialRefundAmount(curOrder, cbRefund);
        await refundOrder(ctx, { orderId: existing.id, actor: systemActor, allowAny: true, partialAmountCents: partial, reason: String(input.reason || '渠道退款回调').slice(0, 200) }, {});
        await auditWebhook(ctx, { channelKey, upstreamOrderId, eventType, status, action: 'refund', orderId: existing.id, ip });
        return { ok: true, action: 'refunded', orderId: existing.id };
      }
      if (eventType === 'order_receipt') {
        if (existing.status === 'paid' || ['pending_review', 'credited', 'completed'].includes(existing.status)) {
          if (hasCbFields && ['paid', 'pending_review'].includes(existing.status)) {
            await applyActualCommission(ctx, existing.id, cbFields, { source: 'webhook:order_receipt', ref: upstreamOrderId });
          }
          await confirmReceipt(ctx, null, existing.id, { verify: true, actor: systemActor }, {});
          await replayPendingEvents(ctx, channelKey, upstreamOrderId);
        }
        await auditWebhook(ctx, { channelKey, upstreamOrderId, eventType, status, action: 'receipt', orderId: existing.id, ip });
        return { ok: true, action: 'receipt', orderId: existing.id };
      }
      if (eventType === 'order_settle') {
        if (existing.status === 'pending_review') {
          if (hasCbFields) await applyActualCommission(ctx, existing.id, cbFields, { source: 'webhook:order_settle', ref: upstreamOrderId });
          const freshExisting = await store.get('orders', existing.id);
          // 结算回调未携带真实佣金（且历史也没有真实佣金）时，不得用预估佣金发放金豆：先挂起等待真实佣金
          if (!freshExisting || freshExisting.commissionSource !== 'actual' || !(Number(freshExisting.netCCents) > 0)) {
            // 释放本次事件幂等占位：后续带真实佣金的同状态回调仍可继续处理
            await store.remove('webhook_events', eventId);
            await deferChannelEvent(store, channelKey, upstreamOrderId, input, eventType, status, nowTs, cbFields, cbAmounts);
            await auditWebhook(ctx, { channelKey, upstreamOrderId, eventType, status, action: 'deferred_settle_missing_actual_commission', orderId: existing.id, ip });
            return { ok: true, queued: true, deferred: true };
          }
          const sr = await settleOrderInternal(ctx, existing.id, {
            force: true, actor: systemActor, nowMs: Date.now(), channelReceived: true,
            requireActualCommission: true,
            channelReceivedCents: (freshExisting && freshExisting.netCCents) || existing.netCCents || 0,
            channelSettleRef: `webhook:${channelKey}:${status || 'settled'}`
          });
          if (!sr || !sr.ok) {
            await store.remove('webhook_events', eventId);
            await deferChannelEvent(store, channelKey, upstreamOrderId, input, eventType, status, nowTs, cbFields, cbAmounts);
            await auditWebhook(ctx, { channelKey, upstreamOrderId, eventType, status, action: 'deferred_settle_failed', orderId: existing.id, ip });
            return { ok: true, queued: true, deferred: true };
          }
          await replayPendingEvents(ctx, channelKey, upstreamOrderId);
        } else if (existing.status === 'paid') {
          await store.remove('webhook_events', eventId);
          await deferChannelEvent(store, channelKey, upstreamOrderId, input, eventType, status, nowTs, cbFields, cbAmounts);
          await auditWebhook(ctx, { channelKey, upstreamOrderId, eventType, status, action: 'deferred_settle', orderId: existing.id, ip });
          return { ok: true, queued: true, deferred: true };
        }
        await auditWebhook(ctx, { channelKey, upstreamOrderId, eventType, status, action: 'settle', orderId: existing.id, ip });
        return { ok: true, action: 'settle', orderId: existing.id };
      }
      if (eventType === 'order_paid' || eventType === 'order_create') {
        if (existing.status === STATUS.PAID) {
          if (cbPay !== undefined) await applyWebhookPayAmount(store, existing.id, cbPay);
          if (hasCbFields) await applyActualCommission(ctx, existing.id, cbFields, { source: `webhook:${eventType}`, ref: upstreamOrderId });
          const updatedOrder = await store.update('orders', existing.id, { upstreamStatus: status, updatedAt: Date.now() });
          try { await require('./claims').syncOrder(ctx, updatedOrder); } catch (e) { /* 领券状态回写失败不影响回调 */ }
        }
        await auditWebhook(ctx, { channelKey, upstreamOrderId, eventType, status, action: 'paid_update', orderId: existing.id, ip });
        return { ok: true, action: 'updated', orderId: existing.id };
      }
      return { ok: true, action: 'updated', orderId: existing.id };
    }
    if (eventType === 'order_paid' || eventType === 'order_create') {
      let click = clickToken ? await store.get('click_logs', clickToken) : null;
      if (click && click.channelKey && String(click.channelKey) !== String(channelKey)) click = null;
      if (!click) {
        // 兼容上游把专属码 / 淘口令 / sid 当作归因码回传
        const codes = [];
        for (const raw of [clickToken, input.exclusiveCode, input.copyCode, input.code, input.tpwd, input.sid, input.token]) {
          const s = String(raw || '').trim();
          if (!s) continue;
          if (!codes.includes(s)) codes.push(s);
          try {
            const d = decodeURIComponent(s);
            if (d && !codes.includes(d)) codes.push(d);
          } catch {}
        }
        if (codes.length) {
          const list = await store.list('click_logs', (c) =>
            (!c.channelKey || String(c.channelKey) === String(channelKey)) &&
            (codes.includes(String(c.clickToken || '')) ||
            codes.includes(c.id) ||
            codes.includes(String(c.exclusiveCode || '')) ||
            codes.includes(String(c.copyCode || '')) ||
            codes.includes(String(c.tpwd || '')) ||
            (c.sid && codes.includes(String(c.sid))))
          );
          if (list.length) click = list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0];
        }
      }
      if (!click || !click.userId) {
        await store.transaction(async (tx) => {
          await createDeadLetter(tx, { queue: 'webhook_order_sync', channelKey, refId: upstreamOrderId, payload: input, error: 'ATTRIBUTION_MISSING' });
          await createAlert(tx, { level: 'warn', title: '订单归因缺失进入异常队列', detail: `${channelKey}/${upstreamOrderId}`, refId: upstreamOrderId });
        });
        await auditWebhook(ctx, { channelKey, upstreamOrderId, eventType, status, action: 'queued_attribution_missing', ip });
        return { ok: true, queued: true, reason: 'ATTRIBUTION_MISSING' };
      }
      const pid = productId || click.productId || '';
      const buyer = await store.get('users', click.userId);
      const product = await store.get('products', pid);
      // 渠道隔离：回调订单只能归因到本渠道商品，禁止跨渠道串单
      if (product && product.channelKey && String(product.channelKey) !== String(channelKey)) {
        await store.transaction(async (tx) => {
          await createDeadLetter(tx, { queue: 'webhook_order_sync', refId: upstreamOrderId, channelKey, payload: input, error: 'ATTRIBUTION_CHANNEL_MISMATCH' });
          await createAlert(tx, { level: 'warn', title: '回调归因跨渠道被拦截', detail: `${channelKey}/${upstreamOrderId} 商品属于 ${product.channelKey}`, refId: upstreamOrderId });
        });
        await auditWebhook(ctx, { channelKey, upstreamOrderId, eventType, status, action: 'queued_channel_mismatch', ip });
        return { ok: true, queued: true, reason: 'ATTRIBUTION_CHANNEL_MISMATCH' };
      }
      if (!buyer || !product) {
        await store.transaction(async (tx) => createDeadLetter(tx, { queue: 'webhook_order_sync', channelKey, refId: upstreamOrderId, payload: input, error: 'PRODUCT_OR_USER_MISSING' }));
        await auditWebhook(ctx, { channelKey, upstreamOrderId, eventType, status, action: 'queued_product_missing', ip });
        return { ok: true, queued: true, reason: 'PRODUCT_OR_USER_MISSING' };
      }
      const reqId = 'wh_' + crypto.createHash('sha256').update(`${channelKey}:${upstreamOrderId}`).digest('hex').slice(0, 32);
      const res = await placeOrder(ctx, buyer, { productId: pid, clickToken: click.id, requestId: reqId }, {}, { internal: true });
      const created = await store.get('orders', res.orderId);
      if (created) {
        await store.update('orders', created.id, { upstreamOrderId, upstreamStatus: status, updatedAt: Date.now() });
        if (cbPay !== undefined) await applyWebhookPayAmount(store, created.id, cbPay);
        if (hasCbFields) await applyActualCommission(ctx, created.id, cbFields, { source: `webhook:${eventType}`, ref: upstreamOrderId });
        await replayPendingEvents(ctx, channelKey, upstreamOrderId);
      }
      await auditWebhook(ctx, { channelKey, upstreamOrderId, eventType, status, action: 'created', orderId: res.orderId, ip });
      return { ok: true, action: 'created', orderId: res.orderId };
    }
    // 乱序回调：订单尚未创建时先落待处理队列，待订单创建后按时间顺序补处理
    const deferred = await deferChannelEvent(store, channelKey, upstreamOrderId, input, eventType, status, nowTs, cbFields, cbAmounts);
    await auditWebhook(ctx, { channelKey, upstreamOrderId, eventType, status, action: 'deferred_no_order', ip });
    return deferred;
    })();
    if (result && result.ok !== false) await resolveWebhookDeadLetters(ctx, channelKey, upstreamOrderId);
    return result;
  } catch (e) {
    await store.transaction(async (tx) => {
      // 处理失败：释放事件幂等占位与 nonce，允许渠道按重试策略重新投递同一请求
      await tx.remove('webhook_events', eventId);
      await tx.remove('nonces', `wh:${channelKey}:${nonce}`);
      await createDeadLetter(tx, { queue: 'webhook_order_sync', channelKey, refId: upstreamOrderId, payload: input, error: e.message });
      await createAlert(tx, { level: 'error', title: '渠道回调处理失败', detail: `${channelKey}/${upstreamOrderId}: ${e.message}`, refId: upstreamOrderId });
    });
    // 返回 5xx 触发渠道重投；同时保留死信与告警便于人工兜底
    return { __status: 503, ok: false, queued: true, retryable: true, error: e.message };
  }
}

/**
 * 跨渠道查重：同一上游订单号可能同时从聚推客聚合与直连渠道回传。
 * 先按本渠道唯一索引点查，再按已配置渠道逐个点查，命中即复用本地订单，避免重复建单/重复计佣。
 */
async function findOrderAcrossChannels(ctx, channelKey, upstreamOrderId) {
  const sn = String(upstreamOrderId || '').trim();
  if (!sn) return null;
  const tryFind = async (ck) => {
    try {
      const list = await ctx.store.findBy('orders', 'channelOrder', [ck, sn]);
      return (list && list[0]) || null;
    } catch (e) { return null; }
  };
  const own = await tryFind(channelKey);
  if (own) return own;
  let channels = [];
  try { channels = await ctx.store.list('channels'); } catch (e) { channels = []; }
  for (const ch of channels) {
    if (!ch || !ch.key || ch.key === channelKey) continue;
    const hit = await tryFind(ch.key);
    if (hit) return hit;
  }
  return null;
}

const ORDER_ADMIN_SORT_FIELDS = {
  createdAt: 1, payAmountCents: 1, netCCents: 1, status: 1, orderNo: 1, channelKey: 1,
  cGrossCents: 1, chainTotalCents: 1, platformRetentionCents: 1,
  buyerSelfCents: 1, shareCents: 1, leaderCents: 1, regionalCents: 1, totalCommissionCents: 1
};
async function listAdminOrders(ctx, query = {}) {
  const page = Math.max(1, Number(query.page) || 1);
  const pageSize = Math.min(300, Math.max(1, Number(query.pageSize) || 20));
  const where = {};
  if (query.status) where.status = String(query.status).slice(0, 30);
  if (query.channelKey) where.channelKey = String(query.channelKey).slice(0, 30);
  if (query.orderType) where.orderType = String(query.orderType).slice(0, 20);
  if (query.platform) where.platform = String(query.platform).slice(0, 40);
  if (query.buyerId) where.buyerId = String(query.buyerId).slice(0, 80);
  if (query.sharerId) where.sharerId = String(query.sharerId).slice(0, 80);
  const keyword = String(query.keyword || '').trim().slice(0, 80);
  const search = keyword ? { keyword, fields: ['id', 'orderNo', 'upstreamOrderId', 'buyerId', 'sharerId', 'productTitle'] } : undefined;
  const sortBy = ORDER_ADMIN_SORT_FIELDS[String(query.sortBy || '')] ? String(query.sortBy) : 'createdAt';
  const sortDir = String(query.sortDir || 'desc').toLowerCase() === 'asc' ? 'asc' : 'desc';
  const computed = ['cGrossCents', 'chainTotalCents', 'platformRetentionCents', 'buyerSelfCents', 'shareCents', 'leaderCents', 'regionalCents', 'totalCommissionCents'];
  if (computed.includes(sortBy)) {
    // 衍生佣金字段按内存排序（最多取最近 1500 笔），避免 MySQL JSON 字符串排序失真
    const all = await ctx.store.query('orders', { where, search, orderBy: 'createdAt', orderDir: 'desc', limit: 1500, offset: 0 });
    const views = all.items.map(adminOrderView);
    views.sort((a, b) => {
      const va = Number(a[sortBy]) || 0; const vb = Number(b[sortBy]) || 0;
      if (va !== vb) return sortDir === 'asc' ? va - vb : vb - va;
      return (b.createdAt || 0) - (a.createdAt || 0);
    });
    const start = (page - 1) * pageSize;
    return { total: all.total, page, pageSize, sortBy, sortDir, items: views.slice(start, start + pageSize) };
  }
  const res = await ctx.store.query('orders', {
    where, search, orderBy: sortBy, orderDir: sortDir, limit: pageSize, offset: (page - 1) * pageSize
  });
  return { total: res.total, page, pageSize, sortBy, sortDir, items: res.items.map(adminOrderView) };
}

module.exports = {
  timelineEntry, createDeadLetter, createAlert, computeNetC, applyActualCommission, placeOrder, confirmReceipt,
  settleOrderInternal, settleDueOrders, adminSettleOrder, adminConfirmChannelReceipt, refundOrder, userOrderView,
  adminOrderView, listUserOrders, getUserOrder, listPromoterShareOrders, listUserVouchers, processChannelWebhook, replayPendingEvents,
  listAdminOrders, findOrderAcrossChannels
};
