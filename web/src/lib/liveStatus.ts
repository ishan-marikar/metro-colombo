import type { LiveBus, Stop } from "../types";

// Fixes up to about 50 s old are normal for this fleet, so only well past that is the GPS frozen.
export const STALE_GPS_S = 90;
const MS_TO_KMH = 3.6;

export interface LiveProgress {
  next: Stop;
  position: number;
  total: number;
}

export function liveProgress(
  bus: LiveBus,
  stops: readonly Stop[] | undefined,
): LiveProgress | null {
  if (!bus.stop_id || !stops?.length) return null;
  const index = stops.findIndex((stop) => stop.id === bus.stop_id);
  if (index < 0) return null;
  return { next: stops[index], position: index + 1, total: stops.length };
}

export function speedKmh(bus: LiveBus): number | undefined {
  return bus.speed && bus.speed > 0
    ? Math.round(bus.speed * MS_TO_KMH)
    : undefined;
}

export function gpsStale(bus: LiveBus): boolean {
  return bus.gps_age_s !== undefined && bus.gps_age_s > STALE_GPS_S;
}
