'use strict';

/**
 * 员工账号体系：合作伙伴报备员工手机号 → 平台审核 → 绑定/待认领；解绑与转组仅平台管理员操作
 * 员工 C 端隐藏佣金/返利/金豆/提现/推客中心；消费与拓展贡献归集到所属团长/区域代理组织
 */

const { badRequest, forbidden, notFound, conflict, newId, yuan, maskPhone, maskNickname } = require('../util');
const { blindIndex, encryptField } = require('../security/crypto');
const { audit } = require('./config');

const OWNER_TYPE_LABELS = { leader: '团长', region_agent: '区域代理', agent: '区域代理' };
const REPORT_STATUS_LABELS = { pending: '待审核', approved: '已通过', rejected: '已驳回' };
const REQUEST_TYPE_LABELS = { unbind: '申请解绑', transfer: '申请转组' };

function normalizeOwnerType(t) {
  const v = String(t || '').trim();
  if (v === 'agent' || v === 'region_agent') return 'region_agent';
  if (v === 'leader') return 'leader';
  return '';
}

const INVITE_WINDOW_MS = 15 * 86400000;
function isActiveInviteRelation(r, now = Date.now()) {
  return !!r && r.status === 'active' && (Number(r.expiresAt) || ((Number(r.lastOrderAt) || Number(r.boundAt) || Number(r.createdAt) || 0) + INVITE_WINDOW_MS)) > now;
}

async function getEmployeePolicy(ctx) {
  const doc = await ctx.store.get('system_params', 'employee_report_policy').catch(() => null);
  const v = (doc && doc.value) || {};
  return { autoApprove: !!v.autoApprove, updatedBy: v.updatedBy || null, updatedAt: v.updatedAt || null };
}

async function saveEmployeePolicy(ctx, actor, input = {}, meta = {}) {
  const autoApprove = input.autoApprove === true;
  const now = Date.now();
  await ctx.store.transaction(async (tx) => {
    const existing = await tx.get('system_params', 'employee_report_policy').catch(() => null);
    const value = { autoApprove, updatedBy: actor.id, updatedAt: now };
    if (existing) await tx.update('system_params', 'employee_report_policy', { value }, { expectedVersion: existing._v });
    else await tx.insert('system_params', 'employee_report_policy', { key: 'employee_report_policy', value, createdAt: now });
    await audit(tx, { action: 'employee_policy_update', module: 'employees', actor, target: 'employee_report_policy', detail: value, ip: meta.ip, requestId: meta.requestId });
  });
  return { autoApprove };
}

function parsePhoneList(input) {
  const raw = [];
  if (Array.isArray(input.phones)) raw.push(...input.phones.map(x => String(x || '')));
  if (typeof input.phones === 'string') raw.push(...input.phones.split(/[\s,，;；、\n\r]+/));
  if (input.phone) raw.push(String(input.phone));
  const seen = new Set();
  const list = [];
  for (const item of raw) {
    const p = String(item || '').replace(/[\s-]/g, '').trim();
    if (!p) continue;
    if (!/^1[3-9]\d{9}$/.test(p)) throw badRequest(`手机号格式不正确：${maskPhone(p) || p.slice(0, 20)}`);
    if (seen.has(p)) continue;
    seen.add(p);
    list.push(p);
  }
  if (!list.length) throw badRequest('请填写员工手机号');
  if (list.length > 100) throw badRequest('单次最多报备 100 个手机号');
  return list;
}

function publicReport(r) {
  if (!r) return null;
  return {
    id: r.id, name: r.name || '', phoneMask: r.phoneMask || '', remark: r.remark || '',
    ownerType: r.ownerType, ownerTypeLabel: OWNER_TYPE_LABELS[r.ownerType] || r.ownerType, ownerId: r.ownerId, orgId: r.orgId, ownerUserId: r.ownerUserId || null,
    partnerAccountId: r.partnerAccountId || null, status: r.status, statusLabel: REPORT_STATUS_LABELS[r.status] || r.status,
    rejectReason: r.rejectReason || '', employeeId: r.employeeId || null, userId: r.employeeUserId || null,
    reviewedAt: r.reviewedAt || null, reviewedBy: r.reviewedBy || null, createdAt: r.createdAt
  };
}

function publicEmployee(e) {
  if (!e) return null;
  return {
    id: e.id, employeeUserId: e.employeeUserId || null, nickname: e.nickname || '', phoneMask: e.phoneMask || '', name: e.name || '',
    ownerType: e.ownerType, ownerTypeLabel: OWNER_TYPE_LABELS[e.ownerType] || e.ownerType, ownerId: e.ownerId, orgId: e.orgId,
    ownerUserId: e.ownerUserId || null, orgName: e.orgName || '', status: e.status,
    statusLabel: e.status === 'active' ? '已绑定' : e.status === 'pending_claim' ? '待员工登录认领' : e.status === 'unbound' ? '已解绑' : e.status,
    prevRole: e.prevRole || null, boundAt: e.boundAt || null, unboundAt: e.unboundAt || null, createdAt: e.createdAt, updatedAt: e.updatedAt
  };
}

function partnerOrgIds(admin) {
  const ids = Array.isArray(admin.orgIds) && admin.orgIds.length ? admin.orgIds : (admin.orgId ? [admin.orgId] : []);
  return Array.from(new Set(ids.filter(Boolean)));
}

async function orgInfoFromPartnerAdmin(tx, admin, selectedOrgId = null) {
  const ownerType = normalizeOwnerType(admin.partnerRole || admin.ownerType);
  const orgIds = partnerOrgIds(admin);
  if (!orgIds.length || !ownerType) throw forbidden('合作伙伴账号未绑定组织');
  const ownerId = selectedOrgId && orgIds.includes(selectedOrgId) ? selectedOrgId : orgIds[0];
  let orgName = admin.orgName || '';
  if (ownerType === 'region_agent' && orgIds.length > 1) {
    const ag = await tx.get('region_agents', ownerId).catch(() => null);
    if (ag && ag.cityName) orgName = `${ag.cityName}区域代理`;
  }
  return { ownerType, ownerId, orgId: ownerId, ownerUserId: admin.userId || null, orgName, partnerAccountId: admin.id, orgIds };
}

async function checkReportableInTx(tx, { phone, phoneHash, owner, admin, now }) {
  const userList = await tx.findBy('users', 'phoneHash', phoneHash);
  const user = userList[0] || null;
  if (user) {
    if (user.id === owner.ownerUserId) return { skip: '不能报备自己' };
    if (admin.userId && user.id === admin.userId) return { skip: '不能报备自己' };
    if (user.role === 'leader' || user.role === 'region_agent') return { skip: '团长/区域代理账号不可报备为员工' };
    if (user.isEmployee || user.role === 'employee') {
      const empList = (await tx.findBy('employees', 'employeeUserId', user.id)).filter(e => e.status === 'active' || e.status === 'pending_claim');
      if (empList.some(e => e.ownerType === owner.ownerType && e.ownerId === owner.ownerId)) return { skip: '已是本组织员工' };
      if (empList.length) return { skip: '已归属其他组织，不可重复绑定' };
    }
    // 不能报备自己的上级 / 与报备人互为上下级
    if (owner.ownerUserId) {
      const rels = await tx.findBy('user_relations', 'inviteeId', user.id);
      if (rels.some(r => r.inviterId === owner.ownerUserId && r.status === 'active')) return { skip: '不能报备自己的上级账号' };
      const rels2 = await tx.findBy('user_relations', 'inviterId', user.id);
      if (rels2.some(r => r.inviteeId === owner.ownerUserId)) return { skip: '不能报备自己的下级账号' };
    }
  }
  const dupEmp = (await tx.findBy('employees', 'phoneHash', phoneHash)).filter(e => e.status === 'active' || e.status === 'pending_claim');
  if (dupEmp.length) {
    if (dupEmp.some(e => e.ownerType === owner.ownerType && e.ownerId === owner.ownerId)) return { skip: '已是本组织员工' };
    return { skip: '该手机号已归属其他组织' };
  }
  const pendingReport = (await tx.findBy('employee_reports', 'phoneHash', phoneHash)).filter(r => r.status === 'pending');
  if (pendingReport.length) return { skip: '该手机号已有待审核报备' };
  return { ok: true, user };
}

/** 合作伙伴提交员工报备（支持批量，最多 100 个/次） */
async function reportEmployees(ctx, partnerAdmin, input = {}, meta = {}) {
  const { store, config } = ctx;
  const phones = parsePhoneList(input);
  const name = String(input.name || '').trim().slice(0, 20);
  const remark = String(input.remark || '').trim().slice(0, 100);
  const autoApprove = await getEmployeePolicy(ctx).then(p => p.autoApprove || input.autoApprove === true && false);
  const now = Date.now();
  const result = await store.transaction(async (tx) => {
    const freshAdmin = await tx.get('admin_users', partnerAdmin.id);
    if (!freshAdmin || freshAdmin.status !== 'active') throw forbidden('账号不可用');
    if (freshAdmin.expireAt && Number(freshAdmin.expireAt) <= now) throw forbidden('授权已到期，无法报备员工');
    const owner = await orgInfoFromPartnerAdmin(tx, freshAdmin, String(input.agentId || input.orgId || '').trim() || null);
    const created = [];
    const skipped = [];
    for (const phone of phones) {
      const phoneHash = blindIndex(phone, config.appSecret);
      const chk = await checkReportableInTx(tx, { phone, phoneHash, owner, admin: freshAdmin, now });
      if (chk.skip) { skipped.push({ phoneMask: maskPhone(phone), reason: chk.skip }); continue; }
      const report = await tx.insert('employee_reports', newId('erp'), {
        phoneEnc: encryptField(phone, config.fieldKey), phoneMask: maskPhone(phone), phoneHash,
        name: name || (chk.user && chk.user.nickname ? maskNickname(chk.user.nickname) : ''),
        remark, ownerType: owner.ownerType, ownerId: owner.ownerId, orgId: owner.orgId, orgName: owner.orgName,
        ownerUserId: owner.ownerUserId, partnerAccountId: freshAdmin.id, status: 'pending', createdAt: now, updatedAt: now
      });
      created.push(report);
    }
    const approved = [];
    if (autoApprove) {
      for (const r of created) {
        const ok = await approveReportInTx(tx, r, { type: 'system', id: 'system', name: '系统自动通过', role: 'system' }, { reason: 'auto_approve', ...meta });
        if (ok) approved.push(ok);
      }
    }
    const outCreated = autoApprove ? created.map(r => ({ ...r, status: approved.some(a => a.reportId === r.id) ? 'approved' : 'pending' })) : created;
    await audit(tx, { action: 'employee_report_submit', module: 'employees', actor: { type: 'partner', id: freshAdmin.id, name: freshAdmin.name, role: freshAdmin.partnerRole }, target: owner.ownerId, detail: { count: created.length, skipped: skipped.length, autoApprove }, ip: meta.ip, requestId: meta.requestId });
    return { created: outCreated.map(publicReport), skipped, autoApprove, pendingCount: outCreated.filter(r => r.status === 'pending').length };
  });
  return result;
}

/** 审核通过后的绑定逻辑（事务内）：已注册用户直接绑定；未注册进入待认领 */
async function approveReportInTx(tx, report, actor, meta = {}) {
  const now = Date.now();
  // 二次校验：防止其他组织已绑定或并发重复
  const activeDup = (await tx.findBy('employees', 'phoneHash', report.phoneHash)).filter(e => e.status === 'active' || e.status === 'pending_claim');
  if (activeDup.length) {
    const sameOrg = activeDup.find(e => e.ownerType === report.ownerType && e.ownerId === report.ownerId);
    if (!sameOrg) {
      await tx.update('employee_reports', report.id, { status: 'rejected', rejectReason: '该手机号已归属其他组织', reviewedAt: now, reviewedBy: actor.id, updatedAt: now }, { expectedVersion: report._v });
      return null;
    }
    await tx.update('employee_reports', report.id, { status: 'approved', employeeId: sameOrg.id, employeeUserId: sameOrg.employeeUserId || null, reviewedAt: now, reviewedBy: actor.id, updatedAt: now }, { expectedVersion: report._v });
    return { reportId: report.id, employeeId: sameOrg.id, userId: sameOrg.employeeUserId || null };
  }
  const user = (await tx.findBy('users', 'phoneHash', report.phoneHash))[0] || null;
  let employee = null;
  if (user) {
    if (user.role === 'leader' || user.role === 'region_agent') {
      await tx.update('employee_reports', report.id, { status: 'rejected', rejectReason: '团长/区域代理账号不可绑定为员工', reviewedAt: now, reviewedBy: actor.id, updatedAt: now }, { expectedVersion: report._v });
      return null;
    }
    const prevRole = user.role === 'promoter' || (user.opened && user.role !== 'employee') ? 'promoter' : 'normal';
    employee = await tx.insert('employees', newId('emp'), {
      reportId: report.id, employeeUserId: user.id, phoneMask: report.phoneMask, phoneHash: report.phoneHash,
      name: report.name || user.nickname || '', nickname: user.nickname || '',
      ownerType: report.ownerType, ownerId: report.ownerId, orgId: report.orgId, orgName: report.orgName || '',
      ownerUserId: report.ownerUserId || null, partnerAccountId: report.partnerAccountId || null,
      status: 'active', prevRole, boundAt: now, createdAt: now, updatedAt: now
    });
    await tx.update('users', user.id, {
      isEmployee: true, role: 'employee', employeeId: employee.id, employeeOrgType: report.ownerType, employeeOwnerId: report.ownerId,
      employeeOwnerUserId: report.ownerUserId || null, employeeSince: now, prevRole, employeeNoticeAck: false, updatedAt: now
    }, { expectedVersion: user._v });
    await tx.insert('notifications', newId('ntf'), {
      userId: user.id, type: 'employee_bound', title: '员工身份已生效',
      content: `您已被绑定为${OWNER_TYPE_LABELS[report.ownerType] || '合作伙伴'}组织员工，小程序将切换为员工模式（不展示返利/金豆相关信息）`,
      read: false, createdAt: now
    });
  } else {
    employee = await tx.insert('employees', newId('emp'), {
      reportId: report.id, employeeUserId: null, phoneMask: report.phoneMask, phoneHash: report.phoneHash,
      name: report.name || '', nickname: '',
      ownerType: report.ownerType, ownerId: report.ownerId, orgId: report.orgId, orgName: report.orgName || '',
      ownerUserId: report.ownerUserId || null, partnerAccountId: report.partnerAccountId || null,
      status: 'pending_claim', prevRole: null, createdAt: now, updatedAt: now
    });
  }
  await tx.update('employee_reports', report.id, { status: 'approved', employeeId: employee.id, employeeUserId: employee.employeeUserId || null, rejectReason: '', reviewedAt: now, reviewedBy: actor.id, reviewedByName: actor.name || '', updatedAt: now }, { expectedVersion: report._v });
  await audit(tx, { action: 'employee_report_approve', module: 'employees', actor, target: employee.id, detail: { reportId: report.id, ownerType: report.ownerType, ownerId: report.ownerId, userId: employee.employeeUserId || null, pendingClaim: !employee.employeeUserId }, ip: meta.ip, requestId: meta.requestId });
  return { reportId: report.id, employeeId: employee.id, userId: employee.employeeUserId || null };
}

async function adminListReports(ctx, query = {}) {
  const where = {};
  if (query.status) where.status = String(query.status);
  if (query.ownerType) where.ownerType = normalizeOwnerType(query.ownerType);
  if (query.ownerId) where.ownerId = String(query.ownerId);
  const res = await ctx.store.query('employee_reports', {
    where,
    search: query.keyword ? { fields: ['name', 'phoneMask', 'orgName', 'remark'], value: String(query.keyword) } : undefined,
    orderBy: 'createdAt', orderDir: 'desc', limit: Math.min(200, Number(query.limit) || 50), offset: Math.max(0, Number(query.offset) || 0)
  });
  return { total: res.total, items: (res.items || []).map(publicReport) };
}

async function adminReviewReports(ctx, actor, input = {}, meta = {}) {
  const action = String(input.action || '').trim();
  const reason = String(input.reason || '').trim().slice(0, 200);
  const ids = Array.isArray(input.ids) ? input.ids.map(String) : (input.id ? [String(input.id)] : []);
  if (!['approve', 'reject'].includes(action)) throw badRequest('不支持的操作');
  if (!ids.length) throw badRequest('请选择报备记录');
  if (action === 'reject' && !reason) throw badRequest('请填写驳回原因');
  const now = Date.now();
  const out = await ctx.store.transaction(async (tx) => {
    const results = [];
    for (const id of ids) {
      const report = await tx.get('employee_reports', id).catch(() => null);
      if (!report) throw notFound(`报备记录不存在：${id}`);
      if (report.status !== 'pending') throw badRequest(`报备记录已处理：${report.phoneMask}`);
      if (action === 'approve') {
        const r = await approveReportInTx(tx, report, actor, meta);
        results.push({ id, ok: !!r, employeeId: r && r.employeeId, pendingClaim: r ? !r.userId : false });
      } else {
        await tx.update('employee_reports', id, { status: 'rejected', rejectReason: reason, reviewedAt: now, reviewedBy: actor.id, reviewedByName: actor.name || '', updatedAt: now }, { expectedVersion: report._v });
        await audit(tx, { action: 'employee_report_reject', module: 'employees', actor, target: id, detail: { ownerType: report.ownerType, ownerId: report.ownerId, reason }, ip: meta.ip, requestId: meta.requestId });
        results.push({ id, ok: true, rejected: true });
      }
    }
    return results;
  });
  return { results: out };
}

/** 用户登录/绑定手机号后自动认领待绑定员工记录 */
async function claimPendingByUser(ctx, user) {
  if (!user || !user.phoneHash) return { claimed: 0 };
  if (user.role === 'leader' || user.role === 'region_agent') return { claimed: 0 };
  if (user.isEmployee || user.role === 'employee') return { claimed: 0 };
  const pending = (await ctx.store.findBy('employees', 'phoneHash', user.phoneHash)).filter(e => e.status === 'pending_claim');
  if (!pending.length) return { claimed: 0 };
  const emp = pending[0];
  return ctx.store.transaction(async (tx) => {
    const freshUser = await tx.get('users', user.id);
    const freshEmp = await tx.get('employees', emp.id);
    if (!freshUser || !freshEmp || freshEmp.status !== 'pending_claim') return { claimed: 0 };
    if (freshUser.isEmployee || freshUser.role === 'employee' || freshUser.role === 'leader' || freshUser.role === 'region_agent') return { claimed: 0 };
    const now = Date.now();
    const prevRole = freshUser.role === 'promoter' || freshUser.opened ? 'promoter' : 'normal';
    await tx.update('employees', freshEmp.id, { status: 'active', employeeUserId: freshUser.id, prevRole, nickname: freshUser.nickname || '', boundAt: now, updatedAt: now }, { expectedVersion: freshEmp._v });
    await tx.update('users', freshUser.id, {
      isEmployee: true, role: 'employee', employeeId: freshEmp.id, employeeOrgType: freshEmp.ownerType, employeeOwnerId: freshEmp.ownerId,
      employeeOwnerUserId: freshEmp.ownerUserId || null, employeeSince: now, prevRole, employeeNoticeAck: false, updatedAt: now
    }, { expectedVersion: freshUser._v });
    await tx.insert('notifications', newId('ntf'), {
      userId: freshUser.id, type: 'employee_bound', title: '员工身份已生效',
      content: `您已被绑定为${OWNER_TYPE_LABELS[freshEmp.ownerType] || '合作伙伴'}组织员工，小程序将切换为员工模式（不展示返利/金豆相关信息）`,
      read: false, createdAt: now
    });
    await audit(tx, { action: 'employee_auto_claim', module: 'employees', actor: { type: 'user', id: freshUser.id, name: freshUser.nickname, role: 'user' }, target: freshEmp.id, detail: { ownerType: freshEmp.ownerType, ownerId: freshEmp.ownerId }, ip: null, requestId: null });
    return { claimed: 1, employeeId: freshEmp.id };
  });
}

function restoreRoleOf(employee, user, now) {
  const prev = employee.prevRole || user.prevRole || null;
  if (prev === 'leader' && user.roleExpireAt && Number(user.roleExpireAt) > now) return 'leader';
  if (prev === 'region_agent' && user.roleExpireAt && Number(user.roleExpireAt) > now) return 'region_agent';
  if (prev === 'promoter' || user.opened) return 'promoter';
  return 'normal';
}

async function unbindEmployeeInTx(tx, employee, actor, reason, meta = {}) {
  const now = Date.now();
  await tx.update('employees', employee.id, { status: 'unbound', unboundAt: now, unboundBy: actor.id, unboundByName: actor.name || '', unbindReason: reason || '', updatedAt: now }, { expectedVersion: employee._v });
  if (employee.employeeUserId) {
    const user = await tx.get('users', employee.employeeUserId).catch(() => null);
    if (user && (user.role === 'employee' || user.isEmployee)) {
      const role = restoreRoleOf(employee, user, now);
      await tx.update('users', user.id, { isEmployee: false, role, employeeId: null, employeeOrgType: null, employeeOwnerId: null, employeeOwnerUserId: null, updatedAt: now }, { expectedVersion: user._v });
      await tx.insert('notifications', newId('ntf'), { userId: user.id, type: 'employee_unbound', title: '员工身份已解除', content: '您的员工身份已解除，小程序已恢复正常视图', read: false, createdAt: now });
    }
  }
  await audit(tx, { action: 'employee_unbind', module: 'employees', actor, target: employee.id, detail: { employeeUserId: employee.employeeUserId || null, ownerType: employee.ownerType, ownerId: employee.ownerId, reason }, ip: meta.ip, requestId: meta.requestId });
  return { id: employee.id, status: 'unbound' };
}

async function resolveOrgName(tx, ownerType, ownerId) {
  if (ownerType === 'leader') {
    const team = await tx.get('teams', ownerId).catch(() => null);
    return team ? (team.name || '') : '';
  }
  const agent = await tx.get('region_agents', ownerId).catch(() => null);
  return agent ? `${agent.cityName}区域代理` : '';
}

/** 平台管理员：解绑 */
async function adminUnbindEmployee(ctx, actor, id, input = {}, meta = {}) {
  const reason = String(input.reason || '').trim().slice(0, 200);
  if (!reason) throw badRequest('请填写解绑原因');
  return ctx.store.transaction(async (tx) => {
    const emp = await tx.get('employees', String(id || '')).catch(() => null);
    if (!emp) throw notFound('员工记录不存在');
    if (emp.status === 'unbound') throw badRequest('该员工已解绑');
    return unbindEmployeeInTx(tx, emp, actor, reason, meta);
  });
}

/** 平台管理员：转组 */
async function adminTransferEmployee(ctx, actor, id, input = {}, meta = {}) {
  const targetType = normalizeOwnerType(input.targetOwnerType || input.ownerType);
  const targetId = String(input.targetOwnerId || input.ownerId || '').trim();
  const reason = String(input.reason || '').trim().slice(0, 200);
  if (!targetType || !targetId) throw badRequest('请选择转入的组织');
  if (!reason) throw badRequest('请填写转组原因');
  const now = Date.now();
  return ctx.store.transaction(async (tx) => {
    const emp = await tx.get('employees', String(id || '')).catch(() => null);
    if (!emp) throw notFound('员工记录不存在');
    if (emp.status !== 'active' && emp.status !== 'pending_claim') throw badRequest('该员工当前状态不可转组');
    if (emp.ownerType === targetType && emp.ownerId === targetId) throw badRequest('员工已在目标组织');
    let ownerUserId = null;
    let orgName = '';
    if (targetType === 'leader') {
      const team = await tx.get('teams', targetId).catch(() => null);
      if (!team || team.status !== 'active') throw badRequest('目标团队不存在或已停用');
      const leader = await tx.get('users', team.leaderId).catch(() => null);
      if (!leader || leader.role !== 'leader' || (leader.roleExpireAt && Number(leader.roleExpireAt) <= now)) throw badRequest('目标团长已失效');
      ownerUserId = leader.id;
      orgName = team.name || '';
    } else {
      const agent = await tx.get('region_agents', targetId).catch(() => null);
      if (!agent || agent.status !== 'active' || Number(agent.expireAt) <= now) throw badRequest('目标区域代理未生效');
      ownerUserId = agent.userId;
      orgName = `${agent.cityName}区域代理`;
    }
    // 目标组织内是否已存在同手机号员工
    const dup = (await tx.findBy('employees', 'phoneHash', emp.phoneHash)).find(e => e.id !== emp.id && (e.status === 'active' || e.status === 'pending_claim') && e.ownerType === targetType && e.ownerId === targetId);
    if (dup) throw conflict('目标组织已有该员工');
    const partnerAcc = (await tx.list('admin_users', a => a.accountType === 'partner' && a.partnerRole === targetType && (a.orgId === targetId || (Array.isArray(a.orgIds) && a.orgIds.includes(targetId))) && a.status === 'active'))[0] || null;
    const patch = { ownerType: targetType, ownerId: targetId, orgId: targetId, orgName, ownerUserId, partnerAccountId: partnerAcc ? partnerAcc.id : (emp.partnerAccountId || null), updatedAt: now };
    const updatedEmp = await tx.update('employees', emp.id, patch, { expectedVersion: emp._v });
    if (emp.employeeUserId) {
      const user = await tx.get('users', emp.employeeUserId).catch(() => null);
      if (user) await tx.update('users', user.id, { employeeOrgType: targetType, employeeOwnerId: targetId, employeeOwnerUserId: ownerUserId, prevRole: user.prevRole || emp.prevRole || 'normal', updatedAt: now }, { expectedVersion: user._v });
    }
    await tx.insert('employee_change_logs', newId('ecl'), { employeeId: emp.id, type: 'transfer', from: { ownerType: emp.ownerType, ownerId: emp.ownerId }, to: { ownerType: targetType, ownerId: targetId }, reason, operatorId: actor.id, operatorName: actor.name || '', createdAt: now });
    await audit(tx, { action: 'employee_transfer', module: 'employees', actor, target: emp.id, detail: { from: { ownerType: emp.ownerType, ownerId: emp.ownerId }, to: patch, reason }, ip: meta.ip, requestId: meta.requestId });
    return { employee: publicEmployee(updatedEmp) };
  });
}

/** 内部：上传并立即生效（合作伙伴 / 平台管理员通用） */
async function directUploadInTx(ctx, tx, { owner, phones, name, remark, actor, partnerAccountId, meta, source }) {
  const now = Date.now();
  const created = [];
  const skipped = [];
  for (const phone of phones) {
    const phoneHash = blindIndex(phone, ctx.config.appSecret);
    const chk = await checkReportableInTx(tx, { phone, phoneHash, owner, admin: { userId: null }, now });
    if (chk.skip) { skipped.push({ phoneMask: maskPhone(phone), reason: chk.skip }); continue; }
    const report = await tx.insert('employee_reports', newId('erp'), {
      phoneEnc: encryptField(phone, ctx.config.fieldKey), phoneMask: maskPhone(phone), phoneHash,
      name: name || (chk.user && chk.user.nickname ? maskNickname(chk.user.nickname) : ''),
      remark, ownerType: owner.ownerType, ownerId: owner.ownerId, orgId: owner.orgId, orgName: owner.orgName,
      ownerUserId: owner.ownerUserId, partnerAccountId: partnerAccountId || null, status: 'pending', createdAt: now, updatedAt: now
    });
    const ok = await approveReportInTx(tx, report, actor, { ...meta, reason: source });
    const fresh = await tx.get('employee_reports', report.id).catch(() => null);
    if (ok && fresh && fresh.status === 'approved') {
      created.push({ ...publicReport(fresh), status: 'approved', statusLabel: '已生效' });
    } else {
      skipped.push({ phoneMask: maskPhone(phone), reason: (fresh && fresh.rejectReason) || '绑定失败' });
    }
  }
  await audit(tx, { action: 'employee_direct_upload', module: 'employees', actor, target: owner.ownerId, detail: { source, ownerType: owner.ownerType, ownerId: owner.ownerId, count: created.length, skipped: skipped.length }, ip: meta.ip, requestId: meta.requestId });
  return { created, skipped, direct: true, autoApprove: true, pendingCount: 0 };
}

/** 合作伙伴（区域代理 / 团长）上传员工：立即生效，不再等待平台审核 */
async function partnerUploadEmployees(ctx, partnerAdmin, input = {}, meta = {}) {
  const { store } = ctx;
  const phones = parsePhoneList(input);
  const name = String(input.name || '').trim().slice(0, 20);
  const remark = String(input.remark || '').trim().slice(0, 100);
  const now = Date.now();
  return store.transaction(async (tx) => {
    const freshAdmin = await tx.get('admin_users', partnerAdmin.id);
    if (!freshAdmin || freshAdmin.status !== 'active') throw forbidden('账号不可用');
    if (freshAdmin.expireAt && Number(freshAdmin.expireAt) <= now) throw forbidden('授权已到期，无法上传员工');
    const owner = await orgInfoFromPartnerAdmin(tx, freshAdmin, String(input.agentId || input.orgId || '').trim() || null);
    const actor = { type: 'partner', id: freshAdmin.id, name: freshAdmin.name || '', role: freshAdmin.partnerRole || 'region_agent' };
    return directUploadInTx(ctx, tx, {
      owner, phones, name, remark, actor, partnerAccountId: freshAdmin.id, meta, source: 'partner_upload'
    });
  });
}

/** 平台管理员上传员工：指定归属组织后立即生效 */
async function adminUploadEmployees(ctx, actor, input = {}, meta = {}) {
  const { store } = ctx;
  const ownerType = normalizeOwnerType(input.ownerType || input.targetOwnerType);
  const ownerId = String(input.ownerId || input.orgId || input.targetOwnerId || '').trim();
  if (!ownerType || !ownerId) throw badRequest('请选择员工归属组织');
  const phones = parsePhoneList(input);
  const name = String(input.name || '').trim().slice(0, 20);
  const remark = String(input.remark || '').trim().slice(0, 100);
  const now = Date.now();
  return store.transaction(async (tx) => {
    let ownerUserId = null;
    let orgName = '';
    if (ownerType === 'leader') {
      const team = await tx.get('teams', ownerId).catch(() => null);
      if (!team || team.status !== 'active') throw badRequest('目标团队不存在或已停用');
      const leader = await tx.get('users', team.leaderId).catch(() => null);
      if (!leader || leader.role !== 'leader' || (leader.roleExpireAt && Number(leader.roleExpireAt) <= now)) throw badRequest('目标团长已失效');
      ownerUserId = leader.id;
      orgName = team.name || '';
    } else {
      const agent = await tx.get('region_agents', ownerId).catch(() => null);
      if (!agent || agent.status !== 'active' || Number(agent.expireAt) <= now) throw badRequest('目标区域代理未生效');
      ownerUserId = agent.userId;
      orgName = `${agent.cityName}区域代理`;
    }
    const partnerAcc = (await tx.list('admin_users', a => a.accountType === 'partner' && a.partnerRole === ownerType && (a.orgId === ownerId || (Array.isArray(a.orgIds) && a.orgIds.includes(ownerId))) && a.status === 'active'))[0] || null;
    const owner = {
      ownerType, ownerId, orgId: ownerId, ownerUserId, orgName,
      partnerAccountId: partnerAcc ? partnerAcc.id : null
    };
    return directUploadInTx(ctx, tx, {
      owner, phones, name, remark, actor, partnerAccountId: owner.partnerAccountId, meta, source: 'admin_upload'
    });
  });
}

/** 平台管理员删除员工：解除员工身份并删除员工记录（订单历史贡献保留） */
async function adminDeleteEmployee(ctx, actor, id, input = {}, meta = {}) {
  const empId = String(id || '').trim();
  const reason = String(input.reason || '').trim().slice(0, 200);
  return ctx.store.transaction(async (tx) => {
    const emp = await tx.get('employees', empId).catch(() => null);
    if (!emp) throw notFound('员工记录不存在');
    const now = Date.now();
    if (emp.employeeUserId) {
      const user = await tx.get('users', emp.employeeUserId).catch(() => null);
      if (user && (user.role === 'employee' || user.isEmployee || user.employeeId === emp.id)) {
        const role = restoreRoleOf(emp, user, now);
        await tx.update('users', user.id, {
          isEmployee: false, role, employeeId: null, employeeOrgType: null, employeeOwnerId: null, employeeOwnerUserId: null, updatedAt: now
        }, { expectedVersion: user._v });
        await tx.insert('notifications', newId('ntf'), {
          userId: user.id, type: 'employee_unbound', title: '员工身份已解除',
          content: '平台管理员已删除您的员工记录，小程序已恢复正常视图', read: false, createdAt: now
        });
      }
    }
    await tx.remove('employees', emp.id);
    await audit(tx, { action: 'employee_delete', module: 'employees', actor, target: emp.id, detail: { employeeUserId: emp.employeeUserId || null, ownerType: emp.ownerType, ownerId: emp.ownerId, orgName: emp.orgName || '', status: emp.status, reason }, ip: meta.ip, requestId: meta.requestId });
    return { id: emp.id, deleted: true, employeeUserId: emp.employeeUserId || null };
  });
}

/* ============ 组织视角：统计与列表 ============ */

async function countOrgEmployeeMetrics(storeOrTx, ownerType, ownerId) {
  const ids = Array.isArray(ownerId) ? Array.from(new Set(ownerId.filter(Boolean))) : (ownerId ? [ownerId] : []);
  let emps = [];
  for (const id of ids) {
    const list = await storeOrTx.findBy('employees', 'ownerId', id).catch(() => []);
    emps.push(...(list || []).filter(e => e.ownerType === ownerType && (e.status === 'active' || e.status === 'pending_claim')));
  }
  const empIds = new Set(emps.filter(e => e.status === 'active').map(e => e.id));
  const empUserIds = new Set(emps.filter(e => e.status === 'active' && e.employeeUserId).map(e => e.employeeUserId));
  let consumptionOrders = 0;
  let consumptionGmvCents = 0;
  let consumptionContributionCents = 0;
  let expandOrders = 0;
  let expandContributionCents = 0;
  let expandUsers = new Set();
  let orderMap = [];
  for (const id of ids) {
    try {
      const res = await storeOrTx.query('orders', { where: { employeeOwnerType: ownerType, employeeOwnerId: id }, orderBy: 'createdAt', orderDir: 'desc', limit: 2000 });
      orderMap.push(...(res.items || []));
    } catch (e) { /* ignore */ }
  }
  const seenOrder = new Set();
  for (const o of orderMap) {
    if (!o || (o.id && seenOrder.has(o.id))) continue;
    if (o.id) seenOrder.add(o.id);
    const snap = o.commissionSnapshot || {};
    const valid = ['credited', 'completed', 'paid', 'pending_review'].includes(o.status);
    if (!valid) continue;
    if (o.employeeId && empIds.has(o.employeeId)) {
      if (o.buyerId && empUserIds.has(o.buyerId)) {
        consumptionOrders += 1;
        consumptionGmvCents += Number(o.payAmountCents) || 0;
        if (['credited', 'completed'].includes(o.status)) consumptionContributionCents += Number(snap.employeeOrderContributionCents || 0);
      } else if (o.sharerId && empUserIds.has(o.sharerId)) {
        expandOrders += 1;
        expandUsers.add(o.buyerId);
        if (['credited', 'completed'].includes(o.status)) expandContributionCents += Number(snap.employeeExpandContributionCents || 0);
      }
    }
  }
  for (const uid of empUserIds) {
    const rels = await storeOrTx.findBy('user_relations', 'inviterId', uid).catch(() => []);
    for (const r of rels) if (isActiveInviteRelation(r)) expandUsers.add(r.inviteeId);
  }
  // 以真实入账流水校正贡献金额（退款冲正后自动一致）
  try {
    let flowItems = [];
    for (const id of ids) {
      const flows = await storeOrTx.query('profit_flows', { where: { orgId: id, type: 'employee_contribution' }, limit: 5000 });
      flowItems.push(...(flows.items || []));
    }
    if (flowItems.length) {
      let c = 0; let ex = 0;
      const seenFlow = new Set();
      for (const f of flowItems) {
        if (!f || (f.id && seenFlow.has(f.id))) continue;
        if (f.id) seenFlow.add(f.id);
        if (f.employeeId && !empIds.has(f.employeeId)) continue;
        const amt = Number(f.amountCents || 0);
        if (f.subKey === 'expand') ex += amt; else c += amt;
      }
      consumptionContributionCents = c;
      expandContributionCents = ex;
    }
  } catch (e) { /* ignore */ }
  return {
    totalEmployees: emps.length, activeEmployees: emps.filter(e => e.status === 'active').length, pendingClaim: emps.filter(e => e.status === 'pending_claim').length,
    consumptionOrders, consumptionGmvCents, consumptionGmvYuan: yuan(consumptionGmvCents), consumptionContributionCents, consumptionContributionYuan: yuan(consumptionContributionCents),
    expandOrders, expandUsers: expandUsers.size, expandContributionCents, expandContributionYuan: yuan(expandContributionCents),
    totalContributionCents: consumptionContributionCents + expandContributionCents,
    totalContributionYuan: yuan(consumptionContributionCents + expandContributionCents)
  };
}

async function listPartnerEmployees(ctx, partnerAdmin, query = {}) {
  const orgType = normalizeOwnerType(partnerAdmin.partnerRole || partnerAdmin.ownerType);
  const allOrgIds = partnerOrgIds(partnerAdmin);
  const filterOrgId = String(query.agentId || query.orgId || '').trim();
  const orgIds = filterOrgId && allOrgIds.includes(filterOrgId) ? [filterOrgId] : allOrgIds;
  let list = [];
  for (const orgId of orgIds) {
    const rows = await ctx.store.findBy('employees', 'ownerId', orgId).catch(() => []);
    list.push(...(rows || []).filter(e => e.ownerType === orgType));
  }
  // 标注员工所属城市，便于一个账号管理多城市时区分
  const cityMap = {};
  for (const orgId of allOrgIds) {
    const ag = await ctx.store.get('region_agents', orgId).catch(() => null);
    if (ag && ag.cityName) cityMap[orgId] = ag.cityName;
  }
  const status = String(query.status || '').trim();
  const keyword = String(query.keyword || '').trim().toLowerCase();
  const filtered = list.filter(e => {
    if (status && e.status !== status) return false;
    if (keyword && !(`${e.name} ${e.nickname} ${e.phoneMask}`.toLowerCase().includes(keyword))) return false;
    return true;
  }).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  const items = [];
  for (const e of filtered.slice(0, 200)) {
    const orders = e.employeeUserId ? await ctx.store.query('orders', { where: { employeeId: e.id }, orderBy: 'createdAt', orderDir: 'desc', limit: 500 }).then(r => r.items || []).catch(() => []) : [];
    const validOrders = orders.filter(o => ['credited', 'completed'].includes(o.status));
    const consumptionOrders = orders.filter(o => o.buyerId === e.employeeUserId).length;
    const expandOrders = orders.filter(o => o.sharerId === e.employeeUserId).length;
    const contributionCents = validOrders.reduce((s, o) => s + (Number(o.commissionSnapshot && (Number(o.commissionSnapshot.employeeOrderContributionCents) + Number(o.commissionSnapshot.employeeExpandContributionCents))) || 0), 0);
    const inv = e.employeeUserId ? (await ctx.store.findBy('user_relations', 'inviterId', e.employeeUserId)).filter(r => isActiveInviteRelation(r)).length : 0;
    const publicEmp = publicEmployee(e);
    items.push({ ...publicEmp, cityName: cityMap[e.ownerId] || '', consumptionOrders, expandOrders, expandUsers: inv, validOrders: validOrders.length, contributionCents, contributionYuan: yuan(contributionCents), ordersCount: orders.length });
  }
  const summary = await countOrgEmployeeMetrics(ctx.store, orgType, orgIds);
  return { total: filtered.length, items, summary, policy: await getEmployeePolicy(ctx) };
}

async function listPartnerReports(ctx, partnerAdmin, query = {}) {
  const orgType = normalizeOwnerType(partnerAdmin.partnerRole || partnerAdmin.ownerType);
  const allOrgIds = partnerOrgIds(partnerAdmin);
  const filterOrgId = String(query.agentId || query.orgId || '').trim();
  const orgIds = filterOrgId && allOrgIds.includes(filterOrgId) ? [filterOrgId] : allOrgIds;
  const cityMap = {};
  for (const orgId of allOrgIds) {
    const ag = await ctx.store.get('region_agents', orgId).catch(() => null);
    if (ag && ag.cityName) cityMap[orgId] = ag.cityName;
  }
  let list = [];
  for (const orgId of orgIds) {
    const rows = await ctx.store.findBy('employee_reports', 'ownerId', orgId).catch(() => []);
    list.push(...(rows || []).filter(r => r.ownerType === orgType));
  }
  list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return { total: list.length, items: list.slice(0, 200).map(r => ({ ...publicReport(r), cityName: cityMap[r.ownerId] || '' })), policy: await getEmployeePolicy(ctx) };
}

/** 合作伙伴发起解绑/转组申请（平台审核） */
async function requestEmployeeChange(ctx, partnerAdmin, input = {}, meta = {}) {
  const type = String(input.type || 'unbind').trim();
  const reason = String(input.reason || '').trim().slice(0, 200);
  const employeeId = String(input.employeeId || '').trim();
  if (!['unbind', 'transfer'].includes(type)) throw badRequest('申请类型不合法');
  if (!employeeId) throw badRequest('请选择员工');
  if (!reason) throw badRequest('请填写申请原因');
  const orgType = normalizeOwnerType(partnerAdmin.partnerRole || partnerAdmin.ownerType);
  const orgIds = partnerOrgIds(partnerAdmin);
  const now = Date.now();
  return ctx.store.transaction(async (tx) => {
    const emp = await tx.get('employees', employeeId).catch(() => null);
    if (!emp) throw notFound('员工记录不存在');
    if (emp.ownerType !== orgType || !orgIds.includes(emp.ownerId)) throw forbidden('仅可为本组织员工发起申请');
    if (emp.status !== 'active' && emp.status !== 'pending_claim') throw badRequest('员工已不在组织中');
    const pending = (await tx.findBy('employee_change_requests', 'employeeId', employeeId)).filter(r => r.status === 'pending');
    if (pending.length) throw conflict('该员工已有处理中的申请');
    const doc = await tx.insert('employee_change_requests', newId('ecr'), {
      employeeId, type, reason, fromOwnerType: emp.ownerType, fromOwnerId: emp.ownerId,
      targetCityName: String(input.targetCityName || '').trim().slice(0, 30) || null,
      status: 'pending', partnerAccountId: partnerAdmin.id, requestedBy: partnerAdmin.id, requestedByName: partnerAdmin.name || '', createdAt: now, updatedAt: now
    });
    await audit(tx, { action: 'employee_change_request', module: 'employees', actor: { type: 'partner', id: partnerAdmin.id, name: partnerAdmin.name, role: partnerAdmin.partnerRole }, target: employeeId, detail: { type, reason }, ip: meta.ip, requestId: meta.requestId });
    return publicChangeRequest(doc);
  });
}

function publicChangeRequest(r) {
  if (!r) return null;
  return {
    id: r.id, employeeId: r.employeeId, type: r.type, typeLabel: REQUEST_TYPE_LABELS[r.type] || r.type, reason: r.reason || '',
    fromOwnerType: r.fromOwnerType, fromOwnerTypeLabel: OWNER_TYPE_LABELS[r.fromOwnerType] || r.fromOwnerType, fromOwnerId: r.fromOwnerId,
    status: r.status, statusLabel: r.status === 'pending' ? '待平台处理' : r.status === 'approved' ? '已通过' : '已驳回',
    reviewNote: r.reviewNote || '', requestedByName: r.requestedByName || '', reviewedAt: r.reviewedAt || null, createdAt: r.createdAt
  };
}

async function adminListEmployeeChangeRequests(ctx, query = {}) {
  const where = {};
  if (query.status) where.status = String(query.status);
  const res = await ctx.store.query('employee_change_requests', { where, orderBy: 'createdAt', orderDir: 'desc', limit: Math.min(200, Number(query.limit) || 50), offset: Math.max(0, Number(query.offset) || 0) });
  const items = [];
  for (const r of res.items || []) {
    const emp = await ctx.store.get('employees', r.employeeId).catch(() => null);
    items.push({ ...publicChangeRequest(r), employee: emp ? publicEmployee(emp) : null });
  }
  return { total: res.total, items };
}

async function adminReviewEmployeeChangeRequest(ctx, actor, id, input = {}, meta = {}) {
  const action = String(input.action || '').trim();
  const note = String(input.reason || input.note || '').trim().slice(0, 200);
  if (!['approve', 'reject'].includes(action)) throw badRequest('不支持的操作');
  if (action === 'reject' && !note) throw badRequest('请填写驳回原因');
  const now = Date.now();
  return ctx.store.transaction(async (tx) => {
    const req = await tx.get('employee_change_requests', String(id || '')).catch(() => null);
    if (!req) throw notFound('申请不存在');
    if (req.status !== 'pending') throw badRequest('该申请已处理');
    if (action === 'reject') {
      const updated = await tx.update('employee_change_requests', req.id, { status: 'rejected', reviewNote: note, reviewedAt: now, reviewedBy: actor.id, reviewedByName: actor.name || '', updatedAt: now }, { expectedVersion: req._v });
      await audit(tx, { action: 'employee_change_reject', module: 'employees', actor, target: req.employeeId, detail: { requestId: req.id, type: req.type, reason: note }, ip: meta.ip, requestId: meta.requestId });
      return { request: publicChangeRequest(updated) };
    }
    const emp = await tx.get('employees', req.employeeId).catch(() => null);
    if (!emp) throw notFound('员工记录不存在');
    if (req.type === 'unbind') {
      await unbindEmployeeInTx(tx, emp, actor, req.reason || note || '合作伙伴申请解绑', meta);
    } else {
      let targetId = String(input.targetOwnerId || '').trim();
      const targetType = normalizeOwnerType(input.targetOwnerType) || 'leader';
      if (!targetId && input.targetCityName) {
        const rolesSvc = require('./roles');
        const agent = await rolesSvc.findActiveRegionAgent(tx, input.targetCityName, now);
        if (!agent) throw badRequest('目标城市暂无生效区域代理');
        targetId = agent.id;
      }
      if (!targetId) throw badRequest('请指定转组目标组织');
      const newRequest = { ...(req.toPlain && req.toPlain()) || req };
      // 复用转组逻辑：直接在该事务内执行（不重复校验密码）
      const targetTypeResolved = normalizeOwnerType(input.targetOwnerType) || 'leader';
      let ownerUserId = null; let orgName = '';
      if (targetTypeResolved === 'leader') {
        const team = await tx.get('teams', targetId).catch(() => null);
        if (!team || team.status !== 'active') throw badRequest('目标团队不存在或已停用');
        const leader = await tx.get('users', team.leaderId).catch(() => null);
        if (!leader || leader.role !== 'leader' || (leader.roleExpireAt && Number(leader.roleExpireAt) <= now)) throw badRequest('目标团长已失效');
        ownerUserId = leader.id; orgName = team.name || '';
      } else {
        const agent = await tx.get('region_agents', targetId).catch(() => null);
        if (!agent || agent.status !== 'active' || Number(agent.expireAt) <= now) throw badRequest('目标区域代理未生效');
        ownerUserId = agent.userId; orgName = `${agent.cityName}区域代理`;
      }
      const dup = (await tx.findBy('employees', 'phoneHash', emp.phoneHash)).find(e => e.id !== emp.id && (e.status === 'active' || e.status === 'pending_claim') && e.ownerType === targetTypeResolved && e.ownerId === targetId);
      if (dup) throw conflict('目标组织已有该员工');
      const partnerAcc = (await tx.list('admin_users', a => a.accountType === 'partner' && a.partnerRole === targetTypeResolved && (a.orgId === targetId || (Array.isArray(a.orgIds) && a.orgIds.includes(targetId))) && a.status === 'active'))[0] || null;
      await tx.update('employees', emp.id, { ownerType: targetTypeResolved, ownerId: targetId, orgId: targetId, orgName, ownerUserId, partnerAccountId: partnerAcc ? partnerAcc.id : (emp.partnerAccountId || null), updatedAt: now }, { expectedVersion: emp._v });
      if (emp.employeeUserId) {
        const user = await tx.get('users', emp.employeeUserId).catch(() => null);
        if (user) await tx.update('users', user.id, { employeeOrgType: targetTypeResolved, employeeOwnerId: targetId, employeeOwnerUserId: ownerUserId, updatedAt: now }, { expectedVersion: user._v });
      }
      await tx.insert('employee_change_logs', newId('ecl'), { employeeId: emp.id, type: 'transfer', from: { ownerType: emp.ownerType, ownerId: emp.ownerId }, to: { ownerType: targetTypeResolved, ownerId: targetId }, reason: req.reason || note, operatorId: actor.id, operatorName: actor.name || '', createdAt: now });
      await audit(tx, { action: 'employee_transfer', module: 'employees', actor, target: emp.id, detail: { from: { ownerType: emp.ownerType, ownerId: emp.ownerId }, to: { ownerType: targetTypeResolved, ownerId: targetId }, requestId: req.id }, ip: meta.ip, requestId: meta.requestId });
    }
    const updated = await tx.update('employee_change_requests', req.id, { status: 'approved', reviewNote: note, reviewedAt: now, reviewedBy: actor.id, reviewedByName: actor.name || '', updatedAt: now }, { expectedVersion: req._v });
    return { request: publicChangeRequest(updated) };
  });
}

async function adminListEmployees(ctx, query = {}) {
  const where = {};
  if (query.status) where.status = String(query.status);
  if (query.ownerType) where.ownerType = normalizeOwnerType(query.ownerType);
  if (query.ownerId) where.ownerId = String(query.ownerId);
  const res = await ctx.store.query('employees', {
    where,
    search: query.keyword ? { fields: ['name', 'nickname', 'phoneMask', 'orgName'], value: String(query.keyword) } : undefined,
    orderBy: 'createdAt', orderDir: 'desc', limit: Math.min(200, Number(query.limit) || 50), offset: Math.max(0, Number(query.offset) || 0)
  });
  const items = [];
  for (const e of res.items || []) {
    const user = e.employeeUserId ? await ctx.store.get('users', e.employeeUserId).catch(() => null) : null;
    const orders = e.employeeUserId ? await ctx.store.query('orders', { where: { employeeId: e.id }, limit: 1000 }).then(r => r.items || []).catch(() => []) : [];
    const validOrders = orders.filter(o => ['credited', 'completed'].includes(o.status));
    const contributionCents = validOrders.reduce((s, o) => s + (Number(o.commissionSnapshot && (Number(o.commissionSnapshot.employeeOrderContributionCents) + Number(o.commissionSnapshot.employeeExpandContributionCents))) || 0), 0);
    items.push({
      ...publicEmployee(e), nickname: (user && user.nickname) || e.nickname || '',
      consumptionOrders: orders.filter(o => o.buyerId === e.employeeUserId).length,
      expandOrders: orders.filter(o => o.sharerId === e.employeeUserId).length,
      expandUsers: e.employeeUserId ? (await ctx.store.findBy('user_relations', 'inviterId', e.employeeUserId)).filter(r => isActiveInviteRelation(r)).length : 0,
      ordersCount: orders.length, contributionCents, contributionYuan: yuan(contributionCents)
    });
  }
  return { total: res.total, items };
}

async function listOrgTargets(ctx) {
  const now = Date.now();
  const teams = (await ctx.store.list('teams')).filter(t => t.status === 'active');
  const leaders = [];
  for (const t of teams) {
    const leader = await ctx.store.get('users', t.leaderId).catch(() => null);
    if (!leader || leader.role !== 'leader' || (leader.roleExpireAt && Number(leader.roleExpireAt) <= now)) continue;
    leaders.push({ ownerType: 'leader', ownerId: t.id, label: `${t.name}（团长：${leader.nickname || ''}）` });
  }
  const agents = (await ctx.store.list('region_agents')).filter(a => a.status === 'active' && Number(a.expireAt) > now);
  const agentItems = agents.map(a => ({ ownerType: 'region_agent', ownerId: a.id, label: `${a.cityName}区域代理（${a.userNickname || ''}）` }));
  return { leaders, agents: agentItems };
}

module.exports = {
  OWNER_TYPE_LABELS,
  REPORT_STATUS_LABELS,
  normalizeOwnerType,
  getEmployeePolicy,
  saveEmployeePolicy,
  parsePhoneList,
  publicReport,
  publicEmployee,
  reportEmployees,
  partnerUploadEmployees,
  adminUploadEmployees,
  adminDeleteEmployee,
  adminListReports,
  adminReviewReports,
  claimPendingByUser,
  adminUnbindEmployee,
  adminTransferEmployee,
  unbindEmployeeInTx,
  countOrgEmployeeMetrics,
  listPartnerEmployees,
  listPartnerReports,
  requestEmployeeChange,
  adminListEmployeeChangeRequests,
  adminReviewEmployeeChangeRequest,
  adminListEmployees,
  listOrgTargets
};