'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const claims = require('../src/services/claims');

function makeStore(products = {}) {
  const tables = {
    products: new Map(Object.entries(products)),
    claims: new Map(),
    click_logs: new Map()
  };
  return {
    async get(t, id) { return (tables[t] && tables[t].get(id)) || null; },
    async insert(t, id, doc) {
      if (!tables[t]) tables[t] = new Map();
      if (tables[t].has(id)) { const e = new Error('conflict'); e.code = 'CONFLICT'; throw e; }
      tables[t].set(id, doc);
      return doc;
    },
    async update(t, id, patch) {
      if (!tables[t] || !tables[t].has(id)) return null;
      const next = Object.assign({}, tables[t].get(id), patch);
      tables[t].set(id, next);
      return next;
    },
    async findBy(t, field, val) {
      return Array.from((tables[t] || new Map()).values()).filter(d => d && d[field] === val);
    },
    _tables: tables
  };
}

const LINK_A = 'https://coupon.m.jd.com/coupons/show.action?linkKey=TESTA';
const LINK_B = 'https://coupon.m.jd.com/coupons/show.action?linkKey=TESTB';

function sampleProduct() {
  return {
    id: 'jd_coupon_test_1',
    status: 'active',
    scene: 'ec',
    platform: '京东',
    channelKey: 'jd',
    title: '测试抽纸 3 包',
    couponList: [
      { discountCents: 500, quotaCents: 2000, link: LINK_A },
      { discountCents: 700, quotaCents: 3900, link: LINK_B }
    ]
  };
}

test('电商优惠券领取：幂等记录 + 我的领券可按商品查询', async () => {
  const store = makeStore({ jd_coupon_test_1: sampleProduct() });
  const ctx = { store };
  const user = { id: 'usr_cp_test_1' };

  const first = await claims.claimProductCoupon(ctx, user, 'jd_coupon_test_1', { link: LINK_A });
  assert.equal(first.ok, true);
  assert.equal(first.already, false);
  assert.equal(first.claim.kind, 'coupon');
  assert.equal(first.claim.couponKey, LINK_A);
  assert.equal(first.claim.couponLink, LINK_A);
  assert.equal(first.claim.discountCents, 500);
  assert.equal(first.claim.quotaCents, 2000);
  assert.equal(first.claim.status, 'claimed');

  // 重复领取同一张券：返回已领取，不新增记录
  const second = await claims.claimProductCoupon(ctx, user, 'jd_coupon_test_1', { link: LINK_A });
  assert.equal(second.already, true);
  const all = await claims.listUserClaims(ctx, user, { kind: 'coupon', productId: 'jd_coupon_test_1' });
  assert.equal(all.total, 1);
  assert.equal(all.items[0].couponKey, LINK_A);

  // 同一商品另一张券：独立记录
  const other = await claims.claimProductCoupon(ctx, user, 'jd_coupon_test_1', { link: LINK_B });
  assert.equal(other.already, false);
  const all2 = await claims.listUserClaims(ctx, user, { kind: 'coupon', productId: 'jd_coupon_test_1' });
  assert.equal(all2.total, 2);

  // 非商品券链接拒绝
  await assert.rejects(
    () => claims.claimProductCoupon(ctx, user, 'jd_coupon_test_1', { link: 'https://evil.example.com/x' }),
    /优惠券不存在|不支持/
  );
});

test('领券后去下单：转链记录合并到已领券记录，不重复堆积且保留点击凭证', async () => {
  const store = makeStore({ jd_coupon_test_1: sampleProduct() });
  const ctx = { store };
  const user = { id: 'usr_cp_test_2' };
  await claims.claimProductCoupon(ctx, user, 'jd_coupon_test_1', { link: LINK_A });
  const token = 'ct_coupon_use_000001';
  await store.insert('click_logs', token, {
    userId: user.id, productId: 'jd_coupon_test_1', platform: '京东', sid: token,
    createdAt: Date.now()
  });
  const merged = await claims.recordLinkClaim(ctx, user, {
    ok: true,
    clickToken: token,
    productId: 'jd_coupon_test_1',
    platform: '京东',
    title: '测试抽纸 3 包',
    linkMode: 'mini_program',
    actionType: 'direct',
    actionLabel: '去京东购买',
    targetAppId: 'wx91d27dbf599dff74',
    miniPath: 'pages/item/index?id=1',
    source: 'jituike_ecommerce'
  }, { kind: 'product', productId: 'jd_coupon_test_1' });
  assert.equal(merged.kind, 'coupon');
  assert.equal(merged.clickToken, token);
  assert.equal(merged.linkMode, 'mini_program');
  assert.equal(merged.couponKey, LINK_A);
  const list = await claims.listUserClaims(ctx, user, { productId: 'jd_coupon_test_1' });
  assert.equal(list.total, 1);
  assert.equal(list.items[0].clickToken, token);

  // 同一商品再次转链：仍合并为一条，更新点击凭证
  const token2 = 'ct_coupon_use_000002';
  await store.insert('click_logs', token2, {
    userId: user.id, productId: 'jd_coupon_test_1', platform: '京东', sid: token2,
    createdAt: Date.now()
  });
  const again = await claims.recordLinkClaim(ctx, user, {
    ok: true, clickToken: token2, productId: 'jd_coupon_test_1', platform: '京东',
    title: '测试抽纸 3 包', linkMode: 'mini_program', source: 'jituike_ecommerce'
  }, { kind: 'product', productId: 'jd_coupon_test_1' });
  assert.equal(again.id, merged.id);
  const list2 = await claims.listUserClaims(ctx, user, { productId: 'jd_coupon_test_1' });
  assert.equal(list2.total, 1);
  assert.equal(list2.items[0].clickToken, token2);
});
