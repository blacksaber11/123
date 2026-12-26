// 返利场景判定（与服务端 domain/rebateRules.js 保持一致）：
// 仅白名单场景有返利：电商 / 外卖 / 团购 / 闪购 / 酒店 / 门票 / 打车出行 / 快递寄件 / 旅行出行；
// 电影票、软件会员购买、大牌在线点单、外卖/团购通用优惠券下单及其他未列出场景均不返金豆。
const REBATE_SCENES = new Set(['ec', 'waimai', 'groupbuy', 'instant', 'hotel', 'ticket', 'ride', 'express', 'travel']);
const BRAND_ORDER_RE = /在线点餐|点餐|点单|肯德基|KFC|必胜客|星巴克|库迪|瑞幸|汉堡王|华莱士|奈雪|喜茶|百果园|麦当劳|蜜雪|霸王茶姬|茶百道|德克士|呷哺|海底捞|绝味|周黑鸭|正新|牛约堡|太二|CoCo|沪上阿姨|塔斯汀|阿水|夸父|乐乐茶|茉莉奶白|书亦|Tims|喜姐|杨国福|益禾堂|张亮|达美乐|古茗|锅圈|老乡鸡|西贝|紫燕|1点点/i;
const GENERIC_COUPON_RE = /通用|红包|神券|领券|优惠券|券包|满减券|商品券|大牌券|天天领|券会场/;
const MOVIE_RE = /电影票|影城|电影在线|影院/;
const LODGING_RE = /酒店|公寓|民宿|客栈|宾馆|旅馆|住宿|青旅|青年旅舍|度假村|日租房|钟点房/;
const SOFTWARE_RE = /软件会员|会员卡券|视频会员|音乐会员|网盘会员|办公会员|影视会员|联合会员|会员充值|会员购买|VIP会员|会员月卡|会员季卡|会员年卡/;

const LABELS = {
  movie_ticket: '电影票不返金豆',
  software_membership: '软件会员购买不返金豆',
  brand_online_order: '大牌在线点单不返金豆',
  generic_coupon_local_life: '外卖/团购使用通用优惠券下单不返金豆',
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

function detectRebateExclusion(p) {
  const o = p || {};
  const scene = String(o.scene || '');
  const title = String(o.title || '');
  const platform = String(o.platform || '');
  const text = [title, platform, String(o.activityTitle || ''), String(o.orderTitle || '')].filter(Boolean).join(' ');
  if (scene === 'movie' || (MOVIE_RE.test(text) && !LODGING_RE.test(text))) {
    return { excluded: true, reason: 'movie_ticket', label: LABELS.movie_ticket };
  }
  if (scene === 'software' || SOFTWARE_RE.test(text)) {
    return { excluded: true, reason: 'software_membership', label: LABELS.software_membership };
  }
  if (isBrandOrderText(scene, text, platform)) {
    return { excluded: true, reason: 'brand_online_order', label: LABELS.brand_online_order };
  }
  if (scene === 'waimai' || scene === 'groupbuy') {
    if (isGenericCouponTitle(text)) {
      return { excluded: true, reason: 'generic_coupon_local_life', label: LABELS.generic_coupon_local_life };
    }
  }
  if (!REBATE_SCENES.has(scene)) {
    return { excluded: true, reason: 'unsupported_scene', label: LABELS.unsupported_scene };
  }
  return { excluded: false, reason: null, label: '' };
}

module.exports = {
  REBATE_SCENES, BRAND_ORDER_RE, GENERIC_COUPON_RE, MOVIE_RE, LODGING_RE, SOFTWARE_RE, LABELS,
  isBrandOrderText, isGenericCouponTitle, detectRebateExclusion
};
