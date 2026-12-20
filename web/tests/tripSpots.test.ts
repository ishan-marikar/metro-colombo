import { expect, test } from "vitest";
import {
  clearTripSpots,
  loadTripSpots,
  storeTripSpots,
} from "../src/lib/tripSpots";

const memory = () => {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
  };
};
const work = {
  kind: "pin",
  name: "Work",
  latitude: 6.91,
  longitude: 79.86,
} as const;
const trip = { from: "a", to: "b" };

test("a reload gets back the places of the same trip only", () => {
  const store = memory();
  storeTripSpots(trip, { from: null, to: work }, store);
  expect(loadTripSpots(trip, store)).toEqual({ from: null, to: work });
  expect(loadTripSpots({ from: "a", to: "c" }, store)).toBeNull();
  expect(loadTripSpots(null, store)).toBeNull();
  clearTripSpots(store);
  expect(store.data.size).toBe(0);
});

test("a trip between stops keeps nothing, and damaged or blocked storage is harmless", () => {
  const store = memory();
  storeTripSpots(trip, { from: null, to: work }, store);
  storeTripSpots(trip, { from: null, to: null }, store);
  expect(store.data.size).toBe(0);
  storeTripSpots(trip, { from: null, to: work }, store);
  const [key] = [...store.data.keys()];
  for (const value of ["{", "null", '{"trip":"a|b","to":{"kind":"pin"}}']) {
    store.data.set(key, value);
    expect(loadTripSpots(trip, store)).toBeNull();
  }
  const blocked = () => {
    throw new Error("blocked");
  };
  const locked = { getItem: blocked, setItem: blocked, removeItem: blocked };
  storeTripSpots(trip, { from: null, to: work }, locked);
  expect(loadTripSpots(trip, locked)).toBeNull();
  clearTripSpots(locked);
});
