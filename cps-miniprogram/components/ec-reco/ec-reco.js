const catalog = require('../../utils/catalog');
const API = require('../../utils/api');
const ecReco = require('../../utils/ecReco');
const userProfile = require('../../utils/userProfile');
const location = require('../../utils/location');

const BATCH = 8;
const SERVER_PAGE_SIZE = 20;

// 页面上下文变化（场景/平台/品类/排除列表变化）时重置分页并重新加载
function contextChanged() {
  this._offset = 0;
  this._busy = false;
  if (this._ready) this.scheduleRefresh(40);
}

// 合并短时间内的多次刷新请求，并延后到页面转场渲染完成后再做推荐流计算（推荐流需扫描本地商品池，较重）
function scheduleRefresh(delay) {
  if (this._refreshTimer) return;
  this._refreshTimer = setTimeout(() => {
    this._refreshTimer = null;
    if (this._pageVisible === false) { this._pendingRefresh = true; return; }
    this.refresh();
  }, delay == null ? 60 : delay);
}

function money(n) {
  const v = Number(n) || 0;
  return v.toFixed(v % 1 === 0 ? 0 : 1);
}

function cardView(p) {
  const priceNum = Number(p.price) || 0;
  const origNum = Number(p.origPrice) || 0;
  const saved = Math.max(0, origNum - priceNum);
  const beans = Number(p.estimateBeans) || 0;
  const netPrice = beans > 0 ? Math.max(0, priceNum - beans / 100) : 0;
  return {
    id: p.id,
    title: p.title || '',
    imageUrl: p.imageUrl || '',
    emoji: p.emoji || '🛒',
    bg: p.bg || '',
    platform: p.platform || '',
    storeName: p.brand || p.storeName || '',
    price: money(priceNum),
    origPrice: money(origNum),
    hasSave: saved > 0,
    saved: saved > 0 ? saved.toFixed(1) : '',
    beansText: catalog.beanBadgeText(p),
    shareText: catalog.shareBadgeText(p),
    finalText: catalog.finalPriceBadge(p) || (netPrice > 0 && netPrice < priceNum ? ('到手约 ¥' + (Math.round(netPrice * 100) / 100)) : '')
  };
}

Component({
  options: { addGlobalClass: true },
  properties: {
    // 所在页面标识：orders / mine / promoter / search，不同页面推荐不同商品
    pageKey: { type: String, value: 'mine' },
    // 搜索页每次搜索传入新的轮换种子，保证额外追加的“猜你喜欢”不重复
    seed: { type: Number, value: 0, observer: contextChanged },
    // 商品详情页传入当前商品 id，推荐中排除当前商品本身
    excludeId: { type: String, value: '' },
    // 页面已展示商品 id 列表（逗号分隔），推荐优先补“其他同类商品”，避免与页面主列表重复
    excludeIds: { type: String, value: '', observer: contextChanged },
    // 推荐上下文：scene / product / home / group；留空为电商通用推荐
    mode: { type: String, value: '', observer: contextChanged },
    scene: { type: String, value: '', observer: contextChanged },
    platform: { type: String, value: '', observer: contextChanged },
    category: { type: String, value: '', observer: contextChanged },
    homeCat: { type: String, value: '', observer: contextChanged },
    // 首页已展示分组 key 列表（逗号分隔），用于按同样品类补位
    homeCats: { type: String, value: '', observer: contextChanged }
  },
  data: {
    items: [],
    loading: true,
    loadingMore: false,
    bounce: false,
    isEmployee: false,
    subText: '精选好物 · 隐藏券 · 下单返金豆'
  },
  lifetimes: {
    attached() {
      this._offset = 0;
      this._busy = false;
      this._ready = false;
      this._pageVisible = true;
      this._off = catalog.onUpdate(() => scheduleRefresh.call(this, 80));
      // 延后首屏推荐计算：页面创建瞬间先完成跳转动画，再算推荐流，避免点功能“卡一下才跳”
      this._initTimer = setTimeout(() => {
        this._initTimer = null;
        this.load();
      }, 120);
    },
    detached() {
      if (this._initTimer) { clearTimeout(this._initTimer); this._initTimer = null; }
      if (this._refreshTimer) { clearTimeout(this._refreshTimer); this._refreshTimer = null; }
      if (this._off) { this._off(); this._off = null; }
    }
  },
  pageLifetimes: {
    hide() {
      this._pageVisible = false;
    },
    show() {
      this._pageVisible = true;
      if (this._pendingRefresh) {
        this._pendingRefresh = false;
        scheduleRefresh.call(this, 40);
        return;
      }
      if (!this._ready) return;
      const stamp = userProfile.get().updatedAt || 0;
      if (stamp !== this._profileStamp) scheduleRefresh.call(this, 40);
    }
  },
  methods: {
    async load() {
      if (this._pageVisible === false) { this._pendingRefresh = true; return; }
      try { await catalog.load(false); } catch (e) { /* 网络异常时保留已有数据 */ }
      if (this._pageVisible === false) { this._pendingRefresh = true; return; }
      this.refresh();
    },
    pick(offset) {
      const mode = String(this.data.mode || '');
      const list = mode
        ? ecReco.recommendContextPage({
          pageKey: this.data.pageKey, seed: this.data.seed, excludeId: this.data.excludeId, excludeIds: this.data.excludeIds,
          mode, scene: this.data.scene, platform: this.data.platform, category: this.data.category, homeCat: this.data.homeCat, homeCats: this.data.homeCats
        }, offset, BATCH)
        : this.data.pageKey === 'search'
          ? ecReco.recommendSearchPage(offset, BATCH, this.data.seed)
          : ecReco.recommendPage(this.data.pageKey, offset, BATCH);
      const ex = new Set(String(this.data.excludeId || '').trim() ? [String(this.data.excludeId).trim()] : []);
      String(this.data.excludeIds || '').split(',').forEach(x => { const s = String(x || '').trim(); if (s) ex.add(s); });
      if (!ex.size) return list;
      const filtered = (list || []).filter(p => p && !ex.has(String(p.id)));
      // 全部被排除时返回空（而不是把已展示过的商品再循环一遍）；wxml 在 items 为空时隐藏整块推荐
      return filtered;
    },
    subTextOf() {
      const mode = String(this.data.mode || '');
      const scene = String(this.data.scene || '');
      const homeCat = String(this.data.homeCat || '');
      let local = false;
      if (mode === 'home') local = true;
      else if (mode === 'group') local = homeCat !== 'home';
      else if (mode === 'scene' || mode === 'product') local = !!scene && scene !== 'ec';
      return local ? '同类好物 · 附近优选 · 下单返金豆' : '精选好物 · 隐藏券 · 下单返金豆';
    },
    refresh() {
      if (this._pageVisible === false) { this._pendingRefresh = true; return; }
      // 首次加载或目录/上下文更新：重置从第 0 条开始，同时重置服务端兜底分页
      this._ctxSeq = (this._ctxSeq || 0) + 1;
      this._srvFeed = null;
      this._localDone = false;
      const items = this.pick(0).map((p, i) => Object.assign(cardView(p), { rid: 'r_' + i }));
      this._offset = BATCH;
      this._srvSeen = new Set();
      String(this.data.excludeId || '').trim() && this._srvSeen.add(String(this.data.excludeId).trim());
      String(this.data.excludeIds || '').split(',').forEach(x => { const s = String(x || '').trim(); if (s) this._srvSeen.add(s); });
      items.forEach(x => { if (x && x.id) this._srvSeen.add(String(x.id)); });
      this._ready = true;
      this._profileStamp = userProfile.get().updatedAt || 0;
      this.setData({
        items, loading: false, loadingMore: false, bounce: false,
        isEmployee: API.isEmployee(), subText: this.subTextOf()
      }, () => {
        // 本地目录可能已被主列表全部排除或只剩少量：为空时立即补服务端分页第一批
        if (!items.length) this.loadMore();
      });
    },
    /** 分类分页对应的服务端场景序列：本地目录翻完后继续从服务端按场景分页补齐 */
    serverScenes() {
      const mode = String(this.data.mode || '');
      const homeCat = String(this.data.homeCat || '');
      if (mode === 'group' || mode === 'home') {
        if (homeCat === 'food') return ['groupbuy', 'waimai', 'instant'];
        if (homeCat === 'fun') return ['groupbuy', 'ticket'];
        if (homeCat === 'trip') return ['hotel', 'ticket'];
        if (homeCat === 'home') return ['ec'];
        if (homeCat === 'brand') return ['groupbuy'];
        if (mode === 'home') {
          const cats = String(this.data.homeCats || '').split(',').map(x => x.trim()).filter(Boolean);
          const scenes = [];
          const add = (list) => list.forEach(sc => { if (scenes.indexOf(sc) < 0) scenes.push(sc); });
          if (cats.indexOf('brand') >= 0) add(['groupbuy']);
          if (cats.indexOf('food') >= 0) add(['groupbuy', 'waimai', 'instant']);
          if (cats.indexOf('fun') >= 0) add(['groupbuy', 'ticket']);
          if (cats.indexOf('trip') >= 0) add(['hotel', 'ticket']);
          if (cats.indexOf('home') >= 0) add(['ec']);
          if (scenes.length) return scenes;
        }
        return ['groupbuy', 'waimai', 'instant', 'hotel', 'ticket'];
      }
      if (mode === 'scene' || mode === 'product') {
        const sc = String(this.data.scene || '').trim();
        return sc ? [sc] : [];
      }
      return [];
    },
    ensureServerFeed() {
      if (this._srvFeed) return this._srvFeed;
      const scenes = this.serverScenes();
      if (!scenes.length) return null;
      this._srvFeed = { scenes, sceneIdx: 0, page: 1, pageSize: SERVER_PAGE_SIZE, seq: this._ctxSeq || 1 };
      return this._srvFeed;
    },
    async fetchServerBatch() {
      const feed = this.ensureServerFeed();
      if (!feed) return [];
      const seq = this._ctxSeq || 1;
      const loc = (location.cached && location.cached()) || (location.current && location.current()) || {};
      const platform = String(this.data.platform || '');
      let guard = 0;
      while (guard < 12) {
        guard += 1;
        if (seq !== this._ctxSeq) return [];
        if (feed.sceneIdx >= feed.scenes.length) return [];
        const scene = feed.scenes[feed.sceneIdx];
        let res = null;
        try {
          res = await API.productsPage({ scene, platform: platform || undefined, page: feed.page, pageSize: feed.pageSize, loc });
        } catch (e) { return []; }
        if (seq !== this._ctxSeq) return [];
        const raw = (res && Array.isArray(res.items)) ? res.items : [];
        const norm = raw.map(p => catalog.normalizeProduct(p)).filter(Boolean)
          .filter(p => p && p.recommendable !== false && (!platform || p.platform === platform) && catalog.isFairPrice(p));
        if (!this._srvSeen) this._srvSeen = new Set();
        const fresh = [];
        norm.forEach(p => {
          const id = String(p.id || '');
          if (!id || this._srvSeen.has(id)) return;
          this._srvSeen.add(id);
          fresh.push(p);
        });
        // 服务端 total 为近似值（深浅页会浮动），翻页结束只按本页实际条数判断，避免提前切场景或提前“到底”
        const pageEnd = !raw.length || raw.length < feed.pageSize;
        if (fresh.length) {
          if (pageEnd) { feed.sceneIdx += 1; feed.page = 1; } else { feed.page += 1; }
          return fresh;
        }
        if (pageEnd) { feed.sceneIdx += 1; feed.page = 1; } else { feed.page += 1; }
      }
      return [];
    },
    openPref() {
      wx.navigateTo({ url: '/pages/sub/sub?type=settings' });
    },
    /** 页面 onReachBottom 调用：先翻本地目录，翻完后按场景从服务端分页继续追加，保证一直能加载 */
    async loadMore() {
      if (this._busy || this._pageVisible === false) return;
      this._busy = true;
      const seq = this._ctxSeq || 1;
      if (this._bounceTimer) clearTimeout(this._bounceTimer);
      this.setData({ loadingMore: true, bounce: true });
      this._bounceTimer = setTimeout(() => {
        this._bounceTimer = null;
        this.setData({ bounce: false });
      }, 480);
      try {
        let toAdd = [];
        if (!this._localDone) {
          const next = this.pick(this._offset).map((p, i) => Object.assign(cardView(p), { rid: 'r_' + (this._offset + i) }));
          const have = new Set(this.data.items.map(x => x.id));
          const fresh = next.filter(x => !have.has(x.id));
          if (fresh.length) {
            this._offset += BATCH;
            fresh.forEach(x => { if (x && x.id && this._srvSeen) this._srvSeen.add(String(x.id)); });
            await new Promise((resolve) => setTimeout(resolve, 320));
            toAdd = fresh;
          } else {
            this._localDone = true;
          }
        }
        if (!toAdd.length) {
          const serverItems = await this.fetchServerBatch();
          if (seq !== this._ctxSeq) return;
          toAdd = serverItems.map((p) => Object.assign(cardView(p), { rid: 's_' + (this._srvSeq = (this._srvSeq || 0) + 1) }));
        }
        if (toAdd.length) {
          this.setData({ items: this.data.items.concat(toAdd), loadingMore: false });
        }
      } catch (e) {
        // 网络异常不锁死：下次触底可继续重试
      } finally {
        this.setData({ loadingMore: false });
        this._busy = false;
      }
    },
    open(e) {
      const id = e.currentTarget.dataset.id;
      if (!id) return;
      wx.navigateTo({ url: '/pages/product/product?id=' + encodeURIComponent(id) });
    }
  }
});
