/* 页面：登录、首页、场景、搜索、比价、活动、商品详情 */
(function () {
  const A = App;
  function voucherCode() {
    return Array.from({ length: 4 }, () => String(Math.floor(1000 + Math.random() * 9000))).join(' ');
  }
  A.activitySceneName = key => ((DATA.scene(key) || {}).name || '优惠活动');
  A.realActivities = function (sceneKey, limit) {
    const list = (DATA.ACTIVITIES || []).filter(a => a && a.status !== 'offline' && (!sceneKey || a.scene === sceneKey));
    return Number(limit) > 0 ? list.slice(0, limit) : list;
  };
  A.actTitleShort = function (title) {
    const s = String(title || '').replace(/【.*?】/g, '').trim();
    return s.length > 18 ? s.slice(0, 18) + '…' : s;
  };
  A.openActivityDetail = function (id) {
    const a = (DATA.ACTIVITIES || []).find(x => x.id === id);
    if (!a) return;
    const isJt = /^jutuike_\d+$/.test(String(a.id));
    A.openSheet(`
      <h3>${A.esc(a.title)}</h3>
      <div class="sheet-sub">${A.esc(A.activitySceneName(a.scene))} · 服务端实时活动</div>
      <div class="card" style="padding:12px"><div class="small muted" style="line-height:1.7">${A.esc(a.rules || '以活动页实际规则为准')}</div></div>
      ${isJt ? `<button class="btn" onclick="App.openActivityLink('${A.esc(a.id)}')">${A.state.opened ? '生成专属转链（真实 sid）' : '获取活动链接'}</button>
      <button class="btn soft" style="margin-top:8px" onclick="App.openActivityLink('${A.esc(a.id)}', true)">${A.state.opened ? '生成好友分享路径' : '分享给好友（需开通推客）'}</button>` : ''}
      <button class="btn ghost" style="margin-top:8px" onclick="App.closeSheet()">关闭</button>
    `);
  };
  A.openActivityLink = async function (id, share) {
    if (!window.CPS_API || !CPS_API.user) { A.toast('请先登录后转链'); return; }
    if (share && !A.state.opened) { A.toast('请先 0 元开通推客后再分享赚佣金'); A.go('promoter'); return; }
    const a = (DATA.ACTIVITIES || []).find(x => x.id === id);
    A.toast('正在生成真实推广链接…');
    try {
      const ct = (A.hashQuery && A.hashQuery().ct) || '';
      const body = share ? { share: true } : (ct ? { clickToken: ct } : {});
      const res = await CPS_API.activityLink(id, body);
      if (res.shareOnly) {
        const link = res.sharePath ? (location.origin + location.pathname + '#' + res.sharePath) : '';
        A._miniSharePayload = { page: 'activity', id: String(id), ct: String(res.clickToken || ''), title: (a && a.title) || res.title || '活动详情', text: res.shareText || '' };
        A.openSheet(`
          <h3>好友分享路径</h3>
          <div class="sheet-sub">好友打开后将生成好友专属 sid 链接，成交订单计入你的分享佣金</div>
          <div class="card" style="padding:11px 12px;margin-bottom:10px;background:#FAFBFD">
            <div class="small muted" style="margin-bottom:3px">分享链接</div>
            <div class="small" style="word-break:break-all;color:var(--ink2)">${A.esc(link || res.miniPath || '')}</div>
            <button class="btn soft sm" style="margin-top:8px" onclick="App.copyText('${A.esc(link)}')">复制链接</button>
          </div>
          ${A.isMiniProgramEnv() ? `<button class="btn" onclick="App.openMiniSharePage()">转发给微信好友（小程序卡片）</button>` : ''}
          <button class="btn ${A.isMiniProgramEnv() ? 'soft' : ''}" style="margin-top:8px" onclick="App.copyText('${A.esc(res.shareText || '')}')">复制分享文案</button>
          <button class="btn ghost" style="margin-top:8px" onclick="App.closeSheet()">关闭</button>
        `);
        if (A.isMiniProgramEnv()) { A.openMiniSharePage(); }
        return;
      }
      const url = res.url || res.h5 || res.longUrl || '';
      A._miniSharePayload = res.sharePath ? { page: 'activity', id: String(id), ct: String(res.clickToken || res.sid || ''), title: (a && a.title) || res.title || '活动详情', text: res.shareText || '' } : null;
      A.openSheet(`
        <h3>${A.esc(a ? a.title : (res.title || '活动转链'))}</h3>
        <div class="sheet-sub">真实转链成功 · sid ${A.esc(res.sid || '')}</div>
        <div class="card" style="padding:11px 12px;margin-bottom:10px;background:#FAFBFD">
          <div class="small muted" style="margin-bottom:3px">推广链接（带上游 sid，成交自动归因）</div>
          <div class="small" style="word-break:break-all;color:var(--ink2)">${A.esc(url)}</div>
          <button class="btn soft sm" style="margin-top:8px" onclick="App.copyText('${A.esc(url)}')">复制链接</button>
        </div>
        <button class="btn" onclick="App.copyText('${A.esc(res.shareText || '')}')">复制分享文案</button>
        ${res.sharePath && !A.isMiniProgramEnv() ? `<button class="btn soft" style="margin-top:8px" onclick="App.copyText('${A.esc(location.origin + location.pathname + '#' + res.sharePath)}')">复制好友分享路径</button>` : ''}
        ${res.sharePath && A.isMiniProgramEnv() ? `<button class="btn soft" style="margin-top:8px" onclick="App.openMiniSharePage()">转发给微信好友（小程序卡片）</button>` : ''}
        <button class="btn ghost" style="margin-top:8px" onclick="App.closeSheet()">关闭</button>
      `);
    } catch (e) {
      A.toast('转链失败：' + ((e && e.message) || '请稍后重试'));
    }
  };

  /* 活动专题页（分享链接 #/activity/:id?ct=... 落地点，避免分享链接跳回首页） */
  A.registerPage('activity', (param) => {
    const id = String(param || '');
    const a = (DATA.ACTIVITIES || []).find(x => x.id === id);
    if (!a) {
      return {
        title: '活动详情', back: true, tab: false,
        html: `<div class="page">${A.empty('ticket', '活动不存在或已下线', '请返回首页查看其他优惠活动')}<button class="btn" onclick="App.tabGo('home')">返回首页</button></div>`
      };
    }
    const isJt = /^jutuike_\d+$/.test(String(a.id));
    return {
      title: '活动详情', back: true, tab: false,
      html: `
      <div class="page">
        <div class="card">
          <div class="sec-h" style="margin-top:0"><h3><i></i>${A.esc(a.title)}</h3></div>
          <div class="small muted" style="margin-bottom:8px">${A.esc(A.activitySceneName(a.scene))} · 服务端实时活动</div>
          <div class="small" style="color:var(--ink2);line-height:1.8">${A.esc(a.rules || '以活动页实际规则为准')}</div>
        </div>
        ${isJt ? `<div class="card">
          <button class="btn" onclick="App.openActivityLink('${A.esc(a.id)}')">${A.state.opened ? '生成专属转链（真实 sid）' : '获取活动链接'}</button>
          <button class="btn soft" style="margin-top:8px" onclick="App.openActivityLink('${A.esc(a.id)}', true)">${A.state.opened ? '分享给好友赚佣金' : '分享给好友（需开通推客）'}</button>
          <div class="tip" style="margin-top:10px">${A.icon('info')}<span>好友通过你的分享下单后按上游 sid 自动归因，结算后计入分享佣金；本平台不参与交易与售后。</span></div>
        </div>` : `<div class="tip">${A.icon('info')}<span>该活动由原平台提供，具体优惠与下单以原平台页面为准。</span></div>`}
        <button class="btn ghost" onclick="App.tabGo('home')">返回首页看更多优惠</button>
      </div>`
    };
  });

  /* ===== 登录 ===== */
  A.registerPage('login', () => ({
    title: '登录',
    tab: false,
    right: '',
    html: `
      <div class="login-wrap">
        <div>
          <div class="login-brand">
            <div class="logo">${A.icon('sparkle')}</div>
            <h1>算利聚合</h1>
            <p>先领券，再比价，下单更省。<br>微信一键登录，开启你的省钱之旅。</p>
            <div class="login-feats">
              <div class="login-feat"><i>${A.icon('ticket')}</i>官方隐藏券与活动价，天天可领</div>
              <div class="login-feat"><i>${A.icon('search')}</i>外卖同店同套餐比价，电商多平台同页选</div>
              <div class="login-feat"><i>${A.icon('gift')}</i>登录即享自购返现，开通推客后分享再赚佣金</div>
            </div>
          </div>
        </div>
        <div class="login-actions">
          <button class="btn" onclick="App.login()">微信一键登录</button>
          <div class="login-agree">
            <span class="check on" id="loginAgree" onclick="this.classList.toggle('on')">${A.icon('check')}</span>
            <span>登录即表示同意《用户协议》《隐私政策》；登录后自购可享返现，开通推客后分享给好友下单可另得分享佣金。</span>
          </div>
        </div>
      </div>`
  }));

  /* ===== 首页 ===== */
  A.homeSort = null;
  function soldNum(t) {
    const m = String(t || '').replace(/,/g, '').match(/([\d.]+)(万)?/);
    if (!m) return 0;
    return parseFloat(m[1]) * (m[2] ? 10000 : 1);
  }
  A.setHomeSort = function (k) { A.homeSort = k; A.render(); };
  A.registerPage('home', () => {
    const s = A.state;
    const sortKey = A.homeSort || (s.settings && s.settings.homeSortDefault) || '综合';
    const loc = App.location();
    let list = DATA.recommendProducts(loc, 14);
    if (sortKey === '热销') list = list.slice().sort((a, b) => soldNum(b.sold) - soldNum(a.sold));
    if (sortKey === '低价') list = list.slice().sort((a, b) => a.price - b.price);
    const locShort = loc.cityName.replace(/市$/, '') + '·' + loc.district.replace(/[区县市]$/, '');
    return {
      title: '算利聚合 · 领券省钱',
      tab: 'home',
      html: `
      <div class="home-hero">
        ${A.api.notice ? `<div style="position:relative;z-index:1;font-size:10.5px;line-height:1.5;color:#fff;background:rgba(255,255,255,.18);border:1px solid rgba(255,255,255,.22);border-radius:8px;padding:4px 10px;margin-bottom:9px;text-align:center">${A.esc(A.api.notice)}</div>` : ''}
        <div class="hh-top">
          <div class="loc" style="cursor:pointer" onclick="App.openLocationPicker()" title="点击选择省 / 市 / 区">${A.icon('mapPin')}<span>${A.esc(locShort)}</span>${A.icon('chev')} <span class="status-pill">${A.statePill()}</span></div>
        </div>
        <div class="home-search" onclick="App.go('search')">
          ${A.icon('search')}<span style="flex:1;color:#9AA1AD">搜返利：商品 / 隐藏券 / 品牌，例如 抽纸、咖啡</span><span>搜索</span>
        </div>
        <div class="home-steps">
          <button onclick="App.go('search')"><em>1</em><span><b>搜返利</b><small>领券比价</small></span></button>
          <button onclick="App.go('orders')"><em>2</em><span><b>查订单</b><small>进度自动同步</small></span></button>
          <button onclick="App.go('${s.opened ? 'withdraw' : 'promoter'}')"><em>3</em><span><b>${s.opened ? '去提现' : '开通推客'}</b><small>${s.opened ? (Number(s.cash) > 0 ? A.money(s.cash) + ' 可提现' : (s.beans >= 100 ? A.money(s.beans / 100) + ' 可换钱' : '金豆到账可提现')) : '0 元开通享返利'}</small></span></button>
        </div>
      </div>
      <div class="home-body">
        <div class="scene-grid">
          ${DATA.SCENES.map(sc => {
            const act = sc.key === 'price-tool' ? "App.go('price-tool')" : `App.go('scene/${sc.key}')`;
            return `<div class="scene" onclick="${act}">
              <div class="sc-ic" style="background:${sc.color};color:${sc.ink}">${A.icon(sc.icon)}</div>
              <b>${sc.name}</b><span>${sc.desc.split(' · ')[0]}</span>
            </div>`;
          }).join('')}
        </div>
        <div class="sec-h"><h3><i></i>精选推荐</h3></div>
        <div class="sort-tabs">
          ${[['综合','综合推荐'],['热销','热销榜'],['低价','价格最低']].map(x => `<button class="${sortKey === x[0] ? 'on' : ''}" onclick="App.setHomeSort('${x[0]}')">${x[1]}</button>`).join('')}
        </div>
        ${list.map(A.prodCard).join('')}
        <div class="small muted" style="text-align:center;padding:10px 0 4px">— 已经到底了，更多优惠持续上新 —</div>
      </div>`
    };
  });

  /* ===== 外卖频道：顶部多平台平台券横幅 ===== */
  A.WAIMAI_COUPONS = [
    { id:'wm-cp-1', platform:'饿了么', title:'无门槛减 5', threshold:0, discount:5, desc:'外卖通用红包 · 新老客可领', valid:'今日有效' },
    { id:'wm-cp-2', platform:'饿了么', title:'满 15 减 8', threshold:15, discount:8, desc:'低门槛高折扣 · 外卖套餐可用', valid:'今日有效' },
    { id:'wm-cp-3', platform:'抖音团购', title:'满 18 减 9', threshold:18, discount:9, desc:'到店 / 外卖套餐券可用，以平台展示为准', valid:'当日有效' },
    { id:'wm-cp-4', platform:'美团外卖', title:'满 20 减 10', threshold:20, discount:10, desc:'天天神券 · 外卖套餐券可用', valid:'今日有效' },
    { id:'wm-cp-5', platform:'美团外卖', title:'满 30 减 8', threshold:30, discount:8, desc:'外卖通用红包', valid:'当日有效' },
    { id:'wm-cp-6', platform:'美团外卖', title:'满 50 减 20', threshold:50, discount:20, desc:'大额券 · 适合多人餐', valid:'当日有效' }
  ];
  A.wmCouponState = { platform: '全部平台', sort: '综合最优惠' };
  A.couponRatio = c => c.threshold > 0 ? Math.min(1, c.discount / c.threshold) : 1;
  A.couponScore = function (c) {
    const ratio = A.couponRatio(c);
    const low = c.threshold > 0 ? Math.max(0, 1 - c.threshold / 50) : 1;
    return ratio * 60 + low * 40;
  };
  A.wmCouponsSorted = function () {
    const st = A.wmCouponState || { platform: '全部平台', sort: '综合最优惠' };
    let list = A.WAIMAI_COUPONS.filter(c => DATA.isPlatformConnected(c.platform)).filter(c => st.platform === '全部平台' || c.platform === st.platform);
    if (st.sort === '门槛最低') list = list.slice().sort((a, b) => a.threshold - b.threshold || b.discount - a.discount);
    else if (st.sort === '折扣最高') list = list.slice().sort((a, b) => A.couponRatio(b) - A.couponRatio(a) || b.discount - a.discount);
    else list = list.slice().sort((a, b) => A.couponScore(b) - A.couponScore(a));
    return list;
  };
  A.setWmCouponFilter = function (kind, val) {
    A.wmCouponState = A.wmCouponState || { platform: '全部平台', sort: '综合最优惠' };
    A.wmCouponState[kind] = val;
    A.openWaimaiCoupons();
  };
  A.waimaiBannerHtml = function () {
    const s = A.state;
    const claimed = s.waimaiCoupons || [];
    const list = A.WAIMAI_COUPONS.filter(c => DATA.isPlatformConnected(c.platform)).sort((a, b) => A.couponScore(b) - A.couponScore(a));
    if (!list.length) return '';
    const best = list[0];
    const plats = Array.from(new Set(list.map(c => c.platform)));
    return `<div class="wm-coupon-banner">
      <div class="wm-cb-l">
        <span class="wm-cb-tag">已接入平台券 · 综合最优惠</span>
        <b>${A.esc(best.platform)} ${A.esc(best.title)} · 今日最划算</b>
        <span>${plats.join(' / ')} · 门槛低、折扣高优先${claimed.length ? ` · 已领 ${claimed.length} 张` : ''}</span>
      </div>
      <button class="btn sm" onclick="App.openWaimaiCoupons()">${claimed.length ? '已领券 · 查看' : '立即领券'}</button>
    </div>`;
  };
  A.openWaimaiCoupons = function () {
    const s = A.state;
    const claimed = s.waimaiCoupons || [];
    const connectedPlat = Array.from(new Set(A.WAIMAI_COUPONS.filter(c => DATA.isPlatformConnected(c.platform)).map(c => c.platform)));
    let st = A.wmCouponState || { platform: '全部平台', sort: '综合最优惠' };
    const platforms = ['全部平台', ...connectedPlat];
    if (!platforms.includes(st.platform)) { st.platform = '全部平台'; A.wmCouponState = st; }
    const sorts = ['综合最优惠', '门槛最低', '折扣最高'];
    const list = A.wmCouponsSorted();
    A.openSheet(`
      <h3>领多平台外卖券</h3>
      <div class="sheet-sub">${connectedPlat.join(' / ') || '已接入平台'}券池，按门槛低、折扣高综合推荐；券由对应平台发放与核销</div>
      <div class="pill-tabs" style="padding:2px 0 4px">
        ${platforms.map(p => `<button class="${st.platform === p ? 'on' : ''}" onclick="App.setWmCouponFilter('platform', '${p}')">${p}</button>`).join('')}
      </div>
      <div class="pill-tabs" style="padding:2px 0 8px">
        ${sorts.map(x => `<button class="${st.sort === x ? 'on' : ''}" onclick="App.setWmCouponFilter('sort', '${x}')">${x}</button>`).join('')}
      </div>
      ${list.length ? list.map((c, i) => {
        const got = claimed.includes(c.id);
        const ratio = A.couponRatio(c);
        const discountTag = c.threshold > 0 ? `${(ratio * 10).toFixed(1).replace(/\.0$/, '')} 折` : '无门槛';
        const isBest = i === 0 && st.sort === '综合最优惠';
        return `<div class="card" style="display:flex;align-items:center;gap:10px;padding:11px 12px;margin-bottom:8px">
          <div style="min-width:76px;text-align:center;color:#D95F00">
            <b style="font-size:14px">${A.esc(c.title)}</b>
            <div class="small muted">${A.esc(c.platform)}</div>
          </div>
          <div style="flex:1;min-width:0">
            <div class="small" style="font-weight:600;color:var(--ink)">${A.esc(c.desc)}</div>
            <div class="small muted" style="margin-top:3px">${discountTag} · ${A.esc(c.valid)}${isBest ? ' · <b style="color:#D95F00">综合最优惠</b>' : ''}</div>
          </div>
          <button class="btn xs ${got ? 'ghost' : ''}" ${got ? 'disabled style="opacity:.6"' : `onclick="App.claimWaimaiCoupon('${c.id}')"`}>${got ? '已领取' : '领取'}</button>
        </div>`;
      }).join('') : A.empty('ticket', '该平台暂无可领券', '切换其他平台或稍后再来看看')}
      <div class="tip" style="margin-top:4px">${A.icon('info')}<span>优惠券由对应平台发放与核销，本平台仅提供领取入口；实际可用门槛、门店与有效期以平台页面为准。</span></div>
      <button class="btn ghost" style="margin-top:8px" onclick="App.closeSheet()">关闭</button>
    `);
  };
  A.claimWaimaiCoupon = function (id) {
    const s = A.state;
    s.waimaiCoupons = s.waimaiCoupons || [];
    if (!s.waimaiCoupons.includes(id)) s.waimaiCoupons.push(id);
    A.save();
    A.closeSheet();
    A.render();
    A.toast('领取成功，下单自动抵扣');
  };

  /* ===== 外卖：同店多平台对比与套餐聚合 ===== */
  A.waimaiStoreList = function (list) {
    const s = A.state;
    const stores = [];
    list.forEach(p => {
      const sid = p.storeId || p.storeName || p.id;
      let st = stores.find(x => x.sid === sid);
      if (!st) { st = { sid, name: p.storeName || p.platform, addr: p.storeAddr || '', city: p.city || '', pkgs: [] }; stores.push(st); }
      st.pkgs.push(p);
    });
    return stores.map(st => {
      const platMap = {};
      st.pkgs.forEach(p => {
        DATA.compares(p).forEach(c => {
          if (!platMap[c.platform]) platMap[c.platform] = { platform: c.platform, min: c.price, count: 0 };
          platMap[c.platform].count += 1;
          if (c.price < platMap[c.platform].min) platMap[c.platform].min = c.price;
        });
      });
      const plats = Object.values(platMap).sort((a, b) => a.min - b.min);
      const minP = plats.length ? Math.min.apply(null, plats.map(x => x.min)) : Math.min.apply(null, st.pkgs.map(p => p.price));
      const bestPlat = plats[0] ? plats[0].platform : '';
      return `<div class="card" style="padding:11px 12px;margin-bottom:10px">
      <div style="display:flex;align-items:flex-start;gap:8px">
        <span class="icon-tile" style="background:#FFF3EA;color:#FF7A1A">${A.icon('store')}</span>
        <div style="flex:1;min-width:0">
          <b style="font-size:13px">${A.esc(st.name)}</b>
          <div class="small muted" style="margin-top:2px">${A.esc(st.addr)}${st.city ? ' · ' + A.esc(st.city) : ''}</div>
        </div>
        <span class="badge orange">${plats.length > 1 ? '同店同套餐比价' : '同店套餐'}</span>
      </div>
      <div class="wm-plat-compare">
        ${plats.length ? plats.map(pl => `<div class="wm-plat-row">
          <div><b>${A.esc(pl.platform)} · 已接入</b><span>同店 ${pl.count} 个套餐可售${pl.platform === bestPlat && plats.length > 1 ? ' · 当前同店最低' : ''} · 同店同套餐可跨平台比价</span></div>
          <div class="wm-plat-price">${A.money(pl.min)} 起</div>
        </div>`).join('') : `<div class="wm-plat-row"><div><b>暂无可用同店报价</b><span>当前已接入平台暂无该门店套餐</span></div><div class="wm-plat-price">—</div></div>`}
      </div>
      <div class="wm-pkg-h">同店套餐（${plats.map(x => A.esc(x.platform)).join(' / ') || '已接入平台'}）· 同一套餐可点入查看跨平台同款比价，不同套餐不参与同款比价</div>
      ${st.pkgs.map(p => {
        const rb = A.selfRebate(p);
        const cps = DATA.compares(p);
        const bestP = cps.length ? cps[0].price : p.price;
        return `<div onclick="App.go('product/${p.id}')" style="display:flex;align-items:center;gap:9px;padding:8px 0;border-top:1px dashed #EEF1F5">
          <span style="font-size:22px;flex:none">${p.emoji}</span>
          <div style="flex:1;min-width:0">
            <b style="font-size:12.5px;display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${A.esc(p.title)}</b>
            <span class="small muted">${A.esc(p.pkgSpec || p.spec)}${cps.length > 1 ? ` · 已匹配 ${cps.length} 个平台同款` : ''}${rb ? ` · 预估返 ${rb.beans} 金豆` : ''}</span>
          </div>
          <div style="text-align:right;flex:none">
            <b class="orange" style="font-size:14px">${A.money(bestP)}</b>
            <div class="small muted" style="text-decoration:line-through">${A.money(p.origPrice)}</div>
          </div>
        </div>`;
      }).join('')}
    </div>`;
    }).join('');
  };

  /* ===== 场景频道 ===== */
  A.sceneSource = '全部';
  A.setSceneSource = function (k) { A.sceneSource = k; A.render(); };
  A.wmSceneKw = '';
  A.gbKw = ''; A.gbCat = '全部';
  A.GB_CATS = ['全部', '美食', '连锁餐饮', '休闲娱乐', '娱乐', '足疗', '美发', '亲子', '购物', '酒店民宿', '其他'];
  function gbCategory(p) {
    if (p.category) return p.category;
    const t = p.title + (p.pkgSpec || '') + (p.tags || []).join('');
    if (/足疗|按摩|养生|SPA/i.test(t)) return '足疗';
    if (/美发|理发|剪发|烫发|染发|丽人/.test(t)) return '美发';
    if (/亲子|儿童|乐园|动物园|水族馆/.test(t)) return '亲子';
    if (/酒店|民宿|客栈/.test(t)) return '酒店民宿';
    if (/超市|购物|百货|商场/.test(t)) return '购物';
    if (/影城|观影|电影|KTV|桌游|娱乐/.test(t)) return '娱乐';
    if (/火锅|餐|奶茶|茶|咖啡|美食|代金券|小吃/.test(t)) return '美食';
    return '其他';
  }
  A.gbCats = function () {
    const base = A.GB_CATS.slice();
    DATA.PRODUCTS.forEach(p => {
      if (p.scene !== 'groupbuy') return;
      const c = gbCategory(p);
      if (!base.includes(c)) base.push(c);
    });
    return base;
  };
  A.hotelType = '全部'; A.hotelKw = '';
  A.ticketCat = '全部'; A.ticketKw = '';
  A.instantCat = '全部'; A.instantKw = '';
  A.hotelDest = null;
  A.movieType = '全部'; A.movieKw = '';
  A.rideType = '全部'; A.rideKw = '';
  A.expressType = '全部'; A.expressKw = '';
  A.softwareCat = '全部'; A.softwareKw = '';
  // 统一场景搜索框：与团购页一致的输入框 + 搜索按钮
  A.sceneSearchBar = function (id, value, placeholder, handler) {
    return `<div class="search-head gb-search scene-search">
      <input class="input" id="${id}" value="${A.esc(value || '')}" placeholder="${placeholder}" onkeydown="if(event.key==='Enter')App.${handler}()">
      <button class="btn" onclick="App.${handler}()">搜索</button>
    </div>`;
  };
  A.doWmSceneSearch = function () { A.wmSceneKw = ((document.getElementById('wmSceneInput') || {}).value || '').trim(); A.render(); };
  A.setWmSceneKw = function (k) { A.wmSceneKw = k; A.render(); };
  A.doGbSearch = function () { A.gbKw = ((document.getElementById('gbInput') || {}).value || '').trim(); A.render(); };
  A.setGbCat = function (c) { A.gbCat = c; A.render(); };
  A.setHotelType = function (t) { A.hotelType = t; A.render(); };
  A.doHotelSearch = function () { A.hotelKw = ((document.getElementById('hotelInput') || {}).value || '').trim(); A.render(); };
  A.openHotelDest = function () {
    const cur = App.location();
    const pick = A.hotelDest || { province: cur.province, cityName: cur.cityName, district: cur.district };
    A._hotelPick = { ...pick };
    A.openSheet(`
      <h3>选择入住目的地</h3>
      <div class="sheet-sub">默认使用当前定位 · ${A.esc(cur.fullAddress)}，也可手动选择其他城市 / 区县</div>
      <div class="search-head" style="margin-bottom:8px">
        <input class="input" id="hotelDestSearch" placeholder="搜索省 / 市 / 区，例如 上海 / 南京 / 鼓楼" oninput="App.filterHotelDest(this.value)">
      </div>
      <div id="hotelDestCascade">${A.hotelDestCascadeHtml()}</div>
      <div id="hotelDestResults"></div>
      <button class="btn soft" style="margin-top:6px" onclick="App.useLocatedHotelDest()">使用当前定位（${A.esc(cur.cityName + ' · ' + cur.district)}）</button>
    `);
  };
  A.hotelDestCascadeHtml = function () {
    const p = A._hotelPick || A.hotelDest || App.location();
    const reg = DATA.REGIONS.find(x => x.province === p.province) || DATA.REGIONS[0];
    const cityObj = reg.cities.find(x => x.city === p.cityName) || reg.cities[0];
    const districts = cityObj.districts || [];
    const dist = districts.includes(p.district) ? p.district : districts[0];
    const col = (items, current, fn) => `<div class="loc-col">${items.map(x => `<button class="loc-opt ${x === current ? 'on' : ''}" onclick="${fn}('${A.esc(x)}')">${A.esc(x)}</button>`).join('')}</div>`;
    return `<div class="loc-crumb">已选：${A.esc(p.province)} · ${A.esc(p.cityName)} · ${A.esc(dist)}</div>
      <div class="loc-cascade">
        ${col(DATA.REGIONS.map(x => x.province), p.province, 'App.hotelPickProvince')}
        ${col(reg.cities.map(x => x.city), p.cityName, 'App.hotelPickCity')}
        ${col(districts, dist, 'App.hotelPickDistrict')}
      </div>
      <div class="loc-col-head"><span>省</span><span>市</span><span>区 / 县</span></div>
      <button class="btn primary" style="margin-top:8px" onclick="App.confirmHotelDest()">选择该目的地</button>`;
  };
  A.refreshHotelDestCascade = function () {
    const box = document.getElementById('hotelDestCascade');
    if (box) box.innerHTML = A.hotelDestCascadeHtml();
    const res = document.getElementById('hotelDestResults');
    if (res) res.innerHTML = '';
  };
  A.hotelPickProvince = function (province) {
    const reg = DATA.REGIONS.find(x => x.province === province) || DATA.REGIONS[0];
    A._hotelPick = { province: reg.province, cityName: reg.cities[0].city, district: reg.cities[0].districts[0] };
    A.refreshHotelDestCascade();
  };
  A.hotelPickCity = function (city) {
    const p = A._hotelPick || App.location();
    const reg = DATA.REGIONS.find(x => x.province === p.province) || DATA.REGIONS[0];
    const ct = reg.cities.find(x => x.city === city) || reg.cities[0];
    A._hotelPick = { province: reg.province, cityName: ct.city, district: ct.districts[0] };
    A.refreshHotelDestCascade();
  };
  A.hotelPickDistrict = function (district) {
    const p = A._hotelPick || App.location();
    const reg = DATA.REGIONS.find(x => x.province === p.province) || DATA.REGIONS[0];
    const ct = reg.cities.find(x => x.city === p.cityName) || reg.cities[0];
    A._hotelPick = { province: reg.province, cityName: ct.city, district: ct.districts.includes(district) ? district : ct.districts[0] };
    A.refreshHotelDestCascade();
  };
  A.confirmHotelDest = function () {
    const p = A._hotelPick || App.location();
    A.hotelDest = { ...p };
    A.closeSheet();
    A.render();
    A.toast('已选择目的地：' + p.cityName + ' · ' + p.district);
  };
  A.useLocatedHotelDest = function () {
    A.hotelDest = null;
    A.closeSheet();
    A.render();
    A.toast('已使用当前定位');
  };
  A.filterHotelDest = function (kw) {
    const k = String(kw || '').trim().toLowerCase();
    const cascade = document.getElementById('hotelDestCascade');
    const res = document.getElementById('hotelDestResults');
    if (!res) return;
    if (!k) { if (cascade) cascade.style.display = ''; res.innerHTML = ''; return; }
    if (cascade) cascade.style.display = 'none';
    const hits = [];
    DATA.REGIONS.forEach(reg => reg.cities.forEach(ct => ct.districts.forEach(d => {
      const full = reg.province + ct.city + d;
      if (full.toLowerCase().includes(k)) hits.push({ province: reg.province, city: ct.city, district: d });
    })));
    if (!hits.length) { res.innerHTML = `<div class="small muted" style="text-align:center;padding:16px 0">未找到匹配城市，请尝试其他省 / 市 / 区</div>`; return; }
    res.innerHTML = `<div style="max-height:42vh;overflow:auto;margin-top:4px">${hits.slice(0, 30).map(h => `<button class="btn ghost sm" style="width:100%;justify-content:flex-start;margin-bottom:6px" onclick="App.pickHotelDest('${A.esc(h.province)}','${A.esc(h.city)}','${A.esc(h.district)}')">${A.esc(h.province)} · ${A.esc(h.city)} · ${A.esc(h.district)}</button>`).join('')}</div>`;
  };
  A.pickHotelDest = function (province, cityName, district) {
    A.hotelDest = { province, cityName, district };
    A.closeSheet();
    A.render();
    A.toast('已选择目的地：' + cityName + ' · ' + district);
  };
  A.setMovieType = function (t) { A.movieType = t; A.render(); };
  A.doMovieSearch = function () { A.movieKw = ((document.getElementById('movieInput') || {}).value || '').trim(); A.render(); };
  A.setRideType = function (t) { A.rideType = t; A.render(); };
  A.doRideSearch = function () { A.rideKw = ((document.getElementById('rideInput') || {}).value || '').trim(); A.render(); };
  A.setExpressType = function (t) { A.expressType = t; A.render(); };
  A.doExpressSearch = function () { A.expressKw = ((document.getElementById('expressInput') || {}).value || '').trim(); A.render(); };
  A.setSoftwareCat = function (c) { A.softwareCat = c; A.render(); };
  A.doSoftwareSearch = function () { A.softwareKw = ((document.getElementById('softwareInput') || {}).value || '').trim(); A.render(); };
  A.setTicketCat = function (c) { A.ticketCat = c; A.render(); };
  A.doTicketSearch = function () { A.ticketKw = ((document.getElementById('ticketInput') || {}).value || '').trim(); A.render(); };
  A.fillTicketKw = function (k) { A.ticketKw = k; A.render(); };
  A.setInstantCat = function (c) { A.instantCat = c; A.render(); };
  A.doInstantSearch = function () { A.instantKw = ((document.getElementById('instantInput') || {}).value || '').trim(); A.render(); };
  A.fillInstantKw = function (k) { A.instantKw = k; A.render(); };
  A.goPricePaste = function () { A.priceTab = 'paste'; A.render(); A.go('price-tool'); };
  A.sceneCard = function (p, cta) {
    const s = A.state;
    const cps = DATA.compares(p);
    const rb = A.selfRebate(p);
    const saved = Math.max(0, p.origPrice - p.price);
    return `<div class="card" style="padding:11px;margin-bottom:10px">
      <div style="display:flex;gap:10px;align-items:center" onclick="App.go('product/${p.id}')">
        <div class="oc-pic" style="width:58px;height:58px;border-radius:12px;display:grid;place-items:center;font-size:28px;background:${p.bg};flex:none">${p.emoji}</div>
        <div style="flex:1;min-width:0">
          <b style="font-size:13px;display:block;line-height:1.35">${A.esc(p.title)}</b>
          <div class="small muted" style="margin-top:3px">${A.esc(p.spec)}${p.storeName ? ' · ' + A.esc(p.storeName) : ''}</div>
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:4px">
            <span class="badge orange">${A.esc(p.platform)}</span>
            ${p.scene === 'waimai' && cps.length > 1 ? `<span class="badge blue">同店同套餐 ${cps.length} 平台比价</span>` : ''}
            ${p.tags.slice(0, 2).map(t => `<span class="badge">${A.esc(t)}</span>`).join('')}
          </div>
        </div>
      </div>
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:9px">
        <div><span class="price"><small>¥</small>${p.price.toFixed(p.price % 1 === 0 ? 0 : 1)}</span><span class="price-ori">¥${p.origPrice.toFixed(1)}</span>${saved > 0 ? `<span class="coupon-tag">省 ¥${saved.toFixed(1)}</span>` : ''}${rb ? `<span class="small orange" style="margin-left:5px">预估返 ${rb.beans} 金豆</span>` : ''}</div>
        <div style="display:flex;gap:6px;flex:none">
          <button class="btn xs" onclick="App.go('product/${p.id}')">${cta || '立即领券'}</button>
        </div>
      </div>
    </div>`;
  };
  A.ecState = { kw: '', cat: '全部', sort: '综合', platform: '全部' };
  A.doEcSearch = function () {
    const el = document.getElementById('ecInput');
    A.ecState.kw = ((el && el.value) || '').trim();
    A.render();
  };
  A.fillEcKw = function (k) { A.ecState.kw = k; A.render(); };
  A.setEcCat = function (c) { A.ecState.cat = c; A.render(); };
  A.setEcSort = function (s) { A.ecState.sort = s; A.render(); };
  A.setEcPlatform = function (p) { A.ecState.platform = p; A.render(); };
  A.ecOfferCard = function (o) {
    const p = DATA.product(o.pid) || {};
    const taobao = DATA.isTaobaoPlatform(o.platform, p.channelKey);
    const direct = p.linkCapability && p.linkCapability !== 'generic' && p.linkCapability !== 'copy_code' && !taobao;
    const saved = Math.max(0, Number(o.origPrice || 0) - Number(o.price || 0));
    const cta = taobao ? '复制淘口令' : (direct ? '去' + o.platform + '下单' : '领券去' + o.platform);
    return `<div class="card" style="padding:11px;margin-bottom:10px">
      <div style="display:flex;gap:10px;align-items:center" onclick="App.openOffer('${o.id}')">
        <div class="oc-pic" style="width:58px;height:58px;border-radius:12px;display:grid;place-items:center;font-size:28px;background:${o.bg || '#F1F4F9'};flex:none">${o.emoji || '🛍️'}</div>
        <div style="flex:1;min-width:0">
          <b style="font-size:13px;display:block;line-height:1.35">${A.esc(o.title)}</b>
          <div class="small muted" style="margin-top:3px">${A.esc(o.spec || '')}</div>
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:4px">
            <span class="badge orange">${A.esc(o.platform)}</span>
            ${taobao ? `<span class="badge" style="background:#FFF3E8;color:#D95F00">复制淘口令</span>` : (direct ? `<span class="badge blue">直达下单</span>` : `<span class="badge">领券 / 搜索</span>`)}
            ${(p.tags || []).slice(0, 2).map(t => `<span class="badge">${A.esc(t)}</span>`).join('')}
          </div>
        </div>
      </div>
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:9px">
        <div><span class="price"><small>¥</small>${Number(o.price).toFixed(Number(o.price) % 1 === 0 ? 0 : 1)}</span>${saved > 0 ? `<span class="price-ori">¥${Number(o.origPrice).toFixed(1)}</span><span class="coupon-tag">省 ¥${saved.toFixed(1)}</span>` : ''}</div>
        <div style="display:flex;gap:6px;flex:none">
          <button class="btn xs" onclick="App.openOfferSheet('${o.id}')">${cta}</button>
        </div>
      </div>
    </div>`;
  };
  A.sceneNote = function (text, orange) {
    if (!text) return '';
    return `<div class="tip ${orange ? 'orange' : ''}" style="margin-bottom:9px">${A.icon('info')}<span>${text}</span></div>`;
  };
  A.travelPage = function () {
    const acts = A.realActivities('travel', 0);
    const jtActs = acts.filter(a => /^jutuike_\d+$/.test(String(a.id)));
    const entry = (kind, title, desc, platforms) => `<div class="card" style="padding:12px;margin-bottom:10px">
      <div style="display:flex;align-items:center;gap:10px">
        <span class="icon-tile" style="background:#EAF2FF;color:#3B7BFF">${A.icon(kind === 'flight' ? 'plane' : 'ticket')}</span>
        <div style="flex:1;min-width:0"><b style="font-size:13px">${title}</b><div class="small muted" style="margin-top:2px">${desc}</div></div>
      </div>
      <div class="pill-tabs" style="padding:10px 0 0">
        ${platforms.map(pl => `<button onclick="App.openTravelEntry('${kind}','${pl}')">去${pl}选择${kind === 'flight' ? '航班' : '车次'}</button>`).join('')}
      </div>
    </div>`;
    return {
      title: '机票火车票',
      back: true,
      tab: false,
      html: `<div class="page">
        ${A.sceneNote('机票 / 火车票需要实时班次与出票接口，本平台无法预选具体车次、航班与日期；本页仅提供领券 / 活动入口，点击后跳转原平台自行选择班次、日期与舱位并下单。', true)}
        ${jtActs.length ? `<div class="sec-h"><h3><i></i>出行活动入口</h3><a>${jtActs.length} 个</a></div>
          ${jtActs.map(a => `<div class="card" style="padding:11px 12px;margin-bottom:9px;display:flex;align-items:center;gap:10px">
            <div style="flex:1;min-width:0"><b style="font-size:13px;display:block">${A.esc(a.title)}</b><span class="small muted">${A.esc(a.rules || '以活动页规则为准')}</span></div>
            <button class="btn xs" onclick="App.openActivityLink('${A.esc(a.id)}')">领出行活动券</button>
          </div>`).join('')}` : ''}
        <div class="sec-h"><h3><i></i>跳转原平台预订</h3><a>原平台选班次</a></div>
        ${entry('flight', '机票', '进入原平台选择出发地、目的地、日期与航班后下单', ['携程', '同程', '去哪儿', '飞猪'])}
        ${entry('train', '火车票', '进入原平台选择出发站、到达站、日期与车次后下单', ['携程', '同程', '去哪儿'])}
        <div class="card" style="padding:12px;background:#FAFBFD">
          <div class="small muted" style="line-height:1.7">下单、出票、改签与退票均由原平台处理；订单生成后会通过接口自动同步到本平台「订单」。</div>
          <button class="btn soft sm" style="margin-top:9px" onclick="App.go('orders')">查看订单进度</button>
        </div>
      </div>`
    };
  };
  A.openTravelEntry = function (kind, platform) {
    const label = kind === 'flight' ? '航班' : '车次';
    const url = DATA.platformEntry(platform);
    const acts = A.realActivities('travel', 0).filter(a => /^jutuike_\d+$/.test(String(a.id)));
    const act = acts[0] || null;
    A.openSheet(`
      <h3>去${A.esc(platform)}选择${label}</h3>
      <div class="sheet-sub">${A.esc(platform)} · 日期 / ${label} / 价格在原平台选择，本平台不预选</div>
      ${url ? `<div class="card" style="padding:11px 12px;margin-bottom:10px;background:#FAFBFD"><div class="small muted" style="margin-bottom:3px">原平台入口</div><div class="small" style="word-break:break-all;color:var(--ink2)">${A.esc(url)}</div></div>
      <a class="btn" href="${A.esc(url)}" target="_blank" rel="noopener">打开 ${A.esc(platform)} ${label}频道</a>
      <button class="btn soft" style="margin-top:8px" onclick="App.copyText('${A.esc(url)}')">复制链接</button>` : `<div class="tip orange" style="margin-bottom:10px">${A.icon('info')}<span>该平台暂未配置网页入口，请直接打开 ${A.esc(platform)} App 选择${label}与日期。</span></div>`}
      ${act ? `<button class="btn soft" style="margin-top:8px" onclick="App.openActivityLink('${A.esc(act.id)}')">先领出行活动券</button>` : ''}
      <div class="tip" style="margin-top:10px">${A.icon('shield')}<span>支付、出票、改签与售后均在原平台完成；订单生成后自动同步到本平台「订单」。</span></div>
      <button class="btn ghost" style="margin-top:8px" onclick="App.closeSheet()">关闭</button>
    `);
  };
  A.registerPage('scene', (key) => {
    const sc = DATA.scene(key) || DATA.SCENES[0];
    if (sc.key === 'travel') return A.travelPage();
    const baseLoc = App.location();
    const hotelDestLoc = A.hotelDest && A.hotelDest.cityName
      ? A.hotelDest
      : { province: baseLoc.province, cityName: baseLoc.cityName, district: baseLoc.district };
    const useDest = sc.key === 'hotel' || sc.key === 'ticket';
    let list = DATA.productsByLocation(sc.key, useDest ? { ...hotelDestLoc, city: hotelDestLoc.cityName } : baseLoc);
    let extra = '';
    let tip = '';
    let ecOffers = [];
    if (sc.key === 'waimai' && A.wmSceneKw) {
      const k = A.wmSceneKw.toLowerCase();
      list = list.filter(p => (p.title + p.spec + (p.brand || '') + (p.storeName || '') + p.tags.join('')).toLowerCase().includes(k));
    }
    if (sc.key === 'groupbuy') {
      if (!A.gbCats().includes(A.gbCat)) A.gbCat = '全部';
      if (A.gbCat !== '全部') list = list.filter(p => gbCategory(p) === A.gbCat);
      if (A.gbKw) { const k = A.gbKw.toLowerCase(); list = list.filter(p => (p.title + p.spec + (p.brand || '') + (p.pkgSpec || '') + (p.category || '')).toLowerCase().includes(k)); }
    }
    if (sc.key === 'hotel') {
      const hCats = ['全部', '酒店', '民宿'];
      if (!hCats.includes(A.hotelType)) A.hotelType = '全部';
      if (A.hotelType === '民宿') list = list.filter(p => p.category === '民宿');
      else if (A.hotelType === '酒店') list = list.filter(p => p.category !== '民宿' && !!p.roomId);
      if (A.hotelKw) { const k = A.hotelKw.toLowerCase(); list = list.filter(p => (p.title + p.spec + (p.hotelName || '') + (p.brand || '')).toLowerCase().includes(k)); }
    }
    if (sc.key === 'ticket') {
      const tCats = ['全部', '主题乐园', '自然人文', '博物馆', '城市观光'];
      if (!tCats.includes(A.ticketCat)) A.ticketCat = '全部';
      if (A.ticketCat !== '全部') list = list.filter(p => p.category === A.ticketCat);
      if (A.ticketKw) { const k = A.ticketKw.toLowerCase(); list = list.filter(p => (p.title + p.spec + (p.brand || '') + (p.city || '') + (p.tags || []).join('')).toLowerCase().includes(k)); }
    }
    if (sc.key === 'instant') {
      const iCats = ['全部', '闪购红包', '超市便利', '买药', '美妆百货'];
      if (!iCats.includes(A.instantCat)) A.instantCat = '全部';
      if (A.instantCat !== '全部') list = list.filter(p => p.category === A.instantCat);
      if (A.instantKw) { const k = A.instantKw.toLowerCase(); list = list.filter(p => (p.title + p.spec + (p.brand || '') + (p.category || '') + (p.tags || []).join('')).toLowerCase().includes(k)); }
    }
    if (sc.key === 'movie') {
      if (A.movieKw) { const k = A.movieKw.toLowerCase(); list = list.filter(p => (p.title + p.spec + p.platform + (p.tags || []).join('')).toLowerCase().includes(k)); }
      if (A.movieType === '单人通兑') list = list.filter(p => !p.title.includes('双人'));
      else if (A.movieType === '双人套餐') list = list.filter(p => p.title.includes('双人') || p.title.includes('套餐'));
    }
    if (sc.key === 'ride') {
      if (A.rideType === '打车') list = list.filter(p => /打车|出行/.test(p.title + p.tags.join('')));
      else if (A.rideType === '加油') list = list.filter(p => /加油|中石化/.test(p.title + p.platform + p.tags.join('')));
      if (A.rideKw) { const k = A.rideKw.toLowerCase(); list = list.filter(p => (p.title + p.spec + p.platform + (p.brand || '') + (p.tags || []).join('')).toLowerCase().includes(k)); }
    }
    if (sc.key === 'express') {
      if (A.expressType === '寄件券') list = list.filter(p => p.category === '寄件券' || /券/.test(p.title));
      else if (A.expressType === '快递会员') list = list.filter(p => p.category === '快递会员' || /会员/.test(p.title));
      if (A.expressKw) { const k = A.expressKw.toLowerCase(); list = list.filter(p => (p.title + p.spec + p.platform + (p.brand || '') + (p.category || '') + (p.tags || []).join('')).toLowerCase().includes(k)); }
    }
    if (sc.key === 'software') {
      if (A.softwareCat !== '全部') list = list.filter(p => p.category === A.softwareCat);
      if (A.softwareKw) { const k = A.softwareKw.toLowerCase(); list = list.filter(p => (p.title + p.spec + p.platform + (p.brand || '') + (p.category || '') + (p.tags || []).join('')).toLowerCase().includes(k)); }
    }
    if (sc.key === 'ec') {
      const st = A.ecState;
      const cats = ['全部', '日用百货', '美妆个护', '食品饮料', '家电数码'];
      if (!cats.includes(st.cat)) st.cat = '全部';
      const platforms = ['全部', ...Array.from(new Set(DATA.OFFERS.filter(o => o.scene === 'ec' && DATA.isPlatformConnected(o.platform)).map(o => o.platform)))];
      if (!platforms.includes(st.platform)) st.platform = '全部';
      const alias = { '抽纸': ['纸'], '纸巾': ['纸', '抽纸'], '纸': ['纸', '抽纸'], '可乐': ['可乐', '汽水', '饮料'], '坚果': ['坚果', '零食'], '牙刷': ['牙刷'], '喷雾': ['喷雾', '补水'] };
      const base = DATA.sceneOffers('ec', { platform: st.platform, cat: st.cat, sort: st.sort });
      const k = st.kw.trim().toLowerCase();
      const hit = k ? Object.keys(alias).find(a => k.includes(a)) : '';
      const terms = k ? [k, ...(hit ? alias[hit] : [])] : [];
      ecOffers = !k ? base : base.filter(o => {
        const p = DATA.product(o.pid) || {};
        const txt = [o.title, o.spec, o.brand, o.platform, o.shop, p.category, (o.keywords || []).join('')].filter(Boolean).join('').toLowerCase();
        return terms.some(t => txt.includes(t));
      });
      tip = '同一页面展示多家平台商品，点哪家就按哪家下单；淘宝 / 天猫不跳转，直接复制淘口令。';
      extra = `${A.sceneSearchBar('ecInput', st.kw, '搜商品，例如 抽纸 / 洗衣液 / 可乐', 'doEcSearch')}
          <div class="pill-tabs" style="padding:2px 0 6px">
            ${platforms.map(pl => `<button class="${st.platform === pl ? 'on' : ''}" onclick="App.setEcPlatform('${pl}')">${pl}</button>`).join('')}
          </div>
          <div class="pill-tabs" style="padding:0 0 6px">
            ${cats.map(c => `<button class="${st.cat === c ? 'on' : ''}" onclick="App.setEcCat('${c}')">${c}</button>`).join('')}
          </div>
          <div class="hot-tags" style="margin-bottom:8px">
            ${['抽纸', '洗衣液', '喷雾', '可乐', '坚果', '电动牙刷'].map(x => `<button onclick="App.fillEcKw('${x}')">${x}</button>`).join('')}
          </div>
        <div class="sec-h"><h3><i></i>${st.kw ? '「' + A.esc(st.kw) + '」搜索结果' : (st.cat === '全部' ? '多平台隐藏券商品' : st.cat)}</h3><a>${ecOffers.length} 个平台商品</a></div>
        <div class="sort-tabs">
          ${[['综合', '综合推荐'], ['券后价', '券后价最低'], ['销量', '销量优先']].map(x => `<button class="${st.sort === x[0] ? 'on' : ''}" onclick="App.setEcSort('${x[0]}')">${x[1]}</button>`).join('')}
        </div>`;
    }
    if (sc.key === 'groupbuy') {
      tip = '到店团购券购买后由原平台核销；具体可用门店与预约规则以券详情为准。';
      const sources = ['全部', ...DATA.platformsForScene('groupbuy')];
      if (!sources.includes(A.sceneSource)) A.sceneSource = '全部';
      if (A.sceneSource !== '全部') list = list.filter(p => p.platform === A.sceneSource);
      extra = `<div class="pill-tabs" style="margin-bottom:6px">
          ${sources.map(x => `<button class="${A.sceneSource === x ? 'on' : ''}" onclick="App.setSceneSource('${x}')">${x}</button>`).join('')}
        </div>
        ${A.sceneSearchBar('gbInput', A.gbKw, '搜品牌 / 套餐，例如 海底捞 / 下午茶', 'doGbSearch')}
        <div class="gb-cats">
          ${A.gbCats().map(c => `<button class="${A.gbCat === c ? 'on' : ''}" onclick="App.setGbCat('${c}')">${c}</button>`).join('')}
        </div>
        `;
    }
    if (sc.key === 'waimai') {
      tip = '选好门店套餐后，将直接跳转所选平台下单；配送地址、优惠与支付在原平台确认。';
      extra = `${A.waimaiBannerHtml()}
        ${A.sceneSearchBar('wmSceneInput', A.wmSceneKw, '搜当地套餐，例如 麦当劳 / 瑞幸 / 咖啡 / 汉堡', 'doWmSceneSearch')}
        <div class="hot-tags" style="margin-bottom:8px">
          ${['', '麦当劳', '瑞幸', '必胜客', '汉堡', '咖啡'].map(k => `<button class="${A.wmSceneKw === k ? 'on' : ''}" onclick="App.setWmSceneKw('${k}')">${k || '全部'}</button>`).join('')}
        </div>
        `;
    }
    if (sc.key === 'hotel') {
      tip = '入住 / 离店日期、房型与取消政策以原平台确认页为准；本页先帮你选好城市、酒店与房型。';
      const usingLocated = !A.hotelDest || (A.hotelDest.cityName === baseLoc.cityName && A.hotelDest.district === baseLoc.district);
      extra = `<div class="card hotel-head-card" style="padding:12px;margin-bottom:10px">
          <div class="hb-dest" onclick="App.openHotelDest()">
            <div class="hb-dest-tx"><span class="small muted">目的地</span><b>${A.esc(hotelDestLoc.cityName)}${hotelDestLoc.district ? ' · ' + A.esc(hotelDestLoc.district) : ''}</b></div>
            <span class="badge ${usingLocated ? 'green' : 'orange'}">${usingLocated ? '当前定位' : '手动选择'}</span>
            <span class="chev">${A.icon('chev')}</span>
          </div>
          <div class="hb-dates">
            <div><span class="small muted">入住</span><b>原平台选择</b></div>
            <span class="hb-night">以原平台为准</span>
            <div><span class="small muted">离店</span><b>原平台选择</b></div>
            <span class="small muted hb-src">已优先匹配 ${A.esc(hotelDestLoc.cityName)} 当地酒店 / 民宿</span>
          </div>
          <div style="margin-top:8px">${A.sceneSearchBar('hotelInput', A.hotelKw, '搜酒店 / 民宿 / 房型，例如 全季 / 花间堂', 'doHotelSearch')}</div>
          <div class="pill-tabs" style="padding:8px 0 0">
            ${['全部', '酒店', '民宿'].map(t => `<button class="${A.hotelType === t ? 'on' : ''}" onclick="App.setHotelType('${t}')">${t}</button>`).join('')}
          </div>
        </div>
        <div class="sec-h"><h3><i></i>${A.esc(hotelDestLoc.cityName)}${A.hotelType === '民宿' ? '民宿' : (A.hotelType === '酒店' ? '酒店房型' : '酒店 / 民宿')}</h3><a>${list.length} 个可选</a></div>
        `;
    }
    if (sc.key === 'ticket') {
      tip = '入园日期、实名信息与预约时段在原平台确认；本页先选好景点与票种。';
      const usingLocated = !A.hotelDest || (A.hotelDest.cityName === baseLoc.cityName && A.hotelDest.district === baseLoc.district);
      const tCats = ['全部', '主题乐园', '自然人文', '博物馆', '城市观光'];
      extra = `<div class="card hotel-head-card" style="padding:12px;margin-bottom:10px">
          <div class="hb-dest" onclick="App.openHotelDest()">
            <div class="hb-dest-tx"><span class="small muted">游玩目的地</span><b>${A.esc(hotelDestLoc.cityName)}${hotelDestLoc.district ? ' · ' + A.esc(hotelDestLoc.district) : ''}</b></div>
            <span class="badge ${usingLocated ? 'green' : 'orange'}">${usingLocated ? '当前定位' : '手动选择'}</span>
            <span class="chev">${A.icon('chev')}</span>
          </div>
          <div style="margin-top:8px">${A.sceneSearchBar('ticketInput', A.ticketKw, '搜景点 / 乐园 / 博物馆，例如 迪士尼 / 熊猫', 'doTicketSearch')}</div>
          <div class="hot-tags" style="margin-top:8px">
            ${['', '迪士尼', '环球影城', '熊猫', '博物馆', '游船'].map(k => `<button class="${A.ticketKw === k ? 'on' : ''}" onclick="App.fillTicketKw('${k}')">${k || '全部'}</button>`).join('')}
          </div>
          <div class="pill-tabs" style="padding:8px 0 0">
            ${tCats.map(c => `<button class="${A.ticketCat === c ? 'on' : ''}" onclick="App.setTicketCat('${c}')">${c}</button>`).join('')}
          </div>
        </div>
        <div class="sec-h"><h3><i></i>${A.esc(hotelDestLoc.cityName)}景点门票</h3><a>${list.length} 个可选</a></div>
        `;
    }
    if (sc.key === 'instant') {
      tip = '配送地址、门店库存与送达时效在原平台确认；本页先选好商品 / 券。';
      const iCats = ['全部', '闪购红包', '超市便利', '买药', '美妆百货'];
      extra = `${A.sceneSearchBar('instantInput', A.instantKw, '搜超市 / 水果 / 买药 / 美妆', 'doInstantSearch')}
        <div class="pill-tabs" style="margin-bottom:8px">
          ${iCats.map(c => `<button class="${A.instantCat === c ? 'on' : ''}" onclick="App.setInstantCat('${c}')">${c}</button>`).join('')}
        </div>
        <div class="sec-h"><h3><i></i>${A.instantCat === '全部' ? '闪购即时零售' : A.instantCat}</h3><a>${list.length} 个可选</a></div>
        `;
    }
    if (sc.key === 'movie') {
      tip = '仅提供电影通兑券 / 观影套餐，不支持选影片、影院、场次或座位；购券后到原平台兑换具体场次。';
      extra = `${A.sceneSearchBar('movieInput', A.movieKw, '搜通兑券 / 影城，例如 万达 / 双人观影', 'doMovieSearch')}
        <div class="sec-h"><h3><i></i>观影优惠券 · 通兑套餐</h3><a>${list.length} 个</a></div>
        <div class="pill-tabs" style="margin-bottom:8px">
          ${['全部', '单人通兑', '双人套餐'].map(t => `<button class="${A.movieType === t ? 'on' : ''}" onclick="App.setMovieType('${t}')">${t}</button>`).join('')}
        </div>
        `;
    }
    if (sc.key === 'ride') {
      tip = '打车目的地、加油站点与金额在原平台填写；本页仅提供打车券包 / 加油券。';
      extra = `${A.sceneSearchBar('rideInput', A.rideKw, '搜打车 / 加油优惠，例如 滴滴 / 高德 / 加油券', 'doRideSearch')}
        <div class="pill-tabs" style="margin-bottom:8px">
          ${['全部', '打车', '加油'].map(t => `<button class="${A.rideType === t ? 'on' : ''}" onclick="App.setRideType('${t}')">${t}</button>`).join('')}
        </div>`;
    }
    if (sc.key === 'express') {
      tip = '寄件地址、重量与时效在原平台填写；本页仅提供寄件券包 / 快递会员。';
      extra = `${A.sceneSearchBar('expressInput', A.expressKw, '搜快递券 / 寄件优惠，例如 菜鸟 / 顺丰 / 京东', 'doExpressSearch')}
        <div class="pill-tabs" style="margin-bottom:8px">
          ${['全部', '寄件券', '快递会员'].map(t => `<button class="${A.expressType === t ? 'on' : ''}" onclick="App.setExpressType('${t}')">${t}</button>`).join('')}
        </div>`;
    }
    if (sc.key === 'software') {
      tip = '会员账号与兑换方式以原平台商品页为准；本页先选好会员卡券。';
      const cats = ['全部', '视频会员', '音乐会员', '办公/工具', '网盘/学习', '生活权益'];
      if (!cats.includes(A.softwareCat)) A.softwareCat = '全部';
      extra = `${A.sceneSearchBar('softwareInput', A.softwareKw, '搜会员卡券，例如 视频会员 / 音乐 / 办公软件', 'doSoftwareSearch')}
        <div class="pill-tabs" style="margin-bottom:8px">
          ${cats.map(c => `<button class="${A.softwareCat === c ? 'on' : ''}" onclick="App.setSoftwareCat('${c}')">${c}</button>`).join('')}
        </div>`;
    }
    return {
      title: sc.name,
      back: true,
      tab: false,
      html: `
        <div class="page scene-page">
          ${extra}
          ${A.sceneNote(tip, sc.key === 'travel' || sc.key === 'movie' || sc.key === 'ec' || sc.key === 'hotel')}
          ${sc.key === 'waimai' ? (list.length ? A.waimaiStoreList(list) : A.empty('store', '当前筛选暂无当地门店套餐', '换个关键词或切回「全部」试试'))
            : (sc.key === 'ec' ? (ecOffers.length ? ecOffers.map(A.ecOfferCard).join('') : `${A.empty('search', '没有找到相关商品', '换个关键词或平台试试')}<button class="btn soft" onclick="App.setEcPlatform('全部');App.setEcCat('全部');App.fillEcKw('')">查看全部平台商品</button>`)
            : (list.length ? list.map(p => A.sceneCard(p, sc.key === 'groupbuy' ? '立即抢购' : sc.key === 'hotel' ? '查看房型' : sc.key === 'ticket' ? '查看票务' : sc.key === 'instant' ? '领券下单' : sc.key === 'movie' ? '去购券' : sc.key === 'ride' ? '领券出行' : sc.key === 'express' ? '领寄件券' : sc.key === 'software' ? '购买会员' : '立即领券')).join('')
              : `${A.empty('store', '当前筛选暂无可用商品', '换个筛选条件或关键词试试')}<button class="btn soft" onclick="App.go('scene/ec')">去电商隐藏券频道看看</button>`))}
        </div>`
    };
  });

  /* ===== 外卖查券转链 ===== */
  A.registerPage('waimai-link', () => ({
    title: '外卖查券', back: true, tab: false,
    html: `
      <div class="page">
        <div class="card">
          <div class="sec-h" style="margin-top:0"><h3><i></i>先选好外卖商家？发来帮你找券</h3></div>
          <div class="small muted" style="line-height:1.7">输入想点的外卖商家或套餐（如 麦当劳 / 瑞幸 / 必胜客），平台匹配外卖商品券并生成优惠链接，跳转下单可享券后价。</div>
          <div class="search-head" style="margin-top:10px">
            <input class="input" id="wmQuery" placeholder="输入商家 / 套餐名称，例如 瑞幸" onkeydown="if(event.key==='Enter')App.doWaimaiSearch(this.value)">
          </div>
          <button class="btn" onclick="App.doWaimaiSearch((document.getElementById('wmQuery')||{}).value)">帮我找券并生成链接</button>
        </div>
        <div id="wmResults">${A.waimaiResultHtml('')}</div>
        <div class="tip" style="margin-top:4px">${A.icon('info')}<span>平台只能匹配外卖商品券（套餐券 / 代金券），不返回商家完整菜单；没有对应券的商家暂时无法生成链接。下单需通过生成的优惠链接完成才计入推广。</span></div>
      </div>`
  }));
  A.waimaiResultHtml = function (kw) {
    const k = (kw || '').trim();
    const list = DATA.productsByLocation('waimai', App.location()).filter(p => !k || (p.title + p.spec + p.platform + p.tags.join('')).includes(k));
    if (!list.length) return A.empty('search', '暂未匹配到该商家的外卖券', '可换个商家或套餐关键词，例如「麦当劳」「咖啡」');
    const plats = Array.from(new Set(list.map(p => p.platform)));
    return `<div class="sec-h"><h3><i></i>匹配到 ${list.length} 个外卖券</h3><a>${plats.join(' / ')}</a></div>` + list.map(p => `<div class="card" style="padding:11px;display:flex;gap:10px;align-items:center">
      <div class="oc-pic" style="background:${p.bg};cursor:pointer" onclick="App.go('product/${p.id}')">${p.emoji}</div>
      <div style="flex:1;min-width:0">
        <b style="font-size:12.5px;display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${A.esc(p.title)}</b>
        <div class="small muted">${A.esc(p.platform)} · 券后 <b class="orange">${A.money(p.price)}</b></div>
        <div style="margin-top:6px;display:flex;gap:6px">
          <button class="btn xs" onclick="App.openWaimaiLink('${p.id}')">领取优惠链接</button>
          <button class="btn xs ghost" onclick="App.go('product/${p.id}')">查看详情</button>
        </div>
      </div>
    </div>`).join('');
  };
  A.doWaimaiSearch = function (kw) {
    const box = document.getElementById('wmResults');
    if (box) box.innerHTML = A.waimaiResultHtml(kw);
    else A.go('waimai-link');
  };
  A.openWaimaiLink = function (id) {
    const p = DATA.product(id);
    if (!p) return;
    A.jumpConfirm(id);
  };

  /* ===== 搜索 ===== */
  A.registerPage('search', () => ({
    title: '搜索',
    back: true,
    tab: false,
    html: `
      <div class="page">
        <div class="search-row">
          <div class="search-input-wrap">
            <span class="si-ico">${A.icon('search')}</span>
            <input class="input" id="searchInput" placeholder="搜商品，例如 抽纸 / 咖啡 / 酒店" oninput="App.doSearch(this.value)" onkeydown="if(event.key==='Enter')this.blur()">
            <button class="si-clear" type="button" onclick="App.clearSearchInput()" aria-label="清空">✕</button>
          </div>
          <button class="btn sm" onclick="App.go('price-tool')">粘贴查券</button>
        </div>
        <div class="tip" style="margin-bottom:8px;padding:8px 10px">${A.icon('info')}<span>输入关键词即时搜返利；手上有商品链接 / 淘口令时，点右上角「粘贴查券」直接查同款。</span></div>
        <div id="searchResults">${A.searchHot()}</div>
      </div>`
  }));
  A.clearSearchInput = function () {
    const input = document.getElementById('searchInput');
    if (!input) return;
    input.value = '';
    input.focus();
    A.doSearch('');
  };
  A.searchHot = function () {
    return `<div class="sec-h"><h3><i></i>热门搜索</h3></div>
      <div class="hot-tags">
        ${['抽纸', '洗衣液', '咖啡', '外卖', '酒店', '电影票', '加油', '快递', '会员'].map(k => `<button onclick="App.fillSearch('${k}')">${k}</button>`).join('')}
      </div>
      <div class="search-quick-foot">
        <button class="btn soft sm" onclick="App.go('price-tool')">没找到？粘贴商品链接 / 口令查券查价 ›</button>
      </div>`;
  };
  A.doSearch = function (kw) {
    const box = document.getElementById('searchResults');
    if (!box) return;
    const k = (kw || '').trim();
    if (!k) { box.innerHTML = A.searchHot(); return; }
    const loc = App.location();
    const list = DATA.searchProducts(k, loc);
    box.innerHTML = list.length
      ? `<div class="small muted" style="padding:0 2px 8px">已按 ${A.esc(loc.fullAddress)} 优先展示当地资源 · 已接入联盟商品</div><div class="sec-h"><h3><i></i>搜索结果（${list.length}）</h3></div>` + list.map(A.prodCard).join('')
      : A.empty('search', '没有找到相关商品', '换个关键词试试，例如「抽纸」「咖啡」；或去「查券比价」粘贴商品链接搜索');
  };
  A.fillSearch = function (k) {
    const input = document.getElementById('searchInput');
    if (input) { input.value = k; A.doSearch(k); }
  };

  /* ===== 查券比价（方案 A：关键词聚合比价 + 粘贴查券，不做全量镜像库） ===== */
  A.priceTab = 'keyword';
  A.priceKeyword = '';
  A.pricePlatform = '全部';
  A.priceSort = '券后价';
  A.priceDidSearch = false;
  A.pasteDid = false;
  A.pasteKeyword = '';
  A.pasteHint = '';
  A.pasteHintKey = '';
  A.pasteSpuKey = '';
  A.pasteSourceTitle = '';
  A.pasteError = '';
  A.pasteText = '';
  A.pasteItemId = '';
  A.setPriceTab = function (t) { A.priceTab = t; A.render(); };
  A.setPricePlatform = function (p) { A.pricePlatform = p; A.render(); };
  A.setPriceSort = function (k) { A.priceSort = k; A.render(); };
  A.doPriceSearch = function () {
    const el = document.getElementById('priceInput');
    const k = ((el && el.value) || '').trim();
    if (!k) { A.toast('请输入关键词，例如「抽纸」'); return; }
    A.priceKeyword = k;
    A.priceDidSearch = true;
    A.render();
  };
  A.fillPriceKeyword = function (k) {
    A.priceKeyword = k; A.priceDidSearch = true; A.render();
  };
  A.parseLookupText = function (text) {
    const t = String(text || '');
    const low = t.toLowerCase();
    let hint = '', hintKey = '', itemId = '';
    const grab = (re) => { const m = t.match(re); return m ? m[1] : ''; };
    if (/yangkeduo|pinduoduo|拼多多|多多/.test(low)) {
      hint = '拼多多'; hintKey = 'pdd'; itemId = grab(/goods[_-]?id[=:\s]*(\d+)/i) || grab(/goods[_-]?id(\d+)/i);
    } else if (/taobao|tmall|m\.tb\.cn|淘宝|天猫|淘口令|[￥$€₴][A-Za-z0-9]{6,}[￥$€₴]/.test(low)) {
      hint = '淘宝'; hintKey = 'taobao'; itemId = grab(/(?:itemId|item_id|id)[=:\s]*(\d+)/i);
    } else if (/jd\.com|u\.jd\.com|京东|3\.cn/.test(low)) {
      hint = '京东'; hintKey = 'jd'; itemId = grab(/(?:sku|wareId|skuId)[=:\s]*(\d+)/i) || grab(/item\.jd\.com\/(\d+)/i);
    } else if (/douyin|jinritemai|抖音/.test(low)) {
      hint = '抖音'; hintKey = 'douyin_ec'; itemId = grab(/(?:id|product_id|promotion_id)[=:\s]*(\d+)/i);
    } else if (/vip\.com|唯品会/.test(low)) {
      hint = '唯品会'; hintKey = 'vipshop'; itemId = grab(/(?:goodsId|goods_id|id)[=:\s]*(\d+)/i);
    }
    const known = ['心相印', '维达', '蓝月亮', '颐莲', '可口可乐', '抽纸', '卷纸', '洗衣液', '喷雾', '可乐', '玻尿酸', '电动牙刷', '坚果', '滴露', '消毒液', '金龙鱼', '食用油'];
    let keyword = known.find(k => t.includes(k)) || '';
    if (!keyword) {
      const clean = t.replace(/https?:\/\/\S+/g, ' ')
        .replace(/[￥$€₴][^￥$€₴\s]{4,}[￥$€₴]/g, ' ')
        .replace(/[【】\[\]()（）{}「」]/g, ' ')
        .replace(/(复制|打开|搜索|淘宝|天猫|拼多多|京东|抖音|唯品会|分享|链接|口令|商品|下单|领券|优惠|包邮|官方|旗舰店|正品|抖音商城|点击)/g, ' ')
        .replace(/\b(goods|id|item|sku|html|com|cn|http|https|mobile|yangkeduo|taobao|tmall|jd|ref|spm|share|share_id|pdd|url|token|tk|promotion|cid)\b/gi, ' ')
        .replace(/[A-Za-z0-9]{8,}/g, ' ');
      const chunks = clean.match(/[\u4e00-\u9fa5]{2,12}/g) || [];
      keyword = chunks.sort((a, b) => b.length - a.length)[0] || '';
      if (!keyword) {
        const tokens = clean.split(/\s+/).filter(w => w.length >= 2 && !/^(https?|www|com|cn)$/i.test(w));
        keyword = (tokens[0] || '').slice(0, 20);
      }
    }
    const external = (itemId && hintKey) ? DATA.lookupExternal(hintKey, itemId) : null;
    if (external && external.product) keyword = external.product.brand || keyword || external.product.title;
    return { hint, hintKey, itemId, keyword, external };
  };
  A.fillPasteExample = function (text) {
    A.priceTab = 'paste';
    A.pasteText = text;
    A.render();
    setTimeout(() => { A.doPasteLookup(); }, 30);
  };
  A.doPasteLookup = function () {
    const el = document.getElementById('pasteInput');
    const text = ((el && el.value) || A.pasteText || '').trim();
    if (!text) { A.toast('请先粘贴商品标题、链接或淘口令'); return; }
    const parsed = A.parseLookupText(text);
    A.pasteText = text;
    A.pasteDid = true;
    A.pasteKeyword = parsed.keyword;
    A.pasteHint = parsed.hint;
    A.pasteHintKey = parsed.hintKey;
    A.pasteItemId = parsed.itemId;
    A.pasteSpuKey = parsed.external ? parsed.external.spuKey : '';
    A.pasteSourceTitle = parsed.external && parsed.external.product ? parsed.external.product.title : '';
    A.pasteError = '';
    if (!parsed.keyword && !A.pasteSpuKey) {
      A.pasteError = parsed.hint
        ? `已识别为${parsed.hint}商品${parsed.itemId ? '（商品 ID：' + parsed.itemId + '）' : ''}，但未提取到商品标题或匹配到已接入联盟同款；请粘贴包含商品名的完整分享文案，或切换到关键词查券。`
        : '未能识别来源平台和商品标题，请粘贴完整商品标题/分享文案，或切换到「关键词比价」。';
    }
    A.render();
    if (A.pasteError) A.toast('未识别到商品信息，请补充商品标题后重试');
  };
  function pfCls(p) {
    return p === '拼多多' ? 'pf-pdd' : p === '淘宝' ? 'pf-tb' : p === '京东' ? 'pf-jd' : p === '抖音电商' ? 'pf-dy' : p === '唯品会' ? 'pf-vip' : 'pf-off';
  }
  function priceResultsHtml() {
    const isPaste = A.priceTab === 'paste';
    const q = isPaste ? A.pasteKeyword : A.priceKeyword;
    const searched = isPaste ? A.pasteDid : A.priceDidSearch;
    if (!searched) {
      return isPaste
        ? A.empty('ticket', '粘贴商品标题 / 链接 / 淘口令', '系统会在已接入联盟中搜索同款商品并返回领券入口')
        : A.empty('search', '输入关键词开始查券比价', '例如：抽纸、洗衣液、喷雾、可乐');
    }
    if (isPaste && A.pasteError) {
      return `<div class="card" style="padding:12px;margin-bottom:10px"><div class="tip orange" style="margin:0">${A.icon('info')}<span>${A.esc(A.pasteError)}</span></div></div>
        <button class="btn" onclick="App.setPriceTab('keyword')">改用关键词查券</button>
        <button class="btn soft" style="margin-top:8px" onclick="App.go('scene/ec')">去电商隐藏券领券</button>`;
    }
    if (!q && !(isPaste && A.pasteSpuKey)) {
      return isPaste
        ? `<div class="tip orange">${A.icon('info')}<span>未识别到商品关键词，可粘贴完整商品标题，或切换到「关键词比价」直接输入关键词。</span></div>`
        : A.empty('search', '请输入关键词', '例如：抽纸、洗衣液、喷雾、可乐');
    }
    const ecPlatforms = DATA.platformsForScene('ec');
    if (A.pricePlatform !== '全部' && !ecPlatforms.includes(A.pricePlatform)) A.pricePlatform = '全部';
    const platFilter = A.pricePlatform === '全部' ? null : [A.pricePlatform];
    let offers = (isPaste && A.pasteSpuKey) ? DATA.offersBySpu(A.pasteSpuKey, platFilter) : DATA.searchOffers(q, platFilter);
    if (A.priceSort === '销量') offers = offers.slice().sort((a, b) => soldNum(b.sales) - soldNum(a.sales));
    else offers = offers.slice().sort((a, b) => a.price - b.price);
    const matchedBy = (isPaste && A.pasteSpuKey) ? `已通过商品 ID 精确匹配同款「${A.esc(A.pasteSourceTitle || q)}」` : `按关键词「${A.esc(q)}」在已接入联盟搜索同款商品`;
    const hintBar = isPaste ? `<div class="small muted" style="padding:0 2px 8px">${A.pasteHint ? '识别来源：' + A.pasteHint + (A.pasteItemId ? '（ID：' + A.esc(A.pasteItemId) + '）' : '') + ' · ' : ''}${(isPaste && A.pasteSpuKey) ? '已精确匹配同款' : '按关键词匹配同款'}</div>` : '';
    const couponEntry = `<div class="card" style="padding:14px 12px;margin-bottom:10px;background:#FAFBFD">
        <b style="font-size:13px;display:block;margin-bottom:5px">没有找到想要的？先领券再逛</b>
        <div class="small muted" style="line-height:1.7;margin-bottom:10px">去「电商隐藏券」按平台/分类选商品，或查看当前可领的优惠活动后再下单。</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn sm" onclick="App.go('scene/ec')">去电商隐藏券领券</button>
          <button class="btn soft sm" onclick="App.go('activities')">查看领券活动</button>
          <button class="btn soft sm" onclick="App.setPriceTab('${isPaste ? 'keyword' : 'paste'}')">${isPaste ? '改用关键词查券' : '粘贴商品文案查券'}</button>
        </div>
      </div>`;
    if (!offers.length) {
      return `${hintBar}<div class="card" style="padding:12px;margin-bottom:10px"><b style="font-size:13px">暂未匹配到「${A.esc(q || A.pasteSourceTitle || '')}」相关商品券</b><div class="small muted" style="margin-top:5px;line-height:1.7">可换个关键词重试，例如「抽纸」「洗衣液」；或直接去频道领券。</div></div>${couponEntry}`;
    }
    const platforms = Array.from(new Set(offers.map(o => o.platform)));
    return `${hintBar}
      <div class="card price-summary">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
          <b style="font-size:13px">「${A.esc(q || A.pasteSourceTitle)}」匹配到 ${offers.length} 个平台商品 · ${platforms.length} 家平台</b>
          <span class="badge blue">多平台同页展示</span>
        </div>
        <div class="small muted" style="margin-top:4px">点哪家就按哪家下单；淘宝 / 天猫只复制淘口令，不跳转。</div>
      </div>
      <div class="pill-tabs" style="margin-top:2px">
        ${['全部', ...ecPlatforms].map(x => `<button class="${A.pricePlatform === x ? 'on' : ''}" onclick="App.setPricePlatform('${x}')">${x}</button>`).join('')}
      </div>
      <div class="sort-tabs" style="margin-top:0">
        ${[['券后价', '券后价最低'], ['销量', '销量优先']].map(x => `<button class="${A.priceSort === x[0] ? 'on' : ''}" onclick="App.setPriceSort('${x[0]}')">${x[1]}</button>`).join('')}
      </div>
      ${offers.map(o => {
          const prod = DATA.product(o.pid);
          const rb = prod ? A.selfRebate(prod) : null;
          const coupon = Math.max(0, o.origPrice - o.price);
          return `<div class="offer-card">
          <div class="offer-pic" style="background:${o.bg}" onclick="App.openOffer('${o.id}')">${o.emoji}</div>
          <div class="offer-info">
            <div class="offer-top"><span class="pf-badge ${pfCls(o.platform)}">${A.esc(o.platform)}</span><span class="sold">已售 ${o.sales} · ${A.esc(o.shop)}</span></div>
            <div class="offer-title" onclick="App.openOffer('${o.id}')">${A.esc(o.title)}</div>
            <div class="offer-spec">${A.esc(o.spec)}</div>
            <div class="offer-bottom">
              <div>
                <span class="price"><small>¥</small>${o.price.toFixed(o.price % 1 === 0 ? 0 : 1)}</span>
                ${coupon > 0 ? `<span class="price-ori">¥${o.origPrice.toFixed(1)}</span><span class="coupon-tag">券 ¥${coupon.toFixed(1)}</span>` : ''}
              </div>
              <button class="btn xs" onclick="App.openOfferSheet('${o.id}')">${DATA.isTaobaoPlatform(o.platform) ? '复制淘口令' : '领券购买'}</button>
            </div>
            ${rb ? `<div class="offer-rebate">${A.icon('coin')} 预计返 ${rb.beans} 金豆 ≈ ${A.money(rb.amount)}</div>` : ''}
          </div>
        </div>`;
        }).join('')}
      <div class="small muted" style="text-align:center;padding:8px 4px 4px;line-height:1.6">部分商品没有更优惠的价格，仍可正常搜索购买并参与返利</div>`;
  }
  A.openOffer = function (id) {
    const o = DATA.OFFERS.find(x => x.id === id);
    if (!o) return;
    A.selCompare[o.pid] = o.platform;
    A.go('product/' + o.pid);
  };
  A.openOfferSheet = function (id) {
    const o = DATA.OFFERS.find(x => x.id === id);
    if (!o) return;
    // 统一走真实转链接口：有直达链接则跳指定商品页，无直达则明确提示为平台通用优惠券
    A.selCompare[o.pid] = o.platform;
    A.jumpConfirm(o.pid);
  };
  const priceToolPage = () => {
    const isPaste = A.priceTab === 'paste';
    return {
      title: '查券比价', back: true, tab: false,
      html: `
      <div class="page">
        <div class="card price-tool-card">
          <div class="price-tabs">
            <button class="${!isPaste ? 'on' : ''}" onclick="App.setPriceTab('keyword')">关键词比价</button>
            <button class="${isPaste ? 'on' : ''}" onclick="App.setPriceTab('paste')">粘贴查券</button>
          </div>
          ${!isPaste ? `
            ${A.sceneSearchBar('priceInput', A.priceKeyword, '输入关键词，例如 抽纸 / 洗衣液 / 可乐', 'doPriceSearch')}
            <div class="hot-tags" style="margin-top:8px">
              ${['抽纸', '洗衣液', '喷雾', '可乐'].map(k => `<button onclick="App.fillPriceKeyword('${k}')">${k}</button>`).join('')}
            </div>
          ` : `
            <div class="form-item" style="margin-top:4px">
              <label>粘贴商品标题 / 链接 / 淘口令 / 分享文案</label>
              <textarea class="input" id="pasteInput" style="height:84px" placeholder="例如：心相印抽纸 24 包整箱装 / 拼多多 goods_id=100001 / 淘宝链接">${A.esc(A.pasteText || '')}</textarea>
            </div>
            <button class="btn" onclick="App.doPasteLookup()">识别并查券</button>
            <div class="hot-tags" style="margin-top:8px">
              <button onclick="App.fillPasteExample('【淘宝】https://m.tb.cn/h.abc123?tk=xyz \u300c心相印抽纸 24包整箱装\u300d')">淘宝分享文案示例</button>
              <button onclick="App.fillPasteExample('https://mobile.yangkeduo.com/goods.html?goods_id=100001&refer_share_id=abc')">拼多多链接示例</button>
              <button onclick="App.fillPasteExample('https://item.jd.com/300001.html 颐莲玻尿酸补水喷雾 300ml')">京东链接示例</button>
            </div>
          `}
        </div>
        <div id="priceResults">${priceResultsHtml()}</div>
      </div>`
    };
  };
  A.registerPage('price-tool', priceToolPage);
  A.registerPage('compare', priceToolPage);

  /* ===== 全部活动 ===== */
  A.registerPage('activities', () => {
    const realActs = A.realActivities('', 0);
    if (realActs.length) {
      return {
        title: '全部活动',
        back: true,
        tab: false,
        html: `<div class="page">
          <div class="tip" style="margin-bottom:10px">${A.icon('info')}<span>以下 ${realActs.length} 个活动来自服务端实时接口，点击可查看活动规则，支持生成专属推广链接或分享给好友。</span></div>
          ${realActs.map((a, i) => `<div class="act-card a${i % 4 + 1}" style="width:auto;margin-bottom:10px;padding:16px" onclick="App.openActivityDetail('${A.esc(a.id)}')">
            <span style="display:inline-block;font-size:10px;background:rgba(255,255,255,.22);padding:2px 7px;border-radius:5px;margin-bottom:6px">${A.esc(A.activitySceneName(a.scene))}</span>
            <b style="font-size:15px">${A.esc(a.title)}</b><span style="font-size:11.5px;margin-top:3px">${A.esc(a.rules || '查看活动规则')}</span>
          </div>`).join('')}
        </div>`
      };
    }
    const acts = [
      { cls: 'a1', title: '天天神券 · 外卖红包', sub: '每日可领，下单自动抵扣', scene: 'waimai', tag: '天天领' },
      { cls: 'a2', title: '隐藏券专场 · 电商大额券', sub: '心相印抽纸券后 ¥59 起', scene: 'ec', tag: '限量' },
      { cls: 'a3', title: '酒店民宿 · 同房型比价', sub: '酒店 / 民宿周末提前订更省', scene: 'hotel', tag: '周末' },
      { cls: 'a4', title: '景点门票 · 城市游玩', sub: '主题乐园 / 博物馆 / 城市观光', scene: 'ticket', tag: '出游' },
      { cls: 'a1', title: '机票火车票 · 出行预订', sub: '热门航线 / 高铁票随心订', scene: 'travel', tag: '出行' },
      { cls: 'a2', title: '闪购即时零售 · 小时达', sub: '超市便利 / 买药 / 美妆百货', scene: 'instant', tag: '小时达' },
      { cls: 'a4', title: '周末观影 · 双人套餐', sub: '全国影城通兑，未用可退', scene: 'movie', tag: '热卖' },
      { cls: 'a1', title: '出行加油 · 立减券', sub: '打车券包 / 加油券天天有', scene: 'ride', tag: '出行' },
      { cls: 'a2', title: '快递优惠券 · 寄件立减', sub: '菜鸟 / 京东快递 / 顺丰券包', scene: 'express', tag: '省邮费' },
      { cls: 'a3', title: '软件会员 · 会员卡券特惠', sub: '视频 / 音乐 / 工具 / 网盘 / 生活权益', scene: 'software', tag: '热销' }
    ];
    return {
      title: '全部活动',
      back: true,
      tab: false,
      html: `<div class="page">
        ${acts.map(a => `<div class="act-card ${a.cls}" style="width:auto;margin-bottom:10px;padding:16px" onclick="App.go('scene/${a.scene}')">
          <span style="display:inline-block;font-size:10px;background:rgba(255,255,255,.22);padding:2px 7px;border-radius:5px;margin-bottom:6px">${a.tag}</span>
          <b style="font-size:15px">${a.title}</b><span style="font-size:11.5px;margin-top:3px">${a.sub}</span>
        </div>`).join('')}
      </div>`
    };
  });

  /* ===== 商品详情 ===== */
  A.registerPage('product', (id) => {
    const p = DATA.product(id) || DATA.PRODUCTS[0];
    if (p.scene === 'travel') return A.travelPage();
    const s = A.state;
    const cps = DATA.compares(p);
    if (!cps.length) {
      return {
        title: '商品详情', back: true, tab: false,
        html: `<div class="page">${A.empty('bag', '该商品暂不可售', '所属平台当前未接入，暂不展示价格')}<button class="btn" onclick="App.tabGo('home')">返回首页</button></div>`
      };
    }
    const availCps = cps.filter(c => !c.pending && c.price != null);
    const best = availCps.length ? availCps.reduce((a, b) => (b.price < a.price ? b : a), availCps[0]) : null;
    const sel = A.selectedOffer(p);
    const showCompare = p.scene === 'waimai';
    const action = DATA.actionInfo(p, sel.platform);
    const capText = action.capLabel;
    const primaryLabel = action.type === 'copy_code' ? '复制淘口令去淘宝' : action.type === 'direct' ? (p.groupbuy ? '领券去使用' : '去原平台下单') : '领取优惠券 / 去原平台下单';
    const pendingProduct = false;
    const rb = pendingProduct ? null : A.selfRebate(p);
    const saved = pendingProduct ? 0 : Math.max(0, p.origPrice - sel.price);
    const finalPrice = (rb && !pendingProduct) ? Math.max(0, sel.price - rb.amount) : null;
    const others = DATA.sameStorePackages(p);
    const alignLine = p.scene === 'waimai' ? [p.storeName, p.storeAddr].filter(Boolean).join(' · ')
      : p.scene === 'hotel' ? [p.hotelName, p.roomName, p.roomSpec || p.spec].filter(Boolean).join(' · ')
      : p.scene === 'ticket' ? [p.city, p.brand, p.spec].filter(Boolean).join(' · ')
      : p.scene === 'travel' ? [p.fromCity && p.toCity ? p.fromCity + ' → ' + p.toCity : '', p.spec].filter(Boolean).join(' · ')
      : p.groupbuy ? [p.brand, p.pkgSpec].filter(Boolean).join(' · ') : '';
    A.recordHistory(p.id);
    const faved = (s.favProducts || []).includes(p.id);
    return {
      title: '商品详情',
      back: true,
      tab: false,
      right: `<button class="demo-btn" onclick="App.go('promoter')">推客中心</button>`,
      html: `
      <div class="page" style="padding-bottom:80px">
        <div class="pd-hero" style="background:${p.bg}">
          <span>${p.emoji}</span>
          <span class="pd-plat">${A.esc(sel.platform)}</span>
        </div>
        <div class="pd-title">${A.esc(p.title)}</div>
        <div class="pd-spec">${A.esc(p.spec)} · 已售 ${p.sold}</div>
        ${alignLine ? `<div class="small muted" style="margin:-4px 0 9px;line-height:1.55">${A.esc(alignLine)}</div>` : ''}
        <div class="pd-price-row">
          ${pendingProduct ? `<span class="price" style="font-size:20px;color:#8A93A0">待接入</span><span class="badge" style="background:#EEF1F5;color:#5B6472">暂不展示价格</span>` : `<span class="price"><small>¥</small>${sel.price.toFixed(sel.price % 1 === 0 ? 0 : 1)}</span>
          ${p.origPrice > sel.price ? `<span class="price-ori">¥${p.origPrice.toFixed(1)}</span>` : `<span class="badge" style="background:#EEF1F5;color:#5B6472">日常价</span>`}
          ${saved > 0 ? `<span class="coupon-tag">已省 ¥${saved.toFixed(1)}</span>` : ''}`}
        </div>
        <div class="prod-tags" style="margin-bottom:2px">
          ${p.tags.map(t => `<span class="badge orange">${A.esc(t)}</span>`).join('')}
          ${p.tags.some(t => t.includes('日常价')) ? '' : '<span class="badge">官方优惠</span>'}
        </div>
        ${pendingProduct ? `<div class="tip orange" style="margin-top:10px">${A.icon('info')}<span>该平台待接入，暂不展示实时价格；可查看已接入平台的价格行，或稍后再来。</span></div>` : (rb ? `
          <div class="pd-rebate">
            <div class="pr-top">
              <div><div class="small muted">下单预估返现</div><div class="pr-beans">${rb.beans} 金豆</div></div>
              <div style="text-align:right"><div class="small muted">约合</div><b>${A.money(rb.amount)}</b></div>
            </div>
            <div class="pr-sub">预估到手价 ≈ ${A.money(finalPrice)} · 以最终结算为准${s.opened ? '' : ' · 开通推客后可分享赚佣金'}</div>
          </div>` : `<div class="tip orange" style="margin-top:10px">${A.icon('info')}<span>当前仅展示官方券后价；登录后可查看本单自购预估返现。</span></div>`)}
        <div class="pd-flow">
          <div class="pf-steps"><span>① 领券去原平台下单</span><span>② 进度自动同步</span><span>③ 金豆到账可提现</span></div>
          <button class="btn soft xs" onclick="App.go('orders')">查订单 ›</button>
        </div>

        ${showCompare ? `
        <div class="sec-h"><h3><i></i>同店同套餐多平台比价</h3><a>${availCps.length > 1 ? `已匹配 ${availCps.length} 个平台同款` : '单平台报价'}</a></div>
        <div class="compare-table">
          ${cps.map(c => {
            const cpHidden = !!(c.pending || c.price == null);
            const isBest = availCps.length > 1 && !cpHidden && best && c.price === best.price;
            const isSel = c.platform === sel.platform && !cpHidden;
            return `<div class="cmp-row ${isSel ? 'best' : ''} ${cpHidden ? 'pending' : ''}" onclick="App.selectOffer('${p.id}', '${A.esc(c.platform)}')">
            <div class="cp-name">${A.esc(c.platform)} ${isBest ? '<span class="badge green">最低</span>' : ''}${isSel ? '<span class="badge orange">已选</span>' : ''}<span class="cp-note">${c.note || ''}</span></div>
            <div class="cp-price">${cpHidden ? '—' : A.money(c.price)}</div>
          </div>`;
          }).join('')}
        </div>
        <div class="small muted" style="padding:5px 2px 0;line-height:1.6">当前选择：${A.esc(sel.platform)} ${A.money(sel.price)}（点击上方平台可切换）</div>
        ` : `
        <div class="sec-h"><h3><i></i>当前下单平台</h3><a>${p.scene === 'ec' ? '多平台同页选择' : '单一下单来源'}</a></div>
        <div class="compare-table">
          <div class="cmp-row best">
            <div class="cp-name">${A.esc(sel.platform)} <span class="badge orange">已选</span><span class="cp-note">${A.esc(capText)}</span></div>
            <div class="cp-price">${A.money(sel.price)}</div>
          </div>
        </div>
        <div class="small muted" style="padding:5px 2px 0;line-height:1.6">${p.scene === 'ec' ? '电商不做同款比价：多家平台商品已在「电商隐藏券」同一页面展示，点哪家就按哪家下单；淘宝 / 天猫只复制淘口令。' : '下单、支付与售后在原平台完成；本页不下单。'}</div>
        ${p.scene === 'ec' ? `<button class="btn soft sm" style="margin-top:8px" onclick="App.go('scene/ec')">返回电商列表换一家平台</button>` : ''}
        `}

        ${p.scene === 'waimai' && others.length ? `
        <div class="sec-h"><h3><i></i>同店其他套餐</h3><a>${others.length} 个</a></div>
        <div class="compare-table">
          ${others.map(o => `<div class="cmp-row" onclick="App.go('product/${o.id}')">
            <div class="cp-name">${A.esc(o.title)}<span class="cp-note">${A.esc(o.pkgSpec || o.spec)}</span></div>
            <div class="cp-price">${A.money(o.price)}</div>
          </div>`).join('')}
        </div>
        ` : ''}
        ${p.scene === 'hotel' ? `<div class="sec-h"><h3><i></i>房型信息</h3></div>
        <div class="card">
          ${A.kv('酒店', A.esc(p.hotelName || p.title))}
          ${A.kv('房型', A.esc(p.roomName || '—'))}
          ${A.kv('含早 / 取消政策', A.esc(p.roomSpec || p.spec))}
          ${A.kv('入住 / 离店日期', '在原平台确认页选择（本页不预选日期）')}
        </div>` : ''}
        ${p.groupbuy ? `<div class="sec-h"><h3><i></i>套餐信息</h3></div>
        <div class="card">
          ${A.kv('品牌 / 套餐', A.esc([p.brand || '—', p.pkgSpec || p.spec].join(' · ')))}
          ${A.kv('适用门店', A.esc(p.stores || '以券详情为准'))}
        </div>` : ''}

        <div class="sec-h"><h3><i></i>本单说明</h3></div>
        <div class="card">
          ${p.groupbuy ? `
            ${A.kv('券类型', '团购券 · 原平台使用')}
            ${A.kv('适用门店', A.esc(p.stores || '以券详情为准'))}
            ${A.kv('有效期', A.esc(p.validity || '以券详情为准'))}
            ${A.kv('使用方式', '前往原平台使用，核销状态由原平台接口同步')}
          ` : `
            ${A.kv('交易平台', A.esc(p.platform) + '（原平台完成下单与售后）')}
            ${A.kv('优惠方式', '官方优惠券 / 活动价自动抵扣')}
            ${p.scene === 'ticket' ? A.kv('入园日期 / 实名', '在原平台确认页填写') : ''}
            ${p.scene === 'instant' ? A.kv('配送地址 / 时效', '在原平台确认页填写') : ''}
            ${p.scene === 'movie' ? A.kv('影片 / 影院 / 场次', '仅提供通兑券或套餐，购券后到原平台兑换，不支持选座') : ''}
            ${p.scene === 'ride' ? A.kv('目的地 / 油站', '在原平台填写，本页仅提供券包') : ''}
            ${p.scene === 'express' ? A.kv('寄件地址 / 重量', '在原平台填写，本页仅提供券包') : ''}
            ${p.scene === 'software' ? A.kv('账号 / 兑换', '以原平台商品页为准') : ''}
            ${p.scene === 'ec' ? A.kv('选品与跳转', '多家平台同页展示，点哪家跳哪家；淘宝 / 天猫只复制淘口令') : ''}
          `}
          ${A.kv('转链说明', capText)}
          ${!pendingProduct ? `
            ${A.kv('返现到账', '原平台订单完成且平台收到渠道结算款后入账金豆')}
            ${A.kv('返现载体', '金豆，100 金豆 = ¥1.00')}
          ` : ''}
        </div>
        <div class="comp-bar">${A.icon('shield')}<span>本平台仅提供优惠信息与导购服务，不承接交易与售后；页面展示的预估金额以最终结算为准。</span></div>
      </div>
      <div class="detail-bar">
        ${!pendingProduct ? `<button class="detail-ic" onclick="App.openShareProduct('${p.id}')" title="${s.opened ? '分享赚' : '开通推客后分享赚'}">${A.icon('share')}</button>` : ''}
        ${pendingProduct ? `<div class="db-info"><b>该平台待接入</b><span>暂不展示真实价格</span></div><button class="btn" style="opacity:.6" onclick="App.toast('该平台待接入，暂不展示价格')">待接入</button>` : `<div class="db-info">
          <b>${rb ? `预估返 ${rb.beans} 金豆 ≈ ${A.money(rb.amount)}` : `领券后 ${A.money(sel.price)}`}</b>
          <span>${A.esc(capText)}</span>
        </div>
        <button class="btn" onclick="App.jumpConfirm('${p.id}')">${primaryLabel}</button>`}
      </div>`
    };
  });

  /* ===== 跳转确认（可直达商品优先；淘宝只复制淘口令；无直达给出可执行兜底） ===== */
  A.jumpConfirm = function (id, ctx) {
    const p = DATA.product(id);
    if (!p) return;
    const sel = A.selectedOffer(p);
    if (!sel || sel.pending || sel.price == null) { A.toast('该商品暂不可售'); return; }
    const rb = A.selfRebate(p);
    const platform = (ctx && ctx.platform) || sel.platform;
    const price = ctx && ctx.price != null ? ctx.price : sel.price;
    const title = (ctx && ctx.title) || p.title;
    const emoji = (ctx && ctx.emoji) || p.emoji;
    const bg = (ctx && ctx.bg) || p.bg;
    A._jumpCtx = Object.assign({ platform, price, title, emoji, bg }, ctx || {});
    const info = DATA.actionInfo(p, platform);
    const copyMode = info.type === 'copy_code' || DATA.isTaobaoPlatform(platform, p.channelKey) || p.linkCapability === 'copy_code';
    const generic = !copyMode && info.type === 'fallback';
    const cap = p.linkCapability || '';
    const directSub = cap === 'mini_program'
      ? `将直达 ${A.esc(platform)} 小程序中已选好的商品 / 套餐，无需重新选择`
      : (cap === 'meituan_dynamic' || cap === 'jutuike_activity')
        ? `将打开 ${A.esc(platform)} 小程序指定商品 / 活动页`
        : `将直达 ${A.esc(platform)} 指定商品页，领券后直接下单`;
    const head = copyMode ? '复制淘口令去淘宝下单' : (generic ? '领取优惠后去原平台下单' : '前往原平台下单');
    const sub = copyMode ? '微信内不支持直接跳转淘宝，将复制淘口令 / 商品名，打开淘宝 App 下单'
      : (generic ? `该商品暂无指定商品直达，将为你匹配 ${A.esc(platform)} 活动优惠或复制商品名去搜索` : directSub);
    const tipMain = copyMode ? '淘宝 / 天猫商品不跳转外链：复制淘口令后打开淘宝 App 即可下单，订单由原平台同步。'
      : (generic ? '无指定商品直达时会给出可执行兜底（同场景活动券 / 复制商品名 / 平台入口），需在原平台自行确认具体商品与规格。' : '本平台不参与交易，支付、退款与售后均在原平台完成；订单进度由原平台接口自动同步到「订单」。');
    const btnLabel = copyMode ? '复制淘口令 / 商品名' : (generic ? '领取优惠 / 去原平台' : (p.groupbuy ? '领券去使用' : '去原平台下单'));
    A.openSheet(`
      <h3>${head}</h3>
      <div class="sheet-sub">${sub}</div>
      <div class="card" style="display:flex;gap:10px;align-items:center;margin-bottom:10px">
        <div style="width:52px;height:52px;border-radius:12px;display:grid;place-items:center;font-size:26px;background:${bg};flex:none">${emoji}</div>
        <div style="flex:1;min-width:0"><b style="font-size:13px;display:block;line-height:1.4">${A.esc(title)}</b><span class="small muted">${A.esc(platform)} · ${A.money(price)}${ctx && ctx.subtitle ? ' · ' + A.esc(ctx.subtitle) : ''}</span></div>
      </div>
      ${rb ? `<div class="tip orange" style="margin-bottom:9px">${A.icon('info')}<span>下单预估得 <b>${rb.beans} 金豆</b>（≈ ${A.money(rb.amount)}），以最终结算为准。</span></div>` : `<div class="tip" style="margin-bottom:9px">${A.icon('info')}<span>按 ${A.money(price)} 下单，自购返现以最终结算为准，可在订单中查看进度。</span></div>`}
      <div class="tip" style="margin-bottom:12px">${A.icon('shield')}<span>${tipMain}</span></div>
      <button class="btn" onclick="App.startPlatformOrder('${p.id}')">${btnLabel}</button>
      <button class="btn ghost" style="margin-top:8px" onclick="App.closeSheet()">再看看</button>
    `);
  };
  /* 平台不参与交易：请求真实转链；小程序直达走原生桥，H5 / Deeplink / 活动页 / 通用券逐级明确降级 */
  A.isMiniProgramEnv = function () {
    if (typeof window === 'undefined') return false;
    return window.__wxjs_environment === 'miniprogram' || /miniProgram/i.test(navigator.userAgent || '');
  };
  A.loadWxSdk = function () {
    if (window.wx && window.wx.miniProgram) return Promise.resolve(true);
    if (A._wxSdkPromise) return A._wxSdkPromise;
    A._wxSdkPromise = new Promise(resolve => {
      let done = false;
      const finish = ok => { if (!done) { done = true; resolve(!!ok); } };
      try {
        const s = document.createElement('script');
        s.src = 'https://res.wx.qq.com/open/js/jweixin-1.6.0.js';
        s.onload = () => finish(window.wx && window.wx.miniProgram);
        s.onerror = () => finish(false);
        document.head.appendChild(s);
        setTimeout(() => finish(false), 1800);
      } catch (e) { finish(false); }
    });
    return A._wxSdkPromise;
  };
  A.miniProgramTarget = function (link) {
    if (!link) return null;
    const raw = link.miniProgram || (link.targetAppId && link.miniPath ? { appId: link.targetAppId, path: link.miniPath } : null);
    if (!raw || !raw.appId || !raw.path) return null;
    if (!/^wx[0-9a-fA-F]{16}$/.test(String(raw.appId))) return null;
    const path = String(raw.path).replace(/^\/+/, '');
    if (!path) return null;
    return { appId: String(raw.appId), path };
  };
  A.openMiniSharePage = async function () {
    const payload = A._miniSharePayload;
    if (!payload) { A.toast('暂无可分享内容'); return; }
    if (!A.isMiniProgramEnv()) { A.toast('请在微信小程序内分享给好友'); return; }
    const ok = await A.loadWxSdk();
    if (!ok || !window.wx || !wx.miniProgram || !wx.miniProgram.navigateTo) { A.toast('微信分享组件加载失败，请稍后重试'); return; }
    try {
      wx.miniProgram.navigateTo({
        url: '/pages/share/share?payload=' + encodeURIComponent(JSON.stringify(payload)),
        fail: () => A.toast('打开分享页失败，请检查小程序版本')
      });
      A.closeSheet();
    } catch (e) {
      A.toast('打开分享页失败，请检查小程序版本');
    }
  };
  A.navigateNativeJump = async function (payload, onFail) {
    if (!A.isMiniProgramEnv()) return false;
    const ok = await A.loadWxSdk();
    if (!ok || !window.wx || !wx.miniProgram || !wx.miniProgram.navigateTo) return false;
    try {
      wx.miniProgram.navigateTo({
        url: '/pages/jump/jump?payload=' + encodeURIComponent(JSON.stringify(payload)),
        fail: () => { if (typeof onFail === 'function') onFail(); }
      });
      A.closeSheet();
      return true;
    } catch (e) { return false; }
  };
  A.lastJumpUrl = function () {
    const l = (A._lastJump && A._lastJump.link) || {};
    return l.fallbackUrl || l.h5 || l.url || l.deeplink || '';
  };
  A.copyLastJumpUrl = function () {
    const u = A.lastJumpUrl();
    if (!u) { A.toast('暂无备用链接'); return; }
    A.copyText(u);
  };
  A.copyLastDeeplink = function () {
    const l = (A._lastJump && A._lastJump.link) || {};
    const d = l.deeplink || A.lastJumpUrl();
    if (!d) { A.toast('暂无 Deeplink'); return; }
    A.copyText(d);
  };
  A.showMiniPreviewFallback = function (opts) {
    const o = opts || {};
    const fb = o.fallbackUrl || '';
    A.openSheet(`
      <h3>${o.exact === false ? '已定位原平台活动页' : '已定位原平台指定商品 / 套餐'}</h3>
      <div class="sheet-sub">${A.esc(o.platform || '原平台')} 小程序直达 · 当前为网页预览环境</div>
      <div class="card" style="display:flex;gap:10px;align-items:center;margin-bottom:10px">
        <div style="width:52px;height:52px;border-radius:12px;display:grid;place-items:center;font-size:26px;background:${o.bg || '#F1F4F9'};flex:none">${o.emoji || '🛍️'}</div>
        <div style="flex:1;min-width:0"><b style="font-size:13px;display:block;line-height:1.4">${A.esc(o.title || '')}</b><span class="small muted">${A.esc(o.platform || '')} · ${A.money(o.price != null ? o.price : 0)} · 小程序直达已就绪</span></div>
      </div>
      <div class="tip orange" style="margin-bottom:10px">${A.icon('info')}<span>网页 / 浏览器无法直接唤起其他小程序。请在微信中打开「算利聚合」小程序后再点下单，即可直接跳到 <b>${A.esc(o.platform || '原平台')}</b> 小程序里已选好的${o.exact === false ? '活动页' : '商品 / 套餐'}，无需重新选择。</span></div>
      ${fb && /^https?:\/\//i.test(fb) ? `<a class="btn" href="${A.esc(fb)}" target="_blank" rel="noopener">打开 ${A.esc(o.platform || '原平台')} 备用页面</a>
      <button class="btn soft" style="margin-top:8px" onclick="App.copyLastJumpUrl()">复制备用链接</button>` : ''}
      <button class="btn soft" style="margin-top:8px" onclick="App.go('orders');App.closeSheet()">查看订单进度</button>
      <button class="btn ghost" style="margin-top:8px" onclick="App.closeSheet()">关闭</button>
    `);
  };
  /* 无指定商品直达时的可执行兜底：同场景活动券 / 平台官方入口 / 复制商品名搜索，绝不出现死路 */
  A.showActionableFallback = function (opts) {
    const o = opts || {};
    const p = o.p || {};
    const platform = o.platform || p.platform || '原平台';
    const link = o.link || {};
    const keyword = String(link.copyText || link.searchKeyword || [p.title, p.spec].filter(Boolean).join(' ')).trim().slice(0, 120);
    const safeKw = keyword.replace(/['\\]/g, ' ');
    const entryUrl = String(link.entryUrl || DATA.platformEntry(platform) || '');
    const sceneKey = p.scene || 'ec';
    const acts = (DATA.ACTIVITIES || []).filter(a => a && a.status !== 'offline' && a.scene === sceneKey && /^jutuike_\d+$/.test(String(a.id)));
    const act = acts[0] || null;
    const sceneName = sceneKey === 'ec' ? '电商隐藏券' : A.activitySceneName(sceneKey);
    A.openSheet(`
      <h3>去 ${A.esc(platform)} 领券下单</h3>
      <div class="sheet-sub">该商品暂无指定商品直达，已为你准备可执行入口</div>
      <div class="card" style="display:flex;gap:10px;align-items:center;margin-bottom:10px">
        <div style="width:52px;height:52px;border-radius:12px;display:grid;place-items:center;font-size:26px;background:${o.bg || p.bg || '#F1F4F9'};flex:none">${o.emoji || p.emoji || '🛍️'}</div>
        <div style="flex:1;min-width:0"><b style="font-size:13px;display:block;line-height:1.4">${A.esc(o.title || p.title || '')}</b><span class="small muted">${A.esc(platform)} · ${A.money(o.price != null ? o.price : 0)}</span></div>
      </div>
      ${link.fallbackReason ? `<div class="tip orange" style="margin-bottom:9px">${A.icon('info')}<span>指定商品直达暂不可用：${A.esc(link.fallbackReason)}。以下入口仍可正常领券 / 搜索下单。</span></div>` : ''}
      ${act ? `<button class="btn" onclick="App.openActivityLink('${A.esc(act.id)}')">先领活动券：${A.esc(A.actTitleShort(act.title))}</button>` : ''}
      ${entryUrl ? `<a class="btn ${act ? 'soft' : ''}" style="margin-top:${act ? '8px' : '0'};display:block;text-align:center;text-decoration:none" href="${A.esc(entryUrl)}" target="_blank" rel="noopener">打开 ${A.esc(platform)} 领券 / 首页</a>` : ''}
      <button class="btn ${(act || entryUrl) ? 'soft' : ''}" style="margin-top:8px" onclick="App.copyText('${A.esc(safeKw)}')">${A.esc(link.copyLabel || '复制商品名')}：去${A.esc(platform)}搜索下单</button>
      <button class="btn soft" style="margin-top:8px" onclick="App.closeSheet();App.go('${sceneKey === 'travel' ? 'scene/ec' : 'scene/' + sceneKey}')">看看${A.esc(sceneName)}其他优惠</button>
      <div class="tip" style="margin-top:10px">${A.icon('shield')}<span>支付、退款与售后均由原平台处理；原平台订单生成后会通过接口自动同步到本平台「订单」，可随时查看进度。</span></div>
      <button class="btn ghost" style="margin-top:8px" onclick="App.go('orders');App.closeSheet()">查看订单进度</button>
      <button class="btn ghost" style="margin-top:8px" onclick="App.closeSheet()">关闭</button>
    `);
  };
  A.startPlatformOrder = async function (id) {
    const p = DATA.product(id);
    if (!p) return;
    const sel = A.selectedOffer(p);
    if (!sel || sel.pending || sel.price == null) { A.toast('该商品暂不可售'); return; }
    if (A._placingOrder) return;
    if (!window.CPS_API || !CPS_API.user) { A.toast('请先登录后再下单'); A.go('login'); return; }
    const ctx = A._jumpCtx || null;
    A._jumpCtx = null;
    A._placingOrder = true;
    A.toast('正在获取原平台下单入口…');
    try {
      let link = {};
      // 通过好友分享链接进入（#/product/:id?ct=...）时携带归因凭证，确保分享人与好友自购分别记账
      const sharedCt = (A.hashQuery && A.hashQuery().ct) || '';
      try { link = await CPS_API.productLink(p.id, sharedCt ? { clickToken: sharedCt } : {}); } catch (e) {
        const msg = String((e && e.message) || '');
        // 本地商品不在服务端商品库 / 渠道暂不可转链：进入可执行兜底，避免死路
        if (e && (e.status === 400 || e.status === 404 || e.status === 422 || /商品不存在/.test(msg))) {
          link = { linkMode: 'generic', generic: true, fallbackReason: msg };
        } else throw e;
      }
      const platform = (ctx && ctx.platform) || link.platform || sel.platform;
      const title = (ctx && ctx.title) || link.title || p.title;
      const price = ctx && ctx.price != null ? ctx.price : sel.price;
      const emoji = (ctx && ctx.emoji) || p.emoji;
      const bg = (ctx && ctx.bg) || p.bg;
      const mode = link.linkMode || (link.generic ? 'generic' : ((link.url || link.h5) ? 'h5' : 'generic'));
      const fallbackUrl = link.fallbackUrl || link.h5 || link.url || '';
      A._lastJump = { link, p };
      const mini = A.miniProgramTarget(link);
      const selectedTaobao = DATA.isTaobaoPlatform(platform, p.channelKey) || DATA.isTaobaoPlatform(sel.platform, p.channelKey);
      const backendCopy = mode === 'copy_code' || link.actionType === 'copy_code';
      // 后端商品级 copy_code 只作用于商品自身平台；电商列表另选了其他平台时按所选平台走兜底
      const copyMode = selectedTaobao || (backendCopy && platform === p.platform);
      A.closeSheet();
      if (copyMode) {
        const copyCode = String(link.copyCode || '').trim();
        const copyText = String(link.copyText || copyCode || [p.title, p.spec].filter(Boolean).join(' ')).trim();
        const copyLabel = link.copyLabel || (copyCode ? '复制淘口令' : '复制商品名');
        const safeCopy = copyText.replace(/['\\]/g, ' ').slice(0, 180);
        A.openSheet(`
          <h3>复制淘口令去淘宝下单</h3>
          <div class="sheet-sub">微信内不支持直接跳转淘宝 / 天猫，复制后打开淘宝 App 下单</div>
          <div class="card" style="display:flex;gap:10px;align-items:center;margin-bottom:10px">
            <div style="width:52px;height:52px;border-radius:12px;display:grid;place-items:center;font-size:26px;background:${bg};flex:none">${emoji}</div>
            <div style="flex:1;min-width:0"><b style="font-size:13px;display:block;line-height:1.4">${A.esc(title)}</b><span class="small muted">${A.esc(platform)} · ${A.money(price)}</span></div>
          </div>
          <div class="card" style="padding:11px 12px;margin-bottom:10px;background:#FAFBFD">
            <div class="small muted" style="margin-bottom:3px">${copyCode ? '淘口令' : '商品搜索词'}</div>
            <div class="small" style="word-break:break-all;color:var(--ink2)">${A.esc(copyText)}</div>
            <button class="btn sm" style="margin-top:8px" onclick="App.copyText('${A.esc(safeCopy)}')">${A.esc(copyLabel)}</button>
          </div>
          <div class="tip" style="margin-bottom:10px">${A.icon('info')}<span>复制后打开淘宝 App，粘贴到搜索框 / 口令识别即可找到商品并下单；下单后订单会自动同步到本平台「订单」。</span></div>
          <button class="btn soft" onclick="App.go('orders');App.closeSheet()">查看订单进度</button>
          <button class="btn ghost" style="margin-top:8px" onclick="App.closeSheet()">关闭</button>
        `);
        return;
      }
      if (mode === 'mini_program' && mini) {
        const exact = link.exact !== false;
        const payload = {
          appId: mini.appId, path: mini.path,
          title: String(title || p.title || '').slice(0, 48),
          platform: String(platform || '').slice(0, 20),
          price: A.money(price),
          exact,
          fallbackUrl: String(fallbackUrl || '').slice(0, 500),
          clickToken: String(link.clickToken || '').slice(0, 40)
        };
        const onFail = () => A.showMiniPreviewFallback({ title, platform, price, emoji, bg, fallbackUrl, exact });
        if (await A.navigateNativeJump(payload, onFail)) return;
        onFail();
        return;
      }
      if ((mode === 'h5' || mode === 'direct' || mode === 'activity') && /^https?:\/\//i.test(fallbackUrl)) {
        const exact = link.exact !== false;
        A.openSheet(`
          <h3>${exact ? '已生成原平台指定商品入口' : '已匹配原平台活动 / 领券入口'}</h3>
          <div class="sheet-sub">${exact ? `已定位到指定商品 / 套餐，前往 ${A.esc(platform)} 领券下单` : `将打开 ${A.esc(platform)} 活动页，具体商品 / 套餐以活动页为准`}</div>
          <div class="card" style="background:#FAFBFD;margin-bottom:10px"><div class="small" style="word-break:break-all;color:var(--ink2)">${A.esc(fallbackUrl)}</div></div>
          ${exact ? '' : `<div class="tip orange" style="margin-bottom:10px">${A.icon('info')}<span>该渠道只返回活动页，不是指定商品直达；如页面要求重新选择，请以原平台展示为准。</span></div>`}
          <a class="btn" href="${A.esc(fallbackUrl)}" target="_blank" rel="noopener">立即前往 ${A.esc(platform)} 下单</a>
          <button class="btn soft" style="margin-top:8px" onclick="App.copyLastJumpUrl()">复制链接</button>
          <button class="btn soft" style="margin-top:8px" onclick="App.go('orders');App.closeSheet()">查看订单进度</button>
          <button class="btn ghost" style="margin-top:8px" onclick="App.closeSheet()">关闭</button>
        `);
        return;
      }
      if (mode === 'deeplink' && link.deeplink) {
        A.openSheet(`
          <h3>已生成原平台 App 直达入口</h3>
          <div class="sheet-sub">${A.esc(platform)} · 指定商品 / 套餐</div>
          <div class="tip orange" style="margin-bottom:10px">${A.icon('info')}<span>Deeplink 需在手机浏览器或原平台 App 中打开；在微信内建议使用原平台小程序入口。</span></div>
          <div class="card" style="background:#FAFBFD;margin-bottom:10px"><div class="small" style="word-break:break-all;color:var(--ink2)">${A.esc(link.deeplink)}</div></div>
          <a class="btn" href="${A.esc(link.deeplink)}" target="_blank" rel="noopener">尝试唤起 ${A.esc(platform)} App</a>
          <button class="btn soft" style="margin-top:8px" onclick="App.copyLastDeeplink()">复制 Deeplink</button>
          ${fallbackUrl && /^https?:\/\//i.test(fallbackUrl) ? `<a class="btn soft" style="margin-top:8px" href="${A.esc(fallbackUrl)}" target="_blank" rel="noopener">打开 H5 备用页面</a>` : ''}
          <button class="btn ghost" style="margin-top:8px" onclick="App.closeSheet()">关闭</button>
        `);
        return;
      }
      A.showActionableFallback({ p, platform, title, price, emoji, bg, link });
    } catch (e) {
      if (e && e.status === 401) {
        A.closeSheet();
        A.toast('登录已失效，请重新登录后再下单');
        A.go('login');
      } else if (e && e.status === 403) {
        A.toast((e && e.message) || '账号存在风控限制，暂不可下单');
      } else {
        const msg = (e && e.message) || '网络异常';
        const fPlatform = (ctx && ctx.platform) || sel.platform;
        A.showActionableFallback({
          p, platform: fPlatform,
          title: (ctx && ctx.title) || p.title,
          price: ctx && ctx.price != null ? ctx.price : sel.price,
          emoji: (ctx && ctx.emoji) || p.emoji,
          bg: (ctx && ctx.bg) || p.bg,
          link: { fallbackReason: msg }
        });
      }
    } finally {
      A._placingOrder = false;
    }
  };

  /* ===== 商品详情 · 分享赚（真实转链） ===== */
  A.openShareProduct = async function (id) {
    const p = DATA.product(id);
    if (!p) return;
    if (DATA.isPending(p)) { A.toast('该商品暂不可售'); return; }
    const s = A.state;
    if (!s.opened) { A.toast('请先 0 元开通推客后再分享赚佣金'); A.go('promoter'); return; }
    if (!window.CPS_API || !CPS_API.user) { A.toast('请先登录后转链'); return; }
    const rb = A.shareRebate(p);
    A.toast('正在生成真实推广链接…');
    let res;
    try {
      res = await CPS_API.promoterLink({ productId: p.id });
    } catch (e) {
      A.toast('转链失败：' + ((e && e.message) || '请稍后重试'));
      return;
    }
    const base = location.origin + location.pathname;
    const link = res.linkPath ? base + '#' + res.linkPath : '';
    const text = res.shareText || (p.title + ' 券后 ' + A.money(p.price));
    const miniEnv = A.isMiniProgramEnv();
    if (miniEnv) {
      A._miniSharePayload = { page: 'product', id: String(p.id), ct: String(res.clickToken || ''), title: p.title, text };
    } else {
      A._miniSharePayload = null;
    }
    A.openSheet(`
      <h3>分享给好友</h3>
      <div class="sheet-sub">真实转链成功 · 归因凭证 ${A.esc(res.clickToken || '')}</div>
      <div class="card" style="display:flex;gap:10px;align-items:center;margin-bottom:10px">
        <div style="width:48px;height:48px;border-radius:11px;display:grid;place-items:center;font-size:24px;background:${p.bg};flex:none">${p.emoji}</div>
        <div style="flex:1;min-width:0"><b style="font-size:13px;display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${A.esc(p.title)}</b><span class="small muted">券后 ${A.money(p.price)} · ${A.esc(res.platform || p.platform || '')}</span></div>
      </div>
      <div class="pd-rebate" style="margin:0 0 10px">
        <div class="pr-top"><div><div class="small muted">分享成交预估可得</div><div class="pr-beans">${rb ? rb.beans : 0} 金豆</div></div><div style="text-align:right"><div class="small muted">约合</div><b>${A.money(rb ? rb.amount : 0)}</b></div></div>
        <div class="pr-sub">示例为按当前等级计算的大致金额，以最终结算为准；好友若已开通另按自身等级享自购返还。</div>
      </div>
      <div class="card" style="padding:11px 12px;margin-bottom:10px;background:#FAFBFD">
        <div class="small muted" style="margin-bottom:3px">分享链接（携带真实归因 clickToken）</div>
        <div class="small" style="word-break:break-all;color:var(--ink2)">${A.esc(link || res.linkPath || '')}</div>
        <button class="btn soft sm" style="margin-top:8px" onclick="App.copyText('${A.esc(link || res.linkPath || '')}')">复制链接</button>
      </div>
      ${miniEnv ? `<button class="btn" onclick="App.openMiniSharePage()">转发给微信好友（小程序卡片）</button>
      <button class="btn soft" style="margin-top:8px" onclick="App.copyText('${A.esc(text)}')">复制分享文案</button>` : `<button class="btn" onclick="App.copyText('${A.esc(text)}')">复制分享文案</button>`}
      <div class="tip" style="margin-top:10px">${A.icon('info')}<span>${A.esc(res.note || '好友通过你的链接下单后自动归因，结算后计入分享佣金')}</span></div>
      <button class="btn ghost" style="margin-top:8px" onclick="App.closeSheet()">关闭</button>
    `);
  };
  A.copyText = function (text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => A.toast('已复制')).catch(() => A.toast('复制失败，请长按复制'));
    } else A.toast('复制失败，请长按复制');
  };
})();
