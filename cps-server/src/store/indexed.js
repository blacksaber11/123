'use strict';

const crypto = require('node:crypto');
const { INDEX_DEFS, assertCollection, ConflictError } = require('./collections');

function hashId(col, indexName, value) {
  const h = crypto.createHash('sha256').update(`${col}|${indexName}|${value}`).digest('hex').slice(0, 40);
  return `ri_${h}`;
}

function indexValue(def, doc) {
  const parts = [];
  for (const f of def.fields) {
    const v = doc ? doc[f] : undefined;
    if (v === undefined || v === null || v === '') return null;
    parts.push(String(v));
  }
  return parts.join('\u0001');
}

function defFor(col, indexName) {
  const defs = INDEX_DEFS[col];
  const def = defs && defs[indexName];
  if (!def) throw new Error(`未定义的索引: ${col}.${indexName}`);
  return def;
}

async function addIndexEntry(rawTx, col, docId, doc) {
  const defs = INDEX_DEFS[col];
  if (!defs) return;
  for (const [indexName, def] of Object.entries(defs)) {
    const value = indexValue(def, doc);
    if (value === null) continue;
    const id = hashId(col, indexName, value);
    let bucket = await rawTx.get('record_index', id);
    if (!bucket) {
      try {
        await rawTx.insert('record_index', id, {
          collection: col, indexName, value, ids: [docId], unique: !!def.unique,
          createdAt: Date.now(), updatedAt: Date.now()
        });
        continue;
      } catch (e) {
        if (e.code !== 'CONFLICT') throw e;
        bucket = await rawTx.get('record_index', id);
      }
    }
    if (!bucket) continue;
    const ids = Array.isArray(bucket.ids) ? bucket.ids : [];
    if (ids.includes(docId)) continue;
    if (def.unique) throw new ConflictError(`唯一约束冲突: ${col}.${indexName}`);
    await rawTx.update('record_index', id, { ids: [...ids, docId], updatedAt: Date.now() }, { expectedVersion: bucket._v });
  }
}

async function removeIndexEntry(rawTx, col, docId, doc) {
  const defs = INDEX_DEFS[col];
  if (!defs) return;
  for (const [indexName, def] of Object.entries(defs)) {
    const value = indexValue(def, doc);
    if (value === null) continue;
    const id = hashId(col, indexName, value);
    const bucket = await rawTx.get('record_index', id);
    if (!bucket) continue;
    const ids = (bucket.ids || []).filter(x => x !== docId);
    if (ids.length === (bucket.ids || []).length) continue;
    if (ids.length === 0) await rawTx.remove('record_index', id);
    else await rawTx.update('record_index', id, { ids, updatedAt: Date.now() }, { expectedVersion: bucket._v });
  }
}

async function updateIndexEntries(rawTx, col, docId, before, after) {
  const defs = INDEX_DEFS[col];
  if (!defs) return;
  for (const [indexName, def] of Object.entries(defs)) {
    const oldV = indexValue(def, before);
    const newV = indexValue(def, after);
    if (oldV === newV) continue;
    if (oldV !== null) {
      const id = hashId(col, indexName, oldV);
      const bucket = await rawTx.get('record_index', id);
      if (bucket) {
        const ids = (bucket.ids || []).filter(x => x !== docId);
        if (ids.length === 0) await rawTx.remove('record_index', id);
        else await rawTx.update('record_index', id, { ids, updatedAt: Date.now() }, { expectedVersion: bucket._v });
      }
    }
    if (newV !== null) {
      const id = hashId(col, indexName, newV);
      let bucket = await rawTx.get('record_index', id);
      if (!bucket) {
        try {
          await rawTx.insert('record_index', id, { collection: col, indexName, value: newV, ids: [docId], unique: !!def.unique, createdAt: Date.now(), updatedAt: Date.now() });
          continue;
        } catch (e) {
          if (e.code !== 'CONFLICT') throw e;
          bucket = await rawTx.get('record_index', id);
        }
      }
      if (!bucket) continue;
      const ids = Array.isArray(bucket.ids) ? bucket.ids : [];
      if (!ids.includes(docId)) {
        if (def.unique && ids.length > 0) throw new ConflictError(`唯一约束冲突: ${col}.${indexName}`);
        await rawTx.update('record_index', id, { ids: [...ids, docId], updatedAt: Date.now() }, { expectedVersion: bucket._v });
      }
    }
  }
}

function normValues(args) {
  if (args.length === 1 && Array.isArray(args[0])) return args[0];
  return args;
}

async function findByRaw(rawTx, col, indexName, args) {
  assertCollection(col);
  const def = defFor(col, indexName);
  const vals = normValues(args);
  if (vals.length < def.fields.length) return [];
  const parts = [];
  for (let i = 0; i < def.fields.length; i += 1) {
    const v = vals[i];
    if (v === undefined || v === null || v === '') return [];
    parts.push(String(v));
  }
  const value = parts.join('\u0001');
  const id = hashId(col, indexName, value);
  const bucket = await rawTx.get('record_index', id, { lock: false });
  if (!bucket || !Array.isArray(bucket.ids) || bucket.ids.length === 0) return [];
  const docs = [];
  for (const docId of bucket.ids) {
    const d = await rawTx.get(col, docId, { lock: false });
    if (d) docs.push(d);
  }
  return docs;
}

/**
 * 批量写入文档并同步维护二级索引（仅 MySQL 走多行 SQL；其他驱动退化为逐条写入）。
 * rows: [{ id, patch, insert }]：已存在记录合并 patch（skipExisting 返回 true 时跳过），不存在则用 insert 生成新文档。
 */
async function bulkUpsertInTx(rawTx, tx, col, rows, opts = {}) {
  assertCollection(col);
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return { upserted: 0, skipped: 0 };
  const now = opts.now || Date.now();
  if (typeof rawTx.bulkGet !== 'function' || typeof rawTx.bulkPut !== 'function') {
    let upserted = 0;
    let skipped = 0;
    for (const row of list) {
      const sid = String(row.id);
      const ex = await tx.get(col, sid);
      if (ex) {
        if (opts.skipExisting && opts.skipExisting(ex)) { skipped += 1; continue; }
        if (opts.unchanged && opts.unchanged(ex, row.patch || {})) { skipped += 1; continue; }
        await tx.update(col, sid, row.patch || {}, { expectedVersion: ex._v });
      } else {
        const base = typeof row.insert === 'function' ? row.insert() : (row.insert || {});
        await tx.insert(col, sid, base);
      }
      upserted += 1;
    }
    return { upserted, skipped };
  }
  let upserted = 0;
  let skipped = 0;
  const ids = Array.from(new Set(list.map(r => String(r.id))));
  const existingDocs = await rawTx.bulkGet(col, ids, { lock: opts.lockExisting !== false });
  const existingMap = new Map(existingDocs.map(d => [String(d.id), d]));
  const finals = [];
  const befores = new Map();
  for (const row of list) {
    const sid = String(row.id);
    const ex = existingMap.get(sid);
    if (ex) {
      if (opts.skipExisting && opts.skipExisting(ex)) { skipped += 1; continue; }
      if (opts.unchanged && opts.unchanged(ex, row.patch || {})) { skipped += 1; continue; }
      const rec = { ...ex, ...(row.patch || {}), id: sid, _v: (Number(ex._v) || 1) + 1, createdAt: ex.createdAt, updatedAt: row.updatedAt || now };
      finals.push(rec);
      befores.set(sid, ex);
    } else {
      const base = typeof row.insert === 'function' ? row.insert() : (row.insert || {});
      const rec = { ...base, id: sid, _v: 1, createdAt: base.createdAt || now, updatedAt: base.updatedAt || now };
      finals.push(rec);
    }
    upserted += 1;
  }
  if (!finals.length) return { upserted, skipped };
  await rawTx.bulkPut(col, finals);
  const defs = INDEX_DEFS[col];
  if (!defs) return { upserted, skipped };
  const ops = new Map();
  const touch = (indexName, def, value) => {
    const id = hashId(col, indexName, value);
    let op = ops.get(id);
    if (!op) { op = { id, indexName, def, value, add: new Set(), remove: new Set() }; ops.set(id, op); }
    return op;
  };
  for (const rec of finals) {
    const before = befores.get(String(rec.id));
    for (const [indexName, def] of Object.entries(defs)) {
      const oldV = before ? indexValue(def, before) : null;
      const newV = indexValue(def, rec);
      if (oldV === newV) continue;
      if (oldV !== null) touch(indexName, def, oldV).remove.add(String(rec.id));
      if (newV !== null) touch(indexName, def, newV).add.add(String(rec.id));
    }
  }
  if (!ops.size) return { upserted, skipped };
  const buckets = await rawTx.bulkGet('record_index', Array.from(ops.keys()), { lock: true });
  const bucketMap = new Map(buckets.map(b => [String(b.id), b]));
  const puts = [];
  const removes = [];
  for (const op of ops.values()) {
    const bucket = bucketMap.get(op.id);
    const oldIds = bucket && Array.isArray(bucket.ids) ? bucket.ids.map(String) : [];
    let cur = op.remove.size ? oldIds.filter(x => !op.remove.has(x)) : oldIds.slice();
    for (const id of op.add) if (!cur.includes(id)) cur.push(id);
    if (cur.length === 0) { if (bucket) removes.push(op.id); continue; }
    if (op.def.unique && cur.length > 1) throw new ConflictError(`唯一约束冲突: ${col}.${op.indexName}`);
    if (bucket) {
      if (cur.length === oldIds.length && cur.every((v, i) => v === oldIds[i])) continue;
      puts.push({ ...bucket, id: op.id, ids: cur, updatedAt: now, _v: (Number(bucket._v) || 1) + 1 });
    } else {
      puts.push({ id: op.id, collection: col, indexName: op.indexName, value: op.value, ids: cur, unique: !!op.def.unique, createdAt: now, updatedAt: now, _v: 1 });
    }
  }
  if (puts.length) await rawTx.bulkPut('record_index', puts);
  if (removes.length) await rawTx.bulkRemove('record_index', removes);
  return { upserted, skipped };
}

function makeIndexedTx(rawTx, readOnly = false) {
  const tx = {
    get: (col, id, opts) => rawTx.get(col, id, opts),
    list: (col, filter) => rawTx.list(col, filter),
    findBy: (col, indexName, ...args) => findByRaw(rawTx, col, indexName, args)
  };
  if (typeof rawTx.query === 'function') tx.query = (col, spec) => rawTx.query(col, spec);
  if (readOnly) return tx;
  tx.bulkUpsert = (col, rows, opts = {}) => bulkUpsertInTx(rawTx, tx, col, rows, opts);
  tx.reserve = (s, k, d) => rawTx.reserve(s, k, d);
  tx.release = (s, k) => rawTx.release(s, k);
  tx.insert = async (col, id, doc) => {
    const rec = await rawTx.insert(col, id, doc);
    await addIndexEntry(rawTx, col, String(id), rec);
    return rec;
  };
  tx.update = async (col, id, patch, opts = {}) => {
    const before = await rawTx.get(col, id);
    if (!before) return rawTx.update(col, id, patch, opts); // 交由底层抛错
    const p = typeof patch === 'function' ? patch : null;
    // 函数型 patch 需要读最新文档再计算；为保持语义，先通过底层 update 执行并比对索引字段
    const rec = await rawTx.update(col, id, p ? patch : patch, opts);
    await updateIndexEntries(rawTx, col, String(id), before, rec);
    return rec;
  };
  tx.remove = async (col, id) => {
    const before = await rawTx.get(col, id);
    const res = await rawTx.remove(col, id);
    if (res && before) await removeIndexEntry(rawTx, col, String(id), before);
    return res;
  };
  return tx;
}

/**
 * 包装存储：在原存储之上自动维护二级索引，并支持 findBy / 查询下推。
 * 事务遇到 InnoDB 死锁/锁等待超时自动重试（最多 3 次）。
 */
class IndexedStore {
  constructor(inner) {
    this.inner = inner;
    this.driver = inner.driver;
  }

  async read(fn) {
    return this.inner.read(async rawTx => fn(makeIndexedTx(rawTx, true)));
  }

  async transaction(fn) {
    let attempt = 0;
    for (;;) {
      try {
        return await this.inner.transaction(async rawTx => fn(makeIndexedTx(rawTx, false)));
      } catch (e) {
        const retryable = e && ['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT', 'ER_SERVER_SHUTDOWN', 'PROTOCOL_CONNECTION_LOST', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE'].includes(e.code);
        if (retryable && attempt < 2) { attempt += 1; await new Promise(r => setTimeout(r, 20 * attempt)); continue; }
        throw e;
      }
    }
  }

  findBy(col, indexName, ...args) {
    return this.read(async rawTx => {
      const tx = makeIndexedTx(rawTx, true);
      return tx.findBy(col, indexName, ...args);
    });
  }

  get(col, id) { return this.inner.get(col, id); }
  list(col, filter) { return this.inner.list(col, filter); }
  query(col, spec) { return this.inner.query(col, spec); }
  aggregate(col, spec) { return this.inner.aggregate(col, spec); }
  purgeBefore(col, field, beforeMs, limit) { return this.inner.purgeBefore(col, field, beforeMs, limit); }
  insert(col, id, doc) { return this.transaction(tx => tx.insert(col, id, doc)); }
  update(col, id, patch, opts) { return this.transaction(tx => tx.update(col, id, patch, opts)); }
  remove(col, id) { return this.transaction(tx => tx.remove(col, id)); }
  bulkUpsert(col, rows, opts) { return this.transaction(tx => tx.bulkUpsert(col, rows, opts)); }
  ping() { return this.inner.ping(); }
  close() { return this.inner.close(); }
  compact() { return this.inner.compact ? this.inner.compact() : Promise.resolve(); }
  backupTo(dir) { return this.inner.backupTo ? this.inner.backupTo(dir) : Promise.reject(new Error('当前驱动请使用 mysqldump 备份')); }
}

module.exports = { IndexedStore, findByRaw, addIndexEntry, removeIndexEntry, updateIndexEntries, hashId, indexValue };
