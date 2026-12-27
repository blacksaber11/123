'use strict';

/**
 * 数据库迁移：
 *  - DB_DRIVER=mysql：创建数据库（如不存在）与全部文档表 / 迁移记录表，幂等执行
 *  - DB_DRIVER=file：初始化数据目录与空快照/日志校验
 * 用法：npm run migrate
 */
const fs = require('node:fs');
const path = require('node:path');
const { buildConfig } = require('../src/env');
const { COLLECTIONS } = require('../src/store/collections');
const { createStore } = require('../src/store');

/* 热点字段生成列与索引（供 src/store/query.js 下推使用；百万级商品/订单避免全表解析 JSON） */
const FIELD_SPECS = {
  products: [['status', 's'], ['scene', 's'], ['platform', 's'], ['category', 's'], ['channelKey', 's'], ['sortWeight', 'n'], ['priceCents', 'n'], ['netCCents', 'n'], ['updatedAt', 'n'], ['createdAt', 'n'], ['city', 's'], ['catalogScope', 's'], ['nearbyGrid', 's'], ['distanceKm', 'd'], ['couponCents', 'n'], ['ecSource', 's'], ['goodsSource', 's'], ['platformItemId', 's'], ['itemId', 's'], ['skuId', 's'], ['synthetic', 'b'], ['showcaseScore', 'score']],
  orders: [['status', 's'], ['settleAt', 'n'], ['createdAt', 'n'], ['creditedAt', 'n'], ['channelKey', 's'], ['orderType', 's'], ['buyerId', 's'], ['sharerId', 's'], ['teamId', 's'], ['productId', 's'], ['upstreamOrderId', 's'], ['partialRefundedCents', 'n'], ['payAmountCents', 'n'], ['netCCents', 'n']],
  users: [['createdAt', 'n'], ['opened', 'b'], ['riskStatus', 's'], ['leaderStatus', 's'], ['level', 'n'], ['nickname', 's'], ['phoneMask', 's']],
  withdraws: [['status', 's'], ['createdAt', 'n'], ['userId', 's'], ['batchId', 's'], ['realNameMask', 's']],
  profit_flows: [['userId', 's'], ['type', 's'], ['createdAt', 'n'], ['orderId', 's'], ['productId', 's'], ['channelKey', 's']],
  gold_bean_flows: [['userId', 's'], ['type', 's'], ['createdAt', 'n']],
  tickets: [['status', 's'], ['createdAt', 'n'], ['userId', 's']],
  audit_logs: [['module', 's'], ['action', 's'], ['actorId', 's'], ['createdAt', 'n']],
  dead_letters: [['status', 's'], ['queue', 's'], ['createdAt', 'n']],
  alerts: [['status', 's'], ['createdAt', 'n']],
  reconciliations: [['status', 's'], ['channelKey', 's'], ['createdAt', 'n']],
  exchange_records: [['userId', 's'], ['createdAt', 'n']],
  tax_records: [['userId', 's'], ['type', 's'], ['createdAt', 'n']],
  click_logs: [['createdAt', 'n'], ['userId', 's'], ['promoterId', 's'], ['productId', 's']],
  leader_applies: [['createdAt', 'n'], ['userId', 's']],
  leader_monthly_reviews: [['createdAt', 'n'], ['leaderId', 's']],
  channel_tests: [['createdAt', 'n'], ['channelKey', 's']],
  config_versions: [['createdAt', 'n'], ['key', 's']],
  content_inspections: [['createdAt', 'n']],
  job_runs: [['createdAt', 'n'], ['type', 's'], ['channelKey', 's']],
  settlement_batches: [['createdAt', 'n']],
  channel_fee_records: [['createdAt', 'n']],
  promotion_slots: [['createdAt', 'n'], ['channelKey', 's'], ['ownerType', 's']],
  same_product_maps: [['createdAt', 'n'], ['type', 's'], ['status', 's'], ['name', 's']],
  user_relations: [['createdAt', 'n'], ['inviterId', 's'], ['inviteeId', 's']],
  nonces: [['expiresAt', 'n'], ['createdAt', 'n']],
  webhook_events: [['expiresAt', 'n'], ['createdAt', 'n']],
  review_grants: [['expiresAt', 'n'], ['createdAt', 'n']],
  webhook_pending: [['expiresAt', 'n'], ['createdAt', 'n'], ['channelKey', 's'], ['upstreamOrderId', 's']],
  stores: [['status', 's'], ['city', 's'], ['channelKey', 's'], ['scene', 's'], ['updatedAt', 'n'], ['createdAt', 'n']]
};

const INDEX_SPECS = {
  products: [
    ['idx_products_status_scene_sort', '(g_status, g_scene, g_sortWeight)'],
    ['idx_products_status_channel_sort', '(g_status, g_channelKey, g_sortWeight)'],
    ['idx_products_status_scene_channel_sort', '(g_status, g_scene, g_channelKey, g_sortWeight)'],
    ['idx_products_status_platform_sort', '(g_status, g_platform, g_sortWeight)'],
    ['idx_products_status_category_sort', '(g_status, g_category, g_sortWeight)'],
    ['idx_products_status_sort', '(g_status, g_sortWeight)'],
    ['idx_products_status_price', '(g_status, g_priceCents)'],
    ['idx_products_status_updated', '(g_status, g_updatedAt)'],
    ['idx_products_status_city_scope_scene_sort', '(g_status, g_city, g_catalogScope, g_scene, g_sortWeight)'],
    ['idx_products_status_city_sort', '(g_status, g_city, g_sortWeight)'],
    ['idx_products_status_scope_grid_dist', '(g_status, g_catalogScope, g_nearbyGrid, g_distanceKm)'],
    ['idx_products_status_scene_netc', '(g_status, g_scene, g_netCCents)'],
    ['idx_products_status_scene_price', '(g_status, g_scene, g_priceCents)'],
    ['idx_products_status_platform_item', '(g_status, g_platformItemId)'],
    ['idx_products_status_item', '(g_status, g_itemId)'],
    ['idx_products_status_sku', '(g_status, g_skuId)'],
    ['idx_products_status_synthetic', '(g_status, g_synthetic)'],
    ['idx_products_status_scene_showcase', '(g_status, g_scene, g_showcaseScore)'],
    ['idx_products_city_scope_updated', '(g_status, g_city, g_catalogScope, g_updatedAt)'],
    ['idx_products_scope_grid_updated', '(g_status, g_catalogScope, g_nearbyGrid, g_updatedAt)']
  ],
  orders: [
    ['idx_orders_status_settle', '(g_status, g_settleAt)'],
    ['idx_orders_created', '(g_createdAt)'],
    ['idx_orders_status_created', '(g_status, g_createdAt)'],
    ['idx_orders_channel_created', '(g_channelKey, g_createdAt)'],
    ['idx_orders_buyer_created', '(g_buyerId, g_createdAt)'],
    ['idx_orders_sharer_created', '(g_sharerId, g_createdAt)'],
    ['idx_orders_team', '(g_teamId)'],
    ['idx_orders_product', '(g_productId)']
  ],
  users: [
    ['idx_users_opened_risk', '(g_opened, g_riskStatus)'],
    ['idx_users_leaderStatus', '(g_leaderStatus)'],
    ['idx_users_created', '(g_createdAt)'],
    ['idx_users_level', '(g_level)']
  ],
  withdraws: [['idx_withdraws_status_created', '(g_status, g_createdAt)'], ['idx_withdraws_user_created', '(g_userId, g_createdAt)']],
  profit_flows: [
    ['idx_flows_type_created', '(g_type, g_createdAt)'], ['idx_flows_user_created', '(g_userId, g_createdAt)'],
    ['idx_flows_order', '(g_orderId)'], ['idx_flows_product', '(g_productId)'], ['idx_flows_channel', '(g_channelKey)']
  ],
  gold_bean_flows: [['idx_gbf_user_created', '(g_userId, g_createdAt)'], ['idx_gbf_type', '(g_type)']],
  tickets: [['idx_tickets_status_created', '(g_status, g_createdAt)'], ['idx_tickets_user', '(g_userId)']],
  audit_logs: [['idx_audit_module_created', '(g_module, g_createdAt)'], ['idx_audit_action_created', '(g_action, g_createdAt)'], ['idx_audit_created', '(g_createdAt)']],
  dead_letters: [['idx_dlq_status_queue', '(g_status, g_queue, g_createdAt)']],
  alerts: [['idx_alerts_status_created', '(g_status, g_createdAt)']],
  reconciliations: [['idx_recon_channel_created', '(g_channelKey, g_createdAt)'], ['idx_recon_status', '(g_status)']],
  exchange_records: [['idx_ex_user_created', '(g_userId, g_createdAt)']],
  tax_records: [['idx_tax_user_created', '(g_userId, g_createdAt)'], ['idx_tax_type', '(g_type)']],
  click_logs: [['idx_click_created', '(g_createdAt)']],
  leader_applies: [['idx_lap_user', '(g_userId, g_createdAt)']],
  leader_monthly_reviews: [['idx_lmr_leader', '(g_leaderId, g_createdAt)']],
  channel_tests: [['idx_cht_channel', '(g_channelKey, g_createdAt)']],
  config_versions: [['idx_cv_key_created', '(g_key, g_createdAt)']],
  content_inspections: [['idx_ci_created', '(g_createdAt)']],
  job_runs: [['idx_jr_type_created', '(g_type, g_createdAt)']],
  promotion_slots: [['idx_slots_owner', '(g_ownerType, g_createdAt)'], ['idx_slots_channel', '(g_channelKey)']],
  same_product_maps: [['idx_maps_status_created', '(g_status, g_createdAt)'], ['idx_maps_type', '(g_type)']],
  user_relations: [['idx_rel_inviter', '(g_inviterId)'], ['idx_rel_invitee', '(g_inviteeId)'], ['idx_rel_created', '(g_createdAt)']],
  nonces: [['idx_nonces_expires', '(g_expiresAt)']],
  webhook_events: [['idx_wh_events_expires', '(g_expiresAt)']],
  review_grants: [['idx_review_grants_expires', '(g_expiresAt)']],
  webhook_pending: [['idx_wp_expires', '(g_expiresAt)'], ['idx_wp_order', '(g_channelKey, g_upstreamOrderId)']],
  stores: [
    ['idx_stores_city_status_updated', '(g_city(32), g_status(16), g_updatedAt)'],
    ['idx_stores_status_updated', '(g_status(16), g_updatedAt)']
  ]
};

async function applyQueryOptimizations(conn, database) {
  const q = (lit) => `JSON_UNQUOTE(JSON_EXTRACT(doc, '$.${lit}'))`;
  const clean = (lit) => `NULLIF(${q(lit)}, 'null')`;
  const colExpr = (field, kind) => {
    if (kind === 'score') return `CASE WHEN JSON_EXTRACT(doc, '$.tbkClickUrl') IS NOT NULL AND CAST(${clean('priceCents')} AS SIGNED) BETWEEN 500 AND 29900 THEN GREATEST(0, CAST(${clean('netCCents')} AS SIGNED)) ELSE 0 END`;
    if (kind === 'n') return `CAST(${clean(field)} AS SIGNED)`;
    if (kind === 'd') return `CAST(${clean(field)} AS DECIMAL(12,3))`;
    if (kind === 'b') return `CASE WHEN ${clean(field)} IN ('true','1') THEN 1 ELSE 0 END`;
    return clean(field);
  };
  // 新增字段按实际长度建列，避免组合索引超过 utf8mb4 3072 字节键长上限
  const FIELD_TYPE_OVERRIDES = {
    products: {
      city: 'VARCHAR(64)', catalogScope: 'VARCHAR(32)', nearbyGrid: 'VARCHAR(64)',
      ecSource: 'VARCHAR(32)', goodsSource: 'VARCHAR(32)',
      platformItemId: 'VARCHAR(128)', itemId: 'VARCHAR(128)', skuId: 'VARCHAR(128)'
    },
    stores: {
      city: 'VARCHAR(64)', status: 'VARCHAR(32)', channelKey: 'VARCHAR(32)', scene: 'VARCHAR(32)'
    }
  };
  for (const [table, fields] of Object.entries(FIELD_SPECS)) {
    for (const [field, kind] of fields) {
      const colName = `g_${field}`;
      const override = FIELD_TYPE_OVERRIDES[table] && FIELD_TYPE_OVERRIDES[table][field];
      const type = override || (kind === 'n' || kind === 'score' ? 'BIGINT' : (kind === 'b' ? 'TINYINT' : (kind === 'd' ? 'DECIMAL(12,3)' : 'VARCHAR(255)')));
      try {
        await conn.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${colName}\` ${type} GENERATED ALWAYS AS (${colExpr(field, kind)}) STORED`);
      } catch (e) {
        if (e.code !== 'ER_DUP_FIELDNAME') throw e;
      }
    }
    for (const [idx, cols] of INDEX_SPECS[table] || []) {
      try {
        await conn.query(`ALTER TABLE \`${table}\` ADD INDEX \`${idx}\` ${cols}`);
      } catch (e) {
        if (e.code !== 'ER_DUP_KEYNAME') throw e;
      }
    }
  }
  // 商品检索全文索引（ngram 中文分词）；若数据库不支持则回退 LIKE 查询（功能不受影响，仅性能差异）
  try {
    const safe = (lit) => `COALESCE(${clean(lit)}, '')`;
    await conn.query(`ALTER TABLE \`products\` ADD COLUMN \`g_search\` TEXT GENERATED ALWAYS AS (CONCAT_WS(' ', ${safe('title')}, ${safe('spec')}, ${safe('brand')}, ${safe('platform')}, ${safe('category')})) STORED`);
  } catch (e) {
    if (e.code !== 'ER_DUP_FIELDNAME') throw new Error('创建商品检索生成列失败（需 MySQL 5.7+/8.0）：' + (e.code || e.message));
  }
  // 短检索列：与 g_search 同口径截断到 191 字，放进覆盖索引，关键词检索不再回表
  try {
    await conn.query('ALTER TABLE `products` ADD COLUMN `g_search_short` VARCHAR(191) GENERATED ALWAYS AS (LEFT(`g_search`, 191)) STORED');
  } catch (e) {
    if (e.code !== 'ER_DUP_FIELDNAME') throw new Error('创建商品短检索生成列失败：' + (e.code || e.message));
  }
  for (const [idx, cols] of [
    ['idx_products_kw_city', '(g_status, g_city, g_catalogScope, g_sortWeight, g_search_short)'],
    ['idx_products_kw_city_scene', '(g_status(16), g_city(16), g_catalogScope(16), g_scene(16), g_sortWeight, g_search_short)'],
    ['idx_products_kw_scene_channel', '(g_status(16), g_scene(16), g_channelKey(32), g_sortWeight, g_search_short)']
  ]) {
    try {
      await conn.query(`ALTER TABLE \`products\` ADD INDEX \`${idx}\` ${cols}`);
    } catch (e) {
      if (e.code !== 'ER_DUP_KEYNAME') throw e;
    }
  }
  try {
    await conn.query('ALTER TABLE \`products\` ADD FULLTEXT INDEX \`ft_products_search\` (\`g_search\`) WITH PARSER ngram');
  } catch (e) {
    if (e.code !== 'ER_DUP_KEYNAME') throw new Error('创建商品中文全文索引失败（需 MySQL ngram 全文解析器）：' + (e.code || e.message));
  }
  await conn.query(`INSERT IGNORE INTO schema_migrations (id, applied_at, note) VALUES (?, ?, ?)`, ['002_query_indexes', Date.now(), `products=${Object.keys(FIELD_SPECS).length}`]);
}

async function migrateMysql(config) {
  let mysql;
  try { mysql = require('mysql2/promise'); }
  catch (e) { throw new Error('DB_DRIVER=mysql 需要安装依赖：npm install mysql2'); }
  const { host, port, user, password, database } = config.mysql;
  if (!/^[a-zA-Z0-9_]+$/.test(database)) throw new Error('数据库名仅允许字母数字下划线');
  const conn = await mysql.createConnection({ host, port, user, password, multipleStatements: false, timezone: 'Z' });
  try {
    await conn.query(`CREATE DATABASE IF NOT EXISTS \`${database}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    await conn.query(`USE \`${database}\``);
    await conn.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      id VARCHAR(64) PRIMARY KEY,
      applied_at BIGINT NOT NULL,
      note VARCHAR(200) NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    const now = Date.now();
    for (const col of COLLECTIONS) {
      if (!/^[a-z_]+$/.test(col)) throw new Error(`非法集合名: ${col}`);
      await conn.query(`CREATE TABLE IF NOT EXISTS \`${col}\` (
        id VARCHAR(128) PRIMARY KEY,
        doc JSON NOT NULL,
        version INT NOT NULL DEFAULT 1,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL,
        KEY idx_${col}_updated (updated_at),
        KEY idx_${col}_created (created_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    }
    await conn.query(`INSERT IGNORE INTO schema_migrations (id, applied_at, note) VALUES (?, ?, ?)`, ['001_init_documents', now, `collections=${COLLECTIONS.length}`]);
    await applyQueryOptimizations(conn, database);
    console.log(`[migrate] mysql ok database=${database} tables=${COLLECTIONS.length} queryIndexes=on`);
  } finally {
    await conn.end();
  }
}

async function main() {
  const config = buildConfig();
  if (config.dbDriver === 'mysql') {
    await migrateMysql(config);
    return;
  }
  fs.mkdirSync(config.dataDir, { recursive: true });
  const store = await createStore(config); // createStore 内部已完成初始化
  const ping = await store.ping();
  await store.close();
  console.log(`[migrate] file ok dataDir=${config.dataDir} snapshot=${ping.snapshotExists}`);
}

main().catch((e) => { console.error('[migrate] failed:', e.message); process.exit(1); });
