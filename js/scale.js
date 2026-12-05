import { RAMPS, LINE_STEP } from './config.js';

export function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export const rgbCss = ([r, g, b], a = 1) => (a >= 1 ? `rgb(${r},${g},${b})` : `rgba(${r},${g},${b},${a})`);

export const rampColors = (name, theme) => RAMPS[name][theme];
export const lineColor = (name, theme) => RAMPS[name][theme][LINE_STEP[theme]];

// Continuous interpolation through the ramp stops; t in [0, 1].
export function rampAt(colors, t) {
  const x = Math.min(1, Math.max(0, t)) * (colors.length - 1);
  const i = Math.min(colors.length - 2, Math.floor(x));
  const f = x - i;
  const a = hexToRgb(colors[i]);
  const b = hexToRgb(colors[i + 1]);
  return [0, 1, 2].map((k) => Math.round(a[k] + (b[k] - a[k]) * f));
}

export function normalise(v, [lo, hi]) {
  if (v == null || Number.isNaN(v)) return null;
  return Math.min(1, Math.max(0, (v - lo) / (hi - lo || 1)));
}

export function colorFor(v, domain, colors) {
  const t = normalise(v, domain);
  return t == null ? null : rgbCss(rampAt(colors, t));
}

export const gradientCss = (colors) => `linear-gradient(90deg, ${colors.join(', ')})`;

// Round up to 1, 2, 2.5 or 5 × 10^k, for axis maxima and auto domains.
export function niceCeil(v) {
  if (!(v > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (v <= m * p) return m * p;
  return 10 * p;
}

export function quantile(values, q) {
  const v = values.filter((x) => x != null && !Number.isNaN(x)).sort((a, b) => a - b);
  if (!v.length) return 0;
  return v[Math.min(v.length - 1, Math.floor(q * v.length))];
}
