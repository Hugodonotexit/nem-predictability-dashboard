// Small SVG chart helpers: path builders, KPI sparkline, and a day series chart with hover.
// Charts use viewBox x = interval index (0..n-1), y = 0..100, stretched to fit;
// strokes use non-scaling-stroke so they stay crisp at any size.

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
        return el('div', 'tip-row', '', key, el('span', '', s.label), el('b', '', format(s.values[i])));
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

function el(tag, cls = '', text = '', ...children) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text) n.textContent = text;
  n.append(...children);
  return n;
}
