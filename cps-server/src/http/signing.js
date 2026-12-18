'use strict';

const { sha256Hex, hmacHex } = require('../security/crypto');

/**
 * 写接口防重放签名（PRD 10.14.4）：
 * 请求头：
 *   x-csrf-token: 登录响应 / 会话接口返回的 csrfToken（与当前会话绑定）
 *   x-timestamp:  毫秒时间戳（允许窗口 5 分钟）
 *   x-nonce:      8~128 位随机字符串（同一会话内不可重复）
 *   x-signature:  十六进制 HMAC-SHA256(csrfToken,
 *                 `${METHOD}\n${pathname}\n${timestamp}\n${nonce}\n${sha256Hex(rawBody)}`)
 */
function buildSignHeaders(csrfToken, method, pathname, rawBody = '', opts = {}) {
  const ts = String(opts.timestamp || Date.now());
  const nonce = opts.nonce || require('node:crypto').randomBytes(12).toString('hex');
  const bodyHash = sha256Hex(typeof rawBody === 'string' ? rawBody : JSON.stringify(rawBody));
  const msg = `${String(method).toUpperCase()}\n${pathname}\n${ts}\n${nonce}\n${bodyHash}`;
  return {
    'x-csrf-token': csrfToken,
    'x-timestamp': ts,
    'x-nonce': nonce,
    'x-signature': hmacHex(csrfToken, msg)
  };
}

module.exports = { buildSignHeaders };
