'use strict';

/**
 * 分润引擎（内部，不对外展示）。
 * 所有金额均为「分」整数；系数使用整数基点（bps，10000 = 100%），避免浮点误差。
 *
 * 规则（v5 单层分佣，团长/区域代理津贴按已分佣基数抽成）：
 * - 自购返现：所有用户自购均按 rSelf 返现（默认 45% C，不要求开通推客，开通/加团/角色身份不改变自购比例）。
 * - 分享佣金：仅已开通推客且未冻结的分享人可获得；按分享人等级 Lv1 20% / Lv2 25% / Lv3 30% 结算（团长、区域代理本人分享同样按等级）。
 * - 团长管理津贴：团内团员自购或团员分享产生的订单，团长额外获得「自购返利 + 分享佣金」合计的 5%（默认 rLeader）；
 *   团长本人购买或本人分享不重复发放。
 * - 区域代理津贴：授权城市内本地生活有效订单，区域代理获得「自购返利 + 分享佣金 + 团长管理津贴」合计的 10%（默认 rRegional）；
 *   不是按订单净佣金 C 或平台留存计算，也不是平台额外补贴；代理本人购买或分享不发放；代理兼团长时不重复发团长津贴。
 * - 单层分佣：A 分享给 B，B 下单后 A 得分享佣金；B 分享给 C，C 下单只与 B 有关，A 不再获得任何分佣。
 * - 硬约束：普通订单整链 <= capNormalBps（默认 75% C）；团内订单 <= capTeamBps（默认 80% C）；区域代理城市本地生活订单 <= capRegionalBps（默认 90% C，平台留存 ≥10%）；
 *   超限按 活动加码 → 团长管理奖 → 区域代理津贴 → 分享佣金 → 自购返现 顺序削减，尾差归平台。
 * - 不返利场景（电影票、软件会员、大牌在线点单、打车加油、快递寄件等）整单所有角色为 0，平台保留全部净佣金。
 */
const DEFAULT_CONFIG = Object.freeze({
  version: 5,
  rSelf: { 1: 4500, 2: 4500, 3: 4500 },          // 自购返利 45%（所有等级统一，开通推客/角色后不变）
  rSelfTeam: { 1: 4500, 2: 4500, 3: 4500 },      // 兼容字段，与 rSelf 一致
  rShareNormal: { 1: 2000, 2: 2500, 3: 3000 },   // 分享返佣 Lv1 20% / Lv2 25% / Lv3 30%
  rShareTeam: { 1: 2000, 2: 2500, 3: 3000 },     // 团内分享与普通分享同按等级（20/25/30%）
  rShare: { 1: 2000, 2: 2500, 3: 3000 },         // 兼容别名 = rShareNormal
  rLeader: 500,                                   // 团长管理津贴 5%（团内订单自购返利 + 分享佣金合计为基数）
  rRegional: 1000,                                // 区域代理津贴 10%（按自购返利 + 分享佣金 + 团长管理津贴合计为基数）
  rEmployeeOrder: 3500,                           // 员工消费贡献 35%（归集到所属团长/代理）
  rEmployeeExpand: 2000,                          // 员工拓展贡献 20%（归集到所属团长/代理）
  rRoleShare: 3000,                               // 兼容字段（角色分享已按等级 20/25/30% 计算）
  capNormalBps: 7500,                             // 普通订单封顶 75% C（自购45%+分享30%）
  capTeamBps: 8000,                               // 团内订单封顶 80% C（自购45%+分享30%+团长5%）
  capRegionalBps: 9000,                           // 区域代理城市本地生活订单封顶 90% C（平台留存 ≥10%）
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
  if (!Number.isInteger(Number(c.rLeader)) || Number(c.rLeader) < 0 || Number(c.rLeader) > 3000) errors.push('团长管理津贴必须在 0~30%');
  if (!Number.isInteger(Number(c.rRegional)) || Number(c.rRegional) < 0 || Number(c.rRegional) > 1500) errors.push('区域代理津贴必须在 0~15%');
  if (!Number.isInteger(Number(c.rEmployeeOrder)) || Number(c.rEmployeeOrder) < 0 || Number(c.rEmployeeOrder) > 5000) errors.push('员工消费贡献比例必须在 0~50%');
  if (!Number.isInteger(Number(c.rEmployeeExpand)) || Number(c.rEmployeeExpand) < 0 || Number(c.rEmployeeExpand) > 4500) errors.push('员工拓展贡献比例必须在 0~45%');
  if (!Number.isInteger(Number(c.rRoleShare)) || Number(c.rRoleShare) < 0 || Number(c.rRoleShare) > 5000) errors.push('团长/代理分享比例必须在 0~50%');
  const capN = Number(c.capNormalBps);
  const capT = Number(c.capTeamBps);
  const capR = Number(c.capRegionalBps);
  if (!Number.isInteger(capN) || capN < 5000 || capN > 9000) errors.push('普通订单封顶必须在 50%~90% C');
  if (!Number.isInteger(capT) || capT < 5000 || capT > 9000) errors.push('团内订单封顶必须在 50%~90% C（平台留存不低于 10%）');
  if (!Number.isInteger(capR) || capR < 5000 || capR > 9000) errors.push('区域代理城市订单封顶必须在 50%~90% C（平台留存不低于 10%）');
  if (capT < capN) errors.push('团内订单封顶不能低于普通订单封顶');
  if (capR < capN) errors.push('区域代理城市订单封顶不能低于普通订单封顶');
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
    rRegional: Number(input.rRegional ?? base.rRegional),
    rEmployeeOrder: Number(input.rEmployeeOrder ?? base.rEmployeeOrder),
    rEmployeeExpand: Number(input.rEmployeeExpand ?? base.rEmployeeExpand),
    rRoleShare: Number(input.rRoleShare ?? base.rRoleShare),
    capNormalBps: Number(input.capNormalBps ?? base.capNormalBps),
    capTeamBps: Number(input.capTeamBps ?? base.capTeamBps),
    capRegionalBps: Number(input.capRegionalBps ?? base.capRegionalBps),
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

  // 不返利场景：电影票 / 软件会员 / 大牌在线点单 / 打车加油 / 快递寄件等（外卖团购优惠券下单正常返利）
  // 整单不返金豆，也不计团长管理津贴与区域代理津贴，平台保留全部净佣金
  if (input.rebateExcluded) {
    const reason = String(input.rebateExcludeReason || 'policy');
    // 不返利订单：不产生自购/分享/团长/区域代理任何分佣
    const label = String(input.rebateExcludeLabel || '');
    notes.push(`REBATE_EXCLUDED_${reason.toUpperCase()}`);
    const snapshot = {
      netCCents: C,
      orderType: 'normal',
      teamId: null,
      leaderId: null,
      buyerId,
      buyerRole: buyer.role || 'user',
      buyerLevel: buyer.level || 1,
      buyerOpened: !!buyer.opened,
      sharerId: effectiveSharer ? effectiveSharer.id : null,
      sharerRole: effectiveSharer ? (effectiveSharer.role || 'user') : null,
      sharerLevel: effectiveSharer ? (effectiveSharer.level || 1) : null,
      buyerSelfCents: 0,
      sharerCommissionCents: 0,
      leaderBaseCents: 0,
      leaderAwardCents: 0,
      regionalAwardCents: 0,
      regionalBaseCents: 0,
      regionalAgentId: null,
      regionalCityCode: null,
      employeeContributionCents: 0,
      employeeOrderContributionCents: 0,
      employeeExpandContributionCents: 0,
      employeeId: null,
      employeeOwnerType: null,
      employeeOwnerId: null,
      activityBonusCents: 0,
      chainTotalCents: 0,
      platformRetentionCents: C,
      capBps: 0,
      capCents: 0,
      buyerRateBps: 0,
      buyerRateType: 'rebate_excluded',
      sharerRateBps: 0,
      sharerRateType: 'rebate_excluded',
      leaderRateBps: 0,
      regionalRateBps: 0,
      roles: [],
      reductionTrace: [],
      notes,
      configVersion,
      rebateExcluded: true,
      rebateExcludeReason: reason,
      rebateExcludeLabel: label,
      checks: { ok: true, errors: [] },
      calculatedAt: input.nowMs || Date.now()
    };
    return { ok: true, suspended: false, reason: null, errors: [], notes, snapshot };
  }

  // 四级角色扩展：员工贡献归集 & 区域代理津贴
  const employee = input.employee || null;
  const empBuyer = employee && employee.buyer && employee.buyer.ownerId ? employee.buyer : null;
  const empSharer = employee && employee.sharer && employee.sharer.ownerId ? employee.sharer : null;
  const employeeSharerActive = !!(empSharer && effectiveSharer && (
    empSharer.employeeUserId ? empSharer.employeeUserId === effectiveSharer.id
      : (empSharer.employeeId ? empSharer.employeeId === effectiveSharer.id : true)
  ));
  const regional = input.regional && input.regional.agentUserId ? input.regional : null;
  const regionalAgentId = regional ? String(regional.agentUserId) : null;
  const regionalCityCode = regional && regional.cityCode ? String(regional.cityCode) : null;
  let regionalRate = regional ? Number(cfg.rRegional || 0) : 0;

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
    if (empBuyer) {
      // 员工自购：原自购返现按员工消费贡献归集到所属团长/代理，员工本人不展示佣金
      buyerRate = Number(cfg.rEmployeeOrder || 3500);
      buyerRateType = 'employee_order';
      buyerSelf = floorBps(C, buyerRate);
      notes.push('EMPLOYEE_ORDER_CONTRIBUTION_TO_ORG');
    } else {
      const ov = overrideBps(buyer.override, 'rSelfBps');
      buyerRate = ov !== null ? ov : levelBps(cfg.rSelf, buyer.level);
      buyerRateType = ov !== null ? 'r_self_override' : 'r_self';
      buyerSelf = floorBps(C, buyerRate);
    }
  } else if (buyerFrozen) {
    notes.push('BUYER_FROZEN_NO_SELF_REBATE');
  }

  // 分享佣金：必须已开通推客且未冻结（团长/区域代理视为已开通）；加团分享使用 rShareTeam，未加团使用 rShareNormal
  const roleShareEligible = !!(effectiveSharer && (effectiveSharer.role === 'leader' || effectiveSharer.role === 'region_agent'));
  const sharerOpened = !!(effectiveSharer && (((effectiveSharer.opened || roleShareEligible) && !effectiveSharer.frozen) || (employeeSharerActive && !effectiveSharer.frozen)));
  let sharerCommission = 0;
  let sharerRate = 0;
  let sharerRateType = 'none';
  if (!input.riskBlocked && attributed && sharerOpened && effectiveSharer) {
    if (employeeSharerActive) {
      // 员工拓展：分享佣金按员工拓展贡献归集到所属团长/代理
      sharerRate = Number(cfg.rEmployeeExpand || 2000);
      sharerRateType = 'employee_expand';
      notes.push('EMPLOYEE_EXPAND_CONTRIBUTION_TO_ORG');
    } else {
      const ovNormal = overrideBps(effectiveSharer.override, 'rShareBps');
      const ovTeam = overrideBps(effectiveSharer.override, 'rShareTeamBps');
      // 分享返佣统一按分享人等级 Lv1 20% / Lv2 25% / Lv3 30%（团长/区域代理本人分享同样按等级）
      if (useTeamShare) {
        const ov = ovTeam !== null ? ovTeam : ovNormal;
        sharerRate = ov !== null ? ov : levelBps(cfg.rShareTeam, effectiveSharer.level);
        sharerRateType = ov !== null ? 'r_share_team_override' : 'r_share_team';
      } else {
        sharerRate = ovNormal !== null ? ovNormal : levelBps(cfg.rShareNormal, effectiveSharer.level);
        sharerRateType = ovNormal !== null ? 'r_share_override' : 'r_share_normal';
      }
    }
    sharerCommission = floorBps(C, sharerRate);
  } else if (effectiveSharer && !effectiveSharer.opened && !roleShareEligible) {
    notes.push('SHARER_NOT_OPENED_NO_COMMISSION');
  } else if (effectiveSharer && effectiveSharer.frozen) {
    notes.push('SHARER_FROZEN_RISK_AUDIT');
  }

  let leaderAward = 0;
  let leaderBase = 0;
  let leaderRate = 0;
  const leaderIsBuyer = !!(teamLeaderId && buyerId === teamLeaderId);
  const leaderIsSharer = !!(teamLeaderId && effectiveSharer && effectiveSharer.id === teamLeaderId);
  if (isTeamOrder && teamLeaderId && !input.riskBlocked && attributed && !leaderIsBuyer && !leaderIsSharer) {
    // 团员自购 / 团员分享产生订单 → 团长管理奖（团长自己分享不叠加）
    if (buyerIsMember || sharerIsMember) {
      leaderRate = cfg.rLeader;
      leaderBase = buyerSelf + sharerCommission;
      if (leaderRate > 0 && leaderBase > 0) leaderAward = floorBps(leaderBase, leaderRate);
    }
  }

  // 区域代理津贴：仅本地生活且门店城市有生效中的区域代理；代理本人购买/分享不发；代理兼团长时不重复拿团长奖。
  // v5 口径：区域代理津贴 = 平台实际分给用户/推客/团长的佣金（自购返利 + 分享佣金 + 团长管理津贴）× 区域比例（默认 10%），
  // 不是按订单净佣金 C 或平台留存计算，也不含区域代理自身津贴/活动加码。
  let regionalAward = 0;
  let regionalBase = 0;
  const regionalIsBuyerOrSharer = !!(regionalAgentId && (
    (buyerId && buyerId === regionalAgentId)
    || (effectiveSharer && effectiveSharer.id === regionalAgentId)
  ));
  const regionalEligible = !!(regional && regionalAgentId && !input.riskBlocked && attributed && !regionalIsBuyerOrSharer);
  if (regionalEligible) {
    if (teamLeaderId && teamLeaderId === regionalAgentId && leaderAward > 0) {
      // 区域代理商同时是该团团长：只拿区域代理津贴，不重复拿团长管理奖
      notes.push('REGIONAL_AGENT_NO_DUPLICATE_LEADER_AWARD');
      leaderAward = 0;
      leaderBase = 0;
      leaderRate = 0;
    }
    regionalBase = buyerSelf + sharerCommission + leaderAward;
    if (regionalRate > 0 && regionalBase > 0) {
      regionalAward = floorBps(regionalBase, regionalRate);
      notes.push('REGIONAL_AWARD_ON_DISTRIBUTED_COMMISSION');
    }
  }

  let activityBonus = 0;
  if (!input.riskBlocked && attributed && cfg.activityRateBps > 0 && input.activityEligible) {
    activityBonus = floorBps(C, cfg.activityRateBps);
  }

  // 封顶口径：普通订单 75% C；团内订单 80% C；区域代理城市本地生活订单 90% C，平台至少留存 10%
  const buyerIsRole = !!(buyer.role === 'leader' || buyer.role === 'region_agent');
  const roleInvolved = isTeamOrder || roleShareEligible || buyerIsRole || regionalAward > 0;
  let capBps = roleInvolved ? Number(cfg.capTeamBps || 8000) : cfg.capNormalBps;
  if (regionalAward > 0) capBps = Math.max(capBps, Number(cfg.capRegionalBps || cfg.capTeamBps || 8000));
  const capCents = floorBps(C, capBps);
  let chainTotal = buyerSelf + sharerCommission + leaderAward + regionalAward + activityBonus;
  const reductionTrace = [];
  let suspended = false;

  // 超限削减顺序：活动加码 → 团长管理奖 → 区域运营奖 → 分享佣金 → 自购返现（尽量保护普通用户自购感知）；仍超限则挂起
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
    if (over() && regionalAward > 0) {
      const cut = Math.min(regionalAward, chainTotal - capCents);
      regionalAward -= cut; chainTotal -= cut; reductionTrace.push({ target: 'regionalAward', cut });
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
  const employeeOrderContributionCents = (empBuyer && buyerSelf > 0) ? buyerSelf : 0;
  const employeeExpandContributionCents = (employeeSharerActive && sharerCommission > 0) ? sharerCommission : 0;
  if (buyerSelf > 0) {
    if (empBuyer) {
      roles.push({
        role: 'owner', userId: empBuyer.ownerId, type: 'employee_contribution', subKey: 'order',
        amountCents: buyerSelf, beans: buyerSelf, rateBps: buyerRate, rateType: 'employee_order', level: buyer.level || 1,
        orgType: empBuyer.orgType || empBuyer.ownerType || 'leader', orgId: empBuyer.orgId || empBuyer.ownerId,
        employeeId: empBuyer.employeeId || buyerId
      });
    } else {
      roles.push({ role: 'buyer', userId: buyerId, type: 'buyer_self', amountCents: buyerSelf, beans: buyerSelf, rateBps: buyerRate, rateType: buyerRateType, level: buyer.level || 1 });
    }
  }
  if (sharerCommission > 0) {
    if (employeeSharerActive) {
      roles.push({
        role: 'owner', userId: empSharer.ownerId, type: 'employee_contribution', subKey: 'expand',
        amountCents: sharerCommission, beans: sharerCommission, rateBps: sharerRate, rateType: 'employee_expand', level: effectiveSharer.level || 1,
        orgType: empSharer.orgType || empSharer.ownerType || 'leader', orgId: empSharer.orgId || empSharer.ownerId,
        employeeId: empSharer.employeeId || effectiveSharer.id
      });
    } else {
      roles.push({ role: 'sharer', userId: effectiveSharer.id, type: 'share', amountCents: sharerCommission, beans: sharerCommission, rateBps: sharerRate, rateType: sharerRateType, level: effectiveSharer.level || 1 });
    }
  }
  if (leaderAward > 0) roles.push({ role: 'leader', userId: teamLeaderId, type: 'leader_award', amountCents: leaderAward, beans: leaderAward, rateBps: leaderRate, rateType: 'r_leader', level: teamInfo.leaderLevel || 3 });
  // 区域代理津贴仅用于后台对账与约定结算，不进入小程序金豆账户 / 待结算 / 提现（creditable:false, payoutMode:'offline'）
  if (regionalAward > 0) roles.push({
    role: 'agent', userId: regionalAgentId, type: 'regional_award', amountCents: regionalAward, beans: regionalAward,
    rateBps: regionalRate, rateType: 'r_regional', level: 3, cityCode: regionalCityCode, orgType: 'region_agent',
    orgId: (regional && regional.agentId) || regionalAgentId,
    creditable: false, payoutMode: 'offline'
  });

  const empOwner = empBuyer || (employeeSharerActive ? empSharer : null);
  const snapshot = {
    netCCents: C,
    orderType: isTeamOrder ? 'team' : 'normal',
    teamId: isTeamOrder ? teamInfo.id : null,
    leaderId: isTeamOrder ? teamLeaderId : null,
    buyerId,
    buyerRole: buyer.role || 'user',
    buyerLevel: buyer.level || 1,
    buyerOpened: !!buyer.opened,
    sharerId: effectiveSharer ? effectiveSharer.id : null,
    sharerRole: effectiveSharer ? (effectiveSharer.role || 'user') : null,
    sharerLevel: effectiveSharer ? (effectiveSharer.level || 1) : null,
    buyerSelfCents: buyerSelf,
    sharerCommissionCents: sharerCommission,
    leaderBaseCents: leaderBase,
    leaderAwardCents: leaderAward,
    regionalAwardCents: regionalAward,
    regionalBaseCents: regionalBase,
    regionalAgentId: regionalAward > 0 ? regionalAgentId : null,
    regionalCityCode: regionalAward > 0 ? regionalCityCode : null,
    employeeContributionCents: employeeOrderContributionCents + employeeExpandContributionCents,
    employeeOrderContributionCents,
    employeeExpandContributionCents,
    employeeId: empOwner ? (empOwner.employeeId || buyerId || (effectiveSharer ? effectiveSharer.id : null)) : null,
    employeeOwnerType: empOwner ? (empOwner.orgType || empOwner.ownerType || 'leader') : null,
    employeeOwnerId: empOwner ? (empOwner.orgId || empOwner.ownerId) : null,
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
    regionalRateBps: regionalRate,
    rebateExcluded: false,
    rebateExcludeReason: null,
    rebateExcludeLabel: '',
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
