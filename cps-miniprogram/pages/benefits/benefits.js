const catalog = require('../../utils/catalog');

const GROUP_ORDER = ['bwc', 'coupon', 'cpa', 'ride', 'hotel', 'movie', 'groupbuy', 'other'];

Page({
  data: {
    loading: true,
    offline: false,
    groups: [],
    total: 0
  },
  onShow() { this.refresh(false); },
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
  },
  openAct(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    wx.navigateTo({ url: '/pages/activity/activity?id=' + encodeURIComponent(id) + '&go=1' });
  },
  onReachBottom() {
    const c = this.selectComponent('#ecReco');
    if (c && c.loadMore) c.loadMore();
  },
  onPullDownRefresh() {
    this.refresh(true).then(() => { if (wx.stopPullDownRefresh) wx.stopPullDownRefresh(); });
  }
});
