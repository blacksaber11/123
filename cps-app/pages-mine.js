/* 页面：授权引导、我的、客服与申诉、团队信息、功能地图 */
(function () {
  const A = App;

  /* ===== 授权信息（可选完善，不再强制拦截登录） ===== */
  A.registerPage('auth', () => {
    const s = A.state;
    return {
      title: '授权信息',
      tab: false,
      back: true,
      html: `
      <div class="page auth-page">
        <div class="auth-top">
          <div class="auth-logo">${A.icon('sparkle')}</div>
          <h1>算利聚合</h1>
          <p>完善位置与手机号授权，可获得更准确的同城优惠推荐与账户安全提醒；也可以跳过，直接进入首页。</p>
        </div>

        <div class="auth-card ${s.locAuth ? 'done' : ''}">
          ${A.iconTile('mapPin', '#EAF2FF', '#3B7BFF')}
          <div class="auth-tx">
            <b>获取位置信息</b>
            <span>${s.locAuth ? '已授权：' + A.esc(s.city) : '用于展示附近门店、同城套餐与出行优惠'}</span>
          </div>
          ${s.locAuth ? '<span class="badge green">已授权</span>' : `<button class="btn xs" onclick="App.requestLocation()">去授权</button>`}
        </div>

        <div class="auth-card ${s.phoneAuth ? 'done' : ''}">
          ${A.iconTile('phone', '#FFF3EA', '#FF7A1A')}
          <div class="auth-tx">
            <b>获取手机号</b>
            <span>${s.phoneAuth ? '已授权：' + A.esc(s.phone) : '用于登录账号、订单通知、提现与客服联系'}</span>
          </div>
          ${s.phoneAuth ? '<span class="badge green">已授权</span>' : `<button class="btn xs" onclick="App.requestPhone()">微信授权</button>`}
        </div>

        <div class="auth-note">
          ${A.icon('shield')}
          <span>我们仅在提供优惠推荐与账户服务时使用上述信息，不会向第三方出售；你可以在「我的 → 位置与授权」中查看和管理授权状态。</span>
        </div>

        <button class="btn" onclick="App.finishAuth()">完成授权并进入</button>
        <button class="btn ghost" style="margin-top:8px" onclick="App.skipAuth()">暂不授权，直接进入</button>
        <div class="comp-bar">${A.icon('shield')}<span>授权可随时在「我的 → 位置与授权」中查看或重新授权；本平台仅将位置与手机号用于本地优惠推荐与账户服务。</span></div>
      </div>`
    };
  });

  A.requestLocation = function () {
    A.openSheet(`
      <h3>申请获取你的位置信息</h3>
      <div class="sheet-sub">算利聚合 申请获取你的位置</div>
      <div class="auth-sheet">
        <div class="auth-sheet-ic" style="background:#EAF2FF;color:#3B7BFF">${A.icon('mapPin')}</div>
        <b>用于为你推荐附近的优惠</b>
        <p>获取后可用于附近外卖、酒店同城套餐、打车加油与到店核销等本地优惠推荐。</p>
      </div>
      <div class="auth-sheet-actions">
        <button class="btn ghost" onclick="App.denyAuth('location')">拒绝</button>
        <button class="btn" onclick="App.allowLocation()">允许</button>
      </div>
    `);
  };
  A.allowLocation = function () {
    const s = A.state;
    if (!s.province || !s.cityName || !s.district) {
      const loc = App.location();
      s.province = loc.province; s.cityName = loc.cityName; s.district = loc.district;
      s.city = loc.city; s.fullAddress = loc.fullAddress;
    }
    s.locAuth = true;
    A.save(); A.closeSheet(); A.render();
    A.toast('已获取位置：' + (s.fullAddress || s.city) + '，已匹配当地优惠');
  };
  A.requestPhone = function () {
    A.openSheet(`
      <h3>申请获取你的手机号</h3>
      <div class="sheet-sub">算利聚合 申请获取你微信绑定的手机号</div>
      <div class="auth-sheet">
        <div class="auth-sheet-ic" style="background:#FFF3EA;color:#FF7A1A">${A.icon('phone')}</div>
        <b>用于账户安全与收益通知</b>
        <p>手机号将用于订单与返利通知、提现收款联系与客服核实；授权后可随时在「我的 → 位置与授权」查看。</p>
      </div>
      <div class="auth-sheet-actions">
        <button class="btn ghost" onclick="App.denyAuth('phone')">暂不授权</button>
        <button class="btn" onclick="App.allowPhone()">允许</button>
      </div>
    `);
  };
  A.allowPhone = function () {
    const s = A.state;
    const u = (window.CPS_API && CPS_API.user) || {};
    if (u.phone) { s.phone = u.phone; s.phoneAuth = true; }
    else { s.phoneAuth = false; }
    A.save(); A.closeSheet(); A.render();
    if (s.phoneAuth) A.toast('已授权手机号：' + s.phone);
    else A.toast('未获取到微信手机号，可在小程序内完成手机号授权');
  };
  A.denyAuth = function (type) {
    A.closeSheet();
    A.toast(type === 'location' ? '未开启位置授权，可使用默认城市或稍后在设置中开启' : '未授权手机号，不影响浏览返利与订单查询');
  };
  A.finishAuth = function () {
    const s = A.state;
    s.authDone = true;
    A.save();
    if (window.CPS_API) { try { CPS_API.reportLocation(App.location().cityName); } catch (e) {} }
    A.tabGo('home');
    A.toast('欢迎使用算利聚合');
  };
  A.skipAuth = function () {
    A.state.authDone = true;
    A.save();
    A.tabGo('home');
  };
  A.openAuthInfo = function () {
    const s = A.state;
    const cities = ['杭州市 · 西湖区', '上海市 · 徐汇区', '北京市 · 朝阳区'];
    A.openSheet(`
      <h3>位置与授权</h3>
      <div class="sheet-sub">查看和管理你的位置与手机号授权</div>
      <div class="card" style="padding:4px 14px;margin-bottom:10px">
        <div class="row-link" onclick="App.openLocationPicker()">
          <span class="row-ic">${A.icon('mapPin')}</span>
          <div class="row-tx"><b>当前位置</b><span>${A.esc((App.location && App.location().fullAddress) || s.city || '杭州市 · 西湖区')} · 点击重新选择省/市/区</span></div>
          <span class="badge green">${s.locAuth ? '已授权' : '未授权'}</span>
        </div>
        <div class="row-link" onclick="App.requestPhone()">
          <span class="row-ic">${A.icon('phone')}</span>
          <div class="row-tx"><b>手机号授权</b><span>${s.phoneAuth ? A.esc(s.phone) : '未授权，点击重新授权'}</span></div>
          <span class="badge ${s.phoneAuth ? 'green' : 'orange'}">${s.phoneAuth ? '已授权' : '去授权'}</span>
        </div>
      </div>
      <button class="btn ghost" onclick="App.closeSheet()">关闭</button>
    `);
  };
  A.cycleCity = function () { App.openLocationPicker(); };

  /* ===== 我的 ===== */
  A.registerPage('mine', () => {
    const s = A.state;
    const city = (s.city || '杭州市').split(' · ')[0];
    const earnedYuan = s.stats.beansEarned / 100;
    const annualEst = earnedYuan * 12;
    const selfOrders = s.orders.filter(o => o.type === 'self');
    const shareOrders = s.orders.filter(o => o.type === 'share');
    const savedTotal = selfOrders.reduce((a, o) => a + (o.saved || 0), 0);
    const favCount = (s.favProducts || []).length + (s.favPages || []).length;
    const historyCount = (s.history || []).length;
    const voucherOrders = s.orders.filter(o => o.type === 'self' && o.groupbuy);
    const voucherPending = voucherOrders.filter(o => o.status === '待使用').length;
    const row = (icon, bg, ink, title, sub, act) => `<div class="tree-row" onclick="${act}">
      <span class="tree-ic" style="background:${bg};color:${ink}">${A.icon(icon)}</span>
      <div class="tree-tx"><b>${title}</b><span>${sub}</span></div>
      <span class="tree-chev">${A.icon('chev')}</span>
    </div>`;
    return {
      title: '我的',
      tab: 'mine',
      html: `
      <div class="page mine-page">
        <div class="mine-hero">
          <div class="mine-top">
            <div class="mine-av">${A.icon(s.isLeader ? 'crown' : 'user')}</div>
            <div class="mine-id">
              <div class="mine-name-row"><b>${A.esc(s.phone || '微信用户')}</b><span class="mine-lv">${A.statePill()}</span></div>
              <span>${A.icon('mapPin')}${A.esc(city)} · ${s.realName ? '已实名' : '未实名'}</span>
            </div>
            <button class="mine-gear" onclick="App.go('settings')" title="设置">${A.icon('settings')}</button>
          </div>
        </div>

        <div class="benefit-board">
          <div class="bw">
            <span>累计收益</span>
            <b class="hl">¥${earnedYuan.toFixed(2)}</b>
            <em>${s.beans} 金豆可用</em>
          </div>
          <div class="bw">
            <span>累计已省</span>
            <b>¥${savedTotal.toFixed(2)}</b>
            <em>${selfOrders.length} 笔自购订单</em>
          </div>
          <div class="bw">
            <span>返现到账</span>
            <b style="font-size:16px">金豆</b>
            <em>100 金豆 = ¥1</em>
          </div>
        </div>

        <div class="card" style="display:flex;gap:8px;padding:10px;margin-bottom:2px">
          <button class="btn soft sm" style="flex:1" onclick="App.go('exchange')">金豆换钱</button>
          <button class="btn sm" style="flex:1" onclick="App.go('withdraw')">去提现</button>
        </div>

        <div class="sec-h"><h3><i></i>我的常用</h3></div>
        <div class="tree-menu" style="padding-bottom:0">
          ${row('receipt', '#FFF3EA', '#FF7A1A', '我的订单', `${selfOrders.length} 笔自购订单 · ${s.opened ? '查看同步进度与返现' : '查看原平台同步进度'}`, "App.go('orders')")}
          ${row('megaphone', '#FFF0F0', '#F0506E', '推广订单', shareOrders.length ? `${shareOrders.length} 笔好友下单 · 查看佣金进度` : '好友通过你的链接下单的订单', "App.go('promo-orders')")}
          ${row('link', '#EAF2FF', '#3B7BFF', '商品转链', '生成专属推广链接，分享给好友即可赚金豆', "App.go('tool')")}
          ${row('team', '#E7F8F1', '#12A673', '邀请好友', '邀请仅用于等级统计（直邀有效用户），不按人头计酬', "App.go('invite')")}
        </div>

        <div class="sec-h"><h3><i></i>帮助与设置</h3></div>
        <div class="tree-menu" style="padding-bottom:0">
          ${row('headset', '#EAF2FF', '#3B7BFF', '客服与申诉', '返利 / 提现问题反馈 · 提交工单', "App.go('service')")}
          ${row('settings', '#F1F3F7', '#4E5663', '设置', '授权管理、首页排序与隐私协议', "App.go('settings')")}
        </div>

        <div class="mine-foot">算利聚合 · 领券比价 · 自购返现 · 分享赚佣金</div>
      </div>`
    };
  });

  /* ===== 我的收藏 ===== */
  A.registerPage('favs', () => {
    const s = A.state;
    const prods = (s.favProducts || []).map(id => DATA.product(id)).filter(Boolean);
    const pages = s.favPages || [];
    return {
      title: '我的收藏', back: true, tab: false,
      html: `
      <div class="page">
        ${prods.length ? `<div class="sec-h" style="margin-top:2px"><h3><i></i>收藏的商品</h3><a>${prods.length} 件</a></div>${prods.map(A.prodCard).join('')}` : ''}
        ${pages.length ? `<div class="sec-h"><h3><i></i>收藏的页面</h3><a>${pages.length} 个</a></div>
          <div class="tree-menu" style="padding-bottom:0">
            ${pages.map(pg => `<div class="tree-row" onclick="App.go('${pg.hash.replace(/^#\//, '')}')">
              <span class="tree-ic" style="background:#EAF2FF;color:#3B7BFF">${A.icon('link')}</span>
              <div class="tree-tx"><b>${A.esc(pg.title)}</b><span>${A.esc(pg.hash)}</span></div>
              <span class="tree-chev">${A.icon('chev')}</span>
            </div>`).join('')}
          </div>` : ''}
        ${(!prods.length && !pages.length) ? `${A.empty('star', '还没有收藏', '在商品详情点星标即可收藏，或通过右上角菜单收藏页面')}<button class="btn" onclick="App.tabGo('home')">去逛逛</button>` : ''}
      </div>`
    };
  });

  /* ===== 浏览记录 ===== */
  A.registerPage('history', () => {
    const s = A.state;
    const prods = (s.history || []).map(id => DATA.product(id)).filter(Boolean);
    return {
      title: '浏览记录', back: true, tab: false,
      html: `
      <div class="page">
        ${prods.length ? `
          <div class="sec-h" style="margin-top:2px"><h3><i></i>最近浏览</h3><a onclick="App.clearHistory()">清空记录</a></div>
          ${prods.map(A.prodCard).join('')}` : `${A.empty('clock', '还没有浏览记录', '看看首页的商品吧')}<button class="btn" onclick="App.tabGo('home')">去首页</button>`}
      </div>`
    };
  });

  /* ===== 设置 ===== */
  A.registerPage('settings', () => {
    const s = A.state;
    const st = s.settings || {};
    const clickRow = (icon, bg, ink, title, sub, act) => `<div class="tree-row" onclick="${act}">
      <span class="tree-ic" style="background:${bg};color:${ink}">${A.icon(icon)}</span>
      <div class="tree-tx"><b>${title}</b><span>${sub}</span></div>
      <span class="tree-chev">${A.icon('chev')}</span>
    </div>`;
    const switchRow = (icon, bg, ink, title, sub, key) => `<div class="set-row">
      <span class="tree-ic" style="background:${bg};color:${ink}">${A.icon(icon)}</span>
      <div class="tree-tx"><b>${title}</b><span>${sub}</span></div>
      <span class="ui-switch ${st[key] ? 'on' : ''}" onclick="App.toggleSetting('${key}','${title}')"></span>
    </div>`;
    return {
      title: '设置', back: true, tab: false,
      html: `
      <div class="page settings-page">
        <div class="sec-h" style="margin-top:2px"><h3><i></i>账号与授权</h3></div>
        <div class="tree-menu" style="padding-bottom:0">
          ${clickRow('mapPin', '#E7F8F1', '#12A673', '位置与授权', `${A.esc((App.location && App.location().fullAddress) || s.city || '杭州市 · 西湖区')} · 点击管理授权`, 'App.openAuthInfo()')}
          ${clickRow('phone', '#FFF3EA', '#FF7A1A', '手机号授权', s.phoneAuth ? A.esc(s.phone) : '未授权，点击进行微信手机号授权', 'App.requestPhone()')}
          ${clickRow('idcard', '#EAF2FF', '#3B7BFF', '实名认证', s.realName ? '已实名 · 可开通推客与提现' : '未实名 · 用于开通推客、提现收款与个税申报', "App.go('realname')")}
        </div>

        <div class="sec-h"><h3><i></i>通用设置</h3></div>
        <div class="tree-menu" style="padding-bottom:0">
          <div class="set-row">
            <span class="tree-ic" style="background:#F1EDFF;color:#7C5CFC">${A.icon('chart')}</span>
            <div class="tree-tx"><b>首页默认排序</b><span>进入首页时精选推荐的默认排序方式</span></div>
            <select class="set-select" onchange="App.setSetting('homeSortDefault', this.value, '首页默认排序')">
              <option value="综合" ${st.homeSortDefault === '综合' ? 'selected' : ''}>综合推荐</option>
              <option value="热销" ${st.homeSortDefault === '热销' ? 'selected' : ''}>热销榜</option>
              <option value="低价" ${st.homeSortDefault === '低价' ? 'selected' : ''}>价格最低</option>
            </select>
          </div>
          <div class="set-row">
            <span class="tree-ic" style="background:#E7F8F1;color:#12A673">${A.icon('shield')}</span>
            <div class="tree-tx"><b>本地缓存</b><span>账号数据仅按账号隔离缓存在本机，退出登录即清除</span></div>
          </div>
        </div>

        <div class="sec-h"><h3><i></i>隐私与协议</h3></div>
        <div class="tree-menu" style="padding-bottom:0">
          ${clickRow('doc', '#EAF2FF', '#3B7BFF', '用户协议', '算利聚合服务使用规则', "App.openDoc('用户协议')")}
          ${clickRow('shield', '#E7F8F1', '#12A673', '隐私政策', '位置、手机号等信息如何被使用', "App.openDoc('隐私政策')")}
          ${clickRow('book', '#F1EDFF', '#7C5CFC', '推客协议', '推客返利、等级与违规处理规则', "App.openDoc('推客协议')")}
        </div>

        <div class="sec-h"><h3><i></i>帮助与关于</h3></div>
        <div class="tree-menu" style="padding-bottom:0">
          ${clickRow('headset', '#EAF2FF', '#3B7BFF', '客服与申诉', '返利 / 提现问题反馈 · 提交工单', "App.go('service')")}
          <div class="set-row">
            <span class="tree-ic" style="background:#F1F3F7;color:#4E5663">${A.icon('info')}</span>
            <div class="tree-tx"><b>关于算利聚合</b><span>第三方优惠返利工具 · 不参与交易与售后</span></div>
          </div>
        </div>

        <button class="btn ghost danger-text" style="margin-top:12px" onclick="App.logout()">退出登录</button>
        <div class="mine-foot">算利聚合 · 让每一次下单更省一点</div>
      </div>`
    };
  });

  /* ===== 客服与申诉 ===== */
  A.registerPage('service', () => {
    const s = A.state;
    const faqs = [
      ['返现（金豆）什么时候到账？', '本平台是第三方优惠返利工具，不参与交易。原平台订单同步为完成后，且平台实际收到渠道结算款，系统才会自动发放金豆；无需在本平台确认收货或核销。'],
      ['怎么把金豆变成现金？', '100 金豆 = ¥1.00，在「金豆账户 → 金豆换钱」兑换到现金余额，再在「提现」申请打款。'],
      ['退款了会怎样？', '退款、售后请前往原平台操作；原平台状态同步后，对应返利按实际所得自动冲正，余额不足时形成负金豆，后续入账自动抵扣。'],
      ['未开通推客能看到返现吗？', '可以。所有登录用户自购均可享返现，无需先开通推客；开通推客后额外解锁分享赚佣金，等级越高分享佣金越高，加入团队更有优势，具体金额以商品页展示与订单结算为准。'],
      ['团长怎么入驻？', '团长入驻需联系平台客服评估；满足实名、Lv3 及近 30 天有效订单 / 结算收益条件后由平台人工开通。'],
      ['平台提供哪些售后？', '本平台仅处理返利、金豆、提现与账号相关问题；商品退换货、发票及原平台售后请前往原平台办理。']
    ];
    return {
      title: '客服与申诉', back: true, tab: false,
      html: `
      <div class="page">
        <div class="sec-h" style="margin-top:0"><h3><i></i>常见问题</h3></div>
        ${faqs.map(f => `<div class="card" style="padding:12px 14px">
          <b style="font-size:12.5px">${f[0]}</b>
          <div class="small muted" style="margin-top:4px;line-height:1.7">${f[1]}</div>
        </div>`).join('')}
        <div class="sec-h"><h3><i></i>提交返利工单</h3></div>
        <div class="card">
          <div class="form-item"><label>问题类型</label>
            <select class="input" id="tkType">
              <option value="order">订单与返利</option><option value="beans">金豆与提现</option><option value="promoter">推客与等级</option><option value="team">团长与团队</option><option value="account">账号与实名</option>
            </select>
          </div>
          <div class="form-item"><label>问题描述</label><textarea class="input" id="tkDesc" placeholder="请描述遇到的问题，例如订单号、金额、时间等（仅平台返利相关问题）"></textarea></div>
          <button class="btn" onclick="App.submitTicket()">提交工单</button>
        </div>
        <div class="sec-h"><h3><i></i>我的工单</h3><a>${s.tickets.length} 条</a></div>
        <div class="card">
          ${s.tickets.length ? s.tickets.map(t => `<div class="tx-row" style="align-items:flex-start">
            <div class="tx-ic">${A.iconTile('headset', '#EAF2FF', '#3B7BFF')}</div>
            <div class="tx-tx"><b>${A.esc(t.title || t.type)}</b><span>${A.esc(t.desc || t.content || '')} · ${A.time(t.time || t.createdAt)}</span>${(t.replies || []).length ? `<span style="display:block;margin-top:3px;color:#3B7BFF">客服回复：${A.esc(t.replies[t.replies.length - 1].content || '')}</span>` : ''}</div>
            <span class="badge ${t.status === '已解决' ? 'green' : t.status === '已关闭' ? '' : 'orange'}">${t.status}</span>
          </div>`).join('') : `<div class="small muted" style="text-align:center;padding:14px 0">暂无工单</div>`}
        </div>
        <div class="tip">${A.icon('info')}<span>工单仅受理平台返利、金豆、提现与账号问题；商品交易、退款与售后请前往原平台处理。客服工作时间 09:00–21:00。</span></div>
      </div>`
    };
  });
  A.submitTicket = async function () {
    const type = (document.getElementById('tkType') || {}).value || 'order';
    const desc = ((document.getElementById('tkDesc') || {}).value || '').trim();
    if (desc.length < 4) { A.toast('请填写问题描述（至少 4 个字）'); return; }
    if (!window.CPS_API || !CPS_API.user) { A.toast('请先登录后提交工单'); return; }
    const typeLabel = ({ order: '订单与返利', beans: '金豆与提现', promoter: '推客与等级', team: '团长与团队', account: '账号与实名' })[type] || '其他';
    try {
      await CPS_API.createTicket({ type, title: typeLabel, content: desc });
      await A.syncRemoteAccount();
      A.render();
      A.toast('工单已提交，客服会尽快处理');
    } catch (e) { A.toast('提交失败：' + ((e && e.message) || '请稍后重试')); }
  };

  /* ===== 我的团队 ===== */
  A.openTeamInfo = function () {
    const s = A.state;
    if (s.team) {
      A.openSheet(`
        <h3>我的团队</h3>
        <div class="sheet-sub">你已加入团队「${A.esc(s.team.teamName)}」</div>
        <div class="card" style="background:#FAFBFD;margin-bottom:10px">
          ${A.kv('团队名称', A.esc(s.team.teamName))}
          ${A.kv('团长', A.esc(s.team.leaderNickname || s.team.leaderName || '团长'))}
          ${A.kv('加入时间', s.team.joinedAt ? A.time(s.team.joinedAt) : '—')}
          ${A.kv('我的身份', A.levelName(s.level) + ' · 团员')}
        </div>
        <div class="tip green" style="margin-bottom:12px">${A.icon('check')}<span>加入团队后团内分享佣金更有优势，自购返现规则不变；返利仍结算到本人金豆账户。</span></div>
        <button class="btn ghost" onclick="App.leaveTeam()">退出团队</button>
        <button class="btn soft" style="margin-top:8px" onclick="App.closeSheet()">关闭</button>
      `);
      return;
    }
    if (s.isLeader) {
      A.openSheet(`
        <h3>我的团队</h3>
        <div class="sheet-sub">你是团长，可生成团队邀请让好友加入</div>
        <div class="card" style="background:#FAFBFD;margin-bottom:10px">
          ${A.kv('团队名称', A.esc((s.leaderData && s.leaderData.teamName) || '我的团队'))}
          ${A.kv('团队人数', ((s.leaderData && s.leaderData.teamCount) || 0) + ' 人')}
        </div>
        <button class="btn" onclick="App.openInviteTeam()">生成团队邀请</button>
        <button class="btn soft" style="margin-top:8px" onclick="App.go('leader-center')">进入团长中心</button>
      `);
      return;
    }
    A.openSheet(`
      <h3>我的团队</h3>
      <div class="sheet-sub">你还没有加入团队</div>
      <div class="tip orange" style="margin-bottom:12px">${A.icon('info')}<span>加入团队需要团长发送「团队邀请」，你打开邀请链接进入入团确认页确认；推客中心不能直接加入团队。</span></div>
      <button class="btn ghost" onclick="App.closeSheet()">知道了</button>
    `);
  };
  A.leaveTeam = async function () {
    if (!window.CPS_API || !CPS_API.user) { A.toast('请先登录'); return; }
    try {
      await CPS_API.leaveTeam();
      A.state.team = null;
      await A.syncRemoteAccount();
      A.closeSheet(); A.render();
      A.toast('已退出团队');
    } catch (e) { A.toast('退出团队失败：' + ((e && e.message) || '请稍后重试')); }
  };

  /* ===== 小程序功能地图与逻辑导览 ===== */
  A.registerPage('map', () => {
    const s = A.state;
    return {
      title: '功能地图', back: true, tab: false,
      html: `
      <div class="page">
        <div class="card">
          <div class="sec-h" style="margin-top:0"><h3><i></i>当前身份</h3></div>
          <div class="small muted" style="line-height:1.75">${s.opened ? (s.isLeader ? '已开通推客 · Lv3 · 推客团长' : s.team ? '已开通推客 · ' + A.levelName(s.level) + ' · 团员' : '已开通推客 · ' + A.levelName(s.level)) : '已登录 · 未开通推客（自购返现已可用）'} · ${s.realName ? '已实名' : '未实名'}</div>
        </div>

        <div class="sec-h"><h3><i></i>完整业务逻辑</h3></div>
        <div class="card">
          <div class="map-step"><i>1</i><div><b>进入授权</b><span>微信登录 → 获取位置与手机号授权 → 进入首页（「我的 → 位置与授权」可查看或切换）。</span></div></div>
          <div class="map-step"><i>2</i><div><b>购物省钱（所有用户）</b><span>首页 / 6 个场景 / 搜索 → 全网比价 → 商品详情多平台比价 → 跳转确认 → 原平台下单 → 订单确认收货 → 售后期结束 → 金豆入账。</span></div></div>
          <div class="map-step"><i>3</i><div><b>未开通 vs 已开通</b><span>登录后所有用户自购均可享返现；0 元开通推客（实名 + 协议）后，额外解锁分享赚佣金，等级越高分享佣金越高，加入团队更有优势。</span></div></div>
          <div class="map-step"><i>4</i><div><b>我的订单 vs 推广订单</b><span>底部「订单」只展示自己下单的自购单；「推客中心 → 推广订单」单独展示好友通过你链接下单的分享单。</span></div></div>
          <div class="map-step"><i>5</i><div><b>金豆 → 换钱 → 提现</b><span>金豆 100:1 兑换为现金余额，再申请提现；退款按角色分别冲正，余额不足形成负金豆。</span></div></div>
          <div class="map-step"><i>6</i><div><b>推客成长与分享赚</b><span>Lv1 开通即得，按有效订单与到账金豆升 Lv2 / Lv3；商品转链 / 商品详情分享 → 好友下单（进入推广订单）→ 确认收货入账 → 分享佣金入账。</span></div></div>
          <div class="map-step"><i>7</i><div><b>入团（仅团长小程序卡片）</b><span>团长在团长中心发送微信小程序卡片 → 好友点击卡片进入入团确认页 → 勾选协议确认 → 团内分享佣金更有优势，自购返现规则不变。</span></div></div>
          <div class="map-step"><i>8</i><div><b>推客团长</b><span>须联系平台开通（Lv3 + 业绩条件，后台人工开通）→ 团长中心查看团员情况、团长管理奖、月度达标进度。</span></div></div>
        </div>

        <div class="sec-h"><h3><i></i>页面入口（点击直接体验）</h3></div>
        <div class="card">
          <div class="small muted" style="margin-bottom:8px">购物与优惠</div>
          <div class="map-links" style="margin-bottom:11px">
            <button onclick="App.tabGo('home')">首页</button>
            <button onclick="App.go('scene/waimai')">外卖红包</button>
            <button onclick="App.go('scene/ec')">电商隐藏券</button>
            <button onclick="App.go('scene/hotel')">酒店门票</button>
            <button onclick="App.go('scene/ride')">打车加油</button>
            <button onclick="App.go('scene/express')">快递优惠券</button>
            <button onclick="App.go('scene/software')">软件会员</button>
            <button onclick="App.go('scene/movie')">电影票</button>
            <button onclick="App.go('search')">搜索</button>
            <button onclick="App.go('price-tool')">查券比价</button>
            <button onclick="App.go('activities')">全部活动</button>
            <button onclick="App.go('product/p1')">商品详情</button>
          </div>
          <div class="small muted" style="margin-bottom:8px">订单与资产</div>
          <div class="map-links" style="margin-bottom:11px">
            <button onclick="App.tabGo('orders')">我的订单</button>
            <button onclick="App.go('promo-orders')">推广订单</button>
            <button onclick="App.go('wallet')">金豆账户</button>
            <button onclick="App.go('exchange')">金豆换钱</button>
            <button onclick="App.go('withdraw')">提现</button>
            <button onclick="App.go('realname')">实名认证</button>
          </div>
          <div class="small muted" style="margin-bottom:8px">推客与团队</div>
          <div class="map-links" style="margin-bottom:11px">
            <button onclick="App.tabGo('promoter')">推客中心</button>
            <button onclick="App.go('levels')">推客等级</button>
            <button onclick="App.go('tool')">商品转链</button>
            <button onclick="App.go('invite')">邀请好友</button>
            <button onclick="App.go('rules')">返现规则</button>
            <button onclick="App.go('leader-apply')">团长开通</button>
            <button onclick="App.go('leader-center')">团长中心</button>
            <button onclick="App.openInviteTeam()">团长发送入团卡片</button>
          </div>
          <div class="small muted" style="margin-bottom:8px">账号与设置</div>
          <div class="map-links">
            <button onclick="App.tabGo('mine')">我的</button>
            <button onclick="App.go('service')">客服与申诉</button>
            <button onclick="App.openAuthInfo()">位置与授权</button>
          </div>
        </div>
      </div>`
    };
  });

  /* ===== 演示控制 ===== */
  A.openDemo = function () {
    const local = /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(location.hostname || '');
    if (!local) { A.toast('演示控制仅限本地开发环境使用'); return; }
    const s = A.state;
    A.openSheet(`
      <h3>演示控制</h3>
      <div class="sheet-sub">切换用户状态，体验未开通 / 推客 / 团员 / 团长的完整流程</div>
      <div class="card" style="padding:6px 14px;margin-bottom:10px">
        <div class="demo-row">
          <div class="dr-tx"><b>推客状态</b><span>未开通仅展示官方券；开通后展示预计返现</span></div>
          <div class="seg">
            ${[0, 1, 2, 3].map(v => `<button class="${(v === 0 ? !s.opened : s.opened && s.level === v) ? 'on' : ''}" onclick="App.setDemoLevel(${v})">${v === 0 ? '未开通' : 'Lv' + v}</button>`).join('')}
          </div>
        </div>
        <div class="demo-row">
          <div class="dr-tx"><b>实名认证</b><span>开通推客与提现前需完成</span></div>
          <div class="seg">
            <button class="${!s.realName ? 'on' : ''}" onclick="App.setDemoRealname(false)">未实名</button>
            <button class="${s.realName ? 'on' : ''}" onclick="App.setDemoRealname(true)">已实名</button>
          </div>
        </div>
        <div class="demo-row">
          <div class="dr-tx"><b>团员身份</b><span>入团后团内分享佣金更有优势；正常流程由团长小程序卡片邀请</span></div>
          <div class="seg">
            <button class="${!s.team ? 'on' : ''}" onclick="App.setDemoTeam(false)">未入团</button>
            <button class="${s.team ? 'on' : ''}" onclick="App.setDemoTeam(true)">已入团</button>
          </div>
        </div>
        <div class="demo-row">
          <div class="dr-tx"><b>团长身份</b><span>团长须联系平台开通，可看团员情况与团长奖励</span></div>
          <div class="seg">
            <button class="${!s.isLeader ? 'on' : ''}" onclick="App.setDemoLeader(false)">未开通</button>
            <button class="${s.isLeader ? 'on' : ''}" onclick="App.setDemoLeader(true)">团长</button>
          </div>
        </div>
      </div>
      <button class="btn" onclick="App.openDemoInviteCard()">模拟收到团长邀请小程序卡片</button>
      <button class="btn soft" style="margin-top:8px" onclick="App.go('leader-center')">进入团长中心</button>
      <button class="btn ghost" style="margin-top:8px" onclick="App.go('map')">打开功能地图</button>
      <button class="btn ghost" style="margin-top:8px" onclick="App.resetDemo()">重置演示数据（清空订单与金豆）</button>
      <button class="btn ghost" style="margin-top:8px" onclick="App.closeSheet()">关闭</button>
    `);
  };
  A.rerenderDemo = function () {
    A.save();
    A.render();
    A.openDemo();
  };
  A.setDemoLevel = function (v) {
    const s = A.state;
    if (v === 0) {
      s.opened = false; s.level = 1; s.team = null; s.isLeader = false;
    } else {
      s.opened = true; s.level = v; s.realName = true;
      if (v < 3) s.isLeader = false;
    }
    A.rerenderDemo();
    A.toast(v === 0 ? '已切换为未开通用户' : '已切换为 ' + A.levelName(v));
  };
  A.setDemoRealname = function (v) {
    A.state.realName = v;
    if (!v) { A.state.realName_ = ''; }
    A.rerenderDemo();
    A.toast(v ? '已设为已实名' : '已设为未实名');
  };
  A.setDemoTeam = function (on) {
    const s = A.state;
    if (on) {
      s.opened = true;
      s.level = s.level || 1;
      s.realName = true;
      s.isLeader = false;
      s.team = { teamName: '省钱小分队', leaderName: '小算团长', joinedAt: Date.now() };
    } else {
      s.team = null;
    }
    A.rerenderDemo();
    A.toast(on ? '已加入「省钱小分队」' : '已退出团队');
  };
  A.setDemoLeader = function (on) {
    const s = A.state;
    if (on) {
      s.realName = true; s.opened = true; s.level = 3; s.team = null; s.isLeader = true; s.leaderData = null;
      A.seedLeader();
      A.save(); A.closeSheet(); A.render(); A.go('leader-center');
      A.toast('团长资格已开通');
      return;
    }
    s.isLeader = false;
    A.rerenderDemo();
    A.toast('已取消团长身份');
  };
})();
