/* 管理端扩展 - 员工：报备审核、员工管理、变更申请与政策 */
(function () {
  'use strict';
  const Ext = window.AdminExt;
  const dText = window.extDText;
  const bd = window.extBd, loadingCard = window.extLoadingCard;

  function orgOptions(selected) {
    const t = Ext.data.orgTargets || { leaders: [], agents: [] };
    const opts = [];
    (t.leaders || []).forEach(o => opts.push({ value: `${o.ownerType}|${o.ownerId}`, label: o.label }));
    (t.agents || []).forEach(o => opts.push({ value: `${o.ownerType}|${o.ownerId}`, label: o.label }));
    return opts.map(o => `<option value="${escAttr(o.value)}" ${selected === o.value ? 'selected' : ''}>${esc(o.label)}</option>`).join('');
  }

  /* ================= 员工报备审核 ================= */
  RENDER['emp-reports'] = () => {
    Ext.ensure('emp-reports');
    if (!Ext.data.reports) return loadingCard('员工报备审核');
    const F = Ext.f;
    const all = Ext.data.reports;
    const policy = Ext.data.policy || {};
    const items = all.filter(r => {
      if (F.repStatus && r.status !== F.repStatus) return false;
      if (F.repKw) {
        const kw = F.repKw.toLowerCase();
        if (!`${r.name} ${r.phoneMask} ${r.ownerTypeLabel} ${r.remark} ${r.orgId}`.toLowerCase().includes(kw)) return false;
      }
      return true;
    });
    const pendingCount = all.filter(r => r.status === 'pending').length;
    const rows = items.map(r => H.tr([
      r.status === 'pending' && Ext.can('employees:write') ? `<input type="checkbox" class="emp-rep-chk" value="${escAttr(r.id)}" style="margin-right:6px">` : '',
      `<span class="strong">${esc(r.phoneMask || '—')}</span><div class="small muted">${esc(r.name || '未填写姓名')} · ${esc(r.id)}</div>`,
      `${esc(r.ownerTypeLabel)}<div class="small muted">组织 ${esc((r.orgId || '').slice(0, 16))}</div>`,
      `<span class="small">${esc(dText(r.createdAt))}</span>`,
      `<span class="small">${esc(r.remark || '—')}</span>`,
      window.extStatusBadge(r.status) + `<div class="small muted">${esc(r.statusLabel)}</div>${r.rejectReason ? `<div class="small muted">原因：${esc(r.rejectReason)}</div>` : ''}`,
      (r.status === 'pending' && Ext.can('employees:write')
        ? `<button class="btn sm" onclick="extApproveReports(['${escAttr(r.id)}'])">通过</button> <button class="btn sm danger" onclick="extRejectReport('${escAttr(r.id)}')">驳回</button>`
        : '<span class="muted">—</span>')
    ]));
    return H.head('员工报备审核', '团长 / 区域代理提交员工报备 · 审核通过后绑定员工身份（未注册手机号转为待认领）', [
      Ext.can('employees:write') && pendingCount ? `<button class="btn primary" onclick="extApproveReportsSelected()">批量通过选中</button>` : '',
      `<button class="btn" onclick="AdminExt.reload('emp-reports')">刷新</button>`
    ]) +
      H.notice(`当前报备政策（旧版报备接口）：${policy.autoApprove ? '自动通过' : '平台人工审核'}。区域代理工作台「上传员工」与平台管理员「上传员工」均为立即生效，不经过此审核。审核 / 上传后已注册用户立即切换为员工模式并隐藏金豆/返利相关展示，未注册手机号将在首次登录匹配手机号时自动认领。`, 'blue') +
      H.kpis([
        ['报备总数', all.length, '最近 200 条'],
        ['待审核', pendingCount, '需平台处理'],
        ['已通过', all.filter(r => r.status === 'approved').length, '已绑定 / 待认领'],
        ['已驳回', all.filter(r => r.status === 'rejected').length, '可重新报备']
      ]) +
      H.card('', H.filters([
        `<select class="select" onchange="extSetF('repStatus', this.value)"><option value="">全部状态</option><option value="pending" ${F.repStatus === 'pending' ? 'selected' : ''}>待审核</option><option value="approved" ${F.repStatus === 'approved' ? 'selected' : ''}>已通过</option><option value="rejected" ${F.repStatus === 'rejected' ? 'selected' : ''}>已驳回</option></select>`,
        `<input class="input" style="width:220px" placeholder="手机号 / 姓名 / 备注 / 组织" value="${escAttr(F.repKw)}" onchange="extSetF('repKw', this.value)">`
      ]) + H.table(['', '员工手机号 / 姓名', '归属组织', '报备时间', '备注', '状态', '操作'], rows.length ? rows : [`<tr><td colspan="7" style="text-align:center;color:#8a96aa">暂无报备记录</td></tr>`]), { plain: true, sub: `筛选结果 ${items.length} / ${all.length} 条` });
  };

  window.extApproveReportsSelected = function () {
    const ids = Array.from(document.querySelectorAll('.emp-rep-chk:checked')).map(el => el.value);
    if (!ids.length) { toast('请先勾选待审核报备记录'); return; }
    window.extApproveReports(ids);
  };
  window.extApproveReports = function (ids) {
    if (!ids || !ids.length) return;
    if (!window.confirm(`确认通过 ${ids.length} 条员工报备？通过后员工身份立即生效。`)) return;
    window.AdminAPI.reviewEmployeeReports({ action: 'approve', ids }).then(res => {
      const list = (res && res.results) || [];
      const pendingClaim = list.filter(x => x.pendingClaim).length;
      window.alert(`已通过 ${list.length} 条报备${pendingClaim ? `，其中 ${pendingClaim} 条为待认领（手机号未注册）` : ''}。`);
      Ext.reload('emp-reports');
    }).catch(e => { if (!(e && e.cancelled)) alert('审核失败：' + ((e && e.message) || e)); });
  };
  window.extRejectReport = function (id) {
    const reason = window.prompt('请填写驳回原因（必填）：', '');
    if (!reason || !reason.trim()) return;
    window.AdminAPI.reviewEmployeeReports({ action: 'reject', ids: [id], reason: reason.trim() }).then(() => {
      toast('已驳回该报备');
      Ext.reload('emp-reports');
    }).catch(e => alert('驳回失败：' + ((e && e.message) || e)));
  };

  /* ================= 员工管理 ================= */
  RENDER['emp-list'] = () => {
    Ext.ensure('emp-list');
    if (!Ext.data.employees) return loadingCard('员工管理');
    const F = Ext.f;
    const all = Ext.data.employees;
    const items = all.filter(e => {
      if (F.empStatus && e.status !== F.empStatus) return false;
      if (F.empType && e.ownerType !== F.empType) return false;
      if (F.empKw) {
        const kw = F.empKw.toLowerCase();
        if (!`${e.nickname} ${e.phoneMask} ${e.name} ${e.orgName} ${e.id}`.toLowerCase().includes(kw)) return false;
      }
      return true;
    });
    const rows = items.map(e => H.tr([
      `<span class="strong">${esc(e.nickname || e.name || '员工')}</span><div class="small muted">${esc(e.phoneMask || '—')} · ${esc(e.id)}</div>`,
      `${esc(e.ownerTypeLabel)}<div class="small muted">${esc(e.orgName || e.orgId || '—')}</div>`,
      window.extStatusBadge(e.status) + `<div class="small muted">${esc(e.statusLabel)}</div>`,
      `¥${esc(e.contributionYuan || '0.00')}<div class="small muted">贡献佣金</div>`,
      `${esc(e.consumptionOrders ?? 0)} / ${esc(e.expandOrders ?? 0)}<div class="small muted">消费单 / 拓展单</div>`,
      `${esc(e.expandUsers ?? 0)} 人<div class="small muted">拓展人数</div>`,
      `<span class="small">${esc(e.boundAt ? dText(e.boundAt) : dText(e.createdAt))}</span>`,
      (Ext.can('employees:write')
        ? `${e.status !== 'unbound' ? `<button class="btn sm danger" onclick="extUnbindEmployee('${escAttr(e.id)}')">解绑</button> <button class="btn sm" onclick="extOpenTransfer('${escAttr(e.id)}')">转组</button> ` : ''}<button class="btn sm danger" onclick="extDeleteEmployee('${escAttr(e.id)}')">删除</button>`
        : '<span class="muted">—</span>')
    ]));
    return H.head('员工管理', '平台管理员可直接上传员工（立即生效）或删除员工；已绑定员工、待认领员工及其消费订单、拓展人数与贡献佣金', [
      Ext.can('employees:write') ? `<button class="btn primary" onclick="extOpenUploadEmployee()">上传员工</button>` : '',
      `<button class="btn" onclick="AdminExt.reload('emp-list')">刷新</button>`
    ]) +
      H.notice('员工 C 端不展示佣金/金豆/拓展/提现；员工消费订单按员工消费贡献比例（默认 35% C）与拓展订单按员工拓展贡献比例（默认 20% C）归集至所属团长/代理，订单退款同步冲正。解绑与转组仅平台管理员可操作，需填写原因。', 'blue') +
      H.kpis([
        ['员工总数', all.length, `已绑定 ${all.filter(e => e.status === 'active').length}`],
        ['待认领', all.filter(e => e.status === 'pending_claim').length, '手机号未注册，登录后自动认领'],
        ['已解绑', all.filter(e => e.status === 'unbound').length, '历史记录保留'],
        ['贡献佣金合计', `¥${(all.reduce((s, e) => s + (Number(e.contributionCents) || 0), 0) / 100).toFixed(2)}`, '已结算有效订单']
      ]) +
      H.card('', H.filters([
        `<select class="select" onchange="extSetF('empStatus', this.value)"><option value="">全部状态</option><option value="active" ${F.empStatus === 'active' ? 'selected' : ''}>已绑定</option><option value="pending_claim" ${F.empStatus === 'pending_claim' ? 'selected' : ''}>待认领</option><option value="unbound" ${F.empStatus === 'unbound' ? 'selected' : ''}>已解绑</option></select>`,
        `<select class="select" onchange="extSetF('empType', this.value)"><option value="">全部组织类型</option><option value="leader" ${F.empType === 'leader' ? 'selected' : ''}>团长</option><option value="region_agent" ${F.empType === 'region_agent' ? 'selected' : ''}>区域代理</option></select>`,
        `<input class="input" style="width:220px" placeholder="昵称 / 手机号 / 组织" value="${escAttr(F.empKw)}" onchange="extSetF('empKw', this.value)">`
      ]) + H.table(['员工', '归属组织', '状态', '贡献佣金', '订单（消费/拓展）', '拓展人数', '绑定时间', '操作'], rows.length ? rows : [`<tr><td colspan="8" style="text-align:center;color:#8a96aa">暂无员工记录</td></tr>`]), { plain: true, sub: `筛选结果 ${items.length} / ${all.length} 人` });
  };

  window.extOpenUploadEmployee = function () {
    const opts = orgOptions('');
    if (!opts) { alert('暂无可归入的生效组织（团长团队 / 区域代理）'); return; }
    openDrawer('上传员工',
      `<div class="notice blue" style="margin-bottom:10px">上传后立即生效：已注册手机号直接绑定为员工并切换员工模式；未注册手机号转为「待认领」，首次登录匹配手机号自动认领。</div>
       <div class="field" style="margin-bottom:10px"><label>归属组织（必选）</label><select class="select" id="emp_up_owner">${opts}</select></div>
       <div class="field" style="margin-bottom:10px"><label>员工手机号（换行 / 逗号 / 空格分隔，最多 100 个/次）</label><textarea class="input" id="emp_up_phones" style="height:96px" placeholder="13800000000&#10;13900000000"></textarea></div>
       <div class="grid-2 even" style="margin-bottom:10px">
         <div class="field"><label>员工姓名（可选）</label><input class="input" id="emp_up_name" maxlength="20"></div>
         <div class="field"><label>备注（可选）</label><input class="input" id="emp_up_remark" maxlength="100"></div>
       </div>
       <div class="small muted">团长 / 区域代理账号不可作为员工；同一手机号仅可归属一个组织；已归属其他组织的员工需先解绑或转组。</div>`,
      `<button class="btn ghost" onclick="closeDrawer()">取消</button><button class="btn primary" onclick="extSubmitUploadEmployee()">确认上传并生效</button>`);
  };
  window.extSubmitUploadEmployee = function () {
    const owner = String((document.getElementById('emp_up_owner') || {}).value || '');
    const phones = String((document.getElementById('emp_up_phones') || {}).value || '').trim();
    const name = String((document.getElementById('emp_up_name') || {}).value || '').trim();
    const remark = String((document.getElementById('emp_up_remark') || {}).value || '').trim();
    if (!owner) { toast('请选择归属组织'); return; }
    if (!phones) { toast('请填写员工手机号'); return; }
    const [ownerType, ownerId] = owner.split('|');
    window.AdminAPI.uploadEmployees({ ownerType, ownerId, phones, name: name || undefined, remark: remark || undefined }).then(res => {
      const created = (res && res.created) || [], skipped = (res && res.skipped) || [];
      let msg = `已上传 ${created.length} 名员工并立即生效`;
      if (skipped.length) msg += `\n跳过 ${skipped.length} 条：\n` + skipped.slice(0, 10).map(s => `${s.phoneMask}：${s.reason}`).join('\n');
      window.alert(msg);
      closeDrawer();
      Ext.reload('emp-list');
    }).catch(e => { if (!(e && e.cancelled)) alert('上传失败：' + ((e && e.message) || e)); });
  };
  window.extDeleteEmployee = function (id) {
    const e = (Ext.data.employees || []).find(x => x.id === id);
    if (!e) return;
    if (!window.confirm(`确认删除员工「${e.nickname || e.name || e.phoneMask}」？\n删除后将解除其员工身份（恢复正常小程序视图）并删除员工记录；历史订单贡献快照保留，此操作不可恢复。`)) return;
    const reason = window.prompt('请输入删除原因（选填，写入审计日志）：', '平台管理员删除');
    if (reason === null) return;
    window.AdminAPI.deleteEmployee(id, { reason: String(reason || '').trim() }).then(() => {
      toast('员工已删除');
      Ext.reload('emp-list');
    }).catch(err => { if (!(err && err.cancelled)) alert('删除失败：' + ((err && err.message) || err)); });
  };

  window.extUnbindEmployee = function (id) {
    const e = (Ext.data.employees || []).find(x => x.id === id);
    if (!e) return;
    const reason = window.prompt(`确认解绑员工「${e.nickname || e.phoneMask}」？请填写解绑原因（必填）：`, '');
    if (!reason || !reason.trim()) return;
    window.AdminAPI.unbindEmployee(id, { reason: reason.trim() })
      .then(() => { toast('员工已解绑'); Ext.reload('emp-list'); })
      .catch(err => { if (!(err && err.cancelled)) alert('解绑失败：' + ((err && err.message) || err)); });
  };

  window.extOpenTransfer = function (id) {
    const e = (Ext.data.employees || []).find(x => x.id === id);
    if (!e) return;
    const opts = orgOptions('');
    if (!opts) { alert('暂无可转入的生效组织（团长团队 / 区域代理）'); return; }
    openDrawer(`员工转组 · ${e.nickname || e.phoneMask}`,
      `<div class="notice blue" style="margin-bottom:10px">当前组织：${esc(e.ownerTypeLabel)} · ${esc(e.orgName || e.orgId || '')}</div>
       <div class="field" style="margin-bottom:10px"><label>转入组织</label><select class="select" id="emp_tr_owner">${opts}</select></div>
       <div class="field" style="margin-bottom:10px"><label>转组原因（必填）</label><textarea class="input" id="emp_tr_reason" style="height:70px"></textarea></div>`,
      `<button class="btn ghost" onclick="closeDrawer()">取消</button><button class="btn primary" onclick="extTransferEmployee('${escAttr(id)}')">确认转组</button>`);
  };
  window.extTransferEmployee = function (id) {
    const owner = String((document.getElementById('emp_tr_owner') || {}).value || '');
    const reason = String((document.getElementById('emp_tr_reason') || {}).value || '').trim();
    if (!owner) { toast('请选择转入组织'); return; }
    if (!reason) { toast('请填写转组原因'); return; }
    const [targetOwnerType, targetOwnerId] = owner.split('|');
    window.AdminAPI.transferEmployee(id, { targetOwnerType, targetOwnerId, reason }).then(() => {
      toast('员工已转组');
      closeDrawer();
      Ext.reload('emp-list');
    }).catch(e => alert('转组失败：' + ((e && e.message) || e)));
  };

  /* ================= 员工变更与政策 ================= */
  RENDER['emp-changes'] = () => {
    Ext.ensure('emp-changes');
    if (!Ext.data.changes) return loadingCard('员工变更与政策');
    const F = Ext.f;
    const all = Ext.data.changes;
    const policy = Ext.data.policy || {};
    const items = all.filter(r => !F.chgStatus || r.status === F.chgStatus);
    const pendingCount = all.filter(r => r.status === 'pending').length;
    const rows = items.map(r => {
      const emp = r.employee || {};
      return H.tr([
        `<span class="strong">${esc(emp.nickname || emp.name || '员工')}</span><div class="small muted">${esc(emp.phoneMask || '')} · ${esc(emp.ownerTypeLabel || '')}</div>`,
        esc(r.typeLabel) + `<div class="small muted">${esc(dText(r.createdAt))}</div>`,
        `<span class="small">${esc(r.reason || '—')}</span>`,
        `<span class="small">${esc(r.fromOwnerTypeLabel || '')}${r.targetCityName ? ' → ' + esc(r.targetCityName) : ''}</span>`,
        bd(r.statusLabel, r.status === 'pending' ? 'warn' : (r.status === 'approved' ? 'ok' : 'danger')) + (r.reviewNote ? `<div class="small muted">${esc(r.reviewNote)}</div>` : ''),
        `<span class="small">${esc(r.requestedByName || '—')}</span>`,
        (r.status === 'pending' && Ext.can('employees:write')
          ? `<button class="btn sm" onclick="extOpenChangeReview('${escAttr(r.id)}','approve')">同意</button> <button class="btn sm danger" onclick="extOpenChangeReview('${escAttr(r.id)}','reject')">驳回</button>`
          : '<span class="muted">—</span>')
      ]);
    });
    const policyCard = H.card('员工报备政策',
      `<label style="display:flex;gap:8px;align-items:center;font-size:12px;margin-bottom:10px"><input type="checkbox" id="emp_policy_auto" ${policy.autoApprove ? 'checked' : ''}> 合作伙伴报备员工后自动通过（免平台人工审核）</label>` +
      `<div class="small muted" style="margin-bottom:10px">仅影响旧版报备接口；区域代理工作台与平台管理员的「上传员工」均立即生效。关闭时旧版报备进入「待审核」由平台审核；政策变更写入审计日志。最近更新：${esc(policy.updatedAt ? dText(policy.updatedAt) : '默认关闭')}</div>` +
      (Ext.can('employees:write') ? `<button class="btn primary" onclick="extSaveEmployeePolicy()">保存政策</button>` : ''),
      { sub: '单层归集 · 手机号唯一 · 禁止互为上下级' });
    return H.head('员工变更与政策', '合作伙伴发起的解绑 / 转组申请审核，以及员工报备自动通过开关', [
      `<button class="btn" onclick="AdminExt.reload('emp-changes')">刷新</button>`
    ]) +
      H.notice('合作伙伴仅可为本组织员工发起解绑/转组申请；平台审核通过需指定目标生效组织，员工身份与订单归属同步变更并留审计。', 'blue') +
      policyCard +
      H.card('', H.filters([
        `<select class="select" onchange="extSetF('chgStatus', this.value)"><option value="">全部状态</option><option value="pending" ${F.chgStatus === 'pending' ? 'selected' : ''}>待平台处理</option><option value="approved" ${F.chgStatus === 'approved' ? 'selected' : ''}>已通过</option><option value="rejected" ${F.chgStatus === 'rejected' ? 'selected' : ''}>已驳回</option></select>`
      ]) + H.table(['员工', '申请类型', '申请原因', '原组织 / 目标', '状态', '发起人', '操作'], rows.length ? rows : [`<tr><td colspan="7" style="text-align:center;color:#8a96aa">暂无员工变更申请</td></tr>`]), { plain: true, sub: `待处理 ${pendingCount} 条 · 共 ${all.length} 条` });
  };

  window.extSaveEmployeePolicy = function () {
    const autoApprove = !!(document.getElementById('emp_policy_auto') || {}).checked;
    window.AdminAPI.saveEmployeePolicy({ autoApprove }).then(() => {
      toast('员工报备政策已保存');
      Ext.reload('emp-changes');
    }).catch(e => alert('保存失败：' + ((e && e.message) || e)));
  };

  window.extOpenChangeReview = function (id, action) {
    const req = (Ext.data.changes || []).find(x => x.id === id);
    if (!req) return;
    const emp = req.employee || {};
    if (action === 'reject') {
      const reason = window.prompt(`驳回「${emp.nickname || emp.phoneMask || '员工'}」的${req.typeLabel}申请，请填写原因（必填）：`, '');
      if (!reason || !reason.trim()) return;
      window.AdminAPI.reviewEmployeeChangeRequest(id, { action: 'reject', reason: reason.trim() }).then(() => {
        toast('已驳回该申请');
        Ext.reload('emp-changes');
      }).catch(e => alert('操作失败：' + ((e && e.message) || e)));
      return;
    }
    const isTransfer = req.type === 'transfer';
    const opts = isTransfer ? orgOptions('') : '';
    openDrawer(`审核员工${req.typeLabel} · ${emp.nickname || emp.phoneMask || ''}`,
      `<div class="notice blue" style="margin-bottom:10px">员工：${esc(emp.nickname || emp.name || '')}（${esc(emp.phoneMask || '')}） · 原组织：${esc(req.fromOwnerTypeLabel || '')}\n申请原因：${esc(req.reason || '—')}</div>` +
      (isTransfer ? `<div class="field" style="margin-bottom:10px"><label>转入组织（必选）</label><select class="select" id="chg_target">${opts || '<option value="">暂无可用组织</option>'}</select></div>` : '') +
      `<div class="field" style="margin-bottom:10px"><label>审核备注（可选）</label><textarea class="input" id="chg_note" style="height:60px"></textarea></div>`,
      `<button class="btn ghost" onclick="closeDrawer()">取消</button><button class="btn primary" onclick="extSubmitChangeReview('${escAttr(id)}','${escAttr(req.type)}')">确认同意</button>`);
  };
  window.extSubmitChangeReview = function (id, type) {
    const note = String((document.getElementById('chg_note') || {}).value || '').trim();
    const payload = { action: 'approve', reason: note || undefined };
    if (type === 'transfer') {
      const val = String((document.getElementById('chg_target') || {}).value || '');
      if (!val) { toast('请选择转入组织'); return; }
      const [targetOwnerType, targetOwnerId] = val.split('|');
      payload.targetOwnerType = targetOwnerType;
      payload.targetOwnerId = targetOwnerId;
    }
    window.AdminAPI.reviewEmployeeChangeRequest(id, payload).then(() => {
      toast('申请已通过并生效');
      closeDrawer();
      Ext.reload('emp-changes');
    }).catch(e => alert('审核失败：' + ((e && e.message) || e)));
  };
})();
