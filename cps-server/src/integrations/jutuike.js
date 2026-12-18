'use strict';

/**
 * 聚推客联盟 API 客户端（服务端调用）。
 * 密钥只通过参数注入，不写入日志、错误信息或配置输出中。
 */

const DEFAULT_BASE_URL = process.env.JUTUIKE_API_BASE || 'https://api.jutuike.com';
const DEFAULT_TIMEOUT_MS = 15000;

function pad2(n) { return String(n).padStart(2, '0'); }

function formatDateTime(input) {
  if (input === undefined || input === null || input === '') return '';
  if (typeof input === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(input.trim())) return input.trim();
  const ms = typeof input === 'number' ? input : Date.parse(input);
  if (!Number.isFinite(ms)) throw new Error('时间格式不合法');
  const d = new Date(ms + 8 * 3600000);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
}

function parseDateTime(value) {
  if (!value) return null;
  const s = String(value).trim();
  const ms = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}/.test(s)
    ? Date.parse(s.replace(' ', 'T') + (/(?:Z|[+-]\d{2}:?\d{2})$/.test(s) ? '' : '+08:00'))
    : Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
}

function mapOrderStatus(status) {
  const n = Number(status);
  return ({ 0: 'unpaid', 1: 'paid', 2: 'pending_settle', 3: 'settled', 4: 'invalid' })[n] || 'unknown';
}

async function requestJson(path, params, opts = {}) {
  const baseUrl = (opts.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const url = new URL(path, baseUrl + '/');
  const method = String(opts.method || 'GET').toUpperCase();
  const entries = Object.entries(params || {}).filter(([, v]) => v !== undefined && v !== null && v !== '');
  const fetchImpl = opts.fetchImpl || fetch;
  let res;
  try {
    if (method === 'GET') {
      for (const [k, v] of entries) url.searchParams.set(k, String(v));
    }
    res = await fetchImpl(url.toString(), {
      method,
      headers: {
        Accept: 'application/json',
        ...(method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {})
      },
      body: method === 'POST' ? new URLSearchParams(entries).toString() : undefined,
      signal: AbortSignal.timeout(Math.max(1000, Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS))
    });
  } catch (e) {
    const reason = e && e.name === 'TimeoutError' ? '请求超时' : ((e && e.message) || '网络错误');
    const err = new Error(`聚推客接口请求失败：${reason}`);
    err.cause = e;
    throw err;
  }
  if (!res.ok) throw new Error(`聚推客接口 HTTP ${res.status}`);
  let json;
  try { json = await res.json(); } catch { throw new Error('聚推客接口返回非 JSON'); }
  if (!json || typeof json !== 'object') throw new Error('聚推客接口返回格式异常');
  if (Number(json.code) === 1) return { data: json.data, msg: json.msg || '' };
  if (Number(json.code) === 0 && /无数据|没有数据|暂无数据/.test(String(json.msg || ''))) {
    return { data: json.data, msg: json.msg || '', empty: true };
  }
  throw new Error(`聚推客接口错误：${String(json.msg || ('code ' + json.code)).slice(0, 180)}`);
}

function requireApiKey(apiKey) {
  if (!apiKey || typeof apiKey !== 'string') throw new Error('聚推客 API Key 未配置');
}

async function getCategories({ apiKey, ...opts } = {}) {
  requireApiKey(apiKey);
  const { data } = await requestJson('/union/act_category', { apikey: apiKey }, opts);
  return Array.isArray(data) ? data : [];
}

async function listActivities({ apiKey, page = 1, pageSize = 50, group, subId, ...opts } = {}) {
  requireApiKey(apiKey);
  const { data, empty } = await requestJson('/union/act_list', {
    apikey: apiKey, page, pageSize, group, sub_id: subId
  }, opts);
  if (empty) return { total: 0, page: Number(page) || 1, pageSize: Number(pageSize) || 50, lastPage: 1, items: [] };
  const d = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  return {
    total: Number(d.total) || 0,
    page: Number(d.current_page) || Number(page) || 1,
    pageSize: Number(d.per_page) || Number(pageSize) || 50,
    lastPage: Math.max(1, Number(d.last_page) || 1),
    items: Array.isArray(d.data) ? d.data : []
  };
}

async function generateLink({ apiKey, sid, actId, ...opts } = {}) {
  requireApiKey(apiKey);
  const id = Number(actId);
  if (!Number.isFinite(id) || id <= 0) throw new Error('活动 ID 不合法');
  const { data } = await requestJson('/union/act', {
    apikey: apiKey, sid: sid || 'suanli', act_id: id
  }, opts);
  return data || {};
}

async function getOrders({
  apiKey, startTime, endTime, queryType = 2, sid, brandId, status, orderSn, page = 1, pageSize = 50, ...opts
} = {}) {
  requireApiKey(apiKey);
  if (!startTime || !endTime) throw new Error('订单查询需要开始和结束时间');
  const { data, empty } = await requestJson('/union/orders', {
    apikey: apiKey,
    start_time: formatDateTime(startTime),
    end_time: formatDateTime(endTime),
    query_type: queryType,
    sid,
    brand_id: brandId,
    status,
    order_sn: orderSn,
    page,
    pageSize
  }, opts);
  if (empty || Array.isArray(data)) {
    const items = Array.isArray(data) ? data : [];
    return { total: items.length, page: Number(page) || 1, pageSize: Number(pageSize) || 50, lastPage: 1, items };
  }
  const d = data && typeof data === 'object' ? data : {};
  return {
    total: Number(d.total) || 0,
    page: Number(d.current_page) || Number(page) || 1,
    pageSize: Number(d.per_page) || Number(pageSize) || 50,
    lastPage: Math.max(1, Number(d.last_page) || 1),
    items: Array.isArray(d.data) ? d.data : []
  };
}

async function testConnection({ apiKey, sid, nowMs = Date.now(), ...opts } = {}) {
  const items = [];
  const summary = {};
  let ok = true;
  const add = (item, pass, detail) => { items.push({ item, ok: !!pass, detail }); if (!pass) ok = false; };

  try {
    const cats = await getCategories({ apiKey, ...opts });
    summary.categories = cats.length;
    add('API Key 鉴权 / 活动分类', cats.length > 0, `返回 ${cats.length} 个活动分类`);
  } catch (e) {
    add('API Key 鉴权 / 活动分类', false, e.message);
  }

  let firstAct = null;
  try {
    const list = await listActivities({ apiKey, page: 1, pageSize: 5, ...opts });
    summary.activities = list.total;
    firstAct = list.items[0] || null;
    add('活动 / 商品列表', true, `共 ${list.total} 个活动，本页返回 ${list.items.length} 个`);
  } catch (e) {
    add('活动 / 商品列表', false, e.message);
  }

  try {
    if (!firstAct) throw new Error('没有可用于转链测试的活动');
    const link = await generateLink({ apiKey, sid: sid || 'suanli', actId: firstAct.act_id, ...opts });
    const hasLink = !!(link && (link.h5 || link.long_h5 || link.we_app_info || link.miniCode));
    if (hasLink) summary.sampleActId = firstAct.act_id;
    add('活动转链', hasLink, hasLink ? `活动 ${firstAct.act_id} 转链成功` : '未返回推广链接');
  } catch (e) {
    add('活动转链', false, e.message);
  }

  try {
    const end = nowMs;
    const start = end - 3500000;
    const orders = await getOrders({
      apiKey, startTime: start, endTime: end, queryType: 2, page: 1, pageSize: 5, ...opts
    });
    summary.orders = orders.items.length;
    add('订单回传查询', true, orders.items.length ? `近 1 小时返回 ${orders.items.length} 条订单` : '接口连通，近 1 小时无订单');
  } catch (e) {
    add('订单回传查询', false, e.message);
  }

  return { ok, items, summary, testedAt: Date.now() };
}

module.exports = {
  DEFAULT_BASE_URL,
  formatDateTime,
  parseDateTime,
  mapOrderStatus,
  requestJson,
  getCategories,
  listActivities,
  generateLink,
  getOrders,
  testConnection
};
