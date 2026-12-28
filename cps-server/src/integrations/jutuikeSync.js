'use strict';

const crypto = require('node:crypto');
const { decryptField } = require('../security/crypto');
const jutuike = require('./jutuike');
const highValue = require('../domain/highValue');
const { productSortWeight } = require('../util');

const SCENE_RULES = [
  ['instant', /闪购|买药|超市|便利店|小时达|淘宝闪购|京东秒送/],
  ['waimai', /外卖|饿了么|美团外卖|京东外卖/],
  ['ticket', /景点|门票|景区|迪士尼|环球影城|长隆|游玩|度假|乐园/],
  ['travel', /机票|火车|高铁|携程|同程|去哪儿|酒店机票/],
  ['hotel', /酒店|民宿|华住|亚朵|全季|住宿/],
  ['movie', /电影|影城|猫眼|万达/],
  ['ride', /打车|加油|滴滴|高德|花小猪|代驾|出行|T3/],
  ['express', /快递|寄件|菜鸟|顺丰|快隆/],
  ['software', /会员|视频|音乐|网盘|办公|WPS|剪映|QQ|喜马拉雅|腾讯视频|爱奇艺|优酷|芒果/],
  ['groupbuy', /团购|餐饮|美食|肯德基|麦当劳|星巴克|瑞幸|汉堡|奶茶|餐券|休闲|娱乐|KTV|足疗|亲子/],
  ['ec', /唯品会|淘宝|天猫|京东|拼多多|抖音|电商|好物|精选/]
];

function mapScene(act = {}) {
  const text = `${act.act_name || ''} ${act.desc || ''} ${act.cate_name || ''}`;
  for (const [scene, re] of SCENE_RULES) if (re.test(text)) return scene;
  return 'ec';
}

function parseBoundary(value, isEnd) {
  if (!value) return null;
  const raw = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    return Date.parse(`${raw}T${isEnd ? '23:59:59' : '00:00:00'}+08:00`);
  }
  return jutuike.parseDateTime(raw);
}

function getApiKey(ctx, channel) {
  const enc = channel && channel.config && channel.config.apiKey;
  if (!enc) throw new Error('聚推客 API Key 未配置');
  const key = decryptField(enc, ctx.config.fieldKey);
  if (!key) throw new Error('聚推客 API Key 解密失败');
  return key;
}

function getPubId(channel) {
  const cfg = (channel && channel.config) || {};
  const raw = cfg.pubId || cfg.enterpriseAccount || cfg.pub_id || '';
  return String(raw).replace(/[^\d]/g, '');
}

function toCents(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n * 100);
}

function ecProductId(source, goodsId) {
  const h = crypto.createHash('sha1').update(`${source}:${goodsId}`).digest('hex').slice(0, 18);
  return `jke_${source}_${h}`;
}

const EC_SOURCE_LABELS = { jd: '京东', taobao: '淘宝', pdd: '拼多多', vip: '唯品会' };

/** 聚推客电商聚合商品 → 平台统一商品文档（字段不含敏感密钥，用户端不展示渠道/佣金信息） */
function normalizeEcommerceProduct(g, source, catName, now) {
  const goodsId = String((g && g.goodsId) || '').trim();
  if (!goodsId) return null;
  const label = EC_SOURCE_LABELS[source] || '精选';
  const priceCents = toCents(g.price);
  const marketCents = toCents(g.marketPrice);
  const couponCents = toCents(g.discount);
  const commissionCents = toCents(g.commission);
  const commissionRate = Number(g.commissionRate) || 0;
  let imageUrl = String(g.goodsThumbUrl || '').trim();
  if (/^http:\/\//i.test(imageUrl)) imageUrl = imageUrl.replace(/^http:\/\//i, 'https://');
  const sold = Number(g.sales_tip);
  const title = String(g.goodsName || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  if (!title) return null;
  const shopName = String(g.shopName || '').trim().slice(0, 80);
  // 聚推客每次查询返回的 goodsId 令牌不稳定（同一商品每次不同），用「标题+店铺」生成稳定商品 ID，避免每次同步全量换 ID
  const stableKey = `${source}|${title}|${shopName}`;
  return {
    id: ecProductId(source, `stable:${stableKey}`),
    scene: 'ec',
    platform: label,
    channelKey: 'jutuike',
    channelType: 'aggregator',
    title,
    spec: (shopName || `${label}精选好物`).slice(0, 80),
    priceCents,
    origPriceCents: Math.max(priceCents, marketCents),
    couponCents,
    cGrossCents: commissionCents,
    feeRateBps: 0,
    otherDeductCents: 0,
    netCCents: commissionCents,
    commissionRate,
    sortWeight: productSortWeight(commissionRate, g.sales_tip),
    imageUrl: imageUrl.slice(0, 500),
    images: imageUrl ? [imageUrl.slice(0, 500)] : [],
    category: String(catName || '').slice(0, 30),
    categoryPath: catName ? [String(catName).slice(0, 30)] : [],
    shopName,
    storeName: shopName,
    brand: '',
    rating: '',
    comments: 0,
    goodRate: 0,
    sold: Number.isFinite(sold) && sold > 0 ? sold : 0,
    tags: [label === '淘宝' ? '淘宝精选' : `${label}精选`],
    source: 'jutuike_ec',
    ecSource: 'jutuike',
    goodsSource: source,
    goodsId,
    platformItemId: goodsId,
    spuKey: `JKEC-${source}-${crypto.createHash('sha1').update(goodsId).digest('hex').slice(0, 12)}`,
    status: 'active',
    pending: false,
    createdAt: now,
    updatedAt: now
  };
}

function parseSaleCount(v) {
  const s = String(v || '').replace(/,/g, '');
  const m = s.match(/([\d.]+)\s*(万|w|k)?/i);
  if (!m) return 0;
  let n = parseFloat(m[1]);
  if (!Number.isFinite(n)) return 0;
  const unit = String(m[2] || '').toLowerCase();
  if (unit === '万' || unit === 'w') n *= 10000;
  else if (unit === 'k') n *= 1000;
  return Math.round(n);
}

function httpsUrl(u) {
  const s = String(u || '').trim();
  return /^http:\/\//i.test(s) ? s.replace(/^http:\/\//i, 'https://') : s;
}

/** 抖音精选联盟（穿山甲电商 CPS 商品池）商品 → 平台统一商品文档 */
function normalizeDouyinEcProduct(g, catName, now) {
  const goodsId = String((g && (g.product_id || g.productId || g.id)) || '').trim();
  if (!goodsId) return null;
  const title = String(g.title || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  if (!title) return null;
  const rawPrice = Math.max(0, Math.round(Number(g.price) || 0));
  const couponPrice = Math.max(0, Math.round(Number(g.coupon_price) || 0));
  const priceCents = couponPrice > 0 && couponPrice < rawPrice ? couponPrice : (couponPrice > 0 ? couponPrice : rawPrice);
  if (!priceCents) return null;
  const origPriceCents = Math.max(priceCents, rawPrice);
  const couponCents = Math.max(0, origPriceCents - priceCents);
  const commissionCents = Math.max(0, Math.round(Number(g.cos_fee) || 0));
  const sold = Number(g.sales) || 0;
  const imageUrl = httpsUrl(g.cover).slice(0, 500);
  const shopName = String(g.shop_name || '').trim().slice(0, 80);
  const category = String(catName || '').trim().slice(0, 30);
  return {
    id: ecProductId('douyin', goodsId),
    scene: 'ec',
    platform: '抖音',
    channelKey: 'jutuike',
    channelType: 'aggregator',
    title,
    spec: (shopName || '抖音精选好物').slice(0, 80),
    priceCents,
    origPriceCents,
    couponCents,
    cGrossCents: commissionCents,
    feeRateBps: 0,
    otherDeductCents: 0,
    netCCents: commissionCents,
    commissionRate: Number(g.cos_ratio) || 0,
    imageUrl,
    images: imageUrl ? [imageUrl] : [],
    category,
    categoryPath: category ? [category] : [],
    shopName,
    storeName: shopName,
    brand: '',
    rating: '',
    comments: 0,
    goodRate: 0,
    sold: Number.isFinite(sold) && sold > 0 ? sold : 0,
    tags: ['抖音精选'],
    source: 'jutuike_ec',
    ecSource: 'jutuike',
    goodsSource: 'douyin',
    goodsId,
    platformItemId: goodsId,
    detailUrl: String(g.detail_url || '').slice(0, 500),
    spuKey: `JKEC-douyin-${crypto.createHash('sha1').update(goodsId).digest('hex').slice(0, 12)}`,
    status: 'active',
    pending: false,
    createdAt: now,
    updatedAt: now
  };
}

// 抖音团购原始类目（如 美食/饮品/快餐小吃/休闲娱乐）→ 本平台到店团购细分分类
function mapDouyinLocalCategory(cat1, cat2, cat3) {
  const t = `${cat1 || ''} ${cat2 || ''} ${cat3 || ''}`;
  if (/火锅/.test(t)) return '火锅';
  if (/烧烤|烤肉/.test(t)) return '烧烤';
  if (/自助/.test(t)) return '自助餐';
  if (/饮品|咖啡|奶茶|茶饮|果汁|水吧/.test(t)) return '茶饮咖啡';
  if (/足疗|按摩|洗浴|汤泉|汗蒸|推拿|采耳/.test(t)) return '按摩足疗';
  if (/美发|美容|美甲|丽人|美睫|皮肤管理/.test(t)) return '丽人美发';
  if (/亲子|儿童|乐园|游乐/.test(t)) return '亲子';
  if (/KTV|欢唱/i.test(t)) return 'KTV';
  if (/眼镜|配镜|口腔|牙科|体检|摄影|洗衣|宠物|维修|家政|生活服务/.test(t)) return '生活服务';
  if (/美食|餐饮|快餐|小吃|地方菜|西餐|日料|韩料|烘焙|甜品|生鲜/.test(t)) return '美食';
  return '休闲娱乐';
}

/** 抖音团购分销商品 → 平台统一商品文档（scene=groupbuy，platform=抖音团购） */
function normalizeDouyinLocalProduct(g, cityCode, now) {
  const id = String((g && g.id) || '').trim();
  if (!id) return null;
  const title = String(g.name || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  if (!title) return null;
  const priceCents = Math.max(0, Math.round(Number(g.price) || 0));
  if (!priceCents) return null;
  const origPriceCents = Math.max(priceCents, Math.round(Number(g.origin_price) || 0));
  const commissionCents = Math.max(0, Math.round(Number(g.commission_amount) || 0));
  const imgList = (g.product_img && g.product_img.url_list) || g.url_list || [];
  const imageUrl = httpsUrl(Array.isArray(imgList) ? imgList[0] : '').slice(0, 500);
  const cat1 = (g.first_category && g.first_category.name) || '';
  const cat2 = (g.second_category && g.second_category.name) || '';
  const cat3 = (g.third_category && g.third_category.name) || '';
  const category = mapDouyinLocalCategory(cat1, cat2, cat3);
  const poiName = String((g.nearest_poi && g.nearest_poi.name) || '').trim().slice(0, 80);
  const brand = poiName.replace(/[（(].*$/, '').trim().slice(0, 30);
  const soldRaw = (g.sold_info && g.sold_info.blurred_sold_count) || g.blurred_sold_count || '';
  const sold = parseSaleCount(soldRaw);
  const detailUrl = String(g.dy_h5_url || (g.dy_detail_page && g.dy_detail_page.h5_url) || '').slice(0, 500);
  const tags = Array.isArray(g.sale_tags) && g.sale_tags.length ? g.sale_tags.slice(0, 6).map(x => String(x).slice(0, 20)) : ['抖音团购'];
  return {
    id: `jkdy_${crypto.createHash('sha1').update(`douyin_local:${id}`).digest('hex').slice(0, 18)}`,
    scene: 'groupbuy',
    platform: '抖音团购',
    channelKey: 'jutuike',
    channelType: 'aggregator',
    title,
    spec: (poiName || title).slice(0, 80),
    priceCents,
    origPriceCents,
    couponCents: Math.max(0, origPriceCents - priceCents),
    cGrossCents: commissionCents,
    feeRateBps: 0,
    otherDeductCents: 0,
    netCCents: commissionCents,
    commissionRate: Number(g.commission_rate) || 0,
    imageUrl,
    images: imageUrl ? [imageUrl] : [],
    category,
    categoryPath: [cat1, cat2, cat3].filter(Boolean).slice(0, 3),
    shopName: poiName,
    storeName: poiName,
    brand,
    rating: '',
    comments: 0,
    goodRate: 0,
    sold: Number.isFinite(sold) && sold > 0 ? sold : 0,
    availablePoiNum: Number(g.poi_count) || 0,
    tags,
    source: 'jutuike_douyin_local',
    goodsSource: 'douyin_local',
    goodsId: id,
    platformItemId: id,
    detailUrl,
    cityCode: String(cityCode || ''),
    spuKey: `JKDY-${crypto.createHash('sha1').update(id).digest('hex').slice(0, 12)}`,
    status: 'active',
    pending: false,
    createdAt: now,
    updatedAt: now
  };
}

/**
 * 分页查询某场景在线商品：按渠道走生成列索引，并只投影需要的轻量字段，
 * 避免把数十万条完整商品文档加载进内存（低配 3GB 单机也能稳定跑同步任务）。
 */
async function listActiveSceneProducts(store, scene, opts = {}) {
  const pageSize = Math.max(100, Math.min(2000, Number(opts.pageSize) || 1000));
  const channelKey = opts.channelKey ? String(opts.channelKey) : '';
  const fields = Array.isArray(opts.fields) && opts.fields.length ? opts.fields : null;
  const where = { scene, status: 'active' };
  if (channelKey) where.channelKey = channelKey;
  const out = [];
  for (let offset = 0; offset < 60000; offset += pageSize) {
    let res;
    try {
      const spec = { where, orderBy: 'id', orderDir: 'asc', limit: pageSize, offset, skipCount: true };
      if (fields) spec.fields = fields;
      res = await store.query('products', spec);
    } catch (e) {
      // MySQL 下 product 表百万级，退回 store.list 会整表 JSON 解析并拖垮服务；失败交由下轮同步重试
      if (store.driver === 'mysql') return [];
      return store.list('products', p => p && p.scene === scene && p.status === 'active' && (!channelKey || p.channelKey === channelKey));
    }
    const items = (res && res.items) || [];
    out.push(...items);
    if (items.length < pageSize) break;
  }
  return out;
}

const SYNC_EC_REF_FIELDS = ['id', 'status', 'ecSource', 'goodsSource', 'title', 'shopName', 'storeName', 'channelKey', 'platform', 'platformItemId', 'itemId', 'externalId'];
const SYNC_LOCAL_REF_FIELDS = ['id', 'status', 'source', 'channelKey', 'platform', 'ecSource', 'goodsSource'];

/**
 * 电商聚合商品同步：按分类分页拉取京东 / 淘宝商品并写入目录。
 * 默认每分类只拉前 3 页（60 条），控制请求量与服务器负载；只在商品点击时调用转链接口。
 */
async function syncEcommerce(ctx, channel, opts = {}) {
  const pubId = opts.pubId || getPubId(channel);
  if (!pubId) throw new Error('聚推客 pub_id 未配置');
  // 京东商品已由直连渠道同步（jingfen），默认只同步没有直连商品权限的淘宝；需要时可通过 sources 指定
  const sources = (Array.isArray(opts.sources) && opts.sources.length ? opts.sources : ['taobao'])
    .map(s => String(s).toLowerCase()).filter(s => EC_SOURCE_LABELS[s]);
  // 淘宝单分类上限 200 条；京东等分类总数可达数千，按需放宽页数上限（受调度任务控制，避免高并发）
  const pagesPerCat = Math.max(1, Math.min(300, Number(opts.pagesPerCat) || 3));
  const delayMs = Math.max(0, Math.min(2000, Number(opts.delayMs) || 0));
  const pageSize = Math.min(20, Math.max(10, Number(opts.pageSize) || 20));
  const now = opts.nowMs || Date.now();
  const summary = { pubId, fetched: 0, upserted: 0, skipped: 0, pages: 0, categories: {}, offlineOld: 0, errors: [], sources: {} };
  const apiOpts = { fetchImpl: opts.fetchImpl, baseUrl: opts.actBaseUrl, timeoutMs: opts.timeoutMs };

  for (const source of sources) {
    let cats = [];
    try {
      cats = await jutuike.getEcommerceCategories({ pubId, source, ...apiOpts });
    } catch (e) {
      summary.errors.push(`${source} 分类获取失败：${e.message}`.slice(0, 160));
    }
    if (!cats.length) cats = [{ id: 1, name: source === 'jd' ? '推荐' : '综合' }];

    const docs = new Map();
    let fetched = 0;
    let pages = 0;
    const catCounts = {};
    for (const cat of cats) {
      let catFetched = 0;
      for (let page = 1; page <= pagesPerCat; page += 1) {
        try {
          const res = await jutuike.listEcommerceGoods({
            pubId, source, cat: cat.id, page, pageSize, ...apiOpts
          });
          pages += 1;
          fetched += res.items.length;
          catFetched += res.items.length;
          for (const g of res.items) {
            const doc = normalizeEcommerceProduct(g, source, cat.name, now);
            if (doc) docs.set(doc.id, doc);
            else summary.skipped += 1;
          }
          if (!res.items.length || res.items.length < pageSize) break;
          if (delayMs) await new Promise(r => setTimeout(r, delayMs));
        } catch (e) {
          summary.errors.push(`${source}/${cat.name} 第${page}页：${e.message}`.slice(0, 160));
          break;
        }
      }
      catCounts[cat.name] = catFetched;
    }
    summary.categories[source] = catCounts;
    summary.fetched += fetched;
    summary.pages += pages;

    // 上游未返回任何商品时保留旧目录，避免清空
    if (docs.size === 0) {
      summary.sources[source] = { fetched, pages, upserted: 0, skipped: 0, offlineOld: 0, categories: catCounts };
      continue;
    }

    let list = Array.from(docs.values());
    // 仅加载聚推客电商商品（按 scene+channelKey 走索引），避免把淘宝直连数十万商品整表拉进内存
    const activeJtk = await listActiveSceneProducts(ctx.store, 'ec', { channelKey: 'jutuike', fields: SYNC_EC_REF_FIELDS });
    // 仅清理聚推客同来源商品，绝不能把直连渠道（如 channelKey=jd）的商品误下架
    const existingEc = activeJtk.filter(p => p.ecSource === 'jutuike' && p.goodsSource === source);
    if (source === 'jd') {
      // 京东直连商品优先：聚推客聚合中与直连重复的 SKU 不重复入库，避免用户端出现重复商品卡片
      const directIds = new Set();
      const directJd = await listActiveSceneProducts(ctx.store, 'ec', { channelKey: 'jd', fields: ['platformItemId', 'itemId', 'externalId'] });
      for (const p of directJd) {
        for (const f of [p.platformItemId, p.itemId, p.externalId]) {
          const s = String(f || '').trim();
          if (s) directIds.add(s);
        }
      }
      if (directIds.size) list = list.filter(d => !directIds.has(String(d.goodsId || '').trim()));
    }
    // 过渡兼容：已入库商品保持原 ID（按标题+店铺匹配），新商品使用稳定 ID，避免同步时全量换 ID 导致旧链接失效
    const existingByKey = new Map();
    for (const p of existingEc) {
      const key = `${String(p.title || '').trim()}|${String(p.shopName || p.storeName || '').trim()}`;
      if (key && !existingByKey.has(key)) existingByKey.set(key, p.id);
    }
    const mergedById = new Map();
    for (const doc of list) {
      const key = `${String(doc.title || '').trim()}|${String(doc.shopName || '').trim()}`;
      const id = existingByKey.get(key) || doc.id;
      doc.id = id;
      mergedById.set(id, doc);
    }
    list = Array.from(mergedById.values());
    const seen = new Set(list.map(d => d.id));
    let upserted = 0;
    const batchSize = Math.max(100, Math.min(600, Number(opts.batchSize) || 300));
    for (let i = 0; i < list.length; i += batchSize) {
      const batch = list.slice(i, i + batchSize);
      await ctx.store.transaction(async (tx) => {
        for (const doc of batch) {
          const existing = await tx.get('products', doc.id);
          if (existing) {
            await tx.update('products', doc.id, Object.assign({}, doc, { createdAt: existing.createdAt || now, updatedAt: now }), { expectedVersion: existing._v });
          } else {
            await tx.insert('products', doc.id, doc);
          }
          upserted += 1;
        }
      });
      if (delayMs) await new Promise(r => setTimeout(r, delayMs));
    }
    let offlineOld = 0;
    const stale = existingEc.filter(p => p.status === 'active' && !seen.has(p.id));
    for (let i = 0; i < stale.length; i += batchSize) {
      const batch = stale.slice(i, i + batchSize);
      await ctx.store.transaction(async (tx) => {
        for (const old of batch) {
          const cur = await tx.get('products', old.id);
          if (cur && cur.status === 'active' && !seen.has(cur.id)) {
            await tx.update('products', cur.id, { status: 'offline', offlineReason: 'upstream_removed', updatedAt: now }, { expectedVersion: cur._v });
            offlineOld += 1;
          }
        }
      });
    }
    summary.upserted += upserted;
    summary.offlineOld += offlineOld;
    summary.sources[source] = { fetched, pages, upserted, offlineOld, categories: catCounts };
  }
  summary.syncedAt = now;
  return summary;
}

/** 批量写入某来源商品并按需下架旧商品（上游无返回时保持旧目录不动） */
async function replaceSourceProducts(ctx, list, scene, isExisting, now, opts = {}) {
  const batchSize = Math.max(100, Number(opts.batchSize) || 400);
  let upserted = 0;
  for (let i = 0; i < list.length; i += batchSize) {
    const batch = list.slice(i, i + batchSize);
    await ctx.store.transaction(async (tx) => {
      for (const doc of batch) {
        const existing = await tx.get('products', doc.id);
        if (existing) {
          await tx.update('products', doc.id, Object.assign({}, doc, { createdAt: existing.createdAt || now, updatedAt: now }), { expectedVersion: existing._v });
        } else {
          await tx.insert('products', doc.id, doc);
        }
        upserted += 1;
      }
    });
  }
  let offlineOld = 0;
  const active = await listActiveSceneProducts(ctx.store, scene, { channelKey: 'jutuike', fields: SYNC_LOCAL_REF_FIELDS });
  const seen = new Set(list.map(d => d.id));
  const stale = active.filter(p => isExisting(p) && p.status === 'active' && !seen.has(p.id));
  for (let i = 0; i < stale.length; i += batchSize) {
    const batch = stale.slice(i, i + batchSize);
    await ctx.store.transaction(async (tx) => {
      for (const old of batch) {
        const cur = await tx.get('products', old.id);
        if (cur && cur.status === 'active' && !seen.has(cur.id)) {
          await tx.update('products', cur.id, { status: 'offline', offlineReason: 'upstream_removed', updatedAt: now }, { expectedVersion: cur._v });
          offlineOld += 1;
        }
      }
    });
  }
  return { upserted, offlineOld };
}

/**
 * 抖音电商（穿山甲电商联盟 / 抖音精选联盟商品池，经聚推客 dyfx 接口）商品同步。
 * 账号未开通抖音精选联盟权限时接口返回空，保留旧目录并返回权限提示，不影响其它渠道。
 */
async function syncDouyinEcommerce(ctx, channel, opts = {}) {
  const pubId = opts.pubId || getPubId(channel);
  if (!pubId) throw new Error('聚推客 pub_id 未配置');
  const pagesPerCat = Math.max(1, Math.min(10, Number(opts.pagesPerCat) || 1));
  const maxCategories = Math.max(1, Math.min(20, Number(opts.maxCategories) || 8));
  const pageSize = Math.min(20, Math.max(10, Number(opts.pageSize) || 20));
  const now = opts.nowMs || Date.now();
  const summary = { pubId, fetched: 0, upserted: 0, skipped: 0, pages: 0, categories: {}, offlineOld: 0, errors: [], permissionDenied: false, syncedAt: now };
  const apiOpts = { fetchImpl: opts.fetchImpl, baseUrl: opts.ecBaseUrl || opts.actBaseUrl, timeoutMs: opts.timeoutMs };

  let cats = [];
  try {
    cats = await jutuike.getDouyinEcCategories({ pubId, ...apiOpts });
  } catch (e) {
    summary.errors.push(`抖音商品分类获取失败：${e.message}`.slice(0, 160));
    if (/空内容|权限|非 JSON/.test(String(e.message || ''))) summary.permissionDenied = true;
  }
  const catMap = new Map(cats.map(c => [String(c.id), c.name]));
  const targets = cats.length ? cats.slice(0, maxCategories) : [{ id: undefined, name: '精选' }];
  const docs = new Map();
  for (const cat of targets) {
    let catFetched = 0;
    for (let page = 1; page <= pagesPerCat; page += 1) {
      try {
        const res = await jutuike.searchDouyinEcGoods({
          pubId, page, pageSize, firstCid: cat.id,
          searchType: opts.searchType, sortType: opts.sortType === undefined ? 1 : opts.sortType, ...apiOpts
        });
        summary.pages += 1;
        summary.fetched += res.items.length;
        catFetched += res.items.length;
        for (const g of res.items) {
          const cid = String((g && g.first_cid) || '');
          const doc = normalizeDouyinEcProduct(g, catMap.get(cid) || cat.name, now);
          if (doc) docs.set(doc.id, doc);
          else summary.skipped += 1;
        }
        if (!res.items.length || res.items.length < pageSize) break;
      } catch (e) {
        summary.errors.push(`抖音电商/${cat.name} 第${page}页：${e.message}`.slice(0, 160));
        if (/空内容|权限|非 JSON/.test(String(e.message || ''))) summary.permissionDenied = true;
        break;
      }
    }
    summary.categories[cat.name || '精选'] = catFetched;
  }
  const list = Array.from(docs.values());
  if (!list.length) {
    if (!summary.errors.length) summary.errors.push('抖音电商商品接口暂无返回（可能聚推客账号未开通抖音精选联盟权限）');
    summary.syncedAt = now;
    return summary;
  }
  const { upserted, offlineOld } = await replaceSourceProducts(ctx, list, 'ec', p => p.ecSource === 'jutuike' && p.goodsSource === 'douyin', now, opts);
  summary.upserted = upserted;
  summary.offlineOld = offlineOld;
  summary.syncedAt = now;
  return summary;
}

/** 抖音团购城市定位（WGS84，接口要求线上必传经纬度） */
const DEFAULT_DOUYIN_CITY = { cityCode: '320100', name: '南京市', latitude: 32.0603, longitude: 118.7969 };

/**
 * 抖音团购（本地生活分销，经聚推客 /douyin/search_product_list）商品同步。
 * 按城市拉取销量排序的高佣套餐；未开通权限时接口返回空，保留旧目录并返回提示。
 */
async function syncDouyinLocal(ctx, channel, opts = {}) {
  const apiKey = opts.apiKey || getApiKey(ctx, channel);
  const now = opts.nowMs || Date.now();
  const pagesPerCity = Math.max(1, Math.min(10, Number(opts.pagesPerCity) || 2));
  const count = Math.min(20, Math.max(1, Number(opts.pageSize) || 20));
  const cities = Array.isArray(opts.cities) && opts.cities.length ? opts.cities : [opts.city || DEFAULT_DOUYIN_CITY];
  const summary = { fetched: 0, upserted: 0, skipped: 0, pages: 0, offlineOld: 0, cities: {}, errors: [], permissionDenied: false, syncedAt: now };
  const docs = new Map();
  for (const city of cities) {
    const cityCode = String((city && city.cityCode) || '');
    let cursor = '';
    let cityFetched = 0;
    for (let page = 1; page <= pagesPerCity; page += 1) {
      try {
        const res = await jutuike.searchDouyinLocalProducts({
          apiKey, cityCode, latitude: city.latitude, longitude: city.longitude,
          cursor, count, sortBy: opts.sortBy || 2, orderBy: opts.orderBy || 2,
          keyWord: opts.keyWord, categoryId: opts.categoryId,
          fetchImpl: opts.fetchImpl, baseUrl: opts.baseUrl, timeoutMs: opts.timeoutMs
        });
        summary.pages += 1;
        summary.fetched += res.items.length;
        cityFetched += res.items.length;
        for (const g of res.items) {
          const doc = normalizeDouyinLocalProduct(g, cityCode, now);
          if (doc) docs.set(doc.id, doc);
          else summary.skipped += 1;
        }
        if (!res.items.length || !res.hasMore) break;
        cursor = res.cursor;
        if (!cursor) break;
      } catch (e) {
        summary.errors.push(`抖音团购/${cityCode} 第${page}页：${e.message}`.slice(0, 160));
        if (/空内容|权限|非 JSON|HTTP 5\d\d/.test(String(e.message || ''))) summary.permissionDenied = true;
        break;
      }
    }
    summary.cities[cityCode || 'default'] = cityFetched;
  }
  const list = Array.from(docs.values());
  if (!list.length) {
    if (!summary.errors.length) summary.errors.push('抖音团购分销接口暂无商品返回（可能聚推客账号未开通抖音团购分销权限）');
    summary.permissionDenied = true;
    summary.syncedAt = now;
    return summary;
  }
  const { upserted, offlineOld } = await replaceSourceProducts(
    ctx, list, 'groupbuy',
    p => p.source === 'jutuike_douyin_local' || (p.channelKey === 'jutuike' && p.platform === '抖音团购'),
    now, opts
  );
  summary.upserted = upserted;
  summary.offlineOld = offlineOld;
  summary.syncedAt = now;
  return summary;
}

/** 抖音双线同步：电商（抖音）+ 团购（抖音团购） */
async function syncDouyin(ctx, channel, opts = {}) {
  const errors = [];
  const ecErrors = [];
  const localErrors = [];
  let ecommerce = null;
  let local = null;
  try {
    ecommerce = await syncDouyinEcommerce(ctx, channel, opts);
    if (ecommerce.errors && ecommerce.errors.length) ecErrors.push(...ecommerce.errors.slice(0, 2));
  } catch (e) { ecErrors.push(`抖音电商同步失败：${e.message}`); }
  try {
    local = await syncDouyinLocal(ctx, channel, opts);
    if (local.errors && local.errors.length) localErrors.push(...local.errors.slice(0, 2));
  } catch (e) { localErrors.push(`抖音团购同步失败：${e.message}`); }
  errors.push(...ecErrors, ...localErrors);
  const totalUpserted = (ecommerce ? ecommerce.upserted : 0) + (local ? local.upserted : 0);
  return { ok: errors.length === 0, ecommerce, local, upserted: totalUpserted, errors, syncedAt: Date.now() };
}

async function syncActivities(ctx, channel, opts = {}) {
  const apiKey = opts.apiKey || getApiKey(ctx, channel);
  const maxPages = Math.max(1, Math.min(10, Number(opts.maxPages) || 5));
  const pageSize = Math.max(1, Math.min(100, Number(opts.pageSize) || 100));
  const now = Date.now();
  let page = 1;
  let lastPage = 1;
  let fetched = 0;
  const scenes = {};
  const acts = [];
  do {
    const res = await jutuike.listActivities({ apiKey, page, pageSize, fetchImpl: opts.fetchImpl, baseUrl: opts.baseUrl, timeoutMs: opts.timeoutMs });
    fetched += res.items.length;
    lastPage = res.lastPage;
    for (const a of res.items) if (a && a.act_id !== undefined) acts.push(a);
    page += 1;
  } while (page <= lastPage && page <= maxPages);

  let upserted = 0;
  let skipped = 0;
  if (acts.length) {
    await ctx.store.transaction(async (tx) => {
      for (const a of acts) {
        const actId = Number(a.act_id);
        if (!Number.isFinite(actId) || actId <= 0) { skipped += 1; continue; }
        const id = `jutuike_${actId}`;
        const scene = highValue.sceneOverrideFor({ actId }) || mapScene(a);
        scenes[scene] = (scenes[scene] || 0) + 1;
        let startAt = parseBoundary(a.start_date, false);
        const endAt = parseBoundary(a.end_date, true);
        // 上游偶发开始时间异常（如 2202 年），远超一年后的开始时间视为无开始限制
        if (Number.isFinite(startAt) && startAt > now + 366 * 86400000) startAt = null;
        const online = !endAt || endAt > now;
        const title = String(a.act_name || `聚推客活动 ${actId}`).slice(0, 120);
        const commissionRate = String(a.commission_rate || '').slice(0, 80);
        const existing = await tx.get('activities', id);
        // 上游链接暂不可用的活动保留离线状态，避免重新同步后又被置为在线导致用户点到死活动
        const unavailable = !!(existing && existing.offlineReason === 'upstream_unavailable');
        const doc = {
          id, title, scene, type: 'coupon',
          faceValue: 0,
          rules: String(a.desc || a.introduce || '').slice(0, 500) || '以聚推客活动页实际规则为准',
          beanRule: '按商品页展示为准',
          startAt: Number.isFinite(startAt) ? startAt : null,
          endAt: Number.isFinite(endAt) ? endAt : null,
          status: unavailable ? 'offline' : (online ? 'online' : 'offline'),
          offlineReason: unavailable ? 'upstream_unavailable' : null,
          source: 'jutuike', channelKey: 'jutuike', platform: '聚推客', actId,
          commissionRate,
          highValue: highValue.isHighValueActivity({ actId, title, commissionRate }),
          category: a.cate_name || '', image: a.img || '', icon: a.icon || '',
          settlementTime: a.settlement_time || '',
          updatedAt: now
        };
        if (existing) await tx.update('activities', id, doc, { expectedVersion: existing._v });
        else await tx.insert('activities', id, { ...doc, createdAt: now });
        upserted += 1;
      }
    });
  }
  // 完整拉取全部页后对账：上游已下架、本次未返回的旧活动标记为下线
  let offline = 0;
  const fetchedAll = (page - 1) >= lastPage;
  if (fetchedAll && acts.length) {
    const upstreamIds = new Set(acts.map((a) => `jutuike_${Number(a.act_id)}`));
    const existing = await ctx.store.list('activities', (a) => a.source === 'jutuike' && a.channelKey === 'jutuike');
    for (const old of existing) {
      if (!upstreamIds.has(old.id) && old.status === 'online') {
        await ctx.store.transaction(async (tx) => {
          const cur = await tx.get('activities', old.id);
          if (cur && cur.status === 'online') {
            await tx.update('activities', old.id, { status: 'offline', offlineReason: 'upstream_removed', updatedAt: now }, { expectedVersion: cur._v });
            offline += 1;
          }
        });
      }
    }
  }
  return { fetched, upserted, skipped, offline, pages: Math.min(page - 1, maxPages), scenes };
}

function normalizeOrder(o) {
  const sn = String(o.order_sn || '').trim();
  if (!sn) return null;
  const payCents = Math.round(Number(o.pay_price || 0) * 100);
  const orderCents = Math.round(Number(o.order_price || 0) * 100);
  const feeCents = Math.round(Number(o.jtk_share_fee || 0) * 100);
  const statusNum = Number(o.status);
  return {
    orderSn: sn,
    channelKey: 'jutuike',
    actId: Number(o.act_id) || null,
    actName: o.act_name || '',
    sid: o.sid || '',
    pubId: o.pub_id || null,
    brandId: Number(o.brand_id) || null,
    title: String(o.order_title || '').slice(0, 160),
    status: Number.isFinite(statusNum) ? statusNum : null,
    statusText: o.status_desc || jutuike.mapOrderStatus(o.status),
    unifiedStatus: jutuike.mapOrderStatus(o.status),
    payPriceCents: Number.isFinite(payCents) ? payCents : 0,
    orderPriceCents: Number.isFinite(orderCents) ? orderCents : 0,
    commissionCents: Number.isFinite(feeCents) ? feeCents : 0,
    shareRate: o.jtk_share_rate || '',
    createTime: o.create_time || null,
    payTime: o.pay_time || null,
    createTimeMs: jutuike.parseDateTime(o.create_time || '') || 0,
    payTimeMs: jutuike.parseDateTime(o.pay_time || '') || 0,
    modifiedTime: o.modified_time || null,
    settleTime: o.settle_time || null,
    invalidReason: o.invalid_reason || '',
    extension: o.extension || '',
    raw: o
  };
}

/**
 * 抖音本地生活（团购）订单 → 统一订单结构。
 * 上游状态：1 已支付、2 已退款、3 已核销、4 部分核销、5 部分退款；payoff=1 已结算。
 */
function normalizeDouyinLocalOrder(o) {
  const sn = String((o && (o.item_order_id || o.order_sn)) || '').trim();
  if (!sn) return null;
  const rawStatus = String(o.status === undefined || o.status === null ? '' : o.status);
  const payoff = Number(o.payoff);
  let status = 1;
  if (rawStatus === '2' || rawStatus === '5') status = 4;
  else if (rawStatus === '3' || rawStatus === '4') status = payoff === 1 ? 3 : 2;
  else if (rawStatus === '1') status = 1;
  const statusText = ({ 1: '已付款', 2: '待结算', 3: '已结算', 4: '无效订单' })[status];
  const unified = ({ 1: 'paid', 2: 'pending_settle', 3: 'settled', 4: 'invalid' })[status];
  const payCents = Math.round(Number(o.pay_amount || 0) * 100);
  const feeCents = Math.round(Number(o.jtk_share_fee || 0) * 100);
  return {
    orderSn: sn,
    channelKey: 'jutuike',
    actId: null,
    actName: '抖音团购',
    sid: o.sid || '',
    pubId: null,
    brandId: 22,
    title: String(o.product_name || '').slice(0, 160),
    status,
    statusText,
    unifiedStatus: unified,
    payPriceCents: Number.isFinite(payCents) ? payCents : 0,
    orderPriceCents: Number.isFinite(payCents) ? payCents : 0,
    commissionCents: Number.isFinite(feeCents) ? feeCents : 0,
    shareRate: o.jtk_share_rate || '',
    createTime: o.pay_time || o.update_time || null,
    payTime: o.pay_time || null,
    modifiedTime: o.update_time || null,
    settleTime: o.payoff_time || null,
    invalidReason: status === 4 ? '抖音团购订单已退款' : '',
    extension: String(o.root_order_id || ''),
    source: 'douyin_local',
    raw: o
  };
}

const SYSTEM_ACTOR = { type: 'system', id: 'jutuike_sync', name: '聚推客订单同步', role: 'system' };

/** 聚推客订单归因只允许匹配聚推客渠道点击（渠道隔离：绝不匹配直连渠道点击） */
async function findClickBySid(ctx, sid) {
  const raw = String(sid || '').trim();
  if (!raw) return null;
  const isJtkClick = (c) => !!(c && String(c.channelKey || '') === 'jutuike');
  const pickLatest = (list) => {
    const hit = (list || []).filter(isJtkClick);
    if (!hit.length) return null;
    return hit.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0];
  };
  const candidates = [];
  const add = (v) => {
    const s = String(v || '').trim();
    if (!s) return;
    if (!candidates.includes(s)) candidates.push(s);
    try {
      const d = decodeURIComponent(s);
      if (d && d !== s && !candidates.includes(d)) candidates.push(d);
    } catch {}
  };
  for (const piece of raw.split(/[\s,;|]+/)) add(piece);
  for (const s of candidates) {
    const direct = await ctx.store.get('click_logs', s);
    if (isJtkClick(direct)) return direct;
  }
  const exact = await ctx.store.list('click_logs', (c) => isJtkClick(c) && (candidates.includes(c.sid) || candidates.includes(c.clickToken)));
  if (exact.length) return pickLatest(exact);
  // 部分渠道（如抖音团购）仅支持 20 位 sid，回传的归因码可能被截断：按前缀兜底匹配
  const prefixes = candidates.filter((s) => /^[a-zA-Z0-9]{12,}$/.test(s));
  if (prefixes.length) {
    const fuzzy = await ctx.store.list('click_logs', (c) => isJtkClick(c) && prefixes.some((s) =>
      (c.sid && String(c.sid).startsWith(s)) || (c.clickToken && String(c.clickToken).startsWith(s))
    ));
    if (fuzzy.length) return pickLatest(fuzzy);
  }
  return null;
}

/**
 * 兜底自动归因：部分聚推客活动（如美团试吃官/超级返）生成的链接不携带 sid，
 * 上游订单回传的 sid 为空或不是我们的 click sid，此时按「订单时间前 24 小时内」的点击记录匹配：
 * 优先同活动，其次按活动/订单标题识别平台，最后取最近的同渠道有效点击，避免已成交订单因归因字段缺失被丢弃。
 */
async function findFallbackClick(ctx, norm, orderMs) {
  const ts = Number(orderMs) > 0 ? Number(orderMs) : Date.now();
  const minTs = ts - 24 * 3600000;
  const maxTs = ts + 5 * 60000;
  const clicks = await ctx.store.list('click_logs', (c) => c
    && c.channelKey === 'jutuike' && c.userId && !c.shareOnly
    && Number(c.createdAt) >= minTs && Number(c.createdAt) <= maxTs);
  if (!clicks.length) return null;
  // 仅当候选点击全部指向同一用户时才允许自动兜底；多个候选用户时归属不明确，转入待归因队列人工处理
  const pickUnique = (list) => {
    const ordered = list.slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    if (!ordered.length) return null;
    // 优先取订单支付/创建时间之前（含 1 分钟容差）的点击
    const before = ordered.filter((c) => Number(c.createdAt) <= ts + 60000);
    const pool = before.length ? before : ordered;
    const userIds = new Set(pool.map((c) => c.userId));
    if (userIds.size !== 1) return null;
    return pool[0];
  };
  /**
   * 美团霸王餐 / 试吃官 / 赏金红包等聚推客活动，上游转链本身不携带本平台 sid（仅按活动/账号归因），
   * 订单回传 sid 为空。此处在同一活动的候选点击中取「订单时间之前最近一次点击」，
   * 若最近 10 分钟内仍有多个不同用户点击同一活动（无法判定买家属谁）则返回 null 转人工，避免串户。
   */
  const pickNearestForActivity = (list) => {
    const ordered = list.slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    if (!ordered.length) return null;
    const before = ordered.filter((c) => Number(c.createdAt) <= ts + 60000);
    const pool = before.length ? before : ordered;
    const latest = pool[0];
    // 最近点击前 30 分钟内出现多个不同用户点击同一活动时归属不明确，转人工避免串户
    const nearUsers = new Set(pool
      .filter((c) => Number(latest.createdAt || 0) - Number(c.createdAt || 0) <= 30 * 60000)
      .map((c) => c.userId));
    if (nearUsers.size > 1) return null;
    return latest;
  };
  const actId = norm && norm.actId ? `jutuike_${norm.actId}` : '';
  if (actId) {
    const actClicks = clicks.filter((c) => c.activityId === actId || c.productId === actId);
    // 订单已带明确活动 ID 时只允许按同活动点击归因；该活动无点击记录直接转待归因，绝不跨活动/跨平台兜底
    if (!actClicks.length) return null;
    const byAct = pickNearestForActivity(actClicks);
    return byAct || null;
  }
  const text = `${(norm && norm.actName) || ''} ${(norm && norm.title) || ''}`;
  const hints = ['美团', '饿了么', '京东', '淘宝', '拼多多', '唯品会', '抖音', '肯德基', '麦当劳', '瑞幸', '星巴克', '高德', '滴滴', '猫眼'];
  const hint = hints.find((p) => text.includes(p));
  if (hint) {
    const byPlatform = pickUnique(clicks.filter((c) => String(c.platform || '').includes(hint)));
    if (byPlatform) return byPlatform;
  }
  return pickUnique(clicks);
}

async function resolveDeadLetters(ctx, orderSn, orderId) {
  try {
    const dlId = 'dlq_jt_' + crypto.createHash('sha256').update(String(orderSn)).digest('hex').slice(0, 32);
    const dl = await ctx.store.get('dead_letters', dlId);
    if (dl && dl.status !== 'resolved') {
      const ts = Date.now();
      await ctx.store.update('dead_letters', dlId, {
        status: 'resolved', resolvedAt: ts, resolvedOrderId: orderId || null,
        resolution: 'jutuike_order_synced', updatedAt: ts
      }, { expectedVersion: dl._v });
    }
  } catch { /* 死信状态回写失败不影响订单同步 */ }
}

async function recordDeadLetter(ctx, norm, error) {
  const dlId = 'dlq_jt_' + crypto.createHash('sha256').update(norm.orderSn).digest('hex').slice(0, 32);
  const nowTs = Date.now();
  await ctx.store.transaction(async (tx) => {
    const existing = await tx.get('dead_letters', dlId);
    const doc = {
      queue: 'jutuike_order_sync', refId: norm.orderSn,
      payload: { ...norm, localMatched: false },
      error: String(error || 'LOCAL_ORDER_NOT_FOUND').slice(0, 300),
      updatedAt: nowTs
    };
    if (existing) {
      await tx.update('dead_letters', dlId, { ...doc, status: existing.status === 'resolved' ? 'resolved' : 'pending' }, { expectedVersion: existing._v });
    } else {
      await tx.insert('dead_letters', dlId, {
        ...doc, retries: 0, status: 'pending', nextRetryAt: null, createdAt: nowTs
      });
    }
  });
  if (/ATTRIBUTION/i.test(String(error || ''))) {
    try {
      const ordersSvc = require('../services/orders');
      const open = await ctx.store.list('alerts', (a) => a.refId === norm.orderSn && a.status === 'open');
      if (!open.length) {
        await ordersSvc.createAlert(ctx.store, {
          level: 'error',
          title: '订单归因失败：未匹配到点击记录',
          detail: `订单 ${norm.orderSn} 无法匹配用户点击（sid=${norm.sid || '空'}，活动=${norm.actId || '空'}），已进入待归因队列，请到管理端处理`,
          refId: norm.orderSn
        });
      }
    } catch (e) { /* 告警写入失败不影响死信记录 */ }
  }
  return dlId;
}

async function createOrderFromUpstream(ctx, norm, click, now) {
  const ordersSvc = require('../services/orders');
  const { ensureActivityProduct, friendlyActivityPlatform } = require('../services/activityLinks');
  if (!norm.actId && !(click && click.productId)) return { error: 'ACT_ID_MISSING' };
  const activity = norm.actId ? (await ctx.store.get('activities', `jutuike_${norm.actId}`) || null) : null;
  // 优先使用点击时指向的商品（电商聚合商品由 click_logs.productId 精确记录）；没有则按活动兜底建商品
  let product = null;
  if (click && click.productId) {
    const clicked = await ctx.store.get('products', click.productId);
    if (clicked && clicked.status === 'active') {
      product = clicked;
    } else if (clicked && activity && activity.status === 'online') {
      // 活动仍在线但活动商品被历史迁移/同步置为下架：按活动信息恢复上架后再建单，避免已归因订单误进死信
      product = await ensureActivityProduct(ctx.store, activity, {
        actId: norm.actId,
        title: clicked.title || norm.title || activity.title || norm.actName,
        actName: norm.actName,
        priceCents: clicked.priceCents || norm.payPriceCents,
        commissionCents: norm.commissionCents || clicked.cGrossCents
      });
    } else if (clicked) {
      product = clicked;
    }
  }
  if (!product) {
    product = await ensureActivityProduct(ctx.store, activity, {
      actId: norm.actId,
      title: norm.title || (activity && activity.title) || norm.actName,
      actName: norm.actName,
      priceCents: norm.payPriceCents,
      commissionCents: norm.commissionCents
    });
  }
  const orderPlatform = (product && product.platform && !/合作平台|聚推客|上游|原平台/.test(String(product.platform)))
    ? String(product.platform)
    : friendlyActivityPlatform(norm.title || norm.actName || (activity && activity.title));
  const buyer = await ctx.store.get('users', click.userId);
  if (!buyer) return { error: 'BUYER_NOT_FOUND' };
  const reqId = 'jtk_' + crypto.createHash('sha256').update(`jutuike:${norm.orderSn}`).digest('hex').slice(0, 32);
  const res = await ordersSvc.placeOrder(ctx, buyer, {
    productId: product.id, clickToken: click.clickToken || click.sid || click.id, requestId: reqId
  }, {}, { internal: true, allowInactiveProduct: !!(click.productId && click.productId === product.id) });
  const fresh = await ctx.store.get('orders', res.orderId);
  if (fresh) {
    const payCents = norm.payPriceCents > 0 ? norm.payPriceCents : (fresh.payAmountCents || 0);
    // 通过聚推客转链成交的订单（含京东等直连商品兜底转链）实际归属渠道是聚推客，
    // 这里回写 channelKey，保证后续按 [jutuike, upstreamOrderId] 命中本地订单，且佣金看板来源口径一致
    const jtkChannel = await ctx.store.get('channels', 'jutuike');
    // 只有渠道订单真实返回 jtk_share_fee 时才覆盖佣金并标记 actual；否则保持商品页预估并标记 estimated
    const commissionPatch = norm.commissionCents > 0
      ? { cGrossCents: norm.commissionCents, feeRateBps: 0, otherDeductCents: 0, netCCents: norm.commissionCents, commissionSource: 'actual' }
      : { commissionSource: 'estimated' };
    // 不返利场景兜底判定（上游订单活动/标题与点击活动不一致时补标）
    let rebatePatch = {};
    if (!fresh.rebateExcluded) {
      const rebateRules = require('../domain/rebateRules');
      const clickAct = click && click.activityId ? await ctx.store.get('activities', click.activityId).catch(() => null) : null;
      const exclusion = rebateRules.detectRebateExclusion({
        scene: fresh.scene || (activity && activity.scene) || (clickAct && clickAct.scene),
        title: fresh.productTitle, platform: orderPlatform,
        clickActivity: clickAct, activityTitle: norm.actName || (activity && activity.title), orderTitle: norm.title
      });
      if (exclusion.excluded) {
        rebatePatch = {
          rebateExcluded: true, rebateExcludeReason: exclusion.reason, rebateExcludeLabel: exclusion.label,
          attribution: { ...(fresh.attribution || {}), rebateExcluded: true, rebateExcludeReason: exclusion.reason, rebateExcludeLabel: exclusion.label }
        };
      }
    }
    await ctx.store.update('orders', fresh.id, {
      ...rebatePatch,
      channelKey: 'jutuike',
      channelType: (jtkChannel && jtkChannel.type) || 'aggregator',
      upstreamOrderId: norm.orderSn,
      upstreamStatus: norm.statusText,
      upstreamSyncedAt: now,
      upstreamCreatedAt: norm.createTimeMs || fresh.upstreamCreatedAt || null,
      upstreamPaidAt: norm.payTimeMs || fresh.upstreamPaidAt || null,
      productTitle: String(norm.title || fresh.productTitle || norm.actName || '').slice(0, 160),
      platform: orderPlatform,
      payAmountCents: payCents,
      ...commissionPatch,
      savedCents: Math.max(0, (norm.orderPriceCents || payCents) - payCents),
      timeline: [...(fresh.timeline || []), { status: 'paid', label: '订单已同步', at: now, note: `订单号 ${norm.orderSn}${click && click.__fallbackAttribution ? `（活动无 sid，按${click.__fallbackReason === 'activity_nearest_click' ? '同活动最近点击' : '渠道点击'}自动归因）` : ''}` }],
      updatedAt: now
    }, { expectedVersion: fresh._v });
  }
  return { orderId: res.orderId };
}

async function progressOrder(ctx, orderId, norm, now) {
  const ordersSvc = require('../services/orders');
  let fresh = await ctx.store.get('orders', orderId);
  if (!fresh) return { action: 'missing' };
  if (norm.status === 4) {
    if (!['refunded', 'reversed'].includes(fresh.status)) {
      await ordersSvc.refundOrder(ctx, {
        orderId: fresh.id, actor: SYSTEM_ACTOR, allowAny: true,
        reason: `订单已失效${norm.invalidReason ? '：' + norm.invalidReason : ''}`.slice(0, 200)
      }, {});
      return { action: 'refunded' };
    }
    return { action: 'noop' };
  }
  if (norm.status === 2 || norm.status === 3) {
    // 以渠道订单同步返回的实际佣金（jtk_share_fee）作为分润基数回写订单；缺失时保留商品页预估但标记 estimated
    // 已回写过 actual 的订单若上游修正为 0 佣金，也必须按 0 覆盖，避免继续按历史金额错佣结算
    const hasCommissionValue = norm.commissionCents !== undefined && norm.commissionCents !== null && norm.commissionCents !== '';
    const actualCommission = Number(norm.commissionCents);
    const positiveActual = hasCommissionValue && Number.isFinite(actualCommission) && actualCommission > 0;
    const zeroActualCorrection = hasCommissionValue && Number.isFinite(actualCommission) && actualCommission === 0
      && fresh.commissionSource === 'actual' && Number(fresh.netCCents) > 0;
    if (positiveActual || zeroActualCorrection) {
      await ordersSvc.applyActualCommission(ctx, fresh.id, {
        cGrossCents: actualCommission, feeRateBps: 0, otherDeductCents: 0, netCCents: actualCommission
      }, { source: 'jutuike_sync', ref: norm.orderSn, nowMs: now });
      fresh = await ctx.store.get('orders', fresh.id);
    }
    if (fresh.status === 'paid') {
      await ordersSvc.confirmReceipt(ctx, null, fresh.id, { verify: true, actor: SYSTEM_ACTOR }, {});
      fresh = await ctx.store.get('orders', fresh.id);
      if (norm.status === 2) return { action: 'confirmed' };
    }
    if (norm.status === 3) {
      if (fresh && ['credited', 'completed', 'refunded', 'reversed'].includes(fresh.status)) return { action: 'noop' };
      // 已结算但真实佣金未回传（历史也没有 actual）：不得用预估佣金发放金豆，等待下次同步真实佣金
      if (!fresh || fresh.commissionSource !== 'actual' || !(Number(fresh.netCCents) > 0)) {
        return { action: 'settle_deferred', reason: 'ACTUAL_COMMISSION_MISSING' };
      }
      if (fresh && fresh.status === 'pending_review') {
        // 上游状态=3 已结算，代表平台已收到渠道推广费，方可发放金豆（且必须基于渠道真实佣金）
        const sr = await ordersSvc.settleOrderInternal(ctx, fresh.id, {
          force: true, actor: SYSTEM_ACTOR, nowMs: now, channelReceived: true, requireActualCommission: true,
          channelReceivedCents: fresh.netCCents != null ? fresh.netCCents : norm.commissionCents, channelSettleRef: `jutuike:${norm.orderSn}`
        });
        if (sr && sr.ok) return { action: 'settled' };
        return { action: 'settle_failed', error: (sr && (sr.error || sr.reason)) || 'SETTLE_FAILED' };
      }
    }
  }
  return { action: 'updated' };
}

async function syncOrders(ctx, channel, opts = {}) {
  const apiKey = opts.apiKey || getApiKey(ctx, channel);
  const now = opts.nowMs || Date.now();
  const manualStart = Number(opts.rangeStartMs) > 0 ? Number(opts.rangeStartMs) : 0;
  const manualEnd = Number(opts.rangeEndMs) > 0 ? Math.min(Number(opts.rangeEndMs), now) : 0;
  const manual = !!(manualStart && manualEnd && manualEnd > manualStart);
  const maxWindows = Math.max(1, Math.min(manual ? 60 : 24, Number(opts.maxWindows) || (manual ? 48 : 12)));
  const mainQueryType = Number(opts.queryType) === 1 || Number(opts.queryType) === 3 ? Number(opts.queryType) : 2;
  const cursorFloor = manual ? 0 : now - 3500000 * maxWindows;
  const cursorBase = manual
    ? manualStart
    : (channel.lastOrderCursorMs && channel.lastOrderCursorMs > now - 86400000
      ? channel.lastOrderCursorMs - 60000
      : now - 3500000 * maxWindows);
  let cursor = manual ? cursorBase : Math.min(cursorBase, now - 60000);
  if (!manual && cursor < cursorFloor) cursor = cursorFloor;
  const endLimit = manual ? manualEnd : now;
  let windows = 0;
  let pagesFetched = 0;
  let fetched = 0;
  const orders = [];
  while (cursor < endLimit && windows < maxWindows) {
    const end = Math.min(cursor + 3500000, endLimit);
    let page = 1;
    let lastPage = 1;
    do {
      const res = await jutuike.getOrders({
        apiKey, startTime: cursor, endTime: end, queryType: mainQueryType,
        page, pageSize: 100, fetchImpl: opts.fetchImpl, baseUrl: opts.baseUrl, timeoutMs: opts.timeoutMs
      });
      pagesFetched += 1;
      fetched += res.items.length;
      for (const o of res.items) orders.push(o);
      lastPage = res.lastPage;
      page += 1;
    } while (page <= lastPage && page <= 10);
    cursor = end;
    windows += 1;
  }

  // 支付时间回补扫描：聚推客订单为延迟回传，若上游 modified_time 记录的是下单时间/回传间隔较长，
  // 仅按「更新时间游标」会永久漏单。每次同步额外按支付时间（query_type=1）回扫最近 lookbackHours 小时，
  // 手动重拉时按指定区间回扫，确保延迟订单与历史遗漏订单都能被拉回并建单。
  const reconcileErrors = [];
  // 手动区间回补模式可通过 sweepPayTime 额外按支付时间（query_type=1）扫描同一区间，
  // 用于捞回延迟回传（modified_time 停留旧时间）的订单
  const sweepEnabled = !manual || opts.sweepPayTime === true;
  const lookbackHours = manual ? 0 : Math.max(0, Number(opts.lookbackHours != null ? opts.lookbackHours : 6));
  const sweepStart = manual
    ? (sweepEnabled ? manualStart : 0)
    : (lookbackHours > 0 ? Math.max(0, endLimit - lookbackHours * 3600000) : 0);
  const sweepEnd = manual ? (sweepEnabled ? manualEnd : 0) : endLimit;
  let sweepWindows = 0;
  if (sweepStart && sweepEnd > sweepStart) {
    const sweepMax = manual ? maxWindows : Math.ceil((sweepEnd - sweepStart) / 3300000) + 1;
    let sCursor = sweepStart;
    while (sCursor < sweepEnd && sweepWindows < sweepMax) {
      const sEnd = Math.min(sCursor + 3300000, sweepEnd);
      try {
        let page = 1;
        let lastPage = 1;
        do {
          const res = await jutuike.getOrders({
            apiKey, startTime: sCursor, endTime: sEnd, queryType: 1,
            page, pageSize: 100, fetchImpl: opts.fetchImpl, baseUrl: opts.baseUrl, timeoutMs: opts.timeoutMs
          });
          pagesFetched += 1;
          fetched += res.items.length;
          for (const o of res.items) orders.push(o);
          lastPage = res.lastPage;
          page += 1;
        } while (page <= lastPage && page <= 10);
      } catch (e) {
        reconcileErrors.push(String((e && e.message) || e).slice(0, 120));
      }
      sCursor = sEnd;
      sweepWindows += 1;
    }
  }

  // 抖音团购（本地生活）订单：独立接口，最多拉近 2 个窗口，控制请求量
  const douyinErrors = [];
  if (opts.includeDouyinLocal !== false) {
    let dCursor = manual ? cursorBase : Math.min(cursorBase, now - 60000);
    if (!manual && dCursor < now - 3500000) dCursor = now - 3500000;
    let dWindows = 0;
    const dMaxWindows = manual ? maxWindows : Math.min(2, maxWindows);
    while (dCursor < endLimit && dWindows < dMaxWindows) {
      const dEnd = Math.min(dCursor + 3500000, endLimit);
      try {
        const res = await jutuike.getDouyinLifeOrders({
          apiKey, startTime: dCursor, endTime: dEnd, queryType: 1, page: 1, pageSize: 20,
          fetchImpl: opts.fetchImpl, baseUrl: opts.baseUrl, timeoutMs: opts.timeoutMs
        });
        pagesFetched += 1;
        fetched += res.items.length;
        for (const o of res.items) orders.push({ ...o, __douyinLocal: true });
      } catch (e) {
        douyinErrors.push(String((e && e.message) || e).slice(0, 120));
        break;
      }
      dCursor = dEnd;
      dWindows += 1;
    }
  }

  let matched = 0;
  let unmatched = 0;
  let invalidSkipped = 0;
  let created = 0;
  let confirmed = 0;
  let settled = 0;
  let refunded = 0;
  let autoAttributed = 0;
  // 合并多窗口（更新时间游标窗口 + 支付时间回补窗口 + 抖音本地生活）结果并按订单号去重，状态优先级取更高者
  const normalizedOrders = [];
  const indexBySn = new Map();
  for (const raw of orders) {
    const norm = raw && raw.__douyinLocal ? normalizeDouyinLocalOrder(raw) : normalizeOrder(raw);
    if (!norm) { invalidSkipped += 1; continue; }
    const prevIdx = indexBySn.get(norm.orderSn);
    if (prevIdx === undefined) {
      indexBySn.set(norm.orderSn, normalizedOrders.length);
      normalizedOrders.push(norm);
    } else if (Number(norm.status) > Number(normalizedOrders[prevIdx].status)) {
      normalizedOrders[prevIdx] = norm;
    }
  }
  for (const norm of normalizedOrders) {
    let local = (await ctx.store.findBy('orders', 'channelOrder', ['jutuike', norm.orderSn]))[0] || null;
    if (!local) {
      // 跨渠道查重：同一上游单已在直连渠道建单时复用，避免重复建单与重复计佣
      local = await require('../services/orders').findOrderAcrossChannels(ctx, 'jutuike', norm.orderSn);
    }
    if (!local) {
      if (![1, 2, 3].includes(norm.status)) {
        // 未支付 / 已失效且本地无订单：无需建单
        if (norm.status === 4) invalidSkipped += 1;
        continue;
      }
      let click = await findClickBySid(ctx, norm.sid);
      if ((!click || !click.userId || click.shareOnly) && !norm.__douyinLocal) {
        const orderMs = jutuike.parseDateTime(norm.payTime || norm.createTime || '') || now;
        const fb = await findFallbackClick(ctx, norm, orderMs);
        if (fb && fb.userId && !fb.shareOnly) click = { ...fb, __fallbackAttribution: true, __fallbackReason: norm.actId ? 'activity_nearest_click' : 'unique_channel_click' };
      }
      let err = null;
      if (!click || !click.userId || click.shareOnly) {
        err = 'ATTRIBUTION_MISSING';
      } else {
        try {
          const res = await createOrderFromUpstream(ctx, norm, click, now);
          if (res.error) err = res.error;
          else {
            local = await ctx.store.get('orders', res.orderId);
            created += 1;
            if (click.__fallbackAttribution) autoAttributed += 1;
            await resolveDeadLetters(ctx, norm.orderSn, res.orderId);
          }
        } catch (e) {
          err = e.message || 'ORDER_CREATE_FAILED';
        }
      }
      if (err) {
        unmatched += 1;
        await recordDeadLetter(ctx, norm, err);
        continue;
      }
      matched += 1;
    } else {
      matched += 1;
      await resolveDeadLetters(ctx, norm.orderSn, local.id);
      try {
        const fresh = await ctx.store.get('orders', local.id);
        if (fresh) {
          await ctx.store.update('orders', local.id, {
            upstreamOrderId: norm.orderSn,
            upstreamStatus: norm.statusText,
            upstreamSyncedAt: now,
            upstreamCreatedAt: norm.createTimeMs || fresh.upstreamCreatedAt || null,
            upstreamPaidAt: norm.payTimeMs || fresh.upstreamPaidAt || null,
            updatedAt: now
          }, { expectedVersion: fresh._v });
        }
      } catch (e) {
        await recordDeadLetter(ctx, norm, e.message || 'UPSTREAM_UPDATE_FAILED');
      }
    }
    if (!local) continue;
    try {
      const pr = await progressOrder(ctx, local.id, norm, now);
      if (pr.action === 'confirmed') confirmed += 1;
      else if (pr.action === 'settled') settled += 1;
      else if (pr.action === 'refunded') refunded += 1;
      else if (pr.action === 'settle_failed') await recordDeadLetter(ctx, norm, `SETTLE_FAILED:${pr.error || ''}`);
    } catch (e) {
      await recordDeadLetter(ctx, norm, e.message || 'ORDER_PROGRESS_FAILED');
    }
  }

  if (channel && channel.key && !opts.skipCursorUpdate) {
    await ctx.store.transaction(async (tx) => {
      const fresh = await tx.get('channels', channel.key);
      if (fresh) await tx.update('channels', channel.key, { lastOrderCursorMs: cursor, updatedAt: Date.now() }, { expectedVersion: fresh._v });
    });
  }

  return {
    windows, pagesFetched, fetched, matched, unmatched, invalidSkipped, created, confirmed, settled, refunded,
    autoAttributed, sweepWindows, reconcileErrors, cursor, douyinErrors
  };
}

async function syncAll(ctx, channel, opts = {}) {
  const errors = [];
  let activities = null;
  let orders = null;
  let ecommerce = null;
  try {
    activities = await syncActivities(ctx, channel, opts);
  } catch (e) {
    errors.push(`商品/活动同步失败：${e.message}`);
  }
  try {
    orders = await syncOrders(ctx, channel, opts);
  } catch (e) {
    errors.push(`订单同步失败：${e.message}`);
  }
  if (opts.includeEcommerce) {
    try {
      ecommerce = await syncEcommerce(ctx, channel, opts);
      if (ecommerce.errors && ecommerce.errors.length) errors.push(...ecommerce.errors.slice(0, 3));
    } catch (e) {
      errors.push(`电商商品同步失败：${e.message}`);
    }
  }
  // 抖音电商 + 抖音团购（权限未开通时仅记录提示，不影响聚推客其它业务同步结果）
  let douyin = null;
  if (opts.includeDouyin) {
    try {
      douyin = await syncDouyin(ctx, channel, opts);
    } catch (e) {
      douyin = { ok: false, errors: [`抖音同步失败：${e.message}`], upserted: 0 };
    }
  }
  return { ok: errors.length === 0, activities, orders, ecommerce, douyin, errors, syncedAt: Date.now() };
}

/**
 * 长尾佣金刷新：美团赚等活动的真实佣金可能在渠道延迟结算后才出现（例如次月入账）。
 * 对近 N 天内聚推客渠道中佣金为 0 或仍为预估的订单，按订单号回查上游；
 * 一旦拿到真实佣金 > 0，走正常推进逻辑（零佣金已完结订单会被重新打开并按真实佣金核算/入账）。
 */
async function refreshOrderCommissions(ctx, opts = {}) {
  const now = opts.nowMs || Date.now();
  const days = Math.min(120, Math.max(1, Number(opts.days) || 60));
  const maxOrders = Math.min(300, Math.max(1, Number(opts.maxOrders) || 120));
  const channel = await ctx.store.get('channels', 'jutuike');
  if (!channel || channel.status !== 'connected') return { skipped: true, reason: 'channel_not_connected' };
  const apiKey = opts.apiKey || getApiKey(ctx, channel);
  const since = now - days * 86400000;
  // 走 (channelKey, createdAt) 联合索引按时间窗口查，避免订单表增长后整表扫描
  let list = [];
  try {
    const res = await ctx.store.query('orders', {
      where: { channelKey: 'jutuike' },
      range: { createdAt: { gte: since } },
      orderBy: 'createdAt', orderDir: 'desc', limit: 2000, skipCount: true
    });
    list = ((res && res.items) || []).filter((o) => o
      && o.channelKey === 'jutuike' && o.upstreamOrderId
      && Number(o.createdAt) >= since
      && !['refunded', 'reversed'].includes(o.status)
      && ((Number(o.netCCents) || 0) <= 0 || o.commissionSource !== 'actual'));
  } catch (e) {
    list = await ctx.store.list('orders', (o) => o
      && o.channelKey === 'jutuike' && o.upstreamOrderId
      && Number(o.createdAt) >= since
      && !['refunded', 'reversed'].includes(o.status)
      && ((Number(o.netCCents) || 0) <= 0 || o.commissionSource !== 'actual'));
    list.sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
  }
  list = list.slice(0, maxOrders);
  let checked = 0;
  let updated = 0;
  let settled = 0;
  const errors = [];
  for (const o of list) {
    const timeMs = Number(o.upstreamPaidAt) > 0
      ? Number(o.upstreamPaidAt)
      : (Number(o.upstreamCreatedAt) > 0 ? Number(o.upstreamCreatedAt) : (Number(o.createdAt) || now));
    const start = timeMs - 30 * 60000;
    const end = start + 59 * 60000 - 1000;
    let raw = null;
    for (const qt of [1, 3]) {
      try {
        const res = await jutuike.getOrders({
          apiKey, startTime: start, endTime: end, queryType: qt, orderSn: o.upstreamOrderId,
          page: 1, pageSize: 20, fetchImpl: opts.fetchImpl, baseUrl: opts.baseUrl, timeoutMs: opts.timeoutMs
        });
        raw = (res.items || []).find((x) => String((x && x.order_sn) || '') === String(o.upstreamOrderId)) || null;
        if (raw) break;
      } catch (e) {
        errors.push(`${o.upstreamOrderId}:${String((e && e.message) || e).slice(0, 80)}`);
        break;
      }
    }
    checked += 1;
    if (!raw) continue;
    const norm = normalizeOrder(raw);
    if (!norm) continue;
    // 上游仍返回 0 佣金：保留原状态等待下次刷新，不伪造佣金
    if (!(Number(norm.commissionCents) > 0)) continue;
    try {
      const fresh = await ctx.store.get('orders', o.id);
      if (!fresh) continue;
      const pr = await progressOrder(ctx, fresh.id, norm, now);
      if (pr.action === 'settled') settled += 1;
      if (pr.action && pr.action !== 'noop') updated += 1;
    } catch (e) {
      errors.push(`${o.id}:${String((e && e.message) || e).slice(0, 80)}`);
    }
  }
  return { total: list.length, checked, updated, settled, errors: errors.slice(0, 10) };
}

module.exports = {
  mapScene, syncActivities, syncOrders, syncEcommerce, syncDouyinEcommerce, syncDouyinLocal, syncDouyin, syncAll,
  normalizeOrder, normalizeDouyinLocalOrder, normalizeEcommerceProduct, normalizeDouyinEcProduct, normalizeDouyinLocalProduct,
  findClickBySid, getPubId, ecProductId, replaceSourceProducts, listActiveSceneProducts,
  createOrderFromUpstream, progressOrder, recordDeadLetter, getApiKey, refreshOrderCommissions
};
