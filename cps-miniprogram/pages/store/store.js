const catalog = require('../../utils/catalog');
const API = require('../../utils/api');
const share = require('../../utils/share');

function moneyText(n) {
  const v = Number(n) || 0;
  return v.toFixed(v % 1 === 0 ? 0 : 1);
}

function safeDecode(v) {
  try { return decodeURIComponent(String(v || '')); } catch (e) { return String(v || ''); }
}

Page({
  data: {
    loading: true,
    store: null,
    pkgs: [],
    scene: 'groupbuy',
    platform: ''
  },
  onLoad(options) {
    share.init(this, options);
    const q = options || {};
    this.scene = q.scene || 'groupbuy';
    this.sid = q.sid ? safeDecode(q.sid) : '';
    this.name = q.name ? safeDecode(q.name) : '';
    this.platform = q.platform ? safeDecode(q.platform) : '';
    this.setData({ scene: this.scene, platform: this.platform });
    if (wx.setNavigationBarTitle) wx.setNavigationBarTitle({ title: this.name ? this.name.slice(0, 16) : '门店详情' });
    this._offUpdate = catalog.onUpdate(() => this.refresh());
  },
  onUnload() {
    if (typeof this._offUpdate === 'function') this._offUpdate();
  },
  async onShow() {
    try { await catalog.load(false); } catch (e) { /* 使用已缓存目录 */ }
    this.refresh();
  },
  refresh() {
    const scene = this.scene || 'groupbuy';
    let all = catalog.searchProducts('', scene);
    if (this.platform) all = all.filter(p => p.platform === this.platform);
    let hits = all.filter(p => {
      const sid = catalog.storeIdOf(p);
      return (this.sid && sid === this.sid) || (this.name && p.storeName === this.name);
    });
    if (!hits.length && this.name) {
      hits = catalog.searchProducts('', scene).filter(p => p.storeName === this.name);
    }
    if (!hits.length) {
      this.setData({ loading: false, store: null, pkgs: [] });
      return;
    }
    const stores = catalog.wmStores(hits, { scene, seed: 1 });
    const store = stores.find(s => s.sid === this.sid) || stores[0];
    const rawById = {};
    hits.forEach(p => { if (p && p.id) rawById[p.id] = p; });
    const pkgs = (store.allPkgs || store.pkgs || []).map(p => {
      const raw = rawById[p.id] || {};
      return Object.assign({}, p, {
        priceText: p.priceText || moneyText(p.price),
        origPriceText: p.origPriceText || moneyText(p.origPrice),
        validity: raw.validity || '',
        sold: raw.sold || p.sold || '',
        tags: (raw.tags || []).slice(0, 3),
        beansText: p.beansText || catalog.beanBadgeText(raw),
        shareText: p.shareText || catalog.shareBadgeText(raw)
      });
    });
    this.setData({
      loading: false,
      scene,
      platform: store.platform || this.platform || '',
      store: Object.assign({}, store, { pkgs, allPkgs: pkgs }),
      pkgs
    });
  },
  openPkg(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    wx.navigateTo({ url: '/pages/product/product?id=' + encodeURIComponent(id) });
  },
  backList() {
    wx.navigateBack({ delta: 1 });
  },
  onShareAppMessage() {
    const st = this.data.store;
    const title = st ? (st.name + (st.pkgs[0] && st.pkgs[0].discountText ? ' · ' + st.pkgs[0].discountText : '') + ' 到店/外卖套餐优惠') : '门店套餐优惠';
    return share.friend(this, {
      title,
      path: '/pages/store/store?scene=' + encodeURIComponent(this.scene) + '&sid=' + encodeURIComponent(this.sid) + '&name=' + encodeURIComponent(this.name) + '&platform=' + encodeURIComponent(this.platform || '')
    });
  },
  onShareTimeline() {
    const st = this.data.store;
    const title = st ? (st.name + (st.pkgs[0] && st.pkgs[0].discountText ? ' · ' + st.pkgs[0].discountText : '') + ' 到店/外卖套餐优惠') : '门店套餐优惠';
    return share.timeline(this, {
      title,
      query: { scene: this.scene, sid: this.sid, name: this.name, platform: this.platform || '' }
    });
  }
});
