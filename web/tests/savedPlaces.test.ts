import { describe, expect, test } from "vitest";
import {
  addStar,
  deletePlace,
  EMPTY_SAVED,
  fillSlot,
  findSaved,
  loadSavedPlaces,
  movePlace,
  removeStar,
  renamePlace,
  resolveStop,
  SAVED_PLACES_KEY,
  shiftStar,
  slotsUsing,
  storeSavedPlaces,
  type SavedStop,
  type SavedTarget,
} from "../src/lib/savedPlaces";
import { clearRecentTrips } from "../src/lib/recentTrips";
import type { CatalogStop } from "../src/types";

const stop = (id: string, latitude = 6.9): SavedStop => ({
  id,
  code: id.toUpperCase(),
  name: id,
  latitude,
  longitude: 79.9,
});
const atStop = (id: string): SavedTarget => ({ kind: "stop", stop: stop(id) });
const pin: SavedTarget = {
  kind: "pin",
  latitude: 6.91,
  longitude: 79.91,
  stop: stop("a"),
};
const ids = () => {
  let next = 0;
  return () => `p${++next}`;
};
const memory = () => {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
  };
};

describe("saved places", () => {
  test("starring twice keeps one, and Home can share a starred place", () => {
    const id = ids();
    let saved = addStar(EMPTY_SAVED, pin, "Mum's", id);
    saved = addStar(saved, pin, "again", id);
    saved = fillSlot(saved, "home", pin, id);
    saved = fillSlot(saved, "work", pin, id);
    expect(saved.places).toHaveLength(1);
    expect(saved.starred).toEqual(["p1"]);
    expect(slotsUsing(saved, "p1")).toEqual(["home", "work"]);
    expect(findSaved(saved, pin)?.label).toBe("Mum's");
  });

  test("replacing Home leaves its star, and drops it when nothing else uses it", () => {
    const id = ids();
    let saved = fillSlot(addStar(EMPTY_SAVED, pin, "", id), "home", pin, id);
    saved = fillSlot(saved, "home", atStop("b"), id);
    expect(saved.starred).toEqual(["p1"]);
    saved = fillSlot(saved, "home", atStop("c"), id);
    expect(saved.places.map((place) => place.id)).toEqual(["p1", "p3"]);
  });

  test("unstarring keeps a shortcut, deleting clears it", () => {
    const saved = fillSlot(addStar(EMPTY_SAVED, pin, "", ids()), "home", pin);
    expect(removeStar(saved, "p1").home).toBe("p1");
    expect(deletePlace(saved, "p1")).toEqual(EMPTY_SAVED);
  });

  test("rename, move and reorder", () => {
    const id = ids();
    let saved = addStar(EMPTY_SAVED, atStop("a"), "", id);
    saved = addStar(saved, atStop("b"), "", id);
    saved = shiftStar(saved, "p2", -1);
    expect(saved.starred).toEqual(["p2", "p1"]);
    expect(shiftStar(saved, "p2", -1)).toBe(saved);
    saved = renamePlace(saved, "p1", `  ${"x".repeat(60)} `);
    expect(saved.places[0].label).toHaveLength(40);
    expect(movePlace(saved, "p1", pin).places[0].target).toEqual(pin);
  });
});

describe("keeping them on the device", () => {
  const full = fillSlot(addStar(EMPTY_SAVED, pin, "Mum's", ids()), "home", pin);
  test("round trip, separate from recent trips", () => {
    const store = memory();
    expect(storeSavedPlaces(full, store)).toBe(true);
    clearRecentTrips(store);
    expect(loadSavedPlaces(store)).toEqual(full);
    storeSavedPlaces(EMPTY_SAVED, store);
    expect(store.data.size).toBe(0);
  });
  test("blocked or full storage says so instead of throwing", () => {
    const blocked = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("full");
      },
      removeItem: () => {},
    };
    expect(storeSavedPlaces(full, blocked)).toBe(false);
    expect(storeSavedPlaces(full, null)).toBe(false);
    expect(loadSavedPlaces(blocked)).toEqual(EMPTY_SAVED);
  });
  test.each([
    "not json",
    "null",
    '{"version":2,"places":[]}',
    '{"version":1,"places":[{"id":"x"}],"home":"x","starred":["x",3]}',
  ])("old or broken data is ignored: %s", (value) => {
    const store = memory();
    store.setItem(SAVED_PLACES_KEY, value);
    expect(loadSavedPlaces(store)).toEqual(EMPTY_SAVED);
  });
});

test("a retired or moved stop needs another look; a platform keeps its side of the road", () => {
  const platform = (id: string, latitude: number) => ({
    id,
    stop_code: id.toUpperCase(),
    stop_name_en: "Kottawa",
    stop_name_si: "",
    stop_name_tm: "",
    latitude,
    longitude: 79.9,
  });
  const entry: CatalogStop = {
    ...platform("a", 6.9),
    ids: ["a", "b"],
    routes: [],
    platforms: [platform("a", 6.9), platform("b", 6.905)],
  };
  const found = resolveStop(stop("b", 6.905), [entry]);
  expect(found.status === "ready" && found.stop.id).toBe("b");
  expect(resolveStop(stop("a", 6.91), [entry]).status).toBe("review");
  expect(resolveStop(stop("gone"), [entry]).status).toBe("review");
});
