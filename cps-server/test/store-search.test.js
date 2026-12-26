'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const storeIndex = require('../src/services/storeIndex');

const baseItem = (extra) => ({
  storeName: '十足便利店（杭州华联大厦店）',
  storeId: 'poi-1001',
  storeAddr: '杭州市上城区华联大厦',
  city: '杭州市',
  scene: 'instant',
  platform: '美团',
  channelKey: 'meituan',
  title: '鲜奶次卡',
  priceCents: 990,
  brand: '十足便利店',
  ...extra
});

test('门店名优先判定：品牌/店名启用，宽泛品类与 2 字词不启用', () => {
  assert.equal(storeIndex.shouldFocusStore('十足便利店'), true);
  assert.equal(storeIndex.shouldFocusStore('好想来'), true);
  assert.equal(storeIndex.shouldFocusStore('老王烧烤'), true);
  assert.equal(storeIndex.shouldFocusStore('火锅'), false);
  assert.equal(storeIndex.shouldFocusStore('麻辣烫'), false);
  assert.equal(storeIndex.shouldFocusStore('奶茶'), false);
  assert.equal(storeIndex.shouldFocusStore('十足'), false);
});

test('门店命中过滤：十足便利店过滤“咖位十足”等标题沾边噪音', () => {
  const items = [
    baseItem({ id: '1', title: '【鲜奶5次卡】伊利秒鲜牛奶' }),
    baseItem({ id: '2', title: '【双人早餐】悦鲜活/十足鲜牛奶' }),
    {
      id: '3', storeName: 'NICK’S MIND CAFE', storeId: 'poi-2002', storeAddr: '南京市',
      city: '南京市', scene: 'groupbuy', platform: '美团', channelKey: 'meituan',
      title: '【“咖”位十足】美式咖啡单人餐', priceCents: 1290
    }
  ];
  const hits = storeIndex.filterStoreFocus(items, '十足便利店');
  assert.ok(hits);
  assert.equal(hits.length, 2);
  assert.ok(hits.every(x => x.storeName.includes('十足便利店')));
  assert.equal(storeIndex.filterStoreFocus(items, '好想来'), null);
  assert.equal(storeIndex.filterStoreFocus(items, '火锅'), null, '品类词不按门店名硬过滤');
});

test('门店索引聚合：同门店多套餐合并，保留主名别名、最低价与门店唯一 id', () => {
  const items = [
    baseItem({}),
    baseItem({ title: '早餐套餐', priceCents: 550 }),
    baseItem({ title: '牛奶', priceCents: 1290, storeId: 'poi-1001' }),
    {
      storeName: '好想来品牌零食（杭州上城区店）', storeId: 'poi-3003',
      storeAddr: '杭州上城区', city: '杭州市', scene: 'instant', platform: '美团', channelKey: 'meituan',
      title: '代金券', priceCents: 6900, brand: '好想来'
    }
  ];
  const docs = storeIndex.buildStoreDocs('杭州市', items, 'live_search');
  assert.equal(docs.length, 2);
  const shizu = docs.find(d => d.storeName.includes('十足便利店'));
  assert.ok(shizu);
  assert.equal(shizu.id, 'meituan_poi-1001');
  assert.equal(shizu.productCount, 3);
  assert.equal(shizu.minPriceCents, 550);
  assert.ok(shizu.aliasesText.includes('十足便利店'));
  assert.equal(shizu.city, '杭州市');
  assert.equal(shizu.status, 'active');
  const haoxianglai = docs.find(d => d.storeName.includes('好想来'));
  assert.ok(haoxianglai && haoxianglai.aliasesText.includes('好想来'));
});

test('搜索即入门店索引：bulkUpsert 可调用并返回写入数量', async () => {
  const rows = [];
  const ctx = {
    store: {
      bulkUpsert: async (col, list) => { assert.equal(col, 'stores'); rows.push(...list); return { upserted: list.length }; }
    }
  };
  const n = await storeIndex.upsertFromProducts(ctx, '杭州市', [baseItem({})], 'search');
  assert.equal(n, 1);
  assert.equal(rows[0].id, 'meituan_poi-1001');
  assert.equal(rows[0].insert.storeName, '十足便利店（杭州华联大厦店）');
});
