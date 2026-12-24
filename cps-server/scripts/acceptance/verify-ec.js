'use strict';
const http = require('http');
const ROOT = '/Users/raoxiaobao/Desktop/算力交易平台/cps-miniprogram';
const storage = new Map();
function req(url, method, body, cb) {
  const u = new URL(url);
  const data = body ? Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) : null;
  const r = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: method || 'GET', headers: Object.assign({ Accept: 'application/json' }, data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}) }, (res) => {
    let buf = ''; res.setEncoding('utf8'); res.on('data', c => { buf += c; });
    res.on('end', () => { let parsed = buf; try { parsed = JSON.parse(buf); } catch (e) {} cb(null, { statusCode: res.statusCode, data: parsed }); });
  });
  r.on('error', e => cb(e)); if (data) r.write(data); r.end();
}
global.getApp = () => ({ globalData: { devOverride: {} } });
global.wx = {
  getAccountInfoSync: () => ({ miniProgram: { envVersion: 'develop' } }),
  getStorageSync: k => (storage.has(k) ? storage.get(k) : ''),
  setStorageSync: (k, v) => { storage.set(k, v); },
  removeStorageSync: k => { storage.delete(k); },
  getLocation: (o) => o.success && o.success({ latitude: 32.0603, longitude: 118.7969 }),
  request: (opts) => { req(opts.url, opts.method || 'GET', opts.data, (err, res) => { if (err) { opts.fail && opts.fail(err); return; } opts.success && opts.success(res); }); },
  showToast: () => {}, showLoading: () => {}, hideLoading: () => {}, showModal: () => {},
  navigateTo: () => {}, redirectTo: () => {}, reLaunch: () => {}, navigateBack: () => {},
  setNavigationBarTitle: () => {}, stopPullDownRefresh: () => {}, pageScrollTo: () => {}, setClipboardData: () => {},
  getSystemInfoSync: () => ({ platform: 'devtools', windowWidth: 375 }), onNetworkStatusChange: () => {}
};
global.App = () => {};
global.Page = () => {};
const catalog = require(ROOT + '/utils/catalog.js');
(async () => {
  await catalog.load(true);
  const ec = catalog.byScene('ec');
  console.log('ec products', ec.length);
  const platforms = catalog.ecPlatforms();
  console.log('ec platforms', platforms, 'taobao?', catalog.isTaobaoPlatform(platforms[0] || ''));
  const o = catalog.ecOffers({ platform: '京东' })[0];
  console.log('first offer', JSON.stringify({ title: o.title, price: o.price, orig: o.origPrice, coupon: o.coupon, shopName: o.shopName, comments: o.comments, goodRate: o.goodRate, sold: o.sold, images: o.images.length, couponList: o.couponList.length, labels: o.promotionLabels, cat: o.category, path: o.categoryPath }).slice(0, 500));
  const cats = Array.from(new Set(ec.filter(p => p.platform === '京东').map(p => p.category).filter(Boolean)));
  console.log('cats', cats.length, cats.slice(0, 8));
  const sortedGood = catalog.ecOffers({ platform: '京东', sort: '好评' }).slice(0, 3).map(x => x.goodRate);
  const sortedSold = catalog.ecOffers({ platform: '京东', sort: '销量' }).slice(0, 3).map(x => x.sold);
  const kw = catalog.ecOffers({ platform: '京东', kw: '卫生巾' }).length;
  console.log('sort good', sortedGood, 'sort sold', sortedSold, 'kw 卫生巾', kw);
  const prod = catalog.getProduct(o.pid);
  console.log('action', JSON.stringify(catalog.actionInfo(prod, '京东')), 'linkCap', prod.linkCapability, 'estimate', prod.estimate);
})().catch(e => { console.error(e); process.exit(1); });
