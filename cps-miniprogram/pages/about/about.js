const config = require('../../config');
const share = require('../../utils/share');

Page({
  data: {
    version: config.APP_VERSION,
    features: [
      { icon: 'mapPin', bg: '#FFF3EA', color: 'orange', name: '本地生活优惠', desc: '按当前定位推荐同城到店团购、外卖红包、酒店民宿与景点门票' },
      { icon: 'gift', bg: '#FFEFE6', color: 'brand', name: '先领券再下单', desc: '外卖霸王餐、试吃官、大额神券等领券通道集中展示，领券后再下单更省' },
      { icon: 'coin', bg: '#FFF5E2', color: 'gold', name: '自购返现金豆', desc: '通过本平台领券下单自动同步订单，按规则返金豆，100 金豆 = ¥1.00' },
      { icon: 'rocket', bg: '#E7F8F1', color: 'teal', name: '推客分享赚金豆', desc: '0 元免费开通，生成专属链接/口令分享好友下单可得分享金豆，坚持一层分佣' },
      { icon: 'receipt', bg: '#EAF2FF', color: 'blue2', name: '订单与金豆透明', desc: '订单进度、返现金豆、兑换与提现记录均可随时查看' }
    ]
  },
  onLoad() {
    share.init(this);
    // 版本号与上传发版共用 config.APP_VERSION，保证程序内展示与实际发布版本一致
    this.setData({ version: config.APP_VERSION });
  },
  openDoc(e) {
    const doc = String((e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.doc) || '');
    if (!doc) return;
    if (doc === '返利说明') {
      wx.navigateTo({ url: '/pages/sub/sub?type=rules' });
      return;
    }
    wx.navigateTo({ url: '/pages/sub/sub?type=settings&doc=' + encodeURIComponent(doc) });
  },
  onShareAppMessage() { return share.friend(this, { title: '算利聚合 · 领券省钱 · 自购返现' }); },
  onShareTimeline() { return share.timeline(this, { title: '算利聚合 · 领券省钱 · 自购返现' }); }
});
