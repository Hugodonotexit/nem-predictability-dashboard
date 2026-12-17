// Data access. Everything the dashboard reads goes through a "source":
//   demo  synthetic sample data (js/sample.js), no network calls
//   live  AEMO market data via server.py (/api/aemo/day: unit output, AEMO's unit
//         forecasts, regional prices and demand, interconnector flows), Open-Meteo weather
//         (/api/weather, js/weathergrid.js), and predictability files computed offline
//         (data/predictability/<date>.json)
//
// Each source also has history(date, days, sites, onProgress, stale): every site's output over
// the days before `date`, which the predictability measures (js/predictability.js) run over,
// with the forecast and regional prices to compare forecast errors over the same window:
// { days: [{ date, values(id), forecast(id), price(region), capped(id) }], missing, uncapped, final, error }.
//
// Both return the same day shape (see loadDay below), plus `avail`, which says
// what the day can show and why not, so the page can grey out the rest.

import { STEPS_PER_DAY, INTERVAL_MIN, dayStartMs, todayAEST, addDays, ghiToMw, isNum, fmtDay } from './config.js';
import { createSampleModel, generateSeries, generateMarket, generateOutput, createGridSampler } from './sample.js';
import { daylightMask } from './sun.js';
import { createWeatherGrid, toIntervals } from './weathergrid.js';

/**
 * Which mode to run in. server.py says so at /api/config (`--demo` or not).
 * Without server.py (any static host) only the demo can work, since live mode
 * needs its AEMO and weather endpoints. `?demo` in the URL forces the demo.
 */
export async function getRuntime() {
  const forceDemo = new URLSearchParams(location.search).has('demo');
  try {
    const res = await fetch('api/config', { cache: 'no-store' });
    if (res.ok) {
      const cfg = await res.json();
      return { ...cfg, mode: forceDemo ? 'demo' : cfg.mode, server: true };
    }
  } catch { /* no server.py */ }
  return { mode: 'demo', server: false };
}

/**
 * @typedef {Object} Site
 * @property {string} id
 * @property {string} name
 * @property {string} duid          display: one DUID, or several joined with " + "
 * @property {string[]} duids       AEMO dispatchable unit ids at this site
 * @property {string} region        NEM region id, e.g. "NSW1"
 * @property {'solar'|'wind'} fuel
 * @property {number} capacity_mw
 * @property {[number, number]} lnglat
 */

/** Site registry (built by tools/build_static.py). @returns {Promise<{ sites: Site[], meta: Object }>} */
export async function loadSites() {
  const res = await fetch('data/sites.geojson');
  if (!res.ok) throw new Error(`Failed to load sites: ${res.status}`);
  const fc = await res.json();
  const sites = fc.features.map((f) => {
    const p = f.properties;
    return { ...p, fuel: p.fuel ?? 'solar', duids: p.duids ?? [p.duid], lnglat: f.geometry.coordinates };
  });
  return { sites, meta: fc.meta ?? {} };
}

/** HV transmission lines, or null if data/network.geojson is missing. */
export async function loadNetwork() {
  try {
    const res = await fetch('data/network.geojson');
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

const OK = { ok: true };
const no = (reason) => ({ ok: false, reason });
const H = INTERVAL_MIN / 60;

/**
 * One market day (288 × 5-min intervals, AEST):
 *
 * series:  Map<siteId, { actual_mw, forecast_mw, forecast_error, dollars_lost, predictability,
 *                        ghi, ghi_is_forecast, wind, price, curtailed, active, ... }>   gaps are NaN
 * market:  { regions: { NSW1: { price, demand } }, interconnectors: { id: { flow, export, import } } } | null
 * grid:    { spec: { west, north, step, nx, ny }, frame(kind, index) -> Float32Array, cells? } | null
 * avail:   { output, forecast_error, dollars_lost, ghi, weather, prices, flows, history }: { ok, reason? }
 *          (history: whether the predictability measures can run, i.e. there is measured output)
 * predFile { methods: { id: { label, description, sites } } } | null, precomputed predictability
 * sources: { output, forecast } labels for where the numbers come from
 * notice:  { kind, title, text } | null, shown over the map when there's nothing to draw
 * pending: Promise | null, resolves when slower data (AEMO, weather) has arrived; load the day again then
 * complete: true once the day's data is final (past days with everything published)
 */
export function createDemoSource() {
  return {
    mode: 'demo',
    async loadDay(date, sites) {
      const model = createSampleModel(date);
      const market = generateMarket(model);
      return {
        date,
        sample: true,
        series: generateSeries(model, sites, market),
        market,
        grid: createGridSampler(model),
        avail: { output: OK, forecast_error: OK, dollars_lost: OK, ghi: OK, weather: OK, prices: OK, flows: OK, history: OK },
        predFile: null,
        sources: { output: 'Synthetic', forecast: 'Synthetic' },
        complete: true,
        notice: null,
        pending: null,
      };
    },
    history: demoHistory,
  };
}

const demoOutput = new Map(); // date -> { actual, forecast, price } from generateOutput

/** Synthetic output for the `days` days before `date`, generated a few days at a time. */
async function demoHistory(date, days, sites, onProgress, stale) {
  const dates = Array.from({ length: days }, (_, k) => addDays(date, k - days));
  const out = [];
  let lastYield = performance.now();
  for (const [k, d] of dates.entries()) {
    if (!demoOutput.has(d)) {
      demoOutput.set(d, generateOutput(createSampleModel(d), sites));
      if (demoOutput.size > 120) demoOutput.delete(demoOutput.keys().next().value);
    }
    const day = demoOutput.get(d);
    out.push({
      date: d,
      values: (id) => day.actual.get(id) ?? null,
      forecast: (id) => day.forecast.get(id) ?? null,
      price: (region) => day.price[region] ?? null,
      capped: () => null,
    });
    if (performance.now() - lastYield > 40) {
      onProgress?.(k + 1, days);
      await new Promise((r) => setTimeout(r));
      if (stale?.()) return null;
      lastYield = performance.now();
    }
  }
  return { days: out, missing: 0, uncapped: 0, final: true };
}

/**
 * A per-date JSON endpoint, remembered per date: { data, error?, promise? } for the latest answer.
 * Unfinished days are fetched again after refreshMs; done(data) says when a day is finished.
 */
function createDayClient(path, refreshMs, done) {
  const days = new Map();
  const RETRY_MS = 60e3;

  function get(date) {
    const e = days.get(date);
    if (e?.promise) return e;
    const stale = e && Date.now() - e.at > (e.error ? RETRY_MS : refreshMs) && !(e.data && done(e.data));
    if (e && !stale) return e;
    const promise = fetch(`${path}?date=${date}`)
      .then(async (res) => {
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
        days.set(date, { data: body, at: Date.now() });
      })
      .catch((err) => days.set(date, { data: e?.data ?? null, error: err.message, at: Date.now() }));
    const next = { data: e?.data ?? null, promise, at: Date.now() };
    days.set(date, next);
    return next;
  }

  return { get };
}

/** /api/aemo/day: unfinished days (today) are fetched again after 5 minutes. */
const createAemoClient = () => createDayClient('api/aemo/day', 5 * 60e3, (d) => d.complete);

/** /api/weather: Open-Meteo for the day; unfinished days are fetched again after 15 minutes. */
const createWeatherClient = () => createDayClient('api/weather', 15 * 60e3, (d) => d.final);

/** /api/aemo/output, one day per request, three at a time. Finished days are kept for the session. */
function createOutputClient() {
  const days = new Map(); // date -> { final, caps, sites }
  const SCALE = 0.1;      // the server sends tenths of a MW

  async function fetchDay(date) {
    const res = await fetch(`api/aemo/output?date=${date}`);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
    if (body.final) days.set(date, body);
    return body;
  }

  /** Resolves null if stale() turns true first (the page moved on); requests already sent finish. */
  async function history(date, n, sites, onProgress, stale) {
    const dates = Array.from({ length: n }, (_, k) => addDays(date, k - n));
    const got = new Map();
    let done = 0;
    let next = 0;
    let error = null;
    async function worker() {
      while (next < dates.length && !error && !stale?.()) {
        const d = dates[next++];
        try {
          got.set(d, days.get(d) ?? await fetchDay(d));
        } catch (err) {
          error ??= err;
        }
        onProgress?.(++done, dates.length);
      }
    }
    await Promise.all([worker(), worker(), worker()]);
    if (stale?.()) return null;
    if (error && !got.size) throw error;
    let missing = 0;
    let uncapped = 0;
    const out = dates.map((d) => {
      const body = got.get(d);
      const any = body && Object.keys(body.sites).length;
      if (!any) missing++;
      else if (body.caps < 2) uncapped++;
      return {
        date: d,
        values: (id) => {
          const v = body?.sites?.[id];
          return v ? v.map((x) => (x == null ? NaN : x * SCALE)) : null;
        },
        forecast: (id) => {
          const v = body?.forecast?.[id];
          return v ? v.map((x) => (x == null ? NaN : x * SCALE)) : null;
        },
        price: (region) => body?.price?.[region]?.map((x) => (x == null ? NaN : x)) ?? null, // $/MWh
        capped: (id) => body?.capped?.[id] ?? null, // '0'/'1' per interval
      };
    });
    return { days: out, missing, uncapped, final: dates.every((d) => days.has(d)), error: error?.message ?? null };
  }

  return { history };
}

/** Normalises a predictability file to { methods: { id: { label, description, sites } } }. */
function normalisePredFile(json) {
  if (!json) return null;
  if (json.methods && typeof json.methods === 'object') return { methods: json.methods };
  if (json.sites) return { methods: { precomputed: { label: json.label ?? 'Precomputed', description: json.description, sites: json.sites } } };
  return null;
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const pendingOf = (...ps) => (ps.some(Boolean) ? Promise.race(ps.filter(Boolean)) : null);

const sumAt = (units, duids, key, i) => {
  let sum = 0;
  for (const d of duids) {
    const v = units[d]?.[key]?.[i];
    if (!isNum(v)) return NaN; // a partial sum would understate the site
    sum += v;
  }
  return sum;
};

export async function createLiveSource() {
  const aemo = createAemoClient();
  const weather = createWeatherClient();
  const outputs = createOutputClient();

  async function loadPredictability(date) {
    try {
      const list = await (await fetch('api/predictability', { cache: 'no-store' })).json();
      if (!list.dates?.includes(date)) return null;
      const res = await fetch(`data/predictability/${date}.json`, { cache: 'no-store' });
      return res.ok ? normalisePredFile(await res.json()) : null;
    } catch {
      return null;
    }
  }

  async function loadDay(date, sites) {
    const ae = aemo.get(date);
    const wx = weather.get(date);
    const predFile = await loadPredictability(date);
    const A = ae.data;
    const W = wx.data;
    const units = A?.units ?? {};
    const useAemo = Boolean(A?.have?.scada);
    const n = STEPS_PER_DAY;
    const start = dayStartMs(date);
    // Intervals from here on haven't happened yet: weather there is a forecast.
    const nowIdx = Math.max(0, Math.min(n, Math.floor((Date.now() - start) / (INTERVAL_MIN * 60e3))));
    const nan = () => new Float32Array(n).fill(NaN);
    const has = { actual: false, forecast: false, fe: false, usd: false, ghi: false, wx: false };
    const series = new Map();

    for (const s of sites) {
      const cap = s.capacity_mw;
      const wind = s.fuel === 'wind';
      const w = W?.sites?.[s.id];
      const price = A?.regions?.[s.region]?.price;
      const S = {
        actual_mw: nan(), forecast_mw: nan(), forecast_error: nan(), dollars_lost: nan(),
        predictability: new Array(n).fill(null),
        ghi: !wind && w ? toIntervals(w.ghi, 'ghi', W.step) : nan(),
        ghi_is_forecast: Uint8Array.from({ length: n }, (_, i) => (i >= nowIdx ? 1 : 0)),
        wind: w ? toIntervals(w.wind, 'wind', W.step) : nan(),
        price: nan(),
        curtailed: new Uint8Array(n),
        active: wind ? new Uint8Array(n).fill(1) : daylightMask(s.lnglat, start),
      };
      for (let i = 0; i < n; i++) {
        if (useAemo) {
          S.actual_mw[i] = sumAt(units, s.duids, 'mw', i);
          S.forecast_mw[i] = sumAt(units, s.duids, 'fc', i);
          S.curtailed[i] = s.duids.some((d) => units[d]?.capped?.[i]) ? 1 : 0;
        } else if (!wind && isNum(S.ghi[i])) {
          // No AEMO data (a future day, before NEMWEB's archive, or NEMWEB unreachable): estimate
          // solar output from Open-Meteo's irradiance, as an actual for the past and a forecast ahead.
          if (i < nowIdx) S.actual_mw[i] = ghiToMw(S.ghi[i], cap);
          else S.forecast_mw[i] = ghiToMw(S.ghi[i], cap);
        }
        if (isNum(price?.[i])) S.price[i] = price[i];
        const act = S.actual_mw[i];
        const fc = S.forecast_mw[i];
        if (isNum(act)) has.actual = true;
        if (isNum(fc)) has.forecast = true;
        // A capped unit ran below its forecast because of dispatch, not weather: no error to count.
        if (isNum(act) && isNum(fc) && !S.curtailed[i]) {
          const miss = Math.abs(act - fc);
          S.forecast_error[i] = (miss / cap) * 100;
          if (S.active[i]) has.fe = true;
          if (isNum(S.price[i])) { S.dollars_lost[i] = miss * H * Math.abs(S.price[i]); has.usd = true; }
        }

        if (isNum(S.ghi[i])) has.ghi = true;
      }
      series.set(s.id, S);
    }

    // ---- What's available, and why not ----
    const today = todayAEST();
    const future = date > today;
    const loading = Boolean(ae.promise) && !A;
    const aemoReason = loading ? 'Loading AEMO data…'
      : ae.error ? `AEMO data unavailable: ${ae.error}`
      : future ? 'AEMO data only exists for days that have started'
      : 'No AEMO data for this day';

    has.wx = Boolean(W && (Object.keys(W.sites ?? {}).length || W.grid?.cells?.length));
    const wxLoading = Boolean(wx.promise) && !W;
    const wxReason = wxLoading ? 'Loading weather from Open-Meteo…'
      : wx.error ? `Weather unavailable: ${wx.error}`
      : 'No weather for this day';

    let outputReason = aemoReason;
    if (!useAemo && !has.actual && has.forecast) outputReason = 'Forecast only (estimated from Open-Meteo irradiance)';
    let feReason = useAemo ? 'No AEMO unit forecasts for this day' : outputReason;
    if (useAemo && !A.have.forecast) {
      feReason = date >= addDays(today, -1)
        ? 'AEMO publishes unit forecasts the morning after; output and prices are live'
        : 'No AEMO unit forecasts for this day';
    } else if (useAemo && !has.fe) feReason = 'No forecast and output in the same intervals yet';
    const prices = Boolean(A?.have?.dispatch);

    let notice = null;
    if (loading && !has.wx) {
      notice = {
        kind: 'loading',
        title: `Loading AEMO data for ${fmtDay(date)}`,
        text: 'Unit output, AEMO’s unit forecasts, regional prices and interconnector flows are downloaded from NEMWEB once and cached by server.py. A day’s first load can take up to a minute.',
      };
    } else if (!useAemo && !has.actual && !has.forecast && future) {
      const more = wxLoading ? ' Loading Open-Meteo’s forecast…' : wx.error ? ` Weather unavailable: ${wx.error}.` : '';
      notice = { kind: 'goto', title: 'A future day', text: `AEMO data starts as the day does.${more}`, date: today };
    } else if (!useAemo && ae.error && !has.actual) {
      notice = { kind: 'info', title: 'AEMO data unavailable', text: ae.error };
    }

    return {
      date,
      sample: false,
      series,
      market: A ? { regions: A.regions, interconnectors: A.interconnectors } : null,
      grid: W?.grid?.cells?.length ? createWeatherGrid(W.grid, W.step) : null,
      avail: {
        output: has.actual ? OK : no(outputReason),
        forecast_error: has.fe ? OK : no(feReason),
        dollars_lost: has.usd ? OK : no(has.fe ? 'Needs regional prices' : feReason),
        ghi: has.ghi ? OK : no(wxReason),
        weather: has.wx
          ? { ok: true, hint: `Open-Meteo, 1° cells over NEM land${W.stale ? '. An older copy: Open-Meteo couldn’t be reached' : ''}` }
          : no(wxReason),
        prices: prices ? OK : no(aemoReason),
        flows: prices ? OK : no(aemoReason),
        history: useAemo ? OK : no(loading || ae.error || future ? aemoReason : 'Needs AEMO output (SCADA) for this day'),
      },
      predFile,
      sources: {
        output: useAemo ? 'AEMO SCADA' : has.actual || has.forecast ? 'Estimated from Open-Meteo irradiance' : null,
        forecast: useAemo ? 'AEMO' : 'Open-Meteo',
      },
      notes: A?.notes ?? [],
      complete: Boolean(A?.complete),
      notice,
      // Load the day again when slower data arrives, or a minute after weather failed, to retry it.
      pending: pendingOf(ae.promise, wx.promise ?? (wx.error ? delay(65e3) : null)),
    };
  }

  return { mode: 'live', loadDay, history: outputs.history };
}
