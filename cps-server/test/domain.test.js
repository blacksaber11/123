'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { computeCommission, validateConfig, DEFAULT_CONFIG } = require('../src/domain/commission');
const { calcWithholdingCents } = require('../src/domain/tax');
const { canTransition, refundable } = require('../src/domain/orders');
const { toCsv, safeCell } = require('../src/security/csv');
const { hashPassword, verifyPassword, encryptField, decryptField, maskSecret } = require('../src/security/crypto');
const { deriveIdentityProfile } = require('../src/services/auth');

test('身份证解析提取性别与年龄段，兼容旧 15 位且拒绝无效日期', () => {
  const today = new Date(2026, 5, 15);
  assert.deepEqual(deriveIdentityProfile('110101200806150011', today), { gender: 'male', ageGroup: '18-24' });
  assert.deepEqual(deriveIdentityProfile('110101200806160022', today), { gender: 'female', ageGroup: 'under18' });
  assert.deepEqual(deriveIdentityProfile('110101900615001', today), { gender: 'male', ageGroup: '35-44' });
  assert.deepEqual(deriveIdentityProfile('110101198106150022', today), { gender: 'female', ageGroup: '45plus' });
  assert.throws(() => deriveIdentityProfile('110101200802300011', today), /出生日期无效/);
});

const C = 720; // ¥7.20

function buyer(level, opened = true) { return { id: 'buyer', level, opened }; }
function sharer(level, opened = true, extra = {}) { return { id: 'sharer', level, opened, ...extra }; }
function team(qualified = true, extra = {}) {
  return { id: 'team1', leaderId: 'leader', leaderLevel: 3, leaderQualified: qualified, leaderFrozen: false, ...extra };
}
function run(input) {
  return computeCommission({ netCCents: C, ...input });
}

test('自购返现所有用户统一 45%：Lv1/Lv2/Lv3 均为 324 金豆（未开通推客也享有）', () => {
  for (const lv of [1, 2, 3]) {
    const r = run({ buyer: buyer(lv, lv !== 2), sharer: null });
    assert.equal(r.ok, true);
    assert.equal(r.snapshot.orderType, 'normal');
    assert.equal(r.snapshot.buyerSelfCents, 324);
    assert.equal(r.snapshot.sharerCommissionCents, 0);
    assert.equal(r.snapshot.leaderAwardCents, 0);
    assert.equal(r.snapshot.buyerRateBps, 4500);
    assert.equal(r.snapshot.chainTotalCents + r.snapshot.platformRetentionCents, C);
  }
});

test('未开通买家从公共位下单：仍享 45% 自购返现 324 豆', () => {
  const r = run({ buyer: { id: 'b', level: 1, opened: false }, sharer: null });
  assert.equal(r.ok, true);
  assert.equal(r.snapshot.buyerSelfCents, 324);
  assert.equal(r.snapshot.chainTotalCents, 324);
  assert.equal(r.snapshot.platformRetentionCents, C - 324);
});

test('未加团分享 Lv1/Lv2/Lv3 = 20%/25%/30% → 144/180/216 豆；买家自购 324 豆', () => {
  for (const [lv, expected] of [[1, 144], [2, 180], [3, 216]]) {
    const r = run({ buyer: { id: 'buyer', level: 1, opened: false }, sharer: sharer(lv) });
    assert.equal(r.ok, true);
    assert.equal(r.snapshot.buyerSelfCents, 324);
    assert.equal(r.snapshot.sharerCommissionCents, expected);
    assert.equal(r.snapshot.sharerRateType, 'r_share_normal');
    assert.equal(r.snapshot.leaderAwardCents, 0);
    assert.ok(r.snapshot.chainTotalCents <= Math.floor(C * 0.75));
  }
});

test('普通分享单 A Lv3 → B：买家 324 + 分享 216 = 540（75% 封顶），平台留存 180', () => {
  const r = run({ buyer: buyer(3), sharer: sharer(3) });
  assert.equal(r.ok, true);
  assert.equal(r.snapshot.buyerSelfCents, 324);
  assert.equal(r.snapshot.sharerCommissionCents, 216);
  assert.equal(r.snapshot.chainTotalCents, 540);
  assert.equal(r.snapshot.platformRetentionCents, C - 540);
  assert.equal(r.snapshot.chainTotalCents, Math.floor(C * 0.75));
  assert.equal(r.snapshot.leaderAwardCents, 0);
});

test('A 分享人 == 买家时按自购，不产生分享佣金', () => {
  const same = run({ buyer: { id: 'u1', level: 3, opened: true }, sharer: { id: 'u1', level: 3, opened: true } });
  assert.equal(same.ok, true);
  assert.equal(same.snapshot.sharerCommissionCents, 0);
  assert.equal(same.snapshot.buyerSelfCents, 324);
});

test('未开通推客的分享人不拿分享佣金（仅买家自购返现）', () => {
  const r = run({ buyer: buyer(3), sharer: sharer(3, false) });
  assert.equal(r.ok, true);
  assert.equal(r.snapshot.buyerSelfCents, 324);
  assert.equal(r.snapshot.sharerCommissionCents, 0);
  assert.ok(r.snapshot.notes.includes('SHARER_NOT_OPENED_NO_COMMISSION'));
});

test('团内：团员自购 324 + 团长管理奖（自购返利 324×5%=16）= 340，平台留存 380', () => {
  const r = run({ buyer: { id: 'member', level: 3, opened: true, isTeamMember: true }, team: team(true) });
  assert.equal(r.ok, true);
  assert.equal(r.snapshot.orderType, 'team');
  assert.equal(r.snapshot.buyerSelfCents, 324);
  assert.equal(r.snapshot.leaderBaseCents, 324);
  assert.equal(r.snapshot.leaderAwardCents, 16);
  assert.equal(r.snapshot.chainTotalCents, 340);
  assert.equal(r.snapshot.platformRetentionCents, C - 340);
  assert.equal(r.snapshot.roles.find(x => x.role === 'leader').userId, 'leader');
});

test('团内：团长自购只拿自购 324，不产生管理奖', () => {
  const r = run({ buyer: { id: 'leader', level: 3, opened: true, isLeaderOfTeam: true }, team: team(true) });
  assert.equal(r.ok, true);
  assert.equal(r.snapshot.orderType, 'team');
  assert.equal(r.snapshot.buyerSelfCents, 324);
  assert.equal(r.snapshot.leaderAwardCents, 0);
  assert.equal(r.snapshot.chainTotalCents, 324);
});

test('团长直接分享 → 团员 Lv3 买：自购 324 + 加团分享 30% 216 = 540，不叠加管理奖', () => {
  const r = run({
    buyer: { id: 'member', level: 3, opened: true, isTeamMember: true },
    sharer: { id: 'leader', level: 3, opened: true, isLeaderOfTeam: true },
    team: team(true)
  });
  assert.equal(r.ok, true);
  assert.equal(r.snapshot.buyerSelfCents, 324);
  assert.equal(r.snapshot.sharerCommissionCents, 216);
  assert.equal(r.snapshot.sharerRateType, 'r_share_team');
  assert.equal(r.snapshot.leaderAwardCents, 0);
  assert.equal(r.snapshot.chainTotalCents, 540);
  assert.equal(r.snapshot.platformRetentionCents, C - 540);
});

test('单层：a 团长 → b 团员 Lv3 分享 → c（未开通）下单：c 自购 324 + b 加团分享 216 + 团长管理奖（540×5%=27）= 567，a 不参与', () => {
  const r = run({
    buyer: { id: 'c', level: 1, opened: false },
    sharer: { id: 'b', level: 3, opened: true, isTeamMember: true },
    team: team(true, { leaderId: 'a' })
  });
  assert.equal(r.ok, true);
  assert.equal(r.snapshot.orderType, 'team');
  assert.equal(r.snapshot.buyerSelfCents, 324);
  assert.equal(r.snapshot.sharerCommissionCents, 216);
  assert.equal(r.snapshot.leaderBaseCents, 540);
  assert.equal(r.snapshot.leaderAwardCents, 27);
  assert.equal(r.snapshot.chainTotalCents, 567);
  assert.ok(r.snapshot.chainTotalCents < Math.floor(C * 0.80));
  assert.equal(r.snapshot.platformRetentionCents, C - 567);
  const roles = r.snapshot.roles.map(x => x.userId);
  assert.deepEqual(roles.sort(), ['b', 'c', 'a'].sort());
});

test('加团分享 Lv1/Lv2/Lv3 = 20%/25%/30%，团长津贴按（自购返利+分享佣金）×5%，且不超 80% 团内封顶', () => {
  for (const [lv, expected, leaderExpected] of [[1, 144, 23], [2, 180, 25], [3, 216, 27]]) {
    const r = run({
      buyer: { id: 'c', level: 1, opened: true },
      sharer: { id: 'b', level: lv, opened: true, isTeamMember: true },
      team: team(true)
    });
    assert.equal(r.ok, true);
    assert.equal(r.snapshot.sharerRateType, 'r_share_team');
    assert.equal(r.snapshot.sharerCommissionCents, expected);
    assert.equal(r.snapshot.leaderBaseCents, 324 + expected);
    assert.equal(r.snapshot.leaderAwardCents, leaderExpected);
    assert.equal(r.snapshot.chainTotalCents, 324 + expected + leaderExpected);
  }
});

test('团内分享 + 区域代理：团长按（自购返利+分享佣金）×5%，区域代理按（自购返利+分享佣金+团长津贴）×10%', () => {
  const r = run({
    buyer: { id: 'c', level: 1, opened: true },
    sharer: { id: 'b', level: 3, opened: true, isTeamMember: true },
    team: team(true, { leaderId: 'a' }),
    regional: { agentId: 'ra1', agentUserId: 'agent', cityName: '南京' }
  });
  assert.equal(r.ok, true);
  assert.equal(r.snapshot.buyerSelfCents, 324);
  assert.equal(r.snapshot.sharerCommissionCents, 216);
  assert.equal(r.snapshot.leaderBaseCents, 540);
  assert.equal(r.snapshot.leaderAwardCents, 27);
  assert.equal(r.snapshot.regionalBaseCents, 324 + 216 + 27);
  assert.equal(r.snapshot.regionalAwardCents, 56);
  assert.equal(r.snapshot.chainTotalCents, 324 + 216 + 27 + 56);
  assert.equal(r.snapshot.platformRetentionCents, C - 623);
});

test('团长未达标 / 体系关闭：回到普通规则，无管理奖', () => {
  const notQualified = run({ buyer: { id: 'member', level: 3, opened: true, isTeamMember: true }, team: team(false) });
  assert.equal(notQualified.snapshot.orderType, 'normal');
  assert.equal(notQualified.snapshot.buyerSelfCents, 324);
  assert.equal(notQualified.snapshot.leaderAwardCents, 0);
  const disabled = run({ buyer: { id: 'member', level: 3, opened: true, isTeamMember: true }, team: team(true), config: { ...DEFAULT_CONFIG, leaderSystemEnabled: false } });
  assert.equal(disabled.snapshot.orderType, 'normal');
  assert.equal(disabled.snapshot.buyerSelfCents, 324);
  assert.equal(disabled.snapshot.leaderAwardCents, 0);
});

test('风控冻结：冻结买家 / 分享人 / 团长对应角色分润为 0', () => {
  const frozenSharer = run({ buyer: buyer(3), sharer: { id: 'sharer', level: 3, opened: true, frozen: true } });
  assert.equal(frozenSharer.snapshot.sharerCommissionCents, 0);
  assert.equal(frozenSharer.snapshot.buyerSelfCents, 324);
  const frozenBuyer = run({ buyer: { id: 'buyer', level: 3, opened: true, frozen: true }, sharer: sharer(3) });
  assert.equal(frozenBuyer.snapshot.buyerSelfCents, 0);
  assert.equal(frozenBuyer.snapshot.sharerCommissionCents, 216);
  const frozenLeader = run({ buyer: { id: 'm', level: 3, opened: true, isTeamMember: true }, team: team(true, { leaderFrozen: true }) });
  assert.equal(frozenLeader.snapshot.leaderAwardCents, 0);
  assert.equal(frozenLeader.snapshot.orderType, 'normal');
});

test('无法归因 / 仅导购场景不产生分润', () => {
  const r = run({ buyer: buyer(3), sharer: sharer(3), attributed: false });
  assert.equal(r.ok, true);
  assert.equal(r.snapshot.chainTotalCents, 0);
  assert.equal(r.snapshot.platformRetentionCents, C);
});

test('活动加码导致超封顶时按 活动→管理奖→区域→分享→自购 顺序削减', () => {
  const r = run({
    buyer: buyer(3),
    sharer: sharer(3),
    config: { ...DEFAULT_CONFIG, activityRateBps: 1000 },
    activityEligible: true
  });
  assert.equal(r.ok, true);
  assert.equal(r.snapshot.chainTotalCents, 540);
  assert.equal(r.snapshot.activityBonusCents, 0);
  assert.equal(r.snapshot.reductionTrace[0].target, 'activityBonus');
  assert.equal(r.snapshot.buyerSelfCents, 324);
  assert.equal(r.snapshot.sharerCommissionCents, 216);
});

test('单人专属佣金覆盖：买家自购覆盖 40%、分享人覆盖 10%，过期覆盖不生效', () => {
  const r = run({
    buyer: { id: 'b', level: 1, opened: false, override: { rSelfBps: 4000 } },
    sharer: { id: 's', level: 3, opened: true, override: { rShareBps: 1000 } }
  });
  assert.equal(r.ok, true);
  assert.equal(r.snapshot.buyerSelfCents, Math.floor(C * 0.4));
  assert.equal(r.snapshot.sharerCommissionCents, Math.floor(C * 0.1));
  assert.equal(r.snapshot.buyerRateType, 'r_self_override');
  assert.equal(r.snapshot.sharerRateType, 'r_share_override');
  const expired = run({
    buyer: { id: 'b', level: 1, opened: false, override: { rSelfBps: 4000, expiresAt: Date.now() - 1000 } },
    sharer: null
  });
  assert.equal(expired.snapshot.buyerSelfCents, 324);
});

test('超封顶削减顺序：无管理奖/活动时先削分享佣金，保护自购返现', () => {
  const r = run({
    buyer: { id: 'b', level: 1, opened: false, override: { rSelfBps: 5000 } },
    sharer: { id: 's', level: 3, opened: true, override: { rShareBps: 5000 } }
  });
  assert.equal(r.ok, true);
  assert.equal(r.snapshot.buyerSelfCents, 360);
  assert.equal(r.snapshot.sharerCommissionCents, 180);
  assert.equal(r.snapshot.chainTotalCents, 540);
  assert.equal(r.snapshot.reductionTrace[0].target, 'sharerCommission');
  assert.equal(r.snapshot.reductionTrace[0].cut, 180);
});

test('配置校验：非法系数 / 管理奖 / 封顶被拦截', () => {
  assert.equal(validateConfig(DEFAULT_CONFIG).ok, true);
  assert.equal(validateConfig({ ...DEFAULT_CONFIG, rLeader: 3500 }).ok, false);
  assert.equal(validateConfig({ ...DEFAULT_CONFIG, rSelf: { 1: 6000, 2: 3500, 3: 3500 } }).ok, false);
  assert.equal(validateConfig({ ...DEFAULT_CONFIG, rShareNormal: { 1: 3000, 2: 3000, 3: 3000 }, rShareTeam: { 1: 2000, 2: 2000, 3: 2000 } }).ok, false);
  assert.equal(validateConfig({ ...DEFAULT_CONFIG, capNormalBps: 4000 }).ok, false);
  assert.equal(validateConfig({ ...DEFAULT_CONFIG, capNormalBps: 8000, capTeamBps: 7000 }).ok, false);
  const invalid = computeCommission({ netCCents: C, buyer: buyer(3), config: { ...DEFAULT_CONFIG, rLeader: 5000 } });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.reason, 'CONFIG_INVALID');
});

test('金额链合计与平台留存分精度严格等于 C', () => {
  const cases = [
    { buyer: buyer(1), sharer: null },
    { buyer: buyer(2), sharer: sharer(2) },
    { buyer: buyer(3), sharer: sharer(3) },
    { buyer: { id: 'm', level: 2, opened: true, isTeamMember: true }, sharer: sharer(3, true, { isTeamMember: true }), team: team(true) }
  ];
  for (const c of cases) {
    const r = run(c);
    assert.equal(r.ok, true);
    assert.equal(r.snapshot.chainTotalCents + r.snapshot.platformRetentionCents, C);
    const sumRoles = r.snapshot.roles.reduce((s, x) => s + x.amountCents, 0);
    assert.equal(sumRoles, r.snapshot.chainTotalCents);
    assert.ok(r.snapshot.chainTotalCents <= r.snapshot.capCents);
  }
});

test('累计预扣税：累计收入×20%费用、5000/月减除、3%-45% 七级累进', () => {
  const r1 = calcWithholdingCents(100000, {});
  assert.equal(r1.taxCents, 0);
  assert.equal(r1.netCents, 100000);
  const r2 = calcWithholdingCents(1000000, {});
  assert.equal(r2.taxableCents, 300000);
  assert.equal(r2.taxCents, 9000);
  assert.equal(r2.netCents, 1000000 - 9000);
  const r4 = calcWithholdingCents(1000000, { cumIncomeCents: 1000000, cumTaxCents: 9000, taxMonths: 1 });
  assert.equal(r4.taxableCents, 1100000);
  assert.equal(r4.cumTaxCents, 33000);
  assert.equal(r4.taxCents, 24000);
  assert.equal(r4.netCents, 1000000 - 24000);
  const r5 = calcWithholdingCents(10000000, {});
  assert.equal(r5.taxableCents, 7500000);
  assert.equal(r5.cumTaxCents, 498000);
  const r6 = calcWithholdingCents(100, { cumIncomeCents: 1000000, cumTaxCents: 90000, taxMonths: 1 });
  assert.equal(r6.taxCents, 0);
  assert.equal(r6.netCents, 100);
});

test('订单状态机与退款资格', () => {
  assert.equal(canTransition('paid', 'pending_review'), true);
  assert.equal(canTransition('pending_review', 'credited'), true);
  assert.equal(canTransition('credited', 'reversed'), true);
  assert.equal(canTransition('credited', 'refunded'), false);
  assert.equal(canTransition('reversed', 'credited'), false);
  assert.equal(refundable('paid'), true);
  assert.equal(refundable('credited'), true);
  assert.equal(refundable('reversed'), false);
});

test('CSV 防公式注入与密码/字段加密', () => {
  assert.equal(safeCell('=SUM(A1:A2)'), "'=SUM(A1:A2)");
  assert.equal(safeCell('+cmd'), "'+cmd");
  assert.equal(safeCell('-3.5'), '-3.5');
  assert.equal(safeCell('-cmd'), "'-cmd");
  assert.equal(safeCell('@x'), "'@x");
  const csv = toCsv(['a', 'b'], [{ a: '=1+1', b: 'ok' }]);
  assert.ok(csv.includes("'=1+1"));
  const hash = hashPassword('Abc12345');
  assert.equal(verifyPassword('Abc12345', hash), true);
  assert.equal(verifyPassword('wrong', hash), false);
  const key = Buffer.alloc(32, 7);
  const enc = encryptField('110101199001011234', key);
  assert.ok(enc.startsWith('v1:'));
  assert.equal(decryptField(enc, key), '110101199001011234');
  assert.equal(maskSecret('demo_secret_1234'), '••••••••1234');
});


test('生产安全开关默认关闭模拟交易与模拟实名，并强制校验密钥与 MySQL', () => {
  const { buildConfig } = require('../src/env');
  const base = {
    NODE_ENV: 'production',
    DB_DRIVER: 'mysql',
    APP_SECRET: 's'.repeat(40),
    FIELD_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
    WEBHOOK_SIGNING_SECRET: 'w'.repeat(32),
    SEED_ADMIN_PASSWORD: 'StrongPass123'
  };
  const cfg = buildConfig(base);
  assert.equal(cfg.allowSimulatedOrders, false);
  assert.equal(cfg.allowSimulatedRefund, false);
  assert.equal(cfg.allowMockKyc, false);
  assert.equal(cfg.allowMockPhone, false);
  assert.equal(cfg.allowManualPayout, false);
  assert.equal(cfg.authExposeToken, false);
  assert.equal(cfg.cookieSecure, true);
  assert.throws(() => buildConfig({ ...base, APP_SECRET: 'short' }));
  assert.throws(() => buildConfig({ ...base, FIELD_ENCRYPTION_KEY: '' }));
  assert.throws(() => buildConfig({ ...base, WEBHOOK_SIGNING_SECRET: 'short' }));
  assert.throws(() => buildConfig({ ...base, DB_DRIVER: 'file' }));
  assert.equal(buildConfig({ ...base, DB_DRIVER: 'file', ALLOW_FILE_DB_IN_PROD: 'true' }).dbDriver, 'file');
  assert.equal(buildConfig({ ...base, ALLOW_SIMULATED_ORDERS: 'true' }).allowSimulatedOrders, true);
});
