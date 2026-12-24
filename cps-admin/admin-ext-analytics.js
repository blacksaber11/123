/* 管理端 · 数据分析可视化（经营数据看板 + 实时佣金看板） */
(function () {
  'use strict';
  const Ext = window.AdminExt, V = window.Viz;
  const esc = s => String(s === null || s === undefined ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const money = n => '¥' + (Number(n) || 0).toFixed(2);
  const yn = n => '¥' + (Number(n) || 0).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const dt = ts => (window.fmtTime ? fmtTime(ts) : (ts ? new Date(Number(ts)).toLocaleString() : '—'));
  const RA = { days: 7, loading: false };

  function loading(title) { return H.head(title, '正在读取数据…') + `<div class="dash-kpis">${Array.from({ length: 4 }).map(() => '<div class="dkpi"><div class="dkpi-top"><span class="dkpi-ico">·</span><span>加载中</span></div><div class="dkpi-val">—</div><div class="dkpi-foot">请稍候…</div></div>').join('')}</div>`; }
  function dkpi(label, value, unit, sub, icon, tone, spark, color) {
    return `<div class="dkpi tone-${tone}"><div class="dkpi-top"><span class="dkpi-ico">${esc(icon)}</span><span>${esc(label)}</span></div><div class="dkpi-val">${esc(value)}${unit ? `<small>${esc(unit)}</small>` : ''}</div><div class="dkpi-foot">${esc(sub || '')}</div>${spark && spark.length > 1 ? `<div class="dkpi-spark">${V.sparkline(spark, { color })}</div>` : ''}</div>`;
  }

  window.goAnalyticsDays = function (days) {
    const n = Number(days) || 7;
    if (RA.loading) return;
    RA.loading = true;
    AdminAPI.reportsOverview(n).then(v => {
      if (window.AdminLive) AdminLive.data.reportOverview = v;
      RA.days = n; RA.loading = false;
      renderPage();
    }).catch(e => { RA.loading = false; toast('加载失败：' + ((e && e.message) || e)); });
  };

  /* ===== 经营数据看板 ===== */
  RENDER['rp-overview'] = () => {
    const L = window.AdminLive;
    if (!L || !L.data.loaded) {
      if (L && !L.loading) setTimeout(() => L.hydrate().then(() => { if (activePage === 'rp-overview') renderPage(); }), 0);
      return loading('经营数据看板');
    }
    const ov = L.data.reportOverview || { days: 7, series: [] };
    const series = ov.series || [];
    const channels = L.data.reportChannels || [];
    const promoters = L.data.reportPromoters || [];
    const sumOrders = series.reduce((s, x) => s + (Number(x.orders) || 0), 0);
    const sumGmv = series.reduce((s, x) => s + (Number(x.gmvYuan) || 0), 0);
    const sumNet = series.reduce((s, x) => s + (Number(x.netCYuan) || 0), 0);
    const sumCredited = series.reduce((s, x) => s + (Number(x.creditedOrders) || 0), 0);
    const totalChain = channels.reduce((s, c) => s + (Number(c.chainCents) || 0), 0) / 100;
    const totalRetention = channels.reduce((s, c) => s + (Number(c.platformRetentionCents) || 0), 0) / 100;
    const promoterBeans = promoters.reduce((s, p) => s + (Number(p.buyerBeans) || 0) + (Number(p.shareBeans) || 0) + (Number(p.leaderBeans) || 0), 0);
    const labels = series.map(x => String(x.date || '').slice(5));
    const gmvVals = series.map(x => Number(x.gmvYuan) || 0);
    const netVals = series.map(x => Number(x.netCYuan) || 0);
    const orderVals = series.map(x => Number(x.orders) || 0);
    const chItems = channels.map((c, i) => ({ label: c.name || c.key || '未命名', value: Number(c.gmvYuan || (c.gmvCents || 0) / 100) || 0, color: V.palette[i % V.palette.length] })).filter(x => x.value > 0).sort((a, b) => b.value - a.value);
    const topCh = chItems.slice(0, 5);
    const rest = chItems.slice(5).reduce((s, x) => s + x.value, 0);
    if (rest > 0) topCh.push({ label: '其他渠道', value: rest, color: '#8b97ab' });
    const chTotal = chItems.reduce((s, x) => s + x.value, 0);
    const rank = promoters.slice(0, 8).map((p, i) => {
      const total = (Number(p.buyerBeans) || 0) + (Number(p.shareBeans) || 0) + (Number(p.leaderBeans) || 0);
      return { label: `${p.nickname || p.userId} · Lv${p.level || 1}${p.isLeader ? ' 团长' : ''}`, value: total, display: `${total} 豆`, color: V.palette[i % V.palette.length] };
    });
    const channelTable = channels.map(c => H.tr([
      `<span class="strong">${esc(c.name || c.key)}</span><div class="small muted">${esc(c.key)}</div>`,
      `${c.orders || 0} / ${c.validOrders || 0}`,
      yn(c.gmvYuan || (c.gmvCents || 0) / 100),
      `<span class="strong">${yn(c.netCYuan || (c.netCCents || 0) / 100)}</span>`,
      yn(c.chainYuan || (c.chainCents || 0) / 100),
      yn(c.platformRetentionYuan || (c.platformRetentionCents || 0) / 100),
      `<span class="badge ${(c.refunded || 0) > 0 ? 'warn' : 'off'}">${c.refunded || 0}</span>`
    ]));
    const promoterTable = promoters.slice(0, 20).map(p => {
      const total = (Number(p.buyerBeans) || 0) + (Number(p.shareBeans) || 0) + (Number(p.leaderBeans) || 0);
      return H.tr([
        `<div class="cell-user">${V.avatar(p.nickname || p.userId, { size: 28 })}<div class="cu-main"><div class="cu-name">${esc(p.nickname || p.userId)}</div><div class="cu-sub">${esc(p.userId)}</div></div></div>`,
        `Lv${p.level || 1}${p.isLeader ? ' ' + H.badge('团长', 'warn') : ''}`,
        `${p.selfOrders || 0} / ${p.shareOrders || 0}`,
        String(p.buyerBeans || 0), String(p.shareBeans || 0), String(p.leaderBeans || 0),
        `<span class="strong">${total} 豆</span>`
      ]);
    });
    return H.head('经营数据看板', `近 ${ov.days || 7} 天经营趋势 · 渠道结构与利润 · 推客收益排行`, [
      `<div class="seg">${[7, 14, 30].map(dv => `<button class="${Number(ov.days || 7) === dv ? 'active' : ''}" onclick="goAnalyticsDays(${dv})">近${dv}天</button>`).join('')}</div>`,
      `<button class="btn" onclick="AdminLive.refresh()">刷新</button>`
    ]) +
      `<div class="dash-kpis">
        ${dkpi('订单数', sumOrders, '单', `已结算 ${sumCredited} 单`, '单', 'blue', orderVals, '#3b7bff')}
        ${dkpi('有效 GMV', V.moneyShort(sumGmv), '', '已剔除退款 / 冲正', '¥', 'red', gmvVals, '#e6492d')}
        ${dkpi('净佣金 C', V.moneyShort(sumNet), '', '渠道净佣金 · 分润基数', 'C', 'green', netVals, '#12a06a')}
        ${dkpi('分润链 / 平台留存', `${V.moneyShort(totalChain)}`, '', `平台留存 ${V.moneyShort(totalRetention)}`, '留', 'amber', null, '#f2a33a')}
      </div>` +
      `<div class="dash-grid-2">
        <section class="card"><div class="chart-head"><div><h3>GMV 与净佣金趋势</h3><div class="sub">按日汇总 · 单位：元</div></div></div>
          <div class="chart-body"><div class="chart-legend"><span><i style="background:#e6492d"></i>有效 GMV</span><span><i style="background:#3b7bff"></i>净佣金 C</span></div>${series.length ? V.area({ labels, height: 230, format: V.moneyShort, tipFormat: money, series: [{ name: '有效 GMV', color: '#e6492d', values: gmvVals }, { name: '净佣金 C', color: '#3b7bff', values: netVals }] }) : '<div class="empty-mini">暂无趋势数据</div>'}</div>
        </section>
        <section class="card"><div class="chart-head"><div><h3>每日订单量</h3><div class="sub">按日订单数</div></div></div>
          <div class="chart-body">${series.length ? V.bars({ labels, values: orderVals, color: '#3b7bff', height: 230, format: v => String(Math.round(v)) + ' 单' }) : '<div class="empty-mini">暂无订单数据</div>'}</div>
        </section>
      </div>` +
      `<div class="dash-grid-3">
        <section class="card"><div class="chart-head"><div><h3>渠道 GMV 构成</h3><div class="sub">Top 渠道占比</div></div></div>
          <div class="chart-body">${chTotal > 0 ? `<div class="chart-flex">${V.donut({ items: topCh, centerValue: V.moneyShort(chTotal), centerLabel: '渠道 GMV', size: 154, thickness: 17 })}<div class="viz-legend-list">${topCh.map(x => `<span class="vl-item"><i style="background:${x.color}"></i><em>${esc(x.label)}</em><b>${(x.value / chTotal * 100).toFixed(0)}%</b></span>`).join('')}</div></div>` : '<div class="empty-mini">暂无渠道数据</div>'}</div>
        </section>
        <section class="card"><div class="chart-head"><div><h3>平台留存贡献</h3><div class="sub">按渠道平台留存</div></div></div>
          <div class="chart-body">${channels.length ? V.hbars(channels.slice(0, 6).map((c, i) => ({ label: c.name || c.key, value: Number(c.platformRetentionCents || 0) / 100, display: yn((c.platformRetentionCents || 0) / 100), color: V.palette[i % V.palette.length] }))) : '<div class="empty-mini">暂无渠道收益数据</div>'}</div>
        </section>
        <section class="card"><div class="chart-head"><div><h3>推客收益 TOP 8</h3><div class="sub">累计金豆 ${promoterBeans} 豆</div></div></div>
          <div class="chart-body">${rank.length ? V.hbars(rank) : '<div class="empty-mini">暂无推客收益</div>'}</div>
        </section>
      </div>` +
      H.card('渠道数据明细', H.table(['渠道', '订单 / 有效', 'GMV', '净佣金 C', '分润链', '平台留存', '退款'], channelTable), { plain: true, sub: channels.length ? `共 ${channels.length} 个有订单渠道` : '暂无已结算渠道数据' }) +
      H.card('推客收益排行', H.table(['推客', '等级 / 身份', '自购单 / 分享单', '自购金豆', '分享金豆', '团长奖励', '合计'], promoterTable), { plain: true, sub: promoters.length ? `共 ${promoters.length} 位有收益推客` : '暂无推客收益数据' }) +
      `<details class="tech-note"><summary>数据口径与接口说明</summary><div class="tech-body">数据来源：GET /api/admin/reports/overview、/reports/channels、/reports/promoters；金额均为平台口径，净佣金 C 为分润基数，已剔除退款 / 冲正。</div></details>`;
  };

  /* ===== 实时佣金看板 ===== */
  const RT = window.adminRealtime = window.adminRealtime || { days: 7, data: null, loading: false, error: '', timer: null, lastFetch: 0 };
  RT.load = function () {
    if (RT.loading) return;
    RT.loading = true;
    AdminAPI.reportsRealtimeCommission(RT.days).then(d => {
      RT.data = d; RT.error = ''; RT.loading = false; RT.lastFetch = Date.now();
      if (typeof activePage !== 'undefined' && activePage === 'rp-realtime') renderPage();
    }).catch(e => {
      RT.error = (e && e.message) || '加载失败'; RT.loading = false;
      if (typeof activePage !== 'undefined' && activePage === 'rp-realtime') renderPage();
    });
  };
  RT.setDays = function (d) { if (RT.days === d) return; RT.days = d; RT.data = null; RT.load(); };
  window.adminRealtimeRefresh = function () { RT.load(); toast && toast('正在刷新实时佣金'); };
  RENDER['rp-realtime'] = () => {
    if (!RT.timer) {
      RT.timer = setInterval(() => {
        if (typeof activePage !== 'undefined' && activePage === 'rp-realtime' && !document.hidden && !RT.loading) RT.load();
      }, 10000);
    }
    if (!RT.data) {
      if (!RT.loading) setTimeout(() => RT.load(), 0);
      return loading('实时佣金看板');
    }
    const d = RT.data, t = d.totals || {}, rows = d.rows || [];
    const pct = bps => ((Number(bps) || 0) / 100).toFixed(1) + '%';
    const platLabel = r => (r.source === 'jutuike' && (!r.platform || ['合作平台', '未知', '未标注平台'].includes(r.platform))) ? '聚推客聚合' : r.platform;
    const periodBtns = [[1, '今日'], [7, '近 7 天'], [30, '近 30 天'], [0, '全部']].map(([v, label]) => `<button class="${Number(RT.days) === v ? 'active' : ''}" onclick="window.adminRealtime.setDays(${v})">${label}</button>`).join('');
    const gross = Number(t.cGrossYuan) || 0, fee = Number(t.feeYuan) || 0, netC = Number(t.netCYuan) || 0, rebate = Number(t.rebateYuan) || 0, remain = Number(t.remainYuan) || 0;
    const netShare = netC > 0 ? Math.max(0, Math.min(100, remain / netC * 100)) : 0;
    const rowCards = rows.map((r, i) => {
      const total = Math.max(1, rows.reduce((s, x) => s + Math.abs(Number(x.netCYuan) || 0), 0));
      const share = Math.abs(Number(r.netCYuan) || 0) / total * 100;
      return `<tr>
        <td><div class="cell-user">${V.avatar(platLabel(r) || '平', { size: 28 })}<div class="cu-main"><div class="cu-name">${esc(platLabel(r))}</div><div class="cu-sub">${esc(r.sourceLabel || '')} · ${esc(r.channelName || r.channelKey || '')}</div></div></div></td>
        <td>有效 ${r.validOrders || 0}${r.pendingOrders ? `<div class="small muted">在途 ${r.pendingOrders}</div>` : ''}${r.refundedOrders ? `<div class="small muted">退款 ${r.refundedOrders}</div>` : ''}</td>
        <td>${yn(r.gmvYuan || 0)}</td>
        <td>${yn(r.cGrossYuan || 0)}</td>
        <td>${yn(r.feeYuan || 0)}</td>
        <td><span class="strong">${yn(r.netCYuan || 0)}</span><div class="progress" style="margin-top:5px;width:88px"><i style="width:${share.toFixed(1)}%;background:${V.palette[i % V.palette.length]}"></i></div></td>
        <td>${yn(r.rebateYuan || 0)}${r.estimatedRebateCents ? `<div class="small muted">含预估 ${yn(r.estimatedRebateCents / 100)}</div>` : ''}</td>
        <td><span class="strong" style="color:${r.remainCents < 0 ? '#c0392b' : '#12a06a'}">${yn(r.remainYuan || 0)}</span></td>
        <td>${pct(r.remainRateBps)}</td>
      </tr>`;
    });
    const donutItems = rows.map((r, i) => ({ label: platLabel(r) || '未标注平台', value: Math.max(0, Number(r.gmvYuan) || 0), color: V.palette[i % V.palette.length] })).filter(x => x.value > 0).sort((a, b) => b.value - a.value);
    const donutTotal = donutItems.reduce((s, x) => s + x.value, 0);
    return H.head('实时佣金看板', `直连平台 + 聚推客按订单实时聚合 · 更新于 ${dt(d.generatedAt)} · 每 10 秒自动刷新`, [
      `<span class="small muted">${RT.loading ? '刷新中…' : ''}</span>`,
      `<button class="btn" onclick="window.adminRealtimeRefresh()">立即刷新</button>`
    ]) +
      `<div class="filter-bar" style="border:1px solid var(--line);border-radius:12px;margin-bottom:16px;padding:8px 12px"><span class="small muted">统计周期</span><div class="seg">${periodBtns}</div><span class="spacer"></span><span class="small muted">口径：毛佣金 − 渠道费 = 净佣金 C；净佣金 C − 返利成本 = 平台留存</span></div>` +
      (RT.error ? `<div class="notice red">实时数据加载失败：${esc(RT.error)}</div>` : '') +
      `<div class="dash-kpis">
        ${dkpi('毛利合计', V.moneyShort(gross), '', `有效订单 ${t.validOrders || 0} 笔 · GMV ${V.moneyShort(t.gmvYuan || 0)}`, '¥', 'slate', null)}
        ${dkpi('渠道费成本', V.moneyShort(fee), '', '上游扣点 / 渠道服务费', '费', 'amber', null)}
        ${dkpi('返利成本', V.moneyShort(rebate), '', t.estimatedRebateCents ? `含在途预估 ${V.moneyShort(t.estimatedRebateCents / 100)}` : '已确认分润快照', '返', 'blue', null)}
        ${dkpi('扣除成本后留存', V.moneyShort(remain), '', `净佣金 C ${V.moneyShort(netC)} · 留存率 ${pct(t.remainRateBps)}`, '留', 'green', null)}
      </div>` +
      `<div class="dash-grid-3">
        <section class="card"><div class="chart-head"><div><h3>毛佣金构成</h3><div class="sub">渠道费 + 净佣金 C</div></div></div>
          <div class="card-b">${V.stack([{ label: '渠道费成本', value: fee, display: V.moneyShort(fee), color: '#f2a33a' }, { label: '净佣金 C', value: netC, display: V.moneyShort(netC), color: '#3b7bff' }])}<div class="small muted" style="margin-top:10px">毛利合计 <b>${yn(gross)}</b></div></div>
        </section>
        <section class="card"><div class="chart-head"><div><h3>净佣金分配</h3><div class="sub">返利成本 + 平台留存</div></div></div>
          <div class="card-b">${V.stack([{ label: '返利成本', value: rebate, display: V.moneyShort(rebate), color: '#e6492d' }, { label: '平台留存', value: Math.max(0, remain), display: V.moneyShort(remain), color: '#12a06a' }])}<div class="small muted" style="margin-top:10px">净佣金 C <b>${yn(netC)}</b> · 留存率 <b>${pct(t.remainRateBps)}</b></div></div>
        </section>
        <section class="card"><div class="chart-head"><div><h3>留存健康度</h3><div class="sub">扣除成本后留存 / 净佣金 C</div></div></div>
          <div class="card-b" style="display:flex;align-items:center;gap:16px">${V.ring(netShare, { size: 92, stroke: 9 })}<div><div style="font-size:13px;font-weight:650">${netShare >= 30 ? '留存健康' : netShare >= 15 ? '留存偏低' : '需关注'}</div><div class="small muted" style="margin-top:4px;line-height:1.7">净佣金 C：${V.moneyShort(netC)}<br>返利成本：${V.moneyShort(rebate)}<br>平台留存：${V.moneyShort(remain)}</div></div></div>
        </section>
      </div>` +
      `<div class="dash-grid-2">
        <section class="card"><div class="chart-head"><div><h3>各平台实时佣金与留存</h3><div class="sub">聚合 ${rows.length} 个「来源 + 平台」分组</div></div></div>
          <div class="card-b" style="padding:0">${rows.length ? H.table(['来源 / 平台', '订单', 'GMV', '毛佣金', '渠道费', '净佣金 C', '返利成本', '留存', '留存率'], rowCards) : '<div class="card-b"><div class="notice blue" style="margin:0">所选时间范围内暂无订单。</div></div>'}</div>
        </section>
        <section class="card"><div class="chart-head"><div><h3>平台 GMV 占比</h3><div class="sub">按平台汇总</div></div></div>
          <div class="chart-body">${donutTotal > 0 ? `<div class="chart-flex">${V.donut({ items: donutItems.slice(0, 6), centerValue: V.moneyShort(donutTotal), centerLabel: '平台 GMV', size: 152, thickness: 17 })}<div class="viz-legend-list">${donutItems.slice(0, 6).map(x => `<span class="vl-item"><i style="background:${x.color}"></i><em>${esc(x.label)}</em><b>${(x.value / donutTotal * 100).toFixed(0)}%</b></span>`).join('')}</div></div>` : '<div class="empty-mini">暂无平台数据</div>'}</div>
        </section>
      </div>` +
      `<details class="tech-note"><summary>数据口径与接口说明</summary><div class="tech-body">直连平台 = 各渠道联盟 API 回传订单；聚推客 = channelKey 为 jutuike 的聚合订单。未确认订单按归属配置实时试算返利成本并标注“含预估”，数据直接读订单库不走缓存。</div></details>`;
  };
  window.goAnalyticsDays = window.goAnalyticsDays || function () {};
})();
