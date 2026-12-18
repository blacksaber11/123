'use strict';

const { badRequest, forbidden, notFound, conflict, newId, yuan, startOfDayMs, endOfDayMs, monthKey } = require('../util');
const { calcWithholdingCents } = require('../domain/tax');
const { audit, getWithdrawRules, verifyDualReview } = require('./config');
const { ensureAccounts, insertCashFlow } = require('./finance');
const { notify } = require('./promoters');

function yearOf(ts) { return new Date(ts + 8 * 3600000).getUTCFullYear(); }
function monthOf(ts) { return new Date(ts + 8 * 3600000).getUTCMonth() + 1; }

async function getTaxLedger(txOrStore, userId, year) {
  const id = `${userId}:${year}`;
  const doc = await txOrStore.get('tax_records', id);
  return doc || { id, userId, year, cumIncomeCents: 0, cumTaxCents: 0, taxMonths: 1, firstIncomeMonth: null };
}

async function previewWithholding(ctx, user, amountCents) {
  const now = Date.now();
  const year = yearOf(now);
  const ledger = await getTaxLedger(ctx.store, user.id, year);
  let months = ledger.taxMonths || 1;
  if (ledger.cumIncomeCents > 0 && ledger.firstIncomeMonth) {
    months = Math.min(12, Math.max(1, monthOf(now) - ledger.firstIncomeMonth + 1));
  }
  const result = calcWithholdingCents(amountCents, { ...ledger, taxMonths: months });
  return { ...result, taxMonths: months, year, note: '劳务报酬累计预扣法试算，以实际打款与申报为准' };
}

async function withdrawPreview(ctx, user, amountCents) {
  const amount = Number(amountCents);
  if (!Number.isInteger(amount) || amount <= 0) throw badRequest('金额不合法');
  const rules = await getWithdrawRules(ctx.store);
  const res = await previewWithholding(ctx, user, amount);
  return {
    amountYuan: yuan(amount), taxYuan: yuan(res.taxCents), netYuan: yuan(res.netCents),
    cumIncomeYuan: yuan(res.cumIncomeCents), cumTaxYuan: yuan(res.cumTaxCents), taxMonths: res.taxMonths,
    taxNote: res.note, minAmountYuan: yuan(rules.minAmountCents), maxAmountYuan: yuan(rules.maxAmountCents), dailyMaxCount: rules.dailyMaxCount
  };
}

async function createWithdraw(ctx, user, input, meta = {}) {
  const { store } = ctx;
  const requestId = String(input.requestId || '').trim();
  if (!/^[a-zA-Z0-9_.:-]{6,80}$/.test(requestId)) throw badRequest('请求号不合法');
  if (input.taxAgreed !== true) throw badRequest('请先勾选同意《税务授权》');
  if (input.rulesAgreed === false) throw badRequest('请先同意提现规则');
  if (input.payoutMethod && input.payoutMethod !== 'wechat') throw badRequest('当前仅支持微信零钱收款');
  const amount = Number(input.amountCents !== undefined ? input.amountCents : Math.round(Number(input.amount) * 100));
  if (!Number.isInteger(amount) || amount <= 0) throw badRequest('提现金额不合法');
  const idemId = `withdraw:${user.id}:${requestId}`;
  try {
    return await store.transaction(async (tx) => {
      const fresh = await tx.get('users', user.id);
      if (!fresh.realNameVerified) throw badRequest('请先完成实名认证');
      if (fresh.riskStatus === 'frozen' || fresh.riskStatus === 'banned') throw forbidden('账号存在风控限制，暂不可提现');
      const existingIdem = await tx.get('idempotency_keys', idemId);
      if (existingIdem) {
        if (existingIdem.status === 'done') return existingIdem.response;
        throw conflict('提现请求处理中');
      }
      await tx.insert('idempotency_keys', idemId, { scope: 'withdraw', key: `${user.id}:${requestId}`, status: 'processing', createdAt: Date.now() });
      const rules = await getWithdrawRules(tx);
      if (amount < rules.minAmountCents) throw badRequest(`最低提现 ¥${yuan(rules.minAmountCents)}`);
      if (amount > rules.maxAmountCents) throw badRequest(`单次最高 ¥${yuan(rules.maxAmountCents)}`);
      const now = Date.now();
      const dayStart = startOfDayMs(now);
      const dayEnd = endOfDayMs(now);
      const todays = (await tx.findBy('withdraws', 'userId', fresh.id)).filter(w => w.createdAt >= dayStart && w.createdAt < dayEnd);
      if (todays.length >= rules.dailyMaxCount) throw badRequest(`每日最多提现 ${rules.dailyMaxCount} 次（无论成功与否）`);
      const { cash } = await ensureAccounts(tx, fresh.id);
      if ((cash.availableCents || 0) < amount) throw badRequest('提现金额超过现金可用余额');
      const todaySum = todays.filter(w => !['rejected', 'failed'].includes(w.status)).reduce((s, w) => s + (w.amountCents || 0), 0);
      const autoLimit = rules.dailyAutoApproveThresholdCents;
      let auto = false;
      if (rules.approvalMode === 'auto') auto = true;
      else if (rules.approvalMode === 'human') auto = false;
      else auto = (todaySum + amount) <= autoLimit;
      const preview = await previewWithholding({ store: tx }, fresh, amount);
      const newCashAvailable = cash.availableCents - amount;
      const newCashFrozen = (cash.frozenCents || 0) + amount;
      await tx.update('cash_accounts', fresh.id, { availableCents: newCashAvailable, frozenCents: newCashFrozen, updatedAt: now }, { expectedVersion: cash._v });
      const withdrawId = newId('wd');
      await insertCashFlow(tx, { userId: fresh.id, type: 'withdraw_freeze', deltaCents: -amount, balanceAfter: newCashAvailable, refId: withdrawId, note: '提现申请冻结' });
      const status = auto ? 'approved' : 'pending';
      const doc = await tx.insert('withdraws', withdrawId, {
        userId: fresh.id, amountCents: amount, taxCents: preview.taxCents, netCents: preview.netCents,
        taxCumIncomeCents: preview.cumIncomeCents, taxCumTaxCents: preview.cumTaxCents, taxMonths: preview.taxMonths, taxYear: preview.year,
        status, requestId, payoutMethod: 'wechat', realNameMask: fresh.realNameMask || '',
        autoApproved: auto, reviewedBy: null, reviewReason: null, payChannelTxnId: null, batchId: null,
        timeline: [{ status: 'submitted', label: '申请提交', at: now }, ...(auto ? [{ status: 'approved', label: '自动审核通过', at: now }] : [])],
        createdAt: now, updatedAt: now
      });
      const response = {
        ok: true, withdrawId: doc.id, status: doc.status,
        amountYuan: yuan(amount), taxYuan: yuan(preview.taxCents), netYuan: yuan(preview.netCents),
        cashAvailableYuan: yuan(newCashAvailable), cashFrozenYuan: yuan(newCashFrozen)
      };
      await tx.update('idempotency_keys', idemId, { status: 'done', response, updatedAt: Date.now() });
      await tx.insert('notifications', newId('ntf'), { userId: fresh.id, type: 'withdraw_submitted', title: '提现申请已提交', content: `申请提现 ¥${yuan(amount)}，预计到账 ¥${yuan(preview.netCents)}`, read: false, createdAt: now });
      await audit(tx, { action: 'withdraw_create', module: 'withdraw', actor: { type: 'user', id: fresh.id, name: fresh.nickname, role: 'user' }, target: doc.id, detail: { amountCents: amount, taxCents: preview.taxCents, auto }, ip: meta.ip, requestId: meta.requestId });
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

async function listUserWithdraws(ctx, user) {
  const list = await ctx.store.findBy('withdraws', 'userId', user.id);
  list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return list.map(userWithdrawView);
}
function userWithdrawView(w) {
  return {
    id: w.id, amountYuan: yuan(w.amountCents), taxYuan: yuan(w.taxCents), netYuan: yuan(w.netCents),
    status: w.status, statusLabel: withdrawStatusLabel(w.status), payoutMethod: w.payoutMethod,
    timeline: w.timeline || [], reason: w.reviewReason || w.failReason || null,
    createdAt: w.createdAt, paidAt: w.paidAt || null
  };
}
function withdrawStatusLabel(s) {
  return { pending: '待审核', approved: '待打款', paying: '打款中', paid: '已到账', rejected: '已驳回', failed: '打款失败' }[s] || s;
}

async function adminListWithdraws(ctx, query = {}) {
  const page = Math.max(1, Number(query.page) || 1);
  const pageSize = Math.min(200, Math.max(1, Number(query.pageSize) || 50));
  const where = {};
  if (query.status) where.status = String(query.status).slice(0, 20);
  const keyword = String(query.keyword || '').trim().slice(0, 80);
  const res = await ctx.store.query('withdraws', {
    where,
    search: keyword ? { keyword, fields: ['id', 'userId', 'realNameMask'] } : undefined,
    orderBy: 'createdAt', orderDir: 'desc', limit: pageSize, offset: (page - 1) * pageSize
  });
  return {
    total: res.total, page, pageSize,
    items: res.items.map(w => ({ ...w, amountYuan: yuan(w.amountCents), taxYuan: yuan(w.taxCents), netYuan: yuan(w.netCents), statusLabel: withdrawStatusLabel(w.status) }))
  };
}

async function adminApproveWithdraw(ctx, actor, id, input, meta = {}) {
  const { store } = ctx;
  return store.transaction(async (tx) => {
    const w = await tx.get('withdraws', id);
    if (!w) throw notFound('提现申请不存在');
    if (w.status === 'approved' || w.status === 'paid' || w.status === 'paying') return { ok: true, idempotent: true, status: w.status };
    if (w.status !== 'pending') throw conflict('当前状态不可审核通过');
    const now = Date.now();
    const updated = await tx.update('withdraws', id, {
      status: 'approved', reviewedBy: actor.id, reviewReason: String(input.reason || '审核通过').slice(0, 200),
      timeline: [...(w.timeline || []), { status: 'approved', label: '审核通过', at: now }], updatedAt: now
    }, { expectedVersion: w._v });
    await tx.insert('notifications', newId('ntf'), { userId: w.userId, type: 'withdraw_approved', title: '提现已审核通过', content: `提现 ¥${yuan(w.amountCents)} 已进入打款队列`, read: false, createdAt: now });
    await audit(tx, { action: 'withdraw_approve', module: 'withdraw', actor, target: id, detail: { amountCents: w.amountCents, reason: input.reason || '' }, ip: meta.ip, requestId: meta.requestId });
    return { ok: true, status: updated.status };
  });
}

async function adminRejectWithdraw(ctx, actor, id, input, meta = {}) {
  const { store } = ctx;
  const reason = String(input.reason || '').trim();
  if (!reason) throw badRequest('驳回必须填写原因');
  return store.transaction(async (tx) => {
    const w = await tx.get('withdraws', id);
    if (!w) throw notFound('提现申请不存在');
    if (w.status === 'rejected') return { ok: true, idempotent: true };
    if (!['pending', 'approved'].includes(w.status)) throw conflict('当前状态不可驳回');
    const now = Date.now();
    const { cash } = await ensureAccounts(tx, w.userId, now);
    const newAvail = (cash.availableCents || 0) + w.amountCents;
    const newFrozen = Math.max(0, (cash.frozenCents || 0) - w.amountCents);
    await tx.update('cash_accounts', w.userId, { availableCents: newAvail, frozenCents: newFrozen, updatedAt: now }, { expectedVersion: cash._v });
    await insertCashFlow(tx, { userId: w.userId, type: 'withdraw_return', deltaCents: w.amountCents, balanceAfter: newAvail, refId: id, note: '提现驳回解冻退回' });
    const updated = await tx.update('withdraws', id, {
      status: 'rejected', reviewedBy: actor.id, reviewReason: reason.slice(0, 200), rejectedAt: now,
      timeline: [...(w.timeline || []), { status: 'rejected', label: '审核驳回', at: now, note: reason }], updatedAt: now
    }, { expectedVersion: w._v });
    await tx.insert('notifications', newId('ntf'), { userId: w.userId, type: 'withdraw_rejected', title: '提现被驳回', content: `提现 ¥${yuan(w.amountCents)} 已驳回并退回余额：${reason}`, read: false, createdAt: now });
    await audit(tx, { action: 'withdraw_reject', module: 'withdraw', actor, target: id, detail: { reason, amountCents: w.amountCents }, ip: meta.ip, requestId: meta.requestId });
    return { ok: true, status: updated.status };
  });
}

async function payWithdrawInternal(tx, w, actor, { success = true, reason = '', channelTxnId = '', allowManual = true, now = Date.now() } = {}) {
  if (w.status === 'paid') return { ok: true, idempotent: true, status: 'paid' };
  if (!['approved', 'paying'].includes(w.status)) throw conflict('当前状态不可打款');
  // 锁定用户行：同一用户多笔提现并发打款时串行更新税务台账与现金账户，避免累计预扣税丢失更新
  await tx.get('users', w.userId);
  const { cash } = await ensureAccounts(tx, w.userId, now);
  if (!success) {
    const newAvail = (cash.availableCents || 0) + w.amountCents;
    const newFrozen = Math.max(0, (cash.frozenCents || 0) - w.amountCents);
    await tx.update('cash_accounts', w.userId, { availableCents: newAvail, frozenCents: newFrozen, updatedAt: now }, { expectedVersion: cash._v });
    await insertCashFlow(tx, { userId: w.userId, type: 'withdraw_return', deltaCents: w.amountCents, balanceAfter: newAvail, refId: w.id, note: '打款失败解冻退回' });
    const updated = await tx.update('withdraws', w.id, {
      status: 'failed', failReason: String(reason || '打款失败').slice(0, 200), failedAt: now,
      timeline: [...(w.timeline || []), { status: 'failed', label: '打款失败 · 已解冻退回', at: now, note: reason }], updatedAt: now
    }, { expectedVersion: w._v });
    await tx.insert('notifications', newId('ntf'), { userId: w.userId, type: 'withdraw_failed', title: '提现打款失败', content: `提现 ¥${yuan(w.amountCents)} 打款失败，已解冻退回余额：${reason || '通道异常'}`, read: false, createdAt: now });
    await audit(tx, { action: 'withdraw_pay_failed', module: 'withdraw', actor, target: w.id, detail: { reason, amountCents: w.amountCents }, ip: null, requestId: null });
    return { ok: true, status: updated.status };
  }
  const providedTxn = String(channelTxnId || '').trim();
  if (providedTxn && !/^[A-Za-z0-9_.:-]{6,80}$/.test(providedTxn)) throw badRequest('渠道流水号格式不合法');
  if (!allowManual && !providedTxn) throw badRequest('正式环境打款必须提供真实渠道流水号 channelTxnId');
  const newFrozen = Math.max(0, (cash.frozenCents || 0) - w.amountCents);
  const newWithdrawn = (cash.totalWithdrawnCents || 0) + w.amountCents;
  await tx.update('cash_accounts', w.userId, { frozenCents: newFrozen, totalWithdrawnCents: newWithdrawn, updatedAt: now }, { expectedVersion: cash._v });
  await insertCashFlow(tx, { userId: w.userId, type: 'withdraw_paid', deltaCents: 0, balanceAfter: cash.availableCents || 0, refId: w.id, note: `提现已到账，实际打款 ¥${yuan(w.netCents)}` });
  // 税务台账：实际打款成功才确认累计收入
  const year = w.taxYear || yearOf(w.createdAt);
  const ledger = await getTaxLedger(tx, w.userId, year);
  const months = w.taxMonths || ledger.taxMonths || 1;
  const firstIncomeMonth = ledger.firstIncomeMonth || monthOf(now);
  const updatedLedger = {
    id: ledger.id, userId: w.userId, year,
    cumIncomeCents: (ledger.cumIncomeCents || 0) + w.amountCents,
    cumTaxCents: (ledger.cumTaxCents || 0) + w.taxCents,
    taxMonths: months, firstIncomeMonth, updatedAt: now
  };
  if (await tx.get('tax_records', ledger.id)) await tx.update('tax_records', ledger.id, updatedLedger, { expectedVersion: ledger._v });
  else await tx.insert('tax_records', ledger.id, { ...updatedLedger, type: 'ledger', createdAt: now });
  await tx.insert('tax_records', newId('tax'), {
    type: 'withholding', userId: w.userId, withdrawId: w.id, year, amountCents: w.amountCents, taxCents: w.taxCents, netCents: w.netCents,
    cumIncomeCents: updatedLedger.cumIncomeCents, cumTaxCents: updatedLedger.cumTaxCents, taxMonths: months,
    incomeType: 'personal_service', filingMethod: 'withholding', filingStatus: 'pending_report', createdAt: now
  });
  const updated = await tx.update('withdraws', w.id, {
    status: 'paid', paidAt: now, payChannelTxnId: providedTxn || `DEV${cryptoRandom(12)}`,
    timeline: [...(w.timeline || []), { status: 'paid', label: '已到账', at: now }], updatedAt: now
  }, { expectedVersion: w._v });
  await tx.insert('notifications', newId('ntf'), { userId: w.userId, type: 'withdraw_paid', title: '提现已到账', content: `提现 ¥${yuan(w.amountCents)} 已到账，实际到账 ¥${yuan(w.netCents)}（税前扣缴个税 ¥${yuan(w.taxCents)}）`, read: false, createdAt: now });
  await audit(tx, { action: 'withdraw_paid', module: 'withdraw', actor, target: w.id, detail: { amountCents: w.amountCents, taxCents: w.taxCents, netCents: w.netCents }, ip: null, requestId: null });
  return { ok: true, status: updated.status };
}
function cryptoRandom(n) { return require('node:crypto').randomBytes(n).toString('hex').toUpperCase(); }

async function adminPayWithdraw(ctx, actor, id, input, meta = {}) {
  return ctx.store.transaction(async (tx) => {
    const w = await tx.get('withdraws', id);
    if (!w) throw notFound('提现申请不存在');
    const review = await verifyDualReview(tx, actor, input, 'withdraw_pay', id);
    const res = await payWithdrawInternal(tx, w, actor, { success: input.success !== false, reason: input.reason || '', channelTxnId: input.channelTxnId || '', allowManual: ctx.config.allowManualPayout });
    await audit(tx, { action: 'withdraw_pay', module: 'withdraw', actor, target: id, detail: { success: input.success !== false, reason: input.reason || '', reviewerId: review.reviewer.id }, ip: meta.ip, requestId: meta.requestId });
    return res;
  });
}

async function createPayoutBatch(ctx, actor, input, meta = {}) {
  const hasIds = Array.isArray(input.ids) && input.ids.length > 0;
  if (!hasIds && input.all !== true) throw badRequest('批量打款需指定提现 ids，或明确传入 all=true 确认全量待打款');
  if (hasIds && input.ids.length > 200) throw badRequest('单批最多 200 笔，请分批创建');
  const pre = await ctx.store.query('withdraws', { where: { status: 'approved' }, orderBy: 'createdAt', orderDir: 'asc', limit: 201, offset: 0 });
  if (!hasIds && pre.items.length > 200) throw badRequest('待打款超过 200 笔，请分批创建批次，避免单批事务过大');
  const wanted = hasIds ? new Set(input.ids) : null;
  return ctx.store.transaction(async (tx) => {
    let list = [];
    for (const p of pre.items) {
      if (wanted && !wanted.has(p.id)) continue;
      const w = await tx.get('withdraws', p.id);
      if (w && w.status === 'approved' && !w.batchId) list.push(w);
    }
    if (!list.length) throw badRequest('没有可纳入批次的待打款提现');
    const now = Date.now();
    const batchId = newId('wb');
    let totalAmount = 0; let totalNet = 0; let totalTax = 0;
    for (const w of list) {
      totalAmount += w.amountCents; totalNet += w.netCents; totalTax += w.taxCents;
      await tx.update('withdraws', w.id, { batchId, updatedAt: now }, { expectedVersion: w._v });
    }
    const batch = await tx.insert('withdraw_batches', batchId, {
      batchNo: `B${new Date(now).toISOString().slice(0, 10).replace(/-/g, '')}${String(now % 10000).padStart(4, '0')}`,
      status: 'created', count: list.length, totalAmountCents: totalAmount, totalNetCents: totalNet, totalTaxCents: totalTax,
      withdrawIds: list.map(w => w.id), createdBy: actor.id, createdAt: now
    });
    await audit(tx, { action: 'create_payout_batch', module: 'withdraw', actor, target: batchId, detail: { count: list.length, totalAmount }, ip: meta.ip, requestId: meta.requestId });
    return batch;
  });
}

async function payPayoutBatch(ctx, actor, batchId, input = {}, meta = {}) {
  return ctx.store.transaction(async (tx) => {
    const batch = await tx.get('withdraw_batches', batchId);
    if (!batch) throw notFound('批次不存在');
    if (batch.status === 'paid') return { ok: true, idempotent: true, batch };
    const review = await verifyDualReview(tx, actor, input, 'payout_batch_pay', batchId);
    const now = Date.now();
    const results = [];
    for (const wid of batch.withdrawIds || []) {
      const w = await tx.get('withdraws', wid);
      if (!w) continue;
      if (w.status === 'paid') { results.push({ id: w.id, status: 'paid' }); continue; }
      const txnId = input.txnIds && input.txnIds[w.id] ? String(input.txnIds[w.id]) : '';
      const res = await payWithdrawInternal(tx, w, actor, { success: input.failIds && input.failIds.includes(w.id) ? false : true, reason: input.failIds && input.failIds.includes(w.id) ? (input.reason || '批次部分失败') : '', channelTxnId: txnId, allowManual: ctx.config.allowManualPayout, now });
      results.push({ id: w.id, status: res.status });
    }
    const updated = await tx.update('withdraw_batches', batchId, { status: 'paid', paidAt: now, paidBy: actor.id, results: results.map(r => ({ id: r.id, status: r.status })) }, { expectedVersion: batch._v });
    await audit(tx, { action: 'pay_payout_batch', module: 'withdraw', actor, target: batchId, detail: { count: results.length, reviewerId: review.reviewer.id }, ip: meta.ip, requestId: meta.requestId });
    return { ok: true, batch: updated, results };
  });
}

async function listWithdrawBatches(ctx) {
  const res = await ctx.store.query('withdraw_batches', { orderBy: 'createdAt', orderDir: 'desc', limit: 200, offset: 0 });
  return res.items.map(b => ({ ...b, totalAmountYuan: yuan(b.totalAmountCents), totalNetYuan: yuan(b.totalNetCents), totalTaxYuan: yuan(b.totalTaxCents) }));
}

async function listTaxRecords(ctx, query = {}) {
  const page = Math.max(1, Number(query.page) || 1);
  const pageSize = Math.min(200, Math.max(1, Number(query.pageSize) || 50));
  const where = {};
  if (query.userId) where.userId = String(query.userId).slice(0, 80);
  if (query.type) where.type = String(query.type).slice(0, 30);
  const res = await ctx.store.query('tax_records', { where, orderBy: 'createdAt', orderDir: 'desc', limit: pageSize, offset: (page - 1) * pageSize });
  return {
    total: res.total, page, pageSize,
    items: res.items.map(t => ({
      ...t, amountYuan: yuan(t.amountCents || 0), taxYuan: yuan(t.taxCents || 0), netYuan: yuan(t.netCents || 0),
      cumIncomeYuan: yuan(t.cumIncomeCents || 0), cumTaxYuan: yuan(t.cumTaxCents || 0)
    }))
  };
}

async function fundReconciliation(ctx) {
  const { store } = ctx;
  const [beanByType, adjustCredit, adjustDebit, beanAcc, cashAcc, exAgg, wdByStatus] = await Promise.all([
    store.aggregate('gold_bean_flows', { groupBy: 'type', sumFields: ['deltaBeans'] }),
    store.aggregate('gold_bean_flows', { where: { type: 'adjust' }, range: { deltaBeans: { gt: 0 } }, sumFields: ['deltaBeans'] }),
    store.aggregate('gold_bean_flows', { where: { type: 'adjust' }, range: { deltaBeans: { lt: 0 } }, sumFields: ['deltaBeans'] }),
    store.aggregate('gold_bean_accounts', { sumFields: ['availableBeans', 'pendingBeans', 'frozenBeans'] }),
    store.aggregate('cash_accounts', { sumFields: ['availableCents', 'frozenCents', 'totalExchangedCents', 'totalWithdrawnCents'] }),
    store.aggregate('exchange_records', { sumFields: ['amountCents'] }),
    store.aggregate('withdraws', { groupBy: 'status', sumFields: ['amountCents', 'netCents', 'taxCents'] })
  ]);
  const beanSums = Object.fromEntries(beanByType.groups.map(g => [g.key, g.sums.deltaBeans || 0]));
  const creditedBeans = beanSums.order_income || 0;
  const adjustedCredit = adjustCredit.sums.deltaBeans || 0;
  const adjustedDebit = Math.abs(adjustDebit.sums.deltaBeans || 0);
  const clawbackBeans = Math.abs(beanSums.refund_clawback || 0);
  const exchangedBeans = Math.abs(beanSums.exchange || 0);
  const availableBeansSum = beanAcc.sums.availableBeans || 0;
  const frozenBeansSum = beanAcc.sums.frozenBeans || 0;
  const expectedBeanRemain = creditedBeans + adjustedCredit - adjustedDebit - clawbackBeans - exchangedBeans;
  const beanDiff = expectedBeanRemain - availableBeansSum - frozenBeansSum;
  const cashAvailable = cashAcc.sums.availableCents || 0;
  const cashFrozen = cashAcc.sums.frozenCents || 0;
  const cashExchangedTotal = cashAcc.sums.totalExchangedCents || 0;
  const cashWithdrawnTotal = cashAcc.sums.totalWithdrawnCents || 0;
  const exTotal = exAgg.sums.amountCents || 0;
  const wdMap = Object.fromEntries(wdByStatus.groups.map(g => [g.key, g.sums]));
  const wdPaid = wdMap.paid ? wdMap.paid.amountCents || 0 : 0;
  const wdNetPaid = wdMap.paid ? wdMap.paid.netCents || 0 : 0;
  const taxPaid = wdMap.paid ? wdMap.paid.taxCents || 0 : 0;
  const wdFrozen = ['pending', 'approved', 'paying'].reduce((sum, key) => sum + ((wdMap[key] && wdMap[key].amountCents) || 0), 0);
  return {
    generatedAt: Date.now(),
    beans: {
      creditedBeans, adjustedCredit, adjustedDebit, clawbackBeans, exchangedBeans,
      availableBeansSum, frozenBeansSum, expectedRemain: expectedBeanRemain, diff: beanDiff,
      ok: beanDiff === 0
    },
    cash: {
      cashAvailableYuan: yuan(cashAvailable), cashFrozenYuan: yuan(cashFrozen),
      exchangesTotalYuan: yuan(exTotal), cashExchangedTotalYuan: yuan(cashExchangedTotal),
      withdrawalsPaidYuan: yuan(wdPaid), cashWithdrawnTotalYuan: yuan(cashWithdrawnTotal),
      withdrawalsFrozenYuan: yuan(wdFrozen), cashFrozenFromAccountsYuan: yuan(cashFrozen),
      taxPaidYuan: yuan(taxPaid), netPaidYuan: yuan(wdNetPaid),
      ok: exTotal === cashExchangedTotal && wdPaid === cashWithdrawnTotal && wdFrozen === cashFrozen,
      cashEquationCheck: { availablePlusWithdrawnPlusFrozen: cashAvailable + cashWithdrawnTotal + cashFrozen, exchanges: exTotal, diff: (cashAvailable + cashWithdrawnTotal + cashFrozen) - exTotal }
    }
  };
}

module.exports = {
  previewWithholding, withdrawPreview, createWithdraw, listUserWithdraws, adminListWithdraws,
  adminApproveWithdraw, adminRejectWithdraw, adminPayWithdraw, createPayoutBatch, payPayoutBatch,
  listWithdrawBatches, listTaxRecords, fundReconciliation, getTaxLedger
};
