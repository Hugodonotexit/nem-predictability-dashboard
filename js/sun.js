// Solar position (low-precision almanac formulas, good to ~0.1°): enough to tell
// which intervals a site can generate in, for any date, without any data.

import { INTERVAL_MIN, STEPS_PER_DAY } from './config.js';

const DEG = Math.PI / 180;

/** Sun elevation in degrees at (lat, lon) at time `ms` (epoch ms, UTC). */
export function sunElevation(lat, lon, ms) {
  const d = ms / 86400000 - 10957.5; // days since J2000.0
  const g = (357.529 + 0.98560028 * d) * DEG;
  const q = 280.459 + 0.98564736 * d;
  const L = (q + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * DEG;
  const e = (23.439 - 0.00000036 * d) * DEG;
  const dec = Math.asin(Math.sin(e) * Math.sin(L));
  const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L));
  const gmst = (18.697374558 + 24.06570982441908 * d) * 15 * DEG;
  const ha = gmst + lon * DEG - ra;
  const phi = lat * DEG;
  return Math.asin(Math.sin(phi) * Math.sin(dec) + Math.cos(phi) * Math.cos(dec) * Math.cos(ha)) / DEG;
}

/**
 * 1 for each interval of the market day whose midpoint has the sun above
 * `minElevation`. dayStartMs = 00:00 AEST of the day, as epoch ms.
 */
export function daylightMask([lon, lat], dayStartMs, minElevation = 2) {
  const out = new Uint8Array(STEPS_PER_DAY);
  const step = INTERVAL_MIN * 60e3;
  for (let i = 0; i < STEPS_PER_DAY; i++) {
    out[i] = sunElevation(lat, lon, dayStartMs + (i + 0.5) * step) > minElevation ? 1 : 0;
  }
  return out;
}
