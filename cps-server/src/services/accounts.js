'use strict';

/**
 * 平台账号与合作伙伴账号管理：
 * - 平台管理端可直接生成各平台角色账号（不可生成 super_admin）
 * - 团长/区域代理开通时自动生成合作伙伴账号（accountType=partner），也可单独生成
 * - 高风险操作使用「登录密码二次确认」（单人确认 + 审计），取消双人复核
 */

const crypto = require('node:crypto');
const { badRequest, forbidden, unauthorized, notFound, conflict, AppError, newId } = require('../util');
const { hashPassword, verifyPassword, randomToken } = require('../security/crypto');
const { audit } = require('./config');

const PLATFORM_ROLES = ['ops', 'finance', 'service', 'risk', 'auditor'];
const PLATFORM_ROLE_LABELS = { super_admin: '超级管理员', ops: '运营', finance: '财务', service: '客服', risk: '风控', auditor: '审计' };
const PARTNER_ROLE_LABELS = { leader: '团长', region_agent: '区域代理' };
const LOCK_THRESHOLD = 5;
const LOCK_MS = 60 * 1000;
const CONFIRM_FAIL_LIMIT = 5;
const CONFIRM_FAIL_WINDOW_MS = 10 * 60 * 1000;

function generatePassword() {
  let body = crypto.randomBytes(12).toString('base64').replace(/[^A-Za-z0-9]/g, '');
  while (body.length < 8) body += crypto.randomBytes(4).toString('hex');
  body = body.slice(0, 8);
  return `Aa${body}9!`;
}

function validateNewPassword(password, config) {
  const pwd = String(password || '');
  if (pwd.length < 8 || pwd.length > 64) throw badRequest('密码长度需为 8-64 位');
  if (!/[A-Za-z]/.test(pwd) || !/\d/.test(pwd)) throw badRequest('密码需同时包含字母与数字');
  if (config && config.isProd && pwd.length < 10) throw badRequest('生产环境密码需至少 10 位且包含字母与数字');
  if (/^(.)\1+$/.test(pwd)) throw badRequest('密码过于简单');
  return pwd;
}

function validateUsername(username) {
  const u = String(username || '').trim();
  if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(u)) throw badRequest('账号格式需为 3-32 位字母、数字或 _ . -');
  return u;
}

async function uniqueUsername(tx, prefix) {
  for (let i = 0; i < 12; i++) {
    const num = String(crypto.randomInt(100000, 999999));
    const username = `${prefix}${num}`;
    const exists = (await tx.findBy('admin_users', 'username', username))[0];
    if (!exists) return username;
  }
  return `${prefix}${Date.now().toString(36)}${crypto.randomInt(100, 999)}`;
}

function publicAccount(a) {
  if (!a) return null;
  return {
    id: a.id, username: a.username, name: a.name || a.username, role: a.role || null,
    roleLabel: a.accountType === 'partner' ? (PARTNER_ROLE_LABELS[a.partnerRole] || '合作伙伴') : (PLATFORM_ROLE_LABELS[a.role] || a.role || ''),
    accountType: a.accountType || 'platform',
    partnerRole: a.partnerRole || null, partnerRoleLabel: a.partnerRole ? (PARTNER_ROLE_LABELS[a.partnerRole] || '') : null,
    ownerType: a.ownerType || null, orgId: a.orgId || a.ownerId || null, ownerId: a.userId || null,
    orgIds: Array.isArray(a.orgIds) && a.orgIds.length ? a.orgIds : (a.orgId ? [a.orgId] : []),
    orgName: a.orgName || '', cityName: a.cityName || '', cityCode: a.cityCode || null,
    expireAt: a.expireAt || null, expireText: a.expireAt ? new Date(a.expireAt).toISOString().slice(0, 10) : null,
    status: a.status, mustChangePassword: !!a.mustChangePassword, note: a.note || '',
    lastLoginAt: a.lastLoginAt || null, createdAt: a.createdAt, createdBy: a.createdBy || null,
    disabledAt: a.disabledAt || null, disabledReason: a.disabledReason || ''
  };
}

/** 在事务内为团长/区域代理确保存在合作伙伴账号（首次创建返回初始密码，仅展示一次）
 *  支持一个账号管理多个城市：orgIds 会与已有账号合并，保留全部授权城市 */
async function ensurePartnerAccountInTx(tx, { partnerRole, userId, orgId, orgIds = null, orgName, cityCode = null, cityName = '', expireAt = null, displayName = '', createdBy = 'system' }) {
  if (partnerRole === 'leader') throw badRequest('团长不设独立管理端，请在用户端推客中心查看团队与收益');
  if (partnerRole !== 'region_agent') throw badRequest('合作伙伴类型不合法');
  const now = Date.now();
  const incomingIds = Array.from(new Set([].concat(orgIds || [], orgId || []).filter(Boolean)));
  const existingList = await tx.findBy('admin_users', 'userId', userId);
  let existing = existingList.find(a => a.accountType === 'partner' && a.partnerRole === partnerRole && (a.orgId === orgId || (Array.isArray(a.orgIds) && a.orgIds.includes(orgId))))
    || existingList.find(a => a.accountType === 'partner' && a.partnerRole === partnerRole);
  if (existing) {
    const mergedIds = Array.from(new Set([].concat(existing.orgIds || [], existing.orgId ? [existing.orgId] : [], incomingIds)));
    const primary = existing.orgId && mergedIds.includes(existing.orgId) ? existing.orgId : (incomingIds[0] || existing.orgId || mergedIds[0] || null);
    const maxExpire = Math.max(Number(existing.expireAt) || 0, Number(expireAt) || 0) || null;
    const patch = { orgId: primary, orgIds: mergedIds, orgName: orgName || existing.orgName || '', cityCode: cityCode || existing.cityCode || null, cityName: cityName || existing.cityName || '', expireAt: maxExpire, status: 'active', disabledAt: null, disabledReason: '', updatedAt: now };
    // 历史账号尚未改密但未保存初始密码时，补发一个可展示给用户的初始密码
    let reissuedPassword = null;
    if (existing.mustChangePassword && !existing.initialPassword) {
      reissuedPassword = generatePassword();
      patch.passwordHash = hashPassword(reissuedPassword);
      patch.initialPassword = reissuedPassword;
      patch.initialPasswordIssuedAt = now;
    }
    const updated = await tx.update('admin_users', existing.id, patch, { expectedVersion: existing._v });
    return { accountId: updated.id, username: updated.username, existing: true, initialPassword: reissuedPassword };
  }
  const prefix = partnerRole === 'leader' ? 't' : 'a';
  const username = await uniqueUsername(tx, prefix);
  const initialPassword = generatePassword();
  const doc = await tx.insert('admin_users', newId('adm'), {
    username, name: `${displayName || orgName || PARTNER_ROLE_LABELS[partnerRole]}（${PARTNER_ROLE_LABELS[partnerRole]}）`.slice(0, 40),
    role: partnerRole, accountType: 'partner', partnerRole, ownerType: partnerRole, orgId: incomingIds[0] || orgId, orgIds: incomingIds, userId,
    orgName: orgName || '', cityName: cityName || '', cityCode: cityCode || null, expireAt: expireAt || null,
    status: 'active', mustChangePassword: true, passwordHash: hashPassword(initialPassword),
    initialPassword, initialPasswordIssuedAt: now,
    failedAttempts: 0, lockedUntil: null, note: '', createdBy, createdAt: now, updatedAt: now
  });
  return { accountId: doc.id, username, existing: false, initialPassword };
}

/** 同步合作伙伴账号的授权城市范围（多城市增删/到期后更新主组织、城市名与最长有效期） */
async function syncPartnerAccountOrgsInTx(tx, { partnerRole, userId, orgIds, orgName = '', cityName = '', expireAt = null, operatorId = 'system', reason = '' }) {
  const now = Date.now();
  const ids = Array.from(new Set((orgIds || []).filter(Boolean)));
  const list = (await tx.findBy('admin_users', 'userId', userId)).filter(a => a.accountType === 'partner' && a.partnerRole === partnerRole);
  let count = 0;
  for (const a of list) {
    if (!ids.length) {
      if (a.status === 'active') {
        await tx.update('admin_users', a.id, { status: 'disabled', disabledAt: now, disabledReason: reason || '授权已结束', orgIds: [], updatedAt: now }, { expectedVersion: a._v });
        await revokeSessionsInTx(tx, a.id, now);
        count += 1;
      }
      continue;
    }
    const patch = { orgId: ids[0], orgIds: ids, orgName: orgName || a.orgName || '', cityName: cityName || a.cityName || '', expireAt: expireAt || a.expireAt || null, updatedAt: now };
    await tx.update('admin_users', a.id, patch, { expectedVersion: a._v });
    count += 1;
  }
  return count;
}

async function disablePartnerAccountsInTx(tx, { orgType, orgId, operatorId = 'system', reason = '' }) {
  const now = Date.now();
  const list = await tx.list('admin_users', a => a.accountType === 'partner' && (a.ownerType === orgType || a.partnerRole === orgType) && (a.orgId === orgId || (Array.isArray(a.orgIds) && a.orgIds.includes(orgId))) && a.status === 'active');
  for (const a of list) {
    await tx.update('admin_users', a.id, { status: 'disabled', disabledAt: now, disabledReason: reason, updatedAt: now }, { expectedVersion: a._v });
    await revokeSessionsInTx(tx, a.id, now);
  }
  return list.length;
}

async function reactivatePartnerAccountsInTx(tx, { orgType, orgId, expireAt, operatorId = 'system' }) {
  const now = Date.now();
  const list = await tx.list('admin_users', a => a.accountType === 'partner' && (a.ownerType === orgType || a.partnerRole === orgType) && (a.orgId === orgId || (Array.isArray(a.orgIds) && a.orgIds.includes(orgId))));
  let count = 0;
  for (const a of list) {
    if (a.status === 'disabled' && a.disabledReason === '平台手动停用') continue;
    const patch = { status: 'active', disabledAt: null, disabledReason: '', expireAt: Math.max(Number(a.expireAt) || 0, Number(expireAt) || 0) || a.expireAt || null, updatedAt: now };
    await tx.update('admin_users', a.id, patch, { expectedVersion: a._v });
    count += 1;
  }
  return count;
}

async function revokeSessionsInTx(tx, adminId, now = Date.now(), exceptSessionId = null) {
  const sessions = await tx.findBy('admin_sessions', 'adminId', adminId);
  let n = 0;
  for (const s of sessions) {
    if (s.revokedAt || s.id === exceptSessionId) continue;
    await tx.update('admin_sessions', s.id, { revokedAt: now });
    n += 1;
  }
  return n;
}

async function ensureSystemDefaults(tx) {
  return null;
}

/* ============ 平台账号生成与管理 ============ */

async function createPlatformAccount(ctx, actor, input = {}, meta = {}) {
  const { store, config } = ctx;
  const username = input.username ? validateUsername(input.username) : null;
  const role = String(input.role || '').trim();
  if (!PLATFORM_ROLES.includes(role)) throw badRequest('仅可生成运营/财务/客服/风控/审计账号');
  const password = input.password ? validateNewPassword(input.password, config) : generatePassword();
  const name = String(input.name || '').trim().slice(0, 40) || `${PLATFORM_ROLE_LABELS[role]}账号`;
  const note = String(input.note || '').trim().slice(0, 100);
  return store.transaction(async (tx) => {
    if (!['super_admin', 'ops'].includes(actor.role)) throw forbidden('当前账号无生成平台账号权限');
    const finalUsername = username || await uniqueUsername(tx, role === 'ops' ? 'op' : role.slice(0, 3));
    if ((await tx.findBy('admin_users', 'username', finalUsername)).length) throw conflict('账号已存在');
    const now = Date.now();
    const doc = await tx.insert('admin_users', newId('adm'), {
      username: finalUsername, name, role, accountType: 'platform', status: 'active',
      passwordHash: hashPassword(password), mustChangePassword: true, failedAttempts: 0, lockedUntil: null,
      note, createdBy: actor.id, createdAt: now, updatedAt: now
    });
    await audit(tx, { action: 'platform_account_create', module: 'accounts', actor, target: doc.id, detail: { username: finalUsername, role }, ip: meta.ip, requestId: meta.requestId });
    return { account: publicAccount(doc), initialPassword: password };
  });
}

async function createPartnerAccount(ctx, actor, input = {}, meta = {}) {
  const { store } = ctx;
  const partnerRole = String(input.partnerRole || input.role || 'region_agent').trim();
  const userId = String(input.userId || '').trim();
  if (partnerRole === 'leader') throw badRequest('团长不设独立管理端，请在用户端推客中心查看团队与收益');
  if (partnerRole !== 'region_agent') throw badRequest('仅区域代理支持开通管理端账号');
  if (!userId) throw badRequest('请选择区域代理用户');
  return store.transaction(async (tx) => {
    const user = await tx.get('users', userId);
    if (!user) throw notFound('用户不存在');
    let orgId = null;
    let orgName = '';
    let cityName = '';
    let cityCode = null;
    let expireAt = Number(user.roleExpireAt) || null;
    let orgIds = [];
    if (partnerRole === 'region_agent') {
      const agents = await tx.findBy('region_agents', 'userId', userId);
      const nowMs = Date.now();
      const activeAgents = agents.filter(a => a.status === 'active' && (!a.expireAt || Number(a.expireAt) > nowMs));
      const useAgents = activeAgents.length ? activeAgents : agents.filter(a => a.status === 'active').concat(agents).slice(0, 1);
      const agent = useAgents[0];
      if (!agent) throw badRequest('该用户尚未开通区域代理');
      orgIds = useAgents.map(a => a.id);
      orgId = agent.id;
      const cities = Array.from(new Set(useAgents.map(a => a.cityName).filter(Boolean)));
      orgName = `${cities.join('、') || agent.cityName}区域代理`;
      cityName = cities.join('、') || agent.cityName;
      cityCode = agent.cityCode || null;
      const maxExp = useAgents.reduce((m, a) => Math.max(m, Number(a.expireAt) || 0), 0);
      if (maxExp > Date.now()) expireAt = maxExp;
    }
    const result = await ensurePartnerAccountInTx(tx, {
      partnerRole, userId, orgId, orgIds, orgName, cityCode, cityName, expireAt: expireAt || Date.now() + 365 * 86400000,
      displayName: user.nickname || '', createdBy: actor.id
    });
    const acc = await tx.get('admin_users', result.accountId);
    await audit(tx, { action: 'partner_account_create', module: 'accounts', actor, target: result.accountId, detail: { partnerRole, userId, existing: result.existing, username: result.username, orgId }, ip: meta.ip, requestId: meta.requestId });
    return { account: publicAccount(acc), initialPassword: result.initialPassword || null, existing: result.existing };
  });
}

async function listAccounts(ctx, query = {}) {
  const type = String(query.accountType || '').trim();
  const status = String(query.status || '').trim();
  const keyword = String(query.keyword || '').trim().toLowerCase();
  const all = await ctx.store.list('admin_users');
  let items = all.filter(a => {
    if (type && (a.accountType || 'platform') !== type) return false;
    if (type === 'partner' && (a.partnerRole === 'leader' || a.ownerType === 'leader')) return false;
    if (status && a.status !== status) return false;
    if (query.role && a.role !== query.role) return false;
    if (keyword && !(`${a.username} ${a.name || ''} ${a.orgName || ''} ${a.cityName || ''}`.toLowerCase().includes(keyword))) return false;
    return true;
  });
  items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  const total = items.length;
  const limit = Math.min(200, Math.max(1, Number(query.limit) || 100));
  const offset = Math.max(0, Number(query.offset) || 0);
  return { total, items: items.slice(offset, offset + limit).map(publicAccount) };
}

async function listPartnerCandidates(ctx, query = {}) {
  const role = String(query.role || '').trim();
  const now = Date.now();
  const out = [];
  if (!role || role === 'region_agent') {
    const agents = await ctx.store.list('region_agents');
    const accounts = await ctx.store.list('admin_users');
    // 同一用户可代理多个城市：按用户聚合为一条候选，一个账号统一管理所有城市
    const byUser = new Map();
    for (const a of agents) {
      if (a.status !== 'active') continue;
      const uid = a.userId || '';
      if (!uid) continue;
      if (!byUser.has(uid)) byUser.set(uid, []);
      byUser.get(uid).push(a);
    }
    for (const [uid, list] of byUser) {
      const acc = accounts.find(x => x.accountType === 'partner' && x.partnerRole === 'region_agent' && x.userId === uid && x.status === 'active');
      const coveredIds = acc ? (Array.isArray(acc.orgIds) && acc.orgIds.length ? acc.orgIds : [acc.orgId]) : [];
      const missing = list.filter(a => !coveredIds.includes(a.id));
      if (acc && !missing.length) continue;
      const first = list[0];
      const cities = Array.from(new Set(list.map(a => a.cityName).filter(Boolean)));
      const expireAt = list.reduce((m, a) => Math.max(m, Number(a.expireAt) || 0), 0) || null;
      out.push({
        userId: uid, nickname: first.userNickname || '', role: 'region_agent',
        cityName: cities.join('、'), cities, cityCount: cities.length, orgId: first.id,
        expireAt, expireText: expireAt ? new Date(expireAt).toISOString().slice(0, 10) : '', expired: !!expireAt && expireAt <= now
      });
    }
  }
  return out.slice(0, 200);
}

async function resetAccountPassword(ctx, actor, id, input = {}, meta = {}) {
  const { store, config } = ctx;
  const newPassword = input.password ? validateNewPassword(input.password, config) : generatePassword();
  return store.transaction(async (tx) => {
    const target = await tx.get('admin_users', String(id || ''));
    if (!target) throw notFound('账号不存在');
    if (target.role === 'super_admin' && actor.role !== 'super_admin') throw forbidden('仅超级管理员可重置超级管理员密码');
    if (target.accountType === 'partner' && !['super_admin', 'ops'].includes(actor.role)) throw forbidden('无权限重置合作伙伴账号密码');
    if (target.accountType !== 'partner' && !['super_admin', 'ops'].includes(actor.role)) throw forbidden('无权限重置平台账号密码');
    const now = Date.now();
    const updated = await tx.update('admin_users', target.id, { passwordHash: hashPassword(newPassword), mustChangePassword: true, initialPassword: newPassword, initialPasswordIssuedAt: now, failedAttempts: 0, lockedUntil: null, passwordResetAt: now, passwordResetBy: actor.id, updatedAt: now }, { expectedVersion: target._v });
    const revoked = await revokeSessionsInTx(tx, target.id, now);
    await audit(tx, { action: 'account_reset_password', module: 'accounts', actor, target: target.id, detail: { username: target.username, accountType: target.accountType || 'platform', revokedSessions: revoked }, ip: meta.ip, requestId: meta.requestId });
    return { account: publicAccount(updated), initialPassword: newPassword, revokedSessions: revoked };
  });
}

async function updateAccountStatus(ctx, actor, id, input = {}, meta = {}) {
  const status = String(input.status || '').trim();
  const reason = String(input.reason || '').trim().slice(0, 200);
  if (!['active', 'disabled'].includes(status)) throw badRequest('状态不合法');
  if (status === 'disabled' && !reason) throw badRequest('请填写停用原因');
  return ctx.store.transaction(async (tx) => {
    const target = await tx.get('admin_users', String(id || ''));
    if (!target) throw notFound('账号不存在');
    if (target.id === actor.id) throw badRequest('不可停用自己的账号');
    if (target.role === 'super_admin' && actor.role !== 'super_admin') throw forbidden('仅超级管理员可管理超级管理员账号');
    const isPartner = target.accountType === 'partner';
    if (!['super_admin', 'ops'].includes(actor.role)) throw forbidden('无权限管理账号状态');
    if (!isPartner && target.role === 'super_admin' && status === 'disabled') {
      const others = (await tx.list('admin_users', a => a.accountType !== 'partner' && a.role === 'super_admin' && a.status === 'active' && a.id !== target.id));
      if (!others.length) throw badRequest('至少保留一名启用中的超级管理员');
    }
    const now = Date.now();
    const patch = { status, updatedAt: now };
    if (status === 'disabled') {
      patch.disabledAt = now; patch.disabledReason = isPartner ? `平台手动停用：${reason}` : reason; patch.lockedUntil = null;
      await revokeSessionsInTx(tx, target.id, now);
    } else {
      patch.disabledAt = null; patch.disabledReason = '';
      if (isPartner && target.orgId) {
        if (target.partnerRole === 'leader') {
          const user = target.userId ? await tx.get('users', target.userId).catch(() => null) : null;
          if (user && Number(user.roleExpireAt) > now) patch.expireAt = Number(user.roleExpireAt);
        } else {
          const agent = await tx.get('region_agents', target.orgId).catch(() => null);
          if (agent && agent.status === 'active' && Number(agent.expireAt) > now) patch.expireAt = Number(agent.expireAt);
        }
      }
    }
    const updated = await tx.update('admin_users', target.id, patch, { expectedVersion: target._v });
    await audit(tx, { action: 'account_update_status', module: 'accounts', actor, target: target.id, detail: { username: target.username, status, reason }, ip: meta.ip, requestId: meta.requestId });
    return { account: publicAccount(updated) };
  });
}

async function listAccountSessions(ctx, id) {
  const target = await ctx.store.get('admin_users', String(id || '')).catch(() => null);
  if (!target) throw notFound('账号不存在');
  const sessions = await ctx.store.findBy('admin_sessions', 'adminId', target.id);
  sessions.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return {
    account: publicAccount(target),
    items: sessions.slice(0, 30).map(s => ({ id: s.id, createdAt: s.createdAt, expiresAt: s.expiresAt, revokedAt: s.revokedAt || null, ip: s.ip || '', userAgent: String(s.userAgent || '').slice(0, 120) }))
  };
}

async function testLogin(ctx, actor, id, meta = {}) {
  const { store, config } = ctx;
  if (!['super_admin', 'ops'].includes(actor.role)) throw forbidden('无权限测试登录');
  return store.transaction(async (tx) => {
    const target = await tx.get('admin_users', String(id || ''));
    if (!target) throw notFound('账号不存在');
    if (target.accountType !== 'partner') throw badRequest('仅支持对合作伙伴账号进行测试登录');
    if (target.status !== 'active') throw badRequest('账号已停用，无法测试登录');
    const expireAt = Number(target.expireAt) || 0;
    if (expireAt && expireAt <= Date.now()) throw badRequest('合作伙伴授权已到期，无法测试登录');
    const now = Date.now();
    const token = randomToken(32);
    const csrfSecret = randomToken(24);
    const ttl = 30 * 60 * 1000;
    await tx.insert('admin_sessions', newId('ses'), {
      adminId: target.id, tokenHash: require('../security/crypto').sha256Hex(token), csrfSecret,
      expiresAt: now + ttl, createdAt: now, ip: meta.ip || null, userAgent: String(meta.userAgent || '').slice(0, 200), testLogin: true, createdBy: actor.id
    });
    await audit(tx, { action: 'partner_account_test_login', module: 'accounts', actor, target: target.id, detail: { username: target.username, ttlMinutes: 30 }, ip: meta.ip, requestId: meta.requestId });
    return { token, csrfToken: csrfSecret, expiresAt: now + ttl, ttlMinutes: 30, user: publicAccount(target), accountType: 'partner' };
  });
}

/* ============ 登录与改密 ============ */

async function partnerLogin(ctx, input = {}, meta = {}) {
  const { store, config } = ctx;
  const username = String(input.username || '').trim();
  const password = String(input.password || '');
  if (!username || !password || username.length > 64 || password.length > 64) throw badRequest('账号或密码不能为空');
  const DUMMY = hashPassword('cps-dummy-password-timing-guard');
  const result = await store.transaction(async (tx) => {
    const admin = (await tx.findBy('admin_users', 'username', username))[0];
    const nowMs = Date.now();
    if (!admin || admin.accountType !== 'partner') {
      verifyPassword(password, DUMMY);
      await audit(tx, { action: 'partner_login_failed', module: 'auth', actorType: 'anonymous', actorName: username.slice(0, 32), detail: { reason: 'unknown_user' }, ip: meta.ip, requestId: meta.requestId });
      return { error: unauthorized('账号或密码错误') };
    }
    if (admin.partnerRole === 'leader' || admin.ownerType === 'leader') {
      await audit(tx, { action: 'partner_login_blocked', module: 'auth', actor: { type: 'partner', id: admin.id, name: admin.name, role: admin.partnerRole }, detail: { reason: 'leader_portal_retired' }, ip: meta.ip, requestId: meta.requestId });
      return { error: forbidden('团长管理端已下线，请在用户端推客中心查看团队、团员与佣金记录') };
    }
    if (admin.status !== 'active') {
      await audit(tx, { action: 'partner_login_blocked', module: 'auth', actor: { type: 'partner', id: admin.id, name: admin.name, role: admin.partnerRole }, detail: { reason: 'disabled' }, ip: meta.ip, requestId: meta.requestId });
      return { error: forbidden('账号已停用，请联系平台') };
    }
    if (admin.expireAt && Number(admin.expireAt) <= nowMs) {
      await audit(tx, { action: 'partner_login_blocked', module: 'auth', actor: { type: 'partner', id: admin.id, name: admin.name, role: admin.partnerRole }, detail: { reason: 'expired' }, ip: meta.ip, requestId: meta.requestId });
      return { error: forbidden('合作伙伴授权已到期，请续费后联系平台恢复') };
    }
    if (admin.lockedUntil && admin.lockedUntil > nowMs) {
      const retryAfter = Math.ceil((admin.lockedUntil - nowMs) / 1000);
      const err = new AppError(423, 'ACCOUNT_LOCKED', `密码错误次数过多，请 ${retryAfter} 秒后重试`);
      err.retryAfter = retryAfter;
      return { error: err };
    }
    const ok = verifyPassword(password, admin.passwordHash);
    if (!ok) {
      const expiredLock = !!(admin.lockedUntil && admin.lockedUntil <= nowMs);
      const fails = (expiredLock ? 0 : (admin.failedAttempts || 0)) + 1;
      const shouldLock = fails >= LOCK_THRESHOLD;
      await tx.update('admin_users', admin.id, { failedAttempts: fails, lockedUntil: shouldLock ? nowMs + LOCK_MS : null, lastFailedAt: nowMs }, { expectedVersion: admin._v });
      await audit(tx, { action: 'partner_login_failed', module: 'auth', actor: { type: 'partner', id: admin.id, name: admin.name, role: admin.partnerRole }, detail: { fails, locked: shouldLock }, ip: meta.ip, requestId: meta.requestId });
      if (shouldLock) {
        const err = new AppError(423, 'ACCOUNT_LOCKED', '密码错误次数过多，账号已临时锁定 60 秒');
        err.retryAfter = 60;
        return { error: err };
      }
      return { error: unauthorized('账号或密码错误') };
    }
    await tx.update('admin_users', admin.id, { failedAttempts: 0, lockedUntil: null, lastLoginAt: nowMs, updatedAt: nowMs }, { expectedVersion: admin._v });
    const auth = require('./auth');
    const session = await auth.createAdminSession(tx, admin.id, { ...meta, scope: 'partner' }, config.session.partnerTtlMs || 7 * 24 * 3600 * 1000);
    await audit(tx, { action: 'partner_login', module: 'auth', actor: { type: 'partner', id: admin.id, name: admin.name, role: admin.partnerRole }, ip: meta.ip, requestId: meta.requestId });
    return { token: session.token, csrfToken: session.csrfSecret, expiresAt: session.expiresAt, user: publicAccount(admin), accountType: 'partner' };
  });
  if (result.error) throw result.error;
  return result;
}

async function changeOwnPassword(ctx, actorDoc, input = {}, meta = {}) {
  const { store, config } = ctx;
  const oldPassword = String(input.oldPassword || input.currentPassword || '');
  const newPassword = String(input.newPassword || input.password || '');
  if (!oldPassword) throw badRequest('请输入原密码');
  validateNewPassword(newPassword, config);
  if (oldPassword === newPassword) throw badRequest('新密码不能与原密码相同');
  return store.transaction(async (tx) => {
    const fresh = await tx.get('admin_users', actorDoc.id);
    if (!fresh) throw notFound('账号不存在');
    if (!verifyPassword(oldPassword, fresh.passwordHash)) {
      const err = new AppError(403, 'PASSWORD_INCORRECT', '原密码错误');
      throw err;
    }
    const now = Date.now();
    const updated = await tx.update('admin_users', fresh.id, { passwordHash: hashPassword(newPassword), mustChangePassword: false, initialPassword: null, passwordChangedAt: now, updatedAt: now }, { expectedVersion: fresh._v });
    const revoked = await revokeSessionsInTx(tx, fresh.id, now, meta.sessionId || null);
    const isPartner = fresh.accountType === 'partner';
    const actor = isPartner
      ? { type: 'partner', id: fresh.id, name: fresh.name, role: fresh.partnerRole }
      : { type: 'admin', id: fresh.id, name: fresh.name, role: fresh.role };
    await audit(tx, { action: 'account_change_password', module: 'accounts', actor, target: fresh.id, detail: { revokedSessions: revoked }, ip: meta.ip, requestId: meta.requestId });
    return { ok: true, account: publicAccount(updated), revokedSessions: revoked };
  });
}

/* ============ 高风险操作：登录密码二次确认（单人） ============ */

/**
 * 在事务内校验操作者登录密码；失败写审计并计入短时锁定。
 * actor 可为平台管理员或合作伙伴账号：{ type:'admin'|'partner', id, role, name }
 */
async function verifyActorPasswordInTx(tx, actor, password, opts = {}) {
  const pwd = String(password == null ? '' : password);
  const action = opts.action || 'high_risk_action';
  const target = opts.target || '';
  const meta = opts.meta || {};
  const audience = opts.audience || actor.type || 'admin';
  const adminId = (actor && actor.id) || (actor && actor.adminId);
  const admin = adminId ? await tx.get('admin_users', adminId).catch(() => null) : null;
  const auditActor = { type: actor.type || 'admin', id: adminId || actor.id, name: actor.name || '', role: actor.role || '' };
  if (!admin) throw forbidden('操作账号不存在，无法完成密码确认');
  const now = Date.now();
  const FAIL_MSG = opts.audience === 'partner' ? '登录密码错误，操作未执行' : '登录密码错误，操作未执行';
  if (!pwd || pwd.length > 64) {
    await audit(tx, { action: 'high_risk_confirm_failed', module: 'security', actor: auditActor, target: String(target), detail: { action, reason: 'empty_password' }, ip: meta.ip, requestId: meta.requestId });
    throw badRequest('请输入登录密码完成二次确认');
  }
  if (admin.confirmLockedUntil && admin.confirmLockedUntil > now) {
    const retryAfter = Math.ceil((admin.confirmLockedUntil - now) / 1000);
    const err = new AppError(423, 'CONFIRM_LOCKED', `密码确认失败次数过多，请 ${retryAfter} 秒后重试`);
    err.retryAfter = retryAfter;
    throw err;
  }
  const ok = verifyPassword(pwd, admin.passwordHash);
  if (!ok) {
    const inWindow = admin.confirmFirstFailAt && (now - admin.confirmFirstFailAt) <= CONFIRM_FAIL_WINDOW_MS;
    const fails = (inWindow ? (Number(admin.confirmFails) || 0) : 0) + 1;
    const locked = fails >= CONFIRM_FAIL_LIMIT;
    const patch = { confirmFails: fails, confirmFirstFailAt: inWindow ? admin.confirmFirstFailAt : now, confirmLockedUntil: locked ? now + CONFIRM_FAIL_WINDOW_MS : null, updatedAt: now };
    await tx.update('admin_users', admin.id, patch, { expectedVersion: admin._v });
    await audit(tx, { action: 'high_risk_confirm_failed', module: 'security', actor: auditActor, target: String(target), detail: { action, fails, locked }, ip: meta.ip, requestId: meta.requestId });
    if (locked) {
      const err = new AppError(423, 'CONFIRM_LOCKED', '密码确认失败次数过多，已临时锁定 10 分钟');
      err.retryAfter = 600;
      throw err;
    }
    throw new AppError(403, 'PASSWORD_CONFIRM_FAILED', FAIL_MSG);
  }
  if (admin.confirmFails || admin.confirmLockedUntil) {
    await tx.update('admin_users', admin.id, { confirmFails: 0, confirmFirstFailAt: null, confirmLockedUntil: null }, { expectedVersion: admin._v });
  }
  await audit(tx, { action: 'high_risk_confirm_passed', module: 'security', actor: auditActor, target: String(target), detail: { action }, ip: meta.ip, requestId: meta.requestId });
  return true;
}

async function verifyActorPassword(storeOrTx, actor, password, opts = {}) {
  return storeOrTx.transaction ? storeOrTx.transaction(async (tx) => verifyActorPasswordInTx(tx, actor, password, opts)) : verifyActorPasswordInTx(storeOrTx, actor, password, opts);
}

function partnerActorOf(admin) {
  return { type: 'partner', id: admin.id, name: admin.name || admin.username, role: admin.partnerRole || admin.role, orgId: admin.orgId || null, partnerRole: admin.partnerRole || null, accountType: 'partner' };
}

module.exports = {
  PLATFORM_ROLES,
  PLATFORM_ROLE_LABELS,
  PARTNER_ROLE_LABELS,
  generatePassword,
  validateNewPassword,
  validateUsername,
  publicAccount,
  ensurePartnerAccountInTx,
  syncPartnerAccountOrgsInTx,
  disablePartnerAccountsInTx,
  reactivatePartnerAccountsInTx,
  createPlatformAccount,
  createPartnerAccount,
  listAccounts,
  listPartnerCandidates,
  resetAccountPassword,
  updateAccountStatus,
  listAccountSessions,
  testLogin,
  partnerLogin,
  changeOwnPassword,
  verifyActorPasswordInTx,
  verifyActorPassword,
  partnerActorOf,
  revokeSessionsInTx
};
