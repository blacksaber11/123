'use strict';

/**
 * 直连渠道订单查询适配器（拼多多 / 美团 / 淘宝 / 京东 / 飞猪 / 抖音电商 / 抖音生活服务 / 唯品会）。
 *
 * 说明：
 * - 每个适配器负责：构造官方开放平台订单查询请求（含签名）→ 解析响应列表 → 统一订单字段与状态。
 * - 统一状态：unpaid（未支付）/ paid（已支付）/ pending_settle（已确认收货/核销，待渠道结算）/
 *   settled（渠道已结算，平台收到推广费后发放金豆）/ invalid（失效/退款，触发冲正）。
 * - 接口地址默认使用官方开放平台网关，可通过环境变量（如 PDD_ORDER_API_BASE）或渠道文档
 *   config.orderApiBase 覆盖；拿到正式凭证后如官方文档字段有差异，只需调整本文件对应适配器的映射。
 * - 所有密钥字段由渠道配置加密存储，调用前在 channelSync 中解密为明文 config 传入。
 */
const crypto = require('node:crypto');

function md5Hex(text) {
  return crypto.createHash('md5').update(String(text), 'utf8').digest('hex');
}
function hmacSha256Hex(text, secret) {
  return crypto.createHmac('sha256', String(secret || '')).update(String(text), 'utf8').digest('hex');
}
function sortedConcat(params, exclude = []) {
  return Object.keys(params)
    .filter((k) => !exclude.includes(k) && params[k] !== undefined && params[k] !== null && params[k] !== '')
    .sort()
    .map((k) => `${k}${params[k]}`)
    .join('');
}
function sortedQuery(params, exclude = ['sign']) {
  return Object.keys(params)
    .filter((k) => !exclude.includes(k) && params[k] !== undefined && params[k] !== null && params[k] !== '')
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('&');
}
function pad2(n) { return String(n).padStart(2, '0'); }
function fmtTopTime(ms) {
  const d = new Date(Number(ms) + 8 * 3600000);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
}
function unixSec(ms) { return String(Math.floor(Number(ms) / 1000)); }
function toFenCents(v) { const n = Number(v); return Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0; }
function toYuanCents(v) { const n = Number(v); return Number.isFinite(n) ? Math.max(0, Math.round(n * 100)) : 0; }
function pickText(...vals) {
  for (const v of vals) if (v !== undefined && v !== null && String(v).trim() !== '') return String(v).trim();
  return '';
}
function clip(v, max = 160) { return String(v === undefined || v === null ? '' : v).trim().slice(0, max); }
function firstValid(...vals) {
  for (const v of vals) if (v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v))) return Number(v);
  return NaN;
}

async function readJson(res) {
  if (res && typeof res.text === 'function') {
    const txt = await res.text();
    if (!txt) return null;
    try { return JSON.parse(txt); } catch { return null; }
  }
  if (res && typeof res.json === 'function') {
    try { return await res.json(); } catch { return null; }
  }
  return res || null;
}

async function requestJson({ url, method = 'POST', headers = {}, body, fetchImpl, timeoutMs = 15000 }) {
  const f = fetchImpl || globalThis.fetch;
  if (typeof f !== 'function') throw new Error('当前运行环境不支持 fetch');
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await f(url, { method, headers, body, signal: controller ? controller.signal : undefined });
    const status = res && Number(res.status);
    const okFlag = res && res.ok === false ? false : true;
    const json = await readJson(res);
    if (!okFlag || (Number.isFinite(status) && status >= 400)) {
      throw new Error(`上游订单接口 HTTP ${Number.isFinite(status) ? status : 'ERROR'}`);
    }
    if (!json || typeof json !== 'object') throw new Error('上游订单接口返回非 JSON');
    return json;
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error('上游订单接口请求超时');
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 文本兜底识别统一状态（数字状态表未命中时使用） */
function mapStatusByText(text) {
  const t = String(text || '');
  if (!t) return null;
  if (/退款|失效|取消|关闭|失败|作废|异常/.test(t)) return 'invalid';
  if (/已结算|结算完成|已完成结算/.test(t)) return 'settled';
  if (/核销|确认收货|已收货|待结算|审核成功|已完成/.test(t)) return 'pending_settle';
  if (/已支付|已付款|已下单|付款成功/.test(t)) return 'paid';
  if (/未支付|待支付|待付款/.test(t)) return 'unpaid';
  return null;
}
function mapStatus(value, table, text) {
  const key = value === undefined || value === null ? '' : String(value);
  if (key !== '' && Object.prototype.hasOwnProperty.call(table, key)) return table[key];
  const byText = mapStatusByText(text);
  if (byText) return byText;
  return 'unpaid';
}

/* ============================================================
 * 各渠道适配器
 * ============================================================ */
const ADAPTERS = {
  pdd: {
    key: 'pdd',
    name: '拼多多（多多进宝）',
    endpoint: 'https://gw-api.pinduoduo.com/api/router',
    endpointEnv: 'PDD_ORDER_API_BASE',
    requiredFields: ['appKey', 'appSecret', 'pId'],
    amountUnit: 'fen',
    statusLabels: { 0: '未支付', 1: '已支付', 2: '已成团', 3: '确认收货', 4: '审核成功', 5: '审核失败', 8: '已失效', 10: '待结算', 11: '已结算' },
    note: '调用 pdd.ddk.order.list.increment.get 按更新时间增量拉单，MD5 签名；custom_parameters 透传 click_token 归因，p_id 兜底',
    async fetchOrders({ config, startMs, endMs, page, pageSize, endpoint, fetchImpl, timeoutMs }) {
      const params = {
        type: 'pdd.ddk.order.list.increment.get',
        client_id: config.appKey,
        timestamp: unixSec(Date.now()),
        data_type: 'JSON',
        start_update_time: unixSec(startMs),
        end_update_time: unixSec(endMs),
        page: String(page),
        page_size: String(pageSize)
      };
      params.sign = md5Hex(`${config.appSecret}${sortedConcat(params)}${config.appSecret}`).toUpperCase();
      const json = await requestJson({
        url: endpoint || this.endpoint,
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(params).toString(),
        fetchImpl, timeoutMs
      });
      if (json.error_response) throw new Error(`拼多多接口错误：${json.error_response.message || json.error_response.error_msg || json.error_response.error_code || 'UNKNOWN'}`);
      const resp = json.order_list_get_response || {};
      const items = Array.isArray(resp.order_list) ? resp.order_list : [];
      const total = Number(resp.total_count);
      return { items, hasMore: Number.isFinite(total) ? page * pageSize < total : items.length >= pageSize, raw: json };
    },
    normalizeOrder(raw) {
      const statusRaw = raw.order_status;
      const statusText = pickText(raw.order_status_desc, raw.order_status_str, this.statusLabels[statusRaw]);
      const unit = this.amountUnit;
      return {
        orderSn: clip(raw.order_sn, 80),
        statusRaw,
        statusText,
        status: mapStatus(statusRaw, { 0: 'unpaid', 1: 'paid', 2: 'paid', 3: 'pending_settle', 4: 'pending_settle', 5: 'invalid', 8: 'invalid', 10: 'pending_settle', 11: 'settled' }, statusText),
        payCents: unit === 'fen' ? toFenCents(raw.pay_amount) : toYuanCents(raw.pay_amount),
        orderCents: unit === 'fen' ? toFenCents(raw.order_amount) : toYuanCents(raw.order_amount),
        commissionCents: unit === 'fen' ? toFenCents(firstValid(raw.promotion_amount, raw.estimated_commission)) : toYuanCents(firstValid(raw.promotion_amount, raw.estimated_commission)),
        title: clip(raw.goods_name, 160),
        productRef: clip(raw.goods_id, 80),
        clickToken: clip(raw.custom_parameters, 120),
        sid: clip(raw.p_id, 120),
        createTime: raw.create_time || null,
        payTime: raw.pay_time || raw.create_time || null,
        settleTime: raw.settle_time || null,
        invalidReason: statusText && mapStatusByText(statusText) === 'invalid' ? statusText : '',
        raw
      };
    },
    async generateLink({ config, product, clickToken, endpoint, fetchImpl, timeoutMs }) {
      const goodsId = clip(product && (product.platformItemId || product.itemId || product.externalId || product.productId), 80);
      if (!goodsId) throw new Error('商品缺少拼多多 goods_id（请在商品管理填写 platformItemId）');
      const params = {
        type: 'pdd.ddk.goods.promotion.url.generate',
        client_id: config.appKey,
        timestamp: unixSec(Date.now()),
        data_type: 'JSON',
        p_id: config.pId,
        goods_id_list: JSON.stringify([String(goodsId)]),
        custom_parameters: String(clickToken || '').slice(0, 64),
        generate_short_url: 'true'
      };
      params.sign = md5Hex(`${config.appSecret}${sortedConcat(params)}${config.appSecret}`).toUpperCase();
      const json = await requestJson({
        url: endpoint || this.endpoint,
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(params).toString(),
        fetchImpl, timeoutMs
      });
      if (json.error_response) throw new Error(`拼多多接口错误：${json.error_response.message || json.error_response.error_msg || json.error_response.error_code || 'UNKNOWN'}`);
      const resp = json.goods_promotion_url_generate_response || {};
      const list = Array.isArray(resp.goods_promotion_url_list) ? resp.goods_promotion_url_list : [];
      const item = list[0] || {};
      const weApp = item.we_app_info || item.weapp_info || null;
      const url = pickText(item.mobile_short_url, item.mobile_url, item.short_url, item.url);
      if (!weApp && !url) throw new Error('拼多多未返回可用推广链接（请检查 p_id 与商品 ID）');
      return { linkMode: weApp ? 'mini_program' : 'h5', weAppInfo: weApp, url, h5: url, deeplink: '', raw: json };
    },
    productPlatform: '拼多多',
    productScene: 'ec',
    async fetchProducts({ config, page, pageSize, endpoint, fetchImpl, timeoutMs }) {
      const params = {
        type: 'pdd.ddk.goods.search',
        client_id: config.appKey,
        timestamp: unixSec(Date.now()),
        data_type: 'JSON',
        page: String(page),
        page_size: String(pageSize),
        sort_type: '0'
      };
      params.sign = md5Hex(`${config.appSecret}${sortedConcat(params)}${config.appSecret}`).toUpperCase();
      const json = await requestJson({
        url: endpoint || this.endpoint,
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(params).toString(),
        fetchImpl, timeoutMs
      });
      if (json.error_response) throw new Error(`拼多多接口错误：${json.error_response.message || json.error_response.error_msg || json.error_response.error_code || 'UNKNOWN'}`);
      const resp = json.goods_search_response || {};
      const items = Array.isArray(resp.goods_list) ? resp.goods_list : [];
      const total = Number(resp.total_count);
      return { items, hasMore: Number.isFinite(total) ? page * pageSize < total : items.length >= pageSize, raw: json };
    },
    normalizeProduct(raw) {
      const externalId = clip(raw.goods_id, 80);
      const price = toFenCents(firstValid(raw.min_group_price, raw.min_normal_price));
      const orig = toFenCents(firstValid(raw.min_normal_price, raw.market_price, raw.min_group_price));
      const rate = firstValid(raw.promotion_rate, raw.predict_promotion_rate, 0);
      const commission = Math.max(0, Math.round(price * (Number.isFinite(rate) ? rate : 0) / 1000));
      return {
        externalId,
        title: clip(raw.goods_name, 160),
        spec: clip(raw.goods_desc || '', 80),
        priceCents: price,
        origPriceCents: Math.max(price, orig),
        couponCents: toFenCents(raw.coupon_discount),
        commissionCents: commission,
        imageUrl: clip(raw.goods_thumbnail_url || raw.goods_image_url || '', 500),
        category: clip(raw.opt_name || raw.cat_name || '', 60),
        sold: clip(raw.sales_tip || '', 40)
      };
    }
  },

  meituan: {
    key: 'meituan',
    name: '美团联盟',
    endpoint: 'https://media.meituan.com/cps_open/common/api/v1/query_order',
    endpointEnv: 'MEITUAN_ORDER_API_BASE',
    requiredFields: ['appKey', 'secret', 'sid'],
    amountUnit: 'yuan',
    statusLabels: { 0: '未支付', 1: '已支付', 2: '已到店待核销', 3: '已核销待结算', 4: '已结算', 5: '已退款', 6: '已失效' },
    note: '调用 query_order 按 sid 分页查询订单；appkey + secret 签名；sid 归因，金额单位元',
    async fetchOrders({ config, startMs, endMs, page, pageSize, endpoint, fetchImpl, timeoutMs }) {
      const params = {
        appkey: config.appKey,
        sid: config.sid || '',
        timestamp: unixSec(Date.now()),
        startTime: String(Math.floor(Number(startMs))),
        endTime: String(Math.floor(Number(endMs))),
        page: String(page),
        size: String(pageSize)
      };
      params.sign = md5Hex(`${sortedQuery(params, ['sign'])}&secret=${config.secret}`).toUpperCase();
      const json = await requestJson({
        url: endpoint || this.endpoint,
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(params).toString(),
        fetchImpl, timeoutMs
      });
      if (json.code !== undefined && Number(json.code) !== 0 && Number(json.code) !== 200) {
        throw new Error(`美团接口错误：${json.msg || json.message || json.code}`);
      }
      const data = json.data || json;
      const items = Array.isArray(data) ? data : (data.list || data.orders || data.orderList || []);
      const total = Number(data.total !== undefined ? data.total : data.totalCount);
      return { items, hasMore: Number.isFinite(total) ? page * pageSize < total : items.length >= pageSize, raw: json };
    },
    normalizeOrder(raw) {
      const statusRaw = firstValid(raw.status, raw.orderStatus, raw.order_status);
      const statusText = pickText(raw.statusDesc, raw.status_desc, raw.orderStatusDesc, this.statusLabels[statusRaw]);
      return {
        orderSn: clip(pickText(raw.orderId, raw.order_id, raw.orderSn, raw.order_sn), 80),
        statusRaw: Number.isFinite(statusRaw) ? statusRaw : pickText(raw.status, raw.orderStatus),
        statusText,
        status: mapStatus(Number.isFinite(statusRaw) ? statusRaw : pickText(raw.status, raw.orderStatus), { 0: 'unpaid', 1: 'paid', 2: 'paid', 3: 'pending_settle', 4: 'settled', 5: 'invalid', 6: 'invalid' }, statusText),
        payCents: toYuanCents(pickText(raw.payPrice, raw.pay_price, raw.payAmount, raw.pay_amount)),
        orderCents: toYuanCents(pickText(raw.orderPrice, raw.order_price, raw.totalPrice, raw.total_price)),
        commissionCents: toYuanCents(pickText(raw.commission, raw.cpsCommission, raw.cps_commission, raw.fee, raw.profit)),
        title: clip(pickText(raw.productName, raw.product_name, raw.title, raw.dealTitle, raw.deal_title), 160),
        productRef: clip(pickText(raw.productId, raw.product_id, raw.dealId, raw.deal_id), 80),
        clickToken: clip(pickText(raw.clickToken, raw.click_token, raw.customParams, raw.custom_params), 120),
        sid: clip(pickText(raw.sid, raw.sidList), 120),
        createTime: pickText(raw.orderTime, raw.order_time, raw.createTime, raw.create_time) || null,
        payTime: pickText(raw.payTime, raw.pay_time, raw.orderTime, raw.order_time) || null,
        settleTime: pickText(raw.settleTime, raw.settle_time) || null,
        invalidReason: mapStatusByText(statusText) === 'invalid' ? statusText : '',
        raw
      };
    }
  },

  taobao: {
    key: 'taobao',
    name: '淘宝联盟',
    endpoint: 'https://eco.taobao.com/router/rest',
    endpointEnv: 'TAOBAO_ORDER_API_BASE',
    requiredFields: ['appKey', 'appSecret', 'pid'],
    amountUnit: 'yuan',
    statusLabels: { 1: '已付款', 2: '已收货', 3: '已结算', 4: '已失效', 12: '已失效' },
    note: 'TOP 网关调用 taobao.tbk.sc.order.details.get（按订单更新时间），MD5 签名；adzone_id / pid 归因',
    async fetchOrders({ config, startMs, endMs, page, pageSize, endpoint, fetchImpl, timeoutMs }) {
      const params = {
        method: 'taobao.tbk.sc.order.details.get',
        app_key: config.appKey,
        timestamp: fmtTopTime(Date.now()),
        format: 'json',
        v: '2.0',
        sign_method: 'md5',
        start_time: fmtTopTime(startMs),
        end_time: fmtTopTime(endMs),
        page_no: String(page),
        page_size: String(pageSize)
      };
      if (config.adzoneId) params.adzone_id = String(config.adzoneId);
      params.sign = md5Hex(`${config.appSecret}${sortedConcat(params, ['sign'])}${config.appSecret}`).toUpperCase();
      const json = await requestJson({
        url: endpoint || this.endpoint,
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(params).toString(),
        fetchImpl, timeoutMs
      });
      if (json.error_response) throw new Error(`淘宝接口错误：${json.error_response.msg || json.error_response.sub_msg || json.error_response.code}`);
      const respKey = Object.keys(json).find((k) => k.endsWith('_response')) || 'tbk_sc_order_details_get_response';
      const resp = json[respKey] || {};
      const data = resp.data || resp;
      const items = Array.isArray(data.results) ? data.results : (Array.isArray(data.list) ? data.list : []);
      const hasMore = data.has_next === true || data.hasNext === true || items.length >= pageSize;
      return { items, hasMore, raw: json };
    },
    normalizeOrder(raw) {
      const subs = Array.isArray(raw.orders) ? raw.orders : [];
      const sum = (fn) => subs.reduce((s, o) => s + (Number(fn(o)) || 0), 0);
      const payYuan = firstValid(raw.pay_price, raw.alipay_total_price, sum((o) => o.pay_price));
      const commissionYuan = firstValid(
        raw.pub_share_pre_fee, raw.tk_total_commission, raw.commission_fee,
        sum((o) => pickText(o.pub_share_pre_fee, o.tk_commission_fee, o.pub_share_fee, o.commission_fee))
      );
      const statusRaw = raw.tk_status;
      const statusText = pickText(raw.tk_status_desc, raw.status_desc, this.statusLabels[statusRaw]);
      return {
        orderSn: clip(pickText(raw.trade_id, raw.trade_parent_id, raw.order_id), 80),
        statusRaw,
        statusText,
        status: mapStatus(statusRaw, { 1: 'paid', 2: 'pending_settle', 3: 'settled', 4: 'invalid', 12: 'invalid' }, statusText),
        payCents: toYuanCents(payYuan),
        orderCents: toYuanCents(pickText(raw.total_amount, raw.pay_price)),
        commissionCents: Number.isFinite(Number(commissionYuan)) ? toYuanCents(commissionYuan) : 0,
        title: clip(pickText(raw.item_title, subs[0] && subs[0].item_title, raw.title), 160),
        productRef: clip(pickText(raw.num_iid, subs[0] && (subs[0].num_iid || subs[0].item_id), raw.item_id), 80),
        clickToken: clip(pickText(raw.relation_id, raw.external_id, raw.sub_pid), 120),
        sid: clip(pickText(raw.adzone_id, raw.pid, raw.sub_pid), 120),
        createTime: pickText(raw.tk_create_time, raw.create_time, raw.createTime) || null,
        payTime: pickText(raw.tk_pay_time, raw.pay_time, raw.payTime) || null,
        settleTime: pickText(raw.tk_earning_time, raw.settle_time, raw.earning_time) || null,
        invalidReason: mapStatusByText(statusText) === 'invalid' ? statusText : '',
        raw
      };
    },
    async generateLink({ config, product, endpoint, fetchImpl, timeoutMs }) {
      const itemId = clip(product && (product.platformItemId || product.itemId || product.externalId), 80);
      if (!/^\d{5,}$/.test(itemId)) throw new Error('商品缺少淘宝 itemId（请在商品管理填写 platformItemId）');
      const adzoneId = clip(config.adzoneId, 40);
      if (!adzoneId) throw new Error('淘宝联盟 adzoneId 未配置，无法生成带推广位的链接');
      const base = { app_key: config.appKey, timestamp: fmtTopTime(Date.now()), format: 'json', v: '2.0', sign_method: 'md5' };
      const signAndPost = async (method, extra) => {
        const params = { method, ...base, ...extra };
        params.sign = md5Hex(`${config.appSecret}${sortedConcat(params, ['sign'])}${config.appSecret}`).toUpperCase();
        const json = await requestJson({
          url: endpoint || this.endpoint,
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams(params).toString(),
          fetchImpl, timeoutMs
        });
        if (json.error_response) throw new Error(`淘宝接口错误：${json.error_response.msg || json.error_response.sub_msg || json.error_response.code}`);
        return json;
      };
      const convJson = await signAndPost('taobao.tbk.item.convert', { num_iids: itemId, adzone_id: adzoneId, platform: '2' });
      const convResp = convJson.tbk_item_convert_response || {};
      const rawResults = convResp.results && (convResp.results.n_tbk_item || convResp.results);
      const first = Array.isArray(rawResults) ? rawResults[0] : rawResults;
      const clickUrl = pickText(first && first.click_url, first && first.coupon_click_url);
      if (!clickUrl) throw new Error('淘宝联盟转链未返回 click_url（请检查 adzoneId 与 pid 是否匹配）');
      const tpwdJson = await signAndPost('taobao.tbk.tpwd.create', { url: clickUrl, text: clip(product && product.title, 60) || '商品优惠' });
      const tpwdResp = tpwdJson.tbk_tpwd_create_response || {};
      let model = tpwdResp.data && tpwdResp.data.model;
      if (typeof model === 'string') { try { model = JSON.parse(model); } catch { model = null; } }
      const tpwd = pickText(model && model.tpwd, model && model.tao_words, tpwdResp.model);
      const shortUrl = pickText(model && model.short_url, model && model.click_url, clickUrl);
      if (!tpwd) throw new Error('淘宝联盟淘口令生成未返回 tpwd');
      return { linkMode: 'copy_code', tpwd, copyCode: tpwd, url: shortUrl, h5: shortUrl, clickUrl, deeplink: '', raw: { convert: convJson, tpwd: tpwdJson } };
    },
    productPlatform: '淘宝',
    productScene: 'ec',
    async fetchProducts({ config, page, pageSize, endpoint, fetchImpl, timeoutMs }) {
      const adzoneId = clip(config.adzoneId, 40);
      if (!adzoneId) throw new Error('淘宝联盟 adzoneId 未配置，无法同步商品');
      const params = {
        method: 'taobao.tbk.dg.material.optional',
        app_key: config.appKey,
        timestamp: fmtTopTime(Date.now()),
        format: 'json',
        v: '2.0',
        sign_method: 'md5',
        adzone_id: adzoneId,
        page_no: String(page),
        page_size: String(pageSize),
        sort: 'tk_rate_des'
      };
      if (config.productKeyword) params.q = clip(config.productKeyword, 60);
      params.sign = md5Hex(`${config.appSecret}${sortedConcat(params, ['sign'])}${config.appSecret}`).toUpperCase();
      const json = await requestJson({
        url: endpoint || this.endpoint,
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(params).toString(),
        fetchImpl, timeoutMs
      });
      if (json.error_response) throw new Error(`淘宝接口错误：${json.error_response.msg || json.error_response.sub_msg || json.error_response.code}`);
      const resp = json.tbk_dg_material_optional_response || {};
      const resultList = resp.result_list || {};
      const mapData = resultList.map_data || resultList.n_tbk_dg_material_optional || resultList;
      const items = Array.isArray(mapData) ? mapData : [];
      const total = Number(resp.total_results !== undefined ? resp.total_results : resp.totalResults);
      return { items, hasMore: Number.isFinite(total) ? page * pageSize < total : items.length >= pageSize, raw: json };
    },
    normalizeProduct(raw) {
      const externalId = clip(pickText(raw.item_id, raw.num_iid, raw.itemId), 80);
      const price = toYuanCents(firstValid(raw.zk_final_price, raw.reserve_price, raw.jdd_price, 0));
      const orig = toYuanCents(firstValid(raw.reserve_price, raw.zk_final_price, 0));
      const coupon = toYuanCents(firstValid(raw.coupon_amount, 0));
      // 佣金比例字段按百分比解析（如 3.5 表示 3.5%），联调后如官方口径不同只需调整此处
      const pct = firstValid(raw.commission_rate, raw.income_rate, 0);
      const commission = Math.max(0, Math.round(price * (Number.isFinite(pct) ? pct : 0) / 100));
      return {
        externalId,
        title: clip(pickText(raw.title, raw.short_title, raw.item_title), 160),
        spec: '',
        priceCents: price,
        origPriceCents: Math.max(price, orig),
        couponCents: coupon,
        commissionCents: commission,
        imageUrl: clip(pickText(raw.pict_url, raw.pic_url, raw.item_pic), 500),
        category: clip(pickText(raw.category_name, raw.level_one_category_name, ''), 60),
        sold: clip(pickText(raw.volume, raw.shop_title, ''), 40)
      };
    }
  },

  jd: {
    key: 'jd',
    name: '京东联盟',
    endpoint: 'https://router.jd.com/api',
    endpointEnv: 'JD_ORDER_API_BASE',
    requiredFields: ['appKey', 'appSecret', 'unionId'],
    amountUnit: 'yuan',
    statusLabels: { 15: '待结算', 16: '已结算', 17: '已付款', 18: '已完成' },
    note: '调用 jd.union.open.order.query，360buy_param_json 传参，MD5 签名；subUnionId / positionId 归因',
    async fetchOrders({ config, startMs, endMs, page, pageSize, endpoint, fetchImpl, timeoutMs }) {
      const orderReq = {
        pageIndex: page,
        pageSize,
        type: 1,
        startTime: fmtTopTime(startMs),
        endTime: fmtTopTime(endMs)
      };
      const params = {
        method: 'jd.union.open.order.query',
        app_key: config.appKey,
        timestamp: fmtTopTime(Date.now()),
        v: '1.0',
        sign_method: 'md5',
        '360buy_param_json': JSON.stringify({ orderReq })
      };
      params.sign = md5Hex(`${config.appSecret}${sortedConcat(params, ['sign'])}${config.appSecret}`).toUpperCase();
      const json = await requestJson({
        url: endpoint || this.endpoint,
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(params).toString(),
        fetchImpl, timeoutMs
      });
      if (json.error_response) throw new Error(`京东接口错误：${json.error_response.msg || json.error_response.code}`);
      let payload = json.jd_union_open_order_query_responce || json.jd_union_open_order_query_response || json;
      let qr = payload && (payload.queryResult || payload.result);
      if (typeof qr === 'string') { try { qr = JSON.parse(qr); } catch { qr = null; } }
      if (!qr && payload && (Array.isArray(payload.data) || Array.isArray(payload.list))) qr = payload;
      const items = Array.isArray(qr) ? qr : ((qr && (qr.data || qr.list || qr.orderList)) || []);
      const total = qr && Number(qr.totalCount !== undefined ? qr.totalCount : qr.total);
      return { items, hasMore: Number.isFinite(total) ? page * pageSize < total : items.length >= pageSize, raw: json };
    },
    normalizeOrder(raw) {
      const statusRaw = firstValid(raw.validCode, raw.valid_code, raw.orderStatus);
      const statusText = pickText(raw.validCodeDesc, raw.valid_code_desc, raw.statusDesc, this.statusLabels[statusRaw]);
      return {
        orderSn: clip(pickText(raw.orderId, raw.order_id, raw.orderSn, raw.order_sn), 80),
        statusRaw: Number.isFinite(statusRaw) ? statusRaw : pickText(raw.validCode, raw.orderStatus),
        statusText,
        status: mapStatus(Number.isFinite(statusRaw) ? statusRaw : pickText(raw.validCode, raw.orderStatus), { 15: 'pending_settle', 16: 'settled', 17: 'paid', 18: 'pending_settle' }, statusText),
        payCents: toYuanCents(pickText(raw.payPrice, raw.pay_price, raw.estimateFee, raw.orderPrice)),
        orderCents: toYuanCents(pickText(raw.orderPrice, raw.order_price, raw.payPrice, raw.pay_price)),
        commissionCents: toYuanCents(pickText(raw.actualCosPrice, raw.actual_cos_price, raw.estimateCosPrice, raw.estimate_cos_price, raw.commission)),
        title: clip(pickText(raw.skuName, raw.sku_name, raw.productName, raw.product_name), 160),
        productRef: clip(pickText(raw.skuId, raw.sku_id), 80),
        clickToken: clip(pickText(raw.subUnionId, raw.sub_union_id, raw.ext1), 120),
        sid: clip(pickText(raw.positionId, raw.position_id, raw.unionId, raw.union_id), 120),
        createTime: pickText(raw.orderTime, raw.order_time) || null,
        payTime: pickText(raw.payTime, raw.pay_time, raw.orderTime) || null,
        settleTime: pickText(raw.finishTime, raw.finish_time, raw.settleTime) || null,
        invalidReason: mapStatusByText(statusText) === 'invalid' ? statusText : '',
        raw
      };
    },
    async generateLink({ config, product, clickToken, promoterId, endpoint, fetchImpl, timeoutMs }) {
      const skuId = clip(product && (product.platformItemId || product.itemId || product.externalId), 80);
      if (!/^\d{5,}$/.test(skuId)) throw new Error('商品缺少京东 SKU ID（请在商品管理填写 platformItemId）');
      const promotionCodeReq = {
        materialId: `https://item.jd.com/${skuId}.html`,
        subUnionId: clip(promoterId || clickToken || config.subUnionId || '', 64)
      };
      if (config.positionId) promotionCodeReq.positionId = Number(config.positionId) || config.positionId;
      const params = {
        method: 'jd.union.open.promotion.bysubunionid.get',
        app_key: config.appKey,
        timestamp: fmtTopTime(Date.now()),
        v: '1.0',
        sign_method: 'md5',
        '360buy_param_json': JSON.stringify({ promotionCodeReq })
      };
      params.sign = md5Hex(`${config.appSecret}${sortedConcat(params, ['sign'])}${config.appSecret}`).toUpperCase();
      const json = await requestJson({
        url: endpoint || this.endpoint,
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(params).toString(),
        fetchImpl, timeoutMs
      });
      if (json.error_response) throw new Error(`京东接口错误：${json.error_response.msg || json.error_response.code}`);
      const payload = json.jd_union_open_promotion_bysubunionid_get_responce || json.jd_union_open_promotion_bysubunionid_get_response || json;
      let qr = payload.getResult || payload.queryResult || payload.result;
      if (typeof qr === 'string') { try { qr = JSON.parse(qr); } catch { qr = null; } }
      if (qr && qr.code !== undefined && Number(qr.code) !== 200) throw new Error(`京东接口错误：${qr.message || qr.code}`);
      const data = qr && (Array.isArray(qr.data) ? qr.data[0] : qr.data);
      const url = pickText(data && data.clickURL, data && data.clickUrl, data && data.shortURL, data && data.shortUrl);
      if (!url) throw new Error('京东未返回可用推广链接（请检查 unionId 与推广位配置）');
      return { linkMode: 'h5', url, h5: url, deeplink: '', raw: json };
    },
    productPlatform: '京东',
    productScene: 'ec',
    async fetchProducts({ config, page, pageSize, endpoint, fetchImpl, timeoutMs }) {
      const goodsReqDTO = { pageIndex: page, pageSize, sortName: 'inOrderCount30Days', sort: 'desc' };
      if (config.productKeyword) goodsReqDTO.keyword = clip(config.productKeyword, 60);
      const params = {
        method: 'jd.union.open.goods.query',
        app_key: config.appKey,
        timestamp: fmtTopTime(Date.now()),
        v: '1.0',
        sign_method: 'md5',
        '360buy_param_json': JSON.stringify({ goodsReqDTO })
      };
      params.sign = md5Hex(`${config.appSecret}${sortedConcat(params, ['sign'])}${config.appSecret}`).toUpperCase();
      const json = await requestJson({
        url: endpoint || this.endpoint,
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(params).toString(),
        fetchImpl, timeoutMs
      });
      if (json.error_response) throw new Error(`京东接口错误：${json.error_response.msg || json.error_response.code}`);
      const payload = json.jd_union_open_goods_query_responce || json.jd_union_open_goods_query_response || json;
      let qr = payload.queryResult || payload.getResult || payload.result;
      if (typeof qr === 'string') { try { qr = JSON.parse(qr); } catch { qr = null; } }
      if (qr && qr.code !== undefined && Number(qr.code) !== 200) throw new Error(`京东接口错误：${qr.message || qr.code}`);
      const items = qr && Array.isArray(qr.data) ? qr.data : [];
      const total = qr && Number(qr.totalCount);
      return { items, hasMore: Number.isFinite(total) ? page * pageSize < total : items.length >= pageSize, raw: json };
    },
    normalizeProduct(raw) {
      const externalId = clip(pickText(raw.skuId, raw.sku_id), 80);
      const priceInfo = raw.priceInfo || raw.price_info || {};
      const couponInfo = raw.couponInfo || raw.coupon_info || {};
      const commissionInfo = raw.commissionInfo || raw.commission_info || {};
      const price = toYuanCents(firstValid(priceInfo.price, priceInfo.lowestPrice, raw.price, 0));
      const orig = toYuanCents(firstValid(priceInfo.lowestPrice, priceInfo.price, raw.price, 0));
      const couponList = Array.isArray(couponInfo.couponList) ? couponInfo.couponList : [];
      const couponYuan = couponList.reduce((s, c) => s + (Number(c.discount) || 0), 0);
      // 佣金比例 commissionShare 按百分比解析（如 3.5 表示 3.5%），联调后按官方口径校准
      const pct = firstValid(commissionInfo.commissionShare, raw.commissionShare, 0);
      const commission = Math.max(0, Math.round(price * (Number.isFinite(pct) ? pct : 0) / 100));
      return {
        externalId,
        title: clip(pickText(raw.skuName, raw.sku_name), 160),
        spec: '',
        priceCents: price,
        origPriceCents: Math.max(price, orig),
        couponCents: toYuanCents(couponYuan),
        commissionCents: commission,
        imageUrl: clip(pickText(raw.imageInfo && raw.imageInfo.imageList && raw.imageInfo.imageList[0] && raw.imageInfo.imageList[0].url, raw.imageUrl, ''), 500),
        category: clip(pickText(raw.categoryInfo && raw.categoryInfo.cid1Name, raw.owner, ''), 60),
        sold: clip(pickText(raw.inOrderCount30Days, ''), 40)
      };
    }
  },

  fliggy: {
    key: 'fliggy',
    name: '飞猪 / 四海通',
    endpoint: 'https://eco.taobao.com/router/rest',
    endpointEnv: 'FLIGGY_ORDER_API_BASE',
    requiredFields: ['appKey', 'secret'],
    amountUnit: 'yuan',
    statusLabels: { 1: '已支付', 2: '已出行待结算', 3: '已结算', 4: '已失效' },
    note: 'TOP 风格网关（飞猪/四海通）；默认 method 可用环境变量 FLIGGY_ORDER_METHOD 覆盖；sh_id / sr_id 归因',
    async fetchOrders({ config, startMs, endMs, page, pageSize, endpoint, fetchImpl, timeoutMs }) {
      const params = {
        method: process.env.FLIGGY_ORDER_METHOD || config.orderMethod || 'fliggy.cps.order.query',
        app_key: config.appKey,
        timestamp: fmtTopTime(Date.now()),
        format: 'json',
        v: '2.0',
        sign_method: 'md5',
        start_time: fmtTopTime(startMs),
        end_time: fmtTopTime(endMs),
        page_no: String(page),
        page_size: String(pageSize)
      };
      params.sign = md5Hex(`${config.secret}${sortedConcat(params, ['sign'])}${config.secret}`).toUpperCase();
      const json = await requestJson({
        url: endpoint || this.endpoint,
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(params).toString(),
        fetchImpl, timeoutMs
      });
      if (json.error_response) throw new Error(`飞猪接口错误：${json.error_response.msg || json.error_response.code}`);
      const respKey = Object.keys(json).find((k) => k.endsWith('_response')) || '';
      const resp = json[respKey] || json;
      const data = resp.data || resp.result || resp;
      const items = Array.isArray(data) ? data : (data.results || data.list || data.orderList || []);
      return { items, hasMore: items.length >= pageSize, raw: json };
    },
    normalizeOrder(raw) {
      const statusRaw = firstValid(raw.status, raw.order_status, raw.orderStatus);
      const statusText = pickText(raw.statusDesc, raw.status_desc, this.statusLabels[statusRaw]);
      return {
        orderSn: clip(pickText(raw.order_id, raw.orderId, raw.trade_id, raw.tradeId), 80),
        statusRaw,
        statusText,
        status: mapStatus(Number.isFinite(statusRaw) ? statusRaw : pickText(raw.status, raw.orderStatus), { 1: 'paid', 2: 'pending_settle', 3: 'settled', 4: 'invalid' }, statusText),
        payCents: toYuanCents(pickText(raw.pay_amount, raw.payAmount, raw.pay_price, raw.payPrice)),
        orderCents: toYuanCents(pickText(raw.total_amount, raw.order_amount, raw.pay_amount, raw.pay_price)),
        commissionCents: toYuanCents(pickText(raw.commission, raw.cps_commission, raw.cpsCommission, raw.fee)),
        title: clip(pickText(raw.product_name, raw.productName, raw.title, raw.item_title), 160),
        productRef: clip(pickText(raw.product_id, raw.productId, raw.item_id), 80),
        clickToken: clip(pickText(raw.click_token, raw.clickToken, raw.custom_param, raw.out_trade_id), 120),
        sid: clip(pickText(raw.sid, raw.sr_id, raw.sh_id, raw.activity_id), 120),
        createTime: pickText(raw.create_time, raw.createTime, raw.order_time) || null,
        payTime: pickText(raw.pay_time, raw.payTime) || null,
        settleTime: pickText(raw.settle_time, raw.settleTime) || null,
        invalidReason: mapStatusByText(statusText) === 'invalid' ? statusText : '',
        raw
      };
    }
  },

  douyin_ec: {
    key: 'douyin_ec',
    name: '抖音电商精选联盟',
    endpoint: 'https://openapi.jinritemai.com/order/searchList',
    endpointEnv: 'DOUYIN_EC_ORDER_API_BASE',
    requiredFields: ['clientKey', 'clientSecret', 'accessToken'],
    amountUnit: 'fen',
    statusLabels: { 1: '未支付', 2: '待发货', 3: '待收货', 4: '已完成', 5: '已关闭' },
    note: '精选联盟 order.searchList，access_token + HMAC-SHA256 签名；external_pid / 透传参数归因，金额单位分',
    async fetchOrders({ config, startMs, endMs, page, pageSize, endpoint, fetchImpl, timeoutMs }) {
      const paramJson = JSON.stringify({
        start_time: unixSec(startMs),
        end_time: unixSec(endMs),
        page: String(page),
        size: String(pageSize)
      });
      const params = {
        app_key: config.clientKey,
        access_token: config.accessToken,
        method: 'order.searchList',
        timestamp: unixSec(Date.now()),
        v: '2',
        sign_method: 'hmac-sha256',
        param_json: paramJson
      };
      params.sign = hmacSha256Hex(sortedConcat(params, ['sign']), config.clientSecret).toLowerCase();
      const json = await requestJson({
        url: endpoint || this.endpoint,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
        fetchImpl, timeoutMs
      });
      if (json.code !== undefined && Number(json.code) !== 0 && Number(json.code) !== 10000) {
        throw new Error(`抖音电商接口错误：${json.msg || json.message || json.code}`);
      }
      const data = json.data || {};
      const items = Array.isArray(data) ? data : (data.order_list || data.orderList || data.list || []);
      const total = Number(data.total !== undefined ? data.total : data.total_count);
      return { items, hasMore: Number.isFinite(total) ? page * pageSize < total : items.length >= pageSize, raw: json };
    },
    normalizeOrder(raw) {
      const statusRaw = firstValid(raw.order_status, raw.orderStatus, raw.status);
      const statusText = pickText(raw.status_desc, raw.statusDesc, this.statusLabels[statusRaw]);
      return {
        orderSn: clip(pickText(raw.order_id, raw.orderId, raw.pid), 80),
        statusRaw,
        statusText,
        status: mapStatus(Number.isFinite(statusRaw) ? statusRaw : pickText(raw.order_status, raw.status), { 1: 'unpaid', 2: 'paid', 3: 'paid', 4: 'pending_settle', 5: 'invalid' }, statusText),
        payCents: toFenCents(pickText(raw.pay_amount, raw.payAmount, raw.order_amount)),
        orderCents: toFenCents(pickText(raw.order_amount, raw.orderAmount, raw.pay_amount)),
        commissionCents: toFenCents(pickText(raw.promotion_amount, raw.promotionAmount, raw.settle_amount, raw.commission)),
        title: clip(pickText(raw.product_name, raw.productName, raw.order_name, raw.orderName, raw.goods_name), 160),
        productRef: clip(pickText(raw.product_id, raw.productId, raw.sku_id), 80),
        clickToken: clip(pickText(raw.external_pid, raw.externalPid, raw.custom_param, raw.click_token), 120),
        sid: clip(pickText(raw.external_pid, raw.externalPid, raw.author_id), 120),
        createTime: pickText(raw.create_time, raw.createTime, raw.order_create_time) || null,
        payTime: pickText(raw.pay_time, raw.payTime) || null,
        settleTime: pickText(raw.settle_time, raw.settleTime) || null,
        invalidReason: mapStatusByText(statusText) === 'invalid' ? statusText : '',
        raw
      };
    }
  },

  douyin_local: {
    key: 'douyin_local',
    name: '抖音生活服务团购',
    endpoint: 'https://open.douyin.com/api/life/order/query',
    endpointEnv: 'DOUYIN_LOCAL_ORDER_API_BASE',
    requiredFields: ['clientKey', 'clientSecret', 'accessToken'],
    amountUnit: 'fen',
    statusLabels: { 1: '待核销', 2: '已核销待结算', 3: '已结算', 4: '已退款', 5: '已失效' },
    note: '生活服务团购订单查询（接口路径可用环境变量覆盖），access_token + HMAC-SHA256 签名；track_id 归因',
    async fetchOrders({ config, startMs, endMs, page, pageSize, endpoint, fetchImpl, timeoutMs }) {
      const params = {
        app_key: config.clientKey,
        access_token: config.accessToken,
        method: process.env.DOUYIN_LOCAL_ORDER_METHOD || 'life.order.query',
        timestamp: unixSec(Date.now()),
        v: '2',
        sign_method: 'hmac-sha256',
        start_time: unixSec(startMs),
        end_time: unixSec(endMs),
        page: String(page),
        size: String(pageSize)
      };
      params.sign = hmacSha256Hex(sortedConcat(params, ['sign']), config.clientSecret).toLowerCase();
      const json = await requestJson({
        url: endpoint || this.endpoint,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
        fetchImpl, timeoutMs
      });
      if (json.code !== undefined && Number(json.code) !== 0) {
        throw new Error(`抖音生活服务接口错误：${json.msg || json.message || json.code}`);
      }
      const data = json.data || {};
      const items = Array.isArray(data) ? data : (data.orders || data.order_list || data.list || []);
      const total = Number(data.total !== undefined ? data.total : data.total_count);
      return { items, hasMore: Number.isFinite(total) ? page * pageSize < total : items.length >= pageSize, raw: json };
    },
    normalizeOrder(raw) {
      const statusRaw = firstValid(raw.status, raw.order_status, raw.orderStatus, raw.verify_status);
      const statusText = pickText(raw.status_desc, raw.statusDesc, this.statusLabels[statusRaw]);
      return {
        orderSn: clip(pickText(raw.order_id, raw.orderId), 80),
        statusRaw,
        statusText,
        status: mapStatus(Number.isFinite(statusRaw) ? statusRaw : pickText(raw.status, raw.order_status), { 1: 'paid', 2: 'pending_settle', 3: 'settled', 4: 'invalid', 5: 'invalid' }, statusText),
        payCents: toFenCents(pickText(raw.pay_amount, raw.payAmount, raw.total_amount)),
        orderCents: toFenCents(pickText(raw.total_amount, raw.order_amount, raw.pay_amount)),
        commissionCents: toFenCents(pickText(raw.commission, raw.promotion_amount, raw.settle_amount)),
        title: clip(pickText(raw.product_name, raw.productName, raw.title, raw.deal_title), 160),
        productRef: clip(pickText(raw.product_id, raw.sku_id, raw.deal_id), 80),
        clickToken: clip(pickText(raw.click_token, raw.custom_param, raw.track_id), 120),
        sid: clip(pickText(raw.track_id, raw.trackId, raw.poi_id), 120),
        createTime: pickText(raw.create_time, raw.createTime) || null,
        payTime: pickText(raw.pay_time, raw.payTime) || null,
        settleTime: pickText(raw.settle_time, raw.settleTime, raw.verify_time) || null,
        invalidReason: mapStatusByText(statusText) === 'invalid' ? statusText : '',
        raw
      };
    }
  },

  vipshop: {
    key: 'vipshop',
    name: '唯品会联盟',
    endpoint: 'https://apis.vip.com/union/order/query',
    endpointEnv: 'VIPSHOP_ORDER_API_BASE',
    requiredFields: ['appKey', 'appSecret', 'pid'],
    amountUnit: 'yuan',
    statusLabels: { 1: '已支付', 2: '已收货待结算', 3: '已结算', 4: '已失效' },
    note: '唯品会联盟订单查询（接口路径可用环境变量覆盖），appKey/appSecret 签名；pid / channel_id 归因',
    async fetchOrders({ config, startMs, endMs, page, pageSize, endpoint, fetchImpl, timeoutMs }) {
      const params = {
        appKey: config.appKey,
        pid: config.pid || '',
        channelId: config.channelId || '',
        timestamp: unixSec(Date.now()),
        startTime: String(Math.floor(Number(startMs))),
        endTime: String(Math.floor(Number(endMs))),
        page: String(page),
        pageSize: String(pageSize)
      };
      params.sign = md5Hex(`${sortedConcat(params, ['sign'])}${config.appSecret}`).toLowerCase();
      const json = await requestJson({
        url: endpoint || this.endpoint,
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(params).toString(),
        fetchImpl, timeoutMs
      });
      if (json.code !== undefined && !['0', '200'].includes(String(json.code))) {
        throw new Error(`唯品会接口错误：${json.msg || json.message || json.code}`);
      }
      const data = json.data || json;
      const items = Array.isArray(data) ? data : (data.orders || data.order_list || data.list || []);
      const total = Number(data.total !== undefined ? data.total : data.totalCount);
      return { items, hasMore: Number.isFinite(total) ? page * pageSize < total : items.length >= pageSize, raw: json };
    },
    normalizeOrder(raw) {
      const statusRaw = firstValid(raw.order_status, raw.orderStatus, raw.status);
      const statusText = pickText(raw.status_desc, raw.statusDesc, this.statusLabels[statusRaw]);
      return {
        orderSn: clip(pickText(raw.order_sn, raw.orderSn, raw.order_id, raw.orderId), 80),
        statusRaw,
        statusText,
        status: mapStatus(Number.isFinite(statusRaw) ? statusRaw : pickText(raw.order_status, raw.status), { 1: 'paid', 2: 'pending_settle', 3: 'settled', 4: 'invalid' }, statusText),
        payCents: toYuanCents(pickText(raw.pay_amount, raw.payAmount, raw.pay_price, raw.payPrice)),
        orderCents: toYuanCents(pickText(raw.order_amount, raw.total_amount, raw.pay_amount)),
        commissionCents: toYuanCents(pickText(raw.commission, raw.fee, raw.cps_fee)),
        title: clip(pickText(raw.goods_name, raw.product_name, raw.title), 160),
        productRef: clip(pickText(raw.goods_id, raw.product_id, raw.sku_id), 80),
        clickToken: clip(pickText(raw.custom_param, raw.remark, raw.click_token), 120),
        sid: clip(pickText(raw.pid, raw.channel_id, raw.channelId), 120),
        createTime: pickText(raw.create_time, raw.createTime, raw.order_time) || null,
        payTime: pickText(raw.pay_time, raw.payTime) || null,
        settleTime: pickText(raw.settle_time, raw.settleTime) || null,
        invalidReason: mapStatusByText(statusText) === 'invalid' ? statusText : '',
        raw
      };
    }
  }
};

function getAdapter(key) {
  return ADAPTERS[String(key || '')] || null;
}

function getAdapterKeys() {
  return Object.keys(ADAPTERS);
}

function resolveEndpoint(adapter, config) {
  if (!adapter) return '';
  const fromCfg = config && typeof config.orderApiBase === 'string' ? config.orderApiBase.trim() : '';
  const fromEnv = adapter.endpointEnv ? String(process.env[adapter.endpointEnv] || '').trim() : '';
  const url = fromCfg || fromEnv || adapter.endpoint || '';
  return String(url).replace(/\/+$/, '');
}

/** 管理端展示用能力描述（不包含任何密钥） */
function describeAdapter(key) {
  const a = getAdapter(key);
  if (!a) return null;
  return {
    key: a.key,
    name: a.name,
    requiredFields: a.requiredFields,
    endpoint: a.endpoint,
    endpointEnv: a.endpointEnv,
    amountUnit: a.amountUnit,
    statusLabels: a.statusLabels,
    liveTest: true,
    linkCapability: typeof a.generateLink === 'function' ? 'direct_api' : 'mirror_only',
    productSync: typeof a.fetchProducts === 'function',
    note: a.note
  };
}

/**
 * 真实测通：用解密后的生产凭证调用官方订单查询接口（近 1 小时、1 条/页），
 * 验证网络连通、凭证有效性与签名算法；上游报错原样透出，不伪造连通结果。
 */
async function testAdapterConnection(key, opts = {}) {
  const adapter = typeof key === 'string' ? getAdapter(key) : key;
  if (!adapter) return { ok: false, mode: 'live', message: '该渠道未内置官方接口适配器', items: [], testedAt: Date.now() };
  const config = opts.config || {};
  const missing = (adapter.requiredFields || []).filter((f) => !(config[f] || config[f] === 0));
  if (missing.length) {
    return {
      ok: false, mode: 'live',
      message: `缺少必要配置：${missing.join('、')}`,
      items: missing.map((f) => ({ item: `配置 ${f}`, ok: false, detail: '未配置，无法调用官方接口' })),
      testedAt: Date.now()
    };
  }
  const endpoint = opts.endpoint || resolveEndpoint(adapter, config);
  const now = opts.nowMs || Date.now();
  const started = Date.now();
  try {
    const res = await adapter.fetchOrders.call(adapter, {
      config, startMs: now - 3600000, endMs: now, page: 1, pageSize: 1,
      endpoint, fetchImpl: opts.fetchImpl, timeoutMs: opts.timeoutMs
    });
    const count = res && Array.isArray(res.items) ? res.items.length : 0;
    return {
      ok: true, mode: 'live',
      message: `${adapter.name}官方接口调用成功，凭证与签名校验通过`,
      items: [{ item: '官方接口连通与签名校验', ok: true, detail: `订单查询接口返回成功（近 1 小时窗口 ${count} 条订单）` }],
      testedAt: Date.now(), latencyMs: Date.now() - started
    };
  } catch (e) {
    const msg = clip((e && e.message) || String(e), 200);
    return {
      ok: false, mode: 'live',
      message: `${adapter.name}真实接口测通失败：${msg}`,
      items: [{ item: '官方接口连通与签名校验', ok: false, detail: msg }],
      testedAt: Date.now(), latencyMs: Date.now() - started
    };
  }
}

/** 指定商品转链：调用官方转链接口生成带归因参数的推广链接 / 淘口令 */
async function generateChannelLink(key, opts = {}) {
  const adapter = getAdapter(key);
  if (!adapter || typeof adapter.generateLink !== 'function') {
    throw new Error(`渠道 ${key} 未内置指定商品转链适配器`);
  }
  const config = opts.config || {};
  const missing = (adapter.requiredFields || []).filter((f) => !(config[f] || config[f] === 0));
  if (missing.length) throw new Error(`渠道 ${key} 缺少必要配置：${missing.join('、')}`);
  const endpoint = opts.endpoint || resolveEndpoint(adapter, config);
  return adapter.generateLink.call(adapter, { ...opts, config, endpoint });
}

module.exports = {
  ADAPTERS,
  getAdapter,
  getAdapterKeys,
  resolveEndpoint,
  describeAdapter,
  mapStatusByText,
  testAdapterConnection,
  generateChannelLink
};
