'use strict';

/**
 * 门店索引（stores 集合）：
 * - 商品券是“商品级”数据，单店/长尾店无法靠关键词词表提前铺全；
 * - 每次搜索（本地命中、同城实时检索）都把出现的门店沉淀到 stores，形成可复用的城市门店索引；
 * - 门店名精确/包含匹配优先于套餐标题子串匹配，避免“十足便利店”搜出“湘味十足”等噪音。
 */
const crypto = require('node:crypto');

const LOCAL_STORE_SCENES = new Set(['waimai', 'groupbuy', 'instant', 'hotel', 'ticket']);

// 门店类关键词后缀（出现这些词时，优先按门店名聚合结果）
const STORE_SUFFIX_RE = /(便利店|超市|零食|商店|百货|商场|广场|药房|药店|酒店|民宿|宾馆|客栈|餐厅|饭店|餐馆|面馆|粉店|烧烤|火锅|烤肉|咖啡|奶茶|茶饮|烘焙|蛋糕|理发|美发|美容|美甲|足疗|按摩|健身|洗车|影院|医院|诊所|口腔|摄影|花店|水果|生鲜|宠物|洗衣|快递|驿站|店|馆|坊|铺|楼|城|行|社|吧|屋|房|站)$/;

// 宽泛品类词：按标题/品类匹配更合适，不按门店名硬过滤
const BROAD_CATEGORY_WORDS = new Set([
  '火锅', '烧烤', '奶茶', '咖啡', '甜品', '蛋糕', '面包', '烤肉', '自助餐', '麻辣烫', '酸菜鱼', '小龙虾',
  '海鲜', '日料', '川菜', '湘菜', '粤菜', '小吃', '快餐', '早餐', '夜宵', '水果', '生鲜', '零食', '酒水',
  '饮料', '百货', '超市', '酒店', '民宿', '门票', '电影', '足疗', '按摩', '美发', '美甲', '健身', '洗车',
  '宠物', '药店', '亲子', '游泳', '培训', '家政', '维修', '摄影', '鲜花', '双人餐', '套餐', '代金券',
  '优惠券', '团购', '外卖', '美食'
]);

function compactKw(v) {
  return String(v == null ? '' : v).toLowerCase().replace(/[\s\u3000（）()【】\[\]<>《》"'“”‘’·•,，。.、;；:：!！?？/\\|\-_—]/g, '');
}

function cleanText(v, max) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max || 120);
}

/** 门店名去掉分店括号后得到主名，用于别名检索与聚合 */
function coreStoreName(name) {
  const raw = cleanText(name, 120);
  if (!raw) return '';
  const stripped = raw.replace(/[（(【\[].*?[）)】\]]/g, '').trim();
  return stripped || raw;
}

function hasStoreName(item) {
  if (!item) return false;
  return !!(cleanText(item.storeName, 120) || cleanText(item.shopName, 120) || cleanText(item.hotelName, 120));
}

function storeTextOf(item) {
  if (!item) return '';
  return compactKw([
    item.storeName, item.shopName, item.hotelName, item.brand,
    coreStoreName(item.storeName), coreStoreName(item.shopName), coreStoreName(item.hotelName),
    item.storeAddr, item.address, item.district, item.mallName, item.branchName, item.title
  ].filter(Boolean).join('|'));
}

function isSubsequence(needle, text) {
  if (!needle) return true;
  let j = 0;
  for (let i = 0; i < text.length && j < needle.length; i += 1) {
    if (text[i] === needle[j]) j += 1;
  }
  return j === needle.length;
}

/**
 * 当前结果的店名/品牌是否命中搜索词（非标题沾边）
 * - 直接包含：王和李、十足便利店
 * - 组合词（品牌 + 商场/分店，如 王和李环宇城 → 王和李·海鲜火锅大排档（环宇城店））：要求字符按顺序出现在门店文本中
 */
function storeKeywordHit(item, keyword) {
  const kw = compactKw(keyword);
  if (!kw || !item) return false;
  const st = storeTextOf(item);
  if (!st) return false;
  if (st.includes(kw)) return true;
  if (kw.length >= 4 && isSubsequence(kw, st)) return true;
  return false;
}

/** 是否需要启用“门店名优先”过滤：3 字以上且不是宽泛品类词 */
function shouldFocusStore(keyword) {
  const kw = compactKw(keyword);
  if (kw.length < 3) return false;
  if (BROAD_CATEGORY_WORDS.has(kw)) return false;
  // 明确带门店后缀，或长度 >=3 的品牌/店名（如 好想来、海底捞、十足便利店）
  return STORE_SUFFIX_RE.test(kw) || kw.length >= 3;
}

/** 若结果里存在门店名命中，则只保留门店命中项；没有命中返回 null（沿用原推荐/排序） */
function filterStoreFocus(items, keyword) {
  const list = Array.isArray(items) ? items : [];
  if (!shouldFocusStore(keyword)) return null;
  const hits = list.filter(it => storeKeywordHit(it, keyword));
  return hits.length ? hits : null;
}

function storeDocId(item, cityName) {
  const platform = String(item.channelKey || 'meituan').toLowerCase().replace(/[^a-z0-9]/g, '') || 'meituan';
  const storeId = cleanText(item.storeId, 80);
  if (/^[A-Za-z0-9_-]{4,80}$/.test(storeId)) return `${platform}_${storeId}`.slice(0, 120);
  const name = cleanText(item.storeName || item.shopName || item.hotelName, 80);
  const addr = cleanText(item.storeAddr || item.address, 80);
  const h = crypto.createHash('md5').update(`${cityName || ''}|${name}|${addr}`).digest('hex').slice(0, 24);
  return `${platform}_nm_${h}`;
}

function numPriceCents(item) {
  if (Number.isFinite(Number(item.priceCents)) && Number(item.priceCents) > 0) return Math.round(Number(item.priceCents));
  if (Number.isFinite(Number(item.price)) && Number(item.price) > 0) return Math.round(Number(item.price) * 100);
  return 0;
}

function isLocalStoreItem(item) {
  if (!item) return false;
  const scene = String(item.scene || '').trim();
  if (scene && LOCAL_STORE_SCENES.has(scene)) return true;
  const ck = String(item.channelKey || '').toLowerCase();
  if (ck === 'meituan') return true;
  const platform = String(item.platform || '');
  return /美团/.test(platform) && scene !== 'ec';
}

/** 从商品/视图列表聚合门店文档（同一门店多套餐合并） */
function buildStoreDocs(cityName, items, source) {
  const groups = new Map();
  const now = Date.now();
  const city = cleanText(cityName, 60);
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || item.synthetic) continue;
    if (!isLocalStoreItem(item)) continue;
    if (!hasStoreName(item) && !cleanText(item.storeId, 80)) continue;
    const storeName = cleanText(item.storeName || item.shopName || item.hotelName, 120) || '未知门店';
    const id = storeDocId(item, city || item.city || '');
    let g = groups.get(id);
    if (!g) {
      g = {
        id,
        storeId: cleanText(item.storeId, 80),
        storeName,
        coreName: coreStoreName(storeName),
        brand: cleanText(item.brand, 80),
        city: city || cleanText(item.city, 60),
        district: cleanText(item.district, 30),
        street: cleanText(item.street, 30),
        address: cleanText(item.storeAddr || item.address, 120),
        channelKey: cleanText(item.channelKey, 30) || (String(item.platform || '').includes('美团') ? 'meituan' : ''),
        platform: cleanText(item.platform, 30) || '美团',
        scenes: new Set(),
        categories: new Set(),
        rating: '',
        minPriceCents: 0,
        productCount: 0,
        sourceSet: new Set(),
        updatedAt: now,
        lastSeenAt: now
      };
      if (!g.channelKey) g.channelKey = 'meituan';
      g.sourceSet.add(source || 'search');
      groups.set(id, g);
    }
    if (item.scene) g.scenes.add(String(item.scene));
    if (item.category) g.categories.add(String(item.category).slice(0, 30));
    if (!g.address && (item.storeAddr || item.address)) g.address = cleanText(item.storeAddr || item.address, 120);
    if (!g.district && item.district) g.district = cleanText(item.district, 30);
    if (!g.street && item.street) g.street = cleanText(item.street, 30);
    if (!g.storeId && item.storeId) g.storeId = cleanText(item.storeId, 80);
    if (!g.rating && item.rating) g.rating = cleanText(item.rating, 40);
    if (!g.brand && item.brand) g.brand = cleanText(item.brand, 80);
    if (!g.updatedAt && item.updatedAt) g.updatedAt = Number(item.updatedAt) || now;
    const pc = numPriceCents(item);
    if (pc > 0 && (!g.minPriceCents || pc < g.minPriceCents)) g.minPriceCents = pc;
    g.productCount += 1;
    if (source) g.sourceSet.add(source);
  }
  const docs = [];
  for (const g of groups.values()) {
    const aliases = Array.from(new Set([g.storeName, g.coreName, g.brand].filter(Boolean)));
    const searchText = compactKw([aliases.join(' '), g.coreName, g.brand, g.address, g.district].filter(Boolean).join(' '));
    const doc = {
      id: g.id,
      storeId: g.storeId,
      storeName: g.storeName,
      coreName: g.coreName,
      brand: g.brand,
      aliases,
      aliasesText: aliases.join(' '),
      searchText,
      city: g.city,
      district: g.district,
      street: g.street,
      address: g.address,
      channelKey: g.channelKey || 'meituan',
      platform: g.platform || '美团',
      scenes: Array.from(g.scenes),
      scene: Array.from(g.scenes)[0] || '',
      categories: Array.from(g.categories),
      rating: g.rating,
      minPriceCents: g.minPriceCents,
      productCount: g.productCount,
      status: 'active',
      source: Array.from(g.sourceSet).join(','),
      updatedAt: now,
      lastSeenAt: now
    };
    docs.push(doc);
  }
  return docs;
}

/** 搜索即入库：把搜索结果/实时检索得到的门店写入 stores（失败不影响搜索主流程） */
async function upsertFromProducts(ctx, cityName, items, source) {
  if (!ctx || !ctx.store || typeof ctx.store.bulkUpsert !== 'function') return 0;
  const docs = buildStoreDocs(cityName, items, source || 'search');
  if (!docs.length) return 0;
  const rows = docs.map(doc => ({
    id: doc.id,
    patch: doc,
    insert: doc,
    updatedAt: doc.updatedAt
  }));
  try {
    const r = await ctx.store.bulkUpsert('stores', rows, { lockExisting: false });
    return Number(r && r.upserted) || docs.length;
  } catch (e) {
    return 0;
  }
}

/** 门店索引检索：按城市 + 门店名/品牌/别名包含匹配，返回命中的门店文档 */
async function searchStores(ctx, cityName, keyword, limit) {
  if (!ctx || !ctx.store || typeof ctx.store.query !== 'function') return [];
  const city = cleanText(cityName, 60);
  const kw = compactKw(keyword).slice(0, 40);
  if (!city || !kw) return [];
  try {
    // 用归一化 searchText（去括号/空格/标点）匹配：搜完整分店名「十足便利店（杭州华联大厦店）」也能命中
    const res = await ctx.store.query('stores', {
      where: { city, status: 'active' },
      search: { keyword: kw, fields: ['searchText'] },
      orderBy: 'updatedAt', orderDir: 'desc',
      limit: Math.max(1, Math.min(50, Number(limit) || 20)), offset: 0, skipCount: true,
      forceIndex: 'idx_stores_city_status_updated'
    });
    return (res && Array.isArray(res.items) ? res.items : []).filter(Boolean);
  } catch (e) {
    return [];
  }
}

module.exports = {
  compactKw,
  coreStoreName,
  storeKeywordHit,
  shouldFocusStore,
  filterStoreFocus,
  storeDocId,
  buildStoreDocs,
  upsertFromProducts,
  searchStores
};
