# nem-predictability-dashboard
Dashboard of forecast error, predictability and modelled $ lost for NEM solar and wind farms, over a map with the high-voltage network, regional prices and interconnector flows.

## Running locally

Needs Python 3.8+ and nothing else (no build step, no packages):

```sh
python server.py --demo     # demo dashboard: synthetic sample data, no API calls
python server.py            # live dashboard: AEMO market data, plus Solcast if you add a key
# then open http://localhost:8000   (--port and --host to change)
```

If live mode says it can't check NEMWEB's certificate (`CERTIFICATE_VERIFY_FAILED`), run `pip install certifi` and restart the server; its root certificates are then trusted as well as the system's. Python only trusts roots Windows already holds, and Windows stores a new root only once its own software meets it, so a site that moves to a new certificate authority can fail in Python until then. NEMWEB did this on 15 Dec 2026.

| | Demo (`--demo`) | Live |
|---|---|---|
| Sites | `data/sites.geojson`: real AEMO units | same |
| Actual output | Synthetic | AEMO SCADA, per unit |
| Forecast | Synthetic | AEMO's unit forecast (UIGF), the one dispatch uses |
| Forecast error | Synthetic | SCADA vs UIGF |
| Regional prices, demand, interconnector flows | Synthetic | AEMO dispatch |
| Modelled $ lost | Synthetic | from the above |
| Predictability | Entropy of synthetic output (the paper's measures) | Entropy of AEMO SCADA over the preceding weeks (the paper's measures), or your own files |
| Irradiance and wind | Synthetic, map-wide | Solcast, per site; the map layer is interpolated between sites |
| Where to build | `data/siting.json`, built from Open-Meteo weather | same |

Anything live mode has no data for is greyed out with the reason, and the map says what to do next. `?demo` in the URL forces the demo on a live server. Any plain static host (GitHub Pages, `python -m http.server`) can serve the demo, but not live mode, which needs `server.py`.

## Live mode: AEMO data

Live mode needs no key. `server.py` downloads AEMO's public reports from [NEMWEB](https://nemweb.com.au/Reports/) the first time a day is opened, and serves them at `/api/aemo/day?date=YYYY-MM-DD` (see `aemo.py`):

| Data | AEMO table | Report |
|---|---|---|
| Regional price (RRP) | `DISPATCH.PRICE` | DispatchIS |
| Regional demand | `DISPATCH.REGIONSUM` (`TOTALDEMAND`) | DispatchIS |
| Interconnector flow and limits | `DISPATCH.INTERCONNECTORRES` | DispatchIS |
| Unit output | `DISPATCH.UNIT_SCADA` | Dispatch SCADA |
| Unit forecast (UIGF), and whether dispatch capped the unit | `DISPATCH.UNIT_SOLUTION` | Next Day Dispatch |
| Regional price, for the predictability window | `DREGION` | Public Prices (daily; a monthly archive for older months) |

What you can see, and when:
- **Prices, demand, flows and output** are live: 5-minute files for the last two days, then a daily archive zip. The archive on NEMWEB reaches back to late November 2025.
- **AEMO's unit forecasts** are published once per trading day (04:00 to 04:00), around 04:20 the next morning, and kept for about 13 months. So forecast error and $ lost for today only cover up to 04:00; the rest arrives tomorrow morning. Output and prices stay live meanwhile.
- A day's first load takes from a few seconds to about a minute. Downloads are parsed once and cached in `cache/aemo/` (gitignored). Finished days are never downloaded again. Today is topped up every few minutes, and the page refreshes it every 5 minutes.
- NEMWEB sometimes refuses bursts of requests. Failed files are retried with backoff, then again on the next refresh; the page note says what's missing.

**Forecast error** is |actual − forecast| as % of capacity, per site (units at one site are summed). Intervals where dispatch capped a unit below its forecast (`SEMIDISPATCHCAP` = 1) are left out: the shortfall there is a dispatch decision, not a missed forecast.

**Modelled $ lost** = |actual − forecast| × 5/60 h × |regional price|, per interval, with the same capped intervals left out. It's a rough measure of the value of the miss, not a settlement amount.

## Live mode: Solcast (optional)

Solcast adds irradiance and wind speed at each site, for the detail panel and the Sun / Wind map layers. Without AEMO data for a day (a future day, or NEMWEB unreachable), solar output is estimated from Solcast GHI instead.

1. Run `python server.py` and open the page.
2. Click **Add Solcast key** (top right) and paste your API key. It's saved in this browser's localStorage only.
3. Pick a date, region and site type. The dialog shows what a fetch will cost before you run it.

The browser can't call Solcast directly (the API sends no CORS headers), so `server.py` proxies `/solcast/data/{live,forecast,historic}/…` to `api.solcast.com.au`. The key travels in the request header; the server neither stores nor logs it. It binds to `127.0.0.1` by default.

**Keeping requests down.** Every response is stored in the browser (IndexedDB), and nothing is fetched until you click Fetch:

| Day | What's requested | Cost |
|---|---|---|
| The last 7 days | `live/radiation_and_weather`, 7 days in one call | 1 per site, skipped if fetched in the last 30 min or if the day is already complete |
| Older than 7 days | `historic/radiation_and_weather`, a 7-day window | 1 per site, once |
| Today and up to 14 days ahead | `forecast/radiation_and_weather` | 1 per site, skipped if fetched in the last 30 min |

The fetch only covers the selected region's sites of the selected type, and only the parts of the day that aren't stored yet. The dialog shows requests sent today and Solcast's own remaining quota.

**Adapts to your plan.** Solcast plans include different endpoints, e.g. historic only (up to 7 days ago) or live + forecast only. The dashboard learns what the key's plan includes from Solcast's answers, and shows it in the dialog:
- An endpoint that hasn't worked yet gets one test request before the rest of the batch.
- A refusal (402/403) marks the endpoint "not in plan". The run carries on with the other endpoints, and later fetches leave the refused one out.
- Days the plan can't cover are explained on the map and in the dialog, with a button to jump to the latest day it does cover.
- **Re-check** forgets this, e.g. after upgrading. Changing the key does the same.

A run only stops early if Solcast rejects the key, the request limit is reached, or Solcast can't be reached. `historicLagDays` in `SOLCAST` (default 7) sets where historic data ends.

**Solcast forecasts are stored as snapshots.** Solcast can't serve past forecasts, so each 5-minute interval keeps the latest forecast issued *before* it began. Use **Export JSON** in the dialog to save everything stored, before clearing it or for offline analysis.

Settings live in `SOLCAST` in `js/config.js`:
- `period` defaults to `PT5M`, to match NEM dispatch intervals; use `PT30M` if your plan rejects it.
- `outputParameters` sets which Solcast fields are requested.
- `refetchAfterMin` sets how long fetched data counts as fresh.

The GHI-to-MW estimate (`ghiToMw` in `js/config.js`) is one linear model for every solar farm, so treat estimated output as a rough guide.

## Predictability

Predictability follows Karimi-Arpanahi, Pourmousavi & Mahdavi (2023), [*Quantifying the predictability of renewable energy data for improving power systems decision-making*](https://doi.org/10.1016/j.patter.2023.100708), Patterns 4, 100708. Their point: forecast error depends on the forecasting method, horizon and error metric, so it can't measure how predictable a site's output is. They measure the output itself with an entropy, and define predictability as 1 − normalised entropy (their Equation 15). Scores are 0–1; higher is easier to predict.

Pick the measure under **Predictability method** in the sidebar. These are the five the paper assessed (its Table 1), each implemented as the authors' published code computes it ([github.com/sahand-karimi/Measuring_Predictability_Renewable_Energy](https://github.com/sahand-karimi/Measuring_Predictability_Renewable_Energy), which calls pyentrp and antropy):

| Measure | Paper's finding | Settings used |
|---|---|---|
| **Weighted permutation entropy (WPE)**, the default | Best: correlated above 0.6 with forecast errors across horizons, methods and error metrics | dimension 6 (3–6 selectable) |
| Permutation entropy (PE) | Passed; less well than WPE | dimension 6 (3–6) |
| Spectral entropy (SpE) | Passed; less well than WPE | none |
| Dispersion entropy (DE) | Failed: rated a sine wave less predictable than PV output | dimension 5, 5 classes |
| Sample entropy (SaE) | Failed, like DE | dimension 3, tolerance 0.2 × standard deviation. It has no upper bound, so the score is e^−SampEn (the share of stretches matching for 3 steps that still match at the 4th) rather than 1 − SampEn |

`js/entropy.js` was checked against Python versions of the same definitions (numpy/scipy) on noise, a sine wave and real SCADA; all five agree to within 10⁻¹⁴.

**How a score is worked out** (`windowSeries` and `scoreSites` in `js/predictability.js`, with the default settings):
1. The site's output for each day of the window is joined into one series. Capped intervals become gaps, and readings below zero count as 0.
2. The series is averaged to 10-minute blocks. A block that touches a gap is a gap.
3. A site with data for less than half the window gets no score, and the sidebar says why.
4. Every run of 6 points in a row is reduced to its shape: the order of its rises and falls, one of 6! = 720 possible. WPE weights each run by its variance, so big swings count for more than flicker; PE counts every run the same. Runs that touch a gap are skipped.
5. The entropy of how the runs spread across the 720 shapes, divided by log₂ 720, is 0–1: low when output keeps repeating a few shapes, high when anything can happen next.
6. Predictability = 1 − that entropy.

The other measures go through steps 1–3 and 6 the same way; only the entropy in steps 4–5 differs.

**What each score covers.** Each site's output over a window of days, up to and including the day shown: one score per site per day, as the paper steps its window a day at a time. The settings under the picker are the ones the paper tuned:
- **Window**: 7, 14, 30 or 60 days. The paper used two-month rolling windows, so 60 is the default. With a short window the sidebar warns when there are too few samples for the dimension (the paper asks for d! ≪ samples).
- **Data**: output is first averaged to 5–30 minutes. The paper found 10 minutes best.
- **Dimension** (WPE and PE): the paper found 6 best.

Your choice is remembered in the browser.

**Output used.** In live mode, AEMO SCADA for each site (units summed). Readings below zero (station load at night) count as 0. The paper requires data that isn't "systematically affected by … curtailment", so by default the intervals where dispatch capped a unit below its forecast (`SEMIDISPATCHCAP`) are left out. That matters: on a sunny December day around a quarter of all site-intervals are capped, mostly midday solar. Farms capped through most daylight hours then have too little output left to score. The sidebar says how many, and **Leave out capped intervals** switches this off, in which case scores partly reflect dispatch rather than weather. AEMO publishes caps the morning after, so today's are applied only up to 04:00. In the demo the output is synthetic; each demo farm has its own lasting level of short-term flicker that no forecast sees, so some farms are steadily harder to predict than others, as real ones are. A site needs measured output for at least half the window to get a score.

**Live mode downloads the window's history.** The page asks `server.py` for each earlier day at `/api/aemo/output?date=`, three at a time, and keeps finished days for the session. Each day comes with AEMO's forecast and the regional prices, for the comparison below. A day not yet cached means downloading its SCADA archive (about 1 MB), AEMO's next-day dispatch file (about 8.5 MB, for the caps and forecasts) and its Public Prices report (about 250 KB; older months come as one archive of about 8 MB). So the first 60-day window downloads roughly 0.5 GB from NEMWEB and takes a few minutes; the sidebar shows progress. After that each new day adds one day, and the cache in `cache/aemo/` grows by about 4 MB per day (about 240 MB for 60 days): per day, `units-` (AEMO's forecasts and caps, 2.2 MB), `output-` (each unit's output, forecast and caps, ready to serve, 1 MB), `scada-` (0.7 MB) and `prices-` (20 KB). Choose a shorter window for a quicker first look.

**What's stored where.** The downloads are stored on disk in `cache/aemo/`, and are never downloaded again once a day is finished. The browser keeps the days it has loaded in memory, not in IndexedDB. Scores aren't saved anywhere: they're computed in the browser and kept in memory for up to 24 finished combinations of day and settings, so a reload computes them again, which takes a second or so once the output is loaded. The only predictability stored as files is your own, in `data/predictability/` (below). Solcast data, which IndexedDB does hold, isn't used for predictability.

**Does it track forecast error?** The **Predictability vs error** panel checks, the way the paper validated its measures. It has one chart per fuel. Each dot is a farm: its score, and its forecast error (mean |actual − forecast| as % of capacity) or its modelled $ lost per MW of capacity per day, over the same window, with capped intervals left out. ρ is the rank (Spearman) correlation; the dashed line is a least-squares fit. Click a dot to select the farm.

On AEMO data for the 60 days to 14 Dec 2026, WPE (dimension 6, 10-minute data) against forecast error gives ρ = −0.59 for solar (96 farms) and −0.59 for wind (67): the more predictable farms had smaller errors, close to the paper's 0.6. Against $ lost per MW it's weaker (−0.24 solar, −0.38 wind), because $ lost also depends on price, which predictability doesn't measure; solar's misses fall at midday, when prices are lowest. Compare like with like: the score covers the whole window, so against one day's error the correlation drops to about −0.3, and on some days to nothing. The map's forecast error is a single 5-minute interval. Solar comes with a caveat: around 29% of all solar intervals (more than half of daylight) were capped in that window, so much of the midday output is missing from both the score and the error. AEMO doesn't publish what a capped farm could have produced; the intermittent generation report has only available inverters or turbines and local limits.

**Speed.** For all 163 sites over 60 days of 10-minute data: WPE, PE and DE take well under a second; SpE about a second; SaE several seconds (it compares pairs of stretches).

**Your own methods (live mode).** Put one file per market day in `data/predictability/`. Each method in it becomes another choice in the sidebar:

```
data/predictability/2026-12-09.json
{
  "date": "2026-12-09",
  "methods": {
    "ramp_risk": {
      "label": "Ramp risk",
      "description": "Shown under the method picker",
      "sites": {
        "<site id from sites.geojson>": [0.82, 0.80, ... 288 values, null where not computed]
      }
    }
  }
}
```

Interval *i* covers 00:00 + 5*i* to 00:05 + 5*i* min AEST, the same as the rest of the dashboard. The older form, `{"date": …, "sites": {…}}`, still works and shows up as "Precomputed". `server.py` lists the files at `/api/predictability`, and the dashboard loads the one for the selected day.

## Where to build

The **Where to build** panel shades the map by how predictable a new farm's output would be at each spot, so someone choosing a site can compare places. It uses the paper's default measure, 1 − WPE, on the output a generic farm would have had there over a year, and works the same in the demo and in live mode. Click anywhere on the map while it's on for that spot's score, how it ranks across the NEM, the generic farm's average output (a rough guide to the resource: a calm spot can be predictable and still poor), the distance to the nearest HV line and the nearest existing farm of the same type.

| | Weather | Farm model | WPE |
|---|---|---|---|
| Solar | Irradiance (GHI) from the Himawari-9 satellite, every 10 minutes, about 5 km | output linear in GHI, clipped at capacity | dimension 6, 10-minute data: the paper's setup |
| Wind | ERA5 reanalysis wind at 100 m, hourly, about 25 km | power curve: cut-in 3 m/s, rated 12.5 m/s, cut-out 25 m/s | dimension 4: hourly data is too short for 6 |

Each 1° cell over land in Queensland, New South Wales, the ACT, Victoria, South Australia and Tasmania is scored on four fortnights of one year (8–21 January, April, July and October), pooled so no one season decides it. The scores compare places with each other. They aren't on the same scale as the farm dots, which are measured from metered output (a whole farm smooths what one satellite pixel sees, and AEMO caps some of it), so the layer has its own colour.

`data/siting.json` is built by a script (standard library only) from [Open-Meteo](https://open-meteo.com)'s Satellite Radiation and Historical Weather APIs:

```sh
python tools/build_siting.py               # 1° grid: about 3,100 API calls, 10–15 min
python tools/build_siting.py --step 0.5    # finer: about 11,800 calls, spread over two days by the daily limit
python tools/build_siting.py --year 2025   # another year's weather
python tools/build_siting.py --only wind   # rebuild one layer
```

By default it uses the current year once its October fortnight is a month past (from 21 November), otherwise the year before; the shipped file uses 2026. Downloads are cached in `cache/siting/` (about 20 MB), so a run stopped by Open-Meteo's daily limit (10,000 calls) carries on where it left off the next day. **Open-Meteo's free API is for non-commercial use**; commercial use needs one of their paid plans. Its data is CC BY 4.0 (credited on the map), from JMA/JAXA (Himawari) and Copernicus/ECMWF (ERA5). The state outlines come from Natural Earth (public domain).

## Sites and network map data

Both files are built from public data by one script (standard library only):

```sh
python tools/build_static.py              # both files
python tools/build_static.py --sites      # data/sites.geojson only
python tools/build_static.py --network    # data/network.geojson only
```

**`data/sites.geojson`**: every semi-scheduled solar and wind generating unit registered in the NEM, from AEMO's MMS Data Model registration tables (published monthly on NEMWEB). Fuel comes from the unit's registered energy source; capacity is the max capacity, else the registered capacity. AEMO doesn't publish coordinates, so each unit is located by matching its station name to:
1. `tools/site_overrides.json`, if you've created it: `{"DUID": [lng, lat], ...}`
2. Geoscience Australia's Major Power Stations layer
3. OpenStreetMap power plants, via the Overpass API
4. Open Electricity's facility list, by AEMO station code

Units sharing a location and fuel become one site. The current file has 163 sites (96 solar, 67 wind) from 190 units. 17 units couldn't be located and aren't shown; they're listed in the file's `meta.unlocated` (BOMENSF1, BRDDSF01, BUSF1, CLRKCWF1, CLRKCWF2, CROOKWF3, CRWARP1, CUSF1, GESF1, GUSF1, HD1WF1, HREPSF1, LANCSF1, MULWASF1, UWF1, WAMBOWF1, WAMBOWF2). Add them to `tools/site_overrides.json` and run the script again. Overpass rate-limits; if it's busy the script carries on without it, and fewer units are located.

**`data/network.geojson`**: operational transmission lines of 110 kV and above in the NEM states, from Geoscience Australia's Electricity Infrastructure (Power Lines) layer, simplified for the web.

Sources and terms: AEMO data is used under AEMO's copyright permissions (see the legal notices on aemo.com.au); Geoscience Australia data is CC BY 4.0; OpenStreetMap data is © OpenStreetMap contributors, ODbL; check [Open Electricity's terms](https://openelectricity.org.au) before redistributing coordinates taken from it.

## What's on the page

- **Map** (MapLibre GL): a navy vector basemap. Solar farms are circles and wind farms diamonds, coloured by the selected metric, with a heatmap glow around them. Hover a site for its numbers; click it for the detail panel.
- **Map layers** (sidebar):
  - **Sun / Wind / Off**: irradiance or wind speed. Map-wide in the demo; in live mode, interpolated between sites with Solcast data and fading out away from them.
  - **HV transmission network**: 110–500 kV lines.
  - **Regional prices**: one card per region with the price (coloured by band: negative, normal, high, extreme) and demand. Click a card to show that region; click it again for all of the NEM.
  - **Interconnector flows**: arrows in the direction of flow, MW, and how close the flow is to its limit. Names show once zoomed in.
  - **Heatmap glow** around sites.
- **Where to build** (sidebar): Solar / Wind / Off shades the map by the predictability a new farm would have (see Where to build). It replaces the weather layer while it shows; click the map for a spot's score, rank and nearest HV line.
- **Region and site type**: filter to one region, and to solar, wind or both.
- **Date**: ‹ and › step a day (or press `[` and `]`); dates run from 2007 (the start of Solcast's history) to a week ahead.
- **Predictability vs error** (sidebar): each farm's predictability against its forecast error or $ lost per MW over the same window, one chart per fuel (see Predictability).
- **Timeline**: drag across the day's 288 five-minute dispatch intervals (AEST market time), or press play. Total actual vs forecast output is drawn behind the track. Keyboard: ←/→ moves 5 min, Shift+←/→ or PgUp/PgDn moves 1 h, Space plays or pauses.
- **KPI tiles**: output (with how many units are capped), forecast error, predictability, modelled $ lost (day to now) and price (demand-weighted for the whole NEM), each with a day sparkline. Click a tile to colour the map by that metric.
- **Region × hour heat grid**: the selected metric per NEM region per hour. Click a cell to jump to that hour.
- **Site table**: sorted by the selected metric at the current time.
- **Detail panel**: a site's numbers at the current time, its forecast error over the predictability window, its day of actual vs forecast, and its $ lost for the day.

## Layout

```
server.py              local server: --demo or live, AEMO data, Solcast proxy, predictability file list
aemo.py                AEMO NEMWEB downloads, parsing and cache (used by server.py)
tools/build_static.py  builds data/sites.geojson and data/network.geojson
tools/build_siting.py  builds data/siting.json (Where to build) from Open-Meteo weather
index.html             page shell
css/styles.css         theme tokens (light / navy dark) and layout
js/config.js           market time, regions, interconnectors, metrics, weather layers, colours, Solcast settings
js/data.js             demo and live data sources: the one place data comes from
js/sample.js           SYNTHETIC data generator (deterministic per date); demo only
js/predictability.js   predictability: the paper's measures over a window of output, and file methods
js/entropy.js          WPE, PE, SpE, DE and SaE, as the paper's code computes them
js/sitegrid.js         live weather layer, interpolated between sites
js/siting.js           Where to build: loads data/siting.json, scores a clicked spot, nearest HV line and farm
js/solcast.js          Solcast client: fetch planning, requests, parsing, merging into storage
js/store.js            IndexedDB storage for fetched data
js/sun.js              sun position, for day/night without data
js/sourcepanel.js      "Solcast data" dialog: key, fetch, usage, stored data
js/map.js              MapLibre map: weather and Where to build rasters, map-click probe, network, sites, heatmap, price cards, flow arrows, popups
js/mapstyle.js         basemap style (OpenFreeMap vector tiles) for both themes
js/timeline.js         draggable timeline with play/pause
js/charts.js           SVG sparklines, the detail-panel chart and the predictability-vs-error scatter
js/ui.js               sidebar controls, KPI tiles, site table, heat grid, legend, detail panel
js/main.js             app state and wiring
data/sites.geojson     solar and wind sites (built by tools/build_static.py)
data/network.geojson   HV transmission lines (built by tools/build_static.py)
data/siting.json       new-farm predictability grids (built by tools/build_siting.py)
```

## Data contract

`data/sites.geojson` is a FeatureCollection of points with `id`, `name`, `duid` (display text), `duids` (the AEMO unit ids at the site), `region` (`QLD1`, `NSW1`, `VIC1`, `SA1`, `TAS1`), `fuel` (`solar` or `wind`) and `capacity_mw`.

Each source's `loadDay(date, sites)` in `js/data.js` returns one market day:

| field | shape |
|---|---|
| `series` | `Map<siteId, { actual_mw, forecast_mw, forecast_error, dollars_lost, predictability, ghi, wind, price, curtailed, active }>`. Each is an array of 288 values, one per 5-minute interval. Gaps are `NaN` (`null` for `predictability`). `curtailed` is `1` where dispatch capped the site below its forecast; `active` is `0` when a solar site is in the dark (always `1` for wind). |
| `market` | `{ regions: { NSW1: { price, demand } }, interconnectors: { "NSW1-QLD1": { flow, export, import } } }` or `null`. Flow > 0 runs from the first region in the id to the second. |
| `grid` | `{ spec: { west, north, step, nx, ny }, frame(kind, index) }`, or `null` when there's no weather layer. `frame` returns a row-major `Float32Array` (row 0 = north) for `kind` = `irradiance` or `wind`; it may carry `.alpha` (0–1 per cell) to fade the layer out. |
| `avail` | `{ output, forecast_error, dollars_lost, ghi, weather, prices, flows, history }`, each `{ ok, reason? }`. Anything not `ok` is greyed out with its reason. `history` says whether there's measured output for the predictability measures. |
| `predFile` | `{ methods: { id: { label, description, sites } } }` or `null`: the day's predictability file. |
| `sources` | `{ output, forecast }`: labels for where the numbers come from. |
| `notice` | `{ kind, title, text }` or `null`: shown over the map when there's nothing to draw. |
| `pending` | a Promise or `null`: resolves when slower data (AEMO) has arrived, and the day is loaded again. |
| `complete` | `true` once the day's data is final (a past day with everything published). |

Each source also has `history(date, days, sites, onProgress, stale)`, which resolves to the output of every site over the `days` days before `date`, with the forecast and regional prices: `{ days: [{ date, values(siteId), forecast(siteId), price(region), capped(siteId) }], missing, uncapped, final }`. The predictability measures run over it, and so does each site's forecast error over the same window (`window_errors` on the site's series: `{ error, usdPerMw }` or `null`).

To add a site metric, add an entry to `METRICS` in `js/config.js`, include its array in each site's series, and set its `avail` entry. Weather layers live in `WEATHER`; predictability measures in `MEASURES` in `js/predictability.js`.

## Basemap

The basemap uses [OpenFreeMap](https://openfreemap.org) vector tiles (OpenMapTiles schema). They're free and need no key. Attribution: OpenFreeMap © OpenMapTiles, data from OpenStreetMap.
