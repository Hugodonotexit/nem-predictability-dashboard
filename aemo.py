"""AEMO market data for one market day, from NEMWEB (https://nemweb.com.au). Used by server.py.

    day(date, duids) -> {
      "date": "2026-12-08",
      "regions":         {"NSW1": {"price": [288], "demand": [288]}, ...},   RRP $/MWh, total demand MW
      "interconnectors": {"NSW1-QLD1": {"flow": [288], "export": [288], "import": [288]}, ...},
                         MW; flow > 0 runs from the first region in the id to the second (AEMO's sign)
      "units":           {"DUID": {"mw": [288], "fc": [288], "capped": [288]}, ...},
                         SCADA output, AEMO's forecast (UIGF), 1 where dispatch capped the unit below it
      "have":            {"dispatch": n, "scada": n, "forecast": n},   intervals with data
      "complete":        true once the day is over and nothing is missing,
      "notes":           [str],   why something is missing
    }

Interval i of a day ends at 00:05 + 5i min AEST (AEMO stamps intervals by their end). Gaps are null.

Where each piece comes from:
  prices, demand, interconnector flows   DispatchIS reports: the daily archive zip, or the 5-minute
                                         files for the last ~2 days
  unit output                            Dispatch SCADA: likewise
  AEMO's unit forecasts (UIGF)           Next Day Dispatch (UNIT_SOLUTION), one file per trading day
                                         (04:05 to 04:00), published the next morning, kept ~13 months

Downloads are parsed once and cached as JSON in cache/aemo/. Finished days are never fetched again;
today's data is topped up with new 5-minute files at most every few minutes.

    output_day(date) -> {"units": {"DUID": [288]}, "fc": {"DUID": [288]}, "capped": {"DUID": "0110..."},
                         "caps": 0-2, "final": bool}
                        unit output, AEMO's forecast and the intervals dispatch capped; the history
                        that the dashboard's predictability measures run over (server.py /api/aemo/output)
    prices_day(date) -> {"NSW1": [288], ...}
                        regional prices for a finished day, from the Public Prices report (about
                        250 KB a day; older months come in one monthly archive of about 8 MB)

HTTPS certificates are checked against the system's root certificates plus certifi's, if installed
(see ssl_context).
"""

import csv
import datetime as dt
import functools
import io
import json
import os
import re
import ssl
import threading
import time
import urllib.error
import urllib.request
import zipfile
from concurrent.futures import ThreadPoolExecutor

NEMWEB = 'https://nemweb.com.au/Reports'
UA = 'nem-predictability-dashboard'
AEST = dt.timezone(dt.timedelta(hours=10))
STEPS = 288
STEP = dt.timedelta(minutes=5)
REFRESH_S = 240          # how often an unfinished day is topped up
LISTING_TTL_S = 60

INTERVAL = {
    'dispatch': {'folder': 'DispatchIS_Reports', 'prefix': 'PUBLIC_DISPATCHIS_'},
    'scada': {'folder': 'Dispatch_SCADA', 'prefix': 'PUBLIC_DISPATCHSCADA_'},
}
NEXT_DAY = {'folder': 'Next_Day_Dispatch', 'prefix': 'PUBLIC_NEXT_DAY_DISPATCH_'}
PRICES = {'folder': 'Public_Prices', 'prefix': 'PUBLIC_PRICES_'}

TABLES = {
    'dispatch': {
        'PRICE': ('SETTLEMENTDATE', 'REGIONID', 'INTERVENTION', 'RRP'),
        'REGIONSUM': ('SETTLEMENTDATE', 'REGIONID', 'INTERVENTION', 'TOTALDEMAND'),
        'INTERCONNECTORRES': ('SETTLEMENTDATE', 'INTERCONNECTORID', 'INTERVENTION', 'MWFLOW', 'EXPORTLIMIT', 'IMPORTLIMIT'),
    },
    'scada': {'UNIT_SCADA': ('SETTLEMENTDATE', 'DUID', 'SCADAVALUE')},
    'units': {'UNIT_SOLUTION': ('SETTLEMENTDATE', 'DUID', 'INTERVENTION', 'UIGF', 'SEMIDISPATCHCAP')},
}


class AemoError(Exception):
    """NEMWEB couldn't be reached."""


# ---------- HTTP ----------

RETRY_S = (1, 3, 8)       # NEMWEB briefly answers 403/429 to bursts of requests


def ssl_context():
    """How HTTPS certificates are checked, for every download here, in server.py and in tools/.

    Python trusts the root certificates Windows already holds, but Windows downloads a new root
    only when its own TLS first meets it. So when a site moves to a new certificate authority,
    Python fails ("self-signed certificate in certificate chain") until something else has
    visited the site. NEMWEB moved on 15 Dec 2026. Trusting certifi's roots (Mozilla's list) as
    well as the system's avoids that.

    Not truststore: on Windows its SSLContext can switch verification off for good when two
    threads connect at once (seen with 0.10.4), and the downloads here run in parallel."""
    ctx = ssl.create_default_context()
    try:
        import certifi
        ctx.load_verify_locations(certifi.where())
        return ctx, True
    except (ImportError, OSError):
        return ctx, False


SSL_CONTEXT, HAVE_CERTIFI = ssl_context()
CERT_HINT = '' if HAVE_CERTIFI else '. Install certifi (pip install certifi), then restart the server'


def urlopen(req, timeout):
    return urllib.request.urlopen(req, timeout=timeout, context=SSL_CONTEXT)


def fetch(url, timeout=120):
    """Bytes at url, or None for a 404. Retries a few times when NEMWEB throttles."""
    req = urllib.request.Request(url, headers={'User-Agent': UA})
    for attempt in range(len(RETRY_S) + 1):
        try:
            with urlopen(req, timeout) as res:
                return res.read()
        except urllib.error.HTTPError as err:
            if err.code == 404:
                return None
            if err.code in (403, 429, 500, 502, 503, 504) and attempt < len(RETRY_S):
                time.sleep(RETRY_S[attempt])
                continue
            raise AemoError(f'NEMWEB answered {err.code} for {url.rsplit("/", 1)[-1]}') from err
        except (urllib.error.URLError, TimeoutError, OSError) as err:
            reason = getattr(err, 'reason', err)
            if isinstance(reason, ssl.SSLCertVerificationError):   # retrying won't help
                raise AemoError(f'Could not check NEMWEB\'s certificate: {reason.verify_message}{CERT_HINT}') from err
            if attempt < len(RETRY_S):
                time.sleep(RETRY_S[attempt])
                continue
            raise AemoError(f'Could not reach NEMWEB: {reason}') from err
    return None


def try_fetch(url):
    """fetch(), but a failure is None plus the error, so one bad file doesn't sink a batch."""
    try:
        return fetch(url), None
    except AemoError as err:
        return None, err


_listings = {}
_listings_lock = threading.Lock()


def listing(folder):
    """File names in a NEMWEB Current folder (cached briefly)."""
    with _listings_lock:
        hit = _listings.get(folder)
        if hit and time.time() - hit[0] < LISTING_TTL_S:
            return hit[1]
    html = fetch(f'{NEMWEB}/Current/{folder}/') or b''
    names = sorted(set(re.findall(r'(PUBLIC_[A-Z_]+_\d+_\d+\.zip)', html.decode('ascii', 'replace'), re.I)))
    with _listings_lock:
        _listings[folder] = (time.time(), names)
    return names


# ---------- Parsing ----------

def csv_texts(blob):
    """The CSV text of every file in a zip, including zips inside it (the daily archives)."""
    z = zipfile.ZipFile(io.BytesIO(blob))
    for name in z.namelist():
        data = z.read(name)
        if data[:2] == b'PK':
            yield from csv_texts(data)
        else:
            yield data.decode('ascii', 'replace')


def table_rows(text, wanted):
    """(table, {column: value}) for the D rows of the wanted MMS tables."""
    cols = {}
    for line in text.splitlines():
        if line.startswith('I,'):
            p = next(csv.reader([line]))
            if p[2] in wanted:
                cols[p[2]] = {c: i for i, c in enumerate(p)}
        elif line.startswith('D,'):
            t = line.split(',', 3)[2]  # cheap check before parsing the whole line
            if t in cols:
                p = next(csv.reader([line]))
                c = cols[t]
                yield t, {k: p[c[k]] for k in wanted[t] if k in c}


@functools.lru_cache(maxsize=4096)
def slot(stamp):
    """'2026/12/08 00:05:00' (interval end, AEST) -> ('2026-12-08', 0)."""
    t = dt.datetime.strptime(stamp.strip('"'), '%Y/%m/%d %H:%M:%S') - STEP
    return t.strftime('%Y-%m-%d'), (t.hour * 60 + t.minute) // 5


def num(s):
    try:
        return round(float(s), 2)
    except (TypeError, ValueError):
        return None


def blank():
    return [None] * STEPS


def parse_dispatch(texts, date, out):
    """Prices, demand and interconnector flows for `date` into out (lists of 288 by id)."""
    physical = set()  # (field, id, i) already set from an intervention (physical) run
    for text in texts:
        for table, r in table_rows(text, TABLES['dispatch']):
            d, i = slot(r['SETTLEMENTDATE'])
            if d != date:
                continue
            iv = r.get('INTERVENTION', '0') == '1'
            if table == 'PRICE':
                if not iv:  # the pricing run sets the price
                    out['price'].setdefault(r['REGIONID'], blank())[i] = num(r['RRP'])
                continue
            fields = (('demand', r.get('TOTALDEMAND')),) if table == 'REGIONSUM' else (
                ('flow', r.get('MWFLOW')), ('export', r.get('EXPORTLIMIT')), ('import', r.get('IMPORTLIMIT')))
            key = r['REGIONID'] if table == 'REGIONSUM' else r['INTERCONNECTORID']
            for field, value in fields:
                if not iv and (field, key, i) in physical:
                    continue
                out[field].setdefault(key, blank())[i] = num(value)
                if iv:
                    physical.add((field, key, i))


def parse_scada(texts, date, out):
    for text in texts:
        for _, r in table_rows(text, TABLES['scada']):
            d, i = slot(r['SETTLEMENTDATE'])
            if d == date:
                out['mw'].setdefault(r['DUID'], blank())[i] = num(r['SCADAVALUE'])


def parse_units(texts):
    """UIGF and semi-dispatch caps from UNIT_SOLUTION, by calendar day: {date: {'fc': {duid: [288]}, 'cap': ...}}."""
    days, physical = {}, set()
    for text in texts:
        for _, r in table_rows(text, TABLES['units']):
            if r.get('UIGF', '') == '':
                continue  # not a semi-scheduled unit
            d, i = slot(r['SETTLEMENTDATE'])
            iv = r.get('INTERVENTION', '0') == '1'
            key = (r['DUID'], d, i)
            if not iv and key in physical:
                continue
            if iv:
                physical.add(key)
            day = days.setdefault(d, {'fc': {}, 'cap': {}})
            day['fc'].setdefault(r['DUID'], blank())[i] = num(r['UIGF'])
            day['cap'].setdefault(r['DUID'], [0] * STEPS)[i] = 1 if r.get('SEMIDISPATCHCAP') == '1' else 0
    return days


PARSERS = {'dispatch': parse_dispatch, 'scada': parse_scada}
EMPTY = {
    'dispatch': lambda: {'price': {}, 'demand': {}, 'flow': {}, 'export': {}, 'import': {}},
    'scada': lambda: {'mw': {}},
}


def parse_prices(texts):
    """{date: {region: [288]}}: each region's price (RRP, $/MWh) from Public Prices reports (table
    DREGION). The pricing run (INTERVENTION 0) sets the price, also during an intervention."""
    out = {}
    for text in texts:
        cols = {}
        for line in text.splitlines():
            if line.startswith('I,DREGION,'):
                p = line.split(',')
                cols[p[3]] = {c: k for k, c in enumerate(p)}
            elif line.startswith('D,DREGION,'):
                p = line.split(',')  # no quoted commas in this table
                c = cols.get(p[3])
                if not c or p[c['INTERVENTION']] != '0':
                    continue
                date, i = slot(p[c['SETTLEMENTDATE']])
                out.setdefault(date, {}).setdefault(p[c['REGIONID']], blank())[i] = num(p[c['RRP']])
    return out


def filled(series_by_id):
    """Intervals with a value for any id."""
    return sum(1 for i in range(STEPS) if any(v[i] is not None for v in series_by_id.values()))


# ---------- Cache ----------

class Cache:
    def __init__(self, root):
        self.root = root
        self.locks = {}
        self.guard = threading.Lock()

    def path(self, name):
        return os.path.join(self.root, f'{name}.json')

    def load(self, name):
        try:
            with open(self.path(name), encoding='utf-8') as f:
                return json.load(f)
        except (OSError, ValueError):
            return None

    def save(self, name, obj):
        os.makedirs(self.root, exist_ok=True)
        tmp = self.path(name) + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(obj, f, separators=(',', ':'))
        os.replace(tmp, self.path(name))

    def lock(self, name):
        with self.guard:
            return self.locks.setdefault(name, threading.Lock())


# ---------- Sources ----------

def today_aest():
    return dt.datetime.now(AEST).date()


def stamp_of(name):
    m = re.search(r'_(\d{12})_', name)
    return m.group(1) if m else None


class Aemo:
    def __init__(self, cache_dir, workers=4):
        self.cache = Cache(cache_dir)
        self.pool = ThreadPoolExecutor(max_workers=workers)

    def interval_source(self, kind, date):
        """Dispatch or SCADA data for one day: the daily archive if there is one, else the 5-minute files."""
        name = f'{kind}-{date}'
        with self.cache.lock(name):
            cached = self.cache.load(name)
            if cached and (cached['final'] or time.time() - cached['checked'] < REFRESH_S):
                return cached
            src = INTERVAL[kind]
            data = cached or {**EMPTY[kind](), 'files': [], 'final': False, 'checked': 0}
            day = dt.date.fromisoformat(date)

            if day < today_aest() and not data['files']:
                ymd = date.replace('-', '')
                blob = fetch(f'{NEMWEB}/Archive/{src["folder"]}/{src["prefix"]}{ymd}.zip', timeout=300)
                if blob:
                    data = {**EMPTY[kind](), 'files': [], 'final': True, 'checked': time.time(), 'source': 'archive'}
                    PARSERS[kind](csv_texts(blob), date, data)
                    self.cache.save(name, data)
                    return data

            # 5-minute files whose interval falls on this day: ends from 00:05 to 24:00.
            first = dt.datetime.combine(day, dt.time(0, 5)).strftime('%Y%m%d%H%M')
            last = dt.datetime.combine(day + dt.timedelta(days=1), dt.time(0, 0)).strftime('%Y%m%d%H%M')
            names = [n for n in listing(src['folder'])
                     if n.upper().startswith(src['prefix']) and first <= (stamp_of(n) or '') <= last]
            done = set(data['files'])
            todo = [n for n in names if n not in done]
            data['failed'] = 0
            if todo:
                results = list(self.pool.map(lambda n: try_fetch(f'{NEMWEB}/Current/{src["folder"]}/{n}'), todo))
                got = [(n, blob) for n, (blob, err) in zip(todo, results) if blob]
                errors = [err for blob, err in results if err]
                if errors and not got and not data['files']:
                    raise errors[0]
                PARSERS[kind]((t for _, blob in got for t in csv_texts(blob)), date, data)
                data['files'] += [n for n, _ in got]  # failed files are tried again on the next refresh
                data['failed'] = len(errors)
            key = 'price' if kind == 'dispatch' else 'mw'
            data['final'] = filled(data[key]) == STEPS
            data['checked'] = time.time()
            data['source'] = 'current'
            self.cache.save(name, data)
            return data

    def trading_day_units(self, trading_day):
        """UIGF etc. from one Next Day Dispatch file, or None when it isn't published (yet, or any more)."""
        name = f'units-{trading_day}'
        with self.cache.lock(name):
            cached = self.cache.load(name)
            if cached:
                return cached
            ymd = trading_day.replace('-', '')
            files = [n for n in listing(NEXT_DAY['folder']) if n.upper().startswith(f'{NEXT_DAY["prefix"]}{ymd}_')]
            if not files:
                return None
            blob = fetch(f'{NEMWEB}/Current/{NEXT_DAY["folder"]}/{files[-1]}', timeout=300)
            if not blob:
                return None
            data = {'days': parse_units(csv_texts(blob))}
            self.cache.save(name, data)
            return data

    def output_day(self, date):
        """Each semi-scheduled unit's SCADA output for one day, for measuring predictability:
        {'units': {duid: [288]}, 'fc': {duid: [288]}, 'capped': {duid: '0110...'}, 'caps': n,
        'final': bool}. `fc` is AEMO's forecast (UIGF), to compare forecast errors over the same
        window. `capped` marks the intervals where dispatch capped the unit below its forecast
        (SEMIDISPATCHCAP), when output reflects the market rather than the weather; units never
        capped are left out. `caps` is how many of the day's two trading days had caps published
        (0-2)."""
        name = f'output-{date}'
        with self.cache.lock(name):
            cached = self.cache.load(name)
            if cached and 'fc' in cached:  # days cached before forecasts were added are rebuilt (from cache)
                return cached
            day = dt.date.fromisoformat(date)
            if day >= today_aest():
                return {'units': {}, 'fc': {}, 'capped': {}, 'caps': 0, 'final': False}
            scada = self.interval_source('scada', date)
            caps, fcs, known = {}, {}, 0
            for td in (day - dt.timedelta(days=1), day):
                units = self.trading_day_units(td.isoformat())
                if units is None:
                    continue
                known += 1
                part = units['days'].get(date, {})
                for duid, values in part.get('cap', {}).items():
                    merged = caps.setdefault(duid, [0] * STEPS)
                    for i, v in enumerate(values):
                        if v:
                            merged[i] = 1
                for duid, values in part.get('fc', {}).items():
                    merged = fcs.setdefault(duid, blank())
                    for i, v in enumerate(values):
                        if v is not None:
                            merged[i] = v
            semi = set(caps)  # units with a UIGF, i.e. semi-scheduled; all units if no caps were published
            out = {duid: mw for duid, mw in scada['mw'].items() if not semi or duid in semi}
            capped = {duid: ''.join(map(str, c)) for duid, c in caps.items() if duid in out and any(c)}
            fc = {duid: f for duid, f in fcs.items() if duid in out}
            data = {'units': out, 'fc': fc, 'capped': capped, 'caps': known,
                    'final': bool(scada['final']) and known == 2}
            if data['final']:
                self.cache.save(name, data)
            return data

    def trading_day_prices(self, trading_day):
        """Each region's price for one trading day (04:05 to 04:00): {'days': {date: {region: [288]}}},
        or None when it isn't published (yet, or any more). The last ~60 days are daily files;
        older ones come from the month's archive, which is unpacked into the cache a day at a time."""
        name = f'prices-{trading_day}'
        cached = self.cache.load(name)
        if cached:
            return cached
        ymd = trading_day.replace('-', '')
        files = [n for n in listing(PRICES['folder']) if n.upper().startswith(f'{PRICES["prefix"]}{ymd}0000_')]
        if files:
            with self.cache.lock(name):
                cached = self.cache.load(name)
                if cached:
                    return cached
                blob = fetch(f'{NEMWEB}/Current/{PRICES["folder"]}/{files[-1]}')
                if not blob:
                    return None
                data = {'days': parse_prices(csv_texts(blob))}
                self.cache.save(name, data)
                return data
        month = trading_day[:7]
        with self.cache.lock(f'prices-month-{month}'):  # one download per month, however many days ask
            cached = self.cache.load(name)
            if cached:
                return cached
            blob = fetch(f'{NEMWEB}/Archive/{PRICES["folder"]}/{PRICES["prefix"]}{month.replace("-", "")}01.zip', timeout=300)
            if not blob:
                return None
            z = zipfile.ZipFile(io.BytesIO(blob))
            for inner in z.namelist():
                m = re.match(r'PUBLIC_PRICES_(\d{4})(\d{2})(\d{2})0000_', os.path.basename(inner).upper())
                if m:
                    self.cache.save(f'prices-{m[1]}-{m[2]}-{m[3]}', {'days': parse_prices(csv_texts(z.read(inner)))})
            return self.cache.load(name)

    def prices_day(self, date):
        """Each region's 5-minute price for a finished calendar day, {region: [288]} with gaps None,
        from the two trading days it spans. {} for today and later."""
        day = dt.date.fromisoformat(date)
        out = {}
        if day >= today_aest():
            return out
        for td in (day - dt.timedelta(days=1), day):
            data = self.trading_day_prices(td.isoformat()) or {}
            for region, values in data.get('days', {}).get(date, {}).items():
                merged = out.setdefault(region, blank())
                for i, v in enumerate(values):
                    if v is not None:
                        merged[i] = v
        return out

    def day(self, date, duids):
        day = dt.date.fromisoformat(date)
        today = today_aest()
        notes = []
        out = {'date': date, 'regions': {}, 'interconnectors': {}, 'units': {},
               'have': {'dispatch': 0, 'scada': 0, 'forecast': 0}, 'complete': False, 'notes': notes}
        if day > today:
            notes.append('AEMO data only exists for days that have started.')
            return out

        disp = self.interval_source('dispatch', date)
        scada = self.interval_source('scada', date)

        # A calendar day spans two trading days: the one before (to 04:00) and its own (from 04:05).
        fc, cap = {}, {}
        missing = []
        for td in (day - dt.timedelta(days=1), day):
            units = self.trading_day_units(td.isoformat())
            if units is None:
                missing.append(td)
                continue
            part = units['days'].get(date, {})
            for duid, values in part.get('fc', {}).items():
                merged = fc.setdefault(duid, blank())
                for i, v in enumerate(values):
                    if v is not None:
                        merged[i] = v
            for duid, values in part.get('cap', {}).items():
                merged = cap.setdefault(duid, [0] * STEPS)
                for i, v in enumerate(values):
                    merged[i] = merged[i] or v
        if missing:
            recent = [td for td in missing if td >= today - dt.timedelta(days=1)]
            if recent:
                notes.append('AEMO publishes unit forecasts (UIGF) the morning after each trading day '
                             '(04:00 to 04:00), so part of this day has none yet.')
            if len(recent) < len(missing):
                notes.append('Unit forecasts older than about 13 months are only in AEMO’s monthly archive, '
                             'which this server doesn’t download.')

        for region, prices in disp['price'].items():
            out['regions'][region] = {'price': prices, 'demand': disp['demand'].get(region, blank())}
        for ic, flow in disp['flow'].items():
            out['interconnectors'][ic] = {'flow': flow, 'export': disp['export'].get(ic, blank()),
                                          'import': disp['import'].get(ic, blank())}
        for duid in duids:
            mw, f = scada['mw'].get(duid), fc.get(duid)
            if mw or f:
                out['units'][duid] = {'mw': mw or blank(), 'fc': f or blank(), 'capped': cap.get(duid, [0] * STEPS)}

        failed = disp.get('failed', 0) + scada.get('failed', 0)
        if failed:
            notes.append(f'{failed} five-minute files couldn’t be downloaded from NEMWEB just now; '
                         'they’re retried in a few minutes.')
        out['have'] = {
            'dispatch': filled(disp['price']),
            'scada': filled(scada['mw']),
            'forecast': filled(fc),
        }
        if not out['have']['dispatch'] and day < today - dt.timedelta(days=2):
            notes.append('AEMO’s daily dispatch archive on NEMWEB goes back about a year; this day is older.')
        out['complete'] = day < today and disp['final'] and scada['final'] and not missing
        return out
