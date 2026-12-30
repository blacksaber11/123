const TAB_ITEMS = [
  { key: 'home', label: '首页', icon: 'home', url: '/pages/index/index', route: 'pages/index/index' },
  { key: 'promoter', label: '推客中心', icon: 'users', url: '/pages/promoter/promoter', route: 'pages/promoter/promoter' },
  { key: 'orders', label: '订单', icon: 'list', url: '/pages/orders/orders', route: 'pages/orders/orders' },
  { key: 'mine', label: '我的', icon: 'user', url: '/pages/mine/mine', route: 'pages/mine/mine' }
];

// 切 Tab 全局状态：多个自定义 tabBar 实例共享，防止连点重复触发 switchTab 造成卡顿
let switching = false;
let pendingKey = '';
let switchingTimer = null;
let activeBar = null;

function findItem(key) {
  for (let i = 0; i < TAB_ITEMS.length; i++) {
    if (TAB_ITEMS[i].key === key) return TAB_ITEMS[i];
  }
  return null;
}

/** 取当前页面真实路由对应的 tab key（不能只信组件自己的 active，切换失败时会不同步） */
function currentRouteKey() {
  try {
    const pages = typeof getCurrentPages === 'function' ? getCurrentPages() : [];
    const cur = pages[pages.length - 1];
    const route = (cur && cur.route) || '';
    for (let i = 0; i < TAB_ITEMS.length; i++) {
      if (TAB_ITEMS[i].route === route) return TAB_ITEMS[i].key;
    }
    return '';
  } catch (e) { return ''; }
}

function clearSwitchingTimer() {
  if (switchingTimer) { clearTimeout(switchingTimer); switchingTimer = null; }
}

/** 当前切换结束：若期间用户又点了别的 Tab，继续切到最后一个目标 */
function flushPending() {
  if (!pendingKey) return;
  const key = pendingKey;
  pendingKey = '';
  if (currentRouteKey() === key) return;
  const item = findItem(key);
  if (!item) return;
  doSwitch(item);
}

function doSwitch(item) {
  switching = true;
  clearSwitchingTimer();
  // 兜底：极端情况下回调未触发时释放状态，避免一直吃不到点击
  switchingTimer = setTimeout(() => {
    switchingTimer = null;
    switching = false;
    flushPending();
  }, 1200);
  wx.switchTab({
    url: item.url,
    fail: () => {
      // 不再用 reLaunch 整页重建（会明显卡顿）；恢复真实高亮，下次点击即可重试
      const realKey = currentRouteKey();
      if (realKey && activeBar && typeof activeBar.setData === 'function') {
        activeBar.setData({ active: realKey });
      }
    },
    complete: () => {
      switching = false;
      clearSwitchingTimer();
      flushPending();
    }
  });
}

Component({
  data: {
    active: 'home',
    hidden: false,
    items: TAB_ITEMS
  },
  lifetimes: {
    attached() {
      this.syncActiveByRoute();
    }
  },
  pageLifetimes: {
    show() {
      this.syncActiveByRoute();
    }
  },
  methods: {
    syncActiveByRoute() {
      const key = currentRouteKey();
      if (key && key !== this.data.active) this.setData({ active: key });
    },
    go(e) {
      const key = (e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.key) || '';
      const item = findItem(key);
      if (!item) return;
      activeBar = this;
      const curKey = currentRouteKey();
      if (curKey === key) {
        // 已在目标 Tab：纠正高亮，并回到顶部作为点击反馈（避免“点了没反应”）
        if (this.data.active !== key) this.setData({ active: key });
        try { if (wx.pageScrollTo) wx.pageScrollTo({ scrollTop: 0, duration: 180 }); } catch (err) { /* 忽略 */ }
        return;
      }
      // 立即高亮目标 Tab，给出反馈
      if (this.data.active !== key) this.setData({ active: key });
      // 正在切换时只记录最后一次目标，等当前切换完成后再执行，连点不卡顿也不丢点击
      if (switching) { pendingKey = key; return; }
      doSwitch(item);
    }
  }
});
