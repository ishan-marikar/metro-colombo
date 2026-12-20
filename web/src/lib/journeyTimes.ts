import type { Point } from "./walking";
import type { JourneyOption, JourneyPlan, Move, Ride, Stop } from "../types";

// Planning rules for field testing, not measured delay odds.
export const BOARDING_MARGIN_MIN = 2;
export const TIGHT_SPARE_MIN = 3;

const MINUTE_MS = 60_000;

/** A place or pin beyond the bus stop. Minutes are null when the walk isn't known. */
export interface Door {
  name: string;
  minutes: (stop: Stop) => number | null;
  path?: (stop: Stop) => Point[] | null;
}

export interface Doors {
  from?: Door | null;
  to?: Door | null;
}

export function hasLiveEstimate(
  stop: Ride["board"],
): stop is Ride["board"] & { estimated_time: string } {
  return stop.time_status === "live" && !!stop.estimated_time;
}

export function stopTime(stop: Ride["board"]): string | undefined {
  return hasLiveEstimate(stop) ? stop.estimated_time : stop.scheduled_time;
}

export function ridesOf(option: JourneyOption): Ride[] {
  return option.legs.flatMap((leg) => (leg.kind === "ride" ? [leg.ride] : []));
}

// A live estimate replaces the timetable once the operator reports one.
export function boardTime(option: JourneyOption): number {
  const board = ridesOf(option)[0]?.board;
  const live =
    board && hasLiveEstimate(board)
      ? Date.parse(board.estimated_time)
      : Number.NaN;
  return Number.isFinite(live) ? live : Date.parse(option.departure_time);
}

export function alightTime(option: JourneyOption): number {
  const alight = ridesOf(option).at(-1)?.alight;
  const live =
    alight && hasLiveEstimate(alight)
      ? Date.parse(alight.estimated_time)
      : Number.NaN;
  return Number.isFinite(live) ? live : Date.parse(option.arrival_time);
}

export interface DoorTimes {
  /** When to set off, with time to board; null when the walk isn't known. */
  leave: number | null;
  /** Arrival at the chosen place; null when the walk isn't known. */
  reach: number | null;
  accessMinutes: number | null;
  egressMinutes: number | null;
}

export function doorTimes(option: JourneyOption, doors: Doors): DoorTimes {
  const rides = ridesOf(option);
  const board = rides[0]?.board;
  const alight = rides.at(-1)?.alight;
  const access = !doors.from ? 0 : board ? doors.from.minutes(board) : null;
  const egress = !doors.to ? 0 : alight ? doors.to.minutes(alight) : null;
  return {
    leave:
      access === null
        ? null
        : boardTime(option) - (access + BOARDING_MARGIN_MIN) * MINUTE_MS,
    reach: egress === null ? null : alightTime(option) + egress * MINUTE_MS,
    accessMinutes: access,
    egressMinutes: egress,
  };
}

/** One run of one bus. A slot covers a bus's whole day, so it needs the run's first time too. */
export function runKey(ride: Ride): string {
  const start =
    ride.trip_times?.find((time) => time !== null) ??
    ride.board.scheduled_time ??
    "";
  return [ride.route.code, ride.direction_id, ride.slot_id ?? "", start].join(
    "|",
  );
}

export interface Fallback {
  option: JourneyOption;
  waitMinutes: number;
  /** Negative when the later bus gets there first. */
  laterMinutes: number;
}

/** The next journey from the same stop that doesn't need the missed bus. */
export function missedFallback(
  missed: JourneyOption,
  pool: readonly JourneyOption[],
  doors: Doors = {},
): Fallback | null {
  const first = ridesOf(missed)[0];
  if (!first) return null;
  const key = runKey(first);
  const departs = boardTime(missed);
  const reached = (option: JourneyOption) =>
    doorTimes(option, doors).reach ?? alightTime(option);
  const next = pool
    .filter((option) => {
      const rides = ridesOf(option);
      return (
        rides[0]?.board.id === first.board.id &&
        boardTime(option) > departs &&
        !rides.some((ride) => runKey(ride) === key)
      );
    })
    .sort(
      (a, b) =>
        reached(a) - reached(b) ||
        a.transfers - b.transfers ||
        boardTime(a) - boardTime(b),
    )[0];
  if (!next) return null;
  return {
    option: next,
    waitMinutes: Math.round((boardTime(next) - departs) / MINUTE_MS),
    laterMinutes: Math.round((reached(next) - reached(missed)) / MINUTE_MS),
  };
}

export type TransferStatus = "ok" | "tight" | "missed" | "unknown";

export interface Transfer {
  status: TransferStatus;
  windowMinutes: number | null;
  walkMinutes: number | null;
}

export function transferBetween(
  from: Ride,
  to: Ride,
  walk: Move | null,
): Transfer {
  const window =
    (Date.parse(stopTime(to.board) ?? "") -
      Date.parse(stopTime(from.alight) ?? "")) /
    MINUTE_MS;
  const windowMinutes = Number.isFinite(window) ? Math.floor(window) : null;
  const walked = walk
    ? walk.estimated_minutes
    : from.alight.id === to.board.id
      ? 0
      : Number.NaN;
  const walkMinutes =
    typeof walked === "number" && Number.isFinite(walked) && walked >= 0
      ? Math.ceil(walked)
      : null;
  if (windowMinutes === null || walkMinutes === null)
    return { status: "unknown", windowMinutes, walkMinutes };
  const spare = windowMinutes - walkMinutes - BOARDING_MARGIN_MIN;
  return {
    status: spare < 0 ? "missed" : spare < TIGHT_SPARE_MIN ? "tight" : "ok",
    windowMinutes,
    walkMinutes,
  };
}

export function transfersOf(
  option: JourneyOption,
): (Transfer & { rideIndex: number })[] {
  const found: (Transfer & { rideIndex: number })[] = [];
  let previous: Ride | null = null;
  let walk: Move | null = null;
  option.legs.forEach((leg, rideIndex) => {
    if (leg.kind === "move") {
      walk = leg.move;
      return;
    }
    if (previous)
      found.push({ ...transferBetween(previous, leg.ride, walk), rideIndex });
    previous = leg.ride;
    walk = null;
  });
  return found;
}

const WORST: readonly TransferStatus[] = ["missed", "unknown", "tight", "ok"];

export function worstTransfer(option: JourneyOption): TransferStatus {
  const statuses = transfersOf(option).map((transfer) => transfer.status);
  return WORST.find((status) => statuses.includes(status)) ?? "ok";
}

/** `time` is Colombo `HH:MM` on the service date, whatever the device's time zone. */
export function deadlineAt(date: string, time: string): number {
  return Date.parse(`${date}T${time}:00+05:30`);
}

export function isClockTime(value: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

/** The stop deadline to ask for, leaving time to walk from the bus. */
export function shiftClock(time: string, minutes: number): string {
  const [hour, minute] = time.split(":").map(Number);
  const total = Math.max(0, hour * 60 + minute - Math.ceil(minutes));
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

function startTime(option: JourneyOption, doors: Doors): number {
  const { accessMinutes } = doorTimes(option, doors);
  return boardTime(option) - (accessMinutes ?? 0) * MINUTE_MS;
}

/** Whether the first bus is still to leave. */
export function canStillStart(option: JourneyOption, now: number): boolean {
  return boardTime(option) >= now;
}

/** Whether someone still at the door would miss the first bus. They may be on their way already. */
export function walkTooLate(
  option: JourneyOption,
  doors: Doors,
  now: number,
): boolean {
  return !!doors.from && startTime(option, doors) < now;
}

function walkingMinutes(option: JourneyOption, doors: Doors): number {
  const { accessMinutes, egressMinutes } = doorTimes(option, doors);
  return option.legs.reduce(
    (sum, leg) =>
      leg.kind === "move" ? sum + (leg.move.estimated_minutes || 0) : sum,
    (accessMinutes ?? 0) + (egressMinutes ?? 0),
  );
}

export function arrivesAt(option: JourneyOption, doors: Doors): number {
  return doorTimes(option, doors).reach ?? alightTime(option);
}

/** Journeys that make the deadline, latest start first, then the next arrivals after it. */
export function splitByDeadline(
  options: readonly JourneyOption[],
  deadline: number,
  doors: Doors,
): { onTime: JourneyOption[]; later: JourneyOption[] } {
  const onTime: JourneyOption[] = [];
  const later: JourneyOption[] = [];
  for (const option of options)
    (arrivesAt(option, doors) <= deadline ? onTime : later).push(option);
  onTime.sort(
    (a, b) =>
      startTime(b, doors) - startTime(a, doors) ||
      a.transfers - b.transfers ||
      walkingMinutes(a, doors) - walkingMinutes(b, doors),
  );
  later.sort((a, b) => arrivesAt(a, doors) - arrivesAt(b, doors));
  return { onTime, later };
}

const WALK_METERS_PER_MINUTE = 80;

export function walkMinutesFor(meters: number): number {
  return Math.ceil(meters / WALK_METERS_PER_MINUTE);
}

/** Several stop pairs searched as one plan; a run reached from two stops keeps its best walk. */
export function mergePlans(
  plans: readonly JourneyPlan[],
  doors: Doors,
): JourneyPlan | undefined {
  const [primary, ...others] = plans;
  if (!primary || !others.length) return primary;
  const best = (lists: (readonly JourneyOption[] | undefined)[]) => {
    const byRuns = new Map<string, JourneyOption>();
    for (const option of lists.flatMap((list) => list ?? [])) {
      const key = ridesOf(option).map(runKey).join("+");
      const known = byRuns.get(key);
      const better =
        !known ||
        arrivesAt(option, doors) < arrivesAt(known, doors) ||
        (arrivesAt(option, doors) === arrivesAt(known, doors) &&
          startTime(option, doors) > startTime(known, doors));
      if (better) byRuns.set(key, option);
    }
    return [...byRuns.values()];
  };
  return {
    ...primary,
    options: best(plans.map((plan) => plan.options)),
    fallbacks: best(plans.map((plan) => plan.fallbacks)),
    coverage: {
      complete: plans.every((plan) => plan.coverage?.complete === true),
      missing_routes: [
        ...new Set(
          plans.flatMap((plan) => plan.coverage?.missing_routes ?? []),
        ),
      ],
    },
  };
}
