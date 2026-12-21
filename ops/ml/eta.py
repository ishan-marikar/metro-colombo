"""Predicts when a bus will pass each of its next stops, and checks that against what buses did.

Every time a bus passes a stop (see ops/archive/segments.py), one example is made for each of
the next MAX_AHEAD stops it went on to pass on the same run. The baseline is the sum of the
usual (median) segment times for that hour and kind of day, learned from the training days only.
LightGBM learns a correction to the baseline from live signals: how this bus has been running
against usual, and how other buses fared on the road ahead in the last few minutes.

Run: uv run python eta.py [TEST_DAYS]   (default 4: the last four archived days are held out)
"""

import json
import os
import sys

import duckdb
import lightgbm
import numpy as np
import pandas as pd

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "archive"))
import segments  # noqa: E402

DATA = os.path.join(HERE, "data")
OUT = os.path.join(HERE, "out", "eta")
PUBLIC_ROOT = "https://data.metro.manasa.ai"
MAX_AHEAD = 20
MAX_HORIZON_MS = 90 * 60_000
RECENT_MS = 20 * 60_000
OWN_SEGMENTS = 3
NEAR_SEGMENTS = 5
QUANTILES = (0.1, 0.5, 0.9)
FEATURES = [
    "route", "direction", "from_order", "ahead", "hour", "days", "baseline_s", "straight_m",
    "own_ratio", "own_runs", "route_ratio", "route_runs", "near_ratio", "near_runs", "load",
]
CATEGORICAL = ["route", "direction", "days"]
LIVE = ["own_ratio", "own_runs", "route_ratio", "route_runs", "near_ratio", "near_runs", "load"]
FULL = {"learning_rate": 0.05, "num_leaves": 63, "rounds": 400}
SMALL = {"learning_rate": 0.1, "num_leaves": 15, "rounds": 120}


def fixes_files():
    folder = os.path.join(DATA, "fixes")
    return sorted(os.path.join(folder, name) for name in os.listdir(folder) if name >= "2026-12-09")


def load(con, files):
    listed = ", ".join(segments.text(path) for path in files)
    con.execute(
        f"""CREATE OR REPLACE TABLE fixes AS
            SELECT bus_id, direction_id, last_stop, passengers, capacity,
                   coalesce(reported_at, received_at) AS at_ms
            FROM read_parquet([{listed}], union_by_name = true)
            WHERE last_stop IS NOT NULL AND direction_id IS NOT NULL"""
    )
    con.execute(f"CREATE OR REPLACE TABLE stops AS SELECT * FROM read_parquet({segments.text(os.path.join(DATA, 'reference', 'stops.parquet'))})")


def kind_of_day_sql(column, holiday_dates):
    listed = ", ".join(f"DATE '{day}'" for day in sorted(holiday_dates)) or "NULL"
    return f"""CASE WHEN {column}::DATE IN ({listed}) THEN 'holiday'
                    WHEN dayofweek({column}) = 0 THEN 'sunday'
                    WHEN dayofweek({column}) = 6 THEN 'saturday'
                    ELSE 'weekday' END"""


def build_passes(con, holiday_dates):
    segments.build(con, holiday_dates)
    local = f"make_timestamp((passed_ms + {segments.COLOMBO_OFFSET_MS}) * 1000)"
    # A run ends when the bus turns, goes silent or counts its stops backwards.
    con.execute(
        f"""CREATE OR REPLACE TABLE runs AS
            WITH ordered AS (
              SELECT p.*, s.route_code,
                     lag(direction_id) OVER bus AS prev_direction,
                     lag(stop_order) OVER bus AS prev_order,
                     lag(silences) OVER bus AS prev_silences
              FROM passes p JOIN (SELECT DISTINCT direction_id, route_code FROM stops) s USING (direction_id)
              WINDOW bus AS (PARTITION BY bus_id ORDER BY passed_ms)
            )
            SELECT *, {local} AS local_at, {local}::DATE AS day, hour({local}) + minute({local}) / 60.0 AS hour,
                   {kind_of_day_sql(local, holiday_dates)} AS days,
                   sum((prev_direction IS DISTINCT FROM direction_id OR stop_order <= prev_order
                        OR silences <> prev_silences)::INT) OVER (
                     PARTITION BY bus_id ORDER BY passed_ms ROWS UNBOUNDED PRECEDING) AS run
            FROM ordered"""
    )
    con.execute(
        """CREATE OR REPLACE TABLE hops AS
           SELECT bus_id, run, route_code, direction_id, stop_order AS from_order, day, days,
                  floor(hour)::INT AS hour, passed_ms,
                  lead(passed_ms) OVER r AS next_ms, lead(stop_order) OVER r AS next_order
           FROM runs WINDOW r AS (PARTITION BY bus_id, run ORDER BY passed_ms)
           QUALIFY next_order = stop_order + 1"""
    )


def split_days(con, test_days):
    days = [row[0] for row in con.execute("SELECT DISTINCT day FROM runs ORDER BY day").fetchall()]
    return days[:-test_days], days[-test_days:]


def build_usual(con, train_days):
    """Median seconds per segment by kind of day and hour, from training days, with coarser fallbacks."""
    listed = ", ".join(f"DATE '{day}'" for day in train_days)
    con.execute(
        f"""CREATE OR REPLACE TABLE usual AS
            WITH train AS (
              SELECT *, (next_ms - passed_ms) / 1000.0 AS seconds FROM hops WHERE day IN ({listed})
            ), fine AS (
              SELECT direction_id, from_order, days, hour, median(seconds) AS s, count(*) AS n
              FROM train GROUP BY ALL
            ), daily AS (
              SELECT direction_id, from_order, hour, median(seconds) AS s, count(*) AS n FROM train GROUP BY ALL
            ), overall AS (
              SELECT direction_id, from_order, median(seconds) AS s FROM train GROUP BY ALL
            ), grid AS (
              SELECT direction_id, stop_order AS from_order, days, hour
              FROM stops, (VALUES ('weekday'), ('saturday'), ('sunday'), ('holiday')) d(days), range(24) h(hour)
            )
            SELECT g.direction_id, g.from_order, g.days, g.hour,
                   coalesce(CASE WHEN f.n >= 5 THEN f.s END, CASE WHEN d.n >= 5 THEN d.s END, o.s) AS usual_s
            FROM grid g
            LEFT JOIN fine f USING (direction_id, from_order, days, hour)
            LEFT JOIN daily d USING (direction_id, from_order, hour)
            LEFT JOIN overall o USING (direction_id, from_order)"""
    )
    # Running totals along each direction make the usual time between any two stops one subtraction.
    con.execute(
        """CREATE OR REPLACE TABLE usual_cum AS
           SELECT direction_id, days, hour, from_order AS stop_order,
                  sum(coalesce(usual_s, 0)) OVER (PARTITION BY direction_id, days, hour ORDER BY from_order
                                                 ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS before_s,
                  count(usual_s) OVER (PARTITION BY direction_id, days, hour ORDER BY from_order
                                       ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS known
           FROM usual"""
    )
    con.execute(
        """CREATE OR REPLACE TABLE hop_ratio AS
           SELECT h.*, (h.next_ms - h.passed_ms) / 1000.0 AS seconds, u.usual_s,
                  (h.next_ms - h.passed_ms) / 1000.0 / u.usual_s AS ratio
           FROM hops h JOIN usual u USING (direction_id, from_order, days, hour)
           WHERE u.usual_s > 0"""
    )


def build_examples(con):
    con.execute(
        f"""CREATE OR REPLACE TABLE examples AS
            WITH pairs AS (
              SELECT a.bus_id, a.run, a.route_code, a.direction_id, a.stop_order AS from_order,
                     b.stop_order AS to_order, b.stop_order - a.stop_order AS ahead,
                     a.passed_ms AS t0, a.day, a.days, a.hour, floor(a.hour)::INT AS whole_hour,
                     (b.passed_ms - a.passed_ms) / 1000.0 AS actual_s
              FROM runs a JOIN runs b
                ON a.bus_id = b.bus_id AND a.run = b.run
               AND b.stop_order BETWEEN a.stop_order + 1 AND a.stop_order + {MAX_AHEAD}
               AND b.passed_ms - a.passed_ms <= {MAX_HORIZON_MS}
            )
            SELECT p.*, cb.before_s - ca.before_s AS baseline_s,
                   cb.known - ca.known = p.ahead AS complete
            FROM pairs p
            JOIN usual_cum ca ON ca.direction_id = p.direction_id AND ca.days = p.days
                             AND ca.hour = p.whole_hour AND ca.stop_order = p.from_order
            JOIN usual_cum cb ON cb.direction_id = p.direction_id AND cb.days = p.days
                             AND cb.hour = p.whole_hour AND cb.stop_order = p.to_order"""
    )
    con.execute(
        """CREATE OR REPLACE TABLE straight AS
           SELECT a.direction_id, a.stop_order AS from_order, b.stop_order AS to_order,
                  6371000 * 2 * asin(sqrt(pow(sin(radians(b.lat - a.lat) / 2), 2) +
                    cos(radians(a.lat)) * cos(radians(b.lat)) * pow(sin(radians(b.lng - a.lng) / 2), 2))) AS m
           FROM stops a JOIN stops b ON a.direction_id = b.direction_id AND b.stop_order = a.stop_order + 1"""
    )
    con.execute(
        """CREATE OR REPLACE TABLE straight_cum AS
           SELECT direction_id, to_order AS stop_order,
                  sum(m) OVER (PARTITION BY direction_id ORDER BY to_order) AS cum_m FROM straight
           UNION ALL
           SELECT direction_id, min(from_order), 0 FROM straight GROUP BY ALL"""
    )
    # Live signals use only hops finished by t0, so nothing from the future leaks in.
    con.execute(
        f"""CREATE OR REPLACE TABLE live AS
            WITH starts AS (SELECT DISTINCT bus_id, run, direction_id, from_order, t0 FROM examples),
            own AS (
              SELECT s.bus_id, s.t0, sum(h.seconds) / sum(h.usual_s) AS own_ratio, count(*) AS own_runs
              FROM starts s JOIN hop_ratio h
                ON h.bus_id = s.bus_id AND h.run = s.run AND h.next_ms <= s.t0
               AND h.from_order >= s.from_order - {OWN_SEGMENTS}
              GROUP BY ALL
            ), route AS (
              SELECT s.bus_id, s.t0, sum(h.seconds) / sum(h.usual_s) AS route_ratio, count(*) AS route_runs
              FROM starts s JOIN hop_ratio h
                ON h.direction_id = s.direction_id AND h.bus_id <> s.bus_id
               AND h.next_ms BETWEEN s.t0 - {RECENT_MS} AND s.t0
              GROUP BY ALL
            ), near AS (
              SELECT s.bus_id, s.t0, sum(h.seconds) / sum(h.usual_s) AS near_ratio, count(*) AS near_runs
              FROM starts s JOIN hop_ratio h
                ON h.direction_id = s.direction_id AND h.bus_id <> s.bus_id
               AND h.from_order BETWEEN s.from_order AND s.from_order + {NEAR_SEGMENTS - 1}
               AND h.next_ms BETWEEN s.t0 - {RECENT_MS * 3 // 2} AND s.t0
              GROUP BY ALL
            ), load AS (
              SELECT DISTINCT s.bus_id, s.t0, f.passengers::DOUBLE / nullif(f.capacity, 0) AS load
              FROM starts s ASOF JOIN fixes f ON f.bus_id = s.bus_id AND f.at_ms <= s.t0
            )
            SELECT s.bus_id, s.t0, own_ratio, coalesce(own_runs, 0) AS own_runs,
                   route_ratio, coalesce(route_runs, 0) AS route_runs,
                   near_ratio, coalesce(near_runs, 0) AS near_runs, load
            FROM starts s
            LEFT JOIN own USING (bus_id, t0) LEFT JOIN route USING (bus_id, t0)
            LEFT JOIN near USING (bus_id, t0) LEFT JOIN load USING (bus_id, t0)"""
    )
    return con.execute(
        """SELECT e.route_code AS route, e.direction_id AS direction, e.from_order, e.to_order, e.ahead,
                  e.hour, e.days, e.day, e.t0, e.actual_s, e.baseline_s,
                  b.cum_m - a.cum_m AS straight_m, l.* EXCLUDE (bus_id, t0)
           FROM examples e
           JOIN live l USING (bus_id, t0)
           JOIN straight_cum a ON a.direction_id = e.direction_id AND a.stop_order = e.from_order
           JOIN straight_cum b ON b.direction_id = e.direction_id AND b.stop_order = e.to_order
           WHERE e.complete AND e.baseline_s > 0"""
    ).df()


def prepare(frame, features, categories):
    chosen = frame[features].copy()
    for column in CATEGORICAL:
        if column in chosen:
            chosen[column] = pd.Categorical(chosen[column].astype(str), categories=categories[column])
    return chosen


def train(frame, features=FEATURES, size=FULL):
    categories = {column: sorted(frame[column].astype(str).unique()) for column in CATEGORICAL}
    target = np.log(frame["actual_s"] / frame["baseline_s"])
    data = lightgbm.Dataset(prepare(frame, features, categories), target,
                            categorical_feature=[c for c in CATEGORICAL if c in features], free_raw_data=False)
    models = {}
    for quantile in QUANTILES:
        models[quantile] = lightgbm.train(
            {"objective": "quantile", "alpha": quantile, "learning_rate": size["learning_rate"],
             "num_leaves": size["num_leaves"], "min_data_in_leaf": 200, "feature_fraction": 0.9,
             "bagging_fraction": 0.8, "bagging_freq": 1, "verbose": -1, "seed": 1},
            data,
            num_boost_round=size["rounds"],
        )
    return models, categories, features


def predict(trained, frame):
    models, categories, features = trained
    chosen = prepare(frame, features, categories)
    return {quantile: frame["baseline_s"].to_numpy() * np.exp(model.predict(chosen))
            for quantile, model in models.items()}


def widen(predicted, scale):
    """Stretches the p10–p90 band around the median by `scale`, in log space."""
    middle = np.log(predicted[0.5])
    return {0.1: np.exp(middle - (middle - np.log(predicted[0.1])) * scale), 0.5: predicted[0.5],
            0.9: np.exp(middle + (np.log(predicted[0.9]) - middle) * scale)}


def calibrate(trained, frame, target=0.8):
    """The smallest stretch of the band that covers `target` of a calibration day's outcomes."""
    predicted = predict(trained, frame)
    actual = frame["actual_s"].to_numpy()
    for scale in np.arange(1.0, 3.01, 0.05):
        band = widen(predicted, scale)
        if ((actual >= band[0.1]) & (actual <= band[0.9])).mean() >= target:
            return round(float(scale), 2)
    return 3.0


def bucket(ahead):
    return pd.cut(ahead, [0, 2, 5, 10, MAX_AHEAD], labels=["1-2 stops", "3-5 stops", "6-10 stops", "11-20 stops"])


def score(frame, predicted):
    rows = []
    frame = frame.assign(
        bucket=bucket(frame["ahead"]),
        base_err=(frame["baseline_s"] - frame["actual_s"]).abs() / 60,
        model_err=(predicted[0.5] - frame["actual_s"]).abs() / 60,
        inside=(frame["actual_s"] >= predicted[0.1]) & (frame["actual_s"] <= predicted[0.9]),
        late_miss=(frame["actual_s"] - predicted[0.5]) / 60 > 3,
        early_miss=(predicted[0.5] - frame["actual_s"]) / 60 > 1,
        base_early=(frame["baseline_s"] - frame["actual_s"]) / 60 > 1,
    )
    for name, group in [("all", frame), *frame.groupby("bucket", observed=True)]:
        rows.append({
            "horizon": str(name), "examples": len(group),
            "actual_median_min": round(group["actual_s"].median() / 60, 1),
            "baseline_mae_min": round(group["base_err"].mean(), 2),
            "model_mae_min": round(group["model_err"].mean(), 2),
            "baseline_p90_err_min": round(group["base_err"].quantile(0.9), 2),
            "model_p90_err_min": round(group["model_err"].quantile(0.9), 2),
            "p10_p90_coverage": round(group["inside"].mean(), 3),
            "over_3_min_late": round(group["late_miss"].mean(), 3),
            "over_1_min_early": round(group["early_miss"].mean(), 3),
            "baseline_over_1_min_early": round(group["base_early"].mean(), 3),
        })
    return rows


def main():
    test_days = int(sys.argv[1]) if len(sys.argv) > 1 else 4
    os.makedirs(OUT, exist_ok=True)
    con = duckdb.connect()
    con.execute("INSTALL httpfs; LOAD httpfs;")
    load(con, fixes_files())
    holiday_dates = segments.holidays(con, PUBLIC_ROOT)
    build_passes(con, holiday_dates)
    train_days, held_out = split_days(con, test_days)
    build_usual(con, train_days)
    frame = build_examples(con)
    is_test = pd.to_datetime(frame["day"]).dt.date.isin(held_out)
    train_frame, test_frame = frame[~is_test], frame[is_test]
    print(f"eta: {len(train_frame)} training examples from {len(train_days)} days, "
          f"{len(test_frame)} test examples from {len(held_out)} days", flush=True)

    # The last training day calibrates the band; the final model still trains on every training day.
    last_train = pd.to_datetime(train_frame["day"]).dt.date == train_days[-1]
    scale = calibrate(train(train_frame[~last_train]), train_frame[last_train])
    trained = train(train_frame)
    models = trained[0]
    rows = score(test_frame, widen(predict(trained, test_frame), scale))
    static = score(test_frame, predict(train(train_frame, [f for f in FEATURES if f not in LIVE]), test_frame))
    small_trained = train(train_frame, size=SMALL)
    small = score(test_frame, widen(predict(small_trained, test_frame), scale))
    importance = models[0.5].feature_importance("gain")
    gains = sorted(zip(FEATURES, importance / importance.sum()), key=lambda pair: -pair[1])

    for quantile, model in models.items():
        model.save_model(os.path.join(OUT, f"model_q{int(quantile * 100)}.txt"))
    dumped = json.dumps(models[0.5].dump_model())
    small_dumped = json.dumps(small_trained[0][0.5].dump_model())
    result = {
        "band_scale": scale,
        "without_live_signals": static, "small_model": small, "small_model_json_bytes": len(small_dumped),
        "train_days": [str(day) for day in train_days], "test_days": [str(day) for day in held_out],
        "train_examples": len(train_frame), "test_examples": len(test_frame),
        "scores": rows, "importance": [{"feature": name, "share": round(float(share), 3)} for name, share in gains],
        "median_model_json_bytes": len(dumped),
    }
    with open(os.path.join(OUT, "metrics.json"), "w") as handle:
        json.dump(result, handle, indent=2)
    print(pd.DataFrame(rows).to_string(index=False))
    print("band scale:", scale)
    print("without live signals:")
    print(pd.DataFrame(static).to_string(index=False))
    print(f"small model ({len(small_dumped) / 1e6:.2f} MB as JSON):")
    print(pd.DataFrame(small).to_string(index=False))
    print("importance:", ", ".join(f"{name} {share:.2f}" for name, share in gains[:8]))
    print(f"median model as JSON: {len(dumped) / 1e6:.1f} MB")


if __name__ == "__main__":
    main()
