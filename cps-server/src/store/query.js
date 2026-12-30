'use strict';

/**
 * 通用只读查询（分页下推）：
 * spec = {
 *   where: { field: value },          // 等值过滤（忽略 undefined）
 *   in: { field: [values] },          // IN 过滤
 *   search: { keyword, fields },      // 任一字段包含关键字（不区分大小写）
 *   orderBy, orderDir: 'asc'|'desc',
 *   limit (默认 50，最大 10000), offset
 * }
 * 文件存储：内存过滤排序后仅克隆当前页；MySQL：JSON_EXTRACT + LIMIT/OFFSET 下推数据库，避免整表加载。
 */
function normSpec(spec = {}) {
  const limit = Math.min(10000, Math.max(1, Number(spec.limit) || 50));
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
    // 严格全词命中（粘贴完整商品标题查返利）：所有二元组同时命中，锁定精确商品
    if (spec.search.andTokens === true) search.andTokens = true;
    // 全文短语精确检索（布尔模式）：每个词按短语 + 连接（AND），避免近似品牌噪音
    if (spec.search.boolean === true) search.boolean = true;
    // 召回词分组（别名/拼音/同义词/二元组）：词内 OR、词间 AND
    if (Array.isArray(spec.search.tokenGroups)) {
      const groups = spec.search.tokenGroups
        .map(g => (Array.isArray(g) ? g.map(t => String(t).toLowerCase()).filter(Boolean) : []))
        .filter(g => g.length);
      if (groups.length) search.tokenGroups = groups;
    }
  }
  const orderDir = String(spec.orderDir || 'desc').toLowerCase() === 'asc' ? 'asc' : 'desc';
  // 轻量字段投影：批量同步/对账只需少量字段时避免拉取整条大文档（JSON 体积可达数 KB）
  let fields = null;
  if (Array.isArray(spec.fields) && spec.fields.length) {
    fields = spec.fields.map(f => assertField(String(f)));
  }
  const forceIndex = typeof spec.forceIndex === 'string' && /^[a-zA-Z0-9_]+$/.test(spec.forceIndex) ? spec.forceIndex : null;
  const noIdOrder = spec.noIdOrder === true;
  const noOrder = spec.noOrder === true;
  const likeSearch = spec.likeSearch === true;
  // skipLikeOrder：LIKE 检索不做「整词命中优先」排序，直接沿索引排序权重顺序扫描凑够 LIMIT 即停，
  // 让同城查返利能在覆盖索引上边扫边过滤（无需回表、不 filesort）
  const skipLikeOrder = spec.skipLikeOrder === true;
  const fulltextOrder = spec.fulltextOrder === true && !likeSearch && !!search && search.keyword.length >= 2;
  // 单条查询执行上限（毫秒）：通过 MySQL 优化器提示 MAX_EXECUTION_TIME 在服务端硬超时中止，
  // 避免百万级表上的大范围扫描/排序把连接池与磁盘 IO 拖垮，进而拖慢其它接口
  const maxExecutionMs = Math.max(0, Math.min(60000, Number(spec.maxExecutionMs) || 0));
  return { where, in: inMap, notIn: notInMap, range, search, orderBy: spec.orderBy || null, orderDir, limit, offset, skipCount: spec.skipCount === true, fields, forceIndex, noIdOrder, noOrder, likeSearch, skipLikeOrder, fulltextOrder, maxExecutionMs };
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
    netCCents: { col: 'g_netCCents', num: true },
    // updated_at / created_at 与生成列同值且有索引，排序走原生列避免全表扫描
    updatedAt: { col: 'updated_at', num: true },
    createdAt: { col: 'created_at', num: true },
    city: { col: 'g_city' }, catalogScope: { col: 'g_catalogScope' }, nearbyGrid: { col: 'g_nearbyGrid' },
    distanceKm: { col: 'g_distanceKm', num: true }, couponCents: { col: 'g_couponCents', num: true },
    ecSource: { col: 'g_ecSource' }, goodsSource: { col: 'g_goodsSource' },
    platformItemId: { col: 'g_platformItemId' }, itemId: { col: 'g_itemId' }, skuId: { col: 'g_skuId' },
    synthetic: { col: 'g_synthetic', bool: true },
    showcaseScore: { col: 'g_showcaseScore', num: true }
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
  review_grants: { expiresAt: { col: 'g_expiresAt', num: true }, createdAt: { col: 'g_createdAt', num: true } },
  stores: {
    city: { col: 'g_city' }, status: { col: 'g_status' }, channelKey: { col: 'g_channelKey' }, scene: { col: 'g_scene' },
    updatedAt: { col: 'g_updatedAt', num: true }, createdAt: { col: 'g_createdAt', num: true }
  }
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

// 商品关键词检索的检索字段与 g_search 生成列口径一致：直接复用 STORED 生成列，避免逐行解析 5 个 JSON 字段；
// 命中过滤/排序使用 g_search_short（VARCHAR(191)，已包含在检索覆盖索引里），索引扫描不再回表，冷查询从十余秒降到百毫秒级
const PRODUCT_SEARCH_FIELDS = ['title', 'spec', 'brand', 'platform', 'category'];
function productSearchHaystack(table, spec, forLike = true) {
  const fields = (spec.search && spec.search.fields) || [];
  if (tableKey(table) === 'products' && fields.length === PRODUCT_SEARCH_FIELDS.length && PRODUCT_SEARCH_FIELDS.every(f => fields.includes(f))) {
    return forLike ? '`g_search_short`' : '`g_search`';
  }
  const cols = fields.map(f => fieldExpr(table, f));
  return `CONCAT_WS(' ', ${cols.join(', ')})`;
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
    if (tableKey(table) === 'products' && keyword.length >= 2 && spec.likeSearch) {
      // 索引范围扫描 + LIKE 检索：按二元组拆分关键词做 OR 匹配，召回口径对齐 ngram 全文索引（任一二元组命中即可），
      // 再用 CONCAT_WS 拼接检索字段，避免逐字段 × 逐词重复解析 JSON
      const haystack = productSearchHaystack(table, spec);
      const groups = Array.isArray(spec.search.tokenGroups)
        ? spec.search.tokenGroups.map(g => (Array.isArray(g) ? g : []).filter(Boolean).slice(0, 8)).filter(g => g.length)
        : [];
      if (spec.search.andTokens === true) {
        // 严格模式（粘贴完整商品标题查返利）：所有二元组同时命中，等价于精确标题子串匹配，
        // 沿覆盖索引按权重扫描很快就能锁定目标商品，不会混入只命中一两个常见词的噪音
        const tokens = likeTokens(keyword);
        clauses.push(`(${tokens.map(() => `${haystack} LIKE ?`).join(' AND ')})`);
        for (const t of tokens) params.push(`%${escapeLike(t)}%`);
      } else if (groups.length) {
        // 多词检索：每个词内部 OR（别名/同义词/二元组），词与词之间 AND（类京东/淘宝多关键词同时命中）
        for (const group of groups) {
          clauses.push(`(${group.map(() => `${haystack} LIKE ?`).join(' OR ')})`);
          for (const t of group) params.push(`%${escapeLike(t)}%`);
        }
      } else {
        const tokens = likeTokens(keyword);
        clauses.push(`(${tokens.map(() => `${haystack} LIKE ?`).join(' OR ')})`);
        for (const t of tokens) params.push(`%${escapeLike(t)}%`);
      }
    } else if (tableKey(table) === 'products' && keyword.length >= 2) {
      // 百万商品关键词检索走 ngram 全文索引；支持布尔短语精确匹配（避免近似词噪音）；单字关键词回退 LIKE
      const boolQuery = spec.search.boolean === true ? fulltextBooleanQuery(keyword) : '';
      if (boolQuery) {
        clauses.push('MATCH(g_search) AGAINST (? IN BOOLEAN MODE)');
        params.push(boolQuery);
      } else {
        clauses.push('MATCH(g_search) AGAINST (? IN NATURAL LANGUAGE MODE)');
        params.push(keyword);
      }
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
  const fromSql = `${table}${spec.forceIndex ? ` FORCE INDEX (\`${spec.forceIndex}\`)` : ''}`;
  const hint = spec.maxExecutionMs > 0 ? ` /*+ MAX_EXECUTION_TIME(${spec.maxExecutionMs}) */` : '';
  const sumSelects = sumFields.map((f, i) => `SUM(${fieldExpr(table, f, true)}) AS s${i}`).join(', ');
  if (groupBy) {
    const rawLimit = Number(rawSpec.limit) || 0;
    const limit = rawLimit > 0 ? Math.min(1000, rawLimit) : 0;
    const orderBy = sumFields.length ? `s0` : 'c';
    const limitSql = limit ? ` ORDER BY ${orderBy} DESC LIMIT ?` : '';
    const gExpr = fieldExpr(table, groupBy);
    const sql = `SELECT${hint} ${gExpr} AS g, COUNT(*) AS c${sumSelects ? ', ' + sumSelects : ''} FROM ${fromSql}${where.sql} GROUP BY ${gExpr}${limitSql}`;
    return { sql, params: limit ? [...where.params, limit] : where.params, sumFields, groupBy };
  }
  const sql = `SELECT${hint} COUNT(*) AS c${sumSelects ? ', ' + sumSelects : ''} FROM ${fromSql}${where.sql}`;
  return { sql, params: where.params, sumFields, groupBy: null };
}

function assertField(f) {
  if (!/^[a-zA-Z0-9_]+$/.test(f)) throw new Error(`非法查询字段: ${f}`);
  return f;
}
function jsonPath(f) { return `$.${assertField(f)}`; }
function unquote(f) { return `JSON_UNQUOTE(JSON_EXTRACT(doc, '${jsonPath(f)}'))`; }
function escapeLike(s) { return String(s).replace(/[\\%_]/g, '\\$&'); }
/** 全文布尔短语检索：每个词用引号按短语匹配并以 + 连接（AND），避免“茶颜悦色”召回“甲颜悦色”等近似噪音 */
function fulltextBooleanQuery(keyword) {
  const parts = String(keyword || '').trim()
    .split(/[\s,，。、;；:：/\\|()（）\[\]【】"'“”‘’!！?？]+/)
    .map(p => p.replace(/[+\-<>~*@"]/g, ''))
    .filter(p => p.length >= 2);
  if (!parts.length) return '';
  return parts.map(p => `+"${p}"`).join(' ');
}
/** 检索词拆分为二元组（与 MySQL ngram 分词口径一致），单字/单词保持原样，最多 12 个 token */
function likeTokens(keyword) {
  const runs = String(keyword || '').toLowerCase().split(/[\s,，。、;；:：/\\|()（）\[\]【】"'“”‘’!！?？]+/).filter(Boolean);
  const tokens = [];
  const seen = new Set();
  const push = (t) => {
    if (!t || seen.has(t)) return;
    seen.add(t);
    tokens.push(t);
  };
  for (const run of runs) {
    if (run.length <= 2) push(run);
    else for (let i = 0; i < run.length - 1; i += 1) push(run.slice(i, i + 2));
    if (tokens.length >= 12) break;
  }
  return tokens.slice(0, 12);
}

function buildMysqlQuery(table, rawSpec) {
  const spec = normSpec(rawSpec);
  const where = buildWhere(table, spec);
  // 可选强制索引：低配 MySQL 优化器在「按排序索引倒序扫描」与「按渠道等值索引范围」间可能误判，
  // 导致为找少量聚推客/京东商品扫完数十万淘宝行；调用方明确知道选择性索引时可强制指定
  const fromSql = `${table}${spec.forceIndex ? ` FORCE INDEX (\`${spec.forceIndex}\`)` : ''}`;
  const hint = spec.maxExecutionMs > 0 ? ` /*+ MAX_EXECUTION_TIME(${spec.maxExecutionMs}) */` : '';
  let orderSql = '';
  const orderParams = [];
  if (spec.noOrder) {
    // 不做任何排序：配合全文检索 LIMIT/OFFSET 直接取命中行，避免为排序回表读取全部命中文档（百万级库从数十秒降到亚秒级）
    orderSql = '';
  } else if (spec.fulltextOrder && tableKey(table) === 'products' && spec.search && spec.search.keyword.length >= 2) {
    // 关键词检索按全文相关度排序：MySQL 沿全文索引按相关度顺序扫描，凑够 LIMIT 即提前结束，
    // 避免对全部命中行按 sortWeight 做全量 filesort（大关键词从数秒降到百毫秒级）
    const boolQuery = spec.search.boolean === true ? fulltextBooleanQuery(spec.search.keyword) : '';
    if (boolQuery) {
      orderSql = ' ORDER BY MATCH(g_search) AGAINST (? IN BOOLEAN MODE) DESC, id DESC';
      orderParams.push(boolQuery);
    } else {
      orderSql = ' ORDER BY MATCH(g_search) AGAINST (? IN NATURAL LANGUAGE MODE) DESC, id DESC';
      orderParams.push(spec.search.keyword);
    }
  } else if (spec.likeSearch && tableKey(table) === 'products' && spec.search && spec.search.keyword.length >= 2) {
    // LIKE 检索：完整关键词命中的商品优先，其余按默认排序权重，保证精确匹配不会被二元组泛命中挤掉
    const haystack = productSearchHaystack(table, spec);
    const dir = spec.orderDir === 'asc' ? 'ASC' : 'DESC';
    const f = spec.orderBy ? assertField(spec.orderBy) : 'sortWeight';
    const d = colDef(table, f);
    const expr = f === 'id' ? 'id' : (d ? `\`${d.col}\`` : `JSON_EXTRACT(doc, '${jsonPath(f)}')`);
    if (spec.skipLikeOrder) {
      // 直接按权重列顺序扫描，命中 LIMIT 即提前结束（配合覆盖索引：索引里同时有条件列、权重列与 search_short）
      orderSql = ` ORDER BY ${expr} ${dir}, id ${dir}`;
    } else {
      orderSql = ` ORDER BY (${haystack} LIKE ?) DESC, ${expr} ${dir}, id ${dir}`;
      orderParams.push(`%${escapeLike(spec.search.keyword)}%`);
    }
  } else if (spec.orderBy) {
    const f = assertField(spec.orderBy);
    const d = colDef(table, f);
    const expr = f === 'id' ? 'id' : (d ? `\`${d.col}\`` : `JSON_EXTRACT(doc, '${jsonPath(f)}')`);
    // 次级排序列与主排序同方向：与索引 (…排序字段, id) 的正向/反向扫描一致，避免额外 filesort 导致全表扫描
    const dir = spec.orderDir === 'asc' ? 'ASC' : 'DESC';
    orderSql = spec.noIdOrder ? ` ORDER BY ${expr} ${dir}` : ` ORDER BY ${expr} ${dir}, id ${dir}`;
  } else {
    orderSql = ' ORDER BY id ASC';
  }
  if (spec.fields && spec.fields.length) {
    const cols = spec.fields.map((f, i) => `${fieldExpr(table, f)} AS f${i}`).join(', ');
    return {
      countSql: spec.skipCount ? null : `SELECT${hint} COUNT(*) AS c FROM ${fromSql}${where.sql}`,
      dataSql: `SELECT${hint} id, ${cols} FROM ${fromSql}${where.sql}${orderSql} LIMIT ? OFFSET ?`,
      countParams: spec.skipCount ? [] : where.params.slice(),
      dataParams: [...where.params, ...orderParams, spec.limit, spec.offset],
      limit: spec.limit,
      offset: spec.offset,
      fields: spec.fields,
      fieldNums: spec.fields.map(f => !!(colDef(table, f) && colDef(table, f).num))
    };
  }
  return {
    countSql: spec.skipCount ? null : `SELECT${hint} COUNT(*) AS c FROM ${fromSql}${where.sql}`,
    dataSql: `SELECT${hint} doc FROM ${fromSql}${where.sql}${orderSql} LIMIT ? OFFSET ?`,
    countParams: spec.skipCount ? [] : where.params.slice(),
    dataParams: [...where.params, ...orderParams, spec.limit, spec.offset],
    limit: spec.limit,
    offset: spec.offset
  };
}

module.exports = { normSpec, matchesJs, applyQueryJs, applyAggregateJs, buildMysqlQuery, buildMysqlAggregate, assertField, COLUMN_MAP };
