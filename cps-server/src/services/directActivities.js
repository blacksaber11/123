'use strict';

/**
 * 直连活动解析：把平台内的聚合活动（聚推客 actId）映射到官方联盟可直接转链的活动物料。
 *
 * 生产实测结论（2026-12，本账号凭证）：
 * - 美团：get_referral_link 支持 actId（美团联盟后台「我要推广-活动推广」第一列活动物料ID）；
 *   聚推客活动的 actId 不是美团官方活动物料ID，直接传会返回“活动物料ID未查询到相关数据”。
 *   因此按官方活动标题匹配我平台同名活动，命中即直连，未命中自动回退聚推客。
 * - 淘宝：taobao.tbk.activity.info.get 权限正常，只认淘宝客后台「我要推广-活动推广」的官方活动会场ID（activity_material_id）。
 * - 京东：jd.union.open.activity.query 可查官方活动，但活动链接转链依赖 promotion.bysubunionid 权限或网站 siteId。
 *
 * 运营可在后台活动记录上显式配置 directChannelKey + directActId（或 directUrl）覆盖自动匹配。
 */

const { clean } = require('./deeplink');

const DIRECT_CHANNELS = new Set(['meituan', 'taobao', 'jd']);

// 美团联盟官方活动物料ID：均已在生产美团联盟 appKey 下实测 get_referral_link 可生成链接
const MEITUAN_OFFICIAL_ACTIVITIES = [
  { actId: '638', title: '【美团闪购】水果会场', match: /水果会场/ },
  { actId: '840', title: '【美团闪购】-超市便利店专场', match: /超市便利店专场/ },
  { actId: '819', title: '【美团闪购】-屈臣氏专场', match: /屈臣氏专场/ },
  { actId: '734', title: '【美团闪购】万物享优惠', match: /万物享优惠/ },
  { actId: '739', title: '【美团闪购】零食天天有优惠', match: /零食天天有优惠/ },
  { actId: '641', title: '【美团闪购】日百综合会场', match: /日百综合会场/ },
  { actId: '767', title: '【美团闪购】-美妆综合会场', match: /美妆综合会场/ },
  { actId: '766', title: '【美团闪购】-官方旗舰店专场', match: /官方旗舰店专场/ },
  { actId: '752', title: '【美团闪购】-酒饮会场', match: /酒饮会场/ },
  { actId: '820', title: '买药新客会场', match: /买药新客会场/ },
  { actId: '681', title: '买药享好价', match: /买药享好价/ },
  { actId: '731', title: '昂伟达专场', match: /昂伟达/ },
  { actId: '732', title: '成人用品专场', match: /成人用品专场|买药.*成人会场/ },
  { actId: '715', title: '儿童用药专场', match: /儿童用药专场/ },
  { actId: '733', title: '达喜专场', match: /达喜/ },
  { actId: '730', title: '女性护理，全网低价', match: /女性护理/ },
  { actId: '651', title: '【集团通兑】119元起全国酒店任你住', match: /119元起全国酒店任你住/ },
  { actId: '650', title: '民宿特惠 7折起', match: /民宿特惠/ },
  { actId: '769', title: '【美团机票火车票】低价购票，畅快启程', match: /低价购票|畅快启程/ },
  { actId: '703', title: '【美团机票火车票】大额出行券包等你来拿！', match: /大额出行券包/ },
  { actId: '792', title: '甄选好店 优惠专享', match: /优惠专享/ },
  { actId: '771', title: '美团生活服务专场', match: /生活服务专场/ },
  { actId: '809', title: '水之梦品牌专场', match: /水之梦/ },
  { actId: '808', title: '【美团闪购】-TOP TOY专场', match: /TOP\s*TOY/i },
  { actId: '828', title: '【美团闪购】-母婴专场', match: /母婴专场/ },
  { actId: '738', title: '【限定佛山】乾沣汤泉品牌专场', match: /乾沣汤泉/ },
  { actId: '729', title: '【限定城市】【美团自营】无忧保洁专场', match: /无忧保洁/ },
  { actId: '837', title: '【美团闪购】-伊利奶粉专场', match: /伊利奶粉/ },
  // 外卖投流活动（仅支持 deeplink / 团口令，不支持 H5 与小程序路径）
  { actId: '777', title: '外卖投流活动2026', match: /美团外卖CPS推广活动/ }
];

/** 按官方活动标题匹配美团官方活动物料ID（仅匹配美团系活动） */
function findMeituanOfficial(activity) {
  if (!activity) return null;
  const rawPlatform = String(activity.platform || '');
  const title = String(activity.title || '');
  if (!/美团/.test(`${rawPlatform}${title}`)) return null;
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
