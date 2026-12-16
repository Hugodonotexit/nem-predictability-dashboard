#!/usr/bin/env python3
"""Build the dashboard's static map data from public AEMO and Geoscience Australia data.

    python tools/build_static.py              # both files
    python tools/build_static.py --sites      # data/sites.geojson only
    python tools/build_static.py --network    # data/network.geojson only

data/sites.geojson
    Every semi-scheduled solar and wind generating unit (DUID) registered in the NEM,
    from AEMO's MMS Data Model registration tables on NEMWEB (DUDETAILSUMMARY, DUDETAIL,
    DUALLOC, GENUNITS, STATION; published monthly). AEMO doesn't publish coordinates, so
    each unit is located by matching its station name to Geoscience Australia's Major
    Power Stations layer, then to OpenStreetMap power plants (via the Overpass API), then
    to Open Electricity's facility list by AEMO station code, for newer farms GA doesn't
    have yet. Units that share a location and fuel become one site.
    Units it can't match are listed in meta.unlocated; give them coordinates in
    tools/site_overrides.json ({"DUID": [lng, lat], ...}) and run it again.

data/network.geojson
    Operational transmission lines of 110 kV and above in the NEM states, from
    Geoscience Australia's Electricity Infrastructure (Power Lines) layer.

Standard library only; Python 3.8+.
"""

import argparse
import collections
import csv
import datetime as dt
import io
import json
import os
import re
import sys
import urllib.parse
import urllib.request
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
from aemo import urlopen  # noqa: E402  (checks certificates the same way as the server)

DATA = os.path.join(ROOT, 'data')
OVERRIDES = os.path.join(ROOT, 'tools', 'site_overrides.json')
UA = 'nem-predictability-dashboard'

MMSDM = 'https://nemweb.com.au/Data_Archive/Wholesale_Electricity/MMSDM'
GA = 'https://services.ga.gov.au/gis/rest/services/Electricity_Infrastructure/MapServer'
GA_STATIONS, GA_LINES = 1, 2
OPENELEC = 'https://data.openelectricity.org.au/v3/geo/au_facilities.json'
OVERPASS = 'https://overpass-api.de/api/interpreter'
OSM_QUERY = '''[out:json][timeout:120];
area["ISO3166-1"="AU"][admin_level=2]->.au;
nwr["power"="plant"]["plant:source"~"solar|wind"]["name"](area.au);
out center tags;'''

NEM_STATES = ('QLD', 'NSW', 'ACT', 'VIC', 'SA', 'TAS')
REGION_STATES = {'QLD1': {'QLD'}, 'NSW1': {'NSW', 'ACT'}, 'VIC1': {'VIC'}, 'SA1': {'SA'}, 'TAS1': {'TAS'}}
MIN_KV = 110


def get(url, timeout=120, data=None):
    req = urllib.request.Request(url, data=data, headers={'User-Agent': UA})
    with urlopen(req, timeout) as res:
        return res.read()


def log(*args):
    print(*args, file=sys.stderr)


# ---------- AEMO registration tables ----------

def latest_mmsdm():
    """URL of the newest monthly MMSDM DATA folder, e.g. .../MMSDM_2026_10/.../DATA/"""
    year = dt.date.today().year
    for y in (year, year - 1):
        try:
            html = get(f'{MMSDM}/{y}/').decode('utf-8', 'replace')
        except OSError:
            continue
        months = sorted(set(re.findall(r'MMSDM_(\d{4})_(\d{2})', html)))
        if months:
            yy, mm = months[-1]
            return f'{MMSDM}/{yy}/MMSDM_{yy}_{mm}/MMSDM_Historical_Data_SQLLoader/DATA/', f'{yy}{mm}'
    raise SystemExit('Could not find an MMSDM month on NEMWEB')


def mms_table(base, stamp, name):
    """Rows of one MMS table as dicts (column names from its I row)."""
    url = f'{base}PUBLIC_ARCHIVE%23{name}%23FILE01%23{stamp}010000.zip'
    blob = get(url)
    z = zipfile.ZipFile(io.BytesIO(blob))
    data = z.read(z.namelist()[0])
    if data[:2] == b'PK':  # some archives nest a zip
        inner = zipfile.ZipFile(io.BytesIO(data))
        data = inner.read(inner.namelist()[0])
    cols, rows = None, []
    for r in csv.reader(io.StringIO(data.decode('utf-8', 'replace'))):
        if r and r[0] == 'I':
            cols = r[4:]
        elif r and r[0] == 'D':
            rows.append(dict(zip(cols, r[4:])))
    return rows


def latest_by(rows, key, order):
    out = {}
    for r in rows:
        k = r[key]
        if k not in out or order(r) > order(out[k]):
            out[k] = r
    return out


def tidy_name(s):
    s = ' '.join((s or '').split())
    return s.title() if s.isupper() else s


def registered_units():
    base, stamp = latest_mmsdm()
    log(f'AEMO registration tables: MMSDM {stamp[:4]}-{stamp[4:]}')
    t = {n: mms_table(base, stamp, n) for n in ('DUDETAILSUMMARY', 'DUDETAIL', 'DUALLOC', 'GENUNITS', 'STATION')}

    now = dt.datetime.now().strftime('%Y/%m/%d %H:%M:%S')
    summary = {}
    for r in t['DUDETAILSUMMARY']:
        if r['START_DATE'] <= now < r['END_DATE']:
            summary[r['DUID']] = r
    detail = latest_by(t['DUDETAIL'], 'DUID', lambda r: (r['EFFECTIVEDATE'], int(r['VERSIONNO'] or 0)))
    alloc = collections.defaultdict(set)
    latest_alloc = latest_by(t['DUALLOC'], 'DUID', lambda r: (r['EFFECTIVEDATE'], int(r['VERSIONNO'] or 0)))
    for r in t['DUALLOC']:
        if (r['EFFECTIVEDATE'], r['VERSIONNO']) == (latest_alloc[r['DUID']]['EFFECTIVEDATE'], latest_alloc[r['DUID']]['VERSIONNO']):
            alloc[r['DUID']].add(r['GENSETID'])
    gensets = {r['GENSETID']: r for r in t['GENUNITS']}
    stations = {r['STATIONID']: r for r in t['STATION']}

    units = []
    for duid, s in summary.items():
        if s['DISPATCHTYPE'] != 'GENERATOR' or s['SCHEDULE_TYPE'] != 'SEMI-SCHEDULED':
            continue
        st = stations.get(s['STATIONID'], {})
        name = tidy_name(st.get('STATIONNAME') or duid)
        sources = ' '.join(gensets[g]['CO2E_ENERGY_SOURCE'] for g in alloc[duid] if g in gensets)
        fuel = 'solar' if 'Solar' in sources else 'wind' if 'Wind' in sources else None
        if fuel is None:  # energy source not recorded: go by the name
            fuel = 'solar' if re.search(r'solar|\bsf\b|pv', name, re.I) else 'wind' if re.search(r'wind|\bwf\b', name, re.I) else None
        if fuel is None:
            continue
        d = detail.get(duid, {})
        cap = float(d.get('MAXCAPACITY') or 0) or float(d.get('REGISTEREDCAPACITY') or 0)
        units.append({
            'duid': duid, 'fuel': fuel, 'region': s['REGIONID'], 'station': s['STATIONID'],
            'name': name, 'state': st.get('STATE', '').upper(), 'capacity_mw': round(cap, 1),
        })
    units.sort(key=lambda u: u['duid'])
    log(f'{len(units)} semi-scheduled solar and wind units')
    return units, f'{stamp[:4]}-{stamp[4:]}'


# ---------- Geoscience Australia ----------

def ga_query(layer, where, fields, extra=None):
    """All features of a GA layer as GeoJSON, paging past the 2000-record limit."""
    feats, offset = [], 0
    while True:
        params = {
            'where': where, 'outFields': fields, 'outSR': 4326, 'f': 'geojson',
            'resultOffset': offset, 'resultRecordCount': 2000, 'orderByFields': 'OBJECTID',
            **(extra or {}),
        }
        page = json.loads(get(f'{GA}/{layer}/query?{urllib.parse.urlencode(params)}'))
        got = page.get('features', [])
        feats += got
        if len(got) < 2000 and not page.get('exceededTransferLimit'):
            return feats
        offset += len(got)


GENERIC = set('''solar sun wind farm park power station energy hub project stage pv plant facility sf wf
                 pty ltd the and of hybrid renewable generation generator units unit'''.split())


def tokens(name):
    s = re.sub(r'[^a-z0-9]+', ' ', (name or '').lower())
    words = [w[:-1] if len(w) > 4 and w.endswith('s') and not w.endswith('ss') else w for w in s.split()]
    return [w for w in words if w not in GENERIC]


def key_tokens(name):
    """Tokens that identify a site: no numbers or single letters ("Stubbo Solar Farm 2" -> {stubbo})."""
    return {w for w in tokens(name) if not w.isdigit() and len(w) > 1}


# Rough state extents ([west, south, east, north]), to tell apart same-named places in OSM, which has no state field.
STATE_BOXES = {
    'QLD': (137.9, -29.2, 153.6, -10.0), 'NSW': (140.9, -37.6, 153.7, -28.1), 'ACT': (148.7, -35.95, 149.4, -35.1),
    'VIC': (140.9, -39.2, 150.0, -33.9), 'SA': (129.0, -38.1, 141.0, -26.0), 'TAS': (143.8, -43.7, 148.5, -39.5),
}


def state_of(lng, lat):
    for st, (w, s, e, n) in STATE_BOXES.items():
        if w <= lng <= e and s <= lat <= n and st != 'NSW':
            return st
    w, s, e, n = STATE_BOXES['NSW']
    return 'NSW' if w <= lng <= e and s <= lat <= n else ''


def candidate(name, fuels, state, cap, lnglat, via):
    return {'name': name, 'fuels': fuels, 'state': state, 'cap': cap or 0, 'lnglat': lnglat, 'via': via,
            'key': key_tokens(name), 'exact': ' '.join(tokens(name))}


def ga_candidates():
    stations = ga_query(GA_STATIONS, "primary_fuel_type IN ('Solar','Wind','Wind/solar')",
                        'feature_name,primary_fuel_type,state,generation_capacity_mw,status')
    log(f'{len(stations)} GA solar and wind power stations')
    out = []
    for f in stations:
        p = f['properties']
        fuel = (p.get('primary_fuel_type') or '').lower()
        out.append(candidate(p['feature_name'], {'solar', 'wind'} if '/' in fuel else {fuel},
                             (p.get('state') or '').upper(), p.get('generation_capacity_mw'),
                             f['geometry']['coordinates'], 'ga'))
    return out


def osm_candidates():
    try:
        res = json.loads(get(OVERPASS, timeout=200, data=urllib.parse.urlencode({'data': OSM_QUERY}).encode()))
    except OSError as err:
        log(f'OpenStreetMap (Overpass) unavailable, skipping: {err}')
        return []
    out = []
    for e in res.get('elements', []):
        t = e.get('tags', {})
        c = e.get('center') or {'lat': e.get('lat'), 'lon': e.get('lon')}
        if c.get('lat') is None:
            continue
        fuels = {x for x in ('solar', 'wind') if x in t.get('plant:source', '')}
        mw = re.match(r'\s*([\d.]+)\s*MW', t.get('plant:output:electricity', ''), re.I)
        out.append(candidate(t['name'], fuels, state_of(c['lon'], c['lat']), float(mw.group(1)) if mw else 0,
                             [c['lon'], c['lat']], 'osm'))
    log(f'{len(out)} named OpenStreetMap solar and wind plants')
    return out


def openelec_candidates():
    """Open Electricity's facility list: keyed by AEMO station code, so it matches on codes, not names."""
    try:
        res = json.loads(get(OPENELEC))
    except OSError as err:
        log(f'Open Electricity facility list unavailable, skipping: {err}')
        return {}
    out = {}
    for f in res.get('features', []):
        p = f['properties']
        if p.get('network') != 'NEM' or not f.get('geometry'):
            continue
        fuels = {('solar' if u['fuel_tech'].startswith('solar') else 'wind') for u in p.get('duid_data', [])
                 if u.get('fuel_tech', '').startswith(('solar', 'wind'))}
        if fuels:
            out[p['station_code'].upper()] = {**candidate(p['name'], fuels, p.get('state', ''), p.get('capacity_registered'),
                                                          f['geometry']['coordinates'], 'openelectricity')}
    log(f'{len(out)} Open Electricity solar and wind facilities')
    return out


def locate(units):
    overrides = {}
    if os.path.exists(OVERRIDES):
        with open(OVERRIDES, encoding='utf-8') as f:
            overrides = {k: v for k, v in json.load(f).items() if not k.startswith('_')}
    sources = [ga_candidates(), osm_candidates()]
    by_code = openelec_candidates()

    def find(u, cands):
        states = REGION_STATES.get(u['region'], {u['state']})
        pool = [c for c in cands if u['fuel'] in c['fuels'] and c['state'] in states]
        exact = ' '.join(tokens(u['name']))
        hits = [c for c in pool if c['exact'] == exact]
        if not hits:
            # Same identifying words, either way round: "Golden Plains Wind Farm West" ~ "Golden Plains Wind Farm".
            k = key_tokens(u['name'])
            hits = [c for c in pool if k and c['key'] and (k <= c['key'] or c['key'] <= k)
                    and max(len(w) for w in (k & c['key']) or {''}) >= 4]
        return min(hits, key=lambda c: abs(c['cap'] - u['capacity_mw'])) if hits else None

    def match(u):
        if u['duid'] in overrides:
            return {'name': u['name'], 'lnglat': overrides[u['duid']], 'via': 'override'}
        for cands in sources:
            hit = find(u, cands)
            if hit:
                return hit
        for code in (u['station'], u['duid'], re.sub(r'\d+$', '', u['duid'])):
            hit = by_code.get(code.upper())
            if hit and u['fuel'] in hit['fuels']:
                return hit
        return None

    located, unlocated = [], []
    for u in units:
        m = match(u)
        if m:
            located.append({**u, 'lnglat': [round(m['lnglat'][0], 5), round(m['lnglat'][1], 5)],
                            'place': m['name'], 'via': m['via']})
        else:
            unlocated.append(u)
    return located, unlocated


def slug(s):
    return re.sub(r'[^a-z0-9]+', '-', s.lower()).strip('-')


def build_sites():
    units, month = registered_units()
    located, unlocated = locate(units)

    # Units at the same place with the same fuel are one site.
    groups = collections.OrderedDict()
    for u in located:
        groups.setdefault((tuple(u['lnglat']), u['fuel']), []).append(u)

    features, ids = [], set()
    for (lnglat, fuel), us in groups.items():
        us.sort(key=lambda u: -u['capacity_mw'])
        names = sorted({u['name'] for u in us}, key=len)
        name = names[0] if len(names) == 1 else us[0]['place']
        # A hybrid station is registered under one name (GULLRSF1 is "Gullen Range Wind Farm"): say which part this is.
        other = 'wind' if fuel == 'solar' else 'solar'
        if other in name.lower() and fuel not in name.lower():
            name += f' ({fuel})'
        sid = slug(us[0]['station'])
        while sid in ids:
            sid += '-2'
        ids.add(sid)
        features.append({
            'type': 'Feature',
            'geometry': {'type': 'Point', 'coordinates': list(lnglat)},
            'properties': {
                'id': sid,
                'name': name,
                'duid': us[0]['duid'] if len(us) == 1 else ' + '.join(u['duid'] for u in us),
                'duids': [u['duid'] for u in us],
                'region': us[0]['region'],
                'fuel': fuel,
                'capacity_mw': round(sum(u['capacity_mw'] for u in us)),
                'located_by': us[0]['via'],
            },
        })
    features.sort(key=lambda f: (f['properties']['region'], f['properties']['name']))

    out = {
        'type': 'FeatureCollection',
        'meta': {
            'source': f'AEMO MMS registration data ({month}); locations from Geoscience Australia Major Power Stations, '
                      'OpenStreetMap and Open Electricity',
            'built': dt.date.today().isoformat(),
            'units': len(located),
            'unlocated': [{k: u[k] for k in ('duid', 'name', 'region', 'fuel', 'capacity_mw')} for u in unlocated],
            'note': 'Semi-scheduled solar and wind units in the NEM. Units sharing a location and fuel are one site.',
        },
        'features': features,
    }
    write(os.path.join(DATA, 'sites.geojson'), out, indent=1)
    by_fuel = collections.Counter(f['properties']['fuel'] for f in features)
    via = collections.Counter(u['via'] for u in located)
    log(f'sites.geojson: {len(features)} sites ({dict(by_fuel)}), {len(located)} units located {dict(via)}, {len(unlocated)} not')
    for u in unlocated:
        log(f"  no location: {u['duid']:10} {u['name']} ({u['state']}, {u['capacity_mw']} MW)")


def build_network():
    states = ','.join(f"'{s}'" for s in NEM_STATES)
    feats = ga_query(GA_LINES, f"status = 'Operational' AND capacity_kv >= {MIN_KV} AND state IN ({states})",
                     'capacity_kv,feature_name,state',
                     # Server-side generalisation (~250 m) and 4-decimal coordinates keep the file small.
                     {'maxAllowableOffset': 0.0025, 'geometryPrecision': 4})
    out_feats = []
    for f in feats:
        g = f.get('geometry')
        if not g:
            continue
        p = {k.lower(): v for k, v in f['properties'].items()}
        out_feats.append({'type': 'Feature', 'geometry': g, 'properties': {
            'kv': p.get('capacity_kv'), 'name': p.get('feature_name'),
        }})
    out = {
        'type': 'FeatureCollection',
        'meta': {
            'source': 'Geoscience Australia, Electricity Infrastructure: Power Lines (CC BY 4.0)',
            'built': dt.date.today().isoformat(),
            'filter': f'Operational, {MIN_KV} kV and above, NEM states',
        },
        'features': out_feats,
    }
    path = os.path.join(DATA, 'network.geojson')
    write(path, out)
    kv = collections.Counter(f['properties']['kv'] for f in out_feats)
    log(f'network.geojson: {len(out_feats)} lines {dict(sorted(kv.items()))}, {os.path.getsize(path) // 1024} KB')


def write(path, obj, indent=None):
    with open(path, 'w', encoding='utf-8', newline='\n') as f:
        json.dump(obj, f, indent=indent, separators=None if indent else (',', ':'), ensure_ascii=False)
        f.write('\n')


def main():
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('--sites', action='store_true')
    ap.add_argument('--network', action='store_true')
    args = ap.parse_args()
    both = not (args.sites or args.network)
    if args.sites or both:
        build_sites()
    if args.network or both:
        build_network()
    return 0


if __name__ == '__main__':
    sys.exit(main())
