import { busKey, type LiveBus, type StopDeparture } from "../types";
import { gpsStale } from "./liveStatus";
import type { Line } from "./stopChoice";

/** Where a live bus is on its way to a stop. Counted in stops, never minutes. */
export interface Approach {
  bus: LiveBus;
  /** 0 when this is the bus's next stop. */
  stopsAway: number;
}

export interface BoardRow {
  key: string;
  route: string;
  towards: string;
  scheduled: number;
  approach: Approach | null;
}

export interface BoardSide {
  stopId: string;
  rows: BoardRow[];
  /** Live buses on the way that no listed departure accounts for. */
  approaching: (Approach & { route: string; towards: string })[];
}

const MINUTE = 60_000;
// A bus this far from a scheduled time is most likely on another of its trips.
const MATCH_WINDOW = 45 * MINUTE;
// How long a departure nobody can see live stays listed past its time.
const GRACE = 2 * MINUTE;

/** Null when the bus has passed the stop or where it is can't be told. */
export function approachTo(
  bus: LiveBus,
  stopId: string,
  line: Line | undefined,
): Approach | "passed" | null {
  if (!line || !bus.stop_id || gpsStale(bus)) return null;
  const here = line.stopIds.indexOf(stopId);
  const next = line.stopIds.indexOf(bus.stop_id);
  if (here < 0 || next < 0) return null;
  return next > here ? "passed" : { bus, stopsAway: here - next };
}

/** A slot is a bus's whole day, so its live position belongs to the trip nearest in time. */
function tripOf(
  bus: LiveBus,
  departures: readonly StopDeparture[],
  now: number,
): StopDeparture | undefined {
  return departures
    .filter(
      (item) =>
        !!bus.slot_id &&
        item.slot_id === bus.slot_id &&
        item.direction_id === bus.direction_id &&
        Math.abs(Date.parse(item.scheduled_time) - now) <= MATCH_WINDOW,
    )
    .sort(
      (a, b) =>
        Math.abs(Date.parse(a.scheduled_time) - now) -
        Math.abs(Date.parse(b.scheduled_time) - now),
    )[0];
}

export function departureBoard(
  stopIds: readonly string[],
  departures: readonly StopDeparture[],
  buses: readonly LiveBus[],
  lines: readonly Line[],
  now: number,
): BoardSide[] {
  const live = [...new Map(buses.map((bus) => [busKey(bus), bus])).values()];
  return [...new Set(stopIds)]
    .map((stopId): BoardSide => {
      const here = departures.filter((item) => item.stop_id === stopId);
      const seen = new Map<StopDeparture, Approach | "passed">();
      const approaching: BoardSide["approaching"] = [];
      for (const bus of live) {
        const line = lines.find((item) => item.direction === bus.direction_id);
        // Buses ending here aren't departures.
        if (!line || line.stopIds.at(-1) === stopId) continue;
        const approach = approachTo(bus, stopId, line);
        if (!approach) continue;
        const trip = tripOf(bus, here, now);
        if (trip) {
          if (!seen.has(trip)) seen.set(trip, approach);
        } else if (approach !== "passed")
          approaching.push({
            ...approach,
            route: line.route,
            towards: line.towards,
          });
      }
      const rows = here
        .flatMap((item): BoardRow[] => {
          const scheduled = Date.parse(item.scheduled_time);
          const approach = seen.get(item) ?? null;
          if (approach === "passed") return [];
          if (!approach && scheduled < now - GRACE) return [];
          return [
            {
              key: `${item.direction_id}|${item.slot_id}|${item.scheduled_time}`,
              route: item.route_code,
              towards: item.end_location,
              scheduled,
              approach,
            },
          ];
        })
        .sort((a, b) => a.scheduled - b.scheduled);
      return {
        stopId,
        rows: [...new Map(rows.map((row) => [row.key, row])).values()],
        approaching: approaching.sort((a, b) => a.stopsAway - b.stopsAway),
      };
    })
    .filter((side) => side.rows.length || side.approaching.length);
}
