import { METRICS, WEATHER, REGIONS, FUELS, fmtClock, regionShort } from './config.js';
import { gradientCss, rampAt, rgbCss, normalise, colorFor } from './scale.js';
import { createSparkline, createSeriesChart } from './charts.js';
import { WINDOWS, RESAMPLES, DIMS } from './predictability.js';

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

export function renderFuelSelect(current, onChange) {
  const sel = $('fuel-select');
  sel.replaceChildren(...Object.entries(FUELS).map(([id, f]) => el('option', { value: id, selected: id === current }, f.label)));
  sel.addEventListener('change', () => onChange(sel.value));
}

export function setRegionSelect(region) {
  $('region-select').value = region;
}

/**
 * The date box with previous/next day buttons. limits() gives { min, max } (it moves with the
 * clock). onChange(date) is called for a typed or picked date, onStep(±1) for the buttons. Dates
 * outside the limits are ignored: Chrome fires a change for each digit typed into the year, so
 * typing 2026 would otherwise load years 0002, 0020 and 0202 on the way.
 */
export function renderDateInput(current, limits, onChange, onStep) {
  const input = $('date-input');
  input.addEventListener('change', () => {
    const { min, max } = limits();
    if (input.value && input.value >= min && input.value <= max) onChange(input.value);
  });
  input.addEventListener('blur', () => { if (input.value !== input.dataset.date) input.value = input.dataset.date; });
  $('date-prev').addEventListener('click', () => onStep(-1));
  $('date-next').addEventListener('click', () => onStep(1));
  setDate(current, limits());
}

/** Show a date in the date box, and enable the step buttons that stay within { min, max }. */
export function setDate(date, { min, max }) {
  const input = $('date-input');
  input.min = min;
  input.max = max;
  input.dataset.date = date;
  if (input.value !== date) input.value = date;
  $('date-prev').disabled = date <= min;
  $('date-next').disabled = date >= max;
}

/**
 * The predictability method picker. methods: [{ id, label, ok, reason?, failed?, file? }]; ones
 * without data are listed but disabled. For the paper's measures, a row of settings below it:
 * window, resampling and (for PE and WPE) dimension.
 */
export function renderMethodSelect(methods, current, onChange, { settings, onSettings, measure, capsOption = false } = {}) {
  const sel = $('pred-method');
  if (!sel.dataset.wired) {
    sel.addEventListener('change', () => onChange(sel.value));
    sel.dataset.wired = '1';
  }
  const opt = (m) => el('option', { value: m.id, selected: m.id === current, disabled: !m.ok }, m.ok ? m.label : `${m.label} (${m.reason})`);
  const paper = methods.filter((m) => !m.file);
  const fromFile = methods.filter((m) => m.file);
  sel.replaceChildren(
    el('optgroup', { label: 'Karimi-Arpanahi et al. (2023)' }, ...paper.filter((m) => !m.failed).map(opt)),
    el('optgroup', { label: 'Also tested, failed the paper’s test' }, ...paper.filter((m) => m.failed).map(opt)),
    ...(fromFile.length ? [el('optgroup', { label: 'Precomputed (file)' }, ...fromFile.map(opt))] : []),
  );

  const box = $('pred-settings');
  box.hidden = !measure;
  if (!measure) return;
  const pick = (label, key, values, fmt, title) => el('label', { title },
    el('span', {}, label),
    el('select', { onchange: (e) => onSettings({ [key]: Number(e.target.value) }) },
      ...values.map((v) => el('option', { value: v, selected: v === settings[key] }, fmt(v)))));
  box.replaceChildren(...[
    pick('Window', 'window', WINDOWS, (v) => `${v} days`, 'Days of output each score covers, up to the day shown. The paper used 60.'),
    pick('Data', 'resample', RESAMPLES, (v) => `${v} min`, 'Output is averaged to this interval first. The paper found 10 minutes best.'),
    measure.dim ? pick('Dimension', 'dim', DIMS, String, 'Length of the patterns counted. The paper found 6 best.') : null,
    capsOption ? el('label', { class: 'switch method-caps', title: 'The paper asks for output not shaped by curtailment. AEMO flags the intervals where dispatch held a unit below its forecast.' },
      el('input', { type: 'checkbox', checked: settings.skipCapped, onchange: (e) => onSettings({ skipCapped: e.target.checked }) }),
      el('span', { class: 'switch-track' }),
      'Leave out capped intervals') : null,
  ].filter(Boolean));
}

/** lines: [{ text, tone? }], shown under the method picker; tone 'warn' highlights a line. */
export function setPredHint(lines) {
  $('pred-hint').replaceChildren(...lines.filter((l) => l.text).map((l) => el('span', { class: l.tone ? `is-${l.tone}` : null }, l.text)));
}

// ---------- Sidebar controls ----------

const ALWAYS = () => ({ ok: true });

/** availOf(key) -> { ok, reason? }; unavailable metrics are greyed out with the reason. */
export function renderMetricOptions(current, colorsFor, onChange, availOf = ALWAYS) {
  const root = $('metric-options');
  root.replaceChildren(...Object.entries(METRICS).map(([key, m]) => {
    const a = availOf(key);
    return el('label', { class: `choice${a.ok ? '' : ' is-disabled'}`, title: a.ok ? null : a.reason },
      el('input', { type: 'radio', name: 'metric', value: key, checked: key === current, disabled: !a.ok, onchange: () => onChange(key) }),
      el('span', { class: 'choice-chip', style: `background:${gradientCss(colorsFor(m.ramp))}` }),
      el('span', { class: 'choice-text' }, m.label, el('small', {}, a.ok ? (a.hint ?? m.hint) : a.reason)),
    );
  }));
}

export function setMetricOption(key) {
  const input = document.querySelector(`#metric-options input[value="${key}"]`);
  if (input) input.checked = true;
}

/**
 * With `disabledReason`, every layer but Off is greyed out and the reason shown below.
 * Otherwise `note` (if any) is shown below.
 */
export function renderWeatherOptions(current, onChange, disabledReason = null, note = null) {
  $('weather-options').replaceChildren(...Object.entries(WEATHER).map(([key, w]) => {
    const off = Boolean(disabledReason) && key !== 'none';
    return el('label', { class: `seg${off ? ' is-disabled' : ''}`, title: off ? disabledReason : null },
      el('input', { type: 'radio', name: 'weather', value: key, checked: key === current, disabled: off, onchange: () => onChange(key) }),
      el('span', {}, w.label),
    );
  }));
  const text = disabledReason ?? note;
  const p = $('weather-note');
  p.hidden = !text;
  p.textContent = text ?? '';
}

/** The "Where to build" choice. options: [{ id, label, ok, reason? }]; note: text under it. */
export function renderSitingOptions(options, current, onChange, note = '') {
  $('siting-options').replaceChildren(...options.map((o) => el('label', { class: `seg${o.ok ? '' : ' is-disabled'}`, title: o.ok ? null : o.reason },
    el('input', { type: 'radio', name: 'siting', value: o.id, checked: o.id === current, disabled: !o.ok, onchange: () => onChange(o.id) }),
    el('span', {}, o.label),
  )));
  $('siting-note').textContent = note;
}

/**
 * The "Predictability vs error" panel. options: [{ id, label, ok, reason? }] for the y axis; charts:
 * createScatter() elements (one per fuel) under the `axis` label, or none with `message` saying why;
 * note: text under them.
 */
export function renderCompare({ options, current, onChange, charts = [], axis = '', message, note = '' }) {
  $('compare-y').replaceChildren(...options.map((o) => el('label', { class: `seg${o.ok ? '' : ' is-disabled'}`, title: o.ok ? null : o.reason },
    el('input', { type: 'radio', name: 'compare-y', value: o.id, checked: o.id === current, disabled: !o.ok, onchange: () => onChange(o.id) }),
    el('span', {}, o.label),
  )));
  const box = $('compare-chart');
  box.classList.toggle('is-pair', charts.length > 1);
  box.replaceChildren(...(charts.length ? [el('p', { class: 'compare-axis' }, axis), ...charts] : [el('p', { class: 'compare-empty' }, message ?? '')]));
  $('compare-note').textContent = note;
}

// ---------- Legend (on the map) ----------

export function renderLegend({ metric, domain, colors, autoDomain, weather, weatherColors, siting = null, network = false }) {
  const rows = [
    legendRow(metric.label, gradientCss(colors), metric.format(domain[0]), `${metric.format(domain[1])}${autoDomain ? '+' : ''}`),
    el('div', { class: 'legend-shapes' },
      el('span', {}, el('i', { class: 'shape-dot' }), 'Solar'),
      el('span', {}, el('i', { class: 'shape-diamond' }), 'Wind'),
      ...(network ? [el('span', {}, el('i', { class: 'shape-line' }), '110–500 kV')] : [])),
  ];
  if (weather?.ramp) {
    const [a0, a1] = weather.alpha;
    const stops = weatherColors.map((c, k) => {
      const t = k / (weatherColors.length - 1);
      return rgbCss(rampAt(weatherColors, t), a0 + (a1 - a0) * Math.min(1, t / (weather.knee ?? 1)));
    });
    rows.push(legendRow(weather.long, gradientCss(stops), weather.format(weather.domain[0]), weather.format(weather.domain[1])));
  }
  // siting: { title, colors, alpha: [a0, a1], domain, note }
  if (siting) {
    const [a0, a1] = siting.alpha;
    const stops = siting.colors.map((c, k) => {
      const t = k / (siting.colors.length - 1);
      return rgbCss(rampAt(siting.colors, t), a0 + (a1 - a0) * t);
    });
    rows.push(legendRow(siting.title, gradientCss(stops), siting.domain[0].toFixed(2), siting.domain[1].toFixed(2)));
    if (siting.note) rows.push(el('div', { class: 'legend-note' }, siting.note));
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
 * defs: [{ label, color, values, secondary?, metric?, unavailable?, at(i) -> { value, sub } }]
 * Clicking a tile that has `metric` selects that metric. A tile with `unavailable`
 * (a reason) is greyed out and shows the reason instead.
 */
export function buildKpis(defs, { activeMetric, onPickMetric }) {
  const items = defs.map((d) => {
    const off = Boolean(d.unavailable);
    const spark = off
      ? { el: el('div', { class: 'spark' }), setCursor() {} }
      : createSparkline({ values: d.values, secondary: d.secondary, color: d.color, min: d.min, max: d.max });
    const value = el('div', { class: 'kpi-value' });
    const sub = el('div', { class: 'kpi-sub' });
    const pick = Boolean(d.metric) && !off;
    const tile = el(pick ? 'button' : 'div', {
      class: `kpi${pick ? ' kpi-pick' : ''}${off ? ' is-unavailable' : ''}${pick && d.metric === activeMetric ? ' is-active' : ''}`,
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
        const r = x.d.unavailable ? { value: '—', sub: x.d.unavailable } : x.d.at(i);
        x.value.textContent = r.value;
        x.sub.textContent = r.sub;
        x.sub.title = r.sub;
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
        const swatch = el('span', { class: `swatch${s.fuel === 'wind' ? ' is-wind' : ''}` });
        const val = el('span', { class: 'val' });
        const fill = el('span', { class: 'bar-fill' });
        const tr = el('tr', {
          tabindex: '0',
          onclick: () => onSelect(s.id),
          onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(s.id); } },
        },
          el('td', {}, el('div', { class: 'site-name' }, swatch,
            el('span', {}, s.name, el('small', {}, `${regionShort(s.region)} · ${FUELS[s.fuel]?.label ?? s.fuel} · ${s.capacity_mw} MW`)))),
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
export function renderHeatGrid({ rows, metric, domain, colors, empty, selectedRegion, onPick, message = null }) {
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
  root.classList.toggle('is-empty', Boolean(message));
  if (message) root.append(el('div', { class: 'heat-empty' }, message));

  return {
    setHour(hour) {
      for (const c of grid.querySelectorAll('.heat-cell.is-now')) c.classList.remove('is-now');
      for (const c of grid.querySelectorAll(`.heat-cell[data-hour="${hour}"]`)) c.classList.add('is-now');
    },
  };
}

// ---------- Detail panel ----------

/**
 * show(site, S, { colors, labels: { actual, forecast }, stats: [{ label, value(i) }], foot? })
 * The stats differ by mode, so the caller supplies them.
 */
export function createDetail({ onClose }) {
  const panel = $('detail');
  const body = $('detail-body');
  $('detail-close').addEventListener('click', onClose);
  let state = null;

  return {
    show(site, S, { colors, labels, stats, foot = null }) {
      const chart = createSeriesChart({
        series: [
          { values: S.actual_mw, color: colors.actual, label: labels.actual, kind: 'area' },
          { values: S.forecast_mw, color: colors.forecast, label: labels.forecast, kind: 'dash' },
        ],
        format: (v) => `${Math.round(v)} MW`,
      });
      const cells = stats.map((st) => ({ st, dd: el('dd') }));
      const time = el('div', { class: 'detail-time' });

      body.replaceChildren(
        el('div', { class: 'detail-head' },
          el('h3', {}, site.name),
          el('div', { class: 'detail-sub' }, `${site.duid} · ${regionShort(site.region)} · ${FUELS[site.fuel]?.label ?? ''} · ${site.capacity_mw} MW`)),
        time,
        el('dl', { class: 'detail-stats' }, ...cells.map(({ st, dd }) => el('div', {}, el('dt', {}, st.label), dd))),
        el('div', { class: 'detail-section' }, el('h4', {}, 'Output today'), chart.el),
        ...(foot ? [el('div', { class: 'detail-foot' }, foot)] : []),
      );
      panel.hidden = false;
      state = { S, chart, cells, time };
    },

    hide() {
      panel.hidden = true;
      state = null;
    },

    update(i) {
      if (!state) return;
      const { S, chart, cells, time } = state;
      time.textContent = `At ${fmtClock(i)}${S.active[i] ? '' : ' · no generation'}`;
      for (const { st, dd } of cells) dd.textContent = st.value(i);
      chart.setCursor(i);
    },
  };
}

// ---------- Map notice ----------

/** A card over the map when there's nothing to draw. notice: { title, text, action? } | null */
export function renderMapNotice(notice, onAction) {
  const box = $('map-notice');
  if (!notice) { box.hidden = true; return; }
  box.replaceChildren(
    el('div', { class: 'notice-title' }, notice.title),
    el('p', {}, notice.text),
    ...(notice.action ? [el('button', { type: 'button', class: 'btn btn-primary', onclick: onAction }, notice.action)] : []),
  );
  box.hidden = false;
}

export function setNote(text) {
  $('data-note').textContent = text ?? '';
}
