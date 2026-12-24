const catalog = require('../../utils/catalog');
const API = require('../../utils/api');
const ecReco = require('../../utils/ecReco');
const userProfile = require('../../utils/userProfile');

const BATCH = 8;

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
    afterText: netPrice > 0 && netPrice < priceNum ? ('返后约 ¥' + (Math.round(netPrice * 100) / 100)) : ''
  };
}

Component({
  options: { addGlobalClass: true },
  properties: {
    // 所在页面标识：orders / mine / promoter / search，不同页面推荐不同商品
    pageKey: { type: String, value: 'mine' },
    // 搜索页每次搜索传入新的轮换种子，保证额外追加的“猜你喜欢”不重复
    seed: {
      type: Number,
      value: 0,
      observer() {
        this._offset = 0;
        this._busy = false;
        if (this._ready) this.refresh();
      }
    },
    // 商品详情页传入当前商品 id，推荐中排除当前商品本身
    excludeId: { type: String, value: '' }
  },
  data: {
    items: [],
    loading: true,
    loadingMore: false,
    bounce: false,
    isEmployee: false
  },
  lifetimes: {
    attached() {
      this._offset = 0;
      this._busy = false;
      this._ready = false;
      this._off = catalog.onUpdate(() => this.refresh());
      this.load();
    },
    detached() {
      if (this._off) { this._off(); this._off = null; }
    }
  },
  pageLifetimes: {
    show() {
      if (!this._ready) return;
      const stamp = userProfile.get().updatedAt || 0;
      if (stamp !== this._profileStamp) this.refresh();
    }
  },
  methods: {
    async load() {
      try { await catalog.load(false); } catch (e) { /* 网络异常时保留已有数据 */ }
      this.refresh();
    },
    pick(offset) {
      const list = this.data.pageKey === 'search'
        ? ecReco.recommendSearchPage(offset, BATCH, this.data.seed)
        : ecReco.recommendPage(this.data.pageKey, offset, BATCH);
      const ex = String(this.data.excludeId || '').trim();
      if (!ex) return list;
      const filtered = (list || []).filter(p => p && p.id !== ex);
      return filtered.length ? filtered : (list || []);
    },
    refresh() {
      // 首次加载或目录更新：重置从第 0 条开始
      const items = this.pick(0).map((p, i) => Object.assign(cardView(p), { rid: 'r_' + i }));
      this._offset = BATCH;
      this._ready = true;
      this._profileStamp = userProfile.get().updatedAt || 0;
      this.setData({ items, loading: false, loadingMore: false, bounce: false, isEmployee: API.isEmployee() });
    },
    openPref() {
      wx.navigateTo({ url: '/pages/sub/sub?type=settings' });
    },
    /** 页面 onReachBottom 调用：不停追加下一批新商品，永不显示“到头” */
    loadMore() {
      if (this._busy) return;
      this._busy = true;
      if (this._bounceTimer) clearTimeout(this._bounceTimer);
      this.setData({ loadingMore: true, bounce: true });
      this._bounceTimer = setTimeout(() => {
        this._bounceTimer = null;
        this.setData({ bounce: false });
      }, 480);
      setTimeout(() => {
        const next = this.pick(this._offset).map((p, i) => Object.assign(cardView(p), { rid: 'r_' + (this._offset + i) }));
        const have = new Set(this.data.items.map(x => x.id));
        const fresh = next.filter(x => !have.has(x.id));
        const batch = fresh.length ? fresh : next;
        this._offset += BATCH;
        this.setData({ items: this.data.items.concat(batch), loadingMore: false });
        this._busy = false;
      }, 320);
    },
    open(e) {
      const id = e.currentTarget.dataset.id;
      if (!id) return;
      wx.navigateTo({ url: '/pages/product/product?id=' + encodeURIComponent(id) });
    }
  }
});
