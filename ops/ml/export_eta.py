"""Trains the small arrival-time model on every archived day and writes it for the Fleet to load.

Writes packages/fleet/src/eta/model.json (trees, usual segment times, stop order and distances per
direction) and packages/fleet/test/eta-cases.json (inputs with LightGBM's own outputs, which the
TypeScript port must reproduce).

Run: uv run python export_eta.py
"""

import datetime
import json
import os

import duckdb
import numpy as np
import pandas as pd

import eta

REPO = os.path.abspath(os.path.join(eta.HERE, "..", ".."))
MODEL_PATH = os.path.join(REPO, "packages", "fleet", "src", "eta", "model.json")
CASES_PATH = os.path.join(REPO, "packages", "fleet", "test", "eta-cases.json")
MISSING = {"None": 0, "Zero": 1, "NaN": 2}
CASES = 400


def flatten(tree):
    """A LightGBM tree as parallel arrays; a child below zero is leaf ~child."""
    nodes = {"feature": [], "threshold": [], "categories": [], "default_left": [], "missing": [],
             "left": [], "right": []}
    leaves = []

    def visit(node):
        if "leaf_value" in node:
            leaves.append(round(float(node["leaf_value"]), 9))
            return ~(len(leaves) - 1)
        index = len(nodes["feature"])
        for values in nodes.values():
            values.append(None)
        nodes["feature"][index] = node["split_feature"]
        if node["decision_type"] == "==":
            nodes["threshold"][index] = None
            nodes["categories"][index] = sorted(int(c) for c in str(node["threshold"]).split("||"))
        else:
            nodes["threshold"][index] = float(node["threshold"])
            nodes["categories"][index] = None
        nodes["default_left"][index] = bool(node["default_left"])
        nodes["missing"][index] = MISSING[node["missing_type"]]
        nodes["left"][index] = visit(node["left_child"])
        nodes["right"][index] = visit(node["right_child"])
        return index

    root = visit(tree["tree_structure"])
    return {**nodes, "leaves": leaves, "root": root}


def directions(con):
    stops = con.execute("SELECT direction_id, route_code, stop_order, stop_id, lat, lng FROM stops ORDER BY direction_id, stop_order").df()
    usual = con.execute("SELECT direction_id, from_order, days, hour, usual_s FROM usual").df()
    found = {}
    for direction, group in stops.groupby("direction_id"):
        orders = group["stop_order"].tolist()
        if orders != list(range(orders[0], orders[0] + len(orders))):
            continue
        lat, lng = np.radians(group["lat"].to_numpy()), np.radians(group["lng"].to_numpy())
        step = 2 * 6371000 * np.arcsin(np.sqrt(
            np.sin(np.diff(lat) / 2) ** 2 + np.cos(lat[:-1]) * np.cos(lat[1:]) * np.sin(np.diff(lng) / 2) ** 2))
        times = usual[usual["direction_id"] == direction]
        table = {}
        for days in ("weekday", "saturday", "sunday"):
            rows = times[times["days"] == days]
            table[days] = [
                [None if pd.isna(value) else round(float(value), 1)
                 for value in rows[rows["hour"] == hour].set_index("from_order").reindex(orders[:-1])["usual_s"]]
                for hour in range(24)
            ]
        found[direction] = {
            "route": group["route_code"].iloc[0],
            "first_order": int(orders[0]),
            "stops": group["stop_id"].tolist(),
            "cum_m": [0.0] + [round(float(value), 1) for value in np.cumsum(step)],
            "usual_s": table,
        }
    return found


def main():
    con = duckdb.connect()
    con.execute("INSTALL httpfs; LOAD httpfs;")
    eta.load(con, eta.fixes_files())
    eta.build_passes(con, eta.segments.holidays(con, eta.PUBLIC_ROOT))
    days = [row[0] for row in con.execute("SELECT DISTINCT day FROM runs ORDER BY day").fetchall()]
    eta.build_usual(con, days)
    frame = eta.build_examples(con)

    last = pd.to_datetime(frame["day"]).dt.date == days[-1]
    scale = eta.calibrate(eta.train(frame[~last], size=eta.SMALL), frame[last])
    models, categories, features = eta.train(frame, size=eta.SMALL)

    model = {
        "version": 1,
        "trained_on": [str(days[0]), str(days[-1])],
        "built_at": datetime.date.today().isoformat(),
        "features": features,
        "categorical": eta.CATEGORICAL,
        "categories": categories,
        "band_scale": scale,
        "max_ahead": eta.MAX_AHEAD,
        "trees": {f"p{int(q * 100)}": [flatten(tree) for tree in models[q].dump_model()["tree_info"]] for q in eta.QUANTILES},
        "directions": directions(con),
    }
    os.makedirs(os.path.dirname(MODEL_PATH), exist_ok=True)
    with open(MODEL_PATH, "w") as handle:
        json.dump(model, handle, separators=(",", ":"))

    sample = frame.sample(CASES, random_state=1)
    chosen = eta.prepare(sample, features, categories)
    cases = []
    raw = {q: models[q].predict(chosen) for q in eta.QUANTILES}
    for index in range(len(chosen)):
        values = []
        for name in features:
            if name in eta.CATEGORICAL:
                values.append(int(chosen[name].cat.codes.iloc[index]))
            else:
                value = chosen[name].iloc[index]
                values.append(None if pd.isna(value) else float(value))
        cases.append({"x": values, **{f"p{int(q * 100)}": float(raw[q][index]) for q in eta.QUANTILES}})
    with open(CASES_PATH, "w") as handle:
        json.dump(cases, handle, separators=(",", ":"))
    print(f"eta export: {os.path.getsize(MODEL_PATH) / 1e3:.0f} KB model, band scale {scale}, "
          f"{len(model['directions'])} directions, {CASES} cases", flush=True)


if __name__ == "__main__":
    main()
