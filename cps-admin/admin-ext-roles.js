/* 管理端扩展 - 角色与代理：套餐配置、申请审核、城市代理、区域经营总览 */
(function () {
  'use strict';
  const Ext = window.AdminExt;
  const money = window.extMoney, dText = window.extDText, dayText = window.extDayText;
  const bd = window.extBd, loadingCard = window.extLoadingCard, numInput = window.extNumInput;

  const ROLE_LABEL = { leader: '团长', region_agent: '区域代理' };
  const AGENT_STATUS = { active: '生效中', expired: '已到期', revoked: '已解约' };

  /* ================= 角色与等级配置 ================= */
  RENDER['role-plans'] = () => {
    Ext.ensure('role-plans');
    if (!Ext.data.plans) return loadingCard('角色与等级配置');
    const plans = Ext.data.plans;
    const pay = Ext.data.paymentInfo || {};
    const rows = plans.map(p => {
      const t = p.thresholds || {}, k = p.annualKpi, rr = p.renewalRules || {};
      const roleName = ROLE_LABEL[p.role] || p.role;
      const cityLabel = p.cityLevelLabel || '通用';
      const thresholds = p.role === 'leader'
        ? `开通满 ${t.openedDays || 0} 天 · Lv${t.minLevel || 1} · 近30天 ${t.teamOrders30d || 0} 单 / GMV ¥${money(t.teamGmv30d)}`
        : `开通满 ${t.openedDays || 0} 天 · 近90天 ${t.teamOrders90d || 0} 单 / GMV ¥${money(t.teamGmv90d)}`;
      const kpiText = k ? `净佣金 C ≥ ¥${money(k.annualNetCCents)} · 有效单 ≥ ${k.minValidOrders}` : '—';
      return H.tr([
        `<span class="strong">${esc(p.name)}</span><div class="small muted">${esc(p.key)} · v${esc(p.version || 1)}</div>`,
        `${esc(roleName)}<div class="small muted">${esc(cityLabel)}</div>`,
        `<span class="strong">¥${money(p.priceCents)}</span>${p.promoPriceCents ? `<div class="small muted">活动 ¥${money(p.promoPriceCents)}</div>` : ''}`,
        `${esc(p.periodDays || 0)} 天`,
        `<span class="small">${esc(thresholds)}</span>`,
        `<span class="small">${esc(kpiText)}</span>`,
        `<span class="small">${p.role === 'region_agent' ? `达标次年 ${Math.round((Number(rr.discountRate) || 1) * 100)}%` : '不适用'}</span>`,
        window.extStatusBadge(p.status === 'inactive' ? 'disabled' : 'active') + `<div class="small muted">${p.status === 'inactive' ? '停用' : '启用'}</div>`,
        (Ext.can('roles:write') ? `<button class="btn sm" onclick="extEditPlan('${escAttr(p.key)}')">编辑</button> ` : '') +
          `<button class="btn sm" onclick="extPlanVersions('${escAttr(p.key)}')">版本</button>`
      ]);
    });
    const rc = Ext.data.recruitContent || {};
    return H.head('角色与等级配置', '团长 / 区域代理套餐价格、有效期、申请门槛、分佣比例、封顶与续费规则、招募内容 · 版本化保存', [
      `<button class="btn" onclick="AdminExt.reload('role-plans')">刷新</button>`,
      Ext.can('roles:write') ? `<button class="btn" onclick="extEditRecruitContent()">编辑招募内容</button>` : '',
      Ext.can('roles:write') ? `<button class="btn" onclick="extEditPaymentInfo()">编辑付款说明</button>` : ''
    ]) +
      H.notice('真实接口：GET/PUT /api/admin/tier-plans、/tier-payment-info。价格单位元；分佣比例按 % 展示（写入 bps）；修改与保存付款说明直接生效并写审计日志，每次保存生成新版本。<br><b>区域代理津贴资金链路（v5）：</b>每笔订单以渠道结算净佣金 C 为唯一分配池，自购返利 45% C、分享佣金 Lv1/Lv2/Lv3 20%/25%/30% C；<b>团长管理津贴 = 团内订单（自购返利 + 分享佣金）合计 × 5%</b>；<b>区域代理津贴 =（自购返利 + 分享佣金 + 团长管理津贴）合计 × 10%</b>，不是按订单净佣金 C 或平台留存计算，也不是平台额外补贴；平台留存 = C − 各项分配，区域订单平台至少留存 10% C；不返利场景不产生任何分佣。<br><b>年度考核按城市等级区分：</b>一线、新一线、二线、三线及以下分别设置年度净佣金 C 目标与年度有效订单门槛，并需无违规、无欠款；区域代理还需建立并运营本市推客群、分享推广经验。', 'blue') +
      H.card('套餐方案', H.table(['方案', '角色 / 城市档位', '价格', '有效期', '申请门槛', '年度 KPI', '续费折扣', '状态', '操作'], rows), { plain: true, sub: `共 ${plans.length} 个方案` }) +
      H.card('付款说明（C 端申请页展示）', `<div style="white-space:pre-wrap;font-size:12px;line-height:1.8">${esc(pay.content || '—')}</div><div class="small muted" style="margin-top:8px">最近更新：${esc(pay.updatedAt ? dText(pay.updatedAt) : '默认文案')}</div>`) +
      H.card('招募内容（小程序区域代理 / 团长招募页展示）',
        `<div class="grid-2 even">
          <div><div class="strong" style="margin-bottom:6px">团长招募</div><div class="small muted" style="line-height:1.8">联系说明：${esc((rc.leader && rc.leader.contactNote) || '默认文案')}<br>团长优势 ${((rc.leader && rc.leader.benefits) || []).length} 条 · 开通流程 ${((rc.leader && rc.leader.process) || []).length} 步 · 返佣规则 ${((rc.leader && rc.leader.rulesItems) || []).length} 条</div></div>
          <div><div class="strong" style="margin-bottom:6px">区域代理招募</div><div class="small muted" style="line-height:1.8">标题：${esc((rc.region_agent && rc.region_agent.heroTitle) || '区域代理招募')} · ${esc((rc.region_agent && rc.region_agent.heroSub) || '')}<br>区域代理优势 ${((rc.region_agent && rc.region_agent.benefits) || []).length} 条 · 津贴说明 ${((rc.region_agent && rc.region_agent.calcItems) || []).length} 条 · 返佣规则 ${((rc.region_agent && rc.region_agent.rulesItems) || []).length} 条</div></div>
        </div><div class="small muted" style="margin-top:8px">最近更新：${esc(rc.updatedAt ? dText(rc.updatedAt) : '默认文案')}</div>`, { sub: '直接保存到服务端，小程序下次打开即生效，无需修改代码' });
  };

  window.extEditRecruitContent = function () {
    const rc = Ext.data.recruitContent || {};
    const l = rc.leader || {}, r = rc.region_agent || {};
    const lines = (arr) => (Array.isArray(arr) ? arr.join('\n') : (arr || ''));
    const proc = (Array.isArray(l.process) ? l.process : []).map(x => `${x.title || ''} | ${x.desc || ''}`).join('\n');
    const body =
      `<div class="notice blue" style="margin-bottom:10px">小程序「区域代理招募 / 团长招募」展示内容，保存后下次打开页面即生效；每行一条，列表为空时使用默认文案。</div>
       <div class="card-h" style="padding:8px 0 6px;border:0"><h3>团长招募</h3></div>
       <div class="field" style="margin-bottom:10px"><label>联系 / 申请说明（contactNote）</label><textarea class="input" id="rc_l_note" style="height:74px">${esc(l.contactNote || '')}</textarea></div>
       <div class="field" style="margin-bottom:10px"><label>团长优势（每行一条）</label><textarea class="input" id="rc_l_benefits" style="height:130px">${esc(lines(l.benefits))}</textarea></div>
       <div class="field" style="margin-bottom:10px"><label>开通流程（每行一步，格式：标题 | 说明）</label><textarea class="input" id="rc_l_process" style="height:110px">${esc(proc)}</textarea></div>
       <div class="field" style="margin-bottom:14px"><label>团长返佣规则（每行一条）</label><textarea class="input" id="rc_l_rules" style="height:120px">${esc(lines(l.rulesItems))}</textarea></div>
       <div class="card-h" style="padding:8px 0 6px;border:0"><h3>区域代理招募</h3></div>
       <div class="grid-2 even" style="margin-bottom:10px">
         <div class="field"><label>页面标签（heroLabel）</label><input class="input" id="rc_r_label" value="${escAttr(r.heroLabel || '')}"></div>
         <div class="field"><label>页面主标题（heroTitle）</label><input class="input" id="rc_r_title" value="${escAttr(r.heroTitle || '')}"></div>
       </div>
       <div class="field" style="margin-bottom:10px"><label>页面副标题（heroSub）</label><input class="input" id="rc_r_sub" value="${escAttr(r.heroSub || '')}"></div>
       <div class="field" style="margin-bottom:10px"><label>区域代理优势说明（leadText）</label><textarea class="input" id="rc_r_lead" style="height:70px">${esc(r.leadText || '')}</textarea></div>
       <div class="field" style="margin-bottom:10px"><label>区域代理优势（每行一条）</label><textarea class="input" id="rc_r_benefits" style="height:140px">${esc(lines(r.benefits))}</textarea></div>
       <div class="grid-2 even" style="margin-bottom:10px">
         <div class="field"><label>津贴计算标题（calcTitle）</label><input class="input" id="rc_r_calctitle" value="${escAttr(r.calcTitle || '')}"></div>
       </div>
       <div class="field" style="margin-bottom:10px"><label>津贴计算说明（每行一条）</label><textarea class="input" id="rc_r_calcitems" style="height:110px">${esc(lines(r.calcItems))}</textarea></div>
       <div class="field" style="margin-bottom:10px"><label>招募说明 / 补充文案（note）</label><textarea class="input" id="rc_r_note" style="height:150px">${esc(r.note || '')}</textarea></div>
       <div class="field" style="margin-bottom:10px"><label>区域代理返佣规则（每行一条）</label><textarea class="input" id="rc_r_rules" style="height:120px">${esc(lines(r.rulesItems))}</textarea></div>`;
    openDrawer('编辑招募内容', body, `<button class="btn ghost" onclick="closeDrawer()">取消</button><button class="btn primary" onclick="extSaveRecruitContent()">保存招募内容</button>`);
  };
  window.extSaveRecruitContent = function () {
    const v = id => String((document.getElementById(id) || {}).value || '');
    const splitLines = s => s.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
    const payload = {
      leader: {
        contactNote: v('rc_l_note').trim(),
        benefits: splitLines(v('rc_l_benefits')),
        process: splitLines(v('rc_l_process')),
        rulesItems: splitLines(v('rc_l_rules'))
      },
      region_agent: {
        heroLabel: v('rc_r_label').trim(),
        heroTitle: v('rc_r_title').trim(),
        heroSub: v('rc_r_sub').trim(),
        leadText: v('rc_r_lead').trim(),
        benefits: splitLines(v('rc_r_benefits')),
        calcTitle: v('rc_r_calctitle').trim(),
        calcItems: splitLines(v('rc_r_calcitems')),
        note: v('rc_r_note').trim(),
        rulesItems: splitLines(v('rc_r_rules'))
      }
    };
    window.AdminAPI.saveRecruitContent(payload).then(() => {
      toast('招募内容已保存，小程序下次打开即生效');
      closeDrawer();
      Ext.reload('role-plans');
    }).catch(e => { alert('保存失败：' + ((e && e.message) || e)); });
  };

  window.extPlanVersions = function (key) {
    window.AdminAPI.tierPlanVersions(key).then(list => {
      const items = Array.isArray(list) ? list : (list && list.items) || [];
      const rows = items.map(v => {
        const s = v.snapshot || {};
        return H.tr([
          `v${esc(v.version)}`, esc(v.operatorName || v.operatorId || '—'), esc(dText(v.createdAt)),
          `¥${money(s.priceCents)}${s.promoPriceCents ? `（活动 ¥${money(s.promoPriceCents)}）` : ''}`,
          `<span class="small">${esc(JSON.stringify(s.thresholds || {}))}</span>`,
          `<span class="small">${esc(s.annualKpi ? JSON.stringify(s.annualKpi) : '—')}</span>`
        ]);
      });
      openDrawer('版本历史 · ' + key, rows.length ? H.table(['版本', '操作人', '时间', '价格', '门槛', '年度KPI'], rows) : '<div class="notice blue">暂无历史版本</div>', `<button class="btn ghost" onclick="closeDrawer()">关闭</button>`);
    }).catch(e => alert('加载版本失败：' + ((e && e.message) || e)));
  };

  window.extEditPlan = function (key) {
    const p = (Ext.data.plans || []).find(x => x.key === key);
    if (!p) return;
    const t = p.thresholds || {}, r = p.rates || {}, c = p.caps || {}, rr = p.renewalRules || {}, k = p.annualKpi;
    const pct = (id, label, bps) => numInput(id, label, (Number(bps) || 0) / 100, '0.01');
    const body =
      `<div class="notice blue" style="margin-bottom:10px">方案标识：${esc(p.key)} · 当前版本 v${esc(p.version || 1)} · ${esc(ROLE_LABEL[p.role] || p.role)}（${esc(p.cityLevelLabel || '通用')}）</div>` +
      H.grid(
        numInput('tp_price', '价格（元）', money(p.priceCents), '0.01') +
        numInput('tp_promo', '活动价（元，留空无活动）', p.promoPriceCents ? money(p.promoPriceCents) : '', '0.01') +
        numInput('tp_days', '有效期（天）', p.periodDays || 365) +
        `<div class="field"><label>状态</label><select class="select" id="tp_status"><option value="active" ${p.status !== 'inactive' ? 'selected' : ''}>启用</option><option value="inactive" ${p.status === 'inactive' ? 'selected' : ''}>停用</option></select></div>`,
        numInput('tp_openedDays', '开通天数门槛', t.openedDays || 0) + numInput('tp_minLevel', '推客等级门槛', t.minLevel || 1) +
        numInput('tp_orders30', '近30天团队有效订单', t.teamOrders30d || 0) + numInput('tp_gmv30', '近30天团队 GMV（元）', (Number(t.teamGmv30d) || 0) / 100, '0.01') +
        numInput('tp_orders90', '近90天团队有效订单', t.teamOrders90d || 0) + numInput('tp_gmv90', '近90天团队 GMV（元）', (Number(t.teamGmv90d) || 0) / 100, '0.01'),
        'grid-2 even'
      ) +
      `<div class="card-h" style="padding:12px 0 8px;border:0"><h3>分佣比例（%）</h3></div>` +
      H.grid(
        pct('tp_r_self', '自购返利', r.selfBps ?? 4500) + pct('tp_r_share', '本人分享（Lv3）', r.shareBps ?? 3000) +
        pct('tp_r_teamShare', '团内分享（Lv3）', r.teamShareBps ?? 3000) + pct('tp_r_leader', '团长管理津贴', r.leaderAwardBps ?? 500) +
        pct('tp_r_regional', '区域代理津贴', r.regionalAwardBps ?? 0) + pct('tp_r_empOrder', '员工消费贡献', r.employeeOrderBps ?? 3500) +
        pct('tp_r_empExpand', '员工拓展贡献', r.employeeExpandBps ?? 2000),
        'grid-2 even'
      ) +
      `<div class="card-h" style="padding:12px 0 8px;border:0"><h3>封顶与续费折扣（%）</h3></div>` +
      H.grid(
        pct('tp_c_normal', '普通/推客订单封顶', c.orderCapBps ?? 7500) + pct('tp_c_role', '团长/代理订单封顶', c.roleCapBps ?? 8000) +
        pct('tp_discount', '达标次年续费折扣', (Number(rr.discountRate ?? 1)) * 100),
        'grid-2 even'
      ) +
      (p.role === 'region_agent' || k
        ? `<div class="card-h" style="padding:12px 0 8px;border:0"><h3>区域代理年度 KPI</h3></div>` +
          H.grid(
            numInput('tp_kpi_target', '年度净佣金 C 目标（元）', k ? money(k.annualNetCCents) : 0, '0.01') +
            numInput('tp_kpi_orders', '年度有效订单门槛', k ? k.minValidOrders : 1800) +
            `<label style="display:flex;gap:6px;align-items:center;font-size:12px;margin-top:18px"><input type="checkbox" id="tp_kpi_noviolation" ${!k || k.requireNoViolation !== false ? 'checked' : ''}> 需无重大违规</label>` +
            `<label style="display:flex;gap:6px;align-items:center;font-size:12px;margin-top:18px"><input type="checkbox" id="tp_kpi_nodebt" ${!k || k.requireNoDebt !== false ? 'checked' : ''}> 需无逾期欠款</label>`,
            'grid-2 even'
          )
        : '') +
      `<div class="notice orange" style="margin-top:12px">修改仅影响新申请与新订单，已生效订单按原快照执行。</div>`;
    openDrawer('编辑方案 · ' + p.name, body, `<button class="btn ghost" onclick="closeDrawer()">取消</button><button class="btn primary" onclick="extSavePlan('${escAttr(key)}')">保存方案</button>`);
  };

  window.extSavePlan = function (key) {
    const p = (Ext.data.plans || []).find(x => x.key === key);
    if (!p) return;
    const val = id => { const el = document.getElementById(id); return el ? el.value : ''; };
    const num = id => Number(val(id));
    const bps = id => Math.round(num(id) * 100);
    const gmv = id => Math.round(num(id) * 100);
    const hasKpi = p.role === 'region_agent' || !!p.annualKpi;
    const payload = {
      name: p.name,
      priceCents: Math.round(num('tp_price') * 100),
      promoPriceCents: val('tp_promo') === '' ? null : Math.round(num('tp_promo') * 100),
      periodDays: Math.round(num('tp_days')),
      status: val('tp_status'),
      thresholds: {
        openedDays: Math.round(num('tp_openedDays')), minLevel: Math.round(num('tp_minLevel')),
        teamOrders30d: Math.round(num('tp_orders30')), teamGmv30d: gmv('tp_gmv30'),
        teamOrders90d: Math.round(num('tp_orders90')), teamGmv90d: gmv('tp_gmv90')
      },
      rates: {
        selfBps: bps('tp_r_self'), shareBps: bps('tp_r_share'), teamShareBps: bps('tp_r_teamShare'),
        leaderAwardBps: bps('tp_r_leader'), regionalAwardBps: bps('tp_r_regional'),
        employeeOrderBps: bps('tp_r_empOrder'), employeeExpandBps: bps('tp_r_empExpand')
      },
      caps: { orderCapBps: bps('tp_c_normal'), roleCapBps: bps('tp_c_role') },
      renewalRules: { discountRate: Math.round(num('tp_discount')) / 100, fallback: 'full_price' },
      annualKpi: hasKpi ? {
        annualNetCCents: Math.round(num('tp_kpi_target') * 100), minValidOrders: Math.round(num('tp_kpi_orders')),
        requireNoViolation: !!(document.getElementById('tp_kpi_noviolation') || {}).checked,
        requireNoDebt: !!(document.getElementById('tp_kpi_nodebt') || {}).checked
      } : null
    };
    window.AdminAPI.saveTierPlan(key, payload).then(() => {
      toast('方案已保存并生成新版本');
      closeDrawer();
      Ext.reload('role-plans');
    }).catch(e => { alert('保存失败：' + ((e && e.message) || e)); });
  };

  window.extEditPaymentInfo = function () {
    const pay = Ext.data.paymentInfo || {};
    openDrawer('编辑付款说明', `<div class="field"><label>付款说明（C 端角色申请页与付款页展示，最多 1000 字）</label><textarea class="input" id="tp_pay_content" style="height:180px">${esc(pay.content || '')}</textarea></div>`,
      `<button class="btn ghost" onclick="closeDrawer()">取消</button><button class="btn primary" onclick="extSavePaymentInfo()">保存</button>`);
  };
  window.extSavePaymentInfo = function () {
    const content = String((document.getElementById('tp_pay_content') || {}).value || '').trim();
    if (!content) { toast('请填写付款说明'); return; }
    window.AdminAPI.saveTierPaymentInfo({ content })
      .then(() => { toast('付款说明已保存'); closeDrawer(); Ext.reload('role-plans'); })
      .catch(e => { alert('保存失败：' + ((e && e.message) || e)); });
  };

  /* ================= 角色申请审核 ================= */
  RENDER['role-applications'] = () => {
    Ext.ensure('role-applications');
    if (!Ext.data.apps) return loadingCard('角色申请审核');
    const F = Ext.f;
    const all = Ext.data.apps;
    const items = all.filter(a => {
      if (F.appStatus && a.status !== F.appStatus) return false;
      if (F.appRole && a.role !== F.appRole) return false;
      if (F.appKw) {
        const kw = F.appKw.toLowerCase();
        if (!`${a.id} ${a.userNickname || ''} ${a.cityName || ''} ${a.planName || ''} ${a.userId} ${a.contactPhone || ''} ${a.contactWechat || ''} ${a.boundPhone || ''}`.toLowerCase().includes(kw)) return false;
      }
      return true;
    });
    const statOf = s => all.filter(a => a.status === s).length;
    const contactHtml = a => {
      const phone = a.contactPhone || a.boundPhone || '';
      const parts = [];
      if (phone) parts.push(`<a href="tel:${escAttr(phone)}" class="strong">${esc(phone)}</a>`);
      if (a.contactWechat) parts.push(`<span class="small">微信：${esc(a.contactWechat)}</span>`);
      if (!a.contactPhone && !a.contactWechat && a.boundPhoneMask) parts.push(`<span class="small muted">绑定手机：${esc(a.boundPhoneMask)}</span>`);
      if (!parts.length) return '<span class="muted">未留联系方式</span>';
      const copyVal = phone || a.contactWechat || '';
      return parts.join('<div></div>') + (copyVal ? ` <button class="btn sm" onclick="extCopyText('${escAttr(copyVal)}')">复制</button>` : '');
    };
    const rows = items.map(a => {
      const proof = a.proof;
      const actions = [];
      if (a.status === 'pending_review') {
        if (Ext.can('applications:write')) { actions.push(`<button class="btn sm" onclick="extReviewApp('${escAttr(a.id)}','approve')">通过初审</button>`); actions.push(`<button class="btn sm danger" onclick="extReviewApp('${escAttr(a.id)}','reject')">驳回</button>`); }
      } else if (a.status === 'pending_pay') {
        if (Ext.can('applications:write')) { actions.push(`<button class="btn sm" onclick="extReviewApp('${escAttr(a.id)}','confirm_payment')">确认到账</button>`); actions.push(`<button class="btn sm danger" onclick="extReviewApp('${escAttr(a.id)}','reject')">驳回</button>`); }
      } else if (a.status === 'pending_activate') {
        if (Ext.can('applications:write')) { actions.push(`<button class="btn sm" onclick="extReviewApp('${escAttr(a.id)}','confirm_payment')">确认收款</button>`); actions.push(`<button class="btn sm primary" onclick="extReviewApp('${escAttr(a.id)}','activate')">开通角色</button>`); actions.push(`<button class="btn sm" onclick="extReviewApp('${escAttr(a.id)}','reject_proof')">退回凭证</button>`); }
      }
      actions.push(`<button class="btn sm" onclick="extOpenApp('${escAttr(a.id)}')">详情</button>`);
      if (a.status !== 'active' && a.status !== 'cancelled' && a.status !== 'rejected' && Ext.can('applications:write')) actions.push(`<button class="btn sm" onclick="extReviewApp('${escAttr(a.id)}','cancel')">关闭</button>`);
      return H.tr([
        `<span class="strong">${esc(a.id)}</span><div class="small muted">用户 ${esc(a.userNickname || a.userId)}</div>`,
        contactHtml(a),
        `${esc(a.roleLabel)}${a.cityName ? `<div class="small muted">${esc(a.cityName)}（${esc(a.cityLevelLabel || '')}）</div>` : ''}`,
        `${esc(a.planName)}<div class="small muted">¥${esc(a.priceYuan)}</div>`,
        window.extStatusBadge(a.status) + `<div class="small muted">${esc(a.statusLabel)}</div>`,
        proof ? `${proof.voucherUrl ? `<a href="${escAttr(/^https?:/.test(proof.voucherUrl) ? proof.voucherUrl : window.AdminAPI.base + proof.voucherUrl)}" target="_blank" rel="noopener">查看凭证</a>` : '有凭证'}<div class="small muted">¥${money(proof.amountCents)} · ${esc(proof.method || '')}</div>` : '<span class="muted">未提交</span>',
        `<span class="small">${esc(dText(a.createdAt))}</span>`,
        actions.join(' ')
      ]);
    });
    return H.head('角色申请审核', '团长 / 区域代理申请 · 初审 → 付款与凭证 → 确认收款 → 开通角色（区域代理开通后自动生成管理端账号）', [
      `<button class="btn" onclick="AdminExt.reload('role-applications')">刷新</button>`
    ]) +
      H.notice('高风险操作（通过初审 / 确认收款 / 开通角色）直接执行并写审计日志；开通成功会返回合作伙伴账号与初始密码（仅展示一次）。', 'blue') +
      H.kpis([
        ['申请总数', all.length, `已开通 ${statOf('active')} 笔`],
        ['待资质审核', statOf('pending_review'), '需初审'],
        ['待付款 / 待确认收款', statOf('pending_pay') + statOf('pending_activate'), `待确认 ${statOf('pending_activate')} 笔`],
        ['已驳回 / 已取消', statOf('rejected') + statOf('cancelled'), '可重新申请']
      ]) +
      H.card('', H.filters([
        `<select class="select" onchange="extSetF('appRole', this.value)"><option value="">全部角色</option><option value="leader" ${F.appRole === 'leader' ? 'selected' : ''}>团长</option><option value="region_agent" ${F.appRole === 'region_agent' ? 'selected' : ''}>区域代理</option></select>`,
        `<select class="select" onchange="extSetF('appStatus', this.value)"><option value="">全部状态</option>${Object.entries({ pending_review: '待资质审核', pending_pay: '待付款', pending_activate: '待确认付款', active: '已开通', rejected: '已驳回', cancelled: '已取消' }).map(([k, v]) => `<option value="${k}" ${F.appStatus === k ? 'selected' : ''}>${v}</option>`).join('')}</select>`,
        `<input class="input" style="width:220px" placeholder="申请人 / 手机号 / 微信号 / 城市 / 申请号" value="${escAttr(F.appKw)}" onchange="extSetF('appKw', this.value)">`
      ]) + H.table(['申请号 / 申请人', '联系方式', '角色 / 城市', '方案 / 价格', '状态', '付款凭证', '申请时间', '操作'], rows.length ? rows : [`<tr><td colspan="8" style="text-align:center;color:#8a96aa">暂无符合条件的申请</td></tr>`]), { plain: true, sub: `筛选结果 ${items.length} / ${all.length} 笔` });
  };

  window.extOpenApp = function (id) {
    window.AdminAPI.tierApplication(id).then(a => {
      const proof = a.proof || {};
      const m = a.metrics || {};
      const info = [
        ['申请号', esc(a.id)], ['申请人', `${esc(a.userNickname || '')}（${esc(a.userId)}）`],
        ['联系电话', a.contactPhone ? `<a href="tel:${escAttr(a.contactPhone)}" class="strong">${esc(a.contactPhone)}</a> <button class="btn sm" onclick="extCopyText('${escAttr(a.contactPhone)}')">复制</button>` : '—'],
        ['微信号', a.contactWechat ? `${esc(a.contactWechat)} <button class="btn sm" onclick="extCopyText('${escAttr(a.contactWechat)}')">复制</button>` : '—'],
        ['账号绑定手机', a.boundPhone ? `${esc(a.boundPhone)} <button class="btn sm" onclick="extCopyText('${escAttr(a.boundPhone)}')">复制</button>${a.boundPhoneMask ? `<span class="small muted">（脱敏 ${esc(a.boundPhoneMask)}）</span>` : ''}` : '—'],
        ['角色', esc(a.roleLabel)], ['城市', a.cityName ? `${esc(a.cityName)}（${esc(a.cityLevelLabel || '')}）` : '—'],
        ['方案', `${esc(a.planName)}（${esc(a.planKey)}）`], ['价格', `¥${esc(a.priceYuan)}`],
        ['状态', window.extStatusBadge(a.status) + ' ' + esc(a.statusLabel)],
        ['申请时间', esc(dText(a.createdAt))], ['审核备注', esc(a.reviewNote || '—')], ['驳回原因', esc(a.rejectReason || '—')],
        ['到期时间', a.expireAt ? esc(dayText(a.expireAt)) : '—']
      ];
      const metrics = `<div class="small">开通天数：${esc(m.openedDays ?? '—')} · 推客等级：Lv${esc(m.level ?? '—')} · 团队人数：${esc(m.teamCount ?? '—')}</div><div class="small">近30天团队有效单：${esc(m.teamOrderCount30d ?? '—')} / GMV ¥${money(m.teamGmv30d)} · 近90天：${esc(m.teamOrderCount90d ?? '—')} / GMV ¥${money(m.teamGmv90d)}</div>`;
      const payText = a.payInfo && a.payInfo.content ? `<div style="white-space:pre-wrap;font-size:12px;line-height:1.7">${esc(a.payInfo.content)}</div>` : '—';
      const voucher = proof.voucherUrl ? `<div style="margin-top:6px"><a href="${escAttr(/^https?:/.test(proof.voucherUrl) ? proof.voucherUrl : window.AdminAPI.base + proof.voucherUrl)}" target="_blank" rel="noopener">打开转账凭证</a></div><div class="small muted">金额 ¥${money(proof.amountCents)} · 方式 ${esc(proof.method || '')} · 备注 ${esc(proof.remark || '—')} · 提交于 ${esc(dText(proof.submittedAt))}</div>` : '<span class="muted">尚未提交付款凭证</span>';
      const actions = [];
      if (Ext.can('applications:write')) {
        if (a.status === 'pending_review') actions.push(`<button class="btn sm" onclick="extReviewApp('${escAttr(a.id)}','approve')">通过初审</button>`, `<button class="btn sm danger" onclick="extReviewApp('${escAttr(a.id)}','reject')">驳回</button>`);
        if (a.status === 'pending_pay' || a.status === 'pending_activate') actions.push(`<button class="btn sm" onclick="extReviewApp('${escAttr(a.id)}','confirm_payment')">确认收款</button>`);
        if (a.status === 'pending_activate') actions.push(`<button class="btn sm primary" onclick="extReviewApp('${escAttr(a.id)}','activate')">开通角色</button>`, `<button class="btn sm" onclick="extReviewApp('${escAttr(a.id)}','reject_proof')">退回凭证</button>`);
        if (!['active', 'rejected', 'cancelled'].includes(a.status)) actions.push(`<button class="btn sm danger" onclick="extReviewApp('${escAttr(a.id)}','cancel')">关闭申请</button>`);
      }
      openDrawer('角色申请详情 · ' + a.id, H.kv(info) +
        H.card('实时门槛快照', metrics, { sub: '提交申请时的计算结果' }) +
        H.card('付款凭证', voucher) +
        H.card('付款说明', payText),
        `<button class="btn ghost" onclick="closeDrawer()">关闭</button>${actions.join('')}`);
    }).catch(e => alert('加载申请详情失败：' + ((e && e.message) || e)));
  };

  window.extReviewApp = function (id, action) {
    const labels = { approve: '通过初审', reject: '驳回申请', confirm_payment: '确认收款', activate: '开通角色', reject_proof: '退回付款凭证', cancel: '关闭申请' };
    const needReason = ['reject', 'reject_proof', 'cancel'].includes(action);
    const payload = { action };
    let p = Promise.resolve();
    if (needReason) {
      const reason = window.prompt(`请填写「${labels[action]}」原因（必填）：`, '');
      if (!reason || !reason.trim()) return;
      payload.reason = reason.trim();
    } else {
      if (!window.confirm(`确认对该申请执行「${labels[action]}」？`)) return;
    }
    p.then(() => window.AdminAPI.reviewApplication(id, payload)).then(res => {
      const pa = res && res.partnerAccount;
      if (pa && pa.initialPassword) {
        window.alert(`角色已开通！\n合作伙伴账号：${pa.username}\n初始密码：${pa.initialPassword}\n首次登录需修改密码（请立即转交合作伙伴）。`);
      } else if (pa) {
        window.alert(`操作成功。合作伙伴账号：${pa.username || '已存在'}（未重置密码）`);
      } else {
        toast('操作成功：' + labels[action]);
      }
      closeDrawer();
      Ext.reload('role-applications');
      if (Ext.refreshBadges) Ext.refreshBadges();
    }).catch(e => { if (!(e && e.cancelled)) alert('操作失败：' + ((e && e.message) || e)); });
  };

  /* ================= 城市代理管理 ================= */
  RENDER['region-agents'] = () => {
    Ext.ensure('region-agents');
    if (!Ext.data.agents) return loadingCard('城市代理管理');
    const F = Ext.f;
    const all = Ext.data.agents;
    const items = all.filter(a => {
      if (F.agentStatus && a.status !== F.agentStatus) return false;
      if (F.agentKw) {
        const kw = F.agentKw.toLowerCase();
        if (!`${a.cityName} ${a.userNickname} ${a.planName} ${a.id}`.toLowerCase().includes(kw)) return false;
      }
      return true;
    });
    const activeCount = all.filter(a => a.status === 'active').length;
    const qualifiedCount = all.filter(a => a.kpi && a.kpi.qualified).length;
    const expiring = all.filter(a => a.status === 'active' && a.kpi && a.kpi.daysToExpire <= 30).length;
    const rows = items.map(a => {
      const k = a.kpi || {};
      const pct = Math.min(100, (Number(k.progressBps) || 0) / 100);
      const actions = [];
      if (Ext.can('regions:write')) {
        if (a.status !== 'revoked') actions.push(`<button class="btn sm" onclick="extRenewAgent('${escAttr(a.id)}')">续费</button>`);
        if (a.status !== 'revoked') actions.push(`<button class="btn sm danger" onclick="extRevokeAgent('${escAttr(a.id)}')">解约</button>`);
        if (a.userId) actions.push(`<button class="btn sm" onclick="extGrantRegionAgent('${escAttr(a.userId)}','${escAttr((a.cities || []).map(c => c.cityName).join('、') || a.cityName || '')}')">添加城市</button>`);
      }
      const cityList = (a.cities && a.cities.length ? a.cities : [{ id: a.id, cityName: a.cityName, cityLevelLabel: a.cityLevelLabel, expireText: a.expireText, status: a.status }]);
      const cityCell = cityList.map(c => `<span class="strong">${esc(c.cityName || '')}</span><span class="small muted"> ${esc(c.cityLevelLabel || '')}${c.status && c.status !== 'active' ? ' · ' + esc(AGENT_STATUS[c.status] || c.status) : ''}${c.expireText ? ' · 至 ' + esc(c.expireText) : ''}</span>`).join('<br>')
        + `<div class="small muted" style="margin-top:2px">共 ${a.cityCount || cityList.length} 个城市 · ${esc(a.id)}</div>`;
      const pa = a.partnerAccount || null;
      const accountCell = pa
        ? `${pa.username ? `<span class="small">管理端账号：${esc(pa.username)}</span>${pa.status !== 'active' ? ` ${bd('已停用', 'danger')}` : ''}` : ''}`
        : `<span class="small muted">未生成管理端账号</span>`;
      return H.tr([
        cityCell,
        `${esc(a.userNickname || '')}<div class="small muted">${esc(a.userPhone || '')}</div><div style="margin-top:3px">${accountCell}</div>${Ext.can('partners:write') && a.userId ? `<div style="margin-top:3px"><button class="btn sm" onclick="extGeneratePartner('${escAttr(a.userId)}')">${pa && pa.username ? '同步账号城市' : '生成管理端账号'}</button></div>` : ''}`,
        window.extStatusBadge(a.status) + `<div class="small muted">${esc(AGENT_STATUS[a.status] || a.status)}</div>`,
        `到期 ${esc(a.expireText || dayText(a.expireAt))}${k.daysToExpire != null ? `<div class="small ${k.daysToExpire <= 30 ? 'muted' : 'muted'}">${k.daysToExpire >= 0 ? `剩余 ${k.daysToExpire} 天` : `已过期 ${-k.daysToExpire} 天`}</div>` : ''}`,
        `¥${esc(k.annualNetCYuan || '0.00')} / ¥${esc(k.targetNetCYuan || '0.00')}<div class="small muted">有效单 ${esc(k.validOrders ?? 0)} / ${esc(k.minValidOrdersTarget ?? 0)}</div><div style="margin-top:4px">${H.progress(pct.toFixed(1))}</div>`,
        k.qualified ? bd('达标 · 次年 7 折', 'ok') : bd('未达标 · 原价续费', 'warn'),
        `${esc(k.quoteLabel || '—')}<div class="small muted">报价 ¥${esc(k.quoteYuan || '0.00')} / 原价 ¥${esc(k.fullPriceYuan || '0.00')}</div>`,
        actions.join(' ') || '<span class="muted">只读</span>'
      ]);
    });
    return H.head('城市代理管理', '一城一代理 · 一个账号可代理多个城市 · 授权有效期、年度净佣金 KPI、续费折扣资格、续约与解约', [
      `<button class="btn" onclick="extGrantRegionAgent('','')">按用户 ID 开通区域代理</button>`,
      `<button class="btn" onclick="AdminExt.reload('region-agents')">刷新</button>`
    ]) +
      H.notice('一个账号可以代理多个城市：同一账号下每个城市独立签约、独立考核、独立续费，使用同一个区域经理管理端账号统一管理；解约或到期只释放对应城市，其余城市继续生效。续费按年度 KPI 自动报价：达标次年享折扣（默认 7 折），未达标按原价续费；续费与解约均写审计日志。也可在「用户与推客」或本页直接按账号开通/添加代理城市，系统自动按城市等级匹配方案并生成区域经理管理端账号，账号密码会同步展示在用户端「区域代理」页。<br><b>年度考核按城市等级执行不同标准：</b>一线、新一线、二线、三线及以下分别设置年度净佣金 C 目标与年度有效订单门槛（可在「角色与等级配置」中调整）；同时考核无重大违规、无逾期欠款，并要求代理建立并运营本市推客群、分享推广经验。', 'blue') +
      H.kpis([
        ['代理商总数', all.length, `生效 ${activeCount} 家`],
        ['年度 KPI 达标', qualifiedCount, `占比 ${all.length ? Math.round(qualifiedCount * 100 / all.length) : 0}%`],
        ['30 天内到期', expiring, '需跟进续费'],
        ['已解约', all.filter(a => a.status === 'revoked').length, '城市已释放']
      ]) +
      H.card('', H.filters([
        `<select class="select" onchange="extSetF('agentStatus', this.value)"><option value="">全部状态</option>${Object.entries(AGENT_STATUS).map(([k, v]) => `<option value="${k}" ${F.agentStatus === k ? 'selected' : ''}>${v}</option>`).join('')}</select>`,
        `<input class="input" style="width:220px" placeholder="城市 / 代理商 / 方案" value="${escAttr(F.agentKw)}" onchange="extSetF('agentKw', this.value)">`
      ]) + H.table(['城市', '代理商', '状态', '有效期', '年度净佣金 KPI', '续费资格', '续费报价', '操作'], rows.length ? rows : [`<tr><td colspan="8" style="text-align:center;color:#8a96aa">暂无城市代理记录</td></tr>`]), { plain: true, sub: `筛选结果 ${items.length} / ${all.length} 家` }) +
      H.note('年度 KPI 口径：授权城市内本地生活有效订单（已结算/已核销，退款与冲正不计）实际净佣金 C；不同城市等级执行不同年度净佣金 C 目标与有效订单门槛，且需无重大违规、无逾期欠款。团长管理津贴 = 团内订单（自购返利 + 分享佣金）× 5%；区域代理津贴 =（自购返利 + 分享佣金 + 团长管理津贴）× 10%，不是按订单净佣金 C 或平台留存计算；区域代理津贴不计入小程序金豆余额、不参与金豆换钱或提现，在区域代理工作台按月对账并按约定统一结算，代理本人购买或分享按普通规则正常计算金豆。');
  };

  window.extRenewAgent = function (id) {
    const a = (Ext.data.agents || []).find(x => x.id === id);
    if (!a) return;
    const k = a.kpi || {};
    const amount = window.prompt(`续费报价：${k.quoteLabel || ''} ¥${k.quoteYuan || ''}（原价 ¥${k.fullPriceYuan || ''}）\n请输入本次实收金额（元）：`, k.quoteYuan || '');
    if (amount === null) return;
    const n = Number(amount);
    if (!Number.isFinite(n) || n < 0) { alert('金额不合法'); return; }
    if (!window.confirm(`确认为「${a.cityName}」办理续费？实收 ¥${n.toFixed(2)}，有效期将顺延一个年度周期。`)) return;
    window.AdminAPI.renewRegionAgent(id, { amountCents: Math.round(n * 100) })
      .then(res => {
        window.alert(`续费成功：${res.cityName}\n新有效期至：${res.expireText}\n报价：¥${res.kpi && res.kpi.quoteYuan}`);
        Ext.reload('region-agents');
      }).catch(e => { alert('续费失败：' + ((e && e.message) || e)); });
  };

  window.extRevokeAgent = function (id) {
    const a = (Ext.data.agents || []).find(x => x.id === id);
    if (!a) return;
    const reason = window.prompt(`解约「${a.cityName}」代理（城市将释放，合作伙伴账号停用），请填写解约原因：`, '');
    if (!reason || !reason.trim()) return;
    if (!window.confirm(`二次确认：确实要解约「${a.cityName}」代理吗？此操作不可撤销。`)) return;
    window.AdminAPI.revokeRegionAgent(id, { reason: reason.trim() })
      .then(() => { toast('已解约，城市已释放'); Ext.reload('region-agents'); })
      .catch(e => { alert('解约失败：' + ((e && e.message) || e)); });
  };

  /* ================= 区域经营总览 ================= */
  RENDER['region-overview'] = () => {
    Ext.ensure('region-overview');
    const ov = Ext.data.overview;
    if (!ov) return loadingCard('区域经营总览');
    const t = ov.totals || {};
    const items = ov.items || [];
    const rows = items.map(r => {
      const k = r.kpi || {};
      const pct = Math.min(100, (Number(k.progressBps) || 0) / 100);
      return H.tr([
        `<span class="strong">${esc(r.cityName)}</span><div class="small muted">${esc(r.cityLevelLabel || '')}</div>`,
        esc(r.userNickname || '—'),
        window.extStatusBadge(r.status),
        `¥${esc(k.annualNetCYuan || '0.00')} / ¥${esc(k.targetNetCYuan || '0.00')}<div class="small muted">完成率 ${pct.toFixed(1)}%${k.orderProgressBps != null ? ` · 单量完成率 ${(Number(k.orderProgressBps) / 100).toFixed(1)}%` : ''}</div><div style="margin-top:4px">${H.progress(pct.toFixed(1))}</div>`,
        `${esc(k.validOrders ?? 0)} 单<div class="small muted">GMV ¥${esc(k.gmvYuan || '0.00')}</div>`,
        `¥${esc(k.regionalAwardYuan || '0.00')}`,
        k.qualified ? bd('达标', 'ok') : bd('未达标', 'warn'),
        `${esc(k.quoteYuan || '0.00')}<div class="small muted">${esc(r.expireText || '')}${r.daysToExpire != null ? ` · 剩余 ${r.daysToExpire} 天` : ''}</div>`
      ]);
    });
    return H.head('区域经营总览', '各城市代理经营 KPI、区域代理津贴支出与续费报价汇总', [
      `<button class="btn" onclick="AdminExt.reload('region-overview')">刷新</button>`
    ]) +
      H.notice('数据口径：按代理商当前考核周期内授权城市的本地生活有效订单汇总，不同城市等级执行不同年度净佣金 C 目标与有效订单门槛。<b>资金链路（v5）：</b>订单渠道结算净佣金 C 是唯一分配池；自购返利 45% C、分享佣金 Lv1/Lv2/Lv3 20%/25%/30% C、团长管理津贴 5% C；<b>区域代理津贴 = 平台实际分给用户/推客/团长的佣金（自购返利 + 分享佣金 + 团长管理津贴）× 10%</b>，不是按订单净佣金 C 或平台留存计算，也不是平台额外补贴；平台留存 = C − 各项分配，平台最低留存 10% C（代理本人购买/分享不发放，兼团长不重复拿团长津贴，员工订单同样计入且受封顶约束）；一个城市仅一个代理账号。', 'blue') +
      H.kpis([
        ['代理商', `${t.activeAgentCount || 0} 生效 / ${t.agentCount || 0} 家`, `达标 ${t.qualifiedCount || 0} 家`],
        ['有效订单', t.validOrders || 0, '本地生活已结算/已核销'],
        ['年度净佣金 C', `¥${t.annualNetCYuan || '0.00'}`, `GMV ¥${t.gmvYuan || '0.00'}`],
        ['区域代理津贴支出', `¥${t.regionalAwardYuan || '0.00'}`, `续费报价合计 ¥${t.quotedRenewalYuan || '0.00'}`]
      ]) +
      H.card('城市经营明细', H.table(['城市', '代理商', '状态', '年度净佣金 C 进度', '有效订单 / GMV', '区域代理津贴', 'KPI 结果', '续费报价 / 到期'], rows.length ? rows : [`<tr><td colspan="8" style="text-align:center;color:#8a96aa">暂无区域代理数据</td></tr>`]), { plain: true, sub: `生成时间 ${dText(ov.generatedAt)}` });
  };
})();
