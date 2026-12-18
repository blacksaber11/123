'use strict';

const { decryptField } = require('../security/crypto');

const MINI_APPID_RE = /^wx[0-9a-fA-F]{16}$/;

function clean(v, max = 800) {
  return String(v == null ? '' : v).trim().slice(0, max);
}

function toIntOrNull(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function hasText(v) {
  return !!(v && String(v).trim());
}

function normalizeMiniPath(path) {
  let s = clean(path, 800);
  if (!s) return '';
  while (s.startsWith('/')) s = s.slice(1);
  return s;
}

function isValidMiniAppId(appId) {
  return MINI_APPID_RE.test(clean(appId, 64));
}

function parseWeAppInfo(raw, fallbackAppId) {
  if (!raw || typeof raw !== 'object') return null;
  const appId = clean(raw.app_id || raw.appId || raw.appid || raw.miniAppId || raw.mini_app_id || raw.wxAppId || fallbackAppId, 64);
  const path = normalizeMiniPath(raw.page_path || raw.pagePath || raw.path || raw.miniPath || raw.mini_path || '');
  if (!isValidMiniAppId(appId) || !path) return null;
  return { appId, path };
}

function decryptChannelConfig(ctx, channel) {
  const { findChannelDef } = require('../domain/channels');
  const def = findChannelDef(channel && channel.key);
  const cfg = { ...((channel && channel.config) || {}) };
  for (const f of (def && def.secretFields) || []) {
    const enc = cfg[f];
    if (!enc) continue;
    try { cfg[f] = decryptField(enc, ctx.config.fieldKey) || ''; } catch (e) { cfg[f] = ''; }
  }
  return cfg;
}

function extractMeituanTarget(resp, fallbackAppId) {
  const rawData = resp && resp.data !== undefined ? resp.data : (resp && resp.raw !== undefined ? resp.raw : resp);
  const data = Array.isArray(rawData) ? rawData[0] : rawData;
  if (!data || typeof data !== 'object') return null;
  const weApp = parseWeAppInfo(data.we_app_info || data.weAppInfo || data.miniProgram || data.mini_program, fallbackAppId);
  const appId = clean(
    (weApp && weApp.appId) || data.wxAppId || data.wx_app_id || data.appId || data.app_id ||
    data.miniAppId || data.mini_app_id || fallbackAppId,
    64
  );
  const linkType = toIntOrNull(data.linkType !== undefined ? data.linkType : data.link_type);
  const path = normalizeMiniPath(
    (weApp && weApp.path) ||
    data.miniPath || data.mini_path || data.pagePath || data.page_path || data.path ||
    (linkType === 4 ? data.link : '')
  );
  const deeplink = clean(
    data.deeplink || data.deepLink || data.deeplinkUrl || data.scheme ||
    (linkType === 3 ? (data.link || data.url) : ''),
    1000
  );
  const h5 = clean(
    data.h5 || data.h5Url || data.longH5 || data.long_h5 || data.shortH5 || data.short_h5 || data.url ||
    ((linkType === 1 || linkType === 2) ? data.link : ''),
    1000
  );
  if (isValidMiniAppId(appId) && path) {
    return { linkMode: 'mini_program', targetAppId: appId, miniPath: path, h5, deeplink, linkType };
  }
  if (deeplink && /^[a-z][a-z0-9+.-]*:\/\//i.test(deeplink)) {
    return { linkMode: 'deeplink', deeplink, h5, miniPath: path, linkType };
  }
  if (h5 && /^https?:\/\//i.test(h5)) {
    return { linkMode: 'h5', h5, url: h5, linkType };
  }
  return null;
}

const PLATFORM_ENTRIES = {
  '拼多多': 'https://mobile.yangkeduo.com/',
  '京东': 'https://m.jd.com/',
  '京东秒送': 'https://m.jd.com/',
  '京东快递': 'https://m.jd.com/',
  '唯品会': 'https://m.vip.com/',
  '美团': 'https://m.meituan.com/',
  '美团外卖': 'https://m.meituan.com/',
  '美团团购': 'https://m.meituan.com/',
  '美团酒店': 'https://m.meituan.com/',
  '美团门票': 'https://m.meituan.com/',
  '美团闪购': 'https://m.meituan.com/',
  '美团买药': 'https://m.meituan.com/',
  '美团民宿': 'https://m.meituan.com/',
  '饿了么': 'https://h5.ele.me/',
  '飞猪': 'https://m.fliggy.com/',
  '携程': 'https://m.ctrip.com/',
  '同程': 'https://m.ly.com/',
  '去哪儿': 'https://m.qunar.com/',
  '猫眼电影': 'https://m.maoyan.com/'
};

function isTaobaoProduct(p) {
  if (!p) return false;
  if (p.channelKey === 'taobao') return true;
  if (p.channelKey === 'jutuike') return false;
  return /^(淘宝|天猫)/.test(String(p.platform || '').trim());
}

function platformEntryUrl(platform) {
  const key = clean(platform, 40);
  if (!key || /淘宝|天猫/.test(key)) return '';
  for (const [name, url] of Object.entries(PLATFORM_ENTRIES)) {
    if (key.includes(name) || name.includes(key)) return url;
  }
  return '';
}

function productHasDirectLink(p) {
  if (!p) return false;
  if (isTaobaoProduct(p)) return false;
  if (hasText(p.mirrorAppId) && hasText(p.mirrorPath)) return true;
  if (hasText(p.mirrorDeeplink) || hasText(p.mirrorH5Url)) return true;
  if (hasText(p.jumpUrl) || hasText(p.deeplink) || hasText(p.linkUrl)) return true;
  if (p.channelKey === 'meituan' && hasText(p.productViewSign)) return true;
  if (p.channelKey === 'jutuike' && (Number(p.actId) > 0 || /^jutuike_\d+$/.test(String(p.id || '')))) return true;
  return false;
}

function productLinkCapability(p) {
  if (!p) return 'generic';
  if (isTaobaoProduct(p)) return 'copy_code';
  if (hasText(p.mirrorAppId) && hasText(p.mirrorPath)) return 'mini_program';
  if (p.channelKey === 'meituan' && hasText(p.productViewSign)) return 'meituan_dynamic';
  if (hasText(p.mirrorDeeplink)) return 'deeplink';
  if (hasText(p.mirrorH5Url) || hasText(p.jumpUrl) || hasText(p.linkUrl) || hasText(p.deeplink)) return 'h5';
  if (p.channelKey === 'jutuike' && (Number(p.actId) > 0 || /^jutuike_\d+$/.test(String(p.id || '')))) return 'jutuike_activity';
  return 'generic';
}

/** 公开商品动作元信息：对用户诚实说明「能直达 / 只能复制淘口令 / 走活动券 / 复制搜索」 */
function productActionMeta(p) {
  const cap = productLinkCapability(p);
  const platform = clean((p && p.platform) || '', 40) || '原平台';
  if (cap === 'copy_code') {
    return {
      actionType: 'copy_code', actionLabel: '复制淘口令去淘宝下单',
      capabilityLabel: '复制淘口令（不跳转外链）', copyLabel: '复制淘口令',
      entryUrl: ''
    };
  }
  if (cap === 'mini_program') {
    return { actionType: 'direct', actionLabel: '直达所选商品下单', capabilityLabel: '小程序直达已选商品 / 套餐', entryUrl: platformEntryUrl(platform) };
  }
  if (cap === 'meituan_dynamic' || cap === 'jutuike_activity') {
    return { actionType: 'direct', actionLabel: '打开原平台商品 / 活动页', capabilityLabel: '原平台商品 / 活动页直达', entryUrl: platformEntryUrl(platform) };
  }
  if (cap === 'deeplink' || cap === 'h5') {
    return { actionType: 'direct', actionLabel: '打开原平台指定商品页', capabilityLabel: '原平台指定商品页直达', entryUrl: platformEntryUrl(platform) };
  }
  return {
    actionType: 'fallback', actionLabel: '领平台优惠券或复制商品名搜索',
    capabilityLabel: '通用优惠券（需原平台选具体商品）', copyLabel: '复制商品名',
    entryUrl: platformEntryUrl(platform)
  };
}

/** 运营在商品上直接绑定的镜像目标：appId + miniPath / deeplink / H5 */
function resolveMirrorTarget(product) {
  const p = product || {};
  const fallbackH5 = clean(p.mirrorH5Url || p.jumpUrl || p.linkUrl || '', 1000);
  const fallbackDeeplink = clean(p.mirrorDeeplink || '', 1000);
  const legacyDeeplink = clean(p.deeplink || '', 1000);
  const h5 = fallbackH5 || (/^https?:\/\//i.test(legacyDeeplink) ? legacyDeeplink : '');
  const deeplink = fallbackDeeplink || (legacyDeeplink && !/^https?:\/\//i.test(legacyDeeplink) ? legacyDeeplink : '');

  if (hasText(p.mirrorAppId) && hasText(p.mirrorPath)) {
    const appId = clean(p.mirrorAppId, 64);
    const path = normalizeMiniPath(p.mirrorPath);
    if (isValidMiniAppId(appId) && path) {
      return {
        linkMode: 'mini_program', exact: true, source: 'mirror',
        targetAppId: appId, miniPath: path, h5, deeplink,
        note: '将打开原平台小程序中已选好的商品 / 套餐，支付与售后在原平台完成'
      };
    }
  }
  if (deeplink) {
    return {
      linkMode: 'deeplink', exact: true, source: 'mirror',
      deeplink, h5, note: '将唤起原平台 App 指定商品页，支付与售后在原平台完成'
    };
  }
  if (h5) {
    return {
      linkMode: 'h5', exact: true, source: 'mirror',
      url: h5, h5, deeplink: '', note: '将打开原平台指定商品页，支付与售后在原平台完成'
    };
  }
  return null;
}

/** 美团联盟：按 productViewSign 实时换取小程序路径 / H5 / deeplink */
async function resolveMeituanTarget(ctx, product, channel) {
  if (!product || product.channelKey !== 'meituan') return null;
  const productViewSign = clean(product.productViewSign, 500);
  if (!productViewSign) return null;
  const cfg = decryptChannelConfig(ctx, channel);
  const appKey = clean(cfg.appKey || cfg.appkey, 300);
  const secret = clean(cfg.secret, 500);
  const sid = clean(cfg.sid, 200);
  if (!appKey || !secret || !sid) throw new Error('美团联盟 appKey / secret / sid 未配置完整');
  const client = ctx.meituanClient || require('../integrations/meituan');
  const linkType = toIntOrNull(product.mirrorLinkType) || 4;
  const resp = await client.getReferralLink({
    appKey, secret, sid, productViewSign,
    platform: toIntOrNull(product.mirrorPlatform),
    bizLine: toIntOrNull(product.mirrorBizLine),
    linkType,
    actId: clean(cfg.actId || product.actId || '', 80) || undefined,
    fetchImpl: ctx.fetchImpl,
    baseUrl: ctx.meituanBaseUrl,
    timeoutMs: ctx.meituanTimeoutMs
  });
  const fallbackAppId = clean(product.mirrorAppId || cfg.wxAppId || '', 64);
  const target = extractMeituanTarget(resp, fallbackAppId);
  if (!target) throw new Error('美团联盟未返回可用的指定商品直达路径');
  return {
    ...target,
    exact: true,
    source: 'meituan_api',
    upstreamSid: sid,
    note: target.linkMode === 'mini_program'
      ? '将打开美团小程序中已选好的商品 / 套餐，支付与售后在原平台完成'
      : '将打开美团指定商品页，支付与售后在原平台完成'
  };
}

module.exports = {
  MINI_APPID_RE,
  clean,
  normalizeMiniPath,
  isValidMiniAppId,
  parseWeAppInfo,
  decryptChannelConfig,
  extractMeituanTarget,
  productHasDirectLink,
  productLinkCapability,
  productActionMeta,
  isTaobaoProduct,
  platformEntryUrl,
  PLATFORM_ENTRIES,
  resolveMirrorTarget,
  resolveMeituanTarget
};
