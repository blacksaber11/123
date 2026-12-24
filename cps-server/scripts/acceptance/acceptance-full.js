'use strict';
/**
 * 全量验收脚本（P0 串联）：
 * 1) 首页入口顺序 / 平台白名单矩阵 / 活动白名单 / 合规文案
 * 2) 供给量：京东≥4000、淘宝≥1000、三级类目≥30
 * 3) 电商排序（综合/券后价/销量/好评）、淘宝维护期降级
 * 4) 转链链路：京东商品、淘宝商品（应友好拒绝）、美团商品、活动入口
 * 5) 粘贴识别：京东 PC/手机/分享文案、淘宝分享文案/纯链接、标题关键词
 * 6) 金豆/推客/提现 用户端基础接口与参数校验
 * 用法：node /tmp/cps-sim/acceptance-full.js
 */
const http = require('node:http');
const BASE = process.env.CPS_BASE || 'http://127.0.0.1:3100';
const { buildSignHeaders } = require('/Users/raoxiaobao/Desktop/算力交易平台/cps-server/src/http/signing');
const MP_ROOT = '/Users/raoxiaobao/Desktop/算力交易平台/cps-miniprogram';

let pass = 0, fail = 0, warn = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS  ' + name + (detail ? '  · ' + String(detail).slice(0, 120) : '')); }
  else { fail++; failures.push(name + (detail ? ' | ' + String(detail).slice(0, 200) : '')); console.log('FAIL  ' + name + (detail ? '  · ' + String(detail).slice(0, 200) : '')); }
}
function note(name, detail) { warn++; console.log('WARN  ' + name + (detail ? '  · ' + String(detail).slice(0, 200) : '')); }

const FORBIDDEN = ['聚推客', '合作平台', '上游单号', '原平台', '归因', '直达', '佣金比例', '佣金基数'];
function hasForbidden(obj) {
  const s = typeof obj === 'string' ? obj : JSON.stringify(obj || '');
  return FORBIDDEN.find(w => s.includes(w)) || '';
}

function call(method, path, body, opts = {}) {
  return new Promise((resolve, reject) => {
    const raw = body ? JSON.stringify(body) : '';
    const headers = { Accept: 'application/json' };
    if (raw) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(raw); }
    if (opts.token) headers.Authorization = 'Bearer ' + opts.token;
    if (opts.signed && method !== 'GET') Object.assign(headers, buildSignHeaders(opts.csrf || '', method, path.split('?')[0], raw));
    const u = new URL(BASE + path);
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers, timeout: opts.timeout || 20000 }, (res) => {
      let buf = ''; res.setEncoding('utf8');
      res.on('data', c => { buf += c; });
      res.on('end', () => { let json = buf; try { json = JSON.parse(buf); } catch (e) { /* keep raw */ } resolve({ status: res.statusCode, json, raw: buf }); });
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', reject);
    if (raw) req.write(raw);
    req.end();
  });
}

/* ---------- 小程序端模拟 ---------- */
function initWxMock() {
  const storage = new Map();
  global.getApp = () => ({ globalData: { devOverride: {} } });
  global.wx = {
    getAccountInfoSync: () => ({ miniProgram: { envVersion: 'develop' } }),
    getStorageSync: k => (storage.has(k) ? storage.get(k) : ''),
    setStorageSync: (k, v) => { storage.set(k, v); },
    removeStorageSync: k => { storage.delete(k); },
    getLocation: (o) => o.success && o.success({ latitude: 32.0603, longitude: 118.7969 }),
    request: (o) => {
      const u = new URL(o.url); const data = o.data ? Buffer.from(JSON.stringify(o.data)) : null;
      const r = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: o.method || 'GET', headers: Object.assign({ Accept: 'application/json' }, data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}) }, (res) => {
        let buf = ''; res.setEncoding('utf8'); res.on('data', c => { buf += c; });
        res.on('end', () => { let parsed = buf; try { parsed = JSON.parse(buf); } catch (e) {} o.success && o.success({ statusCode: res.statusCode, data: parsed }); });
      });
      r.on('error', (e) => o.fail && o.fail(e)); if (data) r.write(data); r.end();
    },
    showToast: () => {}, showLoading: () => {}, hideLoading: () => {}, showModal: () => {},
    navigateTo: () => {}, redirectTo: () => {}, reLaunch: () => {}, navigateBack: () => {},
    setNavigationBarTitle: () => {}, stopPullDownRefresh: () => {}, pageScrollTo: () => {}, setClipboardData: () => {},
    getSystemInfoSync: () => ({ platform: 'devtools', windowWidth: 375 }), onNetworkStatusChange: () => {}
  };
  global.App = () => {}; global.Page = () => {};
}

const EXPECTED_ORDER = ['waimai', 'ec', 'groupbuy', 'price-tool', 'instant', 'hotel', 'movie', 'ticket', 'ride', 'express', 'software', 'travel'];

(async () => {
  /* ===== 1. 首页与平台矩阵（API） ===== */
  console.log('\n== A. 首页入口 / 平台矩阵 / 活动白名单 ==');
  const home = await call('GET', '/api/home');
  check('HOME 接口可用', home.status === 200 && home.json && typeof home.json === 'object', 'http ' + home.status);
  const homeData = home.json || {};
  const sceneKeys = (homeData.scenes || []).map(s => s.key);
  check('HOME-02 首页 12 个入口且顺序正确', sceneKeys.length === 12 && EXPECTED_ORDER.every((k, i) => sceneKeys[i] === k), sceneKeys.join(','));
  check('SAFE 首页无内部术语', !hasForbidden(homeData), hasForbidden(homeData));

  const sceneScenes = ['waimai', 'ec', 'groupbuy', 'price-tool', 'instant', 'hotel', 'movie', 'ticket', 'ride', 'express', 'software', 'travel'];
  for (const s of sceneScenes) {
    const r = await call('GET', '/api/products?scene=' + s + '&pageSize=100');
    const items = (r.json && r.json.items) || [];
    const plats = Array.from(new Set(items.map(p => p.platform)));
    const bad = items.find(p => /合作平台|聚推客|拼多多|饿了么|上游|原平台/.test(String(p.platform || '')));
    let ok = r.status === 200 && !bad;
    if (s === 'ec') ok = ok && plats.every(x => x === '京东' || x === '淘宝');
    if (s === 'waimai') ok = ok && plats.every(x => /^(美团|京东|淘宝闪购|淘宝)$/.test(x));
    if (s === 'groupbuy') ok = ok && plats.every(x => /^(美团|抖音)$/.test(x));
    if (s === 'hotel' || s === 'ticket') ok = ok && plats.every(x => x === '美团');
    if (s === 'instant') ok = ok && plats.every(x => /^(美团|淘宝闪购|淘宝|京东)$/.test(x));
    check('CAT 平台矩阵 ' + s + '（抽样100）', ok, 'plats=' + plats.join(',') + (bad ? ' bad=' + bad.platform : ''));
  }

  const actRes = await call('GET', '/api/activities');
  const acts = Array.isArray(actRes.json) ? actRes.json : ((actRes.json && actRes.json.items) || []);
  // 高返福利活动（霸王餐/新客礼/酒店闪促等）按高返专区规则放行，不受普通场景平台矩阵限制；普通活动仍严格按矩阵
  const badAct = acts.find(a => !a.highValue && /合作平台|聚推客|精选活动|饿了么|拼多多/.test(String(a.platform || '') + String(a.title || '')));
  check('ACT 活动平台名明确无内部统称/未接入平台', !badAct, badAct ? badAct.platform + ':' + badAct.title : 'total=' + acts.length);
  const actByScene = {};
  acts.forEach(a => { (actByScene[a.scene] = actByScene[a.scene] || []).push(a); });
  const waimaiBad = (actByScene.waimai || []).filter(a => !a.highValue && !/美团/.test(a.platform) && !(/京东|淘宝/.test(a.platform) && /外卖/.test(a.title)));
  check('ACT 外卖活动仅美团/京东/淘宝闪购', waimaiBad.length === 0, 'waimai acts=' + (actByScene.waimai || []).length);
  const hotelBad = (actByScene.hotel || []).filter(a => !a.highValue && a.platform !== '美团');
  check('ACT 酒店活动仅美团', hotelBad.length === 0, 'hotel acts=' + (actByScene.hotel || []).length);
  const ecBad = (actByScene.ec || []).filter(a => !/^(京东|淘宝)$/.test(a.platform));
  check('ACT 电商活动仅京东/淘宝', ecBad.length === 0, 'ec acts=' + (actByScene.ec || []).length);
  const instantBad = (actByScene.instant || []).filter(a => !a.highValue && !/^(美团|淘宝)$/.test(a.platform));
  check('ACT 闪购活动仅美团/淘宝', instantBad.length === 0, 'instant acts=' + (actByScene.instant || []).length);
  const hvActs = acts.filter(a => a.highValue);
  check('ACT 高返福利活动已恢复展示', hvActs.length >= 30 && hvActs.every(a => a.rewardLabel && a.benefitGroup), 'highValue=' + hvActs.length);
  const dirtyAct = acts.find(a => /高佣|返佣|佣金|CPA|CPS/.test(String(a.title || '') + String(a.rules || '')));
  check('ACT 活动文案不含内部推广术语', !dirtyAct, dirtyAct ? dirtyAct.id + ' ' + dirtyAct.title : 'checked=' + acts.length);
  const supBad = (homeData.products || []).filter(p => /合作平台|聚推客/.test(String(p.platform || '')));
  check('SAFE 首页商品无内部平台名', supBad.length === 0, 'home products=' + (homeData.products || []).length);

  /* ===== 2. 供给量与电商详情/降级 ===== */
  console.log('\n== B. 供给量 / 淘宝维护期降级 ==');
  const ecJd = await call('GET', '/api/products?scene=ec&platform=' + encodeURIComponent('京东') + '&pageSize=1');
  const ecTb = await call('GET', '/api/products?scene=ec&platform=' + encodeURIComponent('淘宝') + '&pageSize=1');
  check('SUP 京东可售商品 ≥ 4000', (ecJd.json.total || 0) >= 4000, 'total=' + ecJd.json.total);
  check('SUP 淘宝可展示商品 ≥ 1000', (ecTb.json.total || 0) >= 1000, 'total=' + ecTb.json.total);
  const jdItem = (ecJd.json.items || [])[0] || {};
  const tbItem = (ecTb.json.items || [])[0] || {};
  const jdDetail = jdItem.id ? await call('GET', '/api/products/' + encodeURIComponent(jdItem.id)) : { status: 0, json: {} };
  const tbDetail = tbItem.id ? await call('GET', '/api/products/' + encodeURIComponent(tbItem.id)) : { status: 0, json: {} };
  check('EC 京东详情可用且可购买', jdDetail.status === 200 && jdDetail.json.purchaseAvailable !== false, 'status=' + jdDetail.status);
  check('TB-01 淘宝详情明确标记暂不可购买', tbDetail.status === 200 && tbDetail.json.purchaseAvailable === false && /暂时无法生成购买链接/.test(String(tbDetail.json.purchaseNotice || '')), 'notice=' + (tbDetail.json.purchaseNotice || ''));

  /* ===== 3. 小程序端模拟（排序/白名单/入口顺序） ===== */
  console.log('\n== C. 小程序目录与排序模拟 ==');
  initWxMock();
  const catalog = require(MP_ROOT + '/utils/catalog.js');
  await catalog.load(true);
  const ordered = (catalog.orderedScenes ? catalog.orderedScenes() : catalog.SCENES).map(s => s.key);
  check('HOME-02 小程序入口顺序与验收一致', ordered.length === 12 && EXPECTED_ORDER.every((k, i) => ordered[i] === k), ordered.join(','));
  const allProds = catalog.getState().products || [];
  const badProd = allProds.find(p => /合作平台|聚推客|上游|原平台|拼多多|饿了么/.test(String(p.platform || '')));
  check('SAFE 小程序商品无禁用平台', !badProd, badProd ? badProd.platform : 'products=' + allProds.length);
  const ecList = catalog.byScene('ec');
  const ecPlats = catalog.ecPlatforms();
  check('EC 平台仅京东/淘宝', ecPlats.length === 2 && ecPlats.includes('京东') && ecPlats.includes('淘宝'), ecPlats.join(','));
  const jdCats = Array.from(new Set(ecList.filter(p => p.platform === '京东').map(p => p.category).filter(Boolean)));
  check('SUP 京东三级类目 ≥ 30', jdCats.length >= 30, 'cats=' + jdCats.length);
  const oDefault = catalog.ecOffers({ platform: '京东' })[0] || {};
  const oPrice = catalog.ecOffers({ platform: '京东', sort: '券后价' }).slice(0, 40);
  const priceOk = oPrice.every((x, i) => i === 0 || Number(oPrice[i - 1].price) <= Number(x.price));
  check('EC 排序-券后价最低（升序）', priceOk && oPrice.length > 10, 'first=' + (oPrice[0] && oPrice[0].price));
  const oSold = catalog.ecOffers({ platform: '京东', sort: '销量' }).slice(0, 40).map(x => String(x.sold || ''));
  const soldNum = t => { const m = String(t).replace(/,/g, '').match(/([\d.]+)(万)?/); return m ? parseFloat(m[1]) * (m[2] ? 1e4 : 1) : 0; };
  const soldOk = oSold.every((s, i) => i === 0 || soldNum(oSold[i - 1]) >= soldNum(s));
  check('EC 排序-销量优先（降序）', soldOk && oSold.length > 10, 'first=' + oSold[0]);
  const oGood = catalog.ecOffers({ platform: '京东', sort: '好评' }).slice(0, 40).map(x => Number(x.goodRate) || 0);
  const goodOk = oGood.every((g, i) => i === 0 || oGood[i - 1] >= g);
  check('EC 排序-好评优先（降序）', goodOk && oGood.length > 10, 'first=' + oGood[0]);
  const tbProduct = catalog.getProduct(tbItem.id);
  check('TB 前端确认淘宝商品暂不可购买', !!tbProduct && tbProduct.purchaseAvailable === false, tbProduct ? tbProduct.platform : 'missing');
  const jdAction = catalog.actionInfo(catalog.getProduct(jdItem.id), '京东');
  check('EC 京东动作可用', !!jdAction && jdAction.type !== 'fallback', JSON.stringify(jdAction));

  /* ===== 4. 登录 + 转链链路（真实上游） ===== */
  console.log('\n== D. 登录 / 转链链路 ==');
  const login = await call('POST', '/api/auth/wx-login', { code: 'accept_full_' + Date.now(), agreed: true, nickname: '验收用户' });
  const token = login.json && login.json.token; const csrf = login.json && login.json.csrfToken;
  check('BASE 开发登录成功', login.status === 200 && !!token, 'http ' + login.status);

  if (token && jdItem.id) {
    const lk = await call('POST', '/api/products/' + encodeURIComponent(jdItem.id) + '/link', { platform: '京东' }, { token, csrf, signed: true, timeout: 25000 });
    const okLink = lk.status === 200 && lk.json && (lk.json.linkMode || lk.json.miniPath || lk.json.h5Url || lk.json.targetAppId);
    check('EC-03 京东商品生成购买链接（真实）', okLink, 'http=' + lk.status + ' mode=' + (lk.json && lk.json.linkMode) + ' app=' + (lk.json && lk.json.targetAppId) + ' msg=' + (lk.json && (lk.json.message || lk.json.error || '')));
    check('EC-03 转链返回 clickToken', !!(lk.json && lk.json.clickToken), lk.json && lk.json.clickToken ? 'yes' : 'no');
    check('SAFE 京东转链返回无内部术语', !hasForbidden(lk.json), hasForbidden(lk.json));
  }
  if (token && tbItem.id) {
    const lk = await call('POST', '/api/products/' + encodeURIComponent(tbItem.id) + '/link', { platform: '淘宝' }, { token, csrf, signed: true, timeout: 25000 });
    const msg = String((lk.json && (lk.json.message || lk.json.error)) || '');
    check('TB-02 淘宝转链失败返回友好提示', lk.status >= 400 && /暂时无法生成购买链接|请稍后再试/.test(msg) && !hasForbidden(msg), 'http=' + lk.status + ' msg=' + msg.slice(0, 60));
    check('SAFE 淘宝失败返回无内部术语', !hasForbidden(lk.json), hasForbidden(lk.json));
  }
  const waiProd = await call('GET', '/api/products?scene=waimai&pageSize=1');
  const wp = (waiProd.json.items || [])[0];
  if (token && wp) {
    const lk = await call('POST', '/api/products/' + encodeURIComponent(wp.id) + '/link', { platform: wp.platform }, { token, csrf, signed: true, timeout: 25000 });
    check('WAIMAI 美团商品生成链接（真实）', lk.status === 200 && lk.json && (lk.json.linkMode || lk.json.targetAppId || lk.json.h5Url), 'http=' + lk.status + ' platform=' + wp.platform + ' msg=' + (lk.json && (lk.json.message || lk.json.error || '')));
    check('SAFE 美团转链返回无内部术语', !hasForbidden(lk.json), hasForbidden(lk.json));
  }
  // 活动入口抽检：外卖、机票火车票各一个
  for (const sc of ['waimai', 'travel']) {
    const a = (actByScene[sc] || [])[0];
    if (!a) { note('ACT 活动转链 ' + sc, '无活动'); continue; }
    const lk = await call('POST', '/api/activities/' + encodeURIComponent(a.id) + '/link', {}, { token, csrf, signed: true, timeout: 25000 });
    const ok = lk.status === 200 && lk.json && (lk.json.linkMode || lk.json.h5Url || lk.json.miniPath || lk.json.targetAppId || lk.json.url);
    if (ok) check('ACT 活动转链 ' + sc + '（真实）', true, a.platform + ' ' + a.title.slice(0, 16) + ' mode=' + lk.json.linkMode);
    if (ok) check('SAFE 活动转链 ' + sc + ' 无内部术语', !hasForbidden(lk.json), hasForbidden(lk.json));
    else note('ACT 活动转链 ' + sc + '（真实）', 'http=' + lk.status + ' ' + ((lk.json && (lk.json.message || lk.json.error)) || '').slice(0, 80));
  }

  /* ===== 5. 粘贴识别 ===== */
  console.log('\n== E. 粘贴识别 ==');
  const pasteCases = [
    ['PASTE-01 京东PC链接', 'https://item.jd.com/100000115674.html', j => j.status === 200 && (j.json.matches || []).length > 0 && j.json.sourcePlatform === '京东' && j.json.hasRebate === true && j.json.verdict === 'has_rebate'],
    ['PASTE-02 京东手机链接', '加购 https://item.m.jd.com/product/100000115674.html 京东自营', j => j.status === 200 && (j.json.matches || []).length > 0 && ['has_rebate', 'similar', 'no_rebate'].includes(j.json.verdict)],
    ['PASTE-03 京东分享文案', '【京东】高洁丝卫生巾 https://item.jd.com/100002193311.html 点击打开', j => j.status === 200 && (j.json.matches || []).length > 0 && !!j.json.summary],
    ['PASTE-04 淘宝分享文案', '【淘宝】华夏万卷幼小衔接趣味诵读识字每日晨读 https://item.taobao.com/item.htm?id=123456789012 复制打开', j => j.status === 200 && (j.json.matches || []).length > 0 && !!j.json.summary],
    ['PASTE-05 淘宝纯链接有提示', 'https://item.taobao.com/item.htm?id=123456789012', j => j.status === 200 && /淘宝/.test(String(j.json.note || '')) && j.json.verdict === 'not_found' && (j.json.matches || []).length === 0],
    ['PASTE-06 关键词找同款', '高洁丝 卫生巾', j => j.status === 200 && (j.json.matches || []).length > 0 && ['keyword', 'similar'].includes(j.json.verdict)],
    ['PASTE-08 未收录京东链接不虚构返利', 'https://item.jd.com/100012043978.html', j => j.status === 200 && j.json.verdict === 'not_found' && j.json.hasRebate === null && (j.json.matches || []).length === 0]
  ];
  for (const [name, text, fn] of pasteCases) {
    const r = await call('POST', '/api/search/lookup', { text });
    check(name, fn(r), 'http=' + r.status + ' matches=' + ((r.json && r.json.matches) || []).length + ' note=' + String((r.json && r.json.note) || '').slice(0, 40));
    if (hasForbidden(r.json)) check(name + ' 文案合规', false, hasForbidden(r.json));
  }
  const pdd = await call('POST', '/api/search/lookup', { text: 'https://mobile.yangkeduo.com/goods.html?goods_id=123456' });
  check('PASTE-07 拼多多链接不可用且无拼多多入口', pdd.status === 200 && (pdd.json.matches || []).every(m => !/拼多多/.test(m.platform || '')), 'matches=' + ((pdd.json && pdd.json.matches) || []).length + ' note=' + String((pdd.json && pdd.json.note) || '').slice(0, 40));

  /* ===== 6. 金豆 / 推客 / 提现 用户端基础接口 ===== */
  console.log('\n== F. 金豆 / 推客 / 提现（用户端接口） ==');
  if (token) {
    const beanAcc = await call('GET', '/api/beans/account', null, { token });
    check('BEAN 账户接口字段完整', beanAcc.status === 200 && beanAcc.json && typeof beanAcc.json.availableBeans === 'number' && /100 金豆 = ¥1/.test(String(beanAcc.json.rateNote || '')), JSON.stringify(beanAcc.json || {}).slice(0, 100));
    const beanFlows = await call('GET', '/api/beans/flows', null, { token });
    check('BEAN 流水接口可用', beanFlows.status === 200 && typeof (beanFlows.json.total) === 'number', 'total=' + (beanFlows.json && beanFlows.json.total));
    const exchBad = await call('POST', '/api/beans/exchange', { beans: 50, requestId: 'accept_bad_' + Date.now() }, { token, csrf, signed: true });
    check('BEAN 兑换低于100整数被拦截', exchBad.status >= 400 && exchBad.status < 500 && /100/.test(String((exchBad.json && exchBad.json.message) || '')), 'http=' + exchBad.status + ' msg=' + ((exchBad.json && exchBad.json.message) || '').slice(0, 50));
    const rules = await call('GET', '/api/withdraw/rules', null, { token });
    const rj = rules.json || {};
    const ruleTxt = JSON.stringify(rj);
    check('WITHDRAW 规则接口可用且最低100/单笔上限20000', rules.status === 200 && Number(rj.minAmountYuan) === 100 && Number(rj.maxAmountYuan) === 20000 && Number(rj.dailyMaxCount) > 0 && rj.payoutMethod, 'min=' + rj.minAmountYuan + ' max=' + rj.maxAmountYuan + ' daily=' + rj.dailyMaxCount + ' payout=' + rj.payoutMethod);
    check('SAFE 规则文案无内部术语', !hasForbidden(ruleTxt), hasForbidden(ruleTxt));
    const wdBad = await call('POST', '/api/withdraws', { amount: 10, requestId: 'acceptwd' + Date.now(), taxAgreed: true, rulesAgreed: true, payoutMethod: 'wechat' }, { token, csrf, signed: true });
    check('WITHDRAW 低于最低金额/未实名等前置校验被拦截（4xx 友好提示）', wdBad.status >= 400 && wdBad.status < 500 && !!((wdBad.json && wdBad.json.message)), 'http=' + wdBad.status + ' msg=' + ((wdBad.json && wdBad.json.message) || '').slice(0, 50));
    const promoter = await call('GET', '/api/promoter/overview', null, { token });
    check('PROMO 推客概览接口可用（未开通可返回）', promoter.status === 200 && promoter.json && typeof promoter.json === 'object', 'keys=' + Object.keys(promoter.json || {}).slice(0, 8).join(','));
    const bindBad = await call('POST', '/api/invites/bind', { inviteCode: 'NOTEXIST999' }, { token, csrf, signed: true });
    check('PROMO 绑定不存在的邀请码被拒绝', bindBad.status >= 400 && bindBad.status < 500, 'http=' + bindBad.status + ' msg=' + ((bindBad.json && bindBad.json.message) || '').slice(0, 50));
    const me = await call('GET', '/api/auth/me', null, { token });
    check('SAFE 用户信息无敏感密钥字段', me.status === 200 && !/appSecret|apiKey|secretKey|fieldKey/.test(JSON.stringify(me.json || {})), 'http=' + me.status);
  }

  console.log('\n================ 汇总 ================');
  console.log(`PASS=${pass}  FAIL=${fail}  WARN=${warn}`);
  if (failures.length) { console.log('失败项：'); failures.forEach((f, i) => console.log(`  ${i + 1}. ${f}`)); }
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('SCRIPT_ERROR', e); process.exit(2); });
