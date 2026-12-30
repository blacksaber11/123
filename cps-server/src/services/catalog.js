'use strict';

const { badRequest, notFound, conflict, newId, yuan, safeJsonParse } = require('../util');
const { findChannelDef, displayPlatform, isPublicChannelBlocked, isHiddenPlatform, isHiddenProduct, isHiddenActivity } = require('../domain/channels');
const { floorBps } = require('../domain/commission');
const highValue = require('../domain/highValue');
const rebateRules = require('../domain/rebateRules');
const { getCommissionConfig, getPromoterLevels, getProductPolicy, audit, verifyDualReview } = require('./config');
const deeplinkSvc = require('./deeplink');
const cityCatalog = require('./cityCatalog');
const MEITUAN_CITY_CATALOG = require('../data/meituanCities.json');
const nearbyCatalog = require('./nearbyCatalog');
const liveResolve = require('../integrations/liveResolve');
const jtk = require('../integrations/jutuike');
const jutuikeSync = require('../integrations/jutuikeSync');
const channelSync = require('../integrations/channelSync');
const priceGuard = require('./priceGuard');
const liveStoreSearch = require('./liveStoreSearch');
const storeIndex = require('./storeIndex');
const searchPersonalize = require('./searchPersonalize');
const channelPriority = require('./channelPriority');
const channelPool = require('./channelPool');
const promotionPriority = require('./promotionPriority');
const activityEntries = require('./activityEntries');

// 小程序端动态运行配置（中台可编辑，存 system_params.client_config）：
// 后续新增/替换平台、调整页面平台选项或默认平台，只改中台即可，小程序无需重新发版
const clientConfigSvc = require('./clientConfig');
async function clientRuntimeConfig(ctx) {
  return clientConfigSvc.getClientConfig(ctx);
}
const { TtlCache, NO_CACHE } = require('../cache');
const { getSharedCache } = require('../cacheRedis');
const NEARBY_QUERY_BUFFER_KM = 0.8;

const INTERNAL_PRODUCT_FIELDS = ['netCCents', 'cGrossCents', 'feeRateBps', 'otherDeductCents', 'channelKey', 'channelType'];
// 有本地属性的场景必须按城市匹配；其余场景（电商/快递/会员/打车等）为全国通用
const LOCAL_SCENES = ['waimai', 'groupbuy', 'hotel', 'ticket', 'instant'];
const NATIONAL_SCENES = ['ec', 'express', 'software', 'ride', 'travel', 'movie'];
const NATIONAL_SCENE_SET = new Set(NATIONAL_SCENES);
const LOCAL_SCENE_SET = new Set(LOCAL_SCENES);
// 小程序本地缓存目录版本：商品视图结构/口径变化时递增，客户端会重新全量同步
const SYNC_CATALOG_VERSION = 12;
// 2026-12-28 修复：登录用户目录同步曾误应用“推荐位价格门槛”，导致冷启动回退实时同步时本地生活商品被裁到只剩几十个。
// 对此前已写入残缺缓存的客户端，下一次增量请求直接返回整包全量（mode=full），无需升级小程序即可自愈。
const SYNC_FORCE_FULL_BEFORE = 1798442450000;

function backgroundTask(promise) {
  try { Promise.resolve(promise).catch(() => {}); } catch (e) { /* 后台同步异常不影响本次响应 */ }
}

/**
 * 本地生活目录按城市预热：已有该城市目录数据时立即返回（刷新放后台），
 * 仅在完全无数据时最多等待 1.2 秒拿首批同城商品，避免定位/切换城市时请求被同步拖到数秒。
 */
async function warmCityCatalog(ctx, city, opts = {}) {
  let rec = null;
  let hasData = false;
  let dataOk = false;
  try {
    rec = await ctx.store.get('city_catalogs', city.name);
    hasData = !!(rec && (Number(rec.count) || 0) > 0);
    const countOk = !!(rec && (Number(rec.count) || 0) >= 400);
    // 目录版本或快同步版本达标视为就绪；历史老目录但供给已充足（400+ 商品）同样视为就绪，
    // 否则客户端会因 citySyncing=true 在每次切换城市后连续轮询 8 次增量
    dataOk = !!(rec && ((Number(rec.richVersion) || 0) >= cityCatalog.CATALOG_VERSION
      || (Number(rec.fastVersion) || 0) >= cityCatalog.FAST_VERSION || countOk));
  } catch (e) { rec = null; hasData = false; dataOk = false; }
  // 离线静态快照生成等批量读取场景：只读现有目录，不触发后台城市同步（否则 300 城批量读取会排满同步队列与写库 IO）
  if (opts.noSync) {
    return { count: Number(rec && rec.count) || 0, dataOk, syncing: cityCatalog.isCitySyncing(city.name) };
  }
  // 请求触发的整城快同步仅用于完全无目录或供给明显不足的城市；
  // 已有充足同城目录的城市不再在用户浏览时后台重跑 100+ feed 快同步，避免写库与目录查询争抢数据库导致首屏目录残缺/变慢，
  // 这类城市的日常更新交给定时刷新任务（daily-refresh / hot_city_refresh）。
  const cityCount = Number(rec && rec.count) || 0;
  const needOnDemandSync = !hasData || cityCount < SYNC_ON_DEMAND_MIN_CITY_COUNT;
  if (needOnDemandSync) {
    const task = cityCatalog.ensureCitySynced(ctx, city.name, { fast: true });
    if (!hasData) {
      // 无同城数据时不再长等待：先返回周边/全国兜底（约 0.6 秒内），客户端按 citySyncing 自动增量补齐当地商品
      const waitMs = opts.waitMs === undefined ? 600 : Math.max(0, Number(opts.waitMs) || 0);
      if (waitMs > 0) {
        // 等首批当地商品落库而不是等整城同步完成；快同步边拉边分批落库，通常 1~2 秒即可看到当地商品
        const waitP = cityCatalog.waitForFirstCityProducts(ctx, city.name, waitMs);
        await Promise.race([
          task.then((r) => (r && r.syncing ? waitP : true)).catch(() => true),
          waitP
        ]);
      }
    }
    backgroundTask(task);
  }
  // 已有同城目录的城市：后台轻量补齐闪购超市供给（老目录可能只有闪购医药），12 小时一次
  if (hasData) backgroundTask(cityCatalog.ensureInstantMarket(ctx, city));
  return { count: cityCount, dataOk, syncing: cityCatalog.isCitySyncing(city.name) };
}

/**
 * 带真实经纬度时启用「附近」模式：计算网格并触发附近商品同步。
 * - 默认立即返回、附近拉取后台继续；
 * - 传入 waitMs 时，若该网格还没有附近商品，最多等待 waitMs 让首批附近商品落库后再返回（定位后首屏即可按附近推荐）。
 */
async function resolveNearbyFast(ctx, city, query, opts = {}) {
  if (!city) return null;
  const ctxNearby = nearbyCatalog.nearbyContext(city, query.lat, query.lng, query.radius, String(query.areaId || '').trim().slice(0, 64));
  if (!ctxNearby) return null;
  const coords = nearbyCatalog.normalizeCoords(query.lat, query.lng);
  const out = { gridKey: ctxNearby.gridKey, radiusKm: ctxNearby.radiusKm, areaId: ctxNearby.areaId, ready: null };
  const task = nearbyCatalog.ensureNearbySynced(ctx, {
    city, lat: coords.lat, lng: coords.lng,
    radiusKm: ctxNearby.radiusKm, businessAreaId: ctxNearby.areaId
  });
  backgroundTask(task);
  const waitMs = Math.max(0, Number(opts.waitMs) || 0);
  const checkGridReady = async () => {
    try {
      // 已有附近商品的旧网格直接返回、升级同步放后台（避免版本升级后首屏多等十几秒）；只有空网格才等待首批同步
      const q = await ctx.store.query('products', {
        where: { status: 'active', catalogScope: 'nearby', nearbyGrid: out.gridKey },
        limit: 1, offset: 0, skipCount: true,
        forceIndex: 'idx_products_status_scope_grid_dist'
      });
      return !!(q && Array.isArray(q.items) && q.items.length);
    } catch (e) { return false; }
  };
  if (waitMs > 0 || opts.checkReady) {
    out.ready = await checkGridReady();
    if (!out.ready && waitMs > 0) {
      await Promise.race([task.catch(() => null), new Promise((resolve) => setTimeout(resolve, waitMs))]);
      out.ready = await checkGridReady();
    }
  }
  return out;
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
  // 拼多多 / 抖音电商 / 抖音团购等是否展示由中台客户端配置（scenePlatforms）与渠道连接状态控制，
  // 这里只保留聚合渠道内部统称与不在矩阵内的饿了么拦截，后续接入新平台无需改代码
  if (/饿了么/.test(platform)) return false;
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
  // 非用户返利场景（电影票/会员/打车加油/快递等）：用户侧不返金豆，价格治理按无返利口径计算
  const exclusion = rebateRules.detectRebateExclusion({ scene: p.scene, title: p.title, platform: p.platform });
  const userRebateEligible = rebateAllowed && !exclusion.excluded;
  const netC = calcNetC(p, ch || null);
  const rate = selfRateBps(user, config, nowMs);
  const beans = userRebateEligible ? Math.floor((netC * rate) / 10000) : 0;
  const guard = priceGuard.evaluatePriceGuard({
    product: p, platformLabel: '美团', priceCents: price, rebateCents: beans, policy, userEligible: userRebateEligible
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
  const explicitPlatform = (p.ecSource === 'jutuike' || p.goodsSource === 'douyin_local' || p.channelKey === 'haojingke') && p.platform && !/合作平台|聚推客|香折|上游|原平台/.test(String(p.platform)) ? String(p.platform) : '';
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
    storeId: p.storeId, storeName: p.storeName, storeAddr: p.storeAddr, city: p.city,
    district: p.district || '', street: p.street || '', community: p.community || '', pkgSpec: p.pkgSpec,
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
    recommendation: p.recommendation || undefined,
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
  // 用户返利只按白名单场景发放；渠道佣金是全品类口径（平台侧收益），不能直接当成用户金豆基数
  const exclusion = rebateRules.detectRebateExclusion({ scene: p.scene, title: p.title, platform: outPlatform || p.platform });
  if (exclusion.excluded) {
    out.rebateExcluded = true;
    out.rebateExcludeReason = exclusion.reason;
    out.rebateExcludeLabel = exclusion.label;
  }
  // 无券商品（coupon=0）只要净佣金 > 0 且策略允许，同样按分润规则返利（非白名单场景始终不返）
  const rebateAllowed = !exclusion.excluded && (hasCoupon || !policy || policy.noCouponRebateEnabled !== false);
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
  // 预计到手价 = 商品现金价 − 预计返现金豆（金豆 1:1 分抵扣），仅作预估计，实际以商家页面为准
  if (!pending) {
    const priceCentsNum = Math.max(0, Math.round(Number(p.priceCents) || 0));
    const beansNum = Math.max(0, Math.round(Number(out.estimateBeans) || 0));
    const finalCents = empViewer ? priceCentsNum : Math.max(0, priceCentsNum - beansNum);
    out.finalPriceCents = finalCents;
    out.finalPrice = yuan(finalCents);
    out.priceNote = '预计到手价=售价-预计返现金豆，实际价格与优惠以商家页面为准';
  }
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

/* ===== 用户端本地生活默认推荐排序（与小程序 sortLocalList 同一套口径） =====
 * 1) 外卖/团购/闪购/酒店：附近 3 公里优先 → 3~6 公里 → 6~10 公里 → 同城其余；
 *    同距离层内按“性价比价格带”：中低 → 低 → 中 → 中高 → 高，再看评分/销量/活动/佣金；
 * 2) 景点门票：本市内优先推荐销量高的（按销量分档），再看中低价带/评分/距离；
 * 3) 兜底推荐（周边城市/同类）永远排在本城商品之后。 */
const LOCAL_RECOMMEND_BAND_CENTS = {
  waimai: [1000, 3200],
  instant: [1500, 6000],
  groupbuy: [1500, 9900],
  hotel: [8000, 22000],
  ticket: [2000, 15000]
};
function localPriceBandCents(p, scene) {
  if (scene === 'groupbuy') {
    const text = `${p.category || ''} ${p.title || ''} ${p.storeName || ''} ${p.brand || ''}`;
    if (/奶茶|咖啡|饮品|茶饮|果茶|柠檬茶/.test(text)) return [600, 2800];
    if (/火锅|烧烤|自助|烤肉/.test(text)) return [3900, 13900];
    if (/KTV|密室|剧本杀|桌游|台球|足疗|按摩|推拿|洗浴|娱乐|美发|美甲/.test(text)) return [1990, 12900];
    if (/餐|饭|面|粉|小吃|快餐|炸鸡|汉堡|披萨|美食/.test(text)) return [1200, 6900];
    return [1500, 9900];
  }
  return LOCAL_RECOMMEND_BAND_CENTS[scene] || [1500, 7900];
}
function localPriceTierCents(priceCents, band) {
  const v = Number(priceCents);
  if (!Number.isFinite(v) || v <= 0) return 4;
  const low = band[0]; const high = band[1];
  if (v >= low && v <= high) return 0;
  if (v < low) return 1;
  if (v <= high * 1.25) return 2;
  if (v <= high * 1.6) return 3;
  return 4;
}
function localDistanceTier(p) {
  const raw = p ? p.distanceKm : null;
  if (raw === null || raw === undefined || raw === '') return 4;
  const d = Number(raw);
  if (!Number.isFinite(d) || d < 0) return 4;
  if (p.channelKey === 'meituan' && p.catalogScope !== 'nearby') return 4;
  if (d <= 3) return 0;
  if (d <= 6) return 1;
  if (d <= 10) return 2;
  return 3;
}
function localSoldNumber(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  const s = String(v == null ? '' : v).trim();
  if (!s) return 0;
  const m = s.match(/([\d.]+)\s*(万|w|W)?/);
  if (!m) return 0;
  let n = parseFloat(m[1]);
  if (!Number.isFinite(n)) return 0;
  if (m[2]) n *= 10000;
  return n;
}
function localRatingNumber(p) {
  const m = String((p && p.rating) || '').match(/[\d.]+/);
  if (m) {
    const n = parseFloat(m[0]);
    if (Number.isFinite(n)) return n;
  }
  const gr = Number(p && p.goodRate);
  if (!Number.isFinite(gr) || gr <= 0) return 0;
  return gr > 10 ? gr / 20 : gr;
}
function localHash(str) {
  let h = 2166136261;
  const s = String(str || '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967296;
}
function localRecommendSceneOf(scene, items) {
  const sc = String(scene || '').trim();
  if (sc && LOCAL_SCENE_SET.has(sc)) return sc;
  if (!sc && Array.isArray(items) && items.length) {
    const first = items[0] && items[0].scene;
    if (first && LOCAL_SCENE_SET.has(first) && items.every(p => p && p.scene === first)) return first;
  }
  return '';
}
function rankLocalRecommendProducts(items, scene) {
  if (!Array.isArray(items) || items.length < 2) return items;
  const rows = items.map((p, i) => {
    const price = Number(p.priceCents);
    const band = localPriceBandCents(p, scene);
    const promo = promotionPriority.promotionInfo(p);
    const sold = localSoldNumber(p.sold);
    const st = sold >= 5000 ? 0 : (sold >= 1000 ? 1 : (sold >= 300 ? 2 : (sold >= 100 ? 3 : (sold >= 30 ? 4 : (sold >= 10 ? 5 : (sold > 0 ? 6 : 7))))));
    const rawDist = p.distanceKm;
    const dist = (rawDist === null || rawDist === undefined || rawDist === '') ? Infinity : Number(rawDist);
    return {
      p, i,
      fb: p.recommendation ? 1 : 0,
      dt: localDistanceTier(p),
      pt: localPriceTierCents(price, band),
      st,
      rating: localRatingNumber(p),
      promo: Number(promo.tier) || 0,
      promoS: Number(promo.score) || 0,
      net: Number(p.netCCents) || 0,
      dist: Number.isFinite(dist) && dist >= 0 ? dist : Infinity,
      jitter: localHash(`${p.id || ''}|${scene}`)
    };
  });
  rows.sort((a, b) => {
    const fb = a.fb - b.fb;
    if (fb !== 0) return fb;
    if (scene === 'ticket') {
      return (a.st - b.st)
        || (a.pt - b.pt)
        || (b.rating - a.rating)
        || (a.dt - b.dt)
        || (b.promo - a.promo)
        || (b.promoS - a.promoS)
        || (b.net - a.net)
        || (a.dist - b.dist)
        || (a.jitter - b.jitter)
        || (a.i - b.i);
    }
    return (a.dt - b.dt)
      || (a.pt - b.pt)
      || (b.rating - a.rating)
      || (a.st - b.st)
      || (b.promo - a.promo)
      || (b.promoS - a.promoS)
      || (b.net - a.net)
      || (a.dist - b.dist)
      || (a.jitter - b.jitter)
      || (a.i - b.i);
  });
  return rows.map(x => x.p);
}

/* ===== 电商全品类实时补充（聚推客 /union/search：京东/拼多多/淘宝按关键词实时检索并落库） =====
 * 本地同步只覆盖头部热销，长尾品类（冰箱/电视/数码/美妆/母婴等）靠按需实时检索补齐：
 *  - 搜索结果写入 products 表（稳定 ID），后续分页/再次搜索可直接命中本地 LIKE 覆盖索引，并支持商品详情与转链
 *  - 同一关键词结果短时缓存，避免重复请求上游；超时由调用方 race，不阻塞首屏 */
const liveEcomCache = new Map();
const liveEcomInflight = new Map();
/** 长标题/带规格词的检索词压缩：去掉括号规格与 ml/g/包 等单位词，保留前 2 个主体词，避免上游搜索无结果 */
function shortEcomKeyword(kw) {
  let s = String(kw || '').replace(/[（(【\[].*$/g, ' ').replace(/\s+/g, ' ').trim();
  s = s.replace(/\d+(?:\.\d+)?\s*(?:ml|g|kg|l|L|升|包|袋|个|支|瓶|盒|箱|片|粒|件|双|只|抽|层|w|W|v|V|%)/g, ' ')
    .replace(/\d+%/g, ' ');
  const tokens = s.split(/\s+/).filter(t => t && t.length >= 2 && !/^\d+$/.test(t));
  return tokens.slice(0, 2).join(' ').trim().slice(0, 16);
}
async function liveEcommerceSearch(ctx, keyword, opts = {}) {
  const kw = String(keyword || '').trim().slice(0, 40);
  const source = String(opts.source || 'jd').toLowerCase();
  const pages = Math.max(1, Math.min(3, Number(opts.pages) || 2));
  if (!ctx || kw.length < 2 || !ctx.config || !ctx.config.liveChannelCalls) return [];
  const cacheKey = `${source}|${kw.toLowerCase()}|${pages}`;
  const hit = liveEcomCache.get(cacheKey);
  if (hit && hit.exp > Date.now()) return hit.docs;
  if (liveEcomInflight.has(cacheKey)) return liveEcomInflight.get(cacheKey);
  const task = (async () => {
    try {
      const channels = await cachedChannels(ctx);
      const ch = channels && channels.jutuike;
      if (!ch || ch.status !== 'connected' || ch.guideOnly) return [];
      const cfg = channelSync.plainChannelConfig(ctx, ch);
      const pubId = String(cfg.pubId || cfg.enterpriseAccount || cfg.pub_id || '').replace(/[^\d]/g, '');
      const sid = String(cfg.sid || 'suanli').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || 'suanli';
      if (!pubId || !cfg.apiKey) return [];
      const timeoutMs = Math.max(800, Math.min(3000, Number(opts.timeoutMs) || 2500));
      const pageList = Array.from({ length: pages }, (_, i) => i + 1);
      const rawItems = [];
      const collect = (res) => { for (const g of ((res && res.items) || [])) rawItems.push(g); };
      const results = await Promise.all(pageList.map((page) => jtk.searchEcommerceGoods({
        pubId, sid, keyword: kw, source, page, pageSize: 20, timeoutMs, fetchImpl: ctx.fetchImpl
      }).catch(() => ({ items: [] }))));
      results.forEach(collect);
      // 长标题（含规格/单位/括号）上游可能命中不到：压缩成品牌+品类核心词再试一次
      if (!rawItems.length) {
        const shortKw = shortEcomKeyword(kw);
        if (shortKw && shortKw.length >= 2 && shortKw.toLowerCase() !== kw.toLowerCase()) {
          const r2 = await jtk.searchEcommerceGoods({
            pubId, sid, keyword: shortKw, source, page: 1, pageSize: 20, timeoutMs: Math.min(1500, timeoutMs), fetchImpl: ctx.fetchImpl
          }).catch(() => ({ items: [] }));
          collect(r2);
        }
      }
      const now = Date.now();
      const docs = [];
      const seen = new Set();
      for (const g of rawItems) {
        const g2 = Object.assign({}, g, {
          goodsName: g.goodsName || g.title || g.name || '',
          goodsThumbUrl: g.goodsThumbUrl || g.goodsImg || g.goodsImage || g.imageUrl || g.picUrl || '',
          price: g.price !== undefined ? g.price : (g.priceAfter !== undefined ? g.priceAfter : 0),
          marketPrice: g.marketPrice !== undefined ? g.marketPrice : (g.linePrice !== undefined ? g.linePrice : g.price),
          commission: g.commission !== undefined ? g.commission : (g.commissionAmount !== undefined ? g.commissionAmount : 0),
          commissionRate: g.commissionRate !== undefined ? g.commissionRate : (g.cosRatio !== undefined ? g.cosRatio : 0)
        });
        const doc = jutuikeSync.normalizeEcommerceProduct(g2, source, '', now);
        if (!doc || seen.has(doc.id)) continue;
        if (!doc.shopName && g.shopName) doc.shopName = String(g.shopName).slice(0, 80);
        if (!doc.storeName) doc.storeName = doc.shopName || '';
        if (!doc.brand && g.brandName) doc.brand = String(g.brandName).slice(0, 30);
        seen.add(doc.id);
        docs.push(doc);
      }
      if (docs.length && ctx.store && opts.persist !== false) {
        try {
          for (let i = 0; i < docs.length; i += 20) {
            const chunk = docs.slice(i, i + 20);
            await ctx.store.transaction(async (tx) => {
              for (const d of chunk) {
                const existing = await tx.get('products', d.id);
                if (existing) {
                  if (existing.manual) continue;
                  await tx.update('products', d.id, Object.assign({}, d, { createdAt: existing.createdAt || now, updatedAt: now }), { expectedVersion: existing._v });
                } else {
                  await tx.insert('products', d.id, d);
                }
              }
            });
          }
        } catch (e) { /* 落库失败不影响本次返回 */ }
      }
      liveEcomCache.set(cacheKey, { docs, exp: Date.now() + 10 * 60 * 1000 });
      if (liveEcomCache.size > 200) liveEcomCache.delete(liveEcomCache.keys().next().value);
      return docs;
    } catch (e) { return []; } finally { liveEcomInflight.delete(cacheKey); }
  })();
  liveEcomInflight.set(cacheKey, task);
  return task;
}

/** 把实时电商原始文档转成对外的商品视图（与公开列表同口径） */
async function liveEcomViews(ctx, user, keyword, opts = {}) {
  const docs = await liveEcommerceSearch(ctx, keyword, opts).catch(() => []);
  if (!docs.length) return [];
  try {
    const config = await getCommissionConfig(ctx.store);
    const channels = await cachedChannels(ctx);
    const policy = await getProductPolicy(ctx.store);
    const enrichedUser = user ? { ...user, teamActiveSelf: !!user.teamId } : null;
    return docs
      .map(p => userProductView(p, { user: enrichedUser, config, channels, policy, nowMs: Date.now() }))
      .filter(v => v && !v.pending && v.price != null);
  } catch (e) { return []; }
}

/** 粘贴的商品链接标题/价格预览（京东等可直出标题；淘宝/拼多多多为通用壳页会被过滤） */
const PASTE_URL_RE = /https?:\/\/[^\s]+/i;
const pastePreviewCache = new Map();
function cleanPreviewTitle(t) {
  let s = String(t || '').replace(/\s+/g, ' ').trim();
  s = s.replace(/【图片[^】]*】/g, '').replace(/【[^】]*(?:图片|评论|价格|品牌)[^】]*】/g, '');
  s = s.replace(/\s*[-_|]\s*(?:京东|淘宝网|天猫|拼多多|美团|苏宁易购)[^-_|]*$/g, '').trim();
  if (!s || /^(商品详情页|拼多多商城|淘宝网|天猫|京东|登录|验证码|活动已结束|页面不存在|404)/.test(s)) return '';
  return s.slice(0, 80);
}
async function previewPasteLink(ctx, text) {
  const m = String(text || '').match(PASTE_URL_RE);
  if (!m) return null;
  const url = m[0].replace(/[，。,.!?！？、)）】\]]+$/, '');
  const hit = pastePreviewCache.get(url);
  if (hit && hit.exp > Date.now()) return hit.val;
  const fetchImpl = (ctx && ctx.fetchImpl) || fetch;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 2500);
  let val = null;
  try {
    const res = await fetchImpl(url, {
      method: 'GET', redirect: 'follow', signal: ac.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
        'Accept-Language': 'zh-CN,zh;q=0.9'
      }
    });
    const finalUrl = String((res && res.url) || '');
    const html = await readResponsePrefix(res, 100000);
    const pick = (re) => { const mm = html.match(re); return mm ? String(mm[1] || '').replace(/\s+/g, ' ').trim() : ''; };
    const rawTitle = pick(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)/i) || pick(/<title[^>]*>([^<]+)<\/title>/i);
    const title = cleanPreviewTitle(rawTitle);
    const image = pick(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)/i);
    const price = pick(/"(?:price|p)"\s*:\s*"?([0-9]+(?:\.[0-9]+)?)/i);
    if ((finalUrl && finalUrl !== url) || title || image) val = { url, finalUrl, title, image: /^https?:\/\//.test(image) ? image : '', price };
  } catch (e) { val = null; } finally { clearTimeout(timer); }
  pastePreviewCache.set(url, { val, exp: Date.now() + (val ? 10 * 60 * 1000 : 60 * 1000) });
  if (pastePreviewCache.size > 300) pastePreviewCache.delete(pastePreviewCache.keys().next().value);
  return val;
}

/** 识别 MySQL MAX_EXECUTION_TIME 硬超时错误：检索类查询超时后按空结果降级，绝不拖垮整个接口 */
function isQueryTimeoutError(e) {
  const code = e && (e.code || e.errno);
  return code === 'ER_QUERY_TIMEOUT' || code === 3024 || /max_execution_time|execution was interrupted/i.test(String((e && e.message) || ''));
}

async function listProductsPublic(ctx, user, query = {}) {
  const page = Math.max(1, Number(query.page) || 1);
  const pageSize = Math.min(200, Math.max(1, Number(query.pageSize) || 20));
  const sort = query.sort || 'default';
  const orderBy = (sort === 'price_asc' || sort === 'price_desc') ? 'priceCents' : (sort === 'beans' ? 'netCCents' : 'sortWeight');
  const orderDir = sort === 'price_asc' ? 'asc' : (sort === 'price_desc' ? 'desc' : 'desc');
  const keyword = String(query.keyword || '').trim().slice(0, 60);
  // 关键词查询硬超时上限：任何关键词 SQL 都不允许无限扫描百万级表（粘贴查返利可传更小值）
  const keywordMaxMs = Math.max(300, Math.min(6000, Number(query.maxExecutionMs) || 2500));
  // 类京东/淘宝搜索解析：分词、别名/拼音纠错、同义词扩展、召回 token 分组（词间 AND、词内 OR）
  const parsedSearch = keyword ? parseSearchQuery(keyword) : null;
  const liveKeyword = parsedSearch && parsedSearch.changed && parsedSearch.corrected ? parsedSearch.corrected : keyword;
  const excludeTaobao = query.excludeTaobao === '1' || query.excludeTaobao === true;
  // 同城查返利快速检索：沿 idx_products_kw_city（含 search_short 覆盖列）按权重顺序扫，命中即停
  const cityLikeFast = query.cityLikeFast === true || query.cityLikeFast === '1';
  // 严格模式：粘贴完整商品标题时要求全部二元组同时命中，直接锁定目标商品
  const strictTokens = query.strictTokens === true || query.strictTokens === '1';
  // 门店名类关键词（十足便利店/好想来/完整分店名等）：本地改用“城市候选池 + 内存相关度 + 实时门店”，
  // 不在每个场景各跑一遍全文 MATCH（长店名会让 MySQL 扫描数十秒），也不混入全国电商噪音。
  const storeLikeKeyword = !!keyword && storeIndex.shouldFocusStore(keyword);
  // 快速搜索阶段：缩小候选池并跳过实时门店等待，先返回少量结果让用户立即看到，随后再完整搜索
  const quickSearch = query.quickSearch === '1' || query.quickSearch === true;
  const parsePriceCents = (v) => {
    if (v === undefined || v === null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : null;
  };
  const minPriceCents = parsePriceCents(query.priceMin);
  const maxPriceCents = parsePriceCents(query.priceMax);
  const where = { status: 'active' };
  const sceneRaw = String(query.scene || '').trim();
  if (sceneRaw && sceneRaw !== 'all' && sceneRaw !== '全部') where.scene = sceneRaw.slice(0, 40);
  if (query.platform) where.platform = String(query.platform).slice(0, 40);
  if (query.category) where.category = String(query.category).slice(0, 40);
  const channelKey = query.channelKey ? String(query.channelKey).slice(0, 40) : '';
  if (channelKey) where.channelKey = channelKey;
  const cityInput = query.city ? String(query.city).trim().slice(0, 30) : '';
  const coords = nearbyCatalog.normalizeCoords(query.lat, query.lng);
  let city = cityInput ? (cityCatalog.resolveServiceCity(cityInput) || {}).city || null : null;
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
    if (coords) nearby = await resolveNearbyFast(ctx, city, query);
  }
  const policy = await getProductPolicy(ctx.store);
  const userCtx = userCacheTag(user);
  const skipLiveFlag = query.skipLiveSearch === '1' || query.skipLiveSearch === true;
  const cacheKey = `catalog:list:${userCtx}:${policyFingerprint(policy)}:${JSON.stringify([where.scene || '', where.platform || '', where.category || '', where.channelKey || '', cityName, keyword.toLowerCase(), sort, excludeTaobao ? 1 : 0, cityLikeFast ? 1 : 0, strictTokens ? 1 : 0, quickSearch ? 1 : 0, skipLiveFlag ? 1 : 0, minPriceCents === null ? '' : minPriceCents, maxPriceCents === null ? '' : maxPriceCents, page, pageSize, nearby ? `${nearby.gridKey}:${nearby.radiusKm}` : '']) }`;
  // 关键词搜索时实时向美团检索当前城市可售套餐并落库，保证任意门店/品类/外卖套餐都能搜到；
  // 只等待很短预算（350ms）：超时先返回库里已有结果并标记 livePending，实时检索在后台继续，
  // 落库完成后失效当前缓存键，客户端稍后静默刷新即可补上新检索到的商品，避免每次搜索被外部接口拖到 7~10 秒
  const LIVE_WAIT_MS = 350;
  let liveTask = null;
  let livePending = false;
  if (city && keyword && (keyword.length >= 2 || /^[\u4e00-\u9fa5]$/.test(keyword)) && query.skipLiveSearch !== true
    && query.skipCityLive !== true
    && (!where.scene || LOCAL_SCENE_SET.has(where.scene))) {
    liveTask = Promise.resolve(cityCatalog.searchCityLive(ctx, city, liveKeyword, {
      lat: coords && coords.lat, lng: coords && coords.lng, scene: where.scene || ''
    })).then((live) => {
      // 实时检索真正请求了上游（非缓存命中）或失败时失效当前缓存键：
      // 缓存命中的 live 结果不影响本地列表缓存，避免每次搜索都被迫重跑慢查询
      if (!live || !live.cached) ctx.cache.invalidate(cacheKey);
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
    // 按页码动态取候选池：首屏只需少量候选，避免每次缓存失效都拉取 6000 条完整商品文档（几十 MB）拖垮数据库；
    // 深翻页需要额外放大候选池：可见性/价格治理/同款选源会在内存过滤掉一部分候选，
    // 若余量固定偏小，页码到几十页后会出现“total 仍在增长但当前页已空”，前端下滑就会提前停止加载
    const pageOffset = (page - 1) * pageSize;
    const candidateLimit = Math.min(6000, Math.max(300, pageOffset * 4 + pageSize * 4 + 300));
    const baseSpec = (extraWhere, extraIn, noChannelIn) => {
      const spec = {
        where: { ...where, ...extraWhere },
        search: keyword ? {
          keyword,
          fields: ['title', 'spec', 'brand', 'platform', 'category'],
          tokenGroups: parsedSearch ? parsedSearch.tokenGroups : undefined,
          andTokens: strictTokens || undefined
        } : undefined,
        orderBy, orderDir, limit: candidateLimit, offset: 0,
        skipCount: true
      };
      if (!noChannelIn && policy.onlyConnectedPlatforms !== false && !channelKey) spec.in = { channelKey: sellable, ...(extraIn || {}) };
      else if (extraIn) spec.in = extraIn;
      if (policy.allowNoCouponProducts === false) spec.range = { couponCents: { gt: 0 } };
      if (keyword) spec.maxExecutionMs = keywordMaxMs;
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
          else if (w.platform) spec.forceIndex = 'idx_products_status_platform_sort';
          else if (w.scene && hasChannelIn) spec.forceIndex = 'idx_products_kw_scene_channel';
          else if (w.scene) spec.forceIndex = 'idx_products_status_scene_sort';
          // 全国场景（如电商）关键词：沿覆盖索引按权重顺序取候选，后续在内存按相关度重排，避免 LIKE 排序全量 filesort
          if (!w.city && w.scene) spec.skipLikeOrder = true;
        } else {
          // 全局/粘贴查返利检索：不做 MATCH + ORDER BY MATCH 全表排序（百万级实测 120~320 秒），
          // 改为索引范围扫描 + LIKE，并由 MAX_EXECUTION_TIME 在数据库侧硬超时（≤2.5 秒）兜底
          spec.likeSearch = true;
          spec.limit = Math.min(1200, candidateLimit * 2);
          const w = spec.where;
          const hasChannelIn = !!(spec.in && Array.isArray(spec.in.channelKey) && spec.in.channelKey.length);
          if (w.catalogScope === 'nearby' && w.nearbyGrid) spec.forceIndex = 'idx_products_status_scope_grid_dist';
          else if (w.city) spec.forceIndex = 'idx_products_kw_city';
          else if (w.channelKey) spec.forceIndex = 'idx_products_status_channel_sort';
          else if (w.platform) spec.forceIndex = 'idx_products_status_platform_sort';
          else if (w.scene && hasChannelIn) spec.forceIndex = 'idx_products_kw_scene_channel';
          else if (w.scene) spec.forceIndex = 'idx_products_status_scene_sort';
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
    // 附近模式：只取当前网格内、且距离在半径（含网格取整缓冲）内的商品，默认由近到远；
    // 酒店住宿半径放宽到 12 公里（与附近酒店采集范围一致），避免 3~5 公里内没有住宿时直接落回市区推荐
    const nearbyMaxKm = (scene) => {
      const base = nearby.radiusKm + NEARBY_QUERY_BUFFER_KM;
      if (scene === 'hotel') return Math.max(base, 12);
      return base;
    };
    const nearbySpec = (extraWhere) => {
      const spec = baseSpec({ catalogScope: 'nearby', nearbyGrid: nearby.gridKey, ...extraWhere });
      spec.range = {
        ...(spec.range || {}),
        // 使用 gte 0：避免门店距离恰为 0km（与用户同位置）时被过滤，附近商品彻底不可见
        distanceKm: { gte: 0, lte: Math.round(nearbyMaxKm(extraWhere && extraWhere.scene) * 100) / 100 }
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
      const lists = await Promise.all(Array.from(LOCAL_SCENE_SET).map(sc => {
        const limit = keyword ? (storeLikeKeyword ? 160 : Math.max(160, Math.min(400, perScene * 2))) : perScene;
        const spec = citySpec({ scene: sc }, limit);
        if (keyword) {
          // 关键词统一在内存做相关度排序，避免无场景搜索对 5 个本地场景各跑一次全文/LIKE 慢查询
          delete spec.search;
          delete spec.likeSearch;
          delete spec.fulltextOrder;
          spec.forceIndex = 'idx_products_status_city_scope_scene_sort';
        }
        return ctx.store.query('products', spec).then(r => (r && r.items) || []).catch(() => []);
      }));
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
    // 关键词搜索（全部 / 电商）实时补充京东全品类商品：长尾品类（家电/数码/美妆/母婴等）本地库覆盖有限，
    // 上游实时检索 ~300ms 返回 40 条并落库，后续分页/再次搜索直接命中本地覆盖索引
    const liveEcomRequested = !!(keyword && keyword.length >= 2 && !quickSearch && !skipLiveFlag
      && excludeTaobao && query.liveEcom !== false && (where.scene === 'ec' || (!where.scene && !!cityName)));
    const liveEcomPromise = liveEcomRequested
      ? liveEcommerceSearch(ctx, keyword, { source: 'jd', pages: 3, timeoutMs: 2000 }).catch(() => [])
      : Promise.resolve([]);
    let res;
    // 任一关键词查询触发 MySQL 硬超时：结果可能不完整，标记为不写缓存，避免空结果/残缺结果缓存 60 秒
    let searchTimedOut = false;
    try {
    if (!cityName || (where.scene && NATIONAL_SCENE_SET.has(where.scene))) {
      res = await ctx.store.query('products', baseSpec({}));
    } else if (where.scene) {
      // 本地场景关键词搜索：走 城市+场景 覆盖索引 idx_products_kw_city_scene 索引内 LIKE 过滤，命中 LIMIT 即停，
      // 不再只取头部候选池（能命中全城任意商品，滑到底商品数量显著增加）
      const localFastKeyword = !!keyword && LOCAL_SCENE_SET.has(where.scene) && !!cityName;
      if (localFastKeyword && excludeTaobao) {
        const spec = citySpec({ scene: where.scene }, quickSearch ? 240 : Math.max(500, Math.min(800, pageSize * page * 4 + 300)));
        delete spec.in; delete spec.notIn;
        spec.likeSearch = true;
        spec.skipLikeOrder = true;
        spec.forceIndex = 'idx_products_kw_city_scene';
        spec.maxExecutionMs = Math.max(1500, keywordMaxMs);
        const r = await ctx.store.query('products', spec).catch((e) => {
          if (isQueryTimeoutError(e)) {
            searchTimedOut = true;
            if (ctx.cache && typeof ctx.cache.invalidate === 'function') ctx.cache.invalidate(cacheKey);
            return { items: [] };
          }
          throw e;
        });
        const items = (r && r.items) || [];
        res = { items, total: items.length };
      } else if (localFastKeyword) {
        const makeCandidateSpec = (spec, limit, forceIndex, orderField, orderDirection) => {
          const s = Object.assign({}, spec);
          delete s.search;
          delete s.likeSearch;
          delete s.fulltextOrder;
          s.limit = limit;
          s.forceIndex = forceIndex;
          s.orderBy = orderField;
          s.orderDir = orderDirection;
          return s;
        };
        // 候选池只需覆盖头部权重商品做内存相关度排序：过大 LIMIT 会一次回表读取上千条大 JSON 文档（低配盘上单次十余秒）
        const cityLimit = quickSearch ? Math.max(160, pageSize * 12) : Math.max(400, Math.min(600, pageSize * 8));
        const cityCandidateSpec = makeCandidateSpec(
          citySpec({ scene: where.scene }), cityLimit,
          'idx_products_status_city_scope_scene_sort', 'sortWeight', 'desc'
        );
        cityCandidateSpec.maxExecutionMs = 2500;
        if (nearby) {
          const nearLimit = quickSearch ? Math.max(80, pageSize * 10) : Math.max(200, Math.min(320, pageSize * 6));
          const nearCandidateSpec = makeCandidateSpec(
            nearbySpec({ scene: where.scene }), nearLimit,
            'idx_products_status_scope_grid_dist', 'distanceKm', 'asc'
          );
          nearCandidateSpec.maxExecutionMs = 2500;
          const [nRes, cRes] = await Promise.all([
            ctx.store.query('products', nearCandidateSpec),
            ctx.store.query('products', cityCandidateSpec)
          ]);
          const items = dedupLocal([nRes, cRes]);
          res = { items, total: items.length };
        } else {
          const cRes = await ctx.store.query('products', cityCandidateSpec);
          res = { items: cRes.items || [], total: (cRes.items || []).length };
        }
      } else if (nearby) {
        // 本地场景：定位后同时纳入附近网格 + 当前城市全量同城商品（去重），保证外卖/套餐都是当地且数量充足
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
      const keywordCityFast = !!keyword && !!cityName && !cityLikeFast;
      const localPromise = (async () => {
        if (cityLikeFast && keyword && cityName) {
          // 同城 LIKE 快速检索（查返利）：沿 (status, city, catalogScope, sortWeight, search_short) 覆盖索引按权重顺序扫描，
          // 索引内完成 LIKE 过滤，命中 LIMIT 即停，毫秒级且能命中全城任意商品（不受头部候选池限制）
          const spec = citySpec({}, Math.min(240, Math.max(80, pageSize * 8)));
          // 城市目录里的本地生活商品本身都是可售渠道（淘宝仅存在于全国目录，可见性过滤会在内存剔除），
          // 去掉渠道 IN 条件才能完全走 idx_products_kw_city 覆盖索引，不再为每一行回表读取 JSON 文档
          delete spec.in;
          delete spec.notIn;
          spec.likeSearch = true;
          spec.skipLikeOrder = true;
          spec.forceIndex = 'idx_products_kw_city';
          spec.maxExecutionMs = Math.max(800, keywordMaxMs);
          const r = await ctx.store.query('products', spec).catch((e) => {
            if (isQueryTimeoutError(e)) {
              // 查询硬超时：不要把空结果写进 60 秒列表缓存，避免一次抖动让同城搜索 1 分钟内持续无结果
              searchTimedOut = true;
              if (ctx.cache && typeof ctx.cache.invalidate === 'function') ctx.cache.invalidate(cacheKey);
              return { items: [] };
            }
            throw e;
          });
          const items = r && r.items ? r.items : [];
          return { items, total: items.length, ...(searchTimedOut ? { [NO_CACHE]: true } : {}) };
        }
        if (keywordCityFast) {
          if (excludeTaobao) {
            // 同城本地生活 + 全国电商（不含淘宝）一起搜：两类都走覆盖索引索引内 LIKE 过滤、按权重顺序命中即停，
            // 不再只取每个场景头部 240 个候选，也不再把电商排除在「全部」之外（搜冰箱能同时命中本地家电卖场与京东冰箱）
            const localLimit = quickSearch ? 240 : Math.max(600, Math.min(1200, pageSize * page * 4 + 400));
            const localSpec = citySpec({}, localLimit);
            delete localSpec.in; delete localSpec.notIn;
            localSpec.likeSearch = true;
            localSpec.skipLikeOrder = true;
            localSpec.forceIndex = 'idx_products_kw_city';
            localSpec.maxExecutionMs = Math.max(3000, keywordMaxMs);
            const natSpec = baseSpec({ scene: 'ec' }, undefined, false);
            natSpec.likeSearch = true;
            natSpec.skipLikeOrder = true;
            natSpec.forceIndex = 'idx_products_kw_scene_channel';
            natSpec.limit = quickSearch ? 160 : 480;
            natSpec.maxExecutionMs = Math.max(3000, keywordMaxMs);
            const softQuery = (spec) => ctx.store.query('products', spec).catch((e) => {
              if (isQueryTimeoutError(e)) {
                searchTimedOut = true;
                if (ctx.cache && typeof ctx.cache.invalidate === 'function') ctx.cache.invalidate(cacheKey);
                return { items: [] };
              }
              throw e;
            });
            const [lRes, nRes] = await Promise.all([
              softQuery(localSpec).catch(() => ({ items: [] })),
              softQuery(natSpec).catch(() => ({ items: [] }))
            ]);
            const merged = dedupLocal([lRes, nRes]);
            return { items: merged, total: merged.length, ...(searchTimedOut ? { [NO_CACHE]: true } : {}) };
          }
          // 非小程序搜索（不排除淘宝）：保持原有按场景头部候选池
          const lists = await Promise.all(Array.from(LOCAL_SCENE_SET).map(sc => {
            const spec = citySpec({ scene: sc }, 240);
            delete spec.search; delete spec.likeSearch; delete spec.fulltextOrder;
            spec.forceIndex = 'idx_products_status_city_scope_scene_sort';
            spec.maxExecutionMs = 2500;
            return ctx.store.query('products', spec).then(r => (r && r.items) || []).catch(() => []);
          }));
          const cityItems = [];
          for (const l of lists) for (const p of l) cityItems.push(p);
          if (!nearby) return { items: cityItems, total: cityItems.length };
          const nLists = await Promise.all(Array.from(LOCAL_SCENE_SET).map(sc => {
            const spec = nearbySpec({ scene: sc }, 150);
            delete spec.search; delete spec.likeSearch; delete spec.fulltextOrder;
            spec.maxExecutionMs = 2500;
            return ctx.store.query('products', spec).then(r => (r && r.items) || []).catch(() => []);
          }));
          const nearItems = [];
          for (const l of nLists) for (const p of l) nearItems.push(p);
          return { items: dedupLocal([{ items: nearItems }, { items: cityItems }]), total: cityItems.length };
        }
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
        // 门店名搜索/同城关键词只聚焦本地结果，不混入全国电商全文检索（百万行级扫描且与本地场景无关）
        (storeLikeKeyword || keywordCityFast || cityLikeFast) ? Promise.resolve({ items: [], total: 0 }) : queryNationalScenes((sc, ck) => baseSpec(ck ? { scene: sc, channelKey: ck } : { scene: sc }, undefined, true))
      ]);
      res = mergeSorted(localRes, natRes);
    }
    } catch (e) {
      if (!isQueryTimeoutError(e)) throw e;
      searchTimedOut = true;
      if (ctx.cache && typeof ctx.cache.invalidate === 'function') ctx.cache.invalidate(cacheKey);
      res = { items: [], total: 0 };
    }
    // 合并实时补充的京东全品类商品（最多等 1.4 秒；超时由后台继续落库，下次搜索自动命中本地索引）
    if (liveEcomRequested) {
      let liveTimedOut = false;
      // 本地已有充足结果时缩短等待窗口：实时商品仍在后台落库，下次搜索/静默刷新即可命中本地索引
      const ecomWaitMs = (res && Array.isArray(res.items) && res.items.length >= pageSize * 2) ? 550 : 850;
      const liveDocs = await Promise.race([
        liveEcomPromise,
        new Promise((resolve) => setTimeout(() => { liveTimedOut = true; resolve(null); }, ecomWaitMs))
      ]);
      // 实时补充超时：后台完成后让本次列表缓存失效，用户下次刷新/翻页即可看到新落库的商品
      if (liveTimedOut && liveEcomPromise && ctx.cache && typeof ctx.cache.invalidate === 'function') {
        liveEcomPromise.then((docs) => { if (Array.isArray(docs) && docs.length) ctx.cache.invalidate(cacheKey); }).catch(() => {});
      }
      if (Array.isArray(liveDocs) && liveDocs.length) {
        const keyOf = (p) => String((p && p.title) || '').replace(/\s+/g, '').toLowerCase().slice(0, 30);
        const baseItems = (res && res.items) || [];
        const seenId = new Set(baseItems.map(p => p && p.id));
        const seenKey = new Set(baseItems.map(keyOf).filter(Boolean));
        const extra = liveDocs.filter((d) => {
          if (!d || seenId.has(d.id)) return false;
          const k = keyOf(d);
          if (k && seenKey.has(k)) return false;
          if (k) seenKey.add(k);
          return true;
        });
        if (extra.length) {
          if (res && res.recommendationFallback) res = { ...res, items: extra, total: extra.length, recommendationFallback: false, fallback: null };
          else if (res) res = { ...res, items: baseItems.concat(extra), total: (Number(res.total) || baseItems.length) + extra.length };
        }
      }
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
      // 仅完全没命中时才扩大候选池做近似匹配；门店名搜索直接交给实时门店检索，不再拉全国候选池做模糊比对
      if (ranked.length === 0 && sort === 'relevance' && !storeLikeKeyword) {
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
    // ===== 本地生活搜索：同城优先，同城结果不足时再补充外地真实命中的商品 =====
    // 外卖 / 团购 / 酒店 / 门票 / 闪购：先展示当前城市命中结果；
    // 仅当同城命中数量较少（<8）时，才从其他城市补充与关键词真实相关的本地生活商品，
    // 排在所有同城结果之后并标注“其他城市”，避免外地商品抢占同城结果，也避免同城少货时空白或只给无关推荐。
    if (keyword && cityName && (!where.scene || LOCAL_SCENE_SET.has(where.scene)) && keyword.length >= 2) {
      try {
        const SAME_CITY_LOCAL_MIN = 8;
        const cityKeyNorm = cityCatalog.normalizeCityInput(cityName);
        const localHitsNow = visibleRaw.filter(p => p && LOCAL_SCENE_SET.has(String(p.scene || '')));
        const sameCityLocalCount = localHitsNow.length;
        // 全部场景下若已有大量电商/全国结果，不再用外地本地生活补充，避免干扰全国商品搜索
        const sparseEnough = where.scene ? sameCityLocalCount < SAME_CITY_LOCAL_MIN
          : (sameCityLocalCount < SAME_CITY_LOCAL_MIN && visibleRaw.length < SAME_CITY_LOCAL_MIN);
        if (sparseEnough) {
          const localScenes = where.scene && LOCAL_SCENE_SET.has(where.scene)
            ? [where.scene] : Array.from(LOCAL_SCENE_SET);
          const ftKeyword = (parsedSearch && parsedSearch.changed && parsedSearch.corrected) ? parsedSearch.corrected : keyword;
          const otherSpec = {
            where: { status: 'active', catalogScope: 'city' },
            in: { scene: localScenes },
            // 布尔短语精确匹配关键词（标题/规格/品牌/平台/品类），不排序直接取样后由内存按相关度与城市距离排序
            search: { keyword: ftKeyword, fields: ['title', 'spec', 'brand', 'platform', 'category'], boolean: true },
            noOrder: true,
            limit: 240, offset: 0, skipCount: true,
            maxExecutionMs: 1200
          };
          if (where.platform) otherSpec.where.platform = where.platform;
          if (where.channelKey) otherSpec.where.channelKey = where.channelKey;
          if (where.category) otherSpec.where.category = where.category;
          if (policy.allowNoCouponProducts === false) otherSpec.range = { couponCents: { gt: 0 } };
          const ftRes = await ctx.store.query('products', otherSpec).catch(() => ({ items: [] }));
          const onlyConnected = policy.onlyConnectedPlatforms !== false;
          const baseCandidates = visibleOf((ftRes && ftRes.items) || []).filter(p => {
            if (!p || !LOCAL_SCENE_SET.has(String(p.scene || ''))) return false;
            if (p.recommendation) return false;
            if (onlyConnected && !channelKey && sellable.length && !sellable.includes(p.channelKey)) return false;
            return !!cityCatalog.normalizeCityInput(p.city || '');
          });
          const seenIds = new Set(visibleRaw.map(p => p && p.id).filter(Boolean));
          // 仅保留真实命中（排除错字/近似品牌的模糊噪音，如 茶颜悦色 不匹配 甲颜悦色）
          const matchedAll = rankByRelevance(baseCandidates, parsedSearch)
            .filter(p => p && !seenIds.has(p.id) && evaluateProduct(p, parsedSearch).tier >= 2);
          const sameExtra = [];
          const otherMatched = [];
          for (const p of matchedAll) {
            const pc = cityCatalog.normalizeCityInput(p.city || '');
            if (pc === cityKeyNorm) sameExtra.push(p);
            else otherMatched.push(p);
          }
          if (sameExtra.length) {
            // 全城全文检索补充到的同城命中仍属于同城结果，不标注外地
            const sameAdd = sameExtra.slice(0, 20);
            sameAdd.forEach(p => seenIds.add(p.id));
            visibleRaw = visibleRaw.concat(sameAdd);
          }
          const need = Math.min(30, Math.max(0, Math.max(pageSize, 20) - sameCityLocalCount - sameExtra.length));
          if (need > 0 && otherMatched.length) {
            const originMeta = MEITUAN_CITY_CATALOG[cityName] || city || {};
            const distOf = (pc) => {
              const meta = MEITUAN_CITY_CATALOG[pc] || cityCatalog.findCity(pc) || {};
              return cityDistanceKm(originMeta, meta);
            };
            const orderedOther = otherMatched
              .map((p, i) => ({ p, i, d: distOf(cityCatalog.normalizeCityInput(p.city || '')) }))
              .sort((a, b) => (a.d - b.d) || (a.i - b.i))
              .slice(0, need)
              .map(x => ({
                ...x.p,
                recommendation: { type: 'other_city', label: '其他城市', city: x.p.city || '' }
              }));
            visibleRaw = visibleRaw.concat(orderedOther);
          }
        }
      } catch (e) { /* 外地补充失败不影响同城同场景结果 */ }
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
      // 兜底推荐只取同城同场景候选（走 city+scope+scene 排序索引），再在内存按品类筛选；
      // 不再拼 LIKE '%品类词%' 扫全城跨场景商品（大词会几十秒，拖慢整个搜索接口）。
      const queryFallbackCity = async (cityNameForQuery, sceneName, searchTerm) => {
        if (!cityNameForQuery || !sceneName) return [];
        try {
          const spec = {
            where: { ...fallbackBaseWhere(), scene: sceneName, city: cityNameForQuery, catalogScope: 'city' },
            orderBy: 'sortWeight', orderDir: 'desc', limit: 180, offset: 0, skipCount: true,
            forceIndex: 'idx_products_status_city_scope_scene_sort'
          };
          if (!where.channelKey && policy.onlyConnectedPlatforms !== false && sellable.length) spec.in = { channelKey: sellable };
          if (policy.allowNoCouponProducts === false) spec.range = { couponCents: { gt: 0 } };
          const r = await ctx.store.query('products', spec);
          let items = (r && r.items) || [];
          if (searchTerm) {
            const t = String(searchTerm).toLowerCase();
            items = items.filter(p => [p.category, p.title, p.brand, p.storeName, p.spec]
              .filter(Boolean).join(' ').toLowerCase().includes(t));
          }
          return items;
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
    // 用户显式选择“距离最近”时才按纯距离排序；综合搜索不再被距离硬覆盖，
    // 改为在 searchProducts 里按“关键词相关度 + 个性化画像（含附近偏好）”统一排序
    if (keyword && coords && sort === 'distance') {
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
    // 同款选源强约束：渠道池当前最优渠道优先 → 用户到手价最低 → 同价券更高 → 直连 → 净佣金更高
    const poolWinners = await channelPool.getWinnerMap(ctx).catch(() => null);
    visibleRaw = channelPriority.selectBestOffers(visibleRaw, channels, { winnerFor: channelPool.makeWinnerFor(poolWinners) });
    // 未搜索且综合排序：本地生活按“附近 3 公里优先 + 中低价格带性价比”推荐；非本地场景仍按活动优先
    if (!keyword && (sort === 'default' || sort === 'recommend')) {
      const localScene = localRecommendSceneOf(where.scene, visibleRaw);
      if (localScene) visibleRaw = rankLocalRecommendProducts(visibleRaw, localScene);
      else visibleRaw = promotionPriority.sortByPromotion(visibleRaw);
    }
    // 同一「场景+平台」分组内把渠道池 winner 商品前移，保证搜索/列表首屏实际切换到最优渠道
    visibleRaw = channelPool.preferWinnerOrder(visibleRaw, poolWinners);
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
    return { total, page, pageSize, items, fuzzy: fuzzyUsed, recommendationFallback, fallback: recommendationMeta, livePending, city: cityName, nearby: nearby ? { gridKey: nearby.gridKey, radiusKm: nearby.radiusKm, areaId: nearby.areaId } : null, policy: { allowNoCouponProducts: policy.allowNoCouponProducts !== false, noCouponRebateEnabled: policy.noCouponRebateEnabled !== false }, ...(searchTimedOut ? { [NO_CACHE]: true } : {}) };
  }, { staleMs: 120000 });
}

// 小程序目录同步轻量模式（light=1）：只返回列表卡片需要的字段，并按场景/平台限额采样，
// 避免把全量商品（数千条、十几 MB）在冷启动时整包下发导致打开缓慢。
// 轻量目录各场景下发给小程序的配额：提升本地生活/酒店/门票供给量，同时控制单次全量同步体积（小程序本地缓存总上限 10MB）
// 轻量目录配额：控制单次全量同步体积与服务端内存占用（客户端首屏每页仅展示 20 个，翻页/搜索按需再取）
// 轻量目录配额按移动端首屏承载控制（完整包约 2~3MB → gzip 后更小）：900 团购覆盖各品类足够挑选，其它本地场景也保持充裕
const SYNC_LIGHT_QUOTA = { ec: 30, groupbuy: 130, waimai: 80, instant: 50, hotel: 60, ticket: 60, movie: 8, ride: 10, express: 4, software: 4, travel: 8 };
// 轻量目录各场景总条数硬上限：防止电商多平台叠加后单次下载膨胀到数 MB（弱网/审核环境阻塞登录）
const SYNC_LIGHT_SCENE_CAPS = { ec: 90, groupbuy: 130, waimai: 80, instant: 50, hotel: 60, ticket: 60, movie: 8, ride: 10, express: 4, software: 4, travel: 8 };
// 本地各场景取样上限：必须按场景分别查询，避免 (status,city,scope,scene,sortWeight) 索引首段被团购占满；
// 轻量模式进一步降低取样量，避免高并发同步时把大量商品对象常驻内存导致服务卡死
const SYNC_LOCAL_SCENE_LIMITS = { groupbuy: 2600, waimai: 2100, hotel: 1100, ticket: 1000, instant: 800 };
// 轻量目录取样上限贴近各场景配额（多取的部分会被 capLightProducts 丢弃），减少每次缓存重建回表读取的大 JSON 数量
const SYNC_LIGHT_LOCAL_LIMITS = { groupbuy: 200, waimai: 120, hotel: 90, ticket: 100, instant: 80 };
// 渐进加载：首屏 bootstrap 只取少量商品（约 100 个）快速返回先让用户看到内容，完整城市目录随后静默补齐
const SYNC_BOOTSTRAP_LOCAL_LIMITS = { groupbuy: 32, waimai: 24, hotel: 18, ticket: 18, instant: 16 };
const SYNC_BOOTSTRAP_QUOTA = { ec: 6, groupbuy: 24, waimai: 16, instant: 10, hotel: 12, ticket: 12, movie: 3, ride: 3, express: 1, software: 1, travel: 2 };
const SYNC_BOOTSTRAP_SCENE_CAPS = { ec: 18, groupbuy: 24, waimai: 16, instant: 10, hotel: 12, ticket: 12, movie: 3, ride: 3, express: 1, software: 1, travel: 2 };
// 首屏兜底目标：本地城市无货/少货时也从周边/同省/热门城市补到这个量，保证任何城市首页都填得满
const SYNC_BOOTSTRAP_TARGETS = { groupbuy: 24, waimai: 16, instant: 10, hotel: 12, ticket: 12 };
// 淘宝联盟直连精选：按消费词分散采样（内部选品用途，不对用户开放淘宝关键词搜索），保证首页/电商精选有真实可转链的直连商品
// 大体积目录快照独立小缓存：限制条目数，避免多城市/多渠道快照把进程内存撑爆
// 容量控制：单 worker 最多缓存 20 个城市原始快照（约 2MB/城）、4 份全国快照、60 份游客响应；
// 超过上限自动淘汰最久未用条目，避免高并发多城市访问把进程内存打满
// 同城外场景目录触发快同步的最低供给：达到该数量视为目录已可用，不再在用户请求路径重跑整城快同步
const SYNC_ON_DEMAND_MIN_CITY_COUNT = 400;
// 增量同步自愈游标：记录每个用户在当前城市/网格已补发的旧商品位置，避免残缺缓存的客户端永远缺商品
const healCursorMap = new Map();
const syncRawCache = new TtlCache({ maxEntries: 10 });
const syncNatCache = new TtlCache({ maxEntries: 4 });
// 游客响应单条约 2~3MB（2000+ 商品对象），限制 12 条，避免多城市并发把单 worker 内存顶到 PM2 360MB 上限被重启
const syncGuestCache = new TtlCache({ maxEntries: 12 });
const syncRawInflight = new Map();
const taobaoShowcaseCache = new TtlCache({ maxEntries: 2 });

async function getDirectTaobaoShowcase(ctx, sellable, maxCount) {
  if (sellable && sellable.length && !sellable.includes('taobao')) return [];
  const want = Math.max(200, Math.min(1400, Number(maxCount) || 1400));
  // 长 TTL + stale-while-revalidate：走「精选评分」生成列索引一次查出（0.2s 级），不再做 12 路全文检索
  return taobaoShowcaseCache.getOrSet(`taobao_direct_showcase:v4:${want}`, 600000, async () => {
    const res = await ctx.store.query('products', {
      where: { status: 'active', scene: 'ec' },
      range: { showcaseScore: { gt: 0 } },
      orderBy: 'showcaseScore', orderDir: 'desc', limit: want, offset: 0, skipCount: true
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
    for (let i = 0; out.length < want; i += 1) {
      let added = false;
      for (const g of groups) {
        const p = g[i];
        if (!p) continue;
        added = true;
        if (seen.has(p.id)) continue;
        seen.add(p.id);
        out.push(p);
        if (out.length >= want) break;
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
async function getLightBrandShowcase(ctx, sellable, cityName, maxPerBrand) {
  if (!cityName) return [];
  const perBrandCap = Math.max(1, Math.min(4, Number(maxPerBrand) || 4));
  let all = [];
  try {
    // 按场景分别取样：单次 city 全场景 LIMIT 会被团购占满，外卖/闪购品牌几乎取不到
    const perScene = [['waimai', 280], ['groupbuy', 360], ['instant', 180]];
    const lists = await Promise.all(perScene.map(([sc, lim]) => {
      const spec = {
        // 必须带 catalogScope='city'：索引顺序为 (status,city,catalogScope,scene,sortWeight)，缺省会退化为扫描整城全场景再排序
        where: { status: 'active', city: cityName, catalogScope: 'city', scene: sc },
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
    if (arr.length >= perBrandCap) continue;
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

// 大牌代表券全局兜底池：小城市/县级市本地品牌供给少时，从已预热城市复用“全国可用（20+城市/门店）”的大牌券，
// 保证任何城市首页大牌窗口都能快速出现；按品牌补齐缺失项，本地已有品牌优先保留本地门店券。
const globalBrandShowcaseCache = new TtlCache({ maxEntries: 4 });
async function getBrandShowcaseForCity(ctx, sellable, cityName, maxPerBrand) {
  const local = await getLightBrandShowcase(ctx, sellable, cityName, maxPerBrand).catch(() => []);
  const localBrandKeys = new Set(local.map(p => lightBigBrandOf(p)).filter(Boolean));
  if (localBrandKeys.size >= 14) return local;
  const key = `brand:${(sellable || []).join(',')}:${maxPerBrand}`;
  const globalPool = await globalBrandShowcaseCache.getOrSet(key, 10 * 60 * 1000, async () => {
    const byBrand = new Map();
    const hubs = ['南京市', '杭州市', '上海市', '北京市', '武汉市', '成都市'];
    for (const hub of hubs) {
      const items = await getLightBrandShowcase(ctx, sellable, hub, maxPerBrand).catch(() => []);
      for (const p of items) {
        const b = lightBigBrandOf(p);
        if (!b || byBrand.has(b)) continue;
        byBrand.set(b, p);
      }
      if (byBrand.size >= 26) break;
    }
    return Array.from(byBrand.values());
  }, { staleMs: 20 * 60 * 1000 }).catch(() => []);
  if (!globalPool || !globalPool.length) return local;
  const merged = [];
  const seenId = new Set();
  const haveBrand = new Set();
  for (const p of local) {
    if (!p || !p.id || seenId.has(p.id)) continue;
    seenId.add(p.id);
    const b = lightBigBrandOf(p);
    if (b) haveBrand.add(b);
    merged.push(p);
  }
  for (const p of globalPool) {
    if (!p || !p.id || seenId.has(p.id)) continue;
    const b = lightBigBrandOf(p);
    if (!b || haveBrand.has(b)) continue;
    haveBrand.add(b);
    seenId.add(p.id);
    merged.push({
      ...p,
      // 跨城复用的大牌券必须标记为全国通用推荐，避免客户端按本地城市过滤时丢弃
      recommendation: { type: 'nationwide_brand', label: '全国通用', city: p.city || '' }
    });
  }
  return merged;
}
function capLightProducts(list, quotaMap) {
  const quotas = quotaMap || SYNC_LIGHT_QUOTA;
  const counts = {};
  const brandCounts = {};
  const out = [];
  const rest = [];
  // 有真实距离的附近网格商品优先保留（按距离从近到远），确保确认定位后各功能首先展示定位附近商品
  const distOf = (p) => {
    if (!p || p.distanceKm === null || p.distanceKm === undefined) return null;
    const d = Number(p.distanceKm);
    return Number.isFinite(d) ? d : null;
  };
  const nearbyFirst = [];
  const others = [];
  for (const p of list || []) {
    if (!p) continue;
    if (distOf(p) !== null) nearbyFirst.push(p);
    else others.push(p);
  }
  nearbyFirst.sort((a, b) => distOf(a) - distOf(b));
  const ordered = nearbyFirst.concat(others);
  // 非首屏骨架的配额同样做品类均衡：先让单品类不超过该场景配额的 70%，避免“到餐”把 36% 的“到综（休闲玩乐）”挤掉，
  // 首页「休闲玩乐」等频道在 bootstrap / 轻量目录里也有足够商品
  const catBalanced = quotaMap === SYNC_BOOTSTRAP_QUOTA || quotaMap === SYNC_LIGHT_QUOTA;
  const catCounts = {};
  // 第一轮：本地生活全国可用大牌，每个品牌跨场景合计最多保留 4 个，保证首页大牌推荐品牌齐全且点进去有商品
  for (const p of ordered) {
    const scene = String(p.scene || '');
    if (SYNC_LIGHT_LOCAL_SCENES.has(scene)) {
      const b = lightBigBrandOf(p);
      if (b && lightNationwide(p)) {
        const key = scene + '|' + String(p.platform || '');
        const quota = Number(quotas[scene]) || SYNC_LIGHT_DEFAULT_QUOTA;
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
  // 第二轮：按场景/平台限额补齐其余商品（rest 仍保持附近商品在前）
  const got = new Set(out.map(p => p.id));
  if (catBalanced) {
    for (const p of rest) {
      if (!p || got.has(p.id)) continue;
      const scene = String(p.scene || '');
      const key = scene + '|' + String(p.platform || '');
      const quota = Number(quotas[scene]) || SYNC_LIGHT_DEFAULT_QUOTA;
      if ((counts[key] || 0) >= quota) continue;
      const ck = key + '|' + String(p.category || '');
      const cap = Math.max(4, Math.ceil(quota * 0.7));
      if ((catCounts[ck] || 0) >= cap) continue;
      counts[key] = (counts[key] || 0) + 1;
      catCounts[ck] = (catCounts[ck] || 0) + 1;
      got.add(p.id);
      out.push(p);
    }
  }
  for (const p of rest) {
    if (!p || got.has(p.id)) continue;
    const scene = String(p.scene || '');
    const key = scene + '|' + String(p.platform || '');
    const quota = Number(quotas[scene]) || SYNC_LIGHT_DEFAULT_QUOTA;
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
  'storeId', 'storeName', 'storeAddr', 'city', 'district', 'street', 'community', 'pkgSpec', 'hotelId', 'hotelName', 'roomId', 'roomName', 'roomSpec', 'spuKey',
  'groupbuy', 'validity', 'brand', 'rating', 'availablePoiNum', 'availablePoiCityNum', 'distanceKm', 'distanceText',
  'deliveryFeeCents', 'deliveryDuration', 'minOrderCents', 'pending', 'hasCoupon', 'linkMode', 'linkCapability',
  'actionType', 'actionLabel', 'capabilityLabel', 'price', 'origPrice', 'coupon', 'purchaseAvailable', 'purchaseNotice',
  'estimateBeans', 'estimateAmount', 'shareEstimateBeans', 'shareEstimateAmount', 'sharePreviewBeans', 'sharePreviewAmount',
  'shareOpened', 'rebateAvailable', 'updatedAt', 'promo', 'recommendation'
];
function slimSyncView(v) {
  const out = {};
  for (const k of SYNC_LIGHT_FIELDS) if (v[k] !== undefined) out[k] = v[k];
  return out;
}
/** 按场景总条数硬截断：保证轻量/首屏目录体积可控（保留原有排序，优先保留大牌/活动/附近商品） */
function trimLightItemsByScene(items, caps) {
  const counts = {};
  const out = [];
  for (const p of items || []) {
    if (!p) continue;
    const sc = String(p.scene || 'other');
    const cap = Number(caps[sc]) || 8;
    const n = counts[sc] || 0;
    if (n >= cap) continue;
    counts[sc] = n + 1;
    out.push(p);
  }
  return out;
}

// 每个城市各本地功能的最低商品供给目标：不足时从周边/同省/热门城市补齐，避免部分城市打开功能没商品
const REGIONAL_MIN_SUPPLY = { groupbuy: 150, waimai: 100, instant: 80, hotel: 80, ticket: 80 };
const REGIONAL_HUB_CITIES = [
  '北京市', '上海市', '广州市', '深圳市', '成都市', '杭州市', '南京市', '武汉市', '西安市', '重庆市', '苏州市',
  '天津市', '郑州市', '长沙市', '合肥市', '济南市', '青岛市', '昆明市', '沈阳市', '大连市', '厦门市', '福州市'
];
function cityDistanceKm(a, b) {
  if (!a || !b || !Number.isFinite(Number(a.lat)) || !Number.isFinite(Number(a.lng)) || !Number.isFinite(Number(b.lat)) || !Number.isFinite(Number(b.lng))) return 1e9;
  const toRad = v => v * Math.PI / 180;
  const dLat = toRad(Number(b.lat) - Number(a.lat));
  const dLng = toRad(Number(b.lng) - Number(a.lng));
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(Number(a.lat))) * Math.cos(toRad(Number(b.lat))) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s));
}
function regionalFallbackCities(city, cityName) {
  const out = [];
  const seen = new Set();
  const push = (v) => {
    const name = cityCatalog.normalizeCityInput(v);
    if (name && name !== cityName && !seen.has(name)) { seen.add(name); out.push(name); }
  };
  if (city) {
    try {
      cityCatalog.nearbyCities(city, { maxKm: 200, limit: 5 }).forEach(c => push(c && c.name));
    } catch (e) { /* ignore */ }
    const selfMeta = MEITUAN_CITY_CATALOG[city.name] || {};
    const province = city.province || selfMeta.province || '';
    if (province) {
      const same = Object.keys(MEITUAN_CITY_CATALOG)
        .filter(n => n !== city.name && (MEITUAN_CITY_CATALOG[n].province || '') === province)
        .sort((a, b) => cityDistanceKm(selfMeta, MEITUAN_CITY_CATALOG[a]) - cityDistanceKm(selfMeta, MEITUAN_CITY_CATALOG[b]));
      same.slice(0, 8).forEach(push);
    }
  }
  REGIONAL_HUB_CITIES.forEach(push);
  return out.slice(0, 30);
}
async function supplementRegionalSupply(ctx, city, cityName, items, opt = {}) {
  const base = items || [];
  const localCounts = {};
  for (const p of base) {
    if (!p || !LOCAL_SCENE_SET.has(p.scene) || p.recommendation) continue;
    if (!p.city || cityCatalog.normalizeCityInput(p.city) !== cityName) continue;
    localCounts[p.scene] = (localCounts[p.scene] || 0) + 1;
  }
  const minSupply = (opt && opt.minSupply) || REGIONAL_MIN_SUPPLY;
  const deficits = LOCAL_SCENES
    .map(sc => ({ sc, need: (minSupply[sc] || 0) - (localCounts[sc] || 0) }))
    .filter(x => x.need > 0);
  if (!deficits.length) return base;
  const candidates = regionalFallbackCities(city, cityName).slice(0, (opt && opt.maxCandidates) || 16);
  const seen = new Set(base.map(p => p && p.id).filter(Boolean));
  const extra = [];
  for (const { sc, need: initNeed } of deficits) {
    let need = initNeed;
    for (const fc of candidates) {
      if (need <= 0) break;
      const spec = {
        where: { status: 'active', city: fc, catalogScope: 'city', scene: sc },
        orderBy: 'sortWeight', orderDir: 'desc', limit: Math.min(need + 6, 120), offset: 0, skipCount: true,
        forceIndex: 'idx_products_status_city_scope_scene_sort'
      };
      if (opt.policy && opt.policy.onlyConnectedPlatforms !== false && opt.sellable && opt.sellable.length) {
        spec.in = { channelKey: opt.sellable };
      }
      if (opt.policy && opt.policy.allowNoCouponProducts === false) spec.range = { couponCents: { gt: 0 } };
      let r;
      try { r = await ctx.store.query('products', spec); } catch (e) { continue; }
      for (const p of (r && r.items) || []) {
        if (!p || seen.has(p.id) || p.status !== 'active' || p.synthetic) continue;
        if (p.channelKey && (isHiddenProduct(p) || !isPublicProductAllowed(p) || PUBLIC_BLOCKED_CHANNELS.has(p.channelKey))) continue;
        if (opt.sellable && opt.sellable.length && opt.policy && opt.policy.onlyConnectedPlatforms !== false && !opt.sellable.includes(p.channelKey)) continue;
        if (opt.policy && opt.policy.allowNoCouponProducts === false && !(Number(p.couponCents) > 0)) continue;
        if (!p.city || cityCatalog.normalizeCityInput(p.city) !== fc) continue;
        seen.add(p.id);
        extra.push({
          ...p,
          recommendation: { type: 'nearby_city', label: '周边城市推荐', city: p.city || fc }
        });
        need -= 1;
        if (need <= 0) break;
      }
    }
  }
  return extra.length ? base.concat(extra) : base;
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
  // 首屏快速目录：只取少量商品，先让首页/各功能秒开，随后客户端再静默拉取完整城市目录
  const bootstrap = query.bootstrap === '1' || query.bootstrap === 1 || query.bootstrap === true;
  // 仅拉当前定位网格的附近商品：同城切换小区/街道时客户端在已有城市目录上叠加附近数据，避免整城 5MB 重新下载
  const nearbyOnly = query.nearbyOnly === '1' || query.nearbyOnly === 1 || query.nearbyOnly === true;
  // 离线静态快照批量生成（scripts/buildStaticCatalog.js）专用只读模式：不触发同步、不读写进程内/Redis 目录缓存，
  // 避免 300 城连续生成把 API 进程缓存塞满触发 PM2 内存重启，进而截断在线用户请求
  const noSync = query.noSync === '1' || query.noSync === 1 || query.noSync === true;
  const localSceneLimits = bootstrap ? SYNC_BOOTSTRAP_LOCAL_LIMITS : (light ? SYNC_LIGHT_LOCAL_LIMITS : SYNC_LOCAL_SCENE_LIMITS);
  const capQuotaMap = bootstrap ? SYNC_BOOTSTRAP_QUOTA : SYNC_LIGHT_QUOTA;
  const serverTime = Date.now();
  const cityInput = query.city ? String(query.city).trim().slice(0, 30) : '';
  const inputCityName = cityCatalog.normalizeCityInput(cityInput);
  const coords = nearbyCatalog.normalizeCoords(query.lat, query.lng);
  // 县级市/未收录城市映射到就近可服务城市（义乌→金华、仙桃/潜江/天门→武汉），保证任意城市都有本地供给
  let resolvedCity = inputCityName ? cityCatalog.resolveServiceCity(inputCityName) : null;
  let city = resolvedCity && resolvedCity.city ? resolvedCity.city : null;
  let mappedFromInput = !!(resolvedCity && resolvedCity.mapped && inputCityName && city && city.name !== inputCityName);
  if (!city && coords) {
    try {
      city = nearbyCatalog.resolveCityByCoords(coords.lat, coords.lng);
      if (city) mappedFromInput = !!(inputCityName && city.name !== inputCityName);
    } catch (e) { city = null; }
  }
  // cityName：对用户展示/缓存作用域（保留用户所在城市）；queryCityName：实际查询与同步的服务城市
  const cityName = inputCityName || (city ? city.name : '');
  const queryCityName = city ? city.name : cityName;
  let nearby = null;
  let cityWarm = null;
  if (city) {
    // 已有同城目录立即返回（刷新放后台）；尚无同城数据时等首批当地商品落库（最多约 2.2 秒），
    // 反馈中带 citySyncing/localCityCount，客户端据此在后台自动增量刷新，做到边看边补齐
    // bootstrap 首屏不再等满 2.2 秒：最多等首批少量商品落库，其余批次由客户端后台增量补齐
    if (nearbyOnly) {
      // 附近叠加模式下不再重复触发整城快同步，只解析当前网格（后台按需同步附近）
      cityWarm = { count: 0, dataOk: true, syncing: false };
      if (coords) nearby = await resolveNearbyFast(ctx, city, query, { waitMs: 0 });
    } else {
      cityWarm = await warmCityCatalog(ctx, city, Object.assign({ noSync }, bootstrap ? { waitMs: 300 } : {}));
      // 附近首屏不再阻塞完整目录：最多等 0.6 秒，避免带坐标切换城市时全量同步被附近同步拖慢
      if (coords) nearby = await resolveNearbyFast(ctx, city, query, { waitMs: bootstrap ? 0 : 600 });
    }
  }
  const cityDataOk = !!(cityWarm && cityWarm.dataOk);
  const cityHasData = !!(cityWarm && Number(cityWarm.count) > 0);
  const citySyncingNow = !!(city && (cityCatalog.isCitySyncing(city.name) || !cityDataOk));
  // 只有“完全无本地数据、正在首轮快同步”时才用秒级短缓存挡风暴；已有目录的城市后台刷新期间照常使用分钟级缓存，避免每次请求都重查全城
  const cityColdSyncing = citySyncingNow && !cityHasData;
  const policy = await getProductPolicy(ctx.store);
  // 目录同步（全量 / 首屏 / 增量 / 附近 / 静态快照）统一按目录展示口径返回全量商品：
  // 推荐位价格门槛只用于首页推荐/搜索等场景，不能裁剪目录；否则登录用户冷启动回退实时同步时，
  // 本地生活商品会被裁掉（酒店 0、外卖 4、门票 11 等），用户端只看到几十个商品且无法继续加载。
  const viewPolicy = Object.assign({}, policy, { meituanPriceGuardEnabled: false });
  const channels = await cachedChannels(ctx);
  const sellable = sellableChannelKeys(channels);
  const clientVersion = Number(query.v) || 0;
  const since = Math.max(0, Number(query.since) || 0);
  // 老缓存（since 早于修复时间点）强制回一次全量，修复此前被价格门槛裁残的本地缓存
  const fullMode = !since || clientVersion !== SYNC_CATALOG_VERSION || since < SYNC_FORCE_FULL_BEFORE;
  const runtimeConfig = await clientRuntimeConfig(ctx);
  const clientConfigTag = runtimeConfig && runtimeConfig.updatedAt ? runtimeConfig.updatedAt : 'default';
  const baseView = {
    catalogVersion: SYNC_CATALOG_VERSION,
    mode: fullMode ? 'full' : 'delta',
    serverTime,
    city: cityName,
    serviceCity: queryCityName !== cityName ? queryCityName : '',
    citySyncing: citySyncingNow,
    cityReady: cityDataOk,
    nearby: nearby ? {
      gridKey: nearby.gridKey, radiusKm: nearby.radiusKm, areaId: nearby.areaId,
      ...(nearby.ready === null ? {} : { ready: !!nearby.ready })
    } : null,
    policy: {
      allowNoCouponProducts: policy.allowNoCouponProducts !== false,
      noCouponRebateEnabled: policy.noCouponRebateEnabled !== false
    },
    // 小程序运行配置随同步下发：新增/替换平台或调整场景可展示平台只改中台
    clientConfig: runtimeConfig
  };
  if (policy.onlyConnectedPlatforms !== false && sellable.length === 0) {
    return { ...baseView, total: 0, items: [], removedIds: [] };
  }
  const localLimit = bootstrap ? 500 : (light ? 2000 : 3200);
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
  const citySpec = (extraWhere) => baseSpec({ city: queryCityName, catalogScope: 'city', ...extraWhere });
  const nearbySpec = (extraWhere, limitOverride) => {
    const spec = baseSpec({ catalogScope: 'nearby', nearbyGrid: nearby.gridKey, ...extraWhere }, undefined, limitOverride);
    spec.range = {
      ...(spec.range || {}),
      // 使用 gte 0：避免门店距离恰为 0km（与用户同位置）时被过滤，附近商品彻底不可见；
      // 酒店住宿按 12 公里取数（与采集范围一致），其余场景仍按定位半径 + 网格缓冲
      distanceKm: { gte: 0, lte: Math.round(((extraWhere && extraWhere.scene === 'hotel') ? Math.max(nearby.radiusKm + NEARBY_QUERY_BUFFER_KM, 12) : (nearby.radiusKm + NEARBY_QUERY_BUFFER_KM)) * 100) / 100 }
    };
    // 附近网格按距离从近到远取数：避免按热度排序时团购占满 LIMIT，把外卖/闪购/酒店/门票附近商品挤掉
    spec.orderBy = 'distanceKm';
    spec.orderDir = 'asc';
    return spec;
  };
  // 附近叠加模式：只返回当前网格附近商品（轻量），客户端与已有城市目录合并
  if (nearbyOnly) {
    let nearbyItems = [];
    if (nearby) {
      try {
        const lists = await Promise.all(Array.from(LOCAL_SCENE_SET).map(sc =>
          ctx.store.query('products', nearbySpec({ scene: sc }, 90)).then(r => (r && r.items) || []).catch(() => [])
        ));
        const seenN = new Set();
        const mergedN = [];
        for (const l of lists) for (const p of l) {
          if (!p || seenN.has(p.id)) continue;
          seenN.add(p.id);
          mergedN.push(p);
        }
        const visibleN = mergedN.filter(p => p && !p.synthetic && !isHiddenProduct(p) && isPublicProductAllowed(p)
          && !PUBLIC_BLOCKED_CHANNELS.has(p.channelKey) && p.status === 'active');
        const poolWinnersN = await channelPool.getWinnerMap(ctx).catch(() => null);
        const pickedN = channelPool.preferWinnerOrder(
          channelPriority.selectBestOffers(visibleN, channels, { winnerFor: channelPool.makeWinnerFor(poolWinnersN) }),
          poolWinnersN
        );
        const configN = await getCommissionConfig(ctx.store);
        const enrichedN = user ? { ...user, teamActiveSelf: !!user.teamId } : null;
        const nowN = Date.now();
        nearbyItems = pickedN
          .map(p => userProductView(p, { user: enrichedN, config: configN, channels, policy: viewPolicy, nowMs: nowN }))
          .filter(v => !v.pending && v.price != null && v.recommendable !== false)
          .map(slimSyncView);
      } catch (e) { nearbyItems = []; }
    }
    return { ...baseView, mode: 'nearby', total: nearbyItems.length, items: nearbyItems, removedIds: [] };
  }
  const sellableTag = (sellable || []).join(',');
  // 原始商品查询缓存：小容量独立缓存 + 2 分钟新鲜期 + 5 分钟 stale-while-revalidate，切城市/首屏不再重复大查询
  const rawKey = `${sellableTag}|${policyFingerprint(policy)}|${queryCityName}|${nearby ? `${nearby.gridKey}:${nearby.radiusKm}` : 'city'}|${bootstrap ? 'boot' : (light ? 1 : 0)}`;
  const natKey = `${sellableTag}|${policyFingerprint(policy)}|${bootstrap ? 'boot' : (light ? 1 : 0)}`;
  // 多级缓存：L1 进程内 TtlCache（下方） + L2 Redis 共享缓存（跨 worker / 跨请求复用同城目录快照）
  const l2Cache = getSharedCache(ctx && ctx.config && ctx.config.redisUrl);
  const rawL2Key = `cps:sync:raw:v3:${SYNC_CATALOG_VERSION}:${rawKey}`;
  const rawL2TtlSec = bootstrap ? 120 : 180;
  const natL2Key = `cps:sync:nat:v3:${SYNC_CATALOG_VERSION}:${natKey}`;
  // 目录场景查询容错：数据库瞬时繁忙/锁冲突时重试一次并记录失败场景；
  // 任一关键场景最终失败则整包视为残缺，不写缓存也不下发给客户端，避免客户端把“缺场景目录”当全量缓存下来。
  const queryProductsSafe = async (spec, tag, failList) => {
    const bucket = failList || nationalFailedQueries;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const r = await ctx.store.query('products', spec);
        return (r && r.items) || [];
      } catch (e) {
        if (attempt === 0) {
          await new Promise((resolve) => setTimeout(resolve, 150));
          continue;
        }
        bucket.push(String(tag || 'query'));
        return [];
      }
    }
    return [];
  };
  const nationalFailedQueries = [];
  const fetchNational = async () => {
    // 全国场景分开取、电商按可售渠道分别取（强制走 scene+channelKey 索引），避免单渠道海量商品挤占其他场景或触发 filesort
    const ecChannels = (sellable && sellable.length ? sellable : ['taobao', 'jutuike', 'jd']).filter(k => k !== 'meituan');
    const tasks = [];
    for (const sc of NATIONAL_SCENES) {
      if (sc === 'ec') {
        for (const ck of ecChannels) {
          tasks.push(queryProductsSafe(baseSpec({ scene: 'ec', channelKey: ck }, undefined, bootstrap ? 24 : (light ? 70 : 700)), `national:ec:${ck}`, nationalFailedQueries));
        }
      } else {
        tasks.push(queryProductsSafe(baseSpec({ scene: sc }, undefined, bootstrap ? 12 : (light ? 140 : 400)), `national:${sc}`, nationalFailedQueries));
      }
    }
    const lists = await Promise.all(tasks);
    if (nationalFailedQueries.length) {
      console.error(JSON.stringify({ level: 'warn', tag: 'catalog_partial_national', city: queryCityName, failed: nationalFailedQueries.slice(0, 6) }));
      throw new Error('catalog_partial');
    }
    const out = [];
    for (const l of lists) for (const p of l) out.push(p);
    return out;
  };
  const computeRawData = async () => {
    const rawFailedQueries = [];
    const localPromise = (async () => {
      if (!queryCityName) return [];
      // 同城本地商品按场景分别取样：单次 city 全场景 LIMIT 会被团购（索引顺序在前）占满，
      // 导致酒店/景点/外卖/闪购在同步目录里数量骤减
      const fetchCityScenes = async () => {
        const limits = localSceneLimits;
        const tasks = Array.from(LOCAL_SCENE_SET).map(sc =>
          queryProductsSafe(baseSpec(
            { city: queryCityName, catalogScope: 'city', scene: sc }, undefined, limits[sc] || (bootstrap ? 40 : (light ? 160 : 400))
          ), `city:${sc}`, rawFailedQueries)
        );
        // 团购「到综」（KTV/足疗/游戏/美发等休闲玩乐）按权重排序通常排在到餐之后，头部取样容易全是餐饮：
        // 轻量/首屏目录额外按分类取一批到综，保证首页「休闲玩乐」首屏即有内容
        if (light || bootstrap) {
          tasks.push(queryProductsSafe(baseSpec(
            { city: queryCityName, catalogScope: 'city', scene: 'groupbuy', category: '到综' }, undefined, bootstrap ? 24 : 120
          ), 'city:groupbuy:到综', rawFailedQueries));
        }
        const lists = await Promise.all(tasks);
        const out = [];
        for (const l of lists) for (const p of l) out.push(p);
        return out;
      };
      // 附近网格同样按场景分别取样（每场景取最近商品）：避免团购占满单次 LIMIT，保证外卖/本地生活/酒店/闪购都有附近商品
      const fetchNearbyScenes = async () => {
        const limits = localSceneLimits;
        const tasks = Array.from(LOCAL_SCENE_SET).map(sc =>
          queryProductsSafe(nearbySpec({ scene: sc }, limits[sc] || (bootstrap ? 40 : (light ? 200 : 500))), `nearby:${sc}`, rawFailedQueries)
        );
        if (light || bootstrap) {
          tasks.push(queryProductsSafe(nearbySpec({ scene: 'groupbuy', category: '到综' }, bootstrap ? 16 : 60), 'nearby:groupbuy:到综', rawFailedQueries));
        }
        const lists = await Promise.all(tasks);
        const out = [];
        for (const l of lists) for (const p of l) out.push(p);
        return out;
      };
      if (!nearby) return fetchCityScenes();
      // 同城按场景取样 + 附近网格按场景取最近商品并行
      const [nItems, cItems] = await Promise.all([
        fetchNearbyScenes(),
        fetchCityScenes()
      ]);
      const nRes = { items: nItems };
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
    // 大牌窗口首屏即返回：bootstrap 也带每个品牌代表券；小城市/县级市不足时自动用全国可用大牌兜底
    const [l, bRaw] = await Promise.all([
      localPromise,
      light ? getBrandShowcaseForCity(ctx, sellable, queryCityName, bootstrap ? 2 : 4) : Promise.resolve([])
    ]);
    // 低供给城市补足：当前城市某功能商品不足时，从周边/同省/热门城市补齐并打上推荐标记
    const localWithSupply = await supplementRegionalSupply(ctx, city, queryCityName, l || [], {
      sellable, policy,
      minSupply: bootstrap ? SYNC_BOOTSTRAP_TARGETS : undefined,
      maxCandidates: bootstrap ? 12 : 24
    }).catch(() => l || []);
    // 县级市映射到就近服务城市：把该城市商品标记为“就近城市推荐”，客户端不会按本地城市名过滤掉
    const localFinal = mappedFromInput
      ? (localWithSupply || []).map((p) => {
        if (!p || p.recommendation) return p;
        const pc = cityCatalog.normalizeCityInput(p.city);
        if (pc && pc === queryCityName) {
          return { ...p, recommendation: { type: 'nearby_city', label: '就近城市推荐', city: queryCityName } };
        }
        return p;
      })
      : (localWithSupply || []);
    // 大牌券来自服务城市/其他城市时同样标“全国通用”，避免客户端按城市过滤；本地品牌券保持原样
    const brandFinal = (bRaw || []).map((p) => {
      if (!p) return p;
      const pc = cityCatalog.normalizeCityInput(p.city);
      if (pc && cityName && pc !== cityName && pc !== queryCityName) {
        return { ...p, recommendation: { type: 'nationwide_brand', label: '全国通用', city: p.city } };
      }
      if (pc && pc !== cityName) {
        return { ...p, recommendation: { type: 'nationwide_brand', label: '全国通用', city: p.city } };
      }
      return p;
    });
    const hasNearby = !!(nearby && localFinal.some(p => p && p.catalogScope === 'nearby' && p.nearbyGrid === nearby.gridKey));
    // 仅同城/全国关键场景查询失败才算残缺；附近网格查询失败只影响附近叠加，不阻塞整包
    const criticalFailed = rawFailedQueries.filter(t => !String(t).startsWith('nearby:'));
    return { local: localFinal, brand: brandFinal, hasNearby, partial: criticalFailed.length > 0, failedQueries: criticalFailed.slice(0, 6) };
  };
  const loadRawData = () => {
    // 城市目录仍在分批落库时做短缓存（约 1~2.5 秒）：既能挡住高频重试重复大查询，也不会挡住后续批次
    // 首轮快同步（无本地数据）时用 3.5~6 秒短缓存挡风暴；已有目录的城市缓存 1.5~5 分钟并支持 stale-while-revalidate，
    // 同步完成后会主动清缓存，所以不必让每个用户请求都重算全城商品视图
    const rawTtl = cityColdSyncing ? (bootstrap ? 3500 : 6000) : (bootstrap ? 90000 : 300000);
    const rawStale = cityColdSyncing ? 0 : (bootstrap ? 120000 : 300000);
    const loadL2AndCompute = async () => {
      if (!noSync && !cityColdSyncing && l2Cache) {
        const cached = await l2Cache.getJson(rawL2Key).catch(() => null);
        if (cached && cached.local && !cached.partial) return cached;
      }
      let val = await computeRawData();
      if (val && val.partial) {
        // 场景查询偶发失败（常见于后台整城同步写库与目录查询争抢）：稍等重算一次，绝不把残缺目录写进缓存
        await new Promise((resolve) => setTimeout(resolve, 400));
        const retryVal = await computeRawData();
        if (retryVal && !retryVal.partial && (retryVal.local || []).length >= (val.local || []).length) val = retryVal;
        else if (retryVal && (retryVal.local || []).length > (val.local || []).length) val = retryVal;
      }
      if (val && val.partial) {
        console.error(JSON.stringify({ level: 'warn', tag: 'catalog_partial_raw', city: queryCityName, failed: val.failedQueries || [] }));
        throw new Error('catalog_partial');
      }
      if (!noSync && !cityColdSyncing && l2Cache && val && (val.hasNearby || !nearby)) {
        l2Cache.setJson(rawL2Key, val, rawL2TtlSec).catch(() => {});
      }
      return val;
    };
    if (noSync) return loadL2AndCompute();
    if (!nearby) return syncRawCache.getOrSet(rawKey, rawTtl, loadL2AndCompute, { staleMs: rawStale });
    const hit = syncRawCache.get(rawKey);
    if (hit) return Promise.resolve(hit);
    if (!syncRawInflight.has(rawKey)) {
      const p = loadL2AndCompute().then((val) => {
        // 附近网格尚未落库时只缓存 1 秒，避免首次定位后的空附近快照挡住客户端 6 秒后的自动重试
        if (val.hasNearby) syncRawCache.set(rawKey, val, cityColdSyncing ? 400 : 120000, cityColdSyncing ? 0 : 180000);
        else syncRawCache.set(rawKey, val, 1000, 0);
        return val;
      }).finally(() => { syncRawInflight.delete(rawKey); });
      syncRawInflight.set(rawKey, p);
    }
    return syncRawInflight.get(rawKey);
  };
  const fetchNationalCached = async () => {
    if (!citySyncingNow && l2Cache) {
      const cached = await l2Cache.getJson(natL2Key).catch(() => null);
      if (Array.isArray(cached)) return cached;
    }
    const val = await fetchNational();
    if (!citySyncingNow && l2Cache && Array.isArray(val)) l2Cache.setJson(natL2Key, val, 120).catch(() => {});
    return val;
  };
  const buildSyncResult = async () => {
  // 小程序轻量目录不带淘宝直连精选（微信内需复制淘口令、转化路径长，且会额外增加约 500KB 下载量）；
  // 仅后台完整目录/管理端全量请求保留
  const directTaoPromise = (fullMode && !bootstrap && !light)
    ? getDirectTaobaoShowcase(ctx, sellable, 1200).catch(() => [])
    : Promise.resolve([]);
  const [rawData, natItems, directTaoItems] = await Promise.all([
    loadRawData(),
    // 全国通用场景跨城市复用，不随城市切换重复扫描
    syncNatCache.getOrSet(natKey, bootstrap ? 30000 : 180000, fetchNationalCached, { staleMs: bootstrap ? 60000 : 360000 }),
    directTaoPromise
  ]);
  const localItems = rawData.local;
  const natRes = { items: natItems };
  const brandItems = rawData.brand;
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
  const poolWinnersSync = await channelPool.getWinnerMap(ctx).catch(() => null);
  const promoOrderedBase = promotionPriority.sortByPromotion(
    channelPriority.selectBestOffers(visibleRawBase, channels, { winnerFor: channelPool.makeWinnerFor(poolWinnersSync) })
  );
  // 渠道池当前最优渠道的商品在「场景+平台」分组内优先进入各场景配额与首屏，其余渠道作为补充供给
  const promoOrdered = channelPool.preferWinnerOrder(promoOrderedBase, poolWinnersSync);
  const sourceRaw = (light || bootstrap) ? capLightProducts(promoOrdered, capQuotaMap) : promoOrdered;
  // 增量同步（delta）时大牌代表券始终随包下发：即使这些券本身没变更，也保证老缓存用户能立即补出首页大牌窗口
  const brandIdSet = new Set((brandItems || []).map(p => p && p.id).filter(Boolean));
  // 增量同步直接按 updatedAt 索引查真实变更（不受同城目录缓存影响）：
  // 附近网格/城市快同步边落库边被客户端增量拉走，新商品不再等目录缓存过期才可见
  let changedLocal = [];
  let removedIds = [];
  if (!fullMode && since > 0) {
    try {
      // 索引前缀都包含 status，查询必须带固定 status 才能走 (scope/city/grid, status, updatedAt) 范围扫描；
      // 不带 status 会退化为大范围 skip scan/超时，导致增量拿不到刚落库的附近/同城新商品。
      const changedBase = [];
      if (queryCityName) changedBase.push({ where: { city: queryCityName, catalogScope: 'city' }, forceIndex: 'idx_products_city_scope_updated' });
      if (nearby) changedBase.push({ where: { catalogScope: 'nearby', nearbyGrid: nearby.gridKey }, forceIndex: 'idx_products_scope_grid_updated' });
      const changedTasks = [];
      for (const base of changedBase) {
        changedTasks.push(ctx.store.query('products', {
          where: { ...base.where, status: 'active' }, range: { updatedAt: { gte: since } },
          orderBy: 'updatedAt', orderDir: 'desc', forceIndex: base.forceIndex,
          limit: 800, offset: 0, skipCount: true, maxExecutionMs: 1500
        }).catch(() => ({ items: [] })));
        for (const st of ['offline', 'deleted']) {
          changedTasks.push(ctx.store.query('products', {
            where: { ...base.where, status: st }, range: { updatedAt: { gte: since } },
            orderBy: 'updatedAt', orderDir: 'desc', forceIndex: base.forceIndex,
            limit: 200, offset: 0, skipCount: true, maxExecutionMs: 1200
          }).catch(() => ({ items: [] })));
        }
      }
      const lists = await Promise.all(changedTasks);
      const changedSeen = new Set();
      const flat = [];
      for (const r of lists) for (const p of (r && r.items) || []) {
        if (!p || changedSeen.has(p.id)) continue;
        changedSeen.add(p.id);
        flat.push(p);
      }
      changedLocal = flat.filter(p => p.status === 'active' && !p.synthetic && !isHiddenProduct(p) && isPublicProductAllowed(p) && !PUBLIC_BLOCKED_CHANNELS.has(p.channelKey));
      removedIds = flat.filter(p => p.status !== 'active' || p.synthetic || isHiddenProduct(p) || PUBLIC_BLOCKED_CHANNELS.has(p.channelKey)
        || (sellable.length && !sellable.includes(p.channelKey))).map(p => String(p.id));
      // 全国通用场景（电商/电影等）变更量小，直接复用 natItems 里更新的条目
      const natSeen = new Set(flat.map(p => p && p.id).filter(Boolean));
      for (const p of (natItems || [])) {
        if (!p || !p.id || natSeen.has(p.id)) continue;
        if (Number(p.updatedAt || 0) < since) continue;
        changedLocal.push(p);
      }
    } catch (e) { changedLocal = []; removedIds = []; }
  }
  const basePicked = fullMode
    ? sourceRaw
    : sourceRaw.filter(p => brandIdSet.has(p.id) || Number(p.updatedAt || 0) >= since);
  const basePickedIds = new Set(basePicked.map(p => p && p.id).filter(Boolean));
  const changedExtra = changedLocal.filter(p => p && p.id && !basePickedIds.has(p.id));
  const picked = changedExtra.length ? basePicked.concat(changedExtra) : basePicked;
  if (changedExtra.length) changedExtra.forEach(p => basePickedIds.add(p.id));
  // 增量自愈：客户端若曾缓存过残缺目录（旧版本或后台同步抖动时保存了不完整全量），单靠 updatedAt 增量永远补不回旧商品。
  // 每次 delta 额外附带一批轮转的旧商品（按场景轮询：酒店/景点/外卖/闪购/到店都有），客户端合并后本地缓存逐步补齐，无需改客户端。
  let healPicked = [];
  if (!fullMode && since > 0) {
    try {
      const pickedIds = new Set(picked.map(p => p && p.id).filter(Boolean));
      const sceneRank = { hotel: 0, ticket: 1, waimai: 2, instant: 3, groupbuy: 4, travel: 5 };
      const buckets = new Map();
      for (const p of sourceRaw) {
        if (!p || !p.id || pickedIds.has(p.id)) continue;
        const sc = String(p.scene || 'other');
        if (!buckets.has(sc)) buckets.set(sc, []);
        buckets.get(sc).push(p);
      }
      if (buckets.size) {
        const sceneOrder = Array.from(buckets.keys()).sort((a, b) => ((sceneRank[a] === undefined ? 9 : sceneRank[a]) - (sceneRank[b] === undefined ? 9 : sceneRank[b])));
        const healPool = [];
        let round = 0;
        let added = true;
        while (added) {
          added = false;
          for (const sc of sceneOrder) {
            const arr = buckets.get(sc);
            if (round < arr.length) { healPool.push(arr[round]); added = true; }
          }
          round += 1;
        }
        if (healPool.length) {
          const healTag = `${(user && user.id) || 'guest'}|${queryCityName}|${nearby ? nearby.gridKey : 'city'}`;
          const HEAL_BATCH = 180;
          // 多 worker 共享游标（Redis 不可用时退回进程内 Map），保证同一用户连续增量请求拿到不同批次的旧商品
          const healCursorKey = `cps:sync:heal:${healTag}`;
          let cursor = NaN;
          if (l2Cache) {
            const saved = await l2Cache.getJson(healCursorKey).catch(() => null);
            if (saved && Number.isFinite(Number(saved.cursor))) cursor = Number(saved.cursor);
          }
          if (!Number.isFinite(cursor)) cursor = Number(healCursorMap.get(healTag)) || 0;
          if (cursor < 0) cursor = 0;
          const start = cursor % healPool.length;
          healPicked = healPool.slice(start, start + HEAL_BATCH);
          if (healPicked.length < HEAL_BATCH) healPicked = healPicked.concat(healPool.slice(0, HEAL_BATCH - healPicked.length));
          const nextCursor = (start + HEAL_BATCH) % healPool.length;
          if (l2Cache) l2Cache.setJson(healCursorKey, { cursor: nextCursor, at: Date.now() }, 1800).catch(() => {});
          healCursorMap.set(healTag, nextCursor);
          if (healCursorMap.size > 5000) healCursorMap.clear();
        }
      }
    } catch (e) { healPicked = []; }
  }
  const pickedAll = healPicked.length ? picked.concat(healPicked) : picked;
  const config = await getCommissionConfig(ctx.store);
  const enrichedUser = user ? { ...user, teamActiveSelf: !!user.teamId } : null;
  const nowMs = Date.now();
  let items = pickedAll
    .map(p => userProductView(p, { user: enrichedUser, config, channels, policy: viewPolicy, nowMs }))
    .filter(v => !v.pending && v.price != null)
    // 价格治理：客户端目录（首页/场景/分组/猜你喜欢）默认不包含到手价不低于美团会员/神券基准价的美团系商品
    .filter(v => v.recommendable !== false);
  if (light) items = items.map(slimSyncView);
  if (light || bootstrap) items = trimLightItemsByScene(items, bootstrap ? SYNC_BOOTSTRAP_SCENE_CAPS : SYNC_LIGHT_SCENE_CAPS);
  const localCityCount = fullMode
    ? picked.filter(p => p && LOCAL_SCENE_SET.has(String(p.scene || '')) && cityCatalog.normalizeCityInput(p.city) === queryCityName).length
    : null;
  return {
    ...baseView,
    ...(bootstrap ? { mode: 'bootstrap' } : {}),
    total: fullMode ? items.length : sourceRaw.length,
    localCityCount,
    items,
    removedIds
  };
  };
  // 未登录用户的全量目录响应按城市缓存 25 秒（管理员改配置/商品时会清理 catalog:* 前缀），
  // 高并发下同一城市不必每个请求重复构造 1000+ 商品视图
  // 城市同步进行中也做短缓存：否则每个客户端重试都会重新构造 4000+ 商品视图，打满 CPU 拖慢所有请求；
  // 未同步完时只缓存 1.2~3 秒，既挡住风暴又能让客户端下一次静默重试看到新落库商品。
  const guestCacheable = fullMode && !user && light && !noSync && (!nearby || nearby.ready !== false);
  if (guestCacheable) {
    const guestKey = `catalog:sync:guest:v${SYNC_CATALOG_VERSION}:${bootstrap ? 'b' : 'l'}:${cityName}:${nearby ? `${nearby.gridKey}:${nearby.ready === true ? 1 : 0}` : 'city'}:${policyFingerprint(policy)}:${sellableTag}:cc${clientConfigTag}`;
    const guestTtl = cityColdSyncing ? (bootstrap ? 3500 : 6000) : (bootstrap ? 45000 : 90000);
    const guestStale = cityColdSyncing ? 0 : (bootstrap ? 90000 : 180000);
    return syncGuestCache.getOrSet(guestKey, guestTtl, buildSyncResult, { staleMs: guestStale });
  }
  return buildSyncResult();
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
    // 只能展示一家时：渠道池当前最优渠道优先 → 用户到手价 → 直连 → 同层净佣金最高，不做多平台并列比较
    const compareWinners = await channelPool.getWinnerMap(ctx).catch(() => null);
    const bestRaw = channelPriority.pickBestOffer(items, channels, channelPool.makeWinnerFor(compareWinners));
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
  const store = normFuzzyText([p.brand, p.storeName, p.shopName, p.hotelName, p.roomName].filter(Boolean).join(' '));
  const extra = normFuzzyText([p.spec, p.category, (p.tags || []).join(' '), p.platform].filter(Boolean).join(' '));
  f = { title, brand, store, extra };
  searchFieldCache.set(p, f);
  return f;
}
function isSubsequenceText(needle, text) {
  if (!needle) return true;
  if (!text || needle.length > text.length) return false;
  let j = 0;
  for (let i = 0; i < text.length && j < needle.length; i += 1) {
    if (text[i] === needle[j]) j += 1;
  }
  return j === needle.length;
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
  // 纠错容错收紧：2 字词不再做错字匹配（否则半个字不同也会被召回）；3 字以上要求足够相似度
  if (q.length < 3 || q.length > 6) return 0;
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
  if (best < (q.length <= 4 ? 0.7 : 0.65)) return 0;
  return Math.round((110 + best * 130) * 0.9);
}
function fuzzyScoreText(text, q) {
  return fuzzyTextScore(normFuzzyText(text), normFuzzyText(q));
}
/** 判断短主体词是否只出现在配件/周边/清洁类修饰词前（如 冰箱→冰箱贴/冰箱除臭剂/冰箱适用密封袋），用于降权 */
const ACCESSORY_SUFFIX_RE = /^(贴|套|袋|盒|架|膜|罩|垫|刷|夹|挂|扣|带|绳|灯|除|去|清|洗|味|臭|霉|菌|剂|液|粉|喷|布|纸|棉|铲|刀|槽|层|收纳|适用|专用|通用|配件|装饰|保护|防|盖|塞|伴侣|周边|壳|支架|充电|数据线|连接线|电源)/;
const ACCESSORY_BEFORE_RE = /(?:适用|专用|通用|用于|适配|兼容|搭配)$/;
const ACCESSORY_KW_END_RE = /(?:贴|套|袋|盒|架|膜|罩|垫|刷|夹|挂|扣|带|绳|灯|铲|刀|槽|壳|配件|周边)$/;
// 维修/加氟/回收/安装等本地服务类词：搜索实体品类词（冰箱/空调）时降权，避免维修服务排在实体商品前面
const SERVICE_WORD_RE = /维修|修理|加氟|加雪种|回收|安装|移机|清洗|上门|拆装|保养|检修|检测/;
function isAccessoryTitleMatch(q, title) {
  if (!q || q.length > 4 || ACCESSORY_KW_END_RE.test(q)) return false;
  const t = String(title || '');
  const idx = t.indexOf(q);
  if (idx < 0) return false;
  const after = t.slice(idx + q.length, idx + q.length + 3);
  const before = t.slice(Math.max(0, idx - 3), idx);
  if (ACCESSORY_SUFFIX_RE.test(after) || ACCESSORY_BEFORE_RE.test(before)) return true;
  if (!SERVICE_WORD_RE.test(q)) {
    const window = t.slice(Math.max(0, idx - 4), idx + q.length + 8);
    if (SERVICE_WORD_RE.test(window)) return true;
  }
  return false;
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
    else if (f.title.startsWith(q)) {
      if (isAccessoryTitleMatch(q, f.title)) { score = 340; kind = 'titleAccessory'; }
      else { score = 820; kind = 'titleStarts'; }
    }
    else if (f.title.includes(q)) {
      const idx = f.title.indexOf(q);
      // 配件/周边/清洁类词组降权：搜“冰箱”时“冰箱贴/冰箱除臭剂/冰箱适用密封袋”不应排在真正的冰箱前面
      if (isAccessoryTitleMatch(q, f.title)) {
        score = 330 - Math.min(60, idx * 2);
        kind = 'titleAccessory';
      } else {
        const endsWith = idx + q.length === f.title.length;
        score = 760 - Math.min(80, idx * 2) - Math.min(70, Math.max(0, f.title.length - q.length) * 2);
        if (endsWith) score += 70;
        kind = 'titleContains';
      }
    }
    else if (f.extra.includes(q)) { score = 460; kind = 'extra'; }
    else if (q.length >= 4 && isSubsequenceText(q, f.store)) {
      // 品牌 + 分店 / 商场组合词（王和李新街口 → 王和李·海鲜火锅大排档（新街口艾尚店））按字符顺序匹配门店名
      score = 700 - Math.min(60, Math.max(0, f.store.length - q.length));
      kind = 'storeSubseq';
    }
    else if (q.length >= 4 && isSubsequenceText(q, f.title)) {
      score = 600 - Math.min(60, Math.max(0, f.title.length - q.length));
      kind = 'titleSubseq';
    }
    else if (q.length >= 4 && isSubsequenceText(q, f.extra)) { score = 430; kind = 'extraSubseq'; }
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
        : r.kind === 'storeSubseq' ? 7 : r.kind === 'titleStarts' ? 6 : r.kind === 'titleSubseq' ? 5
          : r.kind === 'titleContains' ? 5 : r.kind === 'titleAccessory' ? 4
            : (r.kind === 'extra' || r.kind === 'extraSubseq') ? 3 : 1;
    if (t > tier) tier = t;
  }
  if (!matched) return { score: 0, matched: 0, allMatched: false, fuzzy: true, tier: 0 };
  const allMatched = matched === infos.length;
  let score = sum;
  if (!allMatched) {
    // 模糊/部分命中收紧：多词查询至少命中一半以上，只有两词且强命中品牌/门店/标题时才允许单词残差；
    // 命中过弱直接丢弃，避免“沾一点边”的模糊结果混入首屏。
    const strongSingle = matched === 1 && infos.length === 2 && tier >= 5;
    const minNeed = Math.ceil(infos.length * 0.5);
    if (matched < minNeed || (!strongSingle && matched < Math.ceil(infos.length * 0.6))) {
      return { score: 0, matched, allMatched: false, fuzzy: true, tier: 0 };
    }
    score = Math.round(sum * 0.42 * (matched / infos.length));
    tier = Math.min(tier, 2);
    if (score < 120) return { score: 0, matched, allMatched: false, fuzzy: true, tier: 0 };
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

/** 把实时检索到的同城门店套餐转成用户视图（与本地列表同一套渠道/政策/预估返豆口径） */
async function buildLiveStoreViews(ctx, user, products, query = {}) {
  const policy = await getProductPolicy(ctx.store);
  const channels = await cachedChannels(ctx);
  const sellable = sellableChannelKeys(channels);
  const config = await getCommissionConfig(ctx.store);
  const enrichedUser = user ? { ...user, teamActiveSelf: !!user.teamId } : null;
  const nowMs = Date.now();
  const platFilter = String(query.platform || '').trim();
  const sceneFilterRaw = String(query.scene || '').trim();
  const sceneFilter = (sceneFilterRaw === 'all' || sceneFilterRaw === '全部') ? '' : sceneFilterRaw;
  const kwForStore = query.keyword || query.q || '';
  const minC = Number(query.priceMin) > 0 ? Math.round(Number(query.priceMin) * 100) : null;
  const maxC = Number(query.priceMax) > 0 ? Math.round(Number(query.priceMax) * 100) : null;
  const views = (Array.isArray(products) ? products : [])
    .filter(p => p && p.status === 'active' && !p.synthetic && !isHiddenProduct(p) && isPublicProductAllowed(p) && !PUBLIC_BLOCKED_CHANNELS.has(p.channelKey))
    .filter(p => !(policy.onlyConnectedPlatforms !== false && sellable.length && !sellable.includes(p.channelKey)))
    // 门店名命中时不受当前分类限制（十足便利店/好想来属于闪购零售，在团购 tab 也要能搜到）
    .filter(p => !sceneFilter || !p.scene || p.scene === sceneFilter || storeIndex.storeKeywordHit(p, kwForStore))
    .map(p => userProductView(p, { user: enrichedUser, config, channels, policy, nowMs }))
    .filter(v => !v.pending && v.price != null)
    .filter(v => !platFilter || v.platform === platFilter)
    .filter((v) => {
      const pc = Math.round(Number(v.price) * 100);
      if (!Number.isFinite(pc)) return true;
      if (minC !== null && pc < minC) return false;
      if (maxC !== null && pc > maxC) return false;
      return true;
    });
  return { views, policy };
}

/** Promise 竞速并清理定时器，避免慢查询（长尾关键词）拖住门店实时检索结果返回 */
function raceWithTimeout(promise, ms) {
  let timer = null;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve({ timeout: true }), Math.max(0, ms)); });
  return Promise.race([
    Promise.resolve(promise).then(v => ({ v }), () => ({ v: null })),
    timeout
  ]).finally(() => { if (timer) clearTimeout(timer); });
}

const SEARCH_LIVE_WAIT_MS = 3500;
const SEARCH_LOCAL_GRACE_MS = 1200;

/** 组合关键词（品牌 + 门店/商场，如 王和李环宇城）拆出主体词，用于上游整词无结果时回退检索 */
function pickCompositeBaseKeywords(kw, localRes) {
  const raw = String(kw || '').trim();
  const kwCompact = storeIndex.compactKw(raw);
  if (!raw || kwCompact.length < 4) return [];
  const out = [];
  const add = (s) => {
    const c = storeIndex.compactKw(s);
    if (c.length >= 2 && c.length < kwCompact.length && kwCompact.startsWith(c) && !out.includes(c)) out.push(c);
  };
  const parts = raw.split(/\s+/).filter(Boolean);
  if (parts.length > 1) add(parts[0]);
  const localItems = localRes && Array.isArray(localRes.items) ? localRes.items : [];
  for (const p of localItems.slice(0, 40)) {
    if (!p) continue;
    add(p.brand);
    add(p.storeName);
    add(p.hotelName);
    for (const name of [p.storeName, p.shopName, p.hotelName]) {
      const core = storeIndex.coreStoreName(name || '');
      if (core && core !== name) add(core);
    }
  }
  if (!out.length) {
    // 本地未命中主体词时按常见品牌长度回退尝试（先 4 字再 3 字）
    if (kwCompact.length >= 5) add(kwCompact.slice(0, 4));
    add(kwCompact.slice(0, 3));
  }
  return out.sort((a, b) => b.length - a.length).slice(0, 3);
}

async function searchProducts(ctx, user, query = {}) {
  const kw = String(query.q || query.keyword || '').trim();
  if (!kw) throw badRequest('请输入搜索关键词');
  if (kw.length > 60) throw badRequest('关键词过长');
  const sort = query.sort || 'relevance';
  const sceneRaw = String(query.scene || '').trim();
  // scene=all / 空：跨场景门店搜索（不再锁死默认团购）
  const sceneKey = (sceneRaw === 'all' || sceneRaw === '全部') ? '' : sceneRaw;
  const pageNum = Math.max(1, Number(query.page) || 1);
  const skipLive = query.skipLiveSearch === true || query.skipLiveSearch === '1';
  const pageSize = Math.min(200, Math.max(1, Number(query.pageSize) || 20));
  // 门店/套餐实时搜索：先启动同城实时检索（listProductsPublic 复用同一 inflight，不重复请求上游），
  // 与本地库检索并行；实时结果先到且本地库慢查询超时，则先返回门店套餐，本地结果后台落缓存供下次刷新。
  const cityInput = String(query.city || '').trim().slice(0, 30);
  const cityObj = (sceneKey !== 'ec' && pageNum === 1 && kw.length <= 30 && !skipLive && cityInput)
    ? ((cityCatalog.resolveServiceCity(cityInput) || {}).city || null) : null;
  const livePromise = cityObj
    ? cityCatalog.searchCityLive(ctx, cityObj, kw, {
      lat: query.lat, lng: query.lng, scene: sceneKey, fetchImpl: query.__fetchImpl
    }).catch(() => null)
    : null;
  // 门店索引检索与本地/实时搜索并行：用于验证“搜索过的门店已沉淀到本地门店索引”
  const storeTablePromise = (cityObj && kw.length >= 2)
    ? storeIndex.searchStores(ctx, cityObj.name, kw, 20).catch(() => [])
    : Promise.resolve([]);
  const liveQuery = { ...query, scene: sceneKey, keyword: kw };
  // 实时门店检索由 searchProducts 统一负责（上面已启动 livePromise），列表内部不再重复等待同城实时检索预算
  const localPromise = listProductsPublic(ctx, user, { ...query, scene: sceneKey, keyword: kw, sort, pageSize, skipCityLive: true });
  let res = null;
  let live = null;
  let liveViews = [];
  let livePolicy = null;
  let localPending = false;
  let livePending = false;
  if (livePromise) {
    // 先等本地索引候选检索（通常 0.3~1.5 秒）；本地已有精确命中时只给上游实时检索一个短暂窗口，
    // 上游未返回则先返回本地结果并标记 livePending，由客户端稍后静默刷新补全实时门店套餐。
    const localOut = await raceWithTimeout(localPromise, 3600);
    if (localOut && !localOut.timeout && localOut.v) res = localOut.v;
    // 本地库偶发慢查询（大城市冷查询/数据库 IO 抖动）时再多等一段宽限，避免本地真实商品（如冰箱）
    // 被实时门店的维修/代金券结果整页替换（此前 2.6 秒超时会导致北京/成都只剩 40 条美团维修服务）
    if (!res) {
      const lateLocal = await raceWithTimeout(localPromise, 2600);
      if (lateLocal && !lateLocal.timeout && lateLocal.v) res = lateLocal.v;
    }
    // 只有“完整关键词”命中本地商品才算精确命中（避免只命中“十足”子串的噪音压缩实时门店等待窗口）
    const kwCompact = storeIndex.compactKw(kw);
    const localExact = !!(res && res.recommendationFallback !== true && Array.isArray(res.items)
      && res.items.some(p => p && !p.recommendation && storeIndex.compactKw(
        [p.title, p.storeName, p.brand, p.spec].filter(Boolean).join(' ')
      ).includes(kwCompact)));
    const localEnough = !!(res && localExact && (Number(res.total) || 0) >= pageSize * 2);
    const liveOut = await raceWithTimeout(livePromise, res ? (localExact ? (localEnough ? 350 : 900) : 1600) : 1800);
    live = liveOut && liveOut.v ? liveOut.v : null;
    const liveSettled = !!(liveOut && !liveOut.timeout);
    if (live && Array.isArray(live.items) && live.items.length) {
      const built = await buildLiveStoreViews(ctx, user, live.items, liveQuery);
      liveViews = built.views;
      livePolicy = built.policy;
    }
    // 组合词（品牌 + 商场/分店）上游整词无结果：用主体词重新检索，再按完整组合词在本地过滤（如 王和李环宇城 → 王和李…环宇城店）
    if (!liveViews.length && cityObj && kw.length >= 4) {
      const baseList = pickCompositeBaseKeywords(kw, res);
      for (const base of baseList) {
        const fbOut = await raceWithTimeout(cityCatalog.searchCityLive(ctx, cityObj, base, {
          lat: query.lat, lng: query.lng, scene: sceneKey, fetchImpl: query.__fetchImpl
        }).catch(() => null), 1600);
        const fb = fbOut && fbOut.v ? fbOut.v : null;
        if (!fb || !Array.isArray(fb.items) || !fb.items.length) continue;
        const matched = fb.items.filter(p => p && storeIndex.storeKeywordHit(p, kw));
        if (!matched.length) continue;
        const built = await buildLiveStoreViews(ctx, user, matched, liveQuery);
        if (built.views.length) {
          live = Object.assign({}, fb, { items: matched });
          liveViews = built.views;
          livePolicy = built.policy;
          break;
        }
      }
    }
    if (!res) {
      if (liveViews.length) {
        localPending = true;
        res = {
          total: liveViews.length, page: pageNum, pageSize, items: liveViews,
          fuzzy: false, recommendationFallback: false, fallback: null, livePending: false,
          city: cityObj.name,
          nearby: null,
          policy: {
            allowNoCouponProducts: livePolicy.allowNoCouponProducts !== false,
            noCouponRebateEnabled: livePolicy.noCouponRebateEnabled !== false
          }
        };
      } else {
        res = {
          total: 0, page: pageNum, pageSize, items: [],
          fuzzy: false, recommendationFallback: false, fallback: null,
          city: cityObj.name, nearby: null,
          policy: { allowNoCouponProducts: true, noCouponRebateEnabled: true }
        };
      }
    }
    if (!liveViews.length && !liveSettled) livePending = true;
  } else {
    res = await localPromise;
    // 未显式传城市但通过定位解析出城市：仍补充同城实时门店检索（等待预算内完成）
    const resolvedCity = String((res && res.city) || '').trim();
    const lateCity = (sceneKey !== 'ec' && pageNum === 1 && kw.length <= 30 && !skipLive && resolvedCity)
      ? ((cityCatalog.resolveServiceCity(resolvedCity) || {}).city || null) : null;
    if (lateCity) {
      const lateOut = await raceWithTimeout(cityCatalog.searchCityLive(ctx, lateCity, kw, {
        lat: query.lat, lng: query.lng, scene: sceneKey, fetchImpl: query.__fetchImpl
      }).catch(() => null), 2500);
      live = lateOut && lateOut.v ? lateOut.v : null;
      if (live && Array.isArray(live.items) && live.items.length) {
        const built = await buildLiveStoreViews(ctx, user, live.items, liveQuery);
        liveViews = built.views;
        livePolicy = built.policy;
        livePromise = Promise.resolve(live);
      }
    }
  }
  let storeGroups = [];
  let liveSearch = { attempted: !!livePromise };
  if (livePromise) {
    liveSearch = {
      attempted: true,
      ok: !!(live && live.ok),
      source: (live && live.cached) ? 'cache' : 'live',
      reason: (live && live.reason) || '',
      count: 0
    };
    try {
      if (liveViews.length) {
        const localItems = currentLocalItems(res);
        if (localPending) {
          // 本地库慢查询超时：本轮直接返回门店套餐视图
          res.items = liveViews;
          res.total = liveViews.length;
          liveSearch.count = liveViews.length;
        } else {
          const seen = new Set(localItems.map(x => x && x.id));
          // 实时门店结果过滤维修/加氟/回收等与实体商品无关的服务项（搜索“冰箱/空调”时不混入上门维修服务）
          const mergedLive = liveViews.filter(v => !seen.has(v.id)
            && !(v && !v.recommendation && isAccessoryTitleMatch(kw, v.title || '')));
          liveSearch.count = mergedLive.length;
          if (mergedLive.length) {
            // 实时搜到的同城门店套餐与本地库结果合并（本地结果保留原分页总量；排序统一交给下方相关度排序，
            // 避免“冰箱贴/代金券”等实时门店结果把真正的冰箱商品挤到后面）
            // 本地结果中保留“同城结果 + 同城不足时补充的外地命中商品”，避免实时门店结果把外地补充整段丢掉
            const exactLocal = localItems.filter(v => v && (!v.recommendation || v.recommendation.type === 'other_city'));
            const baseTotal = Number(res.total) || exactLocal.length;
            res.items = exactLocal.concat(mergedLive);
            // 本地分页总量保持一致（实时门店套餐只是首屏补充展示，不改变本地分页总数）
            res.total = exactLocal.length ? Math.max(baseTotal, exactLocal.length) : mergedLive.length;
            res.recommendationFallback = false;
            res.fallback = null;
            res.fuzzy = false;
          }
        }
        if (Array.isArray(res.items) && res.items.length) storeGroups = liveStoreSearch.buildStoreGroups(res.items);
      } else if (res && Array.isArray(res.items) && res.items.length && !res.recommendationFallback) {
        storeGroups = liveStoreSearch.buildStoreGroups(res.items);
      }
    } catch (e) {
      liveSearch = { attempted: true, ok: false, reason: (e && e.message) || 'LIVE_SEARCH_ERROR', count: 0 };
    }
  }
  if (localPending) res.localPending = true;
  // 实时检索已合并则清除 livePending；未合并且上游仍在检索时置为 true，触发客户端稍后静默刷新补全
  if (liveViews.length) res.livePending = false;
  else if (livePending) res.livePending = true;

  // ===== 门店名优先 & 搜索即入门店索引 =====
  // 搜“十足便利店/好想来/某单店名”时：只要命中门店名/品牌，就只保留该门店的套餐，
  // 过滤“湘味十足”“好想来甄选（其他店）”等标题沾边噪音；本地/实时都没命中时清空噪音等待实时门店结果。
  const storeTableHits = await storeTablePromise;
  let storeFocus = false;
  let storeIndexUpserted = 0;
  try {
    if (res && Array.isArray(res.items)) {
      const storeLike = storeIndex.shouldFocusStore(kw);
      const realItems = res.items.filter(v => v && !v.recommendation);
      const otherCityItems = res.items.filter(v => v && v.recommendation && v.recommendation.type === 'other_city');
      if (storeLike) {
        const hits = realItems.filter(v => storeIndex.storeKeywordHit(v, kw));
        if (hits.length) {
          res.items = hits.concat(otherCityItems);
          res.total = res.items.length;
          res.fuzzy = false;
          res.recommendationFallback = false;
          res.fallback = null;
          storeFocus = true;
        } else if (realItems.length && !res.recommendationFallback) {
          // 只有标题子串沾边、没有真实门店命中：不展示同城噪音；若同城数量少已补充到外地真实命中则保留外地结果
          res.items = otherCityItems;
          res.total = res.items.length;
          storeFocus = true;
        }
      }
      if (res.items.length) {
        storeGroups = liveStoreSearch.buildStoreGroups(res.items);
        if (storeFocus) {
          const ownItems = res.items.filter(v => !(v && v.recommendation && v.recommendation.type === 'other_city'));
          const storeCity = (cityObj && cityObj.name) || res.city || cityInput || '';
          if (ownItems.length) {
            try { storeIndexUpserted = await storeIndex.upsertFromProducts(ctx, storeCity, ownItems, 'search'); } catch (e) { storeIndexUpserted = 0; }
          }
        }
      } else {
        storeGroups = [];
      }
    }
  } catch (e) { /* 门店优先过滤失败时保持原结果 */ }

  // 搜索结果排序：综合排序（relevance）先按“关键词匹配度分档”排（无画像也生效，实体商品优先于配件/周边/券），
  // 有用户画像时再叠加个性化加分；确保搜“冰箱”时真正的冰箱排在冰箱贴/除臭剂/适用密封袋前面
  try {
    const profile = searchPersonalize.parseProfile(query.profile);
    if (sort === 'relevance' && res && Array.isArray(res.items) && res.items.length > 1 && !res.recommendationFallback) {
      res.items = personalizeSearchViews(res.items, parseSearchQuery(kw), profile, {
        currentKw: kw, nowMs: Date.now(),
        currentCity: cityObj && cityObj.name || res.city || cityInput || '',
        radiusKm: (res.nearby && Number(res.nearby.radiusKm)) || 0
      });
      // 本地/电商结果充足时首屏严格按 pageSize 返回，避免把补充的实时门店结果全部堆在第一页
      if (pageNum === 1 && !storeFocus && Number(res.total) >= pageSize * 2 && res.items.length > pageSize) {
        res.items = res.items.slice(0, pageSize);
      }
      if (res.items.some(p => p && !p.recommendation)) storeGroups = liveStoreSearch.buildStoreGroups(res.items);
    }
  } catch (e) { /* 画像解析失败时保持基础排序 */ }
  return {
    keyword: kw, ...res, storeGroups, liveSearch,
    storeIndex: {
      tableMatches: Array.isArray(storeTableHits) ? storeTableHits.length : 0,
      focused: storeFocus,
      upserted: storeIndexUpserted
    }
  };
}

function currentLocalItems(res) {
  return (res && Array.isArray(res.items)) ? res.items : [];
}

/**
 * 搜索结果个性化排序：相关度分档（精确实体 > 标题包含/同义词 > 模糊容错）→ 档内按“相关度 + 画像加分”排序。
 * 画像加分最高 100（折算 0.6 即最多 +60 分），不会让弱相关商品压过强匹配，但能让相关度相近时
 * 用户更可能下单（历史下单品类、价格带、时段、附近、活动、返利更高）的商品排前。
 */
function personalizeSearchViews(items, parsedSearch, profile, opts = {}) {
  if (!Array.isArray(items) || items.length < 2) return items;
  const nowMs = opts.nowMs || Date.now();
  const currentKw = opts.currentKw || '';
  const currentCityNorm = opts.currentCity ? cityCatalog.normalizeCityInput(opts.currentCity) : '';
  const rows = items.map((p, i) => {
    const rel = evaluateProduct(p, parsedSearch);
    const bonus = profile ? searchPersonalize.bonus(p, profile, { nowMs, currentKw, radiusKm: opts.radiusKm }) : 0;
    const bucket = rel.tier >= 5 ? 2 : (rel.tier >= 3 ? 1 : 0);
    // 本地生活商品：同城永远优先于外地补充结果，费用/相关度只在同城分组内排序
    const otherCity = !!(p && LOCAL_SCENE_SET.has(String(p.scene || '')) && (
      (p.recommendation && p.recommendation.type === 'other_city')
      || (currentCityNorm && p.city && cityCatalog.normalizeCityInput(p.city) !== currentCityNorm)
    ));
    return { p, i, bucket, otherCity: otherCity ? 1 : 0, rel: rel.score, bonus, adjusted: rel.score + bonus * 0.6 };
  });
  rows.sort((a, b) => (a.otherCity - b.otherCity)
    || (b.bucket - a.bucket)
    || (b.adjusted - a.adjusted)
    || (b.rel - a.rel)
    || (b.bonus - a.bonus)
    || (a.i - b.i));
  return rows.map(x => x.p);
}


async function getHomeCatalog(ctx, user, query = {}) {
  const userCtx = userCacheTag(user);
  const policy = await getProductPolicy(ctx.store);
  const cityInput = query && query.city ? String(query.city).trim().slice(0, 30) : '';
  const coords = nearbyCatalog.normalizeCoords(query.lat, query.lng);
  let city = cityInput ? (cityCatalog.resolveServiceCity(cityInput) || {}).city || null : null;
  if (!city && coords) {
    try { city = nearbyCatalog.resolveCityByCoords(coords.lat, coords.lng); } catch (e) { city = null; }
  }
  const cityName = city ? city.name : cityCatalog.normalizeCityInput(cityInput);
  let nearbyTag = '';
  if (city) {
    // 首页接口只等极短时间（300ms），有数据立即返回，剩余城市同步在后台继续
    await warmCityCatalog(ctx, city, { waitMs: 300 });
    if (coords) {
      const nb = await resolveNearbyFast(ctx, city, query);
      if (nb) nearbyTag = `${nb.gridKey}:${nb.radiusKm}`;
    }
  }
  const runtimeConfig = await clientRuntimeConfig(ctx);
  const clientConfigTag = runtimeConfig && runtimeConfig.updatedAt ? runtimeConfig.updatedAt : 'default';
  return ctx.cache.getOrSet(`catalog:home:${userCtx}:${policyFingerprint(policy)}:${cityName}:${nearbyTag}:cc${clientConfigTag}`, 30000, async () => {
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
    // 首页坑位也执行同款选源：渠道池当前最优渠道优先 → 用户到手价最低 → 直连 → 净佣金最高；同款选源后按活动优先排序，并前移 winner 渠道商品
    const homeWinners = await channelPool.getWinnerMap(ctx).catch(() => null);
    const homeOrdered = promotionPriority.sortByPromotion(channelPriority.selectBestOffers(pickedRaw, channels, { winnerFor: channelPool.makeWinnerFor(homeWinners) }));
    for (const p of channelPool.preferWinnerOrder(homeOrdered, homeWinners)) {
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
    // 首页兜底无论坑位有没有配置都补充大牌代表券：即使客户端目录同步失败/超时，首页大牌与外卖也不会整块空白
    try {
      const sellableKeys = sellableChannelKeys(channels);
      const brandItems = await getBrandShowcaseForCity(ctx, sellableKeys, cityName, 2);
      const seenBrandIds = new Set(products.map(x => x.id));
      const brandViews = [];
      for (const bp of (brandItems || [])) {
        if (!bp || seenBrandIds.has(bp.id)) continue;
        const view = userProductView(bp, { user: enrichedUser, config, channels, policy, nowMs: Date.now() });
        if (view && !view.pending && view.price != null && view.recommendable !== false) {
          seenBrandIds.add(bp.id);
          brandViews.push(view);
          if (brandViews.length >= 12) break;
        }
      }
      if (brandViews.length) products.unshift(...brandViews);
    } catch (e) { /* 大牌兜底失败不影响首页主流程 */ }
    const rawActivities = await listActivities(ctx, { publicOnly: true });
    // 会员卡券：上游存在多个同名同平台的「会员卡券活动」，只保留一个卡片
    const softwareActSeen = new Set();
    const activities = rawActivities.filter(a => {
      if (!a || a.scene !== 'software') return true;
      const k = `${a.title || ''}|${a.platform || ''}`;
      if (softwareActSeen.has(k)) return false;
      softwareActSeen.add(k);
      return true;
    });
    return {
      products,
      activities: activities.map(a => ({
        id: a.id, title: a.title, scene: a.scene, faceValue: a.faceValue, rules: a.rules, startAt: a.startAt, endAt: a.endAt,
        image: a.image || '', platform: a.platform || '', category: a.category || '', type: a.type || 'coupon',
        highValue: !!a.highValue, rewardLabel: a.rewardLabel || '',
        benefitGroup: a.benefitGroup || '', benefitGroupName: a.benefitGroupName || '',
        displayPlatform: a.displayPlatform || a.platform || '', visible: a.visible !== false
      })),
      // 场景领券入口由服务端计算下发，换活动/改文案不需要小程序发版
      activityEntries: activityEntries.buildActivityEntries(activities),
      clientConfig: runtimeConfig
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
  let altItemId = null;
  if (platformKey === 'taobao') {
    itemId = pick(/[?&](?:id|item_id|itemId)=(\d{5,})/i) || pick(/\/item\/(\d{5,})/i) || pick(/\/product\/(\d{5,})/i);
    token = pick(/[￥¥$€₤₳]([A-Za-z0-9_-]{6,})[￥¥$€₤₳]/) || pick(/[\(（]([A-Za-z0-9_-]{8,})[\)）]/);
  } else if (platformKey === 'jd') {
    itemId = pick(/item\.(?:m\.)?jd\.com\/(?:product\/)?(\d{5,})\.html/i)
      || pick(/item\.jd\.com\/product\/(\d{5,})/i)
      || pick(/[?&](?:sku|skuId|sku_id|wareId)=(\d{5,})/i)
      || pick(/jd\.com\/(?:product\/)?(\d{5,})\.html/i);
  } else if (platformKey === 'pdd') {
    const goodsSign = pick(/[?&](?:goods_sign|goodsSign)=([A-Za-z0-9_-]{10,})/i);
    itemId = pick(/[?&](?:goods_id|goodsId)=(\d{5,})/i) || pick(/\/goods(?:_detail)?\/(\d{5,})/i) || goodsSign;
    if (goodsSign && goodsSign !== itemId) altItemId = goodsSign;
  } else if (platformKey === 'meituan') {
    // 美团到店/酒店分享链接里常带 skuViewId / productViewSign（如 5Q3GEPW4GVJOYP6RYJVH3TFGRM_MESWFVY36Y7JUTG2BI5MC7TPM4），与商品 platformItemId 一致
    itemId = pick(/[?&](?:skuViewId|sku_view_id|productViewSign|product_view_sign|viewId|view_id)=([A-Za-z0-9_-]{10,})/i)
      || pick(/\b([A-Za-z0-9]{16,}_[A-Za-z0-9]{16,})\b/)
      || pick(/\/(?:deal|meishi|shop|hotel|ticket|goods|voucher)\/(\d{5,})/i)
      || pick(/[?&](?:deal_id|dealId|spu_id|sku_id|goods_id|goodsId|item_id|id)=(\d{5,})/i);
  } else {
    itemId = pick(/[?&](?:deal_id|dealId|spu_id|sku_id|goods_id|goodsId|item_id|id)=(\d{5,})/i);
  }
  // 通用兜底：本平台生成的专属码（如 SL-MT-XXXXXX）或带 ￥/$ 符号的口令（兼容“￥ MF278 3BVR6ING51D￥”这种带空格/前置码格式）
  if (!token) token = pick(/\b(SL-[A-Za-z0-9-]{6,})\b/i);
  if (!token) token = pickTpwdToken(s);
  return { itemId, token, altItemId };
}

function pickTpwdToken(text) {
  const s = String(text || '');
  const blocks = s.match(/[￥¥$€₤₳][^￥¥$€₤₳]{2,40}[￥¥$€₤₳]/g) || [];
  for (const b of blocks) {
    const inner = b.slice(1, -1).trim();
    const parts = inner.split(/\s+/).filter(Boolean);
    for (let i = parts.length - 1; i >= 0; i--) {
      const t = parts[i].replace(/[^A-Za-z0-9_-]/g, '');
      if (t.length >= 6 && /[A-Za-z]/.test(t)) return t;
    }
    const t = inner.replace(/[^A-Za-z0-9_-]/g, '');
    if (t.length >= 6) return t;
  }
  return null;
}

/** 平台落地页的通用标题（如“京东购物-商品详情”“拼多多商城”）不能当作商品关键词去检索 */
function isGenericPasteTitle(title) {
  const s = String(title || '').trim();
  if (!s || s.length < 4) return true;
  return /商品详情|拼多多商城|京东购物|手机淘宝|淘宝网|天猫商城|美团网|唯品会|抖音|登录|验证码|安全验证|页面不存在|找不到页面/i.test(s);
}

function cleanPasteKeywordBasic(text) {
  return String(text || '')
    .replace(/https?:\/\/\S+/gi, ' ')
    // 无协议头的平台链接/短链域名也一并清掉，避免把短链路径当商品关键词
    .replace(/(?:[\w-]+\.)*(?:taobao|tmall|tb\.cn|jd\.com|3\.cn|yangkeduo|pinduoduo|meituan|dianping|dpurl)\.[a-z]+(?:\/\S*)?/gi, ' ')
    // 淘口令/口令整段（含前置数字码、空格、口令码）
    .replace(/\d*[￥¥$€₤₳][^￥¥$€₤₳]{2,40}[￥¥$€₤₳]/g, ' ')
    .replace(/(?:^|\s)(?:tk|sp_tk|short_name|external_id|sub_pid|union_lens)=[^\s]+/gi, ' ')
    .replace(/[【】\[\]()（）「」『』“”"']/g, ' ')
    // 淘宝/京东分享文案里的推广码，如 CZ0001、MF278、HU9238
    .replace(/\b[A-Z]{2,4}\d{2,5}\b/g, ' ')
    .replace(/(?:淘宝|天猫|京东|拼多多|美团|抖音|飞猪|唯品会|聚推客|复制|打开|点击|查看|浏览|心仪宝贝|宝贝|此条信息|直接|口令|链接|分享|领券|优惠券)/g, ' ')
    .replace(/[，。!?！？、~～]+/g, ' ')
    .replace(/(?<!\d)\.|\.(?!\d)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

function cleanPasteKeyword(text) {
  const raw = String(text || '');
  // 分享文案里的商品标题通常放在「」/『』/引号里，优先提取括号内标题，避免被前后的口令、推广码污染
  const quoted = raw.match(/[「『“"]([^」』”"]{4,120})[」』”"]/);
  if (quoted && quoted[1]) {
    const inner = cleanPasteKeywordBasic(quoted[1]);
    if (inner && inner.length >= 2 && !isGenericPasteTitle(inner)) return inner;
  }
  return cleanPasteKeywordBasic(raw);
}

/** 商品标题与粘贴解析关键词的字面相关性（按 2 字切片重合率），用于过滤“蝴蝶结→垃圾袋”这类无关推荐 */
function pasteTitleRelevance(title, keyword) {
  const norm = (v) => String(v || '').toLowerCase().replace(/[\s【】\[\]()（）「」『』，。,.!?！？、~～:：\-_/\\|“”"']+/g, '');
  const t = norm(title);
  const k = norm(keyword);
  if (!t || !k) return 0;
  if (t.includes(k) || k.includes(t)) return 1;
  const grams = new Set();
  for (let i = 0; i < k.length - 1; i++) grams.add(k.slice(i, i + 2));
  if (!grams.size) return 0;
  let hit = 0;
  for (const g of grams) if (t.includes(g)) hit += 1;
  return hit / grams.size;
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
  if (!m) return { url: '', token: '' };
  const url = m[0].replace(/[，。,.!?！？、)）】\]]+$/, '');
  const cached = pasteShortLinkCache.get(url);
  if (cached && cached.exp > Date.now()) return cached;
  let expanded = '';
  let token = '';
  try {
    const fetchImpl = (ctx && ctx.fetchImpl) || fetch;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 3500);
    try {
      const res = await fetchImpl(url, {
        method: 'GET', redirect: 'follow', signal: ac.signal,
        headers: { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' }
      });
      const finalUrl = String((res && res.url) || '');
      if (finalUrl && !PASTE_SHORT_LINK_RE.test(finalUrl)) expanded = finalUrl;
      const prefix = await readResponsePrefix(res, 32000);
      if (!expanded) {
        const target = prefix.match(/https?:\/\/(?:item\.(?:m\.)?jd\.com|item\.taobao\.com|detail\.tmall\.com|www\.meituan\.com|i\.meituan\.com)[^\s"'<>\\]+/i);
        if (target) expanded = target[0].replace(/&amp;/g, '&');
      }
      // 淘宝 m.tb.cn 短链页面不会 302，而是内嵌 var url='...sp_tk=base64(淘口令)...'；解出口令用于反查本平台生成的口令记录
      const sp = prefix.match(/[?&](?:amp;)?sp_tk=([A-Za-z0-9%+/=_-]+)/i);
      if (sp && sp[1]) {
        try {
          const b64 = decodeURIComponent(sp[1]);
          const decoded = Buffer.from(b64, 'base64').toString('utf8').trim();
          if (/^[A-Za-z0-9_-]{6,}$/.test(decoded)) token = decoded;
        } catch (e) { /* 忽略解码失败 */ }
      }
    } finally { clearTimeout(timer); }
  } catch (e) { expanded = ''; }
  const result = { url: expanded, token };
  pasteShortLinkCache.set(url, { ...result, exp: Date.now() + 10 * 60 * 1000 });
  if (pasteShortLinkCache.size > 300) pasteShortLinkCache.delete(pasteShortLinkCache.keys().next().value);
  return result;
}

/** 关键词搜索无结果时，用前几个分词/前 4 个字做兜底匹配（粘贴分享文案常带无关词和空格） */
async function searchPublicByKeyword(ctx, user, opts) {
  const base = await listProductsPublic(ctx, user, opts).catch((e) => (isQueryTimeoutError(e) ? { items: [], total: 0 } : Promise.reject(e)));
  if ((base.items || []).length) return base;
  const kw = String(opts.keyword || '').trim();
  if (!kw) return base;
  // 粘贴分享文案常带无关词和空格：最多回退探测 2 次，且每次带硬超时，避免一次查返利触发 4~5 次百万级扫描
  const probes = [];
  const add = (s) => {
    const t = String(s || '').trim();
    if (!t) return;
    const p = t.slice(0, Math.min(4, t.length));
    if (p.length >= 2 && p !== kw && probes.indexOf(p) < 0) probes.push(p);
  };
  kw.split(/\s+/).forEach(add);
  add(kw.replace(/\s+/g, ''));
  const maxMs = Math.min(1500, Number(opts.maxExecutionMs) || 1500);
  const probeCap = Math.max(0, Math.min(2, opts.probeLimit === undefined ? 2 : Number(opts.probeLimit) || 0));
  for (const p of probes.slice(0, probeCap)) {
    const r = await listProductsPublic(ctx, user, { ...opts, keyword: p, maxExecutionMs: maxMs })
      .catch((e) => (isQueryTimeoutError(e) ? { items: [], total: 0 } : { items: [], total: 0 }));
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

  const ct = (s.match(/[?&](?:ct|clickToken)=([A-Za-z0-9_-]{6,})/i) || [])[1];
  if (ct) {
    try { const lg = await store.get('click_logs', ct); if (lg && lg.productId) addId(lg.productId); } catch (e) { /* 忽略 */ }
  }
  // 性能保护：click_logs 的 copyCode/tpwd/entryUrl/userId 等字段与 products 的 URL/口令字段均无索引，
  // 直接按字段等值查询会全表扫描（商品表 200 万行会导致查返利接口 30 秒超时）。
  // 这里改为仅按已有索引取最近一小批点击记录（created_at 倒序），在内存里匹配口令 / 链接 / 当前用户；
  // 商品 ID 命中则由后续 platformItemId / itemId / skuId 索引查询完成。
  let recentLogs = null;
  const loadRecentLogs = async () => {
    if (recentLogs) return recentLogs;
    recentLogs = [];
    try {
      const r = await store.query('click_logs', { orderBy: 'createdAt', orderDir: 'desc', limit: 600, skipCount: true });
      recentLogs = Array.isArray(r && r.items) ? r.items : [];
    } catch (e) { recentLogs = []; }
    return recentLogs;
  };
  if (token || url || (user && user.id)) {
    const logs = await loadRecentLogs();
    for (const lg of logs) {
      if (!lg || !lg.productId) continue;
      const vals = [lg.copyCode, lg.tpwd, lg.exclusiveCode, lg.entryUrl, lg.linkUrl].filter(Boolean).map(String);
      const hitToken = token && vals.some(v => v.length >= 6 && (v === token || v.includes(token) || token.includes(v)));
      const hitUrl = url && vals.some(v => v.length >= 16 && (v === url || v.includes(url) || url.includes(v)));
      const hitUser = user && user.id && lg.userId === user.id && vals.some(v => v.length >= 6 && (s.includes(v) || (token && v.includes(token))));
      if (hitToken || hitUrl || hitUser) {
        addId(lg.productId);
        if (ids.length >= 5) break;
      }
    }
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
  // 用户可见的已接入平台列表：聚合渠道（香折联盟/聚推客）映射到其实际供货平台，不直接对用户展示渠道商名称
  const PLATFORM_NAMES = { jd: '京东', taobao: '淘宝', meituan: '美团', pdd: '拼多多', fliggy: '飞猪', vipshop: '唯品会', douyin_ec: '抖音电商', douyin_local: '抖音团购' };
  const CHANNEL_PLATFORMS = {
    jd: ['jd'], taobao: ['taobao'], meituan: ['meituan'], pdd: ['pdd'], haojingke: ['pdd'],
    jutuike: ['pdd', 'jd', 'taobao', 'meituan'],
    fliggy: ['fliggy'], vipshop: ['vipshop'], douyin_ec: ['douyin_ec'], douyin_local: ['douyin_local']
  };
  // 同一平台可由多个渠道供货（如拼多多：多多进宝 / 香折联盟 / 聚推客）
  const PLATFORM_CHANNEL_KEYS = {
    pdd: ['pdd', 'haojingke', 'jutuike'],
    jd: ['jd', 'jutuike'],
    taobao: ['taobao', 'jutuike'],
    meituan: ['meituan', 'jutuike'],
    fliggy: ['fliggy'], vipshop: ['vipshop'], douyin_ec: ['douyin_ec', 'jutuike'], douyin_local: ['douyin_local', 'jutuike']
  };
  const connectedPlatforms = [];
  const seenPlatformKeys = new Set();
  for (const key of sellableChannelKeys(channels)) {
    for (const pk of (CHANNEL_PLATFORMS[key] || [])) {
      if (!pk || seenPlatformKeys.has(pk) || !PLATFORM_NAMES[pk]) continue;
      seenPlatformKeys.add(pk);
      connectedPlatforms.push({ key: pk, name: PLATFORM_NAMES[pk] });
    }
  }
  const PLATFORM_ORDER = ['京东', '淘宝', '拼多多', '美团', '唯品会', '飞猪', '抖音电商', '抖音团购'];
  connectedPlatforms.sort((a, b) => {
    const ia = PLATFORM_ORDER.indexOf(a.name); const ib = PLATFORM_ORDER.indexOf(b.name);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
  const supportedNames = connectedPlatforms.map(p => p.name).join('、') || '暂无';
  const rule = detectPastePlatform(text);
  const platformKey = rule ? rule.key : null;
  const sourcePlatform = rule ? rule.label : null;
  let { itemId, token, altItemId } = rule ? extractPasteItem(text, platformKey) : { itemId: null, token: null, altItemId: null };
  let keyword = cleanPasteKeyword(text);
  // 链接预览：纯链接/短链时抓落地页标题（京东商品页可取到完整商品名并带出最终 SKU），用于识别未收录链接
  let previewMeta = null;
  if (rule && PASTE_URL_RE.test(text) && (!keyword || !itemId)) {
    try {
      previewMeta = await previewPasteLink(ctx, text);
      if (previewMeta && previewMeta.finalUrl) {
        const resolved = extractPasteItem(previewMeta.finalUrl, platformKey);
        if (resolved.itemId && !itemId) itemId = resolved.itemId;
        if (resolved.token && !token) token = resolved.token;
        if (resolved.altItemId && !altItemId) altItemId = resolved.altItemId;
      }
      if (!keyword && previewMeta && previewMeta.title && !isGenericPasteTitle(previewMeta.title)) {
        keyword = cleanPasteKeyword(previewMeta.title) || previewMeta.title.slice(0, 50);
      }
    } catch (e) { /* 预览失败按原文继续 */ }
  }
  // 平台官方短链（如 u.jd.com / m.tb.cn）在开启实时解析时展开一次，解析出商品 ID 后可直接命中已收录商品
  if (rule && !itemId && ctx.config.liveChannelCalls && policy.dynamicResolveEnabled !== false) {
    try {
      const expandedInfo = await expandPasteShortLink(ctx, text);
      const expanded = (expandedInfo && expandedInfo.url) || '';
      if (expandedInfo && expandedInfo.token && !token) token = expandedInfo.token;
      if (expanded) {
        const resolved = extractPasteItem(expanded, platformKey);
        if (resolved.itemId) itemId = resolved.itemId;
        if (resolved.token && !token) token = resolved.token;
        if (resolved.altItemId) altItemId = resolved.altItemId;
      }
    } catch (e) { /* 短链展开失败时按原文继续 */ }
  }
  // 同城查返利：客户端带当前城市（如“桂林市”），美团等本地生活商品按同城覆盖索引快速检索
  const lookupCity = String(input.city || (user && user.city) || '').trim().slice(0, 30);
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
  // 实时电商检索转公开商品视图（京东/拼多多/淘宝；长尾全品类按关键词实时查询并落库）
  const liveViewsFor = async (kw, source, pages) => {
    if (!kw || String(kw).trim().length < 2) return [];
    const docs = await liveEcommerceSearch(ctx, String(kw), { source, pages: pages || 1, timeoutMs: 1500 }).catch(() => []);
    if (!docs.length) return [];
    try {
      const config = await getCommissionConfig(ctx.store);
      const enrichedUser = user ? { ...user, teamActiveSelf: !!user.teamId } : null;
      return docs.map(p => userProductView(p, { user: enrichedUser, config, channels, policy, nowMs: Date.now() }))
        .filter(v => v && !v.pending && v.price != null);
    } catch (e) { return []; }
  };
  const viewsFromRaw = async (rawList) => {
    if (!rawList || !rawList.length) return [];
    const config = await getCommissionConfig(ctx.store);
    const enrichedUser = user ? { ...user, teamActiveSelf: !!user.teamId } : null;
    return rawList.map(p => userProductView(p, { user: enrichedUser, config, channels, policy, nowMs: Date.now() }))
      .filter(v => v && !v.pending && v.price != null);
  };
  // 按完整标题精确查本地库：优先走全文索引布尔检索（淘宝 43 万行也能约 1 秒命中），再回退 LIKE 小体量扫描
  const localExactByTitle = async (platformName, channelKeys, kw) => {
    const norm = (v) => String(v || '').toLowerCase().replace(/[\s【】\[\]()（）「」『』，。,.!?！？、~～:：\-_/\\|“”"']+/g, '');
    const target = norm(kw);
    if (target.length < 4) return [];
    for (const ck of channelKeys) {
      try {
        const r = await ctx.store.query('products', {
          where: { status: 'active', scene: 'ec', channelKey: ck, platform: platformName },
          search: { keyword: kw, fields: ['title'], boolean: true },
          noOrder: true, limit: 40, offset: 0, skipCount: true, maxExecutionMs: 2200
        });
        const raw = r.items || [];
        const hits = raw.filter(p => p && norm(p.title) === target);
        if (hits.length) return hits;
        const loose = raw.filter(p => p && norm(p.title) && (norm(p.title).includes(target) || (target.length >= 8 && target.includes(norm(p.title)))));
        if (loose.length) return loose.slice(0, 5);
      } catch (e) { /* 全文索引失败回退 LIKE */ }
    }
    for (const ck of channelKeys) {
      try {
        const r = await ctx.store.query('products', {
          where: { status: 'active', scene: 'ec', channelKey: ck, platform: platformName },
          search: { keyword: kw, fields: ['title'] }, likeSearch: true,
          limit: 2000, offset: 0, skipCount: true, maxExecutionMs: 1200
        });
        const hits = (r.items || []).filter(p => p && norm(p.title) === target);
        if (hits.length) return hits;
      } catch (e) { /* 单个渠道失败继续 */ }
    }
    return [];
  };
  // 淘宝直连商品按标题实时检索并落库（淘宝联盟新版物料接口有权限）；普通关键词搜索仍保持合规关闭，仅粘贴识别触发
  const taobaoLiveViewsFor = async (kw, pageSize) => {
    const q = String(kw || '').trim();
    if (q.length < 2) return [];
    const tbCh = channels.taobao;
    if (!tbCh || tbCh.status !== 'connected' || tbCh.guideOnly) return [];
    // 淘宝物料搜索对超长完整标题容易返回“无结果”，失败时逐步缩短核心词再试
    const queries = [q.slice(0, 40)];
    for (const n of [20, 16, 12]) {
      const s = q.slice(0, n).trim();
      if (s.length >= 4 && !queries.includes(s)) queries.push(s);
    }
    try {
      let writes = [];
      for (const query of queries.slice(0, 3)) {
        try {
          const syncRes = await channelSync.syncChannelProducts(ctx, { ...tbCh, key: 'taobao' }, {
            pageSize: Math.min(20, Math.max(5, Number(pageSize) || 20)),
            maxPages: 1, searchText: query, deferWrites: true, timeoutMs: 2800
          });
          writes = syncRes.pendingWrites || [];
          if (writes.length) break;
        } catch (e) { /* 当前关键词无结果，继续缩短再试 */ }
      }
      if (!writes.length) return [];
      await channelSync.applyProductWrites(ctx, writes);
      const docs = [];
      for (const w of writes) {
        try {
          const p = await ctx.store.get('products', w.id);
          if (p) docs.push(p);
        } catch (e) { /* 忽略单个商品读取失败 */ }
      }
      return await viewsFromRaw(docs);
    } catch (e) { return []; }
  };
  if (platformKey) {
    const directCh = channels[platformKey] || null;
    const platformChannelKeys = PLATFORM_CHANNEL_KEYS[platformKey] || [platformKey];
    const platformConnected = platformChannelKeys.some(k => isChannelSellable(channels[k]));
    // 实时按 ID 查询只走平台直连渠道，避免把聚合渠道配置误传给直连适配器
    const ch = isChannelSellable(directCh) ? directCh : null;
    if (policy.onlyConnectedPlatforms !== false && !platformConnected) {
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
    // 同城商品关键词检索（粘贴标题查返利）：先严格全二元组命中（锁定完整标题对应的商品），无结果再用宽松匹配兜底；
    // 平台过滤放在内存做（SQL 里带 platform 条件无法走 idx_products_kw_city 覆盖索引，需要逐行回表读平台字段，慢且易超时）
    const cityKeywordSearch = async (kw, platformName, pageSize) => {
      const opts = { keyword: kw, city: lookupCity, excludeTaobao: true, cityLikeFast: true, sort: 'relevance', pageSize, maxExecutionMs: 2600, skipLiveSearch: true };
      const filterPlat = (items) => {
        if (!platformName) return items || [];
        return (items || []).filter(p => {
          const pl = String((p && p.platform) || '');
          return pl === platformName || pl.includes(platformName) || (platformName === '美团' && /^美团/.test(pl));
        });
      };
      let r = await listProductsPublic(ctx, user, Object.assign({}, opts, { strictTokens: true })).catch(() => ({ items: [] }));
      let list = filterPlat(r.items);
      if (list.length) return { items: list };
      r = await listProductsPublic(ctx, user, opts).catch(() => ({ items: [] }));
      list = filterPlat(r.items);
      if (list.length) return { items: list };
      return searchPublicByKeyword(ctx, user, Object.assign({}, opts, { platform: platformName || undefined, skipLiveSearch: false, probeLimit: 1 })).catch(() => ({ items: [] }));
    };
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
    if ((itemId || altItemId) && !exactMatches.length) {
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
      } else if (platformKey === 'pdd') {
        // 拼多多商品由香折联盟 / 聚推客供货：按 goods_id / goods_sign 命中已收录商品
        const allowedChannels = ['pdd', 'haojingke', 'jutuike'];
        const pddIds = Array.from(new Set([itemId, altItemId].filter(Boolean)));
        for (const pid of pddIds) {
          for (const field of ['platformItemId', 'itemId', 'skuId']) {
            try {
              // 只按字段+status 查，确保命中单列索引；平台/渠道在内存过滤，避免大表扫描
              const r = await ctx.store.query('products', { where: { [field]: pid, status: 'active' }, limit: 20, offset: 0 });
              pushRaw((r.items || []).filter(p => p && allowedChannels.includes(p.channelKey) && /^拼多多/.test(String(p.platform || ''))));
            } catch (e) { /* 忽略字段不存在 */ }
          }
        }
        // 只有 goods_id 的纯链接：香折联盟收录了数字 goods_id，可用它的标题回查聚推客同款商品
        if (!keyword && itemId) {
          try {
            const bridge = await ctx.store.query('products', { where: { platformItemId: itemId, status: 'active' }, limit: 20, offset: 0 });
            const bp = (bridge.items || []).find(p => p && p.channelKey === 'haojingke');
            if (bp && bp.title) {
              const bridgeKw = cleanPasteKeyword(bp.title);
              if (bridgeKw) {
                keyword = bridgeKw;
                extraNotes.push(`已识别到商品：${String(bp.title).slice(0, 36)}`);
              }
            }
          } catch (e) { /* 忽略桥接失败 */ }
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
        const live = await liveResolve.resolveProductByItemId(ctx, { platformKey, itemId, channel: ch, timeoutMs: platformKey === 'taobao' ? 3500 : 1500 });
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
    // 京东/拼多多/淘宝：完整标题先在本地库精确查（全文索引），避免候选池排序截断导致“只出相似、不出精确”
    if (!exactMatches.length && keyword && (platformKey === 'jd' || platformKey === 'pdd' || platformKey === 'taobao')) {
      try {
        const rawExact = await localExactByTitle(
          platformKey === 'jd' ? '京东' : (platformKey === 'pdd' ? '拼多多' : '淘宝'),
          platformKey === 'jd' ? ['jd', 'jutuike'] : (platformKey === 'pdd' ? ['jutuike', 'pdd'] : ['taobao']),
          keyword
        );
        if (rawExact.length) {
          const views = await viewsFromRaw(rawExact);
          if (views.length) {
            exactMatches = views.slice(0, maxResults);
            matches = exactMatches.slice();
          }
        }
      } catch (e) { /* 精确查找失败继续走关键词/实时检索 */ }
    }
    // 未精确命中该商品时，才按分享文案里的商品标题找相似商品，避免把无关商品混进精确结果
    if (!matches.length && !exactMatches.length && keyword) {
      let res = { items: [] };
      const LOOKUP_MAX_MS = 1400;
      if (platformKey === 'taobao') {
        // 淘宝粘贴识别：用淘宝联盟新版物料接口按标题实时检索并落库（普通关键词搜索仍保持合规关闭）
        const tbViews = keyword ? await taobaoLiveViewsFor(keyword, maxResults) : [];
        res = { items: tbViews };
      } else if (platformKey === 'jd' || platformKey === 'meituan' || platformKey === 'pdd') {
        // 按平台族检索（同时覆盖直连商品与聚合渠道导入商品）
        const platformName = platformKey === 'jd' ? '京东' : (platformKey === 'meituan' ? '美团' : '拼多多');
        if (platformKey === 'meituan' && lookupCity && keyword) {
          // 美团商品是分城目录（180 万行），无城市全局关键词会超时扫表；带当前城市走同城覆盖索引快速检索
          res = await cityKeywordSearch(keyword, '美团', maxResults);
        } else {
          res = keyword
            ? await searchPublicByKeyword(ctx, user, { keyword, platform: platformName, pageSize: maxResults, maxExecutionMs: LOOKUP_MAX_MS })
            : await listProductsPublic(ctx, user, { platform: platformName, pageSize: maxResults, maxExecutionMs: LOOKUP_MAX_MS }).catch(() => ({ items: [] }));
        }
      } else {
        res = keyword
          ? await searchPublicByKeyword(ctx, user, { keyword, channelKey: platformKey, pageSize: maxResults, maxExecutionMs: LOOKUP_MAX_MS })
          : await listProductsPublic(ctx, user, { channelKey: platformKey, pageSize: maxResults, maxExecutionMs: LOOKUP_MAX_MS }).catch(() => ({ items: [] }));
      }
      const seen = new Set(matches.map(m => m.id));
      for (const it of res.items) if (!seen.has(it.id)) { matches.push(it); seen.add(it.id); }
    }
    // 纯链接/口令且本地未命中时，用香折联盟「全网转链」识别出商品标题，再回查本地返利目录
    let unionInfo = null;
    let unionTitle = '';
    if (!exactMatches.length && ctx.config.liveChannelCalls && policy.dynamicResolveEnabled !== false && (!keyword || !matches.length) && !(previewMeta && previewMeta.title)) {
      try {
        const u = await liveResolve.resolveUnionText(ctx, { text, channel: channels.haojingke, timeoutMs: 1200 });
        if (u && u.title) {
          unionInfo = u;
          unionTitle = String(u.title).trim();
          extraNotes.push(`已识别到商品：${unionTitle.slice(0, 36)}`);
          const ukw = cleanPasteKeyword(unionTitle) || unionTitle.slice(0, 50);
          if (ukw) {
            let res = { items: [] };
            const UNION_MAX_MS = 1200;
            if (platformKey === 'taobao') {
              res = { items: await taobaoLiveViewsFor(ukw, maxResults) };
            } else if (platformKey === 'jd' || platformKey === 'meituan' || platformKey === 'pdd') {
              const platformName = platformKey === 'jd' ? '京东' : (platformKey === 'meituan' ? '美团' : '拼多多');
              if (platformKey === 'meituan' && lookupCity) {
                res = await cityKeywordSearch(ukw, '美团', maxResults);
              } else {
                res = await searchPublicByKeyword(ctx, user, { keyword: ukw, platform: platformName, pageSize: maxResults, maxExecutionMs: UNION_MAX_MS });
              }
            } else {
              res = await searchPublicByKeyword(ctx, user, { keyword: ukw, channelKey: platformKey, pageSize: maxResults, maxExecutionMs: UNION_MAX_MS });
            }
            const seen = new Set(matches.map(m => m.id));
            for (const it of (res.items || [])) if (!seen.has(it.id)) { matches.push(it); seen.add(it.id); }
          }
        }
      } catch (e) { /* 识别失败继续走本地匹配 */ }
    }
    const previewTitle = (previewMeta && previewMeta.title && !isGenericPasteTitle(previewMeta.title)) ? previewMeta.title : '';
    const matchKeyword = keyword || cleanPasteKeyword(unionTitle) || unionTitle.slice(0, 50)
      || cleanPasteKeyword(previewTitle) || previewTitle.slice(0, 50);
    // 实时电商检索补齐全品类（京东/拼多多/淘宝）：本地库未精确命中时，按标题实时查询并落库，命中后同样可精确判返利
    if (matchKeyword && !exactMatches.length) {
      const liveSource = platformKey === 'jd' ? 'jd' : (platformKey === 'pdd' ? 'pdd' : (platformKey === 'taobao' ? 'taobao' : ''));
      if (liveSource) {
        try {
          const liveViews = await liveViewsFor(matchKeyword, liveSource, liveSource === 'jd' ? 2 : 1);
          if (liveViews.length) {
            const seenM = new Set(matches.map(m => m.id));
            const extra = [];
            for (const lv of liveViews) {
              if (!lv || seenM.has(lv.id)) continue;
              seenM.add(lv.id);
              extra.push(lv);
            }
            if (extra.length) matches = matches.concat(extra);
          }
        } catch (e) { /* 实时检索失败沿用本地结果 */ }
      }
    }
    // 分享文案带完整商品标题时，若与库内某商品标题高度一致，视为精确命中（聚推客淘宝 goodsId 为编码值，无法按数字商品 ID 直接映射）
    if (!exactMatches.length && matches.length && matchKeyword) {
      const normTitle = (v) => String(v || '').toLowerCase().replace(/[\s【】\[\]()（）「」『』，。,.!?！？、~～:：\-_/\\|]+/g, '');
      const kwN = normTitle(matchKeyword);
      if (kwN.length >= 6) {
        const hit = matches.find((m) => {
          const t = normTitle(m && (m.title || m.hotelName));
          if (!t || t.length < 6) return false;
          // 仅标题完全一致，或粘贴的是较长完整标题（≥8 字）且互相包含时才算精确命中，避免“火锅双人餐”这类短词被误判为精确商品
          return t === kwN || (kwN.length >= 8 && (t.includes(kwN) || kwN.includes(t)));
        });
        if (hit) {
          exactMatches = [hit];
          matches = [hit].concat(matches.filter(m => m.id !== hit.id));
        }
      }
    }
    // 淘宝粘贴文案实时找出未收录商品并落库，用户可直接查看详情并转跳下单（仅粘贴识别触发，不开放普通关键词搜索）
    if (platformKey === 'taobao' && matchKeyword && !exactMatches.length && matches.length < maxResults && policy.dynamicResolveEnabled !== false && ctx.config.liveChannelCalls) {
      try {
        const extraViews = await taobaoLiveViewsFor(matchKeyword, maxResults);
        const seenM = new Set(matches.map(m => m.id));
        for (const ev of extraViews) {
          if (!ev || seenM.has(ev.id)) continue;
          seenM.add(ev.id);
          matches.push(ev);
          if (matches.length >= maxResults) break;
        }
      } catch (e) { /* 实时检索失败沿用本地结果 */ }
    }
    // 精确命中但没有返利时，补充同平台同类相似商品，确保下方推荐与粘贴商品同类而不是随机热销
    const exactPeek = exactMatches[0] || null;
    const exactPeekHasRebate = !!(exactPeek && !exactPeek.rebateExcluded && ((Number(exactPeek.estimateBeans) || 0) > 0 || exactPeek.rebateAvailable === true));
    if (exactPeek && !exactPeekHasRebate && matchKeyword && matches.length < maxResults) {
      try {
        let simItems = [];
        if (platformKey === 'taobao') {
          simItems = await taobaoLiveViewsFor(matchKeyword, maxResults).catch(() => []);
        } else if (platformKey === 'jd' || platformKey === 'pdd') {
          const platformName = platformKey === 'jd' ? '京东' : '拼多多';
          const r = await searchPublicByKeyword(ctx, user, { keyword: matchKeyword, platform: platformName, pageSize: maxResults, maxExecutionMs: 1400 }).catch(() => ({ items: [] }));
          simItems = (r.items || []).slice();
          const live = await liveViewsFor(matchKeyword, platformKey, 1).catch(() => []);
          simItems = simItems.concat(live || []);
        } else if (platformKey === 'meituan' && lookupCity) {
          const r = await cityKeywordSearch(matchKeyword, '美团', maxResults).catch(() => ({ items: [] }));
          simItems = r.items || [];
        } else {
          const r = await searchPublicByKeyword(ctx, user, { keyword: matchKeyword, channelKey: platformKey, pageSize: maxResults, maxExecutionMs: 1400 }).catch(() => ({ items: [] }));
          simItems = r.items || [];
        }
        const seenS = new Set(matches.map(m => m.id));
        let added = 0;
        for (const it of simItems) {
          if (!it || seenS.has(it.id)) continue;
          if (pasteTitleRelevance(it.title || it.hotelName, matchKeyword) < 0.22) continue;
          seenS.add(it.id);
          matches.push(it);
          added += 1;
          if (matches.length >= maxResults) break;
        }
        if (added) extraNotes.push(`已为你补充 ${added} 件同平台同类相似商品`);
      } catch (e) { /* 相似商品补充失败不影响主结果 */ }
    }
    // 过滤与解析关键词明显无关的相似结果（避免“耳机”匹配出“垃圾袋/蝴蝶结包”这类无关推荐）
    if (matchKeyword && matchKeyword.length >= 6 && matches.length) {
      const exactIds = new Set(exactMatches.map(m => m.id));
      matches = matches.filter(m => exactIds.has(m.id) || pasteTitleRelevance(m && (m.title || m.hotelName), matchKeyword) >= 0.22);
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
        if (exactTop.rebateExcluded) {
          const label = exactTop.rebateExcludeLabel || '该场景不返金豆';
          summary = exactTop.hasCoupon && Number(exactTop.coupon) > 0 ? `${label}，可领券省 ¥${exactTop.coupon}` : label;
        } else {
          summary = exactTop.hasCoupon && Number(exactTop.coupon) > 0
            ? `该商品暂未查到可返金豆，但可领券省 ¥${exactTop.coupon}`
            : '该商品暂未查到可返金豆';
        }
      }
    } else if (matches.length) {
      verdict = 'similar';
      summary = `未精确匹配到该商品，为你找到 ${matches.length} 件相似商品，点开可查看预计返金豆`;
    } else {
      verdict = 'not_found';
      if (unionInfo && unionTitle) {
        summary = `已识别到商品「${unionTitle.slice(0, 24)}」，暂未在返利商品库中收录，暂未查到返利`;
      } else {
        summary = itemId || keyword
          ? '暂未查到该商品的返利信息，可复制商品标题一起粘贴再查'
          : '请粘贴完整商品链接，或连同商品标题一起粘贴';
      }
    }
    const notes = [];
    if (exactTop) notes.push(`已匹配到该${chName}商品`);
    else if (matches.length) notes.push(`已在${chName}已接入商品中匹配 ${matches.length} 件相似商品`);
    else notes.push(`未在${chName}已接入商品中匹配到该商品`);
    if (matches.length && noCouponCount) {
      if (exactTop && exactTop.rebateExcluded) {
        notes.push(exactTop.rebateExcludeLabel || '该场景不返金豆');
      } else {
        notes.push(policy.noCouponRebateEnabled === false ? '部分商品暂无优惠券' : '部分商品暂无优惠券，下单仍可按规则获得金豆返利');
      }
    } else if (exactTop && exactTop.rebateExcluded) {
      notes.push(exactTop.rebateExcludeLabel || '该场景不返金豆');
    }
    notes.push(...extraNotes);
    if (platformKey === 'taobao') notes.push('淘宝链接请连同商品分享文案/标题一起粘贴；淘宝在微信内需复制淘口令');
    else if (!exactTop && platformKey === 'pdd') notes.push('拼多多未收录商品暂不支持按链接实时查询，请连同商品分享文案/标题一起粘贴');
    else if (!exactTop && (platformKey === 'jd' || platformKey === 'meituan')) notes.push('未收录商品可连同商品标题/分享文案一起粘贴再查');
    notes.push('已付款订单无法补记返利');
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
  // 纯关键词查返利：按已接入渠道并行做小范围索引扫描（每路 ≤1.2 秒硬超时），
  // 避免单条全局全文/全表扫描把查返利拖到 30 秒以上（Nginx 504）
  // 带当前城市时优先同城全场景快速检索（能命中美团/本地生活全城商品），全国渠道只查小体量电商渠道，避免再扫 160 万行美团表
  const kwTasks = [];
  if (lookupCity) {
    // 同城关键词检索：先严格全词命中（完整标题可直接锁定商品），无结果宽松兜底
    kwTasks.push((async () => {
      let r = await listProductsPublic(ctx, user, { keyword, city: lookupCity, excludeTaobao: true, cityLikeFast: true, strictTokens: true, sort: 'relevance', pageSize: maxResults, maxExecutionMs: 2600, skipLiveSearch: true }).catch(() => ({ items: [] }));
      if ((r.items || []).length) return r;
      r = await listProductsPublic(ctx, user, { keyword, city: lookupCity, excludeTaobao: true, cityLikeFast: true, sort: 'relevance', pageSize: maxResults, maxExecutionMs: 2600, skipLiveSearch: true }).catch(() => ({ items: [] }));
      return r;
    })());
  }
  const kwChannels = Array.from(new Set([
    ...sellableChannelKeys(channels),
    'meituan', 'jd', 'haojingke', 'jutuike'
  ])).filter(ck => ck && !(lookupCity && ck === 'meituan'));
  // 关键词查返利：同时并行查京东实时商品（全品类），本地没有的商品也能查到预计返利
  const titleLikeKeyword = keyword.length >= 8 && /[\u4e00-\u9fa5]{4,}/.test(keyword);
  const [kwResultsRaw, kwLiveViews, kwTitleLive] = await Promise.all([
    Promise.all(kwTasks.concat(kwChannels.map((ck) =>
      listProductsPublic(ctx, user, { keyword, channelKey: ck, pageSize: maxResults, maxExecutionMs: 900, skipLiveSearch: true, excludeTaobao: true })
        .catch(() => ({ items: [] }))
    ))),
    liveViewsFor(keyword, 'jd', 1).catch(() => []),
    titleLikeKeyword ? Promise.all([
      localExactByTitle('淘宝', ['taobao'], keyword).then(viewsFromRaw).catch(() => []),
      localExactByTitle('京东', ['jd', 'jutuike'], keyword).then(viewsFromRaw).catch(() => []),
      localExactByTitle('拼多多', ['jutuike', 'pdd'], keyword).then(viewsFromRaw).catch(() => []),
      taobaoLiveViewsFor(keyword, maxResults).catch(() => []),
      liveViewsFor(keyword, 'pdd', 1).catch(() => [])
    ]).then(groups => [].concat(...(groups || []).map(g => g || []))) : Promise.resolve([])
  ]);
  const kwResults = (titleLikeKeyword
    ? [{ items: kwTitleLive || [] }, { items: kwLiveViews || [] }]
    : [{ items: kwLiveViews || [] }, { items: kwTitleLive || [] }]).concat(kwResultsRaw);
  const mergedKw = [];
  const kwSeen = new Set();
  for (const r of kwResults) {
    for (const it of (r.items || [])) {
      if (!it || kwSeen.has(it.id)) continue;
      kwSeen.add(it.id);
      mergedKw.push(it);
      if (mergedKw.length >= maxResults) break;
    }
    if (mergedKw.length >= maxResults) break;
  }
  let result = { items: mergedKw };
  if (!mergedKw.length) {
    result = await searchPublicByKeyword(ctx, user, { keyword, pageSize: maxResults, maxExecutionMs: 900, probeLimit: 1 }).catch(() => ({ items: [] }));
  }
  let items = result.items || [];
  // 粘贴的是完整商品标题/长关键词时，过滤掉只沾到一两个无关字的商品，避免耳机被推荐成垃圾袋/蝴蝶结包
  if (keyword.length >= 6 && items.length) {
    const relevant = items.filter(it => pasteTitleRelevance(it && (it.title || it.hotelName), keyword) >= 0.22);
    items = relevant;
  }
  // 直接粘贴完整商品标题（没有带平台前缀/链接）：若命中标题一致的已收录商品，直接给出“有返利 / 暂无返利”结论
  const normK = (v) => String(v || '').toLowerCase().replace(/[\s【】\[\]()（）「」『』，。,.!?！？、~～:：\-_/\\|]+/g, '');
  const kwN = normK(keyword);
  let exactKw = null;
  if (kwN.length >= 4) {
    exactKw = items.find((m) => {
      const t = normK(m && (m.title || m.hotelName));
      if (!t || t.length < 4) return false;
      return t === kwN || (kwN.length >= 8 && (t.includes(kwN) || kwN.includes(t)));
    }) || null;
  }
  let kwVerdict = items.length ? 'keyword' : 'not_found';
  let kwHasRebate = null;
  const anyKwEligible = items.some(it => it && !it.rebateExcluded && (it.rebateAvailable || (Number(it.estimateBeans) || 0) > 0));
  let kwSummary = items.length
    ? (anyKwEligible ? `按关键词为你找到 ${items.length} 件商品，点开可查看预计返金豆` : `按关键词为你找到 ${items.length} 件商品，该场景不返金豆`)
    : '未找到相关商品，换个关键词试试';
  let orderedItems = items;
  if (exactKw) {
    orderedItems = [exactKw].concat(items.filter(it => it.id !== exactKw.id));
    const beans = Number(exactKw.estimateBeans) || 0;
    const amt = Number(exactKw.estimateAmount) || 0;
    if (beans > 0) {
      kwVerdict = 'has_rebate'; kwHasRebate = true;
      kwSummary = `有返利：预计返 ${beans} 金豆（约 ¥${amt}）`;
    } else if (exactKw.rebateAvailable) {
      kwVerdict = 'has_rebate'; kwHasRebate = true;
      kwSummary = user ? '该商品支持返利，具体金豆以下单后结算为准' : '该商品支持返利，登录后查看预计返多少金豆';
    } else {
      kwVerdict = 'no_rebate'; kwHasRebate = false;
      kwSummary = exactKw.rebateExcluded ? (exactKw.rebateExcludeLabel || '该场景不返金豆') : '该商品暂未查到可返金豆';
    }
  }
  return {
    ...base,
    connected: null,
    supported: true,
    matches: orderedItems,
    couponAvailable: orderedItems.some(m => m.hasCoupon),
    reason: 'keyword_search',
    verdict: kwVerdict,
    hasRebate: kwHasRebate,
    topMatch: orderedItems[0] || null,
    summary: kwSummary,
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
// 百万级商品分桶统计一次要扫全表：改为 24 小时后台刷新一次，绝不让统计任务高频占用数据库
const PRODUCT_STATS_TTL = 24 * 60 * 60 * 1000;
let productStatsInflight = null;
let productStatsKickAt = 0;

// 全量商品统计耗时较长（百万级商品全表扫描），改为后台任务定期计算并持久化，接口直接读缓存
async function computeProductStats(ctx) {
  const toMap = (agg) => {
    const m = {};
    for (const g of (agg && agg.groups) || []) m[g.key || 'unknown'] = g.count;
    return m;
  };
  // 串行执行 + 强制走对应覆盖索引，避免并发全表扫描互相拖慢（无索引会退化成扫 200 万行文档，单次 5 分钟）
  const chAgg = await ctx.store.aggregate('products', { groupBy: 'channelKey', forceIndex: 'idx_products_status_channel_sort', maxExecutionMs: 20000 });
  const stAgg = await ctx.store.aggregate('products', { groupBy: 'status', forceIndex: 'idx_products_status_sort', maxExecutionMs: 20000 });
  const scAgg = await ctx.store.aggregate('products', { groupBy: 'scene', forceIndex: 'idx_products_status_scene_sort', maxExecutionMs: 20000 });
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
  // 统计需要扫描百万级商品，绝不让管理端请求同步等待：
  // 已有旧值时立即返回旧值；无值时返回 null，由后台异步刷新（60 秒内最多触发一次）
  if (Date.now() - productStatsKickAt > 60000) {
    productStatsKickAt = Date.now();
    refreshAdminProductStats(ctx).catch(() => {});
  }
  return stats || null;
}

/**
 * 管理端商品列表总数估算：避免对百万级 products 做 COUNT(*)（单次 16~24 秒）。
 * - 无筛选：直接用全库统计总数；
 * - 单/多维精确筛选（渠道/场景/状态）：用统计分桶值，多条件取较小值（标记近似）；
 * - 关键词或未知筛选组合：按当前页返回量推断（满页视为还有下一页）。
 */
function estimateAdminProductsTotal({ where = {}, keyword = '', stats = null, offset = 0, pageSize = 50, itemsCount = 0 } = {}) {
  const maps = {
    channelKey: (stats && stats.byChannel) || null,
    scene: (stats && stats.byScene) || null,
    status: (stats && stats.byStatus) || null
  };
  const filterKeys = Object.keys(where || {});
  if (!keyword && stats && filterKeys.every(k => maps[k])) {
    if (!filterKeys.length && stats.total != null) return { total: Number(stats.total) || 0, approx: false };
    if (filterKeys.length) {
      let min = Infinity;
      let known = true;
      for (const k of filterKeys) {
        const v = Number(maps[k][where[k]]);
        if (Number.isFinite(v)) min = Math.min(min, v);
        else { known = false; break; }
      }
      if (known && Number.isFinite(min)) return { total: min, approx: filterKeys.length > 1 };
    }
  }
  const hasMore = itemsCount >= pageSize;
  return { total: offset + itemsCount + (hasMore ? 1 : 0), approx: true };
}

async function adminListProducts(ctx, query = {}) {
  const page = Math.max(1, Number(query.page) || 1);
  const pageSize = Math.min(200, Math.max(1, Number(query.pageSize) || 50));
  const offset = (page - 1) * pageSize;
  const where = {};
  if (query.scene) where.scene = String(query.scene).slice(0, 40);
  if (query.channelKey) where.channelKey = String(query.channelKey).slice(0, 40);
  if (query.status) where.status = String(query.status).slice(0, 20);
  const keyword = String(query.keyword || '').trim().slice(0, 80);
  const [res, config, stats] = await Promise.all([
    ctx.store.query('products', {
      where,
      search: keyword ? { keyword, fields: ['id', 'title', 'platform'] } : undefined,
      // 关键词检索不排序（全文命中直接 LIMIT 返回，避免按更新/ID 排序回表扫全部命中行）；常规列表按更新时间倒序走索引
      ...(keyword ? { noOrder: true } : { orderBy: 'updatedAt', orderDir: 'desc' }),
      limit: pageSize, offset,
      // 跳过百万级 COUNT(*)：总数改用商品统计缓存/分页推断，避免管理端列表页打开等待 20 秒
      skipCount: true
    }),
    getCommissionConfig(ctx.store),
    adminProductStats(ctx)
  ]);
  const items = res.items || [];
  const totalInfo = estimateAdminProductsTotal({ where, keyword, stats, offset, pageSize, itemsCount: items.length });
  return {
    total: totalInfo.total, totalApprox: totalInfo.approx, page, pageSize,
    items: items.map(p => adminProductView(p, config)),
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
  [/京东/, '京东'], [/淘宝|天猫/, '淘宝'], [/拼多多/, '拼多多'], [/唯品会/, '唯品会'], [/美团/, '美团'], [/同程/, '同程'], [/飞猪/, '飞猪'], [/去哪儿/, '去哪儿'],
  [/滴滴/, '滴滴出行'], [/花小猪/, '花小猪'], [/高德/, '高德打车'], [/饿了么/, '饿了么'],
  [/汉堡王/, '汉堡王'], [/肯德基/, '肯德基'], [/必胜客/, '必胜客'], [/华莱士/, '华莱士'], [/库迪/, '库迪咖啡'],
  [/奈雪/, '奈雪的茶'], [/瑞幸/, '瑞幸咖啡'], [/星巴克/, '星巴克'], [/喜茶/, '喜茶'], [/百果园/, '百果园'],
  [/电影/, '电影票'], [/会员|卡券/, '会员卡券'], [/快递|寄件/, '快递优惠'], [/闪购/, '闪购'], [/抖音.*团购|抖音团购/, '抖音团购'], [/抖音/, '抖音']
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
    beanRule: clean(a.beanRule || ''),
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
      if (!(a.status === 'online' && (!a.endAt || a.endAt > nowMs) && (!a.startAt || a.startAt <= nowMs) && a.displayEnabled !== false && !isHiddenActivity(a))) return false;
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
    // 管理端展示开关：false 时用户端活动广场不展示（仍保留活动数据，可随时重新开启）
    if (input.displayEnabled !== undefined) doc.displayEnabled = !(input.displayEnabled === false || input.displayEnabled === 'false' || input.displayEnabled === 0);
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
function clearCatalogCaches(ctx, city) {
  if (city) {
    const cityName = cityCatalog.normalizeCityInput(city);
    try {
      for (const key of Array.from(syncRawCache.map.keys())) {
        if (key.split('|')[2] === cityName) syncRawCache.invalidate(key);
      }
    } catch (e) { /* ignore */ }
    try {
      // 游客目录响应缓存也按城市清理，避免同步完成后仍返回旧城市的精简快照
      for (const key of Array.from(syncGuestCache.map.keys())) {
        if (key.indexOf(':' + cityName + ':') >= 0) syncGuestCache.invalidate(key);
      }
    } catch (e) { /* ignore */ }
  } else {
    try { syncRawCache.clear(); } catch (e) { /* ignore */ }
    try { syncGuestCache.clear(); } catch (e) { /* ignore */ }
  }
  try { syncNatCache.clear(); } catch (e) { /* ignore */ }
  try { taobaoShowcaseCache.clear(); } catch (e) { /* ignore */ }
  try { channelPriority.clearPreferredCache(); } catch (e) { /* ignore */ }
  if (ctx && ctx.cache && typeof ctx.cache.invalidatePrefix === 'function') ctx.cache.invalidatePrefix('catalog:');
}

module.exports = {
  INTERNAL_PRODUCT_FIELDS, channelMap, isChannelSellable, userProductView, clearCatalogCaches,
  listProductsPublic, syncCatalogPublic, getProductPublic, getCompare, searchProducts, lookupPaste, getHomeCatalog,
  adminProductView, adminListProducts, adminCreateProduct, adminUpdateProduct, adminProductStats, refreshAdminProductStats,
  listMappings, createMapping, reviewMapping, listActivities, adminUpsertActivity,
  listResourceSlots, adminUpsertResourceSlot, listSensitiveWords, adminAddSensitiveWord,
  adminRemoveSensitiveWord, inspectText, adminContentInspect, BUILTIN_FORBIDDEN,
  SYNC_LIGHT_QUOTA, SYNC_LIGHT_LOCAL_LIMITS, SYNC_LOCAL_SCENE_LIMITS,
  rankLocalRecommendProducts, personalizeSearchViews
};
