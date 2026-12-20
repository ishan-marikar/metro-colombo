import { describe, expect, test } from "vitest";
import { stopPairs, stopsOnFoot, type Line } from "../src/lib/stopChoice";
import { decodeWalkGraph, walksAround } from "../src/lib/walking";
import type { Stop } from "../src/types";

// About 111 m per 0.001 degree. Points are [lat, lng] in 1e-5 degrees.
const graphOf = (
  points: [number, number][],
  edges: [number, number, number][],
) => {
  let last: [number, number] = [0, 0];
  const nodes = points.flatMap((point) => {
    const delta = [point[0] - last[0], point[1] - last[1]];
    last = point;
    return delta;
  });
  let from = 0;
  const flat = edges.flatMap(([a, b, way]) => {
    const row = [a - from, b - a, way];
    from = a;
    return row;
  });
  return decodeWalkGraph({ nodes, edges: flat });
};
const at = (lat: number, lng: number) => ({
  latitude: lat / 1e5,
  longitude: lng / 1e5,
});

describe("walking distance", () => {
  // Two banks of a canal 45 m apart, joined only by a bridge 222 m along.
  const canal = graphOf(
    [
      [0, 0],
      [0, 200],
      [40, 0],
      [40, 200],
    ],
    [
      [0, 1, 0],
      [1, 3, 0],
      [2, 3, 0],
    ],
  );
  test("goes round by the bridge, not straight across the water", () => {
    const walk = walksAround(canal, [at(0, 0)], "leaving").meters;
    expect(walk(at(40, 0))).toBeGreaterThan(480);
    expect(walk(at(0, 100))).toBe(111);
  });
  test("is unknown off the path, across a gap or beyond the limit", () => {
    const split = graphOf(
      [
        [0, 0],
        [0, 100],
        [40, 0],
        [40, 100],
      ],
      [
        [0, 1, 0],
        [2, 3, 0],
      ],
    );
    const walk = walksAround(split, [at(0, 0)], "leaving").meters;
    expect(walk(at(40, 0))).toBeNull();
    expect(walk(at(-200, 50))).toBeNull();
    expect(
      walksAround(canal, [at(0, 0)], "leaving", 100).meters(at(0, 190)),
    ).toBeNull();
    expect(
      walksAround(canal, [at(500, 500)], "leaving").meters(at(0, 0)),
    ).toBeNull();
  });
  test("keeps to a one-way path in both searches", () => {
    const gate = graphOf(
      [
        [0, 0],
        [0, 100],
      ],
      [[0, 1, 1]],
    );
    expect(walksAround(gate, [at(0, 0)], "leaving").meters(at(0, 90))).toBe(
      100,
    );
    expect(
      walksAround(gate, [at(0, 90)], "leaving").meters(at(0, 0)),
    ).toBeNull();
    expect(walksAround(gate, [at(0, 90)], "arriving").meters(at(0, 0))).toBe(
      100,
    );
  });
  test("draws the path it measured", () => {
    const path = walksAround(canal, [at(0, 0)], "leaving").path(at(40, 0));
    expect(path?.map((p) => Math.round(p.longitude * 1e5))).toEqual([
      0, 0, 200, 200, 0, 0, 0,
    ]);
  });
  test("uses whichever entrance is nearer", () => {
    const walk = walksAround(canal, [at(0, 0), at(40, 0)], "arriving").meters;
    expect(walk(at(40, 50))).toBe(56);
  });
});

const stop = (id: string): Stop => ({
  id,
  stop_code: id,
  stop_name_en: id,
  stop_name_si: "",
  stop_name_tm: "",
  ...at(0, 0),
});
const lines: Line[] = [
  { route: "R1", direction: "out", towards: "c", stopIds: ["a", "b", "c"] },
  { route: "R1", direction: "back", towards: "a", stopIds: ["c2", "b2", "a2"] },
];

describe("choosing stops", () => {
  const meters: Record<string, number | null> = {
    a: 300,
    b: 700,
    c: 10,
    b2: 900,
    a2: 5,
    c2: null,
  };
  test("only stops with a verified walk and a useful bus are offered", () => {
    const all = Object.keys(meters).map(stop);
    const from = all.flatMap((item) =>
      stopsOnFoot([item], () => meters[item.id], lines, "from").map(
        (found) => found.stop.id,
      ),
    );
    expect(from).toEqual(["a", "b"]);
    expect(stopsOnFoot([stop("a")], () => 5, lines, "to")).toEqual([]);
  });
  test("pairs keep to the side of the road that goes the right way", () => {
    const near = (id: string, distance: number) => ({ id, meters: distance });
    expect(
      stopPairs(
        [near("a2", 5), near("a", 60)],
        [near("c2", 5), near("c", 80)],
        lines,
      ),
    ).toEqual([{ from: "a", to: "c" }]);
    expect(stopPairs([near("a", 1)], [near("b2", 1)], lines)).toEqual([
      { from: "a", to: "b2" },
    ]);
  });
});
