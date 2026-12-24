'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const channelAdapters = require('../src/integrations/channelAdapters');
const liveResolve = require('../src/integrations/liveResolve');

function jsonResponse(payload) {
  return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
}

function jdGoodsPayload() {
  return {
    jd_union_open_goods_query_responce: {
      queryResult: JSON.stringify({
        code: 200,
        data: [{
          skuId: '100012043978',
          spuid: '100012043978',
          skuName: '雪中飞羽绒服',
          brandName: '雪中飞',
          shopInfo: { shopName: '雪中飞旗舰店' },
          categoryInfo: { cid1Name: '服饰内衣' },
          imageInfo: { imageList: [{ url: 'https://img.jd.test/a.jpg' }] },
          priceInfo: { lowestPrice: 399, lowestCouponPrice: 329 },
          couponInfo: { couponList: [{ discount: 70, quota: 399, isBest: true }] },
          commissionInfo: { commissionShare: 5, couponCommission: 16.45 },
          materialUrl: 'https://item.jd.com/100012043978.html',
          itemId: ''
        }]
      })
    }
  };
}

test('实时商品查询适配器：京东 goods.query 命中并标准化价格/券/返利', async () => {
  const jd = channelAdapters.getAdapter('jd');
  let reqBody = null;
  const res = await channelAdapters.fetchChannelProductByItemId('jd', {
    config: { appKey: 'jd_k', appSecret: 'jd_s', unionId: '2038979053' },
    itemId: '100012043978',
    endpoint: 'https://mock.jd.test/routerjson',
    fetchImpl: async (url, init) => {
      reqBody = new URLSearchParams(init.body);
      return jsonResponse(jdGoodsPayload());
    }
  });
  assert.equal(reqBody.get('method'), 'jd.union.open.goods.query');
  assert.deepEqual(JSON.parse(reqBody.get('360buy_param_json')).goodsReq.skuIds, ['100012043978']);
  assert.ok(reqBody.get('sign'));
  assert.equal(res.source, 'goods.query');
  assert.equal(res.items.length, 1);
  const norm = jd.normalizeProduct.call(jd, res.items[0]);
  assert.equal(norm.externalId, '100012043978');
  assert.equal(norm.title, '雪中飞羽绒服');
  assert.equal(norm.priceCents, 32900);
  assert.equal(norm.origPriceCents, 39900);
  assert.equal(norm.couponCents, 7000);
  assert.equal(norm.commissionCents, 1645);
  assert.equal(norm.skuId, '100012043978');
});

test('实时商品查询适配器：京东 goods.query 无权限时自动降级旧版商品推广接口', async () => {
  const calls = [];
  const res = await channelAdapters.fetchChannelProductByItemId('jd', {
    config: { appKey: 'jd_k', appSecret: 'jd_s', unionId: '2038979053' },
    itemId: '100012043978',
    endpoint: 'https://mock.jd.test/routerjson',
    fetchImpl: async (url, init) => {
      const body = new URLSearchParams(init.body);
      const method = body.get('method');
      calls.push(method);
      if (method === 'jd.union.open.goods.query') {
        return jsonResponse({ error_response: { code: '403', zh_desc: '无访问权限' } });
      }
      return jsonResponse({
        jd_union_open_goods_promotiongoodsinfo_query_responce: {
          queryResult: JSON.stringify({
            code: 200,
            data: [{
              skuId: '100012043978', goodsName: '雪中飞羽绒服', unitPrice: '199.00',
              commissionRate: '10', imageUrl: 'https://img.jd.test/b.jpg',
              couponInfo: [{ discount: 20, quota: 100 }], shopName: '雪中飞旗舰店'
            }]
          })
        }
      });
    }
  });
  assert.deepEqual(calls, ['jd.union.open.goods.query', 'jd.union.open.goods.promotiongoodsinfo.query']);
  assert.equal(res.source, 'promotiongoodsinfo.query');
  const jd = channelAdapters.getAdapter('jd');
  const norm = jd.normalizeProduct.call(jd, res.items[0]);
  assert.equal(norm.title, '雪中飞羽绒服');
  assert.equal(norm.priceCents, 17900);
  assert.equal(norm.origPriceCents, 19900);
  assert.equal(norm.couponCents, 2000);
  assert.equal(norm.commissionCents, 1990);

  await assert.rejects(
    () => channelAdapters.fetchChannelProductByItemId('jd', {
      config: { appKey: 'jd_k', appSecret: 'jd_s', unionId: '2038979053' },
      itemId: '100012043978',
      endpoint: 'https://mock.jd.test/routerjson',
      fetchImpl: async () => jsonResponse({ error_response: { code: '403', zh_desc: '无访问权限' } })
    }),
    (e) => e.permission === true && e.code === 'PERMISSION_DENIED'
  );
});

test('实时商品查询适配器：淘宝 item.info.get + item.convert 合并券与佣金', async () => {
  const tb = channelAdapters.getAdapter('taobao');
  const methods = [];
  const res = await channelAdapters.fetchChannelProductByItemId('taobao', {
    config: { appKey: 'tb_k', appSecret: 'tb_s', pid: 'mm_1_2_3', adzoneId: '116361400309' },
    itemId: '674829161234',
    endpoint: 'https://mock.tb.test/router/rest',
    fetchImpl: async (url, init) => {
      const body = new URLSearchParams(init.body);
      const method = body.get('method');
      methods.push(method);
      assert.ok(body.get('sign'));
      if (method === 'taobao.tbk.item.info.get') {
        assert.equal(body.get('num_iids'), '674829161234');
        return jsonResponse({
          tbk_item_info_get_response: {
            results: { n_tbk_item: [{ num_iid: '674829161234', title: '测试淘宝商品', zk_final_price: '59.90', reserve_price: '99.00', pict_url: 'https://img.tb.test/a.jpg', volume: 100 }] }
          }
        });
      }
      assert.equal(method, 'taobao.tbk.item.convert');
      assert.equal(body.get('adzone_id'), '116361400309');
      return jsonResponse({
        tbk_item_convert_response: {
          results: { n_tbk_item: [{ num_iid: '674829161234', coupon_amount: '10', commission_rate: '12.5', click_url: 'https://s.click.taobao.com/x' }] }
        }
      });
    }
  });
  assert.deepEqual(methods, ['taobao.tbk.item.info.get', 'taobao.tbk.item.convert']);
  assert.equal(res.source, 'tbk.item.info.get+convert');
  assert.equal(res.items.length, 1);
  const norm = tb.normalizeProduct.call(tb, res.items[0]);
  assert.equal(norm.externalId, '674829161234');
  assert.equal(norm.title, '测试淘宝商品');
  assert.equal(norm.priceCents, 5990);
  assert.equal(norm.couponCents, 1000);
  assert.equal(norm.commissionCents, 749);

  await assert.rejects(
    () => channelAdapters.fetchChannelProductByItemId('taobao', {
      config: { appKey: 'tb_k', appSecret: 'tb_s', pid: 'mm_1_2_3', adzoneId: '116361400309' },
      itemId: '674829161234',
      endpoint: 'https://mock.tb.test/router/rest',
      fetchImpl: async () => jsonResponse({ error_response: { code: 11, msg: 'Insufficient isv permissions', sub_code: 'isv.permission-api-package-limit', sub_msg: 'permission-api-package-limit' } })
    }),
    (e) => e.permission === true
  );
});

test('实时商品查询落库：命中写入商品库，未收录不写库，权限失败短时缓存', async () => {
  liveResolve.resetLiveResolveCache();
  const map = new Map();
  const store = {
    async get(col, id) { return map.get(`${col}:${id}`) || null; },
    async insert(col, id, doc) { map.set(`${col}:${id}`, { ...doc, _v: 1 }); return doc; },
    async update(col, id, patch) {
      const cur = map.get(`${col}:${id}`);
      map.set(`${col}:${id}`, { ...cur, ...patch, _v: (cur._v || 1) + 1 });
      return map.get(`${col}:${id}`);
    }
  };
  const channel = {
    key: 'jd', name: '京东联盟', shortName: '京东', type: 'direct', status: 'connected',
    config: { appKey: 'jd_k', appSecret: 'jd_s', unionId: '2038979053' }
  };
  const ctx = { store, config: { fieldKey: 'x'.repeat(64) }, fetchImpl: async () => jsonResponse(jdGoodsPayload()) };
  const live = await liveResolve.resolveProductByItemId(ctx, { platformKey: 'jd', itemId: '100012043978', channel });
  assert.equal(live.status, 'resolved', JSON.stringify(live));
  const saved = map.get('products:jd_100012043978');
  assert.equal(saved.title, '雪中飞羽绒服');
  assert.equal(saved.platform, '京东');
  assert.equal(saved.channelKey, 'jd');
  assert.equal(saved.platformItemId, '100012043978');
  assert.equal(saved.priceCents, 32900);
  assert.equal(saved.couponCents, 7000);
  assert.equal(saved.netCCents, 1645);
  assert.equal(saved.source, 'live_resolve');
  assert.equal(saved.status, 'active');

  const again = await liveResolve.resolveProductByItemId(ctx, { platformKey: 'jd', itemId: '100012043978', channel });
  assert.equal(again.status, 'resolved');
  assert.equal(again.cached, true);
  assert.equal(again.product._v, 1);

  let fetchCount = 0;
  const deniedCtx = {
    store, config: { fieldKey: 'x'.repeat(64) },
    fetchImpl: async () => { fetchCount += 1; return jsonResponse({ error_response: { code: '403', zh_desc: '无访问权限' } }); }
  };
  const denied1 = await liveResolve.resolveProductByItemId(deniedCtx, { platformKey: 'jd', itemId: '100099999999', channel });
  assert.equal(denied1.status, 'permission_denied');
  const denied2 = await liveResolve.resolveProductByItemId(deniedCtx, { platformKey: 'jd', itemId: '100099999999', channel });
  assert.equal(denied2.status, 'permission_denied');
  assert.equal(fetchCount, 2, '第一次命中 goods.query + 旧版降级接口共 2 次，第二次走缓存不再请求');

  const notConnected = await liveResolve.resolveProductByItemId(ctx, { platformKey: 'jd', itemId: '100012043978', channel: { ...channel, status: 'pending' } });
  assert.equal(notConnected.status, 'not_configured');
  const unsupported = await liveResolve.resolveProductByItemId(ctx, { platformKey: 'meituan', itemId: '123456', channel: { ...channel, key: 'meituan' } });
  assert.equal(unsupported.status, 'unsupported');
});
