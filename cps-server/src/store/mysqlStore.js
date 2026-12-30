'use strict';

const { COLLECTIONS, assertCollection, ConflictError, VersionConflictError } = require('./collections');
const { buildMysqlQuery, buildMysqlAggregate, COLUMN_MAP } = require('./query');

function clone(v) { return v === undefined ? undefined : structuredClone(v); }
function matches(doc, filter) {
  if (!filter) return true;
  if (typeof filter === 'function') return !!filter(doc);
  for (const [k, v] of Object.entries(filter)) {
    if (Array.isArray(v)) { if (!v.includes(doc[k])) return false; }
    else if (v && typeof v === 'object' && v.__ne !== undefined) { if (doc[k] === v.__ne) return false; }
    else if (doc[k] !== v) return false;
  }
  return true;
}
/** MySQL 死锁 / 锁等待超时可重试；语句超时等其它错误不重试 */
function isRetryableTxError(e) {
  if (!e) return false;
  const code = String(e.code || '');
  const errno = Number(e.errno || 0);
  const msg = String(e.message || '');
  if (code === 'ER_LOCK_DEADLOCK' || errno === 1213) return true;
  if (code === 'ER_LOCK_WAIT_TIMEOUT' || errno === 1205) return true;
  return /Deadlock found when trying to get lock|Lock wait timeout exceeded/i.test(msg);
}

function parseDoc(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return null; }
}

/**
 * 列表过滤的索引下推：对象型过滤里能命中已建生成列索引的等值条件先下推到 SQL，
 * 仍保留 JS matches 做二次精确过滤（语义不变）。避免 IN 列表 / 过滤条件退化为全表扫描。
 */
function buildEqualityWhere(col, filter) {
  if (!filter || typeof filter !== 'object' || Array.isArray(filter)) return null;
  const map = COLUMN_MAP[String(col)];
  if (!map) return null;
  const clauses = [];
  const params = [];
  for (const [k, v] of Object.entries(filter)) {
    if (v === undefined || v === null || v === '' || typeof v === 'object') continue;
    const def = map[k];
    if (!def) continue;
    clauses.push('`' + def.col + '` = ?');
    params.push(def.bool ? (v ? 1 : 0) : (def.num ? Number(v) : String(v)));
  }
  if (!clauses.length) return null;
  return { sql: ` WHERE ${clauses.join(' AND ')}`, params };
}

/**
 * MySQL 存储（生产推荐）：mysql2 连接池，事务内行锁 + 版本号 CAS。
 * 每个集合对应白名单文档表（见 db/schema.sql）；所有 SQL 使用占位符，表名来自固定白名单。
 */
class MysqlStore {
  constructor(cfg) {
    this.driver = 'mysql';
    this.cfg = cfg.mysql;
    this.pool = null;
    this.closed = false;
  }

  async init() {
    let mysql;
    try { mysql = require('mysql2/promise'); }
    catch (e) { throw new Error('DB_DRIVER=mysql 需要安装依赖：npm install mysql2'); }
    this.pool = mysql.createPool({
      host: this.cfg.host,
      port: this.cfg.port,
      user: this.cfg.user,
      password: this.cfg.password,
      database: this.cfg.database,
      waitForConnections: true,
      connectionLimit: this.cfg.connectionLimit,
      queueLimit: 0,
      charset: 'utf8mb4',
      timezone: 'Z',
      enableKeepAlive: true,
      keepAliveInitialDelay: 10000,
      connectTimeout: 10000
    });
    // 启动重试，避免数据库短暂不可用导致进程直接退出
    let lastErr;
    for (let i = 0; i < 5; i += 1) {
      try { await this.pool.query('SELECT 1'); lastErr = null; break; }
      catch (e) { lastErr = e; await new Promise(r => setTimeout(r, Math.min(5000, 500 * (i + 1)))); }
    }
    if (lastErr) throw lastErr;
    return this;
  }

  _table(col) {
    assertCollection(col);
    return '`' + col + '`';
  }

  async _withConn(fn) {
    if (this.closed) throw new Error('存储已关闭');
    const conn = await this.pool.getConnection();
    try { return await fn(conn); } finally { conn.release(); }
  }

  /** 事务执行（遇到 MySQL 死锁/锁等待超时自动重试，最多 3 次，退避 60/120ms + 抖动） */
  async transaction(fn) {
    const maxAttempts = 3;
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this._transactionOnce(fn);
      } catch (e) {
        if (attempt >= maxAttempts || !isRetryableTxError(e)) throw e;
        await new Promise(r => setTimeout(r, 60 * attempt + Math.floor(Math.random() * 80)));
      }
    }
  }

  async _transactionOnce(fn) {
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      const tableOf = (col) => this._table(col);
      const tx = {
        async get(col, id, opts = {}) {
          const table = tableOf(col);
          const lockSql = opts.lock === false ? '' : ' FOR UPDATE';
          const [rows] = await conn.query(`SELECT doc FROM ${table} WHERE id = ?${lockSql}`, [String(id)]);
          if (!rows.length) return null;
          return parseDoc(rows[0].doc);
        },
        async insert(col, id, doc) {
          const table = tableOf(col);
          const sid = String(id);
          const record = clone(doc || {});
          record.id = sid;
          record._v = 1;
          record.createdAt = record.createdAt || Date.now();
          record.updatedAt = record.updatedAt || record.createdAt;
          try {
            await conn.query(`INSERT INTO ${table} (id, doc, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
              [sid, JSON.stringify(record), record._v, record.createdAt, record.updatedAt]);
          } catch (e) {
            if (e && e.code === 'ER_DUP_ENTRY') throw new ConflictError(`记录已存在: ${col}/${sid}`);
            throw e;
          }
          return clone(record);
        },
        async update(col, id, patch, opts = {}) {
          const table = tableOf(col);
          const sid = String(id);
          const [rows] = await conn.query(`SELECT doc FROM ${table} WHERE id = ? FOR UPDATE`, [sid]);
          if (!rows.length) throw new ConflictError(`记录不存在: ${col}/${sid}`);
          const existing = parseDoc(rows[0].doc);
          if (opts.expectedVersion !== undefined && existing._v !== opts.expectedVersion) throw new VersionConflictError();
          const p = typeof patch === 'function' ? await patch(clone(existing)) : patch;
          const record = { ...existing, ...(p || {}), id: sid, _v: existing._v + 1, createdAt: existing.createdAt, updatedAt: Date.now() };
          // 行已被 SELECT ... FOR UPDATE 锁定，并发安全由 expectedVersion 校验保证；
          // 不再用 version 列做额外条件（历史上批量写入会导致 version 列与文档 _v 偶发不一致，造成正常更新误报冲突）
          const [res] = await conn.query(`UPDATE ${table} SET doc = ?, version = ?, updated_at = ? WHERE id = ?`,
            [JSON.stringify(record), record._v, record.updatedAt, sid]);
          if (!res.affectedRows) throw new VersionConflictError();
          return clone(record);
        },
        async remove(col, id) {
          const table = tableOf(col);
          const [res] = await conn.query(`DELETE FROM ${table} WHERE id = ?`, [String(id)]);
          return res.affectedRows > 0;
        },
        async list(col, filter) {
          const table = tableOf(col);
          const push = buildEqualityWhere(col, filter);
          const [rows] = push
            ? await conn.query(`SELECT doc FROM ${table}${push.sql}`, push.params)
            : await conn.query(`SELECT doc FROM ${table}`);
          const out = [];
          for (const r of rows) {
            const d = parseDoc(r.doc);
            if (d && matches(d, filter)) out.push(d);
          }
          return out;
        },
        /** 事务内只读查询（与 store.query 同口径，复用同一连接，避免事务内全表 list 扫大表） */
        async query(col, spec = {}) {
          const table = tableOf(col);
          const q = buildMysqlQuery(table, spec);
          const [countRows] = q.countSql ? await conn.query(q.countSql, q.countParams) : [[]];
          const [rows] = await conn.query(q.dataSql, q.dataParams);
          const items = [];
          if (q.fields && q.fields.length) {
            for (const r of rows) {
              const d = { id: r.id };
              for (let i = 0; i < q.fields.length; i += 1) {
                const f = q.fields[i];
                if (f === 'id') continue;
                const v = r[`f${i}`];
                d[f] = q.fieldNums[i] ? (v === null || v === undefined ? null : Number(v)) : v;
              }
              items.push(d);
            }
          } else {
            for (const r of rows) { const d = parseDoc(r.doc); if (d) items.push(d); }
          }
          return { total: Number(countRows[0] && countRows[0].c || 0), limit: q.limit, offset: q.offset, items };
        },
        async reserve(scope, key, docId) {
          const table = tableOf('unique_keys');
          const id = `${scope}:${String(key)}`;
          const rec = { id, scope, key: String(key), docId: docId || null, createdAt: Date.now(), _v: 1, updatedAt: Date.now() };
          try {
            await conn.query(`INSERT INTO ${table} (id, doc, version, created_at, updated_at) VALUES (?, ?, 1, ?, ?)`,
              [id, JSON.stringify(rec), rec.createdAt, rec.updatedAt]);
          } catch (e) {
            if (e && e.code === 'ER_DUP_ENTRY') throw new ConflictError('重复请求 / 幂等冲突');
            throw e;
          }
          return clone(rec);
        },
        async release(scope, key) {
          const table = tableOf('unique_keys');
          const id = `${scope}:${String(key)}`;
          const [res] = await conn.query(`DELETE FROM ${table} WHERE id = ?`, [id]);
          return res.affectedRows > 0;
        },
        /** 批量读取文档（可选行锁）：返回已解析文档数组 */
        async bulkGet(col, ids, opts = {}) {
          const table = tableOf(col);
          const list = Array.from(new Set((ids || []).map(String))).filter(Boolean);
          const out = [];
          const lockSql = opts.lock === false ? '' : ' FOR UPDATE';
          for (let i = 0; i < list.length; i += 500) {
            const chunk = list.slice(i, i + 500);
            // MySQL 优化器对 IN (500 个 id) 可能误走二级索引全扫描（products 247 万行）并在事务内锁全表；
            // 强制主键范围查找，只锁目标行。
            const [rows] = await conn.query(`SELECT doc FROM ${table} FORCE INDEX (PRIMARY) WHERE id IN (?)${lockSql}`, [chunk]);
            for (const r of rows) { const d = parseDoc(r.doc); if (d) out.push(d); }
          }
          return out;
        },
        /** 批量写入整条文档（INSERT ... ON DUPLICATE KEY UPDATE），用于商品批量落库，避免逐条往返 */
        async bulkPut(col, docs) {
          const table = tableOf(col);
          const list = Array.isArray(docs) ? docs : [];
          for (let i = 0; i < list.length; i += 200) {
            const chunk = list.slice(i, i + 200);
            if (!chunk.length) continue;
            const placeholders = [];
            const params = [];
            for (const d of chunk) {
              const sid = String(d.id);
              const rec = { ...d, id: sid, _v: Number(d._v) || 1, createdAt: d.createdAt || Date.now(), updatedAt: d.updatedAt || d.createdAt || Date.now() };
              placeholders.push('(?, ?, ?, ?, ?)');
              params.push(sid, JSON.stringify(rec), rec._v, rec.createdAt, rec.updatedAt);
            }
            await conn.query(`INSERT INTO ${table} (id, doc, version, created_at, updated_at) VALUES ${placeholders.join(', ')} ON DUPLICATE KEY UPDATE doc = VALUES(doc), version = VALUES(version), updated_at = VALUES(updated_at)`, params);
          }
        },
        async bulkRemove(col, ids) {
          const table = tableOf(col);
          const list = Array.from(new Set((ids || []).map(String))).filter(Boolean);
          let removed = 0;
          for (let i = 0; i < list.length; i += 500) {
            const chunk = list.slice(i, i + 500);
            // 与 bulkGet 同理：DELETE ... WHERE id IN (...) 优化器也可能选错索引，强制主键查找
            const [res] = await conn.query(`DELETE t FROM ${table} AS t FORCE INDEX (PRIMARY) WHERE t.id IN (?)`, [chunk]);
            removed += Number(res.affectedRows || 0);
          }
          return removed;
        }
      };
      const result = await fn(tx);
      await conn.commit();
      return result;
    } catch (e) {
      try { await conn.rollback(); } catch {}
      throw e;
    } finally {
      conn.release();
    }
  }

  /* 只读连接（不开启事务、不加锁）：用于普通查询与索引点查 */
  async read(fn) {
    const tableOf = (col) => this._table(col);
    return this._withConn(async conn => {
      const readTx = {
        async get(col, id) {
          const table = tableOf(col);
          const [rows] = await conn.query(`SELECT doc FROM ${table} WHERE id = ?`, [String(id)]);
          return rows.length ? parseDoc(rows[0].doc) : null;
        },
        async list(col, filter) {
          const table = tableOf(col);
          const push = buildEqualityWhere(col, filter);
          const [rows] = push
            ? await conn.query(`SELECT doc FROM ${table}${push.sql}`, push.params)
            : await conn.query(`SELECT doc FROM ${table}`);
          const out = [];
          for (const r of rows) { const d = parseDoc(r.doc); if (d && matches(d, filter)) out.push(d); }
          return out;
        }
      };
      return fn(readTx);
    });
  }

  async query(col, spec = {}) {
    const table = this._table(col);
    const q = buildMysqlQuery(table, spec);
    return this._withConn(async conn => {
      const [countRows] = q.countSql ? await conn.query(q.countSql, q.countParams) : [[]];
      const [rows] = await conn.query(q.dataSql, q.dataParams);
      const items = [];
      if (q.fields && q.fields.length) {
        for (const r of rows) {
          const d = { id: r.id };
          for (let i = 0; i < q.fields.length; i += 1) {
            const f = q.fields[i];
            if (f === 'id') continue;
            const v = r[`f${i}`];
            d[f] = q.fieldNums[i] ? (v === null || v === undefined ? null : Number(v)) : v;
          }
          items.push(d);
        }
      } else {
        for (const r of rows) { const d = parseDoc(r.doc); if (d) items.push(d); }
      }
      return { total: Number(countRows[0] && countRows[0].c || 0), limit: q.limit, offset: q.offset, items };
    });
  }

  async aggregate(col, spec = {}) {
    const table = this._table(col);
    const q = buildMysqlAggregate(table, spec);
    return this._withConn(async conn => {
      const [rows] = await conn.query(q.sql, q.params);
      const toSums = (row) => {
        const sums = {};
        q.sumFields.forEach((f, i) => { sums[f] = Number(row[`s${i}`] || 0); });
        return sums;
      };
      if (q.groupBy) {
        const groups = rows.map(r => ({ key: r.g === null || r.g === undefined ? null : String(r.g), count: Number(r.c || 0), sums: toSums(r) }));
        return { count: groups.reduce((a, g) => a + g.count, 0), sums: groups.reduce((acc, g) => { for (const f of q.sumFields) acc[f] = (acc[f] || 0) + g.sums[f]; return acc; }, {}), groups };
      }
      const row = rows[0] || {};
      return { count: Number(row.c || 0), sums: toSums(row), groups: [] };
    });
  }

  async purgeBefore(col, field, beforeMs, limit = 20000) {
    const table = this._table(col);
    if (!/^[a-zA-Z0-9_]+$/.test(field)) throw new Error('非法清理字段');
    const map = COLUMN_MAP[String(col)];
    const def = map && map[field];
    const expr = def ? '`' + def.col + '`' : `CAST(JSON_UNQUOTE(JSON_EXTRACT(doc, '$.${field}')) AS DECIMAL(24,4))`;
    const lim = Math.max(1, Math.min(100000, Number(limit) || 20000));
    return this._withConn(async conn => {
      const [res] = await conn.query(`DELETE FROM ${table} WHERE ${expr} < ? ORDER BY ${expr} ASC LIMIT ?`, [Number(beforeMs), lim]);
      return Number(res.affectedRows || 0);
    });
  }

  async get(col, id) {
    return this.read(tx => tx.get(col, id));
  }
  async list(col, filter) {
    return this.read(tx => tx.list(col, filter));
  }
  async insert(col, id, doc) { return this.transaction(tx => tx.insert(col, id, doc)); }
  async update(col, id, patch, opts) { return this.transaction(tx => tx.update(col, id, patch, opts)); }
  async remove(col, id) { return this.transaction(tx => tx.remove(col, id)); }

  async ping() {
    return this._withConn(async conn => {
      await conn.query('SELECT 1');
      return { ok: true, driver: 'mysql', database: this.cfg.database, poolSize: this.cfg.connectionLimit };
    });
  }
  async close() {
    this.closed = true;
    if (this.pool) { try { await this.pool.end(); } catch {} }
  }
}

module.exports = { MysqlStore, COLLECTIONS };
