# nem-predictability-dashboard
Dashboard overlaying solar, wind irradiance, forecast error and predictability for NEM solar sites, with modelled $ lost from missed predictions.

## Running locally

It's a static site with no build step. The page loads its data with `fetch`, so it needs to be served over HTTP (opening `index.html` straight from disk won't work):

```sh
python -m http.server 8000
# then open http://localhost:8000
```

It can be deployed to any static host as-is, including GitHub Pages, Netlify or S3.

## What's on the page

- **Map** (MapLibre GL): a navy vector basemap, with a weather layer drawn over land (clouds, irradiance or wind) and NEM solar sites coloured by the selected metric, plus a heatmap glow around them. Hover a site for its numbers; click it for the detail panel.
- **Timeline**: drag across the day's 288 five-minute dispatch intervals (AEST market time), or press play. The total actual vs forecast output is drawn behind the track. Keyboard: ←/→ moves 5 min, Shift+←/→ or PgUp/PgDn moves 1 h, Space plays or pauses.
- **KPI tiles**: solar output, forecast error, predictability and modelled $ lost (day to now), each with a day sparkline. Click a tile to colour the map by that metric.
- **Region × hour heat grid**: the selected metric per NEM region per hour. Click a cell to jump to that hour.
- **Site table**: sorted by the selected metric at the current time.

## Layout

```
index.html          page shell
css/styles.css      theme tokens (light / navy dark) and layout
js/config.js        market time, regions, metrics, weather layers, colour ramps
js/data.js          all data loading: the one place to swap sample data for real outputs
js/sample.js        SYNTHETIC data generator (deterministic per date); only data.js uses it
js/map.js           MapLibre map: weather raster, heatmap, site dots, popups
js/mapstyle.js      basemap style (OpenFreeMap vector tiles) for both themes
js/timeline.js      draggable timeline with play/pause
js/charts.js        SVG sparklines and the detail-panel chart
js/ui.js            sidebar controls, KPI tiles, site table, heat grid, legend, detail panel
js/main.js          app state and wiring
data/sites.geojson  SAMPLE site registry (placeholder sites)
```

## Data contract

`data/sites.geojson` is the site registry: a FeatureCollection of points with `id`, `name`, `duid`, `region` (`QLD1`, `NSW1`, `VIC1`, `SA1`, `TAS1`) and `capacity_mw`.

`loadDay(date, sites)` in `js/data.js` returns one market day:

| field | shape |
|---|---|
| `series` | `Map<siteId, { actual_mw, forecast_mw, forecast_error, dollars_lost, predictability, ghi, wind, price, active }>`. Each is an array of 288 values, one per 5-minute interval. `predictability` is `null` and `active` is `0` when the site isn't generating. |
| `grid` | `{ spec: { west, north, step, nx, ny }, frame(kind, index) }`. `frame` returns a row-major `Float32Array` (row 0 = north) for `kind` = `clouds`, `irradiance` or `wind`. |

The dashboard currently runs on `js/sample.js`, which simulates moving cloud systems, a forecast that gets their timing and size wrong, and a duck-curve price. To use real data, replace the body of `loadDay` (for example, fetch `data/days/<date>.json` plus weather grids) and keep the same shape.

To add a site metric, add an entry to `METRICS` in `js/config.js` and include its array in each site's series. Weather layers live in `WEATHER`.

## Basemap

The basemap uses [OpenFreeMap](https://openfreemap.org) vector tiles (OpenMapTiles schema). They're free and need no key. Attribution: OpenFreeMap © OpenMapTiles, data from OpenStreetMap.
