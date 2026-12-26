'use strict';

/**
 * 全国供给兜底：当前城市本地生活商品不足时，从周边/同省/热门城市补齐并标记 recommendation。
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

const MIN_TARGETS = { groupbuy: 40, waimai: 36, instant: 24, hotel: 24, ticket: 24 };

test('低供给城市自动补齐周边商品', async (t) => {
  const app = await createApp({
    NODE_ENV: 'test', DB_DRIVER: 'file', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'cps-regional-supply-')),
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
  const mk = (id, scene, city, i) => ({
    id, scene, channelKey: 'meituan', platform: '美团', status: 'active', city, catalogScope: 'city',
    title: `${city}${scene}测试商品${i}`, storeName: `${city}${scene}门店${i}`, priceCents: 1000 + i, origPriceCents: 1500 + i,
    couponCents: 0, cGrossCents: 80, feeRateBps: 0, netCCents: 80, sortWeight: 100, updatedAt: now, createdAt: now
  });
  // 南京仅 1 个外卖，苏州供给充足
  await ctx.store.insert('products', 'nj_w_0', mk('nj_w_0', 'waimai', '南京市', 0));
  const suzhouCount = { groupbuy: 50, waimai: 50, instant: 30, hotel: 30, ticket: 30 };
  for (const [scene, count] of Object.entries(suzhouCount)) {
    for (let i = 0; i < count; i += 1) {
      const id = `sz_${scene}_${i}`;
      await ctx.store.insert('products', id, mk(id, scene, '苏州市', i));
    }
  }
  const sync = await catalog.syncCatalogPublic(ctx, null, { city: '南京市', light: '1', v: '10' });
  const items = sync.items || [];
  const fallback = items.filter(p => p.recommendation && p.recommendation.type === 'nearby_city');
  const debugScenes = {};
  for (const p of items) debugScenes[p.scene] = (debugScenes[p.scene] || 0) + 1;
  assert.ok(fallback.length > 0, `低供给城市应补齐周边推荐商品（total=${items.length}, scenes=${JSON.stringify(debugScenes)}, city=${sync.city}）`);
  for (const [scene, target] of Object.entries(MIN_TARGETS)) {
    const count = items.filter(p => p.scene === scene).length;
    assert.ok(count >= target, `${scene} 应至少有 ${target} 个商品，实际 ${count}`);
  }
  assert.ok(items.some(p => p.city === '南京市'), '当前城市本地商品应保留');
});
