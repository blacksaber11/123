const nav = require('../../utils/nav');

Component({
  properties: {
    active: { type: String, value: 'home' }
  },
  data: {
    items: [
      { key: 'home', label: '首页', icon: 'home', url: '/pages/index/index' },
      { key: 'promoter', label: '推客中心', icon: 'users', url: '/pages/promoter/promoter' },
      { key: 'orders', label: '订单', icon: 'list', url: '/pages/orders/orders' },
      { key: 'mine', label: '我的', icon: 'user', url: '/pages/mine/mine' }
    ]
  },
  methods: {
    go(e) {
      const key = e.currentTarget.dataset.key;
      if (!key || key === this.data.active) return;
      const items = this.data.items;
      const currentIndex = items.findIndex(x => x.key === this.data.active);
      const targetIndex = items.findIndex(x => x.key === key);
      const item = items[targetIndex];
      if (!item || !item.url) return;
      const direction = currentIndex >= 0 && targetIndex < currentIndex ? 'left' : 'right';
      nav.tab(item.url, direction);
    }
  }
});
