'use strict';

/**
 * 每日核对与刷新（商品 / 商品价格 / 活动）：
 * 1) 活动：全量同步聚推客活动（外卖券领取、打车券、直领券等）→ 新增、更新、过期/上游移除下线；
 *    逐个核验活动链接（失效下线、恢复上线），清理失效活动对应的合成商品；
 * 2) 电商商品：核对京东直连 / 聚推客京东 / 淘宝 / 抖音最近是否同步过，超时则补跑同步（更新价格/佣金、下架失效）；
 * 3) 本地生活（美团）：刷新已到期城市目录（更新价格/销量，下架上游已标记不可售的商品），节流写入避免影响线上；
 * 4) 清理目录进程内缓存，让小程序尽快展示最新数据；结果写入 job_runs 便于后台查看。
 */
const cityCatalog = require('./cityCatalog');
const activityMaintenance = require('./activityMaintenance');
const jutuikeSync = require('../integrations/jutuikeSync');
const catalog = require('./catalog');

const EC_CHANNELS = [
  { key: 'jd', type: 'jd_product_sync', label: '京东直连', maxAgeHours: 20, job: 'jobSyncJdProducts' },
  { key: 'jutuike_jd', type: 'jutuike_jd_sync', label: '聚推客京东', maxAgeHours: 20, job: 'jobSyncJutuikeJdProducts' },
  { key: 'taobao', type: 'ecommerce_sync', label: '淘宝', maxAgeHours: 20, job: 'jobSyncJutuikeEcommerce' },
  { key: 'douyin', type: 'douyin_sync', label: '抖音', maxAgeHours: 20, job: 'jobSyncDouyinProducts' },
  { key: 'pdd', type: 'pdd_sync', label: '拼多多', maxAgeHours: 20, job: 'jobSyncJutuikePddProducts' },
  { key: 'haojingke', type: 'haojingke_sync', label: '香折拼多多', maxAgeHours: 12, job: 'jobSyncHaojingkeProducts' }
];

// 仅统计成功执行记录：上次同步失败时不应阻止每日补跑（否则失败渠道会连续 20 小时不重试）
async function latestRunAt(ctx, type) {
  try {
    const r = await ctx.store.query('job_runs', {
      where: { type }, orderBy: 'createdAt', orderDir: 'desc', limit: 10, offset: 0, skipCount: true
    });
    const first = ((r && r.items) || []).find(it => it && (it.status === 'success' || it.status == null)) || null;
    return first ? Number(first.createdAt) || 0 : 0;
  } catch (e) { return 0; }
}

function summarizeEcommerce(key, res) {
  const r = res || {};
  const num = (v) => Number(v) || 0;
  if (key === 'jd') {
    const p = r.products || {};
    return { fetched: num(r.fetched), upserted: num(p.upserted), skipped: num(p.skipped), offline: 0, error: p.error || '' };
  }
  if (key === 'jutuike_jd' || key === 'taobao' || key === 'pdd' || key === 'haojingke') {
    return { fetched: num(r.fetched), upserted: num(r.upserted), offline: num(r.offlineOld), errors: (r.errors || []).slice(0, 2), mode: r.mode || '' };
  }
  if (key === 'douyin') {
    return { upserted: num(r.upserted), fetched: 0, offline: 0, errors: (r.errors || []).slice(0, 2) };
  }
  return {};
}

/** 1) 活动同步与核验：外卖券 / 打车 / 直领券等全部活动，新增、更新、失效下线、恢复上线 */
async function refreshActivities(ctx, opts = {}) {
  const out = { synced: null, probed: null, expiredOffline: 0, productsOffline: 0, noLinkOffline: 0, online: 0, errors: [] };
  const channel = await ctx.store.get('channels', 'jutuike');
  if (!channel || channel.status !== 'connected') {
    out.errors.push('聚推客渠道未连接');
    return out;
  }
  try {
    out.synced = await jutuikeSync.syncActivities(ctx, channel, { maxPages: 10, pageSize: 100 });
  } catch (e) {
    out.errors.push(`活动同步失败：${(e && e.message) || e}`);
  }
  // 在线但缺少 actId（无法生成参与链接）的聚推客活动视为无效，直接下线
  try {
    const acts = await ctx.store.list('activities');
    for (const a of acts) {
      if (!a || a.status !== 'online') continue;
      if (a.source !== 'jutuike' || Number(a.actId) > 0) continue;
      await ctx.store.transaction(async (tx) => {
        const cur = await tx.get('activities', a.id);
        if (!cur || cur.status !== 'online') return;
        const ts = Date.now();
        await tx.update('activities', a.id, { status: 'offline', offlineReason: 'no_link', offlineAt: ts, updatedAt: ts }, { expectedVersion: cur._v });
        out.noLinkOffline += 1;
      });
    }
  } catch (e) {
    out.errors.push(`活动链接清理失败：${(e && e.message) || e}`);
  }
  // 逐个核验活动链接（失效下线 / 恢复上线）
  if (opts.probe !== false) {
    try {
      out.probed = await activityMaintenance.probeAllActivities(ctx, { concurrency: Number(opts.probeConcurrency) || 4 });
    } catch (e) {
      out.errors.push(`活动链接核验失败：${(e && e.message) || e}`);
    }
  }
  // 过期活动下线 + 对应合成活动商品清理
  try {
    const m = await activityMaintenance.runActivityMaintenance(ctx, { probe: false });
    out.expiredOffline = m.expiredOffline || 0;
    out.productsOffline = m.productsOffline || 0;
  } catch (e) {
    out.errors.push(`活动维护失败：${(e && e.message) || e}`);
  }
  try {
    const now = Date.now();
    const acts = await ctx.store.list('activities');
    out.online = acts.filter(a => a && a.status === 'online' && (!a.endAt || Number(a.endAt) > now)).length;
  } catch (e) { /* ignore */ }
  return out;
}

/** 2) 电商商品与价格核对：最近未同步（默认 20 小时内）的渠道补跑同步，更新价格并下架失效 */
async function refreshEcommerce(ctx, opts = {}) {
  const out = { channels: [] };
  const jobs = require('../jobs');
  const maxAgeMs = Math.max(1, Number(opts.maxAgeHours) || 20) * 3600 * 1000;
  const force = opts.force === true;
  for (const ch of EC_CHANNELS) {
    const last = await latestRunAt(ctx, ch.type);
    if (!force && last > 0 && Date.now() - last < maxAgeMs) {
      out.channels.push({ key: ch.key, label: ch.label, skipped: true, reason: 'recently_synced', lastRunAt: last });
      continue;
    }
    const fn = jobs[ch.job];
    if (typeof fn !== 'function') {
      out.channels.push({ key: ch.key, label: ch.label, ok: false, error: '任务函数缺失' });
      continue;
    }
    const t0 = Date.now();
    try {
      const res = await fn(ctx);
      out.channels.push({ key: ch.key, label: ch.label, ok: true, elapsedMs: Date.now() - t0, ...summarizeEcommerce(ch.key, res) });
    } catch (e) {
      out.channels.push({ key: ch.key, label: ch.label, ok: false, error: (e && e.message) || String(e), elapsedMs: Date.now() - t0 });
    }
  }
  return out;
}

/** 3) 本地生活（美团）商品与价格核对：刷新到期城市目录，更新价格并下架上游不可售商品
 *  - 完整目录城市（richVersion 达标）优先，使用全量供给；
 *  - 轻量城市分步刷新（CITY_WARM_FEEDS 中等深度供给，不覆盖 richVersion），默认每日限量轮转，逐步覆盖更多城市；
 *  - 并发与总时长受控（默认并发 2、时间预算 45 分钟），剩余城市下次续跑。
 */
async function refreshLocalCities(ctx, opts = {}) {
  const now = Date.now();
  const ttlMs = Math.max(1, Number(opts.ttlHours) || 20) * 3600 * 1000;
  const maxCities = Math.max(0, Number(opts.cityLimit) || 0);
  const only = String(opts.city || '').trim();
  const concurrency = Math.max(1, Math.min(4, Number(opts.concurrency) || 2));
  const timeBudgetMs = Math.max(60000, Number(opts.timeBudgetMs) || 45 * 60 * 1000);
  const lightLimit = Math.max(0, Number(opts.lightCityLimit !== undefined ? opts.lightCityLimit : 40));
  const deadline = now + timeBudgetMs;
  const out = { refreshed: [], skipped: 0, deferred: 0, upserted: 0, offlineInvalid: 0, errors: [] };
  let recs = [];
  try { recs = await ctx.store.list('city_catalogs'); }
  catch (e) { out.errors.push(`读取城市目录失败：${(e && e.message) || e}`); return out; }
  // 完整目录城市优先；轻量城市默认也纳入分步刷新（includeLight=false 可关闭）
  const includeLight = opts.includeLight !== false || !!only;
  const minRich = Number(cityCatalog.CATALOG_VERSION) || 5;
  const cities = recs
    // 空目录城市（上次同步失败 count=0）也纳入刷新，避免永久不再重试；未同步过的城市不参与轮转
    .filter(r => r && (Number(r.count) > 0 || Number(r.syncedAt) > 0))
    .filter(r => !only || r.city === only || r.id === only)
    .map(r => ({ city: r.city || r.id, syncedAt: Number(r.syncedAt) || 0, rich: (Number(r.richVersion) || 0) >= minRich }))
    .sort((a, b) => a.syncedAt - b.syncedAt);
  const richDue = [];
  const lightDue = [];
  for (const c of cities) {
    if (!c.rich && !includeLight) { out.skipped += 1; continue; }
    if (only || opts.force === true || now - c.syncedAt >= ttlMs) {
      if (c.rich) richDue.push(c); else lightDue.push(c);
    } else {
      out.skipped += 1;
    }
  }
  // 轻量城市每日限量轮转：按最久未刷新排序，避免单日刷新数百城拖垮服务器
  const lightTargets = only ? lightDue : lightDue.slice(0, lightLimit);
  if (lightDue.length > lightTargets.length) out.deferred += lightDue.length - lightTargets.length;
  let targets = richDue.concat(lightTargets);
  if (maxCities > 0 && targets.length > maxCities) {
    out.deferred += targets.length - maxCities;
    targets = targets.slice(0, maxCities);
  }
  let cursor = 0;
  const runOne = async (entry) => {
    const name = entry.city;
    const t0 = Date.now();
    try {
      const res = await cityCatalog.ensureCitySynced(ctx, name, {
        force: true,
        // 每日刷新统一使用中等深度供给：重点城市也不再跑 500+ feed 整城全量，避免长时间占住同步槽位拖慢用户切城首屏
        feeds: cityCatalog.CITY_WARM_FEEDS,
        writePauseMs: opts.writePauseMs !== undefined ? opts.writePauseMs : 200,
        fetchImpl: opts.fetchImpl,
        timeoutMs: opts.timeoutMs
      });
      const item = {
        city: name, tier: entry.rich ? 'rich' : 'light',
        ok: !!(res && res.ok !== false && !res.error),
        count: res && res.count,
        fetched: res && res.fetched,
        upserted: res && res.upserted,
        offlineInvalid: res && res.offlineInvalid,
        errors: (res && res.errors || []).slice(0, 2),
        elapsedMs: Date.now() - t0
      };
      if (res && res.error) item.error = res.error;
      out.refreshed.push(item);
      out.upserted += Number(res && res.upserted) || 0;
      out.offlineInvalid += Number(res && res.offlineInvalid) || 0;
      if (res && res.error) out.errors.push(`${name}:${res.error}`);
    } catch (e) {
      const msg = (e && e.message) || String(e);
      out.refreshed.push({ city: name, tier: entry.rich ? 'rich' : 'light', ok: false, error: msg, elapsedMs: Date.now() - t0 });
      out.errors.push(`${name}:${msg}`);
    }
  };
  const worker = async () => {
    while (cursor < targets.length) {
      if (Date.now() > deadline) break;
      const entry = targets[cursor];
      cursor += 1;
      await runOne(entry);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, worker));
  if (cursor < targets.length) out.deferred += targets.length - cursor;
  return out;
}

// 热门城市高频刷新列表：热门城市/门店套餐变化快，优先每 45 分钟刷新一轮，普通城市继续每日轮转
const HOT_CITY_REFRESH_LIST = ['北京市', '上海市', '广州市', '深圳市', '成都市', '杭州市', '南京市', '武汉市', '西安市', '重庆市', '苏州市', '天津市'];

/**
 * 热门城市目录高频刷新：
 * - 每轮最多刷新 12 个热门城市，并发 2、时间预算 10 分钟；
 * - 45 分钟内已刷新过的城市跳过，避免重复请求上游；
 * - dryRun 用于测试/后台预览目标城市列表。
 */
async function refreshHotCities(ctx, opts = {}) {
  const now = Date.now();
  const ttlMs = Math.max(10, Number(opts.ttlMinutes) || 45) * 60 * 1000;
  const allTargets = (Array.isArray(opts.cities) && opts.cities.length ? opts.cities : HOT_CITY_REFRESH_LIST)
    .map(s => String(s || '').trim()).filter(Boolean)
    .slice(0, Math.max(1, Number(opts.limit) || HOT_CITY_REFRESH_LIST.length));
  if (opts.dryRun === true) {
    return { dryRun: true, targets: allTargets, refreshed: [], skipped: 0, deferred: 0, upserted: 0, offlineInvalid: 0, errors: [] };
  }
  let recs = [];
  try { recs = await ctx.store.list('city_catalogs'); } catch (e) { recs = []; }
  const recMap = new Map((recs || []).filter(Boolean).map(r => [r.city || r.id, r]));
  const due = [];
  let skipped = 0;
  for (const name of allTargets) {
    const rec = recMap.get(name);
    if (!opts.force && rec && now - (Number(rec.syncedAt) || 0) < ttlMs) { skipped += 1; continue; }
    due.push(name);
  }
  const out = { targets: allTargets, refreshed: [], skipped, deferred: 0, upserted: 0, offlineInvalid: 0, errors: [] };
  if (!due.length) return out;
  const concurrency = Math.max(1, Math.min(3, Number(opts.concurrency) || 2));
  const deadline = now + Math.max(60000, Number(opts.timeBudgetMs) || 10 * 60 * 1000);
  let cursor = 0;
  const worker = async () => {
    while (cursor < due.length) {
      if (Date.now() > deadline) break;
      const name = due[cursor++];
      const t0 = Date.now();
      try {
        const res = await cityCatalog.ensureCitySynced(ctx, name, {
          force: true,
          feeds: cityCatalog.CITY_WARM_FEEDS,
          writePauseMs: opts.writePauseMs !== undefined ? opts.writePauseMs : 400,
          fetchImpl: opts.fetchImpl,
          timeoutMs: opts.timeoutMs
        });
        const item = { city: name, ok: !!(res && res.ok !== false && !res.error), count: res && res.count, fetched: res && res.fetched, upserted: res && res.upserted, offlineInvalid: res && res.offlineInvalid, elapsedMs: Date.now() - t0 };
        if (res && res.error) { item.error = res.error; out.errors.push(`${name}:${res.error}`); }
        out.refreshed.push(item);
        out.upserted += Number(res && res.upserted) || 0;
        out.offlineInvalid += Number(res && res.offlineInvalid) || 0;
      } catch (e) {
        const msg = (e && e.message) || String(e);
        out.refreshed.push({ city: name, ok: false, error: msg, elapsedMs: Date.now() - t0 });
        out.errors.push(`${name}:${msg}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, due.length) }, worker));
  if (cursor < due.length) out.deferred = due.length - cursor;
  return out;
}

function buildSummary(report) {
  const bits = [];
  const a = report.activities;
  if (a) {
    const parts = [`在线 ${a.online} 个`];
    if (a.synced) parts.push(`拉取 ${a.synced.fetched || 0}/新增更新 ${a.synced.upserted || 0}/上游下线 ${a.synced.offline || 0}`);
    if (a.expiredOffline) parts.push(`过期下线 ${a.expiredOffline}`);
    if (a.probed) {
      if (a.probed.offline) parts.push(`链接失效下线 ${a.probed.offline}`);
      if (a.probed.restored) parts.push(`恢复上线 ${a.probed.restored}`);
    }
    if (a.noLinkOffline) parts.push(`无链接下线 ${a.noLinkOffline}`);
    if (a.productsOffline) parts.push(`清理活动商品 ${a.productsOffline}`);
    bits.push(`活动：${parts.join('，')}`);
  }
  const e = report.ecommerce;
  if (e) {
    const chBits = e.channels.map(c => {
      if (c.skipped) return `${c.label} 已同步`;
      if (c.ok === false) return `${c.label} 失败`;
      const p = [`更新 ${c.upserted || 0}`];
      if (c.offline) p.push(`下架 ${c.offline}`);
      return `${c.label} ${p.join('/')}`;
    });
    bits.push(`电商：${chBits.join('；') || '无'}`);
  }
  const c = report.cities;
  if (c) {
    bits.push(`本地城市：刷新 ${c.refreshed.length} 个城市（新增/调价 ${c.upserted}，下架失效 ${c.offlineInvalid}），跳过未到期 ${c.skipped} 个${c.deferred ? `，顺延 ${c.deferred} 个` : ''}`);
  }
  const p = report.patrol;
  if (p) {
    if (p.skipped) bits.push('一致性巡检：已跳过（真实联调关闭）');
    else bits.push(`一致性巡检：抽查 ${p.checked || 0} 个商品，调价 ${(p.priceChanges || []).length}，下架 ${(p.offline || []).length}，同款最低价标注 ${(p.lowestMappings || []).length}，缺失品类补拉 ${(p.replenished || []).length} 城`);
  }
  return bits.join('；');
}

/** 执行每日核对与刷新（活动 + 电商商品 + 本地城市），返回结构化报告 */
async function runDailyRefresh(ctx, opts = {}) {
  const startedAt = Date.now();
  const report = { startedAt, activities: null, ecommerce: null, cities: null, errors: [] };
  if (opts.activities !== false) {
    try { report.activities = await refreshActivities(ctx, opts); }
    catch (e) { report.errors.push(`活动刷新异常：${(e && e.message) || e}`); }
  }
  if (opts.ecommerce !== false) {
    try { report.ecommerce = await refreshEcommerce(ctx, opts); }
    catch (e) { report.errors.push(`电商刷新异常：${(e && e.message) || e}`); }
  }
  if (opts.cities !== false) {
    try { report.cities = await refreshLocalCities(ctx, opts); }
    catch (e) { report.errors.push(`城市目录刷新异常：${(e && e.message) || e}`); }
  }
  // 4) 商品一致性/最低价巡检：同渠道重新拉取比对价格与状态、同款映射最低价标注、缺失品类/城市补拉
  report.patrol = null;
  if (opts.patrol !== false) {
    try {
      const productPatrol = require('./productPatrol');
      report.patrol = await productPatrol.runProductConsistencyPatrol(ctx, opts);
    } catch (e) {
      report.errors.push(`商品一致性巡检异常：${(e && e.message) || e}`);
    }
  }
  // 汇总子任务失败到顶层 errors，供调度层判断是否需要当日重试（成功前不写完成标记，最多重试 3 次）
  const partial = [];
  if (report.activities && (report.activities.errors || []).length) {
    partial.push(...report.activities.errors.map(e => `活动：${e}`));
  }
  if (report.ecommerce && Array.isArray(report.ecommerce.channels)) {
    for (const c of report.ecommerce.channels) {
      if (c && c.ok === false) partial.push(`电商 ${c.label || c.key}：${c.error || '同步失败'}`);
    }
  }
  if (report.cities && (report.cities.errors || []).length) {
    partial.push(...report.cities.errors.map(e => `本地城市：${e}`));
  }
  for (const e of partial) {
    const msg = String(e || '').slice(0, 200);
    if (msg && !report.errors.includes(msg)) report.errors.push(msg);
  }
  try { catalog.clearCatalogCaches(ctx); } catch (e) { /* ignore */ }
  report.finishedAt = Date.now();
  report.elapsedMs = report.finishedAt - startedAt;
  report.summary = buildSummary(report);
  return report;
}

module.exports = { runDailyRefresh, refreshActivities, refreshEcommerce, refreshLocalCities, refreshHotCities, HOT_CITY_REFRESH_LIST };
