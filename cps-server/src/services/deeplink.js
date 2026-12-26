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
  let info = raw;
  // 上游偶发把小程信息序列化成 JSON 字符串返回，这里做一次防御性解析
  if (typeof info === 'string') {
    const s = info.trim();
    if (!s) return null;
    try { info = JSON.parse(s); } catch (e) { return null; }
  }
  if (!info || typeof info !== 'object') return null;
  const appId = clean(info.app_id || info.appId || info.appid || info.miniAppId || info.mini_app_id || info.wxAppId || fallbackAppId, 64);
  const path = normalizeMiniPath(info.page_path || info.pagePath || info.path || info.miniPath || info.mini_path || '');
  // 联盟返回的小程序信息可能只有 app_id（无 path），同样允许直达小程序首页
  if (!isValidMiniAppId(appId)) return null;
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
  const rawResp = resp && typeof resp === 'object' ? resp : {};
  const rawJson = rawResp.raw && typeof rawResp.raw === 'object' ? rawResp.raw : {};
  const rawData = rawResp.data !== undefined ? rawResp.data : (rawResp.raw !== undefined ? rawResp.raw : rawResp);
  const dataCandidate = Array.isArray(rawData) ? rawData[0] : rawData;
  const data = (dataCandidate && typeof dataCandidate === 'object') ? dataCandidate : {};
  // 美团联盟 linkTypeList 模式下 data 可能为 null，真实链接放在 referralLinkMap（"4"=小程序路径，"1"=H5）
  const linkMap = (rawResp.referralLinkMap && typeof rawResp.referralLinkMap === 'object' && rawResp.referralLinkMap)
    || (data.referralLinkMap && typeof data.referralLinkMap === 'object' && data.referralLinkMap)
    || (rawJson.referralLinkMap && typeof rawJson.referralLinkMap === 'object' && rawJson.referralLinkMap)
    || (rawJson.data && rawJson.data.referralLinkMap && typeof rawJson.data.referralLinkMap === 'object' && rawJson.data.referralLinkMap)
    || {};
  const pickMap = (key) => {
    const v = linkMap[key] !== undefined ? linkMap[key] : linkMap[Number(key)];
    return typeof v === 'string' ? v : '';
  };
  const mapMini = normalizeMiniPath(pickMap('4'));
  const mapH5 = clean(pickMap('1'), 1000);
  if (!dataCandidate && !mapMini && !mapH5) return null;
  const weApp = parseWeAppInfo(data.we_app_info || data.weAppInfo || data.miniProgram || data.mini_program, fallbackAppId);
  const appId = clean(
    (weApp && weApp.appId) || data.wxAppId || data.wx_app_id || data.appId || data.app_id ||
    data.miniAppId || data.mini_app_id || fallbackAppId,
    64
  );
  const linkType = toIntOrNull(data.linkType !== undefined ? data.linkType : data.link_type);
  const path = normalizeMiniPath(
    (weApp && weApp.path) ||
    mapMini ||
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
    mapH5 ||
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

/** 美团小程序 appId（美团外卖 / 美团团购 / 酒店门票等美团系场景统一直达） */
const MEITUAN_MINI_APP_ID = 'wxde8ac0a21135c07d';
/** 品牌点餐小程序 appId（肯德基/汉堡王/必胜客/星巴克/瑞幸/库迪/奈雪/喜茶/百果园/华莱士等渠道下发品牌点餐活动） */
const BRAND_ORDER_MINI_APP_ID = 'wx89752980e795bfde';
const BRAND_ORDER_LABEL_RE = /肯德基|kfc|汉堡王|burger\s*king|必胜客|pizza\s*hut|星巴克|starbucks|瑞幸|luckin|库迪|cotti|奈雪|喜茶|百果园|华莱士|wallace/i;

/**
 * 平台微信小程序直达路由表：
 * 已对接/可公开展示的平台只要存在微信小程序，就优先直跳小程序；
 * 没有小程序（或无法核实 appId）时才回退复制专属码 / 淘口令。
 * 运营可在渠道配置 wxAppId / miniPath 或商品/活动 mirrorAppId / mirrorPath 覆盖。
 */
const PLATFORM_MINI_ROUTES = [
  { name: '美团外卖', match: /^美团外卖/, appId: 'wx2c348cf579062e56', path: '' },
  { name: '美团优选', match: /^美团优选/, appId: 'wx77af438b3505c00e', path: '' },
  { name: '美团', match: /^美团/, appId: MEITUAN_MINI_APP_ID, path: '' },
  { name: '京东', match: /^京东(?!快递)/, appId: 'wx91d27dbf599dff74', path: '' },
  { name: '拼多多', match: /^拼多多/, appId: 'wxa918198f16869201', path: '' },
  { name: '滴滴出行', match: /^滴滴/, appId: 'wxaf35009675aa0b2a', path: '' },
  { name: '高德打车', match: /^高德/, appId: 'wxbc0cf9b963bd3550', path: '' },
  { name: '花小猪打车', match: /^花小猪/, appId: 'wxd98a20e429ce834b', path: '' },
  { name: '饿了么', match: /^饿了么/, appId: 'wxece3a9a4c82f58c9', path: '' },
  { name: '同程旅行', match: /^同程/, appId: 'wx336dcaf6a1ecf632', path: '' },
  { name: '品牌点餐', match: BRAND_ORDER_LABEL_RE, appId: BRAND_ORDER_MINI_APP_ID, path: '' }
];
// 渠道下发活动实际会返回的小程序（与小程序端 TARGET_APP_IDS 白名单保持一致）
const CHANNEL_DELIVERED_APP_IDS = [
  'wx6a96c49f29850eb5', // 飞猪
  'wx6ce7b07bf7fe6048', // 电影票合作方
  'wx89752980e795bfde', // 品牌点餐
  'wxfdba1f3193621ebf'  // 美团试吃官
];

function resolvePlatformMiniRoute(platform) {
  const label = clean(platform, 40);
  if (!label || /淘宝|天猫/.test(label)) return null;
  for (const r of PLATFORM_MINI_ROUTES) {
    if (r.match.test(label)) return { name: r.name, appId: r.appId, path: r.path };
  }
  return null;
}

/**
 * 活动 H5 直达对应平台微信小程序：
 * - 平台已确认有微信小程序（PLATFORM_MINI_ROUTES）时，聚合活动只返回 H5 也升级为直跳该平台小程序；
 * - 美团 click.meituan.com 活动链接可用美团小程序内置 webview 打开原活动页（保留归因参数）；
 * - 其余情况打开平台小程序首页，同时保留 H5 链接作为页面内兜底。
 */
function resolveActivityPlatformMini(platformLabel, urls = {}, opts = {}) {
  const rawLabel = clean(platformLabel, 40);
  const label = rawLabel || clean(opts.platform || '', 40);
  if (!label) return null;
  const extraAllowed = Array.isArray(opts.extraAppIds) ? opts.extraAppIds : [];
  const cfgAppId = clean(opts.appId || opts.mirrorAppId || opts.miniAppId || '', 64);
  const cfgPath = normalizeMiniPath(opts.miniPath || opts.mirrorPath || '');
  const candidates = [urls.url, urls.longUrl, urls.h5].map(u => clean(u, 1000)).filter(u => /^https?:\/\//i.test(u));
  const hostOf = (u) => { try { return new URL(u).hostname.toLowerCase(); } catch (e) { return ''; } };
  if (/^美团/.test(label)) {
    const clickUrl = candidates.find(u => {
      const h = hostOf(u);
      return h === 'click.meituan.com' || /(^|\.)meituan\.com$/.test(h);
    });
    if (clickUrl) {
      const base = clickUrl.split('#')[0];
      if (hostOf(base) === 'click.meituan.com') {
        return { appId: MEITUAN_MINI_APP_ID, path: 'index/pages/h5/h5?weburl=' + encodeURIComponent(base), source: 'platform_route' };
      }
    }
    return { appId: MEITUAN_MINI_APP_ID, path: '', source: 'platform_route' };
  }
  let route = resolvePlatformMiniRoute(label);
  // 品牌名（肯德基/汉堡王/必胜客/星巴克/瑞幸/库迪/奈雪/喜茶/百果园/华莱士）未在平台路由命中时，按品牌点餐小程序兜底
  if (!route && BRAND_ORDER_LABEL_RE.test(label)) route = { name: '品牌点餐', appId: BRAND_ORDER_MINI_APP_ID, path: '' };
  if (route) {
    let appId = route.appId;
    let source = route.name === '品牌点餐' ? 'brand_route' : 'platform_route';
    let path = route.path || '';
    // 活动/平台配置指定了白名单内的小程序时优先使用配置（可按活动配置指定品牌/页面）
    if (isValidMiniAppId(cfgAppId) && isAllowedTargetAppId(cfgAppId, [...extraAllowed, route.appId])) {
      appId = cfgAppId;
      source = 'activity_config';
    }
    if (cfgPath) {
      path = cfgPath;
      source = 'activity_config';
    }
    if (/^京东/.test(label)) {
      const jdUrl = candidates.find(u => /(^|\.)jd\.com$/i.test(hostOf(u)));
      if (jdUrl) path = 'pages/h5_wv_independ/pages/union/index?spreadUrl=' + encodeURIComponent(jdUrl.split('#')[0]);
    }
    if (/^同程/.test(label)) {
      const tcUrl = candidates.find(u => /(^|\.)(elong\.com|17u\.cn|ly\.com)$/i.test(hostOf(u)));
      if (tcUrl) path = 'page/home/webview/webview?src=' + encodeURIComponent(tcUrl.split('#')[0]);
    }
    return { appId, path, source };
  }
  // 平台路由表未覆盖时，仍允许活动/渠道配置中显式声明且在白名单内的小程序兜底
  if (isValidMiniAppId(cfgAppId) && isAllowedTargetAppId(cfgAppId, extraAllowed)) {
    return { appId: cfgAppId, path: cfgPath, source: 'activity_config' };
  }
  return null;
}

function platformMiniAppIds() {
  const ids = new Set(PLATFORM_MINI_ROUTES.map(r => r.appId));
  for (const id of CHANNEL_DELIVERED_APP_IDS) ids.add(id);
  return Array.from(ids).filter(isValidMiniAppId);
}

/** 小程序 appId 白名单校验：仅允许已知平台/渠道下发小程序及调用方显式传入的配置 appId，防止下发任意 AppID */
function isAllowedTargetAppId(appId, extraAppIds = []) {
  if (!isValidMiniAppId(appId)) return false;
  const id = clean(appId, 64);
  const allowed = new Set(platformMiniAppIds());
  for (const extra of (Array.isArray(extraAppIds) ? extraAppIds : [extraAppIds])) {
    const e = clean(extra, 64);
    if (isValidMiniAppId(e)) allowed.add(e);
  }
  return allowed.has(id);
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
  '猫眼电影': 'https://m.maoyan.com/',
  '万达影城': 'https://www.wandacinemas.com/',
  '淘票票': 'https://www.taopiaopiao.com/',
  '滴滴出行': 'https://www.didiglobal.com/',
  '滴滴': 'https://www.didiglobal.com/',
  '高德打车': 'https://m.amap.com/',
  '花小猪打车': 'https://m.didiglobal.com/',
  '中石化': 'https://www.sinopecsales.com/',
  '中石油': 'https://www.cnpc.com.cn/',
  '特来电': 'https://www.teld.cn/',
  '星星充电': 'https://www.starcharge.com/',
  '菜鸟裹裹': 'https://www.cainiao.com/',
  '菜鸟': 'https://www.cainiao.com/',
  '顺丰速运': 'https://www.sf-express.com/',
  '顺丰': 'https://www.sf-express.com/',
  '腾讯视频': 'https://v.qq.com/',
  '网易云音乐': 'https://music.163.com/',
  '爱奇艺': 'https://www.iqiyi.com/',
  '优酷': 'https://www.youku.com/',
  '芒果TV': 'https://www.mgtv.com/',
  'QQ音乐': 'https://y.qq.com/',
  'WPS': 'https://www.wps.cn/',
  '百度网盘': 'https://pan.baidu.com/'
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
  // 美团系统一可直达美团小程序（实时联盟转链优先，失败时配置化 appId 直达）
  if (p.channelKey === 'meituan') return true;
  if (resolvePlatformMiniRoute(p.platform)) return true;
  if (p.channelKey === 'jutuike' && (Number(p.actId) > 0 || /^jutuike_\d+$/.test(String(p.id || '')))) return true;
  return false;
}

/** 聚合电商里的淘宝商品：淘宝在微信内无小程序，优先淘口令，转链不可用时回退商品页链接 */
function isJutuikeTaobaoProduct(p) {
  if (!p) return false;
  if (p.ecSource === 'jutuike' && (p.goodsSource === 'taobao' || p.platform === '淘宝' || p.platform === '天猫')) return true;
  return false;
}

function productLinkCapability(p) {
  if (!p) return 'generic';
  if (isJutuikeTaobaoProduct(p)) return 'taobao_link';
  if (isTaobaoProduct(p)) return 'copy_code';
  if (hasText(p.mirrorAppId) && hasText(p.mirrorPath)) return 'mini_program';
  if (p.channelKey === 'meituan') return 'meituan_dynamic';
  if (resolvePlatformMiniRoute(p.platform)) return 'mini_route';
  if (hasText(p.mirrorDeeplink)) return 'deeplink';
  if (hasText(p.mirrorH5Url) || hasText(p.jumpUrl) || hasText(p.linkUrl) || hasText(p.deeplink)) return 'h5';
  if (p.channelKey === 'jutuike' && (Number(p.actId) > 0 || /^jutuike_\d+$/.test(String(p.id || '')))) return 'jutuike_activity';
  return 'generic';
}

/** 公开商品动作元信息：对用户诚实说明「能直达 / 只能复制淘口令 / 走活动券 / 复制搜索」 */
function productActionMeta(p) {
  const cap = productLinkCapability(p);
  const rawPlatform = clean((p && p.platform) || '', 40) || '平台';
  const scene = p && p.scene;
  const platform = scene === 'waimai' && /^淘宝/.test(rawPlatform)
    ? '淘宝闪购'
    : (scene === 'waimai' && /^美团/.test(rawPlatform) ? '美团' : rawPlatform);
  if (scene === 'waimai') {
    if (/淘宝/.test(platform)) {
      return {
        actionType: 'copy_code', actionLabel: `复制淘口令去${platform}下单`,
        capabilityLabel: `复制${platform}淘口令`, copyLabel: '复制淘口令',
        entryUrl: platformEntryUrl(platform)
      };
    }
    if (/^美团/.test(platform)) {
      return {
        actionType: 'direct', actionLabel: '去美团小程序下单',
        capabilityLabel: '优先打开美团小程序，失败可复制专属码', copyLabel: '复制专属码',
        entryUrl: platformEntryUrl(platform)
      };
    }
  }
  if (/抖音/.test(platform)) {
    return {
      actionType: 'copy_code', actionLabel: '复制抖音口令去抖音下单',
      capabilityLabel: '复制抖音口令（不跳转外链）', copyLabel: '复制抖音口令',
      entryUrl: ''
    };
  }
  if (cap === 'taobao_link') {
    return {
      actionType: 'copy_code', actionLabel: '复制淘口令去淘宝下单',
      capabilityLabel: '复制淘口令（不跳转外链）', copyLabel: '复制淘口令',
      entryUrl: ''
    };
  }
  if (cap === 'copy_code') {
    return {
      actionType: 'copy_code', actionLabel: '复制淘口令去淘宝下单',
      capabilityLabel: '复制淘口令（不跳转外链）', copyLabel: '复制淘口令',
      entryUrl: ''
    };
  }
  if (cap === 'mini_program' || cap === 'mini_route') {
    return {
      actionType: 'direct', actionLabel: `去${platform}小程序下单`,
      capabilityLabel: cap === 'mini_program' ? '小程序打开已选商品 / 套餐' : `打开${platform}微信小程序，失败可复制专属码`,
      copyLabel: '复制专属码', entryUrl: platformEntryUrl(platform)
    };
  }
  if (cap === 'meituan_dynamic' || cap === 'jutuike_activity') {
    return { actionType: 'direct', actionLabel: '打开商品 / 活动页', capabilityLabel: '打开商品 / 活动页', entryUrl: platformEntryUrl(platform) };
  }
  if (cap === 'deeplink' || cap === 'h5') {
    return { actionType: 'direct', actionLabel: '打开指定商品页', capabilityLabel: '打开指定商品页', entryUrl: platformEntryUrl(platform) };
  }
  return {
    actionType: 'fallback', actionLabel: `去${platform}领券下单`,
    capabilityLabel: '打开领券入口或复制专属码（专属码仅本平台领券记录）', copyLabel: '复制专属码',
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
        note: '将打开小程序中已选好的商品 / 套餐，支付与售后由商家平台提供'
      };
    }
  }
  if (deeplink) {
    return {
      linkMode: 'deeplink', exact: true, source: 'mirror',
      deeplink, h5, note: '将唤起 App 打开指定商品页，支付与售后由商家平台提供'
    };
  }
  if (h5) {
    return {
      linkMode: 'h5', exact: true, source: 'mirror',
      url: h5, h5, deeplink: '', note: '将打开指定商品页，支付与售后由商家平台提供'
    };
  }
  return null;
}

/** 美团联盟：按 productViewSign 实时换取小程序路径 / H5 / deeplink；clickToken 存在时作为本次点击专属 sid 写入转链，订单按 sid 精确归因 */
async function resolveMeituanTarget(ctx, product, channel, clickToken) {
  if (!product || product.channelKey !== 'meituan') return null;
  // 同步落库的美团商品把 productViewSign 存在 platformItemId / externalId，兼容直接传入的 productViewSign
  const productViewSign = clean(product.productViewSign || product.platformItemId || product.externalId, 500);
  if (!productViewSign) return null;
  const cfg = decryptChannelConfig(ctx, channel);
  const appKey = clean(cfg.appKey || cfg.appkey, 300);
  const secret = clean(cfg.secret, 500);
  const sid = clean(clickToken || cfg.sid, 64);
  if (!appKey || !secret || !sid) throw new Error('美团联盟 appKey / secret / sid 未配置完整');
  const client = ctx.meituanClient || require('../integrations/meituan');
  const linkType = toIntOrNull(product.mirrorLinkType) || 4;
  const resp = await client.getReferralLink({
    config: { ...cfg, appKey, secret, sid },
    appKey, secret, sid, productViewSign,
    platform: toIntOrNull(product.mirrorPlatform),
    bizLine: toIntOrNull(product.mirrorBizLine),
    linkType,
    linkTypeList: [1, 4],
    actId: clean(cfg.actId || product.actId || '', 80) || undefined,
    fetchImpl: ctx.fetchImpl,
    endpoint: ctx.meituanBaseUrl || undefined,
    baseUrl: ctx.meituanBaseUrl,
    timeoutMs: ctx.meituanTimeoutMs
  });
  const fallbackAppId = clean(product.mirrorAppId || cfg.wxAppId || MEITUAN_MINI_APP_ID, 64);
  const target = extractMeituanTarget(resp, fallbackAppId);
  if (!target) throw new Error('美团联盟未返回可用的商品路径');
  return {
    ...target,
    exact: true,
    source: 'meituan_api',
    upstreamSid: sid,
    note: target.linkMode === 'mini_program'
      ? '将打开美团小程序中已选好的商品 / 套餐，支付与售后由商家平台提供'
      : '将打开美团指定商品页，支付与售后由商家平台提供'
  };
}

/** 美团联盟活动转链：按 actId 生成带 sid 的活动链接 / 小程序路径（适用于无 productViewSign 的外卖等通用券）；clickToken 作为本次点击专属 sid */
async function resolveMeituanActivityTarget(ctx, product, channel, clickToken) {
  if (!product || product.channelKey !== 'meituan') return null;
  const cfg = decryptChannelConfig(ctx, channel);
  const actId = clean(cfg.actId || product.actId || '', 80);
  if (!actId) return null;
  const appKey = clean(cfg.appKey || cfg.appkey, 300);
  const secret = clean(cfg.secret, 500);
  const sid = clean(clickToken || cfg.sid, 64);
  if (!appKey || !secret || !sid) throw new Error('美团联盟 appKey / secret / sid 未配置完整');
  const client = ctx.meituanClient || require('../integrations/meituan');
  const resp = await client.getReferralLink({
    config: { ...cfg, appKey, secret, sid },
    appKey, secret, sid, actId,
    platform: toIntOrNull(product.mirrorPlatform),
    bizLine: toIntOrNull(product.mirrorBizLine),
    linkType: toIntOrNull(product.mirrorLinkType) || 4,
    linkTypeList: [1, 4],
    fetchImpl: ctx.fetchImpl,
    endpoint: ctx.meituanBaseUrl || undefined,
    baseUrl: ctx.meituanBaseUrl,
    timeoutMs: ctx.meituanTimeoutMs
  });
  const fallbackAppId = clean(product.mirrorAppId || cfg.wxAppId || MEITUAN_MINI_APP_ID, 64);
  const target = extractMeituanTarget(resp, fallbackAppId);
  if (!target) throw new Error('美团联盟未返回可用的活动推广路径');
  return {
    ...target,
    exact: false,
    source: 'meituan_activity',
    upstreamSid: sid,
    note: target.linkMode === 'mini_program'
      ? '将打开美团小程序活动页，具体商品 / 套餐以活动页为准，支付与售后由商家平台提供'
      : '将打开美团活动页，具体商品 / 套餐以活动页为准，支付与售后由商家平台提供'
  };
}

/**
 * 配置化小程序直达（美团等已确认 appId 的平台）：
 * 无真实联盟 productViewSign / 活动凭证时，用渠道配置或默认 appId 直接打开原平台小程序，
 * 首页可省略 path；有 path 时附带本平台归因参 ct。失败由前端回退到带归因专属码。
 */
function resolveConfiguredMiniTarget(product, channel, clickToken) {
  const p = product || {};
  const cfg = (channel && channel.config) || {};
  const platformLabel = clean(p.platform || '', 40);
  let appId = clean(p.mirrorAppId || p.miniAppId || cfg.wxAppId || cfg.miniAppId || '', 64);
  let source = 'mini_config';
  let route = null;
  if (!isValidMiniAppId(appId) && (/^美团/.test(platformLabel) || p.channelKey === 'meituan' || (channel && channel.key === 'meituan'))) {
    appId = MEITUAN_MINI_APP_ID;
  }
  if (!isValidMiniAppId(appId)) {
    route = resolvePlatformMiniRoute(platformLabel);
    if (route) {
      appId = route.appId;
      source = 'platform_route';
    }
  }
  if (!isValidMiniAppId(appId)) return null;
  let path = normalizeMiniPath(p.miniPath || p.mirrorPath || cfg.miniPath || cfg.wxMiniPath || (route && route.path) || '');
  if (path && (path.length > 480 || path.indexOf('..') >= 0 || /[\u0000-\u001f]/.test(path))) path = '';
  if (path && clickToken) {
    path += (path.indexOf('?') >= 0 ? '&' : '?') + 'ct=' + encodeURIComponent(clickToken);
  }
  return {
    linkMode: 'mini_program', exact: false, source,
    targetAppId: appId, miniPath: path,
    note: path
      ? '将打开小程序指定页面，支付与售后由商家平台提供'
      : '将打开小程序首页，具体商品 / 套餐以页面为准，支付与售后由商家平台提供'
  };
}

module.exports = {
  MINI_APPID_RE,
  MEITUAN_MINI_APP_ID,
  BRAND_ORDER_MINI_APP_ID,
  BRAND_ORDER_LABEL_RE,
  PLATFORM_MINI_ROUTES,
  CHANNEL_DELIVERED_APP_IDS,
  resolvePlatformMiniRoute,
  platformMiniAppIds,
  isAllowedTargetAppId,
  clean,
  normalizeMiniPath,
  isValidMiniAppId,
  parseWeAppInfo,
  resolveActivityPlatformMini,
  isJutuikeTaobaoProduct,
  decryptChannelConfig,
  extractMeituanTarget,
  productHasDirectLink,
  productLinkCapability,
  productActionMeta,
  isTaobaoProduct,
  platformEntryUrl,
  PLATFORM_ENTRIES,
  resolveMirrorTarget,
  resolveMeituanTarget,
  resolveMeituanActivityTarget,
  resolveConfiguredMiniTarget
};
