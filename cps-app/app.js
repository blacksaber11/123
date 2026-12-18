/* 启动：先加载会话与真实商品/活动数据，失败时自动回退本地演示数据 */
(async function () {
  App.load();
  if (!location.hash) location.replace('#/login');
  window.addEventListener('hashchange', () => App.render());
  if (window.CPS_API) await App.loadRemoteData({ silent: true });
  App.render();
})();
