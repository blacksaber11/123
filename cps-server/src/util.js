'use strict';

const crypto = require('node:crypto');

class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details || null;
  }
}

const badRequest = (msg, details) => new AppError(400, 'BAD_REQUEST', msg, details);
const unauthorized = (msg = '请先登录') => new AppError(401, 'UNAUTHORIZED', msg);
const forbidden = (msg = '无权限执行该操作') => new AppError(403, 'FORBIDDEN', msg);
const notFound = (msg = '资源不存在') => new AppError(404, 'NOT_FOUND', msg);
const conflict = (msg, code = 'CONFLICT') => new AppError(409, code, msg);
const tooMany = (msg = '请求过于频繁，请稍后再试', retryAfter) => {
  const e = new AppError(429, 'RATE_LIMITED', msg);
  e.retryAfter = retryAfter;
  return e;
};

function nowMs() { return Date.now(); }
function newId(prefix = '') {
  const s = crypto.randomBytes(10).toString('hex');
  return prefix ? `${prefix}_${s}` : s;
}
function round2(n) { return Math.round((Number(n) || 0) * 100) / 100; }
function yuan(cents) { return Math.round(Number(cents) || 0) / 100; }
function cents(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return NaN;
  return Math.round(v * 100);
}
function maskPhone(phone) {
  const s = String(phone || '');
  if (s.length < 7) return s ? '****' : '';
  return s.slice(0, 3) + '****' + s.slice(-4);
}
function maskName(name) {
  const s = String(name || '');
  if (!s) return '';
  if (s.length === 1) return '*';
  return s[0] + '*'.repeat(Math.max(1, s.length - 1));
}
function maskNickname(nick) {
  const s = String(nick || '');
  if (!s) return '用户';
  if (s.length <= 2) return s[0] + '***';
  return s.slice(0, 1) + '***' + s.slice(-1);
}
function safeJsonParse(text, fallback = null) {
  try {
    return JSON.parse(text, (k, v) => (k === '__proto__' || k === 'constructor' || k === 'prototype') ? undefined : v);
  } catch { return fallback; }
}
function deepSanitize(value, depth = 0) {
  if (depth > 20 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(v => deepSanitize(v, depth + 1));
  const out = {};
  for (const key of Object.keys(value)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    out[key] = deepSanitize(value[key], depth + 1);
  }
  return out;
}
function startOfDayMs(ts, tzOffsetMinutes = 480) {
  const d = new Date(ts + tzOffsetMinutes * 60000);
  const utc = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  return utc - tzOffsetMinutes * 60000;
}
function endOfDayMs(ts, tzOffsetMinutes = 480) {
  return startOfDayMs(ts, tzOffsetMinutes) + 86400000;
}
function monthKey(ts, tzOffsetMinutes = 480) {
  const d = new Date(ts + tzOffsetMinutes * 60000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}
function prevMonthKey(ts, tzOffsetMinutes = 480) {
  const d = new Date(ts + tzOffsetMinutes * 60000);
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - 1);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}
function monthRangeMs(key, tzOffsetMinutes = 480) {
  const [y, m] = String(key).split('-').map(Number);
  const start = Date.UTC(y, m - 1, 1) - tzOffsetMinutes * 60000;
  const end = Date.UTC(y, m, 1) - tzOffsetMinutes * 60000;
  return { start, end };
}
function pick(obj, keys) {
  const out = {};
  for (const k of keys) if (obj && obj[k] !== undefined) out[k] = obj[k];
  return out;
}
function assert(cond, status, code, msg) {
  if (!cond) throw new AppError(status || 400, code || 'BAD_REQUEST', msg || '校验失败');
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function clientIp(req) {
  const xff = req.headers && req.headers['x-forwarded-for'];
  if (xff && process.env.TRUST_PROXY === '1') return String(xff).split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

/** 销量文本转数值（支持 1.2万+ / 3.4k 等写法） */
function soldToNumber(v) {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? v : 0;
  const s = String(v == null ? '' : v).replace(/,/g, '');
  const m = s.match(/([\d.]+)\s*(万|w|k)?/i);
  if (!m) return 0;
  let n = parseFloat(m[1]);
  if (!Number.isFinite(n) || n <= 0) return 0;
  const unit = String(m[2] || '').toLowerCase();
  if (unit === '万' || unit === 'w') n *= 10000;
  else if (unit === 'k') n *= 1000;
  return Math.round(n);
}

/** 同步商品默认排序权重：销量 + 佣金率越高越靠前，避免无权重商品被随机挤压（范围 1-95） */
function productSortWeight(commissionRate, sold) {
  const sales = soldToNumber(sold);
  const rate = Math.max(0, Number(commissionRate) || 0);
  const score = 30 + Math.min(35, Math.log10(sales + 1) * 9) + Math.min(30, rate * 1.6);
  return Math.round(Math.max(1, Math.min(95, score)));
}

module.exports = {
  AppError, badRequest, unauthorized, forbidden, notFound, conflict, tooMany,
  nowMs, newId, round2, yuan, cents, maskPhone, maskName, maskNickname,
  safeJsonParse, deepSanitize, startOfDayMs, endOfDayMs, monthKey, prevMonthKey,
  monthRangeMs, pick, assert, sleep, clientIp, soldToNumber, productSortWeight
};
