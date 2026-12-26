/**
 * 普通页面保留页面栈；底部四个 Tab 为原生 tabBar 页面，统一使用 wx.switchTab 切换。
 */
const TAB_ROUTES = {
  'pages/index/index': 1,
  'pages/promoter/promoter': 1,
  'pages/orders/orders': 1,
  'pages/mine/mine': 1
};

function tabRoute(url) {
  return String(url || '').split('?')[0].replace(/^\//, '');
}

function isTab(url) {
  return !!TAB_ROUTES[tabRoute(url)];
}

function push(url) {
  if (!url) return;
  // 跳转目标是底部 Tab 页时必须走 switchTab，避免 navigateTo/redirectTo 失败或产生左上角“首页”按钮
  if (isTab(url)) {
    const raw = String(url);
    const idx = raw.indexOf('?');
    if (idx >= 0) {
      // switchTab 不支持 query，暂存参数由目标 Tab 页 onShow 消费（如推客中心 ?open=1）
      try {
        const app = getApp();
        if (app && app.globalData) {
          app.globalData.tabPendingQuery = { route: tabRoute(raw), query: raw.slice(idx + 1) };
        }
      } catch (e) { /* 忽略暂存失败 */ }
    }
    tab(url);
    return;
  }
  const pages = typeof getCurrentPages === 'function' ? getCurrentPages() : [];
  const target = String(url).split('?')[0].replace(/^\//, '');
  const prev = pages.length > 1 ? pages[pages.length - 2] : null;
  if (prev && prev.route === target && String(url).indexOf('?') < 0) {
    wx.navigateBack({ delta: 1 });
    return;
  }
  wx.navigateTo({
    url,
    fail: () => wx.redirectTo({ url, fail: () => wx.reLaunch({ url }) })
  });
}

/**
 * 底部四个 Tab 使用原生 switchTab 切换，页面实例复用、不产生返回/首页按钮。
 */
function tab(url) {
  if (!url) return;
  const path = '/' + tabRoute(url);
  wx.switchTab({ url: path, fail: () => wx.reLaunch({ url: path }) });
}

/** 读取并清除 switchTab 前暂存的 query 参数 */
function consumePendingQuery(url) {
  const route = tabRoute(url);
  try {
    const app = getApp();
    const p = app && app.globalData && app.globalData.tabPendingQuery;
    if (!p || p.route !== route) return null;
    app.globalData.tabPendingQuery = null;
    const out = {};
    String(p.query || '').split('&').forEach(kv => {
      if (!kv) return;
      const i = kv.indexOf('=');
      const k = i >= 0 ? kv.slice(0, i) : kv;
      const v = i >= 0 ? kv.slice(i + 1) : '';
      try { out[decodeURIComponent(k)] = decodeURIComponent(v); } catch (e) { out[k] = v; }
    });
    return out;
  } catch (e) { return null; }
}

module.exports = { push, tab, consumePendingQuery, isTab };
