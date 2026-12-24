const catalog = require('../../utils/catalog');
const API = require('../../utils/api');
const reco = require('../../utils/reco');
const location = require('../../utils/location');
const nav = require('../../utils/nav');

function money(n) {
  const v = Number(n) || 0;
  return v.toFixed(v % 1 === 0 ? 0 : 1);
}

// 首页每个分组只渲染首屏少量商品（美团式：首屏小数据 + 查看更多分页加载），
// 避免单次 setData 超过微信 1MB 上限导致整页无商品。
const HOME_PREVIEW = 6;
// 大牌推荐：一个品牌一个窗口，按大品牌到小品牌（同层级佣金优先）排序，首页默认展示 8 个（4 列 × 2 行不留空位）
const HOME_BRAND_PREVIEW = 8;

function cardView(p) {
  const priceNum = Number(p.price) || 0;
  const origNum = Number(p.origPrice) || 0;
  const saved = Math.max(0, origNum - priceNum);
  const beans = Number(p.estimateBeans) || 0;
  const netPrice = beans > 0 ? Math.max(0, priceNum - beans / 100) : 0;
  const metaBits = [
    p.rating ? '★ ' + p.rating : '',
    p.distanceText || (p.scene === 'waimai' && p.deliveryDuration ? '约' + p.deliveryDuration + '分钟' : ''),
    p.sold ? '已售 ' + p.sold : ''
  ].filter(Boolean);
  return {
    id: p.id, scene: p.scene, title: p.title || '', spec: p.spec || '',
    imageUrl: p.imageUrl || '',
    storeName: p.storeName || p.hotelName || p.brand || '',
    metaText: metaBits.length ? metaBits.slice(0, 2).join(' · ') : (p.spec || ''),
    price: money(priceNum),
    origPrice: money(origNum),
    hasSave: saved > 0,
    emoji: p.emoji, bg: p.bg,
    beansText: catalog.beanBadgeText(p),
    shareText: catalog.shareBadgeText(p),
    afterText: netPrice > 0 && netPrice < priceNum ? ('返后约 ¥' + (Math.round(netPrice * 100) / 100)) : '',
    saved: saved > 0 ? saved.toFixed(1) : ''
  };
}

Page({
  data: {
    notice: '',
    city: '南京市',
    cityName: '南京市',
    cityPrecise: false,
    locating: false,
    stateText: '未开通推客',
    scenes: [],
    groups: [],
    platforms: [],
    platform: '',
    loading: true,
    offline: false,
    offlineReason: '',
    opened: false,
    loggedIn: false,
    isEmployee: false,
    userNick: '',
    userAvatar: '',
    unreadCount: 0,
    showProfile: false,
    profileNick: '',
    profileAvatar: '',
    profileSaving: false
  },
  onLoad(query) {
    if (query && query.inviteCode) API.setPendingInvite(query.inviteCode);
    // 本地列表稳定打散 seed：页面生命周期内固定，避免每次重绘顺序乱闪
    this._localSeed = Math.floor(Math.random() * 997) + 1;
    this.syncLocLabel();
    this.setData({ scenes: this.buildScenes() });
    // 本地缓存秒开 / 首页兜底 / 增量同步完成时都会触发重绘，首屏不必等待全量目录下载
    this._offUpdate = catalog.onUpdate(() => { this.applyFeed(); });
  },
  onUnload() {
    if (this._offUpdate) { this._offUpdate(); this._offUpdate = null; }
  },
  onShow() {
    const app = getApp();
    if (app && app.globalData) app.globalData.homeSeq = (app.globalData.homeSeq || 0) + 1;
    this.syncLocLabel();
    this.refresh(false);
    this.ensureLocated();
    this.refreshUnread();
  },
  async refreshUnread() {
    if (!API.token) { if (this.data.unreadCount) this.setData({ unreadCount: 0 }); return; }
    try {
      const n = await API.unreadCount();
      if (n !== this.data.unreadCount) this.setData({ unreadCount: n });
    } catch (e) { /* 未读数量失败不打断首页 */ }
  },
  goNotifications() {
    if (!this.data.loggedIn) { this.goLogin(); return; }
    wx.navigateTo({ url: '/pages/notifications/notifications' });
  },
  buildScenes() {
    const list = catalog.orderedScenes ? catalog.orderedScenes() : catalog.SCENES;
    return list.map(s => ({
      key: s.key, name: s.name, icon: s.icon, iconColor: s.iconColor || 'ink2',
      image: s.image || `/assets/scene-icons/${s.key}.png`,
      color: s.color, ink: s.ink
    }));
  },
  /* 同步顶部定位标签：精确到街道时显示「区 · 街道」，完整标签在城市页展示，避免被截断只看到市名 */
  syncLocLabel() {
    const c = location.current();
    this.setData({ city: c.shortLabel || c.label || c.city, cityName: c.city || '', cityPrecise: !!c.precise });
  },
  /* 首次进入或缓存过期时调起定位：定位接口 → 服务端逆地理到街道（失败按全国城市坐标就近匹配）→ 重新加载附近商品 */
  async ensureLocated() {
    if (this._locating) return;
    const c = location.cached();
    const freshOk = c && c.updatedAt && (Date.now() - c.updatedAt < 30 * 60 * 1000)
      && (c.manual || c.source === 'ip' || (c.lat !== undefined && c.lat !== null && !c.denied));
    if (freshOk) return;
    if (c && c.denied && Date.now() - c.updatedAt < 30 * 60 * 1000) {
      if (!this._deniedTip) {
        this._deniedTip = true;
        wx.showToast({ title: '未开启定位，当前展示默认城市，可点顶部选择城市', icon: 'none', duration: 2600 });
      }
      return;
    }
    this._locating = true;
    this.setData({ locating: true });
    try {
      const loc = await location.locate(false).catch(() => null);
      if (loc && loc.city) {
        this.setData({ city: loc.shortLabel || loc.label || loc.city, cityName: loc.city, cityPrecise: !!loc.precise });
        if (loc.denied && !this._deniedTip) {
          this._deniedTip = true;
          wx.showToast({ title: '未开启定位，当前展示默认城市，可点顶部选择城市', icon: 'none', duration: 2600 });
        }
        await this.refresh(true);
      }
    } finally {
      this._locating = false;
      this.setData({ locating: false });
    }
  },
  async refresh(force) {
    const locNow = location.current();
    const prevCity = this.data.cityName || '';
    const cityChanged = !!(locNow && locNow.city && prevCity && locNow.city !== prevCity);
    const patch = {
      loading: cityChanged || (this.data.groups || []).length === 0,
      loadingText: `正在加载${(locNow && locNow.city) || this.data.cityName || '当前城市'}优惠…`
    };
    if (cityChanged) {
      // 切换城市：先清空旧城市内容并展示加载进度，避免短暂展示错城市商品或空页面无反馈
      patch.groups = [];
      patch.city = locNow.shortLabel || locNow.label || locNow.city;
      patch.cityName = locNow.city;
      patch.cityPrecise = !!locNow.precise;
    }
    this.setData(patch);
    const st = await catalog.load(!!force);
    const scenes = this.buildScenes();
    const opened = !!st.opened;
    const u = st.user || API.user || null;
    const loggedIn = !!(API.token && u);
    const isEmployee = API.isEmployee();
    this.setData({
      notice: st.notice || catalog.NOTICE_DEFAULT,
      scenes,
      loading: false,
      loadingText: '',
      offline: !!st.offline,
      offlineReason: st.offlineReason || '',
      opened: isEmployee ? false : opened,
      loggedIn,
      isEmployee,
      userNick: (u && u.nickname) || '',
      userAvatar: (u && u.avatar) || '',
      stateText: isEmployee ? '员工账号' : (opened ? '已开通推客' : '未开通推客')
    });
    this.applyFeed();
    if (loggedIn) { this.maybePromptProfile(u); this.refreshUnread(); }
  },
  /** 已登录但仍是默认“微信用户”或没有头像时，弹窗引导获取微信头像与昵称 */
  maybePromptProfile(user) {
    if (!user || !API.token) return;
    const nick = String(user.nickname || '').trim();
    const avatar = String(user.avatar || '').trim();
    const incomplete = !nick || nick === '微信用户' || !avatar;
    if (!incomplete || this._profilePrompted) return;
    this._profilePrompted = true;
    this._avatarBase64 = '';
    this.setData({
      showProfile: true,
      profileNick: nick && nick !== '微信用户' ? nick : '',
      profileAvatar: avatar || ''
    });
  },
  onProfileNickInput(e) {
    this.setData({ profileNick: (e && e.detail && e.detail.value) || '' });
  },
  onChooseAvatar(e) {
    const tmp = e && e.detail && e.detail.avatarUrl;
    if (!tmp) return;
    const readBase64 = (filePath) => {
      try {
        wx.getFileSystemManager().readFile({
          filePath,
          encoding: 'base64',
          success: (r) => {
            const b64 = (r && r.data) || '';
            if (!b64) return;
            const mime = /\.png$/i.test(filePath) ? 'png' : (/\.webp$/i.test(filePath) ? 'webp' : 'jpeg');
            this._avatarBase64 = 'data:image/' + mime + ';base64,' + b64;
          },
          fail: () => wx.showToast({ title: '读取头像失败，请重试', icon: 'none' })
        });
      } catch (err) {
        wx.showToast({ title: '读取头像失败，请重试', icon: 'none' });
      }
    };
    this.setData({ profileAvatar: tmp });
    if (wx.compressImage) {
      wx.compressImage({
        src: tmp, quality: 60, compressedWidth: 200,
        success: (r) => readBase64((r && r.tempFilePath) || tmp),
        fail: () => readBase64(tmp)
      });
    } else {
      readBase64(tmp);
    }
  },
  async saveProfile() {
    if (this.data.profileSaving) return;
    const nick = String(this.data.profileNick || '').trim();
    if (!nick) {
      wx.showToast({ title: '请先点击输入微信昵称', icon: 'none' });
      return;
    }
    const currentAvatar = String(this.data.profileAvatar || '');
    const avatar = this._avatarBase64 || (/^data:image\//.test(currentAvatar) ? currentAvatar : '');
    if (!avatar) {
      wx.showToast({ title: '请先点击选择微信头像', icon: 'none' });
      return;
    }
    this.setData({ profileSaving: true });
    try {
      await API.ensureLogin();
      const res = await API.updateProfile({ nickname: nick, avatar });
      const u = (res && res.user) || Object.assign({}, API.user || {}, { nickname: nick, avatar });
      catalog.setUser(u);
      this.setData({
        profileSaving: false, showProfile: false,
        userNick: u.nickname || nick, userAvatar: u.avatar || avatar,
        profileNick: u.nickname || nick, profileAvatar: u.avatar || avatar
      });
      this._avatarBase64 = '';
      wx.showToast({ title: '已保存', icon: 'success' });
    } catch (err) {
      this.setData({ profileSaving: false });
      wx.showToast({ title: String((err && err.message) || '保存失败，请重试').slice(0, 20), icon: 'none' });
    }
  },
  skipProfile() {
    this.setData({ showProfile: false });
  },
  noop() {},
  onReachBottom() {
    const c = this.selectComponent('#ecReco');
    if (c && c.loadMore) c.loadMore();
  },
  /**
   * 首页商品分组：
   * 1) 每次只展示一家 CPS 平台的内容（不与其它平台混放，不做跨平台比较）；
   * 2) 同一平台内展示多个内容分组（大牌精选 / 人气美食 / 休闲玩乐 / 周末出游 / 居家好物）；
   * 3) 组内排序：附近 + 中低合适价格带 + 爱吃爱玩的本地生活优先，再叠加用户点击习惯；高佣高价后置。
   */
  applyFeed() {
    const st = catalog.getState();
    const cats = catalog.homeCategories();
    const platforms = catalog.homePlatforms();
    // 首页固定展示本地生活（不切换平台）：按默认顺序取有本地生活内容的平台（美团优先），
    // 避免首屏兜底商品只有京东等电商时把首页锁定成“居家好物”。
    const localPlatforms = platforms.filter(pl =>
      catalog.homeBrands(pl).length > 0 ||
      ['food', 'fun', 'trip'].some(k => catalog.homeFeed(k).some(p => p.platform === pl))
    );
    const platform = (localPlatforms.length ? localPlatforms : platforms)[0] || '';
    if (!platform) {
      this.setData({ platform: '', platforms, groups: [], loading: !!st.loading, loadingText: st.loadingText || '' });
      return;
    }
    const hist = reco.history();
    const groups = cats.map((c, idx) => {
      if (c.key === 'brand') {
        // 大牌推荐：只推荐本地生活商品，一个品牌一个窗口，高佣金大牌排前面
        const wins = catalog.homeBrands(platform);
        if (!wins.length) return null;
        const top = wins.slice(0, HOME_BRAND_PREVIEW);
        return {
          key: c.key, name: c.name, platform, brandMode: true,
          brands: top,
          total: wins.length,
          hasMore: true,
          best: 1e6 + (Number(top[0].bestBeans) || 0), idx
        };
      }
      const raw = catalog.homeFeed(c.key).filter(p => p.platform === platform);
      if (!raw.length) return null;
      // 保留“附近 + 中低合适价格带 + 爱吃爱玩”的基础顺序，再叠加点击习惯；按门店轮流排列避免一家店占满半页
      const ranked = catalog.diversifyByStore(reco.rank(raw, hist, { seed: this._localSeed || 1 }));
      const best = ranked.length ? reco.interestScore(ranked[0], hist) : 0;
      return {
        key: c.key, name: c.name, platform,
        // 首屏只下发预览商品，完整列表进入分组页分页加载
        items: ranked.slice(0, HOME_PREVIEW).map(cardView),
        total: ranked.length,
        hasMore: ranked.length > HOME_PREVIEW,
        best, idx
      };
    }).filter(Boolean).sort((a, b) => a.idx - b.idx);
    // 首页已展示商品 id：底部“猜你喜欢”按首页展示的本地生活品类补其他商品，并排除已展示项
    const recoExcludeIds = [];
    groups.forEach(g => (g.items || []).forEach(it => { if (it && it.id) recoExcludeIds.push(String(it.id)); }));
    const patch = {
      platform, platforms, groups, loading: groups.length ? false : !!st.loading, loadingText: st.loadingText || '',
      // 首页已展示的分组顺序（大牌/美食/玩乐/出游/居家好物），推荐按同样品类补位
      recoHomeCats: groups.map(g => g.key).join(','),
      recoExcludeIds: recoExcludeIds.slice(0, 60).join(',')
    };
    this.setData(patch);
  },
  goGroup(e) {
    const cat = e.currentTarget.dataset.cat || '';
    if (!cat) return;
    wx.navigateTo({ url: '/pages/group/group?cat=' + encodeURIComponent(cat) + '&platform=' + encodeURIComponent(this.data.platform || '') });
  },
  openBrand(e) {
    const brand = e.currentTarget.dataset.brand || '';
    if (!brand) return;
    wx.navigateTo({ url: '/pages/group/group?cat=brand&platform=' + encodeURIComponent(this.data.platform || '') + '&brand=' + encodeURIComponent(brand) });
  },
  onPullDownRefresh() {
    this.refresh(true).then(() => { if (wx.stopPullDownRefresh) wx.stopPullDownRefresh(); });
  },
  pickCity() {
    wx.navigateTo({ url: '/pages/city/city' });
  },
  goSearch() { wx.navigateTo({ url: '/pages/search/search' }); },
  goBenefits() { wx.navigateTo({ url: '/pages/benefits/benefits' }); },
  goRebate() { wx.navigateTo({ url: '/pages/rebate/rebate' }); },
  goScene(e) {
    const key = e.currentTarget.dataset.key;
    if (!key) return;
    // 查返利入口直达查返利页（已替代原查券找券）
    if (key === 'price-tool') { this.goRebate(); return; }
    wx.navigateTo({ url: '/pages/scene/scene?key=' + encodeURIComponent(key) });
  },
  tapGroupMore(e) {
    // 大牌推荐与其它分组一样：点击“查看更多”进入独立页面展示全部大牌及猜你喜欢团购
    this.goGroup(e);
  },
  goPromoter() {
    const url = '/pages/promoter/promoter' + (this.data.opened ? '' : '?open=1');
    wx.navigateTo({ url, fail: () => wx.redirectTo({ url, fail: () => wx.reLaunch({ url }) }) });
  },
  openProduct(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    wx.navigateTo({ url: '/pages/product/product?id=' + encodeURIComponent(id) });
  },
  goMine() { nav.push('/pages/mine/mine'); },
  goLogin() { wx.navigateTo({ url: '/pages/relogin/relogin?redirect=' + encodeURIComponent('/pages/mine/mine') }); },
  tapUser() { if (this.data.loggedIn) this.goMine(); else this.goLogin(); },
  onShareAppMessage() {
    return { title: '算利聚合 · 领券省钱 · 自购返现', path: API.sharePath('/pages/index/index') };
  }
});
