#!/usr/bin/env python3
"""Build data/siting.json: how predictable a new solar or wind farm's output would be, across the NEM.

    python tools/build_siting.py               # 1° grid over the NEM states, the latest full year
    python tools/build_siting.py --step 0.5    # finer grid: about four times the API calls
    python tools/build_siting.py --year 2025   # another year's weather

For each cell of a grid over Queensland, New South Wales, the ACT, Victoria, South Australia and
Tasmania, the weather at that spot is turned into a generic farm's output and scored with the
dashboard's default measure, 1 − weighted permutation entropy (Karimi-Arpanahi, Pourmousavi &
Mahdavi 2023, "Quantifying the predictability of renewable energy data for improving power systems
decision-making", Patterns 4, 100708):

  solar  10-minute irradiance (GHI) from the Himawari-9 satellite, from Open-Meteo's Satellite
         Radiation API (JMA/JAXA data, about 5 km). Output is linear in GHI and clipped at capacity,
         as js/config.js ghiToMw. Dimension 6 on 10-minute data: the paper's recommended setup.
  wind   hourly 100 m wind speed from ERA5, from Open-Meteo's Historical Weather API (about 25 km),
         through a generic turbine power curve (cut-in 3 m/s, rated 12.5, cut-out 25). Hourly data
         is coarser than the paper's 10-minute setup, so dimension 4 (fewer samples to fill patterns).

Each score pools four fortnights spread through the year (8 to 21 January, April, July and
October), so a place isn't judged on one season's weather. Ordinal patterns are counted across all
four, never across the gaps between them. The scores compare places with each other; they aren't
on the same footing as the farm scores the dashboard measures from AEMO output (a whole farm
smooths what one satellite pixel sees).

Open-Meteo's free API is for non-commercial use only, up to 10,000 calls a day (600 a minute, 5,000
an hour); each location counts one call per fortnight. A 1° grid is about 3,100 calls, made at a
pace under the limits (a 0.5° grid, about 11,800, takes three hours and two days). Downloads are
cached in cache/siting/, so a run stopped by the daily limit finishes when run again the next day. Data: Open-Meteo, CC BY 4.0. State outlines: Natural Earth
(public domain), downloaded once.

Standard library only; Python 3.8+.
"""

import argparse
import collections
import datetime as dt
import json
import math
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
from aemo import urlopen  # noqa: E402  (checks certificates the same way as the server)

OUT = os.path.join(ROOT, 'data', 'siting.json')
CACHE = os.path.join(ROOT, 'cache', 'siting')
UA = 'nem-predictability-dashboard'

STATES_URL = ('https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/'
              'ne_50m_admin_1_states_provinces.geojson')
NEM_STATES = {'Queensland', 'New South Wales', 'Australian Capital Territory', 'Victoria',
              'South Australia', 'Tasmania'}
BOUNDS = {'west': 129.0, 'east': 154.0, 'north': -10.0, 'south': -44.0}  # the NEM states

SOURCES = {
    'solar': {
        'url': 'https://satellite-api.open-meteo.com/v1/archive',
        'params': {'hourly': 'shortwave_radiation', 'models': 'satellite_radiation_seamless',
                   'temporal_resolution': 'native'},
        'var': 'shortwave_radiation', 'dim': 6, 'minutes': 10,
        'source': 'Himawari-9 irradiance (JMA/JAXA) via Open-Meteo Satellite Radiation API, 10-minute, ~5 km',
        'model': 'generic solar farm: output linear in GHI, clipped at capacity',
    },
    'wind': {
        'url': 'https://archive-api.open-meteo.com/v1/archive',
        'params': {'hourly': 'wind_speed_100m', 'models': 'era5', 'wind_speed_unit': 'ms'},
        'var': 'wind_speed_100m', 'dim': 4, 'minutes': 60,
        'source': 'ERA5 100 m wind via Open-Meteo Historical Weather API, hourly, ~25 km',
        'model': 'generic wind farm: power curve with cut-in 3 m/s, rated 12.5 m/s, cut-out 25 m/s',
    },
}
MONTHS = (1, 4, 7, 10)      # a fortnight from each, so every season counts
DAYS = (8, 21)              # 14 days: one API call per location
BATCH = 50                  # locations per request
PER_MINUTE = 400            # calls; Open-Meteo allows 600 a minute
PER_HOUR = 4500             # and 5,000 an hour
MIN_COVERAGE = 0.6          # share of samples a cell needs, else it's left empty


def log(*args):
    print(*args, file=sys.stderr, flush=True)


def get(url, timeout=180):
    req = urllib.request.Request(url, headers={'User-Agent': UA})
    with urlopen(req, timeout) as res:
        return res.read()


def save_json(path, obj, indent=None):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(obj, f, indent=indent, separators=None if indent else (',', ':'))
    os.replace(tmp, path)


def load_json(path, default=None):
    try:
        with open(path, encoding='utf-8') as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


# ---------- Where: grid cells on land in the NEM states ----------

def nem_polygons():
    """Rings of the NEM states' outlines: [[(lon, lat), ...] outer, holes...] per polygon."""
    path = os.path.join(CACHE, 'ne_50m_admin_1.geojson')
    data = load_json(path)
    if not data:
        log('Downloading state outlines (Natural Earth, 2.3 MB)…')
        data = json.loads(get(STATES_URL))
        save_json(path, data)
    polys = []
    for f in data['features']:
        p = f['properties']
        if p.get('iso_a2') != 'AU' or p.get('name') not in NEM_STATES:
            continue
        g = f['geometry']
        for poly in (g['coordinates'] if g['type'] == 'MultiPolygon' else [g['coordinates']]):
            polys.append(poly)
    if not polys:
        raise SystemExit('No NEM states found in the Natural Earth file')
    return polys


def in_ring(lon, lat, ring):
    inside = False
    j = len(ring) - 1
    for i in range(len(ring)):
        xi, yi = ring[i][0], ring[i][1]
        xj, yj = ring[j][0], ring[j][1]
        if (yi > lat) != (yj > lat) and lon < (xj - xi) * (lat - yi) / (yj - yi) + xi:
            inside = not inside
        j = i
    return inside


def on_nem_land(lon, lat, polys):
    for poly in polys:
        if in_ring(lon, lat, poly[0]) and not any(in_ring(lon, lat, hole) for hole in poly[1:]):
            return True
    return False


def grid_cells(step, polys):
    """[(row, col, lon, lat)]: cells with NEM land, each with a point on land to fetch weather for
    (the centre if it's on land, else the first quarter point that is, so coastal cells count)."""
    west = BOUNDS['west'] + step / 2
    north = BOUNDS['north'] - step / 2
    nx = round((BOUNDS['east'] - BOUNDS['west']) / step)
    ny = round((BOUNDS['north'] - BOUNDS['south']) / step)
    q = step / 4
    cells = []
    for r in range(ny):
        for c in range(nx):
            lon, lat = west + c * step, north - r * step
            for dx, dy in ((0, 0), (-q, q), (q, q), (-q, -q), (q, -q)):
                if on_nem_land(lon + dx, lat + dy, polys):
                    cells.append((r, c, round(lon + dx, 4), round(lat + dy, 4)))
                    break
    return {'west': west, 'north': north, 'step': step, 'nx': nx, 'ny': ny}, cells


# ---------- Weather: Open-Meteo, cached per fortnight ----------

class DailyLimit(Exception):
    pass


class Pace:
    """Keeps calls under the per-minute and per-hour limits, waiting when the next batch would pass one."""
    def __init__(self):
        self.sent = collections.deque()   # (time, calls)

    def wait(self, n):
        while True:
            now = time.monotonic()
            while self.sent and now - self.sent[0][0] > 3600:
                self.sent.popleft()
            hour = sum(c for _, c in self.sent)
            minute = sum(c for t, c in self.sent if now - t <= 60)
            if hour + n <= PER_HOUR and minute + n <= PER_MINUTE:
                self.sent.append((now, n))
                return
            if hour + n > PER_HOUR:
                until = self.sent[0][0] + 3601 - now
                log(f'  {hour:,} calls in the last hour; waiting {until / 60:.0f} min for the hourly limit')
            else:
                until = min(t for t, _ in self.sent if now - t <= 60) + 61 - now
            time.sleep(max(1.0, until))


PACE = Pace()


def fetch_batch(kind, start, end, points):
    src = SOURCES[kind]
    params = dict(src['params'], latitude=','.join(str(p[1]) for p in points),
                  longitude=','.join(str(p[0]) for p in points), start_date=start, end_date=end, timezone='GMT')
    url = f"{src['url']}?{urllib.parse.urlencode(params)}"
    for attempt in range(6):
        try:
            body = json.loads(get(url))
            return body if isinstance(body, list) else [body]
        except urllib.error.HTTPError as err:
            reason = ''
            try:
                reason = json.loads(err.read()).get('reason', '')
            except (ValueError, AttributeError):
                pass
            if err.code == 429 and ('Daily' in reason or 'Monthly' in reason):
                raise DailyLimit(reason) from err
            if err.code in (429, 500, 502, 503, 504) and attempt < 5:
                wait = (900 if 'Hourly' in reason else 65) if err.code == 429 else 10 * (attempt + 1)
                log(f'  Open-Meteo answered {err.code} {reason}; waiting {wait} s')
                time.sleep(wait)
                continue
            raise SystemExit(f'Open-Meteo answered {err.code}: {reason or err}') from err
        except (urllib.error.URLError, TimeoutError, OSError) as err:
            if attempt < 5:
                time.sleep(10 * (attempt + 1))
                continue
            raise SystemExit(f'Could not reach Open-Meteo: {getattr(err, "reason", err)}') from err
    return []


def download(kind, periods, cells):
    """{period start: {"lon,lat": [values]}}, fetching what the cache doesn't have yet."""
    out = {}
    calls = 0
    for start, end in periods:
        path = os.path.join(CACHE, f'{kind}-{start}.json')
        have = load_json(path, {})
        todo = [(lon, lat) for _, _, lon, lat in cells if f'{lon},{lat}' not in have]
        if todo:
            log(f'{kind} {start}..{end}: {len(todo)} locations to download ({len(have)} cached)')
        for k in range(0, len(todo), BATCH):
            batch = todo[k:k + BATCH]
            PACE.wait(len(batch))
            try:
                rows = fetch_batch(kind, start, end, batch)
            except DailyLimit as err:
                save_json(path, have)
                raise SystemExit(f'Stopped at Open-Meteo\'s limit ({err}). What was downloaded is cached; '
                                 'run this again tomorrow to finish.') from err
            for (lon, lat), row in zip(batch, rows):
                have[f'{lon},{lat}'] = row.get('hourly', {}).get(SOURCES[kind]['var'], [])
            calls += len(batch)
            save_json(path, have)
            log(f'  {min(k + BATCH, len(todo))} of {len(todo)}')
        out[start] = have
    return out, calls


# ---------- Output and predictability ----------

def solar_output(ghi):
    return None if ghi is None else min(1.0, max(0.0, ghi) * 0.00095)


def wind_output(w):
    if w is None:
        return None
    if w < 3 or w >= 25:
        return 0.0
    return 1.0 if w >= 12.5 else (w ** 3 - 27) / (12.5 ** 3 - 27)


def add_patterns(x, d, weights):
    """Adds the variance-weighted ordinal patterns of x (windows of d without gaps) to weights,
    as js/entropy.js permutationEntropy does (Lehmer code; ties rank by position)."""
    used = 0
    for t in range(len(x) - d + 1):
        w = x[t:t + d]
        if None in w:
            continue
        used += 1
        m = sum(w) / d
        var = sum((v - m) ** 2 for v in w) / d
        if var <= 0:
            continue
        code = 0
        for i in range(d):
            code = code * (d - i) + sum(1 for k in range(i + 1, d) if w[k] < w[i])
        weights[code] = weights.get(code, 0.0) + var
    return used


def predictability(series, d):
    """1 − normalised WPE pooled over the fortnights, or None."""
    weights = {}
    for x in series:
        add_patterns(x, d, weights)
    total = sum(weights.values())
    if total <= 0:
        return None
    h = -sum((w / total) * math.log2(w / total) for w in weights.values() if w > 0)
    return 1 - h / math.log2(math.factorial(d))


def default_year(today):
    """The latest year whose October fortnight is a month past (the archive lags a little)."""
    return today.year if today >= dt.date(today.year, 11, 21) else today.year - 1


def main():
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('--step', type=float, default=1.0, help='grid step in degrees (default 1)')
    ap.add_argument('--year', type=int, default=default_year(dt.date.today()))
    ap.add_argument('--only', choices=sorted(SOURCES), help='build just one of solar or wind')
    args = ap.parse_args()

    periods = [(dt.date(args.year, m, DAYS[0]).isoformat(), dt.date(args.year, m, DAYS[1]).isoformat()) for m in MONTHS]
    polys = nem_polygons()
    spec, cells = grid_cells(args.step, polys)
    kinds = [args.only] if args.only else list(SOURCES)
    log(f'{len(cells)} cells on NEM land at {args.step}°; fortnights from {periods[0][0]} to {periods[-1][1]}; '
        f'up to {len(cells) * len(periods) * len(kinds):,} Open-Meteo calls (cached ones are skipped)')

    out = load_json(OUT, {}) if args.only else {}
    if out.get('grid') != spec or out.get('year') != args.year:
        out = {}
    out.update({
        'about': 'Predictability (1 − WPE) of a generic new solar or wind farm, from the weather at each cell. '
                 'Built by tools/build_siting.py.',
        'built': dt.date.today().isoformat(),
        'year': args.year,
        'periods': [f'{a}/{b}' for a, b in periods],
        'grid': spec,
        'attribution': 'Weather data: Open-Meteo (open-meteo.com), CC BY 4.0; Himawari-9 (JMA/JAXA); ERA5 (Copernicus/ECMWF)',
    })
    for kind in kinds:
        src = SOURCES[kind]
        data, calls = download(kind, periods, cells)
        log(f'{kind}: scoring {len(cells)} cells ({calls:,} calls made this run)')
        per_day = 24 * 60 // src['minutes']
        expected = per_day * (DAYS[1] - DAYS[0] + 1) * len(periods)
        conv = solar_output if kind == 'solar' else wind_output
        values = [None] * (spec['nx'] * spec['ny'])
        cf = [None] * (spec['nx'] * spec['ny'])
        for r, c, lon, lat in cells:
            series = [[conv(v) for v in data[start].get(f'{lon},{lat}', [])] for start, _ in periods]
            have = [v for x in series for v in x if v is not None]
            if len(have) < MIN_COVERAGE * expected:
                continue
            p = predictability(series, src['dim'])
            if p is not None:
                values[r * spec['nx'] + c] = round(p, 4)
                cf[r * spec['nx'] + c] = round(sum(have) / len(have), 3)
        scored = [v for v in values if v is not None]
        log(f'{kind}: {len(scored)} cells scored, {min(scored):.3f} to {max(scored):.3f}' if scored else f'{kind}: no cells scored')
        out[kind] = {
            'measure': f'1 − WPE, dimension {src["dim"]}, {src["minutes"]}-minute data, pooled over the four fortnights',
            'source': src['source'],
            'model': src['model'],
            'values': values,
            'capacity_factor': cf,  # the generic farm's average output, share of capacity: a rough guide to the resource
        }
    save_json(OUT, out)
    log(f'Wrote {os.path.relpath(OUT, ROOT)}')


if __name__ == '__main__':
    main()
