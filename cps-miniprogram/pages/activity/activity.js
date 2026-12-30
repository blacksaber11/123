const catalog = require('../../utils/catalog');
const API = require('../../utils/api');
const share = require('../../utils/share');
const config = require('../../config');
const pageCache = require('../../utils/pageCache');
const nav = require('../../utils/nav');
const rebateRules = require('../../utils/rebateRules');
const directJump = require('../../utils/directJump');

// 大牌在线点单品牌（价格可能与平台页面不同，点单前需提示用户先比价）
function isBrandOrderActivity(a) {
  if (!a || String(a.scene || '') !== 'groupbuy') return false;
  return rebateRules.isBrandOrderText('groupbuy', [a.title, a.platform].join(' '), a.platform);
}

// 对外展示的平台名：隐藏上游渠道字样，按活动标题识别真实平台
function friendlyPlatform(platform, title) {
  const p = String(platform || '');
  if (p && !/合作平台|聚推客|上游|原平台/.test(p)) return p;
  const t = String(title || '');
  const map = [
    [/滴滴/, '滴滴出行'], [/花小猪/, '花小猪打车'], [/美团/, '美团'], [/同程/, '同程旅行'],
    [/飞猪/, '飞猪'], [/携程/, '携程'], [/去哪儿/, '去哪儿'], [/京东/, '京东'], [/拼多多/, '拼多多'],
    [/饿了么/, '饿了么'], [/淘宝闪购/, '淘宝闪购'], [/淘宝|天猫/, '淘宝'], [/电影|选座/, '电影票平台'],
    [/高德/, '高德地图'], [/华莱士/, '华莱士'], [/库迪/, '库迪咖啡'], [/肯德基/, '肯德基'],
    [/麦当劳/, '麦当劳'], [/星巴克/, '星巴克'], [/瑞幸/, '瑞幸咖啡'], [/百果园/, '百果园'],
    [/奈雪/, '奈雪的茶'], [/喜茶/, '喜茶'], [/汉堡王/, '汉堡王'], [/必胜客/, '必胜客'],
    [/顺风车|打车/, '打车平台']
  ];
  for (const [re, name] of map) if (re.test(t)) return name;
  return '对应平台';
}

Page({
  data: {
    loading: true,
    error: '',
    id: '',
    act: null,
    linkable: false,
    sceneName: '',
    result: null,
    loadingLink: false,
    offlineMsg: '',
    shareCt: '',
    brandOrderNote: '',
    localLifeNote: '',
    noRebate: false,
    noRebateNote: '',
    showBrandSheet: false
  },
  onLoad(query) {
    share.init(this, query);
    this._id = String((query && query.id) || '');
    this._ct = String((query && query.ct) || '');
    this._autoGo = !!(query && String(query.go) === '1');
    this.setData({ id: this._id, shareCt: this._ct });
    // 尽早预取入口，保证用户点击“立即领券下单”时可在点击事件内直接跳转目标小程序
    if (this._id) this.prefetchLink();
    // 先用上次活动快照秒开：延后恢复，避免 onLoad 同步读存储 + setData 阻塞跳转转场
    this._snapTimer = setTimeout(() => {
      this._snapTimer = null;
      if (this._unloaded) return;
      try {
        const cached = pageCache.get('activity:' + this._id);
        if (cached) {
          this._hasView = true;
          this.setData(Object.assign({}, cached, { id: this._id, shareCt: this._ct, loading: false, loadingLink: false, result: null }));
        }
      } catch (e) { /* 快照异常不影响正常加载 */ }
    }, 30);
  },
  onReady() {
    this._ready = true;
    if (this._pendingLoad) {
      this._pendingLoad = false;
      this.loadActivity();
    }
  },
  onUnload() {
    this._unloaded = true;
    if (this._snapTimer) { clearTimeout(this._snapTimer); this._snapTimer = null; }
  },
  onShow() {
    if (!this._ready) { this._pendingLoad = true; return; }
    this.loadActivity();
  },
  async loadActivity() {
    if (!this._hasView) this.setData({ loading: true, error: '' });
    // 从推客分享的活动链接进入：立即自动绑定上下级（15 天内有下单自动续期，超期自动解绑）
    if (this._ct && !this._shareBound) {
      this._shareBound = true;
      API.bindByShare(this._ct, 'share_activity').then((r) => { if (r && r.ok === false) this._shareBound = false; }).catch(() => { this._shareBound = false; });
    }
    await catalog.load(false);
    const a = catalog.getActivity(this._id);
    if (!a) {
      this.setData({ loading: false, error: '活动不存在或已下线' });
      return;
    }
    const sceneName = a.scene ? (catalog.scene(a.scene).name || '优惠活动') : '优惠活动';
    const formatTime = (value) => {
      if (!value) return '';
      const d = new Date(Number(value) || value);
      if (Number.isNaN(d.getTime())) return '';
      const pad = n => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    };
    const period = [formatTime(a.startAt), formatTime(a.endAt)].filter(Boolean);
    const brandOrder = isBrandOrderActivity(a);
    const localLife = ['groupbuy', 'waimai', 'instant'].includes(String(a.scene || ''));
    const excl = rebateRules.detectRebateExclusion({ scene: a.scene || '', title: a.title || '', platform: a.platform || '' });
    const noRebate = !!(excl.excluded || brandOrder);
    const brandNote = brandOrder ? '大牌在线点单不返金豆；价格可能比品牌自己的小程序/App 更贵，建议先打开品牌小程序或 App 比较一下价格，再决定是否下单。' : '';
    let noRebateNote = '';
    if (noRebate && !brandOrder) {
      noRebateNote = (excl.label || '该活动不返金豆') + '，本活动仅提供优惠信息，请以活动页实际规则为准。';
    }
    this.setData({
      loading: false,
      act: {
        id: a.id, title: a.title, rules: a.rules, beanRule: a.beanRule || '',
        faceValue: a.faceValue, image: a.image || '', startAt: a.startAt || null, endAt: a.endAt || null,
        periodText: period.length ? (period.length > 1 ? period.join(' 至 ') : period[0]) : '',
        sceneKey: a.scene || 'ec', sceneName, platform: a.platform || '', isBrandOrder: brandOrder, noRebate
      },
      linkable: catalog.activityHasLink(a),
      sceneName,
      brandOrderNote: brandNote,
      localLifeNote: (!noRebate && localLife) ? '本地生活：页面价格可能与平台页面略有差异，以实际下单为准；若已有优惠券，价格会更低。' : '',
      noRebate,
      noRebateNote
    });
    this._hasView = true;
    if (!this._prefViewed) {
      this._prefViewed = true;
      try { require('../../utils/prefs').trackActivity(a, 'view'); } catch (e) { /* 忽略 */ }
    }
    pageCache.set('activity:' + this._id, Object.assign({}, this.data, { loading: false, loadingLink: false, result: null, offlineMsg: '' }));
    wx.setNavigationBarTitle({ title: a.title || '活动详情' });
    // 进入活动页即预取目标小程序入口：用户点击“立即领券下单”时可直接同步跳转，无需二次点击
    if (catalog.activityHasLink(a)) this.prefetchLink();
  },
  buildResult(res) {
    const copyCode = String(res.copyCode || res.tpwd || res.exclusiveCode || '').trim();
    const url = res.url || res.h5 || res.longUrl || res.entryUrl || '';
    const miniRaw = res.miniProgram || {};
    const appId = String(res.targetAppId || miniRaw.appId || '').trim();
    const miniPath = String(res.miniPath || miniRaw.path || '').trim();
    const ct = res.clickToken || res.sid || this._ct || '';
    const title = res.title || (this.data.act && this.data.act.title) || '优惠活动';
    const platform = friendlyPlatform(res.platform, title);
    const copyLabel = res.copyLabel || (platform.indexOf('淘宝') >= 0 ? '复制淘口令' : (url && !copyCode ? '复制活动链接' : '复制口令'));
    const isMini = config.isAllowedTargetAppId(appId) && config.isSafeMiniPath(miniPath);
    const linkMode = res.linkMode || (isMini ? 'mini_program' : (copyCode ? 'copy_code' : (url ? 'h5' : '')));
    const note = res.note || (isMini
      ? `已为你打开${platform}，在${platform}内领取优惠并完成下单，订单会自动同步到本平台。`
      : (copyCode
        ? '已生成专属口令，复制后打开对应平台 App 会自动打开活动。'
        : '已生成专属活动入口，点击打开活动页即可在微信内领取优惠。'));
    // 抖音手工口令无订单归因，不承诺自动同步
    const isDouyin = platform.indexOf('抖音') >= 0 || String(res.source || '') === 'activity_douyin_code';
    // 外部权益商城 H5（如会员权益）同样直接在小程序内网页容器打开，不再要求用户先复制链接
    const thirdPartyH5 = !!url && !copyCode && !/qining\.xin/i.test(url);
    const finalNote = thirdPartyH5
      ? '已为你打开权益页面，可直接在页面内选择会员购买；订单会自动同步到本平台。'
      : (note + (isDouyin ? '' : ' 下单后订单会自动同步到本平台。'));
    const result = {
      url,
      sid: res.sid || res.clickToken || '',
      shareText: res.shareText || '',
      title,
      platform,
      clickToken: res.clickToken || res.sid || '',
      copyCode,
      copyLabel,
      linkMode,
      mini: isMini ? { appId, path: miniPath } : null,
      note: finalNote
    };
    return { result, ct, isMini };
  },
  prefetchLink() {
    if (this._prefetching || this._prefetchResult) return;
    this._prefetching = true;
    const ct = this._ct || '';
    Promise.resolve()
      .then(() => directJump.prefetchActivity(this._id, { ct }))
      .then((res) => {
        const data = res || directJump.getActivityRes(this._id, ct);
        if (data && !this._prefetchResult) this._prefetchResult = this.buildResult(data || {});
      })
      .catch(() => { /* 预取失败留给点击时重试并提示 */ })
      .then(() => { this._prefetching = false; });
  },
  closeBrandSheet() { this.setData({ showBrandSheet: false }); },
  confirmBrandOrder() {
    this._brandPriceAgreed = true;
    this.setData({ showBrandSheet: false });
    this.generateLink();
  },
  async generateLink() {
    if (this.data.loadingLink) return;
    // 已预取到目标小程序入口：保持同步调用，确保 wx.navigateToMiniProgram 处于用户点击事件中
    const pre = this._prefetchResult;
    if (pre && pre.isMini && pre.result) {
      this.setData({ result: pre.result, shareCt: pre.ct || '', offlineMsg: '' });
      this.openMini(false, pre.result);
      return;
    }
    this.setData({ loadingLink: true, offlineMsg: '' });
    try {
      await API.ensureLogin();
      const res = await API.activityLink(this._id, this._ct ? { clickToken: this._ct } : {}) || {};
      directJump.setActivityRes(this._id, this._ct || '', res);
      const built = this.buildResult(res);
      this._prefetchResult = built;
      const { result, ct, isMini } = built;
      this.setData({ result, shareCt: ct });
      if (isMini) {
        // 直接调起目标小程序；若因非点击手势被系统拦截，openMini 内会兜底一次确认，不再停留在中间结果页
        this.openMini(false, result);
        return;
      }
      if (result.copyCode) {
        this.copyCode();
        return;
      }
      if (result.url) {
        this.openWebLink();
        return;
      }
      // 既无可跳小程序、也无口令/链接：给出明确反馈，避免点击“去点餐/去下单”没有任何反应
      wx.showModal({
        title: '暂未获取到可用入口',
        content: '活动入口生成失败，请稍后重试；也可以复制活动名称到对应平台搜索。',
        confirmText: '重试',
        cancelText: '知道了',
        success: (m) => { if (m.confirm) this.generateLink(); }
      });
    } catch (e) {
      const msg = String((e && e.message) || '请稍后重试');
      if (/结束|暂停推广|已下线|不存在|已过期/.test(msg)) {
        this.setData({ offlineMsg: '该活动已结束或暂停推广，请看看其他优惠活动。', result: null });
      } else {
        wx.showModal({ title: '领取失败', content: msg, showCancel: false });
      }
    } finally {
      this.setData({ loadingLink: false });
    }
  },
  openMini(retried, resultOverride) {
    const r = resultOverride || this.data.result;
    if (!r || !r.mini) return;
    try { require('../../utils/prefs').trackActivity(this.data.act, 'jump'); } catch (e) { /* 忽略 */ }
    const appId = String(r.mini.appId || '');
    const rawPath = String(r.mini.path || '').trim();
    const path = rawPath.replace(/^\/+/, '');
    // 仅允许白名单内目标小程序与安全路径，避免任意 AppID / 目录穿越
    if (!config.isAllowedTargetAppId(appId) || !config.isSafeMiniPath(path)) {
      this.fallbackAfterJumpFail();
      return;
    }
    const opts = {
      appId,
      extraData: { clickToken: r.clickToken || '', from: 'cps_activity' },
      envVersion: 'release',
      fail: (err) => {
        const msg = (err && err.errMsg) || '';
        if (!retried && /TAP gesture/i.test(msg)) {
          wx.showModal({
            title: '打开' + (r.platform || '') + '小程序',
            content: '点击“打开”直接前往对应平台领取优惠并下单。',
            confirmText: '打开',
            success: (res) => { if (res.confirm) this.openMini(true); }
          });
          return;
        }
        this.fallbackAfterJumpFail();
      }
    };
    if (path) opts.path = path;
    wx.navigateToMiniProgram(opts);
  },
  fallbackAfterJumpFail() {
    const r = this.data.result;
    if (!r) return;
    if (r.copyCode) {
      this.copyCode();
      return;
    }
    if (r.url) {
      this.openWebLink();
      return;
    }
    wx.showModal({ title: '打开失败', content: '暂时无法打开，请稍后重试。', showCancel: false });
  },
  // 在页面内直接打开链接（微信内置网页容器），无需用户自己打开手机浏览器；失败时复制链接/给出反馈兜底
  openWebLink() {
    const r = this.data.result;
    if (!r || !/^https?:\/\//i.test(String(r.url || ''))) {
      if (r && r.copyCode) { this.copyCode(); return; }
      if (r && r.url) { this.copyUrl(); return; }
      wx.showModal({ title: '活动链接不可用', content: '暂时无法打开活动页，请稍后重试。', showCancel: false });
      return;
    }
    try { require('../../utils/prefs').trackActivity(this.data.act, 'jump'); } catch (e) { /* 忽略 */ }
    wx.navigateTo({
      url: '/pages/webview/webview?url=' + encodeURIComponent(r.url) + '&title=' + encodeURIComponent(r.title || '活动页'),
      fail: () => {
        // 页面跳转失败（如页面栈已满）：复制链接并提示，确保用户有可用的兜底路径
        this.copyUrl();
      }
    });
  },
  copyUrl() {
    const r = this.data.result;
    if (!r || !r.url) return;
    wx.setClipboardData({
      data: r.url,
      success: () => wx.showModal({
        title: '活动链接已复制',
        content: '可直接点本页「打开活动链接」在微信内打开；也可把链接粘贴到微信聊天中点击打开（无需打开手机浏览器）。',
        confirmText: '打开活动链接',
        cancelText: '知道了',
        success: (res) => { if (res.confirm) this.openWebLink(); }
      }),
      fail: () => wx.showToast({ title: '复制失败，请稍后重试', icon: 'none' })
    });
  },
  copyCode() {
    const r = this.data.result;
    if (!r || !r.copyCode) return;
    const label = String(r.copyLabel || '');
    const code = String(r.copyCode || '');
    const isTpwd = /^￥|淘口令/.test(code) || label.indexOf('淘口令') >= 0;
    const isKouling = !isTpwd && (/口令/.test(label) || /美团/.test(code));
    const platformName = r.platform || '对应平台';
    const isDouyin = /抖音/.test(platformName) || /抖音口令/.test(label);
    const tip = isDouyin
      ? `请打开${platformName} App，粘贴口令后会自动打开对应商品或活动，领券下单即可。价格与优惠以${platformName}页面为准。`
      : (isTpwd
        ? `请打开${platformName} App 粘贴淘口令，领取优惠后下单，订单状态会自动同步到本平台。`
        : (isKouling
          ? `请打开${platformName} App，粘贴口令后会自动打开对应活动，领券下单即可。订单状态会自动同步到本平台。`
          : `请到「${platformName}」使用专属码下单；该码仅用于记录本次领券。`));
    wx.setClipboardData({
      data: r.copyCode,
      success: () => wx.showModal({ title: r.copyLabel || '已复制口令', content: tip, showCancel: false }),
      fail: () => wx.showToast({ title: '复制失败，请稍后重试', icon: 'none' })
    });
  },
  copyText() {
    const r = this.data.result;
    if (r && r.shareText) wx.setClipboardData({ data: r.shareText });
  },
  goScene() {
    const act = this.data.act;
    const key = act && act.sceneKey ? act.sceneKey : 'ec';
    wx.redirectTo({ url: '/pages/scene/scene?key=' + encodeURIComponent(key) });
  },
  goOrders() { nav.push('/pages/orders/orders'); },
  goHome() { wx.reLaunch({ url: '/pages/index/index' }); },
  retry() { this.loadActivity(); },
  onShareAppMessage() {
    const act = this.data.act;
    const ct = this.data.shareCt || '';
    let path = '/pages/activity/activity?id=' + encodeURIComponent(this._id);
    if (ct) path += '&ct=' + encodeURIComponent(ct);
    return share.friend(this, { title: act ? (act.title + ' · 算利聚合') : '算利聚合 · 限时优惠活动', path });
  },
  onShareTimeline() {
    const act = this.data.act;
    const ct = this.data.shareCt || '';
    return share.timeline(this, {
      title: act ? (act.title + ' · 算利聚合') : '算利聚合 · 限时优惠活动',
      query: { id: this._id, ct },
      replaceQuery: true
    });
  }
});
