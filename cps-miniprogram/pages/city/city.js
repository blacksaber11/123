/**
 * 定位页（不申请微信位置权限）：
 * 1) 省 / 市 / 区三级滚轮选择所在区县；
 * 2) 手动填写详细地址（小区 / 商场 / 街道），输入后由服务端调用高德 Web 服务解析出精确坐标；
 * 3) 点保存按解析出的位置生效，首页 / 场景页 / 搜索页据此推荐附近优惠。
 * 地址解析失败时降级为所选区县 / 城市级保存（不携带坐标，不伪造距离）。
 */
const location = require('../../utils/location');
const share = require('../../utils/share');

const RESOLVE_DEBOUNCE = 600;

function pickKey(pick, name) {
  const p = pick || {};
  return [p.province || '', p.city || '', p.district || '', name || ''].join('|');
}

function selectedText(pick) {
  const p = pick || {};
  return [p.province, p.city, p.district].filter(Boolean).join(' · ');
}

Page({
  data: {
    provinces: [],
    cities: [],
    districts: [],
    ready: false,
    pickerValue: [0, 0, 0],
    pick: { province: '', city: '', district: '' },
    pickedText: '',
    manualName: '',
    resolving: false,
    resolveText: '',
    resolveState: '', // '' | ok | fail
    history: []
  },
  onLoad() {
    share.init(this);
    this.regions = location.REGIONS || [];
    this._resolveSeq = 0;
    this._timer = null;
    this._resolved = null;
    this._saving = false;
    const cur = location.current();
    this.initPicker(cur);
    this.loadHistory();
    const detail = String((cur && (cur.community || cur.street)) || '').trim().slice(0, 48);
    if (detail) {
      this.setData({ manualName: detail }, () => this.scheduleResolve());
    }
  },
  loadHistory() {
    let list = [];
    try { list = location.history() || []; } catch (e) { list = []; }
    this.setData({ history: list });
  },
  /** 点击历史定位记录：直接切换为该地址并返回上一页 */
  pickHistory(e) {
    const idx = Number(e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.index);
    const item = (this.data.history || [])[idx];
    if (!item) return;
    const loc = location.applyHistory(item);
    wx.showToast({
      title: '已切换到：' + String(loc.shortLabel || loc.label || loc.city || '').slice(0, 18),
      icon: 'none',
      duration: 1800
    });
    try {
      const pages = getCurrentPages();
      const prev = pages.length > 1 ? pages[pages.length - 2] : null;
      if (prev && typeof prev.syncLocLabel === 'function') prev.syncLocLabel();
      // 切回已选过/已缓存的位置：不强制重新全量加载，直接复用本地城市快照并后台增量更新
      if (prev && typeof prev.refresh === 'function') prev.refresh(false);
    } catch (err) { /* 忽略 */ }
    wx.navigateBack({ fail: () => wx.reLaunch({ url: '/pages/index/index' }) });
  },
  onUnload() {
    this._resolveSeq = (this._resolveSeq || 0) + 1;
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
  },
  initPicker(loc) {
    const cur = loc || {};
    const regions = this.regions || [];
    const provinces = regions.map(r => r.province);
    // 优先按省份 + 城市同时匹配，避免只按城市名/默认索引导致省份滚轮停在北京市
    let pIdx = -1;
    if (cur.province) {
      pIdx = regions.findIndex(r => r.province === cur.province && (r.cities || []).some(c => c.city === cur.city));
    }
    if (pIdx < 0) pIdx = regions.findIndex(r => (r.cities || []).some(c => c.city === cur.city));
    if (pIdx < 0 && cur.province) pIdx = regions.findIndex(r => r.province === cur.province);
    if (pIdx < 0) pIdx = 0;
    const reg = regions[pIdx] || { cities: [] };
    const cities = reg.cities || [];
    let cIdx = cities.findIndex(c => c.city === cur.city);
    if (cIdx < 0) cIdx = 0;
    const cityObj = cities[cIdx] || { city: '', districts: [] };
    const districts = cityObj.districts || [];
    const dIdx = Math.max(0, districts.indexOf(cur.district || ''));
    const pick = {
      province: reg.province || '',
      city: cityObj.city || '',
      district: districts[dIdx] || ''
    };
    // 先关闭滚轮、写入完整地区数组与索引后再挂载 picker-view，避免首帧滚轮停在第一项（北京）
    this.setData({
      ready: false,
      provinces, cities, districts,
      pickerValue: [pIdx, cIdx, dIdx],
      pick,
      pickedText: selectedText(pick)
    }, () => {
      this.setData({ ready: true });
    });
  },
  bindPickerChange(e) {
    const val = (e && e.detail && e.detail.value) || [];
    const regions = this.regions || [];
    let pIdx = Number(val[0]) || 0;
    if (pIdx < 0 || pIdx >= regions.length) pIdx = 0;
    const reg = regions[pIdx] || { cities: [] };
    const cities = reg.cities || [];
    let cIdx = Number(val[1]) || 0;
    if (cIdx < 0 || cIdx >= cities.length) cIdx = 0;
    const cityObj = cities[cIdx] || { city: '', districts: [] };
    const districts = cityObj.districts || [];
    let dIdx = Number(val[2]) || 0;
    if (dIdx < 0 || dIdx >= districts.length) dIdx = 0;
    const pick = {
      province: reg.province || '',
      city: cityObj.city || '',
      district: districts[dIdx] || ''
    };
    this.invalidateResolved();
    this.setData({
      cities,
      districts,
      pickerValue: [pIdx, cIdx, dIdx],
      pick,
      pickedText: selectedText(pick)
    }, () => this.scheduleResolve());
  },
  /** 地址或区县变化后作废已解析结果并停止在途请求 */
  invalidateResolved() {
    this._resolveSeq = (this._resolveSeq || 0) + 1;
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    this._resolved = null;
    if (this.data.resolving || this.data.resolveText) {
      this.setData({ resolving: false, resolveText: '', resolveState: '' });
    }
  },
  onManualInput(e) {
    const manualName = String((e && e.detail && e.detail.value) || '').slice(0, 48);
    this.invalidateResolved();
    this.setData({ manualName }, () => this.scheduleResolve());
  },
  onManualConfirm() {
    this.resolveNow();
  },
  /** 输入停顿后自动预解析，保存前已能看到解析出的位置 */
  scheduleResolve() {
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    const name = String(this.data.manualName || '').trim();
    const p = this.data.pick || {};
    if (!p.city || name.length < 2) {
      this.invalidateResolved();
      return;
    }
    this._timer = setTimeout(() => {
      this._timer = null;
      this.resolveNow();
    }, RESOLVE_DEBOUNCE);
  },
  /** 调服务端高德解析详细地址坐标；同一地址复用结果 */
  async resolveNow() {
    const name = String(this.data.manualName || '').trim();
    const p = this.data.pick || {};
    if (!p.city || !name) return null;
    const key = pickKey(p, name);
    if (this._resolved && this._resolved.key === key) return this._resolved.data;
    const seq = ++this._resolveSeq;
    this.setData({ resolving: true, resolveText: '', resolveState: '' });
    let data = null;
    try { data = await location.resolveAddress(name, p.city); } catch (err) { data = null; }
    if (seq !== this._resolveSeq) return null;
    if (!data) {
      this._resolved = null;
      this.setData({
        resolving: false,
        resolveState: 'fail',
        resolveText: '暂未解析到该地址，保存时将按所选区县定位'
      });
      return null;
    }
    this._resolved = { key, data };
    this.setData({
      resolving: false,
      resolveState: 'ok',
      resolveText: '已定位：' + (data.label || [data.city, data.district, data.community].filter(Boolean).join(' · '))
    });
    return data;
  },
  async saveLocation() {
    if (this._saving) return;
    const p = this.data.pick || {};
    if (!p.city) {
      wx.showToast({ title: '请先选择省市区', icon: 'none' });
      return;
    }
    const name = String(this.data.manualName || '').trim();
    if (!name) {
      wx.showToast({ title: '请填写详细地址，例如小区、商场或街道', icon: 'none' });
      return;
    }
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    this._saving = true;
    let resolved = null;
    try { resolved = await this.resolveNow(); } catch (err) { resolved = null; }
    this._saving = false;
    let loc = null;
    if (resolved) {
      loc = location.setManual({
        province: resolved.province || p.province,
        city: resolved.city || p.city,
        district: resolved.district || p.district,
        keepDistrict: true,
        name: resolved.community || name,
        community: resolved.community || name,
        address: resolved.address || '',
        lat: resolved.lat,
        lng: resolved.lng,
        accuracy: resolved.accuracy || 'poi',
        source: 'manual_poi'
      });
    } else {
      loc = location.setManual({
        province: p.province,
        city: p.city,
        district: p.district,
        keepDistrict: true,
        name,
        community: name,
        accuracy: p.district ? 'district' : 'city',
        source: p.district ? 'manual_district' : 'manual_city'
      });
    }
    const title = resolved
      ? ('已定位：' + (loc.community || loc.street || loc.district || loc.city))
      : ('地址未解析，已按' + (loc.district || loc.city) + '保存');
    wx.showToast({ title, icon: 'none', duration: 2000 });
    try {
      const pages = getCurrentPages();
      const prev = pages.length > 1 ? pages[pages.length - 2] : null;
      if (prev && typeof prev.syncLocLabel === 'function') prev.syncLocLabel();
      // 保存位置后走非强制刷新：同城复用已有目录走增量，已缓存城市用首屏快照秒开
      if (prev && typeof prev.refresh === 'function') prev.refresh(false);
    } catch (e) { /* 忽略 */ }
    wx.navigateBack({ fail: () => wx.reLaunch({ url: '/pages/index/index' }) });
  },
  onShareAppMessage() { return share.friend(this, { title: '算利聚合 · 选择所在城市' }); },
  onShareTimeline() { return share.timeline(this, { title: '算利聚合 · 选择所在城市' }); }
});
