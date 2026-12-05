// Data access. Everything the dashboard reads goes through here, so swapping the
// synthetic sample for real outputs (e.g. a nightly pipeline writing JSON to /data)
// only touches this module.

import { createSampleModel, generateSeries, createGridSampler } from './sample.js';

/**
 * @typedef {Object} Site
 * @property {string} id
 * @property {string} name
 * @property {string} duid
 * @property {string} region        NEM region id, e.g. "NSW1"
 * @property {number} capacity_mw
 * @property {[number, number]} lnglat
 */

/** Site registry. @returns {Promise<{ sites: Site[], meta: Object }>} */
export async function loadSites() {
  const res = await fetch('data/sites.geojson');
  if (!res.ok) throw new Error(`Failed to load sites: ${res.status}`);
  const fc = await res.json();
  const sites = fc.features.map((f) => ({ ...f.properties, lnglat: f.geometry.coordinates }));
  return { sites, meta: fc.meta ?? {} };
}

/**
 * One market day: per-site series (288 × 5-min intervals) and weather grid frames.
 *
 * series: Map<siteId, { actual_mw, forecast_mw, forecast_error, dollars_lost,
 *                       predictability (null at night), ghi, wind, price, active }>
 * grid:   { spec: { west, north, step, nx, ny }, frame(kind, index) -> Float32Array }
 */
export async function loadDay(date, sites) {
  // TODO: replace with real data, e.g. fetch(`data/days/${date}.json`) for series
  // and pre-rendered grid frames for weather.
  const model = createSampleModel(date);
  return { date, series: generateSeries(model, sites), grid: createGridSampler(model), sample: true };
}
