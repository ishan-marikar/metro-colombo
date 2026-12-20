import assert from "node:assert/strict";
import { test } from "node:test";
import {
  decodePolyline,
  planJourney,
  publicPlaces,
  publicRoutes,
  publicStops,
  type PublicNetwork,
  type Timetable,
} from "@metro/upstream";

const stop = (
  index: number,
  id: string,
  code: string,
  place: string,
  lat: number,
  lon: number,
) => ({
  id,
  code,
  name_en: ` ${code} `,
  name_si: code,
  name_ta: code,
  lat,
  lon,
  place_key: place,
  place_name: place,
  active: true,
});
const stops = [
  stop(0, "s0", "A", "a", 6.9, 79.9),
  stop(1, "s1", "B", "b", 6.91, 79.91),
  stop(2, "s2", "C", "c", 6.92, 79.92),
  stop(3, "s3", "D", "d", 6.93, 79.93),
  stop(4, "s4", "E", "d", 6.9302, 79.9302),
];
const direction = (
  id: string,
  routeId: string,
  routeCode: string,
  indices: number[],
  fares: number[],
) => ({
  id,
  route_id: routeId,
  route_code: routeCode,
  kind: "base",
  is_return: false,
  start: routeCode,
  end: routeCode,
  stops: indices,
  distances_m: indices.map((_, index) => index * 100),
  length_m: (indices.length - 1) * 100,
  line: null,
  line_url: null,
  fares: [{ category_id: "cat", priced: 80, full: fares }],
});
const network: PublicNetwork = {
  version: "v",
  fare_date: "2026-12-09",
  categories: [{ id: "cat", name: "Metro Bus" }],
  routes: [
    {
      id: "r1",
      code: "R1",
      name: "Route 1",
      colour: "#123456",
      directions: ["d1"],
    },
    { id: "r2", code: "R2", name: "Route 2", directions: ["d2"] },
  ],
  stops,
  places: [
    {
      key: "a",
      name: "A place",
      name_si: "A",
      name_ta: "A",
      lat: 6.9001,
      lon: 79.9001,
      stops: [0],
      routes: ["R1"],
    },
  ],
  directions: [
    direction("d1", "r1", "R1", [0, 1, 2], [50, 80, 50]),
    direction("d2", "r2", "R2", [2, 3], [40]),
  ],
};
const timetables = new Map<string, Timetable>([
  [
    "d1",
    {
      direction_id: "d1",
      trips: [
        {
          slot_id: "t1",
          schedule_code: "R1",
          slot_number: 1,
          times: ["08:00", "08:10", "08:20"],
          bus: { id: "b1", plate: "WP-NE-1" },
          assigned: true,
        },
      ],
    },
  ],
  [
    "d2",
    {
      direction_id: "d2",
      trips: [
        {
          slot_id: "t2",
          schedule_code: "R2",
          slot_number: 1,
          times: ["08:30", "08:40"],
          bus: null,
          assigned: false,
        },
      ],
    },
  ],
]);

test("polyline6 decodes to GeoJSON line coordinates", () => {
  assert.deepEqual(
    decodePolyline("_p~iF~ps|U_ulLnnqC_mqNvxq`@", 1e5)[0],
    [-120.2, 38.5],
  );
});

test("routes and stops map public data onto the reference schema", () => {
  const routes = publicRoutes(network);
  assert.deepEqual(
    routes.map((route) => [route.code, route.directions[0]?.id]),
    [
      ["R1", "d1"],
      ["R2", "d2"],
    ],
  );
  assert.equal(routes[0]?.color_hex, "#123456");
  assert.deepEqual(
    publicStops(network, network.directions[0]!).map((item) => [
      item.stop_code,
      item.sequence_number,
      item.stop_name_en,
    ]),
    [
      ["A", 1, "A"],
      ["B", 2, "B"],
      ["C", 3, "C"],
    ],
  );
});

test("places link to the nearest public stop", () => {
  assert.deepEqual(publicPlaces(network), [
    {
      id: 1,
      name: "A place",
      name_si: "A",
      name_ta: "A",
      category: "Place",
      walk_meters: 16,
      stop_code: "A",
      stop_id: "s0",
    },
  ]);
});

test("direct plans use the public timetable and fare matrix", () => {
  const plan = planJourney({
    network,
    timetables,
    fromStopId: "s0",
    toStopId: "s2",
    date: "2026-12-09",
    now: Date.parse("2026-12-09T07:00:00+05:30"),
  });
  assert.equal(plan.options.length, 1);
  const option = plan.options[0]!;
  assert.equal(option.departure_time, "2026-12-09T02:30:00.000Z");
  assert.equal(option.arrival_time, "2026-12-09T02:50:00.000Z");
  assert.equal(option.total_fare.full_amount, 80);
  assert.equal(option.rides, 1);
  assert.equal(option.transfers, 0);
});

test("a ride carries the whole trip's times, including stops before boarding", () => {
  const plan = planJourney({
    network,
    timetables,
    fromStopId: "s1",
    toStopId: "s2",
    date: "2026-12-09",
    now: Date.parse("2026-12-09T07:00:00+05:30"),
  });
  const leg = plan.options[0]!.legs[0] as {
    ride: { trip_times: ReadonlyArray<string | null> };
  };
  assert.deepEqual(leg.ride.trip_times, [
    "2026-12-09T02:30:00.000Z",
    "2026-12-09T02:40:00.000Z",
    "2026-12-09T02:50:00.000Z",
  ]);
});

test("a grouped stop falls back to a nearby stop in the same place", () => {
  const plan = planJourney({
    network,
    timetables,
    fromStopId: "s0",
    toStopId: "s4",
    date: "2026-12-09",
    now: Date.parse("2026-12-09T07:00:00+05:30"),
  });
  assert.equal(plan.options.length, 1);
  assert.equal(plan.to_stop.id, "s4");
  assert.equal(plan.options[0]?.arrival_time, "2026-12-09T03:10:00.000Z");
});

test("a same-stop transfer is offered when no direct bus exists", () => {
  const plan = planJourney({
    network,
    timetables,
    fromStopId: "s0",
    toStopId: "s3",
    date: "2026-12-09",
    now: Date.parse("2026-12-09T07:00:00+05:30"),
  });
  assert.equal(plan.options.length, 1);
  const option = plan.options[0]!;
  assert.equal(option.arrival_time, "2026-12-09T03:10:00.000Z");
  assert.equal(option.total_fare.full_amount, 120);
  assert.equal(option.rides, 2);
  assert.equal(option.transfers, 1);
});
