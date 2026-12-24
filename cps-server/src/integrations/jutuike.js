'use strict';

/**
 * 聚推客联盟 API 客户端（服务端调用）。
 * 密钥只通过参数注入，不写入日志、错误信息或配置输出中。
 */

const DEFAULT_BASE_URL = process.env.JUTUIKE_API_BASE || 'https://api.jutuike.com';
const DEFAULT_ACT_BASE_URL = process.env.JUTUIKE_ACT_API_BASE || 'https://api.act.jutuike.com';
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
  try { json = await res.json(); } catch (e) {
    if (/Unexpected end|JSON input|empty/i.test(String((e && e.message) || ''))) {
      throw new Error('聚推客接口返回空内容（可能未开通该接口权限）');
    }
    throw new Error('聚推客接口返回非 JSON');
  }
  if (!json || typeof json !== 'object') throw new Error('聚推客接口返回格式异常');
  if (Number(json.code) === 1) return { data: json.data, msg: json.msg || '', raw: json };
  if (Number(json.code) === 0 && /无数据|没有数据|暂无数据/.test(String(json.msg || ''))) {
    return { data: json.data, msg: json.msg || '', raw: json, empty: true };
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

function requirePubId(pubId) {
  const id = String(pubId || '').replace(/[^\d]/g, '');
  if (!id) throw new Error('聚推客 pub_id 未配置');
  return id;
}

async function getEcommerceCategories({ pubId, source = 'jd', ...opts } = {}) {
  const id = requirePubId(pubId);
  const { data } = await requestJson('/union/goods_category', { pub_id: id, source }, {
    ...opts, baseUrl: opts.baseUrl || DEFAULT_ACT_BASE_URL
  });
  const list = [];
  if (Array.isArray(data)) {
    data.forEach((x, i) => {
      if (x && (x.id !== undefined || x.cat_id !== undefined)) {
        list.push({ id: Number(x.id !== undefined ? x.id : x.cat_id), name: String(x.name || x.cat_name || '') });
      } else if (typeof x === 'string') {
        list.push({ id: i + 1, name: x });
      }
    });
  } else if (data && typeof data === 'object') {
    for (const [k, v] of Object.entries(data)) {
      if (!/^\d+$/.test(k)) continue;
      list.push({ id: Number(k), name: String(v || '') });
    }
  }
  return list.filter(x => Number.isFinite(x.id) && x.id > 0);
}

async function listEcommerceGoods({ pubId, source = 'jd', cat = 1, page = 1, pageSize = 20, ...opts } = {}) {
  const id = requirePubId(pubId);
  const size = Math.max(10, Math.min(20, Number(pageSize) || 20));
  const { data, raw, empty } = await requestJson('/union/query_goods', {
    pub_id: id, source, cat, page, pageSize: size
  }, { ...opts, baseUrl: opts.baseUrl || DEFAULT_ACT_BASE_URL });
  const items = Array.isArray(data) ? data : [];
  const total = Number(raw && (raw.total_results || raw.total)) || items.length;
  return { items: empty ? [] : items, total, page: Number(page) || 1, pageSize: size };
}

async function searchEcommerceGoods({
  pubId, sid, keyword, source = 'jd', sort = 1, page = 1, pageSize = 20, ...opts
} = {}) {
  const id = requirePubId(pubId);
  const safeSid = requireSid(sid);
  const size = Math.max(10, Math.min(20, Number(pageSize) || 20));
  const { data, raw, empty } = await requestJson('/union/search', {
    pub_id: id, sid: safeSid, keyword, source, sort, page, pageSize: size
  }, { ...opts, baseUrl: opts.baseUrl || DEFAULT_ACT_BASE_URL });
  const items = Array.isArray(data) ? data : [];
  return { items: empty ? [] : items, total: Number(raw && (raw.total_results || raw.total)) || items.length };
}

function requireSid(sid) {
  const s = String(sid || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  if (!s) throw new Error('聚推客转链需要 sid');
  return s;
}

async function convertEcommerceGoods({ pubId, source = 'jd', goodsId, sid, kzUrl, ...opts } = {}) {
  const id = requirePubId(pubId);
  const gid = String(goodsId || '').trim();
  if (!gid) throw new Error('商品 goodsId 为空');
  const safeSid = requireSid(sid);
  const params = { pub_id: id, source, goodsId: gid, sid: safeSid };
  if (kzUrl !== undefined && kzUrl !== null && kzUrl !== '') params.kz_url = kzUrl;
  const { data } = await requestJson('/union/convert', params, {
    ...opts, baseUrl: opts.baseUrl || DEFAULT_ACT_BASE_URL
  });
  return data && typeof data === 'object' ? data : {};
}

// ===== 抖音精选联盟（挂载在聚推客 dyfx 接口，对应穿山甲电商联盟 CPS 商品池） =====

async function getDouyinEcCategories({ pubId, parentId = 0, ...opts } = {}) {
  const id = requirePubId(pubId);
  const { data, empty } = await requestJson('/dyfx/product_category', { pub_id: id, parent_id: parentId }, {
    ...opts, baseUrl: opts.baseUrl || DEFAULT_ACT_BASE_URL
  });
  if (empty || !Array.isArray(data)) return [];
  return data.map(x => ({ id: Number(x.id), name: String((x && x.name) || ''), level: Number(x.level) || 1 }))
    .filter(x => Number.isFinite(x.id) && x.id > 0);
}

async function searchDouyinEcGoods({
  pubId, page = 1, pageSize = 20, title, firstCid, searchType, sortType, ...opts
} = {}) {
  const id = requirePubId(pubId);
  const size = Math.max(10, Math.min(20, Number(pageSize) || 20));
  const { data, raw, empty } = await requestJson('/dyfx/product_search', {
    pub_id: id, page, page_size: size, title, first_cids: firstCid, search_type: searchType, sort_type: sortType
  }, { ...opts, baseUrl: opts.baseUrl || DEFAULT_ACT_BASE_URL });
  const items = Array.isArray(data) ? data : (data && Array.isArray(data.data) ? data.data : []);
  return { items: empty ? [] : items, total: Number(raw && (raw.total_results || raw.total)) || items.length, page: Number(page) || 1, pageSize: size };
}

async function convertDouyinEcGoods({ pubId, goodsId, sid, ...opts } = {}) {
  const id = requirePubId(pubId);
  const gid = String(goodsId || '').trim();
  if (!gid) throw new Error('商品 goodsId 为空');
  const safeSid = requireSid(sid);
  const { data } = await requestJson('/dyfx/product_privilege', {
    pub_id: id, product_url: gid, sid: safeSid
  }, { ...opts, baseUrl: opts.baseUrl || DEFAULT_ACT_BASE_URL });
  return data && typeof data === 'object' ? data : {};
}

// ===== 抖音团购（本地生活分销） =====

async function searchDouyinLocalProducts({
  apiKey, cityCode, latitude, longitude, cursor = '', count = 20,
  sortBy = 2, orderBy = 2, categoryId, keyWord, distanceMax, ...opts
} = {}) {
  requireApiKey(apiKey);
  const size = Math.max(1, Math.min(20, Number(count) || 20));
  const { data, empty } = await requestJson('/douyin/search_product_list', {
    apikey: apiKey, cursor, count: size, sort_by: sortBy, order_by: orderBy,
    city_code: cityCode, latitude, longitude, distance_max: distanceMax, category_id: categoryId, key_word: keyWord
  }, { ...opts, method: 'POST' });
  if (empty || !data || typeof data !== 'object') return { items: [], cursor: '', hasMore: false };
  const items = Array.isArray(data.product_list) ? data.product_list
    : (Array.isArray(data.list) ? data.list : (Array.isArray(data.data) ? data.data : []));
  return { items, cursor: data.cursor !== undefined && data.cursor !== null ? String(data.cursor) : '', hasMore: !!data.has_more };
}

async function getDouyinLocalProductDetail({ apiKey, productIds, ...opts } = {}) {
  requireApiKey(apiKey);
  const ids = Array.isArray(productIds) ? productIds.join(',') : String(productIds || '').trim();
  if (!ids) throw new Error('商品 ID 为空');
  const { data, empty } = await requestJson('/douyin/get_product_detail', {
    apikey: apiKey, product_id_list: ids
  }, { ...opts, method: 'POST' });
  return empty ? [] : (Array.isArray(data) ? data : []);
}

async function convertDouyinLocalProduct({ apiKey, productId, sid, ...opts } = {}) {
  requireApiKey(apiKey);
  const pid = String(productId || '').trim();
  if (!pid) throw new Error('商品 ID 为空');
  const safeSid = String(sid || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 20);
  if (!safeSid) throw new Error('转链需要 sid');
  const { data } = await requestJson('/douyin/command_parse_and_share', {
    apikey: apiKey, command: pid, sid: safeSid
  }, { ...opts, method: 'POST' });
  const info = (data && data.product_info && data.product_info.share_info)
    ? data.product_info.share_info
    : (data && data.share_info ? data.share_info : data);
  return info && typeof info === 'object' ? info : {};
}

async function getDouyinLifeOrders({
  apiKey, startTime, endTime, queryType = 1, orderId, page = 1, pageSize = 20, ...opts
} = {}) {
  requireApiKey(apiKey);
  if (!startTime || !endTime) throw new Error('订单查询需要开始和结束时间');
  const { data, empty } = await requestJson('/douyin/life_orders', {
    apikey: apiKey, start_time: formatDateTime(startTime), end_time: formatDateTime(endTime),
    query_type: queryType, item_order_id: orderId, page, pageSize
  }, { ...opts, method: 'POST' });
  if (empty || Array.isArray(data)) {
    const items = Array.isArray(data) ? data : [];
    return { total: items.length, page: Number(page) || 1, pageSize: Number(pageSize) || 20, lastPage: 1, items };
  }
  const d = data && typeof data === 'object' ? data : {};
  return {
    total: Number(d.total) || 0,
    page: Number(d.current_page) || Number(page) || 1,
    pageSize: Number(d.per_page) || Number(pageSize) || 20,
    lastPage: Math.max(1, Number(d.last_page) || 1),
    items: Array.isArray(d.data) ? d.data : []
  };
}

async function getDouyinLifeCities({ apiKey, ...opts } = {}) {
  requireApiKey(apiKey);
  const { data, empty } = await requestJson('/douyin/getCityInfo', { apikey: apiKey }, { ...opts, method: 'POST' });
  if (empty || !data || !Array.isArray(data.city_info)) return [];
  const out = [];
  for (const p of data.city_info) {
    for (const c of (p.city_list || [])) {
      out.push({ provinceId: String(p.province_id || ''), provinceName: p.province_name || '', cityId: String(c.city_id || ''), cityName: c.city_name || '' });
    }
  }
  return out;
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
  DEFAULT_ACT_BASE_URL,
  formatDateTime,
  parseDateTime,
  mapOrderStatus,
  requestJson,
  getCategories,
  listActivities,
  generateLink,
  getOrders,
  requirePubId,
  getEcommerceCategories,
  listEcommerceGoods,
  searchEcommerceGoods,
  convertEcommerceGoods,
  getDouyinEcCategories,
  searchDouyinEcGoods,
  convertDouyinEcGoods,
  searchDouyinLocalProducts,
  getDouyinLocalProductDetail,
  convertDouyinLocalProduct,
  getDouyinLifeOrders,
  getDouyinLifeCities,
  testConnection
};
