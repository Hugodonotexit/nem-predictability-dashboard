/* global maplibregl */
import { REGIONS, MAX_BOUNDS, GRID_BOUNDS, RAMPS } from './config.js';
import { buildStyle, basemapLayers, MAP_COLORS } from './mapstyle.js';
import { rampAt, hexToRgb } from './scale.js';

const DEG = Math.PI / 180;
const EMPTY = { type: 'FeatureCollection', features: [] };

// Circle radius scales with sqrt(capacity) and zoom.
const radius = (extra = 0) => ['interpolate', ['linear'], ['zoom'],
  3, ['+', 2.5 + extra, ['*', ['sqrt', ['get', 'cap']], 0.3]],
  9, ['+', 5 + extra, ['*', ['sqrt', ['get', 'cap']], 0.9]]];

/**
 * Creates the map. Resolves with a controller once the style has loaded.
 * @param {HTMLElement} container
 * @param {{ theme: 'light'|'dark', padding: object, onSelect: (id: string) => void }} opts
 */
export function createMap(container, { theme, padding, onSelect }) {
  return new Promise((resolve) => {
    const map = new maplibregl.Map({
      container,
      style: buildStyle(theme),
      bounds: REGIONS.ALL.bounds,
      fitBoundsOptions: { padding },
      maxBounds: MAX_BOUNDS,
      minZoom: 2.5,
      maxZoom: 12,
      dragRotate: false,
      pitchWithRotate: false,
      touchPitch: false,
      attributionControl: false,
      renderWorldCopies: false,
    });
    map.touchZoomRotate.disableRotation();
    map.keyboard.disableRotation();
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
    map.addControl(new maplibregl.AttributionControl({ compact: true }), 'top-right');
    map.on('error', (e) => console.warn('[map]', e.error?.message ?? e));

    // Keep the canvas sized to its container when the layout changes.
    new ResizeObserver(() => map.resize()).observe(container);

    map.once('load', () => {
      addDataLayers(map);
      resolve(controller(map, { onSelect }));
    });
  });
}

function addDataLayers(map) {
  const { west, east, north, south } = GRID_BOUNDS;

  map.addSource('weather', {
    type: 'image',
    url: blankPng(),
    coordinates: [[west, north], [east, north], [east, south], [west, south]],
  });
  map.addLayer({
    id: 'weather', type: 'raster', source: 'weather',
    paint: { 'raster-resampling': 'linear', 'raster-fade-duration': 0 },
  }, 'water');

  map.addSource('sites', { type: 'geojson', data: EMPTY });

  map.addLayer({
    id: 'sites-heat', type: 'heatmap', source: 'sites', maxzoom: 10,
    filter: ['==', ['get', 'active'], true],
    paint: {
      'heatmap-weight': ['get', 'norm'],
      'heatmap-intensity': ['interpolate', ['linear'], ['zoom'], 3, 1.15, 9, 2.4],
      'heatmap-radius': ['interpolate', ['linear'], ['zoom'], 3, 30, 6, 60, 9, 100],
      'heatmap-opacity': ['interpolate', ['linear'], ['zoom'], 7, 0.9, 10, 0],
    },
  });

  map.addLayer({
    id: 'sites-dot', type: 'circle', source: 'sites',
    paint: {
      'circle-radius': radius(),
      'circle-stroke-width': 1.5,
      'circle-opacity': ['case', ['get', 'dim'], 0.35, ['get', 'active'], 1, 0.7],
      'circle-stroke-opacity': ['case', ['get', 'dim'], 0.35, 1],
    },
  });

  map.addLayer({
    id: 'sites-selected', type: 'circle', source: 'sites',
    filter: ['==', ['get', 'id'], ''],
    paint: {
      'circle-radius': radius(5),
      'circle-color': 'rgba(0,0,0,0)',
      'circle-stroke-width': 2.5,
    },
  });
}

function controller(map, { onSelect }) {
  const paintWeather = createWeatherPainter();
  let renderPopup = () => '';
  let hoverId = null;

  const popup = new maplibregl.Popup({
    closeButton: false, closeOnClick: false, offset: 14, className: 'site-popup', maxWidth: '300px',
  });

  map.on('mousemove', 'sites-dot', (e) => {
    const f = e.features[0];
    map.getCanvas().style.cursor = 'pointer';
    if (hoverId !== f.properties.id) {
      hoverId = f.properties.id;
      popup.setLngLat(f.geometry.coordinates).setHTML(renderPopup(hoverId)).addTo(map);
    }
  });
  map.on('mouseleave', 'sites-dot', () => {
    map.getCanvas().style.cursor = '';
    hoverId = null;
    popup.remove();
  });
  map.on('click', 'sites-dot', (e) => onSelect(e.features[0].properties.id));

  return {
    map,

    setTheme(theme) {
      for (const layer of basemapLayers(MAP_COLORS[theme])) {
        for (const [prop, value] of Object.entries(layer.paint ?? {})) map.setPaintProperty(layer.id, prop, value);
      }
    },

    setSiteStyle(colors, theme) {
      const c = MAP_COLORS[theme];
      const stops = colors.flatMap((col, k) => [k / (colors.length - 1), col]);
      map.setPaintProperty('sites-dot', 'circle-color',
        ['case', ['get', 'active'], ['interpolate', ['linear'], ['get', 'norm'], ...stops], c.siteMuted]);
      map.setPaintProperty('sites-dot', 'circle-stroke-color', c.siteStroke);
      map.setPaintProperty('sites-selected', 'circle-stroke-color', c.selected);

      const rgb = colors.map(hexToRgb);
      map.setPaintProperty('sites-heat', 'heatmap-color', ['interpolate', ['linear'], ['heatmap-density'],
        0, `rgba(${rgb[0]},0)`,
        0.12, `rgba(${rgb[0]},0.28)`,
        0.3, `rgba(${rgb[1]},0.5)`,
        0.55, `rgba(${rgb[2]},0.66)`,
        0.8, `rgba(${rgb[3]},0.8)`,
        1, `rgba(${rgb[4]},0.9)`]);
    },

    setSites(fc) {
      map.getSource('sites').setData(fc);
      if (hoverId) popup.setHTML(renderPopup(hoverId));
    },

    setSelected(id) {
      map.setFilter('sites-selected', ['==', ['get', 'id'], id ?? '']);
    },

    setHeat(on) {
      map.setLayoutProperty('sites-heat', 'visibility', on ? 'visible' : 'none');
    },

    setWeather(cfg, frame, spec, theme) {
      if (!cfg || !frame) {
        map.setLayoutProperty('weather', 'visibility', 'none');
        return;
      }
      map.getSource('weather').updateImage({ url: paintWeather(frame, spec, cfg, theme) });
      map.setLayoutProperty('weather', 'visibility', 'visible');
    },

    fitRegion(bounds, padding) {
      map.fitBounds(bounds, { padding, duration: 900 });
    },

    setPopupRenderer(fn) {
      renderPopup = fn;
    },
  };
}

/**
 * Paints a lat/lon weather grid into a canvas laid out in Web Mercator rows,
 * so the image source lines up with the map. Returns a PNG data URL.
 */
function createWeatherPainter() {
  const { west, east, north, south } = GRID_BOUNDS;
  const W = 368;
  const H = 360;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(W, H);

  const merc = (lat) => Math.log(Math.tan(Math.PI / 4 + (lat * DEG) / 2));
  const unmerc = (y) => (2 * Math.atan(Math.exp(y)) - Math.PI / 2) / DEG;
  const yN = merc(north);
  const yS = merc(south);
  const latRow = Float32Array.from({ length: H }, (_, py) => unmerc(yN + ((py + 0.5) / H) * (yS - yN)));
  const lonCol = Float32Array.from({ length: W }, (_, px) => west + ((px + 0.5) / W) * (east - west));

  const luts = new Map();
  function lut(cfg, theme) {
    const key = `${cfg.ramp}:${theme}`;
    if (!luts.has(key)) {
      const colors = RAMPS[cfg.ramp][theme];
      const [a0, a1] = cfg.alpha;
      const L = new Uint8ClampedArray(256 * 4);
      for (let k = 0; k < 256; k++) {
        const t = k / 255;
        const [r, g, b] = rampAt(colors, t);
        L.set([r, g, b, (a0 + (a1 - a0) * Math.min(1, t / (cfg.knee ?? 1))) * 255], k * 4);
      }
      luts.set(key, L);
    }
    return luts.get(key);
  }

  return function paint(frame, spec, cfg, theme) {
    const L = lut(cfg, theme);
    const { nx, ny, step } = spec;
    const [d0, d1] = cfg.domain;
    const k = 255 / (d1 - d0);
    const data = img.data;
    let o = 0;

    for (let py = 0; py < H; py++) {
      const gy = Math.min(ny - 1.001, Math.max(0, (spec.north - latRow[py]) / step));
      const y0 = gy | 0;
      const fy = gy - y0;
      const r0 = y0 * nx;
      const r1 = r0 + nx;
      for (let px = 0; px < W; px++) {
        const gx = Math.min(nx - 1.001, Math.max(0, (lonCol[px] - spec.west) / step));
        const x0 = gx | 0;
        const fx = gx - x0;
        const v = (frame[r0 + x0] * (1 - fx) + frame[r0 + x0 + 1] * fx) * (1 - fy)
                + (frame[r1 + x0] * (1 - fx) + frame[r1 + x0 + 1] * fx) * fy;
        let idx = ((v - d0) * k) | 0;
        idx = (idx < 0 ? 0 : idx > 255 ? 255 : idx) << 2;
        data[o] = L[idx];
        data[o + 1] = L[idx + 1];
        data[o + 2] = L[idx + 2];
        data[o + 3] = L[idx + 3];
        o += 4;
      }
    }
    ctx.putImageData(img, 0, 0);
    return canvas.toDataURL();
  };
}

function blankPng() {
  const c = document.createElement('canvas');
  c.width = c.height = 1;
  return c.toDataURL();
}
