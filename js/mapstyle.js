// Basemap style: OpenFreeMap vector tiles (OpenMapTiles schema, no API key),
// drawn with our own minimal, muted layers so the data stands out.

const TILEJSON = 'https://tiles.openfreemap.org/planet';
const GLYPHS = 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf';
const FONT = ['Noto Sans Regular'];
const NAME = ['coalesce', ['get', 'name:en'], ['get', 'name:latin'], ['get', 'name']];
const ATTRIBUTION =
  '<a href="https://openfreemap.org" target="_blank">OpenFreeMap</a> © <a href="https://www.openmaptiles.org/" target="_blank">OpenMapTiles</a> Data from <a href="https://www.openstreetmap.org/copyright" target="_blank">OpenStreetMap</a>';

export const MAP_COLORS = {
  dark: {
    land: '#0b1834', water: '#050c1d', coast: '#18305c', road: '#132650',
    state: '#2d4675', country: '#3d5b8f',
    label: '#7488b0', labelStrong: '#b4c3e0', stateLabel: '#3f5683', halo: '#050c1d',
    siteStroke: '#081227', siteMuted: '#3a4d75', selected: '#ffffff',
    grid: '#5f7fbd',
  },
  light: {
    land: '#f1f4f9', water: '#cddcee', coast: '#b2c5de', road: '#e0e6ef',
    state: '#a9b8cd', country: '#8b9db7',
    label: '#62728d', labelStrong: '#2a3750', stateLabel: '#9fadc2', halo: '#ffffff',
    siteStroke: '#ffffff', siteMuted: '#b5c0d2', selected: '#0f1b33',
    grid: '#7f92b3',
  },
};

export function basemapLayers(c) {
  return [
    { id: 'background', type: 'background', paint: { 'background-color': c.land } },
    // The weather raster is inserted just below 'water', so the ocean masks it to land.
    { id: 'water', type: 'fill', source: 'omt', 'source-layer': 'water', paint: { 'fill-color': c.water } },
    {
      id: 'coast', type: 'line', source: 'omt', 'source-layer': 'water',
      paint: { 'line-color': c.coast, 'line-width': ['interpolate', ['linear'], ['zoom'], 3, 0.6, 8, 1.2] },
    },
    {
      id: 'roads', type: 'line', source: 'omt', 'source-layer': 'transportation', minzoom: 5,
      filter: ['match', ['get', 'class'], ['motorway', 'trunk', 'primary'], true, false],
      paint: { 'line-color': c.road, 'line-width': ['interpolate', ['linear'], ['zoom'], 5, 0.4, 10, 1.6] },
    },
    {
      id: 'state-borders', type: 'line', source: 'omt', 'source-layer': 'boundary',
      filter: ['all', ['==', ['get', 'admin_level'], 4], ['!=', ['get', 'maritime'], 1]],
      paint: {
        'line-color': c.state,
        'line-width': ['interpolate', ['linear'], ['zoom'], 3, 0.7, 8, 1.4],
        'line-dasharray': [3, 2],
      },
    },
    {
      id: 'country-borders', type: 'line', source: 'omt', 'source-layer': 'boundary',
      filter: ['all', ['==', ['get', 'admin_level'], 2], ['!=', ['get', 'maritime'], 1]],
      paint: { 'line-color': c.country, 'line-width': 1 },
    },
    {
      id: 'state-labels', type: 'symbol', source: 'omt', 'source-layer': 'place', minzoom: 3.5, maxzoom: 7.5,
      filter: ['==', ['get', 'class'], 'state'],
      layout: {
        'text-field': NAME, 'text-font': FONT, 'text-transform': 'uppercase', 'text-letter-spacing': 0.25,
        'text-size': ['interpolate', ['linear'], ['zoom'], 4, 10, 7, 13],
      },
      paint: { 'text-color': c.stateLabel, 'text-halo-color': c.halo, 'text-halo-width': 1 },
    },
    {
      id: 'town-labels', type: 'symbol', source: 'omt', 'source-layer': 'place', minzoom: 6.5,
      filter: ['==', ['get', 'class'], 'town'],
      layout: { 'text-field': NAME, 'text-font': FONT, 'text-size': 11 },
      paint: { 'text-color': c.label, 'text-halo-color': c.halo, 'text-halo-width': 1.2 },
    },
    {
      id: 'city-labels', type: 'symbol', source: 'omt', 'source-layer': 'place', minzoom: 3,
      filter: ['==', ['get', 'class'], 'city'],
      layout: { 'text-field': NAME, 'text-font': FONT, 'text-size': ['interpolate', ['linear'], ['zoom'], 3, 10, 8, 14] },
      paint: { 'text-color': c.labelStrong, 'text-halo-color': c.halo, 'text-halo-width': 1.4 },
    },
  ];
}

export function buildStyle(theme) {
  return {
    version: 8,
    glyphs: GLYPHS,
    sources: { omt: { type: 'vector', url: TILEJSON, attribution: ATTRIBUTION } },
    layers: basemapLayers(MAP_COLORS[theme]),
  };
}
