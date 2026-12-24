'use strict';

/**
 * 上线后全流程冒烟检测（只读，不修改任何数据）：
 *   BASE=https://sljh.qining.xin node scripts/e2e-smoke.js
 * 覆盖：健康检查、首页（商品/活动/场景入口/动态配置）、目录同步（场景分布/目录版本/活动排序）、
 *       商品列表（电商/门票/酒店）、管理端静态资源（最新佣金总合 KPI）与后台鉴权。
 */

const BASE = String(process.env.BASE || 'https://sljh.qining.xin').replace(/\/$/, '');
const results = [];
function check(name, cond, extra) {
  results.push({ name, ok: !!cond, extra });
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${cond || extra === undefined ? '' : ' :: ' + JSON.stringify(extra)}`);
}

(async () => {
  const health = await fetch(`${BASE}/healthz`).then(r => r.json());
  check('healthz', ['alive', 'ok'].includes(String(health && health.status)), health);
  const readyCode = (await fetch(`${BASE}/readyz`)).status;
  check('readyz 200', readyCode === 200, readyCode);

  const home = await fetch(`${BASE}/api/home?city=${encodeURIComponent('南京')}`).then(r => r.json());
  const acts = Array.isArray(home.activities) ? home.activities : [];
  const prods = Array.isArray(home.products) ? home.products : [];
  check('home.products > 0', prods.length > 0, prods.length);
  check('home.activities > 0', acts.length > 0, acts.length);
  check('home.activityEntries 四场景下发',
    home.activityEntries && ['waimai', 'instant', 'hotel', 'ticket'].every(k => Array.isArray(home.activityEntries[k])),
    Object.keys(home.activityEntries || {}));
  check('home.clientConfig.scenePlatforms 下发',
    !!(home.clientConfig && home.clientConfig.scenePlatforms && home.clientConfig.scenePlatforms.hotel),
    Object.keys((home.clientConfig || {}).scenePlatforms || {}));
  check('活动对外字段 visible/displayPlatform',
    acts.slice(0, 10).every(a => a.visible === true && !!a.displayPlatform),
    acts.slice(0, 2).map(a => ({ id: a.id, p: a.platform, dp: a.displayPlatform })));
  check('商品 promo 活动排序字段',
    prods.slice(0, 10).every(p => p.promo && typeof p.promo.tier === 'number'),
    prods.slice(0, 3).map(p => ({ id: p.id, promo: p.promo })));

  const sync = await fetch(`${BASE}/api/catalog/sync?city=${encodeURIComponent('南京')}&light=1`).then(r => r.json());
  const items = Array.isArray(sync.items) ? sync.items : [];
  const byScene = {};
  for (const it of items) byScene[it.scene] = (byScene[it.scene] || 0) + 1;
  check('sync.items > 0', items.length > 0, items.length);
  check('sync.catalogVersion >= 8', Number(sync.catalogVersion) >= 8, sync.catalogVersion);
  check('sync 场景分布完整（团购/外卖/酒店/门票/闪购/电商）',
    ['waimai', 'groupbuy', 'hotel', 'ticket', 'instant', 'ec'].every(s => (byScene[s] || 0) > 0), byScene);
  check('sync.clientConfig 下发', !!(sync.clientConfig && sync.clientConfig.scenePlatforms), '');
  check('sync 活动商品优先排序生效', items.slice(0, 300).some(it => it.promo && it.promo.tier >= 2), '');

  for (const scene of ['ec', 'ticket', 'hotel']) {
    const res = await fetch(`${BASE}/api/products?scene=${scene}&city=${encodeURIComponent('南京')}&pageSize=10`).then(r => r.json());
    const list = Array.isArray(res.items) ? res.items : (Array.isArray(res.products) ? res.products : []);
    check(`products.${scene} > 0`, list.length > 0, { count: list.length, firstPrice: list[0] && list[0].price });
  }

  const adminPage = await fetch(`${BASE}/admin/`);
  const adminHtml = await adminPage.text();
  check('admin 页面 200', adminPage.status === 200 && /admin-live\.js/.test(adminHtml), adminPage.status);
  const live = await fetch(`${BASE}/admin/admin-live.js?ts=${Date.now()}`).then(r => r.text());
  check('admin 最新佣金总合 KPI 已上线', live.includes('累计佣金总合（净佣金 C）'), '');
  check('admin 不分佣商品佣金 KPI 已上线', live.includes('不分佣商品佣金（全额留存）'), '');
  const dashCode = (await fetch(`${BASE}/api/admin/dashboard`)).status;
  check('admin 接口鉴权生效（未登录 401）', dashCode === 401, dashCode);

  const failed = results.filter(x => !x.ok);
  console.log(`\nSUMMARY total=${results.length} pass=${results.length - failed.length} fail=${failed.length}`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error('SMOKE_ERROR', e && e.message);
  process.exit(2);
});
