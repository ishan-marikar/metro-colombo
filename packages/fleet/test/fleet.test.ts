import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { memoryObjectStore, memoryStateStore } from "@metro/core/testing";
import { reconnectDelay } from "@metro/fleet";
import { fleetSuite } from "./suites/fleet.suite.ts";

test("the feed backoff doubles from 2 seconds and stops at a minute", () => {
  assert.deepEqual(
    [0, 1, 2, 5, 6, 20].map(reconnectDelay),
    [1_000, 2_000, 4_000, 32_000, 60_000, 60_000],
  );
});

fleetSuite(test, "memory", async (body) => {
  const state = new Map<string, string>();
  const wakes: number[] = [];
  await body({
    objects: memoryObjectStore(),
    openState: () => memoryStateStore(state),
    scheduler: {
      wakeAfter: (ms) => Effect.sync(() => void wakes.push(ms)),
      next: Effect.succeedNone,
    },
  });
});
