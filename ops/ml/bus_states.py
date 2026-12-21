"""What each bus is doing at every fix, from a hidden Markov model over the fleet archive.

Seven hidden states: moving, serving a stop, crawling in traffic, standing at a signal or junction,
layover at a terminal, parked off duty, and a broken fix (a GPS jump). Each fix is described by a
handful of binned features (step speed, out-and-back jumps, distance to the route's stops and
terminals, how far the bus wandered in the surrounding 1, 10 and 60 minutes, hour, ticket change,
gap since the previous fix). The model starts from hand-set emission and transition tables, is
fitted with Baum-Welch on October and 9-16 December with the features in FROZEN held at their
hand-set values, and labels every fix with Viterbi. Gaps in the feed
are then split into whole-feed outages and single buses going quiet.

Upstream's `at_stop` and stop progress are left out of the model so they can be used to check it.

Run: uv run python bus_states.py [DATA_DIR] [OUT_DIR]
"""

import datetime
import json
import os
import sys
import time

import duckdb
import numpy as np
import pandas as pd

STATES = ["moving", "stop", "traffic", "signal", "layover", "parked", "broken"]
MOVING, STOP, TRAFFIC, SIGNAL, LAYOVER, PARKED, BROKEN = range(len(STATES))
IN_SERVICE = [MOVING, STOP, TRAFFIC, SIGNAL]

COLOMBO_OFFSET_MS = 19_800_000
# busMotion.ts caps animation at 25 m/s; findings.md suggests dropping steps above about 28.
JUMP_MPS = 28.0
SPIKE_M = 250.0
SEQUENCE_GAP_MS = 20 * 60_000
SILENCE_MS = 2 * 60_000
TRAIN_LAST_DAY = "2026-12-16"
TEST_FIRST_DAY = "2026-12-17"
KNOWN_BROKEN = "WP-NE-6501"

# Bin edges per feature and, per state, the hand-set chance of each bin. Rows follow STATES.
FEATURES = {
    "step_mps": (
        [0.5, 2, 5, 12, JUMP_MPS],
        [
            [0.02, 0.05, 0.20, 0.50, 0.22, 0.01],
            [0.60, 0.30, 0.08, 0.015, 0.004, 0.001],
            [0.15, 0.45, 0.33, 0.06, 0.009, 0.001],
            [0.65, 0.28, 0.06, 0.008, 0.001, 0.001],
            [0.70, 0.25, 0.04, 0.008, 0.001, 0.001],
            [0.80, 0.17, 0.025, 0.004, 0.0005, 0.0005],
            [0.15, 0.10, 0.10, 0.10, 0.15, 0.40],
        ],
    ),
    "spike": (
        [0.5],
        [[0.999, 0.001]] * 6 + [[0.5, 0.5]],
    ),
    "spread1_m": (
        [10, 30, 80, 200],
        [
            [0.01, 0.02, 0.05, 0.17, 0.75],
            [0.35, 0.30, 0.25, 0.08, 0.02],
            [0.03, 0.12, 0.45, 0.35, 0.05],
            [0.55, 0.25, 0.12, 0.06, 0.02],
            [0.80, 0.12, 0.05, 0.02, 0.01],
            [0.90, 0.07, 0.02, 0.005, 0.005],
            [0.15, 0.10, 0.15, 0.20, 0.40],
        ],
    ),
    # Over 20 km from every stop is off the map: some trackers report a fixed point in the sea.
    "stop_m": (
        [30, 80, 200, 600, 2000, 20_000],
        [
            [0.08, 0.12, 0.25, 0.40, 0.13, 0.0199, 0.0001],
            [0.35, 0.50, 0.12, 0.025, 0.004, 0.0009, 0.0001],
            [0.05, 0.10, 0.25, 0.45, 0.13, 0.0199, 0.0001],
            [0.04, 0.10, 0.30, 0.45, 0.10, 0.0099, 0.0001],
            [0.40, 0.35, 0.15, 0.06, 0.03, 0.0099, 0.0001],
            [0.20, 0.15, 0.15, 0.15, 0.15, 0.199, 0.001],
            [0.05, 0.05, 0.10, 0.10, 0.10, 0.20, 0.40],
        ],
    ),
    "terminal_m": (
        [150, 500, 2000],
        [
            [0.02, 0.05, 0.13, 0.80],
            [0.04, 0.04, 0.10, 0.82],
            [0.02, 0.05, 0.13, 0.80],
            [0.02, 0.05, 0.13, 0.80],
            [0.70, 0.20, 0.07, 0.03],
            [0.25, 0.20, 0.20, 0.35],
            [0.10, 0.10, 0.20, 0.60],
        ],
    ),
    "spread10_m": (
        [20, 60, 250, 1000],
        [
            [0.005, 0.015, 0.08, 0.40, 0.50],
            [0.05, 0.15, 0.35, 0.35, 0.10],
            [0.03, 0.15, 0.40, 0.35, 0.07],
            [0.05, 0.15, 0.35, 0.35, 0.10],
            [0.50, 0.30, 0.15, 0.04, 0.01],
            [0.85, 0.12, 0.02, 0.005, 0.005],
            [0.10, 0.10, 0.10, 0.20, 0.50],
        ],
    ),
    "spread60_m": (
        [40, 200, 2000],
        [
            [0.002, 0.008, 0.10, 0.89],
            [0.005, 0.015, 0.15, 0.83],
            [0.005, 0.02, 0.25, 0.725],
            [0.005, 0.015, 0.15, 0.83],
            [0.15, 0.30, 0.30, 0.25],
            [0.85, 0.12, 0.02, 0.01],
            [0.10, 0.10, 0.20, 0.60],
        ],
    ),
    "hour": (
        [4, 6, 10, 16, 20, 22],
        [[0.005, 0.08, 0.30, 0.35, 0.22, 0.04, 0.005]] * 4
        + [
            [0.01, 0.10, 0.27, 0.33, 0.22, 0.05, 0.02],
            [0.30, 0.10, 0.08, 0.12, 0.10, 0.10, 0.20],
            [0.10, 0.10, 0.20, 0.25, 0.20, 0.08, 0.07],
        ],
    ),
    "tickets": (
        [-0.5, 0.5],
        [
            [0.01, 0.93, 0.06],
            [0.03, 0.85, 0.12],
            [0.01, 0.92, 0.07],
            [0.01, 0.92, 0.07],
            [0.05, 0.90, 0.05],
            [0.001, 0.995, 0.004],
            [0.01, 0.95, 0.04],
        ],
    ),
    "gap_s": (
        [15, 60, 600],
        [[0.97, 0.025, 0.004, 0.001]] * 4
        + [
            [0.90, 0.07, 0.025, 0.005],
            [0.60, 0.20, 0.15, 0.05],
            [0.80, 0.10, 0.07, 0.03],
        ],
    ),
}

# Features that define what a state means. Fitting leaves these alone; without that, Baum-Welch
# drifted "traffic" into waiting near terminals and "signal" into slow evening driving.
FROZEN = {"step_mps", "spike", "spread1_m", "stop_m", "terminal_m"}

# Mean stay in each state, in fixes (about 5-10 s apart), and where a bus can go next.
STAY = {MOVING: 15, STOP: 5, TRAFFIC: 15, SIGNAL: 8, LAYOVER: 100, PARKED: 1000, BROKEN: 2.5}
NEXT = {
    MOVING: {STOP: 4, TRAFFIC: 3, SIGNAL: 3, LAYOVER: 0.3, PARKED: 0.05, BROKEN: 0.2},
    STOP: {MOVING: 6, TRAFFIC: 1, SIGNAL: 1, LAYOVER: 0.5, BROKEN: 0.1},
    TRAFFIC: {MOVING: 5, STOP: 2, SIGNAL: 2, BROKEN: 0.1},
    SIGNAL: {MOVING: 5, STOP: 1, TRAFFIC: 2, BROKEN: 0.1},
    LAYOVER: {MOVING: 5, STOP: 1, PARKED: 1, BROKEN: 0.1},
    PARKED: {MOVING: 2, LAYOVER: 1, BROKEN: 0.2},
    BROKEN: {MOVING: 4, STOP: 1, TRAFFIC: 1, SIGNAL: 1, LAYOVER: 1, PARKED: 1},
}
START = [0.2, 0.05, 0.05, 0.05, 0.2, 0.4, 0.05]


def prior_transitions():
    k = len(STATES)
    a = np.zeros((k, k))
    for state, stay in STAY.items():
        a[state, state] = 1 - 1 / stay
        weights = NEXT[state]
        total = sum(weights.values())
        for other, weight in weights.items():
            a[state, other] = (1 / stay) * weight / total
    return a


def prior_emissions():
    out = []
    for _, rows in FEATURES.values():
        table = np.array(rows, dtype=float)
        out.append(table / table.sum(1, keepdims=True))
    return out


def text(value):
    return "'" + value.replace("'", "''") + "'"


def load(con, data_dir, days=None):
    """Every fix with its route code, one row per bus and report time."""
    pattern = os.path.join(data_dir, "fixes", "*.parquet")
    files = sorted(
        os.path.join(data_dir, "fixes", name)
        for name in os.listdir(os.path.join(data_dir, "fixes"))
        if name.endswith(".parquet") and (days is None or name[:10] in days)
    )
    if not files:
        raise SystemExit(f"bus_states: no fixes under {pattern}")
    routes = os.path.join(data_dir, "reference", "routes.parquet")
    con.execute(
        f"""CREATE OR REPLACE TABLE raw AS
            SELECT f.bus_id, f.registration, codes.route_code, f.direction_id, f.lat, f.lng,
                   f.passengers, coalesce(f.reported_at, f.received_at) AS at_ms,
                   f.last_stop, f.at_stop
            FROM read_parquet([{', '.join(text(p) for p in files)}], union_by_name = true) f
            LEFT JOIN (SELECT DISTINCT route_id, route_code FROM read_parquet({text(routes)})) codes
              ON f.route_id = codes.route_id
            WHERE f.lat IS NOT NULL AND f.lng IS NOT NULL
            QUALIFY row_number() OVER (PARTITION BY f.bus_id, at_ms ORDER BY f.received_at) = 1"""
    )
    con.execute(f"CREATE OR REPLACE TABLE stops AS SELECT * FROM read_parquet({text(os.path.join(data_dir, 'reference', 'stops.parquet'))})")


def features(con):
    """Per-fix features from the `raw` and `stops` tables, ordered by bus and time."""
    con.execute(
        f"""CREATE OR REPLACE TABLE stepped AS
            WITH xy AS (
              SELECT *, (lng - 79.9) * 110520 AS x, (lat - 6.9) * 110574 AS y FROM raw
            ), marked AS (
              SELECT *, (x IS DISTINCT FROM lag(x) OVER b OR y IS DISTINCT FROM lag(y) OVER b) AS new_point
              FROM xy WINDOW b AS (PARTITION BY bus_id ORDER BY at_ms)
            ), runs AS (
              SELECT *, sum(new_point::INT) OVER (PARTITION BY bus_id ORDER BY at_ms ROWS UNBOUNDED PRECEDING) AS point_run
              FROM marked
            ), held AS (
              SELECT *, min(at_ms) OVER (PARTITION BY bus_id, point_run) AS point_from FROM runs
            ), lagged AS (
              SELECT *,
                     at_ms - lag(at_ms) OVER b AS gap_ms,
                     at_ms - lag(point_from) OVER b AS point_gap_ms,
                     lead(at_ms) OVER b - at_ms AS next_gap_ms,
                     sqrt(pow(x - lag(x) OVER b, 2) + pow(y - lag(y) OVER b, 2)) AS d_prev,
                     sqrt(pow(lead(x) OVER b - x, 2) + pow(lead(y) OVER b - y, 2)) AS d_next,
                     sqrt(pow(lead(x) OVER b - lag(x) OVER b, 2) + pow(lead(y) OVER b - lag(y) OVER b, 2)) AS d_skip,
                     passengers - lag(passengers) OVER b AS ticket_change
              FROM held WINDOW b AS (PARTITION BY bus_id ORDER BY at_ms)
            )
            SELECT *,
                   coalesce(d_prev > {SPIKE_M} AND d_next > {SPIKE_M} AND d_skip < 0.5 * least(d_prev, d_next)
                            AND gap_ms <= 120000 AND next_gap_ms <= 120000, false) AS spike,
                   d_prev / greatest(gap_ms, 1000) * 1000 AS raw_step_mps,
                   -- Some trackers repeat a position for a fix or two, so speed is measured from when the last position was first seen.
                   CASE WHEN gap_ms IS NULL THEN NULL WHEN new_point THEN d_prev / greatest(point_gap_ms, 1000) * 1000 ELSE 0 END AS step_mps
            FROM lagged"""
    )
    # Spikes are left out of the spread so one jump doesn't make a parked bus look like it moved.
    return con.execute(
        f"""SELECT bus_id, registration, route_code, direction_id, lat, lng, x, y, at_ms, gap_ms,
                   step_mps, raw_step_mps, spike::INT AS spike, ticket_change, last_stop, at_stop,
                   ((at_ms + {COLOMBO_OFFSET_MS}) // 3600000) % 24 AS hour,
                   make_timestamp((at_ms + {COLOMBO_OFFSET_MS}) * 1000)::DATE::VARCHAR AS day,
                   sqrt(pow(max(x) FILTER (WHERE NOT spike) OVER w1 - min(x) FILTER (WHERE NOT spike) OVER w1, 2)
                      + pow(max(y) FILTER (WHERE NOT spike) OVER w1 - min(y) FILTER (WHERE NOT spike) OVER w1, 2)) AS spread1_m,
                   sqrt(pow(max(x) FILTER (WHERE NOT spike) OVER w10 - min(x) FILTER (WHERE NOT spike) OVER w10, 2)
                      + pow(max(y) FILTER (WHERE NOT spike) OVER w10 - min(y) FILTER (WHERE NOT spike) OVER w10, 2)) AS spread10_m,
                   sqrt(pow(max(x) FILTER (WHERE NOT spike) OVER w60 - min(x) FILTER (WHERE NOT spike) OVER w60, 2)
                      + pow(max(y) FILTER (WHERE NOT spike) OVER w60 - min(y) FILTER (WHERE NOT spike) OVER w60, 2)) AS spread60_m
            FROM stepped
            WINDOW w1 AS (PARTITION BY bus_id ORDER BY at_ms RANGE BETWEEN 30000 PRECEDING AND 30000 FOLLOWING),
                   w10 AS (PARTITION BY bus_id ORDER BY at_ms RANGE BETWEEN 300000 PRECEDING AND 300000 FOLLOWING),
                   w60 AS (PARTITION BY bus_id ORDER BY at_ms RANGE BETWEEN 1800000 PRECEDING AND 1800000 FOLLOWING)
            ORDER BY bus_id, at_ms"""
    ).df()


def add_stop_distances(con, fixes):
    """Distance from each fix to the nearest stop, and nearest terminal, of the bus's route."""
    stops = con.execute(
        """SELECT route_code, (lng - 79.9) * 110520 AS x, (lat - 6.9) * 110574 AS y,
                  stop_order = 1 OR stop_order = max(stop_order) OVER (PARTITION BY direction_id) AS terminal
           FROM stops"""
    ).df()
    stop_m = np.full(len(fixes), np.nan)
    terminal_m = np.full(len(fixes), np.nan)
    codes = fixes["route_code"].to_numpy()
    for code, group in stops.groupby("route_code"):
        rows = np.flatnonzero(codes == code)
        points = group[["x", "y"]].to_numpy()
        terminals = group.loc[group["terminal"], ["x", "y"]].to_numpy()
        for chunk in np.array_split(rows, max(1, len(rows) // 200_000)):
            here = fixes[["x", "y"]].to_numpy()[chunk]
            stop_m[chunk] = np.sqrt(((here[:, None, :] - points[None]) ** 2).sum(2)).min(1)
            terminal_m[chunk] = np.sqrt(((here[:, None, :] - terminals[None]) ** 2).sum(2)).min(1)
    fixes["stop_m"] = stop_m
    fixes["terminal_m"] = terminal_m
    fixes["gap_s"] = fixes["gap_ms"] / 1000
    fixes["tickets"] = fixes["ticket_change"]
    return fixes


def encode(fixes):
    """Each feature as a bin number, -1 where it is unknown."""
    codes = np.empty((len(fixes), len(FEATURES)), dtype=np.int8)
    for f, (name, (edges, _)) in enumerate(FEATURES.items()):
        values = fixes[name].to_numpy(dtype=float, na_value=np.nan)
        codes[:, f] = np.where(np.isnan(values), -1, np.digitize(values, edges))
    return codes


def sequences(fixes):
    """Start and length of each run of fixes from one bus with no gap over SEQUENCE_GAP_MS."""
    bus = fixes["bus_id"].to_numpy()
    gap = fixes["gap_ms"].to_numpy(dtype=float, na_value=np.nan)
    new = np.ones(len(fixes), dtype=bool)
    new[1:] = (bus[1:] != bus[:-1]) | ~(gap[1:] <= SEQUENCE_GAP_MS)
    starts = np.flatnonzero(new)
    lengths = np.diff(np.append(starts, len(fixes)))
    return starts, lengths


class Hmm:
    def __init__(self, start, transitions, emissions):
        self.start = np.asarray(start, dtype=float)
        self.transitions = np.asarray(transitions, dtype=float)
        self.emissions = [np.asarray(e, dtype=float) for e in emissions]

    def log_emissions(self, codes):
        out = np.zeros((len(codes), len(self.start)))
        for f, table in enumerate(self.emissions):
            known = codes[:, f] >= 0
            out[known] += np.log(table[:, codes[known, f]].T)
        return out

    def posteriors(self, codes, starts, lengths):
        """State probabilities per fix, expected transition counts and log-likelihood."""
        log_b = self.log_emissions(codes)
        top = log_b.max(1)
        b = np.exp(log_b - top[:, None])
        starts, lengths, active = _layout(starts, lengths)
        a = self.transitions
        alpha = np.empty_like(b)
        scale = np.empty(len(b))
        for t in range(len(active)):
            idx = starts[: active[t]] + t
            step = self.start * b[idx] if t == 0 else (alpha[idx - 1] @ a) * b[idx]
            total = step.sum(1)
            alpha[idx] = step / total[:, None]
            scale[idx] = total
        beta = np.empty_like(b)
        counts = np.zeros_like(a)
        for t in range(len(active) - 1, -1, -1):
            idx = starts[: active[t]] + t
            going_on = active[t + 1] if t + 1 < len(active) else 0
            beta[idx[going_on:]] = 1
            if going_on:
                nxt = idx[:going_on] + 1
                w = b[nxt] * beta[nxt] / scale[nxt][:, None]
                beta[idx[:going_on]] = w @ a.T
                counts += a * (alpha[idx[:going_on]].T @ w)
        loglik = np.log(scale).sum() + top.sum()
        return alpha * beta, counts, loglik

    def viterbi(self, codes, starts, lengths):
        log_b = self.log_emissions(codes)
        log_a = np.log(np.maximum(self.transitions, 1e-300))
        starts, lengths, active = _layout(starts, lengths)
        delta = np.empty_like(log_b)
        back = np.zeros(log_b.shape, dtype=np.int8)
        for t in range(len(active)):
            idx = starts[: active[t]] + t
            if t == 0:
                delta[idx] = np.log(self.start) + log_b[idx]
            else:
                scores = delta[idx - 1][:, :, None] + log_a[None]
                back[idx] = scores.argmax(1)
                delta[idx] = scores.max(1) + log_b[idx]
        path = np.empty(len(log_b), dtype=np.int8)
        last = starts + lengths - 1
        path[last] = delta[last].argmax(1)
        for t in range(len(active) - 2, -1, -1):
            going_on = active[t + 1]
            idx = starts[:going_on] + t
            path[idx] = back[idx + 1, path[idx + 1]]
        return path

    def fit(self, codes, starts, lengths, iterations=8, strength=0.05, frozen=FROZEN, log=print):
        """Baum-Welch, pulled towards the hand-set tables by pseudo-counts worth `strength` of the data."""
        prior_a = self.transitions.copy()
        prior_e = [e.copy() for e in self.emissions]
        weight = strength * lengths.sum() / len(self.start)
        history = []
        for n in range(iterations):
            gamma, counts, loglik = self.posteriors(codes, starts, lengths)
            history.append(loglik / lengths.sum())
            log(f"  iteration {n + 1}: log-likelihood per fix {history[-1]:.4f}")
            a = counts + weight * prior_a
            self.transitions = a / a.sum(1, keepdims=True)
            first = gamma[starts].sum(0) + 1
            self.start = first / first.sum()
            for f, (name, table) in enumerate(zip(FEATURES, prior_e)):
                if name in frozen:
                    continue
                known = codes[:, f] >= 0
                bins = codes[known, f]
                tally = np.stack(
                    [np.bincount(bins, weights=gamma[known, k], minlength=table.shape[1]) for k in range(len(self.start))]
                )
                e = tally + weight * table
                self.emissions[f] = e / e.sum(1, keepdims=True)
            if n and abs(history[-1] - history[-2]) < 1e-4:
                break
        return history


def _layout(starts, lengths):
    """Sequences longest first, and how many are still running at each step."""
    order = np.argsort(-lengths, kind="stable")
    starts, lengths = starts[order], lengths[order]
    active = np.searchsorted(-lengths, -np.arange(lengths.max() if len(lengths) else 0), side="left")
    return starts, lengths, active


def rule_states(fixes):
    """Plain rules in the spirit of findings.md, as one labelling to compare against."""
    step = fixes["raw_step_mps"].to_numpy(dtype=float, na_value=0.0)
    still = step < 0.5
    states = np.full(len(fixes), MOVING, dtype=np.int8)
    states[(step >= 0.5) & (step < 3)] = TRAFFIC
    states[still] = SIGNAL
    states[still & (fixes["stop_m"].to_numpy() < 80)] = STOP
    states[still & (fixes["terminal_m"].to_numpy() < 300)] = LAYOVER
    states[~fixes["running_hour"].to_numpy()] = PARKED
    states[(step > JUMP_MPS) | (fixes["spike"].to_numpy() == 1)] = BROKEN
    return states


def add_bus_hours(fixes):
    """The catalog's bus_hours test: a bus is running in a clock hour if it spread over 1 km."""
    hour_key = fixes["at_ms"] // 3_600_000
    clean = fixes["raw_step_mps"].fillna(0) <= JUMP_MPS
    grouped = fixes[clean].groupby([fixes["bus_id"][clean], hour_key[clean]])
    spread = np.sqrt((grouped["x"].max() - grouped["x"].min()) ** 2 + (grouped["y"].max() - grouped["y"].min()) ** 2)
    spread.name = "hour_spread_m"
    joined = pd.DataFrame({"bus_id": fixes["bus_id"], "hour_key": hour_key}).join(spread, on=["bus_id", "hour_key"])
    fixes["hour_spread_m"] = joined["hour_spread_m"].to_numpy()
    fixes["running_hour"] = fixes["hour_spread_m"].fillna(0).to_numpy() > 1000
    return fixes


def feed_gaps(fixes, states, fleet_share=0.5, bucket_ms=60_000):
    """Every silence over two minutes, called a feed outage when most buses in service went quiet too."""
    minute = (fixes["at_ms"].to_numpy() // bucket_ms).astype(np.int64)
    bus = fixes["bus_id"].to_numpy()
    serving = np.isin(states, IN_SERVICE + [LAYOVER])
    heard = pd.DataFrame({"minute": minute, "bus": bus}).drop_duplicates()
    heard_per_minute = heard.groupby("minute").size()
    working = pd.DataFrame({"minute": minute[serving], "bus": bus[serving]}).drop_duplicates()
    working_per_minute = working.groupby("minute").size()
    lo, hi = minute.min(), minute.max()
    span = np.arange(lo, hi + 1)
    heard_all = heard_per_minute.reindex(span, fill_value=0).to_numpy()
    working_all = working_per_minute.reindex(span, fill_value=0).to_numpy()
    expected = pd.Series(working_all).rolling(31, center=True, min_periods=1).max().to_numpy()
    quiet = (expected >= 10) & (heard_all < (1 - fleet_share) * expected)

    gap = fixes["gap_ms"].to_numpy(dtype=float, na_value=np.nan)
    rows = np.flatnonzero(gap > SILENCE_MS)
    before = np.maximum(rows - 1, 0)
    out = pd.DataFrame(
        {
            "bus_id": bus[rows],
            "registration": fixes["registration"].to_numpy()[rows],
            "silent_from_ms": fixes["at_ms"].to_numpy()[rows] - gap[rows].astype(np.int64),
            "heard_again_ms": fixes["at_ms"].to_numpy()[rows],
            "state_before": np.array(STATES)[states[before]],
            "state_after": np.array(STATES)[states[rows]],
        }
    )
    out["silent_s"] = (out["heard_again_ms"] - out["silent_from_ms"]) / 1000
    quiet_before = np.concatenate([[0], np.cumsum(quiet)])
    first = (out["silent_from_ms"].to_numpy() // bucket_ms + 1 - lo).clip(0, len(span))
    last = (out["heard_again_ms"].to_numpy() // bucket_ms - lo).clip(0, len(span))
    out["outage_share"] = (quiet_before[last] - quiet_before[first]) / np.maximum(1, last - first)
    off = out["state_before"].isin(["parked"]) | out["state_after"].isin(["parked"]) | (out["silent_s"] > 3 * 3600)
    out["kind"] = np.where(out["outage_share"] >= 0.5, "feed_outage", np.where(off, "off_duty", "bus_silent"))
    outage_minutes = span[quiet].tolist()
    outages = _runs(outage_minutes, bucket_ms)
    return out, outages


def _runs(minutes, bucket_ms):
    runs = []
    for m in minutes:
        if runs and m == runs[-1][1] + 1:
            runs[-1][1] = m
        else:
            runs.append([m, m])
    return pd.DataFrame(
        [
            {
                "from": _colombo(a * bucket_ms),
                "to": _colombo((b + 1) * bucket_ms),
                "minutes": b - a + 1,
            }
            for a, b in runs
        ],
        columns=["from", "to", "minutes"],
    )


def _colombo(ms):
    return (datetime.datetime.fromtimestamp(ms / 1000, datetime.timezone.utc) + datetime.timedelta(milliseconds=COLOMBO_OFFSET_MS)).strftime("%Y-%m-%d %H:%M")


def share_table(labels, mask=None):
    labels = labels if mask is None else labels[mask]
    counts = np.bincount(labels, minlength=len(STATES))
    return {STATES[k]: round(counts[k] / max(1, counts.sum()), 4) for k in range(len(STATES))}


def confusion(a, b):
    table = pd.crosstab(pd.Categorical(np.array(STATES)[a], STATES), pd.Categorical(np.array(STATES)[b], STATES), dropna=False)
    table.index.name, table.columns.name = "model", "rules"
    return table


def precision_recall(predicted, truth):
    tp = int((predicted & truth).sum())
    return {
        "precision": round(tp / max(1, predicted.sum()), 3),
        "recall": round(tp / max(1, truth.sum()), 3),
        "f1": round(2 * tp / max(1, predicted.sum() + truth.sum()), 3),
    }


def recurrence(fixes, labels, state, cell_m=50):
    """How concentrated a state's fixes are: share in cells seen on 3+ days, and the top 1% of cells."""
    mask = labels == state
    cells = pd.DataFrame(
        {
            "cell": (fixes["x"].to_numpy()[mask] // cell_m).astype(np.int64) * 1_000_000
            + (fixes["y"].to_numpy()[mask] // cell_m).astype(np.int64),
            "day": fixes["day"].to_numpy()[mask],
        }
    )
    if cells.empty:
        return {"fixes": 0}
    per_cell = cells.groupby("cell").agg(fixes=("day", "size"), days=("day", "nunique"))
    ranked = per_cell["fixes"].sort_values(ascending=False)
    top = max(1, len(ranked) // 100)
    return {
        "fixes": int(mask.sum()),
        "cells": int(len(per_cell)),
        "share_in_cells_seen_3plus_days": round(per_cell.loc[per_cell["days"] >= 3, "fixes"].sum() / mask.sum(), 3),
        "share_in_top_1pct_cells": round(ranked.iloc[:top].sum() / mask.sum(), 3),
    }


def evaluate(fixes, labels, rules, gaps, outages, history):
    day = fixes["day"].to_numpy()
    test = day >= TEST_FIRST_DAY
    december = day >= "2026-12-01"
    hour = fixes["hour"].to_numpy()
    reg = fixes["registration"].to_numpy()
    known = reg == KNOWN_BROKEN
    results = {"fit_loglik_per_fix": [round(h, 4) for h in history]}

    results["share_all"] = share_table(labels)
    results["share_rules_all"] = share_table(rules)
    results["share_known_broken_bus"] = share_table(labels, known)
    results["share_by_month"] = {"october": share_table(labels, ~december), "december": share_table(labels, december)}

    raw_jump = fixes["raw_step_mps"].to_numpy(dtype=float, na_value=0.0) > JUMP_MPS
    jump = fixes["step_mps"].to_numpy(dtype=float, na_value=0.0) > JUMP_MPS
    spike = fixes["spike"].to_numpy() == 1
    off_map = fixes["stop_m"].to_numpy(dtype=float, na_value=0.0) > 20_000
    bad = spike | off_map
    broken = labels == BROKEN
    results["broken_positions"] = {
        "silver_bad_fixes": "an out-and-back spike, or more than 20 km from every stop of the route",
        "bad_fixes": int(bad.sum()),
        "off_map_fixes": int(off_map.sum()),
        "off_map_buses": int(pd.Series(reg[off_map]).nunique()),
        "spike_fixes": int(spike.sum()),
        "model": precision_recall(broken, bad),
        "rule_step_over_28_mps": precision_recall(raw_jump, bad),
        "rule_step_or_spike": precision_recall(raw_jump | spike, bad),
        "raw_jumps": int(raw_jump.sum()),
        "raw_jumps_from_repeated_positions": int((raw_jump & ~jump & ~bad).sum()),
        "known_bus": {
            "fixes": int(known.sum()),
            "bad_fixes": int(bad[known].sum()),
            "raw_jumps": int(raw_jump[known].sum()),
            "raw_jumps_from_repeated_positions": int((raw_jump & ~jump & ~bad)[known].sum()),
            "model_broken": int(broken[known].sum()),
            "model_recall_on_bad": round(broken[known & bad].mean(), 3) if (known & bad).any() else None,
        },
    }

    bus_days = (
        pd.DataFrame({"bus_id": fixes["bus_id"], "registration": reg, "day": day, "broken": broken, "bad": bad, "raw_jump": raw_jump})
        .groupby(["bus_id", "registration", "day"])
        .agg(fixes=("broken", "size"), broken=("broken", "sum"), bad=("bad", "sum"), raw_jumps=("raw_jump", "sum"))
        .reset_index()
    )
    bus_days["flagged"] = (bus_days["broken"] >= 20) & (bus_days["broken"] / bus_days["fixes"] >= 0.002)
    per_bus = bus_days.groupby("registration").agg(
        days=("day", "size"), flagged_days=("flagged", "sum"), broken=("broken", "sum"), bad=("bad", "sum")
    )
    results["broken_trackers"] = {
        "rule": "a bus-day is flagged with 20+ broken fixes and 0.2%+ of its fixes broken",
        "bus_days_flagged": int(bus_days["flagged"].sum()),
        "bus_days": int(len(bus_days)),
        "buses": int(len(per_bus)),
        "buses_flagged_on_any_day": int((per_bus["flagged_days"] > 0).sum()),
        "buses_flagged_on_half_their_days": int((per_bus["flagged_days"] >= per_bus["days"] / 2).sum()),
        "buses_with_any_off_map_fix": int(pd.Series(reg[off_map]).nunique()),
        "known_bus_flagged_days": f"{int(per_bus.loc[KNOWN_BROKEN, 'flagged_days'])} of {int(per_bus.loc[KNOWN_BROKEN, 'days'])}"
        if KNOWN_BROKEN in per_bus.index
        else None,
        "known_bus_rank_by_broken_fixes": int(per_bus["broken"].rank(ascending=False, method="min").get(KNOWN_BROKEN, 0)),
        "known_bus_rank_by_bad_fixes": int(per_bus["bad"].rank(ascending=False, method="min").get(KNOWN_BROKEN, 0)),
    }

    night = (hour >= 1) & (hour < 4)
    results["overnight"] = {
        "fixes_01_to_04": int(night.sum()),
        "fixes_01_to_04_october": int((night & ~december).sum()),
        "fixes_01_to_04_december": int((night & december).sum()),
        "share_labelled_parked": round((labels[night] == PARKED).mean(), 3) if night.any() else None,
        "share_in_service_states": round(np.isin(labels[night], IN_SERVICE).mean(), 3) if night.any() else None,
    }

    running = fixes["running_hour"].to_numpy()
    parked = labels == PARKED
    results["depot_vs_bus_hours"] = {
        "rule": "bus_hours: not running when the bus spread under 1 km in the clock hour",
        "fixes_not_running_by_rule": int((~running).sum()),
        "parked_when_rule_says_not_running": round(parked[~running].mean(), 3),
        "layover_when_rule_says_not_running": round((labels[~running] == LAYOVER).mean(), 3),
        "in_service_when_rule_says_not_running": round(np.isin(labels[~running], IN_SERVICE).mean(), 3),
        "parked_when_rule_says_running": round(parked[running].mean(), 3),
        "parked_daytime_06_to_21_december": round(parked[december & (hour >= 6) & (hour < 21)].mean(), 3),
    }

    at_stop = fixes["at_stop"].to_numpy(dtype=float, na_value=np.nan)
    last_stop = fixes["last_stop"].to_numpy(dtype=float, na_value=np.nan)
    has = december & ~np.isnan(at_stop)
    results["upstream_at_stop"] = {
        "what_it_is": "true only before the first stop of the trip (last_stop = 0): waiting at the origin terminal",
        "share_true_when_last_stop_0": round((at_stop[has & (last_stop == 0)] == 1).mean(), 3),
        "share_true_when_last_stop_above_0": round((at_stop[has & (last_stop > 0)] == 1).mean(), 4),
    }
    for name, mask in (("all_december", has), ("test_17_to_20_december", has & test)):
        truth = at_stop[mask] == 1
        results[f"origin_wait_{name}"] = {
            "fixes": int(mask.sum()),
            "upstream_at_stop_share": round(truth.mean(), 3),
            "model_layover": precision_recall(labels[mask] == LAYOVER, truth),
            "model_layover_or_parked": precision_recall(np.isin(labels[mask], [LAYOVER, PARKED]), truth),
            "rule_layover": precision_recall(rules[mask] == LAYOVER, truth),
            "model_states_when_at_stop": share_table(labels[mask][truth]),
        }

    dwell, away = _stop_silver(fixes)
    for name, mask in (("all_december", december), ("test_17_to_20_december", test)):
        results[f"stop_dwell_{name}"] = {
            "silver_dwell": "standing still (under 10 m in a minute) up to 2 min after the feed moved last_stop on",
            "silver_away": "standing still en route with no last_stop change within 3 min, over 500 m from a terminal",
            "dwell_fixes": int((dwell & mask).sum()),
            "away_fixes": int((away & mask).sum()),
            "model_on_dwell": share_table(labels, dwell & mask),
            "model_on_away": share_table(labels, away & mask),
            "rules_on_dwell": share_table(rules, dwell & mask),
            "rules_on_away": share_table(rules, away & mask),
            "model_stop_vs_dwell": precision_recall(labels[(dwell | away) & mask] == STOP, dwell[(dwell | away) & mask]),
            "rule_stop_vs_dwell": precision_recall(rules[(dwell | away) & mask] == STOP, dwell[(dwell | away) & mask]),
        }

    results["signal_vs_traffic"] = {
        STATES[s]: {**recurrence(fixes, labels, s), **_run_lengths(fixes, labels, s), "peak_share_16_to_20": round(((hour >= 16) & (hour < 20))[labels == s].mean(), 3)}
        for s in (STOP, SIGNAL, TRAFFIC, MOVING)
    }

    results["model_vs_rules_agreement"] = round((labels == rules).mean(), 3)
    short = gaps["silent_s"] <= 3 * 3600
    results["gaps"] = {
        "silences_over_2_min": int(len(gaps)),
        "by_kind": gaps["kind"].value_counts().to_dict(),
        "silent_hours_by_kind_under_3h": (gaps[short].groupby("kind")["silent_s"].sum() / 3600).round(1).to_dict(),
        "outage_runs": int(len(outages)),
        "outage_minutes": int(outages["minutes"].sum()) if len(outages) else 0,
        "longest_outages": outages.sort_values("minutes", ascending=False).head(10).to_dict("records"),
        "outages_on_14_october": outages[outages["from"].str.startswith("2026-10-14")].to_dict("records"),
    }
    return results, bus_days


def _stop_silver(fixes):
    """Silver labels for serving a stop, from upstream's stop progress, which the model never sees."""
    last = fixes["last_stop"].to_numpy(dtype=float, na_value=np.nan)
    bus = fixes["bus_id"].to_numpy()
    at = fixes["at_ms"].to_numpy()
    still = fixes["spread1_m"].to_numpy() < 10
    same_bus = np.zeros(len(fixes), dtype=bool)
    same_bus[1:] = bus[1:] == bus[:-1]
    arrived = np.zeros(len(fixes), dtype=bool)
    arrived[1:] = same_bus[1:] & (last[1:] == last[:-1] + 1)
    arrival_at = np.where(arrived, at, np.nan)
    since = pd.Series(arrival_at).groupby(bus).ffill().to_numpy()
    until = pd.Series(arrival_at).groupby(bus).bfill().to_numpy()
    after = at - since
    before = until - at
    dwell = still & (after >= 0) & (after <= 120_000)
    quiet = ~(after <= 180_000) & ~(before <= 180_000)
    away = still & quiet & (last > 0) & (fixes["terminal_m"].to_numpy() > 500)
    return dwell, away


def _run_lengths(fixes, labels, state):
    """Median and 90th percentile seconds a bus stays in a state."""
    bus = fixes["bus_id"].to_numpy()
    at = fixes["at_ms"].to_numpy()
    change = np.ones(len(labels), dtype=bool)
    change[1:] = (labels[1:] != labels[:-1]) | (bus[1:] != bus[:-1])
    run = np.cumsum(change)
    mask = labels == state
    if not mask.any():
        return {}
    spans = pd.DataFrame({"run": run[mask], "at": at[mask]}).groupby("run")["at"].agg(["min", "max"])
    seconds = (spans["max"] - spans["min"]) / 1000
    return {"runs": int(len(seconds)), "median_s": float(seconds.median()), "p90_s": float(seconds.quantile(0.9))}


def report(results, model, out_dir, seconds, sizes):
    def table(d):
        return "| " + " | ".join(d) + " |\n|" + "---|" * len(d) + "\n| " + " | ".join(f"{v:.1%}" for v in d.values()) + " |"

    lines = [
        "# Bus states: what each bus is doing at each fix",
        "",
        f"Generated by `ops/ml/bus_states.py` in {seconds:.0f} s over {sizes['fixes']:,} fixes, {sizes['buses']} buses, "
        f"{sizes['sequences']:,} runs of fixes. Trained on {sizes['train_fixes']:,} fixes (October and 9-16 December); "
        "December 17-20 is held out.",
        "",
        "## Share of fixes per state",
        "",
        "Model (Viterbi):",
        "",
        table(results["share_all"]),
        "",
        "Plain rules (rule_states), for comparison:",
        "",
        table(results["share_rules_all"]),
        "",
        f"Model and rules give the same label on {results['model_vs_rules_agreement']:.1%} of fixes.",
        "",
        "```json",
        json.dumps({k: v for k, v in results.items() if k not in ("share_all", "share_rules_all")}, indent=2, default=str),
        "```",
        "",
        "## Fitted transition matrix (rows: from, columns: to)",
        "",
        pd.DataFrame(model.transitions, index=STATES, columns=STATES).round(4).to_markdown()
        if _has_tabulate()
        else "```\n" + pd.DataFrame(model.transitions, index=STATES, columns=STATES).round(4).to_string() + "\n```",
    ]
    with open(os.path.join(out_dir, "metrics.md"), "w") as handle:
        handle.write("\n".join(lines) + "\n")


def _has_tabulate():
    try:
        import tabulate  # noqa: F401
    except ImportError:
        return False
    return True


COMPARED = (
    "share_all",
    "broken_positions",
    "overnight",
    "depot_vs_bus_hours",
    "origin_wait_test_17_to_20_december",
    "stop_dwell_test_17_to_20_december",
)


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    data_dir = sys.argv[1] if len(sys.argv) > 1 else os.path.join(here, "data")
    out_dir = sys.argv[2] if len(sys.argv) > 2 else os.path.join(here, "out", "bus_states")
    os.makedirs(out_dir, exist_ok=True)
    began = time.time()

    con = duckdb.connect()
    load(con, data_dir)
    fixes = features(con)
    fixes = add_stop_distances(con, fixes)
    fixes = add_bus_hours(fixes)
    print(f"bus_states: {len(fixes):,} fixes, features in {time.time() - began:.0f} s", flush=True)

    codes = encode(fixes)
    starts, lengths = sequences(fixes)
    seq_day = fixes["day"].to_numpy()[starts]
    train = seq_day <= TRAIN_LAST_DAY
    train_rows = np.concatenate([np.arange(s, s + n) for s, n in zip(starts[train], lengths[train])])
    train_starts = np.cumsum(np.append(0, lengths[train][:-1]))

    model = Hmm(START, prior_transitions(), prior_emissions())
    hand_labels = model.viterbi(codes, starts, lengths)
    print("bus_states: fitting", flush=True)
    history = model.fit(codes[train_rows], train_starts, lengths[train])
    labels = model.viterbi(codes, starts, lengths)
    gamma, _, _ = model.posteriors(codes, starts, lengths)
    confidence = gamma[np.arange(len(labels)), labels]
    rules = rule_states(fixes)
    gaps, outages = feed_gaps(fixes, labels)
    print(f"bus_states: decoded in {time.time() - began:.0f} s", flush=True)

    results, bus_days = evaluate(fixes, labels, rules, gaps, outages, history)
    hand_results, _ = evaluate(fixes, hand_labels, rules, gaps, outages, [])
    results["hand_set_model_before_fitting"] = {
        k: hand_results[k] for k in COMPARED
    }
    print("bus_states: fitting again with nothing frozen, for comparison", flush=True)
    free = Hmm(START, prior_transitions(), prior_emissions())
    free.fit(codes[train_rows], train_starts, lengths[train], frozen=())
    free_results, _ = evaluate(fixes, free.viterbi(codes, starts, lengths), rules, gaps, outages, [])
    results["fitted_with_nothing_frozen"] = {k: free_results[k] for k in COMPARED}
    results["mean_confidence_by_state"] = {
        STATES[k]: round(float(confidence[labels == k].mean()), 3) if (labels == k).any() else None for k in range(len(STATES))
    }
    results["low_confidence_share"] = round(float((confidence < 0.8).mean()), 3)
    results["confusion_model_vs_rules"] = confusion(labels, rules).to_dict()

    pd.DataFrame(
        {
            "bus_id": fixes["bus_id"],
            "at_ms": fixes["at_ms"],
            "state": pd.Categorical(np.array(STATES)[labels], STATES),
            "confidence": confidence.astype(np.float32),
            "rule_state": pd.Categorical(np.array(STATES)[rules], STATES),
        }
    ).to_parquet(os.path.join(out_dir, "fix_states.parquet"), index=False)
    bus_days.to_parquet(os.path.join(out_dir, "bus_days.parquet"), index=False)
    gaps.to_parquet(os.path.join(out_dir, "gaps.parquet"), index=False)
    outages.to_csv(os.path.join(out_dir, "outages.csv"), index=False)
    with open(os.path.join(out_dir, "model.json"), "w") as handle:
        json.dump(
            {
                "states": STATES,
                "features": {name: edges for name, (edges, _) in FEATURES.items()},
                "start": model.start.round(5).tolist(),
                "transitions": model.transitions.round(6).tolist(),
                "emissions": {name: e.round(5).tolist() for name, e in zip(FEATURES, model.emissions)},
            },
            handle,
            indent=1,
        )
    with open(os.path.join(out_dir, "metrics.json"), "w") as handle:
        json.dump(results, handle, indent=2, default=str)
    sizes = {
        "fixes": len(fixes),
        "buses": fixes["bus_id"].nunique(),
        "sequences": len(starts),
        "train_fixes": int(lengths[train].sum()),
    }
    report(results, model, out_dir, time.time() - began, sizes)
    print(json.dumps({k: results[k] for k in ("share_all", "broken_positions", "overnight")}, indent=1))
    print(f"bus_states: wrote {out_dir} in {time.time() - began:.0f} s", flush=True)


if __name__ == "__main__":
    main()
