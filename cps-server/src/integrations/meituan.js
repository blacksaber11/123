'use strict';

/**
 * 美团联盟 get_referral_link 客户端。
 * 官方接口：POST https://media.meituan.com/cps_open/common/api/v1/get_referral_link
 * 关键参数：appkey / secret / sid / productViewSign / platform / bizLine / linkType
 * linkType：1 H5 长链，2 H5 短链，3 deeplink，4 微信小程序唤起路径，5 团口令，6 小程序码
 */
const DEFAULT_BASE_URL = process.env.MEITUAN_API_BASE || 'https://media.meituan.com';
const DEFAULT_TIMEOUT_MS = 15000;

function clean(v, max = 1000) {
  return String(v == null ? '' : v).trim().slice(0, max);
}

function pickData(json) {
  if (!json || typeof json !== 'object') return null;
  if (json.data !== undefined && json.data !== null) return json.data;
  return json;
}

function looksLikeError(json) {
  if (!json || typeof json !== 'object') return '上游返回为空';
  const code = json.code !== undefined ? json.code : json.status;
  if (code === undefined || code === null || code === '') return '';
  const n = Number(code);
  if (Number.isFinite(n)) return n === 0 || n === 200 ? '' : (clean(json.msg || json.message || json.error, 200) || `上游返回错误码 ${code}`);
  const s = String(code).toLowerCase();
  if (['0', '200', 'ok', 'success'].includes(s)) return '';
  return clean(json.msg || json.message || json.error, 200) || `上游返回错误码 ${code}`;
}

async function getReferralLink(opts = {}) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('当前运行环境不支持 fetch');
  const baseUrl = clean(opts.baseUrl || DEFAULT_BASE_URL, 500).replace(/\/+$/, '');
  const timeoutMs = Math.max(1000, Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS);
  const appKey = clean(opts.appKey || opts.appkey, 300);
  const secret = clean(opts.secret, 500);
  const sid = clean(opts.sid, 200);
  if (!appKey || !secret) throw new Error('美团联盟 appKey / secret 未配置');
  if (!sid) throw new Error('美团联盟 sid 未配置');
  const productViewSign = clean(opts.productViewSign, 500);
  if (!productViewSign) throw new Error('缺少美团商品 productViewSign，无法定位指定商品');

  const form = new URLSearchParams();
  form.set('appkey', appKey);
  form.set('secret', secret);
  form.set('sid', sid);
  form.set('productViewSign', productViewSign);
  if (opts.platform !== undefined && opts.platform !== null && opts.platform !== '') form.set('platform', String(opts.platform));
  if (opts.bizLine !== undefined && opts.bizLine !== null && opts.bizLine !== '') form.set('bizLine', String(opts.bizLine));
  if (opts.actId) form.set('actId', String(opts.actId));
  form.set('linkType', String(opts.linkType !== undefined && opts.linkType !== null && opts.linkType !== '' ? opts.linkType : 4));

  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetchImpl(`${baseUrl}/cps_open/common/api/v1/get_referral_link`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8'
      },
      body: form.toString(),
      signal: controller ? controller.signal : undefined
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch (e) { /* 非 JSON 响应 */ }
    if (!res.ok) {
      const msg = (json && (json.msg || json.message || json.error)) || clean(text, 200) || `HTTP ${res.status}`;
      throw new Error(`美团联盟转链失败：${msg}`);
    }
    if (!json) throw new Error('美团联盟返回非 JSON 响应');
    const err = looksLikeError(json);
    if (err) throw new Error(`美团联盟转链失败：${err}`);
    const data = pickData(json);
    if (!data) throw new Error('美团联盟未返回转链数据');
    return { raw: json, data, ok: true };
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error('美团联盟转链超时');
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

module.exports = { DEFAULT_BASE_URL, getReferralLink };
