'use strict';

/**
 * 分账系统回归：
 * - 微信支付分账 API v3 签名/路径/参数（接收方、请求分账、查询、完结）；
 * - 后台配置归一化与校验；
 * - 用户端分账明细汇总（自购/分享/团长等角色、已结算/待结算/已撤销口径、提现打款记录）。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const wechatProfitSharing = require('../src/integrations/wechatProfitSharing');
const profitSharing = require('../src/services/profitSharing');

function genKey() {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return privateKey.export({ type: 'pkcs8', format: 'pem' });
}

const PAY_CFG = {
  mchId: '1900000109', appId: 'wx-test', apiV3Key: 'k'.repeat(32),
  certSerialNo: 'SERIAL123456', privateKey: genKey(), apiBase: 'https://api.mch.weixin.qq.com'
};

test('微信支付分账：配置校验与脱敏描述', () => {
  const miss = wechatProfitSharing.missingFields({ wechatPay: {} });
  assert.ok(miss.some(x => x.includes('WECHAT_PAY_MCH_ID')));
  assert.equal(wechatProfitSharing.isConfigured({ wechatPay: {} }), false);
  assert.equal(wechatProfitSharing.isConfigured({ wechatPay: PAY_CFG }), true);
  const desc = wechatProfitSharing.describeConfig({ wechatPay: PAY_CFG });
  assert.equal(desc.configured, true);
  assert.equal(desc.product, 'profitsharing');
  assert.ok(!desc.mchId.includes('1900000109'));
  assert.ok(!JSON.stringify(desc).includes(PAY_CFG.privateKey.slice(0, 30)));
});

test('微信支付分账：请求签名与接口路径参数正确', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200, text: async () => JSON.stringify({ order_id: '300001', state: 'PROCESSING' }) };
  };
  const res = await wechatProfitSharing.createShareOrder({ wechatPay: PAY_CFG }, {
    outOrderNo: 'PS202612240001', transactionId: '4200001234202612241234567890',
    receivers: [{ type: 'PERSONAL_OPENID', account: 'oTestOpenid001', amount: 120, description: '分享佣金' }]
  }, { fetchImpl });
  assert.equal(res.state, 'PROCESSING');
  assert.equal(calls.length, 1);
  assert.ok(calls[0].url.endsWith('/v3/profitsharing/orders'));
  assert.equal(calls[0].init.method, 'POST');
  assert.match(calls[0].init.headers.Authorization, /^WECHATPAY2-SHA256-RSA2048 mchid="1900000109",nonce_str="[a-f0-9]+",signature="[^"]+",timestamp="\d+",serial_no="SERIAL123456"$/);
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.transaction_id, '4200001234202612241234567890');
  assert.equal(body.out_order_no, 'PS202612240001');
  assert.deepEqual(body.receivers[0], { type: 'PERSONAL_OPENID', account: 'oTestOpenid001', amount: 120, description: '分享佣金' });
  assert.equal(body.unfreeze_unsplit, true);

  // 接收方添加 / 查询 / 完结
  await wechatProfitSharing.addReceiver({ wechatPay: PAY_CFG }, { type: 'MERCHANT_ID', account: '1900000109', name: '平台分账' }, { fetchImpl });
  assert.ok(calls[1].url.endsWith('/v3/profitsharing/receivers/add'));
  await wechatProfitSharing.queryShareOrder({ wechatPay: PAY_CFG }, { outOrderNo: 'PS202612240001', transactionId: '420000123' }, { fetchImpl });
  assert.ok(calls[2].url.includes('/v3/profitsharing/orders/PS202612240001?transaction_id=420000123'));
  assert.equal(calls[2].init.method, 'GET');
  await wechatProfitSharing.finishShareOrder({ wechatPay: PAY_CFG }, { outOrderNo: 'PS202612240001', transactionId: '420000123' }, { fetchImpl });
  assert.ok(calls[3].url.endsWith('/v3/profitsharing/orders/PS202612240001/finish'));

  await assert.rejects(() => wechatProfitSharing.createShareOrder({ wechatPay: PAY_CFG }, { outOrderNo: 'bad', transactionId: 't', receivers: [{ type: 'PERSONAL_OPENID', account: 'o1', amount: 1 }] }, { fetchImpl }), /6-32/);
  await assert.rejects(() => wechatProfitSharing.addReceiver({ wechatPay: PAY_CFG }, { type: 'BAD', account: 'x' }, { fetchImpl }), /类型不合法/);
});

test('分账配置归一化：接收方去重与非法值拦截', () => {
  const recs = profitSharing.normalizeReceivers([
    { role: 'promoter', type: 'PERSONAL_OPENID', account: 'o1', name: '推客甲' },
    { role: 'promoter', type: 'PERSONAL_OPENID', account: 'o1', name: '重复' },
    { role: 'partner', type: 'MERCHANT_ID', account: '1900000109', description: '合作方' }
  ]);
  assert.equal(recs.length, 2);
  assert.equal(recs[0].role, 'promoter');
  assert.throws(() => profitSharing.normalizeReceivers([{ role: 'boss', type: 'MERCHANT_ID', account: '1' }]), /角色不合法/);
  assert.throws(() => profitSharing.normalizeReceivers([{ role: 'promoter', type: 'X', account: '1' }]), /类型不合法/);
  assert.throws(() => profitSharing.normalizeReceivers([{ role: 'promoter', type: 'MERCHANT_ID', account: '' }]), /不能为空/);
  const cfg = profitSharing.normalizeConfig({ enabled: true, mode: 'bad' });
  assert.equal(cfg.mode, 'manual');
  assert.equal(cfg.enabled, true);
});

test('分账接收方绑定：提现时主动绑定微信账户，封禁自动移出', async () => {
  const docs = new Map();
  const users = new Map([
    ['u_ok', { id: 'u_ok', opened: true, realNameVerified: true, openid: 'oOpenidForReceiver001', riskStatus: 'normal' }],
    ['u_unreal', { id: 'u_unreal', opened: true, realNameVerified: false, openid: 'oOpenidForReceiver003', riskStatus: 'normal' }],
    ['u_blocked', { id: 'u_blocked', opened: true, realNameVerified: true, openid: 'oOpenidForReceiver002', riskStatus: 'banned' }]
  ]);
  const store = {
    get: async (table, id) => {
      if (table === 'users') return users.get(id) || null;
      if (table === 'system_params' && id === 'profit_sharing') return { _v: 1, value: { enabled: true, mode: 'manual', autoPayoutEnabled: false, receivers: [] } };
      return docs.get(`${table}:${id}`) || null;
    },
    insert: async (table, id, doc) => { const d = { ...doc, id, _v: 1 }; docs.set(`${table}:${id}`, d); return d; },
    update: async (table, id, patch, opts = {}) => {
      const key = `${table}:${id}`;
      const old = docs.get(key) || { id };
      if (opts.expectedVersion != null && old._v !== opts.expectedVersion) throw new Error('version conflict');
      const d = { ...old, ...patch, id, _v: (old._v || 1) + 1 };
      docs.set(key, d);
      return d;
    }
  };
  const ctx = { store, config: { wechatPay: PAY_CFG } };
  const calls = [];
  const origAdd = wechatProfitSharing.addReceiver;
  const origRemove = wechatProfitSharing.removeReceiver;
  wechatProfitSharing.addReceiver = async (cfg, receiver) => { calls.push(['add', receiver]); return { type: receiver.type, account: receiver.account }; };
  wechatProfitSharing.removeReceiver = async (cfg, receiver) => { calls.push(['remove', receiver]); return {}; };
  try {
    // 未绑定前状态为未绑定
    const before = await profitSharing.getReceiverStatus(ctx, users.get('u_ok'));
    assert.equal(before.bound, false);
    assert.equal(before.required, true);

    // 提现时主动绑定：调用微信添加接收方并记录已绑定
    const r1 = await profitSharing.bindReceiverForWithdraw(ctx, users.get('u_ok'));
    assert.equal(r1.ok, true);
    assert.equal(r1.bound, true);
    assert.equal(r1.receiver.status, 'added');
    assert.equal(calls[0][0], 'add');
    assert.equal(calls[0][1].type, 'PERSONAL_OPENID');
    assert.equal(calls[0][1].account, 'oOpenidForReceiver001');
    assert.ok(!r1.receiver.openidMask.includes('oOpenidForReceiver001'), '记录中 openid 需脱敏');
    assert.equal(docs.get('profit_sharing_receivers:u_ok').reason, 'withdraw_bind');

    // 重复绑定幂等：不再调用微信接口
    const rAgain = await profitSharing.bindReceiverForWithdraw(ctx, users.get('u_ok'));
    assert.equal(rAgain.already, true);
    assert.equal(calls.length, 1);

    // 未实名不可绑定
    await assert.rejects(() => profitSharing.bindReceiverForWithdraw(ctx, users.get('u_unreal')), /实名/);
    // 封禁用户不可绑定
    await assert.rejects(() => profitSharing.bindReceiverForWithdraw(ctx, users.get('u_blocked')), /风控/);
    assert.equal(calls.length, 1, '未实名/封禁用户不应调用微信绑定接口');

    const r2 = await profitSharing.removePromoterReceiverOnBan(ctx, 'u_ok');
    assert.equal(r2.ok, true);
    assert.equal(r2.record.status, 'removed');
    assert.equal(calls[1][0], 'remove');
    assert.equal(calls[1][1].account, 'oOpenidForReceiver001');
    const afterRemove = await profitSharing.getReceiverStatus(ctx, users.get('u_ok'));
    assert.equal(afterRemove.bound, false, '封禁移出后不再视为已绑定');

    // 微信侧已存在同类接收方时视为添加成功；微信侧不存在接收方时移出也视为成功
    wechatProfitSharing.addReceiver = async () => { const err = new Error('exists'); err.wechatCode = 'RECEIVER_EXIST'; throw err; };
    const rRe = await profitSharing.bindReceiverForWithdraw(ctx, users.get('u_ok'));
    assert.equal(rRe.bound, true);
    wechatProfitSharing.removeReceiver = async () => { const err = new Error('not exist'); err.wechatCode = 'RECEIVER_NOT_EXIST'; throw err; };
    const r3 = await profitSharing.removePromoterReceiverOnBan(ctx, 'u_ok');
    assert.equal(r3.ok, true, '微信侧已不存在接收方也应标记移出成功');
  } finally {
    wechatProfitSharing.addReceiver = origAdd;
    wechatProfitSharing.removeReceiver = origRemove;
  }
});

test('用户分账总览：按订单角色汇总分账明细与提现记录', async () => {
  const now = Date.now();
  const orders = [
    {
      id: 'o1', orderNo: 'ORD-1', buyerId: 'u1', sharerId: 'u2', productTitle: '同款到手价测试耳机', platform: '京东',
      status: 'credited', createdAt: now - 5000, creditedAt: now - 1000,
      commissionSnapshot: { roles: [{ userId: 'u1', type: 'buyer_self', beans: 300 }, { userId: 'u2', type: 'share', beans: 120 }] }
    },
    {
      id: 'o2', orderNo: 'ORD-2', buyerId: 'u1', sharerId: 'u2', productTitle: '退款测试商品', platform: '淘宝',
      status: 'refunded', createdAt: now - 9000,
      commissionSnapshot: { roles: [{ userId: 'u1', type: 'buyer_self', beans: 200 }] }
    },
    {
      id: 'o3', orderNo: 'ORD-3', buyerId: 'u2', sharerId: 'u3', leaderId: 'u1', productTitle: '待结算测试商品', platform: '美团',
      status: 'pending_review', createdAt: now - 3000,
      commissionSnapshot: { roles: [{ userId: 'u1', type: 'share', beans: 80 }] }
    },
    {
      id: 'o4', orderNo: 'ORD-4', buyerId: 'u2', sharerId: 'u3', leaderId: 'u1', productTitle: '团长津贴测试', platform: '美团',
      status: 'credited', createdAt: now - 2000, creditedAt: now - 500,
      commissionSnapshot: { roles: [{ userId: 'u1', type: 'leader_award', beans: 50 }] }
    }
  ];
  const store = {
    get: async (table, id) => (table === 'system_params' && id === 'profit_sharing'
      ? { value: { enabled: true, mode: 'auto', autoPayoutEnabled: true, autoPayoutMaxCents: 20000, receivers: [{ role: 'promoter', type: 'PERSONAL_OPENID', account: 'o1' }], note: '测试配置' } }
      : null),
    findBy: async (table, field, val) => {
      if (table === 'orders') return orders.filter(o => o[field] === val);
      if (table === 'withdraws' && field === 'userId') return [{ id: 'w1', userId: val, amountCents: 2000, netCents: 1980, status: 'paid', autoPayout: true, payoutChannel: 'wechat_transfer', createdAt: now - 4000, paidAt: now - 3500 }];
      return [];
    }
  };
  const ctx = { store, config: { wechatPay: {} } };
  const u1 = { id: 'u1', isLeader: true };
  const res = await profitSharing.userOverview(ctx, u1);
  assert.equal(res.config.enabled, true);
  assert.equal(res.config.modeLabel, '自动分账');
  assert.equal(res.config.autoPayoutEnabled, true);
  assert.equal(res.config.autoPayoutReady, false, '未配置微信支付凭证时自动打款不可用');
  assert.equal(res.summary.recordsCount, 4);
  assert.equal(res.summary.totalBeans, 350, '已结算：自购300 + 团长津贴50');
  assert.equal(Number(res.summary.totalYuan), 3.5);
  assert.equal(res.summary.pendingBeans, 80, '待结算分享佣金 80');
  const refunded = res.records.find(r => r.orderId === 'o2');
  assert.equal(refunded.statusLabel, '已撤销');
  assert.equal(refunded.beans, 0, '退款订单分账金额按 0 展示');
  assert.equal(res.records.find(r => r.orderId === 'o3').roleLabel, '分享佣金');
  assert.equal(res.records.find(r => r.orderId === 'o4').roleLabel, '团长津贴');
  assert.equal(res.payouts.length, 1);
  assert.equal(res.payouts[0].statusLabel, '已到账');
  assert.equal(res.payouts[0].auto, true);
  assert.equal(Number(res.payouts[0].amountYuan), 20);
});
