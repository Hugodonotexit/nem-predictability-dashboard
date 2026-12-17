#!/usr/bin/env python3
"""Serve the NEM predictability dashboard.

    python server.py --demo     demo dashboard on synthetic sample data (no API calls)
    python server.py            live dashboard: AEMO market data and Open-Meteo weather (no keys)

Live mode serves AEMO data for a market day at /api/aemo/day?date=YYYY-MM-DD (prices,
demand, interconnector flows, unit output and AEMO's unit forecasts), downloaded from
NEMWEB on first use and cached in cache/aemo/ (see aemo.py), and the day's weather from
Open-Meteo, cached in cache/weather/ (see weather.py).

/api/config          {"mode": "demo" | "live", "aemo": bool}
/api/predictability  {"dates": [...]}: days with data/predictability/YYYY-MM-DD.json
/api/aemo/day        one market day of AEMO data, see aemo.py
/api/aemo/output     one day of each site's output, the intervals dispatch capped it, AEMO's
                     forecast for it and regional prices: the history the predictability
                     measures and their forecast-error comparison run over (the page fetches
                     the weeks before the day it shows)
/api/weather         one day of irradiance and wind at each site and over a 1° grid of NEM land,
                     hourly, from Open-Meteo (see weather_day below)

Standard library only; Python 3.8+. If certifi is installed, its root certificates are
trusted as well as the system's (see aemo.ssl_context).
"""

import argparse
import datetime as dt
import gzip
import json
import os
import re
import sys
import urllib.parse
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

import aemo
import weather

ROOT = os.path.dirname(os.path.abspath(__file__))
PRED_DIR = os.path.join(ROOT, 'data', 'predictability')
DATE_FILE = re.compile(r'\d{4}-\d{2}-\d{2}\.json')
DATE = re.compile(r'\d{4}-\d{2}-\d{2}')
SITES_FILE = os.path.join(ROOT, 'data', 'sites.geojson')
SITING_FILE = os.path.join(ROOT, 'data', 'siting.json')
AEMO = aemo.Aemo(os.path.join(ROOT, 'cache', 'aemo'))
WEATHER = weather.Weather(os.path.join(ROOT, 'cache', 'weather'))
# The weather layer's grid: 1° cells, centred on the same points as the Where to build grid.
WEATHER_GRID = {'west': 129.5, 'north': -10.5, 'step': 1.0, 'nx': 25, 'ny': 34}


class Handler(SimpleHTTPRequestHandler):
    mode = 'live'

    def do_GET(self):
        path = urllib.parse.urlsplit(self.path).path
        if path == '/api/config':
            return self.send_json(200, {
                'mode': self.mode,
                'aemo': self.mode == 'live',
            })
        if path == '/api/predictability':
            return self.send_json(200, {'dates': predictability_dates()})
        if path in ('/api/aemo/day', '/api/aemo/output', '/api/weather'):
            if self.mode != 'live':
                return self.send_json(404, {'error': 'Demo mode makes no API calls.'})
            if path == '/api/weather':
                return self.weather_day()
            return self.aemo_day() if path == '/api/aemo/day' else self.aemo_output()
        # Don't serve dotfiles (.git, .env, ...) or the download cache.
        parts = [part for part in path.split('/') if part]
        if any(part.startswith('.') for part in parts) or parts[:1] == ['cache']:
            return self.send_json(404, {'error': 'Not found'})
        return super().do_GET()

    def date_param(self):
        """?date=YYYY-MM-DD if it's a real date from 2000 on (AEMO's archive is far shorter), else None."""
        query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
        date = (query.get('date') or [''])[0]
        try:
            return date if DATE.fullmatch(date) and dt.date.fromisoformat(date).year >= 2000 else None
        except ValueError:
            return None

    def aemo_day(self):
        date = self.date_param()
        if not date:
            return self.send_json(400, {'error': 'Expected ?date=YYYY-MM-DD, from 2000 on'})
        try:
            return self.send_json(200, AEMO.day(date, site_duids()))
        except aemo.AemoError as err:
            return self.send_json(502, {'error': str(err)})

    def aemo_output(self):
        """One day of each site's output for the predictability measures: tenths of a MW per
        5-minute interval (null where missing), which intervals dispatch capped the site, AEMO's
        forecast for it (tenths of a MW) and each region's price ($/MWh), so forecast errors and
        $ lost can be compared over the same window."""
        date = self.date_param()
        if not date:
            return self.send_json(400, {'error': 'Expected ?date=YYYY-MM-DD, from 2000 on'})
        try:
            data = AEMO.output_day(date)
        except aemo.AemoError as err:
            return self.send_json(502, {'error': str(err)})
        sites, capped = site_output(data['units'], data.get('capped', {}))
        forecast, _ = site_output(data.get('fc', {}), {})
        try:
            price = AEMO.prices_day(date)
        except aemo.AemoError:
            price = {}  # $ lost over the window is left out; the rest still works
        return self.send_json(200, {
            'date': date, 'final': data['final'], 'caps': data['caps'], 'sites': sites, 'capped': capped,
            'forecast': forecast, 'price': price,
        })

    def weather_day(self):
        """Irradiance (W/m²) and wind at 80 m (m/s) for a market day, from Open-Meteo:
        {"date", "source", "final", "fetched", "stale"?, "step": 60,
         "sites": {site id: {"ghi": [24], "wind": [24]}},
         "grid": {"spec": {west, north, step, nx, ny}, "cells": [[ix, iy], ...],
                  "ghi": [[24], ...], "wind": [[24], ...]}}   (one list per cell, in order)
        Value k is at 00:00 + k × step min AEST; ghi is the mean over the step up to then."""
        date = self.date_param()
        if not date:
            return self.send_json(400, {'error': 'Expected ?date=YYYY-MM-DD, from 2000 on'})
        g = WEATHER_GRID
        key = lambda lon, lat: f'{lon:.2f},{lat:.2f}'
        site_keys = {sid: key(*ll) for sid, ll in load_sites()['points'].items()}
        cells = [(ix, iy, key(g['west'] + ix * g['step'], g['north'] - iy * g['step'])) for ix, iy in weather_cells()]
        points = {}
        for sid, ll in load_sites()['points'].items():
            points[site_keys[sid]] = (site_keys[sid], *ll)
        for ix, iy, k in cells:
            points[k] = (k, g['west'] + ix * g['step'], g['north'] - iy * g['step'])
        try:
            data = WEATHER.day(date, list(points.values()))
        except weather.WeatherError as err:
            self.log_message('weather %s: %s', date, err)
            return self.send_json(502, {'error': str(err)})
        v = data['values']
        cells = [c for c in cells if c[2] in v]
        body = {
            'date': date, 'source': data['source'], 'final': data['final'], 'fetched': data['fetched'],
            'step': data['step'],
            'sites': {sid: v[k] for sid, k in site_keys.items() if k in v},
            'grid': {
                'spec': g, 'cells': [[ix, iy] for ix, iy, _ in cells],
                'ghi': [v[k]['ghi'] for _, _, k in cells], 'wind': [v[k]['wind'] for _, _, k in cells],
            },
        }
        if data.get('stale'):
            body['stale'] = True
        return self.send_json(200, body)

    def send_json(self, status, obj):
        body = json.dumps(obj, separators=(',', ':')).encode()
        zipped = len(body) > 2048 and 'gzip' in self.headers.get('Accept-Encoding', '')
        if zipped:
            body = gzip.compress(body, 5)
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        if zipped:
            self.send_header('Content-Encoding', 'gzip')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def end_headers(self):
        # Always revalidate, so edits to the page show up on reload.
        self.send_header('Cache-Control', 'no-cache')
        super().end_headers()


_sites = {'mtime': None, 'duids': [], 'groups': {}, 'points': {}}


def load_sites():
    try:
        mtime = os.path.getmtime(SITES_FILE)
        if mtime != _sites['mtime']:
            with open(SITES_FILE, encoding='utf-8') as f:
                feats = json.load(f)['features']
            groups, points = {}, {}
            for ft in feats:
                p = ft['properties']
                duids = [d for d in (p.get('duids') or [p.get('duid')]) if d]
                if p.get('id') and duids:
                    groups[p['id']] = duids
                if p.get('id') and (ft.get('geometry') or {}).get('type') == 'Point':
                    lon, lat = ft['geometry']['coordinates'][:2]
                    points[p['id']] = (float(lon), float(lat))
            _sites.update(mtime=mtime, groups=groups, points=points,
                          duids=sorted({d for ds in groups.values() for d in ds}))
    except (OSError, ValueError, KeyError):
        pass
    return _sites


_cells = {'key': None, 'cells': []}


def weather_cells():
    """[(ix, iy)]: the cells of WEATHER_GRID over NEM land, i.e. holding a Where to build score in
    data/siting.json (whatever that file's grid step); without that file, cells within 1.5° of a site."""
    g = WEATHER_GRID
    try:
        mtime = os.path.getmtime(SITING_FILE)
    except OSError:
        mtime = None
    key = (mtime, _sites['mtime'])
    if key == _cells['key']:
        return _cells['cells']
    wanted = set()
    try:
        with open(SITING_FILE, encoding='utf-8') as f:
            raw = json.load(f)
        sg = raw['grid']
        kinds = [k for k in ('solar', 'wind') if isinstance(raw.get(k), dict)]
        for iy in range(sg['ny']):
            for ix in range(sg['nx']):
                i = iy * sg['nx'] + ix
                if any(raw[k]['values'][i] is not None for k in kinds):
                    lon, lat = sg['west'] + ix * sg['step'], sg['north'] - iy * sg['step']
                    cx = round((lon - g['west']) / g['step'])
                    cy = round((g['north'] - lat) / g['step'])
                    if 0 <= cx < g['nx'] and 0 <= cy < g['ny']:
                        wanted.add((cx, cy))
    except (OSError, ValueError, KeyError, TypeError, IndexError):
        for lon, lat in load_sites()['points'].values():
            for iy in range(g['ny']):
                for ix in range(g['nx']):
                    if (abs(g['west'] + ix * g['step'] - lon) <= 1.5
                            and abs(g['north'] - iy * g['step'] - lat) <= 1.5):
                        wanted.add((ix, iy))
    _cells.update(key=key, cells=sorted(wanted, key=lambda c: (c[1], c[0])))
    return _cells['cells']


def site_duids():
    """Every DUID in data/sites.geojson: the units /api/aemo/day returns."""
    return load_sites()['duids']


def site_output(units, capped):
    """Per-site output from per-unit output: the sum of the site's units in tenths of a MW, None
    where any unit has no value (a unit missing all day, not running yet, counts as 0 unless all
    of the site's units are missing); and '0'/'1' per interval where any of its units was capped."""
    out, caps = {}, {}
    for sid, duids in load_sites()['groups'].items():
        cols = [units[d] for d in duids if d in units]
        if not cols:
            continue
        if len(cols) == 1:
            out[sid] = [None if v is None else round(v * 10) for v in cols[0]]
        else:
            out[sid] = [None if None in vs else round(sum(vs) * 10) for vs in zip(*cols)]
        flags = [capped[d] for d in duids if d in capped]
        if flags:
            caps[sid] = ''.join('1' if '1' in fs else '0' for fs in zip(*flags))
    return out, caps


def predictability_dates():
    """Days with a precomputed predictability file, data/predictability/YYYY-MM-DD.json."""
    if not os.path.isdir(PRED_DIR):
        return []
    return sorted(name[:-5] for name in os.listdir(PRED_DIR) if DATE_FILE.fullmatch(name))


def main():
    ap = argparse.ArgumentParser(description='Serve the NEM predictability dashboard.')
    ap.add_argument('--demo', action='store_true', help='demo dashboard on synthetic sample data')
    ap.add_argument('--port', type=int, default=8000)
    ap.add_argument('--host', default='127.0.0.1',
                    help='interface to bind (default 127.0.0.1; use 0.0.0.0 to share on your network)')
    args = ap.parse_args()

    Handler.mode = 'demo' if args.demo else 'live'
    server = ThreadingHTTPServer((args.host, args.port), partial(Handler, directory=ROOT))
    host = 'localhost' if args.host in ('127.0.0.1', '0.0.0.0') else args.host
    print(f'{Handler.mode.capitalize()} dashboard on http://{host}:{args.port}  (Ctrl+C to stop)')
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == '__main__':
    sys.exit(main())
