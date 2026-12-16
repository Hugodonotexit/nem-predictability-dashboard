import {
  DEFAULT_METRIC, DEFAULT_WEATHER, DEFAULT_INDEX, METRICS, METRIC_FALLBACK, WEATHER, REGIONS, REGION_ORDER, FUELS,
  INTERCONNECTORS, STEPS_PER_DAY, INTERVAL_MIN, fmtClock, fmtMW, fmtPrice, fmtDay, regionShort, isNum, show,
  todayAEST, addDays, dayStartMs, priceColor, SITING,
} from './config.js';
import { getRuntime, loadSites, loadNetwork, createDemoSource, createLiveSource } from './data.js';
import {
  listMethods, applyFileMethod, clearScores, scoreSites, fillScores, describe, caution, MEASURES, DEFAULT_METHOD, DEFAULT_SETTINGS,
  WINDOWS, RESAMPLES, DIMS, rankCorrelation,
} from './predictability.js';
import { createScatter } from './charts.js';
import { createMap } from './map.js';
import { MAP_COLORS } from './mapstyle.js';
import { createTimeline } from './timeline.js';
import { rampColors, lineColor, normalise, niceCeil, quantile, colorFor } from './scale.js';
import { createSourcePanel } from './sourcepanel.js';
import { loadSiting, scoreAt, capacityFactorAt, shareBelow, nearestLine, nearestSite } from './siting.js';
import * as ui from './ui.js';

const state = {
  mode: 'demo',
  metricPref: DEFAULT_METRIC, // what the user picked
  metric: DEFAULT_METRIC,     // what's shown: metricPref, or a fallback while it has no data
  predPref: DEFAULT_METHOD,   // likewise for the predictability method
  pred: DEFAULT_METHOD,
  predSettings: { ...DEFAULT_SETTINGS }, // window (days), resample (minutes), dim
  compareY: 'error',          // what the "Predictability vs error" panel plots scores against
  weather: DEFAULT_WEATHER,
  siting: 'off',              // "Where to build" layer: solar | wind | off (shown instead of weather)
  heat: true,
  layers: { network: true, prices: true, flows: true },
  region: 'ALL',
  fuel: 'all',
  date: todayAEST(),
  index: DEFAULT_INDEX,
  selectedId: null,
  sites: [],
  siteById: new Map(),
  sitesMeta: {},
  network: null,
  day: null,
  domains: {},
  agg: null,
};

let source = null;      // demo or live data source (data.js)
let panel = null;       // Solcast dialog (live mode)
let view = null;        // map controller, once the basemap has loaded
let kpis = null;
let heatGrid = null;
let compareCharts = []; // the "Predictability vs error" scatters, one per fuel
let siting;             // data/siting.json once loaded (null if it isn't there); undefined while loading
let loadToken = 0;
let predToken = 0;
const scoreCache = new Map(); // finished days: settings key -> { scores, info }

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
  paintSiting();
  renderMetricOptions();
  applyMetricStyle();
  rebuildViews();
  renderFrame(false);
}

// ---------- Predictability choice (kept across visits: a long window means a big first download) ----------

const PRED_KEY = 'predictability';

function loadPredChoice() {
  try {
    const saved = JSON.parse(localStorage.getItem(PRED_KEY) ?? 'null');
    if (!saved) return;
    if (typeof saved.method === 'string') state.predPref = state.pred = saved.method;
    if (COMPARE[saved.compare]) state.compareY = saved.compare;
    const s = saved.settings ?? {};
    const pickFrom = (list, v, d) => (list.includes(v) ? v : d);
    state.predSettings = {
      window: pickFrom(WINDOWS, s.window, DEFAULT_SETTINGS.window),
      resample: pickFrom(RESAMPLES, s.resample, DEFAULT_SETTINGS.resample),
      dim: pickFrom(DIMS, s.dim, DEFAULT_SETTINGS.dim),
      skipCapped: typeof s.skipCapped === 'boolean' ? s.skipCapped : DEFAULT_SETTINGS.skipCapped,
    };
  } catch { /* ignore */ }
}

function savePredChoice() {
  try { localStorage.setItem(PRED_KEY, JSON.stringify({ method: state.predPref, settings: state.predSettings, compare: state.compareY })); } catch { /* ignore */ }
}

// ---------- Availability ----------

const live = () => state.mode === 'live';
/** { ok, reason? } for a metric or feature on the loaded day. */
const avail = (key) => state.day?.avail?.[key] ?? { ok: true };
const unavailable = (key) => (avail(key).ok ? null : avail(key).reason);

/** Show the user's metric if the day has it, else the first one that has data. */
function resolveMetric() {
  const next = avail(state.metricPref).ok ? state.metricPref
    : (METRIC_FALLBACK.find((k) => avail(k).ok) ?? state.metricPref);
  if (next !== state.metric) {
    state.metric = next;
    applyMetricStyle();
  }
  renderMetricOptions();
}

function renderMetricOptions() {
  ui.renderMetricOptions(state.metric, (r) => rampColors(r, effectiveTheme()), setMetric, avail);
}

/**
 * Scores every site with the chosen predictability method, or the first one with data. File
 * methods apply at once; the paper's measures load the window's output history and compute in
 * the background, then redraw.
 */
function applyPredictability() {
  const token = ++predToken;
  const day = state.day;
  const methods = listMethods(day);
  const pref = methods.find((m) => m.id === state.predPref);
  const pick = pref?.ok ? pref : methods.find((m) => m.ok);
  state.pred = pick?.id ?? state.predPref;
  const settings = state.predSettings;
  ui.renderMethodSelect(methods, state.pred, setPredMethod, { settings, onSettings: setPredSettings, measure: MEASURES[state.pred], capsOption: live() });

  if (!pick) {
    clearScores(day);
    setPredAvail(day, { ok: false, reason: pref?.reason ?? 'No method has data for this day' });
    return;
  }
  if (pick.file) {
    const any = applyFileMethod(day, state.sites, pick.id);
    setPredAvail(day, any ? { ok: true, hint: `${pick.label}: 0–1, higher is easier to predict` } : { ok: false, reason: `${pick.label}: no scores for this day` });
    ui.setPredHint([{ text: any ? pick.hint : `${pick.label}: no scores for this day` }]);
    return;
  }
  const key = `${state.mode}|${day.date}|${pick.id}|${settings.window}|${settings.resample}|${settings.dim}|${settings.skipCapped}`;
  const cached = scoreCache.get(key);
  if (cached) {
    finishScores(day, pick, settings, cached.scores, cached.info);
    return;
  }
  clearScores(day);
  setPredAvail(day, { ok: false, reason: 'Measuring…' });
  ui.setPredHint([{ text: 'Measuring…' }]);
  measure(token, day, pick, { ...settings }, key);
}

function setPredAvail(day, a) {
  day.avail.predictability = a;
  if (a.ok === false) ui.setPredHint([{ text: a.reason }]);
}

async function measure(token, day, pick, settings, key) {
  const stale = () => token !== predToken || state.day !== day;
  const progress = (text) => {
    if (stale()) return;
    day.avail.predictability = { ok: false, reason: text };
    ui.setPredHint([{ text }]);
    renderMetricOptions();
  };
  try {
    const n = settings.window - 1;
    progress(`Loading ${n} days of output…`);
    const history = await source.history(day.date, n, state.sites, (done, total) => progress(`Loading output: ${done} of ${total} days`), stale);
    if (!history || stale()) return;
    progress(`Computing ${pick.short}…`);
    const scores = await scoreSites(day, state.sites, pick.id, settings, history, {
      onProgress: (k, total) => progress(`Computing ${pick.short}: ${k} of ${total} sites`), stale,
    });
    if (!scores || stale()) return;
    const info = { days: history.days.length, missing: history.missing, uncapped: history.uncapped, error: history.error };
    if (day.complete && history.final) {
      scoreCache.set(key, { scores, info });
      if (scoreCache.size > 24) scoreCache.delete(scoreCache.keys().next().value);
    }
    finishScores(day, pick, settings, scores, info);
  } catch (err) {
    if (stale()) return;
    console.error(err);
    setPredAvail(day, { ok: false, reason: `Couldn’t load output history: ${err.message}` });
  }
  if (stale()) return;
  state.domains = computeDomains();
  resolveMetric();
  rebuildViews();
  renderFrame(false);
}

/** Puts finished scores on the day and says what they are. */
function finishScores(day, pick, settings, scores, info) {
  const n = fillScores(day, state.sites, scores);
  const lines = [{ text: describe(pick.id, settings) }, { text: pick.hint }];
  const warn = caution(pick.id, settings);
  if (warn) lines.push({ text: warn, tone: 'warn' });
  const notes = [];
  if (live() && settings.skipCapped) {
    notes.push('Intervals where dispatch capped a site are left out.');
    if (info.uncapped) notes.push(`Caps weren’t published for ${info.uncapped} of the earlier days, so all their output is used.`);
    if (day.date === todayAEST()) notes.push('Today’s caps are published tomorrow morning.');
  } else if (live()) {
    notes.push('Capped intervals are included, so scores partly reflect dispatch, not just the weather.');
  }
  if (info.missing) notes.push(`${info.missing} of the ${info.days} earlier days have no output data.`);
  if (info.error) notes.push(`Some days couldn’t be loaded: ${info.error}.`);
  const reasons = [...scores.values()].filter((r) => r.reason);
  const capped = reasons.filter((r) => r.capped).length;
  const sitesText = (k) => (k === 1 ? '1 site' : `${k} sites`);
  if (n && capped) notes.push(`${sitesText(capped)} ${capped === 1 ? 'was' : 'were'} capped too often for a score; switch off “Leave out capped intervals” to include them.`);
  if (n && reasons.length > capped) notes.push(`${sitesText(reasons.length - capped)} ${reasons.length - capped === 1 ? 'has' : 'have'} too little output data in the window.`);
  if (notes.length) lines.push({ text: notes.join(' ') });
  if (n) {
    const what = pick.id === 'sae' ? 'e^−SampEn' : `1 − ${pick.short}`;
    day.avail.predictability = { ok: true, hint: `${what} over ${settings.window} days; higher is easier to predict` };
    ui.setPredHint(lines);
  } else {
    const reason = [...scores.values()].find((r) => r.reason)?.reason ?? 'No site has enough output in the window';
    setPredAvail(day, { ok: false, reason });
  }
}

function setPredSettings(patch) {
  state.predSettings = { ...state.predSettings, ...patch };
  savePredChoice();
  applyPredictability();
  state.domains = computeDomains();
  resolveMetric();
  rebuildViews();
  renderFrame(false);
}

/** The weather layer actually drawn: the user's pick if the day has a grid, else none. */
const weatherShown = () => (avail('weather').ok && state.day?.grid ? state.weather : 'none');

function renderWeatherOptions() {
  const a = avail('weather');
  ui.renderWeatherOptions(a.ok ? state.weather : 'none', setWeather, a.ok ? null : `Weather layers: ${a.reason}.`, a.ok ? a.hint : null);
}

// ---------- Derived data ----------

const inFuel = (s) => state.fuel === 'all' || s.fuel === state.fuel;
const fuelSites = () => state.sites.filter(inFuel);
const visibleSites = () => fuelSites().filter((s) => state.region === 'ALL' || s.region === state.region);

/** A site's value for a metric at interval i; null when it isn't generating or there's no data. */
function valueAt(S, metric, i) {
  const v = S[metric][i];
  return S.active[i] && isNum(v) ? v : null;
}

function computeDomains() {
  const out = {};
  for (const [key, m] of Object.entries(METRICS)) {
    if (Array.isArray(m.domain)) { out[key] = m.domain; continue; }
    const vals = [];
    for (const S of state.day.series.values()) {
      for (let i = 0; i < STEPS_PER_DAY; i++) { const v = valueAt(S, key, i); if (v != null) vals.push(v); }
    }
    if (m.domain === 'range') {
      // The spread across sites, rounded out to 0.05: scores bunch together, and a 0–1 scale would hide the differences.
      if (!vals.length) { out[key] = [0, 1]; continue; }
      let lo = Math.floor(quantile(vals, 0.02) * 20) / 20;
      let hi = Math.ceil(quantile(vals, 0.98) * 20) / 20;
      if (hi - lo < 0.1) { lo = Math.max(0, lo - 0.05); hi = Math.min(1, hi + 0.05); }
      out[key] = [lo, hi];
      continue;
    }
    out[key] = [0, niceCeil(quantile(vals, 0.98)) || 1];
  }
  return out;
}

/** Totals and capacity-weighted means across the given sites, per interval. Gaps are NaN/null. */
function aggregate(sites) {
  const n = STEPS_PER_DAY;
  const nan = () => new Float32Array(n).fill(NaN);
  const a = {
    actual: nan(), forecast: nan(), dollars: nan(), cum: nan(), nActual: new Uint16Array(n),
    fe: new Array(n).fill(null), pred: new Array(n).fill(null), nSites: sites.length,
    price: nan(), demand: nan(), nCapped: new Uint16Array(n),
  };
  for (let i = 0; i < n; i++) {
    let act = 0; let nAct = 0; let fc = 0; let nFc = 0; let usd = 0; let nUsd = 0;
    let feSum = 0; let feCap = 0; let pSum = 0; let pCap = 0;
    for (const s of sites) {
      const S = state.day.series.get(s.id);
      if (S.curtailed?.[i]) a.nCapped[i]++;
      if (isNum(S.actual_mw[i])) { act += S.actual_mw[i]; nAct++; }
      if (isNum(S.forecast_mw[i])) { fc += S.forecast_mw[i]; nFc++; }
      if (isNum(S.dollars_lost[i])) { usd += S.dollars_lost[i]; nUsd++; }
      const fe = valueAt(S, 'forecast_error', i);
      if (fe != null) { feSum += fe * s.capacity_mw; feCap += s.capacity_mw; }
      if (S.predictability[i] != null) { pSum += S.predictability[i] * s.capacity_mw; pCap += s.capacity_mw; }
    }
    if (nAct) a.actual[i] = act;
    if (nFc) a.forecast[i] = fc;
    a.nActual[i] = nAct;
    if (nUsd) a.dollars[i] = usd;
    const prev = i ? a.cum[i - 1] : NaN;
    a.cum[i] = nUsd ? (isNum(prev) ? prev : 0) + usd : prev;
    if (feCap) a.fe[i] = feSum / feCap;
    if (pCap) a.pred[i] = pSum / pCap;
  }

  // Price: the selected region's, or the demand-weighted NEM average.
  const regions = state.day.market?.regions ?? {};
  const ids = state.region === 'ALL' ? REGION_ORDER : [state.region];
  for (let i = 0; i < n; i++) {
    let pd = 0; let d = 0;
    for (const id of ids) {
      const p = regions[id]?.price?.[i];
      const dm = regions[id]?.demand?.[i];
      if (isNum(p) && isNum(dm)) { pd += p * dm; d += dm; }
    }
    if (d) { a.price[i] = pd / d; a.demand[i] = d; }
  }
  return a;
}

/** Region × hour aggregates for the heat grid. */
function hourlyRows(metric) {
  const m = METRICS[metric];
  const per = 60 / INTERVAL_MIN;
  const rows = [];
  for (const region of REGION_ORDER) {
    const rs = fuelSites().filter((s) => s.region === region);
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

const neutral = (theme) => (theme === 'dark' ? '#b4c3e0' : '#55657f');

function kpiDefs(agg, theme) {
  const fe = METRICS.forecast_error.format;
  const pr = METRICS.predictability.format;
  const aud = METRICS.dollars_lost.format;
  const coverage = (i) => (agg.nActual[i] && agg.nActual[i] < agg.nSites ? `${agg.nActual[i]} of ${agg.nSites} sites · ` : '');
  const src = state.day.sources ?? {};
  const fuelLabel = FUELS[state.fuel].label;
  const allRegions = state.region === 'ALL';
  return [
    {
      label: `${fuelLabel} output`,
      color: lineColor('gold', theme), values: agg.actual, secondary: agg.forecast, unavailable: unavailable('output'),
      at: (i) => ({
        value: fmtMW(agg.actual[i]),
        sub: `${coverage(i)}${isNum(agg.forecast[i]) ? `Forecast ${fmtMW(agg.forecast[i])}` : 'No forecast'}`
          + `${agg.nCapped[i] ? ` · ${agg.nCapped[i]} capped` : ''}`,
      }),
    },
    {
      label: 'Forecast error', metric: 'forecast_error', color: lineColor('magenta', theme), values: agg.fe, min: 0,
      unavailable: unavailable('forecast_error'),
      at: (i) => ({ value: show(agg.fe[i], fe), sub: `Capacity-weighted${live() && src.forecast ? ` · vs ${src.forecast}` : ''}` }),
    },
    {
      label: 'Predictability', metric: 'predictability', color: lineColor('blue', theme), values: agg.pred, min: 0, max: 1,
      unavailable: unavailable('predictability'),
      at: (i) => ({ value: show(agg.pred[i], pr), sub: predLabel() }),
    },
    {
      label: 'Modelled $ lost', metric: 'dollars_lost', color: lineColor('orange', theme), values: agg.cum, min: 0,
      unavailable: unavailable('dollars_lost'),
      at: (i) => ({
        value: show(agg.cum[i], aud),
        sub: `Day to ${fmtClock(i)}${isNum(agg.dollars[i]) ? ` · +${show(agg.dollars[i], aud)} now` : ''}`,
      }),
    },
    {
      label: allRegions ? 'NEM price' : `${regionShort(state.region)} price`,
      color: neutral(theme), values: agg.price, unavailable: unavailable('prices'),
      at: (i) => ({
        value: show(agg.price[i], fmtPrice),
        sub: `${allRegions ? 'Demand-weighted' : '$/MWh'} · ${fmtMW(agg.demand[i])}`,
      }),
    },
  ];
}

/** The method behind the scores, briefly: "WPE · 60 days", or a file method's label. */
function predLabel() {
  const m = MEASURES[state.pred];
  if (m) return `${m.short} · ${state.predSettings.window} days${m.dim ? ` · d ${state.predSettings.dim}` : ''}`;
  return listMethods(state.day).find((x) => x.id === state.pred)?.label ?? '';
}

function renderLegend(theme) {
  const m = METRICS[state.metric];
  const w = WEATHER[weatherShown()];
  const showWeather = Boolean(w.ramp);
  ui.renderLegend({
    metric: m,
    domain: state.domains[state.metric] ?? m.domain,
    colors: rampColors(m.ramp, theme),
    autoDomain: m.domain === 'auto',
    weather: showWeather ? w : null,
    weatherColors: showWeather ? rampColors(w.ramp, theme) : null,
    siting: sitingLegend(theme),
    network: state.layers.network && Boolean(state.network),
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
    domain: m.hourlyDomain === 'fixed' ? (state.domains[state.metric] ?? m.domain) : [0, niceCeil(max) || 1],
    colors: rampColors(m.ramp, theme),
    empty: 'var(--surface-2)',
    selectedRegion: state.region,
    onPick: (hour) => jumpTo(hour * (60 / INTERVAL_MIN)),
    message: avail(state.metric).ok ? null : avail(state.metric).reason,
  });
  document.getElementById('heat-title').textContent = `${m.label} by hour`;
}

// ---------- Predictability vs error ----------

// What the scatter plots each site's score against: its forecast error, or its modelled $ lost,
// over the same window as the score (js/predictability.js windowErrors).
const COMPARE = {
  error: { label: 'Forecast error', what: 'forecast error', axis: 'Forecast error, % of capacity', key: 'error', format: (v) => `${v.toFixed(1)}%` },
  usd: { label: '$ lost per MW', what: 'modelled $ lost per MW of capacity', axis: '$ lost per MW of capacity, per day', key: 'usdPerMw', format: (v) => `$${Math.round(v).toLocaleString()}` },
};
const FUEL_COLOR = { solar: 'gold', wind: 'aqua' };

/** A y range for a scatter: the 2nd to 98th percentile, widened to round steps (not from 0, so a narrow spread still shows its trend). */
function scatterRange(values) {
  const lo = quantile(values, 0.02);
  const hi = quantile(values, 0.98);
  const raw = (hi - lo) / 4 || Math.abs(hi) / 4 || 1;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw);
  const y0 = Math.max(0, Math.floor(lo / step) * step);
  const y1 = Math.ceil(hi / step) * step;
  return [y0, y1 > y0 ? y1 : y0 + step];
}

function buildCompare(theme) {
  const c = COMPARE[state.compareY];
  const sites = visibleSites();
  const points = [];
  let anyUsd = false;
  for (const s of sites) {
    const S = state.day.series.get(s.id);
    const e = S?.window_errors;
    if (isNum(e?.usdPerMw)) anyUsd = true;
    const score = S?.predictability?.find((v) => v != null);
    const y = e?.[c.key];
    if (score != null && isNum(y)) points.push({ id: s.id, x: score, y, group: s.fuel, label: s.name });
  }
  const measured = Boolean(MEASURES[state.pred]);
  const options = [
    { id: 'error', label: COMPARE.error.label, ok: true },
    { id: 'usd', label: COMPARE.usd.label, ok: anyUsd || !points.length, reason: 'Needs regional prices for the window' },
  ];
  const onChange = (id) => { state.compareY = id; savePredChoice(); buildCompare(effectiveTheme()); };
  const days = state.predSettings.window;
  compareCharts = [];
  if (points.length < 3) {
    const p = avail('predictability');
    ui.renderCompare({
      options, current: state.compareY, onChange,
      message: !measured ? 'Compares the paper’s measures only: a file’s scores come with no window to compare over.'
        : !p.ok ? p.reason
          : 'Too few sites with both a score and AEMO forecasts over the window.',
    });
    return;
  }

  // One chart per fuel, each on its own scales: solar and wind errors can differ several-fold,
  // which on a shared axis would flatten the smaller one's trend.
  for (const fuel of ['solar', 'wind']) {
    const pts = points.filter((p) => p.group === fuel);
    if (pts.length < 3) continue;
    const color = lineColor(FUEL_COLOR[fuel], theme);
    const rho = rankCorrelation(pts.map((p) => p.x), pts.map((p) => p.y));
    const xs = pts.map((p) => p.x);
    let x0 = Math.floor(Math.min(...xs) * 20) / 20;
    let x1 = Math.ceil(Math.max(...xs) * 20) / 20;
    if (x1 - x0 < 0.1) { x0 = Math.max(0, x0 - 0.05); x1 = Math.min(1, x1 + 0.05); }
    const yDomain = scatterRange(pts.map((p) => p.y));
    compareCharts.push(createScatter({
      points: pts,
      groups: { [fuel]: { color, label: FUELS[fuel].label } },
      x: { domain: [x0, x1], format: (v) => v.toFixed(2), label: `Predictability (${MEASURES[state.pred].short}) →` },
      y: { domain: yDomain, format: c.format, label: c.axis },
      caption: { color, text: `${FUELS[fuel].label}${rho == null ? '' : ` · ρ ${rho < 0 ? '−' : '+'}${Math.abs(rho).toFixed(2)}`} · ${pts.length} farms` },
      selectedId: state.selectedId,
      onPick: select,
    }));
  }
  ui.renderCompare({
    options, current: state.compareY, onChange, charts: compareCharts.map((ch) => ch.el), axis: `${c.axis}, against predictability`,
    note: `Each dot is a farm: its score, and its ${c.what} over the same ${days} days`
      + `${live() ? ', capped intervals left out' : ''}. ρ is the rank correlation: below 0, the more predictable farms had smaller errors. `
      + 'The paper found WPE and forecast errors went together at 0.6 or more.',
  });
}

/** Rebuild everything that depends on day, region, fuel, metric or theme. */
function rebuildViews() {
  if (!state.day) return;
  const theme = effectiveTheme();
  const sites = visibleSites();
  state.agg = aggregate(sites);
  timeline.setSeries(state.agg.actual, state.agg.forecast);
  timeline.setMessage(avail('output').ok ? null : avail('output').reason);
  kpis = ui.buildKpis(kpiDefs(state.agg, theme), { activeMetric: state.metric, onPickMetric: setMetric });
  table.build(sites);
  buildHeatGrid(theme);
  buildCompare(theme);
  renderLegend(theme);
  document.getElementById('metric-col-head').textContent = METRICS[state.metric].label;
  renderNotice();
  if (state.selectedId) showDetail();
}

function renderNotice() {
  const n = state.day?.notice;
  if (!n) { ui.renderMapNotice(null); return; }
  const action = { key: 'Add Solcast key', fetch: 'Fetch from Solcast…', goto: n.date && `Show ${fmtDay(n.date)}` }[n.kind];
  ui.renderMapNotice({ ...n, action }, () => (n.kind === 'goto' ? goToDate(n.date) : panel?.open()));
}

function siteFeatures(i, domain) {
  return {
    type: 'FeatureCollection',
    features: fuelSites().map((s) => {
      const v = valueAt(state.day.series.get(s.id), state.metric, i);
      return {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: s.lnglat },
        properties: {
          id: s.id,
          fuel: s.fuel,
          cap: s.capacity_mw,
          active: v != null, // generating and has a value: coloured and glowing
          norm: normalise(v, domain) ?? 0,
          dim: state.region !== 'ALL' && s.region !== state.region,
        },
      };
    }),
  };
}

/** Region price cards and interconnector arrows at interval i (null hides them). */
function marketFrame(i, theme) {
  const mk = state.day?.market;
  const regions = state.layers.prices && avail('prices').ok && mk ? REGION_ORDER.filter((id) => mk.regions[id]).map((id) => {
    const p = mk.regions[id].price?.[i];
    const d = mk.regions[id].demand?.[i];
    return {
      id,
      priceText: show(p, fmtPrice),
      demandText: isNum(d) ? `Demand ${fmtMW(d)}` : '',
      color: priceColor(p, theme),
      active: state.region === id,
      title: `${REGIONS[id].label} at ${fmtClock(i)}: ${show(p, fmtPrice)}/MWh, demand ${fmtMW(d)}. Click to zoom.`,
    };
  }) : null;

  const flows = state.layers.flows && avail('flows').ok && mk ? Object.keys(INTERCONNECTORS)
    .filter((id) => mk.interconnectors[id]).map((id) => {
      const f = mk.interconnectors[id];
      const ic = INTERCONNECTORS[id];
      const mw = f.flow?.[i];
      if (!isNum(mw)) return { id, mw: null, util: 0, title: `${ic.label}: no data` };
      const limit = mw >= 0 ? f.export?.[i] : f.import?.[i];
      const util = isNum(limit) && Math.abs(limit) > 1 ? Math.abs(mw) / Math.abs(limit) : 0;
      const [a, b] = mw >= 0 ? [ic.from, ic.to] : [ic.to, ic.from];
      return {
        id, mw, util,
        title: `${ic.label} at ${fmtClock(i)}: ${Math.round(Math.abs(mw))} MW ${regionShort(a)} → ${regionShort(b)}`
          + (isNum(limit) ? `, limit ${Math.round(Math.abs(limit))} MW` : ''),
      };
    }) : null;
  view.setMarket(regions, flows);
}

/** Per-interval update. live = dragging/playing (skip table re-sort). */
function renderFrame(isLive = false) {
  if (!state.day) return;
  const i = state.index;
  const theme = effectiveTheme();
  const m = METRICS[state.metric];
  const domain = state.domains[state.metric];

  if (view) {
    view.setSites(siteFeatures(i, domain));
    const key = weatherShown();
    const w = WEATHER[key];
    const grid = state.day.grid;
    view.setWeather(w.ramp && grid ? w : null, w.ramp && grid ? grid.frame(key, i) : null, grid?.spec, theme);
    marketFrame(i, theme);
  }
  kpis?.update(i);
  table.update({
    valueOf: (id) => valueAt(state.day.series.get(id), state.metric, i),
    metric: m,
    domain,
    colors: rampColors(m.ramp, theme),
    muted: MAP_COLORS[theme].siteMuted,
    selectedId: state.selectedId,
    resort: !isLive,
  });
  heatGrid?.setHour(Math.floor((i * INTERVAL_MIN) / 60));
  detail.update(i);
  document.getElementById('table-time').textContent = `at ${fmtClock(i)}`;
}

const pct = METRICS.forecast_error.format;
const pred = METRICS.predictability.format;
const ghi = WEATHER.irradiance.format;
const windFmt = WEATHER.wind.format;

/** Irradiance, flagged when it comes from the forecast (no estimated actual yet). */
const ghiText = (S, i) => `${ghi(S.ghi[i])}${S.ghi_is_forecast?.[i] ? ' (fc)' : ''}`;

function issuedText(S, i) {
  const t = S.forecast_issued?.[i];
  if (!isNum(t)) return '—';
  const lead = Math.round((dayStartMs(state.date) + i * INTERVAL_MIN * 60e3 - t) / 60e3);
  const ago = lead >= 60 ? `${Math.floor(lead / 60)} h ${lead % 60} min` : `${lead} min`;
  return `${ago} ahead`;
}

function outputLabels() {
  const src = state.day?.sources?.output;
  if (!live()) return { actual: 'Actual', forecast: 'Forecast' };
  if (src === 'AEMO SCADA') return { actual: 'Actual (SCADA)', forecast: 'AEMO forecast' };
  return { actual: 'Est. actual', forecast: 'Forecast' };
}

function showDetail() {
  const site = state.siteById.get(state.selectedId);
  const S = site && state.day.series.get(site.id);
  if (!S) return;
  const theme = effectiveTheme();
  const aud = METRICS.dollars_lost.format;
  const labels = outputLabels();
  const aemo = state.day.sources?.output === 'AEMO SCADA';
  const stats = [
    { label: labels.actual, value: (i) => fmtMW(S.actual_mw[i]) },
    { label: labels.forecast, value: (i) => fmtMW(S.forecast_mw[i]) },
    { label: 'Forecast error', value: (i) => (S.curtailed?.[i] ? 'Capped' : show(S.forecast_error[i], pct)) },
    {
      label: MEASURES[state.pred] ? `Predictability (${MEASURES[state.pred].short})` : 'Predictability',
      value: (i) => (S.predictability[i] == null && S.predictability_note?.startsWith('Capped') ? 'Capped too often' : show(S.predictability[i], pred)),
    },
    ...(S.window_errors ? [{
      label: `Error, ${state.predSettings.window} days`,
      value: () => `${COMPARE.error.format(S.window_errors.error)}${isNum(S.window_errors.usdPerMw) ? ` · ${COMPARE.usd.format(S.window_errors.usdPerMw)}/MW/day` : ''}`,
    }] : []),
    { label: `${regionShort(site.region)} price`, value: (i) => show(S.price[i], fmtPrice) },
    { label: '$ lost (interval)', value: (i) => show(S.dollars_lost[i], aud) },
    site.fuel === 'wind'
      ? { label: live() ? 'Wind (10 m)' : 'Wind', value: (i) => windFmt(S.wind[i]) }
      : { label: 'Irradiance', value: (i) => (live() ? ghiText(S, i) : ghi(S.ghi[i])) },
  ];
  if (aemo) stats.push({ label: 'Dispatch cap', value: (i) => (S.curtailed[i] ? 'Below forecast' : 'None') });
  else if (live()) stats.push({ label: 'Forecast issued', value: (i) => issuedText(S, i) });
  else stats.push({ label: '$ lost (day to now)', value: (i) => { let c = 0; for (let k = 0; k <= i; k++) c += S.dollars_lost[k]; return aud(c); } });
  let total = 0;
  let any = false;
  for (const v of S.dollars_lost) if (isNum(v)) { total += v; any = true; }
  const foot = any ? ui.el('span', {}, 'Modelled $ lost, full day: ', ui.el('b', {}, aud(total))) : null;

  detail.show(site, S, {
    colors: { actual: lineColor('gold', theme), forecast: neutral(theme) },
    labels,
    stats,
    foot,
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
  const row = (k, val) => `<div class="pop-row"><span>${k}</span><b>${esc(val)}</b></div>`;
  const labels = outputLabels();
  let hero;
  if (v != null) hero = m.format(v);
  else if (!S.active[i]) hero = 'Not generating';
  else if (S.curtailed?.[i] && state.metric !== 'ghi') hero = 'Capped by dispatch';
  else hero = 'No data';
  return `
    <div class="pop-title">${esc(s.name)}</div>
    <div class="pop-sub">${esc(regionShort(s.region))} · ${esc(FUELS[s.fuel]?.label ?? '')} · ${s.capacity_mw} MW · ${fmtClock(i)}</div>
    <div class="pop-hero"><span class="pop-chip" style="background:${chip}"></span><span>${esc(m.label)}</span><b>${esc(hero)}</b></div>
    ${row(labels.actual, fmtMW(S.actual_mw[i]))}
    ${row(labels.forecast, fmtMW(S.forecast_mw[i]))}
    ${row(`${regionShort(s.region)} price`, show(S.price[i], fmtPrice))}
    ${s.fuel === 'wind'
    ? row(live() ? 'Wind (10 m)' : 'Wind', windFmt(S.wind[i]))
    : row('Irradiance', live() ? ghiText(S, i) : ghi(S.ghi[i]))}`;
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---------- Actions ----------

function select(id) {
  state.selectedId = id && state.selectedId !== id ? id : null;
  view?.setSelected(state.selectedId);
  for (const c of compareCharts) c.setSelected(state.selectedId);
  if (state.selectedId) showDetail();
  else detail.hide();
  renderFrame(true);
}

function setMetric(key) {
  state.metricPref = key;
  if (key === state.metric) return;
  state.metric = key;
  ui.setMetricOption(key);
  applyMetricStyle();
  rebuildViews();
  renderFrame(false);
}

function setPredMethod(id) {
  state.predPref = id;
  savePredChoice();
  applyPredictability();
  state.domains = computeDomains();
  resolveMetric();
  rebuildViews();
  renderFrame(false);
}

function setWeather(key) {
  state.weather = key;
  if (key !== 'none' && state.siting !== 'off') {
    state.siting = 'off';
    renderSitingOptions();
    paintSiting();
  }
  renderLegend(effectiveTheme());
  renderFrame(true);
}

// ---------- Where to build ----------

const sitingShown = () => (state.siting !== 'off' && siting?.kinds[state.siting] ? state.siting : null);
const heatOn = () => state.heat && !sitingShown(); // the site glow would blur the layer

function renderSitingOptions() {
  const missing = siting === null ? 'Not built yet: run python tools/build_siting.py (see README)' : null;
  const options = Object.entries(SITING).map(([id, c]) => {
    const ok = id === 'off' || Boolean(siting?.kinds[id]);
    return { id, label: c.label, ok, reason: ok ? null : missing ?? (siting ? `No ${c.label.toLowerCase()} grid in data/siting.json` : 'Loading…') };
  });
  const kind = sitingShown();
  let note;
  if (missing) note = `${missing}. It turns a year of satellite irradiance and wind into the predictability a new farm would have anywhere in the NEM.`;
  else if (!siting) note = '';
  else if (!kind) {
    note = `Shade the map by how predictable a new farm’s output would be there, by the paper’s measure (1 − WPE), from ${siting.year} weather. `
      + 'Click the map for a spot’s score, rank and nearest HV line.';
  } else {
    const how = kind === 'solar' ? '10-minute Himawari satellite irradiance' : 'hourly ERA5 wind at 100 m (dimension 4)';
    note = `A generic ${kind} farm in each ${siting.grid.step}° cell, on ${how} from four fortnights of ${siting.year}. `
      + 'It ranks places; it isn’t on the farm dots’ scale. Click the map for a spot. Site glow is off meanwhile.';
  }
  ui.renderSitingOptions(options, state.siting, setSiting, note);
}

function setSiting(key) {
  state.siting = key;
  if (sitingShown() && state.weather !== 'none') {
    state.weather = 'none';
    renderWeatherOptions();
    renderFrame(true);
  }
  renderSitingOptions();
  paintSiting();
  renderLegend(effectiveTheme());
}

/** Draws (or hides) the layer and turns the map-click probe on with it. */
function paintSiting() {
  if (!view) return;
  const kind = sitingShown();
  view.setHeat(heatOn());
  if (!kind) {
    view.setSiting(null);
    view.setProbe(null);
    return;
  }
  const k = siting.kinds[kind];
  view.setSiting({ ramp: SITING[kind].ramp, alpha: SITING[kind].alpha, domain: k.domain }, k.frame, siting.grid, effectiveTheme());
  view.setProbe(probeHtml);
}

function sitingLegend(theme) {
  const kind = sitingShown();
  if (!kind) return null;
  const c = SITING[kind];
  return {
    title: c.long,
    colors: rampColors(c.ramp, theme),
    alpha: c.alpha,
    domain: siting.kinds[kind].domain,
    note: `${siting.grid.step}° cells, ${siting.year} weather. Higher is easier to forecast. Click the map for a spot.`,
  };
}

const fmtKm = (km) => `${km < 10 ? km.toFixed(1) : Math.round(km)} km`;

function probeHtml(lon, lat) {
  const kind = sitingShown();
  if (!kind) return null;
  const where = `${Math.abs(lat).toFixed(2)}°S, ${lon.toFixed(2)}°E`;
  const v = scoreAt(siting, kind, lon, lat);
  if (v == null) {
    return `<div class="pop-title">No score here</div><div class="pop-sub">${where}</div>
      <div class="pop-text">The layer covers land in Queensland, New South Wales, the ACT, Victoria, South Australia and Tasmania.</div>`;
  }
  const c = SITING[kind];
  const k = siting.kinds[kind];
  const chip = colorFor(v, k.domain, rampColors(c.ramp, effectiveTheme())) ?? 'transparent';
  const row = (label, val, title = '') => `<div class="pop-row"${title ? ` title="${esc(title)}"` : ''}><span>${esc(label)}</span><b>${esc(val)}</b></div>`;
  const cf = capacityFactorAt(siting, kind, lon, lat);
  const line = nearestLine(state.network, lon, lat);
  const farm = nearestSite(state.sites, kind, lon, lat);
  const fuel = FUELS[kind].label.toLowerCase();
  return `
    <div class="pop-title">A new ${fuel} farm here</div>
    <div class="pop-sub">${where} · ${siting.year} weather</div>
    <div class="pop-hero"><span class="pop-chip" style="background:${chip}"></span><span>Predictability</span><b>${v.toFixed(2)}</b></div>
    ${row('More predictable than', `${Math.round(shareBelow(siting, kind, v) * 100)}% of the NEM`)}
    ${cf != null ? row('Average output', `${Math.round(cf * 100)}% of capacity`, 'A generic farm on the same weather: a rough guide to the resource, not a yield estimate') : ''}
    ${line ? row('Nearest HV line', `${fmtKm(line.km)}${line.kv ? ` · ${line.kv} kV` : ''}`, line.name) : ''}
    ${farm ? row(`Nearest ${fuel} farm`, fmtKm(farm.km), farm.site.name) : ''}
    ${farm ? `<div class="pop-text">${esc(farm.site.name)}</div>` : ''}`;
}

function setRegion(r) {
  state.region = r;
  ui.setRegionSelect(r);
  view?.fitRegion(REGIONS[r].bounds, mapPadding());
  rebuildViews();
  renderFrame(false);
}

function setFuel(f) {
  state.fuel = f;
  if (state.selectedId && !inFuel(state.siteById.get(state.selectedId))) select(null);
  rebuildViews();
  renderFrame(false);
}

// Dates the date box accepts: from 2007 (the start of Solcast's history) to a week ahead (forecasts).
const FIRST_DATE = '2007-01-01';
const dateLimits = () => ({ min: FIRST_DATE, max: addDays(todayAEST(), 7) });
const clampDate = (d) => { const { min, max } = dateLimits(); return d < min ? min : d > max ? max : d; };
let dateTimer = 0;

function goToDate(date) {
  clearTimeout(dateTimer);
  state.date = clampDate(date);
  ui.setDate(state.date, dateLimits());
  return loadDayData();
}

// Stepping a day at a time waits for the clicks to stop before loading, so running through several
// days doesn't start a slow AEMO download for each one on the way.
function stepDate(n) {
  const date = clampDate(addDays(state.date, n));
  if (date === state.date) return;
  state.date = date;
  ui.setDate(date, dateLimits());
  clearTimeout(dateTimer);
  dateTimer = setTimeout(loadDayData, 300);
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

function renderNote() {
  const meta = state.sitesMeta;
  const missing = meta.unlocated?.length ? ` ${meta.unlocated.length} units without a known location aren’t shown (see README).` : '';
  if (!live()) {
    ui.setNote(`Demo: synthetic weather, output, forecasts, prices and flows at real NEM solar and wind farms.${missing}`);
    return;
  }
  const notes = state.day?.notes?.length ? ` ${state.day.notes.join(' ')}` : '';
  ui.setNote('Live: unit output (SCADA), AEMO’s unit forecasts (UIGF), regional prices and interconnector flows from AEMO NEMWEB; '
    + `irradiance and wind at sites from Solcast once fetched.${notes}${missing}`);
}

async function loadDayData() {
  const token = ++loadToken;
  const day = await source.loadDay(state.date, state.sites);
  if (token !== loadToken) return; // a newer load (date change, fetch progress) won
  state.day = day;
  applyPredictability();
  state.domains = computeDomains();
  resolveMetric();
  renderWeatherOptions();
  timeline.setLabels(outputLabels());
  rebuildViews();
  renderFrame(false);
  renderNote();
  // Slower data (AEMO) still on its way: load the day again when it lands.
  day.pending?.then(() => { if (token === loadToken) loadDayData(); });
}

// ---------- Boot ----------

async function boot() {
  const runtime = await getRuntime();
  state.mode = runtime.mode;
  loadPredChoice();
  source = state.mode === 'live' ? await createLiveSource(runtime) : createDemoSource();
  document.body.dataset.mode = state.mode;

  ui.renderRegionSelect(state.region, setRegion);
  ui.renderFuelSelect(state.fuel, setFuel);
  ui.renderDateInput(state.date, dateLimits, goToDate, stepDate);
  renderMetricOptions();
  renderWeatherOptions();
  renderSitingOptions();
  loadSiting().then((s) => {
    siting = s;
    renderSitingOptions();
  });

  document.getElementById('heat-toggle').addEventListener('change', (e) => {
    state.heat = e.target.checked;
    view?.setHeat(heatOn());
  });
  document.getElementById('network-toggle').addEventListener('change', (e) => {
    state.layers.network = e.target.checked;
    view?.setNetworkVisible(state.layers.network);
    renderLegend(effectiveTheme());
  });
  for (const key of ['prices', 'flows']) {
    document.getElementById(`${key}-toggle`).addEventListener('change', (e) => {
      state.layers[key] = e.target.checked;
      renderFrame(true);
    });
  }

  updateThemeButton(storedTheme() ?? 'auto');
  document.getElementById('theme-toggle').addEventListener('click', () => {
    const order = ['auto', 'light', 'dark'];
    setThemePreference(order[(order.indexOf(storedTheme() ?? 'auto') + 1) % order.length]);
  });
  darkQuery.addEventListener('change', onThemeChange);

  document.addEventListener('keydown', (e) => {
    if (e.target.closest('dialog')) return;
    if (e.key === 'Escape' && state.selectedId) select(null);
    if ((e.key === '[' || e.key === ']') && !e.ctrlKey && !e.metaKey && !e.altKey && !e.target.closest('input, select, textarea')) {
      stepDate(e.key === '[' ? -1 : 1);
    }
    if (e.key === ' ' && !e.target.closest('input, select, textarea, button, [role="slider"], tr')) {
      e.preventDefault();
      timeline.toggle();
    }
  });

  timeline.setIndex(state.index);

  const networkReady = loadNetwork().then((fc) => { state.network = fc; });
  createMap(document.getElementById('map'), {
    theme: effectiveTheme(), padding: mapPadding(), onSelect: select, onRegion: (r) => setRegion(state.region === r ? 'ALL' : r),
  }).then(async (v) => {
    view = v;
    view.setPopupRenderer(popupHtml);
    view.setHeat(heatOn());
    view.setSelected(state.selectedId);
    await networkReady;
    view.setNetwork(state.network);
    view.setNetworkVisible(state.layers.network);
    applyMetricStyle();
    renderFrame(false);
    paintSiting();
    if (state.day) renderLegend(effectiveTheme());
    document.getElementById('map').classList.add('is-ready');
  });

  const { sites, meta } = await loadSites();
  state.sites = sites;
  state.siteById = new Map(sites.map((s) => [s.id, s]));
  state.sitesMeta = meta;

  const pill = document.getElementById('mode-pill');
  pill.hidden = !(state.mode === 'demo' || meta.sample);
  pill.textContent = state.mode === 'demo' ? 'Demo · synthetic data' : 'Placeholder sites';
  pill.title = state.mode === 'demo'
    ? 'Synthetic weather, output, forecasts, prices and flows. Run server.py without --demo for live AEMO and Solcast data.'
    : 'data/sites.geojson holds placeholder sites.';

  if (state.mode === 'demo' && !runtime.server) {
    ui.setNote('Served without server.py, so only the demo is available.');
  }
  if (live()) {
    panel = createSourcePanel({
      source,
      getContext: () => ({
        date: state.date,
        regionLabel: `${REGIONS[state.region].label}${state.fuel === 'all' ? '' : ` · ${FUELS[state.fuel].label.toLowerCase()}`}`,
        sites: visibleSites(),
        hasPredictabilityFile: Boolean(state.day?.predFile),
        goToDate,
      }),
      onDataChanged: loadDayData,
    });
    // Today's data grows every 5 minutes; keep it current while the page is open.
    setInterval(() => { if (state.date === todayAEST() && !document.hidden) loadDayData(); }, 5 * 60e3);
  }

  await loadDayData();
}

boot().catch((err) => {
  console.error(err);
  ui.setNote('Could not load data. If you opened index.html directly, serve the folder with server.py instead (see README).');
});
