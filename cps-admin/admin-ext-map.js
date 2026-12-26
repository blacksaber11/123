/* 管理端 · 城市用户热力地图（市级聚合，支持实时刷新与颜色密度展示） */
(function () {
  'use strict';
  const Ext = window.AdminExt, V = window.Viz;
  const esc = s => String(s === null || s === undefined ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const escAttr = s => esc(s).replace(/'/g, '&#39;');
  const dt = ts => { if (!ts) return '—'; if (window.fmtTime) return fmtTime(ts); const d = new Date(Number(ts)); const p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`; };
  const hms = ts => { if (!ts) return '—'; const d = new Date(Number(ts)); const p = n => String(n).padStart(2, '0'); return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`; };

  const S = {
    data: null, loading: false, error: '', metric: 'count', selected: '',
    lastAt: 0, timer: null, countdown: 20, mapCache: null
  };
  const METRICS = {
    count: { label: '累计用户', field: 'count', unit: '人' },
    newToday: { label: '今日新增', field: 'newToday', unit: '人' },
    active7d: { label: '近7日活跃', field: 'active7d', unit: '人' }
  };
  const REFRESH_SEC = 20;
  const HEAT_STOPS = [[0, [232, 241, 255]], [0.15, [156, 203, 255]], [0.35, [255, 224, 131]], [0.55, [255, 179, 71]], [0.75, [255, 107, 53]], [0.9, [226, 61, 40]], [1, [142, 22, 11]]];

  function heatColor(t) {
    const v = Math.max(0, Math.min(1, Number(t) || 0));
    for (let i = 0; i < HEAT_STOPS.length - 1; i += 1) {
      const a = HEAT_STOPS[i], b = HEAT_STOPS[i + 1];
      if (v <= b[0] || i === HEAT_STOPS.length - 2) {
        const span = (b[0] - a[0]) || 1;
        const k = Math.max(0, Math.min(1, (v - a[0]) / span));
        const c = a[1].map((x, idx) => Math.round(x + (b[1][idx] - x) * k));
        return `rgb(${c[0]},${c[1]},${c[2]})`;
      }
    }
    return 'rgb(142,22,11)';
  }
  function metricOf(m) { return METRICS[m] || METRICS.count; }
  function fmtNum(n) { const v = Number(n) || 0; return v >= 10000 ? (v / 10000).toFixed(2) + ' 万' : String(v); }

  /* ===== 中国省级边界投影（缓存，只在首次渲染时计算） ===== */
  function buildGeoCache() {
    if (S.mapCache) return S.mapCache;
    const geo = window.CHINA_GEO;
    if (!geo || !Array.isArray(geo.features) || !geo.features.length) return null;
    const RAD = Math.PI / 180;
    const mercY = lat => Math.log(Math.tan(Math.PI / 4 + (Math.max(-85, Math.min(85, lat)) * RAD) / 2));
    const xOf = lon => lon * RAD;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    const ringsOf = (geometry) => {
      if (!geometry) return [];
      if (geometry.type === 'Polygon') return geometry.coordinates || [];
      if (geometry.type === 'MultiPolygon') return (geometry.coordinates || []).reduce((a, p) => a.concat(p || []), []);
      return [];
    };
    for (const f of geo.features) {
      for (const ring of ringsOf(f.geometry)) {
        for (const pt of ring) {
          const lon = Number(pt && pt[0]), lat = Number(pt && pt[1]);
          if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
          // 南海诸岛远海小点不参与投影范围计算，避免主图被压缩得过小
          if (lat < 17) continue;
          const x = xOf(lon), y = -mercY(lat);
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (!Number.isFinite(minX) || !Number.isFinite(maxX)) return null;
    const W = 920, H = 640, pad = 22;
    const spanX = (maxX - minX) || 1, spanY = (maxY - minY) || 1;
    const scale = Math.min((W - pad * 2) / spanX, (H - pad * 2) / spanY);
    const offX = (W - spanX * scale) / 2;
    const offY = (H - spanY * scale) / 2;
    const project = (lon, lat) => [
      offX + (xOf(Number(lon)) - minX) * scale,
      offY + (-mercY(Number(lat)) - minY) * scale
    ];
    const paths = [];
    for (const f of geo.features) {
      const name = (f.properties && f.properties.name) || '';
      let d = '';
      for (const ring of ringsOf(f.geometry)) {
        if (!ring || ring.length < 3) continue;
        let started = false;
        for (const pt of ring) {
          const lon = Number(pt && pt[0]), lat = Number(pt && pt[1]);
          if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
          const p = project(lon, lat);
          d += `${started ? 'L' : 'M'}${p[0].toFixed(1)},${p[1].toFixed(1)}`;
          started = true;
        }
        if (started) d += 'Z';
      }
      if (d) paths.push({ name, d });
    }
    S.mapCache = { W, H, paths, project };
    return S.mapCache;
  }

  /* ===== 地图 SVG ===== */
  function renderMapSvg(d, metric, opts = {}) {
    const cache = buildGeoCache();
    if (!cache) return '<div class="empty-mini">地图数据未加载，请检查 map-china.js</div>';
    const compact = !!opts.compact;
    const m = metricOf(metric);
    const cities = (d.cities || []).filter(c => c.located && Number.isFinite(Number(c.lat)) && Number.isFinite(Number(c.lng)) && (Number(c[m.field]) || 0) > 0);
    const maxVal = Math.max(1, cities.reduce((mx, c) => Math.max(mx, Number(c[m.field]) || 0), 0));
    const topByMetric = cities.slice().sort((a, b) => (Number(b[m.field]) || 0) - (Number(a[m.field]) || 0)).slice(0, compact ? 6 : 10);
    const labelSet = {};
    topByMetric.forEach(c => { labelSet[c.city] = true; });
    if (!compact && S.selected) labelSet[S.selected] = true;
    const draw = cities.slice().sort((a, b) => (Number(a[m.field]) || 0) - (Number(b[m.field]) || 0));
    const circles = draw.map(c => {
      const val = Number(c[m.field]) || 0;
      const ratio = val / maxVal;
      const size = Math.pow(ratio, 0.45);
      const r = 2.6 + size * 15;
      const color = heatColor(Math.pow(ratio, 0.55));
      const p = cache.project(Number(c.lng), Number(c.lat));
      const x = p[0].toFixed(1), y = p[1].toFixed(1);
      const sel = !compact && S.selected === c.city;
      const label = labelSet[c.city]
        ? `<text x="${(p[0] + r + 4).toFixed(1)}" y="${(p[1] + 3.5).toFixed(1)}" class="um-city-label">${esc(String(c.city).replace(/市$/, ''))} ${fmtNum(val)}</text>`
        : '';
      return `<g class="um-city ${sel ? 'sel' : ''}" data-city="${escAttr(c.city)}" data-val="${val}" data-count="${Number(c.count) || 0}" data-new="${Number(c.newToday) || 0}" data-active="${Number(c.active7d) || 0}" data-province="${escAttr(c.province || '')}">
        <circle cx="${x}" cy="${y}" r="${(r * 2.15).toFixed(1)}" fill="${color}" opacity="0.10"></circle>
        <circle cx="${x}" cy="${y}" r="${(r * 1.38).toFixed(1)}" fill="${color}" opacity="0.22"></circle>
        <circle cx="${x}" cy="${y}" r="${r.toFixed(1)}" fill="${color}" opacity="0.78" stroke="${sel ? '#172033' : '#fff'}" stroke-width="${sel ? 2 : 1.2}"></circle>
        ${sel ? `<circle cx="${x}" cy="${y}" r="${(r + 4).toFixed(1)}" fill="none" stroke="#172033" stroke-width="1.4" stroke-dasharray="3 3"></circle>` : ''}
        ${label}
      </g>`;
    }).join('');
    const provPaths = cache.paths.map(p => `<path d="${p.d}" class="um-prov" data-province="${escAttr(p.name)}"><title>${esc(p.name)}</title></path>`).join('');
    return `<svg class="um-map-svg" viewBox="0 0 ${cache.W} ${cache.H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="全国城市用户热力地图">
      <rect x="0" y="0" width="${cache.W}" height="${cache.H}" fill="none"></rect>
      <g class="um-provinces">${provPaths}</g>
      <g class="um-heat">${circles}</g>
    </svg>`;
  }

  /* ===== 数据加载与自动刷新 ===== */
  function ensureData(force) {
    if (S.loading) return;
    if (!force && S.data) return;
    S.loading = true;
    S.error = '';
    if (window.AdminAPI && typeof AdminAPI.userCityMap === 'function') {
      AdminAPI.userCityMap().then(v => {
        S.loading = false;
        S.data = v || { cities: [], provinces: [] };
        S.lastAt = Date.now();
        S.countdown = REFRESH_SEC;
        if (!S.selected || !(S.data.cities || []).some(c => c.city === S.selected)) {
          const first = (S.data.cities || []).find(c => c.located) || (S.data.cities || [])[0];
          S.selected = first ? first.city : '';
        }
        if (typeof activePage !== 'undefined' && activePage === 'us-map' && typeof renderPage === 'function') renderPage();
      }).catch(e => {
        S.loading = false;
        S.error = (e && e.message) || '加载失败，请稍后重试';
        if (typeof activePage !== 'undefined' && activePage === 'us-map' && typeof renderPage === 'function') renderPage();
      });
    } else {
      S.loading = false;
      S.error = '管理端接口未就绪';
    }
  }
  function startTimer() {
    if (S.timer) return;
    S.timer = setInterval(() => {
      if (typeof activePage === 'undefined' || activePage !== 'us-map') {
        clearInterval(S.timer); S.timer = null; return;
      }
      S.countdown = Math.max(0, S.countdown - 1);
      if (S.countdown <= 0) { S.countdown = REFRESH_SEC; ensureData(true); }
      updateHint();
    }, 1000);
  }
  function updateHint() {
    const el = document.getElementById('umRefreshHint');
    if (el) {
      el.innerHTML = `${S.loading ? '正在刷新实时数据…' : '实时自动刷新'} · 更新于 ${hms(S.lastAt)} · ${S.countdown}s 后自动刷新`;
    }
  }
  function bindMapEvents() {
    const canvas = document.getElementById('usMapCanvas');
    const tip = document.getElementById('umMapTip');
    if (!canvas) return;
    const svg = canvas.querySelector('svg');
    if (!svg) return;
    let activeG = null;
    const hide = () => { if (tip) tip.style.display = 'none'; if (activeG) { activeG.classList.remove('hover'); activeG = null; } };
    svg.addEventListener('mousemove', (ev) => {
      const g = ev.target && ev.target.closest ? ev.target.closest('g.um-city') : null;
      if (!g) { hide(); return; }
      if (activeG !== g) { if (activeG) activeG.classList.remove('hover'); activeG = g; g.classList.add('hover'); }
      if (!tip) return;
      const city = g.getAttribute('data-city') || '';
      const prov = g.getAttribute('data-province') || '';
      const count = g.getAttribute('data-count') || '0';
      const newT = g.getAttribute('data-new') || '0';
      const act = g.getAttribute('data-active') || '0';
      tip.innerHTML = `<div class="um-tip-t">${esc(city)}${prov ? ` <span>· ${esc(prov)}</span>` : ''}</div>
        <div class="um-tip-r"><span>累计用户</span><b>${esc(count)} 人</b></div>
        <div class="um-tip-r"><span>今日新增</span><b>${esc(newT)} 人</b></div>
        <div class="um-tip-r"><span>近7日活跃</span><b>${esc(act)} 人</b></div>
        <div class="um-tip-tip">点击查看该城市明细</div>`;
      tip.style.display = 'block';
      const wrap = canvas.parentElement;
      const rect = wrap.getBoundingClientRect();
      const x = Math.min(rect.width - 170, Math.max(6, ev.clientX - rect.left + 14));
      const y = Math.min(rect.height - 110, Math.max(6, ev.clientY - rect.top + 12));
      tip.style.left = x + 'px';
      tip.style.top = y + 'px';
    });
    svg.addEventListener('mouseleave', hide);
    svg.addEventListener('click', (ev) => {
      const g = ev.target && ev.target.closest ? ev.target.closest('g.um-city') : null;
      if (!g) return;
      const city = g.getAttribute('data-city') || '';
      if (city) window.extMapSelectCity(city);
    });
  }

  /* ===== 页面渲染 ===== */
  function renderUserMap() {
    if (!S.data && !S.loading && !S.error) {
      ensureData(false);
      setTimeout(startTimer, 0);
    }
    const head = H.head('城市用户热力地图', '按用户定位城市聚合，颜色越深 / 光晕越大代表用户密度越高 · 支持市级精确定位与实时刷新', [
      `<button class="btn" onclick="extMapRefresh()">刷新数据</button>`,
      `<button class="btn ghost" onclick="go('us-list','m05')">返回用户与推客</button>`
    ]);
    if (S.error && !S.data) {
      return head + H.card('', `<div class="notice blue">加载失败：${esc(S.error)} <button class="btn sm" style="margin-left:8px" onclick="extMapRefresh()">重试</button></div>`);
    }
    if (!S.data) {
      return head + `<div class="dash-kpis">${Array.from({ length: 4 }).map(() => `<div class="dkpi"><div class="dkpi-top"><span class="dkpi-ico">图</span><span>加载中</span></div><div class="dkpi-val">—</div><div class="dkpi-foot">正在读取城市用户数据…</div></div>`).join('')}</div>` + H.card('', '<div class="notice blue">正在从服务端实时汇总各城市用户数量与活跃数据…</div>');
    }
    startTimer();
    const d = S.data;
    const m = metricOf(S.metric);
    const cities = d.cities || [];
    const provinces = d.provinces || [];
    const located = cities.filter(c => c.located);
    const sortedCities = located.slice().sort((a, b) => (Number(b[m.field]) || 0) - (Number(a[m.field]) || 0));
    const selected = cities.find(c => c.city === S.selected) || sortedCities[0] || cities[0] || null;
    const maxMetric = Math.max(1, sortedCities.reduce((mx, c) => Math.max(mx, Number(c[m.field]) || 0), 0));
    const top10 = sortedCities.slice(0, 10);
    const topRows = top10.map((c, i) => {
      const val = Number(c[m.field]) || 0;
      const pct = Math.max(2, Math.round((val / maxMetric) * 100));
      const color = heatColor(Math.pow(val / maxMetric, 0.55));
      return `<button class="um-top-row ${selected && selected.city === c.city ? 'sel' : ''}" onclick="extMapSelectCity(decodeURIComponent('${encodeURIComponent(c.city)}'))">
        <span class="um-rank ${i < 3 ? 'top' : ''}">${i + 1}</span>
        <span class="um-top-main"><span class="um-top-name">${esc(c.city)}<small>${esc(c.province || '')}</small></span><span class="um-top-track"><i style="width:${pct}%;background:${color}"></i></span></span>
        <span class="um-top-val">${fmtNum(val)}<small>${m.unit}</small></span>
      </button>`;
    }).join('');

    const kpis = `<div class="um-kpis">
      <div class="dkpi tone-blue"><div class="dkpi-top"><span class="dkpi-ico">城</span><span>覆盖城市</span></div><div class="dkpi-val">${Number(d.cityCount) || located.length}<small>个</small></div><div class="dkpi-foot">有定位用户的城市数（市级）</div></div>
      <div class="dkpi tone-green"><div class="dkpi-top"><span class="dkpi-ico">位</span><span>已定位用户</span></div><div class="dkpi-val">${fmtNum(d.locatedUsers)}<small>人</small></div><div class="dkpi-foot">占总用户 ${d.totalUsers ? ((Number(d.locatedUsers) / Number(d.totalUsers)) * 100).toFixed(1) : '0.0'}%</div></div>
      <div class="dkpi tone-red"><div class="dkpi-top"><span class="dkpi-ico">户</span><span>用户总数</span></div><div class="dkpi-val">${fmtNum(d.totalUsers)}<small>人</small></div><div class="dkpi-foot">全部注册用户</div></div>
      <div class="dkpi tone-amber"><div class="dkpi-top"><span class="dkpi-ico">新</span><span>今日新增</span></div><div class="dkpi-val">${fmtNum(d.todayNewUsers)}<small>人</small></div><div class="dkpi-foot">今日 00:00 至现在</div></div>
      <div class="dkpi tone-purple"><div class="dkpi-top"><span class="dkpi-ico">活</span><span>近7日活跃</span></div><div class="dkpi-val">${fmtNum(d.active7dUsers)}<small>人</small></div><div class="dkpi-foot">按最近登录 / 定位 / 活跃时间</div></div>
      <div class="dkpi tone-slate"><div class="dkpi-top"><span class="dkpi-ico">未</span><span>未定位用户</span></div><div class="dkpi-val">${fmtNum(d.unlocatedUsers)}<small>人</small></div><div class="dkpi-foot">暂无城市定位记录</div></div>
    </div>`;

    const toolbar = `<div class="um-toolbar">
      <div class="seg um-metric-seg">${Object.keys(METRICS).map(k => `<button class="${S.metric === k ? 'active' : ''}" onclick="extMapMetric('${k}')">${METRICS[k].label}</button>`).join('')}</div>
      <span class="um-live"><i class="um-live-dot"></i><span id="umRefreshHint">实时自动刷新 · 更新于 ${hms(S.lastAt)} · ${S.countdown}s 后自动刷新</span></span>
      <span class="spacer"></span>
      <button class="btn sm" onclick="extMapRefresh()">立即刷新</button>
    </div>`;

    const selectedHtml = selected ? `
      <div class="um-sel-head"><div><div class="um-sel-name">${esc(selected.city)}</div><div class="um-sel-sub">${esc(selected.province || '未知省份')}${selected.lat != null && selected.lng != null ? ` · ${Number(selected.lat).toFixed(2)}, ${Number(selected.lng).toFixed(2)}` : ''}</div></div><span class="badge info">市级</span></div>
      <div class="um-sel-metrics">
        <div><span>累计用户</span><b>${fmtNum(selected.count)}</b><em>人</em></div>
        <div><span>今日新增</span><b>${fmtNum(selected.newToday)}</b><em>人</em></div>
        <div><span>近7日活跃</span><b>${fmtNum(selected.active7d)}</b><em>人</em></div>
      </div>
      <div class="um-sel-foot">点击左侧地图上的城市光点可切换查看该城市数据</div>`
      : '<div class="empty-mini">暂无城市用户定位数据</div>';

    const svgHtml = renderMapSvg(d, S.metric);
    const legend = `<div class="um-legend"><span>密度低</span><div class="um-legend-bar"></div><span>密度高</span><span class="um-legend-max">当前最大值 ${fmtNum(maxMetric)} 人</span></div>`;

    const mapSection = `<div class="um-layout">
      <section class="card um-map-card">
        <div class="chart-head"><div><h3>全国城市用户分布热力图</h3><div class="sub">当前指标：${esc(m.label)} · 颜色越深 / 光晕越大表示人数越密集 · 点击城市光点查看明细</div></div></div>
        <div class="um-map-wrap" id="usMapWrap">
          <div id="usMapCanvas" class="um-map-canvas">${svgHtml}</div>
          <div class="um-tip" id="umMapTip"></div>
          ${legend}
        </div>
      </section>
      <aside class="card um-side">
        <div class="chart-head"><div><h3>城市明细</h3><div class="sub">选中城市 · 实时统计</div></div></div>
        <div class="um-sel">${selectedHtml}</div>
        <div class="um-top-title">${esc(m.label)} TOP 10</div>
        <div class="um-top-list">${topRows || '<div class="empty-mini">暂无数据</div>'}</div>
      </aside>
    </div>`;

    const provRows = provinces.slice(0, 20).map((p, i) => H.tr([
      `<span class="rk ${i < 3 ? 'top' : ''}" style="display:inline-grid;width:20px;height:20px;border-radius:6px;background:${i < 3 ? '#fff1ec' : '#f1f4f9'};color:${i < 3 ? '#d6452a' : '#64748b'};font-size:10px;place-items:center;font-weight:700">${i + 1}</span>`,
      `<span class="strong">${esc(p.province)}</span>`,
      String(p.cityCount || 0),
      `<span class="strong">${fmtNum(p.count)}</span>`,
      fmtNum(p.newToday),
      fmtNum(p.active7d)
    ]));
    const cityRows = cities.slice(0, 50).map((c, i) => H.tr([
      String(i + 1),
      `<span class="strong">${esc(c.city)}</span>${c.located ? '' : ' <span class="badge warn">未匹配坐标</span>'}`,
      esc(c.province || '—'),
      `<span class="strong">${fmtNum(c.count)}</span>`,
      fmtNum(c.newToday),
      fmtNum(c.active7d),
      c.located ? `<button class="btn sm" onclick="extMapSelectCity(decodeURIComponent('${encodeURIComponent(c.city)}'))">地图定位</button>` : '<span class="muted small">—</span>'
    ]));

    const html = head +
      H.notice('地图按用户定位城市字段（市级）实时聚合：累计用户 / 今日新增 / 近7日活跃；定位来自小程序上报的城市（IP 定位、手动选城或精确定位）。每 ' + REFRESH_SEC + ' 秒自动刷新，也可点击「立即刷新」。', 'blue') +
      kpis + toolbar + mapSection +
      `<div class="dash-grid-2">
        <section class="card"><div class="card-h"><h3>省份用户分布 TOP 20</h3><span class="sub">按累计用户数排序</span></div>
          ${H.table(['排名', '省份', '覆盖城市数', '累计用户', '今日新增', '近7日活跃'], provRows.length ? provRows : ['<tr><td colspan="6" style="text-align:center;color:#8a96aa">暂无数据</td></tr>'])}
        </section>
        <section class="card"><div class="card-h"><h3>城市用户明细 TOP 50</h3><span class="sub">共 ${cities.length} 个城市有用户</span></div>
          ${H.table(['排名', '城市', '省份', '累计用户', '今日新增', '近7日活跃', '操作'], cityRows.length ? cityRows : ['<tr><td colspan="7" style="text-align:center;color:#8a96aa">暂无数据</td></tr>'])}
        </section>
      </div>`;

    setTimeout(() => { bindMapEvents(); updateHint(); }, 0);
    return html;
  }

  RENDER['us-map'] = renderUserMap;
  // 供工作台直接嵌入城市热力地图
  window.AdminCityHeat = {
    renderSvg: (d, metric, opts) => renderMapSvg(d, metric, opts || {}),
    data: () => S.data,
    ensureData
  };

  window.extMapMetric = function (metric) {
    if (!METRICS[metric]) return;
    S.metric = metric;
    if (typeof renderPage === 'function') renderPage();
  };
  window.extMapSelectCity = function (city) {
    S.selected = String(city || '');
    if (typeof renderPage === 'function') renderPage();
  };
  window.extMapRefresh = function () {
    S.countdown = REFRESH_SEC;
    if (S.loading) return;
    S.loading = false;
    ensureData(true);
    if (typeof renderPage === 'function') renderPage();
  };
})();
