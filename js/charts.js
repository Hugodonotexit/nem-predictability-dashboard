// Small SVG chart helpers: path builders, KPI sparkline, a day series chart with hover, and a
// scatter of sites. Charts use viewBox x = interval index (0..n-1), y = 0..100, stretched to fit;
// strokes use non-scaling-stroke so they stay crisp at any size. Dots are HTML, so they stay round.

import { STEPS_PER_DAY, fmtClock } from './config.js';
import { niceCeil } from './scale.js';

const NS = 'http://www.w3.org/2000/svg';
let uid = 0;

export function svgEl(tag, attrs = {}) {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  return n;
}

const ok = (v) => v != null && !Number.isNaN(v);

export function extent(arrays) {
  let lo = Infinity;
  let hi = -Infinity;
  for (const a of arrays) for (const v of a) if (ok(v)) { if (v < lo) lo = v; if (v > hi) hi = v; }
  return lo === Infinity ? [0, 1] : [lo, hi];
}

/** Line path; null values break the line. */
export function linePath(values, y) {
  let d = '';
  let pen = false;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!ok(v)) { pen = false; continue; }
    d += `${pen ? 'L' : 'M'}${i} ${y(v).toFixed(2)}`;
    pen = true;
  }
  return d;
}

/** Area path closed to `base`; null values split it into segments. */
export function areaPath(values, y, base) {
  let d = '';
  let start = -1;
  let last = -1;
  const close = () => { if (start >= 0) d += `L${last} ${base}L${start} ${base}Z`; start = -1; };
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!ok(v)) { close(); continue; }
    if (start < 0) { start = i; d += `M${i} ${base}`; }
    d += `L${i} ${y(v).toFixed(2)}`;
    last = i;
  }
  close();
  return d;
}

function gradient(color, top = 0.35) {
  const id = `g${++uid}`;
  const g = svgEl('linearGradient', { id, x1: 0, y1: 0, x2: 0, y2: 1 });
  g.append(
    svgEl('stop', { offset: 0, 'stop-color': color, 'stop-opacity': top }),
    svgEl('stop', { offset: 1, 'stop-color': color, 'stop-opacity': 0 }),
  );
  return { id, el: g };
}

/** KPI sparkline: area + line, optional dashed secondary, and a movable cursor. */
export function createSparkline({ values, color, secondary = null, min, max }) {
  const n = values.length;
  const [lo0, hi0] = extent(secondary ? [values, secondary] : [values]);
  const lo = min ?? Math.min(0, lo0);
  const hi = max ?? (hi0 > lo ? hi0 : lo + 1);
  const y = (v) => 96 - ((v - lo) / (hi - lo)) * 86;

  const wrap = document.createElement('div');
  wrap.className = 'spark';
  const svg = svgEl('svg', { viewBox: `0 0 ${n - 1} 100`, preserveAspectRatio: 'none', 'aria-hidden': 'true' });
  const grad = gradient(color);
  const defs = svgEl('defs');
  defs.append(grad.el);
  svg.append(defs, svgEl('path', { d: areaPath(values, y, 100), fill: `url(#${grad.id})` }));
  if (secondary) {
    svg.append(svgEl('path', { d: linePath(secondary, y), class: 'spark-secondary', 'vector-effect': 'non-scaling-stroke' }));
  }
  svg.append(svgEl('path', {
    d: linePath(values, y), fill: 'none', stroke: color, 'stroke-width': 1.75,
    'stroke-linejoin': 'round', 'vector-effect': 'non-scaling-stroke',
  }));

  const cursor = document.createElement('span');
  cursor.className = 'spark-cursor';
  const dot = document.createElement('span');
  dot.className = 'spark-dot';
  dot.style.background = color;
  wrap.append(svg, cursor, dot);

  return {
    el: wrap,
    setCursor(i) {
      const x = (i / (n - 1)) * 100;
      cursor.style.left = `${x}%`;
      const v = values[i];
      dot.hidden = !ok(v);
      if (ok(v)) { dot.style.left = `${x}%`; dot.style.top = `${y(v)}%`; }
    },
  };
}

/**
 * Day chart for a site: series share one y-axis (MW). Hover shows a tooltip.
 * @param {{ series: { values: ArrayLike<number>, color: string, label: string, kind: 'area'|'line'|'dash' }[],
 *           format: (v: number) => string }} opts
 */
export function createSeriesChart({ series, format }) {
  const n = STEPS_PER_DAY;
  const hi = niceCeil(extent(series.map((s) => s.values))[1]);
  const y = (v) => 100 - (v / hi) * 94;

  const wrap = document.createElement('div');
  wrap.className = 'chart';
  const plot = document.createElement('div');
  plot.className = 'chart-plot';
  const svg = svgEl('svg', { viewBox: `0 0 ${n - 1} 100`, preserveAspectRatio: 'none', 'aria-hidden': 'true' });
  const defs = svgEl('defs');
  svg.append(defs);

  for (const g of [0, 50, 100]) {
    svg.append(svgEl('line', { x1: 0, x2: n - 1, y1: y((hi * g) / 100), y2: y((hi * g) / 100), class: g ? 'chart-grid' : 'chart-base', 'vector-effect': 'non-scaling-stroke' }));
  }
  for (const s of series) {
    if (s.kind === 'area') {
      const grad = gradient(s.color, 0.4);
      defs.append(grad.el);
      svg.append(svgEl('path', { d: areaPath(s.values, y, 100), fill: `url(#${grad.id})` }));
    }
    svg.append(svgEl('path', {
      d: linePath(s.values, y), fill: 'none', stroke: s.color, 'stroke-width': s.kind === 'area' ? 2 : 1.5,
      'stroke-dasharray': s.kind === 'dash' ? '4 3' : 'none', 'stroke-linejoin': 'round', 'vector-effect': 'non-scaling-stroke',
    }));
  }

  const yMax = el('span', 'chart-ymax', format(hi));
  const cursor = el('span', 'chart-cursor');
  const hover = el('span', 'chart-hover');
  const tip = el('div', 'chart-tip');
  tip.hidden = true;
  hover.hidden = true;
  plot.append(svg, yMax, hover, cursor, tip);

  const ticks = el('div', 'chart-ticks');
  for (const h of [0, 6, 12, 18, 24]) {
    const t = el('span', '', String(h).padStart(2, '0'));
    t.style.left = `${(h / 24) * 100}%`;
    ticks.append(t);
  }

  const legend = el('div', 'chart-legend');
  for (const s of series) {
    const key = el('span', `key key-${s.kind}`);
    key.style.setProperty('--key', s.color);
    legend.append(el('span', 'chart-legend-item', '', key, s.label));
  }
  wrap.append(legend, plot, ticks);

  plot.addEventListener('pointermove', (e) => {
    const r = plot.getBoundingClientRect();
    const i = Math.round(Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * (n - 1));
    const x = (i / (n - 1)) * 100;
    hover.hidden = false;
    hover.style.left = `${x}%`;
    tip.hidden = false;
    tip.replaceChildren(
      el('div', 'tip-time', fmtClock(i)),
      ...series.map((s) => {
        const key = el('span', `key key-${s.kind}`);
        key.style.setProperty('--key', s.color);
        return el('div', 'tip-row', '', key, el('span', '', s.label), el('b', '', ok(s.values[i]) ? format(s.values[i]) : '—'));
      }),
    );
    tip.style.left = `${x}%`;
    tip.classList.toggle('flip', x > 60);
  });
  plot.addEventListener('pointerleave', () => { hover.hidden = true; tip.hidden = true; });

  return {
    el: wrap,
    setCursor(i) { cursor.style.left = `${(i / (n - 1)) * 100}%`; },
  };
}

/** Least-squares line through { x, y } points, as v => y; null for fewer than 3 points or no spread in x. */
function fitLine(pts) {
  const n = pts.length;
  if (n < 3) return null;
  let sx = 0; let sy = 0; let sxx = 0; let sxy = 0;
  for (const p of pts) { sx += p.x; sy += p.y; sxx += p.x * p.x; sxy += p.x * p.y; }
  const d = n * sxx - sx * sx;
  if (!(Math.abs(d) > 1e-12)) return null;
  const b = (n * sxy - sx * sy) / d;
  const a = (sy - b * sx) / n;
  return (v) => a + b * v;
}

/**
 * One dot per site, with a least-squares trend line per group. Values outside the y domain sit on
 * its edge, faded. Hover names the site; a click calls onPick(id).
 * @param {{ points: { id: string, x: number, y: number, group: string, label: string }[],
 *           groups: { [group: string]: { color: string, label: string } },
 *           x: { domain: [number, number], format: (v: number) => string, label: string },
 *           y: { domain: [number, number], format: (v: number) => string, label: string },
 *           caption?: { color: string, text: string }, selectedId?: string|null, onPick?: (id: string) => void }} opts
 * caption, if given, heads the chart in place of the y label.
 */
export function createScatter({ points, groups, x, y, caption = null, selectedId = null, onPick }) {
  const [x0, x1] = x.domain;
  const [y0, y1] = y.domain;
  const px = (v) => ((v - x0) / (x1 - x0)) * 100;
  const py = (v) => 100 - ((Math.min(y1, Math.max(y0, v)) - y0) / (y1 - y0)) * 100;

  const wrap = el('div', 'scatter');
  const plot = el('div', 'scatter-plot');
  const svg = svgEl('svg', { viewBox: '0 0 100 100', preserveAspectRatio: 'none', 'aria-hidden': 'true' });
  for (const g of [0, 50, 100]) {
    svg.append(svgEl('line', { x1: 0, x2: 100, y1: g, y2: g, class: g === 100 ? 'chart-base' : 'chart-grid', 'vector-effect': 'non-scaling-stroke' }));
  }
  for (const [g, info] of Object.entries(groups)) {
    const pts = points.filter((p) => p.group === g);
    const fit = fitLine(pts);
    if (!fit) continue;
    let lo = Infinity; let hi = -Infinity;
    for (const p of pts) { lo = Math.min(lo, p.x); hi = Math.max(hi, p.x); }
    svg.append(svgEl('line', {
      x1: px(lo), y1: py(fit(lo)), x2: px(hi), y2: py(fit(hi)),
      stroke: info.color, class: 'scatter-trend', 'vector-effect': 'non-scaling-stroke',
    }));
  }
  plot.append(svg);

  const dots = new Map();
  for (const p of points) {
    const dot = el('span', `scatter-dot is-${p.group}${p.y > y1 || p.y < y0 ? ' is-clipped' : ''}`);
    dot.style.left = `${px(p.x)}%`;
    dot.style.top = `${py(p.y)}%`;
    dot.style.setProperty('--dot', groups[p.group]?.color ?? 'currentColor');
    dot.dataset.id = p.id;
    dots.set(p.id, { dot, p });
    plot.append(dot);
  }
  const yTop = el('span', 'scatter-ytick is-top', y.format(y1));
  const yBottom = el('span', 'scatter-ytick is-bottom', y.format(y0));
  const tip = el('div', 'chart-tip scatter-tip');
  tip.hidden = true;
  plot.append(yTop, yBottom, tip);

  const xAxis = el('div', 'scatter-xaxis', '', el('span', '', x.format(x0)), el('span', 'scatter-xlabel', x.label), el('span', '', x.format(x1)));
  let head = el('div', 'scatter-ylabel', y.label);
  if (caption) {
    const key = el('i', 'scatter-key');
    key.style.background = caption.color;
    head = el('div', 'scatter-caption', '', key, caption.text);
  }
  wrap.append(head, plot, xAxis);

  plot.addEventListener('pointerover', (e) => {
    const hit = dots.get(e.target.closest?.('.scatter-dot')?.dataset.id);
    if (!hit) return;
    const { p } = hit;
    tip.hidden = false;
    tip.replaceChildren(
      el('div', 'tip-time', p.label),
      el('div', 'tip-row scatter-tip-row', '', el('span', '', x.label.replace(/ →$/, '')), el('b', '', x.format(p.x))),
      el('div', 'tip-row scatter-tip-row', '', el('span', '', y.label), el('b', '', y.format(p.y))),
    );
    const left = px(p.x);
    tip.style.left = `${left}%`;
    tip.style.top = `${Math.max(8, py(p.y))}%`;
    tip.classList.toggle('flip', left > 55);
  });
  plot.addEventListener('pointerout', (e) => { if (e.target.closest?.('.scatter-dot')) tip.hidden = true; });
  plot.addEventListener('click', (e) => {
    const id = e.target.closest?.('.scatter-dot')?.dataset.id;
    if (id) onPick?.(id);
  });

  let selected = null;
  function setSelected(id) {
    selected?.classList.remove('is-selected');
    selected = dots.get(id)?.dot ?? null;
    if (selected) { selected.classList.add('is-selected'); plot.append(selected); } // on top of the others
  }
  setSelected(selectedId);
  return { el: wrap, setSelected };
}

function el(tag, cls = '', text = '', ...children) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text) n.textContent = text;
  n.append(...children);
  return n;
}
