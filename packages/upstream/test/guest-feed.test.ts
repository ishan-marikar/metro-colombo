import assert from "node:assert/strict";
import { test } from "node:test";
import { Clock, ConfigProvider, Effect, Fiber, Layer, Option } from "effect";
import { HttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { ObjectStore, StateStore } from "@metro/core";
import {
  fakeHttpClient,
  memoryObjectStore,
  memoryStateStore,
  settle,
  testClockAt,
} from "@metro/core/testing";
import {
  AuthClient,
  AuthHttpError,
  type AuthClientShape,
  GuestFleetFeed,
  LiveFeed,
} from "@metro/upstream";

const varint = (value: number) => {
  const bytes: number[] = [];
  let rest = value;
  while (rest > 0x7f) {
    bytes.push((rest & 0x7f) | 0x80);
    rest = Math.floor(rest / 128);
  }
  bytes.push(rest);
  return Buffer.from(bytes);
};
const key = (field: number, wire: number) => varint(field * 8 + wire);
const text = (field: number, value: string) =>
  Buffer.concat([
    key(field, 2),
    varint(Buffer.byteLength(value)),
    Buffer.from(value),
  ]);
const number = (field: number, value: number) =>
  Buffer.concat([key(field, 0), varint(value)]);
const double = (field: number, value: number) => {
  const body = Buffer.alloc(8);
  body.writeDoubleLE(value);
  return Buffer.concat([key(field, 1), body]);
};
const bus = Buffer.concat([
  text(1, "bus-1"),
  text(2, "route-1"),
  text(3, "direction-1"),
  text(4, "WP-NE-1"),
  double(5, 6.9),
  double(6, 79.9),
]);
const update = Buffer.concat([
  number(1, 1_796_796_788_532),
  Buffer.concat([key(2, 2), varint(bus.length), bus]),
]);
const snapshot = Buffer.concat([key(2, 2), varint(update.length), update]);

const stubAuth: AuthClientShape = {
  guest: () => Effect.succeed({ token: "guest-token", expiresInSeconds: 899 }),
};

test("the guest feed polls the protobuf snapshot without a login", async () => {
  const http = fakeHttpClient(() => ({ status: 200, bytes: snapshot }));
  const layer = GuestFleetFeed.pipe(
    Layer.provide(Layer.succeed(ObjectStore, memoryObjectStore())),
    Layer.provide(Layer.succeed(StateStore, memoryStateStore())),
    Layer.provide(Layer.succeed(AuthClient, stubAuth)),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, http.client)),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnvRecord({
          EIMSKY_BASE: "https://metrobusapiprod.eimsky.com",
        }),
      ),
    ),
  );
  const batches: unknown[][] = [];
  await Effect.runPromise(
    Effect.gen(function* () {
      const feed = yield* LiveFeed;
      const fiber = yield* feed
        .run({
          onMessage: () => {},
          onBatch: (payload) => void batches.push([...payload]),
        })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Effect.sleep(100);
      yield* Fiber.interrupt(fiber);
    }).pipe(Effect.provide(layer)),
  );
  const snapshotRequest = http.requests.find((request) =>
    request.url.pathname.endsWith("/fleet/snapshot"),
  );
  assert.equal(
    snapshotRequest?.url.toString(),
    "https://metrobusapiprod.eimsky.com/ticketing-service/api/v1/fleet/snapshot",
  );
  assert.equal(snapshotRequest?.headers["authorization"], "Bearer guest-token");
  assert.equal(snapshotRequest?.headers["accept"], "application/x-protobuf");
  assert.deepEqual(batches, [
    [
      {
        bus_id: "bus-1",
        route_id: "route-1",
        direction_id: "direction-1",
        registration_number: "WP-NE-1",
        lat: 6.9,
        lng: 79.9,
      },
    ],
  ]);
});

test("a refused guest token is retried with backoff that stops at a minute", async () => {
  const minted: number[] = [];
  const limited: AuthClientShape = {
    guest: () =>
      Effect.flatMap(Clock.currentTimeMillis, (now) => {
        minted.push(now);
        return Effect.fail(
          new AuthHttpError({
            endpoint: "guest-token",
            message: "upstream /auth/guest-token answered HTTP 429",
            status: 429,
          }),
        );
      }),
  };
  const http = fakeHttpClient(() => ({ status: 200, bytes: snapshot }));
  const layer = GuestFleetFeed.pipe(
    Layer.provide(Layer.succeed(ObjectStore, memoryObjectStore())),
    Layer.provide(Layer.succeed(StateStore, memoryStateStore())),
    Layer.provide(Layer.succeed(AuthClient, limited)),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, http.client)),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({}))),
    Layer.provideMerge(testClockAt(0)),
  );
  await Effect.runPromise(
    Effect.gen(function* () {
      const feed = yield* LiveFeed;
      const fiber = yield* feed
        .run({ onMessage: () => {}, onBatch: () => {} })
        .pipe(Effect.forkChild({ startImmediately: true }));
      for (let second = 0; second < 250; second++) {
        yield* settle;
        yield* TestClock.adjust("1 second");
      }
      yield* Fiber.interrupt(fiber);
    }).pipe(Effect.provide(layer)),
  );
  assert.deepEqual(
    minted.map((at) => at / 1000),
    [0, 10, 30, 70, 130, 190, 250],
  );
  assert.equal(http.requests.length, 0);
});

test("a rate-limited guest token waits as long as the operator asks, up to an hour", async () => {
  const minted: number[] = [];
  const hints = [1_225_000, 7_200_000];
  const limited: AuthClientShape = {
    guest: () =>
      Effect.flatMap(Clock.currentTimeMillis, (now) => {
        minted.push(now);
        const retryAfterMs = hints.shift();
        return retryAfterMs === undefined
          ? Effect.succeed({ token: "guest-token", expiresInSeconds: 899 })
          : Effect.fail(
              new AuthHttpError({
                endpoint: "guest-token",
                message: "upstream /auth/guest-token answered HTTP 429",
                status: 429,
                retryAfterMs,
              }),
            );
      }),
  };
  const http = fakeHttpClient(() => ({ status: 200, bytes: snapshot }));
  const layer = GuestFleetFeed.pipe(
    Layer.provide(Layer.succeed(ObjectStore, memoryObjectStore())),
    Layer.provide(Layer.succeed(StateStore, memoryStateStore())),
    Layer.provide(Layer.succeed(AuthClient, limited)),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, http.client)),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({}))),
    Layer.provideMerge(testClockAt(0)),
  );
  await Effect.runPromise(
    Effect.gen(function* () {
      const feed = yield* LiveFeed;
      const fiber = yield* feed
        .run({ onMessage: () => {}, onBatch: () => {} })
        .pipe(Effect.forkChild({ startImmediately: true }));
      for (let minute = 0; minute < 85; minute++) {
        yield* settle;
        yield* TestClock.adjust("1 minute");
      }
      yield* Fiber.interrupt(fiber);
    }).pipe(Effect.provide(layer)),
  );
  assert.deepEqual(
    minted.map((at) => at / 1000),
    [0, 1_225, 1_225 + 3_600],
  );
});

test("a restarted run keeps the guest token and still waits out a rate limit", async () => {
  const minted: number[] = [];
  let refuse = false;
  const auth: AuthClientShape = {
    guest: () =>
      Effect.flatMap(Clock.currentTimeMillis, (now) => {
        minted.push(now);
        return refuse
          ? Effect.fail(
              new AuthHttpError({
                endpoint: "guest-token",
                message: "upstream /auth/guest-token answered HTTP 429",
                status: 429,
                retryAfterMs: 600_000,
              }),
            )
          : Effect.succeed({ token: "guest-token", expiresInSeconds: 899 });
      }),
  };
  const http = fakeHttpClient(() => ({ status: 200, bytes: snapshot }));
  const layer = GuestFleetFeed.pipe(
    Layer.provide(Layer.succeed(ObjectStore, memoryObjectStore())),
    Layer.provide(Layer.succeed(StateStore, memoryStateStore())),
    Layer.provide(Layer.succeed(AuthClient, auth)),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, http.client)),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({}))),
    Layer.provideMerge(testClockAt(0)),
  );
  const handlers = { onMessage: () => {}, onBatch: () => {} };
  await Effect.runPromise(
    Effect.gen(function* () {
      const feed = yield* LiveFeed;
      const runFor = (seconds: number) =>
        Effect.gen(function* () {
          const fiber = yield* feed
            .run(handlers)
            .pipe(Effect.forkChild({ startImmediately: true }));
          for (let second = 0; second < seconds; second++) {
            yield* settle;
            yield* TestClock.adjust("1 second");
          }
          yield* Fiber.interrupt(fiber);
        });
      yield* runFor(30);
      yield* runFor(30);
      assert.deepEqual(minted, [0]);
      yield* TestClock.adjust("15 minutes");
      refuse = true;
      yield* runFor(30);
      yield* runFor(30);
      yield* runFor(30);
    }).pipe(Effect.provide(layer)),
  );
  assert.deepEqual(
    minted.map((at) => at / 1000),
    [0, 960],
  );
});

const feedLayer = (
  auth: AuthClientShape,
  http: ReturnType<typeof fakeHttpClient>,
  backing: Map<string, string>,
  startAt: number,
  objects = memoryObjectStore(),
) =>
  GuestFleetFeed.pipe(
    Layer.provide(Layer.succeed(ObjectStore, objects)),
    Layer.provide(Layer.succeed(StateStore, memoryStateStore(backing))),
    Layer.provide(Layer.succeed(AuthClient, auth)),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, http.client)),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({}))),
    Layer.provideMerge(testClockAt(startAt)),
  );

const runFeed = (layer: ReturnType<typeof feedLayer>, seconds: number) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const feed = yield* LiveFeed;
      const fiber = yield* feed
        .run({ onMessage: () => {}, onBatch: () => {} })
        .pipe(Effect.forkChild({ startImmediately: true }));
      for (let second = 0; second < seconds; second++) {
        yield* settle;
        yield* TestClock.adjust("1 second");
      }
      yield* Fiber.interrupt(fiber);
    }).pipe(Effect.provide(layer)),
  );

test("a rebuilt feed reuses the stored guest token instead of minting another", async () => {
  const minted: number[] = [];
  const auth: AuthClientShape = {
    guest: () =>
      Effect.flatMap(Clock.currentTimeMillis, (now) => {
        minted.push(now);
        return Effect.succeed({ token: "kept-token", expiresInSeconds: 899 });
      }),
  };
  const backing = new Map<string, string>();
  const http = fakeHttpClient(() => ({ status: 200, bytes: snapshot }));
  await runFeed(feedLayer(auth, http, backing, 0), 20);
  await runFeed(feedLayer(auth, http, backing, 60_000), 20);
  assert.deepEqual(minted, [0]);
  assert.ok(
    http.requests.every(
      (request) => request.headers["authorization"] === "Bearer kept-token",
    ),
  );
});

test("a rebuilt feed waits out a rate limit the last one was given", async () => {
  const minted: number[] = [];
  let refuse = true;
  const auth: AuthClientShape = {
    guest: () =>
      Effect.flatMap(Clock.currentTimeMillis, (now) => {
        minted.push(now);
        if (!refuse)
          return Effect.succeed({
            token: "later-token",
            expiresInSeconds: 899,
          });
        refuse = false;
        return Effect.fail(
          new AuthHttpError({
            endpoint: "guest-token",
            message: "upstream /auth/guest-token answered HTTP 429",
            status: 429,
            retryAfterMs: 600_000,
          }),
        );
      }),
  };
  const backing = new Map<string, string>();
  const http = fakeHttpClient(() => ({ status: 200, bytes: snapshot }));
  await runFeed(feedLayer(auth, http, backing, 0), 5);
  await runFeed(feedLayer(auth, http, backing, 30_000), 700);
  assert.deepEqual(
    minted.map((at) => at / 1000),
    [0, 600],
  );
});

test("a refused token is forgotten, so the next attempt mints a fresh one", async () => {
  const minted: number[] = [];
  const auth: AuthClientShape = {
    guest: () =>
      Effect.flatMap(Clock.currentTimeMillis, (now) => {
        minted.push(now);
        return Effect.succeed({
          token: `token-${minted.length}`,
          expiresInSeconds: 899,
        });
      }),
  };
  const backing = new Map<string, string>();
  let first = true;
  const http = fakeHttpClient(() => {
    if (!first) return { status: 200, bytes: snapshot };
    first = false;
    return { status: 401, bytes: new Uint8Array() };
  });
  await runFeed(feedLayer(auth, http, backing, 0), 30);
  assert.equal(minted.length, 2);
  assert.match(backing.get("guest-feed:pool") ?? "", /token-2/);
});

test("runs that overlap share one guest token mint", async () => {
  let mints = 0;
  const auth: AuthClientShape = {
    guest: () =>
      Effect.sleep("1 second").pipe(
        Effect.as({ token: "shared-token", expiresInSeconds: 899 }),
        Effect.tap(() => Effect.sync(() => void mints++)),
      ),
  };
  const http = fakeHttpClient(() => ({ status: 200, bytes: snapshot }));
  await Effect.runPromise(
    Effect.gen(function* () {
      const feed = yield* LiveFeed;
      const handlers = { onMessage: () => {}, onBatch: () => {} };
      const one = yield* feed
        .run(handlers)
        .pipe(Effect.forkChild({ startImmediately: true }));
      const two = yield* feed
        .run(handlers)
        .pipe(Effect.forkChild({ startImmediately: true }));
      for (let second = 0; second < 10; second++) {
        yield* settle;
        yield* TestClock.adjust("1 second");
      }
      yield* Fiber.interrupt(one);
      yield* Fiber.interrupt(two);
    }).pipe(Effect.provide(feedLayer(auth, http, new Map(), 0))),
  );
  assert.equal(mints, 1);
});

const RELAYS = [
  "https://129-212-230-139.sslip.io",
  "https://143-198-207-117.sslip.io",
];

const relayedLayer = (
  auth: AuthClientShape,
  http: ReturnType<typeof fakeHttpClient>,
) =>
  GuestFleetFeed.pipe(
    Layer.provide(Layer.succeed(ObjectStore, memoryObjectStore())),
    Layer.provide(Layer.succeed(StateStore, memoryStateStore())),
    Layer.provide(Layer.succeed(AuthClient, auth)),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, http.client)),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnvRecord({
          METRO_RELAY_URL: RELAYS.join(", "),
          METRO_RELAY_SECRET: "relay-secret",
        }),
      ),
    ),
    Layer.provideMerge(testClockAt(0)),
  );

// Stands in for upstream: three guest tokens per address in any hour, then 429.
const limitedUpstream = () => {
  const mints: { base: string; at: number }[] = [];
  let refusals = 0;
  const auth: AuthClientShape = {
    guest: (via) =>
      Effect.flatMap(Clock.currentTimeMillis, (now) => {
        const base = Option.match(via ?? Option.none(), {
          onNone: () => "direct",
          onSome: (relay) => relay.base,
        });
        const lastHour = mints.filter(
          (mint) => mint.base === base && mint.at > now - 3_600_000,
        );
        if (lastHour.length >= 3) {
          refusals++;
          return Effect.fail(
            new AuthHttpError({
              endpoint: "guest-token",
              message: "upstream /auth/guest-token answered HTTP 429",
              status: 429,
              retryAfterMs: lastHour[0].at + 3_600_000 - now,
            }),
          );
        }
        mints.push({ base, at: now });
        return Effect.succeed({
          token: `${base}#${mints.length}`,
          expiresInSeconds: 899,
        });
      }),
  };
  return { auth, mints, refusals: () => refusals };
};

const runFor = (
  layer: ReturnType<typeof relayedLayer>,
  seconds: number,
  step = 5,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const feed = yield* LiveFeed;
      const fiber = yield* feed
        .run({ onMessage: () => {}, onBatch: () => {} })
        .pipe(Effect.forkChild({ startImmediately: true }));
      for (let elapsed = 0; elapsed < seconds; elapsed += step) {
        yield* settle;
        yield* TestClock.adjust(`${step} seconds`);
      }
      yield* Fiber.interrupt(fiber);
    }).pipe(Effect.provide(layer)),
  );

test("two relays keep the feed live for hours without either asking for a fourth token in an hour", async () => {
  const upstream = limitedUpstream();
  const http = fakeHttpClient(() => ({ status: 200, bytes: snapshot }));
  await runFor(relayedLayer(upstream.auth, http), 3 * 3600);
  assert.equal(upstream.refusals(), 0);
  assert.ok(upstream.mints.length >= 12);
  for (const relay of RELAYS)
    assert.ok(upstream.mints.some((mint) => mint.base === relay));
  assert.ok(http.requests.length > (3 * 3600) / 5 - 10);
});

test("each snapshot goes through the relay that issued its token", async () => {
  const upstream = limitedUpstream();
  const http = fakeHttpClient(() => ({ status: 200, bytes: snapshot }));
  await runFor(relayedLayer(upstream.auth, http), 2 * 3600);
  for (const request of http.requests) {
    const bearer = request.headers["authorization"] ?? "";
    assert.equal(
      `${request.url.protocol}//${request.url.host}`,
      bearer.replace("Bearer ", "").split("#")[0],
    );
    assert.equal(request.headers["x-relay-secret"], "relay-secret");
  }
});

test("a relay that is refused hands the next token to the other one within seconds", async () => {
  const asked: { base: string; at: number }[] = [];
  const auth: AuthClientShape = {
    guest: (via) =>
      Effect.flatMap(Clock.currentTimeMillis, (now) => {
        const base = Option.match(via ?? Option.none(), {
          onNone: () => "direct",
          onSome: (relay) => relay.base,
        });
        asked.push({ base, at: now });
        return base === RELAYS[0]
          ? Effect.fail(
              new AuthHttpError({
                endpoint: "guest-token",
                message: "upstream /auth/guest-token answered HTTP 429",
                status: 429,
                retryAfterMs: 1_800_000,
              }),
            )
          : Effect.succeed({ token: `${base}#1`, expiresInSeconds: 899 });
      }),
  };
  const http = fakeHttpClient(() => ({ status: 200, bytes: snapshot }));
  await runFor(relayedLayer(auth, http), 60, 1);
  assert.deepEqual(
    asked.map((ask) => [ask.base, ask.at / 1000]),
    [
      [RELAYS[0], 0],
      [RELAYS[1], 10],
    ],
  );
});

test("a newer run takes the lease and the older one stops polling", async () => {
  const auth: AuthClientShape = {
    guest: () => Effect.succeed({ token: "shared", expiresInSeconds: 899 }),
  };
  const http = fakeHttpClient(() => ({ status: 200, bytes: snapshot }));
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const feed = yield* LiveFeed;
      const handlers = { onMessage: () => {}, onBatch: () => {} };
      const older = yield* feed
        .run(handlers)
        .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
      for (let second = 0; second < 12; second++) {
        yield* settle;
        yield* TestClock.adjust("1 second");
      }
      const newer = yield* feed
        .run(handlers)
        .pipe(Effect.forkChild({ startImmediately: true }));
      const before = http.requests.length;
      for (let second = 0; second < 30; second++) {
        yield* settle;
        yield* TestClock.adjust("1 second");
      }
      const exit = yield* Fiber.join(older);
      yield* Fiber.interrupt(newer);
      return { exit, polledAfter: http.requests.length - before };
    }).pipe(Effect.provide(feedLayer(auth, http, new Map(), 0))),
  );
  assert.equal(outcome.exit._tag, "Failure");
  assert.match(String(outcome.exit.cause), /superseded/);
  assert.ok(outcome.polledAfter >= 5 && outcome.polledAfter <= 7);
});

const feedService = Effect.gen(function* () {
  return yield* LiveFeed;
});

test("a run in an older build stops once a newer build takes the lease, and can't take it back", async () => {
  const auth: AuthClientShape = {
    guest: () => Effect.succeed({ token: "t", expiresInSeconds: 899 }),
  };
  const objects = memoryObjectStore();
  const olderHttp = fakeHttpClient(() => ({ status: 200, bytes: snapshot }));
  const newerHttp = fakeHttpClient(() => ({ status: 200, bytes: snapshot }));
  const handlers = { onMessage: () => {}, onBatch: () => {} };
  const older = feedLayer(auth, olderHttp, new Map(), 0, objects);
  const newer = feedLayer(auth, newerHttp, new Map(), 60_000, objects);
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const olderFeed = yield* Effect.provide(feedService, older);
      const first = yield* olderFeed
        .run(handlers)
        .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
      for (let second = 0; second < 12; second++) {
        yield* settle;
        yield* TestClock.adjust("1 second");
      }
      const newerFeed = yield* Effect.provide(feedService, newer);
      const live = yield* newerFeed
        .run(handlers)
        .pipe(Effect.forkChild({ startImmediately: true }));
      for (let second = 0; second < 12; second++) {
        yield* settle;
        yield* TestClock.adjust("1 second");
      }
      const stopped = yield* Fiber.join(first);
      const polledBefore = olderHttp.requests.length;
      const retried = yield* olderFeed.run(handlers).pipe(Effect.exit);
      yield* Fiber.interrupt(live);
      return {
        stopped,
        retried,
        olderPolledOnRetry: olderHttp.requests.length - polledBefore,
        newerPolled: newerHttp.requests.length,
      };
    }).pipe(Effect.provide(testClockAt(0))),
  );
  assert.match(String(outcome.stopped), /superseded/);
  assert.match(String(outcome.retried), /superseded/);
  assert.equal(outcome.olderPolledOnRetry, 0);
  assert.ok(outcome.newerPolled >= 2);
});
