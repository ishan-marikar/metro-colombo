import { DurableObject } from "cloudflare:workers";
import { ConfigProvider, Effect, Layer, ManagedRuntime, Option } from "effect";
import { FetchHttpClient } from "effect/http";
import { ObjectStore, Scheduler, StateStore } from "@metro/core";
import {
  type EtaForecast,
  Fleet,
  type FleetShape,
  type FleetStatus,
  type LiveDocument,
  NtfyAlerts,
} from "@metro/fleet";
import {
  type PublishReport,
  ReferencePublisher,
  type ReferencePublisherShape,
} from "@metro/publisher";
import {
  LiveFeedFromConfig,
  ReferenceUpstreamFromConfig,
} from "@metro/upstream";
import type { CompactorRun } from "./compactor.js";
import { compactorHourDue } from "./compactor-schedule.js";
import type { Env } from "./env.js";
import { alarmScheduler, doStateStore, r2ObjectStore } from "./ports.js";

export const stringVars = (env: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );

export const fleetLayer = (env: Env, state: DurableObjectState) => {
  const ports = Layer.mergeAll(
    Layer.succeed(ObjectStore, r2ObjectStore(env.ARCHIVE)),
    Layer.succeed(StateStore, doStateStore(state.storage)),
    Layer.succeed(Scheduler, alarmScheduler(state.storage)),
  );
  const services = Layer.mergeAll(
    LiveFeedFromConfig,
    NtfyAlerts,
    ReferenceUpstreamFromConfig,
  ).pipe(Layer.provideMerge(ports), Layer.provideMerge(FetchHttpClient.layer));
  return ReferencePublisher.layer.pipe(
    Layer.provideMerge(Fleet.layer),
    Layer.provide(services),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnvRecord({
          ...stringVars(env),
          FLEET_OBJECT_ID: state.id.toString(),
        }),
      ),
    ),
  );
};

const makeRuntime = (env: Env, state: DurableObjectState) =>
  ManagedRuntime.make(fleetLayer(env, state));

export const FLEET_NAME = "fleet";

const PUBLISH_CHECK_MS = 5 * 60_000;
const COMPACTOR_HOUR = "compactor:hour";

export class FleetObject extends DurableObject<Env> {
  private readonly runtime: ReturnType<typeof makeRuntime>;
  private publishCheckedAt = 0;
  publishing: Promise<PublishReport | null> | undefined;
  compacting: Promise<CompactorRun> | undefined;

  constructor(state: DurableObjectState, env: Env) {
    super(state, env);
    this.runtime = makeRuntime(env, state);
    void state.blockConcurrencyWhile(() =>
      this.isFleet()
        ? this.use((fleet) => fleet.start)
        : state.storage.deleteAlarm(),
    );
  }

  // Objects under other names keep waking on their own alarms and would each run a feed, so only the one the Worker addresses runs.
  private isFleet() {
    return this.ctx.id.equals(this.env.FLEET.idFromName(FLEET_NAME));
  }

  private use<A>(
    run: (
      fleet: FleetShape,
      publisher: ReferencePublisherShape,
    ) => Effect.Effect<A>,
  ) {
    return this.runtime.runPromise(
      Effect.gen(function* () {
        return yield* run(yield* Fleet, yield* ReferencePublisher);
      }),
    );
  }

  async alarm() {
    if (!this.isFleet()) return this.ctx.storage.deleteAlarm();
    await this.use((fleet) => fleet.tick);
    const now = Date.now();
    if (now - this.publishCheckedAt >= PUBLISH_CHECK_MS) {
      this.publishCheckedAt = now;
      this.publishing = this.publishReferenceIfDue();
      this.ctx.waitUntil(this.publishing);
    }
    await this.startCompactorIfDue(now).catch(() =>
      console.log("compactor schedule failed"),
    );
  }

  async startCompactorIfDue(now: number): Promise<string | null> {
    const hour = compactorHourDue(
      now,
      (await this.ctx.storage.get<string>(COMPACTOR_HOUR)) ?? null,
    );
    if (hour === null) return null;
    await this.ctx.storage.put(COMPACTOR_HOUR, hour);
    this.compacting = this.env.COMPACTOR.get(
      this.env.COMPACTOR.idFromName("compactor"),
    )
      .run()
      .catch((): CompactorRun => {
        console.log("compactor run failed");
        return { started: false, reason: "failed" };
      });
    this.ctx.waitUntil(this.compacting);
    return hour;
  }

  async ensureRunning(): Promise<void> {
    await this.use((fleet) => fleet.start);
  }

  async status(): Promise<FleetStatus & { readonly object: string }> {
    const status = await this.use((fleet) => fleet.status);
    return { ...status, object: this.ctx.id.toString().slice(0, 6) };
  }

  async live(): Promise<LiveDocument> {
    return this.use((fleet) => fleet.live);
  }

  async eta(busId: string): Promise<EtaForecast | null> {
    return this.use((fleet) => fleet.eta(busId));
  }

  // A deploy doesn't replace a running instance, so this is how new code and settings take effect.
  // Aborting alone leaves the old feed polling and minting guest tokens from a detached instance, so it's stopped first.
  async restart(): Promise<boolean> {
    await this.runtime
      .dispose()
      .catch(() => console.log("fleet shutdown before restart failed"));
    setTimeout(() => this.ctx.abort("restart"), 0);
    return true;
  }

  async publishReferenceIfDue(): Promise<PublishReport | null> {
    return this.use((_fleet, publisher) =>
      Effect.map(publisher.runIfDue, Option.getOrNull),
    );
  }
}
