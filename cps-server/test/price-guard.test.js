'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const guard = require('../src/services/priceGuard');

test('价格治理：美团会员/神券基准价计算与显式核验价优先', () => {
  assert.equal(guard.isMeituanComparable({ channelKey: 'meituan', platform: '美团' }, '美团'), true);
  assert.equal(guard.isMeituanComparable({ channelKey: 'jd', platform: '京东' }, '京东'), false);
  // 默认 5% 折算：¥100 → 会员/神券基准 ¥95
  assert.equal(guard.memberBenchmarkCents({ priceCents: 10000 }, null), 9500);
  // 策略可配置
  assert.equal(guard.memberBenchmarkCents({ priceCents: 10000 }, { meituanMemberDiscountBps: 800 }), 9200);
  // 显式采样/核验的美团会员实付价优先（不得高于团购价）
  assert.equal(guard.memberBenchmarkCents({ priceCents: 10000, meituanMemberPriceCents: 8800 }, { meituanMemberDiscountBps: 500 }), 8800);
  assert.equal(guard.memberBenchmarkCents({ priceCents: 10000, meituanMemberPriceCents: 12000 }, { meituanMemberDiscountBps: 500 }), 9500);
});

test('价格治理：推荐位仅允许到手价低于美团会员/神券基准价的商品', () => {
  const product = { id: 'p1', channelKey: 'meituan', platform: '美团', priceCents: 10000 };
  const ON = { meituanPriceGuardEnabled: true };
  // 默认策略（未显式开启）不隐藏商品，避免目录/列表商品量骤降
  const byDefault = guard.evaluatePriceGuard({ product, platformLabel: '美团', priceCents: 10000, rebateCents: 0, policy: {}, userEligible: true });
  assert.equal(byDefault.recommendable, true);
  // 到手价 94 元 < 基准 95 元 → 可推荐
  const pass = guard.evaluatePriceGuard({ product, platformLabel: '美团', priceCents: 10000, rebateCents: 600, policy: ON, userEligible: true });
  assert.equal(pass.finalPriceCents, 9400);
  assert.equal(pass.priceVerdict, 'pass');
  assert.equal(pass.recommendable, true);
  // 到手价 96 元 > 基准 95 元 → 推荐位隐藏
  const fail = guard.evaluatePriceGuard({ product, platformLabel: '美团', priceCents: 10000, rebateCents: 400, policy: ON, userEligible: true });
  assert.equal(fail.finalPriceCents, 9600);
  assert.equal(fail.priceVerdict, 'fail');
  assert.equal(fail.recommendable, false);
  // 到手价与美团基准价持平也不算更低 → 隐藏
  const equal = guard.evaluatePriceGuard({ product, platformLabel: '美团', priceCents: 10000, rebateCents: 500, policy: ON, userEligible: true });
  assert.equal(equal.recommendable, false);
  // 非美团商品不受此门槛限制
  const ec = guard.evaluatePriceGuard({
    product: { id: 'e1', channelKey: 'jd', platform: '京东', priceCents: 10000 },
    platformLabel: '京东', priceCents: 10000, rebateCents: 0, policy: ON, userEligible: true
  });
  assert.equal(ec.recommendable, true);
  // 未登录/员工没有到手价口径：不承诺低价但保留展示，避免游客首屏空白
  const guest = guard.evaluatePriceGuard({ product, platformLabel: '美团', priceCents: 10000, rebateCents: 0, policy: ON, userEligible: false });
  assert.equal(guest.priceVerdict, 'unverified');
  assert.equal(guest.recommendable, true);
  // 显式核验的美团会员实付价更低时候选被严格拦截
  const explicit = guard.evaluatePriceGuard({
    product: { ...product, meituanMemberPriceCents: 9000 }, platformLabel: '美团',
    priceCents: 10000, rebateCents: 600, policy: ON, userEligible: true
  });
  assert.equal(explicit.recommendable, false);
  // 策略开关关闭时不做限制
  const disabled = guard.evaluatePriceGuard({
    product, platformLabel: '美团', priceCents: 10000, rebateCents: 0,
    policy: { meituanPriceGuardEnabled: false }, userEligible: true
  });
  assert.equal(disabled.recommendable, true);
});
