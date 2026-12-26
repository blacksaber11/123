'use strict';

const { badRequest, forbidden, notFound, conflict, newId, yuan, startOfDayMs, endOfDayMs, monthKey } = require('../util');
const { calcWithholdingCents } = require('../domain/tax');
const { audit, getWithdrawRules, verifyDualReview } = require('./config');
const { ensureAccounts, insertCashFlow } = require('./finance');
const { notify } = require('./promoters');
const profitSharing = require('./profitSharing');
const wechatProfitSharing = require('../integrations/wechatProfitSharing');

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

async function createWithdraw(ctx, user, input, meta = {}, opts = {}) {
  const { store } = ctx;
  const partner = opts.partner || null;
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
      if (!fresh) throw notFound('用户不存在');
      if (fresh.role === 'employee' || fresh.isEmployee) throw forbidden('员工账号不支持提现，贡献佣金由所属组织统一结算');
      if (!fresh.realNameVerified) throw badRequest('请先完成实名认证');
      if (fresh.riskStatus === 'frozen' || fresh.riskStatus === 'banned') throw forbidden('账号存在风控限制，暂不可提现');
      // 提现前必须已绑定微信账户成为分账接收方（微信支付分账参数已配置时强制校验）
      if (wechatProfitSharing.isConfigured(ctx.config)) {
        const receiverRec = await tx.get(profitSharing.RECEIVER_TABLE, fresh.id);
        if (!receiverRec || receiverRec.status !== 'added') {
          throw badRequest('请先绑定微信账户后再发起提现');
        }
      }
      const existingIdem = await tx.get('idempotency_keys', idemId);
      if (existingIdem) {
        if (existingIdem.status === 'done') return existingIdem.response;
        throw conflict('提现请求处理中');
      }
      // 合作伙伴管理端提现：登录密码二次确认（单人操作 + 审计留痕，取消双人复核）
      if (partner) {
        const { partnerActorOf, verifyActorPasswordInTx } = require('./accounts');
        await verifyActorPasswordInTx(tx, partnerActorOf(partner), input.confirmPassword || input.payPassword || input.password || '',
          { action: 'partner_withdraw_apply', target: fresh.id, meta, audience: 'partner' });
      }
      // 同一用户同一时间只允许一笔处理中提现（待审核 / 待打款 / 打款中），防止重复申请重复冻结
      const inFlight = (await tx.findBy('withdraws', 'userId', fresh.id)).filter(w => ['pending', 'approved', 'paying'].includes(w.status));
      if (inFlight.length) throw conflict('您有一笔提现正在处理中，请等待完成后再申请');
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
      const preview = await previewWithholding({ store: tx }, fresh, amount);
      const todayValid = todays.filter(w => !['rejected', 'failed', 'cancelled'].includes(w.status));
      // 单用户单日累计上限（按净额累计；驳回/失败/撤销不计入）
      const todayNetSum = todayValid.reduce((s, w) => s + (w.netCents || 0), 0);
      if (rules.dailyMaxAmountCents && todayNetSum + preview.netCents > rules.dailyMaxAmountCents) {
        throw badRequest(`单日累计提现上限 ¥${yuan(rules.dailyMaxAmountCents)}，今日剩余可提 ¥${yuan(Math.max(0, rules.dailyMaxAmountCents - todayNetSum))}`);
      }
      const todaySum = todayValid.reduce((s, w) => s + (w.amountCents || 0), 0);
      const autoLimit = rules.dailyAutoApproveThresholdCents;
      let auto = false;
      if (rules.approvalMode === 'auto') auto = true;
      else if (rules.approvalMode === 'human') auto = false;
      // 单日累计达到大额复核阈值（默认 5,000 元）即转人工审核 + 双人复核
      else auto = (todaySum + amount) < autoLimit;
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
        applyChannel: partner ? 'partner' : 'user',
        partnerAccountId: partner ? partner.id : null,
        orgType: partner ? (partner.partnerRole || partner.ownerType || null) : null,
        orgId: partner ? (partner.orgId || null) : null,
        userRole: fresh.role || 'normal',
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
      await audit(tx, { action: 'withdraw_create', module: 'withdraw', actor: partner ? { type: 'partner', id: partner.id, name: partner.name || partner.username, role: partner.partnerRole || partner.role } : { type: 'user', id: fresh.id, name: fresh.nickname, role: 'user' }, target: doc.id, detail: { amountCents: amount, taxCents: preview.taxCents, auto, applyChannel: partner ? 'partner' : 'user' }, ip: meta.ip, requestId: meta.requestId });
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
  return { pending: '待审核', approved: '待打款', paying: '打款中', paid: '已到账', rejected: '已驳回', failed: '打款失败', cancelled: '已撤销' }[s] || s;
}

/** 后台提现筛选条件：状态 / 用户 / 关键字 / 时间范围（epoch 毫秒，兼容起始/结束命名） */
function buildWithdrawQueryFilter(query = {}) {
  const where = {};
  if (query.status) where.status = String(query.status).slice(0, 20);
  if (query.userId) where.userId = String(query.userId).slice(0, 80);
  if (query.channel && ['user', 'partner'].includes(String(query.channel))) where.applyChannel = String(query.channel);
  const start = Number(query.start || query.startAt);
  const end = Number(query.end || query.endAt);
  const range = {};
  if (Number.isFinite(start) && start > 0) range.createdAt = { ...(range.createdAt || {}), gte: start };
  if (Number.isFinite(end) && end > 0) range.createdAt = { ...(range.createdAt || {}), lt: end };
  const keyword = String(query.keyword || '').trim().slice(0, 80);
  return { where, range: Object.keys(range).length ? range : undefined, search: keyword ? { keyword, fields: ['id', 'userId', 'realNameMask'] } : undefined };
}

async function adminListWithdraws(ctx, query = {}) {
  const page = Math.max(1, Number(query.page) || 1);
  const pageSize = Math.min(200, Math.max(1, Number(query.pageSize) || 50));
  const res = await ctx.store.query('withdraws', {
    ...buildWithdrawQueryFilter(query),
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
    // 提现审核：单人可操作，需登录密码二次确认并写审计（取消双人复核）
    await verifyDualReview(tx, actor, input, 'withdraw_approve', id);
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
    await verifyDualReview(tx, actor, input, 'withdraw_reject', id);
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

/** 用户撤销待审核提现：仅待审核可撤销，金额全额解冻退回可用余额，禁止重复撤销 */
async function cancelWithdraw(ctx, user, id, input = {}, meta = {}) {
  const { store } = ctx;
  return store.transaction(async (tx) => {
    const w = await tx.get('withdraws', id);
    if (!w || w.userId !== user.id) throw notFound('提现申请不存在');
    if (w.status === 'cancelled') throw conflict('提现申请已撤销，请勿重复操作');
    if (w.status !== 'pending') throw conflict(`仅待审核提现可撤销，当前状态：${withdrawStatusLabel(w.status)}`);
    const now = Date.now();
    const { cash } = await ensureAccounts(tx, w.userId, now);
    const newAvail = (cash.availableCents || 0) + w.amountCents;
    const newFrozen = Math.max(0, (cash.frozenCents || 0) - w.amountCents);
    await tx.update('cash_accounts', w.userId, { availableCents: newAvail, frozenCents: newFrozen, updatedAt: now }, { expectedVersion: cash._v });
    await insertCashFlow(tx, { userId: w.userId, type: 'withdraw_return', deltaCents: w.amountCents, balanceAfter: newAvail, refId: id, note: '用户撤销提现解冻退回' });
    const updated = await tx.update('withdraws', id, {
      status: 'cancelled', cancelledAt: now,
      timeline: [...(w.timeline || []), { status: 'cancelled', label: '用户撤销', at: now, note: String(input.reason || '用户主动撤销').slice(0, 200) }], updatedAt: now
    }, { expectedVersion: w._v });
    await tx.insert('notifications', newId('ntf'), { userId: w.userId, type: 'withdraw_cancelled', title: '提现申请已撤销', content: `提现 ¥${yuan(w.amountCents)} 已撤销，金额已退回可用余额`, read: false, createdAt: now });
    await audit(tx, { action: 'withdraw_cancel', module: 'withdraw', actor: { type: 'user', id: user.id, name: user.nickname, role: 'user' }, target: id, detail: { amountCents: w.amountCents }, ip: meta.ip, requestId: meta.requestId });
    return { ok: true, status: updated.status, amountYuan: yuan(w.amountCents), cashAvailableYuan: yuan(newAvail) };
  });
}

async function payWithdrawInternal(tx, w, actor, { success = true, reason = '', channelTxnId = '', voucher = '', paidAmountCents, paidAt, allowManual = true, payChannel = '', extraFields = {}, now = Date.now() } = {}) {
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
      ...(payChannel ? { payoutChannel: payChannel } : {}),
      ...(extraFields || {}),
      timeline: [...(w.timeline || []), { status: 'failed', label: '打款失败 · 已解冻退回', at: now, note: reason }], updatedAt: now
    }, { expectedVersion: w._v });
    await tx.insert('notifications', newId('ntf'), { userId: w.userId, type: 'withdraw_failed', title: '提现打款失败', content: `提现 ¥${yuan(w.amountCents)} 打款失败，已解冻退回余额：${reason || '通道异常'}`, read: false, createdAt: now });
    await audit(tx, { action: 'withdraw_pay_failed', module: 'withdraw', actor, target: w.id, detail: { reason, amountCents: w.amountCents }, ip: null, requestId: null });
    return { ok: true, status: updated.status };
  }
  const providedTxn = String(channelTxnId || '').trim();
  if (providedTxn && !/^[A-Za-z0-9_.:-]{6,80}$/.test(providedTxn)) throw badRequest('渠道流水号格式不合法');
  if (!allowManual && !providedTxn) throw badRequest('正式环境打款必须提供真实渠道流水号 channelTxnId');
  // 回填打款信息核销：实付金额必须与应打款净额一致；凭证/打款时间可回填，缺省取当前时间
  if (paidAmountCents !== undefined && paidAmountCents !== null && paidAmountCents !== '' && Math.round(Number(paidAmountCents)) !== w.netCents) {
    throw badRequest('打款金额与应打款金额不一致，无法核销');
  }
  const paidTimeMs = paidAt !== undefined && paidAt !== null && Number(paidAt) > 0 ? Number(paidAt) : now;
  const payVoucher = String(voucher || '').trim().slice(0, 300);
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
    status: 'paid', paidAt: paidTimeMs, paidAmountCents: w.netCents, payVoucher, payChannelTxnId: providedTxn || `DEV${cryptoRandom(12)}`,
    ...(payChannel ? { payoutChannel: payChannel } : {}),
    ...(extraFields || {}),
    timeline: [...(w.timeline || []), { status: 'paid', label: '已到账', at: now }], updatedAt: now
  }, { expectedVersion: w._v });
  await tx.insert('notifications', newId('ntf'), { userId: w.userId, type: 'withdraw_paid', title: '提现已到账', content: `提现 ¥${yuan(w.amountCents)} 已到账，实际到账 ¥${yuan(w.netCents)}（税前扣缴个税 ¥${yuan(w.taxCents)}）`, read: false, createdAt: now });
  await audit(tx, { action: 'withdraw_paid', module: 'withdraw', actor, target: w.id, detail: { amountCents: w.amountCents, taxCents: w.taxCents, netCents: w.netCents, channelTxnId: providedTxn || null, voucher: payVoucher || null, paidAt: paidTimeMs }, ip: null, requestId: null });
  return { ok: true, status: updated.status };
}
function cryptoRandom(n) { return require('node:crypto').randomBytes(n).toString('hex').toUpperCase(); }

async function adminPayWithdraw(ctx, actor, id, input, meta = {}) {
  return ctx.store.transaction(async (tx) => {
    const w = await tx.get('withdraws', id);
    if (!w) throw notFound('提现申请不存在');
    const review = await verifyDualReview(tx, actor, input, 'withdraw_pay', id);
    const res = await payWithdrawInternal(tx, w, actor, {
      success: input.success !== false, reason: input.reason || '', channelTxnId: input.channelTxnId || '',
      voucher: input.voucher || '', paidAmountCents: input.paidAmountCents, paidAt: input.paidAt, allowManual: ctx.config.allowManualPayout
    });
    await audit(tx, { action: 'withdraw_pay', module: 'withdraw', actor, target: id, detail: { success: input.success !== false, reason: input.reason || '', reviewerId: review.reviewer.id, channelTxnId: input.channelTxnId || null, voucher: input.voucher || null }, ip: meta.ip, requestId: meta.requestId });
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

/* ============ 微信商家转账自动打款 ============ */

function payoutSystemActor() {
  return { type: 'system', id: 'auto_payout', name: '自动打款', role: 'system' };
}

async function findWithdrawByOutBillNo(ctx, outBillNo) {
  const list = await ctx.store.findBy('withdraws', 'outBillNo', outBillNo);
  if (list && list.length) return list[0];
  const byId = await ctx.store.get('withdraws', outBillNo);
  return byId || null;
}

/**
 * 应用微信打款结果（任务轮询与微信回调共用）：
 * - success：核销提现、写税务台账、通知到账，复用 payWithdrawInternal
 * - failed：解冻退回余额并写失败原因
 * - processing：保持/置为 paying，等待回调或下次轮询
 */
async function applyWechatTransferEvent(ctx, evt = {}, actor = payoutSystemActor()) {
  const wechatTransfer = require('../integrations/wechatTransfer');
  const outBillNo = String(evt.outBillNo || '').trim();
  if (!outBillNo) throw badRequest('缺少商户打款单号');
  const found = await findWithdrawByOutBillNo(ctx, outBillNo);
  if (!found) return { ok: false, reason: 'withdraw_not_found', outBillNo };
  const state = wechatTransfer.normalizeState(evt.state);
  const rawState = String(evt.state || '').toUpperCase();
  return ctx.store.transaction(async (tx) => {
    const w = await tx.get('withdraws', found.id);
    if (!w) return { ok: false, reason: 'withdraw_not_found', outBillNo };
    if (w.status === 'paid') return { ok: true, idempotent: true, status: 'paid' };
    if (state === 'success') {
      if (w.status === 'failed' || w.status === 'rejected' || w.status === 'cancelled') {
        return { ok: true, idempotent: true, status: w.status };
      }
      const txnId = String(evt.transferBillNo || w.payChannelTxnId || w.outBillNo || w.id).trim();
      const res = await payWithdrawInternal(tx, w, actor, {
        success: true, channelTxnId: txnId, paidAmountCents: w.netCents, allowManual: true,
        payChannel: 'wechat_transfer',
        extraFields: { wechatTransferState: rawState || 'SUCCESS', payoutChannel: 'wechat_transfer', outBillNo: w.outBillNo || outBillNo },
        now: Date.now()
      });
      return { ...res, outBillNo, transferBillNo: txnId };
    }
    if (state === 'failed') {
      if (w.status === 'failed') return { ok: true, idempotent: true, status: 'failed' };
      if (!['approved', 'paying'].includes(w.status)) return { ok: true, idempotent: true, status: w.status };
      const reason = String(evt.failReason || '微信商家转账失败').slice(0, 180);
      const res = await payWithdrawInternal(tx, w, actor, {
        success: false, reason, payChannel: 'wechat_transfer',
        extraFields: { wechatTransferState: rawState || 'FAIL', payoutChannel: 'wechat_transfer', outBillNo: w.outBillNo || outBillNo },
        now: Date.now()
      });
      return { ...res, outBillNo };
    }
    // processing / WAIT_USER_CONFIRM / ACCEPTED / TRANSFERING 等中间态
    if (!['approved', 'paying'].includes(w.status)) return { ok: true, idempotent: true, status: w.status };
    const now = Date.now();
    const timeline = Array.isArray(w.timeline) ? w.timeline : [];
    const nextTimeline = w.status === 'approved'
      ? [...timeline, { status: 'paying', label: '微信打款处理中', at: now }]
      : timeline;
    await tx.update('withdraws', w.id, {
      status: 'paying', payoutChannel: 'wechat_transfer',
      outBillNo: w.outBillNo || outBillNo,
      payChannelTxnId: evt.transferBillNo || w.payChannelTxnId || null,
      wechatTransferState: rawState || 'PROCESSING',
      timeline: nextTimeline, updatedAt: now
    }, { expectedVersion: w._v });
    return { ok: true, status: 'paying', state: rawState || 'PROCESSING', outBillNo };
  });
}

function tallyPayoutResult(summary, applied) {
  if (!applied) return;
  if (applied.status === 'paid') summary.paid += 1;
  else if (applied.status === 'failed') summary.failed += 1;
  else if (applied.status === 'paying') summary.processing += 1;
}

/**
 * 自动打款主流程（后台开关关闭或微信支付参数未配置时直接跳过）：
 * 1. 处理上一轮处于「打款中」的微信转账单：查询结果（查不到则用同一商户单号重试发起，微信侧幂等）
 * 2. 扫描「待打款」提现单：金额不超过自动打款阈值、未进入人工批次、用户有 openid → 发起微信商家转账
 */
async function runAutoWechatPayout(ctx, opts = {}) {
  const wechatTransfer = require('../integrations/wechatTransfer');
  const rules = await getWithdrawRules(ctx.store);
  if (!rules.autoPayoutEnabled) return { skipped: true, reason: 'auto_payout_disabled' };
  const missing = wechatTransfer.missingFields(ctx.config);
  if (missing.length) return { skipped: true, reason: 'wechat_not_configured', missing };
  const actor = payoutSystemActor();
  const limit = Math.max(1, Math.min(50, Number(opts.limit) || 10));
  const maxCents = Number(rules.autoPayoutMaxCents) > 0 ? Number(rules.autoPayoutMaxCents) : 50000;
  const summary = { skipped: false, processed: 0, paid: 0, processing: 0, failed: 0, skippedCount: 0, errors: [] };
  const pushError = (id, error) => { if (summary.errors.length < 10) summary.errors.push({ id, error: String(error || '').slice(0, 200) }); };

  async function startTransfer(w, user) {
    summary.processed += 1;
    const outBillNo = w.outBillNo || wechatTransfer.buildOutBillNo(w);
    try {
      const res = await wechatTransfer.createTransfer(ctx.config, {
        outBillNo, openid: user && user.openid, amountCents: w.netCents, remark: '推广佣金提现'
      });
      return await applyWechatTransferEvent(ctx, {
        outBillNo: res.outBillNo || outBillNo, state: res.state, transferBillNo: res.transferBillNo, failReason: res.failReason
      }, actor);
    } catch (e) {
      if (e && e.permanent) {
        // 明确被微信拒绝（参数/余额/账户等问题）：按失败处理并解冻退回
        return applyWechatTransferEvent(ctx, { outBillNo, state: 'FAIL', failReason: e.message }, actor);
      }
      // 超时/5xx/限流：结果未知，保持打款中，下一轮用同一商户单号查询或重试
      pushError(w.id, e && e.message);
      return { ok: true, status: 'paying', state: 'UNKNOWN', outBillNo };
    }
  }

  // 1) 续查「打款中」的微信转账单
  const paying = await ctx.store.query('withdraws', {
    where: { status: 'paying', payoutChannel: 'wechat_transfer' },
    orderBy: 'createdAt', orderDir: 'asc', limit, offset: 0
  });
  for (const item of paying.items) {
    try {
      const w = await ctx.store.get('withdraws', item.id);
      if (!w || w.status !== 'paying') continue;
      const outBillNo = w.outBillNo || wechatTransfer.buildOutBillNo(w);
      let result;
      try {
        result = await wechatTransfer.queryTransfer(ctx.config, outBillNo);
      } catch (e) {
        if (!e.notFound) throw e;
        // 上次发起可能未送达微信：用同一商户单号重试发起（微信侧按 out_bill_no 幂等）
        const user = await ctx.store.get('users', w.userId);
        const applied = await startTransfer({ ...w, outBillNo }, user);
        tallyPayoutResult(summary, applied);
        continue;
      }
      summary.processed += 1;
      const applied = await applyWechatTransferEvent(ctx, {
        outBillNo: result.outBillNo || outBillNo, state: result.state, transferBillNo: result.transferBillNo, failReason: result.failReason
      }, actor);
      tallyPayoutResult(summary, applied);
    } catch (e) {
      if (e && e.permanent) {
        const w = await ctx.store.get('withdraws', item.id);
        if (w) {
          const applied = await applyWechatTransferEvent(ctx, { outBillNo: w.outBillNo || w.id, state: 'FAIL', failReason: e.message }, actor);
          tallyPayoutResult(summary, applied);
        }
      } else {
        pushError(item.id, e && e.message);
        summary.processing += 1;
      }
    }
  }

  // 2) 发起新的自动打款
  const approved = await ctx.store.query('withdraws', {
    where: { status: 'approved' }, orderBy: 'createdAt', orderDir: 'asc', limit: Math.max(limit * 5, 50), offset: 0
  });
  let started = 0;
  for (const item of approved.items) {
    if (started >= limit) break;
    const w = item;
    if (w.batchId) continue;
    if (w.payoutMethod && w.payoutMethod !== 'wechat') continue;
    if (Number(w.amountCents) > maxCents) { summary.skippedCount += 1; continue; }
    if (w.autoPayoutBlockedReason) { summary.skippedCount += 1; continue; }
    if (!Number(w.netCents) || w.netCents <= 0) { summary.skippedCount += 1; continue; }
    const user = await ctx.store.get('users', w.userId);
    if (!user || !user.openid) {
      summary.skippedCount += 1;
      try {
        await ctx.store.transaction(async (tx) => {
          const fresh = await tx.get('withdraws', w.id);
          if (fresh && fresh.status === 'approved') {
            await tx.update('withdraws', fresh.id, { autoPayoutBlockedReason: '用户缺少 openid，无法微信打款，请人工处理', updatedAt: Date.now() }, { expectedVersion: fresh._v });
          }
        });
      } catch {}
      pushError(w.id, '用户缺少 openid');
      continue;
    }
    const outBillNo = wechatTransfer.buildOutBillNo(w);
    const claimed = await ctx.store.transaction(async (tx) => {
      const fresh = await tx.get('withdraws', w.id);
      if (!fresh || fresh.status !== 'approved' || fresh.batchId) return null;
      const now = Date.now();
      await tx.update('withdraws', fresh.id, {
        status: 'paying', payoutChannel: 'wechat_transfer', outBillNo,
        wechatTransferState: 'CREATING',
        timeline: [...(fresh.timeline || []), { status: 'paying', label: '发起微信打款', at: now }],
        updatedAt: now
      }, { expectedVersion: fresh._v });
      return { ...fresh, outBillNo, status: 'paying' };
    });
    if (!claimed) { summary.skippedCount += 1; continue; }
    started += 1;
    const applied = await startTransfer(claimed, user);
    tallyPayoutResult(summary, applied);
  }

  return summary;
}

async function fundReconciliation(ctx) {
  const { store } = ctx;
  const [beanByType, adjustCredit, adjustDebit, beanAcc, cashAcc, exAgg, wdByStatus, cashByType] = await Promise.all([
    store.aggregate('gold_bean_flows', { groupBy: 'type', sumFields: ['deltaBeans'] }),
    store.aggregate('gold_bean_flows', { where: { type: 'adjust' }, range: { deltaBeans: { gt: 0 } }, sumFields: ['deltaBeans'] }),
    store.aggregate('gold_bean_flows', { where: { type: 'adjust' }, range: { deltaBeans: { lt: 0 } }, sumFields: ['deltaBeans'] }),
    store.aggregate('gold_bean_accounts', { sumFields: ['availableBeans', 'pendingBeans', 'frozenBeans'] }),
    store.aggregate('cash_accounts', { sumFields: ['availableCents', 'frozenCents', 'totalExchangedCents', 'totalWithdrawnCents'] }),
    store.aggregate('exchange_records', { sumFields: ['amountCents'] }),
    store.aggregate('withdraws', { groupBy: 'status', sumFields: ['amountCents', 'netCents', 'taxCents'] }),
    store.aggregate('cash_flows', { groupBy: 'type', sumFields: ['deltaCents'] })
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
  const cashSums = Object.fromEntries(cashByType.groups.map(g => [g.key, g.sums.deltaCents || 0]));
  // 退款冲正不足部分会从现金余额扣回（refund_clawback）；后续金豆入账抵扣欠款计入 debt_offset，对账需一并还原
  const refundClawbackCents = Math.abs(cashSums.refund_clawback || 0);
  const debtOffsetCents = cashSums.debt_offset || 0;
  const cashEquationDiff = (cashAvailable + cashWithdrawnTotal + cashFrozen + refundClawbackCents - debtOffsetCents) - exTotal;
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
      refundClawbackYuan: yuan(refundClawbackCents), debtOffsetYuan: yuan(debtOffsetCents),
      cashEquationCheck: {
        availablePlusWithdrawnPlusFrozen: cashAvailable + cashWithdrawnTotal + cashFrozen,
        refundClawback: refundClawbackCents, debtOffset: debtOffsetCents,
        exchanges: exTotal, diff: cashEquationDiff
      }
    }
  };
}

module.exports = {
  previewWithholding, withdrawPreview, createWithdraw, cancelWithdraw, listUserWithdraws, adminListWithdraws,
  buildWithdrawQueryFilter, adminApproveWithdraw, adminRejectWithdraw, adminPayWithdraw, createPayoutBatch, payPayoutBatch,
  listWithdrawBatches, listTaxRecords, fundReconciliation, getTaxLedger,
  applyWechatTransferEvent, runAutoWechatPayout
};
