/* 算利聚合 · 运营中台 V3.0 导航与交互重构
 * 目标：分组直出、一眼看懂、少点击；保留所有既有页面与接口能力，不改动业务逻辑。
 */
(function () {
  'use strict';

  const PAGE_ICONS = {
    'dash-home': '台',
    'rp-overview': '析',
    'rp-realtime': '时',
    'us-list': '户',
    'us-map': '图',
    'role-applications': '审',
    'role-plans': '级',
    'region-agents': '城',
    'region-overview': '域',
    'emp-reports': '报',
    'emp-list': '员',
    'emp-changes': '变',
    'or-list': '单',
    'or-recovery': '找',
    'wd-review': '提',
    'fi-config': '润',
    'pr-activities': '活',
    'pr-goods': '商',
    'pr-platforms': '台',
    'ch-list': '渠',
    'ch-assign': '配',
    'ch-pool': '池',
    'ch-rotation': '轮',
    'rk-tickets': '工',
    'sy-audit': '日',
    'acc-partners': '代',
    'acc-platform': '账',
    'acc-me': '密'
  };

  // 全局搜索补充别名，输入业务词也能直达对应功能
  const PAGE_KW = {
    'dash-home': '工作台 首页 总览 待办 经营 概览 今日',
    'rp-overview': '经营数据 看板 报表 GMV 趋势 佣金 利润 复购 退款 时段 排行',
    'rp-realtime': '实时 佣金 看板 订单 流水 10秒 自动刷新',
    'us-list': '用户 推客 团长 区域代理 员工 全部用户 身份 手机号 地址 定位 推广订单 下游 详情',
    'us-map': '城市 用户 热力 地图 分布 人数 密度 市级',
    'role-applications': '角色 申请 审核 团长 区域代理 付款 开通',
    'role-plans': '角色 等级 配置 套餐 价格 分佣 续费 门槛 版本',
    'region-agents': '城市 代理 管理 授权 城市经理 区域经理 续约 解约',
    'region-overview': '区域 经营 总览 城市 代理 津贴 KPI',
    'emp-reports': '员工 报备 审核 认领',
    'emp-list': '员工 管理 列表 绑定 拓展 贡献',
    'emp-changes': '员工 变更 政策 解绑 转组 自动通过',
    'or-list': '订单 管理 归因 排序 佣金 返利 推客 团长 区域经理 详情',
    'or-recovery': '订单 找回 补单 回传 归因 重试 候选 点击 补拉',
    'wd-review': '提现 审核 打款 提现申请 分账 接收方',
    'fi-config': '分润 配置 返现 佣金 团长 管理奖 等级 封顶 版本 回滚',
    'pr-activities': 'CPS 活动 广场 活动 分类 上下架 展示 隐藏 编辑 新建 同步 清理',
    'pr-goods': '商品 库 分渠道 商品 券后价 隐藏券 价格 场景 筛选',
    'pr-platforms': '用户端 频道 平台 选项 拼多多 抖音 团购 电商 默认平台 平台白名单 隐藏券 淘宝 京东 美团',
    'ch-list': '渠道 配置 数据 测通 密钥 拼多多 美团 淘宝 京东 抖音 聚推客 聚合 直连',
    'ch-assign': '功能 渠道 分配 优先 渠道 切换',
    'ch-pool': '渠道池 比较 最优渠道 定时 比价 佣金 优选 直连 聚合 备选 主渠道 推荐渠道 周期',
    'ch-rotation': '渠道 轮换 切换 更换 变更记录 当前渠道 功能渠道 渠道收益 订单 GMV 佣金 主渠道 历史',
    'rk-tickets': '用户 工单 客服 申诉 返利 提现 账号',
    'sy-audit': '运行 安全 日志 审计 告警 登录 操作',
    'acc-partners': '区域 代理 账号 合作伙伴 管理端 入口',
    'acc-platform': '平台 账号 管理 管理员 运营 财务 客服 风控 审计 权限 RBAC',
    'acc-me': '修改 密码 账号 安全 当前 登录'
  };

  let navQuery = '';

  function applyAllowed() {
    if (window.AdminExt && typeof window.AdminExt.applyMenu === 'function') {
      try { window.AdminExt.applyMenu(); } catch (e) { /* 忽略权限菜单过滤异常 */ }
    }
  }

  function pageBadge(pageId) {
    try { return typeof noticeCount === 'function' ? noticeCount(pageId) : ''; } catch (e) { return ''; }
  }

  /** 侧边栏：按分组直出所有功能链接，无需逐级点击展开；支持菜单筛选 */
  window.renderSide = function renderSideV3() {
    applyAllowed();
    const nav = document.getElementById('sideNav');
    if (!nav) return;
    const prevScroll = nav.scrollTop || 0;
    const mods = (typeof MODULES !== 'undefined' && Array.isArray(MODULES)) ? MODULES : [];
    const q = String(navQuery || '').trim().toLowerCase();
    let html = '';
    mods.forEach(function (m) {
      const pages = (m.pages || []).filter(function (p) {
        if (!q) return true;
        const hay = [p[1], m.name, m.section, PAGE_KW[p[0]] || ''].join(' ').toLowerCase();
        return hay.indexOf(q) >= 0;
      });
      if (!pages.length) return;
      const hasActive = pages.some(function (p) { return p[0] === activePage; });
      html += '<div class="side-group' + (hasActive ? ' has-active' : '') + '">';
      html += '<div class="side-group-h"><span class="sg-ico">' + esc(m.icon || '·') + '</span><span class="sg-name">' + esc(m.name || '') + '</span><span class="sg-count">' + pages.length + '</span></div>';
      html += '<div class="side-links">';
      pages.forEach(function (p) {
        const active = p[0] === activePage;
        const nb = pageBadge(p[0]);
        html += '<button class="side-link' + (active ? ' active' : '') + '" onclick="go(\'' + p[0] + '\')" title="' + escAttr(p[1]) + '">'
          + '<span class="sl-ico">' + esc(PAGE_ICONS[p[0]] || '·') + '</span>'
          + '<span class="sl-txt">' + esc(p[1]) + '</span>'
          + (nb ? '<span class="nav-badge">' + esc(nb) + '</span>' : '')
          + '</button>';
      });
      html += '</div></div>';
    });
    nav.innerHTML = html || '<div class="side-empty">没有匹配的功能<br><button class="btn ghost sm" onclick="window.__clearSideSearch()">清除筛选</button></div>';
    nav.scrollTop = prevScroll;
    const act = nav.querySelector('.side-link.active');
    if (act && act.scrollIntoView) act.scrollIntoView({ block: 'nearest' });
  };

  window.__clearSideSearch = function () {
    const inp = document.getElementById('sideSearchInput');
    if (inp) inp.value = '';
    navQuery = '';
    if (typeof renderSide === 'function') renderSide();
  };

  /** 面包屑：首页 / 分组 / 当前页 */
  window.renderCrumb = function renderCrumbV3(meta) {
    const crumb = document.getElementById('crumb');
    if (!crumb) return;
    const m = (meta && meta.module) || { name: '总览' };
    const p = (meta && meta.page) || ['dash-home', '工作台'];
    if (p[0] === 'dash-home') {
      crumb.innerHTML = '<span class="cb" onclick="go(\'dash-home\')">首页</span><span class="crumb-sep">/</span><b>' + esc(p[1]) + '</b>';
      return;
    }
    crumb.innerHTML = '<span class="cb" onclick="go(\'dash-home\')">首页</span>'
      + '<span class="crumb-sep">/</span>'
      + '<span class="crumb-group">' + esc(m.name || '') + '</span>'
      + '<span class="crumb-sep">/</span>'
      + '<b>' + esc(p[1] || '') + '</b>';
  };

  /** 顶栏刷新：实时页走 AdminLive，地图/活动页走各自刷新入口，扩展页走 AdminExt */
  window.adminTopRefresh = function () {
    const btn = document.getElementById('topRefreshBtn');
    if (btn) { btn.disabled = true; btn.classList.add('spinning'); btn.textContent = '刷新中…'; }
    const done = function () {
      if (btn) { btn.disabled = false; btn.classList.remove('spinning'); btn.textContent = '↻ 刷新'; }
    };
    try {
      if (activePage === 'us-map' && typeof window.extMapRefresh === 'function') {
        window.extMapRefresh();
        setTimeout(done, 700);
        return;
      }
      if (activePage === 'pr-activities' && typeof window.extActRefresh === 'function') {
        window.extActRefresh();
        setTimeout(done, 700);
        return;
      }
      if (window.AdminLive && typeof window.AdminLive.refresh === 'function') {
        const r = window.AdminLive.refresh();
        if (r && typeof r.then === 'function') {
          r.then(done, done);
          setTimeout(done, 12000);
          return;
        }
        done();
        return;
      }
    } catch (e) { done(); return; }
    if (typeof renderPage === 'function') renderPage();
    done();
  };

  function bindSideSearch() {
    const inp = document.getElementById('sideSearchInput');
    if (!inp || inp._v3bound) return;
    inp._v3bound = true;
    inp.addEventListener('input', function () {
      navQuery = inp.value || '';
      if (typeof renderSide === 'function') renderSide();
    });
    inp.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        inp.value = '';
        navQuery = '';
        if (typeof renderSide === 'function') renderSide();
        inp.blur();
      }
    });
  }

  // 扩充全局搜索别名（SEARCH_INDEX 由 app-core 基于新 MODULES 生成）
  try {
    if (typeof SEARCH_INDEX !== 'undefined' && Array.isArray(SEARCH_INDEX)) {
      SEARCH_INDEX.forEach(function (x) {
        const extra = PAGE_KW[x.page] || '';
        if (extra && String(x.kw || '').indexOf(extra) < 0) x.kw = String(x.kw || '') + ' ' + extra;
        if (!x.sub) x.sub = (PAGE_KW[x.page] || '').split(' ').slice(0, 3).join(' · ');
      });
    }
  } catch (e) { /* 忽略搜索索引增强异常 */ }

  /* ===== 移动端抽屉菜单 ===== */
  function isMobileNav() {
    return !!(window.matchMedia && window.matchMedia('(max-width: 900px)').matches);
  }
  window.openAdminSide = function () {
    document.body.classList.add('side-open');
  };
  window.closeAdminSide = function () {
    document.body.classList.remove('side-open');
  };
  window.toggleAdminSide = function () {
    if (!isMobileNav()) return;
    document.body.classList.toggle('side-open');
  };
  document.addEventListener('click', function (e) {
    const el = e.target && e.target.closest ? e.target.closest('.side-link') : null;
    if (el) window.closeAdminSide();
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') window.closeAdminSide();
  });
  window.addEventListener('resize', function () {
    if (!isMobileNav()) window.closeAdminSide();
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      bindSideSearch();
      try { if (window.AdminExt && window.AdminExt.applyMenu) window.AdminExt.applyMenu(); } catch (e) {}
      try { if (typeof AAuth !== 'undefined' && AAuth && typeof renderSide === 'function') renderSide(); } catch (e) {}
    });
  } else {
    bindSideSearch();
  }
})();
