const TAB_ITEMS = [
  { key: 'home', label: '首页', icon: 'home', url: '/pages/index/index', route: 'pages/index/index' },
  { key: 'promoter', label: '推客中心', icon: 'users', url: '/pages/promoter/promoter', route: 'pages/promoter/promoter' },
  { key: 'orders', label: '订单', icon: 'list', url: '/pages/orders/orders', route: 'pages/orders/orders' },
  { key: 'mine', label: '我的', icon: 'user', url: '/pages/mine/mine', route: 'pages/mine/mine' }
];

Component({
  data: {
    active: 'home',
    hidden: false,
    items: TAB_ITEMS
  },
  lifetimes: {
    attached() { this.syncActiveByRoute(); }
  },
  pageLifetimes: {
    show() { this.syncActiveByRoute(); }
  },
  methods: {
    syncActiveByRoute() {
      try {
        const pages = typeof getCurrentPages === 'function' ? getCurrentPages() : [];
        const cur = pages[pages.length - 1];
        const route = (cur && cur.route) || '';
        const hit = TAB_ITEMS.find(x => x.route === route);
        if (hit && hit.key !== this.data.active) this.setData({ active: hit.key });
      } catch (e) { /* 路由读取失败时保持当前高亮 */ }
    },
    go(e) {
      const key = e.currentTarget.dataset.key;
      if (!key || key === this.data.active) return;
      const item = TAB_ITEMS.find(x => x.key === key);
      if (!item) return;
      this.setData({ active: key });
      wx.switchTab({
        url: item.url,
        fail: () => wx.reLaunch({ url: item.url })
      });
    }
  }
});
