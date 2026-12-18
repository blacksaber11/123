'use strict';

const { badRequest, notFound, conflict, newId, yuan, safeJsonParse } = require('../util');
const { findChannelDef, displayPlatform } = require('../domain/channels');
const { floorBps } = require('../domain/commission');
const { getCommissionConfig, getPromoterLevels, getProductPolicy, audit, verifyDualReview } = require('./config');
const deeplinkSvc = require('./deeplink');

const INTERNAL_PRODUCT_FIELDS = ['netCCents', 'cGrossCents', 'feeRateBps', 'otherDeductCents', 'channelKey', 'channelType'];

async function channelMap(storeOrTx) {
  const channels = await storeOrTx.list('channels');
  const map = {};
  for (const c of channels) map[c.key] = c;
  return map;
}

async function cachedChannels(ctx) {
  if (ctx && ctx.cache) {
    return ctx.cache.getOrSet('catalog:channels', 10000, () => channelMap(ctx.store));
  }
  return channelMap(ctx.store || ctx);
}

function isChannelSellable(ch) {
  return !!(ch && ch.status === 'connected' && !ch.guideOnly);
}

function sellableChannelKeys(channels) {
  return Object.keys(channels || {}).filter(k => isChannelSellable(channels[k]));
}

function sellablePlatformLabels(channels) {
  const labels = new Set(['合作平台']);
  for (const [key, ch] of Object.entries(channels || {})) {
    if (!isChannelSellable(ch)) continue;
    const def = findChannelDef(key);
    if (def) { labels.add(def.shortName); labels.add(def.name); labels.add(displayPlatform(def, null)); }
    if (ch.shortName) labels.add(ch.shortName);
    if (ch.name) labels.add(ch.name);
  }
  return labels;
}

function policyFingerprint(policy) {
  const p = policy || {};
  return `${p.onlyConnectedPlatforms === false ? 0 : 1}${p.allowNoCouponProducts === false ? 0 : 1}${p.noCouponRebateEnabled === false ? 0 : 1}${p.strictCompare === false ? 0 : 1}`;
}

/* 用户维度缓存键：避免不同等级 / 团队 / 专属佣金覆盖的用户复用同一份预估结果 */
function userCacheTag(user) {
  if (!user) return '0';
  const u = user;
  const ov = u.commissionOverride && typeof u.commissionOverride === 'object' ? u.commissionOverride : {};
  const teamActive = (u.teamId || (u.isLeader && u.leaderTeamId)) ? 1 : 0;
  return [
    u.opened ? 1 : 0,
    Number(u.level) || 1,
    teamActive,
    ov.rSelfBps == null ? '' : ov.rSelfBps,
    ov.rShareBps == null ? '' : ov.rShareBps,
    ov.rShareTeamBps == null ? '' : ov.rShareTeamBps,
    ov.startsAt || '',
    ov.expiresAt || ''
  ].join(':');
}

function userProductView(p, { user, config, channels, levels, policy, nowMs }) {
  const ch = channels[p.channelKey] || null;
  const def = findChannelDef(p.channelKey) || (ch ? { type: ch.type, shortName: ch.shortName || ch.name } : null);
  const pending = !!(p.pending || !isChannelSellable(ch) || p.status !== 'active' || ch.status === 'pending' || ch.status === 'sandbox' && false);
  const onlyConnected = !policy || policy.onlyConnectedPlatforms !== false;
  const outPlatform = pending && p.platformPendingLabel ? p.platformPendingLabel : (def ? displayPlatform(def, p.platform) : (p.channelType === 'aggregator' ? '合作平台' : (p.platform || '合作平台')));
  let compares = (p.compares || []).map(c => ({ platform: c.platform, price: c.pending || c.price == null ? null : yuan(c.priceCents != null ? c.priceCents : Math.round(Number(c.price) * 100)), pending: !!c.pending, note: c.note || '' }));
  if (onlyConnected) {
    // 仅保留已接入且可售平台的比价项，未接入平台不展示价格
    const labels = sellablePlatformLabels(channels);
    labels.add(outPlatform);
    compares = compares.filter(c => !c.pending && labels.has(c.platform));
  }
  const hasCoupon = (p.couponCents || 0) > 0;
  const cap = deeplinkSvc.productLinkCapability(p);
  const actionMeta = deeplinkSvc.productActionMeta(p);
  const out = {
    id: p.id,
    scene: p.scene,
    platform: outPlatform,
    title: p.title,
    spec: p.spec || '',
    emoji: p.emoji || '',
    imageBg: p.imageBg || '',
    tags: p.tags || [],
    category: p.category || '',
    sold: p.sold || '',
    storeId: p.storeId, storeName: p.storeName, storeAddr: p.storeAddr, city: p.city, pkgSpec: p.pkgSpec,
    hotelId: p.hotelId, hotelName: p.hotelName, roomId: p.roomId, roomName: p.roomName, roomSpec: p.roomSpec, spuKey: p.spuKey,
    groupbuy: !!p.groupbuy, stores: p.stores, validity: p.validity, brand: p.brand,
    pending,
    hasCoupon,
    linkMode: deeplinkSvc.productHasDirectLink(p) ? 'direct' : (cap === 'copy_code' ? 'copy_code' : 'generic'),
    linkCapability: cap,
    actionType: actionMeta.actionType,
    actionLabel: actionMeta.actionLabel,
    capabilityLabel: actionMeta.capabilityLabel,
    price: pending ? null : yuan(p.priceCents),
    origPrice: pending ? null : yuan(p.origPriceCents),
    coupon: pending ? null : yuan(p.couponCents || 0),
    compares,
    updatedAt: p.updatedAt
  };
  if (!out.compares.length && !pending) out.compares = [{ platform: out.platform, price: out.price, pending: false, note: hasCoupon ? '券后价' : '日常价 · 无券' }];
  if (!out.compares.length && pending) out.compares = [{ platform: out.platform, price: null, pending: true, note: '待接入' }];
  if (user && !pending) {
    // 自购返现对所有登录用户开放（无需开通推客）；只返回预计到账金豆金额，不暴露比例、平台佣金基数与内部字段
    // 无券商品（coupon=0）只要净佣金 > 0 且策略允许，同样按分润规则返利
    const rebateAllowed = hasCoupon || !policy || policy.noCouponRebateEnabled !== false;
    if (rebateAllowed) {
      const cfg = config;
      const lv = user.level || 1;
      const ov = user.commissionOverride && typeof user.commissionOverride === 'object' ? user.commissionOverride : null;
      const nowTs = Date.now();
      const ovActive = ov && (!ov.startsAt || Number(ov.startsAt) <= nowTs) && (!ov.expiresAt || Number(ov.expiresAt) > nowTs);
      const pickBps = (key) => {
        const raw = ovActive ? Number(ov[key]) : NaN;
        return Number.isInteger(raw) && raw >= 0 && raw <= 5000 ? raw : null;
      };
      const ovSelf = pickBps('rSelfBps');
      const rate = ovSelf !== null ? ovSelf : cfg.rSelf[lv];
      const beans = Math.floor((p.netCCents * rate) / 10000);
      out.estimateBeans = beans;
      out.estimateAmount = yuan(beans);
      // 分享预估：仅对已开通推客的用户返回其本人可得的预计金额（服务端计算，不暴露比例）
      if (user.opened) {
        const useTeam = !!(user.teamId || (user.isLeader && user.leaderTeamId));
        const ovNormal = pickBps('rShareBps');
        const ovTeam = pickBps('rShareTeamBps');
        let shareRate;
        if (useTeam) {
          const chosen = ovTeam !== null ? ovTeam : ovNormal;
          shareRate = chosen !== null ? chosen : Number(cfg.rShareTeam[lv]);
        } else {
          shareRate = ovNormal !== null ? ovNormal : Number(cfg.rShareNormal[lv]);
        }
        const shareBeans = Math.floor((p.netCCents * shareRate) / 10000);
        out.shareEstimateBeans = shareBeans;
        out.shareEstimateAmount = yuan(shareBeans);
      }
    }
  }
  if (pending) out.pendingLabel = '待接入';
  return out;
}

async function listProductsPublic(ctx, user, query = {}) {
  const page = Math.max(1, Number(query.page) || 1);
  const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 20));
  const sort = query.sort || 'default';
  const orderBy = (sort === 'price_asc' || sort === 'price_desc') ? 'priceCents' : (sort === 'beans' ? 'netCCents' : 'sortWeight');
  const orderDir = sort === 'price_asc' ? 'asc' : (sort === 'price_desc' ? 'desc' : 'desc');
  const keyword = String(query.keyword || '').trim().slice(0, 60);
  const where = { status: 'active' };
  if (query.scene) where.scene = String(query.scene).slice(0, 40);
  if (query.platform) where.platform = String(query.platform).slice(0, 40);
  if (query.category) where.category = String(query.category).slice(0, 40);
  const channelKey = query.channelKey ? String(query.channelKey).slice(0, 40) : '';
  if (channelKey) where.channelKey = channelKey;
  const policy = await getProductPolicy(ctx.store);
  const userCtx = userCacheTag(user);
  const cacheKey = `catalog:list:${userCtx}:${policyFingerprint(policy)}:${JSON.stringify([where.scene || '', where.platform || '', where.category || '', where.channelKey || '', keyword.toLowerCase(), sort, page, pageSize])}`;
  return ctx.cache.getOrSet(cacheKey, 10000, async () => {
    const channels = await cachedChannels(ctx);
    const spec = {
      where,
      search: keyword ? { keyword, fields: ['title', 'spec', 'brand', 'platform', 'category'] } : undefined,
      orderBy, orderDir, limit: pageSize, offset: (page - 1) * pageSize
    };
    if (policy.onlyConnectedPlatforms !== false) {
      const sellable = sellableChannelKeys(channels);
      if (channelKey) {
        if (!sellable.includes(channelKey)) return { total: 0, page, pageSize, items: [] };
      } else if (sellable.length === 0) {
        return { total: 0, page, pageSize, items: [] };
      } else {
        spec.in = { channelKey: sellable };
      }
    }
    if (policy.allowNoCouponProducts === false) spec.range = { couponCents: { gt: 0 } };
    const res = await ctx.store.query('products', spec);
    const config = await getCommissionConfig(ctx.store);
    const enrichedUser = user ? { ...user, teamActiveSelf: !!user.teamId } : null;
    const items = res.items
      .filter(p => !p.synthetic)
      .map(p => userProductView(p, { user: enrichedUser, config, channels, policy, nowMs: Date.now() }))
      .filter(v => !v.pending && v.price != null);
    return { total: res.total, page, pageSize, items, policy: { allowNoCouponProducts: policy.allowNoCouponProducts !== false, noCouponRebateEnabled: policy.noCouponRebateEnabled !== false } };
  });
}

async function getProductPublic(ctx, user, id) {
  const { store } = ctx;
  const policy = await getProductPolicy(store);
  const userCtx = userCacheTag(user);
  const cached = await ctx.cache.getOrSet(`catalog:product:${id}:${userCtx}:${policyFingerprint(policy)}`, 15000, async () => {
    const p = await store.get('products', id);
    if (!p || p.status === 'deleted' || p.synthetic) return null; // 负缓存防穿透
    const channels = await cachedChannels(ctx);
    const config = await getCommissionConfig(store);
    const enrichedUser = user ? { ...user, teamActiveSelf: !!user.teamId } : null;
    const view = userProductView(p, { user: enrichedUser, config, channels, policy, nowMs: Date.now() });
    const visible = x => !policy || policy.onlyConnectedPlatforms === false || !userProductView(x, { user: null, config, channels, policy }).pending;
    if (p.spuKey) {
      const related = (await store.findBy('products', 'spuKey', p.spuKey)).filter(x => x.id !== p.id && x.status === 'active' && visible(x));
      view.sameSpu = related.map(x => userProductView(x, { user: enrichedUser, config, channels, policy }));
    }
    if (p.storeId) {
      const related = (await store.findBy('products', 'storeId', p.storeId)).filter(x => x.scene === 'waimai' && x.id !== p.id && x.status === 'active' && visible(x));
      view.sameStore = related.map(x => userProductView(x, { user: enrichedUser, config, channels, policy }));
    }
    return view;
  });
  if (cached === null) throw notFound('商品不存在');
  return cached;
}

async function getCompare(ctx, user, query) {
  const { store } = ctx;
  const type = query.type || 'spu';
  const key = String(query.key || '').trim();
  if (!key) throw badRequest('缺少比价标识 key');
  if (!['spu', 'waimai', 'hotel', 'groupbuy'].includes(type)) throw badRequest('比价类型不合法');
  const policy = await getProductPolicy(store);
  const userCtx = userCacheTag(user);
  return ctx.cache.getOrSet(`catalog:compare:${type}:${key}:${userCtx}:${policyFingerprint(policy)}`, 15000, async () => {
    const channels = await cachedChannels(ctx);
    const config = await getCommissionConfig(store);
    const enrichedUser = user ? { ...user, teamActiveSelf: !!user.teamId } : null;
    const sellable = sellableChannelKeys(channels);
    const onlyConnected = policy.onlyConnectedPlatforms !== false;
    let items = [];
    // 严格同款比价：spu 用 spuKey、外卖用同店 storeId、酒店用同房型 roomId/spuKey、团购用同套餐 spuKey
    if (type === 'spu') items = (await store.findBy('products', 'spuKey', key)).filter(p => p.status === 'active');
    else if (type === 'waimai') items = (await store.findBy('products', 'storeId', key)).filter(p => p.scene === 'waimai' && p.status === 'active');
    else if (type === 'hotel') {
      items = [...(await store.findBy('products', 'roomId', key)), ...(await store.findBy('products', 'spuKey', key))];
      const seen = new Set(); items = items.filter(p => !seen.has(p.id) && seen.add(p.id));
    } else if (type === 'groupbuy') items = (await store.findBy('products', 'spuKey', key)).filter(p => p.scene === 'groupbuy' && p.status === 'active');
    items = items.filter(p => !p.synthetic);
    if (onlyConnected) {
      if (sellable.length === 0) items = [];
      else items = items.filter(p => sellable.includes(p.channelKey));
    }
    if (policy.allowNoCouponProducts === false) items = items.filter(p => (p.couponCents || 0) > 0);
    const views = items.map(p => userProductView(p, { user: enrichedUser, config, channels, policy })).filter(v => !v.pending && v.price != null);
    const cheapest = views.slice().sort((a, b) => (a.price - (a.estimateAmount || 0)) - (b.price - (b.estimateAmount || 0)))[0] || null;
    return { type, key, strictSameProduct: policy.strictCompare !== false, cheapestId: cheapest ? cheapest.id : null, items: views };
  });
}

async function searchProducts(ctx, user, query = {}) {
  const kw = String(query.q || query.keyword || '').trim();
  if (!kw) throw badRequest('请输入搜索关键词');
  if (kw.length > 60) throw badRequest('关键词过长');
  const res = await listProductsPublic(ctx, user, { ...query, keyword: kw, pageSize: query.pageSize || 30 });
  return { keyword: kw, ...res };
}


async function getHomeCatalog(ctx, user) {
  const userCtx = userCacheTag(user);
  const policy = await getProductPolicy(ctx.store);
  return ctx.cache.getOrSet(`catalog:home:${userCtx}:${policyFingerprint(policy)}`, 10000, async () => {
    const slot = await ctx.store.get('resource_slots', 'home_main');
    const ids = ((slot && slot.productIds) || []).slice(0, 20);
    const channels = await cachedChannels(ctx);
    const config = await getCommissionConfig(ctx.store);
    const enrichedUser = user ? { ...user, teamActiveSelf: !!user.teamId } : null;
    const onlyConnected = policy.onlyConnectedPlatforms !== false;
    const products = [];
    for (const id of ids) {
      const p = await ctx.store.get('products', id);
      if (!p || p.status !== 'active' || p.synthetic) continue;
      if (onlyConnected && !isChannelSellable(channels[p.channelKey])) continue;
      if (policy.allowNoCouponProducts === false && !(p.couponCents > 0)) continue;
      const view = userProductView(p, { user: enrichedUser, config, channels, policy, nowMs: Date.now() });
      if (!view.pending && view.price != null) products.push(view);
    }
    if (products.length === 0) {
      const list = await listProductsPublic(ctx, user, { pageSize: 10 });
      products.push(...list.items);
    }
    const activities = await listActivities(ctx, { publicOnly: true });
    return {
      products,
      activities: activities.map(a => ({ id: a.id, title: a.title, scene: a.scene, faceValue: a.faceValue, rules: a.rules, endAt: a.endAt }))
    };
  });
}

const PLATFORM_RULES = [
  { key: 'taobao', label: '淘宝', test: /(?:taobao\.com|tmall\.com|m\.tb\.cn|tb\.cn|淘宝|天猫|淘口令|￥[0-9A-Za-z]{8,}￥)/i },
  { key: 'jd', label: '京东', test: /(?:jd\.com|3\.cn|京东)/i },
  { key: 'pdd', label: '拼多多', test: /(?:pinduoduo\.com|yangkeduo\.com|拼多多|多多进宝)/i },
  { key: 'douyin_local', label: '抖音团购', test: /(?:life\.douyin\.com|抖音团购|抖音生活服务|团购分销)/i },
  { key: 'douyin_ec', label: '抖音电商', test: /(?:douyin\.com|jinritemai\.com|抖音电商|精选联盟|抖音)/i },
  { key: 'fliggy', label: '飞猪', test: /(?:fliggy\.com|飞猪)/i },
  { key: 'meituan', label: '美团', test: /(?:meituan\.com|dianping\.com|美团)/i },
  { key: 'vipshop', label: '唯品会', test: /(?:vip\.com|唯品会)/i },
  { key: 'jutuike', label: '聚推客', test: /(?:jutuike|聚推客)/i }
];

function detectPastePlatform(text) {
  const s = String(text || '');
  return PLATFORM_RULES.find(r => r.test.test(s)) || null;
}

function extractPasteItem(text, platformKey) {
  const s = String(text || '');
  const pick = (re) => { const m = s.match(re); return m ? m[1] : null; };
  let itemId = null;
  let token = null;
  if (platformKey === 'taobao') {
    itemId = pick(/[?&](?:id|item_id|itemId)=(\d{5,})/i) || pick(/\/item\/(\d{5,})/i);
    token = pick(/￥([A-Za-z0-9]{8,})￥/) || pick(/[€₤₳]([A-Za-z0-9]{8,})[€₤₳]/);
  } else if (platformKey === 'jd') {
    itemId = pick(/item\.jd\.com\/(\d{5,})\.html/i) || pick(/[?&](?:sku|skuId|wareId)=(\d{5,})/i);
  } else if (platformKey === 'pdd') {
    itemId = pick(/[?&](?:goods_id|goodsId)=(\d{5,})/i) || pick(/\/goods(?:_detail)?\/(\d{5,})/i);
  } else {
    itemId = pick(/[?&](?:deal_id|dealId|spu_id|sku_id|goods_id|goodsId|item_id|id)=(\d{5,})/i);
  }
  return { itemId, token };
}

function cleanPasteKeyword(text) {
  return String(text || '')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/￥[^￥]{4,}￥/g, ' ')
    .replace(/[€₤₳][^€₤₳]{4,}[€₤₳]/g, ' ')
    .replace(/[【】\[\]()（）]/g, ' ')
    .replace(/(?:淘宝|天猫|京东|拼多多|美团|抖音|飞猪|唯品会|聚推客|复制|打开|口令|链接|领券|优惠券)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 50);
}

async function lookupPaste(ctx, user, input) {
  const text = String(input.text || '').trim();
  if (!text) throw badRequest('请粘贴商品标题、链接或淘口令');
  if (text.length > 500) throw badRequest('内容过长');
  const policy = await getProductPolicy(ctx.store);
  if (policy.pasteLookupEnabled === false) throw badRequest('粘贴查券功能已临时关闭，请稍后再试');
  const channels = await cachedChannels(ctx);
  const connectedPlatforms = sellableChannelKeys(channels).map(key => {
    const def = findChannelDef(key);
    const ch = channels[key];
    return { key, name: (def && def.shortName) || ch.shortName || ch.name || key };
  });
  const rule = detectPastePlatform(text);
  const platformKey = rule ? rule.key : null;
  const sourcePlatform = rule ? rule.label : null;
  const { itemId, token } = rule ? extractPasteItem(text, platformKey) : { itemId: null, token: null };
  const cleaned = cleanPasteKeyword(text);
  const keyword = cleaned || text.replace(/https?:\/\/\S+/g, ' ').trim().slice(0, 20);
  const maxResults = Math.max(1, Math.min(50, Number(policy.lookupMaxResults) || 20));
  const base = {
    sourcePlatform, platformKey, itemId, token, keyword,
    connectedPlatforms,
    resolveMode: policy.dynamicResolveEnabled === false ? 'catalog_only' : 'connected_alliance_resolve',
    policy: {
      pasteLookupEnabled: policy.pasteLookupEnabled !== false,
      dynamicResolveEnabled: policy.dynamicResolveEnabled !== false,
      onlyConnectedPlatforms: policy.onlyConnectedPlatforms !== false,
      allowNoCouponProducts: policy.allowNoCouponProducts !== false,
      noCouponRebateEnabled: policy.noCouponRebateEnabled !== false,
      strictCompare: policy.strictCompare !== false
    }
  };
  if (platformKey) {
    const ch = channels[platformKey] || null;
    if (policy.onlyConnectedPlatforms !== false && !isChannelSellable(ch)) {
      return {
        ...base,
        connected: false,
        supported: false,
        matches: [],
        couponAvailable: false,
        reason: 'platform_not_connected',
        note: `${sourcePlatform}暂未接入或暂不可售，无法查券与返利；当前已接入：${connectedPlatforms.map(p => p.name).join('、') || '暂无'}`
      };
    }
    const chDef = findChannelDef(platformKey);
    const chName = (chDef && chDef.shortName) || (ch && (ch.shortName || ch.name)) || sourcePlatform;
    let matches = [];
    if (itemId) {
      const byItemRes = await ctx.store.query('products', {
        where: { platformItemId: itemId, channelKey: platformKey, status: 'active' },
        limit: maxResults, offset: 0
      });
      const byItem = byItemRes.items || [];
      if (byItem.length) {
        const config = await getCommissionConfig(ctx.store);
        const enrichedUser = user ? { ...user, teamActiveSelf: !!user.teamId } : null;
        matches = byItem.map(p => userProductView(p, { user: enrichedUser, config, channels, policy, nowMs: Date.now() })).filter(v => !v.pending && v.price != null);
      }
    }
    if (matches.length < maxResults) {
      const res = keyword
        ? await listProductsPublic(ctx, user, { keyword, channelKey: platformKey, pageSize: maxResults })
        : await listProductsPublic(ctx, user, { channelKey: platformKey, pageSize: maxResults });
      const seen = new Set(matches.map(m => m.id));
      for (const it of res.items) if (!seen.has(it.id)) { matches.push(it); seen.add(it.id); }
    }
    matches = matches.slice(0, maxResults);
    const couponAvailable = matches.some(m => m.hasCoupon);
    const noCouponCount = matches.filter(m => !m.hasCoupon).length;
    const notes = [`已在${chName}已接入商品中匹配 ${matches.length} 件`];
    if (matches.length && noCouponCount) {
      notes.push(policy.noCouponRebateEnabled === false ? '部分商品暂无优惠券' : '部分商品暂无优惠券，下单仍可按规则获得佣金返利');
    }
    if (!matches.length) notes.push('未匹配到已收录商品，可按商品标题关键词搜索或稍后重试');
    notes.push('已付款订单无法补佣；淘宝在微信内需复制淘口令');
    return { ...base, connected: true, supported: true, matches, couponAvailable, noCouponCount, note: notes.join('；') };
  }
  const result = keyword ? await listProductsPublic(ctx, user, { keyword, pageSize: maxResults }) : { total: 0, items: [] };
  return {
    ...base,
    connected: null,
    supported: true,
    matches: result.items,
    couponAvailable: result.items.some(m => m.hasCoupon),
    reason: 'keyword_search',
    note: connectedPlatforms.length
      ? `未识别到具体平台链接，已按关键词匹配 ${result.items.length} 件；支持粘贴${connectedPlatforms.map(p => p.name).join('/')}商品链接、淘口令或分享文案`
      : '当前暂无已接入可售平台，无法查券'
  };
}

function adminProductView(p, config) {
  const lv3 = config.rSelf[3];
  const levels = [1, 2, 3].map(lv => ({ level: lv, selfBeans: floorBps(p.netCCents || 0, config.rSelf[lv]), shareBeans: floorBps(p.netCCents || 0, config.rShare[lv]) }));
  return { ...p, price: yuan(p.priceCents), origPrice: yuan(p.origPriceCents), coupon: yuan(p.couponCents || 0), netC: yuan(p.netCCents || 0), cGross: yuan(p.cGrossCents || 0), linkCapability: deeplinkSvc.productLinkCapability(p), internalTrials: levels };
}

/* 商品镜像 / 指定商品直达字段校验与归一化 */
function normalizeMirrorFields(input) {
  const out = {};
  const has = k => input[k] !== undefined;
  if (has('mirrorAppId')) {
    const v = String(input.mirrorAppId == null ? '' : input.mirrorAppId).trim();
    if (v && !deeplinkSvc.isValidMiniAppId(v)) throw badRequest('目标小程序 AppID 格式不合法（wx 开头 18 位）');
    out.mirrorAppId = v;
  }
  if (has('mirrorPath')) {
    const v = deeplinkSvc.normalizeMiniPath(input.mirrorPath);
    if (v.length > 800) throw badRequest('小程序页面路径过长');
    out.mirrorPath = v;
  }
  if (has('productViewSign')) {
    const v = String(input.productViewSign == null ? '' : input.productViewSign).trim();
    if (v.length > 500) throw badRequest('productViewSign 过长');
    out.productViewSign = v;
  }
  if (has('copyCode')) {
    const v = String(input.copyCode == null ? '' : input.copyCode).trim();
    if (v.length > 300) throw badRequest('淘口令过长');
    out.copyCode = v;
  }
  const urlField = (key, name, allowScheme) => {
    if (!has(key)) return;
    const v = String(input[key] == null ? '' : input[key]).trim();
    if (!v) { out[key] = ''; return; }
    if (v.length > 1000) throw badRequest(`${name}过长`);
    if (/^(javascript|data|vbscript):/i.test(v) || /[\s<>"']/.test(v)) throw badRequest(`${name}不合法`);
    if (allowScheme) {
      if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) throw badRequest(`${name}需为完整链接（含协议头）`);
    } else if (!/^https?:\/\//i.test(v)) {
      throw badRequest(`${name}需以 http:// 或 https:// 开头`);
    }
    out[key] = v;
  };
  urlField('mirrorH5Url', '镜像 H5 链接', false);
  urlField('jumpUrl', '跳转链接', false);
  urlField('linkUrl', '链接', false);
  urlField('mirrorDeeplink', '镜像 Deeplink', true);
  urlField('deeplink', 'Deeplink', true);
  const intField = (key, name, allowed) => {
    if (!has(key)) return;
    const raw = input[key];
    if (raw === '' || raw === null || raw === undefined) { out[key] = ''; return; }
    const n = Number(raw);
    if (!Number.isInteger(n) || !allowed.includes(n)) throw badRequest(`${name}不合法`);
    out[key] = n;
  };
  intField('mirrorPlatform', '美团 platform', [1, 2]);
  intField('mirrorBizLine', '美团 bizLine', [1, 2, 3, 4, 5]);
  intField('mirrorLinkType', '美团 linkType', [1, 2, 3, 4, 5, 6]);
  return out;
}

async function adminListProducts(ctx, query = {}) {
  const page = Math.max(1, Number(query.page) || 1);
  const pageSize = Math.min(200, Math.max(1, Number(query.pageSize) || 50));
  const where = {};
  if (query.scene) where.scene = String(query.scene).slice(0, 40);
  if (query.channelKey) where.channelKey = String(query.channelKey).slice(0, 40);
  if (query.status) where.status = String(query.status).slice(0, 20);
  const keyword = String(query.keyword || '').trim().slice(0, 80);
  const res = await ctx.store.query('products', {
    where,
    search: keyword ? { keyword, fields: ['id', 'title', 'platform'] } : undefined,
    orderBy: 'updatedAt', orderDir: 'desc', limit: pageSize, offset: (page - 1) * pageSize
  });
  const config = await getCommissionConfig(ctx.store);
  return { total: res.total, page, pageSize, items: res.items.map(p => adminProductView(p, config)) };
}

async function adminCreateProduct(ctx, actor, input, meta = {}) {
  const { store } = ctx;
  const title = String(input.title || '').trim();
  const priceNum = Number(input.price);
  if (!title || title.length > 120) throw badRequest('商品标题不能为空且不超过 120 字');
  if (!Number.isFinite(priceNum) || priceNum < 0 || priceNum > 1000000) throw badRequest('商品价格不合法');
  const priceCents = Math.round(priceNum * 100);
  const origNum = input.origPrice !== undefined ? Number(input.origPrice) : priceNum;
  if (!Number.isFinite(origNum) || origNum < 0 || origNum > 1000000) throw badRequest('原价不合法');
  const couponNum = input.coupon !== undefined ? Number(input.coupon) : 0;
  if (!Number.isFinite(couponNum) || couponNum < 0 || couponNum > 1000000) throw badRequest('优惠券金额不合法');
  const feeRateBps = input.feeRateBps !== undefined ? Number(input.feeRateBps) : 0;
  if (!Number.isInteger(feeRateBps) || feeRateBps < 0 || feeRateBps > 10000) throw badRequest('渠道费率不合法');
  const cGrossNum = input.cGross !== undefined ? Number(input.cGross) : (input.netC !== undefined ? Number(input.netC) : 0);
  if (!Number.isFinite(cGrossNum) || cGrossNum < 0 || cGrossNum > 1000000) throw badRequest('毛佣金不合法');
  const netCCents = input.netC !== undefined ? Math.round(Number(input.netC) * 100) : Math.round(cGrossNum * (1 - feeRateBps / 10000) * 100);
  if (!Number.isFinite(netCCents) || netCCents < 0 || netCCents > 100000000) throw badRequest('净佣金不合法');
  if (priceCents > 100000000) throw badRequest('商品价格超出范围');
  const ch = await store.get('channels', String(input.channelKey || 'pdd'));
  if (!ch) throw badRequest('渠道不存在');
  const mirrorFields = normalizeMirrorFields(input);
  const nowMs = Date.now();
  return store.transaction(async (tx) => {
    // 商品佣金参数直接影响资金发放：必须由第二复核人（具备财务权限）授权
    await verifyDualReview(tx, actor, input, 'product_create', 'new_product');
    const id = input.id && /^[a-zA-Z0-9_-]{1,40}$/.test(input.id) ? input.id : newId('p');
    const exists = await tx.get('products', id);
    if (exists) throw conflict('商品 ID 已存在');
    const doc = await tx.insert('products', id, {
      scene: input.scene || 'ec',
      platform: input.platform || ch.shortName || ch.name || '合作平台',
      channelKey: ch.key,
      channelType: ch.type,
      title,
      spec: String(input.spec || '').slice(0, 120),
      priceCents,
      origPriceCents: Math.round(origNum * 100),
      couponCents: Math.round(couponNum * 100),
      cGrossCents: Math.round(cGrossNum * 100),
      feeRateBps,
      netCCents,
      emoji: input.emoji || '',
      tags: Array.isArray(input.tags) ? input.tags.slice(0, 10) : [],
      category: input.category || '',
      pending: ch.status !== 'connected',
      status: input.status || 'active',
      platformItemId: input.platformItemId ? String(input.platformItemId).slice(0, 80) : null,
      spuKey: input.spuKey || null,
      storeId: input.storeId || null,
      storeName: input.storeName || null,
      hotelId: input.hotelId || null,
      roomId: input.roomId || null,
      compares: Array.isArray(input.compares) ? input.compares : [],
      ...mirrorFields,
      sortWeight: Number(input.sortWeight) || 0,
      createdAt: nowMs, updatedAt: nowMs
    });
    await audit(tx, { action: 'create_product', module: 'products', actor, target: id, detail: { title: doc.title }, ip: meta.ip, requestId: meta.requestId });
    return doc;
  }).then((doc) => { if (ctx.cache) ctx.cache.invalidatePrefix('catalog:'); return doc; });
}

async function adminUpdateProduct(ctx, actor, id, patch, meta = {}) {
  const { store } = ctx;
  return store.transaction(async (tx) => {
    const p = await tx.get('products', id);
    if (!p) throw notFound('商品不存在');
    const sensitiveKeys = ['price', 'origPrice', 'coupon', 'netC', 'cGross', 'feeRateBps', 'pending'];
    if (sensitiveKeys.some(k => patch[k] !== undefined)) {
      await verifyDualReview(tx, actor, patch, 'product_update', id);
    }
    const update = {};
    for (const k of ['spec', 'category', 'emoji', 'platform', 'scene', 'spuKey', 'storeId', 'storeName', 'hotelId', 'roomId', 'platformItemId']) {
      if (patch[k] !== undefined) update[k] = String(patch[k] ?? '').slice(0, 200);
    }
    if (patch.status !== undefined) {
      if (!['active', 'offline', 'deleted'].includes(patch.status)) throw badRequest('商品状态不合法');
      update.status = patch.status;
    }
    if (patch.title !== undefined) {
      const title = String(patch.title).trim();
      if (!title || title.length > 120) throw badRequest('商品标题不合法');
      update.title = title;
    }
    if (patch.sortWeight !== undefined) {
      const sw = Number(patch.sortWeight);
      if (!Number.isFinite(sw)) throw badRequest('排序权重不合法');
      update.sortWeight = sw;
    }
    const moneyField = (v, name, max) => {
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0 || n > max) throw badRequest(`${name}不合法`);
      return Math.round(n * 100);
    };
    if (patch.price !== undefined) update.priceCents = moneyField(patch.price, '价格', 1000000);
    if (patch.origPrice !== undefined) update.origPriceCents = moneyField(patch.origPrice, '原价', 1000000);
    if (patch.coupon !== undefined) update.couponCents = moneyField(patch.coupon, '优惠券', 1000000);
    if (patch.netC !== undefined) update.netCCents = moneyField(patch.netC, '净佣金', 1000000);
    if (patch.cGross !== undefined) update.cGrossCents = moneyField(patch.cGross, '毛佣金', 1000000);
    if (patch.feeRateBps !== undefined) {
      const fb = Number(patch.feeRateBps);
      if (!Number.isInteger(fb) || fb < 0 || fb > 10000) throw badRequest('渠道费率不合法');
      update.feeRateBps = fb;
    }
    if (patch.tags !== undefined && Array.isArray(patch.tags)) update.tags = patch.tags.slice(0, 10).map(x => String(x).slice(0, 30));
    if (patch.compares !== undefined && Array.isArray(patch.compares)) update.compares = patch.compares.slice(0, 20);
    if (patch.pending !== undefined) update.pending = !!patch.pending;
    Object.assign(update, normalizeMirrorFields(patch));
    update.updatedAt = Date.now();
    const updated = await tx.update('products', id, update, { expectedVersion: p._v });
    await audit(tx, { action: 'update_product', module: 'products', actor, target: id, detail: update, ip: meta.ip, requestId: meta.requestId });
    return updated;
  }).then((doc) => { if (ctx.cache) ctx.cache.invalidatePrefix('catalog:'); return doc; });
}

/* ---------- 同款映射库 ---------- */
async function listMappings(ctx, query = {}) {
  const where = {};
  if (query.type) where.type = String(query.type).slice(0, 20);
  if (query.status) where.status = String(query.status).slice(0, 20);
  const keyword = String(query.keyword || '').trim().slice(0, 80);
  const res = await ctx.store.query('same_product_maps', {
    where,
    search: keyword ? { keyword, fields: ['id', 'name', 'spuKey'] } : undefined,
    orderBy: 'createdAt', orderDir: 'desc', limit: Math.min(300, Number(query.limit) || 100), offset: 0
  });
  return res.items;
}
async function createMapping(ctx, actor, input, meta = {}) {
  const type = ['spu', 'waimai', 'groupbuy', 'hotel'].includes(input.type) ? input.type : 'spu';
  if (!input.name || !input.spuKey) throw badRequest('映射名称与 spuKey 不能为空');
  if (!Array.isArray(input.items) || input.items.length === 0) throw badRequest('至少填写一个平台商品');
  return ctx.store.transaction(async (tx) => {
    const id = newId('map');
    const doc = await tx.insert('same_product_maps', id, {
      type, spuKey: String(input.spuKey).slice(0, 80), name: String(input.name).slice(0, 120),
      items: input.items.slice(0, 20), confidence: Number(input.confidence) || 0.8,
      matchMethod: input.matchMethod || 'manual', status: 'pending', createdBy: actor.id, createdAt: Date.now()
    });
    await audit(tx, { action: 'create_mapping', module: 'products', actor, target: id, detail: { type, spuKey: doc.spuKey }, ip: meta.ip, requestId: meta.requestId });
    return doc;
  });
}
async function reviewMapping(ctx, actor, id, action, reason, meta = {}) {
  if (!['approve', 'reject'].includes(action)) throw badRequest('操作不合法');
  return ctx.store.transaction(async (tx) => {
    const m = await tx.get('same_product_maps', id);
    if (!m) throw notFound('映射不存在');
    if (m.status !== 'pending') throw conflict('映射已审核');
    const updated = await tx.update('same_product_maps', id, {
      status: action === 'approve' ? 'active' : 'rejected', reviewedBy: actor.id, reviewReason: String(reason || '').slice(0, 200), reviewedAt: Date.now()
    }, { expectedVersion: m._v });
    await audit(tx, { action: `mapping_${action}`, module: 'products', actor, target: id, detail: { reason }, ip: meta.ip, requestId: meta.requestId });
    return updated;
  });
}

/* ---------- 活动 / 资源位 / 敏感词 ---------- */
async function listActivities(ctx, query = {}) {
  let items = await ctx.store.list('activities');
  const nowMs = Date.now();
  if (query.scene) items = items.filter(a => a.scene === query.scene);
  if (query.status) items = items.filter(a => a.status === query.status);
  if (query.publicOnly) items = items.filter(a => a.status === 'online' && (!a.endAt || a.endAt > nowMs) && (!a.startAt || a.startAt <= nowMs));
  items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return items;
}
async function adminUpsertActivity(ctx, actor, input, meta = {}) {
  const id = input.id && /^[a-zA-Z0-9_-]{1,40}$/.test(input.id) ? input.id : newId('act');
  if (!input.title || String(input.title).trim().length > 120) throw badRequest('活动标题不能为空且不超过 120 字');
  const faceValue = input.faceValue !== undefined ? Number(input.faceValue) : 0;
  if (!Number.isFinite(faceValue) || faceValue < 0 || faceValue > 100000) throw badRequest('活动面值不合法');
  return ctx.store.transaction(async (tx) => {
    const existing = await tx.get('activities', id);
    const doc = {
      title: String(input.title).slice(0, 120), scene: input.scene || 'ec', type: input.type || 'coupon',
      faceValue, rules: String(input.rules || '').slice(0, 500),
      beanRule: String(input.beanRule || '').slice(0, 200), startAt: input.startAt || null, endAt: input.endAt || null,
      status: input.status || 'online', updatedAt: Date.now()
    };
    const saved = existing ? await tx.update('activities', id, doc, { expectedVersion: existing._v }) : await tx.insert('activities', id, { ...doc, createdAt: Date.now() });
    await audit(tx, { action: existing ? 'update_activity' : 'create_activity', module: 'products', actor, target: id, detail: { title: doc.title }, ip: meta.ip, requestId: meta.requestId });
    return saved;
  }).then((doc) => { if (ctx.cache) ctx.cache.invalidatePrefix('catalog:'); return doc; });
}
async function listResourceSlots(ctx) { return ctx.store.list('resource_slots'); }
async function adminUpsertResourceSlot(ctx, actor, input, meta = {}) {
  if (!input.name) throw badRequest('资源位名称不能为空');
  const id = input.id && /^[a-zA-Z0-9_-]{1,40}$/.test(input.id) ? input.id : newId('slot');
  return ctx.store.transaction(async (tx) => {
    const existing = await tx.get('resource_slots', id);
    const doc = { name: String(input.name).slice(0, 80), position: input.position || 'home', productIds: Array.isArray(input.productIds) ? input.productIds.slice(0, 30) : [], enabled: input.enabled !== false, updatedAt: Date.now() };
    const saved = existing ? await tx.update('resource_slots', id, doc, { expectedVersion: existing._v }) : await tx.insert('resource_slots', id, { ...doc, createdAt: Date.now() });
    await audit(tx, { action: 'upsert_resource_slot', module: 'products', actor, target: id, detail: doc, ip: meta.ip, requestId: meta.requestId });
    return saved;
  }).then((doc) => { if (ctx.cache) ctx.cache.invalidatePrefix('catalog:'); return doc; });
}
async function listSensitiveWords(ctx) { return ctx.store.list('sensitive_words'); }
async function adminAddSensitiveWord(ctx, actor, input, meta = {}) {
  const word = String(input.word || '').trim();
  if (!word || word.length > 30) throw badRequest('敏感词不合法');
  return ctx.store.transaction(async (tx) => {
    const exists = (await tx.list('sensitive_words', w => w.word === word))[0];
    if (exists) throw conflict('敏感词已存在');
    const doc = await tx.insert('sensitive_words', newId('sw'), { word, category: input.category || 'general', status: 'active', createdBy: actor.id, createdAt: Date.now() });
    await audit(tx, { action: 'add_sensitive_word', module: 'products', actor, target: doc.id, detail: { word }, ip: meta.ip, requestId: meta.requestId });
    return doc;
  });
}
async function adminRemoveSensitiveWord(ctx, actor, id, meta = {}) {
  return ctx.store.transaction(async (tx) => {
    const w = await tx.get('sensitive_words', id);
    if (!w) throw notFound('敏感词不存在');
    await tx.remove('sensitive_words', id);
    await audit(tx, { action: 'remove_sensitive_word', module: 'products', actor, target: id, detail: { word: w.word }, ip: meta.ip, requestId: meta.requestId });
    return { ok: true };
  });
}

const BUILTIN_FORBIDDEN = ['躺赚', '保收益', '固定回报', '稳赚', '无限层级', '拉人头', '保底收益', '应得佣金'];

async function inspectText(storeOrTx, text) {
  const s = String(text || '');
  const custom = await storeOrTx.list('sensitive_words', w => w.status === 'active');
  const words = Array.from(new Set([...BUILTIN_FORBIDDEN, ...custom.map(w => w.word)]));
  const hits = words.filter(w => w && s.includes(w));
  return { hits, passed: hits.length === 0 };
}

async function adminContentInspect(ctx, actor, input, meta = {}) {
  const text = String(input.text || '').trim();
  if (!text) throw badRequest('巡检内容不能为空');
  if (text.length > 2000) throw badRequest('内容过长');
  const result = await inspectText(ctx.store, text);
  return ctx.store.transaction(async (tx) => {
    const doc = await tx.insert('content_inspections', newId('ci'), {
      text: text.slice(0, 500), hits: result.hits, passed: result.passed, source: input.source || 'manual', createdBy: actor.id, createdAt: Date.now()
    });
    return doc;
  });
}

module.exports = {
  INTERNAL_PRODUCT_FIELDS, channelMap, isChannelSellable, userProductView,
  listProductsPublic, getProductPublic, getCompare, searchProducts, lookupPaste, getHomeCatalog,
  adminProductView, adminListProducts, adminCreateProduct, adminUpdateProduct,
  listMappings, createMapping, reviewMapping, listActivities, adminUpsertActivity,
  listResourceSlots, adminUpsertResourceSlot, listSensitiveWords, adminAddSensitiveWord,
  adminRemoveSensitiveWord, inspectText, adminContentInspect, BUILTIN_FORBIDDEN
};
