'use strict';

/**
 * 门店套餐聚合工具：
 * - 实时检索由 cityCatalog.searchCityLive 统一完成（同城+关键词缓存、并发限制、落库复用转链归因）；
 * - 本模块负责把搜索到的商品按门店聚合，组内套餐按“平台预计到手价”从低到高排序，
 *   解决用户搜到一家店后直接比较该店全部套餐、挑最便宜套餐的需求。
 */

function finalPriceCentsOf(v) {
  const price = Math.round((Number(v && v.price != null ? v.price : 0) || 0) * 100);
  const beans = Math.max(0, Math.round(Number(v && v.estimateBeans) || 0));
  return Math.max(0, price - beans);
}

function priceFixed(cents) {
  return (Math.max(0, Math.round(Number(cents) || 0)) / 100).toFixed(2);
}

/**
 * 按门店聚合套餐，组内按平台预计到手价从低到高排序（同价按售价升序、预计返豆降序）。
 * 每个门店返回最低到手价套餐与全部套餐，便于用户进一家店直接挑最便宜套餐。
 */
function buildStoreGroups(views) {
  const map = new Map();
  (Array.isArray(views) ? views : []).forEach((v) => {
    if (!v || v.pending || v.price == null) return;
    const storeName = String(v.storeName || v.shopName || v.brand || '').trim();
    const storeId = String(v.storeId || '').trim();
    if (!storeName && !storeId) return;
    const key = storeId ? (`id:${storeId}`) : (`nm:${storeName}|${String(v.storeAddr || '').trim()}`);
    let group = map.get(key);
    if (!group) {
      group = {
        key,
        storeId,
        storeName: storeName || '商家',
        storeAddr: v.storeAddr || v.address || '',
        brand: v.brand || '',
        rating: v.rating || '',
        city: v.city || '',
        platform: v.platform || '',
        packages: []
      };
      map.set(key, group);
    }
    if (!group.storeAddr && (v.storeAddr || v.address)) group.storeAddr = v.storeAddr || v.address;
    if (!group.rating && v.rating) group.rating = v.rating;
    const finalCents = finalPriceCentsOf(v);
    group.packages.push({
      ...v,
      finalPriceCents: finalCents,
      finalPrice: priceFixed(finalCents)
    });
  });
  const groups = Array.from(map.values()).map((g) => {
    g.packages.sort((a, b) => (a.finalPriceCents - b.finalPriceCents)
      || ((Number(a.price) || 0) - (Number(b.price) || 0))
      || ((Number(b.estimateBeans) || 0) - (Number(a.estimateBeans) || 0))
      || String(a.id).localeCompare(String(b.id)));
    g.packageCount = g.packages.length;
    g.lowestFinalPriceCents = g.packages[0].finalPriceCents;
    g.lowestFinalPrice = g.packages[0].finalPrice;
    g.lowestPriceCents = g.packages.reduce((m, p) => Math.min(m, Math.round((Number(p.price) || 0) * 100)), Number.MAX_SAFE_INTEGER);
    g.lowestPrice = priceFixed(g.lowestPriceCents === Number.MAX_SAFE_INTEGER ? 0 : g.lowestPriceCents);
    g.highestBeans = g.packages.reduce((m, p) => Math.max(m, Number(p.estimateBeans) || 0), 0);
    return g;
  });
  groups.sort((a, b) => (a.lowestFinalPriceCents - b.lowestFinalPriceCents)
    || (b.packageCount - a.packageCount)
    || String(a.storeName).localeCompare(String(b.storeName), 'zh-CN'));
  return groups;
}

module.exports = { buildStoreGroups, finalPriceCentsOf };
