'use strict';

const crypto = require('node:crypto');
const { badRequest, forbidden, notFound } = require('../util');
const { decryptField } = require('../security/crypto');
const jutuike = require('../integrations/jutuike');
const { isPublicChannelBlocked, isHiddenProduct, isHiddenActivity } = require('../domain/channels');
const highValue = require('../domain/highValue');
const featureChannels = require('./featureChannels');
const directActivities = require('./directActivities');

const FEATURE_BY_SCENE = {
  ec: 'ec', waimai: 'waimai', groupbuy: 'groupbuy', instant: 'instant',
  hotel: 'hotel', ticket: 'ticket', movie: 'movie', ride: 'ride', express: 'express', software: 'movie'
};
function featureKeyOfScene(scene) {
  return FEATURE_BY_SCENE[String(scene || '').trim()] || '';
}

// 归因参数识别：只有携带上游可识别的追踪参数，才允许作为可返利入口；本平台自拼的 ct 不算上游归因
const TRACKED_PARAM_RE = /[?&#](?:sid|subplatformid|pub_id|subUnionId|sub_union_id|unionId|union_id|pid|external_pid|track_id|trackId|adzone_id|positionId|spreadUrl|sub_pid|relation_id)=/i;
function hasTrackedParams(target) {
  if (!target) return false;
  const source = String(target.source || '');
  if (source === 'meituan_api' || source === 'meituan_activity' || source.endsWith('_api')) return true;
  // 运营后台绑定镜像 / 渠道与活动配置下发的小程序入口属于可信配置，允许携带本平台 ct 归因
  if (source === 'mirror' || source === 'mini_config' || source === 'activity_config' || source === 'brand_route') return true;
  if (source === 'jutuike_act' || source === 'jutuike_act_fallback') return true;
  const s = `${target.miniPath || ''} ${target.url || ''} ${target.h5 || ''} ${target.deeplink || ''}`;
  return TRACKED_PARAM_RE.test(s);
}

function client(ctx) {
  return (ctx && ctx.jutuikeClient) || jutuike;
}

/** 外卖平台标准化：美团 / 美团外卖 -> 美团；淘宝 / 淘宝闪购 -> 淘宝闪购 */
function normWaimaiPlatform(platform) {
  const s = String(platform || '').trim();
  if (!s) return '';
  if (/^美团/.test(s)) return '美团';
  if (/^淘宝/.test(s) || s === '淘宝闪购') return '淘宝闪购';
  return s;
}

function channelKeyForPlatform(platform, scene) {
  const s = String(platform || '').trim();
  if (!s) return '';
  if (scene === 'waimai') {
    const wm = normWaimaiPlatform(s);
    if (wm === '美团') return 'meituan';
    if (wm === '淘宝闪购') return 'taobao';
    return '';
  }
  if (/^美团/.test(s)) return 'meituan';
  if (/^淘宝/.test(s) || /^天猫/.test(s)) return 'taobao';
  if (/^京东/.test(s)) return 'jd';
  if (/^拼多多/.test(s)) return 'pdd';
  if (/^唯品会/.test(s)) return 'vipshop';
  if (/^抖音/.test(s)) return s.indexOf('团购') >= 0 ? 'douyin_local' : 'douyin_ec';
  if (/^飞猪/.test(s)) return 'fliggy';
  return '';
}

/** 京东直连返回的 union-click 推广链接 → 京东购物小程序内嵌 union 页路径（保留归因链接，直接跳小程序商品页） */
function jdMiniFromSpreadUrl(url) {
  const h5 = String(url || '').split('#')[0].trim();
  if (!/^https?:\/\//i.test(h5)) return null;
  let host = '';
  try { host = new URL(h5).hostname.toLowerCase(); } catch (e) { return null; }
  if (!(host === 'jd.com' || /\.jd\.com$/.test(host))) return null;
  const deeplink = require('./deeplink');
  const target = deeplink.resolveActivityPlatformMini('京东', { url: h5, h5 });
  const path = target && target.path ? String(target.path) : '';
  if (!target || !target.appId || !/^pages\/h5_wv_independ\/pages\/union\/index\?spreadUrl=/i.test(path)) return null;
  return { appId: target.appId, path };
}

/** 生成带本平台归因的专属码（由 clickToken 派生，点击日志可按码回溯用户与商品） */
function exclusiveCodeFor(platformLabel, clickToken) {
  const label = String(platformLabel || '');
  const prefix = /^美团/.test(label) ? 'MT' : (/淘宝|闪购/.test(label) ? 'TB' : 'SL');
  const tail = String(clickToken || '').replace(/[^a-zA-Z0-9]/g, '').slice(-8).toUpperCase() || crypto.randomBytes(4).toString('hex').toUpperCase();
  return `SL-${prefix}-${tail}`;
}

/**
 * 淘宝直连订单回传是否已打通：直连订单查询接口（taobao.tbk.sc.order.details.get）为淘宝邀约制权限，
 * 权限未开通时渠道订单同步会持续失败（lastSyncAt 为空或长期未成功同步）。此时直连淘口令产生的订单
 * 无法回传平台、用户拿不到返利，必须强制回退聚推客转链，保证订单与佣金可追踪。
 */
function taobaoDirectOrderSyncReady(channel) {
  if (!channel || channel.status !== 'connected' || channel.guideOnly) return false;
  const last = Number(channel.lastSyncAt) || 0;
  if (!last) return false;
  return (Date.now() - last) <= 6 * 3600 * 1000;
}

// 聚推客淘宝转链短期故障熔断：上游短暂维护时避免每次点击都等待失败，5 分钟后自动重试恢复
let jutuikeTaobaoDownUntil = 0;
const JUTUIKE_TAOBAO_RETRY_MS = 5 * 60 * 1000;

/** 直连渠道指定商品转链：解密渠道凭证后调用官方转链接口（拼多多 / 京东 / 淘宝） */
async function tryDirectChannelLink(ctx, channel, product, clickToken) {
  const adapters = require('../integrations/channelAdapters');
  const adapter = adapters.getAdapter(channel && channel.key);
  if (!adapter || typeof adapter.generateLink !== 'function') return null;
  const deeplink = require('./deeplink');
  const cfg = deeplink.decryptChannelConfig(ctx, channel);
  return adapters.generateChannelLink(channel.key, {
    config: cfg, product, clickToken,
    fetchImpl: ctx.fetchImpl, timeoutMs: ctx.channelTimeoutMs
  });
}

function parseJutuikeActId(activityId) {
  const m = /^jutuike_(\d+)$/.exec(String(activityId || '').trim());
  if (!m) return null;
  const actId = Number(m[1]);
  return Number.isFinite(actId) && actId > 0 ? actId : null;
}

function activityProductId(actId) {
  return `jutuike_${actId}`;
}

function getApiKey(ctx, channel) {
  const enc = channel && channel.config && channel.config.apiKey;
  if (enc) {
    const key = decryptField(enc, ctx.config.fieldKey);
    if (key) return key;
  }
  throw badRequest('活动服务暂时不可用，请稍后再试');
}

let _sampleCache = null;
function sampleCatalog() {
  if (_sampleCache) return _sampleCache;
  try {
    _sampleCache = require('../seed/localSamples.json');
  } catch (e) {
    _sampleCache = { products: {}, activities: {} };
  }
  return _sampleCache;
}

/** 活动对外平台名：隐藏上游渠道名，按标题识别真实平台 */
function friendlyActivityPlatform(title, fallback) {
  const t = String(title || '');
  const map = [
    [/滴滴/, '滴滴出行'], [/花小猪/, '花小猪打车'], [/美团/, '美团'], [/同程/, '同程旅行'],
    [/飞猪/, '飞猪'], [/携程/, '携程'], [/去哪儿/, '去哪儿'], [/京东/, '京东'], [/拼多多/, '拼多多'],
    [/饿了么/, '饿了么'], [/淘宝闪购/, '淘宝闪购'], [/淘宝|天猫/, '淘宝'], [/电影|选座/, '电影票平台'],
    [/高德/, '高德地图'], [/华莱士/, '华莱士'], [/库迪/, '库迪咖啡'], [/肯德基/, '肯德基'],
    [/麦当劳/, '麦当劳'], [/星巴克/, '星巴克'], [/瑞幸/, '瑞幸咖啡'], [/百果园/, '百果园'],
    [/奈雪/, '奈雪的茶'], [/喜茶/, '喜茶'], [/汉堡王/, '汉堡王'], [/必胜客/, '必胜客'],
    [/快递|寄件/, '快递平台'], [/会员|卡券/, '会员权益'], [/闪购/, '闪购'],
    [/打车|顺风车/, '打车平台']
  ];
  for (const [re, name] of map) if (re.test(t)) return name;
  return fallback || '精选优惠';
}

/** 本地示例商品按需落库（小程序本地示例商品也统一走后端转链与归因） */
async function ensureSampleProduct(store, productId) {
  const id = String(productId || '').trim();
  const samples = sampleCatalog();
  const doc = samples.products && samples.products[id];
  if (!doc || isHiddenProduct(doc)) return null;
  const existing = await store.get('products', id);
  if (existing) return existing;
  const now = Date.now();
  const copy = Object.assign({}, doc, { createdAt: doc.createdAt || now, updatedAt: now });
  try {
    return await store.insert('products', id, copy);
  } catch (e) {
    if (e.code === 'CONFLICT') return store.get('products', id);
    throw e;
  }
}

async function persistClickMeta(store, clickToken, patch) {
  if (!clickToken || !patch) return;
  try {
    const log = await store.get('click_logs', clickToken);
    if (!log) return;
    await store.update('click_logs', clickToken, Object.assign({}, patch, { updatedAt: Date.now() }));
  } catch (e) { /* 归因补充字段失败不影响主流程 */ }
}

async function ensureActivityProduct(storeOrTx, activity, opts = {}) {
  const rawId = String(opts.actId || (activity && activity.actId) || String((activity && activity.id) || '').replace(/^jutuike_/, ''));
  const num = Number(rawId);
  const isJu = Number.isFinite(num) && num > 0;
  const activityId = String((activity && activity.id) || '').trim();
  // 直连活动使用独立商品记录（channelKey=直连渠道），避免与聚合渠道活动商品混用导致渠道隔离校验失败
  const directChannelKey = String(opts.channelKey || '').trim();
  const directActId = String(opts.directActId || (activity && activity.directActId) || '').trim();
  const directKey = String(directActId || activityId || rawId || 'unknown').replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 40);
  const id = directChannelKey
    ? `direct_${directChannelKey}_${directKey}`
    : (isJu ? activityProductId(num) : `activity_${activityId.replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 40) || 'unknown'}`);
  const existing = await storeOrTx.get('products', id);
  if (existing) {
    if (existing.status === 'active') return existing;
    // 活动仍在线可转链，但历史迁移把活动商品置为下架时，这里同步恢复上架，
    // 否则转链能成功、订单回传却因“商品不存在或已下架”进死信，返利无法联动
    const nowFix = Date.now();
    try {
      await storeOrTx.update('products', id, {
        status: 'active', offlineReason: null, offlineAt: null, updatedAt: nowFix
      }, { expectedVersion: existing._v });
      return (await storeOrTx.get('products', id)) || Object.assign({}, existing, { status: 'active', offlineReason: null, offlineAt: null, updatedAt: nowFix });
    } catch (e) {
      return existing;
    }
  }
  const { mapScene } = require('../integrations/jutuikeSync');
  const now = Date.now();
  const title = highValue.cleanActivityText(String((activity && activity.title) || opts.title || (isJu ? `优惠活动 ${num}` : '优惠活动'))).slice(0, 120);
  const scene = (activity && activity.scene) || mapScene({ act_name: opts.actName || title });
  const priceCents = Math.max(0, Number(opts.priceCents) || 0);
  const commissionCents = Math.max(0, Number(opts.commissionCents) || 0);
  let channelKey = directChannelKey || (isJu ? 'jutuike' : (activity && activity.channelKey) || channelKeyForPlatform(activity && activity.platform, scene) || 'jutuike');
  // 订单回传/下单要求渠道可结算：活动若挂未接入渠道则归到已接通的聚推客聚合渠道
  const ch = await storeOrTx.get('channels', channelKey);
  if (!ch || ch.status !== 'connected' || ch.guideOnly) channelKey = 'jutuike';
  const rawPlatform = String((activity && activity.platform) || '');
  const platformLabel = isJu || /合作平台|聚推客|上游|原平台/.test(rawPlatform)
    ? friendlyActivityPlatform(title)
    : (rawPlatform || '精选优惠');
  const doc = {
    id, scene, platform: platformLabel, channelKey, channelType: channelKey === 'jutuike' ? 'aggregator' : 'direct',
    title, spec: `${platformLabel}活动 · 以活动页实际规则为准`,
    priceCents, origPriceCents: priceCents, couponCents: 0,
    cGrossCents: commissionCents, feeRateBps: 0, netCCents: commissionCents,
    emoji: '', tags: [platformLabel], category: (activity && activity.category) || '',
    imageUrl: String((activity && (activity.image || activity.icon)) || '').trim(),
    status: 'active', pending: false, synthetic: true, spuKey: directChannelKey ? `ACT-${activityId}`.slice(0, 60) : (isJu ? `JUKE-${num}` : `ACT-${activityId}`.slice(0, 60)),
    sortWeight: -100, createdAt: now, updatedAt: now
  };
  if (directChannelKey) {
    doc.directChannelKey = directChannelKey;
    if (directActId) doc.directActId = directActId;
  }
  if (isJu) doc.actId = num;
  doc.activityId = activityId;
  try {
    return await storeOrTx.insert('products', id, doc);
  } catch (e) {
    if (e.code === 'CONFLICT') return storeOrTx.get('products', id);
    throw e;
  }
}

async function ensureSlot(tx, user, slotId, channelKey) {
  if (!slotId || !user) return;
  const slot = await tx.get('promotion_slots', slotId);
  if (!slot) {
    await tx.insert('promotion_slots', slotId, {
      channelKey, name: `${user.nickname || '推客'}的推广位`, ownerType: slotId === 'slot_platform' ? 'platform' : 'promoter',
      ownerId: slotId === 'slot_platform' ? null : user.id, param: `p_${user.id.slice(-8)}`, status: 'active', createdAt: Date.now()
    });
  }
}

/**
 * 直连活动转链（美团/淘宝/京东官方联盟）：按官方活动物料生成带本次 sid/clickToken 的活动入口并落点击日志，
 * 订单由对应直连渠道订单接口按 sid / subUnionId / external_id 回传归因。
 * 失败时抛错，由调用方回退聚推客聚合转链。
 */
async function createDirectActivityLink({ ctx, user, activity, platformLabel, channel, target, promoterId, slotId, referred, meta, input }) {
  const { store } = ctx;
  const adapters = require('../integrations/channelAdapters');
  const deeplink = require('./deeplink');
  const cfg = deeplink.decryptChannelConfig(ctx, channel);
  const channelKey = target.channelKey;
  const sid = 'd' + crypto.randomBytes(11).toString('hex');
  let upstream;
  if (channelKey === 'meituan') {
    upstream = await adapters.generateChannelActivityLink('meituan', {
      config: { ...cfg, appKey: cfg.appKey || cfg.appkey, secret: cfg.secret || cfg.appSecret },
      actId: target.actId, clickToken: sid,
      fetchImpl: ctx.fetchImpl, timeoutMs: ctx.channelTimeoutMs, endpoint: ctx.meituanBaseUrl
    });
  } else if (channelKey === 'taobao') {
    upstream = await adapters.generateChannelActivityLink('taobao', {
      config: cfg, activityMaterialId: target.actId || target.url, clickToken: sid, title: activity.title,
      fetchImpl: ctx.fetchImpl, timeoutMs: ctx.channelTimeoutMs
    });
  } else if (channelKey === 'jd') {
    upstream = await adapters.generateChannelActivityLink('jd', {
      config: cfg, materialId: target.url || target.actId, clickToken: sid,
      fetchImpl: ctx.fetchImpl, timeoutMs: ctx.channelTimeoutMs
    });
  } else {
    throw new Error(`直连活动渠道不支持：${channelKey}`);
  }

  const cleanTitle = highValue.cleanActivityText(activity.title) || '优惠活动';
  const tkl = String((upstream && (upstream.tpwd || upstream.copyCode)) || '').trim().slice(0, 400);
  let linkMode = 'h5';
  let actionType = 'h5';
  let actionLabel = '打开活动链接';
  let copyLabel = '复制活动链接';
  let copyCode = '';
  let url = '';
  let h5 = '';
  let mini = null;
  let note = '';
  if (channelKey === 'meituan') {
    const mp = deeplink.normalizeMiniPath((upstream && upstream.miniPath) || '');
    const h5Url = (upstream && upstream.h5) || '';
    url = h5Url; h5 = h5Url;
    if (mp && deeplink.isAllowedTargetAppId(deeplink.MEITUAN_MINI_APP_ID)) {
      linkMode = 'mini_program';
      actionType = 'direct';
      actionLabel = '去美团小程序打开活动';
      mini = { appId: deeplink.MEITUAN_MINI_APP_ID, path: mp, source: 'meituan_direct' };
      copyCode = tkl || h5Url;
      copyLabel = tkl ? '复制美团口令' : (h5Url ? '复制活动链接' : '');
      note = '已通过美团联盟直连生成专属活动入口，将直接打开美团小程序活动页，成交后订单自动同步';
    } else if (/^https?:\/\//i.test(h5Url)) {
      copyCode = h5Url;
      note = '已通过美团联盟直连生成专属活动链接，点击打开或复制到微信内打开';
    } else {
      linkMode = 'copy_code'; actionType = 'copy_code';
      copyCode = tkl;
      copyLabel = '复制美团口令';
      actionLabel = '复制口令去美团下单';
      note = '复制美团口令后打开美团 App 会自动打开活动，领券下单即可';
    }
  } else if (channelKey === 'taobao') {
    const h5Url = (upstream && (upstream.h5 || upstream.url)) || '';
    url = h5Url; h5 = h5Url;
    if (tkl) {
      linkMode = 'copy_code'; actionType = 'copy_code';
      copyLabel = '复制淘口令';
      actionLabel = `复制淘口令去${platformLabel}下单`;
      copyCode = tkl;
      note = '已通过淘宝联盟直连生成活动会场口令，复制淘口令后打开淘宝 App 会自动打开活动，领券下单即可';
    } else if (/^https?:\/\//i.test(h5Url)) {
      copyCode = h5Url;
      note = '已通过淘宝联盟直连生成活动会场链接，点击打开或复制到淘宝打开';
    } else {
      throw new Error('淘宝联盟未返回可用的活动入口');
    }
  } else {
    const h5Url = (upstream && (upstream.url || upstream.h5)) || '';
    if (!/^https?:\/\//i.test(h5Url)) throw new Error('京东联盟未返回可用的活动链接');
    url = h5Url; h5 = h5Url;
    copyCode = h5Url;
    note = '已通过京东联盟直连生成专属活动链接，点击打开或复制到京东打开';
  }

  const directActId = String(target.actId || '').trim();
  const numericActId = /^\d+$/.test(directActId) ? Number(directActId) : null;
  const product = await store.transaction(async (tx) =>
    ensureActivityProduct(tx, Object.assign({}, activity, { channelKey }), { channelKey, directActId: directActId || target.url || '' })
  );
  const now = Date.now();
  await store.transaction(async (tx) => {
    await tx.insert('click_logs', sid, {
      clickToken: sid, sid, userId: user.id, promoterId, slotId, shareOnly: false,
      channelKey, productId: product.id, activityId: activity.id, actId: numericActId,
      directActId: directActId || target.url || null,
      platform: platformLabel, linkUrl: h5 || null, referred,
      linkMode, targetAppId: mini ? mini.appId : null, miniPath: mini ? (mini.path || '') : null,
      copyCode: copyCode || null, source: `${channelKey}_activity_direct`, directSource: target.source || '',
      createdAt: now, ip: meta.ip || null, deviceId: meta.deviceId || null
    });
  });
  const ownShare = user.opened && promoterId === user.id;
  return {
    ok: true, activityId: activity.id, actId: numericActId, sid, clickToken: sid,
    linkMode, actionType, actionLabel, copyLabel,
    copyCode, copyText: copyCode, exclusiveCode: '', entryUrl: '',
    exact: false, generic: false,
    targetAppId: mini ? mini.appId : null,
    miniPath: mini ? (mini.path || '') : '',
    miniProgram: mini,
    url, h5, longUrl: h5, weAppInfo: null, miniCode: '',
    title: cleanTitle, shareText: `${cleanTitle} · ${platformLabel}专享活动，点击查看`,
    platform: platformLabel, city: String(input.city || '').trim().slice(0, 30),
    cityAdaptation: input.city ? '活动链接由官方联盟直连实时返回；当前接口不修改坐标或拼接城市参数，若活动不支持该城市，请按活动页展示为准。' : '',
    source: `${channelKey}_activity_direct`,
    directSource: target.source || '',
    note,
    sharePath: ownShare ? `/activity/${encodeURIComponent(activity.id)}?ct=${sid}` : null,
    shareMiniPath: ownShare ? `/pages/activity/activity?id=${encodeURIComponent(activity.id)}&ct=${sid}` : null
  };
}

/**
 * 聚推客活动转链：生成真实上游推广链接与 sid，并落 click_log 供订单按 sid 归因。
 * - 默认：当前用户即点击用户（自购归因）；已开通推客时同步作为分享人。
 * - share=true：只生成分享用归因凭证（好友点击后携带 ct 再次调用本接口，生成好友专属 sid 链接）。
 */
async function createActivityLink(ctx, user, activityId, input = {}, meta = {}) {
  const res = await createActivityLinkCore(ctx, user, activityId, input, meta);
  try {
    const claims = require('./claims');
    await claims.recordLinkClaim(ctx, user, res, { kind: 'activity', activityId: String(activityId || '').trim(), input: input || {} });
  } catch (e) { /* 领券记录写入失败不影响转链结果 */ }
  return res;
}

async function createActivityLinkCore(ctx, user, activityId, input = {}, meta = {}) {
  const { store } = ctx;
  if (user.riskStatus === 'frozen' || user.riskStatus === 'banned') throw forbidden('账号存在风控限制，暂不可转链');
  const id = String(activityId || '').trim();
  if (!id) throw badRequest('活动标识不合法');
  const actId = parseJutuikeActId(id);
  let activity = await store.get('activities', id);
  if (!activity && actId) activity = await store.get('activities', `jutuike_${actId}`);
  if (!activity) {
    const sample = sampleCatalog().activities && sampleCatalog().activities[id];
    if (sample) {
      try {
        activity = await store.insert('activities', id, Object.assign({}, sample));
      } catch (e) {
        if (e.code === 'CONFLICT') activity = await store.get('activities', id);
        else throw e;
      }
    }
  }
  if (!activity || isHiddenActivity(activity)) throw notFound('活动不存在或尚未同步');
  if (activity.status !== 'online') throw badRequest('活动已下线');

  const deeplink = require('./deeplink');
  const scene = activity.scene || 'ec';
  // 用户端只展示真实平台/品牌名，绝不透出聚合渠道统称
  const rawActPlatform = String(activity.platform || '').trim();
  const internalActPlatform = !rawActPlatform || /合作平台|聚推客|上游|原平台/.test(rawActPlatform);
  const platformLabel = internalActPlatform ? friendlyActivityPlatform(activity.title, '精选优惠') : rawActPlatform;
  let channelKey = actId ? 'jutuike' : (activity.channelKey || channelKeyForPlatform(platformLabel, scene) || 'jutuike');
  let channel = await store.get('channels', channelKey);
  if (!channel || channel.status !== 'connected' || channel.guideOnly) {
    if (actId) {
      if (!channel || channel.status !== 'connected') throw badRequest('活动服务暂未开通，请稍后再试');
      throw badRequest('该活动暂不支持转链，请稍后再试');
    }
    channel = await store.get('channels', 'jutuike');
    channelKey = 'jutuike';
  }

  const product = await store.transaction(async (tx) => ensureActivityProduct(tx, Object.assign({}, activity, { channelKey })));

  let promoterId = null;
  let slotId = 'slot_platform';
  let referred = false;
  const refToken = String(input.clickToken || '').trim();
  if (refToken) {
    const ref = await store.get('click_logs', refToken);
    if (ref && ref.promoterId && ref.promoterId !== user.id && !ref.userIdFrozen) {
      promoterId = ref.promoterId;
      slotId = ref.slotId || `slot_${promoterId}`;
      referred = true;
    }
  }
  if (!promoterId && user.opened) {
    promoterId = user.id;
    slotId = `slot_${user.id}`;
  }
  if (promoterId && slotId === `slot_${promoterId}`) {
    const promoter = await store.get('users', promoterId);
    await store.transaction(async (tx) => ensureSlot(tx, promoter || user, slotId, channelKey));
  }
  // 通过推客分享的链接进入活动：自动绑定上下级关系（15 天内有订单续期，超期自动解绑）
  if (referred && promoterId && promoterId !== user.id) {
    try { await require('./promoters').autoBindByPromoter(ctx, user, promoterId, meta, 'share_activity'); } catch (e) {}
  }

  // 未开通推客不可生成分享归因凭证（引导先 0 元开通推客再分享赚佣金）
  if (input.share === true && !user.opened) throw forbidden('请先 0 元开通推客后再分享赚佣金');
  // 分享凭证：不消耗上游转链，好友进入后带 ct 再换取真实归因链接
  if (input.share === true && user.opened) {
    const shareToken = 'r' + crypto.randomBytes(11).toString('hex');
    await store.transaction(async (tx) => {
      await tx.insert('click_logs', shareToken, {
        clickToken: shareToken, sid: shareToken, userId: null, promoterId: user.id, slotId: `slot_${user.id}`,
        shareOnly: true, channelKey, productId: product.id, activityId: activity.id, actId: actId || null,
        platform: platformLabel, createdAt: Date.now(), ip: meta.ip || null, deviceId: meta.deviceId || null
      });
    });
    const cleanTitle = highValue.cleanActivityText(activity.title);
    const shareText = `${cleanTitle} · ${platformLabel}专享活动，点击查看`;
    return {
      ok: true, activityId: activity.id, actId: actId || null, shareOnly: true, clickToken: shareToken,
      sharePath: `/activity/${encodeURIComponent(activity.id)}?ct=${shareToken}`,
      miniPath: `/pages/activity/activity?id=${encodeURIComponent(activity.id)}&ct=${shareToken}`,
      title: cleanTitle, shareText, platform: platformLabel,
      note: '好友通过分享路径进入后下单，成交订单计入分享人'
    };
  }

  // 能直连的官方活动优先直连（美团/淘宝/京东官方联盟转链），聚推客仅作兜底
  const directTarget = directActivities.resolveDirectActivityTarget(activity);
  if (directTarget) {
    const directChannel = directTarget.channelKey === channelKey ? channel : ((await store.get('channels', directTarget.channelKey)) || null);
    if (directChannel && directChannel.status === 'connected' && !directChannel.guideOnly) {
      try {
        return await createDirectActivityLink({
          ctx, user, activity, platformLabel, channel: directChannel, target: directTarget,
          promoterId, slotId, referred, meta, input
        });
      } catch (e) {
        // 官方活动下架/接口异常/权限未开通：自动回退聚推客聚合转链，避免用户无法打开活动
        if (!actId) throw e;
        console.warn(JSON.stringify({
          level: 'warn', msg: 'activity direct link fallback', activityId: activity.id,
          channelKey: directTarget.channelKey, directActId: directTarget.actId || directTarget.url || '',
          reason: String((e && e.message) || e).slice(0, 200)
        }));
      }
    }
  }

  // 聚推客活动：真实上游转链 + sid 归因
  if (actId) {
    const apiKey = getApiKey(ctx, channel);
    const sid = 's' + crypto.randomBytes(11).toString('hex');
    let upstream;
    try {
      upstream = await client(ctx).generateLink({ apiKey, sid, actId });
    } catch (e) {
      const msg = String((e && e.message) || '');
      // 上游已下架 / 暂停推广的活动：自动标记下线，避免用户反复点到死活动
      if (/未找到.*活动|暂停推广|已下线|活动结束|活动过期|活动不存在|数据返回失败/.test(msg)) {
        try {
          await store.transaction(async (tx) => {
            const cur = await tx.get('activities', activity.id);
            if (cur && cur.status !== 'offline') {
              await tx.update('activities', activity.id, { status: 'offline', offlineReason: 'upstream_unavailable', updatedAt: Date.now() }, { expectedVersion: cur._v });
            }
          });
        } catch (err) { /* 标记失败不影响返回提示 */ }
        throw badRequest('该活动已结束或暂停推广，请返回选择其他活动');
      }
      // 上游异常（网络/接口/数据异常）：优先回退活动/平台配置小程序或活动配置的 h5/口令，避免返回不可用链接
      const fbExtraAllowed = [
        channel.config && channel.config.wxAppId, channel.config && channel.config.miniAppId,
        activity.mirrorAppId, activity.miniAppId
      ].filter(Boolean);
      const fbMini = deeplink.resolveActivityPlatformMini(platformLabel, {}, {
        appId: activity.mirrorAppId || activity.miniAppId || '',
        miniPath: activity.mirrorPath || activity.miniPath || '',
        extraAppIds: fbExtraAllowed
      });
      const fbH5 = String(activity.jumpUrl || activity.h5Url || activity.entryUrl || '').trim();
      const fbCode = String(activity.copyCode || activity.tpwd || '').trim().slice(0, 400);
      if (fbMini || /^https?:\/\//i.test(fbH5) || fbCode) {
        const fbSid = 'f' + crypto.randomBytes(11).toString('hex');
        const fbNow = Date.now();
        let fbLinkMode = 'h5';
        let fbMiniObj = null;
        let fbCopyCode = '';
        if (fbMini) {
          fbLinkMode = 'mini_program';
          fbMiniObj = { appId: fbMini.appId, path: fbMini.path || '', source: fbMini.source || 'activity_fallback' };
          fbCopyCode = fbCode || fbH5 || '';
        } else if (/^https?:\/\//i.test(fbH5)) {
          fbCopyCode = fbH5;
        } else {
          fbLinkMode = 'copy_code';
          fbCopyCode = fbCode;
        }
        await store.transaction(async (tx) => {
          await tx.insert('click_logs', fbSid, {
            clickToken: fbSid, sid: fbSid, userId: user.id, promoterId, slotId, shareOnly: false,
            channelKey: 'jutuike', productId: product.id, activityId: activity.id, actId,
            platform: platformLabel, linkUrl: /^https?:\/\//i.test(fbH5) ? fbH5 : null, referred,
            linkMode: fbLinkMode, targetAppId: fbMiniObj ? fbMiniObj.appId : null,
            miniPath: fbMiniObj ? (fbMiniObj.path || '') : null, copyCode: fbCopyCode || null,
            source: 'jutuike_act_fallback', createdAt: fbNow, ip: meta.ip || null, deviceId: meta.deviceId || null
          });
        });
        const cleanTitle = highValue.cleanActivityText(activity.title);
        const fbIsMini = fbLinkMode === 'mini_program';
        const fbCity = String(input.city || '').trim().slice(0, 30);
        return {
          ok: true, activityId: activity.id, actId, sid: fbSid, clickToken: fbSid,
          linkMode: fbLinkMode,
          actionType: fbIsMini ? 'direct' : (fbLinkMode === 'copy_code' ? 'copy_code' : 'h5'),
          actionLabel: fbIsMini ? `去${platformLabel}小程序打开活动` : (fbLinkMode === 'copy_code' ? `复制口令去${platformLabel}下单` : '打开活动链接'),
          copyLabel: fbIsMini ? (fbCopyCode ? '复制活动链接' : '') : (fbLinkMode === 'copy_code' ? '复制口令' : '复制活动链接'),
          copyCode: fbCopyCode, copyText: fbCopyCode, exclusiveCode: '', entryUrl: fbH5,
          exact: false, generic: false,
          targetAppId: fbMiniObj ? fbMiniObj.appId : null,
          miniPath: fbMiniObj ? (fbMiniObj.path || '') : '',
          miniProgram: fbMiniObj,
          url: fbIsMini ? '' : fbH5, h5: fbIsMini ? '' : fbH5, longUrl: fbH5,
          weAppInfo: null, miniCode: '',
          title: cleanTitle, shareText: `${cleanTitle} · ${platformLabel}专享活动，点击查看`,
          platform: platformLabel, city: fbCity,
          cityAdaptation: input.city ? '活动通道异常时已回退平台配置入口；活动链接由上游实时返回，当前接口不修改坐标或拼接城市参数。' : '',
          source: 'jutuike_act_fallback',
          note: fbIsMini
            ? `活动通道暂时异常，已切换为${platformLabel}小程序入口，成交后订单状态会自动同步`
            : `活动通道暂时异常，已切换为备用活动入口，请稍后重试或返回选择其他活动`,
          sharePath: user.opened && promoterId === user.id ? `/activity/${encodeURIComponent(activity.id)}?ct=${fbSid}` : null,
          shareMiniPath: user.opened && promoterId === user.id ? `/pages/activity/activity?id=${encodeURIComponent(activity.id)}&ct=${fbSid}` : null
        };
      }
      if (/系统繁忙|稍后重试|timeout|超时/i.test(msg)) throw badRequest('活动通道繁忙，请稍后重试');
      throw badRequest('活动服务暂时不可用，请稍后重试');
    }
    const link = upstream || {};
    const h5 = link.h5 || link.url || '';
    const longUrl = link.long_h5 || link.longUrl || h5;
    const weAppInfo = link.we_app_info || link.weAppInfo || null;
    const miniCode = link.miniCode || link.mini_code || link.mini_code_url || '';
    const tkl = String(link.tkl || link.tpwd || link.kouling || '').trim().slice(0, 400);
    const urlForOpen = h5 || longUrl || '';
    if (!urlForOpen && !weAppInfo && !miniCode && !tkl) throw badRequest('该活动暂不可用，请返回选择其他活动');

    const now = Date.now();
    // 活动/渠道配置允许的白名单 appId（活动 mirrorAppId/miniAppId 与渠道 wxAppId/miniAppId）
    const extraAllowedAppIds = [
      channel.config && channel.config.wxAppId, channel.config && channel.config.miniAppId,
      activity.mirrorAppId, activity.miniAppId
    ].filter(Boolean);
    const activityMiniOpts = {
      appId: activity.mirrorAppId || activity.miniAppId || '',
      miniPath: activity.mirrorPath || activity.miniPath || '',
      extraAppIds: extraAllowedAppIds
    };
    // 上游 we_app_info 健壮性：缺 appId / 缺 path / appId 不在白名单时均视为不可用，回退 h5 / copy_code
    const parsedUpstreamMini = deeplink.parseWeAppInfo(weAppInfo, link.app_id || link.appId || '');
    let miniIssue = '';
    let mini = null;
    if (parsedUpstreamMini) {
      if (!deeplink.isAllowedTargetAppId(parsedUpstreamMini.appId, extraAllowedAppIds)) miniIssue = 'appid_not_allowed';
      else if (!parsedUpstreamMini.path) miniIssue = 'missing_path';
      else mini = parsedUpstreamMini;
    } else if (weAppInfo || link.app_id || link.appId) {
      miniIssue = 'invalid_we_app_info';
    }
    const isMeituanTkl = !!tkl && /美团/.test(tkl);
    const isTaobaoTkl = !!tkl && !isMeituanTkl && /淘宝|天猫|闪购|￥|淘口令|口~令/.test(tkl);
    let displayPlatform = platformLabel;
    let linkMode = 'h5';
    let actionType = 'h5';
    let actionLabel = '打开活动链接';
    let copyLabel = '复制活动链接';
    let copyCode = '';
    let note = '点击打开活动链接，可在微信内直接打开；也可复制链接在微信内粘贴点击打开';
    const applyTklCopy = () => {
      linkMode = 'copy_code';
      actionType = 'copy_code';
      copyCode = tkl;
      copyLabel = isMeituanTkl ? '复制美团口令' : '复制口令';
      actionLabel = `复制口令去${displayPlatform}下单`;
      note = `复制口令后打开${displayPlatform} App 会自动打开活动，领券下单即可`;
    };
    const applyH5Fallback = (reasonText) => {
      linkMode = 'h5';
      actionType = 'h5';
      actionLabel = '打开活动链接';
      copyLabel = '复制活动链接';
      copyCode = urlForOpen;
      note = reasonText || '点击打开活动链接，可在微信内直接打开；也可复制链接在微信内粘贴点击打开';
    };
    const applyPlatformMini = (platformMini, customNote) => {
      mini = { appId: platformMini.appId, path: platformMini.path || '', source: platformMini.source || 'platform_route' };
      linkMode = 'mini_program';
      actionType = 'direct';
      actionLabel = `去${platformLabel}小程序打开活动`;
      copyCode = tkl || urlForOpen || '';
      copyLabel = tkl ? (isMeituanTkl ? '复制美团口令' : '复制口令') : (urlForOpen ? '复制活动链接' : '');
      note = customNote || `将直接打开${platformLabel}小程序，在活动页领券下单，成交后订单状态会自动同步`;
    };

    if (mini) {
      linkMode = 'mini_program';
      actionType = 'direct';
      actionLabel = '打开活动小程序';
      copyCode = tkl || urlForOpen || '';
      copyLabel = tkl ? (isMeituanTkl ? '复制美团口令' : '复制口令') : (urlForOpen ? '复制活动链接' : '');
      note = '已生成专属活动入口，将直接打开对应平台小程序，成交后订单状态会自动同步';
    } else if (isTaobaoTkl) {
      // 淘宝/淘宝闪购在微信内无小程序，优先使用聚合上游口令牌（复制后打开 App 自动跳到活动页）
      const isShangou = /闪购|饿了么/.test(`${platformLabel}${activity.title || ''}${longUrl}${h5}${tkl}`);
      displayPlatform = isShangou ? '淘宝闪购' : '淘宝';
      linkMode = 'copy_code';
      actionType = 'copy_code';
      copyCode = tkl;
      copyLabel = '复制淘口令';
      actionLabel = `复制淘口令去${displayPlatform}下单`;
      note = `复制淘口令后打开${displayPlatform} App 会自动打开活动，领券下单即可`;
      miniIssue = '';
    } else {
      const platformMini = deeplink.resolveActivityPlatformMini(platformLabel, { url: h5, longUrl }, activityMiniOpts);
      if (miniIssue) {
        // 上游下发的小程序信息异常：优先回退真实 h5 / 口令，其次才用平台/活动配置小程序兜底
        if (urlForOpen || tkl) {
          if (urlForOpen) applyH5Fallback('活动小程序信息暂不可用，已切换为活动链接：点击打开或复制链接在微信内打开');
          else applyTklCopy();
        } else if (platformMini) {
          applyPlatformMini(platformMini, `活动小程序信息暂不可用，已切换为${platformLabel}小程序入口`);
        } else {
          throw badRequest('该活动暂不可用，请返回选择其他活动');
        }
      } else if (platformMini) {
        applyPlatformMini(platformMini, platformMini.source === 'brand_route'
          ? `将打开${platformLabel}品牌点餐小程序，任意城市均可下单，具体活动以页面展示为准`
          : '');
      } else if (tkl) {
        applyTklCopy();
      } else if (urlForOpen) {
        applyH5Fallback();
      }
    }

    // 美团霸王餐 / 试吃官 / 赏金红包等部分聚推客活动，上游转链本身不携带本平台 sid（仅按活动/账号归因），
    // 在活动提示中明确告知用户需在打开的美团小程序内直接下单，避免退出后到美团 App 下单导致跟单失效
    let linkCarriesSid = false;
    try { linkCarriesSid = JSON.stringify({ h5, longUrl, appId: link.app_id || link.appId || '', weAppInfo: weAppInfo || null, tkl: tkl || '', miniCode: miniCode || '' }).includes(sid); } catch (e) { linkCarriesSid = false; }
    if (!linkCarriesSid && /美团/.test(displayPlatform)) {
      note = `${note}；该活动上游链接不带单次归因 sid，请在打开的美团小程序内直接完成下单（退出后改到美团 App 下单可能无法跟踪订单，订单回传也可能延迟）`;
    }

    await store.transaction(async (tx) => {
      await tx.insert('click_logs', sid, {
        clickToken: sid, sid, userId: user.id, promoterId, slotId, shareOnly: false,
        channelKey: 'jutuike', productId: product.id, activityId: activity.id, actId,
        platform: displayPlatform, linkUrl: urlForOpen || null, referred,
        linkMode, targetAppId: mini ? mini.appId : null, miniPath: mini ? (mini.path || '') : null,
        copyCode: copyCode || null, source: 'jutuike_act',
        targetSource: mini ? (mini.source || '') : '',
        createdAt: now, ip: meta.ip || null, deviceId: meta.deviceId || null
      });
    });

    const cleanTitle = highValue.cleanActivityText(activity.title);
    const shareText = `${cleanTitle} · ${displayPlatform}专享活动，点击查看`;
    const ownShare = user.opened && promoterId === user.id;
    return {
      ok: true, activityId: activity.id, actId, sid, clickToken: sid,
      linkMode, actionType, actionLabel, copyLabel,
      copyCode, copyText: copyCode, exclusiveCode: '', entryUrl: '',
      exact: false, generic: false,
      targetAppId: mini ? mini.appId : null,
      miniPath: mini ? (mini.path || '') : '',
      miniProgram: mini || null,
      url: urlForOpen, h5: urlForOpen, longUrl, weAppInfo, miniCode,
      title: cleanTitle, shareText, platform: displayPlatform,
      city: String(input.city || '').trim().slice(0, 30),
      cityAdaptation: input.city ? '活动链接由上游实时返回；当前接口不修改坐标或拼接城市参数。若活动不支持该城市，请按上游页面展示为准。' : '',
      source: 'jutuike_act',
      miniSource: mini ? (mini.source || '') : '',
      // 仅当该 sid 的分享人就是当前用户时才可作为“好友分享路径”复用；经他人分享进入时归因属于原分享人，禁止二次转发抢占归因
      sharePath: ownShare ? `/activity/${encodeURIComponent(activity.id)}?ct=${sid}` : null,
      shareMiniPath: ownShare ? `/pages/activity/activity?id=${encodeURIComponent(activity.id)}&ct=${sid}` : null,
      note
    };
  }

  // 普通 / 本地活动：按配置生成可执行归因链接（点击即可跳转或复制带归因口令 / 专属码）
  const now = Date.now();
  const clickToken = 'a' + crypto.randomBytes(11).toString('hex');
  const isTaobaoLabel = /^淘宝/.test(platformLabel) || /^天猫/.test(platformLabel) || channelKey === 'taobao';
  const title = highValue.cleanActivityText(activity.title) || '优惠活动';
  const shareText = `${title} · ${platformLabel}专享活动，点击查看`;
  const shareFields = (user.opened && promoterId === user.id)
    ? {
      sharePath: `/activity/${encodeURIComponent(activity.id)}?ct=${clickToken}`,
      shareMiniPath: `/pages/activity/activity?id=${encodeURIComponent(activity.id)}&ct=${clickToken}`
    }
    : { sharePath: null, shareMiniPath: null };
  const baseClick = {
    clickToken, sid: clickToken, userId: user.id, promoterId, slotId, shareOnly: false,
    channelKey, productId: product.id, activityId: activity.id, actId: null,
    platform: platformLabel, referred, createdAt: now, ip: meta.ip || null, deviceId: meta.deviceId || null
  };

  // 1) 淘宝系活动：只允许淘口令，禁止专属码 / 商品名 / 入口链接冒充
  if (isTaobaoLabel) {
    const code = String(activity.copyCode || activity.tpwd || activity.taoCode || '').trim();
    const copyLabel = '复制淘口令';
    const showLabel = platformLabel === '合作平台' ? '淘宝' : platformLabel;
    const actionLabel = `复制淘口令去${showLabel}下单`;
    await store.transaction(async (tx) => {
      await tx.insert('click_logs', clickToken, Object.assign({}, baseClick, {
        linkMode: 'copy_code', copyCode: code || null, tpwd: code || null, copyLabel, actionLabel, source: 'activity_taobao'
      }));
    });
    return {
      ok: true, activityId: activity.id, sid: clickToken, clickToken,
      linkMode: 'copy_code', actionType: 'copy_code', actionLabel, copyLabel,
      copyCode: code, copyText: code, exclusiveCode: '', entryUrl: '',
      targetAppId: null, miniPath: '', miniProgram: null,
      url: '', h5: '', title, shareText, platform: showLabel, source: 'activity_taobao',
      note: code ? '打开淘宝 App 粘贴淘口令即可领券下单' : '暂未获取到淘口令，请稍后重试',
      message: code ? '' : '暂未获取到淘口令，请稍后重试',
      ...shareFields
    };
  }

  // 1.5) 抖音手工口令活动（运营精选口令）：原样返回口令，复制后打开抖音 App 自动识别
  const isDouyinLabel = /^抖音/.test(platformLabel);
  const dyCode = String(activity.copyCode || '').trim();
  if (isDouyinLabel && dyCode) {
    const copyLabel = activity.copyLabel || '复制抖音口令';
    const actionLabel = '复制抖音口令去抖音下单';
    const dyEntry = /^https?:\/\//i.test(String(activity.entryUrl || '')) ? String(activity.entryUrl).trim() : '';
    await store.transaction(async (tx) => {
      await tx.insert('click_logs', clickToken, Object.assign({}, baseClick, {
        linkMode: 'copy_code', copyCode: dyCode, copyLabel, actionLabel,
        entryUrl: dyEntry || null, source: 'activity_douyin_code'
      }));
    });
    return {
      ok: true, activityId: activity.id, sid: clickToken, clickToken,
      linkMode: 'copy_code', actionType: 'copy_code', actionLabel, copyLabel,
      copyCode: dyCode, copyText: dyCode, exclusiveCode: '', entryUrl: dyEntry,
      targetAppId: null, miniPath: '', miniProgram: null,
      url: dyEntry, h5: dyEntry, title, shareText, platform: '抖音', source: 'activity_douyin_code',
      note: '复制口令后打开抖音 App 会自动打开对应商品或活动，领券下单即可',
      ...shareFields
    };
  }

  // 2) 配置化小程序直达（美团等）
  let miniTarget = null;
  try {
    const targetChannelKey = /^美团/.test(platformLabel) ? 'meituan' : channelKey;
    const targetChannel = targetChannelKey === channelKey ? channel : ((await store.get('channels', targetChannelKey)) || channel);
    miniTarget = deeplink.resolveConfiguredMiniTarget({
      channelKey: targetChannelKey, platform: platformLabel,
      mirrorAppId: activity.mirrorAppId || activity.miniAppId || '',
      miniPath: activity.mirrorPath || activity.miniPath || ''
    }, targetChannel, clickToken);
  } catch (e) { miniTarget = null; }
  // 通用小程序直达（未携带任何上游归因参）不再放行，避免用户下单后无法记录返利归因
  if (miniTarget && hasTrackedParams(miniTarget)) {
    const fallbackCode = exclusiveCodeFor(platformLabel, clickToken);
    const entryUrl = String(activity.entryUrl || deeplink.platformEntryUrl(platformLabel) || '').trim();
    await store.transaction(async (tx) => {
      await tx.insert('click_logs', clickToken, Object.assign({}, baseClick, {
        linkMode: 'mini_program', targetAppId: miniTarget.targetAppId, miniPath: miniTarget.miniPath || '',
        exclusiveCode: fallbackCode, copyCode: fallbackCode, copyLabel: '复制专属码',
        actionLabel: `去${platformLabel}小程序下单`, entryUrl: entryUrl || null, source: miniTarget.source, exact: false
      }));
    });
    const miniProgram = { appId: miniTarget.targetAppId, path: miniTarget.miniPath || '' };
    return {
      ok: true, activityId: activity.id, sid: clickToken, clickToken,
      linkMode: 'mini_program', actionType: 'direct', exact: false, generic: false,
      actionLabel: `去${platformLabel}小程序下单`, copyLabel: '复制专属码',
      copyCode: fallbackCode, copyText: fallbackCode, exclusiveCode: fallbackCode, entryUrl,
      targetAppId: miniProgram.appId, miniPath: miniProgram.path, miniProgram,
      url: entryUrl, h5: entryUrl, title, shareText, platform: platformLabel,
      source: miniTarget.source,
      note: miniTarget.note || `将打开${platformLabel}活动页，支付与售后由商家平台提供`,
      ...shareFields
    };
  }

  // 3) 运营配置的手工 H5 地址：对方不识别本平台归因参，用户下单无法自动归因，不再提供无归因入口
  const h5Url = String(activity.jumpUrl || activity.h5Url || activity.url || '').trim();
  if (/^https?:\/\//i.test(h5Url)) {
    throw badRequest('该活动暂不支持可返利购买通道，请选择其他活动');
  }

  // 4) 其他平台：无法生成带上游归因的转链时，不再下发无归因专属码 / 入口
  throw badRequest('该活动暂不支持可返利购买通道，请选择其他活动');
}

function productActId(product) {
  const direct = Number(product && product.actId);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const m = /^jutuike_(\d+)$/.exec(String((product && product.id) || '').trim());
  return m ? Number(m[1]) : null;
}

/**
 * 聚推客电商聚合转链（京东 / 淘宝）：
 * - 用本次点击 clickToken 作为 sid 调聚合转链接口，订单回传统一订单时按 sid 精确归因；
 * - 京东返回京东小程序指定商品路径；淘宝优先淘口令，转链不可用时回退商品页可点击链接。
 * - 京东直连商品也可用其 jingfen itemId（物料编码）兜底转链；直连转链权限开通后可切回纯直连。
 */
async function createJutuikeEcommerceLink(ctx, user, product, platformLabel, input, meta, createAttribution, convOpts = {}) {
  const { store } = ctx;
  const deeplink = require('./deeplink');
  const label = platformLabel || (String(product.platform || '').indexOf('淘') >= 0 ? '淘宝' : (String(product.platform || '').indexOf('抖音') >= 0 ? '抖音' : '京东'));
  const source = String(convOpts.source || product.goodsSource || (label === '淘宝' ? 'taobao' : (label.indexOf('抖音') >= 0 ? 'douyin' : 'jd'))).toLowerCase();
  const goodsId = String(
    convOpts.goodsId || product.goodsId || product.itemId || product.externalId ||
    (source === 'taobao' ? (product.platformItemId || '') : '')
  ).trim();
  if (!goodsId) throw badRequest('商品信息不完整，请稍后重试');
  const channel = await store.get('channels', 'jutuike');
  if (!channel || channel.status !== 'connected' || channel.guideOnly) {
    throw badRequest('该商品购买通道暂未开通，请稍后再试');
  }
  const cfg = channel.config || {};
  const pubId = String(cfg.pubId || cfg.enterpriseAccount || '').replace(/[^\d]/g, '');
  if (!pubId) throw badRequest('该商品购买通道暂未配置，请联系运营');
  const clickToken = await createAttribution();
  if (!clickToken) throw badRequest('点击记录创建失败，请稍后重试');

  let data;
  try {
    if (source === 'douyin') {
      // 抖音精选联盟商品转链：返回抖音口令 / deeplink（微信内以复制口令引导去抖音 App 下单）
      const dFn = (ctx.jutuikeClient && typeof ctx.jutuikeClient.convertDouyinEcGoods === 'function')
        ? ctx.jutuikeClient.convertDouyinEcGoods
        : jutuike.convertDouyinEcGoods;
      const raw = await dFn({
        pubId, goodsId, sid: clickToken,
        fetchImpl: ctx.fetchImpl, timeoutMs: ctx.channelTimeoutMs, baseUrl: ctx.jutuikeActBaseUrl
      });
      data = {
        dy_password: raw.dy_password || raw.dyPassword || '',
        dy_deeplink: raw.dy_deeplink || raw.dyDeeplink || '',
        url: raw.share_link || raw.url || ''
      };
    } else {
      const fn = (ctx.jutuikeClient && typeof ctx.jutuikeClient.convertEcommerceGoods === 'function')
        ? ctx.jutuikeClient.convertEcommerceGoods
        : jutuike.convertEcommerceGoods;
      data = await fn({
        pubId, source, goodsId, sid: clickToken,
        fetchImpl: ctx.fetchImpl, timeoutMs: ctx.channelTimeoutMs, baseUrl: ctx.jutuikeActBaseUrl
      });
    }
  } catch (e) {
    const msg = String((e && e.message) || '');
    const isTaobao = source === 'taobao' || /^淘宝|^天猫/.test(label);
    if (isTaobao) {
      // 淘宝必须走可归因的淘口令：转链不可用时不再返回无归因的商品页链接，避免用户下单后无法返利
      throw badRequest('淘宝转链通道维护中，暂时无法生成淘口令，请稍后再试');
    }
    if (source === 'douyin') throw badRequest('抖音商品购买口令暂时无法生成，请稍后再试');
    if (/超时|timeout/i.test(msg)) throw badRequest('生成购买链接超时，请稍后重试');
    throw badRequest(`${label}商品购买链接暂时无法生成，请稍后再试`);
  }

  const mini = deeplink.parseWeAppInfo(data.we_app_info || data.weAppInfo || {}, data.app_id || '');
  const h5 = String(data.url || data.h5 || '').trim().slice(0, 500);
  const code = String(data.dy_password || data.tpwd || data.tkl || data.kouling || data.copyCode || (data.couponInfo && (data.couponInfo.tpwd || data.couponInfo.kouling)) || '')
    .trim().slice(0, 400);
  const srcTag = 'jutuike_ecommerce';
  const persist = (patch) => persistClickMeta(store, clickToken, Object.assign({
    platform: label, channelKey: 'jutuike', goodsId, goodsSource: source, source: srcTag
  }, patch));

  if (mini && mini.appId) {
    const actionLabel = `去${label}购买`;
    await persist({
      linkMode: 'mini_program', targetAppId: mini.appId, miniPath: mini.path || '',
      actionLabel, exact: true, ...(h5 ? { entryUrl: h5 } : {})
    });
    return {
      ok: true, linkMode: 'mini_program', generic: false, exact: true, actionType: 'direct', actionLabel,
      productId: product.id, platform: label, title: product.title, channelKey: 'jutuike',
      targetAppId: mini.appId, miniPath: mini.path || '',
      miniProgram: { appId: mini.appId, path: mini.path || '' },
      url: h5, h5, fallbackUrl: h5, clickToken, source: srcTag,
      couponInfo: data.couponInfo || null,
      note: `将打开${label}小程序中已选好的商品，支付与售后由商家平台提供`
    };
  }

  if (code) {
    const isDouyin = source === 'douyin' || source === 'douyin_local' || label.indexOf('抖音') >= 0;
    const targetApp = isDouyin ? '抖音' : label;
    const copyLabel = isDouyin ? '复制抖音口令' : '复制淘口令';
    const actionLabel = `${copyLabel}去${targetApp}下单`;
    await persist({
      linkMode: 'copy_code', copyCode: code, copyText: code, ...(isDouyin ? {} : { tpwd: code }),
      copyLabel, actionLabel, exact: true, ...(h5 ? { entryUrl: h5 } : {})
    });
    return {
      ok: true, linkMode: 'copy_code', generic: false, exact: true, actionType: 'copy_code', actionLabel,
      copyLabel, copyCode: code, copyText: code,
      productId: product.id, platform: label, title: product.title, channelKey: 'jutuike',
      url: h5, h5, itemUrl: h5, clickToken, source: srcTag,
      couponInfo: data.couponInfo || null,
      message: isDouyin
        ? `已生成${label}口令，复制后打开抖音 App 下单`
        : `已生成${label}商品口令，复制后打开${label} App 下单`
    };
  }

  if (h5) {
    const actionLabel = `去${label}购买`;
    await persist({ linkMode: 'h5', actionLabel, exact: true, entryUrl: h5 });
    return {
      ok: true, linkMode: 'h5', generic: false, exact: true, actionType: 'direct', actionLabel,
      productId: product.id, platform: label, title: product.title, channelKey: 'jutuike',
      url: h5, h5, fallbackUrl: h5, clickToken, source: srcTag,
      couponInfo: data.couponInfo || null,
      message: `已生成${label}商品购买链接，点击链接即可在微信内打开下单`
    };
  }

  if (source === 'taobao') throw badRequest('淘宝商品暂时无法生成购买链接，请稍后再试');
  throw badRequest(`${label}商品购买链接暂时无法生成，请稍后再试`);
}

/**
 * 淘宝直连转链失败时的聚推客兜底：按商品标题在本地聚推客淘宝商品中匹配，未命中再实时搜索聚推客，
 * 仅用于「直连不了的少量商品」，尽量复用同一个 clickToken 完成归因。
 */
async function resolveJutuikeTaobaoFallbackGoods(ctx, product) {
  const { store } = ctx;
  const norm = (s) => String(s || '').replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '').slice(0, 16);
  const title = String(product.title || '').trim();
  const target = norm(title);
  if (!target) return '';
  // 1) 实时调用聚推客搜索优先（仅按商品标题找同款，不向用户展示搜索结果）：
  //    直连淘宝商品每次点击都可能走本兜底，不能先扫本地商品大表（百万级商品上标题搜索会拖慢转链）
  try {
    const jtkCh = await store.get('channels', 'jutuike');
    if (jtkCh && jtkCh.status === 'connected' && !jtkCh.guideOnly) {
      const cfg = jtkCh.config || {};
      const pubId = String(cfg.pubId || cfg.enterpriseAccount || '').replace(/[^\d]/g, '');
      if (pubId) {
        const jtk = require('../integrations/jutuike');
        const sid = String(cfg.sid || 'suanli').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || 'suanli';
        const srcFn = (ctx.jutuikeClient && typeof ctx.jutuikeClient.searchEcommerceGoods === 'function') ? ctx.jutuikeClient.searchEcommerceGoods : jtk.searchEcommerceGoods;
        const res = await srcFn({
          pubId, sid, keyword: title.slice(0, 20), source: 'taobao', page: 1, pageSize: 10,
          fetchImpl: ctx.fetchImpl, timeoutMs: ctx.channelTimeoutMs, baseUrl: ctx.jutuikeActBaseUrl
        });
        const arr = (res && res.items) || [];
        const best = arr.find(x => {
          const n = norm(x.title || x.goodsName || x.goods_name || '');
          return n && (n.includes(target.slice(0, 8)) || target.includes(n.slice(0, 8)));
        }) || arr[0];
        const gid = String((best && (best.goodsId || best.goods_id || best.itemId || best.item_id)) || '').trim();
        if (gid) return gid;
      }
    }
  } catch (e) { /* 实时搜索失败再尝试本地匹配 */ }
  // 2) 本地（含 direct_replaced 的聚推客淘宝商品）按标题匹配：跳过 COUNT、限制执行时间，避免大表搜索拖死请求
  try {
    const words = title.replace(/[【】\[\]（）()【】]/g, ' ').split(/\s+/).filter(Boolean).slice(0, 2).join(' ');
    const q = await store.query('products', {
      where: { channelKey: 'jutuike' },
      search: { keyword: words || title.slice(0, 12), fields: ['title'] },
      limit: 30, skipCount: true, maxExecutionMs: 1500
    });
    const hit = ((q && q.items) || []).find(p => {
      const src = String(p.goodsSource || '').toLowerCase();
      const isTb = src === 'taobao' || /^(淘宝|天猫)/.test(String(p.platform || '').trim());
      if (!isTb) return false;
      const gid = String(p.goodsId || p.itemId || p.platformItemId || '').trim();
      if (!gid) return false;
      const n = norm(p.title);
      return n && (n === target || n.includes(target.slice(0, 10)) || target.includes(n.slice(0, 10)));
    });
    if (hit) return String(hit.goodsId || hit.itemId || hit.platformItemId || '').trim();
  } catch (e) { /* 本地匹配失败返回空，由调用方走降级 */ }
  return '';
}

/**
 * 抖音团购商品转链：用本次点击 sid 调抖音团购口令接口，订单回流本地生活订单接口后按 sid 精确归因。
 * 微信内不支持直达抖音 App，统一返回抖音口令（copy_code）+ H5 详情页兜底。
 */
async function createDouyinLocalLink(ctx, user, product, input, meta, createAttribution) {
  const { store } = ctx;
  const channel = await store.get('channels', 'jutuike');
  if (!channel || channel.status !== 'connected' || channel.guideOnly) {
    throw badRequest('该商品购买通道暂未开通，请稍后再试');
  }
  const cfg = channel.config || {};
  const apiKey = decryptField(cfg.apiKey, ctx.config.fieldKey);
  const pubId = String(cfg.pubId || cfg.enterpriseAccount || '').replace(/[^\d]/g, '');
  if (!apiKey || (!pubId && !(ctx.jutuikeClient && typeof ctx.jutuikeClient.convertDouyinLocalProduct === 'function'))) {
    throw badRequest('该商品购买通道暂未配置，请联系运营');
  }
  const goodsId = String(product.goodsId || product.platformItemId || product.itemId || '').trim();
  if (!goodsId) throw badRequest('商品信息不完整，请稍后重试');
  const clickToken = await createAttribution();
  if (!clickToken) throw badRequest('点击记录创建失败，请稍后重试');
  // 抖音团购接口 sid 仅保留 20 位字母数字，点击日志同步记录截断后的 sid，回传时才能精确命中
  const safeSid = String(clickToken).replace(/[^a-zA-Z0-9]/g, '').slice(0, 20);
  if (safeSid && safeSid !== clickToken) {
    try {
      const freshClick = await store.get('click_logs', clickToken);
      if (freshClick) await store.update('click_logs', clickToken, { sid: safeSid }, { expectedVersion: freshClick._v });
    } catch {}
  }
  let data;
  try {
    const fn = (ctx.jutuikeClient && typeof ctx.jutuikeClient.convertDouyinLocalProduct === 'function')
      ? ctx.jutuikeClient.convertDouyinLocalProduct
      : jutuike.convertDouyinLocalProduct;
    data = await fn({
      apiKey, productId: goodsId, sid: safeSid || clickToken,
      fetchImpl: ctx.fetchImpl, timeoutMs: ctx.channelTimeoutMs, baseUrl: ctx.jutuikeBaseUrl
    });
  } catch (e) {
    const msg = String((e && e.message) || '');
    if (/超时|timeout/i.test(msg)) throw badRequest('生成购买口令超时，请稍后重试');
    throw badRequest('抖音团购口令暂时无法生成，请稍后再试');
  }
  const code = String((data && (data.dy_password || data.dyPassword)) || '').trim().slice(0, 400);
  const h5 = String((data && (data.share_link || data.h5 || data.url)) || '').trim().slice(0, 500);
  const srcTag = 'jutuike_douyin_local';
  if (!code) throw badRequest('抖音团购口令暂时无法生成，请稍后再试');
  const copyLabel = '复制抖音口令';
  const actionLabel = '复制抖音口令去抖音团购下单';
  await persistClickMeta(store, clickToken, {
    linkMode: 'copy_code', copyCode: code, copyText: code, copyLabel, actionLabel, exact: true,
    platform: '抖音团购', channelKey: 'jutuike', goodsId, goodsSource: 'douyin_local', source: srcTag,
    ...(h5 ? { entryUrl: h5 } : {})
  });
  return {
    ok: true, linkMode: 'copy_code', generic: false, exact: true, actionType: 'copy_code', actionLabel,
    copyLabel, copyCode: code, copyText: code,
    productId: product.id, platform: '抖音团购', title: product.title, channelKey: 'jutuike',
    url: h5, h5, itemUrl: h5, clickToken, source: srcTag,
    message: '已生成抖音团购口令，复制后打开抖音 App 下单'
  };
}

/**
 * 商品转链（商品镜像 + 指定商品直达）：
 * - 运营已绑定的镜像目标（mirrorAppId + mirrorPath / deeplink / H5）：返回 mini_program / deeplink / h5；
 * - 美团联盟商品（配置 productViewSign）：实时调用 get_referral_link 换取小程序路径 / H5 / deeplink；
 * - 聚推客活动商品：复用 createActivityLink 生成带 sid 的真实链接（活动页，exact=false）；
 * - 其他商品：明确降级为“平台通用优惠券”，不伪造指定商品直达。
 */
async function createProductLink(ctx, user, productId, input = {}, meta = {}) {
  const res = await createProductLinkCore(ctx, user, productId, input, meta);
  try {
    const claims = require('./claims');
    await claims.recordLinkClaim(ctx, user, res, { kind: 'product', productId: String(productId || '').trim(), input: input || {} });
  } catch (e) { /* 领券记录写入失败不影响转链结果 */ }
  return res;
}

async function createProductLinkCore(ctx, user, productId, input = {}, meta = {}) {
  const { store } = ctx;
  if (user && (user.riskStatus === 'frozen' || user.riskStatus === 'banned')) throw forbidden('账号存在风控限制，暂不可转链');
  let product = await store.get('products', String(productId || '').trim());
  if (!product) product = await ensureSampleProduct(store, productId);
  if (!product || product.status === 'deleted' || isPublicChannelBlocked(product.channelKey) || isHiddenProduct(product)) throw notFound('商品不存在');
  if (product.status !== 'active') throw badRequest('商品已下架');
  // 同款直连优先：转链前若存在同平台已接通直连渠道的同款在架商品，直接改用直连商品转链（聚推客仅作兜底）
  try {
    const channelPriority = require('./channelPriority');
    const chList = await store.list('channels');
    const preferred = await channelPriority.findPreferredProduct(ctx, product, channelPriority.buildChannelMap(chList));
    if (preferred && preferred.id !== product.id && preferred.status === 'active') product = preferred;
  } catch (e) { /* 查询失败时保持原商品链路 */ }
  const deeplink = require('./deeplink');
  const promoters = require('./promoters');
  const isWaimai = product.scene === 'waimai';
  const requestedPlatform = String(input.platform || '').trim();
  let platformLabel = String(product.platform || '').trim();
  let channelKey = product.channelKey;
  if (isWaimai) {
    platformLabel = normWaimaiPlatform(requestedPlatform || platformLabel) || platformLabel;
    if (requestedPlatform) {
      const mapped = channelKeyForPlatform(requestedPlatform, 'waimai');
      if (!mapped) throw badRequest('该平台待接入，暂不支持转链');
      const compares = Array.isArray(product.compares) ? product.compares : [];
      const available = new Set([normWaimaiPlatform(product.platform)]);
      compares.forEach(c => { if (c && !c.pending) available.add(normWaimaiPlatform(c.platform)); });
      if (!available.has(normWaimaiPlatform(requestedPlatform))) throw badRequest('该平台暂无同店同套餐报价');
      // 归因一致性：click.channelKey 必须与商品所属渠道一致，否则渠道订单回传时会因渠道不匹配进入死信。
      // 聚合商品（聚推客）即使选择美团/淘宝闪购也保持聚推客渠道；直连商品不允许改派到其它可回传订单的渠道。
      // 淘宝/淘宝闪购为复制淘口令动作，不走渠道订单回传，可保留原有改派逻辑。
      if (mapped === product.channelKey || mapped === 'taobao') {
        channelKey = mapped;
      } else if (product.channelKey !== 'jutuike') {
        throw badRequest('该平台暂不支持当前商品转链，请选择商品所属平台');
      }
    }
  }
  const createAttribution = async () => {
    try {
      const click = await promoters.createClick(ctx, user, {
        productId: product.id,
        ...(isWaimai ? { channelKey, platform: platformLabel } : {}),
        ...(input.clickToken ? { clickToken: input.clickToken } : {}),
        ...(input.promoterId ? { promoterId: input.promoterId } : {})
      }, meta);
      return click.clickToken;
    } catch (e) { return null; }
  };

  // 0) 聚推客电商聚合商品（京东 / 淘宝）：优先走对应平台官方直连渠道，直连不可用/失败时才回落聚推客聚合转链
  if (product.ecSource === 'jutuike' && (product.goodsId || product.platformItemId)) {
    const src = String(product.goodsSource || '').toLowerCase();
    const isTb = src === 'taobao' || /^淘宝|^天猫/.test(platformLabel);
    const isJd = src === 'jd' || /^京东/.test(platformLabel);
    // 仅当存在真实平台商品 ID（纯数字）时才具备直连条件；聚推客编码 goodsId 不具备直连能力
    const rawDirectId = String(product.itemId || (isJd ? product.platformItemId : '') || '').trim();
    const numericItemId = /^\d{6,}$/.test(rawDirectId) ? rawDirectId : '';
    // 直连优先强约束：只要对应平台直连渠道已接通且具备真实平台商品 ID，就必须走直连转链，
    // 聚推客聚合仅作为直连不可用/失败时的兜底，不再允许被功能渠道配置改派到聚合
    const allowDirect = true;
    const directKey = isTb ? 'taobao' : 'jd';
    const directCh = ((isTb || isJd) && numericItemId && allowDirect) ? await store.get('channels', directKey) : null;
    const directConnected = !!(directCh && directCh.status === 'connected' && !directCh.guideOnly);
    // 淘宝直连订单回传未打通（订单查询接口权限缺失）时禁止直连转链，强制回退聚推客
    const directOrderReady = !isTb || taobaoDirectOrderSyncReady(directCh);
    if ((isTb || isJd) && numericItemId && allowDirect && directConnected && directOrderReady) {
      {
        try {
          const directProduct = Object.assign({}, product, { platformItemId: numericItemId });
          if (isTb) {
            const clickToken = await createAttribution();
            const live = await tryDirectChannelLink(ctx, directCh, directProduct, clickToken);
            const code = String((live && (live.copyCode || live.tpwd)) || '').trim().slice(0, 300);
            if (clickToken && code) {
              const label = platformLabel || '淘宝';
              const actionLabel = `复制淘口令去${label}下单`;
              await persistClickMeta(store, clickToken, {
                linkMode: 'copy_code', copyCode: code, copyText: code, tpwd: code,
                copyLabel: '复制淘口令', actionLabel, platform: label, channelKey: 'taobao', source: 'taobao_api'
              });
              return {
                ok: true, linkMode: 'copy_code', generic: false, exact: true, actionType: 'copy_code', actionLabel,
                copyLabel: '复制淘口令', copyCode: code, copyText: code,
                itemUrl: String(live.url || live.clickUrl || `https://item.taobao.com/item.htm?id=${encodeURIComponent(numericItemId)}`).slice(0, 500),
                productId: product.id, platform: label, title: product.title, channelKey: 'taobao',
                clickToken, source: 'taobao_api',
                message: '淘宝商品不支持微信内直接跳转，已生成带推广位的淘口令，复制后打开淘宝 App 下单'
              };
            }
          } else {
            const clickToken = await createAttribution();
            const res = await tryDirectChannelLink(ctx, directCh, directProduct, clickToken);
            const h5 = (res && (res.h5 || res.url)) || '';
            const mini = (res && res.weAppInfo ? deeplink.parseWeAppInfo(res.weAppInfo, res.targetAppId || '') : null) || jdMiniFromSpreadUrl(h5);
            if (clickToken && (mini || h5)) {
              const label = platformLabel || '京东';
              const linkMode = mini ? 'mini_program' : (res.linkMode || 'h5');
              await persistClickMeta(store, clickToken, {
                linkMode, targetAppId: mini ? mini.appId : null, miniPath: mini ? (mini.path || '') : '',
                exact: true, platform: label, channelKey: 'jd', source: 'jd_api'
              });
              return {
                ok: true, linkMode, generic: false, exact: true, actionType: 'direct',
                actionLabel: mini ? `去${label}下单` : '打开指定商品页',
                productId: product.id, platform: label, title: product.title, channelKey: 'jd',
                targetAppId: mini ? mini.appId : null, miniPath: mini ? (mini.path || '') : '', miniProgram: mini || null,
                url: h5, h5, fallbackUrl: h5, clickToken, source: 'jd_api',
                note: mini ? `将打开${label}小程序中已选好的商品，支付与售后由商家平台提供` : '将打开指定商品页，支付与售后由商家平台提供'
              };
            }
          }
        } catch (e) { /* 直连不可用或失败：回落聚推客聚合转链 */ }
      }
    }
    if (isTb && directConnected && !directOrderReady) {
      // 淘宝直连订单回传未打通：强制回退聚推客转链，保证订单与佣金能回到平台
      let clickToken = null;
      const ensureClick = async () => clickToken || (clickToken = await createAttribution());
      try {
        if (jutuikeTaobaoDownUntil > Date.now()) throw new Error('聚推客淘宝转链暂不可用');
        return await createJutuikeEcommerceLink(ctx, user, product, platformLabel, input, meta, ensureClick);
      } catch (e) {
        jutuikeTaobaoDownUntil = Date.now() + JUTUIKE_TAOBAO_RETRY_MS;
        // 聚推客不可用（如上游维护）时临时降级回直连淘口令，避免用户无法下单（该单暂无法回传订单）
        if (numericItemId) {
          try {
            const ct = await ensureClick();
            const live = await tryDirectChannelLink(ctx, directCh, Object.assign({}, product, { platformItemId: numericItemId }), ct);
            const code = String((live && (live.copyCode || live.tpwd)) || '').trim().slice(0, 300);
            if (ct && code) {
              const label = platformLabel || '淘宝';
              const actionLabel = `复制淘口令去${label}下单`;
              await persistClickMeta(store, ct, {
                linkMode: 'copy_code', copyCode: code, copyText: code, tpwd: code,
                copyLabel: '复制淘口令', actionLabel, platform: label, channelKey: 'taobao', source: 'taobao_api'
              });
              return {
                ok: true, linkMode: 'copy_code', generic: false, exact: true, actionType: 'copy_code', actionLabel,
                copyLabel: '复制淘口令', copyCode: code, copyText: code,
                itemUrl: String(live.url || live.clickUrl || `https://item.taobao.com/item.htm?id=${encodeURIComponent(numericItemId)}`).slice(0, 500),
                productId: product.id, platform: label, title: product.title, channelKey: 'taobao',
                clickToken: ct, source: 'taobao_api',
                message: '淘宝商品不支持微信内直接跳转，已生成带推广位的淘口令，复制后打开淘宝 App 下单'
              };
            }
          } catch (e2) { /* 直连降级同样失败则走统一报错 */ }
        }
        throw e;
      }
    }
    return createJutuikeEcommerceLink(ctx, user, product, platformLabel, input, meta, createAttribution);
  }

  // 0.05) 抖音团购（本地生活分销）：按点击 sid 生成抖音口令
  if (product.goodsSource === 'douyin_local' || product.platform === '抖音团购' || channelKey === 'douyin_local') {
    return createDouyinLocalLink(ctx, user, product, input, meta, createAttribution);
  }

  // 0.1) 淘宝 / 天猫 / 淘宝闪购：微信生态不支持直达，只允许淘口令（绝不复制专属码 / 商品名）
  if (channelKey === 'taobao' || deeplink.isTaobaoProduct(product)) {
    const clickToken = await createAttribution();
    const itemId = String(product.platformItemId || product.itemId || product.externalId || '').trim();
    const label = platformLabel || '淘宝';
    const actionLabel = `复制淘口令去${label}下单`;
    const persist = (code, src) => persistClickMeta(store, clickToken, {
      linkMode: 'copy_code', copyCode: code || null, tpwd: code || null,
      copyLabel: '复制淘口令', actionLabel, platform: label, channelKey: 'taobao', source: src
    });
    let adapterError = '';
    const tbChannel = await store.get('channels', 'taobao');
    const directLinkable = !!(tbChannel && tbChannel.status === 'connected' && !tbChannel.guideOnly && itemId);
    // 淘宝直连订单回传是否已打通（订单查询接口为邀约制权限）；未打通时直连淘口令的订单无法回传佣金
    const directOrderReady = taobaoDirectOrderSyncReady(tbChannel);
    const tryDirectLink = async () => {
      const live = await tryDirectChannelLink(ctx, tbChannel, product, clickToken);
      const code = String((live && (live.copyCode || live.tpwd)) || '').trim().slice(0, 300);
      if (!code) return null;
      await persist(code, 'taobao_api');
      return {
        ok: true, linkMode: 'copy_code', generic: false, exact: true,
        actionType: 'copy_code', actionLabel,
        copyLabel: '复制淘口令', copyCode: code, copyText: code,
        itemUrl: String(live.url || live.clickUrl || (itemId ? `https://item.taobao.com/item.htm?id=${encodeURIComponent(itemId)}` : '')).slice(0, 500),
        productId: product.id, platform: label, title: product.title, channelKey: 'taobao',
        clickToken, source: 'taobao_api',
        message: '淘宝商品不支持微信内直接跳转，已生成带推广位的淘口令，复制后打开淘宝 App 下单'
      };
    };
    // 仅在直连订单回传已打通时走直连淘口令；未打通时强制回退聚推客，避免订单/佣金无法回传
    if (directLinkable && directOrderReady) {
      try {
        const r = await tryDirectLink();
        if (r) return r;
      } catch (e) {
        adapterError = (e && e.message) || '淘宝联盟转链失败';
      }
    }
    const staticCode = String(product.tpwd || product.copyCode || product.taoCode || product.tbkCode || '').trim().slice(0, 300);
    if (staticCode) {
      await persist(staticCode, 'taobao_configured_tpwd');
      return {
        ok: true, linkMode: 'copy_code', generic: false, exact: false,
        actionType: 'copy_code', actionLabel,
        copyLabel: '复制淘口令', copyCode: staticCode, copyText: staticCode,
        itemUrl: itemId ? `https://item.taobao.com/item.htm?id=${encodeURIComponent(itemId)}` : '',
        productId: product.id, platform: label, title: product.title, channelKey: 'taobao',
        clickToken, source: 'taobao_configured_tpwd',
        ...(adapterError ? { fallbackReason: adapterError } : {}),
        message: '淘宝商品不支持微信内直接跳转，已生成淘口令，复制后打开淘宝 App 下单'
      };
    }
    // 淘宝直连订单回传未打通 / 直连转链不可用：强制回退聚推客聚合转链（按标题匹配/搜索同款聚推客淘宝商品，复用本次点击归因）
    let jtkGoodsId = String(product.jutuikeGoodsId || product.goodsId || '').trim();
    if (!jtkGoodsId && jutuikeTaobaoDownUntil <= Date.now()) {
      // 每次按标题实时匹配聚推客同款（不写回商品，避免按标题匹配偏差被长期固化）
      jtkGoodsId = await resolveJutuikeTaobaoFallbackGoods(ctx, product).catch(() => '');
    }
    if (jtkGoodsId && jutuikeTaobaoDownUntil <= Date.now()) {
      try {
        const res = await createJutuikeEcommerceLink(
          ctx, user, Object.assign({}, product, { platform: label }), label, input, meta,
          async () => clickToken || await createAttribution(),
          { source: 'taobao', goodsId: jtkGoodsId }
        );
        return Object.assign({}, res, {
          fallbackFrom: 'taobao_direct',
          fallbackReason: adapterError || (directOrderReady ? 'direct_unavailable' : 'direct_order_sync_unavailable')
        });
      } catch (e) {
        adapterError = adapterError || (e && e.message) || '聚推客转链失败';
        jutuikeTaobaoDownUntil = Date.now() + JUTUIKE_TAOBAO_RETRY_MS;
      }
    }
    // 聚推客兜底不可用（例如上游短暂维护）且直连订单回传未打通：临时降级回直连淘口令，避免用户无法下单（该单暂无法回传订单）
    if (directLinkable && !directOrderReady) {
      try {
        const r = await tryDirectLink();
        if (r) return Object.assign({}, r, { fallbackReason: adapterError || 'jutuike_unavailable' });
      } catch (e) {
        adapterError = adapterError || (e && e.message) || '淘宝联盟转链失败';
      }
    }
    // 淘宝必须走可归因的淘口令：淘口令不可用时直接告知，不返回无归因的商品页链接
    throw badRequest('暂未获取到淘口令，请稍后重试');
  }

  let channel = await store.get('channels', channelKey);
  const channelConnected = !!(channel && channel.status === 'connected' && !channel.guideOnly);
  if (!channel) channel = { key: channelKey, status: 'pending', config: {} };
  const genericBase = {
    ok: true, linkMode: 'generic', generic: true, exact: false, productId: product.id,
    platform: platformLabel, title: product.title, channelKey,
    message: '该商品暂未开通指定商品购买，已生成平台优惠入口'
  };

  // 无指定商品直达时的可执行兜底：1) 同场景在线活动（带归因转链）；2) 带本平台归因的专属码 + 平台入口（绝不复制商品名）
  const platformFamily = (s, title) => {
    const x = String(s || '').trim();
    if (!x || x === '合作平台' || x === '原平台' || x === '聚推客') {
      const f = friendlyActivityPlatform(title, '');
      if (!f) return '';
      return platformFamily(f, '');
    }
    if (/^美团|外卖|闪购/.test(x)) return 'meituan';
    if (/^淘宝|^天猫/.test(x)) return 'taobao';
    if (/^京东/.test(x)) return 'jd';
    if (/滴滴|花小猪|打车|高德/.test(x)) return 'ride';
    if (/同程|携程|去哪儿|飞猪|机票|酒店|火车/.test(x)) return 'travel';
    if (/电影/.test(x)) return 'movie';
    return x;
  };
  const actionableFallback = async ({ adapterError = '', clickToken = null, preferActivity = false } = {}) => {
    // 淘宝 / 京东指定商品转链失败时不降级到其他平台活动，避免误导
    if (adapterError && channelKey === 'jd') throw badRequest('京东商品购买链接暂时无法生成，请稍后再试');
    if (adapterError && channelKey === 'taobao') throw badRequest('淘宝商品购买链接暂时无法生成，请稍后再试');
    const token = clickToken || await createAttribution();
    // 0) 不再下发无归因的通用平台小程序入口（仅拼本平台 ct，平台不识别，订单无法归因）
    let acts = [];
    try { acts = (await store.list('activities')).filter(a => a && a.scene === product.scene && a.status === 'online'); } catch (e) { acts = []; }
    // 渠道隔离：直连渠道商品只允许匹配同渠道活动，绝不降级到聚推客等聚合活动（如美团直连不得落到聚推客美团活动）
    let directChannel = false;
    try { directChannel = !!require('../integrations/channelAdapters').getAdapter(channelKey); } catch (e) { directChannel = false; }
    if (directChannel) acts = (acts || []).filter(a => String((a && a.channelKey) || '') === String(channelKey));
    // 只匹配同平台族的同场景活动，避免京东/美团等商品被错误接到其他平台活动
    const myFamily = platformFamily(platformLabel, product.title);
    const online = (acts || [])
      .filter(a => !myFamily || !platformFamily(a.platform, a.title) || platformFamily(a.platform, a.title) === myFamily)
      .sort((a, b) => (/^jutuike_\d+$/.test(String(b.id)) ? 1 : 0) - (/^jutuike_\d+$/.test(String(a.id)) ? 1 : 0));
    for (const act of online) {
      try {
        const res = await createActivityLinkCore(ctx, user, act.id, input, meta);
        // 只接受真实带归因的活动转链（聚合 sid / 渠道 API / 带追踪参链接）
        const tracked = res && (res.source === 'jutuike_act' || hasTrackedParams({ source: res.source, miniPath: res.miniPath, url: res.url, h5: res.h5 }));
        if (!tracked) continue;
        if (res && res.clickToken) {
          await persistClickMeta(store, res.clickToken, {
            productId: product.id, fallbackActivityId: act.id,
            platform: platformLabel, title: product.title
          });
        }
        const mini = res.miniProgram || (res.targetAppId ? { appId: res.targetAppId, path: res.miniPath || '' } : null);
        const title = act.title || '优惠活动';
        const mode = mini ? 'mini_program' : (res.linkMode || 'copy_code');
        return {
          ...res,
          linkMode: mode,
          generic: true, exact: false, productId: product.id,
          platform: platformLabel, title: product.title, channelKey,
          targetAppId: mini ? mini.appId : null,
          miniPath: mini ? (mini.path || '') : '',
          miniProgram: mini || null,
          fallbackUrl: res.url || res.h5 || res.entryUrl || '',
          actionType: mini ? 'activity' : (res.actionType || 'copy_code'),
          actionLabel: `${mini ? '打开活动页' : '领取活动优惠'}：${title}`,
          activityId: act.id, activityTitle: title, source: 'activity_fallback',
          clickToken: res.clickToken || token,
          note: res.note || (mini
            ? '该商品暂未开通指定商品购买，已匹配同场景活动小程序页，具体商品 / 套餐以活动页为准'
            : '该商品暂未开通指定商品购买，已匹配同场景活动，具体商品 / 套餐以活动页为准'),
          message: adapterError
            ? `指定商品购买暂不可用，已为你匹配同场景活动「${title}」，具体商品 / 套餐以活动页为准`
            : `该商品暂未开通指定商品购买，已为你匹配同场景活动「${title}」`
        };
      } catch (e) { /* 继续尝试其他活动 */ }
    }
    // 未匹配到任何可真实归因的购买通道时直接报错，不再下发无归因专属码入口
    throw badRequest(adapterError
      ? '指定商品购买暂不可用，请稍后重试或选择其他商品'
      : '该商品暂未开通可返利购买通道，请选择其他商品');
  };

  if (channel.guideOnly) return actionableFallback();

  // 功能渠道分配：管理端若把该场景的渠道指定为聚推客聚合，且存在同场景在线活动，则走聚合活动渠道（带 sid 归因）
  try {
    const fk = featureKeyOfScene(product.scene);
    let featureDirect = false;
    try { featureDirect = !!require('../integrations/channelAdapters').getAdapter(channelKey); } catch (e) { featureDirect = false; }
    // 渠道隔离：直连渠道商品遵循自身渠道转链，功能渠道分配不再把美团/京东等直连商品改派给聚推客
    if (fk && channelKey !== 'jutuike' && !featureDirect) {
      const rule = await featureChannels.ruleFor(ctx, fk);
      if (rule.channelKey === 'jutuike' && rule.fallback !== false) {
        const acts = await store.list('activities', a => a && a.scene === product.scene && a.status === 'online' && Number(a.actId) > 0);
        if (acts && acts.length) return await actionableFallback({ preferActivity: true });
      }
    }
  } catch (e) { /* 功能渠道读取失败时保持默认直连链路 */ }

  // 1) 美团联盟按 productViewSign 实时转链（带 sid 归因）优先；2) 失败或非美团再走运营绑定镜像目标
  const effProduct = Object.assign({}, product, { channelKey });
  let target = null;
  let adapterError = '';
  // 美团转链：先为本此点击创建归因记录，并把该 clickToken 作为美团 sid 写入推广链接，订单回传 sid 时才能精确归因到用户
  let preClickToken = null;
  const ensurePreClick = async () => {
    if (!preClickToken) preClickToken = await createAttribution();
    return preClickToken;
  };
  if (!target && channelKey === 'meituan' && deeplink.clean(product.productViewSign || product.platformItemId || product.externalId)) {
    try {
      const ct = await ensurePreClick();
      target = await deeplink.resolveMeituanTarget(ctx, effProduct, channel, ct);
      if (target && ct) target = Object.assign({}, target, { _clickToken: ct });
    } catch (e) {
      adapterError = (e && e.message) || '美团联盟指定商品转链失败';
    }
  }
  if (!target && isWaimai && channelKey === 'meituan') {
    try {
      const ct = await ensurePreClick();
      target = await deeplink.resolveMeituanActivityTarget(ctx, effProduct, channel, ct);
      if (target && ct) target = Object.assign({}, target, { _clickToken: ct });
    } catch (e) {
      adapterError = adapterError || (e && e.message) || '美团联盟活动转链失败';
    }
  }
  // 2.2) 美团系真实联盟转链失败时不再降级为通用小程序（仅追加本平台 ct，美团不识别、无法归因）
  // 2.3) 运营绑定镜像目标：只允许本身携带上游归因参数的链接，否则不放行
  if (!target) {
    try {
      const mirror = deeplink.resolveMirrorTarget(product);
      if (mirror && hasTrackedParams(mirror)) {
        const ct = await ensurePreClick();
        // 镜像目标严格保留运营配置的原始路径，不追加/改写参数（避免破坏商户小程序路径兼容性）；归因由 click_logs 记录
        target = Object.assign({}, mirror, { _clickToken: ct });
      }
    } catch (e) { /* 镜像目标解析失败继续走活动兜底 */ }
  }
  if (target) {
    const clickToken = target._clickToken || await createAttribution();
    const mini = target.linkMode === 'mini_program';
    const exact = target.exact !== false;
    const label = platformLabel || product.platform || '平台';
    const actionLabel = mini
      ? (exact ? `去${label}下单` : `去${label}小程序下单`)
      : (exact ? '打开指定商品页' : '打开活动页');
    const fallbackCode = exclusiveCodeFor(label, clickToken);
    const entryUrl = String(deeplink.platformEntryUrl(label) || '').trim();
    await persistClickMeta(store, clickToken, {
      linkMode: target.linkMode, source: target.source || '', exact,
      targetAppId: mini ? target.targetAppId : null,
      miniPath: mini ? (target.miniPath || '') : null,
      platform: label, channelKey, actionLabel,
      ...(mini ? { copyCode: fallbackCode, exclusiveCode: fallbackCode, copyLabel: '复制专属码' } : {}),
      ...(entryUrl ? { entryUrl } : {})
    });
    return {
      ok: true, linkMode: target.linkMode, generic: false, exact,
      actionType: 'direct', actionLabel,
      copyLabel: mini ? '复制专属码' : '',
      ...(mini ? { copyCode: fallbackCode, copyText: fallbackCode, exclusiveCode: fallbackCode } : {}),
      entryUrl,
      productId: product.id, platform: label, title: product.title, channelKey,
      targetAppId: mini ? target.targetAppId : null,
      miniPath: mini ? (target.miniPath || '') : null,
      miniProgram: mini ? { appId: target.targetAppId, path: target.miniPath || '' } : null,
      url: target.url || target.h5 || '',
      h5: target.h5 || target.url || '',
      deeplink: target.deeplink || '',
      fallbackUrl: target.h5 || target.url || target.deeplink || entryUrl,
      clickToken, source: target.source || '',
      note: target.note || `将打开${label}指定商品页，订单状态会自动同步`
    };
  }

  // 2.5) 其他直连渠道（拼多多 / 京东等）：实时调用官方转链接口生成带归因的指定商品链接
  if (!target && channelConnected) {
    const adapters = require('../integrations/channelAdapters');
    const directAdapter = adapters.getAdapter(channel.key);
    const itemId = String(product.platformItemId || product.itemId || product.externalId || '').trim();
    if (directAdapter && typeof directAdapter.generateLink === 'function' && itemId) {
      const clickToken = await createAttribution();
      try {
        const res = await tryDirectChannelLink(ctx, channel, product, clickToken);
        const h5 = (res && (res.h5 || res.url)) || '';
        const mini = (res && res.weAppInfo ? deeplink.parseWeAppInfo(res.weAppInfo, res.targetAppId || '') : null)
          || (channelKey === 'jd' ? jdMiniFromSpreadUrl(h5) : null);
        if (mini || h5) {
          const linkMode = mini ? 'mini_program' : (res.linkMode || 'h5');
          return {
            ok: true, linkMode, generic: false, exact: true, actionType: 'direct',
            actionLabel: mini ? `去${platformLabel || '平台'}下单` : '打开指定商品页',
            productId: product.id, platform: platformLabel, title: product.title, channelKey,
            targetAppId: mini ? mini.appId : null,
            miniPath: mini ? mini.path : null,
            miniProgram: mini || null,
            url: h5, h5, deeplink: (res && res.deeplink) || '', fallbackUrl: h5,
            clickToken, source: `${channel.key}_api`,
            note: mini
              ? `将打开${platformLabel || '平台'}小程序中已选好的商品，支付与售后由商家平台提供`
              : '将打开指定商品页，支付与售后由商家平台提供'
          };
        }
      } catch (e) {
        adapterError = (e && e.message) || '直连渠道转链失败';
        // 京东直连商品：直连转链接口未开通时，用商品 jingfen itemId 走聚合转链兜底（仍按本次点击 sid 归因）
        if (channelKey === 'jd' && (product.itemId || product.externalId || product.goodsId)) {
          return createJutuikeEcommerceLink(ctx, user, product, platformLabel || '京东', input, meta, async () => clickToken, {
            source: 'jd', goodsId: product.goodsId || product.itemId || product.externalId
          });
        }
        // 淘宝 / 京东指定商品转链失败时不自动跳转其他平台活动或平台首页（无归因且可能货不对板），直接明确报错
        if (channelKey === 'jd') throw badRequest('京东商品购买链接暂时无法生成，请稍后再试');
        if (channelKey === 'taobao') throw badRequest('淘宝商品购买链接暂时无法生成，请稍后再试');
        return actionableFallback({ adapterError, clickToken });
      }
    }
  }

  // 2.6) 其他平台：只允许自带上游归因参数的小程序/链接，通用小程序首页入口不再下发
  if (!target) {
    try {
      const ct = await createAttribution();
      const cfgTarget = deeplink.resolveConfiguredMiniTarget(effProduct, channel, ct);
      if (cfgTarget && hasTrackedParams(cfgTarget)) target = Object.assign({}, cfgTarget, { _clickToken: ct });
    } catch (e) {
      adapterError = adapterError || (e && e.message) || '小程序配置异常';
    }
  }
  if (target) {
    const clickToken = target._clickToken || await createAttribution();
    const mini = target.linkMode === 'mini_program';
    const exact = target.exact !== false;
    const label = platformLabel || product.platform || '平台';
    const actionLabel = mini
      ? (exact ? `去${label}下单` : `去${label}小程序下单`)
      : (exact ? '打开指定商品页' : '打开活动页');
    const fallbackCode = exclusiveCodeFor(label, clickToken);
    const entryUrl = String(deeplink.platformEntryUrl(label) || '').trim();
    await persistClickMeta(store, clickToken, {
      linkMode: target.linkMode, source: target.source || '', exact,
      targetAppId: mini ? target.targetAppId : null,
      miniPath: mini ? (target.miniPath || '') : null,
      platform: label, channelKey, actionLabel,
      ...(mini ? { copyCode: fallbackCode, exclusiveCode: fallbackCode, copyLabel: '复制专属码' } : {}),
      ...(entryUrl ? { entryUrl } : {})
    });
    return {
      ok: true, linkMode: target.linkMode, generic: false, exact,
      actionType: 'direct', actionLabel,
      copyLabel: mini ? '复制专属码' : '',
      ...(mini ? { copyCode: fallbackCode, copyText: fallbackCode, exclusiveCode: fallbackCode } : {}),
      entryUrl,
      productId: product.id, platform: label, title: product.title, channelKey,
      targetAppId: mini ? target.targetAppId : null,
      miniPath: mini ? (target.miniPath || '') : null,
      miniProgram: mini ? { appId: target.targetAppId, path: target.miniPath || '' } : null,
      url: target.url || target.h5 || '',
      h5: target.h5 || target.url || '',
      deeplink: target.deeplink || '',
      fallbackUrl: target.h5 || target.url || target.deeplink || entryUrl,
      clickToken, source: target.source || '',
      note: target.note || `将打开${label}指定商品页，订单状态会自动同步`
    };
  }

  // 3) 聚推客活动商品
  const actId = productActId(product);
  if (channel.key === 'jutuike' && actId) {
    const activityId = `jutuike_${actId}`;
    const activity = await store.get('activities', activityId);
    if (activity && activity.status === 'online') {
      const res = await createActivityLinkCore(ctx, user, activityId, input, meta);
      // 仅使用校验后的 miniProgram（白名单/兜底配置），不得再次解析原始 weAppInfo 复活非法/不可用小程序
      const mini = res.miniProgram || null;
      const finalLinkMode = res.linkMode || (mini ? 'mini_program' : 'h5');
      const finalCopyCode = res.copyCode || (finalLinkMode === 'h5' ? (res.url || res.h5 || '') : '');
      return {
        ...res,
        linkMode: finalLinkMode,
        generic: false, exact: false, productId: product.id,
        actionType: 'activity',
        actionLabel: `打开活动页：${activity.title || '优惠活动'}`,
        targetAppId: mini ? mini.appId : null,
        miniPath: mini ? (mini.path || '') : null,
        miniProgram: mini || null,
        copyCode: finalCopyCode,
        copyLabel: mini ? (res.copyLabel || '') : (finalLinkMode === 'copy_code' ? (res.copyLabel || '复制口令') : (finalCopyCode ? '复制活动链接' : '')),
        copyText: finalCopyCode,
        fallbackUrl: res.url || res.h5 || '',
        note: mini
          ? '将打开活动小程序页（具体商品 / 套餐以活动页为准），支付与售后由商家平台提供'
          : (finalLinkMode === 'copy_code'
            ? '复制口令后打开对应平台 App 会自动打开活动，领券下单即可'
            : '将打开活动页（非指定商品），具体商品 / 套餐以活动页为准，支付与售后由商家平台提供')
      };
    }
  }

  // 4) 通用优惠券兜底（始终返回可执行下一步，保留点击归因）
  return actionableFallback({ adapterError });
}

module.exports = { parseJutuikeActId, activityProductId, ensureActivityProduct, friendlyActivityPlatform, createActivityLink, createProductLink };
