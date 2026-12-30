const catalog = require('../../utils/catalog');
const API = require('../../utils/api');
const share = require('../../utils/share');
const pageCache = require('../../utils/pageCache');
const reco = require('../../utils/reco');
const prefs = require('../../utils/prefs');
const config = require('../../config');
const rebateRules = require('../../utils/rebateRules');

function money(n) {
  const v = Number(n) || 0;
  return v.toFixed(v % 1 === 0 ? 0 : 1);
}
function compactCount(v) {
  const n = Number(String(v || '').replace(/,/g, ''));
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n >= 10000) return (Math.round(n / 1000) / 10).toFixed(1).replace(/\.0$/, '') + '万+';
  return String(Math.round(n));
}
function fmtDate(ms) {
  const n = Number(ms) || 0;
  if (!n) return '';
  const d = new Date(n);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`;
}

Page({
  data: {
    loading: true,
    error: '',
    id: '',
    p: null,
    priceText: '',
    origPriceText: '',
    selectedPlatform: '',
    compares: [],
    showCompare: false,
    actionType: '',
    capText: '',
    primaryLabel: '',
    sceneNote: '',
    purchaseNotice: '',
    kvRows: [],
    couponClaimable: false,
    selfBeans: 0,
    selfBeansYuan: '',
    shareBeans: 0,
    shareBeansYuan: '',
    hideReward: false,
    noRebateNote: '',
    shareOpened: false,
    placing: false,
    linkPanel: null,
    recoSeed: 0
  },
  onLoad(query) {
    share.init(this, query);
    this._query = query || {};
    this._id = String((query && query.id) || '');
    this._requestedPlatform = String((query && query.platform) || '');
    this._ct = String((query && query.ct) || '');
    this.setData({ recoSeed: Math.floor(Math.random() * 997) + 1 });
    // 先用上次商品详情快照秒开：延后恢复，避免 onLoad 同步读存储 + setData 阻塞跳转转场
    this._snapTimer = setTimeout(() => {
      this._snapTimer = null;
      if (this._unloaded) return;
      try {
        const cached = pageCache.get('product:' + this._id);
        if (cached && cached.p) {
          this._hasView = true;
          this._p = cached.p;
          this.setData(Object.assign({}, cached.data, { loading: false, error: '', placing: false, linkPanel: null, id: this._id }));
          wx.setNavigationBarTitle({ title: cached.p.title || '商品详情' });
          this.prefetchDirectLink(cached.p);
        }
      } catch (e) { /* 快照异常不影响正常加载 */ }
    }, 30);
  },
  onReady() {
    // 等首帧渲染/转场完成后再请求商品详情，避免网络快速返回时的大 setData 与跳转动画抢主线程
    if (this._loadStarted || this._unloaded) return;
    this._loadStarted = true;
    this.loadProduct();
  },
  onUnload() {
    this._unloaded = true;
    if (this._snapTimer) { clearTimeout(this._snapTimer); this._snapTimer = null; }
  },
  onReachBottom() {
    const c = this.selectComponent('#ecReco');
    if (c && c.loadMore) c.loadMore();
  },
  onShow() {
    const openedNow = !!(API.user && API.user.opened);
    if (!this._shown) { this._shown = true; this._openedSeen = openedNow; return; }
    // 从推客中心开通后返回详情页：刷新登录态变化后的金豆预估与分享能力
    if (this._p && openedNow !== this._openedSeen) {
      this._openedSeen = openedNow;
      this.loadProduct();
    }
  },
  async loadProduct() {
    if (!this._hasView) this.setData({ loading: true, error: '' });
    // 从推客分享链接进入：立即自动绑定上下级（15 天内有下单会自动续期，超期自动解绑）
    if (this._ct && !this._shareBound) {
      this._shareBound = true;
      API.bindByShare(this._ct, 'share_product').then((r) => { if (r && r.ok === false) this._shareBound = false; }).catch(() => { this._shareBound = false; });
    }
    await catalog.load(false);
    let p = catalog.getProduct(this._id);
    // 详情以服务端最新视图为准：登录态 / 开通推客状态变化后，金豆自购与分享预估随之更新
    try {
      const view = await API.product(this._id);
      const fresh = catalog.normalizeProduct(view);
      if (fresh) p = fresh;
    } catch (e) { /* 网络异常时保留本地缓存兜底 */ }
    if (!p) {
      this.setData({ loading: false, error: '商品不存在或已下架' });
      return;
    }
    if (p.scene === 'travel') {
      wx.redirectTo({ url: '/pages/scene/scene?key=travel' });
      return;
    }
    this._p = p;
    // 尽早预取购买入口（在读取领券缓存之前开始），点击底部按钮可直接跳转小程序
    this.prefetchDirectLink(p);
    // 记录用户点击行为，用于首页“猜你喜欢”排序（点过的商品 / 同类商品优先）
    reco.trackClick(p);
    // 本地偏好：只在本页首次打开时记录一次浏览，供下次推荐优先展示同口味/相似口味（如火锅→麻辣烫）
    if (!this._prefViewed) {
      this._prefViewed = true;
      prefs.trackView(p);
    }
    // 读取已领取的优惠券（服务端 + 本地缓存），已领取的显示「去使用」，避免重复领取
    await this.loadClaimedCoupons(p);
    // 合规：仅展示商品自身平台，不做跨平台选择 / 比较
    this.applySelected(p, p.platform);
    this._openedSeen = !!(API.user && API.user.opened);
    this.setData({ loading: false });
    this._hasView = true;
    try {
      pageCache.set('product:' + this._id, {
        p,
        data: Object.assign({}, this.data, { loading: false, placing: false, linkPanel: null })
      });
    } catch (e) { /* 忽略快照异常 */ }
    wx.setNavigationBarTitle({ title: p.title || '商品详情' });
  },
  claimedCacheKey(productId) {
    return 'cps_claimed_coupons_v1_' + String(productId || '');
  },
  async loadClaimedCoupons(p) {
    const keys = new Set();
    if (!p || !p.id) { this._claimedKeys = keys; return keys; }
    try {
      const cached = wx.getStorageSync(this.claimedCacheKey(p.id));
      (Array.isArray(cached) ? cached : []).forEach(k => { if (k) keys.add(String(k)); });
    } catch (e) { /* 忽略本地缓存异常 */ }
    try {
      const r = await API.claims({ productId: p.id, kind: 'coupon', limit: 50 });
      ((r && r.items) || []).forEach(c => { if (c && c.couponKey) keys.add(String(c.couponKey)); });
    } catch (e) { /* 未登录或网络异常时使用本地缓存兜底 */ }
    this._claimedKeys = keys;
    return keys;
  },
  prefetchDirectLink(p) {
    if (!p || !p.id || p.purchaseAvailable === false) return;
    const platform = p.platform || '';
    const key = p.id + '|' + platform;
    if (this._linkPrefetch && this._linkPrefetch.key === key && Date.now() - this._linkPrefetch.at < 120000) return;
    if (this._linkPrefetching === key) return;
    this._linkPrefetching = key;
    const payload = {};
    if (p.scene === 'waimai' || p.scene === 'ec') payload.platform = platform;
    if (this._ct) payload.clickToken = this._ct;
    const promise = Promise.resolve()
      .then(() => API.ensureLogin())
      .then(() => API.productLink(p.id, payload))
      .then((link) => {
        if (link) this._linkPrefetch = { key, platform, at: Date.now(), link };
        return link || null;
      });
    this._linkPrefetchPromise = promise;
    promise.catch(() => null).then(() => {
      if (this._linkPrefetching === key) this._linkPrefetching = '';
      if (this._linkPrefetchPromise === promise) this._linkPrefetchPromise = null;
    });
  },
  /** 预取入口可用时直接跳小程序（同步调用，无需确认弹层） */
  openCachedDirectLink(platform) {
    const cached = this._linkPrefetch;
    if (!cached || cached.platform !== platform || !cached.link || Date.now() - cached.at > 120000) return false;
    const link = cached.link;
    const mini = link.miniProgram || (link.targetAppId ? { appId: link.targetAppId, path: link.miniPath || '' } : null);
    const appId = String((mini && mini.appId) || '');
    const miniPath = String((mini && mini.path) || '').replace(/^\/+/, '');
    if (mini && config.isAllowedTargetAppId(appId) && config.isSafeMiniPath(miniPath)) {
      this.openMiniProgram(mini, platform, link, false);
      return true;
    }
    return false;
  },
  async tryJumpForCoupon(productId, platform) {
    const p = this._p;
    if (!p || !productId) return false;
    let link = null;
    const cached = this._linkPrefetch;
    if (cached && cached.platform === platform && cached.link && Date.now() - cached.at < 120000) link = cached.link;
    if (!link) {
      this.setData({ placing: true });
      try {
        const payload = {};
        if (p.scene === 'waimai' || p.scene === 'ec') payload.platform = platform;
        if (this._ct) payload.clickToken = this._ct;
        link = await API.productLink(productId, payload);
        if (link) this._linkPrefetch = { key: p.id + '|' + (p.platform || ''), platform, at: Date.now(), link };
      } catch (e) { link = null; }
      this.setData({ placing: false });
    }
    if (!link) return false;
    const mini = link.miniProgram || (link.targetAppId ? { appId: link.targetAppId, path: link.miniPath || '' } : null);
    const appId = String((mini && mini.appId) || '');
    const miniPath = String((mini && mini.path) || '').replace(/^\/+/, '');
    if (mini && config.isAllowedTargetAppId(appId) && config.isSafeMiniPath(miniPath)) {
      // 直接跳转小程序下单；若异步回调失去点击手势，openMiniProgram 内会兜底一次确认
      this.openMiniProgram(mini, platform, link, false);
      return true;
    }
    const code = String(link.copyCode || link.copyText || link.exclusiveCode || '').trim();
    const linkUrl = String(link.fallbackUrl || link.h5 || link.url || link.entryUrl || '').trim();
    if (code || /^https?:\/\//i.test(linkUrl)) {
      this.handleLink(link);
      return true;
    }
    return false;
  },
  persistClaimedCoupon(productId, key) {
    if (!key) return;
    if (!this._claimedKeys) this._claimedKeys = new Set();
    this._claimedKeys.add(String(key));
    try {
      const storeKey = this.claimedCacheKey(productId);
      const prev = wx.getStorageSync(storeKey);
      const arr = Array.isArray(prev) ? prev.slice() : [];
      if (arr.indexOf(String(key)) < 0) arr.push(String(key));
      wx.setStorageSync(storeKey, arr.slice(-50));
    } catch (e) { /* 忽略本地缓存异常 */ }
  },
  previewImage(e) {
    const p = this._p || this.data.p;
    if (!p) return;
    const urls = (Array.isArray(p.images) && p.images.length ? p.images : (p.imageUrl ? [p.imageUrl] : [])).filter(Boolean);
    if (!urls.length) return;
    const ds = (e && e.currentTarget && e.currentTarget.dataset) || {};
    const cur = String(ds.src || p.imageUrl || urls[0]);
    wx.previewImage({ current: urls.indexOf(cur) >= 0 ? cur : urls[0], urls });
  },
  applySelected(p, platform) {
    const action = catalog.actionInfo(p, platform);
    const purchaseNotice = p.purchaseAvailable === false
      ? (p.purchaseNotice || '商品购买链接暂时无法生成，请稍后再试')
      : '';
    const effectivePrice = p.price;
    const effectiveOrig = p.origPrice;
    const compares = [];
    const kvRows = [
      { k: '下单平台', v: platform + '（支付与售后由商家平台提供）' },
      { k: '优惠方式', v: '官方优惠券 / 活动价自动抵扣' },
      { k: '价格说明', v: '本页展示为平台推广参考价；平台 App 内的会员红包、神券、支付立减或到店优惠可能让实付更低，最终以跳转后的下单页为准' }
    ];
    if (purchaseNotice) kvRows.push({ k: '购买说明', v: purchaseNotice });
    const distanceText = p.distanceText || (p.distanceKm != null && Number.isFinite(Number(p.distanceKm))
      ? (Number(p.distanceKm) < 1 ? Math.max(1, Math.round(Number(p.distanceKm) * 1000)) + 'm' : Number(p.distanceKm).toFixed(1) + 'km')
      : '');
    const locBits = [p.storeName || p.hotelName, p.city, distanceText ? '距你定位约 ' + distanceText : ''].filter(Boolean);
    if (p.scene !== 'groupbuy' && p.scene !== 'ec' && p.scene !== 'software' && p.scene !== 'ride' && p.scene !== 'express' && (p.storeName || distanceText)) {
      kvRows.push({ k: p.scene === 'hotel' ? '酒店位置' : (p.scene === 'ticket' ? '景点位置' : '门店与距离'), v: locBits.join(' · ') || '以下单页为准' });
    }
    if (p.scene === 'hotel') {
      kvRows.push({ k: '酒店', v: p.hotelName || p.title });
      kvRows.push({ k: '房型', v: p.roomName || '—' });
      kvRows.push({ k: '含早 / 取消政策', v: p.roomSpec || p.spec || '以下单页为准' });
      kvRows.push({ k: '入住 / 离店日期', v: '在下单确认页选择（本页不预选日期）' });
    }
    if (p.scene === 'ticket') {
      kvRows.push({ k: '景点 / 票种', v: p.title + (p.spec ? '（' + p.spec + '）' : '') });
      kvRows.push({ k: '入园日期 / 实名', v: '在下单确认页填写' });
    }
    if (p.scene === 'instant') kvRows.push({ k: '配送地址 / 时效', v: '在下单确认页填写' });
    if (p.scene === 'movie') kvRows.push({ k: '影片 / 影院 / 场次', v: '仅提供通兑券或套餐，购券后按页面指引兑换，不支持选座' });
    if (p.scene === 'waimai') {
      if (p.pkgSpec || p.spec) kvRows.push({ k: '套餐内容', v: p.pkgSpec || p.spec });
      const dbits = [];
      if (p.deliveryDuration) dbits.push('约' + p.deliveryDuration + '分钟送达');
      if (p.deliveryFeeCents) dbits.push('配送费¥' + (p.deliveryFeeCents / 100).toFixed(1));
      if (p.minOrderCents) dbits.push('起送¥' + (p.minOrderCents / 100).toFixed(0));
      if (dbits.length) kvRows.push({ k: '配送信息', v: dbits.join(' · ') });
      kvRows.push({ k: '展示规则', v: '仅展示当前平台外卖套餐，不同平台分开展示，不做跨平台比较' });
      kvRows.push({ k: '下单说明', v: '下单后订单状态会自动同步到「订单」，如有售后请在商家订单页申请' });
    }
    if (p.scene === 'groupbuy') {
      kvRows.push({ k: '套餐名称', v: p.title });
      kvRows.push({ k: '品牌', v: p.brand || '—' });
      if (p.storeName) kvRows.push({ k: '适用门店', v: p.storeName });
      if (p.distanceText) kvRows.push({ k: '距你定位', v: '约 ' + p.distanceText + (p.city ? ' · ' + p.city : '') + '（详细地址以美团门店页为准）' });
      if (Number(p.availablePoiNum) > 0) kvRows.push({ k: '门店覆盖', v: Number(p.availablePoiNum) + ' 家门店可用' + (Number(p.availablePoiCityNum) > 0 ? ' · 覆盖 ' + Number(p.availablePoiCityNum) + ' 个城市' : '') });
      kvRows.push({ k: '有效期', v: p.validity || '以下单页为准' });
      if (p.spec) kvRows.push({ k: '套餐内容', v: p.spec });
      if (p.rating) kvRows.push({ k: platform + '评分', v: p.rating });
      kvRows.push({ k: '套餐明细', v: '具体菜品 / 服务明细以' + platform + '商品页展示为准' });
      kvRows.push({ k: '下单 / 核销平台', v: platform + '（到店出示券码核销）' });
    }
    if (p.scene === 'ride') {
      kvRows.push({ k: '下单 / 使用平台', v: platform + '（券包在商家平台使用）' });
      kvRows.push({ k: '目的地 / 油站', v: '在使用时填写，本页仅提供券包' });
    }
    if (p.scene === 'express') kvRows.push({ k: '寄件地址 / 重量', v: '在使用时填写，本页仅提供券包' });
    if (p.scene === 'software') kvRows.push({ k: '账号 / 兑换', v: '以商品页为准' });
    if (p.scene === 'ec') kvRows.push({ k: '选品与跳转', v: '按平台分开展示，当前仅展示所选平台商品，不做跨平台比较；支付与售后由商家平台提供' });
    const isCopyAction = action.type === 'copy_code';
    const isDouyinPlatform = /抖音/.test(String(platform || ''));
    const copyLabelText = isDouyinPlatform ? '复制抖音口令去抖音' : ('复制淘口令去' + (platform || '淘宝'));
    let primaryLabel = isCopyAction ? copyLabelText : (action.type === 'direct' ? (p.groupbuy ? '领券去使用' : '去' + (platform || '商家') + '下单') : '领取优惠券下单');
    if (p.scene === 'groupbuy') primaryLabel = isCopyAction ? copyLabelText : '去' + platform + '下单';
    if (p.scene === 'ride') primaryLabel = '去' + platform + '领券';
    if (p.scene === 'waimai') primaryLabel = '去' + catalog.waimaiShortName(platform) + '下单';
    if (p.scene === 'hotel') primaryLabel = '领券去' + platform + '预订';
    if (p.scene === 'ticket') primaryLabel = '领券去' + platform + '购票';
    if (p.scene === 'instant') primaryLabel = '去' + platform + '下单';
    if (p.scene === 'movie') primaryLabel = '去' + platform + '购券';
    if (p.scene === 'ec') primaryLabel = isCopyAction ? copyLabelText : '去' + (platform || '平台') + '购买';
    if (p.scene === 'ec' && p.linkCapability === 'taobao_link') primaryLabel = '打开淘宝商品页';
    if (purchaseNotice) primaryLabel = '暂不可购买';
    const rawImages = Array.isArray(p.images) && p.images.length ? p.images : (p.imageUrl ? [p.imageUrl] : []);
    const coupons = (Array.isArray(p.couponList) ? p.couponList : []).map((c) => {
      const rawLink = String((c && c.link) || '').trim();
      const link = /^https:\/\//i.test(rawLink) ? rawLink : '';
      return {
        discountText: money((Number(c.discountCents) || 0) / 100),
        quotaText: Number(c.quotaCents) > 0 ? money(Number(c.quotaCents) / 100) : '',
        endText: fmtDate(c.useEndTime || c.getEndTime),
        best: !!c.isBest,
        link,
        claimable: !!link,
        claimed: !!link && !!(this._claimedKeys && this._claimedKeys.has(link))
      };
    }).filter((c) => Number(c.discountText) > 0);
    const shop = p.shop && typeof p.shop === 'object' ? p.shop : null;
    const shopRows = [];
    if (shop) {
      if (shop.evaluateScore) shopRows.push({ k: '商品评价', v: shop.evaluateScore + ' 分' });
      if (shop.afterServiceScore) shopRows.push({ k: '售后服务', v: shop.afterServiceScore + ' 分' });
      if (shop.logisticsScore) shopRows.push({ k: '物流履约', v: shop.logisticsScore + ' 分' });
      if (shop.level) shopRows.push({ k: '店铺等级', v: '★ ' + shop.level });
      if (shop.scoreRankRate) shopRows.push({ k: '综合好评率', v: shop.scoreRankRate + '%' });
    }
    const purchaseText = Number(p.purchasePriceCents) > 0
      ? ('买1件到手价 ¥' + money(Number(p.purchasePriceCents) / 100) + (Number(p.thresholdPriceCents) > 0 ? '（满 ¥' + money(Number(p.thresholdPriceCents) / 100) + ' 可用）' : ''))
      : '';
    const couponClaimable = coupons.some(c => c.claimable);
    const excl = rebateRules.detectRebateExclusion({ scene: p.scene || '', title: p.title || '', platform: p.platform || '' });
    const hideReward = p.hideCommission === true || API.isEmployee() || excl.excluded;
    const noRebateNote = excl.excluded ? (excl.label + '，本商品仅提供优惠信息，具体以下单页为准。') : '';
    const selfBeans = hideReward ? 0 : catalog.beansNum(p.estimateBeans);
    const selfBeansYuan = selfBeans > 0 ? (selfBeans / 100).toFixed(2) : '';
    const finalPriceText = selfBeans > 0 ? Math.max(0, Number(effectivePrice) - selfBeans / 100).toFixed(2) : '';
    const shareOpened = hideReward ? false : (p.shareOpened === true);
    const shareBeans = hideReward ? 0 : (shareOpened ? catalog.beansNum(p.shareEstimateBeans) : catalog.beansNum(p.sharePreviewBeans));
    const shareBeansYuan = shareBeans > 0 ? (shareBeans / 100).toFixed(2) : '';
    this.setData({
      id: p.id,
      p: {
        id: p.id, scene: p.scene, platform: p.platform, linkCapability: p.linkCapability || '', title: p.title, spec: p.spec,
        emoji: p.emoji, bg: p.bg, imageUrl: p.imageUrl || '', rating: p.rating || '',
        images: rawImages,
        categoryPath: Array.isArray(p.categoryPath) ? p.categoryPath : [],
        categoryPathText: (Array.isArray(p.categoryPath) ? p.categoryPath : []).join(' > '),
        shopName: p.shopName || (shop && shop.name) || '',
        shop, shopRows,
        comments: Number(p.comments) || 0,
        commentsText: p.comments ? compactCount(p.comments) : '',
        goodRate: Number(p.goodRate) || 0,
        couponList: coupons,
        couponAmountText: Number(p.coupon) > 0 ? money(p.coupon) : '',
        promotionLabels: Array.isArray(p.promotionLabels) ? p.promotionLabels : [],
        purchaseText,
        soldText: compactCount(p.sold),
        validity: p.validity || '', pkgSpec: p.pkgSpec || '',
        availablePoiNum: Number(p.availablePoiNum) || 0, availablePoiCityNum: Number(p.availablePoiCityNum) || 0,
        tags: (p.tags || []).filter(t => t && t !== '直连同步'), brand: p.brand || '',
        sold: p.sold || '', storeName: p.storeName || '', city: p.city || '',
        hotelName: p.hotelName || '', roomName: p.roomName || '', roomSpec: p.roomSpec || '',
        distanceText: p.distanceText || '', deliveryDuration: p.deliveryDuration || 0,
        deliveryFeeCents: p.deliveryFeeCents || 0, minOrderCents: p.minOrderCents || 0
      },
      priceText: money(effectivePrice),
      origPriceText: money(effectiveOrig),
      finalPriceText,
      couponClaimable,
      selfBeans,
      selfBeansYuan,
      shareBeans,
      shareBeansYuan,
      shareOpened,
      hideReward,
      noRebateNote,
      selectedPlatform: platform,
      compares,
      showCompare: false,
      actionType: action.type,
      capText: '优惠与价格以下单页为准',
      primaryLabel,
      sceneNote: catalog.SCENE_NOTES[p.scene] || '',
      purchaseNotice,
      kvRows
    });
  },
  async claimCoupon(e) {
    const ds = (e && e.currentTarget && e.currentTarget.dataset) || {};
    const idx = Number(ds.idx);
    const list = (this.data.p && this.data.p.couponList) || [];
    const cp = list[idx];
    if (!cp) return;
    const productId = this.data.p && this.data.p.id;
    const platform = this.data.selectedPlatform || (this.data.p && this.data.p.platform) || '平台';
    const after = '领取后回到本页点底部「去' + platform + '下单」，或到「我的 → 我的领券」点「去使用」' + (this.data.hideReward ? '即可享受优惠。' : '，即可在优惠基础上再返金豆。');
    if (!cp.link) {
      wx.showModal({
        title: '领券提示',
        content: '请点击底部按钮前往' + platform + '下单页领取并使用该优惠券；' + after,
        showCancel: false,
        confirmText: '知道了'
      });
      return;
    }
    // 已领取：不再重复发券，直接跳转下单（预取入口就绪时同步跳小程序，不再弹确认框）
    if (cp.claimed) {
      this.doAction();
      return;
    }
    // 预取入口已就绪：领取记录后台写入，同时同步跳转目标小程序，避免等待与二次点击
    if (this.openCachedDirectLink(platform)) {
      API.claimCoupon(productId, { link: cp.link }).catch(() => null);
      this.persistClaimedCoupon(productId, cp.link);
      const nextListFast = list.map((c, i) => (i === idx ? Object.assign({}, c, { claimed: true }) : c));
      this.setData({ p: Object.assign({}, this.data.p, { couponList: nextListFast }) });
      return;
    }
    // 记录到「我的领券」：服务端按用户+商品+券幂等，重复点击不会重复入账
    let claimRes = null;
    try {
      claimRes = await API.claimCoupon(productId, { link: cp.link });
    } catch (err) { /* 网络或登录异常不阻塞领券链接复制，本地仍做已领标记 */ }
    const alreadyClaimed = !!(claimRes && claimRes.already);
    this.persistClaimedCoupon(productId, cp.link);
    const nextList = list.map((c, i) => (i === idx ? Object.assign({}, c, { claimed: true }) : c));
    this.setData({ p: Object.assign({}, this.data.p, { couponList: nextList }) });
    // 服务端判定已领取（换设备 / 清缓存 / 并发点击）：不再重复发券，直接引导使用
    if (alreadyClaimed) {
      this.doAction();
      return;
    }
    // 能转跳优先转跳（平台小程序），没有小程序能力的改为页面内直接展示可点击链接
    const jumped = await this.tryJumpForCoupon(productId, platform);
    if (jumped) return;
    const note = cp.discountText ? ('「¥' + cp.discountText + '」优惠券') : '优惠券';
    const opened = this.presentLink(cp.link, {
      title: '领取优惠券',
      platform,
      autoOpen: true,
      note: '点击「打开链接」即可在微信内打开领券页，领取' + note + '后回到本页或「我的领券 → 去使用」下单' + (this.data.hideReward ? '即可享受优惠。' : '，即可在优惠基础上再返金豆。')
    });
    if (!opened) {
      wx.showModal({
        title: '领券提示',
        content: '请直接前往' + platform + '领取该优惠券；' + after,
        showCancel: false,
        confirmText: '知道了'
      });
    }
  },
  goPromoter() {
    // 未开通时带 open=1 直达开通确认；已开通进入推客中心
    const url = '/pages/promoter/promoter' + (this.data.shareOpened ? '' : '?open=1');
    wx.navigateTo({ url, fail: () => wx.redirectTo({ url, fail: () => wx.reLaunch({ url }) }) });
  },
  backToEc() {
    // 优先返回上一页，保留电商列表的所选平台 / 分类 / 滚动状态
    wx.navigateBack({ delta: 1, fail: () => { wx.redirectTo({ url: '/pages/scene/scene?key=ec' }); } });
  },
  // 页面内直接展示可点击链接：点击「打开链接」用微信内置网页容器打开，无需用户自己打开手机浏览器
  presentLink(url, opts) {
    const raw = String(url || '').trim();
    if (!/^https?:\/\//i.test(raw)) return false;
    const platform = (opts && opts.platform) || this.data.selectedPlatform || '精选优惠';
    const title = (opts && opts.title) || ('前往' + platform + '页面');
    const note = (opts && opts.note) || ('点击「打开链接」即可在微信内打开' + platform + '页面；下单后订单会自动同步到本平台「订单」。');
    this.setData({ linkPanel: { url: raw, title, platform, note } });
    if (opts && opts.autoOpen) this.openLinkPanel();
    return true;
  },
  openLinkPanel() {
    const lp = this.data.linkPanel;
    if (!lp || !/^https?:\/\//i.test(String(lp.url || ''))) return;
    wx.navigateTo({
      url: '/pages/webview/webview?url=' + encodeURIComponent(lp.url) + '&title=' + encodeURIComponent(lp.title || '活动页')
    });
  },
  copyLinkPanel() {
    const lp = this.data.linkPanel;
    if (!lp || !lp.url) return;
    wx.setClipboardData({
      data: lp.url,
      success: () => wx.showToast({ title: '链接已复制', icon: 'none' })
    });
  },
  async doAction() {
    if (this.data.placing) return;
    const p = this._p;
    if (!p) return;
    // 平台暂不可转链（如淘宝转链维护中）：不发起下单请求，明确告知用户
    if (p.purchaseAvailable === false) {
      wx.showModal({
        title: '暂不可购买',
        content: (p.purchaseNotice || '商品购买链接暂时无法生成，请稍后再试'),
        showCancel: false,
        confirmText: '知道了'
      });
      return;
    }
    const platform = this.data.selectedPlatform;
    const prefetchKey = p.id + '|' + (p.platform || '');
    // 预取已完成：在用户点击事件内同步跳转目标小程序（不再弹确认框/二次点击）
    const cached = this._linkPrefetch;
    if (cached && cached.key === prefetchKey && cached.platform === platform && cached.link && Date.now() - cached.at < 120000) {
      prefs.trackJump(p);
      this.handleLink(cached.link);
      return;
    }
    this.setData({ placing: true });
    try {
      await API.ensureLogin();
      let link = null;
      if (this._linkPrefetching === prefetchKey && this._linkPrefetchPromise) {
        link = await this._linkPrefetchPromise.catch(() => null);
      }
      if (!link) {
        const payload = {};
        if (p.scene === 'waimai' || p.scene === 'ec') payload.platform = platform;
        if (this._ct) payload.clickToken = this._ct;
        // 所有商品（含本地示例商品）统一走服务端转链并记录归因，前端不再本地伪造口令 / 绕过归因
        link = await API.productLink(p.id, payload);
        if (link) this._linkPrefetch = { key: prefetchKey, platform, at: Date.now(), link };
      }
      // 点击转跳/去下单权重更高：记录到本地偏好（下次推荐优先同类及相似口味）
      prefs.trackJump(p);
      this.handleLink(link || {});
    } catch (e) {
      if (e && e.status === 403) {
        wx.showModal({ title: '暂不可下单', content: e.message || '账号存在风控限制', showCancel: false, confirmText: '知道了' });
      } else if (e && e.status === 401) {
        wx.showModal({ title: '登录状态已失效', content: '已尝试自动重新登录，请稍后再点一次重试。', showCancel: false, confirmText: '知道了' });
      } else {
        wx.showModal({ title: '操作未完成', content: (e && e.message) || '网络异常，请稍后重试', showCancel: false, confirmText: '知道了' });
      }
    } finally {
      this.setData({ placing: false });
    }
  },
  copyThenPrompt(text, opts) {
    const data = String(text || '').trim();
    const platform = (opts && opts.platform) || this.data.selectedPlatform || '精选优惠';
    if (!data) {
      wx.showModal({
        title: (opts && opts.emptyTitle) || '暂无法前往',
        content: (opts && opts.emptyContent) || ('请打开' + platform + ' App 选择对应商品下单。'),
        showCancel: false,
        confirmText: '知道了'
      });
      return;
    }
    wx.setClipboardData({
      data,
      success: () => {
        wx.showModal({
          title: (opts && opts.title) || '已复制',
          content: (opts && opts.content) || ('请打开' + platform + ' App 粘贴打开并下单；下单后订单会自动同步到本平台「订单」。'),
          showCancel: false,
          confirmText: '知道了'
        });
      },
      fail: () => {
        wx.showModal({
          title: '复制失败',
          content: '请稍后重试，或直接打开' + platform + ' App 选择对应商品下单。',
          showCancel: false,
          confirmText: '知道了'
        });
      }
    });
  },
  openMiniProgram(mini, platform, link, retried) {
    const appId = String((mini && mini.appId) || '');
    const rawPath = String((mini && mini.path) || '').trim();
    const path = rawPath.replace(/^\/+/, '');
    const validPath = config.isSafeMiniPath(path);
    // 仅允许白名单内的目标小程序，防止任意 AppID 跳转
    const allowed = config.isAllowedTargetAppId(appId) && validPath;
    if (!allowed) {
      this.fallbackAfterJumpFail(link, platform);
      return;
    }
    const opts = {
      appId,
      extraData: { clickToken: String((link && link.clickToken) || this._ct || '') },
      envVersion: 'release',
      fail: (err) => {
        const msg = (err && err.errMsg) || '';
        // 部分环境异步调用会失去点击手势，用系统确认弹层承接一次真实点击后再跳转
        if (!retried && /TAP gesture/i.test(msg)) {
          wx.showModal({
            title: '前往' + platform + '下单',
            content: '点击“去打开”直接跳转到' + platform + '完成下单。',
            confirmText: '去打开',
            success: (res) => { if (res.confirm) this.openMiniProgram(mini, platform, link, true); }
          });
          return;
        }
        this.fallbackAfterJumpFail(link, platform);
      }
    };
    if (path) opts.path = path;
    wx.navigateToMiniProgram(opts);
  },
  fallbackAfterJumpFail(link, platform) {
    const rawCode = String((link && (link.copyCode || link.copyText || link.exclusiveCode)) || '').trim();
    if (rawCode) {
      this.copyThenPrompt(rawCode, {
        platform,
        title: '未能跳转，已复制口令',
        content: '请打开' + platform + ' App 粘贴口令完成下单；下单后订单会自动同步到本平台「订单」。'
      });
      return;
    }
    const url = String((link && (link.fallbackUrl || link.h5 || link.url)) || '').trim();
    if (/^https?:\/\//i.test(url)) {
      this.presentLink(url, {
        platform,
        title: '打开' + platform + '页面',
        autoOpen: true,
        note: '未能直接跳转小程序，已为你展示可点击链接：点击「打开链接」即可在微信内打开' + platform + '页面下单；支付与售后由' + platform + '处理。'
      });
      return;
    }
    wx.showModal({
      title: '跳转未成功',
      content: '请手动打开' + platform + ' App 或小程序完成下单。',
      showCancel: false,
      confirmText: '知道了'
    });
  },
  handleLink(link) {
    const p = this._p;
    if (!p) return;
    const platform = this.data.selectedPlatform || p.platform;
    const mode = link.linkMode || (link.generic ? 'generic' : ((link.url || link.h5) ? 'h5' : 'generic'));
    const mini = link.miniProgram || (link.targetAppId ? { appId: link.targetAppId, path: link.miniPath || '' } : null);
    const copyCode = String(link.copyCode || link.copyText || link.exclusiveCode || '').trim();
    const isIframeCopy = mode === 'copy_code' || link.actionType === 'copy_code' || mode === 'copy_search' || /淘口令/.test(String(link.copyLabel || ''));
    // 已对接平台只要有微信小程序就优先直接跳转，只有确实没有小程序（或淘宝淘口令）时才复制码/口令
    if (mini && config.isAllowedTargetAppId(mini.appId) && config.isSafeMiniPath(mini.path) && !isIframeCopy) {
      this.openMiniProgram(mini, platform, link, false);
      return;
    }
    const h5Url = link.fallbackUrl || link.h5 || link.url || '';
    const copyMode = isIframeCopy || (!!copyCode && !(mini && config.isAllowedTargetAppId(mini.appId)));
    if (copyMode) {
      if (!copyCode) {
        // 口令未生成但有可用链接：直接在页面内展示可点击链接，不让用户手动打开浏览器
        if (/^https?:\/\//i.test(String(h5Url || ''))) {
          const wm0 = p.scene === 'waimai';
          const short0 = wm0 ? catalog.waimaiShortName(platform) : platform;
          this.presentLink(h5Url, {
            platform: short0,
            title: '打开' + short0 + '页面',
            autoOpen: true,
            note: '点击「打开链接」即可在微信内打开' + short0 + '页面下单；支付与售后由' + short0 + '处理。'
          });
          return;
        }
        wx.showModal({
          title: /淘口令|淘宝/.test(link.copyLabel || '') || catalog.isTaobaoPlatform(platform, p.channelKey) ? '暂未获取到淘口令' : '暂未获取到专属码',
          content: '请稍后重试或选择其他商品。',
          showCancel: false,
          confirmText: '知道了'
        });
        return;
      }
      const copyLabel = link.copyLabel || '复制专属码';
      const isTpwd = /淘口令/.test(copyLabel);
      const short = p.scene === 'waimai' ? catalog.waimaiShortName(platform) : platform;
      this.copyThenPrompt(copyCode, {
        platform: short,
        title: (isTpwd ? '淘口令' : '专属码') + '已复制',
        content: isTpwd
          ? ('请打开' + platform + ' App，粘贴淘口令即可自动打开商品下单；下单后订单会自动同步到本平台「订单」。')
          : ('请打开' + short + ' App 或小程序，使用专属码下单；该码仅用于记录本次领券。')
      });
      return;
    }
    if ((mode === 'h5' || mode === 'direct' || mode === 'activity' || mode === 'mini_program') && /^https?:\/\//i.test(String(h5Url || ''))) {
      const wm = p.scene === 'waimai';
      const short = wm ? catalog.waimaiShortName(platform) : platform;
      this.presentLink(h5Url, {
        platform: short,
        title: '打开' + short + '页面',
        autoOpen: true,
        note: wm
          ? ('点击「打开链接」即可在微信内打开' + short + '页面下单；支付、退款与售后由' + short + '处理。')
          : ('点击「打开链接」即可在微信内打开' + platform + '页面；' + (link.exact === false ? '已为你匹配可用的领券入口，' : '') + '下单后订单会自动同步到本平台。')
      });
      return;
    }
    if (mode === 'deeplink' && link.deeplink) {
      this.copyThenPrompt(link.deeplink, {
        platform,
        title: '链接已复制',
        content: '请打开' + platform + ' App 粘贴链接打开下单；支付与售后由商家平台提供。'
      });
      return;
    }
    this.showFallback(link);
  },
  showFallback(link) {
    const p = this._p;
    if (!p) return;
    const platform = this.data.selectedPlatform || p.platform;
    const rawCode = String((link && (link.copyCode || link.copyText || link.exclusiveCode)) || '').trim();
    if (rawCode) {
      const isTpwd = /淘口令/.test((link && link.copyLabel) || '');
      const short = p.scene === 'waimai' ? catalog.waimaiShortName(platform) : platform;
      this.copyThenPrompt(rawCode, {
        platform: short,
        title: (isTpwd ? '淘口令' : '专属码') + '已复制',
        content: isTpwd
          ? ('请打开' + platform + ' App，粘贴淘口令即可自动打开商品下单；下单后订单会自动同步到本平台「订单」。')
          : ('请打开' + short + ' App 或小程序，使用专属码下单；该码仅用于记录本次领券。')
      });
      return;
    }
    if (catalog.isTaobaoPlatform(platform, p.channelKey) || catalog.isTaobaoPlatform(platform)) {
      wx.showModal({
        title: '暂未获取到淘口令',
        content: '当前网络或商品暂时无法生成淘口令，请稍后重试。',
        showCancel: false,
        confirmText: '知道了'
      });
      return;
    }
    const entryUrl = String((link && (link.entryUrl || link.h5 || link.url)) || catalog.platformEntry(platform) || '').trim();
    if (/^https?:\/\//i.test(entryUrl)) {
      this.presentLink(entryUrl, {
        platform,
        title: '打开' + platform + '入口',
        autoOpen: true,
        note: '点击「打开链接」即可在微信内打开' + platform + '页面，在平台内选择对应商品下单；支付与售后由' + platform + '处理。'
      });
      return;
    }
    wx.showModal({
      title: '请前往' + platform + '下单',
      content: '请打开' + platform + ' App 选择对应商品下单；本平台不复制商品名做关键词搜索。',
      showCancel: false,
      confirmText: '知道了'
    });
  },
  onShareAppMessage() {
    const p = this._p;
    const platform = this.data.selectedPlatform;
    const title = p ? ('算利聚合 · ' + p.title) : '算利聚合 · 领券省钱';
    let path = p ? ('/pages/product/product?id=' + encodeURIComponent(p.id)) : '/pages/index/index';
    if (p && platform && platform !== p.platform) path += '&platform=' + encodeURIComponent(platform);
    const base = share.friend(this, { title, path });
    // 已开通推客分享：生成带归因的分享链接，好友下单后分享人可获得金豆；失败回退普通分享
    if (!p || !(API.user && API.user.opened)) return base;
    const extra = platform && platform !== p.platform ? ('&platform=' + encodeURIComponent(platform)) : '';
    return Object.assign({}, base, {
      promise: API.promoterLinks(p.id).then((res) => {
        const ct = (res && res.clickToken) || '';
        if (!ct) return base;
        return share.friend(this, {
          title,
          path: '/pages/product/product?id=' + encodeURIComponent(p.id) + '&ct=' + encodeURIComponent(ct) + extra
        });
      }).catch(() => base)
    });
  },
  onShareTimeline() {
    const p = this._p;
    const platform = this.data.selectedPlatform;
    const title = p ? ('算利聚合 · ' + p.title) : '算利聚合 · 领券省钱';
    const query = p ? { id: p.id, platform: platform && platform !== p.platform ? platform : '' } : {};
    return share.timeline(this, { title, query, replaceQuery: true });
  }
});
