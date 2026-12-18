'use strict';

/**
 * 个人劳务报酬累计预扣法（金额均以分为单位）。
 * 累计费用 = 累计收入 × 20%；累计减除费用 = 5000 元/月 × 当年月份数；3%–45% 七级预扣率与速算扣除数。
 * 本期应预扣 = 累计应纳税额 - 累计已预扣；本期预扣不超过本次税前金额。
 */
const BRACKETS = [
  { upper: 3600000, rate: 0.03, deduct: 0 },
  { upper: 14400000, rate: 0.10, deduct: 252000 },
  { upper: 30000000, rate: 0.20, deduct: 1692000 },
  { upper: 42000000, rate: 0.25, deduct: 3192000 },
  { upper: 66000000, rate: 0.30, deduct: 5292000 },
  { upper: 96000000, rate: 0.35, deduct: 8592000 },
  { upper: Infinity, rate: 0.45, deduct: 18192000 }
];
const MONTHLY_DEDUCTION_CENTS = 500000;

function calcWithholdingCents(amountCents, ledger = {}) {
  const amount = Math.max(0, Math.round(Number(amountCents) || 0));
  const prevIncome = Math.max(0, Math.round(Number(ledger.cumIncomeCents) || 0));
  const prevTax = Math.max(0, Math.round(Number(ledger.cumTaxCents) || 0));
  const months = Math.max(1, Math.floor(Number(ledger.taxMonths) || 1));
  const cumIncome = prevIncome + amount;
  const cumFee = Math.round(cumIncome * 0.2);
  const cumDeduct = MONTHLY_DEDUCTION_CENTS * months;
  const taxable = Math.max(0, cumIncome - cumFee - cumDeduct);
  const bracket = BRACKETS.find(b => taxable <= b.upper) || BRACKETS[BRACKETS.length - 1];
  const cumTax = Math.max(0, Math.round(taxable * bracket.rate - bracket.deduct));
  const tax = Math.min(amount, Math.max(0, cumTax - prevTax));
  return {
    amountCents: amount,
    taxCents: tax,
    netCents: amount - tax,
    cumIncomeCents: cumIncome,
    cumTaxCents: cumTax,
    cumFeeCents: cumFee,
    cumDeductCents: cumDeduct,
    taxableCents: taxable,
    taxMonths: months
  };
}

module.exports = { calcWithholdingCents, BRACKETS, MONTHLY_DEDUCTION_CENTS };
