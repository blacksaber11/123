'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const MINI = path.join(ROOT, 'cps-miniprogram');
const H5 = path.join(ROOT, 'cps-app');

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
  for (const page of app.pages) {
    const js = fs.readFileSync(path.join(MINI, page + '.js'), 'utf8');
    const wxml = fs.readFileSync(path.join(MINI, page + '.wxml'), 'utf8');
    assert.ok(!/createWebviewPage/.test(js), `${page}.js 仍使用 web-view 承载页`);
    assert.ok(!/<web-view/i.test(wxml), `${page}.wxml 仍包含 web-view`);
  }
  assert.ok(!fs.existsSync(path.join(MINI, 'utils', 'page.js')), 'web-view 承载工具 utils/page.js 应已移除');
  const catalog = require(path.join(MINI, 'utils', 'catalog.js'));
  assert.equal(catalog.SCENES.length, 12);
  assert.equal(catalog.isTaobaoPlatform('淘宝'), true);
  assert.equal(catalog.isTaobaoPlatform('淘宝闪购', 'jutuike'), false);
  assert.equal(catalog.platformEntry('淘宝'), '');
  assert.equal(catalog.platformEntry('美团外卖'), 'https://m.meituan.com/');
  assert.equal(catalog.actionInfo({ platform: '淘宝', linkCapability: 'copy_code' }, '淘宝').type, 'copy_code');
});

test('小程序参数白名单与 H5 路由规范化', () => {
  const h5 = require(path.join(MINI, 'utils', 'h5.js'));
  // 防止 javascript: / ../ 等非法路由进入 web-view 或原生页面
  assert.equal(h5.safeRoute('../../evil'), 'home');
  assert.equal(h5.safeRoute('product/p1'), 'product/p1');
  assert.equal(h5.safeToken('javascript:alert(1)'), '');
  assert.equal(h5.safeToken('a1b2c3'), 'a1b2c3');
  assert.equal(h5.safeToken('../etc'), '');
});

test('H5 分享链接路由与小程序路由不再混用', () => {
  const promoters = fs.readFileSync(path.join(ROOT, 'cps-server', 'src', 'services', 'promoters.js'), 'utf8');
  const acts = fs.readFileSync(path.join(ROOT, 'cps-server', 'src', 'services', 'activityLinks.js'), 'utf8');
  assert.ok(promoters.includes('linkPath: `/product/'));
  assert.ok(promoters.includes('miniPath: `/pages/product/product?'));
  assert.ok(promoters.includes('sharePath: `/join-confirm/'));
  assert.ok(promoters.includes('miniPath: `/pages/team-join/team-join?'));
  assert.ok(acts.includes('sharePath: `/activity/'));
  assert.ok(acts.includes('miniPath: `/pages/activity/activity?'));
  // H5 不应再把 /pages/... 路径拼到 location.hash
  const appFiles = ['pages-shop.js', 'pages-promoter.js', 'pages-mine.js', 'core.js', 'api.js'];
  for (const f of appFiles) {
    const src = fs.readFileSync(path.join(H5, f), 'utf8');
    assert.ok(!src.includes("'#' + '/pages/"), `${f} 仍把小程序页面路径当作 H5 哈希路由`);
  }
  // H5 必须支持活动详情页路由与哈希查询参数解析
  const shop = fs.readFileSync(path.join(H5, 'pages-shop.js'), 'utf8');
  assert.ok(shop.includes("A.registerPage('activity'"));
  const core = fs.readFileSync(path.join(H5, 'core.js'), 'utf8');
  assert.ok(core.includes('App.hashQuery = function'));
  const api = fs.readFileSync(path.join(H5, 'api.js'), 'utf8');
  assert.ok(api.includes('cps_wxcode_v1'));
  assert.ok(api.includes('isAllowedBase'));
});

test('用户端不展示平台佣金比例 / 基数，前端不内置佣金比例常量', () => {
  const appFiles = ['pages-promoter.js', 'pages-mine.js', 'pages-shop.js', 'pages-order.js', 'core.js', 'data.js'];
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
  for (const f of appFiles) {
    const src = fs.readFileSync(path.join(H5, f), 'utf8');
    for (const re of forbidden) assert.ok(!re.test(src), `${f} 仍包含佣金比例/内部口径: ${re}`);
  }
  const catalog = fs.readFileSync(path.join(ROOT, 'cps-server', 'src', 'services', 'catalog.js'), 'utf8');
  assert.ok(catalog.includes('shareEstimateBeans'));
  const promoters = fs.readFileSync(path.join(ROOT, 'cps-server', 'src', 'services', 'promoters.js'), 'utf8');
  assert.ok(!/teamIncomeYuan/.test(promoters), '团长中心不应返回平台佣金总额');
  assert.ok(!/income30dYuan/.test(promoters), '团长入驻进度不应返回平台佣金总额');
  const userRoute = fs.readFileSync(path.join(ROOT, 'cps-server', 'src', 'routes', 'user.js'), 'utf8');
  assert.ok(!/返现金额与比例不同/.test(userRoute));
});
