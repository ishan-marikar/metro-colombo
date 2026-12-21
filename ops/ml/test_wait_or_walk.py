"""Checks the wait-or-walk model on small hand-made fixtures. Run: uv run python test_wait_or_walk.py"""

import numpy as np
import pandas as pd

import wait_or_walk as w

T0 = w.day_start_ms("2026-12-14") + 8 * 3_600_000
STEP = 10_000
MIN = w.MINUTE_MS

# One direction of five stops about 1 km apart heading north, plus a second route's stop 20 m from stop 3.
STOPS = pd.DataFrame(
    {
        "route_code": ["CM01"] * 5 + ["CM02"] * 2,
        "direction_id": ["d1"] * 5 + ["d2"] * 2,
        "stop_order": [1, 2, 3, 4, 5, 1, 2],
        "stop_id": ["s1", "s2", "s3", "s4", "s5", "x3", "x9"],
        "stop_code": ["C1", "C2", "C3", "C4", "C5", "X3", "X9"],
        "name": ["One", "Two", "Three", "Four", "Five", "Three across", "Far"],
        "lat": [6.90, 6.909, 6.918, 6.927, 6.936, 6.91818, 7.2],
        "lng": [79.9] * 7,
    }
)


def fixes_for(trace):
    """A bus's trace as (last_stop, seconds after T0, lat) fixes on d1."""
    return pd.DataFrame(
        {
            "bus_id": "b1",
            "direction_id": "d1",
            "last_stop": [s for s, _, _ in trace],
            "at_ms": [T0 + sec * 1000 for _, sec, _ in trace],
            "lat": [lat for _, _, lat in trace],
            "lng": 79.9,
        }
    )


def test_expected_wait():
    assert w.expected_wait([30, 30]) == 15
    # Uneven gaps make the wait longer than half the mean gap.
    assert w.expected_wait([10, 50]) == (100 + 2500) / 2 / (2 * 30)


def test_passes_from_counter():
    trace = [(0, 0, 6.90), (0, 10, 6.9005), (0, 20, 6.903), (1, 30, 6.909), (1, 40, 6.912), (3, 50, 6.93), (3, 60, 6.9358)]
    got = w.passes(fixes_for(trace), STOPS[STOPS["direction_id"] == "d1"])
    times = dict(zip(got["stop_order"], (got["passed_ms"] - T0) // 1000))
    # Stop 1 is left between the 10 s and 20 s fixes, stop 2 passed between 20 s and 30 s.
    assert times[1] == 15
    assert times[2] == 25
    # A jump of two passes stops 3 and 4 evenly inside the 40-50 s step.
    assert times[3] == 43 and times[4] == 46
    # The last stop is reached at the first fix within reach of it.
    assert times[5] == 55
    assert got["run"].nunique() == 1


def test_passes_skip_wide_steps():
    trace = [(0, 0, 6.90), (0, 10, 6.903), (1, 400, 6.91)]
    got = w.passes(fixes_for(trace), STOPS[STOPS["direction_id"] == "d1"])
    assert 2 not in set(got["stop_order"])


def test_fill_runs_only_short_holes():
    known = pd.DataFrame(
        {
            "run": [1, 1, 2, 2],
            "direction_id": "d1",
            "stop_order": [1, 3, 1, 3],
            "passed_ms": [0, 4 * MIN, 0, 40 * MIN],
        }
    )
    got = w.fill_runs(known)
    first = got[got["run"] == 1].set_index("stop_order")
    assert first.loc[2, "passed_ms"] == 2 * MIN and first.loc[2, "filled"]
    assert 2 not in set(got.loc[got["run"] == 2, "stop_order"])


def test_clusters_join_close_stops():
    positions, info = w.clusters(STOPS)
    cluster = dict(zip(positions["stop_code"], positions["cluster"]))
    assert cluster["C3"] == cluster["X3"]
    assert cluster["C2"] != cluster["C3"]
    assert len(info) == 6
    assert "CM01" in info.loc[cluster["C3"], "routes"] and "CM02" in info.loc[cluster["C3"], "routes"]


def test_first_bus():
    board = np.array([10, 40, 70]) * MIN
    arrive = np.array([30, 55, 90]) * MIN
    idx, got = w.first_bus(board, arrive, np.array([0, 10, 11, 71]) * MIN)
    assert list(idx[:3]) == [0, 0, 1]
    assert list(got[:3] / MIN) == [30, 30, 55]
    assert np.isnan(got[3])


def test_first_bus_waits_no_longer_than_cap():
    _, got = w.first_bus(np.array([200]) * MIN, np.array([210]) * MIN, np.array([0]) * MIN)
    assert np.isnan(got[0])


def test_outages():
    counts = np.full(300, 60)
    counts[150:160] = 5
    spans = w.outages_from_counts(np.arange(300), counts)
    assert spans.tolist() == [[150 * MIN, 160 * MIN]]
    # Few buses at night aren't an outage.
    assert len(w.outages_from_counts(np.arange(300), np.full(300, 3))) == 0
    times = np.array([0, 140 * MIN, 161 * MIN])
    assert w.overlaps_outage(times, spans).tolist() == [True, True, False]


def test_choose():
    assert w.choose(np.array([20.0, 15.0, 30.0]), days=3) == 1
    assert w.choose(np.array([20.0, 19.5]), days=3) == 0
    assert w.choose(np.array([20.0, 10.0]), days=1) == 0


def test_stops_away():
    passes = pd.DataFrame({"run": [1] * 5, "passed_ms": np.array([0, 2, 4, 6, 8]) * MIN})
    keys, first = w.run_index(passes)
    run = np.array([1, 1, 1])
    board = np.array([8, 8, 8]) * MIN
    t = np.array([7, 1, -5]) * MIN
    assert w.stops_away(keys, first, run, board, t).tolist() == ["0-2", "3-5", "not started"]


def test_drop_long_way():
    events = pd.DataFrame(
        {
            "c": [0, 0, 0, 0],
            "d": [9, 9, 9, 9],
            "direction_id": ["near", "near", "loop", "loop"],
            "run": [1, 2, 3, 4],
            "board_ms": np.array([0, 30, 10, 40]) * MIN,
            "arrive_ms": np.array([10, 40, 70, 100]) * MIN,
        }
    )
    got = w.drop_long_way(events)
    assert got["direction_id"].tolist() == ["near", "near"]


def test_rule_is_picked_on_training_rows():
    trained = pd.DataFrame(
        {
            "wait": [30.0, 30.0, 5.0, 60.0],
            "walk_all_min": [12.0, 28.0, 12.0, np.nan],
            "bucket": ["11+", "not started", "0-2", "6-10"],
        }
    )
    trip, walk = w.apply_rule(trained, 15, brake=True)
    assert walk.tolist() == [True, False, False, False]
    assert trip.tolist() == [12, 30, 5, 60]
    (limit, brake), grid = w.pick_rule(trained)
    assert brake and limit >= 30
    assert grid[(10, False)]["saved_mean"] == 0


def test_option_minutes():
    events = {
        (0, 9): (np.array([30]) * MIN + T0, np.array([60]) * MIN + T0, np.array([1])),
        (5, 9): (np.array([10]) * MIN + T0, np.array([25]) * MIN + T0, np.array([2])),
    }
    passes = pd.DataFrame({"run": [1, 1, 1, 2, 2], "passed_ms": np.array([-10, 20, 60, 10, 25]) * MIN + T0})
    runs = w.run_index(passes)
    samples = pd.DataFrame({"t": [T0]})
    options = [("wait", 0, 0.0), ("stop", 5, 5.0), ("walk", 9, 40.0)]
    got, bucket = w.option_minutes(options, events, *runs, 0, 9, samples)
    assert got[0].tolist() == [60, 25, 40]
    assert bucket.tolist() == ["0-2"]


if __name__ == "__main__":
    for name, check in list(globals().items()):
        if name.startswith("test_"):
            check()
            print(f"ok {name}")
