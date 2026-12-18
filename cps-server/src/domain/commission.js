'use strict';

/**
 * 分润引擎（内部，不对外展示）。
 * 所有金额均为「分」整数；系数使用整数基点（bps，10000 = 100%），避免浮点误差。
 *
 * 规则（v2 单层分佣）：
 * - 自购返现：所有用户自购均按 rSelf 返现（默认 35% C，不要求开通推客，开通/加团后自购不变）。
 * - 分享佣金：仅已开通推客且未冻结的分享人可获得；
 *   未加团分享按 rShareNormal（默认 20%/25%/30%），加团分享按 rShareTeam（默认 25%/30%/35%）。
 * - 团长管理奖：团内订单额外 rLeader（默认 10%），团长为买家或分享人时不重复发放。
 * - 单层分佣：A 分享给 B，B 下单后 A 得分享佣金；B 分享给 C，C 下单只与 B 有关，A 不再获得任何分佣。
 * - 硬约束：普通订单整链 <= capNormalBps（默认 65% C）；团内订单整链 <= capTeamBps（默认 75% C）；
 *   超限按 活动加码 → 团长管理奖 → 分享佣金 → 自购返现 顺序削减，尾差归平台。
 */
const DEFAULT_CONFIG = Object.freeze({
  version: 2,
  rSelf: { 1: 3500, 2: 3500, 3: 3500 },          // 自购 35%（所有等级统一，开通推客后不变）
  rSelfTeam: { 1: 3500, 2: 3500, 3: 3500 },      // 兼容字段，与 rSelf 一致
  rShareNormal: { 1: 2000, 2: 2500, 3: 3000 },   // 未加团分享 20% / 25% / 30%
  rShareTeam: { 1: 2500, 2: 3000, 3: 3500 },     // 加团分享 25% / 30% / 35%
  rShare: { 1: 2000, 2: 2500, 3: 3000 },         // 兼容别名 = rShareNormal
  rLeader: 1000,                                  // 团长管理奖 10%
  capNormalBps: 6500,                             // 普通订单封顶 65% C
  capTeamBps: 7500,                               // 团内订单封顶 75% C
  leaderSystemEnabled: true,
  activityRateBps: 0,
  applyMinOrders30d: 50,
  applyMinNetCCents30d: 80000,
  monthlyMinOrders: 100,
  monthlyMinNetCCents: 150000,
  teamLockDays: 30,
  teamExitCooldownDays: 30
});

const LEVELS = [1, 2, 3];
const BPS = 10000;

function levelBps(map, level) {
  const lv = Number(level) || 1;
  if (map[lv] === undefined) throw new Error(`未知等级 ${level}`);
  return Number(map[lv]);
}

function readBpsMap(input, key, fallback) {
  const src = input && input[key];
  return {
    1: Number((src && src[1]) ?? fallback[1]),
    2: Number((src && src[2]) ?? fallback[2]),
    3: Number((src && src[3]) ?? fallback[3])
  };
}

/** 单人佣金覆盖值合法性校验（0~50% C 整数基点） */
function normalizeOverrideBps(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 5000) return NaN;
  return n;
}

/**
 * 校验配置；不合法抛出错误（保存 / 发布 / 每单计算时执行）
 */
function validateConfig(cfg) {
  const errors = [];
  const c = normalizeConfig({ ...DEFAULT_CONFIG, ...cfg });
  for (const lv of LEVELS) {
    const rs = Number(c.rSelf[lv]);
    const rn = Number(c.rShareNormal[lv]);
    const rt = Number(c.rShareTeam[lv]);
    if (!Number.isInteger(rs) || rs < 0 || rs > 5000) errors.push(`Lv${lv} 自购返现比例必须在 0~50%`);
    if (!Number.isInteger(rn) || rn < 0 || rn > 4500) errors.push(`Lv${lv} 未加团分享比例必须在 0~45%`);
    if (!Number.isInteger(rt) || rt < 0 || rt > 5000) errors.push(`Lv${lv} 加团分享比例必须在 0~50%`);
    if (rt < rn) errors.push(`Lv${lv} 加团分享比例不能低于未加团分享比例`);
  }
  if (!Number.isInteger(Number(c.rLeader)) || Number(c.rLeader) < 0 || Number(c.rLeader) > 3000) errors.push('团长管理奖必须在 0~30%');
  const capN = Number(c.capNormalBps);
  const capT = Number(c.capTeamBps);
  if (!Number.isInteger(capN) || capN < 5000 || capN > 8000) errors.push('普通订单封顶必须在 50%~80% C');
  if (!Number.isInteger(capT) || capT < 5000 || capT > 9500) errors.push('团内订单封顶必须在 50%~95% C');
  if (capT < capN) errors.push('团内订单封顶不能低于普通订单封顶');
  if (!(Number(c.activityRateBps) >= 0 && Number(c.activityRateBps) <= 1000)) errors.push('活动加码系数不合法');
  return { ok: errors.length === 0, errors, config: c };
}

function normalizeConfig(input = {}) {
  const base = DEFAULT_CONFIG;
  const rSelf = readBpsMap(input, 'rSelf', base.rSelf);
  const rSelfTeam = { ...rSelf }; // 自购不因加团/开通变化，兼容字段始终跟随 rSelf
  let rShareNormal;
  if (input && input.rShareNormal !== undefined) rShareNormal = readBpsMap(input, 'rShareNormal', base.rShareNormal);
  else if (input && input.rShare !== undefined) rShareNormal = readBpsMap(input, 'rShare', base.rShareNormal);
  else rShareNormal = { ...base.rShareNormal };
  let rShareTeam;
  if (input && input.rShareTeam !== undefined) rShareTeam = readBpsMap(input, 'rShareTeam', base.rShareTeam);
  else if (input && input.rShareNormal !== undefined) rShareTeam = { ...base.rShareTeam };
  else if (input && input.rShare !== undefined) rShareTeam = { ...rShareNormal };
  else rShareTeam = { ...base.rShareTeam };
  return {
    version: Number(input.version || base.version),
    rSelf,
    rSelfTeam,
    rShareNormal,
    rShareTeam,
    rShare: { ...rShareNormal },
    rLeader: Number(input.rLeader ?? base.rLeader),
    capNormalBps: Number(input.capNormalBps ?? base.capNormalBps),
    capTeamBps: Number(input.capTeamBps ?? base.capTeamBps),
    leaderSystemEnabled: input.leaderSystemEnabled === undefined ? base.leaderSystemEnabled : !!input.leaderSystemEnabled,
    activityRateBps: Number(input.activityRateBps ?? base.activityRateBps),
    applyMinOrders30d: Number(input.applyMinOrders30d ?? base.applyMinOrders30d),
    applyMinNetCCents30d: Number(input.applyMinNetCCents30d ?? base.applyMinNetCCents30d),
    monthlyMinOrders: Number(input.monthlyMinOrders ?? base.monthlyMinOrders),
    monthlyMinNetCCents: Number(input.monthlyMinNetCCents ?? base.monthlyMinNetCCents),
    teamLockDays: Number(input.teamLockDays ?? base.teamLockDays),
    teamExitCooldownDays: Number(input.teamExitCooldownDays ?? base.teamExitCooldownDays)
  };
}

function floorBps(amountCents, bps) {
  return Math.floor((amountCents * bps) / BPS);
}

function overrideBps(override, field) {
  if (!override || typeof override !== 'object') return null;
  const n = normalizeOverrideBps(override[field]);
  if (!Number.isInteger(n)) return null;
  if (override.expiresAt && Number(override.expiresAt) <= Date.now()) return null;
  return n;
}

/**
 * 计算一笔订单的不可变分润快照。
 * 输入：
 *  - netCCents: 净佣金 C（分），必须 >= 0 整数
 *  - orderTypeHint / team: { id, leaderId, leaderLevel, leaderQualified, leaderFrozen }
 *  - buyer: { id, level, opened, frozen, isTeamMember, isLeaderOfTeam, override? }
 *  - sharer: { id, level, opened, frozen, isTeamMember, isLeaderOfTeam, override? } | null
 *  - config: 已发布分润配置
 *  - attributed: boolean（无法归因 / 仅导购场景为 false）
 *  - riskBlocked: boolean（风控冻结整单）
 */
function computeCommission(input) {
  const cfg = normalizeConfig(input.config || {});
  const checks = validateConfig(cfg);
  if (!checks.ok) {
    return { ok: false, suspend: true, reason: 'CONFIG_INVALID', errors: checks.errors, snapshot: null };
  }
  const C = input.netCCents;
  if (!Number.isInteger(C) || C < 0) {
    return { ok: false, suspend: true, reason: 'INVALID_NET_COMMISSION', snapshot: null };
  }
  const errors = [];
  const notes = [];
  const buyer = input.buyer || {};
  const sharer = input.sharer || null;
  const attributed = input.attributed !== false;
  const configVersion = input.configVersion || cfg.version || 1;

  if (!attributed) {
    notes.push('UNATTRIBUTED_GUIDE_ONLY');
  }
  const buyerId = buyer.id || null;
  const sharerId = sharer && sharer.id ? sharer.id : null;
  if (buyerId && sharerId && buyerId === sharerId) {
    notes.push('SELF_SHARE_TREATED_AS_SELF_PURCHASE');
  }
  const effectiveSharer = (sharer && sharer.id && buyerId && sharer.id === buyerId) ? null : sharer;

  // 团队资格与订单类型
  const leaderSystemOn = cfg.leaderSystemEnabled !== false;
  const teamInfo = input.team || null;
  const teamLeaderId = teamInfo && teamInfo.leaderId ? teamInfo.leaderId : null;
  const leaderEligible = !!(leaderSystemOn && teamInfo && teamLeaderId && teamInfo.leaderQualified && !teamInfo.leaderFrozen);

  const buyerIsMember = !!(buyer.isTeamMember || buyer.isLeaderOfTeam);
  const sharerIsMember = !!(effectiveSharer && (effectiveSharer.isTeamMember || effectiveSharer.isLeaderOfTeam));
  const isTeamOrder = !!(leaderEligible && teamInfo && (buyerIsMember || sharerIsMember));
  const useTeamShare = !!(isTeamOrder && sharerIsMember);

  // 角色合法性校验
  if (effectiveSharer && teamLeaderId && effectiveSharer.id === teamLeaderId && buyerIsMember) {
    notes.push('LEADER_DIRECT_SHARE_NO_AWARD');
  }
  if (teamLeaderId && buyerId === teamLeaderId) notes.push('LEADER_SELF_PURCHASE_NO_AWARD');

  // 自购返现：所有用户均可获得（未开通推客也享有；开通/加团后自购不变）；仅风控冻结或无法归因时不发
  const buyerFrozen = !!buyer.frozen;
  let buyerSelf = 0;
  let buyerRate = 0;
  let buyerRateType = 'none';
  if (!input.riskBlocked && attributed && !buyerFrozen) {
    const ov = overrideBps(buyer.override, 'rSelfBps');
    buyerRate = ov !== null ? ov : levelBps(cfg.rSelf, buyer.level);
    buyerRateType = ov !== null ? 'r_self_override' : 'r_self';
    buyerSelf = floorBps(C, buyerRate);
  } else if (buyerFrozen) {
    notes.push('BUYER_FROZEN_NO_SELF_REBATE');
  }

  // 分享佣金：必须已开通推客且未冻结；加团分享使用 rShareTeam，未加团使用 rShareNormal
  const sharerOpened = !!(effectiveSharer && effectiveSharer.opened && !effectiveSharer.frozen);
  let sharerCommission = 0;
  let sharerRate = 0;
  let sharerRateType = 'none';
  if (!input.riskBlocked && attributed && sharerOpened && effectiveSharer) {
    const ovNormal = overrideBps(effectiveSharer.override, 'rShareBps');
    const ovTeam = overrideBps(effectiveSharer.override, 'rShareTeamBps');
    if (useTeamShare) {
      const ov = ovTeam !== null ? ovTeam : ovNormal;
      sharerRate = ov !== null ? ov : levelBps(cfg.rShareTeam, effectiveSharer.level);
      sharerRateType = ov !== null ? 'r_share_team_override' : 'r_share_team';
    } else {
      sharerRate = ovNormal !== null ? ovNormal : levelBps(cfg.rShareNormal, effectiveSharer.level);
      sharerRateType = ovNormal !== null ? 'r_share_override' : 'r_share_normal';
    }
    sharerCommission = floorBps(C, sharerRate);
  } else if (effectiveSharer && !effectiveSharer.opened) {
    notes.push('SHARER_NOT_OPENED_NO_COMMISSION');
  } else if (effectiveSharer && effectiveSharer.frozen) {
    notes.push('SHARER_FROZEN_RISK_AUDIT');
  }

  let leaderAward = 0;
  let leaderRate = 0;
  const leaderIsBuyer = !!(teamLeaderId && buyerId === teamLeaderId);
  const leaderIsSharer = !!(teamLeaderId && effectiveSharer && effectiveSharer.id === teamLeaderId);
  if (isTeamOrder && teamLeaderId && !input.riskBlocked && attributed && !leaderIsBuyer && !leaderIsSharer) {
    // 团员自购 / 团员分享产生订单 → 团长管理奖（团长自己分享不叠加）
    if (buyerIsMember || sharerIsMember) {
      leaderRate = cfg.rLeader;
      leaderAward = floorBps(C, leaderRate);
    }
  }

  let activityBonus = 0;
  if (!input.riskBlocked && attributed && cfg.activityRateBps > 0 && input.activityEligible) {
    activityBonus = floorBps(C, cfg.activityRateBps);
  }

  const capBps = isTeamOrder ? cfg.capTeamBps : cfg.capNormalBps;
  const capCents = floorBps(C, capBps);
  let chainTotal = buyerSelf + sharerCommission + leaderAward + activityBonus;
  const reductionTrace = [];
  let suspended = false;

  // 超限削减顺序：活动加码 → 团长管理奖 → 分享佣金 → 自购返现（尽量保护普通用户自购感知）；仍超限则挂起
  if (chainTotal > capCents) {
    const over = () => chainTotal > capCents;
    if (over() && activityBonus > 0) {
      const cut = Math.min(activityBonus, chainTotal - capCents);
      activityBonus -= cut; chainTotal -= cut; reductionTrace.push({ target: 'activityBonus', cut });
    }
    if (over() && leaderAward > 0) {
      const cut = Math.min(leaderAward, chainTotal - capCents);
      leaderAward -= cut; chainTotal -= cut; reductionTrace.push({ target: 'leaderAward', cut });
    }
    if (over() && sharerCommission > 0) {
      const cut = Math.min(sharerCommission, chainTotal - capCents);
      sharerCommission -= cut; chainTotal -= cut; reductionTrace.push({ target: 'sharerCommission', cut });
    }
    if (over() && buyerSelf > 0) {
      const cut = Math.min(buyerSelf, chainTotal - capCents);
      buyerSelf -= cut; chainTotal -= cut; reductionTrace.push({ target: 'buyerSelf', cut });
    }
    if (chainTotal > capCents) {
      suspended = true;
      errors.push('CAP_EXCEEDED_AFTER_REDUCTION');
    }
  }

  const platformRetention = C - chainTotal;
  if (platformRetention < 0) {
    suspended = true;
    errors.push('NEGATIVE_PLATFORM_RETENTION');
  }
  if (chainTotal + platformRetention !== C) {
    suspended = true;
    errors.push('CHAIN_SUM_MISMATCH');
  }
  if (chainTotal > floorBps(C, capBps)) {
    suspended = true;
    errors.push('CAP_VIOLATION');
  }
  if (effectiveSharer && buyerId && effectiveSharer.id === buyerId) {
    suspended = true;
    errors.push('BUYER_SHARER_SAME');
  }
  if (input.riskBlocked) notes.push('RISK_BLOCKED_ORDER');

  const roles = [];
  if (buyerSelf > 0) roles.push({ role: 'buyer', userId: buyerId, type: 'buyer_self', amountCents: buyerSelf, beans: buyerSelf, rateBps: buyerRate, rateType: buyerRateType, level: buyer.level || 1 });
  if (sharerCommission > 0) roles.push({ role: 'sharer', userId: effectiveSharer.id, type: 'share', amountCents: sharerCommission, beans: sharerCommission, rateBps: sharerRate, rateType: sharerRateType, level: effectiveSharer.level || 1 });
  if (leaderAward > 0) roles.push({ role: 'leader', userId: teamLeaderId, type: 'leader_award', amountCents: leaderAward, beans: leaderAward, rateBps: leaderRate, rateType: 'r_leader', level: teamInfo.leaderLevel || 3 });

  const snapshot = {
    netCCents: C,
    orderType: isTeamOrder ? 'team' : 'normal',
    teamId: isTeamOrder ? teamInfo.id : null,
    leaderId: isTeamOrder ? teamLeaderId : null,
    buyerId,
    buyerLevel: buyer.level || 1,
    buyerOpened: !!buyer.opened,
    sharerId: effectiveSharer ? effectiveSharer.id : null,
    sharerLevel: effectiveSharer ? (effectiveSharer.level || 1) : null,
    buyerSelfCents: buyerSelf,
    sharerCommissionCents: sharerCommission,
    leaderAwardCents: leaderAward,
    activityBonusCents: activityBonus,
    chainTotalCents: chainTotal,
    platformRetentionCents: platformRetention,
    capBps,
    capCents,
    buyerRateBps: buyerRate,
    buyerRateType,
    sharerRateBps: sharerRate,
    sharerRateType,
    leaderRateBps: leaderRate,
    roles,
    reductionTrace,
    notes,
    configVersion,
    checks: { ok: errors.length === 0 && !suspended, errors },
    calculatedAt: input.nowMs || Date.now()
  };

  return { ok: errors.length === 0 && !suspended, suspended, reason: suspended ? (errors[0] || 'SUSPENDED') : null, errors, notes, snapshot };
}

module.exports = { DEFAULT_CONFIG, BPS, LEVELS, validateConfig, normalizeConfig, computeCommission, floorBps };
