"""Road disruptions (flooding, closures, crashes, events) read from bus behaviour alone.

Two signals, both judged against what the same stretch of road usually looks like:

- Stalls: each route's published path is cut into 200 m cells, every bus's progress along the path
  gives the time it took to cross each cell, and a cell is anomalous when several buses take far
  longer than that cell's usual time for the hour and kind of day.
- Detours: a bus more than 150 m from both directions of its route's path for minutes, somewhere
  buses of that route are rarely seen off-path, while other buses of the route do the same.

Anomalous cells and detours close in space and time are joined into events, which are then compared
with Open-Meteo's hourly rain for Colombo.

Run from ops/ml: uv run python disruptions.py [FIRST_DAY LAST_DAY]
Writes out/disruptions/{passes.parquet,events.csv,bottlenecks.csv,hours.csv,sweep.csv,rain.json}; report.md is written by hand from them.
"""

import datetime
import json
import math
import os
import sys
import urllib.request

import duckdb
import numpy as np
import pandas as pd

HERE = os.path.dirname(os.path.abspath(__file__))
FIXES_DIR = os.path.join(HERE, "data", "fixes")
REFERENCE_DIR = os.path.join(HERE, "data", "reference")
OUT_DIR = os.path.join(HERE, "out", "disruptions")
PATHS_DIR = os.path.join(OUT_DIR, "paths")
# Cleaned and projected fixes per day, so a rerun with new thresholds skips the slow part.
CACHE_DIR = os.path.join(OUT_DIR, "projected")
PUBLIC_ROOT = "https://data.metro.manasa.ai"
USER_AGENT = "metro-ml-fetch"

COLOMBO_OFFSET_MS = 19_800_000
COLOMBO_LAT, COLOMBO_LNG = 6.93, 79.86
BROKEN_GPS = {"WP-NE-6501"}
SERVICE_HOURS = range(5, 22)

MAX_SPEED_MS = 28.0
MAX_SILENCE_MS = 120_000
CELL_M = 200.0
# Buses lay over, turn and park near terminals, so their first and last stretches say nothing about the road.
TERMINAL_MARGIN_M = 600.0
OFF_PATH_M = 150.0
# A pass over one cell longer than this is a bus parked or out of service, not a slow road.
MAX_PASS_S = 1800.0

# A pass is slow when it takes at least this many times the usual and at least this much longer.
SLOW_RATIO = 3.0
SLOW_EXCESS_S = 120.0
# The usual time for a cell and hour needs this many passes over this many dates, else the cell's all-day usual is used.
BASELINE_MIN_PASSES = 8
BASELINE_MIN_DATES = 4
# Slow passes within this distance and time of each other are one candidate disruption.
LINK_M = 400.0
LINK_MS = 30 * 60_000
STALL_MIN_BUSES = 3
# Fewer than this share of the passes through the flagged cells while it lasted being slow reads as ordinary bunching.
STALL_MIN_SLOW_SHARE = 0.5

DETOUR_MIN_S = 120.0
DETOUR_MIN_OFFSET_M = 300.0
# Further off than this is a bad position or a bus out of service, not a detour around a blocked road.
DETOUR_MAX_OFFSET_M = 3000.0
DETOUR_GRID_M = 200.0
# A grid cell where the route's buses were off-path on more than this many other dates is a usual detour or depot run.
DETOUR_USUAL_DATES = 2
DETOUR_MIN_BUSES = 2

# A minute in which fewer than this share of the usual buses report is a feed outage.
OUTAGE_SHARE = 0.5
# A cell with slow passes on at least this share of its dates is a known bottleneck, not a disruption.
CHRONIC_SHARE = 0.3
# A 15-minute window in which this share of all cell passes is slow is a citywide slowdown; the usual share is about 0.3%.
CITYWIDE_SHARE = 0.03
CITYWIDE_MIN_PASSES = 300
WINDOW_MS = 15 * 60_000

HEAVY_RAIN_MM = 5.0
WET_RAIN_MM = 1.0
DRY_DAY_MM = 2.0


def text(value):
    return "'" + value.replace("'", "''") + "'"


def local_xy(lat, lng):
    """Metres east and north of central Colombo; flat-earth is good to centimetres over 50 km here."""
    x = (np.asarray(lng) - COLOMBO_LNG) * 111_320.0 * math.cos(math.radians(COLOMBO_LAT))
    y = (np.asarray(lat) - COLOMBO_LAT) * 110_574.0
    return x, y


def fetch(url):
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(request, timeout=60) as response:
        return response.read()


def load_paths():
    """Each direction's path as a polyline in local metres, fetched once and cached."""
    manifest = json.load(open(os.path.join(REFERENCE_DIR, "manifest.json")))["files"]
    os.makedirs(PATHS_DIR, exist_ok=True)
    paths = {}
    for key, value in manifest.items():
        if not key.startswith("paths/"):
            continue
        _, route_code, direction_id = key.split("/")
        cached = os.path.join(PATHS_DIR, f"{route_code}_{direction_id}.json")
        if not os.path.exists(cached):
            with open(cached, "wb") as file:
                file.write(fetch(f"{PUBLIC_ROOT}/{value}"))
        coords = []
        for feature in json.load(open(cached))["features"]:
            geometry = feature["geometry"]
            lines = [geometry["coordinates"]] if geometry["type"] == "LineString" else geometry["coordinates"]
            for line in lines:
                coords.extend(line)
        coords = np.array(coords, dtype=float)
        paths[direction_id] = make_path(route_code, coords[:, 1], coords[:, 0])
    return paths


def make_path(route_code, lat, lng):
    x, y = local_xy(lat, lng)
    seg_len = np.hypot(np.diff(x), np.diff(y))
    keep = np.concatenate([[True], seg_len > 0])
    x, y = x[keep], y[keep]
    seg_len = np.hypot(np.diff(x), np.diff(y))
    return {
        "route_code": route_code,
        "x": x,
        "y": y,
        "cum": np.concatenate([[0.0], np.cumsum(seg_len)]),
        "length": float(seg_len.sum()),
    }


def project(path, px, py, chunk=20_000):
    """Distance along the path of each point's nearest place on it, and how far off the path it is."""
    ax, ay = path["x"][:-1], path["y"][:-1]
    dx, dy = np.diff(path["x"]), np.diff(path["y"])
    seg2 = dx * dx + dy * dy
    along = np.empty(len(px))
    offset = np.empty(len(px))
    for start in range(0, len(px), chunk):
        qx = px[start : start + chunk, None]
        qy = py[start : start + chunk, None]
        t = np.clip(((qx - ax) * dx + (qy - ay) * dy) / seg2, 0.0, 1.0)
        d2 = (ax + t * dx - qx) ** 2 + (ay + t * dy - qy) ** 2
        best = np.argmin(d2, axis=1)
        rows = np.arange(len(best))
        along[start : start + chunk] = path["cum"][best] + t[rows, best] * np.sqrt(seg2[best])
        offset[start : start + chunk] = np.sqrt(d2[rows, best])
    return along, offset


def day_kind(local_day):
    return "weekend" if local_day.weekday() >= 5 else "weekday"


def load_fixes(days):
    con = duckdb.connect()
    files = ", ".join(text(os.path.join(FIXES_DIR, f"{day}.parquet")) for day in days)
    routes = text(os.path.join(REFERENCE_DIR, "routes.parquet"))
    fixes = con.execute(
        f"""SELECT f.bus_id, f.registration, f.direction_id, r.route_code, f.lat, f.lng,
                   coalesce(f.reported_at, f.received_at) AS at_ms
            FROM read_parquet([{files}], union_by_name = true) f
            JOIN (SELECT DISTINCT direction_id, route_code FROM read_parquet({routes})) r USING (direction_id)
            WHERE f.lat IS NOT NULL AND f.lng IS NOT NULL AND coalesce(f.reported_at, f.received_at) IS NOT NULL"""
    ).df()
    return fixes


def clean(fixes):
    """Drops the broken tracker, duplicate reports, single-fix GPS spikes and fixes outside service hours."""
    fixes = fixes[~fixes["registration"].isin(BROKEN_GPS)]
    fixes = fixes.drop_duplicates(["bus_id", "at_ms"]).sort_values(["bus_id", "at_ms"]).reset_index(drop=True)
    local = pd.to_datetime(fixes["at_ms"] + COLOMBO_OFFSET_MS, unit="ms")
    fixes["local"] = local
    fixes["hour"] = local.dt.hour
    fixes["date"] = local.dt.date.astype(str)
    fixes = fixes[fixes["hour"].isin(SERVICE_HOURS)].reset_index(drop=True)
    fixes["x"], fixes["y"] = local_xy(fixes["lat"].to_numpy(), fixes["lng"].to_numpy())
    for _ in range(3):
        fixes = drop_spikes(fixes)
    return fixes


def step_speed(fixes, shift):
    same = fixes["bus_id"].eq(fixes["bus_id"].shift(shift))
    dist = np.hypot(fixes["x"] - fixes["x"].shift(shift), fixes["y"] - fixes["y"].shift(shift))
    dt = (fixes["at_ms"] - fixes["at_ms"].shift(shift)).abs() / 1000.0
    return (dist / dt.clip(lower=1.0)).where(same, 0.0).fillna(0.0)


def drop_spikes(fixes):
    """A fix that is impossibly far from both its neighbours is a spike; one far from only one is a jump the trip split handles."""
    before = step_speed(fixes, 1)
    after = step_speed(fixes, -1)
    return fixes[~((before > MAX_SPEED_MS) & (after > MAX_SPEED_MS))].reset_index(drop=True)


def feed_outages(fixes):
    """Minutes when most of the fleet went quiet at once, as a set of epoch minutes."""
    minute = fixes["at_ms"] // 60_000
    counts = fixes.assign(minute=minute).groupby("minute")["bus_id"].nunique()
    full = counts.reindex(np.arange(counts.index.min(), counts.index.max() + 1), fill_value=0)
    usual = full.rolling(121, center=True, min_periods=30).median()
    quiet = full[(full < OUTAGE_SHARE * usual) & (usual >= 10)]
    return set(int(m) for m in quiet.index)


def project_fixes(fixes, paths):
    """Along-path distance on the bus's own direction, and the offset from the nearer of its route's two paths."""
    fixes["along"] = np.nan
    fixes["offset"] = np.nan
    fixes["route_offset"] = np.nan
    by_route = {}
    for direction_id, path in paths.items():
        by_route.setdefault(path["route_code"], []).append(direction_id)
    for direction_id, path in paths.items():
        rows = fixes.index[fixes["direction_id"] == direction_id]
        if len(rows) == 0:
            continue
        px, py = fixes.loc[rows, "x"].to_numpy(), fixes.loc[rows, "y"].to_numpy()
        along, offset = project(path, px, py)
        fixes.loc[rows, "along"] = along
        fixes.loc[rows, "offset"] = offset
        route_offset = offset
        for other in by_route[path["route_code"]]:
            if other != direction_id:
                route_offset = np.minimum(route_offset, project(paths[other], px, py)[1])
        fixes.loc[rows, "route_offset"] = route_offset
    return fixes


def trips(fixes):
    """Numbers each unbroken run of a bus along one direction: a new trip starts at a silence, direction change, jump or reversal."""
    prev_bus = fixes["bus_id"].shift()
    gap = fixes["at_ms"] - fixes["at_ms"].shift()
    back = fixes["along"].shift() - fixes["along"]
    fwd_speed = (-back) / (gap / 1000.0).clip(lower=1.0)
    new_trip = (
        fixes["bus_id"].ne(prev_bus)
        | fixes["direction_id"].ne(fixes["direction_id"].shift())
        | (gap > MAX_SILENCE_MS)
        | (back > 1000.0)
        | (fwd_speed > MAX_SPEED_MS)
    )
    return new_trip.cumsum()


def cell_passes(fixes, paths):
    """One row per bus per 200 m cell it fully crossed, with the time it took."""
    on = fixes[fixes["offset"] <= OFF_PATH_M].copy()
    on["trip"] = trips(on)
    on["progress"] = on.groupby("trip")["along"].cummax()
    prev_progress = on.groupby("trip")["progress"].shift()
    prev_ms = on.groupby("trip")["at_ms"].shift()
    step = on[prev_progress.notna() & (on["progress"] > prev_progress)].copy()
    step["a0"] = prev_progress[step.index]
    step["t0"] = prev_ms[step.index]
    first = np.floor(step["a0"] / CELL_M).astype(int) + 1
    last = np.floor(step["progress"] / CELL_M).astype(int)
    crosses = (last - first + 1).clip(lower=0)
    step = step[crosses > 0]
    first, crosses = first[crosses > 0], crosses[crosses > 0]
    rep = step.loc[step.index.repeat(crosses)].reset_index(drop=True)
    offsets = np.concatenate([np.arange(n) for n in crosses])
    rep["boundary"] = np.repeat(first.to_numpy(), crosses.to_numpy()) + offsets
    frac = (rep["boundary"] * CELL_M - rep["a0"]) / (rep["progress"] - rep["a0"])
    rep["cross_ms"] = rep["t0"] + frac * (rep["at_ms"] - rep["t0"])

    nxt = rep.groupby("trip")
    rep["next_boundary"] = nxt["boundary"].shift(-1)
    rep["next_ms"] = nxt["cross_ms"].shift(-1)
    passes = rep[rep["next_boundary"] == rep["boundary"] + 1].copy()
    passes["cell"] = passes["boundary"].astype(int)
    passes["seconds"] = (passes["next_ms"] - passes["cross_ms"]) / 1000.0
    length = passes["direction_id"].map({d: p["length"] for d, p in paths.items()})
    mid = (passes["cell"] + 0.5) * CELL_M
    passes = passes[(mid > TERMINAL_MARGIN_M) & (mid < length - TERMINAL_MARGIN_M) & (passes["seconds"] <= MAX_PASS_S)]
    passes["enter_ms"] = passes["cross_ms"].round().astype("int64")
    local = pd.to_datetime(passes["enter_ms"] + COLOMBO_OFFSET_MS, unit="ms")
    passes["hour"] = local.dt.hour
    passes["date"] = local.dt.date.astype(str)
    passes["days"] = [day_kind(d) for d in local.dt.date]
    return passes[["bus_id", "route_code", "direction_id", "cell", "enter_ms", "seconds", "date", "hour", "days"]].reset_index(drop=True)


def cell_xy(paths, direction_id, cell):
    path = paths[direction_id]
    along = (np.asarray(cell) + 0.5) * CELL_M
    x = np.interp(along, path["cum"], path["x"])
    y = np.interp(along, path["cum"], path["y"])
    return x, y


def baselines(passes):
    """Usual seconds per cell, kind of day and hour, falling back to the cell's all-day usual where the hour is thin."""
    hourly = (
        passes.groupby(["direction_id", "cell", "days", "hour"])
        .agg(base_s=("seconds", "median"), base_n=("seconds", "size"), base_dates=("date", "nunique"))
        .reset_index()
    )
    hourly = hourly[(hourly["base_n"] >= BASELINE_MIN_PASSES) & (hourly["base_dates"] >= BASELINE_MIN_DATES)]
    overall = passes.groupby(["direction_id", "cell"])["seconds"].median().rename("cell_s").reset_index()
    return hourly, overall


def flag_slow(passes):
    hourly, overall = baselines(passes)
    passes = passes.merge(hourly[["direction_id", "cell", "days", "hour", "base_s"]], how="left", on=["direction_id", "cell", "days", "hour"])
    passes = passes.merge(overall, how="left", on=["direction_id", "cell"])
    passes["usual_s"] = passes["base_s"].fillna(passes["cell_s"])
    passes["excess_s"] = passes["seconds"] - passes["usual_s"]
    passes["slow"] = (passes["seconds"] >= SLOW_RATIO * passes["usual_s"]) & (passes["excess_s"] >= SLOW_EXCESS_S)
    dates = passes.groupby(["direction_id", "cell"])["date"].nunique().rename("dates")
    slow_dates = passes[passes["slow"]].groupby(["direction_id", "cell"])["date"].nunique().rename("slow_dates")
    chronic = (slow_dates.reindex(dates.index, fill_value=0) / dates >= CHRONIC_SHARE).rename("chronic").reset_index()
    passes = passes.merge(chronic, how="left", on=["direction_id", "cell"])
    return passes.drop(columns=["base_s", "cell_s"])


class Groups:
    def __init__(self, n):
        self.parent = list(range(n))

    def find(self, i):
        while self.parent[i] != i:
            self.parent[i] = self.parent[self.parent[i]]
            i = self.parent[i]
        return i

    def join(self, i, j):
        self.parent[self.find(i)] = self.find(j)


def link(xs, ys, ts, near_m, near_ms):
    """Connected components of points that are within near_m and near_ms of another point."""
    xs, ys, ts = np.asarray(xs, dtype=float), np.asarray(ys, dtype=float), np.asarray(ts, dtype=float)
    n = len(xs)
    groups = Groups(n)
    order = np.argsort(ts)
    xs, ys, ts = xs[order], ys[order], ts[order]
    for i in range(n):
        j = i + 1
        while j < n and ts[j] - ts[i] <= near_ms:
            if math.hypot(xs[j] - xs[i], ys[j] - ys[i]) <= near_m:
                groups.join(int(order[i]), int(order[j]))
            j += 1
    return np.array([groups.find(i) for i in range(n)])


def stall_events(passes, paths, outages):
    slow = passes[passes["slow"] & ~passes["chronic"]].copy()
    if outages:
        start_min = slow["enter_ms"] // 60_000
        end_min = (slow["enter_ms"] + slow["seconds"] * 1000) // 60_000
        touched = [any(m in outages for m in range(int(a), int(b) + 1)) for a, b in zip(start_min, end_min)]
        slow = slow[~np.array(touched, dtype=bool)]
    if slow.empty:
        return pd.DataFrame()
    slow["x"], slow["y"] = np.nan, np.nan
    for direction_id, rows in slow.groupby("direction_id").groups.items():
        slow.loc[rows, "x"], slow.loc[rows, "y"] = cell_xy(paths, direction_id, slow.loc[rows, "cell"])
    mid_ms = slow["enter_ms"] + slow["seconds"] * 500
    slow["group"] = link(slow["x"], slow["y"], mid_ms, LINK_M, LINK_MS)

    events = []
    for _, group in slow.groupby("group"):
        if group["bus_id"].nunique() < STALL_MIN_BUSES:
            continue
        start, end = int(group["enter_ms"].min()), int((group["enter_ms"] + group["seconds"] * 1000).max())
        cells = group[["direction_id", "cell"]].drop_duplicates()
        during = passes.merge(cells, on=["direction_id", "cell"])
        during = during[(during["enter_ms"] >= start) & (during["enter_ms"] <= end)]
        share = during["slow"].mean() if len(during) else 1.0
        if share < STALL_MIN_SLOW_SHARE:
            continue
        events.append(
            {
                "kind": "stall",
                "start_ms": start,
                "end_ms": end,
                "x": float(group["x"].median()),
                "y": float(group["y"].median()),
                "routes": ",".join(sorted(group["route_code"].unique())),
                "buses": int(group["bus_id"].nunique()),
                "cells": int(len(cells)),
                "slow_share": round(float(share), 2),
                "excess_bus_min": round(float(group["excess_s"].sum() / 60.0), 1),
                "worst_ratio": round(float((group["seconds"] / group["usual_s"]).max()), 1),
            }
        )
    return pd.DataFrame(events)


def detour_runs(fixes, paths):
    """Spells of a bus away from both directions of its route, long and far enough to be a detour, between two on-route spells."""
    f = fixes.reset_index(drop=True)
    off = (f["route_offset"] > OFF_PATH_M).to_numpy()
    length = f["direction_id"].map({d: p["length"] for d, p in paths.items()})
    gap = f["at_ms"] - f["at_ms"].shift()
    change = (off != np.roll(off, 1)) | f["bus_id"].ne(f["bus_id"].shift()).to_numpy() | (gap > MAX_SILENCE_MS).to_numpy()
    change[0] = True
    f["spell"] = np.cumsum(change)
    f["off"] = off
    f["near_terminal"] = (f["along"] < 1000.0) | (f["along"] > length - 1000.0)
    spells = f.groupby("spell").agg(
        bus_id=("bus_id", "first"),
        route_code=("route_code", "first"),
        direction_id=("direction_id", "first"),
        date=("date", "first"),
        off=("off", "first"),
        start_ms=("at_ms", "first"),
        end_ms=("at_ms", "last"),
        first_x=("x", "first"),
        first_y=("y", "first"),
        last_x=("x", "last"),
        last_y=("y", "last"),
        first_terminal=("near_terminal", "first"),
        last_terminal=("near_terminal", "last"),
        max_offset_m=("route_offset", "max"),
    )
    prev, nxt = spells.shift(1), spells.shift(-1)
    spells["left_x"], spells["left_y"] = prev["last_x"], prev["last_y"]
    moved = np.hypot(spells["last_x"] - spells["first_x"], spells["last_y"] - spells["first_y"])
    keep = (
        spells["off"]
        & ((spells["end_ms"] - spells["start_ms"]) / 1000.0 >= DETOUR_MIN_S)
        & (spells["max_offset_m"] >= DETOUR_MIN_OFFSET_M)
        & (spells["max_offset_m"] <= DETOUR_MAX_OFFSET_M)
        & (moved >= 200.0)
        & prev["bus_id"].eq(spells["bus_id"]) & ~prev["off"].astype(bool) & ~prev["last_terminal"].astype(bool)
        & (spells["start_ms"] - prev["end_ms"] <= MAX_SILENCE_MS)
        & nxt["bus_id"].eq(spells["bus_id"]) & ~nxt["off"].astype(bool) & ~nxt["first_terminal"].astype(bool)
        & (nxt["start_ms"] - spells["end_ms"] <= MAX_SILENCE_MS)
    )
    runs = spells[keep].copy()
    grid = f[f["spell"].isin(runs.index)]
    cells = grid.assign(gx=(grid["x"] // DETOUR_GRID_M).astype(int), gy=(grid["y"] // DETOUR_GRID_M).astype(int)).groupby("spell")[["gx", "gy"]].apply(
        lambda g: set(zip(g["gx"], g["gy"]))
    )
    runs["cells"] = cells.reindex(runs.index)
    columns = ["bus_id", "route_code", "direction_id", "date", "start_ms", "end_ms", "left_x", "left_y", "max_offset_m", "cells"]
    return runs[columns].reset_index(drop=True)


def usual_off_path(fixes):
    """For each route and 200 m grid cell, the dates its buses were off-path there."""
    off = fixes[fixes["route_offset"] > OFF_PATH_M]
    gx = (off["x"] // DETOUR_GRID_M).astype(int)
    gy = (off["y"] // DETOUR_GRID_M).astype(int)
    seen = pd.DataFrame({"route_code": off["route_code"], "gx": gx, "gy": gy, "date": off["date"]}).drop_duplicates()
    return {key: set(group["date"]) for key, group in seen.groupby(["route_code", "gx", "gy"])}


def detour_events(runs, usual):
    if runs.empty:
        return pd.DataFrame()

    def novel(row):
        other_dates = [len(usual.get((row["route_code"], gx, gy), set()) - {row["date"]}) for gx, gy in row["cells"]]
        return np.mean([n <= DETOUR_USUAL_DATES for n in other_dates])

    runs = runs.copy()
    runs["novelty"] = runs.apply(novel, axis=1)
    runs = runs[runs["novelty"] >= 0.5].reset_index(drop=True)
    if runs.empty:
        return pd.DataFrame()
    runs["group"] = link(runs["left_x"], runs["left_y"], runs["start_ms"], 500.0, 60 * 60_000)
    events = []
    for _, group in runs.groupby("group"):
        if group["bus_id"].nunique() < DETOUR_MIN_BUSES:
            continue
        events.append(
            {
                "kind": "detour",
                "start_ms": int(group["start_ms"].min()),
                "end_ms": int(group["end_ms"].max()),
                "x": float(group["left_x"].median()),
                "y": float(group["left_y"].median()),
                "routes": ",".join(sorted(group["route_code"].unique())),
                "buses": int(group["bus_id"].nunique()),
                "cells": int(len(set().union(*group["cells"]))),
                "max_offset_m": round(float(group["max_offset_m"].max())),
                "excess_bus_min": round(float(((group["end_ms"] - group["start_ms"]) / 60_000).sum()), 1),
            }
        )
    return pd.DataFrame(events)


def windows(passes):
    """Share of cell passes that were slow in each 15-minute window across the whole network."""
    w = passes.assign(window=passes["enter_ms"] // WINDOW_MS).groupby("window").agg(
        passes=("slow", "size"), slow=("slow", "sum"), routes=("route_code", "nunique")
    )
    w["share"] = w["slow"] / w["passes"]
    return w


def citywide_events(passes, paths):
    """Runs of 15-minute windows in which slow passes are several times their usual share everywhere at once."""
    w = windows(passes)
    hot = w[(w["share"] >= CITYWIDE_SHARE) & (w["passes"] >= CITYWIDE_MIN_PASSES)].index.to_numpy()
    if len(hot) == 0:
        return pd.DataFrame()
    runs = np.split(hot, np.where(np.diff(hot) > 1)[0] + 1)
    events = []
    for run in runs:
        start, end = int(run[0]) * WINDOW_MS, (int(run[-1]) + 1) * WINDOW_MS
        slow = passes[passes["slow"] & (passes["enter_ms"] >= start) & (passes["enter_ms"] < end)].copy()
        slow["x"], slow["y"] = np.nan, np.nan
        for direction_id, rows in slow.groupby("direction_id").groups.items():
            slow.loc[rows, "x"], slow.loc[rows, "y"] = cell_xy(paths, direction_id, slow.loc[rows, "cell"])
        events.append(
            {
                "kind": "citywide",
                "start_ms": start,
                "end_ms": end,
                "x": float(slow["x"].median()),
                "y": float(slow["y"].median()),
                "routes": ",".join(sorted(slow["route_code"].unique())),
                "buses": int(slow["bus_id"].nunique()),
                "cells": int(len(slow[["direction_id", "cell"]].drop_duplicates())),
                "slow_share": round(float(w.loc[run, "share"].max()), 3),
                "excess_bus_min": round(float(slow["excess_s"].sum() / 60.0), 1),
            }
        )
    return pd.DataFrame(events)


def name_places(events):
    stops = pd.read_parquet(os.path.join(REFERENCE_DIR, "stops.parquet"))
    sx, sy = local_xy(stops["lat"].to_numpy(), stops["lng"].to_numpy())
    names, dists = [], []
    for x, y in zip(events["x"], events["y"]):
        d = np.hypot(sx - x, sy - y)
        i = int(np.argmin(d))
        names.append(stops["name"].iloc[i])
        dists.append(int(d[i]))
    events["near_stop"] = names
    events["stop_m"] = dists
    events["lat"] = (COLOMBO_LAT + events["y"] / 110_574.0).round(5)
    events["lng"] = (COLOMBO_LNG + events["x"] / (111_320.0 * math.cos(math.radians(COLOMBO_LAT)))).round(5)
    return events


def rain(first_day, last_day):
    """Hourly rain in Colombo, local time, from the Open-Meteo archive, filled from its forecast API where the archive lags."""
    cached = os.path.join(OUT_DIR, "rain.json")
    if os.path.exists(cached):
        hourly = json.load(open(cached))
        if hourly["time"][0][:10] <= first_day and hourly["time"][-1][:10] >= last_day and None not in hourly["precipitation"]:
            return to_rain_frame(hourly)
    query = f"latitude={COLOMBO_LAT}&longitude={COLOMBO_LNG}&start_date={first_day}&end_date={last_day}&hourly=precipitation&timezone=Asia%2FColombo"
    hourly = json.loads(fetch(f"https://archive-api.open-meteo.com/v1/archive?{query}"))["hourly"]
    if None in hourly["precipitation"]:
        forecast = json.loads(fetch(f"https://api.open-meteo.com/v1/forecast?{query}"))["hourly"]
        filled = dict(zip(forecast["time"], forecast["precipitation"]))
        hourly["precipitation"] = [v if v is not None else filled.get(t) for t, v in zip(hourly["time"], hourly["precipitation"])]
    with open(cached, "w") as file:
        json.dump(hourly, file)
    return to_rain_frame(hourly)


def to_rain_frame(hourly):
    frame = pd.DataFrame({"time": pd.to_datetime(hourly["time"]), "rain_mm": hourly["precipitation"]})
    frame["date"] = frame["time"].dt.date.astype(str)
    frame["hour"] = frame["time"].dt.hour
    frame["rain_3h_mm"] = frame["rain_mm"].rolling(3, min_periods=1).sum()
    return frame[["date", "hour", "rain_mm", "rain_3h_mm"]]


def hour_table(events, passes, fixes, rain_frame):
    """One row per service hour with buses on the road: disruptions that started, the network's slow share, and the rain."""
    hours = fixes.groupby(["date", "hour"])["bus_id"].nunique().rename("buses").reset_index()
    hours = hours[hours["buses"] >= 10]
    slow = passes.groupby(["date", "hour"]).agg(passes=("slow", "size"), slow_share=("slow", "mean")).reset_index()
    hours = hours.merge(slow, how="left", on=["date", "hour"])
    for kind, column in (("local", "local_events"), ("citywide", "citywide_events")):
        chosen = events[events["kind"] == "citywide"] if kind == "citywide" else events[events["kind"] != "citywide"]
        counts = chosen.groupby(["date", "hour"]).size().rename(column).reset_index()
        hours = hours.merge(counts, how="left", on=["date", "hour"])
        hours[column] = hours[column].fillna(0).astype(int)
    return hours.merge(rain_frame, how="left", on=["date", "hour"])


def shuffle_dates(hours, statistic, rng, shuffles):
    """How often giving each date the rain of another date in the same month makes the statistic at least as large.

    Shuffling within a month keeps October's wetter weather and different fleet from passing for a rain effect.
    """
    observed = statistic(hours["rain_3h_mm"].to_numpy())
    dates = hours["date"].to_numpy()
    unique = np.unique(dates)
    months = {}
    for d in unique:
        months.setdefault(d[:7], []).append(d)
    by_date = {d: hours.loc[hours["date"] == d].set_index("hour")["rain_3h_mm"] for d in unique}
    at_least = 0
    for _ in range(shuffles):
        mapping = {}
        for group in months.values():
            mapping.update(zip(group, rng.permutation(group)))
        rain = np.array([by_date[mapping[d]].get(h, np.nan) for d, h in zip(dates, hours["hour"])])
        at_least += statistic(np.nan_to_num(rain)) >= observed
    return observed, (at_least + 1) / (shuffles + 1)


def rain_effect(hours, column, shuffles=2000):
    """Share of hours with an event by rain class, the wet/dry ratio, and its date-shuffle p-value."""
    hit = (hours[column] > 0).to_numpy()

    def ratio(rain):
        wet = rain >= WET_RAIN_MM
        dry_rate = hit[~wet].mean() if (~wet).any() else 0.0
        return (hit[wet].mean() if wet.any() else 0.0) / dry_rate if dry_rate > 0 else float("inf")

    observed, p = shuffle_dates(hours, ratio, np.random.default_rng(0), shuffles)
    classes = pd.cut(hours["rain_3h_mm"].fillna(0), [-1, 0.1, WET_RAIN_MM, HEAVY_RAIN_MM, 1e9], labels=["dry", "drizzle", "wet", "heavy"])
    table = hours.assign(rain=classes, hit=hit).groupby("rain", observed=False).agg(hours=("hit", "size"), with_event=("hit", "sum"))
    table["share"] = (table["with_event"] / table["hours"]).round(3)
    return table, observed, p


def slow_rain_correlation(hours, shuffles=2000):
    """Rank correlation of the hour's network slow share with the last three hours' rain, and its date-shuffle p-value."""
    slow_rank = hours["slow_share"].rank().to_numpy()

    def rho(rain):
        return np.corrcoef(slow_rank, pd.Series(rain).rank().to_numpy())[0, 1]

    return shuffle_dates(hours, rho, np.random.default_rng(1), shuffles)


def dry_day_rate(events, hours):
    """Local events per day on dry days and on the rest, counting only days with most of their service hours."""
    daily = hours.groupby("date").agg(hours=("hour", "size"), rain_mm=("rain_mm", "sum"))
    daily = daily[daily["hours"] >= 14]
    local = events[events["kind"] != "citywide"].groupby("date").size()
    daily["events"] = local.reindex(daily.index, fill_value=0)
    daily["dry"] = daily["rain_mm"] < DRY_DAY_MM
    return daily


def sweep(events, hours, min_buses=(3, 4, 5, 6), min_excess=(0, 20, 40)):
    """Dry-day alarms against heavy-rain hits for stricter local-event thresholds, all from one run."""
    daily = hours.groupby("date").agg(n=("hour", "size"), rain_mm=("rain_mm", "sum"))
    full_days = daily[daily["n"] >= 14]
    dry_days = full_days.index[full_days["rain_mm"] < DRY_DAY_MM]
    heavy = hours[hours["rain_3h_mm"] >= HEAVY_RAIN_MM][["date", "hour"]]
    dry_hours = hours[hours["rain_3h_mm"] < 0.1][["date", "hour"]]
    rows = []
    for buses in min_buses:
        for excess in min_excess:
            chosen = events[(events["kind"] != "citywide") & (events["buses"] >= buses) & (events["excess_bus_min"] >= excess)]
            started = chosen[["date", "hour"]].drop_duplicates()
            rows.append(
                {
                    "min_buses": buses,
                    "min_excess_bus_min": excess,
                    "events": len(chosen),
                    "per_dry_day": round(chosen["date"].isin(dry_days).sum() / max(len(dry_days), 1), 2),
                    "heavy_hours_hit": round(len(heavy.merge(started)) / max(len(heavy), 1), 3),
                    "dry_hours_hit": round(len(dry_hours.merge(started)) / max(len(dry_hours), 1), 3),
                }
            )
    return pd.DataFrame(rows)


def fmt_time(ms):
    return pd.to_datetime(ms + COLOMBO_OFFSET_MS, unit="ms").strftime("%a %d %b %H:%M")


def bottlenecks(passes, paths):
    """Cells that are slow on many dates: recurring bottlenecks, kept apart from disruptions."""
    chronic = passes[passes["chronic"]].groupby(["route_code", "direction_id", "cell"]).agg(
        slow_dates=("date", lambda d: d[passes.loc[d.index, "slow"]].nunique()),
        dates=("date", "nunique"),
        usual_s=("usual_s", "median"),
    ).reset_index()
    if chronic.empty:
        return chronic
    chronic["x"], chronic["y"] = np.nan, np.nan
    for direction_id, rows in chronic.groupby("direction_id").groups.items():
        chronic.loc[rows, "x"], chronic.loc[rows, "y"] = cell_xy(paths, direction_id, chronic.loc[rows, "cell"])
    return name_places(chronic).drop(columns=["x", "y"]).sort_values("slow_dates", ascending=False)


def main():
    days = sorted(name[:-8] for name in os.listdir(FIXES_DIR) if name.endswith(".parquet"))
    if len(sys.argv) == 3:
        days = [d for d in days if sys.argv[1] <= d <= sys.argv[2]]
    os.makedirs(OUT_DIR, exist_ok=True)
    paths = load_paths()

    all_fixes, all_passes, outages = [], [], set()
    os.makedirs(CACHE_DIR, exist_ok=True)
    for day in days:
        cached = os.path.join(CACHE_DIR, f"{day}.parquet")
        if os.path.exists(cached):
            fixes = pd.read_parquet(cached)
        else:
            fixes = project_fixes(clean(load_fixes([day])), paths)
            fixes = fixes[["bus_id", "route_code", "direction_id", "date", "hour", "at_ms", "x", "y", "along", "offset", "route_offset"]]
            fixes.to_parquet(cached, index=False)
        outages |= feed_outages(fixes)
        all_passes.append(cell_passes(fixes, paths))
        all_fixes.append(fixes)
    fixes = pd.concat(all_fixes, ignore_index=True)
    passes = flag_slow(pd.concat(all_passes, ignore_index=True))
    passes.to_parquet(os.path.join(OUT_DIR, "passes.parquet"), index=False)
    print(f"disruptions: {len(days)} days, {len(fixes)} fixes, {len(passes)} cell passes, {passes['slow'].mean():.2%} slow, {len(outages)} outage minutes", flush=True)

    stalls = stall_events(passes, paths, outages)
    detours = detour_events(detour_runs(fixes, paths), usual_off_path(fixes))
    citywide = citywide_events(passes, paths)
    events = name_places(pd.concat([stalls, detours, citywide], ignore_index=True))
    local = pd.to_datetime(events["start_ms"] + COLOMBO_OFFSET_MS, unit="ms")
    events["date"], events["hour"] = local.dt.date.astype(str), local.dt.hour
    events["start"] = events["start_ms"].map(fmt_time)
    events["minutes"] = ((events["end_ms"] - events["start_ms"]) / 60_000).round()
    spans = events.loc[events["kind"] == "citywide", ["start_ms", "end_ms"]].to_numpy()
    events["during_citywide"] = [
        kind != "citywide" and any(a <= start < b for a, b in spans) for kind, start in zip(events["kind"], events["start_ms"])
    ]

    rain_frame = rain(days[0], days[-1])
    events = events.merge(rain_frame, how="left", on=["date", "hour"])
    events = events.sort_values("excess_bus_min", ascending=False).reset_index(drop=True)
    events.drop(columns=["x", "y"]).to_csv(os.path.join(OUT_DIR, "events.csv"), index=False)
    bottlenecks(passes, paths).to_csv(os.path.join(OUT_DIR, "bottlenecks.csv"), index=False)

    hours = hour_table(events, passes, fixes, rain_frame)
    hours.to_csv(os.path.join(OUT_DIR, "hours.csv"), index=False)
    counts = events["kind"].value_counts().to_dict()
    print(f"disruptions: events {counts}", flush=True)
    for column in ("local_events", "citywide_events"):
        table, ratio, p = rain_effect(hours, column)
        print(f"\n{column}: wet/dry hour ratio {ratio:.2f}, date-shuffle p={p:.3f}\n{table}", flush=True)
    rho, p = slow_rain_correlation(hours)
    print(f"\nslow share against 3 h rain: Spearman {rho:.3f}, date-shuffle p={p:.3f}", flush=True)
    table = sweep(events, hours)
    table.to_csv(os.path.join(OUT_DIR, "sweep.csv"), index=False)
    print(f"\n{table.to_string(index=False)}", flush=True)
    for month in sorted(hours["date"].str[:7].unique()):
        part = hours[hours["date"].str.startswith(month)]
        table, ratio, p = rain_effect(part, "local_events")
        print(f"\n{month} local_events: wet/dry hour ratio {ratio:.2f}, p={p:.3f}\n{table}", flush=True)
    daily = dry_day_rate(events, hours)
    print(f"\nlocal events per day: dry {daily.loc[daily['dry'], 'events'].mean():.1f} over {int(daily['dry'].sum())} days, "
          f"other {daily.loc[~daily['dry'], 'events'].mean():.1f} over {int((~daily['dry']).sum())} days", flush=True)
    print(daily.to_string(), flush=True)


if __name__ == "__main__":
    main()
