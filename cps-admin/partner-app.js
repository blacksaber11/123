/* 区域代理工作台（仅 region_agent 使用） */
(function () {
  'use strict';
  const API = window.PartnerAPI, V = window.Viz;
  const esc = s => String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const money = cents => (Number(cents || 0) / 100).toFixed(2);
  const yuan = n => '¥' + (Number(n) || 0).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const dText = ts => { if (!ts) return '—'; const d = new Date(Number(ts)); const p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; };
  const dayText = ts => { if (!ts) return '—'; const d = new Date(Number(ts)); const p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; };
  const bd = (t, c) => `<span class="badge ${c || 'off'}">${esc(t)}</span>`;
  function toast(msg) {
    const el = document.createElement('div');
    el.textContent = msg;
    el.style.cssText = 'position:fixed;left:50%;top:18px;transform:translateX(-50%);background:#172033;color:#fff;padding:9px 16px;border-radius:8px;font-size:12px;z-index:199;box-shadow:0 8px 24px rgba(0,0,0,.2)';
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 2600);
  }
  const STATUS_BADGE = { active: 'ok', pending_claim: 'warn', unbound: 'off', pending: 'warn', approved: 'ok', rejected: 'danger', disabled: 'danger', expired: 'off' };
  const TABS = [
    ['overview', '工作台总览', '总'], ['employees', '员工管理', '员'], ['orders', '员工订单', '单'],
    ['city', '城市经营', '城'], ['recon', '对账管理', '对'], ['withdraw', '提现', '提'], ['password', '修改密码', '密']
  ];
  const THIS_YEAR = new Date().getFullYear();
  const THIS_MONTH = new Date().getMonth() + 1;
  const S = { tab: 'overview', overview: null, employees: null, reports: null, orders: null, city: null, recon: null, rules: null, withdraws: null, preview: null, orderKw: '', agentId: '', reconYear: THIS_YEAR, reconMonth: THIS_MONTH };
  const $ = id => document.getElementById(id);

  /* ===== 移动端抽屉菜单 ===== */
  function isMobileNav() { return !!(window.matchMedia && window.matchMedia('(max-width: 900px)').matches); }
  window.POpenSide = function () { document.body.classList.add('side-open'); };
  window.PCloseSide = function () { document.body.classList.remove('side-open'); };
  window.PToggleSide = function () { if (isMobileNav()) document.body.classList.toggle('side-open'); };
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') window.PCloseSide(); });
  window.addEventListener('resize', function () { if (!isMobileNav()) window.PCloseSide(); });

  function showLogin() {
    document.documentElement.classList.add('no-auth');
    $('pLogin').style.display = 'flex';
    const m = $('pForcePwd'); if (m) m.remove();
  }
  function showApp() {
    document.documentElement.classList.remove('no-auth');
    $('pLogin').style.display = 'none';
    try { sessionStorage.setItem('cps_partner_has_session', '1'); } catch (e) {}
    renderTabs();
    if (API.user && API.user.mustChangePassword) {
      $('pContent').innerHTML = '<div class="notice orange">首次登录请先修改初始密码后再使用工作台功能。</div>';
      showForcePwd();
      return;
    }
    refresh();
  }
  function renderTabs() {
    const tab = S.tab;
    $('pTabs').innerHTML = TABS.map(([k, label, ic]) => `<div class="mod-group single"><button class="mod-btn ${tab === k ? 'current' : ''}" onclick="PSetTab('${k}')"><span class="ico">${ic}</span><span>${esc(label)}</span></button></div>`).join('');
    const u = API.user || {}, ov = S.overview || {}, org = ov.org || {};
    const roleLabel = u.partnerRoleLabel || '区域代理';
    $('pWho').textContent = `${u.username || ''} · ${roleLabel}`;
    $('pCrumb').innerHTML = `区域代理工作台 / <b>${esc((TABS.find(t => t[0] === tab) || [])[1] || '')}</b>`;
    if (ov.org || S.overview) {
      const exp = org.expireAt ? Math.ceil((Number(org.expireAt) - Date.now()) / 86400000) : null;
      const cityNames = Array.isArray(org.cityNames) && org.cityNames.length ? org.cityNames : (org.cityName ? [org.cityName] : []);
      const cityLine = cityNames.length > 1 ? `${cityNames.slice(0, 3).join('、')}${cityNames.length > 3 ? ` 等 ${cityNames.length} 城` : ''}` : (org.cityName || '');
      $('pOrgCard').innerHTML = `<div class="po-name">${esc(org.name || '区域代理组织')}</div><div class="po-role">${esc(cityLine)} · ${esc(roleLabel)}${cityNames.length > 1 ? ` · 共 ${cityNames.length} 城` : ''}</div><div class="po-exp"><span class="dot ${exp != null && exp <= 30 ? 'o' : 'g'}"></span>${org.expireAt ? `授权到期 ${dayText(org.expireAt)}${exp != null ? `（${exp >= 0 ? '剩 ' + exp + ' 天' : '已过期'}）` : ''}` : '授权有效期 —'}</div>`;
    }
  }
  function citySwitcher() {
    const ov = S.overview || {}, org = ov.org || {};
    const cities = Array.isArray(org.cities) ? org.cities : [];
    if (cities.length <= 1) return '';
    const sel = S.agentId || (S.city && S.city.agent && S.city.agent.id) || org.selectedAgentId || org.id || '';
    return `<div class="p-citybar"><span class="pcb-label">切换代理城市</span><div class="pcb-list">${cities.map(c => `<button class="pcb-item ${c.id === sel ? 'on' : ''}" onclick="PSwitchCity('${esc(c.id)}')"><b>${esc(c.cityName || '')}</b><small>${esc(c.cityLevelLabel || '')} · 至 ${esc(c.expireText || '—')}</small></button>`).join('')}</div></div>`;
  }
  window.PSwitchCity = function (id) {
    if (!id || id === S.agentId) return;
    S.agentId = id;
    S.preview = null;
    refresh();
  };
  function showForcePwd() {
    if ($('pForcePwd')) return;
    const mask = document.createElement('div');
    mask.id = 'pForcePwd'; mask.className = 'p-mask';
    mask.innerHTML = `<div class="box">
      <h3 style="margin:0 0 6px;font-size:16px">首次登录请修改密码</h3>
      <p class="p-muted" style="margin:0 0 12px">为保障账号安全，需先修改初始密码后才能继续使用。</p>
      <div class="field" style="margin-bottom:10px"><label>原密码</label><input class="input" id="pf_old" type="password" autocomplete="current-password"></div>
      <div class="field" style="margin-bottom:10px"><label>新密码（8 位以上，含字母和数字）</label><input class="input" id="pf_new" type="password" autocomplete="new-password"></div>
      <div class="field" style="margin-bottom:10px"><label>确认新密码</label><input class="input" id="pf_new2" type="password" autocomplete="new-password"></div>
      <div id="pf_err" style="color:#c0392b;font-size:12px;min-height:18px;margin-bottom:8px"></div>
      <button class="btn primary" style="width:100%;justify-content:center" onclick="PForcePwd(this)">确认修改</button>
      <button class="btn ghost" style="width:100%;justify-content:center;margin-top:8px" onclick="PLogout()">退出登录</button>
    </div>`;
    document.body.appendChild(mask);
  }
  window.PForcePwd = function (btn) {
    const oldPassword = ($('pf_old') || {}).value || '', newPassword = ($('pf_new') || {}).value || '', newPassword2 = ($('pf_new2') || {}).value || '';
    const fail = m => { const el = $('pf_err'); if (el) el.textContent = m; };
    if (!oldPassword) return fail('请输入原密码');
    if (newPassword.length < 8) return fail('新密码至少 8 位');
    if (newPassword !== newPassword2) return fail('两次输入的新密码不一致');
    if (btn) { btn.disabled = true; btn.textContent = '提交中…'; }
    API.changePassword({ oldPassword, newPassword }).then(() => {
      API.user.mustChangePassword = false;
      const m = $('pForcePwd'); if (m) m.remove();
      toast('密码修改成功');
      renderTabs(); refresh();
    }).catch(e => { fail((e && e.message) || '修改失败'); if (btn) { btn.disabled = false; btn.textContent = '确认修改'; } });
  };
  window.PLogout = function () {
    API.logout().then(() => {
      try { sessionStorage.removeItem('cps_partner_has_session'); } catch (e) {}
      S.overview = null; S.employees = null; S.orders = null; S.city = null; S.withdraws = null;
      showLogin();
    });
  };
  window.PSetTab = function (tab) { window.PCloseSide(); S.tab = tab; S.preview = null; renderTabs(); refresh(); };

  function reconQuery(extra) {
    return Object.assign({ year: S.reconYear, month: S.reconMonth }, S.agentId ? { agentId: S.agentId } : {}, extra || {});
  }
  function loadTab() {
    const t = S.tab;
    const q = S.agentId ? { agentId: S.agentId } : {};
    if (t === 'overview') return Promise.all([API.overview(q), API.employees({ limit: 200 }), API.orders({ limit: 200 }), API.employeeReports().catch(() => ({ items: [] })), API.city(q).catch(() => null), API.reconciliation(reconQuery()).catch(() => null)]).then(([ov, em, od, rp, ct, rc]) => { S.overview = ov; S.employees = em; S.orders = od; S.reports = rp; S.city = ct; S.recon = rc; });
    if (t === 'employees') return Promise.all([API.employees({ limit: 200 }), API.employeeReports(), API.overview(q).catch(() => null)]).then(([a, b, ov]) => { S.employees = a; S.reports = b; if (ov) S.overview = ov; });
    if (t === 'orders') return Promise.all([API.orders({ limit: 200 }), API.overview(q).catch(() => null)]).then(([a, ov]) => { S.orders = a; if (ov) S.overview = ov; });
    if (t === 'city') return Promise.all([API.city(q), API.overview(q).catch(() => null)]).then(([a, ov]) => { S.city = a; if (ov) S.overview = ov; });
    if (t === 'recon') return Promise.all([API.reconciliation(reconQuery()), API.overview(q).catch(() => null)]).then(([rc, ov]) => { S.recon = rc; if (ov) S.overview = ov; });
    if (t === 'withdraw') return Promise.all([API.withdrawRules(), API.overview(q), API.withdraws()]).then(([r, ov, wd]) => { S.rules = r; S.overview = ov; S.withdraws = wd; });
    return Promise.resolve();
  }
  function refresh() {
    if (S.tab === 'password') { renderPassword(); return; }
    $('pContent').innerHTML = '<div class="notice blue">数据加载中…</div>';
    loadTab().then(() => { renderTabs(); render(); }).catch(e => {
      if (e && e.status === 401) { showLogin(); return; }
      $('pContent').innerHTML = `<div class="notice red">加载失败：${esc((e && e.message) || e)}</div>`;
    });
  }
  function render() {
    let fn = null;
    if (S.tab === 'overview') fn = renderOverview;
    else if (S.tab === 'employees') fn = renderEmployees;
    else if (S.tab === 'orders') fn = renderOrders;
    else if (S.tab === 'city') fn = renderCity;
    else if (S.tab === 'recon') fn = renderRecon;
    else if (S.tab === 'withdraw') fn = renderWithdraw;
    if (!fn) return;
    fn();
    const bar = citySwitcher();
    if (bar) $('pContent').insertAdjacentHTML('afterbegin', bar);
  }
  function kpi(label, value, unit, sub, icon, tone, spark, color) {
    return `<div class="dkpi tone-${tone}"><div class="dkpi-top"><span class="dkpi-ico">${esc(icon)}</span><span>${esc(label)}</span></div><div class="dkpi-val">${esc(value)}${unit ? `<small>${esc(unit)}</small>` : ''}</div><div class="dkpi-foot">${esc(sub || '')}</div>${spark && spark.length > 1 ? `<div class="dkpi-spark">${V.sparkline(spark, { color })}</div>` : ''}</div>`;
  }
  function table(headers, rows) {
    return `<div class="table-wrap"><table class="tbl"><thead><tr>${headers.map(h => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.length ? rows.join('') : `<tr><td colspan="${headers.length}" style="text-align:center;color:#8a96aa">暂无数据</td></tr>`}</tbody></table></div>`;
  }
  function trendFromOrders(orders, days) {
    const map = {};
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(Date.now() - i * 86400000); const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      map[key] = { label: key.slice(5), count: 0, contribution: 0, gmv: 0 };
    }
    (orders || []).forEach(o => {
      const d = new Date(Number(o.createdAt) || 0); if (isNaN(d.getTime())) return;
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      if (!map[key]) return;
      map[key].count += 1;
      map[key].contribution += Number(o.contributionYuan || (Number(o.contributionCents || 0) / 100)) || 0;
      map[key].gmv += Number(o.payAmountYuan || (Number(o.payAmountCents || 0) / 100)) || 0;
    });
    return Object.values(map);
  }

  function renderOverview() {
    const ov = S.overview || {}, org = ov.org || {}, emp = ov.employees || {}, assets = ov.assets || {}, role = ov.role || {};
    const employees = (S.employees && S.employees.items) || [];
    const orders = (S.orders && S.orders.items) || [];
    const trend = trendFromOrders(orders, 14);
    const contribSpark = trend.map(x => x.contribution);
    const hour = new Date().getHours();
    const greet = hour < 6 ? '夜深了' : hour < 12 ? '早上好' : hour < 18 ? '下午好' : '晚上好';
    const cur = role.currentRoleLabel || org.typeLabel || '区域代理';
    const exp = org.expireAt ? Math.ceil((Number(org.expireAt) - Date.now()) / 86400000) : null;
    const trendChart = V.area({ labels: trend.map(x => x.label), height: 200, format: v => '¥' + Number(v).toFixed(0), tipFormat: yuan, series: [{ name: '贡献佣金', color: '#e6492d', values: trend.map(x => x.contribution) }] });
    const empStatus = [
      { label: '已绑定', value: employees.filter(e => e.status === 'active').length, color: '#12a06a' },
      { label: '待认领', value: employees.filter(e => e.status === 'pending_claim').length, color: '#f2a33a' },
      { label: '已解绑', value: employees.filter(e => e.status === 'unbound').length, color: '#8b97ab' }
    ];
    const topEmp = employees.slice().sort((a, b) => (Number(b.contributionCents) || 0) - (Number(a.contributionCents) || 0)).slice(0, 6).map((e, i) => ({ label: `${e.nickname || e.name || '员工'} · ${e.phoneMask || ''}`, value: Number(e.contributionCents || 0) / 100, display: '¥' + (Number(e.contributionCents || 0) / 100).toFixed(2), color: V.palette[i % V.palette.length] }));
    const recent = orders.slice(0, 6).map(o => `<div class="feed-item">${V.avatar(o.productTitle || o.orderNo || '单', { size: 30 })}<div class="fi-main"><div class="fi-title">${esc(o.productTitle || o.orderNo || o.id)}</div><div class="fi-sub">${esc(o.orderNo || o.id)} · ${dText(o.createdAt)}</div></div><div class="fi-r">${yuan(o.contributionYuan || 0)}<small>贡献佣金</small></div></div>`).join('');
    const cityKpi = S.city && S.city.kpi ? S.city.kpi : null;
    const cityPct = cityKpi ? Math.min(100, Number(cityKpi.orderProgressBps || 0) / 100) : 0;
    const recon = S.recon || null;
    const reconMonth = recon && recon.selected ? recon.selected : null;
    const reconYear = recon && recon.totals ? recon.totals : null;
    const benefitsArr = Array.isArray(role.benefits) ? role.benefits : (role.benefits ? (role.benefits[role.currentRole] || role.benefits.region_agent || Object.values(role.benefits)[0] || []) : []);
    const rulesArr = Array.isArray(role.rules) ? role.rules : (role.rules && role.rules.note ? [role.rules.note] : []);
    $('pContent').innerHTML = `<div class="hero">
        <div class="hero-main">
          <div>
            <div class="hero-eyebrow">区域代理工作台 · ${dayText(Date.now())}</div>
            <h1>${greet}，${esc((API.user || {}).name || '区域代理伙伴')}</h1>
            <p>${esc(org.name || '')}${org.cityName ? ` · 服务城市 ${esc((org.cityNames && org.cityNames.length > 1 ? org.cityNames.join('、') : org.cityName))}` : ''} · ${(org.cityCount || 1) > 1 ? `一个账号统一管理 ${org.cityCount} 个城市` : '仅展示本区域代理组织数据'}，普通返利/分享等金豆与提现同小程序共用余额与记录，区域代理津贴单独对账结算</p>
            <div style="display:flex;gap:8px;margin-top:11px;flex-wrap:wrap"><span class="hero-badge"><span class="dot g" style="background:#34d399"></span>${esc(cur)}</span>${org.expireAt ? `<span class="hero-badge">授权到期 ${dayText(org.expireAt)}${exp != null ? `（${exp >= 0 ? '剩 ' + exp + ' 天' : '已过期'}）` : ''}</span>` : ''}<span class="hero-badge">员工 ${emp.total || 0} 人</span><span class="hero-badge">名下团队 ${(ov.teams && ov.teams.count) || 0} 个 · 团员 ${(ov.teams && ov.teams.members) || 0} 人</span></div>
          </div>
          <div class="hero-actions">
            <button class="hero-btn" onclick="PSetTab('employees')">上传员工</button>
            <button class="hero-btn" onclick="PSetTab('recon')">对账管理</button>
            <button class="hero-btn" onclick="PSetTab('city')">城市经营</button>
            <button class="hero-btn solid" onclick="PSetTab('withdraw')">申请提现</button>
          </div>
        </div>
        <div class="hero-stats">
          <div class="hero-stat"><div class="hk">员工总数</div><div class="hv">${emp.total || 0}</div><div class="hd">已绑定 ${emp.active || 0} · 待认领 ${emp.pendingClaim || 0}</div></div>
          <div class="hero-stat"><div class="hk">员工销售订单</div><div class="hv">${emp.consumptionOrders || 0}</div><div class="hd">拓展订单 ${emp.expandOrders || 0} 单</div></div>
          <div class="hero-stat"><div class="hk">区域代理津贴（本年）</div><div class="hv">${yuan(reconYear ? reconYear.regionalAwardYuan : 0)}</div><div class="hd">本月 ${yuan(reconMonth ? reconMonth.regionalAwardYuan : 0)}</div></div>
          <div class="hero-stat"><div class="hk">可提现余额</div><div class="hv">${yuan(((assets.cash || {}).availableCents || 0) / 100)}</div><div class="hd">冻结 ${yuan(((assets.cash || {}).frozenCents || 0) / 100)}</div></div>
        </div>
      </div>
      <div class="dash-kpis">
        ${kpi('贡献佣金', yuan(emp.contributionYuan || 0), '', '员工消费 + 拓展贡献', '佣', 'red', contribSpark, '#e6492d')}
        ${kpi('员工消费订单', emp.consumptionOrders || 0, '单', `拓展订单 ${emp.expandOrders || 0} 单`, '单', 'blue', trend.map(x => x.count), '#3b7bff')}
        ${kpi('员工拓展人数', emp.expandUsers || 0, '人', '新用户绑定数', '拓', 'purple', null)}
        ${kpi('名下团队', (ov.teams && ov.teams.count) || 0, '个', `团队团员 ${(ov.teams && ov.teams.members) || 0} 人`, '团', 'purple', null)}
        ${kpi('可用金豆', assets.beansAvailable || 0, '豆', `待结算 ${assets.beansPending || 0} 豆`, '豆', 'amber', null)}
      </div>
      <section class="card">
        <div class="chart-head"><div><h3>对账概览 · ${S.reconYear} 年</h3><div class="sub">按月汇总区域代理津贴、员工贡献与提现；对账口径与订单结算一致</div></div><div class="right"><button class="btn sm" onclick="PSetTab('recon')">进入对账管理</button></div></div>
        <div class="card-b"><div class="grid-4 even">
          <div class="p-side-card" style="margin:0"><div class="small muted">本年区域代理津贴</div><div style="font-size:20px;font-weight:750;margin-top:4px">${yuan(reconYear ? reconYear.regionalAwardYuan : 0)}</div><div class="small muted" style="margin-top:4px">本月 ${yuan(reconMonth ? reconMonth.regionalAwardYuan : 0)} · 有效订单 ${reconMonth ? reconMonth.validOrders : 0} 单</div></div>
          <div class="p-side-card" style="margin:0"><div class="small muted">本年员工贡献</div><div style="font-size:20px;font-weight:750;margin-top:4px">${yuan(reconYear ? reconYear.employeeContributionYuan : 0)}</div><div class="small muted" style="margin-top:4px">本月 ${yuan(reconMonth ? reconMonth.employeeContributionYuan : 0)} · 订单 ${reconMonth ? reconMonth.employeeOrders : 0} 单</div></div>
          <div class="p-side-card" style="margin:0"><div class="small muted">本年提现已到账</div><div style="font-size:20px;font-weight:750;margin-top:4px">${yuan(reconYear ? reconYear.withdrawPaidYuan : 0)}</div><div class="small muted" style="margin-top:4px">处理中 ${yuan(reconYear ? reconYear.withdrawPendingYuan : 0)}</div></div>
          <div class="p-side-card" style="margin:0"><div class="small muted">本年成交金额（员工订单）</div><div style="font-size:20px;font-weight:750;margin-top:4px">${yuan(reconYear ? reconYear.employeeGmvYuan : 0)}</div><div class="small muted" style="margin-top:4px">城市订单成交额 ${yuan(reconYear ? reconYear.gmvYuan : 0)}</div></div>
        </div></div>
      </section>
      <div class="dash-grid-2">
        <section class="card"><div class="chart-head"><div><h3>近 14 天员工贡献趋势</h3><div class="sub">按订单创建日期汇总贡献佣金（元）</div></div></div>
          <div class="chart-body">${orders.length ? trendChart : '<div class="empty-mini">暂无员工订单数据</div>'}</div>
        </section>
        <section class="card"><div class="chart-head"><div><h3>员工状态分布</h3><div class="sub">共 ${employees.length} 人</div></div><div class="right"><button class="btn sm" onclick="PSetTab('employees')">员工管理</button></div></div>
          <div class="chart-body"><div class="chart-flex">${V.donut({ items: empStatus, centerValue: String(employees.length), centerLabel: '员工总数', size: 152, thickness: 17 })}<div class="viz-legend-list">${empStatus.map(x => `<span class="vl-item"><i style="background:${x.color}"></i><em>${x.label}</em><b>${x.value} 人</b></span>`).join('')}</div></div></div>
        </section>
      </div>
      <div class="dash-grid-2">
        <section class="card"><div class="chart-head"><div><h3>员工贡献 TOP 6</h3><div class="sub">按贡献佣金排序</div></div><div class="right"><button class="btn sm" onclick="PSetTab('employees')">全部员工</button></div></div>
          <div class="chart-body">${topEmp.length ? V.hbars(topEmp) : '<div class="empty-mini">暂无员工贡献数据</div>'}</div>
        </section>
        <section class="card"><div class="chart-head"><div><h3>最近员工订单</h3><div class="sub">最新 ${Math.min(6, orders.length)} 笔</div></div><div class="right"><button class="btn sm" onclick="PSetTab('orders')">全部订单</button></div></div>
          <div class="card-b" style="padding-top:8px">${recent || '<div class="empty-mini">暂无员工订单</div>'}</div>
        </section>
      </div>` +
      (cityKpi ? `<div class="dash-grid-2">
        <section class="card"><div class="chart-head"><div><h3>城市年度考核</h3><div class="sub">${esc((S.city.agent || {}).cityName || '')} · ${esc((S.city.agent || {}).cityLevelLabel || '')}</div></div><div class="right"><button class="btn sm" onclick="PSetTab('city')">城市经营详情</button></div></div>
          <div class="card-b" style="display:flex;gap:18px;align-items:center;flex-wrap:wrap">${V.ring(cityPct, { size: 92, stroke: 9 })}<div style="flex:1;min-width:200px"><div style="font-size:13px;font-weight:650">年度有效业绩 ¥${esc(cityKpi.annualNetCYuan || '0.00')} / ¥${esc(cityKpi.targetNetCYuan || '0.00')}</div><div class="small muted" style="margin-top:4px">年度有效订单 ${cityKpi.validOrders || 0} / ${cityKpi.minValidOrdersTarget || 0} 单</div><div class="small muted" style="margin-top:5px;line-height:1.8">${cityKpi.qualified ? '年度考核已达标，次年享 7 折续费' : '年度考核进行中，按城市等级标准综合评定'}<br>续费报价 ¥${esc(cityKpi.quoteYuan || '0.00')} / 原价 ¥${esc(cityKpi.fullPriceYuan || '0.00')}<br>有效业绩指本市全年佣金收入水平（非交易额）</div></div></div>
        </section>
        <section class="card"><div class="chart-head"><div><h3>角色权益与规则</h3><div class="sub">${esc(cur)}</div></div></div>
          <div class="card-b"><div class="two-col-list"><div><div class="small muted" style="margin-bottom:4px">权益</div>${benefitsArr.slice(0, 4).map(b => `<div class="list-item"><span class="nm">${esc(typeof b === 'string' ? b : (b.text || b.title || ''))}</span></div>`).join('') || '<div class="small muted">—</div>'}</div><div><div class="small muted" style="margin-bottom:4px">规则说明</div>${rulesArr.slice(0, 4).map(b => `<div class="list-item"><span class="nm">${esc(typeof b === 'string' ? b : (b.text || b.title || ''))}</span></div>`).join('') || '<div class="small muted">单层分佣 · 付费仅对应角色服务权益与城市授权</div>'}</div></div></div>
        </section>
      </div>` : '');
  }

  function renderEmployees() {
    const list = (S.employees && S.employees.items) || [];
    const reports = (S.reports && S.reports.items) || [];
    const org = (S.overview && S.overview.org) || {};
    const cities = Array.isArray(org.cities) ? org.cities : [];
    const selCity = S.agentId || org.selectedAgentId || (cities[0] && cities[0].id) || '';
    const cityField = cities.length > 1
      ? `<div class="field"><label>归属城市</label><select class="input" id="pe_city">${cities.map(c => `<option value="${esc(c.id)}" ${c.id === selCity ? 'selected' : ''}>${esc(c.cityName || '')}</option>`).join('')}</select></div>`
      : '';
    const rows = list.map(e => `<tr>
      <td><div class="cell-user">${V.avatar(e.nickname || e.name || '员工', { size: 30 })}<div class="cu-main"><div class="cu-name">${esc(e.nickname || e.name || '员工')}</div><div class="cu-sub">${esc(e.phoneMask || '')}</div></div></div></td>
      <td>${bd(e.statusLabel || e.status, STATUS_BADGE[e.status])}</td>
      <td><span class="strong">${yuan(e.contributionYuan || 0)}</span></td>
      <td>${esc(e.consumptionOrders || 0)} / ${esc(e.expandOrders || 0)}</td>
      <td>${esc(e.expandUsers || 0)} 人</td>
      <td>${esc(e.boundAt ? dayText(e.boundAt) : '—')}</td>
      <td>${e.status !== 'unbound' ? `<button class="btn sm" onclick="PRequestChange('${esc(e.id)}','unbind')">申请解绑</button> <button class="btn sm" onclick="PRequestChange('${esc(e.id)}','transfer')">申请转组</button>` : '<span class="muted">—</span>'}</td>
    </tr>`);
    const repRows = reports.slice(0, 50).map(r => `<tr>
      <td>${esc(r.name || '—')}</td><td>${esc(r.phoneMask || '')}</td><td>${esc(r.remark || '—')}</td>
      <td>${bd(r.statusLabel || r.status, STATUS_BADGE[r.status])}${r.rejectReason ? `<div class="cu-sub">${esc(r.rejectReason)}</div>` : ''}</td>
      <td>${esc(dText(r.createdAt))}</td>
    </tr>`);
    const pendingChg = (S.overview && S.overview.employees && S.overview.employees.pendingChangeRequests) || 0;
    $('pContent').innerHTML =
      `<div class="page-head"><div><h1>员工管理</h1><p>直接上传本组织员工并立即生效；员工端不展示佣金 / 金豆 / 提现，消费与拓展贡献归集至本组织</p></div><div class="page-actions"><button class="btn" onclick="refreshCurrent()">刷新</button></div></div>` +
      (pendingChg > 0 ? `<div class="notice orange">有 ${pendingChg} 条员工解绑 / 转组申请待运营方处理，可点击下方员工行继续操作或等待审核结果。</div>` : '') +
      `<div class="card"><div class="card-h"><h3>上传员工</h3><span class="sub">支持批量粘贴手机号（最多 100 个/次），上传后立即生效；已注册用户直接绑定，未注册手机号转为待认领</span></div><div class="card-b">
        <div class="p-row">
          <div class="field" style="flex:2"><label>员工手机号（换行 / 逗号 / 空格分隔）</label><textarea class="input" id="pe_phones" style="height:84px" placeholder="13800000000&#10;13900000000"></textarea></div>
          <div class="field"><label>员工姓名（可选）</label><input class="input" id="pe_name" maxlength="20"><label style="margin-top:8px">备注（可选）</label><input class="input" id="pe_remark" maxlength="100">${cityField ? `<div style="margin-top:8px">${cityField}</div>` : ''}</div>
        </div>
        <div style="margin-top:12px"><button class="btn primary" onclick="PUploadEmployees()">确认上传并生效</button></div>
        <div class="small muted" style="margin-top:10px;line-height:1.8">· 团长 / 区域代理账号不可作为员工上传；同一手机号只能归属一个组织；禁止上传自己或上下级账号。<br>· 需要解绑或转组仍可提交申请，由平台管理员审核；员工删除仅平台管理员可操作。</div>
      </div></div>` +
      `<div class="card"><div class="card-h"><h3>本组织员工</h3><span class="sub">共 ${list.length} 人</span></div>${table(['员工', '状态', '贡献佣金', '消费单 / 拓展单', '拓展人数', '绑定时间', '操作'], rows)}</div>` +
      `<div class="card"><div class="card-h"><h3>上传记录</h3><span class="sub">最近 50 条</span></div>${table(['姓名', '手机号', '备注', '状态', '提交时间'], repRows)}</div>`;
  }
  window.refreshCurrent = function () { refresh(); };
  window.PUploadEmployees = function () {
    const phones = String(($('pe_phones') || {}).value || '').trim();
    const name = String(($('pe_name') || {}).value || '').trim();
    const remark = String(($('pe_remark') || {}).value || '').trim();
    const cityEl = $('pe_city');
    const agentId = cityEl ? cityEl.value : '';
    if (!phones) { toast('请填写员工手机号'); return; }
    API.uploadEmployees({ phones, name: name || undefined, remark: remark || undefined, agentId: agentId || undefined }).then(res => {
      const created = (res && res.created) || [], skipped = (res && res.skipped) || [];
      let msg = `已上传 ${created.length} 名员工并立即生效`;
      if (skipped.length) msg += `\n跳过 ${skipped.length} 条：\n` + skipped.slice(0, 10).map(s => `${s.phoneMask}：${s.reason}`).join('\n');
      window.alert(msg);
      refresh();
    }).catch(e => alert('上传失败：' + ((e && e.message) || e)));
  };
  window.PReportEmployees = window.PUploadEmployees;
  window.PRequestChange = function (id, type) {
    const label = type === 'transfer' ? '转组' : '解绑';
    const reason = window.prompt(`申请${label}该员工，请填写原因（运营方审核）：`, '');
    if (!reason || !reason.trim()) return;
    const payload = { type, reason: reason.trim() };
    if (type === 'transfer') {
      const city = window.prompt('期望转入城市（可选，便于平台安排）：', '');
      if (city && city.trim()) payload.targetCityName = city.trim();
    }
    API.requestEmployeeChange(id, payload).then(() => { toast(`已提交${label}申请，等待运营方审核`); refresh(); })
      .catch(e => alert('提交失败：' + ((e && e.message) || e)));
  };

  function renderOrders() {
    const all = (S.orders && S.orders.items) || [];
    const ov = S.overview || {}, emp = ov.employees || {};
    const kw = String(S.orderKw || '').trim().toLowerCase();
    const items = all.filter(o => !kw || `${o.orderNo || ''} ${o.id || ''} ${o.productTitle || ''} ${o.platform || ''}`.toLowerCase().includes(kw));
    const totalGmv = all.reduce((s, o) => s + Number(o.payAmountYuan || (Number(o.payAmountCents || 0) / 100) || 0), 0);
    const totalContrib = all.reduce((s, o) => s + Number(o.contributionYuan || (Number(o.contributionCents || 0) / 100) || 0), 0);
    const rows = items.map(o => `<tr>
      <td><div class="cell-user">${V.avatar(o.productTitle || o.orderNo || '单', { size: 30 })}<div class="cu-main"><div class="cu-name">${esc(o.orderNo || o.id)}</div><div class="cu-sub">${esc(o.productTitle || '')}</div></div></div></td>
      <td>${esc(o.platform || '')}${o.productCity ? `<div class="cu-sub">${esc(o.productCity)}</div>` : ''}</td>
      <td>${yuan(o.payAmountYuan || (Number(o.payAmountCents || 0) / 100))}</td>
      <td><span class="strong">${yuan(o.contributionYuan || 0)}</span></td>
      <td>${bd(o.statusLabel || o.status, STATUS_BADGE[o.status] || 'info')}</td>
      <td>${esc(dText(o.createdAt))}</td>
    </tr>`);
    const trend = trendFromOrders(all, 14);
    $('pContent').innerHTML =
      `<div class="page-head"><div><h1>员工订单与贡献</h1><p>仅展示本组织员工产生的订单与贡献佣金（员工消费贡献 + 员工拓展贡献），与其他组织严格隔离</p></div><div class="page-actions"><button class="btn" onclick="refreshCurrent()">刷新</button></div></div>` +
      `<div class="dash-kpis">
        ${kpi('员工订单', all.length, '单', `消费 ${emp.consumptionOrders || 0} · 拓展 ${emp.expandOrders || 0}`, '单', 'blue', trend.map(x => x.count), '#3b7bff')}
        ${kpi('订单实付合计', V.moneyShort(totalGmv), '', '员工订单实付金额', '¥', 'slate', null)}
        ${kpi('贡献佣金', yuan(totalContrib), '', '已结算有效订单', '佣', 'red', trend.map(x => x.contribution), '#e6492d')}
        ${kpi('拓展人数', emp.expandUsers || 0, '人', '员工拓展新用户', '拓', 'purple', null)}
      </div>` +
      `<div class="card"><div class="filter-bar">
        <input class="input" id="pOrderKw" style="width:260px" placeholder="搜索订单号 / 商品 / 平台" value="${esc(S.orderKw)}" onkeydown="if(event.key==='Enter')POrderSearch()">
        <button class="btn" onclick="POrderSearch()">搜索</button>
        <button class="btn ghost" onclick="POrderReset()">重置</button>
        <span class="spacer small muted">${items.length} / ${all.length} 笔</span>
      </div>${table(['订单号 / 商品', '平台 / 城市', '实付', '贡献佣金', '状态', '下单时间'], rows)}</div>` +
      `<div class="notice blue">贡献佣金按已结算 / 已完成有效订单统计，退款与冲正自动扣减；数据与小程序、平台管理端口径一致。</div>`;
  }
  window.POrderSearch = function () { const el = $('pOrderKw'); S.orderKw = el ? el.value.trim() : ''; renderOrders(); };
  window.POrderReset = function () { S.orderKw = ''; renderOrders(); };

  /* 本城市全部团长与全部用户（按账号归属 regionAgentId 严格区分，不跨城市读取） */
  function renderCityLeadersAndUsers(c) {
    const leaders = Array.isArray(c.leaders) ? c.leaders : [];
    const users = Array.isArray(c.users) ? c.users : [];
    const teams = Array.isArray(c.teams) ? c.teams : [];
    const teamMemberTotal = teams.reduce((s, t) => s + (Number(t.memberCount) || 0), 0);
    const teamRows = teams.map(t => `<tr><td>${esc(t.teamName || '未命名团队')}${t.description ? `<div class="small muted">${esc(t.description)}</div>` : ''}</td><td>${esc(t.leaderNickname || '团长')}<div class="small muted">${esc(t.leaderUserId || '')}</div></td><td><span class="strong">${t.memberCount || 0}</span> 人<div class="small muted">含团长 ${t.peopleCount || ((Number(t.memberCount) || 0) + 1)} 人</div></td><td>${t.allowMemberInvite ? '<span class="badge ok">开放团员邀请</span>' : '<span class="badge off">仅团长邀请</span>'}</td><td>${t.showLeaderboard === false ? '仅团长可见' : '团员可见'}</td><td>${dayText(t.createdAt)}</td></tr>`);
    const leaderRows = leaders.map(l => `<tr><td>${esc(l.nickname || '团长')}<div class="small muted">${esc(l.userId || '')}</div></td><td>${esc(l.phoneMask || '—')}</td><td>Lv${esc(l.level || 1)}</td><td>${esc(l.teamName || '—')}${l.teamId ? `<div class="small muted">团员 ${l.teamMemberCount || 0} 人</div>` : ''}</td><td>${esc(l.leaderStatus === 'active' ? '生效中' : (l.leaderStatus || '—'))}</td><td>${esc(l.expireDateText || '未设置')}</td></tr>`);
    const userRows = users.map(u => `<tr><td>${esc(u.nickname || '用户')}<div class="small muted">${esc(u.userId || '')}</div></td><td>${esc(u.phoneMask || '—')}</td><td>Lv${esc(u.level || 1)}</td><td>${u.isLeader ? '<span class="badge orange">团长</span>' : '普通用户'}</td><td>${u.opened ? '已开通推客' : '未开通推客'}</td><td>${esc(u.city || '')}</td></tr>`);
    return `<section class="card" style="margin-top:18px"><div class="chart-head"><div><h3>本城市团队</h3><div class="sub">按团长归属本代理城市统计 · 共 ${teams.length} 个团队 · 团员 ${teamMemberTotal} 人</div></div></div>
        ${table(['团队', '团长 / 账号', '团员数', '团员邀请', '排行榜', '创建时间'], teamRows.length ? teamRows : [`<tr><td colspan="6" style="text-align:center;color:#8a96aa">暂无团队（团长开通后自动建团）</td></tr>`])}</section>
      <div class="dash-grid-2" style="margin-top:18px">
        <section class="card"><div class="chart-head"><div><h3>本城市全部团长</h3><div class="sub">仅展示隶属于本代理城市的团长账号 · 共 ${leaders.length} 人</div></div></div>
          ${table(['团长 / 账号', '手机号', '等级', '团队', '状态', '到期日期'], leaderRows.length ? leaderRows : [`<tr><td colspan="6" style="text-align:center;color:#8a96aa">暂无团长账号</td></tr>`])}</section>
        <section class="card"><div class="chart-head"><div><h3>本城市全部用户</h3><div class="sub">仅展示隶属于本代理城市的用户账号 · 共 ${users.length} 人</div></div></div>
          ${table(['用户 / 账号', '手机号', '等级', '身份', '推客状态', '城市'], userRows.length ? userRows : [`<tr><td colspan="6" style="text-align:center;color:#8a96aa">暂无用户账号</td></tr>`])}</section>
      </div>
      <div class="notice blue">团长与用户按「一个账号只隶属于一个区域代理」归属；一个城市严格仅一个区域代理，但同一区域代理账号可同时管理多个城市，其他代理账号无法查看本城市数据。上方可切换查看各代理城市数据。团队数量按本城市团长当前有效团队统计，团员数不含团长本人。</div>`;
  }

  function renderCity() {
    const c = S.city || {};
    const a = c.agent || {}, k = c.kpi || {};
    const cityName = a.cityName || (S.overview && S.overview.org && S.overview.org.cityName) || '授权城市';
    if (c.orgType === 'region_agent' || !c.team) {
      const pct = Math.min(100, Number(k.orderProgressBps != null ? k.orderProgressBps : 0) / 100);
      const exp = a.expireAt ? Math.ceil((Number(a.expireAt) - Date.now()) / 86400000) : null;
      $('pContent').innerHTML =
        `<div class="page-head"><div><h1>城市经营 · ${esc(cityName)}</h1><p>授权有效期至 ${esc(a.expireText || dayText(a.expireAt))}${exp != null ? ` · ${exp >= 0 ? '剩余 ' + exp + ' 天' : '已过期 ' + (-exp) + ' 天'}` : ''} · ${esc(a.cityLevelLabel || '')}</p></div><div class="page-actions"><button class="btn" onclick="refreshCurrent()">刷新</button></div></div>` +
        `<div class="dash-kpis">
          ${kpi('年度有效业绩', `¥${k.annualNetCYuan || '0.00'}`, '', `年度目标 ¥${k.targetNetCYuan || '0.00'} · 完成 ${((Number(k.progressBps) || 0) / 100).toFixed(1)}%`, '绩', 'blue', null)}
          ${kpi('年度有效订单', k.validOrders || 0, '单', `年度门槛 ${k.minValidOrdersTarget || 0} 单`, '单', 'blue', null)}
          ${kpi('年度考核状态', k.qualified ? '已达标' : '考核中', '', '全年佣金收入 + 有效订单 + 无违规欠款', '考', k.qualified ? 'green' : 'amber', null)}
          ${kpi('名下团队', (c.counts && c.counts.teams) || (Array.isArray(c.teams) ? c.teams.length : 0), '个', `团队团员 ${(c.counts && c.counts.teamMembers) || 0} 人`, '团', 'purple', null)}
          ${kpi('区域代理津贴', yuan(k.regionalAwardYuan || 0), '', '授权城市本地生活有效订单 · 不计入小程序金豆，按约定结算', '奖', 'red', null)}
        </div>` +
        `<div class="dash-grid-2">
          <section class="card"><div class="chart-head"><div><h3>年度经营考核进度</h3><div class="sub">${esc(cityName)} · ${esc(a.cityLevelLabel || '')}城市标准</div></div></div>
            <div class="card-b" style="display:flex;gap:22px;align-items:center;flex-wrap:wrap">
              ${V.ring(pct, { size: 112, stroke: 10 })}
              <div style="flex:1;min-width:220px">
                <div class="small muted" style="margin-bottom:4px">年度有效业绩进度：¥${k.annualNetCYuan || '0.00'} / ¥${k.targetNetCYuan || '0.00'}（${((Number(k.progressBps) || 0) / 100).toFixed(1)}%）</div>
                <div class="progress" style="height:8px"><i style="width:${Math.min(100, (Number(k.progressBps) || 0) / 100)}%;background:linear-gradient(90deg,#7aa7ff,#3b7bff)"></i></div>
                <div class="small muted" style="margin:12px 0 4px">年度有效订单进度：${k.validOrders || 0} / ${k.minValidOrdersTarget || 0} 单（${pct.toFixed(1)}%）</div>
                <div class="progress" style="height:8px"><i style="width:${pct}%;background:linear-gradient(90deg,#7aa7ff,#3b7bff)"></i></div>
                <div class="small muted" style="margin:12px 0 4px">考核结果：${k.qualified ? '已达标，次年享 7 折续费' : '考核中，需同时达到年度有效业绩、有效订单门槛且无违规欠款'}</div>
              </div>
            </div>
          </section>
          <section class="card"><div class="chart-head"><div><h3>续费报价与考核口径</h3><div class="sub">达标次年 7 折，未达标按原价续费</div></div></div>
            <div class="card-b">${H_kvSafe([['达标续费报价', yuan(k.quoteYuan || 0) + '（' + (k.qualified ? '已达标 · 7 折' : '未达标 · 原价') + '）'], ['原价续费', yuan(k.fullPriceYuan || 0)], ['报价截止', a.expireText || dayText(a.expireAt)], ['考核周期', '从开通日起 12 个月，按季度预警、年度终评'], ['年度考核标准', `${a.cityLevelLabel || ''}城市：年度有效业绩 ≥ ¥${k.targetNetCYuan || '0.00'}（全年佣金收入水平），年度有效订单 ≥ ${k.minValidOrdersTarget || 0} 单，且无重大违规、无逾期欠款`]])}</div>
          </section>
        </div>` +
        `<div class="notice blue">城市年度考核按城市等级执行不同标准（一线/新一线/二线/三线及以下分别设置年度有效业绩目标与年度有效订单门槛）；达标次年续费 7 折，未达标仍可按原价续费继续开通，到期未续费将释放城市并停用账号。区域代理津贴按授权城市本地生活有效订单核算：按（用户返利 + 推客返佣 + 团长管理津贴）合计的 10% 额外核算，约用户返利的 10%～18%；区域代理津贴不计入小程序金豆余额，不参与金豆换钱或提现，在本工作台按月对账并按约定统一结算；代理本人购买或分享按普通规则正常计算金豆、不发放区域代理津贴，非本地生活订单不计，代理兼团长同一订单只发区域代理津贴；退款 / 售后自动冲正。代理还需建立并运营本市推客群、分享推广经验。</div>` +
        renderCityLeadersAndUsers(c);
      return;
    }
    const team = c.team || {};
    $('pContent').innerHTML =
      `<div class="page-head"><div><h1>团队经营</h1><p>${esc(team.name || '我的团队')} · 成员 ${esc(c.memberCount || 0)} 人</p></div></div>` +
      `<div class="dash-kpis">
        ${kpi('团队成员', c.memberCount || 0, '人', '有效成员', '员', 'blue', null)}
        ${kpi('团队状态', team.status || '—', '', team.createdAt ? '创建于 ' + dayText(team.createdAt) : '', '态', 'green', null)}
      </div>`;
  }
  function H_kvSafe(pairs) {
    return `<div class="kv">${pairs.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</div>`;
  }

  function renderRecon() {
    const r = S.recon || {};
    const allRows = Array.isArray(r.rows) ? r.rows : [];
    const sel = r.selected || {};
    const totals = r.totals || {};
    const cities = Array.isArray(r.cities) ? r.cities : [];
    const year = Number(r.year) || S.reconYear;
    const month = Number(r.month) || S.reconMonth;
    const years = [THIS_YEAR, THIS_YEAR - 1, THIS_YEAR - 2];
    if (!years.includes(year)) years.unshift(year);
    const yearOpts = years.map(y => `<option value="${y}" ${y === year ? 'selected' : ''}>${y} 年</option>`).join('');
    const monthOpts = Array.from({ length: 12 }, (_, i) => i + 1).map(m => `<option value="${m}" ${m === month ? 'selected' : ''}>${m} 月</option>`).join('');
    const cityName = (r.agent && r.agent.cityName) || (S.overview && S.overview.org && S.overview.org.name) || '全部城市';
    const monthRows = allRows.map((row, idx) => {
      const m = idx + 1;
      const isFuture = year > THIS_YEAR || (year === THIS_YEAR && m > THIS_MONTH);
      const hasData = !!(row.validOrders || row.employeeOrders || row.withdrawPaidCents || row.withdrawPendingCents);
      const status = isFuture ? '<span class="p-recon-tag none">未开始</span>'
        : (!hasData ? '<span class="p-recon-tag none">无流水</span>'
          : (row.withdrawPendingCents > 0 ? '<span class="p-recon-tag open">有处理中提现</span>' : '<span class="p-recon-tag done">有流水</span>'));
      const highlight = m === month ? ' style="background:#fff9f6"' : '';
      return `<tr${highlight}><td><b>${esc(row.label || (m + '月'))}</b></td>
        <td>${esc(row.validOrders || 0)}</td>
        <td>${yuan(row.gmvYuan || 0)}</td>
        <td><span class="strong">${yuan(row.regionalAwardYuan || 0)}</span></td>
        <td>${esc(row.employeeOrders || 0)}</td>
        <td>${yuan(row.employeeContributionYuan || 0)}</td>
        <td>${yuan(row.withdrawPaidYuan || 0)}</td>
        <td>${yuan(row.withdrawPendingYuan || 0)}</td>
        <td>${status}</td></tr>`;
    });
    const cityRows = cities.map(c => `<tr><td>${esc(c.cityName || '—')}</td><td>${esc(c.validOrders || 0)}</td><td>${yuan(c.gmvYuan || 0)}</td><td><span class="strong">${yuan(c.regionalAwardYuan || 0)}</span></td><td>${esc(c.employeeOrders || 0)}</td><td>${yuan(c.employeeContributionYuan || 0)}</td></tr>`);
    $('pContent').innerHTML =
      `<div class="page-head"><div><h1>对账管理</h1><p>按自然月汇总区域代理津贴、员工订单贡献与提现记录；${esc(cityName)} · 对账口径与订单结算一致，津贴不计入小程序金豆、按约定结算</p></div><div class="page-actions"><button class="btn" onclick="refreshCurrent()">刷新</button></div></div>` +
      `<div class="dash-kpis">
        ${kpi('本月区域代理津贴', yuan(sel.regionalAwardYuan || 0), '', `${year}年${month}月 · 有效订单 ${sel.validOrders || 0} 单`, '奖', 'red', null)}
        ${kpi('本月员工贡献', yuan(sel.employeeContributionYuan || 0), '', `员工有效订单 ${sel.employeeOrders || 0} 单`, '佣', 'blue', null)}
        ${kpi('本月提现已到账', yuan(sel.withdrawPaidYuan || 0), '', `处理中 ${yuan(sel.withdrawPendingYuan || 0)}`, '到', 'green', null)}
        ${kpi('本年累计津贴', yuan(totals.regionalAwardYuan || 0), '', `本年员工贡献 ${yuan(totals.employeeContributionYuan || 0)}`, '年', 'purple', null)}
      </div>` +
      `<div class="card">
        <div class="p-recon-filters">
          <div class="field"><label>对账年份</label><select class="select" id="prc_year">${yearOpts}</select></div>
          <div class="field"><label>对账月份</label><select class="select" id="prc_month">${monthOpts}</select></div>
          <button class="btn primary" onclick="PReconQuery()">查询</button>
          <div class="p-recon-export" style="margin-left:auto"><button class="btn" onclick="PExportRecon()">导出本年 CSV</button><button class="btn ghost" onclick="PExportReconMonth()">导出本月 CSV</button></div>
        </div>
        ${table(['月份', '有效订单', '城市成交额', '区域代理津贴', '员工订单', '员工贡献', '提现已到账', '提现处理中', '本期状态'], monthRows)}
      </div>` +
      (cities.length > 1 ? `<div class="card"><div class="card-h"><h3>${year}年${month}月 各城市明细</h3><span class="sub">共 ${cities.length} 个授权城市</span></div>${table(['城市', '有效订单', '成交额', '区域代理津贴', '员工订单', '员工贡献'], cityRows)}</div>` : '') +
      `<div class="card"><div class="card-h"><h3>对账口径说明</h3><span class="sub">${year} 年</span></div><div class="card-b" style="font-size:12px;color:#5f6f86;line-height:1.9">
        <div>· <b>区域代理津贴</b>：按授权城市本地生活已结算有效订单（已结算 / 已完成）的快照汇总，订单退款 / 售后冲正后不再计入；仅统计授权城市归属订单。该津贴不计入小程序金豆余额、不参与金豆换钱或提现，由平台按约定统一结算；代理本人购买或分享按普通规则正常计算金豆。</div>
        <div>· <b>员工订单 / 员工贡献</b>：按本组织员工关联的已结算有效订单快照汇总，员工消费贡献 + 员工拓展贡献合并展示；离职 / 解绑员工的历史有效订单仍按订单快照归属原组织。</div>
        <div>· <b>提现</b>：提现为账号级余额，按自然月归集；已到账按实际到账时间统计到账净额（扣除个税），处理中（待审核 / 待打款 / 打款中）按申请时间统计申请金额，驳回 / 撤销的不计入。</div>
        <div>· 本页为经营对账视图，与员工订单、提现记录、账户余额同源；如发现差异请先核对订单退款冲正与提现状态，再联系运营方核实。</div>
      </div></div>`;
  }
  window.PReconQuery = function () {
    S.reconYear = Number(($('prc_year') || {}).value) || THIS_YEAR;
    S.reconMonth = Number(($('prc_month') || {}).value) || THIS_MONTH;
    refresh();
  };
  function csvCell(v) { const s = String(v == null ? '' : v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; }
  function downloadCsv(filename, lines) {
    const csv = '\ufeff' + lines.map(r => r.map(csvCell).join(',')).join('\r\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename; a.style.display = 'none';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }
  window.PExportRecon = function () {
    const r = S.recon || {};
    const allRows = Array.isArray(r.rows) ? r.rows : [];
    if (!allRows.length) { toast('暂无可导出的对账数据'); return; }
    const cityName = (r.agent && r.agent.cityName) || '全部城市';
    const lines = [['月份', '有效订单数', '城市成交额(元)', '区域代理津贴(元)', '员工订单数', '员工贡献佣金(元)', '提现已到账(元)', '提现处理中(元)']];
    allRows.forEach(row => {
      lines.push([row.month, row.validOrders || 0, money(row.gmvCents || 0), money(row.regionalAwardCents || 0), row.employeeOrders || 0, money(row.employeeContributionCents || 0), money(row.withdrawPaidCents || 0), money(row.withdrawPendingCents || 0)]);
    });
    downloadCsv(`区域代理对账_${cityName}_${r.year}年.csv`, lines);
    toast('已导出本年对账 CSV');
  };
  window.PExportReconMonth = function () {
    const r = S.recon || {};
    const sel = r.selected;
    if (!sel) { toast('暂无本月对账数据'); return; }
    const cityName = (r.agent && r.agent.cityName) || '全部城市';
    const lines = [
      ['指标', `${r.year}年${r.month}月`],
      ['城市', cityName],
      ['有效订单数', sel.validOrders || 0],
      ['城市成交额(元)', money(sel.gmvCents || 0)],
      ['区域代理津贴(元)', money(sel.regionalAwardCents || 0)],
      ['员工订单数', sel.employeeOrders || 0],
      ['员工贡献佣金(元)', money(sel.employeeContributionCents || 0)],
      ['提现已到账(元)', money(sel.withdrawPaidCents || 0)],
      ['提现处理中(元)', money(sel.withdrawPendingCents || 0)]
    ];
    downloadCsv(`区域代理对账单_${cityName}_${r.year}年${r.month}月.csv`, lines);
    toast('已导出本月对账单 CSV');
  };

  function renderWithdraw() {
    const ov = S.overview || {}, cash = (ov.assets || {}).cash || {};
    const rules = S.rules || {};
    const list = Array.isArray(S.withdraws) ? S.withdraws : ((S.withdraws && S.withdraws.items) || []);
    const preview = S.preview;
    const rows = list.map(w => `<tr>
      <td><span class="strong">${yuan(w.amountYuan || 0)}</span></td>
      <td>${yuan(w.taxYuan || 0)} / <span class="strong">${yuan(w.netYuan || 0)}</span></td>
      <td>${bd(w.statusLabel || w.status, STATUS_BADGE[w.status] || 'warn')}${w.reason ? `<div class="cu-sub">${esc(w.reason)}</div>` : ''}</td>
      <td>${esc(dText(w.createdAt))}</td>
      <td>${w.status === 'pending' ? `<button class="btn sm danger" onclick="PCancelWithdraw('${esc(w.id)}')">撤销申请</button>` : '<span class="muted">—</span>'}</td>
    </tr>`);
    $('pContent').innerHTML =
      `<div class="page-head"><div><h1>提现</h1><p>与小程序共用同一余额与提现记录；提交申请需输入登录密码二次确认，并全程写入审计日志</p></div></div>` +
      `<div class="dash-kpis">
        ${kpi('可提现余额', yuan(money(cash.availableCents)), '', '已结算入账 − 冻结', '¥', 'green', null)}
        ${kpi('冻结金额', yuan(money(cash.frozenCents)), '', '提现处理中', '冻', 'amber', null)}
        ${kpi('最低提现', yuan(money(rules.minAmountCents)), '', `单次最高 ${yuan(money(rules.maxAmountCents))}`, '低', 'blue', null)}
        ${kpi('每日次数', rules.dailyMaxCount || '—', '次', '驳回 / 撤销释放冻结', '次', 'slate', null)}
      </div>` +
      `<div class="dash-grid-2">
        <section class="card"><div class="chart-head"><div><h3>申请提现</h3><div class="sub">仅支持微信零钱收款 · 需已完成实名认证</div></div></div>
          <div class="card-b">
            <div class="p-row">
              <div class="field"><label>提现金额（元）</label><input class="input" id="pw_amount" type="number" step="0.01" placeholder="如 100"></div>
              <div class="field" style="display:flex;align-items:flex-end;gap:8px"><button class="btn" onclick="PPreviewWithdraw()">个税试算</button><button class="btn primary" onclick="PSubmitWithdraw()">提交提现（密码确认）</button></div>
            </div>
            ${preview ? `<div class="notice green" style="margin-top:12px;margin-bottom:0">试算：提现 ${yuan(preview.amountYuan)}，预扣个税 ${yuan(preview.taxYuan)}，预计到账 <b>${yuan(preview.netYuan)}</b>（${esc(preview.taxNote || '')}）</div>` : '<div class="small muted" style="margin-top:10px">提交前可先试算个人所得税与预计到账金额。</div>'}
          </div>
        </section>
        <section class="card"><div class="chart-head"><div><h3>提现说明</h3><div class="sub">与原小程序提现规则一致</div></div></div>
          <div class="card-b" style="font-size:12px;color:#5f6f86;line-height:1.9">
            <div>· 可提现金额 = 已结算入账余额 − 冻结金额；待结算收益不可提现</div>
            <div>· 提交后进入平台财务审核 / 打款队列，驳回或撤销后冻结金额自动释放</div>
            <div>· 提现申请需登录密码二次确认，每次操作写入审计日志</div>
            <div>· 员工消费与拓展贡献由所属组织统一结算并入本组织余额</div>
          </div>
        </section>
      </div>` +
      `<div class="card"><div class="card-h"><h3>提现记录</h3><span class="sub">共 ${list.length} 笔</span></div>${table(['申请金额', '个税 / 预计到账', '状态', '申请时间', '操作'], rows)}</div>`;
  }
  window.PPreviewWithdraw = function () {
    const amount = Number(($('pw_amount') || {}).value);
    if (!Number.isFinite(amount) || amount <= 0) { toast('请输入正确的提现金额'); return; }
    API.withdrawPreview(Math.round(amount * 100)).then(res => { S.preview = res; renderWithdraw(); })
      .catch(e => alert('试算失败：' + ((e && e.message) || e)));
  };
  window.PSubmitWithdraw = function () {
    const amount = Number(($('pw_amount') || {}).value);
    if (!Number.isFinite(amount) || amount <= 0) { toast('请输入正确的提现金额'); return; }
    const confirmPassword = window.prompt('提现需登录密码二次确认，请输入当前登录密码：', '');
    if (!confirmPassword) return;
    const requestId = 'pw' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    API.createWithdraw({ amountCents: Math.round(amount * 100), payoutMethod: 'wechat', taxAgreed: true, rulesAgreed: true, requestId, confirmPassword }).then(res => {
      window.alert(`提现申请已提交\n申请金额：¥${res.amountYuan}\n预扣个税：¥${res.taxYuan}\n预计到账：¥${res.netYuan}\n当前状态：${res.status === 'approved' ? '待打款' : '待审核'}`);
      S.preview = null; refresh();
    }).catch(e => alert('提现失败：' + ((e && e.message) || e)));
  };
  window.PCancelWithdraw = function (id) {
    if (!window.confirm('确认撤销该笔提现申请？冻结金额将释放回可用余额。')) return;
    API.cancelWithdraw(id).then(() => { toast('已撤销，冻结金额已释放'); refresh(); })
      .catch(e => alert('撤销失败：' + ((e && e.message) || e)));
  };

  function renderPassword() {
    const u = API.user || {};
    $('pContent').innerHTML =
      `<div class="page-head"><div><h1>修改密码</h1><p>修改成功后其他设备的会话将失效</p></div></div>` +
      `<div class="card"><div class="card-b">
        <div class="grid-2 even">
          <div class="field"><label>当前账号</label><input class="input" value="${esc(u.username || '')}" disabled></div>
          <div class="field"><label>角色</label><input class="input" value="${esc(u.partnerRoleLabel || '区域代理')}" disabled></div>
          <div class="field"><label>原密码</label><input class="input" id="pp_old" type="password" autocomplete="current-password"></div>
          <div class="field"><label>新密码（8 位以上，含字母和数字）</label><input class="input" id="pp_new" type="password" autocomplete="new-password"></div>
          <div class="field"><label>确认新密码</label><input class="input" id="pp_new2" type="password" autocomplete="new-password"></div>
        </div>
        <div style="margin-top:12px"><button class="btn primary" onclick="PChangePassword()">确认修改</button></div>
      </div></div>`;
  }
  window.PChangePassword = function () {
    const oldPassword = ($('pp_old') || {}).value || '', newPassword = ($('pp_new') || {}).value || '', newPassword2 = ($('pp_new2') || {}).value || '';
    if (!oldPassword) { toast('请输入原密码'); return; }
    if (newPassword.length < 8) { toast('新密码至少 8 位'); return; }
    if (newPassword !== newPassword2) { toast('两次输入的新密码不一致'); return; }
    API.changePassword({ oldPassword, newPassword }).then(() => {
      toast('密码修改成功');
      ['pp_old', 'pp_new', 'pp_new2'].forEach(id => { const el = $(id); if (el) el.value = ''; });
    }).catch(e => alert('修改失败：' + ((e && e.message) || e)));
  };

  $('pLoginForm').addEventListener('submit', function (ev) {
    ev.preventDefault();
    const username = String(($('pAccount') || {}).value || '').trim();
    const password = String(($('pPassword') || {}).value || '');
    const errEl = $('pLoginError');
    if (errEl) errEl.textContent = '';
    if (!username || !password) { if (errEl) errEl.textContent = '请输入账号和密码'; return; }
    API.login(username, password).then(() => {
      if ($('pPassword')) $('pPassword').value = '';
      S.overview = null; S.employees = null; S.orders = null; S.city = null; S.withdraws = null;
      showApp();
    }).catch(e => { if (errEl) errEl.textContent = (e && e.message) || '登录失败'; });
  });

  API.me().then(() => { showApp(); }).catch(() => { showLogin(); });
})();
