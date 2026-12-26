'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const wechatTransfer = require('../src/integrations/wechatTransfer');
const withdrawSvc = require('../src/services/withdraw');
const adminSvc = require('../src/services/admin');

process.env.HTTP_LOG = '0';
process.env.JOBS_ENABLED = 'false';

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'cps-wx-transfer-')); }

function makeKeys() {
  return crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
}

function encryptNotify(obj, apiV3Key, aad = 'wechat-transfer') {
  const nonce = crypto.randomBytes(6).toString('hex');
  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(apiV3Key, 'utf8'), Buffer.from(nonce, 'utf8'));
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    algorithm: 'AEAD_AES_256_GCM',
    ciphertext: Buffer.concat([encrypted, tag]).toString('base64'),
    associated_data: aad,
    nonce,
    original_type: 'mch_payment'
  };
}

async function makeApp(t, extra = {}) {
  const keys = makeKeys();
  const app = await createApp({
    NODE_ENV: 'test', DB_DRIVER: 'file', DATA_DIR: tmpDir(), HOST: '127.0.0.1', PORT: '0',
    APP_SECRET: 'test-app-secret-0123456789abcdef', SEED_ADMIN_USERNAME: 'admin', SEED_ADMIN_PASSWORD: '123456',
    REQUIRE_SIGNED_WRITES: 'true', COOKIE_SECURE: 'false',
    RATE_LIMIT_GLOBAL: '200000', RATE_LIMIT_LOGIN: '2000', RATE_LIMIT_USER_WRITE: '50000', RATE_LIMIT_ADMIN_WRITE: '50000',
    WECHAT_PAY_MCH_ID: '1900000109',
    WECHAT_PAY_APP_ID: 'wxtestapp',
    WECHAT_PAY_CERT_SERIAL: 'SERIAL1234567890',
    WECHAT_PAY_PRIVATE_KEY: keys.privateKey,
    WECHAT_PAY_PLATFORM_PUBLIC_KEY: keys.publicKey,
    WECHAT_PAY_API_V3_KEY: '12345678901234567890123456789012',
    WECHAT_PAY_TRANSFER_SCENE_ID: '1000',
    WECHAT_PAY_TRANSFER_NOTIFY_URL: 'https://example.com/api/webhooks/wechat-transfer',
    WECHAT_PAY_API_BASE: 'https://mock.wxpay.test',
    ...extra
  });
  t.after(async () => { await app.close(); });
  return { app, keys };
}

async function seedWithdraw(app, id, amountCents, opts = {}) {
  const userId = opts.userId || 'u_wx_1';
  const store = app.store;
  if (!(await store.get('users', userId))) {
    await store.insert('users', userId, {
      id: userId, openid: opts.openid !== undefined ? opts.openid : 'openid_test_1',
      nickname: '微信打款测试用户', role: 'normal', createdAt: Date.now(), updatedAt: Date.now()
    });
    await store.insert('gold_bean_accounts', userId, {
      userId, availableBeans: 0, pendingBeans: 0, frozenBeans: 0, totalEarnedBeans: 0, totalExchangedBeans: 0, createdAt: Date.now()
    });
    await store.insert('cash_accounts', userId, {
      userId, availableCents: 0, frozenCents: amountCents, totalWithdrawnCents: 0, totalExchangedCents: 0, createdAt: Date.now()
    });
  } else {
    const acc = await store.get('cash_accounts', userId);
    await store.update('cash_accounts', userId, { frozenCents: (acc.frozenCents || 0) + amountCents, updatedAt: Date.now() }, { expectedVersion: acc._v });
  }
  const now = Date.now();
  return store.insert('withdraws', id, {
    userId, amountCents, netCents: amountCents, taxCents: 0, taxYear: 2026, payoutMethod: 'wechat',
    status: 'approved', applyChannel: 'user', requestId: `req_${id}`,
    timeline: [{ status: 'submitted', label: '申请提交', at: now }, { status: 'approved', label: '自动审核通过', at: now }],
    createdAt: now, updatedAt: now
  });
}

test('微信转账配置状态/开关校验：缺参数不可开启，配置完整后可开启', async (t) => {
  const emptyCfg = {};
  assert.equal(wechatTransfer.isConfigured(emptyCfg), false);
  const miss = wechatTransfer.missingFields(emptyCfg);
  assert.ok(miss.some((x) => x.includes('WECHAT_PAY_MCH_ID')));
  assert.ok(miss.some((x) => x.includes('WECHAT_PAY_PRIVATE_KEY')));
  assert.ok(miss.some((x) => x.includes('WECHAT_PAY_TRANSFER_SCENE_ID')));

  const { app } = await makeApp(t);
  assert.equal(wechatTransfer.isConfigured(app.config), true);
  const desc = wechatTransfer.describeConfig(app.config);
  assert.equal(desc.configured, true);
  assert.deepEqual(desc.missing, []);
  assert.ok(desc.mchId.includes('****'), '商户号应脱敏展示');
  assert.ok(!JSON.stringify(desc).includes('PRIVATE KEY'), '不得返回私钥内容');

  const actor = { type: 'admin', id: 'admin_test', name: '测试管理员', role: 'super_admin' };
  const rules0 = await adminSvc.updateWithdrawRules(app.ctx, actor, {});
  assert.equal(rules0.rules.autoPayoutEnabled, false, '默认关闭自动打款');
  assert.equal(rules0.rules.autoPayoutMaxCents, 50000);

  // 缺参数时开启应被拒绝
  const backup = app.config.wechatPay.mchId;
  app.config.wechatPay.mchId = '';
  await assert.rejects(
    () => adminSvc.updateWithdrawRules(app.ctx, actor, { autoPayoutEnabled: true }),
    (e) => /配置微信支付参数/.test(e.message) && /WECHAT_PAY_MCH_ID/.test(e.message)
  );
  app.config.wechatPay.mchId = backup;

  const rules1 = await adminSvc.updateWithdrawRules(app.ctx, actor, { autoPayoutEnabled: true, autoPayoutMaxCents: 30000 });
  assert.equal(rules1.rules.autoPayoutEnabled, true);
  assert.equal(rules1.rules.autoPayoutMaxCents, 30000);
});

test('自动打款：核销提现、签名请求、税务台账与到账通知；关闭开关后跳过', async (t) => {
  const { app } = await makeApp(t);
  const actor = { type: 'admin', id: 'admin_test', name: '测试管理员', role: 'super_admin' };
  await adminSvc.updateWithdrawRules(app.ctx, actor, { autoPayoutEnabled: true, autoPayoutMaxCents: 50000 });

  // 开关关闭时跳过
  const rulesDoc = await app.store.get('system_params', 'withdraw_rules');
  await app.store.update('system_params', 'withdraw_rules', {
    value: { ...rulesDoc.value, autoPayoutEnabled: false }
  }, { expectedVersion: rulesDoc._v });
  const skipRes = await withdrawSvc.runAutoWechatPayout(app.ctx);
  assert.equal(skipRes.skipped, true);
  assert.equal(skipRes.reason, 'auto_payout_disabled');
  await adminSvc.updateWithdrawRules(app.ctx, actor, { autoPayoutEnabled: true });

  const wid = 'wd_auto_test_0001';
  await seedWithdraw(app, wid, 1000);
  const captured = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    captured.push({ url: String(url), method: init.method, headers: init.headers, rawBody: init.body || '', body: init.body ? JSON.parse(init.body) : null });
    return {
      ok: true, status: 200,
      text: async () => JSON.stringify({
        out_bill_no: wid, transfer_bill_no: '133000000000000000000001',
        state: 'SUCCESS', create_time: '2026-12-23T10:00:00+08:00'
      })
    };
  };
  try {
    const res = await withdrawSvc.runAutoWechatPayout(app.ctx);
    assert.equal(res.skipped, false, JSON.stringify(res));
    assert.equal(res.paid, 1, JSON.stringify(res));
    assert.equal(captured.length, 1);
    assert.equal(captured[0].method, 'POST');
    assert.equal(captured[0].url, 'https://mock.wxpay.test/v3/fund-app/mch-transfer/transfer-bills');
    assert.equal(captured[0].body.out_bill_no, wid);
    assert.equal(captured[0].body.openid, 'openid_test_1');
    assert.equal(captured[0].body.transfer_amount, 1000);
    assert.equal(captured[0].body.transfer_scene_id, '1000');
    assert.equal(captured[0].body.appid, 'wxtestapp');
    // 校验 V3 请求签名（商户私钥签名，用对应公钥验证）
    const auth = captured[0].headers.Authorization;
    const m = /^WECHATPAY2-SHA256-RSA2048 mchid="([^"]+)",nonce_str="([^"]+)",signature="([^"]+)",timestamp="([^"]+)",serial_no="([^"]+)"$/.exec(auth);
    assert.ok(m, auth);
    assert.equal(m[1], '1900000109');
    assert.equal(m[5], 'SERIAL1234567890');
    const appPublicKey = crypto.createPublicKey(app.config.wechatPay.privateKey);
    const msg = `POST\n/v3/fund-app/mch-transfer/transfer-bills\n${m[4]}\n${m[2]}\n${captured[0].rawBody}\n`;
    const ok = crypto.createVerify('RSA-SHA256').update(msg, 'utf8').verify(appPublicKey, m[3], 'base64');
    assert.equal(ok, true, 'V3 签名应可验证');

    const w = await app.store.get('withdraws', wid);
    assert.equal(w.status, 'paid');
    assert.equal(w.payoutChannel, 'wechat_transfer');
    assert.equal(w.payChannelTxnId, '133000000000000000000001');
    assert.equal(w.paidAmountCents, 1000);
    assert.equal(w.wechatTransferState, 'SUCCESS');
    const cash = await app.store.get('cash_accounts', 'u_wx_1');
    assert.equal(cash.frozenCents, 0);
    assert.equal(cash.totalWithdrawnCents, 1000);
    const ledger = await app.store.get('tax_records', 'u_wx_1:2026');
    assert.equal(ledger.cumIncomeCents, 1000);
    const ntf = (await app.store.findBy('notifications', 'userId', 'u_wx_1')).find((x) => x.type === 'withdraw_paid');
    assert.ok(ntf, '应写入到账通知');

    // 已支付后再次执行：不重复打款
    const again = await withdrawSvc.runAutoWechatPayout(app.ctx);
    assert.equal(again.processed, 0, JSON.stringify(again));
    assert.equal(captured.length, 1);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('自动打款：WAIT_USER_CONFIRM 保持打款中 → 轮询查询成功；明确失败解冻退回；缺少 openid 阻断', async (t) => {
  const { app } = await makeApp(t);
  const actor = { type: 'admin', id: 'admin_test', name: '测试管理员', role: 'super_admin' };
  await adminSvc.updateWithdrawRules(app.ctx, actor, { autoPayoutEnabled: true, autoPayoutMaxCents: 50000 });

  const widWait = 'wd_auto_wait_0002';
  await seedWithdraw(app, widWait, 2000);
  let queryState = 'SUCCESS';
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (init.method === 'POST') {
      return {
        ok: true, status: 200,
        text: async () => JSON.stringify({ out_bill_no: widWait, transfer_bill_no: 'TB_WAIT_1', state: 'WAIT_USER_CONFIRM' })
      };
    }
    assert.ok(u.includes('/v3/fund-app/mch-transfer/transfer-bills/out-bill-no/' + widWait), u);
    return {
      ok: true, status: 200,
      text: async () => JSON.stringify({ out_bill_no: widWait, transfer_bill_no: 'TB_WAIT_1', state: queryState })
    };
  };
  try {
    const r1 = await withdrawSvc.runAutoWechatPayout(app.ctx);
    assert.equal(r1.processing, 1, JSON.stringify(r1));
    let w = await app.store.get('withdraws', widWait);
    assert.equal(w.status, 'paying');
    assert.equal(w.outBillNo, widWait);
    assert.equal(w.wechatTransferState, 'WAIT_USER_CONFIRM');
    assert.ok(w.timeline.some((x) => x.label.includes('微信打款')), '应记录发起打款时间线');

    const r2 = await withdrawSvc.runAutoWechatPayout(app.ctx);
    assert.equal(r2.paid, 1, JSON.stringify(r2));
    w = await app.store.get('withdraws', widWait);
    assert.equal(w.status, 'paid');
    assert.equal(w.payChannelTxnId, 'TB_WAIT_1');
  } finally {
    globalThis.fetch = origFetch;
  }

  // 明确失败（HTTP 400 参数/账户错误）→ 置为失败并解冻退回
  const widFail = 'wd_auto_fail_0003';
  await seedWithdraw(app, widFail, 1500);
  globalThis.fetch = async () => ({
    ok: false, status: 400,
    text: async () => JSON.stringify({ code: 'PARAM_ERROR', message: '转账场景参数不合法' })
  });
  try {
    const cash0 = await app.store.get('cash_accounts', 'u_wx_1');
    const r = await withdrawSvc.runAutoWechatPayout(app.ctx);
    assert.equal(r.failed, 1, JSON.stringify(r));
    const w = await app.store.get('withdraws', widFail);
    assert.equal(w.status, 'failed');
    assert.ok(String(w.failReason).includes('微信支付接口错误'));
    const cash1 = await app.store.get('cash_accounts', 'u_wx_1');
    // 驳回/失败退回：之前已打款 2000 的冻结已清零，本次 1500 解冻回可用余额
    assert.equal(cash1.frozenCents, 0);
    assert.equal(cash1.availableCents, (cash0.availableCents || 0) + 1500);
  } finally {
    globalThis.fetch = origFetch;
  }

  // 缺少 openid：不发起转账，标记阻断原因等待人工处理
  const widBlocked = 'wd_auto_block_0004';
  await seedWithdraw(app, widBlocked, 1200, { userId: 'u_wx_noopen', openid: '' });
  let called = 0;
  globalThis.fetch = async () => { called += 1; throw new Error('不应发起请求'); };
  try {
    const r = await withdrawSvc.runAutoWechatPayout(app.ctx);
    assert.equal(r.skippedCount >= 1, true, JSON.stringify(r));
    assert.equal(called, 0);
    const w = await app.store.get('withdraws', widBlocked);
    assert.equal(w.status, 'approved');
    assert.ok(String(w.autoPayoutBlockedReason).includes('openid'));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('微信打款回调：验签 + AES-GCM 解密 + 更新提现状态；错误签名拒绝', async (t) => {
  const { app, keys } = await makeApp(t);
  const addr = await app.listen(0, '127.0.0.1');
  const wid = 'wd_auto_notify_0005';
  await seedWithdraw(app, wid, 1000);
  const apiV3Key = app.config.wechatPay.apiV3Key;
  const resource = encryptNotify({
    out_bill_no: wid, transfer_bill_no: 'TB_NOTIFY_1', state: 'SUCCESS', fail_reason: ''
  }, apiV3Key);
  const rawBody = JSON.stringify({ id: 'evt_test_1', event_type: 'MCHTRANSFER.BILL.FINISHED', resource });
  const ts = String(Math.floor(Date.now() / 1000));
  const nonce = 'notify_nonce_001';
  const sign = (body) => crypto.createSign('RSA-SHA256').update(`${ts}\n${nonce}\n${body}\n`, 'utf8').sign(keys.privateKey, 'base64');
  const headers = {
    'wechatpay-timestamp': ts,
    'wechatpay-nonce': nonce,
    'wechatpay-signature': sign(rawBody),
    'wechatpay-serial': 'SERIAL1234567890'
  };
  const evt = wechatTransfer.parseNotify(app.config, headers, rawBody);
  assert.equal(evt.outBillNo, wid);
  assert.equal(evt.state, 'SUCCESS');
  assert.equal(evt.transferBillNo, 'TB_NOTIFY_1');

  assert.throws(() => wechatTransfer.parseNotify(app.config, { ...headers, 'wechatpay-signature': sign(rawBody + 'tamper') }, rawBody), /验签失败/);

  const applied = await withdrawSvc.applyWechatTransferEvent(app.ctx, evt);
  assert.equal(applied.ok, true);
  assert.equal(applied.status, 'paid');
  const w = await app.store.get('withdraws', wid);
  assert.equal(w.status, 'paid');
  assert.equal(w.payChannelTxnId, 'TB_NOTIFY_1');

  // 未知商户单号从 webhook 以成功 ACK 结束微信重试，同时写入可人工处理的持久化死信。
  const unknownResource = encryptNotify({ out_bill_no: 'wd_unknown_notify_0006', transfer_bill_no: 'TB_UNKNOWN', state: 'SUCCESS' }, apiV3Key);
  const unknownRaw = JSON.stringify({ id: 'evt_unknown_1', event_type: 'MCHTRANSFER.BILL.FINISHED', resource: unknownResource });
  const unknownTs = String(Math.floor(Date.now() / 1000));
  const unknownNonce = 'notify_nonce_unknown_1';
  const unknownHeaders = {
    'wechatpay-timestamp': unknownTs, 'wechatpay-nonce': unknownNonce,
    'wechatpay-signature': crypto.createSign('RSA-SHA256').update(`${unknownTs}\n${unknownNonce}\n${unknownRaw}\n`, 'utf8').sign(keys.privateKey, 'base64'),
    'wechatpay-serial': 'SERIAL1234567890'
  };
  const unknownResponse = await fetch(`${addr.url}/api/webhooks/wechat-transfer`, { method: 'POST', headers: { 'content-type': 'application/json', ...unknownHeaders }, body: unknownRaw });
  assert.equal(unknownResponse.status, 200);
  const dead = await app.store.get('dead_letters', 'wechat_transfer_unknown:wd_unknown_notify_0006');
  assert.ok(dead && dead.status === 'pending');

  // 幂等：重复回调不重复入账
  const again = await withdrawSvc.applyWechatTransferEvent(app.ctx, evt);
  assert.equal(again.idempotent, true);
  const cash = await app.store.get('cash_accounts', 'u_wx_1');
  assert.equal(cash.totalWithdrawnCents, 1000);
  const ledger = await app.store.get('tax_records', 'u_wx_1:2026');
  assert.equal(ledger.cumIncomeCents, 1000);
});
