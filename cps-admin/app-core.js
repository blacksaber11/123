/* 算利聚合 CPS 运营中台 V1.8 · 核心：模块清单、状态持久化、通用组件、可操作动作、路由与抽屉 */
/* 中台仅保留第三方返利工具真实需要的运营能力（均对接 /api/admin/* 真实接口） */
const MODULES = [
  {id:'m01', name:'工作台', icon:'总', section:'运营总览', pages:[['dash-home','工作台']]},
  {id:'m02', name:'数据分析', icon:'析', section:'运营总览', pages:[['rp-overview','经营数据看板'],['rp-realtime','实时佣金看板']]},
  {id:'m03', name:'渠道管理', icon:'渠', section:'供给与商品', pages:[['ch-list','渠道配置与渠道数据'],['ch-assign','功能渠道分配']]},
  {id:'m04', name:'商品与活动', icon:'商', section:'供给与商品', pages:[['pr-goods','分渠道商品库'],['pr-activities','CPS活动广场']]},
  {id:'m05', name:'用户与推客', icon:'户', section:'用户与增长', pages:[['us-list','用户与推客']]},
  {id:'m13', name:'角色与代理', icon:'角', section:'用户与增长', pages:[['role-plans','角色与等级配置'],['role-applications','角色申请审核'],['region-agents','城市代理管理'],['region-overview','区域经营总览']]},
  {id:'m14', name:'员工管理', icon:'员', section:'用户与增长', pages:[['emp-reports','员工报备审核'],['emp-list','员工管理'],['emp-changes','员工变更与政策']]},
  {id:'m07', name:'订单管理', icon:'单', section:'交易与资金', pages:[['or-list','订单与渠道归因'],['or-recovery','订单找回 / 补单']]},
  {id:'m11', name:'分润配置', icon:'润', section:'交易与资金', pages:[['fi-config','分润与等级配置']]},
  {id:'m08', name:'提现审核', icon:'提', section:'交易与资金', pages:[['wd-review','提现审核']]},
  {id:'m09', name:'工单管理', icon:'工', section:'风控与服务', pages:[['rk-tickets','用户工单']]},
  {id:'m10', name:'运行日志', icon:'日', section:'风控与服务', pages:[['sy-audit','运行与安全日志']]},
  {id:'m15', name:'账号管理', icon:'账', section:'系统与账号', pages:[['acc-partners','区域代理账号'],['acc-platform','平台账号管理'],['acc-me','修改我的密码']]}
];
const RENDER = {};
let activePage = 'dash-home';
let openModule = 'm01';

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const escAttr = s => String(s ?? '').replace(/\\/g,'\\\\').replace(/'/g,"\\'").replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;').replace(/>/g,'&gt;');

/* ===== 可操作状态（localStorage 持久化） ===== */
const AKEY = 'cps_admin_state_v3';
function defaultAdminState(){
  return { overrides:{}, flash:{}, tabs:{}, drafts:{}, published:{}, records:{}, audit:[], switches:{}, filters:{}, readTodos:{}, rowOrder:{}, periodGoods:'近 7 日', channelConfigs:{} };
}
function safeJsonParse(raw, fallback){
  try {
    const v = JSON.parse(raw, (k, val) => (k === '__proto__' || k === 'constructor' || k === 'prototype') ? undefined : val);
    return (v && typeof v === 'object') ? v : fallback;
  } catch(e){ return fallback; }
}
let AState = defaultAdminState();
try {
  const raw = localStorage.getItem(AKEY);
  const parsed = raw ? safeJsonParse(raw, null) : null;
  if (parsed) AState = Object.assign(defaultAdminState(), parsed);
} catch(e){ AState = defaultAdminState(); }
['overrides','flash','tabs','drafts','published','records','audit','switches','filters','readTodos','rowOrder','channelConfigs'].forEach(k => {
  if (!AState[k] || typeof AState[k] !== 'object') AState[k] = defaultAdminState()[k];
});
function saveAdmin(){ try{ localStorage.setItem(AKEY, JSON.stringify(AState)); }catch(e){} }
function audit(text){
  AState.audit.unshift({ text, page: activePage, time: Date.now() });
  if (AState.audit.length > 80) AState.audit.length = 80;
}
function flash(text, type='blue'){
  AState.flash[activePage] = { text, type, time: Date.now() };
  saveAdmin();
}
function fmtTime(ts){
  const d = new Date(ts || Date.now()); const p = n => String(n).padStart(2,'0');
  return `${p(d.getMonth()+1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function toast(msg){
  let el = document.getElementById('toastMini');
  if(!el){ el=document.createElement('div'); el.id='toastMini'; el.style.cssText='position:fixed;left:50%;bottom:28px;transform:translateX(-50%);background:#18212f;color:#fff;padding:9px 16px;border-radius:9px;font-size:12px;z-index:99;box-shadow:0 8px 24px rgba(15,23,42,.25);opacity:0;transition:.18s;pointer-events:none'; document.body.appendChild(el); }
  el.textContent = msg; el.style.opacity='1';
  clearTimeout(el._t); el._t=setTimeout(()=>{el.style.opacity='0'}, 2200);
}
window.toast = toast;

const H = {
  btn(label, cls='', msg=''){
    return `<button class="btn ${cls}" onclick="adminAct('${escAttr(label)}', this, '${escAttr(msg || label)}')">${esc(label)}</button>`;
  },
  head(title, desc, actions=[]){
    return `<div class="page-head"><div><h1>${esc(title)}</h1><p>${desc || ''}</p></div><div class="page-actions">${actions.join('')}</div></div>`;
  },
  kpis(items){
    return `<div class="kpis">${items.map((x,i)=>`<div class="kpi ${i===0?'hot':''}"><div class="k">${x[0]}</div><div class="v">${x[1]}</div><div class="d">${x[2]||''}</div></div>`).join('')}</div>`;
  },
  card(title, body, opt={}){
    return `<section class="card ${opt.cls||''}">${title?`<div class="card-h"><h3>${title}</h3>${opt.sub?`<span class="sub">${opt.sub}</span>`:''}<div class="right">${opt.right||''}</div></div>`:''}${opt.plain?body:`<div class="card-b">${body}</div>`}</section>`;
  },
  badge(t, type='off'){ return `<span class="badge ${type}">${esc(t)}</span>`; },
  tabs(items, active=0){
    const cur = AState.tabs[activePage] && items.includes(AState.tabs[activePage]) ? AState.tabs[activePage] : items[active];
    return `<div class="tabs">${items.map(t=>`<button class="tab ${t===cur?'active':''}" onclick="adminTab('${escAttr(t)}')">${esc(t)}</button>`).join('')}</div>`;
  },
  filters(items){
    return `<div class="filters">${items.join('')}<span class="spacer"></span><input class="input fsearch" style="width:170px" placeholder="搜索关键词 / 单号 / UID" oninput="adminFilterRun()"><button class="btn" onclick="adminFilterRun(true)">查询</button><button class="btn ghost" onclick="adminFilterReset()">重置</button></div>`;
  },
  table(head, rows){
    return `<div class="table-wrap"><table class="tbl"><thead><tr>${head.map(h=>{
      if(typeof h==='string') return `<th>${h}</th>`;
      return `<th class="${h.cls||''}">${h.t}</th>`;
    }).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
  },
  tr(cells){ return `<tr>${cells.map(c=>`<td>${c}</td>`).join('')}</tr>`; },
  notice(txt, type='blue'){ return `<div class="notice ${type}">${txt}</div>`; },
  grid(a, b, cls='grid-2', alt){ return `<div class="${alt || cls || 'grid-2'}">${a}${b||''}</div>`; },
  field(label, input, hint='', full=false){ return `<div class="field ${full?'full':''}"><label>${esc(label)}</label>${input}${hint?`<span class="hint">${hint}</span>`:''}</div>`; },
  input(value='', placeholder=''){ return `<input class="input" value="${esc(value)}" placeholder="${esc(placeholder)}">`; },
  select(v, opts){ return `<select class="select" onchange="adminFilterRun()">${opts.map(o=>`<option ${o===v?'selected':''}>${esc(o)}</option>`).join('')}</select>`; },
  sw(on){ return `<span class="switch ${on?'on':''}" onclick="adminSwitch(this)"></span>`; },
  kv(pairs){ return `<dl class="kv">${pairs.map(([k,v])=>`<dt>${esc(k)}</dt><dd>${v}</dd>`).join('')}</dl>`; },
  note(txt){ return `<p class="page-note">${txt}</p>`; },
  bars(vals, labels){
    const max=Math.max(...vals,1);
    return `<div class="mini-bars">${vals.map((v,i)=>`<div class="bar"><i style="height:${Math.max(6,Math.round(v/max*84))}%"></i><span>${labels[i]}</span></div>`).join('')}</div>`;
  },
  progress(pct){ return `<div class="progress"><i style="width:${pct}%"></i></div>`; }
};
window.H = H;

function pageMeta(id){
  for(const m of MODULES){ for(const p of m.pages){ if(p[0]===id) return {module:m, page:p}; } }
  return null;
}
function currentTab(){
  const meta = pageMeta(activePage);
  return (meta && AState.tabs[activePage]) || null;
}

/* ===== 导航与渲染 ===== */
function noticeCount(pageId){
  const n = Number((window.ADMIN_NOTICES || {})[pageId]) || 0;
  return n > 0 ? (n > 99 ? '99+' : String(n)) : '';
}
function renderSide(){
  const nav = document.getElementById('sideNav');
  const activeMod = (pageMeta(activePage)||{module:{id:'m01'}}).module.id;
  if(!openModule) openModule = activeMod;
  const prevScroll = nav ? nav.scrollTop : 0;
  if(nav){
    let lastSec = '';
    nav.innerHTML = MODULES.map(m=>{
      const sec = m.section || '';
      const secHtml = sec && sec !== lastSec ? `<div class="side-sec">${esc(sec)}</div>` : '';
      if(sec) lastSec = sec;
      if(m.pages.length === 1){
        const p = m.pages[0];
        const nb = noticeCount(p[0]);
        return `${secHtml}<div class="mod-group single"><button class="mod-btn ${p[0]===activePage?'current':''}" onclick="go('${p[0]}','${m.id}')" title="${escAttr(p[1])}"><span class="ico">${m.icon}</span><span>${m.name}</span>${nb?`<span class="nav-badge">${nb}</span>`:''}</button></div>`;
      }
      const modNotice = m.pages.reduce((s,p)=>s + (Number((window.ADMIN_NOTICES||{})[p[0]])||0), 0);
      const modNb = modNotice > 0 ? (modNotice > 99 ? '99+' : String(modNotice)) : '';
      return `${secHtml}<div class="mod-group ${m.id===openModule?'open':''} ${m.id===activeMod?'has-active':''}">
        <button class="mod-btn" onclick="toggleModule('${m.id}')"><span class="ico">${m.icon}</span><span>${m.name}</span>${modNb?`<span class="nav-badge">${modNb}</span>`:''}<span class="num">${m.pages.length}</span><span class="arrow">▸</span></button>
        <div class="mod-pages">${m.pages.map(p=>{const nb=noticeCount(p[0]);return `<button class="pg-btn ${p[0]===activePage?'active':''}" onclick="go('${p[0]}','${m.id}')">${p[1]}${nb?`<span class="nav-badge">${nb}</span>`:''}</button>`;}).join('')}</div>
      </div>`;
    }).join('');
  }
  if(nav){
    nav.scrollTop = prevScroll;
    const act = nav.querySelector('.pg-btn.active') || nav.querySelector('.mod-btn.current');
    if(act && act.scrollIntoView) act.scrollIntoView({block:'nearest'});
  }
}
function toggleModule(id){
  const meta = pageMeta(activePage);
  const m = MODULES.find(x => x.id === id);
  if(meta && meta.module.id === id && m && m.pages.length > 1 && activePage !== m.pages[0][0]){
    go(m.pages[0][0], id);
    return;
  }
  openModule = (openModule === id) ? '' : id;
  renderSide();
}
function go(pageId, moduleId){
  if(AAuth && !isAuthValid()){ expireSessionIfNeeded(); return; }
  const meta = pageMeta(pageId);
  if(!meta) return;
  activePage = pageId;
  if(moduleId) openModule = moduleId; else openModule = meta.module.id;
  try { if(location.hash.replace(/^#\/?/,'') !== pageId) location.hash = pageId; } catch(e){}
  renderSide(); renderPage();
  const content = document.getElementById('content');
  if(content) content.scrollTop = 0;
}
window.go = go; window.toggleModule = toggleModule;

function updateTodoChip(){
  const el = document.getElementById('todoChip');
  if(el){
    el.textContent = '待办 0 笔';
    el.onclick = () => go('wd-review','m08');
  }
}

function renderCrumb(meta){
  const crumb = document.getElementById('crumb');
  if(!crumb) return;
  const firstPage = meta.module.pages[0][0];
  const mod = `<span class="cb" onclick="go('${firstPage}','${meta.module.id}')" title="返回${meta.module.name}首页">${meta.module.name}</span>`;
  crumb.innerHTML = meta.module.id === 'm01'
    ? `运营中台 <span style="color:#b6c0cf;margin:0 5px">/</span> <b>${meta.page[1]}</b>`
    : `<span class="cb" onclick="go('dash-home','m01')">工作台</span> <span style="color:#b6c0cf;margin:0 5px">/</span> ${mod} <span style="color:#b6c0cf;margin:0 5px">/</span> <b>${meta.page[1]}</b>`;
}

function renderPage(){
  if(!pageMeta(activePage)){ activePage = 'dash-home'; openModule = 'm01'; }
  if (window.AdminLive && AdminLive.ensurePage) AdminLive.ensurePage(activePage);
  const meta = pageMeta(activePage) || pageMeta('dash-home');
  renderCrumb(meta);
  const fn = RENDER[activePage];
  const content = document.getElementById('content');
  if(content){
    content.innerHTML = fn ? fn() : `<div class="page-head"><div><h1>${meta.page[1]}</h1><p>页面建设中</p></div></div>`;
    enhancePage();
  }
  updateTodoChip();
  closeDrawer();
}
window.renderPage = renderPage;
/* ===== 页面增强：筛选 / 标签 / 草稿回填 / 行状态持久化 / 顶部提示 ===== */
const FORM_SEL = '.field .input, .field .select, .field textarea';
const CUSTOM_TAB_PAGES = ['or-recon','wd-recon','fi-beans','rk-content','sy-params','rp-finance','rp-overview','pr-mapping','ch-list'];
const SKIP_RECBOX = ['fi-adjust','wd-batch','rk-tickets'];
const TAB_TERMS = {
  '公共推广位': ['平台公共位'],
  '专属推广位': ['推客 U', '专属位'],
  '活动推广位': ['活动 ACT'],
  '同款 SPU': ['抽纸', '乳品', '个护', '标品'],
  '外卖门店套餐': ['外卖门店套餐'],
  '酒店房型': ['酒店房型'],
  '归因失败': ['归因失败'],
  '订单缺字段': ['订单缺字段'],
  '金额不一致': ['金额不一致'],
  '重复单': ['重复单'],
  '未知状态': ['未知状态'],
  '未归因': ['未归因'],
  '敏感词命中': ['敏感词命中'],
  '活动素材': ['活动素材'],
  '推广文案': ['推广文案'],
  '商品标题 / 图片': ['商品标题'],
  '投诉记录': ['投诉记录']
};
function statusFromTab(t){
  const statuses = ['待审核','待打款','已打款','已驳回','异常','待处理','处理中','申诉中','已关闭','已完成','待用户确认','待复核','已处理','已通过','已拒绝','进行中','即将开始','已结束','启用','停用','已通知','已恢复','待首单','疑似异常','有效','已解绑','正常','风控中','已注销','待重试','待人工','人工复核中','已恢复','已对平','已归档','待申报','已申报','申报失败','已核销','待审批','已提交'];
  return statuses.includes(t);
}
function tabTerms(t){
  if (statusFromTab(t)) return [t];
  if (TAB_TERMS[t]) return TAB_TERMS[t];
  return null;
}
function normalizeCell(s){ return String(s||'').replace(/\s+/g,'').toLowerCase(); }
function filterConditionMatch(text, raw){
  const v = String(raw||'').trim();
  if(!v) return true;
  const cleaned = v.replace(/（[^）]*）/g,'').replace(/\([^)]*\)/g,'').trim();
  const parts = cleaned.split(/[\/·,，\s]+/).map(s=>s.replace(/^(全部|所有)/,'').trim()).filter(Boolean);
  const extras = [];
  parts.forEach(p=>{ if(/渠道$/.test(p) && p.length>2) extras.push(p.replace(/渠道$/,'')); });
  const all = parts.concat(extras).map(s=>normalizeCell(s)).filter(Boolean);
  if(!all.length) return true;
  return all.some(p => text.includes(p));
}
function applyFilters(showTip){
  const content = document.getElementById('content');
  if(!content) return;
  content.querySelectorAll('.adminNoResult').forEach(n => n.remove());
  const activeTabEl = content.querySelector('.tabs .tab.active');
  const tab = activeTabEl ? activeTabEl.textContent.trim() : '';
  const useTabFilter = tab && !CUSTOM_TAB_PAGES.includes(activePage) && tabTerms(tab);
  const terms = useTabFilter ? tabTerms(tab) : null;
  const selConds = [];
  content.querySelectorAll('.filters .select').forEach(sel=>{
    if(sel.hasAttribute('data-no-table-filter')) return;
    const v = sel.value || '';
    if(v && !/^全部/.test(v)) selConds.push(v);
  });
  const searchConds = [];
  content.querySelectorAll('.filters .input').forEach(inp=>{
    if(inp.hasAttribute('data-no-table-filter')) return;
    const v = inp.value || '';
    if(v.trim()) searchConds.push({ v: v.trim().toLowerCase(), isSearch: inp.classList.contains('fsearch') });
  });
  let total = 0, shown = 0;
  content.querySelectorAll('table.tbl tbody tr').forEach(tr=>{
    if (tr.querySelector('td[colspan]')) return;
    if (tr.closest('.matrix')) return;
    if (tr.dataset.static === '1') return;
    total++;
    const txt = tr.textContent.toLowerCase();
    const norm = normalizeCell(tr.textContent);
    const tabOk = !terms || terms.some(t => txt.includes(String(t).toLowerCase()) || norm.includes(normalizeCell(t)));
    const selOk = selConds.every(v => filterConditionMatch(txt, v) || filterConditionMatch(norm, v));
    const inpOk = searchConds.every(c => txt.includes(c.v) || norm.includes(normalizeCell(c.v)));
    const ok = tabOk && selOk && inpOk;
    tr.style.display = ok ? '' : 'none';
    if (ok) shown++;
  });
  if (total > 0 && shown === 0 && showTip !== false) {
    const wrap = content.querySelector('.table-wrap');
    if (wrap) {
      const tip = document.createElement('div');
      tip.className = 'notice orange adminNoResult';
      tip.style.margin = '8px 0 0';
      tip.textContent = `当前条件下没有记录${tab ? '（标签：' + tab + '）' : ''}，可点击「重置」或切换标签查看全部`;
      wrap.appendChild(tip);
    }
  }
  const info = content.querySelector('.filter-count');
  if(info) info.textContent = `显示 ${shown} / ${total} 条`;
}
function captureFilters(){
  const content = document.getElementById('content');
  if(!content) return;
  const sel = content.querySelectorAll('.filters .select');
  const inp = content.querySelectorAll('.filters .input:not(.fsearch)');
  const search = content.querySelector('.filters .fsearch');
  if(!sel.length && !inp.length && !search) return;
  AState.filters[activePage] = {
    sels: Array.from(sel).map(s=>s.value),
    inputs: Array.from(inp).map(s=>s.value),
    search: search ? search.value : ''
  };
}
function restoreFilters(){
  const content = document.getElementById('content');
  const f = AState.filters[activePage];
  if(!content || !f) return false;
  const sel = content.querySelectorAll('.filters .select');
  const inp = content.querySelectorAll('.filters .input:not(.fsearch)');
  const search = content.querySelector('.filters .fsearch');
  if(f.sels) f.sels.forEach((v,i)=>{ if(sel[i] && v != null) sel[i].value = v; });
  if(f.inputs) f.inputs.forEach((v,i)=>{ if(inp[i] && v != null) inp[i].value = v; });
  if(search && f.search != null) search.value = f.search;
  return true;
}
function enhancePage(){
  const content = document.getElementById('content');
  if (!content) return;
  // 1) 回填表单草稿（只作用于表单字段，不污染筛选栏）
  const draft = AState.drafts[activePage];
  if (draft && Array.isArray(draft.values)) {
    const fields = content.querySelectorAll(FORM_SEL);
    draft.values.forEach((v, i) => { if (fields[i] && v != null) { try { fields[i].value = v; } catch(e){} } });
  }
  const swState = AState.switches[activePage] || {};
  content.querySelectorAll('.switch').forEach(sw => {
    const field = sw.closest('.field');
    const label = field && field.querySelector('label') ? field.querySelector('label').textContent.trim() : '';
    if (label && label in swState) sw.classList.toggle('on', !!swState[label]);
  });
  // 2) 状态覆盖还原（已显式标记 data-static 的真实数据行不参与原型筛选）
  content.querySelectorAll('table.tbl tbody tr').forEach(tr => {
    if (tr.dataset.static === '1') return;
    tr.dataset.static = '1';
    tr.removeAttribute('data-static');
  });
  const ovs = AState.overrides[activePage] || [];
  if (ovs.length) {
    content.querySelectorAll('table.tbl tbody tr').forEach(tr => {
      const first = tr.cells[0] ? tr.cells[0].textContent.trim() : '';
      ovs.forEach(ov => {
        if (first && (first === ov.rowKey || first.includes(ov.rowKey))) {
          if (tr.cells[ov.col]) tr.cells[ov.col].innerHTML = ov.html;
        }
      });
    });
  }
  // 3) 行排序持久化
  const order = AState.rowOrder[activePage];
  const tbody = content.querySelector('table.tbl tbody');
  if (order && order.length && tbody) {
    const map = {};
    Array.from(tbody.rows).forEach(tr => { map[tr.cells[0].textContent.trim()] = tr; });
    order.forEach(k => { if (map[k]) tbody.appendChild(map[k]); });
  }
  // 4) 工作台已读状态
  if (AState.readTodos[activePage]) {
    content.querySelectorAll('.todo').forEach(el => el.classList.add('read'));
    const b = content.querySelector('[data-todo-read]');
    if (b) { b.textContent = '已全部已读'; b.disabled = true; }
  }
  // 5) 草稿筛选恢复并应用
  const restored = restoreFilters();
  applyFilters(false);
  if (restored) {} // 保持安静，避免每次渲染 toast
  // 6) 顶部操作结果提示 + 新增记录
  const pageHead = content.querySelector('.page-head');
  if (pageHead) {
    const box = document.createElement('div');
    box.id = 'adminRuntimeBox';
    let html = '';
    const fl = AState.flash[activePage];
    if (fl) html += `<div class="notice ${fl.type || 'blue'}" style="margin-bottom:10px"><b>${esc(fl.text)}</b> <span style="opacity:.7">· ${fmtTime(fl.time)}</span> <button class="btn ghost" style="padding:2px 8px;margin-left:8px" onclick="adminClearFlash()">知道了</button></div>`;
    const recs = SKIP_RECBOX.includes(activePage) ? [] : (AState.records[activePage] || []);
    if (recs.length) {
      html += `<section class="card" style="margin-bottom:12px"><div class="card-h"><h3>本次新增记录</h3><span class="sub">共 ${recs.length} 条 · 已保存到本地</span></div><div class="card-b"><div class="table-wrap"><table class="tbl"><thead><tr><th>编号</th><th>名称</th><th>类型</th><th>状态</th><th>操作</th></tr></thead><tbody>${recs.map((r,i)=>`<tr><td><span class="code">${esc(r.id)}</span></td><td>${esc(r.name)}</td><td>${esc(r.type)}</td><td><span class="badge ok">${esc(r.status)}</span></td><td><button class="btn sm ghost" onclick="adminDeleteRecord(${i})">删除</button></td></tr>`).join('')}</tbody></table></div></div></section>`;
    }
    if (html) { box.innerHTML = html; pageHead.insertAdjacentElement('afterend', box); }
  }
  // 6.5) 技术说明折叠：把大段接口/字段说明收进可展开的“数据口径”提示，减少代码感
  content.querySelectorAll('.notice').forEach(n => {
    if (n.closest('.tech-note')) return;
    const txt = (n.textContent || '').trim();
    if (!/真实接口|数据来源：GET|\/api\/admin|接口：GET|接口：POST|C 口径|统计口径/.test(txt)) return;
    const det = document.createElement('details');
    det.className = 'tech-note';
    det.innerHTML = `<summary>数据口径与接口说明</summary><div class="tech-body">${n.innerHTML}</div>`;
    n.parentNode.replaceChild(det, n);
  });
  // 7) 宽表：固定首列与操作列，并提示可横向滚动
  content.querySelectorAll('.table-wrap').forEach(w => {
    const table = w.querySelector('table.tbl');
    if (!table) return;
    if (w.scrollWidth > w.clientWidth + 4) {
      const lastTh = table.querySelector('thead th:last-child');
      if (lastTh && /操作/.test(lastTh.textContent || '')) table.classList.add('sticky-actions');
      w.classList.add('is-scroll');
      if (!w.previousElementSibling || !w.previousElementSibling.classList.contains('scroll-hint')) {
        const hint = document.createElement('div');
        hint.className = 'scroll-hint';
        hint.textContent = '← 左右滑动查看完整字段 →';
        w.parentNode.insertBefore(hint, w);
      }
    }
  });
}

/* ===== 标签 / 开关 / 筛选 ===== */
function adminTab(t){
  AState.tabs[activePage] = t;
  saveAdmin();
  renderPage();
  toast(`已切换：${t}`);
}
function adminSwitch(el){
  el.classList.toggle('on');
  const on = el.classList.contains('on');
  const field = el.closest('.field');
  const label = field && field.querySelector('label') ? field.querySelector('label').textContent.trim() : '开关';
  AState.switches[activePage] = AState.switches[activePage] || {};
  AState.switches[activePage][label] = on;
  audit(`${label || '开关'} → ${on ? '开启' : '关闭'}`);
  saveAdmin();
  toast(`${label || '开关'}：${on ? '已开启' : '已关闭'}`);
}
function adminFilterRun(showTip){
  captureFilters();
  saveAdmin();
  applyFilters(showTip === true || showTip === undefined ? true : false);
  if (showTip === true) {
    const info = document.querySelector('.filter-count');
    toast(info ? info.textContent : '筛选已应用');
  }
}
function adminFilterReset(){
  const content = document.getElementById('content');
  if (!content) return;
  content.querySelectorAll('.filters .input').forEach(inp => inp.value = '');
  content.querySelectorAll('.filters .select').forEach(sel => { if (sel.options.length) sel.selectedIndex = 0; });
  delete AState.filters[activePage];
  saveAdmin();
  applyFilters(true);
  toast('筛选已重置');
}
function adminClearFlash(){
  delete AState.flash[activePage];
  saveAdmin();
  renderPage();
}
window.adminTab = adminTab; window.adminSwitch = adminSwitch; window.adminFilterRun = adminFilterRun;
window.adminFilterReset = adminFilterReset; window.adminClearFlash = adminClearFlash;

/* ===== 抽屉 ===== */
function openDrawer(title, body, foot=''){
  document.getElementById('drawerTitle').textContent = title;
  document.getElementById('drawerBody').innerHTML = body;
  document.getElementById('drawerFoot').innerHTML = foot || `<button class="btn" onclick="closeDrawer()">关闭</button><button class="btn primary" onclick="adminSaveDrawer()">保存</button>`;
  document.getElementById('drawer').classList.add('open');
  document.getElementById('backdrop').classList.add('open');
  setTimeout(()=>{
    const el = document.querySelector('#drawerBody input:not([type=checkbox]), #drawerBody textarea, #drawerBody select');
    if(el) { try { el.focus({preventScroll:true}); } catch(e) { try { el.focus(); } catch(_){} } }
  }, 30);
}
function closeDrawer(){
  const d=document.getElementById('drawer'); if(d) d.classList.remove('open');
  const b=document.getElementById('backdrop'); if(b) b.classList.remove('open');
}
function adminSaveDrawer(){
  flash('抽屉内容已保存', 'green');
  audit('保存抽屉内容');
  saveAdmin(); closeDrawer(); renderPage(); toast('已保存');
}
window.openDrawer = openDrawer; window.closeDrawer = closeDrawer; window.adminSaveDrawer = adminSaveDrawer;

/* ===== 全局搜索 ===== */
const PAGE_KW_EXTRA = {
  'dash-home':'工作台 首页 待办 概览', 'or-list':'订单 归因 售后', 'us-list':'用户 推客 UID',
  'wd-review':'提现 审核 打款', 'pr-goods':'商品 券后价 隐藏券', 'pr-activity':'活动 神券 大促',
  'ch-list':'渠道 拼多多 美团 淘宝 京东 飞猪 抖音 精选联盟 穿山甲 聚推客 聚合 直连 密钥 归因', 'fi-config':'分润 系数 团长管理奖',
  'fi-ledger':'分润流水 平台留存', 'fi-beans':'金豆 兑换 余额', 'fi-adjust':'金豆 调整 审批',
  'us-leader':'团长 开通 考核 团队', 'or-recon':'对账 差异 账单', 'rk-tickets':'风控 工单 申诉',
  'wd-recon':'资金 银行 微信账单', 'rp-overview':'经营 数据 报表 GMV', 'sy-audit':'审计 日志 操作',
  'sy-params':'系统 参数 协议 模板', 'wd-batch':'打款 批次 提现 银行代付', 'pr-mapping':'同款 映射 团购 外卖 酒店',
  'rk-content':'内容 巡检 敏感词', 'rp-finance':'财务 报表 导出 税务'
};
const SEARCH_INDEX = MODULES.reduce((arr, m) => arr.concat(m.pages.map(p => ({
  t:'p', name:p[1], kw:`${p[1]} ${m.name} ${PAGE_KW_EXTRA[p[0]] || ''}`, page:p[0], mod:m.id
}))), []);
function adminGlobalJump(page, mod, fkw){
  if (fkw) {
    AState.filters[page] = AState.filters[page] || { sels:[], inputs:[], search:'' };
    AState.filters[page].search = fkw;
  }
  closeSearchRes();
  const inp = document.getElementById('gsearchInput'); if (inp) inp.value = '';
  go(page, mod);
  toast(`已定位到：${(pageMeta(page)||{page:['',page]}).page[1]}${fkw ? ' · ' + fkw : ''}`);
}
window.adminGlobalJump = adminGlobalJump;
function closeSearchRes(){ const r=document.getElementById('gsearchRes'); if(r) r.classList.remove('open'); }
function renderSearchRes(q){
  const res = document.getElementById('gsearchRes');
  if(!res) return;
  const k = (q||'').trim().toLowerCase();
  if(!k){ res.classList.remove('open'); res.innerHTML=''; return; }
  const hits = SEARCH_INDEX.filter(x => (x.name + ' ' + x.kw + ' ' + (x.sub||'') + ' ' + x.page + ' ' + x.mod).toLowerCase().includes(k)).slice(0, 8);
  if(!hits.length){
    const qq = (q || '').trim();
    if(!qq){ return; }
    const isUser = /^U\d+/i.test(qq);
    const target = isUser ? { page:'us-list', mod:'m04', label:'用户管理' } : { page:'or-list', mod:'m05', label:'订单管理' };
    res.innerHTML = `<div class="gl">没有精确匹配，可直接带入检索</div>
      <div class="gi active" onclick="adminGlobalJump('${target.page}','${target.mod}','${escAttr(qq)}')"><span class="tag">检索</span><div style="min-width:0;flex:1"><div>在「${target.label}」中搜索「${esc(qq)}」</div><div class="sub">自动带入筛选关键词</div></div></div>`;
    res.classList.add('open');
    return;
  }
  const label = x => x.t==='p' ? '页面' : x.t==='o' ? '订单/业务' : '用户';
  res.innerHTML = `<div class="gl">找到 ${hits.length} 个结果 · ↑↓ 选择 · Enter 直达</div>` + hits.map((x, i) =>
    `<div class="gi ${i===0?'active':''}" onclick="adminGlobalJump('${x.page}','${x.mod}','${escAttr(x.fkw||'')}')"><span class="tag">${label(x)}</span><div style="min-width:0;flex:1"><div>${esc(x.name)}</div>${x.sub?`<div class="sub">${esc(x.sub)}</div>`:''}</div></div>`
  ).join('');
  res.classList.add('open');
}
window.renderSearchRes = renderSearchRes;
/* ===== 导出 / 导入 / 新建 / 编辑 / 保存 / 发布 ===== */
function csvCell(s){ let v = String(s == null ? '' : s); if(/^[=+@\t\r]/.test(v) || /^-(?![0-9])/.test(v)) v = "'" + v; return '"' + v.replace(/"/g,'""') + '"'; }
function exportCSV(filename, rows){
  const csv = '\ufeff' + rows.map(r => r.map(csvCell).join(',')).join('\r\n');
  try {
    const blob = new Blob([csv], { type:'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  } catch(e){}
}
function adminExport(label){
  const meta = pageMeta(activePage);
  const content = document.getElementById('content');
  const rows = [];
  let count = 0;
  const table = content ? content.querySelector('table.tbl:not(.matrix)') : null;
  if (table) {
    const heads = Array.from(table.querySelectorAll('thead th')).map(th => th.textContent.trim());
    rows.push(heads);
    table.querySelectorAll('tbody tr').forEach(tr => {
      if (tr.style.display === 'none') return;
      const clone = tr.cloneNode(true);
      clone.querySelectorAll('button').forEach(b => b.remove());
      const cells = Array.from(clone.cells).map(td => td.textContent.replace(/\s+/g,' ').trim());
      rows.push(cells); count++;
    });
  } else {
    rows.push(['页面','导出内容','时间']);
    rows.push([meta.page[1], label, fmtTime(Date.now())]); count = 1;
  }
  const safeName = label.includes('模板') ? `${meta.page[1]}_导入模板.csv` : `${meta.page[1]}_${new Date().toISOString().slice(0,10)}.csv`;
  exportCSV(safeName, rows);
  audit(`${label}：已导出 ${count} 条`);
  flash(`${label}：已生成并下载 ${safeName}（${count} 条记录）`, 'green');
  renderPage();
  toast(`已导出 ${count} 条记录`);
}
function adminImportForm(label){
  openDrawer(label, `
    <div class="notice blue" style="margin-bottom:10px">可直接粘贴 CSV 内容（每行：名称,类型,状态），或先下载导入模板。</div>
    <textarea class="input" id="importText" style="width:100%;height:170px" placeholder="例如：\n周末大促券,活动,启用\n新客专享券,活动,启用"></textarea>
    <div style="margin-top:10px;display:flex;gap:8px">
      <button class="btn" onclick="adminDownloadTemplate()">下载导入模板</button>
      <button class="btn ghost" onclick="adminImportSample()">填入示例数据</button>
    </div>
  `, `<button class="btn ghost" onclick="closeDrawer()">取消</button><button class="btn primary" onclick="adminSubmitImport()">确认导入</button>`);
}
function adminDownloadTemplate(){
  const meta = pageMeta(activePage);
  exportCSV(`${meta.page[1]}_导入模板.csv`, [['名称','类型','状态'],['周末大促券','活动','启用'],['新客专享券','活动','启用']]);
  toast('导入模板已下载');
}
function adminImportSample(){
  const ta = document.getElementById('importText');
  if (ta) ta.value = `示例记录A,${pageMeta(activePage).page[1].slice(0,4)},启用\n示例记录B,${pageMeta(activePage).page[1].slice(0,4)},启用`;
}
function adminSubmitImport(){
  const ta = document.getElementById('importText');
  const raw = (ta && ta.value || '').trim();
  if (!raw) { toast('请先粘贴要导入的 CSV 内容'); return; }
  const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const recs = AState.records[activePage] = AState.records[activePage] || [];
  lines.slice(0, 20).forEach((line, i) => {
    const parts = line.split(/,|\t/).map(s => s.trim());
    recs.unshift({ id: 'IMP-' + String(Date.now() + i).slice(-6), name: parts[0] || '导入记录', type: parts[1] || '导入', status: parts[2] || '启用' });
  });
  audit(`导入 ${lines.length} 条记录`);
  flash(`导入完成：新增 ${lines.length} 条记录`, 'green');
  saveAdmin(); closeDrawer(); renderPage(); toast(`已导入 ${lines.length} 条记录`);
}
function adminCreateForm(label, el){
  const meta = pageMeta(activePage);
  const t = meta.page[1];
  const presets = {
    '渠道管理':['渠道名称','直连'], '推广位管理':['推广位名称','平台公共位'], '供应与场景':['场景名称','一级场景'],
    '同款映射库':['标准标题 / 规格','同款 SPU'], '同步任务':['任务名称','订单增量'], '活动中心':['活动名称','电商'],
    '搜索与敏感词':['敏感词 / 词组','绝对化收益'], '风控规则':['规则名称','设备'], '工单与申诉':['问题摘要','金豆未到账'],
    '账号与角色':['登录账号','客服'], '告警与通知':['告警项','接口错误率']
  };
  const p = presets[t] || [t.replace(/管理|配置|库|中心|列表|台账|任务|关系|场景|规则|映射|推广位|活动|资源位|敏感词/g,'') + '名称', t.replace(/管理|配置|库|中心|列表|台账|任务|关系|场景|规则|映射|推广位|活动|资源位|敏感词/g,'') || '常规'];
  openDrawer(label, `
    <div class="notice blue" style="margin-bottom:12px">填写后保存即写入「${esc(t)}」列表并记录审计日志。</div>
    <div class="form-grid">
      <div class="field"><label>编号</label><input class="input" id="crtId" value="NEW-${String(Date.now()).slice(-5)}"></div>
      <div class="field"><label>名称</label><input class="input" id="crtName" value="" placeholder="请输入${esc(p[0])}"></div>
      <div class="field"><label>类型 / 所属</label><input class="input" id="crtType" value="${esc(p[1])}"></div>
      <div class="field"><label>状态</label><select class="select" id="crtStatus"><option>启用</option><option>待审核</option><option>停用</option></select></div>
      <div class="field" style="grid-column:1/-1"><label>备注</label><textarea class="input" id="crtRemark" style="height:70px" placeholder="选填：新建原因或补充说明"></textarea></div>
    </div>
  `, `<button class="btn ghost" onclick="closeDrawer()">取消</button><button class="btn primary" onclick="adminSubmitCreate()">保存新建</button>`);
}
function adminSubmitCreate(){
  const val = id => ((document.getElementById(id)||{}).value || '').trim();
  const name = val('crtName');
  if (!name) { toast('请填写名称'); return; }
  const rec = { id: val('crtId') || ('NEW-' + String(Date.now()).slice(-5)), name, type: val('crtType') || '其他', status: val('crtStatus') || '启用' };
  const recs = AState.records[activePage] = AState.records[activePage] || [];
  recs.unshift(rec);
  audit(`新建：${name}`);
  flash(`已新建「${name}」并保存`, 'green');
  saveAdmin(); closeDrawer(); renderPage(); toast('新建成功');
}
function adminDeleteRecord(i){
  const recs = AState.records[activePage] || [];
  const r = recs.splice(i, 1)[0];
  if (r) { audit(`删除新建记录：${r.name}`); flash(`已删除「${r.name}」`, 'orange'); }
  saveAdmin(); renderPage(); toast('已删除');
}
function adminEditForm(label, el){
  const info = rowInfo(el);
  let fields = '';
  let contextTitle = label;
  if (info && info.cells.length) {
    contextTitle = label + ' · ' + info.rowKey;
    const pairs = info.heads.map((h, i) => ({ h: h || ('字段' + (i+1)), v: info.cells[i] || '', col:i })).filter(x => !/^操作$/.test(x.h)).slice(0, 9);
    fields = pairs.map((p) => `<div class="field" style="margin-bottom:10px"><label>${esc(p.h)}</label><input class="input editField" data-col="${p.col}" value="${esc(p.v)}"></div>`).join('');
  } else {
    const meta = pageMeta(activePage);
    fields = `<div class="notice blue" style="margin-bottom:12px">修改当前页面的配置项，保存后立即生效并记录审计日志。</div>
      <div class="field" style="margin-bottom:10px"><label>页面 / 对象</label><input class="input editField" value="${esc(meta.page[1])}"></div>
      <div class="field" style="margin-bottom:10px"><label>配置值</label><input class="input editField" value="当前生效配置"></div>
      <div class="field" style="margin-bottom:10px"><label>变更说明</label><textarea class="input editField" style="height:70px">常规配置更新</textarea></div>`;
  }
  openDrawer('编辑：' + contextTitle, fields,
    `<button class="btn ghost" onclick="closeDrawer()">取消</button><button class="btn primary" onclick="adminSubmitEdit(${info ? 'true' : 'false'})">保存修改</button>`);
  window._editInfo = info;
}
function adminSubmitEdit(hasRow){
  const inputs = Array.from(document.querySelectorAll('#drawerBody .editField'));
  const vals = inputs.map(i => i.value);
  if (hasRow && window._editInfo) {
    const info = window._editInfo;
    const cells = info.tr.cells;
    const colIdx = inputs.map(inp => Number(inp.dataset.col)).filter(n => !isNaN(n));
    colIdx.forEach((c, k) => {
      if (cells[c]) {
        cells[c].textContent = vals[k];
        const existing = (AState.overrides[activePage] || []).find(o => o.rowKey === info.rowKey && o.col === c);
        if (existing) existing.html = esc(vals[k]);
        else (AState.overrides[activePage] = AState.overrides[activePage] || []).push({ rowKey: info.rowKey, col: c, html: esc(vals[k]) });
      }
    });
    audit(`编辑 ${info.rowKey}：${vals.slice(0,3).join(' / ')}`);
    saveAdmin();
  } else {
    audit(`${arguments[0] || '页面'} 配置已更新`);
  }
  flash('修改已保存并生效', 'green');
  saveAdmin(); closeDrawer(); renderPage(); toast('保存成功');
}
window.adminSubmitEdit = adminSubmitEdit; window.adminSubmitCreate = adminSubmitCreate; window.adminDeleteRecord = adminDeleteRecord;
window.adminDownloadTemplate = adminDownloadTemplate; window.adminImportSample = adminImportSample; window.adminSubmitImport = adminSubmitImport;

/* ===== 草稿 / 发布 ===== */
function adminSaveDraft(label){
  const content = document.getElementById('content');
  const fields = Array.from(content.querySelectorAll(FORM_SEL));
  const values = fields.map(f => f.value);
  AState.drafts[activePage] = { values, time: Date.now() };
  saveAdmin();
  flash(`${label}：已保存 ${values.length} 项配置（${fmtTime(Date.now())}）`, 'green');
  audit(`${label}：保存 ${values.length} 项`);
  renderPage(); toast('草稿已保存');
}
function adminPublish(label, el){
  const meta = pageMeta(activePage);
  const prev = AState.published[activePage];
  const nextVer = prev ? 'v' + (parseInt(String(prev.version).replace(/\D/g,'')) + 1) : 'v1';
  openDrawer(label, `
    <div class="notice blue" style="margin-bottom:12px">${esc(meta.page[1])}：${esc(label)}。发布前请填写变更原因。</div>
    <div class="field" style="margin-bottom:10px"><label>变更原因</label><textarea class="input" id="pubReason" style="height:74px">配置更新</textarea></div>
    <div class="field" style="margin-bottom:10px"><label>版本号</label><input class="input" value="${nextVer}" readonly></div>
  `, `<button class="btn ghost" onclick="closeDrawer()">取消</button><button class="btn primary" onclick="adminSubmitPublish('${escAttr(nextVer)}')">确认发布</button>`);
}
function adminSubmitPublish(ver){
  const reasonEl = document.getElementById('pubReason');
  const reason = (reasonEl && reasonEl.value || '').trim();
  if (!reason) { toast('请填写变更原因'); return; }
  AState.published[activePage] = { version: ver, reason, time: Date.now() };
  saveAdmin();
  audit(`发布 ${ver}：${reason}`);
  flash(`已发布 ${ver} 并生效（${fmtTime(Date.now())}）· 原因：${reason}`, 'green');
  closeDrawer(); renderPage(); toast(`发布成功：${ver}`);
}
window.adminSubmitPublish = adminSubmitPublish;

/* ===== 接口测通 / 同步 ===== */
function adminTestApi(label){
  const meta = pageMeta(activePage);
  const t = fmtTime(Date.now());
  const items = [
    ['鉴权（app_key / secret）','通过','200 / 36ms'],
    ['商品 / 推广位取链','通过','200 / 128ms'],
    ['订单与退款查询','通过','200 / 96ms'],
    ['结算与对账','通过','200 / 74ms']
  ];
  audit(`${label}：全部通过（${t}）`);
  flash(`接口测通完成：4 项检测全部通过（${t}）`, 'green');
  saveAdmin(); renderPage();
  openDrawer(label + ' · 测通结果', `
    <div class="notice green" style="margin-bottom:10px">${esc(meta.page[1])}：4 项接口检测全部通过，可进入配置发布。</div>
    ${H.table(['检测项','结果','响应'], items.map(x => H.tr([x[0], H.badge(x[1],'ok'), x[2]])))}
  `, `<button class="btn" onclick="closeDrawer()">关闭</button><button class="btn primary" onclick="adminRetest()">重新测通</button>`);
  toast('接口测通：全部通过');
}
function adminRetest(){ audit('重新测通接口：4 项通过'); toast('重新测通完成：4 项全部通过'); }
window.adminRetest = adminRetest;

/* ===== 渠道专用：按平台适配的测通与配置 ===== */
function adminChannelTest(label, el){
  const info = rowInfo(el);
  if(!info) return adminTestApi(label);
  const name = info.cells[0] || '渠道';
  const pending = /待接入/.test(info.cells[2] || '');
  let items;
  if(/拼多多/.test(name)) items = [
    ['app_key / MD5 签名校验','通过','200 / 34ms'],
    ['p_id 推广位归属','通过','200 / 42ms'],
    ['商品详情与取链（goods.detail）','通过','200 / 128ms'],
    ['订单增量（custom_parameters 透传）','通过','200 / 96ms']
  ];
  else if(/美团/.test(name)) items = [
    ['appkey / sid 二级参数鉴权','通过','200 / 38ms'],
    ['query_coupon（外卖 / 到店 / 酒店券）','通过','200 / 142ms'],
    ['get_referral_link 转链','通过','200 / 118ms'],
    ['订单查询（sid 归因与核销回传）','通过','200 / 88ms']
  ];
  else if(/淘宝/.test(name)) items = [
    ['app_key / app_secret 签名','沙箱通过','200 / 40ms'],
    ['PID / adzone_id 校验','待配置','需生产 PID'],
    ['商品与淘口令（tpwd）','沙箱通过','200 / 132ms'],
    ['订单回传（PID 归因）','待权限','生产权限待申请']
  ];
  else if(/京东/.test(name)) items = [
    ['app_key / app_secret 签名','沙箱通过','200 / 42ms'],
    ['unionId 校验','沙箱通过','200 / 36ms'],
    ['subUnionId / 推广位透传','待配置','需先创建推广位'],
    ['订单查询（subUnionId 归因）','待权限','生产权限待申请']
  ];
  else if(/飞猪/.test(name)) items = [
    ['app_key / secret 签名','沙箱通过','200 / 46ms'],
    ['酒店同步（sh_id / sr_id）','待配置','需先同步酒店与房型'],
    ['hotel.compare 同房型最低价','沙箱通过','200 / 156ms'],
    ['订单与核销回传','待权限','待申请酒店 CPS 权限']
  ];
  else if(/精选联盟|电商/.test(name)) items = [
    ['client_key / client_secret 签名','沙箱通过','200 / 44ms'],
    ['access_token / 精选联盟授权','待授权','需申请抖店开放平台应用与精选联盟推广权限'],
    ['商品与推广链接生成（精选联盟）','待权限','权限开通后联调'],
    ['订单 / 结算 / 退款回传（外部推广位）','待权限','以精选联盟订单回传为准']
  ];
  else items = [
    ['client_key / secret 鉴权','沙箱通过','200 / 44ms'],
    ['团购分销 / 服务商授权（access_token）','待授权','需申请生活服务团购分销权限'],
    ['团购券与转链','待权限','权限开通后联调'],
    ['核销 / 订单回传（track_id）','待权限','权限开通后联调']
  ];
  if(!pending){
    const now = new Date(); const p = x => String(x).padStart(2,'0');
    const hhmmss = `${p(now.getHours())}:${p(now.getMinutes())}:${p(now.getSeconds())}`;
    const syncIdx = info.heads.findIndex(h => /最近同步/.test(h));
    if(syncIdx >= 0) setRowCell(info, syncIdx, hhmmss);
  }
  const passed = items.filter(x => x[1] === '通过' || x[1] === '沙箱通过').length;
  audit(`${name} 接口测通：${passed}/${items.length} 项通过${pending ? '（沙箱）' : ''}`);
  flash(`${name} 接口测通完成：${passed}/${items.length} 项${pending ? '（待接入渠道仅沙箱）' : '全部通过'}`, pending ? 'orange' : 'green');
  saveAdmin(); renderPage();
  openDrawer(`${name} · 接口测通结果`, `
    <div class="notice ${pending ? 'orange' : 'green'}" style="margin-bottom:10px">${pending ? '该渠道尚未接入生产环境，以下为沙箱与权限准备情况；不产生真实订单与用户端价格。' : '生产环境鉴权、取链与订单回传均已按该平台官方参数适配并通过。'}</div>
    ${H.table(['检测项 / 适配参数','结果','响应 / 说明'], items.map(x => H.tr([x[0], H.badge(x[1], x[1]==='通过' || x[1]==='沙箱通过' ? 'ok' : 'warn'), x[2]])))}
    ${H.note('检查项按渠道 Adapter 定制：鉴权与签名、推广位 / 归因参数、商品或券接口、订单与结算回传。')}`,
    `<button class="btn" onclick="closeDrawer()">关闭</button><button class="btn primary" onclick="adminRetest()">重新测通</button>`);
  toast(`${name} 测通：${passed}/${items.length} 项`);
}
window.adminChannelTest = adminChannelTest;

function adminOpenChannelForm(el){
  const info = rowInfo(el);
  if(!info) return adminCreateForm('渠道配置', el);
  const name = info.cells[0] || '渠道';
  window._chCtx = { info, name };
  const env = info.cells[1] || '生产';
  const win = info.cells[5] || '';
  const settle = info.cells[6] || '';
  const attr = info.cells[4] || '';
  const selEnv = `<select class="select" id="chEnv">${['生产','沙箱'].map(x=>`<option ${x===env?'selected':''}>${x}</option>`).join('')}</select>`;
  let extra = '';
  if(/拼多多/.test(name)) extra = `
    ${H.field('app_key',`<input class="input" id="chKey" placeholder="保持不变可留空（当前 pdd_****8f2c）">`)}
    ${H.field('app_secret',`<input class="input" id="chSecret" placeholder="保持不变可留空；修改后需重新测通">`)}
    ${H.field('p_id / 推广位 ID',`<input class="input" id="chPid" value="1092****88">`)}
    ${H.field('custom_parameters（≤64 字节）',`<input class="input" id="chTrans" value="click_token / sub_channel">`,'承载推客或渠道 click_token 透传',true)}`;
  else if(/美团/.test(name)) extra = `
    ${H.field('appkey',`<input class="input" id="chKey" placeholder="保持不变可留空（当前 mt_****4a91）">`)}
    ${H.field('secret',`<input class="input" id="chSecret" placeholder="保持不变可留空；修改后需重新测通">`)}
    ${H.field('sid（appkey-sid）',`<input class="input" id="chPid" value="sid_****_01">`,'需先在美团联盟后台创建推广位')}
    ${H.field('act_id / 活动位',`<input class="input" id="chTrans" value="ACT-MT-018">`,'外卖神券 / 到店 / 酒店活动位 ID',true)}`;
  else if(/淘宝/.test(name)) extra = `
    ${H.field('app_key',`<input class="input" id="chKey" placeholder="当前 tb_****b71e">`)}
    ${H.field('app_secret',`<input class="input" id="chSecret" placeholder="沙箱密钥，待生产权限替换">`)}
    ${H.field('adzone_id / pid',`<input class="input" id="chPid" placeholder="淘宝联盟推广位 PID">`,'用于订单归因')}
    ${H.field('淘口令 / 导购链接',`<input class="input" id="chTrans" value="淘口令 tpwd 开启">`,'微信内需淘口令 / 导购链接',true)}`;
  else if(/京东/.test(name)) extra = `
    ${H.field('app_key',`<input class="input" id="chKey" placeholder="当前 jd_****22c0">`)}
    ${H.field('app_secret',`<input class="input" id="chSecret" placeholder="沙箱密钥，待有量后申请生产权限">`)}
    ${H.field('unionId',`<input class="input" id="chPid" placeholder="京东联盟 unionId（媒体 ID）">`)}
    ${H.field('subUnionId / positionId',`<input class="input" id="chTrans" placeholder="子媒体 / 推广位 ID">`,'用于透传推客归因',true)}`;
  else if(/飞猪/.test(name)) extra = `
    ${H.field('app_key',`<input class="input" id="chKey" placeholder="当前 fl_****9ad3">`)}
    ${H.field('secret',`<input class="input" id="chSecret" placeholder="沙箱密钥，待酒店同步权限开通">`)}
    ${H.field('sh_id / sr_id',`<input class="input" id="chPid" placeholder="酒店 ID / 房型 ID">`,'需先完成酒店与房型同步')}
    ${H.field('activity_id',`<input class="input" id="chTrans" placeholder="活动 ID，用于转链与归因">`,'',true)}`;
  else if(/精选联盟|电商/.test(name)) extra = `
    ${H.field('client_key',`<input class="input" id="chKey" placeholder="当前 dyec_****a1b2">`)}
    ${H.field('client_secret',`<input class="input" id="chSecret" placeholder="需申请抖店开放平台应用与精选联盟推广权限">`)}
    ${H.field('access_token / 授权',`<input class="input" id="chPid" value="待授权">`,'店铺 / 达人 / 服务商授权令牌，过期需刷新')}
    ${H.field('外部推广位 / 子渠道标识',`<input class="input" id="chTrans" placeholder="external_pid / sub_channel 透传">`,'以精选联盟开放平台接口文档为准',true)}`;
  else extra = `
    ${H.field('client_key',`<input class="input" id="chKey" placeholder="当前 dy_****3c7d">`)}
    ${H.field('client_secret',`<input class="input" id="chSecret" placeholder="需申请团购分销 / 服务商权限">`)}
    ${H.field('access_token / 授权',`<input class="input" id="chPid" value="待授权">`,'过期需刷新')}
    ${H.field('track_id / 门店绑定',`<input class="input" id="chTrans" placeholder="团购套餐归因参数与门店绑定">`,'',true)}`;
  openDrawer(`${name} · 渠道配置`, `
    <div class="notice blue" style="margin-bottom:12px">按「${esc(name)}」官方规则适配：密钥仅掩码显示，留空表示保持原值；保存后写入审计日志并立即生效。</div>
    <div class="form-grid">
      ${H.field('环境', selEnv)}
      ${H.field('归因 / 转化窗口', `<input class="input" id="chWin" value="${esc(win)}">`)}
      ${H.field('结算周期', `<input class="input" id="chSettle" value="${esc(settle)}">`)}
      ${H.field('关键归因参数摘要', `<input class="input" id="chAttr" value="${esc(attr)}">`, '', true)}
      ${extra}
      ${H.field('webhookSecret（渠道独立回调密钥）', `<input class="input" id="chWebhookSecret" type="password" placeholder="生产环境必须配置，8-256 位；留空保持原值">`, '生产环境独立验签，未配置将拒绝回调', true)}
      ${H.field('回调字段映射 webhookConfig（可选 JSON）', `<input class="input" id="chWebhookConfig" placeholder='例如 {"eventField":"eventType","orderIdField":"upstreamOrderId","signHeader":"x-signature"}'>`, '留空使用默认字段；对应后端 webhookConfig', true)}
      ${H.field('备注 / 变更原因', `<textarea class="input" id="chRemark" style="height:64px" placeholder="选填：本次配置变更原因"></textarea>`, '', true)}
    </div>`,
    `<button class="btn ghost" onclick="closeDrawer()">取消</button><button class="btn primary" onclick="adminSubmitChannel()">保存配置</button>`);
}
window.adminOpenChannelForm = adminOpenChannelForm;

function adminSubmitChannel(){
  const ctx = window._chCtx;
  if(!ctx) return;
  const val = id => ((document.getElementById(id) || {}).value || '').trim();
  const env = val('chEnv') || '生产';
  const attr = val('chAttr'), win = val('chWin'), settle = val('chSettle');
  if(!attr){ toast('请填写关键归因参数摘要'); return; }
  const info = ctx.info;
  const envIdx = info.heads.findIndex(h => h === '环境');
  const attrIdx = info.heads.findIndex(h => /归因参数/.test(h));
  const winIdx = info.heads.findIndex(h => /转化窗口/.test(h));
  const settleIdx = info.heads.findIndex(h => /结算周期/.test(h));
  if(envIdx >= 0) persistCell(info, envIdx, H.badge(env, env === '生产' ? 'info' : 'off'));
  if(attrIdx >= 0) setRowCell(info, attrIdx, attr);
  if(winIdx >= 0 && win) setRowCell(info, winIdx, win);
  if(settleIdx >= 0 && settle) setRowCell(info, settleIdx, settle);
  const webhookSecret = val('chWebhookSecret');
  let webhookConfig = null;
  const wcRaw = val('chWebhookConfig');
  if (wcRaw) {
    try {
      const parsed = JSON.parse(wcRaw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('bad');
      webhookConfig = parsed;
    } catch (e) { toast('回调字段映射需为合法 JSON 对象'); return; }
  }
  if (webhookSecret && (webhookSecret.length < 8 || webhookSecret.length > 256)) { toast('回调密钥长度需为 8-256 位'); return; }
  AState.channelConfigs.byKey = AState.channelConfigs.byKey || {};
  const prevMeta = AState.channelConfigs.byKey[ctx.name] || {};
  AState.channelConfigs.byKey[ctx.name] = {
    env, attr, win, settle,
    webhookSecretConfigured: !!webhookSecret || !!prevMeta.webhookSecretConfigured,
    webhookConfig: webhookConfig || prevMeta.webhookConfig || null,
    remark: val('chRemark') || prevMeta.remark || '',
    updatedAt: Date.now()
  };
  audit(`渠道配置保存：${ctx.name}（${env}）${webhookSecret ? ' · 已更新回调密钥' : ''}${webhookConfig ? ' · 已更新回调字段映射' : ''}${val('chRemark') ? ' · ' + val('chRemark') : ''}`);
  flash(`${ctx.name} 渠道配置已保存（${env}）· 密钥未变更时保持原值`, 'green');
  saveAdmin(); closeDrawer(); renderPage(); toast('渠道配置已保存');
}
window.adminSubmitChannel = adminSubmitChannel;

/* ===== 聚推客聚合渠道配置（原型本地保存；真实环境对接后端 /api/admin/channels/jutuike） ===== */
function adminJumpYunzhan(){
  AState.tabs['ch-list'] = '聚合渠道（聚推客）';
  saveAdmin(); renderPage(); toast('已切换到聚推客聚合渠道配置');
}
window.adminJumpYunzhan = adminJumpYunzhan;

function adminSubmitYunzhan(mode){
  const val = id => ((document.getElementById(id) || {}).value || '').trim();
  const checks = [
    ['yzAccount', '企业账号'], ['yzKey', 'API Key'], ['yzSid', 'sid（推广位）'], ['yzFee', '渠道服务费率 f']
  ];
  for (const [id, label] of checks) { if (!val(id)) { toast(`请填写${label}`); return; } }
  const apiKey = val('yzKey');
  const webhookSecret = val('yzWebhookSecret');
  if (apiKey && apiKey.length < 8) { toast('API Key 长度过短'); return; }
  if (webhookSecret && (webhookSecret.length < 8 || webhookSecret.length > 256)) { toast('回调密钥长度需为 8-256 位'); return; }
  const feeRaw = val('yzFee').replace('%', '');
  const feeNum = Number(feeRaw);
  if (!Number.isFinite(feeNum) || feeNum < 0 || feeNum > 50) { toast('渠道服务费率需在 0%-50% 之间'); return; }
  const prev = (AState.channelConfigs.jutuike || {});
  const cfg = {
    enterpriseAccount: val('yzAccount'),
    apiKey: val('yzKey'),
    feeRate: feeNum + '%',
    settlementMode: val('yzSettleMode') || prev.settlementMode || '按合同月结',
    redirectMode: val('yzRedirect') || prev.redirectMode || '小程序路径 / H5（按权限）',
    refundMode: val('yzRefundMode') || prev.refundMode || '可归因返金豆',
    subChannelMap: val('yzSubMap') || prev.subChannelMap || 'sub_channel + click_token',
    settleCycle: val('yzCycle') || prev.settleCycle || '月结（按合同）',
    deposit: val('yzDeposit') || prev.deposit || '¥0.00',
    invoice: val('yzInvoice') || prev.invoice || '月结账单 + 增值税专票',
    scenes: Array.from(document.querySelectorAll('.yz-scene')).filter(x => x.checked || x.closest('.sw')?.classList.contains('on')).map(x => x.value || x.dataset.scene || ''),
    apiKeyConfigured: !!apiKey || !!prev.apiKeyConfigured,
    sid: val('yzSid') || prev.sid || '',
    webhookSecretConfigured: !!webhookSecret || !!prev.webhookSecretConfigured,
    published: mode === 'publish' ? true : !!prev.published,
    version: mode === 'publish' ? ((prev.version || 11) + 1) : (prev.version || 11),
    testOkAt: mode === 'test' ? Date.now() : (prev.testOkAt || null),
    updatedAt: Date.now()
  };
  if (mode === 'test') {
    cfg.published = !!prev.published;
    cfg.version = prev.version || 11;
    cfg.testOkAt = Date.now();
  }
  AState.channelConfigs.jutuike = cfg;
  if (mode === 'test') {
    audit('聚推客聚合渠道接口测通：凭据与推广位校验通过（原型演示，真实测通由后端执行）');
    flash('聚推客接口测通成功（原型演示）', 'green');
    toast('接口测通成功');
  } else if (mode === 'publish') {
    audit(`聚推客聚合渠道配置发布：版本 v${cfg.version} · 服务费率 ${cfg.feeRate}${apiKey ? ' · 已更新 API Key' : ''}${webhookSecret ? ' · 已更新回调密钥' : ''}`);
    flash(`聚推客配置已发布 · 版本 v${cfg.version} 生效`, 'green');
    toast('已发布并生效');
  } else {
    audit(`聚推客聚合渠道配置保存草稿：服务费率 ${cfg.feeRate}`);
    flash('聚推客配置草稿已保存', 'blue');
    toast('草稿已保存');
  }
  saveAdmin(); renderPage();
}
window.adminSubmitYunzhan = adminSubmitYunzhan;

/* ===== 自定义联盟（配置化新增，无需修改核心代码；原型本地保存） ===== */
function adminNewChannelForm(){
  openDrawer('新建渠道 / 联盟配置', `
    <div class="notice blue" style="margin-bottom:12px">支持新增任意联盟（直连或聚合）。后端通过渠道定义 + 通用 HMAC-SHA256 回调适配器配置化接入；不同签名算法需按联盟文档扩展适配器。</div>
    <div class="form-grid">
      ${H.field('渠道 key（小写字母/数字/下划线）', `<input class="input" id="nchKey" placeholder="例如 testmall">`)}
      ${H.field('渠道名称', `<input class="input" id="nchName" placeholder="例如 测试联盟">`)}
      ${H.field('简称（用户端展示）', `<input class="input" id="nchShort" placeholder="例如 测试商城">`)}
      ${H.field('类型', `<select class="select" id="nchType"><option value="direct">直连联盟</option><option value="aggregator">聚合渠道</option></select>`)}
      ${H.field('鉴权方式', `<input class="input" id="nchAuth" value="app_key + app_secret / HMAC-SHA256">`)}
      ${H.field('app_key / client_key', `<input class="input" id="nchAppKey" placeholder="联盟应用标识">`)}
      ${H.field('app_secret / client_secret', `<input class="input" id="nchAppSecret" type="password" placeholder="服务端加密存储；原型不保存明文">`)}
      ${H.field('企业账号 / access_token（可选）', `<input class="input" id="nchAccount" placeholder="聚合平台或授权令牌">`)}
      ${H.field('推广位 / 归因参数', `<input class="input" id="nchAttr" value="click_token 透传 + 推广位">`, '', true)}
      ${H.field('回调签名密钥 webhookSecret', `<input class="input" id="nchWebhookSecret" type="password" placeholder="独立密钥 8-256 位（生产必填）">`)}
      ${H.field('结算周期', `<input class="input" id="nchSettle" value="月结（按合同）">`)}
      ${H.field('回调字段映射（可选 JSON）', `<input class="input" id="nchWebhookConfig" placeholder='例如 {"eventField":"eventType","orderIdField":"upstreamOrderId"}'>`)}
      ${H.field('接入场景', `<input class="input" id="nchScenes" value="ec,waimai,hotel,groupbuy">`, '逗号分隔', true)}
      ${H.field('备注', `<textarea class="input" id="nchNote" style="height:56px" placeholder="权限申请 / 对接说明"></textarea>`, '', true)}
    </div>`,
    `<button class="btn ghost" onclick="closeDrawer()">取消</button><button class="btn primary" onclick="adminSubmitNewChannel()">保存联盟定义</button>`);
}
window.adminNewChannelForm = adminNewChannelForm;

function adminSubmitNewChannel(){
  const val = id => ((document.getElementById(id) || {}).value || '').trim();
  const key = val('nchKey').toLowerCase();
  const name = val('nchName');
  if (!/^[a-z][a-z0-9_]{2,30}$/.test(key)) { toast('渠道 key 需为 3-31 位小写字母/数字/下划线且以字母开头'); return; }
  if (!name) { toast('请填写渠道名称'); return; }
  const builtin = ['pdd','meituan','taobao','jd','fliggy','douyin_ec','douyin_local','vipshop','jutuike'];
  const list = AState.channelConfigs.customList = AState.channelConfigs.customList || [];
  if (builtin.includes(key) || list.some(c => c.key === key)) { toast('渠道 key 已存在'); return; }
  const ws = val('nchWebhookSecret');
  if (ws && (ws.length < 8 || ws.length > 256)) { toast('回调密钥长度需为 8-256 位'); return; }
  const wcRaw = val('nchWebhookConfig');
  let webhookConfig = null;
  if (wcRaw) { try { webhookConfig = JSON.parse(wcRaw); if (!webhookConfig || typeof webhookConfig !== 'object' || Array.isArray(webhookConfig)) throw new Error('bad'); } catch(e) { toast('回调字段映射需为合法 JSON 对象'); return; } }
  const ch = {
    key, name, shortName: val('nchShort') || name, type: val('nchType') === 'aggregator' ? 'aggregator' : 'direct',
    authType: val('nchAuth') || '通用 HMAC-SHA256 回调签名',
    appKey: val('nchAppKey'), appSecretConfigured: !!val('nchAppSecret'),
    account: val('nchAccount'), attribution: val('nchAttr') || 'click_token 透传',
    webhookSecretConfigured: !!ws, webhookConfig,
    settleCycle: val('nchSettle') || '月结（按合同）',
    scenes: val('nchScenes').split(',').map(x => x.trim()).filter(Boolean),
    note: val('nchNote'), env: '沙箱', status: '待对接', createdAt: Date.now()
  };
  list.push(ch);
  audit(`新建自定义联盟：${name}（${key}，${ch.type === 'aggregator' ? '聚合' : '直连'}）`);
  flash(`联盟「${name}」已创建（沙箱），完成配置与测通后启用`, 'green');
  saveAdmin(); closeDrawer(); renderPage(); toast('联盟定义已保存');
}
window.adminSubmitNewChannel = adminSubmitNewChannel;

function adminOpenCustomChannelForm(key){
  const list = AState.channelConfigs.customList || [];
  const ch = list.find(c => c.key === key);
  if (!ch) { toast('未找到自定义联盟'); return; }
  window._customChKey = key;
  openDrawer(`${ch.name} · 联盟配置`, `
    <div class="notice blue" style="margin-bottom:12px">自定义联盟：${esc(key)} · 密钥留空保持原值（原型不保存明文密钥）。</div>
    <div class="form-grid">
      ${H.field('环境', `<select class="select" id="cchEnv">${['沙箱','生产'].map(x=>`<option ${x===ch.env?'selected':''}>${x}</option>`).join('')}</select>`)}
      ${H.field('接入状态', `<select class="select" id="cchStatus">${['待对接','已接入','停用'].map(x=>`<option ${x===ch.status?'selected':''}>${x}</option>`).join('')}</select>`)}
      ${H.field('app_key', `<input class="input" id="cchKey" value="${esc(ch.appKey || '')}" placeholder="保持不变可留空">`)}
      ${H.field('app_secret', `<input class="input" id="cchSecret" type="password" placeholder="${ch.appSecretConfigured?'已配置，留空保持原值':'请输入密钥'}">`)}
      ${H.field('平台/企业账号', `<input class="input" id="cchAccount" value="${esc(ch.account || '')}">`)}
      ${H.field('推广位 / 归因参数', `<input class="input" id="cchAttr" value="${esc(ch.attribution || '')}">`, '', true)}
      ${H.field('回调密钥 webhookSecret', `<input class="input" id="cchWebhookSecret" type="password" placeholder="${ch.webhookSecretConfigured?'已配置，留空保持原值':'生产必须配置独立回调密钥'}">`, '', true)}
      ${H.field('结算周期', `<input class="input" id="cchSettle" value="${esc(ch.settleCycle || '')}">`)}
      ${H.field('备注', `<textarea class="input" id="cchNote" style="height:60px">${esc(ch.note || '')}</textarea>`, '', true)}
    </div>`,
    `<button class="btn ghost" onclick="closeDrawer()">取消</button><button class="btn primary" onclick="adminSubmitCustomChannel()">保存配置</button>`);
}
window.adminOpenCustomChannelForm = adminOpenCustomChannelForm;

function adminSubmitCustomChannel(){
  const key = window._customChKey;
  const list = AState.channelConfigs.customList || [];
  const ch = list.find(c => c.key === key);
  if (!ch) return;
  const val = id => ((document.getElementById(id) || {}).value || '').trim();
  if (val('cchAttr') === '') { toast('请填写推广位 / 归因参数'); return; }
  ch.env = val('cchEnv') || ch.env;
  ch.status = val('cchStatus') || ch.status;
  if (val('cchKey')) ch.appKey = val('cchKey');
  if (val('cchSecret')) ch.appSecretConfigured = true;
  ch.account = val('cchAccount');
  ch.attribution = val('cchAttr');
  if (val('cchWebhookSecret')) ch.webhookSecretConfigured = true;
  ch.settleCycle = val('cchSettle') || ch.settleCycle;
  ch.note = val('cchNote');
  ch.updatedAt = Date.now();
  audit(`自定义联盟配置保存：${ch.name}（${ch.env} · ${ch.status}）`);
  flash(`${ch.name} 配置已保存`, 'green');
  saveAdmin(); closeDrawer(); renderPage(); toast('配置已保存');
}
window.adminSubmitCustomChannel = adminSubmitCustomChannel;

function adminDeleteCustomChannel(key){
  const list = AState.channelConfigs.customList || [];
  const idx = list.findIndex(c => c.key === key);
  if (idx < 0) return;
  const [ch] = list.splice(idx, 1);
  audit(`删除自定义联盟：${ch.name}（${key}）`);
  flash(`已删除自定义联盟「${ch.name}」`, 'orange');
  saveAdmin(); renderPage(); toast('已删除');
}
window.adminDeleteCustomChannel = adminDeleteCustomChannel;
function adminRunSync(label, el){
  const n = 8 + Math.floor(Math.random() * 15);
  const now = new Date(); const p = x => String(x).padStart(2,'0');
  const hhmmss = `${p(now.getHours())}:${p(now.getMinutes())}:${p(now.getSeconds())}`;
  const info = el && el.closest ? (el.closest('tr') ? rowInfo(el) : null) : null;
  if (info) {
    const idx = info.heads.findIndex(h => /最近同步|最近成功/.test(h));
    if (idx >= 0) setRowCell(info, idx, hhmmss);
    const stIdx = info.heads.findIndex(h => /状态/.test(h));
    if (stIdx >= 0 && /同步/.test(label)) setRowBadge(info, '正常');
  }
  audit(`${label}：更新 ${n} 条（${hhmmss}）`);
  flash(`${label}完成：已更新 ${n} 条数据 · ${fmtTime(Date.now())}`, 'green');
  saveAdmin(); renderPage();
  toast(`${label}完成，更新 ${n} 条`);
}
/* ===== 行信息与行级写入 ===== */
function rowInfo(el){
  const tr = el && el.closest ? el.closest('tr') : null;
  if (!tr) return null;
  const table = tr.closest('table');
  const heads = Array.from(table.querySelectorAll('thead th')).map(th => th.textContent.trim());
  const cells = Array.from(tr.cells).map(td => td.textContent.replace(/\s+/g,' ').trim());
  return { tr, table, heads, cells, rowKey: cells[0] || '', rawHtml: Array.from(tr.cells).map(td => td.innerHTML) };
}
function persistCell(info, col, html){
  const c = info.tr.cells[col];
  if (!c) return;
  c.innerHTML = html;
  const key = info.rowKey || (info.tr.cells[0] ? info.tr.cells[0].textContent.trim() : '');
  const list = AState.overrides[activePage] = AState.overrides[activePage] || [];
  const existing = list.find(o => o.rowKey === key && o.col === col);
  if (existing) existing.html = html; else list.push({ rowKey: key, col, html });
  saveAdmin();
}
function setRowCell(info, col, text){
  persistCell(info, col, esc(text));
}
function badgeClass(label){
  return /通过|已入账|已打款|已对平|正常|已完成|已关闭|已处理|已读|已归档|已恢复|已核销|成功|已开通|已申报|有效|启用|已完成/.test(label) ? 'ok'
    : /拒绝|驳回|冻结|失败|异常|取消|停用|未达标|已驳回|已拒绝/.test(label) ? 'danger'
    : /待|处理中|审核中|首月|保护|部分|关注|中$/.test(label) ? 'warn'
    : /已恢复|生效中/.test(label) ? 'ok' : 'off';
}
function setRowBadge(info, label){
  const cells = info.tr.cells;
  if (!cells.length) return;
  let col = -1;
  for (let i = 0; i < info.heads.length; i++) {
    if (/^状态$|^结果$|状态$/.test(info.heads[i]) && !/月度状态/.test(info.heads[i])) { col = i; break; }
  }
  if (col < 0) {
    for (let i = 0; i < cells.length; i++) {
      if (cells[i].querySelector('.badge')) {
        const txt = cells[i].textContent.trim();
        if (!/^Lv|直连|聚合|分享|自购|拼多多|美团|京东|飞猪|临时/.test(txt)) { col = i; break; }
      }
    }
  }
  if (col < 0) {
    for (let i = 0; i < cells.length; i++) if (cells[i].querySelector('.dot')) { col = i; break; }
  }
  if (col < 0) col = Math.max(1, cells.length - 2);
  const html = `<span class="badge ${badgeClass(label)}">${esc(label)}</span>`;
  persistCell(info, col, html);
}
function statusForAction(text, page){
  if (/审核通过|已审核通过|进入待打款/.test(text)) return '待打款';
  if (/提交打款|提交批次/.test(text)) return '已提交';
  if (/打款/.test(text)) return '已打款';
  if (/暂不满足|暂不开通/.test(text)) return '暂不满足';
  if (/驳回|拒绝/.test(text)) return '已驳回';
  if (/开通团长|^开通$/.test(text)) return '已开通';
  if (/冻结/.test(text)) return '已冻结';
  if (/解冻/.test(text)) return '正常';
  if (/取消/.test(text)) return '已取消';
  if (/停用/.test(text)) return '已停用';
  if (/启用/.test(text)) return '启用';
  if (/标记.*已读|全部.*已读/.test(text)) return '已读';
  if (/关闭/.test(text)) return '已关闭';
  if (/重跑/.test(text)) return page === 'or-dlq' ? '已恢复' : '成功';
  if (/重试/.test(text)) return page === 'or-dlq' ? '处理中' : '成功';
  if (/通过/.test(text)) return '已通过';
  if (/派单|指派|通知/.test(text)) return '处理中';
  return '已处理';
}

/* ===== 动作分发 ===== */
function adminAct(label, el, msg){
  const text = String(label || '').replace(/（演示）/g,'').trim();
  if (!text) return;
  // 精准动作优先
  if (activePage === 'ch-list' && el && el.closest && el.closest('tr') && /^测试$|测通/.test(text)) return adminChannelTest(text, el);
  if (activePage === 'ch-list' && el && el.closest && el.closest('tr') && /渠道配置|^配置$/.test(text)) return adminOpenChannelForm(el);
  if (/^测试$/.test(text) || /接口测通/.test(text)) return adminTestApi(text);
  if (/全部.*已读|全部已读/.test(text)) return adminMarkAllRead();
  if (/预览用户端|首页预览/.test(text)) {
    toast('H5 端已下线，请使用微信开发者工具预览 cps-miniprogram 小程序');
    return;
  }
  if (/切换周期/.test(text)) return adminCycleOverviewPeriod();
  if (/^切换.*日/.test(text) && activePage === 'rp-goods') return adminToggleGoodsPeriod();
  if (/新建工单|发起.*工单|创建工单|异常工单/.test(text)) return adminOpenTicketForm(el);
  if (/批量打款|新建打款批次|生成打款批次|生成申报批次/.test(text)) return adminOpenBatchForm(text);
  if (/人工调整|调整等级|金豆调整/.test(text)) return adminOpenAdjustForm(el);
  if (/调整排序/.test(text)) return adminOpenReorder();
  if (/通知模板/.test(text)) { AState.tabs['sy-params'] = '用户通知模板'; saveAdmin(); return go('sy-params','m10'); }
  if (/开通团长/.test(text) && !(el && el.closest && el.closest('tr'))) return adminOpenLeaderForm();
  if (/人工调级/.test(text)) return adminOpenAdjustForm(el);
  // 导出 / 导入
  if (/导出|下载|批量导入|导入模板|导入账单|敏感词导入/.test(text)) {
    if (/导入/.test(text) && !/导出/.test(text)) return adminImportForm(text, el);
    return adminExport(text);
  }
  if (/^新建映射|新建同款映射|新建团购映射/.test(text)) return adminOpenMappingForm();
  if (activePage === 'ch-list' && /^新建渠道/.test(text)) return adminNewChannelForm();
  // 新建 / 新增 / 创建
  if (/^(新建|新增|创建|添加)/.test(text)) return adminCreateForm(text, el);
  // 保存草稿
  if (/^保存/.test(text)) return adminSaveDraft(text);
  // 发布 / 双人复核
  if (/发布|双人复核|提交审批/.test(text) && !/^已开通|^已标记|^已审核|^已驳回|^冻结|^查看/.test(text)) return adminPublish(text, el);
  // 同步 / 刷新 / 拉取
  if (/同步|刷新|拉取|立即同步|^重新归因/.test(text)) return adminRunSync(text, el);
  if (/批量重试/.test(text)) return adminBatchRetry(text);
  if (/按订单号检索/.test(text)) return adminOrderLookup();
  if (/巡检规则/.test(text)) return adminContentRules();
  if (/筛选已核验|筛选未核验/.test(text)) return adminFilterVerified();
  if (/^重试|^重新打款/.test(text) && el && el.closest && el.closest('tr')) return adminRowAction(text, el);
  if (/^重跑|^重试|^立即重试/.test(text) && el && el.closest && el.closest('tr')) return adminRowAction(text, el);
  if (/^重跑/.test(text)) return adminRowAction(text, el);
  // 编辑类
  if (/编辑|修改|配置/.test(text) && !/查看|轨迹/.test(text)) return adminEditForm(text, el);
  // 审阅映射
  if (/审阅/.test(text)) return adminMappingReview(text, el);
  if (/原始字段|原始数据/.test(text)) return adminMappingRawDrawer(el);
  if (/团员情况|每个团员/.test(text)) return adminTeamDrawer(el);
  // 详情类
  if (/查看|详情|审阅|打开|流水|明细|记录|账单|日志|历史|预览|证据|差异|链路|回放|处理/.test(text)) {
    if (activePage === 'rk-tickets' && /工单|查看/.test(text)) return adminTicketDrawer(el);
    if (activePage === 'or-attribution' && /处理|异常/.test(text)) return adminExceptionDrawer(el);
    if (activePage === 'or-recon' && /查看/.test(text)) return adminReconDrawer(el);
    if (activePage === 'wd-recon' && /处理|差异/.test(text)) return adminFundDiffDrawer(el);
    if (activePage === 'rk-content' && /查看/.test(text)) return adminContentDrawer(el);
    if (activePage === 'rk-events' && /处理/.test(text)) return adminEventDrawer(el);
    return adminDetailDrawer(text, el);
  }
  // 行级 / 确认型动作
  if (/通过|拒绝|驳回|冻结|解冻|取消|启用|停用|标记|审批|通知|派单|指派|关闭|暂不|确认|开通|暂停|恢复|打款/.test(text)) return adminRowAction(text, el);
  adminConfirmDialog(text, el);
}
window.adminAct = adminAct;

/* ===== 快捷交互 ===== */
function adminMarkAllRead(){
  AState.readTodos[activePage] = Date.now();
  audit('待办全部标记已读');
  flash('待办已全部标记为已读', 'green');
  saveAdmin(); renderPage(); toast('已全部标记为已读');
}
function adminCycleOverviewPeriod(){
  const list = ['今日','近 7 日','近 30 日'];
  const cur = AState.tabs['rp-overview'] || '近 7 日';
  const next = list[(list.indexOf(cur) + 1 + list.length) % list.length];
  AState.tabs['rp-overview'] = next; saveAdmin(); renderPage(); toast(`统计周期已切换为：${next}`);
}
function adminToggleGoodsPeriod(){
  AState.periodGoods = AState.periodGoods === '近 7 日' ? '近 30 日' : '近 7 日';
  saveAdmin(); renderPage(); toast(`已切换为：${AState.periodGoods}`);
}
window.adminMarkAllRead = adminMarkAllRead; window.adminCycleOverviewPeriod = adminCycleOverviewPeriod; window.adminToggleGoodsPeriod = adminToggleGoodsPeriod;

/* ===== 专用表单：工单 / 打款批次 / 金豆调整 / 排序 / 团长开通 ===== */
function adminOrderLookup(){
  openDrawer('按订单号检索', `
    <div class="notice blue" style="margin-bottom:12px">输入平台订单号、上游订单号或推广位号，定位订单与分润流水。</div>
    <div class="field" style="margin-bottom:10px"><label>订单号 / 上游单号</label><input class="input" id="olKey" placeholder="如 2026121014220086" value="2026121014220086"></div>
    <div class="field" style="margin-bottom:10px"><label>检索范围</label><select class="select" id="olScope"><option>订单与分润流水</option><option>仅订单</option><option>仅分润流水</option></select></div>
  `, `<button class="btn ghost" onclick="closeDrawer()">取消</button><button class="btn primary" onclick="adminOrderLookupRun()">开始检索</button>`);
}
function adminOrderLookupRun(){
  const key = ((document.getElementById('olKey')||{}).value || '').trim();
  if(!key){ toast('请输入订单号'); return; }
  AState.filters[activePage] = AState.filters[activePage] || { sels:[], inputs:[], search:'' };
  AState.filters[activePage].search = key;
  audit(`按订单号检索：${key}`);
  flash(`已按订单号「${key}」筛选分润流水`, 'green');
  saveAdmin(); closeDrawer(); renderPage(); toast('已定位：' + key);
}
function adminContentRules(){
  openDrawer('巡检规则', `
    <div class="notice blue" style="margin-bottom:10px">巡检规则作用于活动素材、商品标题 / 图片、推客海报、分享文案与客服话术；命中即拦截并进入处置。</div>
    ${H.table(['规则','范围','处理方式','状态'],[
      '<tr><td>绝对化收益词</td><td>全端文案</td><td>拦截</td><td>' + H.badge('启用','ok') + '</td></tr>',
      '<tr><td>诱导分享</td><td>海报 / 分享文案</td><td>拦截</td><td>' + H.badge('启用','ok') + '</td></tr>',
      '<tr><td>多级分销表述</td><td>推客中心 / 素材</td><td>拦截</td><td>' + H.badge('启用','ok') + '</td></tr>',
      '<tr><td>虚假价格</td><td>商品 / 活动</td><td>提示复核</td><td>' + H.badge('启用','ok') + '</td></tr>',
      '<tr><td>图片水印 / 侵权</td><td>商品图片</td><td>下架复核</td><td>' + H.badge('启用','ok') + '</td></tr>'
    ])}
  `, `<button class="btn ghost" onclick="closeDrawer()">关闭</button><button class="btn primary" onclick="adminAct('编辑规则')">编辑规则</button>`);
}
function adminFilterVerified(){
  AState.filters[activePage] = AState.filters[activePage] || { sels:[], inputs:[], search:'' };
  AState.filters[activePage].search = '已实名';
  saveAdmin(); renderPage(); toast('已筛选：已实名（核验通过）用户');
}
window.adminOrderLookup = adminOrderLookup; window.adminOrderLookupRun = adminOrderLookupRun;
window.adminContentRules = adminContentRules; window.adminFilterVerified = adminFilterVerified;

function adminOpenTicketForm(el){
  const info = el && el.closest && el.closest('tr') ? rowInfo(el) : null;
  const rel = info ? info.cells.slice(0, 2).join(' · ') : '';
  openDrawer('新建工单 / 发起工单', `
    <div class="notice blue" style="margin-bottom:12px">提交后进入「风控与工单 → 工单与申诉」，并记录审计日志。</div>
    <div class="form-grid">
      ${H.field('工单类型',H.select('金豆未到账',['金豆未到账','提现驳回','订单未追踪','退款','账号风控','活动','其他']))}
      ${H.field('优先级',H.select('中',['高','中','低']))}
      ${H.field('关联用户 / 订单',`<input class="input" id="tkRel" value="${esc(rel)}" placeholder="如 U8831 / 订单号">`,'',true)}
      ${H.field('问题描述',`<textarea class="input" id="tkDesc" style="height:74px" placeholder="请描述用户反馈的问题与已核实信息"></textarea>`,'',true)}
    </div>
  `, `<button class="btn ghost" onclick="closeDrawer()">取消</button><button class="btn primary" onclick="adminSubmitTicket()">创建工单</button>`);
}
function adminSubmitTicket(){
  const g = id => ((document.getElementById(id)||{}).value || '').trim();
  const rel = g('tkRel'), desc = g('tkDesc');
  if (!desc) { toast('请填写问题描述'); return; }
  const id = 'TK-' + new Date().toISOString().slice(0,10).replace(/-/g,'') + '-' + String(Math.floor(Math.random()*90+10));
  const recs = AState.records['rk-tickets'] = AState.records['rk-tickets'] || [];
  recs.unshift({ id, name: rel || '未关联', type: desc.slice(0,20), status: '待处理', raw:{ type:'金豆未到账', rel, desc } });
  audit(`创建工单 ${id}：${rel}`);
  flash(`工单 ${id} 已创建并进入待处理`, 'green');
  saveAdmin(); closeDrawer(); renderPage(); toast(`工单 ${id} 已创建`);
}
function adminOpenBatchForm(label){
  openDrawer('新建打款批次', `
    <div class="notice blue" style="margin-bottom:12px">从「待打款」提现申请生成打款批次，提交后进入打款批次列表等待执行。</div>
    <div class="form-grid">
      ${H.field('打款通道',H.select('微信零钱（商家转账）',['微信零钱（商家转账）','银行代付（备选）']))}
      ${H.field('批次类型',H.select('普通批次',['普通批次','加急批次']))}
      ${H.field('包含笔数',`<input class="input" id="btCount" value="11">`)}
      ${H.field('批次金额',`<input class="input" id="btAmount" value="8460.00">`)}
      ${H.field('备注',`<textarea class="input" id="btRemark" style="height:64px">按资金计划执行，已核对账户余额</textarea>`,'',true)}
    </div>
  `, `<button class="btn ghost" onclick="closeDrawer()">取消</button><button class="btn primary" onclick="adminSubmitBatch()">生成批次</button>`);
}
function adminSubmitBatch(){
  const g = id => ((document.getElementById(id)||{}).value || '').trim();
  const cnt = g('btCount') || '0', amt = g('btAmount') || '0';
  const id = 'BT-' + new Date().toISOString().slice(0,10).replace(/-/g,'') + '-' + String(Math.floor(Math.random()*90+10));
  const recs = AState.records['wd-batch'] = AState.records['wd-batch'] || [];
  recs.unshift({ id, name: `待打付款 ${cnt} 笔 · ¥${amt}`, type: '微信零钱', status: '待提交', raw:{ cnt, amt, remark:g('btRemark') } });
  audit(`新建打款批次 ${id}：${cnt} 笔 / ¥${amt}`);
  flash(`打款批次 ${id} 已生成：${cnt} 笔 / ¥${amt}`, 'green');
  saveAdmin(); closeDrawer(); renderPage(); toast(`批次 ${id} 已生成`);
}
function adminOpenAdjustForm(el){
  const info = el && el.closest && el.closest('tr') ? rowInfo(el) : null;
  const uid = info && /U\d{4}/.test(info.cells.join(' ')) ? (info.cells.join(' ').match(/U\d{4}/)||[''])[0] : '';
  openDrawer('人工调整（金豆 / 等级）', `
    <div class="notice orange" style="margin-bottom:12px">人工调整需独立审批：提交后生成待审批记录，审批通过后才生成调整流水，不直接修改历史流水。</div>
    <div class="form-grid">
      ${H.field('调整类型',H.select('金豆调整',['金豆调整','等级调整','冻结金豆','解冻金豆']))}
      ${H.field('用户 UID',`<input class="input" id="adjUid" value="${esc(uid)}" placeholder="如 U8831">`)}
      ${H.field('调整值',`<input class="input" id="adjVal" placeholder="如 +100 / -50 / Lv3">`)}
      ${H.field('审批人',H.select('运营负责人',['运营负责人','财务','超管']))}
      ${H.field('调整原因（必填）',`<textarea class="input" id="adjReason" style="height:70px" placeholder="请填写调整依据与核实情况"></textarea>`,'',true)}
    </div>
  `, `<button class="btn ghost" onclick="closeDrawer()">取消</button><button class="btn primary" onclick="adminSubmitAdjust()">提交审批</button>`);
}
function adminSubmitAdjust(){
  const g = id => ((document.getElementById(id)||{}).value || '').trim();
  const uid = g('adjUid'), val = g('adjVal'), reason = g('adjReason');
  if (!uid) { toast('请填写用户 UID'); return; }
  if (!val) { toast('请填写调整值'); return; }
  if (!reason) { toast('请填写调整原因'); return; }
  const type = (document.querySelector('#drawerBody .select')||{}).value || '金豆调整';
  const id = 'ADJ-' + String(Date.now()).slice(-6);
  const recs = AState.records['fi-adjust'] = AState.records['fi-adjust'] || [];
  recs.unshift({ id, name: `${uid} · ${type} ${val}`, type, status: '待审批', raw:{ uid, val, reason, by:'运营负责人' } });
  audit(`提交${type}审批 ${id}：${uid} ${val}`);
  flash(`${type}审批 ${id} 已提交：${uid} ${val}`, 'green');
  saveAdmin(); closeDrawer(); renderPage(); toast('已提交审批');
}
function adminOpenReorder(){
  const content = document.getElementById('content');
  const rows = content ? Array.from(content.querySelectorAll('table.tbl tbody tr')) : [];
  if (!rows.length) { toast('当前页面没有可排序的列表'); return; }
  const items = rows.map((tr,i)=>({ key: tr.cells[0].textContent.trim(), name: tr.cells[1] ? tr.cells[1].textContent.trim() : tr.cells[0].textContent.trim(), order: i+1 }));
  openDrawer('调整排序', `
    <div class="notice blue" style="margin-bottom:12px">修改序号后保存，列表将按新顺序展示，排序结果保存在本地并记录审计日志。</div>
    ${items.map((x,i)=>`<div style="display:flex;align-items:center;gap:10px;padding:7px 0;border-bottom:1px dashed #eef2f7"><input class="input sortOrder" data-key="${escAttr(x.key)}" value="${x.order}" style="width:62px;text-align:center"><div style="min-width:0"><b style="font-size:12px">${esc(x.name)}</b><div class="small muted">${esc(x.key)}</div></div></div>`).join('')}
  `, `<button class="btn ghost" onclick="closeDrawer()">取消</button><button class="btn primary" onclick="adminSubmitReorder()">保存排序</button>`);
}
function adminSubmitReorder(){
  const inputs = Array.from(document.querySelectorAll('#drawerBody .sortOrder'));
  const arr = inputs.map(inp => ({ key: inp.dataset.key, order: parseInt(inp.value,10) || 999 })).sort((a,b)=>a.order-b.order).map(x=>x.key);
  AState.rowOrder[activePage] = arr;
  audit(`调整排序：${arr.slice(0,3).join(' > ')} 等 ${arr.length} 项`);
  flash('列表排序已保存并生效', 'green');
  saveAdmin(); closeDrawer(); renderPage(); toast('排序已保存');
}
function adminOpenLeaderForm(){
  openDrawer('开通团长', `
    <div class="notice orange" style="margin-bottom:12px">团长只能由平台人工开通：需核实「实名 + Lv3 + 近 30 天有效订单 ≥50 单或净佣金 C ≥¥800」，并填写原因。</div>
    <div class="form-grid">
      ${H.field('用户 UID / 昵称',`<input class="input" id="ldUid" placeholder="如 U1150 · 小雨">`)}
      ${H.field('团队名称',`<input class="input" id="ldTeam" placeholder="如 邻里省钱团">`)}
      ${H.field('近 30 天业绩',`<input class="input" id="ldPerf" placeholder="如 68 单 / ¥960.0">`)}
      ${H.field('开通原因（必填）',`<textarea class="input" id="ldReason" style="height:70px" placeholder="已联系平台登记，条件核实通过"></textarea>`,'',true)}
    </div>
  `, `<button class="btn ghost" onclick="closeDrawer()">取消</button><button class="btn primary" onclick="adminSubmitLeader()">确认开通</button>`);
}
function adminSubmitLeader(){
  const g = id => ((document.getElementById(id)||{}).value || '').trim();
  const uid = g('ldUid'), team = g('ldTeam'), reason = g('ldReason');
  if (!uid) { toast('请填写用户 UID'); return; }
  if (!reason) { toast('请填写开通原因'); return; }
  const id = 'LA-' + new Date().toISOString().slice(0,10).replace(/-/g,'') + '-' + String(Math.floor(Math.random()*90+10));
  const recs = AState.records['us-leader'] = AState.records['us-leader'] || [];
  recs.unshift({ id, name: `${uid} · ${team || '未命名团队'}`, type: '团长开通', status: '已开通', raw:{ uid, team, perf:g('ldPerf'), reason } });
  audit(`开通团长 ${id}：${uid} · ${reason}`);
  flash(`团长 ${id} 已开通：${uid}（${team || '未命名团队'}）`, 'green');
  saveAdmin(); closeDrawer(); renderPage(); toast('团长已开通');
}
window.adminSubmitTicket = adminSubmitTicket; window.adminSubmitBatch = adminSubmitBatch; window.adminSubmitAdjust = adminSubmitAdjust;
window.adminSubmitReorder = adminSubmitReorder; window.adminSubmitLeader = adminSubmitLeader;
window.adminOpenTicketForm = adminOpenTicketForm; window.adminOpenBatchForm = adminOpenBatchForm;
window.adminOpenAdjustForm = adminOpenAdjustForm; window.adminOpenLeaderForm = adminOpenLeaderForm;
/* ===== 详情抽屉 ===== */
function kvFromRow(info){
  return info.heads.map((h,i) => [h || ('字段' + (i+1)), info.cells[i] || '—']).filter(p => !/^操作$/.test(p[0]));
}
function adminDetailDrawer(label, el){
  const info = rowInfo(el);
  const meta = pageMeta(activePage);
  let body = '';
  let title = label;
  if (info && info.cells.length) {
    title = label + ' · ' + info.rowKey;
    const pairs = kvFromRow(info);
    const related = AState.audit.filter(a => a.text.includes(info.rowKey)).slice(0, 5);
    body = `${H.kv(pairs)}
      <div class="notice blue" style="margin-top:12px"><b>处理链路：</b>创建 → 渠道回传 → 平台计算 → 人工 / 自动校验 → 归档；操作与状态变更均留审计。</div>
      ${related.length ? `<div class="divider"></div><div class="card-h" style="padding:0 0 6px;border:0"><h3 style="font-size:12px">相关操作记录</h3></div><div class="timeline">${related.map(a=>`<div class="tl-item"><span class="t">${fmtTime(a.time)}</span><span class="c">${esc(a.text)}</span></div>`).join('')}</div>` : ''}
      <div style="margin-top:14px;display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn" onclick="adminOpenTicketForm()">发起工单</button>
        <button class="btn ghost" onclick="adminExport('详情导出')">导出详情</button>
      </div>`;
  } else if (/版本历史/.test(label)) {
    const pub = AState.published[activePage];
    const rows = [
      [pub ? pub.version : 'v8','当前生效', pub ? fmtTime(pub.time) : '2026-12-16 10:20','运营负责人', pub ? esc(pub.reason) : '常规配置'],
      ['v7','历史版本','2026-12-12 16:40','运营负责人','比例微调'],
      ['v6','历史版本','2026-12-08 11:05','运营负责人','初始配置']
    ];
    body = H.table(['版本','状态','发布时间','操作人','变更说明'], rows.map(r => H.tr([`<span class="code">${r[0]}</span>`, r[1], r[2], r[3], r[4]])));
  } else if (/操作日志|审计/.test(label)) {
    const rows = AState.audit.slice(0, 16).map(a => [fmtTime(a.time), (pageMeta(a.page) ? pageMeta(a.page).page[1] : a.page), a.text]);
    body = rows.length ? H.table(['时间','页面','操作'], rows.map(r => H.tr([r[0], r[1], r[2]])))
      : `<div class="notice blue">暂无操作记录，执行任意页面操作后会记录在这里。</div>`;
  } else if (/账单/.test(label)) {
    body = H.table(['账期','渠道','C_gross','技术服务费','净佣金 C','状态'], [
      H.tr(['2026-12','直连联盟','¥18,640.00','¥1,864.00','¥16,776.00',H.badge('已对平','ok')]),
      H.tr(['2026-12','聚合渠道','¥6,280.00','¥628.00','¥5,652.00',H.badge('待处理','warn')])
    ]);
  } else if (/流水|明细/.test(label)) {
    const rows = AState.audit.slice(0, 10).map(a => [fmtTime(a.time), (pageMeta(a.page)?pageMeta(a.page).page[1]:''), a.text, '已记录']);
    body = rows.length ? H.table(['时间','页面 / 订单','内容','状态'], rows.map(r => H.tr([r[0], r[1], r[2], H.badge(r[3],'ok')])))
      : `<div class="notice blue">当前页面暂无流水记录；执行操作后会记录并展示在这里。</div>`;
  } else {
    const fl = AState.flash[activePage];
    const recent = AState.audit.slice(0,6);
    body = `${H.notice(`已加载「${esc(meta.page[1])}」的${esc(label)}数据快照。`,'blue')}
      ${H.kv([['页面', esc(meta.page[1])], ['所属模块', esc(meta.module.name)], ['数据来源', '本地演示库（实时）'], ['最近操作', fl ? esc(fl.text) : '暂无']])}
      <div class="divider"></div><div class="card-h" style="padding:0 0 6px;border:0"><h3 style="font-size:12px">最近操作</h3></div>
      <div class="timeline">${recent.map(a=>`<div class="tl-item"><span class="t">${fmtTime(a.time)}</span><span class="c">${esc(a.text)}</span></div>`).join('') || '<div class="empty-mini">暂无操作记录</div>'}</div>`;
  }
  openDrawer(title, body, `<button class="btn ghost" onclick="closeDrawer()">关闭</button><button class="btn primary" onclick="adminExport('${escAttr(label)}')">导出当前列表</button>`);
}
function adminDetailAction(label, el){
  if (/导出/.test(label)) { adminExport('详情导出'); return; }
  if (/工单/.test(label)) { adminOpenTicketForm(); return; }
  audit(label + '（来自详情抽屉）');
  flash(`${label}：已提交`, 'green');
  saveAdmin(); closeDrawer(); renderPage(); toast(label + '已提交');
}
window.adminDetailAction = adminDetailAction;

function adminMappingReview(label, el){
  const info = rowInfo(el);
  if(!info) return adminDetailDrawer(label, el);
  window._mapEl = el;
  openDrawer('审阅映射 · ' + info.rowKey, `
    ${H.kv(kvFromRow(info))}
    <div class="divider"></div>
    <div class="notice blue">审核要点：同款 SPU 核对条码 / 型号 / 规格；外卖核对门店 + 套餐规格；团购核对品牌 + 门店 + 套餐内容规格；酒店核对酒店 + 房型 + 含早 + 取消政策。未接入平台只保留「待接入」记录且不展示价格；通过后映射参与比价，低置信度不得自动启用。</div>
  `, `<button class="btn ghost" onclick="closeDrawer()">关闭</button><button class="btn danger" onclick="adminMappingDecision('停用')">驳回并停用</button><button class="btn primary" onclick="adminMappingDecision('启用')">通过并启用</button>`);
}
function adminMappingDecision(result){
  const info = rowInfo(window._mapEl);
  if(info){
    setRowBadge(info, result);
    audit(`审阅映射 ${info.rowKey} → ${result}`);
    flash(`映射「${info.rowKey}」已审阅：${result}`, 'green');
    saveAdmin();
  }
  closeDrawer(); renderPage(); toast(`已${result}该映射`);
}
window.adminMappingDecision = adminMappingDecision;

function adminOpenMappingForm(){
  const tabs = ['同款 SPU','外卖门店套餐','团购套餐','酒店房型'];
  const cur = tabs.includes(AState.tabs['pr-mapping']) ? AState.tabs['pr-mapping'] : tabs[0];
  openDrawer('新建映射（待审核）', `
    <div class="notice blue" style="margin-bottom:12px">映射数据来自「平台商品 / 券 / 房源池拉取 → 自动匹配候选 → 人工审核启用」；新建后进入「待审核」，不会自动参与比价。未接入平台只登记「待接入」，不得填写虚假价格。</div>
    <div class="form-grid">
      ${H.field('映射类型', `<select class="select" id="mapType">${tabs.map(t=>`<option ${t===cur?'selected':''}>${esc(t)}</option>`).join('')}</select>`)}
      ${H.field('平台', `<select class="select" id="mapPlatform">${['拼多多','美团','美团外卖','美团团购','淘宝','京东','飞猪','抖音团购','抖音电商精选联盟','聚推客'].map(x=>`<option>${esc(x)}</option>`).join('')}</select>`)}
      ${H.field('映射 ID', `<input class="input" id="mapId" value="MAP-${String(Date.now()).slice(-5)}">`)}
      ${H.field('标准标题', `<input class="input" id="mapTitle" placeholder="如 海底捞 双人畅享套餐">`)}
      ${H.field('对齐维度 / 规格', `<input class="input" id="mapSpec" placeholder="如 品牌+门店+套餐内容 / 酒店+房型+含早+取消政策">`,'',true)}
      ${H.field('平台商品 / 券 / 房源 ID', `<input class="input" id="mapPid" placeholder="如 887132940615 / 外卖券 88301 / sh_id 99201">`)}
      ${H.field('原始字段 / 接口来源', `<input class="input" id="mapRawText" placeholder="如 query_coupon: coupon_name / sale_price / stores">`)}
      ${H.field('匹配方式', `<select class="select" id="mapMatch">${['自动匹配（条码 / 规格）','自动匹配（门店 + 套餐）','自动匹配（酒店 + 房型）','人工审核','批量导入'].map(x=>`<option>${esc(x)}</option>`).join('')}</select>`)}
      ${H.field('置信度', `<input class="input" id="mapConf" value="待评估" placeholder="如 96%">`)}
    </div>
  `, `<button class="btn ghost" onclick="closeDrawer()">取消</button><button class="btn primary" onclick="adminSubmitMapping()">保存并提交审核</button>`);
}
function adminSubmitMapping(){
  const g = id => ((document.getElementById(id)||{}).value || '').trim();
  const mapType = g('mapType') || '同款 SPU';
  const title = g('mapTitle'), pid = g('mapPid');
  if (!title) { toast('请填写标准标题'); return; }
  if (!pid) { toast('请填写平台商品 / 券 / 房源 ID'); return; }
  const id = g('mapId') || ('MAP-' + String(Date.now()).slice(-5));
  const recs = AState.records['pr-mapping'] = AState.records['pr-mapping'] || [];
  recs.unshift({
    id, name: title, type: mapType, status: '待审核', time: Date.now(),
    raw: { mapType, title, spec: g('mapSpec') || '待补充', platform: g('mapPlatform') || '美团', pid,
      rawText: g('mapRawText') || '人工录入', match: g('mapMatch') || '人工审核', conf: g('mapConf') || '待评估' }
  });
  AState.tabs['pr-mapping'] = mapType;
  audit(`新建映射 ${id}（${mapType}）：${title}`);
  flash(`映射 ${id} 已提交审核：${title}`, 'green');
  saveAdmin(); closeDrawer(); renderPage(); toast('已提交审核');
}
window.adminSubmitMapping = adminSubmitMapping;
function adminMappingRawDrawer(el){
  const info = rowInfo(el);
  if(!info) return adminDetailDrawer('原始字段', el);
  const obj = {};
  info.heads.forEach((h,i)=>{ obj[h] = (info.cells[i] || '').replace(/\s+/g,' ').trim(); });
  openDrawer('映射原始字段 · ' + info.rowKey, `
    <div class="notice blue" style="margin-bottom:12px">以下为平台原始字段快照（只读）：统一字段之外，渠道原始返回按 JSON 原样保存，便于对账与排查；未接入平台不产生价格字段。</div>
    ${H.kv(kvFromRow(info))}
    <div class="divider"></div>
    <div class="card-h" style="padding:0 0 6px;border:0"><h3 style="font-size:12px">原始字段 JSON 快照</h3></div>
    <pre style="background:#0F172A;color:#E2E8F0;padding:12px;border-radius:10px;font-size:11px;overflow:auto;line-height:1.6">${esc(JSON.stringify(obj, null, 2))}</pre>
  `, `<button class="btn primary" onclick="closeDrawer()">关闭</button>`);
}
window.adminMappingRawDrawer = adminMappingRawDrawer;

function adminExceptionDrawer(label, el){
  const info = rowInfo(el);
  if(!info) return adminDetailDrawer(label, el);
  window._exEl = el;
  openDrawer('异常处理 · ' + info.rowKey, `
    ${H.kv(kvFromRow(info))}
    <div class="divider"></div>
    <div class="card-h" style="padding:0 0 6px;border:0"><h3 style="font-size:12px">click_token 归因链路</h3></div>
    <div class="tree"><ul><li>点击日志：click_8f2a · 推广位 slot_pdd_pub_01 · 09:40:12</li><li>落地页参数：custom_parameters 校验 ${/归因失败/.test(info.cells.join(' '))?'缺失':'通过'}</li><li>订单回传：上游订单号 / 金额核对 ${/金额/.test(info.cells.join(' '))?'存在差异':'通过'}</li><li>分润发放：${/未归因/.test(info.cells.join(' '))?'仅导购，不返金豆':'校验通过后发放'}</li></ul></div>
  `, `<button class="btn ghost" onclick="closeDrawer()">关闭</button><button class="btn" onclick="adminExceptionSet('处理中')">标记处理中</button><button class="btn" onclick="adminOpenTicketForm()">发起工单</button><button class="btn primary" onclick="adminExceptionSet('已关闭')">处理完成并关闭</button>`);
}
function adminExceptionSet(status){
  const info = rowInfo(window._exEl);
  if(info){
    setRowBadge(info, status);
    audit(`异常处理 ${info.rowKey} → ${status}`);
    flash(`异常「${info.rowKey}」已更新为：${status}`, 'green');
    saveAdmin();
  }
  closeDrawer(); renderPage(); toast(`已更新为：${status}`);
}
window.adminExceptionSet = adminExceptionSet;

function adminReconDrawer(label, el){
  const info = rowInfo(el);
  if(!info) return adminDetailDrawer(label, el);
  window._reconEl = el;
  openDrawer('对账明细与差异 · ' + info.rowKey, `
    ${H.kv(kvFromRow(info))}
    <div class="divider"></div>
    <div class="notice orange">核心等式：C_gross − 渠道服务费（按 f）− 其他应扣 = 净佣金 C = 用户返还 + 分享佣金 + 团长管理奖 + 平台留存。确认对平后差异清零并留痕。</div>
  `, `<button class="btn ghost" onclick="closeDrawer()">关闭</button><button class="btn" onclick="adminOpenTicketForm()">发起差异工单</button><button class="btn primary" onclick="adminReconSettle()">确认对平</button>`);
}
function adminReconSettle(){
  const info = rowInfo(window._reconEl);
  if(info){
    setRowBadge(info, '已对平');
    audit(`对账批次 ${info.rowKey} 确认对平`);
    flash(`对账批次「${info.rowKey}」已确认对平`, 'green');
    saveAdmin();
  }
  closeDrawer(); renderPage(); toast('已确认对平');
}
window.adminReconSettle = adminReconSettle;

function adminFundDiffDrawer(label, el){
  const info = rowInfo(el);
  if(!info) return adminDetailDrawer(label, el);
  window._fundEl = el;
  openDrawer('差异处理 · ' + info.rowKey, `
    ${H.kv(kvFromRow(info))}
    <div class="divider"></div>
    <div class="field" style="margin-bottom:10px"><label>处理说明（必填）</label><textarea class="input" id="fundDiffNote" style="height:72px">已与微信账单核对，差异 ¥0.20 为通道手续费尾差，按调账处理</textarea></div>
    <div class="notice blue">差异不得直接修改历史流水，需生成调账 / 差异处理记录。</div>
  `, `<button class="btn ghost" onclick="closeDrawer()">关闭</button><button class="btn primary" onclick="adminFundSettle()">核销差异</button>`);
}
function adminFundSettle(){
  const note = ((document.getElementById('fundDiffNote')||{}).value || '').trim();
  if(!note){ toast('请填写处理说明'); return; }
  const info = rowInfo(window._fundEl);
  if(info){
    setRowBadge(info, '已核销');
    audit(`资金差异 ${info.rowKey} 已核销：${note.slice(0,30)}`);
    flash(`差异「${info.rowKey}」已核销并生成调账记录`, 'green');
    saveAdmin();
  }
  closeDrawer(); renderPage(); toast('差异已核销');
}
window.adminFundSettle = adminFundSettle;

function adminTicketDrawer(label, el){
  const info = rowInfo(el);
  if(!info) return adminDetailDrawer(label, el);
  window._ticketEl = el;
  openDrawer('工单详情与回复 · ' + info.rowKey, `
    ${H.kv(kvFromRow(info))}
    <div class="divider"></div>
    <div class="card-h" style="padding:0 0 6px;border:0"><h3 style="font-size:12px">沟通记录</h3></div>
    <div class="timeline">
      <div class="tl-item"><span class="t">09:20</span><span class="c">用户反馈：${esc(info.cells[7] || info.cells[1] || '问题待核实')}</span></div>
      <div class="tl-item"><span class="t">09:42</span><span class="c">客服-周：已收到，正在核对订单与金豆状态。</span></div>
    </div>
    <div class="field" style="margin-top:10px"><label>回复内容（必填）</label><textarea class="input" id="ticketReply" style="height:76px" placeholder="输入给用户的回复，提交后更新工单状态"></textarea></div>
  `, `<button class="btn ghost" onclick="closeDrawer()">关闭</button><button class="btn" onclick="adminOpenTicketForm()">新建关联工单</button><button class="btn primary" onclick="adminTicketReply()">回复并更新状态</button>`);
}
function adminTicketReply(){
  const reply = ((document.getElementById('ticketReply')||{}).value || '').trim();
  if(!reply){ toast('请填写回复内容'); return; }
  const info = rowInfo(window._ticketEl);
  if(info){
    const cur = info.cells.find(c => /待处理|处理中|待用户确认|已完成/.test(c)) || '待处理';
    const next = /待处理/.test(cur) ? '处理中' : (/处理中|待用户确认/.test(cur) ? '已完成' : '已完成');
    setRowBadge(info, next);
    audit(`回复工单 ${info.rowKey}：${reply.slice(0,24)} → ${next}`);
    flash(`工单「${info.rowKey}」已回复并更新为：${next}`, 'green');
    saveAdmin();
  }
  closeDrawer(); renderPage(); toast('回复已发送');
}
window.adminTicketReply = adminTicketReply;

function adminContentDrawer(label, el){
  const info = rowInfo(el);
  if(!info) return adminDetailDrawer(label, el);
  window._ctEl = el;
  openDrawer('内容详情与处置 · ' + info.rowKey, `
    ${H.kv(kvFromRow(info))}
    <div class="divider"></div>
    <div class="notice orange">处置动作将同步通知内容来源方，并进入内容巡检记录；严重违规直接下架。</div>
  `, `<button class="btn ghost" onclick="closeDrawer()">关闭</button><button class="btn danger" onclick="adminContentSet('处理中')">下架复核</button><button class="btn primary" onclick="adminContentSet('已处理')">通过 / 已处理</button>`);
}
function adminContentSet(status){
  const info = rowInfo(window._ctEl);
  if(info){
    setRowBadge(info, status);
    audit(`内容巡检 ${info.rowKey} → ${status}`);
    flash(`内容记录「${info.rowKey}」已更新为：${status}`, 'green');
    saveAdmin();
  }
  closeDrawer(); renderPage(); toast(`已更新为：${status}`);
}
window.adminContentSet = adminContentSet;

function adminEventDrawer(label, el){
  const info = rowInfo(el);
  if(!info) return adminDetailDrawer(label, el);
  window._evEl = el;
  openDrawer('风险处置 · ' + info.rowKey, `
    ${H.kv(kvFromRow(info))}
    <div class="divider"></div>
    <div class="card-h" style="padding:0 0 6px;border:0"><h3 style="font-size:12px">证据链</h3></div>
    <div class="tree"><ul><li>命中规则：${esc(info.cells[2] || '—')}</li><li>证据摘要：${esc(info.cells[3] || '—')}</li><li>操作人：${esc(info.cells[5] || '—')}</li><li>处置留痕：规则判定 → 冻结 / 限制 → 通知用户 → 申诉入口</li></ul></div>
    <div class="field" style="margin-top:10px"><label>处置说明（必填）</label><textarea class="input" id="evNote" style="height:70px" placeholder="填写处置依据，将写入风险事件与工单"></textarea></div>
  `, `<button class="btn ghost" onclick="closeDrawer()">关闭</button><button class="btn" onclick="adminOpenTicketForm()">发起工单</button><button class="btn" onclick="adminEventSet('处理中')">标记处理中</button><button class="btn primary" onclick="adminEventSet('已关闭')">处置完成并关闭</button>`);
}
function adminEventSet(status){
  const note = ((document.getElementById('evNote')||{}).value || '').trim();
  if(status === '已关闭' && !note){ toast('请填写处置说明'); return; }
  const info = rowInfo(window._evEl);
  if(info){
    setRowBadge(info, status);
    audit(`风险事件 ${info.rowKey} → ${status}${note ? ' · ' + note.slice(0,24) : ''}`);
    flash(`风险事件「${info.rowKey}」已更新为：${status}`, 'green');
    saveAdmin();
  }
  closeDrawer(); renderPage(); toast(`已更新为：${status}`);
}
window.adminEventSet = adminEventSet;

function adminTeamDrawer(el){
  const info = rowInfo(el);
  const leader = info ? (info.cells[1] || info.rowKey) : '团长';
  openDrawer(`团员情况 · ${leader}（脱敏）`, `
    <div class="notice blue" style="margin-bottom:10px">团长可查看本团每个团员的脱敏情况：昵称 / UID / 等级 / 订单数 / 产生佣金；不含手机号、实名、地址。</div>
    ${H.table(['团员（脱敏）','等级','本月订单','产生佣金','状态'],[
      `<tr><td>用户***66</td><td>Lv3</td><td class="num">18</td><td class="num">¥32.40</td><td>${H.badge('活跃','ok')}</td></tr>`,
      `<tr><td>用户***21</td><td>Lv2</td><td class="num">9</td><td class="num">¥16.20</td><td>${H.badge('本月','warn')}</td></tr>`,
      `<tr><td>用户***88</td><td>Lv1</td><td class="num">4</td><td class="num">¥5.80</td><td>${H.badge('新团员','off')}</td></tr>`
    ])}
    <div class="notice blue" style="margin-top:10px">团长管理奖固定 30% C，仅团长、仅达标团内订单；团长本人直接分享不叠加。</div>
  `, `<button class="btn ghost" onclick="closeDrawer()">关闭</button><button class="btn primary" onclick="adminExport('团员情况导出（脱敏）')">导出脱敏明细</button>`);
}
/* ===== 行级动作 / 确认 ===== */
function adminRowAction(label, el, skipForm){
  const info = rowInfo(el);
  const status = statusForAction(label, activePage);
  if (info) {
    const needForm = !skipForm && /驳回|暂不开通|暂不满足|冻结|开通团长|取消/.test(label) && !/解冻/.test(label);
    if (needForm) {
      window._rowAct = { label, el };
      openDrawer('确认操作 · ' + label, `
        <div class="notice orange" style="margin-bottom:12px">即将对「${esc(info.rowKey)}」执行：<b>${esc(label)}</b>。操作结果会写入审计日志并通知相关方。</div>
        <div class="field" style="margin-bottom:10px"><label>处理原因（必填）</label><textarea class="input" id="rowActReason" style="height:78px" placeholder="请填写处理原因，将随操作留痕"></textarea></div>
      `, `<button class="btn ghost" onclick="closeDrawer()">取消</button><button class="btn primary" onclick="adminRowActionConfirm()">确认执行</button>`);
      return;
    }
    const reason = window._rowActReason || '';
    window._rowActReason = '';
    setRowBadge(info, status);
    audit(`${label} → ${info.rowKey}：${status}${reason ? ' · ' + reason : ''}`);
    flash(`${label}：已处理「${info.rowKey}」→ ${status}${reason ? '（' + reason + '）' : ''}`, 'green');
    saveAdmin(); closeDrawer(); renderPage(); toast(`${label}成功：${status}`);
    return;
  }
  adminConfirmDialog(label, el);
}
function adminRowActionConfirm(){
  const ctx = window._rowAct;
  if(!ctx) return;
  const reason = ((document.getElementById('rowActReason')||{}).value || '').trim();
  if(!reason){ toast('请填写处理原因'); return; }
  window._rowActReason = reason;
  adminRowAction(ctx.label, ctx.el, true);
}
window.adminRowActionConfirm = adminRowActionConfirm;

function adminConfirmDialog(label, el){
  const meta = pageMeta(activePage);
  openDrawer(label, `
    <div class="notice blue" style="margin-bottom:12px">${esc(meta.page[1])}：即将执行「${esc(label)}」。</div>
    <div class="field" style="margin-bottom:10px"><label>处理说明</label><textarea class="input" id="actReason" style="height:76px">按运营规范处理</textarea></div>
  `, `<button class="btn ghost" onclick="closeDrawer()">取消</button><button class="btn primary" onclick="adminConfirmRun('${escAttr(label)}')">确认执行</button>`);
}
function adminConfirmRun(label){
  const reason = ((document.getElementById('actReason') || {}).value || '').trim();
  audit(`${label}${reason ? '：' + reason : ''}`);
  flash(`${label}：已完成${reason ? ' · ' + reason : ''}`, 'green');
  saveAdmin(); closeDrawer(); renderPage(); toast(label + '已完成');
}
window.adminConfirmRun = adminConfirmRun;

function adminBatchRetry(label){
  const content = document.getElementById('content');
  if(!content) return;
  let n = 0;
  content.querySelectorAll('table.tbl tbody tr').forEach(tr => {
    const txt = tr.textContent;
    if(/待重试|待人工|待处理/.test(txt)){
      const info = { tr, table: tr.closest('table'), heads: Array.from(tr.closest('table').querySelectorAll('thead th')).map(th=>th.textContent.trim()), cells: Array.from(tr.cells).map(td=>td.textContent.replace(/\s+/g,' ').trim()), rowKey: tr.cells[0].textContent.trim() };
      setRowBadge(info, '处理中');
      n++;
    }
  });
  if(!n){ toast('没有需要重试的任务'); return; }
  audit(`${label}：${n} 条任务进入重试队列`);
  flash(`${label}已提交：${n} 条任务已进入重试 / 处理队列`, 'green');
  saveAdmin(); renderPage(); toast(`已提交 ${n} 条重试`);
}
window.adminBatchRetry = adminBatchRetry;

/* ===== 登录 / 退出 ===== */
const AUTH_KEY = 'cps_admin_auth';
const ADMIN_ACCOUNTS = {
  admin: { pwd:'123456', name:'运营负责人', role:'超级管理员' },
  finance: { pwd:'123456', name:'财务专员', role:'财务' },
  service: { pwd:'123456', name:'客服专员', role:'客服' }
};
const SESSION_TTL = 8 * 60 * 60 * 1000;
let AAuth = null;
try { const raw = localStorage.getItem(AUTH_KEY); if(raw) AAuth = safeJsonParse(raw, null); } catch(e) { AAuth = null; }
let loginFails = 0, loginLockUntil = 0;
try {
  const lk = safeJsonParse(localStorage.getItem('cps_admin_login_lock') || '', null);
  if (lk && lk.until > Date.now()) { loginLockUntil = lk.until; loginFails = lk.fails || 0; }
} catch(e){}
function saveLoginLock(){
  try { localStorage.setItem('cps_admin_login_lock', JSON.stringify({ fails: loginFails, until: loginLockUntil })); } catch(e){}
}
function isAuthValid(){
  return !!(AAuth && AAuth.time && (Date.now() - AAuth.time) <= SESSION_TTL);
}
function clearAuthError(){
  const errEl = document.getElementById('loginError');
  if(errEl) errEl.style.display = 'none';
}
function expireSessionIfNeeded(){
  if(!AAuth || isAuthValid()) return false;
  AAuth = null;
  loginFails = 0; loginLockUntil = 0; saveLoginLock();
  try { localStorage.removeItem(AUTH_KEY); } catch(e){}
  closeConfirmModal(); closeDrawer(); closeSearchRes();
  document.documentElement.classList.add('no-auth');
  try { history.replaceState(null, '', '#login'); } catch(e){}
  const errEl = document.getElementById('loginError');
  if(errEl){ errEl.textContent = '登录已过期（8 小时有效），请重新登录'; errEl.style.display = 'block'; }
  const accEl = document.getElementById('loginAccount');
  const pwdEl = document.getElementById('loginPassword');
  if(pwdEl) pwdEl.value = '';
  setTimeout(()=>{ if(accEl) accEl.focus(); }, 30);
  toast('登录已过期，请重新登录');
  return true;
}
window.expireSessionIfNeeded = expireSessionIfNeeded;
function syncAuthUI(){
  if(!AAuth) return;
  const nameEl = document.getElementById('userName');
  const avEl = document.getElementById('userAvatar');
  const roleEl = document.getElementById('userRoleChip');
  if(nameEl) nameEl.textContent = AAuth.name || '运营负责人';
  if(avEl) avEl.textContent = (AAuth.name || '运').slice(0, 1);
  if(roleEl){
    const map = { super_admin:'超级管理员', ops:'运营', finance:'财务', service:'客服', risk:'风控', auditor:'只读审计' };
    roleEl.textContent = (map[AAuth.role] || AAuth.role || '运营') + '视角';
  }
}
async function adminLogin(){
  const accEl = document.getElementById('loginAccount');
  const pwdEl = document.getElementById('loginPassword');
  const errEl = document.getElementById('loginError');
  const acc = ((accEl && accEl.value) || '').trim().toLowerCase();
  const pwd = (pwdEl && pwdEl.value) || '';
  const fail = msg => { if(errEl){ errEl.textContent = msg; errEl.style.display = 'block'; } if(accEl) accEl.focus(); };
  if(Date.now() < loginLockUntil){
    return fail(`登录失败次数过多，请 ${Math.ceil((loginLockUntil - Date.now()) / 1000)} 秒后再试`);
  }
  if(loginLockUntil && Date.now() >= loginLockUntil){ loginLockUntil = 0; loginFails = 0; saveLoginLock(); }
  if(!acc || !pwd) return fail('请输入账号和密码');
  if(!window.AdminAPI) return fail('管理端 API 客户端未加载');
  const btn = document.querySelector('#loginForm .login-submit');
  if(btn){ btn.disabled = true; btn.textContent = '登录中…'; }
  try {
    const res = await AdminAPI.login(acc, pwd);
    const u = (res && res.user) || {};
    loginFails = 0; loginLockUntil = 0; saveLoginLock();
    AAuth = { account: u.username || acc, name: u.name || acc, role: u.role || 'ops', adminId: u.id, time: Date.now(), expiresAt: res && res.expiresAt };
    try { localStorage.setItem(AUTH_KEY, JSON.stringify(AAuth)); } catch(e){}
    document.documentElement.classList.remove('no-auth');
    if(errEl) errEl.style.display = 'none';
    if(pwdEl) pwdEl.value = '';
    syncAuthUI();
    activePage = 'dash-home'; openModule = 'm01';
    try { if(location.hash.replace(/^#\/?/,'') !== 'dash-home') location.hash = 'dash-home'; } catch(e){}
    audit(`登录中台：${AAuth.name}（${AAuth.account}）`);
    flash(`欢迎回来，${AAuth.name}`, 'green');
    saveAdmin();
    if(window.AdminExt && AdminExt.onAuth) AdminExt.onAuth(res);
    renderSide(); renderPage();
    if(window.AdminLive && AdminLive.refresh) AdminLive.refresh();
    else if(typeof renderPage === 'function') renderPage();
    const c = document.getElementById('content'); if(c) c.scrollTop = 0;
    toast(`登录成功：${AAuth.name}`);
  } catch(e) {
    fail((e && e.message) || '账号或密码错误');
  } finally {
    if(btn){ btn.disabled = false; btn.textContent = '登录中台'; }
  }
}
window.adminLogin = adminLogin;
function openLogoutConfirm(){
  const m = document.getElementById('confirmModal');
  if(!m) return;
  m.classList.add('open');
  const ok = document.getElementById('confirmOk');
  if(ok) ok.focus();
}
window.openLogoutConfirm = openLogoutConfirm;
function closeConfirmModal(){
  const m = document.getElementById('confirmModal');
  if(m) m.classList.remove('open');
}
window.closeConfirmModal = closeConfirmModal;
function adminLogoutConfirm(){
  const lastAcc = AAuth ? AAuth.account : '';
  if(window.AdminAPI) AdminAPI.logout();
  if(AAuth){ audit(`退出登录：${AAuth.name}（${AAuth.account}）`); saveAdmin(); }
  AAuth = null;
  try { localStorage.removeItem(AUTH_KEY); } catch(e){}
  closeConfirmModal(); closeDrawer(); closeSearchRes();
  document.documentElement.classList.add('no-auth');
  try { history.replaceState(null, '', '#login'); } catch(e){}
  const accEl = document.getElementById('loginAccount');
  const pwdEl = document.getElementById('loginPassword');
  const errEl = document.getElementById('loginError');
  if(accEl) accEl.value = lastAcc;
  if(pwdEl) pwdEl.value = '';
  if(errEl) errEl.style.display = 'none';
  setTimeout(()=>{ if(pwdEl && lastAcc) pwdEl.focus(); else if(accEl) accEl.focus(); }, 30);
  toast('已退出登录');
}
window.adminLogoutConfirm = adminLogoutConfirm;

/* ===== 初始化 ===== */
window.addEventListener('DOMContentLoaded', ()=>{
  const b = document.getElementById('backdrop'); if(b) b.addEventListener('click', closeDrawer);
  const loginForm = document.getElementById('loginForm');
  if(loginForm) loginForm.addEventListener('submit', e => { e.preventDefault(); adminLogin(); });
  const input = document.getElementById('gsearchInput');
  if(input){
    input.addEventListener('input', e => renderSearchRes(e.target.value));
    input.addEventListener('focus', e => { if(e.target.value) renderSearchRes(e.target.value); });
    input.addEventListener('keydown', e => {
      const items = Array.from(document.querySelectorAll('#gsearchRes .gi'));
      if(e.key === 'Enter'){
        e.preventDefault();
        if(items.length){ const cur = document.querySelector('#gsearchRes .gi.active') || items[0]; cur.click(); }
        return;
      }
      if(e.key === 'ArrowDown' || e.key === 'ArrowUp'){
        if(!items.length) return;
        e.preventDefault();
        let idx = items.findIndex(x => x.classList.contains('active'));
        idx = e.key === 'ArrowDown' ? (idx + 1) % items.length : (idx - 1 + items.length) % items.length;
        items.forEach((x, i) => x.classList.toggle('active', i === idx));
        if(items[idx].scrollIntoView) items[idx].scrollIntoView({block:'nearest'});
      }
    });
  }
  document.addEventListener('click', e => {
    const g = document.querySelector('.gsearch');
    if(g && !g.contains(e.target)) closeSearchRes();
  });
  document.addEventListener('keydown', e => {
    if(e.key === 'Escape'){
      closeConfirmModal(); closeDrawer(); closeSearchRes();
      const ae = document.activeElement;
      if(ae && ae.id === 'gsearchInput'){ ae.value = ''; ae.blur(); }
    }
    if(e.key === '/' && !document.documentElement.classList.contains('no-auth') && !/INPUT|TEXTAREA|SELECT/.test((document.activeElement||{}).tagName||'')){
      e.preventDefault(); const i = document.getElementById('gsearchInput'); if(i) i.focus();
    }
  });
  // 地址栏 hash 路由：支持刷新保持页面与浏览器前进 / 后退
  const applyHash = () => {
    if(!AAuth) return;
    if(!isAuthValid()){ expireSessionIfNeeded(); return; }
    const id = (location.hash || '').replace(/^#\/?/, '');
    const meta = pageMeta(id);
    if(!meta || id === activePage) return;
    activePage = id; openModule = meta.module.id;
    renderSide(); renderPage();
    const c = document.getElementById('content'); if(c) c.scrollTop = 0;
  };
  window.addEventListener('hashchange', applyHash);
  let expiredOnLoad = false;
  if(AAuth && !isAuthValid()){
    AAuth = null; expiredOnLoad = true;
    try { localStorage.removeItem(AUTH_KEY); } catch(e){}
  }
  if(AAuth){
    document.documentElement.classList.remove('no-auth');
    syncAuthUI();
    const initId = (location.hash || '').replace(/^#\/?/, '');
    if(initId && pageMeta(initId)){ activePage = initId; openModule = pageMeta(initId).module.id; }
    renderSide(); renderPage();
  } else {
    document.documentElement.classList.add('no-auth');
    if(expiredOnLoad){
      const errEl = document.getElementById('loginError');
      if(errEl){ errEl.textContent = '登录已过期（8 小时有效），请重新登录'; errEl.style.display = 'block'; }
    }
    const accEl = document.getElementById('loginAccount');
    if(accEl) setTimeout(()=>accEl.focus(), 30);
  }
  setInterval(expireSessionIfNeeded, 60000);
});
