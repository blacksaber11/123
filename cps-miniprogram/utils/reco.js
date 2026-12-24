/**
 * 用户点击习惯推荐（本地行为记录，用于首页商品分组排序）
 * 规则：
 * 1) 优先展示用户点击过的商品（同 id 同平台权重最高）；
 * 2) 其次优先展示同类商品（同商家类别 > 同品牌 / 同门店 > 同场景 > 同分类 > 同标签）；
 * 3) 按点击时间衰减与点击次数加权，兼顾近期兴趣；
 * 4) 无行为记录时保持 catalog.sortLocalList 的“3km 内 + 60~120 元档 + 稳定打散”基础顺序；
 * 5) 仅影响单一平台内的排序与分组顺序，不改变分平台展示的合规原则。
 */
const catalog = require('./catalog');
const prefs = require('./prefs');

const KEY = 'cps_mp_click_history_v2';
const MAX_ITEMS = 80;
const NEAR_SCENES = ['waimai', 'instant', 'groupbuy', 'hotel', 'ticket'];
function isLocalScene(p) { return !!(p && NEAR_SCENES.indexOf(p.scene) >= 0); }
function distTier(p) {
  const d = Number(p && p.distanceKm);
  if (!Number.isFinite(d) || p.distanceKm == null) return 3;
  if (d <= 3) return 0;
  if (d <= 10) return 1;
  return 2;
}

function readHistory() {
  try {
    const arr = wx.getStorageSync(KEY);
    return Array.isArray(arr) ? arr : [];
  } catch (e) {
    return [];
  }
}

function writeHistory(arr) {
  try { wx.setStorageSync(KEY, arr.slice(0, MAX_ITEMS)); } catch (e) { /* 忽略 */ }
}

function merchantOf(p) {
  if (!p || !p.scene) return '';
  if (p.scene === 'groupbuy') return catalog.merchantCategory(p, 'groupbuy');
  return '';
}

function trackClick(p) {
  if (!p || !p.id) return;
  const arr = readHistory();
  const now = Date.now();
  const idx = arr.findIndex(h => h && h.id === p.id && h.platform === p.platform);
  const entry = {
    id: String(p.id),
    platform: String(p.platform || ''),
    scene: String(p.scene || ''),
    category: String(p.category || ''),
    merchantCategory: merchantOf(p),
    brand: String(p.brand || ''),
    storeId: String(p.storeId || ''),
    tags: (p.tags || []).slice(0, 4),
    title: String(p.title || ''),
    price: Number(p.price) || 0,
    ts: now,
    count: 1
  };
  if (idx >= 0) {
    const old = arr.splice(idx, 1)[0];
    entry.count = Math.min(20, (old.count || 1) + 1);
    arr.unshift(entry);
  } else {
    arr.unshift(entry);
  }
  writeHistory(arr);
}

function history() {
  return readHistory();
}

function clear() {
  try { wx.removeStorageSync(KEY); } catch (e) { /* 忽略 */ }
}

function recencyWeight(ts) {
  const days = Math.max(0, (Date.now() - Number(ts || 0)) / 86400000);
  return Math.max(0.15, Math.exp(-days / 12));
}

/** 计算单个商品与用户点击习惯的匹配分（越高越优先） */
function interestScore(p, hist) {
  if (!p) return 0;
  const list = hist || readHistory();
  const pm = merchantOf(p);
  let score = 0;
  list.forEach(h => {
    if (!h) return;
    const w = recencyWeight(h.ts) * Math.min(3, Number(h.count) || 1);
    // 1. 点过的商品本身最优先
    if (h.id === p.id && h.platform === p.platform) {
      score += 160 * w;
      return;
    }
    // 2. 同类商品：商家类别 / 品牌 / 门店 / 场景 / 分类 / 标签
    if (h.merchantCategory && pm && h.merchantCategory === pm) score += 30 * w;
    if (h.brand && p.brand && h.brand === p.brand) score += 32 * w;
    if (h.storeId && p.storeId && h.storeId === p.storeId) score += 24 * w;
    if (h.scene && p.scene && h.scene === p.scene) score += 14 * w;
    if (h.category && p.category && h.category === p.category) score += 22 * w;
    if (Array.isArray(h.tags) && Array.isArray(p.tags)) {
      let overlap = 0;
      h.tags.forEach(t => { if (p.tags.indexOf(t) >= 0) overlap += 1; });
      score += overlap * 5 * w;
    }
  });
  // 叠加本地偏好标签得分（火锅/麻辣烫等口味及相似口味；带时间衰减与归一化）
  score += prefs.score(p);
  // 行为分只来源于点击/同类偏好 + 本地口味偏好（佣金不再压过距离与价格合适度）
  return score;
}

/**
 * 同一平台内的商品排序：
 * 1) 本地生活（外卖/团购/闪购/酒店/门票）：统一复用 catalog.sortLocalList
 *    （3km 内优先 → 60~120 元档优先 → 点击/口味偏好 → 同档稳定打散，可注入 seed）；
 * 2) 非本地场景（电商等）：保持原有按点击兴趣排序，不套用本地排序；
 * 3) 其余保持原顺序，避免高佣高价商品被提到首屏。
 */
function rank(list, hist, opts) {
  const arr = list || [];
  const h = hist || readHistory();
  const o = opts || {};
  if (arr.length && arr.every(isLocalScene)) {
    return catalog.sortLocalList(arr, { hist: h, seed: o.seed });
  }
  return arr
    .map((p, i) => {
      const local = isLocalScene(p);
      const price = Number(p && p.price) || 0;
      return {
        p, i, local,
        dt: local ? distTier(p) : 1,
        pt: local ? catalog.localPriceTier(p) : 1,
        price,
        s: interestScore(p, h)
      };
    })
    .sort((a, b) => {
      if (a.local && b.local) {
        if (a.dt !== b.dt) return a.dt - b.dt;
        if (a.pt !== b.pt) return a.pt - b.pt;
        return (b.s - a.s) || (a.i - b.i);
      }
      if (a.local !== b.local && a.dt !== b.dt) return a.dt - b.dt;
      return (b.s - a.s) || (a.i - b.i);
    })
    .map(x => x.p);
}

/** 按用户历史点击最多的平台选默认平台；无历史返回首个可用平台 */
function pickPlatform(platforms, hist) {
  const list = platforms || [];
  if (!list.length) return '';
  const h = hist || readHistory();
  const counts = {};
  h.forEach(x => {
    if (!x || !x.platform) return;
    counts[x.platform] = (counts[x.platform] || 0) + (Number(x.count) || 1);
  });
  let best = list[0];
  let bestCount = counts[best] || 0;
  list.forEach(pl => {
    const c = counts[pl] || 0;
    if (c > bestCount) { bestCount = c; best = pl; }
  });
  return best;
}

module.exports = {
  trackClick, history, clear, interestScore, rank, pickPlatform, recencyWeight
};
