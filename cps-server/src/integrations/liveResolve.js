'use strict';

/**
 * 实时商品查询（“粘贴链接查返利”用）：
 * - 目前覆盖已接入直连渠道中支持按商品 ID 查询的适配器（京东、淘宝）；
 * - 权限未开通 / 配置缺失 / 商品不存在时返回结构化状态，由调用方降级到本地商品库，不影响查询主流程；
 * - 命中后按渠道同步相同字段口径写入商品库，后续商品详情、转链、订单归因可直接复用现有链路；
 * - 权限类失败做短时内存缓存，避免每次粘贴都重复请求上游。
 */
const channelAdapters = require('./channelAdapters');
const { decryptField } = require('../security/crypto');

const PERMISSION_CACHE_MS = 60 * 60 * 1000;
const PRODUCT_CACHE_MS = 10 * 60 * 1000;
const permissionCache = new Map();

/** 解密渠道配置中的密文字段（与 channelSync.plainChannelConfig 口径一致） */
function decryptChannelConfig(ctx, channel) {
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

const unionCache = new Map();

/** 测试或权限变更后清理负缓存 */
function resetLiveResolveCache() {
  permissionCache.clear();
  unionCache.clear();
}

function buildLiveProductDoc(key, channel, adapter, norm, now) {
  const externalId = String(norm.externalId);
  const id = `${key}_${externalId}`.slice(0, 80);
  const scene = norm.scene || adapter.productScene || 'ec';
  const platform = adapter.productPlatform || (channel && (channel.shortName || channel.name)) || key;
  const priceCents = Math.max(0, Number(norm.priceCents) || 0);
  const commissionCents = Math.max(0, Number(norm.commissionCents) || 0);
  const tags = Array.isArray(norm.tags) ? norm.tags.slice(0, 4) : [];
  return {
    id,
    scene,
    platform,
    channelKey: key,
    channelType: (channel && channel.type) || 'direct',
    title: norm.title,
    spec: norm.spec || (scene === 'ec' ? '' : '优惠套餐 · 以商家页面为准'),
    priceCents,
    origPriceCents: Math.max(priceCents, Number(norm.origPriceCents) || 0),
    couponCents: Math.max(0, Number(norm.couponCents) || 0),
    cGrossCents: commissionCents,
    feeRateBps: 0,
    otherDeductCents: 0,
    netCCents: commissionCents,
    imageUrl: norm.imageUrl || '',
    category: norm.category || '',
    sold: norm.sold || '',
    brand: norm.brand || '',
    storeName: norm.storeName || '',
    rating: norm.rating || '',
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
    materialUrl: norm.materialUrl || '',
    itemId: norm.itemId || '',
    skuId: norm.skuId || '',
    tags: tags.length ? tags : ['精选优惠'],
    validity: norm.validity || '',
    pkgSpec: norm.pkgSpec || '',
    availablePoiNum: 0,
    availablePoiCityNum: 0,
    city: '',
    distanceKm: null,
    distanceText: '',
    deliveryFeeCents: 0,
    deliveryDuration: 0,
    minOrderCents: 0,
    groupbuy: scene === 'groupbuy',
    catalogScope: 'city',
    nearbyGrid: '',
    platformItemId: String(norm.skuId || norm.externalId),
    tbkClickUrl: norm.tbkClickUrl || '',
    tbkCouponUrl: norm.tbkCouponUrl || '',
    spuKey: `${String(key).toUpperCase()}-${externalId}`,
    source: 'live_resolve',
    emoji: '🛍️',
    status: 'active',
    createdAt: now,
    updatedAt: now
  };
}

/**
 * 按平台 + 商品 ID 实时查询商品，并在命中后写入商品库。
 * 返回 { status: 'resolved' | 'permission_denied' | 'not_configured' | 'not_found' | 'unsupported' | 'invalid' | 'error', product?, reason? }
 */
async function resolveProductByItemId(ctx, { platformKey, itemId, channel, timeoutMs } = {}) {
  const key = String(platformKey || '').trim();
  const id = String(itemId || '').trim();
  if (!key || !id) return { status: 'unsupported' };
  const adapter = channelAdapters.getAdapter(key);
  if (!adapter || typeof adapter.fetchProductByItemId !== 'function') return { status: 'unsupported' };
  if (!channel || channel.status !== 'connected' || channel.guideOnly) return { status: 'not_configured' };
  const cached = permissionCache.get(key);
  if (cached && cached.exp > Date.now()) return { status: 'permission_denied', reason: cached.reason };
  // 同商品 10 分钟内已实时查到过：直接复用商品库结果，避免重复请求上游
  const preId = `${key}_${id}`.slice(0, 80);
  const preExisting = await ctx.store.get('products', preId);
  if (preExisting) {
    if (preExisting.status !== 'active' || preExisting.manual) return { status: 'not_found', reason: 'existing_unavailable' };
    if (Date.now() - (Number(preExisting.updatedAt) || 0) < PRODUCT_CACHE_MS) return { status: 'resolved', product: preExisting, cached: true };
  }
  const config = decryptChannelConfig(ctx, channel);
  let res = null;
  try {
    res = await channelAdapters.fetchChannelProductByItemId(key, {
      config, itemId: id,
      fetchImpl: ctx.fetchImpl,
      timeoutMs: Math.min(Number(timeoutMs) || Number(ctx.liveResolveTimeoutMs) || 6000, 12000)
    });
  } catch (e) {
    const msg = String((e && e.message) || e || '');
    if (e && (e.permission || e.code === 'PERMISSION_DENIED' || /权限|permission/i.test(msg))) {
      permissionCache.set(key, { reason: msg.slice(0, 120), exp: Date.now() + PERMISSION_CACHE_MS });
      return { status: 'permission_denied', reason: msg.slice(0, 160) };
    }
    if (e && (e.notFound || /未查询到|无结果|not\s*found/i.test(msg))) return { status: 'not_found', reason: msg.slice(0, 160) };
    if (e && (e.notConfigured || /缺少必要配置|未配置/.test(msg))) return { status: 'not_configured', reason: msg.slice(0, 160) };
    return { status: 'error', reason: msg.slice(0, 160) };
  }
  if (!res || res.supported === false) return { status: 'unsupported' };
  const rawItems = Array.isArray(res.items) ? res.items : [];
  if (!rawItems.length) return { status: 'not_found', source: res.source || '' };
  let norm = null;
  try {
    norm = adapter.normalizeProduct.call(adapter, rawItems[0], { platform: adapter.productPlatform, scene: adapter.productScene || 'ec' });
  } catch (e) {
    norm = null;
  }
  if (!norm || !norm.externalId || !norm.title) return { status: 'invalid', source: res.source || '' };
  // 防止上游未按条件过滤时返回了其他商品
  if (String(norm.externalId) !== id && String(norm.skuId || '') !== id) return { status: 'not_found', source: res.source || '' };
  const now = Date.now();
  const doc = buildLiveProductDoc(key, channel, adapter, norm, now);
  const existing = await ctx.store.get('products', doc.id);
  if (existing) {
    if (existing.status !== 'active' || existing.manual) return { status: 'not_found', reason: 'existing_unavailable' };
    const patch = Object.assign({}, doc);
    delete patch.id;
    patch.createdAt = existing.createdAt || now;
    await ctx.store.update('products', existing.id, patch, { expectedVersion: existing._v });
    const fresh = await ctx.store.get('products', existing.id);
    return { status: 'resolved', product: fresh || { ...existing, ...patch }, source: res.source || '' };
  }
  await ctx.store.insert('products', doc.id, doc);
  return { status: 'resolved', product: doc, source: res.source || '' };
}

/**
 * 全网链接识别（香折联盟 v2 open/union）：用户粘贴纯链接/口令且本地未命中时，
 * 尝试解析出商品标题、价格、图片，用于回查本地返利目录或给出“已识别但未收录”的明确提示。
 * 失败结果短时缓存 60 秒，成功缓存 10 分钟，避免同一链接反复请求上游。
 */
async function resolveUnionText(ctx, { text, channel, timeoutMs } = {}) {
  const raw = String(text || '').trim().slice(0, 300);
  if (!raw) return null;
  const hit = unionCache.get(raw);
  if (hit && hit.exp > Date.now()) return hit.val;
  const adapter = channelAdapters.getAdapter('haojingke');
  if (!adapter || typeof adapter.parseUnionText !== 'function') return null;
  // 仅导购渠道（如香折联盟，未接入订单回传）不可用于下单返利，但其全网链接识别仅解析商品标题，仍可复用
  if (!channel || channel.status !== 'connected') return null;
  const config = decryptChannelConfig(ctx, channel);
  if (!config.apiKey) return null;
  let val = null;
  try {
    const res = await adapter.parseUnionText.call(adapter, {
      config, text: raw, extendId: config.extendId,
      fetchImpl: ctx.fetchImpl,
      timeoutMs: Math.min(Number(timeoutMs) || 4500, 6000)
    });
    if (res && res.ok) {
      const okEntry = (res.entries || []).find(x => x.status === 'ok' && x.title);
      if (okEntry) val = okEntry;
    }
  } catch (e) { val = null; }
  unionCache.set(raw, { val, exp: Date.now() + (val ? 10 * 60 * 1000 : 60 * 1000) });
  if (unionCache.size > 300) unionCache.delete(unionCache.keys().next().value);
  return val;
}

module.exports = {
  resolveProductByItemId,
  resolveUnionText,
  buildLiveProductDoc,
  resetLiveResolveCache
};
