'use strict';

/**
 * 逆地理编码与地点候选服务：
 * 小程序不申请 GPS 权限；经用户搜索并确认 POI / 街道后，服务端用地图接口补全「市 · 区 · 小区/街道」标签和附近推荐坐标。
 * 逆地理顺序：腾讯地图 WebService（配置 TENCENT_MAP_KEY）→ 高德 WebService（配置 AMAP_WEB_KEY）→ 高德公开逆地理兜底。
 * 只做内存缓存（按约 100m 网格，6 小时），不落库、不记录原始坐标日志。
 */
const nearbyCatalog = require('./nearbyCatalog');

const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const CACHE_MAX = 800;
const cache = new Map();
// 手动地址搜索与街道字典缓存：短 TTL，降低地图服务配额消耗
const POI_CACHE_TTL_MS = 10 * 60 * 1000;
const POI_CACHE_MAX = 600;
const STREET_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const STREET_CACHE_MAX = 500;
const poiCache = new Map();
const streetCache = new Map();

function clean(v, max = 40) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
}

function cacheGet(key) {
  const item = cache.get(key);
  if (!item) return null;
  if (Date.now() - item.at > CACHE_TTL_MS) { cache.delete(key); return null; }
  return item.value;
}

function cacheSet(key, value) {
  mapSet(cache, key, value, CACHE_MAX);
}

function mapGet(map, key, ttl) {
  const item = map.get(key);
  if (!item) return null;
  if (Date.now() - item.at > ttl) { map.delete(key); return null; }
  return item.value;
}

function mapSet(map, key, value, max) {
  if (map.size >= max) {
    const first = map.keys().next().value;
    if (first !== undefined) map.delete(first);
  }
  map.set(key, { at: Date.now(), value });
}

/** 精度分级：poi（小区/门牌/楼栋）> street（街道/道路）> district（区县）> city（城市） */
function accuracyAtLeastStreet(accuracy) {
  return accuracy === 'poi' || accuracy === 'street';
}

/** 城市名归一化比较：南京 vs 南京市 视为同一城市 */
function sameCity(a, b) {
  const norm = (v) => clean(v, 30).replace(/(特别行政区|自治州|地区|盟|市)$/g, '');
  const x = norm(a);
  const y = norm(b);
  if (!x || !y) return false;
  return x === y;
}

/** 高德地理编码匹配级别 → 精度等级 */
function amapGeocodeAccuracy(level) {
  const lv = clean(level, 20);
  if (!lv) return 'street';
  if (/兴趣点|门牌|楼栋|单元|POI/i.test(lv)) return 'poi';
  if (/道路|交叉路口|路口|乡镇|村庄/.test(lv)) return 'street';
  if (/区县|开发区|商圈/.test(lv)) return 'district';
  if (/省|市|国家/.test(lv)) return 'city';
  return 'street';
}

function nameLooksLikeStreet(name) {
  return /(路|街|街道|大道|巷|胡同|弄)$/.test(clean(name, 60));
}

async function fetchJson(url, opts = {}) {
  const fetchImpl = opts.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  if (!fetchImpl) return null;
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => { try { ctrl.abort(); } catch (e) {} }, Number(opts.timeoutMs) || 4500) : null;
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: Object.assign({ Accept: 'application/json' }, opts.headers || {}),
      signal: ctrl ? ctrl.signal : undefined
    });
    if (!res || !res.ok) return null;
    const text = await res.text();
    return JSON.parse(text);
  } catch (e) {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function patchCityName(name) {
  let s = clean(name, 30);
  if (!s) return '';
  if (s === '香港' || s === '澳门') return s + '特别行政区';
  if (!/市$|自治州$|地区$|盟$/.test(s) && /^[\u4e00-\u9fa5]{2,4}$/.test(s)) s += '市';
  return s;
}

function parseTencent(json, cityObj) {
  if (!json || Number(json.status) !== 0 || !json.result) return null;
  const ac = json.result.address_component || {};
  const ref = json.result.address_reference || {};
  const town = clean((ref.town && ref.town.title) || ac.town || '', 24);
  const poiList = Array.isArray(json.result.pois) ? json.result.pois : [];
  const community = clean((ref.landmark_l2 && ref.landmark_l2.title) || (ref.landmark && ref.landmark.title)
    || (ref.business_area && ref.business_area.title) || (poiList[0] && poiList[0].title) || '', 48);
  const street = clean(ac.street || '', 30) || town;
  const num = clean(ac.street_number || '', 16);
  const city = cityObj ? cityObj.name : patchCityName(ac.city || ac.province || '');
  const district = clean(ac.district || '', 24);
  if (!city && !district && !street) return null;
  return {
    province: clean(ac.province || '', 24), city, district,
    street, community, streetNumber: num, source: 'tencent',
    precise: !!(town || street || ac.street || community)
  };
}

// 高德 Web 服务逆地理（需配置 AMAP_WEB_KEY，返回乡镇/街道与门牌）
function parseAmapWeb(json, cityObj) {
  if (!json || String(json.status) !== '1' || !json.regeocode) return null;
  const ac = json.regeocode.addressComponent || {};
  const streetNumber = ac.streetNumber || {};
  const cityRaw = Array.isArray(ac.city) ? '' : (ac.city || ac.province || '');
  const city = cityObj ? cityObj.name : patchCityName(cityRaw);
  const district = clean(ac.district || '', 24);
  const township = clean(ac.township || '', 24);
  const street = clean(streetNumber.street || '', 30) || township;
  const pois = Array.isArray(json.regeocode.pois) ? json.regeocode.pois : [];
  const community = clean((pois[0] && pois[0].name) || '', 48);
  if (!city && !district && !street && !community) return null;
  return {
    province: clean(ac.province || '', 24), city, district,
    street, community, streetNumber: clean(streetNumber.number || '', 16), source: 'amap_web',
    precise: !!(street || township || streetNumber.street || community)
  };
}

function parseAmap(json, cityObj) {
  if (!json) return null;
  const ok = String(json.status !== undefined ? json.status : json.code) === '1';
  if (!ok || !json.data) return null;
  const d = json.data;
  const road = clean((Array.isArray(d.road_list) && d.road_list[0] && d.road_list[0].name) || '', 30);
  const city = cityObj ? cityObj.name : patchCityName(d.city || d.province || '');
  const district = clean(d.district || '', 24);
  if (!city && !district && !road) return null;
  return {
    province: clean(d.province || '', 24), city, district,
    street: road, streetNumber: clean(d.hn || '', 16), source: 'amap',
    precise: !!(district || road)
  };
}

// 展示标签：南京市 · 鼓楼区 · 湖南路
function buildLabel(city, district, street) {
  return [city ? String(city) : '', district && district !== city ? district : '', street && street !== district ? street : ''].filter(Boolean).join(' · ');
}

async function reverseGeocode(ctx, lat, lng, opts = {}) {
  const coords = nearbyCatalog.normalizeCoords(lat, lng);
  if (!coords) return null;
  let cityObj = null;
  try { cityObj = nearbyCatalog.resolveCityByCoords(coords.lat, coords.lng); } catch (e) { cityObj = null; }
  const cacheKey = `${coords.lat.toFixed(3)},${coords.lng.toFixed(3)}`;
  const cacheable = !opts.noCache;
  if (cacheable) {
    const hit = cacheGet(cacheKey);
    if (hit) return hit;
  }

  const config = (ctx && ctx.config) || {};
  const mapKey = clean(config.tencentMapKey || process.env.TENCENT_MAP_KEY || '', 80);
  const amapKey = clean(config.amapWebKey || process.env.AMAP_WEB_KEY || '', 80);
  const fetchImpl = opts.fetchImpl || (ctx && ctx.fetchImpl) || null;
  const timeoutMs = Number(opts.timeoutMs) || 4500;
  let place = null;

  if (mapKey) {
    const url = 'https://apis.map.qq.com/ws/geocoder/v1/?location='
      + encodeURIComponent(`${coords.lat},${coords.lng}`)
      + '&key=' + encodeURIComponent(mapKey) + '&get_poi=1&language=zh-CN';
    const json = await fetchJson(url, { fetchImpl, timeoutMs });
    place = parseTencent(json, cityObj);
  }
  if (!place && amapKey) {
    const url = 'https://restapi.amap.com/v3/geocode/regeo?key=' + encodeURIComponent(amapKey)
      + '&location=' + encodeURIComponent(`${coords.lng.toFixed(6)},${coords.lat.toFixed(6)}`)
      + '&extensions=base&output=JSON';
    const json = await fetchJson(url, { fetchImpl, timeoutMs });
    place = parseAmapWeb(json, cityObj);
  }
  if (!place) {
    const qs = 'longitude=' + encodeURIComponent(String(coords.lng)) + '&latitude=' + encodeURIComponent(String(coords.lat));
    const headers = { 'User-Agent': 'Mozilla/5.0 (compatible; cps-server/1.0)', Referer: 'https://www.amap.com/' };
    const bases = opts.amapBaseUrl || (ctx && ctx.amapBaseUrl)
      ? [String(opts.amapBaseUrl || ctx.amapBaseUrl)]
      : ['https://www.amap.com/service/regeo', 'https://ditu.amap.com/service/regeo'];
    for (const base of bases) {
      const json = await fetchJson(base + (base.indexOf('?') >= 0 ? '&' : '?') + qs, { fetchImpl, timeoutMs, headers });
      place = parseAmap(json, cityObj);
      if (place) break;
    }
  }

  let result;
  if (place) {
    const street = clean(place.street || '', 24);
    const district = clean(place.district || '', 24);
    const city = place.city || (cityObj && cityObj.name) || '';
    result = {
      ok: true,
      coords,
      province: place.province || (cityObj && cityObj.province) || '',
      city, district, street, community: place.community || '', streetNumber: place.streetNumber || '',
      label: buildLabel(city, district, place.community || street),
      cityInfo: cityObj ? { name: cityObj.name, short: cityObj.short, cityId: cityObj.cityId, province: cityObj.province || '' } : null,
      precise: !!place.precise,
      accuracy: place.community && (place.street || place.streetNumber)
        ? 'poi'
        : ((place.street || place.streetNumber) ? 'street' : (place.district ? 'district' : 'city')),
      source: place.source
    };
  } else {
    const city = (cityObj && cityObj.name) || '';
    result = {
      ok: true,
      coords,
      province: (cityObj && cityObj.province) || '',
      city, district: '', street: '', community: '', streetNumber: '',
      label: city,
      cityInfo: cityObj ? { name: cityObj.name, short: cityObj.short, cityId: cityObj.cityId, province: cityObj.province || '' } : null,
      precise: false,
      accuracy: 'city',
      source: 'city_only'
    };
  }
  if (cacheable) cacheSet(cacheKey, result);
  return result;
}

/** 高德 POI 搜索（place/text v3）结果标准化为候选项 */
function parseAmapPoi(json, limit) {
  if (!json || String(json.status) !== '1' || !Array.isArray(json.pois)) return [];
  const out = [];
  json.pois.forEach((p) => {
    if (!p) return;
    const parts = String(p.location || '').split(',');
    if (parts.length !== 2) return;
    const coords = nearbyCatalog.normalizeCoords(Number(parts[1]), Number(parts[0]));
    if (!coords) return;
    const name = clean(Array.isArray(p.name) ? '' : p.name, 60);
    if (!name) return;
    const pickStr = (v) => clean(Array.isArray(v) ? '' : v, 80);
    out.push({
      id: 'amap:' + clean(Array.isArray(p.id) ? '' : p.id, 48),
      name,
      address: pickStr(p.address),
      province: clean(Array.isArray(p.pname) ? '' : p.pname, 24),
      city: patchCityName(pickStr(p.cityname)),
      district: clean(Array.isArray(p.adname) ? '' : p.adname, 24),
      street: '',
      lat: coords.lat,
      lng: coords.lng,
      accuracy: nameLooksLikeStreet(name) ? 'street' : 'poi',
      source: 'amap_poi',
      type: clean(Array.isArray(p.type) ? '' : p.type, 40)
    });
  });
  return out.slice(0, limit || 10);
}

/** 腾讯位置服务关键词搜索（place/v1/search）结果标准化 */
function parseTencentPoi(json, limit) {
  if (!json || Number(json.status) !== 0 || !Array.isArray(json.data)) return [];
  const out = [];
  json.data.forEach((p) => {
    if (!p || !p.location) return;
    const coords = nearbyCatalog.normalizeCoords(Number(p.location.lat), Number(p.location.lng));
    if (!coords) return;
    const name = clean(p.title, 60);
    if (!name) return;
    out.push({
      id: 'tencent:' + clean(p.id, 48),
      name,
      address: clean(p.address, 80),
      province: clean(p.province, 24),
      city: patchCityName(p.city || ''),
      district: clean(p.district, 24),
      street: '',
      lat: coords.lat,
      lng: coords.lng,
      accuracy: nameLooksLikeStreet(name) ? 'street' : 'poi',
      source: 'tencent_poi',
      type: clean(p.type, 40)
    });
  });
  return out.slice(0, limit || 10);
}

/**
 * 手动地址候选搜索：高德 POI 为主、腾讯兜底。
 * 只保留当前城市结果，避免跨城同名地点误选；结果短时缓存以节省地图配额。
 */
async function searchPlaces(ctx, keyword, cityName, opts = {}) {
  const kw = clean(keyword, 60);
  const city = clean(cityName, 30);
  if (!kw) return [];
  const limit = Math.max(1, Math.min(10, Number(opts.limit) || 8));
  const cacheKey = city + '|' + kw;
  if (!opts.noCache) {
    const hit = mapGet(poiCache, cacheKey, POI_CACHE_TTL_MS);
    if (hit) return hit.slice(0, limit);
  }
  const config = (ctx && ctx.config) || {};
  const amapKey = clean(config.amapWebKey || process.env.AMAP_WEB_KEY || '', 80);
  const mapKey = clean(config.tencentMapKey || process.env.TENCENT_MAP_KEY || '', 80);
  const fetchImpl = opts.fetchImpl || (ctx && ctx.fetchImpl) || null;
  const timeoutMs = Number(opts.timeoutMs) || 5000;
  let list = [];
  if (amapKey) {
    const url = 'https://restapi.amap.com/v3/place/text?key=' + encodeURIComponent(amapKey)
      + '&keywords=' + encodeURIComponent(kw)
      + (city ? '&city=' + encodeURIComponent(city) + '&citylimit=true' : '')
      + '&offset=10&page=1&extensions=base&output=JSON';
    const json = await fetchJson(url, { fetchImpl, timeoutMs });
    list = parseAmapPoi(json, 10);
  }
  if (!list.length && mapKey) {
    const url = 'https://apis.map.qq.com/ws/place/v1/search?keyword=' + encodeURIComponent(kw)
      + (city ? '&boundary=' + encodeURIComponent('region(' + city + ',0)') : '')
      + '&page_size=10&page_index=1&key=' + encodeURIComponent(mapKey);
    const json = await fetchJson(url, { fetchImpl, timeoutMs });
    list = parseTencentPoi(json, 10);
  }
  if (city) list = list.filter((it) => !it.city || sameCity(it.city, city));
  const seen = new Set();
  const dedup = [];
  list.forEach((it) => {
    const key = it.id && !/^(amap|tencent):$/.test(it.id)
      ? it.id
      : it.name + '|' + it.lat.toFixed(4) + '|' + it.lng.toFixed(4);
    if (seen.has(key)) return;
    seen.add(key);
    dedup.push(it);
  });
  // 完全同名的候选优先，其余保持地图服务相关度顺序
  dedup.sort((a, b) => (a.name === kw ? 0 : 1) - (b.name === kw ? 0 : 1));
  const result = dedup.slice(0, 10);
  if (!opts.noCache) mapSet(poiCache, cacheKey, result, POI_CACHE_MAX);
  return result.slice(0, limit);
}

/** 解析高德行政区划接口返回的街道/乡镇列表（含中心坐标，仅街道级精度） */
function parseAmapStreets(json, districtName) {
  if (!json || String(json.status) !== '1' || !Array.isArray(json.districts)) return [];
  const target = json.districts.find((d) => d && clean(d.name, 30) === clean(districtName, 30)) || json.districts[0];
  if (!target || !Array.isArray(target.districts)) return [];
  const out = [];
  target.districts.forEach((s) => {
    if (!s) return;
    if (s.level && s.level !== 'street') return;
    const name = clean(s.name, 30);
    if (!name) return;
    const parts = String(s.center || '').split(',');
    const coords = parts.length === 2 ? nearbyCatalog.normalizeCoords(Number(parts[1]), Number(parts[0])) : null;
    out.push({ name, lat: coords ? coords.lat : null, lng: coords ? coords.lng : null, accuracy: 'street' });
  });
  return out;
}

/** 查询某区县下街道列表：高德行政区划接口（subdistrict=1），按城市+区县缓存 24 小时 */
async function listStreets(ctx, cityName, districtName, opts = {}) {
  const city = clean(cityName, 30);
  const district = clean(districtName, 30);
  if (!district) return [];
  const cacheKey = city + '|' + district;
  if (!opts.noCache) {
    const hit = mapGet(streetCache, cacheKey, STREET_CACHE_TTL_MS);
    if (hit) return hit;
  }
  const config = (ctx && ctx.config) || {};
  const amapKey = clean(config.amapWebKey || process.env.AMAP_WEB_KEY || '', 80);
  const fetchImpl = opts.fetchImpl || (ctx && ctx.fetchImpl) || null;
  if (!amapKey) return [];
  const url = 'https://restapi.amap.com/v3/config/district?key=' + encodeURIComponent(amapKey)
    + '&keywords=' + encodeURIComponent(district) + '&subdistrict=1&extensions=base&output=JSON';
  const json = await fetchJson(url, { fetchImpl, timeoutMs: Number(opts.timeoutMs) || 5000 });
  const streets = parseAmapStreets(json, district);
  if (streets.length) mapSet(streetCache, cacheKey, streets, STREET_CACHE_MAX);
  return streets;
}

/**
 * 手动地址解析：
 * 1. 先用 POI 候选搜索（高德为主、腾讯兜底）取最匹配项，返回候选列表供用户确认；
 * 2. 无候选时回退地理编码，按上游匹配级别判定精度，低精度（区/市）不再标 precise。
 */
async function geocodeAddress(ctx, address, cityName, opts = {}) {
  const query = clean(address, 120);
  const city = clean(cityName || '', 40);
  if (!query) return null;
  const fetchImpl = opts.fetchImpl || (ctx && ctx.fetchImpl) || null;
  const candidates = await searchPlaces(ctx, query, city, {
    limit: 8, noCache: !!opts.noCache, fetchImpl, timeoutMs: opts.timeoutMs
  });
  const best = candidates[0] || null;
  if (best) {
    const reverse = await reverseGeocode(ctx, best.lat, best.lng, { noCache: true, fetchImpl });
    const cityLabel = best.city || (reverse && reverse.city) || city;
    const district = best.district || (reverse && reverse.district) || '';
    return Object.assign({}, reverse || {}, {
      coords: { lat: best.lat, lng: best.lng },
      province: best.province || (reverse && reverse.province) || '',
      city: cityLabel,
      district,
      street: (reverse && reverse.street) || best.street || '',
      community: best.name,
      label: buildLabel(cityLabel, district, best.name),
      accuracy: best.accuracy,
      precise: accuracyAtLeastStreet(best.accuracy),
      source: 'manual_poi',
      candidates
    });
  }

  const config = (ctx && ctx.config) || {};
  const amapKey = clean(config.amapWebKey || process.env.AMAP_WEB_KEY || '', 80);
  const mapKey = clean(config.tencentMapKey || process.env.TENCENT_MAP_KEY || '', 80);
  if (amapKey) {
    const url = 'https://restapi.amap.com/v3/geocode/geo?key=' + encodeURIComponent(amapKey)
      + '&address=' + encodeURIComponent(query)
      + (city ? '&city=' + encodeURIComponent(city) : '') + '&output=JSON';
    const json = await fetchJson(url, { fetchImpl, timeoutMs: 5000 });
    const geo = json && json.status === '1' && Array.isArray(json.geocodes) ? json.geocodes[0] : null;
    const parts = geo && String(geo.location || '').split(',');
    if (parts && parts.length === 2) {
      const coords = nearbyCatalog.normalizeCoords(Number(parts[1]), Number(parts[0]));
      if (coords) {
        const reverse = await reverseGeocode(ctx, coords.lat, coords.lng, { noCache: true, fetchImpl });
        const accuracy = amapGeocodeAccuracy(geo.level);
        const cityLabel = patchCityName(Array.isArray(geo.city) ? (Array.isArray(geo.province) ? '' : geo.province) : (geo.city || ''))
          || (reverse && reverse.city) || city;
        return Object.assign({}, reverse || {}, {
          coords,
          city: cityLabel,
          district: clean(Array.isArray(geo.district) ? '' : geo.district, 24) || ((reverse && reverse.district) || ''),
          community: query,
          accuracy,
          precise: accuracyAtLeastStreet(accuracy),
          source: 'manual_address',
          candidates: []
        });
      }
    }
  }
  if (mapKey) {
    const url = 'https://apis.map.qq.com/ws/geocoder/v1/?address=' + encodeURIComponent(query)
      + (city ? '&region=' + encodeURIComponent(city) : '') + '&key=' + encodeURIComponent(mapKey);
    const json = await fetchJson(url, { fetchImpl, timeoutMs: 5000 });
    const loc = json && Number(json.status) === 0 && json.result && json.result.location;
    if (loc) {
      const coords = nearbyCatalog.normalizeCoords(Number(loc.lat), Number(loc.lng));
      if (coords) {
        const reverse = await reverseGeocode(ctx, coords.lat, coords.lng, { noCache: true, fetchImpl });
        // 腾讯地理编码不返回明确级别时按地址形态保守判定：含楼栋/门牌才视为街道级以上
        const accuracy = /(小区|大厦|广场|中心|商场|花园|公寓|村|\d+号)/.test(query) ? 'street' : 'district';
        return Object.assign({}, reverse || {}, {
          coords,
          community: query,
          accuracy,
          precise: accuracyAtLeastStreet(accuracy),
          source: 'manual_address',
          candidates: []
        });
      }
    }
  }
  return null;
}

function mapKeys(ctx) {
  const config = (ctx && ctx.config) || {};
  return {
    amap: clean(config.amapWebKey || process.env.AMAP_WEB_KEY || '', 80),
    tencent: clean(config.tencentMapKey || process.env.TENCENT_MAP_KEY || '', 80)
  };
}

/** 地图搜索/街道字典是否具备 Key（无 Key 时只能走公开逆地理，无法搜索小区候选） */
function mapConfigured(ctx) {
  const keys = mapKeys(ctx);
  return { poi: !!(keys.amap || keys.tencent), streets: !!keys.amap, amap: !!keys.amap, tencent: !!keys.tencent };
}

function clearCache() {
  cache.clear();
  poiCache.clear();
  streetCache.clear();
}

module.exports = {
  reverseGeocode, geocodeAddress, searchPlaces, listStreets, clearCache, mapConfigured,
  parseTencent, parseAmapWeb, parseAmap, parseAmapPoi, parseTencentPoi, parseAmapStreets, buildLabel,
  amapGeocodeAccuracy
};
