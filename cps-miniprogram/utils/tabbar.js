/**
 * 自定义 tabBar 显隐控制：
 * 自定义 tabBar 渲染在独立原生层，层级永远高于页面内的弹层；
 * 因此 Tab 页打开底部弹层（协议、订单详情、头像昵称等）时必须先隐藏 tabBar，
 * 关闭弹层后再恢复，避免弹层底部操作按钮被 tabBar 盖住。
 */
function getBar(page) {
  if (!page || typeof page.getTabBar !== 'function') return null;
  try { return page.getTabBar(); } catch (e) { return null; }
}

function setHidden(page, hidden) {
  const bar = getBar(page);
  if (bar && typeof bar.setData === 'function') bar.setData({ hidden: !!hidden });
}

/** 页面显示时恢复 tabBar 并同步高亮项 */
function setActive(page, active) {
  const bar = getBar(page);
  if (bar && typeof bar.setData === 'function') {
    bar.setData({ active: active, hidden: false });
  }
}

module.exports = { setHidden, setActive };
