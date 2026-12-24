'use strict';

/**
 * 不返利场景判定（与小程序端展示保持一致）：
 * 1) 电影票：scene=movie 或标题含电影票/影城等；
 * 2) 软件会员购买：scene=software 或标题含软件/视频/音乐/网盘/办公会员等；
 * 3) 大牌在线点单：团购场景下标题/平台命中大牌品牌或“点单/点餐”；
 * 4) 外卖/团购使用通用优惠券（红包/神券/券包等）下单：点击或订单来自通用券活动。
 * 命中后整单不返金豆，也不计团长管理津贴与区域代理津贴。
 */

const BRAND_ORDER_RE = /在线点餐|点餐|点单|肯德基|KFC|必胜客|星巴克|库迪|瑞幸|汉堡王|华莱士|奈雪|喜茶|百果园|麦当劳|蜜雪|霸王茶姬|茶百道|德克士|呷哺|海底捞|绝味|周黑鸭|正新|牛约堡|太二|CoCo|沪上阿姨|塔斯汀|阿水|夸父|乐乐茶|茉莉奶白|书亦|Tims|喜姐|杨国福|益禾堂|张亮|达美乐|古茗|锅圈|老乡鸡|西贝|紫燕|1点点/i;
const GENERIC_COUPON_RE = /通用|红包|神券|领券|优惠券|券包|满减券|商品券|大牌券|天天领|券会场/;
const MOVIE_RE = /电影票|影城|电影在线|影院/;
const SOFTWARE_RE = /软件会员|会员卡券|视频会员|音乐会员|网盘会员|办公会员|影视会员|联合会员|会员充值|会员购买|VIP会员|会员月卡|会员季卡|会员年卡/;

const LABELS = {
  movie_ticket: '电影票不返金豆',
  software_membership: '软件会员购买不返金豆',
  brand_online_order: '大牌在线点单不返金豆',
  generic_coupon_local_life: '外卖/团购使用通用优惠券下单不返金豆'
};

function isBrandOrderText(scene, title, platform) {
  const s = String(scene || '');
  if (s && s !== 'groupbuy') return false;
  return BRAND_ORDER_RE.test(`${title || ''} ${platform || ''}`);
}

function isGenericCouponTitle(title) {
  return GENERIC_COUPON_RE.test(String(title || ''));
}

/**
 * @param {object} p
 * @param {string} p.scene 商品/订单场景
 * @param {string} p.title 商品标题
 * @param {string} p.platform 平台名称
 * @param {object} [p.clickActivity] 点击关联的活动文档
 * @param {string} [p.activityTitle] 订单/活动标题
 * @param {string} [p.orderTitle] 上游订单标题
 * @returns {{excluded:boolean, reason:string|null, label:string}}
 */
function detectRebateExclusion(p = {}) {
  const clickActivity = p.clickActivity || null;
  const scene = String(p.scene || (clickActivity && clickActivity.scene) || '');
  const activityTitle = String(p.activityTitle || (clickActivity && clickActivity.title) || '');
  const orderTitle = String(p.orderTitle || '');
  const title = String(p.title || '');
  const platform = String(p.platform || (clickActivity && clickActivity.platform) || '');
  const text = [title, platform, activityTitle, orderTitle].filter(Boolean).join(' ');

  if (scene === 'movie' || MOVIE_RE.test(text)) {
    return { excluded: true, reason: 'movie_ticket', label: LABELS.movie_ticket };
  }
  if (scene === 'software' || SOFTWARE_RE.test(text)) {
    return { excluded: true, reason: 'software_membership', label: LABELS.software_membership };
  }
  if (isBrandOrderText(scene, text, platform)) {
    return { excluded: true, reason: 'brand_online_order', label: LABELS.brand_online_order };
  }
  // 外卖/团购：仅当点击或订单来自“通用优惠券/红包/神券”活动时不返利
  if (scene === 'waimai' || scene === 'groupbuy') {
    const generic = isGenericCouponTitle(activityTitle) || isGenericCouponTitle(orderTitle) || isGenericCouponTitle(title);
    if (generic) {
      return { excluded: true, reason: 'generic_coupon_local_life', label: LABELS.generic_coupon_local_life };
    }
  }
  return { excluded: false, reason: null, label: '' };
}

module.exports = {
  BRAND_ORDER_RE, GENERIC_COUPON_RE, MOVIE_RE, SOFTWARE_RE, LABELS,
  isBrandOrderText, isGenericCouponTitle, detectRebateExclusion
};
