/* 页面：订单、订单详情、金豆账户、换钱、提现、实名 */
(function () {
  const A = App;
  const STATUS_STYLE = { '进行中': 'orange', '待使用': 'purple', '待结算': 'blue', '已返利': 'green', '已完成': 'green', '已退款': 'red', '同步中': 'blue' };

  /* ===== 我的订单（仅展示原平台同步的进度） ===== */
  const ORDER_TABS = ['全部', '进行中', '待使用', '待结算', '已完成'];
  function matchOrderTab(o, tab) {
    if (tab === '全部') return true;
    if (tab === '进行中') return ['进行中', '同步中'].includes(o.status);
    if (tab === '已完成') return ['已返利', '已完成', '已退款'].includes(o.status);
    return o.status === tab;
  }
  let orderTab = '全部';
  A.registerPage('orders', () => {
    const s = A.state;
    const tabs = ORDER_TABS;
    const selfOrders = s.orders.filter(o => o.type === 'self');
    const list = selfOrders.filter(o => matchOrderTab(o, orderTab));
    return {
      title: '我的订单',
      tab: 'orders',
      html: `
      <div class="page">
        <div class="tip" style="margin-bottom:8px;padding:8px 10px">${A.icon('info')}<span>只读展示原平台同步进度与返利状态；交易、退款与售后请在原平台办理，无需在本平台确认收货或核销。</span></div>
        <div class="pill-tabs">
          ${tabs.map(t => `<button class="${orderTab === t ? 'on' : ''}" onclick="App.setOrderTab('${t}')">${t}</button>`).join('')}
        </div>
        ${!s.opened ? `<div class="tip orange" style="margin-bottom:10px;padding:8px 10px">${A.icon('info')}<span>未开通推客：自购返现照常到账；<b onclick="App.go('promoter')" style="text-decoration:underline">0 元开通</b>后分享好友下单可再赚分享佣金。</span></div>` : ''}
        ${list.length ? list.map(o => {
          const showBeans = o.kind !== 'none';
          return `<div class="order-card" onclick="App.go('order/${o.id}')">
            <div class="oc-top"><span>${A.esc(o.platform)} · ${o.groupbuy ? '团购券' : '自购单'}</span><span class="badge ${STATUS_STYLE[o.status] || ''}">${o.status}</span></div>
            <div class="oc-mid">
              <div class="oc-pic" style="background:${o.bg}">${o.emoji}</div>
              <div class="oc-tx"><b>${A.esc(o.title)}</b><span>实付 ${A.money(o.price)} · ${A.time(o.createdAt)}</span></div>
            </div>
            <div class="oc-bottom">
              <span class="muted">本单返现：${showBeans ? `<b class="orange">${o.beans} 金豆</b> ≈ ${A.money(o.rebate)}` : '该渠道仅导购，无返现'}</span>
              <span class="muted">${o.status === '待使用' ? '查看券码与进度 ›' : '查看进度 ›'}</span>
            </div>
          </div>`;
        }).join('') : A.empty('🧾', orderTab === '全部' ? '暂无订单进度' : `暂无「${orderTab}」订单`, '原平台下单后，订单会自动同步到这里')}
      </div>`
    };
  });
  A.setOrderTab = function (t) { orderTab = ORDER_TABS.includes(t) ? t : '全部'; A.render(); };

  /* ===== 推广订单（好友通过我的链接下单的分享单） ===== */
  A.registerPage('promo-orders', () => {
    const s = A.state;
    if (!s.opened) {
      return {
        title: '推广订单', back: true, tab: false,
        html: `<div class="page">${A.empty('📣', '开通推客后可查看推广订单', '好友通过你的分享链接下单后，会在这里单独展示')}<button class="btn" onclick="App.go('promoter')">去推客中心</button></div>`
      };
    }
    const list = s.orders.filter(o => o.type === 'share');
    const pending = list.filter(o => ['进行中', '待使用', '待结算'].includes(o.status)).reduce((a, o) => a + o.beans, 0);
    const settled = list.filter(o => o.status === '已返利').reduce((a, o) => a + o.beans, 0);
    return {
      title: '推广订单', back: true, tab: false,
      html: `
      <div class="page">
        <div class="card" style="display:flex;text-align:center;padding:13px 4px">
          <div style="flex:1;border-right:1px solid var(--line)"><b style="font-size:17px">${list.length}</b><div class="small muted">推广订单</div></div>
          <div style="flex:1;border-right:1px solid var(--line)"><b style="font-size:17px;color:var(--brand-deep)">${pending}</b><div class="small muted">待结算金豆</div></div>
          <div style="flex:1"><b style="font-size:17px">${settled}</b><div class="small muted">已返利金豆</div></div>
        </div>
        <div class="tip" style="margin-bottom:10px">${A.icon('info')}<span>这里只展示<b>好友通过你的专属链接下单</b>的分享单，进度由原平台自动同步；你自己下单的订单在底部「订单」查看。</span></div>
        ${list.length ? list.map(o => `<div class="order-card" onclick="App.go('order/${o.id}')">
          <div class="oc-top"><span>${A.esc(o.platform)} · 分享单 · ${o.groupbuy ? '团购券' : '好友下单'}</span><span class="badge ${STATUS_STYLE[o.status] || ''}">${o.status}</span></div>
          <div class="oc-mid">
            <div class="oc-pic" style="background:${o.bg}">${o.emoji}</div>
            <div class="oc-tx"><b>${A.esc(o.title)}</b><span>好友实付 ${A.money(o.price)} · ${A.time(o.createdAt)}</span></div>
          </div>
          <div class="oc-bottom">
            <span class="muted">分享佣金：${o.kind === 'none' ? '下单时未开通，不追溯' : `<b class="orange">${o.beans} 金豆</b> ≈ ${A.money(o.rebate)}`}</span>
            <span class="muted">查看进度 ›</span>
          </div>
        </div>`).join('') : A.empty('📣', '还没有推广订单', '去「推客中心 → 商品转链」生成专属链接分享给好友')}
        <button class="btn soft" onclick="App.go('tool')">去商品转链</button>
      </div>`
    };
  });

  /* ===== 订单详情（只读进度展示，交易与售后在原平台完成） ===== */
  A.registerPage('order', (id) => {
    const s = A.state;
    const o = s.orders.find(x => x.id === id);
    if (!o) return { title: '订单详情', back: true, tab: false, html: A.empty('🧾', '订单不存在', '') };
    const isTeam = o.type === 'team';
    const isShare = o.type === 'share';
    const isMovie = !!(o.booking && o.booking.movieTitle);
    const showRebate = true;
    const rebateLabel = isShare ? '本单分享佣金' : isTeam ? '团长奖励' : '本单返现';
    const st = o.status;
    const isSuccess = st === '已返利' || st === '已完成';
    const isRefund = st === '已退款';
    const iconName = isSuccess ? 'check' : isRefund ? 'exchange' : st === '待使用' ? 'ticket' : st === '待结算' ? 'clock' : 'car';
    const iconBg = isSuccess ? '#E7F8F1' : isRefund ? '#FEECEA' : st === '待使用' ? '#F1EDFF' : st === '待结算' ? '#EAF2FF' : '#FFF3EA';
    const iconColor = isSuccess ? '#00A36C' : isRefund ? '#D92D20' : st === '待使用' ? '#7C5CFC' : st === '待结算' ? '#3B7BFF' : '#FF7A1A';
    const statusTitle = st === '待使用' ? '待使用' : st === '进行中' ? '原平台处理中' : st === '待结算' ? '待结算' : st === '已返利' ? '已返利' : st;
    const statusDesc = st === '进行中'
      ? (isMovie ? '原平台影票订单处理中，出票 / 取票进度自动同步' : '原平台履约处理中，订单状态更新后自动同步至本平台')
      : st === '待使用' ? '请前往原平台使用，核销 / 使用状态由原平台自动同步'
      : st === '待结算' ? '原平台订单已完成，等待渠道结算到账后自动发放金豆'
      : st === '已完成' ? '订单已完成'
      : st === '已返利' ? (showRebate && o.beans > 0 ? '返利已发放至你的金豆账户' : '订单已完成，奖励已结算')
      : st === '已退款' ? '原平台订单已退款 / 失效，对应奖励已自动冲正'
      : '正在同步原平台最新进度';
    const steps = o.timeline.map(t => `<div class="tl-item done"><b>${t.label}</b><span>${A.time(t.time)}</span></div>`).join('');
    let pending = '';
    if (st === '进行中' || st === '待使用') pending = `<div class="tl-item"><b>原平台处理中</b><span>订单由原平台履约，完成后进度会自动同步，无需在本平台手动确认</span></div>`;
    else if (st === '待结算') pending = `<div class="tl-item"><b>平台结算中</b><span>原平台已完成，渠道结算款到账后自动发放金豆</span></div>`;
    else if (st === '同步中') pending = `<div class="tl-item"><b>进度同步中</b><span>正在从原平台同步最新订单状态</span></div>`;
    return {
      title: '订单详情',
      back: true,
      tab: false,
      html: `
      <div class="page">
        <div class="card" style="text-align:center;padding:20px 14px 16px">
          <div class="order-status-ic" style="background:${iconBg};color:${iconColor}">${A.icon(iconName)}</div>
          <b style="font-size:16px">${statusTitle}</b>
          <div class="small muted" style="margin-top:4px">${statusDesc}</div>
        </div>
        ${o.voucherCode ? `<div class="voucher-card">
          <div class="vc-top"><span class="badge purple">团购券</span><span class="small muted">核销码</span></div>
          <div class="vc-code">${A.esc(o.voucherCode)}</div>
          <div class="vc-sub">${st === '待使用' ? '请前往原平台使用，核销状态自动同步' : (isSuccess ? '原平台已完成核销 / 订单完成' : isRefund ? '券已退款 / 失效' : '原平台处理中，状态自动同步')}</div>
        </div>` : ''}
        ${['待结算', '已返利'].includes(st) && showRebate ? `<div class="card od-actions">
          <div class="small muted">${st === '已返利' ? '返利已发放至金豆账户，可兑换现金并申请提现' : '原平台订单已完成，渠道结算款到账后自动发放金豆'}</div>
          <div class="od-btns">
            <button class="btn sm soft" onclick="App.go('wallet')">查看金豆账户</button>
            ${st === '已返利' ? `<button class="btn sm" onclick="App.go('withdraw')">去提现</button>` : ''}
          </div>
        </div>` : ''}
        <div class="card">
          <div style="display:flex;gap:10px;align-items:center">
            <div class="oc-pic" style="background:${o.bg}">${o.emoji}</div>
            <div style="flex:1;min-width:0"><b style="font-size:13px;line-height:1.4;display:block">${A.esc(o.title)}</b><span class="small muted">${A.esc(o.platform)} · ${isShare ? '分享单' : isTeam ? '团内订单' : '自购单'}</span></div>
          </div>
          <div class="divider"></div>
          ${A.kv('实付金额', `<b class="orange">${A.money(o.price)}</b>`)}
          ${o.groupbuy ? A.kv('订单类型', '团购券 · 原平台核销') : ''}
          ${o.booking ? A.kv('影片', A.esc(o.booking.movieTitle)) : ''}
          ${o.booking ? A.kv('影城', A.esc(o.booking.cinema)) : ''}
          ${o.booking ? A.kv('场次', `${A.esc(o.booking.showtime)} ${A.esc(o.booking.hall || '')} · ${o.booking.count} 张`) : ''}
          ${A.kv('下单用户', isTeam ? '团员（本团）' : isShare ? '好友（通过你的分享链接）' : '我本人')}
          ${A.kv(isTeam ? '团长等级' : isShare ? '分享人等级' : '下单等级', A.levelName(s.level))}
          ${!showRebate ? '' : (o.type === 'self' && o.kind === 'none' ? A.kv('返现', '该渠道仅导购，无返现') : A.kv(rebateLabel, `<b class="orange">${o.beans} 金豆</b> ≈ ${A.money(o.rebate)}`))}
        </div>
        <div class="card">
          <div class="small muted" style="margin-bottom:10px">订单进度（由原平台自动同步）</div>
          <div class="timeline">${steps}${pending}</div>
        </div>
        <div class="card">
          ${A.kv('订单编号', o.id)}
          ${A.kv('下单时间', A.time(o.createdAt))}
          ${A.kv('交易平台', A.esc(o.platform))}
        </div>
        <div class="tip" style="margin-top:10px">${A.icon('shield')}<span>本平台仅提供优惠信息与返利记录，不参与下单、支付、退款与售后。如需退款 / 售后请前往原平台处理，进度同步后本平台奖励自动冲正。</span></div>
        ${isTeam ? `<div class="tip orange" style="margin-top:10px">${A.icon('info')}<span>团内订单的团长管理奖按规则结算；原平台退款时同步冲正。</span></div>` : ''}
      </div>`
    };
  });

  /* ===== 我的团购券 ===== */
  A.registerPage('vouchers', () => {
    const s = A.state;
    const list = s.orders.filter(o => o.type === 'self' && o.groupbuy);
    const pending = list.filter(o => o.status === '待使用').length;
    return {
      title: '我的团购券', back: true, tab: false,
      html: `
      <div class="page">
        <div class="tip orange" style="margin-bottom:10px">${A.icon('info')}<span>团购券与原平台订单同步展示，请前往原平台使用与核销；核销 / 退款状态自动同步，本平台不参与核销与售后。共 ${list.length} 张，待使用 ${pending} 张。</span></div>
        ${list.length ? list.map(o => `<div class="card voucher-item" onclick="App.go('order/${o.id}')">
          <div style="display:flex;gap:10px;align-items:center">
            <div class="oc-pic" style="background:${o.bg}">${o.emoji}</div>
            <div style="flex:1;min-width:0">
              <b style="font-size:12.5px;display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${A.esc(o.title)}</b>
              <span class="small muted">${A.esc(o.platform)} · 实付 ${A.money(o.price)} · ${o.status === '待使用' ? '待使用' : o.status}</span>
            </div>
            <span class="badge ${STATUS_STYLE[o.status] || ''}">${o.status}</span>
          </div>
          ${o.voucherCode ? `<div class="vc-inline"><span>核销码</span><b>${A.esc(o.voucherCode)}</b></div>` : ''}
          <div style="display:flex;gap:8px;margin-top:9px"><button class="btn sm ghost" style="flex:1" onclick="event.stopPropagation();App.go('order/${o.id}')">查看进度</button></div>
        </div>`).join('') : `${A.empty('store', '还没有团购券', '去「团购核销」频道看看火锅、奶茶、观影等团购券')}<button class="btn" onclick="App.go('scene/groupbuy')">去团购核销</button>`}
      </div>`
    };
  });

  /* ===== 金豆账户 ===== */
  A.registerPage('wallet', () => {
    const s = A.state;
    const pending = s.pendingBeans != null ? s.pendingBeans : s.orders.filter(o => o.status === '待结算' && o.beans > 0).reduce((a, o) => a + o.beans, 0);
    return {
      title: '我的金豆', back: true, tab: false,
      html: `
      <div class="page">
        <div class="wallet-hero">
          <div class="wh-label">可用金豆</div>
          <div class="wh-big">${s.beans}<small>金豆</small></div>
          <div class="wh-sub">≈ ${A.beanYuan(s.beans)} · 100 金豆 = ¥1.00</div>
          <div class="wh-actions">
            <button class="primary" onclick="App.go('exchange')">金豆换钱</button>
            <button onclick="App.go('withdraw')">去提现</button>
          </div>
        </div>
        <div class="wallet-stats">
          <div><b>${pending}</b><span>待结算金豆</span></div>
          <div><b>${A.money(s.cash)}</b><span>现金余额</span></div>
          <div><b>${s.stats.beansEarned}</b><span>累计获得</span></div>
        </div>
        <div class="sec-h"><h3><i></i>金豆明细</h3><a>共 ${s.beanTx.length} 条</a></div>
        <div class="card">
          ${s.beanTx.length ? s.beanTx.map(t => `
            <div class="tx-row">
              <div class="tx-ic" style="background:${t.beans >= 0 ? '#FFF5E2' : '#F1F3F7'};color:${t.beans >= 0 ? '#C07B0A' : '#7C8594'}">${A.icon(t.beans >= 0 ? 'coin' : 'exchange')}</div>
              <div class="tx-tx"><b>${A.esc(t.title)}</b><span>${A.time(t.time)}${t.sub ? ' · ' + A.esc(t.sub) : ''}</span></div>
              <div class="tx-amt ${t.beans >= 0 ? 'in' : 'out'}">${t.beans >= 0 ? '+' : ''}${t.beans}<span class="st">金豆</span></div>
            </div>`).join('') : `<div class="small muted" style="text-align:center;padding:18px 0">暂无金豆明细，原平台订单完成且渠道结算到账后入账</div>`}
        </div>
        <div class="comp-bar">${A.icon('shield')}<span>金豆是平台内部返利记账：原平台订单完成、过售后期且平台实际收到渠道结算款后才入账；入账后可兑换现金并申请提现。退款将按实际所得冲正，余额不足时形成负金豆。</span></div>
      </div>`
    };
  });

  /* ===== 金豆换钱 ===== */
  A.registerPage('exchange', () => {
    const s = A.state;
    return {
      title: '金豆换钱', back: true, tab: false,
      html: `
      <div class="page">
        <div class="wallet-hero">
          <div class="wh-label">可用金豆</div>
          <div class="wh-big">${s.beans}<small>金豆</small></div>
          <div class="wh-sub">100 金豆 = ¥1.00 · 最低 100 金豆起换</div>
        </div>
        <div class="card">
          <div class="form-item">
            <label>兑换金豆数量</label>
            <input class="input" id="exBeans" type="number" min="100" step="1" placeholder="输入金豆数量，最低 100" oninput="App.updateExchange()">
          </div>
          <div style="display:flex;gap:7px;margin-bottom:10px">
            ${[100, 500, 1000].map(n => `<button class="btn soft xs" onclick="App.fillExchange(${n})">${n}</button>`).join('')}
            <button class="btn soft xs" onclick="App.fillExchange(${s.beans})">全部</button>
          </div>
          <div class="kv-row"><span>预计到账现金</span><b class="orange" id="exOut">¥0.00</b></div>
          <div class="kv-row"><span>现金余额（当前）</span><b>${A.money(s.cash)}</b></div>
        </div>
        <button class="btn" onclick="App.doExchange()">确认兑换</button>
        <div class="tip" style="margin-top:10px">${A.icon('info')}<span>金豆换钱后转入现金可用余额，可申请提现；兑换后不可撤回，退款冲正时优先扣减金豆。</span></div>
      </div>`
    };
  });
  A.fillExchange = function (n) {
    const input = document.getElementById('exBeans');
    if (!input) return;
    input.value = Math.max(0, Math.floor(n));
    A.updateExchange();
  };
  A.updateExchange = function () {
    const input = document.getElementById('exBeans');
    const out = document.getElementById('exOut');
    if (!input || !out) return;
    const n = Math.max(0, Math.floor(Number(input.value) || 0));
    out.textContent = A.money(n / 100);
  };
  A.doExchange = async function () {
    const s = A.state;
    const input = document.getElementById('exBeans');
    const n = Math.floor(Number(input && input.value) || 0);
    if (n < 100) { A.toast('最低 100 金豆起换'); return; }
    if (n > s.beans) { A.toast('可用金豆不足'); return; }
    if (!window.CPS_API || !CPS_API.user) { A.toast('请先登录'); return; }
    try {
      const requestId = 'ex_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
      await CPS_API.exchangeBeans(n, requestId);
      await A.syncRemoteAccount();
      A.go('wallet');
      A.toast(`已兑换 ${A.money(n / 100)} 至现金余额`);
    } catch (e) { A.toast('兑换失败：' + ((e && e.message) || '请稍后重试')); }
  };

  /* ===== 提现 ===== */
  A.registerPage('withdraw', () => {
    const s = A.state;
    return {
      title: '提现', back: true, tab: false,
      html: `
      <div class="page">
        <div class="wd-hero">
          <div style="min-width:0;flex:1">
            <div class="wh-label">可提现现金余额</div>
            <div class="wh-big">${A.money(s.cash)}</div>
            <div class="wh-sub">处理中 ${A.money(s.frozen)} · 收款方式 微信零钱</div>
          </div>
          <button class="btn soft sm" onclick="App.go('exchange')">金豆换钱</button>
        </div>
        ${!s.realName ? `<div class="tip orange wp-guide">${A.icon('info')}<span>提现前需完成实名认证</span><button class="btn sm" onclick="App.go('realname')">去实名</button></div>` : ''}
        ${s.cash < 1 ? `<div class="tip orange wp-guide">${A.icon('info')}<span>现金余额不足 ¥1，需先将已入账金豆换钱${s.beans >= 100 ? `（可用 ${s.beans} 金豆）` : ''}</span><button class="btn sm" onclick="App.go('exchange')">去换钱</button></div>` : ''}
        <div class="card">
          <div class="form-item">
            <label>提现金额（元）</label>
            <input class="input" id="wdAmount" type="number" inputmode="decimal" min="1" step="0.01" placeholder="输入提现金额" oninput="App.updateWithdraw()">
          </div>
          <div style="display:flex;gap:7px;margin-bottom:10px">
            <button class="btn soft xs" onclick="App.fillWithdraw(10)">¥10</button>
            <button class="btn soft xs" onclick="App.fillWithdraw(50)">¥50</button>
            <button class="btn soft xs" onclick="App.fillWithdraw(100)">¥100</button>
            <button class="btn soft xs" onclick="App.fillWithdraw(${s.cash})">全部提现</button>
          </div>
          <div class="kv-row"><span>预扣税额（试算）</span><b id="wdTax">¥0.00</b></div>
          <div class="kv-row"><span>预计到账</span><b class="orange" id="wdOut">¥0.00</b></div>
        </div>
        <div class="check-row" onclick="this.querySelector('.check').classList.toggle('on')" style="margin:2px 0 10px">
          <span class="check on" id="wdTaxAgree">${A.icon('check')}</span>
          <span class="small">我已阅读并同意《税务授权》与提现规则，确认收款方式为微信零钱</span>
        </div>
        <button class="btn" onclick="App.doWithdraw()">提交提现申请</button>
        <div class="tip" style="margin-top:10px">${A.icon('info')}<span>仅可将已入账金豆兑换的现金余额申请提现（即平台收到渠道结算款后才产生可提现金额）；提现前需完成实名认证（开通推客非必需）；最低提现 1 元、单次上限 ¥5,000、每日最多 5 次；预扣税额按劳务报酬累计预扣法试算，以实际打款与申报为准；打款失败将解冻退回可用余额。</span></div>
        <div class="sec-h"><h3><i></i>提现记录</h3></div>
        <div class="card">
          ${s.withdraws.length ? s.withdraws.map(w => `
            <div class="tx-row">
              <div class="tx-ic" style="background:#EAF2FF;color:#2F7BFF">${A.icon('bank')}</div>
              <div class="tx-tx"><b>提现 ${A.money(w.amount)}</b><span>${A.time(w.time)} · ${w.status}${w.net != null ? ` · 实付 ${A.money(w.net)}（预扣税 ${A.money(w.tax || 0)}）` : ''}</span></div>
              <span class="badge ${w.status === '已到账' ? 'green' : w.status === '已驳回' ? 'red' : ''}">${w.status}</span>
            </div>`).join('') : `<div class="small muted" style="text-align:center;padding:16px 0">暂无提现记录</div>`}
        </div>
      </div>`
    };
  });
  A.fillWithdraw = function (n) {
    const input = document.getElementById('wdAmount');
    if (!input) return;
    input.value = Math.max(0, Math.round(Number(n) * 100) / 100);
    A.updateWithdraw();
  };
  A.updateWithdraw = function () {
    const input = document.getElementById('wdAmount');
    const out = document.getElementById('wdOut');
    const taxEl = document.getElementById('wdTax');
    if (!input || !out) return;
    const n = Math.max(0, Math.round((Number(input.value) || 0) * 100) / 100);
    const t = A.calcWithholding(n);
    if (taxEl) taxEl.textContent = A.money(t.tax);
    out.textContent = A.money(t.net);
  };
  A.doWithdraw = async function () {
    const s = A.state;
    if (!s.realName) { A.toast('请先完成实名认证'); A.go('realname'); return; }
    const input = document.getElementById('wdAmount');
    const amt = Math.round((Number(input && input.value) || 0) * 100) / 100;
    const agreeEl = document.getElementById('wdTaxAgree');
    if (!agreeEl || !agreeEl.classList.contains('on')) { A.toast('请先阅读并同意《税务授权》与提现规则'); return; }
    if (!Number.isFinite(amt) || amt < 1) { A.toast('最低提现 1 元'); return; }
    if (amt > 5000) { A.toast('单次提现上限 ¥5,000'); return; }
    if (amt > s.cash + 0.001) { A.toast('现金余额不足'); return; }
    if (!window.CPS_API || !CPS_API.user) { A.toast('请先登录'); return; }
    const t = A.calcWithholding(amt);
    try {
      const requestId = 'wd_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
      const res = await CPS_API.createWithdraw(amt, requestId);
      await A.syncRemoteAccount();
      A.render();
      const net = (res && res.netAmount != null) ? Number(res.netAmount) : t.net;
      A.toast(`提现申请已提交，预计到账 ${A.money(net)}（预扣税 ${A.money(t.tax)}）`);
    } catch (e) { A.toast('提现失败：' + ((e && e.message) || '请稍后重试')); }
  };

  /* ===== 实名认证 ===== */
  A.registerPage('realname', () => {
    const s = A.state;
    return {
      title: '实名认证', back: true, tab: false,
      html: `
      <div class="page">
        <div class="card" style="text-align:center;padding:20px 14px">
          <div class="order-status-ic" style="background:#F1EDFF;color:#7C5CFC">${A.icon('idcard')}</div>
          <b style="display:block;margin-top:6px">${s.realName ? '已完成实名认证' : '完成实名认证'}</b>
          <div class="small muted" style="margin-top:3px">${s.realName ? ('姓名：' + (s.realName_ || '已认证')) : '用于开通推客、提现收款与个税申报，信息加密存储'}</div>
        </div>
        ${s.realName ? `<div class="tip green">${A.icon('shield')}<span>实名信息已通过核验。如需修改请联系客服。</span></div>` : `
        <div class="card">
          <div class="form-item"><label>真实姓名</label><input class="input" id="rnName" placeholder="请输入真实姓名"></div>
          <div class="form-item"><label>身份证号</label><input class="input" id="rnId" placeholder="请输入 18 位身份证号" maxlength="18"></div>
          <div class="small muted">我们仅在身份核验、提现与税务申报时使用你的实名信息。</div>
        </div>
        <button class="btn" onclick="App.submitRealname()">提交认证</button>
        <div class="tip" style="margin-top:10px">${A.icon('shield')}<span>实名信息仅用于身份核验、提现收款与个税申报，平台加密存储并严格保密。</span></div>`}
      </div>`
    };
  });
  A.submitRealname = async function () {
    const s = A.state;
    const name = ((document.getElementById('rnName') || {}).value || '').trim();
    const id = ((document.getElementById('rnId') || {}).value || '').trim();
    if (name.length < 2) { A.toast('请输入真实姓名'); return; }
    if (!/^[1-9]\d{14}(\d{2}[\dXx])?$/.test(id)) { A.toast('请输入正确的 18 位身份证号'); return; }
    if (!window.CPS_API || !CPS_API.user) { A.toast('请先登录后实名认证'); return; }
    try {
      const res = await CPS_API.realname(name, id);
      s.realName = true;
      s.realName_ = (res && res.realNameMask) || name.slice(0, 1) + '**';
      A.save();
      A.toast('实名认证成功');
      if (s.pendingOpen) { s.pendingOpen = false; await A.openPromoter(); return; }
      A.back();
    } catch (e) { A.toast('实名认证失败：' + ((e && e.message) || '请稍后重试')); }
  };
})();
