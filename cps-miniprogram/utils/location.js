/**
 * 定位与城市选择：
 * - 合规方案：服务端 IP 城市定位（/api/locations/ip）拿到省/市 → 匹配本地城市字典加载同城商品；
 * - 保留完整逆地理链路（/api/locations/reverse）以兼容已授权精确位置的历史缓存；
 * - 支持省 / 市 / 区手动选择；缓存到本机 30 分钟；定位失败时回退默认城市。
 */
const API = require('./api');
const REGIONS = require('../data/regions');

const LOC_KEY = 'cps_mp_location_v1';
const CITY_KEY = 'cps_mp_city_v1';
const FRESH_MS = 30 * 60 * 1000;
const DEFAULT_CITY = '南京市';
const DEFAULT_PROVINCE = '江苏省';

const CITY_INDEX = {};
REGIONS.forEach(reg => {
  (reg.cities || []).forEach(ct => {
    CITY_INDEX[ct.city] = {
      province: reg.province,
      city: ct.city,
      lat: Number(ct.lat),
      lng: Number(ct.lng),
      districts: Array.isArray(ct.districts) ? ct.districts : [],
      supported: !!ct.supported
    };
  });
});

function storageGet(key) {
  try { return wx.getStorageSync(key) || null; } catch (e) { return null; }
}
function storageSet(key, val) {
  try { wx.setStorageSync(key, val); } catch (e) { /* 忽略 */ }
}

function cityMeta(city) { return CITY_INDEX[String(city || '')] || null; }
function isSupportedCity(city) { const m = cityMeta(city); return !!(m && m.supported); }

/** 按经纬度匹配最近的已开通城市（H5 同款：平方距离最小） */
function nearestSupportedCity(lat, lng) {
  const la = Number(lat);
  const ln = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(ln)) return null;
  let best = null;
  let bestD = Infinity;
  REGIONS.forEach(reg => {
    (reg.cities || []).forEach(ct => {
      if (!ct.supported) return;
      const clat = Number(ct.lat);
      const clng = Number(ct.lng);
      if (!Number.isFinite(clat) || !Number.isFinite(clng)) return;
      const d = Math.pow(clat - la, 2) + Math.pow(clng - ln, 2);
      if (d < bestD) {
        bestD = d;
        best = { province: reg.province, city: ct.city, lat: clat, lng: clng, districts: ct.districts || [] };
      }
    });
  });
  return best;
}

/** 未开通且无坐标的城市：回退到同省首个已开通城市（通常为省会） */
function pickSupportedInProvince(province) {
  const reg = REGIONS.find(r => r.province === province);
  if (!reg) return null;
  const ct = (reg.cities || []).find(c => c.supported);
  if (!ct) return null;
  return { province: reg.province, city: ct.city, lat: ct.lat, lng: ct.lng, districts: ct.districts || [] };
}

function cached() {
  const loc = storageGet(LOC_KEY);
  if (loc && loc.city) {
    if (!loc.shortLabel) loc.shortLabel = buildShortLabel(loc) || loc.label || loc.city;
    return loc;
  }
  const city = storageGet(CITY_KEY);
  return city ? { city, label: String(city), shortLabel: String(city), precise: false, manual: true } : null;
}

function current() {
  const c = cached();
  if (c) return c;
  return {
    province: DEFAULT_PROVINCE, city: DEFAULT_CITY, district: '', street: '',
    label: DEFAULT_CITY, shortLabel: DEFAULT_CITY, precise: false, manual: false, denied: false
  };
}

function cityName() { return current().city || DEFAULT_CITY; }
function label() { return current().label || cityName(); }

function save(loc) {
  const v = Object.assign({ updatedAt: Date.now() }, loc || {});
  if (v.city) {
    storageSet(LOC_KEY, v);
    storageSet(CITY_KEY, v.city);
  }
  return v;
}

function buildLabel(o) {
  const parts = [o.city];
  if (o.district) parts.push(o.district);
  if (o.street && o.street !== o.district) parts.push(o.street);
  return parts.filter(Boolean).join(' · ');
}

/** 首页顶栏精简标签：优先显示「区 · 街道」，避免完整标签被截断后只看到市名 */
function buildShortLabel(o) {
  const city = String((o && o.city) || '').trim();
  const district = String((o && o.district) || '').trim();
  const street = String((o && o.street) || '').trim();
  if (street) return district && street.indexOf(district) < 0 ? district + ' · ' + street : street;
  if (district) return city ? city + ' · ' + district : district;
  return city;
}

/**
 * 手动选择城市（可选省 / 市 / 区）：
 * 支持 setManual('南京市') 或 setManual({ province, city, district })
 * 清空旧经纬度，避免继续用上一个位置做附近筛选。
 */
function setManual(input) {
  let city = '';
  let district = '';
  let province = '';
  if (input && typeof input === 'object') {
    city = String(input.city || '').trim().slice(0, 30);
    district = String(input.district || '').trim().slice(0, 30);
    province = String(input.province || '').trim().slice(0, 30);
  } else {
    city = String(input || '').trim().slice(0, 30);
  }
  if (!city) return current();
  let meta = cityMeta(city);
  // 未开通城市：自动落到最近的已开通城市，避免选到没有同城供给的城市
  if (meta && !meta.supported) {
    const near = (Number.isFinite(meta.lat) && Number.isFinite(meta.lng) ? nearestSupportedCity(meta.lat, meta.lng) : null)
      || pickSupportedInProvince(meta.province);
    if (near) {
      city = near.city;
      district = '';
      province = near.province;
      meta = cityMeta(city);
    }
  }
  if (meta) {
    province = province || meta.province || '';
    if (district && meta.districts.length && meta.districts.indexOf(district) < 0) district = '';
  }
  const labelText = district ? `${city} · ${district}` : city;
  const loc = save({
    province, city, district, street: '',
    label: labelText,
    shortLabel: labelText,
    precise: false, manual: true, denied: false,
    updatedAt: Date.now()
  });
  API.reportLocation(city, { district }).catch(() => {});
  return loc;
}

/** 微信隐私协议授权：真实设备上未同意隐私协议时 定位接口 会直接失败，需先拉起官方隐私授权弹窗 */
function ensurePrivacyAuthorized() {
  return new Promise((resolve) => {
    if (typeof wx === 'undefined' || typeof wx.requirePrivacyAuthorize !== 'function') return resolve(true);
    const ask = () => {
      try {
        wx.requirePrivacyAuthorize({
          success: () => resolve(true),
          fail: () => resolve(false)
        });
      } catch (e) { resolve(true); }
    };
    if (typeof wx.getPrivacySetting === 'function') {
      try {
        wx.getPrivacySetting({
          success: (res) => {
            if (!res || !res.needAuthorization) return resolve(true);
            ask();
          },
          fail: () => resolve(true)
        });
      } catch (e) { resolve(true); }
      return;
    }
    ask();
  });
}

/**
 * 定位能力说明：微信小程序精确位置接口仅对本地生活/出行等特定类目开放，
 * 本账号类目为工具/资讯，未获开放范围（接口审核已驳回）；
 * 因此小程序端不调用微信精确位置接口，改为「服务端 IP 城市定位（省/市）+ 用户手动选择城市」，
 * 按定位城市加载同城商品，30 分钟缓存，定位失败时回退默认城市。
 */
async function getWxLocation() {
  if (typeof wx === 'undefined' || typeof wx.getLocation !== 'function') {
    throw new Error('NO_LOCATION_API');
  }
  return await new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('NO_LOCATION_API'));
    }, 8000);
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(val);
    };
    try {
      wx.getLocation({
        type: 'gcj02',
        isHighAccuracy: true,
        highAccuracyExpireTime: 4000,
        success: (r) => {
          const lat = Number(r && r.latitude);
          const lng = Number(r && r.longitude);
          if (!Number.isFinite(lat) || !Number.isFinite(lng)) return finish(reject, new Error('NO_LOCATION_API'));
          finish(resolve, { lat, lng });
        },
        fail: (e) => {
          const msg = String((e && e.errMsg) || (e && e.message) || '');
          // 接口未获批 / 未声明时回退 IP 城市定位；用户拒绝授权或隐私未同意时同样回退 IP 城市
          if (/privacy|auth deny|auth denied|authorize|permission|deny|denied|cancel/i.test(msg)) {
            return finish(reject, new Error('PRIVACY_DENIED'));
          }
          finish(reject, new Error('NO_LOCATION_API'));
        }
      });
    } catch (err) {
      finish(reject, new Error('NO_LOCATION_API'));
    }
  });
}

/** IP 定位返回的城市名与本地城市字典匹配（IP 库常返回「杭州」，字典为「杭州市」；未命中按省回退已开通城市） */
function matchIpCity(rawProvince, rawCity) {
  const rc = String(rawCity || '').trim().replace(/市$/, '');
  if (!rc) return '';
  const variants = [rc + '市', rc];
  for (const v of variants) {
    const meta = cityMeta(v);
    if (meta) return v;
  }
  const rp = String(rawProvince || '').trim();
  if (!rp) return '';
  const provVariants = [rp, rp + '省', rp + '市', rp + '自治区', rp + '壮族自治区', rp + '回族自治区', rp + '维吾尔自治区'];
  const reg = REGIONS.find(r => provVariants.includes(r.province) || String(r.province || '').indexOf(rp) === 0);
  if (!reg) return '';
  const near = (reg.cities || []).find(c => c.supported) || (reg.cities || [])[0];
  return near ? near.city : '';
}

/**
 * 合规 IP 城市定位：调用服务端 /api/locations/ip 拿到省/市，
 * 匹配本地城市字典（未开通城市落到最近已开通城市 / 同省已开通城市），
 * 不写入经纬度（避免把城市中心坐标当作附近 5km 精确位置），source='ip'、precise=false。
 */
async function locateByIp() {
  let info = null;
  try { info = await API.ipLocate(); } catch (e) { info = null; }
  if (!info || !info.located || !info.city) return null;
  const rawCity = String(info.city || '').trim();
  const rawProvince = String(info.province || '').trim();
  let city = matchIpCity(rawProvince, rawCity);
  if (!city) return null;
  let meta = cityMeta(city);
  if (meta && !meta.supported) {
    const near = (Number.isFinite(meta.lat) && Number.isFinite(meta.lng) ? nearestSupportedCity(meta.lat, meta.lng) : null)
      || pickSupportedInProvince(meta.province);
    if (near) {
      city = near.city;
      meta = cityMeta(city);
    }
  }
  if (!city || !meta) return null;
  const loc = save({
    province: meta.province || rawProvince,
    city,
    actualCity: rawCity,
    district: '',
    street: '',
    label: city,
    shortLabel: city,
    precise: false,
    source: 'ip',
    denied: false,
    privacyDenied: false,
    manual: false,
    updatedAt: Date.now()
  });
  API.reportLocation(city, {}).catch(() => {});
  return loc;
}

/**
 * 获取并刷新定位（force=true 忽略 30 分钟缓存；手动选择的城市不自动覆盖，除非 force）。
 * 返回 { province, city, district, street, label, lat, lng, precise, updatedAt }
 */
async function doLocate(force) {
  const prev = cached();
  if (!force && prev) {
    if (prev.manual && !prev.denied) return prev;
    if (prev.source === 'ip' && !prev.denied && (Date.now() - (prev.updatedAt || 0) < FRESH_MS)) return prev;
    if (prev.lat !== undefined && prev.lat !== null && prev.lng !== undefined && prev.lng !== null && (Date.now() - (prev.updatedAt || 0) < FRESH_MS)) return prev;
  }
  let pos = null;
  try {
    pos = await getWxLocation();
  } catch (e) {
    const noApi = !!(e && e.message === 'NO_LOCATION_API');
    const base = prev || { province: DEFAULT_PROVINCE, city: DEFAULT_CITY, district: '', street: '', label: DEFAULT_CITY, shortLabel: DEFAULT_CITY, precise: false, manual: true };
    if (noApi) {
      // 微信精确位置接口未获批/调用失败：改用服务端 IP 城市定位，按城市加载商品；失败才回退手动/默认城市
      const ipLoc = await locateByIp();
      if (ipLoc) return ipLoc;
      return save(Object.assign({}, base, { denied: false, privacyDenied: false, manual: true, source: 'fallback', updatedAt: Date.now() }));
    }
    // 用户未授权 / 隐私未同意：优先回退 IP 城市定位，仍失败时保留历史定位或城市并标记 denied
    const ipLoc = await locateByIp();
    if (ipLoc) return ipLoc;
    const privacyDenied = !!(e && e.message === 'PRIVACY_DENIED');
    return save(Object.assign({}, base, { denied: true, privacyDenied, manual: false, updatedAt: Date.now() }));
  }
  let rev = null;
  try { rev = await API.reverseGeo(pos.lat, pos.lng); } catch (e) { rev = null; }
  const actualCity = (rev && rev.city) ? String(rev.city) : '';
  let city = actualCity;
  const district = (rev && rev.district) ? String(rev.district) : '';
  const street = (rev && rev.street) ? String(rev.street) : '';
  const precise = !!(rev && rev.precise) || !!street;
  // 逆地理返回的完整标签（市 · 区 · 街道）优先原样使用，避免被本地城市字典吞掉街道
  const revLabel = (rev && rev.label) ? String(rev.label) : buildLabel({ city: actualCity, district, street });
  let labelText = revLabel;
  if (!city || !isSupportedCity(city)) {
    // 逆地理无结果或所在城市未开通：用本地全国城市坐标就近匹配（H5 同款算法）；
    // 筛选城市落到就近已开通城市，但展示标签仍保留实际定位到的区/街道
    const near = nearestSupportedCity(pos.lat, pos.lng)
      || pickSupportedInProvince((rev && rev.province) || (prev && prev.province) || '');
    if (near) {
      city = near.city;
      labelText = revLabel || buildLabel({ city: actualCity || near.city, district, street });
    } else if (!city) {
      city = (prev && prev.city) || DEFAULT_CITY;
      labelText = revLabel || city;
    }
  }
  if (!labelText) labelText = buildLabel({ city: actualCity || city, district, street }) || city;
  const loc = save({
    province: (rev && rev.province) || (cityMeta(city) && cityMeta(city).province) || '',
    city, actualCity: actualCity || city, district, street,
    label: labelText,
    shortLabel: buildShortLabel({ city: actualCity || city, district, street }) || labelText || city,
    lat: pos.lat, lng: pos.lng,
    precise,
    source: (rev && rev.source) || 'gps',
    denied: false, privacyDenied: false, manual: false,
    updatedAt: Date.now()
  });
  API.reportLocation(city, { lat: pos.lat, lng: pos.lng, district, street }).catch(() => {});
  return loc;
}

// 并发调用去重：首屏与目录加载同时触发定位时只发起一次 定位接口 / 逆地理请求
let locatingPromise = null;
function locate(force) {
  if (locatingPromise) return locatingPromise;
  locatingPromise = doLocate(force).finally(() => { locatingPromise = null; });
  return locatingPromise;
}

module.exports = {
  DEFAULT_CITY,
  REGIONS,
  cached,
  current,
  cityName,
  label,
  cityMeta,
  isSupportedCity,
  nearestSupportedCity,
  pickSupportedInProvince,
  setManual,
  locate,
  matchIpCity,
  getWxLocation
};
