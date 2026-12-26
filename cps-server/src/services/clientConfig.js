'use strict';

/**
 * 小程序端动态运行配置（中台可编辑）：
 * - scenePlatforms：各场景允许展示的平台（白名单）
 * - platformTabs：各场景页面顶部平台选项（value 与商品 platform 对齐，label 为展示名，如抖音团购）
 * - showPlatformTabs：是否展示平台选项条
 * - defaultPlatform：各场景默认平台
 * 后续新增 拼多多 / 抖音团购 / 抖音电商 等平台或活动商品，只在中台保存配置即可下发，
 * 用户端无需重新上传小程序。配置保存在 system_params.client_config。
 */
const configSvc = require('./config');

const SCENE_META = [
  { key: 'ec', name: '电商隐藏券', supportsTabs: true },
  { key: 'groupbuy', name: '本地生活（团购）', supportsTabs: true },
  { key: 'waimai', name: '外卖红包', supportsTabs: true },
  { key: 'instant', name: '闪购即时零售', supportsTabs: true },
  { key: 'hotel', name: '酒店民宿', supportsTabs: true },
  { key: 'ticket', name: '景点门票', supportsTabs: true },
  { key: 'movie', name: '电影票', supportsTabs: true },
  { key: 'ride', name: '打车加油', supportsTabs: true },
  { key: 'express', name: '快递优惠券', supportsTabs: true },
  { key: 'software', name: '会员卡券', supportsTabs: true },
  { key: 'travel', name: '机票火车票', supportsTabs: true }
];

const DEFAULT_SCENE_PLATFORMS = {
  // 抖音电商/抖音团购暂无可用渠道（香折无接口、聚推客未授权且抖音团购已下线），默认不展示；
  // 后续拿到权限可在中台「用户端频道与平台」添加回来，无需更新小程序。唯品会保留白名单待接入后启用。
  ec: ['京东', '淘宝', '拼多多', '唯品会'],
  waimai: ['美团', '淘宝闪购'],
  groupbuy: ['美团'],
  instant: ['美团', '淘宝闪购'],
  hotel: ['美团', '飞猪', '同程'],
  ticket: ['美团', '飞猪', '同程'],
  movie: ['电影票'],
  ride: ['滴滴出行', '高德打车', '花小猪', '同程'],
  express: ['快递优惠'],
  software: ['会员卡券'],
  travel: ['同程', '飞猪', '去哪儿', '携程']
};

function tab(value, label, color) {
  return { value, label: label || value, color: color || '#374151', enabled: true };
}

const DEFAULT_PLATFORM_TABS = {
  ec: [
    tab('京东', '京东', '#E1251B'),
    tab('淘宝', '淘宝', '#FF6A00'),
    tab('拼多多', '拼多多', '#E02E24')
  ],
  groupbuy: [
    tab('美团', '美团', '#FFD100')
  ],
  waimai: [tab('美团', '美团', '#FFD100'), tab('淘宝闪购', '淘宝闪购', '#FF6A00')],
  instant: [tab('美团', '美团', '#FFD100'), tab('淘宝闪购', '淘宝闪购', '#FF6A00')],
  hotel: [tab('美团', '美团', '#FFD100')],
  ticket: [tab('美团', '美团', '#FFD100')],
  movie: [tab('电影票', '电影票', '#F0506E')],
  ride: [tab('滴滴出行', '滴滴出行', '#FF7A1A'), tab('高德打车', '高德打车', '#3B7BFF')],
  express: [tab('快递优惠', '快递优惠', '#2F7BE4')],
  software: [tab('会员卡券', '会员卡券', '#7C5CFC')],
  travel: [tab('同程', '同程', '#00A6A6'), tab('飞猪', '飞猪', '#FFB400')]
};

const DEFAULT_SHOW_PLATFORM_TABS = {
  ec: true,
  groupbuy: true,
  waimai: false,
  instant: false,
  hotel: false,
  ticket: false,
  movie: false,
  ride: false,
  express: false,
  software: false,
  travel: false
};

const DEFAULT_PLATFORM = {
  ec: '京东',
  groupbuy: '美团',
  waimai: '美团',
  instant: '美团',
  hotel: '美团',
  ticket: '美团'
};

const DEFAULT_CLIENT_CONFIG = {
  version: 1,
  showPlatformTabs: DEFAULT_SHOW_PLATFORM_TABS,
  defaultPlatform: DEFAULT_PLATFORM,
  scenePlatforms: DEFAULT_SCENE_PLATFORMS,
  platformTabs: DEFAULT_PLATFORM_TABS,
  // 额外允许用户端直跳的小程序 AppID（后续接入拼多多 / 抖音等新平台时在中台添加，无需重发小程序）
  // 拼多多：聚推客转链返回的拼多多小程序 AppID（wxa918198f16869201）
  allowedMiniAppIds: ['wxa918198f16869201']
};

function clone(v) {
  return JSON.parse(JSON.stringify(v));
}

function uniqueStrings(arr) {
  const seen = new Set();
  const out = [];
  for (const x of (Array.isArray(arr) ? arr : [])) {
    const s = String(x == null ? '' : x).trim().slice(0, 24);
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

function sanitizeColor(c) {
  const s = String(c || '').trim();
  if (/^#[0-9a-fA-F]{3,8}$/.test(s)) return s;
  return '#374151';
}

function normalizeTab(t) {
  if (!t) return null;
  if (typeof t === 'string') {
    const value = t.trim().slice(0, 24);
    return value ? { value, label: value, color: '#374151', enabled: true } : null;
  }
  const value = String(t.value != null ? t.value : (t.platform || t.name || '')).trim().slice(0, 24);
  if (!value) return null;
  return {
    value,
    label: String(t.label || value).trim().slice(0, 24) || value,
    color: sanitizeColor(t.color),
    enabled: t.enabled !== false
  };
}

function sanitizeConfig(input, base) {
  const src = input && typeof input === 'object' ? input : {};
  const fallback = base || DEFAULT_CLIENT_CONFIG;
  const sceneKeys = Array.from(new Set([
    ...Object.keys(DEFAULT_SCENE_PLATFORMS),
    ...Object.keys((src.scenePlatforms && typeof src.scenePlatforms === 'object') ? src.scenePlatforms : {}),
    ...Object.keys((src.platformTabs && typeof src.platformTabs === 'object') ? src.platformTabs : {})
  ]));

  const srcTabs = (src.platformTabs && typeof src.platformTabs === 'object') ? src.platformTabs : null;
  const srcAllowed = (src.scenePlatforms && typeof src.scenePlatforms === 'object') ? src.scenePlatforms : null;
  const srcShow = (src.showPlatformTabs && typeof src.showPlatformTabs === 'object') ? src.showPlatformTabs : null;
  const srcDefault = (src.defaultPlatform && typeof src.defaultPlatform === 'object') ? src.defaultPlatform : null;

  const platformTabs = {};
  const scenePlatforms = {};
  const showPlatformTabs = {};
  const defaultPlatform = {};

  for (const scene of sceneKeys) {
    const hasSrcTabs = srcTabs && Array.isArray(srcTabs[scene]);
    const hasSrcAllowed = srcAllowed && Array.isArray(srcAllowed[scene]);
    let tabs;
    if (hasSrcTabs) tabs = srcTabs[scene].map(normalizeTab).filter(Boolean).slice(0, 16);
    else if (fallback.platformTabs && Array.isArray(fallback.platformTabs[scene])) tabs = clone(fallback.platformTabs[scene]);
    else tabs = [];
    // 去重
    const seen = new Set();
    tabs = tabs.filter(t => { if (seen.has(t.value)) return false; seen.add(t.value); return true; });

    const enabledValues = tabs.filter(t => t.enabled !== false).map(t => t.value);
    if (hasSrcTabs) {
      // 有页面选项配置的场景：白名单与启用选项保持一致，禁用/删除选项即不再下发对应平台商品
      platformTabs[scene] = tabs;
      scenePlatforms[scene] = uniqueStrings(enabledValues);
    } else if (hasSrcAllowed) {
      const allowed = uniqueStrings(srcAllowed[scene]);
      scenePlatforms[scene] = allowed;
      platformTabs[scene] = tabs.length ? tabs : allowed.map(v => ({ value: v, label: v, color: '#374151', enabled: true }));
    } else {
      platformTabs[scene] = tabs;
      scenePlatforms[scene] = uniqueStrings(enabledValues.length ? enabledValues : ((fallback.scenePlatforms && fallback.scenePlatforms[scene]) || []));
    }

    const defShow = !!(fallback.showPlatformTabs && fallback.showPlatformTabs[scene]);
    showPlatformTabs[scene] = srcShow && typeof srcShow[scene] === 'boolean' ? srcShow[scene] : defShow;

    const allowedSet = new Set(scenePlatforms[scene]);
    const defVal = srcDefault && srcDefault[scene] ? String(srcDefault[scene]).trim() : '';
    const fallbackDef = (fallback.defaultPlatform && fallback.defaultPlatform[scene]) || '';
    const enabledValuesNow = (platformTabs[scene] || []).filter(t => t.enabled !== false).map(t => t.value);
    defaultPlatform[scene] = (defVal && allowedSet.has(defVal)) ? defVal
      : ((fallbackDef && allowedSet.has(fallbackDef)) ? fallbackDef
        : (enabledValuesNow[0] || scenePlatforms[scene][0] || ''));
  }

  const rawIds = Array.isArray(src.allowedMiniAppIds)
    ? src.allowedMiniAppIds
    : ((fallback && Array.isArray(fallback.allowedMiniAppIds)) ? fallback.allowedMiniAppIds : []);
  const allowedMiniAppIds = Array.from(new Set(rawIds.map(x => String(x == null ? '' : x).trim()).filter(x => /^wx[0-9a-fA-F]{16}$/.test(x)))).slice(0, 50);

  return {
    version: Number(src.version) || Number(fallback.version) || 1,
    showPlatformTabs,
    defaultPlatform,
    scenePlatforms,
    platformTabs,
    allowedMiniAppIds,
    updatedAt: src.updatedAt || null,
    updatedBy: src.updatedBy || null
  };
}

async function getClientConfig(ctx) {
  let doc = null;
  try {
    doc = await ctx.store.get('system_params', 'client_config');
  } catch (e) { doc = null; }
  if (!doc || !doc.value) return clone(DEFAULT_CLIENT_CONFIG);
  return sanitizeConfig(doc.value, DEFAULT_CLIENT_CONFIG);
}

async function getClientConfigForAdmin(ctx) {
  const config = await getClientConfig(ctx);
  return { config, defaults: clone(DEFAULT_CLIENT_CONFIG), scenes: SCENE_META };
}

async function updateClientConfig(ctx, actor, input, meta = {}) {
  const current = await getClientConfig(ctx);
  const patch = input && input.config ? input.config : input;
  const next = sanitizeConfig(patch, current);
  // 审计只记录结构摘要，避免把长配置原文写进日志
  const summary = {
    scenes: Object.keys(next.platformTabs || {}).length,
    tabs: Object.fromEntries(Object.entries(next.platformTabs || {}).map(([k, arr]) => [k, (arr || []).map(t => `${t.value}${t.enabled === false ? '(off)' : ''}:${t.label}`).join(',')])),
    showTabs: next.showPlatformTabs,
    allowedMiniAppIds: (next.allowedMiniAppIds || []).length
  };
  return ctx.store.transaction(async (tx) => {
    const existing = await tx.get('system_params', 'client_config');
    const value = { ...next, updatedAt: Date.now(), updatedBy: actor && actor.id ? actor.id : null };
    if (existing) await tx.update('system_params', 'client_config', { value }, { expectedVersion: existing._v });
    else await tx.insert('system_params', 'client_config', { key: 'client_config', value, createdAt: Date.now() });
    await configSvc.audit(tx, {
      action: 'client_config_update', module: 'catalog', actor: actor || { id: 'system', name: 'system', type: 'system' },
      target: 'client_config', detail: summary, ip: meta.ip, requestId: meta.requestId
    });
    return { ok: true, config: value };
  });
}

module.exports = {
  DEFAULT_CLIENT_CONFIG, DEFAULT_SCENE_PLATFORMS, DEFAULT_PLATFORM_TABS,
  DEFAULT_SHOW_PLATFORM_TABS, DEFAULT_PLATFORM, SCENE_META,
  sanitizeConfig, getClientConfig, getClientConfigForAdmin, updateClientConfig
};
