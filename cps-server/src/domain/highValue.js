'use strict';

/**
 * 高返 / 新客奖励活动识别。
 * 仅用于服务端筛选、排序与前端“高返 / 新客礼 / 霸王餐”等标签，
 * 不向前端透出具体返佣比例或内部结算字段。
 */
const HIGH_VALUE_ACT_IDS = new Set([
  // 霸王餐 / 试吃 / 免单 / 神券包 / 赏金红包 / 私域拉新
  138, 39, 112, 59, 15, 89, 100, 28, 82, 106, 130,
  // CPA 拉新 / 新客固定奖励
  18, 24, 35, 44, 49, 53, 63, 67, 87, 95, 155, 156, 11,
  // 酒店闪促 / 高星酒店 / 门票 / 度假
  21, 29, 30, 79, 83, 91, 113, 120, 141, 143, 146, 62, 144, 148, 54,
  // 其他高返：会员卡券 / 寄件 / 电影票 / 本地生活
  50, 98, 122, 76, 80, 132, 27
]);

// 个别活动标题 / 描述中没有明确品牌，按上游真实跳转目标/分类补齐真实平台名（不使用聚合渠道统称）
const PLATFORM_OVERRIDES = { 15: '美团', 28: '美团', 95: '同程', 27: '美团', 54: '美团', 82: '美团', 106: '美团' };
// 高返活动归入更贴近用户理解的场景，便于和场景内的券放在一起展示
const SCENE_OVERRIDES = { 15: 'waimai', 89: 'waimai', 100: 'waimai', 35: 'groupbuy', 27: 'groupbuy', 21: 'hotel' };

const BENEFIT_GROUP_ORDER = [
  { key: 'bwc', name: '霸王餐 / 试吃' },
  { key: 'coupon', name: '免单卡 / 神券包 / 红包' },
  { key: 'cpa', name: '新客拉新奖励' },
  { key: 'ride', name: '打车 / 代驾 / 出行' },
  { key: 'hotel', name: '酒店闪促 / 门票' },
  { key: 'movie', name: '电影票 / 会员卡券 / 寄件' },
  { key: 'groupbuy', name: '本地生活 / 连锁餐饮' },
  { key: 'other', name: '更多高返福利' }
];

/** 用户端活动文案清理：去掉聚合渠道统称与内部推广术语，保留真实权益描述 */
function cleanActivityText(s) {
  return String(s || '')
    .replace(/聚推客|合作平台/g, '')
    .replace(/\s*[（(]?\s*\+\s*(?:CPA|CPS)\s*[）)]?/gi, '')
    .replace(/\s*[（(]?\s*(?:CPA|CPS)\s*\+\s*[）)]?/gi, '+')
    .replace(/\s*[（(]?\s*(?:CPA|CPS)\s*[）)]?/gi, '')
    .replace(/高佣/g, '高返')
    .replace(/返佣/g, '返利')
    .replace(/高返专属/g, '专属')
    .replace(/\+{2,}/g, '+')
    .replace(/^\s*[+＋]\s*|\s*[+＋]\s*$/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function actIdOf(a) {
  const n = Number(a && a.actId);
  return Number.isFinite(n) ? n : 0;
}

function platformOverrideFor(a) {
  return PLATFORM_OVERRIDES[actIdOf(a)] || '';
}

function sceneOverrideFor(a) {
  return SCENE_OVERRIDES[actIdOf(a)] || '';
}

function isHighValueActivity(a) {
  if (!a) return false;
  if (a.highValue === true) return true;
  const id = actIdOf(a);
  if (HIGH_VALUE_ACT_IDS.has(id)) return true;
  const rate = String(a.commissionRate || '');
  const title = String(a.title || '');
  if (/CPA/i.test(rate)) return true;
  if (/元\s*\/?\s*人|最高\s*\d+(\.\d+)?\s*元/.test(rate)) return true;
  if (/霸王餐|试吃|赏金|免单|神券包/.test(title)) return true;
  return false;
}

/** 用户端可见的福利标签：只描述权益类型，不出现比例或佣金字样 */
function rewardLabelOf(a) {
  if (!isHighValueActivity(a)) return '';
  const title = String((a && a.title) || '');
  const rate = String((a && a.commissionRate) || '');
  if (/霸王餐/.test(title)) return '霸王餐';
  if (/试吃/.test(title)) return '试吃官';
  if (/免单/.test(title)) return '免单';
  if (/神券包/.test(title)) return '神券包';
  if (/赏金/.test(title)) return '赏金红包';
  if (/CPA/i.test(rate) || /CPA/i.test(title) || /元\s*\/?\s*人|最高\s*\d+(\.\d+)?\s*元/.test(rate)) return '新客礼';
  return '高返';
}

function benefitGroupOf(a) {
  if (!isHighValueActivity(a)) return null;
  const title = String((a && a.title) || '');
  const rate = String((a && a.commissionRate) || '');
  const scene = String((a && a.scene) || '');
  if (/霸王餐|试吃/.test(title)) return BENEFIT_GROUP_ORDER[0];
  if (/免单|神券包|赏金|红包/.test(title) || [15, 89, 100].includes(actIdOf(a))) return BENEFIT_GROUP_ORDER[1];
  if (scene === 'ride') return BENEFIT_GROUP_ORDER[3];
  if (scene === 'hotel' || scene === 'ticket') return BENEFIT_GROUP_ORDER[4];
  if (scene === 'movie' || scene === 'software' || scene === 'express') return BENEFIT_GROUP_ORDER[5];
  if (scene === 'groupbuy') return BENEFIT_GROUP_ORDER[6];
  if (/CPA/i.test(rate) || /CPA/i.test(title) || /元\s*\/?\s*人|最高\s*\d+(\.\d+)?\s*元/.test(rate)) return BENEFIT_GROUP_ORDER[2];
  return BENEFIT_GROUP_ORDER[7];
}

module.exports = {
  HIGH_VALUE_ACT_IDS,
  BENEFIT_GROUP_ORDER,
  isHighValueActivity,
  rewardLabelOf,
  benefitGroupOf,
  platformOverrideFor,
  sceneOverrideFor,
  cleanActivityText
};
