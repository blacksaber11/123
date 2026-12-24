'use strict';

/**
 * 服务端驱动小程序回归：
 * - 场景领券入口（霸王餐/试吃官/外卖红包…）由服务端计算下发，换活动只改服务端；
 * - 活动对外视图带 displayPlatform / visible（小程序端不再用旧白名单拦截新平台活动）；
 * - 目录同步下发 clientConfig.scenePlatforms（新增平台/调整可展示平台只改服务端）。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const catalog = require('../src/services/catalog');
const activityEntries = require('../src/services/activityEntries');

process.env.HTTP_LOG = '0';
process.env.JOBS_ENABLED = 'false';

test('场景领券入口：服务端按活动标题/高返属性挑选并兜底新活动', () => {
  const acts = [
    { id: 'jutuike_138', actId: 138, scene: 'waimai', title: '美团霸王餐活动', platform: '美团', rules: '试吃返现', highValue: true, rewardLabel: '霸王餐' },
    { id: 'jutuike_1', actId: 1, scene: 'waimai', title: '美团外卖CPS推广活动', platform: '美团', rules: '外卖红包', highValue: false, rewardLabel: '' },
    { id: 'jutuike_160', actId: 160, scene: 'instant', title: '【美团闪购】水果会场', platform: '美团', rules: '水果神券', highValue: false, rewardLabel: '' },
    { id: 'new_1', actId: 9001, scene: 'waimai', title: '外卖超级补贴新活动', platform: '美团', rules: '新客立减', highValue: true, rewardLabel: '新客礼' },
    { id: 'tr_1', actId: 9002, scene: 'travel', title: '同程特价酒店', platform: '同程', rules: '酒店特惠', highValue: false, rewardLabel: '' }
  ];
  const entries = activityEntries.buildActivityEntries(acts);
  assert.equal(entries.waimai[0].label, '霸王餐');
  assert.equal(entries.waimai[0].id, 'jutuike_138');
  assert.ok(entries.waimai.some(e => e.label === '美团外卖红包' && e.id === 'jutuike_1'), '外卖红包入口应命中');
  assert.ok(entries.waimai.some(e => e.id === 'new_1' && e.label === '新客礼'), '未被规则命中的高返新活动应自动生成入口');
  assert.ok(entries.instant.some(e => e.label === '水果生鲜'), '闪购水果入口应命中');
  assert.ok(entries.hotel.some(e => e.label === '同程特价酒店' && e.id === 'tr_1'), '酒店入口应支持旅行场景酒店活动');
});

test('活动视图与目录同步下发服务端配置：新平台活动/商品无需小程序发版', async (t) => {
  const app = await createApp({
    NODE_ENV: 'test', DB_DRIVER: 'file', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'cps-server-driven-')),
    HOST: '127.0.0.1', PORT: '0', APP_SECRET: 'test-app-secret-0123456789abcdef',
    SEED_ADMIN_USERNAME: 'admin', SEED_ADMIN_PASSWORD: '123456', REQUIRE_SIGNED_WRITES: 'false', COOKIE_SECURE: 'false',
    RATE_LIMIT_GLOBAL: '200000', RATE_LIMIT_LOGIN: '2000', RATE_LIMIT_USER_WRITE: '50000', RATE_LIMIT_ADMIN_WRITE: '50000',
    RATE_LIMIT_ORDER_PLACE: '5000', RATE_LIMIT_EXCHANGE: '5000', RATE_LIMIT_WITHDRAW: '5000', RATE_LIMIT_REFUND: '5000'
  });
  await app.listen(0, '127.0.0.1');
  t.after(async () => { await app.close(); });
  const ctx = app.ctx;
  const now = Date.now();
  await ctx.store.insert('activities', 'act_hotel_tc', {
    id: 'act_hotel_tc', title: '同程特价酒店', platform: '同程', scene: 'hotel', status: 'online',
    rules: '酒店特惠', highValue: false, createdAt: now, updatedAt: now
  });
  await ctx.store.insert('activities', 'act_wm_bwc', {
    id: 'act_wm_bwc', title: '美团霸王餐活动', platform: '美团', scene: 'waimai', status: 'online',
    rules: '试吃返现', highValue: true, rewardLabel: '霸王餐', createdAt: now, updatedAt: now
  });
  const acts = await catalog.listActivities(ctx, { publicOnly: true });
  const tc = acts.find(a => a.id === 'act_hotel_tc');
  assert.ok(tc, '同程酒店活动应对外可见');
  assert.equal(tc.visible, true);
  assert.equal(tc.displayPlatform, '同程');
  const sync = await catalog.syncCatalogPublic(ctx, null, { city: '南京', light: '1', v: '8' });
  assert.ok(sync.clientConfig && sync.clientConfig.scenePlatforms, '同步接口应下发 clientConfig');
  assert.ok(sync.clientConfig.scenePlatforms.hotel.includes('同程'), '酒店场景平台白名单应由服务端控制');
  assert.ok(sync.clientConfig.scenePlatforms.ec.includes('唯品会'), '电商场景平台白名单应可扩展');
  const home = await catalog.getHomeCatalog(ctx, null, { city: '南京' });
  assert.ok(home.activityEntries && Array.isArray(home.activityEntries.waimai), '首页接口应下发场景领券入口');
  assert.ok(home.activityEntries.waimai.some(e => e.id === 'act_wm_bwc'), '霸王餐入口应指向对应活动');
});
