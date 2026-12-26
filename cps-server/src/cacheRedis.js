'use strict';

/**
 * 轻量共享缓存客户端（Redis L2）：不引入第三方依赖，复用限流模块的 RESP 编解码。
 * - 与进程内 TtlCache 组成多级缓存：L1 内存（毫秒级命中）+ L2 Redis（跨进程/重启共享）；
 * - 值统一 JSON + gzip 压缩后写入，适配目录快照这类大对象；
 * - 任何连接/超时错误都 fail-open（返回 null/false），不影响主流程。
 */
const zlib = require('node:zlib');
const net = require('node:net');
const { encodeCommand, parseResp } = require('./security/ratelimit');

class RedisSharedCache {
  constructor(url, opts = {}) {
    const u = new URL(url);
    this.url = url;
    this.host = u.hostname;
    this.port = Number(u.port || 6379);
    this.password = decodeURIComponent(u.password || '');
    this.username = decodeURIComponent(u.username || '');
    this.db = u.pathname && u.pathname.length > 1 ? (Number(u.pathname.slice(1)) || 0) : 0;
    this.timeoutMs = Number(opts.timeoutMs || 280);
    this.socket = null;
    this.connected = false;
    this.connecting = false;
    this.closed = false;
    this.buffer = Buffer.alloc(0);
    this.pending = [];
    this.retryTimer = null;
    this.retryDelay = 500;
    this.connectWaiters = [];
    this.disabledUntil = 0;
  }

  _resolveWaiters(ok) {
    const list = this.connectWaiters.splice(0);
    for (const fn of list) { try { fn(ok); } catch (e) { /* 忽略 */ } }
  }

  _scheduleReconnect() {
    if (this.closed || this.retryTimer) return;
    this.disabledUntil = Date.now() + 3000;
    const delay = this.retryDelay;
    this.retryDelay = Math.min(10000, Math.round(this.retryDelay * 1.8));
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.closed && !this.connected && !this.connecting) this._connect();
    }, delay);
    if (this.retryTimer.unref) this.retryTimer.unref();
  }

  _failAll(err) {
    const list = this.pending.splice(0);
    for (const p of list) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(err || new Error('redis unavailable'));
    }
  }

  _connect() {
    if (this.closed || this.connected || this.connecting) return;
    if (Date.now() < this.disabledUntil) return;
    this.connecting = true;
    let settled = false;
    let sock;
    try {
      sock = net.createConnection({ host: this.host, port: this.port });
    } catch (e) {
      this.connecting = false;
      this._resolveWaiters(false);
      this._scheduleReconnect();
      return;
    }
    sock.setNoDelay(true);
    sock.setTimeout(Math.max(600, this.timeoutMs * 2));
    const fail = () => {
      if (settled) return;
      settled = true;
      this.connecting = false;
      this.connected = false;
      try { sock.destroy(); } catch (e) { /* 忽略 */ }
      this._resolveWaiters(false);
      this._scheduleReconnect();
    };
    sock.once('error', fail);
    sock.once('timeout', fail);
    sock.on('close', () => {
      const was = this.socket === sock;
      if (was) { this.socket = null; this.connected = false; }
      if (!settled) { settled = true; this.connecting = false; this._resolveWaiters(false); }
      if (was) this._failAll(new Error('redis connection closed'));
      if (!this.closed) this._scheduleReconnect();
    });
    sock.on('data', (chunk) => this._onData(chunk));
    sock.once('connect', async () => {
      if (settled || this.closed) { try { sock.destroy(); } catch (e) { /* 忽略 */ } return; }
      this.socket = sock;
      this.buffer = Buffer.alloc(0);
      try {
        if (this.password) {
          const args = this.username ? ['AUTH', this.username, this.password] : ['AUTH', this.password];
          await this._raw(args, Math.max(600, this.timeoutMs * 2));
        }
        if (this.db) await this._raw(['SELECT', String(this.db)], Math.max(600, this.timeoutMs * 2));
        if (this.closed) throw new Error('closed');
        settled = true;
        this.connecting = false;
        this.connected = true;
        this.retryDelay = 500;
        this.disabledUntil = 0;
        try { sock.setTimeout(0); } catch (e) { /* 忽略 */ }
        this._resolveWaiters(true);
      } catch (e) {
        fail();
      }
    });
  }

  _raw(args, timeoutMs) {
    return new Promise((resolve, reject) => {
      const sock = this.socket;
      if (!sock || sock.destroyed) { reject(new Error('redis offline')); return; }
      const entry = { resolve, reject, timer: null };
      const ms = Math.max(50, Number(timeoutMs) || this.timeoutMs);
      entry.timer = setTimeout(() => {
        this._failAll(new Error('redis timeout'));
        try { sock.destroy(); } catch (e) { /* 忽略 */ }
      }, ms);
      if (entry.timer.unref) entry.timer.unref();
      this.pending.push(entry);
      try {
        sock.write(encodeCommand(args));
      } catch (e) {
        this._failAll(e);
        try { sock.destroy(); } catch (err) { /* 忽略 */ }
      }
    });
  }

  _onData(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    let offset = 0;
    while (offset < this.buffer.length) {
      let parsed;
      try { parsed = parseResp(this.buffer, offset); } catch (e) { parsed = null; }
      if (!parsed) break;
      offset = parsed.next;
      const pending = this.pending.shift();
      if (!pending) continue;
      if (pending.timer) clearTimeout(pending.timer);
      if (parsed.value instanceof Error) pending.reject(parsed.value);
      else pending.resolve(parsed.value);
    }
    if (offset > 0) this.buffer = this.buffer.slice(offset);
    if (this.buffer.length > 16 * 1024 * 1024) {
      this._failAll(new Error('redis protocol overflow'));
      try { if (this.socket) this.socket.destroy(); } catch (e) { /* 忽略 */ }
    }
  }

  _ensureConnect() {
    if (this.connected) return;
    if (!this.connecting && !this.closed && Date.now() >= this.disabledUntil) this._connect();
  }

  async getJson(key) {
    this._ensureConnect();
    if (!this.connected) return null;
    try {
      const raw = await this._raw(['GET', String(key)], this.timeoutMs);
      if (!raw || typeof raw !== 'string') return null;
      if (raw.startsWith('gz:')) {
        const text = zlib.gunzipSync(Buffer.from(raw.slice(3), 'base64')).toString('utf8');
        return JSON.parse(text);
      }
      return JSON.parse(raw);
    } catch (e) {
      return null;
    }
  }

  async setJson(key, value, ttlSec) {
    this._ensureConnect();
    if (!this.connected) return false;
    let text;
    try { text = JSON.stringify(value); } catch (e) { return false; }
    if (!text) return false;
    let payload = text;
    if (text.length > 2048) {
      try { payload = 'gz:' + zlib.gzipSync(Buffer.from(text, 'utf8'), { level: 5 }).toString('base64'); } catch (e) { payload = text; }
    }
    try {
      await this._raw(['SET', String(key), payload, 'EX', String(Math.max(5, Number(ttlSec) || 60))], Math.max(this.timeoutMs, 900));
      return true;
    } catch (e) {
      return false;
    }
  }

  async del(key) {
    this._ensureConnect();
    if (!this.connected) return false;
    try { await this._raw(['DEL', String(key)], this.timeoutMs); return true; } catch (e) { return false; }
  }

  /** 分布式互斥锁：返回 'ok'（抢到）/ 'busy'（已被其它 worker 占用）/ 'unavailable'（Redis 不可用，调用方自行降级） */
  async setNx(key, value, ttlSec) {
    this._ensureConnect();
    if (!this.connected && this.connecting) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 180);
        this.connectWaiters.push(() => { clearTimeout(timer); resolve(); });
      });
    }
    if (!this.connected) return 'unavailable';
    try {
      const r = await this._raw(['SET', String(key), String(value || '1'), 'NX', 'EX', String(Math.max(5, Number(ttlSec) || 60))], Math.max(this.timeoutMs, 500));
      return r === 'OK' ? 'ok' : 'busy';
    } catch (e) {
      return 'unavailable';
    }
  }

  close() {
    this.closed = true;
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    this._resolveWaiters(false);
    this._failAll(new Error('redis closed'));
    if (this.socket) { try { this.socket.destroy(); } catch (e) { /* 忽略 */ } }
    this.socket = null;
    this.connected = false;
  }
}

let shared = null;
function getSharedCache(redisUrl) {
  const url = String(redisUrl || '').trim();
  if (!url) return null;
  if (!shared || shared.url !== url) {
    if (shared) { try { shared.close(); } catch (e) { /* 忽略 */ } }
    try { shared = new RedisSharedCache(url); } catch (e) { shared = null; }
  }
  return shared;
}

module.exports = { RedisSharedCache, getSharedCache };
