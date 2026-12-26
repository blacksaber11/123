'use strict';

/**
 * 无地图 Key 的本地定位字典：
 *  - 行政区划：内置全国省 / 市 / 区县（data/regions.json），用于文本解析与城市/区县匹配；
 *  - 共享地点：用户通过微信选点确认或手动提交的小区 / 街道（location_places 集合），
 *    带真实坐标的 poi / street 级地点参与搜索与附近推荐；
 *  - 精度分级：poi > street > district > city；只有 poi / street 且坐标有效时保留坐标并参与距离推荐，
 *    district / city 不带坐标，不伪造距离。
 */
const crypto = require('node:crypto');
const REGIONS = require('../data/regions.json');

const COLLECTION = 'location_places';
const ACCURACY_RANK = { city: 0, district: 1, street: 2, poi: 3 };
const RADIUS_BY_ACCURACY = { poi: 3.5, street: 5, district: 0, city: 0 };

const PROVINCE_INDEX = new Map();
const CITY_INDEX = new Map();
const CITY_ALIAS = new Map();
const DISTRICT_INDEX = new Map();

function clean(v, max = 40) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, max);
}

function cityShort(name) {
  return clean(name, 30).replace(/(特别行政区|自治州|地区|盟|市)$/g, '');
}

function provinceShort(name) {
  return clean(name, 30)
    .replace(/(维吾尔自治区|壮族自治区|回族自治区|特别行政区|自治区|省|市)$/g, '');
}

function uniquePush(map, key, val) {
  if (!key) return;
  const list = map.get(key) || [];
  list.push(val);
  map.set(key, list);
}

REGIONS.forEach((reg) => {
  const province = clean(reg.province, 30);
  if (!province) return;
  PROVINCE_INDEX.set(province, province);
  const cities = Array.isArray(reg.cities) ? reg.cities : [];
  cities.forEach((ct) => {
    const city = clean(ct && ct.city, 30);
    if (!city) return;
    const meta = {
      province,
      city,
      short: cityShort(city),
      lat: Number(ct.lat),
      lng: Number(ct.lng),
      districts: Array.isArray(ct.districts) ? ct.districts.map((d) => clean(d, 30)).filter(Boolean) : [],
      supported: !!ct.supported
    };
    CITY_INDEX.set(city, meta);
    if (!CITY_ALIAS.has(meta.short)) CITY_ALIAS.set(meta.short, city);
    if (!CITY_ALIAS.has(city)) CITY_ALIAS.set(city, city);
    meta.districts.forEach((d) => uniquePush(DISTRICT_INDEX, d, meta));
  });
});

const PROVINCE_NAMES = Array.from(PROVINCE_INDEX.keys()).sort((a, b) => b.length - a.length);
const CITY_NAMES = Array.from(CITY_INDEX.keys()).sort((a, b) => b.length - a.length);
const PROVINCE_SHORT = new Map();
PROVINCE_NAMES.forEach((p) => {
  const short = provinceShort(p);
  if (short && !PROVINCE_SHORT.has(short)) PROVINCE_SHORT.set(short, p);
});

function normalizeCoords(lat, lng) {
  const a = Number(lat);
  const b = Number(lng);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  if (a < 18 || a > 54 || b < 73 || b > 136) return null;
  return { lat: a, lng: b };
}

function haversineKm(aLat, aLng, bLat, bLng) {
  const toRad = (d) => (Number(d) * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(bLat - aLat);
  const dLng = toRad(bLng - aLng);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** 城市名 / 简称 → 行政区划元数据 */
function findCity(input) {
  const raw = clean(input, 30);
  if (!raw) return null;
  if (CITY_INDEX.has(raw)) return CITY_INDEX.get(raw);
  const alias = CITY_ALIAS.get(raw) || CITY_ALIAS.get(raw.replace(/市$/, ''));
  if (alias && CITY_INDEX.has(alias)) return CITY_INDEX.get(alias);
  return null;
}

function listProvinces() {
  return Array.from(PROVINCE_INDEX.keys());
}

/** 按经纬度匹配最近的行政区划城市（离线字典，不调用地图商） */
function nearestCity(lat, lng) {
  const coords = normalizeCoords(lat, lng);
  if (!coords) return null;
  let best = null;
  let bestD = Infinity;
  CITY_INDEX.forEach((meta) => {
    if (!Number.isFinite(meta.lat) || !Number.isFinite(meta.lng)) return;
    const d = haversineKm(coords.lat, coords.lng, meta.lat, meta.lng);
    if (d < bestD) { bestD = d; best = meta; }
  });
  if (!best) return null;
  return Object.assign({}, best, { distanceKm: Math.round(bestD * 10) / 10 });
}

/**
 * 从地址文本中解析省 / 市 / 区县 / 街道：
 * 例如「江苏省南京市浦口区泰山街道大桥北路58号」→ 江苏省 / 南京市 / 浦口区 / 泰山街道
 */
function parseAdmin(text, fallbackCity) {
  const s = clean(text, 160);
  const out = { province: '', city: '', district: '', street: '' };
  if (!s) return out;
  let province = '';
  for (const p of PROVINCE_NAMES) {
    if (s.indexOf(p) >= 0) { province = p; break; }
  }
  if (!province) {
    for (const [short, full] of PROVINCE_SHORT) {
      if (short.length >= 2 && s.indexOf(short) >= 0) { province = full; break; }
    }
  }
  const fb = findCity(fallbackCity);
  if (!province && fb) province = fb.province;
  out.province = province;

  let cityMeta = null;
  // 优先当前城市（文本里也出现时），再按全国城市名匹配
  if (fb) {
    if (s.indexOf(fb.city) >= 0 || s.indexOf(fb.short) >= 0) cityMeta = fb;
  }
  if (!cityMeta) {
    for (const name of CITY_NAMES) {
      const meta = CITY_INDEX.get(name);
      if (province && meta.province !== province) continue;
      if (s.indexOf(name) >= 0) { cityMeta = meta; break; }
    }
  }
  if (!cityMeta && fb) {
    // 文本未写城市名时优先沿用当前城市（例如手动选择区县 / 街道）
    for (const d of fb.districts) {
      if (s.indexOf(d) >= 0) { cityMeta = fb; break; }
    }
  }
  if (!cityMeta) {
    // 文本只写了区县：按区县反查唯一城市（限定已识别省份，避免跨省同名区县误判）
    let hit = null;
    DISTRICT_INDEX.forEach((metas, d) => {
      if (hit || s.indexOf(d) < 0) return;
      const list = metas.filter((m) => !province || m.province === province);
      if (list.length === 1) hit = list[0];
    });
    if (hit) cityMeta = hit;
  }
  if (cityMeta) {
    out.city = cityMeta.city;
    out.province = cityMeta.province;
  }

  let district = '';
  if (cityMeta) {
    for (const d of cityMeta.districts) {
      if (s.indexOf(d) >= 0) { district = d; break; }
    }
  }
  if (!district) {
    for (const [d, metas] of DISTRICT_INDEX) {
      if (s.indexOf(d) < 0) continue;
      if (cityMeta && !metas.some((m) => m.city === cityMeta.city)) continue;
      if (province && !metas.some((m) => m.province === province)) continue;
      district = d;
      if (!cityMeta && metas.length === 1) {
        cityMeta = metas[0];
        out.city = cityMeta.city;
        out.province = cityMeta.province;
      }
      break;
    }
  }
  out.district = district;
  if (!cityMeta && fb && (!province || fb.province === province)) {
    out.city = fb.city;
    out.province = fb.province;
  }

  // 街道：在区县（或城市）之后的剩余文本中匹配“XX街道 / XX镇 / XX乡”
  let rest = s;
  const anchor = district || (cityMeta && cityMeta.city) || '';
  if (anchor) {
    const idx = s.indexOf(anchor);
    if (idx >= 0) rest = s.slice(idx + anchor.length);
  }
  const m = /^\s*([\u4e00-\u9fa5]{2,8}?(?:街道|镇|乡))/.exec(rest);
  if (m && m[1] && m[1] !== district && m[1] !== out.city) out.street = m[1];
  return out;
}

function isValidName(name) {
  const n = clean(name, 60);
  if (!n) return false;
  // 明显是行政区划名时不按小区/地点处理
  if (CITY_INDEX.has(n)) return false;
  if (DISTRICT_INDEX.has(n)) return false;
  return true;
}

function looksLikeStreet(name) {
  return /(街道|镇|乡|路|街|大道|巷|胡同|弄)$/.test(clean(name, 60));
}

function buildLabel(o) {
  const detail = o.community || o.street || '';
  const parts = [o.city, o.district && o.district !== o.city ? o.district : '', detail && detail !== o.district ? detail : ''];
  return parts.filter(Boolean).join(' · ') || o.city || '';
}

function buildShortLabel(o) {
  const detail = clean(o.community || o.street, 60);
  if (detail) {
    return o.district && detail.indexOf(o.district) < 0 ? o.district + ' · ' + detail : detail;
  }
  if (o.district) return o.district;
  return o.city || '';
}

function hintOf(accuracy) {
  if (accuracy === 'poi') return '已按你选择的位置推荐附近门店';
  if (accuracy === 'street') return '已按街道推荐附近服务，选择具体小区会更精准';
  if (accuracy === 'district') return '已定位到区县，选择具体小区或街道可看到更近的门店';
  if (accuracy === 'city') return '已定位到城市，选择区县或小区可看到更近的门店';
  return '请选择所在位置';
}

/** 归一化任意定位输入为统一模型（城市 → 区县 → 街道/小区 + 精度），无地图 Key */
function canonicalize(raw) {
  const o = raw || {};
  const coords = normalizeCoords(o.lat, o.lng);
  const name = clean(o.name || o.community, 60);
  const rawDistrict = clean(o.district, 30);
  const rawStreet = clean(o.street, 30);
  const parsed = parseAdmin([o.province, rawDistrict, o.address, name].filter(Boolean).join(' '), o.city);
  // 地址文本中明确出现的城市优先于传入的当前城市，避免选到外地门店时仍落到旧城市
  let meta = findCity(parsed.city) || findCity(o.city);
  if (!meta && coords) meta = nearestCity(coords.lat, coords.lng);
  const province = meta ? meta.province : clean(o.province || parsed.province, 30);
  const city = meta ? meta.city : clean(o.city || parsed.city, 30);
  let district = rawDistrict || parsed.district;
  if (meta && meta.districts.length && district && meta.districts.indexOf(district) < 0) district = '';
  if (!city) district = '';
  let street = rawStreet || parsed.street;
  let community = '';
  if (name && isValidName(name)) {
    if (!street && looksLikeStreet(name)) street = name;
    else if (name !== street) community = name;
  }
  const explicitAccuracy = String(o.accuracy || '').trim().toLowerCase();
  let accuracy = ACCURACY_RANK[explicitAccuracy] !== undefined ? explicitAccuracy : '';
  if (!accuracy) {
    if (coords && community) accuracy = 'poi';
    else if (coords && street) accuracy = 'street';
    else if (district) accuracy = 'district';
    else if (city) accuracy = 'city';
    else accuracy = '';
  }
  if (!city) accuracy = accuracy === 'city' ? 'city' : '';
  // 坐标只在 poi / street 级且有效时保留，低精度不携带坐标、不伪造距离
  if ((accuracy === 'poi' || accuracy === 'street') && !coords) {
    accuracy = district ? 'district' : (city ? 'city' : '');
  }
  const precise = (accuracy === 'poi' || accuracy === 'street') && !!coords;
  const lat = precise && coords ? coords.lat : null;
  const lng = precise && coords ? coords.lng : null;
  const address = clean(o.address, 120) || buildLabel({ city, district, street, community });
  const shortLabel = buildShortLabel({ city, district, street, community });
  return {
    province,
    city,
    district,
    street,
    community,
    address,
    label: buildLabel({ city, district, street, community }) || city,
    shortLabel,
    lat,
    lng,
    accuracy,
    precise,
    radius: RADIUS_BY_ACCURACY[accuracy] || 0,
    source: clean(o.source, 20) || 'dictionary',
    displayHint: hintOf(accuracy),
    supported: !!(meta && meta.supported)
  };
}

function placeId(city, district, name) {
  const key = [clean(city, 30), clean(district, 30), clean(name, 60).toLowerCase()].join('|');
  return 'lp_' + crypto.createHash('md5').update(key).digest('hex').slice(0, 20);
}

function toPlaceDoc(loc, extra) {
  const ex = extra || {};
  return {
    id: placeId(loc.city, loc.district, loc.community || loc.street),
    name: clean(loc.community || loc.street, 60),
    address: clean(loc.address, 120),
    province: loc.province,
    city: loc.city,
    district: loc.district,
    street: loc.street,
    lat: loc.lat,
    lng: loc.lng,
    accuracy: loc.accuracy === 'poi' ? 'poi' : 'street',
    source: clean(ex.source, 20) || 'user',
    createdBy: ex.userId || '',
    status: 'active',
    useCount: 1,
    createdAt: ex.now || Date.now(),
    updatedAt: ex.now || Date.now()
  };
}

/** 保存/更新共享地点（相同城市+区县+名称合并，累计使用次数） */
async function savePlace(ctx, loc, opts = {}) {
  const canonical = canonicalize(loc || {});
  if (!canonical || (canonical.accuracy !== 'poi' && canonical.accuracy !== 'street')) return null;
  if (!canonical.city || !canonical.precise) return null;
  const doc = toPlaceDoc(canonical, opts);
  if (!doc.name) return null;
  let existing = null;
  try { existing = await ctx.store.get(COLLECTION, doc.id); } catch (e) { existing = null; }
  try {
    if (existing) {
      const patch = {
        useCount: (Number(existing.useCount) || 1) + 1,
        address: doc.address || existing.address,
        lat: doc.lat,
        lng: doc.lng,
        accuracy: doc.accuracy,
        street: doc.street || existing.street || '',
        updatedAt: doc.updatedAt
      };
      await ctx.store.update(COLLECTION, existing.id, patch, { expectedVersion: existing._v });
      return Object.assign({}, existing, patch, { id: existing.id });
    }
    await ctx.store.insert(COLLECTION, doc.id, doc);
    return doc;
  } catch (e) {
    // 并发写入冲突时退化为返回已归一化地点，不阻塞用户确认
    return existing || doc;
  }
}

async function listActivePlaces(ctx, city, limit = 400) {
  const where = { status: 'active' };
  const cityName = findCity(city);
  if (cityName) where.city = cityName.city;
  try {
    const res = await ctx.store.query(COLLECTION, { where, limit, offset: 0, skipCount: true });
    return (res && res.items) || [];
  } catch (e) { return []; }
}

/**
 * 本地字典搜索：共享地点优先（带坐标，可选确认），其次行政区划区县 / 城市（不带坐标）。
 */
async function searchPlaces(ctx, { keyword, city, district, limit } = {}) {
  const kw = clean(keyword, 60);
  if (!kw) return [];
  const max = Math.max(1, Math.min(12, Number(limit) || 8));
  const kwLower = kw.toLowerCase();
  const cityMeta = findCity(city);
  const cityName = cityMeta ? cityMeta.city : '';
  const districtName = clean(district, 30);
  const out = [];
  const seen = new Set();
  const push = (item) => {
    const key = item.id || [item.city, item.district, item.name, item.accuracy].join('|');
    if (seen.has(key)) return;
    seen.add(key);
    out.push(item);
  };

  const places = await listActivePlaces(ctx, cityName, 400);
  const matched = places.filter((p) => {
    if (!p) return false;
    if (cityName && p.city && p.city !== cityName) return false;
    if (districtName && p.district && p.district !== districtName) return false;
    const hay = [p.name, p.address, p.street, p.district, p.city].join(' ').toLowerCase();
    return hay.indexOf(kwLower) >= 0;
  });
  matched.sort((a, b) => {
    const an = String(a.name || '').toLowerCase();
    const bn = String(b.name || '').toLowerCase();
    const ae = an === kwLower ? 0 : (an.indexOf(kwLower) >= 0 ? 1 : 2);
    const be = bn === kwLower ? 0 : (bn.indexOf(kwLower) >= 0 ? 1 : 2);
    if (ae !== be) return ae - be;
    return (Number(b.useCount) || 0) - (Number(a.useCount) || 0);
  });
  matched.slice(0, max).forEach((p) => {
    const acc = p.accuracy === 'street' ? 'street' : 'poi';
    push({
      id: p.id,
      name: p.name,
      address: p.address || '',
      province: p.province || '',
      city: p.city || cityName,
      district: p.district || '',
      street: p.street || '',
      lat: Number(p.lat),
      lng: Number(p.lng),
      accuracy: acc,
      source: 'shared',
      tag: acc === 'street' ? '街道' : '小区/地点'
    });
  });

  // 行政区划区县匹配（无坐标，选中后为区县级）
  const districtHits = [];
  const cityScope = cityMeta ? [cityMeta] : Array.from(CITY_INDEX.values());
  cityScope.forEach((meta) => {
    meta.districts.forEach((d) => {
      if (d.toLowerCase().indexOf(kwLower) >= 0) {
        districtHits.push({ meta, d });
      }
    });
  });
  districtHits.slice(0, Math.max(0, max - out.length)).forEach(({ meta, d }) => {
    push({
      id: 'district:' + meta.city + ':' + d,
      name: d,
      address: meta.city + ' ' + d,
      province: meta.province,
      city: meta.city,
      district: d,
      street: '',
      lat: null,
      lng: null,
      accuracy: 'district',
      source: 'admin',
      tag: '区县'
    });
  });

  // 城市匹配（无坐标，选中后为城市级）
  const cityHits = [];
  CITY_INDEX.forEach((meta) => {
    if ((meta.city + meta.short.toLowerCase()).indexOf(kwLower) >= 0
      || meta.city.toLowerCase().indexOf(kwLower) >= 0
      || meta.short.toLowerCase().indexOf(kwLower) >= 0) {
      cityHits.push(meta);
    }
  });
  cityHits.slice(0, Math.max(0, max - out.length)).forEach((meta) => {
    push({
      id: 'city:' + meta.city,
      name: meta.city,
      address: meta.province,
      province: meta.province,
      city: meta.city,
      district: '',
      street: '',
      lat: null,
      lng: null,
      accuracy: 'city',
      source: 'admin',
      tag: '城市'
    });
  });
  return out.slice(0, max);
}

/** 区县下街道列表：来自共享地点字典（无需高德/腾讯 Key） */
async function listStreets(ctx, { city, district } = {}) {
  const cityMeta = findCity(city);
  const cityName = cityMeta ? cityMeta.city : clean(city, 30);
  const districtName = clean(district, 30);
  if (!cityName) return [];
  const places = await listActivePlaces(ctx, cityName, 500);
  const seen = new Set();
  const out = [];
  places.forEach((p) => {
    if (!p) return;
    if (districtName && p.district && p.district !== districtName) return;
    const name = clean(p.street || (looksLikeStreet(p.name) ? p.name : ''), 30);
    if (!name || seen.has(name)) return;
    const acc = p.accuracy === 'street' ? 'street' : 'poi';
    if (acc !== 'street' && !looksLikeStreet(name)) return;
    seen.add(name);
    out.push({
      name,
      lat: Number.isFinite(Number(p.lat)) ? Number(p.lat) : null,
      lng: Number.isFinite(Number(p.lng)) ? Number(p.lng) : null,
      accuracy: 'street',
      source: 'shared'
    });
  });
  return out.slice(0, 120);
}

/** 逆地理（无地图 Key）：优先解析文本地址，否则按坐标落到最近城市（仅城市级，不伪造区县/街道） */
function reverseByDictionary(input) {
  const o = input || {};
  const coords = normalizeCoords(o.lat, o.lng);
  const address = clean(o.address, 120);
  if (address) {
    const loc = canonicalize({ address, name: o.name, lat: coords && coords.lat, lng: coords && coords.lng, city: o.city, accuracy: o.accuracy, source: o.source });
    return Object.assign({ ok: true }, loc, { coords: coords || undefined });
  }
  const meta = coords ? nearestCity(coords.lat, coords.lng) : findCity(o.city);
  if (!meta) return { ok: true, province: '', city: '', district: '', street: '', community: '', label: '', shortLabel: '', lat: null, lng: null, accuracy: '', precise: false, source: 'none', displayHint: hintOf('') };
  const loc = canonicalize({ city: meta.city, province: meta.province, accuracy: 'city', source: o.source || 'city_only' });
  return Object.assign({ ok: true }, loc, { coords: coords || undefined });
}

/** 区县/街道级区域标签匹配：返回商品命中的最高区域层级（无标签返回空） */
function matchProductLevel(product, loc) {
  if (!product || !loc) return '';
  const pCity = clean(product.city, 30);
  if (pCity && loc.city && cityShort(pCity) !== cityShort(loc.city)) return '';
  const pStreet = clean(product.street, 30);
  const pDistrict = clean(product.district, 30);
  const pCommunity = clean(product.community, 48);
  if (loc.community && pCommunity && pCommunity === loc.community) return 'poi';
  if (loc.street && pStreet && pStreet === loc.street) return 'street';
  if (loc.district && pDistrict && pDistrict === loc.district) return 'district';
  if (pCity) return 'city';
  return '';
}

function clearCaches() { /* 字典为只读内置数据，无需清理 */ }

module.exports = {
  COLLECTION,
  ACCURACY_RANK,
  RADIUS_BY_ACCURACY,
  clean,
  normalizeCoords,
  cityShort,
  findCity,
  listProvinces,
  nearestCity,
  parseAdmin,
  canonicalize,
  buildLabel,
  buildShortLabel,
  hintOf,
  placeId,
  savePlace,
  searchPlaces,
  listStreets,
  reverseByDictionary,
  matchProductLevel,
  clearCaches
};
