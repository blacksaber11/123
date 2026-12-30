// 页面快照缓存：跳转进入页面时先用上次成功渲染的数据秒开（SWR），再后台静默刷新最新状态，避免“空白页等加载”
const PREFIX = 'cps_page_cache_v1_';
const mem = {};
const MAX_AGE_MS = 7 * 24 * 3600 * 1000;

function get(key) {
  const k = String(key || '');
  if (!k) return null;
  if (Object.prototype.hasOwnProperty.call(mem, k)) return mem[k] && mem[k].data ? mem[k].data : null;
  try {
    const rec = wx.getStorageSync(PREFIX + k);
    if (rec && typeof rec === 'object' && rec.data && (Date.now() - Number(rec.ts || 0) < MAX_AGE_MS)) {
      mem[k] = rec;
      return rec.data;
    }
  } catch (e) { /* 忽略缓存异常 */ }
  return null;
}

function set(key, data) {
  const k = String(key || '');
  if (!k || !data) return;
  const rec = { ts: Date.now(), data };
  mem[k] = rec;
  // 异步落盘：快照体积较大，同步写入会卡住 JS 线程（点击跳转变慢），失败时仅保留内存缓存
  try {
    if (typeof wx.setStorage === 'function') {
      wx.setStorage({ key: PREFIX + k, data: rec, fail() {} });
      return;
    }
    wx.setStorageSync(PREFIX + k, rec);
  } catch (e) { /* 超出存储上限时仅保留内存缓存 */ }
}

function remove(key) {
  const k = String(key || '');
  if (!k) return;
  delete mem[k];
  try { wx.removeStorageSync(PREFIX + k); } catch (e) { /* 忽略 */ }
}

module.exports = { get, set, remove };
