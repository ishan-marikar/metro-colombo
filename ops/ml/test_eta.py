"""Checks the arrival-time examples on small hand-made traces. Run: uv run python test_eta.py"""

import datetime

import duckdb

import eta

# 08:00 on Monday 2026-12-14 in Colombo.
T0 = int(datetime.datetime(2026, 12, 14, 8, tzinfo=datetime.timezone(datetime.timedelta(hours=5, minutes=30))).timestamp() * 1000)
STEP = 10_000


def trace(bus, direction, stops_and_steps, start=T0):
    """Fixes every 10 s: `[(last_stop, how many fixes), ...]`."""
    fixes, at = [], start
    for stop, count in stops_and_steps:
        for _ in range(count):
            fixes.append((bus, direction, stop, 20, 70, at))
            at += STEP
    return fixes


def examples_for(fixes):
    con = duckdb.connect()
    con.execute("CREATE TABLE fixes (bus_id VARCHAR, direction_id VARCHAR, last_stop INT, passengers INT, capacity INT, at_ms BIGINT)")
    con.executemany("INSERT INTO fixes VALUES (?, ?, ?, ?, ?, ?)", fixes)
    con.execute(
        """CREATE TABLE stops AS
           SELECT 'CM01' AS route_code, d AS direction_id, n AS stop_order, d || n AS stop_id, 'C' || n AS stop_code,
                  'Stop ' || n AS name, 6.9 + n * 0.009 AS lat, 79.9 AS lng
           FROM range(1, 12) t(n), (VALUES ('d1'), ('d2')) v(d)"""
    )
    eta.build_passes(con, set())
    days = [row[0] for row in con.execute("SELECT DISTINCT day FROM runs").fetchall()]
    eta.build_usual(con, days)
    frame = eta.build_examples(con)
    return frame.sort_values(["t0", "to_order"]).reset_index(drop=True)


def test_every_later_stop_on_the_run_is_an_example_with_the_usual_time_as_baseline():
    frame = examples_for(trace("b1", "d1", [(0, 3), (1, 6), (2, 6), (3, 6), (4, 3)]))
    first = frame[frame["from_order"] == 2]
    assert list(first["to_order"]) == [3, 4, 5], first
    assert list(first["actual_s"]) == [60.0, 120.0, 180.0], first
    assert list(first["baseline_s"]) == [60.0, 120.0, 180.0], first


def test_a_run_ends_when_the_bus_turns():
    out = trace("b1", "d1", [(0, 3), (1, 6), (2, 3)])
    back = trace("b1", "d2", [(0, 3), (1, 6), (2, 3)], start=T0 + 12 * STEP)
    frame = examples_for(out + back)
    assert set(zip(frame["direction"], frame["from_order"], frame["to_order"])) == {("d1", 2, 3), ("d2", 2, 3)}, frame


def test_live_signals_use_only_hops_finished_before_the_prediction():
    ahead = trace("b2", "d1", [(0, 3), (1, 6), (2, 12), (3, 3)])
    behind = trace("b1", "d1", [(0, 3), (1, 6), (2, 6), (3, 3)], start=T0 + 15 * STEP)
    frame = examples_for(ahead + behind)
    early = frame[(frame["from_order"] == 2) & (frame["t0"] < T0 + 15 * STEP)]
    assert (early["route_runs"] == 0).all(), early
    late = frame[(frame["from_order"] == 3) & (frame["t0"] >= T0 + 15 * STEP)]
    assert (late["route_runs"] == 2).all(), late


if __name__ == "__main__":
    for name, test in list(globals().items()):
        if name.startswith("test_"):
            test()
            print("ok", name)
