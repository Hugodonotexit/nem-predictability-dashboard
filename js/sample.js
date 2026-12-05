// Synthetic sample data, deterministic per date (the same day always looks the same).
// Only data.js imports this: replace it there with real inputs.
//
// Model: clear-sky irradiance from sun position, minus moving cloud systems.
// "Actual" sees broken cloud texture; the "forecast" sees smooth clouds that
// arrive early or late and are mis-sized, so errors spike as weather passes.

import { STEPS_PER_DAY, INTERVAL_MIN, GRID_BOUNDS } from './config.js';

const DEG = Math.PI / 180;
const REGION_PRICE = { QLD1: 0.95, NSW1: 1.05, VIC1: 1.1, SA1: 1.3, TAS1: 0.9 };

function hash(str) {
  let h = 2166136261;
  for (const c of str) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

function mulberry32(a) {
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function dayOfYear(dateStr) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  return Math.floor((d - Date.UTC(d.getUTCFullYear(), 0, 0)) / 86400000);
}

/** Smooth 2D value noise (3 octaves), roughly 0..1. */
function makeNoise(rng) {
  const perm = new Uint8Array(512);
  const vals = new Float32Array(256);
  for (let i = 0; i < 256; i++) { vals[i] = rng(); perm[i] = i; }
  for (let i = 255; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [perm[i], perm[j]] = [perm[j], perm[i]]; }
  for (let i = 0; i < 256; i++) perm[i + 256] = perm[i];
  const at = (x, y) => vals[perm[(perm[x & 255] + (y & 255)) & 511]];
  const smooth = (t) => t * t * (3 - 2 * t);
  function noise(x, y) {
    const xi = Math.floor(x);
    const yi = Math.floor(y);
    const u = smooth(x - xi);
    const v = smooth(y - yi);
    const a = at(xi, yi); const b = at(xi + 1, yi); const c = at(xi, yi + 1); const d = at(xi + 1, yi + 1);
    return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
  }
  return (x, y) => 0.6 * noise(x, y) + 0.3 * noise(x * 2.1 + 5.2, y * 2.1 + 1.3) + 0.1 * noise(x * 3.2 + 9.1, y * 3.2 + 7.7);
}

export function createSampleModel(dateStr) {
  const rng = mulberry32(hash(dateStr));
  const fbm = makeNoise(rng);
  const decl = 23.44 * Math.sin((2 * Math.PI * (284 + dayOfYear(dateStr))) / 365) * DEG;

  const clouds = Array.from({ length: 11 }, () => ({
    lon0: 120 + rng() * 38, lat0: -43 + rng() * 31,
    vlon: 0.3 + rng() * 0.7, vlat: (rng() - 0.5) * 0.4,
    r: 1.5 + rng() * 4.5, amp: 0.4 + rng() * 0.55,
    lag: (rng() - 0.5) * 2.5, ampErr: 0.65 + rng() * 0.7, rErr: 0.75 + rng() * 0.5,
  }));
  const fronts = Array.from({ length: 5 }, () => ({
    lon0: 115 + rng() * 40, lat0: -46 + rng() * 26,
    vlon: 0.5 + rng() * 0.8, vlat: (rng() - 0.5) * 0.5,
    r: 3 + rng() * 5, amp: 4 + rng() * 7,
  }));
  const priceMult = 0.75 + rng() * 0.7;

  // Broken-cloud texture that drifts east with the weather; contrast-stretched to 0..1.
  const texture = (lon, lat, t) =>
    Math.min(1, Math.max(0, (fbm(lon * 0.8 - t * 0.35, lat * 0.8 + t * 0.08) - 0.5) * 1.9 + 0.5));

  function cloudAt(lon, lat, t, forecast) {
    let clear = 1;
    const cosLat = Math.cos(lat * DEG);
    // The forecast sees the average texture; the actual sees the patchy one.
    const tex = forecast ? 0.65 : 0.3 + 0.7 * texture(lon, lat, t);
    for (const c of clouds) {
      const tt = forecast ? t + c.lag : t;
      const dx = (lon - (c.lon0 + c.vlon * (tt - 12))) * cosLat;
      const dy = lat - (c.lat0 + c.vlat * (tt - 12));
      const r = forecast ? c.r * c.rErr : c.r;
      const a = (forecast ? Math.min(0.95, c.amp * c.ampErr) : c.amp) * tex * Math.exp(-(dx * dx + dy * dy) / (2 * r * r));
      clear *= 1 - a;
    }
    return 1 - clear;
  }

  // t is market time (AEST, UTC+10) in hours.
  function clearSky(lon, lat, t) {
    const hourAngle = (t - 10 + lon / 15 - 12) * 15 * DEG;
    const phi = lat * DEG;
    const sinEl = Math.sin(phi) * Math.sin(decl) + Math.cos(phi) * Math.cos(decl) * Math.cos(hourAngle);
    return sinEl <= 0 ? 0 : 1080 * sinEl ** 1.15;
  }

  const ghi = (lon, lat, t, forecast = false) => clearSky(lon, lat, t) * (1 - 0.8 * cloudAt(lon, lat, t, forecast));

  function windAt(lon, lat, t) {
    let w = 4.5 + 1.5 * Math.sin(lon * 0.15 + lat * 0.2) + 1.2 * Math.sin(((t - 9) / 24) * 2 * Math.PI);
    const cosLat = Math.cos(lat * DEG);
    for (const f of fronts) {
      const dx = (lon - (f.lon0 + f.vlon * (t - 12))) * cosLat;
      const dy = lat - (f.lat0 + f.vlat * (t - 12));
      w += f.amp * Math.exp(-(dx * dx + dy * dy) / (2 * f.r * f.r));
    }
    w += Math.max(0, -lat - 32) * 0.25; // windier further south
    return Math.max(0, w);
  }

  // Duck curve, $/MWh: morning shoulder, negative-ish solar trough, evening peak.
  function price(region, t) {
    const g = (mu, s) => Math.exp(-(((t - mu) / s) ** 2));
    return (75 + 75 * g(7.5, 1.2) - 90 * g(12.5, 2.8) + 190 * g(18.75, 1.3)) * (REGION_PRICE[region] ?? 1) * priceMult;
  }

  const cloud = (lon, lat, t) => cloudAt(lon, lat, t, false);

  return { ghi, cloud, windAt, clearSky, price };
}

/** Per-site series for every 5-minute interval of the day. */
export function generateSeries(model, sites) {
  const n = STEPS_PER_DAY;
  const h = INTERVAL_MIN / 60;
  const out = new Map();

  for (const s of sites) {
    const [lon, lat] = s.lnglat;
    const cap = s.capacity_mw;
    const S = {
      actual_mw: new Float32Array(n),
      forecast_mw: new Float32Array(n),
      forecast_error: new Float32Array(n),
      dollars_lost: new Float32Array(n),
      predictability: new Array(n).fill(null),
      ghi: new Float32Array(n),
      wind: new Float32Array(n),
      price: new Float32Array(n),
      active: new Uint8Array(n),
    };
    const window = [];

    for (let i = 0; i < n; i++) {
      const t = i * h;
      const act = cap * Math.min(1, (model.ghi(lon, lat, t) / 1000) * 0.95);
      const fc = cap * Math.min(1, (model.ghi(lon, lat, t, true) / 1000) * 0.95);
      const miss = Math.abs(act - fc);
      const p = model.price(s.region, t);
      const active = model.clearSky(lon, lat, t) > 30;

      S.actual_mw[i] = act;
      S.forecast_mw[i] = fc;
      S.forecast_error[i] = (miss / cap) * 100;
      S.dollars_lost[i] = miss * h * (Math.max(p, 0) + 25);
      S.ghi[i] = model.ghi(lon, lat, t);
      S.wind[i] = model.windAt(lon, lat, t);
      S.price[i] = p;
      S.active[i] = active ? 1 : 0;

      window.push(S.forecast_error[i]);
      if (window.length > 12) window.shift();
      if (active) {
        const mean = window.reduce((a, b) => a + b, 0) / window.length;
        S.predictability[i] = Math.max(0, Math.min(1, 1 - mean / 20));
      }
    }
    out.set(s.id, S);
  }
  return out;
}

/** Weather grid frames on GRID_BOUNDS, row 0 = north. */
export function createGridSampler(model) {
  const { west, east, north, south, step } = GRID_BOUNDS;
  const nx = Math.round((east - west) / step) + 1;
  const ny = Math.round((north - south) / step) + 1;
  const cache = new Map();

  function frame(kind, i) {
    const key = `${kind}:${i}`;
    if (cache.has(key)) return cache.get(key);
    const t = (i * INTERVAL_MIN) / 60;
    const g = new Float32Array(nx * ny);
    for (let y = 0; y < ny; y++) {
      const lat = north - y * step;
      for (let x = 0; x < nx; x++) {
        const lon = west + x * step;
        g[y * nx + x] = kind === 'wind' ? model.windAt(lon, lat, t)
          : kind === 'clouds' ? model.cloud(lon, lat, t)
          : model.ghi(lon, lat, t);
      }
    }
    if (cache.size > 96) cache.delete(cache.keys().next().value);
    cache.set(key, g);
    return g;
  }

  return { spec: { west, north, step, nx, ny }, frame };
}
