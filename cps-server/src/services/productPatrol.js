'use strict';

/**
 * 商品一致性 / 最低价巡检（后台持续监控）：
 * 1) 同渠道重新拉取抽样商品，对比本地价格/状态：
 *    - 价格变化更新本地商品并记录 priceChanges；
 *    - 上游明确不可售 / 已下架 / 查无此商品 → 置 offline 并记录 offline；
 * 2) 同款映射（same_product_maps, status=active）内选取实际关联的有效最低价商品并标注（不跨渠道伪造报价）；
 * 3) 缺失品类/城市巡检：本地场景（外卖/到店/酒店/门票/闪购）在已同步城市中无在售商品时，按场景触发同渠道补拉。
 *
 * 所有真实上游调用受 LIVE_CHANNEL_CALLS 开关约束（关闭时仅做本地同款最低价标注，不请求上游，可传 fetchImpl 做 mock 测试）。
 */
const cityCatalog = require('./cityCatalog');
const channelSync = require('../integrations/channelSync');
const channelAdapters = require('../integrations/channelAdapters');

const LOCAL_SCENES = ['waimai', 'groupbuy', 'hotel', 'ticket', 'instant'];
const PRODUCT_PATROL_FIELDS = [
  'id', 'title', 'brand', 'storeName', 'shopName', 'platformItemId', 'itemId', 'skuId', 'externalId',
  'priceCents', 'origPriceCents', 'couponCents', 'cGrossCents', 'netCCents',
  'status', 'manual', 'city', 'scene', 'channelKey', 'updatedAt'
];

function errMsg(e) {
  return (e && e.message) || String(e || '');
}

function productExternalId(p) {
  return String((p && (p.platformItemId || p.itemId || p.skuId || p.externalId)) || '').trim();
}

/** 价格/佣金变化更新本地商品（仅 active 且非人工商品），返回是否发生变化 */
async function applyPriceUpdate(ctx, product, fresh, now, result, channelKey) {
  if (!fresh) return false;
  const nextPrice = Number(fresh.priceCents);
  if (!Number.isFinite(nextPrice) || nextPrice < 0) return false;
  const oldPrice = Number(product.priceCents) || 0;
  const oldOrig = Number(product.origPriceCents) || 0;
  const oldCoupon = Number(product.couponCents) || 0;
  const oldGross = Number(product.cGrossCents) || 0;
  const nextOrig = Math.max(nextPrice, Number.isFinite(Number(fresh.origPriceCents)) ? Number(fresh.origPriceCents) : oldOrig);
  const nextCoupon = Math.max(0, Number.isFinite(Number(fresh.couponCents)) ? Number(fresh.couponCents) : Math.max(0, nextOrig - nextPrice));
  const nextGross = Number.isFinite(Number(fresh.cGrossCents))
    ? Number(fresh.cGrossCents)
    : (Number.isFinite(Number(fresh.commissionCents)) ? Number(fresh.commissionCents) : oldGross);
  const nextNet = Number.isFinite(Number(fresh.netCCents)) ? Number(fresh.netCCents) : nextGross;
  if (nextPrice === oldPrice && nextOrig === oldOrig && nextCoupon === oldCoupon && nextGross === oldGross) return false;
  let updated = false;
  try {
    await ctx.store.transaction(async (tx) => {
      const cur = await tx.get('products', product.id);
      if (!cur || cur.status !== 'active' || cur.manual) return;
      await tx.update('products', product.id, {
        priceCents: nextPrice, origPriceCents: nextOrig, couponCents: nextCoupon,
        cGrossCents: nextGross, netCCents: nextNet,
        updatedAt: now, pricePatrolledAt: now
      }, { expectedVersion: cur._v });
      updated = true;
    });
  } catch (e) { /* 单条并发冲突忽略，下次巡检重试 */ }
  if (updated) {
    result.priceChanges.push({
      productId: product.id, channelKey: channelKey || product.channelKey || '',
      title: product.title || '', city: product.city || '',
      oldPriceCents: oldPrice, newPriceCents: nextPrice,
      oldOrigPriceCents: oldOrig, newOrigPriceCents: nextOrig,
      changedAt: now
    });
  }
  return updated;
}

/** 置 offline（仅 active 且非人工商品） */
async function offlineProduct(ctx, product, reason, now, result, channelKey) {
  let updated = false;
  try {
    await ctx.store.transaction(async (tx) => {
      const cur = await tx.get('products', product.id);
      if (!cur || cur.status !== 'active' || cur.manual) return;
      await tx.update('products', product.id, {
        status: 'offline', offlineReason: reason, offlineAt: now, updatedAt: now, pricePatrolledAt: now
      }, { expectedVersion: cur._v });
      updated = true;
    });
  } catch (e) { /* 忽略单条冲突 */ }
  if (updated) {
    result.offline.push({
      productId: product.id, channelKey: channelKey || product.channelKey || '',
      title: product.title || '', city: product.city || '', reason, at: now
    });
  }
  return updated;
}

function matchPendingWrite(pendingWrites, product) {
  const ext = productExternalId(product);
  return (pendingWrites || []).find((w) => {
    if (!w) return false;
    if (w.id === product.id) return true;
    const common = w.common || {};
    const wExt = String(common.platformItemId || common.itemId || common.skuId || '').trim();
    if (ext && wExt === ext) return true;
    if (ext && String(w.id || '').endsWith('_' + ext)) return true;
    if (ext && String(product.id || '').endsWith('_' + ext) && String(w.id || '').endsWith('_' + ext)) return true;
    return false;
  }) || null;
}

function matchUnavailable(unavailableIds, product, key, idPrefix) {
  if (!Array.isArray(unavailableIds) || !unavailableIds.length) return false;
  const ext = productExternalId(product);
  for (const raw of unavailableIds) {
    const x = String(raw || '').trim();
    if (!x) continue;
    const expected = `${key}_${idPrefix ? idPrefix + '_' : ''}${x}`.slice(0, 80);
    if (expected === product.id) return true;
    if (ext && x === ext) return true;
    if (product.id && String(product.id).endsWith('_' + x)) return true;
  }
  return false;
}

async function patrolChannel(ctx, channel, opts, result, now) {
  const key = channel.key;
  const adapter = channelAdapters.getAdapter(key);
  const stat = { channelKey: key, checked: 0, priceChanges: 0, offline: 0, errors: [] };
  result.channels.push(stat);
  if (!adapter) { stat.skipped = true; stat.reason = 'no_adapter'; return; }
  const limit = Math.max(1, Math.min(50, Number(opts.samplePerChannel) || 10));
  let items = [];
  try {
    // 覆盖轮转抽样：按 10 分钟时间槽滚动 offset（限定在小窗口内，避免百万级渠道全表 COUNT / 排序把数据库拖垮）；
    // 强制走 (status, channelKey, sortWeight) 索引顺序扫描，offset 只需跳过索引条目，不做 filesort
    const slot = Math.floor(now / (10 * 60 * 1000));
    const offset = Math.max(0, Math.min(1200, (slot * limit) % 1200));
    const r = await ctx.store.query('products', {
      where: { status: 'active', channelKey: key },
      fields: PRODUCT_PATROL_FIELDS,
      orderBy: 'sortWeight', orderDir: 'desc', limit, offset, skipCount: true,
      forceIndex: 'idx_products_status_channel_sort', maxExecutionMs: 3000
    });
    items = (r && r.items) || [];
  } catch (e) {
    stat.errors.push(errMsg(e));
    result.errors.push(`巡检 ${key} 读取商品失败：${errMsg(e)}`);
    return;
  }
  if (!items.length) { stat.note = 'no_active_products'; return; }
  const before = result.priceChanges.length;
  const beforeOffline = result.offline.length;
  const config = channelSync.plainChannelConfig(ctx, channel);
  const pageSize = Math.min(50, Math.max(1, Number(opts.pageSize) || 40));
  const timeoutMs = opts.timeoutMs;

  if (key === 'meituan') {
    // 本地生活：按商品所在城市 + 同渠道关键词重新拉取，比对价格与 saleStatus 下架标记
    for (const p of items) {
      const cityInfo = cityCatalog.findCity(p.city);
      if (!cityInfo) { stat.errors.push(`${p.id}: 缺少城市信息`); continue; }
      const scene = p.scene || 'groupbuy';
      let platform = (scene === 'waimai' || scene === 'instant') ? 1 : 2;
      // 闪购以超市便利为主：药品走到家医药（bizLine=5）；超市/生鲜/零食日用来自美团到店零售门店搜索（按原平台回查）
      const instantDrug = scene === 'instant' && /药店|买药|药房|医药|药品|感冒|维生素|胶囊|创可贴|退烧|止咳|消炎|眼药水|肠胃药|止痛|膏药|碘伏|体温计|血压计|计生|避孕|医疗器械/.test(
        [p.title, p.brand, p.storeName, p.spec, p.category].filter(Boolean).join(' ')
      );
      let bizLine = scene === 'hotel' ? 3 : (scene === 'ticket' ? 4 : (scene === 'instant' && instantDrug ? 5 : undefined));
      if (scene === 'instant' && !instantDrug) {
        platform = Number(p.mirrorPlatform) === 1 ? 1 : 2;
      }
      const idPrefix = cityCatalog.cityIdPrefix(cityInfo.name);
      const searchText = String(opts.meituanSearchText || p.brand || p.title || '').slice(0, 20);
      try {
        const r = await channelSync.syncChannelProducts(ctx, channel, {
          platform,
          ...(bizLine ? { bizLine } : {}),
          searchText,
          maxPages: Math.max(1, Math.min(3, Number(opts.maxPages) || 1)),
          pageSize,
          city: cityInfo.name,
          cityId: cityInfo.cityId,
          latitude: Math.round(cityInfo.lat * 1000000),
          longitude: Math.round(cityInfo.lng * 1000000),
          idPrefix,
          deferWrites: true,
          fetchImpl: opts.fetchImpl,
          timeoutMs
        });
        stat.checked += 1;
        const pending = (r && r.pendingWrites) || [];
        const unavail = (r && r.unavailableIds) || [];
        if (matchUnavailable(unavail, p, key, idPrefix)) {
          await offlineProduct(ctx, p, 'patrol_unavailable', now, result, key);
          continue;
        }
        const hit = matchPendingWrite(pending, p);
        if (hit) await applyPriceUpdate(ctx, p, hit.common || {}, now, result, key);
      } catch (e) {
        stat.errors.push(`${p.id}: ${errMsg(e).slice(0, 120)}`);
      }
    }
  } else if (typeof adapter.fetchProductByItemId === 'function') {
    // 淘宝 / 京东等支持按平台商品 ID 实时查询的渠道
    for (const p of items) {
      // 京东/淘宝直连商品 itemId 可能是加密令牌，实时查价必须优先使用真实数字商品 ID（platformItemId）
      const itemId = productExternalId(p);
      if (!itemId) continue;
      try {
        const r = await channelAdapters.fetchChannelProductByItemId(key, {
          config, itemId, fetchImpl: opts.fetchImpl, timeoutMs
        });
        // 渠道不支持按 ID 实时查询（如加密令牌/无权限接口）时跳过本轮，不能误判为商品下架
        if (!r || r.supported === false || r.unsupported === true) continue;
        stat.checked += 1;
        const list = Array.isArray(r.items) ? r.items : [];
        if (!list.length) {
          await offlineProduct(ctx, p, 'patrol_not_found', now, result, key);
          continue;
        }
        const norm = typeof adapter.normalizeProduct === 'function'
          ? adapter.normalizeProduct.call(adapter, list[0], { platform: adapter.productPlatform, scene: adapter.productScene || 'ec' })
          : null;
        if (!norm) continue;
        const normExt = String(norm.skuId || norm.externalId || '').trim();
        if (normExt && String(norm.externalId || '') !== itemId && String(norm.skuId || '') !== itemId) continue;
        await applyPriceUpdate(ctx, p, {
          priceCents: norm.priceCents, origPriceCents: norm.origPriceCents, couponCents: norm.couponCents,
          cGrossCents: norm.commissionCents, netCCents: norm.commissionCents
        }, now, result, key);
      } catch (e) {
        const msg = errMsg(e);
        if (e && (e.notFound || /未查询到|无结果|not\s*found/i.test(msg))) {
          stat.checked += 1;
          await offlineProduct(ctx, p, 'patrol_not_found', now, result, key);
        } else if (e && (e.permission || e.notConfigured || e.unsupported || /权限|未配置/.test(msg))) {
          // 无权限/未配置/不支持实时查询：本轮跳过，不误判下架
        } else {
          stat.errors.push(`${p.id}: ${msg.slice(0, 120)}`);
        }
      }
    }
  } else if (typeof adapter.fetchProducts === 'function') {
    // 其它支持商品列表拉取的直连渠道：用关键词/品牌重新拉取同渠道商品做比对
    for (const p of items) {
      try {
        const r = await channelSync.syncChannelProducts(ctx, channel, {
          searchText: String(p.brand || p.title || '').slice(0, 20),
          maxPages: Math.max(1, Math.min(3, Number(opts.maxPages) || 1)),
          pageSize: Math.min(50, Math.max(1, Number(opts.pageSize) || 20)),
          deferWrites: true, fetchImpl: opts.fetchImpl, timeoutMs
        });
        stat.checked += 1;
        const pending = (r && r.pendingWrites) || [];
        const unavail = (r && r.unavailableIds) || [];
        if (matchUnavailable(unavail, p, key, '')) {
          await offlineProduct(ctx, p, 'patrol_unavailable', now, result, key);
          continue;
        }
        const hit = matchPendingWrite(pending, p);
        if (hit) await applyPriceUpdate(ctx, p, hit.common || {}, now, result, key);
      } catch (e) {
        stat.errors.push(`${p.id}: ${errMsg(e).slice(0, 120)}`);
      }
    }
  } else {
    stat.skipped = true;
    stat.reason = 'no_product_refetch_capability';
  }

  stat.priceChanges = result.priceChanges.length - before;
  stat.offline = result.offline.length - beforeOffline;
  if (stat.errors.length) stat.errors = stat.errors.slice(0, 3);
  result.checked += stat.checked;
}

/**
 * 同款映射最低价标注：在映射实际关联的有效商品内取最低价，不跨渠道伪造价格；
 * 映射与商品均只记录真实候选结果，候选为空时不伪造最低价。
 */
async function refreshSameProductLowest(ctx, opts, now) {
  const out = { mappings: [], changed: [] };
  let maps = [];
  try {
    maps = await ctx.store.list('same_product_maps', (m) => m && m.status === 'active');
  } catch (e) { return out; }
  const limit = Math.max(1, Math.min(500, Number(opts.mappingLimit) || 200));
  for (const mp of maps.slice(0, limit)) {
    const items = Array.isArray(mp.items) ? mp.items : [];
    const candidates = new Map();
    for (const item of items) {
      if (!item) continue;
      const pid = typeof item === 'string' ? item : (item.productId || item.id || item.product_id || '');
      let p = null;
      if (pid) {
        try { p = await ctx.store.get('products', pid); } catch (e) { p = null; }
      }
      if (!p && typeof item === 'object') {
        const chKey = String(item.channelKey || '').trim();
        const platItem = String(item.platformItemId || item.skuId || item.itemId || '').trim();
        if (chKey && platItem) {
          try {
            const q = await ctx.store.query('products', { where: { channelKey: chKey, platformItemId: platItem }, limit: 3, offset: 0, skipCount: true });
            p = ((q && q.items) || [])[0] || null;
          } catch (e) { p = null; }
        } else if (platItem) {
          try {
            const q = await ctx.store.query('products', { where: { platformItemId: platItem }, limit: 3, offset: 0, skipCount: true });
            p = ((q && q.items) || [])[0] || null;
          } catch (e) { p = null; }
        }
      }
      if (p && p.id && !candidates.has(p.id)) candidates.set(p.id, p);
    }
    const valid = Array.from(candidates.values()).filter(p => p && p.status === 'active' && !p.synthetic && Number(p.priceCents) > 0);
    if (!valid.length) {
      out.mappings.push({ mapId: mp.id, name: mp.name || '', lowestProductId: null, lowestPriceCents: null, candidates: 0, changed: false });
      continue;
    }
    valid.sort((a, b) => (Number(a.priceCents) - Number(b.priceCents)) || String(a.id).localeCompare(String(b.id)));
    const pick = valid[0];
    const priceCents = Number(pick.priceCents);
    const lowest = {
      lowestProductId: pick.id, lowestPriceCents: priceCents,
      lowestChannelKey: pick.channelKey || '', lowestPlatform: pick.platform || '', lowestTitle: pick.title || ''
    };
    const mappingChanged = mp.lowestProductId !== pick.id || Number(mp.lowestPriceCents) !== priceCents;
    if (mappingChanged) {
      try {
        await ctx.store.transaction(async (tx) => {
          const cur = await tx.get('same_product_maps', mp.id);
          if (!cur) return;
          await tx.update('same_product_maps', mp.id, {
            lowestProductId: pick.id, lowestPriceCents: priceCents,
            lowestChannelKey: pick.channelKey || '', lowestPlatform: pick.platform || '',
            lowestCheckedAt: now
          }, { expectedVersion: cur._v });
        });
      } catch (e) { /* 并发冲突下次重试 */ }
      out.changed.push({ mapId: mp.id, name: mp.name || '', ...lowest, checkedAt: now });
    }
    // 标注选中商品；其余映射内商品若此前被标注为最低价则取消标注
    for (const p of valid) {
      const isLow = p.id === pick.id;
      const needUpdate = isLow
        ? (p.sameProductLowest !== true || p.sameProductMapId !== mp.id || Number(p.sameProductLowestPriceCents) !== priceCents)
        : (p.sameProductLowest === true && p.sameProductMapId === mp.id);
      if (!needUpdate) continue;
      try {
        await ctx.store.transaction(async (tx) => {
          const cur = await tx.get('products', p.id);
          if (!cur) return;
          const patch = isLow
            ? { sameProductLowest: true, sameProductMapId: mp.id, sameProductLowestPriceCents: priceCents, sameProductLowestAt: now, updatedAt: now }
            : { sameProductLowest: false, sameProductLowestAt: now, updatedAt: now };
          await tx.update('products', p.id, patch, { expectedVersion: cur._v });
        });
      } catch (e) { /* 单条标注失败不影响巡检结果 */ }
    }
    out.mappings.push({ mapId: mp.id, name: mp.name || '', ...lowest, candidates: valid.length, changed: mappingChanged });
  }
  return out;
}

/** 缺失品类/城市巡检：已同步城市中某本地场景无在售商品时，按场景触发同渠道补拉（受预算限制） */
async function detectAndReplenish(ctx, opts, now) {
  const out = { checkedCities: 0, missing: [], replenished: [], errors: [] };
  const ordered = [];
  const seen = new Set();
  const add = (name) => {
    const city = cityCatalog.findCity(name);
    if (!city || seen.has(city.name)) return;
    seen.add(city.name);
    ordered.push(city);
  };
  for (const name of (Array.isArray(opts.cities) ? opts.cities : [])) add(name);
  try {
    const recs = await ctx.store.list('city_catalogs');
    recs
      .filter(r => r && (r.city || r.id))
      .map(r => ({ city: r.city || r.id, syncedAt: Number(r.syncedAt) || 0 }))
      .sort((a, b) => a.syncedAt - b.syncedAt)
      .forEach(r => add(r.city));
  } catch (e) { /* 无城市目录记录时仅检查 opts.cities */ }
  const checkLimit = Math.max(1, Math.min(100, Number(opts.cityCheckLimit) || 12));
  const replenishLimit = Math.max(0, Number(opts.replenishLimit !== undefined ? opts.replenishLimit : 3));
  for (const city of ordered.slice(0, checkLimit)) {
    out.checkedCities += 1;
    const missingScenes = [];
    for (const scene of LOCAL_SCENES) {
      try {
        const q = await ctx.store.query('products', {
          where: { status: 'active', city: city.name, scene },
          limit: 1, offset: 0, skipCount: false
        });
        const total = Number(q && q.total !== undefined ? q.total : ((q && q.items) || []).length);
        if (!total) missingScenes.push(scene);
      } catch (e) { /* 单场景统计失败跳过 */ }
    }
    if (!missingScenes.length) continue;
    out.missing.push({ city: city.name, scenes: missingScenes });
    if (out.replenished.length >= replenishLimit) continue;
    const feeds = cityCatalog.buildSupplementFeeds(missingScenes);
    if (!feeds.length) continue;
    try {
      const r = await cityCatalog.ensureCitySynced(ctx, city.name, {
        force: true, feeds,
        writePauseMs: opts.replenishPauseMs !== undefined ? opts.replenishPauseMs : 0,
        fetchImpl: opts.fetchImpl, timeoutMs: opts.timeoutMs
      });
      out.replenished.push({
        city: city.name, scenes: missingScenes,
        ok: !!(r && r.ok !== false && !r.error),
        upserted: Number(r && r.upserted) || 0,
        error: (r && r.error) || ''
      });
    } catch (e) {
      out.replenished.push({ city: city.name, scenes: missingScenes, ok: false, upserted: 0, error: errMsg(e) });
    }
  }
  return out;
}

/**
 * 执行商品一致性 / 最低价巡检
 * @param {object} ctx 应用上下文（store/config）
 * @param {object} opts { fetchImpl, samplePerChannel, pageSize, maxPages, channels, mappingLimit,
 *                       cityCheckLimit, replenishLimit, replenish, cities, timeoutMs }
 */
async function runProductConsistencyPatrol(ctx, opts = {}) {
  const now = opts.nowMs || Date.now();
  const liveEnabled = !(ctx.config && ctx.config.liveChannelCalls === false);
  const result = {
    checkedAt: now, skipped: !liveEnabled,
    ...(liveEnabled ? {} : { reason: 'live_disabled' }),
    checked: 0, priceChanges: [], offline: [], channels: [],
    lowestMappings: [], lowestChanged: [],
    missing: [], replenished: [], checkedCities: 0, errors: []
  };
  // 1) 同款映射最低价标注（纯本地计算，不依赖上游开关）
  try {
    const low = await refreshSameProductLowest(ctx, opts, now);
    result.lowestMappings = low.mappings;
    result.lowestChanged = low.changed;
  } catch (e) {
    result.errors.push(`同款最低价巡检失败：${errMsg(e)}`);
  }
  if (!liveEnabled) return result;
  // 2) 同渠道重新拉取比对价格/状态
  try {
    const channels = await ctx.store.list('channels');
    const targetKeys = Array.isArray(opts.channels) && opts.channels.length ? new Set(opts.channels) : null;
    for (const ch of channels) {
      if (!ch || ch.status !== 'connected' || ch.guideOnly) continue;
      if (ch.key === 'jutuike') continue; // 聚推客聚合商品由活动/电商同步任务维护
      if (targetKeys && !targetKeys.has(ch.key)) continue;
      try { await patrolChannel(ctx, ch, opts, result, now); }
      catch (e) { result.errors.push(`巡检 ${ch.key} 失败：${errMsg(e)}`); }
    }
  } catch (e) {
    result.errors.push(`读取渠道失败：${errMsg(e)}`);
  }
  // 3) 缺失品类/城市补拉
  if (opts.replenish !== false) {
    try {
      const mr = await detectAndReplenish(ctx, opts, now);
      result.checkedCities = mr.checkedCities;
      result.missing = mr.missing;
      result.replenished = mr.replenished;
      result.errors.push(...mr.errors);
    } catch (e) {
      result.errors.push(`缺失品类补拉失败：${errMsg(e)}`);
    }
  }
  result.finishedAt = Date.now();
  try {
    console.log(JSON.stringify({
      level: 'info', module: 'productPatrol', checked: result.checked,
      priceChanges: result.priceChanges.length, offline: result.offline.length,
      lowestMappings: result.lowestMappings.length, missing: result.missing.length,
      replenished: result.replenished.length, errors: result.errors.length
    }));
  } catch (e) { /* 日志失败不影响结果 */ }
  return result;
}

module.exports = { runProductConsistencyPatrol, refreshSameProductLowest, detectAndReplenish };
