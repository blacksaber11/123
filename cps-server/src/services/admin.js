'use strict';

const { badRequest, forbidden, notFound, conflict, newId, yuan, maskPhone, startOfDayMs, endOfDayMs, monthRangeMs, monthKey, yuan: toYuan } = require('../util');
const { CHANNEL_DEFS, FIELD_LABELS, findChannelDef, resolveChannelDef, normalizeCustomChannelDef, testChannel } = require('../domain/channels');
const { encryptField, decryptField, maskSecret, hashPassword, verifyPassword } = require('../security/crypto');
const { audit, verifyDualReview, getCommissionConfig, getSystemParams, getWithdrawRules, getRiskRules, DEFAULT_RISK_RULES, DEFAULT_SYSTEM_PARAMS, DEFAULT_PRODUCT_POLICY, getProductPolicy, normalizeProductPolicy } = require('./config');
const { notify, relationExpiresAtOf } = require('./promoters');
const { toCsv } = require('../security/csv');
const { inspectText } = require('./catalog');
const jutuikeSync = require('../integrations/jutuikeSync');
const channelSync = require('../integrations/channelSync');

/* ================= 渠道管理 ================= */
function channelView(def, doc, cfg) {
  const out = {
    key: def.key, name: def.name, shortName: def.shortName, type: def.type, authType: def.authType,
    attribution: def.attribution, windowDays: def.windowDays, settleCycle: def.settleCycle, scenes: def.scenes,
    testItems: def.testItems, note: def.note || '',
    configFields: def.configFields || [], secretFields: def.secretFields || [],
    fieldLabels: Object.fromEntries((def.configFields || []).map(f => [f, FIELD_LABELS[f] || f])),
    guideOnly: !!(doc && doc.guideOnly),
    configured: !!doc,
    status: doc ? doc.status : (def.status === 'pending' ? 'pending' : 'unconfigured'),
    env: doc ? doc.env : def.env,
    config: {}, secretMasks: {},
    lastTestAt: doc ? doc.lastTestAt || null : null,
    lastTestOk: doc ? !!doc.lastTestOk : false,
    lastTestSummary: doc ? doc.lastTestSummary || null : null,
    webhookConfig: (doc && doc.webhookConfig) || {},
    webhookSecretMasked: false,
    webhookSecretMask: '',
    syncCapability: channelSync.describeChannel(def, doc, cfg),
    updatedAt: doc ? doc.updatedAt : null
  };
  if (doc && doc.webhookSecretEnc) {
    out.webhookSecretMasked = true;
    try { out.webhookSecretMask = maskSecret(decryptField(doc.webhookSecretEnc, cfg.fieldKey)); } catch { out.webhookSecretMask = '••••••••'; }
  }
  const config = doc && doc.config ? doc.config : {};
  for (const f of def.configFields) {
    if (def.secretFields.includes(f)) {
      let plain = '';
      if (config[f]) { try { plain = decryptField(config[f], cfg.fieldKey); } catch { plain = ''; } }
      out.secretMasks[f] = maskSecret(plain);
      out.config[f] = maskSecret(plain);
    } else {
      out.config[f] = config[f] !== undefined ? config[f] : '';
    }
  }
  return out;
}

async function listChannels(ctx) {
  const [docs, customDefs] = await Promise.all([ctx.store.list('channels'), ctx.store.list('channel_defs')]);
  const map = Object.fromEntries(docs.map(d => [d.key, d]));
  return [...CHANNEL_DEFS, ...customDefs].map(def => channelView(def, map[def.key], ctx.config));
}

async function createChannelDef(ctx, actor, input, meta = {}) {
  let def;
  try { def = normalizeCustomChannelDef(input); } catch (e) { throw badRequest(e.message); }
  return ctx.store.transaction(async (tx) => {
    await verifyDualReview(tx, actor, input, 'channel_def_create', def.key);
    const existing = await tx.get('channel_defs', def.key);
    if (existing) throw conflict('自定义渠道已存在');
    await tx.insert('channel_defs', def.key, def);
    await audit(tx, { action: 'channel_def_create', module: 'channels', actor, target: def.key, detail: { name: def.name, type: def.type }, ip: meta.ip, requestId: meta.requestId });
    return { ok: true, def };
  });
}

async function saveChannel(ctx, actor, key, input, meta = {}) {
  const { store, config } = ctx;
  const def = await resolveChannelDef(store, key);
  if (!def) throw notFound('渠道不存在');
  return store.transaction(async (tx) => {
    const review = await verifyDualReview(tx, actor, input, 'channel_config_save', key);
    const reviewerId = review.reviewer.id;
    const existing = await tx.get('channels', key);
    const currentConfig = existing && existing.config ? { ...existing.config } : {};
    const nextConfig = { ...currentConfig };
    const incoming = input.config || input;
    for (const f of def.configFields) {
      if (incoming[f] === undefined) continue;
      if (def.secretFields.includes(f)) {
        const v = String(incoming[f]);
        if (!v || /^••+/.test(v)) continue; // 掩码占位不覆盖原密钥
        if (v.length > 512) throw badRequest('密钥过长');
        nextConfig[f] = encryptField(v, config.fieldKey);
      } else if (f === 'enabledScenes') {
        if (!Array.isArray(incoming[f])) throw badRequest('enabledScenes 必须为数组');
        nextConfig[f] = incoming[f].map(String).slice(0, 20);
      } else if (f === 'guideOnly') {
        nextConfig[f] = !!incoming[f];
      } else if (f === 'feeRateBps') {
        nextConfig[f] = Math.max(0, Math.min(5000, Math.round(Number(incoming[f]) || 0)));
      } else {
        nextConfig[f] = String(incoming[f]).slice(0, 200);
      }
    }
    // 关键归因参数校验（非密钥字段至少提供关键推广位 / 应用标识）
    const keyFields = {
      pdd: ['appKey', 'pId'], meituan: ['appKey', 'sid'], taobao: ['appKey', 'pid'],
      jd: ['appKey', 'unionId'], fliggy: ['appKey', 'shId'], douyin_ec: ['clientKey'],
      douyin_local: ['clientKey'], vipshop: ['appKey', 'pid'], jutuike: ['apiKey', 'sid'],
      haojingke: ['apiKey']
    }[key] || (def.secretFields ? def.configFields.filter(f => !def.secretFields.includes(f)).slice(0, 2) : []);
    for (const kf of keyFields) {
      if (!nextConfig[kf] || /^••+/.test(String(nextConfig[kf]))) {
        // 允许仅更新个别字段时沿用旧值，但保存后必须完整
        throw badRequest(`关键归因参数 ${kf} 不能为空`);
      }
    }
    // 密钥字段：对新渠道或未保存过密钥的渠道要求至少配置一个密钥
    const hasAnySecret = def.secretFields.some(f => nextConfig[f]);
    if (!hasAnySecret) throw badRequest('必须配置并加密保存密钥');
    const secretChanged = def.secretFields.some(f => incoming[f] && !/^••+/.test(String(incoming[f])));
    const configChanged = secretChanged || def.configFields.some(f => {
      if (def.secretFields.includes(f) || incoming[f] === undefined) return false;
      return JSON.stringify(incoming[f]) !== JSON.stringify(currentConfig[f] === undefined ? (f === 'enabledScenes' ? [] : '') : currentConfig[f]);
    });
    if (input.status === 'connected' && def.status === 'pending' && !(existing && existing.status === 'connected' && existing.lastTestOk)) {
      throw badRequest('待接入渠道需完成真实联调测通后方可启用，请先保存凭证并执行「测通」');
    }
    let nextStatus = input.status ? String(input.status) : (existing ? existing.status : def.status);
    // 密钥 / 关键归因参数变更：已接入渠道自动降级，必须重新测通通过后才恢复 connected（防止配置错误期间继续下单/回调）
    if (configChanged && nextStatus === 'connected') nextStatus = 'degraded';
    if (!['connected', 'degraded', 'pending', 'sandbox', 'disabled'].includes(nextStatus)) throw badRequest('渠道状态不合法');
    const patch = {
      name: def.name, shortName: def.shortName || def.name, type: def.type, config: nextConfig,
      env: input.env ? String(input.env).slice(0, 20) : (existing ? existing.env : def.env),
      status: nextStatus,
      settlementMode: nextConfig.settlementMode || null,
      feeRateBps: nextConfig.feeRateBps || 0,
      guideOnly: !!nextConfig.guideOnly,
      feeMode: nextConfig.settlementMode || null,
      updatedAt: Date.now(),
      updatedBy: actor.id
    };
    if (secretChanged || !existing) { patch.lastTestOk = false; patch.lastTestAt = null; patch.lastTestSummary = null; }
    if (input.webhookSecret !== undefined && !/^••+/.test(String(input.webhookSecret))) {
      const ws = String(input.webhookSecret).trim();
      if (!ws) {
        if (existing) patch.webhookSecretEnc = '';
      } else {
        if (ws.length < 8 || ws.length > 256) throw badRequest('渠道回调密钥长度需为 8-256 位');
        patch.webhookSecretEnc = encryptField(ws, config.fieldKey);
      }
    }
    // 回调字段映射配置（不同联盟字段名可配置，无需修改核心代码）
    const WEBHOOK_CFG_KEYS = ['eventField', 'orderIdField', 'statusField', 'clickTokenField', 'productIdField', 'grossField', 'feeField', 'otherField', 'netField', 'signHeader', 'timestampHeader', 'nonceHeader'];
    if (input.webhookConfig !== undefined) {
      if (!input.webhookConfig || typeof input.webhookConfig !== 'object' || Array.isArray(input.webhookConfig)) throw badRequest('webhookConfig 必须为对象');
      const wc = {};
      for (const k of WEBHOOK_CFG_KEYS) {
        if (input.webhookConfig[k] === undefined || input.webhookConfig[k] === '') continue;
        const v = String(input.webhookConfig[k]).trim();
        if (!/^[A-Za-z0-9_-]{1,40}$/.test(v)) throw badRequest(`webhookConfig.${k} 不合法`);
        wc[k] = v;
      }
      patch.webhookConfig = wc;
    }
    const saved = existing
      ? await tx.update('channels', key, patch, { expectedVersion: existing._v })
      : await tx.insert('channels', key, { key, ...patch, createdAt: Date.now() });
    await audit(tx, { action: 'channel_config_save', module: 'channels', actor, target: key, detail: { fields: Object.keys(incoming), secretChanged, status: saved.status, note: input.note || '', reviewerId }, ip: meta.ip, requestId: meta.requestId });
    return { ok: true, channel: channelView(def, saved, config), secretChanged };
  }).then((res) => { if (ctx.cache) { ctx.cache.invalidatePrefix('catalog:'); ctx.cache.invalidate('admin:dashboard'); } return res; });
}

async function testChannelEndpoint(ctx, actor, key, meta = {}) {
  const { store, config } = ctx;
  const def = await resolveChannelDef(store, key);
  if (!def) throw notFound('渠道不存在');
  const doc = await store.get('channels', key);
  if (!doc) throw badRequest('请先保存渠道配置');
  const secrets = {};
  if (doc.config) {
    for (const f of def.secretFields) {
      if (!doc.config[f]) continue;
      try { const plain = decryptField(doc.config[f], config.fieldKey); if (plain) secrets[f] = plain; } catch {}
    }
  }
  const result = await testChannel(def, { ...doc.config, settlementMode: doc.settlementMode, enabledScenes: doc.config.enabledScenes, guideOnly: doc.guideOnly }, { live: config.liveChannelCalls, isProd: config.isProd, secrets });
  return store.transaction(async (tx) => {
    const fresh = await tx.get('channels', key);
    const patch = { lastTestAt: result.testedAt, lastTestOk: !!result.ok, lastTestSummary: { mode: result.mode, message: result.message, ok: result.ok }, updatedAt: Date.now() };
    // 已接入渠道恢复可用；待接入渠道仅在真实联调测通（mode=live）后自动启用，避免仅凭沙箱/本地校验启用
    if (result.ok && (def.status === 'connected' || result.mode === 'live') && ['degraded', 'pending'].includes(fresh.status)) patch.status = 'connected';
    await tx.update('channels', key, patch, { expectedVersion: fresh._v });
    if (patch.status === 'connected') {
      const supplies = await tx.list('supply_channels', d => d.channelKey === key);
      for (const s of supplies) {
        if (s.status !== 'connected' || !s.enabled) {
          await tx.update('supply_channels', s.id, { status: 'connected', enabled: true, updatedAt: Date.now() }, { expectedVersion: s._v });
        }
      }
    }
    await tx.insert('channel_tests', newId('cht'), { channelKey: key, actorId: actor.id, ok: !!result.ok, mode: result.mode, message: result.message, items: result.items, createdAt: result.testedAt });
    await audit(tx, { action: 'channel_test', module: 'channels', actor, target: key, detail: { ok: result.ok, mode: result.mode }, ip: meta.ip, requestId: meta.requestId });
    return result;
  }).then((res) => { if (ctx.cache) { ctx.cache.invalidatePrefix('catalog:'); } return res; });
}

async function listChannelTests(ctx, query = {}) {
  const where = {};
  if (query.channelKey) where.channelKey = String(query.channelKey).slice(0, 30);
  const res = await ctx.store.query('channel_tests', { where, orderBy: 'createdAt', orderDir: 'desc', limit: Math.min(100, Number(query.limit) || 30), offset: 0 });
  return res.items;
}

/* ================= 推广位 / 供应与场景 / 同步任务 ================= */
async function listSlots(ctx, query = {}) {
  const where = {};
  if (query.channelKey) where.channelKey = String(query.channelKey).slice(0, 30);
  if (query.ownerType) where.ownerType = String(query.ownerType).slice(0, 20);
  if (query.ownerId) where.ownerId = String(query.ownerId).slice(0, 80);
  const page = Math.max(1, Number(query.page) || 1);
  const pageSize = Math.min(200, Math.max(1, Number(query.pageSize) || 50));
  const res = await ctx.store.query('promotion_slots', { where, orderBy: 'createdAt', orderDir: 'desc', limit: pageSize, offset: (page - 1) * pageSize });
  return { total: res.total, page, pageSize, items: res.items };
}
async function upsertSlot(ctx, actor, input, meta = {}) {
  if (!input.name) throw badRequest('推广位名称不能为空');
  return ctx.store.transaction(async (tx) => {
    const id = input.id && /^[a-zA-Z0-9_-]{1,60}$/.test(input.id) ? input.id : newId('slot');
    const existing = await tx.get('promotion_slots', id);
    const doc = {
      channelKey: input.channelKey || null, name: String(input.name).slice(0, 80),
      ownerType: input.ownerType || 'platform', ownerId: input.ownerId || null,
      param: String(input.param || '').slice(0, 100), status: input.status || 'active', updatedAt: Date.now()
    };
    const saved = existing ? await tx.update('promotion_slots', id, doc, { expectedVersion: existing._v }) : await tx.insert('promotion_slots', id, { ...doc, createdAt: Date.now() });
    await audit(tx, { action: 'slot_upsert', module: 'channels', actor, target: id, detail: doc, ip: meta.ip, requestId: meta.requestId });
    return saved;
  });
}
async function deleteSlot(ctx, actor, id, meta = {}) {
  return ctx.store.transaction(async (tx) => {
    const slot = await tx.get('promotion_slots', id);
    if (!slot) throw notFound('推广位不存在');
    if (slot.id === 'slot_platform') throw badRequest('平台公共位不可删除');
    await tx.remove('promotion_slots', id);
    await audit(tx, { action: 'slot_delete', module: 'channels', actor, target: id, detail: { name: slot.name, ownerType: slot.ownerType }, ip: meta.ip, requestId: meta.requestId });
    return { ok: true };
  });
}

async function listSupply(ctx) {
  const rows = await ctx.store.list('supply_channels');
  return rows.sort((a, b) => String(a.channelKey).localeCompare(String(b.channelKey)));
}
async function updateSupply(ctx, actor, id, input, meta = {}) {
  return ctx.store.transaction(async (tx) => {
    const doc = await tx.get('supply_channels', id);
    if (!doc) throw notFound('供应场景不存在');
    const updated = await tx.update('supply_channels', id, {
      status: input.status || doc.status, enabled: input.enabled !== undefined ? !!input.enabled : doc.enabled,
      note: input.note !== undefined ? String(input.note).slice(0, 200) : doc.note, updatedAt: Date.now()
    }, { expectedVersion: doc._v });
    await audit(tx, { action: 'supply_update', module: 'channels', actor, target: id, detail: { status: updated.status, enabled: updated.enabled }, ip: meta.ip, requestId: meta.requestId });
    return updated;
  });
}

async function listSyncTasks(ctx) {
  const runs = await ctx.store.query('job_runs', { where: { type: 'channel_sync' }, orderBy: 'createdAt', orderDir: 'desc', limit: 200, offset: 0 });
  const [channels, customDefs] = await Promise.all([ctx.store.list('channels'), ctx.store.list('channel_defs')]);
  const defsMap = new Map([...CHANNEL_DEFS, ...customDefs].map(d => [d.key, d]));
  return channels.map(c => {
    const def = defsMap.get(c.key) || { key: c.key, name: c.name, configFields: [], secretFields: [] };
    const cap = channelSync.describeChannel(def, c, ctx.config);
    return {
      channelKey: c.key,
      name: c.name || def.name || c.key,
      status: c.status,
      lastSyncAt: c.lastSyncAt || null,
      lastOrderCursorMs: c.lastOrderCursorMs || null,
      syncMode: cap.mode,
      pull: !!cap.pull,
      syncKind: cap.kind || null,
      requiredFields: cap.requiredFields || [],
      missingFields: cap.missingFields || [],
      endpoint: cap.endpoint || null,
      syncNote: cap.note || '',
      productSync: !!cap.productSync,
      liveEnabled: !!ctx.config.liveChannelCalls,
      lastRun: runs.items.find(r => r.channelKey === c.key) || null
    };
  });
}

async function triggerSync(ctx, actor, key, meta = {}) {
  const ch = await ctx.store.get('channels', key);
  if (!ch) throw notFound('渠道不存在');
  const def = await resolveChannelDef(ctx.store, key);
  const cap = channelSync.describeChannel(def || { key, name: ch.name || key }, ch, ctx.config);
  const now = Date.now();
  let runStatus = 'skipped';
  let note = '';
  let result = null;

  if (ch.status !== 'connected') {
    note = '渠道未接入，跳过同步';
  } else if (key === 'jutuike') {
    if (!ctx.config.liveChannelCalls) {
      note = '当前渠道未开启真实联调（LIVE_CHANNEL_CALLS=false），仅记录任务；开启后将同步活动与订单';
    } else {
      const res = await jutuikeSync.syncAll(ctx, { ...ch, key }, { includeEcommerce: true, sources: ['taobao', 'pdd'], pagesPerCat: 10, includeDouyin: true });
      result = res;
      const ok = !!res.ok;
      runStatus = ok ? 'success' : 'error';
      const ecNote = res.ecommerce
        ? `，电商商品 ${res.ecommerce.upserted || 0} 个（淘宝/拼多多）`
        : '';
      const dy = res.douyin;
      const dyNote = dy
        ? `，抖音电商 ${dy.ecommerce ? dy.ecommerce.upserted || 0 : 0} 个 / 抖音团购 ${dy.local ? dy.local.upserted || 0 : 0} 个${dy.errors && dy.errors.length ? '（' + dy.errors.slice(0, 2).join('；') + '）' : ''}`
        : '';
      note = ok
        ? `商品/活动同步 ${res.activities ? res.activities.upserted : 0} 个${ecNote}${dyNote}，订单拉取 ${res.orders ? res.orders.fetched : 0} 条（匹配 ${res.orders ? res.orders.matched : 0}，待归因 ${res.orders ? res.orders.unmatched : 0}）`
        : (res.errors && res.errors.length ? res.errors.join('；') : '聚推客同步失败');
    }
  } else if (cap.pull) {
    if (!ctx.config.liveChannelCalls) {
      note = `当前渠道未开启真实联调（LIVE_CHANNEL_CALLS=false），仅记录任务；开启后将按 ${def && def.name ? def.name : key} 订单适配器拉单`;
    } else {
      try {
        const searchText = meta.searchText ? String(meta.searchText).trim().slice(0, 60) : '';
        const productOpts = key === 'jd' ? { pageSize: 50, maxPages: 100, multiElite: true } : (key === 'taobao' ? { pageSize: 20, maxPages: 10 } : {});
        const res = await channelSync.syncChannel(ctx, { ...ch, key }, { includeProducts: true, searchText, ...productOpts });
        result = res;
        runStatus = 'success';
        const prodNote = res.products
          ? (res.products.error ? `，商品同步失败：${res.products.error}` : (res.products.skipped ? '' : `，商品同步 ${res.products.upserted} 个`))
          : '';
        note = `${def && def.name ? def.name : key} 订单拉取 ${res.fetched} 条（匹配 ${res.matched}，新建 ${res.created}，待归因 ${res.unmatched}，核销 ${res.confirmed}，结算 ${res.settled}，冲正 ${res.refunded}）${prodNote}`;
      } catch (e) {
        result = { error: e.message || String(e) };
        runStatus = 'error';
        note = `${def && def.name ? def.name : key} 订单同步失败：${e.message || e}`;
      }
    }
  } else {
    note = `该渠道通过验签回调 /api/webhooks/channel/${key} 接收订单事件，不支持主动拉单`;
  }

  return ctx.store.transaction(async (tx) => {
    const fresh = await tx.get('channels', key);
    if (fresh && runStatus !== 'error') {
      await tx.update('channels', key, { lastSyncAt: now, updatedAt: now }, { expectedVersion: fresh._v });
    }
    const run = await tx.insert('job_runs', newId('jr'), {
      type: 'channel_sync', channelKey: key, status: runStatus,
      note: String(note || '').slice(0, 300), result: result || undefined, createdAt: now, actorId: actor.id
    });
    await audit(tx, { action: 'channel_sync_trigger', module: 'channels', actor, target: key, detail: { status: run.status, mode: cap.mode, result: result ? { created: result.created, matched: result.matched, settled: result.settled } : null }, ip: meta.ip, requestId: meta.requestId });
    return run;
  }).then((run) => {
    if (ctx.cache) ctx.cache.invalidatePrefix('catalog:');
    return run;
  });
}

/* ================= 用户管理 / 风控 ================= */
const USER_ROLE_LABELS = { normal: '普通用户', promoter: '推客', leader: '团长', region_agent: '区域代理', employee: '员工' };
const CITY_DATASET = require('../data/meituanCities.json');
const CITY_INDEX = {};
for (const [name, c] of Object.entries(CITY_DATASET)) {
  const lat = Number(c && c.lat); const lng = Number(c && c.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
  CITY_INDEX[name] = { name, province: (c && c.province) || '', lat, lng };
}
function resolveCityCoord(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const candidates = [s, s.endsWith('市') ? s : s + '市', s.replace(/市$/, '')];
  for (const n of candidates) { if (CITY_INDEX[n]) return CITY_INDEX[n]; }
  return null;
}
function adminFullPhone(ctx, u) {
  if (!u) return '';
  if (u.phoneEnc) { try { return decryptField(u.phoneEnc, ctx.config.fieldKey); } catch (e) { /* 解密失败回退脱敏 */ } }
  return '';
}
function adminGeo(u) {
  const g = u && u.geo;
  if (!g || typeof g !== 'object') return null;
  const lat = Number(g.lat); const lng = Number(g.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return { lat, lng };
}
function adminAddressOf(u) {
  if (u && u.address) return u.address;
  return [u && u.province, u && u.city, u && u.district, u && u.street].filter(Boolean).join(' · ');
}
function adminUserExtra(u, ctx) {
  const geo = adminGeo(u);
  const fullPhone = adminFullPhone(ctx, u);
  return {
    phone: fullPhone || u.phoneMask || '',
    phoneMask: u.phoneMask || '',
    phoneBound: !!(u.phoneMask || u.phoneEnc),
    phoneBoundAt: u.phoneBoundAt || null,
    province: u.province || '',
    city: u.city || '',
    district: u.district || '',
    street: u.street || '',
    address: adminAddressOf(u),
    geo,
    lat: geo ? geo.lat : null,
    lng: geo ? geo.lng : null,
    areaId: u.areaId || '',
    locationSource: u.locationSource || '',
    locationPrecise: !!u.locationPrecise,
    locationUpdatedAt: u.locationUpdatedAt || null,
    device: u.device && typeof u.device === 'object' ? u.device : null,
    lastLoginAt: u.lastLoginAt || null,
    lastLoginIp: u.lastLoginIp || '',
    lastActiveAt: u.lastActiveAt || null,
    lastUserAgent: u.lastUserAgent || '',
    loginCount: Number(u.loginCount) || 0,
    registerSource: u.registerSource || '',
    gender: u.gender || '',
    ageGroup: u.ageGroup || ''
  };
}
function userRoleInfo(u) {
  const role = u.role || (u.isLeader ? 'leader' : (u.opened ? 'promoter' : 'normal'));
  return {
    role,
    roleLabel: USER_ROLE_LABELS[role] || role,
    isEmployee: role === 'employee',
    serviceCity: u.serviceCity || null,
    roleExpireAt: u.roleExpireAt || null,
    roleSource: u.roleSource || null
  };
}
async function adminListUsers(ctx, query = {}) {
  const page = Math.max(1, Number(query.page) || 1);
  const pageSize = Math.min(500, Math.max(1, Number(query.pageSize) || 20));
  const where = {};
  if (query.riskStatus) where.riskStatus = String(query.riskStatus).slice(0, 20);
  if (query.opened !== undefined && query.opened !== '') where.opened = query.opened === true || query.opened === 'true';
  if (query.isLeader === 'true' || query.isLeader === true) where.isLeader = true;
  if (query.city) where.city = String(query.city).trim().slice(0, 40);
  if (query.province) where.province = String(query.province).trim().slice(0, 30);
  const keyword = String(query.keyword || '').trim().slice(0, 80);
  const res = await ctx.store.query('users', {
    where,
    search: keyword ? { keyword, fields: ['id', 'nickname', 'phoneMask', 'realNameMask', 'city', 'province', 'district', 'street', 'address'] } : undefined,
    orderBy: 'createdAt', orderDir: 'desc', limit: pageSize, offset: (page - 1) * pageSize
  });
  const items = res.items.map(u => ({
    id: u.id, nickname: u.nickname, avatar: '', hasAvatar: !!u.avatar,
    realNameVerified: !!u.realNameVerified,
    realNameMask: u.realNameMask || '', level: u.level || 1, opened: !!u.opened,
    isLeader: !!u.isLeader, leaderStatus: u.leaderStatus || null, teamId: u.teamId || null,
    riskStatus: u.riskStatus || 'normal', createdAt: u.createdAt,
    inviteCode: u.inviteCode || '', inviterId: u.inviterId || null,
    promoterActivatedAt: u.promoterActivatedAt || null,
    ...adminUserExtra(u, ctx),
    ...userRoleInfo(u)
  }));
  return { total: res.total, page, pageSize, items };
}

async function adminUserDetail(ctx, userId) {
  const u = await ctx.store.get('users', userId);
  if (!u) throw notFound('用户不存在');
  const [beans, cash, orderCount, creditedCount, flowCount, withdrawCount, relationCount, promoCount, promoCreditedCount, recentOrdersRes, recentFlowsRes, agreements] = await Promise.all([
    ctx.store.get('gold_bean_accounts', userId),
    ctx.store.get('cash_accounts', userId),
    ctx.store.aggregate('orders', { where: { buyerId: userId } }),
    ctx.store.aggregate('orders', { where: { buyerId: userId, status: 'credited' } }),
    ctx.store.aggregate('profit_flows', { where: { userId } }),
    ctx.store.aggregate('withdraws', { where: { userId } }),
    ctx.store.aggregate('user_relations', { where: { inviterId: userId } }),
    ctx.store.aggregate('orders', { where: { sharerId: userId } }),
    ctx.store.aggregate('orders', { where: { sharerId: userId, status: 'credited' } }),
    ctx.store.query('orders', { where: { buyerId: userId }, orderBy: 'createdAt', orderDir: 'desc', limit: 10, offset: 0 }),
    ctx.store.query('profit_flows', { where: { userId }, orderBy: 'createdAt', orderDir: 'desc', limit: 20, offset: 0 }),
    ctx.store.findBy('agreement_records', 'userId', userId)
  ]);
  return {
    user: {
      id: u.id, nickname: u.nickname, avatar: u.avatar || '',
      realNameVerified: !!u.realNameVerified, realNameMask: u.realNameMask || '', idNumberMask: u.idNumberMask || '',
      level: u.level || 1, opened: !!u.opened, isLeader: !!u.isLeader, leaderStatus: u.leaderStatus || null,
      teamId: u.teamId || null, riskStatus: u.riskStatus, inviteCode: u.inviteCode,
      inviterId: u.inviterId || null, createdAt: u.createdAt, updatedAt: u.updatedAt || null,
      promoterActivatedAt: u.promoterActivatedAt || null,
      ...adminUserExtra(u, ctx),
      ...userRoleInfo(u)
    },
    beans: beans ? { availableBeans: beans.availableBeans, pendingBeans: beans.pendingBeans, totalEarnedBeans: beans.totalEarnedBeans, totalExchangedBeans: beans.totalExchangedBeans } : null,
    cash: cash ? { availableYuan: yuan(cash.availableCents), frozenYuan: yuan(cash.frozenCents), totalWithdrawnYuan: yuan(cash.totalWithdrawnCents) } : null,
    stats: {
      orders: orderCount.count, creditedOrders: creditedCount.count, profitFlows: flowCount.count,
      withdraws: withdrawCount.count, directInvitees: relationCount.count,
      promotionOrders: promoCount.count, promotionCreditedOrders: promoCreditedCount.count
    },
    recentOrders: recentOrdersRes.items.map(o => ({ id: o.id, orderNo: o.orderNo, status: o.status, payAmount: yuan(o.payAmountCents), createdAt: o.createdAt })),
    recentFlows: recentFlowsRes.items,
    agreements: agreements.map(a => ({ type: a.type, version: a.version, agreedAt: a.createdAt }))
  };
}
async function adminSetUserRisk(ctx, actor, userId, input, meta = {}) {
  const action = input.action;
  if (!['freeze', 'unfreeze', 'ban', 'unban'].includes(action)) throw badRequest('操作不合法');
  const reason = String(input.reason || '').trim();
  if (!reason) throw badRequest('必须填写原因');
  const result = await ctx.store.transaction(async (tx) => {
    const u = await tx.get('users', userId);
    if (!u) throw notFound('用户不存在');
    const statusMap = { freeze: 'frozen', unfreeze: 'normal', ban: 'banned', unban: 'normal' };
    const next = statusMap[action];
    if (action === 'unfreeze' && u.riskStatus !== 'frozen') throw conflict('用户当前未被冻结');
    const updated = await tx.update('users', userId, { riskStatus: next, updatedAt: Date.now() });
    await tx.insert('risk_events', newId('re'), { userId, type: `admin_${action}`, level: action === 'ban' ? 'high' : 'medium', status: 'handled', detail: { reason, actorId: actor.id }, createdAt: Date.now() });
    await tx.insert('notifications', newId('ntf'), { userId, type: 'risk_status', title: action.includes('un') ? '账号限制已解除' : '账号受限提醒', content: reason, read: false, createdAt: Date.now() });
    await audit(tx, { action: `user_${action}`, module: 'risk', actor, target: userId, detail: { reason }, ip: meta.ip, requestId: meta.requestId });
    return { ok: true, riskStatus: updated.riskStatus };
  });
  // 账号封禁时移出微信支付分账接收方；解封不自动重新绑定，需用户在提现时重新选择绑定微信账户
  if (action === 'ban') {
    try { await require('./profitSharing').removePromoterReceiverOnBan(ctx, userId, 'promoter_banned'); } catch (e) { /* 记录后台同步失败 */ }
  }
  return result;
}

/* ================= 城市用户分布热力地图（按市级聚合，供管理端实时查看） ================= */
async function adminUserCityMap(ctx) {
  const build = async () => {
    const now = Date.now();
    const dayStart = startOfDayMs(now);
    const activeCutoff = now - 7 * 86400000;
    const [allG, newG, activeG] = await Promise.all([
      ctx.store.aggregate('users', { groupBy: 'city' }),
      ctx.store.aggregate('users', { groupBy: 'city', range: { createdAt: { gte: dayStart, lt: endOfDayMs(now) } } }),
      ctx.store.aggregate('users', { groupBy: 'city', range: { lastActiveAt: { gte: activeCutoff } } })
    ]);
    const cityMap = new Map();
    const ensureCity = (rawKey) => {
      const raw = String(rawKey || '').trim();
      const hit = resolveCityCoord(raw);
      const name = hit ? hit.name : (raw || '未填写城市');
      let row = cityMap.get(name);
      if (!row) {
        row = {
          city: name, province: hit ? hit.province : '', lat: hit ? hit.lat : null, lng: hit ? hit.lng : null,
          count: 0, newToday: 0, active7d: 0, located: !!hit
        };
        cityMap.set(name, row);
      }
      return row;
    };
    for (const g of allG.groups || []) {
      if (!g.key) continue;
      ensureCity(g.key).count += Number(g.count) || 0;
    }
    for (const g of newG.groups || []) {
      if (!g.key) continue;
      ensureCity(g.key).newToday += Number(g.count) || 0;
    }
    for (const g of activeG.groups || []) {
      if (!g.key) continue;
      ensureCity(g.key).active7d += Number(g.count) || 0;
    }
    const cities = Array.from(cityMap.values())
      .filter(c => c.count > 0)
      .sort((a, b) => (b.count - a.count) || (b.active7d - a.active7d));
    const provMap = new Map();
    for (const c of cities) {
      const pname = c.province || '未知省份';
      let p = provMap.get(pname);
      if (!p) { p = { province: pname, count: 0, newToday: 0, active7d: 0, cityCount: 0 }; provMap.set(pname, p); }
      p.count += c.count; p.newToday += c.newToday; p.active7d += c.active7d; p.cityCount += 1;
    }
    const provinces = Array.from(provMap.values()).sort((a, b) => b.count - a.count);
    const locatedUsers = cities.reduce((s, c) => s + (c.located ? c.count : 0), 0);
    const totalUsers = allG.count;
    return {
      generatedAt: now,
      totalUsers,
      locatedUsers,
      unlocatedUsers: Math.max(0, totalUsers - locatedUsers),
      todayNewUsers: newG.count,
      active7dUsers: activeG.count,
      cityCount: cities.filter(c => c.located).length,
      maxCityUsers: cities.reduce((m, c) => Math.max(m, c.count), 0),
      cities,
      provinces
    };
  };
  if (ctx.cache) return ctx.cache.getOrSet('admin:user-city-map', 3000, build);
  return build();
}

/* ================= 工单与申诉 ================= */
async function createTicket(ctx, user, input, meta = {}) {
  const title = String(input.title || '').trim();
  const content = String(input.content || '').trim();
  if (!title || title.length > 80) throw badRequest('工单标题不能为空且不超过 80 字');
  if (!content || content.length > 1000) throw badRequest('问题描述不能为空且不超过 1000 字');
  const images = Array.isArray(input.images) ? input.images.slice(0, 5).map(s => String(s).slice(0, 500)) : [];
  return ctx.store.transaction(async (tx) => {
    const doc = await tx.insert('tickets', newId('tk'), {
      userId: user.id, type: String(input.type || 'other').slice(0, 30), title, content,
      orderId: input.orderId ? String(input.orderId).slice(0, 80) : null, images,
      status: 'open', replies: [], createdAt: Date.now(), updatedAt: Date.now()
    });
    await audit(tx, { action: 'ticket_create', module: 'tickets', actor: { type: 'user', id: user.id, name: user.nickname, role: 'user' }, target: doc.id, detail: { title }, ip: meta.ip, requestId: meta.requestId });
    return doc;
  });
}
async function listUserTickets(ctx, user) {
  const list = await ctx.store.findBy('tickets', 'userId', user.id);
  list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return list;
}
async function getTicket(ctx, ticketId, user = null) {
  const t = await ctx.store.get('tickets', ticketId);
  if (!t) throw notFound('工单不存在');
  if (user && t.userId !== user.id) throw forbidden('无权查看该工单');
  return t;
}
async function replyTicket(ctx, actor, ticketId, input, meta = {}) {
  const content = String(input.content || '').trim();
  if (!content || content.length > 1000) throw badRequest('回复内容不能为空且不超过 1000 字');
  const status = input.status && ['open', 'processing', 'resolved', 'closed'].includes(input.status) ? input.status : null;
  return ctx.store.transaction(async (tx) => {
    const t = await tx.get('tickets', ticketId);
    if (!t) throw notFound('工单不存在');
    const isAdmin = actor.type === 'admin';
    if (!isAdmin && t.userId !== actor.id) throw forbidden('无权回复该工单');
    const reply = { id: newId('rp'), by: isAdmin ? 'service' : 'user', actorId: actor.id, actorName: isAdmin ? actor.name : '用户', content, createdAt: Date.now() };
    const patch = { replies: [...(t.replies || []), reply], updatedAt: Date.now() };
    if (isAdmin && status) patch.status = status;
    else if (isAdmin && t.status === 'open') patch.status = 'processing';
    else if (!isAdmin && ['resolved', 'closed'].includes(t.status)) patch.status = 'open';
    const updated = await tx.update('tickets', ticketId, patch, { expectedVersion: t._v });
    if (isAdmin) await notify(tx, t.userId, 'ticket_reply', '客服已回复您的工单', content.slice(0, 120));
    await audit(tx, { action: isAdmin ? 'ticket_reply_admin' : 'ticket_reply_user', module: 'tickets', actor, target: ticketId, detail: { status: updated.status }, ip: meta.ip, requestId: meta.requestId });
    return updated;
  });
}
async function adminListTickets(ctx, query = {}) {
  const page = Math.max(1, Number(query.page) || 1);
  const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 30));
  const where = {};
  if (query.status) where.status = String(query.status).slice(0, 20);
  const keyword = String(query.keyword || '').trim().slice(0, 80);
  const res = await ctx.store.query('tickets', {
    where,
    search: keyword ? { keyword, fields: ['id', 'userId', 'title', 'content'] } : undefined,
    orderBy: 'createdAt', orderDir: 'desc', limit: pageSize, offset: (page - 1) * pageSize
  });
  return { total: res.total, page, pageSize, items: res.items };
}

/* ================= 风控规则 / 事件 / 内容巡检 ================= */
async function updateRiskRules(ctx, actor, input, meta = {}) {
  const reason = String(input.reason || '').trim();
  if (!reason) throw badRequest('修改风控规则必须填写原因');
  const rules = Array.isArray(input.rules) ? input.rules.slice(0, 100) : (await getRiskRules(ctx.store)).rules;
  for (const r of rules) {
    const th = Number(r.threshold);
    if (!r || !r.id || !r.name || !Number.isFinite(th) || th <= 0 || th > 1e9) throw badRequest('风控规则格式不合法（阈值需为大于 0 的合理数值）');
  }
  return ctx.store.transaction(async (tx) => {
    const existing = await tx.get('system_params', 'risk_rules');
    const value = { rules, sensitiveWords: Array.isArray(input.sensitiveWords) ? input.sensitiveWords.slice(0, 200) : ((existing && existing.value && existing.value.sensitiveWords) || DEFAULT_RISK_RULES.sensitiveWords), updatedBy: actor.id, updatedAt: Date.now() };
    if (existing) await tx.update('system_params', 'risk_rules', { value }, { expectedVersion: existing._v });
    else await tx.insert('system_params', 'risk_rules', { key: 'risk_rules', value, createdAt: Date.now() });
    await audit(tx, { action: 'risk_rules_update', module: 'risk', actor, target: 'risk_rules', detail: { reason, count: rules.length }, ip: meta.ip, requestId: meta.requestId });
    return { ok: true, rules: value.rules, sensitiveWords: value.sensitiveWords };
  });
}
async function listRiskEvents(ctx, query = {}) {
  const where = {};
  if (query.status) where.status = String(query.status).slice(0, 20);
  if (query.userId) where.userId = String(query.userId).slice(0, 80);
  const res = await ctx.store.query('risk_events', { where, orderBy: 'createdAt', orderDir: 'desc', limit: Math.min(300, Number(query.limit) || 200), offset: 0 });
  return res.items;
}

async function handleRiskEvent(ctx, actor, id, input, meta = {}) {
  const reason = String(input.reason || '').trim();
  if (!reason) throw badRequest('处理风险事件必须填写原因');
  return ctx.store.transaction(async (tx) => {
    const e = await tx.get('risk_events', id);
    if (!e) throw notFound('风险事件不存在');
    if (e.status === 'handled') return { ok: true, idempotent: true };
    const updated = await tx.update('risk_events', id, { status: 'handled', handleReason: reason, handledBy: actor.id, handledAt: Date.now() }, { expectedVersion: e._v });
    await audit(tx, { action: 'risk_event_handle', module: 'risk', actor, target: id, detail: { reason }, ip: meta.ip, requestId: meta.requestId });
    return updated;
  });
}

/* ================= 死信 / 告警 / 对账 ================= */
async function listDeadLetters(ctx, query = {}) {
  const where = {};
  if (query.status) where.status = String(query.status).slice(0, 20);
  if (query.queue) where.queue = String(query.queue).slice(0, 40);
  const res = await ctx.store.query('dead_letters', { where, orderBy: 'createdAt', orderDir: 'desc', limit: Math.min(300, Number(query.limit) || 200), offset: 0 });
  return res.items;
}

async function retryDeadLetter(ctx, actor, id, meta = {}) {
  const { store } = ctx;
  return store.transaction(async (tx) => {
    const d = await tx.get('dead_letters', id);
    if (!d) throw notFound('死信不存在');
    if (d.status === 'resolved') return { ok: true, idempotent: true };
    if ((d.retries || 0) >= 5) throw conflict('重试次数已达上限，请人工处理并标记解决');
    let result = { ok: false, note: '需人工处理' };
    if (d.queue === 'order_credit') {
      // 入账重试：在事务外执行（避免嵌套事务），先更新重试计数
      await tx.update('dead_letters', id, { status: 'retrying', retries: (d.retries || 0) + 1, lastRetryAt: Date.now(), updatedAt: Date.now() }, { expectedVersion: d._v });
      result = { ok: true, deferred: true };
    } else {
      await tx.update('dead_letters', id, { status: 'retrying', retries: (d.retries || 0) + 1, lastRetryAt: Date.now(), updatedAt: Date.now() }, { expectedVersion: d._v });
      result = { ok: false, note: '该队列需按原始载荷人工核对，已记录重试' };
    }
    await audit(tx, { action: 'dead_letter_retry', module: 'orders', actor, target: id, detail: { queue: d.queue, retries: (d.retries || 0) + 1 }, ip: meta.ip, requestId: meta.requestId });
    return result;
  }).then(async (res) => {
    if (res.deferred) {
      const { settleOrderInternal } = require('./orders');
      const d = await store.get('dead_letters', id);
      if (d.refId) {
        const r = await settleOrderInternal(ctx, d.refId, { force: true, actor });
        await store.transaction(async (tx) => {
          const fresh = await tx.get('dead_letters', id);
          if (r.ok) {
            await tx.update('dead_letters', id, { status: 'resolved', resolvedAt: Date.now(), resolveNote: '补偿入账成功', updatedAt: Date.now() }, { expectedVersion: fresh._v });
          } else {
            const retries = (fresh.retries || 0) + (fresh._retryCounted ? 0 : 0);
            const nextStatus = retries >= 5 ? 'failed' : 'pending';
            const backoff = Math.min(30 * 60000, 60000 * Math.pow(2, Math.max(0, retries - 1)));
            await tx.update('dead_letters', id, {
              status: nextStatus, nextRetryAt: Date.now() + backoff,
              error: String(r.error || r.reason || '重试失败').slice(0, 500), updatedAt: Date.now()
            }, { expectedVersion: fresh._v });
          }
        });
        return r;
      }
    }
    return res;
  });
}
async function resolveDeadLetter(ctx, actor, id, input, meta = {}) {
  const reason = String(input.reason || '').trim();
  if (!reason) throw badRequest('必须填写处理说明');
  return ctx.store.transaction(async (tx) => {
    const d = await tx.get('dead_letters', id);
    if (!d) throw notFound('死信不存在');
    const updated = await tx.update('dead_letters', id, { status: 'resolved', resolvedBy: actor.id, resolveNote: reason, resolvedAt: Date.now(), updatedAt: Date.now() }, { expectedVersion: d._v });
    await audit(tx, { action: 'dead_letter_resolve', module: 'orders', actor, target: id, detail: { reason }, ip: meta.ip, requestId: meta.requestId });
    return updated;
  });
}
async function listAlerts(ctx, query = {}) {
  const where = {};
  if (query.status) where.status = String(query.status).slice(0, 20);
  const res = await ctx.store.query('alerts', { where, orderBy: 'createdAt', orderDir: 'desc', limit: Math.min(300, Number(query.limit) || 200), offset: 0 });
  return res.items;
}

async function resolveAlert(ctx, actor, id, meta = {}) {
  return ctx.store.transaction(async (tx) => {
    const a = await tx.get('alerts', id);
    if (!a) throw notFound('告警不存在');
    const updated = await tx.update('alerts', id, { status: 'resolved', resolvedBy: actor.id, resolvedAt: Date.now() }, { expectedVersion: a._v });
    await audit(tx, { action: 'alert_resolve', module: 'system', actor, target: id, detail: {}, ip: meta.ip, requestId: meta.requestId });
    return updated;
  });
}

function parseReconciliationPeriod(period) {
  if (/^\d{4}-\d{2}$/.test(period)) {
    const { start, end } = monthRangeMs(period);
    return { start, end };
  }
  const dayRange = (ymd) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
    if (!m) throw badRequest('账期格式需为 YYYY-MM、YYYY-MM-DD 或 YYYY-MM-DD~YYYY-MM-DD');
    const start = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) - 8 * 3600000;
    if (!Number.isFinite(start)) throw badRequest('账期日期不合法');
    return start;
  };
  if (/^\d{4}-\d{2}-\d{2}$/.test(period)) {
    const start = dayRange(period);
    return { start, end: start + 86400000 };
  }
  if (/^\d{4}-\d{2}-\d{2}~\d{4}-\d{2}-\d{2}$/.test(period)) {
    const [a, b] = period.split('~');
    const start = dayRange(a);
    const end = dayRange(b) + 86400000;
    if (end <= start) throw badRequest('账期结束日期需晚于开始日期');
    if (end - start > 366 * 86400000) throw badRequest('对账区间不能超过 366 天');
    return { start, end };
  }
  throw badRequest('账期格式需为 YYYY-MM、YYYY-MM-DD 或 YYYY-MM-DD~YYYY-MM-DD');
}

async function runReconciliation(ctx, actor, input, meta = {}) {
  const { store } = ctx;
  const channelKey = String(input.channelKey || '');
  const period = String(input.period || '');
  if (!(await resolveChannelDef(ctx.store, channelKey))) throw badRequest('渠道不合法');
  const { start, end } = parseReconciliationPeriod(period);
  const batchNo = String(input.batchNo || `REC${period.replace(/[^0-9]/g, '')}${channelKey}`).slice(0, 80);
  const id = `${channelKey}:${period}:${batchNo}`;
  return store.transaction(async (tx) => {
    const existing = await tx.get('reconciliations', id);
    if (existing) return { ok: true, idempotent: true, reconciliation: existing };
    const orderAgg = await ctx.store.aggregate('orders', {
      where: { channelKey }, in: { status: ['credited', 'completed', 'reversed'] },
      range: { creditedAt: { gte: start, lt: end } },
      sumFields: ['netCCents', 'cGrossCents']
    });
    const expectedCCents = orderAgg.sums.netCCents || 0;
    const expectedCGrossCents = orderAgg.sums.cGrossCents || 0;
    const actualCGrossCents = input.actualCGrossCents !== undefined ? Number(input.actualCGrossCents) : expectedCGrossCents;
    const actualNetCCents = input.actualNetCCents !== undefined ? Number(input.actualNetCCents) : expectedCCents;
    const diffCents = actualNetCCents - expectedCCents;
    const diffs = [];
    if (actualCGrossCents !== expectedCGrossCents) diffs.push({ type: 'gross_mismatch', expected: expectedCGrossCents, actual: actualCGrossCents });
    if (diffCents !== 0) diffs.push({ type: 'net_commission_diff', expected: expectedCCents, actual: actualNetCCents, diff: diffCents });
    if (Array.isArray(input.diffs)) for (const d of input.diffs.slice(0, 100)) diffs.push(d);
    const doc = await tx.insert('reconciliations', id, {
      channelKey, period, batchNo, orderCount: orderAgg.count,
      expectedCGrossCents, actualCGrossCents, expectedNetCCents: expectedCCents, actualNetCCents,
      diffCents, diffs, status: diffs.length ? 'open' : 'matched',
      createdAt: Date.now(), createdBy: actor.id
    });
    if (diffs.length) {
      await tx.insert('alerts', newId('alt'), { level: 'warn', title: '对账存在差异', detail: `${channelKey} ${period} 差异 ${yuan(diffCents)}`, refId: id, status: 'open', createdAt: Date.now() });
    }
    await audit(tx, { action: 'reconciliation_run', module: 'orders', actor, target: id, detail: { orderCount: orderAgg.count, diffCents, diffs: diffs.length }, ip: meta.ip, requestId: meta.requestId });
    return { ok: true, reconciliation: doc };
  });
}
async function listReconciliations(ctx, query = {}) {
  const where = {};
  if (query.channelKey) where.channelKey = String(query.channelKey).slice(0, 30);
  if (query.status) where.status = String(query.status).slice(0, 20);
  const res = await ctx.store.query('reconciliations', { where, orderBy: 'createdAt', orderDir: 'desc', limit: Math.min(300, Number(query.limit) || 200), offset: 0 });
  return res.items.map(r => ({ ...r, expectedNetYuan: yuan(r.expectedNetCents), actualNetYuan: yuan(r.actualNetCents), diffYuan: yuan(r.diffCents), expectedGrossYuan: yuan(r.expectedCGrossCents), actualGrossYuan: yuan(r.actualCGrossCents) }));
}

async function resolveReconciliation(ctx, actor, id, input, meta = {}) {
  const note = String(input.note || '').trim();
  if (!note) throw badRequest('必须填写差异处理说明');
  return ctx.store.transaction(async (tx) => {
    const r = await tx.get('reconciliations', id);
    if (!r) throw notFound('对账记录不存在');
    const updated = await tx.update('reconciliations', id, { status: input.status || 'resolved', resolveNote: note, resolvedBy: actor.id, resolvedAt: Date.now() }, { expectedVersion: r._v });
    await audit(tx, { action: 'reconciliation_resolve', module: 'orders', actor, target: id, detail: { note }, ip: meta.ip, requestId: meta.requestId });
    return updated;
  });
}

/* ================= 系统参数 / 管理员账号 / 审计 ================= */
async function getSystemAdmin(ctx) {
  const [params, withdrawRules, commission, risk, productPolicy] = await Promise.all([
    getSystemParams(ctx.store), getWithdrawRules(ctx.store), getCommissionConfig(ctx.store), getRiskRules(ctx.store), getProductPolicy(ctx.store)
  ]);
  return { system: params, withdrawRules, commissionConfig: commission, riskRules: risk, productPolicy, leaderParams: { applyMinOrders30d: commission.applyMinOrders30d, applyMinNetCCents30d: commission.applyMinNetCCents30d, monthlyMinOrders: commission.monthlyMinOrders, monthlyMinNetCCents: commission.monthlyMinNetCCents, teamLockDays: commission.teamLockDays, teamExitCooldownDays: commission.teamExitCooldownDays, leaderSystemEnabled: commission.leaderSystemEnabled } };
}
async function updateSystemParams(ctx, actor, input, meta = {}) {
  const patch = input.system || input;
  const allowed = ['siteName', 'afterSaleDays', 'attributionWindowDays', 'maintenanceMode', 'statementNote', 'homeSceneOrder'];
  const update = {};
  for (const k of allowed) if (patch[k] !== undefined) update[k] = patch[k];
  if (update.afterSaleDays !== undefined) { const n = Number(update.afterSaleDays); if (!Number.isInteger(n) || n < 1 || n > 60) throw badRequest('售后期天数不合法'); update.afterSaleDays = n; }
  if (update.attributionWindowDays !== undefined) { const n = Number(update.attributionWindowDays); if (!Number.isInteger(n) || n < 1 || n > 60) throw badRequest('归因窗口不合法'); update.attributionWindowDays = n; }
  if (update.homeSceneOrder !== undefined) {
    const arr = update.homeSceneOrder;
    if (!Array.isArray(arr)) throw badRequest('首页入口顺序必须为数组');
    const sceneKeys = ['waimai', 'ec', 'groupbuy', 'price-tool', 'instant', 'hotel', 'movie', 'ticket', 'ride', 'express', 'software', 'travel'];
    const cleaned = [];
    for (const item of arr) {
      const k = String(item || '').trim();
      if (!k) continue;
      if (!sceneKeys.includes(k)) throw badRequest('首页入口包含未知场景：' + k.slice(0, 20));
      if (!cleaned.includes(k)) cleaned.push(k);
    }
    if (!cleaned.length) throw badRequest('首页入口顺序不能为空');
    update.homeSceneOrder = cleaned;
  }
  const rawPolicy = patch.productPolicy !== undefined ? patch.productPolicy : patch.product_policy;
  let nextPolicy = null;
  const result = await ctx.store.transaction(async (tx) => {
    const existing = await tx.get('system_params', 'system');
    const current = existing ? existing.value : DEFAULT_SYSTEM_PARAMS;
    const next = { ...current, ...update, updatedBy: actor.id, updatedAt: Date.now() };
    if (existing) await tx.update('system_params', 'system', { value: next }, { expectedVersion: existing._v });
    else await tx.insert('system_params', 'system', { key: 'system', value: next, createdAt: Date.now() });
    await audit(tx, { action: 'system_params_update', module: 'system', actor, target: 'system', detail: update, ip: meta.ip, requestId: meta.requestId });
    if (rawPolicy !== undefined) {
      // 商品策略影响无券返利展示与比价范围：需第二复核人一次性授权
      await verifyDualReview(tx, actor, input, 'product_policy_update', 'product_policy');
      const existingPolicy = await tx.get('system_params', 'product_policy');
      const merged = normalizeProductPolicy(existingPolicy ? existingPolicy.value : DEFAULT_PRODUCT_POLICY, rawPolicy);
      nextPolicy = { ...merged, updatedBy: actor.id, updatedAt: Date.now() };
      if (existingPolicy) await tx.update('system_params', 'product_policy', { value: nextPolicy }, { expectedVersion: existingPolicy._v });
      else await tx.insert('system_params', 'product_policy', { key: 'product_policy', value: nextPolicy, createdAt: Date.now() });
      await audit(tx, { action: 'product_policy_update', module: 'catalog', actor, target: 'product_policy', detail: nextPolicy, ip: meta.ip, requestId: meta.requestId });
    }
    return { ok: true, system: next, ...(nextPolicy ? { productPolicy: nextPolicy } : {}) };
  });
  if (nextPolicy && ctx.cache) ctx.cache.invalidatePrefix('catalog:');
  return result;
}
async function updateWithdrawRules(ctx, actor, input, meta = {}) {
  const pull = input.rules || input;
  const current = await getWithdrawRules(ctx.store);
  const next = { ...current };
  if (pull.minAmountCents !== undefined) next.minAmountCents = Math.max(1, Math.round(Number(pull.minAmountCents)));
  if (pull.maxAmountCents !== undefined) next.maxAmountCents = Math.min(5000000, Math.round(Number(pull.maxAmountCents)));
  if (pull.dailyMaxAmountCents !== undefined) next.dailyMaxAmountCents = Math.max(0, Math.min(5000000, Math.round(Number(pull.dailyMaxAmountCents))));
  if (pull.dailyMaxCount !== undefined) next.dailyMaxCount = Math.max(1, Math.min(20, Math.round(Number(pull.dailyMaxCount))));
  if (pull.dailyAutoApproveThresholdCents !== undefined) next.dailyAutoApproveThresholdCents = Math.max(0, Math.round(Number(pull.dailyAutoApproveThresholdCents)));
  if (pull.approvalMode !== undefined) { if (!['auto', 'human', 'hybrid'].includes(pull.approvalMode)) throw badRequest('审核方式不合法'); next.approvalMode = pull.approvalMode; }
  if (pull.feeRateBps !== undefined) next.feeRateBps = Math.max(0, Math.min(1000, Math.round(Number(pull.feeRateBps))));
  if (pull.autoPayoutEnabled !== undefined) next.autoPayoutEnabled = pull.autoPayoutEnabled === true || pull.autoPayoutEnabled === 'true';
  if (pull.autoPayoutMaxCents !== undefined) next.autoPayoutMaxCents = Math.max(1, Math.min(5000000, Math.round(Number(pull.autoPayoutMaxCents))));
  if (pull.note !== undefined) next.note = String(pull.note).slice(0, 200);
  if (next.minAmountCents >= next.maxAmountCents) throw badRequest('最低提现需小于单次最高');
  if (next.autoPayoutEnabled) {
    const wechatTransfer = require('../integrations/wechatTransfer');
    const missing = wechatTransfer.missingFields(ctx.config);
    if (missing.length) throw badRequest(`开启自动打款前请先在服务端配置微信支付参数：${missing.join('、')}`);
  }
  return ctx.store.transaction(async (tx) => {
    await verifyDualReview(tx, actor, input, 'withdraw_rules_update', 'withdraw_rules');
    const existing = await tx.get('system_params', 'withdraw_rules');
    const value = { ...next, updatedBy: actor.id, updatedAt: Date.now() };
    if (existing) await tx.update('system_params', 'withdraw_rules', { value }, { expectedVersion: existing._v });
    else await tx.insert('system_params', 'withdraw_rules', { key: 'withdraw_rules', value, createdAt: Date.now() });
    await audit(tx, { action: 'withdraw_rules_update', module: 'withdraw', actor, target: 'withdraw_rules', detail: value, ip: meta.ip, requestId: meta.requestId });
    return { ok: true, rules: value };
  });
}
async function listAdminUsers(ctx) {
  const list = await ctx.store.list('admin_users');
  return list.map(a => ({ id: a.id, username: a.username, name: a.name, role: a.role, status: a.status, lastLoginAt: a.lastLoginAt || null, createdAt: a.createdAt }));
}
async function createAdminUser(ctx, actor, input, meta = {}) {
  const { store } = ctx;
  const username = String(input.username || '').trim();
  if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(username)) throw badRequest('账号格式不正确');
  const password = String(input.password || '');
  if (password.length < 6 || password.length > 64) throw badRequest('密码长度需为 6-64 位');
  if (ctx.config.isProd && (!/[A-Za-z]/.test(password) || !/\d/.test(password) || password.length < 10)) throw badRequest('生产密码需至少 10 位且包含字母与数字');
  const role = String(input.role || 'ops');
  if (!['super_admin', 'ops', 'finance', 'service', 'risk', 'auditor'].includes(role)) throw badRequest('角色不合法');
  const name = String(input.name || username).slice(0, 40);
  return store.transaction(async (tx) => {
    if (actor.role !== 'super_admin') throw forbidden('仅超级管理员可创建后台账号');
    const exists = (await tx.findBy('admin_users', 'username', username))[0];
    if (exists) throw conflict('账号已存在');
    const doc = await tx.insert('admin_users', newId('adm'), {
      username, name, role, status: 'active', passwordHash: hashPassword(password),
      failedAttempts: 0, lockedUntil: null, createdBy: actor.id, createdAt: Date.now()
    });
    await audit(tx, { action: 'admin_user_create', module: 'system', actor, target: doc.id, detail: { username, role }, ip: meta.ip, requestId: meta.requestId });
    return { id: doc.id, username, name, role, status: 'active' };
  });
}
async function updateAdminUser(ctx, actor, id, input, meta = {}) {
  if (actor.role !== 'super_admin') throw forbidden('仅超级管理员可管理后台账号');
  return ctx.store.transaction(async (tx) => {
    const target = await tx.get('admin_users', id);
    if (!target) throw notFound('后台账号不存在');
    const patch = {};
    if (input.name !== undefined) patch.name = String(input.name).slice(0, 40);
    if (input.role !== undefined) {
      if (!['super_admin', 'ops', 'finance', 'service', 'risk', 'auditor'].includes(input.role)) throw badRequest('角色不合法');
      if (target.id === actor.id && input.role !== target.role) throw badRequest('不可修改自己的角色');
      patch.role = input.role;
    }
    if (input.status !== undefined) {
      if (!['active', 'disabled'].includes(input.status)) throw badRequest('状态不合法');
      if (target.id === actor.id && input.status === 'disabled') throw badRequest('不可停用自己');
      patch.status = input.status;
      if (input.status === 'disabled') patch.lockedUntil = null;
    }
    if (input.password !== undefined) {
      const pwd = String(input.password);
      if (pwd.length < 6 || pwd.length > 64) throw badRequest('密码长度不合法');
      patch.passwordHash = hashPassword(pwd);
      patch.failedAttempts = 0; patch.lockedUntil = null;
    }
    if (Object.keys(patch).length === 0) throw badRequest('没有可更新字段');
    if (patch.status === 'disabled' || patch.role) {
      const others = await tx.list('admin_users', a => a.role === 'super_admin' && a.status === 'active' && a.id !== target.id);
      if (target.role === 'super_admin' && target.status === 'active' && others.length === 0 && (patch.status === 'disabled' || patch.role !== 'super_admin')) throw badRequest('至少保留一名启用中的超级管理员');
    }
    const updated = await tx.update('admin_users', id, patch, { expectedVersion: target._v });
    await audit(tx, { action: 'admin_user_update', module: 'system', actor, target: id, detail: { fields: Object.keys(patch), role: updated.role, status: updated.status }, ip: meta.ip, requestId: meta.requestId });
    return { id: updated.id, username: updated.username, name: updated.name, role: updated.role, status: updated.status };
  });
}
async function listAuditLogs(ctx, query = {}) {
  const page = Math.max(1, Number(query.page) || 1);
  const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 30));
  const where = {};
  if (query.module) where.module = String(query.module).slice(0, 40);
  if (query.action) where.action = String(query.action).slice(0, 60);
  if (query.actorId) where.actorId = String(query.actorId).slice(0, 80);
  const keyword = String(query.keyword || '').trim().slice(0, 80);
  const res = await ctx.store.query('audit_logs', {
    where,
    search: keyword ? { keyword, fields: ['action', 'module', 'target', 'actorName'] } : undefined,
    orderBy: 'createdAt', orderDir: 'desc', limit: pageSize, offset: (page - 1) * pageSize
  });
  return { total: res.total, page, pageSize, items: res.items };
}

/* ================= 工作台 / 报表 ================= */
async function dashboard(ctx) {
  const build = async () => {
    const { store } = ctx;
    const now = Date.now();
    const dayStart = startOfDayMs(now); const dayEnd = endOfDayMs(now);
    const REFUNDED = ['refunded', 'reversed'];
    const [todayAll, todayValid, totalAgg, validOrdersAgg, excludedAgg, todayExcludedAgg, creditedAgg, refundedAgg, beanAgg, wdByStatus, activeAgg, suspendedAgg, dlqAgg, reconAgg, ticketsAgg, alertsAgg, channels, recentAlerts] = await Promise.all([
      store.aggregate('orders', { range: { createdAt: { gte: dayStart, lt: dayEnd } } }),
      store.aggregate('orders', { range: { createdAt: { gte: dayStart, lt: dayEnd } }, notIn: { status: REFUNDED }, sumFields: ['payAmountCents', 'netCCents'] }),
      store.aggregate('orders', {}),
      store.aggregate('orders', { notIn: { status: REFUNDED }, sumFields: ['platformRetentionCents', 'netCCents', 'cGrossCents'] }),
      // 不参与分佣（不给推客分钱）商品/订单：净佣金全额归平台
      store.aggregate('orders', { notIn: { status: REFUNDED }, where: { rebateExcluded: true }, sumFields: ['netCCents'] }),
      store.aggregate('orders', { range: { createdAt: { gte: dayStart, lt: dayEnd } }, notIn: { status: REFUNDED }, where: { rebateExcluded: true }, sumFields: ['netCCents'] }),
      store.aggregate('orders', { where: { status: 'credited' } }),
      store.aggregate('orders', { in: { status: REFUNDED } }),
      store.aggregate('gold_bean_accounts', { sumFields: ['totalEarnedBeans', 'pendingBeans'] }),
      store.aggregate('withdraws', { groupBy: 'status', sumFields: ['amountCents'] }),
      store.aggregate('users', { where: { opened: true, riskStatus: 'normal' } }),
      store.aggregate('orders', { where: { status: 'suspended' } }),
      store.aggregate('dead_letters', { notIn: { status: ['resolved'] } }),
      store.aggregate('reconciliations', { where: { status: 'open' } }),
      store.aggregate('tickets', { in: { status: ['open', 'processing'] } }),
      store.aggregate('alerts', { where: { status: 'open' } }),
      store.list('channels'),
      store.query('alerts', { where: { status: 'open' }, orderBy: 'createdAt', orderDir: 'desc', limit: 5, offset: 0 })
    ]);
    const wdGroup = Object.fromEntries(wdByStatus.groups.map(g => [g.key, g]));
    const wdSums = Object.fromEntries(wdByStatus.groups.map(g => [g.key, g.sums]));
    const pendingWithdrawCents = ['pending', 'approved', 'paying'].reduce((sum, k) => sum + ((wdSums[k] && wdSums[k].amountCents) || 0), 0);
    const totalOrders = totalAgg.count;
    const refundedOrders = refundedAgg.count;
    return {
      generatedAt: now,
      kpis: {
        todayGmvYuan: yuan(todayValid.sums.payAmountCents || 0),
        todayOrders: todayAll.count,
        todayEstimatedCYuan: yuan(todayValid.sums.netCCents || 0),
        totalNetCYuan: yuan(validOrdersAgg.sums.netCCents || 0),
        totalGrossYuan: yuan(validOrdersAgg.sums.cGrossCents || 0),
        excludedNetCYuan: yuan(excludedAgg.sums.netCCents || 0),
        todayExcludedNetCYuan: yuan(todayExcludedAgg.sums.netCCents || 0),
        creditedBeans: beanAgg.sums.totalEarnedBeans || 0,
        pendingBeans: beanAgg.sums.pendingBeans || 0,
        pendingWithdrawYuan: yuan(pendingWithdrawCents),
        refundRate: totalOrders ? Number((refundedOrders / totalOrders).toFixed(4)) : 0,
        activePromoters: activeAgg.count,
        platformRetentionYuan: yuan(validOrdersAgg.sums.platformRetentionCents || 0),
        totalOrders,
        creditedOrders: creditedAgg.count
      },
      todos: {
        pendingWithdrawals: (wdGroup.pending && wdGroup.pending.count) || 0,
        approvedUnpaid: (wdGroup.approved && wdGroup.approved.count) || 0,
        exceptionOrders: suspendedAgg.count,
        deadLetters: dlqAgg.count,
        reconDiff: reconAgg.count,
        openTickets: ticketsAgg.count,
        openAlerts: alertsAgg.count
      },
      channelHealth: channels.map(c => ({ key: c.key, name: c.name, status: c.status, lastTestOk: !!c.lastTestOk, lastTestAt: c.lastTestAt || null, lastSyncAt: c.lastSyncAt || null })),
      recentAlerts: recentAlerts.items
    };
  };
  if (ctx.cache) return ctx.cache.getOrSet('admin:dashboard', 5000, build);
  return build();
}

async function reportOverview(ctx, query = {}) {
  const days = Math.min(31, Math.max(1, Number(query.days) || 7));
  const build = async () => {
    const now = Date.now();
    const series = [];
    for (let i = days - 1; i >= 0; i -= 1) {
      const day = now - i * 86400000;
      const s = startOfDayMs(day); const e = endOfDayMs(day);
      const [allAgg, validAgg, creditedAgg] = await Promise.all([
        ctx.store.aggregate('orders', { range: { createdAt: { gte: s, lt: e } } }),
        ctx.store.aggregate('orders', { range: { createdAt: { gte: s, lt: e } }, notIn: { status: ['refunded', 'reversed'] }, sumFields: ['payAmountCents', 'netCCents'] }),
        ctx.store.aggregate('orders', { range: { createdAt: { gte: s, lt: e } }, where: { status: 'credited' } })
      ]);
      series.push({
        date: new Date(s + 8 * 3600000).toISOString().slice(0, 10),
        orders: allAgg.count,
        gmvYuan: yuan(validAgg.sums.payAmountCents || 0),
        netCYuan: yuan(validAgg.sums.netCCents || 0),
        creditedOrders: creditedAgg.count
      });
    }
    return { days, series };
  };
  if (ctx.cache) return ctx.cache.getOrSet(`admin:report:overview:${days}`, 30000, build);
  return build();
}

async function reportByChannelOrProduct(ctx, query = {}) {
  const groupBy = query.groupBy === 'product' ? 'productId' : 'channelKey';
  const build = async () => {
    const REFUNDED = ['refunded', 'reversed'];
    const [validAgg, refundAgg] = await Promise.all([
      ctx.store.aggregate('orders', {
        notIn: { status: REFUNDED }, groupBy, limit: 100,
        sumFields: ['payAmountCents', 'netCCents', 'chainTotalCents', 'platformRetentionCents']
      }),
      ctx.store.aggregate('orders', { in: { status: REFUNDED }, groupBy, limit: 100 })
    ]);
    const refundCount = new Map(refundAgg.groups.map(g => [g.key, g.count]));
    const rows = [];
    for (const g of validAgg.groups) {
      const key = g.key;
      if (!key) continue;
      let name = key;
      if (groupBy === 'product') {
        const p = await ctx.store.get('products', key);
        name = p ? p.title : key;
      } else {
        const def = await resolveChannelDef(ctx.store, key);
        name = def ? def.shortName : key;
      }
      rows.push({
        key, name,
        orders: g.count + (refundCount.get(key) || 0),
        validOrders: g.count,
        gmvCents: g.sums.payAmountCents || 0,
        netCCents: g.sums.netCCents || 0,
        chainCents: g.sums.chainTotalCents || 0,
        platformRetentionCents: g.sums.platformRetentionCents || 0,
        refunded: refundCount.get(key) || 0,
        gmvYuan: yuan(g.sums.payAmountCents || 0),
        netCYuan: yuan(g.sums.netCCents || 0),
        chainYuan: yuan(g.sums.chainTotalCents || 0),
        platformRetentionYuan: yuan(g.sums.platformRetentionCents || 0)
      });
    }
    return rows.sort((a, b) => b.netCCents - a.netCCents);
  };
  if (ctx.cache) return ctx.cache.getOrSet(`admin:report:group:${groupBy}`, 30000, build);
  return build();
}

/**
 * 实时佣金看板：按「直连渠道 / 聚推客 + 平台」聚合订单真实佣金与成本，不走缓存。
 * 毛佣金 cGrossCents → 渠道费 (cGross - netC) → 净佣金 netC → 返利成本 chainTotalCents → 扣成本后留存。
 * 已确认订单以分润快照为准；在途订单（已付款未确认）按订单归属快照试算返利成本并单独标记。
 */
async function estimateOrderChain(order, computeCommission) {
  if (order.commissionSnapshot) {
    return { chainCents: order.chainTotalCents != null ? Number(order.chainTotalCents) || 0 : (Number(order.commissionSnapshot.chainTotalCents) || 0), estimated: false };
  }
  const b = order.attribution;
  if (!b || !b.configSnapshot || !(Number(order.netCCents) > 0)) return { chainCents: 0, estimated: false };
  try {
    const calc = computeCommission({
      netCCents: Number(order.netCCents),
      config: b.configSnapshot,
      configVersion: b.configSnapshot.version,
      attributed: true,
      buyer: { id: b.buyerId, level: b.buyerLevel, opened: b.buyerOpened, frozen: false, isTeamMember: b.buyerIsMember, isLeaderOfTeam: b.buyerIsLeaderOfTeam, override: b.buyerOverride || null },
      sharer: b.sharerId ? { id: b.sharerId, level: b.sharerLevel, opened: b.sharerOpened, frozen: false, isTeamMember: b.sharerIsMember, isLeaderOfTeam: b.sharerIsLeaderOfTeam, override: b.sharerOverride || null } : null,
      team: b.team ? { ...b.team } : null
    });
    if (calc && calc.ok && !calc.suspended && calc.snapshot) return { chainCents: Number(calc.snapshot.chainTotalCents) || 0, estimated: true };
  } catch (e) { /* 试算失败按 0 计，不影响看板 */ }
  return { chainCents: 0, estimated: false };
}

async function reportRealtimeCommission(ctx, query = {}) {
  const { computeCommission } = require('../domain/commission');
  const REFUNDED = ['refunded', 'reversed'];
  const days = query.days === undefined || query.days === '' ? 1 : Math.max(0, Math.min(90, Number(query.days) || 0));
  const now = Date.now();
  const since = days <= 0 ? 0 : (days === 1 ? startOfDayMs(now) : now - days * 86400000);
  const orders = [];
  for (let offset = 0; ;) {
    const res = await ctx.store.query('orders', {
      range: since ? { createdAt: { gte: since } } : undefined,
      orderBy: 'createdAt', orderDir: 'asc', limit: 1000, offset
    });
    const items = res.items || [];
    orders.push(...items);
    offset += items.length;
    if (!items.length || orders.length >= (Number(res.total) || 0)) break;
  }
  const map = new Map();
  const refundedByKey = new Map();
  const emptyGroup = (key, channelKey, source, platform) => ({
    key, channelKey, source, platform,
    orders: 0, validOrders: 0, pendingOrders: 0, pendingNetCCents: 0,
    gmvCents: 0, cGrossCents: 0, feeCents: 0, netCCents: 0,
    rebateCents: 0, estimatedRebateCents: 0, remainCents: 0, refundedOrders: 0
  });
  for (const o of orders) {
    const channelKey = String(o.channelKey || 'unknown');
    const source = channelKey === 'jutuike' ? 'jutuike' : 'direct';
    const platform = String(o.platform || '').trim() || '未标注平台';
    const key = `${channelKey}|${platform}`;
    if (REFUNDED.includes(o.status)) {
      const r = refundedByKey.get(key) || { count: 0, netCCents: 0 };
      r.count += 1; r.netCCents += Number(o.netCCents) || 0;
      refundedByKey.set(key, r);
      if (!map.has(key)) map.set(key, emptyGroup(key, channelKey, source, platform));
      continue;
    }
    let g = map.get(key);
    if (!g) {
      g = emptyGroup(key, channelKey, source, platform);
      map.set(key, g);
    }
    g.orders += 1;
    const gross = Number(o.cGrossCents) || 0;
    const net = o.netCCents != null ? Number(o.netCCents) || 0 : gross;
    const fee = Math.max(0, gross - net);
    const est = await estimateOrderChain(o, computeCommission);
    g.validOrders += 1;
    g.gmvCents += Number(o.payAmountCents) || 0;
    g.cGrossCents += gross;
    g.feeCents += fee;
    g.netCCents += net;
    g.rebateCents += est.chainCents;
    if (est.estimated) {
      g.pendingOrders += 1;
      g.pendingNetCCents += net;
      g.estimatedRebateCents += est.chainCents;
    }
    g.remainCents += net - est.chainCents;
  }
  const nameCache = new Map();
  async function channelMeta(key) {
    if (nameCache.has(key)) return nameCache.get(key);
    let meta = { name: key, shortName: key };
    if (key === 'jutuike') meta = { name: '聚推客', shortName: '聚推客' };
    else {
      try {
        const def = await resolveChannelDef(ctx.store, key);
        if (def) meta = { name: def.name || def.shortName || key, shortName: def.shortName || def.name || key };
      } catch (e) { /* 保留 key */ }
    }
    nameCache.set(key, meta);
    return meta;
  }
  const rows = [];
  for (const g of map.values()) {
    const r = refundedByKey.get(g.key) || { count: 0, netCCents: 0 };
    const meta = await channelMeta(g.channelKey);
    const row = {
      key: g.key, source: g.source, sourceLabel: g.source === 'jutuike' ? '聚推客' : '直连',
      channelKey: g.channelKey, channelName: meta.shortName || meta.name, platform: g.platform,
      orders: (g.validOrders || 0) + r.count, validOrders: g.validOrders || 0, refundedOrders: r.count,
      pendingOrders: g.pendingOrders || 0, pendingNetCCents: g.pendingNetCCents || 0,
      gmvCents: g.gmvCents || 0, cGrossCents: g.cGrossCents || 0, feeCents: g.feeCents || 0,
      netCCents: g.netCCents || 0, rebateCents: g.rebateCents || 0, estimatedRebateCents: g.estimatedRebateCents || 0,
      costCents: (g.feeCents || 0) + (g.rebateCents || 0), remainCents: g.remainCents || 0,
      remainRateBps: (g.netCCents || 0) > 0 ? Math.round(((g.remainCents || 0) / g.netCCents) * 10000) : 0,
      refundedNetCCents: r.netCCents || 0
    };
    for (const f of ['gmvCents', 'cGrossCents', 'feeCents', 'netCCents', 'rebateCents', 'estimatedRebateCents', 'costCents', 'remainCents', 'pendingNetCCents']) {
      row[f.replace(/Cents$/, 'Yuan')] = yuan(row[f]);
    }
    rows.push(row);
  }
  rows.sort((a, b) => b.netCCents - a.netCCents || b.validOrders - a.validOrders);
  const totals = {
    orders: 0, validOrders: 0, refundedOrders: 0, pendingOrders: 0, pendingNetCCents: 0,
    gmvCents: 0, cGrossCents: 0, feeCents: 0, netCCents: 0, rebateCents: 0, estimatedRebateCents: 0,
    costCents: 0, remainCents: 0, remainRateBps: 0
  };
  for (const r of rows) {
    totals.orders += r.orders; totals.validOrders += r.validOrders; totals.refundedOrders += r.refundedOrders;
    totals.pendingOrders += r.pendingOrders; totals.pendingNetCCents += r.pendingNetCCents || 0;
    totals.gmvCents += r.gmvCents; totals.cGrossCents += r.cGrossCents; totals.feeCents += r.feeCents;
    totals.netCCents += r.netCCents; totals.rebateCents += r.rebateCents; totals.estimatedRebateCents += r.estimatedRebateCents;
    totals.costCents += r.costCents; totals.remainCents += r.remainCents;
  }
  totals.remainRateBps = totals.netCCents > 0 ? Math.round((totals.remainCents / totals.netCCents) * 10000) : 0;
  for (const f of ['gmvCents', 'cGrossCents', 'feeCents', 'netCCents', 'rebateCents', 'estimatedRebateCents', 'costCents', 'remainCents', 'pendingNetCCents']) {
    totals[f.replace(/Cents$/, 'Yuan')] = yuan(totals[f]);
  }
  return { generatedAt: now, days, since, rows, totals };
}

async function reportPromoters(ctx) {
  const build = async () => {
    const [buyerAgg, shareAgg, leaderAgg, selfOrderAgg, shareOrderAgg] = await Promise.all([
      ctx.store.aggregate('profit_flows', { where: { type: 'buyer_self' }, groupBy: 'userId', sumFields: ['beans'], limit: 200 }),
      ctx.store.aggregate('profit_flows', { where: { type: 'share' }, groupBy: 'userId', sumFields: ['beans'], limit: 200 }),
      ctx.store.aggregate('profit_flows', { where: { type: 'leader_award' }, groupBy: 'userId', sumFields: ['beans'], limit: 200 }),
      ctx.store.aggregate('orders', { where: { status: 'credited' }, groupBy: 'buyerId', limit: 500 }),
      ctx.store.aggregate('orders', { where: { status: 'credited' }, groupBy: 'sharerId', limit: 500 })
    ]);
    const map = (agg) => new Map(agg.groups.filter(g => g.key).map(g => [g.key, g.sums.beans || 0]));
    const buyerMap = map(buyerAgg); const shareMap = map(shareAgg); const leaderMap = map(leaderAgg);
    const selfOrderCount = new Map(selfOrderAgg.groups.map(g => [g.key, g.count]));
    const shareOrderCount = new Map(shareOrderAgg.groups.map(g => [g.key, g.count]));
    const ids = new Set([...buyerMap.keys(), ...shareMap.keys(), ...leaderMap.keys()]);
    const rows = [];
    for (const userId of ids) {
      const u = await ctx.store.get('users', userId);
      if (!u || !u.opened) continue;
      rows.push({
        userId: u.id, nickname: u.nickname, level: u.level, isLeader: !!u.isLeader, leaderStatus: u.leaderStatus || null,
        selfOrders: selfOrderCount.get(userId) || 0, shareOrders: shareOrderCount.get(userId) || 0,
        buyerBeans: buyerMap.get(userId) || 0, shareBeans: shareMap.get(userId) || 0, leaderBeans: leaderMap.get(userId) || 0
      });
    }
    return rows.sort((a, b) => (b.buyerBeans + b.shareBeans + b.leaderBeans) - (a.buyerBeans + a.shareBeans + a.leaderBeans));
  };
  if (ctx.cache) return ctx.cache.getOrSet('admin:report:promoters', 30000, build);
  return build();
}

/**
 * 渠道利润表（按时间段）：
 * - 订单维度按订单创建时间过滤；固定渠道费按录入时间过滤
 * - 已结算用户收益按分润流水创建时间（含退款冲正负流水）
 * - 已提现金额取已打款提现，按用户在各渠道的历史已结算收益占比分摊到渠道
 * - 未提现金额 = 区间已结算用户收益 - 已提现金额（不低于 0）
 * - 平台净收益 = 净佣金 C - 用户返利成本 - 固定渠道费
 */
async function reportChannelProfit(ctx, query = {}) {
  const now = Date.now();
  let end = Number(query.end || query.endAt);
  if (!Number.isFinite(end) || end <= 0) end = now;
  let start = Number(query.start || query.startAt);
  if (!Number.isFinite(start) || start < 0) {
    const days = Math.max(1, Math.min(366, Number(query.days) || 30));
    start = end - days * 86400000;
  }
  if (start >= end) throw badRequest('开始时间必须早于结束时间');
  const build = async () => {
    const REFUNDED = ['refunded', 'reversed'];
    const CENTS_FIELDS = [
      'gmvCents', 'cGrossCents', 'feeCents', 'netCCents', 'fixedFeeCents',
      'rebateTotalCents', 'pendingRebateCents', 'settledIncomeCents', 'withdrawnCents', 'unwithdrawnCents',
      'platformProfitCents', 'refundNetCCents', 'unallocatedWithdrawnCents'
    ];
    const fetchAll = async (collection, rangeObj) => {
      const out = [];
      for (let offset = 0; ;) {
        const res = await ctx.store.query(collection, { range: rangeObj, orderBy: 'createdAt', orderDir: 'asc', limit: 1000, offset });
        const items = res.items || [];
        out.push(...items);
        offset += items.length;
        if (!items.length || out.length >= (Number(res.total) || 0) || out.length >= 50000) break;
      }
      return out;
    };
    const range = { createdAt: { gte: start, lt: end } };
    const [orders, fees, allWithdraws, allFlows, channels, customDefs] = await Promise.all([
      fetchAll('orders', range),
      fetchAll('channel_fee_records', range),
      fetchAll('withdraws', undefined),
      fetchAll('profit_flows', undefined),
      ctx.store.list('channels'),
      ctx.store.list('channel_defs')
    ]);
    const map = new Map();
    const ensure = (key) => {
      const k = String(key || 'unknown');
      let r = map.get(k);
      if (!r) {
        r = {
          channelKey: k, orders: 0, validOrders: 0, refundedOrders: 0,
          gmvCents: 0, cGrossCents: 0, feeCents: 0, netCCents: 0, fixedFeeCents: 0,
          rebateTotalCents: 0, pendingRebateCents: 0, settledIncomeCents: 0,
          withdrawnCents: 0, unwithdrawnCents: 0, platformProfitCents: 0,
          refundNetCCents: 0, unallocatedWithdrawnCents: 0
        };
        map.set(k, r);
      }
      return r;
    };
    const { computeCommission } = require('../domain/commission');
    // 1) 订单利润（按下单时间）
    for (const o of orders) {
      const r = ensure(o.channelKey || 'unknown');
      r.orders += 1;
      if (REFUNDED.includes(o.status)) {
        r.refundedOrders += 1;
        r.refundNetCCents += Number(o.netCCents) || 0;
        continue;
      }
      r.validOrders += 1;
      r.gmvCents += Number(o.payAmountCents) || 0;
      const gross = Number(o.cGrossCents) || 0;
      const net = o.netCCents != null ? Number(o.netCCents) || 0 : gross;
      r.cGrossCents += gross;
      r.feeCents += Math.max(0, gross - net);
      r.netCCents += net;
      let chainCents = 0;
      if (o.commissionSnapshot && o.commissionSnapshot.chainTotalCents != null) chainCents = Number(o.commissionSnapshot.chainTotalCents) || 0;
      else if (o.chainTotalCents != null) chainCents = Number(o.chainTotalCents) || 0;
      else {
        const est = await estimateOrderChain(o, computeCommission);
        chainCents = est.chainCents || 0;
      }
      r.rebateTotalCents += chainCents;
      if (o.status !== 'credited' && o.status !== 'completed') r.pendingRebateCents += chainCents;
    }
    // 2) 固定渠道费（年费/服务费）
    for (const f of fees) {
      const r = ensure(f.channelKey || 'unknown');
      r.fixedFeeCents += Number(f.amountCents) || 0;
    }
    // 3) 分润流水：区间已结算用户收益 + 用户全渠道权重（用于提现分摊）
    const userChannelWeight = new Map();
    const SETTLED_FLOW_TYPES = ['buyer_self', 'share', 'leader_award', 'reversal'];
    for (const f of allFlows) {
      if (!SETTLED_FLOW_TYPES.includes(f.type) || f.status !== 'settled' || !f.userId) continue;
      const amt = Number(f.amountCents) || 0;
      const ch = String(f.channelKey || 'unknown');
      let m = userChannelWeight.get(f.userId);
      if (!m) { m = new Map(); userChannelWeight.set(f.userId, m); }
      m.set(ch, (m.get(ch) || 0) + amt);
      const ft = Number(f.createdAt) || 0;
      if (ft >= start && ft < end) ensure(ch).settledIncomeCents += amt;
    }
    // 4) 已打款提现按用户各渠道收益占比分摊（提现时间取 paidAt，回退 updatedAt/createdAt）
    for (const w of allWithdraws) {
      if (w.status !== 'paid') continue;
      const ts = Number(w.paidAt || w.updatedAt || w.createdAt) || 0;
      if (ts < start || ts >= end) continue;
      const amt = Number(w.amountCents) || 0;
      if (amt <= 0) continue;
      const wm = userChannelWeight.get(w.userId);
      let total = 0;
      const parts = [];
      if (wm) {
        for (const [ch, v] of wm.entries()) {
          if (v > 0) { parts.push([ch, v]); total += v; }
        }
      }
      if (!total) {
        const r = ensure('__other__');
        r.withdrawnCents += amt;
        r.unallocatedWithdrawnCents += amt;
        continue;
      }
      parts.sort((a, b) => b[1] - a[1]);
      let allocated = 0;
      for (let i = 0; i < parts.length; i += 1) {
        const [ch, v] = parts[i];
        const share = i === parts.length - 1 ? (amt - allocated) : Math.floor((amt * v) / total);
        ensure(ch).withdrawnCents += share;
        allocated += share;
      }
    }
    // 5) 补齐已配置渠道（无数据也展示 0）
    for (const c of channels || []) ensure(c.key);
    for (const d of customDefs || []) ensure(d.key);
    const rows = [];
    const nameCache = new Map();
    for (const r of map.values()) {
      if (r.channelKey === '__other__') nameCache.set(r.channelKey, { name: '未归属 / 其他', shortName: '其他' });
      else {
        try {
          const def = await resolveChannelDef(ctx.store, r.channelKey);
          nameCache.set(r.channelKey, def ? { name: def.name || def.shortName || r.channelKey, shortName: def.shortName || def.name || r.channelKey } : { name: r.channelKey, shortName: r.channelKey });
        } catch (e) { nameCache.set(r.channelKey, { name: r.channelKey, shortName: r.channelKey }); }
      }
      const meta = nameCache.get(r.channelKey);
      r.channelName = meta.shortName || meta.name;
      r.channelFullName = meta.name;
      r.unwithdrawnCents = Math.max(0, (r.settledIncomeCents || 0) - (r.withdrawnCents || 0));
      r.platformProfitCents = (r.netCCents || 0) - (r.rebateTotalCents || 0) - (r.fixedFeeCents || 0);
      rows.push(r);
    }
    rows.sort((a, b) => (b.netCCents - a.netCCents) || (b.orders - a.orders));
    const totals = { channelKey: 'TOTAL', channelName: '全部渠道', orders: 0, validOrders: 0, refundedOrders: 0 };
    for (const f of CENTS_FIELDS) totals[f] = 0;
    for (const r of rows) {
      totals.orders += r.orders || 0;
      totals.validOrders += r.validOrders || 0;
      totals.refundedOrders += r.refundedOrders || 0;
      for (const f of CENTS_FIELDS) totals[f] += r[f] || 0;
    }
    for (const r of [...rows, totals]) {
      for (const f of CENTS_FIELDS) r[f.replace(/Cents$/, 'Yuan')] = yuan(r[f] || 0);
    }
    return {
      generatedAt: Date.now(), start, end,
      startText: new Date(start + 8 * 3600000).toISOString().slice(0, 16).replace('T', ' '),
      endText: new Date(end + 8 * 3600000).toISOString().slice(0, 16).replace('T', ' '),
      rows, totals,
      note: '订单/GMV/返利按订单创建时间统计；固定渠道费按录入时间；已结算用户收益按分润流水时间；已提现按已打款提现时间并以用户各渠道历史已结算收益占比分摊；未提现=已结算用户收益-已提现；平台净收益=净佣金C-用户返利成本-固定渠道费'
    };
  };
  if (ctx.cache) return ctx.cache.getOrSet(`admin:report:channel-profit:${start}:${end}`, 15000, build);
  return build();
}

async function reportFinance(ctx) {
  const build = async () => {
    const REFUNDED = ['refunded', 'reversed'];
    const [validAgg, chainAgg, reversalAgg, exchangeAgg, wdAgg] = await Promise.all([
      ctx.store.aggregate('orders', { notIn: { status: REFUNDED }, sumFields: ['payAmountCents', 'cGrossCents', 'netCCents', 'platformRetentionCents'] }),
      ctx.store.aggregate('profit_flows', { in: { type: ['buyer_self', 'share', 'leader_award'] }, sumFields: ['amountCents'] }),
      ctx.store.aggregate('profit_flows', { where: { type: 'reversal' }, sumFields: ['amountCents'] }),
      ctx.store.aggregate('exchange_records', { sumFields: ['amountCents'] }),
      ctx.store.aggregate('withdraws', { groupBy: 'status', sumFields: ['amountCents', 'taxCents', 'netCents'] })
    ]);
    const wdPaid = (wdAgg.groups.find(g => g.key === 'paid') || { sums: {} }).sums;
    const summary = {
      gmvCents: validAgg.sums.payAmountCents || 0,
      cGrossCents: validAgg.sums.cGrossCents || 0,
      netCCents: validAgg.sums.netCCents || 0,
      userChainCents: chainAgg.sums.amountCents || 0,
      reversalCents: reversalAgg.sums.amountCents || 0,
      platformRetentionCents: validAgg.sums.platformRetentionCents || 0,
      exchangedYuanCents: exchangeAgg.sums.amountCents || 0,
      withdrawPaidCents: wdPaid.amountCents || 0,
      withdrawTaxCents: wdPaid.taxCents || 0,
      withdrawNetPaidCents: wdPaid.netCents || 0
    };
    return {
      summary: Object.fromEntries(Object.entries(summary).map(([k, v]) => [k.replace(/Cents$/, 'Yuan'), yuan(v)])),
      rawCents: summary
    };
  };
  if (ctx.cache) return ctx.cache.getOrSet('admin:report:finance', 30000, build);
  return build();
}

async function exportCsv(ctx, actor, type, query, meta = {}) {
  let headers; const rows = [];
  const MAX = Math.min(20000, Math.max(1, Number(query.limit) || 5000));
  if (type === 'orders') {
    headers = ['订单号', '渠道', '用户ID', '商品', '实付', 'C_gross', '净佣金C', '链合计', '平台留存', '状态', '创建时间'];
    const res = await ctx.store.query('orders', { orderBy: 'createdAt', orderDir: 'desc', limit: MAX, offset: 0 });
    for (const o of res.items) rows.push({
      订单号: o.orderNo, 渠道: o.channelKey, 用户ID: o.buyerId, 商品: o.productTitle, 实付: yuan(o.payAmountCents),
      C_gross: yuan(o.cGrossCents), 净佣金C: yuan(o.netCCents), 链合计: yuan((o.commissionSnapshot && o.commissionSnapshot.chainTotalCents) || 0),
      平台留存: yuan((o.commissionSnapshot && o.commissionSnapshot.platformRetentionCents) || 0), 状态: o.status, 创建时间: new Date(o.createdAt).toISOString()
    });
  } else if (type === 'profit') {
    headers = ['流水ID', '订单号', '用户ID', '角色', '类型', '金额', '金豆', '状态', '创建时间'];
    const res = await ctx.store.query('profit_flows', { orderBy: 'createdAt', orderDir: 'desc', limit: MAX, offset: 0 });
    for (const f of res.items) rows.push({
      流水ID: f.id, 订单号: f.orderId, 用户ID: f.userId, 角色: f.role, 类型: f.type, 金额: yuan(f.amountCents), 金豆: f.beans, 状态: f.status, 创建时间: new Date(f.createdAt).toISOString()
    });
  } else if (type === 'withdrawals') {
    headers = ['申请单号', '用户ID', '税前金额', '预扣税', '实付', '状态', '创建时间'];
    // 与提现管理列表共用筛选条件（状态 / 用户 / 时间范围 / 关键字），保证导出与页面筛选一致
    const { buildWithdrawQueryFilter } = require('./withdraw');
    const res = await ctx.store.query('withdraws', { ...buildWithdrawQueryFilter(query), orderBy: 'createdAt', orderDir: 'desc', limit: MAX, offset: 0 });
    for (const w of res.items) rows.push({
      申请单号: w.id, 用户ID: w.userId, 税前金额: yuan(w.amountCents), 预扣税: yuan(w.taxCents), 实付: yuan(w.netCents), 状态: w.status, 创建时间: new Date(w.createdAt).toISOString()
    });
  } else if (type === 'audit') {
    headers = ['时间', '动作', '模块', '操作人', '角色', '目标', 'IP'];
    const res = await ctx.store.query('audit_logs', { orderBy: 'createdAt', orderDir: 'desc', limit: MAX, offset: 0 });
    for (const a of res.items) rows.push({
      时间: new Date(a.createdAt).toISOString(), 动作: a.action, 模块: a.module, 操作人: a.actorName || '', 角色: a.actorRole || '', 目标: a.target || '', IP: a.ip || ''
    });
  } else if (type === 'users') {
    headers = ['用户ID', '昵称', '手机号', '等级', '已开通', '团长', '风控状态', '注册时间'];
    const res = await ctx.store.query('users', { orderBy: 'createdAt', orderDir: 'desc', limit: MAX, offset: 0 });
    for (const u of res.items) rows.push({
      用户ID: u.id, 昵称: u.nickname, 手机号: u.phoneMask || '', 等级: u.level, 已开通: u.opened ? '是' : '否', 团长: u.isLeader ? '是' : '否', 风控状态: u.riskStatus, 注册时间: new Date(u.createdAt).toISOString()
    });
  } else throw badRequest('导出类型不合法');
  const csv = toCsv(headers, rows);
  await audit(ctx.store, { action: 'export_csv', module: 'reports', actor, target: type, detail: { rows: rows.length, query: { ...query, token: undefined } }, ip: meta.ip, requestId: meta.requestId });
  return { filename: `${type}-${new Date().toISOString().slice(0, 10)}.csv`, csv };
}

const DEFAULT_SEARCH_CONFIG = {
  hotKeywords: ['抽纸', '麦当劳', '瑞幸', '海底捞', '全季酒店', '快递优惠券', '电影票', '软件会员'],
  recommendKeywords: ['外卖红包', '隐藏券', '酒店比价', '团购核销'],
  maxResults: 30,
  sensitiveEnabled: true,
  notice: '搜索仅展示已接入平台商品；待接入平台不展示价格'
};

async function getSearchConfig(ctx) {
  const doc = await ctx.store.get('system_params', 'search_config');
  if (!doc) return DEFAULT_SEARCH_CONFIG;
  return { ...DEFAULT_SEARCH_CONFIG, ...(doc.value || {}) };
}

async function updateSearchConfig(ctx, actor, input, meta = {}) {
  const current = await getSearchConfig(ctx);
  const patch = input.config || input;
  const next = { ...current };
  if (patch.hotKeywords !== undefined) {
    if (!Array.isArray(patch.hotKeywords)) throw badRequest('热搜词必须为数组');
    next.hotKeywords = patch.hotKeywords.slice(0, 30).map(w => String(w).trim().slice(0, 30)).filter(Boolean);
  }
  if (patch.recommendKeywords !== undefined) {
    if (!Array.isArray(patch.recommendKeywords)) throw badRequest('推荐词必须为数组');
    next.recommendKeywords = patch.recommendKeywords.slice(0, 30).map(w => String(w).trim().slice(0, 30)).filter(Boolean);
  }
  if (patch.maxResults !== undefined) {
    const n = Number(patch.maxResults);
    if (!Number.isInteger(n) || n < 1 || n > 100) throw badRequest('最大结果数不合法');
    next.maxResults = n;
  }
  if (patch.sensitiveEnabled !== undefined) next.sensitiveEnabled = !!patch.sensitiveEnabled;
  return ctx.store.transaction(async (tx) => {
    const existing = await tx.get('system_params', 'search_config');
    const value = { ...next, updatedBy: actor.id, updatedAt: Date.now() };
    if (existing) await tx.update('system_params', 'search_config', { value }, { expectedVersion: existing._v });
    else await tx.insert('system_params', 'search_config', { key: 'search_config', value, createdAt: Date.now() });
    await audit(tx, { action: 'search_config_update', module: 'catalog', actor, target: 'search_config', detail: { hotKeywords: next.hotKeywords.length, maxResults: next.maxResults }, ip: meta.ip, requestId: meta.requestId });
    return { ok: true, config: next };
  });
}

/* ================= 用户 / 推客 / 团长 / 区域代理：时段团队与佣金分析 ================= */
const ORDER_STATUS_LABEL_ADMIN = {
  created: '待支付', paid: '已付款', pending_review: '待审核', credited: '已入账', completed: '已完成',
  settled: '已结算', refunded: '已退款', reversed: '已冲正', suspended: '异常挂起', closed: '已关闭'
};
const REPORT_ROLE_LABEL = { buyer_self: '自购返利', share: '推客佣金', leader_award: '团长佣金', regional_award: '区域代理佣金', employee_order: '员工订单贡献', employee_expand: '员工推广贡献' };
function roleSumOf(order, userId, type) {
  let cents = 0; let beans = 0;
  for (const r of ((order.commissionSnapshot && order.commissionSnapshot.roles) || [])) {
    if (userId && r.userId !== userId) continue;
    if (type && r.type !== type) continue;
    cents += Number(r.amountCents) || 0;
    beans += Number(r.beans) || 0;
  }
  return { cents, beans };
}
function orderAllRolesSum(order) {
  let cents = 0; let beans = 0;
  for (const r of ((order.commissionSnapshot && order.commissionSnapshot.roles) || [])) {
    cents += Number(r.amountCents) || 0;
    beans += Number(r.beans) || 0;
  }
  return { cents, beans };
}
function teamReportNormCity(s) { return String(s || '').replace(/市$/g, '').replace(/[市区县\s]/g, ''); }
async function adminUserTeamReport(ctx, userId, query = {}) {
  const u = await ctx.store.get('users', userId);
  if (!u) throw notFound('用户不存在');
  const now = Date.now();
  let end = Number(query.end || query.endAt);
  if (!Number.isFinite(end) || end <= 0) end = endOfDayMs(now);
  let start = Number(query.start || query.startAt);
  if (!Number.isFinite(start) || start <= 0) start = startOfDayMs(now - 29 * 86400000);
  if (start > end) { const t = start; start = end; end = t; }
  const endExclusive = end + 1;
  const orderRes = await ctx.store.query('orders', {
    range: { createdAt: { gte: start, lt: endExclusive } },
    orderBy: 'createdAt', orderDir: 'desc', limit: 4000, offset: 0
  });
  const orders = orderRes.items || [];
  const userCache = new Map([[u.id, u]]);
  async function getUser(id) {
    if (!id) return null;
    if (userCache.has(id)) return userCache.get(id);
    const doc = await ctx.store.get('users', id).catch(() => null);
    userCache.set(id, doc);
    return doc;
  }
  function briefOf(doc) {
    if (!doc) return null;
    const phone = adminFullPhone(ctx, doc) || doc.phoneMask || '';
    const role = doc.role || (doc.isEmployee ? 'employee' : (doc.isLeader ? 'leader' : (doc.opened ? 'promoter' : 'normal')));
    return {
      id: doc.id, nickname: doc.nickname || '', phone, phoneMask: doc.phoneMask || '',
      role, roleLabel: USER_ROLE_LABELS[role] || role, level: Number(doc.level || 1),
      isLeader: !!doc.isLeader, city: doc.serviceCity || doc.city || '', createdAt: doc.createdAt || null
    };
  }
  function aggregateOrders(list) {
    let count = 0, validCount = 0, gmvCents = 0, netCCents = 0, chainCents = 0, leaderCents = 0, regionalCents = 0, buyerCents = 0, shareCents = 0;
    for (const o of list) {
      count += 1;
      if (!['refunded', 'reversed'].includes(o.status)) {
        validCount += 1;
        gmvCents += Number(o.payAmountCents) || 0;
        netCCents += Number(o.netCCents) || 0;
      }
      chainCents += Number((o.commissionSnapshot && o.commissionSnapshot.chainTotalCents) || o.chainTotalCents || 0);
      for (const r of ((o.commissionSnapshot && o.commissionSnapshot.roles) || [])) {
        const v = Number(r.amountCents) || 0;
        if (r.type === 'buyer_self') buyerCents += v;
        else if (r.type === 'share') shareCents += v;
        else if (r.type === 'leader_award') leaderCents += v;
        else if (r.type === 'regional_award') regionalCents += v;
      }
    }
    return {
      orders: count, validOrders: validCount, gmvCents, netCCents, gmvYuan: yuan(gmvCents), netCYuan: yuan(netCCents),
      chainCents, chainYuan: yuan(chainCents), buyerCents, buyerYuan: yuan(buyerCents), shareCents, shareYuan: yuan(shareCents),
      leaderCents, leaderYuan: yuan(leaderCents), regionalCents, regionalYuan: yuan(regionalCents)
    };
  }
  function earnedByUser(list, uid) {
    let buyerCents = 0, shareCents = 0, leaderCents = 0, regionalCents = 0, employeeCents = 0, totalCents = 0;
    let ordersWithCommission = 0;
    for (const o of list) {
      const roles = (o.commissionSnapshot && o.commissionSnapshot.roles) || [];
      let touched = false;
      for (const r of roles) {
        if (r.userId !== uid) continue;
        const v = Number(r.amountCents) || 0;
        if (r.type === 'buyer_self') buyerCents += v;
        else if (r.type === 'share') shareCents += v;
        else if (r.type === 'leader_award') leaderCents += v;
        else if (r.type === 'regional_award') regionalCents += v;
        else employeeCents += v;
        totalCents += v; touched = true;
      }
      if (touched) ordersWithCommission += 1;
    }
    return {
      orderCount: ordersWithCommission, buyerCents, shareCents, leaderCents, regionalCents, employeeCents, totalCents,
      buyerYuan: yuan(buyerCents), shareYuan: yuan(shareCents), leaderYuan: yuan(leaderCents), regionalYuan: yuan(regionalCents),
      totalYuan: yuan(totalCents)
    };
  }
  const selfOrders = orders.filter(o => o.buyerId === u.id);
  const promoOrders = orders.filter(o => o.sharerId === u.id && o.buyerId !== u.id);
  const personalEarned = earnedByUser(orders, u.id);

  // 下级：直接邀请 + 团队成员
  const nowRel = Date.now();
  const relations = (await ctx.store.findBy('user_relations', 'inviterId', u.id).catch(() => [])).filter(r => (!r.status || r.status === 'active') && r.inviteeId && r.inviteeId !== u.id && relationExpiresAtOf(r) > nowRel);
  const teams = (await ctx.store.findBy('teams', 'leaderId', u.id).catch(() => [])).filter(t => !t.status || t.status === 'active');
  const teamIds = teams.map(t => t.id);
  const teamMemberIdsSet = new Set();
  for (const tid of teamIds) {
    const members = await ctx.store.findBy('team_members', 'teamId', tid).catch(() => []);
    for (const m of members) if (m.userId && m.userId !== u.id && (!m.status || m.status === 'active')) teamMemberIdsSet.add(m.userId);
  }
  const teamMemberIds = Array.from(teamMemberIdsSet);
  const downlineMap = new Map();
  for (const r of relations) downlineMap.set(r.inviteeId, { userId: r.inviteeId, relation: '邀请下级', relationAt: r.createdAt || r.boundAt || null });
  for (const mid of teamMemberIds) if (!downlineMap.has(mid)) downlineMap.set(mid, { userId: mid, relation: '团队成员', relationAt: null });
  const downlines = [];
  for (const item of Array.from(downlineMap.values())) {
    const doc = await getUser(item.userId);
    if (!doc) continue;
    const b = briefOf(doc);
    const own = orders.filter(o => o.buyerId === doc.id);
    const promo = orders.filter(o => o.sharerId === doc.id && o.buyerId !== doc.id);
    const sum = aggregateOrders(own);
    const earned = earnedByUser(orders, doc.id);
    const lastAt = own.concat(promo).reduce((mx, o) => Math.max(mx, Number(o.createdAt) || 0), 0) || null;
    downlines.push({
      userId: doc.id, nickname: b.nickname, phone: b.phone, phoneMask: b.phoneMask, role: b.role, roleLabel: b.roleLabel,
      level: b.level, isLeader: b.isLeader, city: b.city, relation: item.relation, relationAt: item.relationAt,
      selfOrders: own.length, selfValidOrders: sum.validOrders, selfGmvYuan: sum.gmvYuan, selfNetCYuan: sum.netCYuan,
      promotionOrders: promo.length, promotionGmvYuan: aggregateOrders(promo).gmvYuan,
      earnedBeans: earned.totalCents, earnedYuan: earned.totalYuan,
      buyerBeans: earned.buyerCents, shareBeans: earned.shareCents, leaderBeans: earned.leaderCents, regionalBeans: earned.regionalCents,
      lastOrderAt: lastAt, createdAt: b.createdAt
    });
  }
  downlines.sort((a, b) => (b.selfOrders + b.promotionOrders) - (a.selfOrders + a.promotionOrders) || (b.lastOrderAt || 0) - (a.lastOrderAt || 0));

  // 团长：团队成员 + 个人/团队佣金
  let team = null;
  if (u.isLeader || teams.length) {
    const members = [];
    const memberOrderList = [];
    for (const mid of teamMemberIds) {
      const doc = await getUser(mid);
      if (!doc) continue;
      const b = briefOf(doc);
      const own = orders.filter(o => o.buyerId === mid);
      const promo = orders.filter(o => o.sharerId === mid && o.buyerId !== mid);
      for (const o of own) memberOrderList.push(o);
      const ownSum = aggregateOrders(own);
      const earned = earnedByUser(orders, mid);
      const generated = aggregateOrders(own);
      members.push({
        userId: mid, nickname: b.nickname, phone: b.phone, role: b.roleLabel, level: b.level, isLeader: b.isLeader, city: b.city,
        selfOrders: own.length, selfValidOrders: ownSum.validOrders, selfGmvYuan: ownSum.gmvYuan, selfNetCYuan: ownSum.netCYuan,
        promotionOrders: promo.length, promotionGmvYuan: aggregateOrders(promo).gmvYuan,
        earnedBeans: earned.totalCents, earnedYuan: earned.totalYuan,
        buyerBeans: earned.buyerCents, shareBeans: earned.shareCents,
        generatedBeans: generated.chainCents, generatedYuan: generated.chainYuan,
        lastOrderAt: own.concat(promo).reduce((mx, o) => Math.max(mx, Number(o.createdAt) || 0), 0) || null
      });
    }
    members.sort((a, b) => b.earnedBeans - a.earnedBeans || b.selfOrders - a.selfOrders);
    const teamAgg = aggregateOrders(Array.from(new Map(memberOrderList.map(o => [o.id, o])).values()));
    team = {
      teamIds, teamName: (teams[0] && teams[0].name) || (u.nickname ? u.nickname + '的团队' : '我的团队'),
      memberCount: members.length, members,
      totals: {
        ...teamAgg,
        leaderAwardBeans: personalEarned.leaderCents, leaderAwardYuan: personalEarned.leaderYuan
      }
    };
  }

  // 区域代理：名下城市 + 下游团长 + 区域代理佣金
  let regional = null;
  const agentDocs = (await ctx.store.findBy('region_agents', 'userId', u.id).catch(() => [])).filter(a => a.status === 'active' && (!a.expireAt || Number(a.expireAt) > now));
  const isRegionAgent = u.role === 'region_agent' || agentDocs.length > 0;
  if (isRegionAgent) {
    const cities = Array.from(new Set(agentDocs.map(a => a.cityName).filter(Boolean)));
    const cityKeys = new Set(cities.map(teamReportNormCity).filter(Boolean));
    const agentIds = new Set(agentDocs.map(a => a.id));
    const allLeaders = (await ctx.store.query('users', { where: { isLeader: true }, limit: 1000, offset: 0 }).catch(() => ({ items: [] }))).items || [];
    const downstreamLeaders = [];
    let regionalOrderIds = new Set();
    for (const ld of allLeaders) {
      if (ld.id === u.id) continue;
      if (ld.roleExpireAt && Number(ld.roleExpireAt) <= now) continue;
      const ldCityKey = teamReportNormCity(ld.serviceCity || ld.city);
      const belongs = agentIds.has(ld.regionAgentId) || (ldCityKey && cityKeys.has(ldCityKey));
      if (!belongs) continue;
      const lteams = (await ctx.store.findBy('teams', 'leaderId', ld.id).catch(() => [])).filter(t => !t.status || t.status === 'active');
      const lteamIds = lteams.map(t => t.id);
      const lmemberIds = new Set();
      for (const tid of lteamIds) {
        const ms = await ctx.store.findBy('team_members', 'teamId', tid).catch(() => []);
        for (const m of ms) if (m.userId && m.userId !== ld.id && (!m.status || m.status === 'active')) lmemberIds.add(m.userId);
      }
      const lorders = orders.filter(o => o.leaderId === ld.id || lteamIds.includes(o.teamId) || lmemberIds.has(o.buyerId));
      for (const o of lorders) regionalOrderIds.add(o.id);
      const sum = aggregateOrders(lorders);
      const ldEarned = earnedByUser(lorders, ld.id);
      const regionalOnLeader = lorders.reduce((s, o) => s + roleSumOf(o, u.id, 'regional_award').cents, 0);
      const b = briefOf(ld);
      downstreamLeaders.push({
        userId: ld.id, nickname: b.nickname, phone: b.phone, city: b.city || cities.join('、'), teamName: (lteams[0] && lteams[0].name) || '',
        teamIds: lteamIds, memberCount: lmemberIds.size,
        orders: sum.orders, validOrders: sum.validOrders, gmvYuan: sum.gmvYuan, netCYuan: sum.netCYuan,
        totalCommissionBeans: sum.chainCents, totalCommissionYuan: sum.chainYuan,
        leaderBeans: ldEarned.leaderCents, leaderYuan: ldEarned.leaderYuan,
        regionalBeans: regionalOnLeader, regionalYuan: yuan(regionalOnLeader)
      });
    }
    downstreamLeaders.sort((a, b) => b.totalCommissionBeans - a.totalCommissionBeans);
    const regionalOrders = orders.filter(o => regionalOrderIds.has(o.id));
    const regAgg = aggregateOrders(regionalOrders);
    regional = {
      cities, agentIds: Array.from(agentIds), leaderCount: downstreamLeaders.length, leaders: downstreamLeaders,
      totals: {
        orders: regAgg.orders, validOrders: regAgg.validOrders, gmvYuan: regAgg.gmvYuan, netCYuan: regAgg.netCYuan,
        teamCommissionYuan: regAgg.chainYuan, teamLeaderAwardYuan: regAgg.leaderYuan,
        regionalAwardBeans: personalEarned.regionalCents, regionalAwardYuan: personalEarned.regionalYuan
      }
    };
  }

  // 每笔订单明细（本人 + 下级 + 团队/区域相关）
  const relevantIds = new Set([u.id, ...Array.from(downlineMap.keys()), ...teamMemberIds]);
  for (const ld of (regional ? regional.leaders : [])) { relevantIds.add(ld.userId); for (const mid of ld.teamIds || []) { /* teamId not user */ } }
  const orderRows = [];
  const seenOrders = new Set();
  for (const o of orders) {
    const related = relevantIds.has(o.buyerId) || relevantIds.has(o.sharerId) || o.sharerId === u.id || o.leaderId === u.id || (regional && (o.regionalAgentId === u.id || relevantIds.has(o.leaderId)));
    if (!related || seenOrders.has(o.id)) continue;
    seenOrders.add(o.id);
    const buyer = await getUser(o.buyerId);
    const sharer = await getUser(o.sharerId);
    const leader = await getUser(o.leaderId);
    const agent = await getUser(o.regionalAgentId || (o.commissionSnapshot && o.commissionSnapshot.regionalAgentId));
    const sumAll = orderAllRolesSum(o);
    orderRows.push({
      id: o.id, orderNo: o.orderNo || o.id, productTitle: o.productTitle || '', platform: o.platform || '',
      status: o.status, statusLabel: ORDER_STATUS_LABEL_ADMIN[o.status] || o.status,
      payYuan: yuan(o.payAmountCents), netCYuan: yuan(o.netCCents), createdAt: o.createdAt,
      buyerId: o.buyerId || '', buyerNickname: buyer ? buyer.nickname || '' : '', buyerPhone: buyer ? (adminFullPhone(ctx, buyer) || buyer.phoneMask || '') : '',
      sharerId: o.sharerId || '', sharerNickname: sharer ? sharer.nickname || '' : '',
      leaderId: o.leaderId || '', leaderNickname: leader ? leader.nickname || '' : '',
      regionalAgentId: o.regionalAgentId || (o.commissionSnapshot && o.commissionSnapshot.regionalAgentId) || '',
      regionalAgentNickname: agent ? agent.nickname || '' : '',
      buyerSelfCents: roleSumOf(o, null, 'buyer_self').cents,
      shareCents: roleSumOf(o, null, 'share').cents,
      leaderCents: roleSumOf(o, null, 'leader_award').cents,
      regionalCents: roleSumOf(o, null, 'regional_award').cents,
      chainCents: sumAll.cents,
      buyerSelfYuan: yuan(roleSumOf(o, null, 'buyer_self').cents),
      shareYuan: yuan(roleSumOf(o, null, 'share').cents),
      leaderYuan: yuan(roleSumOf(o, null, 'leader_award').cents),
      regionalYuan: yuan(roleSumOf(o, null, 'regional_award').cents),
      chainYuan: yuan(sumAll.cents)
    });
    if (orderRows.length >= 200) break;
  }
  return {
    generatedAt: now,
    range: { start, end, startText: new Date(start).toISOString().slice(0, 10), endText: new Date(end).toISOString().slice(0, 10) },
    user: { ...briefOf(u), isRegionAgent, teamIds },
    personal: {
      selfOrders: selfOrders.length, selfValidOrders: aggregateOrders(selfOrders).validOrders,
      selfGmvYuan: aggregateOrders(selfOrders).gmvYuan, selfNetCYuan: aggregateOrders(selfOrders).netCYuan,
      promotionOrders: promoOrders.length, promotionGmvYuan: aggregateOrders(promoOrders).gmvYuan,
      earned: personalEarned
    },
    downlines, orders: orderRows, team, regional
  };
}

/* ================= 数据分析：多维经营洞察 ================= */
async function reportInsights(ctx, query = {}) {
  const days = Math.min(90, Math.max(1, Number(query.days) || 7));
  const build = async () => {
    const now = Date.now();
    const start = startOfDayMs(now - (days - 1) * 86400000);
    const end = endOfDayMs(now) + 1;
    const [orderRes, newUsersAgg] = await Promise.all([
      ctx.store.query('orders', { range: { createdAt: { gte: start, lt: end } }, orderBy: 'createdAt', orderDir: 'desc', limit: 6000, offset: 0 }),
      ctx.store.aggregate('users', { range: { createdAt: { gte: start, lt: end } } })
    ]);
    const orders = orderRes.items || [];
    const REFUND = ['refunded', 'reversed'];
    const valid = orders.filter(o => !REFUND.includes(o.status));
    let gmvCents = 0, netCCents = 0, chainCents = 0;
    const hourly = Array.from({ length: 24 }, (_, h) => ({ hour: h, orders: 0, gmvCents: 0 }));
    const statusMap = new Map();
    const platMap = new Map();
    const prodMap = new Map();
    const buyerCount = new Map();
    const roleTotals = { buyer_self: 0, share: 0, leader_award: 0, regional_award: 0, employee_order: 0, employee_expand: 0 };
    for (const o of orders) {
      const st = o.status || 'unknown';
      statusMap.set(st, (statusMap.get(st) || 0) + 1);
      const isRefund = REFUND.includes(o.status);
      if (!isRefund) {
        const pay = Number(o.payAmountCents) || 0;
        gmvCents += pay;
        netCCents += Number(o.netCCents) || 0;
        const d = new Date(Number(o.createdAt || now) + 8 * 3600000);
        const h = d.getUTCHours();
        if (h >= 0 && h < 24) { hourly[h].orders += 1; hourly[h].gmvCents += pay; }
        const pKey = o.platform || '未标注平台';
        const pm = platMap.get(pKey) || { key: pKey, orders: 0, gmvCents: 0, netCCents: 0 };
        pm.orders += 1; pm.gmvCents += pay; pm.netCCents += Number(o.netCCents) || 0; platMap.set(pKey, pm);
        const prKey = o.productId || o.productTitle || '未知商品';
        const prm = prodMap.get(prKey) || { key: prKey, title: o.productTitle || prKey, platform: o.platform || '', orders: 0, gmvCents: 0, netCCents: 0 };
        prm.orders += 1; prm.gmvCents += pay; prm.netCCents += Number(o.netCCents) || 0; prodMap.set(prKey, prm);
        if (o.buyerId) buyerCount.set(o.buyerId, (buyerCount.get(o.buyerId) || 0) + 1);
      }
      chainCents += Number((o.commissionSnapshot && o.commissionSnapshot.chainTotalCents) || o.chainTotalCents || 0);
      for (const r of ((o.commissionSnapshot && o.commissionSnapshot.roles) || [])) {
        if (roleTotals[r.type] !== undefined) roleTotals[r.type] += Number(r.beans || 0) || 0;
      }
    }
    const refundCount = orders.filter(o => REFUND.includes(o.status)).length;
    const creditedCount = orders.filter(o => o.status === 'credited').length;
    const uniqueBuyers = buyerCount.size;
    const repeatBuyers = Array.from(buyerCount.values()).filter(n => n >= 2).length;
    const platforms = Array.from(platMap.values()).map(p => ({ ...p, gmvYuan: yuan(p.gmvCents), netCYuan: yuan(p.netCCents) })).sort((a, b) => b.gmvCents - a.gmvCents);
    const topProducts = Array.from(prodMap.values()).map(p => ({ ...p, gmvYuan: yuan(p.gmvCents), netCYuan: yuan(p.netCCents) })).sort((a, b) => b.gmvCents - a.gmvCents).slice(0, 10);
    const commissionRoles = Object.keys(roleTotals).map(k => ({ key: k, label: REPORT_ROLE_LABEL[k] || k, beans: roleTotals[k], yuan: yuan(roleTotals[k]) }));
    return {
      days, generatedAt: now,
      summary: {
        orders: orders.length, validOrders: valid.length, refundedOrders: refundCount, creditedOrders: creditedCount,
        gmvYuan: yuan(gmvCents), netCYuan: yuan(netCCents), chainYuan: yuan(chainCents),
        avgOrderValueYuan: valid.length ? yuan(Math.round(gmvCents / valid.length)) : '0.00',
        avgNetCYuan: valid.length ? yuan(Math.round(netCCents / valid.length)) : '0.00',
        commissionRateBps: gmvCents > 0 ? Math.round(chainCents / gmvCents * 10000) : 0,
        refundRateBps: orders.length ? Math.round(refundCount / orders.length * 10000) : 0,
        creditedRateBps: orders.length ? Math.round(creditedCount / orders.length * 10000) : 0,
        uniqueBuyers, repeatBuyers,
        repeatRateBps: uniqueBuyers ? Math.round(repeatBuyers / uniqueBuyers * 10000) : 0,
        ordersPerBuyer: uniqueBuyers ? Number((valid.length / uniqueBuyers).toFixed(2)) : 0,
        newUsers: newUsersAgg.count || 0
      },
      hourly: hourly.map(h => ({ hour: h.hour, orders: h.orders, gmvYuan: yuan(h.gmvCents) })),
      statusDist: Array.from(statusMap.entries()).map(([status, count]) => ({ status, label: ORDER_STATUS_LABEL_ADMIN[status] || status, count })).sort((a, b) => b.count - a.count),
      platforms, topProducts, commissionRoles
    };
  };
  if (ctx.cache) return ctx.cache.getOrSet(`admin:report:insights:${days}`, 30000, build);
  return build();
}

module.exports = {
  getSearchConfig, updateSearchConfig, DEFAULT_SEARCH_CONFIG,
  channelView, listChannels, createChannelDef, saveChannel, testChannelEndpoint, listChannelTests,
  listSlots, upsertSlot, deleteSlot, listSupply, updateSupply, listSyncTasks, triggerSync,
  adminListUsers, adminUserDetail, adminSetUserRisk, adminUserCityMap, adminUserTeamReport, reportInsights,
  createTicket, listUserTickets, getTicket, replyTicket, adminListTickets,
  updateRiskRules, listRiskEvents, handleRiskEvent,
  listDeadLetters, retryDeadLetter, resolveDeadLetter, listAlerts, resolveAlert,
  runReconciliation, listReconciliations, resolveReconciliation,
  getSystemAdmin, updateSystemParams, updateWithdrawRules, listAdminUsers, createAdminUser, updateAdminUser,
  listAuditLogs, dashboard, reportOverview, reportByChannelOrProduct, reportRealtimeCommission, reportChannelProfit, reportPromoters, reportFinance, exportCsv
};
