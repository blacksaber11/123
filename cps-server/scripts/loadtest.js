'use strict';

/**
 * 轻量压测脚本（零额外依赖）：
 *   SCENARIO=read|write|mixed  BASE_URL=http://127.0.0.1:3100  或 BASE_URLS=http://127.0.0.1:3101,http://127.0.0.1:3102
 *   CONCURRENCY=200 DURATION_SEC=10 node scripts/loadtest.js
 * read: GET /api/home、/api/products、/api/products/p1、/api/search?q=抽纸（走缓存/索引）
 * write: 登录后对 /api/click 发起带签名写请求（校验 nonce、HMAC、事务与索引）
 * mixed: read + write 交替
 */
const http = require('node:http');
const https = require('node:https');
const { URL } = require('node:url');
const crypto = require('node:crypto');
const { buildSignHeaders } = require('../src/http/signing');

const SCENARIO = process.env.SCENARIO || 'read';
const CONCURRENCY = Math.max(1, Number(process.env.CONCURRENCY || 100));
const DURATION_SEC = Math.max(1, Number(process.env.DURATION_SEC || 10));
const BASES = (process.env.BASE_URLS || process.env.BASE_URL || 'http://127.0.0.1:3100').split(',').map(s => s.trim()).filter(Boolean);

function agentFor(base) {
  const isHttps = base.startsWith('https:');
  const Mod = isHttps ? https : http;
  return new Mod.Agent({ keepAlive: true, maxSockets: CONCURRENCY * 2, maxFreeSockets: CONCURRENCY });
}
const agents = Object.fromEntries(BASES.map(b => [b, agentFor(b)]));

function rawRequest(base, method, path, headers = {}, body = '') {
  return new Promise((resolve, reject) => {
    const u = new URL(base + path);
    const Mod = u.protocol === 'https:' ? https : http;
    const req = Mod.request({
      protocol: u.protocol, hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search, method, headers, agent: agents[base], timeout: 10000
    }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers }));
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function loginWriteUser() {
  const base = BASES[0];
  return new Promise((resolve, reject) => {
    const u = new URL(base + '/api/auth/wx-login');
    const raw2 = JSON.stringify({ code: 'loadtest_' + crypto.randomBytes(4).toString('hex'), agreed: true, nickname: '压测用户' });
    const Mod = u.protocol === 'https:' ? https : http;
    const req = Mod.request({ hostname: u.hostname, port: u.port || 3100, path: '/api/auth/wx-login', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw2) } }, (res) => {
      let buf = '';
      res.on('data', c => { buf += c; });
      res.on('end', () => {
        try {
          const data = JSON.parse(buf);
          if (!data.token || !data.csrfToken) return reject(new Error('login response missing token/csrf'));
          resolve({ token: data.token, csrfToken: data.csrfToken });
        } catch (e) { reject(new Error('login parse failed: ' + e.message)); }
      });
    });
    req.on('error', reject); req.write(raw2); req.end();
  });
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

async function main() {
  let auth = null;
  if (SCENARIO === 'write' || SCENARIO === 'mixed') auth = await loginWriteUser();
  const readPaths = ['/api/home', '/api/products?scene=ec', '/api/products/p1', '/api/search?q=' + encodeURIComponent('抽纸')];
  const stats = { total: 0, ok: 0, errors: 0, statuses: {}, latencies: [] };
  const deadline = Date.now() + DURATION_SEC * 1000;
  let seq = 0;

  async function worker(id) {
    let i = id;
    while (Date.now() < deadline) {
      const start = process.hrtime.bigint();
      const base = BASES[seq++ % BASES.length];
      const mode = SCENARIO === 'mixed' ? (seq % 2 === 0 ? 'read' : 'write') : SCENARIO;
      try {
        let res;
        if (mode === 'write') {
          const body = JSON.stringify({ productId: 'p1' });
          const path = '/api/click';
          const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), Authorization: `Bearer ${auth.token}`, ...buildSignHeaders(auth.csrfToken, 'POST', path, body) };
          res = await rawRequest(base, 'POST', path, headers, body);
        } else {
          const path = readPaths[i++ % readPaths.length];
          res = await rawRequest(base, 'GET', path);
        }
        const key = String(res.status);
        stats.statuses[key] = (stats.statuses[key] || 0) + 1;
        if (res.status >= 200 && res.status < 300) stats.ok += 1; else stats.errors += 1;
      } catch (e) {
        stats.errors += 1;
        stats.statuses.ERR = (stats.statuses.ERR || 0) + 1;
      }
      const ms = Number(process.hrtime.bigint() - start) / 1e6;
      stats.total += 1;
      stats.latencies.push(ms);
    }
  }

  const t0 = Date.now();
  await Promise.all(Array.from({ length: CONCURRENCY }, (_, i) => worker(i)));
  const elapsed = (Date.now() - t0) / 1000;
  const sorted = stats.latencies.slice().sort((a, b) => a - b);
  const avg = sorted.reduce((s, x) => s + x, 0) / Math.max(1, sorted.length);
  const result = {
    scenario: SCENARIO, bases: BASES.length, concurrency: CONCURRENCY, durationSec: Number(elapsed.toFixed(2)),
    total: stats.total, ok: stats.ok, errors: stats.errors,
    qps: Number((stats.total / elapsed).toFixed(1)),
    latencyMs: {
      avg: Number(avg.toFixed(2)),
      p50: Number(percentile(sorted, 50).toFixed(2)),
      p95: Number(percentile(sorted, 95).toFixed(2)),
      p99: Number(percentile(sorted, 99).toFixed(2)),
      max: Number((sorted[sorted.length - 1] || 0).toFixed(2))
    },
    statuses: stats.statuses
  };
  console.log(JSON.stringify(result, null, 2));
  if (stats.errors > 0 && stats.errors / Math.max(1, stats.total) > 0.01) process.exitCode = 2;
}

main().catch((e) => { console.error('loadtest failed:', e.message); process.exit(1); });
