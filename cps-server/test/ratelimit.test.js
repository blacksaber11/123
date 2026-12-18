'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { MemoryRateLimiter, RedisRateLimiter, parseResp, encodeCommand } = require('../src/security/ratelimit');

/* 解析 RESP 数组请求（测试用极简实现） */
function parseCommand(buf, offset = 0) {
  if (offset >= buf.length) return null;
  if (buf[offset] !== 42) return null; // '*'
  const lineEnd = buf.indexOf('\r\n', offset);
  if (lineEnd < 0) return null;
  const count = Number(buf.slice(offset + 1, lineEnd).toString());
  let cur = lineEnd + 2;
  const args = [];
  for (let i = 0; i < count; i += 1) {
    if (cur >= buf.length || buf[cur] !== 36) return null; // '$'
    const le = buf.indexOf('\r\n', cur);
    if (le < 0) return null;
    const len = Number(buf.slice(cur + 1, le).toString());
    if (buf.length < le + 2 + len + 2) return null;
    args.push(buf.slice(le + 2, le + 2 + len).toString());
    cur = le + 2 + len + 2;
  }
  return { args, next: cur };
}

function encodeArray(values) {
  const parts = ['*' + values.length + '\r\n'];
  for (const v of values) {
    if (typeof v === 'number') parts.push(':' + v + '\r\n');
    else parts.push('$' + Buffer.byteLength(String(v)) + '\r\n' + v + '\r\n');
  }
  return parts.join('');
}

function startFakeRedis() {
  const counters = new Map();
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length) {
        const parsed = parseCommand(buf, 0);
        if (!parsed) break;
        buf = buf.slice(parsed.next);
        const cmd = String(parsed.args[0] || '').toUpperCase();
        if (cmd === 'EVAL') {
          const k = parsed.args[3];
          const ms = Number(parsed.args[4] || 60000);
          const cur = (counters.get(k) || 0) + 1;
          counters.set(k, cur);
          socket.write(encodeArray([cur, ms]));
        } else if (cmd === 'DEL') {
          counters.delete(parsed.args[1]);
          socket.write(':1\r\n');
        } else {
          socket.write('+OK\r\n');
        }
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        close: () => new Promise((r) => {
          for (const s of sockets) { try { s.destroy(); } catch {} }
          server.close(() => r());
        })
      });
    });
  });
}

test('限流：内存实现按窗口计数并在到期后重置', async () => {
  const m = new MemoryRateLimiter();
  const a = m.hit('k', 2, 40);
  const b = m.hit('k', 2, 40);
  const c = m.hit('k', 2, 40);
  assert.equal(a.allowed, true);
  assert.equal(b.allowed, true);
  assert.equal(c.allowed, false);
  assert.equal(c.remaining, 0);
  await new Promise(r => setTimeout(r, 60));
  assert.equal(m.hit('k', 2, 40).allowed, true);
  m.close();
});

test('限流：RedisRateLimiter 多实例共享计数，断开后自动降级内存', async () => {
  const redis = await startFakeRedis();
  const url = `redis://127.0.0.1:${redis.port}/0`;
  const l1 = new RedisRateLimiter(url, { timeoutMs: 200 });
  const l2 = new RedisRateLimiter(url, { timeoutMs: 200 });
  try {
    assert.equal(await l1.connect(), true);
    assert.equal(await l2.connect(), true);
    const r1 = await l1.hit('same-key', 2, 60000);
    const r2 = await l2.hit('same-key', 2, 60000);
    const r3 = await l1.hit('same-key', 2, 60000);
    assert.equal(r1.source, 'redis');
    assert.equal(r1.allowed, true);
    assert.equal(r2.allowed, true);
    assert.equal(r3.allowed, false);
    assert.equal(r3.remaining, 0);
    // 不同 key 互不影响
    assert.equal((await l2.hit('other-key', 1, 60000)).allowed, true);
    await l1.reset('same-key');
    assert.equal((await l2.hit('same-key', 2, 60000)).allowed, true);
  } finally {
    await l1.close();
    await l2.close();
    await redis.close();
  }
  // Redis 不可达时立即可用（内存降级）
  const offline = new RedisRateLimiter('redis://127.0.0.1:1/0', { timeoutMs: 80 });
  const t0 = Date.now();
  const off = await offline.hit('off-key', 1, 60000);
  assert.equal(off.allowed, true);
  assert.equal(off.source, 'memory');
  assert.ok(Date.now() - t0 < 500);
  await offline.close();
});

test('RESP 编解码：嵌套数组 / 整数 / 错误与不完整数据', () => {
  const enc = encodeCommand(['EVAL', 'x', '1', 'k']);
  assert.ok(enc.toString().startsWith('*4\r\n'));
  const ok = parseResp(Buffer.from('*2\r\n:3\r\n:5000\r\n'), 0);
  assert.deepEqual(ok.value, [3, 5000]);
  assert.equal(parseResp(Buffer.from('*2\r\n:3'), 0), null);
  const err = parseResp(Buffer.from('-ERR bad\r\n'), 0);
  assert.equal(err.value.redisError, true);
});
