'use strict';

/**
 * IP 城市定位（替代小程序 wx.getLocation 的合规方案）：
 * - 小程序类目为工具/资讯，不在 wx.getLocation 精确位置接口开放范围，接口审核被驳回；
 * - 改为服务端按请求 IP 识别城市（淘宝 IP 地址库，仅返回省份/城市，不存 IP），小程序据此加载对应城市商品；
 * - 用户仍可在城市页手动确认小区/街道；IP 只用于城市初始值，不冒充小区级精确定位。
 * 仅做内存缓存（按 IP，6 小时），不落库、不返回/记录用户 IP。
 */
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const CACHE_MAX = 1000;
const cache = new Map();

function normalizeIp(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('[') && s.includes(']')) s = s.slice(1, s.indexOf(']'));
  s = s.split(',')[0].trim();
  if (s.startsWith('::ffff:')) s = s.slice(7);
  if (s === '::1') return '::1';
  return s;
}

function isPrivateIp(ip) {
  if (!ip) return true;
  if (ip === '::1' || ip === '127.0.0.1' || ip === 'localhost') return true;
  if (/^10\./.test(ip)) return true;
  if (/^192\.168\./.test(ip)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true;
  if (/^169\.254\./.test(ip)) return true;
  if (/^(fc|fd|fe80)/i.test(ip)) return true;
  return false;
}

function cacheGet(ip) {
  const item = cache.get(ip);
  if (!item) return null;
  if (Date.now() - item.at > CACHE_TTL_MS) { cache.delete(ip); return null; }
  return item.value;
}
function cacheSet(ip, value) {
  if (cache.size >= CACHE_MAX) {
    const first = cache.keys().next().value;
    if (first !== undefined) cache.delete(first);
  }
  cache.set(ip, { at: Date.now(), value });
}

function clean(v, max = 40) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
}

async function fetchJsonWithTimeout(fetchImpl, url, timeoutMs) {
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => { try { ctrl.abort(); } catch (e) {} }, timeoutMs || 4000) : null;
  try {
    const res = await fetchImpl(url, { method: 'GET', headers: { Accept: 'application/json' }, signal: ctrl ? ctrl.signal : undefined });
    if (!res || !res.ok) return { ok: false, reason: 'UPSTREAM_HTTP' };
    const text = await res.text();
    return { ok: true, json: JSON.parse(text) };
  } catch (e) {
    return { ok: false, reason: 'FETCH_FAIL' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 淘宝 IP 地址库：返回省/市（仅省级与市级，不带街道） */
async function locateByTaobao(fetchImpl, ip, timeoutMs) {
  const url = `https://ip.taobao.com/outGetIpInfo?ip=${encodeURIComponent(ip)}&accessKey=alibaba-inc`;
  const r = await fetchJsonWithTimeout(fetchImpl, url, timeoutMs);
  if (!r.ok) return { ok: false, reason: r.reason };
  const data = (r.json && r.json.data) || {};
  const country = clean(data.country, 20);
  if (country && country !== '中国') return { ok: false, reason: 'NOT_CN' };
  const province = clean(data.region || data.prov || '', 20);
  let city = clean(data.city || '', 20);
  // 直辖市 IP 库常只给省级字段（北京/上海/天津/重庆），城市字段为空
  if (!city && /^(北京|上海|天津|重庆)/.test(province)) city = province.replace(/市$/, '');
  if (!city) return { ok: false, reason: 'NO_CITY' };
  return { ok: true, province, city };
}

/** 太平洋网络 IP 库：淘宝接口不可达时的兜底，字段 pro / city（响应为 GBK 编码） */
async function locateByPconline(fetchImpl, ip, timeoutMs) {
  const url = `https://whois.pconline.com.cn/ipJson.jsp?ip=${encodeURIComponent(ip)}&json=true`;
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => { try { ctrl.abort(); } catch (e) {} }, timeoutMs || 4000) : null;
  try {
    const res = await fetchImpl(url, { method: 'GET', headers: { Accept: 'application/json' }, signal: ctrl ? ctrl.signal : undefined });
    if (!res || !res.ok) return { ok: false, reason: 'UPSTREAM_HTTP' };
    let text = '';
    if (typeof res.arrayBuffer === 'function') {
      const buf = await res.arrayBuffer();
      text = Buffer.from(buf).toString('utf8');
      if (text.indexOf('\uFFFD') >= 0) {
        try { text = new TextDecoder('gbk').decode(buf); } catch (e) { /* 保留 UTF-8 结果 */ }
      }
    } else {
      text = await res.text();
    }
    text = String(text || '').trim().replace(/^callback\(|\)$/g, '');
    const data = JSON.parse(text);
    const province = clean(data.pro || '', 20);
    let city = clean(data.city || '', 20);
    if (!city && /^(北京|上海|天津|重庆)/.test(province)) city = province.replace(/市$/, '');
    if (!city) return { ok: false, reason: 'NO_CITY' };
    return { ok: true, province, city };
  } catch (e) {
    return { ok: false, reason: 'FETCH_FAIL' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function locateByIp(rawIp, opts = {}) {
  const ip = normalizeIp(rawIp);
  if (isPrivateIp(ip)) return { ok: false, reason: 'PRIVATE_IP' };
  const cached = cacheGet(ip);
  if (cached) return cached;
  const fetchImpl = opts.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  if (!fetchImpl) return { ok: false, reason: 'NO_FETCH' };
  const timeoutMs = Number(opts.timeoutMs) || 4000;
  let out = await locateByTaobao(fetchImpl, ip, timeoutMs);
  // 淘宝 IP 库超时/异常/缺城市时统一用太平洋 IP 库兜底；境外 IP 不再重复请求
  if (!out.ok && out.reason !== 'NOT_CN' && opts.fallback !== false) {
    const backup = await locateByPconline(fetchImpl, ip, timeoutMs);
    if (backup.ok) out = backup;
  }
  if (!out.ok) return { ok: false, reason: out.reason || 'FETCH_FAIL' };
  // 直辖市：接口 city 可能是「北京」「上海」等，保留原名由小程序按城市字典匹配
  const result = { ok: true, province: out.province || '', city: out.city, source: 'ip' };
  cacheSet(ip, result);
  return result;
}

module.exports = { locateByIp, isPrivateIp, normalizeIp, _clearCache: () => cache.clear() };
