'use strict';

/**
 * 通用只读查询（分页下推）：
 * spec = {
 *   where: { field: value },          // 等值过滤（忽略 undefined）
 *   in: { field: [values] },          // IN 过滤
 *   search: { keyword, fields },      // 任一字段包含关键字（不区分大小写）
 *   orderBy, orderDir: 'asc'|'desc',
 *   limit (默认 50，最大 500), offset
 * }
 * 文件存储：内存过滤排序后仅克隆当前页；MySQL：JSON_EXTRACT + LIMIT/OFFSET 下推数据库，避免整表加载。
 */
function normSpec(spec = {}) {
  const limit = Math.min(500, Math.max(1, Number(spec.limit) || 50));
  const offset = Math.max(0, Number(spec.offset) || 0);
  const where = {};
  for (const [k, v] of Object.entries(spec.where || {})) {
    if (v === undefined || v === null || v === '') continue;
    where[k] = v;
  }
  const inMap = {};
  for (const [k, arr] of Object.entries(spec.in || {})) {
    if (!Array.isArray(arr) || arr.length === 0) continue;
    inMap[k] = arr.filter(x => x !== undefined && x !== null);
    if (inMap[k].length === 0) delete inMap[k];
  }
  const notInMap = {};
  for (const [k, arr] of Object.entries(spec.notIn || {})) {
    if (!Array.isArray(arr) || arr.length === 0) continue;
    notInMap[k] = arr.filter(x => x !== undefined && x !== null);
    if (notInMap[k].length === 0) delete notInMap[k];
  }
  const range = {};
  for (const [k, cond] of Object.entries(spec.range || {})) {
    if (!cond || typeof cond !== 'object') continue;
    const c = {};
    for (const op of ['gte', 'lte', 'gt', 'lt']) {
      if (cond[op] !== undefined && cond[op] !== null && Number.isFinite(Number(cond[op]))) c[op] = Number(cond[op]);
    }
    if (Object.keys(c).length) range[k] = c;
  }
  let search = null;
  if (spec.search && spec.search.keyword && Array.isArray(spec.search.fields) && spec.search.fields.length) {
    search = { keyword: String(spec.search.keyword).toLowerCase(), fields: spec.search.fields.map(String) };
  }
  const orderDir = String(spec.orderDir || 'desc').toLowerCase() === 'asc' ? 'asc' : 'desc';
  return { where, in: inMap, notIn: notInMap, range, search, orderBy: spec.orderBy || null, orderDir, limit, offset };
}

function matchesJs(doc, spec) {
  if (!doc) return false;
  for (const [k, v] of Object.entries(spec.where)) {
    if (doc[k] !== v && String(doc[k]) !== String(v)) return false;
  }
  for (const [k, arr] of Object.entries(spec.in)) {
    const val = doc[k];
    if (!arr.includes(val) && !arr.map(String).includes(String(val))) return false;
  }
  for (const [k, arr] of Object.entries(spec.notIn)) {
    const val = doc[k];
    if (arr.includes(val) || arr.map(String).includes(String(val))) return false;
  }
  for (const [k, cond] of Object.entries(spec.range)) {
    const val = Number(doc[k]);
    if (cond.gte !== undefined && !(val >= cond.gte)) return false;
    if (cond.gt !== undefined && !(val > cond.gt)) return false;
    if (cond.lte !== undefined && !(val <= cond.lte)) return false;
    if (cond.lt !== undefined && !(val < cond.lt)) return false;
  }
  if (spec.search) {
    const kw = spec.search.keyword;
    let hit = false;
    for (const f of spec.search.fields) {
      if (String(doc[f] ?? '').toLowerCase().includes(kw)) { hit = true; break; }
    }
    if (!hit) return false;
  }
  return true;
}

function compareValues(a, b) {
  if (a === b) return 0;
  if (a === undefined || a === null) return 1;
  if (b === undefined || b === null) return -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b);
  return String(a).localeCompare(String(b), 'zh-CN');
}

function applyQueryJs(docs, rawSpec) {
  const spec = normSpec(rawSpec);
  const matched = [];
  for (const doc of docs) if (matchesJs(doc, spec)) matched.push(doc);
  if (spec.orderBy) {
    matched.sort((a, b) => {
      const c = compareValues(a[spec.orderBy], b[spec.orderBy]);
      const r = spec.orderDir === 'asc' ? c : -c;
      if (r !== 0) return r;
      return String(a.id || '').localeCompare(String(b.id || ''));
    });
  }
  const total = matched.length;
  const page = matched.slice(spec.offset, spec.offset + spec.limit);
  return { total, limit: spec.limit, offset: spec.offset, docs: page };
}

function applyAggregateJs(docs, rawSpec) {
  const spec = normSpec(rawSpec);
  const sumFields = (rawSpec.sumFields || []).map(f => assertField(f));
  const groupBy = rawSpec.groupBy ? assertField(rawSpec.groupBy) : null;
  const result = { count: 0, sums: {}, groups: [] };
  for (const f of sumFields) result.sums[f] = 0;
  const groups = new Map();
  for (const doc of docs) {
    if (!matchesJs(doc, spec)) continue;
    result.count += 1;
    for (const f of sumFields) result.sums[f] += Number(doc[f]) || 0;
    if (groupBy) {
      const key = doc[groupBy] === undefined ? null : String(doc[groupBy]);
      let g = groups.get(key);
      if (!g) { g = { key, count: 0, sums: {} }; for (const f of sumFields) g.sums[f] = 0; groups.set(key, g); }
      g.count += 1;
      for (const f of sumFields) g.sums[f] += Number(doc[f]) || 0;
    }
  }
  if (groupBy) {
    let arr = Array.from(groups.values());
    const rawLimit = Number(rawSpec.limit) || 0;
    const limit = rawLimit > 0 ? Math.min(1000, rawLimit) : 0;
    if (limit) {
      arr.sort((a, b) => {
        if (sumFields.length) {
          const c = (b.sums[sumFields[0]] || 0) - (a.sums[sumFields[0]] || 0);
          if (c !== 0) return c;
        }
        return b.count - a.count;
      });
      arr = arr.slice(0, limit);
    }
    result.groups = arr;
  }
  return result;
}

/**
 * MySQL 生成列映射（由 scripts/migrate.js 创建）：热点字段落到 STORED 生成列并建索引，
 * 查询自动改写为走索引列，避免百万商品 / 百万订单时全表解析 JSON。
 */
const COLUMN_MAP = {
  products: {
    status: { col: 'g_status' }, scene: { col: 'g_scene' }, platform: { col: 'g_platform' },
    category: { col: 'g_category' }, channelKey: { col: 'g_channelKey' },
    sortWeight: { col: 'g_sortWeight', num: true }, priceCents: { col: 'g_priceCents', num: true },
    netCCents: { col: 'g_netCCents', num: true }, updatedAt: { col: 'g_updatedAt', num: true },
    createdAt: { col: 'g_createdAt', num: true }
  },
  orders: {
    status: { col: 'g_status' }, settleAt: { col: 'g_settleAt', num: true },
    createdAt: { col: 'g_createdAt', num: true }, creditedAt: { col: 'g_creditedAt', num: true },
    channelKey: { col: 'g_channelKey' }, orderType: { col: 'g_orderType' },
    buyerId: { col: 'g_buyerId' }, sharerId: { col: 'g_sharerId' }, teamId: { col: 'g_teamId' },
    productId: { col: 'g_productId' }, upstreamOrderId: { col: 'g_upstreamOrderId' },
    partialRefundedCents: { col: 'g_partialRefundedCents', num: true },
    payAmountCents: { col: 'g_payAmountCents', num: true }, netCCents: { col: 'g_netCCents', num: true }
  },
  users: {
    createdAt: { col: 'g_createdAt', num: true }, opened: { col: 'g_opened', bool: true },
    riskStatus: { col: 'g_riskStatus' }, leaderStatus: { col: 'g_leaderStatus' },
    level: { col: 'g_level', num: true }, nickname: { col: 'g_nickname' }, phoneMask: { col: 'g_phoneMask' }
  },
  withdraws: {
    status: { col: 'g_status' }, createdAt: { col: 'g_createdAt', num: true },
    userId: { col: 'g_userId' }, batchId: { col: 'g_batchId' }, realNameMask: { col: 'g_realNameMask' }
  },
  profit_flows: {
    userId: { col: 'g_userId' }, type: { col: 'g_type' }, createdAt: { col: 'g_createdAt', num: true },
    orderId: { col: 'g_orderId' }, productId: { col: 'g_productId' }, channelKey: { col: 'g_channelKey' }
  },
  gold_bean_flows: { userId: { col: 'g_userId' }, type: { col: 'g_type' }, createdAt: { col: 'g_createdAt', num: true } },
  tickets: { status: { col: 'g_status' }, createdAt: { col: 'g_createdAt', num: true }, userId: { col: 'g_userId' } },
  audit_logs: { module: { col: 'g_module' }, action: { col: 'g_action' }, actorId: { col: 'g_actorId' }, createdAt: { col: 'g_createdAt', num: true } },
  dead_letters: { status: { col: 'g_status' }, queue: { col: 'g_queue' }, createdAt: { col: 'g_createdAt', num: true } },
  alerts: { status: { col: 'g_status' }, createdAt: { col: 'g_createdAt', num: true } },
  reconciliations: { status: { col: 'g_status' }, channelKey: { col: 'g_channelKey' }, createdAt: { col: 'g_createdAt', num: true } },
  exchange_records: { userId: { col: 'g_userId' }, createdAt: { col: 'g_createdAt', num: true } },
  tax_records: { userId: { col: 'g_userId' }, type: { col: 'g_type' }, createdAt: { col: 'g_createdAt', num: true } },
  click_logs: { createdAt: { col: 'g_createdAt', num: true }, userId: { col: 'g_userId' }, promoterId: { col: 'g_promoterId' }, productId: { col: 'g_productId' } },
  leader_applies: { createdAt: { col: 'g_createdAt', num: true }, userId: { col: 'g_userId' } },
  leader_monthly_reviews: { createdAt: { col: 'g_createdAt', num: true }, leaderId: { col: 'g_leaderId' } },
  channel_tests: { createdAt: { col: 'g_createdAt', num: true }, channelKey: { col: 'g_channelKey' } },
  config_versions: { createdAt: { col: 'g_createdAt', num: true }, key: { col: 'g_key' } },
  content_inspections: { createdAt: { col: 'g_createdAt', num: true } },
  job_runs: { createdAt: { col: 'g_createdAt', num: true }, type: { col: 'g_type' }, channelKey: { col: 'g_channelKey' } },
  settlement_batches: { createdAt: { col: 'g_createdAt', num: true } },
  channel_fee_records: { createdAt: { col: 'g_createdAt', num: true } },
  promotion_slots: { createdAt: { col: 'g_createdAt', num: true }, channelKey: { col: 'g_channelKey' }, ownerType: { col: 'g_ownerType' } },
  same_product_maps: { createdAt: { col: 'g_createdAt', num: true }, type: { col: 'g_type' }, status: { col: 'g_status' }, name: { col: 'g_name' } },
  user_relations: { createdAt: { col: 'g_createdAt', num: true }, inviterId: { col: 'g_inviterId' }, inviteeId: { col: 'g_inviteeId' } },
  nonces: { expiresAt: { col: 'g_expiresAt', num: true }, createdAt: { col: 'g_createdAt', num: true } },
  webhook_events: { expiresAt: { col: 'g_expiresAt', num: true }, createdAt: { col: 'g_createdAt', num: true } },
  webhook_pending: { expiresAt: { col: 'g_expiresAt', num: true }, createdAt: { col: 'g_createdAt', num: true }, channelKey: { col: 'g_channelKey' }, upstreamOrderId: { col: 'g_upstreamOrderId' } },
  review_grants: { expiresAt: { col: 'g_expiresAt', num: true }, createdAt: { col: 'g_createdAt', num: true } }
};

function tableKey(table) { return String(table).replace(/`/g, ''); }
function colDef(table, field) {
  const map = COLUMN_MAP[tableKey(table)];
  return map && map[field] ? map[field] : null;
}
function fieldExpr(table, field, forRange = false) {
  assertField(field);
  const d = colDef(table, field);
  if (d) return `\`${d.col}\``;
  return forRange ? `CAST(${unquote(field)} AS DECIMAL(24,4))` : unquote(field);
}
function paramValue(table, field, v) {
  const d = colDef(table, field);
  if (d && d.bool) return v === true || v === 'true' || v === 1 || v === '1' ? 1 : 0;
  if (d && d.num) return Number(v);
  return String(v);
}

function buildWhere(table, spec) {
  const params = [];
  const clauses = [];
  for (const [k, v] of Object.entries(spec.where)) {
    clauses.push(`${fieldExpr(table, k)} = ?`);
    params.push(paramValue(table, k, v));
  }
  for (const [k, arr] of Object.entries(spec.in)) {
    clauses.push(`${fieldExpr(table, k)} IN (${arr.map(() => '?').join(',')})`);
    for (const v of arr) params.push(paramValue(table, k, v));
  }
  for (const [k, arr] of Object.entries(spec.notIn)) {
    clauses.push(`${fieldExpr(table, k)} NOT IN (${arr.map(() => '?').join(',')})`);
    for (const v of arr) params.push(paramValue(table, k, v));
  }
  for (const [k, cond] of Object.entries(spec.range)) {
    const expr = fieldExpr(table, k, true);
    if (cond.gte !== undefined) { clauses.push(`${expr} >= ?`); params.push(cond.gte); }
    if (cond.gt !== undefined) { clauses.push(`${expr} > ?`); params.push(cond.gt); }
    if (cond.lte !== undefined) { clauses.push(`${expr} <= ?`); params.push(cond.lte); }
    if (cond.lt !== undefined) { clauses.push(`${expr} < ?`); params.push(cond.lt); }
  }
  if (spec.search) {
    const keyword = String(spec.search.keyword || '').trim();
    if (tableKey(table) === 'products' && keyword.length >= 2) {
      // 百万商品关键词检索走 ngram 全文索引；单字关键词回退 LIKE
      clauses.push('MATCH(g_search) AGAINST (? IN NATURAL LANGUAGE MODE)');
      params.push(keyword);
    } else {
      const parts = spec.search.fields.map(f => `${fieldExpr(table, f)} LIKE ?`);
      clauses.push(`(${parts.join(' OR ')})`);
      const kw = `%${escapeLike(spec.search.keyword)}%`;
      for (let i = 0; i < parts.length; i += 1) params.push(kw);
    }
  }
  return { sql: clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '', params };
}

function buildMysqlAggregate(table, rawSpec) {
  const spec = normSpec(rawSpec);
  const sumFields = (rawSpec.sumFields || []).map(f => assertField(f));
  const groupBy = rawSpec.groupBy ? assertField(rawSpec.groupBy) : null;
  const where = buildWhere(table, spec);
  const sumSelects = sumFields.map((f, i) => `SUM(${fieldExpr(table, f, true)}) AS s${i}`).join(', ');
  if (groupBy) {
    const rawLimit = Number(rawSpec.limit) || 0;
    const limit = rawLimit > 0 ? Math.min(1000, rawLimit) : 0;
    const orderBy = sumFields.length ? `s0` : 'c';
    const limitSql = limit ? ` ORDER BY ${orderBy} DESC LIMIT ?` : '';
    const gExpr = fieldExpr(table, groupBy);
    const sql = `SELECT ${gExpr} AS g, COUNT(*) AS c${sumSelects ? ', ' + sumSelects : ''} FROM ${table}${where.sql} GROUP BY ${gExpr}${limitSql}`;
    return { sql, params: limit ? [...where.params, limit] : where.params, sumFields, groupBy };
  }
  const sql = `SELECT COUNT(*) AS c${sumSelects ? ', ' + sumSelects : ''} FROM ${table}${where.sql}`;
  return { sql, params: where.params, sumFields, groupBy: null };
}

function assertField(f) {
  if (!/^[a-zA-Z0-9_]+$/.test(f)) throw new Error(`非法查询字段: ${f}`);
  return f;
}
function jsonPath(f) { return `$.${assertField(f)}`; }
function unquote(f) { return `JSON_UNQUOTE(JSON_EXTRACT(doc, '${jsonPath(f)}'))`; }
function escapeLike(s) { return String(s).replace(/[\\%_]/g, '\\$&'); }

function buildMysqlQuery(table, rawSpec) {
  const spec = normSpec(rawSpec);
  const where = buildWhere(table, spec);
  let orderSql = '';
  if (spec.orderBy) {
    const f = assertField(spec.orderBy);
    const d = colDef(table, f);
    const expr = d ? `\`${d.col}\`` : `JSON_EXTRACT(doc, '${jsonPath(f)}')`;
    orderSql = ` ORDER BY ${expr} ${spec.orderDir === 'asc' ? 'ASC' : 'DESC'}, id ASC`;
  } else {
    orderSql = ' ORDER BY id ASC';
  }
  return {
    countSql: `SELECT COUNT(*) AS c FROM ${table}${where.sql}`,
    dataSql: `SELECT doc FROM ${table}${where.sql}${orderSql} LIMIT ? OFFSET ?`,
    countParams: where.params.slice(),
    dataParams: [...where.params, spec.limit, spec.offset],
    limit: spec.limit,
    offset: spec.offset
  };
}

module.exports = { normSpec, matchesJs, applyQueryJs, applyAggregateJs, buildMysqlQuery, buildMysqlAggregate, assertField, COLUMN_MAP };
