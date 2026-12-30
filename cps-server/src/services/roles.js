'use strict';

/**
 * 四级角色与区域代理商体系：角色套餐、申请审核、城市代理、年度 KPI 与续费
 * 角色定义：normal 普通用户 → promoter 推客 → leader 团长 → region_agent 区域代理；employee 为组织内部员工
 */

const crypto = require('node:crypto');
const { badRequest, forbidden, notFound, conflict, newId, yuan, maskName, maskPhone, monthKey } = require('../util');
const { decryptField } = require('../security/crypto');
const { audit, getCommissionConfig } = require('./config');
const { normalizeConfig, validateConfig } = require('../domain/commission');
const { isFirstOrderStatus } = require('../domain/orders');
const cityCatalog = require('./cityCatalog');
const meituanCities = require('../data/meituanCities.json');

const ROLE_LABELS = { normal: '普通用户', promoter: '推客', leader: '团长', region_agent: '区域代理', employee: '员工' };
const CITY_LEVEL_LABELS = { first: '一线', new_first: '新一线', second: '二线', third: '三线及以下' };
const LOCAL_LIFE_SCENES = new Set(['waimai', 'groupbuy', 'hotel', 'ticket', 'instant']);
const PLAN_DAYS = 365;
const PLAN_SCHEMA_VERSION = 5;
// 不同城市等级年度考核标准（净佣金 C 目标 / 年度有效订单门槛），可在后台角色方案中分别调整
const CITY_ANNUAL_KPI = {
  first: { annualNetCCents: 3000000, minValidOrders: 6000 },
  new_first: { annualNetCCents: 2400000, minValidOrders: 5000 },
  second: { annualNetCCents: 1200000, minValidOrders: 3000 },
  third: { annualNetCCents: 600000, minValidOrders: 1800 }
};

const FIRST_CITIES = ['北京', '上海', '广州', '深圳'];
const NEW_FIRST_CITIES = ['成都', '杭州', '重庆', '武汉', '苏州', '西安', '南京', '长沙', '天津', '郑州', '东莞', '无锡', '宁波', '青岛', '合肥', '佛山'];
const SECOND_CITIES = ['昆明', '沈阳', '济南', '厦门', '福州', '温州', '金华', '哈尔滨', '大连', '贵阳', '南宁', '泉州', '石家庄', '长春', '南昌', '惠州', '常州', '嘉兴', '徐州', '南通', '太原', '保定', '珠海', '中山', '兰州', '临沂', '潍坊', '烟台', '绍兴', '乌鲁木齐', '呼和浩特', '海口', '银川', '西宁', '拉萨', '洛阳', '唐山', '扬州', '盐城', '台州', '漳州', '济宁', '泰安', '湖州', '赣州', '宜昌', '襄阳', '株洲', '岳阳', '揭阳', '汕头', '湛江', '江门', '肇庆', '柳州', '桂林', '遵义', '绵阳', '宜宾', '泸州', '南充', '乐山', '秦皇岛', '廊坊', '邯郸', '包头', '大庆', '吉林', '鞍山', '芜湖', '蚌埠', '安庆', '阜阳', '六安', '莆田', '三明', '龙岩', '宁德', '景德镇', '九江', '新余', '吉安', '宜春', '上饶', '淄博', '枣庄', '东营', '威海', '日照', '德州', '聊城', '滨州', '菏泽', '安阳', '新乡', '许昌', '南阳', '商丘', '信阳', '周口', '驻马店', '焦作', '开封', '平顶山', '黄石', '十堰', '荆州', '黄冈', '咸宁', '邵阳', '常德', '益阳', '郴州', '永州', '怀化', '娄底', '韶关', '梅州', '阳江', '云浮', '清远', '河源', '汕尾', '潮州', '茂名', '北海', '钦州', '贵港', '玉林', '百色', '三亚', '儋州', '曲靖', '大理', '丽江', '德阳', '广安', '达州', '眉山', '资阳', '宝鸡', '咸阳', '渭南', '延安', '汉中', '榆林', '天水', '酒泉', '鄂尔多斯', '呼伦贝尔', '齐齐哈尔', '牡丹江', '佳木斯', '鸡西', '双鸭山', '伊春', '七台河', '鹤岗', '黑河', '绥化', '锦州', '营口', '盘锦', '铁岭', '朝阳', '葫芦岛', '抚顺', '本溪', '丹东', '辽阳'];
const FIRST_SET = new Set(FIRST_CITIES);
const NEW_FIRST_SET = new Set(NEW_FIRST_CITIES);
const SECOND_SET = new Set(SECOND_CITIES);

function stripCitySuffix(name) {
  return String(name || '').trim().replace(/(特别行政区|自治州|地区|盟|市)$/g, '');
}
function normalizeCityName(name) {
  return stripCitySuffix(name).replace(/\s+/g, '');
}

function cityLevelOf(cityName) {
  const base = normalizeCityName(cityName);
  if (FIRST_SET.has(base)) return 'first';
  if (NEW_FIRST_SET.has(base)) return 'new_first';
  if (SECOND_SET.has(base)) return 'second';
  return 'third';
}

function isLocalLifeScene(scene) {
  return LOCAL_LIFE_SCENES.has(String(scene || ''));
}

function buildDefaultPlans() {
  const agentRates = { selfBps: 4500, shareBps: 3000, teamShareBps: 3000, leaderAwardBps: 500, regionalAwardBps: 1000, employeeOrderBps: 3500, employeeExpandBps: 2000 };
  const agentCaps = { orderCapBps: 7500, roleCapBps: 9000 };
  const agentCommon = { role: 'region_agent', periodDays: PLAN_DAYS, thresholds: { openedDays: 0, minLevel: 1, teamOrders90d: 0, teamGmv90d: 0 }, renewalRules: { discountRate: 0.7, fallback: 'full_price' }, rates: agentRates, caps: agentCaps };
  const mk = (key, level, priceCents, name) => ({
    key, role: 'region_agent', cityLevel: level, name, priceCents, periodDays: PLAN_DAYS,
    thresholds: { ...agentCommon.thresholds },
    annualKpi: { ...CITY_ANNUAL_KPI[level], requireNoViolation: true, requireNoDebt: true },
    renewalRules: { ...agentCommon.renewalRules }, rates: { ...agentRates }, caps: { ...agentCaps }, status: 'active'
  });
  return [
    {
      key: 'leader_annual', role: 'leader', cityLevel: null, name: '团长（年费）', priceCents: 19900, promoPriceCents: 9900, periodDays: PLAN_DAYS,
      thresholds: { openedDays: 30, minLevel: 2, teamOrders30d: 30, teamGmv30d: 1000000 },
      annualKpi: null, renewalRules: { discountRate: 1, fallback: 'full_price' },
      rates: { selfBps: 4500, shareBps: 3000, teamShareBps: 3000, leaderAwardBps: 500, regionalAwardBps: 0, employeeOrderBps: 3500, employeeExpandBps: 2000 },
      caps: { orderCapBps: 7500, roleCapBps: 8000 }, status: 'active'
    },
    mk('region_agent_first', 'first', 680000, '区域代理（一线）'),
    mk('region_agent_new_first', 'new_first', 680000, '区域代理（新一线）'),
    mk('region_agent_second', 'second', 398000, '区域代理（二线）'),
    mk('region_agent_third', 'third', 198000, '区域代理（三线及以下）')
  ];
}

const DEFAULT_TIER_PLANS = buildDefaultPlans();

async function ensureTierPlans(storeOrTx) {
  let items;
  if (typeof storeOrTx.query === 'function') items = ((await storeOrTx.query('tier_plans', { limit: 200 })).items || []);
  else items = await storeOrTx.list('tier_plans');
  const map = new Map((items || []).map(p => [p.key, p]));
  const now = Date.now();
  for (const plan of DEFAULT_TIER_PLANS) {
    const existing = map.get(plan.key);
    if (!existing) {
      const doc = await storeOrTx.insert('tier_plans', plan.key, { ...plan, version: PLAN_SCHEMA_VERSION, createdAt: now, updatedAt: now });
      map.set(plan.key, doc);
      continue;
    }
    if (Number(existing.version || 1) < PLAN_SCHEMA_VERSION) {
      // 方案结构升级：同步新分佣口径与分城市等级年度考核标准（仅升级旧版本方案，保留价格/名称/门槛等自定义项）
      const patch = {
        rates: { ...(existing.rates || {}), ...plan.rates },
        annualKpi: plan.annualKpi ? { ...(existing.annualKpi || {}), ...plan.annualKpi } : existing.annualKpi,
        version: PLAN_SCHEMA_VERSION, updatedAt: now, updatedBy: 'system-migration-v5'
      };
      const updated = await storeOrTx.update('tier_plans', existing.id, patch, { expectedVersion: existing._v });
      map.set(plan.key, updated);
    }
  }
  return map;
}

function publicPlan(p) {
  if (!p) return null;
  return {
    key: p.key, role: p.role, roleLabel: ROLE_LABELS[p.role] || p.role, cityLevel: p.cityLevel || null,
    cityLevelLabel: p.cityLevel ? CITY_LEVEL_LABELS[p.cityLevel] : null, name: p.name,
    priceCents: p.priceCents, priceYuan: yuan(p.priceCents), promoPriceCents: p.promoPriceCents || null, promoPriceYuan: p.promoPriceCents ? yuan(p.promoPriceCents) : null,
    periodDays: p.periodDays || PLAN_DAYS, thresholds: p.thresholds || {}, annualKpi: p.annualKpi || null,
    renewalRules: p.renewalRules || {}, rates: p.rates || {}, caps: p.caps || {}, status: p.status || 'active', version: p.version || 1
  };
}

async function getTierPlans(storeOrTx) {
  const map = await ensureTierPlans(storeOrTx);
  return Array.from(map.values()).map(publicPlan);
}

function planForRole(plans, role, cityLevel) {
  const list = Array.isArray(plans) ? plans : Array.from(plans.values());
  if (role === 'leader') return list.find(p => p.role === 'leader' && (p.status || 'active') === 'active') || null;
  if (role === 'region_agent') return list.find(p => p.role === 'region_agent' && p.cityLevel === cityLevel && (p.status || 'active') === 'active') || null;
  return null;
}

function cleanPlanPatch(input = {}) {
  const patch = {};
  const num = (v, min, max, label) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) throw badRequest(`${label}不合法`);
    return n;
  };
  if (input.name !== undefined) patch.name = String(input.name).trim().slice(0, 40) || '未命名方案';
  if (input.priceCents !== undefined) patch.priceCents = num(input.priceCents, 0, 100000000, '价格');
  if (input.promoPriceCents !== undefined) patch.promoPriceCents = input.promoPriceCents === null ? null : num(input.promoPriceCents, 0, 100000000, '活动价');
  if (input.periodDays !== undefined) patch.periodDays = num(input.periodDays, 1, 3660, '有效期天数');
  if (input.status !== undefined) patch.status = input.status === 'active' ? 'active' : 'inactive';
  if (input.thresholds && typeof input.thresholds === 'object') {
    const t = input.thresholds;
    patch.thresholds = {
      openedDays: num(t.openedDays ?? 0, 0, 3650, '开通天数门槛'),
      minLevel: num(t.minLevel ?? 1, 1, 5, '等级门槛'),
      teamOrders30d: num(t.teamOrders30d ?? 0, 0, 1000000, '近30天团队订单门槛'),
      teamGmv30d: num(t.teamGmv30d ?? 0, 0, 100000000000, '近30天团队GMV门槛'),
      teamOrders90d: num(t.teamOrders90d ?? 0, 0, 1000000, '近90天团队订单门槛'),
      teamGmv90d: num(t.teamGmv90d ?? 0, 0, 100000000000, '近90天团队GMV门槛')
    };
  }
  if (input.annualKpi !== undefined) {
    if (input.annualKpi === null) patch.annualKpi = null;
    else {
      const k = input.annualKpi;
      patch.annualKpi = {
        annualNetCCents: num(k.annualNetCCents ?? 0, 0, 100000000000, '年度净佣金目标'),
        minValidOrders: num(k.minValidOrders ?? 0, 0, 10000000, '年度有效订单门槛'),
        requireNoViolation: k.requireNoViolation !== false,
        requireNoDebt: k.requireNoDebt !== false
      };
    }
  }
  if (input.renewalRules && typeof input.renewalRules === 'object') {
    const r = input.renewalRules;
    const dr = Number(r.discountRate);
    if (!Number.isFinite(dr) || dr < 0.1 || dr > 1) throw badRequest('续费折扣率需在 0.1~1 之间');
    patch.renewalRules = { discountRate: Math.round(dr * 100) / 100, fallback: 'full_price' };
  }
  if (input.rates && typeof input.rates === 'object') {
    const r = input.rates;
    patch.rates = {
      selfBps: num(r.selfBps ?? 4500, 0, 5000, '自购比例'),
      shareBps: num(r.shareBps ?? 3000, 0, 5000, '分享比例'),
      teamShareBps: num(r.teamShareBps ?? 3000, 0, 5000, '团内分享比例'),
      leaderAwardBps: num(r.leaderAwardBps ?? 500, 0, 2000, '团长管理津贴比例'),
      regionalAwardBps: num(r.regionalAwardBps ?? 1000, 0, 1500, '区域代理津贴比例'),
      employeeOrderBps: num(r.employeeOrderBps ?? 3500, 0, 5000, '员工消费贡献比例'),
      employeeExpandBps: num(r.employeeExpandBps ?? 2000, 0, 4500, '员工拓展贡献比例')
    };
  }
  if (input.caps && typeof input.caps === 'object') {
    const c = input.caps;
    patch.caps = { orderCapBps: num(c.orderCapBps ?? 7500, 5000, 9000, '普通订单封顶'), roleCapBps: num(c.roleCapBps ?? 8000, 5000, 9000, '角色订单封顶') };
  }
  return patch;
}

async function saveTierPlan(ctx, actor, input = {}, meta = {}) {
  const key = String(input.key || '').trim();
  if (!key) throw badRequest('缺少方案标识');
  const { store } = ctx;
  return store.transaction(async (tx) => {
    const plans = await ensureTierPlans(tx);
    const plan = plans.get(key);
    if (!plan) throw notFound('角色方案不存在');
    const patch = cleanPlanPatch(input);
    const version = (plan.version || 1) + 1;
    const now = Date.now();
    const updated = await tx.update('tier_plans', plan.id, { ...patch, version, updatedAt: now, updatedBy: actor.id }, { expectedVersion: plan._v });
    await tx.insert('tier_plan_versions', `${key}:v${version}`, { planId: key, version, snapshot: publicPlan(updated), operatorId: actor.id, operatorName: actor.name || '', createdAt: now });
    // 方案中的分佣比例/封顶同步到实际生效的分润配置，避免“展示费率”与引擎计算口径不一致（仅同步该角色归属字段）
    let commissionSync = null;
    if ((patch.rates || patch.caps) && ['leader', 'region_agent'].includes(plan.role)) {
      const currentCfg = await getCommissionConfig(tx);
      const mergedRates = { ...(plan.rates || {}), ...(patch.rates || {}) };
      const mergedCaps = { ...(plan.caps || {}), ...(patch.caps || {}) };
      const nextCfg = { ...currentCfg };
      if (patch.rates) {
        const selfBps = Number(mergedRates.selfBps ?? 4500);
        nextCfg.rSelf = { 1: selfBps, 2: selfBps, 3: selfBps };
        nextCfg.rRoleShare = Number(mergedRates.shareBps ?? 3000);
        nextCfg.rEmployeeOrder = Number(mergedRates.employeeOrderBps ?? 3500);
        nextCfg.rEmployeeExpand = Number(mergedRates.employeeExpandBps ?? 2000);
        if (plan.role === 'leader') nextCfg.rLeader = Number(mergedRates.leaderAwardBps ?? 500);
        else nextCfg.rRegional = Number(mergedRates.regionalAwardBps ?? 1000);
      }
      if (patch.caps) {
        nextCfg.capNormalBps = Number(mergedCaps.orderCapBps ?? 7500);
        if (plan.role === 'leader') nextCfg.capTeamBps = Number(mergedCaps.roleCapBps ?? 8000);
        else nextCfg.capRegionalBps = Number(mergedCaps.roleCapBps ?? 9000);
      }
      nextCfg.version = (Number(currentCfg.version) || 2) + 1;
      const candidate = normalizeConfig(nextCfg);
      const check = validateConfig(candidate);
      if (!check.ok) throw badRequest('分润参数校验失败：' + check.errors.join('；'));
      const cfgDoc = await tx.get('configs', 'commission');
      const reason = `同步角色方案 ${key} v${version}`;
      const payload = { ...check.config, publishedAt: now, publishedBy: actor.id, reviewerId: actor.id, reason };
      if (cfgDoc) await tx.update('configs', 'commission', { version: candidate.version, config: payload, updatedBy: actor.id, updatedAt: now }, { expectedVersion: cfgDoc._v });
      else await tx.insert('configs', 'commission', { version: candidate.version, config: payload, createdBy: actor.id, createdAt: now, updatedAt: now });
      await tx.insert('config_versions', newId('cv'), { key: 'commission', version: candidate.version, status: 'published', payload, publishedBy: actor.id, reviewerId: actor.id, reason, createdAt: now });
      const oldVersions = await tx.list('config_versions', d => d.key === 'commission' && d.status === 'published' && d.version !== candidate.version);
      for (const ov of oldVersions) await tx.update('config_versions', ov.id, { status: 'archived', archivedAt: now });
      commissionSync = { version: candidate.version };
      await audit(tx, { action: 'sync_commission_config_from_tier_plan', module: 'roles', actor, target: key, detail: { version: candidate.version, rates: patch.rates || null, caps: patch.caps || null }, ip: meta.ip, requestId: meta.requestId });
    }
    await audit(tx, { action: 'tier_plan_update', module: 'roles', actor, target: key, detail: { version, patch, commissionSync }, ip: meta.ip, requestId: meta.requestId });
    return { ...publicPlan(updated), commissionSync };
  });
}

async function getPlanVersions(ctx, key) {
  const res = await ctx.store.query('tier_plan_versions', { where: { planId: String(key || '') }, orderBy: 'createdAt', orderDir: 'desc', limit: 50 });
  return res.items || [];
}

/** 角色有效性：到期自动视为降级（定时任务会兜底落库） */
function effectiveRoleOf(user, now = Date.now()) {
  if (!user) return 'normal';
  if (user.role === 'employee' || user.isEmployee === true) return 'employee';
  if (['leader', 'region_agent'].includes(user.role)) {
    if (user.roleExpireAt && Number(user.roleExpireAt) <= now) return user.opened ? 'promoter' : 'normal';
    return user.role;
  }
  if (user.role === 'promoter' || user.opened) return 'promoter';
  return 'normal';
}

function isEmployeeUser(user) {
  return !!(user && (user.role === 'employee' || user.isEmployee === true));
}

function roleLabelOf(role) {
  return ROLE_LABELS[role] || '普通用户';
}

async function ensureLeaderTeam(storeOrTx, user, now = Date.now()) {
  const existing = (await storeOrTx.findBy('teams', 'leaderId', user.id)).filter(t => t.status === 'active');
  let team = existing[0] || null;
  if (!team) {
    const id = newId('tm');
    team = await storeOrTx.insert('teams', id, {
      name: `${maskName(user.nickname || '团长')}的团队`, leaderId: user.id, leaderName: user.nickname || '', status: 'active', createdAt: now, updatedAt: now
    });
  }
  const members = (await storeOrTx.findBy('team_members', 'teamId', team.id)).filter(m => m.userId === user.id && m.status === 'active');
  if (!members.length) {
    await storeOrTx.insert('team_members', newId('tmm'), { teamId: team.id, userId: user.id, role: 'leader', status: 'active', joinedAt: now, createdAt: now });
  }
  return team;
}

/** 汇总团长/代理的团队与经营指标（用于达标进度、申请资格校验） */
async function computeUserMetrics(storeOrTx, user, now = Date.now()) {
  const day = 86400000;
  const memberIds = new Set();
  const teamIds = new Set();
  const teams = (await storeOrTx.findBy('teams', 'leaderId', user.id)).filter(t => !t.status || t.status === 'active');
  for (const t of teams) {
    teamIds.add(t.id);
    for (const m of await storeOrTx.findBy('team_members', 'teamId', t.id)) {
      if (m.status === 'active' && m.userId && m.userId !== user.id) memberIds.add(m.userId);
    }
  }
  const emps = (await storeOrTx.findBy('employees', 'ownerId', user.id)).filter(e => e.status === 'active' && e.employeeUserId && e.employeeUserId !== user.id);
  for (const e of emps) memberIds.add(e.employeeUserId);
  const invitees = (await storeOrTx.findBy('user_relations', 'inviterId', user.id)).filter(r => r.status === 'active' && r.inviteeId && r.inviteeId !== user.id && (Number(r.expiresAt) || ((Number(r.lastOrderAt) || Number(r.boundAt) || Number(r.createdAt) || 0) + 15 * 86400000)) > now);
  for (const r of invitees) memberIds.add(r.inviteeId);

  const orderMap = new Map();
  for (const uid of memberIds) {
    for (const o of await storeOrTx.findBy('orders', 'buyerId', uid)) orderMap.set(o.id, o);
  }
  const valid = Array.from(orderMap.values()).filter(o => ['credited', 'completed'].includes(o.status));
  const sum = (list, field) => list.reduce((s, o) => s + (Number(o[field]) || 0), 0);
  const since30 = now - 30 * day;
  const since90 = now - 90 * day;
  const orderTime = (o) => Number(o.creditedAt || o.settledAt || o.createdAt || 0);
  const o30 = valid.filter(o => orderTime(o) >= since30);
  const o90 = valid.filter(o => orderTime(o) >= since90);
  const openedAt = Number(user.promoterActivatedAt || user.boundAt || user.createdAt || now);
  const activeInvitees = [];
  for (const r of invitees) {
    const hasOrder = (await storeOrTx.findBy('orders', 'buyerId', r.inviteeId)).some(o => isFirstOrderStatus(o.status));
    if (hasOrder) activeInvitees.push(r.inviteeId);
  }
  return {
    opened: !!user.opened,
    openedDays: Math.max(0, Math.floor((now - openedAt) / day)),
    level: Number(user.level) || 1,
    teamCount: memberIds.size,
    teamOrderCount30d: o30.length,
    teamGmv30d: sum(o30, 'payAmountCents'),
    teamOrderCount90d: o90.length,
    teamGmv90d: sum(o90, 'payAmountCents'),
    totalValidOrders: valid.length,
    totalGmv: sum(valid, 'payAmountCents'),
    totalNetCCents: sum(valid, 'netCCents'),
    activeInvitees: activeInvitees.length,
    employeeCount: emps.length,
    teamIds
  };
}

function checkThresholds(plan, metrics) {
  const t = (plan && plan.thresholds) || {};
  const gaps = [];
  if ((t.openedDays || 0) > 0 && metrics.openedDays < t.openedDays) gaps.push(`开通推客需满 ${t.openedDays} 天（当前 ${metrics.openedDays} 天）`);
  if ((t.minLevel || 1) > 0 && metrics.level < t.minLevel) gaps.push(`推客等级需达到 L${t.minLevel}（当前 L${metrics.level}）`);
  if (!metrics.opened) gaps.push('需先开通推客');
  if ((t.teamOrders30d || 0) > 0 && metrics.teamOrderCount30d < t.teamOrders30d) gaps.push(`近 30 天团队有效订单需达到 ${t.teamOrders30d} 单（当前 ${metrics.teamOrderCount30d} 单）`);
  if ((t.teamGmv30d || 0) > 0 && metrics.teamGmv30d < t.teamGmv30d) gaps.push(`近 30 天团队 GMV 需达到 ¥${yuan(t.teamGmv30d)}（当前 ¥${yuan(metrics.teamGmv30d)}）`);
  if ((t.teamOrders90d || 0) > 0 && metrics.teamOrderCount90d < t.teamOrders90d) gaps.push(`近 90 天团队有效订单需达到 ${t.teamOrders90d} 单（当前 ${metrics.teamOrderCount90d} 单）`);
  if ((t.teamGmv90d || 0) > 0 && metrics.teamGmv90d < t.teamGmv90d) gaps.push(`近 90 天团队 GMV 需达到 ¥${yuan(t.teamGmv90d)}（当前 ¥${yuan(metrics.teamGmv90d)}）`);
  return { ok: gaps.length === 0, gaps };
}

async function listCities(ctx, query = {}) {
  const kw = normalizeCityName(query.keyword || query.q || query.city || '');
  const provinceKw = String(query.province || '').trim();
  const levelFilter = String(query.level || '').trim();
  const activeAgents = await ctx.store.query('region_agents', { where: { status: 'active' }, limit: 500 });
  const agentCitySet = new Set((activeAgents.items || []).map(a => normalizeCityName(a.cityName)));
  const all = [];
  for (const [name, info] of Object.entries(meituanCities)) {
    const lv = cityLevelOf(name);
    if (levelFilter && lv !== levelFilter) continue;
    if (provinceKw && !String(info.province || '').includes(provinceKw)) continue;
    if (kw && !normalizeCityName(name).includes(kw) && !String(info.province || '').includes(kw)) continue;
    all.push({ name, cityId: info.cityId, province: info.province || '', cityLevel: lv, cityLevelLabel: CITY_LEVEL_LABELS[lv], hasAgent: agentCitySet.has(normalizeCityName(name)) });
  }
  const total = all.length;
  const offset = Math.max(0, Number(query.offset) || 0);
  const limit = Math.min(200, Math.max(1, Number(query.limit) || 50));
  return { total, limit, offset, items: all.slice(offset, offset + limit) };
}

/** C 端仅返回角色方案的公开信息，不下发佣金比例 / 封顶等内部结算字段 */
function publicTierPlan(p) {
  if (!p) return null;
  const kpi = p.annualKpi || null;
  return {
    key: p.key, role: p.role, cityLevel: p.cityLevel || null,
    name: p.name || '', priceCents: p.priceCents || 0,
    promoPriceCents: p.promoPriceCents || null,
    periodDays: p.periodDays || PLAN_DAYS,
    thresholds: p.thresholds || {},
    annualKpi: kpi ? {
      annualNetCCents: Number(kpi.annualNetCCents || 0),
      annualNetCYuan: yuan(kpi.annualNetCCents || 0),
      minValidOrders: Number(kpi.minValidOrders || 0),
      requireNoViolation: !!kpi.requireNoViolation,
      requireNoDebt: !!kpi.requireNoDebt
    } : null,
    renewalRules: p.renewalRules || { discountRate: 1, fallback: 'full_price' },
    status: p.status || 'active'
  };
}

async function getMeRole(ctx, user, now = Date.now()) {
  const effRole = effectiveRoleOf(user, now);
  const plans = await getTierPlans(ctx.store);
  const metrics = await computeUserMetrics(ctx.store, user, now);
  let tierPlanKey = user.tierPlanKey || null;
  let serviceCity = user.serviceCity || null;
  let expireAt = Number(user.roleExpireAt) || null;
  let serviceCities = [];
  if (effRole === 'region_agent') {
    const agents = (await ctx.store.findBy('region_agents', 'userId', user.id) || [])
      .filter(a => a && a.status === 'active' && (!a.expireAt || Number(a.expireAt) > now))
      .sort((a, b) => (Number(b.expireAt) || 0) - (Number(a.expireAt) || 0));
    if (agents.length) {
      const agent = agents[0];
      tierPlanKey = agent.planKey || tierPlanKey;
      serviceCities = agents.map(a => ({ agentId: a.id, cityName: a.cityName || '', cityLevel: a.cityLevel || null, expireAt: a.expireAt || null, expireText: a.expireAt ? new Date(Number(a.expireAt)).toISOString().slice(0, 10) : '' }));
      serviceCity = agents.map(a => a.cityName).filter(Boolean).join('、') || serviceCity;
      expireAt = agents.reduce((m, a) => Math.max(m, Number(a.expireAt) || 0), 0) || expireAt;
    }
  }
  return {
    role: effRole,
    roleLabel: roleLabelOf(effRole),
    rawRole: user.role || 'normal',
    isEmployee: effRole === 'employee',
    isLeader: effRole === 'leader' || effRole === 'region_agent',
    opened: !!user.opened,
    level: Number(user.level) || 1,
    expireAt,
    expireAtText: expireAt ? new Date(expireAt).toISOString().slice(0, 10) : null,
    serviceCity,
    serviceCities,
    tierPlanKey,
    teamId: user.teamId || null,
    leaderTeamId: user.leaderTeamId || null,
    metrics: effRole === 'employee' ? null : {
      openedDays: metrics.openedDays, teamCount: metrics.teamCount,
      teamOrderCount30d: metrics.teamOrderCount30d, teamGmv30d: metrics.teamGmv30d,
      teamOrderCount90d: metrics.teamOrderCount90d, teamGmv90d: metrics.teamGmv90d,
      totalValidOrders: metrics.totalValidOrders, totalGmv: metrics.totalGmv
    },
    plans: plans.map(publicTierPlan)
  };
}

// 对外返利与分佣规则：仅以用户返利为基准说明相对比例，不暴露平台净佣金等内部口径
const PUBLIC_COMMISSION_RULES = [
  '计算基准：以下统一以用户拿到的自购返利为基准 1 说明相对比例；具体金额以商品页展示及订单最终结算为准。',
  '普通用户（自购返利）：所有用户通过本平台专属链接自购均可获得返利金豆；是否开通推客、加入团队或角色身份不改变自购返利比例。',
  '推客（分享返佣）：仅已开通推客分享给好友下单可享，按推客等级约为用户返利的 44% / 56% / 67%（Lv1 / Lv2 / Lv3）；好友本人同时享自购返利，自己分享给自己不重复发放。',
  '团长（团长管理津贴）：团内团员自购或团员分享产生的订单，团长额外获得该订单（自购返利 + 推客返佣）合计的 5%，约为用户返利的 5%～8.3%；团长本人购买或本人分享不重复发放；团长自购仍享自购返利。',
  '区域代理（区域代理津贴）：授权城市内本地生活（到店团购、外卖、闪购、酒店、门票等）有效订单，按（用户返利 + 推客返佣 + 团长管理津贴）的 10% 核算，约为用户返利的 10%～18%；区域代理津贴不计入小程序金豆余额、不参与金豆换钱或提现，在区域代理工作台按月对账并按约定统一结算；代理本人购买或分享按普通规则正常计算金豆、不发放区域代理津贴；代理兼团长时同一订单只发区域代理津贴；非本地生活订单不计区域代理津贴。',
  '员工账号：不展示个人返利、分享佣金、金豆与提现入口；员工消费贡献与拓展贡献归集到所属团长 / 区域代理，由所属组织统一结算。',
  '单层分享：每单仅一层分享关系，不设二级 / 三级分佣；不按人头计酬、不收入门费。',
  '有返利场景（仅以下场景且商品页 / 活动页明确展示预计返利或返利说明的订单有返利）：电商隐藏券（京东、淘宝、拼多多等精选商品）、外卖红包（含通用券 / 红包 / 神券 / 赏金红包等活动转链下单）、到店团购（非大牌在线点单）、酒店民宿、景点门票、闪购 / 即时零售、旅行出行；未列出的其他场景均不返利。',
  '不返利场景（整单不返金豆，也不计推客分享佣金、团长管理津贴、区域代理津贴）：电影票；软件 / 视频 / 音乐 / 网盘 / 办公会员购买；大牌在线点单（如肯德基、星巴克、瑞幸等点单）；打车出行 / 加油 / 充电；快递寄件；未在“有返利场景”中的其他场景；风控拦截、异常或退款订单。',
  '返还上限与冲正：平台按订单类型控制单笔返还总额，用于保障平台正常运营与技术服务；退款 / 售后按各角色实际所得分别冲正。'
];

const RECRUIT_CONTENT_ID = 'role_recruit_content';
function linesOf(v, maxItems = 12, maxLen = 240) {
  const arr = Array.isArray(v) ? v : (typeof v === 'string' ? v.split(/\r?\n/) : []);
  return arr.map(x => String(x == null ? '' : x).trim()).filter(Boolean).slice(0, maxItems).map(s => s.slice(0, maxLen));
}
function processOf(v, maxItems = 10) {
  const arr = Array.isArray(v) ? v : (typeof v === 'string' ? v.split(/\r?\n/) : []);
  const out = [];
  for (const it of arr) {
    let title = '', desc = '';
    if (it && typeof it === 'object') {
      title = String(it.title || '').trim();
      desc = String(it.desc || it.description || '').trim();
    } else {
      const s = String(it == null ? '' : it).trim();
      if (!s) continue;
      const m = s.match(/^(.{1,30}?)\s*[|｜:：]\s*(.+)$/);
      if (m) { title = m[1].trim(); desc = m[2].trim(); } else { title = s; desc = ''; }
    }
    if (!title && !desc) continue;
    out.push({ title: (title || desc).slice(0, 30), desc: desc.slice(0, 220) });
    if (out.length >= maxItems) break;
  }
  return out;
}
function defaultRecruitContent(cityKpiText) {
  return {
    leader: {
      contactNote: '团长可在线提交申请：提交申请与联系方式 → 资质审核 → 按付款说明付款并上传凭证 → 确认收款后开通团长身份并设置有效期；开通后可在推客中心「团长中心 / 我的团队」查看团队与团员情况。也可联系客服咨询。',
      benefits: [
        '团内团员自购或团员分享产生的订单，团长可在团员现有返利之外额外获得团长管理津贴（团长本人购买或本人分享不重复发放）',
        '推客中心「团长中心 / 我的团队」查看团员、团员下级、团队总业绩与排名，无需电脑即可管理',
        '可发送团队邀请给好友，好友点击同意即可加入，团员与团长绑定长期有效',
        '数据权限：团长仅可查看本团队脱敏汇总、团员有效订单数 / 团员佣金合计 / 下级数量及本人团长管理奖；不可查看团员个人订单明细、手机号 / 实名信息、内部结算与上游渠道信息或其他团队数据',
        '有效期 365 天，在线提交团长申请，审核并确认收款后开通并设置有效期'
      ],
      process: [
        { title: '在线提交申请', desc: '在团长申请页填写联系方式与推广意向，提交申请' },
        { title: '资质审核', desc: '审核推广经验与账号情况，通过后按付款说明完成付款并上传凭证' },
        { title: '确认收款开通', desc: '确认收款后开通团长身份并设置有效期' },
        { title: '进入团长中心', desc: '在推客中心「团长中心 / 我的团队」查看团员、团员下级与佣金记录' }
      ],
      rulesItems: PUBLIC_COMMISSION_RULES.slice()
    },
    region_agent: {
      heroLabel: '城市独家 · 本地生活',
      heroTitle: '区域代理招募',
      heroSub: '一城一家，同城仅授权一个区域代理账号',
      leadText: '成为区域代理，可查看授权城市的全部团长与脱敏用户名单，并获得本市本地生活订单的区域代理津贴（在区域代理工作台按月对账、按约定结算，不计入小程序金豆）；一城一家，同城仅授权一个区域代理账号，一个账号可同时代理多个城市。',
      benefits: [
        '区域代理津贴：授权城市内本地生活（到店团购、外卖、闪购、酒店、门票等）有效订单，按（用户返利 + 推客返佣 + 团长管理津贴）合计的 10% 额外核算，约用户返利的 10%～18%；在区域代理工作台按月查看并对账，按约定统一结算，不计入小程序金豆（代理本人购买或分享不发放区域代理津贴，按普通规则正常计算金豆）',
        '城市运营职责：建立并运营本市推客群，分享推广经验、组织培训与案例复盘，协助城市团长和推客成长',
        '城市独家经营权：同城仅授权一个区域代理账号，到期未续费释放城市',
        '区域经理管理端：仅可查看授权城市的团长与用户脱敏名单，以及本组织员工的订单贡献汇总与对账；不可查看其他城市订单、用户隐私信息、内部结算与上游渠道数据',
        '每个团长或个人账号只隶属于一个区域代理，平台管理员可在开通团长时指定归属区域经理',
        '年度考核按城市等级执行不同标准（年度有效业绩目标 + 年度有效订单门槛 + 无违规欠款），达标次年续费享 7 折'
      ],
      calcTitle: '区域代理津贴怎么算？',
      calcItems: [
        '区域代理津贴 =（用户返利 + 推客返佣 + 团长管理津贴）× 10%，约用户返利的 10%～18%（不同订单会有浮动）',
        '仅统计授权城市本地生活（到店团购、外卖、闪购、酒店、门票等）有效订单；代理本人购买或分享不发放，非本地生活订单不计',
        '区域代理津贴不计入小程序金豆余额、不参与金豆换钱或提现，在区域代理工作台按月对账并按约定统一结算；代理本人购买或分享按普通规则正常计算金豆',
        '代理兼团长同一订单只发区域代理津贴；退款 / 售后自动冲正，以订单结算与对账为准'
      ],
      note: `区域代理按城市等级定价，同城仅授权一家；一个账号可同时代理多个城市，每个城市独立签约、独立考核与续费，统一使用同一个区域经理管理端账号管理；不设开通推客天数与推客等级门槛，选择城市缴费即可申请，审核后开通；申请成为区域代理后，按钮变为某市代理管理端，可查看对应城市的全部团长与全部用户；每个团长或个人账号只隶属于一个区域代理；区域代理津贴按（用户返利 + 推客返佣 + 团长管理津贴）合计的 10% 额外核算，约用户返利的 10%～18%，不计入小程序金豆，在区域代理工作台按月对账并按约定统一结算（代理本人购买或分享不发放区域代理津贴，按普通规则正常计算金豆）；年度考核按城市等级执行不同标准：${cityKpiText}，且需无违规、无欠款，达标次年续费享 7 折，未达标按原价续费；同时需建立并运营本市推客群、分享推广经验；到期未续费释放城市。`,
      rulesItems: PUBLIC_COMMISSION_RULES.slice()
    }
  };
}
function mergeRecruitContent(defaults, saved) {
  const s = (saved && typeof saved === 'object') ? saved : {};
  const sl = (s.leader && typeof s.leader === 'object') ? s.leader : {};
  const sr = (s.region_agent && typeof s.region_agent === 'object') ? s.region_agent : {};
  const pickStr = (v, fb, max = 2000) => { const t = String(v == null ? '' : v).trim(); return (t || fb || '').slice(0, max); };
  const pickLines = (v, fb, maxItems, maxLen) => { const a = linesOf(v, maxItems, maxLen); return a.length ? a : (fb || []); };
  const pickProcess = (v, fb) => { const a = processOf(v); return a.length ? a : (fb || []); };
  return {
    leader: {
      contactNote: pickStr(sl.contactNote, defaults.leader.contactNote, 1200),
      benefits: pickLines(sl.benefits, defaults.leader.benefits, 12, 260),
      process: pickProcess(sl.process, defaults.leader.process),
      rulesItems: pickLines(sl.rulesItems, defaults.leader.rulesItems, 16, 300)
    },
    region_agent: {
      heroLabel: pickStr(sr.heroLabel, defaults.region_agent.heroLabel, 40),
      heroTitle: pickStr(sr.heroTitle, defaults.region_agent.heroTitle, 40),
      heroSub: pickStr(sr.heroSub, defaults.region_agent.heroSub, 120),
      leadText: pickStr(sr.leadText, defaults.region_agent.leadText, 600),
      benefits: pickLines(sr.benefits, defaults.region_agent.benefits, 12, 300),
      calcTitle: pickStr(sr.calcTitle, defaults.region_agent.calcTitle, 40),
      calcItems: pickLines(sr.calcItems, defaults.region_agent.calcItems, 10, 240),
      note: pickStr(sr.note, defaults.region_agent.note, 2400),
      rulesItems: pickLines(sr.rulesItems, defaults.region_agent.rulesItems, 16, 300)
    }
  };
}
async function loadRecruitContent(ctx) {
  const doc = await ctx.store.get('system_params', RECRUIT_CONTENT_ID).catch(() => null);
  return doc && doc.value && typeof doc.value === 'object' ? doc.value : {};
}
async function effectiveRecruitContent(ctx, cityKpiText) {
  const defaults = defaultRecruitContent(cityKpiText);
  const saved = await loadRecruitContent(ctx);
  return mergeRecruitContent(defaults, saved);
}
async function getRecruitContent(ctx) {
  const plans = await getTierPlans(ctx.store);
  const regionPlans = plans.filter(p => p.role === 'region_agent').sort((a, b) => ['first', 'new_first', 'second', 'third'].indexOf(a.cityLevel) - ['first', 'new_first', 'second', 'third'].indexOf(b.cityLevel));
  const cityKpiText = regionPlans.map(p => {
    const k = p.annualKpi || {};
    return `${CITY_LEVEL_LABELS[p.cityLevel] || p.cityLevel}：年度有效业绩 ≥ ¥${yuan(k.annualNetCCents || 0)} 且有效订单 ≥ ${Number(k.minValidOrders || 0)} 单`;
  }).join('；');
  const effective = await effectiveRecruitContent(ctx, cityKpiText);
  const doc = await ctx.store.get('system_params', RECRUIT_CONTENT_ID).catch(() => null);
  return { ...effective, updatedAt: doc ? doc.updatedAt || null : null, updatedBy: doc ? doc.updatedBy || null : null };
}
async function adminSaveRecruitContent(ctx, actor, input = {}, meta = {}) {
  const plans = await getTierPlans(ctx.store);
  const regionPlans = plans.filter(p => p.role === 'region_agent').sort((a, b) => ['first', 'new_first', 'second', 'third'].indexOf(a.cityLevel) - ['first', 'new_first', 'second', 'third'].indexOf(b.cityLevel));
  const cityKpiText = regionPlans.map(p => {
    const k = p.annualKpi || {};
    return `${CITY_LEVEL_LABELS[p.cityLevel] || p.cityLevel}：年度有效业绩 ≥ ¥${yuan(k.annualNetCCents || 0)} 且有效订单 ≥ ${Number(k.minValidOrders || 0)} 单`;
  }).join('；');
  const defaults = defaultRecruitContent(cityKpiText);
  const merged = mergeRecruitContent(defaults, input || {});
  const now = Date.now();
  await ctx.store.transaction(async (tx) => {
    const existing = await tx.get('system_params', RECRUIT_CONTENT_ID).catch(() => null);
    if (existing) await tx.update('system_params', RECRUIT_CONTENT_ID, { value: merged, updatedAt: now, updatedBy: actor.id }, { expectedVersion: existing._v });
    else await tx.insert('system_params', RECRUIT_CONTENT_ID, { value: merged, createdAt: now, updatedAt: now, updatedBy: actor.id });
    await audit(tx, { action: 'recruit_content_update', module: 'roles', actor, target: RECRUIT_CONTENT_ID, detail: { leaderBenefits: merged.leader.benefits.length, regionBenefits: merged.region_agent.benefits.length }, ip: meta.ip, requestId: meta.requestId });
  });
  return { ...merged, updatedAt: now, updatedBy: actor.id };
}

async function getRoleIntro(ctx, user, now = Date.now()) {
  const effRole = effectiveRoleOf(user, now);
  const plans = await getTierPlans(ctx.store);
  let metrics = null;
  let apps = [];
  if (user) {
    metrics = await computeUserMetrics(ctx.store, user, now);
    apps = await listUserApplications(ctx, user);
  }
  const leaderPlan = plans.find(p => p.role === 'leader') || null;
  const leaderCheck = metrics && leaderPlan ? checkThresholds(leaderPlan, metrics) : { ok: false, gaps: ['请先登录'] };
  const regionPlans = plans.filter(p => p.role === 'region_agent').sort((a, b) => ['first', 'new_first', 'second', 'third'].indexOf(a.cityLevel) - ['first', 'new_first', 'second', 'third'].indexOf(b.cityLevel));
  const cityKpiText = regionPlans.map(p => {
    const k = p.annualKpi || {};
    return `${CITY_LEVEL_LABELS[p.cityLevel] || p.cityLevel}：年度有效业绩 ≥ ¥${yuan(k.annualNetCCents || 0)} 且有效订单 ≥ ${Number(k.minValidOrders || 0)} 单`;
  }).join('；');
  const recruit = await effectiveRecruitContent(ctx, cityKpiText);
  const currentRole = user ? effRole : 'normal';
  // 当前区域代理授权信息（支持一个账号代理多个城市，用于小程序按钮切换为“某市代理管理端”）
  let regionAgentInfo = null;
  if (user && currentRole === 'region_agent') {
    const nowMs = Date.now();
    const rows = await ctx.store.findBy('region_agents', 'userId', user.id).catch(() => []);
    const activeList = (rows || []).filter(a => a && a.status === 'active' && (!a.expireAt || Number(a.expireAt) > nowMs))
      .sort((a, b) => (Number(b.expireAt) || 0) - (Number(a.expireAt) || 0));
    if (activeList.length) {
      const active = activeList[0];
      const cities = activeList.map(a => ({
        agentId: a.id, cityName: a.cityName || '', cityCode: a.cityCode || '', cityLevel: a.cityLevel || null,
        expireAt: a.expireAt || null,
        expireText: a.expireAt ? new Date(Number(a.expireAt)).toISOString().slice(0, 10) : ''
      }));
      regionAgentInfo = {
        agentId: active.id, cityName: active.cityName || '', cityCode: active.cityCode || '',
        expireAt: active.expireAt || null,
        expireText: active.expireAt ? new Date(Number(active.expireAt)).toISOString().slice(0, 10) : '',
        cityCount: cities.length,
        cityNames: cities.map(c => c.cityName).join('、'),
        cities
      };
    }
  }
  return {
    currentRole,
    currentRoleLabel: roleLabelOf(currentRole),
    isEmployee: currentRole === 'employee',
    roleChain: ['normal', 'promoter', 'leader', 'region_agent'].map(r => ({ role: r, label: ROLE_LABELS[r], current: r === currentRole })),
    benefits: {
      promoter: ['自购返利（所有登录用户可享）', '分享返佣按推客等级结算，等级越高分享返佣越高', '订单奖励结算后可提现'],
      leader: recruit.leader.benefits,
      region_agent: recruit.region_agent.benefits,
      employee: ['内部员工身份，消费/拓展贡献归集至所属组织', '不展示返利与推广入口']
    },
    rules: {
      note: PUBLIC_COMMISSION_RULES.map((t, i) => `${i + 1}. ${t}`).join('\n'),
      items: PUBLIC_COMMISSION_RULES
    },
    leader: leaderPlan ? { plan: publicTierPlan(leaderPlan), eligible: leaderCheck.ok, gaps: leaderCheck.gaps, contactOnly: false, contactNote: recruit.leader.contactNote, process: recruit.leader.process, rulesItems: recruit.leader.rulesItems, progress: metrics ? { opened: metrics.opened, openedDays: metrics.openedDays, level: metrics.level, teamOrderCount30d: metrics.teamOrderCount30d, teamGmv30d: metrics.teamGmv30d } : null } : null,
    regionAgent: { levels: regionPlans.map(p => { const pp = publicTierPlan(p); return { plan: pp, cityLevel: p.cityLevel, cityLevelLabel: CITY_LEVEL_LABELS[p.cityLevel], priceCents: p.priceCents, priceYuan: yuan(p.priceCents), annualKpi: pp.annualKpi, renewalRules: pp.renewalRules }; }), note: recruit.region_agent.note, heroLabel: recruit.region_agent.heroLabel, heroTitle: recruit.region_agent.heroTitle, heroSub: recruit.region_agent.heroSub, leadText: recruit.region_agent.leadText, calcTitle: recruit.region_agent.calcTitle, calcItems: recruit.region_agent.calcItems, rulesItems: recruit.region_agent.rulesItems },
    regionAgentInfo,
    myApplications: apps,
    paymentInfo: await getPaymentInfo(ctx)
  };
}

async function getPaymentInfo(ctx) {
  const doc = await ctx.store.get('tier_payment_info', 'default').catch(() => null);
  if (doc && doc.content) return { content: String(doc.content), updatedAt: doc.updatedAt || null };
  return { content: '请对公/对私转账至平台指定账户后上传转账凭证，平台核对后开通；如需帮助请联系平台运营。', updatedAt: null };
}

async function adminSavePaymentInfo(ctx, actor, input = {}, meta = {}) {
  const content = String(input.content || '').trim().slice(0, 1000);
  if (!content) throw badRequest('付款说明不能为空');
  const now = Date.now();
  await ctx.store.transaction(async (tx) => {
    const existing = await tx.get('tier_payment_info', 'default').catch(() => null);
    if (existing) await tx.update('tier_payment_info', 'default', { content, updatedAt: now, updatedBy: actor.id }, { expectedVersion: existing._v });
    else await tx.insert('tier_payment_info', 'default', { content, updatedAt: now, updatedBy: actor.id });
    await audit(tx, { action: 'tier_payment_info_update', module: 'roles', actor, target: 'default', detail: { content }, ip: meta.ip, requestId: meta.requestId });
  });
  return { content, updatedAt: now };
}

function publicApplication(app) {
  if (!app) return null;
  return {
    id: app.id, userId: app.userId, userNickname: app.userNickname || '', role: app.role, roleLabel: ROLE_LABELS[app.role] || app.role,
    cityName: app.cityName || null, cityLevel: app.cityLevel || null, cityLevelLabel: app.cityLevel ? CITY_LEVEL_LABELS[app.cityLevel] : null,
    planKey: app.planKey, planName: app.planName || '', priceCents: app.priceCents, priceYuan: yuan(app.priceCents),
    status: app.status, statusLabel: APPLICATION_STATUS_LABELS[app.status] || app.status,
    metrics: app.metrics || null, payInfo: app.payInfo || null,
    contactPhone: app.contactPhone || '', contactWechat: app.contactWechat || '',
    proof: app.proof || null, reviewNote: app.reviewNote || '', rejectReason: app.rejectReason || '',
    reviewedAt: app.reviewedAt || null, reviewedBy: app.reviewedBy || null, activatedAt: app.activatedAt || null,
    expireAt: app.expireAt || null, createdAt: app.createdAt, updatedAt: app.updatedAt
  };
}

const APPLICATION_STATUS_LABELS = {
  pending_review: '待资质审核', pending_pay: '待付款', pending_activate: '待确认付款', active: '已开通', rejected: '已驳回', cancelled: '已取消'
};

async function listUserApplications(ctx, user) {
  const res = await ctx.store.query('tier_applications', { where: { userId: user.id }, orderBy: 'createdAt', orderDir: 'desc', limit: 50 });
  return (res.items || []).map(publicApplication);
}

async function applyRole(ctx, user, input = {}, meta = {}) {
  const now = Date.now();
  const role = String(input.role || '').trim();
  if (!['leader', 'region_agent'].includes(role)) throw badRequest('仅支持申请团长或区域代理');
  if (isEmployeeUser(user)) throw forbidden('员工账号不支持角色申请');
  // 联系方式：平台审核与后续联系需要，至少填写手机号或微信号之一
  const rawPhone = String(input.contactPhone || input.phone || '').trim().replace(/[\s-]/g, '');
  const contactWechat = String(input.contactWechat || input.wechat || '').trim().slice(0, 64);
  let contactPhone = '';
  if (rawPhone) {
    if (!/^1[3-9]\d{9}$/.test(rawPhone)) throw badRequest('请填写正确的 11 位手机号');
    contactPhone = rawPhone;
  }
  if (!contactPhone && !contactWechat) throw badRequest('请填写联系电话或微信号，方便平台与您联系');
  if (role === 'leader' && effectiveRoleOf(user, now) === 'leader') throw badRequest('您已是该角色');
  const plans = await getTierPlans(ctx.store);
  let plan = null;
  let cityName = null;
  let cityLevel = null;
  let cityCode = null;
  if (role === 'leader') {
    plan = planForRole(plans, 'leader');
    if (!plan) throw badRequest('团长方案未配置');
  } else {
    const rawCity = String(input.cityName || input.city || '').trim();
    if (!rawCity) throw badRequest('请选择服务城市');
    const found = cityCatalog.findCity(rawCity);
    if (!found) throw badRequest('暂不支持该城市，请选择列表中的城市');
    cityName = found.name || rawCity;
    cityCode = found.cityId || null;
    cityLevel = cityLevelOf(cityName);
    plan = planForRole(plans, 'region_agent', cityLevel);
    if (!plan) throw badRequest('该城市等级未配置代理方案');
    const activeAgent = await findActiveRegionAgent(ctx.store, cityName, now);
    if (activeAgent) throw conflict('该城市已有生效中的区域代理，暂不可申请');
    // 严格限制一个城市只有一个区域代理账号（含未清理的历史 active 记录）
    const activeAgents = (typeof ctx.store.list === 'function')
      ? await ctx.store.list('region_agents', { status: 'active' })
      : (((await ctx.store.query('region_agents', { where: { status: 'active' }, limit: 1000 })).items) || []);
    if ((activeAgents || []).some(a => normalizeCityName(a.cityName) === normalizeCityName(cityName))) {
      throw conflict('该城市已有区域代理账号，严格限制一个城市仅一个代理');
    }
    const pending = (await ctx.store.findBy('tier_applications', 'cityName', cityName)).filter(a => a.role === 'region_agent' && ['pending_review', 'pending_pay', 'pending_activate'].includes(a.status));
    if (pending.length) throw conflict('该城市已有待处理的代理申请，暂不可重复申请');
  }
  // 支持一个账号代理多个城市：仅拦截同一城市（或团长）的重复处理中申请
  const pendingSame = (await ctx.store.findBy('tier_applications', 'userId', user.id)).filter(a => a.role === role && ['pending_review', 'pending_pay', 'pending_activate'].includes(a.status) && (role !== 'region_agent' || normalizeCityName(a.cityName) === normalizeCityName(cityName)));
  if (pendingSame.length) throw conflict(role === 'region_agent' ? '该城市已有处理中的代理申请，请等待审核或继续付款' : '您已有处理中的同类申请，请等待审核或继续付款');
  // 区域代理：取消开通推客天数、推客等级等前置门槛，选择城市缴费即可申请
  const metrics = await computeUserMetrics(ctx.store, user, now);
  const payInfo = await getPaymentInfo(ctx);
  const doc = {
    userId: user.id, userNickname: user.nickname || '', role, cityName, cityCode, cityLevel,
    contactPhone, contactWechat,
    planKey: plan.key, planName: plan.name, planVersion: plan.version, priceCents: plan.priceCents,
    status: 'pending_review', payInfo, metrics: { openedDays: metrics.openedDays, level: metrics.level, teamCount: metrics.teamCount, teamOrderCount30d: metrics.teamOrderCount30d, teamGmv30d: metrics.teamGmv30d, teamOrderCount90d: metrics.teamOrderCount90d, teamGmv90d: metrics.teamGmv90d },
    proof: null, reviewNote: '', rejectReason: '', createdAt: now, updatedAt: now, timeline: [{ at: now, action: 'apply', by: user.id }]
  };
  const id = newId('tapp');
  await ctx.store.insert('tier_applications', id, doc);
  await ctx.store.insert('notifications', newId('ntf'), { userId: user.id, type: 'role_apply', title: '角色申请已提交', content: `${plan.name}申请已提交，请等待平台审核`, read: false, createdAt: now });
  await audit(ctx.store, { action: 'role_apply', module: 'roles', actor: { type: 'user', id: user.id, name: user.nickname, role: 'user' }, target: id, detail: { role, cityName, planKey: plan.key, priceCents: plan.priceCents }, ip: meta.ip, requestId: meta.requestId });
  const saved = await ctx.store.get('tier_applications', id);
  return publicApplication(saved || { id, ...doc });
}

async function getUserApplication(ctx, user, id) {
  const app = await ctx.store.get('tier_applications', String(id || '')).catch(() => null);
  if (!app || app.userId !== user.id) throw notFound('申请记录不存在');
  return app;
}

async function submitPaymentProof(ctx, user, id, input = {}, meta = {}) {
  const now = Date.now();
  const app = await getUserApplication(ctx, user, id);
  if (!['pending_pay', 'pending_activate'].includes(app.status)) throw badRequest('当前申请状态不可提交付款凭证');
  const voucherUrl = String(input.voucherUrl || input.voucher || '').trim();
  if (!voucherUrl || !/^https?:\/\//i.test(voucherUrl)) throw badRequest('请上传转账凭证图片');
  if (voucherUrl.length > 600) throw badRequest('凭证地址过长');
  const proof = {
    method: String(input.method || 'wechat').trim().slice(0, 20),
    accountName: String(input.accountName || '').trim().slice(0, 40),
    amountCents: Math.max(0, Math.round(Number(input.amountCents) || app.priceCents)),
    voucherUrl, remark: String(input.remark || '').trim().slice(0, 200), submittedAt: now, submittedBy: user.id
  };
  const timeline = [...(app.timeline || []), { at: now, action: 'submit_proof', by: user.id, amountCents: proof.amountCents }];
  const updated = await ctx.store.update('tier_applications', app.id, { status: 'pending_activate', proof, updatedAt: now, timeline }, { expectedVersion: app._v });
  await audit(ctx.store, { action: 'role_payment_proof', module: 'roles', actor: { type: 'user', id: user.id, name: user.nickname, role: 'user' }, target: app.id, detail: { amountCents: proof.amountCents, method: proof.method }, ip: meta.ip, requestId: meta.requestId });
  return publicApplication(updated);
}

/** 申请人补充/修改联系方式（仅处理中的申请可改），便于平台审核时联系 */
async function updateApplicationContact(ctx, user, id, input = {}) {
  const app = await ctx.store.get('tier_applications', String(id || '')).catch(() => null);
  if (!app || app.userId !== user.id) throw notFound('申请记录不存在');
  if (!['pending_review', 'pending_pay', 'pending_activate'].includes(app.status)) throw badRequest('当前申请状态不可修改联系方式');
  const rawPhone = String(input.contactPhone || '').trim().replace(/[\s-]/g, '');
  const contactWechat = String(input.contactWechat || '').trim().slice(0, 64);
  let contactPhone = '';
  if (rawPhone) {
    if (!/^1[3-9]\d{9}$/.test(rawPhone)) throw badRequest('请填写正确的 11 位手机号');
    contactPhone = rawPhone;
  }
  if (!contactPhone && !contactWechat) throw badRequest('请填写联系电话或微信号，方便平台与您联系');
  await ctx.store.update('tier_applications', app.id, { contactPhone, contactWechat, updatedAt: Date.now() }, { expectedVersion: app._v });
  return publicApplication({ ...app, contactPhone, contactWechat });
}

/** 管理端解密用户绑定手机号（仅用于平台审核/联系申请人） */
function decryptBoundPhone(ctx, user) {
  if (!user) return '';
  if (user.phoneEnc) {
    try {
      const p = decryptField(user.phoneEnc, ctx.config && ctx.config.fieldKey);
      if (p) return String(p);
    } catch (e) { /* 解密失败回退脱敏手机号 */ }
  }
  return String(user.phone || user.phoneNumber || '');
}

/** 管理端申请视图：附带申请人填写的联系方式 + 账号绑定手机号，方便平台直接联系 */
async function adminApplicationView(ctx, app, userCache) {
  if (!app) return null;
  const base = publicApplication(app);
  let user = null;
  if (userCache && userCache.has(app.userId)) {
    user = userCache.get(app.userId);
  } else {
    user = await ctx.store.get('users', app.userId).catch(() => null);
    if (userCache) userCache.set(app.userId, user);
  }
  const boundPhone = decryptBoundPhone(ctx, user);
  const boundPhoneMask = (user && user.phoneMask) || (boundPhone ? maskPhone(boundPhone) : '');
  return {
    ...base,
    contactPhone: app.contactPhone || boundPhone || '',
    contactWechat: app.contactWechat || '',
    boundPhone: boundPhone || '',
    boundPhoneMask
  };
}

async function adminListApplications(ctx, query = {}) {
  const where = {};
  if (query.status) where.status = String(query.status);
  if (query.role) where.role = String(query.role);
  if (query.userId) where.userId = String(query.userId);
  const res = await ctx.store.query('tier_applications', { where, search: query.keyword ? { fields: ['userNickname', 'cityName', 'planName', 'contactPhone', 'contactWechat'], value: String(query.keyword) } : undefined, orderBy: 'createdAt', orderDir: 'desc', limit: Math.min(200, Number(query.limit) || 50), offset: Math.max(0, Number(query.offset) || 0) });
  const userCache = new Map();
  const items = await Promise.all((res.items || []).map(app => adminApplicationView(ctx, app, userCache)));
  return { total: res.total, items };
}

async function adminGetApplication(ctx, user, id) {
  const app = await ctx.store.get('tier_applications', String(id || '')).catch(() => null);
  if (!app) throw notFound('申请记录不存在');
  return adminApplicationView(ctx, app, new Map());
}

/** 管理端角色申请待处理统计：用于平台侧边栏/顶部红色消息角标提示 */
async function adminApplicationSummary(ctx) {
  const statuses = ['pending_review', 'pending_pay', 'pending_activate', 'active', 'rejected', 'cancelled'];
  const counts = {};
  await Promise.all(statuses.map(async (st) => {
    try {
      const r = await ctx.store.query('tier_applications', { where: { status: st }, limit: 1, offset: 0 });
      counts[st] = Number(r.total) || 0;
    } catch (e) { counts[st] = 0; }
  }));
  const pendingReview = counts.pending_review || 0;
  const pendingPay = counts.pending_pay || 0;
  const pendingActivate = counts.pending_activate || 0;
  return {
    ...counts,
    pendingReview, pendingPay, pendingActivate,
    pendingAction: pendingReview + pendingActivate,
    pendingTotal: pendingReview + pendingPay + pendingActivate
  };
}

async function adminReviewApplication(ctx, actor, id, input = {}, meta = {}) {
  const action = String(input.action || '').trim();
  const reason = String(input.reason || input.note || '').trim().slice(0, 200);
  const now = Date.now();
  const needActions = ['approve', 'reject', 'confirm_payment', 'activate', 'reject_proof', 'cancel'];
  if (!needActions.includes(action)) throw badRequest('不支持的操作');
  if (['reject', 'reject_proof', 'cancel'].includes(action) && !reason) throw badRequest('请填写原因');
  const result = await ctx.store.transaction(async (tx) => {
    const app = await tx.get('tier_applications', String(id || ''));
    if (!app) throw notFound('申请记录不存在');
    // 高风险操作（审核通过 / 确认收款 / 开通角色）：审计留痕
    const applicant = await tx.get('users', app.userId);
    if (!applicant) throw notFound('申请人不存在');
    const timeline = [...(app.timeline || []), { at: now, action, by: actor.id, byName: actor.name || '', reason }];
    const patch = { updatedAt: now, timeline, reviewedBy: actor.id, reviewedByName: actor.name || '', reviewedAt: now, reviewNote: reason || app.reviewNote || '' };
    let notice = null;
    let partnerAccount = null;

    const cityText = app.cityName ? `「${app.cityName}」` : '';
    if (action === 'approve') {
      if (app.status !== 'pending_review') throw badRequest('当前状态不可审核通过');
      patch.status = 'pending_pay';
      patch.payInfo = app.payInfo || await getPaymentInfo(tx);
      notice = ['角色申请审核通过', `${cityText}${app.planName}申请已通过初审，请按付款说明完成付款并上传凭证`];
    } else if (action === 'reject') {
      if (!['pending_review', 'pending_pay', 'pending_activate'].includes(app.status)) throw badRequest('当前状态不可驳回');
      patch.status = 'rejected';
      patch.rejectReason = reason;
      notice = ['角色申请未通过', `很遗憾，您的${cityText}${app.planName}申请未通过：${reason}`];
    } else if (action === 'reject_proof') {
      if (app.status !== 'pending_activate') throw badRequest('当前状态不可退回凭证');
      patch.status = 'pending_pay';
      patch.proof = { ...(app.proof || {}), rejectedAt: now, rejectReason: reason };
      notice = ['付款凭证需重新提交', `${cityText}${app.planName}付款凭证审核未通过：${reason}，请核对后重新上传`];
    } else if (action === 'confirm_payment') {
      if (!['pending_activate', 'pending_pay'].includes(app.status)) throw badRequest('当前状态不可确认收款');
      patch.status = 'pending_activate';
      patch.paymentConfirmedAt = now;
      patch.paymentConfirmedBy = actor.id;
      patch.paidAmountCents = Math.round(Number(input.paidAmountCents) || (app.proof && app.proof.amountCents) || app.priceCents);
      notice = ['付款已确认', `${cityText}${app.planName}付款已确认，平台将为您开通角色及合作伙伴账号`];
    } else if (action === 'cancel') {
      if (app.status === 'active') throw badRequest('已开通的申请不可取消');
      patch.status = 'cancelled';
      patch.rejectReason = reason;
    } else if (action === 'activate') {
      if (app.status === 'active') throw badRequest('该申请已开通');
      if (app.status === 'rejected' || app.status === 'cancelled') throw badRequest('已驳回或取消的申请不可直接开通');
      if (['pending_review', 'pending_pay'].includes(app.status) && !input.force) throw badRequest('请先确认收款后再开通（或传 force 强制开通）');
      if (isEmployeeUser(applicant)) throw badRequest('员工账号不可开通团长/代理');
      const plans = await ensureTierPlans(tx);
      const plan = plans.get(app.planKey) || planForRole(plans, app.role, app.cityLevel);
      if (!plan) throw badRequest('角色方案不存在');
      const periodDays = Number(plan.periodDays) || PLAN_DAYS;
      const activated = await activateRoleInTx(tx, { app, applicant, plan, actor, reason, now, force: !!input.force });
      Object.assign(patch, activated.patch);
      partnerAccount = activated.partnerAccount;
      notice = ['角色已开通', `${cityText}${app.planName}已开通，有效期至 ${new Date(activated.patch.expireAt).toISOString().slice(0, 10)}${partnerAccount ? `，区域经理管理端账号：${partnerAccount.username}${partnerAccount.initialPassword ? `，初始密码：${partnerAccount.initialPassword}` : ''}（也可在用户端区域代理页查看并复制）` : ''}`];
    }
    const updated = await tx.update('tier_applications', app.id, patch, { expectedVersion: app._v });
    if (notice) await tx.insert('notifications', newId('ntf'), { userId: app.userId, type: 'role_application', title: notice[0], content: notice[1], read: false, createdAt: now });
    await audit(tx, { action: `role_application_${action}`, module: 'roles', actor, target: app.id, detail: { applicantId: app.userId, role: app.role, cityName: app.cityName || null, planKey: app.planKey, reason, force: !!input.force }, ip: meta.ip, requestId: meta.requestId });
    return { application: publicApplication(updated), partnerAccount };
  });
  return result;
}

async function activateRoleInTx(tx, { app, applicant, plan, actor, reason, now, force }) {
  const periodDays = Number(plan.periodDays) || PLAN_DAYS;
  const periodMs = periodDays * 86400000;
  const patch = { status: 'active', activatedAt: now, activatedBy: actor.id, expireAt: 0, planVersion: plan.version || 1, updatedAt: now, timeline: [...(app.timeline || []), { at: now, action: 'activate', by: actor.id, byName: actor.name || '' }] };
  let partnerAccount = null;
  const historyBase = { userId: app.userId, applicationId: app.id, role: app.role, operatorId: actor.id, operatorName: actor.name || '', reason: reason || '', createdAt: now };
  if (app.role === 'leader') {
    const user = await tx.get('users', applicant.id);
    const base = (user.roleExpireAt && Number(user.roleExpireAt) > now && user.role === 'leader') ? Number(user.roleExpireAt) : now;
    const expireAt = base + periodMs;
    patch.expireAt = expireAt;
    const team = await ensureLeaderTeam(tx, user, now);
    const fields = {
      role: 'leader', roleExpireAt: expireAt, roleStartAt: user.roleStartAt && user.role === 'leader' ? user.roleStartAt : now,
      isLeader: true, leaderStatus: 'active', teamId: team.id, leaderTeamId: team.id, tierPlanKey: plan.key, roleSource: 'paid_apply',
      opened: true, promoterActivatedAt: user.promoterActivatedAt || now, level: Math.max(2, Number(user.level) || 1), protectedMonth: user.protectedMonth || monthKey(now),
      updatedAt: now
    };
    await tx.update('users', user.id, fields, { expectedVersion: user._v });
    const fee = await tx.insert('role_fee_orders', newId('rfo'), { applicationId: app.id, userId: user.id, role: 'leader', planKey: plan.key, planVersion: plan.version || 1, cityName: null, amountCents: app.priceCents, paidAmountCents: app.paidAmountCents || app.priceCents, status: 'paid', type: 'new', periodStartAt: base, periodEndAt: expireAt, operatorId: actor.id, operatorName: actor.name || '', createdAt: now });
    await tx.insert('user_role_history', newId('urh'), { ...historyBase, fromRole: user.role || 'normal', toRole: 'leader', teamId: team.id, expireAt, feeOrderId: fee.id });
    // 团长不设独立管理端：团队、团员下级与佣金记录统一在小程序推客中心 / 团长中心查看
    partnerAccount = null;
  } else {
    const cityName = app.cityName;
    const normCity = normalizeCityName(cityName);
    const activeAgents = await tx.list('region_agents', { status: 'active' });
    // 严格限制一个城市只有一个区域代理账号（不论是否到期，未清理的 active 记录同样占用城市）
    const existingOthers = activeAgents.filter(a => a.userId !== app.userId && normalizeCityName(a.cityName) === normCity);
    if (existingOthers.length) throw conflict('该城市已有区域代理账号，严格限制一个城市仅一个代理');
    const user = await tx.get('users', applicant.id);
    const sameAgent = (await tx.findBy('region_agents', 'userId', user.id)).find(a => a.status === 'active' && a.cityName === cityName);
    const base = sameAgent && Number(sameAgent.expireAt) > now ? Number(sameAgent.expireAt) : now;
    const expireAt = base + periodMs;
    const agentId = sameAgent ? sameAgent.id : newId('rag');
    const agentDoc = {
      userId: user.id, userNickname: user.nickname || '', cityName, cityCode: app.cityCode || null, cityLevel: app.cityLevel || cityLevelOf(cityName),
      planKey: plan.key, priceCents: plan.priceCents, annualKpi: plan.annualKpi || null, status: 'active', startAt: sameAgent ? sameAgent.startAt : now,
      expireAt, renewalCount: sameAgent ? (Number(sameAgent.renewalCount) || 0) : 0, kpiCycleStartAt: sameAgent ? sameAgent.kpiCycleStartAt : now,
      updatedAt: now, updatedBy: actor.id
    };
    if (sameAgent) await tx.update('region_agents', sameAgent.id, agentDoc, { expectedVersion: sameAgent._v });
    else await tx.insert('region_agents', agentId, { ...agentDoc, createdAt: now, createdBy: actor.id });
    // 一个账号可代理多个城市：汇总全部生效城市的有效期与城市名
    const allAgents = (await tx.findBy('region_agents', 'userId', user.id)).filter(a => a.status === 'active' && (!a.expireAt || Number(a.expireAt) > now));
    const maxExpire = allAgents.reduce((m, a) => Math.max(m, Number(a.expireAt) || 0), expireAt);
    const allCities = Array.from(new Set(allAgents.map(a => a.cityName).filter(Boolean)));
    const fields = {
      role: 'region_agent', roleExpireAt: maxExpire, roleStartAt: user.roleStartAt && user.role === 'region_agent' ? user.roleStartAt : now,
      serviceCity: allCities.join('、') || cityName, serviceCityCode: app.cityCode || null, serviceCityLevel: app.cityLevel || cityLevelOf(cityName), tierPlanKey: plan.key,
      isLeader: user.isLeader || false, opened: true, promoterActivatedAt: user.promoterActivatedAt || now, level: Math.max(3, Number(user.level) || 1),
      regionAgentId: user.regionAgentId || agentId, updatedAt: now
    };
    await tx.update('users', user.id, fields, { expectedVersion: user._v });
    // 把该城市尚未归属代理的团长 / 个人用户归入该代理，确保每个账号只隶属于一个区域代理
    await assignCityUsersToAgent(tx, { id: agentId, cityName }, now);
    const fee = await tx.insert('role_fee_orders', newId('rfo'), { applicationId: app.id, userId: user.id, role: 'region_agent', planKey: plan.key, planVersion: plan.version || 1, cityName, amountCents: app.priceCents, paidAmountCents: app.paidAmountCents || app.priceCents, status: 'paid', type: 'new', periodStartAt: base, periodEndAt: expireAt, regionAgentId: agentId, operatorId: actor.id, operatorName: actor.name || '', createdAt: now });
    await tx.insert('user_role_history', newId('urh'), { ...historyBase, fromRole: user.role || 'normal', toRole: 'region_agent', cityName, regionAgentId: agentId, expireAt, feeOrderId: fee.id });
    const accSvc = require('./accounts');
    partnerAccount = await accSvc.ensurePartnerAccountInTx(tx, { partnerRole: 'region_agent', userId: user.id, orgId: agentId, orgIds: allAgents.map(a => a.id), orgName: `${allCities.join('、') || cityName}区域代理`, cityCode: app.cityCode || null, cityName: allCities.join('、') || cityName, expireAt: maxExpire, displayName: user.nickname || '区域代理', createdBy: actor.id });
  }
  return { patch, partnerAccount };
}

async function fetchAll(storeOrTx, collection, where = {}, max = 20000) {
  const out = [];
  let offset = 0;
  const page = 1000;
  while (out.length < max) {
    const res = await storeOrTx.query(collection, { where, limit: page, offset, orderBy: 'createdAt', orderDir: 'asc' });
    const items = res.items || [];
    out.push(...items);
    if (items.length < page || out.length >= (res.total || 0)) break;
    offset += page;
  }
  return out.slice(0, max);
}

async function findActiveRegionAgent(storeOrTx, cityName, now = Date.now()) {
  const norm = normalizeCityName(cityName);
  if (!norm) return null;
  // 事务对象（IndexedStore tx）没有 query 下推方法，统一用 list，确保下单事务内可用
  let items = [];
  if (typeof storeOrTx.list === 'function') items = await storeOrTx.list('region_agents', { status: 'active' });
  else if (typeof storeOrTx.query === 'function') items = (await storeOrTx.query('region_agents', { where: { status: 'active' }, limit: 1000 })).items || [];
  return (items || []).find(a => normalizeCityName(a.cityName) === norm && Number(a.expireAt || 0) > now) || null;
}

/** 将用户绑定到其所在城市的区域代理（仅当用户尚未归属任何代理时；每个账号只隶属于一个区域代理） */
async function bindUserToRegionAgent(storeOrTx, userId, cityName, now = Date.now()) {
  if (!userId || !cityName) return null;
  const user = await storeOrTx.get('users', userId).catch(() => null);
  if (!user) return null;
  if (user.regionAgentExempt || user.noUpstream || user.upstreamExempt) return null;
  if (user.regionAgentId) return user.regionAgentId;
  if (isEmployeeUser(user)) return null;
  if (normalizeCityName(user.city || '') !== normalizeCityName(cityName)) return null;
  const agent = await findActiveRegionAgent(storeOrTx, cityName, now);
  if (!agent) return null;
  await storeOrTx.update('users', userId, {
    regionAgentId: agent.id, regionAgentCity: agent.cityName, regionAgentAssignedAt: now, updatedAt: now
  }, user._v != null ? { expectedVersion: user._v } : undefined);
  return agent.id;
}

/**
 * 区域代理解约/到期释放后，清理仍指向该代理记录的普通用户绑定（users.regionAgentId 存的是代理记录 ID）。
 * 否则这些用户会一直保留失效代理归属，且新代理入驻时因「已有归属」不会接管。
 */
async function releaseAgentUserBindings(tx, agent, now = Date.now()) {
  if (!agent || !agent.id) return 0;
  let users = [];
  try {
    if (typeof tx.query === 'function') users = await fetchAll(tx, 'users', { regionAgentId: agent.id }, 20000);
    else if (typeof tx.list === 'function') users = await tx.list('users', { regionAgentId: agent.id });
  } catch (e) { return 0; }
  let count = 0;
  for (const u of users || []) {
    if (!u || u.regionAgentId !== agent.id) continue;
    try {
      const fresh = await tx.get('users', u.id);
      if (!fresh || fresh.regionAgentId !== agent.id) continue;
      await tx.update('users', fresh.id, { regionAgentId: null, regionAgentCity: null, regionAgentAssignedAt: null, updatedAt: now }, { expectedVersion: fresh._v });
      count += 1;
    } catch (e) { /* 单用户清理失败不影响代理释放 */ }
  }
  return count;
}

/** 区域代理开通/续费后，把该城市尚未归属代理的用户（含团长）归入该代理；已归属其他代理的不变 */
async function assignCityUsersToAgent(tx, agent, now = Date.now()) {
  if (!agent || !agent.id) return 0;
  const norm = normalizeCityName(agent.cityName);
  if (!norm) return 0;
  let users = [];
  if (typeof tx.query === 'function') users = await fetchAll(tx, 'users', {}, 50000);
  else if (typeof tx.list === 'function') users = await tx.list('users', {});
  let count = 0;
  for (const u of users || []) {
    if (!u || u.regionAgentId || isEmployeeUser(u)) continue;
    if (u.regionAgentExempt || u.noUpstream || u.upstreamExempt) continue;
    if (normalizeCityName(u.city || '') !== norm) continue;
    await tx.update('users', u.id, {
      regionAgentId: agent.id, regionAgentCity: agent.cityName, regionAgentAssignedAt: now, updatedAt: now
    }, u._v != null ? { expectedVersion: u._v } : undefined);
    count++;
  }
  return count;
}

async function findEmployeeByUserId(storeOrTx, userId) {
  if (!userId) return null;
  const list = await storeOrTx.findBy('employees', 'employeeUserId', userId);
  return list.find(e => e.status === 'active' && (e.ownerType === 'leader' || e.ownerType === 'region_agent')) || null;
}

/** 下单时构造角色上下文：城市、本地生活、区域代理、员工归属、买家/分享人角色 */
async function buildOrderRoleContext(storeOrTx, { buyer, sharer, product, scene, now = Date.now() }) {
  const p = product || {};
  const rawCity = p.city || p.storeCity || p.cityName || p.store_city || p.productCity || null;
  let productCity = null;
  if (rawCity) {
    const found = cityCatalog.findCity(String(rawCity));
    productCity = found ? found.name : String(rawCity).trim();
  }
  const effectiveScene = String(scene || p.scene || p.platformScene || '').trim();
  const isLocalLife = isLocalLifeScene(effectiveScene);
  let regional = null;
  if (isLocalLife && productCity) {
    const agent = await findActiveRegionAgent(storeOrTx, productCity, now);
    if (agent) regional = { agentId: agent.id, agentUserId: agent.userId, cityName: agent.cityName, cityCode: agent.cityCode || null };
  }
  const empBuyerDoc = await findEmployeeByUserId(storeOrTx, buyer && buyer.id);
  const empSharerDoc = sharer ? await findEmployeeByUserId(storeOrTx, sharer.id) : null;
  // ownerId 为佣金实际归属用户的 ID；orgId 为组织标识（团长=团队ID，代理=代理记录ID）
  const toEmp = (e) => e ? {
    employeeId: e.id, employeeUserId: e.employeeUserId || null,
    ownerType: e.ownerType, orgType: e.ownerType,
    ownerId: e.ownerUserId || null, orgId: e.ownerId || e.orgId || null
  } : null;
  return {
    productCity,
    isLocalLife,
    regional,
    employee: { buyer: toEmp(empBuyerDoc), sharer: toEmp(empSharerDoc) },
    buyerRole: effectiveRoleOf(buyer, now),
    sharerRole: sharer ? effectiveRoleOf(sharer, now) : null,
    employeeId: empBuyerDoc ? empBuyerDoc.id : (empSharerDoc ? empSharerDoc.id : null)
  };
}

function quarterOf(ts, cycleStart) {
  const days = Math.max(0, (Number(ts) - Number(cycleStart)) / 86400000);
  return Math.min(4, Math.floor(days / 91.25) + 1);
}

/** 区域代理年度 KPI：本地生活按门店城市且归属该代理的有效订单 */
async function getAgentKpi(storeOrTx, agent, now = Date.now()) {
  const plans = await getTierPlans(storeOrTx).catch(() => []);
  const plan = plans.find(p => p.key === agent.planKey) || null;
  const kpi = (plan && plan.annualKpi) || agent.annualKpi || {};
  const cycleStart = Number(agent.kpiCycleStartAt || agent.startAt || agent.createdAt || now);
  const cycleEnd = Number(agent.expireAt || 0) || (cycleStart + PLAN_DAYS * 86400000);
  let orders = [];
  try {
    if (agent.cityName) orders = await fetchAll(storeOrTx, 'orders', { productCity: agent.cityName }, 20000);
  } catch (e) { orders = []; }
  const byAgent = (await fetchAll(storeOrTx, 'orders', { regionalAgentId: agent.userId }, 5000).catch(() => []));
  const map = new Map();
  for (const o of [...orders, ...byAgent]) map.set(o.id, o);
  const inCycle = Array.from(map.values()).filter(o => {
    if (!['credited', 'completed'].includes(o.status)) return false;
    const t = Number(o.creditedAt || o.settledAt || o.createdAt || 0);
    if (!t || t < cycleStart || t > cycleEnd) return false;
    const cityOk = o.productCity && normalizeCityName(o.productCity) === normalizeCityName(agent.cityName);
    return cityOk || o.regionalAgentId === agent.userId;
  });
  const sum = (list, f) => list.reduce((s, o) => s + (Number(o[f]) || 0), 0);
  const annualNetCCents = sum(inCycle, 'netCCents');
  const gmvCents = sum(inCycle, 'payAmountCents');
  const validOrders = inCycle.length;
  const regionalAwardCents = inCycle.reduce((s, o) => s + (Number(o.commissionSnapshot && o.commissionSnapshot.regionalAwardCents) || 0), 0);
  const quarters = [1, 2, 3, 4].map(q => {
    const list = inCycle.filter(o => quarterOf(Number(o.creditedAt || o.settledAt || o.createdAt || 0), cycleStart) === q);
    return { quarter: q, orders: list.length, gmvCents: sum(list, 'payAmountCents'), netCCents: sum(list, 'netCCents'), regionalAwardCents: list.reduce((s, o) => s + (Number(o.commissionSnapshot && o.commissionSnapshot.regionalAwardCents) || 0), 0) };
  });
  const targetNetC = Number(kpi.annualNetCCents || 0);
  const minOrders = Number(kpi.minValidOrders || 0);
  const violationFlag = !!(agent.violationFlag || agent.violationAt);
  const debtCents = Math.max(0, Number(agent.debtCents) || 0);
  const qualified = targetNetC > 0 && annualNetCCents >= targetNetC && validOrders >= minOrders && (!kpi.requireNoViolation || !violationFlag) && (!kpi.requireNoDebt || debtCents <= 0);
  const discountRate = qualified ? Number((plan && plan.renewalRules && plan.renewalRules.discountRate) || 0.7) : 1;
  const fullPriceCents = Number((plan && plan.priceCents) || agent.priceCents || 0);
  const quoteCents = Math.round(fullPriceCents * discountRate);
  const daysToExpire = Math.floor((cycleEnd - now) / 86400000);
  return {
    agentId: agent.id, userId: agent.userId, cityName: agent.cityName, cityLevel: agent.cityLevel, cityLevelLabel: CITY_LEVEL_LABELS[agent.cityLevel] || '',
    planKey: agent.planKey, planName: plan ? plan.name : '', status: agent.status,
    cycleStart, cycleEnd, cycleStartText: new Date(cycleStart).toISOString().slice(0, 10), cycleEndText: new Date(cycleEnd).toISOString().slice(0, 10),
    daysToExpire,
    targetNetCCents: targetNetC, targetNetCYuan: yuan(targetNetC),
    annualNetCCents, annualNetCYuan: yuan(annualNetCCents),
    minValidOrdersTarget: minOrders, validOrders, gmvCents, gmvYuan: yuan(gmvCents), regionalAwardCents, regionalAwardYuan: yuan(regionalAwardCents),
    progressBps: targetNetC > 0 ? Math.min(10000, Math.round(annualNetCCents * 10000 / targetNetC)) : 0,
    orderProgressBps: minOrders > 0 ? Math.min(10000, Math.round(validOrders * 10000 / minOrders)) : 0,
    violationFlag, debtCents, debtYuan: yuan(debtCents),
    qualified, discountRate, fullPriceCents, fullPriceYuan: yuan(fullPriceCents), quoteCents, quoteYuan: yuan(quoteCents),
    quoteLabel: qualified ? '达标续费 7 折' : '未达标原价续费',
    quarters
  };
}

async function adminListRegionAgents(ctx, query = {}) {
  const where = {};
  if (query.status) where.status = String(query.status);
  if (query.cityName) where.cityName = String(query.cityName);
  const res = await ctx.store.query('region_agents', {
    where,
    search: query.keyword ? { fields: ['cityName', 'userNickname'], value: String(query.keyword) } : undefined,
    orderBy: 'createdAt', orderDir: 'desc', limit: Math.min(200, Number(query.limit) || 50), offset: Math.max(0, Number(query.offset) || 0)
  });
  const now = Date.now();
  // 多城市支持：同一账号可代理多个城市，返回该账号名下全部城市与统一管理端账号
  const allAgents = await ctx.store.list('region_agents').catch(() => []);
  const allPartners = await ctx.store.list('admin_users').catch(() => []);
  const agentsByUser = new Map();
  for (const x of allAgents) {
    if (!x || x.status !== 'active') continue;
    if (!agentsByUser.has(x.userId)) agentsByUser.set(x.userId, []);
    agentsByUser.get(x.userId).push(x);
  }
  const partnerByUser = new Map();
  for (const p of allPartners) {
    if (p && p.accountType === 'partner' && p.partnerRole === 'region_agent' && p.userId) partnerByUser.set(p.userId, p);
  }
  const items = [];
  for (const a of res.items || []) {
    const kpi = await getAgentKpi(ctx.store, a, now);
    const user = await ctx.store.get('users', a.userId).catch(() => null);
    const sibs = (agentsByUser.get(a.userId) || []).map(x => ({ id: x.id, cityName: x.cityName, cityLevel: x.cityLevel, cityLevelLabel: CITY_LEVEL_LABELS[x.cityLevel] || '', expireAt: x.expireAt, expireText: new Date(Number(x.expireAt) || 0).toISOString().slice(0, 10) }));
    const pa = partnerByUser.get(a.userId) || null;
    items.push({
      id: a.id, userId: a.userId, userNickname: a.userNickname || (user && user.nickname) || '', userPhone: user ? (user.phoneMask || '') : '',
      cityName: a.cityName, cityCode: a.cityCode || null, cityLevel: a.cityLevel, cityLevelLabel: CITY_LEVEL_LABELS[a.cityLevel] || '',
      planKey: a.planKey, priceCents: a.priceCents, priceYuan: yuan(a.priceCents), status: a.status, startAt: a.startAt, expireAt: a.expireAt,
      expireText: new Date(a.expireAt).toISOString().slice(0, 10), renewalCount: a.renewalCount || 0, kpi, operatorNotice: a.operatorNotice || '',
      cities: sibs, cityCount: sibs.length,
      partnerAccount: pa ? { id: pa.id, username: pa.username, status: pa.status, cityName: pa.cityName || '' } : null
    });
  }
  return { total: res.total, items };
}

async function adminRenewRegionAgent(ctx, actor, id, input = {}, meta = {}) {
  const now = Date.now();
  const result = await ctx.store.transaction(async (tx) => {
    const agent = await tx.get('region_agents', String(id || ''));
    if (!agent) throw notFound('区域代理不存在');
    if (agent.status === 'revoked') throw badRequest('已解约的代理不可续费');
    // 续费前再次确认该城市没有其他 active 代理账号
    const normCity = normalizeCityName(agent.cityName);
    const activeAgents = await tx.list('region_agents', { status: 'active' });
    if (activeAgents.some(a => a.id !== agent.id && normalizeCityName(a.cityName) === normCity)) {
      throw conflict('该城市已有区域代理账号，严格限制一个城市仅一个代理');
    }
    const user = await tx.get('users', agent.userId);
    if (!user) throw notFound('代理用户不存在');
    const plans = await ensureTierPlans(tx);
    const plan = plans.get(agent.planKey) || planForRole(plans, 'region_agent', agent.cityLevel);
    if (!plan) throw badRequest('代理方案不存在');
    const kpi = await getAgentKpi(tx, agent, now);
    const amountCents = input.amountCents !== undefined ? Math.max(0, Math.round(Number(input.amountCents) || 0)) : kpi.quoteCents;
    const periodMs = (Number(plan.periodDays) || PLAN_DAYS) * 86400000;
    const base = Math.max(now, Number(agent.expireAt) || now);
    const expireAt = base + periodMs;
    const cycleStart = Number(agent.expireAt) > now ? Number(agent.expireAt) : now;
    const patch = {
      status: 'active', expireAt, kpiCycleStartAt: cycleStart, renewalCount: (Number(agent.renewalCount) || 0) + 1,
      lastRenewalAt: now, lastRenewalAmountCents: amountCents, lastRenewalQualified: kpi.qualified,
      renewalReminderExpireAt: null, releasedAt: null, updatedAt: now, updatedBy: actor.id
    };
    const updatedAgent = await tx.update('region_agents', agent.id, patch, { expectedVersion: agent._v });
    const fee = await tx.insert('role_fee_orders', newId('rfo'), {
      applicationId: null, userId: agent.userId, role: 'region_agent', planKey: plan.key, planVersion: plan.version || 1, cityName: agent.cityName,
      amountCents: kpi.fullPriceCents, paidAmountCents: amountCents, discountRate: kpi.discountRate, qualified: kpi.qualified,
      status: 'paid', type: 'renewal', periodStartAt: cycleStart, periodEndAt: expireAt, regionAgentId: agent.id,
      operatorId: actor.id, operatorName: actor.name || '', createdAt: now
    });
    // 多城市：账号有效期取所有生效城市中的最长有效期
    const otherAgents = (await tx.findBy('region_agents', 'userId', agent.userId)).filter(a => a.status === 'active' && a.id !== agent.id && (!a.expireAt || Number(a.expireAt) > now));
    const maxExpire = Math.max(expireAt, ...otherAgents.map(a => Number(a.expireAt) || 0));
    const allCities = Array.from(new Set([agent.cityName, ...otherAgents.map(a => a.cityName)].filter(Boolean)));
    const userPatch = { role: 'region_agent', roleExpireAt: maxExpire, serviceCity: allCities.join('、'), isEmployee: false, updatedAt: now };
    if (user.role !== 'region_agent') { userPatch.roleStartAt = user.roleStartAt || now; userPatch.opened = true; }
    await tx.update('users', user.id, userPatch, { expectedVersion: user._v });
    await assignCityUsersToAgent(tx, agent, now);
    const accSvc = require('./accounts');
    await accSvc.syncPartnerAccountOrgsInTx(tx, { partnerRole: 'region_agent', userId: agent.userId, orgIds: [agent.id, ...otherAgents.map(a => a.id)], orgName: `${allCities.join('、')}区域代理`, cityName: allCities.join('、'), expireAt: maxExpire });
    await accSvc.reactivatePartnerAccountsInTx(tx, { orgType: 'region_agent', orgId: agent.id, expireAt: maxExpire, operatorId: actor.id });
    await tx.insert('user_role_history', newId('urh'), { userId: agent.userId, role: 'region_agent', action: 'renew', regionAgentId: agent.id, cityName: agent.cityName, fromRole: user.role || 'normal', toRole: 'region_agent', expireAt, feeOrderId: fee.id, qualified: kpi.qualified, operatorId: actor.id, operatorName: actor.name || '', createdAt: now });
    await tx.insert('notifications', newId('ntf'), { userId: agent.userId, type: 'role_renewed', title: '区域代理续费成功', content: `${agent.cityName}区域代理${kpi.qualified ? '已达标，享 7 折续费' : '按原价续费'}，有效期至 ${new Date(expireAt).toISOString().slice(0, 10)}`, read: false, createdAt: now });
    await audit(tx, { action: 'region_agent_renew', module: 'roles', actor, target: agent.id, detail: { cityName: agent.cityName, amountCents, qualified: kpi.qualified, expireAt }, ip: meta.ip, requestId: meta.requestId });
    return { agent: updatedAgent, kpi, feeOrderId: fee.id };
  });
  return { agentId: result.agent.id, cityName: result.agent.cityName, expireAt: result.agent.expireAt, expireText: new Date(result.agent.expireAt).toISOString().slice(0, 10), amountCents: result.kpi.quoteCents, kpi: result.kpi };
}

async function adminRevokeRegionAgent(ctx, actor, id, input = {}, meta = {}) {
  const reason = String(input.reason || '').trim().slice(0, 200);
  if (!reason) throw badRequest('请填写解约原因');
  const now = Date.now();
  const result = await ctx.store.transaction(async (tx) => {
    const agent = await tx.get('region_agents', String(id || ''));
    if (!agent) throw notFound('区域代理不存在');
    if (agent.status === 'revoked') throw badRequest('该代理已解约');
    const user = await tx.get('users', agent.userId);
    const patch = { status: 'revoked', revokedAt: now, revokedBy: actor.id, revokeReason: reason, releasedAt: now, updatedAt: now };
    await tx.update('region_agents', agent.id, patch, { expectedVersion: agent._v });
    const remaining = (await tx.findBy('region_agents', 'userId', agent.userId)).filter(a => a.id !== agent.id && a.status === 'active' && (!a.expireAt || Number(a.expireAt) > now));
    const accSvc = require('./accounts');
    if (user) {
      if (remaining.length) {
        const maxExpire = remaining.reduce((m, a) => Math.max(m, Number(a.expireAt) || 0), 0);
        const cities = Array.from(new Set(remaining.map(a => a.cityName).filter(Boolean)));
        await tx.update('users', user.id, { role: 'region_agent', roleExpireAt: maxExpire, serviceCity: cities.join('、'), updatedAt: now }, { expectedVersion: user._v });
        await tx.insert('user_role_history', newId('urh'), { userId: user.id, role: 'region_agent', action: 'revoke', regionAgentId: agent.id, cityName: agent.cityName, fromRole: user.role || 'region_agent', toRole: 'region_agent', reason, operatorId: actor.id, operatorName: actor.name || '', createdAt: now });
        await tx.insert('notifications', newId('ntf'), { userId: user.id, type: 'role_revoked', title: '区域代理已解约', content: `${agent.cityName}区域代理已解约，城市已释放：${reason}；您仍代理 ${cities.join('、')}，账号可继续管理剩余城市`, read: false, createdAt: now });
        await accSvc.syncPartnerAccountOrgsInTx(tx, { partnerRole: 'region_agent', userId: user.id, orgIds: remaining.map(a => a.id), orgName: `${cities.join('、')}区域代理`, cityName: cities.join('、'), expireAt: maxExpire || null });
      } else {
        const userPatch = { role: user.opened ? 'promoter' : 'normal', roleExpireAt: null, serviceCity: null, serviceCityCode: null, serviceCityLevel: null, tierPlanKey: null, regionAgentId: null, isEmployee: false, updatedAt: now };
        await tx.update('users', user.id, userPatch, { expectedVersion: user._v });
        await tx.insert('user_role_history', newId('urh'), { userId: user.id, role: 'region_agent', action: 'revoke', regionAgentId: agent.id, cityName: agent.cityName, fromRole: user.role || 'region_agent', toRole: userPatch.role, reason, operatorId: actor.id, operatorName: actor.name || '', createdAt: now });
        await tx.insert('notifications', newId('ntf'), { userId: user.id, type: 'role_revoked', title: '区域代理已解约', content: `${agent.cityName}区域代理已解约，城市已释放：${reason}`, read: false, createdAt: now });
        await accSvc.disablePartnerAccountsInTx(tx, { orgType: 'region_agent', orgId: agent.id, operatorId: actor.id, reason: `代理解约：${reason}` });
      }
    }
    await audit(tx, { action: 'region_agent_revoke', module: 'roles', actor, target: agent.id, detail: { cityName: agent.cityName, reason, remainingCities: remaining.map(a => a.cityName) }, ip: meta.ip, requestId: meta.requestId });
    // 清理该代理记录下的用户归属，便于新代理接管及避免归属悬空
    await releaseAgentUserBindings(tx, agent, now);
    return agent;
  });
  return { id: result.id, cityName: result.cityName, status: 'revoked', reason };
}

/** 定时任务：代理/团长到期释放、到期前 30 天报价提醒 */
async function runRegionAgentMaintenance(ctx, now = Date.now()) {
  const { store } = ctx;
  const accSvc = require('./accounts');
  const stats = { agentsReleased: 0, agentReminders: 0, leadersExpired: 0, leaderReminders: 0, accountsDisabled: 0 };
  const day = 86400000;
  // 1) 区域代理到期释放 + 30 天报价提醒
  const agents = await fetchAll(store, 'region_agents', {}, 5000);
  for (const agent of agents) {
    if (agent.status === 'revoked') continue;
    const expireAt = Number(agent.expireAt) || 0;
    if (expireAt && expireAt <= now && agent.status === 'active') {
      await store.transaction(async (tx) => {
        const fresh = await tx.get('region_agents', agent.id);
        if (!fresh || fresh.status !== 'active' || Number(fresh.expireAt) > now) return;
        await tx.update('region_agents', fresh.id, { status: 'expired', releasedAt: now, updatedAt: now }, { expectedVersion: fresh._v });
        const user = await tx.get('users', fresh.userId);
        const remaining = (await tx.findBy('region_agents', 'userId', fresh.userId)).filter(a => a.id !== fresh.id && a.status === 'active' && (!a.expireAt || Number(a.expireAt) > now));
        if (remaining.length) {
          // 该账号还有其他生效城市：保留区域代理身份，仅移除到期城市
          const maxExpire = remaining.reduce((m, a) => Math.max(m, Number(a.expireAt) || 0), 0);
          const cities = Array.from(new Set(remaining.map(a => a.cityName).filter(Boolean)));
          if (user && user.role === 'region_agent') {
            await tx.update('users', user.id, { roleExpireAt: maxExpire, serviceCity: cities.join('、'), updatedAt: now }, { expectedVersion: user._v });
            await tx.insert('notifications', newId('ntf'), { userId: user.id, type: 'role_expired', title: '区域代理授权已到期', content: `${fresh.cityName}区域代理授权已到期，城市已释放；您仍代理 ${cities.join('、')}，可继续管理剩余城市`, read: false, createdAt: now });
          }
          await accSvc.syncPartnerAccountOrgsInTx(tx, { partnerRole: 'region_agent', userId: fresh.userId, orgIds: remaining.map(a => a.id), orgName: `${cities.join('、')}区域代理`, cityName: cities.join('、'), expireAt: maxExpire || null });
        } else {
          if (user && user.role === 'region_agent') {
            const toRole = user.opened ? 'promoter' : 'normal';
            await tx.update('users', user.id, { role: toRole, roleExpireAt: null, serviceCity: null, serviceCityCode: null, serviceCityLevel: null, tierPlanKey: null, regionAgentId: null, updatedAt: now }, { expectedVersion: user._v });
            await tx.insert('user_role_history', newId('urh'), { userId: user.id, role: 'region_agent', action: 'expire', regionAgentId: fresh.id, cityName: fresh.cityName, fromRole: 'region_agent', toRole, expireAt: fresh.expireAt, createdAt: now });
            await tx.insert('notifications', newId('ntf'), { userId: user.id, type: 'role_expired', title: '区域代理授权已到期', content: `${fresh.cityName}区域代理授权已到期，城市已释放；可在推客中心重新申请或联系平台续约`, read: false, createdAt: now });
          }
          await accSvc.disablePartnerAccountsInTx(tx, { orgType: 'region_agent', orgId: fresh.id, operatorId: 'system', reason: '区域代理授权到期未续费' });
        }
        await tx.insert('region_agent_events', newId('rae'), { agentId: fresh.id, userId: fresh.userId, cityName: fresh.cityName, type: 'released', expireAt: fresh.expireAt, createdAt: now });
        await releaseAgentUserBindings(tx, fresh, now);
        await audit(tx, { action: 'region_agent_expire_release', module: 'roles', actor: { type: 'system', id: 'system', name: '系统任务', role: 'system' }, target: fresh.id, detail: { cityName: fresh.cityName, expireAt: fresh.expireAt } });
      });
      stats.agentsReleased += 1;
      stats.accountsDisabled += 1;
      continue;
    }
    if (agent.status === 'active' && expireAt > now && expireAt - now <= 30 * day && agent.renewalReminderExpireAt !== expireAt) {
      const kpi = await getAgentKpi(store, agent, now);
      await store.update('region_agents', agent.id, { renewalReminderExpireAt: expireAt, renewalQuoteCents: kpi.quoteCents, renewalQuoteQualified: kpi.qualified, updatedAt: now }, { expectedVersion: agent._v });
      await store.insert('notifications', newId('ntf'), {
        userId: agent.userId, type: 'role_renew_reminder', title: '区域代理续费提醒',
        content: `${agent.cityName}区域代理将于 ${kpi.cycleEndText} 到期，${kpi.qualified ? '年度 KPI 已达标，续费享 7 折' : '年度 KPI 未达标，按原价续费'}，续费报价 ¥${yuan(kpi.quoteCents)}，请及时联系平台办理续约`,
        read: false, createdAt: now
      });
      stats.agentReminders += 1;
    }
  }
  // 2) 团长到期提醒 + 到期降级
  const leaders = (await fetchAll(store, 'users', { role: 'leader' }, 20000));
  for (const u of leaders) {
    const expireAt = Number(u.roleExpireAt) || 0;
    if (!expireAt) continue;
    if (expireAt <= now) {
      await store.transaction(async (tx) => {
        const fresh = await tx.get('users', u.id);
        if (!fresh || fresh.role !== 'leader') return;
        const toRole = fresh.opened ? 'promoter' : 'normal';
        await tx.update('users', fresh.id, { role: toRole, roleExpireAt: null, isLeader: false, leaderStatus: 'expired', tierPlanKey: null, updatedAt: now }, { expectedVersion: fresh._v });
        await tx.insert('user_role_history', newId('urh'), { userId: fresh.id, role: 'leader', action: 'expire', fromRole: 'leader', toRole, expireAt: fresh.roleExpireAt, createdAt: now });
        await tx.insert('notifications', newId('ntf'), { userId: fresh.id, type: 'role_expired', title: '团长权益已到期', content: '您的团长有效期已届满，团长管理奖与员工管理权益已暂停；如需续费请联系平台客服开通', read: false, createdAt: now });
        await accSvc.disablePartnerAccountsInTx(tx, { orgType: 'leader', orgId: fresh.leaderTeamId || fresh.teamId, operatorId: 'system', reason: '团长权益到期' });
        await audit(tx, { action: 'leader_expire', module: 'roles', actor: { type: 'system', id: 'system', name: '系统任务', role: 'system' }, target: fresh.id, detail: { expireAt: fresh.roleExpireAt } });
      });
      stats.leadersExpired += 1;
      continue;
    }
    if (expireAt - now <= 30 * day && u.renewalReminderExpireAt !== expireAt) {
      const plans = await ensureTierPlans(store);
      const plan = plans.get('leader_annual');
      const price = plan ? (Number(plan.promoPriceCents) || Number(plan.priceCents) || 19900) : 19900;
      await store.update('users', u.id, { renewalReminderExpireAt: expireAt, updatedAt: now }, { expectedVersion: u._v });
      await store.insert('notifications', newId('ntf'), {
        userId: u.id, type: 'role_renew_reminder', title: '团长续费提醒',
        content: `您的团长有效期将于 ${new Date(expireAt).toISOString().slice(0, 10)} 到期，续费 ¥${yuan(price)}/年，到期未续费将暂停团长权益`,
        read: false, createdAt: now
      });
      stats.leaderReminders += 1;
    }
  }
  return stats;
}

async function getRegionOverview(ctx, query = {}) {
  const now = Date.now();
  const agents = await fetchAll(ctx.store, 'region_agents', {}, 2000);
  const rows = [];
  const totals = { agentCount: 0, activeAgentCount: 0, validOrders: 0, gmvCents: 0, annualNetCCents: 0, regionalAwardCents: 0, quotedRenewalCents: 0, qualifiedCount: 0 };
  for (const a of agents) {
    if (a.status === 'revoked' && query.includeRevoked !== '1') continue;
    const kpi = await getAgentKpi(ctx.store, a, now);
    const user = await ctx.store.get('users', a.userId).catch(() => null);
    const fullPhone = decryptBoundPhone(ctx, user);
    rows.push({ id: a.id, userId: a.userId, userNickname: a.userNickname || (user && user.nickname) || '', userPhone: fullPhone || (user && user.phoneMask) || '', userPhoneMask: (user && user.phoneMask) || (fullPhone ? maskPhone(fullPhone) : ''), cityName: a.cityName, cityLevel: a.cityLevel, cityLevelLabel: kpi.cityLevelLabel, status: a.status, expireAt: a.expireAt, expireText: kpi.cycleEndText, daysToExpire: kpi.daysToExpire, kpi });
    totals.agentCount += 1;
    if (a.status === 'active') totals.activeAgentCount += 1;
    totals.validOrders += kpi.validOrders;
    totals.gmvCents += kpi.gmvCents;
    totals.annualNetCCents += kpi.annualNetCCents;
    totals.regionalAwardCents += kpi.regionalAwardCents;
    totals.quotedRenewalCents += kpi.quoteCents;
    if (kpi.qualified) totals.qualifiedCount += 1;
  }
  rows.sort((a, b) => b.kpi.annualNetCCents - a.kpi.annualNetCCents);
  return {
    generatedAt: now,
    totals: { ...totals, gmvYuan: yuan(totals.gmvCents), annualNetCYuan: yuan(totals.annualNetCCents), regionalAwardYuan: yuan(totals.regionalAwardCents), quotedRenewalYuan: yuan(totals.quotedRenewalCents) },
    items: rows
  };
}

/** 解析管理端设置的团长期限：到期日期 YYYY-MM-DD（按北京时间当日 23:59:59）或天数 */
function parseLeaderExpireAt(input, now, defaultDays) {
  const raw = input || {};
  if (raw.expireAt) {
    const ts = Number(raw.expireAt);
    if (!Number.isFinite(ts) || ts <= now) throw badRequest('到期时间必须晚于当前时间');
    return Math.round(ts);
  }
  if (raw.expireDate) {
    const s = String(raw.expireDate).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw badRequest('到期日期格式应为 YYYY-MM-DD');
    const ts = Date.parse(`${s}T23:59:59+08:00`);
    if (!Number.isFinite(ts)) throw badRequest('到期日期无效');
    if (ts <= now) throw badRequest('到期日期必须晚于当前时间');
    return ts;
  }
  const days = Number(raw.periodDays);
  const useDays = Number.isFinite(days) && days > 0 ? Math.min(3660, Math.round(days)) : defaultDays;
  return now + useDays * 86400000;
}

/**
 * 管理端人工开通 / 续期团长：客服确认收款后，管理员在用户管理找到账号直接开通并设置有效期
 * （不再校验推客等级、开通天数、团队业绩等自助申请门槛）
 */
async function adminGrantLeader(ctx, actor, userId, input = {}, meta = {}) {
  const now = Date.now();
  const plans = await ensureTierPlans(ctx.store);
  const plan = plans.get('leader_annual') || null;
  const defaultDays = Number((plan && plan.periodDays) || PLAN_DAYS);
  const expireAt = parseLeaderExpireAt(input, now, defaultDays);
  const reason = String(input.reason || '客服确认收款后开通团长权限').trim().slice(0, 200);
  const teamNameInput = String(input.teamName || '').trim().slice(0, 40);
  const regionAgentInput = input.regionAgentId !== undefined && input.regionAgentId !== null
    ? String(input.regionAgentId).trim()
    : String(input.regionAgentCity || '').trim();
  return ctx.store.transaction(async (tx) => {
    const user = await tx.get('users', String(userId || ''));
    if (!user) throw notFound('用户不存在');
    if (isEmployeeUser(user)) throw badRequest('员工账号不能开通团长');
    const eff = effectiveRoleOf(user, now);
    if (user.role === 'region_agent' && eff === 'region_agent') throw badRequest('该账号已是区域代理，无需开通团长');
    const wasActiveLeader = !!(user.isLeader && user.leaderStatus === 'active');
    const team = await ensureLeaderTeam(tx, user, now);
    const patch = {
      role: 'leader', roleExpireAt: expireAt,
      roleStartAt: wasActiveLeader && user.roleStartAt ? user.roleStartAt : now,
      isLeader: true, leaderStatus: 'active', leaderTeamId: team.id, teamId: team.id,
      tierPlanKey: (plan && plan.key) || 'leader_annual', roleSource: 'admin_grant',
      leaderApprovedAt: wasActiveLeader && user.leaderApprovedAt ? user.leaderApprovedAt : now,
      protectedMonth: wasActiveLeader && user.protectedMonth ? user.protectedMonth : monthKey(now),
      leaderConsecutiveMissed: 0, renewalReminderExpireAt: null,
      opened: true, promoterActivatedAt: user.promoterActivatedAt || now, updatedAt: now
    };
    // 团长归属区域经理：平台管理员可在开通/续期时明确指定；留空则沿用原归属，未归属时按用户城市自动匹配。
    const userUpstreamExempt = !!(user.upstreamExempt || user.noUpstream || user.regionAgentExempt || user.noInviter);
    let assignedAgent = null;
    if (regionAgentInput) {
      if (regionAgentInput === 'none' || regionAgentInput === '0') {
        patch.regionAgentId = null;
        patch.regionAgentCity = null;
        patch.regionAgentAssignedAt = null;
      } else if (userUpstreamExempt) {
        throw badRequest('该账号已设置为不归属任何区域经理/上级，不可分配');
      } else {
        const ag = await tx.get('region_agents', regionAgentInput).catch(() => null);
        if (!ag || ag.status !== 'active' || (ag.expireAt && Number(ag.expireAt) <= now)) throw badRequest('所选区域经理未生效，请刷新后重选');
        patch.regionAgentId = ag.id;
        patch.regionAgentCity = ag.cityName;
        patch.regionAgentAssignedAt = now;
        assignedAgent = ag;
      }
    } else if (!user.regionAgentId && user.city && !userUpstreamExempt) {
      const cityAgent = await findActiveRegionAgent(tx, user.city, now).catch(() => null);
      if (cityAgent) {
        patch.regionAgentId = cityAgent.id;
        patch.regionAgentCity = cityAgent.cityName;
        patch.regionAgentAssignedAt = now;
        assignedAgent = cityAgent;
      }
    }
    await tx.update('users', user.id, patch, { expectedVersion: user._v });
    const teamPatch = { inviteExpiresAt: 0, updatedAt: now };
    if (teamNameInput) teamPatch.name = teamNameInput;
    await tx.update('teams', team.id, teamPatch, team._v != null ? { expectedVersion: team._v } : undefined);
    const expireText = new Date(expireAt).toISOString().slice(0, 10);
    await tx.insert('notifications', newId('ntf'), {
      userId: user.id, type: 'role_granted', title: '团长权限已开通',
      content: `平台已为你的账号开通团长权限，有效期至 ${expireText}；可在推客中心「团长中心」查看团队并邀请团员加入。`, read: false, createdAt: now
    });
    await audit(tx, {
      action: 'leader_grant', module: 'roles', actor, target: user.id,
      detail: { expireAt, expireText, teamId: team.id, wasActiveLeader, reason, regionAgentId: patch.regionAgentId !== undefined ? patch.regionAgentId : (user.regionAgentId || null), regionAgentCity: patch.regionAgentCity !== undefined ? patch.regionAgentCity : (user.regionAgentCity || null) }, ip: meta.ip, requestId: meta.requestId
    });
    return {
      ok: true, userId: user.id, role: 'leader', teamId: team.id, teamName: teamNameInput || team.name,
      expireAt, expireText, periodDays: Math.ceil((expireAt - now) / 86400000),
      regionAgentId: patch.regionAgentId !== undefined ? patch.regionAgentId : (user.regionAgentId || null),
      regionAgentCity: patch.regionAgentCity !== undefined ? patch.regionAgentCity : (user.regionAgentCity || null)
    };
  });
}

/** 小程序 · 区域代理简单数据看板：本城市团长/推客人数、年度 KPI、各类佣金收益与最近流水（详细管理去区域经理管理端） */
async function getMyRegionAgentSummary(ctx, user, query = {}, now = Date.now()) {
  if (!user) throw forbidden('请先登录');
  if (isEmployeeUser(user)) throw forbidden('员工账号不可查看区域代理数据');
  const rows = await ctx.store.findBy('region_agents', 'userId', user.id).catch(() => []);
  const activeAgents = (rows || []).filter(a => a && a.status === 'active' && (!a.expireAt || Number(a.expireAt) > now))
    .sort((a, b) => (Number(b.expireAt) || 0) - (Number(a.expireAt) || 0));
  if (!activeAgents.length) throw forbidden('当前账号不是有效区域代理');
  // 支持多城市：返回全部代理城市数据，默认选中指定城市或首个城市
  const wanted = String((query && (query.agentId || query.cityName)) || '').trim();
  const selected = (wanted && activeAgents.find(a => a.id === wanted || a.cityName === wanted)) || activeAgents[0];
  const cities = [];
  for (const a of activeAgents) {
    const k = await getAgentKpi(ctx.store, a, now);
    const assignedCity = await fetchAll(ctx.store, 'users', { regionAgentId: a.id }, 20000).catch(() => []);
    const leadersCity = (assignedCity || []).filter(u => u && u.isLeader && (u.leaderStatus === 'active' || !u.leaderStatus) && (!u.roleExpireAt || Number(u.roleExpireAt) > now));
    const promotersCity = (assignedCity || []).filter(u => u && u.opened);
    cities.push({
      agent: { id: a.id, cityName: a.cityName, cityCode: a.cityCode || null, cityLevel: a.cityLevel, cityLevelLabel: CITY_LEVEL_LABELS[a.cityLevel] || '', status: a.status, planKey: a.planKey, planName: k.planName || '', startAt: a.startAt || null, expireAt: a.expireAt || null, expireText: k.cycleEndText || '' },
      kpi: k,
      team: { leaderCount: leadersCity.length, promoterCount: promotersCity.length, userCount: (assignedCity || []).length }
    });
  }
  const cur = cities.find(c => c.agent.id === selected.id) || cities[0];
  const agent = activeAgents.find(a => a.id === cur.agent.id) || activeAgents[0];
  const kpi = cur.kpi;
  const assigned = await fetchAll(ctx.store, 'users', { regionAgentId: agent.id }, 20000).catch(() => []);
  const activeLeaders = (assigned || []).filter(u => u && u.isLeader && (u.leaderStatus === 'active' || !u.leaderStatus) && (!u.roleExpireAt || Number(u.roleExpireAt) > now));
  const promoters = (assigned || []).filter(u => u && u.opened);
  const teamTotal = cities.reduce((s, c) => ({ leaderCount: s.leaderCount + c.team.leaderCount, promoterCount: s.promoterCount + c.team.promoterCount, userCount: s.userCount + c.team.userCount }), { leaderCount: 0, promoterCount: 0, userCount: 0 });
  let flows = [];
  try { flows = await fetchAll(ctx.store, 'profit_flows', { userId: user.id }, 5000); } catch (e) { flows = []; }
  // 区域代理津贴不计入小程序金豆：收益合计与最近流水仅统计实际进入金豆账户的自购/分享/团长等佣金，
  // 区域代理津贴请在区域代理工作台「对账管理」查看并按约定结算
  flows = flows.filter(f => f && f.type !== 'regional_award' && !(f.type === 'reversal' && f.reversalType === 'regional_award'));
  const typeLabels = { buyer_self: '自购返利', share: '分享佣金', leader_award: '团长管理津贴', employee_contribution: '员工贡献佣金' };
  const keys = ['buyer_self', 'share', 'leader_award'];
  const totals = { buyer_self: 0, share: 0, leader_award: 0 };
  const cents = { buyer_self: 0, share: 0, leader_award: 0 };
  for (const f of flows) {
    if (!f || f.status !== 'settled') continue;
    const t = f.type === 'reversal' ? f.reversalType : f.type;
    if (totals[t] !== undefined) {
      totals[t] += Number(f.beans) || 0;
      cents[t] += Number(f.amountCents) || 0;
    }
  }
  const recentFlows = flows.slice().sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0)).slice(0, 20).map(f => {
    const rev = f.type === 'reversal';
    const baseType = rev ? f.reversalType : f.type;
    const typeLabel = rev ? `退款冲正（${typeLabels[baseType] || baseType || '佣金'}）` : (typeLabels[f.type] || f.type || '佣金');
    return {
      id: f.id, type: f.type, typeLabel, beans: Number(f.beans) || 0,
      amountCents: Number(f.amountCents) || 0, amountYuan: yuan(f.amountCents),
      createdAt: f.createdAt || 0, orderId: f.orderId || ''
    };
  });
  const beanAccount = await ctx.store.get('gold_bean_accounts', user.id).catch(() => null);
  const totalAmountCents = keys.reduce((s, k) => s + cents[k], 0);
  return {
    agent: {
      id: agent.id, cityName: agent.cityName, cityCode: agent.cityCode || null, cityLevel: agent.cityLevel,
      cityLevelLabel: CITY_LEVEL_LABELS[agent.cityLevel] || '', status: agent.status, planKey: agent.planKey,
      planName: kpi.planName || '', startAt: agent.startAt || null, expireAt: agent.expireAt || null, expireText: kpi.cycleEndText || ''
    },
    kpi,
    team: { leaderCount: activeLeaders.length, promoterCount: promoters.length, userCount: (assigned || []).length },
    teamTotal,
    cities,
    cityCount: cities.length,
    selectedAgentId: agent.id,
    earnings: {
      totals: keys.map(k => ({ key: k, label: typeLabels[k], beans: totals[k], amountCents: cents[k], amountYuan: yuan(cents[k]) })),
      totalBeans: keys.reduce((s, k) => s + totals[k], 0),
      totalAmountCents, totalAmountYuan: yuan(totalAmountCents),
      availableBeans: beanAccount ? Number(beanAccount.availableBeans) || 0 : 0,
      pendingBeans: beanAccount ? Number(beanAccount.pendingBeans) || 0 : 0,
      totalEarnedBeans: beanAccount ? Number(beanAccount.totalEarnedBeans) || 0 : 0
    },
    recentFlows,
    console: {
      url: 'https://sljh.qining.xin/admin/partner.html',
      note: '带货团长排名、团长/用户明细、订单、员工、提现等详细管理请前往区域经理管理端查看',
      account: await buildConsoleAccountInfo(ctx, user)
    }
  };
}

/** 区域经理管理端账号信息（用户端展示，便于复制账号密码登录；改密后不再返回密码） */
async function buildConsoleAccountInfo(ctx, user) {
  try {
    const list = await ctx.store.findBy('admin_users', 'userId', user.id);
    const acc = (list || []).find(a => a.accountType === 'partner' && a.partnerRole === 'region_agent' && a.status === 'active')
      || (list || []).find(a => a.accountType === 'partner' && a.partnerRole === 'region_agent');
    if (!acc) return null;
    return {
      accountId: acc.id,
      username: acc.username,
      // 平台不再下发初始密码明文，首次使用由用户自行设置密码
      password: '',
      mustChangePassword: !!acc.mustChangePassword,
      status: acc.status || 'active',
      cityName: acc.cityName || '',
      orgName: acc.orgName || '',
      expireAt: acc.expireAt || null
    };
  } catch (e) { return null; }
}

/** 用户端首次进入管理端前自行设置管理端登录密码（账号由平台提供不可修改） */
async function changeMyConsolePassword(ctx, user, input = {}, meta = {}) {
  const accSvc = require('./accounts');
  const { hashPassword } = require('../security/crypto');
  const newPassword = String(input.newPassword || input.password || '');
  const confirmPassword = String(input.confirmPassword || input.confirm || '');
  if (!newPassword) throw badRequest('请输入新密码');
  if (newPassword !== confirmPassword) throw badRequest('两次输入的密码不一致');
  accSvc.validateNewPassword(newPassword, ctx.config);
  const list = await ctx.store.findBy('admin_users', 'userId', user.id);
  const acc = (list || []).find(a => a.accountType === 'partner' && a.partnerRole === 'region_agent' && a.status === 'active')
    || (list || []).find(a => a.accountType === 'partner' && a.partnerRole === 'region_agent');
  if (!acc) throw notFound('尚未生成区域经理管理端账号，请联系平台客服');
  return ctx.store.transaction(async (tx) => {
    const fresh = await tx.get('admin_users', acc.id);
    if (!fresh) throw notFound('管理端账号不存在');
    const now = Date.now();
    await tx.update('admin_users', fresh.id, {
      passwordHash: hashPassword(newPassword),
      mustChangePassword: false,
      initialPassword: null,
      passwordChangedAt: now,
      failedAttempts: 0,
      lockedUntil: null,
      updatedAt: now
    }, { expectedVersion: fresh._v });
    const revoked = await accSvc.revokeSessionsInTx(tx, fresh.id, now, null);
    await audit(tx, {
      action: 'partner_set_password_by_user', module: 'accounts',
      actor: { type: 'user', id: user.id, name: user.nickname || user.id, role: user.role || 'user' },
      target: fresh.id, detail: { username: fresh.username, revokedSessions: revoked },
      ip: meta.ip, requestId: meta.requestId
    });
    return { ok: true, account: { accountId: fresh.id, username: fresh.username, mustChangePassword: false } };
  });
}

/** 管理端人工开通 / 续期区域代理：客服确认收款后直接按账号+城市开通，自动生成区域经理管理端账号 */
async function adminGrantRegionAgent(ctx, actor, userId, input = {}, meta = {}) {
  const now = Date.now();
  const rawList = [];
  if (Array.isArray(input.cityNames)) rawList.push(...input.cityNames);
  else if (typeof input.cityNames === 'string') rawList.push(...input.cityNames.split(/[,，、;；\s]+/));
  if (input.cityName) rawList.push(...String(input.cityName).split(/[,，、;；\s]+/));
  const cityList = Array.from(new Set(rawList.map(s => String(s || '').trim().slice(0, 40)).filter(Boolean)));
  if (!cityList.length) throw badRequest('请填写授权城市名称（可填写多个，用顿号或逗号分隔）');
  const reason = String(input.reason || '客服确认收款后管理端开通区域代理').trim().slice(0, 200);
  const plans = await ensureTierPlans(ctx.store);
  const defaultDays = Number(PLAN_DAYS);
  const parsedExpire = parseLeaderExpireAt(input, now, defaultDays);
  const hasExplicitExpire = !!(input.expireAt || input.expireDate || input.periodDays);
  const result = await ctx.store.transaction(async (tx) => {
    const user = await tx.get('users', String(userId || ''));
    if (!user) throw notFound('用户不存在');
    if (isEmployeeUser(user)) throw badRequest('员工账号不能开通区域代理');
    const activeAgents = await tx.list('region_agents', { status: 'active' });
    const granted = [];
    for (const cityName of cityList) {
      const normCity = normalizeCityName(cityName);
      const existingOthers = activeAgents.filter(a => a.userId !== user.id && normalizeCityName(a.cityName) === normCity);
      if (existingOthers.length) throw conflict(`城市「${cityName}」已有区域代理账号，严格限制一个城市仅一个代理`);
      const levelHint = String(input.cityLevel || '').trim();
      const autoLevel = (['first', 'new_first', 'second', 'third'].includes(levelHint) && cityList.length === 1) ? levelHint : cityLevelOf(cityName);
      let plan = (cityList.length === 1 && input.planKey) ? plans.get(String(input.planKey)) : null;
      if (plan && plan.role !== 'region_agent') plan = null;
      if (!plan) plan = plans.get(`region_agent_${autoLevel}`) || planForRole(plans, 'region_agent', autoLevel);
      if (!plan) throw badRequest(`城市「${cityName}」区域代理方案不存在`);
      const cityLevel = plan.cityLevel || autoLevel;
      const sameAgent = activeAgents.find(a => a.userId === user.id && normalizeCityName(a.cityName) === normCity) || null;
      const base = sameAgent && Number(sameAgent.expireAt) > now ? Number(sameAgent.expireAt) : now;
      const expireAt = hasExplicitExpire ? parsedExpire : (sameAgent && Number(sameAgent.expireAt) > now ? base + Number(plan.periodDays || PLAN_DAYS) * 86400000 : parsedExpire);
      const agentId = sameAgent ? sameAgent.id : newId('rag');
      const agentDoc = {
        userId: user.id, userNickname: user.nickname || '', cityName, cityCode: input.cityCode || null,
        cityLevel, planKey: plan.key, priceCents: plan.priceCents, annualKpi: plan.annualKpi || null,
        status: 'active', startAt: sameAgent ? sameAgent.startAt : now, expireAt,
        renewalCount: sameAgent ? (Number(sameAgent.renewalCount) || 0) + 1 : 0,
        kpiCycleStartAt: sameAgent ? sameAgent.kpiCycleStartAt : now,
        updatedAt: now, updatedBy: actor.id
      };
      if (sameAgent) await tx.update('region_agents', sameAgent.id, agentDoc, { expectedVersion: sameAgent._v });
      else await tx.insert('region_agents', agentId, { ...agentDoc, createdAt: now, createdBy: actor.id });
      await assignCityUsersToAgent(tx, { id: agentId, cityName }, now);
      granted.push({ agentId, cityName, cityLevel, cityLevelLabel: CITY_LEVEL_LABELS[cityLevel] || '', planKey: plan.key, expireAt });
      activeAgents.push({ id: agentId, userId: user.id, cityName, status: 'active', expireAt });
    }
    const allAgents = (await tx.findBy('region_agents', 'userId', user.id)).filter(a => a.status === 'active' && (!a.expireAt || Number(a.expireAt) > now));
    const maxExpire = allAgents.reduce((m, a) => Math.max(m, Number(a.expireAt) || 0), 0) || parsedExpire;
    const allCities = Array.from(new Set(allAgents.map(a => a.cityName).filter(Boolean)));
    const primary = granted[0];
    const fields = {
      role: 'region_agent', roleExpireAt: maxExpire,
      roleStartAt: user.role === 'region_agent' && user.roleStartAt ? user.roleStartAt : now,
      serviceCity: allCities.join('、'), serviceCityCode: input.cityCode || null, serviceCityLevel: primary.cityLevel,
      tierPlanKey: primary.planKey, isLeader: user.isLeader || false, opened: true,
      promoterActivatedAt: user.promoterActivatedAt || now, level: Math.max(3, Number(user.level) || 1),
      regionAgentId: user.regionAgentId || primary.agentId, updatedAt: now
    };
    await tx.update('users', user.id, fields, { expectedVersion: user._v });
    const accSvc = require('./accounts');
    const partnerAccount = await accSvc.ensurePartnerAccountInTx(tx, {
      partnerRole: 'region_agent', userId: user.id, orgId: primary.agentId, orgIds: allAgents.map(a => a.id),
      orgName: `${allCities.join('、')}区域代理`, cityCode: input.cityCode || null, cityName: allCities.join('、'),
      expireAt: maxExpire, displayName: user.nickname || '区域代理', createdBy: actor.id
    });
    const expireText = new Date(maxExpire).toISOString().slice(0, 10);
    for (const g of granted) {
      await tx.insert('user_role_history', newId('urh'), {
        userId: user.id, role: 'region_agent', action: 'grant', regionAgentId: g.agentId,
        cityName: g.cityName, fromRole: user.role || 'normal', toRole: 'region_agent', expireAt: g.expireAt,
        operatorId: actor.id, operatorName: actor.name || '', reason, createdAt: now
      });
    }
    const cityText = granted.map(g => `「${g.cityName}」`).join('、');
    const accHint = partnerAccount && partnerAccount.username ? `；区域经理管理端账号：${partnerAccount.username}${partnerAccount.initialPassword ? `，初始密码：${partnerAccount.initialPassword}` : '（沿用原密码）'}` : '';
    await tx.insert('notifications', newId('ntf'), {
      userId: user.id, type: 'role_granted', title: '区域代理权限已开通',
      content: `平台已为您的账号开通${cityText}区域代理，有效期至 ${expireText}；同一账号可统一管理全部代理城市${accHint}。可在小程序查看代理数据，详细管理请使用区域经理管理端。`,
      read: false, createdAt: now
    });
    await audit(tx, {
      action: 'region_agent_grant', module: 'roles', actor, target: user.id,
      detail: { cities: granted.map(g => g.cityName), cityName: granted.map(g => g.cityName).join('、'), expireAt: maxExpire, expireText, agents: granted.map(g => g.agentId), partnerAccountId: partnerAccount.accountId, existingAccount: partnerAccount.existing, reason },
      ip: meta.ip, requestId: meta.requestId
    });
    return { agentId: primary.agentId, cityName: granted.map(g => g.cityName).join('、'), cityLevel: primary.cityLevel, cityLevelLabel: primary.cityLevelLabel, expireAt: maxExpire, expireText, cities: granted, partnerAccount };
  });
  return { ok: true, userId, ...result };
}

/**
 * 区域代理工作台 · 对账管理
 * 按月汇总：区域代理津贴（按已结算有效订单快照）、员工订单与贡献佣金、账号提现（已到账 / 处理中）
 * 仅返回本账号授权城市范围内的聚合数据，不返回买家身份、上游渠道或平台内部结算字段。
 */
async function getPartnerReconciliation(ctx, opts = {}, now = Date.now()) {
  const store = ctx.store;
  const userId = String(opts.userId || '').trim();
  const orgType = opts.orgType === 'leader' ? 'leader' : 'region_agent';
  const orgIds = Array.from(new Set((opts.orgIds || []).filter(Boolean)));
  const curKey = monthKey(now);
  const curYear = Number(curKey.slice(0, 4));
  const curMonth = Number(curKey.slice(5, 7)) || 1;
  let year = Number(opts.year) || curYear;
  if (!Number.isFinite(year) || year < 2024 || year > curYear + 1) year = curYear;
  let month = Number(opts.month) || curMonth;
  if (!Number.isFinite(month) || month < 1 || month > 12) month = curMonth;
  const pad = n => String(n).padStart(2, '0');
  const mkOf = (y, m) => `${y}-${pad(m)}`;

  // 读取账号下授权城市（多城市时按城市分别统计，合计只汇总本账号城市）
  const allAgents = [];
  if (orgType === 'region_agent') {
    for (const id of orgIds) {
      const ag = await store.get('region_agents', id).catch(() => null);
      if (!ag || ag.status === 'revoked') continue;
      if (userId && ag.userId && ag.userId !== userId) continue;
      allAgents.push({ id: ag.id, cityName: ag.cityName || '' });
    }
  }
  const selectedId = opts.selectedAgentId && allAgents.some(a => a.id === opts.selectedAgentId) ? opts.selectedAgentId : null;
  const targetAgents = selectedId ? allAgents.filter(a => a.id === selectedId) : allAgents;

  const zeroBucket = () => ({
    validOrders: 0, gmvCents: 0, regionalAwardCents: 0,
    employeeOrders: 0, employeeGmvCents: 0, employeeContributionCents: 0
  });
  const agentMonth = new Map(); // agentId|YYYY-MM -> bucket
  const bucketOf = (agentId, mk) => {
    const k = `${agentId}|${mk}`;
    if (!agentMonth.has(k)) agentMonth.set(k, zeroBucket());
    return agentMonth.get(k);
  };

  // 1) 区域代理津贴与有效订单：口径与年度 KPI 保持一致（本地生活有效订单按门店城市归属 + 代理账号归集）
  if (orgType === 'region_agent' && allAgents.length) {
    const byAgentOrders = userId ? await fetchAll(store, 'orders', { regionalAgentId: userId }, 5000).catch(() => []) : [];
    const cityToAgent = new Map(allAgents.map(a => [normalizeCityName(a.cityName), a.id]));
    const processed = new Set();
    for (const ag of allAgents) {
      const cityVariants = ag.cityName
        ? Array.from(new Set([ag.cityName, normalizeCityName(ag.cityName), normalizeCityName(ag.cityName) + '市'].filter(Boolean)))
        : [];
      let cityOrders = [];
      for (const cv of cityVariants) {
        cityOrders = cityOrders.concat(await fetchAll(store, 'orders', { productCity: cv }, 20000).catch(() => []));
      }
      for (const o of [...cityOrders, ...byAgentOrders]) {
        if (!o || !o.id || processed.has(o.id)) continue;
        if (!['credited', 'completed'].includes(o.status)) continue;
        const t = Number(o.creditedAt || o.settledAt || o.createdAt || 0);
        if (!t) continue;
        const mk = monthKey(t);
        if (Number(mk.slice(0, 4)) !== year) continue;
        const cityNorm = normalizeCityName(o.productCity || '');
        let agId = cityToAgent.get(cityNorm) || null;
        if (!agId && o.regionalAgentId === userId) agId = selectedId || (allAgents[0] && allAgents[0].id);
        if (!agId) continue;
        processed.add(o.id);
        const b = bucketOf(agId, mk);
        b.validOrders += 1;
        b.gmvCents += Number(o.payAmountCents) || 0;
        b.regionalAwardCents += Number(o.commissionSnapshot && o.commissionSnapshot.regionalAwardCents) || 0;
      }
    }
  }

  // 2) 员工订单与员工贡献佣金（按本组织员工关联的已结算有效订单快照汇总）
  const empSeen = new Set();
  for (const ag of allAgents) {
    const empOrders = await fetchAll(store, 'orders', { employeeOwnerType: orgType, employeeOwnerId: ag.id }, 10000).catch(() => []);
    for (const o of empOrders) {
      if (!o || !o.id || empSeen.has(o.id)) continue;
      if (!['credited', 'completed'].includes(o.status)) continue;
      const t = Number(o.creditedAt || o.settledAt || o.createdAt || 0);
      if (!t) continue;
      const mk = monthKey(t);
      if (Number(mk.slice(0, 4)) !== year) continue;
      empSeen.add(o.id);
      const b = bucketOf(ag.id, mk);
      b.employeeOrders += 1;
      b.employeeGmvCents += Number(o.payAmountCents) || 0;
      const snap = o.commissionSnapshot || {};
      b.employeeContributionCents += (Number(snap.employeeOrderContributionCents) || 0) + (Number(snap.employeeExpandContributionCents) || 0);
    }
  }

  // 3) 提现（账号级余额）：已到账按到账时间归集；处理中按申请时间归集
  const withdrawByMonth = new Map();
  const wBucket = (mk) => {
    if (!withdrawByMonth.has(mk)) withdrawByMonth.set(mk, { paidCents: 0, pendingCents: 0 });
    return withdrawByMonth.get(mk);
  };
  const withdraws = await store.findBy('withdraws', 'userId', userId).catch(() => []);
  for (const w of withdraws || []) {
    if (!w) continue;
    if (w.status === 'paid') {
      const t = Number(w.paidAt || w.createdAt || 0);
      if (!t) continue;
      const mk = monthKey(t);
      if (Number(mk.slice(0, 4)) !== year) continue;
      const net = w.netCents != null ? Number(w.netCents) : Math.max(0, (Number(w.amountCents) || 0) - (Number(w.taxCents) || 0));
      wBucket(mk).paidCents += net;
    } else if (['pending', 'approved', 'paying'].includes(w.status)) {
      const t = Number(w.createdAt || 0);
      if (!t) continue;
      const mk = monthKey(t);
      if (Number(mk.slice(0, 4)) !== year) continue;
      wBucket(mk).pendingCents += Number(w.amountCents) || 0;
    }
  }

  const rows = [];
  for (let m = 1; m <= 12; m++) {
    const mk = mkOf(year, m);
    const b = zeroBucket();
    for (const ag of targetAgents) {
      const x = agentMonth.get(`${ag.id}|${mk}`) || zeroBucket();
      for (const k of Object.keys(b)) b[k] += x[k];
    }
    const wb = withdrawByMonth.get(mk) || { paidCents: 0, pendingCents: 0 };
    rows.push({
      month: mk, label: `${m}月`,
      validOrders: b.validOrders, gmvCents: b.gmvCents, gmvYuan: yuan(b.gmvCents),
      regionalAwardCents: b.regionalAwardCents, regionalAwardYuan: yuan(b.regionalAwardCents),
      employeeOrders: b.employeeOrders, employeeGmvCents: b.employeeGmvCents, employeeGmvYuan: yuan(b.employeeGmvCents),
      employeeContributionCents: b.employeeContributionCents, employeeContributionYuan: yuan(b.employeeContributionCents),
      withdrawPaidCents: wb.paidCents, withdrawPaidYuan: yuan(wb.paidCents),
      withdrawPendingCents: wb.pendingCents, withdrawPendingYuan: yuan(wb.pendingCents)
    });
  }
  const sumFields = ['validOrders', 'gmvCents', 'regionalAwardCents', 'employeeOrders', 'employeeGmvCents', 'employeeContributionCents', 'withdrawPaidCents', 'withdrawPendingCents'];
  const totals = {};
  for (const k of sumFields) totals[k] = rows.reduce((s, r) => s + (Number(r[k]) || 0), 0);
  totals.gmvYuan = yuan(totals.gmvCents);
  totals.regionalAwardYuan = yuan(totals.regionalAwardCents);
  totals.employeeGmvYuan = yuan(totals.employeeGmvCents);
  totals.employeeContributionYuan = yuan(totals.employeeContributionCents);
  totals.withdrawPaidYuan = yuan(totals.withdrawPaidCents);
  totals.withdrawPendingYuan = yuan(totals.withdrawPendingCents);

  const selMk = mkOf(year, month);
  const cities = allAgents.map(ag => {
    const b = agentMonth.get(`${ag.id}|${selMk}`) || zeroBucket();
    return {
      agentId: ag.id, cityName: ag.cityName,
      validOrders: b.validOrders, gmvCents: b.gmvCents, gmvYuan: yuan(b.gmvCents),
      regionalAwardCents: b.regionalAwardCents, regionalAwardYuan: yuan(b.regionalAwardCents),
      employeeOrders: b.employeeOrders,
      employeeContributionCents: b.employeeContributionCents, employeeContributionYuan: yuan(b.employeeContributionCents)
    };
  });

  return {
    year, month, generatedAt: now,
    orgType,
    agent: selectedId ? (allAgents.find(a => a.id === selectedId) || null) : null,
    agents: allAgents.map(a => ({ id: a.id, cityName: a.cityName })),
    rows,
    selected: rows[month - 1],
    totals,
    cities
  };
}

module.exports = {
  adminGrantLeader,
  adminGrantRegionAgent,
  getMyRegionAgentSummary,
  changeMyConsolePassword,
  bindUserToRegionAgent,
  assignCityUsersToAgent,
  ROLE_LABELS,
  CITY_LEVEL_LABELS,
  LOCAL_LIFE_SCENES,
  DEFAULT_TIER_PLANS,
  APPLICATION_STATUS_LABELS,
  PLAN_DAYS,
  normalizeCityName,
  cityLevelOf,
  isLocalLifeScene,
  effectiveRoleOf,
  isEmployeeUser,
  roleLabelOf,
  ensureLeaderTeam,
  computeUserMetrics,
  checkThresholds,
  ensureTierPlans,
  getTierPlans,
  planForRole,
  publicPlan,
  cleanPlanPatch,
  saveTierPlan,
  getPlanVersions,
  listCities,
  getMeRole,
  getRoleIntro,
  getPaymentInfo,
  adminSavePaymentInfo,
  listUserApplications,
  applyRole,
  submitPaymentProof,
  updateApplicationContact,
  adminListApplications,
  adminGetApplication,
  adminApplicationSummary,
  adminReviewApplication,
  findActiveRegionAgent,
  getAgentKpi,
  adminListRegionAgents,
  adminRenewRegionAgent,
  adminRevokeRegionAgent,
  runRegionAgentMaintenance,
  getRegionOverview,
  getPartnerReconciliation,
  getRecruitContent,
  adminSaveRecruitContent,
  buildOrderRoleContext,
  findEmployeeByUserId
};
