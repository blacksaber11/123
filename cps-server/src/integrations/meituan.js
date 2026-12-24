'use strict';

/**
 * 新美团联盟开放平台客户端（media.meituan.com/cps_open/common/api/v1）
 * 鉴权方式：请求头签名
 *   S-Ca-App / S-Ca-Timestamp / S-Ca-Signature-Headers / Content-MD5 / S-Ca-Signature
 * 待签名串：POST\n<Content-MD5 base64>\nS-Ca-App:<appKey>\nS-Ca-Timestamp:<ms>\n<请求路径>
 * 签名：HMAC-SHA256(secret) 后 Base64
 */

const crypto = require('crypto');

const DEFAULT_BASE_URL = 'https://media.meituan.com';
const API_PREFIX = '/cps_open/common/api/v1';
const PATH = {
  queryOrder: '/query_order',
  queryCoupon: '/query_coupon',
  getReferralLink: '/get_referral_link'
};
const DEFAULT_TIMEOUT_MS = 12000;

/** 依据配置的订单接口地址推导本次请求的完整 URL 与签名用路径 */
function resolveTarget(endpoint, relativePath) {
  if (!endpoint) {
    const path = `${API_PREFIX}${relativePath}`;
    return { url: `${DEFAULT_BASE_URL}${path}`, path };
  }
  try {
    const u = new URL(String(endpoint));
    const basePath = u.pathname.replace(/\/(query_order|query_coupon|get_referral_link)\/?$/, '');
    const path = `${basePath}${relativePath}`;
    return { url: `${u.origin}${path}`, path };
  } catch {
    const path = `${API_PREFIX}${relativePath}`;
    return { url: `${DEFAULT_BASE_URL}${path}`, path };
  }
}

function md5Base64(text) {
  return crypto.createHash('md5').update(String(text || ''), 'utf8').digest('base64');
}

/** 构造带签名的请求头（导出便于单元测试） */
function buildSignedHeaders({ appKey, secret, path, bodyText, timestamp }) {
  const ts = String(timestamp || Date.now());
  const contentMd5 = md5Base64(bodyText);
  const stringToSign = `POST\n${contentMd5}\nS-Ca-App:${appKey}\nS-Ca-Timestamp:${ts}\n${path}`;
  const signature = crypto.createHmac('sha256', String(secret || '')).update(stringToSign, 'utf8').digest('base64');
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'S-Ca-App': String(appKey || ''),
    'S-Ca-Timestamp': ts,
    'S-Ca-Signature-Headers': 'S-Ca-Timestamp,S-Ca-App',
    'Content-MD5': contentMd5,
    'S-Ca-Signature': signature
  };
}

async function signedPost({ config, path, body, endpoint, fetchImpl, timeoutMs }) {
  if (!config || !config.appKey) throw new Error('美团联盟缺少 AppKey');
  if (!config.secret) throw new Error('美团联盟缺少 Secret');
  const bodyText = JSON.stringify(body || {});
  const target = resolveTarget(endpoint, path);
  const url = target.url;
  const headers = buildSignedHeaders({ appKey: config.appKey, secret: config.secret, path: target.path, bodyText });
  const doFetch = fetchImpl || fetch;
  const ms = Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  let json;
  try {
    const res = await doFetch(url, { method: 'POST', headers, body: bodyText, signal: controller.signal });
    const text = await res.text();
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      throw new Error(`美团联盟返回非 JSON（HTTP ${res.status}）：${String(text).slice(0, 120)}`);
    }
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error(`美团联盟接口超时（${ms}ms）`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
  const code = json && json.code;
  if (code !== undefined && code !== null && Number(code) !== 0) {
    throw new Error(`美团联盟接口错误：${json.msg || json.message || code}`);
  }
  return json;
}

/**
 * 订单查询（query_order）
 * 入参：platform（1 到家 / 2 到店）、startTime/endTime（秒）、page/limit、sid
 */
async function queryOrder(opts = {}) {
  const { config = {}, startMs, endMs, page = 1, pageSize = 20, platform, businessLine, omitSid, queryTimeType } = opts;
  const now = Date.now();
  const body = {
    platform: Number(platform || config.orderPlatform || 1),
    startTime: Math.floor(Number(startMs || now - 3600000) / 1000),
    endTime: Math.floor(Number(endMs || now) / 1000),
    page: Number(page) || 1,
    limit: Number(pageSize) || 20
  };
  // queryTimeType：1 按支付时间、2 按更新时间（延迟回传订单需按更新时间拉取，避免支付时间早于游标被漏掉）
  if (queryTimeType !== undefined && queryTimeType !== null && queryTimeType !== '') body.queryTimeType = Number(queryTimeType);
  // omitSid=true 时不做 sid 过滤：按每次点击专属 sid 归因需要拉回账号下全部订单（各订单自带 sid）
  if (!omitSid && config.sid) body.sid = String(config.sid);
  if (businessLine !== undefined) body.businessLine = Array.isArray(businessLine) ? businessLine : [Number(businessLine)];
  return signedPost({ ...opts, path: PATH.queryOrder, body });
}

/**
 * 商品券查询（query_coupon）
 * 入参：platform（1 到家 / 2 到店）、bizLine、pageNo/pageSize、排序
 */
async function queryCoupon(opts = {}) {
  const {
    config = {}, page = 1, pageSize = 20, platform, bizLine, sortField, ascDescOrder, listTopiId,
    searchText, searchId, cityId, latitude, longitude, multipleSupplyList, businessAreaId
  } = opts;
  const p = Number(platform || config.couponPlatform || 2);
  const body = {
    platform: p,
    pageNo: Number(page) || 1,
    pageSize: Math.max(1, Math.min(100, Number(pageSize) || 20)),
    sortField: Number(sortField) || 1,
    ascDescOrder: Number(ascDescOrder) || 2
  };
  // 配置的默认 bizLine 仅对到店（platform=2）生效；到家（platform=1）不传时即为外卖商品券
  let bl;
  if (bizLine !== undefined && bizLine !== '') bl = Number(bizLine);
  else if (p === 2) bl = Number(config.couponBizLine);
  if (Number.isFinite(bl) && bl > 0) body.bizLine = bl;
  if (listTopiId) body.listTopiId = String(listTopiId);
  if (searchText) body.searchText = String(searchText).slice(0, 60);
  if (searchId) body.searchId = String(searchId);
  if (cityId) body.cityId = String(cityId);
  const lat = Number(latitude); const lng = Number(longitude);
  if (Number.isFinite(lat) && lat !== 0) body.latitude = Math.trunc(lat);
  if (Number.isFinite(lng) && lng !== 0) body.longitude = Math.trunc(lng);
  if (Array.isArray(multipleSupplyList) && multipleSupplyList.length) body.multipleSupplyList = multipleSupplyList;
  if (businessAreaId) body.businessAreaId = String(businessAreaId);
  return signedPost({ ...opts, path: PATH.queryCoupon, body });
}

/**
 * 获取推广链接（get_referral_link）
 * 支持 productViewSign / actId / text 三选一；linkType 默认 4（微信小程序唤起路径）
 */
async function getReferralLink(opts = {}) {
  const {
    config = {}, linkType, linkTypeList, productViewSign, skuViewId, actId, text, sid, platform, bizLine, wxAppId
  } = opts;
  const body = {};
  const lt = linkType !== undefined && linkType !== null ? Number(linkType) : 4;
  if (Array.isArray(linkTypeList) && linkTypeList.length) {
    body.linkTypeList = linkTypeList.map(Number).filter((n) => Number.isFinite(n));
  } else {
    body.linkType = Number.isFinite(lt) ? lt : 4;
  }
  const sign = productViewSign || skuViewId;
  if (sign) {
    body.productViewSign = String(sign);
    const pNum = Number(platform || config.couponPlatform || 2);
    body.platform = pNum;
    let bl;
    if (bizLine !== undefined && bizLine !== '') bl = Number(bizLine);
    else if (pNum === 2) bl = Number(config.couponBizLine);
    if (Number.isFinite(bl) && bl > 0) body.bizLine = bl;
  } else if (actId) {
    body.actId = String(actId);
  } else if (text) {
    body.text = String(text);
  } else {
    throw new Error('美团转链缺少商品标识（productViewSign / actId / text）');
  }
  const s = sid || config.sid;
  if (s) body.sid = String(s).slice(0, 64);
  const json = await signedPost({ ...opts, path: PATH.getReferralLink, body });
  const rawLink = typeof json.data === 'string' ? json.data : '';
  const map = json.referralLinkMap && typeof json.referralLinkMap === 'object' ? json.referralLinkMap : {};
  const fromMap = map[String(lt)] || map[lt] || '';
  const link = rawLink || (typeof fromMap === 'string' ? fromMap : '');
  return {
    code: json.code,
    message: json.message,
    link,
    linkType: lt,
    skuViewId: json.skuViewId || '',
    productViewSign: json.productViewSign || '',
    referralLinkMap: map,
    wxAppId: wxAppId || '',
    data: link ? { link, linkType: lt, wxAppId: wxAppId || '', skuViewId: json.skuViewId || '', productViewSign: json.productViewSign || '' } : null,
    raw: json
  };
}

module.exports = {
  DEFAULT_BASE_URL,
  PATH,
  buildSignedHeaders,
  queryOrder,
  queryCoupon,
  getReferralLink
};
