'use strict';

/**
 * 价格治理：美团会员/神券实付基准价 与 推荐位低价判定
 *
 * 背景：
 * - 美团联盟接口只返回团购售价（sellPrice）与门市原价（originalPrice），不提供用户个人的会员/神券后实付价；
 * - 商品上如存在显式采样/人工核验字段 meituanMemberPriceCents（美团会员/神券后实付价，单位分），优先使用；
 * - 否则按渠道策略配置的会员/神券折算比例（meituanMemberDiscountBps，默认 500 = 5%）估算基准价；
 * - 平台到手价 = 商品现金价 − 用户预计返现金豆（保持原有预估返现口径，不改为保底承诺）；
 * - 推荐位仅展示「平台到手价 < 美团会员/神券基准价」的美团系商品；未登录/员工无返现口径时不做该限制；
 * - 非美团系商品（京东/淘宝/抖音等）没有美团同款基准，不参与该价格门槛。
 */

function isMeituanComparable(product, platformLabel) {
  const label = String(platformLabel || (product && product.platform) || '');
  if (/美团|大众点评/.test(label)) return true;
  return !!(product && product.channelKey === 'meituan');
}

/** 美团会员/神券基准价（分）：显式核验价优先，其次按策略比例折算并限制最低不低于 5 折防止异常 */
function memberBenchmarkCents(product, policy) {
  const price = Math.max(0, Math.round(Number(product && product.priceCents) || 0));
  if (!price) return 0;
  const explicit = Math.round(Number(product && product.meituanMemberPriceCents) || 0);
  if (explicit > 0 && explicit <= price) return explicit;
  const raw = policy && policy.meituanMemberDiscountBps;
  const rawBps = (raw === undefined || raw === null || raw === '') ? NaN : Number(raw);
  const bps = Number.isFinite(rawBps) ? Math.min(3000, Math.max(0, Math.round(rawBps))) : 500;
  const floor = Math.max(1, Math.round(price * 0.5));
  return Math.max(floor, Math.round((price * (10000 - bps)) / 10000));
}

/**
 * 计算商品价格治理结果
 * @param {object} args
 * @param {object} args.product 原始商品文档
 * @param {string} [args.platformLabel] 对外平台名（美团/抖音…）
 * @param {number} args.priceCents 现金价（分）
 * @param {number} args.rebateCents 用户预计返现金豆折算（分，未登录/员工/不可返为 0）
 * @param {object} [args.policy] productPolicy 配置
 * @param {boolean} [args.userEligible] 当前用户是否具备返现口径（登录且非员工且该商品可返）
 */
function evaluatePriceGuard({ product, platformLabel, priceCents, rebateCents, policy, userEligible }) {
  const price = Math.max(0, Math.round(Number(priceCents) || 0));
  const rebate = Math.max(0, Math.round(Number(rebateCents) || 0));
  const finalPriceCents = Math.max(0, price - rebate);
  // 默认不隐藏（需后台策略显式开启），避免推荐位过滤把大量正常商品隐藏导致目录/列表残缺
  const enabled = !!(policy && policy.meituanPriceGuardEnabled === true);
  const base = {
    finalPriceCents,
    meituanPublicRefCents: price,
    meituanMemberRefCents: 0,
    priceVerdict: 'pass',
    recommendable: true
  };
  if (!enabled || !isMeituanComparable(product, platformLabel) || !(price > 0)) return base;
  const benchmark = memberBenchmarkCents(product, policy);
  base.meituanMemberRefCents = benchmark;
  // 未登录/员工账号没有个人到手价口径：不承诺“比美团低”，但也不因此隐藏商品，避免游客首屏空白
  if (!userEligible) {
    base.priceVerdict = 'unverified';
    base.recommendable = true;
    return base;
  }
  const pass = finalPriceCents < benchmark;
  base.priceVerdict = pass ? 'pass' : 'fail';
  base.recommendable = pass;
  return base;
}

module.exports = { isMeituanComparable, memberBenchmarkCents, evaluatePriceGuard };
