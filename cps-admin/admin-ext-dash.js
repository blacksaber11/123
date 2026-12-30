/* 管理端 · 角色化工作台（可视化总览） */
(function () {
  'use strict';
  const Ext = window.AdminExt, V = window.Viz;
  const esc = s => String(s === null || s === undefined ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const money = n => '¥' + (Number(n) || 0).toFixed(2);
  const dt = ts => (window.fmtTime ? fmtTime(ts) : (ts ? new Date(Number(ts)).toLocaleString() : '—'));
  const pad = n => String(n).padStart(2, '0');

  const ROLE_META = {
    super_admin: { label: '超级管理员', tag: '全局经营视角', desc: '掌握全平台经营、用户增长、资金与风险全貌，按权限直达各业务模块', heroStats: ['gmv', 'todo', 'channels', 'promoters'], kpis: ['gmv', 'netC', 'orders', 'retention', 'withdraw', 'refund', 'promoters', 'pendingBeans'], primary: { label: '查看经营数据', page: 'rp-overview', mod: 'm02' } },
    ops: { label: '运营', tag: '增长与运营视角', desc: '关注用户增长、推客活跃、角色代理与渠道经营，快速处理运营待办', heroStats: ['gmv', 'promoters', 'todo', 'channels'], kpis: ['gmv', 'netC', 'orders', 'promoters', 'retention', 'withdraw', 'refund', 'pendingBeans'], primary: { label: '查看经营数据', page: 'rp-overview', mod: 'm02' } },
    finance: { label: '财务', tag: '资金与留存视角', desc: '聚焦平台留存、净佣金、提现审核与退款成本，所有资金动作可追溯', heroStats: ['retention', 'withdraw', 'netC', 'refund'], kpis: ['retention', 'withdraw', 'netC', 'gmv', 'pendingBeans', 'creditedBeans', 'refund', 'orders'], primary: { label: '处理提现审核', page: 'wd-review', mod: 'm08' } },
    service: { label: '客服', tag: '用户服务视角', desc: '关注用户与推客、工单处理、订单体验与提现进度', heroStats: ['tickets', 'orders', 'promoters', 'users'], kpis: ['tickets', 'orders', 'promoters', 'gmv', 'refund', 'netC', 'users', 'retention'], primary: { label: '处理用户工单', page: 'rk-tickets', mod: 'm09' } },
    risk: { label: '风控', tag: '风险合规视角', desc: '聚焦异常订单、退款、告警与风险处置，保障真实交易与资金安全', heroStats: ['exceptions', 'refund', 'alerts', 'tickets'], kpis: ['exceptions', 'refund', 'orders', 'promoters', 'gmv', 'tickets', 'netC', 'retention'], primary: { label: '查看订单与归因', page: 'or-list', mod: 'm07' } },
    auditor: { label: '只读审计', tag: '只读审计视角', desc: '只读查看经营、资金、风控与审计数据，所有页面不提供写操作', heroStats: ['gmv', 'netC', 'orders', 'todo'], kpis: ['gmv', 'netC', 'orders', 'retention', 'refund', 'promoters', 'withdraw', 'tickets'], primary: { label: '查看审计日志', page: 'sy-audit', mod: 'm10' } }
  };

  const D = { extraLoaded: false, extraLoading: false, region: null, apps: null, overview: null, range: 7, rangeLoading: false, cityMap: null, cityMapLoading: false };

  function currentRole() {
    const u = (window.AdminAPI && AdminAPI.user) || {};
    return ROLE_META[u.role] ? u.role : 'ops';
  }
  function ensureExtra() {
    if (D.extraLoaded || D.extraLoading) return;
    D.extraLoading = true;
    const jobs = [];
    if (Ext.can('regions:read')) jobs.push(AdminAPI.regionOverview().then(v => { D.region = v; }).catch(() => {}));
    if (Ext.can('applications:read')) jobs.push(AdminAPI.tierApplications({ limit: 100 }).then(v => { D.apps = (v && v.items) || []; }).catch(() => {}));
    if (Ext.can('users:read')) jobs.push(AdminAPI.userCityMap().then(v => { D.cityMap = v; }).catch(() => {}));
    Promise.all(jobs).then(() => {
      D.extraLoading = false; D.extraLoaded = true;
      if (activePage === 'dash-home') renderPage();
    });
  }
  window.DashRefreshCityMap = function () {
    if (D.cityMapLoading) return;
    D.cityMapLoading = true;
    AdminAPI.userCityMap().then(v => {
      D.cityMap = v; D.cityMapLoading = false;
      if (activePage === 'dash-home') renderPage();
    }).catch(e => { D.cityMapLoading = false; toast('地图数据加载失败：' + ((e && e.message) || e)); });
  };
  window.DashSetRange = function (days) {
    D.range = Number(days) || 7;
    if (D.range === 7) { D.overview = null; renderPage(); return; }
    D.rangeLoading = true;
    AdminAPI.reportsOverview(D.range).then(v => { D.overview = v; D.rangeLoading = false; if (activePage === 'dash-home') renderPage(); })
      .catch(e => { D.rangeLoading = false; toast('加载失败：' + ((e && e.message) || e)); });
  };

  function kpiCard(m, focus) {
    return `<div class="dkpi ${focus ? 'focus' : ''} tone-${m.tone || 'slate'}">
      <div class="dkpi-top"><span class="dkpi-ico">${esc(m.icon)}</span><span>${esc(m.label)}</span></div>
      <div class="dkpi-val">${esc(m.value)}${m.unit ? `<small>${esc(m.unit)}</small>` : ''}</div>
      <div class="dkpi-foot">${m.sub ? esc(m.sub) : ''}</div>
      ${m.spark && m.spark.length > 1 ? `<div class="dkpi-spark">${V.sparkline(m.spark, { color: m.color || '#e6492d' })}</div>` : ''}
    </div>`;
  }

  function renderDashboard() {
    const L = window.AdminLive;
    if (!L || !(L.isReady ? L.isReady('dash-home') : L.data.loaded)) {
      if (L && L.ensurePage && !(L.isLoading && L.isLoading('dash-home'))) setTimeout(() => L.ensurePage('dash-home'), 0);
      return H.head('工作台', '正在加载经营数据…') + `<div class="dash-kpis">${Array.from({ length: 4 }).map(() => `<div class="dkpi"><div class="dkpi-top"><span class="dkpi-ico tone-slate">·</span><span>加载中</span></div><div class="dkpi-val">—</div><div class="dkpi-foot">请稍候…</div></div>`).join('')}</div>` + H.card('', '<div class="notice blue">正在从服务端读取实时数据…</div>');
    }
    ensureExtra();
    const user = (window.AdminAPI && AdminAPI.user) || {};
    const role = currentRole();
    const meta = ROLE_META[role];
    const d = L.data.dashboard || {};
    const k = d.kpis || {}, todos = d.todos || {};
    const ov = D.overview || L.data.reportOverview || { series: [] };
    const series = ov.series || [];
    const channels = L.data.reportChannels || [];
    const promotersReport = L.data.reportPromoters || [];
    const orders = L.data.orders || [];
    const withdrawals = L.data.withdrawals || [];
    const tickets = L.data.tickets || [];
    const alerts = L.data.alerts || [];
    const chCfg = L.data.channels || [];
    const connected = chCfg.filter(c => c.status === 'connected').length;
    const healthOfChannel = d.channelHealth || [];
    // 角色申请待处理数来自登录后拉取的 summary（含团长 / 区域代理申请）
    todos.pendingRoleApplications = Number(todos.pendingRoleApplications) || Number((Ext.data.appSummary && Ext.data.appSummary.pendingAction) || (window.ADMIN_NOTICES && window.ADMIN_NOTICES['role-applications']) || 0);
    const todoTotal = Object.values(todos).reduce((s, v) => s + (Number(v) || 0), 0);
    // 更新顶部待办角标
    const chip = document.getElementById('todoChip');
    if (chip) { chip.textContent = todoTotal > 0 ? `待办 ${todoTotal} 笔` : '暂无待办'; chip.onclick = () => go(todoTotal > 0 ? 'wd-review' : 'dash-home', todoTotal > 0 ? 'm08' : 'm01'); }

    const defs = {
      gmv: { label: '今日 GMV', value: k.todayGmvYuan, icon: '¥', tone: 'red', color: '#e6492d', sub: `今日订单 ${k.todayOrders || 0} 单`, spark: series.map(x => Number(x.gmvYuan) || 0) },
      netC: { label: '今日预估净佣金 C', value: k.todayEstimatedCYuan, icon: 'C', tone: 'blue', color: '#3b7bff', sub: '渠道净佣金（分润基数）', spark: series.map(x => Number(x.netCYuan) || 0) },
      orders: { label: '今日订单', value: k.todayOrders || 0, unit: '单', icon: '单', tone: 'blue', color: '#3b7bff', sub: `累计订单 ${k.totalOrders || 0} 单`, spark: series.map(x => Number(x.orders) || 0) },
      retention: { label: '平台累计留存', value: k.platformRetentionYuan, icon: '留', tone: 'green', color: '#12a06a', sub: `日均留存 ${series.length ? money(series.reduce((s, x) => s + Number(x.netCYuan || 0), 0) / series.length * 0.2) : '¥0.00'}`, spark: series.map(x => Number(x.netCYuan) || 0) },
      withdraw: { label: '待审提现金额', value: k.pendingWithdrawYuan, icon: '提', tone: 'amber', color: '#f2a33a', sub: `待审 ${todos.pendingWithdrawals || 0} 笔 · 待打款 ${todos.approvedUnpaid || 0} 笔` },
      refund: { label: '退款率', value: `${((Number(k.refundRate) || 0) * 100).toFixed(2)}%`, icon: '退', tone: 'slate', color: '#8b97ab', sub: `全量订单 ${k.totalOrders || 0} 单` },
      promoters: { label: '活跃推客', value: k.activePromoters || 0, unit: '人', icon: '推', tone: 'purple', color: '#7c5cff', sub: `推客列表 ${L.data.promotersTotal || 0} 人` },
      pendingBeans: { label: '待结算金豆', value: k.pendingBeans || 0, unit: '豆', icon: '豆', tone: 'amber', color: '#f2a33a', sub: '售后期内待结算' },
      creditedBeans: { label: '已发金豆', value: k.creditedBeans || 0, unit: '豆', icon: '发', tone: 'green', color: '#12a06a', sub: '已入账金豆' },
      tickets: { label: '待处理工单', value: todos.openTickets || 0, unit: '单', icon: '工', tone: 'blue', color: '#3b7bff', sub: `待处理 / 处理中` },
      exceptions: { label: '异常订单', value: todos.exceptionOrders || 0, unit: '单', icon: '异', tone: 'red', color: '#e6492d', sub: `死信 ${todos.deadLetters || 0} · 对账差异 ${todos.reconDiff || 0}` },
      users: { label: '注册用户', value: L.data.usersTotal || 0, unit: '人', icon: '户', tone: 'cyan', color: '#16a3c7', sub: `已加载 ${(L.data.users || []).length} 人` },
      alerts: { label: '未闭环告警', value: todos.openAlerts || 0, unit: '条', icon: '警', tone: 'amber', color: '#f2a33a', sub: '风险与系统告警' }
    };

    const hour = new Date().getHours();
    const greet = hour < 6 ? '夜深了' : hour < 12 ? '早上好' : hour < 18 ? '下午好' : '晚上好';
    const today = `${new Date().getFullYear()} 年 ${pad(new Date().getMonth() + 1)} 月 ${pad(new Date().getDate())} 日`;
    const heroStatVal = key => {
      if (key === 'todo') return { v: todoTotal, l: '待处理待办', d: `待审提现 ${todos.pendingWithdrawals || 0} 笔` };
      if (key === 'channels') return { v: `${connected}/${chCfg.length}`, l: '渠道在线', d: `测通 ${chCfg.filter(c => c.lastTestOk).length} 个` };
      if (key === 'retention') return { v: V.moneyShort(k.platformRetentionYuan), l: '平台累计留存', d: `总订单 ${k.totalOrders || 0} 单` };
      if (key === 'withdraw') return { v: V.moneyShort(k.pendingWithdrawYuan), l: '待审提现', d: `待审 ${todos.pendingWithdrawals || 0} 笔` };
      if (key === 'exceptions') return { v: todos.exceptionOrders || 0, l: '异常订单', d: `未闭环告警 ${todos.openAlerts || 0}` };
      if (key === 'alerts') return { v: todos.openAlerts || 0, l: '未闭环告警', d: `未闭环 ${todos.openAlerts || 0} 条` };
      if (key === 'tickets') return { v: todos.openTickets || 0, l: '待处理工单', d: '客服处理队列' };
      if (key === 'promoters') return { v: k.activePromoters || 0, l: '活跃推客', d: `推客列表 ${L.data.promotersTotal || 0} 人` };
      if (key === 'orders') return { v: k.todayOrders || 0, l: '今日订单', d: `GMV ${k.todayGmvYuan || '¥0.00'}` };
      if (key === 'users') return { v: L.data.usersTotal || 0, l: '注册用户', d: `已加载 ${(L.data.users || []).length} 人` };
      if (key === 'netC') return { v: V.moneyShort(k.todayEstimatedCYuan), l: '今日净佣金 C', d: '分润基数' };
      if (key === 'refund') return { v: `${((Number(k.refundRate) || 0) * 100).toFixed(2)}%`, l: '退款率', d: `订单 ${k.totalOrders || 0} 单` };
      return { v: k.todayGmvYuan || '¥0.00', l: '今日 GMV', d: `订单 ${k.todayOrders || 0} 单` };
    };
    const heroStats = meta.heroStats.map(key => heroStatVal(key));
    const kpiList = meta.kpis.map((key, idx) => kpiCard(defs[key], idx === 0)).join('');

    const labels = series.map(x => String(x.date || '').slice(5));
    const gmvVals = series.map(x => Number(x.gmvYuan) || 0);
    const netVals = series.map(x => Number(x.netCYuan) || 0);
    const sumGmv = gmvVals.reduce((s, v) => s + v, 0);
    const sumNet = netVals.reduce((s, v) => s + v, 0);
    const trendChart = series.length
      ? `<div class="chart-flex"><div class="grow">${V.area({ labels, height: 224, format: V.moneyShort, tipFormat: money, series: [{ name: '有效 GMV', color: '#e6492d', values: gmvVals }, { name: '净佣金 C', color: '#3b7bff', values: netVals }] })}</div></div>`
      : '<div class="empty-mini">暂无趋势数据</div>';

    const chItems = channels.map((c, i) => ({ label: c.name || c.key || '未命名', value: Number(c.gmvYuan || (c.gmvCents || 0) / 100) || 0, color: V.palette[i % V.palette.length] })).filter(x => x.value > 0).sort((a, b) => b.value - a.value);
    const topCh = chItems.slice(0, 5);
    const restVal = chItems.slice(5).reduce((s, x) => s + x.value, 0);
    if (restVal > 0) topCh.push({ label: '其他渠道', value: restVal, color: '#8b97ab' });
    const chTotal = chItems.reduce((s, x) => s + x.value, 0);
    const donut = chTotal > 0
      ? `<div class="chart-flex">${V.donut({ items: topCh, centerValue: V.moneyShort(chTotal), centerLabel: '渠道 GMV', size: 158, thickness: 17 })}<div class="viz-legend-list">${topCh.map(x => `<span class="vl-item"><i style="background:${x.color}"></i><em>${esc(x.label)}</em><b>${esc(V.moneyShort(x.value))} · ${(x.value / chTotal * 100).toFixed(0)}%</b></span>`).join('')}</div></div>`
      : '<div class="empty-mini">暂无渠道数据</div>';

    const todoDefs = [
      ['pendingWithdrawals', '待审提现', '提', 'w:wd-review', 'm08', '待审核提现申请'],
      ['pendingRoleApplications', '角色申请待处理', '角', 'a:role-applications', 'm13', '团长 / 区域代理申请待审'],
      ['approvedUnpaid', '待打款提现', '款', '', 'm08', '已通过待打款'],
      ['exceptionOrders', '异常订单', '异', 'o:or-list', 'm07', '挂起 / 异常订单'],
      ['deadLetters', '死信任务', '死', 'o:or-recovery', 'm07', '渠道回调失败待重试'],
      ['reconDiff', '对账差异', '对', 'o:or-recovery', 'm07', '渠道账单差异待核'],
      ['openTickets', '待处理工单', '工', 'b:rk-tickets', 'm09', '待处理 / 处理中'],
      ['openAlerts', '未闭环告警', '警', 'b:sy-audit', 'm10', '风险与系统告警']
    ];
    const todoCards = todoDefs.map(([key, label, ic, page, mod, sub], i) => {
      const n = Number(todos[key]) || 0;
      const cls = ['', 'b', 'a', 'g'][i % 4];
      const canGo = page && page.includes(':') && (page.startsWith('w:') ? Ext.can('withdraw:read') : page.startsWith('o:') ? Ext.can('orders:read') : page.startsWith('a:') ? Ext.can('applications:read') : Ext.can('tickets:read'));
      const realPage = page && page.includes(':') ? page.split(':')[1] : '';
      return `<div class="todo ${n ? '' : 'empty'}" ${canGo ? `onclick="go('${realPage}','${mod}')"` : ''}><div class="ic ${cls}">${ic}</div><div style="min-width:0"><b>${label}</b><small>${sub}</small></div><div class="cnt">${n}</div></div>`;
    }).join('');

    const quickDefs = [
      ['数据分析', '析', 'rp-overview', 'm02', 'reports:read'],
      ['用户与推客', '户', 'us-list', 'm05', 'users:read'],
      ['城市用户地图', '图', 'us-map', 'm05', 'users:read'],
      ['订单管理', '单', 'or-list', 'm07', 'orders:read'],
      ['提现审核', '提', 'wd-review', 'm08', 'withdraw:read'],
      ['角色申请', '角', 'role-applications', 'm13', 'applications:read'],
      ['城市代理', '城', 'region-agents', 'm13', 'regions:read'],
      ['员工报备', '员', 'emp-reports', 'm14', 'employees:read'],
      ['合作伙伴账号', '账', 'acc-partners', 'm15', 'partners:read'],
      ['渠道配置', '渠', 'ch-list', 'm03', 'channels:read'],
      ['活动中心', '活', 'pr-activities', 'm04', 'catalog:read'],
      ['分润配置', '润', 'fi-config', 'm11', 'config:read'],
      ['用户工单', '工', 'rk-tickets', 'm09', 'tickets:read']
    ].filter(x => Ext.can(x[4])).slice(0, 8);
    const quickHtml = `<div class="quick-grid">${quickDefs.map(x => `<div class="quick" onclick="go('${x[2]}','${x[3]}')"><i>${x[1]}</i><span>${x[0]}</span></div>`).join('')}</div>`;

    const healthHtml = healthOfChannel.length
      ? `<div class="health">${healthOfChannel.slice(0, 6).map(c => `<div class="health-item"><span class="dot ${c.status === 'connected' ? 'g' : (c.lastTestOk ? 'b' : 'o')}"></span><div style="min-width:0"><b>${esc(c.name || c.key)}</b><small>${c.status === 'connected' ? '已接入' : '待配置 / 未接入'} · ${c.lastTestOk ? '测通正常' : '未测通'}</small></div><div class="r">${c.lastSyncAt ? '同步 ' + dt(c.lastSyncAt) : '未同步'}</div></div>`).join('')}</div>`
      : '<div class="empty-mini">暂无渠道健康数据</div>';

    const recentOrders = orders.slice(0, 6).map(o => {
      const st = { pending_review: ['待审核', 'warn'], credited: ['已入账', 'ok'], settled: ['已结算', 'ok'], suspended: ['异常', 'danger'], refunded: ['已退款', 'off'], reversed: ['已冲正', 'off'] }[o.status] || [o.statusLabel || o.status || '—', 'info'];
      return `<div class="feed-item">${V.avatar(o.productTitle || o.orderNo || '单', { size: 30 })}<div class="fi-main"><div class="fi-title">${esc(o.productTitle || o.orderNo || o.id)}</div><div class="fi-sub">${esc(o.orderNo || o.id)} · ${esc(o.channelKey || '')} · ${dt(o.createdAt)}</div></div><div class="fi-r">¥${esc(Number(o.payAmount || 0).toFixed(2))}<small>${esc(st[0])}</small></div></div>`;
    }).join('');

    const promoterRank = promotersReport.slice(0, 5).map((p, i) => {
      const total = (Number(p.buyerBeans) || 0) + (Number(p.shareBeans) || 0) + (Number(p.leaderBeans) || 0);
      return `<div class="rank-item"><span class="rk ${i < 3 ? 'top' : ''}">${i + 1}</span>${V.avatar(p.nickname || p.userId, { size: 30 })}<div class="rm"><div class="rn">${esc(p.nickname || p.userId)}</div><div class="rs">Lv${p.level || 1}${p.isLeader ? ' · 团长' : ''} · 自购 ${p.selfOrders || 0} / 分享 ${p.shareOrders || 0} 单</div></div><div class="rv">${total} 豆</div></div>`;
    }).join('');

    // 角色聚焦卡片
    let roleCard = '';
    if (role === 'finance') {
      const pending = withdrawals.filter(w => ['pending', 'approved', 'paying'].includes(w.status)).slice(0, 6);
      roleCard = H.card('资金待办 · 提现队列', pending.length
        ? `<div class="feed">${pending.map(w => `<div class="feed-item">${V.avatar(w.userId || '提', { size: 30 })}<div class="fi-main"><div class="fi-title">${esc(w.userId || '用户')}</div><div class="fi-sub">${esc(w.statusLabel || w.status)} · ${dt(w.createdAt)}${w.applyChannel === 'partner' ? ' · 合作伙伴' : ''}</div></div><div class="fi-r">¥${esc(w.amountYuan || '0.00')}<small>预计到账 ¥${esc(w.netYuan || '0.00')}</small></div></div>`).join('')}</div>`
        : '<div class="empty-mini">暂无待处理提现</div>', { right: `<button class="btn sm" onclick="go('wd-review','m08')">进入提现审核</button>`, plain: false });
    } else if (role === 'service') {
      const open = tickets.filter(t => ['open', 'processing'].includes(t.status)).slice(0, 6);
      roleCard = H.card('服务待办 · 用户工单', open.length
        ? `<div class="feed">${open.map(t => `<div class="feed-item">${V.avatar(t.title || '工', { size: 30 })}<div class="fi-main"><div class="fi-title">${esc(t.title || '用户工单')}</div><div class="fi-sub">${esc(t.type || '')} · ${dt(t.createdAt)}</div></div><div class="fi-r">${esc(t.status === 'processing' ? '处理中' : '待处理')}<small>${esc(t.userId || '')}</small></div></div>`).join('')}</div>`
        : '<div class="empty-mini">暂无待处理工单</div>', { right: `<button class="btn sm" onclick="go('rk-tickets','m09')">进入工单管理</button>` });
    } else if (role === 'risk') {
      const list = alerts.slice(0, 6);
      roleCard = H.card('风险与告警', list.length
        ? `<div class="feed">${list.map(a => `<div class="feed-item"><span class="dot ${a.level === 'high' || a.level === 'critical' ? 'r' : 'o'}"></span><div class="fi-main"><div class="fi-title">${esc(a.title || a.type || '告警')}</div><div class="fi-sub">${esc(a.detail || '')} · ${dt(a.createdAt)}</div></div><div class="fi-r">${esc(a.level || '')}</div></div>`).join('')}</div>`
        : '<div class="empty-mini">暂无未闭环告警</div>', { right: `<button class="btn sm" onclick="go('sy-audit','m10')">查看运行日志</button>` });
    } else if (role === 'auditor') {
      const logs = (L.data.auditLogs || []).slice(0, 6);
      roleCard = H.card('最近审计日志', logs.length
        ? `<div class="feed">${logs.map(a => `<div class="feed-item"><div class="fi-main"><div class="fi-title">${esc(a.action || a.type || '操作')}</div><div class="fi-sub">${esc((a.actor && (a.actor.name || a.actor.id)) || a.actorId || '系统')} · ${esc(a.target || '')} · ${dt(a.createdAt)}</div></div></div>`).join('')}</div>`
        : '<div class="empty-mini">暂无审计日志</div>', { right: `<button class="btn sm" onclick="go('sy-audit','m10')">全部日志</button>` });
    } else if (D.region && (D.region.items || []).length) {
      const items = D.region.items.slice(0, 5);
      roleCard = H.card('城市代理年度 KPI', `<div class="viz-hbars">${items.map(r => {
        const kp = r.kpi || {};
        const pct = Math.min(100, (Number(kp.progressBps) || 0) / 100);
        return `<div class="vb-row"><div class="vb-top"><span class="vb-label">${esc(r.cityName)} · ${esc(r.userNickname || '')}</span><span class="vb-val">${pct.toFixed(1)}% · ${kp.qualified ? '达标' : '未达标'}</span></div><div class="vb-track"><i style="width:${Math.max(2, pct)}%;background:${kp.qualified ? '#12a06a' : '#f2a33a'}"></i></div><div class="fi-sub" style="margin-top:2px">净佣金 C ¥${esc(kp.annualNetCYuan || '0.00')} / ¥${esc(kp.targetNetCYuan || '0.00')} · 续费报价 ¥${esc(kp.quoteYuan || '0.00')}</div></div>`;
      }).join('')}</div>`, { right: `<button class="btn sm" onclick="go('region-overview','m13')">区域经营总览</button>` });
    } else {
      const ld = L.data.leaders || [];
      const teamCount = (L.data.leaderSummary && Number(L.data.leaderSummary.teams)) || ld.filter(l => l.teamId && l.teamStatus === 'active').length;
      const pendingApps = (D.apps || []).filter(a => ['pending_review', 'pending_pay', 'pending_activate'].includes(a.status)).length;
      roleCard = H.card('角色与代理动态', `<div class="dash-kpis" style="margin-bottom:0;grid-template-columns:repeat(3,minmax(0,1fr))">
        <div class="dkpi tone-purple"><div class="dkpi-top"><span class="dkpi-ico">团</span><span>团长</span></div><div class="dkpi-val">${ld.length}<small>人</small></div><div class="dkpi-foot">在营团队 ${teamCount} 个</div></div>
        <div class="dkpi tone-amber"><div class="dkpi-top"><span class="dkpi-ico">申</span><span>待处理申请</span></div><div class="dkpi-val">${pendingApps}<small>笔</small></div><div class="dkpi-foot">角色开通申请</div></div>
        <div class="dkpi tone-cyan"><div class="dkpi-top"><span class="dkpi-ico">邀</span><span>邀请关系</span></div><div class="dkpi-val">${(L.data.invites || []).length}<small>条</small></div><div class="dkpi-foot">最近 300 条</div></div>
      </div>`, { right: `<button class="btn sm" onclick="go('role-applications','m13')">角色申请审核</button>` });
    }

    // 城市用户热力地图直接嵌入工作台
    const cm = D.cityMap;
    let cityMapCard = '';
    if (Ext.can('users:read')) {
      if (!cm) {
        if (!D.cityMapLoading) {
          D.cityMapLoading = true;
          AdminAPI.userCityMap().then(v => { D.cityMap = v; D.cityMapLoading = false; if (activePage === 'dash-home') renderPage(); })
            .catch(() => { D.cityMapLoading = false; });
        }
        cityMapCard = `<section class="card um-dash-card"><div class="chart-head"><div><h3>全国城市用户热力地图</h3><div class="sub">按市级聚合用户数 · 颜色越深 / 光晕越大表示人数越密集</div></div></div><div class="card-b"><div class="notice blue" style="margin:0">正在加载各城市用户分布数据…</div></div></section>`;
      } else {
        const located = (cm.cities || []).filter(c => c.located);
        const topCities = located.slice().sort((a, b) => (Number(b.count) || 0) - (Number(a.count) || 0)).slice(0, 6);
        const svg = window.AdminCityHeat ? window.AdminCityHeat.renderSvg(cm, 'count', { compact: true }) : '<div class="empty-mini">地图组件加载中…</div>';
        const topHtml = topCities.map((c, i) => `<div class="um-top-row" style="cursor:default"><span class="um-rank ${i < 3 ? 'top' : ''}">${i + 1}</span><span class="um-top-main"><span class="um-top-name">${esc(c.city)}<small>${esc(c.province || '')}</small></span><span class="um-top-track"><i style="width:${Math.max(4, Math.round((Number(c.count) || 0) / Math.max(1, Number(cm.maxCityUsers) || 1) * 100))}%;background:#ff6b35"></i></span></span><span class="um-top-val">${c.count || 0}<small>人</small></span></div>`).join('');
        cityMapCard = `<section class="card um-dash-card">
          <div class="chart-head"><div><h3>全国城市用户热力地图</h3><div class="sub">实时按市级聚合 · 每 20 秒可在完整地图页自动刷新</div></div>
            <div class="right" style="display:flex;gap:6px;align-items:center"><span class="um-live"><i class="um-live-dot"></i>更新于 ${dt(cm.generatedAt)}</span><button class="btn sm" onclick="DashRefreshCityMap()">刷新</button><button class="btn sm" onclick="go('us-map','m05')">查看完整地图</button></div></div>
          <div class="card-b" style="padding-top:8px">
            <div class="um-dash-kpis">
              <span><em>覆盖城市</em><b>${Number(cm.cityCount) || located.length}</b> 个</span>
              <span><em>已定位用户</em><b>${cm.locatedUsers || 0}</b> 人</span>
              <span><em>今日新增</em><b>${cm.todayNewUsers || 0}</b> 人</span>
              <span><em>近7日活跃</em><b>${cm.active7dUsers || 0}</b> 人</span>
              <span><em>未定位</em><b>${cm.unlocatedUsers || 0}</b> 人</span>
            </div>
            <div class="um-dash-wrap">
              <div class="um-dash-map">${svg}</div>
              <div class="um-dash-side"><div class="um-top-title">用户最多城市 TOP 6</div><div class="um-top-list" style="max-height:300px">${topHtml || '<div class="empty-mini">暂无城市定位数据</div>'}</div></div>
            </div>
          </div>
        </section>`;
      }
    }

    return `<div class="hero">
      <div class="hero-main">
        <div>
          <div class="hero-eyebrow">${esc(meta.tag)} · ${esc(today)}</div>
          <h1>${greet}，${esc(user.name || '运营同学')}</h1>
          <p>${esc(meta.desc)}</p>
          <div style="display:flex;gap:8px;margin-top:11px;flex-wrap:wrap"><span class="hero-badge"><span class="dot g" style="background:#34d399"></span>数据更新于 ${dt(d.generatedAt)}</span><span class="hero-badge">${esc(meta.label)}</span><span class="hero-badge">${connected}/${chCfg.length} 渠道在线</span></div>
        </div>
        <div class="hero-actions">
          <button class="hero-btn" onclick="AdminLive.refresh()">刷新数据</button>
          <button class="hero-btn" onclick="go('rp-realtime','m02')">实时佣金</button>
          <button class="hero-btn solid" onclick="go('${meta.primary.page}','${meta.primary.mod}')">${esc(meta.primary.label)}</button>
        </div>
      </div>
      <div class="hero-stats">${heroStats.map(s => `<div class="hero-stat"><div class="hk">${esc(s.l)}</div><div class="hv">${esc(s.v)}</div><div class="hd">${esc(s.d)}</div></div>`).join('')}</div>
    </div>` +
      `<div class="dash-kpis">${kpiList}</div>` +
      cityMapCard +
      `<div class="dash-grid-2">
        <section class="card">
          <div class="chart-head"><div><h3>经营趋势</h3><div class="sub">近 ${ov.days || 7} 天 · 有效 GMV 与净佣金 C（元）</div></div><div class="right"><div class="seg">${[7, 14, 30].map(dv => `<button class="${Number(D.range) === dv ? 'active' : ''}" onclick="DashSetRange(${dv})">近${dv}天</button>`).join('')}</div></div></div>
          <div class="chart-body">
            <div class="chart-legend"><span><i style="background:#e6492d"></i>有效 GMV 合计 <b>${V.moneyShort(sumGmv)}</b></span><span><i style="background:#3b7bff"></i>净佣金 C 合计 <b>${V.moneyShort(sumNet)}</b></span><span><i style="background:#12a06a"></i>订单 <b>${series.reduce((s, x) => s + (Number(x.orders) || 0), 0)} 单</b></span></div>
            ${D.rangeLoading ? '<div class="empty-mini">加载中…</div>' : trendChart}
          </div>
        </section>
        <section class="card">
          <div class="chart-head"><div><h3>渠道构成</h3><div class="sub">按渠道 GMV 占比</div></div><div class="right"><button class="btn sm" onclick="go('rp-overview','m02')">详情</button></div></div>
          <div class="chart-body">${donut}</div>
        </section>
      </div>` +
      `<div class="dash-grid-2">
        <section class="card">
          <div class="chart-head"><div><h3>待办中心</h3><div class="sub">共 ${todoTotal} 项待处理 · 点击卡片直达</div></div></div>
          <div class="card-b" style="padding-top:8px">${todoCards}<div style="height:14px"></div><div class="divider" style="margin:6px 0 12px"></div><div class="small muted" style="margin-bottom:8px">快捷入口</div>${quickHtml}</div>
        </section>
        <section class="card">
          <div class="chart-head"><div><h3>渠道健康</h3><div class="sub">接入状态与最近同步</div></div><div class="right"><button class="btn sm" onclick="go('ch-list','m03')">渠道管理</button></div></div>
          <div class="card-b" style="padding-top:8px">${healthHtml}</div>
        </section>
      </div>` +
      `<div class="dash-grid-2">
        <section class="card">
          <div class="chart-head"><div><h3>最新订单</h3><div class="sub">最近 ${Math.min(6, orders.length)} 笔</div></div><div class="right"><button class="btn sm" onclick="go('or-list','m07')">全部订单</button></div></div>
          <div class="card-b" style="padding-top:6px">${recentOrders || '<div class="empty-mini">暂无订单</div>'}</div>
        </section>
        <section class="card">
          <div class="chart-head"><div><h3>推客收益排行</h3><div class="sub">按累计金豆 TOP 5</div></div><div class="right"><button class="btn sm" onclick="go('us-list','m05')">用户与推客</button></div></div>
          <div class="card-b" style="padding-top:12px">${promoterRank ? `<div class="rank-list">${promoterRank}</div>` : '<div class="empty-mini">暂无推客收益数据</div>'}</div>
        </section>
      </div>` +
      `<div style="margin-bottom:4px">${roleCard}</div>`;
  }

  RENDER['dash-home'] = renderDashboard;
})();
