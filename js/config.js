// Static configuration: market time, regions, interconnectors, metrics, weather layers, colour ramps.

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

// Where each region's price card sits on the map: offshore, clear of the sites.
// `anchor` is the side of the card at `at` (MapLibre marker anchors), so cards grow out to sea.
export const REGION_ANCHORS = {
  QLD1: { at: [154.6, -23.2], anchor: 'left' },
  NSW1: { at: [153.8, -31.6], anchor: 'left' },
  VIC1: { at: [144.6, -39.5], anchor: 'right' },
  SA1:  { at: [135.4, -35.4], anchor: 'right' },
  TAS1: { at: [148.6, -42.0], anchor: 'left' },
};

// NEM interconnectors, by AEMO id. A positive flow runs from `from` to `to`.
// `at` places the flow marker near where the link crosses the border; `bearing` is the
// compass direction from `from` to `to` there (0 = north, 90 = east).
export const INTERCONNECTORS = {
  'NSW1-QLD1': { label: 'QNI',           from: 'NSW1', to: 'QLD1', at: [150.9, -28.65], anchor: 'right', bearing: 0 },
  'N-Q-MNSP1': { label: 'Directlink',    from: 'NSW1', to: 'QLD1', at: [153.65, -28.2], anchor: 'left', bearing: 0 },
  'VIC1-NSW1': { label: 'VIC–NSW',       from: 'VIC1', to: 'NSW1', at: [147.6, -36.0], bearing: 20 },
  'V-SA':      { label: 'Heywood',       from: 'VIC1', to: 'SA1',  at: [141.0, -38.1], bearing: 270 },
  'V-S-MNSP1': { label: 'Murraylink',    from: 'VIC1', to: 'SA1',  at: [141.0, -34.6], bearing: 270 },
  'NSW1-SA1':  { label: 'EnergyConnect', from: 'NSW1', to: 'SA1',  at: [141.0, -33.0], bearing: 270 },
  'T-V-MNSP1': { label: 'Basslink',      from: 'TAS1', to: 'VIC1', at: [146.6, -39.8], anchor: 'left', bearing: 0 },
};

// Site fuel filter.
export const FUELS = {
  all:   { label: 'Solar + wind' },
  solar: { label: 'Solar' },
  wind:  { label: 'Wind' },
};

/** A usable number: not null/undefined/NaN. Live data marks gaps with NaN. */
export const isNum = (v) => v != null && !Number.isNaN(v);
/** Format a value, or an em dash for a gap. */
export const show = (v, format) => (isNum(v) ? format(v) : '—');

const audCompact = new Intl.NumberFormat('en-AU', { style: 'currency', currency: 'AUD', notation: 'compact', maximumFractionDigits: 1 });
const audWhole = new Intl.NumberFormat('en-AU', { style: 'currency', currency: 'AUD', maximumFractionDigits: 0 });
export const fmtAUD = (v) => (Math.abs(v) >= 10000 ? audCompact : audWhole).format(v);
export const fmtMW = (v) => show(v, (x) => (Math.abs(x) >= 10000
  ? `${(x / 1000).toFixed(1)} GW` : `${Math.round(x).toLocaleString('en-AU')} MW`));
/** $/MWh: "$85", "$1,250", "−$12.40". */
export const fmtPrice = (v) => show(v, (x) => {
  const abs = Math.abs(x);
  const body = abs >= 1000 ? Math.round(abs).toLocaleString('en-AU') : abs >= 100 ? abs.toFixed(0) : abs.toFixed(2);
  return `${x < 0 ? '−' : ''}$${body}`;
});
// Market dates are 'YYYY-MM-DD' in AEST.
const MARKET_OFFSET_MS = 10 * 3600e3;
export const dayStartMs = (date) => Date.parse(`${date}T00:00:00+10:00`);
export const marketDate = (ms) => new Date(ms + MARKET_OFFSET_MS).toISOString().slice(0, 10);
export const todayAEST = () => marketDate(Date.now());
export const addDays = (date, n) => marketDate(dayStartMs(date) + n * 86400e3);
const dayFmt = new Intl.DateTimeFormat('en-AU', { day: 'numeric', month: 'short', timeZone: 'Australia/Brisbane' });
/** '2026-12-01' -> '1 Dec' */
export const fmtDay = (date) => dayFmt.format(new Date(dayStartMs(date)));
/** Interval index of the market day that contains `ms`. */
export const intervalOf = (ms) => Math.floor(((ms + MARKET_OFFSET_MS) % 86400e3) / (INTERVAL_MIN * 60e3));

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
    hint: '|actual − forecast| × regional price, per interval',
    ramp: 'orange',
    domain: 'auto',
    format: fmtAUD,
    hourly: 'sum',
  },
  predictability: {
    label: 'Predictability',
    hint: '0–1, higher is easier to predict; method below',
    ramp: 'blue',
    domain: 'range', // the day's spread across sites (main.js computeDomains)
    format: (v) => v.toFixed(2),
    hourly: 'wmean',
    hourlyDomain: 'fixed', // others scale the hourly grid to the day's max
  },
  ghi: {
    label: 'Irradiance',
    hint: 'Global horizontal irradiance (GHI), solar sites',
    ramp: 'gold',
    domain: [0, 1050],
    format: (v) => `${Math.round(v)} W/m²`,
    hourly: 'wmean',
    hourlyDomain: 'fixed',
  },
};
export const DEFAULT_METRIC = 'forecast_error';
// When the chosen metric has no data for the day, fall back to the first available one.
export const METRIC_FALLBACK = ['forecast_error', 'ghi', 'predictability', 'dollars_lost'];

/**
 * Rough PV conversion used for both actual and forecast output until metered
 * (AEMO SCADA) actuals are wired in: linear in GHI, clipped at capacity.
 */
export const ghiToMw = (ghi, capacityMw) => capacityMw * Math.min(1, Math.max(0, ghi) * 0.00095);

// Solcast API (live mode). Requests go through server.py's /solcast proxy.
export const SOLCAST = {
  // 5-minute periods match NEM dispatch intervals. Use 'PT30M' if your plan rejects PT5M.
  period: 'PT5M',
  // Fetched in one call per site per endpoint; all are stored.
  outputParameters: ['ghi', 'clearsky_ghi', 'cloud_opacity', 'wind_speed_10m'],
  liveHours: 168,            // the live endpoint covers the past 7 days
  historicDays: 7,           // days per historic call, around the selected day (max 31)
  historicLagDays: 7,        // historic plans end this many days ago; the live endpoint covers the rest
  maxForecastHours: 336,     // 14 days
  minForecastHours: 48,
  refetchAfterMin: 30,       // don't re-request a site's live/forecast data younger than this
  concurrency: 3,
};

// Gridded weather layers, drawn over land beneath the sites.
// alpha = [at low, at high]; opacity reaches the high value at `knee` (0..1) of the domain.
// `field` is the site series that live mode interpolates between sites.
export const WEATHER = {
  irradiance: {
    label: 'Sun',
    long: 'Solar irradiance (GHI)',
    ramp: 'gold',
    domain: [0, 1050],
    alpha: [0, 0.5],
    knee: 0.6,
    field: 'ghi',
    format: (v) => show(v, (x) => `${Math.round(x)} W/m²`),
  },
  wind: {
    label: 'Wind',
    long: 'Wind speed',
    ramp: 'aqua',
    domain: [0, 16],
    alpha: [0.04, 0.6],
    knee: 0.6,
    field: 'wind',
    format: (v) => show(v, (x) => `${x.toFixed(1)} m/s`),
  },
  none: { label: 'Off' },
};
export const DEFAULT_WEATHER = 'irradiance';

// "Where to build": predictability a new farm would have (data/siting.json, tools/build_siting.py).
// Painted over land like the weather layers (one or the other); domain comes from the data.
export const SITING = {
  solar: { label: 'Solar', long: 'Predictability, new solar farm', ramp: 'violet', alpha: [0.6, 0.78] },
  wind: { label: 'Wind', long: 'Predictability, new wind farm', ramp: 'violet', alpha: [0.6, 0.78] },
  off: { label: 'Off' },
};

// Regional price colours ($/MWh): negative, normal, high, extreme.
export const PRICE_BANDS = [
  { upTo: 0, light: '#2f7de1', dark: '#5aa6ff', label: 'Negative' },
  { upTo: 150, light: '#6b7b95', dark: '#93a4c6', label: 'Normal' },
  { upTo: 500, light: '#e0790b', dark: '#f59a3c', label: 'High' },
  { upTo: Infinity, light: '#d23f3f', dark: '#ff6b6b', label: 'Extreme' },
];
export const priceColor = (p, theme) => (isNum(p) ? PRICE_BANDS.find((b) => p <= b.upTo)[theme] : null);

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
  aqua: {
    light: ['#b3ecdd', '#5fd6ba', '#00b894', '#008c71', '#005e4c'],
    dark:  ['#003f35', '#006b58', '#00a888', '#45d6b5', '#b4f3e3'],
  },
  // The "Where to build" layer: a hue of its own, so its scores aren't read on the farm dots' scale.
  violet: {
    light: ['#e3d9fb', '#c0a9f5', '#9a78ea', '#7350cf', '#4b2f99'],
    dark:  ['#2b1d63', '#4a33a3', '#7a5be0', '#ab95f5', '#e2d9fe'],
  },
};

// Which ramp step to use for a single line/sparkline in each theme.
export const LINE_STEP = { light: 2, dark: 3 };
