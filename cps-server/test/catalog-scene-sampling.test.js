'use strict';

/**
 * 目录采样回归：本地场景必须按场景分别取样。
 * 背景：syncCatalogPublic 同步目录曾用单次「同城全场景 LIMIT 1200」查询，索引按 scene 排序导致团购（groupbuy）
 * 占满名额，酒店/景点/外卖/闪购在同步目录里数量骤减（首页大牌推荐/景点民宿变少）。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const catalog = require('../src/services/catalog');

process.env.HTTP_LOG = '0';
process.env.JOBS_ENABLED = 'false';

test('同步目录本地场景分别取样：团购占满时不挤掉酒店/景点/外卖', async (t) => {
  const app = await createApp({
    NODE_ENV: 'test', DB_DRIVER: 'file', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'cps-scene-sampling-')),
    HOST: '127.0.0.1', PORT: '0', APP_SECRET: 'test-app-secret-0123456789abcdef',
    SEED_ADMIN_USERNAME: 'admin', SEED_ADMIN_PASSWORD: '123456', REQUIRE_SIGNED_WRITES: 'false', COOKIE_SECURE: 'false',
    RATE_LIMIT_GLOBAL: '200000', RATE_LIMIT_LOGIN: '2000', RATE_LIMIT_USER_WRITE: '50000', RATE_LIMIT_ADMIN_WRITE: '50000',
    RATE_LIMIT_ORDER_PLACE: '5000', RATE_LIMIT_EXCHANGE: '5000', RATE_LIMIT_WITHDRAW: '5000', RATE_LIMIT_REFUND: '5000'
  });
  await app.listen(0, '127.0.0.1');
  t.after(async () => { await app.close(); });
  const ctx = app.ctx;
  const now = Date.now();
  const ch = await ctx.store.get('channels', 'meituan');
  if (ch) await ctx.store.update('channels', 'meituan', { status: 'connected', guideOnly: false, updatedAt: now }, { expectedVersion: ch._v });
  const city = '南京市';
  const mk = (id, scene, i) => ({
    id, scene, channelKey: 'meituan', platform: '美团', status: 'active', city, catalogScope: 'city',
    title: `${scene}测试商品${i}`, storeName: `${scene}门店${i}`, priceCents: 1000 + i, origPriceCents: 1500 + i,
    couponCents: 0, cGrossCents: 80, feeRateBps: 0, netCCents: 80, sortWeight: 100, updatedAt: now, createdAt: now
  });
  // 团购 1250 个，超过旧的单次 LIMIT 1200；酒店/景点/外卖各 3 个
  for (let i = 0; i < 1250; i += 1) await ctx.store.insert('products', `g_${i}`, mk(`g_${i}`, 'groupbuy', i));
  for (let i = 0; i < 3; i += 1) {
    await ctx.store.insert('products', `h_${i}`, mk(`h_${i}`, 'hotel', i));
    await ctx.store.insert('products', `t_${i}`, mk(`t_${i}`, 'ticket', i));
    await ctx.store.insert('products', `w_${i}`, mk(`w_${i}`, 'waimai', i));
  }
  const res = await catalog.syncCatalogPublic(ctx, null, { city, light: '1', v: '7' });
  const items = res.items || [];
  const byScene = {};
  for (const p of items) byScene[p.scene] = (byScene[p.scene] || 0) + 1;
  assert.equal(byScene.hotel, 3, '酒店商品不应被团购挤掉');
  assert.equal(byScene.ticket, 3, '景点门票商品不应被团购挤掉');
  assert.equal(byScene.waimai, 3, '外卖商品不应被团购挤掉');
  assert.ok((byScene.groupbuy || 0) > 0, '团购商品应正常返回');
  const removedId = 'removed_delta_product';
  await ctx.store.insert('products', removedId, mk(removedId, 'groupbuy', 9000));
  const deltaSince = Date.now() - 1;
  const removedProduct = await ctx.store.get('products', removedId);
  await ctx.store.update('products', removedId, { status: 'offline', updatedAt: Date.now() }, { expectedVersion: removedProduct._v });
  const delta = await catalog.syncCatalogPublic(ctx, null, { city, light: '1', v: String(res.catalogVersion || 11), since: deltaSince });
  assert.ok(delta.removedIds.includes(removedId), '增量同步应通知客户端删除已下架商品');
  // 列表接口（登录用户）也不应再因默认价格治理把大量商品隐藏
  const user = await ctx.store.insert('users', 'u_scene_1', {
    id: 'u_scene_1', nickname: '列表测试用户', role: 'user', level: 1, opened: true, status: 'active', createdAt: now, updatedAt: now
  });
  const list = await catalog.listProductsPublic(ctx, user, { city, scene: 'ticket', page: 1, pageSize: 20 });
  assert.ok((list.items || []).length >= 3, '景点列表应返回全部门票商品');
});
