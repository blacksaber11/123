/* 管理端 · CPS活动广场（分类展示、展示开关、系统自动上下架 + 手动编辑活动） */
(function () {
  'use strict';
  const esc = s => String(s === null || s === undefined ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const escAttr = s => esc(s).replace(/'/g, '&#39;');
  const dt = ts => { if (!ts) return '—'; if (window.fmtTime) return fmtTime(ts); const d = new Date(Number(ts)); const p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; };
  const dOnly = ts => { if (!ts) return '长期'; const d = new Date(Number(ts)); const p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; };

  const SCENE_LABEL = { waimai: '外卖', groupbuy: '团购', hotel: '酒店民宿', ticket: '门票', travel: '出行', ride: '打车', movie: '电影票', instant: '闪购', ec: '电商', software: '软件会员', express: '快递', other: '其他' };
  const CATS = [['all', '全部活动'], ['waimai', '外卖'], ['groupbuy', '团购'], ['hotel', '酒店民宿'], ['ticket', '门票'], ['travel', '出行'], ['ride', '打车'], ['movie', '电影票'], ['instant', '闪购'], ['ec', '电商'], ['software', '软件会员'], ['express', '快递'], ['other', '其他']];
  const CAT_KEYS = CATS.map(x => x[0]).filter(k => k !== 'all' && k !== 'other');
  const ACT_TYPE_LABEL = { coupon: '优惠券', bonus: '奖励', commission_boost: '加佣', subsidy: '补贴', policy: '政策', other: '其他' };
  const AS = { data: null, loading: false, error: '', cat: 'all', status: 'all', src: 'all', platform: 'all', kw: '', statusFromCache: 0 };

  function actCatOf(a) { const s = String((a && a.scene) || ''); return CAT_KEYS.includes(s) ? s : 'other'; }
  function actStatus(a) {
    const now = Date.now();
    if (a.displayEnabled === false) return ['已隐藏', 'off'];
    if (a.status === 'online') {
      if (a.endAt && Number(a.endAt) <= now) return ['已过期', 'warn'];
      if (a.startAt && Number(a.startAt) > now) return ['未开始', 'info'];
      return ['在线', 'ok'];
    }
    if (a.offlineReason === 'expired') return ['已过期', 'off'];
    if (a.offlineReason === 'upstream_unavailable' || a.offlineReason === 'upstream_removed') return ['上游失效', 'off'];
    if (a.offlineReason === 'admin_offline') return ['已手动下架', 'off'];
    return ['已下线', 'off'];
  }
  function sourceLabel(a) { const s = String((a && a.source) || ''); return s === 'jutuike' ? 'CPS平台同步' : (s === 'manual' ? '手动创建' : (s === 'official_site' ? '官方站点' : (s || '平台活动'))); }
  function loadActivities(force) {
    if (AS.loading) return;
    if (AS.data && !force) return;
    AS.loading = true; AS.error = '';
    AdminAPI.activities().then(v => {
      AS.data = Array.isArray(v) ? v : ((v && v.items) || []);
      AS.loading = false;
      if (typeof activePage !== 'undefined' && activePage === 'pr-activities' && typeof renderPage === 'function') renderPage();
    }).catch(e => {
      AS.loading = false; AS.error = (e && e.message) || '加载活动失败';
      if (typeof activePage !== 'undefined' && activePage === 'pr-activities' && typeof renderPage === 'function') renderPage();
    });
  }
  function reloadActivities() {
    AS.data = null; AS.loading = false;
    loadActivities(true);
  }
  window.extActRefresh = function () { reloadActivities(); };

  function renderActivities() {
    if (!AS.data && !AS.loading && !AS.error) loadActivities(false);
    const head = H.head('CPS活动广场', '活动分类展示 · 管理端控制展示与否 · 系统自动上下架过期/失效活动 · 支持手动新建与编辑活动', [
      `<button class="btn primary" onclick="extActSync()">立即同步CPS活动</button>`,
      `<button class="btn" onclick="extActMaintain()">清理失效 / 巡检链接</button>`,
      `<button class="btn" onclick="extActEdit()">新建活动</button>`,
      `<button class="btn ghost" onclick="extActRefresh()">刷新</button>`
    ]);
    if (AS.error && !AS.data) return head + `<div class="notice red">活动加载失败：${esc(AS.error)} <button class="btn sm" style="margin-left:8px" onclick="extActRefresh()">重试</button></div>`;
    if (!AS.data) return head + `<div class="card"><div class="card-b"><div class="notice blue" style="margin:0">正在读取活动数据…</div></div></div>`;
    const all = AS.data;
    const now = Date.now();
    const kw = String(AS.kw || '').trim().toLowerCase();
    const platformSet = Array.from(new Set(all.map(a => a.platform || '精选活动'))).sort();
    const catCounts = { all: all.length };
    CATS.forEach(c => { if (c[0] !== 'all') catCounts[c[0]] = 0; });
    all.forEach(a => { const c = actCatOf(a); catCounts[c] = (catCounts[c] || 0) + 1; });
    const list = all.filter(a => {
      if (AS.cat !== 'all' && actCatOf(a) !== AS.cat) return false;
      if (AS.src === 'jutuike' && a.source !== 'jutuike') return false;
      if (AS.src === 'manual' && a.source === 'jutuike') return false;
      if (AS.platform !== 'all' && (a.platform || '精选活动') !== AS.platform) return false;
      const st = actStatus(a);
      if (AS.status === 'online' && st[0] !== '在线' && st[0] !== '未开始') return false;
      if (AS.status === 'offline' && !['已下线', '已手动下架', '上游失效'].includes(st[0])) return false;
      if (AS.status === 'expired' && st[0] !== '已过期') return false;
      if (AS.status === 'hidden' && a.displayEnabled !== false) return false;
      if (kw && ![a.title, a.platform, a.rules, a.id, a.category, a.actId].filter(Boolean).join(' ').toLowerCase().includes(kw)) return false;
      return true;
    });
    const onlineVisible = all.filter(a => a.status === 'online' && a.displayEnabled !== false && (!a.endAt || Number(a.endAt) > now) && (!a.startAt || Number(a.startAt) <= now)).length;
    const hidden = all.filter(a => a.displayEnabled === false).length;
    const offline = all.filter(a => a.status !== 'online').length;
    const synced = all.filter(a => a.source === 'jutuike').length;
    const catTabs = CATS.map(([k, label]) => `<button class="fchip ${AS.cat === k ? 'active' : ''}" onclick="extActSet('cat','${k}')">${label} <span class="small muted">${catCounts[k] || 0}</span></button>`).join('');
    const stOpts = [['all', '全部状态'], ['online', '在线 / 未开始'], ['offline', '已下线'], ['expired', '已过期'], ['hidden', '已隐藏']].map(([v, t]) => `<option value="${v}" ${AS.status === v ? 'selected' : ''}>${t}</option>`).join('');
    const srcOpts = [['all', '全部来源'], ['jutuike', 'CPS平台同步'], ['manual', '手动创建']].map(([v, t]) => `<option value="${v}" ${AS.src === v ? 'selected' : ''}>${t}</option>`).join('');
    const platOpts = `<option value="all">全部平台</option>` + platformSet.map(p => `<option value="${escAttr(p)}" ${AS.platform === p ? 'selected' : ''}>${esc(p)}</option>`).join('');
    const rows = list.slice(0, 500).map(a => {
      const st = actStatus(a);
      const shown = a.displayEnabled !== false;
      const valid = `${dOnly(a.startAt)} ~ ${dOnly(a.endAt)}`;
      return H.tr([
        `<span class="strong">${esc(a.title || a.id)}</span><div class="small muted">${esc(a.id)}${a.actId ? ' · 上游活动ID=' + esc(a.actId) : ''}${a.category ? ' · ' + esc(a.category) : ''}</div>${a.rules ? `<details class="small" style="margin-top:6px"><summary>查看活动规则</summary><div style="white-space:pre-wrap;margin-top:4px">${esc(a.rules)}</div></details>` : '<div class="small muted">上游未提供活动规则</div>'}`,
        `${esc(a.platform || '精选活动')}<div class="small muted">${esc(SCENE_LABEL[actCatOf(a)] || actCatOf(a))} · ${esc(ACT_TYPE_LABEL[a.type] || a.type || '优惠券')}${a.highValue ? ' · 高返' : ''}${a.commissionRate ? ' · 佣金 ' + esc(a.commissionRate) : ''}</div>${a.faceValue ? `<div class="small muted">优惠面值：¥${esc(a.faceValue)}</div>` : ''}${a.settlementTime ? `<div class="small muted">结算：${esc(a.settlementTime)}</div>` : ''}`,
        `<span class="small">${esc(valid)}</span>${a.lastLinkCheckAt ? `<div class="small muted">链接巡检：${dt(a.lastLinkCheckAt)} ${a.linkOk ? '正常' : '异常'}</div>` : ''}`, 
        `${H.badge(st[0], st[1])}${a.offlineReason ? `<div class="small muted">${esc(a.offlineReason)}</div>` : ''}`,
        shown ? `${H.badge('用户端展示', 'ok')}` : `${H.badge('用户端已隐藏', 'off')}`,
        `<span class="small">${esc(sourceLabel(a))}</span>`,
        [
          `<button class="btn sm" onclick="extActEdit('${escAttr(a.id)}')">编辑</button>`,
          shown
            ? `<button class="btn sm danger" onclick="extActToggleDisplay('${escAttr(a.id)}',false)">隐藏</button>`
            : `<button class="btn sm primary" onclick="extActToggleDisplay('${escAttr(a.id)}',true)">展示</button>`,
          a.status === 'online'
            ? `<button class="btn sm" onclick="extActToggleStatus('${escAttr(a.id)}','online')">下架</button>`
            : `<button class="btn sm" onclick="extActToggleStatus('${escAttr(a.id)}','offline')">上架</button>`,
          `<button class="btn sm" onclick="adminActivityLink('${escAttr(a.id)}')">取链</button>`
        ].join(' ')
      ]);
    });
    return head +
      H.notice('系统每 10 分钟自动下线已过期活动、下架上游失效活动并抽样巡检链接；未到开始时间的活动暂不展示。「隐藏」仅控制用户端活动广场是否展示，不改变上下架状态；「上架/下架」控制活动参与状态；点「编辑」可手动修改标题、分类、平台、展示时间、规则与展示开关。', 'blue') +
      `<div class="dash-kpis">
        <div class="dkpi tone-blue"><div class="dkpi-top"><span class="dkpi-ico">活</span><span>活动总数</span></div><div class="dkpi-val">${all.length}<small>条</small></div><div class="dkpi-foot">CPS 平台同步 ${synced} 条</div></div>
        <div class="dkpi tone-green"><div class="dkpi-top"><span class="dkpi-ico">展</span><span>用户端展示中</span></div><div class="dkpi-val">${onlineVisible}<small>条</small></div><div class="dkpi-foot">在线且未隐藏 · 当前用户端可见</div></div>
        <div class="dkpi tone-amber"><div class="dkpi-top"><span class="dkpi-ico">隐</span><span>已隐藏</span></div><div class="dkpi-val">${hidden}<small>条</small></div><div class="dkpi-foot">管理端手动关闭展示</div></div>
        <div class="dkpi tone-slate"><div class="dkpi-top"><span class="dkpi-ico">下</span><span>已下线 / 过期</span></div><div class="dkpi-val">${offline}<small>条</small></div><div class="dkpi-foot">系统自动或手动下架</div></div>
      </div>` +
      `<div class="card">
        <div class="filter-bar" style="flex-wrap:wrap">${catTabs}</div>
        <div class="filter-bar" style="background:#fff">
          <select class="select" onchange="extActSet('status',this.value)">${stOpts}</select>
          <select class="select" onchange="extActSet('src',this.value)">${srcOpts}</select>
          <select class="select" onchange="extActSet('platform',this.value)">${platOpts}</select>
          <input class="input" id="extActKw" style="max-width:240px" placeholder="搜索活动标题 / 平台 / 分类 / ID" value="${escAttr(AS.kw || '')}" onkeydown="if(event.key==='Enter')extActSearch()">
          <button class="btn" onclick="extActSearch()">搜索</button>
          <button class="btn ghost" onclick="extActReset()">重置</button>
          <span class="spacer small muted">当前分类 ${esc((CATS.find(c => c[0] === AS.cat) || CATS[0])[1])} · 筛选结果 ${list.length} / 全部 ${all.length} 条</span>
        </div>
        ${H.table(['活动', '平台 / 分类 / 类型', '有效期', '活动状态', '用户端展示', '来源', '操作'], rows.length ? rows : [`<tr><td colspan="7" style="text-align:center;color:#8a96aa">当前条件下没有活动，请切换分类或重置筛选</td></tr>`])}
      </div>` +
      H.note('活动展示规则：仅当 状态=在线 且 未隐藏 且 已到开始时间 且 未过期 且 平台白名单允许 时，用户端活动广场才会展示；同一活动可按场景分类查看。');
  }

  function setF(key, val) { AS[key] = val; renderPage(); }
  window.extActSet = function (key, val) { setF(key, val); };
  window.extActSearch = function () { const el = document.getElementById('extActKw'); AS.kw = el ? el.value.trim() : ''; renderPage(); };
  window.extActReset = function () { AS.cat = 'all'; AS.status = 'all'; AS.src = 'all'; AS.platform = 'all'; AS.kw = ''; renderPage(); };

  window.extActToggleDisplay = async function (id, enabled) {
    try {
      await AdminAPI.setActivityDisplay(id, { enabled: !!enabled });
      toast(enabled ? '已在用户端展示' : '已隐藏，用户端活动广场不再展示');
      reloadActivities();
    } catch (e) { alert('操作失败：' + ((e && e.message) || e)); }
  };
  window.extActToggleStatus = async function (id, currentStatus) {
    try {
      await AdminAPI.setActivityStatus(id, { status: currentStatus });
      toast(currentStatus === 'online' ? '已下架' : '已上架');
      reloadActivities();
    } catch (e) { alert('操作失败：' + ((e && e.message) || e)); }
  };
  window.extActSync = async function () {
    try {
      toast('正在同步CPS活动…');
      const res = await AdminAPI.syncActivities();
      window.alert(`同步完成：拉取 ${res.fetched || 0} 条，更新 ${res.upserted || 0} 条，下线 ${res.offline || 0} 条`);
      reloadActivities();
    } catch (e) { alert('同步失败：' + ((e && e.message) || e)); }
  };
  window.extActMaintain = async function () {
    try {
      toast('正在清理失效活动并巡检链接…');
      const res = await AdminAPI.maintainActivities({ probe: true, probeLimit: 6 });
      const s = (res && res.summary) || res || {};
      window.alert(`巡检完成：过期下线 ${s.expiredOffline || 0} 条，失效活动商品下架 ${s.productsOffline || 0} 个，链接巡检 ${s.linkChecked || 0} 条（上游失效 ${s.linkOffline || 0} 条）${s.skippedProbe ? '，本轮未执行外部链接探测' : ''}`);
      reloadActivities();
    } catch (e) { alert('巡检失败：' + ((e && e.message) || e)); }
  };

  function toLocalInput(ms) {
    if (!ms) return '';
    const d = new Date(Number(ms)); const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
  }
  window.extActEdit = function (id) {
    const a = id ? (AS.data || []).find(x => x.id === id) : null;
    const v = a || { scene: 'ec', type: 'coupon', status: 'online', displayEnabled: true, faceValue: 0 };
    const isEdit = !!a;
    const sceneOpts = CATS.filter(c => c[0] !== 'all').map(([k, label]) => `<option value="${k}" ${(v.scene || 'ec') === k ? 'selected' : ''}>${label}</option>`).join('');
    const typeOpts = Object.keys(ACT_TYPE_LABEL).map(k => `<option value="${k}" ${(v.type || 'coupon') === k ? 'selected' : ''}>${ACT_TYPE_LABEL[k]}</option>`).join('');
    const body = `<div class="form-grid">
      ${H.field('活动标题', `<input class="input" id="act_title" maxlength="120" value="${escAttr(v.title || '')}">`, '', true)}
      ${H.field('场景分类', `<select class="select" id="act_scene">${sceneOpts}</select>`)}
      ${H.field('活动类型', `<select class="select" id="act_type">${typeOpts}</select>`)}
      ${H.field('展示平台', `<input class="input" id="act_platform" maxlength="40" value="${escAttr(v.platform || '')}" placeholder="如 美团 / 京东 / 淘宝">`)}
      ${H.field('细分品类', `<input class="input" id="act_category" maxlength="40" value="${escAttr(v.category || '')}" placeholder="如 外卖红包 / 酒店 / 火锅">`)}
      ${H.field('优惠面值（元）', `<input class="input" id="act_faceValue" type="number" step="0.01" value="${escAttr(String(Number(v.faceValue) || 0))}">`)}
      ${H.field('活动状态', `<select class="select" id="act_status"><option value="online" ${v.status !== 'offline' ? 'selected' : ''}>在线</option><option value="offline" ${v.status === 'offline' ? 'selected' : ''}>下架</option></select>`)}
      ${H.field('用户端展示', `<select class="select" id="act_display"><option value="true" ${v.displayEnabled !== false ? 'selected' : ''}>展示（活动广场可见）</option><option value="false" ${v.displayEnabled === false ? 'selected' : ''}>隐藏（仅后台保留）</option></select>`, '隐藏不改变上下架状态')}
      ${H.field('开始时间', `<input class="input" id="act_startAt" type="datetime-local" value="${toLocalInput(v.startAt)}">`, '留空表示立即生效')}
      ${H.field('结束时间', `<input class="input" id="act_endAt" type="datetime-local" value="${toLocalInput(v.endAt)}">`, '留空表示长期有效；到期系统自动下线')}
      ${H.field('入口链接（可选）', `<input class="input" id="act_entryUrl" value="${escAttr(v.entryUrl || '')}" placeholder="https://...">`)}
      ${H.field('活动图片（可选）', `<input class="input" id="act_image" value="${escAttr(v.image || '')}" placeholder="https://...">`)}
      ${H.field('活动规则', `<textarea class="input" id="act_rules" rows="3" style="height:auto;padding:8px" placeholder="活动规则说明">${esc(v.rules || '')}</textarea>`, '', true)}
      ${H.field('金豆/返利说明', `<input class="input" id="act_beanRule" maxlength="200" value="${escAttr(v.beanRule || '')}">`, '', true)}
    </div>${isEdit ? `<div class="small muted" style="margin-top:8px">活动ID：${esc(v.id)} · 来源：${esc(sourceLabel(v))}${v.actId ? ' · actId=' + esc(v.actId) : ''}</div>` : ''}`;
    openDrawer(isEdit ? '编辑活动 · ' + (v.title || v.id) : '新建活动', body, `<button class="btn ghost" onclick="closeDrawer()">取消</button><button class="btn primary" onclick="extActSave(${isEdit ? `'${escAttr(v.id)}'` : 'null'})">保存活动</button>`);
  };
  window.extActSave = async function (id) {
    const val = domId => { const el = document.getElementById(domId); return el ? String(el.value || '').trim() : ''; };
    const title = val('act_title');
    if (!title) { alert('请填写活动标题'); return; }
    const toMs = s => { if (!s) return null; const t = new Date(s).getTime(); return Number.isFinite(t) ? t : null; };
    const startAt = toMs(val('act_startAt')); const endAt = toMs(val('act_endAt'));
    if (startAt && endAt && startAt > endAt) { alert('开始时间不能晚于结束时间'); return; }
    const old = id ? (AS.data || []).find(x => x.id === id) : null;
    const payload = {
      title, scene: val('act_scene') || 'ec', type: val('act_type') || 'coupon',
      platform: val('act_platform'), category: val('act_category'),
      faceValue: Number(val('act_faceValue') || 0), status: val('act_status') === 'offline' ? 'offline' : 'online',
      displayEnabled: val('act_display') !== 'false',
      startAt, endAt, entryUrl: val('act_entryUrl'), image: val('act_image'),
      rules: val('act_rules'), beanRule: val('act_beanRule')
    };
    if (id) payload.id = id;
    if (old && old.actId) payload.actId = old.actId;
    try {
      await AdminAPI.saveActivity(payload);
      closeDrawer();
      toast(id ? '活动已保存' : '活动已创建');
      if (window.AdminLive) { AdminLive._pageLoaded['pr-activities'] = false; }
      reloadActivities();
    } catch (e) { alert('保存失败：' + ((e && e.message) || e)); }
  };

  RENDER['pr-activities'] = renderActivities;
})();
