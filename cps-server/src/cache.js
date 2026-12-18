'use strict';

/**
 * 进程内 TTL + LRU 缓存（用于商品/渠道等高读低写数据，降低数据库压力）。
 * 提供 single-flight 防缓存击穿；写操作通过 invalidatePrefix 失效。
 * 多实例部署时各实例缓存短 TTL（秒级）可接受；强一致配置（分润配置）不走缓存。
 */
class TtlCache {
  constructor(opts = {}) {
    this.maxEntries = Math.max(100, Number(opts.maxEntries) || 5000);
    this.map = new Map();
    this.inflight = new Map();
    this.hits = 0;
    this.misses = 0;
  }
  get(key) {
    const entry = this.map.get(key);
    if (!entry) { this.misses += 1; return undefined; }
    if (entry.expiresAt <= Date.now()) { this.map.delete(key); this.misses += 1; return undefined; }
    // LRU：命中后移动到队尾
    this.map.delete(key);
    this.map.set(key, entry);
    this.hits += 1;
    return entry.value;
  }
  set(key, value, ttlMs) {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, { value, expiresAt: Date.now() + ttlMs });
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
    }
    return value;
  }
  async getOrSet(key, ttlMs, fn) {
    const cached = this.get(key);
    if (cached !== undefined) return cached;
    if (this.inflight.has(key)) return this.inflight.get(key);
    const p = Promise.resolve().then(fn).then((value) => {
      // TTL 增加 ±15% 抖动，避免大量缓存同时过期造成雪崩
      const jittered = Math.max(200, Math.round(ttlMs * (0.85 + Math.random() * 0.3)));
      this.set(key, value, jittered);
      return value;
    }).finally(() => { this.inflight.delete(key); });
    this.inflight.set(key, p);
    return p;
  }
  invalidate(key) { this.map.delete(key); }
  invalidatePrefix(prefix) {
    for (const key of Array.from(this.map.keys())) {
      if (key.startsWith(prefix)) this.map.delete(key);
    }
  }
  stats() { return { size: this.map.size, hits: this.hits, misses: this.misses }; }
  clear() { this.map.clear(); }
}

module.exports = { TtlCache };
