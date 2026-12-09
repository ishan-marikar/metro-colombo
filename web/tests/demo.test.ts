import assert from "node:assert/strict";
import { test } from "vitest";
import {
  acceptDemo,
  DEMO_REPLAY_DATE,
  demoAccepted,
  demoReplayDay,
  isDemoHost,
} from "../src/lib/demo";

test("only the demo host counts as the demo", () => {
  assert.equal(isDemoHost("demo.metro.manasa.ai"), true);
  assert.equal(isDemoHost("metro.manasa.ai"), false);
  assert.equal(isDemoHost("localhost"), false);
});

test("the replay day is the same calendar day in Colombo", () => {
  const colombo = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Colombo",
  }).format(demoReplayDay());
  assert.equal(colombo, DEMO_REPLAY_DATE);
});

test("accepting the demo is remembered for the session", () => {
  const items = new Map<string, string>();
  const storage = {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
  };
  assert.equal(demoAccepted(storage), false);
  acceptDemo(storage);
  assert.equal(demoAccepted(storage), true);
});

test("blocked storage means the notice shows again", () => {
  const blocked = {
    getItem: () => {
      throw new Error("blocked");
    },
    setItem: () => {
      throw new Error("blocked");
    },
  };
  acceptDemo(blocked);
  assert.equal(demoAccepted(blocked), false);
  assert.equal(demoAccepted(undefined), false);
});
