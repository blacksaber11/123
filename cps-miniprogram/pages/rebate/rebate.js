const catalog = require('../../utils/catalog');
const API = require('../../utils/api');
const location = require('../../utils/location');
const share = require('../../utils/share');

function moneyText(n) {
  const v = Number(n) || 0;
  if (!v) return '0';
  return v % 1 === 0 ? String(v) : v.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
}

function productCard(p, index) {
  const beans = Number(p.estimateBeans) || 0;
  const amount = Number(p.estimateAmount) || 0;
  let rebateText = '';
  if (beans > 0) rebateText = '预计返 ' + beans + ' 金豆' + (amount > 0 ? '（约 ¥' + moneyText(amount) + '）' : '');
  else if (p.rebateAvailable) rebateText = '支持返利';
  else if (p.rebateAvailable === false) rebateText = '暂无返利';
  const price = Number(p.price) || 0;
  const orig = Number(p.origPrice) || 0;
  const coupon = Number(p.coupon) || 0;
  return {
    key: p.id + '_' + index,
    id: p.id,
    title: p.hotelName || p.title || '优惠商品',
    spec: p.spec || p.shopName || p.category || '',
    platform: p.platform || '',
    imageUrl: p.imageUrl || '',
    emoji: p.emoji || '🛍️',
    priceText: moneyText(price),
    origPriceText: orig > price + 0.005 ? moneyText(orig) : '',
    couponText: coupon > 0 ? '券 ¥' + moneyText(coupon) : '',
    rebateText,
    rebateOk: beans > 0 || !!p.rebateAvailable,
    tags: Array.isArray(p.tags) ? p.tags.slice(0, 2) : []
  };
}

const VERDICT_META = {
  has_rebate: { title: '有返利', icon: 'check', color: 'green', tone: 'ok' },
  no_rebate: { title: '暂无返利', icon: 'info', color: 'gold', tone: 'warn' },
  similar: { title: '未精确匹配到该商品', icon: 'search', color: 'blue', tone: 'info' },
  keyword: { title: '按关键词找到以下商品', icon: 'search', color: 'blue', tone: 'info' },
  not_found: { title: '暂未查到返利信息', icon: 'search', color: 'muted', tone: 'muted' },
  need_text: { title: '请粘贴商品链接', icon: 'link', color: 'brand', tone: 'info' },
  platform_not_connected: { title: '该平台暂未接入', icon: 'info', color: 'brand', tone: 'warn' }
};

Page({
  data: {
    text: '',
    loading: false,
    error: '',
    result: null,
    supportedText: '京东 · 淘宝 · 拼多多 · 美团'
  },
  onLoad(query) {
    share.init(this, query);
    let preset = '';
    if (query && query.text) {
      try { preset = decodeURIComponent(String(query.text)); } catch (e) { preset = String(query.text); }
    }
    if (preset) {
      this.setData({ text: preset });
      this.query(preset);
    }
  },
  onInput(e) { this.setData({ text: e.detail.value || '', error: '' }); },
  onQuery() { this.query(this.data.text); },
  onPaste() {
    wx.getClipboardData({
      success: (res) => {
        const v = String((res && res.data) || '').trim();
        if (!v) { this.setData({ error: '剪贴板为空，请先复制商品链接或分享文案' }); return; }
        const text = v.slice(0, 500);
        this.setData({ text, error: '' });
        this.query(text);
      },
      fail: () => { this.setData({ error: '无法读取剪贴板，请长按输入框手动粘贴' }); }
    });
  },
  async query(raw) {
    const text = String(raw != null ? raw : this.data.text || '').trim();
    if (!text) { this.setData({ error: '请先粘贴商品链接或分享文案', result: null }); return; }
    if (this.data.loading) return;
    this.setData({ text, loading: true, error: '' });
    try {
      // 尽量先静默登录，登录后可直接显示预计返多少金豆
      try { await API.ensureLogin(); } catch (e) { /* 游客态也可查询，只是不展示预计金豆 */ }
      // 带上当前定位城市：美团等本地生活商品按同城目录检索，才能匹配到用户正在浏览的同城商品
      const curCity = String(((location.cached() || location.current() || {}).city) || '').trim();
      const res = (await API.lookupPaste(text, { city: curCity })) || {};
      const rawMatches = Array.isArray(res.matches) ? res.matches : [];
      const normalized = [];
      rawMatches.forEach((m) => {
        const p = catalog.normalizeProduct(m);
        if (!p) return;
        // 价格高于原价/官网口径的不展示
        if (Number(p.origPrice) > 0 && Number(p.price) > Number(p.origPrice) + 0.005) return;
        if (normalized.some(x => x.id === p.id)) return;
        normalized.push(p);
      });
      let verdict = res.verdict || '';
      if (!verdict) {
        if (res.reason === 'platform_not_connected') verdict = 'platform_not_connected';
        else if (normalized.length) verdict = 'similar';
        else verdict = 'not_found';
      }
      if ((verdict === 'has_rebate' || verdict === 'no_rebate') && !normalized.length) verdict = 'not_found';
      if (verdict === 'similar' && !normalized.length) verdict = 'not_found';
      const meta = VERDICT_META[verdict] || VERDICT_META.not_found;
      const cards = normalized.map(productCard);
      const exact = verdict === 'has_rebate' || verdict === 'no_rebate';
      const noRebate = verdict === 'no_rebate';
      const top = exact ? (cards[0] || null) : null;
      let list = [];
      if (verdict === 'similar' || verdict === 'keyword') {
        list = exact ? [] : cards.slice(0, 8);
      } else if (exact) {
        list = cards.slice(1, noRebate ? 9 : 4);
      }
      const result = {
        verdict,
        tone: meta.tone,
        title: meta.title,
        icon: meta.icon,
        iconColor: meta.color,
        summary: String(res.summary || ''),
        top,
        list,
        listTitle: exact ? (noRebate ? '同类相似商品' : '同款其他可选') : '相似商品',
        note: String(res.note || ''),
        sourcePlatform: res.sourcePlatform || ''
      };
      const conn = Array.isArray(res.connectedPlatforms) ? res.connectedPlatforms.map(x => x && x.name).filter(Boolean) : [];
      this.setData({ loading: false, result, ...(conn.length ? { supportedText: conn.join(' · ') } : {}) });
    } catch (e) {
      this.setData({ loading: false, result: null, error: (e && e.message) || '查询失败，请稍后重试' });
    }
  },
  openProduct(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    wx.navigateTo({ url: '/pages/product/product?id=' + encodeURIComponent(id) });
  },
  onShareAppMessage() { return share.friend(this, { title: '查返利 · 粘贴链接一查有没有返金豆' }); },
  onShareTimeline() { return share.timeline(this, { title: '查返利 · 粘贴链接一查有没有返金豆' }); }
});
