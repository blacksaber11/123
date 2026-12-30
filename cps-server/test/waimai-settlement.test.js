'use strict';

/**
 * 外卖订单审核闭环测试：
 * 1) 外卖订单回传已完成后售后期按 7 天计，售后期满且真实佣金已回传 → 系统自动确认渠道结算并入账；
 * 2) 未到售后期 / 真实佣金未回传 / 非外卖场景 → 不自动入账，保持原链路。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const ordersSvc = require('../src/services/orders');

process.env.HTTP_LOG = '0';
process.env.JOBS_ENABLED = 'false';

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'cps-waimai-settle-')); }
function baseEnv() {
  return {
    NODE_ENV: 'test', DB_DRIVER: 'file', DATA_DIR: tmpDir(), HOST: '127.0.0.1', PORT: '0',
    APP_SECRET: 'test-app-secret-0123456789abcdef', SEED_ADMIN_USERNAME: 'admin', SEED_ADMIN_PASSWORD: '123456',
    REQUIRE_SIGNED_WRITES: 'true', COOKIE_SECURE: 'false',
    RATE_LIMIT_GLOBAL: '200000', RATE_LIMIT_LOGIN: '2000', RATE_LIMIT_USER_WRITE: '50000', RATE_LIMIT_ADMIN_WRITE: '50000',
    RATE_LIMIT_ORDER_PLACE: '5000', RATE_LIMIT_EXCHANGE: '5000', RATE_LIMIT_WITHDRAW: '5000', RATE_LIMIT_REFUND: '5000'
  };
}

test('外卖订单审核闭环：售后期满自动确认渠道结算并入账，未回传真实佣金/非外卖不自动入账', async (t) => {
  const app = await createApp(baseEnv());
  const ctx = app.ctx;
  t.after(async () => { await app.close(); });
  const now = Date.now();
  const userId = 'u_wm_buyer';
  await ctx.store.insert('users', userId, { id: userId, nickname: '外卖买家', opened: true, createdAt: now, updatedAt: now });

  const mk = (id, extra = {}) => ({
    id, orderNo: id.toUpperCase(), channelKey: 'meituan', channelType: 'direct',
    buyerId: userId, userId, sharerId: null, leaderId: null, teamId: null, orderType: 'self',
    productId: 'p_wm', productTitle: '外卖套餐', platform: '美团', scene: 'waimai',
    payAmountCents: 3000, cGrossCents: 100, netCCents: 100, commissionSource: 'actual',
    status: 'pending_review', settleAfterDays: 7, settleAt: now - 1000,
    attribution: { clickToken: 'c1', configSnapshot: { version: 1 } },
    commissionSnapshot: {
      roles: [{ type: 'buyer_self', role: 'buyer', userId, beans: 45, amountCents: 45 }],
      checks: { ok: true }, chainTotalCents: 45, netCCents: 100
    },
    timeline: [], createdAt: now - 1000, updatedAt: now - 1000,
    ...extra
  });

  await ctx.store.insert('orders', 'ord_wm_due', mk('ord_wm_due'));
  await ctx.store.insert('orders', 'ord_wm_not_due', mk('ord_wm_not_due', { settleAt: now + 86400000 }));
  await ctx.store.insert('orders', 'ord_wm_est', mk('ord_wm_est', { commissionSource: 'estimated', netCCents: 0 }));
  await ctx.store.insert('orders', 'ord_gb_due', mk('ord_gb_due', { scene: 'groupbuy' }));

  const res = await ordersSvc.settleDueOrders(ctx, { nowMs: now, limit: 500 });
  assert.ok(res.credited >= 1, JSON.stringify(res));

  // 外卖到期 + 真实佣金已回传：自动确认渠道结算并入账
  const credited = await ctx.store.get('orders', 'ord_wm_due');
  assert.equal(credited.status, 'credited');
  assert.equal(credited.channelSettleRef, 'auto:waimai_after_sale');
  assert.ok(Number(credited.channelReceivedAt) >= 1);
  assert.equal(credited.creditedBeans, 45);
  const beans = await ctx.store.get('gold_bean_accounts', userId);
  assert.equal(beans.availableBeans, 45);

  // 未到售后期不入账
  assert.equal((await ctx.store.get('orders', 'ord_wm_not_due')).status, 'pending_review');
  // 真实佣金未回传不入账（等待美团回传实际佣金）
  assert.equal((await ctx.store.get('orders', 'ord_wm_est')).status, 'pending_review');
  // 非外卖场景仍按原链路等待渠道结算款确认
  const gb = await ctx.store.get('orders', 'ord_gb_due');
  assert.equal(gb.status, 'pending_review');
  assert.ok(!gb.channelReceivedAt);
});
