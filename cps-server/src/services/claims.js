'use strict';

const crypto = require('node:crypto');
const { yuan, badRequest, notFound } = require('../util');

const STATUS_LABEL = {
  claimed: '已领券',
  ordered: '已下单',
  completed: '已完成',
  refunded: '已退款'
};

const ORDER_STATUS_CLAIM = {
  paid: { status: 'ordered', label: '已下单' },
  pending_review: { status: 'ordered', label: '已下单 · 待审核' },
  credited: { status: 'completed', label: '已完成 · 已返利' },
  completed: { status: 'completed', label: '已完成' },
  refunded: { status: 'refunded', label: '已退款' },
  reversed: { status: 'refunded', label: '已退款' },
  suspended: { status: 'ordered', label: '异常待核实' }
};

const ATTRIBUTION_LABEL = {
  sid: '联盟 sid 归因',
  ct: '点击凭证 ct 归因',
  tpwd: '淘口令归因',
  exclusive_code: '专属码（仅本平台记录）'
};

function normalizeAttributionMode(res, click, source, linkMode) {
  const sid = String((res && res.sid) || (click && click.sid) || '').trim();
  if (source === 'jutuike_act' || /^s[0-9a-f]{20,}$/i.test(sid)) return 'sid';
  if (linkMode === 'copy_code') {
    if (/taobao/.test(String(source || '')) || /淘/.test(String((res && res.copyLabel) || ''))) return 'tpwd';
    return 'exclusive_code';
  }
  return 'ct';
}

function claimIdFor(clickToken) {
  return `clm_${String(clickToken || '').replace(/[^a-zA-Z0-9_]/g, '').slice(0, 64)}`;
}

/**
 * 用户在我平台领券 / 转链时写入账户的领券记录（与订单返利解耦，便于用户查询）。
 * 分享凭证（shareOnly）与失败结果不记录。
 */
async function recordLinkClaim(ctx, user, res, opts = {}) {
  if (!ctx || !ctx.store) return null;
  if (!user || !user.id) return null;
  if (!res || res.ok === false || res.shareOnly) return null;
  const token = String(res.clickToken || res.sid || '').trim();
  if (!token || !/^[a-zA-Z0-9_-]{6,80}$/.test(token)) return null;
  const store = ctx.store;
  const id = claimIdFor(token);
  const existing = await store.get('claims', id);
  if (existing) return existing;

  let click = null;
  try { click = await store.get('click_logs', token); } catch (e) { click = null; }
  const kind = opts.kind === 'activity' ? 'activity' : 'product';
  let product = null;
  const productId = String(res.productId || opts.productId || (click && click.productId) || '').trim() || null;
  if (productId) {
    try { product = await store.get('products', productId); } catch (e) { product = null; }
  }
  const activityId = String(res.activityId || opts.activityId || (click && click.activityId) || '').trim() || null;
  const linkMode = String(res.linkMode || (click && click.linkMode) || 'copy_code');
  const source = String(res.source || (click && click.source) || '');
  const attributionMode = normalizeAttributionMode(res, click, source, linkMode);
  const now = Date.now();
  const doc = {
    id,
    userId: user.id,
    promoterId: (click && click.promoterId) || null,
    clickToken: token,
    sid: String(res.sid || (click && click.sid) || token),
    kind,
    productId,
    activityId,
    title: String(res.title || (product && product.title) || '优惠券活动').slice(0, 120),
    platform: String(res.platform || (click && click.platform) || (product && product.platform) || '合作平台').slice(0, 40),
    scene: (product && product.scene) || (click && click.scene) || null,
    channelKey: String(res.channelKey || (click && click.channelKey) || (product && product.channelKey) || '').slice(0, 40) || null,
    linkMode,
    actionType: String(res.actionType || '').slice(0, 30) || null,
    actionLabel: String(res.actionLabel || (click && click.actionLabel) || '').slice(0, 120),
    copyLabel: String(res.copyLabel || (click && click.copyLabel) || '').slice(0, 40),
    copyCode: String(res.copyCode || res.exclusiveCode || (click && click.copyCode) || '').slice(0, 300),
    targetAppId: String(res.targetAppId || (click && click.targetAppId) || '').slice(0, 64) || null,
    miniPath: String(res.miniPath || (click && click.miniPath) || '').slice(0, 300),
    entryUrl: String(res.entryUrl || (click && click.entryUrl) || '').slice(0, 500),
    source: source.slice(0, 60),
    attributionMode,
    attributionLabel: ATTRIBUTION_LABEL[attributionMode] || '点击凭证 ct 归因',
    status: 'claimed',
    statusLabel: STATUS_LABEL.claimed,
    orderId: null,
    orderIds: [],
    orderCount: 0,
    orderNo: null,
    orderStatus: null,
    savedCents: 0,
    rebateCents: 0,
    savedYuan: 0,
    rebateYuan: 0,
    claimedAt: now,
    orderedAt: null,
    updatedAt: now
  };
  // 同一用户重复点击同一商品去下单 / 同一活动领券：合并到已有未使用的领券记录，避免「我的领券」重复堆积
  try {
    const mine = await store.findBy('claims', 'userId', user.id);
    const dup = (mine || []).filter(c => c && c.status === 'claimed' && (
      (doc.activityId && c.activityId === doc.activityId) ||
      (doc.productId && c.productId === doc.productId && (doc.kind === 'coupon' || c.kind === 'coupon' || c.kind === doc.kind))
    ));
    const target = dup.find(c => c.kind === 'coupon') || dup[0];
    if (target) {
      const patch = Object.assign({}, doc, {
        id: target.id,
        kind: target.kind === 'coupon' ? 'coupon' : doc.kind,
        claimedAt: target.claimedAt || doc.claimedAt,
        updatedAt: now
      });
      if (target.kind === 'coupon') {
        patch.couponKey = target.couponKey || doc.couponKey || null;
        patch.couponLink = target.couponLink || doc.couponLink || null;
        patch.discountCents = target.discountCents || doc.discountCents || 0;
        patch.quotaCents = target.quotaCents || doc.quotaCents || 0;
      }
      const updated = await store.update('claims', target.id, patch);
      return updated || Object.assign({}, target, patch);
    }
  } catch (e) { /* 合并失败则继续新增记录 */ }
  try {
    return await store.insert('claims', id, doc);
  } catch (e) {
    if (e && e.code === 'CONFLICT') return store.get('claims', id);
    throw e;
  }
}

function couponClaimId(userId, productId, couponKey) {
  const h = crypto.createHash('sha1')
    .update(String(userId) + '|' + String(productId) + '|' + String(couponKey))
    .digest('hex').slice(0, 24);
  return `clm_cp_${h}`;
}

/**
 * 用户在本平台详情页领取电商优惠券（如京东券）：
 * - 按用户 + 商品 + 券做幂等记录，重复点击返回已领取（already=true），不会重复入账；
 * - 记录进入「我的领券」，后续可通过「去使用」回本平台下单并累计返利。
 */
async function claimProductCoupon(ctx, user, productId, input = {}) {
  const store = ctx && ctx.store;
  if (!store) throw badRequest('数据存储不可用');
  if (!user || !user.id) throw badRequest('请先登录');
  const pid = String(productId || '').trim();
  const product = await store.get('products', pid);
  if (!product || product.status !== 'active') throw notFound('商品不存在或已下架');
  const list = Array.isArray(product.couponList) ? product.couponList : [];
  const wantLink = String((input && input.link) || '').trim();
  const raw = wantLink
    ? list.find(c => c && String(c.link || '').trim() === wantLink)
    : list[Number(input && input.index)];
  if (!raw) throw badRequest('优惠券不存在或已失效');
  const link = String(raw.link || '').trim();
  if (!/^https:\/\//i.test(link)) throw badRequest('该优惠券暂不支持在本平台领取');
  const id = couponClaimId(user.id, product.id, link);
  const existing = await store.get('claims', id);
  if (existing) return { ok: true, already: true, claim: existing };
  const platform = String(product.platform || '').slice(0, 40) || '京东';
  const now = Date.now();
  const doc = {
    id,
    userId: user.id,
    promoterId: null,
    clickToken: null,
    sid: null,
    kind: 'coupon',
    productId: product.id,
    activityId: null,
    title: String(product.title || '优惠券').slice(0, 120),
    platform,
    scene: product.scene || 'ec',
    channelKey: product.channelKey || null,
    linkMode: 'coupon_link',
    actionType: 'coupon',
    actionLabel: '去' + platform + '下单使用',
    copyLabel: '复制领券链接',
    copyCode: '',
    targetAppId: null,
    miniPath: '',
    entryUrl: link,
    couponKey: link,
    couponLink: link,
    discountCents: Math.max(0, Number(raw.discountCents) || 0),
    quotaCents: Math.max(0, Number(raw.quotaCents) || 0),
    source: 'coupon_claim',
    attributionMode: 'ct',
    attributionLabel: '领券记录',
    status: 'claimed',
    statusLabel: STATUS_LABEL.claimed,
    orderId: null,
    orderIds: [],
    orderCount: 0,
    orderNo: null,
    orderStatus: null,
    savedCents: 0,
    rebateCents: 0,
    savedYuan: 0,
    rebateYuan: 0,
    claimedAt: now,
    orderedAt: null,
    updatedAt: now
  };
  try {
    const created = await store.insert('claims', id, doc);
    return { ok: true, already: false, claim: created };
  } catch (e) {
    if (e && e.code === 'CONFLICT') return { ok: true, already: true, claim: await store.get('claims', id) };
    throw e;
  }
}

function buyerRebateCents(order) {
  const snap = order && order.commissionSnapshot;
  if (snap && Array.isArray(snap.roles)) {
    const mine = snap.roles.find(r => r && r.userId === order.buyerId && r.role === 'buyer');
    let cents = mine ? Number(mine.amountCents) || 0 : 0;
    const pay = Number(order.payAmountCents) || 0;
    const partial = Number(order.partialRefundedCents) || 0;
    if (pay > 0 && partial > 0) cents = Math.max(0, Math.round(cents * (1 - partial / pay)));
    return cents;
  }
  return Number(order && order.creditedBeans) || 0;
}

async function ensureClaimForOrder(ctx, order) {
  const token = String(order && order.clickToken || '').trim();
  if (!token || !order.buyerId) return null;
  let click = null;
  try { click = await ctx.store.get('click_logs', token); } catch (e) { click = null; }
  if (!click || click.userId !== order.buyerId) return null;
  const now = Date.now();
  const id = claimIdFor(token);
  const doc = {
    id, userId: order.buyerId, promoterId: click.promoterId || null,
    clickToken: token, sid: String(click.sid || token),
    kind: click.activityId ? 'activity' : 'product',
    productId: order.productId || click.productId || null,
    activityId: click.activityId || null,
    title: String(order.productTitle || '优惠券订单').slice(0, 120),
    platform: String(order.platform || click.platform || '合作平台').slice(0, 40),
    scene: order.scene || null,
    channelKey: order.channelKey || click.channelKey || null,
    linkMode: click.linkMode || 'copy_code',
    actionType: null, actionLabel: String(click.actionLabel || '').slice(0, 120),
    copyLabel: String(click.copyLabel || '').slice(0, 40),
    copyCode: String(click.copyCode || '').slice(0, 300),
    targetAppId: click.targetAppId || null, miniPath: String(click.miniPath || '').slice(0, 300),
    entryUrl: String(click.entryUrl || '').slice(0, 500),
    source: String(click.source || '').slice(0, 60),
    attributionMode: 'ct', attributionLabel: ATTRIBUTION_LABEL.ct,
    status: 'ordered', statusLabel: '已下单',
    orderId: null, orderIds: [], orderCount: 0, orderNo: null, orderStatus: null,
    savedCents: 0, rebateCents: 0, savedYuan: 0, rebateYuan: 0,
    claimedAt: click.createdAt || order.createdAt || now,
    orderedAt: order.createdAt || now, updatedAt: now
  };
  try {
    return await ctx.store.insert('claims', id, doc);
  } catch (e) {
    if (e && e.code === 'CONFLICT') return ctx.store.get('claims', id);
    throw e;
  }
}

/**
 * 订单回传后同步领券记录状态（已下单 / 待审核 / 已返利 / 已退款）及关联订单与返利金额。
 * 尽量幂等，可重复调用。
 */
async function syncOrder(ctx, order) {
  if (!ctx || !ctx.store || !order || !order.clickToken) return null;
  const store = ctx.store;
  let list = [];
  try { list = await store.findBy('claims', 'clickToken', order.clickToken); } catch (e) { list = []; }
  if (!list || !list.length) {
    const created = await ensureClaimForOrder(ctx, order).catch(() => null);
    if (!created) return null;
    list = [created];
  }
  const claim = list[0];
  const mapped = ORDER_STATUS_CLAIM[order.status] || { status: 'ordered', label: '已下单' };
  const rebateCents = buyerRebateCents(order);
  const savedCents = Math.max(0, Number(order.savedCents) || 0);
  const orderIds = Array.isArray(claim.orderIds) ? claim.orderIds.slice() : [];
  if (!orderIds.includes(order.id)) orderIds.push(order.id);
  const patch = {
    status: mapped.status,
    statusLabel: mapped.label,
    orderId: order.id,
    orderIds: orderIds.slice(-20),
    orderCount: Math.max(Number(claim.orderCount) || 0, orderIds.length),
    orderNo: order.orderNo || claim.orderNo || null,
    orderStatus: order.status,
    orderStatusLabel: mapped.label,
    savedCents,
    savedYuan: yuan(savedCents),
    rebateCents,
    rebateYuan: yuan(rebateCents),
    orderedAt: claim.orderedAt || order.createdAt || Date.now(),
    updatedAt: Date.now()
  };
  try {
    return await store.update('claims', claim.id, patch);
  } catch (e) {
    return null;
  }
}

function sortDesc(a, b) {
  return (b.claimedAt || 0) - (a.claimedAt || 0);
}

async function listUserClaims(ctx, user, query = {}) {
  const store = ctx.store;
  const all = await store.findBy('claims', 'userId', user.id);
  const status = String(query.status || '').trim();
  const scene = String(query.scene || '').trim();
  const kind = String(query.kind || '').trim();
  const platform = String(query.platform || '').trim();
  const productId = String(query.productId || '').trim();
  const activityId = String(query.activityId || '').trim();
  let list = (all || []).slice();
  if (status) list = list.filter(c => c.status === status);
  if (scene) list = list.filter(c => c.scene === scene);
  if (kind) list = list.filter(c => c.kind === kind);
  if (platform) list = list.filter(c => c.platform === platform);
  if (productId) list = list.filter(c => c.productId === productId);
  if (activityId) list = list.filter(c => c.activityId === activityId);
  list.sort(sortDesc);
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
  const offset = Math.max(0, Number(query.offset) || 0);
  const items = list.slice(offset, offset + limit).map(c => Object.assign({}, c, {
    savedYuan: yuan(c.savedCents),
    rebateYuan: yuan(c.rebateCents)
  }));
  const stats = {
    total: (all || []).length,
    claimed: 0,
    ordered: 0,
    completed: 0,
    refunded: 0,
    savedCents: 0,
    rebateCents: 0,
    savedYuan: 0,
    rebateYuan: 0
  };
  for (const c of all || []) {
    if (stats[c.status] !== undefined) stats[c.status] += 1;
    stats.savedCents += Number(c.savedCents) || 0;
    stats.rebateCents += Number(c.rebateCents) || 0;
  }
  stats.savedYuan = yuan(stats.savedCents);
  stats.rebateYuan = yuan(stats.rebateCents);
  return { total: list.length, limit, offset, items, stats };
}

module.exports = {
  recordLinkClaim,
  claimProductCoupon,
  syncOrder,
  listUserClaims,
  ATTRIBUTION_LABEL,
  STATUS_LABEL
};
