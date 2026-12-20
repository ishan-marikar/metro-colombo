import assert from "node:assert/strict";
import { test } from "node:test";
import {
  afterMissing,
  type Candidate,
  minutesOf,
  selectCandidates,
} from "@metro/upstream";

const ride = (
  departs: string,
  arrives: string,
  trips: string[],
  extra: Partial<Candidate> = {},
): Candidate => ({
  departure: minutesOf(departs),
  arrival: minutesOf(arrives),
  transfers: trips.length - 1,
  walkMinutes: 0,
  fare: 100,
  routes: trips.map((trip) => trip[0]!),
  boardStop: 1,
  trips,
  ...extra,
});

const A = ride("08:00", "08:25", ["A1"]);
const B = ride("08:04", "08:20", ["B1"]);
const C = ride("08:16", "08:32", ["C1"]);

test("arrive by keeps buses that make the deadline, latest start first, then the next later one", () => {
  const result = selectCandidates([A, C, B], {
    kind: "arriveBy",
    deadline: minutesOf("08:25"),
  });
  assert.deepEqual(result.options, [B, A, C]);
  assert.equal(result.complete, true);
});

test("arrive by finds a late-morning bus that the eight earliest arrivals would hide", () => {
  const day = Array.from({ length: 30 }, (_, index) =>
    ride(`${6 + Math.floor(index / 4)}:${(index % 4) * 15}`, "0:0", [
      `A${index}`,
    ]),
  ).map((item) => ({ ...item, arrival: item.departure + 10 }));
  const result = selectCandidates(day, {
    kind: "arriveBy",
    deadline: minutesOf("12:00"),
  });
  assert.equal(result.options[0]?.departure, minutesOf("11:45"));
  assert.equal(result.complete, false);
});

test("a second connection on the missed bus isn't its own fallback", () => {
  const changeLater = ride("08:04", "08:40", ["B1", "D1"]);
  const { options, fallbacks } = selectCandidates([B, changeLater, C], {
    kind: "arriveBy",
    deadline: minutesOf("08:25"),
  });
  assert.deepEqual(options, [B, C]);
  assert.deepEqual(fallbacks, []);
  assert.equal(afterMissing(B, [B, changeLater, C]), C);
});

test("a later express that arrives first is the fallback, and another boarding stop isn't", () => {
  const slow = ride("08:10", "08:50", ["S1"]);
  const express = ride("08:14", "08:30", ["E1"]);
  const elsewhere = ride("08:06", "08:22", ["F1"], { boardStop: 2 });
  assert.equal(afterMissing(B, [slow, express, elsewhere]), express);
});

test("the last shown journey still has the bus after it as a fallback", () => {
  const buses = Array.from({ length: 10 }, (_, index) => ({
    ...ride("08:00", "08:20", [`A${index}`]),
    departure: 480 + index * 10,
    arrival: 500 + index * 10,
  }));
  const { options, fallbacks } = selectCandidates(buses, { kind: "earliest" });
  assert.equal(options.length, 8);
  assert.deepEqual(fallbacks, [buses[8]]);
});

test("last lists the latest starts, one per first bus", () => {
  const direct = ride("21:00", "21:20", ["A9"]);
  const connects = ride("20:30", "21:40", ["A8", "B8"]);
  assert.deepEqual(
    selectCandidates([connects, direct, A], { kind: "last" }).options,
    [direct, connects, A],
  );
});
