import type { Stop } from "../types";
import { MAX_WALK_METERS, type Point } from "./walking";

/** One direction of a route, with its stops in riding order. */
export interface Line {
  route: string;
  direction: string;
  /** English name of where it ends. */
  towards: string;
  stopIds: string[];
}

export interface StopWalk {
  stop: Stop;
  meters: number;
}

export const STOPS_PER_END = 3;
export const MAX_STOP_PAIRS = 4;

/** The nearest stops on foot that a bus leaves from, or arrives at. */
export function stopsOnFoot(
  stops: readonly Stop[],
  walk: (target: Point) => number | null,
  lines: readonly Line[],
  end: "from" | "to",
  limit = STOPS_PER_END,
): StopWalk[] {
  const useful = (id: string) =>
    lines.some(({ stopIds }) => {
      const at = stopIds.indexOf(id);
      if (at < 0) return false;
      return end === "from" ? at < stopIds.length - 1 : at > 0;
    });
  return stops
    .filter((stop) => useful(stop.id))
    .flatMap((stop) => {
      const meters = walk(stop);
      return meters === null || meters > MAX_WALK_METERS
        ? []
        : [{ stop, meters }];
    })
    .sort((a, b) => a.meters - b.meters)
    .slice(0, limit);
}

export interface StopPair {
  from: string;
  to: string;
}

/**
 * Pairs worth searching: ones a single bus links in the right order, nearest first.
 * Without any, the planner looks for a change from the nearest pair.
 */
export function stopPairs(
  from: readonly { id: string; meters: number }[],
  to: readonly { id: string; meters: number }[],
  lines: readonly Line[],
): StopPair[] {
  const pairs = from
    .flatMap((start) =>
      to.map((end) => ({
        from: start.id,
        to: end.id,
        meters: start.meters + end.meters,
        direct: lines.some(({ stopIds }) => {
          const board = stopIds.indexOf(start.id);
          return board >= 0 && stopIds.indexOf(end.id, board + 1) > board;
        }),
      })),
    )
    .filter((pair) => pair.from !== pair.to)
    .sort((a, b) => a.meters - b.meters);
  const direct = pairs.filter((pair) => pair.direct);
  return (direct.length ? direct : pairs.slice(0, 2))
    .slice(0, MAX_STOP_PAIRS)
    .map(({ from: start, to: end }) => ({ from: start, to: end }));
}
