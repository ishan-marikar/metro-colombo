import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigProvider, Effect, Layer } from "effect";
import { HttpClient } from "effect/http";
import { fakeHttpClient, type FakeReply } from "@metro/core/testing";
import {
  PublicReference,
  ReferenceUpstream,
  type ReferenceUpstreamShape,
} from "@metro/upstream";

const stop = (id: string, code: string, lat: number, lon: number) => ({
  id,
  code,
  name_en: ` ${code} `,
  name_si: code,
  name_ta: code,
  lat,
  lon,
  place_key: code.toLowerCase(),
  place_name: code,
  active: true,
});
const network = {
  data: {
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
    ],
    stops: [
      stop("s0", "A", 6.9, 79.9),
      stop("s1", "B", 6.91, 79.91),
      stop("s2", "C", 6.92, 79.92),
    ],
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
      {
        id: "d1",
        route_id: "r1",
        route_code: "R1",
        kind: "base",
        is_return: false,
        start: "A",
        end: "C",
        stops: [0, 1, 2],
        distances_m: [0, 100, 200],
        length_m: 200,
        line: "_p~iF~ps|U_ulLnnqC_mqNvxq`@",
        line_url: null,
        fares: [{ category_id: "cat", priced: 80, full: [50, 80, 50] }],
      },
    ],
  },
};
const timetable = {
  data: {
    date: "2026-12-09",
    directions: [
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
  },
};
const ICS =
  "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nDTSTART;VALUE=DATE:20261025\r\nSUMMARY:Vap Full Moon Poya Day\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
const replies: Record<string, FakeReply> = {
  "https://metrobusapiprod.eimsky.com/fare-service/api/v1/public/network": {
    status: 200,
    json: network,
  },
  "https://metrobusapiprod.eimsky.com/fare-service/api/v1/public/timetable": {
    status: 200,
    json: timetable,
  },
  "https://ics.calendarlabs.com/517/c90b2261/Sri_Lanka_Holidays.ics": {
    status: 200,
    text: ICS,
  },
};
const setup = (overrides: Record<string, FakeReply> = {}) => {
  const all = { ...replies, ...overrides };
  const http = fakeHttpClient((request) => {
    const reply = all[`${request.url.origin}${request.url.pathname}`];
    return reply ?? { status: 404, json: { error: { message: "no path" } } };
  });
  const layer = PublicReference.pipe(
    Layer.provide(Layer.succeed(HttpClient.HttpClient, http.client)),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnvRecord({
          EIMSKY_BASE: "https://metrobusapiprod.eimsky.com",
        }),
      ),
    ),
  );
  const run = <A, E>(f: (u: ReferenceUpstreamShape) => Effect.Effect<A, E>) =>
    Effect.runPromise(
      Effect.gen(function* () {
        return yield* f(yield* ReferenceUpstream);
      }).pipe(Effect.provide(layer)),
    );
  return { http, run };
};

test("routes are read from the unauthenticated public network", async () => {
  const { http, run } = setup();
  const routes = await run((u) => u.routes);
  assert.deepEqual(
    routes.map((route) => [
      route.code,
      route.color_hex,
      route.directions[0]?.id,
    ]),
    [["R1", "#123456", "d1"]],
  );
  assert.equal(
    http.requests[0]?.url.toString(),
    "https://metrobusapiprod.eimsky.com/fare-service/api/v1/public/network",
  );
  assert.equal(http.requests[0]?.headers["authorization"], undefined);
});

test("stops and geometry come from the same cached network", async () => {
  const { http, run } = setup();
  const result = await run((u) =>
    Effect.gen(function* () {
      const routes = yield* u.routes;
      const direction = routes[0]!.directions[0]!;
      const stops = yield* u.stops(routes[0]!, direction);
      const geometry = (yield* u.geometry(routes[0]!, direction)) as {
        type: string;
        features: unknown[];
      };
      return { stops, geometry };
    }),
  );
  assert.deepEqual(
    result.stops.map((item) => [item.stop_code, item.sequence_number]),
    [
      ["A", 1],
      ["B", 2],
      ["C", 3],
    ],
  );
  assert.equal(result.geometry.type, "FeatureCollection");
  assert.equal(result.geometry.features.length, 1);
  assert.equal(
    http.requests.filter((request) =>
      request.url.pathname.endsWith("/public/network"),
    ).length,
    1,
  );
});

test("places and journeys are built locally", async () => {
  const { run } = setup();
  const places = await run((u) => u.places);
  assert.equal(places[0]?.stop_code, "A");
  const plan = await run((u) => u.journey("s0", "s2", "2026-12-10"));
  assert.equal(plan.options.length, 1);
  assert.equal(plan.options[0]?.total_fare.full_amount, 80);
});

test("an unpriced stop pair leaves the fare incomplete and the rest readable", async () => {
  const [first, ...others] = network.data.directions;
  const sparse = {
    data: {
      ...network.data,
      directions: [
        {
          ...first,
          fares: [
            {
              category_id: "cat",
              priced: 2,
              full: [50, null, 50],
              half: [25, null, 25],
            },
          ],
        },
        ...others,
      ],
    },
  };
  const { run } = setup({
    "https://metrobusapiprod.eimsky.com/fare-service/api/v1/public/network": {
      status: 200,
      json: sparse,
    },
  });
  const routes = await run((u) => u.routes);
  assert.equal(routes.length, 1);
  const plan = await run((u) => u.journey("s0", "s2", "2026-12-10"));
  assert.equal(plan.options.length, 1);
  assert.equal(plan.options[0]?.total_fare.complete, false);
});

const trip = (slot: string, times: string[]) => ({
  slot_id: slot,
  schedule_code: "R1",
  slot_number: 1,
  times,
  bus: null,
});
const timetableOf = (trips: ReturnType<typeof trip>[]) => ({
  [TIMETABLE]: {
    status: 200,
    json: {
      data: { date: "2026-12-10", directions: [{ direction_id: "d1", trips }] },
    },
  },
});
const TIMETABLE =
  "https://metrobusapiprod.eimsky.com/fare-service/api/v1/public/timetable";

test("a search by arrival time or for the last bus reads past the first eight journeys", async () => {
  const trips = Array.from({ length: 14 }, (_, index) => {
    const hour = String(6 + index).padStart(2, "0");
    return trip(`t${index}`, [`${hour}:00`, `${hour}:10`, `${hour}:20`]);
  });
  const { run } = setup(timetableOf(trips));
  const starts = (plan: { options: ReadonlyArray<Record<string, unknown>> }) =>
    plan.options.map((option) => option.departure_time);
  const byFive = await run((u) =>
    u.journey("s0", "s2", "2026-12-10", { kind: "arriveBy", time: "17:20" }),
  );
  assert.equal(starts(byFive)[0], "2026-12-10T11:30:00.000Z");
  assert.equal(byFive.coverage?.complete, false);
  const last = await run((u) =>
    u.journey("s0", "s2", "2026-12-10", { kind: "last" }),
  );
  assert.equal(starts(last)[0], "2026-12-10T13:30:00.000Z");
  const plain = await run((u) => u.journey("s0", "s2", "2026-12-10"));
  assert.equal(starts(plain)[0], "2026-12-10T00:30:00.000Z");
  assert.equal(plain.fallbacks?.length, 1);
});

test("a trip past midnight arrives the next day", async () => {
  const { run } = setup(
    timetableOf([trip("night", ["23:50", "00:05", "00:15"])]),
  );
  const plan = await run((u) => u.journey("s0", "s2", "2026-12-10"));
  assert.equal(plan.options[0]?.arrival_time, "2026-12-10T18:45:00.000Z");
  assert.equal(plan.options[0]?.total_minutes, 25);
});

test("a search fails when no route has a timetable, rather than finding no buses", async () => {
  const { run } = setup({ [TIMETABLE]: { status: 503 } });
  await assert.rejects(
    run((u) => u.journey("s0", "s2", "2026-12-10")),
    /no timetable/,
  );
});

test("a stop's departures run to the end of the day", async () => {
  const trips = Array.from({ length: 90 }, (_, index) => {
    const at = (minutes: number) =>
      `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
    const start = 5 * 60 + index * 10;
    return trip(`t${index}`, [at(start), at(start + 2), at(start + 4)]);
  });
  const { run } = setup(timetableOf(trips));
  const board = await run((u) => u.departures(["s0"], "2026-12-10"));
  assert.equal(board.departures.length, 90);
});

test("a stop's departures leave out buses that end there and fail without any timetable", async () => {
  const { run } = setup();
  const board = await run((u) => u.departures(["s1", "s2"], "2026-12-10"));
  assert.deepEqual(
    board.departures.map((item) => [
      item.stop_id,
      item.scheduled_time,
      item.end_location,
      item.bus?.registration_number,
    ]),
    [["s1", "2026-12-10T02:40:00.000Z", "C", "WP-NE-1"]],
  );
  const down = setup({ [TIMETABLE]: { status: 503 } });
  await assert.rejects(
    down.run((u) => u.departures(["s1"], "2026-12-10")),
    /no timetable/,
  );
});

test("a slot's trips give a time per stop, past midnight too", async () => {
  const { run } = setup(
    timetableOf([
      trip("mine", ["08:00", "", "08:20"]),
      trip("other", ["09:00", "09:10", "09:20"]),
      trip("mine", ["23:50", "00:00", "00:10"]),
    ]),
  );
  const found = await run((u) => u.trips("d1", "mine", "2026-12-10"));
  assert.deepEqual(
    found.trips.map((item) => item.times),
    [
      ["2026-12-10T02:30:00.000Z", null, "2026-12-10T02:50:00.000Z"],
      [
        "2026-12-10T18:20:00.000Z",
        "2026-12-10T18:30:00.000Z",
        "2026-12-10T18:40:00.000Z",
      ],
    ],
  );
  await assert.rejects(
    run((u) => u.trips("nope", "mine", "2026-12-10")),
    /unknown direction/,
  );
  const down = setup({ [TIMETABLE]: { status: 503 } });
  await assert.rejects(
    down.run((u) => u.trips("d1", "mine", "2026-12-10")),
    /no timetable/,
  );
});

test("the day's timetables are given per route, as upstream sent them", async () => {
  const { run } = setup();
  const timetables = await run((u) => u.timetables!("2026-12-09"));
  assert.deepEqual(timetables, [{ route_code: "R1", ...timetable.data }]);
});

test("a route whose timetable fails is left out of the day's timetables", async () => {
  const { run } = setup({ [TIMETABLE]: { status: 503 } });
  assert.deepEqual(await run((u) => u.timetables!("2026-12-09")), []);
});
