// A map-wide weather layer from per-site values (live mode): inverse-distance weighting
// between the nearest sites that have data, fading out away from them. Same interface as
// the demo's grid sampler (sample.js): { spec, frame(kind, index) }. Each frame also
// carries `frame.alpha` (0–1 per cell), which the map painter uses to fade the edges.

import { GRID_BOUNDS, WEATHER, STEPS_PER_DAY, isNum } from './config.js';

const NEAREST = 6;       // sites mixed into each cell
const REACH_DEG = 2.2;   // cells further than this from every site stay empty
const SOLID_DEG = 1.0;   // fully opaque within this distance of a site, fading out to REACH_DEG

/** Opacity by distance to the nearest site with data: 1 near it, easing to 0 at the reach. */
function fade(d) {
  if (d <= SOLID_DEG) return 1;
  const t = Math.min(1, (d - SOLID_DEG) / (REACH_DEG - SOLID_DEG));
  return 1 - t * t * (3 - 2 * t);
}

export function createSiteGrid(sites, series) {
  const { west, east, north, south, step } = GRID_BOUNDS;
  const nx = Math.round((east - west) / step) + 1;
  const ny = Math.round((north - south) / step) + 1;
  const cells = nx * ny;

  // For each cell, its nearest sites and their weights (fixed for the day).
  const idx = new Int16Array(cells * NEAREST).fill(-1);
  const wts = new Float32Array(cells * NEAREST);
  const near = new Float32Array(cells * NEAREST); // opacity from each site's distance
  const pts = sites.map((s) => s.lnglat);
  for (let y = 0; y < ny; y++) {
    const lat = north - y * step;
    const cosLat = Math.cos((lat * Math.PI) / 180);
    for (let x = 0; x < nx; x++) {
      const lon = west + x * step;
      const best = [];
      for (let k = 0; k < pts.length; k++) {
        const dx = (pts[k][0] - lon) * cosLat;
        const dy = pts[k][1] - lat;
        const d2 = dx * dx + dy * dy;
        if (d2 > REACH_DEG * REACH_DEG) continue;
        if (best.length < NEAREST) best.push([d2, k]);
        else if (d2 < best[NEAREST - 1][0]) best[NEAREST - 1] = [d2, k];
        else continue;
        best.sort((a, b) => a[0] - b[0]);
      }
      const o = (y * nx + x) * NEAREST;
      best.forEach(([d2, k], j) => {
        const d = Math.sqrt(d2);
        idx[o + j] = k;
        // 1/d² weighting, tapering to zero at the edge of reach.
        wts[o + j] = (1 / (d2 + 0.01)) * Math.max(0, 1 - d / REACH_DEG);
        near[o + j] = fade(d);
      });
    }
  }

  const values = Object.fromEntries(Object.entries(WEATHER).filter(([, w]) => w.field)
    .map(([kind, w]) => [kind, sites.map((s) => series.get(s.id)?.[w.field])]));
  const cache = new Map();

  function frame(kind, i) {
    const key = `${kind}:${i}`;
    if (cache.has(key)) return cache.get(key);
    const g = new Float32Array(cells).fill(NaN);
    const alpha = new Float32Array(cells);
    const vals = values[kind];
    if (vals && i >= 0 && i < STEPS_PER_DAY) {
      for (let c = 0; c < cells; c++) {
        let sum = 0;
        let w = 0;
        let a = 0;
        for (let j = 0, o = c * NEAREST; j < NEAREST; j++, o++) {
          const k = idx[o];
          if (k < 0) break;
          const v = vals[k]?.[i];
          if (!isNum(v)) continue;
          sum += v * wts[o];
          w += wts[o];
          if (near[o] > a) a = near[o];
        }
        if (w > 0) {
          g[c] = sum / w;
          alpha[c] = a;
        }
      }
    }
    g.alpha = alpha;
    if (cache.size > 96) cache.delete(cache.keys().next().value);
    cache.set(key, g);
    return g;
  }

  return { spec: { west, north, step, nx, ny }, frame };
}
