import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigProvider, Effect, Fiber, Layer } from "effect";
import { HttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import {
  fakeHttpClient,
  type FakeReply,
  type FakeRequest,
  testClockAt,
} from "@metro/core/testing";
import { AuthClient, type AuthClientShape } from "@metro/upstream";

const BASE = "https://metrobusapiprod.eimsky.com/user-service/api/v1/auth";
const GUEST = {
  status: 200,
  json: { data: { guest_token: "g1", expires_in: 899 } },
};

const setup = (
  reply: (request: FakeRequest) => FakeReply,
  env: Record<string, string> = {},
) => {
  const http = fakeHttpClient(reply);
  const layer = AuthClient.layer.pipe(
    Layer.provide(Layer.succeed(HttpClient.HttpClient, http.client)),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))),
  );
  const run = <A, E>(use: (auth: AuthClientShape) => Effect.Effect<A, E>) =>
    Effect.runPromise(
      Effect.gen(function* () {
        return yield* use(yield* AuthClient);
      }).pipe(Effect.provide(layer)),
    );
  return { requests: http.requests, run };
};

test("a guest token is minted without a session", async () => {
  const { requests, run } = setup(() => GUEST);
  assert.deepEqual(await run((auth) => auth.guest()), {
    token: "g1",
    expiresInSeconds: 899,
  });
  assert.equal(requests[0].method, "POST");
  assert.equal(requests[0].url.toString(), `${BASE}/guest-token`);
  assert.deepEqual(JSON.parse(requests[0].text), {});
  assert.equal(requests[0].headers["authorization"], undefined);
});

test("with a relay configured, the guest call goes through it with the shared secret", async () => {
  const { requests, run } = setup(() => GUEST, {
    METRO_RELAY_URL: "https://relay.test/",
    METRO_RELAY_SECRET: "s3cret",
  });
  await run((auth) => auth.guest());
  assert.equal(
    requests[0].url.toString(),
    "https://relay.test/user-service/api/v1/auth/guest-token",
  );
  assert.equal(requests[0].headers["x-relay-secret"], "s3cret");
});

test("a refused guest token keeps its status, and an unreadable one has none", async () => {
  const limited = await setup(() => ({
    status: 429,
    json: {
      error: {
        code: "GUEST_TOKEN_RATE_LIMITED",
        details: { reason: "device_hourly_limit", retry_after_seconds: 1225 },
      },
    },
  })).run((auth) => Effect.flip(auth.guest()));
  assert.equal(limited._tag, "AuthHttpError");
  assert.equal(limited.status, 429);
  assert.equal(limited.retryAfterMs, 1_225_000);
  assert.match(limited.message, /HTTP 429/);
  const unreadable = await setup(() => ({
    status: 200,
    json: { data: {} },
  })).run((auth) => Effect.flip(auth.guest()));
  assert.equal(unreadable.status, undefined);
  assert.match(unreadable.message, /unreadable/);
});

test("a guest request that never answers fails after 15 seconds", async () => {
  const http = fakeHttpClient(() => GUEST);
  const hanging = http.client.pipe(
    HttpClient.transform((response) => Effect.andThen(response, Effect.never)),
  );
  const layer = AuthClient.layer.pipe(
    Layer.provide(Layer.succeed(HttpClient.HttpClient, hanging)),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({}))),
    Layer.provideMerge(testClockAt(0)),
  );
  const { early, late } = await Effect.runPromise(
    Effect.gen(function* () {
      const auth = yield* AuthClient;
      const fiber = yield* Effect.forkChild(Effect.flip(auth.guest()));
      yield* TestClock.adjust("14999 millis");
      const early = fiber.pollUnsafe();
      yield* TestClock.adjust("1 millis");
      return { early, late: yield* Fiber.join(fiber) };
    }).pipe(Effect.provide(layer)),
  );
  assert.equal(early, undefined);
  assert.equal(late.status, undefined);
  assert.match(late.message, /timed out/);
});
