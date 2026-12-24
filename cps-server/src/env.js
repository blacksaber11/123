'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function loadEnvFile(file) {
  if (!file || !fs.existsSync(file)) return;
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const text = line.trim();
    if (!text || text.startsWith('#')) continue;
    const idx = text.indexOf('=');
    if (idx <= 0) continue;
    const key = text.slice(0, idx).trim();
    let value = text.slice(idx + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

function bool(v, fallback) {
  if (v === undefined || v === null || v === '') return fallback;
  return /^(1|true|yes|on)$/i.test(String(v));
}

function readPem(env, valueKey, pathKey) {
  const inline = String(env[valueKey] || '').trim();
  if (inline) return inline.replace(/\\n/g, '\n');
  const p = String(env[pathKey] || '').trim();
  if (!p) return '';
  try { return fs.readFileSync(p, 'utf8'); } catch { return ''; }
}

function parseJsonArray(text) {
  const raw = String(text || '').trim();
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

function buildConfig(overrides = {}) {
  const env = { ...process.env, ...overrides };
  const nodeEnv = env.NODE_ENV || 'development';
  const isProd = nodeEnv === 'production';
  const rootDir = path.resolve(__dirname, '..');
  const dataDir = path.resolve(rootDir, env.DATA_DIR || './var/data');
  const appSecret = env.APP_SECRET || '';
  if (isProd && appSecret.length < 32) {
    throw new Error('APP_SECRET 必须设置为至少 32 字节的随机字符串');
  }
  if (isProd && /change-me/i.test(appSecret)) {
    throw new Error('APP_SECRET 仍为示例值，禁止用于生产环境');
  }
  let fieldKey = null;
  if (env.FIELD_ENCRYPTION_KEY) {
    const buf = Buffer.from(env.FIELD_ENCRYPTION_KEY, 'base64');
    if (buf.length !== 32) throw new Error('FIELD_ENCRYPTION_KEY 必须为 base64 编码的 32 字节密钥');
    fieldKey = buf;
  } else if (isProd) {
    throw new Error('生产环境必须设置 FIELD_ENCRYPTION_KEY');
  } else {
    fieldKey = crypto.scryptSync(appSecret || 'dev-only-secret', 'cps-field-salt', 32);
  }
  if (isProd && !env.WEBHOOK_SIGNING_SECRET) {
    throw new Error('生产环境必须设置 WEBHOOK_SIGNING_SECRET');
  }
  if (isProd && String(env.WEBHOOK_SIGNING_SECRET || '').length < 16) {
    throw new Error('生产环境 WEBHOOK_SIGNING_SECRET 长度必须不少于 16 位');
  }
  if (isProd && /change-me/i.test(String(env.WEBHOOK_SIGNING_SECRET || ''))) {
    throw new Error('WEBHOOK_SIGNING_SECRET 仍为示例值，禁止用于生产环境');
  }
  const dbDriver = (env.DB_DRIVER || 'file').toLowerCase();
  if (isProd && dbDriver === 'file' && !bool(env.ALLOW_FILE_DB_IN_PROD, false)) {
    throw new Error('生产环境必须使用 MySQL（DB_DRIVER=mysql）；确需单机文件存储请显式设置 ALLOW_FILE_DB_IN_PROD=true');
  }
  if (!['file', 'mysql'].includes(dbDriver)) throw new Error(`不支持的 DB_DRIVER: ${dbDriver}`);
  return {
    nodeEnv,
    isProd,
    rootDir,
    host: env.HOST || '127.0.0.1',
    port: Number(env.PORT || 3100),
    dbDriver,
    dataDir,
    mysql: {
      host: env.MYSQL_HOST || '127.0.0.1',
      port: Number(env.MYSQL_PORT || 3306),
      user: env.MYSQL_USER || 'root',
      password: env.MYSQL_PASSWORD || '',
      database: env.MYSQL_DATABASE || 'cps_platform',
      connectionLimit: Math.min(20, Math.max(2, Number(env.MYSQL_POOL_SIZE || 8))),
      timezone: 'Z'
    },
    appSecret: appSecret || 'dev-only-app-secret-not-for-production-use',
    fieldKey,
    webhookSecret: env.WEBHOOK_SIGNING_SECRET || 'dev-webhook-secret',
    seedAdmin: {
      username: env.SEED_ADMIN_USERNAME || 'admin',
      password: env.SEED_ADMIN_PASSWORD || (isProd ? '' : '123456'),
      name: env.SEED_ADMIN_NAME || '超级管理员'
    },
    corsOrigins: (env.CORS_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean),
    redisUrl: String(env.REDIS_URL || '').trim(),
    requireSignedWrites: bool(env.REQUIRE_SIGNED_WRITES, true),
    strictDualReview: bool(env.STRICT_DUAL_REVIEW, false),
    cookieSecure: bool(env.COOKIE_SECURE, isProd),
    authExposeToken: !isProd,
    wx: { appid: env.WX_APPID || '', secret: env.WX_SECRET || '' },
    // 微信支付「商家转账」打款通道（默认关闭；凭证在 .env 配置，开关在后台提现规则中开启）
    wechatPay: {
      mchId: String(env.WECHAT_PAY_MCH_ID || '').trim(),
      appId: String(env.WECHAT_PAY_APP_ID || env.WX_APPID || '').trim(),
      apiV3Key: String(env.WECHAT_PAY_API_V3_KEY || '').trim(),
      certSerialNo: String(env.WECHAT_PAY_CERT_SERIAL || env.WECHAT_PAY_CERT_SERIAL_NO || '').trim(),
      privateKey: readPem(env, 'WECHAT_PAY_PRIVATE_KEY', 'WECHAT_PAY_PRIVATE_KEY_PATH'),
      platformPublicKey: readPem(env, 'WECHAT_PAY_PLATFORM_PUBLIC_KEY', 'WECHAT_PAY_PLATFORM_CERT_PATH'),
      transferMode: String(env.WECHAT_PAY_TRANSFER_MODE || 'mch-transfer').trim(),
      transferSceneId: String(env.WECHAT_PAY_TRANSFER_SCENE_ID || '').trim(),
      notifyUrl: String(env.WECHAT_PAY_TRANSFER_NOTIFY_URL || env.WECHAT_PAY_NOTIFY_URL || '').trim(),
      sceneReportInfos: parseJsonArray(env.WECHAT_PAY_SCENE_REPORT_INFOS),
      userRecvPerception: String(env.WECHAT_PAY_USER_RECV_PERCEPTION || '').trim(),
      apiBase: String(env.WECHAT_PAY_API_BASE || 'https://api.mch.weixin.qq.com').trim().replace(/\/+$/, '')
    },
    liveChannelCalls: bool(env.LIVE_CHANNEL_CALLS, false),
    // 街道级逆地理编码：配置腾讯地图 / 高德 Web 服务 Key 后优先使用对应官方接口返回街道/乡镇；均未配置时回退高德公开逆地理（区 + 最近道路）
    tencentMapKey: String(env.TENCENT_MAP_KEY || '').trim(),
    amapWebKey: String(env.AMAP_WEB_KEY || '').trim(),
    // 渠道订单同步参数：单窗口分钟数 / 单次最多回溯窗口数 / 分页大小
    channelSyncWindowMinutes: Math.max(5, Math.min(360, Number(env.CHANNEL_SYNC_WINDOW_MINUTES || 60))),
    channelSyncMaxWindows: Math.max(1, Math.min(24, Number(env.CHANNEL_SYNC_MAX_WINDOWS || 4))),
    channelSyncPageSize: Math.max(1, Math.min(100, Number(env.CHANNEL_SYNC_PAGE_SIZE || 50))),
    // 生产安全开关：默认禁止用户端模拟下单/确认收货/退款（真实订单仅由验签后的渠道回调与管理员操作）；生产默认关闭模拟实名，需接入合规核验服务
    allowSimulatedOrders: bool(env.ALLOW_SIMULATED_ORDERS, !isProd),
    allowSimulatedRefund: bool(env.ALLOW_SIMULATED_REFUND, !isProd),
    allowMockKyc: bool(env.ALLOW_MOCK_KYC, !isProd),
    allowMockPhone: bool(env.ALLOW_MOCK_PHONE, !isProd),
    // 生产默认要求人工打款必须填写真实渠道流水号（或对接自动打款接口）
    allowManualPayout: bool(env.ALLOW_MANUAL_PAYOUT, !isProd),
    webhookIpAllowlist: (env.WEBHOOK_IP_ALLOWLIST || '').split(',').map(s => s.trim()).filter(Boolean),
    cacheTtlMs: Math.max(1000, Number(env.CACHE_TTL_MS || 10000)),
    session: {
      userTtlMs: 7 * 24 * 3600 * 1000,
      adminTtlMs: 8 * 3600 * 1000,
      signWindowMs: 5 * 60 * 1000
    },
    limits: {
      bodyBytes: 1024 * 1024,
      globalPerMin: Number(env.RATE_LIMIT_GLOBAL || 6000),
      loginPerMin: Number(env.RATE_LIMIT_LOGIN || 60),
      ipWritePerMin: Number(env.RATE_LIMIT_IP_WRITE || 1200),
      userWritePerMin: Number(env.RATE_LIMIT_USER_WRITE || 60),
      adminWritePerMin: Number(env.RATE_LIMIT_ADMIN_WRITE || 180),
      webhookPerMin: Number(env.RATE_LIMIT_WEBHOOK || 6000),
      webhookConcurrency: Number(env.WEBHOOK_CONCURRENCY || 24),
      webhookMaxQueue: Number(env.WEBHOOK_MAX_QUEUE || 2000),
      userReadPerMin: Number(env.RATE_LIMIT_USER_READ || 240),
      orderPlacePerMin: Number(env.RATE_LIMIT_ORDER_PLACE || 20),
      exchangePerMin: Number(env.RATE_LIMIT_EXCHANGE || 10),
      withdrawPerMin: Number(env.RATE_LIMIT_WITHDRAW || 10),
      refundPerMin: Number(env.RATE_LIMIT_REFUND || 10)
    },
    defaults: {
      tax: { year: new Date().getFullYear() },
      withdraw: {
        minAmountCents: 1000,
        maxAmountCents: 500000,
        dailyMaxCount: 5,
        dailyAutoApproveThresholdCents: 50000,
        feeRateBps: 0,
        approvalMode: 'hybrid'
      },
      leader: {
        applyMinOrders30d: 50,
        applyMinNetCCents30d: 80000,
        monthlyMinOrders: 100,
        monthlyMinNetCCents: 150000,
        lockDays: 30,
        exitCooldownDays: 30
      },
      orders: {
        afterSaleDays: 15,
        attributionWindowDays: 15
      }
    }
  };
}

loadEnvFile(process.env.ENV_FILE || path.join(__dirname, '..', '.env'));

module.exports = { buildConfig, loadEnvFile };
