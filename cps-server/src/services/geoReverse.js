'use strict';

/**
 * 逆地理编码（街道级）：
 * 小程序 wx.getLocation 拿到经纬度后调用，返回「市 · 区 · 街道/道路」标签，用于首页定位展示与同城商品筛选。
 * 顺序：腾讯地图官方逆地理（配置 TENCENT_MAP_KEY 时，返回乡镇/街道）→ 高德公开逆地理（区 + 最近道路）→ 城市字典最近城市。
 * 只做内存缓存（按约 100m 网格，6 小时），不落库、不记录用户坐标日志。
 */
const nearbyCatalog = require('./nearbyCatalog');

const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const CACHE_MAX = 800;
const cache = new Map();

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
  if (cache.size >= CACHE_MAX) {
    const first = cache.keys().next().value;
    if (first !== undefined) cache.delete(first);
  }
  cache.set(key, { at: Date.now(), value });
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
  const street = clean(ac.street || '', 30) || town;
  const num = clean(ac.street_number || '', 16);
  const city = cityObj ? cityObj.name : patchCityName(ac.city || ac.province || '');
  const district = clean(ac.district || '', 24);
  if (!city && !district && !street) return null;
  return {
    province: clean(ac.province || '', 24), city, district,
    street, streetNumber: num, source: 'tencent',
    precise: !!(town || street || ac.street)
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
  if (!city && !district && !street) return null;
  return {
    province: clean(ac.province || '', 24), city, district,
    street, streetNumber: clean(streetNumber.number || '', 16), source: 'amap_web',
    precise: !!(street || township || streetNumber.street)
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
      + '&key=' + encodeURIComponent(mapKey) + '&get_poi=0&language=zh-CN';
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
      city, district, street, streetNumber: place.streetNumber || '',
      label: buildLabel(city, district, street),
      cityInfo: cityObj ? { name: cityObj.name, short: cityObj.short, cityId: cityObj.cityId, province: cityObj.province || '' } : null,
      precise: !!place.precise,
      source: place.source
    };
  } else {
    const city = (cityObj && cityObj.name) || '';
    result = {
      ok: true,
      coords,
      province: (cityObj && cityObj.province) || '',
      city, district: '', street: '', streetNumber: '',
      label: city,
      cityInfo: cityObj ? { name: cityObj.name, short: cityObj.short, cityId: cityObj.cityId, province: cityObj.province || '' } : null,
      precise: false,
      source: 'city_only'
    };
  }
  if (cacheable) cacheSet(cacheKey, result);
  return result;
}

function clearCache() { cache.clear(); }

module.exports = { reverseGeocode, clearCache, parseTencent, parseAmapWeb, parseAmap, buildLabel };
