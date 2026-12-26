'use strict';

/**
 * 佣金预估与实际到账佣金差异审计：
 * - 展示层用预估佣金（settle 前），结算层以渠道实际佣金（commissionSource=actual）为准；
 * - 实际回传后与预估基数比对，差异过大时写入订单标记、告警并对商品降权；
 * - 仅做风控与排序治理，不修改已入账快照金额（快照重算由 orders 现有流程负责）。
 */

const DEFAULT_SEVERE_RATIO = -0.3; // 实际佣金比预估低 30% 及以上视为显著差异
const DEFAULT_NOTICE_RATIO = 0.1; // 绝对偏差 >= 10% 记为一般差异

function evaluateCommissionDiff({ estimatedNetCents, actualNetCents, severeRatio = DEFAULT_SEVERE_RATIO, noticeRatio = DEFAULT_NOTICE_RATIO } = {}) {
  const est = Math.max(0, Math.round(Number(estimatedNetCents) || 0));
  const act = Math.max(0, Math.round(Number(actualNetCents) || 0));
  const diffCents = act - est;
  if (!(est > 0)) {
    return { level: 'none', diffCents, ratio: 0, severe: false, estimatedNetCents: est, actualNetCents: act };
  }
  const ratio = diffCents / est;
  const severe = ratio <= severeRatio;
  const level = severe ? 'severe' : (Math.abs(ratio) >= noticeRatio ? 'notice' : 'ok');
  return { level, diffCents, ratio: Math.round(ratio * 10000) / 10000, severe, estimatedNetCents: est, actualNetCents: act };
}

/** 商品佣金异常降权：只调整排序权重与风险标记，不改变商品价格与佣金基数 */
async function flagProductCommissionRisk(tx, productId, diff) {
  if (!productId || !diff || !diff.severe) return false;
  const product = await tx.get('products', productId);
  if (!product) return false;
  if (product.commissionRisk === 'severe' && product.commissionDiff && product.commissionDiff.actualNetCents === diff.actualNetCents) return false;
  const prevWeight = Number(product.sortWeight) || 100;
  const patch = {
    commissionRisk: 'severe',
    commissionDiff: diff,
    sortWeight: Math.max(1, Math.floor(prevWeight * 0.7)),
    commissionRiskAt: Date.now()
  };
  await tx.update('products', productId, patch, { expectedVersion: product._v });
  return true;
}

module.exports = { evaluateCommissionDiff, flagProductCommissionRisk, DEFAULT_SEVERE_RATIO, DEFAULT_NOTICE_RATIO };
