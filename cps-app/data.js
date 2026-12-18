/* 生产配置数据：渠道接入状态、商品、场景与分润计算（内部计算字段不在界面展示） */
(function () {
  /* ===== 生产环境渠道接入配置（唯一数据源）=====
   * connected=true 的渠道才会出现在用户端、参与同款比价与显示为比价来源；
   * 后续接入抖音电商/抖音团购/唯品会/其他联盟时：把对应渠道 connected 改为 true，并在 OFFER_BLUEPRINTS 补充该渠道报价即可自动参与比价，无需修改页面逻辑。
   * 真实生产环境应由后端 /api/channels 返回已接入渠道后覆盖此配置。
   */
  const CHANNELS = [
    { key: 'pdd', name: '拼多多（多多进宝）', shortName: '拼多多', type: 'direct', connected: true, scenes: ['ec'], note: '已对接：企业实名认证提交审核中，当前直连优先；未出单前由聚推客补位' },
    { key: 'meituan', name: '美团联盟', shortName: '美团', type: 'direct', connected: true, scenes: ['waimai', 'hotel', 'groupbuy', 'ticket', 'instant', 'movie'], note: '已对接：企业资质认证成功、钱包实名并绑卡、点击协议已签；合同签约待美团同步供应商联系人姓名' },
    { key: 'taobao', name: '淘宝联盟', shortName: '淘宝', type: 'direct', connected: false, scenes: ['ec', 'waimai', 'instant'], note: 'APPKEY 35551003 审核通过，AppSecret/PID 待配置测通；测通前由聚推客承接淘宝/闪购资源' },
    { key: 'jd', name: '京东联盟', shortName: '京东', type: 'direct', connected: false, scenes: ['ec', 'express', 'instant'], note: '企业推客资质审核中；审核通过前由聚推客承接京东资源' },
    { key: 'fliggy', name: '飞猪 / 四海通', shortName: '飞猪', type: 'direct', connected: false, scenes: ['hotel', 'ticket', 'travel'], note: '飞猪联盟停止新渠道自主入驻，需邀请码；当前由聚推客承接酒店/门票/机票资源' },
    { key: 'douyin_ec', name: '抖音电商精选联盟', shortName: '抖音电商', type: 'direct', connected: false, scenes: ['ec'], note: '改走穿山甲媒体平台电商联盟自助入驻，待完成注册签约；当前由聚推客承接抖音电商资源' },
    { key: 'douyin_local', name: '抖音生活服务团购', shortName: '抖音生活服务', type: 'direct', connected: false, scenes: ['groupbuy', 'waimai'], note: '以服务商/定向邀约为主，暂未直连；当前由聚推客承接抖音团购资源' },
    { key: 'vipshop', name: '唯品会联盟', shortName: '唯品会', type: 'direct', connected: false, scenes: ['ec'], note: '资料已提交审核中；审核通过前由聚推客承接唯品会资源' },
    { key: 'jutuike', name: '聚推客联盟', shortName: '聚推客', publicName: '合作平台', type: 'aggregator', connected: true, scenes: ['waimai', 'groupbuy', 'hotel', 'ticket', 'travel', 'instant', 'movie', 'ec', 'ride', 'express', 'software'], note: '补充聚合：景点门票 / 机票火车票 / 闪购即时零售 / 酒店民宿 / 会员权益 / 快递券 / 打车加油 / 电影票 / 外卖酒店，对用户隐藏渠道名' }
  ];
  const PLATFORM_CHANNEL = {
    '拼多多': 'pdd',
    '美团': 'meituan', '美团外卖': 'meituan', '美团团购': 'meituan', '美团酒店': 'meituan',
    '美团门票': 'meituan', '美团闪购': 'meituan', '美团买药': 'meituan', '美团民宿': 'meituan',
    '淘宝': 'taobao', '天猫': 'taobao', '淘宝闪购': 'taobao',
    '京东': 'jd', '京东秒送': 'jd',
    '飞猪': 'fliggy', '携程': 'jutuike', '同程': 'jutuike', '去哪儿': 'jutuike', '途家民宿': 'jutuike',
    '抖音电商': 'douyin_ec',
    '抖音团购': 'douyin_local', '抖音外卖': 'douyin_local',
    '饿了么': 'jutuike',
    '高德打车': 'jutuike', '滴滴出行': 'jutuike', '滴滴代驾': 'jutuike', '花小猪': 'jutuike', '中石化': 'jutuike',
    '万达影城': 'jutuike', '猫眼电影': 'jutuike',
    '菜鸟裹裹': 'jutuike', '京东快递': 'jutuike', '顺丰速运': 'jutuike', '快隆惠递': 'jutuike',
    '腾讯视频': 'jutuike', '网易云音乐': 'jutuike', '爱奇艺': 'jutuike', '优酷': 'jutuike', '芒果TV': 'jutuike', '华为视频': 'jutuike',
    'WPS': 'jutuike', '剪映': 'jutuike', '百度网盘': 'jutuike', 'UC网盘': 'jutuike', 'QQ音乐': 'jutuike', '喜马拉雅': 'jutuike',
    'QQ': 'jutuike', 'QQ阅读': 'jutuike', 'Keep': 'jutuike', '作业帮': 'jutuike', '凯叔讲故事': 'jutuike',
    '合作平台': 'jutuike',
    '唯品会': 'vipshop'
  };
  const CHANNEL_BY_KEY = Object.fromEntries(CHANNELS.map(c => [c.key, c]));
  const connectedChannels = () => CHANNELS.filter(c => c.connected);
  const channelOfPlatform = platform => {
    const key = PLATFORM_CHANNEL[platform] || '';
    const ch = CHANNEL_BY_KEY[key];
    // 直连渠道未测通时，自动把该平台资源交给已接入的聚推客聚合承接
    if (ch && !ch.connected && CHANNEL_BY_KEY.jutuike && CHANNEL_BY_KEY.jutuike.connected) return 'jutuike';
    return key;
  };
  const isPlatformConnected = platform => {
    const key = channelOfPlatform(platform);
    return !!(key && CHANNEL_BY_KEY[key] && CHANNEL_BY_KEY[key].connected);
  };
  function sourceSummary(sceneKey) {
    const list = CHANNELS.filter(c => c.connected && (!sceneKey || (c.scenes || []).includes(sceneKey)));
    // 聚合渠道名对用户端隐藏，统一展示为「合作平台」
    const names = list.map(c => c.publicName || c.shortName);
    return {
      count: list.length,
      names,
      channels: list,
      text: list.length ? `已接入 ${list.length} 家 CPS 联盟：${names.join('、')}` : '暂未接入可用的 CPS 联盟'
    };
  }

  const SCENES = [
    { key: 'waimai', name: '外卖红包', icon: 'bowl', desc: '天天神券 · 同店同套餐比价', color: '#FFF1E6', ink: '#FF7A1A' },
    { key: 'groupbuy', name: '团购核销', icon: 'store', desc: '餐饮 / 休闲娱乐 / 连锁到店', color: '#FFF0F0', ink: '#F0506E' },
    { key: 'hotel', name: '酒店民宿', icon: 'hotel', desc: '酒店 / 民宿 · 选房型直订', color: '#E7F8F1', ink: '#12A673' },
    { key: 'ticket', name: '景点门票', icon: 'ticket', desc: '城市景点 · 门票预约', color: '#E7F8F1', ink: '#0F9D7A' },
    { key: 'travel', name: '机票火车票', icon: 'plane', desc: '机票 · 火车票 · 领券去原平台', color: '#EAF2FF', ink: '#3B7BFF' },
    { key: 'instant', name: '闪购即时零售', icon: 'zap', desc: '超市便利 · 买药 · 小时达', color: '#FFF3E8', ink: '#F97316' },
    { key: 'movie', name: '电影票', icon: 'film', desc: '观影券 · 双人套餐', color: '#FEECEA', ink: '#F0506E' },
    { key: 'ec', name: '电商隐藏券', icon: 'bag', desc: '隐藏优惠券 · 多平台同页选', color: '#EAF2FF', ink: '#3B7BFF' },
    { key: 'ride', name: '打车加油', icon: 'car', desc: '出行券 · 加油立减', color: '#FFF5E2', ink: '#E89A17' },
    { key: 'express', name: '快递优惠券', icon: 'parcel', desc: '寄件立减 · 快递会员', color: '#EAF4FF', ink: '#2F7BE4' },
    { key: 'software', name: '会员卡券', icon: 'software', desc: '视频 / 音乐 / 工具 / 网盘会员', color: '#F1EDFF', ink: '#7C5CFC' },
    { key: 'price-tool', name: '查券比价', icon: 'search', desc: '搜券查价 · 粘贴查券', color: '#EAF2FF', ink: '#3B7BFF' }
  ];

  /* ===== 三级地区数据（省 / 市 / 区），全国 34 个省级行政区 / 372 个城市 / 3100+ 区县，来自 regions.js ===== */
  const REGIONS = (typeof window !== 'undefined' && Array.isArray(window.CN_REGIONS)) ? window.CN_REGIONS : [];

  // c 为内部结算基数（仅用于预估计算，界面不展示）
  // spuKey：同款商品唯一标识；同款比价必须 spuKey 一致且品牌/规格/门店/套餐/房型政策等对齐
  const PRODUCTS = [
    { id:'p1', scene:'ec', platform:'拼多多', spuKey:'EC-XXY-24', brand:'心相印', title:'心相印抽纸 24 包整箱装', spec:'3 层 100 抽 × 24 包', price:59.0, origPrice:79.9, c:7.20, emoji:'🧻', bg:'linear-gradient(140deg,#FFF3E8,#FFE1CC)', sold:'10万+', tags:['包邮','官方旗舰店'], category:'日用百货' },
    { id:'p2', scene:'ec', platform:'拼多多', spuKey:'EC-VD-20', brand:'维达', title:'维达棉韧卷纸 20 卷家庭装', spec:'4 层 140g × 20 卷', price:39.9, origPrice:59.9, c:4.60, emoji:'🧻', bg:'linear-gradient(140deg,#EAF4FF,#D8E9FF)', sold:'6.2万+', tags:['包邮','官方旗舰店'], category:'日用百货' },
    { id:'p3', scene:'ec', platform:'淘宝', spuKey:'EC-LYL-3K', brand:'蓝月亮', title:'蓝月亮深层洁净洗衣液 3kg', spec:'薰衣草香 · 瓶装', price:49.9, origPrice:79.0, c:6.00, emoji:'🧴', bg:'linear-gradient(140deg,#EEF8F3,#D9F1E6)', sold:'3.8万+', tags:['天猫超市','包邮'], category:'日用百货' },
    { id:'p4', scene:'ec', platform:'京东', spuKey:'EC-YL-300ML', brand:'颐莲', title:'颐莲玻尿酸补水喷雾 300ml', spec:'敏感肌可用 · 2 瓶装', price:69.0, origPrice:118.0, c:10.40, emoji:'💧', bg:'linear-gradient(140deg,#F0F4FF,#DEE8FF)', sold:'2.4万+', tags:['京东自营','次日达'], category:'美妆个护' },
    { id:'p25', scene:'ec', platform:'拼多多', spuKey:'EC-COKE-24', brand:'可口可乐', title:'可口可乐 330ml 24 罐整箱', spec:'经典口味 · 整箱装', price:45.9, origPrice:59.9, c:2.20, emoji:'🥤', bg:'linear-gradient(140deg,#FFEFEA,#FFD9CE)', sold:'1.2万+', tags:['包邮','官方旗舰店'], category:'食品饮料' },
    { id:'p26', scene:'ec', platform:'京东', spuKey:'EC-USMILE', brand:'usmile', title:'usmile 电动牙刷 成人款', spec:'含 2 个刷头 · 长续航', price:169.0, origPrice:299.0, c:16.80, emoji:'🪥', bg:'linear-gradient(140deg,#F0F4FF,#DEE8FF)', sold:'1.8万+', tags:['京东自营','次日达'], category:'家电数码' },
    { id:'p27', scene:'ec', platform:'淘宝', spuKey:'EC-SZS-NUTS', brand:'三只松鼠', title:'三只松鼠 每日坚果 30 包', spec:'750g 混合装 · 独立小包', price:69.9, origPrice:99.0, c:6.40, emoji:'🥜', bg:'linear-gradient(140deg,#FFF6E8,#FFE6C4)', sold:'5.6万+', tags:['天猫超市','包邮'], category:'食品饮料' },
    { id:'p5', scene:'waimai', platform:'美团外卖', spuKey:'WM-MCD-NJ-BS-3P', brand:'麦当劳', pkgKey:'BS-3P', title:'麦当劳 板烧鸡腿堡三件套', spec:'汉堡 + 中薯 + 中可', price:19.9, origPrice:36.0, c:1.40, emoji:'🍔', bg:'linear-gradient(140deg,#FFF6E5,#FFE8BF)', sold:'2.3万+', tags:['同店同套餐','随时退'], storeId:'MCD-NJ-XJK', storeName:'麦当劳（南京新街口店）', storeAddr:'南京市秦淮区中山南路 1 号', city:'南京市', pkgSpec:'板烧鸡腿堡 + 中薯 + 中可' },
    { id:'p28', scene:'waimai', platform:'美团外卖', spuKey:'WM-MCD-NJ-ML-3P', brand:'麦当劳', pkgKey:'ML-3P', title:'麦当劳 麦辣鸡腿堡三件套', spec:'麦辣鸡腿堡 + 中薯 + 中可', price:21.9, origPrice:37.5, c:1.55, emoji:'🍔', bg:'linear-gradient(140deg,#FFF6E5,#FFE8BF)', sold:'1.6万+', tags:['同店同套餐','随时退'], storeId:'MCD-NJ-XJK', storeName:'麦当劳（南京新街口店）', storeAddr:'南京市秦淮区中山南路 1 号', city:'南京市', pkgSpec:'麦辣鸡腿堡 + 中薯 + 中可' },
    { id:'p6', scene:'waimai', platform:'美团外卖', spuKey:'WM-LUCKIN-NJ-YY-2C', brand:'瑞幸咖啡', pkgKey:'YY-2C', title:'瑞幸咖啡 生椰拿铁 2 杯', spec:'冰 / 热可选', price:19.9, origPrice:38.0, c:1.30, emoji:'☕', bg:'linear-gradient(140deg,#F5F1EA,#E9E0D2)', sold:'1.8万+', tags:['同店同套餐','过期退'], storeId:'LUCKIN-NJ-XJK', storeName:'瑞幸咖啡（南京新街口店）', storeAddr:'南京市秦淮区中山南路 88 号', city:'南京市', pkgSpec:'生椰拿铁 2 杯' },
    { id:'p29', scene:'waimai', platform:'美团外卖', spuKey:'WM-LUCKIN-NJ-HN-2C', brand:'瑞幸咖啡', pkgKey:'HN-2C', title:'瑞幸咖啡 厚乳拿铁 2 杯', spec:'冰 / 热可选', price:21.9, origPrice:40.0, c:1.45, emoji:'☕', bg:'linear-gradient(140deg,#F5F1EA,#E9E0D2)', sold:'1.2万+', tags:['同店同套餐','过期退'], storeId:'LUCKIN-NJ-XJK', storeName:'瑞幸咖啡（南京新街口店）', storeAddr:'南京市秦淮区中山南路 88 号', city:'南京市', pkgSpec:'厚乳拿铁 2 杯' },
    { id:'p7', scene:'waimai', platform:'美团外卖', spuKey:'WM-PIZZA-NJ-SOLO', brand:'必胜客', pkgKey:'SOLO', title:'必胜客 单人尊享套餐', spec:'披萨 + 小食 + 饮品', price:39.9, origPrice:69.0, c:2.60, emoji:'🍕', bg:'linear-gradient(140deg,#FFF1EA,#FFDDD0)', sold:'9,200+', tags:['同店同套餐','免预约'], storeId:'PIZZA-NJ-XJK', storeName:'必胜客（南京新街口店）', storeAddr:'南京市秦淮区中山南路 66 号', city:'南京市', pkgSpec:'披萨 + 小食 + 饮品' },
    { id:'p8', scene:'hotel', platform:'美团', spuKey:'HT-301-R-SUP-TWIN', brand:'全季酒店', title:'全季酒店（南京新街口店）高级双床房 1 晚', spec:'含双早 · 免费取消 · 28㎡', price:329.0, origPrice:459.0, c:26.30, emoji:'🏨', bg:'linear-gradient(140deg,#EEF7F4,#D8EEE7)', sold:'8,600+', tags:['含双早','免费取消'], hotelId:'HT-301', hotelName:'全季酒店（南京新街口店）', roomId:'R-SUP-TWIN', roomName:'高级双床房', roomSpec:'双床 · 28㎡ · 含双早 · 入住前 1 天 18:00 前免费取消' },
    { id:'p9', scene:'ticket', platform:'美团门票', spuKey:'TICKET-SH-DISNEY-ADULT', brand:'上海迪士尼', title:'上海迪士尼乐园 成人一日票', spec:'指定日票 · 扫码入园', price:399.0, origPrice:475.0, c:23.90, emoji:'🎢', bg:'linear-gradient(140deg,#FFF0F4,#FFDCE8)', sold:'1.1万+', tags:['扫码入园','随时退'], category:'主题乐园' },
    { id:'p10', scene:'hotel', platform:'飞猪', spuKey:'HT-301-R-SUP-TWIN', brand:'全季酒店', title:'全季酒店（南京新街口店）高级双床房 1 晚', spec:'含双早 · 免费取消 · 28㎡', price:339.0, origPrice:459.0, c:27.12, emoji:'🏨', bg:'linear-gradient(140deg,#F4F1FF,#E4DDFF)', sold:'5,800+', tags:['含双早','免费取消'], hotelId:'HT-301', hotelName:'全季酒店（南京新街口店）', roomId:'R-SUP-TWIN', roomName:'高级双床房', roomSpec:'双床 · 28㎡ · 含双早 · 入住前 1 天 18:00 前免费取消' },
    { id:'p11', scene:'ride', platform:'高德打车', spuKey:'RIDE-AMAP-10', title:'高德打车 10 元通用券', spec:'全国可用 · 7 天有效', price:8.9, origPrice:10.0, c:1.20, emoji:'🚕', bg:'linear-gradient(140deg,#FFF7E6,#FFE9BE)', sold:'4.6万+', tags:['全国通用','立即到账'] },
    { id:'p12', scene:'ride', platform:'滴滴出行', spuKey:'RIDE-DIDI-8Z', title:'滴滴出行 8 折打车券包', spec:'4 张券 · 最高减 10 元', price:9.9, origPrice:15.0, c:1.05, emoji:'🚗', bg:'linear-gradient(140deg,#F1F5FF,#DCE7FF)', sold:'2.7万+', tags:['券包','7 天有效'] },
    { id:'p13', scene:'ride', platform:'中石化', spuKey:'RIDE-SINOPEC-200', title:'中石化 200 元加油券', spec:'全国站点通用', price:196.0, origPrice:200.0, c:2.40, emoji:'⛽', bg:'linear-gradient(140deg,#F0F6EA,#DDEBCF)', sold:'1.5万+', tags:['全国通用','可转赠'] },
    { id:'p32', scene:'express', platform:'菜鸟裹裹', spuKey:'EXPRESS-CN-5', title:'菜鸟裹裹 5 元寄件券包', spec:'全国寄件可用 · 30 天有效', price:1.9, origPrice:5.0, c:0.60, emoji:'📦', bg:'linear-gradient(140deg,#EAF4FF,#D4E7FF)', sold:'5.8万+', tags:['全国通用','寄件立减'], category:'寄件券' },
    { id:'p33', scene:'express', platform:'京东快递', spuKey:'EXPRESS-JD-3', title:'京东快递 3 元寄件立减券', spec:'全国寄件可用 · 7 天有效', price:1.0, origPrice:3.0, c:0.40, emoji:'🚚', bg:'linear-gradient(140deg,#FFF1F0,#FFDCD8)', sold:'3.6万+', tags:['京东快递','立减券'], category:'寄件券' },
    { id:'p34', scene:'express', platform:'顺丰速运', spuKey:'EXPRESS-SF-8', title:'顺丰速运 8 元寄件券包', spec:'全国寄件可用 · 30 天有效', price:2.9, origPrice:8.0, c:0.80, emoji:'✈️', bg:'linear-gradient(140deg,#F0F4FF,#DDE6FF)', sold:'2.9万+', tags:['顺丰速运','全国通用'], category:'寄件券' },
    { id:'p35', scene:'express', platform:'快隆惠递', spuKey:'EXPRESS-KL-VIP', title:'快隆惠递 寄件会员月卡', spec:'寄件折扣 · 30 天有效', price:9.9, origPrice:20.0, c:1.10, emoji:'🎫', bg:'linear-gradient(140deg,#EEF8F3,#D8F0E5)', sold:'1.2万+', tags:['寄件折扣','月卡'], category:'快递会员' },
    { id:'p15', scene:'software', platform:'腾讯视频', spuKey:'VIDEO-TENCENT-M', title:'腾讯视频 VIP 月卡', spec:'手机 / 电脑 / TV 通用', price:19.9, origPrice:30.0, c:1.50, emoji:'🎬', bg:'linear-gradient(140deg,#FFF0E6,#FFDDC7)', sold:'3.2万+', tags:['直充','秒到账'], category:'视频会员' },
    { id:'p16', scene:'software', platform:'网易云音乐', spuKey:'MUSIC-NETEASE-M', title:'网易云音乐 黑胶 VIP 月卡', spec:'自动充值 · 30 天', price:12.8, origPrice:18.0, c:1.10, emoji:'🎵', bg:'linear-gradient(140deg,#FFEFEF,#FFDADA)', sold:'1.9万+', tags:['直充','官方'], category:'音乐会员' },
    { id:'p36', scene:'software', platform:'爱奇艺', spuKey:'VIDEO-IQIYI-M', title:'爱奇艺黄金 VIP 月卡', spec:'手机 / 电脑 / 平板通用', price:19.9, origPrice:30.0, c:1.60, emoji:'📺', bg:'linear-gradient(140deg,#EAF6FF,#D3EDFF)', sold:'2.8万+', tags:['直充','秒到账'], category:'视频会员' },
    { id:'p37', scene:'software', platform:'优酷', spuKey:'VIDEO-YOUKU-M', title:'优酷 VIP 月卡', spec:'手机 / 电脑 / TV 通用', price:18.9, origPrice:25.0, c:1.30, emoji:'🎞️', bg:'linear-gradient(140deg,#F0F4FF,#DDE6FF)', sold:'1.6万+', tags:['直充','官方'], category:'视频会员' },
    { id:'p38', scene:'software', platform:'WPS', spuKey:'SOFT-WPS-M', title:'WPS 超级会员月卡', spec:'办公 PDF / 云文档 / 模板', price:15.9, origPrice:25.0, c:1.20, emoji:'📝', bg:'linear-gradient(140deg,#FFF1F0,#FFDCD8)', sold:'9,600+', tags:['办公必备','直充'], category:'办公/工具' },
    { id:'p39', scene:'software', platform:'百度网盘', spuKey:'SOFT-BDWP-M', title:'百度网盘 SVIP 月卡', spec:'极速下载 · 2T 空间', price:20.9, origPrice:30.0, c:1.50, emoji:'☁️', bg:'linear-gradient(140deg,#EAF4FF,#D4E7FF)', sold:'2.1万+', tags:['直充','秒到账'], category:'网盘/学习' },
    { id:'p40', scene:'software', platform:'QQ音乐', spuKey:'MUSIC-QQ-M', title:'QQ音乐 豪华绿钻月卡', spec:'无损音质 · 会员曲库', price:12.8, origPrice:18.0, c:1.00, emoji:'🎧', bg:'linear-gradient(140deg,#F1FBEA,#DDF3CF)', sold:'1.5万+', tags:['直充','官方'], category:'音乐会员' },
    { id:'p17', scene:'movie', platform:'万达影城', spuKey:'MOVIE-WANDA-2D', title:'万达影城 2D 电影通兑券', spec:'全国门店可用', price:39.9, origPrice:59.0, c:3.60, emoji:'🎬', bg:'linear-gradient(140deg,#FFEFEA,#FFD9CE)', sold:'6,300+', tags:['通兑券','随时退'] },
    { id:'p18', scene:'movie', platform:'猫眼电影', spuKey:'MOVIE-MAOYAN-2P', title:'猫眼电影 双人观影套餐', spec:'2 张通兑券 + 小爆米花', price:79.8, origPrice:118.0, c:6.40, emoji:'🎟️', bg:'linear-gradient(140deg,#FFF3E8,#FFE0C4)', sold:'4,100+', tags:['双人套餐','未用可退'] },
    { id:'p19', scene:'groupbuy', platform:'美团团购', spuKey:'GB-HDL-2P', brand:'海底捞', title:'海底捞火锅 双人畅享套餐', spec:'到店核销 · 全国部分门店', price:168.0, origPrice:238.0, c:9.80, emoji:'🍲', bg:'linear-gradient(140deg,#FFF0EA,#FFD9CC)', sold:'2.1万+', tags:['到店核销','免预约','随时退'], category:'美食', groupbuy:true, stores:'全国部分门店可用，以券详情为准', validity:'购买后 30 天内有效，过期自动退', pkgSpec:'双人畅享套餐（锅底 + 8 份荤素 + 饮品）' },
    { id:'p20', scene:'groupbuy', platform:'美团团购', spuKey:'GB-XB-100', brand:'西贝莜面村', title:'西贝莜面村 100 元代金券', spec:'到店核销 · 全国部分门店', price:88.0, origPrice:100.0, c:4.20, emoji:'🥟', bg:'linear-gradient(140deg,#FFF7E8,#FFE9C2)', sold:'1.2万+', tags:['到店核销','可叠加'], category:'美食', groupbuy:true, stores:'全国部分门店可用，以券详情为准', validity:'购买后 30 天内有效，过期自动退', pkgSpec:'100 元代金券（全场可用）' },
    { id:'p21', scene:'groupbuy', platform:'抖音团购', spuKey:'GB-NX-2P', brand:'奈雪的茶', title:'奈雪的茶 双人下午茶套餐', spec:'到店核销 · 全国部分门店', price:39.9, origPrice:59.0, c:2.40, emoji:'🧋', bg:'linear-gradient(140deg,#F6F0FF,#E8DDFF)', sold:'3.6万+', tags:['到店核销','免预约','随时退'], category:'美食', groupbuy:true, stores:'全国部分门店可用，以券详情为准', validity:'购买后 15 天内有效，过期自动退', pkgSpec:'双人下午茶套餐（饮品 2 杯 + 甜点 2 份）' },
    { id:'p22', scene:'groupbuy', platform:'抖音团购', spuKey:'GB-WD-2P', brand:'万达影城', title:'万达影城 双人观影套餐', spec:'到店核销 · 全国部分门店', price:69.9, origPrice:99.0, c:4.60, emoji:'🎬', bg:'linear-gradient(140deg,#FFF0F4,#FFD8E4)', sold:'8,600+', tags:['到店核销','双人套餐'], category:'娱乐', groupbuy:true, stores:'全国部分门店可用，以券详情为准', validity:'购买后 30 天内有效，过期自动退', pkgSpec:'双人观影套餐（2 张通兑券 + 中桶爆米花）' },
    { id:'p23', scene:'groupbuy', platform:'美团团购', spuKey:'GB-XC-2P', brand:'喜茶', title:'喜茶 多肉葡萄 2 杯套餐', spec:'到店核销 · 全国部分门店', price:29.9, origPrice:42.0, c:1.80, emoji:'🍹', bg:'linear-gradient(140deg,#EEF8F3,#D9F1E6)', sold:'5,200+', tags:['到店核销','免预约'], category:'美食', groupbuy:true, stores:'全国部分门店可用，以券详情为准', validity:'购买后 15 天内有效，过期自动退', pkgSpec:'多肉葡萄 2 杯套餐' },
    { id:'p24', scene:'groupbuy', platform:'抖音团购', spuKey:'GB-YY-60', brand:'悦享足疗', title:'悦享足疗 60 分钟套餐', spec:'到店核销 · 需提前预约', price:99.0, origPrice:168.0, c:7.90, emoji:'💆', bg:'linear-gradient(140deg,#FFF6E8,#FFE1CC)', sold:'4,800+', tags:['到店核销','需预约'], category:'足疗', groupbuy:true, stores:'全国部分门店可用，以券详情为准', validity:'购买后 30 天内有效，过期自动退', pkgSpec:'60 分钟足疗套餐' },
    // 无额外优惠商品：仍可通过已接入联盟搜索到，平台获得推广佣金，用户按规则获得返利
    { id:'p30', scene:'ec', platform:'京东', spuKey:'EC-DETTOL-18L', brand:'滴露', title:'滴露 消毒液 1.8L 松木香', spec:'1.8L 家庭装', price:49.9, origPrice:49.9, c:3.20, emoji:'🧴', bg:'linear-gradient(140deg,#EEF8F3,#D9F1E6)', sold:'2.6万+', tags:['日常价','官方旗舰店'], category:'日用百货' },
    { id:'p31', scene:'ec', platform:'淘宝', spuKey:'EC-JLY-OIL-5L', brand:'金龙鱼', title:'金龙鱼 食用调和油 5L', spec:'5L 家庭装', price:69.9, origPrice:69.9, c:3.60, emoji:'🛢️', bg:'linear-gradient(140deg,#FFF6E8,#FFE6C4)', sold:'4.1万+', tags:['日常价','包邮'], category:'食品饮料' },
    /* ===== 景点门票（独立场景） ===== */
    { id:'p42', scene:'ticket', platform:'美团门票', spuKey:'TICKET-BJ-UNIVERSAL-ADULT', brand:'北京环球影城', title:'北京环球影城 成人一日票', spec:'指定日票 · 刷证入园', price:528.0, origPrice:638.0, c:31.80, emoji:'🎡', bg:'linear-gradient(140deg,#EAF3FF,#D8E6FF)', sold:'8,600+', tags:['主题乐园','随时退'], category:'主题乐园' },
    { id:'p43', scene:'ticket', platform:'携程', spuKey:'TICKET-CD-PANDA-ADULT', brand:'成都大熊猫基地', title:'成都大熊猫繁育研究基地 门票+观光车', spec:'成人票 · 当日可订', price:55.0, origPrice:58.0, c:4.20, emoji:'🐼', bg:'linear-gradient(140deg,#EEF9F2,#D8F0E3)', sold:'2.3万+', tags:['亲子必玩','当日可订'], category:'自然人文' },
    { id:'p44', scene:'ticket', platform:'同程', spuKey:'TICKET-XA-TERRA-ADULT', brand:'秦始皇帝陵博物院', title:'西安秦始皇帝陵博物院（兵马俑）成人票', spec:'成人票 · 身份证入园', price:120.0, origPrice:120.0, c:8.50, emoji:'🏛️', bg:'linear-gradient(140deg,#FFF4E6,#FFE3C2)', sold:'1.9万+', tags:['世界遗产','刷证入园'], category:'博物馆' },
    { id:'p45', scene:'ticket', platform:'携程', spuKey:'TICKET-HZ-WESTLAKE-CRUISE', brand:'杭州西湖', title:'杭州西湖夜游船票+灵隐寺联票', spec:'成人联票 · 需预约', price:138.0, origPrice:168.0, c:10.60, emoji:'⛵', bg:'linear-gradient(140deg,#EAF7F2,#D5EEE4)', sold:'7,200+', tags:['夜游','需预约'], category:'自然人文' },
    { id:'p46', scene:'ticket', platform:'美团门票', spuKey:'TICKET-GZ-CHIMELONG-ADULT', brand:'广州长隆', title:'广州长隆欢乐世界 成人一日票', spec:'指定日票 · 扫码入园', price:245.0, origPrice:299.0, c:16.80, emoji:'🎢', bg:'linear-gradient(140deg,#FFF0F4,#FFDCE8)', sold:'9,600+', tags:['主题乐园','随时退'], category:'主题乐园' },
    { id:'p47', scene:'ticket', platform:'美团门票', spuKey:'TICKET-NJ-PRESIDENT-CRUISE', brand:'南京总统府', title:'南京总统府+夫子庙秦淮河游船联票', spec:'成人联票 · 当日可订', price:118.0, origPrice:148.0, c:8.80, emoji:'🏯', bg:'linear-gradient(140deg,#FFF6E8,#FFE6C4)', sold:'8,800+', tags:['城市观光','当日可订'], category:'城市观光' },
    /* ===== 机票火车票（独立场景） ===== */
    { id:'p48', scene:'travel', platform:'携程', spuKey:'TRAIN-NJ-BJ-G2', brand:'中国铁路', title:'南京南—北京南 高铁二等座', spec:'G2 次 · 08:00 出发 · 4 小时 18 分', fromCity:'南京市', toCity:'北京市', category:'火车票', price:443.0, origPrice:443.0, c:6.20, emoji:'🚄', bg:'linear-gradient(140deg,#EAF2FF,#D8E6FF)', sold:'1.8万+', tags:['直达','可改签'] },
    { id:'p49', scene:'travel', platform:'同程', spuKey:'TRAIN-NJ-SH-G7003', brand:'中国铁路', title:'南京—上海 高铁二等座', spec:'G7003 次 · 09:00 出发 · 1 小时 22 分', fromCity:'南京市', toCity:'上海市', category:'火车票', price:139.0, origPrice:139.0, c:2.10, emoji:'🚄', bg:'linear-gradient(140deg,#EAF4FF,#D8E9FF)', sold:'2.6万+', tags:['高频班次','可改签'] },
    { id:'p50', scene:'travel', platform:'携程', spuKey:'FLIGHT-SH-SY-PVG', brand:'南方航空', title:'上海—三亚 单程机票 经济舱', spec:'浦东出发 · 含 20kg 托运', fromCity:'上海市', toCity:'三亚市', category:'机票', price:599.0, origPrice:860.0, c:18.60, emoji:'✈️', bg:'linear-gradient(140deg,#EAF7F2,#D5EEE4)', sold:'8,600+', tags:['含托运','特价机票'] },
    { id:'p51', scene:'travel', platform:'同程', spuKey:'FLIGHT-BJ-CTU-PEK', brand:'中国国航', title:'北京—成都 单程机票 经济舱', spec:'首都出发 · 含 20kg 托运', fromCity:'北京市', toCity:'成都市', category:'机票', price:669.0, origPrice:920.0, c:20.10, emoji:'✈️', bg:'linear-gradient(140deg,#FFF4E6,#FFE3C2)', sold:'7,300+', tags:['含托运','可退改'] },
    { id:'p52', scene:'travel', platform:'去哪儿', spuKey:'FLIGHT-GZ-XI-CAN', brand:'东方航空', title:'广州—西安 单程机票 经济舱', spec:'白云出发 · 含 20kg 托运', fromCity:'广州市', toCity:'西安市', category:'机票', price:549.0, origPrice:780.0, c:16.60, emoji:'✈️', bg:'linear-gradient(140deg,#F1EDFF,#E3DBFF)', sold:'6,200+', tags:['含托运','特价机票'] },
    { id:'p53', scene:'travel', platform:'携程', spuKey:'FLIGHT-NJ-CTU-NKG', brand:'四川航空', title:'南京—成都 单程机票 经济舱', spec:'禄口出发 · 含 20kg 托运', fromCity:'南京市', toCity:'成都市', category:'机票', price:629.0, origPrice:880.0, c:19.20, emoji:'✈️', bg:'linear-gradient(140deg,#FFF1EA,#FFDDD0)', sold:'9,100+', tags:['含托运','可退改'] },
    { id:'p54', scene:'travel', platform:'同程', spuKey:'TRAIN-NJ-HZ-G7601', brand:'中国铁路', title:'南京—杭州 高铁二等座', spec:'G7601 次 · 10:10 出发 · 1 小时 40 分', fromCity:'南京市', toCity:'杭州市', category:'火车票', price:117.5, origPrice:117.5, c:1.80, emoji:'🚄', bg:'linear-gradient(140deg,#EAF3FF,#D8E6FF)', sold:'1.5万+', tags:['高频班次','可改签'] },
    { id:'p55', scene:'travel', platform:'去哪儿', spuKey:'FLIGHT-SZ-CKG-CZ', brand:'深圳航空', title:'深圳—重庆 单程机票 经济舱', spec:'宝安出发 · 含 20kg 托运', fromCity:'深圳市', toCity:'重庆市', category:'机票', price:499.0, origPrice:720.0, c:15.20, emoji:'✈️', bg:'linear-gradient(140deg,#F1F5FF,#DCE7FF)', sold:'5,900+', tags:['含托运','特价机票'] },
    /* ===== 闪购即时零售（独立场景） ===== */
    { id:'p56', scene:'instant', platform:'淘宝闪购', spuKey:'INSTANT-TB-NEW-15', brand:'淘宝闪购', title:'淘宝闪购 新人 15 元无门槛红包', spec:'下单立减 · 当日有效', category:'闪购红包', price:0.1, origPrice:15.0, c:0.20, emoji:'⚡', bg:'linear-gradient(140deg,#FFF3E8,#FFE0C4)', sold:'8.6万+', tags:['新人专享','小时达'] },
    { id:'p57', scene:'instant', platform:'美团闪购', spuKey:'INSTANT-MT-MARKET-59', brand:'美团闪购', title:'美团闪购 超市便利 满 59 减 15 券', spec:'超市便利店通用 · 30 分钟达', category:'超市便利', price:1.0, origPrice:15.0, c:0.80, emoji:'🛒', bg:'linear-gradient(140deg,#FFF5E2,#FFE8BF)', sold:'4.2万+', tags:['超市便利','30分钟达'] },
    { id:'p58', scene:'instant', platform:'美团闪购', spuKey:'INSTANT-MT-FRESH-69', brand:'美团闪购', title:'美团闪购 水果生鲜 满 69 减 20 券', spec:'水果 / 生鲜 / 便利店可用', category:'超市便利', price:1.0, origPrice:20.0, c:1.00, emoji:'🍎', bg:'linear-gradient(140deg,#EEF9F2,#D8F0E3)', sold:'2.8万+', tags:['生鲜水果','小时达'] },
    { id:'p59', scene:'instant', platform:'美团买药', spuKey:'INSTANT-MT-MED-49', brand:'美团买药', title:'美团买药 满 49 减 12 券', spec:'常用药 / 保健品可用 · 24 小时配送', category:'买药', price:0.5, origPrice:12.0, c:0.60, emoji:'💊', bg:'linear-gradient(140deg,#EAF4FF,#D8E9FF)', sold:'3.1万+', tags:['24小时送药','隐私配送'] },
    { id:'p60', scene:'instant', platform:'京东秒送', spuKey:'INSTANT-JD-39', brand:'京东秒送', title:'京东秒送 超市百货 满 39 减 10 券', spec:'周边门店可用 · 最快 9 分钟达', category:'美妆百货', price:1.0, origPrice:10.0, c:0.50, emoji:'🚀', bg:'linear-gradient(140deg,#FFF1F0,#FFDCD8)', sold:'2.4万+', tags:['最快9分钟','周边门店'] },
    { id:'p61', scene:'instant', platform:'淘宝闪购', spuKey:'INSTANT-TB-BEAUTY-99', brand:'淘宝闪购', title:'淘宝闪购 美妆个护 满 99 减 25 券', spec:'美妆个护 / 商超可用', category:'美妆百货', price:1.0, origPrice:25.0, c:1.20, emoji:'💄', bg:'linear-gradient(140deg,#FFF0F4,#FFDCE8)', sold:'1.7万+', tags:['美妆个护','小时达'] },
    /* ===== 会员卡券 / 数字权益扩展 ===== */
    { id:'p62', scene:'software', platform:'芒果TV', spuKey:'VIDEO-MANGO-M', title:'芒果TV 会员月卡', spec:'手机 / 电脑 / TV 通用', category:'视频会员', price:15.9, origPrice:25.0, c:1.30, emoji:'🥭', bg:'linear-gradient(140deg,#FFF5E2,#FFE6BC)', sold:'2.2万+', tags:['直充','秒到账'] },
    { id:'p63', scene:'software', platform:'华为视频', spuKey:'VIDEO-HUAWEI-M', title:'华为视频 会员月卡', spec:'手机 / 平板 / 智慧屏', category:'视频会员', price:10.3, origPrice:25.0, c:0.90, emoji:'📱', bg:'linear-gradient(140deg,#EAF4FF,#D8E9FF)', sold:'9,800+', tags:['直充','官方'] },
    { id:'p64', scene:'software', platform:'剪映', spuKey:'TOOL-JIANYING-M', title:'剪映 会员月卡（剪映号）', spec:'专业版模板 / 导出 / 云空间', category:'办公/工具', price:16.6, origPrice:30.0, c:1.40, emoji:'✂️', bg:'linear-gradient(140deg,#F1EDFF,#E3DBFF)', sold:'1.6万+', tags:['剪辑必备','直充'] },
    { id:'p65', scene:'software', platform:'UC网盘', spuKey:'NETDISK-UC-M', title:'UC 网盘 超级会员月卡', spec:'大空间 · 极速下载', category:'网盘/学习', price:11.3, origPrice:40.0, c:1.10, emoji:'💾', bg:'linear-gradient(140deg,#FFF6E8,#FFE6C4)', sold:'1.2万+', tags:['超大空间','直充'] },
    { id:'p66', scene:'software', platform:'作业帮', spuKey:'EDU-ZUOYEBANG-M', title:'作业帮 会员月卡', spec:'拍照搜题 / 视频讲解', category:'网盘/学习', price:10.9, origPrice:20.0, c:0.90, emoji:'📚', bg:'linear-gradient(140deg,#EAF7F2,#D5EEE4)', sold:'1.1万+', tags:['学习必备','直充'] },
    { id:'p67', scene:'software', platform:'凯叔讲故事', spuKey:'KID-KAISHU-Y', title:'凯叔讲故事 会员年卡', spec:'儿童故事 / 睡前故事', category:'网盘/学习', price:159.2, origPrice:348.0, c:8.80, emoji:'🎙️', bg:'linear-gradient(140deg,#FFF5E2,#FFE6BC)', sold:'6,800+', tags:['亲子内容','兑换码'] },
    { id:'p68', scene:'software', platform:'QQ', spuKey:'VIP-QQ-SUPER-M', title:'QQ 超级会员月卡', spec:'会员特权 / 群特权', category:'生活权益', price:18.6, origPrice:20.0, c:1.20, emoji:'🐧', bg:'linear-gradient(140deg,#EAF4FF,#D8E9FF)', sold:'2.6万+', tags:['直充','官方'] },
    { id:'p69', scene:'software', platform:'QQ阅读', spuKey:'READ-QQ-M', title:'QQ 阅读 会员月卡', spec:'海量小说 / 免广告', category:'生活权益', price:14.7, origPrice:18.0, c:1.00, emoji:'📖', bg:'linear-gradient(140deg,#FFF4E6,#FFE3C2)', sold:'1.3万+', tags:['畅读','直充'] },
    { id:'p70', scene:'software', platform:'喜马拉雅', spuKey:'AUDIO-XIMALAYA-M', title:'喜马拉雅 会员月卡', spec:'有声书 / 播客 / 相声', category:'音乐会员', price:12.9, origPrice:25.0, c:1.10, emoji:'🎧', bg:'linear-gradient(140deg,#FFF1EA,#FFDDD0)', sold:'3.2万+', tags:['音频会员','直充'] },
    { id:'p71', scene:'software', platform:'Keep', spuKey:'FIT-KEEP-M', title:'Keep 会员月卡', spec:'健身课程 / 训练计划', category:'生活权益', price:8.6, origPrice:25.0, c:0.80, emoji:'🏃', bg:'linear-gradient(140deg,#EEF9F2,#D8F0E3)', sold:'1.5万+', tags:['运动健身','直充'] },
    /* ===== 连锁餐饮 / 休闲娱乐补充 ===== */
    { id:'p72', scene:'groupbuy', platform:'美团团购', spuKey:'GB-KFC-2P', brand:'肯德基', title:'肯德基 双人欢聚桶套餐', spec:'到店核销 · 全国部分门店', price:59.9, origPrice:89.0, c:3.60, emoji:'🍗', bg:'linear-gradient(140deg,#FFF1EA,#FFDDD0)', sold:'3.8万+', tags:['到店核销','免预约'], category:'连锁餐饮', groupbuy:true, stores:'全国部分门店可用，以券详情为准', validity:'购买后 30 天内有效，过期自动退', pkgSpec:'双人欢聚桶（鸡翅 + 汉堡 + 小食 + 饮品）' },
    { id:'p73', scene:'groupbuy', platform:'抖音团购', spuKey:'GB-STARBUCKS-2P', brand:'星巴克', title:'星巴克 双人中杯饮品套餐', spec:'到店核销 · 全国部分门店', price:49.9, origPrice:76.0, c:2.90, emoji:'☕', bg:'linear-gradient(140deg,#F5F1EA,#E9E0D2)', sold:'2.1万+', tags:['到店核销','免预约'], category:'连锁餐饮', groupbuy:true, stores:'全国部分门店可用，以券详情为准', validity:'购买后 15 天内有效，过期自动退', pkgSpec:'双人中杯饮品（2 杯）' },
    { id:'p74', scene:'groupbuy', platform:'美团团购', spuKey:'GB-KTV-3H', brand:'星聚会KTV', title:'星聚会KTV 中包欢唱 3 小时套餐', spec:'到店核销 · 需提前预约', price:168.0, origPrice:328.0, c:12.60, emoji:'🎤', bg:'linear-gradient(140deg,#F1EDFF,#E3DBFF)', sold:'4,900+', tags:['到店核销','需预约'], category:'休闲娱乐', groupbuy:true, stores:'全国部分门店可用，以券详情为准', validity:'购买后 30 天内有效，过期自动退', pkgSpec:'中包欢唱 3 小时 + 果盘 1 份 + 饮品 4 瓶' },
    { id:'p75', scene:'groupbuy', platform:'抖音团购', spuKey:'GB-KIDS-1P', brand:'奈尔宝亲子乐园', title:'奈尔宝亲子乐园 1 大 1 小亲子票', spec:'到店核销 · 需提前预约', price:128.0, origPrice:198.0, c:9.40, emoji:'🎠', bg:'linear-gradient(140deg,#FFF0F4,#FFDCE8)', sold:'6,200+', tags:['到店核销','亲子'], category:'亲子', groupbuy:true, stores:'全国部分门店可用，以券详情为准', validity:'购买后 30 天内有效，过期自动退', pkgSpec:'1 大 1 小亲子乐园全天票' }
  ];

  /* ===== 多平台同款报价（真实环境由已接入联盟搜索 API 实时返回）=====
   * 每个 spuKey 对应唯一商品/套餐/房型；报价必须满足同品牌、同规格/同门店同套餐/同酒店同房型同政策才进入同款比价。
   * 平台未接入（CHANNELS connected=false）时，对应的报价不会展示也不会参与比价。
   */
  const OFFER_BLUEPRINTS = {
    p1: [['拼多多', 59.0], ['淘宝', 62.9], ['京东', 65.9], ['抖音电商', 57.9]],
    p2: [['拼多多', 39.9], ['淘宝', 42.9], ['京东', 46.9], ['抖音电商', 38.9]],
    p3: [['拼多多', 47.9], ['淘宝', 49.9], ['京东', 54.9], ['抖音电商', 46.9]],
    p4: [['拼多多', 66.0], ['淘宝', 72.0], ['京东', 69.0], ['抖音电商', 63.9], ['唯品会', 64.9]],
    p25: [['拼多多', 45.9], ['淘宝', 46.9], ['京东', 48.9], ['抖音电商', 44.9]],
    p26: [['拼多多', 159.0], ['淘宝', 179.0], ['京东', 169.0], ['抖音电商', 165.0], ['唯品会', 162.0]],
    p27: [['拼多多', 65.9], ['淘宝', 69.9], ['京东', 72.9], ['抖音电商', 66.9], ['唯品会', 68.9]],
    p5: [['美团外卖', 19.9], ['饿了么', 21.5], ['抖音外卖', 20.9]],
    p28: [['美团外卖', 21.9], ['饿了么', 23.5], ['抖音外卖', 22.9]],
    p6: [['美团外卖', 19.9], ['饿了么', 20.9], ['抖音外卖', 19.5]],
    p29: [['美团外卖', 21.9], ['饿了么', 22.9], ['抖音外卖', 21.5]],
    p7: [['美团外卖', 39.9], ['饿了么', 41.9], ['抖音外卖', 40.9]],
    p8: [['美团', 329.0], ['飞猪', 339.0]],
    p9: [['美团门票', 399.0], ['携程', 405.0], ['同程', 396.0]],
    p42: [['美团门票', 528.0], ['携程', 535.0], ['同程', 525.0]],
    p43: [['携程', 55.0], ['同程', 56.0], ['美团门票', 57.0]],
    p44: [['同程', 120.0], ['携程', 120.0]],
    p45: [['携程', 138.0], ['同程', 142.0]],
    p46: [['美团门票', 245.0], ['携程', 252.0]],
    p47: [['美团门票', 118.0], ['同程', 122.0]],
    p48: [['携程', 443.0], ['同程', 443.0]],
    p49: [['同程', 139.0], ['携程', 139.0]],
    p50: [['携程', 599.0], ['同程', 609.0], ['去哪儿', 595.0]],
    p51: [['同程', 669.0], ['携程', 679.0]],
    p52: [['去哪儿', 549.0], ['同程', 559.0]],
    p53: [['携程', 629.0], ['去哪儿', 639.0]],
    p54: [['同程', 117.5], ['携程', 117.5]],
    p55: [['去哪儿', 499.0], ['携程', 509.0]],
    p19: [['美团团购', 168.0], ['抖音团购', 165.0]],
    p20: [['美团团购', 88.0], ['抖音团购', 86.0]],
    p21: [['美团团购', 42.9], ['抖音团购', 39.9]],
    p22: [['美团团购', 75.9], ['抖音团购', 69.9]],
    p23: [['美团团购', 29.9], ['抖音团购', 28.5]],
    p24: [['美团团购', 108.0], ['抖音团购', 99.0]],
    p30: [['拼多多', 49.9], ['淘宝', 49.9], ['京东', 49.9], ['抖音电商', 49.9]],
    p31: [['拼多多', 69.9], ['淘宝', 69.9], ['京东', 69.9], ['抖音电商', 69.9]]
  };
  const normText = s => String(s || '').toLowerCase().replace(/\s+/g, '').replace(/[·・,，。;；:：/\\()（）\-—]/g, '');
  const shopSuffix = p => p.scene === 'waimai' ? '商家券' : p.scene === 'hotel' ? '酒店券' : p.scene === 'ticket' ? '门票券' : p.scene === 'travel' ? '出行券' : p.scene === 'instant' ? '闪购券' : p.scene === 'groupbuy' ? '到店券' : '官方/旗舰店';
  const offerNote = p => p.scene === 'waimai' ? '同店同套餐券 · 已接入' : p.scene === 'hotel' ? '同房型房价 · 已接入' : p.scene === 'ticket' ? '同景点门票 · 已接入' : p.scene === 'travel' ? '同车次/航班 · 已接入' : p.scene === 'instant' ? '同店即时零售券 · 已接入' : p.scene === 'groupbuy' ? '同品牌同套餐到店券 · 已接入' : '同款商品券后价 · 已接入';
  const OFFERS = [];
  Object.keys(OFFER_BLUEPRINTS).forEach(pid => {
    const p = PRODUCTS.find(x => x.id === pid);
    if (!p) return;
    OFFER_BLUEPRINTS[pid].forEach((bp, idx) => {
      const platform = bp[0], price = bp[1];
      OFFERS.push({
        id: `${pid}-${idx}`, pid, spuKey: p.spuKey, brand: p.brand, platform,
        title: p.title, spec: p.spec, price, origPrice: p.origPrice,
        sales: p.sold, shop: platform + shopSuffix(p),
        keywords: [p.title, p.brand, p.spec, p.category, platform].filter(Boolean),
        emoji: p.emoji, bg: p.bg, scene: p.scene,
        storeId: p.storeId, storeName: p.storeName, storeAddr: p.storeAddr, city: p.city, pkgKey: p.pkgKey, pkgSpec: p.pkgSpec,
        hotelId: p.hotelId, hotelName: p.hotelName, roomId: p.roomId, roomName: p.roomName, roomSpec: p.roomSpec,
        note: offerNote(p)
      });
    });
  });

  /* ===== 当地资源标注：全国通用资源标记 national；本地生活资源绑定城市/区县 ===== */
  const LOCAL_META = {
    p5: { province: '江苏省', city: '南京市', district: '秦淮区' },
    p28: { province: '江苏省', city: '南京市', district: '秦淮区' },
    p6: { province: '江苏省', city: '南京市', district: '秦淮区' },
    p29: { province: '江苏省', city: '南京市', district: '秦淮区' },
    p7: { province: '江苏省', city: '南京市', district: '秦淮区' },
    p8: { province: '江苏省', city: '南京市', district: '秦淮区' },
    p10: { province: '江苏省', city: '南京市', district: '秦淮区' },
    p9: { province: '上海市', city: '上海市', district: '浦东新区' },
    p42: { province: '北京市', city: '北京市', district: '通州区' },
    p43: { province: '四川省', city: '成都市', district: '成华区' },
    p44: { province: '陕西省', city: '西安市', district: '临潼区' },
    p45: { province: '浙江省', city: '杭州市', district: '西湖区' },
    p46: { province: '广东省', city: '广州市', district: '番禺区' },
    p47: { province: '江苏省', city: '南京市', district: '玄武区' }
  };
  PRODUCTS.forEach(p => {
    if (LOCAL_META[p.id]) { Object.assign(p, LOCAL_META[p.id]); p.national = false; }
    else if (['ec', 'express', 'software', 'ride', 'movie', 'groupbuy', 'travel', 'instant'].includes(p.scene)) p.national = true;
  });
  // 为已覆盖城市生成当地外卖门店与酒店资源（真实环境由联盟门店接口按经纬度/城市返回）
  function addLocalOffer(p, platform, price, idx) {
    OFFERS.push({
      id: `${p.id}-${idx}`, pid: p.id, spuKey: p.spuKey, brand: p.brand, platform,
      title: p.title, spec: p.spec, price, origPrice: p.origPrice,
      sales: p.sold, shop: platform + shopSuffix(p),
      keywords: [p.title, p.brand, p.spec, p.category, platform, p.city, p.district].filter(Boolean),
      emoji: p.emoji, bg: p.bg, scene: p.scene,
      storeId: p.storeId, storeName: p.storeName, storeAddr: p.storeAddr, city: p.city, district: p.district,
      pkgKey: p.pkgKey, pkgSpec: p.pkgSpec,
      hotelId: p.hotelId, hotelName: p.hotelName, roomId: p.roomId, roomName: p.roomName, roomSpec: p.roomSpec,
      note: offerNote(p)
    });
  }
  const existingWaimaiCities = new Set(PRODUCTS.filter(p => p.scene === 'waimai').map(p => p.city));
  const existingHotelCities = new Set(PRODUCTS.filter(p => p.scene === 'hotel' && p.roomId).map(p => p.city));
  REGIONS.forEach((reg, ri) => reg.cities.forEach((ct, ci) => {
    const dist = (ct.districts && ct.districts.length) ? ct.districts[0] : ct.city;
    const code = ct.code || `r${ri}c${ci}`;
    if (!existingWaimaiCities.has(ct.city)) {
      const p = {
        id: `wm-${code}-mcd`, scene: 'waimai', platform: '美团外卖',
        spuKey: `WM-${code}-MCD-BS-3P`, brand: '麦当劳', pkgKey: 'BS-3P',
        title: '麦当劳 板烧鸡腿堡三件套', spec: '汉堡 + 中薯 + 中可',
        price: 19.9, origPrice: 36.0, c: 1.40, emoji: '🍔',
        bg: 'linear-gradient(140deg,#FFF6E5,#FFE8BF)', sold: '2.1万+',
        tags: ['同店同套餐', '随时退'], category: '外卖',
        storeId: `MCD-${code}-ZX`, storeName: `麦当劳（${ct.city}中心店）`,
        storeAddr: `${reg.province}${ct.city}${dist}中心商圈`, province: reg.province, city: ct.city, district: dist, national: false,
        pkgSpec: '板烧鸡腿堡 + 中薯 + 中可'
      };
      PRODUCTS.push(p);
      addLocalOffer(p, '美团外卖', 19.9, 'm0');
      addLocalOffer(p, '饿了么', 21.5, 'm1');
      addLocalOffer(p, '抖音外卖', 20.9, 'm2');
      const p2 = {
        id: `wm-${code}-luckin`, scene: 'waimai', platform: '美团外卖',
        spuKey: `WM-${code}-LUCKIN-YY-2C`, brand: '瑞幸咖啡', pkgKey: 'YY-2C',
        title: '瑞幸咖啡 生椰拿铁 2 杯', spec: '冰 / 热可选',
        price: 19.9, origPrice: 38.0, c: 1.30, emoji: '☕',
        bg: 'linear-gradient(140deg,#F5F1EA,#E9E0D2)', sold: '1.6万+',
        tags: ['同店同套餐', '过期退'], category: '外卖',
        storeId: `LUCKIN-${code}-ZX`, storeName: `瑞幸咖啡（${ct.city}中心店）`,
        storeAddr: `${reg.province}${ct.city}${dist}中心商圈`, province: reg.province, city: ct.city, district: dist, national: false,
        pkgSpec: '生椰拿铁 2 杯'
      };
      PRODUCTS.push(p2);
      addLocalOffer(p2, '美团外卖', 19.9, 'm0');
      addLocalOffer(p2, '饿了么', 20.9, 'm1');
      addLocalOffer(p2, '抖音外卖', 19.5, 'm2');
      existingWaimaiCities.add(ct.city);
    }
    if (!existingHotelCities.has(ct.city)) {
      const p = {
        id: `ht-${code}-jj`, scene: 'hotel', platform: '美团',
        spuKey: `HT-${code}-R-SUP-TWIN`, brand: '全季酒店',
        title: `全季酒店（${ct.city}中心店）高级双床房 1 晚`, spec: '含双早 · 免费取消 · 28㎡',
        price: 329.0, origPrice: 459.0, c: 26.30, emoji: '🏨',
        bg: 'linear-gradient(140deg,#EEF7F4,#D8EEE7)', sold: '6,800+',
        tags: ['含双早', '免费取消'], category: '酒店',
        hotelId: `HT-${code}-ZX`, hotelName: `全季酒店（${ct.city}中心店）`,
        roomId: 'R-SUP-TWIN', roomName: '高级双床房',
        roomSpec: '双床 · 28㎡ · 含双早 · 入住前 1 天 18:00 前免费取消',
        province: reg.province, city: ct.city, district: dist, national: false
      };
      PRODUCTS.push(p);
      addLocalOffer(p, '美团', 329.0, 'h0');
      addLocalOffer(p, '飞猪', 339.0, 'h1');
      existingHotelCities.add(ct.city);
    }
    // 每个城市生成当地民宿房源
    const ms = {
      id: `ms-${code}-stay`, scene: 'hotel', platform: '美团民宿',
      spuKey: `STAY-${code}-R-BB-KING`, brand: '花间堂民宿',
      title: `花间堂·${ct.city}中心民宿 温馨大床房 1 晚`, spec: '含双早 · 可做饭 · 免费取消',
      price: 268.0, origPrice: 398.0, c: 21.40, emoji: '🏡',
      bg: 'linear-gradient(140deg,#FFF4E6,#FFE3C2)', sold: '5,200+',
      tags: ['含双早', '可做饭', '免费取消'], category: '民宿',
      hotelId: `MS-${code}-ZX`, hotelName: `花间堂·${ct.city}中心民宿`,
      roomId: 'R-BB-KING', roomName: '温馨大床房',
      roomSpec: '大床 · 45㎡ · 含双早 · 可做饭 · 入住前 1 天 18:00 前免费取消',
      province: reg.province, city: ct.city, district: dist, national: false
    };
    PRODUCTS.push(ms);
    addLocalOffer(ms, '美团民宿', 268.0, 's0');
    addLocalOffer(ms, '途家民宿', 278.0, 's1');
    // 每个城市生成当地城市观光/景点通票，保证景点门票页在任意城市均可操作
    const tp = {
      id: `tk-${code}-pass`, scene: 'ticket', platform: '美团门票',
      spuKey: `TICKET-${code}-CITY-PASS`, brand: `${ct.city}城市观光`,
      title: `${ct.city}城市观光通票（含热门景点）`, spec: '指定日票 · 扫码入园 · 随时退',
      price: 99.0, origPrice: 138.0, c: 6.20, emoji: '🎟️',
      bg: 'linear-gradient(140deg,#FFF0F4,#FFDCE8)', sold: '8,200+',
      tags: ['扫码入园', '随时退'], category: '城市观光',
      province: reg.province, city: ct.city, district: dist, national: false
    };
    PRODUCTS.push(tp);
    addLocalOffer(tp, '美团门票', 99.0, 't0');
    addLocalOffer(tp, '携程', 105.0, 't1');
    addLocalOffer(tp, '同程', 102.0, 't2');
  }));

  function matchScore(p, loc) {
    if (!p) return -1;
    if (p.national) return 1;
    if (!p.city) return 1;
    const cityName = loc && (loc.cityName || loc.city);
    const district = loc && loc.district;
    if (!cityName) return 1;
    if (p.city !== cityName) return -1;
    if (p.district && district && p.district === district) return 3;
    return 2;
  }
  function productsByLocation(sceneKey, loc) {
    const list = PRODUCTS.filter(p => p.scene === sceneKey && isProductConnected(p));
    const scored = list.map((p, idx) => ({ p, idx, score: matchScore(p, loc) })).filter(x => x.score >= 0);
    scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
    return scored.map(x => x.p);
  }
  function recommendProducts(loc, limit = 10) {
    // 精选推荐需覆盖全部可售品类（除查券工具外），每个品类先取 1-2 个，再回填补足
    const buckets = [
      ['waimai', 2], ['groupbuy', 1], ['hotel', 2], ['ticket', 1], ['instant', 1],
      ['movie', 1], ['ec', 2], ['ride', 1], ['express', 1], ['software', 1]
    ];
    const seenId = new Set();
    const seenKey = new Set();
    const out = [];
    const push = p => {
      if (!p || out.length >= limit) return false;
      const key = (p.spuKey || p.id) + '|' + normText(p.title + '|' + (p.pkgSpec || '') + '|' + (p.roomId || ''));
      if (seenId.has(p.id) || seenKey.has(key)) return false;
      seenId.add(p.id); seenKey.add(key); out.push(p); return true;
    };
    const byScene = {};
    buckets.forEach(([scene]) => { byScene[scene] = productsByLocation(scene, loc); });
    // 首轮：每个品类优先取本地 / 热门，确保品类齐全且不重复
    buckets.forEach(([scene, n]) => {
      let added = 0;
      for (const p of byScene[scene]) { if (added >= n) break; if (push(p)) added += 1; }
    });
    // 次轮：按各品类顺序补足剩余位置
    buckets.forEach(([scene]) => { byScene[scene].forEach(p => push(p)); });
    return out.slice(0, limit);
  }

  /* ===== 搜索与粘贴查券：按已接入平台匹配同款，支持标题关键词与商品 ID 精确匹配 ===== */
  const SEARCH_ALIAS = { '抽纸': ['抽纸', '纸'], '纸巾': ['纸'], '卷纸': ['卷纸', '纸'], '可乐': ['可乐', '汽水', '饮料'], '坚果': ['坚果', '零食'], '牙刷': ['牙刷', '电动'], '喷雾': ['喷雾', '补水', '玻尿酸'], '消毒液': ['消毒液', '滴露'], '食用油': ['食用油', '调和油', '金龙鱼'] };
  function normKw(kw) { return String(kw || '').trim().toLowerCase(); }
  function searchProducts(kw, loc) {
    const q = normKw(kw);
    if (!q) return [];
    const scenes = ['ec', 'waimai', 'groupbuy', 'hotel', 'ticket', 'instant', 'movie', 'ride', 'express', 'software'];
    const seen = new Set();
    const out = [];
    scenes.forEach(sc => {
      productsByLocation(sc, loc).forEach(p => {
        if (seen.has(p.id)) return;
        const sceneName = (SCENES.find(s => s.key === p.scene) || {}).name || '';
        const txt = (p.title + p.spec + (p.brand || '') + (p.storeName || '') + p.platform + (p.tags || []).join('') + (p.category || '') + sceneName).toLowerCase();
        let hit = txt.includes(q);
        if (!hit) { const key = Object.keys(SEARCH_ALIAS).find(a => q.includes(a)); hit = key ? SEARCH_ALIAS[key].some(x => txt.includes(x.toLowerCase())) : false; }
        if (hit) { seen.add(p.id); out.push({ p, score: matchScore(p, loc) }); }
      });
    });
    return out.sort((a, b) => b.score - a.score).map(x => x.p);
  }
  function offersBySpu(spuKey, platforms) {
    return OFFERS.filter(o => o.spuKey === spuKey && isPlatformConnected(o.platform) && (!platforms || !platforms.length || platforms.includes(o.platform)))
      .sort((a, b) => a.price - b.price);
  }
  // 演示用：平台商品 ID -> 同款 spuKey 映射（真实环境由已接入联盟商品详情接口解析）
  const EXTERNAL_ID_MAP = {
    pdd: { '100001': 'EC-XXY-24', '100002': 'EC-VD-20', '100003': 'EC-COKE-24' },
    taobao: { '200001': 'EC-XXY-24', '200002': 'EC-LYL-3K', '200003': 'EC-SZS-NUTS' },
    jd: { '300001': 'EC-YL-300ML', '300002': 'EC-USMILE', '300003': 'EC-CC-24' },
    douyin_ec: { '400001': 'EC-SZS-NUTS', '400002': 'EC-XXY-24' }
  };
  function lookupExternal(platformKey, itemId) {
    const id = String(itemId || '').trim();
    const spuKey = (EXTERNAL_ID_MAP[platformKey] || {})[id];
    if (!spuKey) return null;
    const p = PRODUCTS.find(x => x.spuKey === spuKey);
    return { spuKey, product: p || null, offers: offersBySpu(spuKey) };
  }

  const LEVELS = {
    1: { name: 'Lv1 初级推客', short: 'Lv1 初级' },
    2: { name: 'Lv2 中级推客', short: 'Lv2 中级' },
    3: { name: 'Lv3 高级推客', short: 'Lv3 高级' }
  };
  // 返现预估以服务端按真实规则计算并返回的金额为准；以下仅用于离线演示商品的展示估算，
  // 不含任何平台佣金比例或内部结算口径。
  function calc(product, kind) {
    const price = Number(product && product.price) || 0;
    const factor = kind === 'shareTeam' ? 0.018 : kind === 'share' ? 0.015 : 0.02;
    const beans = Math.max(1, Math.floor(price * factor * 100 + 1e-6));
    return { amount: beans / 100, beans };
  }
  const SAMPLE_TEAM_MEMBERS = [
    { name: '用户***66', level: 3, orders: 18, commission: 32.40 },
    { name: '用户***21', level: 2, orders: 9, commission: 16.20 },
    { name: '用户***88', level: 1, orders: 4, commission: 5.80 }
  ];

  function isProductConnected(p) {
    return !!p && isPlatformConnected(p.platform);
  }
  function isPending(p) { return !isProductConnected(p); }

  function strictSameProduct(p, o) {
    if (!p || !o || !p.spuKey || o.spuKey !== p.spuKey) return false;
    if (p.scene === 'waimai') {
      return !!p.storeId && o.storeId === p.storeId && !!p.pkgKey && o.pkgKey === p.pkgKey && normText(o.pkgSpec || o.spec) === normText(p.pkgSpec || p.spec);
    }
    if (p.scene === 'hotel') {
      return !!p.hotelId && o.hotelId === p.hotelId && !!p.roomId && o.roomId === p.roomId && normText(o.roomSpec || o.spec) === normText(p.roomSpec || p.spec);
    }
    if (p.scene === 'groupbuy') {
      return (!p.brand || o.brand === p.brand) && normText(o.pkgSpec || o.spec) === normText(p.pkgSpec || p.spec);
    }
    if (p.brand && o.brand && p.brand !== o.brand) return false;
    return normText(o.spec || '') === normText(p.spec || '');
  }

  function compareOffers(p) {
    if (!p) return [];
    const list = OFFERS.filter(o => isPlatformConnected(o.platform) && strictSameProduct(p, o))
      .map(o => ({ platform: o.platform, price: o.price, origPrice: o.origPrice, note: o.note, channelKey: channelOfPlatform(o.platform) }));
    const dedup = [];
    list.forEach(x => {
      const same = dedup.find(d => d.platform === x.platform && Math.abs(d.price - x.price) < 1e-9);
      if (!same) dedup.push(x);
    });
    if (!dedup.some(x => x.platform === p.platform) && isPlatformConnected(p.platform)) {
      dedup.push({
        platform: p.platform, price: p.price, origPrice: p.origPrice,
        note: offerNote(p),
        channelKey: channelOfPlatform(p.platform)
      });
    }
    return dedup.sort((a, b) => a.price - b.price);
  }

  function searchOffers(kw, platforms) {
    const k = String(kw || '').trim().toLowerCase();
    return OFFERS.filter(o => {
      if (!isPlatformConnected(o.platform)) return false;
      if (platforms && platforms.length && !platforms.includes(o.platform)) return false;
      if (!k) return true;
      const t = (o.title + o.spec + o.shop + o.platform + (o.keywords || []).join('')).toLowerCase();
      return k.split(/\s+/).some(w => t.includes(w));
    }).sort((a, b) => a.price - b.price);
  }

  function platformsForScene(sceneKey) {
    const set = [];
    OFFERS.forEach(o => {
      if (o.scene === sceneKey && isPlatformConnected(o.platform) && !set.includes(o.platform)) set.push(o.platform);
    });
    PRODUCTS.forEach(p => {
      if (p.scene === sceneKey && isProductConnected(p) && !set.includes(p.platform)) set.push(p.platform);
    });
    return set;
  }

  const ACTIVITIES = [];
  const AGG_PLATFORM_HINTS = [
    '高德打车', '滴滴出行', '滴滴代驾', '花小猪', '中石化', '菜鸟裹裹', '京东快递', '顺丰速运', '快隆惠递',
    '腾讯视频', '网易云音乐', '爱奇艺', '优酷', '芒果TV', '华为视频', 'WPS', '剪映', '百度网盘', 'UC网盘',
    'QQ音乐', '喜马拉雅', 'QQ阅读', '作业帮', '凯叔讲故事', 'Keep', '携程', '同程', '去哪儿', '途家民宿',
    '美团门票', '美团闪购', '美团买药', '美团民宿', '饿了么', '淘宝闪购', '京东秒送', '猫眼电影', '万达影城'
  ];
  function resolvePlatformLabel(platform, title) {
    if (platform !== '合作平台') return platform;
    const t = String(title || '');
    return AGG_PLATFORM_HINTS.find(b => t.includes(b)) || platform;
  }
  /* ===== 各场景可执行兜底：平台官方入口 / 动作标签（不伪造直达） ===== */
  const PLATFORM_ENTRIES = {
    '拼多多': 'https://mobile.yangkeduo.com/',
    '京东': 'https://m.jd.com/',
    '唯品会': 'https://m.vip.com/',
    '美团': 'https://m.meituan.com/',
    '饿了么': 'https://h5.ele.me/',
    '飞猪': 'https://m.fliggy.com/',
    '携程': 'https://m.ctrip.com/',
    '同程': 'https://m.ly.com/',
    '去哪儿': 'https://m.qunar.com/',
    '猫眼电影': 'https://m.maoyan.com/'
  };
  function isTaobaoPlatform(platform, channelKey) {
    if (channelKey === 'jutuike') return false;
    const s = String(platform || '').trim();
    if (!s || s.includes('闪购')) return false;
    return s === '淘宝' || s === '天猫' || s.startsWith('天猫') || s.startsWith('淘宝');
  }
  function platformEntry(platform) {
    const key = String(platform || '').trim();
    if (!key || isTaobaoPlatform(key)) return '';
    for (const [name, url] of Object.entries(PLATFORM_ENTRIES)) {
      if (key.includes(name) || name.includes(key)) return url;
    }
    return '';
  }
  function actionInfo(p, platform) {
    const pl = platform || (p && p.platform) || '';
    if (isTaobaoPlatform(pl, p && p.channelKey)) {
      return { type: 'copy_code', label: '复制淘口令去淘宝下单', capLabel: '复制淘口令（不跳转外链）' };
    }
    const cap = p && p.linkCapability;
    if (cap && cap !== 'generic' && cap !== 'copy_code') {
      const label = cap === 'mini_program' ? `直达${pl || '原平台'}小程序下单` : `打开${pl || '原平台'}商品 / 活动页下单`;
      return { type: 'direct', label, capLabel: (p && p.capabilityLabel) || '原平台指定商品 / 活动页直达' };
    }
    if (p && p.linkCapability === 'copy_code') {
      return { type: 'copy_code', label: '复制淘口令去淘宝下单', capLabel: (p && p.capabilityLabel) || '复制淘口令（不跳转外链）' };
    }
    return {
      type: 'fallback',
      label: '领平台优惠券 / 复制商品名搜索',
      capLabel: (p && p.capabilityLabel) || '通用优惠券（需原平台选具体商品）'
    };
  }
  function sceneOffers(sceneKey, opts = {}) {
    const kw = String(opts.kw || '').trim().toLowerCase();
    const platform = opts.platform && opts.platform !== '全部' ? opts.platform : '';
    const cat = opts.cat && opts.cat !== '全部' ? opts.cat : '';
    let list = OFFERS.filter(o => o.scene === sceneKey && isPlatformConnected(o.platform));
    if (platform) list = list.filter(o => o.platform === platform);
    if (cat) list = list.filter(o => {
      const p = PRODUCTS.find(x => x.id === o.pid);
      return (p && p.category || '') === cat;
    });
    if (kw) {
      list = list.filter(o => {
        const p = PRODUCTS.find(x => x.id === o.pid);
        const txt = [o.title, o.spec, o.brand, o.platform, o.shop, p && p.category, (o.keywords || []).join('')].filter(Boolean).join('').toLowerCase();
        return txt.includes(kw);
      });
    }
    if (opts.sort === '券后价') list = list.slice().sort((a, b) => a.price - b.price);
    if (opts.sort === '销量') {
      const num = v => {
        const m = String(v || '').replace(/,/g, '').match(/([\d.]+)(万)?/);
        return m ? parseFloat(m[1]) * (m[2] ? 10000 : 1) : 0;
      };
      list = list.slice().sort((a, b) => num(b.sales) - num(a.sales));
    }
    return list;
  }
  function normalizeServerProduct(ap) {
    if (!ap || !ap.id) return null;
    const price = Number(ap.price);
    if (!Number.isFinite(price)) return null;
    const origPrice = Number.isFinite(Number(ap.origPrice)) ? Number(ap.origPrice) : price;
    const coupon = Number(ap.coupon) || 0;
    const c = Math.max(0.2, +((coupon > 0 ? coupon * 0.25 : price * 0.025).toFixed(2)));
    const hasNum = (v) => v !== undefined && v !== null && Number.isFinite(Number(v));
    const p = {
      id: String(ap.id), scene: ap.scene, platform: resolvePlatformLabel(ap.platform, ap.title),
      channelKey: ap.channelKey || '',
      linkMode: ap.linkMode || 'generic',
      linkCapability: ap.linkCapability || '',
      actionType: ap.actionType || '',
      actionLabel: ap.actionLabel || '',
      capabilityLabel: ap.capabilityLabel || '',
      spuKey: ap.spuKey || `API-${ap.id}`, brand: ap.brand || ap.title || '',
      title: ap.title || '未命名商品', spec: ap.spec || '',
      price, origPrice, c, emoji: ap.emoji || '🛍️',
      bg: ap.imageBg || 'linear-gradient(140deg,#EEF4FF,#DCE8FF)',
      sold: ap.sold || '', tags: Array.isArray(ap.tags) && ap.tags.length ? ap.tags.slice(0, 4) : ['实时数据'],
      category: ap.category || '',
      storeId: ap.storeId, storeName: ap.storeName, storeAddr: ap.storeAddr, city: ap.city,
      pkgSpec: ap.pkgSpec, hotelId: ap.hotelId, hotelName: ap.hotelName, roomId: ap.roomId,
      roomName: ap.roomName, roomSpec: ap.roomSpec, groupbuy: !!ap.groupbuy,
      stores: ap.stores, validity: ap.validity, source: 'server'
    };
    if (hasNum(ap.estimateBeans)) { p.estimateBeans = Number(ap.estimateBeans); p.estimateAmount = Number(ap.estimateAmount) || 0; }
    if (hasNum(ap.shareEstimateBeans)) { p.shareEstimateBeans = Number(ap.shareEstimateBeans); p.shareEstimateAmount = Number(ap.shareEstimateAmount) || 0; }
    p.national = !ap.city && ['ec', 'express', 'software', 'ride', 'movie', 'groupbuy', 'travel', 'instant'].includes(p.scene);
    if (ap.city) p.national = false;
    return p;
  }
  function buildServerOffers(ap, p) {
    const list = Array.isArray(ap.compares) && ap.compares.length
      ? ap.compares
      : [{ platform: ap.platform, price: ap.price, pending: false, note: ap.hasCoupon ? '券后价' : '日常价' }];
    const out = [];
    list.forEach((c, i) => {
      if (!c || c.pending || c.price == null) return;
      const platform = resolvePlatformLabel(c.platform || p.platform, p.title);
      if (!isPlatformConnected(platform)) return;
      const price = Number(c.price);
      if (!Number.isFinite(price)) return;
      out.push({
        id: `${p.id}-api-${i}`, pid: p.id, spuKey: p.spuKey, brand: p.brand, platform,
        title: p.title, spec: p.spec, price, origPrice: p.origPrice,
        sales: p.sold, shop: platform + shopSuffix(p),
        keywords: [p.title, p.brand, p.spec, p.category, platform].filter(Boolean),
        emoji: p.emoji, bg: p.bg, scene: p.scene,
        storeId: p.storeId, storeName: p.storeName, storeAddr: p.storeAddr, city: p.city,
        pkgKey: p.pkgKey, pkgSpec: p.pkgSpec, hotelId: p.hotelId, hotelName: p.hotelName,
        roomId: p.roomId, roomName: p.roomName, roomSpec: p.roomSpec,
        note: c.note || offerNote(p)
      });
    });
    if (!out.some(o => o.platform === p.platform) && isPlatformConnected(p.platform)) {
      out.push({
        id: `${p.id}-api-own`, pid: p.id, spuKey: p.spuKey, brand: p.brand, platform: p.platform,
        title: p.title, spec: p.spec, price: p.price, origPrice: p.origPrice,
        sales: p.sold, shop: p.platform + shopSuffix(p),
        keywords: [p.title, p.brand, p.spec, p.category, p.platform].filter(Boolean),
        emoji: p.emoji, bg: p.bg, scene: p.scene,
        storeId: p.storeId, storeName: p.storeName, storeAddr: p.storeAddr, city: p.city,
        pkgKey: p.pkgKey, pkgSpec: p.pkgSpec, hotelId: p.hotelId, hotelName: p.hotelName,
        roomId: p.roomId, roomName: p.roomName, roomSpec: p.roomSpec,
        note: offerNote(p)
      });
    }
    return out;
  }
  function applyServerCatalog(payload = {}) {
    const products = Array.isArray(payload.products) ? payload.products : [];
    const activities = Array.isArray(payload.activities) ? payload.activities : [];
    const apiIds = new Set();
    const newOffers = [];
    let applied = 0;
    products.forEach(ap => {
      const p = normalizeServerProduct(ap);
      if (!p) return;
      apiIds.add(p.id);
      applied += 1;
      const idx = PRODUCTS.findIndex(x => x.id === p.id);
      if (idx >= 0) PRODUCTS[idx] = p; else PRODUCTS.push(p);
      newOffers.push(...buildServerOffers(ap, p));
    });
    if (apiIds.size) {
      for (let i = OFFERS.length - 1; i >= 0; i--) if (apiIds.has(OFFERS[i].pid)) OFFERS.splice(i, 1);
      OFFERS.push(...newOffers);
    }
    if (activities.length) {
      ACTIVITIES.length = 0;
      activities.forEach(a => {
        if (!a || !a.id) return;
        ACTIVITIES.push({
          id: String(a.id), title: a.title || '优惠活动', scene: a.scene || 'ec',
          type: a.type || 'coupon', faceValue: Number(a.faceValue) || 0,
          rules: a.rules || '', status: a.status || 'online',
          source: a.source || 'server', platform: a.platform || '', actId: a.actId || null,
          image: a.image || '', icon: a.icon || '', startAt: a.startAt || null, endAt: a.endAt || null
        });
      });
    }
    return { products: applied, activities: ACTIVITIES.length };
  }

  window.DATA = {
    CHANNELS, PLATFORM_CHANNEL, REGIONS, SCENES, PRODUCTS, LEVELS, OFFERS, ACTIVITIES,
    applyServerCatalog,
    connectedChannels, channelOfPlatform, isPlatformConnected, sourceSummary,
    platformsForScene, searchOffers, calc, SAMPLE_TEAM_MEMBERS,
    matchScore, productsByLocation, recommendProducts, searchProducts, offersBySpu, lookupExternal, EXTERNAL_ID_MAP,
    sceneOffers, platformEntry, isTaobaoPlatform, actionInfo,
    scene: key => SCENES.find(s => s.key === key),
    product: id => PRODUCTS.find(p => p.id === id),
    productsOf: key => PRODUCTS.filter(p => p.scene === key && isProductConnected(p)),
    compares: p => compareOffers(p),
    isPending,
    isProductConnected,
    sameStorePackages: p => (p && p.storeId) ? PRODUCTS.filter(x => x.scene === 'waimai' && x.storeId === p.storeId && x.id !== p.id && isProductConnected(x)) : [],
    sameSpu: p => (p && p.spuKey) ? PRODUCTS.filter(x => x.spuKey === p.spuKey && x.id !== p.id && isProductConnected(x)) : []
  };
})();
