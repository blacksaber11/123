'use strict';

/**
 * 活动商品优先排序回归：
 * - 淘宝：官方折扣/补贴/满件折/隐藏券算活动，「包邮」不算；活动等级高的排前；
 * - 京东：券额占比≥10% 为超级活动，国补/超补/满件折标签加分；
 * - 同活动等级内净佣金更高者排前；
 * - 列表接口（默认综合排序）活动商品排在普通商品前面，且不隐藏任何商品。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const promotionPriority = require('../src/services/promotionPriority');
const catalog = require('../src/services/catalog');

process.env.HTTP_LOG = '0';
process.env.JOBS_ENABLED = 'false';

test('活动优先评分：淘宝/京东/美团活动商品分档', () => {
  // 淘宝：仅包邮 → 普通
  assert.equal(promotionPriority.promotionInfo({ title: '纸巾', promotionLabels: ['包邮'] }).tier, 0);
  // 淘宝：官方8.8折 + 满件折 + 补贴 → 超级活动，标签取官方折扣
  const tb = promotionPriority.promotionInfo({
    title: '抽纸', priceCents: 3380, promotionLabels: ['淘金币频道抵扣0.12元', '官方8.5折', '满1件9.53折', '补贴3.61元', '包邮']
  });
  assert.equal(tb.tier, 3);
  assert.match(tb.label, /官方|补贴/);
  // 京东：券额占比≥10% → 超级活动
  const jdBig = promotionPriority.promotionInfo({ title: '洗衣液', priceCents: 10000, couponCents: 1000 });
  assert.equal(jdBig.tier, 3);
  assert.equal(jdBig.label, '券¥10');
  // 京东：国补 + 超补标签 → 活动
  const jdTag = promotionPriority.promotionInfo({ title: '电饭煲', priceCents: 10000, tags: ['自营', '超补爆品', '购新国补最高5%'] });
  assert.equal(jdTag.tier, 2);
  // 美团：门市价-团购价（couponCents）不算活动券，仅标题/标签活动词生效
  const mtPriceOnly = promotionPriority.promotionInfo({ title: '单人牛肉面', scene: 'groupbuy', channelKey: 'meituan', priceCents: 1600, origPriceCents: 1900, couponCents: 300 });
  assert.equal(mtPriceOnly.tier, 0);
  // 美团：团购券/神券/秒杀标题
  const mt = promotionPriority.promotionInfo({ title: '【限时秒杀】双人套餐', scene: 'groupbuy', channelKey: 'meituan', priceCents: 10000, couponCents: 0, promotionLabels: ['神券立减'] });
  assert.ok(mt.tier >= 2);
});

test('活动优先排序：活动等级优先，同等级净佣金高者在前', () => {
  const normalHigh = { id: 'a', title: '普通商品', priceCents: 5000, netCCents: 900, commissionRate: 18, promotionLabels: ['包邮'] };
  const bigCoupon = { id: 'b', title: '大额券商品', priceCents: 10000, couponCents: 2000, netCCents: 100, commissionRate: 1 };
  const smallCoupon = { id: 'c', title: '小额券商品', priceCents: 10000, couponCents: 300, netCCents: 400, commissionRate: 4 };
  const smallCouponLow = { id: 'd', title: '小额券低佣', priceCents: 10000, couponCents: 300, netCCents: 50, commissionRate: 0.5 };
  const sorted = promotionPriority.sortByPromotion([normalHigh, smallCouponLow, smallCoupon, bigCoupon]).map(p => p.id);
  assert.deepEqual(sorted, ['b', 'c', 'd', 'a']);
});

test('电商列表默认排序：活动商品自动排前，普通商品仍保留', async (t) => {
  const app = await createApp({
    NODE_ENV: 'test', DB_DRIVER: 'file', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'cps-promo-priority-')),
    HOST: '127.0.0.1', PORT: '0', APP_SECRET: 'test-app-secret-0123456789abcdef',
    SEED_ADMIN_USERNAME: 'admin', SEED_ADMIN_PASSWORD: '123456', REQUIRE_SIGNED_WRITES: 'false', COOKIE_SECURE: 'false',
    RATE_LIMIT_GLOBAL: '200000', RATE_LIMIT_LOGIN: '2000', RATE_LIMIT_USER_WRITE: '50000', RATE_LIMIT_ADMIN_WRITE: '50000',
    RATE_LIMIT_ORDER_PLACE: '5000', RATE_LIMIT_EXCHANGE: '5000', RATE_LIMIT_WITHDRAW: '5000', RATE_LIMIT_REFUND: '5000'
  });
  await app.listen(0, '127.0.0.1');
  t.after(async () => { await app.close(); });
  const ctx = app.ctx;
  const now = Date.now();
  const ch = await ctx.store.get('channels', 'jd');
  if (ch) await ctx.store.update('channels', 'jd', { status: 'connected', guideOnly: false, updatedAt: now }, { expectedVersion: ch._v });
  const mk = (id, extra) => Object.assign({
    id, scene: 'ec', channelKey: 'jd', platform: '京东', status: 'active', title: '京东测试商品' + id,
    priceCents: 5000, origPriceCents: 6000, couponCents: 0, cGrossCents: 500, feeRateBps: 0, netCCents: 500,
    commissionRate: 10, sortWeight: 100, category: '家居', updatedAt: now, createdAt: now
  }, extra);
  // 普通商品 sortWeight 更高，但活动商品必须排在前面
  await ctx.store.insert('products', 'jd_normal', mk('jd_normal', { sortWeight: 999 }));
  await ctx.store.insert('products', 'jd_promo', mk('jd_promo', { sortWeight: 1, couponCents: 1000, promotionLabels: ['满1件享9.80折'], tags: ['自营', '超补爆品'] }));
  const res = await catalog.listProductsPublic(ctx, null, { scene: 'ec', platform: '京东', page: 1, pageSize: 20 });
  const ids = (res.items || []).map(p => p.id);
  assert.ok(ids.includes('jd_promo') && ids.includes('jd_normal'), '活动与普通商品都应保留');
  assert.ok(ids.indexOf('jd_promo') < ids.indexOf('jd_normal'), '活动商品应排在普通商品前面');
  const promoItem = (res.items || []).find(p => p.id === 'jd_promo');
  assert.ok(promoItem.promo && promoItem.promo.tier >= 2, '列表应返回活动标签供前端展示');
});
