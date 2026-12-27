'use strict';
/**
 * 城市目录静态快照离线生成：
 *  - 小程序冷启动直接拉静态 JSON（Nginx/CDN 直出，不再请求 Node 与 MySQL）
 *  - 通过本机 /api/catalog/sync?city=..&light=1 生成与线上一致的轻量目录，写入 static-catalog/<城市>.json(.gz)
 *  - 定时批量刷新：优先刷新重点城市，其余城市按游标轮转，数小时内全量覆盖
 *
 * 用法：
 *   node scripts/buildStaticCatalog.js --all            # 全量生成/刷新（首次预热用）
 *   node scripts/buildStaticCatalog.js --limit=40       # 增量：重点城市 + 游标后续城市
 *   node scripts/buildStaticCatalog.js --city=桂林市     # 单城市
 *   node scripts/buildStaticCatalog.js --limit=40 --port=3100 --concurrency=2
 */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { buildConfig, loadEnvFile } = require('../src/env');
const { createStore } = require('../src/store');

const ROOT = path.resolve(__dirname, '..');
loadEnvFile(path.join(ROOT, '.env'));

function arg(name, def) {
  const hit = process.argv.find(a => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return def;
  const idx = hit.indexOf('=');
  return idx >= 0 ? hit.slice(idx + 1) : true;
}
function flag(name) { const v = arg(name, false); return v === true || v === 'true' || v === '1'; }

const OUT_DIR = path.join(ROOT, 'static-catalog');
const CURSOR_FILE = path.join(OUT_DIR, '.cursor');
const MANIFEST_FILE = path.join(OUT_DIR, 'manifest.json');
const PRIORITY = [
  '北京市', '上海市', '广州市', '深圳市', '杭州市', '成都市', '重庆市', '武汉市', '西安市', '南京市', '苏州市', '天津市',
  '长沙市', '郑州市', '东莞市', '青岛市', '宁波市', '佛山市', '合肥市', '福州市', '厦门市', '济南市', '大连市', '沈阳市',
  '昆明市', '贵阳市', '南宁市', '桂林市', '哈尔滨市', '长春市', '石家庄市', '太原市', '南昌市', '泉州市', '无锡市', '温州市',
  '珠海市', '惠州市', '中山市', '海口市', '三亚市', '洛阳市', '金华市', '义乌市', '绵阳市'
];

function gzipJson(text) {
  return zlib.gzipSync(Buffer.from(text, 'utf8'), { level: 6 });
}
function writeAtomic(file, data) {
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const port = Number(arg('port', process.env.PORT || 3100));
  const base = `http://127.0.0.1:${port}`;
  const single = String(arg('city', '') || '').trim();
  const all = flag('all');
  const limit = Math.max(1, Number(arg('limit', 40)) || 40);
  const concurrency = Math.max(1, Math.min(4, Number(arg('concurrency', 2)) || 2));
  const timeoutMs = Math.max(5000, Number(arg('timeout', 45000)) || 45000);

  const config = buildConfig({ NODE_ENV: process.env.NODE_ENV || 'production' });
  const store = await createStore(config);
  let cities = [];
  try {
    const rows = await store.list('city_catalogs').catch(() => []);
    cities = (rows || []).map(r => ({ id: String(r.id || r.name || '').trim(), count: Number(r.count) || 0, updatedAt: Number(r.updatedAt) || 0 }))
      .filter(c => c.id && /[\u4e00-\u9fa5]/.test(c.id));
  } catch (e) {
    console.error('读取 city_catalogs 失败：', e.message);
  }
  if (!cities.length) cities = PRIORITY.map(c => ({ id: c, count: 0, updatedAt: 0 }));
  const byId = new Map(cities.map(c => [c.id, c]));
  // 重点城市优先，其余按商品数量/更新时间排序
  const prio = [];
  for (const name of PRIORITY) if (byId.has(name)) { prio.push(byId.get(name)); byId.delete(name); }
  const rest = Array.from(byId.values()).sort((a, b) => (b.count - a.count) || (b.updatedAt - a.updatedAt));

  let targets = [];
  if (single) {
    targets = [single];
  } else if (all) {
    targets = prio.concat(rest).map(c => c.id);
  } else {
    let cursor = 0;
    try { cursor = Number(JSON.parse(fs.readFileSync(CURSOR_FILE, 'utf8')).cursor) || 0; } catch (e) { cursor = 0; }
    // 每次固定刷新最热 15 城；其余城市（含重点城市名单后半段）按游标轮转，避免只刷新前 15 个重点城市
    const allIds = prio.map(c => c.id).concat(rest.map(c => c.id));
    const refreshTop = allIds.slice(0, 15);
    const restIds = allIds.slice(15);
    const need = Math.max(0, limit - refreshTop.length);
    const picked = [];
    for (let i = 0; i < need && restIds.length; i += 1) {
      picked.push(restIds[(cursor + i) % restIds.length]);
    }
    cursor = restIds.length ? (cursor + picked.length) % restIds.length : 0;
    try { writeAtomic(CURSOR_FILE, JSON.stringify({ cursor, updatedAt: Date.now() })); } catch (e) { /* ignore */ }
    targets = Array.from(new Set(refreshTop.concat(picked)));
  }

  let manifest = { updatedAt: 0, cities: {} };
  try { manifest = JSON.parse(fs.readFileSync(MANIFEST_FILE, 'utf8')) || manifest; } catch (e) { manifest = { updatedAt: 0, cities: {} }; }
  manifest.cities = manifest.cities || {};

  console.log(`[static-catalog] 开始生成 ${targets.length} 个城市（port=${port} concurrency=${concurrency}）`);
  let ok = 0; let fail = 0; let skipped = 0; let idx = 0;
  const startedAt = Date.now();
  async function worker() {
    while (idx < targets.length) {
      const city = targets[idx++];
      // noSync=1：只读已有目录生成快照，不触发后台城市同步，避免批量生成拖慢线上
      const url = `${base}/api/catalog/sync?city=${encodeURIComponent(city)}&light=1&noSync=1`;
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), timeoutMs);
      try {
        const res = await fetch(url, { signal: ac.signal, headers: { 'Accept-Encoding': 'gzip', 'X-Static-Builder': '1' } });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        const items = Array.isArray(data && data.items) ? data.items : [];
        if (!items.length) { skipped += 1; console.log(`  skip ${city}: 0 items`); continue; }
        data.staticSnapshot = true;
        data.staticGeneratedAt = Date.now();
        // serverTime 用生成时间：客户端据此做后续增量同步，补齐快照生成后的变更
        data.serverTime = data.staticGeneratedAt;
        data.mode = 'full';
        data.citySyncing = false;
        data.cityReady = true;
        data.removedIds = [];
        data.nearby = null;
        const text = JSON.stringify(data);
        writeAtomic(path.join(OUT_DIR, `${city}.json`), text);
        writeAtomic(path.join(OUT_DIR, `${city}.json.gz`), gzipJson(text));
        manifest.cities[city] = { items: items.length, catalogVersion: data.catalogVersion || 0, generatedAt: data.staticGeneratedAt, bytes: Buffer.byteLength(text) };
        ok += 1;
        if (ok % 10 === 0) console.log(`  ...已生成 ${ok}/${targets.length}（${city} ${items.length} 条）`);
      } catch (e) {
        fail += 1;
        console.log(`  fail ${city}: ${e && e.message}`);
      } finally {
        clearTimeout(timer);
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }).map(() => worker()));
  manifest.updatedAt = Date.now();
  try { writeAtomic(MANIFEST_FILE, JSON.stringify(manifest)); } catch (e) { /* ignore */ }
  console.log(`[static-catalog] 完成：成功 ${ok}，跳过 ${skipped}，失败 ${fail}，耗时 ${Math.round((Date.now() - startedAt) / 1000)}s`);
  try { if (store && typeof store.close === 'function') await store.close(); } catch (e) { /* ignore */ }
  process.exit(fail && !ok ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
