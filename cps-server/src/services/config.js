'use strict';

const { badRequest, forbidden, notFound, conflict, newId } = require('../util');
const { DEFAULT_CONFIG, validateConfig, normalizeConfig } = require('../domain/commission');
const { redact } = require('../security/crypto');

const DEFAULT_LEVELS = {
  version: 1,
  levels: {
    1: { name: 'Lv1 初级推客', minOrders: 0, minBeans: 0, minInvitees: 0, rights: ['商品转链', '文案复制', '商品页展示本单预计返现与金豆'] },
    2: { name: 'Lv2 中级推客', minOrders: 10, minBeans: 1000, minInvitees: 0, rights: ['解锁生成海报', '推广订单明细'] },
    3: { name: 'Lv3 高级推客', minOrders: 50, minBeans: 8000, minInvitees: 10, rights: ['全部推广工具', '专属客服', '活动优先参与', '可联系平台开通推客团长'] }
  }
};

// 提现默认规则：最低 10 元、单笔/单日累计上限 20,000 元、单日累计达 5,000 元转人工复核
const DEFAULT_WITHDRAW_RULES = {
  rulesVersion: 2,
  minAmountCents: 1000,
  maxAmountCents: 2000000,
  dailyMaxAmountCents: 2000000,
  dailyMaxCount: 3,
  dailyAutoApproveThresholdCents: 500000,
  feeRateBps: 0,
  approvalMode: 'hybrid',
  payoutMethod: 'wechat',
  // 微信商家转账自动打款：默认关闭；开启后仅对审核通过且金额不超过阈值的提现自动打款，超过阈值仍走人工打款
  autoPayoutEnabled: false,
  autoPayoutMaxCents: 50000,
  note: '规则按后台配置；最低提现 10 元、单笔及单日累计上限 20,000 元、单日累计达 5,000 元转人工复核；打款失败/驳回/撤销解冻退回余额；自动打款默认关闭'
};
// 旧版默认提现规则（用于识别历史上以旧默认值落库的 system_params，读取时平滑迁移到新规则）
const LEGACY_WITHDRAW_RULES = { minAmountCents: 100, maxAmountCents: 500000, dailyAutoApproveThresholdCents: 50000, dailyMaxCount: 5 };

const DEFAULT_RISK_RULES = {
  rules: [
    { id: 'r1', name: '异常退款率', metric: 'refundRate', threshold: 0.3, action: 'review', enabled: true },
    { id: 'r2', name: '同设备批量下单', metric: 'sameDeviceOrders', threshold: 10, action: 'freeze_beans', enabled: true },
    { id: 'r3', name: '提现频率异常', metric: 'withdrawDailyCount', threshold: 5, action: 'manual', enabled: true },
    { id: 'r4', name: '团长月度考核异常', metric: 'leaderMonthlyMiss', threshold: 2, action: 'revoke_leader', enabled: true }
  ],
  sensitiveWords: ['躺赚', '保收益', '固定回报', '稳赚', '无限层级', '拉人头', '保底收益']
};

const DEFAULT_SYSTEM_PARAMS = {
  siteName: '算利聚合',
  afterSaleDays: 15,
  attributionWindowDays: 15,
  leaderSystemEnabled: true,
  maintenanceMode: false,
  statementNote: '所有预估以最终结算为准'
};

/**
 * CPS 商品策略（按已接入联盟动态解析，不建立全网商品库）：
 * - 仅解析/展示已接入且可售渠道的商品；
 * - 无券但净佣金 > 0 的商品仍可展示、购买并按分润规则返利；
 * - 未接入平台或无佣金商品不展示虚假返利。
 */
const DEFAULT_PRODUCT_POLICY = {
  pasteLookupEnabled: true,
  dynamicResolveEnabled: true,
  onlyConnectedPlatforms: true,
  allowNoCouponProducts: true,
  noCouponRebateEnabled: true,
  strictCompare: true,
  resolveCacheTtlSec: 300,
  lookupMaxResults: 20,
  // 价格治理：默认开启；推荐位/目录仅展示「平台到手价 < 美团会员/神券后实付基准价」的美团系商品，主动搜索不隐藏
  meituanPriceGuardEnabled: true,
  // 美团会员/神券后实付基准折算折扣（bps，500 = 5%）：未采到商品显式会员价时按此估算基准
  meituanMemberDiscountBps: 500,
  note: '仅解析已接入联盟且可售的商品；无券但净佣金大于 0 的商品仍可按规则返利；美团价格保护默认开启，推荐位仅展示平台到手价低于美团会员/神券基准价的商品，主动搜索不隐藏'
};

function normalizeProductPolicy(current, patch) {
  const base = current && typeof current === 'object' ? current : {};
  const next = { ...DEFAULT_PRODUCT_POLICY, ...base };
  if (patch === undefined || patch === null) return next;
  if (typeof patch !== 'object' || Array.isArray(patch)) throw badRequest('productPolicy 必须为对象');
  const boolKeys = ['pasteLookupEnabled', 'dynamicResolveEnabled', 'onlyConnectedPlatforms', 'allowNoCouponProducts', 'noCouponRebateEnabled', 'strictCompare', 'taobaoPurchaseOpen', 'meituanPriceGuardEnabled'];
  for (const k of boolKeys) {
    if (patch[k] !== undefined) {
      if (typeof patch[k] !== 'boolean') throw badRequest(`${k} 必须为布尔值`);
      next[k] = patch[k];
    }
  }
  if (patch.meituanMemberDiscountBps !== undefined) {
    const n = Number(patch.meituanMemberDiscountBps);
    if (!Number.isInteger(n) || n < 0 || n > 3000) throw badRequest('meituanMemberDiscountBps 需为 0-3000 的整数（bps）');
    next.meituanMemberDiscountBps = n;
  }
  if (patch.resolveCacheTtlSec !== undefined) {
    const n = Number(patch.resolveCacheTtlSec);
    if (!Number.isInteger(n) || n < 30 || n > 3600) throw badRequest('resolveCacheTtlSec 需为 30-3600 的整数秒');
    next.resolveCacheTtlSec = n;
  }
  if (patch.lookupMaxResults !== undefined) {
    const n = Number(patch.lookupMaxResults);
    if (!Number.isInteger(n) || n < 1 || n > 50) throw badRequest('lookupMaxResults 需为 1-50 的整数');
    next.lookupMaxResults = n;
  }
  if (patch.note !== undefined) next.note = String(patch.note).slice(0, 200);
  delete next.updatedBy; delete next.updatedAt;
  return next;
}

async function audit(storeOrTx, entry) {
  const id = newId('aud');
  const doc = {
    action: entry.action || 'unknown',
    module: entry.module || 'system',
    actorType: entry.actorType || (entry.actor ? entry.actor.type : 'system'),
    actorId: entry.actor ? entry.actor.id : null,
    actorName: entry.actor ? entry.actor.name : 'system',
    actorRole: entry.actor ? entry.actor.role : null,
    target: entry.target || null,
    detail: entry.detail ? redact(entry.detail) : null,
    ip: entry.ip || null,
    requestId: entry.requestId || null,
    createdAt: Date.now()
  };
  return storeOrTx.insert('audit_logs', id, doc);
}

/**

 * 双人复核：复核人必须为不同管理员且状态正常、角色符合。
 */
const REVIEW_ACTION_PERMS = {
  publish_commission_config: 'config:write',
  publish_promoter_levels: 'config:write',
  rollback_config: 'config:write',
  promoter_level_adjust: 'promoters:write',
  leader_approve: 'leaders:write',
  leader_reject: 'leaders:write',
  leader_freeze: 'leaders:write',
  leader_unfreeze: 'leaders:write',
  leader_cancel: 'leaders:write',
  beans_adjust: 'finance:write',
  channel_config_save: 'channels:write',
  withdraw_pay: 'withdraw:write',
  withdraw_approve: 'withdraw:write',
  withdraw_reject: 'withdraw:write',
  payout_batch_pay: 'withdraw:write',
  product_create: 'finance:write',
  product_update: 'finance:write',
  product_policy_update: 'config:write',
  withdraw_rules_update: 'withdraw:write',
  channel_def_create: 'channels:write',
  commission_override: 'config:write'
};

/**
 * 双人复核授权（maker-checker）：
 * 第二复核人必须使用自己的管理员会话调用 /api/admin/review-grants 生成一次性授权（默认 5 分钟有效），
 * 操作人再携带 reviewGrantId 执行；仅校验 reviewerId 字段不足以防越权，故强制一次性授权。
 */
async function createReviewGrant(ctx, reviewer, input, meta = {}) {
  const action = String(input.action || '').trim();
  const perm = REVIEW_ACTION_PERMS[action];
  if (!perm) throw badRequest('不支持的复核动作');
  const { hasPerm } = require('../http/permissions');
  if (!hasPerm(reviewer.role, perm)) throw forbidden('当前角色无该动作复核权限');
  const target = String(input.target || '').trim().slice(0, 120);
  if (!target) throw badRequest('复核授权必须指定操作对象 target');
  const ttlSec = Math.min(1800, Math.max(30, Number(input.ttlSec) || 300));
  const now = Date.now();
  return ctx.store.transaction(async (tx) => {
    const doc = await tx.insert('review_grants', newId('rg'), {
      action, target, permission: perm, reviewerId: reviewer.id, reviewerName: reviewer.name, reviewerRole: reviewer.role,
      expiresAt: now + ttlSec * 1000, usedAt: null, usedBy: null, createdAt: now
    });
    await audit(tx, { action: 'review_grant_create', module: 'system', actor: { type: 'admin', id: reviewer.id, name: reviewer.name, role: reviewer.role }, target: `${action}:${target}`, detail: { grantId: doc.id, expiresAt: doc.expiresAt }, ip: meta.ip, requestId: meta.requestId });
    return { ok: true, grantId: doc.id, action, target, expiresAt: doc.expiresAt };
  });
}

/**
 * 高风险操作确认（历史版本已取消强制双人复核与二次密码验证）：
 * 管理端修改操作直接执行，仅保留操作人审计留痕；review_grants 生成接口保留兼容。
 * 保持函数名与调用签名兼容，返回 { reviewer: actor, action, singleConfirm: true }。
 */
async function verifyDualReview(tx, actor, reviewInput, action, target) {
  if (!actor || (actor.type !== 'admin' && actor.type !== 'partner')) throw forbidden('仅管理员或合作伙伴可执行该操作');
  return { ok: true, reviewer: actor, action, grantId: null, singleConfirm: true };
}

const COMMISSION_CONFIG_VERSION = 5;

async function getCommissionConfig(storeOrTx) {
  const doc = await storeOrTx.get('configs', 'commission');
  if (!doc) return { ...normalizeConfig(DEFAULT_CONFIG), configVersion: DEFAULT_CONFIG.version };
  const raw = { ...DEFAULT_CONFIG, ...doc.config };
  let version = Number(doc.version) || 0;
  // v5 平滑迁移：自购 45%；分享 Lv1/Lv2/Lv3 20%/25%/30%；团长管理津贴 5%（基数为团内订单自购返利 + 分享佣金）；
  // 区域代理津贴 10%（基数为自购返利 + 分享佣金 + 团长管理津贴，不再是订单净佣金 C）；
  // 封顶：普通 75%、团内 80%、区域代理城市本地生活 90%（平台至少留存 10%）
  if (version < COMMISSION_CONFIG_VERSION) {
    raw.rSelf = { ...DEFAULT_CONFIG.rSelf };
    raw.rSelfTeam = { ...DEFAULT_CONFIG.rSelfTeam };
    raw.rShareNormal = { ...DEFAULT_CONFIG.rShareNormal };
    raw.rShareTeam = { ...DEFAULT_CONFIG.rShareTeam };
    raw.rShare = { ...DEFAULT_CONFIG.rShare };
    raw.rLeader = DEFAULT_CONFIG.rLeader;
    raw.rRegional = DEFAULT_CONFIG.rRegional;
    raw.rRoleShare = DEFAULT_CONFIG.rRoleShare;
    raw.rEmployeeOrder = DEFAULT_CONFIG.rEmployeeOrder;
    raw.rEmployeeExpand = DEFAULT_CONFIG.rEmployeeExpand;
    raw.capNormalBps = DEFAULT_CONFIG.capNormalBps;
    raw.capTeamBps = DEFAULT_CONFIG.capTeamBps;
    raw.capRegionalBps = DEFAULT_CONFIG.capRegionalBps;
    if (raw.activityRateBps === undefined) raw.activityRateBps = DEFAULT_CONFIG.activityRateBps;
    version = COMMISSION_CONFIG_VERSION;
  }
  return normalizeConfig({ ...raw, version });
}

async function getPromoterLevels(storeOrTx) {
  const doc = await storeOrTx.get('configs', 'promoter_levels');
  if (!doc) return { ...DEFAULT_LEVELS };
  return { ...DEFAULT_LEVELS, ...doc.config, version: doc.version };
}

async function getParam(storeOrTx, key, fallback) {
  const doc = await storeOrTx.get('system_params', key);
  if (!doc) return fallback;
  return { ...fallback, ...(doc.value || {}) };
}

async function getWithdrawRules(storeOrTx) {
  const doc = await storeOrTx.get('system_params', 'withdraw_rules');
  if (!doc) return { ...DEFAULT_WITHDRAW_RULES };
  const saved = doc.value || {};
  const merged = { ...DEFAULT_WITHDRAW_RULES, ...saved };
  // 历史数据迁移：未带规则版本且字段仍等于旧默认值的，升级为新默认规则；后台已自定义过的值保持不变
  if (!saved.rulesVersion) {
    for (const k of Object.keys(LEGACY_WITHDRAW_RULES)) {
      if (saved[k] === undefined || saved[k] === LEGACY_WITHDRAW_RULES[k]) merged[k] = DEFAULT_WITHDRAW_RULES[k];
    }
    merged.rulesVersion = DEFAULT_WITHDRAW_RULES.rulesVersion;
  }
  return merged;
}

async function getRiskRules(storeOrTx) {
  return getParam(storeOrTx, 'risk_rules', DEFAULT_RISK_RULES);
}

async function getSystemParams(storeOrTx) {
  return getParam(storeOrTx, 'system', DEFAULT_SYSTEM_PARAMS);
}

async function getProductPolicy(storeOrTx) {
  return normalizeProductPolicy(await getParam(storeOrTx, 'product_policy', DEFAULT_PRODUCT_POLICY));
}

async function publishCommissionConfig(ctx, actor, input, meta = {}) {
  const { store } = ctx;
  return store.transaction(async (tx) => {
    const review = await verifyDualReview(tx, actor, input, 'publish_commission_config', 'commission');
    const reviewerId = review.reviewer.id;
    const current = await getCommissionConfig(tx);
    const draftRaw = input.config || input;
    const candidate = normalizeConfig({
      ...current,
      ...draftRaw,
      rSelf: { ...current.rSelf, ...(draftRaw.rSelf || {}) },
      rShareNormal: { ...current.rShareNormal, ...((draftRaw.rShareNormal || draftRaw.rShare) || {}) },
      rShareTeam: { ...current.rShareTeam, ...(draftRaw.rShareTeam || {}) },
      version: (current.version || 1) + 1
    });
    const check = validateConfig(candidate);
    if (!check.ok) throw badRequest('分润配置校验失败：' + check.errors.join('；'));
    const nowMs = Date.now();
    const version = candidate.version;
    const prev = await tx.get('configs', 'commission');
    const payload = {
      ...check.config,
      publishedAt: nowMs,
      publishedBy: actor.id,
      reviewerId,
      reason: input.reason || meta.reason || ''
    };
    if (prev) await tx.update('configs', 'commission', { version, config: payload, updatedBy: actor.id, updatedAt: nowMs });
    else await tx.insert('configs', 'commission', { version, config: payload, createdBy: actor.id, createdAt: nowMs, updatedAt: nowMs });
    await tx.insert('config_versions', newId('cv'), {
      key: 'commission', version, status: 'published', payload: payload,
      publishedBy: actor.id, reviewerId, reason: input.reason || '', createdAt: nowMs
    });
    if (prev) {
      const oldVersions = await tx.list('config_versions', d => d.key === 'commission' && d.status === 'published' && d.version !== version);
      for (const ov of oldVersions) await tx.update('config_versions', ov.id, { status: 'archived', archivedAt: nowMs });
    }
    await audit(tx, { action: 'publish_commission_config', module: 'finance', actor, target: 'commission', detail: { version, reviewerId, reason: input.reason || '' }, ip: meta.ip, requestId: meta.requestId });
    return { version, config: check.config, configVersion: version };
  });
}

async function publishPromoterLevels(ctx, actor, input, meta = {}) {
  const { store } = ctx;
  return store.transaction(async (tx) => {
    const review = await verifyDualReview(tx, actor, input, 'publish_promoter_levels', 'promoter_levels');
    input.reviewerId = review.reviewer.id;
    const current = await getPromoterLevels(tx);
    const levels = { ...current.levels };
    for (const lv of [1, 2, 3]) {
      if (input.levels && input.levels[lv]) levels[lv] = { ...levels[lv], ...input.levels[lv] };
    }
    for (const lv of [2, 3]) {
      const l = levels[lv];
      if (!l || !Number.isInteger(l.minOrders) || l.minOrders < 0 || !Number.isInteger(l.minBeans) || l.minBeans < 0 || !Number.isInteger(l.minInvitees || 0) || (l.minInvitees || 0) < 0) {
        throw badRequest(`Lv${lv} 升级条件不合法（需非负整数）`);
      }
    }
    const version = (current.version || 1) + 1;
    const payload = { levels, version, publishedAt: Date.now(), publishedBy: actor.id, reviewerId: input.reviewerId };
    const prev = await tx.get('configs', 'promoter_levels');
    if (prev) await tx.update('configs', 'promoter_levels', { version, config: payload, updatedAt: Date.now() });
    else await tx.insert('configs', 'promoter_levels', { version, config: payload, createdAt: Date.now(), updatedAt: Date.now() });
    await tx.insert('config_versions', newId('cv'), { key: 'promoter_levels', version, status: 'published', payload, publishedBy: actor.id, reviewerId: input.reviewerId, createdAt: Date.now() });
    await audit(tx, { action: 'publish_promoter_levels', module: 'users', actor, target: 'promoter_levels', detail: { version, reviewerId: input.reviewerId }, ip: meta.ip, requestId: meta.requestId });
    return { version, levels };
  });
}

async function rollbackConfigVersion(ctx, actor, input, meta = {}) {
  const { store } = ctx;
  if (!['commission', 'promoter_levels'].includes(input.key)) throw badRequest('配置 key 不合法');
  return store.transaction(async (tx) => {
    const review = await verifyDualReview(tx, actor, input, 'rollback_config', input.key);
    const reviewerId = review.reviewer.id;
    const target = await tx.get('config_versions', input.versionId);
    if (!target || target.key !== input.key) throw notFound('配置版本不存在');
    const current = await tx.get('configs', input.key);
    const nextVersion = ((await tx.list('config_versions', d => d.key === input.key)).reduce((m, d) => Math.max(m, d.version || 0), 0)) + 1;
    const payload = { ...target.payload, version: nextVersion, rollbackFrom: target.version, rolledBackAt: Date.now(), publishedBy: actor.id, reviewerId };
    if (input.key === 'commission') {
      const check = validateConfig(payload);
      if (!check.ok) throw badRequest('回滚配置校验失败：' + check.errors.join('；'));
    }
    if (current) await tx.update('configs', input.key, { version: nextVersion, config: payload, updatedAt: Date.now() });
    else await tx.insert('configs', input.key, { version: nextVersion, config: payload, createdAt: Date.now(), updatedAt: Date.now() });
    await tx.insert('config_versions', newId('cv'), { key: input.key, version: nextVersion, status: 'published', payload, publishedBy: actor.id, reviewerId, reason: `rollback to v${target.version}`, createdAt: Date.now() });
    await audit(tx, { action: 'rollback_config', module: 'system', actor, target: input.key, detail: { fromVersion: target.version, newVersion: nextVersion }, ip: meta.ip, requestId: meta.requestId });
    return { key: input.key, version: nextVersion, config: payload };
  });
}

module.exports = {
  DEFAULT_LEVELS, DEFAULT_WITHDRAW_RULES, DEFAULT_RISK_RULES, DEFAULT_SYSTEM_PARAMS, DEFAULT_PRODUCT_POLICY, DEFAULT_CONFIG,
  REVIEW_ACTION_PERMS, createReviewGrant,
  audit, verifyDualReview, getCommissionConfig, getPromoterLevels, getParam,
  getWithdrawRules, getRiskRules, getSystemParams, getProductPolicy, normalizeProductPolicy,
  publishCommissionConfig, publishPromoterLevels, rollbackConfigVersion
};
