'use strict';
/**
 * 商品表归档与容量治理（可每日/每周定时执行，幂等）：
 *  1) 下架（offline）超过 3 天的商品移入 products_archive（保留完整 doc，可回查/恢复），避免冷表越积越大
 *  2) 超出城市/网格供给上限的商品按排序权重保留头部、其余归档：
 *     每城每个场景只保留轻量目录 2~3 倍头部商品（团购 2200 / 外卖 1000 / 闪购 800 / 酒店 900 / 门票 900），
 *     附近网格按距离保留最近 400 条；其余归档，主表保持在百万级头部供给，索引更小、查询更快
 *
 * 用法：
 *   node scripts/archiveProducts.js                # 执行归档
 *   node scripts/archiveProducts.js --dry-run      # 只统计不动数据
 *   node scripts/archiveProducts.js --city=桂林市   # 只处理指定城市
 *   node scripts/archiveProducts.js --inactive-only
 */
const path = require('node:path');
const mysql = require('mysql2/promise');
const { loadEnvFile } = require('../src/env');

const ROOT = path.resolve(__dirname, '..');
loadEnvFile(path.join(ROOT, '.env'));

function arg(name, def) {
  const hit = process.argv.find(a => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return def;
  const idx = hit.indexOf('=');
  return idx >= 0 ? hit.slice(idx + 1) : true;
}
function flag(name) { const v = arg(name, false); return v === true || v === 'true' || v === '1'; }

const CITY_CAPS = { groupbuy: 2200, waimai: 1000, instant: 800, hotel: 900, ticket: 900 };
const NEARBY_CAPS = { groupbuy: 400, waimai: 260, instant: 260, hotel: 260, ticket: 260 };
const SCENES = Object.keys(CITY_CAPS);
const BATCH = 1000;
// 单次运行最多搬移行数（默认 4 万行 ≈ 5~6 分钟）：避免一次归档把数据库 IO 长时间占满，定时任务按天分批消化
const DEFAULT_MAX_ROWS = 40000;
const OFFLINE_KEEP_MS = 3 * 24 * 3600 * 1000;

async function main() {
  const dry = flag('dry-run');
  const inactiveOnly = flag('inactive-only');
  const onlyCity = String(arg('city', '') || '').trim();
  const maxRows = Math.max(0, Number(arg('max-rows', DEFAULT_MAX_ROWS)) || 0);
  let movedTotal = 0;
  const budgetLeft = () => (maxRows > 0 ? maxRows - movedTotal : 999999999);
  const conn = await mysql.createConnection({
    host: process.env.MYSQL_HOST || '127.0.0.1',
    port: Number(process.env.MYSQL_PORT || 3306),
    user: process.env.MYSQL_USER,
    password: process.env.MYSQL_PASSWORD,
    database: process.env.MYSQL_DATABASE,
    multipleStatements: false
  });
  // 归档是离线搬运，不需要写 binlog（大幅提升批量搬移速度），失败自动忽略
  try { await conn.query('SET SESSION sql_log_bin=0'); } catch (e) { /* 权限不足时正常执行 */ }
  const t0 = Date.now();
  const stats = { offline: 0, city: 0, nearby: 0 };
  if (!dry) {
    await conn.query(`CREATE TABLE IF NOT EXISTS products_archive (
      id VARCHAR(128) NOT NULL PRIMARY KEY,
      doc JSON NOT NULL,
      version INT NOT NULL DEFAULT 0,
      created_at BIGINT NULL,
      updated_at BIGINT NULL,
      archived_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      reason VARCHAR(48) NOT NULL DEFAULT ''
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  }
  const moveIds = async (ids, reason) => {
    if (!ids.length || dry) return ids.length;
    const budget = budgetLeft();
    if (budget <= 0) return 0;
    if (ids.length > budget) ids = ids.slice(0, budget);
    // 小批量事务 + 强制主键索引：MySQL 对 1000 个 id 的 IN 列表可能误选 idx_products_updated 全索引扫描（247 万行），
    // 在事务内长时间锁住整张 products 表，导致在线转链接口 SELECT ... FOR UPDATE 全部 lock wait timeout。
    const CHUNK = 200;
    for (let i = 0; i < ids.length; i += CHUNK) {
      const chunk = ids.slice(i, i + CHUNK);
      const ph = chunk.map(() => '?').join(',');
      await conn.beginTransaction();
      try {
        await conn.query(`INSERT IGNORE INTO products_archive (id, doc, version, created_at, updated_at, archived_at, reason)
          SELECT p.id, p.doc, p.version, p.created_at, p.updated_at, NOW(), ?
          FROM products AS p FORCE INDEX (PRIMARY) WHERE p.id IN (${ph})`, [reason, ...chunk]);
        await conn.query(`DELETE p FROM products AS p FORCE INDEX (PRIMARY) WHERE p.id IN (${ph})`, chunk);
        await conn.commit();
      } catch (e) {
        await conn.rollback();
        throw e;
      }
      movedTotal += chunk.length;
    }
    return ids.length;
  };

  // 1) 下架超过 3 天的商品归档
  const cutoff = Date.now() - OFFLINE_KEEP_MS;
  while (true) {
    const [rows] = await conn.query(
      "SELECT id FROM products FORCE INDEX(idx_products_status_updated) WHERE g_status='offline' AND g_updatedAt < ? LIMIT ?",
      [cutoff, BATCH]
    );
    if (!rows.length) break;
    const n = await moveIds(rows.map(r => r.id), 'offline');
    stats.offline += n;
    if (dry || !n || budgetLeft() <= 0) break;
  }
  console.log(`[archive] offline 归档 ${stats.offline}${dry ? '（dry-run）' : ''}`);

  if (!inactiveOnly) {
    // 2) 城市目录超上限部分归档（按 sortWeight 保留头部）
    if (!dry) {
      const [cities] = await conn.query('SELECT id FROM city_catalogs ORDER BY id');
      let ci = 0;
      for (const { id: city } of cities) {
        if (onlyCity && city !== onlyCity) continue;
        if (budgetLeft() <= 0) { console.log(`[archive] 达到单次上限 ${maxRows}，剩余城市留待下次定时任务`); break; }
        ci += 1;
        if (ci % 25 === 0) console.log(`  ...城市进度 ${ci}/${cities.length} 已归档 ${stats.city}（${Math.round((Date.now() - t0) / 1000)}s）`);
        for (const scene of SCENES) {
          const cap = CITY_CAPS[scene];
          let guard = 0;
          while (guard++ < 120) {
            const [rows] = await conn.query(
              `SELECT id FROM products FORCE INDEX(idx_products_status_city_scope_scene_sort)
               WHERE g_status='active' AND g_city=? AND g_catalogScope='city' AND g_scene=?
               ORDER BY g_sortWeight DESC LIMIT ? OFFSET ?`,
              [city, scene, BATCH, cap]
            );
            if (!rows.length) break;
            const n = await moveIds(rows.map(r => r.id), 'city_cap:' + scene);
            stats.city += n;
            if (!n) break;
          }
        }
      }
      console.log(`[archive] 城市超限归档 ${stats.city}（耗时 ${Math.round((Date.now() - t0) / 1000)}s）`);
    }

    // 3) 附近网格超上限部分归档（按距离保留最近）
    if (!dry) {
      const [grids] = await conn.query(
        "SELECT DISTINCT g_nearbyGrid AS grid FROM products FORCE INDEX(idx_products_status_scope_grid_dist) WHERE g_status='active' AND g_catalogScope='nearby'"
      );
      for (const { grid } of grids) {
        if (!grid) continue;
        if (budgetLeft() <= 0) { console.log(`[archive] 达到单次上限 ${maxRows}，附近网格留待下次`); break; }
        for (const scene of SCENES) {
          const cap = NEARBY_CAPS[scene];
          let guard = 0;
          while (guard++ < 30) {
            const [rows] = await conn.query(
              `SELECT id FROM products FORCE INDEX(idx_products_status_scope_grid_dist)
               WHERE g_status='active' AND g_catalogScope='nearby' AND g_nearbyGrid=? AND g_scene=?
               ORDER BY g_distanceKm ASC LIMIT ? OFFSET ?`,
              [grid, scene, BATCH, cap]
            );
            if (!rows.length) break;
            const n = await moveIds(rows.map(r => r.id), 'nearby_cap:' + scene);
            stats.nearby += n;
            if (!n) break;
          }
        }
      }
      console.log(`[archive] 附近网格超限归档 ${stats.nearby}（耗时 ${Math.round((Date.now() - t0) / 1000)}s）`);
    }
  }
  console.log(`[archive] 完成：${JSON.stringify(stats)}，总耗时 ${Math.round((Date.now() - t0) / 1000)}s`);
  await conn.end();
}

main().catch((e) => { console.error('[archive] 失败：', e && e.message); process.exit(1); });
