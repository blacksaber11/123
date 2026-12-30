const catalog = require('../../utils/catalog');
const reco = require('../../utils/reco');
const API = require('../../utils/api');
const share = require('../../utils/share');
const location = require('../../utils/location');
const pageCache = require('../../utils/pageCache');
const directJump = require('../../utils/directJump');

// 分组列表分页渲染：每次只 setData 一页（20 条），滚动到底部追加下一页
const PAGE_SIZE = 20;
// 本地目录翻完后继续从服务端分页补齐时，每页请求条数
const SERVER_PAGE_SIZE = 20;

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
    recoSeed: 0,
    feedDone: false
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
    // 服务端分页补位状态：本地目录翻完后，继续按同城同平台从服务端无限追加
    this._serverViews = [];
    this._feed = null;
    this._feedKey = '';
    this._feedSeq = 0;
    this._feedLoading = false;
    // 大牌详情：点某个品牌窗口进来只展示该品牌的商品；大牌总览页标题为「附近大牌」
    const title = this._brand ? this._brand : (cat === 'brand' ? '附近大牌' : info.name);
    if (wx.setNavigationBarTitle) wx.setNavigationBarTitle({ title });
    this.setData({ cat, name: title, brand: this._brand, recoSeed: Math.floor(Math.random() * 997) + 1 });
    // 先用上次列表快照秒开：延后恢复，避免 onLoad 同步读存储 + 大 setData 阻塞跳转转场
    this._snapTimer = setTimeout(() => {
      this._snapTimer = null;
      if (this._unloaded || this._freshRebuilt) return;
      try {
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
      } catch (e) { /* 快照异常不影响正常加载 */ }
    }, 30);
    this._offUpdate = catalog.onUpdate(() => {
      if (this._pageVisible === false || this._unloaded || !this._ready) return;
      this._scheduleRefresh(60);
    });
  },
  _currentCity() { return ((location.cached() || location.current() || {}).city) || ''; },
  _snapKey() {
    // 快照按「分组 + 品牌 + 当前城市」隔离：切换城市后不复用旧城快照
    return 'group:' + String(this._cat || '') + ':' + String(this._brand || '') + ':' + String(this._currentCity());
  },
  _saveSnap() {
    try {
      const d = this.data;
      const cap = (arr, n) => (Array.isArray(arr) ? arr.slice(0, n) : []);
      pageCache.set(this._snapKey(), {
        cat: d.cat, name: d.name, platform: d.platform, platforms: cap(d.platforms, 12),
        brandMode: d.brandMode, brandNearby: d.brandNearby, brand: d.brand, brandDeal: d.brandDeal,
        brands: cap(d.brands, 24), items: cap(d.items, PAGE_SIZE), reco: cap(d.reco, 12),
        recoTotal: d.recoTotal, recoExcludeIds: d.recoExcludeIds, total: d.total, recoSeed: d.recoSeed,
        loading: false, recoFeedLoading: false, loadingMore: false, bounce: false, recoDone: false
      });
    } catch (e) { /* 忽略快照写入异常 */ }
  },
  onUnload() {
    this._unloaded = true;
    if (this._snapTimer) { clearTimeout(this._snapTimer); this._snapTimer = null; }
    if (this._refreshTimer) { clearTimeout(this._refreshTimer); this._refreshTimer = null; }
    if (this._offUpdate) { this._offUpdate(); this._offUpdate = null; }
  },
  onHide() {
    this._pageVisible = false;
    if (this._refreshTimer) { clearTimeout(this._refreshTimer); this._refreshTimer = null; }
  },
  onReady() {
    this._ready = true;
    if (this._pendingShow) {
      this._pendingShow = false;
      this._scheduleRefresh(90);
    }
  },
  _scheduleRefresh(delay) {
    if (this._refreshTimer) return;
    this._refreshTimer = setTimeout(async () => {
      this._refreshTimer = null;
      if (this._pageVisible === false || this._unloaded) return;
      try { await catalog.load(false); } catch (e) { /* 网络异常保留已有目录 */ }
      if (this._pageVisible === false || this._unloaded) return;
      this._freshRebuilt = true;
      this.rebuild();
    }, delay == null ? 60 : delay);
  },
  onShow() {
    this._pageVisible = true;
    if (!this._hasView) this.setData({ loading: this.data.items.length === 0 && this.data.brands.length === 0 });
    // 首次进入等 onReady（转场结束）后再拉目录与计算列表，避免阻塞跳转动画
    if (!this._ready) {
      this._pendingShow = true;
    } else {
      this._scheduleRefresh(80);
    }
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
      // 大牌总览不使用主列表服务端补位流，先释放状态
      this._feed = null;
      this._feedLoading = false;
      this._serverViews = [];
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
      this._saveSnap();
      return;
    }
    // 离开大牌总览（进入品牌详情/其它分组）时释放无限流状态
    this._recoFeed = null;
    this._recoCity = '';
    this._recoAll = [];
    // 分组上下文（分类/平台/品牌）变化时重置服务端补位流，避免切换后串数据
    const feedKey = String(this._cat || '') + '|' + String(platform || '') + '|' + String(this._brand || '');
    if (this._feedKey !== feedKey) {
      this._feedKey = feedKey;
      this._feedSeq = (this._feedSeq || 0) + 1;
      this._feed = null;
      this._feedLoading = false;
      this._serverViews = [];
    }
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
    // 服务端补位已追加的商品继续保留在列表末尾，避免后台同步刷新把已加载内容清掉
    const localIds = new Set(all.map(x => String(x.id)));
    const serverViews = (this._serverViews || []).filter(v => v && !localIds.has(String(v.id)));
    this._serverViews = serverViews;
    this.setData({
      platforms, platform, brandMode: false, brandDeal, brands: [],
      items: all.slice(0, keep).concat(serverViews),
      reco: [], recoTotal: 0, recoFeedLoading: false, recoDone: false,
      total: all.length,
      loading: false,
      feedDone: !!(this._feed && this._feed.done)
    });
    this._hasView = true;
    this._saveSnap();
  },
  /** 本地生活各分组对应的服务端场景顺序：本地目录翻完后继续同城同平台分页补齐 */
  _serverScenes() {
    const cat = this._cat || '';
    if (cat === 'food') return ['groupbuy', 'waimai', 'instant'];
    if (cat === 'fun') return ['groupbuy', 'ticket'];
    if (cat === 'trip') return ['hotel', 'ticket'];
    if (cat === 'home') return ['ec'];
    return ['groupbuy', 'waimai', 'instant', 'hotel', 'ticket'];
  },
  _ensureFeed() {
    if (this._feed) return this._feed;
    this._feedSeq = (this._feedSeq || 0) + 1;
    this._feed = {
      seq: this._feedSeq,
      scenes: this._serverScenes(),
      sceneIdx: 0,
      page: 1,
      pageSize: SERVER_PAGE_SIZE,
      loading: false,
      done: false,
      seen: new Set((this._all || []).map(x => String(x.id)))
    };
    return this._feed;
  },
  /** 本地目录已全部展示完：从服务端按场景分页继续追加，支持一直下滑加载 */
  async loadMoreServerFeed() {
    if (this._feedLoading || this.data.brandMode || this.data.loading) return;
    if (!this._all || !this._all.length) return;
    const feed = this._ensureFeed();
    if (!feed || feed.loading || feed.done) return;
    feed.loading = true;
    this._feedLoading = true;
    const seq = feed.seq;
    this.triggerBounce();
    this.setData({ loadingMore: true });
    const loc = location.cached() || location.current() || {};
    const platform = String(this.data.platform || '');
    (this._all || []).forEach(x => { if (x && x.id) feed.seen.add(String(x.id)); });
    const added = [];
    try {
      let guard = 0;
      // 单次最多翻若干页：遇到大量已展示商品时跳过，凑够约一屏或真正翻完再渲染
      while (guard < 6 && !feed.done) {
        guard += 1;
        if (seq !== this._feedSeq || this._unloaded) return;
        const scene = feed.scenes[feed.sceneIdx] || '';
        if (!scene) { feed.done = true; break; }
        let res = null;
        try {
          res = await API.productsPage({ scene, platform: platform || undefined, page: feed.page, pageSize: feed.pageSize, loc });
        } catch (e) { return; }
        if (seq !== this._feedSeq || this._unloaded) return;
        const raw = (res && Array.isArray(res.items)) ? res.items : [];
        const norm = raw.map(p => catalog.normalizeProduct(p)).filter(Boolean)
          .filter(p => p && p.recommendable !== false && (!platform || p.platform === platform) && catalog.isFairPrice(p));
        norm.forEach(p => {
          const id = String(p.id || '');
          if (!id || feed.seen.has(id)) return;
          feed.seen.add(id);
          added.push(p);
        });
        const pageEnd = !raw.length || raw.length < feed.pageSize;
        if (pageEnd) {
          feed.sceneIdx += 1;
          feed.page = 1;
          if (feed.sceneIdx >= feed.scenes.length) feed.done = true;
        } else {
          feed.page += 1;
        }
        if (added.length >= 16 || feed.done) break;
      }
      if (seq !== this._feedSeq || this._unloaded) return;
      if (added.length) {
        const base = (this.data.items || []).length;
        const views = added.map((p, i) => Object.assign(cardView(p, false), { rid: 's_' + seq + '_' + (base + i) }));
        this._serverViews = (this._serverViews || []).concat(views);
        const patch = {};
        views.forEach((item, i) => { patch['items[' + (base + i) + ']'] = item; });
        patch.total = Math.max(Number(this.data.total) || 0, base + views.length);
        this.setData(patch);
        this._saveSnap();
      }
    } finally {
      feed.loading = false;
      if (seq === this._feedSeq) {
        this._feedLoading = false;
        if (!this._unloaded) this.setData({ loadingMore: false, feedDone: !!feed.done });
      }
    }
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
          // 服务端 total 为近似值，是否翻完只按本页实际条数判断
          if (!raw.length || raw.length < f.pageSize) {
            f.sceneIdx += 1;
            f.page = 1;
          } else {
            f.page += 1;
          }
          break;
        }
        // 本页全是已展示/被过滤商品：继续 next page，翻完切下一个本地生活场景
        if (!raw.length || raw.length < f.pageSize) {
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
        const nextShown = Math.min(curAll.length, curShown + PAGE_SIZE);
        this._shown = nextShown;
        // 本地目录分页内容始终排在服务端补位商品之前，保持列表顺序稳定
        this.setData({
          items: curAll.slice(0, nextShown).concat(this._serverViews || []),
          loadingMore: false
        });
      } else {
        this.setData({ loadingMore: false });
      }
    }, 260);
  },
  onReachBottom() {
    // 大牌总览页：底部猜你喜欢（本地生活团购）服务端分页无限加载
    if (this.data.brandMode && !this.data.brand) {
      this.loadMoreRecoAnimated();
      return;
    }
    // 本地目录还有未展示的：先本地分页
    const all = this._all || [];
    if (all.length) {
      const shown = this._shown || 0;
      if (shown < all.length) {
        this.appendItemsAnimated();
        return;
      }
    }
    // 本地目录全部展示完：继续从服务端按场景分页追加，保证一直能滑出新的商品
    this.loadMoreServerFeed();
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
