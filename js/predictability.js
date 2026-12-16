// Predictability: a 0–1 score per site, 1 = easy to predict.
//
// The measures are the five that Karimi-Arpanahi, Pourmousavi & Mahdavi (2023) assessed for
// renewable generation ("Quantifying the predictability of renewable energy data for improving
// power systems decision-making", Patterns 4, 100708). Predictability is 1 − the normalised
// entropy of a site's output (their Equation 15). Their recommended set-up is the default:
// weighted permutation entropy, dimension 6, 10-minute data, over a rolling two-month window.
//
// Each site's score covers the `window` days up to and including the day shown, so it's one
// number for the day (the paper steps its window a day at a time). Output is measured: AEMO
// SCADA in live mode, by default leaving out the intervals dispatch capped (the paper requires
// data not "systematically affected by ... curtailment"); synthetic output in the demo.
//
// Alongside each score, the site's forecast error and modelled $ lost over the same window, so
// the page can show how the two relate across sites, as the paper's validation does.
//
// Precomputed methods from data/predictability/<date>.json (live mode, see README) show up as
// more choices.

import { STEPS_PER_DAY, INTERVAL_MIN, isNum } from './config.js';
import { resample, permutationEntropy, spectralEntropy, dispersionEntropy, sampleEntropy, factorial } from './entropy.js';

export const PAPER = 'Karimi-Arpanahi et al. (2023)';

export const MEASURES = {
  wpe: {
    label: 'Weighted permutation entropy', short: 'WPE', dim: true,
    hint: 'The paper’s choice: it tracked forecast errors best. Counts the rises and falls in output, weighted by how large they are.',
    entropy: (x, s) => permutationEntropy(x, s.dim, true),
  },
  pe: {
    label: 'Permutation entropy', short: 'PE', dim: true,
    hint: 'Counts the rises and falls in output, ignoring how large they are.',
    entropy: (x, s) => permutationEntropy(x, s.dim),
  },
  spe: {
    label: 'Spectral entropy', short: 'SpE',
    hint: 'How spread out the output’s frequency spectrum is. No dimension.',
    entropy: (x) => spectralEntropy(x),
  },
  de: {
    label: 'Dispersion entropy', short: 'DE', failed: true, fixed: 'dimension 5, 5 classes',
    hint: 'Failed the paper’s test: it rated a sine wave less predictable than PV output. Dimension 5, 5 classes.',
    entropy: (x) => dispersionEntropy(x, 5, 5),
  },
  sae: {
    label: 'Sample entropy', short: 'SaE', failed: true, fixed: 'dimension 3, tolerance 0.2 σ',
    hint: 'Failed the paper’s test, like DE. Dimension 3, tolerance 0.2 × standard deviation. Sample entropy has no upper bound, so the score is e^−SampEn: how often stretches that match for 3 steps still match at the 4th.',
    // Not normalised: return 1 − score so that score = 1 − "entropy" holds for every measure.
    entropy: (x) => { const s = sampleEntropy(x, 3, 0.2); return s ? 1 - s.ratio : null; },
    slow: true,
  },
};

export const DEFAULT_METHOD = 'wpe';
export const DEFAULT_SETTINGS = { window: 60, resample: 10, dim: 6, skipCapped: true };
export const WINDOWS = [7, 14, 30, 60];        // days; the paper's rolling window is two months
export const RESAMPLES = [5, 10, 15, 20, 25, 30]; // minutes; the range the paper tuned over
export const DIMS = [3, 4, 5, 6];              // the paper's range for PE and WPE

const MIN_VALID = 0.5; // a site needs measured output for half the window to get a score

/** "1 − WPE over 60 days of 10-minute output, dimension 6": what a score means. */
export function describe(id, s) {
  const m = MEASURES[id];
  if (!m) return '';
  const params = m.dim ? `, dimension ${s.dim}` : m.fixed ? `, ${m.fixed}` : '';
  const what = id === 'sae' ? 'e^−SampEn' : `1 − ${m.short}`;
  return `${what} of each site’s output over the ${s.window} days to this one, ${s.resample}-minute means${params}.`;
}

/** A caution when the window is short for the dimension (the paper asks for d! ≪ samples). */
export function caution(id, s) {
  if (!MEASURES[id]?.dim) return null;
  const samples = (s.window * STEPS_PER_DAY * INTERVAL_MIN) / s.resample;
  const patterns = factorial(s.dim);
  return samples < 10 * patterns
    ? `Short window for dimension ${s.dim}: ${patterns.toLocaleString()} possible patterns in ${Math.round(samples).toLocaleString()} samples. The paper used 60 days.`
    : null;
}

/**
 * Every method for a day: [{ id, label, short, hint, ok, reason?, failed?, file? }].
 * day.predFile is { methods: { id: { label, description, sites: { siteId: number[288] } } } } or null.
 */
export function listMethods(day) {
  const h = day?.avail?.history ?? { ok: true };
  const out = Object.entries(MEASURES).map(([id, m]) => ({
    id, label: m.label, short: m.short, hint: m.hint, failed: Boolean(m.failed), ok: h.ok, reason: h.ok ? null : h.reason,
  }));
  for (const [id, m] of Object.entries(day?.predFile?.methods ?? {})) {
    out.push({ id: `file:${id}`, label: m.label ?? id, short: m.label ?? id, hint: m.description ?? 'Precomputed, loaded from file', ok: true, file: true });
  }
  return out;
}

/** Fills S.predictability from a precomputed file method. Returns whether any site got a score. */
export function applyFileMethod(day, sites, id) {
  const file = day.predFile?.methods?.[id.slice(5)];
  let any = false;
  for (const site of sites) {
    const S = day.series.get(site.id);
    if (!S) continue;
    const raw = file?.sites?.[site.id];
    S.window_errors = null; // a file's scores come with no window to compare over
    S.predictability = Array.from({ length: STEPS_PER_DAY }, (_, i) => (raw && isNum(raw[i]) && S.active[i] ? Math.max(0, Math.min(1, raw[i])) : null));
    any ||= S.predictability.some((v) => v != null);
  }
  return any;
}

/** Clears every site's score, e.g. while a measure is being computed. */
export function clearScores(day) {
  for (const S of day.series.values()) {
    S.predictability = new Array(STEPS_PER_DAY).fill(null);
    S.window_errors = null;
  }
}

/**
 * One site's output over the window: the history days, then the day shown. Gaps (missing, or
 * capped when skipCapped) are NaN; negative readings (station load at night) count as 0; leading
 * and trailing gaps are trimmed. Returns the resampled series and how much of the window has data.
 */
function windowSeries(site, S, history, factor, skipCapped) {
  const days = history.days.length + 1;
  const x = new Float64Array(days * STEPS_PER_DAY).fill(NaN);
  history.days.forEach((d, k) => {
    const v = d.values(site.id);
    if (!v) return;
    const capped = skipCapped ? d.capped(site.id) : null;
    for (let i = 0; i < STEPS_PER_DAY; i++) {
      if (isNum(v[i]) && capped?.[i] !== '1') x[k * STEPS_PER_DAY + i] = Math.max(0, v[i]);
    }
  });
  const o = history.days.length * STEPS_PER_DAY;
  for (let i = 0; i < STEPS_PER_DAY; i++) {
    const v = S.actual_mw[i];
    if (isNum(v) && !(skipCapped && S.curtailed?.[i])) x[o + i] = Math.max(0, v);
  }
  const y = resample(x, factor);
  let first = 0;
  let last = y.length - 1;
  while (first <= last && !isNum(y[first])) first++;
  while (last >= first && !isNum(y[last])) last--;
  const trimmed = y.subarray(first, last + 1);
  let valid = 0;
  let max = 0;
  for (const v of trimmed) if (isNum(v)) { valid++; if (v > max) max = v; }
  return { x: trimmed, coverage: valid / y.length, max };
}

/**
 * A site's forecast error over the same window as its score: the mean of |actual − forecast| as
 * a % of capacity, and modelled $ lost (|actual − forecast| × price) per MW of capacity per day.
 * Capped intervals are left out, as on the map: there output followed dispatch, not the weather.
 * null when less than half the window has both actual and forecast.
 */
function windowErrors(site, S, history) {
  const h = INTERVAL_MIN / 60;
  let n = 0; let miss = 0; let nUsd = 0; let usd = 0;
  const add = (a, f, capped, price) => {
    if (!isNum(a) || !isNum(f) || capped) return;
    const m = Math.abs(a - f);
    n++; miss += m;
    if (isNum(price)) { nUsd++; usd += m * h * Math.abs(price); }
  };
  for (const d of history.days) {
    const a = d.values(site.id);
    const f = d.forecast?.(site.id);
    if (!a || !f) continue;
    const c = d.capped(site.id);
    const p = d.price?.(site.region);
    for (let i = 0; i < STEPS_PER_DAY; i++) add(a[i], f[i], c?.[i] === '1', p?.[i]);
  }
  for (let i = 0; i < STEPS_PER_DAY; i++) add(S.actual_mw[i], S.forecast_mw[i], S.curtailed?.[i], S.price?.[i]);
  const cap = site.capacity_mw;
  if (!(cap > 0) || n < MIN_VALID * (history.days.length + 1) * STEPS_PER_DAY) return null;
  return {
    error: (miss / n / cap) * 100,
    usdPerMw: nUsd >= MIN_VALID * n ? (usd / cap) * (STEPS_PER_DAY / nUsd) : null,
  };
}

/**
 * Scores every site with a paper measure. Resolves to Map<siteId, { score, errors } | { reason, errors }>,
 * errors being the site's forecast error over the same window (windowErrors, or null).
 * Yields to the page every few dozen milliseconds; stops early (resolving null) once stale().
 */
export async function scoreSites(day, sites, id, settings, history, { onProgress, stale } = {}) {
  const m = MEASURES[id];
  const factor = settings.resample / INTERVAL_MIN;
  const out = new Map();
  let lastYield = performance.now();
  for (const [k, site] of sites.entries()) {
    const S = day.series.get(site.id);
    if (S) {
      const { x, coverage, max } = windowSeries(site, S, history, factor, settings.skipCapped);
      const errors = windowErrors(site, S, history);
      if (coverage < MIN_VALID) {
        const capped = settings.skipCapped && windowSeries(site, S, history, factor, false).coverage >= MIN_VALID;
        out.set(site.id, capped ? { reason: 'Capped by dispatch for too much of the window', capped: true, errors }
          : { reason: coverage ? 'Measured output for less than half the window' : 'No measured output in the window', errors });
      } else if (!(max > 0)) out.set(site.id, { reason: 'No output in the window', errors });
      else {
        const h = m.entropy(x, settings);
        out.set(site.id, h == null ? { reason: 'Not enough data to measure', errors } : { score: Math.max(0, Math.min(1, 1 - h)), coverage, errors });
      }
    }
    if (performance.now() - lastYield > 40) {
      onProgress?.(k + 1, sites.length);
      await new Promise((r) => setTimeout(r));
      if (stale?.()) return null;
      lastYield = performance.now();
    }
  }
  return out;
}

/**
 * Writes scores into each site's series: the day's score at every interval with measured output
 * (so today stops at now), and S.window_errors (windowErrors, or null). Returns how many sites
 * got a score.
 */
export function fillScores(day, sites, scores) {
  let n = 0;
  for (const site of sites) {
    const S = day.series.get(site.id);
    if (!S) continue;
    const r = scores.get(site.id);
    const v = r?.score ?? null;
    S.predictability = Array.from({ length: STEPS_PER_DAY }, (_, i) => (v != null && isNum(S.actual_mw[i]) ? v : null));
    S.predictability_note = r?.reason ?? null;
    S.window_errors = r?.errors ?? null;
    if (v != null) n++;
  }
  return n;
}

/** Spearman rank correlation of paired values (ties share their average rank); null under 5 pairs. */
export function rankCorrelation(xs, ys) {
  const n = xs.length;
  if (n < 5 || ys.length !== n) return null;
  const ranks = (v) => {
    const order = v.map((_, i) => i).sort((a, b) => v[a] - v[b]);
    const r = new Array(n);
    for (let i = 0; i < n;) {
      let j = i;
      while (j + 1 < n && v[order[j + 1]] === v[order[i]]) j++;
      for (let k = i; k <= j; k++) r[order[k]] = (i + j) / 2;
      i = j + 1;
    }
    return r;
  };
  const a = ranks(xs);
  const b = ranks(ys);
  const m = (n - 1) / 2;
  let sab = 0; let saa = 0; let sbb = 0;
  for (let i = 0; i < n; i++) { sab += (a[i] - m) * (b[i] - m); saa += (a[i] - m) ** 2; sbb += (b[i] - m) ** 2; }
  return saa && sbb ? sab / Math.sqrt(saa * sbb) : null;
}
