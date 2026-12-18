'use strict';

const crypto = require('node:crypto');

function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}
function hmacHex(key, text) {
  return crypto.createHmac('sha256', key).update(text).digest('hex');
}
function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}
function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}
function randomId(bytes = 12) {
  return crypto.randomBytes(bytes).toString('hex');
}

/* scrypt 密码存储：scrypt$N$r$p$salt$hash */
function hashPassword(password, opts = {}) {
  const N = opts.N || 16384;
  const r = opts.r || 8;
  const p = opts.p || 1;
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, 64, { N, r, p, maxmem: 64 * 1024 * 1024 });
  return `scrypt$${N}$${r}$${p}$${salt.toString('base64')}$${hash.toString('base64')}`;
}
function verifyPassword(password, stored) {
  if (!stored || typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const N = Number(parts[1]); const r = Number(parts[2]); const p = Number(parts[3]);
  if (!Number.isFinite(N) || !Number.isFinite(r) || !Number.isFinite(p)) return false;
  let salt; let expected;
  try {
    salt = Buffer.from(parts[4], 'base64');
    expected = Buffer.from(parts[5], 'base64');
  } catch { return false; }
  let actual;
  try {
    actual = crypto.scryptSync(String(password), salt, expected.length, { N, r, p, maxmem: 128 * 1024 * 1024 });
  } catch { return false; }
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

/* AES-256-GCM 字段加密 */
function encryptField(plain, key) {
  if (plain === undefined || plain === null || plain === '') return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64url')}:${tag.toString('base64url')}:${enc.toString('base64url')}`;
}
function decryptField(cipherText, key) {
  if (!cipherText) return '';
  const parts = String(cipherText).split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') throw new Error('密文格式错误');
  const iv = Buffer.from(parts[1], 'base64url');
  const tag = Buffer.from(parts[2], 'base64url');
  const data = Buffer.from(parts[3], 'base64url');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}
function maskSecret(secret) {
  const s = String(secret || '');
  if (!s) return '';
  if (s.length <= 8) return '••••••••';
  return '••••••••' + s.slice(-4);
}
function maskIdNumber(id) {
  const s = String(id || '');
  if (s.length < 8) return '****';
  return s.slice(0, 3) + '*'.repeat(s.length - 7) + s.slice(-4);
}
function redact(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  const out = Array.isArray(obj) ? [] : {};
  for (const [k, v] of Object.entries(obj)) {
    if (/secret|password|token|idNumber|phoneEnc|realNameEnc/i.test(k)) out[k] = '***';
    else if (v && typeof v === 'object') out[k] = redact(v);
    else out[k] = v;
  }
  return out;
}

/* 业务字段摘要哈希（用于手机号等可检索字段，不落明文） */
function blindIndex(value, secret) {
  return crypto.createHmac('sha256', secret).update(String(value)).digest('hex');
}

module.exports = {
  sha256Hex, hmacHex, timingSafeEqualStr, randomToken, randomId,
  hashPassword, verifyPassword, encryptField, decryptField, maskSecret,
  maskIdNumber, redact, blindIndex
};
