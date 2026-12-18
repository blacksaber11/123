'use strict';

const crypto = require('node:crypto');
const { badRequest, forbidden, notFound } = require('../util');
const { decryptField } = require('../security/crypto');
const jutuike = require('../integrations/jutuike');

function client(ctx) {
  return (ctx && ctx.jutuikeClient) || jutuike;
}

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
  throw badRequest('聚推客渠道未配置 API Key，请联系运营在管理端配置并测通');
}

async function ensureActivityProduct(storeOrTx, activity, opts = {}) {
  const actId = Number(opts.actId || (activity && activity.actId) || String((activity && activity.id) || '').replace(/^jutuike_/, ''));
  if (!Number.isFinite(actId) || actId <= 0) throw badRequest('聚推客活动 ID 不合法');
  const id = activityProductId(actId);
  const existing = await storeOrTx.get('products', id);
  if (existing) return existing;
  const { mapScene } = require('../integrations/jutuikeSync');
  const now = Date.now();
  const title = String((activity && activity.title) || opts.title || `聚推客活动 ${actId}`).slice(0, 120);
  const scene = (activity && activity.scene) || mapScene({ act_name: opts.actName || title });
  const priceCents = Math.max(0, Number(opts.priceCents) || 0);
  const commissionCents = Math.max(0, Number(opts.commissionCents) || 0);
  const doc = {
    id, scene, platform: '合作平台', channelKey: 'jutuike', channelType: 'aggregator',
    title, spec: '聚推客活动 · 以活动页实际规则为准', priceCents, origPriceCents: priceCents, couponCents: 0,
    cGrossCents: commissionCents, feeRateBps: 0, netCCents: commissionCents,
    emoji: '', tags: ['合作平台'], category: (activity && activity.category) || '',
    status: 'active', pending: false, synthetic: true, actId, spuKey: `JUKE-${actId}`,
    sortWeight: -100, createdAt: now, updatedAt: now
  };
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
 * 聚推客活动转链：生成真实上游推广链接与 sid，并落 click_log 供订单按 sid 归因。
 * - 默认：当前用户即点击用户（自购归因）；已开通推客时同步作为分享人。
 * - share=true：只生成分享用归因凭证（好友点击后携带 ct 再次调用本接口，生成好友专属 sid 链接）。
 */
async function createActivityLink(ctx, user, activityId, input = {}, meta = {}) {
  const { store } = ctx;
  if (user.riskStatus === 'frozen' || user.riskStatus === 'banned') throw forbidden('账号存在风控限制，暂不可转链');
  const actId = parseJutuikeActId(activityId);
  if (!actId) throw badRequest('仅支持聚推客活动转链');
  const activity = await store.get('activities', `jutuike_${actId}`);
  if (!activity) throw notFound('活动不存在或尚未同步');
  if (activity.status !== 'online') throw badRequest('活动已下线');
  const channel = await store.get('channels', 'jutuike');
  if (!channel || channel.status !== 'connected') throw badRequest('聚推客渠道待接入，暂不支持转链');
  if (channel.guideOnly) throw badRequest('该渠道仅导购，不支持转链归因');

  const product = await store.transaction(async (tx) => ensureActivityProduct(tx, activity, { actId }));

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
    await store.transaction(async (tx) => ensureSlot(tx, promoter || user, slotId, channel.key));
  }

  // 未开通推客不可生成分享归因凭证（引导先 0 元开通推客再分享赚佣金）
  if (input.share === true && !user.opened) throw forbidden('请先 0 元开通推客后再分享赚佣金');
  // 分享凭证：不消耗上游转链，好友进入后带 ct 再换取真实 sid 链接
  if (input.share === true && user.opened) {
    const shareToken = 'r' + crypto.randomBytes(11).toString('hex');
    await store.transaction(async (tx) => {
      await tx.insert('click_logs', shareToken, {
        clickToken: shareToken, sid: shareToken, userId: null, promoterId: user.id, slotId: `slot_${user.id}`,
        shareOnly: true, channelKey: 'jutuike', productId: product.id, activityId: activity.id, actId,
        createdAt: Date.now(), ip: meta.ip || null, deviceId: meta.deviceId || null
      });
    });
    const shareText = `${activity.title} · 合作平台专享活动，点击查看`;
    return {
      ok: true, activityId: activity.id, actId, shareOnly: true, clickToken: shareToken,
      sharePath: `/activity/${encodeURIComponent(activity.id)}?ct=${shareToken}`,
      miniPath: `/pages/activity/activity?id=${encodeURIComponent(activity.id)}&ct=${shareToken}`,
      title: activity.title, shareText, platform: '合作平台',
      note: '好友通过分享路径进入后将生成好友专属 sid 链接，成交订单计入分享人'
    };
  }

  const apiKey = getApiKey(ctx, channel);
  const sid = 's' + crypto.randomBytes(11).toString('hex');
  const upstream = await client(ctx).generateLink({ apiKey, sid, actId });
  const link = upstream || {};
  const h5 = link.h5 || link.url || '';
  const longUrl = link.long_h5 || link.longUrl || h5;
  const weAppInfo = link.we_app_info || link.weAppInfo || null;
  const miniCode = link.miniCode || link.mini_code || link.mini_code_url || '';
  if (!h5 && !longUrl && !weAppInfo && !miniCode) throw badRequest('上游未返回可用推广链接');

  const now = Date.now();
  await store.transaction(async (tx) => {
    await tx.insert('click_logs', sid, {
      clickToken: sid, sid, userId: user.id, promoterId, slotId, shareOnly: false,
      channelKey: 'jutuike', productId: product.id, activityId: activity.id, actId,
      linkUrl: h5 || longUrl || null, referred, createdAt: now, ip: meta.ip || null, deviceId: meta.deviceId || null
    });
  });

  const deeplink = require('./deeplink');
  const mini = deeplink.parseWeAppInfo(weAppInfo, link.app_id || link.appId || '');
  const shareText = `${activity.title} · 合作平台专享活动，点击查看`;
  return {
    ok: true, activityId: activity.id, actId, sid, clickToken: sid,
    linkMode: mini ? 'mini_program' : 'h5', exact: false, generic: false,
    targetAppId: mini ? mini.appId : null,
    miniPath: mini ? mini.path : null,
    miniProgram: mini || null,
    url: h5 || longUrl || '', h5: h5 || longUrl || '', longUrl, weAppInfo, miniCode,
    title: activity.title, shareText, platform: '合作平台',
    // 仅当该 sid 的分享人就是当前用户时才可作为“好友分享路径”复用；经他人分享进入时归因属于原分享人，禁止二次转发抢占归因
    sharePath: (user.opened && promoterId === user.id) ? `/activity/${encodeURIComponent(activity.id)}?ct=${sid}` : null,
    miniPath: (user.opened && promoterId === user.id) ? `/pages/activity/activity?id=${encodeURIComponent(activity.id)}&ct=${sid}` : null,
    note: '链接带上游 sid，成交后按 sid 自动归因并结算'
  };
}

function productActId(product) {
  const direct = Number(product && product.actId);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const m = /^jutuike_(\d+)$/.exec(String((product && product.id) || '').trim());
  return m ? Number(m[1]) : null;
}

/**
 * 商品转链（商品镜像 + 指定商品直达）：
 * - 运营已绑定的镜像目标（mirrorAppId + mirrorPath / deeplink / H5）：返回 mini_program / deeplink / h5；
 * - 美团联盟商品（配置 productViewSign）：实时调用 get_referral_link 换取小程序路径 / H5 / deeplink；
 * - 聚推客活动商品：复用 createActivityLink 生成带 sid 的真实链接（活动页，exact=false）；
 * - 其他商品：明确降级为“平台通用优惠券”，不伪造指定商品直达。
 */
async function createProductLink(ctx, user, productId, input = {}, meta = {}) {
  const { store } = ctx;
  if (user && (user.riskStatus === 'frozen' || user.riskStatus === 'banned')) throw forbidden('账号存在风控限制，暂不可转链');
  const product = await store.get('products', String(productId || '').trim());
  if (!product || product.status === 'deleted') throw notFound('商品不存在');
  if (product.status !== 'active') throw badRequest('商品已下架');
  const deeplink = require('./deeplink');
  const promoters = require('./promoters');
  const createAttribution = async () => {
    try {
      const click = await promoters.createClick(ctx, user, {
        productId: product.id,
        ...(input.clickToken ? { clickToken: input.clickToken } : {}),
        ...(input.promoterId ? { promoterId: input.promoterId } : {})
      }, meta);
      return click.clickToken;
    } catch (e) { return null; }
  };

  // 0) 淘宝 / 天猫：微信生态不支持直达；已接入淘宝联盟时实时生成带推广位淘口令，否则回退静态淘口令 / 商品名
  if (deeplink.isTaobaoProduct(product)) {
    const clickToken = await createAttribution();
    const itemId = String(product.platformItemId || product.itemId || product.externalId || '').trim();
    const keyword = [product.title, product.spec].filter(Boolean).join(' ').trim().slice(0, 120);
    let adapterError = '';
    const tbChannel = await store.get('channels', 'taobao');
    if (tbChannel && tbChannel.status === 'connected') {
      try {
        const live = await tryDirectChannelLink(ctx, tbChannel, product, clickToken);
        const code = String((live && (live.copyCode || live.tpwd)) || '').trim().slice(0, 300);
        if (code) {
          return {
            ok: true, linkMode: 'copy_code', generic: false, exact: true,
            actionType: 'copy_code', actionLabel: '复制淘口令去淘宝下单',
            copyLabel: '复制淘口令', copyCode: code, copyText: code, searchKeyword: keyword,
            itemUrl: String(live.url || live.clickUrl || (itemId ? `https://item.taobao.com/item.htm?id=${encodeURIComponent(itemId)}` : '')).slice(0, 500),
            productId: product.id, platform: product.platform || '淘宝', title: product.title, channelKey: product.channelKey,
            clickToken, source: 'taobao_api',
            message: '淘宝商品不支持微信内直接跳转，已生成带推广位的淘口令，复制后打开淘宝 App 下单'
          };
        }
      } catch (e) {
        adapterError = (e && e.message) || '淘宝联盟转链失败';
      }
    }
    const copyCode = String(product.tpwd || product.copyCode || product.taoCode || product.tbkCode || '').trim().slice(0, 300);
    return {
      ok: true, linkMode: 'copy_code', generic: false, exact: false,
      actionType: 'copy_code',
      actionLabel: copyCode ? '复制淘口令去淘宝下单' : '复制商品名去淘宝搜索',
      copyLabel: copyCode ? '复制淘口令' : '复制商品名',
      copyCode, copyText: copyCode || keyword, searchKeyword: keyword,
      itemUrl: itemId ? `https://item.taobao.com/item.htm?id=${encodeURIComponent(itemId)}` : '',
      productId: product.id, platform: product.platform || '淘宝', title: product.title, channelKey: product.channelKey,
      clickToken,
      ...(adapterError ? { fallbackReason: adapterError } : {}),
      message: copyCode
        ? '淘宝商品不支持微信内直接跳转，已生成淘口令，复制后打开淘宝 App 下单'
        : `淘宝商品不支持微信内直接跳转，请复制商品名后打开淘宝 App 搜索下单${adapterError ? `（实时转链暂不可用：${adapterError}）` : ''}`
    };
  }

  const channel = await store.get('channels', product.channelKey);
  if (!channel || channel.status !== 'connected') throw badRequest('该平台待接入，暂不支持转链');
  const genericBase = {
    ok: true, linkMode: 'generic', generic: true, exact: false, productId: product.id,
    platform: product.platform, title: product.title, channelKey: product.channelKey,
    message: '该商品仅展示平台通用优惠券，暂无指定商品直达下单链接，请到原平台选择具体商品下单'
  };

  // 无指定商品直达时的可执行兜底：优先同场景在线活动（可生成真实活动链接），否则复制商品名 + 平台入口
  const actionableFallback = async ({ adapterError = '', clickToken = null } = {}) => {
    const token = clickToken || await createAttribution();
    let jtChannel = null;
    try { jtChannel = await store.get('channels', 'jutuike'); } catch (e) { jtChannel = null; }
    let acts = [];
    try { acts = (await store.list('activities')).filter(a => a && a.scene === product.scene); } catch (e) { acts = []; }
    const online = (acts || []).filter(a => a && a.status === 'online')
      .sort((a, b) => (/^jutuike_\d+$/.test(String(b.id)) ? 1 : 0) - (/^jutuike_\d+$/.test(String(a.id)) ? 1 : 0));
    for (const act of online) {
      if (/^jutuike_\d+$/.test(String(act.id))) {
        if (!jtChannel || jtChannel.status !== 'connected' || jtChannel.guideOnly) continue;
        try {
          const res = await createActivityLink(ctx, user, act.id, input, meta);
          const mini = res.miniProgram || deeplink.parseWeAppInfo(res.weAppInfo || res.we_app_info || {}, res.targetAppId || '');
          const title = act.title || '原平台活动';
          return {
            ...res,
            linkMode: mini ? 'mini_program' : 'h5',
            generic: true, exact: false, productId: product.id,
            platform: product.platform, title: product.title, channelKey: product.channelKey,
            targetAppId: mini ? mini.appId : null,
            miniPath: mini ? mini.path : null,
            miniProgram: mini || null,
            fallbackUrl: res.url || res.h5 || '',
            actionType: 'activity', actionLabel: `领取活动优惠：${title}`,
            activityId: act.id, activityTitle: title, source: 'activity_fallback',
            clickToken: res.clickToken || token,
            note: mini
              ? '该商品暂无指定商品直达，已匹配同场景活动小程序页，具体商品 / 套餐以活动页为准'
              : '该商品暂无指定商品直达，已匹配同场景活动页，具体商品 / 套餐以活动页为准',
            message: adapterError
              ? `指定商品直达暂不可用（${adapterError}），已降级为平台通用优惠券：已为你匹配同场景活动「${title}」`
              : `该商品暂无指定商品直达，已为你匹配同场景活动「${title}」，具体商品以活动页为准`
          };
        } catch (e) { /* 继续尝试其他活动 */ }
      }
      const actUrl = String(act.jumpUrl || act.h5Url || act.url || act.link || '').trim();
      if (/^https?:\/\//i.test(actUrl)) {
        const title = act.title || '原平台活动';
        return {
          ok: true, linkMode: 'h5', generic: true, exact: false, productId: product.id,
          platform: product.platform, title: product.title, channelKey: product.channelKey,
          url: actUrl, h5: actUrl, fallbackUrl: actUrl, clickToken: token,
          actionType: 'activity', actionLabel: `领取活动优惠：${title}`,
          activityId: act.id, activityTitle: title, source: 'activity_fallback',
          message: adapterError
            ? `指定商品直达暂不可用（${adapterError}），已降级为平台通用优惠券：已为你匹配同场景活动「${title}」`
            : `该商品暂无指定商品直达，已为你匹配同场景活动「${title}」，具体商品以活动页为准`
        };
      }
    }
    const keyword = [product.brand || '', product.title || '', product.spec || ''].filter(Boolean).join(' ').trim().slice(0, 120) || product.title || '';
    const entryUrl = deeplink.platformEntryUrl(product.platform);
    const baseMsg = adapterError
      ? `指定商品直达暂不可用（${adapterError}），已降级为平台通用优惠券`
      : genericBase.message;
    return {
      ...genericBase, clickToken: token,
      actionType: 'copy_search',
      actionLabel: `复制商品名，去${product.platform || '原平台'}搜索下单`,
      copyLabel: '复制商品名', copyText: keyword, searchKeyword: keyword, entryUrl,
      ...(adapterError ? { fallbackReason: adapterError } : {}),
      message: `${baseMsg}；可复制商品名到${product.platform || '原平台'}搜索，或打开平台领券入口`
    };
  };

  if (channel.guideOnly) return actionableFallback();

  // 1) 运营绑定镜像目标；2) 美团联盟按 productViewSign 实时转链
  let target = deeplink.resolveMirrorTarget(product);
  let adapterError = '';
  if (!target && product.channelKey === 'meituan' && deeplink.clean(product.productViewSign)) {
    try {
      target = await deeplink.resolveMeituanTarget(ctx, product, channel);
    } catch (e) {
      adapterError = (e && e.message) || '美团联盟指定商品转链失败';
    }
  }
  if (target) {
    const clickToken = await createAttribution();
    const mini = target.linkMode === 'mini_program';
    return {
      ok: true, linkMode: target.linkMode, generic: false, exact: target.exact !== false,
      actionType: 'direct',
      actionLabel: mini ? '直达所选商品下单' : '打开原平台指定商品页',
      productId: product.id, platform: product.platform, title: product.title, channelKey: product.channelKey,
      targetAppId: mini ? target.targetAppId : null,
      miniPath: mini ? target.miniPath : null,
      miniProgram: mini ? { appId: target.targetAppId, path: target.miniPath } : null,
      url: target.url || target.h5 || '',
      h5: target.h5 || target.url || '',
      deeplink: target.deeplink || '',
      fallbackUrl: target.h5 || target.url || target.deeplink || '',
      clickToken, source: target.source || '',
      note: target.note || '将直达原平台指定商品页，下单后按归因自动同步订单'
    };
  }

  // 2.5) 其他直连渠道（拼多多 / 京东等）：实时调用官方转链接口生成带归因的指定商品链接
  if (!target) {
    const adapters = require('../integrations/channelAdapters');
    const directAdapter = adapters.getAdapter(channel.key);
    const itemId = String(product.platformItemId || product.itemId || product.externalId || '').trim();
    if (directAdapter && typeof directAdapter.generateLink === 'function' && itemId) {
      const clickToken = await createAttribution();
      try {
        const res = await tryDirectChannelLink(ctx, channel, product, clickToken);
        const mini = res && res.weAppInfo ? deeplink.parseWeAppInfo(res.weAppInfo, res.targetAppId || '') : null;
        const h5 = (res && (res.h5 || res.url)) || '';
        if (mini || h5) {
          const linkMode = mini ? 'mini_program' : (res.linkMode || 'h5');
          return {
            ok: true, linkMode, generic: false, exact: true, actionType: 'direct',
            actionLabel: mini ? '直达所选商品下单' : '打开原平台指定商品页',
            productId: product.id, platform: product.platform, title: product.title, channelKey: product.channelKey,
            targetAppId: mini ? mini.appId : null,
            miniPath: mini ? mini.path : null,
            miniProgram: mini || null,
            url: h5, h5, deeplink: (res && res.deeplink) || '', fallbackUrl: h5,
            clickToken, source: `${channel.key}_api`,
            note: mini
              ? `将打开${product.platform || '原平台'}小程序中已选好的商品，支付与售后在原平台完成`
              : '将打开原平台指定商品页，支付与售后在原平台完成'
          };
        }
      } catch (e) {
        adapterError = (e && e.message) || '直连渠道转链失败';
        return actionableFallback({ adapterError, clickToken });
      }
    }
  }

  // 3) 聚推客活动商品
  const actId = productActId(product);
  if (channel.key === 'jutuike' && actId) {
    const activityId = `jutuike_${actId}`;
    const activity = await store.get('activities', activityId);
    if (activity && activity.status === 'online') {
      const res = await createActivityLink(ctx, user, activityId, input, meta);
      const mini = res.miniProgram || deeplink.parseWeAppInfo(res.weAppInfo || res.we_app_info || {}, res.targetAppId || '');
      return {
        ...res,
        linkMode: mini ? 'mini_program' : 'h5',
        generic: false, exact: false, productId: product.id,
        actionType: 'activity',
        actionLabel: `打开原平台活动页：${activity.title || '优惠活动'}`,
        targetAppId: mini ? mini.appId : null,
        miniPath: mini ? mini.path : null,
        miniProgram: mini || null,
        fallbackUrl: res.url || res.h5 || '',
        note: mini
          ? '将打开原平台小程序活动页（具体商品 / 套餐以活动页为准），支付与售后在原平台完成'
          : '将打开原平台活动页（非指定商品直达），具体商品 / 套餐以活动页为准，支付与售后在原平台完成'
      };
    }
  }

  // 4) 通用优惠券兜底（始终返回可执行下一步，保留点击归因）
  return actionableFallback({ adapterError });
}

module.exports = { parseJutuikeActId, activityProductId, ensureActivityProduct, createActivityLink, createProductLink };
