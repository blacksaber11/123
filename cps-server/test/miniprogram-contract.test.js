'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const MINI = path.join(ROOT, 'cps-miniprogram');

test('小程序页面结构与服务端链接路径契约完整', () => {
  const app = JSON.parse(fs.readFileSync(path.join(MINI, 'app.json'), 'utf8'));
  for (const page of app.pages) {
    for (const ext of ['.js', '.json', '.wxml', '.wxss']) {
      assert.ok(fs.existsSync(path.join(MINI, page + ext)), `缺少小程序文件: ${page}${ext}`);
    }
  }
  // 服务端 promoters / activityLinks 生成的小程序路径必须都有对应页面
  for (const p of ['pages/index/index', 'pages/product/product', 'pages/activity/activity', 'pages/team-join/team-join', 'pages/share/share', 'pages/relogin/relogin', 'pages/jump/jump']) {
    assert.ok(app.pages.includes(p), `app.json 缺少页面: ${p}`);
  }
  const config = require(path.join(MINI, 'config.js'));
  assert.ok(Array.isArray(config.TARGET_APP_IDS));
  // 用户端小程序为原生页面，不再用 web-view 承载 H5
  for (const p of ['pages/scene/scene', 'pages/search/search', 'pages/orders/orders', 'pages/mine/mine']) {
    assert.ok(app.pages.includes(p), `app.json 缺少原生页面: ${p}`);
  }
  // 主流程页面均为原生页面；仅专设 pages/webview 作为“无可直跳/无口令”时页面内可点击链接的兜底容器
  assert.ok(app.pages.includes('pages/webview/webview'), 'app.json 缺少页面内可点击链接兜底页 pages/webview/webview');
  for (const page of app.pages) {
    if (page === 'pages/webview/webview') continue;
    const js = fs.readFileSync(path.join(MINI, page + '.js'), 'utf8');
    const wxml = fs.readFileSync(path.join(MINI, page + '.wxml'), 'utf8');
    assert.ok(!/createWebviewPage/.test(js), `${page}.js 仍使用 web-view 承载页`);
    assert.ok(!/<web-view/i.test(wxml), `${page}.wxml 仍包含 web-view`);
  }
  const webviewWxml = fs.readFileSync(path.join(MINI, 'pages', 'webview', 'webview.wxml'), 'utf8');
  assert.ok(/<web-view/i.test(webviewWxml), 'pages/webview 应使用 web-view 承载可点击链接');
  assert.ok(!fs.existsSync(path.join(MINI, 'utils', 'page.js')), 'web-view 承载工具 utils/page.js 应已移除');
  const catalog = require(path.join(MINI, 'utils', 'catalog.js'));
  assert.equal(catalog.SCENES.length, 12);
  assert.equal(catalog.isTaobaoPlatform('淘宝'), true);
  assert.equal(catalog.isTaobaoPlatform('淘宝闪购', 'jutuike'), false);
  assert.equal(catalog.platformEntry('淘宝'), '');
  assert.equal(catalog.platformEntry('美团外卖'), 'https://m.meituan.com/');
  assert.equal(catalog.actionInfo({ platform: '淘宝', linkCapability: 'copy_code' }, '淘宝').type, 'copy_code');
  // 定位不再申请微信位置权限：省市区三级滚轮 + 手动填写详细地址，由服务端高德地理编码解析坐标
  assert.ok(!(app.requiredPrivateInfos || []).includes('getLocation'), 'app.json 不再声明微信 getLocation 权限');
  assert.ok(!(app.requiredPrivateInfos || []).includes('getFuzzyLocation'), 'app.json 不再声明微信模糊定位权限');
  assert.ok(!(app.requiredPrivateInfos || []).includes('chooseLocation'), 'app.json 不再声明 chooseLocation 选点');
  assert.ok(!app.permission || !app.permission['scope.userLocation'], 'app.json 不再申请 scope.userLocation 权限');
  const cityWxml = fs.readFileSync(path.join(MINI, 'pages', 'city', 'city.wxml'), 'utf8');
  const cityJs = fs.readFileSync(path.join(MINI, 'pages', 'city', 'city.js'), 'utf8');
  const locJs = fs.readFileSync(path.join(MINI, 'utils', 'location.js'), 'utf8');
  assert.ok(cityWxml.includes('picker-view') && cityWxml.includes('manual-input'), '定位页需为三级滚轮 + 详细地址输入');
  assert.ok(cityJs.includes('location.resolveAddress'), '定位页保存前需调用地址解析拿到坐标');
  assert.ok(locJs.includes('API.resolveAddress') && !/wx\.getLocation/.test(cityJs + locJs), '地址解析走服务端高德代理，不调用微信定位');
  // 列表页必须展示真实门店 / 商品图（不能只有 emoji 占位）
  const idxWxml = fs.readFileSync(path.join(MINI, 'pages', 'index', 'index.wxml'), 'utf8');
  const sceneWxml = fs.readFileSync(path.join(MINI, 'pages', 'scene', 'scene.wxml'), 'utf8');
  const searchWxml = fs.readFileSync(path.join(MINI, 'pages', 'search', 'search.wxml'), 'utf8');
  assert.ok(idxWxml.includes('<image') && idxWxml.includes('item.imageUrl'));
  assert.ok(sceneWxml.includes('item.imageUrl') && sceneWxml.includes('pill-tabs'), '场景页商品卡需展示真实图片并支持分类/平台切换');
  assert.ok(searchWxml.includes('item.imageUrl'));
  // 高返福利专区 + 新客奖励活动与场景券融合（只展示权益标签，不展示比例）
  assert.ok(app.pages.includes('pages/benefits/benefits'), 'app.json 缺少高返福利专区页面');
  const idxJs = fs.readFileSync(path.join(MINI, 'pages', 'index', 'index.js'), 'utf8');
  const benWxml = fs.readFileSync(path.join(MINI, 'pages', 'benefits', 'benefits.wxml'), 'utf8');
  const benJs = fs.readFileSync(path.join(MINI, 'pages', 'benefits', 'benefits.js'), 'utf8');
  const sceneJs = fs.readFileSync(path.join(MINI, 'pages', 'scene', 'scene.js'), 'utf8');
  assert.ok(idxWxml.includes('benefit-entry') && idxJs.includes('goBenefits'), '首页应有高返福利专区入口');
  assert.ok(benWxml.includes('高返福利专区') && benWxml.includes('以活动页实际规则为准'), '高返专区需写明活动限制');
  assert.ok(benJs.includes('highValue') && benJs.includes('/pages/activity/activity'), '高返专区点击走活动详情页');
  assert.ok(sceneWxml.includes('item.rewardLabel') && sceneJs.includes('rewardLabel'), '场景券卡需展示高返/新客标签');
  // 本地生活 / 外卖 / 搜索直接展示商品（不再以门店卡片聚合），商品卡展示金豆与分享收益
  assert.ok(sceneWxml.includes('item.beansText') && sceneWxml.includes('item.shareText'), '本地生活/外卖商品卡需展示金豆与分享信息');
  assert.ok(!sceneWxml.includes('<store-card') && !searchWxml.includes('<store-card'), '本地生活/外卖/搜索页不应再以门店卡片展示');
  // 本地排序：本地城市商品优先 → 当地销量高优先 → 用户习惯；周边兜底商品排后
  const sortedBySold = catalog.sortLocalList([
    { id: 'habitOnly', scene: 'groupbuy', title: '习惯偏好', price: 50, sold: '10', brand: 'A', storeName: 'A店' },
    { id: 'localHot', scene: 'groupbuy', title: '本地热销', price: 50, sold: '1000', brand: 'B', storeName: 'B店' },
    { id: 'fallbackHot', scene: 'groupbuy', title: '周边热销', price: 50, sold: '9999', brand: 'C', storeName: 'C店', recommendation: { type: 'nearby_city', city: '苏州' } }
  ], { seed: 1, hist: [{ id: 'habitOnly', platform: '美团', brand: 'A', ts: Date.now(), count: 1 }] });
  assert.deepEqual(sortedBySold.map(x => x.id), ['localHot', 'habitOnly', 'fallbackHot'], '应先本地高销，再用户习惯，周边兜底排后');
  const sortedByHabit = catalog.sortLocalList([
    { id: 'brandB', scene: 'groupbuy', title: 'B', price: 50, sold: '100', brand: 'B', storeName: 'B店' },
    { id: 'brandA', scene: 'groupbuy', title: 'A', price: 50, sold: '100', brand: 'A', storeName: 'A店' }
  ], { seed: 1, hist: [{ id: 'other', platform: '美团', brand: 'A', ts: Date.now(), count: 1 }] });
  assert.equal(sortedByHabit[0].id, 'brandA', '销量相同时按用户习惯排序');
  assert.equal(catalog.isHighValueActivity({ highValue: true }), true);
  assert.equal(catalog.isHighValueActivity({ actId: 138, title: '美团霸王餐活动' }), true);
  assert.equal(catalog.isHighValueActivity({ actId: 1, title: '普通活动', commissionRate: '比例1%' }), false);
  assert.equal(catalog.rewardLabelOf({ actId: 112, title: '饿了么霸王餐' }), '霸王餐');
  assert.equal(catalog.rewardLabelOf({ actId: 44, title: '花小猪新客CPA奖励', commissionRate: 'CPA12元' }), '新客礼');
  assert.deepEqual(catalog.benefitGroupOf({ actId: 44, title: '花小猪新客CPA奖励', scene: 'ride', commissionRate: 'CPA12元' }).key, 'ride');
  // 查返利：粘贴商品链接/分享文案直接给出有没有返利与预计金豆
  assert.ok(app.pages.includes('pages/rebate/rebate'), 'app.json 缺少查返利页面');
  const rebateWxml = fs.readFileSync(path.join(MINI, 'pages', 'rebate', 'rebate.wxml'), 'utf8');
  const rebateJs = fs.readFileSync(path.join(MINI, 'pages', 'rebate', 'rebate.js'), 'utf8');
  const searchPageJs = fs.readFileSync(path.join(MINI, 'pages', 'search', 'search.js'), 'utf8');
  assert.ok(idxWxml.includes('rebate-entry') && idxJs.includes('goRebate'), '首页应有查返利入口');
  assert.ok(rebateWxml.includes('查返利') && rebateWxml.includes('粘贴并查询') && rebateWxml.includes('立即查询'), '查返利页需支持粘贴并一查即知');
  assert.ok(rebateWxml.includes('result.top') && rebateWxml.includes('result.list') && rebateWxml.includes('以商品页及订单结算为准'), '查返利结果需给出结论与商品卡');
  assert.ok(rebateJs.includes('API.lookupPaste') && rebateJs.includes('onPaste') && rebateJs.includes('/pages/product/product'), '查返利走粘贴识别接口并先详情后转跳');
  assert.ok(searchPageJs.includes('/pages/rebate/rebate?text='), '搜索框粘贴链接时直接转查返利');
  assert.ok(!/佣金|聚推客|合作平台|上游单号/.test(rebateWxml + rebateJs), '查返利页文案不得含内部术语');
  assert.equal(catalog.normalizeProduct({ id: 'x1', title: '测试', price: 10, origPrice: 20, estimateBeans: 0, rebateAvailable: true }).rebateAvailable, true);
  // 外卖分类与门店聚合
  assert.equal(catalog.wmCategoryOf({ title: '生椰拿铁 奶茶' }), '奶茶饮品');
  assert.equal(catalog.wmCategoryOf({ title: '香辣鸡腿堡套餐' }), '汉堡快餐');
  // 大牌推荐：一个品牌一个窗口（本地生活品牌识别 + 品牌窗口聚合函数存在）
  assert.equal(typeof catalog.homeBrands, 'function');
  // 大牌推荐排序：大品牌 → 小品牌（知名度分层），同层级内按返现金豆/佣金从高到低
  assert.equal(typeof catalog.brandTier, 'function');
  assert.ok(catalog.brandTier('麦当劳') < catalog.brandTier('华莱士'));
  assert.ok(catalog.brandTier('华莱士') < catalog.brandTier('杨国福'));
  const catSrcBrand = fs.readFileSync(path.join(MINI, 'utils', 'catalog.js'), 'utf8');
  assert.ok(catSrcBrand.includes('brandTier(a.name) - brandTier(b.name)'), '大牌窗口需按品牌分层排序');
  // 渠道下发活动真实返回的小程序 AppID 需在白名单内，否则会被迫回退浏览器打开
  const cfgMod = require(path.join(MINI, 'config.js'));
  assert.equal(cfgMod.isAllowedTargetAppId('wx89752980e795bfde'), true, '品牌点餐小程序需允许直跳');
  assert.equal(cfgMod.isAllowedTargetAppId('wxfdba1f3193621ebf'), true, '美团试吃官小程序需允许直跳');
  for (const id of ['wxde8ac0a21135c07d', 'wx91d27dbf599dff74', 'wxaf35009675aa0b2a', 'wxd98a20e429ce834b', 'wx336dcaf6a1ecf632', 'wx6ce7b07bf7fe6048']) {
    assert.equal(cfgMod.isAllowedTargetAppId(id), true, '常用平台小程序应在白名单: ' + id);
  }
  assert.equal(catalog.bigBrandOf({ brand: '肯德基', storeName: '肯德基（汉中店）', title: '十翅一桶' }), '肯德基');
  assert.equal(catalog.bigBrandOf({ storeName: '海底捞火锅（新街口店）', title: '666元代金券' }), '海底捞');
  assert.equal(catalog.bigBrandOf({ storeName: '匠心足道', title: '【送瑞幸】足道按摩' }), '', '门店名不含大牌时不能按标题误判');
  assert.deepEqual(catalog.LOCAL_LIFE_SCENES, ['waimai', 'groupbuy', 'instant']);
  // 到店团购分类严格执行：眼镜/配镜等“到综”服务绝不落入美食；到餐才进餐饮细分
  assert.equal(catalog.merchantCategory({ title: '明月1.74特薄镜片含钛架', storeName: '丹阳眼镜城', category: '到综' }, 'groupbuy'), '生活服务');
  assert.equal(catalog.merchantCategory({ title: '【视力检测】专业验光', storeName: '车老师视力保健工作室', category: '到综' }, 'groupbuy'), '生活服务');
  assert.equal(catalog.merchantCategory({ title: '666元代金券|限1张', brand: '海底捞', category: '到餐' }, 'groupbuy'), '火锅');
  assert.equal(catalog.merchantCategory({ title: '【王炸3人餐】鸡祥三堡', storeName: '肯德基', category: '到餐' }, 'groupbuy'), '美食');
  assert.equal(catalog.merchantCategory({ title: '单人自助餐', category: '到餐' }, 'groupbuy'), '自助餐');
  assert.equal(catalog.merchantCategory({ title: '奶茶双杯套餐', category: '到餐' }, 'groupbuy'), '茶饮咖啡');
  assert.equal(catalog.merchantCategory({ title: '台球2小时', category: '到综' }, 'groupbuy'), '休闲娱乐');
  assert.equal(catalog.merchantCategory({ title: '足疗60分钟', category: '到综' }, 'groupbuy'), '按摩足疗');
  assert.equal(catalog.merchantCategory({ title: '未标注分类的眼镜套餐', category: '' }, 'groupbuy'), '生活服务');
  assert.equal(catalog.merchantCategory({ title: '配镜套餐', category: '到综' }, 'groupbuy') !== '美食', true);
  // 大牌合集：全国多城可用连锁券 + 到手价（含返现）低于直接购买价；首页不再切换平台
  assert.equal(catalog.isNationwideOffer({ availablePoiCityNum: 433, availablePoiNum: 30 }), true);
  assert.equal(catalog.isNationwideOffer({ availablePoiCityNum: 2, availablePoiNum: 2 }), false);
  assert.equal(catalog.isFairPrice({ price: 509.9, origPrice: 666, estimateBeans: 288 }), true);
  assert.equal(catalog.isFairPrice({ price: 20, origPrice: 20, estimateBeans: 0 }), false);
  assert.equal(catalog.isFairPrice({ price: 20, origPrice: 20, estimateBeans: 100 }), true);
  assert.equal(catalog.isFairPrice({ price: 25, origPrice: 20, estimateBeans: 1000 }), false);
  assert.ok(!idxWxml.includes('switchPlatform') && !idxWxml.includes('换一家平台'));
  assert.ok(idxWxml.includes('brand-tip') && idxWxml.includes('个套餐券'));
  // 门店多样化：同一家店不连续占位
  const mixed = catalog.diversifyByStore([
    { id: '1', storeName: 'A' }, { id: '2', storeName: 'A' }, { id: '3', storeName: 'A' }, { id: '4', storeName: 'B' }, { id: '5', storeName: 'C' }
  ]);
  assert.deepEqual(mixed.map(x => x.storeName), ['A', 'B', 'C', 'A', 'A']);
  // 首页大牌窗口与分组页品牌模式模板存在
  assert.ok(idxWxml.includes('brandMode') && idxWxml.includes('openBrand'));
  const grpWxml = fs.readFileSync(path.join(MINI, 'pages', 'group', 'group.wxml'), 'utf8');
  assert.ok(grpWxml.includes('brandMode') && grpWxml.includes('openBrand'));
  assert.ok(grpWxml.includes('brand-tip') && grpWxml.includes('afterText'));
  const stores = catalog.wmStores([
    { id: 'a1', storeName: '瑞幸咖啡', title: '生椰拿铁', price: 9.9, origPrice: 19.9, imageUrl: 'https://x/1.jpg', distanceKm: 0.5, deliveryDuration: 30, deliveryFeeCents: 300, minOrderCents: 2000, sold: '100' },
    { id: 'a2', storeName: '瑞幸咖啡', title: '标准美式', price: 7.9, origPrice: 15, imageUrl: 'https://x/2.jpg', distanceKm: 0.5, sold: '50' }
  ]);
  assert.equal(stores.length, 1);
  assert.equal(stores[0].cover, 'https://x/1.jpg');
  assert.equal(stores[0].pkgs.length, 2);
  assert.ok(stores[0].metaText.includes('配送费¥3.0'));
  // 四个 tab 页（除首页外）底部电商推荐：订单/我的/推客中心都挂载 ec-reco 组件
  for (const page of ['pages/orders/orders', 'pages/mine/mine', 'pages/promoter/promoter']) {
    const w = fs.readFileSync(path.join(MINI, page + '.wxml'), 'utf8');
    const j = JSON.parse(fs.readFileSync(path.join(MINI, page + '.json'), 'utf8'));
    assert.ok(w.includes('<ec-reco'), `${page} 缺少底部电商推荐`);
    assert.ok(j.usingComponents && j.usingComponents['ec-reco'] === '/components/ec-reco/ec-reco', `${page}.json 未注册 ec-reco`);
  }
  for (const f of ['ec-reco.js', 'ec-reco.json', 'ec-reco.wxml', 'ec-reco.wxss']) {
    assert.ok(fs.existsSync(path.join(MINI, 'components', 'ec-reco', f)), `缺少组件文件 ${f}`);
  }
  // 我的页面菜单精简：不显示 我的金豆/推客中心/推广订单/邀请码绑定/商品转链，保留邀请好友与必要设置项
  const mineWxml = fs.readFileSync(path.join(MINI, 'pages/mine/mine.wxml'), 'utf8');
  for (const gone of ['<b>我的金豆</b>', '<b>推客中心</b>', '<b>推广订单</b>', '<b>邀请码绑定</b>', '<b>商品转链</b>']) {
    assert.ok(!mineWxml.includes(gone), `我的页面菜单不应包含 ${gone}`);
  }
  assert.ok(mineWxml.includes('>邀请好友<') && mineWxml.includes('>我的订单<') && mineWxml.includes('>设置<') && mineWxml.includes('svc-grid'));
  // 底部电商推荐排序：点击过品类优先 > 日用品高佣 > 零食/居家生活 > 其他
  const ecReco = require(path.join(MINI, 'utils', 'ecReco.js'));
  const ranked = ecReco.rankEc([
    { id: 'snack', scene: 'ec', platform: '京东', category: '休闲食品', estimateBeans: 50 },
    { id: 'dailyHigh', scene: 'ec', platform: '京东', category: '家庭清洁/纸品', estimateBeans: 100 },
    { id: 'dailyLow', scene: 'ec', platform: '京东', category: '个人护理', estimateBeans: 10 },
    { id: 'clicked', scene: 'ec', platform: '京东', category: '美妆', estimateBeans: 5 },
    { id: 'other', scene: 'ec', platform: '京东', category: '数码', estimateBeans: 999 },
    { id: 'home', scene: 'ec', platform: '京东', category: '家居', estimateBeans: 40 }
  ], [{ category: '美妆', platform: '京东', ts: Date.now(), count: 1 }], '京东');
  assert.deepEqual(ranked.map(x => x.id), ['clicked', 'dailyHigh', 'dailyLow', 'snack', 'home', 'other']);
  // 底部推荐品类归类：日化/口腔/洗衣/纸品 → 零食 → 居家 → 衣服鞋子 → 其他
  assert.equal(ecReco.classifyCat({ category: '个人护理', title: '益生菌牙膏' }), 'daily');
  assert.equal(ecReco.classifyCat({ category: '家庭清洁/纸品', title: '洗衣液' }), 'daily');
  assert.equal(ecReco.classifyCat({ category: '休闲食品', title: '每日坚果' }), 'snack');
  assert.equal(ecReco.classifyCat({ category: '家居', title: '收纳箱' }), 'home');
  assert.equal(ecReco.classifyCat({ category: '服饰内衣', title: '纯棉T恤' }), 'apparel');
  assert.equal(ecReco.classifyCat({ category: '鞋靴', title: '运动鞋' }), 'apparel');
  assert.equal(ecReco.classifyCat({ category: '数码', title: '蓝牙耳机' }), 'other');
  // 商品详情页：隐藏券可领（保留领券链接 + 领券按钮 + 淘宝券后兜底）
  const prodJs = fs.readFileSync(path.join(MINI, 'pages', 'product', 'product.js'), 'utf8');
  const prodWxml = fs.readFileSync(path.join(MINI, 'pages', 'product', 'product.wxml'), 'utf8');
  assert.ok(prodJs.includes('claimCoupon') && prodJs.includes('claimable') && /couponClaimable/.test(prodJs));
  assert.ok(/claimable:\s*!!link/.test(prodJs) && /https?:\\\/\\\//.test(prodJs));
  assert.ok(prodWxml.includes('bindtap="claimCoupon"') && prodWxml.includes('pd-coupon-fallback'));
  assert.equal(typeof catalog.beansNum, 'function', '商品详情页依赖的金豆数值工具需导出');
  // 领券后状态与使用闭环：已领券显示「去使用」，不再重复领；记录写入我的领券且可去使用
  assert.ok(prodJs.includes('API.claimCoupon') && prodJs.includes('loadClaimedCoupons') && prodJs.includes('persistClaimedCoupon'));
  assert.ok(prodJs.includes('tryJumpForCoupon') && prodJs.includes('navigateToMiniProgram'), '领券后优先转跳小程序，不默认走浏览器');
  assert.ok(prodJs.includes('cp.claimed') && prodJs.includes("claimed: !!link"));
  assert.ok(prodWxml.includes("item.claimed ? '去使用' : '领券'") && prodWxml.includes('已领取'));
  const subJs = fs.readFileSync(path.join(MINI, 'pages', 'sub', 'sub.js'), 'utf8');
  const subWxml = fs.readFileSync(path.join(MINI, 'pages', 'sub', 'sub.wxml'), 'utf8');
  assert.ok(subJs.includes('useClaim') && subJs.includes('_claimsRaw') && subJs.includes('subText'));
  assert.ok(subWxml.includes('catchtap="useClaim"') && subWxml.includes('去使用'));
  assert.ok(!subWxml.includes('attributionLabel'), '我的领券不展示内部归因字段');
  const apiJs = fs.readFileSync(path.join(MINI, 'utils', 'api.js'), 'utf8');
  assert.ok(apiJs.includes("'/coupon-claim'") && apiJs.includes("'productId', 'activityId'"));
  // 外卖横幅按外卖平台选择活动（美团优先、京东降权），不再默认跳京东券
  const sceneJs3 = fs.readFileSync(path.join(MINI, 'pages', 'scene', 'scene.js'), 'utf8');
  const sceneWxml3 = fs.readFileSync(path.join(MINI, 'pages', 'scene', 'scene.wxml'), 'utf8');
  assert.ok(sceneJs3.includes('wmScore') && sceneJs3.includes("wmIsMeituan ? '美团外卖'"));
  assert.ok(sceneWxml3.includes('wmBannerTag') && sceneWxml3.includes('wmBannerTitle'));
  assert.ok(sceneJs3.includes('wmActScore') && /美团/.test(sceneJs3));
  // 价格底线：电商隐藏券/查券找券/首页均过滤高于官网价（同价无返现也不展示）
  const catSrc = fs.readFileSync(path.join(MINI, 'utils', 'catalog.js'), 'utf8');
  assert.ok(/byScene\('ec'\)\.forEach\(p => \{\s*if \(p\.platform !== platform\) return;\s*\/\/[^\n]*\n\s*if \(!isFairPrice\(p\)\) return;/.test(catSrc));
  assert.ok(/filterPt[\s\S]*?if \(!catalog\.isFairPrice\(p\)\) return false;/.test(sceneJs3));
  // 底部推荐无限刷新 + 每页不同 + 电商隐藏券新交互契约
  assert.equal(typeof ecReco.recommendPage, 'function');
  const ecRecoJs = fs.readFileSync(path.join(MINI, 'components', 'ec-reco', 'ec-reco.js'), 'utf8');
  const ecRecoWxml = fs.readFileSync(path.join(MINI, 'components', 'ec-reco', 'ec-reco.wxml'), 'utf8');
  assert.ok(ecRecoJs.includes('pageKey') && ecRecoJs.includes('loadMore') && ecRecoJs.includes('recommendPage'));
  assert.ok(ecRecoWxml.includes('上拉加载更多好物') && !ecRecoWxml.includes('已经到底'));
  for (const [page, host] of [['orders', 'orders'], ['mine', 'mine'], ['promoter', 'promoter']]) {
    const w = fs.readFileSync(path.join(MINI, `pages/${page}/${page}.wxml`), 'utf8');
    const j = fs.readFileSync(path.join(MINI, `pages/${page}/${page}.js`), 'utf8');
    assert.ok(w.includes(`id="ecReco" page-key="${page}"`), `${page} 未传入推荐页标识`);
    assert.ok(j.includes('onReachBottom') && j.includes("selectComponent('#ecReco')"), `${page} 未触底加载推荐`);
  }
  // 搜索页：未搜索展示美团本地生活团购，搜索后隐藏热词 + 筛选排序一行 + 全部结果后接“猜你喜欢”
  const searchJs = fs.readFileSync(path.join(MINI, 'pages', 'search', 'search.js'), 'utf8');
  assert.ok(searchWxml.includes('wx:if="{{!searched}}"') && searchWxml.includes('idleList'), '未搜索时应展示美团本地生活团购');
  assert.ok(searchWxml.includes('class="filter-row"') && searchWxml.includes('onPlatformPick') && searchWxml.includes('onPricePick') && searchWxml.includes('onSortPick'), '搜索后应有筛选条件与排序一行');
  assert.ok(searchWxml.includes('id="reco" page-key="search"') && searchWxml.includes('seed="{{recoSeed}}"'), '全部结果展示后应挂载“猜你喜欢”');
  assert.ok(searchJs.includes('buildIdle') && searchJs.includes('loadMoreIdle') && searchJs.includes('applyFilters') && searchJs.includes('recoSeed'));
  assert.equal(typeof ecReco.recommendSearchPage, 'function');
  assert.equal(typeof ecReco.buildSearchStream, 'function');
  assert.ok(ecRecoJs.includes('recommendSearchPage') && ecRecoJs.includes('seed'));
  // 我的页面服务菜单为方块网格
  assert.ok(mineWxml.includes('svc-grid') && mineWxml.includes('svc-item') && mineWxml.includes('设置'));
  // 电商隐藏券：京东/淘宝/抖音三选项 + 品类 + 搜索 + 销量高佣金高排序
  assert.equal(catalog.soldNumber('热销2k+'), 2000);
  assert.equal(catalog.soldNumber('已售1.2万'), 12000);
  assert.equal(catalog.soldNumber('1000+'), 1000);
  assert.equal(typeof catalog.ecCategories, 'function');
  const sceneJs2 = fs.readFileSync(path.join(MINI, 'pages', 'scene', 'scene.js'), 'utf8');
  const sceneWxml2 = fs.readFileSync(path.join(MINI, 'pages', 'scene', 'scene.wxml'), 'utf8');
  assert.ok(sceneJs2.includes('resolvePlatformTabs') && sceneJs2.includes('ecCategories'), '电商平台选项应随中台配置动态解析');
  assert.ok(sceneWxml2.includes('ec-plat-tabs') && sceneWxml2.includes('platformTabs') && sceneWxml2.includes('ec-cat-scroll'), '电商平台 Tab 应渲染中台下发的平台选项');
  // 消费心理学价格区间排序：先接受区间，再区间内高佣金，超出区间的高价高佣后置
  assert.deepEqual(catalog.priceBandFor({ scene: 'ec', category: '休闲食品' }), [9.9, 39.9]);
  assert.equal(catalog.priceAcceptance({ scene: 'ec', category: '休闲食品', price: 19.9 }), 3);
  assert.equal(catalog.priceAcceptance({ scene: 'ec', category: '休闲食品', price: 199 }), 0);
  assert.equal(catalog.priceAcceptance({ scene: 'waimai', price: 22 }), 3);
  assert.equal(catalog.priceAcceptance({ scene: 'waimai', price: 68 }), 0);
  const valued = catalog.rankByValue([
    { id: 'dailyInBand', scene: 'ec', category: '家庭清洁/纸品', price: 29.9, estimateBeans: 60 },
    { id: 'expensiveHigh', scene: 'ec', category: '家庭清洁/纸品', price: 299, estimateBeans: 500 },
    { id: 'snackInBand', scene: 'ec', category: '休闲食品', price: 19.9, estimateBeans: 40 },
    { id: 'dailyCheap', scene: 'ec', category: '家庭清洁/纸品', price: 9.9, estimateBeans: 5 },
    { id: 'overpricedLow', scene: 'ec', category: '休闲食品', price: 49, estimateBeans: 10 }
  ]);
  assert.deepEqual(valued.map(x => x.id), ['dailyInBand', 'snackInBand', 'dailyCheap', 'overpricedLow', 'expensiveHigh']);
  // 外卖页展示全部外卖领券活动（不再隐藏）
  assert.ok(!/acts\.length && key !== 'travel' && key !== 'waimai'/.test(sceneWxml3), '外卖应展示领券活动');
  assert.ok(sceneJs3.includes("key === 'waimai'") === false || !sceneJs3.includes("key === 'waimai' || key === 'travel' || key === 'movie'"), '外卖活动不应被过滤');
  assert.ok(sceneWxml3.includes('外卖红包') && !sceneWxml3.includes('天天神券'), '外卖横幅文案应为真实可领的外卖红包');
  // 正式环境启动脚本不得引用已删除的 H5 目录
  assert.ok(!fs.existsSync(path.join(ROOT, 'cps-app')), 'H5 目录 cps-app 应已删除');
});

test('小程序参数白名单与路由规范化', () => {
  const h5 = require(path.join(MINI, 'utils', 'h5.js'));
  // 防止 javascript: / ../ 等非法路由进入原生页面
  assert.equal(h5.safeRoute('../../evil'), 'home');
  assert.equal(h5.safeRoute('product/p1'), 'product/p1');
  assert.equal(h5.safeToken('javascript:alert(1)'), '');
  assert.equal(h5.safeToken('a1b2c3'), 'a1b2c3');
  assert.equal(h5.safeToken('../etc'), '');
  // 跳转目标小程序白名单 + 路径安全校验（防任意 AppID / 目录穿越 / 编码绕过）
  const config = require(path.join(MINI, 'config.js'));
  assert.equal(config.isAllowedTargetAppId('wxde8ac0a21135c07d'), true);
  assert.equal(config.isAllowedTargetAppId('wx0000000000000000'), false);
  assert.equal(config.isAllowedTargetAppId('not-an-appid'), false);
  assert.equal(config.isSafeMiniPath('pages/index/index?a=1'), true);
  assert.equal(config.isSafeMiniPath('../evil'), false);
  assert.equal(config.isSafeMiniPath('pages/..%2fevil'), false);
  assert.equal(config.isSafeMiniPath('pages/a\\b'), false);
  assert.equal(config.isSafeMiniPath('pages/a b'), false);
});

test('小程序分享路由与服务端契约完整，H5 路由已移除', () => {
  const promoters = fs.readFileSync(path.join(ROOT, 'cps-server', 'src', 'services', 'promoters.js'), 'utf8');
  const acts = fs.readFileSync(path.join(ROOT, 'cps-server', 'src', 'services', 'activityLinks.js'), 'utf8');
  assert.ok(promoters.includes('miniPath: `/pages/product/product?'));
  assert.ok(promoters.includes('miniPath: `/pages/team-join/team-join?'));
  assert.ok(acts.includes('miniPath: `/pages/activity/activity?'));
  // 小程序端不再引用 H5 哈希路由
  const miniFiles = [];
  (function walk(dir) {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      const st = fs.statSync(full);
      if (st.isDirectory()) walk(full);
      else if (name.endsWith('.js') || name.endsWith('.wxml')) miniFiles.push(full);
    }
  })(MINI);
  for (const f of miniFiles) {
    const src = fs.readFileSync(f, 'utf8');
    assert.ok(!src.includes('cps_wxcode_v1'), `${path.basename(f)} 仍包含已下线的 H5 会话逻辑`);
  }
  assert.ok(fs.existsSync(path.join(MINI, 'utils', 'location.js')), '小程序缺少定位模块');
  const loc = fs.readFileSync(path.join(MINI, 'utils', 'location.js'), 'utf8');
  // 定位不申请微信位置权限：location.js 封装服务端高德地址解析，并保留 IP 城市与手动兜底
  assert.ok(!/wx\.getLocation\s*\(/.test(loc), 'location.js 不应再调用微信 getLocation');
  assert.ok(!loc.includes('wx.getFuzzyLocation'), 'location.js 不应再调用微信模糊定位');
  assert.ok(loc.includes('resolveAddress') && loc.includes('API.resolveAddress'), 'location.js 应封装服务端高德地址解析');
  assert.ok(loc.includes('locateByIp') && loc.includes('setManual') && loc.includes('RADIUS_BY_ACCURACY'));
  const api = fs.readFileSync(path.join(MINI, 'utils', 'api.js'), 'utf8');
  assert.ok(api.includes('/api/locations/reverse'));
  assert.ok(api.includes('/api/locations/resolve') && api.includes('API.resolveAddress'));
  assert.ok(api.includes('/api/locations/search') && api.includes('/api/locations/streets'));
  assert.ok(api.includes('locQuery') && api.includes('city='));
  // 定位页结构：省市区三滚轮 → 手动填写详细地址 → 高德解析坐标 → 保存；不再有微信定位/选点
  const cityJs = fs.readFileSync(path.join(MINI, 'pages', 'city', 'city.js'), 'utf8');
  assert.ok(cityJs.includes('bindPickerChange') && cityJs.includes('saveLocation') && cityJs.includes('location.resolveAddress'),
    '定位页应为三滚轮 + 详细地址解析 + 保存');
  assert.ok(cityJs.includes("accuracy: resolved.accuracy || 'poi'"), '地址解析成功后按精确位置保存');
  assert.ok(!cityJs.includes('wx.getLocation') && !cityJs.includes('API.searchPlaces') && !cityJs.includes('chooseWechatLocation'),
    '定位页不再使用微信定位、搜索候选或微信选点');
});

test('用户端不展示平台佣金比例 / 基数，前端不内置佣金比例常量', () => {
  const forbidden = [
    /平台佣金的?\s*\d{1,2}%/,
    /\d{1,2}%\s*[*×]?\s*C\b/,
    /未加团\s*Lv1-Lv3\s*20%\/25%\/30%/,
    /加团\s*25%\/30%\/35%/,
    /管理奖\s*10%/,
    /封顶[:：]?\s*(普通|团内)?\s*65%/,
    /const\s+RATES\s*=/,
    /const\s+LEADER_RATE\s*=/
  ];
  const miniFiles = [];
  (function walk(dir) {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      const st = fs.statSync(full);
      if (st.isDirectory()) walk(full);
      else if (name.endsWith('.js')) miniFiles.push(full);
    }
  })(MINI);
  for (const f of miniFiles) {
    const src = fs.readFileSync(f, 'utf8');
    for (const re of forbidden) assert.ok(!re.test(src), `${path.relative(MINI, f)} 仍包含佣金比例/内部口径: ${re}`);
  }
  const catalog = fs.readFileSync(path.join(ROOT, 'cps-server', 'src', 'services', 'catalog.js'), 'utf8');
  assert.ok(catalog.includes('shareEstimateBeans'));
  const promoters = fs.readFileSync(path.join(ROOT, 'cps-server', 'src', 'services', 'promoters.js'), 'utf8');
  assert.ok(!/teamIncomeYuan/.test(promoters), '团长中心不应返回平台佣金总额');
  assert.ok(!/income30dYuan/.test(promoters), '团长入驻进度不应返回平台佣金总额');
  const userRoute = fs.readFileSync(path.join(ROOT, 'cps-server', 'src', 'routes', 'user.js'), 'utf8');
  assert.ok(!/返现金额与比例不同/.test(userRoute));
});
