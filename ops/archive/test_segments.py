"""Checks segment travel times against a small archive written by hand. Run: python test_segments.py"""

import datetime
import os
import tempfile

import duckdb

import segments

# 08:00 on Monday 2026-12-14 in Colombo.
T0 = int(datetime.datetime(2026, 12, 14, 8, tzinfo=segments.COLOMBO).timestamp() * 1000)
STEP = 10_000


def write_archive(root, fixes):
    con = duckdb.connect()
    folder = os.path.join(root, "fixes", "date=2026-12-14")
    os.makedirs(folder)
    con.execute("CREATE TABLE f (bus_id VARCHAR, direction_id VARCHAR, last_stop INT, reported_at BIGINT, received_at BIGINT)")
    con.executemany("INSERT INTO f VALUES (?, ?, ?, ?, ?)", [[bus, "d1", stop, at, at + 500] for bus, stop, at in fixes])
    con.execute(f"COPY f TO '{folder}/fixes.parquet' (FORMAT parquet)")
    os.makedirs(os.path.join(root, "reference"))
    con.execute(
        f"""COPY (SELECT 'CM01' AS route_code, 'd1' AS direction_id, n AS stop_order, 's' || n AS stop_id,
                         'C' || n AS stop_code, 'Stop ' || n AS name, 6.9 + n * 0.009 AS lat, 79.9 AS lng
                  FROM range(1, 8) t(n))
            TO '{root}/reference/stops.parquet' (FORMAT parquet)"""
    )
    con.close()


def runs_for(fixes, holiday_dates=()):
    with tempfile.TemporaryDirectory() as root:
        write_archive(root, fixes)
        con = duckdb.connect()
        segments.load(con, root, ["2026-12-14"])
        segments.build(con, set(holiday_dates))
        return con.execute(
            "SELECT bus_id, from_code, to_code, seconds, days, hour, straight_m FROM segment_runs ORDER BY bus_id, from_order"
        ).fetchall()


def trace(bus, stops_and_steps, start=T0):
    """Fixes every 10 s: `[(last_stop, how many fixes), ...]`."""
    fixes, at = [], start
    for stop, count in stops_and_steps:
        for _ in range(count):
            fixes.append((bus, stop, at))
            at += STEP
    return fixes


def test_time_between_passing_neighbouring_stops():
    # Passes stop 2 between fixes 3 and 4 and stop 3 between fixes 9 and 10: 60 s apart.
    runs = runs_for(trace("b1", [(0, 3), (1, 6), (2, 4)]))
    assert runs == [("b1", "C2", "C3", 60.0, "weekday", 8, 1001.0)], runs


def test_a_skipped_stop_or_a_silence_leaves_the_segment_out():
    skipped = trace("b1", [(0, 3), (1, 3), (3, 3), (4, 3), (5, 3)])
    assert [(row[1], row[2]) for row in runs_for(skipped)] == [("C5", "C6")]

    silent = trace("b2", [(0, 3), (1, 3)]) + trace("b2", [(1, 1), (2, 3)], start=T0 + 6 * STEP + 5 * 60_000)
    assert runs_for(silent) == []


def test_holidays_and_weekends_are_kept_apart():
    runs = runs_for(trace("b1", [(0, 3), (1, 6), (2, 4)]), holiday_dates=[datetime.date(2026, 12, 14)])
    assert runs[0][4] == "holiday", runs


if __name__ == "__main__":
    for name, test in list(globals().items()):
        if name.startswith("test_"):
            test()
            print("ok", name)
