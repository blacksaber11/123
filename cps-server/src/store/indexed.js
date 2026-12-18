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

function makeIndexedTx(rawTx, readOnly = false) {
  const tx = {
    get: (col, id, opts) => rawTx.get(col, id, opts),
    list: (col, filter) => rawTx.list(col, filter),
    findBy: (col, indexName, ...args) => findByRaw(rawTx, col, indexName, args)
  };
  if (readOnly) return tx;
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
  ping() { return this.inner.ping(); }
  close() { return this.inner.close(); }
  compact() { return this.inner.compact ? this.inner.compact() : Promise.resolve(); }
  backupTo(dir) { return this.inner.backupTo ? this.inner.backupTo(dir) : Promise.reject(new Error('当前驱动请使用 mysqldump 备份')); }
}

module.exports = { IndexedStore, findByRaw, addIndexEntry, removeIndexEntry, updateIndexEntries, hashId, indexValue };
