// Live weather from Open-Meteo (server.py /api/weather): hourly values at each site and on a 1°
// grid of NEM land, turned into the dashboard's 288 five-minute intervals.
//
// createWeatherGrid has the same interface as the demo's grid sampler (sample.js):
// { spec, frame(kind, index) }, plus `cells: true`, which tells the map painter to draw only
// inside cells that have data, so the layer stops at the NT and WA borders.

import { STEPS_PER_DAY, INTERVAL_MIN } from './config.js';

/**
 * Values every `step` minutes (value k at 00:00 + k × step min AEST, null for a gap) → Float32Array(288),
 * one per five-minute interval at its midpoint, linear between values (nearest at the ends; NaN for
 * gaps). GHI is the mean over the step up to its time stamp, so it's placed half a step earlier;
 * wind is the value at that moment.
 */
export function toIntervals(values, field, step) {
  const offsetMin = field === 'ghi' ? -step / 2 : 0;
  const out = new Float32Array(STEPS_PER_DAY).fill(NaN);
  const n = values?.length ?? 0;
  if (!n) return out;
  for (let i = 0; i < STEPS_PER_DAY; i++) {
    const t = (i + 0.5) * INTERVAL_MIN;
    const pos = Math.min(n - 1, Math.max(0, (t - offsetMin) / step));
    const k = Math.floor(pos);
    const f = pos - k;
    const a = values[k];
    const b = values[Math.min(n - 1, k + 1)];
    if (a == null && b == null) continue;
    out[i] = a == null ? b : b == null ? a : a + (b - a) * f;
  }
  return out;
}

/** grid: { spec, cells: [[ix, iy]], ghi: [[...]], wind: [[...]] } from /api/weather, every `step` minutes. */
export function createWeatherGrid(grid, step) {
  const { spec, cells } = grid;
  const at = cells.map(([ix, iy]) => iy * spec.nx + ix);
  const series = {
    irradiance: grid.ghi.map((v) => toIntervals(v, 'ghi', step)),
    wind: grid.wind.map((v) => toIntervals(v, 'wind', step)),
  };
  const frames = new Map();
  return {
    spec,
    cells: true,
    frame(kind, i) {
      const key = `${kind}:${i}`;
      let f = frames.get(key);
      if (!f) {
        f = new Float32Array(spec.nx * spec.ny).fill(NaN);
        const s = series[kind];
        if (s) at.forEach((c, k) => { f[c] = s[k][i]; });
        frames.set(key, f);
      }
      return f;
    },
  };
}
