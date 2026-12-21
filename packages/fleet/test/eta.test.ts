import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  dayKind,
  ETA_MODEL,
  type EtaModel,
  evaluate,
  makeEtaTracker,
} from "@metro/fleet";

const cases = JSON.parse(
  readFileSync(new URL("./eta-cases.json", import.meta.url), "utf8"),
) as Array<{ x: Array<number | null>; p10: number; p50: number; p90: number }>;

test("the trees give LightGBM's own answers", () => {
  for (const { x, p10, p50, p90 } of cases) {
    assert.ok(Math.abs(evaluate(ETA_MODEL.trees.p10, x) - p10) < 1e-6);
    assert.ok(Math.abs(evaluate(ETA_MODEL.trees.p50, x) - p50) < 1e-6);
    assert.ok(Math.abs(evaluate(ETA_MODEL.trees.p90, x) - p90) < 1e-6);
  }
});

// A model that always predicts the usual time, on a straight line of six stops a minute apart.
const leaf = (value: number) => ({
  feature: [],
  threshold: [],
  categories: [],
  default_left: [],
  missing: [],
  left: [],
  right: [],
  leaves: [value],
  root: ~0,
});
const usual = (seconds: number | null) =>
  Array.from({ length: 24 }, () => [60, 60, 60, seconds, 60]);
const MODEL: EtaModel = {
  features: ETA_MODEL.features,
  categories: { route: ["CM01"], direction: ["d1"], days: ["weekday"] },
  band_scale: 1,
  max_ahead: 20,
  trained_on: [],
  trees: { p10: [leaf(-0.1)], p50: [leaf(0)], p90: [leaf(0.1)] },
  directions: {
    d1: {
      route: "CM01",
      first_order: 1,
      stops: ["s1", "s2", "s3", "s4", "s5", "s6"],
      cum_m: [0, 500, 1000, 1500, 2000, 2500],
      usual_s: { weekday: usual(60), saturday: usual(60), sunday: usual(60) },
    },
  },
};

const T0 = Date.parse("2026-12-14T08:00:00+05:30");
const STEP = 10_000;

const drive = (
  tracker: ReturnType<typeof makeEtaTracker>,
  id: string,
  plan: Array<[lastStop: number, fixes: number]>,
  start = T0,
) => {
  let at = start;
  for (const [lastStop, count] of plan)
    for (let n = 0; n < count; n++) {
      tracker.observe({
        id,
        direction_id: "d1",
        last_stop: lastStop,
        timestamp: at,
        receivedAt: at,
      });
      at += STEP;
    }
  return at;
};

test("a bus that reached a stop gets times for each stop after it", () => {
  const tracker = makeEtaTracker(MODEL);
  drive(tracker, "b1", [
    [0, 3],
    [1, 3],
  ]);
  const forecast = tracker.forecast("b1", T0);
  assert.ok(forecast);
  assert.equal(forecast.from_order, 2);
  const reached = T0 + 25_000;
  assert.equal(forecast.reached_at, reached);
  assert.deepEqual(
    forecast.stops.map((stop) => [stop.stop_id, stop.expected - reached]),
    [
      ["s3", 60_000],
      ["s4", 120_000],
      ["s5", 180_000],
      ["s6", 240_000],
    ],
  );
  const first = forecast.stops[0];
  assert.ok(first.early < first.expected && first.expected < first.late);
});

test("no times past a segment with no usual time, and none for a bus that hasn't reached a stop", () => {
  const model = {
    ...MODEL,
    directions: {
      d1: {
        ...MODEL.directions.d1,
        usual_s: {
          weekday: usual(null),
          saturday: usual(null),
          sunday: usual(null),
        },
      },
    },
  };
  const tracker = makeEtaTracker(model);
  drive(tracker, "b1", [
    [0, 3],
    [1, 3],
  ]);
  assert.deepEqual(
    tracker.forecast("b1", T0)?.stops.map((stop) => stop.stop_id),
    ["s3", "s4"],
  );
  drive(tracker, "b2", [[0, 5]]);
  assert.equal(tracker.forecast("b2", T0), null);
  assert.equal(tracker.forecast("nobody", T0), null);
});

test("a turn, a silence or a step back starts the bus afresh", () => {
  const tracker = makeEtaTracker(MODEL);
  const at = drive(tracker, "b1", [
    [0, 3],
    [1, 3],
  ]);
  drive(tracker, "b1", [[2, 2]], at + 5 * 60_000);
  assert.equal(tracker.forecast("b1", at + 6 * 60_000), null);
});

test("times never fall before now", () => {
  const tracker = makeEtaTracker(MODEL);
  drive(tracker, "b1", [
    [0, 3],
    [1, 3],
  ]);
  const late = T0 + 10 * 60_000;
  const forecast = tracker.forecast("b1", late);
  assert.ok(forecast?.stops.every((stop) => stop.early >= late));
});

test("kinds of day follow Colombo's calendar", () => {
  assert.equal(dayKind(Date.parse("2026-12-19T23:30:00+05:30")), "saturday");
  assert.equal(dayKind(Date.parse("2026-12-20T00:30:00+05:30")), "sunday");
  assert.equal(dayKind(Date.parse("2026-12-21T05:00:00+05:30")), "weekday");
});
