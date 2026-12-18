'use strict';

const crypto = require('node:crypto');
const https = require('node:https');
const { badRequest, unauthorized, forbidden, conflict, notFound, AppError, newId, safeJsonParse, maskPhone, maskName } = require('../util');
const { hashPassword, verifyPassword, randomToken, sha256Hex, encryptField, decryptField, blindIndex, redact } = require('../security/crypto');
const { audit } = require('./config');

const LOCK_THRESHOLD = 5;
const DUMMY_PASSWORD_HASH = hashPassword('cps-dummy-password-timing-guard');
const LOCK_MS = 60 * 1000;
const CURRENT_AGREEMENT_VERSION = '1.8';

async function createSession(txOrStore, collection, ownerField, ownerId, ttlMs, meta = {}) {
  const token = randomToken(32);
  const csrfSecret = randomToken(24);
  const id = newId('ses');
  const nowMs = Date.now();
  const doc = {
    [ownerField]: ownerId,
    tokenHash: sha256Hex(token),
    csrfSecret,
    expiresAt: nowMs + ttlMs,
    ip: meta.ip || null,
    userAgent: meta.userAgent ? String(meta.userAgent).slice(0, 200) : null,
    revokedAt: null,
    createdAt: nowMs
  };
  await txOrStore.insert(collection, id, doc);
  return { sessionId: id, token, csrfSecret, expiresAt: doc.expiresAt };
}

async function wxCode2Session(cfg, code) {
  if (!cfg.wx.appid || !cfg.wx.secret) {
    if (cfg.isProd) throw new AppError(503, 'WX_NOT_CONFIGURED', '微信登录未配置');
    return { openid: 'mock_' + sha256Hex(String(code)).slice(0, 24), sessionKey: 'mock' };
  }
  const url = `https://api.weixin.qq.com/sns/jscode2session?appid=${encodeURIComponent(cfg.wx.appid)}&secret=${encodeURIComponent(cfg.wx.secret)}&js_code=${encodeURIComponent(code)}&grant_type=authorization_code`;
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: 5000 }, (res) => {
      let data = '';
      res.on('data', c => { data += c; if (data.length > 64 * 1024) req.destroy(); });
      res.on('end', () => {
        const json = safeJsonParse(data, null);
        if (!json || json.errcode || !json.openid) return reject(new AppError(401, 'WX_LOGIN_FAILED', '微信登录校验失败'));
        resolve({ openid: json.openid, sessionKey: json.session_key || '' });
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new AppError(504, 'WX_TIMEOUT', '微信登录服务超时')); });
    req.on('error', () => reject(new AppError(502, 'WX_ERROR', '微信登录服务异常')));
  });
}

let wxTokenCache = { token: '', expiresAt: 0 };

function httpJsonRequest(url, { method = 'GET', body = null, timeoutMs = 6000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const data = body ? JSON.stringify(body) : '';
    const req = https.request({
      hostname: u.hostname, path: u.pathname + u.search, method,
      headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {},
      timeout: timeoutMs
    }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; if (buf.length > 64 * 1024) req.destroy(); });
      res.on('end', () => resolve(safeJsonParse(buf, null)));
    });
    req.on('timeout', () => { req.destroy(); reject(new AppError(504, 'WX_TIMEOUT', '微信服务超时')); });
    req.on('error', () => reject(new AppError(502, 'WX_ERROR', '微信服务异常')));
    if (data) req.write(data);
    req.end();
  });
}

async function getWxAccessToken(config) {
  if (wxTokenCache.token && wxTokenCache.expiresAt > Date.now() + 60000) return wxTokenCache.token;
  const json = await httpJsonRequest(`https://api.weixin.qq.com/cgi-bin/token?grant_type=client_credential&appid=${encodeURIComponent(config.wx.appid)}&secret=${encodeURIComponent(config.wx.secret)}`);
  if (!json || !json.access_token) throw new AppError(502, 'WX_TOKEN_FAILED', '获取微信接口凭证失败');
  wxTokenCache = { token: json.access_token, expiresAt: Date.now() + (Number(json.expires_in) || 7200) * 1000 };
  return wxTokenCache.token;
}

async function resolveWxPhone(config, phoneCode) {
  if (!config.wx.appid || !config.wx.secret) throw new AppError(503, 'WX_PHONE_NOT_CONFIGURED', '微信手机号授权未配置');
  if (!phoneCode) throw badRequest('缺少微信手机号授权凭证');
  const token = await getWxAccessToken(config);
  const json = await httpJsonRequest(`https://api.weixin.qq.com/wxa/business/getuserphonenumber?access_token=${encodeURIComponent(token)}`, { method: 'POST', body: { code: String(phoneCode) } });
  if (!json || json.errcode || !json.phone_info) throw new AppError(401, 'WX_PHONE_FAILED', '手机号授权校验失败');
  return json.phone_info.purePhoneNumber || json.phone_info.phoneNumber || '';
}

async function userWxLogin(ctx, input, meta = {}) {
  const { store, config } = ctx;
  if (input.agreed !== true) throw badRequest('请先阅读并同意《用户协议》与《隐私政策》');
  const code = String(input.code || '').trim();
  if (!code || code.length > 200) throw badRequest('登录凭证不能为空');
  const wx = await wxCode2Session(config, code);
  const nowMs = Date.now();
  return store.transaction(async (tx) => {
    let user = (await tx.findBy('users', 'openid', wx.openid))[0];
    const created = !user;
    if (!user) {
      const id = newId('u');
      const inviteCode = crypto.randomBytes(4).toString('hex').toUpperCase();
      const safeNick = String(input.nickname || '').replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, 20);
      user = await tx.insert('users', id, {
        openid: wx.openid,
        nickname: safeNick || '用户' + id.slice(-4),
        avatar: '',
        level: 1,
        opened: false,
        promoterActivatedAt: null,
        realNameVerified: false,
        realNameEnc: '',
        realNameMask: '',
        idNumberEnc: '',
        idNumberMask: '',
        phoneEnc: '',
        phoneMask: '',
        phoneHash: '',
        riskStatus: 'normal',
        teamId: null,
        isLeader: false,
        leaderStatus: null,
        leaderTeamId: null,
        protectedMonth: null,
        city: '',
        inviteCode,
        inviterId: null,
        createdAt: nowMs,
        updatedAt: nowMs
      });
      await tx.insert('agreement_records', newId('agr'), {
        userId: id, type: 'user_privacy', version: CURRENT_AGREEMENT_VERSION, agreed: true, ip: meta.ip || null, createdAt: nowMs
      });
      // 绑定邀请关系（仅新用户；只做等级统计，不产生人头奖励）
      if (input.inviteCode) {
        const ic = String(input.inviteCode).trim().toUpperCase();
        const inviter = (await tx.findBy('users', 'inviteCode', ic))[0];
        if (inviter && inviter.id !== id) {
          const lockDays = 30;
          await tx.insert('user_relations', newId('rel'), {
            inviterId: inviter.id, inviteeId: id, lockedUntil: nowMs + lockDays * 86400000, status: 'active', createdAt: nowMs
          });
          user = await tx.update('users', id, { inviterId: inviter.id });
        }
      }
    }
    if (user.riskStatus === 'banned') throw forbidden('账号已被封禁，请联系客服');
    const session = await createSession(tx, 'user_sessions', 'userId', user.id, config.session.userTtlMs, meta);
    await audit(tx, { action: created ? 'user_register' : 'user_login', module: 'auth', actor: { type: 'user', id: user.id, name: user.nickname, role: 'user' }, detail: { openid: '***' }, ip: meta.ip, requestId: meta.requestId });
    return { token: session.token, csrfToken: session.csrfSecret, expiresAt: session.expiresAt, user: publicUser(user) };
  });
}

async function bindPhone(ctx, user, input, meta = {}) {
  const { store, config } = ctx;
  if (input.agreed !== true) throw badRequest('请先同意手机号授权用途说明');
  let phone = String(input.phone || '').trim();
  if (!config.allowMockPhone) {
    // 生产：必须通过微信 getPhoneNumber 接口校验，手机号以微信返回为准，禁止前端自行填写
    const verified = await resolveWxPhone(config, input.phoneCode);
    if (!/^1[3-9]\d{9}$/.test(verified)) throw badRequest('微信授权手机号无效');
    if (phone && phone !== verified) throw badRequest('手机号与微信授权结果不一致');
    phone = verified;
  } else if (!/^1[3-9]\d{9}$/.test(phone)) {
    throw badRequest('手机号格式不正确');
  }
  const phoneHash = blindIndex(phone, config.appSecret);
  return store.transaction(async (tx) => {
    const dup = (await tx.findBy('users', 'phoneHash', phoneHash)).filter(u => u.id !== user.id);
    if (dup.length) throw conflict('该手机号已绑定其他账号');
    const updated = await tx.update('users', user.id, {
      phoneEnc: encryptField(phone, config.fieldKey),
      phoneMask: maskPhone(phone),
      phoneHash
    });
    await audit(tx, { action: 'bind_phone', module: 'auth', actor: { type: 'user', id: user.id, name: user.nickname, role: 'user' }, target: user.id, ip: meta.ip, requestId: meta.requestId });
    return publicUser(updated);
  });
}

async function adminLogin(ctx, input, meta = {}) {
  const { store, config } = ctx;
  const username = String(input.username || '').trim();
  const password = String(input.password || '');
  if (!username || !password || username.length > 64 || password.length > 64) throw badRequest('账号或密码不能为空');
  // 失败次数、锁定状态与审计必须在事务提交后才抛出错误，避免回滚导致锁定失效
  const result = await store.transaction(async (tx) => {
    const admin = (await tx.findBy('admin_users', 'username', username))[0];
    const nowMs = Date.now();
    if (!admin) {
      verifyPassword(password, DUMMY_PASSWORD_HASH); // 对齐未知账号与密码错误的计算耗时，降低账号枚举风险
      await audit(tx, { action: 'admin_login_failed', module: 'auth', actorType: 'anonymous', actorName: username.slice(0, 32), detail: { reason: 'unknown_user' }, ip: meta.ip, requestId: meta.requestId });
      return { error: unauthorized('账号或密码错误') };
    }
    if (admin.status !== 'active') {
      await audit(tx, { action: 'admin_login_blocked', module: 'auth', actor: { type: 'admin', id: admin.id, name: admin.name, role: admin.role }, detail: { reason: 'disabled' }, ip: meta.ip, requestId: meta.requestId });
      return { error: forbidden('账号已停用') };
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
      const patch = { failedAttempts: fails, lockedUntil: shouldLock ? nowMs + LOCK_MS : null, lastFailedAt: nowMs };
      await tx.update('admin_users', admin.id, patch, { expectedVersion: admin._v });
      await audit(tx, { action: 'admin_login_failed', module: 'auth', actor: { type: 'admin', id: admin.id, name: admin.name, role: admin.role }, detail: { fails, locked: shouldLock }, ip: meta.ip, requestId: meta.requestId });
      if (shouldLock) {
        const err = new AppError(423, 'ACCOUNT_LOCKED', '密码错误次数过多，账号已临时锁定 60 秒');
        err.retryAfter = 60;
        return { error: err };
      }
      return { error: unauthorized('账号或密码错误') };
    }
    await tx.update('admin_users', admin.id, { failedAttempts: 0, lockedUntil: null, lastLoginAt: nowMs });
    const session = await createSession(tx, 'admin_sessions', 'adminId', admin.id, config.session.adminTtlMs, meta);
    await audit(tx, { action: 'admin_login', module: 'auth', actor: { type: 'admin', id: admin.id, name: admin.name, role: admin.role }, ip: meta.ip, requestId: meta.requestId });
    return { token: session.token, csrfToken: session.csrfSecret, expiresAt: session.expiresAt, user: publicAdmin(admin) };
  });
  if (result.error) throw result.error;
  return result;
}

async function verifySession(ctx, token, collection, ownerField, ownerCollection) {
  if (!token) return null;
  const tokenHash = sha256Hex(token);
  const session = (await ctx.store.findBy(collection, 'tokenHash', tokenHash))[0];
  if (!session) return null;
  if (session.revokedAt || session.expiresAt <= Date.now()) return null;
  const owner = await ctx.store.get(ownerCollection, session[ownerField]);
  if (!owner) return null;
  if (owner.status && owner.status !== 'active') return null;
  if (owner.riskStatus === 'banned') return null;
  return { session, owner };
}

async function logoutSession(ctx, collection, sessionId, actor, meta = {}) {
  return ctx.store.transaction(async (tx) => {
    const s = await tx.get(collection, sessionId);
    if (s && !s.revokedAt) {
      await tx.update(collection, sessionId, { revokedAt: Date.now() });
      await audit(tx, { action: 'logout', module: 'auth', actor, ip: meta.ip, requestId: meta.requestId });
    }
    return { ok: true };
  });
}

async function refreshUserSession(ctx, token, meta = {}) {
  const { store, config } = ctx;
  const found = await verifySession(ctx, token, 'user_sessions', 'userId', 'users');
  if (!found) throw unauthorized('登录已过期');
  return store.transaction(async (tx) => {
    await tx.update('user_sessions', found.session.id, { revokedAt: Date.now() });
    const session = await createSession(tx, 'user_sessions', 'userId', found.owner.id, config.session.userTtlMs, meta);
    return { token: session.token, csrfToken: session.csrfSecret, expiresAt: session.expiresAt, user: publicUser(found.owner) };
  });
}

function publicUser(u) {
  return {
    id: u.id,
    nickname: u.nickname,
    avatar: u.avatar || '',
    level: u.level,
    opened: !!u.opened,
    realNameVerified: !!u.realNameVerified,
    realNameMask: u.realNameMask || '',
    phone: u.phoneMask || '',
    phoneBound: !!u.phoneMask,
    city: u.city || '',
    riskStatus: u.riskStatus,
    isLeader: !!u.isLeader,
    leaderStatus: u.leaderStatus || null,
    teamId: u.teamId || null,
    leaderTeamId: u.leaderTeamId || null,
    inviteCode: u.inviteCode || '',
    createdAt: u.createdAt
  };
}

function publicAdmin(a) {
  return {
    id: a.id,
    username: a.username,
    name: a.name,
    role: a.role,
    avatarText: String(a.name || a.username || '管').slice(0, 1),
    lastLoginAt: a.lastLoginAt || null
  };
}

async function recordAgreement(ctx, user, input, meta = {}) {
  const type = String(input.type || '').slice(0, 40);
  if (!type) throw badRequest('协议类型不能为空');
  if (input.agreed !== true) throw badRequest('请勾选同意协议');
  return ctx.store.transaction(async (tx) => {
    const doc = await tx.insert('agreement_records', newId('agr'), {
      userId: user.id, type, version: String(input.version || CURRENT_AGREEMENT_VERSION).slice(0, 20), agreed: true, ip: meta.ip || null, createdAt: Date.now()
    });
    return doc;
  });
}

async function verifyRealName(ctx, user, input, meta = {}) {
  const { store, config } = ctx;
  const name = String(input.name || '').trim();
  const idNumber = String(input.idNumber || '').trim();
  if (!/^[\u4e00-\u9fa5·A-Za-z\s]{2,20}$/.test(name)) throw badRequest('姓名格式不正确');
  if (!/^[1-9]\d{14}(\d{2}[\dXx])?$/.test(idNumber)) throw badRequest('身份证号格式不正确');
  if (input.taxAgreed !== true) throw badRequest('请勾选同意税务信息报送授权');
  if (input.realNameAgreed !== true) throw badRequest('请勾选同意实名授权');
  if (!config.allowMockKyc) {
    // 生产禁止直接标记实名通过：必须接入合规实名核验服务（二要素 / 人脸等）后再落库
    throw new AppError(503, 'KYC_REQUIRED', '实名核验服务未接入，请联系管理员完成合规实名配置');
  }
  return store.transaction(async (tx) => {
    const fresh = await tx.get('users', user.id);
    if (fresh.realNameVerified) {
      return { verified: true, realNameMask: fresh.realNameMask, idNumberMask: fresh.idNumberMask };
    }
    const idNumberHash = blindIndex(idNumber, config.appSecret);
    const dup = (await tx.findBy('users', 'idNumberHash', idNumberHash)).filter(u => u.id !== user.id);
    if (dup.length) throw conflict('该身份证号已绑定其他账号，请勿重复注册');
    const updated = await tx.update('users', user.id, {
      realNameVerified: true,
      realNameEnc: encryptField(name, config.fieldKey),
      realNameMask: maskName(name),
      idNumberEnc: encryptField(idNumber, config.fieldKey),
      idNumberHash,
      idNumberMask: idNumber.slice(0, 3) + '*'.repeat(Math.max(4, idNumber.length - 7)) + idNumber.slice(-4),
      realNameVerifiedAt: Date.now()
    });
    const nowMs = Date.now();
    for (const [type, version] of [['realname_auth', '1.8'], ['tax_report_auth', '1.8']]) {
      await tx.insert('agreement_records', newId('agr'), { userId: user.id, type, version, agreed: true, ip: meta.ip || null, createdAt: nowMs });
    }
    await audit(tx, { action: 'realname_verify', module: 'users', actor: { type: 'user', id: user.id, name: fresh.nickname, role: 'user' }, target: user.id, ip: meta.ip, requestId: meta.requestId });
    return { verified: true, realNameMask: updated.realNameMask, idNumberMask: updated.idNumberMask };
  });
}

module.exports = {
  LOCK_THRESHOLD, LOCK_MS, CURRENT_AGREEMENT_VERSION,
  createSession, userWxLogin, bindPhone, adminLogin, verifySession, logoutSession,
  refreshUserSession, publicUser, publicAdmin, recordAgreement, verifyRealName
};
