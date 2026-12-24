/* 轻量可视化组件：纯 SVG / HTML，无第三方依赖 */
(function () {
  'use strict';
  const esc = s => String(s === null || s === undefined ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const PALETTE = ['#e6492d', '#3b7bff', '#12a06a', '#f2a33a', '#7c5cff', '#16a3c7', '#ef6f8f', '#8b97ab'];
  function short(n) {
    const v = Number(n) || 0;
    const abs = Math.abs(v);
    if (abs >= 1e8) return (v / 1e8).toFixed(1) + '亿';
    if (abs >= 1e4) return (v / 1e4).toFixed(abs >= 1e6 ? 0 : 1) + '万';
    if (abs >= 1000) return (v / 1000).toFixed(1) + 'k';
    return abs >= 10 ? String(Math.round(v)) : String(Math.round(v * 100) / 100);
  }
  function money(n) {
    const v = Number(n) || 0;
    return '¥' + v.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  function moneyShort(n) {
    const v = Number(n) || 0;
    if (Math.abs(v) >= 10000) return '¥' + short(v);
    return '¥' + (Math.round(v * 100) / 100).toLocaleString('zh-CN');
  }
  function smoothPath(pts) {
    if (!pts.length) return '';
    if (pts.length === 1) return `M${pts[0][0]},${pts[0][1]}`;
    let d = `M${pts[0][0]},${pts[0][1]}`;
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[i], p1 = pts[i + 1];
      const cx = (p0[0] + p1[0]) / 2;
      d += ` C${cx},${p0[1]} ${cx},${p1[1]} ${p1[0]},${p1[1]}`;
    }
    return d;
  }
  const Viz = {
    palette: PALETTE,
    short, money, moneyShort,
    /* 迷你趋势线 */
    sparkline(values, opt = {}) {
      const vals = (values || []).map(v => Number(v) || 0);
      if (!vals.length) return '';
      const w = opt.w || 120, h = opt.h || 34, pad = 3;
      const max = Math.max(...vals, 0), min = Math.min(...vals, 0);
      const span = (max - min) || 1;
      const pts = vals.map((v, i) => [pad + (i / Math.max(1, vals.length - 1)) * (w - pad * 2), h - pad - ((v - min) / span) * (h - pad * 2)]);
      const color = opt.color || PALETTE[0];
      const id = 'sg' + Math.random().toString(36).slice(2, 8);
      const line = smoothPath(pts);
      const area = `${line} L${pts[pts.length - 1][0]},${h - pad} L${pts[0][0]},${h - pad} Z`;
      return `<svg class="viz-spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true"><defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${color}" stop-opacity=".26"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></linearGradient></defs><path d="${area}" fill="url(#${id})"/><path d="${line}" fill="none" stroke="${color}" stroke-width="1.8" stroke-linecap="round"/></svg>`;
    },
    /* 多序列面积/折线图 */
    area(opt = {}) {
      const labels = opt.labels || [];
      const series = (opt.series || []).filter(s => s && Array.isArray(s.values));
      const w = 640, h = opt.height || 220;
      const padL = 46, padR = 14, padT = 14, padB = 26;
      const all = series.reduce((a, s) => a.concat(s.values.map(v => Number(v) || 0)), []);
      const rawMax = Math.max(...all, 0), rawMin = Math.min(...all, 0);
      const max = rawMax === 0 && rawMin === 0 ? 1 : (rawMax <= 0 ? 0 : rawMax * 1.12);
      const min = rawMin < 0 ? rawMin * 1.1 : 0;
      const span = (max - min) || 1;
      const iw = w - padL - padR, ih = h - padT - padB;
      const xOf = i => padL + (labels.length <= 1 ? iw / 2 : (i / (labels.length - 1)) * iw);
      const yOf = v => padT + ih - ((v - min) / span) * ih;
      const fmt = opt.format || short;
      let grid = '';
      for (let g = 0; g <= 4; g++) {
        const y = padT + (ih * g) / 4;
        const v = max - (span * g) / 4;
        grid += `<line x1="${padL}" y1="${y}" x2="${w - padR}" y2="${y}" stroke="#e8edf5" stroke-dasharray="${g === 4 ? '0' : '3 4'}"/><text x="${padL - 7}" y="${y + 3.5}" text-anchor="end" class="viz-axis">${esc(fmt(v))}</text>`;
      }
      let xAxis = '';
      const step = Math.max(1, Math.ceil(labels.length / 8));
      labels.forEach((lb, i) => {
        if (i % step !== 0 && i !== labels.length - 1) return;
        xAxis += `<text x="${xOf(i)}" y="${h - 8}" text-anchor="middle" class="viz-axis">${esc(lb)}</text>`;
      });
      let defs = '', paths = '', dots = '';
      series.forEach((s, si) => {
        const color = s.color || PALETTE[si % PALETTE.length];
        const pts = s.values.map((v, i) => [xOf(i), yOf(Number(v) || 0)]);
        const line = smoothPath(pts);
        const gid = 'ag' + si + Math.random().toString(36).slice(2, 7);
        defs += `<linearGradient id="${gid}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${color}" stop-opacity="${series.length > 1 ? '.20' : '.26'}"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></linearGradient>`;
        if (opt.area !== false) {
          paths += `<path d="${line} L${pts[pts.length - 1][0]},${padT + ih} L${pts[0][0]},${padT + ih} Z" fill="url(#${gid})"/>`;
        }
        paths += `<path d="${line}" fill="none" stroke="${color}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>`;
        pts.forEach((p, i) => {
          const val = Number(s.values[i]) || 0;
          dots += `<circle cx="${p[0]}" cy="${p[1]}" r="3.2" fill="#fff" stroke="${color}" stroke-width="2"><title>${esc(labels[i] || '')} · ${esc(s.name || '')} ${esc((opt.tipFormat || fmt)(val))}</title></circle>`;
        });
      });
      return `<svg class="viz-svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="xMidYMid meet" role="img"><defs>${defs}</defs>${grid}${xAxis}${paths}${dots}</svg>`;
    },
    /* 柱状图（单序列/多序列） */
    bars(opt = {}) {
      const labels = opt.labels || [];
      const series = opt.series && opt.series.length ? opt.series : [{ name: opt.name || '', values: opt.values || [], color: opt.color }];
      const w = 640, h = opt.height || 200;
      const padL = 42, padR = 12, padT = 16, padB = 26;
      const all = series.reduce((a, s) => a.concat((s.values || []).map(v => Number(v) || 0)), []);
      const rawMax = Math.max(...all, 0);
      const max = rawMax <= 0 ? 1 : rawMax * 1.15;
      const iw = w - padL - padR, ih = h - padT - padB;
      const fmt = opt.format || short;
      let grid = '';
      for (let g = 0; g <= 4; g++) {
        const y = padT + (ih * g) / 4;
        grid += `<line x1="${padL}" y1="${y}" x2="${w - padR}" y2="${y}" stroke="#e8edf5" stroke-dasharray="${g === 4 ? '0' : '3 4'}"/><text x="${padL - 7}" y="${y + 3.5}" text-anchor="end" class="viz-axis">${esc(fmt(max - (max * g) / 4))}</text>`;
      }
      const n = Math.max(1, labels.length);
      const groupW = iw / n;
      const barW = Math.min(26, Math.max(6, (groupW * 0.56) / series.length));
      const totalBarsW = barW * series.length;
      let barsSvg = '';
      labels.forEach((lb, i) => {
        const cx = padL + groupW * i + groupW / 2;
        series.forEach((s, si) => {
          const v = Number((s.values || [])[i]) || 0;
          const bh = Math.max(v > 0 ? 3 : 0, (v / max) * ih);
          const x = cx - totalBarsW / 2 + si * barW;
          const color = s.color || PALETTE[si % PALETTE.length];
          barsSvg += `<rect x="${x}" y="${padT + ih - bh}" width="${Math.max(3, barW - 2)}" height="${bh}" rx="3" fill="${color}" opacity=".9"><title>${esc(lb)} · ${esc(s.name || '')} ${esc((opt.tipFormat || fmt)(v))}</title></rect>`;
        });
        if (i % Math.max(1, Math.ceil(n / 8)) === 0 || i === n - 1) {
          barsSvg += `<text x="${cx}" y="${h - 8}" text-anchor="middle" class="viz-axis">${esc(lb)}</text>`;
        }
      });
      let legend = '';
      if (series.length > 1) {
        legend = `<div class="viz-legend">${series.map((s, si) => `<span><i style="background:${s.color || PALETTE[si % PALETTE.length]}"></i>${esc(s.name || '')}</span>`).join('')}</div>`;
      }
      return `<div class="viz-block">${legend}<svg class="viz-svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="xMidYMid meet" role="img">${grid}${barsSvg}</svg></div>`;
    },
    /* 环形图 */
    donut(opt = {}) {
      const raw = (opt.items || []).filter(x => (Number(x.value) || 0) > 0);
      const size = opt.size || 156, thickness = opt.thickness || 17;
      const r = (size - thickness) / 2, c = 2 * Math.PI * r, cx = size / 2;
      const total = raw.reduce((s, x) => s + (Number(x.value) || 0), 0);
      if (!total) {
        return `<div class="viz-empty" style="width:${size}px;height:${size}px">暂无数据</div>`;
      }
      let acc = 0, segs = '';
      raw.forEach((x, i) => {
        const frac = (Number(x.value) || 0) / total;
        const len = frac * c;
        const color = x.color || PALETTE[i % PALETTE.length];
        segs += `<circle cx="${cx}" cy="${cx}" r="${r}" fill="none" stroke="${color}" stroke-width="${thickness}" stroke-dasharray="${Math.max(0, len - 2)} ${c - Math.max(0, len - 2)}" stroke-dashoffset="${-acc}" stroke-linecap="butt" transform="rotate(-90 ${cx} ${cx})"><title>${esc(x.label)}：${esc(opt.tipFormat ? opt.tipFormat(x.value) : short(x.value))}（${(frac * 100).toFixed(1)}%）</title></circle>`;
        acc += len;
      });
      return `<div class="viz-donut" style="width:${size}px;height:${size}px;position:relative;flex:none"><svg viewBox="0 0 ${size} ${size}" width="${size}" height="${size}"><circle cx="${cx}" cy="${cx}" r="${r}" fill="none" stroke="#eef2f8" stroke-width="${thickness}"/>${segs}</svg><div class="viz-donut-center"><b>${esc(opt.centerValue != null ? opt.centerValue : short(total))}</b><span>${esc(opt.centerLabel || '合计')}</span></div></div>`;
    },
    legend(items) {
      return `<div class="viz-legend-list">${items.map((x, i) => `<span class="vl-item"><i style="background:${x.color || PALETTE[i % PALETTE.length]}"></i><em>${esc(x.label)}</em><b>${esc(x.display != null ? x.display : short(x.value))}</b></span>`).join('')}</div>`;
    },
    /* 环形进度 */
    ring(pct, opt = {}) {
      const p = Math.max(0, Math.min(100, Number(pct) || 0));
      const size = opt.size || 92, stroke = opt.stroke || 8;
      const r = (size - stroke) / 2, c = 2 * Math.PI * r;
      const color = opt.color || (p >= 100 ? '#12a06a' : p >= 60 ? '#3b7bff' : '#e6492d');
      return `<div class="viz-ring" style="width:${size}px;height:${size}px"><svg viewBox="0 0 ${size} ${size}" width="${size}" height="${size}"><circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="#eef2f8" stroke-width="${stroke}"/><circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="${color}" stroke-width="${stroke}" stroke-linecap="round" stroke-dasharray="${c}" stroke-dashoffset="${c * (1 - p / 100)}" transform="rotate(-90 ${size / 2} ${size / 2})"/></svg><b>${p.toFixed(0)}%</b></div>`;
    },
    /* 水平条列表（排行） */
    hbars(items, opt = {}) {
      const list = items || [];
      const max = Math.max(1, ...list.map(x => Number(x.value) || 0));
      return `<div class="viz-hbars">${list.map((x, i) => {
        const v = Number(x.value) || 0;
        const color = x.color || PALETTE[i % PALETTE.length];
        return `<div class="vb-row"><div class="vb-top"><span class="vb-label">${esc(x.label)}</span><span class="vb-val">${esc(x.display != null ? x.display : short(v))}</span></div><div class="vb-track"><i style="width:${Math.max(2, Math.round(v / max * 100))}%;background:${color}"></i></div></div>`;
      }).join('')}</div>`;
    },
    /* 水平堆叠条（构成占比） */
    stack(segments, opt = {}) {
      const list = (segments || []).filter(x => (Number(x.value) || 0) > 0);
      const total = list.reduce((s, x) => s + (Number(x.value) || 0), 0) || 1;
      return `<div class="viz-stack">${list.map((x, i) => `<i style="width:${(Number(x.value) / total * 100).toFixed(2)}%;background:${x.color || PALETTE[i % PALETTE.length]}" title="${esc(x.label)}：${esc(x.display != null ? x.display : short(x.value))}（${(Number(x.value) / total * 100).toFixed(1)}%）"></i>`).join('')}</div>` + (opt.legend === false ? '' : `<div class="viz-stack-legend">${list.map((x, i) => `<span><i style="background:${x.color || PALETTE[i % PALETTE.length]}"></i>${esc(x.label)} <b>${esc(x.display != null ? x.display : short(x.value))}</b></span>`).join('')}</div>`);
    },
    /* 用户头像 */
    avatar(name, opt = {}) {
      const txt = String(name || '?').trim().slice(0, 1) || '?';
      const colors = ['#e6492d', '#3b7bff', '#12a06a', '#7c5cff', '#16a3c7', '#f2a33a'];
      let h = 0; for (const ch of String(name || '')) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
      const color = opt.color || colors[h % colors.length];
      const size = opt.size || 30;
      return `<span class="ui-avatar" style="width:${size}px;height:${size}px;font-size:${Math.round(size * 0.44)}px;background:${color}1a;color:${color}">${esc(txt)}</span>`;
    }
  };
  window.Viz = Viz;
})();
