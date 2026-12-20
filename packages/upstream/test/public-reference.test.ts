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
