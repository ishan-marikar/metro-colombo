import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigProvider, Effect, Layer } from "effect";
import { HttpRouter } from "effect/http";
import {
  bearerMatches,
  FleetClient,
  FleetRoutes,
  type FleetStatus,
} from "@metro/fleet";

const STATUS: FleetStatus = {
  feed: "connected",
  age_ms: 1200,
  lastArchiveWriteAt: null,
  pendingRows: 3,
  droppedRows: 0,
};

const handlerWith = (env: Record<string, string>) => {
  const client = FleetClient.of({
    status: Effect.succeed(STATUS),
    live: Effect.die("not used by this test"),
    eta: () => Effect.die("not used by this test"),
    restart: Effect.succeed(true),
  });
  const { handler } = HttpRouter.toWebHandler(
    FleetRoutes.pipe(
      Layer.provide(Layer.succeed(FleetClient, client)),
      Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))),
    ),
  );
  const status = (authorization?: string) =>
    handler(
      new Request("http://metro.test/fleet/status", {
        headers: authorization ? { authorization } : {},
      }),
    );
  const restart = (authorization?: string) =>
    handler(
      new Request("http://metro.test/fleet/restart", {
        method: "POST",
        headers: authorization ? { authorization } : {},
      }),
    );
  const post = (path: string, authorization?: string) =>
    handler(
      new Request(`http://metro.test${path}`, {
        method: "POST",
        headers: authorization ? { authorization } : {},
      }),
    );
  return { status, restart, post };
};

const SECRET = { FLEET_SECRET: "s3cret" };

test("a wrong or missing secret looks like no endpoint at all", async () => {
  const { status, restart } = handlerWith(SECRET);
  assert.equal((await status("Bearer nope")).status, 404);
  assert.equal((await status()).status, 404);
  assert.equal((await restart("Bearer nope")).status, 404);
  assert.equal((await handlerWith({}).status("Bearer s3cret")).status, 404);
});

test("the old login endpoints are gone", async () => {
  const { post } = handlerWith(SECRET);
  assert.equal((await post("/fleet/otp", "Bearer s3cret")).status, 404);
  assert.equal((await post("/fleet/login", "Bearer s3cret")).status, 404);
});

test("the restart needs the secret", async () => {
  const { restart } = handlerWith(SECRET);
  assert.equal((await restart()).status, 404);
  const ok = await restart("Bearer s3cret");
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { ok: true });
});

test("the status needs the same secret", async () => {
  const { status } = handlerWith(SECRET);
  assert.equal((await status()).status, 404);
  const ok = await status("Bearer s3cret");
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), STATUS);
});

test("bearer comparison needs the exact header", async () => {
  assert.equal(
    await Effect.runPromise(bearerMatches("Bearer s3cret", "s3cret")),
    true,
  );
  assert.equal(
    await Effect.runPromise(bearerMatches("bearer s3cret", "s3cret")),
    false,
  );
  assert.equal(
    await Effect.runPromise(bearerMatches(undefined, "s3cret")),
    false,
  );
});

test("an empty or blank secret matches nothing, and a header of another length never matches", async () => {
  const matches = (header: string | undefined, secret: string) =>
    Effect.runPromise(bearerMatches(header, secret));
  assert.equal(await matches("Bearer ", ""), false);
  assert.equal(await matches("Bearer  ", " "), false);
  assert.equal(await matches("Bearer \t", "\t"), false);
  assert.equal(await matches("Bearer s3cret-and-more", "s3cret"), false);
  assert.equal(await matches("Bearer s3c", "s3cret"), false);
});
