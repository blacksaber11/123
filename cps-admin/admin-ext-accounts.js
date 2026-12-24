/* 管理端扩展 - 账号：合作伙伴账号、平台账号管理、修改我的密码 */
(function () {
  'use strict';
  const Ext = window.AdminExt;
  const dText = window.extDText;
  const bd = window.extBd, loadingCard = window.extLoadingCard;

  function statusCell(a) {
    const st = a.status === 'active' ? bd('启用', 'ok') : bd('停用', 'danger');
    const extra = a.mustChangePassword ? ` ${bd('待首次改密', 'warn')}` : '';
    const reason = a.status !== 'active' && a.disabledReason ? `<div class="small muted">${esc(a.disabledReason)}</div>` : '';
    return st + extra + reason;
  }

  function actionButtons(a, testable) {
    const btns = [];
    if (Ext.can('accounts:write')) {
      btns.push(`<button class="btn sm" onclick="extResetPwd('${escAttr(a.id)}','${escAttr(a.username)}')">重置密码</button>`);
      btns.push(a.status === 'active'
        ? `<button class="btn sm danger" onclick="extToggleAccount('${escAttr(a.id)}','disabled')">停用</button>`
        : `<button class="btn sm" onclick="extToggleAccount('${escAttr(a.id)}','active')">启用</button>`);
      if (testable) btns.push(`<button class="btn sm" onclick="extTestLogin('${escAttr(a.id)}')">测试登录</button>`);
    }
    if (Ext.can('accounts:read')) btns.push(`<button class="btn sm" onclick="extAccountSessions('${escAttr(a.id)}')">会话</button>`);
    return btns.join(' ') || '<span class="muted">—</span>';
  }

  /* ================= 合作伙伴账号 ================= */
  RENDER['acc-partners'] = () => {
    Ext.ensure('acc-partners');
    if (!Ext.data.partners) return loadingCard('合作伙伴账号');
    const F = Ext.f;
    const all = Ext.data.partners;
    const candidates = Ext.data.candidates || [];
    const items = all.filter(a => {
      if (F.partnerStatus && a.status !== F.partnerStatus) return false;
      if (F.partnerKw) {
        const kw = F.partnerKw.toLowerCase();
        if (!`${a.username} ${a.name} ${a.orgName} ${a.cityName} ${a.partnerRole}`.toLowerCase().includes(kw)) return false;
      }
      return true;
    });
    const rows = items.map(a => H.tr([
      `<span class="strong">${esc(a.username)}</span><div class="small muted">${esc(a.name || '')}</div>`,
      `${esc(a.partnerRoleLabel || a.roleLabel || '')}`,
      `${esc(a.orgName || '—')}${a.cityName ? `<div class="small muted">${esc(a.cityName)}</div>` : ''}`,
      statusCell(a),
      `<span class="small">${esc(a.expireText || '—')}</span>`,
      `<span class="small">${esc(a.lastLoginAt ? dText(a.lastLoginAt) : '从未登录')}</span>`,
      `<span class="small muted">${esc(dText(a.createdAt))}</span>`,
      actionButtons(a, true)
    ]));
    const candOpts = candidates.filter(c => c.role === 'region_agent' || c.partnerRole === 'region_agent').map(c => {
      const cityLabel = c.cityCount > 1 ? ` · ${c.cityCount} 个城市：${c.cityName || ''}` : (c.cityName ? ' · ' + c.cityName : '');
      return `<option value="${escAttr('region_agent|' + c.userId)}">${esc(c.nickname || c.userId)}（${esc(c.userId)}）${esc(cityLabel)}${c.expired ? '（已到期）' : ''}</option>`;
    }).join('');
    const createCard = Ext.can('partners:write')
      ? H.card('生成区域代理账号',
          `<div class="filters" style="border:0;padding:0;background:transparent">
            <select class="select" id="pt_cand" style="min-width:340px">${candOpts || '<option value="">暂无可生成账号的区域代理（可输入用户ID直接生成）</option>'}</select>
            <input class="input" id="pt_uid" placeholder="或直接输入用户ID" style="width:180px">
            <button class="btn primary" onclick="extGeneratePartner()">生成账号（随机初始密码）</button>
            <button class="btn" onclick="extReloadPartnerCandidates()">刷新候选</button>
          </div>
          <div class="small muted" style="margin-top:8px">一个账号即可管理该用户全部代理城市；仅区域代理拥有独立管理端（入口 partner.html）。生成后初始密码同时展示给平台并写入用户端「区域代理」页，用户可复制账号密码直接登录，首次登录强制改密。</div>`)
      : '';
    const nowMs = Date.now();
    const expiring = all.filter(a => a.status === 'active' && a.expireAt && Number(a.expireAt) > nowMs && Number(a.expireAt) - nowMs <= 30 * 86400000).length;
    const expired = all.filter(a => a.status === 'active' && a.expireAt && Number(a.expireAt) <= nowMs).length;
    return H.head('区域代理账号', '区域代理商管理端账号 · 独立入口 partner.html，接口独立 /api/partner/*', [
      `<button class="btn" onclick="AdminExt.reload('acc-partners')">刷新</button>`
    ]) +
      H.notice('仅区域代理拥有独立管理端账号，只能访问本组织数据（员工、员工订单与贡献、城市经营 KPI、提现）；提现由区域代理输入登录密码确认，与小程序共用同一余额与提现记录。重置密码 / 停用启用直接生效并写入审计日志。', 'blue') +
      createCard +
      H.kpis([
        ['区域代理账号', all.length, `启用 ${all.filter(a => a.status === 'active').length}`],
        ['30 天内到期', expiring, '续费提醒跟进'],
        ['已到期账号', expired, '需续费或停用'],
        ['待首次改密', all.filter(a => a.mustChangePassword).length, '首次登录强制修改']
      ]) +
      H.card('', H.filters([
        `<select class="select" onchange="extSetF('partnerStatus', this.value)"><option value="">全部状态</option><option value="active" ${F.partnerStatus === 'active' ? 'selected' : ''}>启用</option><option value="disabled" ${F.partnerStatus === 'disabled' ? 'selected' : ''}>停用</option></select>`,
        `<input class="input" style="width:220px" placeholder="账号 / 姓名 / 组织 / 城市" value="${escAttr(F.partnerKw)}" onchange="extSetF('partnerKw', this.value)">`
      ]) + H.table(['账号', '角色', '所属组织', '状态', '授权到期', '最近登录', '创建时间', '操作'], rows.length ? rows : [`<tr><td colspan="8" style="text-align:center;color:#8a96aa">暂无区域代理账号</td></tr>`]), { plain: true, sub: `筛选结果 ${items.length} / ${all.length} 个` });
  };

  window.extGeneratePartner = function (presetUserId) {
    let partnerRole = 'region_agent';
    let userId = String(presetUserId || '').trim();
    if (!userId) {
      const typed = String((document.getElementById('pt_uid') || {}).value || '').trim();
      const val = String((document.getElementById('pt_cand') || {}).value || '');
      if (typed) { userId = typed; }
      else if (val) { [partnerRole, userId] = val.split('|'); }
      else { toast('请选择区域代理或输入用户ID'); return; }
    }
    window.AdminAPI.createPartner({ partnerRole, userId }).then(res => {
      const a = res && res.account;
      if (res && res.initialPassword) {
        window.alert(`区域代理账号已生成！\n登录账号：${a ? a.username : ''}\n初始密码：${res.initialPassword}\n登录入口：${new URL('partner.html', location.href).href}\n（用户端「区域代理」页也会显示账号密码，可直接复制登录）\n首次登录需修改密码（请立即转交区域代理）。`);
      } else {
        window.alert(`该合作伙伴已有账号：${a ? a.username : ''}（未重置密码，已同步最新代理城市）`);
      }
      Ext.reload('acc-partners');
    }).catch(e => alert('生成失败：' + ((e && e.message) || e)));
  };

  window.extReloadPartnerCandidates = function () {
    Ext.data.candidates = null;
    Ext.loaded['acc-partners'] = false;
    Ext.reload('acc-partners');
  };

  window.extResetPwd = function (id, username) {
    const newPwd = window.prompt(`重置账号「${username}」密码\n请输入新密码（8 位以上含字母和数字，留空自动生成）：`, '');
    if (newPwd === null) return;
    const payload = {};
    if (newPwd.trim()) payload.password = newPwd.trim();
    window.AdminAPI.resetAccountPassword(id, payload).then(res => {
      window.alert(`密码已重置，所有旧会话已失效。\n新密码：${res.initialPassword}\n请转交账号使用人，首次登录需修改密码。`);
      Ext.reload(activePage);
    }).catch(e => { if (!(e && e.cancelled)) alert('重置失败：' + ((e && e.message) || e)); });
  };

  window.extToggleAccount = function (id, status) {
    let reason = '';
    if (status === 'disabled') {
      reason = window.prompt('请输入停用原因（必填）：', '');
      if (!reason || !reason.trim()) return;
    } else if (!window.confirm('确认启用该账号？')) return;
    window.AdminAPI.setAccountStatus(id, { status, reason: reason.trim() }).then(() => {
      toast(status === 'disabled' ? '账号已停用' : '账号已启用');
      Ext.reload(activePage);
    }).catch(e => { if (!(e && e.cancelled)) alert('操作失败：' + ((e && e.message) || e)); });
  };

  window.extTestLogin = function (id) {
    window.AdminAPI.testAccountLogin(id).then(res => {
      window.alert(`测试登录成功（合作伙伴账号）\n账号：${res.user && res.user.username}\n有效期：${res.ttlMinutes} 分钟\n令牌：${String(res.token || '').slice(0, 16)}…\n说明：测试会话仅可访问本组织数据，并写入审计日志。`);
    }).catch(e => alert('测试登录失败：' + ((e && e.message) || e)));
  };

  window.extAccountSessions = function (id) {
    window.AdminAPI.accountSessions(id).then(res => {
      const items = (res && res.items) || [];
      const rows = items.map(s => H.tr([
        `<span class="small">${esc(s.id)}</span>`,
        `<span class="small">${esc(dText(s.createdAt))}</span>`,
        `<span class="small">${esc(dText(s.expiresAt))}</span>`,
        s.revokedAt ? bd('已失效', 'off') : bd('有效', 'ok'),
        `<span class="small muted">${esc(s.ip || '—')}</span>`,
        `<span class="small muted">${esc((s.userAgent || '').slice(0, 60))}</span>`
      ]));
      openDrawer('会话记录 · ' + ((res && res.account && res.account.username) || id), rows.length ? H.table(['会话', '创建', '过期', '状态', 'IP', '设备'], rows) : '<div class="notice blue">暂无会话记录</div>', `<button class="btn ghost" onclick="closeDrawer()">关闭</button>`);
    }).catch(e => alert('加载会话失败：' + ((e && e.message) || e)));
  };

  /* ================= 平台账号管理 ================= */
  RENDER['acc-platform'] = () => {
    Ext.ensure('acc-platform');
    if (!Ext.data.accounts) return loadingCard('平台账号管理');
    const F = Ext.f;
    const all = Ext.data.accounts;
    const me = (window.AdminAPI && AdminAPI.user) || {};
    const items = all.filter(a => {
      if (F.accStatus && a.status !== F.accStatus) return false;
      if (F.accKw) {
        const kw = F.accKw.toLowerCase();
        if (!`${a.username} ${a.name} ${a.roleLabel}`.toLowerCase().includes(kw)) return false;
      }
      return true;
    });
    const rows = items.map(a => H.tr([
      `<span class="strong">${esc(a.username)}</span><div class="small muted">${esc(a.name || '')}${a.id === me.id ? ' · 当前登录' : ''}</div>`,
      `${esc(a.roleLabel || a.role)}<div class="small muted">${esc(a.role)}</div>`,
      statusCell(a),
      `<span class="small">${esc(a.lastLoginAt ? dText(a.lastLoginAt) : '从未登录')}</span>`,
      `<span class="small muted">${esc(dText(a.createdAt))}</span>`,
      `<span class="small">${esc(a.note || '—')}</span>`,
      actionButtons(a, false)
    ]));
    const createCard = Ext.can('accounts:write')
      ? H.card('生成平台账号',
          `<div class="grid-2 even" style="margin-bottom:0">
          <div class="field"><label>角色（不可生成超级管理员）</label><select class="select" id="acc_role">
            <option value="ops">运营</option><option value="finance">财务</option><option value="service">客服</option><option value="risk">风控</option><option value="auditor">审计（只读）</option>
          </select></div>
          <div class="field"><label>登录账号（可选，留空自动生成）</label><input class="input" id="acc_username" placeholder="字母数字下划线，4-20 位"></div>
          <div class="field"><label>姓名 / 备注名</label><input class="input" id="acc_name" placeholder="如：运营专员小王"></div>
          <div class="field"><label>初始密码（可选，留空自动生成）</label><input class="input" id="acc_pwd" type="text" placeholder="8 位以上含字母和数字"></div>
          <div class="field"><label>备注</label><input class="input" id="acc_note" placeholder="可选"></div></div>
          <div style="margin-top:10px"><button class="btn primary" onclick="extCreateAccount()">生成平台账号</button></div>
          <div class="small muted" style="margin-top:8px">新账号默认「待首次改密」，登录后强制修改密码；所有生成与重置写入审计日志。</div>`)
      : '';
    return H.head('平台账号管理', '平台管理员账号（运营 / 财务 / 客服 / 风控 / 审计）· 按 RBAC 权限展示菜单并做服务端校验', [
      `<button class="btn" onclick="AdminExt.reload('acc-platform')">刷新</button>`
    ]) +
      H.notice('平台角色权限：超级管理员全部；运营可管理业务配置、角色与代理、员工、非超管平台账号及合作伙伴账号；财务可审核提现与查看；客服可处理工单与查看/重置合作伙伴账号；风控可看订单与风险处置；审计只读。当前登录角色：' + esc((me.roleLabel || me.role || '—')) + '（' + esc(me.role || '—') + '）。', 'blue') +
      createCard +
      H.card('', H.filters([
        `<select class="select" onchange="extSetF('accStatus', this.value)"><option value="">全部状态</option><option value="active" ${F.accStatus === 'active' ? 'selected' : ''}>启用</option><option value="disabled" ${F.accStatus === 'disabled' ? 'selected' : ''}>停用</option></select>`,
        `<input class="input" style="width:220px" placeholder="账号 / 姓名 / 角色" value="${escAttr(F.accKw)}" onchange="extSetF('accKw', this.value)">`
      ]) + H.table(['账号', '角色', '状态', '最近登录', '创建时间', '备注', '操作'], rows.length ? rows : [`<tr><td colspan="7" style="text-align:center;color:#8a96aa">暂无平台账号</td></tr>`]), { plain: true, sub: `筛选结果 ${items.length} / ${all.length} 个` });
  };

  window.extCreateAccount = function () {
    const role = String((document.getElementById('acc_role') || {}).value || '');
    const username = String((document.getElementById('acc_username') || {}).value || '').trim();
    const name = String((document.getElementById('acc_name') || {}).value || '').trim();
    const password = String((document.getElementById('acc_pwd') || {}).value || '').trim();
    const note = String((document.getElementById('acc_note') || {}).value || '').trim();
    if (!role) { toast('请选择角色'); return; }
    const payload = { role, name: name || undefined, note: note || undefined };
    if (username) payload.username = username;
    if (password) payload.password = password;
    window.AdminAPI.createAccount(payload).then(res => {
      const a = res && res.account;
      window.alert(`平台账号已生成！\n登录账号：${a ? a.username : ''}\n角色：${a ? a.roleLabel : ''}\n初始密码：${res.initialPassword}\n请转交使用人，首次登录需修改密码。`);
      Ext.reload('acc-platform');
    }).catch(e => alert('生成失败：' + ((e && e.message) || e)));
  };

  /* ================= 修改我的密码 ================= */
  RENDER['acc-me'] = () => {
    const u = (window.AdminAPI && AdminAPI.user) || {};
    return H.head('修改我的密码', '修改当前登录账号密码，成功后会注销本账号其他设备的会话', []) +
      H.card('修改密码',
        `<div class="grid-2 even" style="margin-bottom:0">
          <div class="field"><label>当前账号</label><input class="input" value="${escAttr(u.username || '')}" disabled></div>
          <div class="field"><label>角色</label><input class="input" value="${escAttr((u.roleLabel || u.role || ''))}" disabled></div>
          <div class="field"><label>原密码</label><input class="input" id="my_pwd_old" type="password" autocomplete="current-password"></div>
          <div class="field"><label>新密码（8 位以上，含字母和数字）</label><input class="input" id="my_pwd_new" type="password" autocomplete="new-password"></div>
          <div class="field"><label>确认新密码</label><input class="input" id="my_pwd_new2" type="password" autocomplete="new-password"></div>
        </div>
        <div style="margin-top:12px"><button class="btn primary" onclick="extSubmitMyPassword()">确认修改</button></div>`) +
      H.note('密码策略：长度 8~64 位，需同时包含字母与数字；连续输错将临时锁定账号。');
  };

  window.extSubmitMyPassword = function () {
    const oldPassword = String((document.getElementById('my_pwd_old') || {}).value || '');
    const newPassword = String((document.getElementById('my_pwd_new') || {}).value || '');
    const newPassword2 = String((document.getElementById('my_pwd_new2') || {}).value || '');
    if (!oldPassword) { toast('请输入原密码'); return; }
    if (newPassword.length < 8) { toast('新密码至少 8 位'); return; }
    if (newPassword !== newPassword2) { toast('两次输入的新密码不一致'); return; }
    window.AdminAPI.changePassword({ oldPassword, newPassword }).then(() => {
      toast('密码修改成功');
      ['my_pwd_old', 'my_pwd_new', 'my_pwd_new2'].forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });
    }).catch(e => alert('修改失败：' + ((e && e.message) || e)));
  };
})();
