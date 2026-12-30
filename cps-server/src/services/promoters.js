'use strict';

const crypto = require('node:crypto');
const { badRequest, forbidden, notFound, conflict, newId, yuan, monthKey, prevMonthKey, monthRangeMs, startOfDayMs, maskNickname } = require('../util');
const { getCommissionConfig, getPromoterLevels, audit, verifyDualReview } = require('./config');
const { inspectText } = require('./catalog');
const { encryptField } = require('../security/crypto');
const { isPublicChannelBlocked } = require('../domain/channels');
const { isFirstOrderStatus } = require('../domain/orders');

async function notify(storeOrTx, userId, type, title, content) {
  await storeOrTx.insert('notifications', newId('ntf'), { userId, type, title, content, read: false, createdAt: Date.now() });
}

async function computeLeaderQualifiedAt(storeOrTx, leader, atMs) {
  if (!leader || !leader.isLeader || leader.leaderStatus !== 'active' || leader.riskStatus === 'frozen' || leader.riskStatus === 'banned') return false;
  const mk = monthKey(atMs);
  if (leader.protectedMonth === mk) return true;
  const prev = prevMonthKey(atMs);
  const review = await storeOrTx.get('leader_monthly_reviews', `${leader.id}:${prev}`);
  return !!(review && review.qualified);
}

async function resolveTeamContext(storeOrTx, buyer, sharer, atMs) {
  let teamId = null;
  // 员工：归属团长组织时，业绩计入所属团长团队
  const empLeaderTeamId = async (u) => {
    if (!u || !(u.role === 'employee' || u.isEmployee)) return null;
    if (u.employeeOrgType !== 'leader') return null;
    if (u.employeeOwnerId) {
      const t = await storeOrTx.get('teams', u.employeeOwnerId);
      if (t && t.status === 'active') return t.id;
    }
    if (u.employeeOwnerUserId) {
      const leader = await storeOrTx.get('users', u.employeeOwnerUserId);
      if (leader && leader.isLeader && leader.leaderTeamId) {
        const t = await storeOrTx.get('teams', leader.leaderTeamId);
        if (t && t.status === 'active') return t.id;
      }
    }
    return null;
  };
  if (buyer && buyer.teamId) {
    const buyerTeam = await storeOrTx.get('teams', buyer.teamId);
    if (buyerTeam && buyerTeam.status === 'active') {
      if (buyer.isLeader && buyer.leaderTeamId === buyerTeam.id) teamId = buyerTeam.id;
      else {
        const member = (await storeOrTx.findBy('team_members', 'teamId', buyerTeam.id)).filter(m => m.userId === buyer.id && m.status === 'active')[0];
        if (member) teamId = buyerTeam.id;
      }
    }
  }
  if (!teamId) teamId = await empLeaderTeamId(buyer);
  if (!teamId && sharer && sharer.teamId) {
    const sharerTeam = await storeOrTx.get('teams', sharer.teamId);
    if (sharerTeam && sharerTeam.status === 'active') {
      const member = (await storeOrTx.findBy('team_members', 'teamId', sharerTeam.id)).filter(m => m.userId === sharer.id && m.status === 'active')[0];
      if (member || (sharer.isLeader && sharer.leaderTeamId === sharerTeam.id)) teamId = sharerTeam.id;
    }
  }
  if (!teamId) teamId = await empLeaderTeamId(sharer);
  if (!teamId) return null;
  const team = await storeOrTx.get('teams', teamId);
  if (!team || team.status !== 'active') return null;
  const leader = await storeOrTx.get('users', team.leaderId);
  if (!leader) return null;
  const qualified = await computeLeaderQualifiedAt(storeOrTx, leader, atMs);
  return {
    id: team.id,
    leaderId: leader.id,
    leaderLevel: leader.level || 3,
    leaderQualified: qualified,
    leaderFrozen: leader.riskStatus === 'frozen' || leader.riskStatus === 'banned'
  };
}

function publicTeamMember(m, user) {
  return { userId: user.id, uid: user.id.slice(-6).toUpperCase(), nickname: maskNickname(user.nickname), level: user.level, joinedAt: m.joinedAt, status: m.status };
}

const INVITE_WINDOW_DAYS = 15;
const INVITE_WINDOW_MS = INVITE_WINDOW_DAYS * 86400000;

function relationExpiresAtOf(rel) {
  if (!rel) return 0;
  const explicit = Number(rel.expiresAt) || 0;
  if (explicit > 0) return explicit;
  return (Number(rel.lastOrderAt) || Number(rel.boundAt) || Number(rel.createdAt) || 0) + INVITE_WINDOW_MS;
}

async function getActiveInviteRelation(storeOrTx, inviteeId, now = Date.now()) {
  if (!inviteeId) return null;
  const rels = (await storeOrTx.findBy('user_relations', 'inviteeId', inviteeId)).filter(r => r.status === 'active');
  const valid = rels.filter(r => relationExpiresAtOf(r) > now);
  valid.sort((a, b) => (Number(b.boundAt || b.createdAt) || 0) - (Number(a.boundAt || a.createdAt) || 0));
  return valid[0] || null;
}

/** 可作为邀请人的角色：已开通推客或团长/区域代理（角色未过期、未冻结/封禁） */
function inviterEligible(inviter, now = Date.now()) {
  if (!inviter) return false;
  if (inviter.riskStatus === 'banned' || inviter.riskStatus === 'frozen') return false;
  if (inviter.opened) return true;
  if (inviter.role === 'leader' || inviter.role === 'region_agent') {
    return !inviter.roleExpireAt || Number(inviter.roleExpireAt) > now;
  }
  return false;
}

async function bindInviterTx(tx, invitee, inviter, { source = 'share_link', meta = {}, now = Date.now() } = {}) {
  if (!invitee || !inviter) return { ok: false, reason: 'INVALID' };
  if (invitee.id === inviter.id) return { ok: false, reason: 'SELF' };
  if (!inviterEligible(inviter, now)) return { ok: false, reason: 'NOT_PROMOTER' };
  if (inviter.riskStatus === 'banned' || inviter.riskStatus === 'frozen') return { ok: false, reason: 'INVITER_BLOCKED' };
  if (invitee.riskStatus === 'banned') return { ok: false, reason: 'USER_BLOCKED' };
  if (invitee.upstreamExempt || invitee.noUpstream || invitee.noInviter) return { ok: false, reason: 'UPSTREAM_EXEMPT' };
  // 先检查当前有效绑定，15 天内未下单的老绑定按过期处理
  const current = await getActiveInviteRelation(tx, invitee.id, now);
  if (current) {
    if (current.inviterId === inviter.id) {
      return { ok: true, already: true, inviterId: inviter.id, inviterInviteCode: inviter.inviteCode || '', expiresAt: relationExpiresAtOf(current), firstBoundAt: current.boundAt || current.createdAt };
    }
    return { ok: false, reason: 'ALREADY_BOUND', inviterId: current.inviterId };
  }
  // 清理该用户所有已过期但状态仍为 active 的旧关系
  const oldRels = (await tx.findBy('user_relations', 'inviteeId', invitee.id)).filter(r => r.status === 'active');
  for (const r of oldRels) {
    if (relationExpiresAtOf(r) <= now) {
      await tx.update('user_relations', r.id, { status: 'expired', expiredAt: now, expireReason: 'inactive_15d', expiresAt: relationExpiresAtOf(r), updatedAt: now }, { expectedVersion: r._v });
    }
  }
  // 互为下级 / 循环绑定检测：沿邀请人当前有效上级链向上回溯，若回到当前用户则拒绝
  let cursorId = inviter.id;
  let steps = 0;
  while (cursorId) {
    const rel = await getActiveInviteRelation(tx, cursorId, now);
    if (!rel) break;
    const upId = rel.inviterId;
    if (!upId) break;
    if (upId === invitee.id) return { ok: false, reason: cursorId === inviter.id ? 'MUTUAL' : 'CYCLE' };
    steps += 1;
    if (steps > 100) return { ok: false, reason: 'CYCLE' };
    cursorId = upId;
  }
  const boundAt = now;
  const expiresAt = now + INVITE_WINDOW_MS;
  const rel = await tx.insert('user_relations', newId('rel'), {
    inviterId: inviter.id, inviteeId: invitee.id, inviteCode: inviter.inviteCode || '',
    bindSource: source, boundAt, lastOrderAt: null, expiresAt, lockedUntil: expiresAt,
    inviteWindowDays: INVITE_WINDOW_DAYS, status: 'active', createdAt: now
  });
  await tx.update('users', invitee.id, {
    inviterId: inviter.id, inviterInviteCode: inviter.inviteCode || null,
    boundAt, bindSource: source, inviterExpiresAt: expiresAt, updatedAt: now
  });
  await audit(tx, { action: 'bind_invite', module: 'users', actor: { type: 'user', id: invitee.id, name: invitee.nickname, role: 'user' }, target: invitee.id, detail: { inviterId: inviter.id, inviteCode: inviter.inviteCode || '', bindSource: source, expiresAt }, ip: meta.ip, requestId: meta.requestId });
  return { ok: true, bound: true, inviterId: inviter.id, inviterInviteCode: inviter.inviteCode || '', boundAt, expiresAt, bindSource: source, relationId: rel.id };
}

/** 下单后刷新上级绑定有效期：15 天内有新订单则续期 15 天 */
async function touchInviteRelationOnOrder(storeOrTx, inviteeId, now = Date.now()) {
  const rel = await getActiveInviteRelation(storeOrTx, inviteeId, now);
  if (!rel) return null;
  const expiresAt = now + INVITE_WINDOW_MS;
  try {
    const fresh = await storeOrTx.get('user_relations', rel.id);
    if (fresh && fresh.status === 'active') {
      await storeOrTx.update('user_relations', rel.id, { lastOrderAt: now, expiresAt, lockedUntil: expiresAt, updatedAt: now }, { expectedVersion: fresh._v });
    }
    const invitee = await storeOrTx.get('users', inviteeId);
    if (invitee && invitee.inviterId === rel.inviterId) {
      await storeOrTx.update('users', inviteeId, { inviterExpiresAt: expiresAt, updatedAt: now }, { expectedVersion: invitee._v });
    }
  } catch (e) { /* 续期失败不影响下单 */ }
  return { inviterId: rel.inviterId, expiresAt };
}

/** 服务端内部自动绑定：点击分享链接/转链时把用户绑定为该推客的下级 */
async function autoBindByPromoter(ctx, user, promoterId, meta = {}, source = 'share_link') {
  if (!user || !promoterId || user.id === promoterId) return { ok: true, bound: false, reason: 'SELF' };
  const { store } = ctx;
  return store.transaction(async (tx) => {
    const invitee = await tx.get('users', user.id);
    const inviter = await tx.get('users', String(promoterId));
    if (!invitee || !inviter) return { ok: true, bound: false, reason: 'NOT_FOUND' };
    const r = await bindInviterTx(tx, invitee, inviter, { source, meta, now: Date.now() });
    if (!r.ok) return { ok: true, bound: false, reason: r.reason, inviterId: r.inviterId || null };
    return { ok: true, bound: !!r.bound, already: !!r.already, inviterId: r.inviterId, expiresAt: r.expiresAt, bindSource: source };
  });
}

async function promoterOverview(ctx, user) {
  const { store } = ctx;
  const nowMs = Date.now();
  const cfg = await getCommissionConfig(store);
  const levels = await getPromoterLevels(store);
  const beanAccount = await store.get('gold_bean_accounts', user.id);
  const orderMap = new Map();
  for (const o of [...(await store.findBy('orders', 'buyerId', user.id)), ...(await store.findBy('orders', 'sharerId', user.id))]) {
    if (o.status === 'credited') orderMap.set(o.id, o);
  }
  const orders = Array.from(orderMap.values());
  const shareOrders = orders.filter(o => o.sharerId === user.id && o.buyerId !== user.id);
  const relations = (await store.findBy('user_relations', 'inviterId', user.id)).filter(r => r.status === 'active' && relationExpiresAtOf(r) > nowMs);
  let validInvitees = 0;
  for (const r of relations) {
    const inviteeOrders = (await store.findBy('orders', 'buyerId', r.inviteeId)).filter(o => isFirstOrderStatus(o.status));
    if (inviteeOrders.length) validInvitees += 1;
  }
  const member = user.teamId ? (await store.findBy('team_members', 'userId', user.id)).filter(m => m.status === 'active')[0] : null;
  const leaderTeam = user.isLeader ? await store.get('teams', user.leaderTeamId) : null;
  const currentMonth = monthKey(nowMs);
  const monthOrders = orders.filter(o => monthKey(o.creditedAt || o.createdAt) === currentMonth);
  const shareIncomeBeans = shareOrders.reduce((s, o) => {
    const snap = o.commissionSnapshot;
    return s + (snap && snap.sharerId === user.id ? snap.sharerCommissionCents : 0);
  }, 0);
  return {
    role: user.role || 'normal',
    isEmployee: user.role === 'employee' || !!user.isEmployee,
    serviceCity: user.serviceCity || null,
    tierPlanKey: user.tierPlanKey || null,
    roleExpireAt: user.roleExpireAt || null,
    opened: !!user.opened,
    level: user.level,
    levelName: (levels.levels[user.level] || levels.levels[1]).name,
    beanAccount: user.opened ? {
      availableBeans: beanAccount ? beanAccount.availableBeans : 0,
      pendingBeans: beanAccount ? beanAccount.pendingBeans : 0,
      totalEarnedBeans: beanAccount ? beanAccount.totalEarnedBeans : 0,
      totalExchangedBeans: beanAccount ? beanAccount.totalExchangedBeans : 0,
      negativeBeans: beanAccount && beanAccount.availableBeans < 0 ? -beanAccount.availableBeans : 0
    } : null,
    shareOrdersCount: shareOrders.length,
    shareIncomeBeans,
    validOrders: orders.length,
    directInvitees: relations.length,
    note: '首次绑定后不可改绑；15天内未使用小程序下单将自动解绑，解绑后可重新绑定',
    validInvitees,
    inviteCode: user.inviteCode,
    team: member ? { teamId: member.teamId, joinedAt: member.joinedAt, lockUntil: member.lockUntil } : null,
    isLeader: !!user.isLeader,
    leaderStatus: user.leaderStatus || null,
    leaderTeam: leaderTeam ? { id: leaderTeam.id, name: leaderTeam.name, inviteCode: leaderTeam.inviteCode } : null,
    currentMonthOrders: monthOrders.length,
    levelsPreview: [1, 2, 3].map(lv => ({ level: lv, name: levels.levels[lv].name, minOrders: levels.levels[lv].minOrders, minBeans: levels.levels[lv].minBeans, minInvitees: levels.levels[lv].minInvitees || 0 })),
    // 仅说明展示口径，不对外披露佣金比例与平台佣金基数
    exampleRatioNote: '商品页会展示本单预计返现金额；不同商品、不同等级返现金额不同，实际以商品页展示与最终结算为准',
    internalConfigVersion: undefined
  };
}

async function openPromoter(ctx, user, input, meta = {}) {
  const { store } = ctx;
  if (input.agreed !== true) throw badRequest('请先同意《推客协议》');
  if (input.feePaid) throw badRequest('推客开通为 0 元，不得付费购买推广资格');
  const result = await store.transaction(async (tx) => {
    const fresh = await tx.get('users', user.id);
    if (fresh.riskStatus === 'frozen' || fresh.riskStatus === 'banned') throw forbidden('账号存在风控限制，暂无法开通');
    if (!fresh.realNameVerified) throw badRequest('请先完成实名认证');
    if (fresh.opened) return { opened: true, level: fresh.level, alreadyOpened: true };
    const updated = await tx.update('users', fresh.id, { opened: true, level: Math.max(1, fresh.level || 1), promoterActivatedAt: Date.now(), updatedAt: Date.now() });
    await tx.insert('agreement_records', newId('agr'), { userId: fresh.id, type: 'promoter_agreement', version: String(input.version || '1.8'), agreed: true, ip: meta.ip || null, createdAt: Date.now() });
    await tx.insert('gold_bean_accounts', fresh.id, { userId: fresh.id, availableBeans: 0, pendingBeans: 0, frozenBeans: 0, totalEarnedBeans: 0, totalExchangedBeans: 0, createdAt: Date.now() });
    await tx.insert('cash_accounts', fresh.id, { userId: fresh.id, availableCents: 0, frozenCents: 0, totalWithdrawnCents: 0, totalExchangedCents: 0, createdAt: Date.now() });
    await notify(tx, fresh.id, 'promoter_opened', '推客已开通', '已成功 0 元开通推客，当前 Lv1 初级推客');
    await audit(tx, { action: 'open_promoter', module: 'users', actor: { type: 'user', id: fresh.id, name: fresh.nickname, role: 'user' }, target: fresh.id, ip: meta.ip, requestId: meta.requestId });
    return { opened: true, level: updated.level };
  });
  // 推客开通成功后自动同步为微信支付分账接收方（失败只记录，不影响开通）
  if (result && result.opened && !result.alreadyOpened) {
    try { await require('./profitSharing').syncPromoterReceiverOnOpen(ctx, user.id, 'promoter_open'); } catch (e) { /* 后台记录同步失败原因 */ }
  }
  return result;
}

async function createPromoterLink(ctx, user, input, meta = {}) {
  const { store } = ctx;
  return store.transaction(async (tx) => {
    const fresh = await tx.get('users', user.id);
    if (!fresh.opened) throw forbidden('未开通推客不可生成推广链接');
    if (fresh.riskStatus === 'frozen' || fresh.riskStatus === 'banned') throw forbidden('账号存在风控限制，暂不可转链');
    const product = await tx.get('products', String(input.productId || ''));
    if (!product || product.status !== 'active' || isPublicChannelBlocked(product.channelKey)) throw notFound('商品不存在或已下架');
    const ch = await tx.get('channels', product.channelKey);
    if (!ch || ch.status !== 'connected') throw badRequest('该平台待接入，暂不支持转链');
    if (ch.guideOnly) throw badRequest('该场景仅导购，不支持转链归因');
    if (input.text) {
      const ins = await inspectText(tx, input.text);
      if (!ins.passed) throw badRequest('推广文案包含违规词：' + ins.hits.join('、'));
    }
    const slotId = `slot_${fresh.id}`;
    let slot = await tx.get('promotion_slots', slotId);
    if (!slot) slot = await tx.insert('promotion_slots', slotId, { channelKey: product.channelKey, name: `${fresh.nickname}的推广位`, ownerType: 'promoter', ownerId: fresh.id, param: `p_${fresh.id.slice(-8)}`, status: 'active', createdAt: Date.now() });
    const clickToken = crypto.randomBytes(12).toString('hex');
    await tx.insert('click_logs', clickToken, {
      clickToken, userId: fresh.id, promoterId: fresh.id, slotId: slot.id, channelKey: product.channelKey,
      productId: product.id, activityId: input.activityId || null, createdAt: Date.now(), ip: meta.ip || null, deviceId: meta.deviceId || null
    });
    return {
      productId: product.id,
      platform: product.platform,
      // H5 哈希路由（#/product/:id?ct=...）与微信小程序原生页面路径分别返回，避免两端混用
      linkPath: `/product/${encodeURIComponent(product.id)}?ct=${clickToken}`,
      miniPath: `/pages/product/product?id=${encodeURIComponent(product.id)}&ct=${clickToken}`,
      clickToken,
      wxCodePlaceholder: `promoter_${fresh.id.slice(-6)}_${product.id}`,
      shareText: `${product.title} 券后 ¥${yuan(product.priceCents)}，点击查看`,
      note: '分享成交以最终结算为准；淘宝在微信内需用户主动复制淘口令'
    };
  });
}

async function createClick(ctx, user, input, meta = {}) {
  const { store } = ctx;
  return store.transaction(async (tx) => {
    const product = await tx.get('products', String(input.productId || ''));
    if (!product || product.status !== 'active' || isPublicChannelBlocked(product.channelKey)) throw notFound('商品不存在');
    const clickChannelKey = String(input.channelKey || product.channelKey || '').trim();
    if (isPublicChannelBlocked(clickChannelKey)) throw notFound('商品不存在');
    const ch = await tx.get('channels', clickChannelKey);
    if (!ch) throw badRequest('该平台待接入，暂不可下单');
    let promoterId = null;
    let slotId = 'slot_platform';
    if (input.promoterId) {
      const promoter = await tx.get('users', String(input.promoterId));
      // 未开通或已封禁的推客不参与推广归因（团长/区域代理视为已开通）
      if (promoter && inviterEligible(promoter) && promoter.riskStatus !== 'banned') {
        promoterId = promoter.id;
        slotId = `slot_${promoter.id}`;
        const slot = await tx.get('promotion_slots', slotId);
        if (!slot) await tx.insert('promotion_slots', slotId, { channelKey: product.channelKey, name: `${promoter.nickname}的推广位`, ownerType: 'promoter', ownerId: promoter.id, param: `p_${promoter.id.slice(-8)}`, status: 'active', createdAt: Date.now() });
      }
    } else if (input.clickToken) {
      const existing = await tx.get('click_logs', String(input.clickToken));
      if (existing && existing.promoterId) { promoterId = existing.promoterId; slotId = existing.slotId; }
    }
    if (!input.promoterId && !input.clickToken) {
      const platformSlot = await tx.get('promotion_slots', 'slot_platform');
      if (!platformSlot) await tx.insert('promotion_slots', 'slot_platform', { channelKey: null, name: '平台公共位', ownerType: 'platform', ownerId: null, param: 'platform', status: 'active', createdAt: Date.now() });
    }
    const clickToken = crypto.randomBytes(12).toString('hex');
    await tx.insert('click_logs', clickToken, {
      // sid 与 clickToken 相同：美团等按 sid 回传订单的平台可直接据此归因到本次点击
      clickToken, sid: clickToken, userId: user.id, promoterId, slotId, channelKey: clickChannelKey,
      platform: String(input.platform || '').trim() || null,
      productId: product.id, activityId: input.activityId || null, createdAt: Date.now(), ip: meta.ip || null, deviceId: meta.deviceId || null
    });
    // 点击推客分享链接（ct）进入并转链时，自动把当前用户绑定为该推客下级；已绑定/互为下级则跳过
    if (promoterId && promoterId !== user.id) {
      try {
        const invitee = await tx.get('users', user.id);
        const inviter = await tx.get('users', promoterId);
        if (invitee && inviter) {
          await bindInviterTx(tx, invitee, inviter, { source: input.activityId ? 'share_activity' : 'share_product', meta, now: Date.now() });
        }
      } catch (e) { /* 自动绑定失败不影响正常转链 */ }
    }
    const channelsMod = require('../domain/channels');
    const def = channelsMod.findChannelDef(clickChannelKey) || { type: product.channelType, shortName: product.platform };
    return {
      clickToken,
      productId: product.id,
      platform: def ? channelsMod.displayPlatform(def, product.platform) : '合作平台',
      pending: false,
      expiresAt: Date.now() + 15 * 60 * 1000
    };
  });
}

async function bindInvite(ctx, user, input, meta = {}) {
  const { store } = ctx;
  const code = String(input.inviteCode || '').trim().toUpperCase();
  if (!code) throw badRequest('邀请码不能为空');
  return store.transaction(async (tx) => {
    const fresh = await tx.get('users', user.id);
    if (!fresh) throw notFound('用户不存在');
    const inviter = (await tx.findBy('users', 'inviteCode', code))[0];
    if (!inviter) throw notFound('邀请码无效');
    if (inviter.id === fresh.id) throw badRequest('不能绑定自己的邀请码');
    const existing = await getActiveInviteRelation(tx, fresh.id, Date.now());
    const historical = await tx.findBy('user_relations', 'inviteeId', fresh.id);
    if ((existing && existing.inviterId !== inviter.id) || (!existing && historical.length && historical[0].inviterId !== inviter.id)) throw conflict('已绑定其他邀请人，期间不可改绑');
    // 绑定来源：优先取前端显式传入，缺省按邀请码绑定记录
    const bindSource = String(input.bindSource || input.source || 'invite_code').trim().slice(0, 30) || 'invite_code';
    const res = await bindInviterTx(tx, fresh, inviter, { source: bindSource, meta, now: Date.now() });
    if (!res.ok) {
      if (res.reason === 'ALREADY_BOUND') throw conflict('15天内已绑定其他邀请人，期间下单前不可改绑');
      if (res.reason === 'MUTUAL' || res.reason === 'CYCLE') throw badRequest('两个账号不能互为下级');
      if (res.reason === 'NOT_PROMOTER') throw badRequest('该邀请人尚未开通推客，暂不可绑定');
      if (res.reason === 'INVITER_BLOCKED') throw forbidden('该邀请人当前不可绑定');
      if (res.reason === 'SELF') throw badRequest('不能绑定自己的邀请码');
      throw badRequest('邀请关系绑定失败，请稍后再试');
    }
    if (res.already) {
      return { ok: true, alreadyBound: true, inviterId: res.inviterId, inviteCode: res.inviterInviteCode || code, boundAt: res.firstBoundAt, expiresAt: res.expiresAt, bindSource, note: '已绑定该邀请人' };
    }
    return { ok: true, inviterId: res.inviterId, inviteCode: res.inviterInviteCode || code, boundAt: res.boundAt, expiresAt: res.expiresAt, bindSource, note: '首次绑定后不可改绑；15天内未使用小程序下单将自动解绑，解绑后可重新绑定' };
  });
}

/** 点击推客分享的商品/活动链接时自动绑定上下级（已绑定或互为下级则跳过，不打断正常访问） */
async function bindByShareClick(ctx, user, input = {}, meta = {}) {
  const token = String(input.clickToken || input.ct || '').trim();
  if (!token) throw badRequest('缺少分享标识');
  const { store } = ctx;
  return store.transaction(async (tx) => {
    const ref = await tx.get('click_logs', token);
    if (!ref || !ref.promoterId) return { ok: true, bound: false, reason: 'NO_PROMOTER' };
    const invitee = await tx.get('users', user.id);
    const inviter = await tx.get('users', String(ref.promoterId));
    if (!invitee || !inviter) return { ok: true, bound: false, reason: 'NOT_FOUND' };
    const source = String(input.source || (ref.activityId ? 'share_activity' : 'share_product')).trim().slice(0, 30) || 'share_link';
    const res = await bindInviterTx(tx, invitee, inviter, { source, meta, now: Date.now() });
    if (!res.ok) {
      if (res.reason === 'MUTUAL' || res.reason === 'CYCLE') return { ok: true, bound: false, reason: 'MUTUAL', note: '两个账号不能互为下级' };
      return { ok: true, bound: false, reason: res.reason, inviterId: res.inviterId || null };
    }
    return { ok: true, bound: !!res.bound, already: !!res.already, inviterId: res.inviterId, expiresAt: res.expiresAt, bindSource: source };
  });
}

async function leaderApplyProgress(ctx, user, includeInternal = false) {
  const { store } = ctx;
  const nowMs = Date.now();
  const since = nowMs - 30 * 86400000;
  const orders = (await store.findBy('orders', 'buyerId', user.id)).filter(o => o.status === 'credited' && (o.creditedAt || o.createdAt) >= since);
  const netCCents = orders.reduce((s, o) => s + (o.netCCents || 0), 0);
  const cfg = await getCommissionConfig(store);
  const checks = {
    realName: !!user.realNameVerified,
    level3: (user.level || 1) >= 3,
    opened: !!user.opened,
    noRisk: user.riskStatus === 'normal',
    orders: orders.length >= cfg.applyMinOrders30d,
    netCommission: netCCents >= cfg.applyMinNetCCents30d
  };
  const out = {
    eligible: checks.realName && checks.level3 && checks.opened && checks.noRisk && (checks.orders || checks.netCommission),
    checks,
    orders30d: orders.length,
    ordersThreshold: cfg.applyMinOrders30d,
    note: '团长不支持自助开通，须联系平台客服，由平台核实后人工开通；具体考核标准以客服说明为准'
  };
  // 平台佣金总额仅内部使用（管理员审核/存档），不下发给用户端
  if (includeInternal) out.income30dCents = netCCents;
  return out;
}

async function registerLeaderContact(ctx, user, input, meta = {}) {
  const { store } = ctx;
  return store.transaction(async (tx) => {
    const progress = await leaderApplyProgress({ store: tx }, user, true);
    if (!user.opened) throw forbidden('请先 0 元开通推客');
    const income30dCents = progress.income30dCents || 0;
    delete progress.income30dCents;
    const doc = await tx.insert('leader_applies', newId('lap'), {
      userId: user.id, teamName: String(input.teamName || `${user.nickname}的团队`).slice(0, 40),
      status: 'contacted', note: '用户已在团长入驻页联系平台客服', eligibleSnapshot: progress.eligible,
      orders30d: progress.orders30d, income30dCents, createdAt: Date.now()
    });
    await notify(tx, user.id, 'leader_apply_contacted', '团长入驻登记', '已登记，平台客服将联系您核实条件并说明入驻要求');
    await audit(tx, { action: 'leader_contact', module: 'users', actor: { type: 'user', id: user.id, name: user.nickname, role: 'user' }, target: user.id, ip: meta.ip, requestId: meta.requestId });
    return { registered: true, applyId: doc.id, progress };
  });
}

async function adminLeaderAction(ctx, actor, userId, input, meta = {}) {
  const { store } = ctx;
  const action = input.action;
  if (!['approve', 'reject', 'freeze', 'unfreeze', 'cancel'].includes(action)) throw badRequest('操作不合法');
  const reason = String(input.reason || '').trim();
  if (!reason) throw badRequest('必须填写原因');
  return store.transaction(async (tx) => {
    const review = await verifyDualReview(tx, actor, input, `leader_${action}`, userId);
    const reviewerId = review.reviewer.id;
    const user = await tx.get('users', userId);
    if (!user) throw notFound('用户不存在');
    const nowMs = Date.now();
    if (action === 'approve') {
      if (user.isLeader && user.leaderStatus === 'active') throw conflict('已是团长');
      if (!input.override) {
        const p = await leaderApplyProgress({ store: tx }, user);
        if (!p.eligible) throw badRequest('不满足团长开通条件，如需豁免请填写 override 与原因走双人复核');
      } else if (reason.length < 4) {
        throw badRequest('豁免开通必须详细填写原因');
      }
      if (!user.realNameVerified || !user.opened) throw badRequest('需已实名并已开通推客');
      if (input.agreementConfirmed === false) throw badRequest('需确认团长已同意《推客团长协议》');
      const teamId = user.leaderTeamId && await tx.get('teams', user.leaderTeamId) ? user.leaderTeamId : newId('team');
      const teamName = String(input.teamName || `${user.nickname}的团队`).slice(0, 40);
      const inviteCode = crypto.randomBytes(5).toString('hex').toUpperCase();
      const existingTeam = await tx.get('teams', teamId);
      if (existingTeam) await tx.update('teams', teamId, { leaderId: user.id, name: teamName, status: 'active', inviteCode, inviteExpiresAt: nowMs + 30 * 86400000, updatedAt: nowMs });
      else await tx.insert('teams', teamId, { leaderId: user.id, name: teamName, status: 'active', inviteCode, inviteExpiresAt: nowMs + 30 * 86400000, createdAt: nowMs });
      await tx.update('users', user.id, {
        isLeader: true, leaderStatus: 'active', leaderTeamId: teamId, teamId,
        leaderApprovedAt: nowMs, protectedMonth: monthKey(nowMs), leaderConsecutiveMissed: 0, updatedAt: nowMs
      });
      const applies = (await tx.findBy('leader_applies', 'userId', user.id)).filter(a => a.status === 'contacted');
      for (const a of applies) await tx.update('leader_applies', a.id, { status: 'approved', reviewedBy: actor.id, reviewerId, reason, reviewedAt: nowMs });
      await tx.insert('agreement_records', newId('agr'), { userId: user.id, type: 'leader_agreement', version: String(input.agreementVersion || '1.8'), agreed: true, recordedBy: actor.id, createdAt: nowMs });
      await notify(tx, user.id, 'leader_approved', '团长已开通', '您已成为推客团长，可进入团长中心管理团队');
      await audit(tx, { action: 'leader_approve', module: 'users', actor, target: user.id, detail: { reviewerId, reason, override: !!input.override, teamId }, ip: meta.ip, requestId: meta.requestId });
      return { ok: true, teamId, status: 'active' };
    }
    if (action === 'reject') {
      const applies = (await tx.findBy('leader_applies', 'userId', user.id)).filter(a => a.status === 'contacted');
      for (const a of applies) await tx.update('leader_applies', a.id, { status: 'rejected', reviewedBy: actor.id, reviewerId, reason, reviewedAt: nowMs });
      await audit(tx, { action: 'leader_reject', module: 'users', actor, target: user.id, detail: { reviewerId, reason }, ip: meta.ip, requestId: meta.requestId });
      return { ok: true, status: 'rejected' };
    }
    if (!user.isLeader) throw conflict('该用户不是团长');
    if (action === 'freeze') {
      await tx.update('users', user.id, { leaderStatus: 'frozen', updatedAt: nowMs });
      await audit(tx, { action: 'leader_freeze', module: 'users', actor, target: user.id, detail: { reviewerId, reason }, ip: meta.ip, requestId: meta.requestId });
      return { ok: true, status: 'frozen' };
    }
    if (action === 'unfreeze') {
      if (user.leaderStatus !== 'frozen') throw conflict('团长未被冻结');
      await tx.update('users', user.id, { leaderStatus: 'active', updatedAt: nowMs });
      await audit(tx, { action: 'leader_unfreeze', module: 'users', actor, target: user.id, detail: { reviewerId, reason }, ip: meta.ip, requestId: meta.requestId });
      return { ok: true, status: 'active' };
    }
    if (action === 'cancel') {
      await tx.update('users', user.id, { isLeader: false, leaderStatus: 'revoked', leaderTeamId: null, teamId: null, leaderConsecutiveMissed: 0, updatedAt: nowMs });
      if (user.leaderTeamId) {
        const team = await tx.get('teams', user.leaderTeamId);
        if (team) {
          await tx.update('teams', team.id, { status: 'closed', closedAt: nowMs, closedBy: actor.id });
          const members = (await tx.findBy('team_members', 'teamId', team.id)).filter(m => m.status === 'active');
          for (const m of members) {
            await tx.update('team_members', m.id, { status: 'released', leftAt: nowMs, releaseReason: 'leader_cancelled' });
            await tx.update('users', m.userId, { teamId: null });
            await notify(tx, m.userId, 'team_released', '团队关系已解除', '团长资格已取消，您可选择加入其他团队或保持普通推客身份');
          }
        }
      }
      await notify(tx, user.id, 'leader_cancelled', '团长资格已取消', `原因：${reason}`);
      await audit(tx, { action: 'leader_cancel', module: 'users', actor, target: user.id, detail: { reviewerId, reason }, ip: meta.ip, requestId: meta.requestId });
      return { ok: true, status: 'revoked' };
    }
    throw badRequest('操作不合法');
  });
}

function teamSettingsOf(team) {
  if (!team) return { name: '', description: '', notice: '', allowMemberInvite: false, showLeaderboard: true };
  return {
    name: team.name || '我的团队',
    description: team.description || '',
    notice: team.notice || '',
    allowMemberInvite: team.allowMemberInvite === true,
    showLeaderboard: team.showLeaderboard !== false
  };
}

/** 通过邀请码找团队：团长邀请码始终有效；团员邀请码仅在团长开放“团员邀请”时有效 */
async function findTeamByInviteCode(storeOrTx, rawCode) {
  const code = String(rawCode || '').trim().toUpperCase();
  if (!code) return { team: null, via: null };
  const byLeader = (await storeOrTx.findBy('teams', 'inviteCode', code)).filter(t => t.status === 'active');
  if (byLeader.length) return { team: byLeader[0], via: 'leader' };
  const byMember = (await storeOrTx.findBy('teams', 'memberInviteCode', code)).filter(t => t.status === 'active');
  if (byMember.length) {
    const team = byMember[0];
    if (team.allowMemberInvite !== true) return { team: null, via: 'member_disabled' };
    return { team, via: 'member' };
  }
  return { team: null, via: null };
}

/** 团长修改团队设置：团队名称、简介、公告、是否允许团员邀请、是否展示团队排行榜 */
async function updateLeaderTeam(ctx, user, input = {}, meta = {}) {
  const { store } = ctx;
  return store.transaction(async (tx) => {
    const fresh = await tx.get('users', user.id);
    if (!fresh.isLeader || fresh.leaderStatus !== 'active') throw forbidden('仅有效团长可管理团队');
    const team = await tx.get('teams', fresh.leaderTeamId);
    if (!team || team.status !== 'active') throw notFound('团队不存在');
    const clean = (v, max) => String(v == null ? '' : v).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f<>]/g, '').trim().slice(0, max);
    const name = clean(input.name != null ? input.name : (team.name || ''), 20);
    if (name.length < 2) throw badRequest('团队名称需为 2-20 个字');
    const description = input.description !== undefined ? clean(input.description, 100) : String(team.description || '');
    const notice = input.notice !== undefined ? clean(input.notice, 200) : String(team.notice || '');
    const allowMemberInvite = input.allowMemberInvite !== undefined ? !!input.allowMemberInvite : team.allowMemberInvite === true;
    const showLeaderboard = input.showLeaderboard !== undefined ? !!input.showLeaderboard : team.showLeaderboard !== false;
    const nowMs = Date.now();
    const patch = { name, description, notice, allowMemberInvite, showLeaderboard, updatedAt: nowMs };
    await tx.update('teams', team.id, patch, { expectedVersion: team._v });
    await audit(tx, { action: 'leader_update_team', module: 'users', actor: { type: 'user', id: fresh.id, name: fresh.nickname, role: 'leader' }, target: team.id, detail: { name, allowMemberInvite, showLeaderboard }, ip: meta.ip, requestId: meta.requestId });
    return { ok: true, teamId: team.id, teamSettings: { ...patch } };
  });
}

/** 团员生成团队邀请：需团长在团队设置中开启“允许团员邀请他人入团” */
async function memberGenerateInvite(ctx, user, meta = {}) {
  const { store } = ctx;
  return store.transaction(async (tx) => {
    const fresh = await tx.get('users', user.id);
    if (!fresh) throw notFound('用户不存在');
    const member = (await tx.findBy('team_members', 'userId', fresh.id))
      .filter(m => m.status === 'active' && m.role !== 'leader' && m.teamId)[0];
    if (!member) throw forbidden('仅团队成员可生成邀请');
    const team = await tx.get('teams', member.teamId);
    if (!team || team.status !== 'active') throw notFound('团队不存在');
    if (team.allowMemberInvite !== true) throw forbidden('团长暂未开放团员邀请，请联系团长');
    const inviteCode = team.memberInviteCode || crypto.randomBytes(5).toString('hex').toUpperCase();
    await tx.update('teams', team.id, { memberInviteCode: inviteCode, updatedAt: Date.now() }, { expectedVersion: team._v });
    return {
      teamId: team.id, teamName: team.name, inviteCode, invitedBy: 'member',
      sharePath: `/join-confirm/${encodeURIComponent(inviteCode)}`,
      miniPath: `/pages/team-join/team-join?code=${encodeURIComponent(inviteCode)}`,
      note: '将邀请发送给好友，好友打开后点击同意即可加入团队；加入后与团长的绑定关系长期有效'
    };
  });
}

async function leaderGenerateInvite(ctx, user, meta = {}) {
  const { store } = ctx;
  return store.transaction(async (tx) => {
    const fresh = await tx.get('users', user.id);
    if (!fresh.isLeader || fresh.leaderStatus !== 'active') throw forbidden('仅有效团长可生成团队邀请');
    const team = await tx.get('teams', fresh.leaderTeamId);
    if (!team || team.status !== 'active') throw notFound('团队不存在');
    const inviteCode = team.inviteCode || crypto.randomBytes(5).toString('hex').toUpperCase();
    // 邀请链接长期有效（团队关闭或团长取消时失效），不因一段时间未下单重置
    await tx.update('teams', team.id, { inviteCode, inviteExpiresAt: 0, updatedAt: Date.now() });
    return {
      teamId: team.id, teamName: team.name, inviteCode, invitedBy: 'leader',
      sharePath: `/join-confirm/${encodeURIComponent(inviteCode)}`,
      miniPath: `/pages/team-join/team-join?code=${encodeURIComponent(inviteCode)}`,
      note: '将邀请发送给好友，好友打开后点击同意即可加入团队；加入后与团长的绑定关系长期有效'
    };
  });
}

async function getTeamCard(ctx, code) {
  const { store } = ctx;
  const { team, via } = await findTeamByInviteCode(store, code);
  if (!team) {
    if (via === 'member_disabled') throw forbidden('该团队暂未开放团员邀请');
    throw notFound('团队邀请无效或已失效');
  }
  const leader = await store.get('users', team.leaderId);
  return {
    teamId: team.id,
    teamName: team.name,
    leaderNickname: leader ? maskNickname(leader.nickname) : '团长',
    teamDescription: team.description || '',
    invitedBy: via || 'leader',
    benefits: ['团内分享佣金更有优势', '自购返现规则入团不变', '入团不收费', '加入后与团长绑定长期有效，不因一段时间未下单解除'],
    rules: { lockDays: 30, exitCooldownDays: 30, oneTeamOnly: true },
    agreementNote: '需勾选「我已阅读并同意《团规》与信息授权」后确认加入',
    noLeaderRewardShown: true
  };
}

async function joinTeam(ctx, user, input, meta = {}) {
  const { store } = ctx;
  if (input.agreed !== true) throw badRequest('请先勾选同意《团规》与信息授权');
  const cfg = await getCommissionConfig(store);
  const code = String(input.inviteCode || '').trim().toUpperCase();
  return store.transaction(async (tx) => {
    const fresh = await tx.get('users', user.id);
    if (fresh.upstreamExempt || fresh.noUpstream || fresh.teamJoinBlocked) throw forbidden('该账号不参与任何团队归属');
    if (!fresh.opened) throw badRequest('请先 0 元开通推客后再确认入团');
    if (!fresh.realNameVerified) throw badRequest('请先完成实名认证');
    if (fresh.riskStatus !== 'normal') throw forbidden('账号存在风控限制，暂不可入团');
    const { team, via } = await findTeamByInviteCode(tx, code);
    if (!team) {
      if (via === 'member_disabled') throw forbidden('该团队暂未开放团员邀请');
      throw notFound('团队邀请无效或已失效');
    }
    if (fresh.isLeader) throw conflict('团长不可加入其他团队');
    if (team.leaderId === fresh.id) throw badRequest('不可加入自己的团队');
    const nowMs = Date.now();
    const activeMember = (await tx.findBy('team_members', 'userId', fresh.id)).filter(m => m.status === 'active')[0];
    if (activeMember) {
      if (activeMember.teamId === team.id) throw conflict('已在该团队中');
      if (activeMember.lockUntil && activeMember.lockUntil > nowMs) throw conflict('团关系锁定期内不可更换团队');
      await tx.update('team_members', activeMember.id, { status: 'left', leftAt: nowMs });
    }
    const cooldownMs = (cfg.teamExitCooldownDays || 30) * 86400000;
    const recentLeft = (await tx.findBy('team_members', 'userId', fresh.id)).filter(m => ['left', 'released', 'removed'].includes(m.status) && m.leftAt && m.leftAt + cooldownMs > nowMs)[0];
    if (recentLeft && recentLeft.teamId !== team.id) throw conflict('退出 / 被移出团队 30 天内不可加入新团队');
    if (recentLeft && recentLeft.teamId === team.id) throw conflict('退出 / 被移出团队 30 天内不可重新加入');
    const lockDays = cfg.teamLockDays || 30;
    const member = await tx.insert('team_members', newId('tm'), {
      teamId: team.id, leaderId: team.leaderId, userId: fresh.id, status: 'active',
      joinedAt: nowMs, lockUntil: nowMs + lockDays * 86400000, agreementVersion: String(input.agreementVersion || '1.8'),
      ip: meta.ip || null, deviceId: meta.deviceId || null
    });
    await tx.update('users', fresh.id, { teamId: team.id, updatedAt: nowMs });
    await tx.insert('agreement_records', newId('agr'), { userId: fresh.id, type: 'team_agreement', version: String(input.agreementVersion || '1.8'), agreed: true, ip: meta.ip || null, createdAt: nowMs });
    await notify(tx, team.leaderId, 'team_member_joined', '新团员加入', '有新的团员确认加入您的团队');
    await notify(tx, fresh.id, 'team_joined', '已加入团队', `已加入 ${team.name}，团内分享佣金按团内权益执行，自购返现规则不变；与团长的绑定关系长期有效，不因一段时间未下单解除`);
    await audit(tx, { action: 'join_team', module: 'users', actor: { type: 'user', id: fresh.id, name: fresh.nickname, role: 'user' }, target: fresh.id, detail: { teamId: team.id }, ip: meta.ip, requestId: meta.requestId });
    return { ok: true, teamId: team.id, teamName: team.name, joinedAt: member.joinedAt, lockUntil: member.lockUntil };
  });
}

async function leaveTeam(ctx, user, meta = {}) {
  const { store } = ctx;
  return store.transaction(async (tx) => {
    const fresh = await tx.get('users', user.id);
    if (fresh.isLeader) throw badRequest('团长请通过客服或后台处理团队退出 / 转让');
    const member = (await tx.findBy('team_members', 'userId', fresh.id)).filter(m => m.status === 'active')[0];
    if (!member) throw notFound('当前未加入任何团队');
    const nowMs = Date.now();
    await tx.update('team_members', member.id, { status: 'left', leftAt: nowMs });
    await tx.update('users', fresh.id, { teamId: null, updatedAt: nowMs });
    await notify(tx, member.leaderId, 'team_member_left', '团员退出', '有团员退出了团队');
    await audit(tx, { action: 'leave_team', module: 'users', actor: { type: 'user', id: fresh.id, name: fresh.nickname, role: 'user' }, target: fresh.id, detail: { teamId: member.teamId }, ip: meta.ip, requestId: meta.requestId });
    return { ok: true, note: '退出后 30 天内不可加入新团队' };
  });
}

async function leaderCenter(ctx, user) {
  const { store } = ctx;
  const fresh = await store.get('users', user.id);
  if (!fresh.isLeader) throw forbidden('仅团长可访问团长中心');
  const cfg = await getCommissionConfig(store);
  const team = fresh.leaderTeamId ? await store.get('teams', fresh.leaderTeamId) : null;
  if (!team) throw notFound('团队不存在');
  // 仅统计实际团员，不把团长自身的 team_members 记录混入团员列表 / 人数
  const members = (await store.findBy('team_members', 'teamId', team.id))
    .filter(m => m.status === 'active' && m.role !== 'leader' && m.userId !== fresh.id);
  const teamOrders = await store.findBy('orders', 'teamId', team.id);
  const teamMemberFlows = await Promise.all(members.map(m => store.findBy('profit_flows', 'userId', m.userId)));
  const memberViews = [];
  const nowMs = Date.now();
  let teamDownlineCount = 0;
  for (let i = 0; i < members.length; i += 1) {
    const m = members[i];
    const u = await store.get('users', m.userId);
    if (!u) continue;
    const orders = teamOrders.filter(o => (o.buyerId === m.userId || o.sharerId === m.userId) && (o.status === 'credited' || o.status === 'pending_review'));
    const commissionBeans = teamMemberFlows[i]
      .filter(f => (f.type === 'buyer_self' || f.type === 'share') && f.teamId === team.id)
      .reduce((sum, f) => sum + (f.amountCents || 0), 0);
    // 团员下级：团员通过专属链接 / 邀请码直接邀请的好友（仅脱敏展示昵称、等级、是否有效）
    const downRels = (await store.findBy('user_relations', 'inviterId', m.userId)).filter(r => r.status === 'active' && relationExpiresAtOf(r) > nowMs);
    const downlines = [];
    for (const rel of downRels.slice(0, 30)) {
      const du = await store.get('users', rel.inviteeId).catch(() => null);
      if (!du) continue;
      const exp = Number(rel.expiresAt) || ((Number(rel.lastOrderAt) || Number(rel.boundAt) || Number(rel.createdAt) || 0) + INVITE_WINDOW_MS);
      downlines.push({
        nickname: maskNickname(du.nickname || '好友'),
        level: Number(du.level) || 1,
        valid: exp > nowMs,
        boundAt: rel.boundAt || rel.createdAt || null
      });
    }
    teamDownlineCount += downRels.length;
    memberViews.push({
      ...publicTeamMember(m, u), orders: orders.length, commissionBeans, commissionYuan: yuan(commissionBeans),
      downlineCount: downRels.length, downlines
    });
  }
  const mk = monthKey(nowMs);
  const { start, end } = monthRangeMs(mk);
  const monthTeamOrders = teamOrders.filter(o => o.status === 'credited' && (o.creditedAt || 0) >= start && (o.creditedAt || 0) < end);
  const teamNetC = monthTeamOrders.reduce((s, o) => s + (o.netCCents || 0), 0);
  const allAwardFlows = (await store.findBy('profit_flows', 'userId', fresh.id)).filter(f => f.type === 'leader_award');
  const awardFlows = allAwardFlows.slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 50);
  const settledAwardBeans = allAwardFlows.filter(f => f.status === 'settled').reduce((s, f) => s + (f.beans || 0), 0);
  const reviews = (await store.findBy('leader_monthly_reviews', 'leaderId', fresh.id)).sort((a, b) => String(b.month).localeCompare(String(a.month)));
  const qualifiedNow = await computeLeaderQualifiedAt(store, fresh, nowMs);
  const status = fresh.leaderStatus === 'active' ? (qualifiedNow ? (fresh.protectedMonth === mk ? 'protected' : 'qualified') : 'pending_review') : fresh.leaderStatus;
  return {
    leader: { isLeader: true, status, teamId: team.id, teamName: team.name, inviteCode: team.inviteCode, protectedMonth: fresh.protectedMonth || null },
    teamSettings: teamSettingsOf(team),
    monthlyProgress: {
      month: mk,
      teamOrders: monthTeamOrders.length,
      ordersThreshold: cfg.monthlyMinOrders,
      // 平台佣金总额（teamNetC）仅内部考核使用，不返回给团长端
      qualified: monthTeamOrders.length >= cfg.monthlyMinOrders || teamNetC >= cfg.monthlyMinNetCCents
    },
    teamMembers: memberViews,
    teamDownlineCount,
    awardSummary: {
      totalBeans: allAwardFlows.reduce((s, f) => s + (f.beans || 0), 0),
      settledBeans: settledAwardBeans,
      pendingBeans: Math.max(0, allAwardFlows.reduce((s, f) => s + (f.beans || 0), 0) - settledAwardBeans)
    },
    awardFlows: awardFlows.map(f => ({ id: f.id, orderId: f.orderId, amountYuan: yuan(f.amountCents), beans: f.beans, status: f.status, createdAt: f.createdAt })),
    reviews: reviews.map(r => ({ month: r.month, teamOrders: r.teamOrders, qualified: r.qualified, protected: r.protected, result: r.result, createdAt: r.createdAt })),
    // 团长数据可见边界显式下发：仅本团队脱敏汇总与本人团长奖励；看不到团员订单明细/隐私/平台佣金/上游渠道
    visibility: {
      scope: 'own_team_only',
      orderInfo: '仅展示本团队成员的脱敏昵称、等级、有效订单数、团员佣金合计与下级数量；不展示团员个人订单明细、下单商品/金额明细、手机号、实名信息',
      profitInfo: '仅展示团长本人的团长管理奖与考核进度；不展示平台佣金、渠道抽佣、其他角色分润明细',
      upstreamInfo: '上游渠道订单与渠道账号数据仅平台授权管理端可见，团长无上游账号权限、不可查看或操作上游渠道订单',
      teamBoundary: '仅可查看自己担任团长的团队成员；无法查看其他团队、其他团长及普通用户订单'
    },
    rules: { awardRateNote: '团长奖励按达标团内订单计发，具体金额以最终结算为准', exitNote: '退出 / 转让团队请联系平台客服' }
  };
}

async function leaderRemoveMember(ctx, user, memberUserId, input, meta = {}) {
  const { store } = ctx;
  const reason = String(input.reason || '').trim();
  if (!reason) throw badRequest('移除团员必须填写原因');
  return store.transaction(async (tx) => {
    const leader = await tx.get('users', user.id);
    if (!leader.isLeader || leader.leaderStatus !== 'active') throw forbidden('仅有效团长可管理团员');
    const team = await tx.get('teams', leader.leaderTeamId);
    if (!team || team.status !== 'active') throw notFound('团队不存在');
    if (!memberUserId || memberUserId === leader.id) throw badRequest('不可移除团长本人');
    const targetUser = await tx.get('users', memberUserId).catch(() => null);
    const member = (await tx.findBy('team_members', 'teamId', team.id))
      .filter(m => m.userId === memberUserId && m.status === 'active' && m.role !== 'leader')[0];
    if (!member) throw notFound('团员不存在或已退出');
    const nowMs = Date.now();
    const cooldownDays = 30;
    await tx.update('team_members', member.id, { status: 'removed', leftAt: nowMs, removedBy: leader.id, removeReason: reason.slice(0, 200) });
    await tx.update('users', memberUserId, { teamId: null, updatedAt: nowMs });
    await notify(tx, memberUserId, 'team_removed', '已被移出团队', `您已被移出团队，原因：${reason}。如有异议可通过客服工单申诉，${cooldownDays} 天内不可加入新团队`);
    await audit(tx, { action: 'leader_remove_member', module: 'users', actor: { type: 'user', id: leader.id, name: leader.nickname, role: 'leader' }, target: memberUserId, detail: { teamId: team.id, reason, cooldownDays }, ip: meta.ip, requestId: meta.requestId });
    return {
      ok: true, removed: true, memberUserId, memberNickname: targetUser ? maskNickname(targetUser.nickname || '团员') : '团员',
      cooldownDays, note: `已移除并通知团员；团员 ${cooldownDays} 天内不可加入新团队，可通过客服工单申诉`
    };
  });
}

async function currentTeam(ctx, user) {
  const { store } = ctx;
  const fresh = await store.get('users', user.id);
  const nowMs = Date.now();
  const leaderActive = !!(fresh.isLeader && fresh.leaderStatus === 'active' && fresh.leaderTeamId && !(fresh.roleExpireAt && Number(fresh.roleExpireAt) <= nowMs));
  if (leaderActive) {
    const team = await store.get('teams', fresh.leaderTeamId);
    if (team && team.status === 'active') return { role: 'leader', teamId: team.id, teamName: team.name, leaderNickname: require('../util').maskNickname(fresh.nickname), status: team.status, inviteCode: team.inviteCode || null };
  }
  const member = (await store.findBy('team_members', 'userId', user.id)).filter(m => m.status === 'active' && m.role !== 'leader')[0];
  if (!member) return { inTeam: false };
  const team = await store.get('teams', member.teamId);
  if (!team || team.status !== 'active') return { inTeam: false };
  const leader = await store.get('users', team.leaderId);
  return {
    inTeam: true, role: 'member', teamId: member.teamId, teamName: team.name || '',
    leaderNickname: leader ? require('../util').maskNickname(leader.nickname) : '',
    joinedAt: member.joinedAt, lockUntil: member.lockUntil,
    rules: { lockDays: 30, exitCooldownDays: 30, exitNote: '退出后 30 天内不可加入新团队', bindingNote: '加入团队后与团长的绑定关系长期有效，不因一段时间未下单自动解除' }
  };
}

/**
 * 我的团队（团长与团员共用）：团队总业绩、我的业绩、我的排名（团员）、团员榜单、团长邀请入口
 * 仅返回脱敏昵称与订单数，不暴露其他成员手机号/实名/佣金明细
 */
async function teamOverview(ctx, user) {
  const { store } = ctx;
  const nowMs = Date.now();
  const fresh = await store.get('users', user.id);
  if (!fresh) throw notFound('用户不存在');
  let role = null;
  let team = null;
  let member = null;
  const leaderActive = !!(fresh.isLeader && fresh.leaderStatus === 'active' && fresh.leaderTeamId && !(fresh.roleExpireAt && Number(fresh.roleExpireAt) <= nowMs));
  if (leaderActive) {
    team = await store.get('teams', fresh.leaderTeamId).catch(() => null);
    if (team && team.status === 'active') role = 'leader';
    else team = null;
  }
  if (!team) {
    const memberRows = (await store.findBy('team_members', 'userId', fresh.id)).filter(m => m.status === 'active' && m.role !== 'leader');
    member = memberRows[0] || null;
    if (member) {
      team = await store.get('teams', member.teamId).catch(() => null);
      if (team && team.status === 'active') role = 'member';
      else team = null;
    }
  }
  if (!team) {
    return {
      inTeam: false,
      rules: { bindingNote: '加入团队后与团长的绑定关系长期有效，不因一段时间未下单自动解除' }
    };
  }
  const memberRows = (await store.findBy('team_members', 'teamId', team.id)).filter(m => m.status === 'active' && m.role !== 'leader' && m.userId !== team.leaderId);
  const settings = teamSettingsOf(team);
  const canSeeLeaderboard = role === 'leader' || settings.showLeaderboard !== false;
  const teamOrders = await store.findBy('orders', 'teamId', team.id);
  const valid = (teamOrders || []).filter(o => o && ['paid', 'verifying', 'pending_review', 'completed', 'credited'].indexOf(o.status) >= 0);
  const gmvOf = (list) => list.reduce((s, o) => s + (Number(o.payAmountCents) || 0), 0);
  const statOf = (uid) => {
    const list = valid.filter(o => o.buyerId === uid || o.sharerId === uid);
    return { orders: list.length, gmvCents: gmvOf(list) };
  };
  const rows = [];
  for (const m of memberRows) {
    const u = await store.get('users', m.userId).catch(() => null);
    if (!u) continue;
    const st = statOf(m.userId);
    rows.push({
      userId: m.userId, nickname: maskNickname(u.nickname || '团员'), level: Number(u.level) || 1,
      orders: st.orders, gmvCents: st.gmvCents, joinedAt: m.joinedAt || m.createdAt || 0
    });
  }
  rows.sort((a, b) => (b.orders - a.orders) || (b.gmvCents - a.gmvCents) || (a.joinedAt - b.joinedAt));
  rows.forEach((r, i) => { r.rank = i + 1; });
  const myStat = statOf(fresh.id);
  const myRow = rows.find(r => r.userId === fresh.id) || null;
  const leader = role === 'leader' ? fresh : await store.get('users', team.leaderId).catch(() => null);
  const totalGmv = gmvOf(valid);
  return {
    inTeam: true,
    role,
    teamId: team.id,
    teamName: team.name || '我的团队',
    teamDescription: settings.description,
    teamNotice: settings.notice,
    allowMemberInvite: settings.allowMemberInvite,
    showLeaderboard: canSeeLeaderboard,
    teamSettings: settings,
    leaderNickname: leader ? maskNickname(leader.nickname || '团长') : '团长',
    joinedAt: role === 'leader' ? (fresh.leaderApprovedAt || fresh.roleStartAt || null) : (member ? (member.joinedAt || null) : null),
    teamStats: { memberCount: rows.length, orders: valid.length, gmvCents: totalGmv, gmvYuan: yuan(totalGmv) },
    myStats: {
      orders: myStat.orders, gmvCents: myStat.gmvCents, gmvYuan: yuan(myStat.gmvCents),
      rank: (role === 'member' && canSeeLeaderboard && myRow) ? myRow.rank : null, totalMembers: rows.length
    },
    leaderboard: canSeeLeaderboard ? rows.slice(0, 10).map(r => ({ rank: r.rank, nickname: r.nickname, level: r.level, orders: r.orders, isMe: r.userId === fresh.id })) : [],
    inviteCode: role === 'leader' ? (team.inviteCode || '') : '',
    visibility: {
      scope: role === 'leader' ? 'own_team_summary' : 'own_team_member_summary',
      orderInfo: '排行榜仅展示脱敏昵称、等级与有效订单数，不展示其他成员的个人订单明细、手机号、实名、佣金与渠道信息；团员仅可查看自己的订单明细'
    },
    rules: {
      rankBy: '按团队有效订单数排名，订单数相同按成交金额排序',
      bindingNote: '加入团队后团员与团长的绑定关系长期有效，不因一段时间未下单自动解除；仅团长资格到期/取消，或团员主动退出、被移出时解除'
    }
  };
}

async function runLeaderMonthlyReview(ctx, { month, actor, nowMs = Date.now() } = {}) {
  const { store } = ctx;
  const targetMonth = month || prevMonthKey(nowMs);
  const { start, end } = monthRangeMs(targetMonth);
  const cfg = await getCommissionConfig(store);
  const leaderMap = new Map();
  for (const st of ['active', 'suspended']) {
    for (const u of await store.findBy('users', 'leaderStatus', st)) {
      if (u.isLeader) leaderMap.set(u.id, u);
    }
  }
  const leaders = Array.from(leaderMap.values());
  const results = [];
  for (const leader of leaders) {
    const teamId = leader.leaderTeamId;
    if (!teamId) continue;
    const reviewId = `${leader.id}:${targetMonth}`;
    const existing = await store.get('leader_monthly_reviews', reviewId);
    if (existing) { results.push({ leaderId: leader.id, month: targetMonth, skipped: true }); continue; }
    const ordersAgg = await store.aggregate('orders', {
      where: { teamId, status: 'credited' },
      range: { creditedAt: { gte: start, lt: end } },
      sumFields: ['netCCents']
    });
    const teamOrders = ordersAgg.count;
    const teamNetC = ordersAgg.sums.netCCents || 0;
    const approvedMonth = leader.leaderApprovedAt ? monthKey(leader.leaderApprovedAt) : null;
    const protectedPeriod = approvedMonth === targetMonth;
    const qualified = protectedPeriod || teamOrders >= cfg.monthlyMinOrders || teamNetC >= cfg.monthlyMinNetCCents;
    let result = 'qualified';
    let newStatus = leader.leaderStatus;
    let missed = leader.leaderConsecutiveMissed || 0;
    if (!qualified) {
      missed += 1;
      if (missed >= 2) { result = 'revoked'; newStatus = 'revoked'; }
      else { result = 'suspended'; newStatus = 'suspended'; }
    } else {
      missed = 0; result = protectedPeriod ? 'protected' : 'qualified'; newStatus = 'active';
    }
    await store.transaction(async (tx) => {
      await tx.insert('leader_monthly_reviews', reviewId, {
        leaderId: leader.id, teamId, month: targetMonth, teamOrders, teamNetCCents: teamNetC,
        thresholdOrders: cfg.monthlyMinOrders, thresholdNetCCents: cfg.monthlyMinNetCCents,
        protected: protectedPeriod, qualified, result, createdAt: nowMs
      });
      if (result === 'revoked') {
        await tx.update('users', leader.id, { isLeader: false, leaderStatus: 'revoked', leaderTeamId: null, teamId: null, leaderConsecutiveMissed: missed, updatedAt: nowMs });
        const team = await tx.get('teams', teamId);
        if (team) {
          await tx.update('teams', teamId, { status: 'closed', closedAt: nowMs, closeReason: 'monthly_review_failed' });
          const members = (await tx.findBy('team_members', 'teamId', teamId)).filter(m => m.status === 'active');
          for (const m of members) {
            await tx.update('team_members', m.id, { status: 'released', leftAt: nowMs, releaseReason: 'leader_revoked' });
            await tx.update('users', m.userId, { teamId: null });
            await notify(tx, m.userId, 'team_released', '团队关系已解除', '团长连续未达标已退出，您可选择加入其他团队或保持普通推客身份');
          }
        }
      } else {
        await tx.update('users', leader.id, { leaderStatus: newStatus, leaderConsecutiveMissed: missed, updatedAt: nowMs });
      }
      const content = result === 'qualified' ? '月度考核达标，团长管理奖与团内权益保持' : result === 'protected' ? '首月保护期，按达标处理' : result === 'suspended' ? '上月未达标，次月起暂停团长管理奖与团内权益；达标后次月自动恢复' : '连续 2 个月未达标，已退出团长身份';
      await notify(tx, leader.id, 'leader_monthly_review', '团长月度考核结果', content);
      await audit(tx, { action: 'leader_monthly_review', module: 'users', actor: actor || { type: 'system', id: 'system', name: 'scheduler', role: 'system' }, target: leader.id, detail: { month: targetMonth, teamOrders, teamNetCCents: teamNetC, result }, ip: null, requestId: null });
    });
    results.push({ leaderId: leader.id, month: targetMonth, teamOrders, qualified, protected: protectedPeriod, result });
  }
  return { month: targetMonth, total: results.length, results };
}

async function evaluatePromoterUpgrade(ctx, userId, actor, meta = {}) {
  const { store } = ctx;
  return store.transaction(async (tx) => {
    const user = await tx.get('users', userId);
    if (!user || !user.opened || user.riskStatus !== 'normal') return { upgraded: false };
    const levels = await getPromoterLevels(tx);
    const orderMap = new Map();
    for (const o of [...(await tx.findBy('orders', 'buyerId', userId)), ...(await tx.findBy('orders', 'sharerId', userId))]) {
      if (o.status === 'credited') orderMap.set(o.id, o);
    }
    const orders = Array.from(orderMap.values());
    const validOrders = orders.length;
    const acc = await tx.get('gold_bean_accounts', userId);
    const totalBeans = acc ? Math.max(0, acc.totalEarnedBeans || 0) : 0;
    const relations = (await tx.findBy('user_relations', 'inviterId', userId)).filter(r => r.status === 'active' && relationExpiresAtOf(r) > Date.now());
    let validInvitees = 0;
    for (const r of relations) {
      const o = (await tx.findBy('orders', 'buyerId', r.inviteeId)).filter(x => isFirstOrderStatus(x.status))[0];
      if (o) validInvitees += 1;
    }
    let target = user.level || 1;
    for (const lv of [2, 3]) {
      const cond = levels.levels[lv];
      // Lv2：近 30 天订单数或累计金豆达成任一条件即可；Lv3：订单数、累计金豆、邀请人数需同时满足
      const thresholdMet = lv === 2
        ? ((validOrders >= cond.minOrders || totalBeans >= cond.minBeans) && validInvitees >= (cond.minInvitees || 0))
        : (validOrders >= cond.minOrders && totalBeans >= cond.minBeans && validInvitees >= (cond.minInvitees || 0));
      if (thresholdMet) target = Math.max(target, lv);
    }
    if (target > (user.level || 1)) {
      await tx.update('users', userId, { level: target, upgradedAt: Date.now(), updatedAt: Date.now() });
      await notify(tx, userId, 'promoter_upgraded', '推客等级升级', `恭喜升级为 ${levels.levels[target].name}`);
      await audit(tx, { action: 'promoter_auto_upgrade', module: 'users', actor: actor || { type: 'system', id: 'system', name: 'scheduler', role: 'system' }, target: userId, detail: { from: user.level, to: target }, ip: meta.ip, requestId: meta.requestId });
      return { upgraded: true, from: user.level, to: target };
    }
    return { upgraded: false, level: target, validOrders, totalBeans, validInvitees };
  });
}

async function adminAdjustPromoterLevel(ctx, actor, userId, input, meta = {}) {
  const { store } = ctx;
  const level = Number(input.level);
  if (![1, 2, 3].includes(level)) throw badRequest('等级不合法');
  const reason = String(input.reason || '').trim();
  if (!reason) throw badRequest('人工调级必须填写原因');
  return store.transaction(async (tx) => {
    const review = await verifyDualReview(tx, actor, input, 'promoter_level_adjust', userId);
    const reviewerId = review.reviewer.id;
    const user = await tx.get('users', userId);
    if (!user) throw notFound('用户不存在');
    if (user.role === 'employee' || user.isEmployee === true) throw badRequest('员工账号不能调整为推客');
    const wasOpened = !!user.opened;
    const patch = { level, opened: true, updatedAt: Date.now() };
    if (!wasOpened) patch.promoterActivatedAt = Date.now();
    if ((!user.role || user.role === 'normal') && !user.isLeader) patch.role = 'promoter';
    const updated = await tx.update('users', userId, patch, user._v != null ? { expectedVersion: user._v } : undefined);
    await notify(tx, userId, wasOpened ? 'promoter_level_adjusted' : 'promoter_opened', wasOpened ? '推客等级调整' : '推客已开通',
      wasOpened ? `您的推客等级已调整为 Lv${level}` : `平台已为您的账号开通推客 Lv${level}，自购返利与分享佣金已生效`);
    await audit(tx, { action: wasOpened ? 'promoter_level_adjust' : 'promoter_manual_open', module: 'users', actor, target: userId, detail: { from: user.level, to: level, wasOpened, reason, reviewerId }, ip: meta.ip, requestId: meta.requestId });
    return { ok: true, level: updated.level, opened: true, wasOpened };
  });
}

/**
 * 后台为指定用户设置专属佣金覆盖（覆盖默认等级比例；仍受全局封顶约束）
 * - rSelfBps / rShareBps / rShareTeamBps 单位 bps（0~5000 即 0~50%），可只设置其中一项
 * - input.clear=true 清除覆盖，恢复按等级默认比例
 */
async function adminSetUserCommissionOverride(ctx, actor, userId, input = {}, meta = {}) {
  const { store } = ctx;
  return store.transaction(async (tx) => {
    const review = await verifyDualReview(tx, actor, input, 'commission_override', userId);
    const reviewerId = review.reviewer.id;
    const user = await tx.get('users', userId);
    if (!user) throw notFound('用户不存在');
    const reason = String(input.reason || '').trim();
    if (!reason) throw badRequest('调整专属佣金必须填写原因');
    const clear = input.clear === true || input.mode === 'clear';
    let ov = null;
    if (!clear) {
      const pick = (k) => {
        const raw = input[k];
        if (raw === undefined || raw === null || raw === '') return null;
        const n = Number(raw);
        if (!Number.isInteger(n) || n < 0 || n > 5000) throw badRequest('专属佣金比例需为 0~50% 的整数基点');
        return n;
      };
      const rSelfBps = pick('rSelfBps');
      const rShareBps = pick('rShareBps');
      const rShareTeamBps = pick('rShareTeamBps');
      if (rSelfBps === null && rShareBps === null && rShareTeamBps === null) throw badRequest('至少设置一项专属佣金比例，或选择清除覆盖');
      if (rShareTeamBps !== null && rShareBps !== null && rShareTeamBps < rShareBps) throw badRequest('加团分享专属比例不能低于未加团分享比例');
      let startsAt = null;
      if (input.startsAt !== undefined && input.startsAt !== null && input.startsAt !== '') {
        const n = typeof input.startsAt === 'number' ? input.startsAt : Date.parse(String(input.startsAt));
        if (!Number.isFinite(n)) throw badRequest('生效开始时间格式不合法');
        startsAt = n;
      }
      let expiresAt = null;
      if (input.expiresAt !== undefined && input.expiresAt !== null && input.expiresAt !== '') {
        const n = typeof input.expiresAt === 'number' ? input.expiresAt : Date.parse(String(input.expiresAt));
        if (!Number.isFinite(n) || n <= Date.now()) throw badRequest('生效截止时间必须晚于当前时间');
        expiresAt = n;
      }
      if (startsAt !== null && expiresAt !== null && expiresAt <= startsAt) throw badRequest('失效时间必须晚于生效时间');
      ov = { rSelfBps, rShareBps, rShareTeamBps, startsAt, expiresAt, reason, updatedBy: actor.id, reviewerId, updatedAt: Date.now() };
    }
    const updated = await tx.update('users', userId, { commissionOverride: ov, updatedAt: Date.now() }, { expectedVersion: user._v });
    await notify(tx, userId, 'commission_override_updated', '专属佣金调整', clear ? '您的专属佣金设置已恢复为默认等级方案' : '您的专属佣金方案已更新');
    await audit(tx, { action: 'commission_override_set', module: 'users', actor, target: userId, detail: { clear, override: ov, reason, reviewerId }, ip: meta.ip, requestId: meta.requestId });
    return { ok: true, userId, commissionOverride: updated.commissionOverride || null };
  });
}

async function listPromoters(ctx, query = {}) {
  const { store } = ctx;
  const page = Math.max(1, Number(query.page) || 1);
  const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 20));
  const where = { opened: true };
  if (query.level) {
    const lv = Number(query.level);
    if ([1, 2, 3].includes(lv)) where.level = lv;
  }
  const keyword = String(query.keyword || '').trim().slice(0, 80);
  const res = await store.query('users', {
    where,
    search: keyword ? { keyword, fields: ['id', 'nickname', 'phoneMask'] } : undefined,
    orderBy: 'createdAt', orderDir: 'desc', limit: pageSize, offset: (page - 1) * pageSize
  });
  const items = [];
  for (const u of res.items) {
    const buyerOrders = await store.findBy('orders', 'buyerId', u.id);
    const shareOrders = await store.findBy('orders', 'sharerId', u.id);
    const orderIds = new Set();
    for (const o of buyerOrders) if (o.status === 'credited') orderIds.add(o.id);
    for (const o of shareOrders) if (o.status === 'credited') orderIds.add(o.id);
    const acc = await store.get('gold_bean_accounts', u.id);
    items.push({
      id: u.id, userId: u.id, nickname: u.nickname, phoneMask: u.phoneMask, level: u.level, opened: u.opened,
      role: u.role || (u.isLeader ? 'leader' : 'promoter'),
      roleLabel: { normal: '普通用户', promoter: '推客', leader: '团长', region_agent: '区域代理', employee: '员工' }[u.role || (u.isLeader ? 'leader' : 'promoter')] || '推客',
      serviceCity: u.serviceCity || null,
      validOrders: orderIds.size, totalEarnedBeans: acc ? acc.totalEarnedBeans : 0,
      isLeader: !!u.isLeader, leaderStatus: u.leaderStatus || null, teamId: u.teamId || null, riskStatus: u.riskStatus,
      commissionOverride: u.commissionOverride || null,
      createdAt: u.createdAt, promoterActivatedAt: u.promoterActivatedAt
    });
  }
  return { total: res.total, page, pageSize, items };
}

module.exports = {
  notify, computeLeaderQualifiedAt, resolveTeamContext, promoterOverview, openPromoter,
  createPromoterLink, createClick, bindInvite, bindInviterTx, bindByShareClick, autoBindByPromoter,
  getActiveInviteRelation, touchInviteRelationOnOrder, relationExpiresAtOf, INVITE_WINDOW_DAYS,
  leaderApplyProgress, registerLeaderContact,
  adminLeaderAction, leaderGenerateInvite, memberGenerateInvite, updateLeaderTeam, getTeamCard, joinTeam, leaveTeam, leaderCenter,
  leaderRemoveMember, currentTeam, teamOverview, teamSettingsOf,
  runLeaderMonthlyReview, evaluatePromoterUpgrade, adminAdjustPromoterLevel, adminSetUserCommissionOverride, listPromoters,
  publicTeamMember
};
