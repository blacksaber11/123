// 模拟微信运行时：强制 setData 单次 <= 1024KB、storage 单 key <= 1MB / 总量 <= 10MB
// 验证首页 / 分组页 / 场景页 / 搜索页都能正常出商品且每次 setData 不超限
const http = require('http');
const path = require('path');
const ROOT = '/Users/raoxiaobao/Desktop/算力交易平台/cps-miniprogram';

const storage = new Map();
function byteSize(v) {
  if (typeof v === 'string') return Buffer.byteLength(v, 'utf8');
  return Buffer.byteLength(JSON.stringify(v === undefined ? null : v), 'utf8');
}
function storageTotal() {
  let n = 0;
  for (const [k, v] of storage) n += byteSize(k) + byteSize(v);
  return n;
}
const stats = { setDataCalls: 0, setDataViolations: [], maxSetData: { size: 0, where: '' } };

function req(url, method, body, cb) {
  const u = new URL(url);
  const data = body ? Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) : null;
  const r = http.request({
    hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: method || 'GET',
    headers: Object.assign({ Accept: 'application/json' }, data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {})
  }, (res) => {
    let buf = '';
    res.setEncoding('utf8');
    res.on('data', c => { buf += c; });
    res.on('end', () => {
      let parsed = buf;
      try { parsed = JSON.parse(buf); } catch (e) { /* keep string */ }
      cb(null, { statusCode: res.statusCode, data: parsed });
    });
  });
  r.on('error', e => cb(e));
  if (data) r.write(data);
  r.end();
}

global.getApp = () => ({ globalData: { devOverride: {} } });
global.wx = {
  getAccountInfoSync: () => ({ miniProgram: { envVersion: 'develop' } }),
  getStorageSync: k => (storage.has(k) ? storage.get(k) : ''),
  setStorageSync: (k, v) => {
    const s = byteSize(v);
    if (s > 1024 * 1024) throw new Error('setStorageSync:fail exceed single key 1MB: ' + k);
    const old = storage.has(k) ? byteSize(storage.get(k)) + byteSize(k) : 0;
    if (storageTotal() - old + s + byteSize(k) > 10 * 1024 * 1024) throw new Error('setStorageSync:fail exceed 10MB');
    storage.set(k, v);
  },
  removeStorageSync: k => { storage.delete(k); },
  getLocation: (opts) => { opts.success && opts.success({ latitude: 32.0603, longitude: 118.7969 }); },
  request: (opts) => {
    req(opts.url, opts.method || 'GET', opts.data, (err, res) => {
      if (err) { opts.fail && opts.fail(err); return; }
      opts.success && opts.success(res);
    });
  },
  showToast: () => {}, showLoading: () => {}, hideLoading: () => {}, showModal: () => {}, openSetting: () => {},
  navigateTo: () => {}, redirectTo: () => {}, reLaunch: () => {}, navigateBack: () => {},
  setNavigationBarTitle: () => {}, stopPullDownRefresh: () => {}, pageScrollTo: () => {},
  setClipboardData: () => {}, login: (o) => o.fail && o.fail(new Error('no login in sim')),
  getSystemInfoSync: () => ({ platform: 'devtools', windowWidth: 375, statusBarHeight: 20 }),
  getMenuButtonBoundingClientRect: () => ({ top: 24, height: 32 }),
  createSelectorQuery: () => ({ select: () => ({ boundingClientRect: () => ({ exec: (cb) => cb && cb([null]) }) }), in: function () { return this; }, exec: (cb) => cb && cb([]) }),
  onNetworkStatusChange: () => {}
};
global.App = () => {};
global.Component = () => {};
let lastPageConfig = null;
global.Page = (cfg) => { lastPageConfig = cfg; };

function clone(v) { return JSON.parse(JSON.stringify(v)); }
function setByPath(obj, key, val) {
  const m = key.match(/^([A-Za-z0-9_$]+)\[(\d+)\]$/);
  if (m) {
    if (!Array.isArray(obj[m[1]])) obj[m[1]] = [];
    obj[m[1]][Number(m[2])] = val;
    return;
  }
  const parts = key.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (cur[parts[i]] == null || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = val;
}
function loadPage(file, where) {
  lastPageConfig = null;
  delete require.cache[require.resolve(file)];
  require(file);
  const cfg = lastPageConfig;
  const inst = Object.create(null);
  Object.keys(cfg).forEach(k => { if (k !== 'data') inst[k] = cfg[k]; });
  inst.data = clone(cfg.data || {});
  inst.setData = function (patch, cb) {
    stats.setDataCalls++;
    const size = byteSize(patch);
    if (size > stats.maxSetData.size) stats.maxSetData = { size, where: where + ':' + Object.keys(patch).join(',') };
    if (size > 1024 * 1024) {
      stats.setDataViolations.push({ where, size, keys: Object.keys(patch) });
      throw new Error('setData:fail data exceed max size 1024KB at ' + where + ' (' + size + ' bytes)');
    }
    Object.keys(patch || {}).forEach(k => setByPath(inst.data, k, patch[k]));
    if (cb) cb();
  };
  return inst;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, ms, label) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (fn()) return true;
    await sleep(60);
  }
  throw new Error('waitFor timeout: ' + label);
}
function resetStorage() { storage.clear(); }

(async () => {
  // ---------- 1. 首页（冷启动，无缓存） ----------
  resetStorage();
  const index = loadPage(path.join(ROOT, 'pages/index/index.js'), 'index');
  index.onLoad({});
  index.onShow();
  await waitFor(() => index.data.groups && index.data.groups.length > 0, 15000, 'index groups');
  await sleep(500);
  const grpSummary = index.data.groups.map(g => g.brandMode ? (g.name + ':品牌' + (g.brands || []).length + '/' + g.total) : (g.name + ':' + (g.items || []).length + '/' + g.total));
  console.log('INDEX groups:', grpSummary.join(', '));
  console.log('INDEX loading:', index.data.loading, 'offline:', index.data.offline, 'platform:', index.data.platform);
  if (!index.data.groups.length) throw new Error('首页无分组');
  if (index.data.groups.some(g => g.brandMode ? !(g.brands && g.brands.length) : !(g.items && g.items.length))) throw new Error('存在空分组');
  console.log('INDEX storage used MB:', (storageTotal() / 1024 / 1024).toFixed(2));
  const meta = storage.get('cps_catalog_meta_v1');
  console.log('CACHE meta:', meta ? JSON.stringify(meta) : 'NONE');

  // 分类严格性：人气美食只含餐饮，不能出现眼镜/配镜/按摩/美发等非餐饮套餐
  {
    const cat = require(path.join(ROOT, 'utils/catalog.js'));
    const foodList = cat.homeFeed('food');
    const wrongFood = foodList.filter(p => /眼镜|配镜|镜片|镜架|验光|视力|口腔|洗牙|按摩|足疗|美发|美甲|亲子|KTV|摄影/.test([p.title, p.storeName, p.brand].filter(Boolean).join(' ')));
    if (wrongFood.length) throw new Error('人气美食混入非餐饮商品: ' + wrongFood[0].title);
    const glasses = cat.searchProducts('', 'groupbuy').filter(p => /眼镜|配镜|镜片|验光|视力/.test([p.title, p.storeName].filter(Boolean).join(' ')));
    const wrongCat = glasses.filter(p => cat.merchantCategory(p, 'groupbuy') === '美食');
    if (wrongCat.length) throw new Error('眼镜/配镜套餐被分到美食: ' + wrongCat[0].title);
    console.log('CATEGORY food-dining ok, foodCount:', foodList.length, 'glasses->', glasses.map(p => cat.merchantCategory(p, 'groupbuy')).join(','));
  }

  // 首页分组页（大牌推荐：一个品牌一个窗口，点进品牌只展示该品牌商品）
  const group = loadPage(path.join(ROOT, 'pages/group/group.js'), 'group');
  group.onLoad({ cat: 'brand', platform: '美团' });
  await group.onShow();
  console.log('GROUP brand:', group.data.name, 'brandMode:', group.data.brandMode, 'brands:', (group.data.brands || []).length, 'items:', group.data.items.length, '/', group.data.total, 'platform:', group.data.platform);
  const catMod = require(path.join(ROOT, 'utils/catalog.js'));
  if (group.data.brandMode) {
    if (!group.data.brands.length) throw new Error('大牌品牌窗口为空');
    const topBrand = group.data.brands[0];
    const tierOf = (b) => (typeof catMod.brandTier === 'function' ? catMod.brandTier(b.name) : 9);
    const sorted = group.data.brands.every((b, i) => {
      if (i === 0) return true;
      const prev = group.data.brands[i - 1];
      const dt = tierOf(prev) - tierOf(b);
      if (dt < 0) return true;
      if (dt > 0) return false;
      return Number(prev.bestBeans || 0) >= Number(b.bestBeans || 0);
    });
    if (!sorted) throw new Error('大牌品牌窗口未按大品牌到小品牌（同层级返现金豆从高到低）排序');
    console.log('BRAND order:', group.data.brands.map(b => `${b.name}(T${tierOf(b)})`).join(' > '));
    group.openBrand({ currentTarget: { dataset: { brand: topBrand.name } } });
    await sleep(80);
    console.log('GROUP brand detail:', group.data.name, 'items:', group.data.items.length, '/', group.data.total);
    if (!group.data.items.length || group.data.items.length > 20) throw new Error('品牌商品页首屏数量异常');
    const poolIds = new Set(catMod.homeFeed('brand').filter(p => p.platform === group.data.platform && catMod.bigBrandOf(p) === topBrand.name).map(p => p.id));
    const wrong = group.data.items.filter(it => !poolIds.has(it.id));
    if (wrong.length) throw new Error('品牌合集内混入了其它品牌/非全国可用/不划算商品: ' + wrong[0].title);
    if (group.data.items.some(it => it.afterText && !/返后约/.test(it.afterText))) throw new Error('品牌合集返后价展示异常');
  } else if (!group.data.items.length || group.data.items.length > 20) throw new Error('分组页首屏数量异常');
  group.onReachBottom();
  console.log('GROUP brand after reachBottom:', group.data.items.length);

  // ---------- 2. 场景页（团购） ----------
  const scene = loadPage(path.join(ROOT, 'pages/scene/scene.js'), 'scene');
  scene.onLoad({ key: 'groupbuy' });
  await scene.onShow();
  console.log('SCENE groupbuy: products', scene.data.products.length, '/ total', scene.data.productTotal, 'platform:', scene.data.platform);
  if (!scene.data.products.length) throw new Error('场景页无商品');
  if (scene.data.products.length > 20) throw new Error('场景页首屏超过一页');
  scene.onReachBottom();
  console.log('SCENE groupbuy after reachBottom:', scene.data.products.length);

  // 场景页（外卖，门店分页）
  const wm = loadPage(path.join(ROOT, 'pages/scene/scene.js'), 'scene-wm');
  wm.onLoad({ key: 'waimai' });
  await wm.onShow();
  console.log('SCENE waimai: stores', wm.data.wmStores.length, '/ total', wm.data.wmStoreTotal, 'wmTotal', wm.data.wmTotal);
  if (wm.data.wmStores.length > 8) throw new Error('外卖门店首屏超过一页');
  wm.onReachBottom();
  console.log('SCENE waimai after reachBottom stores:', wm.data.wmStores.length);

  // ---------- 3. 搜索页 ----------
  const search = loadPage(path.join(ROOT, 'pages/search/search.js'), 'search');
  await search.onShow();
  search.doSearch('麦当劳');
  console.log('SEARCH 麦当劳:', search.data.results.length, '/', search.data.resultTotal, 'platform:', search.data.platform);
  if (!search.data.results.length) throw new Error('搜索无结果');
  if (search.data.results.length > 20) throw new Error('搜索首屏超过一页');
  search.onReachBottom();
  console.log('SEARCH after reachBottom:', search.data.results.length);

  // ---------- 4. 二次加载走增量 ----------
  const catalog = require(path.join(ROOT, 'utils/catalog.js'));
  const st = await catalog.load(true);
  console.log('DELTA load: products', st.products.length, 'cacheMode', st.cacheMode, 'needsFull', st.needsFull, 'syncedAt', st.syncedAt);
  {
    // 全量目录下再次核对分类严格性
    const fullFood = catalog.homeFeed('food');
    const badFood = fullFood.filter(p => /眼镜|配镜|镜片|镜架|验光|视力|口腔|洗牙|按摩|足疗|美发|美甲|亲子|KTV|摄影|足道|推拿/.test([p.title, p.storeName, p.brand].filter(Boolean).join(' ')));
    if (badFood.length) throw new Error('全量目录人气美食混入非餐饮: ' + badFood[0].title);
    const fullGb = catalog.searchProducts('', 'groupbuy');
    const glassesAll = fullGb.filter(p => /眼镜|配镜|镜片|验光|视力/.test([p.title, p.storeName].filter(Boolean).join(' ')));
    const badGlasses = glassesAll.filter(p => catalog.merchantCategory(p, 'groupbuy') !== '生活服务' && catalog.merchantCategory(p, 'groupbuy') !== '按摩足疗');
    if (badGlasses.length) throw new Error('全量目录眼镜/配镜套餐分类异常: ' + badGlasses[0].title + ' -> ' + catalog.merchantCategory(badGlasses[0], 'groupbuy'));
    console.log('CATEGORY full foodCount:', fullFood.length, 'groupbuy:', fullGb.length, 'glasses->', glassesAll.map(p => catalog.merchantCategory(p, 'groupbuy')).join(','));
  }
  {
    // 电商隐藏券：平台选项（京东/淘宝/抖音）、品类列表、销量+佣金排序、搜索结果佣金优先
    const jd = catalog.ecOffers({ platform: '京东' });
    if (!jd.length) throw new Error('京东隐藏券为空');
    const dy = catalog.ecOffers({ platform: '抖音' });
    if (dy.length !== 0) throw new Error('抖音暂无商品时应返回空列表');
    const cats = catalog.ecCategories('京东');
    if (!cats.length || cats.indexOf('休闲食品') < 0) throw new Error('京东品类缺少零食类: ' + cats.slice(0, 5).join(','));
    // 心理价格区间：默认与搜索都应先展示接受区间内商品，同区间按佣金高优先
    const checkValueOrder = (label, list, requireBeans) => {
      const bands = list.map(x => catalog.priceAcceptance(x)).slice(0, 40);
      const beans = list.slice(0, 40).map(x => catalog.beansScore(catalog.getProduct(x.pid) || x) || 0);
      for (let i = 1; i < bands.length; i++) {
        if (bands[i] > bands[i - 1]) throw new Error(`${label} 排序未按心理接受区间优先: ${bands[i]} > ${bands[i - 1]}`);
        if (requireBeans && bands[i] === bands[i - 1] && beans[i] > beans[i - 1]) throw new Error(`${label} 同区间未按佣金优先: ${beans[i]} > ${beans[i - 1]}`);
      }
      return bands;
    };
    const jdBand = checkValueOrder('京东默认', jd, false);
    if (jdBand[0] !== 3) throw new Error('京东默认首位应落在用户心理接受区间');
    const kwOffers = catalog.ecOffers({ platform: '京东', kw: '纸巾' });
    const kwBand = checkValueOrder('京东搜纸巾', kwOffers, true);
    const beansSeq = kwOffers.slice(0, 5).map(x => catalog.beansScore(catalog.getProduct(x.pid) || x) || 0);
    console.log('EC offers 京东:', jd.length, '抖音:', dy.length, 'categories:', cats.slice(0, 8).join(','), 'search 纸巾:', kwOffers.length, 'topBand:', kwBand[0], 'topBeans:', beansSeq.join(','));
  }

  // ---------- 汇总 ----------
  console.log('setData calls:', stats.setDataCalls, 'max patch KB:', (stats.maxSetData.size / 1024).toFixed(1), '@', stats.maxSetData.where);
  console.log('setData violations:', stats.setDataViolations.length);
  if (stats.setDataViolations.length) {
    console.error(JSON.stringify(stats.setDataViolations, null, 2));
    process.exit(1);
  }
  console.log('ALL PASS');
  process.exit(0);
})().catch(e => {
  console.error('FAIL:', e && e.stack || e);
  process.exit(1);
});
