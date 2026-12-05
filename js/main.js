import {
  DEFAULT_METRIC, DEFAULT_WEATHER, DEFAULT_INDEX, METRICS, WEATHER, REGIONS, REGION_ORDER,
  STEPS_PER_DAY, INTERVAL_MIN, fmtClock, fmtMW, regionShort,
} from './config.js';
import { loadSites, loadDay } from './data.js';
import { createMap } from './map.js';
import { MAP_COLORS } from './mapstyle.js';
import { createTimeline } from './timeline.js';
import { rampColors, lineColor, normalise, niceCeil, quantile, colorFor } from './scale.js';
import * as ui from './ui.js';

const state = {
  metric: DEFAULT_METRIC,
  weather: DEFAULT_WEATHER,
  heat: true,
  region: 'ALL',
  date: todayAEST(),
  index: DEFAULT_INDEX,
  selectedId: null,
  sites: [],
  siteById: new Map(),
  day: null,
  domains: {},
  agg: null,
};

let view = null; // map controller, once the basemap has loaded
let kpis = null;
let heatGrid = null;

const table = ui.createSiteTable({ onSelect: select });
const detail = ui.createDetail({ onClose: () => select(null) });
const timeline = createTimeline(document.getElementById('timeline'), {
  onChange: (i, live) => { state.index = i; renderFrame(live); },
});

// ---------- Theme ----------

const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');

function storedTheme() {
  try { return localStorage.getItem('theme'); } catch { return null; }
}

function effectiveTheme() {
  const t = document.documentElement.dataset.theme;
  if (t === 'light' || t === 'dark') return t;
  return darkQuery.matches ? 'dark' : 'light';
}

function setThemePreference(pref) {
  if (pref === 'auto') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = pref;
  try { if (pref === 'auto') localStorage.removeItem('theme'); else localStorage.setItem('theme', pref); } catch { /* ignore */ }
  updateThemeButton(pref);
  onThemeChange();
}

function updateThemeButton(pref) {
  const btn = document.getElementById('theme-toggle');
  btn.textContent = { auto: '◐', light: '☀', dark: '☾' }[pref];
  btn.title = `Theme: ${pref}`;
}

function onThemeChange() {
  view?.setTheme(effectiveTheme());
  ui.renderMetricOptions(state.metric, (r) => rampColors(r, effectiveTheme()), setMetric);
  applyMetricStyle();
  rebuildViews();
  renderFrame(false);
}

// ---------- Derived data ----------

const visibleSites = () => (state.region === 'ALL' ? state.sites : state.sites.filter((s) => s.region === state.region));

/** A site's value for a metric at interval i; null when the site isn't generating. */
function valueAt(S, metric, i) {
  return S.active[i] ? S[metric][i] : null;
}

function computeDomains() {
  const out = {};
  for (const [key, m] of Object.entries(METRICS)) {
    if (m.domain !== 'auto') { out[key] = m.domain; continue; }
    const vals = [];
    for (const S of state.day.series.values()) for (let i = 0; i < STEPS_PER_DAY; i++) if (S.active[i]) vals.push(S[key][i]);
    out[key] = [0, niceCeil(quantile(vals, 0.98))];
  }
  return out;
}

/** Totals and capacity-weighted means across the given sites, per interval. */
function aggregate(sites) {
  const n = STEPS_PER_DAY;
  const a = {
    actual: new Float32Array(n), forecast: new Float32Array(n), dollars: new Float32Array(n), cum: new Float32Array(n),
    fe: new Array(n).fill(null), pred: new Array(n).fill(null),
  };
  for (let i = 0; i < n; i++) {
    let feSum = 0; let feCap = 0; let pSum = 0; let pCap = 0;
    for (const s of sites) {
      const S = state.day.series.get(s.id);
      a.actual[i] += S.actual_mw[i];
      a.forecast[i] += S.forecast_mw[i];
      a.dollars[i] += S.dollars_lost[i];
      if (S.active[i]) { feSum += S.forecast_error[i] * s.capacity_mw; feCap += s.capacity_mw; }
      if (S.predictability[i] != null) { pSum += S.predictability[i] * s.capacity_mw; pCap += s.capacity_mw; }
    }
    a.cum[i] = (i ? a.cum[i - 1] : 0) + a.dollars[i];
    if (feCap) a.fe[i] = feSum / feCap;
    if (pCap) a.pred[i] = pSum / pCap;
  }
  return a;
}

/** Region × hour aggregates for the heat grid. */
function hourlyRows(metric) {
  const m = METRICS[metric];
  const per = 60 / INTERVAL_MIN;
  const rows = [];
  for (const region of REGION_ORDER) {
    const rs = state.sites.filter((s) => s.region === region);
    if (!rs.length) continue;
    const values = Array.from({ length: 24 }, (_, h) => {
      let sum = 0; let w = 0; let any = false;
      for (let i = h * per; i < (h + 1) * per; i++) {
        for (const s of rs) {
          const v = valueAt(state.day.series.get(s.id), metric, i);
          if (v == null) continue;
          any = true;
          if (m.hourly === 'sum') sum += v;
          else { sum += v * s.capacity_mw; w += s.capacity_mw; }
        }
      }
      if (!any) return null;
      return m.hourly === 'sum' ? sum : sum / w;
    });
    rows.push({ region, values });
  }
  return rows;
}

// ---------- Views ----------

function applyMetricStyle() {
  view?.setSiteStyle(rampColors(METRICS[state.metric].ramp, effectiveTheme()), effectiveTheme());
}

function kpiDefs(agg, theme) {
  const fe = METRICS.forecast_error.format;
  const pr = METRICS.predictability.format;
  const aud = METRICS.dollars_lost.format;
  return [
    {
      label: 'Solar output', color: lineColor('gold', theme), values: agg.actual, secondary: agg.forecast,
      at: (i) => ({ value: fmtMW(agg.actual[i]), sub: `Forecast ${fmtMW(agg.forecast[i])}` }),
    },
    {
      label: 'Forecast error', metric: 'forecast_error', color: lineColor('magenta', theme), values: agg.fe, min: 0,
      at: (i) => ({ value: agg.fe[i] == null ? '—' : fe(agg.fe[i]), sub: 'Capacity-weighted' }),
    },
    {
      label: 'Predictability', metric: 'predictability', color: lineColor('blue', theme), values: agg.pred, min: 0, max: 1,
      at: (i) => ({ value: agg.pred[i] == null ? '—' : pr(agg.pred[i]), sub: 'Capacity-weighted, last hour' }),
    },
    {
      label: 'Modelled $ lost', metric: 'dollars_lost', color: lineColor('orange', theme), values: agg.cum, min: 0,
      at: (i) => ({ value: aud(agg.cum[i]), sub: `Day to ${fmtClock(i)} · +${aud(agg.dollars[i])} now` }),
    },
  ];
}

function renderLegend(theme) {
  const m = METRICS[state.metric];
  const w = WEATHER[state.weather];
  ui.renderLegend({
    metric: m,
    domain: state.domains[state.metric],
    colors: rampColors(m.ramp, theme),
    autoDomain: m.domain === 'auto',
    weather: w.ramp ? w : null,
    weatherColors: w.ramp ? rampColors(w.ramp, theme) : null,
  });
}

function buildHeatGrid(theme) {
  const m = METRICS[state.metric];
  const rows = hourlyRows(state.metric);
  let max = 0;
  for (const r of rows) for (const v of r.values) if (v != null && v > max) max = v;
  heatGrid = ui.renderHeatGrid({
    rows,
    metric: m,
    domain: m.hourlyDomain === 'fixed' ? m.domain : [0, niceCeil(max)],
    colors: rampColors(m.ramp, theme),
    empty: 'var(--surface-2)',
    selectedRegion: state.region,
    onPick: (hour) => jumpTo(hour * (60 / INTERVAL_MIN)),
  });
  document.getElementById('heat-title').textContent = `${m.label} by hour`;
}

/** Rebuild everything that depends on day, region, metric or theme. */
function rebuildViews() {
  if (!state.day) return;
  const theme = effectiveTheme();
  const sites = visibleSites();
  state.agg = aggregate(sites);
  timeline.setSeries(state.agg.actual, state.agg.forecast);
  kpis = ui.buildKpis(kpiDefs(state.agg, theme), { activeMetric: state.metric, onPickMetric: setMetric });
  table.build(sites);
  buildHeatGrid(theme);
  renderLegend(theme);
  document.getElementById('metric-col-head').textContent = METRICS[state.metric].label;
  if (state.selectedId) showDetail();
}

function siteFeatures(i, domain) {
  return {
    type: 'FeatureCollection',
    features: state.sites.map((s) => {
      const S = state.day.series.get(s.id);
      return {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: s.lnglat },
        properties: {
          id: s.id,
          cap: s.capacity_mw,
          active: Boolean(S.active[i]),
          norm: normalise(valueAt(S, state.metric, i), domain) ?? 0,
          dim: state.region !== 'ALL' && s.region !== state.region,
        },
      };
    }),
  };
}

/** Per-interval update. live = dragging/playing (skip table re-sort). */
function renderFrame(live = false) {
  if (!state.day) return;
  const i = state.index;
  const theme = effectiveTheme();
  const m = METRICS[state.metric];
  const domain = state.domains[state.metric];

  if (view) {
    view.setSites(siteFeatures(i, domain));
    const w = WEATHER[state.weather];
    view.setWeather(w.ramp ? w : null, w.ramp ? state.day.grid.frame(state.weather, i) : null, state.day.grid.spec, theme);
  }
  kpis?.update(i);
  table.update({
    valueOf: (id) => valueAt(state.day.series.get(id), state.metric, i),
    metric: m,
    domain,
    colors: rampColors(m.ramp, theme),
    muted: MAP_COLORS[theme].siteMuted,
    selectedId: state.selectedId,
    resort: !live,
  });
  heatGrid?.setHour(Math.floor((i * INTERVAL_MIN) / 60));
  detail.update(i);
  document.getElementById('table-time').textContent = `at ${fmtClock(i)}`;
}

function showDetail() {
  const site = state.siteById.get(state.selectedId);
  if (!site) return;
  const theme = effectiveTheme();
  detail.show(site, state.day.series.get(site.id), {
    colors: { actual: lineColor('gold', theme), forecast: theme === 'dark' ? '#b4c3e0' : '#55657f' },
  });
  detail.update(state.index);
}

function popupHtml(id) {
  const s = state.siteById.get(id);
  const S = state.day?.series.get(id);
  if (!s || !S) return '';
  const i = state.index;
  const m = METRICS[state.metric];
  const v = valueAt(S, state.metric, i);
  const chip = colorFor(v, state.domains[state.metric], rampColors(m.ramp, effectiveTheme())) ?? 'transparent';
  const row = (k, val) => `<div class="pop-row"><span>${k}</span><b>${val}</b></div>`;
  return `
    <div class="pop-title">${esc(s.name)}</div>
    <div class="pop-sub">${esc(regionShort(s.region))} · ${s.capacity_mw} MW · ${fmtClock(i)}</div>
    <div class="pop-hero"><span class="pop-chip" style="background:${chip}"></span><span>${esc(m.label)}</span><b>${v == null ? 'Not generating' : esc(m.format(v))}</b></div>
    ${row('Actual', fmtMW(S.actual_mw[i]))}
    ${row('Forecast', fmtMW(S.forecast_mw[i]))}
    ${row('Irradiance', WEATHER.irradiance.format(S.ghi[i]))}
    ${row('Wind', WEATHER.wind.format(S.wind[i]))}`;
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---------- Actions ----------

function select(id) {
  state.selectedId = id && state.selectedId !== id ? id : null;
  view?.setSelected(state.selectedId);
  if (state.selectedId) showDetail();
  else detail.hide();
  renderFrame(true);
}

function setMetric(key) {
  if (key === state.metric) return;
  state.metric = key;
  ui.setMetricOption(key);
  applyMetricStyle();
  rebuildViews();
  renderFrame(false);
}

function setWeather(key) {
  state.weather = key;
  renderLegend(effectiveTheme());
  renderFrame(true);
}

function jumpTo(i) {
  timeline.setIndex(i);
  state.index = timeline.getIndex();
  renderFrame(false);
}

function mapPadding() {
  const tl = document.getElementById('timeline').offsetHeight || 96;
  const narrow = window.innerWidth < 720;
  return { top: narrow ? 72 : 32, bottom: tl + 28, left: narrow ? 16 : 32, right: narrow ? 16 : 64 };
}

async function loadDayData() {
  state.day = await loadDay(state.date, state.sites);
  state.domains = computeDomains();
  rebuildViews();
  renderFrame(false);
}

function todayAEST() {
  return new Date(Date.now() + 10 * 3600e3).toISOString().slice(0, 10);
}

// ---------- Boot ----------

async function boot() {
  ui.renderRegionSelect(state.region, (r) => {
    state.region = r;
    view?.fitRegion(REGIONS[r].bounds, mapPadding());
    rebuildViews();
    renderFrame(false);
  });
  ui.renderDateInput(state.date, (d) => { state.date = d; loadDayData(); });
  ui.renderMetricOptions(state.metric, (r) => rampColors(r, effectiveTheme()), setMetric);
  ui.renderWeatherOptions(state.weather, setWeather);

  document.getElementById('heat-toggle').addEventListener('change', (e) => {
    state.heat = e.target.checked;
    view?.setHeat(state.heat);
  });

  updateThemeButton(storedTheme() ?? 'auto');
  document.getElementById('theme-toggle').addEventListener('click', () => {
    const order = ['auto', 'light', 'dark'];
    setThemePreference(order[(order.indexOf(storedTheme() ?? 'auto') + 1) % order.length]);
  });
  darkQuery.addEventListener('change', onThemeChange);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.selectedId) select(null);
    if (e.key === ' ' && !e.target.closest('input, select, textarea, button, [role="slider"], tr')) {
      e.preventDefault();
      timeline.toggle();
    }
  });

  timeline.setIndex(state.index);

  createMap(document.getElementById('map'), { theme: effectiveTheme(), padding: mapPadding(), onSelect: select })
    .then((v) => {
      view = v;
      view.setPopupRenderer(popupHtml);
      view.setHeat(state.heat);
      view.setSelected(state.selectedId);
      applyMetricStyle();
      renderFrame(false);
      document.getElementById('map').classList.add('is-ready');
    });

  const { sites, meta } = await loadSites();
  state.sites = sites;
  state.siteById = new Map(sites.map((s) => [s.id, s]));
  document.getElementById('sample-pill').hidden = !meta.sample;
  ui.setNote(meta.note);
  await loadDayData();
}

boot().catch((err) => {
  console.error(err);
  ui.setNote('Could not load data. If you opened index.html directly, serve the folder over HTTP instead (see README).');
});
