'use strict';
/**
 * 每日核对脚本：核对商品与商品价格、更新活动（外卖券领取 / 打车 / 直领券等），
 * 失效的去除、新增的增加，并清理目录缓存让小程序尽快展示最新数据。
 *
 * 用法：
 *   node scripts/daily-refresh.js                     # 活动 + 电商商品 + 本地城市目录（刷新已到期城市）
 *   node scripts/daily-refresh.js --activities-only   # 只核对/更新活动
 *   node scripts/daily-refresh.js --products-only     # 只核对商品与价格
 *   node scripts/daily-refresh.js --city=南京市        # 只刷新指定城市目录
 *   node scripts/daily-refresh.js --cities=5          # 最多刷新 5 个到期城市
 *   node scripts/daily-refresh.js --include-light     # 连轻量目录城市一起刷新（默认只刷完整目录的重点城市）
 *   node scripts/daily-refresh.js --skip-ecommerce --skip-cities
 *   node scripts/daily-refresh.js --force             # 忽略「最近已同步」跳过判断，强制全部刷新
 *   node scripts/daily-refresh.js --no-probe          # 跳过活动链接逐个探测
 */
const path = require('node:path');
const { buildConfig, loadEnvFile } = require('../src/env');
const { createStore } = require('../src/store');
const { TtlCache } = require('../src/cache');
const jobs = require('../src/jobs');
const dailyRefresh = require('../src/services/dailyRefresh');

const ROOT = path.resolve(__dirname, '..');
loadEnvFile(path.join(ROOT, '.env'));

function arg(name, def) {
  const hit = process.argv.find(a => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return def;
  const idx = hit.indexOf('=');
  return idx >= 0 ? hit.slice(idx + 1) : true;
}
function flag(name) {
  const v = arg(name, false);
  return v === true || v === 'true' || v === '1';
}
function ts() { return new Date().toISOString(); }

(async () => {
  const config = buildConfig({ NODE_ENV: process.env.NODE_ENV || 'production' });
  const store = await createStore(config);
  const ctx = { config, store, cache: new TtlCache({ maxEntries: 2000 }) };
  const activitiesOnly = flag('activities-only');
  const productsOnly = flag('products-only');
  const opts = {
    activities: !productsOnly,
    ecommerce: !activitiesOnly && !flag('skip-ecommerce'),
    cities: !activitiesOnly && !flag('skip-cities'),
    city: String(arg('city', '') || ''),
    cityLimit: Math.max(0, Number(arg('cities', 0)) || 0),
    includeLight: flag('include-light'),
    ttlHours: Math.max(1, Number(arg('ttlHours', 20)) || 20),
    maxAgeHours: Math.max(1, Number(arg('maxAgeHours', 20)) || 20),
    writePauseMs: arg('writePauseMs', undefined) === undefined ? 500 : Math.max(0, Number(arg('writePauseMs')) || 0),
    force: flag('force'),
    probe: !flag('no-probe'),
    patrol: !flag('no-patrol')
  };
  console.log(`[${ts()}] 开始每日核对：${JSON.stringify({ activities: opts.activities, ecommerce: opts.ecommerce, cities: opts.cities, city: opts.city || '-', cityLimit: opts.cityLimit, force: opts.force })}`);
  const res = await jobs.withLock(ctx, 'job:daily_refresh', 4 * 3600 * 1000, async () => {
    const report = await dailyRefresh.runDailyRefresh(ctx, opts);
    console.log(JSON.stringify(report, null, 2));
    console.log(`[${ts()}] 完成：${report.summary}`);
    return report;
  });
  if (res && res.skipped) {
    console.error(`[${ts()}] 每日核对任务正在运行中（job:daily_refresh 已被占用），跳过本次执行`);
  } else if (res && Array.isArray(res.errors) && res.errors.length) {
    console.error(`[${ts()}] 部分步骤异常：${res.errors.join('；')}`);
    process.exitCode = 1;
  }
  try { if (store && typeof store.close === 'function') await store.close(); } catch (e) { /* ignore */ }
  process.exit(process.exitCode || 0);
})().catch((e) => { console.error(e); process.exit(1); });
