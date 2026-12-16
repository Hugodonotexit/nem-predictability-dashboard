// Synthetic sample data for the demo, deterministic per date (the same day always looks the same).
// Only data.js imports this.
//
// Model: clear-sky irradiance from sun position, minus moving cloud systems, and wind
// from drifting fronts. "Actual" sees broken cloud and gusts; the "forecast" sees smooth
// clouds and fronts that arrive early or late and are mis-sized, so errors spike as
// weather passes. Each site also has its own lasting level of short-term flicker (local
// climate and terrain) that no forecast sees, so some sites are steadily harder to predict
// than others, as real ones are. Prices follow a duck curve; flows lean towards the dearer region.

import { STEPS_PER_DAY, INTERVAL_MIN, GRID_BOUNDS, INTERCONNECTORS } from './config.js';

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
    lag: (rng() - 0.5) * 3, ampErr: 0.7 + rng() * 0.6,
  }));
  const priceMult = 0.75 + rng() * 0.7;
  const spikes = Object.fromEntries(Object.keys(REGION_PRICE).map((r) => [r, { at: 17 + rng() * 3, amp: rng() < 0.35 ? 300 + rng() * 900 : 0 }]));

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

  // Wind speed at hub height. The forecast sees each front early or late and mis-sized.
  function windAt(lon, lat, t, forecast = false) {
    let w = 4.5 + 1.5 * Math.sin(lon * 0.15 + lat * 0.2) + 1.2 * Math.sin(((t - 9) / 24) * 2 * Math.PI);
    const cosLat = Math.cos(lat * DEG);
    for (const f of fronts) {
      const tt = forecast ? t + f.lag : t;
      const dx = (lon - (f.lon0 + f.vlon * (tt - 12))) * cosLat;
      const dy = lat - (f.lat0 + f.vlat * (tt - 12));
      w += (forecast ? f.amp * f.ampErr : f.amp) * Math.exp(-(dx * dx + dy * dy) / (2 * f.r * f.r));
    }
    w += Math.max(0, -lat - 32) * 0.25; // windier further south
    if (!forecast) w *= 0.85 + 0.3 * texture(lon * 3, lat * 3, t * 2); // gusts the forecast can't see
    return Math.max(0, w);
  }

  // Duck curve, $/MWh: morning shoulder, negative-ish solar trough, evening peak, sometimes a spike.
  function price(region, t) {
    const g = (mu, s) => Math.exp(-(((t - mu) / s) ** 2));
    const sp = spikes[region] ?? { at: 0, amp: 0 };
    return (75 + 75 * g(7.5, 1.2) - 90 * g(12.5, 2.8) + 190 * g(18.75, 1.3)) * (REGION_PRICE[region] ?? 1) * priceMult
      + sp.amp * g(sp.at, 0.35);
  }

  // Operational demand, MW: morning and evening peaks, midday dip from rooftop solar.
  function demand(region, t) {
    const g = (mu, s) => Math.exp(-(((t - mu) / s) ** 2));
    const [base, swing] = REGION_DEMAND[region] ?? [1000, 300];
    return base + swing * (0.55 * g(7.5, 1.6) - 0.6 * g(12.5, 2.6) + g(18.5, 2) - 0.45 * g(3.5, 2.5));
  }

  // Fast flicker (passing cloud, turbulence) on a scale of tens of minutes, 0..1.
  const flicker = (lon, lat, t) => fbm(lon * 4.3 + t * 3.1 + 40, lat * 4.3 - t * 1.7 + 40);

  return { ghi, windAt, clearSky, price, demand, flicker };
}

const REGION_DEMAND = { QLD1: [6400, 1500], NSW1: [7600, 2000], VIC1: [5000, 1300], SA1: [1300, 450], TAS1: [1100, 160] };
// Rough transfer limits, MW: [from → to, to → from].
const IC_LIMITS = {
  'NSW1-QLD1': [700, 1200], 'N-Q-MNSP1': [180, 180], 'VIC1-NSW1': [1600, 1300], 'V-SA': [650, 650],
  'V-S-MNSP1': [220, 200], 'NSW1-SA1': [150, 150], 'T-V-MNSP1': [480, 480],
};

/** Regional prices and demand, and interconnector flows that lean towards the dearer region. */
export function generateMarket(model) {
  const n = STEPS_PER_DAY;
  const h = INTERVAL_MIN / 60;
  const regions = {};
  for (const r of Object.keys(REGION_PRICE)) {
    const price = new Float32Array(n);
    const demand = new Float32Array(n);
    for (let i = 0; i < n; i++) { price[i] = model.price(r, i * h); demand[i] = model.demand(r, i * h); }
    regions[r] = { price, demand };
  }
  const interconnectors = {};
  for (const [id, ic] of Object.entries(INTERCONNECTORS)) {
    const [exp, imp] = IC_LIMITS[id];
    const flow = new Float32Array(n);
    const phase = (hash(id) % 628) / 100;
    for (let i = 0; i < n; i++) {
      const spread = regions[ic.to].price[i] - regions[ic.from].price[i];
      const f = spread * 6 + 0.35 * exp * Math.sin((i * h) / 24 * 2 * Math.PI + phase);
      flow[i] = Math.max(-imp, Math.min(exp, f));
    }
    interconnectors[id] = { flow, export: new Float32Array(n).fill(exp), import: new Float32Array(n).fill(-imp) };
  }
  return { regions, interconnectors };
}

/** Turbine power curve: cut-in 3 m/s, rated at 12.5 m/s, cut-out at 25 m/s. Returns 0..1. */
function windPower(w) {
  if (w < 3 || w >= 25) return 0;
  if (w >= 12.5) return 1;
  return (w ** 3 - 27) / (12.5 ** 3 - 27);
}

/**
 * Per-site series for every 5-minute interval of the day. Solar output follows irradiance,
 * wind output a power curve. Predictability is filled in later by js/predictability.js.
 */
/** How much short-term flicker a site sees, 0.2..1.8, the same every day (local climate, terrain). */
const flickerCache = new Map();
function siteFlicker(site) {
  let f = flickerCache.get(site.id);
  if (f == null) { f = 0.2 + 1.6 * mulberry32(hash(`flicker:${site.id}`))(); flickerCache.set(site.id, f); }
  return f;
}

/** A site's output (MW) at hour t: from wind speed for wind farms, irradiance for solar farms. */
function outputAt(model, site, t, forecast = false) {
  const [lon, lat] = site.lnglat;
  const cap = site.capacity_mw;
  const mw = site.fuel === 'wind'
    ? cap * windPower(model.windAt(lon, lat, t, forecast))
    : cap * Math.min(1, (model.ghi(lon, lat, t, forecast) / 1000) * 0.95);
  if (forecast) return mw;
  const wobble = siteFlicker(site) * (site.fuel === 'wind' ? 0.18 : 0.13) * (2 * model.flicker(lon, lat, t) - 1);
  return Math.max(0, Math.min(cap, mw * (1 + wobble)));
}

/**
 * Each site's actual and forecast output for the day, and each region's price, for history:
 * { actual: Map<siteId, Float32Array(288)>, forecast: Map<…>, price: { region: Float32Array(288) } }.
 */
export function generateOutput(model, sites) {
  const h = INTERVAL_MIN / 60;
  const series = (forecast) => new Map(sites.map((s) => [s.id, Float32Array.from({ length: STEPS_PER_DAY }, (_, i) => outputAt(model, s, i * h, forecast))]));
  const price = Object.fromEntries(Object.keys(REGION_PRICE).map((r) => [r, Float32Array.from({ length: STEPS_PER_DAY }, (_, i) => model.price(r, i * h))]));
  return { actual: series(false), forecast: series(true), price };
}

export function generateSeries(model, sites, market) {
  const n = STEPS_PER_DAY;
  const h = INTERVAL_MIN / 60;
  const out = new Map();

  for (const s of sites) {
    const [lon, lat] = s.lnglat;
    const cap = s.capacity_mw;
    const wind = s.fuel === 'wind';
    const S = {
      actual_mw: new Float32Array(n),
      forecast_mw: new Float32Array(n),
      forecast_error: new Float32Array(n),
      dollars_lost: new Float32Array(n),
      predictability: new Array(n).fill(null),
      ghi: new Float32Array(n),
      wind: new Float32Array(n),
      price: market.regions[s.region]?.price ?? new Float32Array(n),
      curtailed: new Uint8Array(n),
      active: new Uint8Array(n),
    };

    for (let i = 0; i < n; i++) {
      const t = i * h;
      const act = outputAt(model, s, t);
      const fc = outputAt(model, s, t, true);
      const miss = Math.abs(act - fc);

      S.actual_mw[i] = act;
      S.forecast_mw[i] = fc;
      S.forecast_error[i] = (miss / cap) * 100;
      S.dollars_lost[i] = miss * h * Math.abs(S.price[i]);
      S.ghi[i] = wind ? NaN : model.ghi(lon, lat, t);
      S.wind[i] = model.windAt(lon, lat, t);
      S.active[i] = wind || model.clearSky(lon, lat, t) > 30 ? 1 : 0;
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
        g[y * nx + x] = kind === 'wind' ? model.windAt(lon, lat, t) : model.ghi(lon, lat, t);
      }
    }
    if (cache.size > 96) cache.delete(cache.keys().next().value);
    cache.set(key, g);
    return g;
  }

  return { spec: { west, north, step, nx, ny }, frame };
}
