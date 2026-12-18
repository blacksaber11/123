'use strict';

const { AppError } = require('../util');

/**
 * 有界并发闸门（用于 CPS 回调削峰）：
 * - 同时最多处理 maxConcurrent 个回调，其余进入有界等待队列
 * - 队列满或等待超时返回 503，由联盟渠道按重试策略重发，避免瞬时海量回调打垮数据库
 * - 单实例生效；多实例部署时在每个实例上分别限流，结合 MySQL 行锁与幂等键保证全局正确
 */
class Semaphore {
  constructor(maxConcurrent = 24, maxQueue = 2000) {
    this.max = Math.max(1, Number(maxConcurrent) || 24);
    this.maxQueue = Math.max(0, Number(maxQueue) || 0);
    this.active = 0;
    this.queue = [];
  }

  acquire(timeoutMs = 15000) {
    if (this.active < this.max) {
      this.active += 1;
      return Promise.resolve();
    }
    if (this.queue.length >= this.maxQueue) {
      const err = new AppError(503, 'OVERLOADED', '系统繁忙，请稍后重试');
      err.retryAfter = 1;
      return Promise.reject(err);
    }
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, timer: null };
      entry.timer = setTimeout(() => {
        const idx = this.queue.indexOf(entry);
        if (idx >= 0) this.queue.splice(idx, 1);
        const err = new AppError(503, 'OVERLOADED', '系统繁忙，请稍后重试');
        err.retryAfter = 1;
        reject(err);
      }, Math.max(1000, Number(timeoutMs) || 15000));
      this.queue.push(entry);
    });
  }

  release() {
    this.active = Math.max(0, this.active - 1);
    if (this.queue.length > 0) {
      const entry = this.queue.shift();
      if (entry.timer) clearTimeout(entry.timer);
      this.active += 1;
      entry.resolve();
    }
  }

  async run(fn, timeoutMs = 15000) {
    await this.acquire(timeoutMs);
    try { return await fn(); } finally { this.release(); }
  }

  stats() { return { active: this.active, queued: this.queue.length, max: this.max }; }
}

module.exports = { Semaphore };
