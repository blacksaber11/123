'use strict';

/**
 * 分账系统服务：
 * 1) 后台配置（system_params: profit_sharing）：开关、分账模式、自动打款/提现阈值、分账接收方；
 * 2) 向后端管理接口与小程序端同步配置状态；
 * 3) 汇总用户「分账明细」：订单佣金快照中本人各角色（自购/分享/团长/区域代理）应得金额；
 * 4) 对接微信支付分账（wechatProfitSharing）与微信商家转账（wechatTransfer）能力状态。
 *
 * 口径说明：分账明细直接读取订单 commissionSnapshot.roles（与结算/入账同一份数据），
 * 只展示当前用户本人应得部分；退款/冲正订单展示为已撤销且金额为 0。
 */
const { badRequest, forbidden, yuan } = require('../util');
const { getWithdrawRules, audit, verifyDualReview } = require('./config');
const wechatTransfer = require('../integrations/wechatTransfer');
const wechatProfitSharing = require('../integrations/wechatProfitSharing');

const PARAM_KEY = 'profit_sharing';
const RECEIVER_TABLE = 'profit_sharing_receivers';
const MODES = ['manual', 'auto'];
const RECEIVER_ROLES = ['promoter', 'leader', 'partner', 'user'];
const ROLE_LABELS = {
  buyer_self: '自购返现',
  share: '分享佣金',
  leader_award: '团长津贴',
  regional_award: '区域代理佣金'
};
const STATUS_LABELS = {
  credited: '已结算',
  pending_review: '待结算',
  completed: '已完成',
  refunded: '已撤销',
  reversed: '已撤销',
  cancelled: '已取消'
};

const DEFAULT_CONFIG = {
  enabled: false,
  mode: 'manual',
  autoPayoutEnabled: false,
  autoPayoutMaxCents: 50000,
  receivers: [],
  note: ''
};

function boolOf(v, fallback) {
  if (v === undefined || v === null || v === '') return fallback;
  return v === true || v === 'true';
}

function normalizeReceivers(input) {
  const arr = Array.isArray(input) ? input : [];
  if (arr.length > 50) throw badRequest('分账接收方最多配置 50 个');
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const r = item || {};
    const role = String(r.role || 'promoter').trim();
    if (!RECEIVER_ROLES.includes(role)) throw badRequest('分账接收方角色不合法（promoter/leader/partner/user）');
    const type = String(r.type || 'PERSONAL_OPENID').trim().toUpperCase();
    if (!wechatProfitSharing.RECEIVER_TYPES.has(type)) throw badRequest('分账接收方类型不合法（MERCHANT_ID/PERSONAL_OPENID/PERSONAL_SUB_OPENID）');
    const account = String(r.account || '').trim().slice(0, 128);
    if (!account) throw badRequest('分账接收方账号不能为空');
    const key = `${role}:${type}:${account}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      role, type, account,
      name: String(r.name || '').trim().slice(0, 64),
      description: String(r.description || '').trim().slice(0, 80)
    });
  }
  return out;
}

function normalizeConfig(value) {
  const v = value || {};
  const mode = MODES.includes(v.mode) ? v.mode : 'manual';
  return {
    enabled: boolOf(v.enabled, DEFAULT_CONFIG.enabled),
    mode,
    autoPayoutEnabled: boolOf(v.autoPayoutEnabled, DEFAULT_CONFIG.autoPayoutEnabled),
    autoPayoutMaxCents: Math.max(1, Math.min(5000000, Math.round(Number(v.autoPayoutMaxCents) || DEFAULT_CONFIG.autoPayoutMaxCents))),
    receivers: Array.isArray(v.receivers) ? v.receivers : [],
    note: String(v.note || '').slice(0, 200),
    updatedAt: v.updatedAt || null,
    updatedBy: v.updatedBy || null
  };
}

async function getProfitSharingConfig(storeOrTx) {
  const doc = await storeOrTx.get('system_params', PARAM_KEY);
  const value = doc && doc.value ? doc.value : {};
  return normalizeConfig(value);
}

function maskOpenid(openid) {
  const s = String(openid || '');
  if (s.length <= 8) return s ? '***' : '';
  return `${s.slice(0, 4)}****${s.slice(-4)}`;
}

async function saveReceiverRecord(ctx, record) {
  const store = ctx.store;
  const id = record.userId;
  const existing = await store.get(RECEIVER_TABLE, id);
  const now = Date.now();
  if (existing) {
    const updated = await store.update(RECEIVER_TABLE, id, { ...record, updatedAt: now }, { expectedVersion: existing._v });
    return updated;
  }
  return store.insert(RECEIVER_TABLE, id, { ...record, createdAt: now, updatedAt: now });
}

/**
 * 提现前用户主动绑定微信账户为分账接收方（PERSONAL_OPENID）。
 * 不再在推客注册/开通时自动绑定；只有用户提现时点击绑定并经微信接口成功添加后，才具备分账接收资格。
 */
function receiverView(record, user) {
  const rec = record || null;
  return {
    bound: !!(rec && rec.status === 'added'),
    status: rec ? rec.status : 'unbound',
    receiverType: 'PERSONAL_OPENID',
    openidMask: (rec && rec.openidMask) || maskOpenid(user && user.openid),
    addedAt: (rec && rec.addedAt) || null,
    // 不向用户端透出微信接口原始技术错误，仅提示重新绑定；原始原因保留在记录中供排查
    lastError: (rec && rec.status === 'failed') ? '上次绑定未成功，请重新点击「绑定微信账户」' : '',
    updatedAt: (rec && rec.updatedAt) || null
  };
}

/** 查询用户当前微信分账接收方绑定状态（供提现页展示与按钮控制） */
async function getReceiverStatus(ctx, user) {
  const rec = await ctx.store.get(RECEIVER_TABLE, user.id).catch(() => null);
  const ready = wechatProfitSharing.isConfigured(ctx.config);
  return { ...receiverView(rec, user), profitSharingReady: ready, required: ready };
}

/** 提现时绑定微信账户成为分账接收方：重复绑定幂等；失败记录原因并抛错 */
async function bindReceiverForWithdraw(ctx, user, meta = {}) {
  const store = ctx.store;
  const fresh = await store.get('users', user.id);
  if (!fresh) throw badRequest('用户不存在');
  if (fresh.riskStatus === 'frozen' || fresh.riskStatus === 'banned') throw forbidden('账号存在风控限制，暂不可绑定微信账户');
  if (!fresh.realNameVerified) throw badRequest('请先完成实名认证后再绑定微信账户');
  const existing = await store.get(RECEIVER_TABLE, fresh.id).catch(() => null);
  if (existing && existing.status === 'added') {
    const status = await getReceiverStatus(ctx, fresh);
    return { ok: true, already: true, bound: true, receiver: status };
  }
  if (!fresh.openid) throw badRequest('缺少微信账号标识，请重新登录后再试');
  if (!wechatProfitSharing.isConfigured(ctx.config)) {
    throw badRequest('微信收款通道暂未配置，暂时无法绑定微信账户，请联系客服');
  }
  let existingInWechat = false;
  try {
    await wechatProfitSharing.addReceiver(ctx.config, { type: 'PERSONAL_OPENID', account: fresh.openid }, { timeoutMs: 6000 });
  } catch (e) {
    const code = String((e && e.wechatCode) || '');
    const msg = String((e && (e.wechatMessage || e.message)) || e).slice(0, 160);
    // 微信侧已存在该接收方时视为绑定成功
    if (/RECEIVER_EXIST|ALREADY_EXIST|已存在/i.test(code + ' ' + msg)) {
      existingInWechat = true;
    } else {
      await saveReceiverRecord(ctx, {
        userId: fresh.id, receiverType: 'PERSONAL_OPENID', openidMask: maskOpenid(fresh.openid),
        status: 'failed', reason: 'withdraw_bind', lastError: msg
      });
      throw badRequest('绑定微信账户失败，请稍后重试或联系客服');
    }
  }
  const addedAt = Date.now();
  await saveReceiverRecord(ctx, {
    userId: fresh.id, receiverType: 'PERSONAL_OPENID', openidMask: maskOpenid(fresh.openid),
    status: 'added', reason: 'withdraw_bind', lastError: '', addedAt
  });
  try {
    await audit(store, {
      action: 'profit_sharing_receiver_bind', module: 'profit_sharing',
      actor: { type: 'user', id: fresh.id, name: fresh.nickname, role: 'user' }, target: fresh.id,
      detail: { receiverType: 'PERSONAL_OPENID', existingInWechat }, ip: meta.ip, requestId: meta.requestId
    });
  } catch (e) { /* 审计失败不影响绑定结果 */ }
  const status = await getReceiverStatus(ctx, fresh);
  return { ok: true, already: false, bound: true, receiver: status };
}

/** 账号封禁时自动移出微信支付分账接收方；失败只记录，不影响封禁动作 */
async function removePromoterReceiverOnBan(ctx, userId, reason = 'promoter_banned') {
  const existing = await ctx.store.get(RECEIVER_TABLE, userId);
  const user = await ctx.store.get('users', userId);
  const openid = (user && user.openid) || '';
  if (!openid) {
    if (existing) {
      return saveReceiverRecord(ctx, {
        userId, receiverType: existing.receiverType || 'PERSONAL_OPENID', openidMask: existing.openidMask || '',
        status: 'removed', reason, lastError: '', removedAt: Date.now()
      });
    }
    return { ok: true, skipped: true, reason: 'missing_openid' };
  }
  if (!wechatProfitSharing.isConfigured(ctx.config)) {
    const rec = await saveReceiverRecord(ctx, {
      userId, receiverType: 'PERSONAL_OPENID', openidMask: maskOpenid(openid),
      status: existing && existing.status === 'added' ? 'removal_pending' : 'skipped', reason,
      lastError: 'wechat_pay_not_configured'
    });
    return { ok: false, skipped: true, reason: 'wechat_pay_not_configured', record: rec };
  }
  try {
    await wechatProfitSharing.removeReceiver(ctx.config, { type: 'PERSONAL_OPENID', account: openid }, { timeoutMs: 6000 });
  } catch (e) {
    const code = String((e && e.wechatCode) || '');
    const msg = String((e && (e.wechatMessage || e.message)) || e).slice(0, 160);
    const notExists = /NOT_EXIST|NOT_FOUND|不存在/i.test(code + ' ' + msg);
    if (!notExists) {
      const rec = await saveReceiverRecord(ctx, {
        userId, receiverType: 'PERSONAL_OPENID', openidMask: maskOpenid(openid),
        status: 'removal_failed', reason, lastError: msg, removedAt: null
      });
      return { ok: false, record: rec, error: msg };
    }
  }
  const rec = await saveReceiverRecord(ctx, {
    userId, receiverType: 'PERSONAL_OPENID', openidMask: maskOpenid(openid),
    status: 'removed', reason, lastError: '', removedAt: Date.now()
  });
  return { ok: true, record: rec };
}

/** 后台查看：配置 + 微信支付分账/商家转账通道状态 + 自动同步的接收方记录（脱敏） */
async function adminGetConfig(ctx) {
  const config = await getProfitSharingConfig(ctx.store);
  const rules = await getWithdrawRules(ctx.store);
  let autoReceivers = [];
  try {
    const list = await ctx.store.list(RECEIVER_TABLE);
    autoReceivers = list
      .slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 200)
      .map(r => ({
        userId: r.userId, receiverType: r.receiverType, openidMask: r.openidMask || maskOpenid(r.openidMask),
        status: r.status, reason: r.reason || '', lastError: r.lastError || '',
        addedAt: r.addedAt || null, removedAt: r.removedAt || null, updatedAt: r.updatedAt || null
      }));
  } catch (e) { autoReceivers = []; }
  return {
    config,
    autoReceivers,
    channels: {
      profitSharing: wechatProfitSharing.describeConfig(ctx.config),
      autoPayout: wechatTransfer.describeConfig(ctx.config),
      withdrawRules: { autoPayoutEnabled: !!rules.autoPayoutEnabled, autoPayoutMaxCents: rules.autoPayoutMaxCents }
    }
  };
}

/** 后台更新配置：与小程序端实时同步（小程序每次读取 overview 都取最新配置） */
async function updateProfitSharingConfig(ctx, actor, input = {}, meta = {}) {
  const pull = input.config || input;
  const current = await getProfitSharingConfig(ctx.store);
  const next = { ...current };
  if (pull.enabled !== undefined) next.enabled = boolOf(pull.enabled, current.enabled);
  if (pull.mode !== undefined) {
    if (!MODES.includes(pull.mode)) throw badRequest('分账模式不合法（manual/auto）');
    next.mode = pull.mode;
  }
  if (pull.autoPayoutEnabled !== undefined) next.autoPayoutEnabled = boolOf(pull.autoPayoutEnabled, current.autoPayoutEnabled);
  if (pull.autoPayoutMaxCents !== undefined) next.autoPayoutMaxCents = Math.max(1, Math.min(5000000, Math.round(Number(pull.autoPayoutMaxCents) || 0)));
  if (pull.receivers !== undefined) next.receivers = normalizeReceivers(pull.receivers);
  if (pull.note !== undefined) next.note = String(pull.note || '').slice(0, 200);
  // 开启自动打款前要求微信商家转账凭证已配置（避免打开开关却无法打款）
  if (next.autoPayoutEnabled) {
    const missing = wechatTransfer.missingFields(ctx.config);
    if (missing.length) throw badRequest(`开启自动打款前请先在服务端配置微信支付参数：${missing.join('、')}`);
  }
  if (next.enabled && next.mode === 'auto') {
    const missing = wechatProfitSharing.missingFields(ctx.config);
    if (missing.length) throw badRequest(`开启自动分账前请先在服务端配置微信支付参数：${missing.join('、')}`);
  }
  return ctx.store.transaction(async (tx) => {
    await verifyDualReview(tx, actor, input, 'profit_sharing_config_update', PARAM_KEY);
    const existing = await tx.get('system_params', PARAM_KEY);
    const value = { ...normalizeConfig(next), updatedBy: actor.id, updatedAt: Date.now() };
    if (existing) await tx.update('system_params', PARAM_KEY, { value }, { expectedVersion: existing._v });
    else await tx.insert('system_params', PARAM_KEY, { key: PARAM_KEY, value, createdAt: Date.now() });
    await audit(tx, {
      action: 'profit_sharing_config_update', module: 'profit_sharing', actor, target: PARAM_KEY,
      detail: { enabled: value.enabled, mode: value.mode, autoPayoutEnabled: value.autoPayoutEnabled, receivers: value.receivers.length },
      ip: meta.ip, requestId: meta.requestId
    });
    return { ok: true, config: value };
  });
}

async function ordersForUser(store, user) {
  const map = new Map();
  const add = (list) => { for (const o of list || []) if (o && o.id) map.set(o.id, o); };
  add(await store.findBy('orders', 'buyerId', user.id));
  add(await store.findBy('orders', 'sharerId', user.id));
  if (user.isLeader) {
    try { add(await store.findBy('orders', 'leaderId', user.id)); } catch (e) { /* 未建索引时忽略，角色快照仍会覆盖买卖/分享单 */ }
  }
  return Array.from(map.values());
}

/**
 * 用户端分账总览：
 * - config：后台配置同步（是否启用、分账模式、自动打款开关、微信支付通道是否就绪）
 * - summary：累计/待结算分账（本人角色应得，单位金豆与元）
 * - records：分账明细（按订单+角色逐笔列出）
 * - payouts：提现/打款记录（含自动打款渠道状态）
 */
async function userOverview(ctx, user) {
  if (!user) throw forbidden('请先登录');
  const config = await getProfitSharingConfig(ctx.store);
  const rules = await getWithdrawRules(ctx.store);
  const orders = await ordersForUser(ctx.store, user);
  const records = [];
  let totalBeans = 0;
  let pendingBeans = 0;
  for (const o of orders) {
    const snap = o.commissionSnapshot || {};
    const roles = Array.isArray(snap.roles) ? snap.roles : [];
    // 区域代理津贴不进小程序金豆 / 分账提现，仅在区域代理工作台对账并按约定结算，这里不展示
    const mine = roles.filter(r => r && r.userId === user.id && r.type && r.type !== 'regional_award' && r.creditable !== false && r.payoutMode !== 'offline');
    if (!mine.length) continue;
    const reversed = ['refunded', 'reversed', 'cancelled'].includes(o.status);
    for (const r of mine) {
      if (records.some(x => x.orderId === o.id && x.role === r.type)) continue;
      const beansRaw = Math.max(0, Math.round(Number(r.beans != null ? r.beans : r.amountCents) || 0));
      const beans = reversed ? 0 : beansRaw;
      if (o.status === 'credited') totalBeans += beans;
      else if (!reversed) pendingBeans += beans;
      records.push({
        id: `${o.id}:${r.type}`,
        orderId: o.id,
        orderNo: o.orderNo || '',
        title: o.productTitle || o.title || '订单分账',
        platform: o.platform || '',
        role: r.type,
        roleLabel: ROLE_LABELS[r.type] || '分账收益',
        beans,
        yuan: yuan(beans),
        status: o.status,
        statusLabel: reversed ? '已撤销' : (STATUS_LABELS[o.status] || o.status || '处理中'),
        createdAt: o.createdAt || null,
        creditedAt: o.creditedAt || null
      });
    }
  }
  records.sort((a, b) => ((b.creditedAt || b.createdAt || 0) - (a.creditedAt || a.createdAt || 0)));
  const withdrawals = (await ctx.store.findBy('withdraws', 'userId', user.id))
    .slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  const payouts = withdrawals.map(w => ({
    id: w.id,
    amountYuan: yuan(w.amountCents),
    netYuan: yuan(w.netCents),
    status: w.status,
    statusLabel: ({ pending: '待审核', approved: '待打款', paying: '打款中', paid: '已到账', failed: '打款失败', rejected: '已驳回', cancelled: '已撤销' })[w.status] || w.status,
    payoutChannel: w.payoutChannel || (w.autoPayout ? 'wechat_transfer' : 'manual'),
    auto: !!w.autoPayout,
    createdAt: w.createdAt || null,
    paidAt: w.paidAt || null
  }));
  const autoPayoutReady = !!(rules.autoPayoutEnabled && wechatTransfer.isConfigured(ctx.config));
  const receiverRec = await ctx.store.get(RECEIVER_TABLE, user.id).catch(() => null);
  const receiverBound = !!(receiverRec && receiverRec.status === 'added');
  return {
    config: {
      enabled: !!config.enabled,
      mode: config.mode,
      modeLabel: config.mode === 'auto' ? '自动分账' : '手动分账',
      autoPayoutEnabled: !!(config.autoPayoutEnabled || rules.autoPayoutEnabled),
      autoPayoutReady,
      autoPayoutMaxCents: rules.autoPayoutMaxCents || config.autoPayoutMaxCents,
      profitSharingReady: wechatProfitSharing.isConfigured(ctx.config),
      receiverBound,
      receiverRequired: wechatProfitSharing.isConfigured(ctx.config),
      receiversCount: Array.isArray(config.receivers) ? config.receivers.length : 0,
      note: config.note || '分账与提现均以订单最终结算及风控审核为准'
    },
    summary: {
      totalBeans,
      totalYuan: yuan(totalBeans),
      pendingBeans,
      pendingYuan: yuan(pendingBeans),
      recordsCount: records.length,
      payoutsCount: payouts.length
    },
    records: records.slice(0, 200),
    payouts: payouts.slice(0, 50),
    updatedAt: config.updatedAt || null
  };
}

module.exports = {
  PARAM_KEY, RECEIVER_TABLE, DEFAULT_CONFIG, ROLE_LABELS,
  getProfitSharingConfig, normalizeConfig, normalizeReceivers,
  adminGetConfig, updateProfitSharingConfig, userOverview,
  getReceiverStatus, bindReceiverForWithdraw, removePromoterReceiverOnBan
};
