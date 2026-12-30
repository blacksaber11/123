'use strict';

const { badRequest, forbidden, notFound, conflict, newId, yuan, assert } = require('../util');
const { audit, verifyDualReview, getCommissionConfig } = require('./config');

async function ensureAccounts(tx, userId, nowMs = Date.now()) {
  let beans = await tx.get('gold_bean_accounts', userId);
  if (!beans) beans = await tx.insert('gold_bean_accounts', userId, {
    userId, availableBeans: 0, pendingBeans: 0, frozenBeans: 0, totalEarnedBeans: 0, totalExchangedBeans: 0, createdAt: nowMs
  });
  let cash = await tx.get('cash_accounts', userId);
  if (!cash) cash = await tx.insert('cash_accounts', userId, {
    userId, availableCents: 0, frozenCents: 0, totalWithdrawnCents: 0, totalExchangedCents: 0, createdAt: nowMs
  });
  return { beans, cash };
}

async function insertBeanFlow(tx, { userId, type, deltaBeans, balanceAfter, refId, note, operatorId, idempotencyKey }) {
  const id = newId('gbf');
  await tx.insert('gold_bean_flows', id, {
    userId, type, deltaBeans, balanceAfter, refId: refId || null, note: note || null,
    operatorId: operatorId || null, idempotencyKey: idempotencyKey || null, createdAt: Date.now()
  });
  return id;
}
async function insertCashFlow(tx, { userId, type, deltaCents, balanceAfter, refId, note, operatorId }) {
  const id = newId('caf');
  await tx.insert('cash_flows', id, {
    userId, type, deltaCents, balanceAfter, refId: refId || null, note: note || null, operatorId: operatorId || null, createdAt: Date.now()
  });
  return id;
}

/** 非小程序金豆入账角色（区域代理津贴仅后台对账、按约定线下结算） */
function isOfflineSettlementRole(role) {
  return !!role && (role.creditable === false || role.payoutMode === 'offline' || role.type === 'regional_award');
}

async function refreshPendingBeans(tx, userId) {
  // 待结算金豆仅汇总用户实际可领取到小程序金豆账户的分润角色，每个订单角色只计一次；
  // 区域代理津贴不在小程序金豆账户发放，也不计入待结算金豆（仅在区域代理后台对账、按约定结算）
  const seen = new Set();
  const orders = [];
  const addOrders = (list) => {
    for (const o of list) {
      if (o.status === 'pending_review' && !seen.has(o.id)) { seen.add(o.id); orders.push(o); }
    }
  };
  addOrders(await tx.findBy('orders', 'buyerId', userId));
  addOrders(await tx.findBy('orders', 'sharerId', userId));
  const userDoc = await tx.get('users', userId);
  if (userDoc && userDoc.leaderTeamId) {
    addOrders((await tx.findBy('orders', 'teamId', userDoc.leaderTeamId)).filter(o => o.leaderId === userId));
  }
  // 员工贡献归集：按订单归属字段补充待结算订单
  try {
    const empOrders = typeof tx.query === 'function'
      ? ((await tx.query('orders', { where: { status: 'pending_review', employeeOwnerUserId: userId }, limit: 2000 })).items || [])
      : await tx.list('orders', { status: 'pending_review', employeeOwnerUserId: userId });
    addOrders(empOrders);
  } catch {}
  let pending = 0;
  for (const o of orders) {
    const snap = o.commissionSnapshot;
    if (!snap || !Array.isArray(snap.roles)) continue;
    const roleKeys = new Set();
    for (const r of snap.roles) {
      if (r.userId !== userId || !['buyer_self', 'share', 'leader_award', 'employee_contribution'].includes(r.type)) continue;
      if (isOfflineSettlementRole(r)) continue;
      if (o.buyerId === userId && r.type !== 'buyer_self') continue;
      if (r.type === 'buyer_self' && o.buyerId !== userId) continue;
      if (r.type === 'share' && (o.sharerId !== userId || o.buyerId === userId)) continue;
      if (r.type === 'leader_award' && o.leaderId !== userId) continue;
      if (r.type === 'employee_contribution' && o.employeeOwnerUserId !== userId) continue;
      const key = `${r.type}:${r.subKey || ''}`;
      if (roleKeys.has(key)) continue;
      roleKeys.add(key);
      pending += Number(r.beans) || 0;
    }
  }
  // 未开通推客/尚无账户的用户也要落账户，确保待结算金豆可见（不计入可用）
  const { beans: acc } = await ensureAccounts(tx, userId);
  if (acc.pendingBeans !== pending) await tx.update('gold_bean_accounts', userId, { pendingBeans: pending, updatedAt: Date.now() }, { expectedVersion: acc._v });
  return pending;
}

/**
 * 金豆入账：按快照各角色分别发放，幂等键 = 渠道 + 上游订单号 + 分润类型 + 用户 ID
 */
async function creditCommissions(tx, order, nowMs = Date.now()) {
  const snap = order.commissionSnapshot;
  if (!snap) return { credited: [] };
  const credited = [];
  for (const role of snap.roles || []) {
    const key = `${order.channelKey}:${order.upstreamOrderId}:${role.type}:${role.userId}${role.subKey ? `:${role.subKey}` : ''}`;
    try {
      await tx.reserve('flow_credit', key, order.id);
    } catch (e) {
      if (e.code === 'CONFLICT') continue; // 已发放，幂等忽略
      throw e;
    }
    if (isOfflineSettlementRole(role)) {
      // 区域代理津贴：金额由订单快照记录，在区域代理工作台对账并按约定结算；
      // 不写入小程序金豆账户 / 待结算 / 现金余额 / 提现 / 金豆流水 / 分润流水（profit_flows 仅用于金豆计提），也不发入账通知
      credited.push({ userId: role.userId, type: role.type, beans: 0, amountCents: role.amountCents, offline: true });
      continue;
    }
    const { beans, cash } = await ensureAccounts(tx, role.userId, nowMs);
    const flowId = newId('pf');
    await tx.insert('profit_flows', flowId, {
      orderId: order.id, productId: order.productId || null, upstreamOrderId: order.upstreamOrderId, channelKey: order.channelKey, channelType: order.channelType,
      userId: role.userId, role: role.role, type: role.type, amountCents: role.amountCents, beans: role.beans,
      rateBps: role.rateBps, rateType: role.rateType, level: role.level,
      orgType: role.orgType || null, orgId: role.orgId || role.userId, employeeId: role.employeeId || null,
      subKey: role.subKey || null, cityCode: role.cityCode || null, productCity: order.productCity || null,
      netCCents: snap.netCCents, orderType: snap.orderType, teamId: snap.teamId || null,
      status: 'settled', reversalOf: null, idempotencyKey: key, createdAt: nowMs, settledAt: nowMs
    });
    // 历史欠款（退款冲正时现金余额不足形成的负余额）在后续金豆入账时自动抵扣
    let beansAdded = role.beans;
    let debtRepaid = 0;
    if ((cash.availableCents || 0) < 0) {
      debtRepaid = Math.min(role.beans, -(cash.availableCents || 0));
      beansAdded = role.beans - debtRepaid;
      const newCash = (cash.availableCents || 0) + debtRepaid;
      await tx.update('cash_accounts', role.userId, { availableCents: newCash, updatedAt: nowMs }, { expectedVersion: cash._v });
      await insertCashFlow(tx, {
        userId: role.userId, type: 'debt_offset', deltaCents: debtRepaid, balanceAfter: newCash,
        refId: order.id, note: `订单入账金豆自动抵扣历史欠款 ¥${yuan(debtRepaid)}`
      });
    }
    const newAvailable = (beans.availableBeans || 0) + beansAdded;
    const updated = await tx.update('gold_bean_accounts', role.userId, {
      availableBeans: newAvailable,
      totalEarnedBeans: (beans.totalEarnedBeans || 0) + role.beans,
      updatedAt: nowMs
    }, { expectedVersion: beans._v });
    await insertBeanFlow(tx, {
      userId: role.userId, type: 'order_income', deltaBeans: beansAdded, balanceAfter: updated.availableBeans,
      refId: order.id, note: debtRepaid > 0 ? `订单返现金豆入账（其中 ${debtRepaid} 豆抵扣历史欠款）` : '订单返现金豆入账', idempotencyKey: key
    });
    const creditTitle = role.type === 'leader_award' ? '团长管理津贴已入账'
      : role.type === 'regional_award' ? '区域代理津贴已入账'
        : role.type === 'employee_contribution' ? '员工贡献佣金已入账'
          : '金豆已入账';
    await tx.insert('notifications', newId('ntf'), {
      userId: role.userId, type: 'beans_credited', title: creditTitle,
      content: `订单 ${order.orderNo} 已入账 ${role.beans} 金豆`, read: false, createdAt: nowMs
    });
    credited.push({ userId: role.userId, type: role.type, beans: role.beans, flowId });
  }
  return { credited };
}

/**
 * 退款冲正：独立负向流水 + 幂等；先扣可用金豆，不足转现金可用余额扣减（可形成负余额）。
 */
async function reverseOrderCommissions(tx, order, nowMs = Date.now()) {
  const flows = (await tx.findBy('profit_flows', 'orderId', order.id)).filter(f => ['buyer_self', 'share', 'leader_award', 'employee_contribution'].includes(f.type) && f.status === 'settled' && !isOfflineSettlementRole(f));
  const reversed = [];
  const userBalances = new Map();
  for (const flow of flows) {
    const revKey = `${order.channelKey}:${order.upstreamOrderId}:reversal:${flow.id}`;
    try {
      await tx.reserve('flow_reversal', revKey, order.id);
    } catch (e) {
      if (e.code === 'CONFLICT') continue;
      throw e;
    }
    const { beans, cash } = await ensureAccounts(tx, flow.userId, nowMs);
    const before = userBalances.has(flow.userId) ? userBalances.get(flow.userId).beans : (beans.availableBeans || 0);
    const cashBefore = userBalances.has(flow.userId) ? userBalances.get(flow.userId).cash : (cash.availableCents || 0);
    const beanDeducted = Math.min(Math.max(0, before), flow.beans);
    const newBeansAvailable = before - beanDeducted;
    const cashDeducted = Math.max(0, flow.beans - Math.max(0, before));
    if (cashDeducted > 0) {
      const newCash = cashBefore - cashDeducted;
      await tx.update('cash_accounts', flow.userId, { availableCents: newCash, updatedAt: nowMs }, { expectedVersion: cash._v });
      userBalances.set(flow.userId, { beans: newBeansAvailable, cash: newCash });
      await insertCashFlow(tx, {
        userId: flow.userId, type: 'refund_clawback', deltaCents: -cashDeducted, balanceAfter: newCash,
        refId: order.id, note: `退款冲正不足部分由现金余额扣回（对应分润冲正 ${flow.beans} 豆）`
      });
    }
    if (!userBalances.has(flow.userId)) userBalances.set(flow.userId, { beans: newBeansAvailable, cash: cashBefore });
    else userBalances.set(flow.userId, { ...userBalances.get(flow.userId), beans: newBeansAvailable });
    const updatedBeans = await tx.update('gold_bean_accounts', flow.userId, {
      availableBeans: newBeansAvailable,
      totalEarnedBeans: (beans.totalEarnedBeans || 0) - flow.beans,
      updatedAt: nowMs
    }, { expectedVersion: beans._v });
    const revFlowId = newId('pf');
    await tx.insert('profit_flows', revFlowId, {
      orderId: order.id, productId: order.productId || flow.productId || null, upstreamOrderId: order.upstreamOrderId, channelKey: order.channelKey, channelType: order.channelType,
      userId: flow.userId, role: flow.role, type: 'reversal', reversalType: flow.type,
      amountCents: -flow.amountCents, beans: -flow.beans, rateBps: flow.rateBps, rateType: flow.rateType, level: flow.level,
      netCCents: flow.netCCents, orderType: flow.orderType, teamId: flow.teamId || null,
      status: 'settled', reversalOf: flow.id, idempotencyKey: revKey, createdAt: nowMs, settledAt: nowMs
    });
    await insertBeanFlow(tx, {
      userId: flow.userId, type: 'refund_clawback', deltaBeans: -beanDeducted, balanceAfter: updatedBeans.availableBeans,
      refId: order.id, note: `订单退款冲正（原流水 ${flow.id}${cashDeducted > 0 ? `，不足部分现金扣回 ¥${yuan(cashDeducted)}` : ''}）`, idempotencyKey: revKey
    });
    await tx.insert('notifications', newId('ntf'), {
      userId: flow.userId, type: 'beans_clawback', title: '退款金豆已扣回',
      content: `订单 ${order.orderNo} 退款，已扣回 ${flow.beans} 金豆${cashDeducted ? `，并从可用余额扣回 ¥${yuan(cashDeducted)}` : ''}`,
      read: false, createdAt: nowMs
    });
    reversed.push({ userId: flow.userId, flowId: flow.id, reversalFlowId: revFlowId, beans: flow.beans, cashDeducted });
  }
  return { reversed };
}

async function getBeanAccount(ctx, user) {
  const { store } = ctx;
  const account = await store.get('gold_bean_accounts', user.id) || { availableBeans: 0, pendingBeans: 0, frozenBeans: 0, totalEarnedBeans: 0, totalExchangedBeans: 0 };
  return {
    availableBeans: account.availableBeans || 0,
    pendingBeans: account.pendingBeans || 0,
    frozenBeans: account.frozenBeans || 0,
    totalEarnedBeans: account.totalEarnedBeans || 0,
    totalExchangedBeans: account.totalExchangedBeans || 0,
    negativeBeans: Math.max(0, -(account.availableBeans || 0)),
    rateNote: '100 金豆 = ¥1.00；预估以最终结算为准'
  };
}

async function listBeanFlows(ctx, user, query = {}) {
  let flows = await ctx.store.findBy('gold_bean_flows', 'userId', user.id);
  if (query.type) flows = flows.filter(f => f.type === query.type);
  if (query.range) {
    const since = Date.now() - Number(query.range) * 86400000;
    if (Number.isFinite(since)) flows = flows.filter(f => f.createdAt >= since);
  }
  flows.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  const page = Math.max(1, Number(query.page) || 1);
  const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 20));
  // 用户端金豆明细仅返回展示所需字段，不暴露幂等键、操作人等内部/渠道字段
  const items = flows.slice((page - 1) * pageSize, page * pageSize).map(f => ({
    id: f.id, type: f.type, deltaBeans: f.deltaBeans, balanceAfter: f.balanceAfter,
    refId: f.refId || null, note: f.note || null, status: 'done', createdAt: f.createdAt
  }));
  return { total: flows.length, page, pageSize, items };
}

async function exchangeBeans(ctx, user, input, meta = {}) {
  const { store } = ctx;
  const requestId = String(input.requestId || '').trim();
  if (!/^[a-zA-Z0-9_.:-]{6,80}$/.test(requestId)) throw badRequest('请求号不合法');
  const beans = Number(input.beans);
  if (!Number.isInteger(beans) || beans < 100) throw badRequest('最低兑换 100 金豆且必须为整数');
  if (beans % 1 !== 0) throw badRequest('金豆必须为整数');
  const idemId = `exchange:${user.id}:${requestId}`;
  try {
    return await store.transaction(async (tx) => {
      const fresh = await tx.get('users', user.id);
      if (fresh.riskStatus === 'frozen' || fresh.riskStatus === 'banned') throw forbidden('账号存在风控限制，暂不可兑换');
      const existing = await tx.get('idempotency_keys', idemId);
      if (existing) {
        if (existing.status === 'done') return existing.response;
        throw conflict('请求处理中，请稍后重试');
      }
      await tx.insert('idempotency_keys', idemId, { scope: 'exchange', key: `${user.id}:${requestId}`, status: 'processing', createdAt: Date.now() });
      const { beans: acc, cash } = await ensureAccounts(tx, user.id);
      if ((acc.availableBeans || 0) < beans) throw badRequest('可用金豆不足');
      const nowMs = Date.now();
      const amountCents = beans; // 100 金豆 = ¥1.00 → 1 金豆 = 1 分
      const updatedBeans = await tx.update('gold_bean_accounts', user.id, {
        availableBeans: acc.availableBeans - beans,
        totalExchangedBeans: (acc.totalExchangedBeans || 0) + beans,
        updatedAt: nowMs
      }, { expectedVersion: acc._v });
      const updatedCash = await tx.update('cash_accounts', user.id, {
        availableCents: (cash.availableCents || 0) + amountCents,
        totalExchangedCents: (cash.totalExchangedCents || 0) + amountCents,
        updatedAt: nowMs
      }, { expectedVersion: cash._v });
      const exId = newId('ex');
      await tx.insert('exchange_records', exId, {
        userId: user.id, beans, amountCents, requestId, status: 'completed', createdAt: nowMs
      });
      await insertBeanFlow(tx, { userId: user.id, type: 'exchange', deltaBeans: -beans, balanceAfter: updatedBeans.availableBeans, refId: exId, note: '金豆换钱', idempotencyKey: idemId });
      await insertCashFlow(tx, { userId: user.id, type: 'exchange', deltaCents: amountCents, balanceAfter: updatedCash.availableCents, refId: exId, note: '金豆换钱转入' });
      const response = { ok: true, exchangeId: exId, beans, amountYuan: yuan(amountCents), cashAvailableYuan: yuan(updatedCash.availableCents), beanAvailable: updatedBeans.availableBeans };
      await tx.update('idempotency_keys', idemId, { status: 'done', response, updatedAt: Date.now() });
      await audit(tx, { action: 'exchange_beans', module: 'finance', actor: { type: 'user', id: user.id, name: fresh.nickname, role: 'user' }, target: user.id, detail: { beans, amountCents, requestId }, ip: meta.ip, requestId: meta.requestId });
      return response;
    });
  } catch (e) {
    if (e.code === 'CONFLICT') {
      const existing = await store.get('idempotency_keys', idemId);
      if (existing && existing.status === 'done') return existing.response;
    }
    throw e;
  }
}

async function adminAdjustBeans(ctx, actor, input, meta = {}) {
  const { store } = ctx;
  const userId = String(input.userId || '');
  const direction = input.direction;
  if (!['credit', 'debit'].includes(direction)) throw badRequest('调整方向不合法');
  const beans = Number(input.beans);
  if (!Number.isInteger(beans) || beans <= 0) throw badRequest('调整金豆必须为正整数');
  const reason = String(input.reason || '').trim();
  if (!reason || reason.length > 300) throw badRequest('必须填写调整原因（不超过 300 字）');
  const approvalNo = String(input.approvalNo || '').trim();
  if (!/^[a-zA-Z0-9_.:-]{1,60}$/.test(approvalNo)) throw badRequest('缺少或非法审批单号 approvalNo');
  const idemId = `adjust:${userId}:${approvalNo}:${direction}`;
  try {
    return await store.transaction(async (tx) => {
      const review = await verifyDualReview(tx, actor, input, 'beans_adjust', userId);
      const reviewerId = review.reviewer.id;
      const target = await tx.get('users', userId);
      if (!target) throw notFound('用户不存在');
      const existing = await tx.get('idempotency_keys', idemId);
      if (existing && existing.status === 'done') return existing.response;
      if (existing) throw conflict('处理中');
      await tx.insert('idempotency_keys', idemId, { scope: 'beans_adjust', key: idemId, status: 'processing', createdAt: Date.now() });
      const { beans: acc } = await ensureAccounts(tx, userId);
      const delta = direction === 'credit' ? beans : -beans;
      const updated = await tx.update('gold_bean_accounts', userId, {
        availableBeans: (acc.availableBeans || 0) + delta,
        updatedAt: Date.now()
      }, { expectedVersion: acc._v });
      await insertBeanFlow(tx, {
        userId, type: 'adjust', deltaBeans: delta, balanceAfter: updated.availableBeans,
        refId: approvalNo, note: reason, operatorId: actor.id, idempotencyKey: idemId
      });
      await tx.insert('notifications', newId('ntf'), { userId, type: 'beans_adjusted', title: '金豆调整', content: `系统调整 ${delta > 0 ? '+' : ''}${delta} 金豆：${reason}`, read: false, createdAt: Date.now() });
      const response = { ok: true, userId, direction, beans, balanceAfter: updated.availableBeans, approvalNo };
      await tx.update('idempotency_keys', idemId, { status: 'done', response, updatedAt: Date.now() });
      await audit(tx, { action: 'beans_adjust', module: 'finance', actor, target: userId, detail: { direction, beans, reason, approvalNo, reviewerId }, ip: meta.ip, requestId: meta.requestId });
      return response;
    });
  } catch (e) {
    if (e.code === 'CONFLICT') {
      const existing = await store.get('idempotency_keys', idemId);
      if (existing && existing.status === 'done') return existing.response;
    }
    throw e;
  }
}

async function listCashAccount(ctx, user) {
  const store = ctx.store;
  const cash = await store.get('cash_accounts', user.id) || { availableCents: 0, frozenCents: 0, totalWithdrawnCents: 0, totalExchangedCents: 0 };
  return {
    availableYuan: yuan(cash.availableCents),
    frozenYuan: yuan(cash.frozenCents),
    negativeYuan: cash.availableCents < 0 ? yuan(-cash.availableCents) : 0,
    totalWithdrawnYuan: yuan(cash.totalWithdrawnCents),
    totalExchangedYuan: yuan(cash.totalExchangedCents)
  };
}

module.exports = {
  isOfflineSettlementRole,
  ensureAccounts, insertBeanFlow, insertCashFlow, refreshPendingBeans, creditCommissions,
  reverseOrderCommissions, getBeanAccount, listBeanFlows, exchangeBeans, adminAdjustBeans, listCashAccount
};
