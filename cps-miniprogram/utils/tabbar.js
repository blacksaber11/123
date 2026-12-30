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
  if (!bar || typeof bar.setData !== 'function') return;
  const next = !!hidden;
  // 状态未变化时不重复 setData，减少切 Tab 时的渲染开销
  if (bar.data && !!bar.data.hidden === next) return;
  bar.setData({ hidden: next });
}

/** 页面显示时恢复 tabBar 并同步高亮项 */
function setActive(page, active) {
  const bar = getBar(page);
  if (!bar || typeof bar.setData !== 'function') return;
  const cur = bar.data || {};
  // 高亮与显隐都已是目标状态时跳过 setData，避免每次 onShow 触发无谓重渲染
  if (cur.active === active && cur.hidden === false) return;
  bar.setData({ active: active, hidden: false });
}

module.exports = { setHidden, setActive };
