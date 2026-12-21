import { distanceMeters } from "../api";
import type { BusEta, LiveBus, Stop } from "../types";

const time = (value: string | null | undefined) =>
  value ? Date.parse(value) : NaN;

// The moment on the trip's timetable that matches where the bus is now.
function timetableMoment(
  bus: Pick<LiveBus, "lat" | "lng">,
  stops: readonly Stop[],
  times: readonly number[],
  position: number,
): number {
  if (position <= 0) return times[0];
  if (Number.isInteger(position)) return times[position];
  const before = Math.floor(position);
  const here = { latitude: bus.lat, longitude: bus.lng };
  const behind = distanceMeters(here, stops[before]);
  const ahead = distanceMeters(here, stops[before + 1]);
  const share = behind + ahead > 0 ? behind / (behind + ahead) : 0;
  return times[before] + share * (times[before + 1] - times[before]);
}

// The timetable for this trip, shifted by how far ahead or behind the bus is running right now.
export function predictedArrivals({
  bus,
  stops,
  position,
  tripTimes,
  now,
}: {
  bus: Pick<LiveBus, "lat" | "lng">;
  stops: readonly Stop[];
  position: number | null;
  tripTimes: readonly (string | null)[] | undefined;
  now: number;
}): (number | null)[] | null {
  if (position === null || !tripTimes || tripTimes.length !== stops.length)
    return null;
  const times = tripTimes.map(time);
  const moment = timetableMoment(bus, stops, times, position);
  if (!Number.isFinite(moment)) return null;
  // A bus at its first stop waits for its departure time, so it can be late but not early.
  const delay = position <= 0 ? Math.max(0, now - moment) : now - moment;
  return times.map((scheduled, index) =>
    index > position && Number.isFinite(scheduled) ? scheduled + delay : null,
  );
}

// A bus this far off a trip's timetable is most likely on another of its trips.
const TRIP_WINDOW_MS = 45 * 60_000;

/** The times of the trip whose timetable best matches where the bus is now. */
export function currentTrip(
  trips: readonly { times: readonly (string | null)[] }[],
  bus: Pick<LiveBus, "lat" | "lng">,
  stops: readonly Stop[],
  position: number,
  now: number,
): readonly (string | null)[] | undefined {
  return trips
    .filter(({ times }) => times.length === stops.length)
    .map(({ times }) => ({
      times,
      off: Math.abs(
        now - timetableMoment(bus, stops, times.map(time), position),
      ),
    }))
    .filter(({ off }) => off <= TRIP_WINDOW_MS)
    .sort((a, b) => a.off - b.off)[0]?.times;
}

export function arrivalMinutes(
  arrival: number | null | undefined,
  now: number,
): number | null {
  if (arrival === null || arrival === undefined) return null;
  const minutes = Math.round((arrival - now) / 60_000);
  return minutes >= 1 ? minutes : null;
}

/** The model's expected times where it has them, then the shifted timetable carried on from the model's last stop. */
export function withModelArrivals(
  stops: readonly Stop[],
  eta: Pick<BusEta, "direction_id" | "stops"> | null | undefined,
  directionId: string | undefined,
  fallback: readonly (number | null)[] | null,
): (number | null)[] | null {
  if (!eta || eta.direction_id !== directionId || eta.stops.length === 0)
    return fallback ? [...fallback] : null;
  const expected = new Map(eta.stops.map((stop) => [stop.stop_id, stop]));
  const first = stops.findIndex((stop) => expected.has(stop.id));
  const last = stops.reduce(
    (found, stop, index) => (expected.has(stop.id) ? index : found),
    -1,
  );
  const lastTimetable = fallback?.[last];
  const shift =
    lastTimetable === null || lastTimetable === undefined
      ? null
      : expected.get(stops[last].id)!.expected - lastTimetable;
  return stops.map((stop, index) => {
    const found = expected.get(stop.id);
    if (found) return found.expected;
    const scheduled = fallback?.[index];
    // The model starts after the stop the bus is pulling into, which the timetable still covers.
    if (index < first) return scheduled ?? null;
    if (scheduled === null || scheduled === undefined) return null;
    return index > last && shift !== null ? scheduled + shift : scheduled;
  });
}

export type ArrivalBand = { readonly early: number; readonly late: number };

/** The range the model expects about 80% of arrivals to fall in, by stop index. */
export function modelBands(
  stops: readonly Stop[],
  eta: Pick<BusEta, "direction_id" | "stops"> | null | undefined,
  directionId: string | undefined,
): (ArrivalBand | null)[] | null {
  if (!eta || eta.direction_id !== directionId || eta.stops.length === 0)
    return null;
  const found = new Map(eta.stops.map((stop) => [stop.stop_id, stop]));
  return stops.map((stop) => {
    const band = found.get(stop.id);
    return band ? { early: band.early, late: band.late } : null;
  });
}
