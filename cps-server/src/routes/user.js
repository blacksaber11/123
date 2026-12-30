'use strict';

const auth = require('../services/auth');
const catalog = require('../services/catalog');
const cityCatalog = require('../services/cityCatalog');
const nearbyCatalog = require('../services/nearbyCatalog');
const geoReverse = require('../services/geoReverse');
const locationDictionary = require('../services/locationDictionary');
const promoters = require('../services/promoters');
const ordersSvc = require('../services/orders');
const finance = require('../services/finance');
const withdrawSvc = require('../services/withdraw');
const profitSharingSvc = require('../services/profitSharing');
const adminSvc = require('../services/admin');
const activityLinks = require('../services/activityLinks');
const claimsSvc = require('../services/claims');
const rolesSvc = require('../services/roles');
const { getPromoterLevels, getCommissionConfig, getWithdrawRules, getSystemParams, audit } = require('../services/config');
const { isFirstOrderStatus } = require('../domain/orders');
const { badRequest, forbidden, notFound, conflict, yuan, newId } = require('../util');
const { safeJsonParse } = require('../util');

function assertNoClientTransaction(h) {
  // 平台为第三方返利工具，不参与交易：正式环境禁止用户端创建/确认/核销/退款订单，订单进度以渠道接口回传为准
  if (h.ctx.config.isProd && !h.ctx.config.allowSimulatedOrders) {
    throw forbidden('本平台不参与交易与售后，请在原平台操作，订单进度将自动同步');
  }
}

function attachSessionCookie(h, name, token, maxAgeSec) {
  h.setCookie(name, token, maxAgeSec);
}

// 首页默认入口顺序（与小程序端一致：高频外卖/电商靠前；后台可通过 homeSceneOrder 调整）
const SCENES = [
  { key: 'waimai', name: '外卖红包', desc: '天天神券 · 外卖套餐' },
  { key: 'ec', name: '电商隐藏券', desc: '隐藏优惠券 · 分平台浏览' },
  { key: 'groupbuy', name: '本地生活', desc: '餐饮 / 休闲娱乐 / 连锁到店' },
  { key: 'price-tool', name: '查券找券', desc: '粘贴查券 · 分平台查看' },
  { key: 'instant', name: '闪购即时零售', desc: '超市便利 · 买药 · 小时达' },
  { key: 'hotel', name: '酒店民宿', desc: '酒店 / 民宿 · 房型预订' },
  { key: 'movie', name: '电影票', desc: '观影券 · 双人套餐' },
  { key: 'ticket', name: '景点门票', desc: '城市景点 · 门票预约' },
  { key: 'ride', name: '打车加油', desc: '出行券 · 加油立减' },
  { key: 'express', name: '快递优惠券', desc: '寄件立减 · 快递会员' },
  { key: 'software', name: '会员卡券', desc: '视频 / 音乐 / 工具 / 网盘会员' },
  { key: 'travel', name: '机票火车票', desc: '机票 · 火车票 · 出行预订' }
];

/** 首页入口顺序：后台系统参数 homeSceneOrder 可调整，未配置时用默认顺序 */
async function orderedHomeScenes(ctx) {
  let order = [];
  try {
    const row = await ctx.store.get('system_params', 'system');
    const v = row && row.value;
    if (v && Array.isArray(v.homeSceneOrder)) order = v.homeSceneOrder.map(x => String(x || '').trim()).filter(Boolean);
  } catch (e) { order = []; }
  if (!order.length) return SCENES;
  const idx = {};
  order.forEach((k, i) => { if (idx[k] === undefined) idx[k] = i; });
  return SCENES.slice().sort((a, b) => {
    const ai = idx[a.key] === undefined ? 999 : idx[a.key];
    const bi = idx[b.key] === undefined ? 999 : idx[b.key];
    return ai - bi;
  });
}

function isEmployee(u) { return !!(u && (u.role === 'employee' || u.isEmployee === true)); }
function assertNotEmployee(h) { if (isEmployee(h.user)) throw forbidden('员工模式不展示收益与推广相关功能'); }

function registerUserRoutes(router) {

  /* ---------- 认证 ---------- */
  router.post('/api/auth/wx-login', { auth: 'none', rate: 'login', signed: false, publicWrite: true }, async (h) => {
    const res = await auth.userWxLogin(h.ctx, h.body, h.meta);
    h.setCookie('cps_sid', res.token, Math.floor((res.expiresAt - Date.now()) / 1000));
    const out = { ok: true, user: res.user, csrfToken: res.csrfToken, expiresAt: res.expiresAt };
    // 小程序端无浏览器 Cookie 容器，需通过 Bearer Token 维持会话（显式 client=miniprogram 才下发）
    const isMpClient = !!(h.body && h.body.client === 'miniprogram');
    if (h.ctx.config.authExposeToken || isMpClient) out.token = res.token;
    return out;
  });
  router.post('/api/auth/refresh', { auth: 'none', rate: 'login', signed: false }, async (h) => {
    const token = h.getToken('user');
    const res = await auth.refreshUserSession(h.ctx, token, h.meta);
    h.setCookie('cps_sid', res.token, Math.floor((res.expiresAt - Date.now()) / 1000));
    const out = { ok: true, user: res.user, csrfToken: res.csrfToken, expiresAt: res.expiresAt };
    if (h.ctx.config.authExposeToken) out.token = res.token;
    return out;
  });
  router.post('/api/auth/logout', { auth: 'user', signed: true }, async (h) => {
    await auth.logoutSession(h.ctx, 'user_sessions', h.session.id, { type: 'user', id: h.user.id, name: h.user.nickname, role: 'user' }, h.meta);
    h.clearCookie('cps_sid');
    return { ok: true };
  });
  router.get('/api/auth/me', { auth: 'user_optional' }, async (h) => {
    if (!h.user) return { user: null, csrfToken: null };
    // 冷启动校验会话时刷新最近活跃时间（5 分钟内不重复写库，降低数据库压力）
    try {
      const now = Date.now();
      if (!h.user.lastActiveAt || now - Number(h.user.lastActiveAt) > 5 * 60 * 1000) {
        await h.ctx.store.update('users', h.user.id, { lastActiveAt: now, updatedAt: now });
      }
    } catch (e) { /* 活跃时间写入失败不影响会话返回 */ }
    return { user: auth.publicUser(h.user), csrfToken: h.session ? h.session.csrfSecret : null };
  });
  router.post('/api/auth/phone', { auth: 'user', signed: true }, async (h) => {
    const user = await auth.bindPhone(h.ctx, h.user, h.body, h.meta);
    return { ok: true, user };
  });
  router.post('/api/auth/agreements', { auth: 'user', signed: true }, async (h) => {
    const doc = await auth.recordAgreement(h.ctx, h.user, h.body, h.meta);
    return { ok: true, agreementId: doc.id, type: doc.type, version: doc.version };
  });
  router.post('/api/user/location', { auth: 'user', signed: true }, async (h) => {
    const rawCity = String(h.body.city || '').trim().slice(0, 40);
    const coords = nearbyCatalog.normalizeCoords(h.body.lat, h.body.lng);
    let cityObj = rawCity ? cityCatalog.findCity(rawCity) : null;
    if (!cityObj && coords) {
      try { cityObj = nearbyCatalog.resolveCityByCoords(coords.lat, coords.lng); } catch (e) { cityObj = null; }
    }
    const city = cityObj ? cityObj.name : rawCity;
    if (!city) throw badRequest('位置城市不能为空');
    const now = Date.now();
    const clean = (v, max) => String(v || '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, max);
    const patch = { city, locationUpdatedAt: now, lastActiveAt: now, updatedAt: now };
    const rawProvince = clean(h.body.province, 30);
    const province = rawProvince || (cityObj && cityObj.province) || h.user.province || '';
    if (province) patch.province = province;
    const district = clean(h.body.district, 30);
    const street = clean(h.body.street, 30);
    const community = clean(h.body.community, 48);
    const address = clean(h.body.address || h.body.label, 80);
    if (district) patch.district = district;
    if (street) patch.street = street;
    if (community) patch.community = community;
    // 完整地址：优先使用客户端上报的定位标签（市 · 区 · 街道），否则按已有字段拼接
    const fullAddr = address || [city, district, community || street].filter(Boolean).join(' · ');
    if (fullAddr) patch.address = fullAddr;
    const source = clean(h.body.source, 20).toLowerCase();
    if (source && /^(gps|ip|fuzzy|manual|manual_poi|manual_street|manual_district|manual_city|manual_community|fallback|wx|network|wx_choose|wx_poi|shared|dictionary)$/.test(source)) patch.locationSource = source;
    const accuracy = clean(h.body.accuracy, 12).toLowerCase();
    if (/^(poi|street|district|city)$/.test(accuracy)) {
      patch.locationAccuracy = accuracy;
      if (h.body.precise === undefined) patch.locationPrecise = accuracy === 'poi' || accuracy === 'street';
    }
    if (h.body.precise !== undefined) patch.locationPrecise = !!h.body.precise;
    // 只有 poi / street 级（或未声明精度的旧客户端）才落库坐标；区县 / 城市级不保存坐标
    if (coords && (!accuracy || accuracy === 'poi' || accuracy === 'street')) {
      patch.geo = { lat: Math.round(coords.lat * 1e6) / 1e6, lng: Math.round(coords.lng * 1e6) / 1e6 };
      const areaId = String(h.body.areaId || '').trim().slice(0, 64);
      if (areaId) patch.areaId = areaId;
    }
    const updated = await h.ctx.store.transaction(tx => tx.update('users', h.user.id, patch));
    // 用户定位到某城市后，若尚未归属区域代理且该城市已有生效代理，则绑定到该城市唯一代理（每个账号只隶属一个代理）
    if (city && !updated.regionAgentId) {
      try { await require('../services/roles').bindUserToRegionAgent(h.ctx.store, h.user.id, city); } catch (e) {}
    }
    // 上报定位后后台预热该城市 / 附近网格商品（不阻塞响应，失败静默）
    try {
      if (cityObj && coords) {
        nearbyCatalog.ensureNearbySynced(h.ctx, {
          city: cityObj, lat: coords.lat, lng: coords.lng,
          radiusKm: h.body.radius, businessAreaId: h.body.areaId
        }).catch(() => {});
      }
      // 城市目录快同步只用于无目录或供给明显不足的城市；已有充足目录的城市不再在定位上报时触发整城全量同步
      // （552 个供给源的全量同步会占满 API 进程内存并引发 PM2 重启，导致在途目录响应被截断）
      if (cityObj) {
        const cityRec = await h.ctx.store.get('city_catalogs', cityObj.name).catch(() => null);
        const cityCount = Number(cityRec && cityRec.count) || 0;
        if (!cityRec || cityCount < 400) cityCatalog.ensureCitySynced(h.ctx, cityObj.name, { fast: true }).catch(() => {});
      }
    } catch (e) {}
    return { ok: true, city: updated.city, geo: updated.geo || null };
  });
  // 商圈 / 街道字典（用于定位弹层选择商圈，按城市返回美团商圈名称）
  router.get('/api/areas', { auth: 'user_optional' }, async (h) => {
    const cityInput = String(h.query.city || '').trim().slice(0, 30);
    const city = cityInput ? cityCatalog.findCity(cityInput) : null;
    const cityName = city ? city.name : cityCatalog.normalizeCityInput(cityInput);
    const areas = cityName ? nearbyCatalog.listAreas(cityName) : [];
    return { city: cityName, areas, total: areas.length };
  });
  // 定位能力：本地行政区划 + 共享地点字典 + 高德 Web 服务地址解析（AMAP_WEB_KEY）
  // 输入详细地址后解析出坐标用于附近推荐；只返回匹配结果，不记录原始地址。
  router.get('/api/locations/resolve', { auth: 'user_optional' }, async (h) => {
    const lat = h.query.lat;
    const lng = h.query.lng;
    if (lat !== undefined && lng !== undefined) {
      const coords = nearbyCatalog.normalizeCoords(lat, lng);
      if (!coords) throw badRequest('经纬度不合法');
      const city = nearbyCatalog.resolveCityByCoords(coords.lat, coords.lng);
      const location = locationDictionary.reverseByDictionary({
        lat: coords.lat, lng: coords.lng,
        address: String(h.query.address || '').slice(0, 120),
        name: String(h.query.name || '').slice(0, 60),
        city: String(h.query.city || '').slice(0, 30),
        accuracy: String(h.query.accuracy || '').slice(0, 12)
      });
      return { ok: true, coords, city: city || null, location };
    }
    const address = String(h.query.address || h.query.keyword || '').trim().slice(0, 120);
    if (!address) throw badRequest('请输入小区、商场或街道名称');
    const cityInput = String(h.query.city || '').trim().slice(0, 30);
    const candidates = await locationDictionary.searchPlaces(h.ctx, { keyword: address, city: cityInput, limit: 8 });
    const precise = candidates.find((c) => c.lat !== null && c.accuracy !== 'district' && c.accuracy !== 'city');
    if (precise) {
      const place = locationDictionary.canonicalize(Object.assign({}, precise, {
        name: precise.name, address: precise.address || address, source: 'dictionary'
      }));
      const city = nearbyCatalog.resolveCityByCoords(place.lat, place.lng);
      return {
        ok: true, coords: { lat: place.lat, lng: place.lng }, city: city || null, place,
        location: place, candidates, accuracy: place.accuracy
      };
    }
    // 配置了高德 / 腾讯地图 Web 服务 Key 时，优先用官方 POI / 地理编码解析出精确坐标（写入位置用于附近推荐）
    if (geoReverse.mapConfigured(h.ctx).poi) {
      const result = await geoReverse.geocodeAddress(h.ctx, address, cityInput);
      if (result && result.coords) {
        const city = nearbyCatalog.resolveCityByCoords(result.coords.lat, result.coords.lng);
        return {
          ok: true, coords: result.coords, city: city || null, place: result,
          candidates: Array.isArray(result.candidates) ? result.candidates : [],
          accuracy: result.accuracy || 'street'
        };
      }
    }
    // 无共享地点且地图未命中时按行政区划解析为区县 / 城市级（不带坐标）
    const parsed = locationDictionary.canonicalize({ address, city: cityInput, source: 'dictionary' });
    if (parsed.city) {
      return {
        ok: true, coords: null, city: cityCatalog.findCity(parsed.city) || null, place: parsed,
        location: parsed, candidates, accuracy: parsed.accuracy
      };
    }
    throw badRequest('未找到该地址，请补充区县或附近地标');
  });
  // 地点搜索：先查共享地点字典（带坐标，可选确认），再匹配行政区划区县 / 城市；不依赖任何地图商 Key
  router.get('/api/locations/search', { auth: 'user_optional' }, async (h) => {
    const keyword = String(h.query.keyword || h.query.address || '').trim().slice(0, 60);
    if (!keyword) throw badRequest('请输入小区、商场或街道名称');
    const cityRaw = String(h.query.city || '').trim().slice(0, 30);
    const city = cityRaw ? cityCatalog.normalizeCityInput(cityRaw) : '';
    const district = String(h.query.district || '').trim().slice(0, 30);
    const candidates = await locationDictionary.searchPlaces(h.ctx, { keyword, city, district, limit: 8 });
    return { ok: true, city, keyword, candidates, total: candidates.length, configured: true, source: 'dictionary' };
  });
  // 区县下街道列表：来自共享地点字典（用户选点 / 手动提交积累），无 Key 也可用
  router.get('/api/locations/streets', { auth: 'user_optional' }, async (h) => {
    const city = String(h.query.city || '').trim().slice(0, 30);
    const district = String(h.query.district || '').trim().slice(0, 30);
    if (!district) throw badRequest('请先选择区县');
    const streets = await locationDictionary.listStreets(h.ctx, { city, district });
    return { ok: true, city, district, streets, total: streets.length, configured: true, source: 'dictionary' };
  });
  /* 合规 IP 城市定位：不调用微信精确位置接口，按请求 IP 返回城市用于同城商品与附近展示 */
  router.get('/api/locations/ip', { auth: 'user_optional' }, async (h) => {
    const ipLocate = require('../services/ipLocate');
    const headers = (h.req && h.req.headers) || {};
    const metaIp = (h.meta && h.meta.ip) || '';
    const hdrIp = headers['x-real-ip'] || String(headers['x-forwarded-for'] || '').split(',')[0];
    // 反向代理场景下 socket 地址常为内网/本机，此时回退到代理转发的真实客户端 IP
    let ip = metaIp;
    if ((!ip || ipLocate.isPrivateIp(ip)) && hdrIp) ip = String(hdrIp).trim();
    const res = await ipLocate.locateByIp(ip, { fetchImpl: h.ctx.fetchImpl });
    if (res && res.ok) return { located: true, province: res.province || '', city: res.city || '', source: 'ip' };
    return { located: false, reason: (res && res.reason) || 'UNKNOWN' };
  });
  // 逆地理（无 Key）：解析地址文本或按坐标落到最近城市；仅 poi / street 级结果携带坐标
  router.get('/api/locations/reverse', { auth: 'user_optional' }, async (h) => {
    const coords = nearbyCatalog.normalizeCoords(h.query.lat, h.query.lng);
    const address = String(h.query.address || '').trim().slice(0, 120);
    if (!coords && !address) throw badRequest('经纬度不合法');
    const loc = locationDictionary.reverseByDictionary({
      lat: coords && coords.lat, lng: coords && coords.lng,
      address,
      name: String(h.query.name || '').slice(0, 60),
      city: String(h.query.city || '').slice(0, 30),
      accuracy: String(h.query.accuracy || '').slice(0, 12),
      source: String(h.query.source || 'dictionary').slice(0, 20)
    });
    const cityObj = loc.city ? cityCatalog.findCity(loc.city) : null;
    // 只有精确位置才后台预热附近网格；模糊 / 城市级不预热、不参与距离
    if (loc.precise && coords && String(h.query.nearby || '') !== '0' && cityObj) {
      try {
        nearbyCatalog.ensureNearbySynced(h.ctx, { city: cityObj, lat: coords.lat, lng: coords.lng, radiusKm: loc.radius || 5 }).catch(() => {});
      } catch (e) {}
    }
    return {
      ok: true,
      coords: loc.precise ? { lat: loc.lat, lng: loc.lng } : coords,
      province: loc.province, city: loc.city, district: loc.district, street: loc.street, community: loc.community,
      label: loc.label, shortLabel: loc.shortLabel,
      cityInfo: cityObj ? { name: cityObj.name, short: cityObj.short, cityId: cityObj.cityId, province: cityObj.province || '' } : null,
      lat: loc.lat, lng: loc.lng, accuracy: loc.accuracy, precise: loc.precise, radius: loc.radius,
      displayHint: loc.displayHint, source: loc.source
    };
  });
  // 微信选点 / 手动选择确认：服务端归一化为统一位置模型，并沉淀到共享地点字典（可在客户端选择不共享）
  router.post('/api/locations/confirm', { auth: 'user_optional', signed: false, publicWrite: true }, async (h) => {
    const b = h.body || {};
    const loc = locationDictionary.canonicalize({
      name: b.name, community: b.community, address: b.address,
      province: b.province, city: b.city, district: b.district, street: b.street,
      lat: b.lat, lng: b.lng, accuracy: b.accuracy,
      source: String(b.source || 'wx_choose').slice(0, 20)
    });
    if (!loc.city) throw badRequest('未能识别所在城市，请重新选择');
    let saved = null;
    if (loc.precise && (loc.accuracy === 'poi' || loc.accuracy === 'street') && b.share !== false) {
      try {
        saved = await locationDictionary.savePlace(h.ctx, loc, {
          source: String(b.source || 'wx_choose').slice(0, 20),
          userId: h.user ? h.user.id : ''
        });
      } catch (e) { saved = null; }
    }
    return { ok: true, location: loc, saved: !!saved };
  });
  // 手动补充小区 / 街道（共享地点上报）：只接受带真实坐标的 poi / street 级地点
  router.post('/api/locations/submit', { auth: 'user_optional', signed: false, publicWrite: true }, async (h) => {
    const b = h.body || {};
    const name = String(b.name || b.community || '').trim().slice(0, 60);
    if (!name) throw badRequest('请填写小区或街道名称');
    const loc = locationDictionary.canonicalize({
      name, address: b.address, province: b.province, city: b.city, district: b.district, street: b.street,
      lat: b.lat, lng: b.lng, accuracy: b.accuracy || 'poi', source: b.source || 'user'
    });
    if (!loc.city) throw badRequest('未能识别所在城市，请先选择城市');
    if (!loc.precise) throw badRequest('请通过微信选点或填写有效坐标后再提交');
    const saved = await locationDictionary.savePlace(h.ctx, loc, {
      source: String(b.source || 'user').slice(0, 20),
      userId: h.user ? h.user.id : ''
    });
    return { ok: true, location: loc, place: saved || null };
  });
  router.post('/api/user/realname', { auth: 'user', signed: true }, async (h) => {
    const res = await auth.verifyRealName(h.ctx, h.user, h.body, h.meta);
    return { ok: true, ...res };
  });
  router.post('/api/user/profile', { auth: 'user', signed: true }, async (h) => {
    const res = await auth.updateUserProfile(h.ctx, h.user, h.body, h.meta);
    return { ok: true, ...res };
  });
  router.get('/api/me/overview', { auth: 'user' }, async (h) => {
    const { store } = h.ctx;
    const user = h.user;
    const selfOrders = await store.findBy('orders', 'buyerId', user.id);
    const vouchers = selfOrders.filter(o => o.requiresVerify);
    const base = {
      user: auth.publicUser(user),
      opened: !!user.opened,
      stats: {
        selfOrders: selfOrders.length,
        vouchers: vouchers.length,
        pendingVouchers: vouchers.filter(o => o.status === 'paid').length
      }
    };
    // 员工模式：C 端隐藏金豆、返利、返现、推广数据与团队入口
    if (isEmployee(user)) {
      return {
        ...base,
        isEmployee: true,
        hideCommission: true,
        opened: false,
        stats: { ...base.stats, shareOrders: 0, savedYuan: 0, unreadNotifications: 0, claimsTotal: 0 },
        claims: null,
        beans: null,
        cash: null
      };
    }
    // 自购返现对所有登录用户开放（无需开通推客），因此金豆/现金资产对所有用户展示；
    // 分享佣金仍仅已开通推客可获得。
    const [beanAccount, cashAccount, shareOrders, notifications] = await Promise.all([
      finance.getBeanAccount(h.ctx, user),
      finance.listCashAccount(h.ctx, user),
      store.findBy('orders', 'sharerId', user.id),
      store.findBy('notifications', 'userId', user.id)
    ]);
    // 累计已省 = 全部已入账返现金豆折合金额（100 金豆 = ¥1；退款冲正会在 totalEarnedBeans 中扣减）
    const savedYuan = yuan(Number(beanAccount.totalEarnedBeans || 0));
    let claimStats = { total: 0, claimed: 0, ordered: 0, completed: 0, refunded: 0, savedYuan: 0, rebateYuan: 0 };
    try {
      const c = await claimsSvc.listUserClaims(h.ctx, user, { limit: 1 });
      claimStats = c.stats;
    } catch (e) { /* 领券统计失败不影响资产概览 */ }
    return {
      ...base,
      stats: {
        ...base.stats,
        shareOrders: user.opened ? shareOrders.filter(o => o.buyerId !== user.id).length : 0,
        savedYuan,
        unreadNotifications: notifications.filter(n => !n.read).length,
        claimsTotal: claimStats.total
      },
      claims: claimStats,
      beans: beanAccount,
      cash: cashAccount
    };
  });
  router.get('/api/me/claims', { auth: 'user' }, async (h) => {
    return claimsSvc.listUserClaims(h.ctx, h.user, h.query);
  });

  /* ---------- 首页 / 商品 / 搜索 ---------- */
  router.get('/api/home', { auth: 'user_optional' }, async (h) => {
    const catalogData = await catalog.getHomeCatalog(h.ctx, h.user, h.query);
    return {
      user: h.user ? auth.publicUser(h.user) : null,
      opened: !!(h.user && h.user.opened),
      scenes: await orderedHomeScenes(h.ctx),
      products: catalogData.products,
      activities: catalogData.activities,
      activityEntries: catalogData.activityEntries || {},
      clientConfig: catalogData.clientConfig || null,
      notice: '平台仅提供优惠信息与导购服务，价格与售后以商家页面为准；预估返利以最终结算为准'
    };
  });
  router.get('/api/products', { auth: 'user_optional' }, async (h) => catalog.listProductsPublic(h.ctx, h.user, h.query));
  router.get('/api/catalog/sync', { auth: 'user_optional' }, async (h) => catalog.syncCatalogPublic(h.ctx, h.user, h.query));
  router.get('/api/products/:id', { auth: 'user_optional' }, async (h) => catalog.getProductPublic(h.ctx, h.user, h.params.id));
  router.post('/api/products/:id/link', { auth: 'user', signed: true }, async (h) => activityLinks.createProductLink(h.ctx, h.user, h.params.id, h.body, h.meta));
  router.post('/api/products/:id/coupon-claim', { auth: 'user', signed: true }, async (h) => claimsSvc.claimProductCoupon(h.ctx, h.user, h.params.id, h.body, h.meta));
  router.get('/api/compare', { auth: 'user_optional' }, async (h) => catalog.getCompare(h.ctx, h.user, h.query));
  router.get('/api/search', { auth: 'user_optional' }, async (h) => catalog.searchProducts(h.ctx, h.user, h.query));
  router.post('/api/search/lookup', { auth: 'user_optional', signed: false, publicWrite: true }, async (h) => catalog.lookupPaste(h.ctx, h.user, h.body));
  router.get('/api/search/meta', { auth: 'user_optional' }, async (h) => {
    const cfg = await adminSvc.getSearchConfig(h.ctx);
    return { hotKeywords: cfg.hotKeywords, recommendKeywords: cfg.recommendKeywords, maxResults: cfg.maxResults, notice: cfg.notice };
  });
  router.get('/api/activities', { auth: 'user_optional' }, async (h) => {
    const items = await catalog.listActivities(h.ctx, { publicOnly: true, scene: h.query.scene });
    if (h.query.scene) return items.filter(a => a.scene === h.query.scene);
    return items;
  });
  router.post('/api/activities/:id/link', { auth: 'user', signed: true }, async (h) => activityLinks.createActivityLink(h.ctx, h.user, h.params.id, h.body, h.meta));
  router.post('/api/click', { auth: 'user', signed: true }, async (h) => promoters.createClick(h.ctx, h.user, h.body, h.meta));

  /* ---------- 订单 ---------- */
  router.post('/api/orders', { auth: 'user', signed: true, idempotent: true, finRate: 'orderPlacePerMin' }, async (h) => {
    assertNoClientTransaction(h);
    return ordersSvc.placeOrder(h.ctx, h.user, h.body, h.meta);
  });
  router.get('/api/orders', { auth: 'user' }, async (h) => ordersSvc.listUserOrders(h.ctx, h.user));
  router.get('/api/orders/:id', { auth: 'user' }, async (h) => ordersSvc.getUserOrder(h.ctx, h.user, h.params.id));
  router.post('/api/orders/:id/confirm', { auth: 'user', signed: true }, async (h) => {
    assertNoClientTransaction(h);
    return ordersSvc.confirmReceipt(h.ctx, h.user, h.params.id, { verify: h.body.verify === true }, h.meta);
  });
  router.post('/api/orders/:id/verify', { auth: 'user', signed: true }, async (h) => {
    assertNoClientTransaction(h);
    return ordersSvc.confirmReceipt(h.ctx, h.user, h.params.id, { verify: true }, h.meta);
  });
  router.post('/api/orders/:id/refund', { auth: 'user', signed: true, finRate: 'refundPerMin' }, async (h) => {
    assertNoClientTransaction(h);
    const partial = h.body.partialAmount !== undefined ? Math.round(Number(h.body.partialAmount) * 100) : 0;
    return ordersSvc.refundOrder(h.ctx, { orderId: h.params.id, user: h.user, reason: String(h.body.reason || '用户申请退款'), partialAmountCents: partial }, h.meta);
  });

  router.get('/api/vouchers', { auth: 'user' }, async (h) => ordersSvc.listUserVouchers(h.ctx, h.user));
  router.post('/api/user/cancellation', { auth: 'user', signed: true }, async (h) => {
    const reason = String(h.body.reason || '').trim().slice(0, 300) || '用户申请注销账号';
    const ticket = await adminSvc.createTicket(h.ctx, h.user, {
      type: 'account_cancel', title: '账号注销申请',
      content: `用户申请注销账号。原因：${reason}。注销前需结清未完成订单、提现与税务留存义务，平台将在 15 个工作日内核实处理。`
    }, h.meta);
    return { ok: true, ticketId: ticket.id, note: '注销申请已登记，平台将按合规流程核实处理' };
  });

  /* ---------- 四级角色：介绍 / 申请 / 状态 ---------- */
  router.get('/api/roles/intro', { auth: 'user_optional' }, async (h) => rolesSvc.getRoleIntro(h.ctx, h.user));
  router.get('/api/roles/cities', { auth: 'user_optional' }, async (h) => rolesSvc.listCities(h.ctx, h.query));
  router.get('/api/roles/payment-info', { auth: 'user' }, async (h) => rolesSvc.getPaymentInfo(h.ctx));
  router.post('/api/roles/apply', { auth: 'user', signed: true, rate: 'login' }, async (h) => rolesSvc.applyRole(h.ctx, h.user, h.body, h.meta));
  router.get('/api/roles/applications', { auth: 'user' }, async (h) => rolesSvc.listUserApplications(h.ctx, h.user));
  router.post('/api/roles/applications/:id/payment-proof', { auth: 'user', signed: true }, async (h) => rolesSvc.submitPaymentProof(h.ctx, h.user, h.params.id, h.body, h.meta));
  router.post('/api/roles/applications/:id/contact', { auth: 'user', signed: true }, async (h) => rolesSvc.updateApplicationContact(h.ctx, h.user, h.params.id, h.body));
  // 付款凭证上传：图片以 base64 存库，返回可公网访问的地址（供小程序展示与平台审核）
  router.post('/api/roles/upload-voucher', { auth: 'user', signed: true, rate: 'login' }, async (h) => {
    if (!h.user) throw forbidden('请先登录');
    const dataUrl = String(h.body.dataUrl || '');
    const m = /^data:(image\/(?:png|jpe?g|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
    if (!m) throw badRequest('仅支持 jpg/png/webp 图片');
    const buf = Buffer.from(m[2], 'base64');
    if (!buf.length) throw badRequest('图片内容为空');
    if (buf.length > 550 * 1024) throw badRequest('图片过大，请压缩到 550KB 以内');
    const contentType = m[1] === 'image/jpg' ? 'image/jpeg' : m[1];
    const id = newId('upl');
    await h.ctx.store.insert('uploads', id, { userId: h.user.id, scene: 'role_voucher', contentType, size: buf.length, dataBase64: m[2], createdAt: Date.now() });
    const proto = String(h.req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
    const host = String(h.req.headers['x-forwarded-host'] || h.req.headers.host || 'sljh.qining.xin').split(',')[0].trim();
    return { url: `${proto}://${host}/api/uploads/${id}`, size: buf.length };
  });
  router.get('/api/uploads/:id', { auth: 'none' }, async (h) => {
    const doc = await h.ctx.store.get('uploads', String(h.params.id || '')).catch(() => null);
    if (!doc || !doc.dataBase64) throw notFound('文件不存在');
    return { __raw: true, status: 200, contentType: doc.contentType || 'image/jpeg', body: Buffer.from(doc.dataBase64, 'base64'), headers: { 'Cache-Control': 'public, max-age=86400' } };
  });
  router.get('/api/me/role', { auth: 'user' }, async (h) => rolesSvc.getMeRole(h.ctx, h.user));
  router.get('/api/me/region-agent/summary', { auth: 'user' }, async (h) => rolesSvc.getMyRegionAgentSummary(h.ctx, h.user, h.query));
  router.post('/api/me/region-agent/console-password', { auth: 'user', signed: true }, async (h) => rolesSvc.changeMyConsolePassword(h.ctx, h.user, h.body, h.meta));
  router.post('/api/me/employee-notice-ack', { auth: 'user', signed: true }, async (h) => {
    if (!isEmployee(h.user)) return { ok: true, isEmployee: false };
    await h.ctx.store.transaction(tx => tx.update('users', h.user.id, { employeeNoticeAck: true, updatedAt: Date.now() }));
    return { ok: true, isEmployee: true, employeeNoticeAck: true };
  });

  /* ---------- 推客 ---------- */
  router.get('/api/promoter/overview', { auth: 'user' }, async (h) => { assertNotEmployee(h); return promoters.promoterOverview(h.ctx, h.user); });
  router.post('/api/promoter/open', { auth: 'user', signed: true }, async (h) => { assertNotEmployee(h); return promoters.openPromoter(h.ctx, h.user, h.body, h.meta); });
  router.get('/api/promoter/levels', { auth: 'user_optional' }, async (h) => {
    const levels = await getPromoterLevels(h.ctx.store);
    return {
      levels: [1, 2, 3].map(lv => ({ level: lv, ...levels.levels[lv] })),
      note: '不同商品、不同等级返现金额不同，实际以商品页展示与最终结算为准；普通推客无上级 / 三级奖',
      upgradeNote: '按累计有效数据自动升级，只升不降；0 元开通，不按人头计酬'
    };
  });
  router.post('/api/promoter/links', { auth: 'user', signed: true }, async (h) => { assertNotEmployee(h); return promoters.createPromoterLink(h.ctx, h.user, h.body, h.meta); });
  /* ---------- 分账系统（收益分账明细 / 后台配置同步 / 提现打款状态） ---------- */
  router.get('/api/profit-sharing/overview', { auth: 'user' }, async (h) => { assertNotEmployee(h); return profitSharingSvc.userOverview(h.ctx, h.user); });
  router.get('/api/promoter/orders', { auth: 'user' }, async (h) => { assertNotEmployee(h); return ordersSvc.listPromoterShareOrders(h.ctx, h.user); });
  router.get('/api/invites', { auth: 'user' }, async (h) => {
    assertNotEmployee(h);
    const now = Date.now();
    const relations = (await h.ctx.store.findBy('user_relations', 'inviterId', h.user.id)).filter(r => r.status === 'active' && promoters.relationExpiresAtOf(r) > now);
    const items = [];
    for (const r of relations) {
      const u = await h.ctx.store.get('users', r.inviteeId);
      if (!u) continue;
      const valid = (await h.ctx.store.findBy('orders', 'buyerId', u.id)).some(o => isFirstOrderStatus(o.status));
      const boundAt = Number(r.boundAt || r.createdAt) || null;
      items.push({
        inviteeId: u.id, nickname: require('../util').maskNickname(u.nickname), boundAt,
        // 兼容旧版小程序：旧版用 lockedUntil-30天 反推绑定时间；实际邀请窗口为15天，这里按30天回填保证显示正确
        lockedUntil: boundAt ? boundAt + 30 * 86400000 : r.lockedUntil,
        expiresAt: Number(r.expiresAt) || null,
        valid, status: r.status
      });
    }
    const code = encodeURIComponent(h.user.inviteCode || '');
    return {
      inviteCode: h.user.inviteCode,
      invitePath: `/login?inviteCode=${code}`,
      miniPath: `/pages/index/index?inviteCode=${code}`,
      inviteLink: '',
      directInvitees: items.length, validInvitees: items.filter(i => i.valid).length, items,
      note: '邀请关系用于15天内下单归因与等级统计，不产生人头奖励；首次绑定后不可改绑；15天内未使用小程序下单将自动解绑，解绑后可重新绑定；两个账号不可互为下级'
    };
  });
  router.post('/api/invites/bind', { auth: 'user', signed: true }, async (h) => { assertNotEmployee(h); return promoters.bindInvite(h.ctx, h.user, h.body, h.meta); });
  router.post('/api/invites/bind-share', { auth: 'user', signed: true }, async (h) => { assertNotEmployee(h); return promoters.bindByShareClick(h.ctx, h.user, h.body, h.meta); });

  /* ---------- 团长 / 团队 ---------- */
  router.get('/api/leader/apply', { auth: 'user' }, async (h) => {
    assertNotEmployee(h);
    if (!h.user.opened) throw forbidden('请先 0 元开通推客');
    return promoters.leaderApplyProgress(h.ctx, h.user);
  });
  router.post('/api/leader/contact', { auth: 'user', signed: true }, async (h) => { assertNotEmployee(h); return promoters.registerLeaderContact(h.ctx, h.user, h.body, h.meta); });
  router.get('/api/leader/center', { auth: 'user' }, async (h) => { assertNotEmployee(h); return promoters.leaderCenter(h.ctx, h.user); });
  router.post('/api/leader/team/invite', { auth: 'user', signed: true }, async (h) => { assertNotEmployee(h); return promoters.leaderGenerateInvite(h.ctx, h.user, h.meta); });
  router.put('/api/leader/team', { auth: 'user', signed: true }, async (h) => { assertNotEmployee(h); return promoters.updateLeaderTeam(h.ctx, h.user, h.body, h.meta); });
  router.post('/api/teams/invite', { auth: 'user', signed: true }, async (h) => { assertNotEmployee(h); return promoters.memberGenerateInvite(h.ctx, h.user, h.meta); });
  router.get('/api/teams/card/:code', { auth: 'user_optional' }, async (h) => promoters.getTeamCard(h.ctx, h.params.code));
  router.get('/api/teams/current', { auth: 'user' }, async (h) => { assertNotEmployee(h); return promoters.currentTeam(h.ctx, h.user); });
  router.get('/api/teams/overview', { auth: 'user' }, async (h) => { assertNotEmployee(h); return promoters.teamOverview(h.ctx, h.user); });
  router.post('/api/teams/join', { auth: 'user', signed: true }, async (h) => { assertNotEmployee(h); return promoters.joinTeam(h.ctx, h.user, h.body, h.meta); });
  router.post('/api/teams/leave', { auth: 'user', signed: true }, async (h) => { assertNotEmployee(h); return promoters.leaveTeam(h.ctx, h.user, h.meta); });
  router.post('/api/leader/team/members/:userId/remove', { auth: 'user', signed: true }, async (h) => { assertNotEmployee(h); return promoters.leaderRemoveMember(h.ctx, h.user, h.params.userId, h.body, h.meta); });

  /* ---------- 金豆 / 现金 / 提现 ---------- */
  router.get('/api/beans/account', { auth: 'user' }, async (h) => { assertNotEmployee(h); return finance.getBeanAccount(h.ctx, h.user); });
  router.get('/api/beans/flows', { auth: 'user' }, async (h) => { assertNotEmployee(h); return finance.listBeanFlows(h.ctx, h.user, h.query); });
  router.post('/api/beans/exchange', { auth: 'user', signed: true, finRate: 'exchangePerMin' }, async (h) => { assertNotEmployee(h); return finance.exchangeBeans(h.ctx, h.user, h.body, h.meta); });
  router.get('/api/cash/account', { auth: 'user' }, async (h) => {
    assertNotEmployee(h);
    return finance.listCashAccount(h.ctx, h.user);
  });
  router.get('/api/withdraw/rules', { auth: 'user' }, async (h) => {
    const rules = await getWithdrawRules(h.ctx.store);
    return {
      minAmountYuan: yuan(rules.minAmountCents), maxAmountYuan: yuan(rules.maxAmountCents),
      dailyMaxAmountYuan: yuan(rules.dailyMaxAmountCents || 0),
      dailyMaxCount: rules.dailyMaxCount, dailyAutoApproveThresholdYuan: yuan(rules.dailyAutoApproveThresholdCents),
      largeAmountReviewThresholdYuan: yuan(rules.dailyAutoApproveThresholdCents),
      feeRateBps: rules.feeRateBps, payoutMethod: rules.payoutMethod,
      note: '需完成实名认证并同意税务授权；税前金额冻结，按累计预扣法预扣个税，实际到账以打款与申报为准'
    };
  });
  router.get('/api/withdraw/preview', { auth: 'user' }, async (h) => {
    const amountYuan = Number(h.query.amount);
    if (!Number.isFinite(amountYuan) || amountYuan <= 0) throw badRequest('金额不合法');
    return withdrawSvc.withdrawPreview(h.ctx, h.user, Math.round(amountYuan * 100));
  });
  // 提现前需绑定微信账户成为分账接收者：查询状态 / 主动绑定
  router.get('/api/withdraw/receiver', { auth: 'user' }, async (h) => profitSharingSvc.getReceiverStatus(h.ctx, h.user));
  router.post('/api/withdraw/receiver/bind', { auth: 'user', signed: true, finRate: 'withdrawPerMin' }, async (h) => {
    assertNotEmployee(h);
    return profitSharingSvc.bindReceiverForWithdraw(h.ctx, h.user, h.meta);
  });
  router.get('/api/withdraws', { auth: 'user' }, async (h) => { assertNotEmployee(h); return withdrawSvc.listUserWithdraws(h.ctx, h.user); });
  router.post('/api/withdraws', { auth: 'user', signed: true, finRate: 'withdrawPerMin' }, async (h) => { assertNotEmployee(h); return withdrawSvc.createWithdraw(h.ctx, h.user, h.body, h.meta); });
  router.post('/api/withdraws/:id/cancel', { auth: 'user', signed: true }, async (h) => withdrawSvc.cancelWithdraw(h.ctx, h.user, h.params.id, h.body, h.meta));

  /* ---------- 工单 / 通知 ---------- */
  router.get('/api/tickets', { auth: 'user' }, async (h) => adminSvc.listUserTickets(h.ctx, h.user));
  router.post('/api/tickets', { auth: 'user', signed: true }, async (h) => adminSvc.createTicket(h.ctx, h.user, h.body, h.meta));
  router.get('/api/tickets/:id', { auth: 'user' }, async (h) => adminSvc.getTicket(h.ctx, h.params.id, h.user));
  router.post('/api/tickets/:id/reply', { auth: 'user', signed: true }, async (h) => adminSvc.replyTicket(h.ctx, { type: 'user', id: h.user.id, name: h.user.nickname, role: 'user' }, h.params.id, h.body, h.meta));
  router.get('/api/notifications', { auth: 'user' }, async (h) => {
    const list = await h.ctx.store.findBy('notifications', 'userId', h.user.id);
    list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return list.slice(0, 50);
  });
  router.get('/api/notifications/unread-count', { auth: 'user' }, async (h) => {
    const list = await h.ctx.store.findBy('notifications', 'userId', h.user.id);
    return { count: list.filter(n => !n.read).length };
  });
  router.post('/api/notifications/read-all', { auth: 'user', signed: true }, async (h) => {
    const list = (await h.ctx.store.findBy('notifications', 'userId', h.user.id)).filter(n => !n.read);
    for (const n of list) await h.ctx.store.update('notifications', n.id, { read: true });
    return { ok: true, count: list.length };
  });
}

module.exports = { registerUserRoutes, SCENES };
