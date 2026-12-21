"""Where riders board and get off, and an origin-destination matrix per route, direction and time band.

`passengers` is a ticket count: it rises as the conductor sells tickets and falls in batches as riders'
stops come up. Only October has counts (December's feed has none), and only December has the feed's
own stop progress (`last_stop`). So stop progress is inferred from GPS against the reference stops,
checked against December's `last_stop`, and then used to place October's ticket changes at stops.

Steps:
1. Match every fix to the stop sequence of its direction (a monotone Viterbi path over stop-to-stop chords).
2. Per run, when the bus reached and left each stop.
3. Place each ticket rise at a boarding stop and each fall at an alighting stop, with delay kernels
   learnt by EM, alongside a plain rule (last stop reached / nearest arrival) to show the sensitivity.
4. Boardings and alightings per stop, then an OD matrix per route, direction and time band by
   iterative proportional fitting from a distance-decay seed, with bootstrap intervals over runs.
5. Checks: December progress against `last_stop`, run balance and terminal counts, load profiles on
   held-out days, and recovery of a known OD from simulated runs.

Run from ops/ml: uv run python od_matrix.py [OUT_DIR]
"""

import datetime
import os
import sys

import duckdb
import numpy as np
import pandas as pd

HERE = os.path.dirname(os.path.abspath(__file__))
FIXES = os.path.join(HERE, "data", "fixes")
STOPS = os.path.join(HERE, "data", "reference", "stops.parquet")
OUT = os.path.join(HERE, "out", "od_matrix")
COLOMBO_OFFSET_MS = 19_800_000
BROKEN_GPS = ("WP-NE-6501",)
# A bus silent this long has parked, broken down or lost the feed, so its run ends there.
MAX_GAP_MS = 15 * 60_000
M_PER_DEG_LAT = 110_540.0
M_PER_DEG_LNG = 111_320.0 * np.cos(np.radians(6.9))

# Matching costs, in units of one SIGMA_M of distance from the stop-to-stop chord.
SIGMA_M = 60.0
MAX_COST = 15.0
ADVANCE_COST = 0.5
SKIP_COST = 4.0
# The feed counts a stop as passed once a bus is about this close; tuned against December's `last_stop`.
REACH_M = 120.0

# A ticket is sold up to 15 min after its rider got on, counted from when the bus left the stop.
BOARD_BACK = 4
BOARD_BIN_S = 30
BOARD_MAX_S = 900
# A fall is recorded from 5 min before to 10 min after the bus reaches the rider's stop.
ALIGHT_BACK, ALIGHT_AHEAD = 3, 2
ALIGHT_BIN_S = 15
ALIGHT_MIN_S, ALIGHT_MAX_S = -300, 600
EM_ITERATIONS = 60

BANDS = [(0, 7, "early"), (7, 10, "am_peak"), (10, 16, "midday"), (16, 19, "pm_peak"), (19, 24, "evening")]
# Prior shapes for IPF, as functions of trip distance d along the route. Any factor exp(-d/s) is
# absorbed by IPF's row and column scaling along a single line, so only these shapes change the answer.
SEEDS = {
    "flat": lambda d: np.ones_like(d),
    "few_under_1km": lambda d: 1 - np.exp(-d / 1_000.0),
    "few_under_2km": lambda d: 1 - np.exp(-d / 2_000.0),
    "linear": lambda d: d / 1_000.0,
    "quadratic": lambda d: (d / 1_000.0) ** 2,
}
BOOTSTRAPS = 200
ZONE_DEG = 0.02
MIN_RUNS_FOR_OD = 10


def xy(lat, lng):
    return np.asarray(lng) * M_PER_DEG_LNG, np.asarray(lat) * M_PER_DEG_LAT


def days_in(month_prefix):
    return sorted(name[:-8] for name in os.listdir(FIXES) if name.startswith(month_prefix) and name.endswith(".parquet"))


def read_fixes(days, columns, fixes_dir=FIXES, stops_path=STOPS):
    paths = ", ".join(f"'{os.path.join(fixes_dir, day + '.parquet')}'" for day in days)
    return duckdb.sql(
        f"""SELECT {columns}, coalesce(reported_at, received_at) AS at_ms
            FROM read_parquet([{paths}], union_by_name = true)
            WHERE direction_id IN (SELECT direction_id FROM read_parquet('{stops_path}'))
              AND lat IS NOT NULL AND coalesce(registration, '') NOT IN {BROKEN_GPS + ('',)}
            ORDER BY bus_id, at_ms"""
    ).df()


def read_stops(stops_path=STOPS):
    return lines_from(pd.read_parquet(stops_path))


def lines_from(stops):
    by_direction = {}
    for direction, group in stops.sort_values(["direction_id", "stop_order"]).groupby("direction_id"):
        x, y = xy(group.lat.to_numpy(), group.lng.to_numpy())
        chord = np.hypot(np.diff(x), np.diff(y))
        by_direction[direction] = {
            "route_code": group.route_code.iloc[0],
            "towards": group.name.iloc[-1],
            "x": x,
            "y": y,
            "along_m": np.r_[0.0, np.cumsum(chord)],
            "stops": group.reset_index(drop=True),
        }
    return by_direction


def split_runs(fixes):
    """A run is one bus going one direction without a long silence."""
    new = (
        (fixes.bus_id != fixes.bus_id.shift())
        | (fixes.direction_id != fixes.direction_id.shift())
        | (fixes.at_ms - fixes.at_ms.shift() > MAX_GAP_MS)
    )
    return new.cumsum()


def chord_distances(px, py, sx, sy):
    """Distance from each fix to each stop-to-stop chord, and how far along the chord it projects."""
    ax, ay = sx[:-1], sy[:-1]
    dx, dy = sx[1:] - ax, sy[1:] - ay
    length2 = np.maximum(dx * dx + dy * dy, 1.0)
    t = ((px[:, None] - ax) * dx + (py[:, None] - ay) * dy) / length2
    t = np.clip(t, 0.0, 1.0)
    ex = px[:, None] - (ax + t * dx)
    ey = py[:, None] - (ay + t * dy)
    return np.sqrt(ex * ex + ey * ey), t


def match_run(px, py, sx, sy):
    """Position along the stop sequence for each fix: 0 at the first stop, n-1 at the last.

    A Viterbi path over stop-to-stop chords that never goes backwards, so a bus passing near
    another part of its own route isn't sent there.
    """
    distance, t = chord_distances(px, py, sx, sy)
    cost = np.minimum(distance / SIGMA_M, MAX_COST)
    steps, states = cost.shape
    index = np.arange(states)
    back = np.zeros((steps, states), dtype=np.int32)
    total = cost[0].copy()
    for step in range(1, steps):
        stay = total
        advance = np.full(states, np.inf)
        advance[1:] = total[:-1] + ADVANCE_COST
        # Jumping k chords at once costs SKIP_COST per extra chord, so take a running minimum.
        shifted = np.full(states, np.inf)
        shifted[2:] = total[:-2] - SKIP_COST * index[:-2]
        best_far = np.minimum.accumulate(shifted)
        far_from = np.maximum.accumulate(np.where(shifted == best_far, index, 0)) - 2
        far = best_far + SKIP_COST * index + ADVANCE_COST - SKIP_COST
        choice = np.argmin(np.vstack([stay, advance, far]), axis=0)
        back[step] = np.where(choice == 0, index, np.where(choice == 1, index - 1, far_from))
        total = np.choose(choice, [stay, advance, far]) + cost[step]
    path = np.empty(steps, dtype=np.int32)
    path[-1] = int(np.argmin(total))
    for step in range(steps - 1, 0, -1):
        path[step - 1] = back[step, path[step]]
    position = path + t[np.arange(steps), path]
    return np.maximum.accumulate(position)


def reached_stops(position, px, py, sx, sy):
    """0-based index of the last stop reached, counting a stop once the bus is within REACH_M of it."""
    behind = np.floor(position + 1e-9).astype(int)
    ahead = np.minimum(behind + 1, len(sx) - 1)
    near = np.hypot(px - sx[ahead], py - sy[ahead]) < REACH_M
    return np.maximum.accumulate(np.where(near, ahead, behind))


def add_progress(fixes, lines):
    """Adds `run`, `position` along the stops, `reached` (comparable to the feed's `last_stop`) and
    `stop_m`, the distance to the stop last reached."""
    fixes = fixes.reset_index(drop=True).copy()
    fixes["run"] = split_runs(fixes).to_numpy()
    position = np.empty(len(fixes))
    reached = np.empty(len(fixes), dtype=np.int32)
    stop_m = np.empty(len(fixes))
    px, py = xy(fixes.lat.to_numpy(), fixes.lng.to_numpy())
    runs = fixes.run.to_numpy()
    starts = np.flatnonzero(np.r_[True, runs[1:] != runs[:-1]])
    ends = np.r_[starts[1:], len(fixes)]
    directions = fixes.direction_id.to_numpy()
    for start, end in zip(starts, ends):
        line = lines[directions[start]]
        here = slice(start, end)
        position[here] = match_run(px[here], py[here], line["x"], line["y"])
        reached[here] = reached_stops(position[here], px[here], py[here], line["x"], line["y"])
        stop_m[here] = np.hypot(px[here] - line["x"][reached[here]], py[here] - line["y"][reached[here]])
    fixes["position"] = position
    fixes["reached"] = reached
    fixes["stop_m"] = stop_m
    return fixes


def check_progress(days, lines):
    """How often the inferred stop matches the feed's `last_stop`, and how far apart the moments of
    reaching each stop are, per day and per route.

    Only fixes whose `stop_id` is the reference stop at `last_stop + 2` count: before 13 December some
    routes ran on a different stop list from today's reference.
    """
    days_out, routes_out = [], []
    for day in days:
        fixes = read_fixes([day], "bus_id, registration, direction_id, lat, lng, last_stop, stop_id")
        fixes = add_progress(fixes, lines).dropna(subset=["last_stop"])
        expected = np.array(
            [
                ids[k] if k < len(ids) else None
                for ids, k in zip(fixes.direction_id.map(lambda d: lines[d]["stops"].stop_id.to_numpy()), fixes.last_stop.astype(int) + 1)
            ]
        )
        matching = fixes.stop_id.to_numpy() == expected
        fixes["route_code"] = fixes.direction_id.map(lambda d: lines[d]["route_code"])
        kept = fixes[matching]
        days_out.append({"day": day, "fixes": len(fixes), "matching_reference": matching.mean(), **agreement(kept)})
        for route, group in kept.groupby("route_code"):
            routes_out.append({"day": day, "route_code": route, **agreement(group)})
    by_route = pd.DataFrame(routes_out)
    weights = by_route.fixes
    by_route = (
        by_route.drop(columns="day")
        .groupby("route_code")
        .apply(lambda g: pd.Series({c: np.average(g[c], weights=g.fixes) for c in g.columns if c not in ("route_code", "fixes", "passes")} | {"fixes": g.fixes.sum(), "passes": g.passes.sum()}), include_groups=False)
        .reset_index()
    )
    return pd.DataFrame(days_out), by_route


def agreement(fixes):
    gap = fixes.reached - fixes.last_stop
    mine = first_reach(fixes, "reached")
    feed = first_reach(fixes, "last_stop")
    both = pd.concat([mine.rename("mine"), feed.rename("feed")], axis=1).dropna()
    offset_s = (both.mine - both.feed) / 1000
    return {
        "fixes": len(fixes),
        "same_stop": (gap == 0).mean(),
        "within_one_stop": (gap.abs() <= 1).mean(),
        "same_stop_away_from_first": (gap[fixes.last_stop > 0] == 0).mean(),
        "passes": len(both),
        "median_offset_s": offset_s.median(),
        "passes_within_30s": (offset_s.abs() <= 30).mean(),
        "passes_within_60s": (offset_s.abs() <= 60).mean(),
    }


def first_reach(fixes, column):
    rows = fixes[fixes[column] > 0]
    times = rows.groupby(["run", rows[column].astype(int)]).at_ms.min()
    times.index.names = ["run", "stop"]
    return times


def stop_times(fixes):
    """Per run and stop: when the bus first reached it and when it last stood within REACH_M of it."""
    rows = []
    for run, group in fixes.groupby("run", sort=False):
        reached = group.reached.to_numpy()
        at = group.at_ms.to_numpy()
        near = group.stop_m.to_numpy() < REACH_M
        for stop in range(reached[0], reached[-1] + 1):
            first = np.searchsorted(reached, stop, "left")
            last = np.searchsorted(reached, stop, "right")
            if first == last:
                rows.append((run, stop, at[first], at[first]))
                continue
            standing = np.flatnonzero(near[first:last])
            leave = at[first + standing[-1]] if len(standing) else at[first]
            rows.append((run, stop, at[first], leave))
    return pd.DataFrame(rows, columns=["run", "stop", "arrive_ms", "leave_ms"])


def runs_summary(fixes, lines):
    """One row per run: direction, how far it got, its first and last counts, and whether it is complete."""
    runs = fixes.groupby("run", sort=False).agg(
        direction_id=("direction_id", "first"),
        first_stop=("reached", "min"),
        last_stop=("reached", "max"),
        start_count=("passengers", "first"),
        end_count=("passengers", "last"),
        start_ms=("at_ms", "min"),
        end_ms=("at_ms", "max"),
    )
    runs["stops"] = runs.direction_id.map(lambda d: len(lines[d]["x"]))
    runs["route_code"] = runs.direction_id.map(lambda d: lines[d]["route_code"])
    # The feed turns a bus round before its last stop, and some October routes ended short of today's
    # stop list, so a run is complete when it gets within a stop of where most runs in that direction end.
    starters = runs[(runs.first_stop <= 1) & (runs.end_ms - runs.start_ms > 10 * 60_000)]
    usual_end = starters.groupby("direction_id").last_stop.median()
    runs["usual_end"] = runs.direction_id.map(usual_end).fillna(runs.stops - 2)
    runs["complete"] = (runs.first_stop <= 1) & (runs.last_stop >= runs.usual_end - 1)
    return runs


def label_runs(runs, departures):
    """Kind of day and time band from when the bus left its first stop, in Colombo time."""
    local = pd.to_datetime(departures.reindex(runs.index) + COLOMBO_OFFSET_MS, unit="ms")
    runs = runs.copy()
    runs["day"] = local.dt.date.astype(str)
    runs["weekend"] = local.dt.day_of_week >= 5
    hour = local.dt.hour
    runs["band"] = "early"
    for low, high, name in BANDS:
        runs.loc[(hour >= low) & (hour < high), "band"] = name
    runs.loc[runs.weekend, "band"] = "weekend"
    return runs


def ticket_events(fixes):
    """Each rise and fall in the count between neighbouring fixes of a run, plus a run's opening count."""
    delta = fixes.groupby("run").passengers.diff()
    opening = fixes.run != fixes.run.shift()
    delta = delta.where(~opening, fixes.passengers)
    events = fixes.loc[delta.fillna(0) != 0, ["run", "direction_id", "at_ms", "reached"]].copy()
    events["size"] = delta[events.index].abs()
    events["kind"] = np.where(delta[events.index] > 0, "board", "alight")
    events["event"] = np.arange(len(events))
    return events.reset_index(drop=True)


def candidates(events, times, kind):
    """Every stop an event could belong to, with its offset in seconds from that stop's time."""
    chosen = events[events.kind == kind]
    offsets = range(-BOARD_BACK, 1) if kind == "board" else range(-ALIGHT_BACK, ALIGHT_AHEAD + 1)
    rows = pd.concat([chosen.assign(stop=chosen.reached + k) for k in offsets], ignore_index=True)
    rows = rows.merge(times, on=["run", "stop"])
    if kind == "board":
        rows["offset_s"] = (rows.at_ms - rows.leave_ms) / 1000
        rows = rows[(rows.arrive_ms <= rows.at_ms) & (rows.offset_s <= BOARD_MAX_S)]
        rows["bin"] = np.where(rows.offset_s <= 0, 0, 1 + (rows.offset_s // BOARD_BIN_S).astype(int))
    else:
        rows["offset_s"] = (rows.at_ms - rows.arrive_ms) / 1000
        rows = rows[(rows.offset_s >= ALIGHT_MIN_S) & (rows.offset_s <= ALIGHT_MAX_S) & (rows.stop > 0)]
        rows["bin"] = ((rows.offset_s - ALIGHT_MIN_S) // ALIGHT_BIN_S).astype(int)
    return rows.reset_index(drop=True)


def place(rows, exposure, bin_count, iterations=EM_ITERATIONS):
    """Shares of each event per candidate stop: stop weight times delay kernel, both learnt by EM.

    `exposure` counts the runs that reached each (direction, stop), so weights are per-run rates.
    """
    keys = pd.MultiIndex.from_frame(rows[["direction_id", "stop"]])
    codes, uniques = pd.factorize(keys)
    reach = exposure.reindex(uniques).fillna(1).to_numpy()
    event = pd.factorize(rows.event)[0]
    size = rows["size"].to_numpy()
    bins = rows["bin"].to_numpy()
    weight = np.ones(len(uniques))
    kernel = np.ones(bin_count) / bin_count
    if len(rows) == 0:
        return np.zeros(0), kernel
    for _ in range(iterations):
        score = weight[codes] * kernel[bins]
        share = score / np.bincount(event, score)[event]
        mass = share * size
        kernel = np.bincount(bins, mass, minlength=len(kernel)) + 1e-3
        kernel /= kernel.sum()
        weight = np.bincount(codes, mass, minlength=len(uniques)) / reach + 1e-6
    return share, kernel


def place_by_rule(rows, kind):
    """The plain alternative: boardings at the last stop reached, alightings at the nearest arrival."""
    if kind == "board":
        best = rows.groupby("event").stop.transform("max") == rows.stop
    else:
        distance = rows.offset_s.abs()
        best = distance == distance.groupby(rows.event).transform("min")
    first = best & ~rows[best].duplicated("event").reindex(rows.index, fill_value=False)
    return first.astype(float).to_numpy()


def stop_counts(events, times, runs, lines):
    """Boardings and alightings per run and stop, under the learnt placement and the plain rule."""
    exposure = times.merge(runs[["direction_id"]], left_on="run", right_index=True).groupby(["direction_id", "stop"]).size()
    parts, kernels, unplaced = [], {}, {}
    for kind in ("board", "alight"):
        rows = candidates(events, times, kind)
        bin_count = 2 + BOARD_MAX_S // BOARD_BIN_S if kind == "board" else 1 + (ALIGHT_MAX_S - ALIGHT_MIN_S) // ALIGHT_BIN_S
        share, kernel = place(rows, exposure, bin_count)
        rows["learnt"] = share * rows["size"]
        rows["rule"] = place_by_rule(rows, kind) * rows["size"]
        kernels[kind] = kernel
        chosen = events[events.kind == kind]
        lost = chosen[~chosen.event.isin(rows.event)]
        unplaced[kind] = (lost["size"].sum(), chosen["size"].sum())
        # An event with no candidate stays at the stop last reached, so counts still balance.
        lost = lost.assign(stop=lost.reached, learnt=lost["size"], rule=lost["size"])
        parts.append(pd.concat([rows, lost])[["run", "stop", "learnt", "rule"]].assign(kind=kind))
    counts = pd.concat(parts).groupby(["run", "stop", "kind"])[["learnt", "rule"]].sum().unstack("kind", fill_value=0)
    counts.columns = [f"{kind}_{method}" for method, kind in counts.columns]
    counts = counts.reindex(columns=["board_learnt", "board_rule", "alight_learnt", "alight_rule"], fill_value=0.0)
    counts = counts.reset_index()
    # Whoever is still counted at the end of a run gets off at the next stop, where the bus turns round.
    ends = runs[["direction_id", "end_count", "last_stop"]].copy()
    ends["stop"] = np.minimum(ends.last_stop + 1, ends.direction_id.map(lambda d: len(lines[d]["x"]) - 1))
    ends = ends.reset_index()[["run", "stop", "end_count"]]
    counts = counts.merge(ends, on=["run", "stop"], how="outer").fillna(0)
    for method in ("learnt", "rule"):
        counts[f"alight_{method}"] += counts.end_count
    return counts.drop(columns="end_count"), kernels, unplaced


def per_stop(counts, runs, lines, method):
    """Boardings and alightings as run-by-stop arrays per (direction, band)."""
    table = counts.merge(runs[["direction_id", "band"]], left_on="run", right_index=True)
    vectors = {}
    for (direction, band), group in runs.groupby(["direction_id", "band"]):
        n = len(lines[direction]["x"])
        board = np.zeros((len(group), n))
        alight = np.zeros((len(group), n))
        index = {run: i for i, run in enumerate(group.index)}
        rows = table[table.run.isin(index)]
        position = rows.run.map(index).to_numpy()
        stops = rows.stop.to_numpy().astype(int)
        np.add.at(board, (position, stops), rows[f"board_{method}"].to_numpy())
        np.add.at(alight, (position, stops), rows[f"alight_{method}"].to_numpy())
        vectors[(direction, band)] = (board, alight)
    return vectors


def seed_matrix(along_m, shape):
    """Trips only go forwards along the route, weighted by `shape` of their length."""
    gap = along_m[None, :] - along_m[:, None]
    return np.where(gap > 0, shape(np.maximum(gap, 0.0)), 0.0)


def choose_seed(vectors, lines):
    """Score each seed by how well an OD fitted on half the runs predicts the other half's alightings
    from their boardings, pooled over every (direction, band)."""
    errors = {name: 0.0 for name in SEEDS}
    total = 0.0
    for direction, band in vectors:
        board, alight = vectors[(direction, band)]
        if len(board) < MIN_RUNS_FOR_OD:
            continue
        along = lines[direction]["along_m"]
        fit, test = np.arange(len(board)) % 2 == 0, np.arange(len(board)) % 2 == 1
        for name, shape in SEEDS.items():
            od = ipf(seed_matrix(along, shape), board[fit].mean(axis=0), alight[fit].mean(axis=0))
            onward = np.divide(od, od.sum(axis=1, keepdims=True), out=np.zeros_like(od), where=od.sum(axis=1, keepdims=True) > 0)
            errors[name] += np.abs(board[test] @ onward - alight[test]).sum()
        total += alight[test].sum()
    return {name: error / max(total, 1e-9) for name, error in errors.items()}


def ipf(seed, rows, columns, iterations=500, tolerance=1e-6):
    """Scales the seed until its row sums match `rows` and column sums match `columns`."""
    matrix = seed.copy()
    columns = columns * rows.sum() / max(columns.sum(), 1e-9)
    for _ in range(iterations):
        row_sums = matrix.sum(axis=1)
        matrix *= np.divide(rows, row_sums, out=np.zeros_like(rows), where=row_sums > 0)[:, None]
        column_sums = matrix.sum(axis=0)
        matrix *= np.divide(columns, column_sums, out=np.zeros_like(columns), where=column_sums > 0)[None, :]
        if np.abs(matrix.sum(axis=1) - rows).max() < tolerance * max(rows.sum(), 1):
            break
    return matrix


def balance_error(matrix, rows, columns):
    """Share of trips by which the fitted matrix misses the boardings and alightings it was fitted to."""
    total = max(rows.sum(), 1e-9)
    columns = columns * rows.sum() / max(columns.sum(), 1e-9)
    return (np.abs(matrix.sum(axis=1) - rows).sum() + np.abs(matrix.sum(axis=0) - columns).sum()) / (2 * total)


def load_after(board, alight):
    """Riders on board leaving each stop."""
    return np.cumsum(board - alight)


def misallocated(estimate, truth):
    """Share of trips in a different cell from the truth, after scaling both to the same total."""
    estimate = estimate / max(estimate.sum(), 1e-9)
    truth = truth / max(truth.sum(), 1e-9)
    return np.abs(estimate - truth).sum() / 2


def fit_od(vectors, lines, rng, seed):
    """OD per (direction, band) with bootstrap intervals over runs and the spread across seeds."""
    cells, summaries = [], []
    for (direction, band), (board, alight) in vectors.items():
        runs = len(board)
        if runs < MIN_RUNS_FOR_OD:
            continue
        line = lines[direction]
        along = line["along_m"]
        b, a = board.mean(axis=0), alight.mean(axis=0)
        od = ipf(seed_matrix(along, SEEDS[seed]), b, a)
        samples = np.empty((BOOTSTRAPS,) + od.shape)
        for k in range(BOOTSTRAPS):
            pick = rng.integers(0, runs, runs)
            samples[k] = ipf(seed_matrix(along, SEEDS[seed]), board[pick].mean(axis=0), alight[pick].mean(axis=0))
        by_seed = [ipf(seed_matrix(along, shape), b, a) for shape in SEEDS.values()]
        low, high = np.percentile(samples, [5, 95], axis=0)
        seed_low, seed_high = np.min(by_seed, axis=0), np.max(by_seed, axis=0)
        names = line["stops"].name.to_numpy()
        orders = line["stops"].stop_order.to_numpy()
        origin, destination = np.nonzero(np.triu(np.ones_like(od), 1))
        cells.append(
            pd.DataFrame(
                {
                    "route_code": line["route_code"],
                    "towards": line["towards"],
                    "direction_id": direction,
                    "band": band,
                    "runs": runs,
                    "from_order": orders[origin],
                    "from_name": names[origin],
                    "to_order": orders[destination],
                    "to_name": names[destination],
                    "distance_m": (along[destination] - along[origin]).round(),
                    "trips_per_run": od[origin, destination],
                    "p5": low[origin, destination],
                    "p95": high[origin, destination],
                    "seed_low": seed_low[origin, destination],
                    "seed_high": seed_high[origin, destination],
                }
            )
        )
        lengths = [trip_length(m, along) for m in by_seed]
        summaries.append(
            {
                "route_code": line["route_code"],
                "towards": line["towards"],
                "direction_id": direction,
                "band": band,
                "runs": runs,
                "trips_per_run": b.sum(),
                "balance_error": balance_error(od, b, a),
                "mean_trip_km": trip_length(od, along),
                "mean_trip_km_p5": np.percentile([trip_length(s, along) for s in samples], 5),
                "mean_trip_km_p95": np.percentile([trip_length(s, along) for s in samples], 95),
                "mean_trip_km_seed_min": min(lengths),
                "mean_trip_km_seed_max": max(lengths),
                "bootstrap_misallocated": np.median([misallocated(s, od) for s in samples]),
                "seed_misallocated_max": max(misallocated(m, od) for m in by_seed),
            }
        )
    return pd.concat(cells, ignore_index=True), pd.DataFrame(summaries)


def trip_length(od, along_m):
    gap = along_m[None, :] - along_m[:, None]
    return float((od * gap).sum() / max(od.sum(), 1e-9) / 1000)


def zones(lines, activity):
    """Network-wide zones on a ZONE_DEG grid, each named after its busiest stop."""
    stops = pd.concat([line["stops"].assign(direction_id=d) for d, line in lines.items()], ignore_index=True)
    stops["zone"] = (
        np.floor(stops.lat / ZONE_DEG).astype(int).astype(str) + ":" + np.floor(stops.lng / ZONE_DEG).astype(int).astype(str)
    )
    busy = activity.groupby(["direction_id", "stop_order"])[["boardings", "alightings"]].sum().sum(axis=1).rename("busy")
    stops = stops.merge(busy, left_on=["direction_id", "stop_order"], right_index=True, how="left").fillna({"busy": 0})
    names = stops.sort_values("busy", ascending=False).drop_duplicates("zone").set_index("zone").name
    stops["zone_name"] = stops.zone.map(names)
    return stops[["direction_id", "stop_order", "zone", "zone_name"]]


def simulate(rng, runs=300, n=20, spacing_m=600.0, scale_m=1_500.0, riders=60):
    """Fixes from runs along a straight made-up route with a known OD, ticketed and counted the way
    the archive suggests: tickets a little after boarding, falls around arrival at the rider's stop."""
    along = np.arange(n) * spacing_m
    pull = rng.lognormal(0, 0.7, n)
    gap = along[None, :] - along[:, None]
    truth = np.where(gap > 0, (gap / scale_m) ** 2 * np.exp(-gap / scale_m), 0.0) * pull[:, None] * pull[None, :]
    truth *= riders / truth.sum()
    lat0, lng0 = 6.9, 79.85
    stops = pd.DataFrame(
        {
            "route_code": "SIM",
            "direction_id": "sim",
            "stop_order": np.arange(1, n + 1),
            "stop_id": [f"s{k}" for k in range(n)],
            "stop_code": [f"S{k}" for k in range(n)],
            "name": [f"Stop {k}" for k in range(n)],
            "lat": lat0,
            "lng": lng0 + along / M_PER_DEG_LNG,
        }
    )
    fixes = []
    flat = truth.ravel()
    for run in range(runs):
        start = 1_797_000_000_000 + run * 7_200_000
        speed = rng.uniform(3, 8)
        dwell = rng.uniform(10, 60, n)
        dwell[0] = 300
        arrive = np.empty(n)
        leave = np.empty(n)
        clock = 0.0
        for k in range(n):
            arrive[k] = clock
            leave[k] = clock + dwell[k]
            clock = leave[k] + spacing_m / speed
        trips = rng.poisson(flat)
        origin, destination = np.divmod(np.repeat(np.arange(len(flat)), trips), n)
        sold = leave[origin] + rng.exponential(90, len(origin)) - rng.uniform(0, dwell[origin])
        early = rng.random(len(origin)) < 0.3
        counted_off = arrive[destination] + np.where(early, -rng.uniform(0, 200, len(origin)), rng.exponential(5, len(origin)))
        counted_off = np.maximum(counted_off, sold + 1)
        clock_s = np.arange(0, leave[-1] - 30, 10.0)
        where = np.interp(clock_s, np.r_[arrive, leave].reshape(2, -1).T.ravel(), np.repeat(along, 2))
        count = (sold[None, :] <= clock_s[:, None]).sum(axis=1) - (counted_off[None, :] <= clock_s[:, None]).sum(axis=1)
        fixes.append(
            pd.DataFrame(
                {
                    "bus_id": f"b{run}",
                    "registration": "",
                    "direction_id": "sim",
                    "lat": lat0 + rng.normal(0, 10, len(clock_s)) / M_PER_DEG_LAT,
                    "lng": lng0 + (where + rng.normal(0, 10, len(clock_s))) / M_PER_DEG_LNG,
                    "passengers": count,
                    "at_ms": start + (clock_s * 1000).astype(np.int64),
                }
            )
        )
    return pd.concat(fixes, ignore_index=True), stops, truth


def recover(fixes, lines):
    """The whole pipeline from fixes to per-run boarding and alighting vectors, as used on October."""
    fixes = add_progress(fixes, lines)
    every_run = runs_summary(fixes, lines)
    fixes = fixes[fixes.run.isin(every_run.index[every_run.complete])]
    runs = every_run[every_run.complete]
    times = stop_times(fixes)
    departures = times[times.stop == runs.first_stop.reindex(times.run).to_numpy()].set_index("run").leave_ms
    runs = label_runs(runs, departures)
    events = ticket_events(fixes)
    counts, kernels, unplaced = stop_counts(events, times, runs, lines)
    return fixes, runs, times, counts, kernels, unplaced, every_run


def synthetic_check(rng):
    fixes, stops, truth = simulate(rng)
    lines = lines_from(stops)
    _, runs, _, counts, _, _, _ = recover(fixes, lines)
    runs = runs.assign(band="all")
    along = lines["sim"]["along_m"]
    true_b, true_a = truth.sum(axis=1), truth.sum(axis=0)
    result = {"runs": len(runs), "true_trips_per_run": truth.sum(), "true_mean_trip_km": trip_length(truth, along)}
    vectors = per_stop(counts, runs, lines, "learnt")
    scores = choose_seed(vectors, lines)
    chosen = min(scores, key=scores.get)
    result["chosen_seed"] = chosen
    for name, score in scores.items():
        result[f"seed_{name}_prediction_error"] = score
        result[f"seed_{name}_true_margins_misallocated"] = misallocated(ipf(seed_matrix(along, SEEDS[name]), true_b, true_a), truth)
    for method in ("learnt", "rule"):
        board, alight = per_stop(counts, runs, lines, method)[("sim", "all")]
        b, a = board.mean(axis=0), alight.mean(axis=0)
        od = ipf(seed_matrix(along, SEEDS[chosen]), b, a)
        result[f"{method}_boardings_off"] = np.abs(b - true_b).sum() / (2 * true_b.sum())
        result[f"{method}_alightings_off"] = np.abs(a - true_a).sum() / (2 * true_a.sum())
        result[f"{method}_od_misallocated"] = misallocated(od, truth)
        result[f"{method}_mean_trip_km"] = trip_length(od, along)
    return result


def activity_table(vectors, lines, method):
    rows = []
    for (direction, band), (board, alight) in vectors.items():
        line = lines[direction]
        stops = line["stops"]
        rows.append(
            pd.DataFrame(
                {
                    "route_code": line["route_code"],
                    "towards": line["towards"],
                    "direction_id": direction,
                    "band": band,
                    "runs": len(board),
                    "stop_order": stops.stop_order,
                    "stop_code": stops.stop_code,
                    "name": stops.name,
                    "boardings": board.sum(axis=0),
                    "alightings": alight.sum(axis=0),
                    "boardings_per_run": board.mean(axis=0),
                    "alightings_per_run": alight.mean(axis=0),
                    "load_after_per_run": load_after(board.mean(axis=0), alight.mean(axis=0)),
                    "method": method,
                }
            )
        )
    return pd.concat(rows, ignore_index=True)


def observed_loads(fixes, times):
    """Count on the last fix before the bus reaches the next stop: riders carried over each segment."""
    nxt = times.assign(stop=times.stop - 1)[["run", "stop", "arrive_ms"]]
    rows = fixes[["run", "reached", "passengers", "at_ms"]].rename(columns={"reached": "stop"})
    rows = rows.merge(nxt, on=["run", "stop"])
    rows = rows[rows.at_ms < rows.arrive_ms]
    return rows.sort_values("at_ms").groupby(["run", "stop"]).passengers.last().rename("seen").reset_index()


def check_loads(fixes, times, counts, runs, lines, train_days, seed):
    """Per (route, direction, band): load along the route rebuilt from the fitted OD, against counts.

    `in_sample` uses the same runs; `held_out` scales the OD fitted on `train_days` to each later day's
    boardings and compares with that day's counts.
    """
    observed = observed_loads(fixes, times).merge(runs[["direction_id", "band", "day"]], left_on="run", right_index=True)
    rows = []
    for method in ("learnt", "rule"):
        train_runs = runs[runs.day.isin(train_days)]
        test_runs = runs[~runs.day.isin(train_days)]
        fitted = per_stop(counts, train_runs, lines, method)
        tested = per_stop(counts, test_runs, lines, method)
        for key, (board, alight) in per_stop(counts, runs, lines, method).items():
            if len(board) < MIN_RUNS_FOR_OD:
                continue
            direction, band = key
            along = lines[direction]["along_m"]
            seen = observed[(observed.direction_id == direction) & (observed.band == band)].groupby("stop").seen.mean()
            od = ipf(seed_matrix(along, SEEDS[seed]), board.mean(axis=0), alight.mean(axis=0))
            rebuilt = load_after(od.sum(axis=1), od.sum(axis=0))
            stops = seen.index.to_numpy()
            row = {"method": method, "route_code": lines[direction]["route_code"], "towards": lines[direction]["towards"], "direction_id": direction, "band": band}
            row["in_sample_mae"] = np.abs(rebuilt[stops] - seen.to_numpy()).mean()
            row["mean_observed_load"] = seen.mean()
            if key in fitted and key in tested and len(fitted[key][0]) >= MIN_RUNS_FOR_OD and len(tested[key][0]) >= 3:
                train_od = ipf(seed_matrix(along, SEEDS[seed]), fitted[key][0].mean(axis=0), fitted[key][1].mean(axis=0))
                test_board = tested[key][0].mean(axis=0)
                scaled = train_od * np.divide(test_board, train_od.sum(axis=1), out=np.zeros_like(test_board), where=train_od.sum(axis=1) > 0)[:, None]
                predicted = load_after(scaled.sum(axis=1), scaled.sum(axis=0))
                test_seen = observed[
                    (observed.direction_id == direction) & (observed.band == band) & ~observed.day.isin(train_days)
                ].groupby("stop").seen.mean()
                stops = test_seen.index.to_numpy()
                row["held_out_mae"] = np.abs(predicted[stops] - test_seen.to_numpy()).mean()
                row["held_out_mean_observed_load"] = test_seen.mean()
                row["held_out_runs"] = len(tested[key][0])
            rows.append(row)
    return pd.DataFrame(rows)


def run_balance(fixes, counts, runs):
    """Per run: count at the end, and stops where alightings so far exceed boardings so far."""
    rows = []
    for run, group in counts.groupby("run"):
        group = group.sort_values("stop")
        for method in ("learnt", "rule"):
            load = np.cumsum(group[f"board_{method}"].to_numpy() - group[f"alight_{method}"].to_numpy())
            rows.append({"run": run, "method": method, "negative_stops": int((load < -0.5).sum()), "min_load": load.min()})
    table = pd.DataFrame(rows)
    return table.merge(runs[["end_count", "start_count"]], left_on="run", right_index=True)


def format_table(frame, digits=2):
    frame = frame.copy()
    for column in frame.columns:
        if frame[column].dtype.kind == "f":
            frame[column] = frame[column].round(digits)
    header = "| " + " | ".join(frame.columns) + " |"
    rule = "| " + " | ".join("---" for _ in frame.columns) + " |"
    body = ["| " + " | ".join(str(value) for value in row) + " |" for row in frame.itertuples(index=False)]
    return "\n".join([header, rule] + body)


def main():
    out_dir = sys.argv[1] if len(sys.argv) > 1 else OUT
    os.makedirs(out_dir, exist_ok=True)
    rng = np.random.default_rng(7)
    lines = read_stops()

    december = days_in("2026-12-")
    progress, progress_routes = check_progress(december, lines)
    progress.to_parquet(os.path.join(out_dir, "progress_check.parquet"))
    progress_routes.to_parquet(os.path.join(out_dir, "progress_check_routes.parquet"))
    print(f"progress: {np.average(progress.same_stop, weights=progress.fixes):.3f} same stop as the feed over {len(december)} December days", flush=True)

    october = days_in("2026-10-")
    fixes = read_fixes(october, "bus_id, registration, direction_id, lat, lng, passengers")
    fixes = fixes.dropna(subset=["passengers"])
    all_fixes, runs, times, counts, kernels, unplaced, every_run = recover(fixes, lines)
    print(f"october: {len(runs)} complete runs of {len(every_run)}", flush=True)

    vectors = {method: per_stop(counts, runs, lines, method) for method in ("learnt", "rule")}
    activity = pd.concat([activity_table(vectors[m], lines, m) for m in ("learnt", "rule")], ignore_index=True)
    activity.to_parquet(os.path.join(out_dir, "stop_activity.parquet"))

    seed_scores = choose_seed(vectors["learnt"], lines)
    seed = min(seed_scores, key=seed_scores.get)
    print(f"seed: {seed} from {seed_scores}", flush=True)
    od, summary = fit_od(vectors["learnt"], lines, rng, seed)
    od_rule, summary_rule = fit_od(vectors["rule"], lines, rng, seed)
    od.to_parquet(os.path.join(out_dir, "od_stops.parquet"))
    od_rule.to_parquet(os.path.join(out_dir, "od_stops_rule.parquet"))
    summary.assign(method="learnt").to_parquet(os.path.join(out_dir, "od_summary.parquet"))
    summary_rule.assign(method="rule").to_parquet(os.path.join(out_dir, "od_summary_rule.parquet"))

    zone_of = zones(lines, activity[activity.method == "learnt"])
    zoned = od.merge(zone_of.rename(columns={"stop_order": "from_order", "zone": "from_zone", "zone_name": "from_zone_name"}), on=["direction_id", "from_order"])
    zoned = zoned.merge(zone_of.rename(columns={"stop_order": "to_order", "zone": "to_zone", "zone_name": "to_zone_name"}), on=["direction_id", "to_order"])
    zoned["trips"] = zoned.trips_per_run * zoned.runs
    zone_od = (
        zoned[zoned.from_zone != zoned.to_zone]
        .groupby(["band", "from_zone", "from_zone_name", "to_zone", "to_zone_name"], as_index=False)
        .trips.sum()
        .sort_values(["band", "trips"], ascending=[True, False])
    )
    zone_od.to_parquet(os.path.join(out_dir, "od_zones.parquet"))

    pd.DataFrame(
        {"kind": ["board"] * len(kernels["board"]) + ["alight"] * len(kernels["alight"]),
         "bin": list(range(len(kernels["board"]))) + list(range(len(kernels["alight"]))),
         "share": np.r_[kernels["board"], kernels["alight"]]}
    ).to_parquet(os.path.join(out_dir, "kernels.parquet"))

    train_days = sorted(runs.day.unique())[:6]
    loads = check_loads(all_fixes, times, counts, runs, lines, train_days, seed)
    loads.to_parquet(os.path.join(out_dir, "load_check.parquet"))
    balance = run_balance(all_fixes, counts, runs)
    synthetic = synthetic_check(np.random.default_rng(11))
    pd.DataFrame([synthetic]).to_parquet(os.path.join(out_dir, "synthetic_check.parquet"))

    write_report(out_dir, seed, seed_scores, progress, progress_routes, every_run, runs, kernels, unplaced, activity, od, summary, summary_rule, zone_od, loads, balance, synthetic, train_days)
    print(f"wrote {out_dir}", flush=True)


def write_report(out_dir, seed, seed_scores, progress, progress_routes, every_run, runs, kernels, unplaced, activity, od, summary, summary_rule, zone_od, loads, balance, synthetic, train_days):
    lines_out = [f"# Origin-destination estimates, October 2026\n\nGenerated by `ops/ml/od_matrix.py` on {datetime.date.today()}.\n"]
    lines_out.append("## Numbers\n")
    lines_out.append(f"- December progress check, {len(progress)} days:\n\n" + format_table(progress, 3) + "\n")
    lines_out.append("- By route:\n\n" + format_table(progress_routes, 3) + "\n")
    complete = every_run.complete
    lines_out.append(f"- Seed chosen: {seed}. Held-out alighting error per seed: " + ", ".join(f"{k} {v:.3f}" for k, v in seed_scores.items()))
    lines_out.append(f"- October runs: {complete.sum()} complete of {len(every_run)}.")
    lines_out.append("- Runs per band:\n\n" + format_table(runs.groupby(["route_code", "band"]).size().unstack(fill_value=0).reset_index()) + "\n")
    for kind, (lost, total) in unplaced.items():
        lines_out.append(f"- {kind}: {lost:.0f} of {total:.0f} units had no candidate stop and stayed at the stop last reached.")
    board_kernel = kernels["board"]
    lines_out.append(
        "- Boarding delay kernel (share by bin; bin 0 = sold at the stop, then 30 s bins after leaving): "
        + ", ".join(f"{v:.3f}" for v in board_kernel[:12])
    )
    alight_kernel = kernels["alight"]
    centres = ALIGHT_MIN_S + ALIGHT_BIN_S * (np.arange(len(alight_kernel)) + 0.5)
    lines_out.append(
        f"- Alighting kernel: {alight_kernel[centres < 0].sum():.3f} before reaching the stop, "
        f"{alight_kernel[(centres >= 0) & (centres < 30)].sum():.3f} within 30 s after, {alight_kernel[centres >= 30].sum():.3f} later."
    )
    for method in ("learnt", "rule"):
        table = balance[balance.method == method]
        lines_out.append(f"- Runs with a negative rebuilt load ({method}): {(table.negative_stops > 0).mean():.3f}")
    lines_out.append(f"- Riders still counted at the end of a run, put off at the last stop: {runs.end_count.sum() / max(activity[activity.method == 'learnt'].alightings.sum(), 1):.3f} of all alightings.")
    lines_out.append(
        f"- End-of-run count: median {runs.end_count.median():.0f}, {(runs.end_count <= 2).mean():.3f} of runs end at 2 or fewer, mean {runs.end_count.mean():.2f}. Start count: {(runs.start_count == 0).mean():.3f} of runs start at 0."
    )
    lines_out.append("\n### Load check\n\n" + format_table(loads.groupby("method")[["in_sample_mae", "mean_observed_load", "held_out_mae", "held_out_mean_observed_load"]].mean().reset_index()) + "\n")
    lines_out.append(f"Train days for held-out: {', '.join(train_days)}.\n")
    lines_out.append("### Synthetic recovery\n\n" + format_table(pd.DataFrame([synthetic]).T.reset_index().set_axis(["measure", "value"], axis=1), 3) + "\n")
    lines_out.append("### OD summary (learnt placement)\n\n" + format_table(summary.drop(columns="direction_id")) + "\n")
    lines_out.append("### OD summary (rule placement)\n\n" + format_table(summary_rule.drop(columns="direction_id")) + "\n")
    learnt = activity[activity.method == "learnt"]
    top = learnt.groupby(["route_code", "towards", "name"]).boardings.sum().sort_values(ascending=False).head(20).reset_index()
    lines_out.append("### Busiest boarding stops (all bands, both directions)\n\n" + format_table(top, 0) + "\n")
    top_a = learnt.groupby(["route_code", "towards", "name"]).alightings.sum().sort_values(ascending=False).head(15).reset_index()
    lines_out.append("### Busiest alighting stops\n\n" + format_table(top_a, 0) + "\n")
    od = od.assign(trips=od.trips_per_run * od.runs)
    flows = od.sort_values("trips", ascending=False).groupby(["route_code", "towards"]).head(2)
    lines_out.append(
        "### Top flows per route (learnt, all bands)\n\n"
        + format_table(flows[["route_code", "towards", "band", "from_name", "to_name", "trips_per_run", "p5", "p95", "seed_low", "seed_high"]])
        + "\n"
    )
    lines_out.append("### Top zone-to-zone flows\n\n" + format_table(zone_od.groupby("band").head(5), 0) + "\n")
    with open(os.path.join(out_dir, "numbers.md"), "w") as out:
        out.write("\n".join(lines_out) + "\n")


if __name__ == "__main__":
    main()
