'use strict';

/**
 * 渠道活动（CPS 政策）与渠道变动巡检 / 风险修复服务。
 *
 * 两大能力：
 * 1) 各平台 CPS 活动/奖励政策台账：管理端维护（如「美团外卖满 100 单每单额外奖励 0.5 元」），
 *    支持渠道筛选、生效状态自动计算、到期自动关闭、人工核实与复盘。
 * 2) 定时巡检每个渠道：适配器规格指纹变更、上游响应结构变更、配置缺失、测通过期/失败、
 *    订单同步超时/失败、死信积压、活动到期未下架、活动长期未核实；对过期活动等低风险项自动修复，
 *    其余生成变更记录 + 告警并计算 SLA 到期时间（repairSlaMinutes），恢复后自动闭环并统计修复时长。
 */
const crypto = require('node:crypto');
const { newId, badRequest, notFound } = require('../util');
const { audit } = require('./config');
const { CHANNEL_DEFS, resolveChannelDef } = require('../domain/channels');
const channelSync = require('../integrations/channelSync');
const { getAdapter, resolveEndpoint } = require('../integrations/channelAdapters');
const { decryptField } = require('../security/crypto');

const DEFAULT_WATCH_CONFIG = Object.freeze({
  enabled: true,
  checkIntervalMinutes: 10,
  syncStaleMinutes: 60,
  testStaleHours: 24,
  campaignVerifyHours: 24,
  repairSlaMinutes: 30,
  probeResponse: true,
  autoFixEnabled: true
});

const CAMPAIGN_STATUSES = ['active', 'upcoming', 'paused', 'ended', 'draft'];
const CAMPAIGN_TYPES = ['bonus', 'commission_boost', 'subsidy', 'coupon', 'policy', 'other'];

function clampInt(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}
function boolOr(v, fallback) {
  if (v === undefined || v === null || v === '') return fallback;
  if (typeof v === 'boolean') return v;
  return /^(1|true|yes|on)$/i.test(String(v));
}
function normalizeWatchConfig(input = {}) {
  return {
    enabled: boolOr(input.enabled, DEFAULT_WATCH_CONFIG.enabled),
    checkIntervalMinutes: clampInt(input.checkIntervalMinutes, 1, 1440, DEFAULT_WATCH_CONFIG.checkIntervalMinutes),
    syncStaleMinutes: clampInt(input.syncStaleMinutes, 5, 1440, DEFAULT_WATCH_CONFIG.syncStaleMinutes),
    testStaleHours: clampInt(input.testStaleHours, 1, 720, DEFAULT_WATCH_CONFIG.testStaleHours),
    campaignVerifyHours: clampInt(input.campaignVerifyHours, 1, 720, DEFAULT_WATCH_CONFIG.campaignVerifyHours),
    repairSlaMinutes: clampInt(input.repairSlaMinutes, 1, 1440, DEFAULT_WATCH_CONFIG.repairSlaMinutes),
    probeResponse: boolOr(input.probeResponse, DEFAULT_WATCH_CONFIG.probeResponse),
    autoFixEnabled: boolOr(input.autoFixEnabled, DEFAULT_WATCH_CONFIG.autoFixEnabled)
  };
}

async function getWatchConfig(storeOrTx) {
  const doc = await storeOrTx.get('system_params', 'channel_watch');
  if (!doc) return { ...DEFAULT_WATCH_CONFIG };
  return normalizeWatchConfig({ ...DEFAULT_WATCH_CONFIG, ...(doc.value || {}) });
}

async function getWatchConfigForAdmin(ctx) {
  return { config: await getWatchConfig(ctx.store), defaults: { ...DEFAULT_WATCH_CONFIG } };
}

async function updateWatchConfig(ctx, actor, input, meta = {}) {
  return ctx.store.transaction(async (tx) => {
    const prev = await getWatchConfig(tx);
    const next = normalizeWatchConfig({ ...prev, ...(input || {}) });
    const existing = await tx.get('system_params', 'channel_watch');
    const doc = { key: 'channel_watch', value: next, updatedBy: actor.id, updatedAt: Date.now() };
    if (existing) await tx.update('system_params', 'channel_watch', doc, { expectedVersion: existing._v });
    else await tx.insert('system_params', 'channel_watch', { ...doc, createdAt: Date.now() });
    await audit(tx, { action: 'channel_watch_config_update', module: 'channels', actor, target: 'channel_watch', detail: next, ip: meta.ip, requestId: meta.requestId });
    return { config: next };
  });
}

/* ================= 渠道活动 / CPS 政策 ================= */
function computeCampaignStatus(c, now = Date.now()) {
  if (c.status === 'draft' || c.status === 'paused') return c.status;
  if (c.endAt && c.endAt <= now) return 'ended';
  if (c.startAt && c.startAt > now && c.status === 'active') return 'upcoming';
  return c.status === 'ended' ? 'ended' : 'active';
}

function campaignView(c, now = Date.now()) {
  const effectiveStatus = computeCampaignStatus(c, now);
  const daysLeft = c.endAt ? Math.ceil((c.endAt - now) / 86400000) : null;
  return {
    ...c,
    effectiveStatus,
    daysLeft,
    bonusPerOrderYuan: c.bonusPerOrderCents ? Number(c.bonusPerOrderCents) / 100 : 0,
    bonusCapYuan: c.bonusCapCents ? Number(c.bonusCapCents) / 100 : 0,
    summary: c.thresholdOrders && c.bonusPerOrderCents
      ? `满 ${c.thresholdOrders} 单，每单额外 +¥${(c.bonusPerOrderCents / 100).toFixed(2)}`
      : (c.ruleText || '')
  };
}

function validateCampaignInput(input = {}, partial = false) {
  const out = {};
  if (input.channelKey !== undefined || !partial) {
    const key = String(input.channelKey || '').trim().toLowerCase();
    if (!/^[a-z][a-z0-9_]{1,30}$/.test(key)) throw badRequest('请选择有效的渠道');
    out.channelKey = key;
  }
  if (input.title !== undefined || !partial) {
    const title = String(input.title || '').trim();
    if (!title || title.length > 120) throw badRequest('活动名称不能为空且不超过 120 字');
    out.title = title;
  }
  if (input.ruleText !== undefined || !partial) {
    const ruleText = String(input.ruleText || '').trim();
    if (!ruleText) throw badRequest('活动规则说明不能为空');
    out.ruleText = ruleText.slice(0, 800);
  }
  if (input.type !== undefined || !partial) {
    const type = String(input.type || 'bonus');
    if (!CAMPAIGN_TYPES.includes(type)) throw badRequest('活动类型不合法');
    out.type = type;
  }
  if (input.status !== undefined || !partial) {
    const status = String(input.status || 'active');
    if (!CAMPAIGN_STATUSES.includes(status)) throw badRequest('活动状态不合法');
    out.status = status;
  }
  const numFields = [['thresholdOrders', 0, 1000000], ['bonusPerOrderCents', 0, 10000000], ['bonusCapCents', 0, 1000000000]];
  for (const [field, min, max] of numFields) {
    if (input[field] !== undefined) {
      if (input[field] === '' || input[field] === null) { out[field] = null; continue; }
      const n = Number(input[field]);
      if (!Number.isFinite(n) || n < min || n > max) throw badRequest(`${field} 不合法`);
      out[field] = Math.round(n);
    } else if (!partial) {
      out[field] = null;
    }
  }
  const dateFields = ['startAt', 'endAt'];
  for (const field of dateFields) {
    if (input[field] !== undefined) {
      if (input[field] === '' || input[field] === null) { out[field] = null; continue; }
      const n = typeof input[field] === 'number' ? input[field] : Date.parse(String(input[field]));
      if (!Number.isFinite(n)) throw badRequest(`${field} 时间格式不合法`);
      out[field] = n;
    } else if (!partial) {
      out[field] = null;
    }
  }
  if (input.docUrl !== undefined || !partial) out.docUrl = String(input.docUrl || '').trim().slice(0, 300);
  if (input.note !== undefined || !partial) out.note = String(input.note || '').trim().slice(0, 300);
  if (input.source !== undefined || !partial) {
    const source = String(input.source || 'manual');
    out.source = ['manual', 'upstream', 'official_site'].includes(source) ? source : 'manual';
  }
  return out;
}

async function listCampaigns(ctx, query = {}) {
  const now = Date.now();
  const where = {};
  if (query.channelKey) where.channelKey = String(query.channelKey).slice(0, 32);
  if (query.status) where.status = String(query.status).slice(0, 20);
  const all = await ctx.store.list('channel_campaigns');
  const keyword = String(query.keyword || '').trim().toLowerCase();
  const items = all
    .filter((c) => (!where.channelKey || c.channelKey === where.channelKey))
    .map((c) => campaignView(c, now))
    .filter((c) => {
      if (query.status && c.effectiveStatus !== query.status) return false;
      if (keyword && !(`${c.title} ${c.ruleText} ${c.channelKey} ${c.note || ''}`.toLowerCase().includes(keyword))) return false;
      return true;
    })
    .sort((a, b) => {
      const order = { active: 0, upcoming: 1, paused: 2, draft: 3, ended: 4 };
      const d = (order[a.effectiveStatus] ?? 9) - (order[b.effectiveStatus] ?? 9);
      if (d !== 0) return d;
      return (a.endAt || 9999999999999) - (b.endAt || 9999999999999);
    });
  const summary = {
    total: items.length,
    active: items.filter((c) => c.effectiveStatus === 'active').length,
    upcoming: items.filter((c) => c.effectiveStatus === 'upcoming').length,
    ended: items.filter((c) => c.effectiveStatus === 'ended').length,
    expiringSoon: items.filter((c) => c.effectiveStatus === 'active' && c.endAt && c.endAt - now <= 7 * 86400000).length
  };
  return { items, total: items.length, summary, checkedAt: now };
}

async function createCampaign(ctx, actor, input, meta = {}) {
  const data = validateCampaignInput(input || {}, false);
  const def = await resolveChannelDef(ctx.store, data.channelKey);
  if (!def) throw badRequest('渠道不存在，请先创建渠道');
  if (data.startAt && data.endAt && data.endAt <= data.startAt) throw badRequest('结束时间必须晚于开始时间');
  return ctx.store.transaction(async (tx) => {
    const now = Date.now();
    const id = newId('camp');
    const doc = { id, ...data, verifiedAt: null, verifiedBy: null, createdBy: actor.id, createdAt: now, updatedAt: now };
    await tx.insert('channel_campaigns', id, doc);
    await audit(tx, { action: 'channel_campaign_create', module: 'channels', actor, target: id, detail: { channelKey: doc.channelKey, title: doc.title, bonusPerOrderCents: doc.bonusPerOrderCents }, ip: meta.ip, requestId: meta.requestId });
    return campaignView(doc, now);
  });
}

async function updateCampaign(ctx, actor, id, input, meta = {}) {
  return ctx.store.transaction(async (tx) => {
    const doc = await tx.get('channel_campaigns', id);
    if (!doc) throw notFound('渠道活动不存在');
    const patch = validateCampaignInput(input || {}, true);
    if (patch.channelKey) {
      const def = await resolveChannelDef(tx, patch.channelKey);
      if (!def) throw badRequest('渠道不存在');
    }
    const next = { ...doc, ...patch };
    if (next.startAt && next.endAt && next.endAt <= next.startAt) throw badRequest('结束时间必须晚于开始时间');
    const now = Date.now();
    const saved = await tx.update('channel_campaigns', id, { ...patch, updatedAt: now }, { expectedVersion: doc._v });
    await audit(tx, { action: 'channel_campaign_update', module: 'channels', actor, target: id, detail: { fields: Object.keys(patch) }, ip: meta.ip, requestId: meta.requestId });
    return campaignView(saved || next, now);
  });
}

async function deleteCampaign(ctx, actor, id, meta = {}) {
  return ctx.store.transaction(async (tx) => {
    const doc = await tx.get('channel_campaigns', id);
    if (!doc) throw notFound('渠道活动不存在');
    await tx.remove('channel_campaigns', id);
    await audit(tx, { action: 'channel_campaign_delete', module: 'channels', actor, target: id, detail: { channelKey: doc.channelKey, title: doc.title }, ip: meta.ip, requestId: meta.requestId });
    return { ok: true };
  });
}

async function verifyCampaign(ctx, actor, id, meta = {}) {
  return ctx.store.transaction(async (tx) => {
    const doc = await tx.get('channel_campaigns', id);
    if (!doc) throw notFound('渠道活动不存在');
    const now = Date.now();
    const saved = await tx.update('channel_campaigns', id, { verifiedAt: now, verifiedBy: actor.id, updatedAt: now }, { expectedVersion: doc._v });
    await audit(tx, { action: 'channel_campaign_verify', module: 'channels', actor, target: id, detail: { channelKey: doc.channelKey }, ip: meta.ip, requestId: meta.requestId });
    return campaignView(saved, now);
  });
}

/* ================= 渠道变动巡检 / 风险修复 ================= */
const SEVERITY_LEVEL = { critical: 'error', high: 'error', warn: 'warn', info: 'info' };

function stableHash(obj) {
  return crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex').slice(0, 32);
}

function specFingerprint(def, channel, ctx) {
  const key = (def && def.key) || channel.key;
  const cap = channelSync.describeChannel(def || { key, name: channel.name }, channel, ctx.config);
  const adapter = getAdapter(key);
  return stableHash({
    mode: cap.mode, pull: cap.pull, kind: cap.kind || null,
    requiredFields: cap.requiredFields || [],
    endpoint: cap.endpoint || '',
    statusLabels: (adapter && adapter.statusLabels) || null,
    amountUnit: (adapter && adapter.amountUnit) || null
  });
}

function configFingerprint(channel, fieldKey) {
  const raw = (channel && channel.config) || {};
  const parts = [];
  for (const k of Object.keys(raw).sort()) {
    const v = raw[k];
    if (v === undefined || v === null || v === '') continue;
    if (typeof v === 'string' && (v.startsWith('v1:') || v.startsWith('enc:'))) {
      let plain = '';
      try { plain = decryptField(v, fieldKey); } catch { plain = 'decrypt_failed'; }
      parts.push(`${k}:${crypto.createHash('sha256').update(String(plain)).digest('hex').slice(0, 12)}`);
    } else {
      parts.push(`${k}:${String(v)}`);
    }
  }
  return stableHash(parts);
}

function responseShape(raw, items) {
  const topKeys = raw && typeof raw === 'object' ? Object.keys(raw).sort() : [];
  const respKey = topKeys.find((k) => k.endsWith('_response')) || '';
  const respObj = respKey && raw[respKey] && typeof raw[respKey] === 'object' ? raw[respKey] : null;
  const respKeys = respObj ? Object.keys(respObj).sort() : [];
  const item = items && items[0];
  const itemKeys = item && typeof item === 'object' ? Object.keys(item).sort() : [];
  return { topKeys, respKey, respKeys, itemKeys };
}

async function upsertOpenAlert(ctx, { channelKey, type, severity, title, detail, slaDueAt, now }) {
  const refId = `watch:${channelKey}:${type}`;
  return ctx.store.transaction(async (tx) => {
    const list = await tx.list('alerts', (a) => a.refId === refId && a.status === 'open');
    const level = SEVERITY_LEVEL[severity] || 'warn';
    if (list.length) {
      const a = list[0];
      await tx.update('alerts', a.id, { level, title, detail: String(detail || '').slice(0, 500), slaDueAt, updatedAt: now }, { expectedVersion: a._v });
      return a.id;
    }
    const id = newId('alt');
    await tx.insert('alerts', id, { level, title, detail: String(detail || '').slice(0, 500), refId, channelKey, riskType: type, status: 'open', slaDueAt, createdAt: now, updatedAt: now });
    return id;
  });
}

async function resolveOpenAlert(ctx, channelKey, type, now) {
  const refId = `watch:${channelKey}:${type}`;
  await ctx.store.transaction(async (tx) => {
    const list = await tx.list('alerts', (a) => a.refId === refId && a.status === 'open');
    for (const a of list) {
      await tx.update('alerts', a.id, { status: 'resolved', resolvedBy: 'channel_watch', resolvedAt: now, updatedAt: now }, { expectedVersion: a._v });
    }
  });
}

async function probeChannel(ctx, channel, def, cfg, adapter, opts, now) {
  if (!ctx.config.liveChannelCalls || !cfg.probeResponse) return { probed: false, reason: 'live_or_probe_disabled' };
  if (!adapter) return { probed: false, reason: 'no_adapter' };
  const plain = channelSync.plainChannelConfig(ctx, channel);
  const missing = (adapter.requiredFields || []).filter((f) => !(plain[f] || plain[f] === 0));
  if (missing.length) return { probed: false, reason: 'missing_config' };
  const endpoint = resolveEndpoint(adapter, plain);
  try {
    const res = await adapter.fetchOrders.call(adapter, {
      config: plain, channel, startMs: now - 3600000, endMs: now, page: 1, pageSize: 1,
      endpoint, fetchImpl: opts.fetchImpl, timeoutMs: opts.timeoutMs || 10000
    });
    return { probed: true, ok: true, shape: responseShape(res.raw, res.items), itemCount: (res.items || []).length };
  } catch (e) {
    return { probed: true, ok: false, error: String((e && e.message) || e).slice(0, 200) };
  }
}

/**
 * 执行一次全渠道巡检。
 * @param {object} ctx
 * @param {object} opts { fetchImpl, timeoutMs, nowMs, config }
 */
async function runChannelWatch(ctx, opts = {}) {
  const now = opts.nowMs || Date.now();
  const cfg = normalizeWatchConfig({ ...(await getWatchConfig(ctx.store)), ...(opts.config || {}) });
  const [channels, customDefs, campaigns, states, deadLetters] = await Promise.all([
    ctx.store.list('channels'),
    ctx.store.list('channel_defs'),
    ctx.store.list('channel_campaigns'),
    ctx.store.list('channel_watch_states'),
    ctx.store.list('dead_letters', (d) => d.status === 'pending')
  ]);
  const defsMap = new Map([...CHANNEL_DEFS, ...customDefs].map((d) => [d.key, d]));
  const stateMap = new Map(states.map((s) => [s.id, s]));
  const slaDueFor = () => now + cfg.repairSlaMinutes * 60000;

  const changes = [];
  const autoFixed = [];
  const issuesSummary = [];
  const statesToWrite = [];

  // 1) 渠道级巡检
  for (const ch of channels) {
    const key = ch.key;
    const def = defsMap.get(key) || { key, name: ch.name || key, configFields: [], secretFields: [] };
    const prev = stateMap.get(key) || { id: key, openIssues: {} };
    const openIssues = { ...(prev.openIssues || {}) };
    const detected = [];
    const cap = channelSync.describeChannel(def, ch, ctx.config);
    const adapter = getAdapter(key);
    const fp = specFingerprint(def, ch, ctx);
    const cfgFp = configFingerprint(ch, ctx.config.fieldKey);
    const lastSyncRun = (await ctx.store.query('job_runs', { where: { type: 'channel_sync', channelKey: key }, orderBy: 'createdAt', orderDir: 'desc', limit: 1, offset: 0 })).items[0] || null;

    // 1.1 适配器规格变更检测（代码升级 / 接口参数变化）：与基线指纹比较，人工核实后点击“已处理”更新基线
    const specBaseline = prev.specBaselineFingerprint || prev.specFingerprint || fp;
    if ((prev.specBaselineFingerprint || prev.specFingerprint) && (prev.specBaselineFingerprint || prev.specFingerprint) !== fp) {
      detected.push({ type: 'adapter_spec_changed', severity: 'high', title: `${ch.name || key} 渠道适配器规格发生变动`, detail: '检测到渠道适配规则（接口地址/签名/状态映射/凭证字段）与基线不一致，请核对适配器与官方文档，确认无误后点击“已处理”' });
    }
    if (prev.configFingerprint && prev.configFingerprint !== cfgFp) {
      // 配置变更记录型事件（不产生持续告警，仅留痕）
      const chg = {
        id: newId('chg'), channelKey: key, type: 'config_changed', severity: 'info',
        title: `${ch.name || key} 渠道配置发生变更`,
        detail: '渠道密钥或关键配置已更新，建议重新测通并观察下次订单同步结果',
        status: 'resolved', autoFixed: false, detectedAt: now, resolvedAt: now, fixedAt: now, repairMinutes: 0, withinSla: true
      };
      await ctx.store.insert('channel_changes', chg.id, chg);
      changes.push(chg);
    }

    // 1.2 配置完整性与测通状态
    if (cap.pull && cap.missingFields && cap.missingFields.length) {
      const severity = ch.status === 'connected' ? 'high' : 'warn';
      detected.push({ type: 'missing_config', severity, title: `${ch.name || key} 缺少关键配置`, detail: `缺少字段：${cap.missingFields.join('、')}，无法完成拉单/测通` });
    }
    if (ch.status === 'connected') {
      if (ch.lastTestAt && ch.lastTestOk === false && (now - ch.lastTestAt) < cfg.testStaleHours * 3600000) {
        detected.push({ type: 'test_failed', severity: 'high', title: `${ch.name || key} 最近测通失败`, detail: `测通时间 ${new Date(ch.lastTestAt).toISOString()}，请检查密钥/接口权限后重新测通` });
      } else if (!ch.lastTestAt || (now - ch.lastTestAt) > cfg.testStaleHours * 3600000) {
        detected.push({ type: 'test_stale', severity: 'warn', title: `${ch.name || key} 测通已过期`, detail: `超过 ${cfg.testStaleHours} 小时未完成渠道测通，建议重新测通确认接口可用` });
      }
    }

    // 1.3 订单同步状态（真实联调开启时检查超时/失败）
    if (ctx.config.liveChannelCalls && ch.status === 'connected' && cap.pull) {
      if (!ch.lastSyncAt || (now - ch.lastSyncAt) > cfg.syncStaleMinutes * 60000) {
        detected.push({ type: 'sync_stale', severity: 'high', title: `${ch.name || key} 订单同步超时`, detail: `超过 ${cfg.syncStaleMinutes} 分钟未成功同步订单，请立即在渠道管理手动同步或检查定时任务` });
      }
      if (lastSyncRun && lastSyncRun.status === 'error') {
        detected.push({ type: 'sync_failed', severity: 'high', title: `${ch.name || key} 最近订单同步失败`, detail: String(lastSyncRun.note || '上次同步任务失败').slice(0, 200) });
      }
    }

    // 1.4 死信积压
    const dlCount = deadLetters.filter((d) => (d.channelKey === key) || (d.queue === 'jutuike_order_sync' && key === 'jutuike')).length;
    if (dlCount > 0) {
      detected.push({ type: 'dead_letters_pending', severity: 'warn', title: `${ch.name || key} 存在待处理死信 ${dlCount} 条`, detail: '存在未归因/同步失败订单，请在异常队列中核对处理' });
    }

    // 1.5 活动政策：过期自动下架 / 长期未核实风险
    for (const c of campaigns.filter((x) => x.channelKey === key)) {
      if (c.status === 'active' && c.endAt && c.endAt <= now) {
        if (cfg.autoFixEnabled) {
          await ctx.store.transaction(async (tx) => {
            const fresh = await tx.get('channel_campaigns', c.id);
            if (fresh && fresh.status === 'active') await tx.update('channel_campaigns', c.id, { status: 'ended', updatedAt: now }, { expectedVersion: fresh._v });
          });
          const chg = {
            id: newId('chg'), channelKey: key, type: 'campaign_expired', severity: 'info',
            title: `活动已到期自动下架：${c.title}`,
            detail: `活动结束时间 ${new Date(c.endAt).toISOString()}，系统已自动将状态置为 ended，避免继续按过期奖励口径展示`,
            status: 'auto_fixed', autoFixed: true, detectedAt: now, fixedAt: now, slaDueAt: slaDueFor(), repairMinutes: 0, withinSla: true
          };
          await ctx.store.insert('channel_changes', chg.id, chg);
          changes.push(chg);
          autoFixed.push(chg);
        } else {
          detected.push({ type: 'campaign_expired', severity: 'warn', title: `${ch.name || key} 活动已过期未下架：${c.title}`, detail: '自动修复已关闭，请人工将活动状态改为 ended' });
        }
      } else if (c.status === 'active' && (!c.verifiedAt || (now - c.verifiedAt) > cfg.campaignVerifyHours * 3600000)) {
        detected.push({ type: 'campaign_unverified', severity: 'warn', title: `${ch.name || key} 活动政策待核实：${c.title}`, detail: `超过 ${cfg.campaignVerifyHours} 小时未核实活动是否仍有效，请在渠道管理中核对官方活动页并点击“核实”` });
      }
    }

    // 1.6 上游响应结构探测（真实联调开启 + 直连适配器）
    let probe = { probed: false, reason: 'not_run' };
    if (ctx.config.liveChannelCalls && adapter && cfg.probeResponse && ch.status === 'connected') {
      probe = await probeChannel(ctx, ch, def, cfg, adapter, opts, now);
      if (probe.probed && !probe.ok) {
        detected.push({ type: 'upstream_probe_failed', severity: 'high', title: `${ch.name || key} 上游订单接口探测失败`, detail: probe.error || '上游请求失败' });
      } else if (probe.probed && probe.ok) {
        const prevShape = prev.probeBaselineShape || prev.probeShape || null;
        if (prevShape) {
          const prevKeys = prevShape.itemKeys || [];
          const curKeys = probe.shape.itemKeys || [];
          const itemShapeChanged = curKeys.length > 0 && prevKeys.length > 0 && stableHash(curKeys) !== stableHash(prevKeys);
          const topChanged = stableHash(probe.shape.topKeys) !== stableHash(prevShape.topKeys || []) || (probe.shape.respKey || '') !== (prevShape.respKey || '');
          if (itemShapeChanged || topChanged) {
            detected.push({
              type: 'upstream_response_changed', severity: 'high',
              title: `${ch.name || key} 上游订单接口字段结构发生变动`,
              detail: `返回字段变化：原订单字段 [${(prevKeys || []).join(',')}]，现订单字段 [${(curKeys || []).join(',')}]；请核对适配器映射并尽快修复`
            });
          }
        }
      }
    }

    // 1.7 处理问题：新增/更新 open issue，或恢复后自动闭环
    for (const item of detected) {
      const existing = openIssues[item.type];
      if (existing) {
        const fresh = await ctx.store.get('channel_changes', existing.changeId);
        if (fresh) {
          await ctx.store.update('channel_changes', fresh.id, {
            title: item.title, detail: item.detail, severity: item.severity, lastSeenAt: now
          }, { expectedVersion: fresh._v });
        }
        const alertId = await upsertOpenAlert(ctx, { channelKey: key, type: item.type, severity: item.severity, title: item.title, detail: item.detail, slaDueAt: existing.slaDueAt, now });
        openIssues[item.type] = { ...existing, severity: item.severity, alertId };
        issuesSummary.push({ channelKey: key, type: item.type, severity: item.severity, title: item.title, changeId: existing.changeId, slaDueAt: existing.slaDueAt });
      } else {
        const slaDueAt = slaDueFor();
        const chg = {
          id: newId('chg'), channelKey: key, type: item.type, severity: item.severity,
          title: item.title, detail: item.detail, status: 'open', autoFixed: false,
          detectedAt: now, lastSeenAt: now, slaDueAt
        };
        await ctx.store.insert('channel_changes', chg.id, chg);
        const alertId = await upsertOpenAlert(ctx, { channelKey: key, type: item.type, severity: item.severity, title: item.title, detail: item.detail, slaDueAt, now });
        changes.push(chg);
        openIssues[item.type] = { changeId: chg.id, alertId, severity: item.severity, detectedAt: now, slaDueAt };
        issuesSummary.push({ channelKey: key, type: item.type, severity: item.severity, title: item.title, changeId: chg.id, slaDueAt });
      }
    }
    // 恢复的问题自动闭环（如重新测通通过、同步恢复、活动核实完成）
    const detectedTypes = new Set(detected.map((d) => d.type));
    for (const type of Object.keys(openIssues)) {
      if (detectedTypes.has(type)) continue;
      const rec = openIssues[type];
      const chg = await ctx.store.get('channel_changes', rec.changeId);
      const repairMinutes = Math.max(0, Math.round((now - (rec.detectedAt || now)) / 60000));
      if (chg && chg.status === 'open') {
        const withinSla = now <= (rec.slaDueAt || now);
        await ctx.store.update('channel_changes', chg.id, {
          status: 'resolved', resolvedAt: now, fixedAt: now, repairMinutes, withinSla
        }, { expectedVersion: chg._v });
      }
      await resolveOpenAlert(ctx, key, type, now);
      delete openIssues[type];
    }

    const severityRank = { critical: 4, high: 3, warn: 2, info: 1 };
    let maxSev = null;
    for (const rec of Object.values(openIssues)) {
      if (!maxSev || (severityRank[rec.severity] || 0) > (severityRank[maxSev] || 0)) maxSev = rec.severity;
    }
    const health = openIssues && Object.keys(openIssues).length
      ? ((maxSev === 'high' || maxSev === 'critical') ? 'critical' : 'warning')
      : 'healthy';
    const nextState = {
      id: key,
      channelKey: key,
      name: ch.name || def.name || key,
      specFingerprint: fp,
      configFingerprint: cfgFp,
      openIssues,
      health,
      openRiskCount: Object.keys(openIssues).length,
      lastCheckAt: now,
      lastChangeAt: changes.some((c) => c.channelKey === key) ? now : (prev.lastChangeAt || null),
      lastSyncAt: ch.lastSyncAt || null,
      lastTestAt: ch.lastTestAt || null,
      lastTestOk: !!ch.lastTestOk,
      lastSyncRunStatus: lastSyncRun ? lastSyncRun.status : (prev.lastSyncRunStatus || null),
      lastSyncRunNote: lastSyncRun ? String(lastSyncRun.note || '').slice(0, 200) : (prev.lastSyncRunNote || ''),
      lastProbeAt: probe.probed ? now : (prev.lastProbeAt || null),
      lastProbeOk: probe.probed ? !!probe.ok : (prev.lastProbeOk ?? null),
      lastProbeError: probe.probed ? (probe.error || '') : (prev.lastProbeError || ''),
      specBaselineFingerprint: specBaseline,
      probeBaselineShape: prev.probeBaselineShape
        || ((prev.probeShape && prev.probeShape.itemKeys && prev.probeShape.itemKeys.length) ? prev.probeShape : null)
        || ((probe.probed && probe.ok) ? probe.shape : null),
      probeShape: (probe.probed && probe.ok)
        ? {
            topKeys: probe.shape.topKeys,
            respKey: probe.shape.respKey,
            respKeys: probe.shape.respKeys,
            itemKeys: (probe.shape.itemKeys && probe.shape.itemKeys.length) ? probe.shape.itemKeys : ((prev.probeShape && prev.probeShape.itemKeys) || [])
          }
        : (prev.probeShape || null),
      updatedAt: now
    };
    statesToWrite.push(nextState);
  }

  // 持久化状态
  for (const st of statesToWrite) {
    const { id: stateId, ...patch } = st;
    await ctx.store.transaction(async (tx) => {
      const existing = await tx.get('channel_watch_states', stateId);
      if (existing) await tx.update('channel_watch_states', stateId, patch, { expectedVersion: existing._v });
      else await tx.insert('channel_watch_states', stateId, { ...st, createdAt: now });
    });
  }

  const openIssuesCount = statesToWrite.reduce((s, x) => s + (x.openRiskCount || 0), 0);
  const criticalCount = statesToWrite.filter((x) => x.health === 'critical').length;
  return {
    checkedAt: now,
    config: cfg,
    channelsChecked: channels.length,
    health: criticalCount > 0 ? 'critical' : (openIssuesCount > 0 ? 'warning' : 'healthy'),
    openIssues: openIssuesCount,
    criticalChannels: criticalCount,
    changes,
    autoFixed,
    issues: issuesSummary,
    states: statesToWrite
  };
}

async function getWatchStatus(ctx) {
  const [config, states, channels, changes, campaigns] = await Promise.all([
    getWatchConfig(ctx.store),
    ctx.store.list('channel_watch_states'),
    ctx.store.list('channels'),
    ctx.store.query('channel_changes', { orderBy: 'detectedAt', orderDir: 'desc', limit: 100, offset: 0 }),
    ctx.store.list('channel_campaigns')
  ]);
  const stateMap = new Map(states.map((s) => [s.channelKey || s.id, s]));
  const channelRows = channels.map((ch) => {
    const st = stateMap.get(ch.key) || null;
    return {
      channelKey: ch.key,
      name: ch.name || ch.key,
      status: ch.status,
      liveEnabled: !!ctx.config.liveChannelCalls,
      lastCheckAt: st ? st.lastCheckAt : null,
      health: st ? st.health : 'unknown',
      openRiskCount: st ? st.openRiskCount || 0 : 0,
      openIssues: st && st.openIssues ? Object.entries(st.openIssues).map(([type, rec]) => ({ type, severity: rec.severity, changeId: rec.changeId, slaDueAt: rec.slaDueAt })) : [],
      lastSyncAt: ch.lastSyncAt || null,
      lastTestAt: ch.lastTestAt || null,
      lastTestOk: !!ch.lastTestOk,
      lastProbeAt: st ? st.lastProbeAt : null,
      lastProbeOk: st ? st.lastProbeOk : null,
      lastChangeAt: st ? st.lastChangeAt : null
    };
  });
  const lastRun = (await ctx.store.query('job_runs', { where: { type: 'channel_watch' }, orderBy: 'createdAt', orderDir: 'desc', limit: 1, offset: 0 })).items[0] || null;
  const now = Date.now();
  const campaignSummary = {
    total: campaigns.length,
    active: campaigns.filter((c) => computeCampaignStatus(c, now) === 'active').length,
    upcoming: campaigns.filter((c) => computeCampaignStatus(c, now) === 'upcoming').length,
    ended: campaigns.filter((c) => computeCampaignStatus(c, now) === 'ended').length,
    unverified: campaigns.filter((c) => c.status === 'active' && (!c.verifiedAt || (now - c.verifiedAt) > config.campaignVerifyHours * 3600000)).length
  };
  return {
    config,
    liveEnabled: !!ctx.config.liveChannelCalls,
    channels: channelRows,
    recentChanges: changes.items,
    openChanges: changes.items.filter((c) => c.status === 'open'),
    lastRun,
    campaignSummary,
    checkedAt: now
  };
}

async function listChanges(ctx, query = {}) {
  const where = {};
  if (query.channelKey) where.channelKey = String(query.channelKey).slice(0, 32);
  if (query.status) where.status = String(query.status).slice(0, 20);
  if (query.type) where.type = String(query.type).slice(0, 40);
  const res = await ctx.store.query('channel_changes', {
    where, orderBy: 'detectedAt', orderDir: 'desc',
    limit: Math.min(200, Number(query.limit) || 100), offset: 0
  });
  return { items: res.items, total: res.total };
}

async function triggerWatch(ctx, actor, meta = {}) {
  const res = await runChannelWatch(ctx, {});
  await ctx.store.transaction(async (tx) => {
    await tx.insert('job_runs', newId('jr'), {
      type: 'channel_watch', status: res.health === 'critical' ? 'error' : 'success',
      note: `巡检 ${res.channelsChecked} 个渠道，新增/变动 ${res.changes.length} 条，自动修复 ${res.autoFixed.length} 条，当前未闭环风险 ${res.openIssues} 条`,
      result: { checkedAt: res.checkedAt, health: res.health, channelsChecked: res.channelsChecked, changes: res.changes.length, autoFixed: res.autoFixed.length, openIssues: res.openIssues, issues: res.issues },
      actorId: actor && actor.id ? actor.id : 'admin', createdAt: Date.now()
    });
    await audit(tx, {
      action: 'channel_watch_run', module: 'channels', actor: actor || { type: 'system', id: 'channel_watch', name: '渠道巡检' },
      target: 'channel_watch', detail: { health: res.health, changes: res.changes.length, autoFixed: res.autoFixed.length, openIssues: res.openIssues },
      ip: meta.ip, requestId: meta.requestId
    });
  });
  return {
    ok: true, checkedAt: res.checkedAt, health: res.health, channelsChecked: res.channelsChecked,
    openIssues: res.openIssues, changes: res.changes, autoFixed: res.autoFixed, issues: res.issues, config: res.config
  };
}

/** 人工确认已处理某条渠道变更/风险：闭环记录、关闭告警并更新基线 */
async function resolveChange(ctx, actor, id, meta = {}) {
  return ctx.store.transaction(async (tx) => {
    const chg = await tx.get('channel_changes', id);
    if (!chg) throw notFound('变更记录不存在');
    if (chg.status !== 'open') return { ok: true, change: chg };
    const now = Date.now();
    const repairMinutes = Math.max(0, Math.round((now - (chg.detectedAt || now)) / 60000));
    const withinSla = now <= (chg.slaDueAt || now);
    const saved = await tx.update('channel_changes', id, {
      status: 'resolved', resolvedAt: now, fixedAt: now, repairMinutes, withinSla, resolvedBy: actor && actor.id
    }, { expectedVersion: chg._v });
    const refId = `watch:${chg.channelKey}:${chg.type}`;
    const alerts = await tx.list('alerts', (a) => a.refId === refId && a.status === 'open');
    for (const a of alerts) {
      await tx.update('alerts', a.id, { status: 'resolved', resolvedBy: actor && actor.id, resolvedAt: now, updatedAt: now }, { expectedVersion: a._v });
    }
    const st = await tx.get('channel_watch_states', chg.channelKey);
    if (st) {
      const openIssues = { ...(st.openIssues || {}) };
      delete openIssues[chg.type];
      const count = Object.keys(openIssues).length;
      const patch = { openIssues, openRiskCount: count, health: count ? (st.health === 'healthy' ? 'warning' : st.health) : 'healthy', updatedAt: now };
      if (chg.type === 'adapter_spec_changed') {
        // 人工确认适配器变更后，基线更新为当前最新指纹，避免下次巡检把同一变更反复告警
        const ch = await tx.get('channels', chg.channelKey);
        const def = await resolveChannelDef(tx, chg.channelKey);
        patch.specBaselineFingerprint = (ch && def) ? specFingerprint(def, ch, ctx) : (st.specFingerprint || '');
      }
      if (chg.type === 'upstream_response_changed' && st.probeShape) patch.probeBaselineShape = st.probeShape;
      await tx.update('channel_watch_states', chg.channelKey, patch, { expectedVersion: st._v });
    }
    await audit(tx, { action: 'channel_watch_change_resolve', module: 'channels', actor, target: id, detail: { channelKey: chg.channelKey, type: chg.type, withinSla }, ip: meta.ip, requestId: meta.requestId });
    return { ok: true, change: saved };
  });
}

/** 判断定时巡检是否到期（按后台配置的 checkIntervalMinutes 节流） */
async function isWatchDue(ctx, cfg, now = Date.now()) {
  if (!cfg.enabled) return false;
  const last = (await ctx.store.query('job_runs', { where: { type: 'channel_watch' }, orderBy: 'createdAt', orderDir: 'desc', limit: 1, offset: 0 })).items[0];
  if (!last) return true;
  return (now - last.createdAt) >= cfg.checkIntervalMinutes * 60000;
}

module.exports = {
  DEFAULT_WATCH_CONFIG,
  getWatchConfig,
  getWatchConfigForAdmin,
  updateWatchConfig,
  listCampaigns,
  createCampaign,
  updateCampaign,
  deleteCampaign,
  verifyCampaign,
  runChannelWatch,
  getWatchStatus,
  listChanges,
  triggerWatch,
  resolveChange,
  isWatchDue,
  campaignView,
  computeCampaignStatus
};
