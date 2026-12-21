"""Checks the OD pipeline on small routes and runs written by hand. Run: uv run python test_od_matrix.py"""

import numpy as np
import pandas as pd

import od_matrix as od

T0 = 1_797_000_000_000
STEP = 10_000
SPACING = 500.0


def line(n=5):
    stops = pd.DataFrame(
        {
            "route_code": "T1",
            "direction_id": "d1",
            "stop_order": np.arange(1, n + 1),
            "stop_id": [f"s{k}" for k in range(n)],
            "stop_code": [f"C{k}" for k in range(n)],
            "name": [f"Stop {k}" for k in range(n)],
            "lat": 6.9,
            "lng": 79.85 + np.arange(n) * SPACING / od.M_PER_DEG_LNG,
        }
    )
    return od.lines_from(stops)


def trace(points, bus="b1", direction="d1", start=T0):
    """Fixes every 10 s from `[(metres along the route, count), ...]`."""
    return pd.DataFrame(
        {
            "bus_id": bus,
            "registration": "",
            "direction_id": direction,
            "lat": 6.9,
            "lng": [79.85 + metres / od.M_PER_DEG_LNG for metres, _ in points],
            "passengers": [count for _, count in points],
            "at_ms": [start + k * STEP for k in range(len(points))],
        }
    )


def drive(stops, dwell_fixes=3, step_m=100.0, counts=None):
    """Points that stand at each stop for `dwell_fixes` and move `step_m` per fix in between."""
    points = []
    for k in range(stops):
        points += [k * SPACING] * dwell_fixes
        if k < stops - 1:
            points += list(np.arange(k * SPACING + step_m, (k + 1) * SPACING, step_m))
    counts = counts or [0] * len(points)
    return list(zip(points, counts))


def test_position_follows_the_route_and_never_goes_back():
    lines = line()
    fixes = trace([(0, 0), (250, 0), (500, 0), (300, 0), (750, 0), (1000, 0), (2000, 0)])
    result = od.add_progress(fixes, lines)
    assert list(result.reached) == [0, 0, 1, 1, 1, 2, 4], list(result.reached)
    assert (np.diff(result.position) >= 0).all()


def test_a_stop_counts_as_reached_within_reach():
    lines = line()
    near = 500 - od.REACH_M + 10
    far = 500 - od.REACH_M - 10
    result = od.add_progress(trace([(0, 0), (far, 0), (near, 0)]), lines)
    assert list(result.reached) == [0, 0, 1], list(result.reached)


def test_runs_split_on_direction_and_silence():
    fixes = pd.concat(
        [
            trace([(0, 0), (100, 0)]),
            trace([(0, 0)], direction="d2", start=T0 + 2 * STEP),
            trace([(0, 0)], direction="d2", start=T0 + 2 * STEP + od.MAX_GAP_MS + 1),
            trace([(0, 0)], bus="b2", direction="d2", start=T0 + 2 * STEP + od.MAX_GAP_MS + 1),
        ],
        ignore_index=True,
    )
    assert list(od.split_runs(fixes)) == [1, 1, 2, 3, 4]


def test_stop_times_arrive_and_leave():
    lines = line(3)
    fixes = od.add_progress(trace(drive(3)), lines)
    times = od.stop_times(fixes)
    first = times.set_index("stop")
    # The last fix within reach of stop 0 is 100 m out; stop 1 is reached at 400 m.
    assert first.loc[0, "leave_ms"] == T0 + 3 * STEP
    assert first.loc[1, "arrive_ms"] == T0 + 6 * STEP, first


def test_tickets_placed_by_rule_and_learnt_kernel_balance():
    lines = line(4)
    points = drive(4)
    counts = []
    count = 0
    for k, (metres, _) in enumerate(points):
        # Two tickets while standing at stop 0, one at stop 1, all off on reaching stop 2.
        if k == 1:
            count = 2
        if metres == SPACING and count == 2:
            count = 3
        if metres >= 2 * SPACING - od.REACH_M + 1:
            count = 0
        counts.append(count)
    fixes = trace([(metres, c) for (metres, _), c in zip(points, counts)])
    _, runs, times, counts_table, _, _, _ = od.recover(fixes, lines)
    assert len(runs) == 1
    table = counts_table.set_index("stop")
    assert table.board_rule.to_dict() == {0: 2.0, 1: 1.0, 2: 0.0, 3: 0.0}, table
    assert table.alight_rule.to_dict() == {0: 0.0, 1: 0.0, 2: 3.0, 3: 0.0}, table
    assert abs(table.board_learnt.sum() - table.alight_learnt.sum()) < 1e-9


def test_placement_learns_a_shared_delay():
    rng = np.random.default_rng(5)
    rows = []
    for event in range(300):
        true_stop = int(rng.integers(1, 6))
        rows.append((event, true_stop, 2))
        for other in (true_stop - 1, true_stop + 1):
            rows.append((event, other, int(rng.integers(3, 12))))
    rows = pd.DataFrame(rows, columns=["event", "stop", "bin"]).assign(direction_id="d1", size=1.0)
    exposure = pd.Series(1.0, index=pd.MultiIndex.from_product([["d1"], range(0, 7)], names=["direction_id", "stop"]))
    share, kernel = od.place(rows, exposure, 12)
    assert kernel.argmax() == 2 and kernel[2] > 0.9, kernel
    assert share[rows.bin.to_numpy() == 2].min() > 0.9


def test_count_left_at_the_end_gets_off_at_the_last_stop():
    lines = line(3)
    points = drive(3)
    fixes = trace([(metres, 1 if k >= 1 else 0) for k, (metres, _) in enumerate(points)])
    _, _, _, counts, _, _, _ = od.recover(fixes, lines)
    table = counts.set_index("stop")
    assert table.alight_rule[2] == 1.0 and table.board_rule[0] == 1.0, table


def test_ipf_matches_margins_and_only_goes_forwards():
    along = np.array([0.0, 500, 1000, 1500])
    rows = np.array([4.0, 3.0, 1.0, 0.0])
    columns = np.array([0.0, 1.0, 3.0, 4.0])
    matrix = od.ipf(od.seed_matrix(along, od.SEEDS["flat"]), rows, columns)
    assert np.allclose(matrix.sum(axis=1), rows) and np.allclose(matrix.sum(axis=0), columns)
    assert np.allclose(np.tril(matrix), 0)
    assert od.balance_error(matrix, rows, columns) < 1e-6


def test_exponential_decay_changes_nothing_along_one_line():
    along = np.cumsum(np.r_[0.0, np.random.default_rng(1).uniform(200, 900, 7)])
    rows = np.array([5.0, 4, 3, 3, 2, 1, 1, 0])
    columns = np.array([0.0, 1, 2, 2, 3, 4, 3, 4])
    flat = od.ipf(od.seed_matrix(along, od.SEEDS["flat"]), rows, columns)
    decayed = od.ipf(od.seed_matrix(along, lambda d: np.exp(-d / 1500.0)), rows, columns)
    shaped = od.ipf(od.seed_matrix(along, od.SEEDS["quadratic"]), rows, columns)
    assert np.allclose(flat, decayed, atol=1e-4)
    assert not np.allclose(flat, shaped, atol=1e-2)


def test_load_and_trip_length():
    assert list(od.load_after(np.array([3.0, 2, 0]), np.array([0.0, 1, 4]))) == [3.0, 4.0, 0.0]
    matrix = np.array([[0, 2.0, 2.0], [0, 0, 0], [0, 0, 0]])
    assert od.trip_length(matrix, np.array([0.0, 1000, 3000])) == 2.0
    assert od.misallocated(matrix, matrix * 3) == 0


def test_bands_come_from_the_departure_in_colombo():
    runs = pd.DataFrame({"x": [1, 2, 3]}, index=[10, 11, 12])
    # 2026-12-14 is a Monday; 02:30 UTC is 08:00 in Colombo.
    monday_8 = int(pd.Timestamp("2026-12-14 02:30", tz="UTC").timestamp() * 1000)
    departures = pd.Series([monday_8, monday_8 + 9 * 3_600_000, monday_8 + 5 * 86_400_000], index=[10, 11, 12])
    labelled = od.label_runs(runs, departures)
    assert list(labelled.band) == ["am_peak", "pm_peak", "weekend"], labelled


def test_a_known_od_comes_back_from_simulated_runs():
    fixes, stops, truth = od.simulate(np.random.default_rng(3), runs=80, n=10, riders=30)
    lines = od.lines_from(stops)
    _, runs, _, counts, _, _, _ = od.recover(fixes, lines)
    assert len(runs) == 80
    runs = runs.assign(band="all")
    board, alight = od.per_stop(counts, runs, lines, "learnt")[("sim", "all")]
    assert abs(board.mean(axis=0).sum() - truth.sum()) / truth.sum() < 0.1
    estimate = od.ipf(od.seed_matrix(lines["sim"]["along_m"], od.SEEDS["quadratic"]), board.mean(axis=0), alight.mean(axis=0))
    assert od.misallocated(estimate, truth) < 0.25


if __name__ == "__main__":
    tests = [value for name, value in sorted(globals().items()) if name.startswith("test_")]
    for test in tests:
        test()
        print("ok", test.__name__)
    print(f"{len(tests)} passed")
