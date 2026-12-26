/**
 * 定位与城市选择（不依赖微信位置权限，全国一致体验）：
 * - 定位页入口：省 / 市 / 区三级滚轮 + 手动填写详细地址（小区 / 商场 / 街道）；
 * - 地址解析：详细地址提交服务端由高德 Web 服务反查坐标，得到精确位置后用于本地推荐；
 * - 启动阶段只用本机缓存或服务端 IP 城市，不申请任何微信位置权限；
 * - 精度分级：poi > street > district > city；只有 poi / street 且坐标有效时才携带坐标参与附近推荐，
 *   district / city 不携带坐标、不伪造距离。
 */
const API = require('./api');
const REGIONS = require('../data/regions');

const LOC_KEY = 'cps_mp_location_v2';
const LEGACY_LOC_KEY = 'cps_mp_location_v1';
const CITY_KEY = 'cps_mp_city_v1';
const HISTORY_KEY = 'cps_mp_location_history_v1';
const HISTORY_MAX = 10;
// 不再硬编码任何默认城市（原默认南京会导致外地用户首次打开/分享打开时看到南京）
const DEFAULT_CITY = '';
const DEFAULT_PROVINCE = '';
let ipRefreshPromise = null;
let lastIpRefreshAt = 0;
let lastIpRefreshResult = null;
let lastIpFailed = false;

/** 各精度等级用于附近推荐的半径（公里）；district / city 不带坐标，不做距离推荐 */
const RADIUS_BY_ACCURACY = { poi: 3.5, street: 5, district: 0, city: 0 };
const ACCURACY_RANK = { city: 0, district: 1, street: 2, poi: 3 };

const CITY_INDEX = {};
const CITY_ALIAS = {};
const CITY_LIST = [];
const PROVINCE_LIST = [];
REGIONS.forEach(reg => {
  const province = String(reg.province || '').trim();
  if (province) PROVINCE_LIST.push(province);
  (reg.cities || []).forEach(ct => {
    const city = String(ct.city || '').trim();
    if (!city) return;
    const meta = {
      province,
      city,
      short: city.replace(/(特别行政区|自治州|地区|盟|市)$/g, ''),
      lat: Number(ct.lat),
      lng: Number(ct.lng),
      districts: Array.isArray(ct.districts) ? ct.districts.map(d => String(d || '').trim()).filter(Boolean) : [],
      supported: !!ct.supported
    };
    CITY_INDEX[city] = meta;
    CITY_LIST.push(meta);
    if (!CITY_ALIAS[meta.short]) CITY_ALIAS[meta.short] = city;
    if (!CITY_ALIAS[city]) CITY_ALIAS[city] = city;
  });
});
PROVINCE_LIST.sort((a, b) => b.length - a.length);

function storageGet(key) {
  try { return wx.getStorageSync(key) || null; } catch (e) { return null; }
}
function storageSet(key, val) {
  try { wx.setStorageSync(key, val); } catch (e) { /* 忽略 */ }
}

function clean(v, max) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, max || 40);
}

function cityMeta(city) {
  const raw = clean(city, 30);
  if (!raw) return null;
  if (CITY_INDEX[raw]) return CITY_INDEX[raw];
  const alias = CITY_ALIAS[raw] || CITY_ALIAS[raw.replace(/市$/, '')];
  return alias ? (CITY_INDEX[alias] || null) : null;
}
function isSupportedCity(city) { const m = cityMeta(city); return !!(m && m.supported); }

function hasValidCoords(lat, lng) {
  if (lat === undefined || lat === null || lng === undefined || lng === null) return false;
  const a = Number(lat);
  const b = Number(lng);
  return Number.isFinite(a) && Number.isFinite(b) && a >= 18 && a <= 54 && b >= 73 && b <= 136;
}

function haversineKm(aLat, aLng, bLat, bLng) {
  const toRad = d => (Number(d) * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(bLat - aLat);
  const dLng = toRad(bLng - aLng);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** 按经纬度匹配最近的城市（优先已开通） */
function nearestCity(lat, lng, onlySupported) {
  if (!hasValidCoords(lat, lng)) return null;
  const la = Number(lat);
  const ln = Number(lng);
  let best = null;
  let bestD = Infinity;
  CITY_LIST.forEach(meta => {
    if (onlySupported && !meta.supported) return;
    if (!Number.isFinite(meta.lat) || !Number.isFinite(meta.lng)) return;
    const d = haversineKm(la, ln, meta.lat, meta.lng);
    if (d < bestD) { bestD = d; best = meta; }
  });
  return best;
}
function nearestSupportedCity(lat, lng) { return nearestCity(lat, lng, true); }

/** 未开通且无坐标的城市：回退到同省首个已开通城市（通常为省会） */
function pickSupportedInProvince(province) {
  const reg = REGIONS.find(r => r.province === province);
  if (!reg) return null;
  const ct = (reg.cities || []).find(c => c.supported);
  if (!ct) return null;
  return { province: reg.province, city: ct.city, lat: Number(ct.lat), lng: Number(ct.lng), districts: ct.districts || [], supported: true };
}

function provinceShort(name) {
  return clean(name, 30).replace(/(维吾尔自治区|壮族自治区|回族自治区|特别行政区|自治区|省|市)$/g, '');
}

/** 本地解析地址文本中的省 / 市 / 区县 / 街道（与微信选点返回的 address 对齐） */
function parseAdminText(text, fallbackCity) {
  const s = clean(text, 160);
  const out = { province: '', city: '', district: '', street: '' };
  if (!s) return out;
  let province = '';
  for (let i = 0; i < PROVINCE_LIST.length; i++) {
    if (s.indexOf(PROVINCE_LIST[i]) >= 0) { province = PROVINCE_LIST[i]; break; }
  }
  if (!province) {
    for (let i = 0; i < PROVINCE_LIST.length; i++) {
      const short = provinceShort(PROVINCE_LIST[i]);
      if (short.length >= 2 && s.indexOf(short) >= 0) { province = PROVINCE_LIST[i]; break; }
    }
  }
  const fb = cityMeta(fallbackCity);
  if (!province && fb) province = fb.province;
  out.province = province;

  let meta = null;
  if (fb && (s.indexOf(fb.city) >= 0 || s.indexOf(fb.short) >= 0)) meta = fb;
  if (!meta) {
    for (let i = 0; i < CITY_LIST.length; i++) {
      const m = CITY_LIST[i];
      if (province && m.province !== province) continue;
      if (s.indexOf(m.city) >= 0) { meta = m; break; }
    }
  }
  if (!meta && fb) {
    for (let i = 0; i < fb.districts.length; i++) {
      if (s.indexOf(fb.districts[i]) >= 0) { meta = fb; break; }
    }
  }
  if (meta) { out.city = meta.city; out.province = meta.province; }

  let district = '';
  if (meta) {
    for (let i = 0; i < meta.districts.length; i++) {
      if (s.indexOf(meta.districts[i]) >= 0) { district = meta.districts[i]; break; }
    }
  }
  if (!district) {
    for (let i = 0; i < CITY_LIST.length; i++) {
      const m = CITY_LIST[i];
      if (meta && m.city !== meta.city) continue;
      if (province && m.province !== province) continue;
      for (let j = 0; j < m.districts.length; j++) {
        if (s.indexOf(m.districts[j]) >= 0) {
          district = m.districts[j];
          if (!meta) { meta = m; out.city = m.city; out.province = m.province; }
          break;
        }
      }
      if (district) break;
    }
  }
  out.district = district;
  if (!meta && fb && (!province || fb.province === province)) {
    out.city = fb.city;
    out.province = fb.province;
  }

  let rest = s;
  const anchor = district || (meta && meta.city) || '';
  if (anchor) {
    const idx = s.indexOf(anchor);
    if (idx >= 0) rest = s.slice(idx + anchor.length);
  }
  const m = /^\s*([\u4e00-\u9fa5]{2,8}?(?:街道|镇|乡))/.exec(rest);
  if (m && m[1] && m[1] !== district && m[1] !== out.city) out.street = m[1];
  return out;
}

function looksLikeStreet(name) {
  return /(街道|镇|乡|路|街|大道|巷|胡同|弄)$/.test(clean(name, 60));
}

function hintOf(accuracy) {
  if (accuracy === 'poi') return '已按你填写的位置推荐附近优惠';
  if (accuracy === 'street') return '已按街道推荐附近优惠，填写更具体的门牌或小区会更精准';
  if (accuracy === 'district') return '已定位到区县，填写小区或街道可看到更近的优惠';
  if (accuracy === 'city') return '已定位到城市，选择区县并填写详细地址可看到更近的优惠';
  return '请选择所在位置';
}

/** 首页完整标签：市 · 区 · 小区/街道 */
function buildLabel(o) {
  const parts = [o.city];
  if (o.district && o.district !== o.city) parts.push(o.district);
  const detail = o.community || o.street;
  if (detail && detail !== o.district) parts.push(detail);
  return parts.filter(Boolean).join(' · ');
}

/** 首页顶栏精简标签：小区 →「区 · 小区」；街道 →「区 · 街道」；区 →「区」；城市 →「市」 */
function buildShortLabel(o) {
  const district = clean(o && o.district, 30);
  const detail = clean((o && (o.community || o.street)) || '', 60);
  if (detail) return district && detail.indexOf(district) < 0 ? district + ' · ' + detail : detail;
  if (district) return district;
  return clean(o && o.city, 30);
}

/** 本地归一化（与 server locationDictionary.canonicalize 保持同一规则，服务端不可用时仍可工作） */
function canonicalize(input) {
  const o = input || {};
  const coords = hasValidCoords(o.lat, o.lng) ? { lat: Number(o.lat), lng: Number(o.lng) } : null;
  const name = clean(o.name || o.community, 60);
  const rawDistrict = clean(o.district, 30);
  const rawStreet = clean(o.street, 30);
  const parsed = parseAdminText([o.province, rawDistrict, o.address, name].filter(Boolean).join(' '), o.city);
  // 定位页三级滚轮选择的城市优先；未指定时再按地址文本解析（例如缓存/服务端返回的数据）
  let meta = cityMeta(o.city) || cityMeta(parsed.city);
  if (!meta && coords) meta = nearestCity(coords.lat, coords.lng, false);
  let province = meta ? meta.province : clean(o.province || parsed.province, 30);
  let city = meta ? meta.city : clean(o.city || parsed.city, 30);
  let district = rawDistrict || parsed.district;
  let street = rawStreet || parsed.street;
  let community = '';
  if (name) {
    if (!street && looksLikeStreet(name)) street = name;
    else if (name !== street && !CITY_INDEX[name] && !(meta && meta.districts.indexOf(name) >= 0)) community = name;
  }
  const explicit = String(o.accuracy || '').trim().toLowerCase();
  let accuracy = ACCURACY_RANK[explicit] !== undefined ? explicit : '';
  if (!accuracy) {
    if (coords && community) accuracy = 'poi';
    else if (coords && street) accuracy = 'street';
    else if (district) accuracy = 'district';
    else if (city) accuracy = 'city';
    else accuracy = '';
  }
  let lat = coords ? coords.lat : null;
  let lng = coords ? coords.lng : null;
  // 未开通城市：落到最近已开通城市（坐标失效，降级为城市级）
  if (meta && !meta.supported) {
    const near = (Number.isFinite(meta.lat) && Number.isFinite(meta.lng) ? nearestSupportedCity(meta.lat, meta.lng) : null)
      || pickSupportedInProvince(meta.province);
    if (near) {
      city = near.city;
      province = near.province;
      district = '';
      street = '';
      community = '';
      lat = null;
      lng = null;
      accuracy = 'city';
      meta = cityMeta(city);
    }
  }
  if (meta) {
    province = province || meta.province || '';
    if (district && meta.districts.length && meta.districts.indexOf(district) < 0) district = '';
  } else if (district && !o.keepDistrict) {
    district = '';
  }
  if ((accuracy === 'poi' || accuracy === 'street') && (lat === null || lng === null)) {
    accuracy = district ? 'district' : (city ? 'city' : '');
  }
  const precise = (accuracy === 'poi' || accuracy === 'street') && lat !== null && lng !== null;
  if (!precise) {
    // 降级为区县 / 城市级时清空坐标，不参与附近距离推荐
    lat = null; lng = null;
  }
  const labelText = buildLabel({ city, district, street, community }) || city;
  const shortText = buildShortLabel({ city, district, street, community }) || city;
  const address = clean(o.address, 120) || labelText;
  return {
    province, city, district, street, community,
    address,
    label: labelText,
    shortLabel: shortText,
    lat: precise ? lat : null,
    lng: precise ? lng : null,
    accuracy,
    precise,
    radius: RADIUS_BY_ACCURACY[accuracy] || 0,
    displayHint: hintOf(accuracy)
  };
}

/** 归一化旧缓存 / 服务端返回的位置对象 */
function normalizeStored(loc) {
  if (!loc || !loc.city) return null;
  const raw = String(loc.accuracy || '').toLowerCase();
  let accuracy = ACCURACY_RANK[raw] !== undefined ? raw : '';
  if (!accuracy) {
    if (hasValidCoords(loc.lat, loc.lng) && loc.community) accuracy = 'poi';
    else if (hasValidCoords(loc.lat, loc.lng) && loc.street) accuracy = 'street';
    else if (loc.district) accuracy = 'district';
    else accuracy = 'city';
  }
  const precise = (accuracy === 'poi' || accuracy === 'street') && hasValidCoords(loc.lat, loc.lng);
  const out = Object.assign({}, loc, {
    accuracy: precise ? accuracy : (accuracy === 'poi' || accuracy === 'street' ? (loc.district ? 'district' : 'city') : accuracy),
    precise,
    lat: precise ? Number(loc.lat) : null,
    lng: precise ? Number(loc.lng) : null
  });
  out.radius = RADIUS_BY_ACCURACY[out.accuracy] || 0;
  out.label = out.label || buildLabel(out) || out.city;
  out.shortLabel = out.shortLabel || buildShortLabel(out) || out.city;
  out.displayHint = out.displayHint || hintOf(out.accuracy);
  return out;
}

function cached() {
  const loc = storageGet(LOC_KEY) || storageGet(LEGACY_LOC_KEY);
  if (loc && loc.city) return normalizeStored(loc);
  const city = storageGet(CITY_KEY);
  return city ? {
    province: (cityMeta(city) || {}).province || '',
    city, district: '', street: '', community: '',
    label: String(city), shortLabel: String(city),
    accuracy: 'city', precise: false, manual: true, source: 'cache_city',
    radius: 0, displayHint: hintOf('city')
  } : null;
}

function current() {
  const c = cached();
  if (c) return c;
  const failed = !!lastIpFailed;
  const pending = !!ipRefreshPromise || !!locatingPromise;
  const text = failed ? '定位失败' : '定位中…';
  return {
    province: '', city: '', district: '', street: '', community: '',
    label: text, shortLabel: text,
    accuracy: 'city', precise: false, manual: false, denied: failed,
    ipFailed: failed, locating: pending, source: 'pending',
    radius: 0, displayHint: failed ? '未能识别所在城市，请点击选择位置' : '正在识别所在城市…'
  };
}

function cityName() { return current().city || DEFAULT_CITY; }
function label() { return current().label || cityName(); }

/** 历史定位记录去重签名：同一城市 / 区县 / 地址 / 坐标视为同一条 */
function historySig(loc) {
  const o = loc || {};
  const detail = clean(o.community || o.street || '', 60);
  const lat = hasValidCoords(o.lat, o.lng) ? Number(o.lat).toFixed(5) : '';
  const lng = hasValidCoords(o.lat, o.lng) ? Number(o.lng).toFixed(5) : '';
  return [clean(o.city, 30), clean(o.district, 30), detail, lat, lng].join('|');
}

function isRecordableLocation(loc) {
  if (!loc || !loc.city) return false;
  const source = String(loc.source || '');
  if (source === 'ip' || source === 'cache_city' || source === 'default') return false;
  // 只记录有区县或具体地址的定位，避免只选了城市/默认城市占满记录
  return !!(clean(loc.district, 30) || clean(loc.community || loc.street, 60));
}

function normalizeHistoryItem(raw) {
  if (!raw || !raw.city) return null;
  const loc = normalizeStored(raw);
  if (!loc || !isRecordableLocation(loc)) return null;
  return {
    id: String(raw.id || '') || historySig(loc),
    province: loc.province || '',
    city: loc.city || '',
    district: loc.district || '',
    street: loc.street || '',
    community: loc.community || '',
    address: loc.address || loc.label || loc.city,
    label: loc.label || buildLabel(loc) || loc.city,
    shortLabel: loc.shortLabel || buildShortLabel(loc) || loc.city,
    lat: loc.lat,
    lng: loc.lng,
    accuracy: loc.accuracy || 'district',
    precise: !!loc.precise,
    radius: loc.radius || 0,
    displayHint: loc.displayHint || hintOf(loc.accuracy),
    source: String(raw.source || 'manual'),
    updatedAt: Number(raw.updatedAt) || Date.now()
  };
}

/** 读取历史定位记录（新的在前；兼容把升级前当前已选位置也展示出来） */
function history() {
  const stored = storageGet(HISTORY_KEY);
  const arr = Array.isArray(stored) ? stored : [];
  const out = [];
  const seen = new Set();
  const push = (raw) => {
    const item = normalizeHistoryItem(raw);
    if (!item || seen.has(item.id)) return;
    seen.add(item.id);
    out.push(item);
  };
  arr.forEach(push);
  const cur = cached();
  if (cur && isRecordableLocation(cur)) {
    const curItem = normalizeHistoryItem(Object.assign({}, cur, { id: historySig(cur) }));
    if (curItem && !seen.has(curItem.id)) out.unshift(curItem);
  }
  return out.slice(0, HISTORY_MAX);
}

/** 把用户确认过的位置记入历史记录（最新在前，按地址去重） */
function recordHistory(loc) {
  if (!isRecordableLocation(loc)) return;
  const item = normalizeHistoryItem(Object.assign({}, loc, { id: historySig(loc), updatedAt: Date.now() }));
  if (!item) return;
  const list = history().filter(x => x.id !== item.id);
  list.unshift(item);
  storageSet(HISTORY_KEY, list.slice(0, HISTORY_MAX));
}

/** 点击历史记录直接切换定位 */
function applyHistory(item) {
  const raw = typeof item === 'string' ? (history().find(x => x.id === item) || null) : (item || null);
  if (!raw || !raw.city) return current();
  return setManual({
    province: raw.province || '',
    city: raw.city,
    district: raw.district || '',
    street: raw.street || '',
    community: raw.community || '',
    name: raw.community || raw.street || '',
    address: raw.address || raw.label || raw.city,
    lat: raw.lat,
    lng: raw.lng,
    accuracy: raw.accuracy || '',
    keepDistrict: true,
    source: 'manual_history'
  });
}

function save(loc) {
  const v = Object.assign({ updatedAt: Date.now() }, loc || {});
  if (v.city) {
    storageSet(LOC_KEY, v);
    storageSet(CITY_KEY, v.city);
  }
  return v;
}

/** 手动选择 / 确认位置：定位页三级滚轮 + 手动填写具体位置统一入口 */
function setManual(input) {
  const o = input && typeof input === 'object' ? input : { city: clean(input, 30) };
  const cur = current();
  const merged = {
    province: o.province || cur.province || '',
    city: o.city || cur.city || '',
    district: o.district || '',
    street: o.street || '',
    community: o.community || '',
    name: o.name || o.community || '',
    address: o.address || '',
    lat: o.lat, lng: o.lng,
    accuracy: o.accuracy || '',
    keepDistrict: !!o.keepDistrict,
    source: o.source || ''
  };
  if (!merged.city) return cur;
  const canon = canonicalize(merged);
  if (!canon.city) return cur;
  const detail = canon.community || canon.street || '';
  const source = clean(merged.source, 20) || (canon.accuracy === 'city' ? 'manual_city'
    : (canon.accuracy === 'district' ? 'manual_district' : (canon.accuracy === 'poi' ? 'manual_poi' : 'manual_street')));
  // 切到新位置前，把之前确认过的位置也留存到定位记录里
  if (cur && cur.city && historySig(cur) !== historySig(canon)) {
    recordHistory(cur);
  }
  const loc = save({
    province: canon.province,
    city: canon.city,
    district: canon.district,
    street: canon.street,
    community: canon.community,
    address: canon.address || labelDetail(canon),
    label: canon.label || canon.city,
    shortLabel: canon.shortLabel || canon.city,
    lat: canon.lat,
    lng: canon.lng,
    accuracy: canon.accuracy,
    precise: canon.precise,
    source,
    manual: true,
    denied: false,
    radius: canon.radius,
    displayHint: canon.displayHint,
    detail,
    inSupportedCity: true,
    updatedAt: Date.now()
  });
  if (source !== 'ip') recordHistory(loc);
  reportLoc(loc);
  return loc;
}

function labelDetail(canon) {
  return buildLabel(canon) || canon.city;
}

/** 上报服务端：带精度等级与对应半径，低精度不带坐标 */
function reportLoc(loc) {
  if (!loc || !loc.city) return;
  API.reportLocation(loc.city, {
    lat: loc.lat, lng: loc.lng,
    province: loc.province, district: loc.district, street: loc.street,
    community: loc.community,
    address: loc.address || loc.label,
    source: loc.source, precise: !!loc.precise,
    accuracy: loc.accuracy, radius: loc.radius
  }).catch(() => {});
}

/**
 * IP 定位返回的城市名归一化：
 * - IP 库常返回「杭州」，本地字典为「杭州市」，优先按字典规范为「杭州市」；
 * - 字典里没有或未开通的城市必须保留 IP 原始城市（补「市」后缀），绝不回退到省会/南京或其他非 IP 城市。
 */
function matchIpCity(rawProvince, rawCity) {
  const raw = clean(rawCity, 30);
  if (!raw) return '';
  const metaDirect = cityMeta(raw) || cityMeta(raw.replace(/市$/, ''));
  if (metaDirect) return metaDirect.city;
  let name = raw;
  const stripped = /^(?:.*?(?:省|自治区|特别行政区))(.+)$/.exec(raw);
  if (stripped && stripped[1]) name = stripped[1].trim();
  if (/直辖|未知|内网|局域网|本地/.test(name)) return '';
  if (!/(市|自治州|地区|盟|特别行政区|县|区|旗)$/.test(name)) name = name + '市';
  return name;
}

/** 合规 IP 城市定位：不写入经纬度，仅城市级（source='ip'）；城市名保持 IP 所在地，不做任何默认城市/省会回退 */
async function locateByIp() {
  let info = null;
  try { info = await API.ipLocate(); } catch (e) { info = null; }
  if (!info || !info.located || !info.city) { lastIpFailed = true; return null; }
  const rawCity = String(info.city || '').trim();
  const rawProvince = String(info.province || '').trim();
  const city = matchIpCity(rawProvince, rawCity);
  if (!city) { lastIpFailed = true; return null; }
  lastIpFailed = false;
  const meta = cityMeta(city);
  const next = {
    province: (meta && meta.province) || clean(rawProvince, 30) || '',
    city,
    district: '', street: '', community: '',
    address: city, label: city, shortLabel: city,
    lat: null, lng: null,
    accuracy: 'city', precise: false,
    source: 'ip', manual: false, denied: false, ipFailed: false,
    radius: 0, displayHint: hintOf('city'),
    detail: '',
    inSupportedCity: !!(meta && meta.supported),
    actualCity: rawCity,
    updatedAt: Date.now()
  };
  // IP 默认定位覆盖旧城市前，把之前用户选过的具体地址保留进定位记录，方便随时点历史记录切回
  try {
    const prev = cached();
    if (prev && prev.city && prev.source !== 'ip' && historySig(prev) !== historySig(next) && isRecordableLocation(prev)) recordHistory(prev);
  } catch (e) { /* 忽略 */ }
  const loc = save(next);
  reportLoc(loc);
  return Object.assign({}, loc, { actualCity: rawCity, manual: false });
}

/**
 * 刷新城市定位：启动阶段只使用服务端 IP 识别城市，不主动申请 GPS。
 * 已有用户确认的 POI/街道位置且同城时始终保留，不被城市级结果覆盖。
 */
async function doLocate(force) {
  const prev = cached();
  if (!force && prev) return prev;
  const ip = await locateByIp();
  if (ip) {
    // 同城且用户已选到区县/街道/小区：保留精确地址（仍属于 IP 所在地城市）；
    // 跨城市则默认切到 IP 城市（原地址已进定位记录，可点击切回）
    if (prev && prev.precise && prev.city === ip.city) {
      return save(Object.assign({}, prev, { ipVerifiedAt: Date.now(), updatedAt: Date.now() }));
    }
    return ip;
  }
  // IP 识别失败：绝不回退南京等硬编码默认城市
  if (force) {
    if (prev && prev.city && (prev.source === 'ip' || prev.source === 'gps' || /^manual/.test(String(prev.source || '')) || prev.precise)) {
      return Object.assign({}, prev);
    }
    try {
      wx.removeStorageSync(LOC_KEY);
      wx.removeStorageSync(LEGACY_LOC_KEY);
      wx.removeStorageSync(CITY_KEY);
    } catch (e) { /* 忽略 */ }
    lastIpFailed = true;
    return current();
  }
  if (prev && prev.city) return Object.assign({}, prev);
  lastIpFailed = true;
  const base = current();
  base.denied = true;
  base.ipFailed = true;
  base.updatedAt = Date.now();
  return base;
}

/**
 * 详细地址解析（高德 Web 服务由服务端代理调用，Key 不下发到小程序）：
 * 传入小区 / 商场 / 街道名称与已选城市，返回带坐标的精确位置；解析失败返回 null，由页面降级为区县级保存。
 */
async function resolveAddress(address, city) {
  const text = clean(address, 60);
  if (!text) return null;
  let res = null;
  try { res = await API.resolveAddress(text, clean(city, 30)); } catch (e) { res = null; }
  if (!res || !res.coords) return null;
  const lat = Number(res.coords.lat);
  const lng = Number(res.coords.lng);
  if (!hasValidCoords(lat, lng)) return null;
  const place = res.place || res.location || {};
  const rawCity = clean(place.city || (res.city && res.city.name) || res.city || city, 30);
  const meta = cityMeta(rawCity) || cityMeta(city);
  const rawAccuracy = String(res.accuracy || place.accuracy || '').toLowerCase();
  const accuracy = rawAccuracy === 'poi' || rawAccuracy === 'street' ? rawAccuracy : 'street';
  const district = clean(place.district, 30);
  const community = clean(place.community || place.name, 60) || text;
  const label = clean(place.label, 80) || [meta ? meta.city : rawCity, district, community].filter(Boolean).join(' · ');
  return {
    lat,
    lng,
    province: clean(place.province, 30) || (meta && meta.province) || '',
    city: meta ? meta.city : rawCity,
    district,
    street: clean(place.street, 30),
    community,
    address: clean(place.address || label, 120) || text,
    label,
    accuracy
  };
}

let locatingPromise = null;
function locate(force) {
  if (locatingPromise) return locatingPromise;
  locatingPromise = doLocate(force).finally(() => { locatingPromise = null; });
  return locatingPromise;
}

/**
 * 启动 / 回到前台定位：
 * - 已有上次保存的位置（手动选择、历史记录或首次 IP 识别结果）直接复用，不再请求 IP 重新定位，
 *   避免用户每次打开程序位置被重置、页面先显示“定位中”；
 * - 只有完全没有本地位置时才按 IP 识别首次城市。
 * force=true 仅供需要显式重新识别城市的场景使用。
 */
function refreshIpCity(force) {
  const saved = cached();
  if (!force && saved && saved.city) {
    lastIpRefreshAt = Date.now();
    lastIpRefreshResult = saved;
    return Promise.resolve(saved);
  }
  if (ipRefreshPromise) return ipRefreshPromise;
  if (Date.now() - lastIpRefreshAt < 5000 && (lastIpRefreshResult || cached())) {
    return Promise.resolve(lastIpRefreshResult || cached() || current());
  }
  ipRefreshPromise = locate(true).then((loc) => {
    lastIpRefreshAt = Date.now();
    lastIpRefreshResult = loc || null;
    return loc || current();
  }).catch(() => current()).finally(() => { ipRefreshPromise = null; });
  return ipRefreshPromise;
}
function isIpRefreshing() { return !!ipRefreshPromise; }

/**
 * 微信 GPS 定位申请已关闭：不调用微信精确定位接口，不触发任何位置权限弹窗。
 * 仅复用用户已通过城市页手动确认的精确地址（高德地址解析坐标）；没有则返回 null，
 * 由页面引导去城市页选择区县并填写小区 / 街道。
 */
function acquireGps() {
  const cur = cached();
  if (cur && cur.precise && hasValidCoords(cur.lat, cur.lng)) return Promise.resolve(cur);
  return Promise.resolve(null);
}

/**
 * 确保已识别所在城市：
 * - 如果启动时的 IP 刷新正在进行，等待 IP 结果（分享/换网络打开时以 IP 城市为准）；
 * - 已有城市缓存（IP/手动/GPS）直接复用；完全没有才走一次 IP 识别。
 */
function ensureCity() {
  if (ipRefreshPromise) {
    return ipRefreshPromise.then((loc) => (loc && loc.city) ? loc : (cached() || loc || current()));
  }
  const c = cached();
  if (c && c.city) return Promise.resolve(c);
  return locate(false).then((loc) => (loc && loc.city) ? loc : current()).catch(() => current());
}

module.exports = {
  DEFAULT_CITY,
  REGIONS,
  RADIUS_BY_ACCURACY,
  ACCURACY_RANK,
  cached,
  current,
  ensureCity,
  refreshIpCity,
  isIpRefreshing,
  hasCity: () => { const c = cached(); return !!(c && c.city); },
  cityName,
  label,
  cityMeta,
  isSupportedCity,
  nearestCity,
  nearestSupportedCity,
  pickSupportedInProvince,
  hasValidCoords,
  parseAdminText,
  canonicalize,
  normalizeStored,
  buildLabel,
  buildShortLabel,
  hintOf,
  isPreciseLoc: (loc) => !!(loc && loc.precise && loc.accuracy && loc.accuracy !== 'district' && loc.accuracy !== 'city'),
  setManual,
  history,
  applyHistory,
  save,
  locate,
  locateByIp,
  acquireGps,
  resolveAddress,
  matchIpCity
};
