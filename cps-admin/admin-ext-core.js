/* 管理端扩展 - 核心：权限菜单、强制改密、数据加载、公共工具 */
(function () {
  'use strict';
  const PAGE_PERMS = {
    'dash-home': 'dashboard:read',
    'rp-overview': 'reports:read', 'rp-realtime': 'reports:read',
    'ch-list': 'channels:read', 'ch-assign': 'channels:read', 'ch-pool': 'channels:read', 'ch-rotation': 'channels:read',
    'pr-goods': 'catalog:read', 'pr-activities': 'catalog:read', 'pr-platforms': 'catalog:read',
    'us-list': 'users:read', 'us-map': 'users:read', 'us-promoters': 'promoters:read',
    'or-list': 'orders:read', 'or-recovery': 'orders:read',
    'wd-review': 'withdraw:read', 'rk-tickets': 'tickets:read',
    'sy-audit': 'audit:read', 'fi-config': 'config:read',
    'role-plans': 'roles:read', 'role-applications': 'applications:read',
    'region-agents': 'regions:read', 'region-overview': 'regions:read',
    'emp-reports': 'employees:read', 'emp-list': 'employees:read', 'emp-changes': 'employees:read',
    'acc-partners': 'partners:read', 'acc-platform': 'accounts:read', 'acc-me': null
  };
  const ALL_MODULES = (typeof MODULES !== 'undefined' ? MODULES : []).map(m => ({ ...m, pages: m.pages.slice() }));

  function money(cents) { return (Number(cents || 0) / 100).toFixed(2); }
  function dText(ts) { if (!ts) return '—'; const d = new Date(Number(ts)); const p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; }
  function dayText(ts) { if (!ts) return '—'; const d = new Date(Number(ts)); const p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; }
  function bd(t, type) { return `<span class="badge ${type || 'off'}">${esc(t)}</span>`; }
  function loadingCard(title) { return H.head(title || '加载中', '正在读取服务端数据…') + H.card('', '<div class="notice blue">数据加载中，请稍候…</div>'); }
  function numInput(id, label, val, step) {
    return `<div class="field"><label>${esc(label)}</label><input class="input" id="${id}" type="number" step="${step || '1'}" value="${val === null || val === undefined ? '' : esc(val)}"></div>`;
  }
  const STATUS_BADGE = { active: 'ok', pending: 'warn', pending_review: 'warn', pending_pay: 'warn', pending_activate: 'info', rejected: 'danger', cancelled: 'off', expired: 'off', revoked: 'danger', disabled: 'danger', pending_claim: 'warn', unbound: 'off', approved: 'ok' };

  const Ext = {
    perms: null,
    data: {
      plans: null, paymentInfo: null, planVersions: {}, apps: null, agents: null, overview: null,
      reports: null, policy: null, employees: null, orgTargets: null, changes: null,
      partners: null, candidates: null, accounts: null, appSummary: null
    },
    loaded: {},
    loading: {},
    f: {
      appStatus: '', appRole: '', appKw: '', agentStatus: '', agentKw: '',
      repStatus: '', repKw: '', empStatus: '', empType: '', empKw: '',
      chgStatus: '', partnerStatus: '', partnerKw: '', accStatus: '', accKw: '',
      userTab: 'all', userKw: '', userRisk: 'all', userOpened: '', userRole: 'all',
      promoterLevel: 'all', promoterKw: '', inviteKw: '', dashRange: '7'
    },
    can(perm) {
      if (!perm) return true;
      if (!this.perms) return true;
      return this.perms.has('*') || this.perms.has(perm);
    },
    onAuth(res) {
      const u = (res && res.user) || (window.AdminAPI && AdminAPI.user) || {};
      if (Array.isArray(u.permissions)) this.perms = new Set(u.permissions);
      else this.perms = null;
      this.loaded = {}; this.loading = {};
      this.applyMenu();
      // 角色申请待处理红色消息角标：登录后立即拉取并定时刷新
      this.refreshBadges();
      if (!this._badgeTimer) {
        this._badgeTimer = setInterval(() => {
          if (window.AdminAPI) this.refreshBadges();
        }, 60000);
      }
      if (u.mustChangePassword) this.showForcePassword();
    },
    refreshBadges() {
      const A = window.AdminAPI;
      if (!A || typeof A.tierApplicationSummary !== 'function' || !this.can('applications:read')) {
        this.setNotice('role-applications', 0);
        return Promise.resolve();
      }
      return A.tierApplicationSummary().then(summary => {
        this.data.appSummary = summary || {};
        const n = Number(summary && summary.pendingAction) || ((Number(summary && summary.pendingReview) || 0) + (Number(summary && summary.pendingActivate) || 0));
        this.setNotice('role-applications', n);
      }).catch(() => {});
    },
    setNotice(page, n) {
      window.ADMIN_NOTICES = window.ADMIN_NOTICES || {};
      const val = Math.max(0, Number(n) || 0);
      const changed = (Number(window.ADMIN_NOTICES[page]) || 0) !== val;
      window.ADMIN_NOTICES[page] = val;
      this.updateNoticeUI();
      if (changed && typeof activePage !== 'undefined' && activePage === 'dash-home' && typeof renderPage === 'function') renderPage();
    },
    updateNoticeUI() {
      const n = Number((window.ADMIN_NOTICES || {})['role-applications']) || 0;
      const chip = document.getElementById('appChip');
      const badge = document.getElementById('appBadge');
      if (chip) chip.style.display = n > 0 ? '' : 'none';
      if (badge) badge.textContent = n > 99 ? '99+' : String(n);
      if (typeof renderSide === 'function') renderSide();
    },
    applyMenu() {
      if (typeof MODULES === 'undefined' || !ALL_MODULES.length) return;
      const allowed = ALL_MODULES.map(m => ({
        ...m,
        pages: m.pages.filter(p => this.can(PAGE_PERMS[p[0]]))
      })).filter(m => m.pages.length);
      MODULES.length = 0;
      allowed.forEach(m => MODULES.push(m));
    },
    load(page) {
      const A = window.AdminAPI;
      if (!A) return Promise.resolve();
      if (page === 'role-plans') {
        return Promise.all([A.tierPlans(), A.tierPaymentInfo().catch(() => null), A.recruitContent().catch(() => null)]).then(([plans, pay, recruit]) => {
          this.data.plans = (plans && plans.items) || [];
          this.data.paymentInfo = pay;
          this.data.recruitContent = recruit || null;
        });
      }
      if (page === 'role-applications') {
        return A.tierApplications({ limit: 200 }).then(res => {
          this.data.apps = (res && res.items) || [];
          this.refreshBadges();
        });
      }
      if (page === 'region-agents') {
        return A.regionAgents({ limit: 200 }).then(res => { this.data.agents = (res && res.items) || []; });
      }
      if (page === 'region-overview') {
        return A.regionOverview().then(res => { this.data.overview = res || null; });
      }
      if (page === 'emp-reports') {
        return Promise.all([A.employeeReports({ limit: 200 }), A.employeePolicy().catch(() => null)]).then(([r, p]) => {
          this.data.reports = (r && r.items) || [];
          this.data.policy = p || { autoApprove: false };
        });
      }
      if (page === 'emp-list') {
        return Promise.all([A.employees({ limit: 200 }), A.orgTargets().catch(() => ({ leaders: [], agents: [] }))]).then(([r, t]) => {
          this.data.employees = (r && r.items) || [];
          this.data.orgTargets = t || { leaders: [], agents: [] };
        });
      }
      if (page === 'emp-changes') {
        return Promise.all([A.employeeChangeRequests({ limit: 200 }), A.employeePolicy().catch(() => null), A.orgTargets().catch(() => ({ leaders: [], agents: [] }))]).then(([r, p, t]) => {
          this.data.changes = (r && r.items) || [];
          this.data.policy = p || { autoApprove: false };
          this.data.orgTargets = t || { leaders: [], agents: [] };
        });
      }
      if (page === 'acc-partners') {
        return Promise.all([A.partners({ limit: 200 }), A.partnerCandidates().catch(() => [])]).then(([r, c]) => {
          this.data.partners = (r && r.items) || [];
          this.data.candidates = Array.isArray(c) ? c : (c && c.items) || [];
        });
      }
      if (page === 'acc-platform') {
        return A.accounts({ accountType: 'platform', limit: 200 }).then(r => { this.data.accounts = (r && r.items) || []; });
      }
      return Promise.resolve();
    },
    ensure(page) {
      if (this.loaded[page] || this.loading[page]) return;
      if (page === 'acc-me') { this.loaded[page] = true; return; }
      this.loading[page] = true;
      this.load(page).then(() => {
        this.loading[page] = false; this.loaded[page] = true;
        if (activePage === page && typeof renderPage === 'function') renderPage();
      }).catch(e => {
        this.loading[page] = false;
        toast('加载失败：' + ((e && e.message) || e));
        if (activePage === page && typeof renderPage === 'function') renderPage();
      });
    },
    reload(page) {
      this.loaded[page] = false;
      if (activePage === page) renderPage();
      this.ensure(page);
    },
    // 已取消二次密码验证：管理端修改操作直接执行
    requirePassword() {
      return Promise.resolve('');
    },
    showForcePassword() {
      if (document.getElementById('forcePwdMask')) return;
      const mask = document.createElement('div');
      mask.id = 'forcePwdMask';
      mask.style.cssText = 'position:fixed;inset:0;background:rgba(10,18,32,.55);z-index:9999;display:flex;align-items:center;justify-content:center;padding:20px';
      mask.innerHTML = `<div style="background:#fff;border-radius:14px;padding:24px;width:min(420px,100%);box-shadow:0 20px 60px rgba(0,0,0,.3)">
        <h3 style="margin:0 0 6px;font-size:16px">首次登录请修改密码</h3>
        <p style="margin:0 0 14px;font-size:12px;color:#7a869c">为保障账号安全，需先设置新密码后才能继续使用管理端。</p>
        <div class="field" style="margin-bottom:10px"><label>原密码</label><input class="input" id="fp_old" type="password" autocomplete="current-password"></div>
        <div class="field" style="margin-bottom:10px"><label>新密码（8 位以上，含字母和数字）</label><input class="input" id="fp_new" type="password" autocomplete="new-password"></div>
        <div class="field" style="margin-bottom:10px"><label>确认新密码</label><input class="input" id="fp_new2" type="password" autocomplete="new-password"></div>
        <div id="fp_err" style="color:#c0392b;font-size:12px;min-height:18px;margin-bottom:8px"></div>
        <button class="btn primary" style="width:100%;justify-content:center" onclick="AdminExt.submitForcePassword(this)">确认修改</button>
        <button class="btn ghost" style="width:100%;justify-content:center;margin-top:8px" onclick="AdminExt.forceLogout()">退出登录</button>
      </div>`;
      document.body.appendChild(mask);
    },
    forceLogout() {
      if (window.adminLogoutConfirm) window.adminLogoutConfirm();
    },
    submitForcePassword(btn) {
      const oldPassword = (document.getElementById('fp_old') || {}).value || '';
      const newPassword = (document.getElementById('fp_new') || {}).value || '';
      const newPassword2 = (document.getElementById('fp_new2') || {}).value || '';
      const errEl = document.getElementById('fp_err');
      const fail = m => { if (errEl) errEl.textContent = m; };
      if (!oldPassword) return fail('请输入原密码');
      if (newPassword.length < 8) return fail('新密码至少 8 位');
      if (newPassword !== newPassword2) return fail('两次输入的新密码不一致');
      if (btn) { btn.disabled = true; btn.textContent = '提交中…'; }
      window.AdminAPI.changePassword({ oldPassword, newPassword }).then(() => {
        if (window.AdminAPI.user) window.AdminAPI.user.mustChangePassword = false;
        const m = document.getElementById('forcePwdMask'); if (m) m.remove();
        toast('密码修改成功');
        if (typeof Live !== 'undefined' && Live && typeof Live.refresh === 'function') Live.refresh();
        else if (typeof renderPage === 'function') renderPage();
      }).catch(e => {
        fail((e && e.message) || '修改失败');
        if (btn) { btn.disabled = false; btn.textContent = '确认修改'; }
      });
    }
  };
  window.AdminExt = Ext;
  window.extMoney = money; window.extDText = dText; window.extDayText = dayText;
  window.extBd = bd; window.extLoadingCard = loadingCard; window.extNumInput = numInput;
  window.extStatusBadge = function (s) { return bd(s, STATUS_BADGE[s] || 'off'); };
  window.extSetF = function (key, value) { Ext.f[key] = value; renderPage(); };
  window.extCopyText = function (text) {
    const s = String(text || '').trim();
    if (!s) return;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(s).then(() => toast('已复制：' + s)).catch(() => window.prompt('复制联系方式', s));
      } else window.prompt('复制联系方式', s);
    } catch (e) { window.prompt('复制联系方式', s); }
  };

  const origRenderSide = window.renderSide;
  window.renderSide = function () {
    Ext.applyMenu();
    return origRenderSide();
  };
})();
