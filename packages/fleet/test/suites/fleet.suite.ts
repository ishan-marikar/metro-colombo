import assert from "node:assert/strict";
import { ConfigProvider, Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import {
  Alerts,
  ObjectStore,
  type ObjectStoreShape,
  Scheduler,
  type SchedulerShape,
  StateStore,
  type StateStoreShape,
} from "@metro/core";
import {
  recordingAlerts,
  type Register,
  spyObjectStore,
  testClockAt,
} from "@metro/core/testing";
import {
  type FeedHandlers,
  FeedError,
  LiveFeed,
  type LiveFeedShape,
  type RouteCode,
} from "@metro/upstream";
import {
  type AlertBook,
  Fleet,
  type FleetShape,
  LIVE_ARCHIVE_KEY,
} from "@metro/fleet";
import { capturedLogs } from "./alerts.suite.ts";

export type FleetWiring = {
  readonly objects: ObjectStoreShape;
  readonly openState: () => StateStoreShape;
  readonly scheduler: SchedulerShape;
};
export type WithFleetWiring = (
  body: (wiring: FleetWiring) => Promise<void>,
) => Promise<void>;

const T0 = Date.parse("2099-10-12T08:00:00+05:30");
const SECOND = 1_000;
const bus = (id: string) => ({
  bus_id: id,
  lat: 6.9,
  lng: 79.86,
  route_id: "route-1",
  timestamp: T0,
});

type Session = {
  readonly handlers: FeedHandlers;
  readonly isOpen: () => boolean;
};

const scriptedFeed = () => {
  const sessions: Session[] = [];
  let refuse = false;
  const routes: ReadonlyArray<RouteCode> = [{ id: "route-1", code: "138" }];
  const feed: LiveFeedShape = {
    run: (handlers) =>
      Effect.callback<void, FeedError>((resume) => {
        if (refuse) {
          resume(Effect.fail(new FeedError({ message: "refused" })));
          return;
        }
        let open = true;
        sessions.push({ handlers, isOpen: () => open });
        return Effect.sync(() => void (open = false));
      }),
    routes: () => Effect.succeed(routes),
  };
  return {
    feed,
    sessions,
    setRefuse: (value: boolean) => void (refuse = value),
  };
};

const harness = (wiring: FleetWiring) => {
  const scripted = scriptedFeed();
  const objects = spyObjectStore(wiring.objects);
  const logs = capturedLogs();
  const layer = Fleet.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(LiveFeed, scripted.feed),
        Layer.succeed(ObjectStore, objects.store),
        Layer.succeed(StateStore, wiring.openState()),
        Layer.succeed(Scheduler, wiring.scheduler),
        Layer.succeed(Alerts, recordingAlerts().alerts),
      ),
    ),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({}))),
    Layer.provideMerge(testClockAt(T0)),
    Layer.provideMerge(logs.layer),
  );
  const runFleet = async <A>(
    use: (fleet: FleetShape) => Effect.Effect<A, never, AlertBook>,
  ) => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* use(yield* Fleet);
      }).pipe(Effect.provide(layer)),
    );
    assert.deepEqual(
      logs.lines.filter((line) => line.includes("fleet tick failed")),
      [],
    );
    return result;
  };
  return { ...scripted, objects, runFleet };
};

export function fleetSuite(
  test: Register,
  name: string,
  withWiring: WithFleetWiring,
) {
  test(`${name}: a tick opens the feed and a batch goes live with its route code`, () =>
    withWiring(async (wiring) => {
      const h = harness(wiring);
      const { status, live } = await h.runFleet((fleet) =>
        Effect.gen(function* () {
          yield* fleet.tick;
          assert.equal(h.sessions.length, 1);
          assert.equal((yield* fleet.status).feed, "connecting");
          h.sessions[0].handlers.onMessage();
          h.sessions[0].handlers.onBatch([bus("bus-a"), { nonsense: true }]);
          yield* fleet.tick;
          return { status: yield* fleet.status, live: yield* fleet.live };
        }),
      );
      assert.equal(status.feed, "connected");
      assert.equal(live.stale, false);
      assert.deepEqual(
        live.buses.map((entry) => [entry.id, entry.route_code]),
        [["bus-a", "138"]],
      );
      assert.equal(h.sessions.length, 1);
    }));

  test(`${name}: a refused feed reads down and is redialled only after its backoff`, () =>
    withWiring(async (wiring) => {
      const h = harness(wiring);
      h.setRefuse(true);
      await h.runFleet((fleet) =>
        Effect.gen(function* () {
          yield* fleet.tick;
          assert.equal((yield* fleet.status).feed, "down");
          h.setRefuse(false);
          yield* TestClock.adjust(SECOND);
          yield* fleet.tick;
          assert.equal(h.sessions.length, 0);
          yield* TestClock.adjust(SECOND);
          yield* fleet.tick;
          assert.equal(h.sessions.length, 1);
        }),
      );
    }));

  test(`${name}: a feed silent for 30 seconds is hung up and redialled`, () =>
    withWiring(async (wiring) => {
      const h = harness(wiring);
      await h.runFleet((fleet) =>
        Effect.gen(function* () {
          yield* fleet.tick;
          h.sessions[0].handlers.onMessage();
          yield* TestClock.adjust(31 * SECOND);
          yield* fleet.tick;
          assert.equal(h.sessions[0].isOpen(), false);
          assert.equal((yield* fleet.status).feed, "down");
          yield* TestClock.adjust(2 * SECOND);
          yield* fleet.tick;
          assert.equal(h.sessions.length, 2);
        }),
      );
    }));

  test(`${name}: a feed outliving the fleet's ticks is closed, as in a replaced instance`, () =>
    withWiring(async (wiring) => {
      const h = harness(wiring);
      await h.runFleet((fleet) =>
        Effect.gen(function* () {
          yield* fleet.tick;
          for (let second = 0; second < 50; second += 5) {
            h.sessions[0].handlers.onMessage();
            yield* TestClock.adjust(5 * SECOND);
          }
          assert.equal(h.sessions[0].isOpen(), true);
          for (let second = 0; second < 30; second += 5) {
            h.sessions[0].handlers.onMessage();
            yield* TestClock.adjust(5 * SECOND);
          }
          assert.equal(h.sessions[0].isOpen(), false);
        }),
      );
    }));

  test(`${name}: shutting down closes the feed and archives what it heard`, () =>
    withWiring(async (wiring) => {
      const h = harness(wiring);
      await h.runFleet((fleet) =>
        Effect.gen(function* () {
          yield* fleet.tick;
          h.sessions[0].handlers.onMessage();
          h.sessions[0].handlers.onBatch([bus("bus-a")]);
        }),
      );
      assert.equal(h.sessions[0].isOpen(), false);
      assert.ok(h.objects.puts.some((put) => put.key === LIVE_ARCHIVE_KEY));
    }));
}
