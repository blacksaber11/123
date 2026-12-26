'use strict';

/**
 * 同城商品目录：按城市（美团城市字典的 cityId + 经纬度）拉取美团到店/外卖/酒店/门票/闪购供给，
 * 商品写入 products 集合并带 city 字段；列表接口按城市过滤，实现「定位南京只推荐南京」。
 * 同步结果按城市记录在 city_catalogs，默认 6 小时 TTL，同一城市并发请求复用同一次同步。
 */
const crypto = require('node:crypto');
const CITIES = require('../data/meituanCities.json');
const channelSync = require('../integrations/channelSync');
const storeIndex = require('./storeIndex');

const SYNC_TTL_MS = 24 * 60 * 60 * 1000;
const RETRY_COOLDOWN_MS = 60 * 1000;
const FEED_CONCURRENCY = 5;
// 每个 worker 同时只跑 1 个城市同步（2 workers 合计 2 个）：避免多城市快同步同时抢占上游/数据库把接口拖到 20 秒；
// 排队中的城市首屏先返回全国/周边兜底商品，同步完成后客户端增量补齐。
const CITY_CONCURRENCY = Math.max(1, Number(process.env.CITY_SYNC_CONCURRENCY || 1));
// 搜索接口单页上限 40 条（实测超过 40 会被美团拒绝），按 hasNext 翻页直到结果耗尽
const SEARCH_PAGE_SIZE = 40;
// 单关键词最多翻 3 页（120 条）：实测热门词可翻到 1040 条但每词耗时约 12 秒；
// 单城商品总量过大（十万级）会拖慢搜索查询（2 核小内存 MySQL 需控制表规模），因此控制为每城约 3 万条
const SEARCH_MAX_PAGES = 3;

// 闪购医药榜为全国药店 / 美团自营大药房发货，不受同城配送半径限制
const MAX_DISTANCE_BY_SCENE = { waimai: 15, instant: 100000, groupbuy: 100, hotel: 200, ticket: 200 };

// 同城目录版本：升级后首次访问/预热会自动按全量品类重新同步，把美团能搜到的门店套餐尽量全量导入
const CATALOG_VERSION = 5;

/**
 * 同城全品类供给（按定位城市深度同步）：
 * 外卖（到家 platform1 榜单）、到餐/到综（到店 platform2）、酒店民宿、景点门票、闪购医药、连锁品牌。
 * 关键词搜索按 hasNext 翻页至结果耗尽（上限 30 页 × 40 条），尽量覆盖美团同城可搜到的全部门店套餐。
 */
const uniqKeywords = (list) => Array.from(new Set(list.map(k => String(k || '').trim()).filter(Boolean)));

// 美团同城关键词池：覆盖外卖 / 到餐 / 到综 / 酒店 / 门票 / 连锁品牌主要品类，尽量把本地门店套餐全量导入
const MEITUAN_WAIMAI_KEYWORDS = uniqKeywords([
  '奶茶', '快餐', '麻辣烫', '炸鸡', '汉堡', '披萨', '粥', '烧烤', '水果', '超市', '便利店', '甜品', '咖啡', '早餐', '夜宵',
  '川菜', '湘菜', '粤菜', '饺子', '面馆', '小龙虾', '蛋糕', '鲜花', '药品', '米线', '螺蛳粉', '盖浇饭', '黄焖鸡', '轻食',
  '寿司', '韩餐', '日料', '卤味', '零食', '家常菜', '包子', '馄饨', '沙拉', '便当', '煲仔饭', '烤鱼', '酸菜鱼', '冒菜',
  '串串', '关东煮', '烤串', '炸串', '麻辣香锅', '冰淇淋', '酸奶', '水果捞', '生鲜', '百货', '母婴', '宠物', '烘焙', '茶饮',
  '果汁', '素食', '清真', '米粉', '肠粉', '煎饼', '自助餐', '海鲜'
]);
// 闪购超市（美团到店零售门店搜索）：以超市便利、生鲜、零食日用为主，药品只作为补充
const MEITUAN_INSTANT_KEYWORDS = uniqKeywords([
  '纸巾', '超市', '便利店', '日用百货', '牛奶', '酒水', '水果', '零食', '生鲜'
]);
const MEITUAN_FOOD_KEYWORDS = uniqKeywords([
  '美食', '火锅', '烧烤', '自助餐', '川菜', '日料', '小吃', '烤肉', '海鲜', '早餐', '快餐', '奶茶', '咖啡', '甜品', '蛋糕',
  '面包', '面馆', '米线', '麻辣烫', '冒菜', '串串', '烤鱼', '酸菜鱼', '小龙虾', '东北菜', '粤菜', '湘菜', '西餐', '韩餐',
  '披萨', '汉堡', '炸鸡', '饺子', '粥', '卤味', '家常菜', '清真', '云南菜', '江浙菜', '素食', '本帮菜', '西北菜', '新疆菜',
  '潮汕菜', '京菜', '私房菜', '农家菜', '川味火锅', '牛肉火锅', '椰子鸡', '猪肚鸡', '羊蝎子', '铜锅涮肉', '串串香',
  '麻辣香锅', '干锅', '水煮鱼', '韩式烤肉', '日式烤肉', '牛排', '东南亚菜', '泰国菜', '寿司', '居酒屋', '简餐', '便当',
  '盖浇饭', '煲仔饭', '黄焖鸡', '螺蛳粉', '米粉', '肠粉', '拉面', '牛肉面', '小笼包', '包子', '馄饨', '煎饼', '夜宵',
  '糖水', '冰淇淋', '茶饮', '果汁'
]);
const MEITUAN_LEISURE_KEYWORDS = uniqKeywords([
  '休闲娱乐', '丽人', '亲子', 'KTV', '足疗', '美发', '健身', '电影', '洗浴', '按摩', '美容', '美甲', '美睫', '理发', '染发',
  '口腔', '体检', '儿童乐园', '游乐场', '密室', '剧本杀', '桌游', '网咖', '棋牌', '茶室', '酒吧', '瑜伽', '游泳', '羽毛球',
  '台球', '摄影', '宠物', '洗衣', '家政', '汽车美容', '驾校', '演出', '展览', '博物馆', '电玩城', '蹦床', '攀岩', '卡丁车',
  'VR体验', '陶艺', '手工DIY', '写真', '婚纱摄影', '亲子摄影', '儿童游泳', '早教', '托育', '兴趣班', '舞蹈', '音乐培训',
  '美术培训', '编程培训', '私教', '普拉提', '游泳馆', '篮球', '乒乓球', '网球', '滑雪', '温泉', '汗蒸', '推拿', '中医理疗',
  '艾灸', '皮肤管理', '纹绣', '烫发', '接发', '养发', '头疗', '牙科', '眼科', '医美', '植发', '宠物医院', '宠物美容',
  '宠物寄养', '干洗', '保洁', '搬家', '开锁', '维修', '洗车', '汽车保养', '汽车维修', '代驾', '婚庆', '眼镜', '配镜',
  '足浴', 'SPA', '采耳', '茶楼', '书店', '自习室', '拳击', '跆拳道', '武术', '书法', '钢琴', '古筝', '吉他', '架子鼓',
  '声乐', '月子中心', '产后修复', '母婴护理', '儿童理发', '儿童推拿', '儿童口腔', '儿童体能', '儿童美术', '儿童舞蹈',
  '儿童编程', '午托', '晚托', '研学'
]);
const MEITUAN_HOTEL_KEYWORDS = uniqKeywords([
  '酒店', '民宿', '公寓', '客栈', '度假', '电竞酒店', '亲子酒店', '温泉酒店', '钟点房', '特价酒店',
  '商务酒店', '连锁酒店', '青年旅舍', '精品酒店', '江景酒店', '海景酒店', '度假酒店', '情侣酒店',
  '经济型酒店', '高端酒店', '豪华酒店', '主题酒店', '公寓酒店', '日租房', '短租公寓', '温泉民宿', '亲子民宿'
]);
const MEITUAN_TICKET_KEYWORDS = uniqKeywords([
  '门票', '乐园', '景区', '博物馆', '温泉', '演出', '动物园', '水上乐园', '滑雪', '展览', '海洋馆', '水族馆', '古镇',
  '主题乐园', '蹦床公园', '露营', '亲子乐园', '游船', '植物园', '科技馆', '美术馆', '夜游',
  '主题公园', '游乐园', '野生动物园', '海洋公园', '风景名胜', '观光', '索道', '玻璃栈道', '漂流', '滑雪场',
  '演出门票', '音乐节', '展览馆', '研学基地', '一日游'
]);
// 连锁品牌：用户路过任意连锁门店时都能直接搜到对应套餐/外卖
const MEITUAN_BRAND_KEYWORDS = uniqKeywords([
  '肯德基', '麦当劳', '星巴克', '瑞幸咖啡', '蜜雪冰城', '喜茶', '奈雪的茶', '霸王茶姬', '古茗', '茶百道', '沪上阿姨',
  '书亦烧仙草', 'CoCo都可', '一点点', '益禾堂', '甜啦啦', '库迪咖啡', '华莱士', '塔斯汀', '德克士', '汉堡王', '达美乐',
  '必胜客', '海底捞', '呷哺呷哺', '湊湊', '小龙坎', '大龙燚', '蜀大侠', '巴奴', '西贝莜面村', '外婆家', '绿茶餐厅',
  '太二酸菜鱼', '费大厨', '老乡鸡', '乡村基', '大米先生', '真功夫', '吉野家', '永和大王', '沙县小吃', '兰州拉面',
  '黄焖鸡', '正新鸡排', '绝味鸭脖', '周黑鸭', '紫燕百味鸡', '煌上煌', '杨国福麻辣烫', '张亮麻辣烫', '米村拌饭', '南城香',
  '和府捞面', '遇见小面', '袁记云饺', '喜家德', '吉祥馄饨', '巴比馒头', '全聚德', '东来顺', '木屋烧烤',
  '丰茂烤串', '九毛九', '百果园', '鲜丰水果', '钱大妈', '盒马', '永辉', '大润发', '沃尔玛', '华润万家', '罗森',
  '全家', '7-11', '美宜佳', '便利蜂', '屈臣氏', '名创优品', '孩子王', '万达影城', '横店影城', '大地影院', '中影',
  '金逸影城', '星聚会', '纯K', '唱吧麦颂', '海马体', '天真蓝', '丝域养发', '永琪', '文峰',
  '克丽缇娜', '樊文花', '完美日记',
  // 便利店 / 零食 / 商超区域及全国连锁（补齐十足、好想来等原先未覆盖的品牌）
  '十足便利店', '之上便利店', '每一天便利店', '唐久便利', '金虎便利', '快客便利', '好德便利', '可的便利',
  '喜士多', '见福便利', '天福便利', '易捷便利', '昆仑好客', '红旗连锁', '联华超市', '胖东来',
  '好想来', '零食很忙', '赵一鸣零食', '零食有鸣', '恰货铺子', '零食很能嗨', '老婆大人', '糖巢零食',
  '来伊份', '三只松鼠', '百草味'
]);
// 外卖品牌词只取高频连锁，控制单城请求量
const MEITUAN_WAIMAI_BRAND_KEYWORDS = MEITUAN_BRAND_KEYWORDS.slice(0, 40);

const searchFeeds = (list, prefix, platform, bizLine, maxPages = SEARCH_MAX_PAGES, pageSize = SEARCH_PAGE_SIZE, extra = {}) =>
  list.map(k => ({
    name: `${prefix}-${k}`,
    platform,
    ...(bizLine ? { bizLine } : {}),
    searchText: k,
    maxPages,
    pageSize,
    ...extra
  }));

// 热门关键词额外按「离我最近」排序再拉一遍：覆盖综合排序排在后排的附近门店
const DISTANCE_TOP_KEYWORDS = {
  food: ['美食', '火锅', '烧烤', '川菜', '小吃', '烤肉', '快餐', '奶茶', '咖啡', '甜品', '面馆', '海鲜', '日料', '自助餐'],
  leisure: ['休闲娱乐', '丽人', '足疗', '美发', '健身', '电影', 'KTV', '按摩', '美甲', '洗浴'],
  waimai: ['奶茶', '快餐', '炸鸡', '汉堡', '麻辣烫', '烧烤', '咖啡', '甜品', '水果', '超市', '面馆', '饺子']
};

const CITY_LIST_FEEDS = [
  { name: '到店-同城热销', platform: 2, listTopiId: '3', maxPages: 10, pageSize: 50 },
  { name: '到店-今日必推', platform: 2, listTopiId: '2', maxPages: 3, pageSize: 50 },
  { name: '到店-实时热销', platform: 2, listTopiId: '5', maxPages: 3, pageSize: 50 },
  { name: '到餐-同城热销', platform: 2, bizLine: 1, listTopiId: '3', maxPages: 10, pageSize: 50 },
  { name: '到综-同城热销', platform: 2, bizLine: 2, listTopiId: '3', maxPages: 5, pageSize: 50 },
  // 美团到家（外卖）榜单单城精选约 260 条 + 今日必推约 36 条，按 hasNext 全量翻页
  { name: '外卖-精选', platform: 1, listTopiId: '1', maxPages: 10, pageSize: 50 },
  { name: '外卖-今日必推', platform: 1, listTopiId: '2', maxPages: 3, pageSize: 50 },
  { name: '酒店-同城热销', platform: 2, bizLine: 3, listTopiId: '3', maxPages: 6, pageSize: 50 },
  { name: '门票-同城热销', platform: 2, bizLine: 4, listTopiId: '3', maxPages: 4, pageSize: 50 },
  { name: '闪购医药-同城热销', platform: 1, bizLine: 5, listTopiId: '3', maxPages: 1, pageSize: 50 }
];

const CITY_FEEDS = [
  ...CITY_LIST_FEEDS,
  ...searchFeeds(MEITUAN_FOOD_KEYWORDS, '到餐搜索', 2, 1),
  ...searchFeeds(MEITUAN_LEISURE_KEYWORDS, '到综搜索', 2, 2),
  ...searchFeeds(MEITUAN_HOTEL_KEYWORDS, '酒店搜索', 2, 3, 3),
  ...searchFeeds(MEITUAN_TICKET_KEYWORDS, '门票搜索', 2, 4, 3),
  ...searchFeeds(MEITUAN_INSTANT_KEYWORDS, '闪购超市搜索', 2, undefined, 2, SEARCH_PAGE_SIZE, { allowedScenes: ['instant'] }),
  ...searchFeeds(MEITUAN_WAIMAI_KEYWORDS, '外卖搜索', 1),
  ...searchFeeds(MEITUAN_BRAND_KEYWORDS, '到店品牌', 2, undefined, 2),
  ...searchFeeds(MEITUAN_WAIMAI_BRAND_KEYWORDS, '外卖品牌', 1, undefined, 1),
  // 按「离我最近」排序：覆盖用户路过门店时最可能看到的附近商家
  ...searchFeeds(DISTANCE_TOP_KEYWORDS.food, '到餐距离', 2, 1, 5, SEARCH_PAGE_SIZE, { sortField: 6 }),
  ...searchFeeds(DISTANCE_TOP_KEYWORDS.leisure, '到综距离', 2, 2, 5, SEARCH_PAGE_SIZE, { sortField: 6 }),
  ...searchFeeds(DISTANCE_TOP_KEYWORDS.waimai, '外卖距离', 1, undefined, 5, SEARCH_PAGE_SIZE, { sortField: 6 })
];

/** 全城后台预热用的中等深度供给：所有城市都能拿到热门品类多页数据 */
const WARM_TOP_KEYWORDS = [
  '美食', '火锅', '烧烤', '川菜', '小吃', '烤肉', '快餐', '奶茶', '咖啡', '甜品', '蛋糕', '面馆', '米线', '麻辣烫', '日料', '自助餐', '海鲜', '夜宵',
  '休闲娱乐', '丽人', '足疗', '美发', '电影', '健身', 'KTV', '按摩', '美甲', '洗浴', '亲子', '儿童乐园',
  '酒店', '民宿', '客栈', '门票', '乐园', '景区', '博物馆', '温泉', '水上乐园',
  '超市', '便利店', '水果', '生鲜', '零食', '牛奶', '日用百货', '酒水', '药品', '鲜花'
];
const CITY_WARM_FEEDS = [
  ...CITY_LIST_FEEDS.map(f => ({ ...f, maxPages: Math.min(f.maxPages || 2, 2), pageSize: 50 })),
  ...searchFeeds(WARM_TOP_KEYWORDS, '预热到店', 2, undefined, 2),
  ...searchFeeds(['奶茶', '快餐', '炸鸡', '汉堡', '麻辣烫', '烧烤', '咖啡', '甜品', '水果', '超市'], '预热外卖', 1, undefined, 2),
  ...searchFeeds(['纸巾', '超市', '便利店', '日用百货', '牛奶', '水果', '零食', '生鲜', '酒水', '蛋糕', '美妆', '母婴'], '预热闪购', 2, undefined, 1, SEARCH_PAGE_SIZE, { allowedScenes: ['instant'] }),
  ...searchFeeds(['酒店', '民宿', '客栈', '度假酒店', '钟点房', '亲子酒店', '电竞酒店'], '预热酒店', 2, 3, 2),
  ...searchFeeds(['门票', '乐园', '景区', '博物馆', '温泉', '水上乐园', '动物园', '植物园', '海洋馆', '演出'], '预热门票', 2, 4, 2)
];

/**
 * 按需快同步（用户切换城市/首次定位时触发）：
 * 比旧版 49 个请求大幅扩充到 100+ 个高频品类/品牌/距离词首页，让任何城市第一次打开就能拿到
 * 团购、外卖、酒店、景点、闪购的丰富首批供给；边拉边写，首屏几秒内即有商品，后续批次后台补齐。
 */
const FAST_FOOD_WORDS = ['美食', '火锅', '烧烤', '自助餐', '川菜', '湘菜', '粤菜', '日料', '烤肉', '海鲜', '小龙虾', '面馆', '米线', '麻辣烫', '炸鸡', '汉堡', '披萨', '饺子', '甜品', '蛋糕', '咖啡', '奶茶'];
const FAST_LEISURE_WORDS = ['休闲娱乐', 'KTV', '足疗', '按摩', '美发', '理发', '美甲', '美容', '电影', '健身', '洗浴', '亲子', '儿童乐园', '密室', '台球', '茶室'];
const FAST_WAIMAI_WORDS = ['奶茶', '快餐', '炸鸡', '汉堡', '麻辣烫', '烧烤', '咖啡', '甜品', '水果', '超市', '便利店', '面馆', '早餐', '夜宵', '川菜', '小吃'];
const FAST_BRAND_WORDS = ['肯德基', '麦当劳', '瑞幸咖啡', '蜜雪冰城', '华莱士', '塔斯汀', '库迪咖啡', '古茗', '茶百道', '海底捞'];
const FAST_DISTANCE_FOOD = ['美食', '火锅', '烧烤', '奶茶', '咖啡', '快餐'];
const FAST_DISTANCE_LEISURE = ['足疗', '美发', 'KTV', '电影'];
const CITY_FAST_FEEDS = [
  { name: '到店-同城热销', platform: 2, listTopiId: '3', maxPages: 2, pageSize: 50 },
  { name: '到餐-同城热销', platform: 2, bizLine: 1, listTopiId: '3', maxPages: 2, pageSize: 50 },
  { name: '到综-同城热销', platform: 2, bizLine: 2, listTopiId: '3', maxPages: 2, pageSize: 50 },
  { name: '外卖-精选', platform: 1, listTopiId: '1', maxPages: 2, pageSize: 50 },
  { name: '酒店-同城热销', platform: 2, bizLine: 3, listTopiId: '3', maxPages: 2, pageSize: 50 },
  { name: '门票-同城热销', platform: 2, bizLine: 4, listTopiId: '3', maxPages: 2, pageSize: 50 },
  { name: '闪购医药-同城热销', platform: 1, bizLine: 5, listTopiId: '3', maxPages: 1, pageSize: 50 },
  ...searchFeeds(FAST_FOOD_WORDS, '快速到餐', 2, 1, 1, 30),
  ...searchFeeds(FAST_LEISURE_WORDS, '快速到综', 2, 2, 1, 30),
  ...searchFeeds(FAST_WAIMAI_WORDS, '快速外卖', 1, undefined, 1, 30),
  ...searchFeeds(['酒店', '民宿', '客栈', '公寓', '钟点房', '电竞酒店', '亲子酒店', '温泉酒店'], '快速酒店', 2, 3, 1, 30),
  ...searchFeeds(['门票', '乐园', '景区', '博物馆', '温泉', '水上乐园', '动物园', '植物园', '科技馆', '海洋馆', '演出', '古镇', '游船', '夜游', '索道'], '快速门票', 2, 4, 1, 30),
  ...searchFeeds(['超市', '便利店', '水果', '生鲜', '零食', '日用百货', '牛奶', '酒水'], '快速闪购', 2, undefined, 1, 30, { allowedScenes: ['instant'] }),
  ...searchFeeds(FAST_BRAND_WORDS, '快速到店品牌', 2, undefined, 1, 30),
  // 附近距离排序：覆盖“查看附近门店领优惠”，避免只按热销排序导致用户身边门店进不来
  ...searchFeeds(FAST_DISTANCE_FOOD, '快速到餐距离', 2, 1, 1, 30, { sortField: 6 }),
  ...searchFeeds(FAST_DISTANCE_LEISURE, '快速到综距离', 2, 2, 1, 30, { sortField: 6 }),
  ...searchFeeds(['酒店', '民宿', '门票'], '快速酒店门票距离', 2, 3, 1, 30, { sortField: 6 })
];
// 快同步版本升级（1→2）：老城市下次访问自动补拉扩充后的团购/酒店/门票/外卖供给
const FAST_VERSION = 2;
const FAST_TTL_MS = 6 * 60 * 60 * 1000;

// 深度同步（每日刷新/重点城市/管理端触发）：控制在中等深度供给（约百来个 feed），
// 不再跑 500+ feed 的整城全量（实测单城要 11 分钟，会把同步槽位占满，期间其他城市用户切城只能拿到残缺数据）
const CITY_DEEP_FEEDS = CITY_WARM_FEEDS;

// 本地场景 → 预热/补拉 feed 名称前缀（缺失品类巡检按场景定向补拉，避免整城全量重跑）
const SCENE_FEED_PREFIXES = {
  groupbuy: ['到店-', '到餐-', '到综-', '预热到店-'],
  waimai: ['外卖-', '预热外卖-'],
  hotel: ['酒店-', '预热酒店-'],
  ticket: ['门票-', '预热门票-'],
  instant: ['闪购', '预热闪购']
};
/** 按缺失场景构造轻量补拉 feed（复用预热供给，控制单次补拉请求量） */
function buildSupplementFeeds(scenes) {
  const wanted = new Set((Array.isArray(scenes) ? scenes : [scenes]).map(s => String(s || '').trim()).filter(Boolean));
  if (!wanted.size) return [];
  const out = CITY_WARM_FEEDS.filter((f) => {
    for (const scene of wanted) {
      const prefixes = SCENE_FEED_PREFIXES[scene] || [];
      if (prefixes.some(p => String(f.name || '').startsWith(p))) return true;
    }
    return false;
  });
  return out.length ? out : CITY_WARM_FEEDS.slice(0, 12);
}

const CITY_KEYS = Object.keys(CITIES);
const CITY_ALIAS = new Map();
for (const key of CITY_KEYS) {
  const short = key.replace(/市$/, '');
  CITY_ALIAS.set(key, key);
  CITY_ALIAS.set(short, key);
}
// 部分城市在地区字典中不带「市」或使用别名
['北京', '上海', '天津', '重庆'].forEach(n => { if (CITY_ALIAS.has(n + '市')) CITY_ALIAS.set(n, n + '市'); });

function normalizeCityInput(input) {
  let s = String(input == null ? '' : input).trim();
  if (!s) return '';
  s = s.split(/[·・,，\s]/)[0];
  return s.slice(0, 30);
}

function findCity(input) {
  const s = normalizeCityInput(input);
  if (!s) return null;
  const key = CITY_ALIAS.get(s) || CITY_ALIAS.get(s + '市') || '';
  if (!key) return null;
  const c = CITIES[key];
  if (!c || !c.cityId || !Number.isFinite(Number(c.lat)) || !Number.isFinite(Number(c.lng))) return null;
  return { name: key, short: key.replace(/市$/, ''), cityId: c.cityId, province: c.province || '', lat: Number(c.lat), lng: Number(c.lng) };
}

function isSupportedCity(input) {
  return !!findCity(input);
}

/* ---------- 县级市/未开通城市 → 就近可服务城市（地级市/省会） ---------- */
const REGION_DATA = require('../data/regions.json');
const COUNTY_PARENT = new Map();
const CITY_PROVINCE = new Map();
const PROVINCE_HUB = {};
const SERVICE_HUB_ORDER = ['北京市', '上海市', '广州市', '深圳市', '杭州市', '南京市', '成都市', '重庆市', '武汉市', '西安市', '苏州市', '长沙市', '郑州市', '天津市', '合肥市', '宁波市', '佛山市', '东莞市', '厦门市', '济南市', '青岛市', '沈阳市', '大连市', '昆明市', '福州市'];
for (const name of SERVICE_HUB_ORDER) {
  const c = CITIES[name];
  if (c && c.province && !PROVINCE_HUB[c.province]) PROVINCE_HUB[c.province] = name;
}
for (const key of CITY_KEYS) {
  const c = CITIES[key];
  if (c && c.province && !PROVINCE_HUB[c.province]) PROVINCE_HUB[c.province] = key;
}
for (const reg of (Array.isArray(REGION_DATA) ? REGION_DATA : [])) {
  const province = String((reg && reg.province) || '');
  for (const ct of ((reg && reg.cities) || [])) {
    const city = String((ct && ct.city) || '');
    if (!city) continue;
    if (!CITY_PROVINCE.has(city)) CITY_PROVINCE.set(city, province);
    for (const d of ((ct && ct.districts) || [])) {
      const dn = String(d || '');
      if (!dn || dn === city) continue;
      // 义乌市、昆山市、慈溪市等县级市在地区字典中挂在所属地级市下，映射到该地级市（若美团支持）
      if (!COUNTY_PARENT.has(dn) && CITIES[city]) COUNTY_PARENT.set(dn, city);
    }
  }
}

/**
 * 解析实际用于目录同步/实时检索的服务城市：
 * - 支持的地级市直接返回；
 * - 县级市（义乌/昆山等）映射到所属地级市；
 * - 其他未在美团城市字典的县级市/地区（仙桃/潜江/天门等）映射到本省服务枢纽城市。
 * mapped=true 时调用方需把服务城市商品标记为“就近城市推荐”，避免客户端按本地城市过滤后空白。
 */
function resolveServiceCity(input) {
  const inputCity = normalizeCityInput(input);
  if (!inputCity) return null;
  const direct = findCity(inputCity);
  if (direct) return { city: direct, mapped: false, inputCity: direct.name };
  // 兼容不带「市」后缀的县级市（仙桃/义乌/昆山）：按补全「市」后的名字查归属地/省份
  const lookups = [inputCity];
  if (!/(市|自治州|地区|盟|特别行政区|县|区|旗)$/.test(inputCity)) lookups.push(inputCity + '市');
  for (const name of lookups) {
    const parentName = COUNTY_PARENT.get(name) || '';
    const parent = parentName ? findCity(parentName) : null;
    if (parent) return { city: parent, mapped: true, inputCity };
    const province = CITY_PROVINCE.get(name) || '';
    const hubName = province ? (PROVINCE_HUB[province] || '') : '';
    const hub = hubName ? findCity(hubName) : null;
    if (hub) return { city: hub, mapped: true, inputCity };
  }
  return { city: null, mapped: false, inputCity };
}

/* ---------- 周边城市计算（按城市坐标球面距离，供跨城兜底推荐/巡检使用） ---------- */
function haversineKm(aLat, aLng, bLat, bLng) {
  const toRad = (d) => (Number(d) * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(bLat - aLat);
  const dLng = toRad(bLng - aLng);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}
const nearbyCityCache = new Map();
/**
 * 查找距离当前城市最近的周边城市（默认 <=150km，最多 5 个）。
 * @returns {Array<{name:string,short:string,cityId:string,province:string,lat:number,lng:number,distanceKm:number}>}
 */
function nearbyCities(input, opts = {}) {
  const origin = input && typeof input === 'object' && input.name && Number.isFinite(Number(input.lat)) ? input : findCity(input);
  if (!origin) return [];
  const maxKm = Number(opts.maxKm) > 0 ? Number(opts.maxKm) : 150;
  const limit = Math.max(1, Math.min(8, Number(opts.limit) || 5));
  const cacheKey = `${origin.name}|${maxKm}|${limit}`;
  const hit = nearbyCityCache.get(cacheKey);
  if (hit) return hit.slice();
  const originLat = Number(origin.lat);
  const originLng = Number(origin.lng);
  const candidates = [];
  for (const key of CITY_KEYS) {
    if (key === origin.name) continue;
    const c = CITIES[key];
    if (!c || !c.cityId || !Number.isFinite(Number(c.lat)) || !Number.isFinite(Number(c.lng))) continue;
    const d = haversineKm(originLat, originLng, Number(c.lat), Number(c.lng));
    if (!Number.isFinite(d) || d > maxKm) continue;
    candidates.push({
      name: key, short: key.replace(/市$/, ''), cityId: c.cityId, province: c.province || '',
      lat: Number(c.lat), lng: Number(c.lng), distanceKm: Math.round(d * 10) / 10
    });
  }
  candidates.sort((a, b) => (a.distanceKm - b.distanceKm) || String(a.name).localeCompare(String(b.name), 'zh-CN'));
  const out = candidates.slice(0, limit);
  if (nearbyCityCache.size > 500) nearbyCityCache.clear();
  nearbyCityCache.set(cacheKey, out);
  return out.slice();
}

const inflight = new Map();
let runningCities = 0;
const cityWaiters = [];
// 用户触发的按需快同步走优先通道（最多占 1 个保留槽位），避免被后台预热/每日刷新排在后面干等
function acquireCity(priority) {
  const cap = priority ? (CITY_CONCURRENCY + 1) : CITY_CONCURRENCY;
  if (runningCities < cap) { runningCities += 1; return Promise.resolve(); }
  return new Promise(resolve => cityWaiters.push({ priority: !!priority, resolve: () => { runningCities += 1; resolve(); } }));
}
function releaseCity() {
  runningCities = Math.max(0, runningCities - 1);
  // 优先叫醒等待中的用户快同步
  const idx = cityWaiters.findIndex(w => w.priority);
  const next = idx >= 0 ? cityWaiters.splice(idx, 1)[0] : cityWaiters.shift();
  if (next) next.resolve();
}

function cityIdPrefix(cityName) {
  const hash = crypto.createHash('md5').update(String(cityName)).digest('hex').slice(0, 6);
  return `c${hash}`;
}

async function syncCityCatalog(ctx, city, opts = {}) {
  const channel = await ctx.store.get('channels', 'meituan');
  if (!channel || channel.status !== 'connected') {
    return { city: city.name, cityId: city.cityId, ok: false, error: 'CHANNEL_NOT_CONNECTED', count: 0 };
  }
  const latitude = Math.round(city.lat * 1000000);
  const longitude = Math.round(city.lng * 1000000);
  const idPrefix = cityIdPrefix(city.name);
  // 预热会显式传入 CITY_DEEP_FEEDS / CITY_FEEDS（与默认全量供给一致），同样视为完整目录同步
  const usingDefaultFeeds = !(Array.isArray(opts.feeds) && opts.feeds.length)
    || opts.feeds === CITY_FEEDS || opts.feeds === CITY_DEEP_FEEDS;
  const feeds = (Array.isArray(opts.feeds) && opts.feeds.length) ? opts.feeds : CITY_FEEDS;
  const usingFastFeeds = opts.fast === true || feeds === CITY_FAST_FEEDS;
  const queue = feeds.slice();
  const errors = [];
  const pendingMap = new Map();
  // 全量同步落库节流（毫秒）：避免持续写满云盘 IO 导致用户搜索变慢；按需快同步批量小、优先让首屏尽快有当地商品
  const writePauseMs = opts.writePauseMs !== undefined ? Math.max(0, Number(opts.writePauseMs) || 0) : (usingFastFeeds ? 0 : 250);
  // 分批早写：不再等整城同步结束才落库，用户换城市时当地商品可以边同步边展示
  // 快同步更早落第一批数据（60 件 / 300ms），让客户端首批商品更快出现，其余批次边拉边写
  const flushThreshold = usingFastFeeds ? 60 : 800;
  const flushEveryMs = usingFastFeeds ? 300 : 1500;
  let lastFlushAt = Date.now();
  let okFeeds = 0;
  let fetched = 0;
  let upserted = 0;
  let pages = 0;
  let doneFeeds = 0;
  const startedAt = Date.now();
  // 上游标记已下架 / 不可售的商品（saleStatus=false）：同步结束后把本地旧商品一并下架
  const unavailableIds = new Set();
  // 全量同步单城商品量可达数万条：积压到一定量就分批落库，避免整城商品长期占用内存
  let flushChain = Promise.resolve();
  // 门店索引样本：同步完成后沉淀成城市门店索引（限量，避免门店写入拖慢同步）
  const storeSample = new Map();
  const flushPending = () => {
    if (pendingMap.size === 0) return flushChain;
    const batch = Array.from(pendingMap.values());
    for (const w of batch) {
      if (storeSample.size >= 3000) break;
      if (w && w.common && (w.common.storeName || w.common.shopName || w.common.hotelName)) storeSample.set(w.id, w);
    }
    pendingMap.clear();
    flushChain = flushChain.then(async () => {
      try {
        const applied = await channelSync.applyProductWrites(ctx, batch, 300, { pauseMs: writePauseMs });
        upserted += Number(applied.upserted) || 0;
      } catch (e) {
        errors.push(`批量写入: ${e && e.message ? e.message : String(e)}`);
      }
    });
    return flushChain;
  };
  const worker = async () => {
    while (queue.length) {
      const feed = queue.shift();
      let lastErr = null;
      // 美团联盟对高频请求返回「请求过于频繁」：退避重试两次，降低丢品类概率
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const res = await channelSync.syncChannelProducts(ctx, channel, {
            platform: feed.platform,
            bizLine: feed.bizLine,
            scene: feed.scene,
            listTopiId: feed.listTopiId,
            searchText: feed.searchText,
            sortField: feed.sortField,
            ascDescOrder: feed.ascDescOrder,
            searchId: feed.searchId,
            businessAreaId: feed.businessAreaId,
            maxPages: feed.maxPages || 1,
            pageSize: feed.pageSize || 20,
            allowedScenes: feed.allowedScenes,
            city: city.name,
            cityId: city.cityId,
            latitude,
            longitude,
            idPrefix,
            maxDistanceByScene: MAX_DISTANCE_BY_SCENE,
            deferWrites: true,
            fetchImpl: opts.fetchImpl,
            timeoutMs: opts.timeoutMs
          });
          okFeeds += 1;
          fetched += Number(res.fetched) || 0;
          pages += Number(res.pages) || 0;
          for (const item of (res.pendingWrites || [])) pendingMap.set(item.id, item);
          for (const ext of (res.unavailableIds || [])) unavailableIds.add(String(ext));
          lastErr = null;
          if (pendingMap.size >= flushThreshold || (pendingMap.size > 0 && Date.now() - lastFlushAt >= flushEveryMs)) {
            await flushPending();
            lastFlushAt = Date.now();
          }
          break;
        } catch (e) {
          lastErr = e;
          if (attempt < 2 && /频繁|rate|timeout|超时|稍后|fetch failed|network|ECONN|socket/i.test(String(e && e.message))) {
            await new Promise(r => setTimeout(r, 700 * (attempt + 1)));
            continue;
          }
          break;
        }
      }
      if (lastErr) errors.push(`${feed.name}: ${lastErr && lastErr.message ? lastErr.message : String(lastErr)}`);
      doneFeeds += 1;
      if (doneFeeds % 100 === 0) {
        console.log(`[cityCatalog] ${city.name} progress ${doneFeeds}/${feeds.length} pages=${pages} fetched=${fetched} pending=${pendingMap.size} elapsed=${Date.now() - startedAt}ms`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(FEED_CONCURRENCY, feeds.length) }, worker));
  await flushPending();
  await flushChain;
  // 同步即沉淀门店索引：首页/切换城市/搜索之外，城市目录同步也会把本地门店写入 stores
  if (storeSample.size) {
    try {
      await storeIndex.upsertFromProducts(ctx, city.name, Array.from(storeSample.values()).map(w => ({ ...(w.common || {}), id: w.id })), usingFastFeeds ? 'city_fast_sync' : 'city_sync');
    } catch (e) { /* 门店索引失败不影响目录同步 */ }
  }
  // 下架上游已标记不可售的商品（仅下架本地已存在且在售的同城商品，不动手动/已下架商品）
  let offlineInvalid = 0;
  if (unavailableIds.size && opts.offlineInvalid !== false) {
    const key = channel.key || 'meituan';
    const ids = Array.from(unavailableIds).map(ext => `${key}_${idPrefix}_${ext}`.slice(0, 80));
    for (let i = 0; i < ids.length; i += 300) {
      if (i > 0 && writePauseMs > 0) await delay(writePauseMs);
      const batch = ids.slice(i, i + 300);
      const nowOff = Date.now();
      try {
        if (typeof ctx.store.bulkUpsert === 'function') {
          const r = await ctx.store.bulkUpsert('products', batch.map(id => ({
            id,
            patch: { status: 'offline', offlineReason: 'upstream_unavailable', offlineAt: nowOff, updatedAt: nowOff }
          })), { skipExisting: (ex) => ex.status !== 'active' || ex.manual === true, lockExisting: false });
          offlineInvalid += Number(r.upserted) || 0;
        } else {
          await ctx.store.transaction(async (tx) => {
            for (const id of batch) {
              const cur = await tx.get('products', id);
              if (cur && cur.status === 'active' && !cur.manual) {
                await tx.update('products', id, { status: 'offline', offlineReason: 'upstream_unavailable', offlineAt: nowOff, updatedAt: nowOff }, { expectedVersion: cur._v });
                offlineInvalid += 1;
              }
            }
          });
        }
      } catch (e) {
        errors.push(`下架失效商品: ${e && e.message ? e.message : String(e)}`);
      }
    }
  }
  console.log(`[cityCatalog] ${city.name} synced feeds=${okFeeds}/${feeds.length} pages=${pages} fetched=${fetched} upserted=${upserted} offlineInvalid=${offlineInvalid} errors=${errors.length} elapsed=${Date.now() - startedAt}ms`);
  const now = Date.now();
  const prev = await ctx.store.get('city_catalogs', city.name).catch(() => null);
  // 只做存在性检查（走城市索引 LIMIT 1 且不排序），不做 COUNT(*)：
  // 城市+状态排序索引下 COUNT 或 ORDER BY id 会扫描全城数万行并 filesort（实测 80 秒以上）
  let count = 0;
  try {
    const q = await ctx.store.query('products', {
      where: { city: city.name, status: 'active' },
      fields: ['id'], limit: 1, offset: 0, skipCount: true, noOrder: true,
      forceIndex: 'idx_products_status_city_sort', maxExecutionMs: 1500
    });
    const has = !!(q && Array.isArray(q.items) && q.items.length);
    if (has) count = Number(prev && prev.count) || Math.max(1, Number(upserted) || 0);
  } catch (e) { count = Number(prev && prev.count) || 0; }
  // 至少 70% 供给成功才认为本轮全量同步完成，避免被限流时把残缺目录标记为已完成
  const complete = okFeeds > 0 && okFeeds >= Math.ceil(feeds.length * 0.7);
  const record = {
    city: city.name, cityId: city.cityId, province: city.province,
    count, fetched, upserted, okFeeds, feeds: feeds.length,
    // 只有使用完整同城供给同步成功后才标记为当前目录版本，轻量预热 / 单品类补同步不覆盖
    richVersion: (usingDefaultFeeds && complete) ? CATALOG_VERSION : ((prev && prev.richVersion) || 0),
    // 按需快同步成功标记：6 小时内直接复用该城已落库的当地商品，不再反复触发整城同步
    fastVersion: (usingFastFeeds && complete) ? FAST_VERSION : ((prev && prev.fastVersion) || 0),
    fastSyncedAt: (usingFastFeeds && complete) ? now : ((prev && prev.fastSyncedAt) || 0),
    errors: errors.slice(0, 5),
    // 轻量补同步不覆盖原有完整同步时间，避免把同城完整目录刷新 TTL 往后推
    syncedAt: (opts.preserveSyncedAt && prev && prev.syncedAt) ? prev.syncedAt : (okFeeds > 0 ? now : (prev && prev.syncedAt) || 0),
    failedAt: opts.preserveSyncedAt ? ((prev && prev.failedAt) || 0) : (complete ? 0 : now),
    updatedAt: now
  };
  try {
    if (prev) await ctx.store.update('city_catalogs', city.name, record, { expectedVersion: prev._v });
    else await ctx.store.insert('city_catalogs', city.name, { id: city.name, ...record, createdAt: now });
  } catch (e) { /* 记录失败不影响已同步商品 */ }
  // 只失效当前城市目录，避免全局缓存同时过期（轻量闪购补同步不必清全局缓存）
  if (!opts.skipClearCache) {
    try { require('./catalog').clearCatalogCaches(ctx, city.name); } catch (e) { /* 缓存失效失败不影响目录同步结果 */ }
  }
  return { city: city.name, cityId: city.cityId, ok: okFeeds > 0, count, fetched, upserted, offlineInvalid, okFeeds, errors };
}

async function ensureCitySynced(ctx, cityInput, opts = {}) {
  const city = findCity(cityInput);
  if (!city) return { city: normalizeCityInput(cityInput), found: false, synced: false };
  if (ctx.config && ctx.config.liveChannelCalls === false) {
    return { city: city.name, found: true, synced: false, reason: 'live_disabled' };
  }
  const ttl = Number(opts.ttlMs) > 0 ? Number(opts.ttlMs) : SYNC_TTL_MS;
  let rec = null;
  try { rec = await ctx.store.get('city_catalogs', city.name); } catch (e) { rec = null; }
  if (!opts.force) {
    const richOk = !!(rec && (Number(rec.richVersion) || 0) >= CATALOG_VERSION);
    if (richOk && rec.syncedAt && Date.now() - rec.syncedAt < ttl) {
      return { city: city.name, found: true, synced: false, cached: true, count: Number(rec.count) || 0 };
    }
    if (opts.fast && rec && Number(rec.fastVersion) >= FAST_VERSION && rec.fastSyncedAt
      && Date.now() - rec.fastSyncedAt < FAST_TTL_MS && Number(rec.count) > 0) {
      return { city: city.name, found: true, synced: false, cached: true, fast: true, count: Number(rec.count) || 0 };
    }
    if (rec && rec.failedAt && Date.now() - rec.failedAt < RETRY_COOLDOWN_MS) {
      return { city: city.name, found: true, synced: false, cooling: true, count: Number(rec.count) || 0 };
    }
  }
  if (inflight.has(city.name)) return inflight.get(city.name);
  // 跨 worker 互斥：同一城市短时间只允许一个进程跑同步，避免多 worker 重复请求上游、重复写库
  let sharedCache = null;
  let lockKey = '';
  if (!opts.skipLock) {
    try {
      const { getSharedCache } = require('../cacheRedis');
      sharedCache = getSharedCache(ctx && ctx.config && ctx.config.redisUrl);
      if (sharedCache) {
        lockKey = `cps:citysync:lock:${city.name}`;
        const lockState = await sharedCache.setNx(lockKey, String(process.pid || 1), 300).catch(() => 'unavailable');
        if (lockState === 'busy') {
          return { city: city.name, found: true, synced: false, syncing: true, count: Number(rec && rec.count) || 0 };
        }
        if (lockState !== 'ok') lockKey = '';
      }
    } catch (e) { sharedCache = null; lockKey = ''; }
  }
  const callOpts = Object.assign({}, opts);
  if (!Array.isArray(callOpts.feeds) || !callOpts.feeds.length) {
    if (callOpts.fast) callOpts.feeds = CITY_FAST_FEEDS;
  }
  const p = (async () => {
    await acquireCity(!!opts.fast);
    try { return await syncCityCatalog(ctx, city, callOpts); }
    finally {
      releaseCity();
      if (lockKey && sharedCache) sharedCache.del(lockKey).catch(() => {});
    }
  })().catch(e => ({ city: city.name, cityId: city.cityId, ok: false, count: 0, error: e && e.message ? e.message : String(e) }))
    .finally(() => { inflight.delete(city.name); });
  inflight.set(city.name, p);
  return p;
}

function isCitySyncing(cityInput) {
  const city = findCity(cityInput);
  const key = city ? city.name : normalizeCityInput(cityInput);
  return !!(key && inflight.has(key));
}

/** 等首批当地商品落库（按需快同步边写边展示）：有数据立即返回，避免首屏一直等整城同步完成 */
async function waitForFirstCityProducts(ctx, cityInput, waitMs = 2200) {
  const city = findCity(cityInput);
  if (!city) return false;
  const deadline = Date.now() + Math.max(0, Number(waitMs) || 0);
  while (Date.now() < deadline) {
    try {
      const q = await ctx.store.query('products', {
        where: { status: 'active', city: city.name, catalogScope: 'city' },
        limit: 1, offset: 0, skipCount: true,
        forceIndex: 'idx_products_status_city_sort'
      });
      if (q && Array.isArray(q.items) && q.items.length) return true;
    } catch (e) { /* 查询失败继续等 */ }
    await delay(180);
  }
  return false;
}

/**
 * 闪购超市同城轻量补同步：已有同城目录的城市（老目录可能只有闪购医药）后台补拉超市便利/生鲜/零食日用，
 * 每个城市 12 小时内最多执行一次，避免整城全量重跑；不影响同城完整目录的刷新时间。
 */
const INSTANT_MARKET_TTL_MS = 12 * 60 * 60 * 1000;
const instantMarketMarker = new Map();
const instantMarketInflight = new Map();
function ensureInstantMarket(ctx, cityInput) {
  const city = findCity(cityInput);
  if (!city) return Promise.resolve({ city: normalizeCityInput(cityInput), found: false, synced: false });
  if (ctx && ctx.config && ctx.config.liveChannelCalls === false) return Promise.resolve({ city: city.name, found: true, synced: false, reason: 'live_disabled' });
  const last = Number(instantMarketMarker.get(city.name)) || 0;
  if (Date.now() - last < INSTANT_MARKET_TTL_MS) return Promise.resolve({ city: city.name, synced: false, cached: true });
  if (instantMarketInflight.has(city.name)) return instantMarketInflight.get(city.name);
  const feeds = CITY_WARM_FEEDS.filter(f => String(f.name || '').startsWith('闪购') || String(f.name || '').startsWith('预热闪购'));
  const p = (async () => {
    try {
      const rec = await ctx.store.get('city_catalogs', city.name).catch(() => null);
      if (!rec || (Number(rec.richVersion) || 0) < CATALOG_VERSION) return { city: city.name, synced: false, reason: 'no_catalog' };
      instantMarketMarker.set(city.name, Date.now());
      await acquireCity();
      try {
        return await syncCityCatalog(ctx, city, {
          feeds, writePauseMs: 300, timeoutMs: 9000, skipClearCache: true, preserveSyncedAt: true
        });
      } finally { releaseCity(); }
    } catch (e) {
      instantMarketMarker.delete(city.name);
      return { city: city.name, synced: false, error: e && e.message ? e.message : String(e) };
    }
  })().finally(() => { instantMarketInflight.delete(city.name); });
  instantMarketInflight.set(city.name, p);
  return p;
}

/* ---------- 美团实时同城搜索：按关键词/店名检索当前城市全部可售套餐 ---------- */
const LIVE_SEARCH_TTL_MS = 20 * 60 * 1000;
// 实时搜索按关键词发起 3 路并行（到店/外卖/闪购），提升并发避免单个慢请求堵住全部搜索
const LIVE_SEARCH_CONCURRENCY = 6;
const liveSearchCache = new Map();
const liveSearchItems = new Map();
const liveSearchInflight = new Map();
let runningSearches = 0;
const searchWaiters = [];
function acquireSearch() {
  if (runningSearches < LIVE_SEARCH_CONCURRENCY) { runningSearches += 1; return Promise.resolve(); }
  return new Promise(resolve => searchWaiters.push(() => { runningSearches += 1; resolve(); }));
}
function releaseSearch() {
  runningSearches = Math.max(0, runningSearches - 1);
  const next = searchWaiters.shift();
  if (next) next();
}

/**
 * 用户搜索任意店名/品类/外卖关键词时，实时调用美团同城搜索并落库，保证“美团有的套餐都能搜到”。
 * - 按城市 + 关键词缓存 20 分钟，同关键词并发请求复用同一次检索
 * - 到店搜索不带 bizLine，一次覆盖到餐/到综（并可能混有到家商品）
 * - 外卖场景/通用搜索补充到家搜索，按离用户最近排序
 */
async function searchCityLive(ctx, cityInput, keyword, opts = {}) {
  const kw = String(keyword || '').trim().slice(0, 40);
  // 至少 2 个字符，或单个汉字（如「面」「茶」）也实时检索
  if (!kw || (kw.length < 2 && !/^[\u4e00-\u9fa5]$/.test(kw))) return { searched: false, reason: 'keyword_too_short' };
  const city = cityInput && typeof cityInput === 'object' ? cityInput : findCity(cityInput || '');
  if (!city) return { searched: false, reason: 'city_not_found' };
  if (ctx.config && ctx.config.liveChannelCalls === false) return { searched: false, reason: 'live_disabled' };
  const scene = String(opts.scene || '').trim();
  const sceneTag = ['groupbuy', 'waimai', 'instant', 'hotel', 'ticket'].includes(scene) ? scene : 'all';
  const cacheKey = `${city.name}|${sceneTag}|${kw}`;
  const now = Date.now();
  const hit = liveSearchCache.get(cacheKey);
  if (hit && now - hit.at < LIVE_SEARCH_TTL_MS && !opts.force) {
    const cachedItems = liveSearchItems.get(cacheKey);
    return { searched: false, cached: true, ok: hit.ok, count: hit.count, items: (cachedItems && cachedItems.items) || [] };
  }
  if (liveSearchInflight.has(cacheKey)) return liveSearchInflight.get(cacheKey);
  const task = (async () => {
    await acquireSearch();
    try {
      const channel = await ctx.store.get('channels', 'meituan');
      if (!channel || channel.status !== 'connected') return { searched: false, reason: 'channel_not_connected' };
      const latRaw = Number(opts.lat); const lngRaw = Number(opts.lng);
      const hasUserCoords = Number.isFinite(latRaw) && latRaw !== 0 && Number.isFinite(lngRaw) && lngRaw !== 0;
      const lat = hasUserCoords ? latRaw : city.lat;
      const lng = hasUserCoords ? lngRaw : city.lng;
      const base = {
        city: city.name,
        cityId: city.cityId,
        latitude: Math.round(lat * 1000000),
        longitude: Math.round(lng * 1000000),
        idPrefix: cityIdPrefix(city.name),
        deferWrites: true,
        fetchImpl: opts.fetchImpl || ctx.fetchImpl,
        endpoint: opts.endpoint,
        timeoutMs: 9000
      };
      // 门店名搜索不锁死单一业务线：十足便利店/好想来等连锁及大量单店在美团属于零售门店券/闪购/外卖，
      // 首页只取各业务线第一页（3 路并行），先快速返回门店结果；不按当前 tab 丢掉跨场景门店匹配。
      const storeSearchFeeds = [
        { platform: 2, searchText: kw, sortField: 6, maxPages: 1, pageSize: SEARCH_PAGE_SIZE },
        { platform: 1, searchText: kw, sortField: 6, maxPages: 1, pageSize: SEARCH_PAGE_SIZE },
        { platform: 1, bizLine: 5, searchText: kw, sortField: 6, maxPages: 1, pageSize: SEARCH_PAGE_SIZE, allowedScenes: ['instant'] }
      ];
      let feeds = [];
      if (scene === 'hotel') {
        feeds = [
          { platform: 2, bizLine: 3, searchText: kw, sortField: 6, maxPages: 1, pageSize: SEARCH_PAGE_SIZE },
          { platform: 2, searchText: kw, sortField: 6, maxPages: 1, pageSize: SEARCH_PAGE_SIZE }
        ];
      } else if (scene === 'ticket') {
        feeds = [
          { platform: 2, bizLine: 4, searchText: kw, sortField: 6, maxPages: 1, pageSize: SEARCH_PAGE_SIZE },
          { platform: 2, searchText: kw, sortField: 6, maxPages: 1, pageSize: SEARCH_PAGE_SIZE }
        ];
      } else {
        // groupbuy / waimai / instant / 全部门店共用三路，保证任何分类下都能搜到门店
        feeds = storeSearchFeeds;
      }
      const queue = feeds.slice();
      const pending = new Map();
      const errors = [];
      let ok = 0; let fetched = 0;
      const workers = Array.from({ length: Math.min(LIVE_SEARCH_CONCURRENCY, queue.length) }, async () => {
        while (queue.length) {
          const feed = queue.shift();
          let lastErr = null;
          for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
              const r = await channelSync.syncChannelProducts(ctx, channel, { ...base, ...feed });
              ok += 1;
              fetched += Number(r.fetched) || 0;
              for (const item of (r.pendingWrites || [])) pending.set(item.id, item);
              lastErr = null;
              break;
            } catch (e) {
              lastErr = e;
              if (attempt < 1 && /频繁|rate|超时|timeout|稍后|fetch failed|network|ECONN|socket/i.test(String(e && e.message))) {
                await new Promise(r => setTimeout(r, 700));
                continue;
              }
              break;
            }
          }
          if (lastErr) errors.push((lastErr && lastErr.message) || String(lastErr));
        }
      });
      await Promise.all(workers);
      let upserted = 0;
      if (pending.size > 0) {
        try {
          const applied = await channelSync.applyProductWrites(ctx, Array.from(pending.values()), 300, { pauseMs: 0 });
          upserted = Number(applied.upserted) || 0;
        } catch (e) { errors.push((e && e.message) || String(e)); }
        /* 目录缓存按短 TTL + SWR 自动刷新，实时检索落库后不再清空 catalog: 前缀 */
      }
      if (ok > 0) {
        if (liveSearchCache.size > 300) { liveSearchCache.clear(); liveSearchItems.clear(); }
        const at = Date.now();
        const items = Array.from(pending.values()).map(w => ({
          id: w.id, ...w.common, status: 'active', emoji: '🛍️', createdAt: (w.common && w.common.createdAt) || at
        }));
        // 搜索即入库：把实时检索返回的门店沉淀到门店索引，后续搜索可直接命中本地门店
        if (items.length) {
          try { await storeIndex.upsertFromProducts(ctx, city.name, items, 'live_search'); } catch (e) { /* 门店索引失败不影响搜索 */ }
        }
        liveSearchCache.set(cacheKey, { at, ok: true, count: upserted });
        if (liveSearchItems.size > 50) liveSearchItems.clear();
        liveSearchItems.set(cacheKey, { at, items });
        return { searched: true, ok: true, city: city.name, keyword: kw, count: pending.size, upserted, fetched, errors: errors.slice(0, 3), items };
      }
      return { searched: true, ok: false, city: city.name, keyword: kw, count: 0, errors: errors.slice(0, 3), items: [] };
    } finally {
      releaseSearch();
    }
  })().catch(e => ({ searched: false, error: (e && e.message) || String(e) }))
    .finally(() => liveSearchInflight.delete(cacheKey));
  liveSearchInflight.set(cacheKey, task);
  return task;
}

/* ---------- 全城后台预热（可断点续跑：已同步城市按 TTL 跳过） ---------- */
const WARM_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const WARM_PRIORITY = ['北京市', '上海市', '广州市', '深圳市', '杭州市', '成都市', '重庆市', '武汉市', '西安市', '南京市', '天津市', '苏州市', '长沙市', '郑州市', '东莞市', '青岛市', '宁波市', '佛山市', '合肥市', '厦门市', '济南市', '大连市', '沈阳市', '昆明市', '福州市'];
const warmState = { running: false, startedAt: 0, finishedAt: 0, total: 0, done: 0, ok: 0, failed: 0, current: '', lastError: '', mode: 'warm' };
let warmAbort = false;

function warmupStatus() { return { ...warmState }; }
function delay(ms) { return new Promise(r => setTimeout(r, ms)); }

async function runWarmupPass(ctx, opts = {}) {
  const isDeep = !!opts.deep;
  const feeds = Array.isArray(opts.feeds) && opts.feeds.length ? opts.feeds : (isDeep ? CITY_DEEP_FEEDS : CITY_WARM_FEEDS);
  const warmTtlMs = Number(opts.warmTtlMs) > 0 ? Number(opts.warmTtlMs) : (isDeep ? SYNC_TTL_MS : WARM_TTL_MS);
  const only = String(opts.city || '').trim();
  const priorityOnly = !!opts.priorityOnly;
  const maxCities = Number(opts.maxCities) > 0 ? Number(opts.maxCities) : 0;
  const targets = [];
  for (const name of CITY_KEYS) {
    const city = findCity(name);
    if (!city) continue;
    if (only && city.name !== only && city.short !== only) continue;
    if (priorityOnly && WARM_PRIORITY.indexOf(city.name) < 0) continue;
    let rec = null;
    try { rec = await ctx.store.get('city_catalogs', city.name); } catch (e) { rec = null; }
    if (!opts.force && rec && rec.syncedAt && Date.now() - rec.syncedAt < warmTtlMs && Number(rec.count) > 0) {
      // 深度预热要求目录版本达标；轻量预热只看 TTL
      if (!isDeep || (Number(rec.richVersion) || 0) >= CATALOG_VERSION) continue;
    }
    targets.push(city);
  }
  targets.sort((a, b) => {
    const ia = WARM_PRIORITY.indexOf(a.name);
    const ib = WARM_PRIORITY.indexOf(b.name);
    return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
  });
  if (maxCities > 0 && targets.length > maxCities) targets.length = maxCities;
  warmState.total = targets.length;
  warmState.done = 0;
  warmState.ok = 0;
  warmState.failed = 0;
  warmState.current = '';
  let consecutiveFail = 0;
  try {
    for (const city of targets) {
      if (warmAbort) break;
      warmState.current = city.name;
      let res = null;
      try {
        res = await ensureCitySynced(ctx, city.name, { force: true, feeds, timeoutMs: opts.timeoutMs, fetchImpl: opts.fetchImpl });
      } catch (e) {
        res = { ok: false, error: e && e.message ? e.message : String(e) };
      }
      warmState.done += 1;
      if (res && res.ok) {
        warmState.ok += 1;
        consecutiveFail = 0;
      } else {
        warmState.failed += 1;
        consecutiveFail += 1;
        warmState.lastError = `${city.name}：${(res && (res.error || (res.errors && res.errors[0]))) || '同步失败'}`;
      }
      // 连续失败视为上游限流/异常：暂停本轮，已完成进度保留，稍后可续跑
      if (consecutiveFail >= 6) {
        warmState.lastError = `连续 ${consecutiveFail} 个城市同步失败，已暂停本轮（${warmState.lastError}）`;
        break;
      }
      if (opts.delayMs !== 0) await delay(Number(opts.delayMs) > 0 ? Number(opts.delayMs) : 500);
    }
  } finally {
    warmState.running = false;
    warmState.finishedAt = Date.now();
    warmState.current = '';
  }
  return warmupStatus();
}

function startWarmup(ctx, opts = {}) {
  if (warmState.running) return warmupStatus();
  if (!ctx || !ctx.store) return warmupStatus();
  if (ctx.config && ctx.config.liveChannelCalls === false) {
    warmState.lastError = '实时渠道调用已关闭，未启动预热';
    return warmupStatus();
  }
  warmAbort = false;
  warmState.running = true;
  warmState.startedAt = Date.now();
  warmState.finishedAt = 0;
  warmState.lastError = '';
  warmState.mode = opts.deep ? 'deep' : 'warm';
  const runOpts = { ...opts, deep: !!opts.deep, feeds: opts.deep ? CITY_DEEP_FEEDS : (Array.isArray(opts.feeds) && opts.feeds.length ? opts.feeds : CITY_WARM_FEEDS) };
  runWarmupPass(ctx, runOpts).catch(e => {
    warmState.running = false;
    warmState.finishedAt = Date.now();
    warmState.lastError = e && e.message ? e.message : String(e);
  });
  return warmupStatus();
}

function stopWarmup() {
  warmAbort = true;
  return warmupStatus();
}

/**
 * 关键词检索索引预热：按城市把 idx_products_kw_city 的索引页读进 InnoDB 缓冲池，
 * 避免服务重启/冷启动后每个城市的第一次搜索都要冷盘扫描整段索引（小内存云盘上可达十几秒）。
 */
async function prewarmSearchIndex(ctx, opts = {}) {
  const list = Array.isArray(opts.cities) && opts.cities.length ? opts.cities : WARM_PRIORITY;
  const startedAt = Date.now();
  let warmed = 0;
  for (const name of list) {
    const city = findCity(name);
    if (!city) continue;
    try {
      const rec = await ctx.store.get('city_catalogs', city.name).catch(() => null);
      if (!rec || (Number(rec.richVersion) || 0) < CATALOG_VERSION) continue;
      await ctx.store.query('products', {
        where: { status: 'active', city: city.name, catalogScope: 'city' },
        search: { keyword: 'zzzzzz', fields: ['title', 'spec', 'brand', 'platform', 'category'] },
        likeSearch: true,
        forceIndex: 'idx_products_kw_city',
        orderBy: 'sortWeight', orderDir: 'desc',
        limit: 1, offset: 0, skipCount: true
      });
      warmed += 1;
      await delay(200);
    } catch (e) { /* 预热失败不影响业务 */ }
  }
  console.log(`[cityCatalog] search index prewarmed cities=${warmed} elapsed=${Date.now() - startedAt}ms`);
  return { warmed };
}

module.exports = {
  CITY_FEEDS, CITY_WARM_FEEDS, CITY_FAST_FEEDS, CITY_DEEP_FEEDS, MAX_DISTANCE_BY_SCENE, SYNC_TTL_MS, CATALOG_VERSION,
  FAST_VERSION, FAST_TTL_MS,
  normalizeCityInput, findCity, resolveServiceCity, isSupportedCity, nearbyCities, buildSupplementFeeds, cityIdPrefix,
  syncCityCatalog, ensureCitySynced, ensureInstantMarket, searchCityLive,
  isCitySyncing, waitForFirstCityProducts,
  warmupStatus, startWarmup, stopWarmup, prewarmSearchIndex
};
