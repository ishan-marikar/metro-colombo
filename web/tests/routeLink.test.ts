import { expect, test } from "vitest";
import {
  decodeLine,
  decodeStopSlug,
  departuresFrom,
  liveCounts,
  otherNames,
  stopMatches,
  stopSlug,
} from "../src/lib/routeLink";

test("a route code is read from an address in capitals", () => {
  expect(decodeLine("cm01")).toBe("CM01");
  expect(decodeLine("SPR1")).toBe("SPR1");
});

test("anything that isn't a route code is dropped", () => {
  expect(decodeLine("")).toBeUndefined();
  expect(decodeLine("CM01/../x")).toBeUndefined();
  expect(decodeLine(1)).toBeUndefined();
  expect(decodeLine(undefined)).toBeUndefined();
});

test("a stop's address is its name in lower case with dashes, as the server builds it", () => {
  expect(stopSlug("Borella 02 (YMBA)")).toBe("borella-02-ymba");
  expect(stopSlug("D.S. Senanayaka College")).toBe("d-s-senanayaka-college");
  expect(stopSlug("BambalaPitiya")).toBe("bambalapitiya");
  expect(stopSlug("මාකුඹුර")).toBe("");
});

test("only a stop's address is read as one", () => {
  expect(decodeStopSlug("colombo-fort")).toBe("colombo-fort");
  expect(decodeStopSlug("Colombo Fort")).toBeUndefined();
  expect(decodeStopSlug("")).toBeUndefined();
  expect(decodeStopSlug(7)).toBeUndefined();
});

const borella = {
  stop_name_en: "Borella",
  stop_name_si: "බොරැල්ල",
  stop_name_tm: "பொரளை",
};

test("a stop's other names leave out the one shown and any repeats", () => {
  expect(otherNames(borella, "බොරැල්ල")).toEqual(["Borella", "பொரளை"]);
  expect(
    otherNames({ ...borella, stop_name_tm: "borella" }, "Borella"),
  ).toEqual(["බොරැල්ල"]);
  expect(otherNames({ ...borella, stop_name_si: "" }, "Borella")).toEqual([
    "பொரளை",
  ]);
});

test("a stop is found by any of its names, in any case", () => {
  expect(stopMatches(borella, "bor")).toBe(true);
  expect(stopMatches(borella, "  රැල් ")).toBe(true);
  expect(stopMatches(borella, "பொர")).toBe(true);
  expect(stopMatches(borella, "fort")).toBe(false);
  expect(stopMatches(borella, "")).toBe(true);
});

test("live buses are counted by route, by code or by the route's id", () => {
  const counts = liveCounts(
    [{ route_code: "CM01" }, { route_id: "r1" }, { route_id: "r9" }, {}],
    [
      { code: "CM01", id: "r1" },
      { code: "CM02", id: "r2" },
    ],
  );
  expect([...counts]).toEqual([["CM01", 2]]);
});

test("the buses from a stop say which way they go and where they stop next", () => {
  const lines = [
    { route: "CM01", towards: "Colombo", stopIds: ["a", "b", "c"] },
    { route: "CM01", towards: "Makumbura", stopIds: ["c2", "b2", "a2"] },
    { route: "CM02", towards: "Fort", stopIds: ["x", "b"] },
  ];
  expect(departuresFrom(new Set(["b", "b2"]), lines)).toEqual([
    { route: "CM01", towards: "Colombo", next: "c" },
    { route: "CM01", towards: "Makumbura", next: "a2" },
  ]);
});
