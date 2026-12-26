'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const rules = require('../src/domain/rebateRules');

test('返利场景白名单：列出的场景有返利，其他场景与四类排除场景均不返利', () => {
  const allowed = [
    ['ec', '纯棉T恤', '京东'],
    ['waimai', '黄焖鸡米饭套餐', '美团'],
    ['groupbuy', '双人火锅套餐', '美团'],
    ['hotel', '全季酒店大床房', '美团'],
    ['ticket', '故宫门票成人票', '美团'],
    ['instant', '美团闪购 纯牛奶', '美团'],
    ['ride', '高德打车 10 元券', '高德打车'],
    ['express', '菜鸟裹裹 5 元寄件券', '菜鸟裹裹'],
    ['travel', '三亚旅行套餐', '飞猪'],
    ['travel', '沐风影院公寓(星火路地铁站店)', '同程旅行'],
    ['hotel', '影院主题酒店大床房', '美团']
  ];
  for (const [scene, title, platform] of allowed) {
    const r = rules.detectRebateExclusion({ scene, title, platform });
    assert.equal(r.excluded, false, `${scene}/${title} 应有返利: ${JSON.stringify(r)}`);
  }

  const excluded = [
    [{ scene: 'movie', title: '万达影城通兑券', platform: '万达' }, 'movie_ticket'],
    [{ scene: 'ec', title: '电影票双人套餐', platform: '京东' }, 'movie_ticket'],
    [{ scene: 'software', title: '腾讯视频 VIP 月卡', platform: '腾讯视频' }, 'software_membership'],
    [{ scene: 'groupbuy', title: '肯德基在线点单套餐', platform: '美团' }, 'brand_online_order'],
    [{ scene: 'waimai', title: '美团通用神券红包', platform: '美团' }, 'generic_coupon_local_life'],
    [{ scene: 'groupbuy', title: '通用优惠券满减包', platform: '美团' }, 'generic_coupon_local_life'],
    [{ scene: 'unknown_scene', title: '普通商品', platform: '其他' }, 'unsupported_scene'],
    [{ scene: '', title: '普通商品', platform: '其他' }, 'unsupported_scene']
  ];
  for (const [input, reason] of excluded) {
    const r = rules.detectRebateExclusion(input);
    assert.equal(r.excluded, true, `${JSON.stringify(input)} 应不返利`);
    assert.equal(r.reason, reason, `${JSON.stringify(input)} 原因应为 ${reason}`);
  }
  assert.equal(rules.LABELS.unsupported_scene, '该场景不返金豆');
});
