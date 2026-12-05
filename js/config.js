// Static configuration: market time, regions, metrics, weather layers, colour ramps.

export const INTERVAL_MIN = 5;                          // NEM dispatch interval
export const STEPS_PER_DAY = (24 * 60) / INTERVAL_MIN;  // 288
export const MARKET_TZ = 'AEST';                        // NEM market time is UTC+10 all year
export const DEFAULT_INDEX = (12 * 60 + 30) / INTERVAL_MIN;

// MapLibre uses [lng, lat].
export const MAX_BOUNDS = [[88, -56], [180, 6]];

// Approximate extents, used for "zoom to region" and the initial view.
export const REGIONS = {
  ALL:  { label: 'All NEM',   bounds: [[129, -43.8], [154, -10]] },
  QLD1: { label: 'QLD',       bounds: [[138, -29.2], [153.6, -10]] },
  NSW1: { label: 'NSW + ACT', bounds: [[141, -37.6], [153.7, -28.1]] },
  VIC1: { label: 'VIC',       bounds: [[140.9, -39.2], [150, -33.9]] },
  SA1:  { label: 'SA',        bounds: [[129, -38.1], [141, -26]] },
  TAS1: { label: 'TAS',       bounds: [[144.5, -43.7], [148.5, -39.5]] },
};
export const REGION_ORDER = ['QLD1', 'NSW1', 'VIC1', 'SA1', 'TAS1'];
export const regionShort = (id) => id.replace(/1$/, '');

const audCompact = new Intl.NumberFormat('en-AU', { style: 'currency', currency: 'AUD', notation: 'compact', maximumFractionDigits: 1 });
const audWhole = new Intl.NumberFormat('en-AU', { style: 'currency', currency: 'AUD', maximumFractionDigits: 0 });
export const fmtAUD = (v) => (Math.abs(v) >= 10000 ? audCompact : audWhole).format(v);
export const fmtMW = (v) => `${Math.round(v).toLocaleString('en-AU')} MW`;
export const fmtClock = (i) => {
  const m = i * INTERVAL_MIN;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};

// Site metrics: each reads series[key][i]. `domain: 'auto'` is computed from the day's data.
// `hourly` says how the region × hour grid aggregates it.
export const METRICS = {
  forecast_error: {
    label: 'Forecast error',
    hint: '|actual − forecast| as % of capacity',
    ramp: 'magenta',
    domain: [0, 20],
    format: (v) => `${v.toFixed(1)}%`,
    hourly: 'wmean',
  },
  dollars_lost: {
    label: 'Modelled $ lost',
    hint: 'Imbalance cost of the miss, per interval',
    ramp: 'orange',
    domain: 'auto',
    format: fmtAUD,
    hourly: 'sum',
  },
  predictability: {
    label: 'Predictability',
    hint: '0–1 score over the last hour',
    ramp: 'blue',
    domain: [0, 1],
    format: (v) => v.toFixed(2),
    hourly: 'wmean',
    hourlyDomain: 'fixed', // others scale the hourly grid to the day's max
  },
};
export const DEFAULT_METRIC = 'forecast_error';

// Gridded weather layers, drawn over land beneath the sites.
// alpha = [at low, at high]; opacity reaches the high value at `knee` (0..1) of the domain.
export const WEATHER = {
  clouds: {
    label: 'Clouds',
    long: 'Cloud cover',
    ramp: 'cloud',
    domain: [0, 1],
    alpha: [0, 0.66],
    knee: 1,
    format: (v) => `${Math.round(v * 100)}%`,
  },
  irradiance: {
    label: 'Sun',
    long: 'Solar irradiance (GHI)',
    ramp: 'gold',
    domain: [0, 1050],
    alpha: [0, 0.5],
    knee: 0.6,
    format: (v) => `${Math.round(v)} W/m²`,
  },
  wind: {
    label: 'Wind',
    long: 'Wind speed (100 m)',
    ramp: 'aqua',
    domain: [0, 16],
    alpha: [0.04, 0.6],
    knee: 0.6,
    format: (v) => `${v.toFixed(1)} m/s`,
  },
  none: { label: 'Off' },
};
export const DEFAULT_WEATHER = 'clouds';

// Extent of the weather grid.
export const GRID_BOUNDS = { west: 110, east: 156, north: -9, south: -45, step: 0.25 };

// Sequential single-hue ramps, 5 stops, low → high.
// Light: dark end = high. Dark: bright end = high, so high values glow against navy.
export const RAMPS = {
  magenta: {
    light: ['#f6c1d6', '#ee7fac', '#d94b85', '#a8326a', '#741c4b'],
    dark:  ['#5a1a3f', '#93306a', '#d4498a', '#ef86b4', '#fbd0e2'],
  },
  orange: {
    light: ['#f9c9a6', '#f59a5e', '#f47230', '#c4541b', '#86360c'],
    dark:  ['#5e2a10', '#9a4416', '#e2652a', '#f59a62', '#fdd6b8'],
  },
  blue: {
    light: ['#a9cdf7', '#6aabf1', '#257de0', '#1757ac', '#0e3d7e'],
    dark:  ['#173f7a', '#2265bd', '#338ced', '#7bb8f6', '#cfe5fd'],
  },
  gold: {
    light: ['#fde9b0', '#f9cf5a', '#f2a600', '#c98700', '#8f5f00'],
    dark:  ['#4a3600', '#8a6400', '#d29405', '#f5be3a', '#ffe7a3'],
  },
  cloud: {
    light: ['#d3dbe8', '#b3c0d4', '#909fba', '#6c7d9c', '#4e5f80'],
    dark:  ['#3a4f7a', '#62769e', '#94a5c4', '#c9d3e6', '#f2f5fb'],
  },
  aqua: {
    light: ['#b3ecdd', '#5fd6ba', '#00b894', '#008c71', '#005e4c'],
    dark:  ['#003f35', '#006b58', '#00a888', '#45d6b5', '#b4f3e3'],
  },
};

// Which ramp step to use for a single line/sparkline in each theme.
export const LINE_STEP = { light: 2, dark: 3 };
