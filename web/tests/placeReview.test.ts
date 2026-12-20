import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import {
  decodePlaces,
  matchRank,
  placeDoors,
  searchPlaces,
} from "../src/lib/placeSearch";
import { stopsOnFoot, type Line } from "../src/lib/stopChoice";
import { decodeWalkGraph, walksAround } from "../src/lib/walking";
import type { Stop } from "../src/types";

const read = (path: string) =>
  JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const served = "../public/osm/";
const manifest = read(`${served}manifest.json`);
const search = read(served + manifest.files.search.path);
const places = decodePlaces(search);
const graph = decodeWalkGraph(read(served + manifest.files.walk.path));
const snapshot = read("./fixtures/metro-stops.json");
const review: { query: string; place: string; nearest: string[] }[] = read(
  "./fixtures/place-review.json",
);
const stops: Stop[] = snapshot.stops.map(
  ([code, name, latitude, longitude]: [string, string, number, number]) => ({
    id: code,
    stop_code: code,
    stop_name_en: name,
    stop_name_si: "",
    stop_name_tm: "",
    latitude,
    longitude,
  }),
);
const lines: Line[] = snapshot.lines.map(
  ([route, direction, stopIds]: [string, string, string[]]) => ({
    route,
    direction,
    towards: "",
    stopIds,
  }),
);

const nearestTo = (id: string) => {
  const { points, approach } = placeDoors(places.find((p) => p.id === id)!);
  const walk = walksAround(graph, points, "arriving", 800, approach);
  return stopsOnFoot(stops, walk.meters, lines, "to");
};

test.each(review)("$query finds its place and stops", (item) => {
  expect(searchPlaces(places, item.query, 4).map((p) => p.id)).toContain(
    item.place,
  );
  const codes = nearestTo(item.place).map(({ stop }) => stop.stop_code);
  if (item.nearest.length) expect(item.nearest).toContain(codes[0]);
  else expect(codes).toEqual([]);
});

test("the files name their source and keep stable ids", () => {
  expect(search.attribution).toBe("© OpenStreetMap contributors");
  expect(search.licence).toBe("ODbL-1.0");
  expect(new Set(places.map((p) => p.id)).size).toBe(places.length);
  expect(places.every((p) => /^[nwr]\d+$/.test(p.id))).toBe(true);
});

test("exact names come before loose ones", () => {
  expect(matchRank("Maradana", ["Maradana"])).toBe(0);
  expect(matchRank("mara", ["Maradana"])).toBe(1);
  expect(matchRank("Tunmulla", ["Thunmulla"])).toBe(4);
  expect(matchRank("Kotawa", ["Kottawa"])).toBe(4);
  expect(matchRank("Boralla", ["Borella"])).toBe(5);
  expect(matchRank("Galle", ["Kandy"])).toBeNull();
});
