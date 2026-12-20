"""Finds when buses pass two checkpoints and sums up how long the ride between them takes.

A passage is a bus crossing a line drawn over the road at a stop, worked out from its
position reports alone. It says nothing about whether anyone could board.
"""

import dataclasses
import datetime
import json
import os
import statistics


@dataclasses.dataclass(frozen=True)
class Checkpoint:
    stop_code: str
    stop_id: str
    name: str
    lat: float
    lng: float
    bearing: float


@dataclasses.dataclass(frozen=True)
class Pair:
    route: str
    direction_id: str
    start: Checkpoint
    end: Checkpoint


# One stretch to begin with: straight road at both ends, and no loop or terminal between them.
PAIRS = [
    Pair(
        "CM01",
        "401ccb91-2269-471d-877c-1af77d98dba3",
        Checkpoint("MCC5", "6d168504-c5c9-440c-b400-ade6791c3b05", "Pannipitiya", 6.84614, 79.94917, -79),
        Checkpoint("MCC97", "7af8478d-bd9b-4c96-9a1c-b518cf6ca16d", "Wijerama", 6.911501, 79.868378, -88),
    ),
]

# Days worked out by an older version of this file are worked out again.
VERSION = 1
COLOMBO_OFFSET_S = 19_800
HOUR_S = 3600

REACH_M = 400
# Wider than the road and its GPS scatter, narrower than the gap to the next parallel street.
SIDE_M = 60
CLEAR_M = 100
CLEAR_S = 900
MAX_STEP_S = 60
REPEAT_S = 1200
MAX_RIDE_S = 3 * 3600
# A longer silence on the way could hide a break or a swapped bus.
MAX_SILENCE_S = 600


def number(value):
    return repr(float(value))


def text(value):
    return "'" + value.replace("'", "''") + "'"


def passages_sql(fixes, direction_id, point):
    """One row per pass of `point`: day, bus_id and the moment (epoch seconds) it crossed."""
    return f"""
      WITH near AS (
        SELECT bus_id, seen,
               (lat - {number(point.lat)}) * 111195 AS north,
               (lng - {number(point.lng)}) * 111195 * cos(radians({number(point.lat)})) AS east
        FROM {fixes}
        WHERE direction_id = {text(direction_id)} 
          AND abs(lat - {number(point.lat)}) < {REACH_M / 111195}
          AND abs(lng - {number(point.lng)}) < {REACH_M / 110000}
      ), turned AS (
        SELECT bus_id, seen,
               north * cos(radians({number(point.bearing)})) + east * sin(radians({number(point.bearing)})) AS along,
               east * cos(radians({number(point.bearing)})) - north * sin(radians({number(point.bearing)})) AS aside
        FROM near
      ), steps AS (
        SELECT *, lag(seen) OVER bus AS seen0, lag(along) OVER bus AS along0, lag(aside) OVER bus AS aside0,
               min(along) OVER (bus RANGE BETWEEN {CLEAR_S} PRECEDING AND CURRENT ROW) AS came_from,
               max(along) OVER (bus RANGE BETWEEN CURRENT ROW AND {CLEAR_S} FOLLOWING) AS went_to
        FROM turned WINDOW bus AS (PARTITION BY bus_id ORDER BY seen)
      ), crossings AS (
        SELECT bus_id, seen0 + (seen - seen0) * (-along0 / (along - along0)) AS crossed_at
        FROM steps
        WHERE along0 < 0 AND along >= 0 AND seen - seen0 <= {MAX_STEP_S}
          AND abs(aside0 + (aside - aside0) * (-along0 / (along - along0))) <= {SIDE_M}
          AND came_from <= -{CLEAR_M} AND went_to >= {CLEAR_M}
      )
      -- A bus waiting on the line drifts back and forth over it; only the last crossing is it leaving.
      SELECT bus_id, crossed_at FROM crossings
      QUALIFY coalesce(lead(crossed_at) OVER (PARTITION BY bus_id ORDER BY crossed_at) - crossed_at, {REPEAT_S} + 1) > {REPEAT_S}
    """


def load_reports(con, source):
    # A position repeated to the last digit is a stuck receiver, not a bus standing still.
    con.execute(
        f"""CREATE OR REPLACE TEMP TABLE reports AS
        SELECT bus_id, direction_id, lat, lng, reported_at / 1000.0 AS seen
        FROM {source} WHERE reported_at IS NOT NULL AND lat IS NOT NULL AND lng IS NOT NULL
        QUALIFY (lat, lng) IS DISTINCT FROM lag((lat, lng)) OVER (PARTITION BY bus_id ORDER BY reported_at)"""
    )


def find_rides(con, pair):
    """Every pass of the start, with how long the bus took to reach the end or why that isn't known."""
    con.execute(f"CREATE OR REPLACE TEMP TABLE starts AS {passages_sql('reports', pair.direction_id, pair.start)}")
    con.execute(f"CREATE OR REPLACE TEMP TABLE ends AS {passages_sql('reports', pair.direction_id, pair.end)}")
    rows = con.execute(
        f"""
        WITH runs AS (
          SELECT s.bus_id, s.crossed_at AS left_at, min(e.crossed_at) AS reached_at
          FROM (SELECT *, lead(crossed_at) OVER (PARTITION BY bus_id ORDER BY crossed_at) AS next_start FROM starts) s
          LEFT JOIN ends e ON e.bus_id = s.bus_id AND e.crossed_at > s.crossed_at
            AND e.crossed_at < coalesce(s.next_start, 'infinity'::DOUBLE)
            AND e.crossed_at - s.crossed_at <= {MAX_RIDE_S}
          GROUP BY ALL
        ), gaps AS (
          SELECT *, seen - lag(seen) OVER (PARTITION BY bus_id ORDER BY seen) AS silence FROM reports
        )
        SELECT runs.left_at, runs.reached_at - runs.left_at, max(g.silence),
               count(*) FILTER (WHERE g.direction_id IS DISTINCT FROM {text(pair.direction_id)})
        FROM runs LEFT JOIN gaps g ON g.bus_id = runs.bus_id AND g.seen > runs.left_at AND g.seen <= runs.reached_at
        GROUP BY runs.bus_id, runs.left_at, runs.reached_at ORDER BY runs.left_at
        """
    ).fetchall()
    return [
        (left, ride, "ride")
        if ride is not None and silence <= MAX_SILENCE_S and not astray
        else (left, None, "unfinished" if ride is None else "silent" if silence > MAX_SILENCE_S else "off route")
        for left, ride, silence, astray in rows
    ]


def whole_day(con):
    """Whether the archive heard the fleet from morning to evening, so a quiet spell is the service's own."""
    first, last, silence = con.execute(
        """SELECT min(seen), max(seen), max(gap) FROM (
             SELECT seen, seen - lag(seen) OVER (ORDER BY seen) AS gap FROM reports
             WHERE (seen + ?) % 86400 BETWEEN 6 * 3600 AND 19 * 3600)""",
        [COLOMBO_OFFSET_S],
    ).fetchone()
    if first is None:
        return False
    clock = lambda seen: (seen + COLOMBO_OFFSET_S) % 86400 / HOUR_S
    return clock(first) < 6.25 and clock(last) > 18.75 and silence <= 900


def day_class(day, holidays):
    if day in holidays:
        return "holiday"
    weekday = datetime.date.fromisoformat(day).weekday()
    return "weekday" if weekday < 5 else "saturday" if weekday == 5 else "sunday"


def quantile(values, share):
    """Linear between neighbours, as in DuckDB's quantile_cont."""
    ordered = sorted(values)
    place = (len(ordered) - 1) * share
    low = int(place)
    high = min(low + 1, len(ordered) - 1)
    return ordered[low] + (ordered[high] - ordered[low]) * (place - low)


MIN_RIDES = 30
MIN_DAYS = 5
STEADY_MIN = 10
BASELINE_DAYS = 56


def minutes(value):
    return round(value / 60, 1)


def summarise(days, holidays):
    """Usual ride times by kind of day and hour of leaving, from `{day: {"whole": bool, "rides": [...]}}`.

    Each hour uses the narrowest span of hours around it with enough rides; one without is left out.
    """
    kinds = {}
    for day, found in days.items():
        if found["whole"]:
            kinds.setdefault(day_class(day, holidays), {})[day] = found["rides"]
    hours = []
    for kind, by_day in sorted(kinds.items()):
        placed = []
        for day, rows in by_day.items():
            starts = [left for left, _, _ in rows]
            for index, (left, ride, outcome) in enumerate(rows):
                clock = (left + COLOMBO_OFFSET_S) % 86400 / HOUR_S
                headway = starts[index + 1] - left if index + 1 < len(starts) else None
                placed.append((day, clock, ride, outcome, headway))
        for hour in range(24):
            for around in (0, 1):
                start, end = hour - around, hour + around + 1
                inside = [row for row in placed if start <= row[1] < end]
                rides = [ride for _, _, ride, outcome, _ in inside if outcome == "ride"]
                ridden = {day for day, _, _, outcome, _ in inside if outcome == "ride"}
                if len(rides) < MIN_RIDES or len(ridden) < MIN_DAYS:
                    continue
                median = statistics.median(rides)
                headways = [gap for *_, gap in inside if gap is not None]
                hours.append({
                    "days": kind, "hour": hour, "from": max(start, 0), "to": min(end, 24),
                    "dates": len(ridden), "rides": len(rides), "left_out": len(inside) - len(rides),
                    "median": minutes(median), "p10": minutes(quantile(rides, 0.1)), "p90": minutes(quantile(rides, 0.9)),
                    "steady": sum(abs(ride - median) <= STEADY_MIN * 60 for ride in rides),
                    "gap_median": minutes(statistics.median(headways)) if headways else None,
                    "gap_p90": minutes(quantile(headways, 0.9)) if headways else None,
                })
                break
    return hours


def holidays_from(con, root, files):
    """Public holidays from the published reference; none when it can't be read."""
    manifest = f"{root}/reference/manifest.json"
    if not files(con, manifest):
        return None
    listed = json.loads(con.execute(f"SELECT content FROM read_text({text(manifest)})").fetchone()[0])
    key = listed.get("files", {}).get("occasions")
    if not key:
        return None
    occasions = json.loads(con.execute(f"SELECT content FROM read_text({text(f'{root}/{key}')})").fetchone()[0])
    return {item["date"] for item in occasions if item["kind"] != "newYearsEve"}


def day_result(con, source):
    load_reports(con, source)
    return {
        "whole": whole_day(con),
        "pairs": [[list(row) for row in find_rides(con, pair)] for pair in PAIRS],
    }


def update(con, root, done, today, today_file, files, upload):
    """Works out finished days once, then publishes `stats/rides.json`. Neither file names a vehicle."""
    folder = f"{root}/stats/rides/v{VERSION}"
    known = {os.path.basename(path)[:10] for path in files(con, f"{folder}/*.json")}
    oldest = (datetime.date.fromisoformat(today) - datetime.timedelta(days=BASELINE_DAYS)).isoformat()
    wanted = sorted(day for day in done if oldest <= day < today)
    results = {}
    for day in wanted:
        path = f"{folder}/{day}.json"
        if day in known:
            results[day] = json.loads(con.execute(f"SELECT content FROM read_text({text(path)})").fetchone()[0])
            continue
        results[day] = day_result(con, f"read_parquet({text(f'{root}/fixes/date={day}/fixes.parquet')}, hive_partitioning = false)")
        upload(f"stats/rides/v{VERSION}/{day}.json", json.dumps(results[day]))
    holidays = holidays_from(con, root, files)
    if holidays is None:
        print("rides: no holiday list, so nothing published", flush=True)
        return
    recent = day_result(con, f"read_parquet({text(today_file)}, hive_partitioning = false)") if today_file else None
    heard = con.execute("SELECT max(seen) FROM reports").fetchone()[0] if today_file else None
    pairs = []
    for index, pair in enumerate(PAIRS):
        days = {day: {"whole": found["whole"], "rides": found["pairs"][index]} for day, found in results.items()}
        pairs.append({
            "route_code": pair.route, "direction_id": pair.direction_id,
            "from": {"stop_id": pair.start.stop_id, "stop_code": pair.start.stop_code, "name": pair.start.name},
            "to": {"stop_id": pair.end.stop_id, "stop_code": pair.end.stop_code, "name": pair.end.name},
            "usual": summarise(days, holidays),
            "recent": [
                {"left_at": round(left * 1000), "minutes": minutes(ride)}
                for left, ride, outcome in (recent["pairs"][index] if recent else [])
                if outcome == "ride" and left + ride > heard - 2 * HOUR_S
            ],
        })
    used = [day for day in wanted if results[day]["whole"]]
    summary = {
        "schema": 1, "since": used[0] if used else None, "through": used[-1] if used else None,
        "today": {"date": today, "days": day_class(today, holidays), "heard_at": heard and round(heard * 1000)},
        "pairs": pairs,
    }
    upload("stats/rides.json", json.dumps(summary))
    print(f"rides: {len(used)} whole days of {len(wanted)}", flush=True)
