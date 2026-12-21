"""Checks the bus state model on small traces written by hand. Run: uv run python test_bus_states.py"""

import datetime
import itertools

import duckdb
import numpy as np
import pandas as pd

import bus_states as bs

# 10:00 on Monday 2026-12-14 in Colombo.
T0 = int(datetime.datetime(2026, 12, 14, 10, tzinfo=datetime.timezone(datetime.timedelta(hours=5, minutes=30))).timestamp() * 1000)
STEP = 10_000
LAT, LNG = 6.9, 79.9


def trace(bus, points, start=T0, step=STEP):
    """`points` are (metres north, metres east) of a bus's fixes, one every `step` ms."""
    return [(bus, LAT + north / 110574, LNG + east / 110520, start + n * step) for n, (north, east) in enumerate(points)]


def fixes_for(rows):
    con = duckdb.connect()
    con.execute(
        """CREATE TABLE raw (bus_id VARCHAR, registration VARCHAR, route_code VARCHAR, direction_id VARCHAR,
                             lat DOUBLE, lng DOUBLE, passengers INT, at_ms BIGINT, last_stop INT, at_stop BOOLEAN)"""
    )
    con.executemany(
        "INSERT INTO raw VALUES (?, ?, 'CM01', 'd1', ?, ?, NULL, ?, NULL, NULL)",
        [[bus, bus, lat, lng, at] for bus, lat, lng, at in rows],
    )
    con.execute(
        f"""CREATE TABLE stops AS
            SELECT 'CM01' AS route_code, 'd1' AS direction_id, n AS stop_order,
                   {LAT} + (n - 1) * 1000 / 110574 AS lat, {LNG} AS lng
            FROM range(1, 6) t(n)"""
    )
    fixes = bs.features(con)
    fixes = bs.add_stop_distances(con, fixes)
    return bs.add_bus_hours(fixes)


def test_an_out_and_back_jump_is_a_spike():
    rows = trace("b1", [(n * 50, 0) for n in range(5)] + [(9000, 4000)] + [(n * 50, 0) for n in range(6, 10)])
    fixes = fixes_for(rows)
    assert fixes["spike"].tolist() == [0, 0, 0, 0, 0, 1, 0, 0, 0, 0], fixes["spike"].tolist()
    # The jump is left out of the spread, so the bus still looks like it moved 450 m.
    assert fixes["spread10_m"].max() < 500, fixes["spread10_m"].max()


def test_distances_to_stops_and_terminals():
    fixes = fixes_for(trace("b1", [(1990, 10), (4000, 0)]))
    assert np.allclose(fixes["stop_m"], [np.hypot(10, 10), 0], atol=1), fixes["stop_m"].tolist()
    assert np.allclose(fixes["terminal_m"], [2000, 0], atol=15), fixes["terminal_m"].tolist()


def test_bins_and_unknowns():
    frame = pd.DataFrame({name: [np.nan] for name in bs.FEATURES})
    frame.loc[0, "step_mps"] = 30.0
    frame.loc[0, "hour"] = 3
    codes = bs.encode(frame)
    names = list(bs.FEATURES)
    assert codes[0, names.index("step_mps")] == len(bs.FEATURES["step_mps"][0])
    assert codes[0, names.index("hour")] == 0
    assert codes[0, names.index("stop_m")] == -1


def test_sequences_break_on_new_bus_and_long_gaps():
    frame = pd.DataFrame(
        {"bus_id": ["a", "a", "a", "b", "b"], "gap_ms": [np.nan, 10_000, 30 * 60_000, np.nan, 10_000]}
    )
    starts, lengths = bs.sequences(frame)
    assert starts.tolist() == [0, 2, 3] and lengths.tolist() == [2, 1, 2]


def brute_force(model, codes):
    """Posteriors and likelihood by summing over every path."""
    k = len(model.start)
    b = np.exp(model.log_emissions(codes))
    total, gamma = 0.0, np.zeros((len(codes), k))
    for path in itertools.product(range(k), repeat=len(codes)):
        p = model.start[path[0]] * b[0, path[0]]
        for t in range(1, len(codes)):
            p *= model.transitions[path[t - 1], path[t]] * b[t, path[t]]
        total += p
        gamma[np.arange(len(codes)), path] += p
    return gamma / total, np.log(total)


def small_model():
    return bs.Hmm(
        [0.6, 0.4],
        [[0.9, 0.1], [0.3, 0.7]],
        [np.array([[0.7, 0.2, 0.1], [0.1, 0.3, 0.6]]), np.array([[0.8, 0.2], [0.4, 0.6]])],
    )


def test_forward_backward_matches_brute_force_on_uneven_sequences():
    model = small_model()
    codes = np.array([[0, 0], [2, 1], [1, -1], [2, 1], [0, 0], [1, 1], [2, 0]], dtype=np.int8)
    starts, lengths = np.array([0, 4]), np.array([4, 3])
    gamma, _, loglik = model.posteriors(codes, starts, lengths)
    want = []
    want_ll = 0.0
    for s, n in zip(starts, lengths):
        g, ll = brute_force(model, codes[s : s + n])
        want.append(g)
        want_ll += ll
    assert np.allclose(gamma, np.vstack(want)), (gamma, want)
    assert np.isclose(loglik, want_ll), (loglik, want_ll)


def test_viterbi_matches_brute_force():
    model = small_model()
    codes = np.array([[0, 0], [2, 1], [2, 1], [0, 0], [1, 1]], dtype=np.int8)
    b = model.log_emissions(codes)
    best, best_score = None, -np.inf
    for path in itertools.product(range(2), repeat=len(codes)):
        score = np.log(model.start[path[0]]) + b[0, path[0]]
        for t in range(1, len(codes)):
            score += np.log(model.transitions[path[t - 1], path[t]]) + b[t, path[t]]
        if score > best_score:
            best, best_score = list(path), score
    assert model.viterbi(codes, np.array([0]), np.array([5])).tolist() == best


def test_fitting_does_not_lower_the_likelihood():
    model = small_model()
    rng = np.random.default_rng(1)
    codes = np.stack([rng.integers(0, 3, 200), rng.integers(0, 2, 200)], 1).astype(np.int8)
    history = model.fit(codes, np.array([0, 120]), np.array([120, 80]), iterations=5, strength=0.0, frozen=(), log=lambda _: None)
    assert all(b >= a - 1e-9 for a, b in zip(history, history[1:])), history


def labels_for(rows):
    fixes = fixes_for(rows)
    model = bs.Hmm(bs.START, bs.prior_transitions(), bs.prior_emissions())
    starts, lengths = bs.sequences(fixes)
    return fixes, model.viterbi(bs.encode(fixes), starts, lengths)


def test_hand_set_model_on_a_made_up_run():
    # Drives 1 km from the first stop at 10 m/s, waits a minute at stop 2, then drives on with one GPS jump.
    drive = [(n * 100, 0) for n in range(11)]
    wait = [(1000 + n % 2, 0) for n in range(6)]
    on = [(1000 + n * 100, 0) for n in range(1, 8)]
    on[3] = (20_000, 15_000)
    _, states = labels_for(trace("b1", drive + wait + on))
    names = [bs.STATES[s] for s in states]
    assert names[3:9] == ["moving"] * 6, names
    assert set(names[12:16]) == {"stop"}, names
    assert names[len(drive) + len(wait) + 3] == "broken", names


def test_a_bus_standing_still_for_hours_at_night_is_parked():
    night = T0 - 8 * 3_600_000
    _, states = labels_for(trace("b1", [(3000 + n % 3, 5000) for n in range(1500)], start=night))
    assert (states == bs.PARKED).mean() > 0.9, np.bincount(states, minlength=len(bs.STATES))


def test_feed_outage_against_a_single_quiet_bus():
    # Twelve buses report every 10 s for an hour; all go quiet for 6 minutes, and bus 0 for 4 more later on.
    rows = []
    for b in range(12):
        times = [t for t in range(0, 3600, 10) if not 1200 <= t < 1560 and not (b == 0 and 2400 <= t < 2640)]
        rows += [(f"b{b}", LAT + (t % 600) / 110574, LNG + b / 1000, T0 + t * 1000) for t in times]
    rows.sort(key=lambda r: (r[0], r[3]))
    fixes = fixes_for(rows)
    states = np.full(len(fixes), bs.MOVING, dtype=np.int8)
    gaps, outages = bs.feed_gaps(fixes, states)
    kinds = gaps.groupby("kind").size().to_dict()
    assert kinds == {"feed_outage": 12, "bus_silent": 1}, kinds
    assert outages["minutes"].sum() in (5, 6), outages


if __name__ == "__main__":
    for name, test in list(globals().items()):
        if name.startswith("test_"):
            test()
            print("ok", name)
