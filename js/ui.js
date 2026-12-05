import { METRICS, WEATHER, REGIONS, fmtClock, regionShort } from './config.js';
import { gradientCss, rampAt, rgbCss, normalise, colorFor } from './scale.js';
import { createSparkline, createSeriesChart } from './charts.js';

const $ = (id) => document.getElementById(id);

export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'style') node.style.cssText = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  node.append(...children.filter((c) => c != null && c !== false));
  return node;
}

// ---------- Top bar ----------

export function renderRegionSelect(current, onChange) {
  const sel = $('region-select');
  sel.replaceChildren(...Object.entries(REGIONS).map(([id, r]) => el('option', { value: id, selected: id === current }, r.label)));
  sel.addEventListener('change', () => onChange(sel.value));
}

export function renderDateInput(current, onChange) {
  const input = $('date-input');
  input.value = current;
  input.addEventListener('change', () => input.value && onChange(input.value));
}

// ---------- Sidebar controls ----------

export function renderMetricOptions(current, colorsFor, onChange) {
  const root = $('metric-options');
  root.replaceChildren(...Object.entries(METRICS).map(([key, m]) =>
    el('label', { class: 'choice' },
      el('input', { type: 'radio', name: 'metric', value: key, checked: key === current, onchange: () => onChange(key) }),
      el('span', { class: 'choice-chip', style: `background:${gradientCss(colorsFor(m.ramp))}` }),
      el('span', { class: 'choice-text' }, m.label, el('small', {}, m.hint)),
    )));
}

export function setMetricOption(key) {
  const input = document.querySelector(`#metric-options input[value="${key}"]`);
  if (input) input.checked = true;
}

export function renderWeatherOptions(current, onChange) {
  $('weather-options').replaceChildren(...Object.entries(WEATHER).map(([key, w]) =>
    el('label', { class: 'seg' },
      el('input', { type: 'radio', name: 'weather', value: key, checked: key === current, onchange: () => onChange(key) }),
      el('span', {}, w.label),
    )));
}

// ---------- Legend (on the map) ----------

export function renderLegend({ metric, domain, colors, autoDomain, weather, weatherColors }) {
  const rows = [
    legendRow(metric.label, gradientCss(colors), metric.format(domain[0]), `${metric.format(domain[1])}${autoDomain ? '+' : ''}`),
  ];
  if (weather?.ramp) {
    const [a0, a1] = weather.alpha;
    const stops = weatherColors.map((c, k) => {
      const t = k / (weatherColors.length - 1);
      return rgbCss(rampAt(weatherColors, t), a0 + (a1 - a0) * Math.min(1, t / (weather.knee ?? 1)));
    });
    rows.push(legendRow(weather.long, gradientCss(stops), weather.format(weather.domain[0]), weather.format(weather.domain[1])));
  }
  $('legend').replaceChildren(...rows);
}

function legendRow(title, background, lo, hi) {
  return el('div', { class: 'legend-row' },
    el('div', { class: 'legend-title' }, title),
    el('div', { class: 'legend-bar', style: `background:${background}` }),
    el('div', { class: 'legend-scale' }, el('span', {}, lo), el('span', {}, hi)),
  );
}

// ---------- KPI tiles ----------

/**
 * defs: [{ label, color, values, secondary?, metric?, at(i) -> { value, sub } }]
 * Clicking a tile that has `metric` selects that metric.
 */
export function buildKpis(defs, { activeMetric, onPickMetric }) {
  const items = defs.map((d) => {
    const spark = createSparkline({ values: d.values, secondary: d.secondary, color: d.color, min: d.min, max: d.max });
    const value = el('div', { class: 'kpi-value' });
    const sub = el('div', { class: 'kpi-sub' });
    const pick = Boolean(d.metric);
    const tile = el(pick ? 'button' : 'div', {
      class: `kpi${pick ? ' kpi-pick' : ''}${d.metric === activeMetric ? ' is-active' : ''}`,
      type: pick ? 'button' : null,
      'aria-pressed': pick ? String(d.metric === activeMetric) : null,
      title: pick ? `Colour sites by ${d.label.toLowerCase()}` : null,
      onclick: pick ? () => onPickMetric(d.metric) : null,
      style: `--kpi-color:${d.color}`,
    },
      el('div', { class: 'kpi-head' }, el('span', { class: 'kpi-dot' }), el('span', { class: 'kpi-label' }, d.label)),
      value, sub, spark.el);
    return { d, value, sub, spark, tile };
  });
  $('kpis').replaceChildren(...items.map((x) => x.tile));

  return {
    update(i) {
      for (const x of items) {
        const r = x.d.at(i);
        x.value.textContent = r.value;
        x.sub.textContent = r.sub;
        x.spark.setCursor(i);
      }
    },
  };
}

// ---------- Site table ----------

export function createSiteTable({ onSelect }) {
  const tbody = $('site-rows');
  let rows = new Map();

  return {
    build(sites) {
      rows = new Map();
      tbody.replaceChildren(...sites.map((s) => {
        const swatch = el('span', { class: 'swatch' });
        const val = el('span', { class: 'val' });
        const fill = el('span', { class: 'bar-fill' });
        const tr = el('tr', {
          tabindex: '0',
          onclick: () => onSelect(s.id),
          onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(s.id); } },
        },
          el('td', {}, el('div', { class: 'site-name' }, swatch,
            el('span', {}, s.name, el('small', {}, `${regionShort(s.region)} · ${s.capacity_mw} MW`)))),
          el('td', { class: 'num' }, val, el('span', { class: 'bar' }, fill)),
        );
        rows.set(s.id, { tr, swatch, val, fill, v: null });
        return tr;
      }));
      $('site-count').textContent = String(sites.length);
    },

    /** valueOf(id) -> number|null; resort only when the time has settled. */
    update({ valueOf, metric, domain, colors, muted, selectedId, resort }) {
      for (const [id, r] of rows) {
        const v = valueOf(id);
        r.v = v;
        const t = normalise(v, domain);
        const color = colorFor(v, domain, colors) ?? muted;
        r.val.textContent = v == null ? '—' : metric.format(v);
        r.fill.style.width = `${(t ?? 0) * 100}%`;
        r.fill.style.background = color;
        r.swatch.style.background = color;
        r.tr.classList.toggle('is-selected', id === selectedId);
        r.tr.classList.toggle('is-idle', v == null);
      }
      if (resort) {
        const sorted = [...rows.values()].sort((a, b) => (b.v ?? -Infinity) - (a.v ?? -Infinity));
        tbody.append(...sorted.map((r) => r.tr));
      }
    },
  };
}

// ---------- Region × hour heat grid ----------

/**
 * rows: [{ region, values: (number|null)[24] }]
 */
export function renderHeatGrid({ rows, metric, domain, colors, empty, selectedRegion, onPick }) {
  const root = $('heat-grid');
  const tip = el('div', { class: 'heat-tip', hidden: true });
  const grid = el('div', { class: 'heat-cells' });

  for (const row of rows) {
    grid.append(el('div', { class: `heat-label${row.region === selectedRegion ? ' is-active' : ''}` }, regionShort(row.region)));
    row.values.forEach((v, h) => {
      const cell = el('div', {
        class: `heat-cell${v == null ? ' is-empty' : ''}`,
        'data-hour': h,
        'data-region': row.region,
        style: `background:${v == null ? empty : colorFor(v, domain, colors)}`,
      });
      cell._value = v;
      grid.append(cell);
    });
  }
  grid.append(el('div'));
  for (let h = 0; h < 24; h++) grid.append(el('div', { class: 'heat-hour' }, h % 6 === 0 ? String(h).padStart(2, '0') : ''));

  grid.addEventListener('pointermove', (e) => {
    const cell = e.target.closest('.heat-cell');
    if (!cell) { tip.hidden = true; return; }
    const h = Number(cell.dataset.hour);
    const v = cell._value;
    tip.hidden = false;
    tip.textContent = `${regionShort(cell.dataset.region)} · ${String(h).padStart(2, '0')}:00–${String(h + 1).padStart(2, '0')}:00 · ${v == null ? 'no generation' : metric.format(v)}`;
    const r = root.getBoundingClientRect();
    const c = cell.getBoundingClientRect();
    tip.style.left = `${Math.min(r.width - 8, Math.max(8, c.left - r.left + c.width / 2))}px`;
    tip.style.top = `${c.top - r.top}px`;
  });
  grid.addEventListener('pointerleave', () => { tip.hidden = true; });
  grid.addEventListener('click', (e) => {
    const cell = e.target.closest('.heat-cell');
    if (cell) onPick(Number(cell.dataset.hour), cell.dataset.region);
  });

  const scale = el('div', { class: 'heat-scale' },
    el('span', {}, metric.format(domain[0])),
    el('span', { class: 'heat-scale-bar', style: `background:${gradientCss(colors)}` }),
    el('span', {}, metric.format(domain[1])));

  root.replaceChildren(grid, scale, tip);

  return {
    setHour(hour) {
      for (const c of grid.querySelectorAll('.heat-cell.is-now')) c.classList.remove('is-now');
      for (const c of grid.querySelectorAll(`.heat-cell[data-hour="${hour}"]`)) c.classList.add('is-now');
    },
  };
}

// ---------- Detail panel ----------

export function createDetail({ onClose }) {
  const panel = $('detail');
  const body = $('detail-body');
  $('detail-close').addEventListener('click', onClose);
  let state = null;

  return {
    show(site, S, { colors }) {
      const chart = createSeriesChart({
        series: [
          { values: S.actual_mw, color: colors.actual, label: 'Actual', kind: 'area' },
          { values: S.forecast_mw, color: colors.forecast, label: 'Forecast', kind: 'dash' },
        ],
        format: (v) => `${Math.round(v)} MW`,
      });
      const stats = {};
      const stat = (key, label) => {
        stats[key] = el('dd');
        return [el('div', {}, el('dt', {}, label), stats[key])];
      };
      const total = S.dollars_lost.reduce((a, b) => a + b, 0);

      body.replaceChildren(
        el('div', { class: 'detail-head' },
          el('h3', {}, site.name),
          el('div', { class: 'detail-sub' }, `${site.duid} · ${regionShort(site.region)} · ${site.capacity_mw} MW`)),
        el('div', { class: 'detail-time', id: 'detail-time' }),
        el('dl', { class: 'detail-stats' },
          ...stat('actual', 'Actual'), ...stat('forecast', 'Forecast'),
          ...stat('error', 'Forecast error'), ...stat('pred', 'Predictability'),
          ...stat('lost', '$ lost (interval)'), ...stat('lostToday', '$ lost (day to now)'),
          ...stat('ghi', 'Irradiance'), ...stat('wind', 'Wind')),
        el('div', { class: 'detail-section' }, el('h4', {}, 'Output today'), chart.el),
        el('div', { class: 'detail-foot' }, `Modelled $ lost, full day: `, el('b', {}, METRICS.dollars_lost.format(total))),
      );
      panel.hidden = false;
      state = { S, chart, stats };
    },

    hide() {
      panel.hidden = true;
      state = null;
    },

    update(i) {
      if (!state) return;
      const { S, chart, stats } = state;
      let cum = 0;
      for (let k = 0; k <= i; k++) cum += S.dollars_lost[k];
      $('detail-time').textContent = `At ${fmtClock(i)}${S.active[i] ? '' : ' · no generation'}`;
      stats.actual.textContent = `${Math.round(S.actual_mw[i])} MW`;
      stats.forecast.textContent = `${Math.round(S.forecast_mw[i])} MW`;
      stats.error.textContent = METRICS.forecast_error.format(S.forecast_error[i]);
      stats.pred.textContent = S.predictability[i] == null ? '—' : METRICS.predictability.format(S.predictability[i]);
      stats.lost.textContent = METRICS.dollars_lost.format(S.dollars_lost[i]);
      stats.lostToday.textContent = METRICS.dollars_lost.format(cum);
      stats.ghi.textContent = WEATHER.irradiance.format(S.ghi[i]);
      stats.wind.textContent = WEATHER.wind.format(S.wind[i]);
      chart.setCursor(i);
    },
  };
}

export function setNote(text) {
  $('data-note').textContent = text ?? '';
}
