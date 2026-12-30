const catalog = require('../../utils/catalog');

const GROUP_ORDER = ['bwc', 'coupon', 'cpa', 'ride', 'hotel', 'movie', 'groupbuy', 'other'];
const directJump = require('../../utils/directJump');
const share = require('../../utils/share');

Page({
  data: {
    loading: true,
    offline: false,
    groups: [],
    total: 0
  },
  onShow() {
    share.init(this);
    // 首次进入等首帧渲染（onReady）后再计算权益分组，避免阻塞点击后的跳转动画
    if (!this._ready) { this._pendingRefresh = true; return; }
    this._scheduleRefresh(60);
  },
  onReady() {
    this._ready = true;
    if (this._pendingRefresh) {
      this._pendingRefresh = false;
      this._scheduleRefresh(90);
    }
  },
  _scheduleRefresh(delay) {
    if (this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      this.refresh(false);
    }, delay == null ? 60 : delay);
  },
  async refresh(force) {
    const st = await catalog.load(!!force);
    const map = {};
    (st.activities || []).forEach(a => {
      if (!a || !a.highValue || !catalog.activityHasLink(a)) return;
      const key = a.benefitGroup || 'other';
      if (!map[key]) map[key] = { key, name: a.benefitGroupName || '更多高返福利', items: [] };
      const sc = catalog.scene(a.scene || 'ec');
      map[key].items.push({
        id: a.id,
        title: a.title,
        rules: a.rules || '以活动页实际规则为准',
        image: a.image || '',
        platform: a.platform || '精选活动',
        rewardLabel: a.rewardLabel || '高返',
        sceneName: sc.name || '优惠活动'
      });
    });
    const groups = GROUP_ORDER.filter(k => map[k] && map[k].items.length).map(k => map[k]);
    const total = groups.reduce((n, g) => n + g.items.length, 0);
    this.setData({ loading: false, offline: !!st.offline, groups, total });
    // 预取权益活动入口：点击卡片直接跳转目标小程序下单，不再经过中间页
    const preIds = [];
    groups.forEach(g => (g.items || []).forEach(x => { if (x && x.id) preIds.push(x.id); }));
    directJump.prefetchActivities(preIds.slice(0, 12));
  },
  openAct(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    let act = null;
    (this.data.groups || []).forEach(g => {
      const hit = (g.items || []).find(x => String(x && x.id) === String(id));
      if (hit) act = hit;
    });
    if (directJump.openActivity(id, { act })) return;
    directJump.prefetchActivity(id).catch(() => null);
    wx.navigateTo({ url: '/pages/activity/activity?id=' + encodeURIComponent(id) + '&go=1' });
  },
  onReachBottom() {
    const c = this.selectComponent('#ecReco');
    if (c && c.loadMore) c.loadMore();
  },
  onPullDownRefresh() {
    this.refresh(true).then(() => { if (wx.stopPullDownRefresh) wx.stopPullDownRefresh(); });
  },
  onShareAppMessage() { return share.friend(this, { title: '算利聚合 · 高返福利' }); },
  onShareTimeline() { return share.timeline(this, { title: '算利聚合 · 高返福利' }); }
});
