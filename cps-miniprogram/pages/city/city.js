const location = require('../../utils/location');
const catalog = require('../../utils/catalog');

const HOT_CITIES = [
  '北京市', '上海市', '广州市', '深圳市', '杭州市', '成都市',
  '重庆市', '武汉市', '西安市', '南京市', '苏州市', '天津市',
  '郑州市', '长沙市', '青岛市', '合肥市'
];

function indexOfDistrict(list, name) {
  const i = (list || []).indexOf(name);
  return i >= 0 ? i : 0;
}

Page({
  data: {
    currentLabel: '',
    kw: '',
    hits: [],
    hotCities: [],
    provinces: [],
    provinceIndex: 0,
    cities: [],
    cityIndex: 0,
    districts: [],
    districtIndex: 0,
    pick: { province: '', city: '', district: '' },
    locating: false
  },
  onLoad() {
    const regions = location.REGIONS || [];
    const provinces = regions.map(r => r.province);
    const cur = location.current();
    let provinceIndex = regions.findIndex(r => (r.cities || []).some(c => c.city === cur.city));
    if (provinceIndex < 0) provinceIndex = 0;
    const reg = regions[provinceIndex] || { cities: [] };
    const cities = reg.cities || [];
    let cityIndex = cities.findIndex(c => c.city === cur.city);
    if (cityIndex < 0) cityIndex = 0;
    const cityObj = cities[cityIndex] || { city: '', districts: [] };
    const districts = cityObj.districts || [];
    const districtIndex = indexOfDistrict(districts, cur.district);
    this.regions = regions;
    this.setData({
      provinces,
      provinceIndex,
      cities,
      cityIndex,
      districts,
      districtIndex,
      pick: {
        province: provinces[provinceIndex] || '',
        city: cityObj.city || '',
        district: districts[districtIndex] || ''
      },
      hotCities: HOT_CITIES.map(name => {
        const m = location.cityMeta(name);
        return m ? { city: name, supported: !!m.supported } : null;
      }).filter(Boolean),
      currentLabel: cur.label || cur.city || ''
    });
  },
  onShow() {
    const c = location.current();
    this.setData({ currentLabel: c.label || c.city || '' });
  },
  onKwInput(e) {
    const kw = String((e.detail && e.detail.value) || '').trim();
    if (!kw) { this.setData({ kw: '', hits: [] }); return; }
    const k = kw.toLowerCase();
    const hits = [];
    (this.regions || []).forEach(reg => {
      (reg.cities || []).forEach(ct => {
        const cityHit = (reg.province + ct.city).toLowerCase().indexOf(k) >= 0;
        if (cityHit) {
          hits.push({ key: reg.province + '|' + ct.city, province: reg.province, city: ct.city, district: '', label: ct.city, supported: !!ct.supported });
        }
        (ct.districts || []).forEach(d => {
          const full = (reg.province + ct.city + d).toLowerCase();
          if (full.indexOf(k) >= 0) {
            hits.push({ key: reg.province + '|' + ct.city + '|' + d, province: reg.province, city: ct.city, district: d, label: ct.city + ' · ' + d, supported: !!ct.supported });
          }
        });
      });
    });
    this.setData({ kw, hits: hits.slice(0, 60) });
  },
  clearKw() { this.setData({ kw: '', hits: [] }); },
  selectProvince(e) {
    const idx = Number(e.currentTarget.dataset.index) || 0;
    const reg = (this.regions || [])[idx] || { cities: [] };
    const cities = reg.cities || [];
    const cityObj = cities[0] || { city: '', districts: [] };
    const districts = cityObj.districts || [];
    this.setData({
      provinceIndex: idx, cities, cityIndex: 0, districts, districtIndex: 0,
      pick: { province: reg.province || '', city: cityObj.city || '', district: districts[0] || '' }
    });
  },
  selectCity(e) {
    const idx = Number(e.currentTarget.dataset.index) || 0;
    const cities = this.data.cities || [];
    if (!cities[idx]) return;
    const districts = cities[idx].districts || [];
    this.setData({
      cityIndex: idx, districts, districtIndex: 0,
      pick: { province: this.data.provinces[this.data.provinceIndex] || '', city: cities[idx].city || '', district: districts[0] || '' }
    });
  },
  selectDistrict(e) {
    const idx = Number(e.currentTarget.dataset.index) || 0;
    const districts = this.data.districts || [];
    const d = districts[idx] || '';
    this.setData({
      districtIndex: idx,
      pick: { province: this.data.pick.province || '', city: this.data.pick.city || '', district: d }
    });
  },
  confirmPick() {
    const p = this.data.pick || {};
    if (!p.city) return;
    const meta = location.cityMeta(p.city);
    if (meta && !meta.supported) {
      const loc = location.setManual({ province: p.province, city: p.city, district: p.district });
      wx.showToast({ title: '该城市暂未开通，已为你匹配就近城市：' + loc.city, icon: 'none', duration: 2400 });
      this.finish(loc);
      return;
    }
    const loc = location.setManual({ province: p.province, city: p.city, district: p.district });
    this.finish(loc);
  },
  pickHit(e) {
    const idx = Number(e.currentTarget.dataset.index) || 0;
    const hit = (this.data.hits || [])[idx];
    if (!hit) return;
    const meta = location.cityMeta(hit.city);
    if (meta && !meta.supported) {
      const loc = location.setManual({ province: hit.province, city: hit.city, district: hit.district });
      wx.showToast({ title: '该城市暂未开通，已为你匹配就近城市：' + loc.city, icon: 'none', duration: 2400 });
      this.finish(loc);
      return;
    }
    const loc = location.setManual({ province: hit.province, city: hit.city, district: hit.district });
    this.finish(loc);
  },
  pickHot(e) {
    const city = e.currentTarget.dataset.city;
    if (!city) return;
    const meta = location.cityMeta(city);
    const loc = location.setManual({ province: (meta && meta.province) || '', city, district: '' });
    this.finish(loc);
  },
  /* 使用当前定位（自动匹配最近城市 / 街道） */
  async useCurrentLocation() {
    if (this.data.locating) return;
    this.setData({ locating: true });
    wx.showLoading({ title: '正在定位…', mask: true });
    try {
      let loc = await location.locate(true).catch(() => null);
      if (loc && loc.denied) {
        const auth = await new Promise(resolve => {
          wx.showModal({
            title: '需要位置权限',
            content: loc.privacyDenied
              ? '请先在隐私保护指引中同意使用位置信息，并允许获取位置，才能定位到你所在的区/街道'
              : '开启位置权限后，才能自动匹配你所在街道的外卖、到店套餐、酒店与门票',
            confirmText: '去开启', cancelText: '暂不',
            success: (r) => resolve(!!r.confirm),
            fail: () => resolve(false)
          });
        });
        if (auth) {
          await new Promise(resolve => {
            wx.openSetting({
              success: (s) => resolve(!!(s && s.authSetting && s.authSetting['scope.userLocation'])),
              fail: () => resolve(false)
            });
          });
          loc = await location.locate(true).catch(() => null);
        }
      }
      if (!loc || loc.denied) {
        wx.showToast({ title: '未开启定位权限，可搜索或选择城市', icon: 'none' });
        return;
      }
      if (loc.city) {
        const where = loc.street || loc.district || loc.city;
        wx.showToast({ title: loc.precise ? ('已定位到' + where) : ('已定位到' + loc.city), icon: 'none' });
        this.finish(loc);
      }
    } catch (e) {
      wx.showToast({ title: '定位失败，请检查定位权限', icon: 'none' });
    } finally {
      wx.hideLoading();
      this.setData({ locating: false });
    }
  },
  finish(loc) {
    const c = loc || location.current();
    this.setData({ currentLabel: c.label || c.city || '' });
    try {
      const pages = getCurrentPages();
      const prev = pages.length > 1 ? pages[pages.length - 2] : null;
      if (prev && typeof prev.syncLocLabel === 'function') prev.syncLocLabel();
      if (prev && typeof prev.refresh === 'function') prev.refresh(true);
    } catch (e) { /* 忽略 */ }
    wx.navigateBack({ fail: () => wx.reLaunch({ url: '/pages/index/index' }) });
  }
});
