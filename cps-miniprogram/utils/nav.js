/**
 * 保留页面栈的跳转：优先 navigateTo，让左上角保持“返回键”，支持左滑/点击返回上一页。
 * 若上一页就是目标页（无参数时），直接 navigateBack，避免重复入栈。
 */
function push(url) {
  if (!url) return;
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
 * 底部四个 Tab 的方向切换：
 * - 点击当前 Tab 左侧的 Tab：新页面从左侧滑入覆盖（slide-in-left）
 * - 点击当前 Tab 右侧的 Tab：新页面从右侧滑入覆盖（slide-in-right）
 * - 左切且上一页正是目标页时优先 navigateBack，保持视觉方向一致并减少页面栈堆积
 */
function tab(url, direction) {
  if (!url) return;
  const pages = typeof getCurrentPages === 'function' ? getCurrentPages() : [];
  const target = String(url).split('?')[0].replace(/^\//, '');
  const prev = pages.length > 1 ? pages[pages.length - 2] : null;
  if (direction === 'left' && prev && prev.route === target && String(url).indexOf('?') < 0) {
    wx.navigateBack({ delta: 1 });
    return;
  }
  if (pages.length >= 8) {
    wx.redirectTo({ url, fail: () => wx.reLaunch({ url }) });
    return;
  }
  wx.navigateTo({
    url,
    animationType: direction === 'left' ? 'slide-in-left' : 'slide-in-right',
    animationDuration: 260,
    fail: () => wx.redirectTo({ url, fail: () => wx.reLaunch({ url }) })
  });
}

module.exports = { push, tab };
