'use strict';

/**
 * 返利场景判定（与小程序端「返利说明」保持一致）：
 * 仅以下场景有返利（白名单）：
 *   ec 电商、waimai 外卖、groupbuy 到店团购、instant 闪购、hotel 酒店、ticket 门票、travel 旅行出行。
 * 不返利场景：
 * 1) 电影票：scene=movie 或标题含电影票/影城等；
 * 2) 软件会员购买：scene=software 或标题含软件/视频/音乐/网盘/办公会员等；
 * 3) 大牌在线点单：团购场景下标题/平台命中大牌品牌或“点单/点餐”；
 * 4) 外卖/团购使用通用优惠券（红包/神券/券包等）下单：点击或订单来自通用券活动；
 * 5) 打车出行 / 加油 / 快递寄件：scene=ride/express 或标题命中打车、加油、充电、寄件/快递券等；
 * 6) 未在白名单中的其他场景（unsupported_scene）。
 * 注：渠道佣金是全品类口径（平台侧收益）；用户金豆返利只按本白名单场景发放，二者不能混用。
 * 命中后整单不返金豆，也不计推客分享佣金、团长管理津贴与区域代理津贴。
 */

const BRAND_ORDER_RE = /在线点餐|点餐|点单|肯德基|KFC|必胜客|星巴克|库迪|瑞幸|汉堡王|华莱士|奈雪|喜茶|百果园|麦当劳|蜜雪|霸王茶姬|茶百道|德克士|呷哺|海底捞|绝味|周黑鸭|正新|牛约堡|太二|CoCo|沪上阿姨|塔斯汀|阿水|夸父|乐乐茶|茉莉奶白|书亦|Tims|喜姐|杨国福|益禾堂|张亮|达美乐|古茗|锅圈|老乡鸡|西贝|紫燕|1点点/i;
const GENERIC_COUPON_RE = /通用|红包|神券|领券|优惠券|券包|满减券|商品券|大牌券|天天领|券会场/;
const MOVIE_RE = /电影票|影城|电影在线|影院/;
// 住宿类名称可能带“影院/影城”字样（如影院公寓、影院主题酒店），不能按电影票排除返利
const LODGING_RE = /酒店|公寓|民宿|客栈|宾馆|旅馆|住宿|青旅|青年旅舍|度假村|日租房|钟点房/;
const SOFTWARE_RE = /软件会员|会员卡券|视频会员|音乐会员|网盘会员|办公会员|影视会员|联合会员|会员充值|会员购买|VIP会员|会员月卡|会员季卡|会员年卡/;
// 打车 / 加油 / 充电与快递寄件不返利：活动场景可能被渠道归到 ec/groupbuy，这里按标题兜底识别
const RIDE_RE = /(打车|网约车|代驾|顺风车|嘀嗒出行|滴滴|花小猪|高德出行|高德打车|T3出行|曹操出行|首汽约车|阳光出行|享道出行|加油券|加油卡|油卡|加油优惠|加油立减|中石化|中石油|充电桩|充电券|充电优惠|特来电|星星充电|小桔充电)/;
const EXPRESS_RE = /(寄件|快递券|快递会员|快递优惠|快递红包|快递立减|运费券|快递寄件|菜鸟裹裹)/;

// 有返利的场景白名单：仅以下场景商品/活动有返利，其他场景默认不返利
// 打车出行(ride)与快递寄件(express)仅平台侧收取品类佣金，不参与用户金豆返利
const REBATE_SCENES = new Set(['ec', 'waimai', 'groupbuy', 'instant', 'hotel', 'ticket', 'travel']);

const LABELS = {
  movie_ticket: '电影票不返金豆',
  software_membership: '软件会员购买不返金豆',
  brand_online_order: '大牌在线点单不返金豆',
  generic_coupon_local_life: '外卖/团购使用通用优惠券下单不返金豆',
  ride_service: '打车 / 加油不返金豆',
  express_service: '快递寄件不返金豆',
  unsupported_scene: '该场景不返金豆'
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

  if (scene === 'movie' || (MOVIE_RE.test(text) && !LODGING_RE.test(text))) {
    return { excluded: true, reason: 'movie_ticket', label: LABELS.movie_ticket };
  }
  if (scene === 'software' || SOFTWARE_RE.test(text)) {
    return { excluded: true, reason: 'software_membership', label: LABELS.software_membership };
  }
  if (isBrandOrderText(scene, text, platform)) {
    return { excluded: true, reason: 'brand_online_order', label: LABELS.brand_online_order };
  }
  // 打车加油 / 快递寄件：平台侧可拿渠道佣金，但不对用户发放金豆返利
  if (scene === 'ride' || RIDE_RE.test(text)) {
    return { excluded: true, reason: 'ride_service', label: LABELS.ride_service };
  }
  if (scene === 'express' || EXPRESS_RE.test(text)) {
    return { excluded: true, reason: 'express_service', label: LABELS.express_service };
  }
  // 外卖/团购：仅当点击或订单来自“通用优惠券/红包/神券”活动时不返利
  if (scene === 'waimai' || scene === 'groupbuy') {
    const generic = isGenericCouponTitle(activityTitle) || isGenericCouponTitle(orderTitle) || isGenericCouponTitle(title);
    if (generic) {
      return { excluded: true, reason: 'generic_coupon_local_life', label: LABELS.generic_coupon_local_life };
    }
  }
  // 白名单外场景一律不返利（含未知/未接入/异常场景），避免“未列出场景被默认返利”造成口径不一致
  if (!REBATE_SCENES.has(scene)) {
    return { excluded: true, reason: 'unsupported_scene', label: LABELS.unsupported_scene };
  }
  return { excluded: false, reason: null, label: '' };
}

module.exports = {
  REBATE_SCENES, BRAND_ORDER_RE, GENERIC_COUPON_RE, MOVIE_RE, LODGING_RE, SOFTWARE_RE, RIDE_RE, EXPRESS_RE, LABELS,
  isBrandOrderText, isGenericCouponTitle, detectRebateExclusion
};
