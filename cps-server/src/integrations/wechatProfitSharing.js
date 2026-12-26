'use strict';

/**
 * 微信支付「分账」（API v3）接入：
 * - 复用商家转账同一套商户凭证（WECHAT_PAY_MCH_ID / 商户私钥 / 证书序列号 / APIv3 密钥）；
 * - 支持分账接收方添加/删除、请求分账、查询分账结果、完结分账；
 * - 未配置凭证时 isConfigured=false，后台只展示缺失项，不影响现有提现/返利主链路。
 *
 * 注意：微信支付分账必须绑定一笔微信支付成功的交易（transaction_id）；
 * 当前平台交易在美团/淘宝/京东完成，站内暂无微信支付收银台，
 * 因此该模块用于：① 后续站内支付订单（如会员/金豆包）按规则自动分账；
 * ② 后台配置合作方/推客分账接收方并同步到小程序展示分账状态。
 */
const crypto = require('node:crypto');
const wt = require('./wechatTransfer');

const DEFAULT_TIMEOUT_MS = 12000;
const RECEIVER_TYPES = new Set(['MERCHANT_ID', 'PERSONAL_OPENID', 'PERSONAL_SUB_OPENID']);

function getShareConfig(ctxOrConfig) {
  return wt.getPayConfig(ctxOrConfig);
}

/** 分账所需配置缺失项（只需商户凭证，不需要转账场景 ID） */
function missingFields(ctxOrConfig) {
  const c = getShareConfig(ctxOrConfig);
  const missing = [];
  if (!c.mchId) missing.push('WECHAT_PAY_MCH_ID（商户号）');
  if (!c.certSerialNo) missing.push('WECHAT_PAY_CERT_SERIAL（商户证书序列号）');
  if (!c.privateKey) missing.push('WECHAT_PAY_PRIVATE_KEY_PATH / WECHAT_PAY_PRIVATE_KEY（商户私钥）');
  if (!c.apiV3Key) missing.push('WECHAT_PAY_API_V3_KEY（APIv3 密钥）');
  return missing;
}

function isConfigured(ctxOrConfig) {
  return missingFields(ctxOrConfig).length === 0;
}

/** 脱敏配置状态（后台展示，不输出任何密钥内容） */
function describeConfig(ctxOrConfig) {
  const c = getShareConfig(ctxOrConfig);
  const missing = missingFields(ctxOrConfig);
  return {
    configured: missing.length === 0,
    missing,
    provider: 'wechat',
    product: 'profitsharing',
    mchId: c.mchId ? `${c.mchId.slice(0, 4)}****${c.mchId.slice(-4)}` : '',
    certSerialNo: c.certSerialNo ? `${c.certSerialNo.slice(0, 6)}****${c.certSerialNo.slice(-4)}` : '',
    hasPrivateKey: !!c.privateKey,
    hasApiV3Key: !!c.apiV3Key,
    hasPlatformPublicKey: !!c.platformPublicKey,
    note: '微信支付分账需绑定微信支付交易单（transaction_id），分账接收方需为已实名/已开通的商户号或微信 openid'
  };
}

/** 接收方姓名如传入，按微信支付要求用平台公钥做 RSA-OAEP 加密；未配平台公钥时原样透传（便于测试） */
function encryptName(name, platformPublicKey) {
  const raw = String(name || '').trim();
  if (!raw) return '';
  if (!platformPublicKey) return raw;
  try {
    return crypto.publicEncrypt(
      { key: platformPublicKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' },
      Buffer.from(raw, 'utf8')
    ).toString('base64');
  } catch (e) {
    throw new Error('分账接收方姓名加密失败：请检查微信支付平台公钥配置');
  }
}

function normalizeReceiver(c, input) {
  const r = input || {};
  const type = String(r.type || '').trim().toUpperCase();
  const account = String(r.account || '').trim();
  if (!RECEIVER_TYPES.has(type)) throw new Error('分账接收方类型不合法（仅支持 MERCHANT_ID / PERSONAL_OPENID / PERSONAL_SUB_OPENID）');
  if (!account) throw new Error('缺少分账接收方账号');
  const out = { type, account };
  if (r.name) out.name = encryptName(r.name, c.platformPublicKey);
  if (r.relationType || r.relation_type) out.relation_type = String(r.relationType || r.relation_type).slice(0, 32);
  if (r.customRelation || r.custom_relation) out.custom_relation = String(r.customRelation || r.custom_relation).slice(0, 32);
  return out;
}

async function addReceiver(ctxOrConfig, receiver, opts = {}) {
  const c = getShareConfig(ctxOrConfig);
  const miss = missingFields({ wechatPay: c });
  if (miss.length) throw new Error(`微信支付分账配置不完整：${miss.join('、')}`);
  const raw = receiver || {};
  const payload = normalizeReceiver(c, raw);
  // 微信支付 v3 添加分账接收方：appid 与 relation_type 为必填
  if (!payload.appid) payload.appid = String(raw.appid || c.appId || '').trim();
  if (!payload.appid) throw new Error('缺少商户 AppID（WECHAT_PAY_APP_ID）');
  if (!payload.relation_type) payload.relation_type = String(raw.relationType || raw.relation_type || 'DISTRIBUTOR').trim() || 'DISTRIBUTOR';
  return wt.requestV3(c, { method: 'POST', apiPath: '/v3/profitsharing/receivers/add', body: payload, fetchImpl: opts.fetchImpl, timeoutMs: opts.timeoutMs || DEFAULT_TIMEOUT_MS });
}

async function removeReceiver(ctxOrConfig, receiver, opts = {}) {
  const c = getShareConfig(ctxOrConfig);
  const miss = missingFields({ wechatPay: c });
  if (miss.length) throw new Error(`微信支付分账配置不完整：${miss.join('、')}`);
  const payload = normalizeReceiver(c, receiver);
  return wt.requestV3(c, { method: 'POST', apiPath: '/v3/profitsharing/receivers/delete', body: payload, fetchImpl: opts.fetchImpl, timeoutMs: opts.timeoutMs || DEFAULT_TIMEOUT_MS });
}

function normalizeShareReceivers(list) {
  const arr = Array.isArray(list) ? list : [];
  if (!arr.length) throw new Error('分账接收方列表不能为空');
  return arr.map((item) => {
    const receiver = item && item.receiver ? item.receiver : item;
    const amount = Math.round(Number(item && item.amount));
    if (!Number.isInteger(amount) || amount <= 0) throw new Error('分账金额必须为正整数（分）');
    const type = String(receiver && receiver.type || '').trim().toUpperCase();
    const account = String(receiver && receiver.account || '').trim();
    if (!RECEIVER_TYPES.has(type)) throw new Error('分账接收方类型不合法');
    if (!account) throw new Error('缺少分账接收方账号');
    const out = {
      type, account, amount,
      description: String((item && item.description) || '推广佣金分账').slice(0, 80)
    };
    if (receiver.name) out.name = receiver.name;
    return out;
  });
}

/** 请求分账（POST /v3/profitsharing/orders） */
async function createShareOrder(ctxOrConfig, input = {}, opts = {}) {
  const c = getShareConfig(ctxOrConfig);
  const miss = missingFields({ wechatPay: c });
  if (miss.length) throw new Error(`微信支付分账配置不完整：${miss.join('、')}`);
  const outOrderNo = String(input.outOrderNo || '').trim();
  const transactionId = String(input.transactionId || '').trim();
  if (!/^[A-Za-z0-9_-]{6,32}$/.test(outOrderNo)) throw new Error('商户分账单号 outOrderNo 需为 6-32 位字母数字');
  if (!transactionId) throw new Error('缺少微信支付交易单号 transactionId');
  const body = {
    appid: String(input.appid || c.appId || '').trim(),
    transaction_id: transactionId,
    out_order_no: outOrderNo,
    receivers: normalizeShareReceivers(input.receivers),
    unfreeze_unsplit: input.unfreezeUnsplit !== false
  };
  if (!body.appid) delete body.appid;
  return wt.requestV3(c, { method: 'POST', apiPath: '/v3/profitsharing/orders', body, fetchImpl: opts.fetchImpl, timeoutMs: opts.timeoutMs || DEFAULT_TIMEOUT_MS });
}

async function queryShareOrder(ctxOrConfig, { outOrderNo, transactionId } = {}, opts = {}) {
  const c = getShareConfig(ctxOrConfig);
  const miss = missingFields({ wechatPay: c });
  if (miss.length) throw new Error(`微信支付分账配置不完整：${miss.join('、')}`);
  if (!outOrderNo || !transactionId) throw new Error('查询分账需同时提供 outOrderNo 与 transactionId');
  const apiPath = `/v3/profitsharing/orders/${encodeURIComponent(outOrderNo)}?transaction_id=${encodeURIComponent(transactionId)}`;
  return wt.requestV3(c, { method: 'GET', apiPath, fetchImpl: opts.fetchImpl, timeoutMs: opts.timeoutMs || DEFAULT_TIMEOUT_MS });
}

/** 完结分账（POST /v3/profitsharing/orders/{out_order_no}/finish） */
async function finishShareOrder(ctxOrConfig, { outOrderNo, transactionId, description } = {}, opts = {}) {
  const c = getShareConfig(ctxOrConfig);
  const miss = missingFields({ wechatPay: c });
  if (miss.length) throw new Error(`微信支付分账配置不完整：${miss.join('、')}`);
  if (!outOrderNo || !transactionId) throw new Error('完结分账需同时提供 outOrderNo 与 transactionId');
  const body = { transaction_id: transactionId };
  if (description) body.description = String(description).slice(0, 80);
  const apiPath = `/v3/profitsharing/orders/${encodeURIComponent(outOrderNo)}/finish`;
  return wt.requestV3(c, { method: 'POST', apiPath, body, fetchImpl: opts.fetchImpl, timeoutMs: opts.timeoutMs || DEFAULT_TIMEOUT_MS });
}

module.exports = {
  RECEIVER_TYPES,
  getShareConfig, missingFields, isConfigured, describeConfig,
  encryptName, normalizeReceiver, normalizeShareReceivers,
  addReceiver, removeReceiver, createShareOrder, queryShareOrder, finishShareOrder
};
