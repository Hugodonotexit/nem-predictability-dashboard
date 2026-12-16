// Solcast API client for live mode.
//
// Quota is the constraint (every request counts), so:
//  - nothing is fetched until the user asks, and the cost is shown first;
//  - every response is stored in the browser (store.js) and reused;
//  - days that are complete and in the past are never requested again;
//  - live and forecast data younger than SOLCAST.refetchAfterMin is reused as-is.
//
// Endpoints (via server.py's /solcast proxy; Solcast doesn't allow browser CORS):
//   data/live/radiation_and_weather       estimated actuals, past 7 days
//   data/historic/radiation_and_weather   estimated actuals, up to SOLCAST.historicLagDays ago
//   data/forecast/radiation_and_weather   forecasts from now, up to 14 days
//
// Past forecasts can't be requested, so each forecast response is stored as a
// snapshot: an interval keeps the latest forecast issued before it began. That
// is what forecast error is measured against.

import {
  SOLCAST, STEPS_PER_DAY, INTERVAL_MIN, dayStartMs, marketDate, addDays, intervalOf,
} from './config.js';

const KEY_STORAGE = 'solcast.apiKey';
const USAGE_STORAGE = 'solcast.usage';
const FETCHED_STORAGE = 'solcast.fetched';
const STEP_MS = INTERVAL_MIN * 60e3;
const DAY_MS = 86400e3;

// ---------- Small localStorage helpers ----------

function readJson(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
}
function writeJson(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage full or blocked */ }
}

export function getKey() {
  try { return localStorage.getItem(KEY_STORAGE) ?? ''; } catch { return ''; }
}
export function setKey(key) {
  try {
    if (key) localStorage.setItem(KEY_STORAGE, key);
    else localStorage.removeItem(KEY_STORAGE);
  } catch { /* ignore */ }
}

/** Requests sent today (Solcast quotas reset at 00:00 UTC) and the last rate-limit headers seen. */
export function getUsage() {
  const u = readJson(USAGE_STORAGE, {});
  const day = new Date().toISOString().slice(0, 10);
  return { sentToday: u.day === day ? u.sent : 0, rate: u.rate ?? null };
}
function noteRequest(headers) {
  const u = readJson(USAGE_STORAGE, {});
  const day = new Date().toISOString().slice(0, 10);
  const next = { day, sent: (u.day === day ? u.sent : 0) + 1, rate: u.rate ?? null };
  const limit = headers?.get('x-rate-limit');
  const remaining = headers?.get('x-rate-limit-remaining');
  if (limit != null || remaining != null) {
    next.rate = {
      limit: limit != null ? Number(limit) : null,
      remaining: remaining != null ? Number(remaining) : null,
      reset: Number(headers.get('x-rate-limit-reset')) * 1000 || null,
      at: Date.now(),
    };
  }
  writeJson(USAGE_STORAGE, next);
}

const readFetched = () => readJson(FETCHED_STORAGE, {});
function markFetched(siteId, patch) {
  const all = readFetched();
  all[siteId] = { ...all[siteId], ...patch };
  writeJson(FETCHED_STORAGE, all);
}

// ---------- Errors ----------

export class SolcastError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const STATUS_TEXT = {
  400: 'Solcast rejected the request',
  401: 'Solcast rejected the API key',
  402: 'Your Solcast plan doesn’t cover this request',
  403: 'Your Solcast plan doesn’t include this endpoint',
  404: 'Endpoint not found',
  429: 'Solcast request limit reached',
  502: 'Couldn’t reach Solcast',
};

async function errorFrom(res) {
  let detail = '';
  try {
    const j = await res.json();
    detail = j?.response_status?.message ?? j?.error ?? j?.message ?? '';
    const first = j?.response_status?.errors?.[0]?.message;
    if (first && first !== detail) detail = detail ? `${detail} ${first}` : first;
  } catch { /* empty or non-JSON body */ }
  const base = STATUS_TEXT[res.status] ?? `HTTP ${res.status}`;
  return new SolcastError(res.status, detail ? `${base}: ${detail}` : base);
}

// ---------- Parsing ----------

const nanArray = () => new Float32Array(STEPS_PER_DAY).fill(NaN);

/** 'PT5M', 'PT30M', 'PT1H' -> ms */
function periodMs(iso) {
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?$/.exec(iso ?? '');
  return m ? ((Number(m[1] ?? 0) * 60) + Number(m[2] ?? 0)) * 60e3 : 30 * 60e3;
}
// Solcast sends 7 fractional digits; Date.parse only promises 3.
const parseTime = (s) => Date.parse(String(s).replace(/(\.\d{3})\d+/, '$1'));

/**
 * Spread Solcast rows (period-end stamped) over 5-minute market intervals.
 * Rows covering intervals that start before `from` are skipped.
 * @returns {Map<date, { values: { [param]: Float32Array }, mask: Uint8Array }>}
 */
export function rowsToDays(rows, { from = -Infinity } = {}) {
  const params = SOLCAST.outputParameters;
  const days = new Map();
  for (const row of rows) {
    const end = parseTime(row.period_end);
    if (!Number.isFinite(end)) continue;
    const len = periodMs(row.period ?? SOLCAST.period);
    for (let t = end - len; t < end; t += STEP_MS) {
      if (t < from) continue;
      const date = marketDate(t);
      let d = days.get(date);
      if (!d) {
        d = { values: Object.fromEntries(params.map((p) => [p, nanArray()])), mask: new Uint8Array(STEPS_PER_DAY) };
        days.set(date, d);
      }
      const i = intervalOf(t);
      for (const p of params) if (row[p] != null) d.values[p][i] = row[p];
      d.mask[i] = 1;
    }
  }
  return days;
}

// ---------- Client ----------

// ---------- What the key's plan includes ----------
//
// Plans differ (e.g. historic only, or live + forecast only). Rather than asking
// up front, the client learns from Solcast's answers: a 402/403 marks that
// endpoint "denied" and a success marks it "ok". Denied endpoints are left out
// of later plans, and each run tries an unconfirmed endpoint with one request
// before sending the rest.

const ACCESS_STORAGE = 'solcast.access';
export const ENDPOINTS = ['historic', 'live', 'forecast'];
const allowed = (state) => state !== 'denied';

/** @returns {{ historic, live, forecast }} each 'ok' | 'denied' | 'unknown' */
export function getAccess() {
  const a = readJson(ACCESS_STORAGE, {});
  return Object.fromEntries(ENDPOINTS.map((e) => [e, a[e] ?? 'unknown']));
}
function setAccess(type, value) {
  const a = readJson(ACCESS_STORAGE, {});
  if (a[type] === value) return;
  a[type] = value;
  writeJson(ACCESS_STORAGE, a);
}
/** Forget what the plan allows: a different key, or the plan changed. */
export function resetAccess() {
  try { localStorage.removeItem(ACCESS_STORAGE); } catch { /* ignore */ }
}

/** The time ranges each endpoint can serve at `now`. */
function reach(now) {
  return {
    liveFrom: now - SOLCAST.liveHours * 3600e3,
    historicUntil: Math.floor((now - SOLCAST.historicLagDays * DAY_MS) / 3600e3) * 3600e3,
    forecastUntil: now + SOLCAST.maxForecastHours * 3600e3,
  };
}

/** The latest complete market day the historic endpoint covers. */
export function latestHistoricDay(now = Date.now()) {
  return addDays(marketDate(reach(now).historicUntil), -1);
}

/** Can the plan provide actuals / forecasts for this market day at all? */
export function coverage(date, now = Date.now()) {
  const access = getAccess();
  const r = reach(now);
  const start = dayStartMs(date);
  const end = start + DAY_MS;
  return {
    access,
    actuals: start < now && ((end > r.liveFrom && allowed(access.live)) || (start < r.historicUntil && allowed(access.historic))),
    forecasts: end > now && start < r.forecastUntil && allowed(access.forecast),
    latestHistoric: allowed(access.historic) ? latestHistoricDay(now) : null,
  };
}

/** [from, to) of the intervals that ended before `now` and have no stored value, or null. */
function missingSpan(rec, start, now) {
  const ghi = rec?.values?.ghi;
  let first = -1;
  let last = -1;
  for (let i = 0; i < STEPS_PER_DAY && start + (i + 1) * STEP_MS <= now; i++) {
    if (!ghi || Number.isNaN(ghi[i])) { if (first < 0) first = i; last = i; }
  }
  return first < 0 ? null : [start + first * STEP_MS, start + (last + 1) * STEP_MS];
}

export const ENDPOINT_LABEL = { historic: 'Historic', live: 'Live (last 7 days)', forecast: 'Forecasts' };

// ---------- Client ----------

/**
 * @param {{ proxy: string, store: ReturnType<import('./store.js').openStore> }} opts
 */
export function createSolcast({ proxy, store }) {
  const hasKey = () => Boolean(getKey());

  /**
   * What fetching `date` for `sites` would cost, skipping everything already
   * stored and every endpoint the plan is known to lack.
   * @returns {Promise<{ calls, counts: { live, historic, forecast }, forecastHours, notes: string[], suggest: string|null }>}
   */
  async function plan(date, sites) {
    const now = Date.now();
    const r = reach(now);
    const access = getAccess();
    const start = dayStartMs(date);
    const end = start + DAY_MS;
    const fresh = (t) => t && now - t < SOLCAST.refetchAfterMin * 60e3;
    const fetched = readFetched();
    const [actual, forecast] = await Promise.all([store.getDay('actual', date), store.getDay('forecast', date)]);

    const forecastHours = Math.min(SOLCAST.maxForecastHours,
      Math.max(SOLCAST.minForecastHours, Math.ceil((end - now) / 3600e3)));
    const lag = SOLCAST.historicLagDays;
    const calls = [];
    const notes = new Set();

    for (const site of sites) {
      const f = fetched[site.id] ?? {};
      if (start < now) {
        const rec = actual.get(site.id);
        const span = rec?.final ? null : missingSpan(rec, start, now);
        if (!span) {
          notes.add('Estimated actuals for this day are already stored.');
        } else {
          const [a, b] = span;
          const needLive = b > r.liveFrom;    // part of the gap is in the last 7 days
          const needHistoric = a < r.historicUntil;
          if (needLive && allowed(access.live)) {
            if (fresh(f.live)) notes.add(`Estimated actuals were fetched less than ${SOLCAST.refetchAfterMin} min ago.`);
            else calls.push({ type: 'live', site });
          }
          if (needHistoric && allowed(access.historic)) calls.push({ type: 'historic', site, date });
          if (needLive && !allowed(access.live)) {
            notes.add(allowed(access.historic)
              ? `Your Solcast plan has no live data and its historic data ends ${lag} days ago, so the last ${lag} days can’t be fetched.`
              : 'Live data isn’t in your Solcast plan.');
          }
          if (needHistoric && !allowed(access.historic)) notes.add('Historic data isn’t in your Solcast plan.');
        }
      }
      if (end > now) {
        if (!allowed(access.forecast)) {
          // noted once below
        } else if (start >= r.forecastUntil) notes.add('Solcast forecasts reach 14 days ahead.');
        else if (fresh(f.forecast) && f.forecastUntil >= end) notes.add(`Forecasts were fetched less than ${SOLCAST.refetchAfterMin} min ago.`);
        else calls.push({ type: 'forecast', site, hours: forecastHours });
      }
    }
    if (!allowed(access.forecast)) {
      notes.add('Forecasts aren’t in your Solcast plan, so forecast error can’t be measured.');
    } else if (end <= now && !forecast.size) {
      notes.add('Solcast can’t serve past forecasts, so this day has no forecast to compare against. Forecasts are kept from your first fetch onward.');
    }

    // Nothing in the plan covers this day: point at the nearest day that it does.
    const cov = coverage(date, now);
    let suggest = null;
    if (!cov.actuals && !cov.forecasts) suggest = allowed(access.live) ? marketDate(now) : cov.latestHistoric;
    if (suggest === date) suggest = null;

    const counts = { live: 0, historic: 0, forecast: 0 };
    for (const c of calls) counts[c.type]++;
    return { calls, counts, forecastHours, notes: [...notes], suggest };
  }

  async function request(call, key, signal) {
    const [lon, lat] = call.site.lnglat;
    const params = new URLSearchParams({
      latitude: lat.toFixed(4),
      longitude: lon.toFixed(4),
      output_parameters: SOLCAST.outputParameters.join(','),
      period: SOLCAST.period,
      format: 'json',
    });
    let path;
    if (call.type === 'live') {
      path = 'data/live/radiation_and_weather';
      params.set('hours', SOLCAST.liveHours);
    } else if (call.type === 'forecast') {
      path = 'data/forecast/radiation_and_weather';
      params.set('hours', call.hours);
    } else {
      // A window of days around the selected one, ending no later than the plan's historic limit.
      path = 'data/historic/radiation_and_weather';
      const span = SOLCAST.historicDays * DAY_MS;
      const to = Math.min(dayStartMs(call.date) + Math.ceil(SOLCAST.historicDays / 2) * DAY_MS, reach(Date.now()).historicUntil);
      params.set('start', new Date(to - span).toISOString());
      params.set('end', new Date(to).toISOString());
    }

    let res;
    try {
      res = await fetch(`${proxy}/${path}?${params}`, { headers: { Authorization: `Bearer ${key}` }, signal });
    } catch (err) {
      throw new SolcastError(0, `Network error: ${err.message}`);
    }
    if (res.status !== 502) noteRequest(res.headers);
    if (!res.ok) throw await errorFrom(res);
    const json = await res.json();
    return json.estimated_actuals ?? json.forecasts ?? [];
  }

  async function storeActuals(siteId, rows, fetchedAt) {
    const days = rowsToDays(rows);
    await store.update('actual', siteId, [...days.keys()], (rec, date) => {
      const d = days.get(date);
      for (const [p, arr] of Object.entries(d.values)) {
        const out = rec.values[p] ?? (rec.values[p] = nanArray());
        for (let i = 0; i < STEPS_PER_DAY; i++) if (d.mask[i] && !Number.isNaN(arr[i])) out[i] = arr[i];
      }
      const ghi = rec.values.ghi;
      const complete = ghi && ghi.every((v) => !Number.isNaN(v));
      rec.updatedAt = fetchedAt;
      // Estimates settle shortly after the fact; a complete day fetched >1 h after it ended is final.
      rec.final = Boolean(complete && fetchedAt > dayStartMs(date) + DAY_MS + 3600e3);
    });
  }

  async function storeForecast(siteId, rows, issuedAt) {
    // Only intervals that hadn't started when the forecast was issued count as forecasts.
    const days = rowsToDays(rows, { from: Math.ceil(issuedAt / STEP_MS) * STEP_MS });
    await store.update('forecast', siteId, [...days.keys()], (rec, date) => {
      const d = days.get(date);
      if (!rec.issued) rec.issued = new Float64Array(STEPS_PER_DAY).fill(NaN);
      for (const p of Object.keys(d.values)) if (!rec.values[p]) rec.values[p] = nanArray();
      for (let i = 0; i < STEPS_PER_DAY; i++) {
        if (!d.mask[i] || rec.issued[i] > issuedAt) continue;
        for (const [p, arr] of Object.entries(d.values)) rec.values[p][i] = arr[i];
        rec.issued[i] = issuedAt;
      }
      rec.updatedAt = issuedAt;
    });
  }

  async function execute(call, key, signal) {
    const at = Date.now();
    const rows = await request(call, key, signal);
    if (call.type === 'forecast') {
      await storeForecast(call.site.id, rows, at);
      markFetched(call.site.id, { forecast: at, forecastUntil: at + call.hours * 3600e3 });
    } else {
      await storeActuals(call.site.id, rows, at);
      if (call.type === 'live') markFetched(call.site.id, { live: at });
    }
  }

  /**
   * Run planned calls. Endpoints not yet seen to work get one request first;
   * if the plan lacks one (402/403), the rest of its calls are skipped and the
   * run carries on with the others. Stops only on a rejected key, the request
   * limit or a network failure.
   * @returns {Promise<{ ok, errors, stopped, notInPlan: string[], skipped, notRun }>}
   */
  async function run(calls, { onProgress, signal } = {}) {
    const key = getKey();
    if (!key) throw new SolcastError(401, 'Add a Solcast API key first');
    const queue = [...calls];
    let ok = 0;
    let done = 0;
    let skipped = 0;
    let stopped = null;
    const errors = [];
    const notInPlan = new Set();
    const progress = () => onProgress?.({ done, total: calls.length, ok, errors });

    async function attempt(call) {
      if (notInPlan.has(call.type)) {
        skipped++;
      } else {
        try {
          await execute(call, key, signal);
          ok++;
          setAccess(call.type, 'ok');
        } catch (err) {
          if (signal?.aborted) return;
          if (err.status === 402 || err.status === 403) {
            setAccess(call.type, 'denied');
            notInPlan.add(call.type);
            skipped++;
          } else {
            errors.push({ call, message: err.message, status: err.status });
            if ([0, 401, 429, 502].includes(err.status)) stopped = err.message;
          }
        }
      }
      done++;
      progress();
    }

    // One request per unconfirmed endpoint first, so a missing one costs a single refusal.
    for (const type of ENDPOINTS) {
      if (stopped || signal?.aborted) break;
      if (getAccess()[type] === 'ok') continue;
      const i = queue.findIndex((c) => c.type === type);
      if (i >= 0) await attempt(queue.splice(i, 1)[0]);
    }

    let next = 0;
    async function worker() {
      while (!stopped && !signal?.aborted && next < queue.length) await attempt(queue[next++]);
    }
    await Promise.all(Array.from({ length: Math.min(SOLCAST.concurrency, queue.length) }, worker));
    return { ok, errors, stopped, notInPlan: [...notInPlan], skipped, notRun: calls.length - done };
  }

  return { hasKey, plan, run, coverage };
}

/** Clear the per-site "last fetched" marks (used when stored data is cleared). */
export function forgetFetched() {
  try { localStorage.removeItem(FETCHED_STORAGE); } catch { /* ignore */ }
}
