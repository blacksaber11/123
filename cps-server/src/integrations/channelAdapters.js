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
const meituanClient = require('./meituan');
const locationDictionary = require('../services/locationDictionary');
// 淘宝商品页链接短期缓存（30 分钟），减少点单时的开放平台查询次数
const taobaoItemUrlCache = new Map();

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
function toIsoTime(v) {
  if (v === undefined || v === null || v === '') return '';
  const n = Number(v);
  if (Number.isFinite(n) && n > 0) {
    const ms = n < 1e12 ? n * 1000 : n;
    return new Date(ms).toISOString();
  }
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? '' : d.toISOString();
}
function pickText(...vals) {
  for (const v of vals) if (v !== undefined && v !== null && String(v).trim() !== '') return String(v).trim();
  return '';
}
function clip(v, max = 160) { return String(v === undefined || v === null ? '' : v).trim().slice(0, max); }
/** 提取归因码：兼容字符串 / 数组 / 对象数组（如美团 sidList），统一返回去重后的码数组 */
function extractTrackingTokens(...vals) {
  const out = [];
  const push = (v) => {
    if (v === undefined || v === null) return;
    if (Array.isArray(v)) { v.forEach(push); return; }
    if (typeof v === 'object') { push(v.sid !== undefined ? v.sid : (v.clickToken !== undefined ? v.clickToken : (v.token !== undefined ? v.token : v.id))); return; }
    for (const piece of String(v).split(/[\s,;|]+/)) {
      const s = piece.trim();
      if (s && !out.includes(s)) out.push(s);
    }
  };
  vals.forEach(push);
  return out;
}
function firstValid(...vals) {
  for (const v of vals) if (v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v))) return Number(v);
  return NaN;
}

/* ============ 淘宝联盟新版物料接口（taobao.tbk.dg.material.optional.upgrade）字段整理 ============
 * 该接口返回嵌套结构（item_basic_info / price_promotion_info / publish_info），
 * 并且 item_id 为每次请求都会变化的加密令牌（末段为稳定的商品标识），
 * 这里统一拍平并清洗推广链接，供 normalizeProduct / 转链复用。
 */
// 淘宝物料搜索关键词池：覆盖主要电商品类，定时任务按轮次轮换，逐步扩大淘宝直连商品覆盖
const TAOBAO_UPGRADE_KEYWORDS = [
  '女装', '男装', '童装', '内衣', '运动鞋', '箱包', '配饰', '美妆', '护肤', '彩妆', '个人护理',
  '抽纸', '卫生巾', '洗衣液', '清洁用品', '零食', '坚果', '饮料', '牛奶', '咖啡', '茶叶',
  '方便速食', '粮油调味', '生鲜水果', '母婴', '奶粉', '纸尿裤', '玩具', '家居', '家纺',
  '厨具', '收纳', '灯具', '家电', '数码', '手机', '耳机', '充电宝', '电脑', '智能手表',
  '运动户外', '宠物', '汽车用品', '图书文具'
];
function taobaoAbsUrl(u) {
  const s = String(u || '').trim();
  if (!s) return '';
  return s.startsWith('//') ? `https:${s}` : s;
}
function taobaoCleanClickUrl(u) {
  // 去掉每次请求变化的 union_lens 跟踪段，保留带推广位编码的稳定长链
  return taobaoAbsUrl(u).split('&union_lens=')[0];
}
function taobaoStableExternalId(token, raw) {
  const s = String(token || '').trim();
  if (/^\d{5,}$/.test(s)) return s.slice(0, 80);
  // 新版接口加密 item_id：形如 <随机前缀>-<稳定标识>，取稳定末段保证多次同步商品 ID 不漂移
  const tail = s.includes('-') ? s.slice(s.lastIndexOf('-') + 1) : '';
  if (/^[A-Za-z0-9]{12,}$/.test(tail)) return tail.slice(0, 80);
  const seed = `${pickText(raw && raw.seller_id)}|${pickText(raw && raw.title, raw && raw.short_title)}|${pickText(raw && raw.shop_title)}`;
  if (seed !== '||') return `s${md5Hex(seed).slice(0, 24)}`;
  return s.slice(0, 80);
}
function taobaoFlatUpgradeItem(raw) {
  if (!raw || typeof raw !== 'object') return raw;
  if (!raw.item_basic_info && !raw.publish_info && !raw.price_promotion_info) return raw;
  const ibi = raw.item_basic_info || {};
  const ppi = raw.price_promotion_info || {};
  const pub = raw.publish_info || {};
  return {
    ...raw,
    item_id: pickText(raw.item_id, ibi.num_iid, ibi.item_id),
    num_iid: pickText(raw.item_id, ibi.num_iid),
    title: pickText(ibi.title, ibi.short_title, ibi.sub_title),
    short_title: ibi.short_title || '',
    sub_title: ibi.sub_title || '',
    zk_final_price: ppi.zk_final_price,
    reserve_price: ppi.reserve_price,
    final_promotion_price: ppi.final_promotion_price,
    pict_url: ibi.pict_url,
    category_name: ibi.category_name,
    level_one_category_name: ibi.level_one_category_name,
    shop_title: ibi.shop_title,
    seller_id: ibi.seller_id,
    volume: ibi.volume,
    tk_total_sales: ibi.tk_total_sales,
    income_rate: pub.income_rate,
    commission_rate: pub.income_rate,
    commission_amount: pub.income_info && pub.income_info.commission_amount,
    commission_type: pub.commission_type || '',
    click_url: taobaoCleanClickUrl(pub.click_url),
    coupon_share_url: taobaoAbsUrl(pub.coupon_share_url),
    small_images: ibi.small_images && ibi.small_images.string,
    promotion_labels: ((ppi.promotion_tag_list && ppi.promotion_tag_list.promotion_tag_map_data) || [])
      .map(x => clip(x && x.tag_name, 30)).filter(Boolean).slice(0, 4)
  };
}

/** 美团券有效期文案（仅使用上游真实字段 couponValidTimeInfo，不编造） */
function formatMeituanValidity(v) {
  if (!v || typeof v !== 'object') return '';
  const day = Number(v.couponValidDay);
  if (Number.isFinite(day) && day > 0) {
    return Number(v.couponValidTimeType) === 1 ? `购买后${day}天内有效` : `有效期${day}天`;
  }
  const fmt = (t) => {
    if (t === undefined || t === null || t === '') return '';
    const n = Number(t);
    let d;
    if (Number.isFinite(n)) {
      // 0 / 负数代表未配置时间，避免被当作 1970/2000 时间戳输出错误日期
      if (n <= 0) return '';
      d = new Date(n < 1e12 ? n * 1000 : n);
    } else {
      d = new Date(String(t));
    }
    if (Number.isNaN(d.getTime())) return '';
    return `${d.getFullYear()}.${pad2(d.getMonth() + 1)}.${pad2(d.getDate())}`;
  };
  const s = fmt(v.couponValidSTime);
  const e = fmt(v.couponValidETime);
  if (s && e) return `${s} 至 ${e}`;
  if (e) return `有效期至 ${e}`;
  if (s) return `${s} 起可用`;
  return '';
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

/** 解析淘口令接口（taobao.tbk.tpwd.create）返回的 model，得到口令与短链 */
function parseTaobaoTpwdResult(tpwdJson) {
  const tpwdResp = (tpwdJson && tpwdJson.tbk_tpwd_create_response) || {};
  const data = tpwdResp.data || {};
  const model = data.model;
  let modelStr = '';
  let tpwd = '';
  let parsed = null;
  // 淘口令接口返回的 model 可能是 JSON 字符串（含 tpwd / short_url），兼容解析
  if (typeof model === 'string') {
    modelStr = model.trim();
    try {
      const o = JSON.parse(modelStr);
      if (o && typeof o === 'object') parsed = o;
    } catch (e) { parsed = null; }
  } else if (model && typeof model === 'object') {
    parsed = model;
  }
  if (parsed) {
    tpwd = pickText(parsed.password_simple, parsed.tpwd, parsed.tao_words);
    modelStr = pickText(parsed.tpwd, parsed.tao_words, modelStr);
  }
  tpwd = pickText(tpwd, data.password_simple, data.tpwd);
  if (!tpwd && modelStr) {
    const m = /[￥¥$€₤][^￥¥$€₤]{5,}[￥¥$€₤]/.exec(modelStr);
    if (m) tpwd = m[0];
  }
  const copyText = pickText(tpwd, modelStr);
  if (!copyText) throw new Error('淘宝联盟淘口令生成未返回 tpwd');
  let shortUrl = parsed ? pickText(parsed.short_url, parsed.url, parsed.mobile_url) : '';
  if (!shortUrl && modelStr) {
    const m = /https?:\/\/[^\s]+/.exec(modelStr);
    if (m) shortUrl = m[0];
  }
  return { tpwd: copyText, password: tpwd, shortUrl };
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
  /**
   * 香折联盟（haojingke.com）开放 API：免费聚合渠道。
   * 已接入拼多多商品列表（按佣金排序）+ 转链（getunionurl）；订单接口待对接。
   */
  haojingke: {
    key: 'haojingke',
    name: '香折联盟',
    endpoint: 'https://api-gw.haojingke.com/index.php/v1/api',
    endpointEnv: '',
    requiredFields: ['apiKey'],
    amountUnit: 'yuan',
    statusLabels: {},
    note: '香折联盟免费开放API：拼多多商品列表 + 转链（getunionurl）；商品同步按佣金排序，转链返回拼多多小程序信息；订单接口待对接',
    async fetchOrders() {
      return { items: [], hasMore: false, raw: { orderSyncPending: true } };
    },
    async probeConnection({ config, endpoint, fetchImpl, timeoutMs }) {
      const res = await this.fetchProducts({ config, page: 1, pageSize: 1, endpoint, fetchImpl, timeoutMs });
      return { items: res.items || [], hasMore: false, raw: res.raw };
    },
    normalizeOrder() {
      return null;
    },
    async fetchProducts({ config, page = 1, pageSize = 20, endpoint, fetchImpl, timeoutMs }) {
      const base = String(endpoint || this.endpoint).replace(/\/+$/, '');
      const qs = new URLSearchParams({
        apikey: String(config.apiKey || ''),
        page: String(page),
        page_size: String(Math.max(1, Math.min(100, Number(pageSize) || 20))),
        sort_type: '14'
      });
      const json = await requestJson({ url: `${base}/pdd/goodslist?${qs.toString()}`, method: 'GET', fetchImpl, timeoutMs });
      if (Number(json.status_code) !== 200) throw new Error(`香折联盟接口错误：${clip(json.message || '请求失败', 180)}`);
      const data = json.data && typeof json.data === 'object' ? json.data : {};
      const items = Array.isArray(data.goods_list) ? data.goods_list : [];
      const total = Number(data.total);
      return { items, hasMore: Number.isFinite(total) ? page * pageSize < total : items.length >= pageSize, raw: json };
    },
    normalizeProduct(raw) {
      const goodsId = clip(raw && raw.goods_id, 80);
      if (!goodsId) return null;
      const yuanToCents = (v) => {
        const n = Number(v);
        return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : 0;
      };
      const priceCents = yuanToCents(firstValid(raw.price_after, raw.price_pg, raw.price));
      const orig = yuanToCents(firstValid(raw.price, raw.price_pg, raw.price_after));
      const couponCents = yuanToCents(raw.discount);
      const commissionCents = yuanToCents(raw.commission);
      let imageUrl = clip(raw.picurl || (Array.isArray(raw.picurls) ? raw.picurls[0] : '') || '', 500);
      if (/^http:\/\//i.test(imageUrl)) imageUrl = imageUrl.replace(/^http:\/\//i, 'https://');
      const title = clip(raw.goods_name, 160);
      if (!title) return null;
      const goodsSign = clip(raw.goods_sign, 160);
      return {
        externalId: goodsId,
        itemId: goodsSign,
        title,
        spec: clip(raw.shopname || raw.goods_short_name || '拼多多精选', 80),
        priceCents,
        origPriceCents: Math.max(priceCents, orig),
        couponCents,
        commissionCents,
        commissionRate: Number(raw.commissionshare) || 0,
        imageUrl,
        category: clip(raw.opt_name || raw.pf_cname || '', 60),
        sold: clip(raw.sales || '', 40),
        shopName: clip(raw.shopname || '', 80),
        storeName: clip(raw.shopname || '', 80),
        tags: ['拼多多', '香折精选'],
        materialUrl: clip(raw.materiaurl || '', 300)
      };
    },
    productPlatform: '拼多多',
    productScene: 'ec',
    /**
     * 全网转链/链接识别（香折 v2 open/union）：输入用户粘贴的链接、口令或分享文案，
     * 自动识别京东 / 拼多多 / 淘宝天猫 / 唯品会 / 美团等平台并返回商品名、价格、图片与推广链接。
     * 失败（权限不足、链接失效、平台限制）时返回空结果，由调用方降级到本地商品库匹配。
     */
    async parseUnionText({ config, text, extendId, endpoint, fetchImpl, timeoutMs }) {
      const rawEndpoint = String(endpoint || this.endpoint).replace(/\/+$/, '');
      const unionUrl = /api-gw\.haojingke\.com/i.test(rawEndpoint)
        ? 'https://api-gw.haojingke.com/index.php/v2/api/open/union'
        : `${rawEndpoint}/open/union`;
      const qs = new URLSearchParams({ apikey: String(config.apiKey || ''), text: String(text || '').slice(0, 500) });
      const ext = String(extendId || config.extendId || '').trim();
      if (ext) qs.set('extend_id', ext.slice(0, 64));
      let json;
      try {
        json = await requestJson({ url: `${unionUrl}?${qs.toString()}`, method: 'GET', fetchImpl, timeoutMs });
      } catch (e) {
        return { ok: false, error: (e && e.message) || '请求失败', entries: [] };
      }
      const code = Number(json && (json.status_code != null ? json.status_code : json.code));
      if (code !== 200) {
        return { ok: false, error: clip((json && (json.msg || json.message)) || '转链失败', 160), entries: [] };
      }
      const arr = Array.isArray(json.data) ? json.data : (json.data ? [json.data] : []);
      const entries = arr.map((d) => {
        const goods = (d && d.goods && typeof d.goods === 'object') ? d.goods : {};
        const weApp = d && d.we_app_info && typeof d.we_app_info === 'object' ? d.we_app_info : null;
        return {
          platformCode: clip(d && d.pf, 8),
          status: clip(d && d.status, 16),
          title: clip(goods.goods_name || goods.name || d && d.wenan, 160),
          priceText: clip(goods.goods_price, 24),
          image: clip(goods.goods_pic, 500),
          url: clip(d && (d.url || d.shorturl || d.wenan), 500),
          tkl: clip(d && d.tkl, 200),
          command: clip(d && d.command, 200),
          weAppInfo: weApp,
          error: clip(d && d.errmsg, 120)
        };
      });
      return { ok: entries.some(x => x.status === 'ok' && x.title), entries };
    },
    async generateLink({ config, product, clickToken, endpoint, fetchImpl, timeoutMs }) {
      const base = String(endpoint || this.endpoint).replace(/\/+$/, '');
      const goodsSign = clip(product && (product.itemId || product.platformItemId), 160);
      const goodsId = clip(product && (product.externalId || product.platformItemId || product.goodsId), 80);
      if (!goodsSign && !goodsId) throw new Error('商品缺少拼多多 goods_sign / goods_id');
      const qs = new URLSearchParams({
        apikey: String(config.apiKey || ''),
        positionid: JSON.stringify({ uid: clip(clickToken || 'suanli', 32), sid: 'suanli' })
      });
      if (goodsSign) qs.set('goods_sign', goodsSign);
      if (goodsId) qs.set('goods_id', goodsId);
      const json = await requestJson({ url: `${base}/pdd/getunionurl?${qs.toString()}`, method: 'GET', fetchImpl, timeoutMs });
      if (Number(json.status_code) !== 200) throw new Error(`香折联盟转链失败：${clip(json.message || '请求失败', 180)}`);
      const data = json.data && typeof json.data === 'object' ? json.data : {};
      const alldata = data.alldata && typeof data.alldata === 'object' ? data.alldata : {};
      const url = pickText(data.data, alldata.short_url, alldata.mobile_short_url, alldata.mobile_url, alldata.url);
      const rawWeApp = alldata.we_app_info || data.we_app_info || null;
      const PDD_MINI_APP_ID = 'wxa918198f16869201';
      const weAppInfo = rawWeApp && typeof rawWeApp === 'object'
        ? Object.assign({ app_id: PDD_MINI_APP_ID }, rawWeApp, { app_id: rawWeApp.app_id || rawWeApp.appId || PDD_MINI_APP_ID })
        : null;
      if (!url && !weAppInfo) throw new Error('香折联盟未返回可用拼多多推广链接');
      return {
        linkMode: weAppInfo ? 'mini_program' : 'h5',
        weAppInfo, targetAppId: weAppInfo ? PDD_MINI_APP_ID : '',
        url: url || '', h5: url || '', deeplink: '', raw: json
      };
    }
  },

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
    statusLabels: { 0: '未支付', 1: '已支付', 2: '已支付', 3: '已完成', 4: '已取消', 5: '风控拦截', 6: '已结算' },
    note: '新美团联盟 media.meituan.com 开放平台：请求头 S-Ca-Signature 签名，query_order 拉单、query_coupon 拉商品、get_referral_link 转链；sid 归因，金额单位元',
    async fetchOrders({ config, startMs, endMs, page, pageSize, endpoint, fetchImpl, timeoutMs }) {
      // 到家(1) 与到店(2) 两套订单都要拉取：外卖/闪购属于到家，团购/酒店/门票属于到店；
      // 不使用平台固定 sid 过滤，订单自带每次点击专属 sid，用于精确归因到用户；
      // 按更新时间（queryTimeType=2）拉取，避免延迟回传/状态变更的订单因支付时间早于游标被漏掉
      const platforms = [1, 2];
      const results = await Promise.all(platforms.map(p => meituanClient.queryOrder({
        config, startMs, endMs, page, pageSize, endpoint, fetchImpl, timeoutMs,
        platform: p, omitSid: true, queryTimeType: 2
      })));
      let items = [];
      let hasMore = false;
      for (const json of results) {
        const data = (json && json.data) || {};
        const list = Array.isArray(data.dataList) ? data.dataList : (Array.isArray(data.list) ? data.list : []);
        items = items.concat(list);
        // 美团按 page/limit 翻页，不返回 scrollId；整页返回即继续翻页，避免订单超过一页被漏拉
        if (list.length >= pageSize || data.hasMore === true || data.hasNext === true) hasMore = true;
      }
      return { items, hasMore, raw: results };
    },
    normalizeOrder(raw) {
      const statusRaw = raw.status;
      const statusText = pickText(raw.statusDesc, raw.status_desc, this.statusLabels[statusRaw]);
      const trackingTokens = extractTrackingTokens(raw.sid, raw.clickToken, raw.click_token, raw.sidList, raw.sid_list);
      // 美团外卖/闪购订单 payPrice 可能缺失，按 orderDetail 中有效子单 basicAmount（元）求和兜底
      const details = Array.isArray(raw.orderDetail) ? raw.orderDetail : (Array.isArray(raw.order_detail) ? raw.order_detail : []);
      const detailYuan = details.reduce((sum, d) => {
        if (!d || typeof d !== 'object') return sum;
        if (Number(d.couponStatus) === 4) return sum;
        return sum + (Number(d.basicAmount || d.basic_amount || 0) || 0);
      }, 0);
      const payCents = toYuanCents(pickText(raw.payPrice, raw.pay_price)) || (detailYuan > 0 ? Math.round(detailYuan * 100) : 0);
      return {
        orderSn: clip(pickText(raw.orderId, raw.order_id), 80),
        statusRaw,
        statusText,
        // 美团联盟 query_order 真实枚举：2 付款、3 完成、4 取消、5 风控、6 结算（兼容旧 0/1）
        status: mapStatus(statusRaw, { 0: 'unpaid', 1: 'paid', 2: 'paid', 3: 'pending_settle', 4: 'invalid', 5: 'invalid', 6: 'settled' }, statusText),
        payCents,
        orderCents: toYuanCents(pickText(raw.orderPrice, raw.order_price, raw.payPrice, raw.pay_price)),
        commissionCents: toYuanCents(pickText(raw.profit, raw.commission, raw.cpsCommission)),
        title: clip(pickText(raw.productName, raw.product_name, raw.title), 160),
        productRef: clip(pickText(raw.productId, raw.product_id), 80),
        clickToken: clip(trackingTokens.join(','), 200),
        sid: clip(trackingTokens.join(','), 200),
        createTime: toIsoTime(pickText(raw.orderTime, raw.payTime, raw.updateTime)) || null,
        payTime: toIsoTime(pickText(raw.payTime, raw.orderTime)) || null,
        settleTime: toIsoTime(pickText(raw.settleTime, raw.settle_time)) || null,
        invalidReason: mapStatusByText(statusText) === 'invalid' ? statusText : '',
        raw
      };
    },
    productPlatform: '美团',
    productScene: 'groupbuy',
    async fetchProducts({ config, page, pageSize, endpoint, fetchImpl, timeoutMs, searchText, platform, bizLine, listTopiId, cityId, latitude, longitude, sortField, ascDescOrder, searchId, multipleSupplyList, businessAreaId }) {
      const hasMulti = Array.isArray(multipleSupplyList) && multipleSupplyList.length > 0;
      const hasFeed = platform !== undefined || bizLine !== undefined || !!listTopiId || !!cityId || !!latitude || !!longitude || !!sortField || !!searchId || hasMulti;
      const keyword = searchText ? clip(searchText, 60) : (hasFeed ? '' : clip(config.couponSearchText || config.productKeyword || '美食', 60));
      const json = await meituanClient.queryCoupon({
        config, page, pageSize, searchText: keyword || undefined, platform, bizLine, listTopiId,
        cityId, latitude, longitude, sortField, ascDescOrder, searchId, multipleSupplyList, businessAreaId, endpoint, fetchImpl, timeoutMs
      });
      const items = Array.isArray(json.data) ? json.data : [];
      // 榜单（listTopiId）按 pageNo 翻页，以接口 hasNext 为准；多业务供给/搜索按 searchId 游标翻页
      const hasMore = json.hasNext === true || (!listTopiId && !hasMulti && items.length >= pageSize);
      return { items, hasMore, searchId: json.searchId || '', raw: json };
    },
    normalizeProduct(raw, meta = {}) {
      const detail = raw.couponPackDetail || {};
      const brand = raw.brandInfo || {};
      const comm = raw.commissionInfo || {};
      const poi = raw.deliverablePoiInfo || {};
      const label = detail.productLabel || {};
      const available = raw.availablePoiInfo || {};
      const externalId = clip(pickText(raw.productViewSign, detail.productViewSign, raw.skuViewId, detail.skuViewId), 80);
      // 已下架 / 不可售商品不导入，返回标记让同步任务把本地旧商品一并下架
      if (detail.saleStatus === false) return externalId ? { externalId, unavailable: true } : null;
      const price = toYuanCents(pickText(detail.sellPrice, raw.sellPrice));
      const orig = toYuanCents(pickText(detail.originalPrice, raw.originalPrice));
      const percent = Number(comm.commissionPercent);
      const commissionByPercent = Number.isFinite(percent) && percent > 0 ? Math.round(price * percent / 10000) : 0;
      const commissionYuan = comm.commission !== undefined && comm.commission !== null && comm.commission !== '' ? toYuanCents(comm.commission) : commissionByPercent;
      const platformNum = Number(pickText(detail.platform, raw.platform, meta.platform) || 0);
      const bizLineNum = Number(pickText(detail.bizLine, raw.bizLine, meta.bizLine) || 0);
      const bizNames = { 1: '到餐', 2: '到综', 3: '酒店', 4: '门票' };
      const storeName = clip(pickText(poi.poiName, raw.poiName), 120);
      const storeId = clip(pickText(poi.poiId, raw.poiId, raw.storeId), 80);
      const brandName = clip(pickText(brand.brandName, storeName), 80);
      // 到家平台：bizLine 1 为外卖；bizLine 5 为闪购医药（美团联盟到家仅开放外卖/医药业务线）
      const isInstantBiz = platformNum === 1 && (bizLineNum === 2 || bizLineNum === 3 || bizLineNum === 4 || bizLineNum === 5);
      // 闪购以超市为主：美团到综零售门店（categoryName=购物：大润发/永辉/十足便利/屈臣氏等）及生鲜零食连锁门店的券
      // 归入闪购即时零售（平台仅到家医药可直接直出，超市便利/生鲜/日用供给来自到店零售门店搜索）
      const retailCategory = String(pickText(detail.categoryName, raw.categoryName) || '').trim();
      const retailStore = /鲜丰水果|百果园|钱大妈|好想来|零食很忙|赵一鸣|良品铺子|来伊份|三只松鼠|零食有鸣|恰货铺子|零食很能嗨|爱婴岛|孩子王|爱婴室|红孩子|果缤纷|水果熟了|生鲜传奇|谊品生鲜|锅圈食汇|十足便利店|便利蜂|美宜佳|罗森|全家|7-11|711|见福|天福|之上|每一天|唐久|金虎|快客|好德|可的|喜士多|联华|华联|物美|超市发|京客隆|大润发|永辉|盒马|沃尔玛|华润万家|山姆|麦德龙|开市客|屈臣氏|名创优品/.test(storeName + ' ' + brandName);
      const isRetailVoucher = platformNum === 2 && (
        (bizLineNum === 2 && retailCategory === '购物')
        || ((bizLineNum === 1 || bizLineNum === 2) && retailStore)
      );
      const category = platformNum === 1 ? (isInstantBiz ? '闪购' : '外卖') : (isRetailVoucher ? '闪购' : (bizNames[bizLineNum] || '到店'));
      let scene = meta.scene || '';
      if (!scene) {
        if (platformNum === 1) scene = isInstantBiz ? 'instant' : 'waimai';
        else if (platformNum === 2) scene = bizLineNum === 3 ? 'hotel' : (bizLineNum === 4 ? 'ticket' : (isRetailVoucher ? 'instant' : 'groupbuy'));
        else scene = 'groupbuy';
      }
      // 区域标签：优先取接口返回的门店地址 / 商圈，按内置行政区划解析区县与街道，用于区县 / 街道级推荐兜底
      const storeAddress = clip(pickText(poi.poiAddress, poi.address, raw.poiAddress, raw.address), 120);
      const admin = locationDictionary.parseAdmin(storeAddress, meta.city || '');
      // 行政区优先取地址解析出的区县（poiAreaName 实际是商圈名，不能当行政区用于区县推荐匹配）
      const district = clip(pickText(admin.district, poi.districtName, poi.district, poi.areaName, poi.poiAreaName), 30);
      const street = clip(pickText(admin.street, poi.streetName, poi.street), 30);
      // 距离：到家外卖接口单位为公里；到店（含闪购超市零售门店）/酒店/门票为米；到家闪购医药为米，按数值量级归一；超过 50km 视为跨城配送 / 快递发货，不展示距离
      const rawDist = Number(poi.deliveryDistance);
      let distanceKm = null;
      if (Number.isFinite(rawDist) && rawDist > 0) {
        const km = platformNum === 1
          ? (scene === 'instant' ? (rawDist < 20 ? rawDist : rawDist / 1000) : rawDist)
          : rawDist / 1000;
        distanceKm = Math.round(km * 100) / 100;
        if (scene === 'instant' && distanceKm > 50) distanceKm = null;
      }
      const distanceText = distanceKm == null ? '' : (distanceKm < 1 ? `${Math.round(distanceKm * 1000)}m` : `${distanceKm.toFixed(1)}km`);
      const isDelivery = platformNum === 1 && (scene === 'waimai' || scene === 'instant');
      const feeRaw = Number(poi.distributionCost);
      const deliveryFeeCents = isDelivery && Number.isFinite(feeRaw) && feeRaw >= 0 ? Math.round(feeRaw * 100) : 0;
      const durationRaw = Number(poi.deliveryDuration);
      const deliveryDuration = isDelivery && Number.isFinite(durationRaw) && durationRaw > 0 ? Math.round(durationRaw) : 0;
      const minRaw = Number(poi.lastDeliveryFee);
      const minOrderCents = isDelivery && Number.isFinite(minRaw) && minRaw > 0 ? Math.round(minRaw * 100) : 0;
      // 有效期：优先券有效期规则；酒店 / 门票等无规则时取商品上下架时间
      const validityText = formatMeituanValidity(raw.couponValidTimeInfo)
        || formatMeituanValidity({ couponValidSTime: detail.startTime, couponValidETime: detail.endTime });
      return {
        externalId,
        scene,
        platformNum: platformNum || undefined,
        bizLineNum: bizLineNum || undefined,
        city: meta.city || '',
        district,
        street,
        storeAddress,
        title: clip(pickText(detail.name, raw.name, brand.brandName), 160),
        spec: clip(pickText(brand.brandName, detail.specification, category), 80),
        priceCents: price,
        origPriceCents: Math.max(price, orig),
        couponCents: Math.max(0, orig - price),
        commissionCents: commissionYuan,
        imageUrl: clip(pickText(detail.headUrl, brand.brandLogoUrl), 500),
        category,
        sold: clip(pickText(detail.saleVolume, raw.saleVolume), 40),
        brand: brandName,
        storeId,
        storeName,
        address: storeAddress,
        rating: clip(pickText(label.dianPingRankLabel, raw.rating), 40),
        validity: clip(validityText, 80),
        pkgSpec: clip(pickText(detail.specification), 120),
        availablePoiNum: Math.max(0, Math.trunc(Number(available.availablePoiNum) || 0)),
        availablePoiCityNum: Math.max(0, Math.trunc(Number(pickText(available.availableCityNum, available.availablePoiCityNum) || 0))),
        distanceKm,
        distanceText,
        deliveryFeeCents,
        deliveryDuration,
        minOrderCents
      };
    },
    async generateLink({ config, product, clickToken, endpoint, fetchImpl, timeoutMs }) {
      const sign = clip(product && (product.platformItemId || product.productViewSign || product.externalId), 80);
      if (!sign) throw new Error('商品缺少美团 productViewSign（请先同步美团商品或填写 platformItemId）');
      const wxAppId = clip(config.wxAppId, 64);
      const linkType = wxAppId ? 4 : 1;
      // 归因关键：把本次 clickToken 作为美团 sid 写入推广链接，订单回传 sid 才能归因到用户/推客
      const sid = clip(clickToken || config.sid || '', 64);
      const res = await meituanClient.getReferralLink({
        config, productViewSign: sign, linkType, wxAppId, sid, endpoint, fetchImpl, timeoutMs
      });
      const link = res.link || '';
      if (!link) throw new Error('美团联盟未返回可用推广链接');
      if (linkType === 4) {
        return {
          linkMode: 'mini_program',
          weAppInfo: { app_id: wxAppId, page_path: link },
          targetAppId: wxAppId,
          url: '', h5: '', deeplink: '', raw: res.raw
        };
      }
      return { linkMode: 'h5', weAppInfo: null, targetAppId: '', url: link, h5: link, deeplink: '', raw: res.raw };
    },
    // 直连活动转链：按美团官方活动物料ID（actId）生成带 sid 的活动入口；
    // 同时请求 H5/小程序/deeplink/团口令，按物料实际支持的类型择优返回（如外卖投流活动仅支持 deeplink + 团口令）
    async generateActivityLink({ config, actId, clickToken, endpoint, fetchImpl, timeoutMs }) {
      const id = clip(actId, 80);
      if (!/^\d+$/.test(id)) throw new Error('缺少美团官方活动物料ID（actId）');
      const sid = clip(clickToken || config.sid || '', 64);
      if (!sid) throw new Error('美团联盟 sid 未配置，无法生成归因链接');
      const res = await meituanClient.getReferralLink({
        config, actId: id, sid, linkType: 4, linkTypeList: [1, 3, 4, 5], endpoint, fetchImpl, timeoutMs
      });
      const map = (res && res.referralLinkMap) || {};
      const pick = (k) => {
        const v = map[String(k)];
        return typeof v === 'string' && v.trim() && !/不支持/.test(v) ? v.trim() : '';
      };
      let miniPath = pick(4);
      const h5 = /^https?:\/\//i.test(pick(1)) ? pick(1) : '';
      const deep = pick(3);
      const rawTkl = pick(5);
      const tkl = rawTkl && !/^https?:\/\//i.test(rawTkl) ? rawTkl : '';
      // 物料不支持小程序路径时，用 deeplink 里的 inner_url 拼装美团小程序内置 webview 路径（仍带本次 sid 的点击令牌）
      if (!miniPath && /^[a-z][a-z0-9+.-]*:\/\//i.test(deep)) {
        const m = /[?&]inner_url=([^&]+)/i.exec(deep);
        let inner = '';
        try { inner = m ? decodeURIComponent(m[1]) : ''; } catch (e) { inner = ''; }
        if (/^https?:\/\//i.test(inner)) miniPath = `index/pages/h5/h5?weburl=${encodeURIComponent(inner)}`;
      }
      if (!miniPath && !h5 && !tkl) throw new Error('美团联盟未返回可用的活动推广链接');
      return {
        linkMode: miniPath ? 'mini_program' : (h5 ? 'h5' : 'copy_code'),
        miniPath, h5, deeplink: deep, tpwd: tkl, actId: id, linkType: res.linkType, raw: res.raw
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
    note: 'TOP 网关调用 taobao.tbk.sc.order.details.get（按订单更新时间，订单接口为淘宝邀约制权限），MD5 签名；订单接口需推广者授权 session（refreshToken 自动刷新续期），adzone_id / pid 归因；商品同步走新版物料搜索 upgrade 接口，转链用入库推广链接生成淘口令',
    async fetchOrders({ config, startMs, endMs, page, pageSize, endpoint, fetchImpl, timeoutMs }) {
      if (!config.sessionKey) throw new Error('淘宝联盟订单查询需推广者授权 session（请在渠道配置填写 sessionKey）');
      const params = {
        method: 'taobao.tbk.sc.order.details.get',
        app_key: config.appKey,
        session: config.sessionKey,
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
      if (json.error_response) {
        const er = json.error_response;
        const text = [er.msg, er.sub_msg, er.code].filter(Boolean).join(' / ');
        const err = new Error(`淘宝接口错误：${er.msg || er.sub_msg || er.code}`);
        err.code = /invalid[\s-]?session|sessionkey/i.test(`${er.msg} ${er.sub_code || ''} ${er.sub_msg || ''}`) ? 'INVALID_SESSION' : er.sub_code || er.code || 'TAOBAO_ERROR';
        err.permission = /insufficient isv permissions|permission-api-package-limit/i.test(text);
        throw err;
      }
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
        // 直连推广链接追加 external_id/sub_pid 作为本次点击归因码；优先按 external_id/sub_pid 匹配点击日志
        clickToken: clip(pickText(raw.external_id, raw.sub_pid, raw.relation_id), 120),
        sid: clip(pickText(raw.sub_pid, raw.external_id, raw.adzone_id, raw.pid), 120),
        createTime: pickText(raw.tk_create_time, raw.create_time, raw.createTime) || null,
        payTime: pickText(raw.tk_pay_time, raw.pay_time, raw.payTime) || null,
        settleTime: pickText(raw.tk_earning_time, raw.settle_time, raw.earning_time) || null,
        invalidReason: mapStatusByText(statusText) === 'invalid' ? statusText : '',
        raw
      };
    },
    // 淘宝商品页链接兜底：即使转链权限/淘口令不可用，也返回真实商品详情页（微信内可直接点击打开）
    async fetchItemUrl({ config, product, endpoint, fetchImpl, timeoutMs }) {
      const goodsId = clip(product && (product.goodsId || product.platformItemId || product.itemId || product.externalId), 120);
      if (!goodsId) throw new Error('商品缺少淘宝商品编号');
      const cacheKey = goodsId;
      const cached = taobaoItemUrlCache.get(cacheKey);
      if (cached && Date.now() - cached.at < 30 * 60 * 1000) return cached.value;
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
      let itemUrl = '';
      let numIid = '';
      let title = '';
      try {
        const infoJson = await signAndPost('taobao.tbk.item.info.get', { num_iids: goodsId });
        const resp = infoJson.tbk_item_info_get_response || {};
        const rawResults = resp.results && (resp.results.n_tbk_item || resp.results);
        const first = Array.isArray(rawResults) ? rawResults[0] : rawResults;
        itemUrl = pickText(first && first.item_url);
        numIid = pickText(first && (first.num_iid || first.input_num_iid)) || goodsId;
        title = pickText(first && first.title);
      } catch (e) { itemUrl = ''; }
      if (!/^https?:\/\//i.test(itemUrl)) {
        const upJson = await signAndPost('taobao.tbk.item.info.upgrade.get', { item_id: goodsId });
        const resp = upJson.tbk_item_info_upgrade_get_response || {};
        const list = (resp.results && resp.results.tbk_item_detail) || [];
        const first = Array.isArray(list) ? list[0] : list;
        const basic = (first && first.item_basic_info) || {};
        itemUrl = pickText(basic.item_url);
        title = title || pickText(basic.title);
        numIid = numIid || pickText(first && first.input_item_iid) || goodsId;
      }
      if (!/^https?:\/\//i.test(itemUrl)) throw new Error('淘宝商品详情链接获取失败');
      const value = { itemUrl, numIid, title };
      taobaoItemUrlCache.set(cacheKey, { at: Date.now(), value });
      return value;
    },
    async generateLink({ config, product, clickToken, endpoint, fetchImpl, timeoutMs }) {
      const itemId = clip(product && (product.platformItemId || product.itemId || product.externalId), 120);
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
      // 1) 优先使用新版物料搜索接口随商品入库的推广链接（已带 adzone 推广位编码）；
      //    旧版 item.convert 为无权限接口，仅在缺少入库推广链接且存在数字商品 ID 时兼容尝试
      const rawUsed = {};
      let clickUrl = '';
      const storedClick = pickText(product && (product.tbkClickUrl), '');
      if (/^https?:\/\//i.test(storedClick)) { clickUrl = storedClick; rawUsed.source = 'stored_material_click_url'; }
      if (!clickUrl && /^\d{5,}$/.test(itemId)) {
        try {
          const convJson = await signAndPost('taobao.tbk.item.convert', { num_iids: itemId, adzone_id: adzoneId, platform: '2' });
          const convResp = convJson.tbk_item_convert_response || {};
          const rawResults = convResp.results && (convResp.results.n_tbk_item || convResp.results);
          const first = Array.isArray(rawResults) ? rawResults[0] : rawResults;
          clickUrl = pickText(first && first.click_url, first && first.coupon_click_url);
          rawUsed.convert = convJson;
        } catch (e) { rawUsed.convertError = (e && e.message) || String(e); }
      }
      if (!clickUrl) throw new Error('淘宝联盟转链失败：商品缺少可用推广链接（请先同步淘宝直连商品）');
      // 将本次点击归因码注入推广链接（淘宝联盟订单接口会回传 external_id / sub_pid），用于精确归因到本次分享
      if (clickToken) {
        const token = clip(clickToken, 64);
        try {
          const u = new URL(clickUrl);
          if (!u.searchParams.get('external_id')) u.searchParams.set('external_id', token);
          if (!u.searchParams.get('sub_pid')) u.searchParams.set('sub_pid', token);
          clickUrl = u.toString();
        } catch (e) {
          const sep = clickUrl.indexOf('?') >= 0 ? '&' : '?';
          clickUrl = clickUrl + sep + 'external_id=' + encodeURIComponent(token) + '&sub_pid=' + encodeURIComponent(token);
        }
        rawUsed.clickToken = token;
      }
      // 2) 用带推广位的长链生成淘口令（返回 model 为分享文案，含口令与 m.tb.cn 短链）
      const tpwdJson = await signAndPost('taobao.tbk.tpwd.create', { url: clickUrl, text: clip(product && product.title, 40) || '商品优惠' });
      const { tpwd, password, shortUrl } = parseTaobaoTpwdResult(tpwdJson);
      const url = shortUrl || clickUrl;
      return { linkMode: 'copy_code', tpwd, copyCode: tpwd, password, url, h5: url, clickUrl, deeplink: '', raw: { ...rawUsed, tpwd: tpwdJson } };
    },
    // 直连活动转链：taobao.tbk.activity.info.get（官方活动转链，不需要授权）；
    // 活动会场ID 来自淘宝客后台「我要推广-活动推广」（activity_material_id）
    async generateActivityLink({ config, activityMaterialId, clickToken, title, endpoint, fetchImpl, timeoutMs }) {
      const materialId = clip(activityMaterialId, 80);
      if (!materialId) throw new Error('缺少淘宝官方活动会场ID（activity_material_id）');
      const adzoneId = clip(config.adzoneId, 40);
      if (!adzoneId) throw new Error('淘宝联盟 adzoneId 未配置，无法生成活动推广链接');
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
        if (json.error_response) {
          const er = json.error_response;
          throw new Error(`淘宝接口错误：${er.sub_msg || er.msg || er.code}`);
        }
        return json;
      };
      const token = clip(clickToken, 64);
      const req = { activity_material_id: materialId, adzone_id: adzoneId };
      if (token) req.union_id = token.replace(/[^a-zA-Z0-9]/g, '').slice(-12); // 自定义渠道码（≤12位英文数字）
      const json = await signAndPost('taobao.tbk.activity.info.get', req);
      const data = (json.tbk_activity_info_get_response && json.tbk_activity_info_get_response.data) || {};
      let clickUrl = pickText(data.click_url, data.short_click_url);
      if (!/^https?:\/\//i.test(clickUrl)) throw new Error('淘宝联盟未返回活动推广链接（请确认活动会场ID有效且活动未下线）');
      // 本次点击归因码注入推广链接（淘宝客订单接口回传 external_id / sub_pid）
      if (token) {
        try {
          const u = new URL(clickUrl);
          if (!u.searchParams.get('external_id')) u.searchParams.set('external_id', token);
          if (!u.searchParams.get('sub_pid')) u.searchParams.set('sub_pid', token);
          clickUrl = u.toString();
        } catch (e) {
          const sep = clickUrl.indexOf('?') >= 0 ? '&' : '?';
          clickUrl = clickUrl + sep + 'external_id=' + encodeURIComponent(token) + '&sub_pid=' + encodeURIComponent(token);
        }
      }
      // 生成淘口令（微信内复制后打开淘宝 App 直达活动会场）
      const tpwdJson = await signAndPost('taobao.tbk.tpwd.create', { url: clickUrl, text: clip(title, 40) || '官方活动' });
      const { tpwd, password, shortUrl } = parseTaobaoTpwdResult(tpwdJson);
      const url = shortUrl || clickUrl;
      return {
        linkMode: 'copy_code', tpwd, copyCode: tpwd, password, url, h5: url, clickUrl,
        wxMiniPath: pickText(data.wx_miniprogram_path), pageName: pickText(data.page_name),
        activityMaterialId: materialId, raw: { activity: json, tpwd: tpwdJson }
      };
    },
    productPlatform: '淘宝',
    productScene: 'ec',
    // 测通探针：调用订单接口验证 appKey/secret 签名；未授权 session 时官方返回 Missing session（说明凭证与签名已通过）
    async probeConnection({ config, endpoint, fetchImpl, timeoutMs }) {
      const now = Date.now();
      const params = {
        method: 'taobao.tbk.sc.order.details.get',
        app_key: config.appKey,
        timestamp: fmtTopTime(now),
        format: 'json',
        v: '2.0',
        sign_method: 'md5',
        start_time: fmtTopTime(now - 3600000),
        end_time: fmtTopTime(now),
        page_no: '1',
        page_size: '1'
      };
      if (config.sessionKey) params.session = config.sessionKey;
      params.sign = md5Hex(`${config.appSecret}${sortedConcat(params, ['sign'])}${config.appSecret}`).toUpperCase();
      const json = await requestJson({
        url: endpoint || this.endpoint,
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(params).toString(),
        fetchImpl, timeoutMs
      });
      if (json.error_response) {
        const er = json.error_response;
        const text = [er.msg, er.sub_msg, er.sub_code || er.code].filter(Boolean).join(' / ');
        if (/missing\s*session|missing-session|缺少.*session/i.test(text)) {
          return { items: [{ note: '凭证与签名校验通过，待填推广者授权 session' }], raw: json, pendingSession: true };
        }
        if (/insufficient\s+isv\s+permissions|permission-api-package-limit/i.test(text)) {
          return { items: [{ note: '凭证与签名校验通过，订单接口权限待邀约开通' }], raw: json, pendingPermission: true };
        }
        throw new Error(`淘宝接口错误：${text}`);
      }
      const resp = json.tbk_sc_order_details_get_response || {};
      const list = (resp.data && resp.data.results && resp.data.results.publisher_order_dto) || [];
      return { items: Array.isArray(list) ? list : [list], raw: json };
    },
    // 商品列表：改用有权限的新版物料搜索接口 taobao.tbk.dg.material.optional.upgrade（旧版 material.optional 无权限）
    // q 与 cat 不能同时为空：优先渠道配置 productKeyword / 任务传入关键词，否则按小时轮换类目关键词扩大覆盖
    async fetchProducts({ config, page, pageSize, endpoint, fetchImpl, timeoutMs, searchText }) {
      const adzoneId = clip(config.adzoneId, 40);
      if (!adzoneId) throw new Error('淘宝联盟 adzoneId 未配置，无法同步商品');
      const keyword = clip(config.productKeyword || searchText, 40)
        || TAOBAO_UPGRADE_KEYWORDS[Math.floor(Date.now() / 3600000) % TAOBAO_UPGRADE_KEYWORDS.length];
      const params = {
        method: 'taobao.tbk.dg.material.optional.upgrade',
        app_key: config.appKey,
        timestamp: fmtTopTime(Date.now()),
        format: 'json',
        v: '2.0',
        sign_method: 'md5',
        adzone_id: adzoneId,
        q: keyword,
        page_no: String(page),
        page_size: String(pageSize),
        sort: 'tk_rate_des'
      };
      params.sign = md5Hex(`${config.appSecret}${sortedConcat(params, ['sign'])}${config.appSecret}`).toUpperCase();
      const json = await requestJson({
        url: endpoint || this.endpoint,
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(params).toString(),
        fetchImpl, timeoutMs
      });
      if (json.error_response) {
        const er = json.error_response;
        const text = [er.msg, er.sub_msg, er.code].filter(Boolean).join(' / ');
        const err = new Error(`淘宝接口错误：${er.msg || er.sub_msg || er.code}${er.sub_msg ? `（${er.sub_msg}）` : ''}`);
        err.code = er.sub_code || er.code || 'TAOBAO_ERROR';
        err.permission = /insufficient isv permissions|permission-api-package-limit/i.test(text);
        throw err;
      }
      const resp = json.tbk_dg_material_optional_upgrade_response || {};
      const resultList = resp.result_list || {};
      let mapData = resultList.map_data || resultList.n_tbk_dg_material_optional_upgrade || resultList;
      if (mapData && !Array.isArray(mapData) && typeof mapData === 'object') {
        const arrKey = Object.keys(mapData).find((k) => Array.isArray(mapData[k]));
        mapData = arrKey ? mapData[arrKey] : [];
      }
      const items = (Array.isArray(mapData) ? mapData : []).map(taobaoFlatUpgradeItem).filter((x) => x && x.title);
      const total = Number(resp.total_results !== undefined ? resp.total_results : resp.totalResults);
      return { items, hasMore: Number.isFinite(total) ? page * pageSize < total : items.length >= pageSize, raw: json, keyword };
    },
    // 实时商品查询（按淘宝/天猫 num_iid 查询详情、券与佣金）；权限开通后“粘贴链接查返利”自动生效
    async fetchProductByItemId({ config, itemId, endpoint, fetchImpl, timeoutMs }) {
      const numIid = clip(itemId, 80);
      if (!/^\d{5,}$/.test(numIid)) return { items: [], unsupported: true };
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
        if (json.error_response) {
          const er = json.error_response;
          const msg = `淘宝接口错误：${[er.msg, er.sub_msg].filter(Boolean).join(' / ') || er.code}`;
          const err = new Error(msg);
          err.code = er.code;
          err.subCode = er.sub_code || '';
          err.permission = /insufficient isv permissions|permission-api-package-limit|scope ids|无权限|权限/i.test(`${msg} ${er.sub_code || ''}`);
          err.notFound = er.sub_code === '50001' || /无结果|not\s*found/i.test(msg);
          throw err;
        }
        return json;
      };
      // 1) 商品详情（基础标题/价格/图片）
      const infoJson = await signAndPost('taobao.tbk.item.info.get', { num_iids: numIid });
      const infoResp = infoJson.tbk_item_info_get_response || {};
      let infoResults = infoResp.results && (infoResp.results.n_tbk_item || infoResp.results);
      if (infoResults && !Array.isArray(infoResults)) infoResults = [infoResults];
      const info = Array.isArray(infoResults)
        ? (infoResults.find((x) => String(pickText(x && x.num_iid, x && x.item_id, x && x.itemId)) === numIid) || infoResults[0])
        : null;
      if (!info) {
        const err = new Error('淘宝未查询到该商品');
        err.notFound = true;
        throw err;
      }
      // 2) 商品转链（获取券金额、推广佣金比例等；需转链接口权限）
      let convJson = null;
      let convItem = null;
      let convErr = null;
      try {
        const adzoneId = clip(config.adzoneId, 40);
        if (!adzoneId) {
          const err = new Error('淘宝联盟 adzoneId 未配置，无法查询券与返利');
          err.permission = true;
          throw err;
        }
        convJson = await signAndPost('taobao.tbk.item.convert', { num_iids: numIid, adzone_id: adzoneId, platform: '2' });
        const convResp = convJson.tbk_item_convert_response || {};
        let convResults = convResp.results && (convResp.results.n_tbk_item || convResp.results);
        if (convResults && !Array.isArray(convResults)) convResults = [convResults];
        convItem = Array.isArray(convResults) ? convResults[0] : null;
      } catch (e) {
        convErr = e;
      }
      // 2.1) 转链接口无权限时，改用新版物料搜索按标题精确匹配同款，补齐佣金比例与推广链接
      if (convErr && (convErr.permission || /权限|permission/i.test(convErr.message || ''))) {
        try {
          const adzoneId = clip(config.adzoneId, 40);
          const title = clip(pickText(info.title), 40);
          if (adzoneId && title) {
            const upJson = await signAndPost('taobao.tbk.dg.material.optional.upgrade', {
              adzone_id: adzoneId, q: title, page_no: '1', page_size: '20', sort: 'tk_rate_des'
            });
            const upResp = upJson.tbk_dg_material_optional_upgrade_response || {};
            const arr = (upResp.result_list && upResp.result_list.map_data) || [];
            const hit = (Array.isArray(arr) ? arr : []).map(taobaoFlatUpgradeItem)
              .find((x) => x && clip(x.title, 160) === clip(info.title, 160));
            if (hit) {
              convItem = {
                income_rate: hit.income_rate, commission_rate: hit.commission_rate,
                commission_amount: hit.commission_amount, click_url: hit.click_url, coupon_share_url: hit.coupon_share_url
              };
              convJson = { upgrade: upJson };
              convErr = null;
            }
          }
        } catch (e) { /* 保持原权限提示 */ }
      }
      const merged = { ...info, ...(convItem || {}) };
      const pct = Number(firstValid(merged.commission_rate, merged.income_rate, 0));
      if (Number.isFinite(pct) && pct > 0) {
        return { items: [merged], raw: { info: infoJson, convert: convJson }, source: 'tbk.item.info.get+convert' };
      }
      if (convErr && (convErr.permission || /权限|permission/i.test(convErr.message || ''))) {
        const err = new Error('淘宝联盟实时商品/转链接口权限未开通，暂无法查询券与返利');
        err.code = 'PERMISSION_DENIED';
        err.permission = true;
        err.cause = convErr;
        throw err;
      }
      const err = new Error(convErr ? (convErr.message || '淘宝接口未返回佣金信息') : '淘宝接口未返回佣金信息');
      err.permission = false;
      throw err;
    },
    normalizeProduct(raw) {
      const flat = taobaoFlatUpgradeItem(raw);
      const token = clip(pickText(flat.item_id, flat.num_iid, flat.itemId), 120);
      const externalId = taobaoStableExternalId(token, flat);
      const price = toYuanCents(firstValid(flat.final_promotion_price, flat.zk_final_price, flat.reserve_price, flat.jdd_price, 0));
      const orig = toYuanCents(firstValid(flat.reserve_price, flat.zk_final_price, 0));
      const coupon = toYuanCents(firstValid(flat.coupon_amount, 0));
      // 佣金：优先使用接口返回的真实佣金金额，否则按百分比（如 24.9 表示 24.9%）估算
      const pct = firstValid(flat.commission_rate, flat.income_rate, 0);
      const amountYuan = Number(flat.commission_amount);
      const commission = Number.isFinite(amountYuan) && amountYuan > 0
        ? toYuanCents(amountYuan)
        : Math.max(0, Math.round(price * (Number.isFinite(pct) ? pct : 0) / 100));
      const shopName = clip(pickText(flat.shop_title, flat.shopName, flat.storeName), 80);
      return {
        externalId,
        // 仅数字商品 ID 保留写入 itemId；加密令牌每次请求变化，不写入避免商品字段抖动
        itemId: /^\d{5,}$/.test(token) ? token : '',
        title: clip(pickText(flat.title, flat.short_title, flat.item_title), 160),
        spec: '',
        priceCents: price,
        origPriceCents: Math.max(price, orig),
        couponCents: coupon,
        commissionCents: commission,
        commissionRate: Number.isFinite(pct) ? Number(pct) : 0,
        imageUrl: clip(pickText(flat.pict_url, flat.pic_url, flat.item_pic), 500),
        images: Array.isArray(flat.small_images) ? flat.small_images.slice(0, 8) : [],
        category: clip(pickText(flat.category_name, flat.level_one_category_name, ''), 60),
        sold: clip(pickText(flat.tk_total_sales, flat.volume, ''), 40),
        shopName,
        storeName: shopName,
        promotionLabels: Array.isArray(flat.promotion_labels) ? flat.promotion_labels.slice(0, 4) : [],
        tbkClickUrl: clip(flat.click_url, 600),
        tbkCouponUrl: clip(flat.coupon_share_url, 600)
      };
    }
  },

  jd: {
    key: 'jd',
    name: '京东联盟',
    endpoint: 'https://api.jd.com/routerjson',
    endpointEnv: 'JD_ORDER_API_BASE',
    requiredFields: ['appKey', 'appSecret', 'unionId'],
    maxWindowMs: 3600000,
    amountUnit: 'yuan',
    statusLabels: { 15: '待结算', 16: '已结算', 17: '已付款', 18: '已完成' },
    note: '新版网关 api.jd.com/routerjson（format=json），订单调用 jd.union.open.order.row.query（单次查询窗口≤1小时），360buy_param_json 传参，MD5 签名；subUnionId / positionId 归因',
    async fetchOrders({ config, startMs, endMs, page, pageSize, endpoint, fetchImpl, timeoutMs }) {
      const orderReq = {
        pageIndex: page,
        pageSize,
        type: 1,
        startTime: fmtTopTime(startMs),
        endTime: fmtTopTime(endMs)
      };
      const params = {
        method: 'jd.union.open.order.row.query',
        app_key: config.appKey,
        timestamp: fmtTopTime(Date.now()),
        format: 'json',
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
      if (json.error_response) throw new Error(`京东接口错误：${json.error_response.zh_desc || json.error_response.msg || json.error_response.code}`);
      const payload = json.jd_union_open_order_row_query_responce || json.jd_union_open_order_row_query_response || json.jd_union_open_order_query_responce || json;
      let qr = payload && (payload.queryResult || payload.result);
      if (typeof qr === 'string') { try { qr = JSON.parse(qr); } catch { qr = null; } }
      if (qr && qr.code !== undefined && Number(qr.code) !== 200) throw new Error(`京东接口错误：${qr.message || qr.code}`);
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
    // 京东推广链接（商品/活动通用）：materialId 支持商品链接与官方活动链接（activity.query 返回的 urlM）
    async generatePromotionLink({ config, materialId, clickToken, promoterId, endpoint, fetchImpl, timeoutMs }) {
      const token = clip(clickToken || promoterId || config.subUnionId || '', 64);
      const promotionCodeReq = {
        materialId,
        // 优先写入本次点击归因码，订单回传 subUnionId / ext1 时可按 clickToken 精确归因
        subUnionId: token
      };
      // 网站(common)/APP 推广场景订单接口不一定回传 subUnionId，同步把点击码写入 ext1（订单查询接口已兼容 ext1 归因）
      if (token) promotionCodeReq.ext1 = clip(token, 64);
      const useCommon = !!(config.siteId);
      // 网站媒体（siteId）使用网站自己的推广位，避免把其它媒体类型的推广位混用到网站链接；未创建网站推广位时按官方默认不传
      const positionId = useCommon ? config.sitePositionId : config.positionId;
      if (positionId) promotionCodeReq.positionId = Number(positionId) || positionId;
      if (useCommon) promotionCodeReq.siteId = config.siteId;
      const params = {
        method: useCommon ? 'jd.union.open.promotion.common.get' : 'jd.union.open.promotion.bysubunionid.get',
        app_key: config.appKey,
        timestamp: fmtTopTime(Date.now()),
        format: 'json',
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
      if (json.error_response) {
        const er = json.error_response;
        const msg = er.zh_desc || er.msg || er.code;
        const noPerm = String(er.code) === '403' || /无访问权限|no permission/i.test(String(msg || ''));
        if (noPerm) {
          throw new Error(useCommon
            ? `京东推广链接接口无访问权限：siteId 仅支持网站/APP媒体，请在京东联盟后台确认已开通推广链接接口权限（${msg}）`
            : `京东推广链接接口失败：当前为社交媒体/小程序媒体，需向 cps@jd.com 申请 jd.union.open.promotion.bysubunionid.get 及 subUnionId 权限（siteId 仅支持网站/APP，当前媒体不适用）（${msg}）`);
        }
        throw new Error(`京东接口错误：${msg}`);
      }
      const payload = json.jd_union_open_promotion_common_get_responce || json.jd_union_open_promotion_common_get_response || json.jd_union_open_promotion_bysubunionid_get_responce || json.jd_union_open_promotion_bysubunionid_get_response || json;
      let qr = payload.getResult || payload.queryResult || payload.result;
      if (typeof qr === 'string') { try { qr = JSON.parse(qr); } catch { qr = null; } }
      if (qr && qr.code !== undefined && Number(qr.code) !== 200) {
        const qmsg = qr.message || qr.zh_desc || qr.msg || '';
        if (Number(qr.code) === 403 || /无访问权限|no permission/i.test(String(qmsg))) {
          throw new Error(useCommon
            ? `京东推广链接接口无访问权限：siteId 仅支持网站/APP媒体，请在京东联盟后台确认已开通推广链接接口权限（${qmsg}）`
            : `京东推广链接接口失败：当前为社交媒体/小程序媒体，需向 cps@jd.com 申请 jd.union.open.promotion.bysubunionid.get 及 subUnionId 权限（siteId 仅支持网站/APP，当前媒体不适用）（${qmsg}）`);
        }
        throw new Error(`京东接口错误：${qmsg || qr.code}`);
      }
      const data = qr && (Array.isArray(qr.data) ? qr.data[0] : qr.data);
      const url = pickText(data && data.clickURL, data && data.clickUrl, data && data.shortURL, data && data.shortUrl);
      if (!url) throw new Error('京东未返回可用推广链接（请检查 unionId 与推广位配置）');
      return { linkMode: 'h5', url, h5: url, deeplink: '', raw: json };
    },
    async generateLink({ config, product, clickToken, promoterId, endpoint, fetchImpl, timeoutMs }) {
      // 京东联盟新规：不再支持裸 SKU 链接，需传完整联盟商品ID（itemId）或商品物料链接（materialUrl）
      const matUrl = clip(product && product.materialUrl, 600);
      const itemId = clip(product && (product.itemId || product.platformItemId || product.externalId), 160);
      const skuId = /^\d{5,}$/.test(itemId) ? itemId : '';
      let materialId = '';
      if (/^https?:\/\//i.test(matUrl)) materialId = matUrl;
      else if (matUrl && /^jingfen\.jd\.com\//i.test(matUrl)) materialId = `https://${matUrl}`;
      else if (itemId && !skuId) materialId = itemId;
      else if (skuId) materialId = `https://item.jd.com/${skuId}.html`;
      if (!materialId) throw new Error('商品缺少京东联盟商品ID（请在商品管理填写 platformItemId / itemId）');
      return this.generatePromotionLink({
        config, materialId, clickToken, promoterId, endpoint, fetchImpl, timeoutMs
      });
    },
    // 直连活动转链：把官方活动链接（materialId，如 jd.union.open.activity.query 返回的 urlM）转成带 subUnionId 归因的推广链接
    async generateActivityLink({ config, materialId, clickToken, promoterId, endpoint, fetchImpl, timeoutMs }) {
      const actUrl = clip(materialId, 600);
      if (!/^https?:\/\//i.test(actUrl)) throw new Error('缺少京东官方活动链接（materialId）');
      return this.generatePromotionLink({ config, materialId: actUrl, clickToken, promoterId, endpoint, fetchImpl, timeoutMs });
    },
    productPlatform: '京东',
    productScene: 'ec',
    // 京粉精选商品查询（goods.query 无权限，jingfen.query 实测可用，返回 3 级类目、评价数/好评率、店铺评分、多图、优惠券等完整字段）
    async fetchProducts({ config, page, pageSize, endpoint, fetchImpl, timeoutMs }) {
      const size = Math.max(1, Math.min(50, Number(pageSize) || 20));
      const eliteId = Math.max(1, Number(config.eliteId) || 1);
      const goodsReq = { pageIndex: page, pageSize: size, eliteId };
      const params = {
        method: 'jd.union.open.goods.jingfen.query',
        app_key: config.appKey,
        timestamp: fmtTopTime(Date.now()),
        format: 'json',
        v: '1.0',
        sign_method: 'md5',
        '360buy_param_json': JSON.stringify({ goodsReq })
      };
      params.sign = md5Hex(`${config.appSecret}${sortedConcat(params, ['sign'])}${config.appSecret}`).toUpperCase();
      const json = await requestJson({
        url: endpoint || this.endpoint,
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(params).toString(),
        fetchImpl, timeoutMs
      });
      if (json.error_response) throw new Error(`京东接口错误：${json.error_response.zh_desc || json.error_response.msg || json.error_response.code}`);
      const payload = json.jd_union_open_goods_jingfen_query_responce || json.jd_union_open_goods_jingfen_query_response || json;
      let qr = payload.queryResult || payload.getResult || payload.result;
      if (typeof qr === 'string') { try { qr = JSON.parse(qr); } catch { qr = null; } }
      const code = qr && qr.code !== undefined ? Number(qr.code) : 0;
      if (code === 202) return { items: [], hasMore: false, raw: json };
      if (code !== 200) throw new Error(`京东接口错误：${(qr && qr.message) || code}`);
      const items = qr && Array.isArray(qr.data) ? qr.data : [];
      const total = qr && Number(qr.totalCount);
      return { items, hasMore: Number.isFinite(total) ? page * size < total : items.length >= size, raw: json };
    },
    // 实时商品查询（按京东 SKU 查询商品详情/券/佣金）；用于“粘贴链接查返利”，权限开通后自动生效
    async fetchProductByItemId({ config, itemId, endpoint, fetchImpl, timeoutMs }) {
      const skuId = clip(itemId, 80);
      if (!/^\d{5,}$/.test(skuId)) return { items: [], unsupported: true };
      const call = async (method, payload) => {
        const params = {
          method,
          app_key: config.appKey,
          timestamp: fmtTopTime(Date.now()),
          format: 'json',
          v: '1.0',
          sign_method: 'md5',
          '360buy_param_json': JSON.stringify(payload)
        };
        params.sign = md5Hex(`${config.appSecret}${sortedConcat(params, ['sign'])}${config.appSecret}`).toUpperCase();
        const json = await requestJson({
          url: endpoint || this.endpoint,
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams(params).toString(),
          fetchImpl, timeoutMs
        });
        if (json.error_response) {
          const er = json.error_response;
          const msg = `京东接口错误：${er.zh_desc || er.en_desc || er.msg || er.code}`;
          const err = new Error(msg);
          err.code = er.code;
          err.permission = /权限|permission|403|not\s*authorized/i.test(`${msg} ${er.code || ''}`);
          throw err;
        }
        const wrapperKey = Object.keys(json).find((k) => /responce|_response$/.test(k));
        const payloadObj = (wrapperKey && json[wrapperKey]) || json;
        let qr = payloadObj.queryResult || payloadObj.getResult || payloadObj.result || payloadObj;
        if (typeof qr === 'string') { try { qr = JSON.parse(qr); } catch { qr = null; } }
        const code = qr && qr.code !== undefined ? Number(qr.code) : 0;
        if (code && code !== 200) {
          const msg = `京东接口错误：${(qr && qr.message) || code}`;
          const err = new Error(msg);
          err.code = code;
          err.permission = code === 403 || /权限|permission/i.test(msg);
          throw err;
        }
        const data = qr && Array.isArray(qr.data) ? qr.data : (Array.isArray(qr) ? qr : []);
        return { data, raw: json };
      };
      // 1) 官方商品查询接口（需“商品查询”权限）
      try {
        const r = await call('jd.union.open.goods.query', { goodsReq: { skuIds: [skuId] } });
        const exact = r.data.filter((x) => String(pickText(x && x.skuId, x && x.sku_id, x && x.spuid)) === skuId);
        return { items: exact.length ? exact : r.data.slice(0, 1), raw: r.raw, source: 'goods.query' };
      } catch (e) {
        if (!e.permission) throw e;
      }
      // 2) 兼容旧版商品推广信息接口（部分联盟账号仅开通此接口）
      try {
        const r = await call('jd.union.open.goods.promotiongoodsinfo.query', { skuIds: skuId });
        const mapped = (r.data || [])
          .filter((x) => !x || !pickText(x.skuId, x.sku_id) || String(pickText(x.skuId, x.sku_id)) === skuId)
          .map((x) => {
            const coupons = Array.isArray(x.couponInfo) ? x.couponInfo : (Array.isArray(x.couponList) ? x.couponList : []);
            const price = Number(firstValid(x.unitPrice, x.zkFinalPrice, x.price, 0)) || 0;
            const coupon = coupons.reduce((s, c) => s + (Number(firstValid(c && c.discount, c && c.amount, 0)) || 0), 0);
            const pct = Number(firstValid(x.commissionRate, x.commissionShare, 0)) || 0;
            const img = pickText(x.imageUrl, x.imageInfo && x.imageInfo.imageList && x.imageInfo.imageList[0] && x.imageInfo.imageList[0].url);
            return {
              skuId, spuid: skuId,
              skuName: pickText(x.goodsName, x.skuName, x.title, '京东商品'),
              brandName: pickText(x.brandName, x.brand, ''),
              shopInfo: { shopName: pickText(x.shopName, x.shopTitle, x.nick, '') },
              categoryInfo: { cid1Name: pickText(x.catName, x.categoryName, '') },
              imageInfo: { imageList: img ? [{ url: img }] : [] },
              priceInfo: { price, lowestPrice: price, lowestCouponPrice: Math.max(0, price - coupon) },
              couponInfo: { couponList: coupons.map((c) => ({ discount: c && c.discount, quota: c && c.quota, isBest: c && c.isBest, useEndTime: c && c.useEndTime, getEndTime: c && c.getEndTime })) },
              commissionInfo: { commissionShare: pct, commission: pct > 0 ? price * pct / 100 : 0, couponCommission: pct > 0 ? price * pct / 100 : 0 },
              materialUrl: `https://item.jd.com/${skuId}.html`,
              itemId: pickText(x.itemId, '')
            };
          });
        return { items: mapped, raw: r.raw, source: 'promotiongoodsinfo.query' };
      } catch (e) {
        if (!e.permission) throw e;
        const err = new Error('京东实时商品查询接口权限未开通（goods.query / promotiongoodsinfo.query）');
        err.code = 'PERMISSION_DENIED';
        err.permission = true;
        err.cause = e;
        throw err;
      }
    },
    normalizeProduct(raw) {
      const rawId = pickText(raw.spuid, raw.skuId, raw.sku_id);
      const externalId = clip(rawId, 80);
      const priceInfo = raw.priceInfo || raw.price_info || {};
      const purchase = raw.purchasePriceInfo || {};
      const couponInfo = raw.couponInfo || raw.coupon_info || {};
      const commissionInfo = raw.commissionInfo || raw.commission_info || {};
      const shopInfo = raw.shopInfo || {};
      const cat = raw.categoryInfo || {};
      const priceNow = toYuanCents(firstValid(priceInfo.lowestCouponPrice, priceInfo.lowestPrice, priceInfo.price, raw.price, 0));
      const priceOrig = Math.max(priceNow, toYuanCents(firstValid(priceInfo.lowestPrice, priceInfo.price, raw.price, 0)));
      const rawCoupons = Array.isArray(couponInfo.couponList) ? couponInfo.couponList : [];
      const couponList = rawCoupons.filter((c) => c && Number(c.discount) > 0).map((c) => ({
        discountCents: toYuanCents(c.discount),
        quotaCents: toYuanCents(c.quota),
        isBest: !!c.isBest,
        useEndTime: Number(c.useEndTime) || Number(c.getEndTime) || 0,
        getEndTime: Number(c.getEndTime) || 0,
        link: clip(c.link, 500)
      })).sort((a, b) => (b.isBest - a.isBest) || (b.discountCents - a.discountCents)).slice(0, 4);
      const couponYuan = rawCoupons.reduce((s, c) => s + (Number(c.discount) || 0), 0);
      const pct = firstValid(commissionInfo.commissionShare, raw.commissionShare, 0);
      const commissionYuan = firstValid(commissionInfo.couponCommission, commissionInfo.commission, 0);
      const commission = Number.isFinite(commissionYuan) && commissionYuan > 0
        ? toYuanCents(commissionYuan)
        : Math.max(0, Math.round(priceNow * (Number.isFinite(pct) ? pct : 0) / 100));
      const images = ((raw.imageInfo && raw.imageInfo.imageList) || []).map((i) => clip(i && i.url, 500)).filter(Boolean).slice(0, 8);
      const labels = ((purchase.promotionLabelInfoList) || []).map((x) => clip(x && x.promotionLabel, 40)).filter(Boolean).slice(0, 3);
      const tags = ((raw.skuTagList) || []).map((x) => clip(x && x.name, 20)).filter(Boolean).slice(0, 3);
      const categoryPath = [cat.cid1Name, cat.cid2Name, cat.cid3Name].map((x) => clip(x, 40)).filter(Boolean);
      return {
        externalId,
        title: clip(pickText(raw.skuName, raw.sku_name), 160),
        spec: clip([pickText(raw.brandName), pickText(shopInfo.shopName)].filter(Boolean).join(' · '), 80) || '京东精选好物',
        priceCents: priceNow,
        origPriceCents: priceOrig,
        couponCents: priceOrig > priceNow ? (priceOrig - priceNow) : toYuanCents(couponYuan),
        commissionCents: commission,
        commissionRate: Number.isFinite(pct) ? pct : 0,
        imageUrl: images[0] || '',
        images,
        brand: clip(raw.brandName, 60),
        category: clip(cat.cid1Name || cat.cid2Name || '', 60),
        categoryPath,
        sold: clip(pickText(raw.inOrderCount30Days, ''), 40),
        rating: clip(pickText(shopInfo.userEvaluateScore, ''), 20),
        shopName: clip(shopInfo.shopName, 80),
        shop: {
          name: clip(shopInfo.shopName, 80),
          level: Number(shopInfo.shopLevel) || 0,
          evaluateScore: clip(shopInfo.userEvaluateScore, 20),
          afterServiceScore: clip(shopInfo.afterServiceScore, 20),
          logisticsScore: clip(shopInfo.logisticsLvyueScore, 20),
          scoreRankRate: clip(shopInfo.scoreRankRate, 20)
        },
        comments: Number(raw.comments) || 0,
        goodRate: Number(raw.goodCommentsShare) || 0,
        couponList,
        promotionLabels: labels,
        purchasePriceCents: toYuanCents(purchase.purchasePrice),
        thresholdPriceCents: toYuanCents(purchase.thresholdPrice),
        tags,
        materialUrl: clip(raw.materialUrl, 200),
        itemId: clip(raw.itemId, 120),
        skuId: clip(pickText(raw.skuId, raw.sku_id), 80)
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
    liveProductQuery: typeof a.fetchProductByItemId === 'function',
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
    const probe = typeof adapter.probeConnection === 'function'
      ? await adapter.probeConnection.call(adapter, { config, page: 1, pageSize: 1, endpoint, fetchImpl: opts.fetchImpl, timeoutMs: opts.timeoutMs })
      : await adapter.fetchOrders.call(adapter, {
        config, startMs: now - 3600000, endMs: now, page: 1, pageSize: 1,
        endpoint, fetchImpl: opts.fetchImpl, timeoutMs: opts.timeoutMs
      });
    const count = probe && Array.isArray(probe.items) ? probe.items.length : 0;
    const hasSession = !!(config.sessionKey);
    const pendingPermission = !!(probe && probe.pendingPermission);
    const pendingSession = !!(probe && probe.pendingSession);
    const orderHint = adapter.probeConnection
      ? (pendingPermission
        ? '；订单接口权限待邀约开通（凭证与签名已校验）'
        : (pendingSession || !hasSession
          ? '；订单同步需推广者授权 session（当前未填写）'
          : '；订单 session 已配置，可执行订单同步'))
      : '';
    return {
      ok: true, mode: 'live',
      message: `${adapter.name}官方接口调用成功，凭证与签名校验通过${orderHint}`,
      items: [{ item: '官方接口连通与签名校验', ok: true, detail: `官方查询接口返回成功（返回 ${count} 条记录）${orderHint}` }],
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

/** 指定活动转链：调用官方联盟活动转链接口（美团 actId / 淘宝活动会场ID / 京东活动链接）生成带归因的活动链接 */
async function generateChannelActivityLink(key, opts = {}) {
  const adapter = getAdapter(key);
  if (!adapter || typeof adapter.generateActivityLink !== 'function') {
    throw new Error(`渠道 ${key} 未内置活动转链适配器`);
  }
  const config = opts.config || {};
  const required = (adapter.requiredFields || []).filter((f) => key !== 'meituan' || f !== 'sid');
  const missing = required.filter((f) => !(config[f] || config[f] === 0));
  if (missing.length) throw new Error(`渠道 ${key} 缺少必要配置：${missing.join('、')}`);
  const endpoint = opts.endpoint || resolveEndpoint(adapter, config);
  return adapter.generateActivityLink.call(adapter, { ...opts, config, endpoint });
}

/** 指定商品实时查询：按平台商品 ID 调用官方商品查询接口（需对应联盟权限，未开通时抛 permission 错误） */
async function fetchChannelProductByItemId(key, opts = {}) {
  const adapter = getAdapter(key);
  if (!adapter || typeof adapter.fetchProductByItemId !== 'function') {
    return { supported: false, items: [], reason: 'NO_LIVE_PRODUCT_ADAPTER' };
  }
  const config = opts.config || {};
  const missing = (adapter.requiredFields || []).filter((f) => !(config[f] || config[f] === 0));
  if (missing.length) {
    const err = new Error(`渠道 ${key} 缺少必要配置：${missing.join('、')}`);
    err.code = 'NOT_CONFIGURED';
    err.notConfigured = true;
    throw err;
  }
  const endpoint = opts.endpoint || resolveEndpoint(adapter, config);
  return adapter.fetchProductByItemId.call(adapter, { ...opts, config, endpoint });
}

module.exports = {
  ADAPTERS,
  TAOBAO_UPGRADE_KEYWORDS,
  getAdapter,
  getAdapterKeys,
  resolveEndpoint,
  describeAdapter,
  mapStatusByText,
  testAdapterConnection,
  generateChannelLink,
  generateChannelActivityLink,
  fetchChannelProductByItemId
};
