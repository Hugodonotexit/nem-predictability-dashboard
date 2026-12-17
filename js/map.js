/* global maplibregl */
import { REGIONS, MAX_BOUNDS, GRID_BOUNDS, RAMPS, REGION_ANCHORS, INTERCONNECTORS, regionShort } from './config.js';
import { buildStyle, basemapLayers, MAP_COLORS } from './mapstyle.js';
import { rampAt, hexToRgb } from './scale.js';

const DEG = Math.PI / 180;
const EMPTY = { type: 'FeatureCollection', features: [] };
const SITE_LAYERS = ['sites-dot', 'sites-wind'];

// Site size (radius, px) scales with sqrt(capacity) and zoom.
const radius = (extra = 0) => ['interpolate', ['linear'], ['zoom'],
  3, ['+', 2.5 + extra, ['*', ['sqrt', ['get', 'cap']], 0.3]],
  9, ['+', 5 + extra, ['*', ['sqrt', ['get', 'cap']], 0.9]]];
// The wind diamond icon is 8 px from centre to tip at icon-size 1.
const iconSize = ['interpolate', ['linear'], ['zoom'],
  3, ['/', ['+', 2.5, ['*', ['sqrt', ['get', 'cap']], 0.3]], 7.5],
  9, ['/', ['+', 5, ['*', ['sqrt', ['get', 'cap']], 0.9]], 7.5]];

/**
 * Creates the map. Resolves with a controller once the style has loaded.
 * @param {HTMLElement} container
 * @param {{ theme: 'light'|'dark', padding: object, onSelect: (id: string) => void, onRegion: (id: string) => void }} opts
 */
export function createMap(container, { theme, padding, onSelect, onRegion }) {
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
    map.addControl(new maplibregl.AttributionControl({
      compact: true,
      customAttribution: 'Market data: <a href="https://nemweb.com.au" target="_blank">AEMO</a> · Network: <a href="https://www.ga.gov.au" target="_blank">Geoscience Australia</a>'
        + ' · Weather and Where to build: <a href="https://open-meteo.com" target="_blank">Open-Meteo</a> (CC BY 4.0), Himawari (JMA), ERA5 (Copernicus)',
    }), 'top-right');
    // Start collapsed (the "i" button opens it); expanded it covers the top of the map.
    map.once('idle', () => container.querySelector('.maplibregl-ctrl-attrib')?.classList.remove('maplibregl-compact-show'));
    map.on('error', (e) => console.warn('[map]', e.error?.message ?? e));

    // Keep the canvas sized to its container when the layout changes.
    new ResizeObserver(() => map.resize()).observe(container);

    map.once('load', () => {
      addDataLayers(map, theme);
      resolve(controller(map, { onSelect, onRegion }));
    });
  });
}

function addDataLayers(map, theme) {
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

  // "Where to build": new-farm predictability, also masked to land by the water layer.
  map.addSource('siting', {
    type: 'image',
    url: blankPng(),
    coordinates: [[west, north], [east, north], [east, south], [west, south]],
  });
  map.addLayer({
    id: 'siting', type: 'raster', source: 'siting',
    layout: { visibility: 'none' },
    paint: { 'raster-resampling': 'linear', 'raster-fade-duration': 0 },
  }, 'water');

  // HV transmission lines: width by voltage, one muted colour so they stay behind the data.
  map.addSource('network', { type: 'geojson', data: EMPTY });
  map.addLayer({
    id: 'network', type: 'line', source: 'network',
    layout: { 'line-join': 'round', 'line-cap': 'round' },
    paint: {
      'line-color': MAP_COLORS[theme].grid,
      'line-opacity': ['interpolate', ['linear'], ['zoom'], 3, 0.6, 8, 0.8],
      'line-width': ['interpolate', ['linear'], ['zoom'],
        3, ['interpolate', ['linear'], ['coalesce', ['get', 'kv'], 132], 110, 0.45, 275, 0.9, 500, 1.6],
        8, ['interpolate', ['linear'], ['coalesce', ['get', 'kv'], 132], 110, 1, 275, 2, 500, 3.6]],
    },
  });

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

  // Solar sites are circles, wind sites diamonds.
  map.addLayer({
    id: 'sites-dot', type: 'circle', source: 'sites',
    filter: ['!=', ['get', 'fuel'], 'wind'],
    paint: {
      'circle-radius': radius(),
      'circle-stroke-width': 1.5,
      'circle-opacity': ['case', ['get', 'dim'], 0.35, ['get', 'active'], 1, 0.7],
      'circle-stroke-opacity': ['case', ['get', 'dim'], 0.35, 1],
    },
  });

  map.addImage('diamond', diamondSdf(), { sdf: true, pixelRatio: 2 });
  map.addLayer({
    id: 'sites-wind', type: 'symbol', source: 'sites',
    filter: ['==', ['get', 'fuel'], 'wind'],
    layout: {
      'icon-image': 'diamond',
      'icon-size': iconSize,
      'icon-allow-overlap': true,
      'icon-ignore-placement': true,
    },
    paint: {
      'icon-halo-width': 1.5,
      'icon-opacity': ['case', ['get', 'dim'], 0.35, ['get', 'active'], 1, 0.7],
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

function controller(map, { onSelect, onRegion }) {
  const paintWeather = createWeatherPainter();
  const paintSiting = createWeatherPainter(2); // drawn once per change, so finer
  const markers = createMarketMarkers(map, onRegion);
  let renderPopup = () => '';
  let hoverId = null;
  let renderProbe = null;

  // A click on the map away from the sites, while the "Where to build" layer is on: what that spot scores.
  const probe = new maplibregl.Popup({
    closeButton: true, closeOnClick: false, offset: 10, className: 'site-popup probe-popup', maxWidth: '300px',
  });
  const pinEl = document.createElement('div');
  pinEl.className = 'probe-pin';
  const pin = new maplibregl.Marker({ element: pinEl });
  probe.on('close', () => pin.remove());
  map.on('click', (e) => {
    if (!renderProbe) return;
    const onSite = map.queryRenderedFeatures(e.point, { layers: SITE_LAYERS }).length > 0;
    if (onSite) return;
    const { lng, lat } = e.lngLat;
    const html = renderProbe(lng, lat);
    if (!html) return;
    pin.setLngLat(e.lngLat).addTo(map);
    probe.setLngLat(e.lngLat).setHTML(html).addTo(map);
  });

  const popup = new maplibregl.Popup({
    closeButton: false, closeOnClick: false, offset: 14, className: 'site-popup', maxWidth: '300px',
  });

  for (const layer of SITE_LAYERS) {
    map.on('mousemove', layer, (e) => {
      const f = e.features[0];
      map.getCanvas().style.cursor = 'pointer';
      if (hoverId !== f.properties.id) {
        hoverId = f.properties.id;
        popup.setLngLat(f.geometry.coordinates).setHTML(renderPopup(hoverId)).addTo(map);
      }
    });
    map.on('mouseleave', layer, () => {
      map.getCanvas().style.cursor = '';
      hoverId = null;
      popup.remove();
    });
    map.on('click', layer, (e) => onSelect(e.features[0].properties.id));
  }

  return {
    map,

    setTheme(theme) {
      for (const layer of basemapLayers(MAP_COLORS[theme])) {
        for (const [prop, value] of Object.entries(layer.paint ?? {})) map.setPaintProperty(layer.id, prop, value);
      }
      map.setPaintProperty('network', 'line-color', MAP_COLORS[theme].grid);
    },

    setSiteStyle(colors, theme) {
      const c = MAP_COLORS[theme];
      const stops = colors.flatMap((col, k) => [k / (colors.length - 1), col]);
      const fill = ['case', ['get', 'active'], ['interpolate', ['linear'], ['get', 'norm'], ...stops], c.siteMuted];
      map.setPaintProperty('sites-dot', 'circle-color', fill);
      map.setPaintProperty('sites-dot', 'circle-stroke-color', c.siteStroke);
      map.setPaintProperty('sites-wind', 'icon-color', fill);
      map.setPaintProperty('sites-wind', 'icon-halo-color', c.siteStroke);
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

    setNetwork(fc) {
      map.getSource('network').setData(fc ?? EMPTY);
    },

    setNetworkVisible(on) {
      map.setLayoutProperty('network', 'visibility', on ? 'visible' : 'none');
    },

    /** regions: [{ id, price, demand, color }] | null; flows: [{ id, mw, util }] | null (null hides them). */
    setMarket(regions, flows) {
      markers.update(regions, flows);
    },

    /** The "Where to build" grid, or null to hide it. cfg: { ramp, alpha, domain }. */
    setSiting(cfg, frame, spec, theme) {
      if (!cfg || !frame) {
        map.setLayoutProperty('siting', 'visibility', 'none');
        return;
      }
      map.getSource('siting').updateImage({ url: paintSiting(frame, spec, { ...cfg, cells: true }, theme) });
      map.setLayoutProperty('siting', 'visibility', 'visible');
    },

    /** fn(lng, lat) -> popup HTML or null; null turns map-click probing off (and closes the probe).
     * An open probe is redrawn with the new fn (another layer, another theme). */
    setProbe(fn) {
      renderProbe = fn;
      const html = fn && probe.isOpen() ? fn(probe.getLngLat().lng, probe.getLngLat().lat) : null;
      if (html) probe.setHTML(html);
      else probe.remove();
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

/** Region price cards and interconnector flow arrows, as HTML markers. */
function createMarketMarkers(map, onRegion) {
  const regions = new Map();
  const flows = new Map();

  // Interconnector names only once zoomed in; at country scale the markers would collide.
  const zoomed = () => map.getContainer().classList.toggle('map-close', map.getZoom() >= 4.5);
  map.on('zoom', zoomed);
  zoomed();

  for (const [id, { at, anchor }] of Object.entries(REGION_ANCHORS)) {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'mk-region';
    el.title = `Show ${REGIONS[id]?.label ?? id}`;
    el.innerHTML = `<b>${regionShort(id)}</b><span class="mk-price"></span><small class="mk-demand"></small>`;
    el.addEventListener('click', (e) => { e.stopPropagation(); onRegion?.(id); });
    const marker = new maplibregl.Marker({ element: el, anchor: anchor ?? 'center' }).setLngLat(at);
    regions.set(id, { el, marker, price: el.querySelector('.mk-price'), demand: el.querySelector('.mk-demand'), shown: false });
  }

  for (const [id, ic] of Object.entries(INTERCONNECTORS)) {
    const el = document.createElement('div');
    el.className = 'mk-flow';
    el.innerHTML = '<svg class="mk-arrow" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.5 14 9H10v5.5H6V9H2z"/></svg>'
      + `<span class="mk-name">${ic.label}</span><b class="mk-mw"></b>`;
    const marker = new maplibregl.Marker({ element: el, anchor: ic.anchor ?? 'center' }).setLngLat(ic.at);
    flows.set(id, { el, ic, marker, arrow: el.querySelector('.mk-arrow'), mw: el.querySelector('.mk-mw'), shown: false });
  }

  const show = (m, on) => {
    if (on && !m.shown) m.marker.addTo(map);
    if (!on && m.shown) m.marker.remove();
    m.shown = on;
  };

  return {
    update(regionData, flowData) {
      const byRegion = new Map((regionData ?? []).map((r) => [r.id, r]));
      for (const [id, m] of regions) {
        const r = byRegion.get(id);
        show(m, Boolean(r));
        if (!r) continue;
        m.price.textContent = r.priceText;
        m.demand.textContent = r.demandText;
        m.el.style.setProperty('--mk-color', r.color ?? 'transparent');
        m.el.classList.toggle('is-gap', r.color == null);
        m.el.classList.toggle('is-active', Boolean(r.active));
        m.el.title = r.title;
      }
      const byFlow = new Map((flowData ?? []).map((f) => [f.id, f]));
      for (const [id, m] of flows) {
        const f = byFlow.get(id);
        show(m, Boolean(f));
        if (!f) continue;
        const gap = f.mw == null;
        m.mw.textContent = gap ? '—' : `${Math.round(Math.abs(f.mw))} MW`;
        m.arrow.style.transform = `rotate(${m.ic.bearing + (f.mw < 0 ? 180 : 0)}deg)`;
        m.arrow.style.visibility = gap || Math.abs(f.mw) < 1 ? 'hidden' : 'visible';
        m.el.style.setProperty('--util', String(Math.min(1, f.util ?? 0)));
        m.el.classList.toggle('is-limit', (f.util ?? 0) >= 0.97);
        m.el.title = f.title;
      }
    },
  };
}

/** A diamond as a signed distance field, for recolourable wind-site icons. */
function diamondSdf() {
  const S = 48;
  const R = 16;      // centre to tip, image px (8 px on screen at pixelRatio 2)
  const SPREAD = 8;  // SDF falloff, px
  const data = new Uint8ClampedArray(S * S * 4);
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const d = (Math.abs(x + 0.5 - S / 2) + Math.abs(y + 0.5 - S / 2) - R) / Math.SQRT2;
      const o = (y * S + x) * 4;
      data[o] = data[o + 1] = data[o + 2] = 255;
      data[o + 3] = 255 - 255 * (d / SPREAD + 0.25);
    }
  }
  return { width: S, height: S, data };
}

/**
 * Paints a lat/lon weather grid into a canvas laid out in Web Mercator rows,
 * so the image source lines up with the map. NaN cells are left transparent.
 * With cfg.cells, a pixel is drawn only if the cell it falls in has a value (so the grid's edges stay
 * sharp: the NT and WA borders run along cell edges) and pixels beyond the grid are left empty.
 * Returns a PNG data URL. scale multiplies the canvas size.
 */
function createWeatherPainter(scale = 1) {
  const { west, east, north, south } = GRID_BOUNDS;
  const W = 368 * scale;
  const H = 360 * scale;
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
    const fade = frame.alpha; // optional per-cell opacity (live site grid)
    const cells = Boolean(cfg.cells);
    const data = img.data;
    let o = 0;

    for (let py = 0; py < H; py++) {
      const rawY = (spec.north - latRow[py]) / step;
      const cy = Math.round(rawY);
      const rowIn = cy >= 0 && cy < ny;
      const gy = Math.min(ny - 1.001, Math.max(0, rawY));
      const y0 = gy | 0;
      const fy = gy - y0;
      const r0 = y0 * nx;
      const r1 = r0 + nx;
      for (let px = 0; px < W; px++) {
        const rawX = (lonCol[px] - spec.west) / step;
        if (cells) {
          const cx = Math.round(rawX);
          const own = rowIn && cx >= 0 && cx < nx ? frame[cy * nx + cx] : NaN;
          if (own !== own) {
            data[o + 3] = 0;
            o += 4;
            continue;
          }
        }
        const gx = Math.min(nx - 1.001, Math.max(0, rawX));
        const x0 = gx | 0;
        const fx = gx - x0;
        // Bilinear over the corners that have data; empty (NaN) corners fade the pixel out.
        let sum = 0;
        let wsum = 0;
        let a = 0;
        for (let q = 0; q < 4; q++) {
          const cell = (q < 2 ? r0 : r1) + x0 + (q & 1);
          const cv = frame[cell];
          if (cv !== cv) continue;
          const wq = (q & 1 ? fx : 1 - fx) * (q < 2 ? 1 - fy : fy);
          sum += cv * wq;
          wsum += wq;
          a += (fade ? fade[cell] : 1) * wq;
        }
        if (wsum <= 0 || a <= 0) {
          data[o + 3] = 0;
          o += 4;
          continue;
        }
        const v = sum / wsum;
        let idx = ((v - d0) * k) | 0;
        idx = (idx < 0 ? 0 : idx > 255 ? 255 : idx) << 2;
        data[o] = L[idx];
        data[o + 1] = L[idx + 1];
        data[o + 2] = L[idx + 2];
        data[o + 3] = L[idx + 3] * (cells ? 1 : a);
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
