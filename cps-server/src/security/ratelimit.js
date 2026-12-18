'use strict';

/**
 * 限流：默认内存实现（单实例）；配置 REDIS_URL 时使用极简 RESP 客户端做多实例共享限流，
 * Redis 不可用 / 超时自动降级到内存并后台重连，保证主流程可用性优先。
 */
class MemoryRateLimiter {
  constructor() { this.buckets = new Map(); this.timer = null; this.startCleanup(); }
  startCleanup() {
    if (this.timer) return;
    this.timer = setInterval(() => this.cleanup(), 30000);
    if (this.timer.unref) this.timer.unref();
  }
  cleanup() {
    const now = Date.now();
    for (const [k, v] of this.buckets) if (v.resetAt <= now) this.buckets.delete(k);
  }
  hit(key, max, windowMs) {
    const now = Date.now();
    let b = this.buckets.get(key);
    if (!b || b.resetAt <= now) { b = { count: 0, resetAt: now + windowMs }; this.buckets.set(key, b); }
    b.count += 1;
    return { allowed: b.count <= max, remaining: Math.max(0, max - b.count), resetAt: b.resetAt };
  }
  reset(key) { this.buckets.delete(key); }
  close() { if (this.timer) clearInterval(this.timer); this.timer = null; this.buckets.clear(); }
}

/* 原子自增并在首次创建时设置过期时间，返回 { 次数, 剩余毫秒 } */
const RATE_LUA = "local c=redis.call('INCR',KEYS[1]); if c==1 then redis.call('PEXPIRE',KEYS[1],ARGV[2]) end; local t=redis.call('PTTL',KEYS[1]); if t<0 then redis.call('PEXPIRE',KEYS[1],ARGV[2]); t=tonumber(ARGV[2]) end; return {c,t}";

function encodeCommand(args) {
  const parts = ['*' + args.length + '\r\n'];
  for (const a of args) {
    const s = Buffer.isBuffer(a) ? a : Buffer.from(String(a), 'utf8');
    parts.push('$' + s.length + '\r\n', s, '\r\n');
  }
  return Buffer.concat(parts.map(p => (Buffer.isBuffer(p) ? p : Buffer.from(p, 'utf8'))));
}

/* 解析 RESP 响应；数据不完整返回 null（等待后续 chunk） */
function parseResp(buf, offset = 0) {
  if (offset >= buf.length) return null;
  const type = buf[offset];
  const lineEnd = buf.indexOf('\r\n', offset + 1);
  if (lineEnd < 0) return null;
  const line = buf.slice(offset + 1, lineEnd).toString('utf8');
  const next = lineEnd + 2;
  if (type === 43) return { value: line, next }; // +
  if (type === 45) { const e = new Error(line); e.redisError = true; return { value: e, next }; } // -
  if (type === 58) return { value: Number(line), next }; // :
  if (type === 36) { // $
    const len = Number(line);
    if (len < 0) return { value: null, next };
    if (buf.length < next + len + 2) return null;
    return { value: buf.slice(next, next + len).toString('utf8'), next: next + len + 2 };
  }
  if (type === 42) { // *
    const count = Number(line);
    if (count < 0) return { value: null, next };
    const arr = [];
    let cur = next;
    for (let i = 0; i < count; i += 1) {
      const r = parseResp(buf, cur);
      if (!r) return null;
      arr.push(r.value);
      cur = r.next;
    }
    return { value: arr, next: cur };
  }
  return { value: null, next };
}

class RedisRateLimiter {
  constructor(url, opts = {}) {
    const u = new URL(url);
    this.host = u.hostname;
    this.port = Number(u.port || 6379);
    this.password = decodeURIComponent(u.password || '');
    this.username = decodeURIComponent(u.username || '');
    this.db = u.pathname && u.pathname.length > 1 ? Number(u.pathname.slice(1)) || 0 : 0;
    this.timeoutMs = Number(opts.timeoutMs || 300);
    this.prefix = opts.prefix || 'cps:rl:';
    this.fallback = new MemoryRateLimiter();
    this.socket = null;
    this.connected = false;
    this.connecting = false;
    this.closed = false;
    this.buffer = Buffer.alloc(0);
    this.pending = [];
    this.retryTimer = null;
    this.retryDelay = 1000;
    this.connectWaiters = [];
  }
  connect() {
    if (this.connected) return Promise.resolve(true);
    if (this.closed) return Promise.resolve(false);
    return new Promise((resolve) => {
      this.connectWaiters.push(resolve);
      if (!this.connecting) this._connect();
    });
  }
  _resolveWaiters(ok) {
    const list = this.connectWaiters.splice(0);
    for (const fn of list) { try { fn(ok); } catch {} }
  }
  _scheduleReconnect() {
    if (this.closed || this.retryTimer) return;
    const delay = this.retryDelay;
    this.retryDelay = Math.min(15000, Math.round(this.retryDelay * 1.8));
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
    this.connecting = true;
    let settled = false;
    const net = require('node:net');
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
    sock.setTimeout(Math.max(500, this.timeoutMs * 2));
    const fail = () => {
      if (settled) return;
      settled = true;
      this.connecting = false;
      this.connected = false;
      try { sock.destroy(); } catch {}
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
      if (settled || this.closed) { try { sock.destroy(); } catch {} return; }
      this.socket = sock;
      this.buffer = Buffer.alloc(0);
      try {
        if (this.password) {
          const authArgs = this.username ? ['AUTH', this.username, this.password] : ['AUTH', this.password];
          await this._raw(authArgs, Math.max(600, this.timeoutMs * 2));
        }
        if (this.db) await this._raw(['SELECT', String(this.db)], Math.max(600, this.timeoutMs * 2));
        if (this.closed) throw new Error('closed');
        settled = true;
        this.connecting = false;
        this.connected = true;
        this.retryDelay = 1000;
        try { sock.setTimeout(0); } catch {}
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
        // 连接内响应 FIFO，单个超时后必须断开重连，避免后续响应错位
        this._failAll(new Error('redis timeout'));
        try { sock.destroy(); } catch {}
      }, ms);
      if (entry.timer.unref) entry.timer.unref();
      this.pending.push(entry);
      try { sock.write(encodeCommand(args)); } catch (e) {
        this._failAll(e);
        try { sock.destroy(); } catch {}
      }
    });
  }
  _onData(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    let offset = 0;
    while (offset < this.buffer.length) {
      let parsed;
      try { parsed = parseResp(this.buffer, offset); } catch { parsed = null; }
      if (!parsed) break;
      offset = parsed.next;
      const pending = this.pending.shift();
      if (!pending) continue;
      if (pending.timer) clearTimeout(pending.timer);
      if (parsed.value instanceof Error) pending.reject(parsed.value);
      else pending.resolve(parsed.value);
    }
    if (offset > 0) this.buffer = this.buffer.slice(offset);
    if (this.buffer.length > 64 * 1024) {
      // 异常响应堆积保护：断开重连
      this._failAll(new Error('redis protocol overflow'));
      try { if (this.socket) this.socket.destroy(); } catch {}
    }
  }
  async hit(key, max, windowMs) {
    if (this.connected) {
      try {
        const res = await this._raw(['EVAL', RATE_LUA, '1', this.prefix + key, String(windowMs)], this.timeoutMs);
        if (Array.isArray(res) && res.length >= 2) {
          const count = Number(res[0]) || 0;
          const ttl = Math.max(0, Number(res[1]) || 0);
          return { allowed: count <= max, remaining: Math.max(0, max - count), resetAt: Date.now() + ttl, source: 'redis' };
        }
      } catch (e) {
        // 降级内存，后台指数退避重连
        this._scheduleReconnect();
      }
    } else if (!this.closed && !this.connecting) {
      this._connect();
    }
    const r = this.fallback.hit(key, max, windowMs);
    return { ...r, source: 'memory' };
  }
  async reset(key) {
    if (this.connected) {
      try { await this._raw(['DEL', this.prefix + key], this.timeoutMs); } catch (e) { /* 忽略 */ }
    }
    this.fallback.reset(key);
  }
  async close() {
    this.closed = true;
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    this._resolveWaiters(false);
    this._failAll(new Error('redis closed'));
    if (this.socket) { try { this.socket.destroy(); } catch {} }
    this.socket = null;
    this.connected = false;
    this.fallback.close();
  }
}

function createRateLimiter(env) {
  if (env && env.REDIS_URL) return new RedisRateLimiter(env.REDIS_URL);
  return new MemoryRateLimiter();
}

module.exports = { MemoryRateLimiter, RedisRateLimiter, createRateLimiter, parseResp, encodeCommand };
