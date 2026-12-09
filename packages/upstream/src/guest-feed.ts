import { Clock, Config, Effect, Layer, Option, Semaphore } from "effect";
import { HttpClient } from "effect/http";
import { ObjectStore, StateStore } from "@metro/core";
import { AuthClient } from "./auth.js";
import {
  LankaMetroConfig,
  type Relay,
  relayBase,
  relayRequestHeaders,
} from "./config.js";
import { decodeFleetSnapshot, type FleetBus } from "./fleet-wire.js";
import { FeedError, type FeedHandlers, LiveFeed } from "./live-feed.js";
import { fetchPublicNetwork, publicRouteCodes } from "./public-network.js";

export const SNAPSHOT_EVERY_MS = 5_000;
export const SNAPSHOT_BACKOFF_MS = 60_000;
// The operator's own retry hint wins over the backoff, up to an hour.
export const RETRY_AFTER_CAP_MS = 3_600_000;
// Upstream allows each address three guest tokens in any hour.
export const MINTS_PER_HOUR = 3;
export const POOL_KEY = "guest-feed:pool";
export const LEASE_OBJECT = "control/guest-feed-lease.json";
const HOUR_MS = 3_600_000;
const TOKEN_MARGIN_MS = 60_000;
const SNAPSHOT_TIMEOUT = "15 seconds";

type Guest = { readonly value: string; readonly expiresAt: number };

type Egress = {
  readonly key: string;
  readonly relay: Option.Option<Relay>;
  guest: Guest | null;
  mints: number[];
  notBefore: number;
};

type Lease = { readonly generation: number; readonly run: string };

const parseLease = (body: Uint8Array): Option.Option<Lease> => {
  try {
    const value = JSON.parse(new TextDecoder().decode(body)) as Lease;
    return typeof value?.generation === "number" &&
      typeof value.run === "string"
      ? Option.some(value)
      : Option.none();
  } catch {
    return Option.none();
  }
};

type StoredEgress = Pick<Egress, "guest" | "mints" | "notBefore">;

const isStoredEgress = (value: unknown): value is StoredEgress => {
  if (typeof value !== "object" || value === null) return false;
  const { guest, mints, notBefore } = value as StoredEgress;
  return (
    Array.isArray(mints) &&
    mints.every((at) => typeof at === "number") &&
    typeof notBefore === "number" &&
    (guest === null ||
      (typeof guest === "object" &&
        typeof guest.value === "string" &&
        typeof guest.expiresAt === "number"))
  );
};

export const GuestFleetFeed = Layer.effect(
  LiveFeed,
  Effect.gen(function* () {
    const { eimskyBase, relay, relays } = yield* LankaMetroConfig;
    const auth = yield* AuthClient;
    const http = yield* HttpClient.HttpClient;
    const state = yield* StateStore;
    const objects = yield* ObjectStore;
    const generation = yield* Clock.currentTimeMillis;
    const reference = `${relayBase(eimskyBase, relay)}/fare-service/api/v1`;

    // Each address has its own hourly guest-token budget, so tokens, recent mints and rate limits are kept per address and outlive a restart.
    const pool: Egress[] = (
      relays.length ? relays.map(Option.some) : [Option.none<Relay>()]
    ).map((via) => ({
      key: relayBase(eimskyBase, via),
      relay: via,
      guest: null,
      mints: [],
      notBefore: 0,
    }));
    const instance = yield* Config.option(Config.String("FLEET_OBJECT_ID"));
    const build = [
      ...Option.toArray(instance).map((id) => id.slice(0, 6)),
      crypto.randomUUID().slice(0, 8),
    ].join("-");
    let restored = false;
    let failures = 0;
    let notBefore = 0;
    const minting = yield* Semaphore.make(1);

    const save = Effect.suspend(() =>
      state.set(
        POOL_KEY,
        Object.fromEntries(
          pool.map(({ key, guest, mints, notBefore }) => [
            key,
            { guest, mints, notBefore },
          ]),
        ),
      ),
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning("guest feed state write failed", error.message),
      ),
    );

    const restore = Effect.gen(function* () {
      if (restored) return;
      restored = true;
      const stored = yield* state
        .get(POOL_KEY)
        .pipe(
          Effect.catch((error) =>
            Effect.as(
              Effect.logWarning("guest feed state read failed", error.message),
              Option.none<unknown>(),
            ),
          ),
        );
      if (Option.isNone(stored) || typeof stored.value !== "object") return;
      const saved = (stored.value ?? {}) as Record<string, unknown>;
      for (const egress of pool) {
        const entry = saved[egress.key];
        if (!isStoredEgress(entry)) continue;
        egress.guest = entry.guest;
        egress.mints = entry.mints;
        egress.notBefore = entry.notBefore;
      }
    });

    const recent = (egress: Egress, now: number) =>
      egress.mints.filter((at) => at > now - HOUR_MS);
    // When this address may next mint: after any rate limit, and once the oldest of a full hour's mints has aged out.
    const mintableAt = (egress: Egress, now: number) => {
      const mints = recent(egress, now);
      const budgetAt =
        mints.length < MINTS_PER_HOUR
          ? now
          : mints[mints.length - MINTS_PER_HOUR] + HOUR_MS;
      return Math.max(egress.notBefore, budgetAt);
    };
    const nextMintAt = (now: number) =>
      Math.min(...pool.map((egress) => mintableAt(egress, now)));

    const token = minting.withPermits(1)(
      Effect.gen(function* () {
        yield* restore;
        const now = yield* Clock.currentTimeMillis;
        const holding = pool.find(
          (egress) =>
            egress.guest && now <= egress.guest.expiresAt - TOKEN_MARGIN_MS,
        );
        if (holding?.guest)
          return { egress: holding, bearer: holding.guest.value };
        const ready = pool
          .filter((egress) => mintableAt(egress, now) <= now)
          .sort((a, b) => recent(a, now).length - recent(b, now).length)[0];
        if (!ready)
          return yield* new FeedError({
            message: "every guest-token address is at its hourly limit",
          });
        const minted = yield* auth.guest(ready.relay).pipe(
          Effect.tapError((error) =>
            Effect.gen(function* () {
              if (!error.retryAfterMs) return;
              ready.notBefore =
                now + Math.min(error.retryAfterMs, RETRY_AFTER_CAP_MS);
              yield* save;
            }),
          ),
        );
        for (const egress of pool) if (egress !== ready) egress.guest = null;
        ready.guest = {
          value: minted.token,
          expiresAt: now + minted.expiresInSeconds * 1000,
        };
        ready.mints = [...recent(ready, now), now];
        ready.notBefore = 0;
        yield* save;
        return { egress: ready, bearer: ready.guest.value };
      }),
    );

    // A relay logs and strips the fi tag, so its access log shows which build and run each poll came from.
    const attempt = (handlers: FeedHandlers, lease: string) =>
      Effect.gen(function* () {
        const healthy = yield* Effect.gen(function* () {
          const { egress, bearer } = yield* token;
          const tag = Option.isSome(egress.relay)
            ? `?fi=${build}.${lease.slice(0, 8)}`
            : "";
          const response = yield* http.get(
            `${egress.key}/ticketing-service/api/v1/fleet/snapshot${tag}`,
            {
              headers: {
                ...relayRequestHeaders(egress.relay),
                authorization: `Bearer ${bearer}`,
                accept: "application/x-protobuf",
              },
            },
          );
          if (response.status !== 200) {
            yield* Effect.ignore(response.arrayBuffer);
            if (response.status === 401 || response.status === 403) {
              egress.guest = null;
              yield* save;
            }
            yield* Effect.logWarning(
              "fleet snapshot answered HTTP",
              response.status,
            );
            return false;
          }
          const bytes = new Uint8Array(yield* response.arrayBuffer);
          const buses: ReadonlyArray<FleetBus> = decodeFleetSnapshot(bytes);
          handlers.onMessage();
          handlers.onBatch(buses);
          return true;
        }).pipe(
          Effect.timeout(SNAPSHOT_TIMEOUT),
          Effect.catch((error) =>
            Effect.as(
              Effect.logWarning("fleet snapshot failed", error.message),
              false,
            ),
          ),
        );
        failures = healthy ? 0 : failures + 1;
        const now = yield* Clock.currentTimeMillis;
        const backoff = Math.min(
          SNAPSHOT_BACKOFF_MS,
          SNAPSHOT_EVERY_MS * 2 ** Math.min(failures, 4),
        );
        const holding = pool.some(
          (egress) =>
            egress.guest && now <= egress.guest.expiresAt - TOKEN_MARGIN_MS,
        );
        const wait = healthy
          ? SNAPSHOT_EVERY_MS
          : holding
            ? backoff
            : Math.max(nextMintAt(now) - now, backoff);
        notBefore = now + wait;
      });

    const readLease = objects
      .get(LEASE_OBJECT)
      .pipe(Effect.map(Option.flatMap(({ body }) => parseLease(body))));

    // A replaced Durable Object keeps running and ticking against its own copy of storage, so the lease lives in the object store, which every instance sees alike, and the newest build holds it.
    const run = (handlers: FeedHandlers) =>
      Effect.gen(function* () {
        const lease = crypto.randomUUID();
        const superseded = new FeedError({
          message: "guest feed run superseded by a newer one",
        });
        const held = yield* readLease;
        if (Option.isSome(held) && held.value.generation > generation)
          return yield* Effect.fail(superseded);
        yield* objects.put(
          LEASE_OBJECT,
          new TextEncoder().encode(JSON.stringify({ generation, run: lease })),
          { contentType: "application/json", cacheControl: "no-store" },
        );
        return yield* Effect.forever(
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            if (now < notBefore) yield* Effect.sleep(notBefore - now);
            const holder = yield* readLease.pipe(
              Effect.catch((error) =>
                Effect.as(
                  Effect.logWarning(
                    "guest feed lease read failed",
                    error.message,
                  ),
                  Option.none<Lease>(),
                ),
              ),
            );
            if (Option.isSome(holder) && holder.value.run !== lease)
              return yield* Effect.fail(superseded);
            yield* attempt(handlers, lease);
          }),
        );
      }).pipe(
        Effect.catchTag("StoreError", (error) =>
          Effect.fail(
            new FeedError({
              message: `guest feed lease not taken: ${error.message}`,
            }),
          ),
        ),
      );

    return LiveFeed.of({
      run,
      routes: () =>
        fetchPublicNetwork(http, reference, relayRequestHeaders(relay)).pipe(
          Effect.map(publicRouteCodes),
          Effect.mapError((error) => new FeedError({ message: error.message })),
        ),
    });
  }),
);
