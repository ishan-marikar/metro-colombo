import { Context, Effect, Layer, Option, Redacted } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { FleetConfig } from "./config.js";
import type { EtaForecast } from "./eta/index.js";
import type { FleetStatus } from "./fleet.js";
import type { LiveDocument } from "./snapshot.js";

export type FleetClientShape = {
  readonly status: Effect.Effect<FleetStatus>;
  readonly live: Effect.Effect<LiveDocument>;
  readonly eta: (busId: string) => Effect.Effect<EtaForecast | null>;
  readonly restart: Effect.Effect<boolean>;
};

export class FleetClient extends Context.Service<
  FleetClient,
  FleetClientShape
>()("metro/FleetClient") {}

const digest = async (text: string) =>
  new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
  );

export const bearerMatches = (header: string | undefined, secret: string) =>
  Effect.promise(async () => {
    if (header === undefined || secret.trim() === "") return false;
    const [given, expected] = await Promise.all([
      digest(header),
      digest(`Bearer ${secret}`),
    ]);
    let difference = 0;
    for (let index = 0; index < expected.length; index++)
      difference |= given[index] ^ expected[index];
    return difference === 0;
  });

const reply = (status: number, body: unknown) =>
  HttpServerResponse.jsonUnsafe(body, {
    status,
    headers: { "cache-control": "no-store" },
  });

// Anyone without the secret sees no endpoint at all.
export const FleetRoutes = Layer.unwrap(
  Effect.gen(function* () {
    const { fleetSecret } = yield* FleetConfig;
    const client = yield* FleetClient;

    const authorised = Effect.gen(function* () {
      if (Option.isNone(fleetSecret)) return false;
      const request = yield* HttpServerRequest.HttpServerRequest;
      return yield* bearerMatches(
        request.headers["authorization"],
        Redacted.value(fleetSecret.value),
      );
    });

    const restart = Effect.gen(function* () {
      if (!(yield* authorised)) return reply(404, { error: "not found" });
      return (yield* client.restart)
        ? reply(200, { ok: true })
        : reply(503, { error: "restart not supported" });
    }).pipe(Effect.withSpan("fleet.restart"));

    const status = Effect.gen(function* () {
      if (!(yield* authorised)) return reply(404, { error: "not found" });
      return reply(200, yield* client.status);
    });

    return Layer.mergeAll(
      HttpRouter.add("POST", "/fleet/restart", restart),
      HttpRouter.add("GET", "/fleet/status", status),
    );
  }),
);
