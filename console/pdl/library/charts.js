/* 边界：一个含义一个组件、不为接口定制、不按位置推导样式 */
/* 图表：关系图、柱状图 */
'use strict';

/* ───────── 关系图：节点 + 连线（SVG），可选图例和拖动平移 ─────────
   { label, view: [x, y, w, h], nodes: [{ id, x, y, text, tip, shape: 'card'|'bubble', tone, on, dim, hub, act, args }],
     edges: [{ from: [x, y], to: [x, y], via: [[x, y]], dash, arrow }], legend: { items: [{ tone, label }], tail }, pan: { act }, scroll, empty }
   item：节点字段的模板（prefix / limit 是文字前缀 / 截断长度）；edge：连线字段的模板。
   没给节点坐标时按卡片网格摆放，zoom / offset 是用户的缩放和平移状态；给了 view / 坐标的照用。scroll 保留节点可读大小，视口可滚动和拖动。
   card：圆角块 + 状态点 + 名字（依赖图）；bubble：圆 + 名字在下（知识图谱）。拖动平移结束时执行 pan.act（带 x / y） */
function graphNode(n) {
  const cls = 'g-node ' + (n.shape || 'card') + (n.on ? ' on' : '') + (n.dim ? ' dim' : '') + (n.hub ? ' hub' : '');
  const open = '<g class="' + cls + '"' + wgAct(n) + ' role="button" tabindex="0" aria-label="' + h(n.tip || n.text) + '">';
  if (n.shape === 'bubble') return open + '<circle cx="' + n.x + '" cy="' + n.y + '" r="' + (n.hub ? 24 : 15) + '"/><text x="' + n.x + '" y="' + (n.y + 40) + '" text-anchor="middle">' + h(n.text) + '</text></g>';
  return open + '<title>' + h(n.tip || n.text) + '</title><rect x="' + (n.x - 70) + '" y="' + (n.y - 18) + '" width="146" height="36" rx="8"/><circle class="g-st ' + (n.tone || 'idle') + '" cx="' + (n.x - 56) + '" cy="' + n.y + '" r="4"/>' +
    '<foreignObject x="' + (n.x - 46) + '" y="' + (n.y - 18) + '" width="112" height="36"><div class="g-card-text" xmlns="http://www.w3.org/1999/xhtml">' + h(n.text) + '</div></foreignObject></g>';
}
function graphEdge({ from, to, via, dash, arrow }) {
  const stroke = dash ? ' stroke-dasharray="' + dash + '"' : '';
  let line;
  if (via?.length) {
    const points = [from, ...via, to];
    let path = 'M ' + from.join(' ');
    for (let i = 1; i < points.length - 1; i++) {
      const [x, y] = points[i];
      const toward = function ([px, py]) {
        const distance = Math.hypot(px - x, py - y);
        const fraction = distance > 12 ? 6 / distance : .5;
        return [x + (px - x) * fraction, y + (py - y) * fraction].join(' ');
      };
      path += ' L ' + toward(points[i - 1]) + ' Q ' + x + ' ' + y + ' ' + toward(points[i + 1]);
    }
    line = '<path class="g-curve" d="' + path + ' L ' + to.join(' ') + '"' + stroke + '/>';
  } else {
    line = '<line x1="' + from[0] + '" y1="' + from[1] + '" x2="' + to[0] + '" y2="' + to[1] + '"' + stroke + '/>';
  }
  if (!arrow) return line;
  const start = via?.at(-1) ?? from;
  const angle = Math.atan2(to[1] - start[1], to[0] - start[0]) * 180 / Math.PI;
  return line + '<path class="g-arrow" d="M -6 -4 L 0 0 -6 4" transform="translate(' + to.join(' ') + ') rotate(' + angle + ')"/>';
}
PDL_COMPONENTS.graph = function (g, sc, root) {
  const nodes = pvList(g.nodes, sc, root).map(function (data, i) {
    const n = g.item ? Object.assign({}, data, pvArgsObj(g.item, data, root), { args: pvArgsObj(g.item.args, data, root) }) : Object.assign({}, data);
    if (g.item && g.item.limit) n.text = String(n.text).slice(0, g.item.limit);
    if (g.item && g.item.prefix) n.text = tc('graph.nodeText', pv(g.item.prefix, data, root), n.text);
    if (n.x == null) n.x = 75 + i % 3 * 155;
    if (n.y == null) n.y = 40 + Math.floor(i / 3) * 70;
    return n;
  }), pos = {}; nodes.forEach(function (n) { pos[n.id] = [n.x, n.y]; });
  const edges = pvList(g.edges, sc, root).map(function (data) {
    const e = g.edge ? pvArgsObj(g.edge, data, root) : data;
    return { ...e, from: typeof e.from === 'string' ? pos[e.from] : e.from, to: typeof e.to === 'string' ? pos[e.to] : e.to };
  });
  const legend = g.legend ? '<p class="vw-label g-legend">' + (g.item ? pvItems(g.legend.items, sc, root) : g.legend.items).map(function (x) { return '<span>' + lrDot(x.tone) + h(x.label) + '</span>'; }).join('') + (g.legend.tail ? '<span>· ' + (g.item ? pvText(g.legend.tail, sc, root) : h(g.legend.tail)) + '</span>' : '') + '</p>' : '';
  if (!nodes.length) return legend + emptyState((g.item ? pv(g.empty, sc, root) : g.empty) || '');
  const zoom = pv(g.zoom, sc, root) || 1, offset = pv(g.offset, sc, root) || [0, 0], view = pv(g.view, sc, root) || [-offset[0], -offset[1], 460 / zoom, Math.max(160, 20 + Math.ceil(nodes.length / 3) * 70) / zoom];
  const size = g.scroll ? ' style="--graph-width:' + Number(view[2]) + 'px"' : '';
  const role = nodes.some(function (n) { return n.act; }) ? 'group' : 'img';
  const svg = '<svg class="graph' + (g.pan ? ' pan' : '') + '" viewBox="' + view.join(' ') + '"' + size + ' role="' + role + '" aria-label="' + (g.item ? pvText(g.label, sc, root) : h(g.label)) + '"' + (g.pan ? ' data-pan="' + h(g.pan.act) + '"' : '') + '>' +
    edges.map(graphEdge).join('') +
    nodes.map(graphNode).join('') + '</svg>';
  return legend + '<div class="group g-wrap' + (g.scroll ? ' g-scroll scroll vw-scroll' : g.fill ? ' g-fill vw-scroll' : '') + '">' + svg + '</div>';
};
/* 平移过程中只改视口位置，配置了 pan.act 的图在松手时保存 viewBox。 */
(function () {
  let drag = null;
  document.addEventListener('pointerdown', function (e) {
    const g = e.target.closest?.('svg.graph');
    if (!g || e.button !== 0 || drag?.moved) return;
    drag = null;
    const start = { pointer: e.pointerId, x: e.clientX, y: e.clientY };
    if (g.dataset.pan) {
      if (e.target.closest('.g-node')) return;
      const vb = g.getAttribute('viewBox').split(' ').map(Number);
      const rect = g.getBoundingClientRect();
      drag = { ...start, vb: vb, scale: Math.max(vb[2] / Math.max(1, rect.width), vb[3] / Math.max(1, rect.height)), el: g };
      return;
    }
    const box = g.closest('.g-scroll');
    if (e.pointerType !== 'mouse' || !box || (box.scrollWidth <= box.clientWidth && box.scrollHeight <= box.clientHeight)) return;
    drag = { ...start, el: box, left: box.scrollLeft, top: box.scrollTop, moved: false };
  });
  document.addEventListener('pointermove', function (e) {
    if (!drag || drag.pointer !== e.pointerId) return;
    if (!drag.el.isConnected || (e.pointerType === 'mouse' && !(e.buttons & 1))) { end(e); return; }
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (drag.vb) {
      const x = drag.vb[0] - dx * drag.scale, y = drag.vb[1] - dy * drag.scale;
      drag.el.setAttribute('viewBox', [x, y, drag.vb[2], drag.vb[3]].join(' ')); drag.at = [x, y];
      return;
    }
    if (!drag.moved) {
      // 一旦形成拖动，释放目标为滚动容器。未达到距离时仍可点击节点。
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 5) return;
      drag.el.setPointerCapture(e.pointerId);
      drag.el.classList.add('g-dragging');
      drag.moved = true;
    }
    drag.el.scrollLeft = drag.left - dx;
    drag.el.scrollTop = drag.top - dy;
  });
  function end(e) {
    if (!drag || drag.pointer !== e.pointerId) return;
    const d = drag; drag = null;
    if (d.moved) d.el.classList.remove('g-dragging');
    if (e.type === 'pointerup' && d.at) actFn(d.el.dataset.pan)?.({ x: d.at[0], y: d.at[1] });
  }
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) document.addEventListener(type, end);
})();

/* ───────── 柱状图：一组按天 / 按项的柱，柱里可以叠一段 ─────────
   { label, max, items: [{ label, value, part, tip }] }；from / item 可声明 label / tip。part：叠在柱子底部的那一段（同一单位） */
PDL_COMPONENTS.bars = function (p, sc, root) {
  const xs = pvList(p.from || p.items, sc, root), max = pv(p.max, sc, root) || Math.max.apply(null, xs.map(function (d) { return d.value; }).concat([1]));
  return '<div class="group bars" role="img" aria-label="' + (p.item ? pvText(p.label, sc, root) : h(p.label)) + '">' + xs.map(function (d) {
    const tip = p.item ? pvText(p.item.tip, d, root) : h(d.tip || '');
    const label = p.item ? pvText(p.item.label, d, root) : h(d.label);
    return '<div' + (tip ? ' data-tip="' + tip + '"' : '') + '><span style="--u-height:' + Math.round(d.value / max * 100) + '%" class="u-v-height">'
      + '<i style="--u-height:' + (d.value ? Math.round((d.part || 0) / d.value * 100) : 0) + '%" class="u-v-height"></i></span>'
      + '<em class="pdl-ellipsis">' + label + '</em></div>';
  }).join('') + '</div>';
};
/* ───────── 折线图：时间序列百分比，可在窗口重置处断开为虚线过渡 ─────────
   { label, min, max, xMin, xMax, xLabels, yLabels, series: [{ name, color, points: [{ x, y, tip, reset }] }], empty } */
PDL_COMPONENTS.lineChart = function (p) {
  const series = Array.isArray(p.series) ? p.series : [];
  const all = [];
  series.forEach(function (s) { (s.points || []).forEach(function (point) { if (Number.isFinite(point.x) && Number.isFinite(point.y)) all.push(point); }); });
  if (!all.length) return emptyState(p.empty || '');
  const palette = [
    'oklch(0.62 0.17 250)', 'oklch(0.62 0.17 145)', 'oklch(0.64 0.18 35)',
    'oklch(0.58 0.16 305)', 'oklch(0.62 0.14 195)', 'oklch(0.56 0.16 15)'
  ];
  const width = 600, height = 176, left = 40, right = 12, top = 10, bottom = 26;
  const plotW = width - left - right, plotH = height - top - bottom;
  const min = Number.isFinite(p.min) ? Number(p.min) : 0;
  const max = Number.isFinite(p.max) ? Number(p.max) : 100;
  let xMin = Number.isFinite(p.xMin) ? Number(p.xMin) : Math.min.apply(null, all.map(function (point) { return point.x; }));
  let xMax = Number.isFinite(p.xMax) ? Number(p.xMax) : Math.max.apply(null, all.map(function (point) { return point.x; }));
  if (xMax <= xMin) { xMin -= 1; xMax += 1; }
  const xOf = function (x) { return left + (x - xMin) / (xMax - xMin) * plotW; };
  const yOf = function (y) { return top + (1 - (Math.max(min, Math.min(max, y)) - min) / (max - min || 1)) * plotH; };
  const yTicks = Array.isArray(p.yLabels) && p.yLabels.length ? p.yLabels : [
    { value: max, label: max + '%' }, { value: min + (max - min) / 2, label: Math.round(min + (max - min) / 2) + '%' }, { value: min, label: min + '%' }
  ];
  const xLabels = Array.isArray(p.xLabels) ? p.xLabels : [];
  const xText = function (label, x, anchor) {
    return label == null || label === '' ? '' : '<text class="lchart-axis" x="' + x.toFixed(1) + '" y="' + (height - 6) + '" text-anchor="' + anchor + '">' + h(label) + '</text>';
  };
  let svg = '<svg class="lchart-svg" viewBox="0 0 ' + width + ' ' + height + '" role="img" aria-label="' + h(p.label || '') + '">';
  yTicks.forEach(function (tick) {
    const y = yOf(tick.value);
    svg += '<line class="lchart-grid" x1="' + left + '" y1="' + y.toFixed(1) + '" x2="' + (width - right) + '" y2="' + y.toFixed(1) + '"/>'
      + '<text class="lchart-axis" x="' + (left - 5) + '" y="' + (y + 3).toFixed(1) + '" text-anchor="end">' + h(tick.label) + '</text>';
  });
  svg += xText(xLabels[0], left, 'start') + xText(xLabels[1], left + plotW / 2, 'middle') + xText(xLabels[2], width - right, 'end');
  series.forEach(function (one, seriesIndex) {
    const color = one.color || palette[seriesIndex % palette.length];
    const points = (one.points || []).filter(function (point) { return Number.isFinite(point.x) && Number.isFinite(point.y); })
      .sort(function (a, b) { return a.x - b.x; });
    if (!points.length) return;
    const xy = function (point) { return xOf(point.x).toFixed(2) + ',' + yOf(point.y).toFixed(2); };
    let run = [points[0]];
    const finish = function () {
      if (run.length > 1) svg += '<polyline class="lchart-line" style="stroke:' + h(color) + '" points="' + run.map(xy).join(' ') + '"/>';
    };
    for (let index = 1; index < points.length; index++) {
      const point = points[index];
      if (point.reset) {
        const prior = points[index - 1];
        svg += '<line class="lchart-reset" x1="' + xOf(prior.x).toFixed(2) + '" y1="' + yOf(prior.y).toFixed(2) + '" x2="' + xOf(point.x).toFixed(2) + '" y2="' + yOf(point.y).toFixed(2) + '"/>';
        finish();
        run = [point];
      } else run.push(point);
    }
    finish();
    let dots = points;
    if (points.length > 80) {
      const step = (points.length - 1) / 79;
      const chosen = new Set();
      for (let index = 0; index < 80; index++) chosen.add(Math.round(index * step));
      points.forEach(function (point, index) { if (point.reset) chosen.add(index); });
      dots = points.filter(function (_, index) { return chosen.has(index); });
    }
    dots.forEach(function (point) {
      svg += '<circle class="lchart-dot" cx="' + xOf(point.x).toFixed(2) + '" cy="' + yOf(point.y).toFixed(2) + '" r="2.2" style="fill:' + h(color) + '"><title>' + h(point.tip || '') + '</title></circle>';
    });
  });
  svg += '</svg>';
  const legend = '<div class="lchart-legend">' + series.map(function (one, index) {
    const color = one.color || palette[index % palette.length];
    return '<span><i class="lchart-swatch" style="background:' + h(color) + '"></i>' + h(one.name || '') + '</span>';
  }).join('') + '</div>';
  return '<div class="lchart">' + legend + svg + '</div>';
};
PDL_COMPONENTS.lineChart.catalog = {
  g: 'workbench',
  props: {
    label: '$.label', min: { lit: 0 }, max: { lit: 100 }, xLabels: { lit: ['24h 前', '12h 前', '现在'] },
    series: { lit: [
      { name: '5 小时窗口', points: [{ x: 1, y: 12, tip: '12%' }, { x: 2, y: 38, tip: '38%' }, { x: 3, y: 8, tip: '重置后 8%', reset: true }, { x: 4, y: 21, tip: '21%' }] },
      { name: '7 天窗口', points: [{ x: 1, y: 30, tip: '30%' }, { x: 4, y: 52, tip: '52%' }] }
    ] }
  }
};
PDL_COMPONENTS.graph.catalog = { g: 'workbench', props: '$.graph' };
PDL_COMPONENTS.bars.catalog = { g: 'workbench', props: '$.quota.bars' };

/* A shared horizontal time scale. Each row supplies its offset and width as fractions of that scale. */
PDL_COMPONENTS.waterfall = function (p) {
  const fraction = value => Math.max(0, Math.min(1, Number(value) || 0)) * 100;
  return '<ol class="waterfall" aria-label="' + h(p.label) + '">' + p.items.map(function (row) {
    const depth = Math.max(0, Math.min(8, Number(row.depth) || 0));
    const tip = row.detail ? row.label + '\n' + row.detail : row.label;
    return '<li data-tip="' + h(tip) + '"><span class="waterfall-label pdl-ellipsis" style="--depth:' + depth + '">' + h(row.label) + '</span>'
      + '<span class="waterfall-track" aria-hidden="true"><i' + (row.failed ? ' class="failed"' : '') + ' style="left:' + fraction(row.offset)
      + '%;width:' + fraction(row.width) + '%"></i></span><span class="num">' + h(row.value) + '</span>'
      + '<span class="sr">' + h(row.detail) + '</span></li>';
  }).join('') + '</ol>';
};

/* Ring charts for single values and grouped quotas. */
function ringColor(pct, at) {
  const p = Math.max(0, Math.min(100, Number(pct) || 0));
  const eff = at > 0 && at < 100 ? Math.min(100, Math.round(p * 100 / at)) : p;
  let hue, l, c;
  if (eff <= 50) {
    const t = eff / 50;
    hue = 152 - t * 62;
    l = 0.62 - t * 0.02;
    c = 0.15 + t * 0.02;
  } else if (eff <= 80) {
    const t = (eff - 50) / 30;
    hue = 90 - t * 50;
    l = 0.60 - t * 0.06;
    c = 0.17 + t * 0.04;
  } else {
    const t = (eff - 80) / 20;
    hue = 40 - t * 20;
    l = 0.54 - t * 0.09;
    c = 0.21 + t * 0.02;
  }
  return 'oklch(' + l.toFixed(3) + ' ' + c.toFixed(3) + ' ' + Math.round(hue) + ')';
}
function ringHtml(g, inspect) {
  if (!g) return '';
  const has = g.num != null;
  const pct = has ? Math.max(0, Math.min(100, Math.round(g.num))) : 0;
  const circ = 84.823;
  const dash = (pct / 100 * circ).toFixed(2);
  const label = has ? String(pct) : '—';
  const color = has && pct > 0 ? (g.color || ringColor(pct, g.at)) : '';
  const tip = g.tip ? ' data-tip="' + h(g.tip) + '"' : '';
  return '<span class="hl-ring"' + (pct >= 100 ? ' data-full' : '') + (has ? '' : ' data-empty') +
    tip + (inspect ? ' role="img" tabindex="0"' : '') + (g.aria ? ' aria-label="' + h(g.aria) + '"' : '') + '>' +
    '<svg class="hl-ring-svg" viewBox="0 0 32 32" aria-hidden="true">' +
    '<circle class="hl-ring-track" cx="16" cy="16" r="13.5"/>' +
    (pct > 0 ? '<circle class="hl-ring-arc" cx="16" cy="16" r="13.5" stroke-dasharray="' + dash + ' ' + circ + '" style="stroke:' + color + '"/>' : '') +
    '</svg><span class="hl-ring-v num">' + label + '</span></span>';
}
PDL_COMPONENTS.hlGauge = function (p) { return ringHtml(p); };
PDL_COMPONENTS.hlMemberQuotas = function (q) {
  const demand = q.memberId ? ' data-quota-member="' + h(q.memberId) + '"' : '';
  return '<span class="hl-member-quotas"' + demand + ' data-act="">' +
    q.rings.map(function (ring) { return ringHtml(ring, true); }).join('') + '</span>';
};
PDL_COMPONENTS.hlQuotas = function (q) {
  if (!q) return '';
  const groups = Array.isArray(q) ? q : (q.groups || []);
  const qLabel = q.label || '';
  const demand = q.memberId ? ' data-quota-member="' + h(q.memberId) + '"' : '';
  const action = q.action && q.action.act
    ? btn(q.action.label || '', { iconOnly: true, size: 'xs', icon: q.action.icon || 'refresh', act: q.action.act, data: q.action.args ? argAttrs(q.action.args) : '', busy: !!q.action.busy })
    : '';
  const body = !groups.length
    ? '<div class="hl-quota-items"><div class="hl-quota-item" data-tip="' + h(q.emptyTip || '') + '">' +
      ringHtml({ num: null, tip: q.emptyTip || '', aria: q.emptyTip || '' }) + '</div></div>'
    : '<div class="hl-quota-list">' + groups.map(function (g) {
        return '<div class="hl-quota-group">' +
          (g.title ? '<div class="hl-quota-gtitle">' + h(g.title) + '</div>' : '') +
          '<div class="hl-quota-items">' + g.items.map(function (it) {
            const tick = it.resetTick && it.resetTick.kind && it.resetTick.ts != null;
            const detail = tick ? '<span class="hl-quota-reset num">' + h(q.resetLabel + ': ') + '<span data-tick="' + h(it.resetTick.kind) + '" data-ts="' + h(String(it.resetTick.ts)) + '">' + h(it.resetIn || '') + '</span></span>' :
              it.resetIn ? '<span class="hl-quota-reset num">' + h(q.resetLabel + ': ' + it.resetIn) + '</span>' :
              (it.name ? '<span class="hl-quota-reset">' + h(it.name) + '</span>' : '');
            return '<div class="hl-quota-item" data-tip="' + h(it.tip) + '">' +
              ringHtml(it.gauge) + detail + '</div>';
          }).join('') + '</div></div>';
      }).join('') + '</div>';
  return '<dl class="kvg hl-quotas"' + demand + '><dt data-tip="' + h(qLabel) + '">' + h(qLabel) + '</dt><dd>' +
    (action ? '<div class="hl-quota-row">' + body + action + '</div>' : body) + '</dd></dl>';
};
