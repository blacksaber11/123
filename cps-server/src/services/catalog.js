'use strict';

const { badRequest, notFound, conflict, newId, yuan, safeJsonParse } = require('../util');
const { findChannelDef, displayPlatform, isPublicChannelBlocked, isHiddenPlatform, isHiddenProduct, isHiddenActivity } = require('../domain/channels');
const { floorBps } = require('../domain/commission');
const highValue = require('../domain/highValue');
const { getCommissionConfig, getPromoterLevels, getProductPolicy, audit, verifyDualReview } = require('./config');
const deeplinkSvc = require('./deeplink');
const cityCatalog = require('./cityCatalog');
const nearbyCatalog = require('./nearbyCatalog');
const liveResolve = require('../integrations/liveResolve');
const priceGuard = require('./priceGuard');
const channelPriority = require('./channelPriority');
const promotionPriority = require('./promotionPriority');
const activityEntries = require('./activityEntries');

// 小程序端动态运行配置（服务端下发）：
// 后续新增/替换平台或调整各场景可展示平台，只改服务端即可，小程序无需重新发版
const CLIENT_SCENE_PLATFORMS = {
  ec: ['京东', '淘宝', '抖音', '唯品会', '1688'],
  waimai: ['美团', '京东', '淘宝闪购'],
  groupbuy: ['美团', '抖音'],
  instant: ['美团', '淘宝闪购', '京东'],
  hotel: ['美团', '同程', '飞猪', '携程', '去哪儿'],
  ticket: ['美团', '同程', '飞猪', '携程', '去哪儿', '猫眼', '淘票票'],
  movie: ['电影票', '猫眼', '淘票票'],
  ride: ['滴滴出行', '花小猪', '高德打车', '同程'],
  travel: ['同程', '飞猪', '去哪儿', '携程'],
  express: ['快递优惠'],
  software: ['会员卡券']
};
function clientRuntimeConfig() {
  return { scenePlatforms: CLIENT_SCENE_PLATFORMS };
}
const { TtlCache } = require('../cache');
const NEARBY_QUERY_BUFFER_KM = 0.8;

const INTERNAL_PRODUCT_FIELDS = ['netCCents', 'cGrossCents', 'feeRateBps', 'otherDeductCents', 'channelKey', 'channelType'];
// 有本地属性的场景必须按城市匹配；其余场景（电商/快递/会员/打车等）为全国通用
const LOCAL_SCENES = ['waimai', 'groupbuy', 'hotel', 'ticket', 'instant'];
const NATIONAL_SCENES = ['ec', 'express', 'software', 'ride', 'travel', 'movie'];
const NATIONAL_SCENE_SET = new Set(NATIONAL_SCENES);
const LOCAL_SCENE_SET = new Set(LOCAL_SCENES);
// 小程序本地缓存目录版本：商品视图结构/口径变化时递增，客户端会重新全量同步
const SYNC_CATALOG_VERSION = 8;

function backgroundTask(promise) {
  try { Promise.resolve(promise).catch(() => {}); } catch (e) { /* 后台同步异常不影响本次响应 */ }
}

/**
 * 本地生活目录按城市预热：已有该城市目录数据时立即返回（刷新放后台），
 * 仅在完全无数据时最多等待 1.2 秒拿首批同城商品，避免定位/切换城市时请求被同步拖到数秒。
 */
async function warmCityCatalog(ctx, city, opts = {}) {
  let hasData = false;
  try {
    const rec = await ctx.store.get('city_catalogs', city.name);
    hasData = !!(rec && (Number(rec.count) || 0) > 0);
  } catch (e) { hasData = false; }
  const task = cityCatalog.ensureCitySynced(ctx, city.name);
  if (!hasData) {
    const waitMs = opts.waitMs === undefined ? 1200 : Math.max(0, Number(opts.waitMs) || 0);
    if (waitMs > 0) {
      try {
        await Promise.race([task, new Promise((resolve) => setTimeout(() => resolve(null), waitMs))]);
      } catch (e) { /* 同步失败按现有数据返回 */ }
    }
  }
  backgroundTask(task);
}

/**
 * 带真实经纬度时启用「附近」模式：同步计算网格并立即返回（先查已落库的网格商品），
 * 附近多路拉取在后台继续，不再阻塞定位后的首屏响应。
 */
function resolveNearbyFast(ctx, city, query) {
  if (!city) return null;
  const ctxNearby = nearbyCatalog.nearbyContext(city, query.lat, query.lng, query.radius, String(query.areaId || '').trim().slice(0, 64));
  if (!ctxNearby) return null;
  const coords = nearbyCatalog.normalizeCoords(query.lat, query.lng);
  backgroundTask(nearbyCatalog.ensureNearbySynced(ctx, {
    city, lat: coords.lat, lng: coords.lng,
    radiusKm: ctxNearby.radiusKm, businessAreaId: ctxNearby.areaId
  }));
  return { gridKey: ctxNearby.gridKey, radiusKm: ctxNearby.radiusKm, areaId: ctxNearby.areaId };
}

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

// 合规下线：多多进宝推广者规范 5.3.1/5.3.2 禁止返利渠道提供返现功能、描述及拼多多商品搜索；
// 本平台为返利场景，故公开端不展示拼多多渠道商品（渠道配置保留，仅不对外露出）。
const PUBLIC_BLOCKED_CHANNELS = { has: (key) => isPublicChannelBlocked(key) };

function isChannelSellable(ch) {
  return !!(ch && ch.status === 'connected' && !ch.guideOnly && !PUBLIC_BLOCKED_CHANNELS.has(ch.key));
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
    if (key === 'meituan') labels.add('美团外卖');
    if (key === 'taobao') labels.add('淘宝闪购');
  }
  return labels;
}

function policyFingerprint(policy) {
  const p = policy || {};
  return `${p.onlyConnectedPlatforms === false ? 0 : 1}${p.allowNoCouponProducts === false ? 0 : 1}${p.noCouponRebateEnabled === false ? 0 : 1}${p.strictCompare === false ? 0 : 1}|g${p.meituanPriceGuardEnabled === false ? 0 : 1}:${Number(p.meituanMemberDiscountBps) || 0}`;
}

/**
 * 公开商品平台白名单（验收方案品类平台矩阵）：
 * 聚合渠道的内部平台统称（合作平台等）与未接入平台商品不对外展示，避免出现空平台 Tab 或错误平台名。
 */
const INTERNAL_PLATFORM_TEXT = /合作平台|聚推客|上游|原平台/;
function isPublicProductAllowed(p) {
  if (!p) return false;
  const platform = String(p.platform || '').trim();
  if (!platform || INTERNAL_PLATFORM_TEXT.test(platform)) return false;
  // 未在验收平台矩阵内的平台不出现在用户端（拼多多暂不上线；饿了么不在外卖矩阵内）
  if (/拼多多|饿了么/.test(platform)) return false;
  return true;
}

/* 用户维度缓存键：避免不同等级 / 团队 / 专属佣金覆盖的用户复用同一份预估结果 */
function userCacheTag(user) {
  if (!user) return '0';
  const u = user;
  const ov = u.commissionOverride && typeof u.commissionOverride === 'object' ? u.commissionOverride : {};
  const teamActive = (u.teamId || (u.isLeader && u.leaderTeamId)) ? 1 : 0;
  const emp = (u.role === 'employee' || u.isEmployee === true) ? 1 : 0;
  return [
    emp,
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

/** 预估净佣金（分）：与下单/结算（orders.computeNetC）口径保持一致 */
function calcNetC(p, ch) {
  const cGross = p.cGrossCents != null ? p.cGrossCents : (p.netCCents || 0);
  const feeBps = p.feeRateBps != null ? p.feeRateBps : ((ch && ch.feeRateBps) || 0);
  const other = p.otherDeductCents || 0;
  let netC;
  if (ch && ch.type === 'aggregator') {
    const mode = ch.settlementMode || 'percent_fee';
    const effectiveFee = mode === 'subscription' ? 0 : (ch.feeRateBps != null ? ch.feeRateBps : 1000);
    netC = Math.floor((cGross * (10000 - effectiveFee)) / 10000) - other;
  } else {
    netC = p.netCCents != null ? p.netCCents : Math.floor((cGross * (10000 - feeBps)) / 10000) - other;
  }
  return Math.max(0, netC);
}

/** 当前用户自购返现比例（bps）：专属覆盖优先，否则按等级配置 */
function selfRateBps(user, cfg, nowMs) {
  const lv = (user && user.level) || 1;
  const ov = user && user.commissionOverride && typeof user.commissionOverride === 'object' ? user.commissionOverride : null;
  const nowTs = nowMs || Date.now();
  const ovActive = ov && (!ov.startsAt || Number(ov.startsAt) <= nowTs) && (!ov.expiresAt || Number(ov.expiresAt) > nowTs);
  const raw = ovActive ? Number(ov.rSelfBps) : NaN;
  if (Number.isInteger(raw) && raw >= 0 && raw <= 5000) return raw;
  return Number(cfg && cfg.rSelf && cfg.rSelf[lv]) || 0;
}

/**
 * 原始商品是否满足推荐位价格门槛（用于列表分页前过滤，轻量计算，不构造完整商品视图）：
 * - 未登录 / 员工 / 非美团商品：不限制；
 * - 登录用户的美团系商品：平台到手价（现金价 − 预计返现）必须低于美团会员/神券基准价。
 */
function isRawRecommendable(p, ch, { user, config, policy, nowMs }) {
  if (!p || !policy || policy.meituanPriceGuardEnabled !== true) return true;
  if (!user || user.role === 'employee' || user.isEmployee === true) return true;
  if (p.status !== 'active' || p.synthetic) return true;
  if (!priceGuard.isMeituanComparable(p, '')) return true;
  const price = Math.max(0, Math.round(Number(p.priceCents) || 0));
  if (!(price > 0)) return true;
  const hasCoupon = (p.couponCents || 0) > 0;
  const rebateAllowed = hasCoupon || !policy || policy.noCouponRebateEnabled !== false;
  if (!rebateAllowed) return false;
  const netC = calcNetC(p, ch || null);
  const rate = selfRateBps(user, config, nowMs);
  const beans = Math.floor((netC * rate) / 10000);
  const guard = priceGuard.evaluatePriceGuard({
    product: p, platformLabel: '美团', priceCents: price, rebateCents: beans, policy, userEligible: true
  });
  return guard.recommendable !== false;
}

function userProductView(p, { user, config, channels, levels, policy, nowMs }) {
  const ch = channels[p.channelKey] || null;
  // 预估净佣金口径与下单/结算（orders.computeNetC）保持一致，避免列表预估与最终入账金豆不一致
  const netC = calcNetC(p, ch);
  const def = findChannelDef(p.channelKey) || (ch ? { type: ch.type, shortName: ch.shortName || ch.name } : null);
  const pending = !!(p.pending || !isChannelSellable(ch) || p.status !== 'active' || ch.status === 'pending' || ch.status === 'sandbox' && false);
  const onlyConnected = !policy || policy.onlyConnectedPlatforms !== false;
  const explicitPlatform = (p.ecSource === 'jutuike' || p.goodsSource === 'douyin_local') && p.platform && !/合作平台|聚推客|上游|原平台/.test(String(p.platform)) ? String(p.platform) : '';
  const outPlatform = pending && p.platformPendingLabel
    ? p.platformPendingLabel
    : (explicitPlatform || (def ? displayPlatform(def, p.platform) : (p.channelType === 'aggregator' ? '合作平台' : (p.platform || '合作平台'))));
  // 合规：不对外暴露跨平台比价，每个商品仅展示其自身平台报价
  const compares = [];
  const hasCoupon = (p.couponCents || 0) > 0;
  const cap = deeplinkSvc.productLinkCapability(p);
  const actionMeta = deeplinkSvc.productActionMeta(p);
  const out = {
    id: p.id,
    scene: p.scene,
    platform: outPlatform,
    title: p.title,
    spec: /直连同步|原平台/.test(String(p.spec || '')) ? '' : (p.spec || ''),
    emoji: p.emoji || '',
    imageUrl: p.imageUrl || '',
    imageBg: p.imageBg || '',
    images: Array.isArray(p.images) ? p.images.slice(0, 8) : [],
    categoryPath: Array.isArray(p.categoryPath) ? p.categoryPath.slice(0, 4) : [],
    shopName: p.shopName || '',
    shop: p.shop && typeof p.shop === 'object' ? p.shop : null,
    comments: Number(p.comments) || 0,
    goodRate: Number(p.goodRate) || 0,
    couponList: Array.isArray(p.couponList) ? p.couponList.slice(0, 4) : [],
    promotionLabels: Array.isArray(p.promotionLabels) ? p.promotionLabels.slice(0, 4) : [],
    purchasePriceCents: Number(p.purchasePriceCents) || 0,
    thresholdPriceCents: Number(p.thresholdPriceCents) || 0,
    commissionRate: Number(p.commissionRate) || 0,
    // 过滤内部运营标签（如「直连同步」），避免用户端出现技术 / 中转感标识
    tags: (Array.isArray(p.tags) ? p.tags : []).filter(t => {
      const s = String(t == null ? '' : t).trim();
      return s && s !== '直连同步' && s !== '同步' && s !== '实时数据' && s !== '本地示例' && s !== '演示';
    }).slice(0, 4),
    category: p.category || '',
    sold: p.sold || '',
    storeId: p.storeId, storeName: p.storeName, storeAddr: p.storeAddr, city: p.city, pkgSpec: p.pkgSpec,
    hotelId: p.hotelId, hotelName: p.hotelName, roomId: p.roomId, roomName: p.roomName, roomSpec: p.roomSpec, spuKey: p.spuKey,
    groupbuy: !!p.groupbuy, stores: p.stores,
    // 历史数据中 0 时间戳被误格式化为 2000.01.01，用户端不展示错误有效期
    validity: /^2000\.01\.01/.test(String(p.validity || '')) ? '' : (p.validity || ''), brand: p.brand,
    rating: p.rating || '',
    availablePoiNum: Number(p.availablePoiNum) || 0,
    availablePoiCityNum: Number(p.availablePoiCityNum) || 0,
    // 美团商品仅在附近网格（按用户真实坐标同步）下展示距离；城市范围同步的距离基于城市中心，展示会与美团小程序定位距离不一致
    distanceKm: (p.channelKey === 'meituan' && p.catalogScope !== 'nearby') ? null : (p.distanceKm == null ? null : Number(p.distanceKm)),
    distanceText: (p.channelKey === 'meituan' && p.catalogScope !== 'nearby') ? '' : (p.distanceText || ''),
    deliveryFeeCents: Number(p.deliveryFeeCents) || 0,
    deliveryDuration: Number(p.deliveryDuration) || 0,
    minOrderCents: Number(p.minOrderCents) || 0,
    pending,
    hasCoupon,
    linkMode: (deeplinkSvc.productHasDirectLink(p) || cap === 'taobao_link') ? 'direct' : (cap === 'copy_code' ? 'copy_code' : 'generic'),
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
  out.compares = [{ platform: out.platform, price: pending ? null : out.price, pending, note: pending ? '待接入' : (hasCoupon ? '券后价' : '日常价 · 无券') }];
  // 同款映射巡检标注：同一同款映射内实际有效最低价商品（不跨渠道伪造）
  if (p.sameProductLowest === true) {
    out.sameProductLowest = true;
    if (p.sameProductMapId) out.sameProductMapId = p.sameProductMapId;
  }
  // 淘宝（聚合电商）：淘口令不可用时回退真实商品页可点击链接，默认可用；仅当运营显式关闭时才标记暂不可购买
  const isTaobaoEc = p.ecSource === 'jutuike' && (p.goodsSource === 'taobao' || p.platform === '淘宝' || p.platform === '天猫');
  if (isTaobaoEc) {
    const jtkCh = channels.jutuike || null;
    const taobaoClosed = (policy && policy.taobaoPurchaseOpen === false) || !!(jtkCh && jtkCh.config && jtkCh.config.taobaoPurchaseOpen === false);
    out.purchaseAvailable = !taobaoClosed;
    out.purchaseNotice = taobaoClosed ? '淘宝商品暂时无法生成购买链接，请稍后再试' : '';
  }
  // 无券商品（coupon=0）只要净佣金 > 0 且策略允许，同样按分润规则返利
  const rebateAllowed = hasCoupon || !policy || policy.noCouponRebateEnabled !== false;
  // 员工模式：C 端隐藏返利、金豆等收益展示
  const empViewer = !!(user && (user.role === 'employee' || user.isEmployee === true));
  if (empViewer) out.hideCommission = true;
  // 是否支持返金豆（不含金额，未登录用户也能判断“有没有返利”）
  out.rebateAvailable = !empViewer && !pending && rebateAllowed && netC > 0;
  if (user && !pending && !empViewer) {
    // 自购返现对所有登录用户开放（无需开通推客）；只返回预计到账金豆金额，不暴露比例、平台佣金基数与内部字段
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
      const rate = selfRateBps(user, cfg, nowTs);
      const beans = Math.floor((netC * rate) / 10000);
      out.estimateBeans = beans;
      out.estimateAmount = yuan(beans);
      // 自购返现预估对所有登录用户生效（未开通推客同样可自购返金豆）；
      // 分享预估：已开通推客返回其本人分享可得的预计金豆；未开通返回“开通后分享可赚”的预览值（仅展示，不产生分佣）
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
        const shareBeans = Math.floor((netC * shareRate) / 10000);
        out.shareEstimateBeans = shareBeans;
        out.shareEstimateAmount = yuan(shareBeans);
        out.shareOpened = true;
      } else {
        const previewRate = Number(cfg.rShareNormal[lv] || cfg.rShareNormal[1] || 0);
        const previewBeans = Math.floor((netC * previewRate) / 10000);
        out.sharePreviewBeans = previewBeans;
        out.sharePreviewAmount = yuan(previewBeans);
        out.shareOpened = false;
      }
    }
  }
  // 价格治理：推荐位只展示平台到手价低于美团会员/神券基准价的商品（未登录/员工/非美团商品不受限）
  const rebateEligible = !!(user && !empViewer && !pending && rebateAllowed && (Number(out.estimateBeans) || 0) > 0);
  const guard = priceGuard.evaluatePriceGuard({
    product: p, platformLabel: outPlatform, priceCents: p.priceCents,
    rebateCents: rebateEligible ? (Number(out.estimateBeans) || 0) : 0,
    policy, userEligible: rebateEligible
  });
  out.recommendable = guard.recommendable !== false;
  out.priceVerdict = guard.priceVerdict || (out.recommendable ? 'pass' : 'fail');
  // 活动优先标签（有券/补贴/平台活动标签/官方活动会场）：供列表排序与前端展示
  out.promo = promotionPriority.promotionInfo(p);
  if (pending) out.pendingLabel = '待接入';
  return out;
}

/* ===== 搜索无结果兜底：关键词推断场景/品类 + 周边城市/同类推荐 ===== */
function compactKeyword(v) {
  return String(v == null ? '' : v).toLowerCase().replace(/[\s·・,，。、;；:：\/\\|()（）\[\]【】"'“”‘’!！?？_\-+]/g, '');
}
// 场景规则顺序：酒店 → 门票 → 即时零售 → 外卖 → 到店团购（避免“温泉酒店/乐园门票”被泛词误判）
const FALLBACK_SCENE_RULES = [
  { scene: 'hotel', category: '酒店', re: /酒店|宾馆|民宿|客栈|公寓|青旅|青年旅舍|钟点房|住宿|度假村|日租房/ },
  { scene: 'ticket', category: '门票', re: /门票|景点|景区|乐园|游乐场|主题公园|博物馆|动物园|野生动物园|海洋馆|水族馆|海洋公园|植物园|科技馆|美术馆|展览馆|演出|剧场|音乐节|滑雪|滑雪场|温泉|古镇|游船|夜游|玻璃栈道|漂流|索道|观光|一日游/ },
  { scene: 'instant', category: '闪购', re: /闪购|买药|药店|药品|超市|便利店|生鲜|百货|母婴/ },
  { scene: 'waimai', category: '外卖', re: /外卖|奶茶|快餐|炸鸡|汉堡|披萨|麻辣烫|烧烤|咖啡|甜品|蛋糕|水果|早餐|夜宵|米线|螺蛳粉|盖浇饭|黄焖鸡|轻食|寿司|卤味|零食|家常菜|包子|馄饨|沙拉|便当|煲仔饭|烤鱼|酸菜鱼|冒菜|串串|关东煮|炸串|麻辣香锅|冰淇淋|酸奶|烘焙|茶饮|果汁|素食|米粉|肠粉|煎饼|海鲜/ }
];
// 到店团购品类词（按长度倒序匹配，避免“川味火锅”被短词抢先）
const GROUPBUY_CATEGORY_WORDS = [
  '川味火锅', '牛肉火锅', '椰子鸡', '猪肚鸡', '羊蝎子', '铜锅涮肉', '串串香', '麻辣香锅', '韩式烤肉', '日式烤肉', '东南亚菜', '泰国菜',
  '火锅', '串串', '烤肉', '自助餐', '烧烤', '川菜', '湘菜', '粤菜', '东北菜', '本帮菜', '江浙菜', '西北菜', '新疆菜', '潮汕菜', '京菜',
  '私房菜', '农家菜', '日料', '日式料理', '寿司', '居酒屋', '韩餐', '西餐', '牛排', '海鲜', '小龙虾', '烤鱼', '酸菜鱼', '麻辣烫', '冒菜',
  '米线', '米粉', '面馆', '拉面', '牛肉面', '小笼包', '包子', '馄饨', '饺子', '粥', '卤味', '甜品', '糖水', '蛋糕', '面包', '冰淇淋',
  '奶茶', '茶饮', '咖啡', '果汁', '小吃', '快餐', '炸鸡', '汉堡', '披萨', '夜宵', '足疗', '足浴', '按摩', '推拿', '美发', '理发', '美甲',
  '美睫', '美容', '皮肤管理', '洗浴', '汗蒸', 'KTV', '电影', '健身', '瑜伽', '游泳', '亲子', '儿童乐园', '密室', '剧本杀', '桌游', '网咖',
  '棋牌', '茶室', '酒吧', '演出', '展览', '博物馆', '温泉', '摄影', '写真', '洗衣', '家政', '汽车美容', '驾校', '丽人', '休闲娱乐'
];
// 品牌名 → 场景/品类（支持只搜品牌词的同类推荐）
const HOTPOT_BRAND_RE = /海底捞|呷哺呷哺|湊湊|小龙坎|大龙燚|蜀大侠|巴奴|楠火锅|熊喵来了|东来顺|南门涮肉|珮姐|谭鸭血|电台巷|左庭右院|捞王|豆捞/;
const FOOD_BRAND_RE = /肯德基|kfc|麦当劳|mcdonald|汉堡王|burgerking|必胜客|pizzahut|华莱士|塔斯汀|德克士|真功夫|吉野家|永和大王|老乡鸡|乡村基|大米先生|西贝|外婆家|太二|费大厨|和府捞面|遇见小面|袁记云饺|喜家德|南城香|米村拌饭/;
const DRINK_BRAND_RE = /星巴克|starbucks|瑞幸|luckin|库迪|cotti|奈雪|喜茶|蜜雪冰城|霸王茶姬|古茗|茶百道|沪上阿姨|书亦|益禾堂|一点点|1点点|coco|百果园|鲜丰水果|钱大妈/;
const GROUPBUY_BRAND_RE = /万达影城|横店影城|大地影院|中影|金逸影城|星聚会|纯k|唱吧麦颂|海马体|天真蓝|丝域养发|永琪|文峰|克丽缇娜|樊文花/;

/** 从搜索关键词推断本地生活场景/品类（无法判断返回 null，不跨场景乱推荐） */
function inferRecommendationType(keyword, explicitScene) {
  const kw = compactKeyword(keyword);
  if (!kw) return null;
  const explicitLocal = LOCAL_SCENE_SET.has(explicitScene || '') ? explicitScene : '';
  let scene = explicitLocal;
  let category = '';
  let queryCategory = '';
  if (!scene) {
    for (const rule of FALLBACK_SCENE_RULES) {
      if (rule.re.test(kw)) { scene = rule.scene; category = rule.category; queryCategory = rule.category; break; }
    }
  }
  if (!scene) {
    if (HOTPOT_BRAND_RE.test(kw)) { scene = 'groupbuy'; category = '火锅'; queryCategory = '火锅'; }
    else if (FOOD_BRAND_RE.test(kw)) { scene = 'groupbuy'; category = '快餐'; queryCategory = '到餐'; }
    else if (DRINK_BRAND_RE.test(kw)) { scene = 'groupbuy'; category = '茶饮咖啡'; queryCategory = '到餐'; }
    else if (GROUPBUY_BRAND_RE.test(kw)) { scene = 'groupbuy'; category = '休闲娱乐'; queryCategory = '到综'; }
  }
  if (!scene || !LOCAL_SCENE_SET.has(scene)) return null;
  // 显式本地场景或已推断本地场景时补充品类
  if (!category) {
    if (scene === 'hotel') { category = '酒店'; queryCategory = '酒店'; }
    else if (scene === 'ticket') { category = '门票'; queryCategory = '门票'; }
    else if (scene === 'waimai') { category = '外卖'; queryCategory = '外卖'; }
    else if (scene === 'instant') { category = '闪购'; queryCategory = '闪购'; }
    else if (scene === 'groupbuy') {
      const hit = GROUPBUY_CATEGORY_WORDS.find(w => kw.includes(w.toLowerCase()));
      if (hit) { category = hit; queryCategory = hit; }
    }
  }
  return { scene, category: category || '', queryCategory: queryCategory || category || '', keyword: kw };
}

/**
 * 同类推荐需排除仍命中用户原关键词（尤其是原品牌名）的商品；
 * 当关键词本身就是纯品类词（如“火锅”“酒店”）时不排除，否则同类会被全部过滤导致空白。
 */
function buildExcludeTerms(keyword, inferred) {
  const raw = compactKeyword(keyword);
  if (!raw || !inferred) return [];
  const cat = compactKeyword(inferred.category);
  const qcat = compactKeyword(inferred.queryCategory);
  if (raw === cat || raw === qcat) return [];
  const terms = new Set([raw]);
  for (const w of new Set([cat, qcat].filter(Boolean))) {
    if (raw.includes(w) && raw !== w) {
      const stripped = raw.split(w).join('');
      if (stripped.length >= 2) terms.add(stripped);
    }
  }
  return Array.from(terms).filter(Boolean);
}

function productMatchesAnyTerm(p, terms) {
  if (!terms || !terms.length) return false;
  const text = [p.title, p.storeName, p.shopName, p.brand].map(v => compactKeyword(v)).join('|');
  return terms.some(t => t && text.includes(t));
}

async function listProductsPublic(ctx, user, query = {}) {
  const page = Math.max(1, Number(query.page) || 1);
  const pageSize = Math.min(200, Math.max(1, Number(query.pageSize) || 20));
  const sort = query.sort || 'default';
  const orderBy = (sort === 'price_asc' || sort === 'price_desc') ? 'priceCents' : (sort === 'beans' ? 'netCCents' : 'sortWeight');
  const orderDir = sort === 'price_asc' ? 'asc' : (sort === 'price_desc' ? 'desc' : 'desc');
  const keyword = String(query.keyword || '').trim().slice(0, 60);
  // 类京东/淘宝搜索解析：分词、别名/拼音纠错、同义词扩展、召回 token 分组（词间 AND、词内 OR）
  const parsedSearch = keyword ? parseSearchQuery(keyword) : null;
  const liveKeyword = parsedSearch && parsedSearch.changed && parsedSearch.corrected ? parsedSearch.corrected : keyword;
  const excludeTaobao = query.excludeTaobao === '1' || query.excludeTaobao === true;
  const parsePriceCents = (v) => {
    if (v === undefined || v === null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : null;
  };
  const minPriceCents = parsePriceCents(query.priceMin);
  const maxPriceCents = parsePriceCents(query.priceMax);
  const where = { status: 'active' };
  if (query.scene) where.scene = String(query.scene).slice(0, 40);
  if (query.platform) where.platform = String(query.platform).slice(0, 40);
  if (query.category) where.category = String(query.category).slice(0, 40);
  const channelKey = query.channelKey ? String(query.channelKey).slice(0, 40) : '';
  if (channelKey) where.channelKey = channelKey;
  const cityInput = query.city ? String(query.city).trim().slice(0, 30) : '';
  const coords = nearbyCatalog.normalizeCoords(query.lat, query.lng);
  let city = cityInput ? cityCatalog.findCity(cityInput) : null;
  if (!city && coords) {
    try { city = nearbyCatalog.resolveCityByCoords(coords.lat, coords.lng); } catch (e) { city = null; }
  }
  const cityName = city ? city.name : cityCatalog.normalizeCityInput(cityInput);
  // 带真实经纬度时启用「附近」模式：按约 1 公里网格拉取附近外卖/到店供给并按距离过滤
  let nearby = null;
  if (city && query.skipEnsure !== true) {
    // 已有同城数据立即返回，同城/附近拉取放后台，避免定位或切换城市时请求被同步阻塞；
    // 关键词搜索只等很短时间，不把首屏结果卡在城市全量同步上
    await warmCityCatalog(ctx, city, keyword ? { waitMs: 300 } : undefined);
    if (coords) nearby = resolveNearbyFast(ctx, city, query);
  }
  const policy = await getProductPolicy(ctx.store);
  const userCtx = userCacheTag(user);
  const cacheKey = `catalog:list:${userCtx}:${policyFingerprint(policy)}:${JSON.stringify([where.scene || '', where.platform || '', where.category || '', where.channelKey || '', cityName, keyword.toLowerCase(), sort, excludeTaobao ? 1 : 0, minPriceCents === null ? '' : minPriceCents, maxPriceCents === null ? '' : maxPriceCents, page, pageSize, nearby ? `${nearby.gridKey}:${nearby.radiusKm}` : '']) }`;
  // 关键词搜索时实时向美团检索当前城市可售套餐并落库，保证任意门店/品类/外卖套餐都能搜到；
  // 只等待很短预算（350ms）：超时先返回库里已有结果并标记 livePending，实时检索在后台继续，
  // 落库完成后失效当前缓存键，客户端稍后静默刷新即可补上新检索到的商品，避免每次搜索被外部接口拖到 7~10 秒
  const LIVE_WAIT_MS = 350;
  let liveTask = null;
  let livePending = false;
  if (city && keyword && (keyword.length >= 2 || /^[\u4e00-\u9fa5]$/.test(keyword)) && query.skipLiveSearch !== true
    && (!where.scene || LOCAL_SCENE_SET.has(where.scene))) {
    liveTask = Promise.resolve(cityCatalog.searchCityLive(ctx, city, liveKeyword, {
      lat: coords && coords.lat, lng: coords && coords.lng, scene: where.scene || ''
    })).then((live) => {
      // 实时检索结束（无论成功失败）都失效当前缓存键：成功时让下次请求读到新商品，失败时清掉 livePending 标记
      ctx.cache.invalidate(cacheKey);
      return live;
    }).catch(() => {
      ctx.cache.invalidate(cacheKey);
      return null;
    });
    const timeoutTag = { timeout: true };
    const raced = await Promise.race([liveTask, new Promise((resolve) => setTimeout(() => resolve(timeoutTag), LIVE_WAIT_MS))]);
    livePending = raced === timeoutTag;
  }
  return ctx.cache.getOrSet(cacheKey, 60000, async () => {
    const channels = await cachedChannels(ctx);
    // 小程序端不提供淘宝/天猫关键词搜索（合规要求）：直接在 SQL 渠道条件里排除，避免命中大量淘宝商品后再在内存里丢弃
    const sellable = sellableChannelKeys(channels).filter(k => !(excludeTaobao && k === 'taobao'));
    // 按页码动态取候选池：首屏只需少量候选，避免每次缓存失效都拉取 6000 条完整商品文档（几十 MB）拖垮数据库
    const pageOffset = (page - 1) * pageSize;
    const candidateLimit = Math.min(6000, Math.max(240, pageOffset + pageSize * 4 + 120));
    const baseSpec = (extraWhere, extraIn, noChannelIn) => {
      const spec = {
        where: { ...where, ...extraWhere },
        search: keyword ? {
          keyword,
          fields: ['title', 'spec', 'brand', 'platform', 'category'],
          tokenGroups: parsedSearch ? parsedSearch.tokenGroups : undefined
        } : undefined,
        orderBy, orderDir, limit: candidateLimit, offset: 0,
        skipCount: true
      };
      if (!noChannelIn && policy.onlyConnectedPlatforms !== false && !channelKey) spec.in = { channelKey: sellable, ...(extraIn || {}) };
      else if (extraIn) spec.in = extraIn;
      if (policy.allowNoCouponProducts === false) spec.range = { couponCents: { gt: 0 } };
      if (keyword && keyword.length >= 2 && (sort === 'relevance' || sort === 'default')) {
        if (excludeTaobao && (policy.onlyConnectedPlatforms !== false || channelKey)) {
          // 小程序公开搜索（排除淘宝）：候选集只含可售渠道的十余万行，走城市/场景/渠道索引范围扫描 + LIKE 过滤
          // 比全文索引全量扫描快数十倍（全文索引会扫描大量被排除的淘宝命中行并逐行回表）
          spec.likeSearch = true;
          // 二元组 OR 命中面比全文索引略宽，候选池放大一倍保证精确匹配召回
          spec.limit = Math.min(6000, candidateLimit * 2);
          const w = spec.where;
          const hasChannelIn = !!(spec.in && Array.isArray(spec.in.channelKey) && spec.in.channelKey.length);
          if (w.catalogScope === 'nearby' && w.nearbyGrid) spec.forceIndex = 'idx_products_status_scope_grid_dist';
          else if (w.city) spec.forceIndex = 'idx_products_kw_city';
          else if (w.channelKey) spec.forceIndex = 'idx_products_status_channel_sort';
          else if (hasChannelIn) spec.forceIndex = 'idx_products_kw_scene_channel';
          else if (w.scene) spec.forceIndex = 'idx_products_status_scene_sort';
        } else {
          // 关键词检索走全文相关度排序：MySQL 沿全文索引按相关度扫描，凑够 LIMIT 即提前结束；
          // 此时不能强制排序索引，否则会退化成扫描整段索引并 filesort（大关键词从数秒降到百毫秒级）
          spec.fulltextOrder = true;
        }
        return spec;
      }
      if (spec.where.scene === 'ec' && spec.where.channelKey) {
        spec.forceIndex = 'idx_products_status_scene_channel_sort';
        spec.noIdOrder = true;
      } else if (spec.where.city) {
        spec.forceIndex = spec.where.scene ? 'idx_products_status_city_scope_scene_sort' : 'idx_products_status_city_sort';
      } else if (spec.where.catalogScope === 'nearby' && spec.where.nearbyGrid) {
        spec.forceIndex = 'idx_products_status_scope_grid_dist';
      }
      return spec;
    };
    // 模糊搜索兜底：不带关键词取候选池（仍限定同城/附近/可售渠道），再在服务端做相近度打分
    const fuzzyLimit = Math.min(400, Math.max(200, candidateLimit));
    const plainSpec = (extraWhere, extraIn, noChannelIn) => {
      const spec = { where: { ...where, ...extraWhere }, orderBy: 'sortWeight', orderDir: 'desc', limit: fuzzyLimit, offset: 0, skipCount: true };
      if (!noChannelIn && policy.onlyConnectedPlatforms !== false && !channelKey) spec.in = { channelKey: sellable, ...(extraIn || {}) };
      else if (extraIn) spec.in = extraIn;
      if (policy.allowNoCouponProducts === false) spec.range = { couponCents: { gt: 0 } };
      if (spec.where.scene === 'ec' && spec.where.channelKey) {
        spec.forceIndex = 'idx_products_status_scene_channel_sort';
        spec.noIdOrder = true;
      } else if (spec.where.city) {
        spec.forceIndex = spec.where.scene ? 'idx_products_status_city_scope_scene_sort' : 'idx_products_status_city_sort';
      } else if (spec.where.catalogScope === 'nearby' && spec.where.nearbyGrid) {
        spec.forceIndex = 'idx_products_status_scope_grid_dist';
      }
      return spec;
    };
    // 全国通用场景按场景分别查询再合并：避免 scene IN (...) + ORDER BY sortWeight 触发全表 filesort；
    // 电商按可售渠道分别查询（走 scene+channelKey+sortWeight 索引），其余场景直接按 scene 查询后在内存按可售渠道过滤
    const queryNationalScenes = async (makeSpec, perSceneLimit) => {
      const onlyConnected = policy.onlyConnectedPlatforms !== false;
      const perChannel = onlyConnected && !channelKey && sellable.length > 0;
      const probe = makeSpec('', '');
      if (probe.search && probe.search.keyword && probe.search.keyword.length >= 2) {
        // 关键词检索：一次查询覆盖全部全国场景（全文相关度排序可提前结束），避免按场景/渠道拆成十余路并发全文检索把 MySQL 打满
        probe.where = { ...probe.where };
        delete probe.where.scene;
        probe.in = { ...(probe.in || {}), scene: NATIONAL_SCENES };
        if (perChannel) probe.in.channelKey = sellable;
        if (probe.likeSearch) {
          // LIKE 检索必须显式走索引范围扫描，否则优化器会按 status+sortWeight 倒序扫全表找 240 条命中（数十秒）
          probe.forceIndex = probe.where.channelKey ? 'idx_products_status_channel_sort' : 'idx_products_status_scene_channel_sort';
        }
        if (perSceneLimit) probe.limit = Math.min(probe.limit, perSceneLimit);
        const r = await ctx.store.query('products', probe).catch(() => ({ items: [] }));
        const items = ((r && r.items) || []).filter(p => !perChannel || sellable.includes(p.channelKey));
        return { items, total: items.length };
      }
      const tasks = [];
      for (const sc of NATIONAL_SCENES) {
        if (sc === 'ec' && perChannel) {
          for (const ck of sellable) {
            if (ck === 'meituan') continue;
            const spec = makeSpec(sc, ck);
            if (perSceneLimit) spec.limit = Math.min(spec.limit, perSceneLimit);
            tasks.push(ctx.store.query('products', spec).then(r => (r && r.items) || []).catch(() => []));
          }
        } else {
          const spec = makeSpec(sc, '');
          if (perSceneLimit) spec.limit = Math.min(spec.limit, perSceneLimit);
          tasks.push(ctx.store.query('products', spec).then(r => (r && r.items) || []).catch(() => []));
        }
      }
      const lists = await Promise.all(tasks);
      const items = [];
      for (const l of lists) {
        for (const p of l) {
          if (perChannel && !sellable.includes(p.channelKey)) continue;
          items.push(p);
        }
      }
      return { items, total: items.length };
    };
    const fetchFuzzyPool = async () => {
      if (!cityName || (where.scene && NATIONAL_SCENE_SET.has(where.scene))) {
        // 全国场景（如电商）兜底候选池：电商按可售渠道拆开走 scene+channelKey+sortWeight 索引，其余场景强制 scene 索引，避免全表按 sortWeight 扫描
        if (where.scene === 'ec' && policy.onlyConnectedPlatforms !== false && !channelKey && sellable.length) {
          const tasks = sellable.filter(ck => ck !== 'meituan').map(ck => ctx.store.query('products', plainSpec({ scene: 'ec', channelKey: ck }, undefined, true))
            .then(r => (r && r.items) || []).catch(() => []));
          const lists = await Promise.all(tasks);
          const items = [];
          for (const l of lists) for (const p of l) items.push(p);
          return items;
        }
        const spec = plainSpec({});
        if (spec.where.scene && !spec.forceIndex) spec.forceIndex = 'idx_products_status_scene_sort';
        return ((await ctx.store.query('products', spec)).items) || [];
      }
      if (where.scene) {
        if (nearby) {
          const [nRes, cRes] = await Promise.all([
            ctx.store.query('products', plainSpec({ scene: where.scene, catalogScope: 'nearby', nearbyGrid: nearby.gridKey })),
            ctx.store.query('products', plainSpec({ scene: where.scene, city: cityName, catalogScope: 'city' }))
          ]);
          return dedupLocal([nRes, cRes]);
        }
        const cRes = await ctx.store.query('products', plainSpec({ scene: where.scene, city: cityName, catalogScope: 'city' }));
        return cRes.items || [];
      }
      const cRes = await ctx.store.query('products', plainSpec({ city: cityName }));
      const natRes = await queryNationalScenes((sc, ck) => plainSpec(ck ? { scene: sc, channelKey: ck } : { scene: sc }, undefined, true), 400);
      return dedupLocal([{ items: (cRes.items || []).concat(natRes.items || []) }]);
    };
    if (policy.onlyConnectedPlatforms !== false) {
      if (channelKey) {
        if (!sellable.includes(channelKey)) return { total: 0, page, pageSize, items: [] };
      } else if (sellable.length === 0) {
        return { total: 0, page, pageSize, items: [] };
      }
    }
    // 附近模式：只取当前网格内、且距离在半径（含网格取整缓冲）内的商品，默认由近到远
    const nearbySpec = (extraWhere) => {
      const spec = baseSpec({ catalogScope: 'nearby', nearbyGrid: nearby.gridKey, ...extraWhere });
      spec.range = {
        ...(spec.range || {}),
        distanceKm: { gt: 0, lte: Math.round((nearby.radiusKm + NEARBY_QUERY_BUFFER_KM) * 100) / 100 }
      };
      if (!query.sort || sort === 'default' || sort === 'distance') { spec.orderBy = 'distanceKm'; spec.orderDir = 'asc'; }
      return spec;
    };
    const mergeSorted = (localRes, natRes) => {
      const merged = [...localRes.items, ...natRes.items];
      if (nearby && (!query.sort || sort === 'default')) {
        // 附近模式未指定排序：有距离的本地商品由近到远排前，全国通用商品排后
        const hasDist = x => typeof x.distanceKm === 'number' && Number.isFinite(x.distanceKm);
        merged.sort((a, b) => {
          const ah = hasDist(a), bh = hasDist(b);
          if (ah && bh) return a.distanceKm - b.distanceKm || String(a.id || '').localeCompare(String(b.id || ''));
          if (ah !== bh) return ah ? -1 : 1;
          return 0;
        });
        return { total: localRes.total + natRes.total, items: merged };
      }
      const dir = orderDir === 'asc' ? 1 : -1;
      merged.sort((a, b) => {
        const av = a[orderBy], bv = b[orderBy];
        let c = 0;
        if (typeof av === 'number' && typeof bv === 'number') c = av - bv;
        else c = String(av ?? '').localeCompare(String(bv ?? ''), 'zh-CN');
        if (c !== 0) return c * dir;
        return String(a.id || '').localeCompare(String(b.id || ''));
      });
      return { total: localRes.total + natRes.total, items: merged };
    };
    const citySpec = (extraWhere, limitOverride) => {
      const spec = baseSpec({ city: cityName, catalogScope: 'city', ...extraWhere });
      if (limitOverride) spec.limit = limitOverride;
      return spec;
    };
    // 不分场景浏览时按本地场景分别取样：避免单次 city 全场景 LIMIT 被团购（索引顺序在前）占满，景点/民宿/外卖被挤掉
    const fetchAllCityScenes = async () => {
      const perScene = Math.max(120, Math.min(800, Math.ceil(candidateLimit / 2)));
      const lists = await Promise.all(Array.from(LOCAL_SCENE_SET).map(sc =>
        ctx.store.query('products', citySpec({ scene: sc }, perScene)).then(r => (r && r.items) || []).catch(() => [])
      ));
      const items = [];
      for (const l of lists) for (const p of l) items.push(p);
      return items;
    };
    // 同城 + 附近合并去重：附近网格商品优先（距离更近），同城目录补齐其余本地商品，避免重复且不漏本地套餐
    const dedupLocal = (lists) => {
      const seen = new Set();
      const items = [];
      for (const r of lists) {
        for (const p of (r && r.items) || []) {
          const k = `${p.channelKey || ''}|${p.platformItemId || p.externalId || p.sourceItemId || p.id}`;
          if (seen.has(k)) continue;
          seen.add(k);
          items.push(p);
        }
      }
      return items;
    };
    let res;
    if (!cityName || (where.scene && NATIONAL_SCENE_SET.has(where.scene))) {
      res = await ctx.store.query('products', baseSpec({}));
    } else if (where.scene) {
      // 本地场景：定位后同时纳入附近网格 + 当前城市全量同城商品（去重），保证外卖/套餐都是当地且数量充足
      if (nearby) {
        const [nRes, cRes] = await Promise.all([
          ctx.store.query('products', nearbySpec({ scene: where.scene })),
          ctx.store.query('products', citySpec({ scene: where.scene }))
        ]);
        const items = dedupLocal([nRes, cRes]);
        res = { items, total: items.length };
      } else {
        res = await ctx.store.query('products', citySpec({ scene: where.scene }));
      }
    } else {
      // 未指定场景：附近网格 + 当前城市全部本地品类（外卖/到店/酒店/门票/闪购）合并去重，全国场景单独取，统一排序分页
      const localPromise = (async () => {
        if (!nearby) {
          const items = await fetchAllCityScenes();
          return { items, total: items.length };
        }
        // 附近网格 + 同城按场景取样并行
        const [nRes, cItems] = await Promise.all([
          ctx.store.query('products', nearbySpec({})),
          fetchAllCityScenes()
        ]);
        const items = dedupLocal([nRes, { items: cItems }]);
        return { items, total: items.length };
      })();
      const [localRes, natRes] = await Promise.all([
        localPromise,
        queryNationalScenes((sc, ck) => baseSpec(ck ? { scene: sc, channelKey: ck } : { scene: sc }, undefined, true))
      ]);
      res = mergeSorted(localRes, natRes);
    }
    const config = await getCommissionConfig(ctx.store);
    const enrichedUser = user ? { ...user, teamActiveSelf: !!user.teamId } : null;
    // 隐藏暂未形成真实归因闭环的平台商品，并在过滤后重新分页，避免占位导致漏项与 total 失真
    const isTaobaoRaw = (p) => p.channelKey === 'taobao' || /^(淘宝|天猫)/.test(String(p.platform || '').trim());
    const visibleOf = (items) => {
      let list = (items || []).filter(p => !p.synthetic && !isHiddenProduct(p) && isPublicProductAllowed(p));
      if (excludeTaobao) list = list.filter(p => !isTaobaoRaw(p));
      if (minPriceCents !== null || maxPriceCents !== null) {
        list = list.filter((p) => {
          const pc = Number(p.priceCents);
          if (!Number.isFinite(pc)) return true;
          if (minPriceCents !== null && pc < minPriceCents) return false;
          if (maxPriceCents !== null && pc > maxPriceCents) return false;
          return true;
        });
      }
      return list;
    };
    let visibleRaw = visibleOf(res.items);
    // 价格治理：非搜索场景（列表/推荐/首页）过滤掉到手价不低于美团会员/神券基准价的美团系商品；
    // 用户主动搜索（keyword 非空）保留全部结果，不做隐藏也不做额外标注
    if (!keyword) {
      const guardNow = Date.now();
      visibleRaw = visibleRaw.filter(p => isRawRecommendable(p, channels[p.channelKey] || null, { user: enrichedUser, config, policy, nowMs: guardNow }));
    }
    let fuzzyUsed = false;
    if (keyword) {
      // 类京东/淘宝打分：分词后各词同时命中优先，其次标题/品牌/门店精确命中，再次同义词与错字容错
      let ranked = rankByRelevance(visibleRaw, parsedSearch);
      // 仅完全没命中时才扩大候选池做近似匹配；原来命中 <12 条就拉取上千条候选池，是长尾关键词搜索慢的主要原因
      if (ranked.length === 0 && sort === 'relevance') {
        try {
          const pool = await fetchFuzzyPool();
          const fb = visibleOf(pool);
          const seenP = new Set(ranked.map(p => p.id));
          const merged = ranked.slice();
          fb.forEach(p => { if (!seenP.has(p.id)) { seenP.add(p.id); merged.push(p); } });
          const rankedAll = rankByRelevance(merged, parsedSearch);
          const hasExact = ranked.some(p => keywordMatchTier(p, parsedSearch) >= 2);
          if (rankedAll.length > ranked.length) ranked = rankedAll;
          if (!hasExact && ranked.length) fuzzyUsed = true;
        } catch (e) { /* 兜底失败不影响精确结果 */ }
      }
      // 别名/拼音纠错（如 kfc→肯德基、肯得基→肯德基）或仅模糊相近命中时，标记 fuzzy 便于前端提示
      if (parsedSearch && parsedSearch.changed && ranked.length) fuzzyUsed = true;
      else if (!fuzzyUsed && ranked.length && ranked.every(p => evaluateProduct(p, parsedSearch).fuzzy)) fuzzyUsed = true;
      if (sort === 'relevance') {
        visibleRaw = ranked;
      } else {
        // 非相关度排序：保留命中的精确/相近结果，并剔除明显无关噪音
        const matched = visibleRaw.filter(p => searchRelevanceScore(p, parsedSearch) > 0);
        if (matched.length) visibleRaw = matched;
      }
    }
    // 无结果兜底推荐（明确标注，不跨渠道伪造报价）：
    // 1) 关键词无结果 → 同城+周边城市同场景同品类，排除仍命中原关键词（如原品牌名）的商品（same_category）；
    // 2) 本地场景无商品/仍无结果 → 周边城市（约 150km 内最近 5 城）同场景商品回填（nearby_city）；
    // 3) 无周边可用时最后回退当前城市同场景（same_scene），确保不空白。
    let recommendationFallback = false;
    let recommendationMeta = null;
    const FALLBACK_LIMIT = 60;
    try {
      const explicitLocalScene = LOCAL_SCENE_SET.has(where.scene || '') ? where.scene : '';
      const inferred = keyword ? inferRecommendationType(keyword, explicitLocalScene) : null;
      const effectiveScene = explicitLocalScene || (inferred && LOCAL_SCENE_SET.has(inferred.scene) ? inferred.scene : '');
      const originCityObj = city || (cityName ? cityCatalog.findCity(cityName) : null);
      const nearbyPlan = originCityObj
        ? cityCatalog.nearbyCities(originCityObj, { maxKm: query.fallbackMaxKm, limit: query.fallbackCityLimit })
        : [];
      const fallbackBaseWhere = () => {
        const w = { status: 'active' };
        if (where.platform) w.platform = where.platform;
        if (where.channelKey) w.channelKey = where.channelKey;
        return w;
      };
      const fallbackSpecFor = (cityForQuery, sceneName, searchTerm) => {
        const spec = {
          where: { ...fallbackBaseWhere(), scene: sceneName, city: cityForQuery },
          orderBy: 'sortWeight', orderDir: 'desc', limit: 120, offset: 0, skipCount: true
        };
        if (searchTerm) {
          spec.search = { keyword: searchTerm, fields: ['title', 'spec', 'brand', 'platform', 'category'] };
          spec.likeSearch = true;
          spec.forceIndex = 'idx_products_kw_city';
        } else {
          spec.forceIndex = 'idx_products_status_city_sort';
        }
        if (!where.channelKey && policy.onlyConnectedPlatforms !== false && sellable.length) spec.in = { channelKey: sellable };
        if (policy.allowNoCouponProducts === false) spec.range = { couponCents: { gt: 0 } };
        return spec;
      };
      const queryFallbackCity = async (cityNameForQuery, sceneName, searchTerm) => {
        if (!cityNameForQuery || !sceneName) return [];
        try {
          const r = await ctx.store.query('products', fallbackSpecFor(cityNameForQuery, sceneName, searchTerm));
          return (r && r.items) || [];
        } catch (e) { return []; }
      };
      const queryCityScene = async (cityNameForQuery, sceneName, searchTerm, excludeTerms) => {
        const raw = await queryFallbackCity(cityNameForQuery, sceneName, searchTerm);
        return visibleOf(raw).filter(p => !excludeTerms || !productMatchesAnyTerm(p, excludeTerms));
      };
      const applyRecommendation = (items, meta) => {
        if (!items || !items.length) return false;
        visibleRaw = items.slice(0, FALLBACK_LIMIT);
        recommendationFallback = true;
        recommendationMeta = meta;
        return true;
      };
      // 2) 周边城市同场景回填（按最近城市距离顺序）
      const tryNearbyCity = async (sceneName, excludeTerms) => {
        if (!sceneName || !nearbyPlan.length) return false;
        const lists = [];
        const hitCities = [];
        for (const c of nearbyPlan) {
          const items = await queryCityScene(c.name, sceneName, '', excludeTerms);
          if (items.length) {
            hitCities.push(c.name);
            lists.push({ items });
          }
        }
        return applyRecommendation(dedupLocal(lists), { type: 'nearby_city', originCity: cityName, cities: hitCities });
      };
      // 3) 最后回退：当前城市同场景
      const trySameCityScene = async (sceneName, excludeTerms) => {
        if (!sceneName || !cityName) return false;
        const items = await queryCityScene(cityName, sceneName, '', excludeTerms);
        return applyRecommendation(items, { type: 'same_scene', originCity: cityName, city: cityName, cities: [cityName], scene: sceneName });
      };
      if (visibleRaw.length === 0) {
        let done = false;
        // 1) 关键词同类型推荐（同城 + 周边城市同场景同品类；未指定场景时按关键词推断本地场景）
        if (keyword && (!where.scene || explicitLocalScene) && inferred && inferred.scene && LOCAL_SCENE_SET.has(inferred.scene)) {
          const queryCategory = inferred.queryCategory || inferred.category || '';
          if (queryCategory) {
            const excludeTerms = buildExcludeTerms(keyword, inferred);
            const cities = [{ name: cityName, distanceKm: 0 }, ...nearbyPlan].filter(c => c.name);
            const lists = [];
            const hitCities = [];
            for (const c of cities) {
              const items = await queryCityScene(c.name, inferred.scene, queryCategory, excludeTerms);
              if (items.length) {
                hitCities.push(c.name);
                lists.push({ items });
              }
            }
            if (applyRecommendation(dedupLocal(lists), {
              type: 'same_category', category: inferred.category || queryCategory,
              scene: inferred.scene, cities: hitCities
            })) done = true;
          }
        }
        // 2) 本地场景无商品 / 搜索仍无结果 → 周边城市同场景
        if (!done && effectiveScene) {
          const excludeTerms = keyword ? buildExcludeTerms(keyword, inferred || {}) : [];
          if (await tryNearbyCity(effectiveScene, excludeTerms)) done = true;
          else if (explicitLocalScene || !keyword) done = await trySameCityScene(effectiveScene, excludeTerms);
        }
      }
    } catch (e) { /* 推荐候选查询失败时保留原始空结果 */ }
    // 淘宝直连优先：直连淘宝商品足够覆盖时不再混入聚推客淘宝；不足时聚推客淘宝仅作为兜底补位（直连失败再走聚推客）
    if (!excludeTaobao) {
      const isDirectTb = (p) => p.channelKey === 'taobao';
      const isJtkTb = (p) => p.channelKey === 'jutuike' && (/^(淘宝|天猫)/.test(String(p.platform || '').trim()) || String(p.goodsSource || '').toLowerCase() === 'taobao');
      const jtkTb = visibleRaw.filter(isJtkTb);
      if (jtkTb.length) {
        const directTbCount = visibleRaw.filter(isDirectTb).length;
        if (directTbCount >= page * pageSize) {
          visibleRaw = visibleRaw.filter(p => !isJtkTb(p));
        } else {
          const normTitle = (t) => String(t || '').replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '').slice(0, 14);
          const directKeys = new Set(visibleRaw.filter(isDirectTb).map(p => normTitle(p.title)).filter(Boolean));
          const keepJtk = jtkTb.filter(p => {
            const k = normTitle(p.title);
            if (!k) return true;
            for (const dk of directKeys) if (dk === k || dk.includes(k) || k.includes(dk)) return false;
            return true;
          });
          visibleRaw = visibleRaw.filter(p => !isJtkTb(p)).concat(keepJtk);
        }
      }
    }
    // 用户开启定位后搜索：在搜索范围内按距离从近到远排序（有真实附近距离的在前，城市范围/无距离的保持相关度顺序排后）
    if (keyword && coords && (sort === 'relevance' || sort === 'distance')) {
      const distOf = (p) => {
        if (!p) return Infinity;
        if (p.channelKey === 'meituan' && p.catalogScope !== 'nearby') return Infinity;
        const d = Number(p.distanceKm);
        return Number.isFinite(d) && d > 0 ? d : Infinity;
      };
      const decorated = visibleRaw.map((p, i) => ({ p, i, d: distOf(p) }));
      decorated.sort((a, b) => (a.d === b.d ? (a.i - b.i) : (a.d - b.d)));
      visibleRaw = decorated.map(x => x.p);
    }
    // 同款选源强约束：直连渠道优先；同层级选净佣金最高的渠道；按平台/场景/门店隔离同款范围
    visibleRaw = channelPriority.selectBestOffers(visibleRaw, channels);
    // 活动商品优先：未搜索且综合排序时，把有券/补贴/平台活动标签/官方活动的商品排到前面（同层净佣金高者优先）
    if (!keyword && (sort === 'default' || sort === 'recommend')) {
      visibleRaw = promotionPriority.sortByPromotion(visibleRaw);
    }
    const total = visibleRaw.length;
    const pageRaw = visibleRaw.slice((page - 1) * pageSize, page * pageSize);
    const recommendationFor = (v) => {
      if (!recommendationFallback || !recommendationMeta) return null;
      if (recommendationMeta.type === 'same_category') {
        return { type: 'same_category', label: '同类推荐', category: recommendationMeta.category || '' };
      }
      if (recommendationMeta.type === 'nearby_city') {
        return { type: 'nearby_city', label: '周边城市推荐', city: v.city || recommendationMeta.originCity || cityName || '' };
      }
      return { type: 'same_scene', label: '同场景推荐', city: v.city || cityName, distanceKm: v.distanceKm, distanceText: v.distanceText || '' };
    };
    const items = pageRaw
      .map(p => userProductView(p, { user: enrichedUser, config, channels, policy, nowMs: Date.now() }))
      .filter(v => !v.pending && v.price != null)
      .map(v => {
        const rec = recommendationFor(v);
        return rec ? { ...v, recommendation: rec } : v;
      });
    return { total, page, pageSize, items, fuzzy: fuzzyUsed, recommendationFallback, fallback: recommendationMeta, livePending, city: cityName, nearby: nearby ? { gridKey: nearby.gridKey, radiusKm: nearby.radiusKm, areaId: nearby.areaId } : null, policy: { allowNoCouponProducts: policy.allowNoCouponProducts !== false, noCouponRebateEnabled: policy.noCouponRebateEnabled !== false } };
  }, { staleMs: 120000 });
}

// 小程序目录同步轻量模式（light=1）：只返回列表卡片需要的字段，并按场景/平台限额采样，
// 避免把全量商品（数千条、十几 MB）在冷启动时整包下发导致打开缓慢。
const SYNC_LIGHT_QUOTA = { ec: 480, groupbuy: 400, waimai: 320, instant: 180, hotel: 220, ticket: 200, movie: 80, ride: 80, express: 60, software: 60, travel: 80 };
// 本地各场景取样上限：必须按场景分别查询，避免 (status,city,scope,scene,sortWeight) 索引首段被团购占满
const SYNC_LOCAL_SCENE_LIMITS = { groupbuy: 700, waimai: 520, hotel: 460, ticket: 460, instant: 380 };
// 淘宝联盟直连精选：按消费词分散采样（内部选品用途，不对用户开放淘宝关键词搜索），保证首页/电商精选有真实可转链的直连商品
// 大体积目录快照独立小缓存：限制条目数，避免多城市/多渠道快照把进程内存撑爆
const syncRawCache = new TtlCache({ maxEntries: 16 });
const syncNatCache = new TtlCache({ maxEntries: 4 });
const taobaoShowcaseCache = new TtlCache({ maxEntries: 2 });

async function getDirectTaobaoShowcase(ctx, sellable) {
  if (sellable && sellable.length && !sellable.includes('taobao')) return [];
  // 长 TTL + stale-while-revalidate：走「精选评分」生成列索引一次查出（0.2s 级），不再做 12 路全文检索
  return taobaoShowcaseCache.getOrSet('taobao_direct_showcase:v3', 600000, async () => {
    const res = await ctx.store.query('products', {
      where: { status: 'active', scene: 'ec' },
      range: { showcaseScore: { gt: 0 } },
      orderBy: 'showcaseScore', orderDir: 'desc', limit: 1400, offset: 0, skipCount: true
    }).catch(() => ({ items: [] }));
    const valid = ((res && res.items) || []).filter(p => {
      if (!p || p.channelKey !== 'taobao' || !p.tbkClickUrl) return false;
      const pc = Number(p.priceCents) || 0;
      return pc >= 500 && pc <= 29900 && (Number(p.netCCents) || 0) > 0;
    });
    // 按分类轮转取样，避免高佣金商品集中在少数品类
    const byCat = new Map();
    for (const p of valid) {
      const c = String(p.category || '精选');
      if (!byCat.has(c)) byCat.set(c, []);
      byCat.get(c).push(p);
    }
    const groups = Array.from(byCat.values());
    const seen = new Set();
    const out = [];
    for (let i = 0; out.length < 1200; i += 1) {
      let added = false;
      for (const g of groups) {
        const p = g[i];
        if (!p) continue;
        added = true;
        if (seen.has(p.id)) continue;
        seen.add(p.id);
        out.push(p);
        if (out.length >= 1200) break;
      }
      if (!added) break;
    }
    return out;
  }, { staleMs: 1200000 });
}
const SYNC_LIGHT_DEFAULT_QUOTA = 80;
// 本地生活大牌名单：轻量同步优先各保留少量品牌商品，保证首页/大牌推荐品牌足够丰富且点进去有商品
const SYNC_LIGHT_DEFS = [
  { name: '肯德基', re: /肯德基|KFC/i }, { name: '麦当劳', re: /麦当劳|麦咖啡|McCafé/i }, { name: '海底捞', re: /海底捞/ },
  { name: '星巴克', re: /星巴克|Starbucks/i }, { name: '瑞幸', re: /瑞幸|luckin/i }, { name: '库迪', re: /库迪/ },
  { name: '必胜客', re: /必胜客/ }, { name: '汉堡王', re: /汉堡王/ }, { name: '霸王茶姬', re: /霸王茶姬/ },
  { name: '奈雪的茶', re: /奈雪的茶|奈雪/ }, { name: '喜茶', re: /喜茶/ }, { name: '蜜雪冰城', re: /蜜雪冰城|蜜雪/ },
  { name: '茶百道', re: /茶百道/ }, { name: '古茗', re: /古茗/ }, { name: '沪上阿姨', re: /沪上阿姨/ },
  { name: '塔斯汀', re: /塔斯汀/ }, { name: '华莱士', re: /华莱士/ }, { name: '正新鸡排', re: /正新鸡排|正新/ },
  { name: '德克士', re: /德克士/ }, { name: '永和大王', re: /永和大王/ }, { name: '杨国福', re: /杨国福/ },
  { name: '张亮麻辣烫', re: /张亮麻辣烫/ }, { name: '绝味鸭脖', re: /绝味/ }, { name: '周黑鸭', re: /周黑鸭/ },
  { name: '紫燕百味鸡', re: /紫燕/ }, { name: '西贝', re: /西贝/ }, { name: '呷哺', re: /呷哺/ }, { name: '太二', re: /太二/ },
  { name: '木屋烧烤', re: /木屋烧烤/ }, { name: '小龙坎', re: /小龙坎/ }, { name: '外婆家', re: /外婆家/ },
  { name: '老乡鸡', re: /老乡鸡/ }, { name: '吉野家', re: /吉野家/ }, { name: '真功夫', re: /真功夫/ },
  { name: '牛约堡', re: /牛约堡/ }, { name: '熊喵来了火锅', re: /熊喵来了/ }, { name: 'CoCo都可', re: /CoCo都可|CoCo/ },
  { name: '锅圈食汇', re: /锅圈食汇|锅圈/ }, { name: '牛New寿喜烧', re: /牛New寿喜烧|牛New/i },
  { name: '达美乐比萨', re: /达美乐|Domino/i }, { name: '喜姐炸串', re: /喜姐/ }, { name: 'Tims天好咖啡', re: /Tims|天好咖啡/i },
  { name: '乐乐茶', re: /乐乐茶|LELECHA/i }, { name: '茉莉奶白', re: /茉莉奶白/ }, { name: '夸父炸串', re: /夸父/ },
  { name: '书亦烧仙草', re: /书亦/ }, { name: '阿水大杯茶', re: /阿水/ }, { name: '益禾堂', re: /益禾堂/ }, { name: '1点点', re: /1点点|一点点/ }
];
const SYNC_LIGHT_LOCAL_SCENES = new Set(['waimai', 'groupbuy', 'instant']);
function lightBigBrandOf(p) {
  const txt = [p.brand, p.storeName, p.title, p.spec].filter(Boolean).join(' ');
  for (const d of SYNC_LIGHT_DEFS) if (d.re.test(txt)) return d.name;
  return '';
}
function lightNationwide(p) {
  const cities = Number(p.availablePoiCityNum) || 0;
  const pois = Number(p.availablePoiNum) || 0;
  if (cities > 0 || pois > 0) return cities >= 20 || pois >= 20;
  return /全国|通用|通兑/.test(String(p.title || ''));
}
// 首页大牌推荐品牌池：按当前城市走生成列索引查询（限量），不再整表加载全部商品
async function getLightBrandShowcase(ctx, sellable, cityName) {
  if (!cityName) return [];
  let all = [];
  try {
    // 按场景分别取样：单次 city 全场景 LIMIT 会被团购占满，外卖/闪购品牌几乎取不到
    const perScene = [['waimai', 600], ['groupbuy', 700], ['instant', 460]];
    const lists = await Promise.all(perScene.map(([sc, lim]) => {
      const spec = {
        where: { status: 'active', city: cityName, scene: sc },
        orderBy: 'sortWeight', orderDir: 'desc', limit: lim, offset: 0, skipCount: true,
        forceIndex: 'idx_products_status_city_scope_scene_sort', noIdOrder: true
      };
      if (sellable && sellable.length) spec.in = { channelKey: sellable };
      return ctx.store.query('products', spec).then(r => (r && r.items) || []).catch(() => []);
    }));
    for (const l of lists) for (const p of l) all.push(p);
  } catch (e) { all = []; }
  const byBrand = new Map();
  for (const p of all) {
    if (!p || isHiddenProduct(p) || !isPublicProductAllowed(p) || PUBLIC_BLOCKED_CHANNELS.has(p.channelKey)) continue;
    if (sellable && sellable.length && !sellable.includes(p.channelKey)) continue;
    // 本地属性商品必须属于当前城市；无 city 字段的为全国通用活动券才可跨城展示（美团本地商品必须有城市）
    const pCity = cityCatalog.normalizeCityInput(p.city);
    if (pCity && pCity !== cityName) continue;
    if (!pCity && String(p.channelKey || '') === 'meituan') continue;
    const b = lightBigBrandOf(p);
    if (!b || !lightNationwide(p)) continue;
    const arr = byBrand.get(b) || [];
    if (arr.length >= 4) continue;
    const price = Number(p.priceCents) || 0;
    const orig = Number(p.origPriceCents) || 0;
    if (price > 0 && orig > 0 && price > orig) continue;
    arr.push(p);
    byBrand.set(b, arr);
  }
  const items = [];
  for (const arr of byBrand.values()) for (const p of arr) items.push(p);
  return items;
}
function capLightProducts(list) {
  const counts = {};
  const brandCounts = {};
  const out = [];
  const rest = [];
  // 第一轮：本地生活全国可用大牌，每个品牌跨场景合计最多保留 4 个，保证首页大牌推荐品牌齐全且点进去有商品
  for (const p of list || []) {
    if (!p) continue;
    const scene = String(p.scene || '');
    if (SYNC_LIGHT_LOCAL_SCENES.has(scene)) {
      const b = lightBigBrandOf(p);
      if (b && lightNationwide(p)) {
        const key = scene + '|' + String(p.platform || '');
        const quota = Number(SYNC_LIGHT_QUOTA[scene]) || SYNC_LIGHT_DEFAULT_QUOTA;
        if ((brandCounts[b] || 0) < 4 && (counts[key] || 0) < quota) {
          brandCounts[b] = (brandCounts[b] || 0) + 1;
          counts[key] = (counts[key] || 0) + 1;
          out.push(p);
          continue;
        }
      }
    }
    rest.push(p);
  }
  // 第二轮：按场景/平台限额补齐其余商品
  const got = new Set(out.map(p => p.id));
  for (const p of rest) {
    if (!p || got.has(p.id)) continue;
    const scene = String(p.scene || '');
    const key = scene + '|' + String(p.platform || '');
    const quota = Number(SYNC_LIGHT_QUOTA[scene]) || SYNC_LIGHT_DEFAULT_QUOTA;
    const n = counts[key] || 0;
    if (n >= quota) continue;
    counts[key] = n + 1;
    got.add(p.id);
    out.push(p);
  }
  return out;
}
const SYNC_LIGHT_FIELDS = [
  'id', 'scene', 'platform', 'title', 'spec', 'emoji', 'imageUrl', 'imageBg', 'shopName', 'comments', 'goodRate',
  'purchasePriceCents', 'thresholdPriceCents', 'commissionRate', 'tags', 'category', 'categoryPath', 'sold',
  'storeId', 'storeName', 'storeAddr', 'city', 'pkgSpec', 'hotelId', 'hotelName', 'roomId', 'roomName', 'roomSpec', 'spuKey',
  'groupbuy', 'validity', 'brand', 'rating', 'availablePoiNum', 'availablePoiCityNum', 'distanceKm', 'distanceText',
  'deliveryFeeCents', 'deliveryDuration', 'minOrderCents', 'pending', 'hasCoupon', 'linkMode', 'linkCapability',
  'actionType', 'actionLabel', 'capabilityLabel', 'price', 'origPrice', 'coupon', 'purchaseAvailable', 'purchaseNotice',
  'estimateBeans', 'estimateAmount', 'shareEstimateBeans', 'shareEstimateAmount', 'sharePreviewBeans', 'sharePreviewAmount',
  'shareOpened', 'rebateAvailable', 'updatedAt', 'promo'
];
function slimSyncView(v) {
  const out = {};
  for (const k of SYNC_LIGHT_FIELDS) if (v[k] !== undefined) out[k] = v[k];
  return out;
}

/**
 * 小程序全量目录同步（本地缓存 + 增量更新）：
 * - since=0 或版本不一致：返回当前城市/附近 + 全国通用场景的全部可见商品（mode=full）；
 * - since>0：仅返回 updatedAt >= since 的变更商品（mode=delta），客户端合并进本地缓存；
 * - light=1：小程序端轻量模式，限额采样 + 仅列表字段，首屏更快；
 * - serverTime 用于下一次 since，客户端持久化全量数据后无需每次全量下载。
 */
async function syncCatalogPublic(ctx, user, query = {}) {
  const light = query.light === '1' || query.light === 1 || query.light === true;
  const serverTime = Date.now();
  const cityInput = query.city ? String(query.city).trim().slice(0, 30) : '';
  const coords = nearbyCatalog.normalizeCoords(query.lat, query.lng);
  let city = cityInput ? cityCatalog.findCity(cityInput) : null;
  if (!city && coords) {
    try { city = nearbyCatalog.resolveCityByCoords(coords.lat, coords.lng); } catch (e) { city = null; }
  }
  const cityName = city ? city.name : cityCatalog.normalizeCityInput(cityInput);
  let nearby = null;
  if (city) {
    // 已有同城目录立即返回（刷新放后台），附近网格也先返回已落库商品、拉取放后台
    await warmCityCatalog(ctx, city);
    if (coords) nearby = resolveNearbyFast(ctx, city, query);
  }
  const policy = await getProductPolicy(ctx.store);
  const channels = await cachedChannels(ctx);
  const sellable = sellableChannelKeys(channels);
  const clientVersion = Number(query.v) || 0;
  const since = Math.max(0, Number(query.since) || 0);
  const fullMode = !since || clientVersion !== SYNC_CATALOG_VERSION;
  const baseView = {
    catalogVersion: SYNC_CATALOG_VERSION,
    mode: fullMode ? 'full' : 'delta',
    serverTime,
    city: cityName,
    nearby: nearby ? { gridKey: nearby.gridKey, radiusKm: nearby.radiusKm, areaId: nearby.areaId } : null,
    policy: {
      allowNoCouponProducts: policy.allowNoCouponProducts !== false,
      noCouponRebateEnabled: policy.noCouponRebateEnabled !== false
    },
    // 小程序运行配置随同步下发：新增/替换平台或调整场景可展示平台只改服务端
    clientConfig: clientRuntimeConfig()
  };
  if (policy.onlyConnectedPlatforms !== false && sellable.length === 0) {
    return { ...baseView, total: 0, items: [], removedIds: [] };
  }
  const localLimit = light ? 1200 : 2500;
  const baseSpec = (extraWhere, extraIn, limitOverride) => {
    const spec = { where: { status: 'active', ...extraWhere }, orderBy: 'sortWeight', orderDir: 'desc', limit: limitOverride || localLimit, offset: 0, skipCount: true };
    if (policy.onlyConnectedPlatforms !== false) spec.in = { ...(extraWhere && extraWhere.channelKey ? {} : { channelKey: sellable }), ...(extraIn || {}) };
    else if (extraIn) spec.in = extraIn;
    if (policy.allowNoCouponProducts === false) spec.range = { couponCents: { gt: 0 } };
    if (spec.where.scene === 'ec' && spec.where.channelKey) {
      spec.forceIndex = 'idx_products_status_scene_channel_sort';
      spec.noIdOrder = true;
    } else if (spec.where.city) {
      spec.forceIndex = spec.where.scene ? 'idx_products_status_city_scope_scene_sort' : 'idx_products_status_city_sort';
    } else if (spec.where.catalogScope === 'nearby' && spec.where.nearbyGrid) {
      spec.forceIndex = 'idx_products_status_scope_grid_dist';
    }
    return spec;
  };
  const citySpec = (extraWhere) => baseSpec({ city: cityName, catalogScope: 'city', ...extraWhere });
  const nearbySpec = (extraWhere) => {
    const spec = baseSpec({ catalogScope: 'nearby', nearbyGrid: nearby.gridKey, ...extraWhere });
    spec.range = {
      ...(spec.range || {}),
      distanceKm: { gt: 0, lte: Math.round((nearby.radiusKm + NEARBY_QUERY_BUFFER_KM) * 100) / 100 }
    };
    return spec;
  };
  const sellableTag = (sellable || []).join(',');
  // 原始商品查询缓存：小容量独立缓存 + 2 分钟新鲜期 + 5 分钟 stale-while-revalidate，切城市/首屏不再重复大查询
  const rawKey = `${sellableTag}|${policyFingerprint(policy)}|${cityName}|${nearby ? `${nearby.gridKey}:${nearby.radiusKm}` : 'city'}|${light ? 1 : 0}`;
  const natKey = `${sellableTag}|${policyFingerprint(policy)}|${light ? 1 : 0}`;
  const fetchNational = async () => {
    // 全国场景分开取、电商按可售渠道分别取（强制走 scene+channelKey 索引），避免单渠道海量商品挤占其他场景或触发 filesort
    const ecChannels = (sellable && sellable.length ? sellable : ['taobao', 'jutuike', 'jd']).filter(k => k !== 'meituan');
    const tasks = [];
    for (const sc of NATIONAL_SCENES) {
      if (sc === 'ec') {
        for (const ck of ecChannels) {
          tasks.push(ctx.store.query('products', baseSpec({ scene: 'ec', channelKey: ck }, undefined, light ? 260 : 700))
            .then(r => (r && r.items) || []).catch(() => []));
        }
      } else {
        tasks.push(ctx.store.query('products', baseSpec({ scene: sc }, undefined, light ? 140 : 400))
          .then(r => (r && r.items) || []).catch(() => []));
      }
    }
    const lists = await Promise.all(tasks);
    const out = [];
    for (const l of lists) for (const p of l) out.push(p);
    return out;
  };
  const [rawData, natItems] = await Promise.all([
    syncRawCache.getOrSet(rawKey, 120000, async () => {
      const localPromise = (async () => {
        if (!cityName) return [];
        // 同城本地商品按场景分别取样：单次 city 全场景 LIMIT 会被团购（索引顺序在前）占满，
        // 导致酒店/景点/外卖/闪购在同步目录里数量骤减
        const fetchCityScenes = async () => {
          const lists = await Promise.all(Array.from(LOCAL_SCENE_SET).map(sc =>
            ctx.store.query('products', baseSpec(
              { city: cityName, catalogScope: 'city', scene: sc }, undefined, SYNC_LOCAL_SCENE_LIMITS[sc] || 400
            )).then(r => (r && r.items) || []).catch(() => [])
          ));
          const out = [];
          for (const l of lists) for (const p of l) out.push(p);
          return out;
        };
        if (!nearby) return fetchCityScenes();
        // 同城按场景取样 + 附近网格并行
        const [nRes, cItems] = await Promise.all([
          ctx.store.query('products', nearbySpec({})),
          fetchCityScenes()
        ]);
        const cRes = { items: cItems };
        const seen = new Set();
        const items = [];
        for (const r of [nRes, cRes]) {
          for (const p of ((r && r.items) || [])) {
            const k = `${p.channelKey || ''}|${p.platformItemId || p.externalId || p.sourceItemId || p.id}`;
            if (seen.has(k)) continue;
            seen.add(k);
            items.push(p);
          }
        }
        return items;
      })();
      const [l, b] = await Promise.all([
        localPromise,
        light ? getLightBrandShowcase(ctx, sellable, cityName) : Promise.resolve([])
      ]);
      return { local: l || [], brand: b || [] };
    }, { staleMs: 300000 }),
    // 全国通用场景跨城市复用，不随城市切换重复扫描
    syncNatCache.getOrSet(natKey, 120000, fetchNational, { staleMs: 300000 })
  ]);
  const localItems = rawData.local;
  const natRes = { items: natItems };
  const brandItems = rawData.brand;
  // 淘宝联盟直连商品：独立采样并入全国目录；直连优先，转链失败再走聚推客兜底
  const directTaoItems = fullMode ? await getDirectTaobaoShowcase(ctx, sellable).catch(() => []) : [];
  const seenIds = new Set();
  const merged = [];
  for (const p of [...(brandItems || []), ...(localItems || []), ...(directTaoItems || []), ...((natRes && natRes.items) || [])]) {
    if (!p || seenIds.has(p.id)) continue;
    seenIds.add(p.id);
    merged.push(p);
  }
  const visibleRawBase = merged.filter(p => p && !p.synthetic && !isHiddenProduct(p) && isPublicProductAllowed(p) && !PUBLIC_BLOCKED_CHANNELS.has(p.channelKey) && p.status === 'active');
  // 同款选源强约束：直连优先 → 同层净佣金最高；去重后再做限额采样，避免聚合同款挤占直连商品名额
  // 活动优先：采样前先按活动力度排序，保证各场景限额名额优先给活动商品（同层净佣金高者在前）
  const promoOrdered = promotionPriority.sortByPromotion(channelPriority.selectBestOffers(visibleRawBase, channels));
  const sourceRaw = light ? capLightProducts(promoOrdered) : promoOrdered;
  const picked = fullMode ? sourceRaw : sourceRaw.filter(p => Number(p.updatedAt || 0) >= since);
  const config = await getCommissionConfig(ctx.store);
  const enrichedUser = user ? { ...user, teamActiveSelf: !!user.teamId } : null;
  const nowMs = Date.now();
  let items = picked
    .map(p => userProductView(p, { user: enrichedUser, config, channels, policy, nowMs }))
    .filter(v => !v.pending && v.price != null)
    // 价格治理：客户端目录（首页/场景/分组/猜你喜欢）默认不包含到手价不低于美团会员/神券基准价的美团系商品
    .filter(v => v.recommendable !== false);
  if (light) items = items.map(slimSyncView);
  return {
    ...baseView,
    total: fullMode ? items.length : sourceRaw.length,
    items,
    removedIds: []
  };
}

async function getProductPublic(ctx, user, id) {
  const { store } = ctx;
  const policy = await getProductPolicy(store);
  const userCtx = userCacheTag(user);
  const cached = await ctx.cache.getOrSet(`catalog:product:${id}:${userCtx}:${policyFingerprint(policy)}`, 30000, async () => {
    const found = await store.get('products', id);
    if (!found || found.status === 'deleted' || found.synthetic || PUBLIC_BLOCKED_CHANNELS.has(found.channelKey) || isHiddenProduct(found) || !isPublicProductAllowed(found)) return null; // 负缓存防穿透（含合规下线渠道与暂未闭环平台）
    const channels = await cachedChannels(ctx);
    // 同款直连优先：旧链接/历史缓存若指向聚推客同款，详情也切换到已接通的直连同款（同层净佣金最高者）
    const p = await channelPriority.findPreferredProduct(ctx, found, channels);
    const config = await getCommissionConfig(store);
    const enrichedUser = user ? { ...user, teamActiveSelf: !!user.teamId } : null;
    const view = userProductView(p, { user: enrichedUser, config, channels, policy, nowMs: Date.now() });
    const visible = x => !isHiddenProduct(x) && (!policy || policy.onlyConnectedPlatforms === false || !userProductView(x, { user: null, config, channels, policy }).pending);
    // 同款/同店关联仅在相同目录范围（同城或同一附近网格）内匹配，避免附近与同城重复商品互相串入
    const pScope = p.catalogScope || 'city';
    const sameScope = x => (x.catalogScope || 'city') === pScope && (pScope !== 'nearby' || x.nearbyGrid === p.nearbyGrid);
    if (p.spuKey) {
      const related = (await store.findBy('products', 'spuKey', p.spuKey)).filter(x => x.id !== p.id && x.status === 'active' && sameScope(x) && visible(x));
      view.sameSpu = related.map(x => userProductView(x, { user: enrichedUser, config, channels, policy }));
    }
    if (p.storeId) {
      const related = (await store.findBy('products', 'storeId', p.storeId)).filter(x => x.scene === 'waimai' && x.id !== p.id && x.status === 'active' && sameScope(x) && visible(x));
      view.sameStore = related.map(x => userProductView(x, { user: enrichedUser, config, channels, policy }));
    }
    return view;
  }, { staleMs: 120000 });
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
    // 合规：不做跨平台比价；同款 / 同店商品仅保留佣金更高的一家平台展示（spu / storeId / roomId / spuKey 定位同款）
    if (type === 'spu') items = (await store.findBy('products', 'spuKey', key)).filter(p => p.status === 'active');
    else if (type === 'waimai') items = (await store.findBy('products', 'storeId', key)).filter(p => p.scene === 'waimai' && p.status === 'active');
    else if (type === 'hotel') {
      items = [...(await store.findBy('products', 'roomId', key)), ...(await store.findBy('products', 'spuKey', key))];
      const seen = new Set(); items = items.filter(p => !seen.has(p.id) && seen.add(p.id));
    } else if (type === 'groupbuy') items = (await store.findBy('products', 'spuKey', key)).filter(p => p.scene === 'groupbuy' && p.status === 'active');
    items = items.filter(p => !p.synthetic && !isHiddenProduct(p) && isPublicProductAllowed(p));
    if (onlyConnected) {
      if (sellable.length === 0) items = [];
      else items = items.filter(p => sellable.includes(p.channelKey));
    }
    if (policy.allowNoCouponProducts === false) items = items.filter(p => (p.couponCents || 0) > 0);
    const views = items.map(p => userProductView(p, { user: enrichedUser, config, channels, policy })).filter(v => !v.pending && v.price != null);
    // 只能展示一家时：直连优先 → 同层净佣金最高，不做多平台并列比较
    const bestRaw = channelPriority.pickBestOffer(items, channels);
    const chosen = bestRaw ? (views.find(v => v.id === bestRaw.id) || null) : null;
    return {
      type, key, singlePlatformOnly: true, strictSameProduct: policy.strictCompare !== false,
      cheapestId: chosen ? chosen.id : null, selectedId: chosen ? chosen.id : null,
      items: chosen ? [chosen] : []
    };
  });
}

/* ===== 类京东/淘宝模糊搜索：分词 + 别名/拼音纠错 + 同义词扩展 + 错字容错 + 多词 AND 匹配 + 相关度打分 ===== */
const SEARCH_ASCII_ALIASES = [
  [/^(?:kfc|kdj|kendeji)$/, '肯德基'],
  [/^(?:mcd|mcdonalds?|mdl|maidanglao)$/, '麦当劳'],
  [/^(?:starbucks?|sbk|xbk)$/, '星巴克'],
  [/^(?:luckin|lk|rx)$/, '瑞幸'],
  [/^(?:heytea|xc)$/, '喜茶'],
  [/^(?:mixue|mxbc)$/, '蜜雪冰城'],
  [/^(?:haidilao|hdl)$/, '海底捞'],
  [/^(?:pizzahut|bsk)$/, '必胜客'],
  [/^(?:burgerking|hbw)$/, '汉堡王'],
  [/^(?:cotti|kd)$/, '库迪'],
  [/^(?:hls)$/, '华莱士'],
  [/^(?:tst)$/, '塔斯汀'],
  [/^(?:huoguo|hg)$/, '火锅'],
  [/^(?:naicha|nc)$/, '奶茶'],
  [/^(?:kafei|kf)$/, '咖啡'],
  [/^(?:shaokao|sk)$/, '烧烤'],
  [/^(?:zizhu|zzc)$/, '自助餐'],
  [/^(?:zhaji|zj)$/, '炸鸡'],
  [/^(?:malatang|mlt)$/, '麻辣烫'],
  [/^(?:suancaiyu)$/, '酸菜鱼'],
  [/^(?:xiaolongxia|xlx)$/, '小龙虾'],
  [/^(?:meijia|mj)$/, '美甲'],
  [/^(?:meifa|mf)$/, '美发'],
  [/^(?:dianying|dy)$/, '电影'],
  [/^(?:jiudian|jd)$/, '酒店'],
  [/^(?:menpiao|mp)$/, '门票'],
  [/^(?:waimai|wm)$/, '外卖'],
  [/^(?:dangao|dg)$/, '蛋糕'],
  [/^(?:kaorou|kr)$/, '烤肉'],
  [/^(?:haixian|hx)$/, '海鲜'],
  [/^(?:hanbao|hb)$/, '汉堡'],
  [/^(?:pisa|ps)$/, '披萨'],
  [/^(?:jiaozi|jz)$/, '饺子'],
  [/^(?:mianguan|mg)$/, '面馆'],
  [/^(?:anmo|am)$/, '按摩'],
  [/^(?:zuliao|zl)$/, '足疗'],
  [/^(?:jianshen|js)$/, '健身'],
  [/^(?:lifa|lf)$/, '理发'],
  [/^(?:kouqiang|kq)$/, '口腔'],
  [/^(?:qinzi|qz)$/, '亲子'],
  [/^(?:chongwu|cw)$/, '宠物'],
  [/^(?:chaoshi|cs)$/, '超市'],
  [/^(?:shuiguo|sg)$/, '水果'],
  [/^(?:zizhucan)$/, '自助餐']
];
const SEARCH_CN_ALIASES = [
  [/肯得基|肯得鸡|肯德鸡/, '肯德基'],
  [/麦当老|麦丹劳/, '麦当劳'],
  [/星吧克|星8克/, '星巴克'],
  [/瑞兴|瑞辛/, '瑞幸'],
  [/喜查/, '喜茶'],
  [/蜜雪冰成/, '蜜雪冰城'],
  [/华莱土/, '华莱士'],
  [/塔司汀/, '塔斯汀'],
  [/火窝|火郭/, '火锅'],
  [/奶荼/, '奶茶'],
  [/咖非/, '咖啡'],
  [/少烤/, '烧烤'],
  [/自组餐/, '自助餐'],
  [/炸机/, '炸鸡'],
  [/麻辣汤/, '麻辣烫'],
  [/酸菜鱼/, '酸菜鱼'],
  [/小龙虾/, '小龙虾']
];
// 同义词组：命中任一成员时可扩展召回，但同义词命中权重略低于原词
const SEARCH_SYNONYM_GROUPS = [
  ['奶茶', '茶饮', '饮品', '果茶'],
  ['咖啡', '拿铁', '美式', '咖啡厅'],
  ['火锅', '涮肉', '涮锅', '火锅店'],
  ['烧烤', '烤串', '串串', '烤肉'],
  ['酒店', '宾馆', '住宿', '客栈', '民宿'],
  ['电影', '影城', '影院', '电影院'],
  ['美甲', '美睫'],
  ['蛋糕', '烘焙', '甜品'],
  ['海鲜', '生蚝', '小龙虾'],
  ['快餐', '简餐', '汉堡', '炸鸡'],
  ['门票', '景区', '乐园', '景点'],
  ['外卖', '到家'],
  ['按摩', '推拿', '足疗', 'SPA'],
  ['理发', '美发', '剪发', '烫发'],
  ['超市', '便利店', '生鲜'],
  ['自助餐', '自助'],
  ['汉堡', '汉堡包', '汉堡店'],
  ['披萨', '比萨', '披萨店'],
  ['烤鱼', '酸菜鱼'],
  ['亲子', '儿童'],
  ['宠物', '宠物店'],
  ['口腔', '牙科'],
  ['健身', '健身房'],
  ['洗车', '汽车美容'],
  ['洗衣', '干洗'],
  ['早餐', '早点'],
  ['夜宵', '宵夜'],
  ['米线', '米粉', '螺蛳粉'],
  ['饺子', '水饺', '馄饨'],
  ['面馆', '拉面', '面条']
];
const SEARCH_SYNONYM_MAP = new Map();
for (const group of SEARCH_SYNONYM_GROUPS) {
  for (const w of group) {
    const key = String(w).toLowerCase();
    const set = SEARCH_SYNONYM_MAP.get(key) || new Set();
    group.forEach(x => set.add(String(x).toLowerCase()));
    SEARCH_SYNONYM_MAP.set(key, set);
  }
}
// 分词词典：常见品类/品牌/规格词，支持无空格中文串切分（如「肯德基汉堡」→ 肯德基 + 汉堡）
const SEARCH_DICT = new Set([
  ...SEARCH_SYNONYM_GROUPS.flat().map(w => String(w).toLowerCase()),
  ...SEARCH_CN_ALIASES.map(([, to]) => String(to).toLowerCase()),
  '单人餐', '双人餐', '三人餐', '四人餐', '套餐', '代金券', '抵用券', '优惠券', '团购', '自助', '门票', '酒店', '外卖',
  '民宿', '客栈', '钟点房', '烤肉', '火锅', '奶茶', '咖啡', '烧烤', '汉堡', '披萨', '炸鸡', '麻辣烫', '米线', '螺蛳粉',
  '蛋糕', '甜品', '面包', '超市', '便利店', '水果', '美甲', '美睫', '美发', '理发', '染发', '烫发', '按摩', '足疗', '推拿',
  '洗浴', '汗蒸', '健身', '瑜伽', '游泳', '电影', '密室', '剧本杀', '亲子', '儿童', '宠物', '洗车', '口腔', '体检', '写真',
  '摄影', '鲜花', '药店', '零食', '早餐', '午餐', '晚餐', '夜宵', '下午茶', '新客', '学生', '双人', '单人', '情侣', '家庭',
  '特惠', '特价', '限时', '秒杀', '招牌', '人气', '爆款', '推荐', '景区', '乐园', '演出', '展览', '滑雪', '温泉', '采耳',
  '纹绣', '头疗', '养发', '早教', '驾校', '家政', '维修', '眼镜', '配镜', '婚庆', '美食', '小吃', '快餐', '西餐', '日料',
  '韩餐', '川菜', '湘菜', '粤菜', '东北菜', '海鲜', '自助餐', '肯德基', '麦当劳', '星巴克', '瑞幸', '喜茶', '蜜雪冰城',
  '海底捞', '必胜客', '汉堡王', '库迪', '华莱士', '塔斯汀', '咖啡', '奶茶', '酒店', '外卖', '闪购'
]);
function normFuzzyText(v) {
  return String(v || '').toLowerCase().replace(/[\s·\-_—，。,.!！?？、/\\()（）【】\[\]《》"'“”‘’`~@#$%^&*+=|:：;；]/g, '');
}
function correctSearchTerm(term) {
  const norm = normFuzzyText(term);
  if (!norm) return '';
  for (const [re, to] of SEARCH_ASCII_ALIASES) if (re.test(norm)) return to;
  for (const [re, to] of SEARCH_CN_ALIASES) if (re.test(norm)) return to;
  return norm;
}
function expandFuzzyQuery(kw) {
  return correctSearchTerm(kw);
}
function segmentSearchTerms(raw) {
  const text = String(raw || '').trim().toLowerCase();
  if (!text) return [];
  const parts = text.split(/[\s,，、;；/|+]+/).filter(Boolean);
  const out = [];
  for (const part of parts) {
    if (part.length <= 2) { out.push(part); continue; }
    let i = 0;
    let buf = '';
    while (i < part.length) {
      let hit = '';
      for (let len = Math.min(6, part.length - i); len >= 2; len -= 1) {
        const sub = part.slice(i, i + len);
        if (SEARCH_DICT.has(sub)) { hit = sub; break; }
      }
      if (hit) {
        if (buf) { out.push(buf); buf = ''; }
        out.push(hit);
        i += hit.length;
      } else {
        buf += part[i];
        i += 1;
      }
    }
    if (buf) out.push(buf);
  }
  return Array.from(new Set(out.filter(Boolean))).slice(0, 6);
}
function termVariants(term) {
  const primary = correctSearchTerm(term);
  const out = [];
  const seen = new Set();
  const push = (w, weight, kind) => {
    const n = normFuzzyText(w);
    if (!n || seen.has(n)) return;
    seen.add(n);
    out.push({ text: n, weight, kind });
  };
  push(primary, 1, 'primary');
  const group = SEARCH_SYNONYM_MAP.get(primary) || SEARCH_SYNONYM_MAP.get(normFuzzyText(term));
  if (group) for (const w of group) push(w, 0.9, 'synonym');
  return out;
}
function parseSearchQuery(keyword) {
  const raw = String(keyword || '').trim();
  const terms = segmentSearchTerms(raw);
  const termInfos = terms.map((t) => {
    const primary = correctSearchTerm(t);
    return { raw: t, primary, variants: termVariants(t) };
  }).filter(info => info.variants.length);
  const tokenGroups = [];
  for (const info of termInfos) {
    const arr = [];
    const push = (t) => { if (t && !arr.includes(t)) arr.push(t); };
    for (const v of info.variants) {
      const s = v.text;
      if (!s) continue;
      if (s.length <= 2) push(s);
      else {
        if (s.length <= 4) push(s);
        for (let i = 0; i < s.length - 1; i += 1) push(s.slice(i, i + 2));
      }
    }
    if (arr.length) tokenGroups.push(arr.slice(0, 8));
  }
  const tokens = [];
  for (const g of tokenGroups) for (const t of g) if (!tokens.includes(t)) tokens.push(t);
  const corrected = termInfos.map(i => i.primary).filter(Boolean).join(' ');
  const changed = termInfos.some(i => i.primary !== normFuzzyText(i.raw));
  return { raw, terms, termInfos, tokenGroups, tokens: tokens.slice(0, 24), corrected, changed };
}
const searchFieldCache = new WeakMap();
function searchFields(p) {
  let f = searchFieldCache.get(p);
  if (f) return f;
  const title = normFuzzyText(p.title);
  const brand = normFuzzyText(p.brand);
  const store = normFuzzyText([p.storeName, p.hotelName, p.roomName].filter(Boolean).join(' '));
  const extra = normFuzzyText([p.spec, p.category, (p.tags || []).join(' '), p.platform].filter(Boolean).join(' '));
  f = { title, brand, store, extra };
  searchFieldCache.set(p, f);
  return f;
}
function editDistance(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  if (Math.abs(a.length - b.length) > 2) return 3;
  let prev = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j += 1) prev[j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    const cur = [i];
    for (let j = 1; j <= b.length; j += 1) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}
function fuzzyTextScore(text, q) {
  if (!text || !q) return 0;
  if (text === q) return 360;
  if (text.startsWith(q)) return 330;
  const idx = text.indexOf(q);
  if (idx >= 0) return 300 - Math.min(60, idx * 2);
  if (q.length < 2 || q.length > 6) return 0;
  const maxDist = q.length <= 4 ? 1 : 2;
  let best = 0;
  if (text.length >= q.length) {
    for (let i = 0; i <= text.length - q.length; i += 1) {
      const seg = text.slice(i, i + q.length);
      const d = editDistance(seg, q);
      if (d <= maxDist) {
        const sim = 1 - d / q.length;
        if (sim > best) best = sim;
      }
    }
  } else {
    const d = editDistance(text, q);
    if (d <= maxDist) best = 1 - d / Math.max(q.length, text.length);
  }
  if (best <= 0) return 0;
  return Math.round(120 + best * 150);
}
function fuzzyScoreText(text, q) {
  return fuzzyTextScore(normFuzzyText(text), normFuzzyText(q));
}
function termMatchScore(p, info) {
  const f = searchFields(p);
  let best = { score: 0, kind: '', fuzzy: false, synonym: false };
  for (const v of info.variants) {
    const q = v.text;
    if (!q) continue;
    let score = 0;
    let kind = '';
    let fuzzy = false;
    if (f.brand === q || f.store === q) { score = 1000; kind = 'brandExact'; }
    else if (f.title === q) { score = 960; kind = 'titleExact'; }
    else if (f.brand.startsWith(q) || f.store.startsWith(q)) { score = 900; kind = 'brandStarts'; }
    else if (f.brand.includes(q) || f.store.includes(q)) { score = 840; kind = 'brandContains'; }
    else if (f.title.startsWith(q)) { score = 820; kind = 'titleStarts'; }
    else if (f.title.includes(q)) { score = 760 - Math.min(80, f.title.indexOf(q) * 2); kind = 'titleContains'; }
    else if (f.extra.includes(q)) { score = 460; kind = 'extra'; }
    else if (q.length >= 2) {
      const fz = Math.max(
        fuzzyTextScore(f.title, q),
        fuzzyTextScore(f.brand, q) * 1.05,
        fuzzyTextScore(f.store, q) * 1.05,
        fuzzyTextScore(f.extra, q) * 0.8
      );
      if (fz > 0) { score = Math.round(fz); kind = 'fuzzy'; fuzzy = true; }
    }
    if (score > 0) {
      score = Math.round(score * v.weight);
      if (score > best.score) best = { score, kind, fuzzy, synonym: v.kind === 'synonym' };
    }
  }
  return best;
}
function evaluateProduct(p, parsed) {
  const infos = parsed.termInfos;
  if (!infos.length) return { score: 0, matched: 0, allMatched: false, fuzzy: false, tier: 0 };
  let sum = 0;
  let matched = 0;
  let fuzzy = false;
  let tier = 0;
  for (const info of infos) {
    const r = termMatchScore(p, info);
    if (r.score <= 0) continue;
    matched += 1;
    sum += r.score;
    if (r.fuzzy || r.synonym) fuzzy = true;
    const t = r.kind === 'brandExact' ? 9 : r.kind === 'titleExact' ? 8
      : (r.kind === 'brandStarts' || r.kind === 'brandContains') ? 7
        : r.kind === 'titleStarts' ? 6 : r.kind === 'titleContains' ? 5 : r.kind === 'extra' ? 3 : 1;
    if (t > tier) tier = t;
  }
  if (!matched) return { score: 0, matched: 0, allMatched: false, fuzzy: true, tier: 0 };
  const allMatched = matched === infos.length;
  let score = sum;
  if (!allMatched) {
    score = Math.round(sum * 0.5 * (matched / infos.length));
    tier = Math.min(tier, 2);
  } else if (infos.length > 1) {
    score += 260;
  }
  const rawNorm = normFuzzyText(parsed.raw);
  const f = searchFields(p);
  if (rawNorm.length >= 2 && f.title.includes(rawNorm)) score += 120;
  // 同义词/标题精确命中不算模糊结果；仅错字容错或部分词命中才提示“相近结果”
  if (allMatched && tier >= 3) fuzzy = false;
  return { score, matched, allMatched, fuzzy, tier };
}
function asParsed(kw) {
  return (kw && typeof kw === 'object' && Array.isArray(kw.termInfos)) ? kw : parseSearchQuery(kw);
}
function fuzzyProductScore(p, kw) {
  const parsed = asParsed(kw);
  if (!parsed.termInfos.length) return 0;
  return evaluateProduct(p, parsed).score;
}
function searchRelevanceScore(p, kw) {
  const parsed = asParsed(kw);
  if (!parsed.termInfos.length) return 0;
  return evaluateProduct(p, parsed).score;
}
function rankByRelevance(list, kw) {
  const parsed = asParsed(kw);
  if (!parsed.termInfos.length) return [];
  const scored = [];
  for (const p of (list || [])) {
    const r = evaluateProduct(p, parsed);
    if (r.score > 0) scored.push({ p, s: r.score });
  }
  scored.sort((a, b) => {
    if (b.s !== a.s) return b.s - a.s;
    const ra = Number(a.p.commissionRate) || 0;
    const rb = Number(b.p.commissionRate) || 0;
    if (ra !== rb) return rb - ra;
    return (Number(b.p.sortWeight) || 0) - (Number(a.p.sortWeight) || 0);
  });
  return scored.map(x => x.p);
}
function keywordMatchTier(p, kw) {
  const parsed = asParsed(kw);
  if (!parsed.termInfos.length) return 0;
  return evaluateProduct(p, parsed).tier;
}
/** 搜索排序：匹配度优先，同匹配度下佣金比例高 → 佣金金额高 → 默认权重高 */
function sortBySearchRelevance(list, kw) {
  const parsed = asParsed(kw);
  const arr = (list || []).slice();
  const rateOf = (p) => {
    const r = Number(p.commissionRate) || 0;
    if (r > 0) return r;
    const bps = Number(p.feeRateBps) || 0;
    return bps > 0 ? bps / 100 : 0;
  };
  arr.sort((a, b) => {
    const ta = searchRelevanceScore(a, parsed);
    const tb = searchRelevanceScore(b, parsed);
    if (ta !== tb) return tb - ta;
    const ra = rateOf(a);
    const rb = rateOf(b);
    if (ra !== rb) return rb - ra;
    const ca = Number(a.commissionCents) || 0;
    const cb = Number(b.commissionCents) || 0;
    if (ca !== cb) return cb - ca;
    return (Number(b.sortWeight) || 0) - (Number(a.sortWeight) || 0);
  });
  return arr;
}

async function searchProducts(ctx, user, query = {}) {
  const kw = String(query.q || query.keyword || '').trim();
  if (!kw) throw badRequest('请输入搜索关键词');
  if (kw.length > 60) throw badRequest('关键词过长');
  const sort = query.sort || 'relevance';
  const res = await listProductsPublic(ctx, user, { ...query, keyword: kw, sort, pageSize: query.pageSize || 20 });
  return { keyword: kw, ...res };
}


async function getHomeCatalog(ctx, user, query = {}) {
  const userCtx = userCacheTag(user);
  const policy = await getProductPolicy(ctx.store);
  const cityInput = query && query.city ? String(query.city).trim().slice(0, 30) : '';
  const coords = nearbyCatalog.normalizeCoords(query.lat, query.lng);
  let city = cityInput ? cityCatalog.findCity(cityInput) : null;
  if (!city && coords) {
    try { city = nearbyCatalog.resolveCityByCoords(coords.lat, coords.lng); } catch (e) { city = null; }
  }
  const cityName = city ? city.name : cityCatalog.normalizeCityInput(cityInput);
  let nearbyTag = '';
  if (city) {
    // 首页接口不等待同城/附近同步，已有数据立即响应，同步在后台继续
    await warmCityCatalog(ctx, city);
    if (coords) {
      const nb = resolveNearbyFast(ctx, city, query);
      if (nb) nearbyTag = `${nb.gridKey}:${nb.radiusKm}`;
    }
  }
  return ctx.cache.getOrSet(`catalog:home:${userCtx}:${policyFingerprint(policy)}:${cityName}:${nearbyTag}`, 30000, async () => {
    const slot = await ctx.store.get('resource_slots', 'home_main');
    const ids = ((slot && slot.productIds) || []).slice(0, 20);
    const channels = await cachedChannels(ctx);
    const config = await getCommissionConfig(ctx.store);
    const enrichedUser = user ? { ...user, teamActiveSelf: !!user.teamId } : null;
    const onlyConnected = policy.onlyConnectedPlatforms !== false;
    const products = [];
    const pickedRaw = [];
    for (const id of ids) {
      const p = await ctx.store.get('products', id);
      if (!p || p.status !== 'active' || p.synthetic || isHiddenProduct(p) || !isPublicProductAllowed(p)) continue;
      if (onlyConnected && !isChannelSellable(channels[p.channelKey])) continue;
      if (policy.allowNoCouponProducts === false && !(p.couponCents > 0)) continue;
      // 指定城市时，本地场景商品必须属于该城市，不能把其他城市商品放上首页
      if (cityName && LOCAL_SCENE_SET.has(p.scene) && cityCatalog.normalizeCityInput(p.city) !== cityName) continue;
      pickedRaw.push(p);
    }
    // 首页坑位也执行同款选源：直连优先 → 同层净佣金最高；同款选源后按活动优先排序
    for (const p of promotionPriority.sortByPromotion(channelPriority.selectBestOffers(pickedRaw, channels))) {
      const view = userProductView(p, { user: enrichedUser, config, channels, policy, nowMs: Date.now() });
      if (!view.pending && view.price != null) products.push(view);
    }
    if (products.length === 0) {
      // 后台未配置首页坑位时的兜底：优选取本地生活（外卖）商品，避免首屏被高佣金电商商品占满只剩“居家好物”
      const baseQ = {
        city: cityName, lat: query && query.lat, lng: query && query.lng,
        radius: query && query.radius, areaId: query && query.areaId, skipEnsure: true
      };
      const [wm, gb] = await Promise.all([
        listProductsPublic(ctx, user, { ...baseQ, scene: 'waimai', pageSize: 8 }),
        listProductsPublic(ctx, user, { ...baseQ, scene: 'groupbuy', pageSize: 6 })
      ]);
      const seenIds = new Set();
      for (const it of [...(wm.items || []), ...(gb.items || [])]) {
        if (seenIds.has(it.id)) continue;
        seenIds.add(it.id);
        products.push(it);
      }
      if (products.length < 4) {
        const more = await listProductsPublic(ctx, user, { ...baseQ, pageSize: 10 });
        for (const it of more.items || []) {
          if (products.length >= 12) break;
          if (!products.some(x => x.id === it.id)) products.push(it);
        }
      }
    }
    const activities = await listActivities(ctx, { publicOnly: true });
    return {
      products,
      activities: activities.map(a => ({
        id: a.id, title: a.title, scene: a.scene, faceValue: a.faceValue, rules: a.rules, endAt: a.endAt,
        image: a.image || '', platform: a.platform || '', category: a.category || '', type: a.type || 'coupon',
        highValue: !!a.highValue, rewardLabel: a.rewardLabel || '',
        benefitGroup: a.benefitGroup || '', benefitGroupName: a.benefitGroupName || '',
        displayPlatform: a.displayPlatform || a.platform || '', visible: a.visible !== false
      })),
      // 场景领券入口由服务端计算下发，换活动/改文案不需要小程序发版
      activityEntries: activityEntries.buildActivityEntries(activities),
      clientConfig: clientRuntimeConfig()
    };
  });
}

const PLATFORM_RULES = [
  { key: 'taobao', label: '淘宝', test: /(?:taobao\.com|tmall\.com|m\.tb\.cn|e\.tb\.cn|tb\.cn|淘宝|天猫|淘口令|[￥¥$€₤₳][0-9A-Za-z_-]{6,}[￥¥$€₤₳])/i },
  { key: 'jd', label: '京东', test: /(?:jd\.com|3\.cn|京东)/i },
  { key: 'pdd', label: '拼多多', test: /(?:pinduoduo\.com|yangkeduo\.com|拼多多|多多进宝)/i },
  { key: 'douyin_local', label: '抖音团购', test: /(?:life\.douyin\.com|抖音团购|抖音生活服务|团购分销)/i },
  { key: 'douyin_ec', label: '抖音电商', test: /(?:douyin\.com|jinritemai\.com|抖音电商|精选联盟|抖音)/i },
  { key: 'fliggy', label: '飞猪', test: /(?:fliggy\.com|飞猪)/i },
  { key: 'meituan', label: '美团', test: /(?:meituan\.com|dianping\.com|dpurl\.cn|美团)/i },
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
    itemId = pick(/[?&](?:id|item_id|itemId)=(\d{5,})/i) || pick(/\/item\/(\d{5,})/i) || pick(/\/product\/(\d{5,})/i);
    token = pick(/[￥¥$€₤₳]([A-Za-z0-9_-]{6,})[￥¥$€₤₳]/) || pick(/[\(（]([A-Za-z0-9_-]{8,})[\)）]/);
  } else if (platformKey === 'jd') {
    itemId = pick(/item\.(?:m\.)?jd\.com\/(?:product\/)?(\d{5,})\.html/i)
      || pick(/item\.jd\.com\/product\/(\d{5,})/i)
      || pick(/[?&](?:sku|skuId|sku_id|wareId)=(\d{5,})/i)
      || pick(/jd\.com\/(?:product\/)?(\d{5,})\.html/i);
  } else if (platformKey === 'pdd') {
    itemId = pick(/[?&](?:goods_id|goodsId)=(\d{5,})/i) || pick(/\/goods(?:_detail)?\/(\d{5,})/i);
  } else if (platformKey === 'meituan') {
    itemId = pick(/\/(?:deal|meishi|shop|hotel|ticket|goods|voucher)\/(\d{5,})/i)
      || pick(/[?&](?:deal_id|dealId|spu_id|sku_id|goods_id|goodsId|item_id|id)=(\d{5,})/i);
  } else {
    itemId = pick(/[?&](?:deal_id|dealId|spu_id|sku_id|goods_id|goodsId|item_id|id)=(\d{5,})/i);
  }
  // 通用兜底：本平台生成的专属码（如 SL-MT-XXXXXX）或带 ￥/$ 符号的口令
  if (!token) token = pick(/\b(SL-[A-Za-z0-9-]{6,})\b/i);
  if (!token) token = pick(/[￥¥$€₤₳]([A-Za-z0-9_-]{6,})[￥¥$€₤₳]/);
  return { itemId, token };
}

function cleanPasteKeyword(text) {
  return String(text || '')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/￥[^￥]{4,}￥/g, ' ')
    .replace(/[€₤₳][^€₤₳]{4,}[€₤₳]/g, ' ')
    .replace(/[【】\[\]()（）]/g, ' ')
    .replace(/(?:淘宝|天猫|京东|拼多多|美团|抖音|飞猪|唯品会|聚推客|复制|打开|口令|链接|点击|分享|领券|优惠券)/g, ' ')
    .replace(/[，。,.!?！？、~～]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 50);
}

/* 短链接展开：仅处理平台官方短链域名，2.5 秒超时，结果做内存缓存，避免给服务器增加额外负担 */
const PASTE_SHORT_LINK_RE = /https?:\/\/(?:u\.jd\.com|3\.cn|m\.tb\.cn|e\.tb\.cn|dpurl\.cn)\/[^\s]+/i;
const pasteShortLinkCache = new Map();

async function readResponsePrefix(res, maxBytes) {
  try {
    if (!res) return '';
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      while (total < maxBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) { chunks.push(Buffer.from(value)); total += value.length; }
      }
      try { await reader.cancel(); } catch (e) { /* 忽略 */ }
      return Buffer.concat(chunks).toString('utf8').slice(0, maxBytes);
    }
    if (typeof res.text === 'function') return String(await res.text()).slice(0, maxBytes);
  } catch (e) { /* 读取失败按未解析处理 */ }
  return '';
}

async function expandPasteShortLink(ctx, text) {
  const m = String(text || '').match(PASTE_SHORT_LINK_RE);
  if (!m) return '';
  const url = m[0].replace(/[，。,.!?！？、)）】\]]+$/, '');
  const cached = pasteShortLinkCache.get(url);
  if (cached && cached.exp > Date.now()) return cached.url;
  let expanded = '';
  try {
    const fetchImpl = (ctx && ctx.fetchImpl) || fetch;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 2500);
    try {
      const res = await fetchImpl(url, {
        method: 'GET', redirect: 'follow', signal: ac.signal,
        headers: { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' }
      });
      const finalUrl = String((res && res.url) || '');
      if (finalUrl && !PASTE_SHORT_LINK_RE.test(finalUrl)) expanded = finalUrl;
      if (!expanded) {
        const prefix = await readResponsePrefix(res, 24000);
        const target = prefix.match(/https?:\/\/(?:item\.(?:m\.)?jd\.com|item\.taobao\.com|detail\.tmall\.com|www\.meituan\.com|i\.meituan\.com)[^\s"'<>\\]+/i);
        if (target) expanded = target[0].replace(/&amp;/g, '&');
      }
    } finally { clearTimeout(timer); }
  } catch (e) { expanded = ''; }
  pasteShortLinkCache.set(url, { url: expanded, exp: Date.now() + 10 * 60 * 1000 });
  if (pasteShortLinkCache.size > 300) pasteShortLinkCache.delete(pasteShortLinkCache.keys().next().value);
  return expanded;
}

/** 关键词搜索无结果时，用前几个分词/前 4 个字做兜底匹配（粘贴分享文案常带无关词和空格） */
async function searchPublicByKeyword(ctx, user, opts) {
  const base = await listProductsPublic(ctx, user, opts);
  if ((base.items || []).length) return base;
  const kw = String(opts.keyword || '').trim();
  if (!kw) return base;
  const probes = [];
  const add = (s) => {
    const t = String(s || '').trim();
    if (!t) return;
    const p = t.slice(0, Math.min(4, t.length));
    if (p.length >= 2 && p !== kw && probes.indexOf(p) < 0) probes.push(p);
  };
  kw.split(/\s+/).forEach(add);
  add(kw.replace(/\s+/g, ''));
  for (const p of probes.slice(0, 4)) {
    const r = await listProductsPublic(ctx, user, { ...opts, keyword: p });
    if ((r.items || []).length) return r;
  }
  return base;
}

/**
 * 按用户从本平台商品详情复制/生成的口令、链接、点击记录反查对应商品：
 * 解决“电商板块找到商品 → 复制淘口令 / 购买链接 → 回来查返利查不到”的问题。
 * 命中优先级：clickToken → 口令码（click_logs.copyCode/tpwd/exclusiveCode）→ 商品静态口令 → 链接（click_logs.entryUrl/linkUrl、商品 jumpUrl/linkUrl/entryUrl/itemUrl）。
 */
async function findOwnProductMatches(ctx, { text, token, url, user } = {}) {
  const { store } = ctx;
  const s = String(text || '').trim();
  const ids = [];
  const seen = new Set();
  const addId = (id) => {
    const v = String(id || '').trim();
    if (v && !seen.has(v)) { seen.add(v); ids.push(v); }
  };
  const addLogs = (items) => { for (const lg of (items || [])) if (lg && lg.productId) addId(lg.productId); };

  const ct = (s.match(/[?&](?:ct|clickToken)=([A-Za-z0-9_-]{6,})/i) || [])[1];
  if (ct) {
    try { const lg = await store.get('click_logs', ct); if (lg && lg.productId) addId(lg.productId); } catch (e) { /* 忽略 */ }
  }
  if (token) {
    for (const field of ['copyCode', 'tpwd', 'exclusiveCode']) {
      try {
        const r = await store.query('click_logs', { where: { [field]: token }, orderBy: 'createdAt', orderDir: 'desc', limit: 5 });
        addLogs(r.items);
      } catch (e) { /* 字段不存在时忽略 */ }
    }
    for (const field of ['tpwd', 'copyCode', 'taoCode', 'tbkCode']) {
      try {
        const r = await store.query('products', { where: { [field]: token, status: 'active' }, limit: 3 });
        for (const p of (r.items || [])) addId(p.id);
      } catch (e) { /* 忽略 */ }
    }
  }
  if (url) {
    for (const field of ['entryUrl', 'linkUrl']) {
      try {
        const r = await store.query('click_logs', { where: { [field]: url }, orderBy: 'createdAt', orderDir: 'desc', limit: 5 });
        addLogs(r.items);
      } catch (e) { /* 忽略 */ }
    }
    for (const field of ['jumpUrl', 'linkUrl', 'entryUrl', 'itemUrl']) {
      try {
        const r = await store.query('products', { where: { [field]: url, status: 'active' }, limit: 3 });
        for (const p of (r.items || [])) addId(p.id);
      } catch (e) { /* 忽略 */ }
    }
  }
  // 仅粘贴文案时：从当前用户最近点击记录里找口令 / 链接片段
  if ((!ids.length || token) && user && user.id) {
    try {
      const recent = await store.query('click_logs', { where: { userId: user.id }, orderBy: 'createdAt', orderDir: 'desc', limit: 30 });
      for (const lg of (recent.items || [])) {
        const vals = [lg.copyCode, lg.tpwd, lg.exclusiveCode, lg.entryUrl, lg.linkUrl].filter(Boolean).map(String);
        if (vals.some(v => v.length >= 6 && (s.includes(v) || (url && v.includes(url)) || (token && v.includes(token))))) {
          addId(lg.productId);
          if (ids.length >= 3) break;
        }
      }
    } catch (e) { /* 忽略 */ }
  }
  if (!ids.length) return [];
  const out = [];
  for (const id of ids) {
    if (out.length >= 5) break;
    try {
      const p = await store.get('products', id);
      if (p && p.status === 'active' && !isHiddenProduct(p) && isPublicProductAllowed(p) && !PUBLIC_BLOCKED_CHANNELS.has(p.channelKey)) out.push(p);
    } catch (e) { /* 忽略 */ }
  }
  return out;
}

async function lookupPaste(ctx, user, input) {
  const text = String(input.text || '').trim();
  if (!text) throw badRequest('请粘贴商品标题、链接或淘口令');
  if (text.length > 500) throw badRequest('内容过长');
  const policy = await getProductPolicy(ctx.store);
  if (policy.pasteLookupEnabled === false) throw badRequest('粘贴查券功能已临时关闭，请稍后再试');
  const channels = await cachedChannels(ctx);
  // 用户可见的已接入平台列表：过滤聚合渠道内部统称，只展示真实平台名
  const PLATFORM_NAMES = { jd: '京东', taobao: '淘宝', meituan: '美团', pdd: '拼多多', fliggy: '飞猪', vipshop: '唯品会', douyin_ec: '抖音电商', douyin_local: '抖音团购' };
  const connectedPlatforms = sellableChannelKeys(channels).filter(key => key !== 'jutuike').map(key => {
    const def = findChannelDef(key);
    const ch = channels[key];
    return { key, name: PLATFORM_NAMES[key] || (def && def.shortName) || ch.shortName || ch.name || key };
  });
  const supportedNames = connectedPlatforms.map(p => p.name).join('、') || '暂无';
  const rule = detectPastePlatform(text);
  const platformKey = rule ? rule.key : null;
  const sourcePlatform = rule ? rule.label : null;
  let { itemId, token } = rule ? extractPasteItem(text, platformKey) : { itemId: null, token: null };
  // 平台官方短链（如 u.jd.com / m.tb.cn）在开启实时解析时展开一次，解析出商品 ID 后可直接命中已收录商品
  if (rule && !itemId && ctx.config.liveChannelCalls && policy.dynamicResolveEnabled !== false) {
    try {
      const expanded = await expandPasteShortLink(ctx, text);
      if (expanded) {
        const resolved = extractPasteItem(expanded, platformKey);
        if (resolved.itemId) itemId = resolved.itemId;
        if (resolved.token && !token) token = resolved.token;
      }
    } catch (e) { /* 短链展开失败时按原文继续 */ }
  }
  const keyword = cleanPasteKeyword(text);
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
        verdict: 'platform_not_connected',
        hasRebate: null,
        topMatch: null,
        summary: `${sourcePlatform}暂未接入返利查询，当前支持：${supportedNames}`,
        note: `${sourcePlatform}暂未接入或暂不可售，无法查券与返利；当前已接入：${supportedNames}`
      };
    }
    const chDef = findChannelDef(platformKey);
    const chName = PLATFORM_NAMES[platformKey] || (chDef && chDef.shortName) || (ch && (ch.shortName || ch.name)) || sourcePlatform;
    let exactMatches = [];
    let matches = [];
    const extraNotes = [];
    // 优先反查本平台自己生成的口令 / 购买链接 / 点击记录：电商板块找到的商品复制回查返利应能精确命中
    try {
      const urlM = String(text).match(/https?:\/\/[^\s]+/i);
      const pastedUrl = urlM ? urlM[0].replace(/[，。,.!?！？、)）】\]]+$/, '') : '';
      const ownRaw = await findOwnProductMatches(ctx, { text, token, url: pastedUrl, user });
      if (ownRaw.length) {
        const config = await getCommissionConfig(ctx.store);
        const enrichedUser = user ? { ...user, teamActiveSelf: !!user.teamId } : null;
        exactMatches = ownRaw.map(p => userProductView(p, { user: enrichedUser, config, channels, policy, nowMs: Date.now() })).filter(v => !v.pending && v.price != null);
        matches = exactMatches.slice();
      }
    } catch (e) { /* 反查失败继续走商品 ID / 关键词匹配 */ }
    if (itemId && !exactMatches.length) {
      const byItemRaw = [];
      const seenRaw = new Set();
      const pushRaw = (list) => { for (const p of (list || [])) { if (p && !seenRaw.has(p.id) && !isHiddenProduct(p) && isPublicProductAllowed(p)) { seenRaw.add(p.id); byItemRaw.push(p); } } };
      if (platformKey === 'jd') {
        const r1 = await ctx.store.query('products', { where: { platformItemId: itemId, channelKey: 'jd', status: 'active' }, limit: maxResults, offset: 0 });
        pushRaw(r1.items);
        const r2 = await ctx.store.query('products', { where: { skuId: itemId, channelKey: 'jd', status: 'active' }, limit: maxResults, offset: 0 });
        pushRaw(r2.items);
      } else if (platformKey === 'taobao') {
        // 淘宝直连暂无商品，按商品链接 itemId 匹配已导入的淘宝商品（覆盖平台 ID / itemId / skuId 字段）
        for (const field of ['platformItemId', 'itemId', 'skuId']) {
          for (const platform of ['淘宝', '天猫']) {
            try {
              const r = await ctx.store.query('products', { where: { [field]: itemId, platform, status: 'active' }, limit: maxResults, offset: 0 });
              pushRaw(r.items);
            } catch (e) { /* 忽略字段不存在 */ }
          }
        }
      } else {
        const r1 = await ctx.store.query('products', { where: { platformItemId: itemId, channelKey: platformKey, status: 'active' }, limit: maxResults, offset: 0 });
        pushRaw(r1.items);
        const r2 = await ctx.store.query('products', { where: { itemId: itemId, channelKey: platformKey, status: 'active' }, limit: maxResults, offset: 0 });
        pushRaw(r2.items);
      }
      if (byItemRaw.length) {
        const config = await getCommissionConfig(ctx.store);
        const enrichedUser = user ? { ...user, teamActiveSelf: !!user.teamId } : null;
        exactMatches = byItemRaw.map(p => userProductView(p, { user: enrichedUser, config, channels, policy, nowMs: Date.now() })).filter(v => !v.pending && v.price != null);
        matches = exactMatches.slice();
      }
    }
    // 本地商品库未命中时，尝试实时商品查询接口（京东/淘宝，权限开通后任意商品链接可直接查返利）
    if (itemId && !exactMatches.length && ctx.config.liveChannelCalls && policy.dynamicResolveEnabled !== false && ch) {
      try {
        const live = await liveResolve.resolveProductByItemId(ctx, { platformKey, itemId, channel: ch });
        if (live && live.status === 'resolved' && live.product) {
          const liveConfig = await getCommissionConfig(ctx.store);
          const enriched = user ? { ...user, teamActiveSelf: !!user.teamId } : null;
          const view = userProductView(live.product, { user: enriched, config: liveConfig, channels, policy, nowMs: Date.now() });
          if (!view.pending && view.price != null) {
            exactMatches = [view];
            matches = [view];
          }
        }
      } catch (e) { /* 实时查询失败时沿用本地与关键词匹配结果 */ }
    }
    // 未精确命中该商品时，才按分享文案里的商品标题找相似商品，避免把无关商品混进精确结果
    if (!matches.length && !exactMatches.length && keyword) {
      let res = { items: [] };
      if (platformKey === 'taobao') {
        // 淘宝商品由聚合通道导入，按标题关键词在淘宝商品中匹配；关键词搜索仅用于用户主动粘贴的文案/链接识别
        res = keyword
          ? await listProductsPublic(ctx, user, { keyword, platform: '淘宝', channelKey: 'jutuike', pageSize: maxResults })
          : { items: [] };
      } else if (platformKey === 'jd' || platformKey === 'meituan') {
        // 按平台族检索（同时覆盖直连商品与聚推客导入商品）
        const platformName = platformKey === 'jd' ? '京东' : '美团';
        res = keyword
          ? await searchPublicByKeyword(ctx, user, { keyword, platform: platformName, pageSize: maxResults })
          : await listProductsPublic(ctx, user, { platform: platformName, pageSize: maxResults });
      } else {
        res = keyword
          ? await searchPublicByKeyword(ctx, user, { keyword, channelKey: platformKey, pageSize: maxResults })
          : await listProductsPublic(ctx, user, { channelKey: platformKey, pageSize: maxResults });
      }
      const seen = new Set(matches.map(m => m.id));
      for (const it of res.items) if (!seen.has(it.id)) { matches.push(it); seen.add(it.id); }
    }
    // 分享文案带完整商品标题时，若与库内某商品标题高度一致，视为精确命中（聚推客淘宝 goodsId 为编码值，无法按数字商品 ID 直接映射）
    if (!exactMatches.length && matches.length && keyword) {
      const normTitle = (v) => String(v || '').toLowerCase().replace(/[\s【】\[\]()（）「」『』，。,.!?！？、~～:：\-_/\\|]+/g, '');
      const kwN = normTitle(keyword);
      if (kwN.length >= 6) {
        const hit = matches.find((m) => {
          const t = normTitle(m && (m.title || m.hotelName));
          if (!t || t.length < 6) return false;
          return t === kwN || t.includes(kwN) || kwN.includes(t);
        });
        if (hit) {
          exactMatches = [hit];
          matches = [hit].concat(matches.filter(m => m.id !== hit.id));
        }
      }
    }
    // 淘宝粘贴文案实时找出未收录商品并落库，用户可直接查看详情并转跳下单（仅粘贴识别触发，不开放普通关键词搜索）
    if (platformKey === 'taobao' && keyword && !exactMatches.length && matches.length < maxResults && policy.dynamicResolveEnabled !== false && ctx.config.liveChannelCalls) {
      try {
        const jtkCh = channels.jutuike;
        const jcfg = (jtkCh && jtkCh.config) || {};
        const pubId = String(jcfg.pubId || jcfg.enterpriseAccount || '').replace(/[^\d]/g, '');
        if (jtkCh && jtkCh.status === 'connected' && !jtkCh.guideOnly && pubId) {
          const jtk = require('../integrations/jutuike');
          const jSync = require('../integrations/jutuikeSync');
          const found = await jtk.searchEcommerceGoods({
            pubId, sid: String(jcfg.sid || 'suanli'), keyword, source: 'taobao', pageSize: 20,
            fetchImpl: ctx.fetchImpl, timeoutMs: ctx.channelTimeoutMs
          });
          const now = Date.now();
          const docs = [];
          for (const g of (found.items || []).slice(0, maxResults)) {
            const d = jSync.normalizeEcommerceProduct(g, 'taobao', '搜索', now);
            if (d) docs.push(d);
          }
          if (docs.length) {
            await ctx.store.transaction(async (tx) => {
              for (const d of docs) {
                const ex = await tx.get('products', d.id);
                if (ex) await tx.update('products', d.id, Object.assign({}, d, { createdAt: ex.createdAt || now, updatedAt: now }), { expectedVersion: ex._v });
                else await tx.insert('products', d.id, d);
              }
            });
            const config = await getCommissionConfig(ctx.store);
            const enrichedUser = user ? { ...user, teamActiveSelf: !!user.teamId } : null;
            const seen = new Set(matches.map(m => m.id));
            for (const d of docs) {
              if (seen.has(d.id)) continue;
              const v = userProductView(d, { user: enrichedUser, config, channels, policy, nowMs: Date.now() });
              if (!v.pending && v.price != null) { matches.push(v); seen.add(d.id); if (matches.length >= maxResults) break; }
            }
          }
        }
      } catch (e) {
        extraNotes.push('未实时拉取更多商品，已展示已收录结果');
      }
    }
    matches = matches.slice(0, maxResults);
    const couponAvailable = matches.some(m => m.hasCoupon);
    const noCouponCount = matches.filter(m => !m.hasCoupon).length;
    const exactTop = exactMatches[0] || null;
    const topMatch = exactTop || matches[0] || null;
    // 直接给出“有没有返利 / 预计返多少金豆”的结论；只有精确命中商品才给出返利结论，相似商品明确提示以商品页为准
    let verdict = 'not_found';
    let hasRebate = null;
    let summary = '';
    const empLookup = !!(user && (user.role === 'employee' || user.isEmployee === true));
    if (empLookup && exactTop) {
      verdict = 'ok';
      summary = exactTop.hasCoupon && Number(exactTop.coupon) > 0 ? `已找到商品，可领券省 ¥${exactTop.coupon}` : '已找到商品，可查看价格与优惠';
    } else if (exactTop) {
      const beans = Number(exactTop.estimateBeans) || 0;
      const amt = Number(exactTop.estimateAmount) || 0;
      if (beans > 0) {
        verdict = 'has_rebate';
        hasRebate = true;
        summary = exactTop.hasCoupon && Number(exactTop.coupon) > 0
          ? `有返利：领券可省 ¥${exactTop.coupon}，预计再返 ${beans} 金豆（约 ¥${amt}）`
          : `有返利：预计返 ${beans} 金豆（约 ¥${amt}）`;
      } else if (exactTop.rebateAvailable) {
        verdict = 'has_rebate';
        hasRebate = true;
        summary = user ? '该商品支持返利，具体金豆以下单后结算为准' : '该商品支持返利，登录后查看预计返多少金豆';
      } else {
        verdict = 'no_rebate';
        hasRebate = false;
        summary = exactTop.hasCoupon && Number(exactTop.coupon) > 0
          ? `该商品暂未查到可返金豆，但可领券省 ¥${exactTop.coupon}`
          : '该商品暂未查到可返金豆';
      }
    } else if (matches.length) {
      verdict = 'similar';
      summary = `未精确匹配到该商品，为你找到 ${matches.length} 件相似商品，点开可查看预计返金豆`;
    } else {
      verdict = 'not_found';
      summary = itemId || keyword
        ? '暂未查到该商品的返利信息，可复制商品标题一起粘贴再查'
        : '请粘贴完整商品链接，或连同商品标题一起粘贴';
    }
    const notes = [];
    if (exactTop) notes.push(`已匹配到该${chName}商品`);
    else if (matches.length) notes.push(`已在${chName}已接入商品中匹配 ${matches.length} 件相似商品`);
    else notes.push(`未在${chName}已接入商品中匹配到该商品`);
    if (matches.length && noCouponCount) {
      notes.push(policy.noCouponRebateEnabled === false ? '部分商品暂无优惠券' : '部分商品暂无优惠券，下单仍可按规则获得金豆返利');
    }
    notes.push(...extraNotes);
    if (platformKey === 'taobao') notes.push('淘宝链接请连同商品分享文案/标题一起粘贴；淘宝在微信内需复制淘口令');
    else notes.push('已付款订单无法补记返利');
    return {
      ...base, connected: true, supported: true, matches, couponAvailable, noCouponCount,
      verdict, hasRebate, summary, topMatch, note: notes.join('；')
    };
  }
  if (!keyword) {
    return {
      ...base, connected: null, supported: true, matches: [], couponAvailable: false,
      reason: 'need_text', verdict: 'need_text', hasRebate: null, topMatch: null,
      summary: '未识别到商品链接，请粘贴完整商品链接，或输入商品关键词查询',
      note: connectedPlatforms.length
        ? `支持粘贴${supportedNames}商品链接、淘口令或分享文案`
        : '当前暂无已接入可售平台，无法查券'
    };
  }
  const result = await searchPublicByKeyword(ctx, user, { keyword, pageSize: maxResults });
  const items = result.items || [];
  return {
    ...base,
    connected: null,
    supported: true,
    matches: items,
    couponAvailable: items.some(m => m.hasCoupon),
    reason: 'keyword_search',
    verdict: items.length ? 'keyword' : 'not_found',
    hasRebate: null,
    topMatch: items[0] || null,
    summary: items.length ? `按关键词为你找到 ${items.length} 件商品，点开可查看预计返金豆` : '未找到相关商品，换个关键词试试',
    note: connectedPlatforms.length
      ? `已按关键词匹配 ${items.length} 件；支持粘贴${supportedNames}商品链接、淘口令或分享文案`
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

const PRODUCT_STATS_KEY = 'admin_product_stats';
const PRODUCT_STATS_TTL = 10 * 60 * 1000;
let productStatsInflight = null;

// 全量商品统计耗时较长（百万级商品全表扫描），改为后台任务定期计算并持久化，接口直接读缓存
async function computeProductStats(ctx) {
  const toMap = (agg) => {
    const m = {};
    for (const g of (agg && agg.groups) || []) m[g.key || 'unknown'] = g.count;
    return m;
  };
  // 串行执行，避免并发全表扫描互相拖慢
  const chAgg = await ctx.store.aggregate('products', { groupBy: 'channelKey' });
  const stAgg = await ctx.store.aggregate('products', { groupBy: 'status' });
  const scAgg = await ctx.store.aggregate('products', { groupBy: 'scene' });
  return {
    total: (chAgg && chAgg.count) || 0,
    byChannel: toMap(chAgg),
    byStatus: toMap(stAgg),
    byScene: toMap(scAgg)
  };
}

async function refreshAdminProductStats(ctx) {
  if (productStatsInflight) return productStatsInflight;
  productStatsInflight = (async () => {
    const stats = await computeProductStats(ctx);
    const now = Date.now();
    await ctx.store.transaction(async (tx) => {
      const cur = await tx.get('configs', PRODUCT_STATS_KEY);
      if (cur) await tx.update('configs', PRODUCT_STATS_KEY, { stats, updatedAt: now }, { expectedVersion: cur._v });
      else await tx.insert('configs', PRODUCT_STATS_KEY, { stats, updatedAt: now, createdAt: now });
    });
    return stats;
  })();
  try {
    return await productStatsInflight;
  } finally {
    productStatsInflight = null;
  }
}

async function adminProductStats(ctx) {
  let doc = null;
  try { doc = await ctx.store.get('configs', PRODUCT_STATS_KEY); } catch (e) { doc = null; }
  const stats = doc && doc.stats;
  const age = doc ? Date.now() - Number(doc.updatedAt || 0) : Infinity;
  if (stats && age < PRODUCT_STATS_TTL) return stats;
  if (stats) {
    // 已有缓存但已过期：先返回旧值，后台异步刷新，避免管理端请求被全表扫描阻塞
    refreshAdminProductStats(ctx).catch(() => {});
    return stats;
  }
  return refreshAdminProductStats(ctx);
}

async function adminListProducts(ctx, query = {}) {
  const page = Math.max(1, Number(query.page) || 1);
  const pageSize = Math.min(200, Math.max(1, Number(query.pageSize) || 50));
  const where = {};
  if (query.scene) where.scene = String(query.scene).slice(0, 40);
  if (query.channelKey) where.channelKey = String(query.channelKey).slice(0, 40);
  if (query.status) where.status = String(query.status).slice(0, 20);
  const keyword = String(query.keyword || '').trim().slice(0, 80);
  const [res, config, stats] = await Promise.all([
    ctx.store.query('products', {
      where,
      search: keyword ? { keyword, fields: ['id', 'title', 'platform'] } : undefined,
      orderBy: 'updatedAt', orderDir: 'desc', limit: pageSize, offset: (page - 1) * pageSize
    }),
    getCommissionConfig(ctx.store),
    adminProductStats(ctx)
  ]);
  return {
    total: res.total, page, pageSize,
    items: res.items.map(p => adminProductView(p, config)),
    stats
  };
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
// 从活动标题 / 规则识别真实平台或品牌：不向用户展示聚合渠道内部统称
const ACTIVITY_PLATFORM_RULES = [
  [/京东/, '京东'], [/淘宝|天猫/, '淘宝'], [/美团/, '美团'], [/同程/, '同程'], [/飞猪/, '飞猪'], [/去哪儿/, '去哪儿'],
  [/滴滴/, '滴滴出行'], [/花小猪/, '花小猪'], [/高德/, '高德打车'], [/饿了么/, '饿了么'],
  [/汉堡王/, '汉堡王'], [/肯德基/, '肯德基'], [/必胜客/, '必胜客'], [/华莱士/, '华莱士'], [/库迪/, '库迪咖啡'],
  [/奈雪/, '奈雪的茶'], [/瑞幸/, '瑞幸咖啡'], [/星巴克/, '星巴克'], [/喜茶/, '喜茶'], [/百果园/, '百果园'],
  [/电影/, '电影票'], [/会员|卡券/, '会员卡券'], [/快递|寄件/, '快递优惠'], [/闪购/, '闪购'], [/抖音/, '抖音']
];
function inferActivityPlatform(a) {
  const override = highValue.platformOverrideFor(a);
  if (override) return override;
  const raw = String(a.platform || '').trim();
  const hasValidRaw = raw && !INTERNAL_PLATFORM_TEXT.test(raw);
  // 标题中同时出现多个品牌时取最早出现的那个（如「同程、美团、飞猪酒店综合活动」应识别为同程）
  const title = String(a.title || '');
  let best = null;
  for (const [re, name] of ACTIVITY_PLATFORM_RULES) {
    const idx = title.search(re);
    if (idx >= 0 && (!best || idx < best.idx)) best = { idx, name };
  }
  if (best) return best.name;
  const text = [a.rules, hasValidRaw ? raw : ''].filter(Boolean).join(' ');
  for (const [re, name] of ACTIVITY_PLATFORM_RULES) if (re.test(text)) return name;
  if (hasValidRaw) return raw;
  return '精选活动';
}

/** 活动平台白名单：聚推客能拿到的活动全部展示，仅保留明确屏蔽平台（归因不闭环）过滤 */
function activityAllowedForScene(scene, platform, text) {
  return !isHiddenPlatform(platform) && !isHiddenPlatform(text);
}

function activityVisibleForScene(a, platform, text) {
  if (activityAllowedForScene(a.scene, platform, text)) return true;
  // 高返 / 新客奖励活动同样按平台过滤规则展示
  return highValue.isHighValueActivity(a) && !isHiddenPlatform(platform) && !isHiddenPlatform(text);
}

function userActivityView(a) {
  const platform = inferActivityPlatform(a);
  const clean = highValue.cleanActivityText;
  const isHigh = highValue.isHighValueActivity(a);
  const group = isHigh ? highValue.benefitGroupOf(a) : null;
  return {
    id: a.id,
    title: clean(a.title),
    scene: a.scene || 'ec',
    type: a.type || 'coupon',
    faceValue: Number(a.faceValue) || 0,
    rules: clean(a.rules || ''),
    platform,
    category: clean(a.category || ''),
    image: a.image || '',
    icon: a.icon || '',
    startAt: a.startAt || null,
    endAt: a.endAt || null,
    highValue: isHigh,
    rewardLabel: isHigh ? highValue.rewardLabelOf(a) : '',
    benefitGroup: group ? group.key : '',
    benefitGroupName: group ? group.name : '',
    // 服务端已按平台/场景白名单过滤并识别平台，小程序端直接信任这两个字段（后续换活动/加平台无需发版）
    displayPlatform: platform,
    visible: true
  };
}

async function listActivities(ctx, query = {}) {
  let items = await ctx.store.list('activities');
  const nowMs = Date.now();
  if (query.scene) items = items.filter(a => a.scene === query.scene);
  if (query.status) items = items.filter(a => a.status === query.status);
  if (query.publicOnly) {
    items = items.filter(a => {
      if (!(a.status === 'online' && (!a.endAt || a.endAt > nowMs) && (!a.startAt || a.startAt <= nowMs) && !isHiddenActivity(a))) return false;
      const platform = inferActivityPlatform(a);
      const text = [a.title, a.rules].filter(Boolean).join(' ');
      return activityVisibleForScene(a, platform, text);
    });
    items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return items.map(userActivityView);
  }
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
    const target = normalizeMirrorFields(input);
    const doc = {
      title: String(input.title).slice(0, 120), scene: input.scene || 'ec', type: input.type || 'coupon',
      faceValue, rules: String(input.rules || '').slice(0, 500),
      beanRule: String(input.beanRule || '').slice(0, 200), startAt: input.startAt || null, endAt: input.endAt || null,
      status: input.status || 'online', updatedAt: Date.now(),
      ...target
    };
    if (input.platform !== undefined) doc.platform = String(input.platform || '').trim().slice(0, 40);
    if (input.channelKey !== undefined) doc.channelKey = String(input.channelKey || '').trim().slice(0, 40);
    if (input.entryUrl !== undefined) {
      const entry = String(input.entryUrl || '').trim();
      if (entry && !/^https?:\/\//i.test(entry)) throw badRequest('平台入口链接需以 http:// 或 https:// 开头');
      doc.entryUrl = entry.slice(0, 500);
    }
    if (input.copyLabel !== undefined) doc.copyLabel = String(input.copyLabel || '').trim().slice(0, 30);
    if (input.image !== undefined) doc.image = String(input.image || '').trim().slice(0, 500);
    if (input.category !== undefined) doc.category = String(input.category || '').trim().slice(0, 40);
    if (input.actId !== undefined) {
      const n = Number(input.actId);
      doc.actId = Number.isFinite(n) && n > 0 ? n : null;
    }
    // 直连活动配置：directChannelKey 指定直连渠道（meituan/taobao/jd），directActId 为官方活动物料ID，directUrl 为官方活动链接；留空则自动匹配
    if (input.directChannelKey !== undefined) {
      const key = String(input.directChannelKey || '').trim().toLowerCase();
      if (key && !['meituan', 'taobao', 'jd'].includes(key)) throw badRequest('直连渠道不合法（仅支持 meituan / taobao / jd）');
      doc.directChannelKey = key;
    }
    if (input.directActId !== undefined) doc.directActId = String(input.directActId || '').trim().slice(0, 80);
    if (input.directUrl !== undefined) {
      const u = String(input.directUrl || '').trim();
      if (u && !/^https?:\/\//i.test(u)) throw badRequest('官方活动链接需以 http:// 或 https:// 开头');
      doc.directUrl = u.slice(0, 600);
    }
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

/** 清理目录相关进程内缓存（每日核对 / 同步完成后调用，让前端尽快展示最新数据） */
function clearCatalogCaches(ctx) {
  try { syncRawCache.clear(); } catch (e) { /* ignore */ }
  try { syncNatCache.clear(); } catch (e) { /* ignore */ }
  try { taobaoShowcaseCache.clear(); } catch (e) { /* ignore */ }
  if (ctx && ctx.cache && typeof ctx.cache.invalidatePrefix === 'function') ctx.cache.invalidatePrefix('catalog:');
}

module.exports = {
  INTERNAL_PRODUCT_FIELDS, channelMap, isChannelSellable, userProductView, clearCatalogCaches,
  listProductsPublic, syncCatalogPublic, getProductPublic, getCompare, searchProducts, lookupPaste, getHomeCatalog,
  adminProductView, adminListProducts, adminCreateProduct, adminUpdateProduct, adminProductStats, refreshAdminProductStats,
  listMappings, createMapping, reviewMapping, listActivities, adminUpsertActivity,
  listResourceSlots, adminUpsertResourceSlot, listSensitiveWords, adminAddSensitiveWord,
  adminRemoveSensitiveWord, inspectText, adminContentInspect, BUILTIN_FORBIDDEN
};
