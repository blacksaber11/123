'use strict';

const http = require('node:http');
const fs = require('node:fs');
const zlib = require('node:zlib');
const { buildConfig } = require('./env');
const { createStore } = require('./store');
const { createRateLimiter, MemoryRateLimiter } = require('./security/ratelimit');
const { Semaphore } = require('./http/semaphore');
const { sha256Hex, hmacHex, timingSafeEqualStr, randomToken } = require('./security/crypto');
const { hasPerm } = require('./http/permissions');
const { Router } = require('./http/router');
const { registerUserRoutes } = require('./routes/user');
const { registerAdminRoutes } = require('./routes/admin');
const { registerPartnerRoutes } = require('./routes/partner');
const { registerWebhookRoutes } = require('./routes/webhooks');
const auth = require('./services/auth');
const { ensureDefaults } = require('./services/seed');
const { TtlCache } = require('./cache');
const { AppError, safeJsonParse, clientIp, newId } = require('./util');

const COOKIE_USER = 'cps_sid';
const COOKIE_ADMIN = 'cps_admin_sid';
const COOKIE_PARTNER = 'cps_partner_sid';

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie;
  if (!raw) return out;
  for (const part of String(raw).split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
  }
  return out;
}

function readRawBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new AppError(413, 'BODY_TOO_LARGE', '请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => reject(new AppError(400, 'BODY_READ_FAILED', '读取请求体失败')));
  });
}

function setSecurityHeaders(res, cfg) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  if (cfg.isProd || cfg.cookieSecure) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
}

function sendJson(res, status, body, extraHeaders = {}) {
  const text = JSON.stringify(body);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Pragma': 'no-cache',
    ...extraHeaders
  };
  // 目录同步等大 JSON（~4MB）压缩后约 500KB，弱网首屏与增量刷新提速数倍；客户端不声明 gzip 时保持明文
  if (!headers['Content-Encoding'] && res._acceptGzip && typeof text === 'string' && text.length >= 2048) {
    try {
      const gz = zlib.gzipSync(text, { level: 5 });
      headers['Content-Encoding'] = 'gzip';
      headers.Vary = headers.Vary ? `${headers.Vary}, Accept-Encoding` : 'Accept-Encoding';
      res.writeHead(status, headers);
      res.end(gz);
      return;
    } catch (e) { /* 压缩失败时按明文返回 */ }
  }
  res.writeHead(status, headers);
  res.end(text);
}

function cookieHeader(name, value, maxAgeSec, cfg) {
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${cfg.cookieSecure ? '; Secure' : ''}`;
}
function clearCookieHeader(name, cfg) {
  return `${name}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${cfg.cookieSecure ? '; Secure' : ''}`;
}

async function createApp(overrides = {}) {
  const config = buildConfig(overrides);
  const store = await createStore(config);
  await ensureDefaults({ store, config }, { demo: !config.isProd && (overrides.__demo === true || process.env.SEED_DEMO === 'true' || config.nodeEnv === 'test') });
  if (config.isProd) {
    const admins = await store.list('admin_users');
    if (admins.length === 0) {
      await store.close();
      throw new Error('生产环境尚无管理员账号：请先执行 npm run seed（并设置强 SEED_ADMIN_PASSWORD）后再启动服务');
    }
  }
  const limiter = createRateLimiter({ REDIS_URL: config.redisUrl });
  if (limiter.connect) {
    try {
      // Redis 不可用时快速降级为内存限流，不阻塞启动
      await Promise.race([limiter.connect(), new Promise(r => { const t = setTimeout(() => r(false), 1200); if (t.unref) t.unref(); })]);
    } catch (e) { /* 自动降级 */ }
  }
  const cache = new TtlCache({ maxEntries: Number(process.env.CACHE_MAX_ENTRIES || 5000) });
  const ctx = { config, store, limiter, cache, webhookGate: new Semaphore(config.limits.webhookConcurrency, config.limits.webhookMaxQueue), now: () => Date.now() };
  const router = new Router();

  /* 基础探针 */
  router.get('/healthz', { auth: 'none', signed: false, skipRate: true }, async () => ({ ok: true, status: 'alive', time: Date.now() }));
  router.get('/readyz', { auth: 'none', signed: false, skipRate: true }, async () => {
    const ping = await store.ping();
    let diskOk = true; let disk = null;
    try {
      if (typeof fs.statfsSync === 'function') {
        const st = fs.statfsSync(config.dbDriver === 'file' ? config.dataDir : config.rootDir);
        const freeBytes = Number(st.bavail) * Number(st.bsize);
        disk = { freeBytes };
        diskOk = freeBytes > 50 * 1024 * 1024;
      }
    } catch {}
    const ok = ping.ok !== false && diskOk;
    return { __status: ok ? 200 : 503, ok, store: ping, disk, time: Date.now() };
  });

  registerUserRoutes(router);
  registerAdminRoutes(router);
  registerPartnerRoutes(router);
  registerWebhookRoutes(router);

  async function handleRequest(req, res) {
    const startTs = Date.now();
    const requestId = newId('req');
    res._acceptGzip = /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));
    res.setHeader('X-Request-Id', requestId);
    setSecurityHeaders(res, config);
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    const method = req.method.toUpperCase();
    const ip = clientIp(req);
    const origin = req.headers.origin;
    const devLoopbackOrigin = !config.isProd && !!origin && /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin);
    const originAllowed = !origin || config.corsOrigins.includes(origin) || origin === `http://${req.headers.host}` || origin === `https://${req.headers.host}` || (!config.isProd && origin === 'null') || devLoopbackOrigin;
    if (origin && originAllowed && origin !== 'null') {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Csrf-Token, X-Timestamp, X-Nonce, X-Signature, X-Request-Id');
      res.setHeader('Access-Control-Max-Age', '300');
    }
    if (method === 'OPTIONS') {
      res.writeHead(originAllowed ? 204 : 403);
      res.end();
      return;
    }
    const matched = router.match(method, pathname);
    if (!matched) {
      sendJson(res, 404, { ok: false, code: 'NOT_FOUND', message: '接口不存在', requestId });
      return;
    }
    const { route, params } = matched;
    const opts = route.opts;
    const meta = { ip, requestId, userAgent: req.headers['user-agent'] || '', method, path: pathname };
    try {
      // CSRF：跨站 Origin 拒绝携带 Cookie 的写请求
      if (!originAllowed && method !== 'GET' && method !== 'HEAD') {
        throw new AppError(403, 'ORIGIN_NOT_ALLOWED', '请求来源不在白名单');
      }
      if (!opts.skipRate) {
        const lim = config.limits;
        let r;
        if (opts.rate === 'login') r = await limiter.hit(`login:${ip}`, lim.loginPerMin, 60000);
        else if (opts.rate === 'webhook') r = await limiter.hit(`webhook:${params.channel || 'unknown'}:${ip}`, lim.webhookPerMin, 60000);
        else if (method !== 'GET' && method !== 'HEAD') r = await limiter.hit(`write:${ip}`, lim.ipWritePerMin, 60000);
        else r = await limiter.hit(`global:${ip}`, lim.globalPerMin, 60000);
        if (!r.allowed) {
          const retry = Math.max(1, Math.ceil((r.resetAt - Date.now()) / 1000));
          const err = new AppError(429, 'RATE_LIMITED', '请求过于频繁，请稍后再试');
          err.retryAfter = retry;
          throw err;
        }
      }
      // 读取请求体
      let rawBody = '';
      let body = {};
      if (method !== 'GET' && method !== 'HEAD') {
        rawBody = await readRawBody(req, config.limits.bodyBytes);
        if (rawBody) {
          const ct = String(req.headers['content-type'] || '').toLowerCase();
          if (!opts.webhook && ct && !ct.includes('application/json')) {
            // 仍尝试 JSON 解析但拒绝明显非 JSON 内容类型
            if (!ct.includes('text/plain')) throw new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', '请使用 application/json');
          }
          const parsed = safeJsonParse(rawBody, null);
          if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new AppError(400, 'INVALID_JSON', '请求体必须为 JSON 对象');
          body = parsed;
        } else {
          body = {};
        }
      }
      const cookies = parseCookies(req);
      const bearer = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ''));
      const bearerToken = bearer ? bearer[1] : '';
      // admin 允许 httpOnly Cookie 或 Authorization: Bearer；分别按会话集合校验，互不干扰
      const adminToken = cookies[COOKIE_ADMIN] || bearerToken;
      const adminFound = adminToken ? await auth.verifySession(ctx, adminToken, 'admin_sessions', 'adminId', 'admin_users') : null;
      const partnerToken = cookies[COOKIE_PARTNER] || bearerToken;
      const partnerFound = partnerToken ? await auth.verifySession(ctx, partnerToken, 'admin_sessions', 'adminId', 'admin_users') : null;
      const userToken = cookies[COOKIE_USER] || bearerToken;
      const userFound = userToken ? await auth.verifySession(ctx, userToken, 'user_sessions', 'userId', 'users') : null;
      let user = null; let admin = null; let partner = null; let session = null;
      if (opts.auth === 'admin') {
        if (!adminFound) throw new AppError(401, 'ADMIN_UNAUTHORIZED', '请先登录运营中台');
        admin = adminFound.owner; session = adminFound.session;
        if (admin.accountType === 'partner') throw new AppError(403, 'FORBIDDEN', '合作伙伴账号无权访问平台管理端');
        if (admin.mustChangePassword && !opts.allowMustChange) throw new AppError(403, 'MUST_CHANGE_PASSWORD', '首次登录请先修改初始密码');
        if (opts.perm && !hasPerm(admin.role, opts.perm)) throw new AppError(403, 'FORBIDDEN', '当前角色无权限执行该操作');
      } else if (opts.auth === 'partner') {
        if (!partnerFound) throw new AppError(401, 'PARTNER_UNAUTHORIZED', '请先登录合作伙伴管理端');
        partner = partnerFound.owner; session = partnerFound.session;
        if (partner.accountType !== 'partner') throw new AppError(403, 'FORBIDDEN', '仅合作伙伴账号可访问');
        if (partner.partnerRole === 'leader' || partner.ownerType === 'leader') throw new AppError(403, 'PARTNER_DEPRECATED', '团长管理端已下线，请在用户端推客中心查看团队、团员与佣金记录');
        if (partner.status !== 'active') throw new AppError(403, 'PARTNER_DISABLED', '账号已停用');
        if (partner.expireAt && Number(partner.expireAt) > 0 && Number(partner.expireAt) <= Date.now()) throw new AppError(403, 'PARTNER_EXPIRED', '授权已到期，请续费后继续使用');
        if (partner.mustChangePassword && !opts.allowMustChange) throw new AppError(403, 'MUST_CHANGE_PASSWORD', '首次登录请先修改初始密码');
        admin = partner;
        if (opts.perm && !hasPerm(partner.role, opts.perm)) throw new AppError(403, 'FORBIDDEN', '当前角色无权限执行该操作');
      } else if (opts.auth === 'user') {
        if (!userFound) throw new AppError(401, 'UNAUTHORIZED', '请先登录');
        user = userFound.owner; session = userFound.session;
      } else if (opts.auth === 'user_optional') {
        if (userFound) { user = userFound.owner; session = userFound.session; }
      }
      // 登录态维度的限流（避免 NAT 共享出口 IP 误伤，同时防止单账号脚本刷资金/下单接口）
      if (session && !opts.skipRate) {
        const lim = config.limits;
        const subject = admin ? `admin:${admin.id}` : `user:${user ? user.id : (session.userId || session.adminId || session.id)}`;
        const isWrite = method !== 'GET' && method !== 'HEAD';
        const hitUser = async (key, max) => {
          const rr = await limiter.hit(key, max, 60000);
          if (!rr.allowed) {
            const retry = Math.max(1, Math.ceil((rr.resetAt - Date.now()) / 1000));
            const err = new AppError(429, 'RATE_LIMITED', '操作过于频繁，请稍后再试');
            err.retryAfter = retry;
            throw err;
          }
        };
        if (isWrite) await hitUser(`u:${subject}:write`, admin ? lim.adminWritePerMin : lim.userWritePerMin);
        else await hitUser(`u:${subject}:read`, lim.userReadPerMin);
        if (opts.finRate && lim[opts.finRate]) await hitUser(`u:${subject}:fin:${opts.finRate}`, lim[opts.finRate]);
      }
      // 写接口签名防重放
      if (opts.signed === true) {
        if (!session) throw new AppError(401, 'UNAUTHORIZED', '写请求需要有效会话');
        if (config.requireSignedWrites) {
          await verifySignedWrite({ req, res, method, pathname, rawBody, session, store, config });
        }
      }
      const setCookie = (name, value, maxAgeSec) => {
        const existing = res.getHeader('Set-Cookie');
        const h = cookieHeader(name, value, maxAgeSec, config);
        res.setHeader('Set-Cookie', existing ? [].concat(existing, h) : h);
      };
      const clearCookie = (name) => {
        const existing = res.getHeader('Set-Cookie');
        const h = clearCookieHeader(name, config);
        res.setHeader('Set-Cookie', existing ? [].concat(existing, h) : h);
      };
      const h = {
        ctx, req, res, params, query: Object.fromEntries(url.searchParams.entries()), body, rawBody, meta, user, admin, partner, session,
        userToken, adminToken, partnerToken, setCookie, clearCookie,
        getToken: (kind) => (kind === 'admin' ? adminToken : kind === 'partner' ? partnerToken : userToken)
      };
      const result = await route.handler(h);
      if (res.writableEnded) return;
      if (result && result.__raw) {
        const headers = { 'Cache-Control': 'no-store', ...(result.headers || {}) };
        res.writeHead(result.status || 200, { 'Content-Type': result.contentType || 'text/plain; charset=utf-8', ...headers });
        res.end(result.body);
      } else if (result && result.__status) {
        const { __status, ...rest } = result;
        sendJson(res, __status, rest);
      } else {
        sendJson(res, 200, result === undefined ? { ok: true } : result);
      }
    } catch (err) {
      const status = err.status || 500;
      const code = err.code || (status === 500 ? 'INTERNAL_ERROR' : 'ERROR');
      const message = status >= 500 && config.isProd ? '服务暂时不可用，请稍后再试' : (err.message || '服务异常');
      if (status >= 500) {
        console.error(JSON.stringify({ level: 'error', requestId, method, path: pathname, code, message: err.message, stack: config.isProd ? undefined : err.stack }));
      }
      if (!res.headersSent) {
        const headers = {};
        if (err.retryAfter) headers['Retry-After'] = String(err.retryAfter);
        sendJson(res, status, { ok: false, code, message, ...(err.details ? { details: err.details } : {}), requestId }, headers);
      } else {
        try { res.end(); } catch {}
      }
    } finally {
      if (process.env.HTTP_LOG !== '0') {
        const ms = Date.now() - startTs;
        if (pathname !== '/healthz' && pathname !== '/readyz') {
          console.log(JSON.stringify({ level: 'info', requestId, method, path: pathname, status: res.statusCode, ms }));
        }
      }
    }
  }

  async function verifySignedWrite({ req, method, pathname, rawBody, session, store, config }) {
    const headers = req.headers;
    const csrf = String(headers['x-csrf-token'] || '');
    if (!csrf || !timingSafeEqualStr(csrf, session.csrfSecret)) throw new AppError(401, 'CSRF_INVALID', '缺少或无效的会话校验令牌');
    const ts = Number(headers['x-timestamp']);
    const nonce = String(headers['x-nonce'] || '');
    const sig = String(headers['x-signature'] || '').toLowerCase();
    if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > config.session.signWindowMs) throw new AppError(401, 'SIGN_TIMESTAMP_INVALID', '请求时间戳无效或已过期');
    if (!nonce || nonce.length < 8 || nonce.length > 128) throw new AppError(401, 'SIGN_NONCE_INVALID', '缺少有效的请求随机数');
    if (!/^[a-f0-9]{64}$/.test(sig)) throw new AppError(401, 'SIGN_MISSING', '缺少写请求签名');
    const bodyHash = sha256Hex(rawBody || '');
    const msg = `${method}\n${pathname}\n${ts}\n${nonce}\n${bodyHash}`;
    const expect = hmacHex(session.csrfSecret, msg);
    if (!timingSafeEqualStr(sig, expect)) throw new AppError(401, 'SIGN_INVALID', '写请求签名校验失败');
    // nonce 防重放（同一会话内一次性）
    const nonceId = `${session.id}:${nonce}`;
    try {
      await store.insert('nonces', nonceId, { sessionId: session.id, nonce, expiresAt: Date.now() + config.session.signWindowMs * 2, createdAt: Date.now() });
    } catch (e) {
      if (e.code === 'CONFLICT') throw new AppError(409, 'NONCE_REPLAY', '重复请求（nonce 已使用）');
      throw e;
    }
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((e) => {
      console.error('unhandled request error', e && e.message);
      if (!res.headersSent) sendJson(res, 500, { ok: false, code: 'INTERNAL_ERROR', message: '服务异常' });
      else { try { res.end(); } catch {} }
    });
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 35000;
  // 略大于常见 Nginx upstream keepalive_timeout，避免复用连接竞态导致偶发 502
  server.keepAliveTimeout = 65000;

  const app = {
    config, store, ctx, server, router,
    async listen(port = config.port, host = config.host) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          const addr = server.address();
          resolve({ port: addr.port, host: addr.address, url: `http://${addr.address}:${addr.port}` });
        });
      });
    },
    async close() {
      await new Promise((resolve) => {
        let done = false;
        const finish = () => { if (done) return; done = true; if (timer) clearTimeout(timer); resolve(); };
        let timer = null;
        try {
          server.close(finish);
          if (server.closeIdleConnections) server.closeIdleConnections();
          timer = setTimeout(() => { try { if (server.closeAllConnections) server.closeAllConnections(); } catch {} finish(); }, 4000);
          if (timer.unref) timer.unref();
        } catch { finish(); }
      });
      try { await limiter.close(); } catch {}
      await store.close();
    }
  };
  return app;
}

module.exports = { createApp, parseCookies };
