const catalog = require('../../utils/catalog');
const API = require('../../utils/api');
const reco = require('../../utils/reco');
const location = require('../../utils/location');
const nav = require('../../utils/nav');
const share = require('../../utils/share');
const tabbar = require('../../utils/tabbar');

function money(n) {
  const v = Number(n) || 0;
  return v.toFixed(v % 1 === 0 ? 0 : 1);
}

// 首页每个分组首屏只展示 6 个（2 列 × 3 行），其余点击分组右侧「展开」查看，避免首屏被单个类别占满；
// 展开后每个分组最多展示 24 个，看更多可进入分组页看完整列表，避免单次 setData 超 1MB。
const HOME_PREVIEW = 6;
const HOME_EXPAND_LIMIT = 24;
const HOME_MAX_PREVIEW = 24;
// 首页分组「换一批」每批跨度 6 个（与首屏 2×3 展示数量一致）：小品类也能轮换出下一批，点一次即可看到新商品
const HOME_ROTATE_BATCH = 6;
// 大牌推荐：一个品牌一个窗口（4 列 × 2 行 = 8 个）；点击右侧「附近大牌」进入独立页面查看全部附近大牌
const HOME_BRAND_PREVIEW = 8;
const HOME_BRAND_ROTATE_BATCH = 8;
const HOME_BRAND_MAX = 24;
// 首页分组轮换（换一批）持久化：同一自然日内每次重新打开首页自动换到下一批人气美食，
// 用户也可随时点分组右上角「换一批」立即看到新商品，不再固定只展示同样的 12 个
const HOME_ROTATE_KEY = 'cps_home_rotate_v1';
function sameCityName(a, b) {
  const x = String(a || '').replace(/市$/, '').trim();
  const y = String(b || '').replace(/市$/, '').trim();
  return !x || !y || x === y;
}

// hideDist：街道级定位用的是街道中心坐标，不展示精确距离，仅保留评分/配送时长/销量
function cardView(p, hideDist) {
  const priceNum = Number(p.price) || 0;
  const origNum = Number(p.origPrice) || 0;
  const saved = Math.max(0, origNum - priceNum);
  const beans = Number(p.estimateBeans) || 0;
  const netPrice = beans > 0 ? Math.max(0, priceNum - beans / 100) : 0;
  const metaBits = [
    p.rating ? '★ ' + p.rating : '',
    (!hideDist && p.distanceText) || (p.scene === 'waimai' && p.deliveryDuration ? '约' + p.deliveryDuration + '分钟' : ''),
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
    finalText: catalog.finalPriceBadge(p) || (netPrice > 0 && netPrice < priceNum ? ('到手约 ¥' + (Math.round(netPrice * 100) / 100)) : ''),
    saved: saved > 0 ? saved.toFixed(1) : ''
  };
}

Page({
  data: {
    notice: '',
    city: '定位中…',
    cityName: '',
    cityPrecise: false,
    locating: false,
    stateText: '未开通推客',
    scenes: [],
    groups: [],
    // 各分组是否展开（按分组 key 记录：food / fun / trip / brand …），默认全部收起只展示 6 个
    expandedCats: {},
    platforms: [],
    platform: '',
    loading: true,
    loadingMore: false,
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
    profilePhoneBound: false,
    profilePhoneMask: '',
    profileSaving: false,
    kbHeight: 0
  },
  onLoad(query) {
    share.init(this, query);
    this._pageVisible = true;
    // 本地列表稳定打散 seed：页面生命周期内固定，避免每次重绘顺序乱闪
    this._localSeed = Math.floor(Math.random() * 997) + 1;
    // 首页分组轮换：读取上次轮换进度，并自动把「人气美食」切到下一批
    this._rotate = this.loadHomeRotate();
    const app0 = getApp();
    const ipPending0 = !!(app0 && app0.globalData && app0.globalData.ipPending);
    this._feedCity = ipPending0 ? '' : ((location.current() || {}).city || '');
    if (!ipPending0) this.syncLocLabel();
    this.setData({ scenes: this.buildScenes() });
    // 键盘高度监听：资料弹窗内的昵称输入框在键盘弹出时把弹层顶到键盘上方，避免按钮被遮挡
    this._onKb = (res) => {
      const h = Math.max(0, Number(res && res.height) || 0);
      if (h !== this.data.kbHeight) this.setData({ kbHeight: h });
    };
    if (wx.onKeyboardHeightChange) wx.onKeyboardHeightChange(this._onKb);
    // 本地缓存秒开 / 首页兜底 / bootstrap / 增量同步完成时都会触发重绘，首屏不必等待全量目录下载
    this._offUpdate = catalog.onUpdate(() => {
      // 首页被新页面盖住时不再 setData，避免后台重绘占用 JS 线程导致点击跳转卡顿；回到首页时补一次
      if (this._pageVisible === false) { this._pendingFeed = true; return; }
      // 合并短时间内的多次目录更新，最多 30ms 后统一重绘，避免连续 setData 占满主线程导致点击功能响应变慢
      this._scheduleFeed();
    });
  },
  _scheduleFeed() {
    if (this._feedTimer) { clearTimeout(this._feedTimer); this._feedTimer = null; }
    this._feedTimer = setTimeout(() => {
      this._feedTimer = null;
      if (this._pageVisible === false) { this._pendingFeed = true; return; }
      this.syncCatalogUser();
      this.applyFeed();
    }, 30);
  },
  onUnload() {
    if (this._feedTimer) { clearTimeout(this._feedTimer); this._feedTimer = null; }
    if (this._offUpdate) { this._offUpdate(); this._offUpdate = null; }
    if (this._onKb && wx.offKeyboardHeightChange) wx.offKeyboardHeightChange(this._onKb);
    this._onKb = null;
  },
  /** 拿到登录结果或目录更新时立即同步顶部用户信息，不让用户栏等完整目录同步 */
  syncCatalogUser() {
    const st = catalog.getState() || {};
    const u = st.user || API.user || null;
    if (!u && !API.token) return;
    const loggedIn = !!(API.token && u);
    const isEmployee = API.isEmployee();
    const opened = !!st.opened || !!(u && u.opened);
    const patch = {
      loggedIn, isEmployee,
      opened: isEmployee ? false : opened,
      stateText: isEmployee ? '员工账号' : (opened ? '已开通推客' : '未开通推客'),
      userNick: (u && u.nickname) || '',
      userAvatar: (u && u.avatar) || '',
      notice: st.notice || catalog.NOTICE_DEFAULT,
      offline: !!st.offline,
      offlineReason: st.offlineReason || '',
      profilePhoneBound: !!(u && u.phoneBound),
      profilePhoneMask: (u && u.phone) || ''
    };
    const d = this.data;
    const changed = Object.keys(patch).some((k) => d[k] !== patch[k]);
    if (changed) this.setData(patch);
  },
  onHide() {
    this._pageVisible = false;
  },
  async onShow() {
    this._pageVisible = true;
    tabbar.setActive(this, 'home');
    if (this.data.showProfile) tabbar.setHidden(this, true);
    const app = getApp();
    if (app && app.globalData) app.globalData.homeSeq = (app.globalData.homeSeq || 0) + 1;
    // 离开首页超过 10 分钟再回来时自动换一批人气美食，避免长期只看到同一批商品
    const nowShow = Date.now();
    if (this._lastHomeShowAt && nowShow - this._lastHomeShowAt > 10 * 60 * 1000 && this._rotate) {
      this._rotate.food = (Number(this._rotate.food) || 0) + 1;
      this.saveHomeRotate();
      this.setData({ expandedCats: {} });
    }
    this._lastHomeShowAt = nowShow;
    // 启动时正在按 IP 识别城市：首页先显示「定位中」，绝不先渲染南京或旧城市
    if (app && app.globalData && app.globalData.ipPending && app.globalData.ipReady) {
      this.setData({ city: '定位中…', cityName: '', locating: true, loading: true, loadingText: '正在识别所在城市…', groups: [], platforms: [], platform: '' });
      try { await app.globalData.ipReady; } catch (e) { /* 忽略 */ }
      this.setData({ locating: false });
    }
    this.syncLocLabel();
    if (this._pendingFeed) {
      this._pendingFeed = false;
      this._scheduleFeed();
    }
    const cached = location.cached();
    // IP 识别完成后立即加载当地商品
    this.refresh(false);
    if (!cached || !cached.city) {
      // 后台识别真实城市；若与正在展示的城市不同再切换刷新
      location.ensureCity().then((loc) => {
        if (!loc || !loc.city) return;
        this.syncLocLabel();
        const nowCity = (location.current() || {}).city || '';
        if (nowCity && nowCity !== (this.data.cityName || '')) this.refresh(false);
      }).catch(() => {});
    } else {
      this.ensureLocated(false);
    }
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
  /* 同步顶部定位标签：显示已选/已定位位置（区 · 街道 或 城市），不主动请求权限 */
  syncLocLabel() {
    const c = location.current();
    const label = (c && (c.shortLabel || c.label || c.city)) || '选择位置';
    this.setData({
      city: label,
      cityName: (c && c.city) || '',
      cityPrecise: !!(c && c.precise),
      cityLevelPrompt: !!(c && !c.precise && c.accuracy !== 'district')
    });
  },
  /* 不申请 GPS 权限：已有本机定位（手动地址 / 上次识别城市）时直接复用，仅首次无定位时才用服务端 IP 识别城市。 */
  async ensureLocated(force) {
    if (this._locating) return;
    const cached = location.cached();
    if (!force && cached && cached.city) return;
    const beforeCity = (location.current() || {}).city || '';
    this._locating = true;
    this.setData({ locating: true });
    try {
      const loc = await location.locate(!!force).catch(() => null);
      if (!loc) return;
      this.syncLocLabel();
      // 只有首次 IP 识别的城市与当前不同才刷新目录；相同城市不强制重载，避免每次进首页都等网络
      if ((loc.city || '') && loc.city !== beforeCity) {
        await this.refresh(false);
      }
      if (!loc.precise && !this._locationHintShown) {
        this._locationHintShown = true;
        wx.showToast({ title: '已识别所在城市，点左上角设置小区/街道，附近推荐更精准', icon: 'none', duration: 2600 });
      }
    } finally {
      this._locating = false;
      this.setData({ locating: false });
    }
  },
  async refresh(force) {
    let locNow = location.current();
    const app = getApp();
    if ((!locNow || !locNow.city) && app && app.globalData && app.globalData.ipPending && app.globalData.ipReady) {
      this.setData({ city: '定位中…', cityName: '', locating: true, loading: true, loadingText: '正在识别所在城市…', groups: [], platforms: [], platform: '' });
      try { await app.globalData.ipReady; } catch (e) { /* 忽略 */ }
      this.setData({ locating: false });
      locNow = location.current();
    }
    if (!locNow || !locNow.city) {
      // 还没有 IP 城市（识别中或识别失败）：不加载任何默认城市（如南京）商品
      const failed = !!(locNow && locNow.ipFailed);
      this.setData({
        city: failed ? '定位失败' : '定位中…',
        cityName: '',
        groups: [], platforms: [], platform: '',
        loading: !failed,
        loadingMore: false,
        loadingText: failed ? '未能识别所在城市，点击顶部位置手动选择' : '正在识别所在城市…'
      });
      return;
    }
    const prevCity = this.data.cityName || '';
    const feedCity = this._feedCity || '';
    const cityChanged = !!(locNow && locNow.city && ((prevCity && locNow.city !== prevCity) || (feedCity && locNow.city !== feedCity)));
    const patch = {
      loading: cityChanged || (this.data.groups || []).length === 0,
      loadingText: `正在加载${(locNow && locNow.city) || this.data.cityName || '当前城市'}优惠…`
    };
    if (cityChanged) {
      // 切换城市：立即清空旧城市内容并展示加载进度，同时重置首页展开批次，避免短暂展示错城市商品
      patch.groups = [];
      patch.platforms = [];
      patch.platform = '';
      patch.expandedCats = {};
      patch.city = locNow.shortLabel || locNow.label || locNow.city;
      patch.cityName = locNow.city;
      patch.cityPrecise = !!locNow.precise;
      try { if (wx.pageScrollTo) wx.pageScrollTo({ scrollTop: 0, duration: 0 }); } catch (e) { /* 忽略 */ }
    }
    this._feedCity = (locNow && locNow.city) || this._feedCity || '';
    this.setData(patch);
    // 先用已有的内存/本地缓存立即渲染首屏，再在后台静默增量同步，避免每次进入首页都长时间等待南京优惠加载
    const loadP = catalog.load(!!force);
    this._scheduleFeed();
    const st = await loadP;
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
      profilePhoneBound: !!(u && u.phoneBound),
      profilePhoneMask: (u && u.phone) || '',
      stateText: isEmployee ? '员工账号' : (opened ? '已开通推客' : '未开通推客')
    });
    this._scheduleFeed();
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
      profileAvatar: avatar || '',
      profilePhoneBound: !!user.phoneBound,
      profilePhoneMask: user.phone || ''
    });
    // 自定义 tabBar 层级高于页面弹层，弹窗打开时先隐藏，避免盖住底部「保存并使用」按钮
    tabbar.setHidden(this, true);
  },
  /** 资料弹窗内可选授权手机号：拿到微信 code 上报绑定，便于管理端与客服联系 */
  async onProfileGetPhone(e) {
    const detail = (e && e.detail) || {};
    if (!detail.code) {
      const msg = String(detail.errMsg || '');
      if (/deny|cancel/i.test(msg)) wx.showToast({ title: '已取消手机号授权', icon: 'none' });
      else wx.showToast({ title: '未获取到手机号授权，请重试', icon: 'none' });
      return;
    }
    try {
      await API.ensureLogin();
      const res = await API.bindPhone(detail.code, { agreed: true });
      const u = (res && res.user) || API.user || {};
      this.setData({ profilePhoneBound: !!(u.phoneBound || u.phone), profilePhoneMask: u.phone || '' });
      wx.showToast({ title: '手机号授权成功', icon: 'success' });
    } catch (err) {
      wx.showToast({ title: String((err && err.message) || '授权失败，请重试').slice(0, 20), icon: 'none' });
    }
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
        profileSaving: false, showProfile: false, kbHeight: 0,
        userNick: u.nickname || nick, userAvatar: u.avatar || avatar,
        profileNick: u.nickname || nick, profileAvatar: u.avatar || avatar
      });
      tabbar.setHidden(this, false);
      this._avatarBase64 = '';
      wx.showToast({ title: '已保存', icon: 'success' });
    } catch (err) {
      this.setData({ profileSaving: false });
      wx.showToast({ title: String((err && err.message) || '保存失败，请重试').slice(0, 20), icon: 'none' });
    }
  },
  skipProfile() {
    this.setData({ showProfile: false, kbHeight: 0 });
    tabbar.setHidden(this, false);
  },
  noop() {},
  onReachBottom() {
    // 首页各分组默认只展示 6 个，其余由用户点分组右侧「展开」查看；触底只让下方「猜你喜欢」继续加载
    const c = this.selectComponent('#ecReco');
    if (c && c.loadMore) c.loadMore();
  },
  /** 首页分组轮换状态（按自然日保存），每次冷启动自动把人氣美食切到下一批 */
  loadHomeRotate() {
    const d = new Date();
    const day = d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
    let saved = null;
    try { saved = wx.getStorageSync(HOME_ROTATE_KEY); } catch (e) { saved = null; }
    const map = (saved && typeof saved === 'object' && saved.day === day && saved.map && typeof saved.map === 'object')
      ? Object.assign({}, saved.map) : {};
    map.food = (Number(map.food) || 0) + 1;
    try { wx.setStorageSync(HOME_ROTATE_KEY, { day, map }); } catch (e) { /* 忽略 */ }
    return map;
  },
  saveHomeRotate() {
    const d = new Date();
    const day = d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
    try { wx.setStorageSync(HOME_ROTATE_KEY, { day, map: this._rotate || {} }); } catch (e) { /* 忽略 */ }
  },
  /** 点「换一批」：当前分组切到下一批商品，重新从第一批展开 */
  rotateGroup(e) {
    const cat = String((e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.cat) || '');
    if (!cat) return;
    const grp = (this.data.groups || []).find(g => g && g.key === cat);
    const batchCount = Math.max(1, Number(grp && grp.batchCount) || 1);
    if (batchCount <= 1) return;
    this._rotate = this._rotate || {};
    this._rotate[cat] = ((Number(this._rotate[cat]) || 0) + 1) % batchCount;
    this.saveHomeRotate();
    const nextExpanded = Object.assign({}, this.data.expandedCats || {});
    nextExpanded[cat] = false;
    this.setData({ expandedCats: nextExpanded }, () => this.applyFeed());
  },
  /** 点分组右侧「展开 / 收起」：只展开当前分组，其余分组保持首屏 6 个 */
  toggleGroupExpand(e) {
    const cat = String((e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.cat) || '');
    if (!cat) return;
    const next = Object.assign({}, this.data.expandedCats || {});
    next[cat] = !next[cat];
    this.setData({ expandedCats: next }, () => this.applyFeed());
  },
  /**
   * 首页商品分组：
   * 1) 每次只展示一家 CPS 平台的内容（不与其它平台混放，不做跨平台比较）；
   * 2) 同一平台内展示多个内容分组（大牌精选 / 人气美食 / 休闲玩乐 / 周末出游 / 居家好物）；
   * 3) 组内排序：本地城市优先 → 当地销量高优先 → 用户点击习惯；高佣高价后置。
   */
  applyFeed() {
    // 页面不可见时不渲染（首页被盖住时目录同步仍会触发，这里直接跳过，等 onShow 再补）
    if (this._pageVisible === false) { this._pendingFeed = true; return; }
    const st = catalog.getState();
    const curLoc = location.current();
    const scopeCity = String(st.cacheScope || '').split('|')[0];
    // 目录缓存还停留在旧城市时不渲染旧商品：等新城市首批当地商品到达后自动重绘
    if (curLoc && curLoc.city && scopeCity && !sameCityName(scopeCity, curLoc.city)) {
      this.setData({
        platform: '', platforms: [], groups: [], loading: true, loadingMore: true,
        loadingText: '正在加载' + (curLoc.city || '当地') + '本地优惠…'
      });
      return;
    }
    this._feedCity = (curLoc && curLoc.city) || this._feedCity || '';
    const expandedMap = this.data.expandedCats || {};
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
      this.setData({ platform: '', platforms, groups: [], loading: !!st.loading, loadingMore: false, loadingText: st.loadingText || '' });
      return;
    }
    const hist = reco.history();
    // 定位后附近商品已按距离排前，卡片直接展示距离信息，便于用户感知附近推荐
    const hideDist = false;
    const rotMap = this._rotate || {};
    const groups = cats.map((c, idx) => {
      if (c.key === 'brand') {
        // 大牌推荐：只推荐本地生活商品，一个品牌一个窗口，高佣金大牌排前面
        const wins = catalog.homeBrands(platform);
        if (!wins.length) return null;
        // 大牌推荐首屏固定展示 8 个（4 列 × 2 行）；点击右侧「附近大牌」进入独立页面查看全部附近大牌
        const wBatches = Math.max(1, Math.min(24, Math.floor(wins.length / HOME_BRAND_ROTATE_BATCH)));
        const wRot = ((Number(rotMap.brand) || 0) % wBatches + wBatches) % wBatches;
        const wStart = wRot * HOME_BRAND_ROTATE_BATCH;
        const top = wins.slice(wStart, wStart + HOME_BRAND_PREVIEW);
        return {
          key: c.key, name: c.name, platform, brandMode: true,
          brands: top,
          total: wins.length,
          nearbyBrands: wins.some(b => b.nearestKm !== null && b.nearestKm !== undefined),
          expandable: false,
          batchCount: wBatches, rotate: wRot + 1,
          best: 1e6 + (Number(top[0].bestBeans) || 0), idx
        };
      }
      const raw = catalog.homeFeed(c.key).filter(p => p.platform === platform);
      if (!raw.length) return null;
      // 各类别按本地销量高优先，销量相同再按用户点击习惯排序
      const ranked = reco.rank(raw, hist, { seed: this._localSeed || 1 });
      const best = ranked.length ? reco.interestScore(ranked[0], hist) : 0;
      // 分组轮换：按每批 12 个切分，点「换一批」/重新打开首页时自动切到下一批，避免固定只展示同样的商品；
      // 首屏每个分组固定只展示 6 个（2 列 × 3 行），其余由用户点击分组右侧「展开」查看
      const batches = Math.max(1, Math.min(24, Math.floor(ranked.length / HOME_ROTATE_BATCH)));
      const rot = ((Number(rotMap[c.key]) || 0) % batches + batches) % batches;
      const start = rot * HOME_ROTATE_BATCH;
      const available = Math.max(0, ranked.length - start);
      const expanded = !!expandedMap[c.key];
      const limit = expanded ? Math.min(HOME_MAX_PREVIEW, HOME_EXPAND_LIMIT) : HOME_PREVIEW;
      const shown = ranked.slice(start, start + limit);
      const hasMore = available > shown.length;
      return {
        key: c.key, name: c.name, platform,
        items: shown.map(p => cardView(p, hideDist)),
        total: ranked.length,
        expanded,
        expandable: available > HOME_PREVIEW,
        hasMore,
        batchCount: batches, rotate: rot + 1,
        best, idx
      };
    }).filter(Boolean).sort((a, b) => a.idx - b.idx);
    // 首页已展示商品 id：底部“猜你喜欢”按首页展示的本地生活品类补其他商品，并排除已展示项
    const recoExcludeIds = [];
    groups.forEach(g => (g.items || []).forEach(it => { if (it && it.id) recoExcludeIds.push(String(it.id)); }));
    const continuing = !!(st.citySyncing && groups.length);
    const patch = {
      platform, platforms, groups, loading: groups.length ? false : !!st.loading,
      loadingMore: groups.length ? (!!st.loading || continuing) : !!st.loading,
      loadingText: continuing ? '正在继续加载更多当地优惠，可先慢慢挑选…' : (st.loadingText || ''),
      locScopeHint: (st.locationScope && st.locationScope.hint) || '',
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
  /** 大牌推荐右侧「附近大牌」：进入独立页面展示全部附近大牌，下方承接猜你喜欢 */
  tapBrandAll() {
    wx.navigateTo({ url: '/pages/group/group?cat=brand&platform=' + encodeURIComponent(this.data.platform || '') });
  },
  onPullDownRefresh() {
    // 下拉刷新同时换一批人气美食，让用户立即感知到内容有更新
    if (this._rotate) {
      this._rotate.food = (Number(this._rotate.food) || 0) + 1;
      this.saveHomeRotate();
      this.setData({ expandedCats: {} });
    }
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
    return share.friend(this, { title: '算利聚合 · 领券省钱 · 自购返现', path: '/pages/index/index' });
  },
  onShareTimeline() {
    return share.timeline(this, { title: '算利聚合 · 领券省钱 · 自购返现', replaceQuery: true });
  }
});
