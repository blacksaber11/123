'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const { buildSignHeaders } = require('../src/http/signing');
const channelSync = require('../src/integrations/channelSync');
const channelAdapters = require('../src/integrations/channelAdapters');
const adminSvc = require('../src/services/admin');
const { jobSyncChannels } = require('../src/jobs');

process.env.HTTP_LOG = '0';
process.env.JOBS_ENABLED = 'false';

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'cps-channel-sync-')); }

async function loginUser(base, code, nickname) {
  const res = await fetch(base + '/api/auth/wx-login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, agreed: true, nickname })
  });
  const data = await res.json();
  assert.equal(res.status, 200, JSON.stringify(data));
  return { token: data.token, csrf: data.csrfToken, user: data.user };
}

async function userPost(base, u, urlPath, body) {
  const raw = JSON.stringify(body);
  const pathname = urlPath.split('?')[0];
  const headers = {
    'Content-Type': 'application/json', Authorization: `Bearer ${u.token}`,
    ...buildSignHeaders(u.csrf, 'POST', pathname, raw)
  };
  const res = await fetch(base + urlPath, { method: 'POST', headers, body: raw });
  const data = await res.json().catch(() => null);
  assert.equal(res.status, 200, JSON.stringify(data));
  return data;
}

test('直连渠道订单同步：拼多多适配器签名请求 → 归因建单 → 核销/结算/冲正 → 死信', async (t) => {
  const app = await createApp({
    NODE_ENV: 'test', DB_DRIVER: 'file', DATA_DIR: tmpDir(), HOST: '127.0.0.1', PORT: '0',
    APP_SECRET: 'test-app-secret-0123456789abcdef', SEED_ADMIN_USERNAME: 'admin', SEED_ADMIN_PASSWORD: '123456',
    REQUIRE_SIGNED_WRITES: 'true', COOKIE_SECURE: 'false',
    RATE_LIMIT_GLOBAL: '200000', RATE_LIMIT_LOGIN: '2000', RATE_LIMIT_USER_WRITE: '50000', RATE_LIMIT_ADMIN_WRITE: '50000',
    RATE_LIMIT_ORDER_PLACE: '5000', RATE_LIMIT_EXCHANGE: '5000', RATE_LIMIT_WITHDRAW: '5000', RATE_LIMIT_REFUND: '5000'
  });
  const addr = await app.listen(0, '127.0.0.1');
  const base = addr.url;
  const ctx = app.ctx;
  t.after(async () => { await app.close(); });

  // 买家：登录 + 实名 + 开通推客（自购可得分润快照）
  const buyer = await loginUser(base, 'ch_buyer_1', '直连买家');
  await userPost(base, buyer, '/api/auth/phone', { phone: '13800002222', agreed: true });
  await userPost(base, buyer, '/api/user/realname', { name: '测试买家', idNumber: '110101199001010022', realNameAgreed: true, taxAgreed: true });
  await userPost(base, buyer, '/api/promoter/open', { agreed: true, version: '1.8' });

  // 找平台已 seed 的拼多多商品，并写入归因点击记录
  const products = await ctx.store.list('products', (p) => p.channelKey === 'pdd' && p.status === 'active');
  assert.ok(products.length > 0, '应存在拼多多商品');
  const product = products[0];
  const clickToken = 'clk_pdd_test_0001';
  await ctx.store.insert('click_logs', clickToken, {
    id: clickToken, clickToken, productId: product.id, channelKey: 'pdd',
    userId: buyer.user.id, promoterId: null, slotId: null, sid: null,
    createdAt: Date.now(), updatedAt: Date.now()
  });

  const channel = await ctx.store.get('channels', 'pdd');
  assert.ok(channel && channel.status === 'connected');

  let upstreamStatus = 1;
  let currentOrderSn = 'PDD-ORDER-0001';
  let currentClickToken = clickToken;
  let currentPdId = 'demo_pid_1001';
  const captured = [];
  const fetchImpl = async (url, init) => {
    const body = new URLSearchParams(init.body);
    captured.push({ url, method: init.method, body: Object.fromEntries(body.entries()) });
    assert.equal(url, 'https://mock.pdd.test/api/router');
    assert.equal(body.get('type'), 'pdd.ddk.order.list.increment.get');
    assert.ok(body.get('sign'), '应携带 MD5 签名');
    const payload = {
      order_list_get_response: {
        total_count: 1,
        order_list: [{
          order_sn: currentOrderSn,
          order_status: upstreamStatus,
          order_status_desc: '',
          pay_amount: 1990,
          order_amount: 2590,
          promotion_amount: 300,
          goods_id: '990001',
          goods_name: '测试拼多多商品',
          custom_parameters: currentClickToken,
          p_id: currentPdId,
          create_time: '2026-12-18 10:00:00'
        }]
      }
    };
    if (!upstreamStatus) {
      payload.order_list_get_response.order_list = [];
      payload.order_list_get_response.total_count = 0;
    }
    return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
  };

  // 1) 已支付 → 自动建本地订单
  const sync1 = await channelSync.syncChannelOrders(ctx, channel, {
    fetchImpl, endpoint: 'https://mock.pdd.test/api/router', windowMinutes: 60, maxWindows: 1
  });
  assert.equal(sync1.fetched, 1, JSON.stringify(sync1));
  assert.equal(sync1.created, 1, JSON.stringify(sync1));
  assert.equal(sync1.matched, 1);
  assert.equal(captured.length, 1);
  // 校验 PDD MD5 签名算法：secret + 排序 key+value + secret 后 MD5 大写
  const cfgPlain = channelSync.plainChannelConfig(ctx, channel);
  const expectParams = { ...captured[0].body };
  delete expectParams.sign;
  const rawSign = Object.keys(expectParams).filter((k) => expectParams[k] !== '').sort().map((k) => k + expectParams[k]).join('');
  const expectSign = crypto.createHash('md5').update(`${cfgPlain.appSecret}${rawSign}${cfgPlain.appSecret}`).digest('hex').toUpperCase();
  assert.equal(captured[0].body.sign, expectSign);

  let local = (await ctx.store.findBy('orders', 'channelOrder', ['pdd', currentOrderSn]))[0];
  assert.ok(local, '应按 custom_parameters 归因建单');
  assert.equal(local.buyerId, buyer.user.id);
  assert.equal(local.status, 'paid');
  assert.equal(local.upstreamOrderId, 'PDD-ORDER-0001');
  assert.equal(local.payAmountCents, 1990);
  assert.equal(local.netCCents, 300);
  assert.ok(String(local.platform).includes('拼多多'));

  // 2) 确认收货（待结算）→ 自动核销进入待审核并生成分润快照
  upstreamStatus = 3;
  const sync2 = await channelSync.syncChannelOrders(ctx, channel, {
    fetchImpl, endpoint: 'https://mock.pdd.test/api/router', windowMinutes: 60, maxWindows: 1
  });
  assert.equal(sync2.confirmed, 1, JSON.stringify(sync2));
  local = await ctx.store.get('orders', local.id);
  assert.equal(local.status, 'pending_review');
  assert.ok(local.commissionSnapshot && local.commissionSnapshot.chainTotalCents > 0, '应生成分润快照');

  // 3) 渠道已结算 → 自动结算入账
  upstreamStatus = 11;
  const sync3 = await channelSync.syncChannelOrders(ctx, channel, {
    fetchImpl, endpoint: 'https://mock.pdd.test/api/router', windowMinutes: 60, maxWindows: 1
  });
  assert.equal(sync3.settled, 1, JSON.stringify(sync3));
  local = await ctx.store.get('orders', local.id);
  assert.equal(local.status, 'credited');

  // 4) 订单失效 → 自动冲正
  upstreamStatus = 8;
  const sync4 = await channelSync.syncChannelOrders(ctx, channel, {
    fetchImpl, endpoint: 'https://mock.pdd.test/api/router', windowMinutes: 60, maxWindows: 1
  });
  assert.equal(sync4.refunded, 1, JSON.stringify(sync4));
  local = await ctx.store.get('orders', local.id);
  assert.equal(local.status, 'reversed');

  // 5) 无归因订单 → 进入死信队列，不误建单
  upstreamStatus = 1;
  currentOrderSn = 'PDD-NO-CLICK-1';
  currentClickToken = '';
  currentPdId = 'unknown_pid';
  const sync5 = await channelSync.syncChannelOrders(ctx, channel, {
    fetchImpl, endpoint: 'https://mock.pdd.test/api/router', windowMinutes: 60, maxWindows: 1
  });
  assert.equal(sync5.unmatched, 1, JSON.stringify(sync5));
  const dead = (await ctx.store.list('dead_letters')).find((d) => d.refId === 'PDD-NO-CLICK-1');
  assert.ok(dead, '应写入死信');
  assert.equal(dead.queue, 'channel_order_sync');
  assert.equal(dead.error, 'ATTRIBUTION_MISSING');
  assert.equal((await ctx.store.findBy('orders', 'channelOrder', ['pdd', 'PDD-NO-CLICK-1'])).length, 0);

  // 6) 能力描述 / 管理端同步任务 / 真实联调开关
  const cap = channelSync.describeChannel({ key: 'pdd', name: '拼多多' }, channel, ctx.config);
  assert.equal(cap.mode, 'pull');
  assert.equal(cap.pull, true);
  assert.deepEqual(cap.missingFields, []);
  const customCap = channelSync.describeChannel({ key: 'my_union', name: '自定义联盟', generic: true }, null, ctx.config);
  assert.equal(customCap.mode, 'webhook');
  assert.equal(customCap.pull, false);

  const tasks = await adminSvc.listSyncTasks(ctx);
  const pddTask = tasks.find((t) => t.channelKey === 'pdd');
  assert.ok(pddTask && pddTask.pull === true && pddTask.syncMode === 'pull');
  assert.equal(pddTask.liveEnabled, false);

  const run = await adminSvc.triggerSync(ctx, { id: 'admin_test', name: '测试管理员' }, 'pdd', {});
  assert.equal(run.status, 'skipped');
  assert.ok(String(run.note).includes('LIVE_CHANNEL_CALLS=false'));

  // 7) 开启真实联调后，管理端手动触发走渠道适配器真实拉单
  upstreamStatus = 1;
  currentOrderSn = 'PDD-LIVE-0002';
  currentClickToken = clickToken;
  currentPdId = 'demo_pid_1001';
  const origFetch = globalThis.fetch;
  const prevLive = ctx.config.liveChannelCalls;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('pinduoduo') || String(url).includes('pdd')) {
      const body = new URLSearchParams(init.body);
      assert.equal(body.get('type'), 'pdd.ddk.order.list.increment.get');
      return {
        ok: true, status: 200,
        text: async () => JSON.stringify({
          order_list_get_response: {
            total_count: 1,
            order_list: [{
              order_sn: currentOrderSn, order_status: 1, pay_amount: 1000, order_amount: 1200,
              promotion_amount: 100, goods_id: '990001', goods_name: '直连同步测试订单',
              custom_parameters: clickToken, p_id: 'demo_pid_1001'
            }]
          }
        })
      };
    }
    return origFetch(url, init);
  };
  try {
    ctx.config.liveChannelCalls = true;
    const liveRun = await adminSvc.triggerSync(ctx, { id: 'admin_test', name: '测试管理员' }, 'pdd', {});
    assert.equal(liveRun.status, 'success', JSON.stringify(liveRun));
    assert.equal(liveRun.result.created, 1, JSON.stringify(liveRun.result));
    const liveOrder = (await ctx.store.findBy('orders', 'channelOrder', ['pdd', currentOrderSn]))[0];
    assert.ok(liveOrder, '管理端触发真实拉单后应自动建单');
    assert.equal(liveOrder.buyerId, buyer.user.id);
  } finally {
    globalThis.fetch = origFetch;
    ctx.config.liveChannelCalls = prevLive;
  }

  const jobRes = await jobSyncChannels(ctx);
  assert.equal(jobRes.skipped, true);
  assert.equal(jobRes.reason, 'live_disabled');
});

test('渠道适配器：美团表单签名与状态映射 / 统一能力清单', async () => {
  const adapter = channelAdapters.getAdapter('meituan');
  assert.ok(adapter);
  let seenUrl = '';
  let seenBody = null;
  const fetchImpl = async (url, init) => {
    seenUrl = url;
    seenBody = new URLSearchParams(init.body);
    return {
      ok: true, status: 200,
      text: async () => JSON.stringify({
        code: 0, msg: 'ok',
        data: {
          total: 1,
          list: [{
            orderId: 'MT-1001', status: 4, statusDesc: '已结算', payPrice: '88.50', orderPrice: '120.00',
            commission: '9.90', productName: '美团测试套餐', sid: 'demo_sid_2001', orderTime: '2026-12-18 09:00:00'
          }]
        }
      })
    };
  };
  const res = await adapter.fetchOrders.call(adapter, {
    config: { appKey: 'k_test', secret: 's_test', sid: 'sid_test' },
    startMs: Date.now() - 3600000, endMs: Date.now(), page: 1, pageSize: 50,
    endpoint: 'https://mock.meituan.test/query_order', fetchImpl
  });
  assert.equal(seenUrl, 'https://mock.meituan.test/query_order');
  assert.equal(seenBody.get('appkey'), 'k_test');
  assert.equal(seenBody.get('sid'), 'sid_test');
  assert.ok(seenBody.get('sign'), '应携带签名');
  assert.equal(res.items.length, 1);
  assert.equal(res.hasMore, false);

  const norm = adapter.normalizeOrder.call(adapter, res.items[0]);
  assert.equal(norm.orderSn, 'MT-1001');
  assert.equal(norm.status, 'settled');
  assert.equal(norm.payCents, 8850);
  assert.equal(norm.commissionCents, 990);
  assert.equal(norm.title, '美团测试套餐');
  assert.equal(norm.sid, 'demo_sid_2001');

  const keys = channelAdapters.getAdapterKeys();
  for (const k of ['pdd', 'meituan', 'taobao', 'jd', 'fliggy', 'douyin_ec', 'douyin_local', 'vipshop']) {
    assert.ok(keys.includes(k), `应包含适配器 ${k}`);
    const meta = channelAdapters.describeAdapter(k);
    assert.ok(meta && meta.requiredFields.length > 0 && meta.endpoint);
  }
});
