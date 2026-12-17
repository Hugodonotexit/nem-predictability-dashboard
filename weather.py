"""Weather for one market day from Open-Meteo (https://open-meteo.com), for the live dashboard's
Sun / Wind layers and each site's irradiance and wind. Used by server.py at /api/weather?date=.

    Weather(cache_dir).day(date, points) -> {
      "date": "2026-12-08",
      "source": "forecast" | "historical-forecast",   which Open-Meteo API it came from
      "final": bool,          a past day that won't change (fetched once); otherwise refreshed
      "fetched": "2026-12-08T09:12:00+10:00",
      "step": 60,             minutes between values
      "values": {key: {"ghi": [24], "wind": [24]}},   for each point asked for, by its key
    }

    points: [(key, lon, lat)], e.g. sites and grid cells. Value k is at 00:00 + k h AEST: "ghi" is
    shortwave radiation (W/m², the mean over the hour up to then), "wind" the wind speed at 80 m
    (m/s) at that moment. Gaps are null.

Open-Meteo's forecast API covers the last ~3 months to ~2 weeks ahead; older days come from its
historical forecast API (from 2017). Both are its "best match" of the national weather models,
hourly. (Open-Meteo also serves 15-minute values, but over Australia they are interpolated from
the hourly models, and take three times as long to download.) No key. The free API is for
non-commercial use only: 10,000 calls a day, 5,000 an hour, 600 a minute, where each location
counts as one call for up to two weeks of data. So a day is fetched with the rest of its
fortnight (counted from 1 Jan 2017): every site and 1° grid cell for a fortnight is about 550
calls, and the 600-a-minute limit allows one fortnight a minute.

Fortnights are cached in cache/weather/. One that's all in the past (three or more days ago) is
fetched once; a newer one is fetched again when its copy is older than REFRESH_S.
"""

import collections
import datetime as dt
import json
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor

import aemo

FORECAST_URL = 'https://api.open-meteo.com/v1/forecast'
HISTORICAL_URL = 'https://historical-forecast-api.open-meteo.com/v1/forecast'
FORECAST_DAYS_BACK = 80   # the forecast API reaches ~92 days back; older days use the historical API
FIRST_DATE = dt.date(2017, 1, 1)
LAST_DAYS_AHEAD = 15
FINAL_AFTER_DAYS = 3      # a day this many days ago or more is final
REFRESH_S = 6 * 3600      # how old an unfinished fortnight's copy may get (the models run every 6 hours)
BLOCK_DAYS = 14           # days per request: up to 14 count as one call per location
BATCH = 50                # locations per request
WORKERS = 3               # requests at once; Open-Meteo refuses too many concurrent ones
PER_MINUTE = 580          # calls; Open-Meteo allows 600 a minute
PER_HOUR = 4500           # and 5,000 an hour
STEP_MIN = 60
STEPS = 24 * 60 // STEP_MIN   # values per day
PARAMS = {
    'hourly': 'shortwave_radiation,wind_speed_80m',
    'wind_speed_unit': 'ms',
    'timezone': 'Australia/Brisbane',   # AEST all year, the NEM's market time
}
FIELDS = {'ghi': ('shortwave_radiation', 0), 'wind': ('wind_speed_80m', 1)}   # name, decimals


class WeatherError(Exception):
    pass


class Pace:
    """Keeps calls under the per-minute and per-hour limits, waiting when the next batch would pass one.
    After Open-Meteo refuses for its hourly or daily limit, fails fast until `blocked` has passed."""

    def __init__(self):
        self.sent = collections.deque()   # (time, calls)
        self.lock = threading.Lock()
        self.blocked = (0.0, '')          # (monotonic time until, why)

    def block(self, seconds, why):
        with self.lock:
            self.blocked = (time.monotonic() + seconds, why)

    def wait(self, n):
        while True:
            with self.lock:
                now = time.monotonic()
                if now < self.blocked[0]:
                    raise WeatherError(self.blocked[1])
                while self.sent and now - self.sent[0][0] > 3600:
                    self.sent.popleft()
                hour = sum(c for _, c in self.sent)
                minute = sum(c for t, c in self.sent if now - t <= 60)
                if hour + n > PER_HOUR:
                    raise WeatherError(f'{hour:,} Open-Meteo calls in the last hour; its hourly limit is '
                                       '5,000, so weather is paused for a while')
                if minute + n <= PER_MINUTE:
                    self.sent.append((now, n))
                    return
                until = min(t for t, _ in self.sent if now - t <= 60) + 61 - now
            time.sleep(max(1.0, until))


PACE = Pace()


def fetch_batch(url, start, end, points):
    """[{field: [24 per day]}] from start to end (dates) for points [(key, lon, lat)], in order."""
    steps = STEPS * ((end - start).days + 1)
    params = dict(PARAMS, latitude=','.join(f'{p[2]:.3f}' for p in points),
                  longitude=','.join(f'{p[1]:.3f}' for p in points),
                  start_date=start.isoformat(), end_date=end.isoformat())
    req = urllib.request.Request(f'{url}?{urllib.parse.urlencode(params)}', headers={'User-Agent': aemo.UA})
    for attempt in range(4):
        try:
            with aemo.urlopen(req, 60) as res:
                body = json.loads(res.read())
            break
        except urllib.error.HTTPError as err:
            reason = ''
            try:
                reason = json.loads(err.read()).get('reason', '')
            except (ValueError, AttributeError):
                pass
            if err.code == 429:
                daily = 'Daily' in reason or 'Monthly' in reason
                if daily or 'Hourly' in reason:
                    why = (f'Open-Meteo\'s {"daily" if daily else "hourly"} request limit is used up '
                           f'({reason}); weather is paused for {"an hour" if daily else "15 minutes"}')
                    PACE.block(3600 if daily else 900, why)
                    raise WeatherError(why) from err
                if attempt < 3:
                    # "Minutely ... exceeded": wait out the minute; "Too many concurrent requests": a moment.
                    time.sleep(61 if 'Minutely' in reason else 3 * (attempt + 1))
                    continue
                raise WeatherError(f'Open-Meteo is busy ({reason or 429}); trying again shortly') from err
            if err.code >= 500 and attempt < 3:
                time.sleep(3 * (attempt + 1))
                continue
            raise WeatherError(f'Open-Meteo answered {err.code}: {reason or err.reason}') from err
        except (urllib.error.URLError, TimeoutError, OSError) as err:
            if attempt < 3:
                time.sleep(3 * (attempt + 1))
                continue
            raise WeatherError(f'Could not reach Open-Meteo: {getattr(err, "reason", err)}') from err
    rows = body if isinstance(body, list) else [body]
    if len(rows) != len(points):
        raise WeatherError(f'Open-Meteo sent {len(rows)} locations for {len(points)}')
    out = []
    for row in rows:
        m = row.get('hourly') or {}
        vals = {}
        for field, (name, decimals) in FIELDS.items():
            v = (m.get(name) or [])[:steps]
            v = [None if x is None else (round(x) if decimals == 0 else round(x, decimals)) for x in v]
            vals[field] = v + [None] * (steps - len(v))
        out.append(vals)
    return out


class Weather:
    def __init__(self, cache_dir):
        self.cache = aemo.Cache(cache_dir)
        self.pool = ThreadPoolExecutor(WORKERS)

    def day(self, date, points):
        day = dt.date.fromisoformat(date)
        today = aemo.today_aest()
        last = today + dt.timedelta(days=LAST_DAYS_AHEAD)
        if day < FIRST_DATE:
            raise WeatherError('Open-Meteo\'s weather starts in 2017')
        if day > last:
            raise WeatherError(f'Open-Meteo forecasts reach {LAST_DAYS_AHEAD} days ahead')
        start = FIRST_DATE + dt.timedelta(days=(day - FIRST_DATE).days // BLOCK_DAYS * BLOCK_DAYS)
        end = min(start + dt.timedelta(days=BLOCK_DAYS - 1), last)
        final = end <= today - dt.timedelta(days=FINAL_AFTER_DAYS)
        name = f'weather-{start.isoformat()}'
        with self.cache.lock(name):
            cached = self.cache.load(name)
            if not (cached and cached.get('step') == STEP_MIN and cached.get('end', '') >= date):
                cached = None   # missing, too short, or an older format
            fresh = cached and (cached.get('final') or time.time() - cached.get('at', 0) < REFRESH_S)
            have = cached['values'] if fresh else {}
            todo = [p for p in points if p[0] not in have]
            if not todo:
                return self.result(date, cached, points)
            use_forecast = start >= today - dt.timedelta(days=FORECAST_DAYS_BACK)
            url = FORECAST_URL if use_forecast else HISTORICAL_URL
            batches = [todo[k:k + BATCH] for k in range(0, len(todo), BATCH)]

            def run(batch):
                PACE.wait(len(batch))
                return fetch_batch(url, start, end, batch)

            try:
                got = list(self.pool.map(run, batches))
            except WeatherError:
                if cached:   # an older copy beats nothing
                    return dict(self.result(date, cached, points), stale=True)
                raise
            values = dict(have)
            for batch, rows in zip(batches, got):
                for p, row in zip(batch, rows):
                    values[p[0]] = row
            data = {
                'source': 'forecast' if use_forecast else 'historical-forecast',
                'step': STEP_MIN,
                'start': start.isoformat(),
                'end': end.isoformat(),
                'final': final,
                'at': cached['at'] if fresh else time.time(),
                'values': values,
            }
            self.cache.save(name, data)
            return self.result(date, data, points)

    @staticmethod
    def result(date, data, points):
        """The one day out of a cached fortnight."""
        values = data['values']
        k = (dt.date.fromisoformat(date) - dt.date.fromisoformat(data['start'])).days * STEPS
        today = aemo.today_aest()
        fetched = dt.datetime.fromtimestamp(data['at'], aemo.AEST).isoformat(timespec='minutes')
        return {
            'date': date, 'source': data['source'], 'fetched': fetched, 'step': STEP_MIN,
            'final': data['final'] or dt.date.fromisoformat(date) <= today - dt.timedelta(days=FINAL_AFTER_DAYS),
            'values': {p[0]: {f: v[f][k:k + STEPS] for f in FIELDS} for p in points
                       if (v := values.get(p[0]))},
        }
