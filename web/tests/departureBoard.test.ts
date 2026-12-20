import { expect, test } from "vitest";
import { departureBoard } from "../src/lib/departureBoard";
import type { Line } from "../src/lib/stopChoice";
import type { LiveBus, StopDeparture } from "../src/types";

const at = (time: string) => Date.parse(`2026-12-21T${time}:00+05:30`);
const now = at("10:00");
const lines: Line[] = [
  {
    route: "CM01",
    direction: "out",
    towards: "Fort",
    stopIds: ["a", "b", "c", "d"],
  },
  {
    route: "CM01",
    direction: "back",
    towards: "Makumbura",
    stopIds: ["d2", "c2", "b2", "a2"],
  },
];
const leaving = (time: string, slot: string, stop = "c"): StopDeparture => ({
  stop_id: stop,
  stop_position: 2,
  route_code: "CM01",
  direction_id: stop === "c" ? "out" : "back",
  end_location: stop === "c" ? "Fort" : "Makumbura",
  slot_id: slot,
  scheduled_time: new Date(at(time)).toISOString(),
});
const bus = (
  slot: string,
  next: string,
  more: Partial<LiveBus> = {},
): LiveBus => ({
  id: `bus-${slot}`,
  lat: 6.9,
  lng: 79.9,
  direction_id: "out",
  slot_id: slot,
  stop_id: next,
  gps_age_s: 10,
  ...more,
});
const times = (rows: { scheduled: number }[]) =>
  rows.map((row) => (row.scheduled - now) / 60_000);

test("each side of the road lists its own buses, soonest first", () => {
  const sides = departureBoard(
    ["c", "c2"],
    [
      leaving("10:20", "s2"),
      leaving("10:05", "s1"),
      leaving("10:08", "s3", "c2"),
    ],
    [],
    lines,
    now,
  );
  expect(sides.map((side) => [side.stopId, times(side.rows)])).toEqual([
    ["c", [5, 20]],
    ["c2", [8]],
  ]);
});

test("a late bus still on its way stays listed, an unseen one goes", () => {
  const [side] = departureBoard(
    ["c"],
    [leaving("09:52", "late"), leaving("09:54", "unseen")],
    [bus("late", "b")],
    lines,
    now,
  );
  expect(times(side.rows)).toEqual([-8]);
  expect(side.rows[0].approach?.stopsAway).toBe(1);
  expect(side.approaching).toEqual([]);
});

test("a bus that has passed takes its departure with it, even early", () => {
  const sides = departureBoard(
    ["c"],
    [leaving("10:03", "early")],
    [bus("early", "d")],
    lines,
    now,
  );
  expect(sides).toEqual([]);
});

test("a bus's position counts only for the trip it is on", () => {
  const [side] = departureBoard(
    ["c"],
    [leaving("10:04", "s1"), leaving("12:30", "s1")],
    [bus("s1", "c"), bus("s1", "c")],
    lines,
    now,
  );
  expect(side.rows.map((row) => row.approach?.stopsAway ?? null)).toEqual([
    0,
    null,
  ]);
});

test("the same slot in the other direction isn't this bus", () => {
  const [side] = departureBoard(
    ["c"],
    [leaving("10:04", "s1")],
    [bus("s1", "c2", { direction_id: "back" })],
    lines,
    now,
  );
  expect(side.rows[0].approach).toBeNull();
});

test("unlisted buses on the way are kept apart, without a frozen or ending one", () => {
  const [side] = departureBoard(
    ["c"],
    [leaving("10:30", "s1")],
    [
      bus("extra", "a"),
      bus("frozen", "a", { gps_age_s: 400 }),
      bus("lost", "elsewhere"),
    ],
    lines,
    now,
  );
  expect(
    side.approaching.map(({ bus: found, stopsAway }) => [found.id, stopsAway]),
  ).toEqual([["bus-extra", 2]]);
  expect(departureBoard(["d"], [], [bus("extra", "a")], lines, now)).toEqual(
    [],
  );
});
