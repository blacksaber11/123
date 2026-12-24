'use strict';
/**
 * 淘宝联盟直连商品全量同步：
 * 遍历全部品类关键词，每个关键词翻页到接口末页（50001/无结果自动结束），去重后批量落库。
 * 用法：node scripts/sync-taobao-full.js [--keywords=女装,零食] [--maxPages=150] [--pageSize=100] [--delayMs=60] [--force]
 */
const fs = require('node:fs');
const path = require('node:path');
const { buildConfig, loadEnvFile } = require('../src/env');
const { createStore } = require('../src/store');
const channelSync = require('../src/integrations/channelSync');
const channelAdapters = require('../src/integrations/channelAdapters');
const { newId } = require('../src/util');

const ROOT = path.resolve(__dirname, '..');
loadEnvFile(path.join(ROOT, '.env'));

function arg(name, def) {
  const hit = process.argv.find(a => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return def;
  const idx = hit.indexOf('=');
  return idx >= 0 ? hit.slice(idx + 1) : true;
}

const PROGRESS_FILE = arg('progress', '/tmp/taobao-full-sync-progress.json');
const FORCE = arg('force', false) === true;
const PAGE_SIZE = Math.max(1, Math.min(100, Number(arg('pageSize', 100)) || 100));
const MAX_PAGES = Math.max(1, Math.min(150, Number(arg('maxPages', 150)) || 150));
const DELAY_MS = Math.max(0, Math.min(2000, Number(arg('delayMs', 60)) || 60));

function loadProgress() {
  try {
    const j = JSON.parse(fs.readFileSync(PROGRESS_FILE, 'utf8'));
    return j && typeof j === 'object' ? j : { done: {}, failed: {} };
  } catch { return { done: {}, failed: {} }; }
}
function saveProgress(p) {
  try { fs.writeFileSync(PROGRESS_FILE, JSON.stringify(p, null, 2)); } catch {}
}
function ts() { return new Date().toISOString(); }

(async () => {
  const config = buildConfig({ NODE_ENV: process.env.NODE_ENV || 'production' });
  const store = await createStore(config);
  const ctx = { config, store, cache: null };
  const channel = await store.get('channels', 'taobao');
  if (!channel || channel.status !== 'connected') throw new Error('淘宝直连渠道未连接');

  const allKeywords = channelAdapters.TAOBAO_UPGRADE_KEYWORDS || [];
  const kwArg = arg('keywords', '');
  const keywords = kwArg ? String(kwArg).split(',').map(s => s.trim()).filter(Boolean) : allKeywords;
  const progress = FORCE ? { done: {}, failed: {} } : loadProgress();
  const startedAt = Date.now();
  console.log(`[${ts()}] 开始淘宝全量商品同步：关键词 ${keywords.length} 个，pageSize=${PAGE_SIZE}，maxPages=${MAX_PAGES}，delayMs=${DELAY_MS}`);

  let totalFetched = 0;
  let totalUpserted = 0;
  let totalSkipped = 0;
  for (let i = 0; i < keywords.length; i += 1) {
    const kw = keywords[i];
    if (progress.done[kw] && !FORCE) {
      console.log(`[${ts()}] (${i + 1}/${keywords.length}) 跳过已完成关键词：${kw}`);
      continue;
    }
    const t0 = Date.now();
    try {
      const r = await channelSync.syncChannelProducts(ctx, { ...channel, key: 'taobao' }, {
        pageSize: PAGE_SIZE, maxPages: MAX_PAGES, delayMs: DELAY_MS, deferWrites: true, searchText: kw
      });
      const writes = (r && Array.isArray(r.pendingWrites)) ? r.pendingWrites : [];
      let applied = { upserted: 0, skipped: 0 };
      if (writes.length) {
        for (let b = 0; b < writes.length; b += 300) {
          const part = writes.slice(b, b + 300);
          const a = await channelSync.applyProductWrites(ctx, part, 300);
          applied.upserted += a.upserted || 0;
          applied.skipped += a.skipped || 0;
        }
      }
      const stat = {
        pages: r.pages || 0, fetched: r.fetched || 0, writes: writes.length,
        upserted: applied.upserted, skipped: applied.skipped,
        ms: Date.now() - t0, at: Date.now()
      };
      progress.done[kw] = stat;
      delete progress.failed[kw];
      saveProgress(progress);
      totalFetched += stat.fetched;
      totalUpserted += stat.upserted;
      totalSkipped += stat.skipped;
      console.log(`[${ts()}] (${i + 1}/${keywords.length}) ${kw} 完成：${stat.pages} 页 / 拉取 ${stat.fetched} / 写入 ${stat.writes} / 入库 ${stat.upserted} / 跳过 ${stat.skipped} / 用时 ${(stat.ms / 1000).toFixed(1)}s`);
    } catch (e) {
      const msg = (e && e.message) || String(e);
      progress.failed[kw] = { error: msg, at: Date.now() };
      saveProgress(progress);
      console.error(`[${ts()}] (${i + 1}/${keywords.length}) ${kw} 失败：${msg}`);
    }
  }

  let activeCount = null;
  try {
    const q = await store.query('products', { where: { status: 'active', channelKey: 'taobao', scene: 'ec' }, limit: 1, offset: 0 });
    activeCount = q && typeof q.total === 'number' ? q.total : null;
  } catch {}
  const now = Date.now();
  const summary = {
    mode: 'direct_full', keywords: keywords.length, totalFetched, totalUpserted, totalSkipped,
    activeCount, ms: now - startedAt, progressFile: PROGRESS_FILE
  };
  try {
    await store.insert('job_runs', newId('jr'), {
      type: 'ecommerce_sync', channelKey: 'taobao', status: 'success', actorId: 'manual_full_sync',
      note: `淘宝全量商品同步：关键词 ${keywords.length} 个，拉取 ${totalFetched}，入库 ${totalUpserted}，当前在售 ${activeCount == null ? '-' : activeCount}`.slice(0, 300),
      result: summary, createdAt: now
    });
  } catch {}
  console.log(`[${ts()}] 全部完成：${JSON.stringify(summary)}`);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
