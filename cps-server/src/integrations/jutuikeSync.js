'use strict';

const crypto = require('node:crypto');
const { decryptField } = require('../security/crypto');
const jutuike = require('./jutuike');

const SCENE_RULES = [
  ['instant', /闪购|买药|超市|便利店|小时达|淘宝闪购|京东秒送/],
  ['waimai', /外卖|饿了么|美团外卖|京东外卖/],
  ['ticket', /景点|门票|景区|迪士尼|环球影城|长隆|游玩|度假|乐园/],
  ['travel', /机票|火车|高铁|携程|同程|去哪儿|酒店机票/],
  ['hotel', /酒店|民宿|华住|亚朵|全季|住宿/],
  ['movie', /电影|影城|猫眼|万达/],
  ['ride', /打车|加油|滴滴|高德|花小猪|代驾|出行|T3/],
  ['express', /快递|寄件|菜鸟|顺丰|快隆/],
  ['software', /会员|视频|音乐|网盘|办公|WPS|剪映|QQ|喜马拉雅|腾讯视频|爱奇艺|优酷|芒果/],
  ['groupbuy', /团购|餐饮|美食|肯德基|麦当劳|星巴克|瑞幸|汉堡|奶茶|餐券|休闲|娱乐|KTV|足疗|亲子/],
  ['ec', /唯品会|淘宝|天猫|京东|拼多多|抖音|电商|好物|精选/]
];

function mapScene(act = {}) {
  const text = `${act.act_name || ''} ${act.desc || ''} ${act.cate_name || ''}`;
  for (const [scene, re] of SCENE_RULES) if (re.test(text)) return scene;
  return 'ec';
}

function parseBoundary(value, isEnd) {
  if (!value) return null;
  const raw = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    return Date.parse(`${raw}T${isEnd ? '23:59:59' : '00:00:00'}+08:00`);
  }
  return jutuike.parseDateTime(raw);
}

function getApiKey(ctx, channel) {
  const enc = channel && channel.config && channel.config.apiKey;
  if (!enc) throw new Error('聚推客 API Key 未配置');
  const key = decryptField(enc, ctx.config.fieldKey);
  if (!key) throw new Error('聚推客 API Key 解密失败');
  return key;
}

async function syncActivities(ctx, channel, opts = {}) {
  const apiKey = opts.apiKey || getApiKey(ctx, channel);
  const maxPages = Math.max(1, Math.min(10, Number(opts.maxPages) || 5));
  const pageSize = Math.max(1, Math.min(100, Number(opts.pageSize) || 100));
  const now = Date.now();
  let page = 1;
  let lastPage = 1;
  let fetched = 0;
  const scenes = {};
  const acts = [];
  do {
    const res = await jutuike.listActivities({ apiKey, page, pageSize, fetchImpl: opts.fetchImpl, baseUrl: opts.baseUrl, timeoutMs: opts.timeoutMs });
    fetched += res.items.length;
    lastPage = res.lastPage;
    for (const a of res.items) if (a && a.act_id !== undefined) acts.push(a);
    page += 1;
  } while (page <= lastPage && page <= maxPages);

  let upserted = 0;
  let skipped = 0;
  if (acts.length) {
    await ctx.store.transaction(async (tx) => {
      for (const a of acts) {
        const actId = Number(a.act_id);
        if (!Number.isFinite(actId) || actId <= 0) { skipped += 1; continue; }
        const id = `jutuike_${actId}`;
        const scene = mapScene(a);
        scenes[scene] = (scenes[scene] || 0) + 1;
        const startAt = parseBoundary(a.start_date, false);
        const endAt = parseBoundary(a.end_date, true);
        const online = !endAt || endAt > now;
        const doc = {
          id, title: String(a.act_name || `聚推客活动 ${actId}`).slice(0, 120), scene, type: 'coupon',
          faceValue: 0,
          rules: String(a.desc || a.introduce || '').slice(0, 500) || '以聚推客活动页实际规则为准',
          beanRule: '按商品页展示为准',
          startAt: Number.isFinite(startAt) ? startAt : null,
          endAt: Number.isFinite(endAt) ? endAt : null,
          status: online ? 'online' : 'offline',
          source: 'jutuike', channelKey: 'jutuike', platform: '聚推客', actId,
          category: a.cate_name || '', image: a.img || '', icon: a.icon || '',
          settlementTime: a.settlement_time || '',
          updatedAt: now
        };
        const existing = await tx.get('activities', id);
        if (existing) await tx.update('activities', id, doc, { expectedVersion: existing._v });
        else await tx.insert('activities', id, { ...doc, createdAt: now });
        upserted += 1;
      }
    });
  }
  return { fetched, upserted, skipped, pages: Math.min(page - 1, maxPages), scenes };
}

function normalizeOrder(o) {
  const sn = String(o.order_sn || '').trim();
  if (!sn) return null;
  const payCents = Math.round(Number(o.pay_price || 0) * 100);
  const orderCents = Math.round(Number(o.order_price || 0) * 100);
  const feeCents = Math.round(Number(o.jtk_share_fee || 0) * 100);
  const statusNum = Number(o.status);
  return {
    orderSn: sn,
    channelKey: 'jutuike',
    actId: Number(o.act_id) || null,
    actName: o.act_name || '',
    sid: o.sid || '',
    pubId: o.pub_id || null,
    brandId: Number(o.brand_id) || null,
    title: String(o.order_title || '').slice(0, 160),
    status: Number.isFinite(statusNum) ? statusNum : null,
    statusText: o.status_desc || jutuike.mapOrderStatus(o.status),
    unifiedStatus: jutuike.mapOrderStatus(o.status),
    payPriceCents: Number.isFinite(payCents) ? payCents : 0,
    orderPriceCents: Number.isFinite(orderCents) ? orderCents : 0,
    commissionCents: Number.isFinite(feeCents) ? feeCents : 0,
    shareRate: o.jtk_share_rate || '',
    createTime: o.create_time || null,
    payTime: o.pay_time || null,
    modifiedTime: o.modified_time || null,
    settleTime: o.settle_time || null,
    invalidReason: o.invalid_reason || '',
    extension: o.extension || '',
    raw: o
  };
}

const SYSTEM_ACTOR = { type: 'system', id: 'jutuike_sync', name: '聚推客订单同步', role: 'system' };

async function findClickBySid(ctx, sid) {
  const s = String(sid || '').trim();
  if (!s) return null;
  const direct = await ctx.store.get('click_logs', s);
  if (direct) return direct;
  const list = await ctx.store.list('click_logs', c => c.sid === s);
  return list[0] || null;
}

async function recordDeadLetter(ctx, norm, error) {
  const dlId = 'dlq_jt_' + crypto.createHash('sha256').update(norm.orderSn).digest('hex').slice(0, 32);
  const nowTs = Date.now();
  await ctx.store.transaction(async (tx) => {
    const existing = await tx.get('dead_letters', dlId);
    const doc = {
      queue: 'jutuike_order_sync', refId: norm.orderSn,
      payload: { ...norm, localMatched: false },
      error: String(error || 'LOCAL_ORDER_NOT_FOUND').slice(0, 300),
      updatedAt: nowTs
    };
    if (existing) {
      await tx.update('dead_letters', dlId, { ...doc, status: existing.status === 'resolved' ? 'resolved' : 'pending' }, { expectedVersion: existing._v });
    } else {
      await tx.insert('dead_letters', dlId, {
        ...doc, retries: 0, status: 'pending', nextRetryAt: null, createdAt: nowTs
      });
    }
  });
}

async function createOrderFromUpstream(ctx, norm, click, now) {
  const ordersSvc = require('../services/orders');
  const { ensureActivityProduct } = require('../services/activityLinks');
  if (!norm.actId) return { error: 'ACT_ID_MISSING' };
  const activity = await ctx.store.get('activities', `jutuike_${norm.actId}`) || null;
  const product = await ensureActivityProduct(ctx.store, activity, {
    actId: norm.actId,
    title: norm.title || (activity && activity.title) || norm.actName,
    actName: norm.actName,
    priceCents: norm.payPriceCents,
    commissionCents: norm.commissionCents
  });
  if (click.productId && click.productId !== product.id) return { error: 'CLICK_PRODUCT_MISMATCH' };
  const buyer = await ctx.store.get('users', click.userId);
  if (!buyer) return { error: 'BUYER_NOT_FOUND' };
  const reqId = 'jtk_' + crypto.createHash('sha256').update(`jutuike:${norm.orderSn}`).digest('hex').slice(0, 32);
  const res = await ordersSvc.placeOrder(ctx, buyer, {
    productId: product.id, clickToken: click.clickToken, requestId: reqId
  }, {}, { internal: true });
  const fresh = await ctx.store.get('orders', res.orderId);
  if (fresh) {
    const payCents = norm.payPriceCents > 0 ? norm.payPriceCents : (fresh.payAmountCents || 0);
    await ctx.store.update('orders', fresh.id, {
      upstreamOrderId: norm.orderSn,
      upstreamStatus: norm.statusText,
      upstreamSyncedAt: now,
      productTitle: String(norm.title || fresh.productTitle || norm.actName || '').slice(0, 160),
      platform: '合作平台',
      payAmountCents: payCents,
      cGrossCents: norm.commissionCents,
      feeRateBps: 0,
      otherDeductCents: 0,
      netCCents: norm.commissionCents,
      savedCents: Math.max(0, (norm.orderPriceCents || payCents) - payCents),
      timeline: [...(fresh.timeline || []), { status: 'paid', label: '上游订单已同步', at: now, note: `上游单号 ${norm.orderSn}` }],
      updatedAt: now
    }, { expectedVersion: fresh._v });
  }
  return { orderId: res.orderId };
}

async function progressOrder(ctx, orderId, norm, now) {
  const ordersSvc = require('../services/orders');
  let fresh = await ctx.store.get('orders', orderId);
  if (!fresh) return { action: 'missing' };
  if (norm.status === 4) {
    if (!['refunded', 'reversed'].includes(fresh.status)) {
      await ordersSvc.refundOrder(ctx, {
        orderId: fresh.id, actor: SYSTEM_ACTOR, allowAny: true,
        reason: `上游订单失效${norm.invalidReason ? '：' + norm.invalidReason : ''}`.slice(0, 200)
      }, {});
      return { action: 'refunded' };
    }
    return { action: 'noop' };
  }
  if (norm.status === 2 || norm.status === 3) {
    if (fresh.status === 'paid') {
      await ordersSvc.confirmReceipt(ctx, null, fresh.id, { verify: true, actor: SYSTEM_ACTOR }, {});
      fresh = await ctx.store.get('orders', fresh.id);
      if (norm.status === 2) return { action: 'confirmed' };
    }
    if (norm.status === 3) {
      if (fresh && ['credited', 'completed', 'refunded', 'reversed'].includes(fresh.status)) return { action: 'noop' };
      if (fresh && fresh.status === 'pending_review') {
        // 上游状态=3 已结算，代表平台已收到渠道推广费，方可发放金豆
        const sr = await ordersSvc.settleOrderInternal(ctx, fresh.id, {
          force: true, actor: SYSTEM_ACTOR, nowMs: now, channelReceived: true,
          channelReceivedCents: norm.commissionCents, channelSettleRef: `jutuike:${norm.orderSn}`
        });
        if (sr && sr.ok) return { action: 'settled' };
        return { action: 'settle_failed', error: (sr && (sr.error || sr.reason)) || 'SETTLE_FAILED' };
      }
    }
  }
  return { action: 'updated' };
}

async function syncOrders(ctx, channel, opts = {}) {
  const apiKey = opts.apiKey || getApiKey(ctx, channel);
  const now = opts.nowMs || Date.now();
  const maxWindows = Math.max(1, Math.min(24, Number(opts.maxWindows) || 6));
  const cursorBase = channel.lastOrderCursorMs && channel.lastOrderCursorMs > now - 86400000
    ? channel.lastOrderCursorMs - 60000
    : now - 3500000;
  let cursor = Math.min(cursorBase, now - 60000);
  if (cursor < now - 3500000) cursor = now - 3500000;
  let windows = 0;
  let pagesFetched = 0;
  let fetched = 0;
  const orders = [];
  while (cursor < now && windows < maxWindows) {
    const end = Math.min(cursor + 3500000, now);
    let page = 1;
    let lastPage = 1;
    do {
      const res = await jutuike.getOrders({
        apiKey, startTime: cursor, endTime: end, queryType: 2,
        page, pageSize: 100, fetchImpl: opts.fetchImpl, baseUrl: opts.baseUrl, timeoutMs: opts.timeoutMs
      });
      pagesFetched += 1;
      fetched += res.items.length;
      for (const o of res.items) orders.push(o);
      lastPage = res.lastPage;
      page += 1;
    } while (page <= lastPage && page <= 10);
    cursor = end;
    windows += 1;
  }

  let matched = 0;
  let unmatched = 0;
  let invalidSkipped = 0;
  let created = 0;
  let confirmed = 0;
  let settled = 0;
  let refunded = 0;
  for (const raw of orders) {
    const norm = normalizeOrder(raw);
    if (!norm) { invalidSkipped += 1; continue; }
    let local = (await ctx.store.findBy('orders', 'channelOrder', ['jutuike', norm.orderSn]))[0] || null;
    if (!local) {
      if (![1, 2, 3].includes(norm.status)) {
        // 未支付 / 已失效且本地无订单：无需建单
        if (norm.status === 4) invalidSkipped += 1;
        continue;
      }
      const click = await findClickBySid(ctx, norm.sid);
      let err = null;
      if (!click || !click.userId || click.shareOnly) {
        err = 'ATTRIBUTION_MISSING';
      } else {
        try {
          const res = await createOrderFromUpstream(ctx, norm, click, now);
          if (res.error) err = res.error;
          else { local = await ctx.store.get('orders', res.orderId); created += 1; }
        } catch (e) {
          err = e.message || 'ORDER_CREATE_FAILED';
        }
      }
      if (err) {
        unmatched += 1;
        await recordDeadLetter(ctx, norm, err);
        continue;
      }
      matched += 1;
    } else {
      matched += 1;
      try {
        const fresh = await ctx.store.get('orders', local.id);
        if (fresh) {
          await ctx.store.update('orders', local.id, {
            upstreamOrderId: norm.orderSn,
            upstreamStatus: norm.statusText,
            upstreamSyncedAt: now,
            updatedAt: now
          }, { expectedVersion: fresh._v });
        }
      } catch (e) {
        await recordDeadLetter(ctx, norm, e.message || 'UPSTREAM_UPDATE_FAILED');
      }
    }
    if (!local) continue;
    try {
      const pr = await progressOrder(ctx, local.id, norm, now);
      if (pr.action === 'confirmed') confirmed += 1;
      else if (pr.action === 'settled') settled += 1;
      else if (pr.action === 'refunded') refunded += 1;
      else if (pr.action === 'settle_failed') await recordDeadLetter(ctx, norm, `SETTLE_FAILED:${pr.error || ''}`);
    } catch (e) {
      await recordDeadLetter(ctx, norm, e.message || 'ORDER_PROGRESS_FAILED');
    }
  }

  if (channel && channel.key) {
    await ctx.store.transaction(async (tx) => {
      const fresh = await tx.get('channels', channel.key);
      if (fresh) await tx.update('channels', channel.key, { lastOrderCursorMs: cursor, updatedAt: Date.now() }, { expectedVersion: fresh._v });
    });
  }

  return { windows, pagesFetched, fetched, matched, unmatched, invalidSkipped, created, confirmed, settled, refunded, cursor };
}

async function syncAll(ctx, channel, opts = {}) {
  const errors = [];
  let activities = null;
  let orders = null;
  try {
    activities = await syncActivities(ctx, channel, opts);
  } catch (e) {
    errors.push(`商品/活动同步失败：${e.message}`);
  }
  try {
    orders = await syncOrders(ctx, channel, opts);
  } catch (e) {
    errors.push(`订单同步失败：${e.message}`);
  }
  return { ok: errors.length === 0, activities, orders, errors, syncedAt: Date.now() };
}

module.exports = { mapScene, syncActivities, syncOrders, syncAll, normalizeOrder, findClickBySid };
