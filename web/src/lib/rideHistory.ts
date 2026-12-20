import type { Occasion } from "../occasions/types";
import { COLOMBO_OFFSET_MS, colomboDate, type Ride, type Stop } from "../types";

type DayKind = "weekday" | "saturday" | "sunday" | "holiday";

interface Checkpoint {
  stop_id: string;
  stop_code: string;
  name: string;
}

/** Ride times by hour of leaving, in minutes, between two checkpoints. */
export interface UsualHour {
  days: DayKind;
  hour: number;
  from: number;
  to: number;
  dates: number;
  rides: number;
  left_out: number;
  median: number;
  p10: number;
  p90: number;
  steady: number;
  gap_median: number | null;
  gap_p90: number | null;
}

export interface RideHistory {
  schema: number;
  since: string | null;
  through: string | null;
  today: { date: string; days: DayKind; heard_at: number | null };
  pairs: {
    route_code: string;
    direction_id: string;
    from: Checkpoint;
    to: Checkpoint;
    usual: UsualHour[];
    recent: { left_at: number; minutes: number }[];
  }[];
}

export interface UsualRide {
  from: Stop;
  to: Stop;
  since: string;
  through: string;
  usual: UsualHour;
  /** How today's latest rides compare, when there are enough fresh ones. */
  today: {
    minutes: number;
    over: number;
    rides: number;
    ago: number;
    /** Out of the ordinary only beyond what nine rides in ten take. */
    pace: "slower" | "quicker" | "normal";
  } | null;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
// The archive closes a day after midnight, so past this it has stopped updating.
const STALE_DAYS = 4;
const RECENT_MS = 90 * MINUTE;
const HEARD_MS = 80 * MINUTE;
const MIN_RECENT = 3;

const hourOf = (time: number) =>
  new Date(time + COLOMBO_OFFSET_MS).getUTCHours();

export function dayKind(date: string, occasions: readonly Occasion[]): DayKind {
  // New Year's Eve is listed for its theme; it isn't a public holiday.
  if (occasions.some((day) => day.date === date && day.kind !== "newYearsEve"))
    return "holiday";
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  return day === 0 ? "sunday" : day === 6 ? "saturday" : "weekday";
}

/** What the archive knows about part of this ride. Null unless there is enough of it, and it's current. */
export function usualRide(
  history: RideHistory | undefined,
  occasions: readonly Occasion[] | undefined,
  ride: Ride,
  now: number,
): UsualRide | null {
  if (history?.schema !== 1 || !history.since || !history.through || !occasions)
    return null;
  const { since, through } = history;
  const age = Date.parse(colomboDate(now)) - Date.parse(through);
  if (!(age <= STALE_DAYS * DAY)) return null;
  const leaves = Date.parse(ride.board.scheduled_time ?? "");
  if (!Number.isFinite(leaves)) return null;
  const stops = [ride.board, ...(ride.stops ?? []), ride.alight];
  const path = stops.map((stop) => stop.id);
  const pair = history.pairs.find((item) => {
    const start = path.indexOf(item.from.stop_id);
    return (
      item.route_code === ride.route.code &&
      item.direction_id === ride.direction_id &&
      start >= 0 &&
      path.indexOf(item.to.stop_id) > start
    );
  });
  const date = colomboDate(leaves);
  const kind = dayKind(date, occasions);
  const at = (hour: number) =>
    pair?.usual.find((item) => item.days === kind && item.hour === hour);
  const usual = at(hourOf(leaves));
  if (!pair || !usual) return null;

  const fresh = pair.recent
    .map((item) => {
      const normal = at(hourOf(item.left_at));
      return {
        ...item,
        done: item.left_at + item.minutes * MINUTE,
        over: normal ? item.minutes - normal.median : null,
        late: normal ? item.minutes - normal.p90 : 0,
        early: normal ? normal.p10 - item.minutes : 0,
      };
    })
    .filter(
      (item): item is typeof item & { over: number } =>
        item.over !== null && item.done <= now && now - item.done <= RECENT_MS,
    );
  const heard = history.today.heard_at;
  const comparable =
    date === colomboDate(now) &&
    history.today.date === date &&
    heard !== null &&
    now - heard <= HEARD_MS &&
    leaves - now <= HOUR &&
    fresh.length >= MIN_RECENT;
  const mean = (values: number[]) =>
    values.reduce((sum, value) => sum + value, 0) / values.length;
  return {
    from: stops[path.indexOf(pair.from.stop_id)],
    to: stops[path.indexOf(pair.to.stop_id)],
    since,
    through,
    usual,
    today: comparable
      ? {
          minutes: Math.round(mean(fresh.map((item) => item.minutes))),
          over: Math.round(mean(fresh.map((item) => item.over))),
          rides: fresh.length,
          ago: Math.round(
            (now - Math.max(...fresh.map((item) => item.done))) / MINUTE,
          ),
          pace:
            mean(fresh.map((item) => item.late)) > 0
              ? "slower"
              : mean(fresh.map((item) => item.early)) > 0
                ? "quicker"
                : "normal",
        }
      : null,
  };
}
