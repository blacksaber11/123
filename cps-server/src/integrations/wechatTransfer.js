'use strict';

/**
 * 微信支付「商家转账」打款通道（提现自动打款）。
 *
 * - 默认模式 mch-transfer：新版商家转账（POST /v3/fund-app/mch-transfer/transfer-bills），
 *   部分场景需要用户在小程序内确认收款（WAIT_USER_CONFIRM），由轮询/回调推进最终状态。
 * - 兼容模式 transfer-batches：旧版商家转账到零钱（POST /v3/transfer/batches）。
 * - 凭证全部来自环境变量（见 env.js wechatPay），模块只读不写；未配置时 isConfigured=false，
 *   自动打款任务会跳过，不影响现有手工打款流程。
 */
const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');

const DEFAULT_TIMEOUT_MS = 12000;
const STATE_SUCCESS = new Set(['SUCCESS']);
const STATE_FAILED = new Set(['FAIL', 'FAILED', 'CANCELLED']);

function getPayConfig(ctxOrConfig) {
  const cfg = ctxOrConfig && ctxOrConfig.config ? ctxOrConfig.config : (ctxOrConfig || {});
  const w = cfg.wechatPay || {};
  return {
    mchId: String(w.mchId || '').trim(),
    appId: String(w.appId || '').trim(),
    apiV3Key: String(w.apiV3Key || '').trim(),
    certSerialNo: String(w.certSerialNo || '').trim(),
    privateKey: String(w.privateKey || '').trim(),
    platformPublicKey: String(w.platformPublicKey || '').trim(),
    transferMode: String(w.transferMode || 'mch-transfer').trim(),
    transferSceneId: String(w.transferSceneId || '').trim(),
    notifyUrl: String(w.notifyUrl || '').trim(),
    sceneReportInfos: Array.isArray(w.sceneReportInfos) ? w.sceneReportInfos : [],
    userRecvPerception: String(w.userRecvPerception || '').trim(),
    apiBase: String(w.apiBase || 'https://api.mch.weixin.qq.com').trim().replace(/\/+$/, '')
  };
}

/** 自动打款所需配置缺失项（用于后台提示与开关校验） */
function missingFields(ctxOrConfig) {
  const c = getPayConfig(ctxOrConfig);
  const missing = [];
  if (!c.mchId) missing.push('WECHAT_PAY_MCH_ID（商户号）');
  if (!c.appId) missing.push('WECHAT_PAY_APP_ID（关联小程序 AppID）');
  if (!c.certSerialNo) missing.push('WECHAT_PAY_CERT_SERIAL（商户证书序列号）');
  if (!c.privateKey) missing.push('WECHAT_PAY_PRIVATE_KEY_PATH / WECHAT_PAY_PRIVATE_KEY（商户私钥）');
  if (!c.apiV3Key) missing.push('WECHAT_PAY_API_V3_KEY（APIv3 密钥）');
  if (!c.platformPublicKey) missing.push('WECHAT_PAY_PLATFORM_CERT_PATH / WECHAT_PAY_PLATFORM_PUBLIC_KEY（微信支付平台证书/公钥）');
  if (c.transferMode === 'mch-transfer' && !c.transferSceneId) missing.push('WECHAT_PAY_TRANSFER_SCENE_ID（转账场景 ID）');
  return missing;
}

function isConfigured(ctxOrConfig) {
  return missingFields(ctxOrConfig).length === 0;
}

/** 脱敏后的通道配置状态（后台展示用，不返回任何密钥内容） */
function describeConfig(ctxOrConfig) {
  const c = getPayConfig(ctxOrConfig);
  const missing = missingFields(ctxOrConfig);
  return {
    configured: missing.length === 0,
    missing,
    provider: 'wechat',
    transferMode: c.transferMode,
    mchId: c.mchId ? `${c.mchId.slice(0, 4)}****${c.mchId.slice(-4)}` : '',
    appId: c.appId,
    certSerialNo: c.certSerialNo ? `${c.certSerialNo.slice(0, 6)}****${c.certSerialNo.slice(-4)}` : '',
    transferSceneId: c.transferSceneId,
    notifyUrl: c.notifyUrl,
    hasPrivateKey: !!c.privateKey,
    hasApiV3Key: !!c.apiV3Key,
    hasPlatformPublicKey: !!c.platformPublicKey,
    apiBase: c.apiBase
  };
}

function nonceStr() {
  return crypto.randomBytes(16).toString('hex');
}

/** 生成微信支付 API v3 请求头（导出便于测试验签） */
function buildAuthHeaders({ mchId, certSerialNo, privateKey, method, urlPath, bodyText, timestamp, nonce }) {
  const ts = timestamp || Math.floor(Date.now() / 1000);
  const nonceValue = nonce || nonceStr();
  const message = `${method}\n${urlPath}\n${ts}\n${nonceValue}\n${bodyText || ''}\n`;
  const signature = crypto.createSign('RSA-SHA256').update(message, 'utf8').sign(privateKey, 'base64');
  return {
    Authorization: `WECHATPAY2-SHA256-RSA2048 mchid="${mchId}",nonce_str="${nonceValue}",signature="${signature}",timestamp="${ts}",serial_no="${certSerialNo}"`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'User-Agent': 'cps-platform/wechat-transfer'
  };
}

function parseResponseBody(text) {
  if (!text) return {};
  try { return JSON.parse(text); } catch { return { raw: String(text).slice(0, 300) }; }
}

async function requestV3(c, { method, apiPath, body, fetchImpl, timeoutMs }) {
  const url = `${c.apiBase}${apiPath}`;
  const bodyText = body === undefined ? '' : JSON.stringify(body);
  const headers = buildAuthHeaders({
    mchId: c.mchId, certSerialNo: c.certSerialNo, privateKey: c.privateKey,
    method, urlPath: apiPath, bodyText
  });
  // 显式指定标准语言头：Node 内置 fetch 默认的 Accept-Language 会被微信支付网关拒绝（406 / 连接 terminated）
  headers['Accept-Language'] = 'zh-CN';
  const ms = Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_TIMEOUT_MS;
  let res;
  let text;
  try {
    if (fetchImpl) {
      // 单测/注入场景沿用自己的 fetch 实现
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), ms);
      try {
        const r = await fetchImpl(url, { method, headers, ...(body === undefined ? {} : { body: bodyText }), signal: controller.signal });
        res = { ok: r.ok, status: r.status };
        text = await r.text();
      } finally {
        clearTimeout(timer);
      }
    } else {
      // 使用 Node 原生 https：Node 内置 fetch(undici) 请求微信支付网关会偶发 “terminated”，
      // 导致绑定分账接收方/商家转账直接失败；原生 https 连接稳定（含 TLS/keep-alive 与标准头）
      const u = new URL(url);
      const lib = u.protocol === 'http:' ? http : https;
      const payload = body === undefined ? null : bodyText;
      const reqHeaders = { ...headers };
      if (payload !== null) reqHeaders['Content-Length'] = Buffer.byteLength(payload);
      const r = await new Promise((resolve, reject) => {
        const req = lib.request({
          protocol: u.protocol,
          hostname: u.hostname,
          port: u.port || undefined,
          path: `${u.pathname}${u.search}`,
          method,
          headers: reqHeaders
        }, (resp) => {
          const chunks = [];
          resp.on('data', (d) => chunks.push(d));
          resp.on('end', () => resolve({
            ok: resp.statusCode >= 200 && resp.statusCode < 300,
            status: resp.statusCode,
            text: Buffer.concat(chunks).toString('utf8')
          }));
        });
        req.setTimeout(ms, () => {
          const e = new Error('timeout');
          e.name = 'AbortError';
          req.destroy(e);
        });
        req.on('error', reject);
        if (payload !== null && method !== 'GET' && method !== 'HEAD') req.write(payload);
        req.end();
      });
      res = { ok: r.ok, status: r.status };
      text = r.text;
    }
  } catch (e) {
    const err = new Error(e && e.name === 'AbortError' ? '微信支付请求超时' : `微信支付请求失败：${(e && e.message) || e}`);
    err.retryable = true;
    err.unknown = true;
    throw err;
  }
  const json = parseResponseBody(text);
  if (!res.ok) {
    const err = new Error(`微信支付接口错误（HTTP ${res.status}）：${json.message || json.code || String(text).slice(0, 120)}`);
    err.httpStatus = res.status;
    err.wechatCode = json.code || '';
    err.wechatMessage = json.message || '';
    // 4xx 中除超时/限流外视为明确拒绝（未受理），5xx/429 视为状态未知可重试
    err.permanent = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
    err.retryable = !err.permanent;
    err.notFound = res.status === 404;
    throw err;
  }
  return json;
}

function buildOutBillNo(withdraw) {
  const raw = String((withdraw && (withdraw.outBillNo || withdraw.id)) || '').trim();
  if (/^[A-Za-z0-9_-]{6,32}$/.test(raw)) return raw;
  return `wd${crypto.createHash('sha256').update(raw || String(Date.now())).digest('hex').slice(0, 24)}`;
}

/** 归一化微信转账状态：success / failed / processing */
function normalizeState(state) {
  const s = String(state || '').trim().toUpperCase();
  if (STATE_SUCCESS.has(s)) return 'success';
  if (STATE_FAILED.has(s)) return 'failed';
  return 'processing';
}

function normalizeCreateResult(json, outBillNo) {
  const state = json.state || json.batch_status || (json.detail_list && json.detail_list[0] && json.detail_list[0].detail_status) || 'PROCESSING';
  return {
    outBillNo: json.out_bill_no || json.out_batch_no || outBillNo,
    transferBillNo: json.transfer_bill_no || json.batch_id || json.transfer_batch_no || '',
    state: String(state).toUpperCase() === 'FINISHED' ? 'SUCCESS' : String(state).toUpperCase(),
    failReason: String(json.fail_reason || '').slice(0, 200),
    raw: json
  };
}

async function createTransfer(ctxOrConfig, { outBillNo, openid, amountCents, remark, fetchImpl, timeoutMs } = {}) {
  const c = getPayConfig(ctxOrConfig);
  const miss = missingFields({ wechatPay: c });
  if (miss.length) throw new Error(`微信商家转账配置不完整：${miss.join('、')}`);
  if (!outBillNo) throw new Error('缺少商户打款单号 outBillNo');
  if (!openid) throw new Error('用户缺少 openid，无法微信打款');
  const amount = Math.round(Number(amountCents));
  if (!Number.isInteger(amount) || amount <= 0) throw new Error('打款金额不合法');
  const note = String(remark || '推广佣金提现').slice(0, 30);
  if (c.transferMode === 'transfer-batches') {
    const detailNo = `${outBillNo}_d`;
    const body = {
      appid: c.appId,
      out_batch_no: outBillNo,
      batch_name: note.slice(0, 20),
      batch_remark: note,
      total_amount: amount,
      total_num: 1,
      transfer_detail_list: [{ out_detail_no: detailNo, transfer_amount: amount, transfer_remark: note, openid }]
    };
    if (c.notifyUrl) body.notify_url = c.notifyUrl;
    const json = await requestV3(c, { method: 'POST', apiPath: '/v3/transfer/batches', body, fetchImpl, timeoutMs });
    return normalizeCreateResult(json, outBillNo);
  }
  const body = {
    appid: c.appId,
    out_bill_no: outBillNo,
    transfer_scene_id: c.transferSceneId,
    openid,
    transfer_amount: amount,
    transfer_remark: note
  };
  if (c.notifyUrl) body.notify_url = c.notifyUrl;
  if (c.userRecvPerception) body.user_recv_perception = c.userRecvPerception;
  if (c.sceneReportInfos.length) body.transfer_scene_report_infos = c.sceneReportInfos;
  const json = await requestV3(c, { method: 'POST', apiPath: '/v3/fund-app/mch-transfer/transfer-bills', body, fetchImpl, timeoutMs });
  return normalizeCreateResult(json, outBillNo);
}

async function queryTransfer(ctxOrConfig, outBillNo, { fetchImpl, timeoutMs } = {}) {
  const c = getPayConfig(ctxOrConfig);
  const miss = missingFields({ wechatPay: c });
  if (miss.length) throw new Error(`微信商家转账配置不完整：${miss.join('、')}`);
  if (!outBillNo) throw new Error('缺少商户打款单号 outBillNo');
  if (c.transferMode === 'transfer-batches') {
    const apiPath = `/v3/transfer/batches/out-batch-no/${encodeURIComponent(outBillNo)}/details/out-detail-no/${encodeURIComponent(outBillNo + '_d')}`;
    const json = await requestV3(c, { method: 'GET', apiPath, fetchImpl, timeoutMs });
    const state = json.detail_status || json.status || 'PROCESSING';
    return {
      outBillNo: json.out_batch_no || outBillNo,
      transferBillNo: json.detail_id || json.batch_id || json.transfer_batch_no || '',
      state: String(state).toUpperCase(),
      failReason: String(json.fail_reason || '').slice(0, 200),
      raw: json
    };
  }
  const json = await requestV3(c, { method: 'GET', apiPath: `/v3/fund-app/mch-transfer/transfer-bills/out-bill-no/${encodeURIComponent(outBillNo)}`, fetchImpl, timeoutMs });
  return normalizeCreateResult(json, outBillNo);
}

function decryptNotifyResource(apiV3Key, resource) {
  if (!apiV3Key) throw new Error('未配置 APIv3 密钥，无法解密微信回调');
  const key = Buffer.from(apiV3Key, 'utf8');
  if (key.length !== 32) throw new Error('WECHAT_PAY_API_V3_KEY 长度必须为 32 位');
  const nonce = String(resource.nonce || '');
  const associatedData = String(resource.associated_data || '');
  const data = Buffer.from(String(resource.ciphertext || ''), 'base64');
  const authTag = data.subarray(data.length - 16);
  const encrypted = data.subarray(0, data.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(nonce, 'utf8'));
  decipher.setAuthTag(authTag);
  if (associatedData) decipher.setAAD(Buffer.from(associatedData, 'utf8'));
  const plain = Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
  return JSON.parse(plain);
}

function verifyNotifySignature(c, headers, rawBody) {
  const h = {};
  for (const [k, v] of Object.entries(headers || {})) h[String(k).toLowerCase()] = v;
  const timestamp = String(h['wechatpay-timestamp'] || '');
  const nonce = String(h['wechatpay-nonce'] || '');
  const signature = String(h['wechatpay-signature'] || '');
  if (!timestamp || !nonce || !signature) throw new Error('缺少微信支付回调签名头');
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) throw new Error('微信支付回调时间戳过期');
  if (!c.platformPublicKey) throw new Error('未配置微信支付平台证书/公钥，无法验签');
  const message = `${timestamp}\n${nonce}\n${rawBody || ''}\n`;
  const ok = crypto.createVerify('RSA-SHA256').update(message, 'utf8').verify(c.platformPublicKey, signature, 'base64');
  if (!ok) throw new Error('微信支付回调验签失败');
}

/** 解析并校验微信商家转账回调，返回统一的打款结果事件 */
function parseNotify(ctxOrConfig, headers, rawBody) {
  const c = getPayConfig(ctxOrConfig);
  verifyNotifySignature(c, headers, rawBody);
  const body = parseResponseBody(rawBody);
  if (!body || !body.resource) throw new Error('微信支付回调内容缺少 resource');
  const resource = decryptNotifyResource(c.apiV3Key, body.resource);
  if (resource.out_bill_no) {
    return {
      outBillNo: resource.out_bill_no,
      transferBillNo: resource.transfer_bill_no || '',
      state: String(resource.state || '').toUpperCase(),
      failReason: String(resource.fail_reason || '').slice(0, 200),
      raw: resource
    };
  }
  if (resource.out_batch_no) {
    const detail = Array.isArray(resource.detail_list) && resource.detail_list[0] ? resource.detail_list[0] : {};
    return {
      outBillNo: resource.out_batch_no,
      transferBillNo: detail.detail_id || resource.batch_id || '',
      state: String(detail.detail_status || resource.batch_status || '').toUpperCase(),
      failReason: String(detail.fail_reason || resource.fail_reason || '').slice(0, 200),
      raw: resource
    };
  }
  throw new Error('微信支付回调内容缺少商户单号');
}

module.exports = {
  getPayConfig, missingFields, isConfigured, describeConfig,
  buildAuthHeaders, buildOutBillNo, normalizeState, normalizeCreateResult, requestV3,
  createTransfer, queryTransfer, parseNotify, decryptNotifyResource
};
