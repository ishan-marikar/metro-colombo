import assert from "node:assert/strict";
import { test } from "vitest";
import {
  arrivalMinutes,
  currentTrip,
  modelBands,
  predictedArrivals,
  withModelArrivals,
} from "../src/lib/arrivals";
import type { Stop } from "../src/types";

const stopAt = (id: string, latitude: number): Stop => ({
  id,
  stop_code: id,
  stop_name_en: id,
  stop_name_si: id,
  stop_name_tm: id,
  latitude,
  longitude: 79.9,
});
const stops = [stopAt("a", 6.9), stopAt("b", 6.91), stopAt("c", 6.92)];
const at = (time: string) => Date.parse(`2026-12-20T${time}:00+05:30`);
const tripTimes = ["08:00", "08:10", "08:30"].map((time) =>
  new Date(at(time)).toISOString(),
);
const bus = (latitude: number) => ({ lat: latitude, lng: 79.9 });

test("a bus running late carries its delay to the stops ahead", () => {
  const arrivals = predictedArrivals({
    bus: bus(6.91),
    stops,
    position: 1,
    tripTimes,
    now: at("08:14"),
  });
  assert.deepEqual(arrivals, [null, null, at("08:34")]);
});

test("between stops the bus is placed on the timetable by distance", () => {
  const arrivals = predictedArrivals({
    bus: bus(6.905),
    stops,
    position: 0.5,
    tripTimes,
    now: at("08:05"),
  });
  assert.ok(arrivals);
  assert.equal(arrivals[0], null);
  assert.ok(Math.abs(arrivals[1]! - at("08:10")) < 1_000);
  assert.ok(Math.abs(arrivals[2]! - at("08:30")) < 1_000);
});

test("an early bus is expected early along the way", () => {
  const arrivals = predictedArrivals({
    bus: bus(6.91),
    stops,
    position: 1,
    tripTimes,
    now: at("08:07"),
  });
  assert.equal(arrivals?.[2], at("08:27"));
});

test("a bus waiting at its first stop leaves on time, not early", () => {
  const waiting = { bus: bus(6.9), stops, position: 0, tripTimes };
  assert.deepEqual(predictedArrivals({ ...waiting, now: at("07:40") }), [
    null,
    at("08:10"),
    at("08:30"),
  ]);
  assert.deepEqual(predictedArrivals({ ...waiting, now: at("08:03") }), [
    null,
    at("08:13"),
    at("08:33"),
  ]);
});

test("no prediction without a timetable that matches the stops", () => {
  const input = { bus: bus(6.91), stops, position: 1, now: at("08:14") };
  assert.equal(predictedArrivals({ ...input, tripTimes: undefined }), null);
  assert.equal(
    predictedArrivals({ ...input, tripTimes: tripTimes.slice(1) }),
    null,
  );
  assert.equal(
    predictedArrivals({ ...input, tripTimes: [tripTimes[0], null, null] }),
    null,
  );
  assert.equal(
    predictedArrivals({ ...input, position: null, tripTimes }),
    null,
  );
});

test("a stop with no scheduled time gets no prediction", () => {
  const arrivals = predictedArrivals({
    bus: bus(6.9),
    stops,
    position: 0,
    tripTimes: [tripTimes[0], null, tripTimes[2]],
    now: at("08:00"),
  });
  assert.deepEqual(arrivals, [null, null, at("08:30")]);
});

test("minutes away round to the minute and stop below one", () => {
  assert.equal(arrivalMinutes(at("08:10"), at("08:03")), 7);
  assert.equal(arrivalMinutes(at("08:10"), at("08:09") + 45_000), null);
  assert.equal(arrivalMinutes(null, at("08:09")), null);
  assert.equal(arrivalMinutes(undefined, at("08:09")), null);
});

test("a bus is on whichever of its trips is nearest in time", () => {
  const later = tripTimes.map((value) =>
    new Date(Date.parse(value) + 120 * 60_000).toISOString(),
  );
  const trips = [{ times: tripTimes }, { times: later }];
  const on = (time: string) =>
    currentTrip(trips, bus(6.91), stops, 1, at(time));
  assert.equal(on("08:14"), tripTimes);
  assert.equal(on("10:05"), later);
  assert.equal(on("09:10"), undefined);
  assert.equal(
    currentTrip([{ times: [null] }], bus(6.91), stops, 1, at("08:14")),
    undefined,
  );
});

const eta = (direction_id: string, ids: string[]) => ({
  direction_id,
  stops: ids.map((stop_id, index) => ({
    stop_id,
    stop_order: index + 2,
    early: at("08:05") + index,
    expected: at("08:07") + index,
    late: at("08:12") + index,
  })),
});

test("the model's times replace the timetable's where it has them", () => {
  const timetable = [null, at("08:06"), at("08:20")];
  assert.deepEqual(
    withModelArrivals(stops, eta("d1", ["b"]), "d1", timetable),
    [null, at("08:07"), at("08:21")],
  );
  assert.deepEqual(
    withModelArrivals(stops, eta("d1", ["b", "c"]), "d1", null),
    [null, at("08:07"), at("08:07") + 1],
  );
});

test("the timetable stands when the model is silent or about another direction", () => {
  const timetable = [null, at("08:06"), at("08:20")];
  assert.deepEqual(withModelArrivals(stops, null, "d1", timetable), timetable);
  assert.deepEqual(
    withModelArrivals(stops, eta("d2", ["b"]), "d1", timetable),
    timetable,
  );
  assert.equal(withModelArrivals(stops, null, "d1", null), null);
});

test("past the model's last stop, the timetable carries on from the model's time", () => {
  const timetable = [null, at("08:06"), at("08:20")];
  assert.deepEqual(
    withModelArrivals(stops, eta("d1", ["b"]), "d1", timetable)?.at(-1),
    at("08:21"),
  );
});

test("the stop the bus is pulling into keeps its timetable estimate", () => {
  const timetable = [at("08:01"), at("08:06"), at("08:20")];
  assert.deepEqual(
    withModelArrivals(stops, eta("d1", ["b", "c"]), "d1", timetable),
    [at("08:01"), at("08:07"), at("08:07") + 1],
  );
});

test("the model's range sits on the stops it covers", () => {
  assert.deepEqual(modelBands(stops, eta("d1", ["b"]), "d1"), [
    null,
    { early: at("08:05"), late: at("08:12") },
    null,
  ]);
  assert.equal(modelBands(stops, eta("d2", ["b"]), "d1"), null);
});
