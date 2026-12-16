/**
 * "Where to build": how predictable a new solar or wind farm's output would be across the NEM, from
 * data/siting.json (built by tools/build_siting.py from satellite irradiance and ERA5 wind), and
 * what the map says about a clicked spot: its score, how it ranks, the nearest HV line and farm.
 *
 * The grid: { west, north, step, nx, ny } with west/north the centre of the first cell; values are
 * row-major from the north, NaN where a cell has no NEM land.
 */

const KM_PER_DEG = 111.2;

/** { year, periods, grid, attribution, kinds: { solar|wind: { frame, cf, sorted, domain, measure, source, model } } } or null. */
export async function loadSiting() {
  try {
    const res = await fetch('data/siting.json');
    if (!res.ok) return null;
    const raw = await res.json();
    const kinds = {};
    for (const kind of ['solar', 'wind']) {
      const k = raw[kind];
      if (!Array.isArray(k?.values) || k.values.length !== raw.grid.nx * raw.grid.ny) continue;
      const frame = Float32Array.from(k.values, (v) => (v == null ? NaN : v));
      const cf = Array.isArray(k.capacity_factor) && k.capacity_factor.length === frame.length
        ? Float32Array.from(k.capacity_factor, (v) => (v == null ? NaN : v)) : null;
      const sorted = k.values.filter((v) => v != null).sort((a, b) => a - b);
      if (sorted.length) kinds[kind] = { ...k, frame, cf, sorted, domain: spread(sorted) };
    }
    return Object.keys(kinds).length ? { ...raw, kinds } : null;
  } catch {
    return null;
  }
}

/** The colour scale: 2nd to 98th percentile of the cells, rounded out to 0.02. */
function spread(sorted) {
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  let lo = Math.floor(at(0.02) * 50) / 50;
  let hi = Math.ceil(at(0.98) * 50) / 50;
  if (hi - lo < 0.04) { lo -= 0.02; hi += 0.02; }
  return [lo, hi];
}

/**
 * The score at a point, blended between cell centres as the map draws it; null outside the cells
 * that have a score (the sea, the NT, WA).
 */
export const scoreAt = (siting, kind, lon, lat) => sample(siting, siting?.kinds[kind]?.frame, lon, lat);

/** The generic farm's average output there, as a share of capacity; null if unknown. */
export const capacityFactorAt = (siting, kind, lon, lat) => sample(siting, siting?.kinds[kind]?.cf, lon, lat);

function sample(siting, f, lon, lat) {
  if (!f) return null;
  const { west, north, step, nx, ny } = siting.grid;
  const gx = (lon - west) / step;
  const gy = (north - lat) / step;
  const cx = Math.round(gx);
  const cy = Math.round(gy);
  if (cx < 0 || cy < 0 || cx >= nx || cy >= ny || Number.isNaN(f[cy * nx + cx])) return null;
  const x = Math.min(nx - 1.001, Math.max(0, gx));
  const y = Math.min(ny - 1.001, Math.max(0, gy));
  const x0 = x | 0;
  const y0 = y | 0;
  const fx = x - x0;
  const fy = y - y0;
  let sum = 0;
  let wsum = 0;
  for (let q = 0; q < 4; q++) {
    const v = f[(y0 + (q >> 1)) * nx + x0 + (q & 1)];
    if (Number.isNaN(v)) continue;
    const w = (q & 1 ? fx : 1 - fx) * (q >> 1 ? fy : 1 - fy);
    sum += v * w;
    wsum += w;
  }
  return wsum > 0 ? sum / wsum : null;
}

/** Share of scored cells (0–1) with a lower score than v. */
export function shareBelow(siting, kind, v) {
  const s = siting.kinds[kind].sorted;
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (s[mid] < v) lo = mid + 1; else hi = mid;
  }
  return lo / s.length;
}

// Distances on a flat projection around the point: within a few hundred km that's close enough.
const flat = (lat0) => {
  const kx = KM_PER_DEG * Math.cos((lat0 * Math.PI) / 180);
  return ([lon, lat]) => [lon * kx, lat * KM_PER_DEG];
};

/** The closest HV line: { km, kv, name } or null. */
export function nearestLine(network, lon, lat) {
  if (!network?.features?.length) return null;
  const proj = flat(lat);
  const [px, py] = proj([lon, lat]);
  let best = null;
  for (const f of network.features) {
    const g = f.geometry;
    const lines = g?.type === 'LineString' ? [g.coordinates] : g?.type === 'MultiLineString' ? g.coordinates : [];
    for (const line of lines) {
      for (let i = 1; i < line.length; i++) {
        const [ax, ay] = proj(line[i - 1]);
        const [bx, by] = proj(line[i]);
        const dx = bx - ax;
        const dy = by - ay;
        const len2 = dx * dx + dy * dy;
        const t = len2 > 0 ? Math.min(1, Math.max(0, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
        const d = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
        if (!best || d < best.km) best = { km: d, kv: f.properties?.kv ?? null, name: f.properties?.name ?? '' };
      }
    }
  }
  return best;
}

/** The closest existing farm of a fuel: { site, km } or null. */
export function nearestSite(sites, fuel, lon, lat) {
  const proj = flat(lat);
  const [px, py] = proj([lon, lat]);
  let best = null;
  for (const s of sites) {
    if (s.fuel !== fuel || !s.lnglat) continue;
    const [x, y] = proj(s.lnglat);
    const d = Math.hypot(px - x, py - y);
    if (!best || d < best.km) best = { site: s, km: d };
  }
  return best;
}
