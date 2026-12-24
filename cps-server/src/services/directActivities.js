'use strict';

/**
 * 直连活动解析：把平台内的聚合活动（聚推客 actId）映射到官方联盟可直接转链的活动物料。
 *
 * 实测结论（2026-12-24，已登录三个官方联盟后台 + 生产凭证 API 验证）：
 * - 美团联盟后台「活动推广」共 55 条官方活动，第一列即活动物料ID（actId）；本文件收录当前可用的官方活动，
 *   生产 appKey 调用 get_referral_link 实测可生成小程序路径 / H5 / 团口令。
 *   聚推客活动的 actId 不是美团官方活动物料ID（传过去会报“活动物料ID未查询到相关数据”），
 *   因此按官方活动标题匹配我平台同名活动，命中即直连，未命中自动回退聚推客。
 * - 淘宝联盟：官方会场ID（activity_material_id）来自淘宝客后台「我要推广-活动推广（官方会场）」，
 *   已用生产 appKey/adzoneId 实测 taobao.tbk.activity.info.get 可生成淘口令与短链；
 *   淘宝闪购暂无对应官方会场，需运营显式配置。
 * - 京东联盟：后台「官方活动推广」10 条与 jd.union.open.activity.query 一致，但 API 转链
 *   promotion.bysubunionid 暂无权限（403）、账号无网站 siteId，需向京东申请后再启用。
 *
 * 运营可在后台活动记录上显式配置 directChannelKey + directActId（或 directUrl）覆盖自动匹配。
 */

const { clean } = require('./deeplink');

const DIRECT_CHANNELS = new Set(['meituan', 'taobao', 'jd']);

// 美团联盟官方活动物料ID：来自美团联盟后台「活动推广」（2026-12-24），均在生产 appKey 下实测可转链
const MEITUAN_OFFICIAL_ACTIVITIES = [
  { actId: '894', title: '【美团闪购】-薇诺娜会场', match: /薇诺娜/ },
  { actId: '886', title: '【美团闪购】-大宝专场', match: /大宝专场/ },
  { actId: '885', title: '【美团闪购】-玛氏会场', match: /玛氏会场/ },
  { actId: '883', title: '【美团闪购】高洁丝专场', match: /高洁丝/ },
  { actId: '882', title: '【美团闪购】-宠物会场', match: /宠物会场/ },
  { actId: '866', title: '【限定城市】粉丝应援，美妆专场', match: /粉丝应援/ },
  { actId: '855', title: '【美团闪购】-精选商家专场', match: /精选商家专场/ },
  { actId: '850', title: '【美团闪购】-神价频道页', match: /神价频道页/ },
  { actId: '848', title: '【美团闪购】-丝芙兰会场', match: /丝芙兰/ },
  { actId: '841', title: '【美团闪购】-美赞臣专场', match: /美赞臣/ },
  { actId: '840', title: '【美团闪购】-超市便利店专场', match: /超市便利店专场/ },
  { actId: '837', title: '【美团闪购】-伊利奶粉专场', match: /伊利奶粉/ },
  { actId: '828', title: '【美团闪购】-母婴专场', match: /母婴专场/ },
  { actId: '820', title: '买药新客会场', match: /买药新客会场/ },
  { actId: '819', title: '【美团闪购】-屈臣氏专场', match: /屈臣氏专场/ },
  { actId: '808', title: '【美团闪购】-TOP TOY专场', match: /TOP\s*TOY/i },
  { actId: '792', title: '甄选好店 优惠专享', match: /优惠专享/ },
  { actId: '777', title: '外卖投流活动2026', match: /美团外卖CPS推广活动/ },
  { actId: '771', title: '美团生活服务通兑专场', match: /生活服务专场|生活服务通兑/ },
  { actId: '769', title: '【美团机票火车票】低价购票，畅快启程', match: /低价购票|畅快启程/ },
  { actId: '767', title: '【美团闪购】-美妆综合会场', match: /美妆综合会场/ },
  { actId: '766', title: '【美团闪购】-官方旗舰店专场', match: /官方旗舰店专场/ },
  { actId: '752', title: '【美团闪购】-酒饮会场', match: /酒饮会场/ },
  { actId: '739', title: '【美团闪购】-零食天天有优惠', match: /零食天天有优惠/ },
  { actId: '738', title: '【限定佛山】乾沣汤泉品牌专场', match: /乾沣汤泉/ },
  { actId: '734', title: '【美团闪购】万物享优惠', match: /万物享优惠/ },
  { actId: '733', title: '【美团买药】-百多邦专场', match: /百多邦/ },
  { actId: '732', title: '【美团买药】 成人会场', match: /成人会场/ },
  { actId: '731', title: '【美团买药】 器械会场', match: /器械会场/ },
  { actId: '730', title: '【美团买药】-海露专场', match: /海露/ },
  { actId: '729', title: '【限定城市】【美团自营】 无忧保洁专场', match: /无忧保洁/ },
  { actId: '715', title: '儿童用药专场', match: /儿童用药专场/ },
  { actId: '703', title: '【美团机票火车票】大额出行券包等你来拿！', match: /大额出行券包/ },
  { actId: '699', title: '旅行好去处 领260元券包', match: /旅行好去处/ },
  { actId: '681', title: '买药享好价', match: /买药享好价/ },
  { actId: '651', title: '【集团通兑】119元起全国酒店任你住', match: /119元起全国酒店任你住/ },
  { actId: '650', title: '民宿特惠 7折起', match: /民宿特惠/ },
  { actId: '641', title: '【美团闪购】 日百综合会场', match: /日百综合会场/ },
  { actId: '638', title: '【美团闪购】水果会场', match: /水果会场/ },
  { actId: '621', title: '【限定北京天津南京】九号温泉品牌专场', match: /九号温泉/ },
  { actId: '601', title: '玩乐变美一折起', match: /玩乐变美.*一折起/ },
  { actId: '584', title: '【美团景点游玩】滑雪温泉，冬季超低价畅玩！', match: /滑雪温泉/ },
  { actId: '574', title: '健康变美', match: /健康变美/ },
  { actId: '569', title: '【外卖】大牌饮品商品券会场', match: /大牌饮品商品券会场/ },
  { actId: '567', title: '全国爆款酒店3折起', match: /全国爆款酒店/ },
  { actId: '545', title: '【美团闪购】-名创优品专场', match: /名创优品/ },
  { actId: '529', title: '【冬季特惠】9.9元购360元神券包', match: /360元神券包/ },
  { actId: '309', title: '吃喝玩乐 每日福利', match: /吃喝玩乐.*每日福利/ },
  { actId: '284', title: '【玩乐变美】爆款团低至1折', match: /玩乐变美.*爆款团/ },
  { actId: '273', title: '【美团闪购】-红包天天领综合会场', match: /红包天天领综合会场/ },
  { actId: '272', title: '【美团闪购】-鲜花专场', match: /鲜花专场/ },
  { actId: '21', title: '美团私域拉新会场', match: /美团私域拉新会场/ },
  { actId: '7', title: '美团外卖节', match: /^美团外卖节$/ }
];

/** 按官方活动标题匹配美团官方活动物料ID（仅匹配美团系活动；聚推客「【外卖】大牌饮品商品券会场」等外卖会场同属美团官方活动） */
function findMeituanOfficial(activity) {
  if (!activity) return null;
  const rawPlatform = String(activity.platform || '');
  const title = String(activity.title || '');
  const text = `${rawPlatform}${title}`;
  if (!/美团|外卖/.test(text)) return null;
  if (!/美团/.test(text) && /京东|淘宝|天猫|饿了么|拼多多/.test(text)) return null;
  for (const rule of MEITUAN_OFFICIAL_ACTIVITIES) {
    if (rule.match.test(title)) {
      return { channelKey: 'meituan', actId: rule.actId, url: '', title: rule.title, source: 'meituan_official_match' };
    }
  }
  return null;
}

/**
 * 解析活动可用的直连目标：
 * 1) 运营后台显式配置 directChannelKey + directActId/directUrl 优先；
 * 2) 否则按平台规则自动匹配（目前为美团官方活动标题匹配）。
 */
function resolveDirectActivityTarget(activity) {
  if (!activity) return null;
  const explicitChannel = clean(activity.directChannelKey || '', 20).toLowerCase();
  const explicitActId = clean(activity.directActId || '', 80);
  const explicitUrl = clean(activity.directUrl || '', 600);
  if (DIRECT_CHANNELS.has(explicitChannel) && (explicitActId || explicitUrl)) {
    return { channelKey: explicitChannel, actId: explicitActId, url: explicitUrl, source: 'activity_config' };
  }
  return findMeituanOfficial(activity);
}

module.exports = {
  MEITUAN_OFFICIAL_ACTIVITIES,
  DIRECT_CHANNELS,
  findMeituanOfficial,
  resolveDirectActivityTarget
};
