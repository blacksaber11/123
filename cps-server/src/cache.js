'use strict';

/**
 * 进程内 TTL + LRU 缓存（用于商品/渠道等高读低写数据，降低数据库压力）。
 * 提供 single-flight 防缓存击穿；可选 stale-while-revalidate（过期后先返回旧值并后台刷新）。
 * 多实例部署时各实例缓存短 TTL（秒级）可接受；强一致配置（分润配置）不走缓存。
 */
// 返回值带此标记时跳过写入缓存（如查询硬超时返回的降级结果，避免把 0 结果缓存 60 秒）
const NO_CACHE = Symbol('noCache');

class TtlCache {
  constructor(opts = {}) {
    this.maxEntries = Math.max(1, Number(opts.maxEntries) || 5000);
    this.map = new Map();
    this.inflight = new Map();
    this.hits = 0;
    this.misses = 0;
  }
  get(key) {
    const entry = this.map.get(key);
    if (!entry) { this.misses += 1; return undefined; }
    const now = Date.now();
    if (entry.expiresAt <= now) {
      // 仍处于 stale 窗口时保留条目，供 getOrSet 的 SWR 使用；完全过期才删除
      if (!(entry.staleUntil && entry.staleUntil > now)) this.map.delete(key);
      this.misses += 1;
      return undefined;
    }
    // LRU：命中后移动到队尾
    this.map.delete(key);
    this.map.set(key, entry);
    this.hits += 1;
    return entry.value;
  }
  set(key, value, ttlMs, staleMs = 0) {
    if (this.map.has(key)) this.map.delete(key);
    const now = Date.now();
    const expiresAt = now + ttlMs;
    this.map.set(key, { value, expiresAt, staleUntil: expiresAt + Math.max(0, Number(staleMs) || 0), storedAt: now });
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
    }
    return value;
  }
  _peekStale(key) {
    const entry = this.map.get(key);
    if (!entry) return null;
    const now = Date.now();
    if (entry.expiresAt > now) return { entry, fresh: true };
    if (entry.staleUntil && entry.staleUntil > now) return { entry, fresh: false };
    this.map.delete(key);
    return null;
  }
  _refresh(key, ttlMs, fn, staleMs, storedAt) {
    if (this.inflight.has(key)) return this.inflight.get(key);
    const p = Promise.resolve().then(fn).then((value) => {
      // 超时降级等临时结果不写入缓存，下一次请求立即重试
      if (value && value[NO_CACHE]) return value;
      // TTL 增加 ±15% 抖动，避免大量缓存同时过期造成雪崩
      const jittered = Math.max(200, Math.round(ttlMs * (0.85 + Math.random() * 0.3)));
      this.set(key, value, jittered, staleMs);
      return value;
    }).finally(() => { this.inflight.delete(key); });
    this.inflight.set(key, p);
    // 后台刷新失败时保留 stale 数据，下一轮再试
    if (storedAt !== undefined) p.catch(() => {});
    return p;
  }
  /**
   * @param {number} ttlMs 新鲜有效期
   * @param {Function} fn 生成值
   * @param {{staleMs?: number, background?: boolean}} [opts]
   *   staleMs：过期后仍可返回旧值的窗口；background=true 时后台刷新不阻塞当前请求
   */
  async getOrSet(key, ttlMs, fn, opts = {}) {
    const staleMs = Math.max(0, Number(opts.staleMs) || 0);
    const peek = this._peekStale(key);
    if (peek) {
      if (peek.fresh) {
        this.map.delete(key);
        this.map.set(key, peek.entry);
        this.hits += 1;
        return peek.entry.value;
      }
      // 过期但在 stale 窗口内：返回旧值并后台刷新（single-flight）
      const refresher = this._refresh(key, ttlMs, fn, staleMs, peek.entry.storedAt);
      if (opts.background !== false) refresher.catch(() => {});
      this.hits += 1;
      return peek.entry.value;
    }
    this.misses += 1;
    return this._refresh(key, ttlMs, fn, staleMs);
  }
  async getOrSetStale(key, ttlMs, fn, staleMs = 0) {
    return this.getOrSet(key, ttlMs, fn, { staleMs, background: true });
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

module.exports = { TtlCache, NO_CACHE };
