"""Should I wait or walk? A decision model replayed against what buses actually did.

A rider at stop O wants stop D. They can wait at O for the first bus that goes to D, walk to a
nearby stop C and wait there for the first bus from C to D, or walk all the way. Each option is
replayed against the December bus passes: for an arrival time t the option's trip time is the
walk, then the wait for the first useful bus at real pass times, then that same bus's real ride.
Training days pick the option with the lowest mean trip time per stop pair, kind of day and hour;
the last four days check that choice against always waiting.

Run from ops/ml: uv run python wait_or_walk.py
"""

import datetime
import gzip
import json
import os

import duckdb
import numpy as np
import pandas as pd

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(HERE, "data")
OUT = os.path.join(HERE, "out", "wait_or_walk")

TRAIN_DAYS = [f"2026-12-{day:02d}" for day in range(9, 17)]
TEST_DAYS = [f"2026-12-{day:02d}" for day in range(17, 21)]
COLOMBO_OFFSET_MS = 19_800_000
MINUTE_MS = 60_000

# A stop counter step wider than this leaves too much doubt about when the stops were passed.
MAX_STEP_MS = 120_000
MAX_JUMP = 3
RUN_BREAK_MS = 30 * MINUTE_MS
# Missing passes inside a run are interpolated only across short holes.
FILL_GAP_MS = 20 * MINUTE_MS
TERMINAL_RADIUS_M = 150
CLUSTER_RADIUS_M = 40

WALK_M_PER_MIN = 80
DETOUR = 1.3
MAX_WALK_TO_STOP_M = 800
# Walks past the 25 min the rule might pick are offered so the cutoff is chosen inside the grid, not at its edge.
MAX_WALK_ALL_M = 4800
RULE_LIMITS = (10, 15, 20, 25, 30, 35, 40, 45, 50, 60)
NEAR_STOPS = 6

MAX_WAIT_MS = 120 * MINUTE_MS
HORIZON_MS = 150 * MINUTE_MS
GAVE_UP_MIN = 180.0
FIRST_ARRIVAL_H = 5.5
LAST_ARRIVAL_H = 20.5
TRAIN_STEP_MIN = 5
TEST_PER_PAIR_DAY = 30
MARGIN_MIN = 1.0
MIN_DAYS = 2

BUCKETS = ["0-2", "3-5", "6-10", "11+", "not started"]


def haversine_m(lat1, lng1, lat2, lng2):
    lat1, lng1, lat2, lng2 = (np.radians(np.asarray(v, dtype=float)) for v in (lat1, lng1, lat2, lng2))
    a = np.sin((lat2 - lat1) / 2) ** 2 + np.cos(lat1) * np.cos(lat2) * np.sin((lng2 - lng1) / 2) ** 2
    return 6_371_000 * 2 * np.arcsin(np.sqrt(a))


def walk_minutes(straight_m):
    return straight_m * DETOUR / WALK_M_PER_MIN


def expected_wait(headways):
    """Mean wait for a rider turning up at random: E[h²] / 2E[h]."""
    h = np.asarray(headways, dtype=float)
    return float((h**2).mean() / (2 * h.mean()))


def day_kind(day):
    return "weekend" if datetime.date.fromisoformat(day).weekday() >= 5 else "weekday"


def local_hour(ms):
    return ((np.asarray(ms) + COLOMBO_OFFSET_MS) // 3_600_000) % 24


def day_start_ms(day):
    utc = datetime.datetime.fromisoformat(day).replace(tzinfo=datetime.timezone.utc)
    return int(utc.timestamp() * 1000) - COLOMBO_OFFSET_MS


def load_fixes(days):
    paths = ", ".join(f"'{os.path.join(DATA, 'fixes', day + '.parquet')}'" for day in days)
    return duckdb.sql(
        f"""SELECT bus_id, direction_id, last_stop, coalesce(reported_at, received_at) AS at_ms, lat, lng
            FROM read_parquet([{paths}], union_by_name = true)
            WHERE coalesce(reported_at, received_at) IS NOT NULL
            ORDER BY bus_id, at_ms"""
    ).df()


def load_stops():
    return duckdb.sql(f"SELECT * FROM read_parquet('{os.path.join(DATA, 'reference', 'stops.parquet')}')").df()


def outages_from_counts(minutes, counts):
    """Merged [start, end] ms spans where fewer than half the usual buses report at once."""
    minutes = np.asarray(minutes)
    series = pd.Series(np.asarray(counts, dtype=float), index=minutes)
    usual = series.rolling(121, center=True, min_periods=1).median()
    quiet = (series < 0.5 * usual) & (usual >= 20)
    spans = []
    for minute in series.index[quiet.to_numpy()]:
        start, end = minute * MINUTE_MS, (minute + 1) * MINUTE_MS
        if spans and start <= spans[-1][1] + 2 * MINUTE_MS:
            spans[-1][1] = end
        else:
            spans.append([start, end])
    return np.array(spans, dtype=np.int64).reshape(-1, 2)


def outages(fixes):
    minute = fixes["at_ms"].to_numpy() // MINUTE_MS
    counts = pd.Series(fixes["bus_id"].to_numpy()).groupby(minute).nunique()
    full = np.arange(minute.min(), minute.max() + 1)
    return outages_from_counts(full, counts.reindex(full, fill_value=0).to_numpy())


def overlaps_outage(times, spans):
    if len(spans) == 0:
        return np.zeros(len(times), dtype=bool)
    j = np.searchsorted(spans[:, 0], times + HORIZON_MS, side="right") - 1
    return (j >= 0) & (spans[np.maximum(j, 0), 1] >= times)


def passes(fixes, stops):
    """When each bus passed each stop, as (run, direction_id, stop_order, passed_ms).

    `last_stop` counts the stops passed and the bus is heading for stop_order last_stop + 2, so a
    rise from p to p + k passes orders p + 2 .. p + k + 1. The first stop is passed when the bus
    first leaves its surroundings, the last when it first comes within reach of it.
    """
    f = fixes.dropna(subset=["direction_id", "last_stop"]).sort_values(["bus_id", "at_ms"]).reset_index(drop=True)
    bus = f["bus_id"].to_numpy()
    direction = f["direction_id"].to_numpy()
    last = f["last_stop"].to_numpy().astype(np.int64)
    at = f["at_ms"].to_numpy().astype(np.int64)
    same_bus = np.r_[False, bus[1:] == bus[:-1]]
    prev_last = np.r_[0, last[:-1]]
    prev_at = np.r_[0, at[:-1]]
    new_run = ~same_bus | np.r_[True, direction[1:] != direction[:-1]] | (last < prev_last) | (at - prev_at > RUN_BREAK_MS)
    run = np.cumsum(new_run)
    step = at - prev_at
    jump = last - prev_last

    rows = []
    rising = ~new_run & (jump >= 1) & (jump <= MAX_JUMP) & (step <= MAX_STEP_MS)
    for k in range(1, MAX_JUMP + 1):
        hit = np.flatnonzero(rising & (jump == k))
        for i in range(1, k + 1):
            rows.append(
                pd.DataFrame(
                    {
                        "run": run[hit],
                        "direction_id": direction[hit],
                        "stop_order": prev_last[hit] + 1 + i,
                        "passed_ms": prev_at[hit] + step[hit] * i // (k + 1),
                    }
                )
            )

    ends = stops.groupby("direction_id")["stop_order"].max()
    coords = stops.set_index(["direction_id", "stop_order"])[["lat", "lng"]]
    f["run"] = run
    f["prev_at"] = np.where(new_run, at, prev_at)

    first = f[f["last_stop"] == 0].merge(coords.xs(1, level="stop_order"), left_on="direction_id", right_index=True, suffixes=("", "_stop"))
    first["far"] = haversine_m(first["lat"], first["lng"], first["lat_stop"], first["lng_stop"]) > TERMINAL_RADIUS_M
    left = first[first["far"] & ~first.groupby("run")["far"].shift(fill_value=True).astype(bool)]
    left = left.groupby("run").head(1)
    rows.append(
        pd.DataFrame(
            {
                "run": left["run"],
                "direction_id": left["direction_id"],
                "stop_order": 1,
                "passed_ms": (left["prev_at"] + left["at_ms"]) // 2,
            }
        )
    )

    f["end"] = f["direction_id"].map(ends)
    final = f[f["last_stop"] == f["end"] - 2].copy()
    final["stop_order"] = final["end"]
    final = final.merge(coords, left_on=["direction_id", "stop_order"], right_index=True, suffixes=("", "_stop"))
    final = final[haversine_m(final["lat"], final["lng"], final["lat_stop"], final["lng_stop"]) <= TERMINAL_RADIUS_M]
    final = final.groupby("run").head(1)
    rows.append(
        pd.DataFrame(
            {
                "run": final["run"],
                "direction_id": final["direction_id"],
                "stop_order": final["stop_order"],
                "passed_ms": (final["prev_at"] + final["at_ms"]) // 2,
            }
        )
    )

    out = pd.concat(rows, ignore_index=True).astype({"run": np.int64, "stop_order": np.int64, "passed_ms": np.int64})
    out = out.groupby(["run", "direction_id", "stop_order"], as_index=False)["passed_ms"].min()
    return fill_runs(out)


def fill_runs(known):
    """Interpolates passes the feed skipped inside a run when the hole is short."""
    span = known.groupby(["run", "direction_id"])["stop_order"].agg(["min", "max"]).reset_index()
    sizes = (span["max"] - span["min"] + 1).to_numpy()
    full = pd.DataFrame(
        {
            "run": np.repeat(span["run"].to_numpy(), sizes),
            "direction_id": np.repeat(span["direction_id"].to_numpy(), sizes),
            "stop_order": np.concatenate([np.arange(a, b + 1) for a, b in zip(span["min"], span["max"])]) if len(span) else [],
        }
    )
    full = full.merge(known, on=["run", "direction_id", "stop_order"], how="left")
    full["filled"] = full["passed_ms"].isna()
    t = full["passed_ms"].astype(float)
    groups = full["run"]
    before = t.groupby(groups).ffill()
    after = t.groupby(groups).bfill()
    full["passed_ms"] = t.groupby(groups).transform(lambda s: s.interpolate())
    keep = ~full["filled"] | (after - before <= FILL_GAP_MS)
    full = full[keep].copy()
    full["passed_ms"] = full["passed_ms"].round().astype(np.int64)
    return full.reset_index(drop=True)


def clusters(stops):
    """Groups stop positions on any route that share an id or stand within a few metres."""
    n = len(stops)
    parent = list(range(n))

    def root(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    lat = stops["lat"].to_numpy()
    lng = stops["lng"].to_numpy()
    ids = stops["stop_id"].to_numpy()
    for i in range(n):
        near = haversine_m(lat[i], lng[i], lat, lng) <= CLUSTER_RADIUS_M
        for j in np.flatnonzero(near | (ids == ids[i])):
            parent[root(j)] = root(i)
    labels = np.array([root(i) for i in range(n)])
    _, cluster = np.unique(labels, return_inverse=True)
    positions = stops.assign(cluster=cluster)
    info = positions.sort_values(["cluster", "stop_code"]).groupby("cluster").agg(
        code=("stop_code", "first"),
        name=("name", "first"),
        lat=("lat", "mean"),
        lng=("lng", "mean"),
        routes=("route_code", lambda r: ",".join(sorted(set(r)))),
    )
    return positions, info


def pair_events(stop_passes, positions):
    """For every run passing stop C then stop D: (c, d, run, board_ms, arrive_ms)."""
    p = stop_passes.merge(positions[["direction_id", "stop_order", "cluster"]], on=["direction_id", "stop_order"])
    con = duckdb.connect()
    con.register("p", p)
    return con.execute(
        """SELECT a.cluster AS c, b.cluster AS d, a.direction_id, a.run, min(a.passed_ms) AS board_ms, min(b.passed_ms) AS arrive_ms
           FROM p a JOIN p b ON a.run = b.run AND b.stop_order > a.stop_order AND a.cluster <> b.cluster
           GROUP BY ALL
           ORDER BY c, d, board_ms"""
    ).df()


def drop_long_way(events):
    """Leaves out directions that reach D far slower than the best one, such as the far side of a loop."""
    ride = events["arrive_ms"] - events["board_ms"]
    typical = ride.groupby([events["c"], events["d"], events["direction_id"]]).median().rename("typical").reset_index()
    typical["best"] = typical.groupby(["c", "d"])["typical"].transform("min")
    fine = typical[typical["typical"] <= 1.5 * typical["best"] + 5 * MINUTE_MS]
    return events.merge(fine[["c", "d", "direction_id"]], on=["c", "d", "direction_id"]).sort_values(["c", "d", "board_ms"], ignore_index=True)


def index_events(events):
    c = events["c"].to_numpy()
    d = events["d"].to_numpy()
    board = events["board_ms"].to_numpy()
    arrive = events["arrive_ms"].to_numpy()
    run = events["run"].to_numpy()
    cut = np.flatnonzero((c[1:] != c[:-1]) | (d[1:] != d[:-1])) + 1
    starts = np.r_[0, cut]
    stops_ = np.r_[cut, len(c)]
    return {(int(c[a]), int(d[a])): (board[a:b], arrive[a:b], run[a:b]) for a, b in zip(starts, stops_)}


def first_bus(board, arrive, at_stop_ms):
    """Index and arrival time of the first useful bus at or after each moment; NaN when none comes in time."""
    idx = np.searchsorted(board, at_stop_ms, side="left")
    ok = idx < len(board)
    safe = np.minimum(idx, len(board) - 1)
    ok &= board[safe] - at_stop_ms <= MAX_WAIT_MS
    return safe, np.where(ok, arrive[safe], np.nan)


def stops_away(run_keys, run_first, run, board_ms, t):
    """How many stops the next bus still has to pass before the rider's stop, as a bucket."""
    behind = np.searchsorted(run_keys, run * 10**13 + board_ms, side="left") - np.searchsorted(run_keys, run * 10**13 + t, side="right")
    labels = np.select([behind <= 2, behind <= 5, behind <= 10], BUCKETS[:3], BUCKETS[3])
    return np.where(run_first[run] > t, BUCKETS[4], labels)


def choose(means, days, margin=MARGIN_MIN, min_days=MIN_DAYS):
    """The option to take: the lowest mean when it beats waiting (option 0) by the margin."""
    best = int(np.nanargmin(means))
    if best != 0 and means[0] - means[best] >= margin and days >= min_days:
        return best
    return 0


def arrivals(days, rng=None):
    """Rider arrival moments: a grid for training, random draws for testing."""
    out = []
    for day in days:
        start = day_start_ms(day) + int(FIRST_ARRIVAL_H * 3_600_000)
        end = day_start_ms(day) + int(LAST_ARRIVAL_H * 3_600_000)
        if rng is None:
            times = np.arange(start, end, TRAIN_STEP_MIN * MINUTE_MS)
        else:
            times = np.sort(rng.integers(start, end, TEST_PER_PAIR_DAY))
        out.append(pd.DataFrame({"t": times, "day": day}))
    frame = pd.concat(out, ignore_index=True)
    frame["kind"] = frame["day"].map(day_kind)
    frame["hour"] = local_hour(frame["t"].to_numpy())
    return frame


def option_minutes(options, events, run_keys, run_first, origin, dest, samples):
    """Trip minutes per sample and option, with the live bucket seen from the origin."""
    t = samples["t"].to_numpy()
    out = np.full((len(t), len(options)), np.nan)
    bucket = None
    for k, (kind, stop, walk) in enumerate(options):
        if kind == "walk":
            out[:, k] = walk
            continue
        board, arrive, run = events[(stop, dest)]
        idx, reached = first_bus(board, arrive, t + walk * MINUTE_MS)
        out[:, k] = (reached - t) / MINUTE_MS
        if k == 0:
            bucket = stops_away(run_keys, run_first, run[idx], board[idx], t)
    return out, bucket


def evaluate(events, cluster_info, spans, runs, rng):
    lat = cluster_info["lat"].to_numpy()
    lng = cluster_info["lng"].to_numpy()
    by_origin = {}
    for c, d in events:
        by_origin.setdefault(c, []).append(d)

    train_samples = arrivals(TRAIN_DAYS)
    train_samples = train_samples[~overlaps_outage(train_samples["t"].to_numpy(), spans)].reset_index(drop=True)
    tables = []
    results = []
    trained = []
    for origin, dests in sorted(by_origin.items()):
        distance = haversine_m(lat[origin], lng[origin], lat, lng)
        near = [c for c in np.argsort(distance) if c != origin and distance[c] * DETOUR <= MAX_WALK_TO_STOP_M]
        test_samples = arrivals(TEST_DAYS, rng)
        test_samples = test_samples[~overlaps_outage(test_samples["t"].to_numpy(), spans)].reset_index(drop=True)
        for dest in sorted(dests):
            options = [("wait", origin, 0.0)]
            options += [("stop", int(c), walk_minutes(distance[c])) for c in near if c != dest and (int(c), dest) in events][:NEAR_STOPS]
            if distance[dest] * DETOUR <= MAX_WALK_ALL_M:
                options.append(("walk", dest, walk_minutes(distance[dest])))
            if len(options) == 1:
                continue
            replay_pair(origin, dest, options, events, runs, train_samples, test_samples, distance[dest], tables, results, trained)
    return pd.DataFrame(tables), pd.concat(results, ignore_index=True), pd.concat(trained, ignore_index=True)


def replay_pair(origin, dest, options, events, runs, train, test, straight_m, tables, results, trained):
    """Picks an option per kind of day and hour on training days, then replays the picks on test days."""
    minutes, bucket = option_minutes(options, events, *runs, origin, dest, train)
    keep = ~np.isnan(minutes[:, 0])
    minutes, bucket, train = minutes[keep], bucket[keep], train[keep]
    if len(train) == 0:
        return
    minutes = np.where(np.isnan(minutes), GAVE_UP_MIN, minutes)
    trained.append(
        pd.DataFrame(
            {
                "wait": minutes[:, 0],
                "walk_all_min": minutes[:, -1] if options[-1][0] == "walk" else np.nan,
                "bucket": bucket,
            }
        )
    )

    day_of = train["day"].to_numpy()

    def pick_for(scope, kind, rows, hour=-1, bucket="any"):
        means = minutes[rows].mean(axis=0)
        days = len(set(day_of[rows]))
        pick = choose(means, days)
        tables.append(
            {
                "origin": origin,
                "dest": dest,
                "scope": scope,
                "kind": kind,
                "hour": int(hour),
                "bucket": bucket,
                "pick": pick,
                "action": options[pick][0],
                "via": options[pick][1],
                "walk_min": options[pick][2],
                "wait_mean": means[0],
                "pick_mean": means[pick],
                "wait_p90": np.percentile(minutes[rows, 0], 90),
                "pick_p90": np.percentile(minutes[rows, pick], 90),
                "samples": len(rows),
                "days": days,
            }
        )
        return pick

    plan = {key: pick_for("hour", key[0], rows, hour=key[1]) for key, rows in train.groupby(["kind", "hour"]).indices.items()}
    pooled = {kind: pick_for("day", kind, rows) for kind, rows in train.groupby("kind").indices.items()}
    frame = pd.DataFrame({"kind": train["kind"].to_numpy(), "bucket": bucket})
    live = {key: pick_for("live", key[0], rows, bucket=key[1]) for key, rows in frame.groupby(["kind", "bucket"]).indices.items()}

    got, bucket = option_minutes(options, events, *runs, origin, dest, test)
    keep = ~np.isnan(got[:, 0])
    got, bucket, test = got[keep], bucket[keep], test[keep]
    if len(test) == 0:
        return
    got = np.where(np.isnan(got), GAVE_UP_MIN, got)
    kinds = test["kind"].to_numpy()
    hours = test["hour"].to_numpy()
    pick = np.array([plan.get((k, h), 0) for k, h in zip(kinds, hours)])
    pooled_pick = np.array([pooled.get(k, 0) for k in kinds])
    live_pick = np.array([live.get((k, u), pooled.get(k, 0)) for k, u in zip(kinds, bucket)])
    rows = np.arange(len(test))
    best = got.argmin(axis=1)
    option_kind = np.array([o[0] for o in options])
    results.append(
        pd.DataFrame(
            {
                "origin": origin,
                "dest": dest,
                "straight_m": straight_m,
                "day": test["day"].to_numpy(),
                "kind": kinds,
                "hour": hours,
                "bucket": bucket,
                "wait": got[:, 0],
                "hourly": got[rows, pick],
                "all_day": got[rows, pooled_pick],
                "live": got[rows, live_pick],
                "oracle": got[rows, best],
                "hourly_action": option_kind[pick],
                "all_day_action": option_kind[pooled_pick],
                "live_action": option_kind[live_pick],
                "oracle_action": option_kind[best],
                "via": [options[p][1] for p in pooled_pick],
                "walk_all_min": got[:, -1] if options[-1][0] == "walk" else np.nan,
            }
        )
    )


def run_index(stop_passes):
    """Sorted run-and-time keys plus each run's first pass, for counting stops between a bus and a rider."""
    ordered = stop_passes.sort_values(["run", "passed_ms"])
    keys = ordered["run"].to_numpy() * 10**13 + ordered["passed_ms"].to_numpy()
    first_pass = np.full(int(stop_passes["run"].max()) + 1, np.iinfo(np.int64).max)
    first = ordered.groupby("run")["passed_ms"].min()
    first_pass[first.index.to_numpy()] = first.to_numpy()
    return keys, first_pass


def decision_json(table, info):
    """Only the cases where the answer isn't "wait".

    stops[origin][kind] lists [dest, via, minutes saved]; live[origin][kind][bucket] lists the
    same for when the next bus is that many stops away, where it differs from the all-day answer.
    """
    code = info["code"].to_numpy()
    doc = {
        "version": 1,
        "trained_on": [TRAIN_DAYS[0], TRAIN_DAYS[-1]],
        "walk_m_per_min": WALK_M_PER_MIN,
        "detour": DETOUR,
        "via": "a stop code to walk to and wait at, or empty to walk all the way",
        "stops": {},
        "live": {},
    }

    def entry(row):
        via = "" if row.action == "walk" else code[row.via]
        return [code[row.dest], via, int(round(row.wait_mean - row.pick_mean))]

    day = table[table["scope"] == "day"]
    for row in day[day["pick"] > 0].sort_values(["origin", "kind", "dest"]).itertuples():
        doc["stops"].setdefault(code[row.origin], {}).setdefault(row.kind, []).append(entry(row))
    usual = day.set_index(["origin", "dest", "kind"])["pick"]
    live = table[table["scope"] == "live"]
    live = live[live["pick"].to_numpy() != usual.reindex(pd.MultiIndex.from_frame(live[["origin", "dest", "kind"]])).fillna(0).to_numpy()]
    for row in live.sort_values(["origin", "kind", "bucket", "dest"]).itertuples():
        bucket = doc["live"].setdefault(code[row.origin], {}).setdefault(row.kind, {}).setdefault(row.bucket, [])
        bucket.append(entry(row) if row.pick > 0 else [code[row.dest], "wait", 0])
    return doc


def hourly_json_bytes(table, info):
    """Size of the same table keyed by hour too, for comparison."""
    code = info["code"].to_numpy()
    hourly = table[(table["scope"] == "hour") & (table["pick"] > 0)]
    doc = {}
    for row in hourly.itertuples():
        via = "" if row.action == "walk" else code[row.via]
        doc.setdefault(code[row.origin], {}).setdefault(row.kind, {}).setdefault(str(row.hour), []).append([code[row.dest], via])
    raw = json.dumps(doc, separators=(",", ":")).encode()
    return {"json_bytes": len(raw), "gzip_bytes": len(gzip.compress(raw, 9))}


def main():
    os.makedirs(OUT, exist_ok=True)
    stops = load_stops()
    positions, info = clusters(stops)
    fixes = load_fixes(TRAIN_DAYS + TEST_DAYS)
    spans = outages(fixes)
    stop_passes = passes(fixes, stops)
    del fixes
    print(f"passes: {len(stop_passes)} ({stop_passes['filled'].mean():.1%} interpolated), {stop_passes['run'].nunique()} runs, {len(spans)} outages", flush=True)

    runs = run_index(stop_passes)

    every = pair_events(stop_passes, positions)
    kept = drop_long_way(every)
    print(f"long way round: dropped {len(every) - len(kept)} of {len(every)} rides", flush=True)
    events = index_events(kept)
    print(f"stops: {len(stops)} positions in {len(info)} clusters, {len(events)} stop pairs with a direct bus", flush=True)

    waits = wait_table(stop_passes, positions, info)
    waits.to_parquet(os.path.join(OUT, "waits.parquet"))

    rng = np.random.default_rng(20261221)
    table, results, trained = evaluate(events, info, spans, runs, rng)
    table.to_parquet(os.path.join(OUT, "train_table.parquet"))
    results.to_parquet(os.path.join(OUT, "test_results.parquet"))
    doc = decision_json(table, info)
    raw = json.dumps(doc, separators=(",", ":")).encode()
    with open(os.path.join(OUT, "decision_table.json"), "wb") as file:
        file.write(raw)
    stops_only = {"stops": {o: {k: [e for e in v if e[1]] for k, v in kinds.items()} for o, kinds in doc["stops"].items()}}
    stops_only_raw = json.dumps(stops_only, separators=(",", ":")).encode()
    sizes = {
        "json_bytes": len(raw),
        "gzip_bytes": len(gzip.compress(raw, 9)),
        "walk_to_stop_only": {"json_bytes": len(stops_only_raw), "gzip_bytes": len(gzip.compress(stops_only_raw, 9))},
        "hourly": hourly_json_bytes(table, info),
    }
    summary = summarise(results, table, info, spans, stop_passes, sizes, waits, trained)
    summary["direct_stop_pairs"] = len(events)
    with open(os.path.join(OUT, "summary.json"), "w") as file:
        json.dump(summary, file, indent=2, default=float)
    print(json.dumps(summary["overall"], indent=2, default=float), flush=True)


def wait_table(stop_passes, positions, info):
    """Waits for a rider turning up at random at each stop cluster, all routes together, on training days."""
    p = stop_passes.merge(positions[["direction_id", "stop_order", "cluster", "route_code"]], on=["direction_id", "stop_order"])
    p = p[p["passed_ms"] < day_start_ms(TEST_DAYS[0])]
    rows = []
    everyone = arrivals(TRAIN_DAYS)
    t = everyone["t"].to_numpy()
    for (cluster, direction), group in p.groupby(["cluster", "direction_id"]):
        board = np.sort(group["passed_ms"].to_numpy())
        idx = np.searchsorted(board, t)
        ok = idx < len(board)
        wait = np.where(ok, (board[np.minimum(idx, len(board) - 1)] - t) / MINUTE_MS, np.nan)
        ok &= wait <= 120
        samples = everyone[ok].assign(wait=wait[ok])
        gaps = np.diff(board) / MINUTE_MS
        gap_hours = local_hour(board[:-1])
        for (kind, hour), g in samples.groupby(["kind", "hour"]):
            h = gaps[(gap_hours == hour) & (gaps <= 120)]
            rows.append(
                {
                    "cluster": cluster,
                    "code": info["code"].iloc[cluster],
                    "name": info["name"].iloc[cluster],
                    "route_code": group["route_code"].iloc[0],
                    "direction_id": direction,
                    "kind": kind,
                    "hour": int(hour),
                    "mean_wait": g["wait"].mean(),
                    "p50_wait": g["wait"].median(),
                    "p90_wait": g["wait"].quantile(0.9),
                    "formula_wait": expected_wait(h) if len(h) else np.nan,
                    "samples": len(g),
                }
            )
    return pd.DataFrame(rows)


def stat(values):
    values = np.asarray(values, dtype=float)
    return {"mean": round(float(values.mean()), 2), "p50": round(float(np.median(values)), 2), "p90": round(float(np.percentile(values, 90)), 2)}


POLICIES = ["hourly", "all_day", "live"]


def apply_rule(frame, limit, brake):
    """Trip minutes under "walk all the way if it takes at most limit minutes", optionally unless the bus is within 2 stops."""
    walk = frame["walk_all_min"].to_numpy() <= limit
    if brake:
        walk &= frame["bucket"].to_numpy() != "0-2"
    return np.where(walk, frame["walk_all_min"].to_numpy(), frame["wait"].to_numpy()), walk


def rule_stats(frame, limit, brake):
    trip, walk = apply_rule(frame, limit, brake)
    wait = frame["wait"].to_numpy()
    saved = wait - trip
    return {
        "saved_mean": round(float(saved.mean()), 2),
        "saved_p90_trip": round(float(np.percentile(wait, 90) - np.percentile(trip, 90)), 2),
        "says_walk": round(float(walk.mean()), 4),
        "walk_won": round(float((saved[walk] > 0).mean()), 4) if walk.any() else None,
        "worse_by_10_plus": round(float((saved <= -10).mean()), 4),
    }


def rule_name(limit, brake):
    return f"walk_if_under_{limit}_min" + ("_unless_bus_within_2_stops" if brake else "")


def pick_rule(trained):
    """The cutoff and brake with the best mean saving on training days."""
    grid = {(limit, brake): rule_stats(trained, limit, brake) for limit in RULE_LIMITS for brake in (False, True)}
    best = max(grid, key=lambda key: grid[key]["saved_mean"])
    return best, grid


def summarise(results, table, info, spans, stop_passes, sizes, waits, trained):
    name = info["name"].to_numpy()
    r = results.copy()
    for policy in POLICIES:
        r[policy + "_saved"] = r["wait"] - r[policy]

    def block(frame):
        out = {
            "samples": len(frame),
            "pairs": int(frame.groupby(["origin", "dest"]).ngroups),
            "always_wait": stat(frame["wait"]),
            "oracle": stat(frame["oracle"]),
            "walking_won_in_hindsight": round(float((frame["oracle"] < frame["wait"] - 0.5).mean()), 4),
        }
        for policy in POLICIES:
            walks = frame[policy + "_action"] != "wait"
            saved = frame[policy + "_saved"]
            out[policy] = {
                **stat(frame[policy]),
                "saved_mean": round(float(saved.mean()), 2),
                "saved_p90_trip": round(float(np.percentile(frame["wait"], 90) - np.percentile(frame[policy], 90)), 2),
                "says_walk": round(float(walks.mean()), 4),
                "walk_won": round(float((saved[walks] > 0).mean()), 4) if walks.any() else None,
                "walk_saved_mean": round(float(saved[walks].mean()), 2) if walks.any() else None,
                "worse_by_10_plus": round(float((saved <= -10).mean()), 4),
            }
        return out

    lengths = pd.cut(r["straight_m"], [0, 700, 1500, 3000, 6000, 100_000], labels=["<0.7 km", "0.7-1.5 km", "1.5-3 km", "3-6 km", "6+ km"])
    walking = r[r["all_day_action"] != "wait"]
    by_origin = walking.groupby("origin")["all_day_saved"].agg(["sum", "mean", "count"]).sort_values("sum", ascending=False).head(12)
    by_hour = r.groupby("hour").apply(
        lambda g: pd.Series({"walk_share": (g["all_day_action"] != "wait").mean(), "saved": g["all_day_saved"].mean(), "live_saved": g["live_saved"].mean(), "wait_mean": g["wait"].mean()}),
        include_groups=False,
    )
    by_bucket = r.groupby("bucket").apply(
        lambda g: pd.Series({"samples": len(g), "wait_mean": g["wait"].mean(), "all_day_saved": g["all_day_saved"].mean(), "live_saved": g["live_saved"].mean(), "live_walk_share": (g["live_action"] != "wait").mean()}),
        include_groups=False,
    )
    actions = r.groupby("all_day_action").apply(
        lambda g: pd.Series({"share": len(g) / len(r), "saved_mean": g["all_day_saved"].mean(), "won": (g["all_day_saved"] > 0).mean()}),
        include_groups=False,
    )

    via = walking[walking["all_day_action"] == "stop"]
    via_pairs = via.groupby(["origin", "via"])["all_day_saved"].agg(["sum", "mean", "count"]).sort_values("sum", ascending=False).head(10)
    examples = walking.groupby(["origin", "dest", "all_day_action", "via"])["all_day_saved"].agg(["mean", "count"])
    examples = examples[examples["count"] >= 8].sort_values("mean", ascending=False).head(12)

    (limit, brake), train_grid = pick_rule(trained)
    chosen = {"rule": rule_name(limit, brake), "chosen_on": "training days", "test": rule_stats(r, limit, brake), "train": train_grid[(limit, brake)]}
    rules = {
        "chosen": chosen,
        "train_grid": {rule_name(*key): value for key, value in train_grid.items()},
        "diagnostic_test_grid_not_for_selection": {rule_name(l, b): rule_stats(r, l, b) for l in RULE_LIMITS for b in (False, True)},
    }
    walkable = r[r["walk_all_min"].notna()]
    by_walk = walkable.groupby([pd.cut(walkable["walk_all_min"], [0, 5, 10, 15, 20, 25, 30, 40, 50, 60]), walkable["bucket"] == "0-2"], observed=True).apply(
        lambda g: pd.Series({"samples": len(g), "walk_won": (g["walk_all_min"] < g["wait"]).mean(), "saved_mean": (g["wait"] - g["walk_all_min"]).mean()}),
        include_groups=False,
    )
    walk_all_by_minutes = [
        {"walk_min": str(span), "bus_within_2_stops": bool(near), **{k: round(float(v), 3) for k, v in row.items()}} for (span, near), row in by_walk.iterrows()
    ]

    wt = waits[waits["samples"] >= 20]
    scopes = table.groupby("scope")["pick"].agg(keys="size", walk_keys=lambda p: int((p > 0).sum()))
    return {
        "outages": [[pd.Timestamp(a + COLOMBO_OFFSET_MS, unit="ms").isoformat(), round((b - a) / MINUTE_MS)] for a, b in spans],
        "passes": {"total": len(stop_passes), "interpolated_share": round(float(stop_passes["filled"].mean()), 4)},
        "overall": block(r),
        "trips_over_1500m": block(r[r["straight_m"] > 1500]),
        "simple_rules": rules,
        "by_length_chosen_rule": {str(k): rule_stats(g, limit, brake) for k, g in r.groupby(lengths, observed=True)},
        "walk_all_by_minutes": walk_all_by_minutes,
        "by_kind": {kind: block(g) for kind, g in r.groupby("kind")},
        "by_length": {str(k): block(g) for k, g in r.groupby(lengths, observed=True)},
        "by_action": actions.round(3).to_dict(orient="index"),
        "by_hour": by_hour.round(3).to_dict(orient="index"),
        "by_bucket": by_bucket.round(3).to_dict(orient="index"),
        "top_origins": [
            {"stop": name[o], "code": info["code"].iloc[o], "saved_total": round(row["sum"]), "saved_mean": round(row["mean"], 1), "samples": int(row["count"])}
            for o, row in by_origin.iterrows()
        ],
        "top_walk_to_stop": [
            {"from": name[o], "to": name[v], "saved_mean": round(row["mean"], 1), "samples": int(row["count"]), "routes_at_to": info["routes"].iloc[v], "routes_at_from": info["routes"].iloc[o]}
            for (o, v), row in via_pairs.iterrows()
        ],
        "top_examples": [
            {"from": name[o], "to": name[d], "action": a, "via": name[v] if a == "stop" else "", "saved_mean": round(row["mean"], 1), "samples": int(row["count"])}
            for (o, d, a, v), row in examples.iterrows()
        ],
        "table": {"by_scope": scopes.to_dict(orient="index"), **sizes},
        "waits": {
            "cells": len(wt),
            "mean_wait": stat(wt["mean_wait"]),
            "p90_wait": stat(wt["p90_wait"]),
            "formula_minus_replay_mean": round(float((wt["formula_wait"] - wt["mean_wait"]).median()), 2),
        },
    }


if __name__ == "__main__":
    main()
