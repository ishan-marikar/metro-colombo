import { describe, expect, test } from "vitest";
import {
  canStillStart,
  deadlineAt,
  doorTimes,
  mergePlans,
  missedFallback,
  shiftClock,
  splitByDeadline,
  transferBetween,
  transfersOf,
  walkTooLate,
  type Doors,
} from "../src/lib/journeyTimes";
import type {
  JourneyOption,
  JourneyPlan,
  Move,
  Ride,
  Stop,
} from "../src/types";

const DAY = "2026-12-21";
const at = (time: string) =>
  new Date(Date.parse(`${DAY}T${time}:00+05:30`)).toISOString();
const stop = (id: string): Stop => ({
  id,
  stop_code: id,
  stop_name_en: id,
  stop_name_si: "",
  stop_name_tm: "",
  latitude: 6.9,
  longitude: 79.9,
});
const ride = (
  run: string,
  from: string,
  departs: string | undefined,
  to: string,
  arrives: string | undefined,
): Ride => ({
  route: { code: "R1", name: "R1" },
  direction_id: "d1",
  slot_id: run,
  end_location: "End",
  trip_times: [at("05:00")],
  board: { ...stop(from), scheduled_time: departs && at(departs) },
  alight: { ...stop(to), scheduled_time: arrives && at(arrives) },
});
const journey = (...rides: Ride[]): JourneyOption => ({
  departure_time: rides[0].board.scheduled_time!,
  arrival_time: rides.at(-1)!.alight.scheduled_time!,
  total_minutes: 0,
  rides: rides.length,
  transfers: rides.length - 1,
  total_fare: { full_amount: 0, half_amount: 0, complete: true },
  legs: rides.map((item) => ({ kind: "ride", ride: item })),
});

const near = "near";
const far = "far";
const A = journey(ride("A", near, "08:00", "north", "08:25"));
const B = journey(ride("B", far, "08:04", "south", "08:20"));
const C = journey(ride("C", far, "08:16", "south", "08:32"));
const doors: Doors = {
  from: { name: "Home", minutes: (s) => (s.id === near ? 2 : 6) },
  to: { name: "Work", minutes: (s) => (s.id === "north" ? 8 : 5) },
};
const deadline = deadlineAt(DAY, "08:30");

describe("the worked example", () => {
  test("B makes 08:30 and means leaving at 07:56", () => {
    const { onTime, later } = splitByDeadline([A, C, B], deadline, doors);
    expect(onTime).toEqual([B]);
    expect(later).toEqual([A, C]);
    const times = doorTimes(B, doors);
    expect(times.leave).toBe(Date.parse(at("07:56")));
    expect(times.reach).toBe(Date.parse(at("08:25")));
  });

  test("missing B means C, 12 minutes later and past the deadline", () => {
    const next = missedFallback(B, [A, B, C], doors);
    expect(next?.option).toBe(C);
    expect(next?.waitMinutes).toBe(12);
    expect(next?.laterMinutes).toBe(12);
    expect(doorTimes(C, doors).reach).toBe(deadline + 7 * 60_000);
  });

  test("another connection on B isn't a way to recover from missing B", () => {
    const viaB = journey(
      ride("B", far, "08:04", "mid", "08:10"),
      ride("D", "mid", "08:20", "south", "08:30"),
    );
    expect(missedFallback(B, [viaB])).toBeNull();
  });

  test("the same bus coming round again later is a fallback", () => {
    const again = ride("B", far, "10:04", "south", "10:20");
    again.trip_times = [at("10:00")];
    expect(missedFallback(B, [journey(again)])?.waitMinutes).toBe(120);
  });

  test("an express that overtakes is reported as arriving sooner", () => {
    const express = journey(ride("E", far, "08:06", "south", "08:15"));
    expect(missedFallback(B, [express, C], doors)?.laterMinutes).toBe(-5);
  });
});

test("an unknown walk leaves the door times out instead of inventing them", () => {
  const unknown: Doors = { from: { name: "Home", minutes: () => null } };
  const times = doorTimes(B, unknown);
  expect(times.leave).toBeNull();
  expect(times.reach).toBe(Date.parse(at("08:20")));
});

test("a stop on its own adds no walk", () => {
  expect(doorTimes(B, {}).reach).toBe(Date.parse(at("08:20")));
  expect(canStillStart(B, Date.parse(at("08:04")))).toBe(true);
});

test("a bus stays listed until it leaves, flagged once the walk no longer fits", () => {
  expect(canStillStart(B, Date.parse(at("07:59")))).toBe(true);
  expect(canStillStart(B, Date.parse(at("08:05")))).toBe(false);
  expect(walkTooLate(B, doors, Date.parse(at("07:50")))).toBe(false);
  expect(walkTooLate(B, doors, Date.parse(at("07:59")))).toBe(true);
  expect(walkTooLate(B, {}, Date.parse(at("08:03")))).toBe(false);
});

describe("transfers", () => {
  const walk = { estimated_minutes: 4 } as Move;
  const after = (minutes: string) =>
    transferBetween(
      ride("A", "x", "08:00", "m", "08:10"),
      ride("B", "n", minutes, "y", "09:00"),
      walk,
    ).status;
  test("four minutes of walking and two of margin", () => {
    expect(after("08:15")).toBe("missed");
    expect(after("08:16")).toBe("tight");
    expect(after("08:18")).toBe("tight");
    expect(after("08:19")).toBe("ok");
  });
  test("missing times or walks are unknown", () => {
    const first = ride("A", "x", "08:00", "m", "08:10");
    const second = ride("B", "n", "08:30", "y", "09:00");
    expect(transferBetween(first, second, null).status).toBe("unknown");
    expect(transferBetween(first, second, {} as Move).status).toBe("unknown");
    expect(
      transferBetween(ride("A", "x", "08:00", "m", undefined), second, walk)
        .status,
    ).toBe("unknown");
  });
  test("a change at the same stop needs no walk", () => {
    const option = journey(
      ride("A", "x", "08:00", "m", "08:10"),
      ride("B", "m", "08:15", "y", "09:00"),
    );
    expect(transfersOf(option)).toEqual([
      { status: "ok", windowMinutes: 5, walkMinutes: 0, rideIndex: 1 },
    ]);
  });
});

test("deadlines are Colombo time and shift by the last walk", () => {
  expect(new Date(deadline).toISOString()).toBe("2026-12-21T03:00:00.000Z");
  expect(shiftClock("08:30", 4.2)).toBe("08:25");
  expect(shiftClock("00:03", 10)).toBe("00:00");
});

test("merging stop pairs keeps one entry per bus, with the better walk", () => {
  const viaNorth = journey(ride("B", far, "08:04", "north", "08:19"));
  const plan = (options: JourneyOption[]): JourneyPlan => ({
    from_stop: stop(far),
    to_stop: stop("south"),
    date: DAY,
    queried_at: at("06:00"),
    is_now: false,
    options,
    coverage: { complete: true, missing_routes: [] },
  });
  const merged = mergePlans([plan([viaNorth, C]), plan([B])], doors);
  expect(merged?.options).toEqual([B, C]);
  expect(merged?.coverage?.complete).toBe(true);
});
