"""Stop-to-stop travel times, from the stops the feed says each bus has passed.

Since 9 December 2026 every fix carries `last_stop`, how many stops of its direction the bus has
passed, and `stop_id`, the stop it is heading for (stop_order = last_stop + 2). When `last_stop`
goes up by one the bus has just passed a stop, so the time between two such moments on
neighbouring stops is one segment's travel time, dwell at the first stop included.

Run: python segments.py OUT_DIR [ROOT] [FIRST_DAY] [LAST_DAY]
ROOT defaults to the public archive; days default to 2026-12-09 through yesterday in Colombo.
"""

import datetime
import json
import os
import sys

import duckdb

PUBLIC_ROOT = "https://data.metro.manasa.ai"
FIRST_DAY_WITH_STOPS = "2026-12-09"
COLOMBO = datetime.timezone(datetime.timedelta(hours=5, minutes=30))
COLOMBO_OFFSET_MS = 19_800_000
# Fixes come every ~10 s; a wider step leaves too much doubt about when the stop was passed.
MAX_STEP_MS = 60_000
# A bus silent this long between two stops may have broken down, parked or lost the feed.
MAX_SILENCE_MS = 120_000
MAX_SEGMENT_MS = 30 * 60_000


def text(value):
    return "'" + value.replace("'", "''") + "'"


def day_url(root, day):
    path = f"{root}/fixes/date={day}/fixes.parquet"
    # The edge keeps 404s, so public files are asked for under the version the catalog uses.
    return f"{path}?v=1" if root.startswith(("http://", "https://")) else path


def existing_days(con, root, days):
    found = []
    for day in days:
        try:
            con.execute(f"SELECT 1 FROM parquet_schema({text(day_url(root, day))}) LIMIT 1")
            found.append(day)
        except duckdb.Error:
            pass
    return found


def holidays(con, root):
    """Public holidays from the published reference; none when it can't be read."""
    try:
        manifest = json.loads(con.execute(f"SELECT content FROM read_text({text(f'{root}/reference/manifest.json')})").fetchone()[0])
        key = manifest["files"]["occasions"]
        occasions = json.loads(con.execute(f"SELECT content FROM read_text({text(f'{root}/{key}')})").fetchone()[0])
    except (duckdb.Error, KeyError, ValueError):
        return set()
    return {item["date"] for item in occasions if item["kind"] != "newYearsEve"}


def load(con, root, days):
    urls = ", ".join(text(day_url(root, day)) for day in days)
    con.execute(
        f"""CREATE OR REPLACE TABLE fixes AS
            SELECT bus_id, direction_id, last_stop, coalesce(reported_at, received_at) AS at_ms
            FROM read_parquet([{urls}], hive_partitioning = false, union_by_name = true)
            WHERE last_stop IS NOT NULL AND direction_id IS NOT NULL"""
    )
    con.execute(f"CREATE OR REPLACE TABLE stops AS SELECT * FROM read_parquet({text(f'{root}/reference/stops.parquet')})")


def build(con, holiday_dates):
    con.execute(
        f"""CREATE OR REPLACE TABLE passes AS
            WITH stepped AS (
              SELECT *,
                     lag(last_stop) OVER bus AS prev_stop,
                     lag(direction_id) OVER bus AS prev_direction,
                     lag(at_ms) OVER bus AS prev_ms
              FROM fixes WINDOW bus AS (PARTITION BY bus_id ORDER BY at_ms)
            ), counted AS (
              SELECT *, sum((at_ms - prev_ms > {MAX_SILENCE_MS})::INT) OVER (
                       PARTITION BY bus_id ORDER BY at_ms ROWS UNBOUNDED PRECEDING) AS silences
              FROM stepped
            )
            SELECT bus_id, direction_id, last_stop + 1 AS stop_order,
                   (prev_ms + at_ms) // 2 AS passed_ms, silences
            FROM counted
            WHERE direction_id = prev_direction AND last_stop = prev_stop + 1
              AND at_ms - prev_ms <= {MAX_STEP_MS}"""
    )
    con.execute("CREATE OR REPLACE TABLE holidays (day DATE)")
    if holiday_dates:
        con.executemany("INSERT INTO holidays VALUES (?)", [[day] for day in sorted(holiday_dates)])
    con.execute(
        f"""CREATE OR REPLACE TABLE segment_runs AS
            WITH paired AS (
              SELECT *,
                     lead(stop_order) OVER bus AS next_order,
                     lead(direction_id) OVER bus AS next_direction,
                     lead(passed_ms) OVER bus AS next_ms,
                     lead(silences) OVER bus AS next_silences
              FROM passes WINDOW bus AS (PARTITION BY bus_id ORDER BY passed_ms)
            ), runs AS (
              SELECT bus_id, direction_id, stop_order AS from_order, next_order AS to_order,
                     make_timestamp((passed_ms + {COLOMBO_OFFSET_MS}) * 1000) AS left_at,
                     (next_ms - passed_ms) / 1000.0 AS seconds
              FROM paired
              WHERE next_direction = direction_id AND next_order = stop_order + 1
                AND next_silences = silences AND next_ms - passed_ms <= {MAX_SEGMENT_MS}
            )
            SELECT a.route_code, r.direction_id, r.bus_id,
                   r.from_order, a.stop_code AS from_code, a.name AS from_name,
                   r.to_order, b.stop_code AS to_code, b.name AS to_name,
                   r.left_at, r.left_at::DATE AS day, hour(r.left_at) AS hour,
                   CASE WHEN r.left_at::DATE IN (SELECT day FROM holidays) THEN 'holiday'
                        WHEN dayofweek(r.left_at) = 0 THEN 'sunday'
                        WHEN dayofweek(r.left_at) = 6 THEN 'saturday'
                        ELSE 'weekday' END AS days,
                   r.seconds,
                   round(6371000 * 2 * asin(sqrt(
                     pow(sin(radians(b.lat - a.lat) / 2), 2) +
                     cos(radians(a.lat)) * cos(radians(b.lat)) * pow(sin(radians(b.lng - a.lng) / 2), 2)))) AS straight_m
            FROM runs r
            JOIN stops a ON a.direction_id = r.direction_id AND a.stop_order = r.from_order
            JOIN stops b ON b.direction_id = r.direction_id AND b.stop_order = r.to_order"""
    )
    con.execute(
        """CREATE OR REPLACE TABLE segment_times AS
           SELECT route_code, direction_id, from_order, from_code, from_name, to_order, to_code, to_name,
                  days, hour, any_value(straight_m) AS straight_m,
                  count(*) AS runs, count(DISTINCT day) AS dates,
                  round(quantile_cont(seconds, 0.1)) AS p10_s,
                  round(median(seconds)) AS median_s,
                  round(quantile_cont(seconds, 0.9)) AS p90_s
           FROM segment_runs
           GROUP BY ALL
           ORDER BY route_code, direction_id, from_order, days, hour"""
    )


def write(con, out_dir):
    os.makedirs(out_dir, exist_ok=True)
    for table in ("segment_runs", "segment_times"):
        con.execute(f"COPY {table} TO {text(os.path.join(out_dir, table + '.parquet'))} (FORMAT parquet, COMPRESSION zstd)")


def main():
    out_dir = sys.argv[1]
    root = sys.argv[2] if len(sys.argv) > 2 else PUBLIC_ROOT
    yesterday = (datetime.datetime.now(COLOMBO).date() - datetime.timedelta(days=1)).isoformat()
    first = datetime.date.fromisoformat(sys.argv[3] if len(sys.argv) > 3 else FIRST_DAY_WITH_STOPS)
    last = datetime.date.fromisoformat(sys.argv[4] if len(sys.argv) > 4 else yesterday)
    wanted = [(first + datetime.timedelta(days=n)).isoformat() for n in range((last - first).days + 1)]

    con = duckdb.connect()
    if root.startswith(("http://", "https://")):
        con.execute("INSTALL httpfs; LOAD httpfs;")
    days = existing_days(con, root, wanted)
    if not days:
        print("segments: no archived days in range", flush=True)
        return
    load(con, root, days)
    build(con, holidays(con, root))
    write(con, out_dir)
    runs, segments = con.execute("SELECT count(*), count(DISTINCT (direction_id, from_order)) FROM segment_runs").fetchone()
    print(f"segments: {runs} runs over {segments} segments from {len(days)} days ({days[0]} to {days[-1]})", flush=True)


if __name__ == "__main__":
    main()
