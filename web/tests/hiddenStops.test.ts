import { expect, test } from "vitest";
import {
  hideStop,
  isHiddenStop,
  pickStopOpenly,
  type HiddenStops,
} from "../src/lib/hiddenStops";
import { recentStop } from "../src/lib/recentTrips";
import type { CatalogStop } from "../src/types";

const stop = (id: string): CatalogStop => ({
  id,
  ids: [id, `${id}-other-side`],
  stop_code: id.toUpperCase(),
  stop_name_en: id,
  stop_name_si: "",
  stop_name_tm: "",
  latitude: 6.9,
  longitude: 79.9,
  routes: [],
});

test("naming a stop openly shows it again, on both sides of the road", () => {
  const hidden: HiddenStops = new Set();
  hideStop(hidden, stop("a"), "a-other-side");
  expect(isHiddenStop(hidden, stop("a"))).toBe(true);
  pickStopOpenly(hidden, stop("a"), []);
  expect(hidden.size).toBe(0);
});

test("a hidden recent stop stays hidden after a reload", () => {
  const recent = [
    { from: recentStop(stop("home"), true), to: recentStop(stop("b")) },
  ];
  const afterReload: HiddenStops = new Set();
  pickStopOpenly(afterReload, stop("home"), recent);
  pickStopOpenly(afterReload, stop("b"), recent);
  expect(isHiddenStop(afterReload, stop("home"))).toBe(true);
  expect(isHiddenStop(afterReload, stop("b"))).toBe(false);
});
