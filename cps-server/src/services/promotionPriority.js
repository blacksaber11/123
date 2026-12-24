'use strict';

/**
 * 活动商品优先规则（淘宝 / 京东 / 美团 / 抖音等电商与本地板块通用）
 *
 * 目标：把正在做活动的商品（有券、有补贴、平台活动标签、官方活动会场、标题活动词）排到用户浏览靠前位置，
 * 让用户集中看活动商品；同一活动等级内把净佣金更高的商品排前，兼顾转化率与平台佣金收益。
 * 规则只调整顺序，不隐藏任何商品。
 *
 * 活动判定（tier：3 超级活动 / 2 活动 / 1 轻微活动 / 0 普通；score 0-10）：
 * 1) 优惠券/补贴：couponCents > 0，按券额占售价比加分（≥10% 为超级活动，≥5% 加分）；
 * 2) 平台活动标签 promotionLabels（淘宝：官方8.8折 / 满1件9.53折 / 补贴3.61元 / 淘金币抵扣；京东：满1件享9.80折 / 店铺新客限时随机优惠）；
 * 3) 商品标签 tags 中的活动词（超补爆品、购新国补、百亿补贴、秒杀等）；
 * 4) 标题活动词（秒杀、限时、大促、直降、补贴、买1送1、双12/双旦等）；
 * 5) 官方活动会场标记 promoActivity / officialActivity / activityTag（后续官方活动商品同步可写入）。
 *
 * 平台差异：
 * - 淘宝：官方折扣 / 补贴 / 满件折 / 隐藏券权重最高；「淘金币频道抵扣」算轻微活动；纯「包邮」等售后词不算活动；
 * - 京东：券额占比 + 国补/超补/秒杀标签 + 满件折/新客券；
 * - 美团/本地生活：团购券、神券/红包、爆款/特价/秒杀；
 * - 抖音：按通用规则。
 */

// 纯售后/服务标签，不计为活动
const SERVICE_LABEL_RE = /^(包邮|运费险|7天无理由退货|正品保证|假一赔十|极速退款|次日达|送货上门|晚发必赔|坏单包赔|过敏包退|48小时发货|运费险|先用后付)$/;
// 平台活动标签/标题活动词
const ACT_LABEL_RE = /官方\s*\d+(?:\.\d+)?\s*折|补贴|立减|直降|满\s*\d+\s*件|满减|满\s*\d+\s*减\s*\d+|第\s*2\s*件|买\s*1\s*送\s*1|买一送一|超级红包|神券|秒杀|限时|抢购|大促|狂欢|双11|双12|双旦|年货|聚划算|淘抢购|爆款|超补|国补|百亿补贴|清仓|新客|优惠券|券/;
const TITLE_ACT_RE = /秒杀|限时|抢购|大促|狂欢|双11|双12|双旦|年货|聚划算|特价|爆款|清仓|直降|补贴|买一送一|买1送1|满减|特惠|折扣/;
const TAG_ACT_RE = /超补|国补|补贴|秒杀|百亿|爆款|特价|活动|直降|满减|限时|抢购/;

function asStringList(v) {
  if (!Array.isArray(v)) return [];
  return v.filter((x) => x !== undefined && x !== null && String(x).trim() !== '').map((x) => String(x).trim());
}

function shortLabel(text) {
  const s = String(text || '').replace(/^【|】$/g, '').replace(/\s+/g, ' ').trim();
  return s.length > 12 ? s.slice(0, 12) : s;
}

function fmtYuan(cents) {
  const n = Math.max(0, Number(cents) || 0) / 100;
  if (!Number.isFinite(n) || n <= 0) return '';
  return Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
}

function pickBestLabel(labels) {
  const ranked = labels.slice().sort((a, b) => {
    const w = (s) => {
      if (/官方\s*\d+(?:\.\d+)?\s*折/.test(s)) return 5;
      if (/补贴|超补|国补|百亿补贴/.test(s)) return 4;
      if (/满\s*\d+\s*件|满\s*\d+\s*减|立减|直降/.test(s)) return 3;
      if (/超级红包|神券|红包/.test(s)) return 3;
      if (/秒杀|限时|抢购/.test(s)) return 2;
      return 1;
    };
    return w(b) - w(a);
  });
  return ranked[0] || '';
}

/**
 * 计算单个商品的活动信息
 * @returns {{score:number, tier:number, label:string}}
 */
function promotionInfo(product) {
  const p = product || {};
  const labels = asStringList(p.promotionLabels);
  const tags = asStringList(p.tags);
  const title = String(p.title || '');
  const price = Math.max(0, Math.round(Number(p.priceCents) || 0));
  const coupon = Math.max(0, Math.round(Number(p.couponCents) || 0));
  const scene = String(p.scene || '');
  const channelKey = String(p.channelKey || '');
  // 美团本地生活商品的 couponCents = 门市价 − 团购价（几乎人人都有），不代表活动券，不参与活动评分
  const localMeituan = channelKey === 'meituan' || ['waimai', 'groupbuy', 'hotel', 'ticket', 'instant'].indexOf(scene) >= 0;
  const couponListCount = Array.isArray(p.couponList) ? p.couponList.length : 0;
  let score = 0;
  let label = '';
  const add = (n, lb) => {
    if (n > 0) score += n;
    if (lb && !label) label = shortLabel(lb);
  };
  // 1) 优惠券 / 补贴金额：券额占比 ≥10% 为超级活动，≥5% 加分（美团本地商品仅认 couponList 里的真实券）
  if (localMeituan) {
    if (couponListCount > 0) add(3, '有券');
  } else if (coupon > 0) {
    const ratio = price > 0 ? coupon / price : 0;
    const couponLabel = `券¥${fmtYuan(coupon)}`;
    if (ratio >= 0.1) add(5, couponLabel);
    else if (ratio >= 0.05) add(3, couponLabel);
    else add(2, couponLabel || '有券');
  }
  // 2) 平台活动标签（排除包邮等售后词；淘金币抵扣算轻微活动）
  const activeLabels = labels.filter((l) => !SERVICE_LABEL_RE.test(l) && ACT_LABEL_RE.test(l));
  const strongLabels = activeLabels.filter((l) => !/淘金币/.test(l));
  const coinLabels = activeLabels.filter((l) => /淘金币/.test(l));
  if (strongLabels.length) {
    const officialBonus = strongLabels.some((l) => /官方\s*\d+(?:\.\d+)?\s*折|补贴|超补|国补|百亿补贴|超级红包|神券/.test(l)) ? 1 : 0;
    add(Math.min(5, 1 + strongLabels.length + officialBonus), pickBestLabel(strongLabels));
  }
  if (coinLabels.length) add(1, '');
  // 3) 商品标签中的活动词
  const tagHits = tags.filter((t) => TAG_ACT_RE.test(t) && !/直连同步|7天无理由/.test(t));
  if (tagHits.length) add(Math.min(4, 2 + tagHits.length), tagHits[0]);
  // 4) 标题活动词
  if (TITLE_ACT_RE.test(title)) add(1, '活动');
  // 5) 官方活动会场商品标记（优先级最高）
  if (p.promoActivity || p.officialActivity || p.activityTag) {
    add(4, p.activityTag || '官方活动');
  }
  score = Math.min(10, score);
  const tier = score >= 5 ? 3 : (score >= 3 ? 2 : (score >= 1 ? 1 : 0));
  return { score, tier, label: tier >= 2 ? (label || '活动') : '' };
}

function netCentsOf(p) {
  const raw = p && (p.netCCents != null ? p.netCCents : p.cGrossCents);
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** 活动优先比较：活动等级高 → 活动分高 → 净佣金高 → 佣金比例高；返回负数表示 a 在前 */
function comparePromotion(a, b, ia, ib) {
  const pa = ia || promotionInfo(a);
  const pb = ib || promotionInfo(b);
  if (pa.tier !== pb.tier) return pb.tier - pa.tier;
  if (pa.score !== pb.score) return pb.score - pa.score;
  const na = netCentsOf(a);
  const nb = netCentsOf(b);
  if (na !== nb) return nb - na;
  const ra = Number((a && a.commissionRate) || 0);
  const rb = Number((b && b.commissionRate) || 0);
  return rb - ra;
}

/** 稳定排序：活动优先；同等级保持传入顺序（可再叠加上层既有排序） */
function sortByPromotion(list) {
  const arr = Array.isArray(list) ? list : [];
  const rows = arr.map((p, i) => ({ p, i, info: promotionInfo(p) }));
  rows.sort((x, y) => comparePromotion(x.p, y.p, x.info, y.info) || (x.i - y.i));
  return rows.map((r) => r.p);
}

function promoLabelOf(p) {
  return promotionInfo(p).label;
}

module.exports = {
  promotionInfo,
  comparePromotion,
  sortByPromotion,
  promoLabelOf,
  ACT_LABEL_RE,
  TITLE_ACT_RE
};
