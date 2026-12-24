/* 管理端 · 用户与推客统一管理（合并原用户管理 / 推客管理） */
(function () {
  'use strict';
  const Ext = window.AdminExt, V = window.Viz;
  const esc = s => String(s === null || s === undefined ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const dt = ts => { if (!ts) return '—'; if (window.fmtTime) return fmtTime(ts); const d = new Date(Number(ts)); const p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; };
  const RISK_LABEL = { normal: '正常', frozen: '已冻结', banned: '已封禁' };
  const ROLE_BADGE = { normal: 'off', promoter: 'info', leader: 'warn', region_agent: 'purple', employee: 'danger' };
  const ROLE_LABEL = { normal: '普通用户', promoter: '推客', leader: '团长', region_agent: '区域代理', employee: '员工' };
  const TABS = [
    ['all', '全部用户', '户'], ['promoters', '推客等级与收益', '推'], ['leaders', '团长与申请', '团'],
    ['invites', '邀请关系', '邀'], ['earnings', '佣金排行', '佣']
  ];

  function roleOf(u) {
    return u.role || (u.isEmployee ? 'employee' : (u.isLeader ? 'leader' : (u.opened ? 'promoter' : 'normal')));
  }
  function unifiedUsers() {
    const L = window.AdminLive;
    const users = (L.data.users || []).slice();
    const promoters = (L.data.promoters || []).slice();
    const pmap = {};
    promoters.forEach(p => { pmap[p.userId || p.id] = p; });
    const seen = {};
    const out = users.map(u => {
      seen[u.id] = true;
      const p = pmap[u.id] || {};
      return Object.assign({}, p, u, {
        role: roleOf(u),
        level: Number(u.level || p.level || 1),
        opened: !!(u.opened || p.opened),
        validOrders: p.validOrders != null ? p.validOrders : u.validOrders,
        totalEarnedBeans: p.totalEarnedBeans != null ? p.totalEarnedBeans : u.totalEarnedBeans,
        commissionOverride: p.commissionOverride || null
      });
    });
    promoters.forEach(p => {
      const id = p.userId || p.id;
      if (seen[id]) return;
      out.push(Object.assign({}, p, { id, role: p.role || (p.isLeader ? 'leader' : 'promoter'), nickname: p.nickname || id }));
    });
    return out;
  }
  function loading(title) {
    if (window.AdminLive && !AdminLive.data.loaded) {
      if (!AdminLive.loading) setTimeout(() => AdminLive.hydrate().then(() => { if (activePage === 'us-list' || activePage === 'us-promoters') renderPage(); }), 0);
      return H.head(title, '正在读取用户数据…') + H.card('', '<div class="notice blue">加载中…</div>');
    }
    return '';
  }
  function refreshAfterRoleChange() {
    const L = window.AdminLive;
    if (L) { L._pageLoaded = {}; L._extrasPromise = null; }
    const page = (typeof activePage !== 'undefined' && activePage) || '';
    if (window.AdminExt && ['region-agents', 'region-overview', 'role-applications', 'role-plans'].includes(page)) {
      window.AdminExt.reload(page);
      return Promise.resolve();
    }
    if (L && typeof L.refresh === 'function') return L.refresh().then(() => { if (typeof renderPage === 'function') renderPage(); });
    if (typeof renderPage === 'function') renderPage();
    return Promise.resolve();
  }
  /* 手动设置身份：推客等级（未开通会自动开通）/ 团长 / 区域代理 */
  function identityActions(u) {
    const role = roleOf(u);
    if (role === 'employee') return '';
    const id = escAttr(u.id);
    const name = escAttr(u.nickname || '');
    let html = '';
    if (role !== 'region_agent') {
      html += ` <button class="btn sm" onclick="adminEditPromoterLevel('${id}',${Number(u.level) || 1})">${u.opened ? '推客调级' : '开通推客/调级'}</button>`;
      if (role === 'leader' || u.isLeader) html += ` <button class="btn sm" onclick="extGrantLeader('${id}',${Number(u.roleExpireAt) || 0})">团长期限</button>`;
      else html += ` <button class="btn sm" onclick="extGrantLeader('${id}',0)">开通团长</button>`;
      html += ` <button class="btn sm" onclick="extGrantRegionAgent('${id}','${escAttr(u.city || u.serviceCity || '')}')">开通区域代理</button>`;
    } else {
      html += ` <button class="btn sm" onclick="adminEditPromoterLevel('${id}',${Number(u.level) || 1})">推客调级</button>`;
      html += ` <button class="btn sm" onclick="extGrantRegionAgent('${id}','${escAttr(u.city || u.serviceCity || '')}')">添加代理城市</button>`;
      html += ` <button class="btn sm" onclick="extGeneratePartner('${id}')">生成管理端账号</button>`;
    }
    if (u.opened) html += ` <button class="btn sm" onclick="adminEditCommissionOverride('${id}','${name}')">专属佣金</button>`;
    return html;
  }

  function renderUsers() {
    const L = window.AdminLive;
    const pre = loading('用户与推客');
    if (pre) return pre;
    const all = unifiedUsers();
    const promoters = L.data.promoters || [];
    const report = L.data.reportPromoters || [];
    const leaders = L.data.leaders || [];
    const applies = L.data.leaderApplies || [];
    const invites = L.data.invites || [];
    const F = Ext.f;
    const tab = F.userTab || 'all';
    const kw = String(F.userKw || '').trim().toLowerCase();
    const baseFiltered = all.filter(u => {
      if (F.userRole && F.userRole !== 'all' && roleOf(u) !== F.userRole) return false;
      if (F.userRisk && F.userRisk !== 'all' && (u.riskStatus || 'normal') !== F.userRisk) return false;
      if (F.userOpened === 'yes' && !u.opened) return false;
      if (F.userOpened === 'no' && u.opened) return false;
      if (kw && !`${u.id} ${u.nickname || ''} ${u.phoneMask || ''} ${u.realNameMask || ''} ${u.city || ''} ${u.serviceCity || ''}`.toLowerCase().includes(kw)) return false;
      return true;
    });
    const totalBeans = report.reduce((s, p) => s + (Number(p.buyerBeans) || 0) + (Number(p.shareBeans) || 0) + (Number(p.leaderBeans) || 0), 0);
    const pendingApplies = applies.filter(a => ['pending', 'submitted'].includes(a.status)).length;

    const tabCounts = { all: all.length, promoters: promoters.length, leaders: leaders.length, invites: invites.length, earnings: report.length };
    const tabsHtml = `<div class="tabs" style="padding:0 6px">${TABS.map(t => `<button class="tab ${tab === t[0] ? 'active' : ''}" onclick="extUserTab('${t[0]}')">${t[2]} ${t[1]}<span class="n">${tabCounts[t[0]] || 0}</span></button>`).join('')}</div>`;

    let body = '';
    if (tab === 'all') {
      const rows = baseFiltered.map(u => {
        const role = roleOf(u);
        const risk = u.riskStatus || 'normal';
        return H.tr([
          `<div class="cell-user">${V.avatar(u.nickname || u.id, { size: 32 })}<div class="cu-main"><div class="cu-name">${esc(u.nickname || '未设置昵称')}</div><div class="cu-sub">${esc(u.id)}</div></div></div>`,
          `${H.badge(ROLE_LABEL[role] || role, ROLE_BADGE[role] || 'off')}${u.opened ? ` <span class="badge off">Lv${u.level || 1}</span>` : ''}${u.isLeader && role !== 'leader' ? ' ' + H.badge('团长', 'warn') : ''}<div class="cu-sub">${u.realNameVerified ? '已实名 · ' + esc(u.realNameMask || '') : '未实名'}</div>`,
          `${esc(u.phoneMask || '未绑定')}<div class="cu-sub">${esc(u.city || u.serviceCity || '未知城市')}</div>`,
          `${u.teamId ? `<span class="mask">${esc(String(u.teamId).slice(0, 14))}</span>` : '<span class="muted">未入团</span>'}${u.serviceCity ? `<div class="cu-sub">服务城市 ${esc(u.serviceCity)}</div>` : ''}`,
          H.badge(RISK_LABEL[risk] || risk, risk === 'normal' ? 'ok' : 'danger'),
          `<span class="small">${dt(u.createdAt)}</span>`,
          `<button class="btn sm" onclick="adminOpenUserDetail('${escAttr(u.id)}')">详情</button>` +
            identityActions(u) +
            (risk === 'normal'
              ? ` <button class="btn sm danger" onclick="adminUserRisk('${escAttr(u.id)}','freeze')">冻结</button>`
              : ` <button class="btn sm" onclick="adminUserRisk('${escAttr(u.id)}','${risk === 'banned' ? 'unban' : 'unfreeze'}')">解除限制</button>`)
        ]);
      });
      body = `<div class="card">
        <div class="filter-bar">
          <input class="input" id="extUserKw" style="width:240px" placeholder="搜索昵称 / 用户ID / 手机 / 实名 / 城市" value="${escAttr(F.userKw)}" onkeydown="if(event.key==='Enter')extUserSearch()">
          <button class="btn" onclick="extUserSearch()">搜索</button>
          <button class="btn ghost" onclick="extUserReset()">重置</button>
          <span class="spacer"></span>
          <div class="seg">${[['all', '全部身份'], ['normal', '普通用户'], ['promoter', '推客'], ['leader', '团长'], ['region_agent', '区域代理'], ['employee', '员工']].map(([k, l]) => `<button class="${F.userRole === k ? 'active' : ''}" onclick="extUserSetF('userRole','${k}')">${l}</button>`).join('')}</div>
        </div>
        <div class="filter-bar" style="background:#fff">
          ${[['all', '全部风险'], ['normal', '正常'], ['frozen', '已冻结'], ['banned', '已封禁']].map(([k, l]) => `<button class="fchip ${F.userRisk === k ? 'active' : ''}" onclick="extUserSetF('userRisk','${k}')">${l}</button>`).join('')}
          <span style="width:10px"></span>
          ${[['', '全部开通状态'], ['yes', '已开通推客'], ['no', '未开通推客']].map(([k, l]) => `<button class="fchip ${F.userOpened === k ? 'active' : ''}" onclick="extUserSetF('userOpened','${k}')">${l}</button>`).join('')}
          <span class="spacer small muted">筛选结果 ${baseFiltered.length} / ${all.length} 人</span>
        </div>
        ${H.table(['用户', '身份 / 实名', '手机 / 城市', '团队 / 服务城市', '风险', '注册时间', '操作'], rows.length ? rows : [`<tr><td colspan="7" style="text-align:center;color:#8a96aa">没有符合条件的用户</td></tr>`], { cls: 'sticky-actions' })}
      </div>`;
    } else if (tab === 'promoters') {
      const levelCounts = [1, 2, 3].map(lv => promoters.filter(p => Number(p.level || 1) === lv).length);
      const levelItems = [{ label: 'Lv1 初级推客', value: levelCounts[0], color: '#3b7bff' }, { label: 'Lv2 中级推客', value: levelCounts[1], color: '#f2a33a' }, { label: 'Lv3 高级推客', value: levelCounts[2], color: '#e6492d' }];
      const pkw = String(F.promoterKw || '').trim().toLowerCase();
      const plist = promoters.filter(p => {
        if (F.promoterLevel && F.promoterLevel !== 'all' && Number(p.level) !== Number(F.promoterLevel)) return false;
        if (pkw && !`${p.userId || p.id || ''} ${p.nickname || ''} ${p.phoneMask || ''}`.toLowerCase().includes(pkw)) return false;
        return true;
      });
      const topPromoters = promoters.slice().sort((a, b) => (Number(b.totalEarnedBeans) || 0) - (Number(a.totalEarnedBeans) || 0)).slice(0, 6);
      const topItems = topPromoters.map((p, i) => ({ label: `${p.nickname || p.userId} · Lv${p.level || 1}`, value: Number(p.totalEarnedBeans) || 0, display: `${p.totalEarnedBeans || 0} 豆`, color: V.palette[i % V.palette.length] }));
      body = `<div class="dash-grid-2">
        <section class="card"><div class="chart-head"><div><h3>推客等级分布</h3><div class="sub">已开通推客 ${promoters.length} 人</div></div></div>
          <div class="chart-body"><div class="chart-flex">${V.donut({ items: levelItems, centerValue: String(promoters.length), centerLabel: '推客总数', size: 152, thickness: 17 })}<div class="viz-legend-list">${levelItems.map(x => `<span class="vl-item"><i style="background:${x.color}"></i><em>${esc(x.label)}</em><b>${x.value} 人 · ${promoters.length ? (x.value / promoters.length * 100).toFixed(0) : 0}%</b></span>`).join('')}</div></div></div>
        </section>
        <section class="card"><div class="chart-head"><div><h3>推客累计金豆 TOP 6</h3><div class="sub">按累计金豆排序</div></div></div>
          <div class="chart-body">${topItems.length ? V.hbars(topItems) : '<div class="empty-mini">暂无推客收益数据</div>'}</div>
        </section>
      </div>` +
        `<div class="card">
          <div class="filter-bar">
            <div class="seg">${[['all', '全部等级'], ['1', 'Lv1'], ['2', 'Lv2'], ['3', 'Lv3']].map(([k, l]) => `<button class="${(F.promoterLevel || 'all') === k ? 'active' : ''}" onclick="extUserSetF('promoterLevel','${k}')">${l}</button>`).join('')}</div>
            <span style="width:6px"></span>
            <input class="input" id="extPromoterKw" style="width:220px" placeholder="搜索推客昵称 / 用户ID / 手机" value="${escAttr(F.promoterKw)}" onkeydown="if(event.key==='Enter')extPromoterSearch()">
            <button class="btn" onclick="extPromoterSearch()">搜索</button>
            <span class="spacer small muted">${plist.length} / ${promoters.length} 位推客</span>
          </div>
          ${plist.length ? H.table(['推客', '等级 / 身份', '手机', '有效订单', '累计金豆', '专属佣金', '操作'], plist.map(p => H.tr([
            `<div class="cell-user">${V.avatar(p.nickname || p.userId, { size: 30 })}<div class="cu-main"><div class="cu-name">${esc(p.nickname || p.userId || p.id)}</div><div class="cu-sub">${esc(p.userId || p.id)}</div></div></div>`,
            `Lv${p.level || 1}${p.isLeader ? ' ' + H.badge('团长', 'warn') : ''}${p.role === 'region_agent' ? ' ' + H.badge('区域代理', 'purple') : ''}`,
            `<span class="small">${esc(p.phoneMask || '—')}</span>`,
            String(p.validOrders || p.orders || 0),
            `<span class="strong">${p.totalEarnedBeans || p.totalEarned || 0}</span>`,
            p.commissionOverride ? H.badge('已设置', 'warn') : '<span class="muted">默认</span>',
            `<button class="btn sm" onclick="adminOpenUserDetail('${escAttr(p.userId || p.id)}')">详情</button> <button class="btn sm" onclick="adminEditPromoterLevel('${escAttr(p.userId || p.id)}',${Number(p.level) || 1})">调级</button> <button class="btn sm" onclick="adminEditCommissionOverride('${escAttr(p.userId || p.id)}','${escAttr(p.nickname || '')}')">专属佣金</button>`
          ]))) : '<div class="empty-mini">没有符合条件的推客</div>'}
        </div>`;
    } else if (tab === 'leaders') {
      const cards = leaders.map(l => `<div class="card" style="padding:14px 16px;margin-bottom:0">
        <div style="display:flex;gap:11px;align-items:center">${V.avatar(l.nickname || l.userId, { size: 38 })}<div style="min-width:0"><div style="font-weight:650;font-size:13px">${esc(l.nickname || l.userId)}</div><div class="small muted">Lv${l.level || 3} · ${esc(l.teamName || l.teamId || '未建团')}</div></div><span style="margin-left:auto">${H.badge(l.leaderStatus || '—', l.leaderStatus === 'active' ? 'ok' : 'warn')}</span></div>
        <div style="display:flex;gap:14px;margin-top:11px;font-size:11.5px;color:#65748b;align-items:center"><span>成员 <b style="color:#172033">${l.members || 0}</b> 人</span><span>订单 <b style="color:#172033">${l.orders || 0}</b> 单</span><span>到期 <b style="color:${l.roleExpireAt && l.roleExpireAt > Date.now() ? '#172033' : '#c0392b'}">${esc(l.expireDateText || '未设置')}</b></span><button class="btn sm" style="margin-left:auto" onclick="extGrantLeader('${escAttr(l.userId)}',${Number(l.roleExpireAt) || 0})">设置期限</button></div>
      </div>`).join('');
      const appRows = applies.map(a => H.tr([
        `<span class="strong">${esc(a.userId || a.nickname || a.id)}</span><div class="cu-sub">${esc(a.id || '')}</div>`,
        `<span class="small">${esc(a.teamName || a.reason || '团长入驻申请')}</span>`,
        H.badge(a.status || '待审', a.status === 'approved' ? 'ok' : 'warn'),
        `<span class="small">${dt(a.createdAt)}</span>`
      ]));
      body = `<div class="notice blue">团长开通：用户联系客服付费后，由管理员在「用户管理」找到账号开通团长并设置到期日期（本页也可按用户 ID 直接开通）；团队与团员在小程序推客中心「团长中心 / 我的团队」查看。停用、冻结、取消仍在本页或角色申请审核中处理。<button class="btn sm" style="margin-left:10px" onclick="extGrantLeader('')">按用户 ID 开通团长</button></div>` +
        `<div class="card"><div class="card-h"><h3>在营团长</h3><span class="sub">共 ${leaders.length} 人</span><div class="right"><button class="btn sm" onclick="go('role-applications','m13')">角色申请审核</button></div></div><div class="card-b">${cards ? `<div class="grid-3" style="margin-bottom:0">${cards}</div>` : '<div class="empty-mini">暂无团长</div>'}</div></div>` +
        `<div class="card"><div class="card-h"><h3>团长入驻申请</h3><span class="sub">待审 ${pendingApplies} 条 · 共 ${applies.length} 条</span></div>${applies.length ? H.table(['申请用户', '团队 / 说明', '状态', '申请时间'], appRows) : '<div class="empty-mini">暂无历史团长入驻申请</div>'}</div>`;
    } else if (tab === 'invites') {
      const ikw = String(F.inviteKw || '').trim().toLowerCase();
      const list = invites.filter(r => !ikw || `${r.inviterId || ''} ${r.inviteeId || ''}`.toLowerCase().includes(ikw));
      body = `<div class="notice blue">邀请关系说明：好友点击专属分享链接 / 邀请码后建立绑定，15 天内未下单自动解绑；当前共加载最近 ${invites.length} 条关系。</div>` +
        `<div class="card"><div class="filter-bar">
          <input class="input" id="extInviteKw" style="width:260px" placeholder="搜索邀请人 / 被邀请人 UID" value="${escAttr(F.inviteKw)}" onkeydown="if(event.key==='Enter')extInviteSearch()">
          <button class="btn" onclick="extInviteSearch()">搜索</button>
          <span class="spacer small muted">${list.length} / ${invites.length} 条</span>
        </div>${H.table(['邀请人', '被邀请人', '关系状态', '绑定时间'], list.slice(0, 100).map(r => H.tr([
          `<span class="mask">${esc(r.inviterId || '—')}</span>`,
          `<span class="mask">${esc(r.inviteeId || '—')}</span>`,
          H.badge(r.status === 'active' ? '生效中' : (r.status || '—'), r.status === 'active' ? 'ok' : 'warn'),
          `<span class="small">${dt(r.createdAt)}</span>`
        ])))}</div>`;
    } else {
      const total = report.reduce((s, p) => s + (Number(p.buyerBeans) || 0) + (Number(p.shareBeans) || 0) + (Number(p.leaderBeans) || 0), 0);
      const sumBuyer = report.reduce((s, p) => s + (Number(p.buyerBeans) || 0), 0);
      const sumShare = report.reduce((s, p) => s + (Number(p.shareBeans) || 0), 0);
      const sumLeader = report.reduce((s, p) => s + (Number(p.leaderBeans) || 0), 0);
      const comp = [{ label: '自购返现', value: sumBuyer, color: '#e6492d' }, { label: '分享佣金', value: sumShare, color: '#3b7bff' }, { label: '团长奖励', value: sumLeader, color: '#12a06a' }];
      const rankItems = report.slice(0, 8).map((p, i) => ({ label: `${p.nickname || p.userId} · Lv${p.level || 1}${p.isLeader ? ' 团长' : ''}`, value: (Number(p.buyerBeans) || 0) + (Number(p.shareBeans) || 0) + (Number(p.leaderBeans) || 0), display: `${(Number(p.buyerBeans) || 0) + (Number(p.shareBeans) || 0) + (Number(p.leaderBeans) || 0)} 豆`, color: V.palette[i % V.palette.length] }));
      body = `<div class="dash-grid-3">
        <section class="card"><div class="chart-head"><div><h3>金豆收益构成</h3><div class="sub">自购 / 分享 / 团长奖励</div></div></div>
          <div class="chart-body"><div class="chart-flex">${V.donut({ items: comp, centerValue: total + ' 豆', centerLabel: '累计发放', size: 150, thickness: 17 })}<div class="viz-legend-list">${comp.map(x => `<span class="vl-item"><i style="background:${x.color}"></i><em>${x.label}</em><b>${x.value} 豆 · ${total ? (x.value / total * 100).toFixed(0) : 0}%</b></span>`).join('')}</div></div></div>
        </section>
        <section class="card" style="grid-column:span 2"><div class="chart-head"><div><h3>推客收益 TOP 8</h3><div class="sub">共 ${report.length} 位有收益推客</div></div></div>
          <div class="chart-body">${rankItems.length ? V.hbars(rankItems) : '<div class="empty-mini">暂无收益数据</div>'}</div>
        </section>
      </div>
      <div class="card">${H.table(['排名', '推客', '等级 / 身份', '自购金豆', '分享金豆', '团长奖励', '合计'], report.slice(0, 20).map((p, i) => {
        const t = (Number(p.buyerBeans) || 0) + (Number(p.shareBeans) || 0) + (Number(p.leaderBeans) || 0);
        return H.tr([
          `<span class="rk ${i < 3 ? 'top' : ''}" style="display:inline-grid;width:20px;height:20px;border-radius:6px;background:${i < 3 ? '#fff1ec' : '#f1f4f9'};color:${i < 3 ? '#d6452a' : '#64748b'};font-size:10px;place-items:center;font-weight:700">${i + 1}</span>`,
          `<div class="cell-user">${V.avatar(p.nickname || p.userId, { size: 28 })}<div class="cu-main"><div class="cu-name">${esc(p.nickname || p.userId)}</div><div class="cu-sub">${esc(p.userId)}</div></div></div>`,
          `Lv${p.level || 1}${p.isLeader ? ' ' + H.badge('团长', 'warn') : ''}`,
          String(p.buyerBeans || 0), String(p.shareBeans || 0), String(p.leaderBeans || 0),
          `<span class="strong">${t} 豆</span>`
        ]);
      }))}</div>`;
    }

    return H.head('用户与推客', '用户、推客、团长、邀请关系与收益一站式管理 · 身份与风控状态清晰可查', [
      `<button class="btn" onclick="AdminLive.refresh()">刷新数据</button>`
    ]) +
      H.notice('身份可手动设置：用户列表每行可直接「开通推客/调级」「开通团长」「开通区域代理」；推客调级未开通时会自动开通推客；开通区域代理会按城市等级匹配方案、自动生成区域经理管理端账号（初始账号密码在开通成功弹窗中展示）。', 'blue') +
      `<div class="dash-kpis">
        <div class="dkpi tone-red"><div class="dkpi-top"><span class="dkpi-ico">户</span><span>注册用户</span></div><div class="dkpi-val">${L.data.usersTotal || all.length}<small>人</small></div><div class="dkpi-foot">已加载 ${all.length} 人明细</div></div>
        <div class="dkpi tone-blue"><div class="dkpi-top"><span class="dkpi-ico">推</span><span>推客总数</span></div><div class="dkpi-val">${L.data.promotersTotal || promoters.length}<small>人</small></div><div class="dkpi-foot">Lv3 ${promoters.filter(p => Number(p.level) === 3).length} 人 · Lv2 ${promoters.filter(p => Number(p.level) === 2).length} 人</div></div>
        <div class="dkpi tone-purple"><div class="dkpi-top"><span class="dkpi-ico">团</span><span>团长 / 待审申请</span></div><div class="dkpi-val">${leaders.length}<small>人</small></div><div class="dkpi-foot">待审申请 ${pendingApplies} 条</div></div>
        <div class="dkpi tone-amber"><div class="dkpi-top"><span class="dkpi-ico">豆</span><span>推客累计金豆</span></div><div class="dkpi-val">${totalBeans}<small>豆</small></div><div class="dkpi-foot">收益排行 ${report.length} 人 · 风控受限 ${all.filter(u => ['frozen', 'banned'].includes(u.riskStatus)).length} 人</div></div>
      </div>` +
      `<div style="background:#fff;border:1px solid var(--line);border-radius:14px;margin-bottom:16px;padding:4px 10px 0">${tabsHtml}</div>` + body;
  }

  RENDER['us-list'] = renderUsers;
  RENDER['us-promoters'] = () => { if (Ext.f.userTab === 'all' || !Ext.f.userTab) Ext.f.userTab = 'promoters'; return renderUsers(); };

  window.extUserTab = function (tab) { Ext.f.userTab = tab; renderPage(); };
  window.extUserSetF = function (key, val) { Ext.f[key] = val; renderPage(); };
  window.extUserSearch = function () { const el = document.getElementById('extUserKw'); Ext.f.userKw = el ? el.value.trim() : ''; renderPage(); };
  window.extUserReset = function () { Object.assign(Ext.f, { userKw: '', userRisk: 'all', userOpened: '', userRole: 'all' }); renderPage(); };
  window.extPromoterSearch = function () { const el = document.getElementById('extPromoterKw'); Ext.f.promoterKw = el ? el.value.trim() : ''; renderPage(); };
  window.extInviteSearch = function () { const el = document.getElementById('extInviteKw'); Ext.f.inviteKw = el ? el.value.trim() : ''; renderPage(); };

  RENDER['us-promoters'] = function () { return renderUsers(); };

  /* 更美观的用户详情抽屉（保留原 adminOpenUserDetail 能力并增强展示） */
  window.adminOpenUserDetail = async function (id) {
    try {
      const d = await AdminAPI.getUser(id);
      const u = d.user || {};
      const role = roleOf(u);
      const risk = u.riskStatus || 'normal';
      const beans = d.beans || {};
      const cash = d.cash || {};
      const stats = d.stats || {};
      const head = `<div style="display:flex;align-items:center;gap:12px;margin-bottom:14px">${V.avatar(u.nickname || u.id, { size: 46 })}<div style="min-width:0"><div style="font-size:15px;font-weight:700">${esc(u.nickname || '未设置昵称')}</div><div class="small muted">${esc(u.id)} · ${esc(u.phoneMask || '未绑定')}</div></div><div style="margin-left:auto;display:flex;gap:6px;flex-wrap:wrap">${H.badge(ROLE_LABEL[role] || role, ROLE_BADGE[role] || 'off')}${u.opened ? H.badge('Lv' + (u.level || 1), 'info') : ''}${H.badge(RISK_LABEL[risk] || risk, risk === 'normal' ? 'ok' : 'danger')}</div></div>`;
      const metric = (k, v, d2) => `<div class="dkpi" style="padding:11px 13px"><div class="dkpi-top" style="font-size:10.5px">${esc(k)}</div><div class="dkpi-val" style="font-size:18px;margin-top:4px">${v}</div><div class="dkpi-foot">${esc(d2 || '')}</div></div>`;
      const cards = `<div style="display:grid;grid-template-columns:repeat(2,1fr);gap:9px;margin-bottom:14px">
        ${metric('可用金豆', beans.availableBeans != null ? beans.availableBeans + ' 豆' : '未开通', `待结算 ${beans.pendingBeans || 0} · 累计 ${beans.totalEarnedBeans || 0}`)}
        ${metric('现金余额', cash.availableYuan != null ? '¥' + cash.availableYuan : '未开通', `冻结 ¥${cash.frozenYuan || '0.00'} · 累计提现 ¥${cash.totalWithdrawnYuan || '0.00'}`)}
        ${metric('累计订单', stats.orders || 0, `已结算 ${stats.creditedOrders || 0} 单`)}
        ${metric('邀请 / 团队', `${stats.directInvitees || 0} 人`, `${u.teamId ? '已入团' : '未入团'}${u.serviceCity ? ' · ' + u.serviceCity : ''}`)}
      </div>`;
      const kv = H.kv([
        ['实名认证', u.realNameVerified ? `已实名 ${esc(u.realNameMask || '')}` : '未实名'],
        ['身份证', esc(u.idNumberMask || '—')],
        ['等级 / 身份', `Lv${u.level || 1} · ${ROLE_LABEL[role] || role}${u.isLeader && role !== 'leader' ? ' · 团长(' + esc(u.leaderStatus || '') + ')' : ''}`],
        ['团队 / 邀请人', `${u.teamId ? `<span class="mask">${esc(u.teamId)}</span>` : '未入团'} / ${u.inviterId ? `<span class="mask">${esc(u.inviterId)}</span>` : '无'}`],
        ['城市 / 风险', `${esc(u.city || u.serviceCity || '未知')} / ${esc(RISK_LABEL[risk] || risk)}`],
        ['注册 / 开通推客', `${dt(u.createdAt)} / ${u.promoterActivatedAt ? dt(u.promoterActivatedAt) : '未开通'}`],
        ['团长期限', u.isLeader ? (u.roleExpireAt ? `${dt(u.roleExpireAt)}（${u.roleSource === 'admin_grant' ? '管理端开通' : '申请开通'}）` : '未设置到期时间') : '未开通团长'],
        ['收益流水 / 提现', `${stats.profitFlows || 0} 条 / ${stats.withdraws || 0} 笔`]
      ]);
      openDrawer('用户详情 · ' + (u.nickname || u.id), head + cards + `<div class="card"><div class="card-h"><h3>账户信息</h3></div><div class="card-b">${kv}</div></div>` +
        `<div class="card"><div class="card-h"><h3>最近订单</h3><span class="sub">${(d.recentOrders || []).length} 笔</span></div>${H.table(['订单号', '状态', '实付', '时间'], (d.recentOrders || []).slice(0, 8).map(o => H.tr([esc(o.orderNo || o.id), H.badge(o.status || '—', 'off'), yuan(o.payAmount), dt(o.createdAt)])))}</div>` +
        `<div class="card"><div class="card-h"><h3>最近收益流水</h3><span class="sub">${(d.recentFlows || []).length} 条</span></div>${H.table(['类型', '金豆', '金额', '时间'], (d.recentFlows || []).slice(0, 10).map(f => H.tr([esc(f.type || ''), String(f.beans || 0), yuan(Number(f.amountCents || 0) / 100), dt(f.createdAt)])))}</div>`,
        `<button class="btn ghost" onclick="closeDrawer()">关闭</button>` + identityActions(u) +
        (risk === 'normal' ? `<button class="btn danger" onclick="closeDrawer();adminUserRisk('${escAttr(u.id)}','freeze')">冻结账号</button>` : `<button class="btn" onclick="closeDrawer();adminUserRisk('${escAttr(u.id)}','${risk === 'banned' ? 'unban' : 'unfreeze'}')">解除限制</button>`));
    } catch (e) { alert('加载用户失败：' + ((e && e.message) || e)); }
  };

  /* 管理端直接开通 / 续期团长：客服确认收款后，按账号开通并设置到期日期 */
  window.extGrantLeader = function (userId, currentExpireAt) {
    let uid = String(userId || '').trim();
    if (!uid) {
      const input = window.prompt('请输入要开通团长的用户 ID（可在用户管理中复制）：', '');
      if (!input) return;
      uid = input.trim();
    }
    const base = currentExpireAt ? new Date(Number(currentExpireAt)) : new Date(Date.now() + 365 * 86400000);
    const p = n => String(n).padStart(2, '0');
    const def = `${base.getFullYear()}-${p(base.getMonth() + 1)}-${p(base.getDate())}`;
    const dateInput = window.prompt('设置团长权限到期日期（YYYY-MM-DD，到期后自动暂停团长权益）：', def);
    if (!dateInput) return;
    const expireDate = dateInput.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(expireDate)) { alert('日期格式应为 YYYY-MM-DD'); return; }
    const teamInput = window.prompt('团队名称（可留空，默认沿用现有团队名或“昵称的团队”）：', '');
    if (teamInput === null) return;
    const payload = { expireDate, teamName: teamInput.trim(), reason: '客服确认收款后管理端开通团长' };
    window.AdminAPI.grantLeader(uid, payload).then(res => {
      toast(`团长已开通，有效期至 ${res.expireText}`);
      return refreshAfterRoleChange();
    }).catch(e => {
      if (e && e.cancelled) return;
      alert('操作失败：' + ((e && e.message) || e));
    });
  };

  /* 管理端直接开通 / 续期区域代理：自动识别城市等级、按方案设置有效期，并生成区域经理管理端账号 */
  window.extGrantRegionAgent = function (userId, cityHint) {
    let uid = String(userId || '').trim();
    if (!uid) {
      const input = window.prompt('请输入要开通区域代理的用户 ID（可在用户管理中复制）：', '');
      if (!input) return;
      uid = input.trim();
    }
    const cityInput = window.prompt('请输入授权城市名称（可一次添加多个城市，用逗号、顿号或分号分隔，如：南京市、苏州市；城市等级将按平台标准自动识别）：', cityHint || '');
    if (!cityInput || !cityInput.trim()) return;
    const cityNames = cityInput.split(/[,，、;；\s]+/).map(s => s.trim()).filter(Boolean);
    if (!cityNames.length) return;
    const base = new Date(Date.now() + 365 * 86400000);
    const p = n => String(n).padStart(2, '0');
    const def = `${base.getFullYear()}-${p(base.getMonth() + 1)}-${p(base.getDate())}`;
    const dateInput = window.prompt('设置本次授权城市有效期到期日期（YYYY-MM-DD）：', def);
    if (!dateInput) return;
    const expireDate = dateInput.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(expireDate)) { alert('日期格式应为 YYYY-MM-DD'); return; }
    const reason = window.prompt('开通原因（可留空，默认：客服确认收款后管理端开通区域代理）', '');
    if (reason === null) return;
    const payload = { cityNames, cityName: cityNames.join('、'), expireDate, reason: reason.trim() };
    window.AdminAPI.grantRegionAgent(uid, payload).then(res => {
      const pa = res.partnerAccount || {};
      let msg = `区域代理已开通：${res.cityName}（${res.cityLevelLabel || res.cityLevel}），有效期至 ${res.expireText}`;
      if (pa.username) msg += `\n区域经理管理端账号：${pa.username}`;
      if (pa.initialPassword) msg += `\n初始密码：${pa.initialPassword}（首次登录需修改密码，用户端区域代理页也可查看复制）`;
      else if (pa.existing) msg += '\n管理端账号已存在，已同步新增城市，沿用原账号密码';
      alert(msg);
      toast('区域代理已开通');
      return refreshAfterRoleChange();
    }).catch(e => {
      if (e && e.cancelled) return;
      alert('操作失败：' + ((e && e.message) || e));
    });
  };
})();
