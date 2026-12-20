import type { CatalogStop } from "../types";
import { findStop, type RecentTrip } from "./recentTrips";

/**
 * Stops that give away where the rider is or goes: the nearest to a place, a
 * pin or their location, or one that came from the address, where that isn't known.
 */
export type HiddenStops = Set<string>;

export function hideStop(hidden: HiddenStops, stop: CatalogStop, id = stop.id) {
  for (const item of [id, ...stop.ids]) hidden.add(item);
}

/** The rider named this stop themselves, unless a hidden recent trip already had it. */
export function pickStopOpenly(
  hidden: HiddenStops,
  stop: CatalogStop,
  recentTrips: readonly RecentTrip[],
) {
  const wasHidden = recentTrips.some((trip) =>
    [trip.from, trip.to].some(
      (recent) => recent.hidden && findStop([stop], recent),
    ),
  );
  if (wasHidden) hideStop(hidden, stop);
  else for (const id of stop.ids) hidden.delete(id);
}

export function isHiddenStop(hidden: HiddenStops, stop: CatalogStop) {
  return stop.ids.some((id) => hidden.has(id));
}
