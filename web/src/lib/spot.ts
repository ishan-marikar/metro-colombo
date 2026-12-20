import { distanceMeters } from "../api";
import type { CatalogStop, Language, Stop } from "../types";
import { stopName } from "../types";
import { walkMinutesFor, type Door } from "./journeyTimes";
import { placeDoors, publicPlaceName, type PublicPlace } from "./placeSearch";
import { savedStop, type SavedPlace, type SavedTarget } from "./savedPlaces";
import { stopsOnFoot, type Line } from "./stopChoice";
import {
  APPROACH_METERS,
  walksAround,
  type Point,
  type WalkGraph,
} from "./walking";

/** Where a trip really starts or ends, beyond its bus stop. Kept on the device. */
export type Spot = Point & {
  name: string;
  /** The stop the rider chose for it, when that was up to them. */
  stopId?: string;
  /** Which way they were going; the other way uses the other side of the road. */
  stopFor?: "from" | "to";
} & ({ kind: "place"; placeId: string } | { kind: "pin" });

export interface StopOption {
  stop: Stop;
  /** Metres along mapped paths, or in a straight line when `verified` is false. */
  meters: number;
  verified: boolean;
  /** Where its buses go, to tell the two sides of a road apart. */
  towards: string[];
}

export interface SpotAccess {
  options: StopOption[];
  door: Door;
}

const NEARBY_OPTIONS = 3;
const NEARBY_METERS = 2000;

export function spotAccess(
  spot: Spot,
  end: "from" | "to",
  platforms: readonly Stop[],
  lines: readonly Line[],
  graph: WalkGraph | null,
  place: PublicPlace | undefined,
): SpotAccess {
  const { points, approach } = place
    ? placeDoors(place)
    : { points: [spot], approach: APPROACH_METERS };
  const walk = graph
    ? walksAround(
        graph,
        points,
        end === "from" ? "leaving" : "arriving",
        undefined,
        approach,
      )
    : null;
  const door: Door = {
    name: spot.name,
    minutes: (stop) => {
      const meters = walk?.meters(stop) ?? null;
      return meters === null ? null : walkMinutesFor(meters);
    },
    path: (stop) => walk?.path(stop) ?? null,
  };
  const towards = (id: string) => [
    ...new Set(
      lines.flatMap((line) => {
        const at = line.stopIds.indexOf(id);
        return line.towards && at >= 0 && at < line.stopIds.length - 1
          ? line.towards
          : [];
      }),
    ),
  ];
  const onFoot = walk ? stopsOnFoot(platforms, walk.meters, lines, end) : [];
  if (onFoot.length)
    return {
      door,
      options: onFoot.map((option) => ({
        ...option,
        verified: true,
        towards: towards(option.stop.id),
      })),
    };
  const nearby = stopsOnFoot(
    platforms.filter((stop) => distanceMeters(spot, stop) <= NEARBY_METERS),
    () => 0,
    lines,
    end,
    Infinity,
  )
    .map(({ stop }) => ({
      stop,
      meters: distanceMeters(spot, stop),
      verified: false,
      towards: towards(stop.id),
    }))
    .sort((a, b) => a.meters - b.meters)
    .slice(0, NEARBY_OPTIONS);
  return { door, options: nearby };
}

/** The rider's own pick of stop, if it can serve this end. Null compares the nearest ones. */
export function pickedStop(
  access: SpotAccess | null,
  pick: string | null,
  spot: Spot | null,
  end: "from" | "to",
): string | null {
  const at = (id: string) =>
    access?.options.findIndex(({ stop }) => stop.id === id) ?? -1;
  if (pick !== null) return at(pick) >= 0 ? pick : null;
  return spot?.stopId && spot.stopFor === end && at(spot.stopId) > 0
    ? spot.stopId
    : null;
}

/** The catalogue entry for a stop id, standing at that exact platform. */
export function stopAt(
  stops: readonly CatalogStop[],
  id: string,
): CatalogStop | undefined {
  const entry = stops.find((stop) => stop.ids.includes(id));
  const platform = entry?.platforms?.find((stop) => stop.id === id);
  return entry && platform ? { ...entry, ...platform } : entry;
}

export function placeSpot(place: PublicPlace, language: Language): Spot {
  return {
    kind: "place",
    placeId: place.id,
    name: publicPlaceName(place, language),
    latitude: place.latitude,
    longitude: place.longitude,
  };
}

export function targetOf(
  spot: Spot | null,
  stop: Stop,
  stopFor?: "from" | "to",
): SavedTarget {
  if (!spot) return { kind: "stop", stop: savedStop(stop) };
  const { latitude, longitude } = spot;
  const at = {
    latitude,
    longitude,
    stop: savedStop(stop),
    ...(stopFor ? { stopFor } : {}),
  };
  return spot.kind === "pin"
    ? { kind: "pin", ...at }
    : { kind: "place", placeId: spot.placeId, name: spot.name, ...at };
}

export function spotOf(saved: SavedPlace, name: string): Spot | null {
  const { target } = saved;
  if (target.kind === "stop") return null;
  const { latitude, longitude } = target;
  const at = {
    name,
    latitude,
    longitude,
    stopId: target.stop.id,
    ...(target.stopFor ? { stopFor: target.stopFor } : {}),
  };
  return target.kind === "pin"
    ? { kind: "pin", ...at }
    : { kind: "place", placeId: target.placeId, ...at };
}

/** What to call a saved place without a label of its own; empty for an unnamed pin. */
export function savedName(
  saved: SavedPlace,
  stops: readonly CatalogStop[],
  language: Language,
): string {
  if (saved.label) return saved.label;
  const { target } = saved;
  if (target.kind === "place") return target.name;
  if (target.kind === "pin") return "";
  const entry = stopAt(stops, target.stop.id);
  return entry ? stopName(entry, language) : target.stop.name;
}
