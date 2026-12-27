const catalog = require('../../utils/catalog');
const reco = require('../../utils/reco');
const API = require('../../utils/api');
const share = require('../../utils/share');
const location = require('../../utils/location');
const pageCache = require('../../utils/pageCache');
const directJump = require('../../utils/directJump');

// 分组列表分页渲染：每次只 setData 一页（20 条），滚动到底部追加下一页
const PAGE_SIZE = 20;

function money(n) {
  const v = Number(n) || 0;
  return v.toFixed(v % 1 === 0 ? 0 : 1);
}

function cardView(p, brandMode) {
  const priceNum = Number(p.price) || 0;
  const origNum = Number(p.origPrice) || 0;
  const saved = Math.max(0, origNum - priceNum);
  const beans = Number(p.estimateBeans) || 0;
  const netPrice = beans > 0 ? Math.max(0, priceNum - beans / 100) : 0;
  const cityNum = Number(p.availablePoiCityNum) || 0;
  const poiNum = Number(p.availablePoiNum) || 0;
  const rangeText = cityNum >= 20 ? ('全国 ' + cityNum + ' 城可用') : (poiNum > 0 ? ('可用门店 ' + poiNum + ' 家') : '');
  const metaBits = [
    brandMode ? rangeText : '',
    p.rating ? '★ ' + p.rating : '',
    p.distanceText || (p.scene === 'waimai' && p.deliveryDuration ? '约' + p.deliveryDuration + '分钟' : ''),
    p.sold ? '已售 ' + p.sold : ''
  ].filter(Boolean);
  return {
    id: p.id, scene: p.scene, title: p.title || '', spec: p.spec || '',
    imageUrl: p.imageUrl || '',
    storeName: brandMode ? (rangeText || p.storeName || p.brand || '') : (p.storeName || p.hotelName || p.brand || ''),
    metaText: metaBits.length ? metaBits.slice(0, 2).join(' · ') : (p.spec || ''),
    price: money(priceNum),
    origPrice: money(origNum),
    hasSave: saved > 0,
    emoji: p.emoji, bg: p.bg,
    beansText: catalog.beanBadgeText(p),
    shareText: catalog.shareBadgeText(p),
    finalText: catalog.finalPriceBadge(p) || (netPrice > 0 && netPrice < priceNum ? ('到手约 ¥' + (Math.round(netPrice * 100) / 100)) : ''),
    saved: saved > 0 ? saved.toFixed(1) : ''
  };
}

function safeDecode(v) {
  try { return decodeURIComponent(String(v || '')); } catch (e) { return String(v || ''); }
}

Page({
  data: {
    cat: '',
    name: '',
    platform: '',
    platforms: [],
    brandMode: false,
    brandNearby: false,
    brand: '',
    brandDeal: null,
    brands: [],
    items: [],
    reco: [],
    recoTotal: 0,
    recoFeedLoading: false,
    recoDone: false,
    total: 0,
    loading: true,
    // 上拉加载更多动画：触底再上滑时列表回弹一下 + 文案变旋转圆圈
    loadingMore: false,
    bounce: false,
    recoSeed: 0
  },
  onLoad(query) {
    share.init(this, query);
    const cat = (query && query.cat) || 'brand';
    const info = catalog.homeCategories().find(c => c.key === cat) || { key: cat, name: '精选优惠' };
    this._cat = cat;
    this._platform = (query && query.platform) || '';
    this._brand = safeDecode(query && query.brand);
    this._all = [];
    this._shown = 0;
    // 大牌详情：点某个品牌窗口进来只展示该品牌的商品；大牌总览页标题为「附近大牌」
    const title = this._brand ? this._brand : (cat === 'brand' ? '附近大牌' : info.name);
    if (wx.setNavigationBarTitle) wx.setNavigationBarTitle({ title });
    this.setData({ cat, name: title, brand: this._brand, recoSeed: Math.floor(Math.random() * 997) + 1 });
    // 先用上次列表快照秒开，再后台刷新最新数据；但正在按 IP 识别城市时不展示旧城市/旧快照
    const app0 = getApp();
    const ipPending = !!(app0 && app0.globalData && app0.globalData.ipPending);
    const cached = pageCache.get(this._snapKey());
    if (cached && !ipPending) {
      this._hasView = true;
      this.setData(Object.assign({}, cached, {
        cat, name: title, brand: this._brand,
        // 沿用快照 seed，刷新后与本机列表顺序一致
        recoSeed: cached.recoSeed || this.data.recoSeed, loading: false, recoFeedLoading: false
      }));
    }
    this._offUpdate = catalog.onUpdate(() => { this.rebuild(); });
  },
  _currentCity() { return ((location.cached() || location.current() || {}).city) || ''; },
  _snapKey() {
    // 快照按「分组 + 品牌 + 当前城市」隔离：切换城市后不复用旧城快照
    return 'group:' + String(this._cat || '') + ':' + String(this._brand || '') + ':' + String(this._currentCity());
  },
  onUnload() {
    if (this._offUpdate) { this._offUpdate(); this._offUpdate = null; }
  },
  async onShow() {
    if (!this._hasView) this.setData({ loading: this.data.items.length === 0 && this.data.brands.length === 0 });
    await catalog.load(false);
    this.rebuild();
  },
  rebuild() {
    const platforms = catalog.homePlatforms();
    let platform = this._platform || this.data.platform;
    if (platforms.indexOf(platform) < 0) platform = platforms[0] || '';
    if (!platform) {
      this._all = [];
      this._shown = 0;
      this.setData({ platforms, platform: '', brandMode: false, brandDeal: null, brands: [], items: [], reco: [], recoTotal: 0, total: 0, loading: false });
      return;
    }
    // 大牌推荐总览：一个品牌一个窗口，按大品牌到小品牌排序（同层级佣金优先）；不展示平台切换，直接展示大牌合集
    if (this._cat === 'brand' && !this._brand) {
      let brandPlatform = '美团';
      let wins = [];
      const candidates = platforms.length ? platforms : [brandPlatform];
      for (const pl of candidates) {
        const w = catalog.homeBrands(pl);
        if (w.length) { brandPlatform = pl; wins = w; break; }
      }
      if (!wins.length) wins = catalog.homeBrands('美团');
      this._platform = brandPlatform;
      this._all = [];
      this._shown = 0;
      // 下方「猜你喜欢」：先本地秒出首批，再由服务端全量同城商品分页无限追加（刷不完）
      const feedCity = (location.cached() || location.current() || {}).city || '';
      if (!this._recoFeed || this._recoCity !== feedCity) {
        this._recoCity = feedCity;
        this.resetRecoFeed();
      }
      this.setData({
        platforms: [], platform: brandPlatform, brandMode: true, brandDeal: null, brands: wins,
        brandNearby: wins.some(b => b.nearestKm !== null && b.nearestKm !== undefined),
        items: [], total: wins.length,
        loading: false
      });
      this._hasView = true;
      pageCache.set(this._snapKey(), Object.assign({}, this.data, { loading: false, recoFeedLoading: false, loadingMore: false, bounce: false }));
      return;
    }
    // 离开大牌总览（进入品牌详情/其它分组）时释放无限流状态
    this._recoFeed = null;
    this._recoCity = '';
    this._recoAll = [];
    const hist = reco.history();
    const seed = this.data.recoSeed || 1;
    let raw = catalog.homeFeed(this._cat).filter(p => p.platform === platform);
    if (this._brand) raw = raw.filter(p => catalog.bigBrandOf(p) === this._brand);
    // 品牌详情：优先展示品牌官方点餐活动（如肯德基品牌 CPS），但需同时满足活动链接可用 + 当前城市可售
    const brandDeal = this._brand ? catalog.brandDealForCity(this._brand, this._currentCity()) : null;
    if (brandDeal && brandDeal.id) directJump.prefetchActivity(brandDeal.id).catch(() => null);
    // 本地生活统一排序：本地城市优先 → 当地销量高优先 → 用户习惯（不再按门店打散）
    const ranked = reco.rank(raw, hist, { seed });
    const all = ranked.map((p, i) => Object.assign(cardView(p, !!this._brand), { rid: 'g_' + i }));
    this._all = all;
    // 保留用户已加载的页数，避免后台同步刷新时列表突然收缩
    const keep = Math.min(Math.max(PAGE_SIZE, this._shown || 0), all.length);
    this._shown = keep;
    this.setData({
      platforms, platform, brandMode: false, brandDeal, brands: [],
      items: all.slice(0, keep),
      reco: [], recoTotal: 0, recoFeedLoading: false, recoDone: false,
      // 已展示商品 id：底部猜你喜欢只补同一首页分类的其他商品（同平台同品类）
      recoExcludeIds: all.slice(0, 60).map(v => v.id).filter(Boolean).join(','),
      total: all.length,
      loading: false
    });
    this._hasView = true;
    pageCache.set(this._snapKey(), Object.assign({}, this.data, { loading: false, recoFeedLoading: false, loadingMore: false, bounce: false }));
  },
  /* ===== 大牌总览页底部「猜你喜欢」：本地生活团购无限流 ===== */
  resetRecoFeed() {
    const hist = reco.history();
    const seed = this.data.recoSeed || 1;
    const gbPool = catalog.rankByValue(catalog.byScene('groupbuy').filter(p => p && p.recommendable !== false && catalog.isFairPrice(p)), { seed });
    const gbRanked = reco.rank(gbPool, hist, { seed });
    const initial = gbRanked.slice(0, PAGE_SIZE).map((p, i) => Object.assign(cardView(p, false), { rid: 'r_' + i }));
    this._recoAll = initial;
    this._recoFeed = {
      seq: ((this._recoFeed && this._recoFeed.seq) || 0) + 1,
      // 优先全量到店团购，刷完自动衔接外卖/闪购/酒店/门票等本地生活供给，持续可刷
      scenes: ['groupbuy', 'waimai', 'instant', 'hotel', 'ticket'],
      sceneIdx: 0,
      page: 1,
      pageSize: PAGE_SIZE,
      loading: false,
      done: false,
      seen: new Set(initial.map(p => p.id)),
      totalHint: Math.max(initial.length, gbRanked.length)
    };
    this.setData({
      reco: initial.slice(),
      recoTotal: this._recoFeed.totalHint,
      recoFeedLoading: false,
      recoDone: false
    });
  },
  async loadMoreReco() {
    const f = this._recoFeed;
    if (!f || f.loading || f.done) return;
    f.loading = true;
    const seq = f.seq;
    this.setData({ recoFeedLoading: true });
    const loc = location.cached() || location.current() || {};
    try {
      let guard = 0;
      while (guard < 4 && this._recoFeed === f && seq === f.seq) {
        guard += 1;
        if (f.sceneIdx >= f.scenes.length) {
          f.done = true;
          this.setData({ recoDone: true });
          break;
        }
        const sceneKey = f.scenes[f.sceneIdx];
        const res = await API.productsPage({ scene: sceneKey, page: f.page, pageSize: f.pageSize, loc });
        if (!this._recoFeed || this._recoFeed !== f || seq !== f.seq) return;
        const raw = (res && Array.isArray(res.items)) ? res.items : [];
        const total = Number(res && res.total) || 0;
        const norm = catalog.rankByValue(raw.map(p => catalog.normalizeProduct(p)).filter(Boolean).filter(p => p.recommendable !== false && catalog.isFairPrice(p)), { seed: this.data.recoSeed || 1 });
        const fresh = [];
        norm.forEach(p => {
          if (!p || f.seen.has(p.id)) return;
          f.seen.add(p.id);
          fresh.push(p);
        });
        if (fresh.length) {
          const base = (this._recoAll || []).length;
          const views = fresh.map((p, i) => Object.assign(cardView(p, false), { rid: 'r_' + (base + i) }));
          this._recoAll = (this._recoAll || []).concat(views);
          const patch = { recoFeedLoading: false, recoTotal: Math.max(this._recoAll.length, total) };
          views.forEach((item, i) => { patch['reco[' + (base + i) + ']'] = item; });
          this.setData(patch);
          f.page += 1;
          break;
        }
        // 本页全是已展示/被过滤商品：继续 next page，翻完切下一个本地生活场景
        const totalPages = Math.max(1, Math.ceil(total / f.pageSize));
        if (!raw.length || f.page >= totalPages || raw.length < f.pageSize) {
          f.sceneIdx += 1;
          f.page = 1;
        } else {
          f.page += 1;
        }
      }
    } catch (e) {
      // 网络异常不锁死：下次触底可继续重试
    } finally {
      f.loading = false;
      if (this._recoFeed === f && seq === f.seq) {
        this.setData({ recoFeedLoading: false, recoDone: !!f.done });
      }
    }
  },
  openBrandDeal(e) {
    const id = e.currentTarget.dataset.id || (this.data.brandDeal && this.data.brandDeal.id);
    if (!id) return;
    // 入口已预取时直接跳转目标小程序；否则进入活动页（点击立即领券下单直达）
    if (directJump.openActivity(id, { act: this.data.brandDeal })) return;
    directJump.prefetchActivity(id).catch(() => null);
    wx.navigateTo({ url: '/pages/activity/activity?id=' + encodeURIComponent(id) + '&go=1' });
  },
  triggerBounce() {
    if (this._bounceTimer) clearTimeout(this._bounceTimer);
    this.setData({ bounce: true });
    this._bounceTimer = setTimeout(() => {
      this._bounceTimer = null;
      this.setData({ bounce: false });
    }, 480);
  },
  async loadMoreRecoAnimated() {
    const f = this._recoFeed;
    if (!f || f.loading || f.done) return;
    this.triggerBounce();
    this.setData({ loadingMore: true });
    try {
      await this.loadMoreReco();
    } finally {
      this.setData({ loadingMore: false });
    }
  },
  appendItemsAnimated() {
    const all = this._all || [];
    const shown = this._shown || 0;
    if (!all.length || shown >= all.length || this._itemsMoreTimer) return;
    this.triggerBounce();
    this.setData({ loadingMore: true });
    this._itemsMoreTimer = setTimeout(() => {
      this._itemsMoreTimer = null;
      const curAll = this._all || [];
      const curShown = this._shown || 0;
      if (curShown < curAll.length) {
        const next = curAll.slice(curShown, curShown + PAGE_SIZE);
        const patch = {};
        next.forEach((item, i) => {
          patch['items[' + (curShown + i) + ']'] = Object.assign({}, item, { rid: 'g_' + (curShown + i) });
        });
        this._shown = curShown + next.length;
        this.setData(Object.assign(patch, { loadingMore: false }));
      } else {
        this.setData({ loadingMore: false });
      }
    }, 260);
  },
  onReachBottom() {
    // 大牌总览页：底部猜你喜欢（本地生活团购）服务端分页无限加载
    if (this.data.brandMode && !this.data.brand) {
      this.loadMoreRecoAnimated();
    }
    // 有限列表：只展示真实商品，展示完即停止，绝不重复；无限下滑交给底部“猜你喜欢”
    const all = this._all || [];
    if (all.length) {
      const shown = this._shown || 0;
      if (shown < all.length) this.appendItemsAnimated();
    }
    const c = this.selectComponent('#ecReco');
    if (c && c.loadMore) c.loadMore();
  },
  openBrand(e) {
    const brand = e.currentTarget.dataset.brand || '';
    if (!brand) return;
    this._brand = brand;
    this._shown = 0;
    if (wx.setNavigationBarTitle) wx.setNavigationBarTitle({ title: brand });
    if (wx.pageScrollTo) wx.pageScrollTo({ scrollTop: 0, duration: 0 });
    this.setData({ brand, name: brand }, () => this.rebuild());
  },
  switchPlatform(e) {
    const next = e.currentTarget.dataset.value || '';
    if (!next || next === this.data.platform) return;
    this._platform = next;
    this._shown = 0;
    if (wx.pageScrollTo) wx.pageScrollTo({ scrollTop: 0, duration: 0 });
    this.rebuild();
  },
  openProduct(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    wx.navigateTo({ url: '/pages/product/product?id=' + encodeURIComponent(id) });
  },
  onShareAppMessage() { return share.friend(this, { title: '算利聚合 · 品牌优惠' }); },
  onShareTimeline() { return share.timeline(this, { title: '算利聚合 · 品牌优惠' }); }
});
