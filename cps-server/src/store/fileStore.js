'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { assertCollection, ConflictError, VersionConflictError } = require('./collections');
const { applyQueryJs, applyAggregateJs } = require('./query');

function clone(v) { return v === undefined ? undefined : structuredClone(v); }
function sha256(text) { return crypto.createHash('sha256').update(text).digest('hex'); }
function safeParse(line) {
  try { return JSON.parse(line); } catch { return null; }
}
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

/**
 * 单机文件存储（开发 / 演示 / 单实例生产）：
 *  - 内存快照 + 追加写日志（WAL 风格，每次提交 fsync）+ 周期压缩快照（tmp + fsync + rename）
 *  - 事务串行化：事务在数据副本上执行，异常回滚；成功先落日志再切换内存视图
 *  - 启动时校验快照 checksum 并重放日志（容忍最后一行残缺）
 *  - 备份 / 恢复见 scripts/backup.js / restore.js
 */
class FileStore {
  constructor(cfg) {
    this.driver = 'file';
    this.dataDir = cfg.dataDir;
    this.snapshotFile = path.join(this.dataDir, 'cps-data.json');
    this.journalFile = path.join(this.dataDir, 'cps-journal.ndjson');
    this.data = new Map();
    this.queue = Promise.resolve();
    this.commitsSinceCompact = 0;
    this.closed = false;
    this.lastCompactAt = 0;
  }

  async init() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    this._load();
    return this;
  }

  _load() {
    this.data = new Map();
    if (fs.existsSync(this.snapshotFile)) {
      const raw = fs.readFileSync(this.snapshotFile, 'utf8');
      const env = safeParse(raw);
      if (!env || env.format !== 1 || !env.data) throw new Error('快照文件损坏，请使用备份恢复');
      const checksum = sha256(JSON.stringify(env.data));
      if (checksum !== env.checksum) throw new Error('快照校验失败（checksum 不匹配），请使用备份恢复');
      for (const [col, map] of Object.entries(env.data)) {
        if (!/^[a-z_]+$/.test(col)) continue;
        const m = new Map();
        for (const [id, doc] of Object.entries(map)) m.set(id, doc);
        this.data.set(col, m);
      }
    }
    if (fs.existsSync(this.journalFile)) {
      const text = fs.readFileSync(this.journalFile, 'utf8');
      const lines = text.split('\n');
      for (const line of lines) {
        if (!line.trim()) continue;
        const entry = safeParse(line);
        if (!entry) break; // 最后一行可能因崩溃截断，忽略
        if (!entry.ops || !Array.isArray(entry.ops)) continue;
        if (entry.checksum && sha256(JSON.stringify(entry.ops)) !== entry.checksum) break;
        this._applyOps(entry.ops);
        this.commitsSinceCompact += 1;
      }
    }
  }

  _applyOps(ops) {
    for (const op of ops) {
      if (!op || !/^[a-z_]+$/.test(op.col)) continue;
      let m = this.data.get(op.col);
      if (!m) { m = new Map(); this.data.set(op.col, m); }
      if (op.op === 'put') m.set(op.id, op.doc);
      else if (op.op === 'del') m.delete(op.id);
    }
  }

  _serializeData(data) {
    const out = {};
    for (const [col, map] of data) {
      const obj = {};
      for (const [id, doc] of map) obj[id] = doc;
      out[col] = obj;
    }
    return out;
  }

  _writeSnapshotSync() {
    const plain = this._serializeData(this.data);
    const checksum = sha256(JSON.stringify(plain));
    const env = { format: 1, savedAt: Date.now(), checksum, data: plain };
    const tmp = this.snapshotFile + '.tmp';
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(env));
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, this.snapshotFile);
    try {
      const dfd = fs.openSync(this.dataDir, 'r');
      try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
    } catch {}
    // 快照已包含全部数据后截断日志
    try { fs.truncateSync(this.journalFile, 0); } catch {}
    this.commitsSinceCompact = 0;
    this.lastCompactAt = Date.now();
  }

  _appendJournalSync(ops) {
    const entry = { txid: crypto.randomBytes(8).toString('hex'), ts: Date.now(), ops, checksum: sha256(JSON.stringify(ops)) };
    const line = JSON.stringify(entry) + '\n';
    const fd = fs.openSync(this.journalFile, 'a', 0o600);
    try {
      fs.writeSync(fd, line);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
  }

  _enqueue(fn) {
    const next = this.queue.then(fn, fn);
    this.queue = next.then(() => undefined, () => undefined);
    return next;
  }

  async transaction(fn) {
    return this._enqueue(async () => {
      if (this.closed) throw new Error('存储已关闭');
      // 按需克隆集合：事务未触及的集合不复制，避免商品量增大后每次写入都全量克隆
      const draft = new Map();
      const ensureCol = (col) => {
        let m = draft.get(col);
        if (m) return m;
        const src = this.data.get(col);
        m = new Map();
        if (src) for (const [id, doc] of src) m.set(id, clone(doc));
        draft.set(col, m);
        return m;
      };
      const ops = [];
      const now = Date.now();
      const tx = {
        _draft: draft,
        async get(col, id) {
          assertCollection(col);
          const m = ensureCol(col);
          const d = m.get(String(id));
          return d ? clone(d) : null;
        },
        async insert(col, id, doc) {
          assertCollection(col);
          const sid = String(id);
          const m = ensureCol(col);
          if (m.has(sid)) throw new ConflictError(`记录已存在: ${col}/${sid}`);
          const record = clone(doc || {});
          record.id = sid;
          record._v = 1;
          record.createdAt = record.createdAt || Date.now();
          record.updatedAt = record.updatedAt || record.createdAt;
          m.set(sid, record);
          ops.push({ op: 'put', col, id: sid, doc: clone(record) });
          return clone(record);
        },
        async update(col, id, patch, opts = {}) {
          assertCollection(col);
          const sid = String(id);
          const m = ensureCol(col);
          const existing = m.get(sid);
          if (!existing) throw new ConflictError(`记录不存在: ${col}/${sid}`);
          if (opts.expectedVersion !== undefined && existing._v !== opts.expectedVersion) throw new VersionConflictError();
          const p = typeof patch === 'function' ? await patch(clone(existing)) : patch;
          const record = { ...existing, ...(p || {}), id: sid, _v: existing._v + 1, createdAt: existing.createdAt, updatedAt: Date.now() };
          m.set(sid, record);
          ops.push({ op: 'put', col, id: sid, doc: clone(record) });
          return clone(record);
        },
        async remove(col, id) {
          assertCollection(col);
          const sid = String(id);
          const m = ensureCol(col);
          if (m.has(sid)) {
            m.delete(sid);
            ops.push({ op: 'del', col, id: sid });
            return true;
          }
          return false;
        },
        async list(col, filter) {
          assertCollection(col);
          const m = ensureCol(col);
          const out = [];
          for (const doc of m.values()) if (matches(doc, filter)) out.push(clone(doc));
          return out;
        },
        async reserve(scope, key, docId) {
          const id = `${scope}:${String(key)}`;
          const um = ensureCol('unique_keys');
          if (um.has(id)) throw new ConflictError('重复请求 / 幂等冲突');
          const rec = { id, scope, key: String(key), docId: docId || null, createdAt: Date.now(), _v: 1, updatedAt: Date.now() };
          um.set(id, rec);
          ops.push({ op: 'put', col: 'unique_keys', id, doc: clone(rec) });
          return rec;
        },
        async release(scope, key) {
          const id = `${scope}:${String(key)}`;
          const um = ensureCol('unique_keys');
          if (um.has(id)) {
            um.delete(id);
            ops.push({ op: 'del', col: 'unique_keys', id });
            return true;
          }
          return false;
        }
      };
      const result = await fn(tx);
      if (ops.length > 0) {
        this._appendJournalSync(ops);
        const next = new Map(this.data);
        for (const [col, m] of draft) next.set(col, m);
        this.data = next;
        this.commitsSinceCompact += 1;
        // 批量同步期间写快照会阻塞事件循环：百次提交必压缩，25 次节点仅在距上次压缩超过 90 秒时才压缩
        const dueStep = this.commitsSinceCompact % 25 === 0 && (Date.now() - this.lastCompactAt > 90000 || this.lastCompactAt === 0);
        if (this.commitsSinceCompact >= 100 || dueStep) {
          try { this._writeSnapshotSync(); } catch (e) { /* 压缩失败不阻断主流程，日志仍完整 */ }
        }
      }
      return result;
    });
  }

  /* 只读快照访问：不克隆整库，仅克隆返回文档；数据视图在提交时原子切换，读期间稳定 */
  async read(fn) {
    const data = this.data;
    const readTx = {
      async get(col, id) {
        assertCollection(col);
        const m = data.get(col);
        const d = m && m.get(String(id));
        return d ? clone(d) : null;
      },
      async list(col, filter) {
        assertCollection(col);
        const m = data.get(col);
        if (!m) return [];
        const out = [];
        for (const doc of m.values()) if (matches(doc, filter)) out.push(clone(doc));
        return out;
      }
    };
    return fn(readTx);
  }

  async purgeBefore(col, field, beforeMs, limit = 20000) {
    assertCollection(col);
    if (!/^[a-zA-Z0-9_]+$/.test(field)) throw new Error('非法清理字段');
    return this.transaction(async (tx) => {
      const docs = await tx.list(col, d => Number(d[field]) < beforeMs);
      const target = docs.slice(0, Math.max(1, Number(limit) || 20000));
      for (const doc of target) await tx.remove(col, doc.id);
      return target.length;
    });
  }

  async query(col, spec = {}) {
    assertCollection(col);
    const m = this.data.get(col);
    const docs = m ? Array.from(m.values()) : [];
    const res = applyQueryJs(docs, spec);
    return { total: res.total, limit: res.limit, offset: res.offset, items: res.docs.map(clone) };
  }

  async aggregate(col, spec = {}) {
    assertCollection(col);
    const m = this.data.get(col);
    const docs = m ? Array.from(m.values()) : [];
    return applyAggregateJs(docs, spec);
  }

  async get(col, id) {
    return this.read(tx => tx.get(col, id));
  }
  async list(col, filter) {
    return this.read(tx => tx.list(col, filter));
  }
  async insert(col, id, doc) {
    return this.transaction(tx => tx.insert(col, id, doc));
  }
  async update(col, id, patch, opts) {
    return this.transaction(tx => tx.update(col, id, patch, opts));
  }
  async remove(col, id) {
    return this.transaction(tx => tx.remove(col, id));
  }

  async compact() {
    return this._enqueue(async () => { this._writeSnapshotSync(); return true; });
  }
  async backupTo(targetDir) {
    await this.compact();
    fs.mkdirSync(targetDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = path.join(targetDir, `cps-data-${stamp}.json`);
    fs.copyFileSync(this.snapshotFile, file);
    const checksum = sha256(fs.readFileSync(file, 'utf8'));
    const manifest = { file: path.basename(file), checksum, createdAt: new Date().toISOString(), driver: 'file', bytes: fs.statSync(file).size };
    fs.writeFileSync(file + '.sha256', checksum + '\n');
    fs.writeFileSync(path.join(targetDir, `manifest-${stamp}.json`), JSON.stringify(manifest, null, 2));
    return { ...manifest, file };
  }
  async ping() {
    return { ok: true, driver: 'file', collections: this.data.size, snapshotExists: fs.existsSync(this.snapshotFile), journalBytes: fs.existsSync(this.journalFile) ? fs.statSync(this.journalFile).size : 0 };
  }
  async close() {
    if (this.closed) return;
    try { await this.compact(); } catch {}
    this.closed = true;
  }
}

module.exports = { FileStore };
