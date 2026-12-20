import { Schema } from "effect";
import { type S } from "@metro/core";
import {
  distanceMeters,
  fareBetween,
  metroBusCategory,
  stopByIndex,
  type PublicDirection,
  type PublicNetwork,
} from "./public-network.js";
import {
  selectCandidates,
  type Candidate,
  type Search,
} from "./journey-selection.js";

const Trip = Schema.Struct({
  slot_id: Schema.String,
  schedule_code: Schema.String,
  slot_number: Schema.Number,
  times: Schema.Array(Schema.String),
  bus: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        id: Schema.optional(Schema.String),
        plate: Schema.optional(Schema.String),
      }),
    ),
  ),
  assigned: Schema.optional(Schema.Boolean),
});
const TimetableDirection = Schema.Struct({
  direction_id: Schema.String,
  trips: Schema.Array(Trip),
});
const TimetableData = Schema.Struct({
  date: Schema.String,
  directions: Schema.Array(TimetableDirection),
});
export const TimetableResponse = Schema.Struct({ data: TimetableData });
export type Timetable = Schema.Schema.Type<typeof TimetableDirection>;
export type TimetableData = Schema.Schema.Type<typeof TimetableData>;

const COLOMBO_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DAY_MINUTES = 24 * 60;
const TRANSFER_WALK_METERS = 800;
const MIN_TRANSFER_MINUTES = 2;
const WALK_METERS_PER_MINUTE = 80;

export const minutesOf = (value: string) => {
  const [hours, minutes] = value.split(":").map(Number);
  return (hours ?? 0) * 60 + (minutes ?? 0);
};

// A trip that runs past midnight may restart at 00:00, so its later times move to the next day.
const acrossMidnight = (trip: Timetable["trips"][number]) => {
  let latest = -1;
  let shift = 0;
  let wrapped = false;
  const times = trip.times.map((time) => {
    if (!time) return time;
    let minute = minutesOf(time) + shift;
    if (minute < latest - DAY_MINUTES / 2) {
      shift += DAY_MINUTES;
      minute += DAY_MINUTES;
      wrapped = true;
    }
    latest = Math.max(latest, minute);
    if (!shift) return time;
    return `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
  });
  return wrapped ? { ...trip, times } : trip;
};

export const isoAt = (date: string, minutes: number) =>
  new Date(
    Date.parse(`${date}T00:00:00+05:30`) + minutes * 60_000,
  ).toISOString();

export const colomboDay = (now: number) =>
  new Date(now + COLOMBO_OFFSET_MS).toISOString().slice(0, 10);

const colomboMinutes = (now: number) =>
  Math.floor(((now + COLOMBO_OFFSET_MS) % DAY_MS) / 60_000);

const SAME_PLACE_METERS = 1500;
const placeCandidates = (network: PublicNetwork, index: number) => {
  const base = network.stops[index];
  if (!base?.place_key) return [index];
  return network.stops.flatMap((stop, candidate) => {
    if (candidate === index) return [candidate];
    if (stop.place_key !== base.place_key) return [];
    return distanceMeters(base, stop) <= SAME_PLACE_METERS ? [candidate] : [];
  });
};

type Run = {
  readonly routeCode: string;
  readonly routeName: string;
  readonly direction: PublicDirection;
  readonly trips: Timetable["trips"];
};

const runsFor = (
  network: PublicNetwork,
  timetables: ReadonlyMap<string, Timetable>,
): ReadonlyArray<Run> =>
  network.routes.flatMap((route) =>
    network.directions
      .filter(
        (direction) =>
          direction.route_id === route.id && direction.kind === "base",
      )
      .flatMap((direction) => {
        const timetable = timetables.get(direction.id);
        return timetable
          ? [
              {
                routeCode: route.code,
                routeName: route.name,
                direction,
                trips: timetable.trips.map(acrossMidnight),
              },
            ]
          : [];
      }),
  );

const stopAt = (
  network: PublicNetwork,
  index: number,
  date: string,
  minute: number,
) => {
  const stop = stopByIndex(network, index, index + 1);
  if (!stop) return undefined;
  return {
    ...stop,
    scheduled_time: isoAt(date, minute),
    time_status: "scheduled",
  };
};

const rideLeg = (
  network: PublicNetwork,
  run: Run,
  trip: Timetable["trips"][number],
  from: number,
  to: number,
  date: string,
) => {
  const departure = trip.times[from];
  const arrival = trip.times[to];
  if (!departure || !arrival) return undefined;
  const board = stopAt(
    network,
    run.direction.stops[from],
    date,
    minutesOf(departure),
  );
  const alight = stopAt(
    network,
    run.direction.stops[to],
    date,
    minutesOf(arrival),
  );
  if (!board || !alight) return undefined;
  const bus =
    trip.bus?.plate && trip.bus.plate.trim()
      ? {
          ...(trip.bus.id ? { id: trip.bus.id } : {}),
          registration_number: trip.bus.plate,
        }
      : undefined;
  return {
    kind: "ride" as const,
    ride: {
      route: { code: run.routeCode, name: run.routeName },
      direction_id: run.direction.id,
      slot_id: trip.slot_id,
      end_location: run.direction.end,
      ...(bus ? { bus } : {}),
      board,
      alight,
      stops: run.direction.stops
        .slice(from, to + 1)
        .flatMap((index, offset) => {
          const time = trip.times[from + offset];
          if (!time) return [];
          const stop = stopAt(network, index, date, minutesOf(time));
          return stop ? [stop] : [];
        }),
      travel_minutes: minutesOf(trip.times[to]!) - minutesOf(trip.times[from]!),
      // One per stop of the direction, so a bus can be placed on its timetable before it reaches the boarding stop.
      trip_times: isoTimes(trip, date),
    },
  };
};

const isoTimes = (trip: Timetable["trips"][number], date: string) =>
  trip.times.map((time) => (time ? isoAt(date, minutesOf(time)) : null));

const topStop = (network: PublicNetwork, index: number) =>
  stopByIndex(network, index, 0) ?? {
    id: `stop-${index}`,
    stop_code: "",
    stop_name_en: "",
    stop_name_si: "",
    stop_name_tm: "",
    latitude: 0,
    longitude: 0,
    sequence_number: 0,
    status: "active",
  };

const option = (input: {
  readonly date: string;
  readonly legs: ReadonlyArray<unknown>;
  readonly departure: number;
  readonly arrival: number;
  readonly fares: ReadonlyArray<number | undefined>;
  readonly rides: number;
}) => {
  const total = input.fares.reduce<number>((sum, fare) => sum + (fare ?? 0), 0);
  const complete = input.fares.every((fare) => fare !== undefined);
  return {
    departure_time: isoAt(input.date, input.departure),
    arrival_time: isoAt(input.date, input.arrival),
    total_minutes: input.arrival - input.departure,
    rides: input.rides,
    transfers: Math.max(0, input.rides - 1),
    total_fare: {
      full_amount: total,
      half_amount: total,
      complete,
    },
    legs: input.legs,
  };
};

export type PlannedOption = {
  readonly departure_time: string;
  readonly arrival_time: string;
  readonly total_minutes: number;
  readonly rides: number;
  readonly transfers: number;
  readonly total_fare: {
    readonly full_amount: number;
    readonly half_amount: number;
    readonly complete: boolean;
  };
  readonly legs: ReadonlyArray<unknown>;
};

type Planned = Candidate & { readonly build: () => PlannedOption | undefined };

const tripKey = (run: Run, trip: Timetable["trips"][number]) =>
  `${run.direction.id}|${trip.slot_id}|${trip.times.find(Boolean) ?? ""}`;

const fareTotal = (fares: ReadonlyArray<number | undefined>) =>
  fares.reduce<number>((sum, fare) => sum + (fare ?? 0), 0);

export const planJourney = (
  input: {
    readonly network: PublicNetwork;
    readonly timetables: ReadonlyMap<string, Timetable>;
    readonly fromStopId: string;
    readonly toStopId: string;
    readonly date: string;
    readonly now: number;
    readonly search?: Search;
    /** Routes whose timetable couldn't be read, so the plan may miss journeys. */
    readonly missingRoutes?: ReadonlyArray<string>;
  },
  depth = 0,
): S.JourneyPlan => {
  const { network, timetables, fromStopId, toStopId, date, now } = input;
  const fromIndex = network.stops.findIndex((stop) => stop.id === fromStopId);
  const toIndex = network.stops.findIndex((stop) => stop.id === toStopId);
  const category = metroBusCategory(network);
  const today = colomboDay(now);
  const earliest = date === today ? colomboMinutes(now) : 0;
  const runs = runsFor(network, timetables);
  const candidates: Planned[] = [];
  const fromCandidates =
    fromIndex >= 0 ? placeCandidates(network, fromIndex) : [];
  const toCandidates = toIndex >= 0 ? placeCandidates(network, toIndex) : [];

  if (fromIndex >= 0 && toIndex >= 0 && fromIndex !== toIndex && category) {
    for (const run of runs) {
      for (const candidate of fromCandidates) {
        const from = run.direction.stops.indexOf(candidate);
        if (from < 0) continue;
        for (const destination of toCandidates) {
          const to = run.direction.stops.indexOf(destination);
          if (to <= from) continue;
          for (const trip of run.trips) {
            const departureTime = trip.times[from];
            const arrivalTime = trip.times[to];
            if (!departureTime || !arrivalTime) continue;
            const departure = minutesOf(departureTime);
            if (departure < earliest) continue;
            const arrival = minutesOf(arrivalTime);
            const fares = [fareBetween(run.direction, category, from, to)];
            candidates.push({
              departure,
              arrival,
              transfers: 0,
              walkMinutes: 0,
              fare: fareTotal(fares),
              routes: [run.routeCode],
              boardStop: candidate,
              trips: [tripKey(run, trip)],
              build: () => {
                const leg = rideLeg(network, run, trip, from, to, date);
                return (
                  leg &&
                  option({
                    date,
                    legs: [leg],
                    departure,
                    arrival,
                    fares,
                    rides: 1,
                  })
                );
              },
            });
          }
        }
      }
    }

    for (const first of runs) {
      const from = first.direction.stops.indexOf(fromIndex);
      if (from < 0) continue;
      for (
        let alight = from + 1;
        alight < first.direction.stops.length;
        alight++
      ) {
        const alightIndex = first.direction.stops[alight]!;
        const alightStop = network.stops[alightIndex];
        if (!alightStop) continue;
        for (const second of runs) {
          if (second === first) continue;
          const to = second.direction.stops.indexOf(toIndex);
          if (to <= 0) continue;
          for (let board = 0; board < to; board++) {
            const boardIndex = second.direction.stops[board]!;
            const boardStop = network.stops[boardIndex];
            if (!boardStop) continue;
            const sameStop = boardIndex === alightIndex;
            const samePlace =
              alightStop.place_key !== null &&
              alightStop.place_key !== undefined &&
              alightStop.place_key === boardStop.place_key;
            const walk = distanceMeters(
              { lat: alightStop.lat, lon: alightStop.lon },
              { lat: boardStop.lat, lon: boardStop.lon },
            );
            if (!sameStop && (!samePlace || walk > TRANSFER_WALK_METERS))
              continue;
            const walkMinutes = sameStop
              ? 0
              : Math.ceil(walk / WALK_METERS_PER_MINUTE);
            const firstFare = fareBetween(
              first.direction,
              category,
              from,
              alight,
            );
            const secondFare = fareBetween(
              second.direction,
              category,
              board,
              to,
            );
            for (const firstTrip of first.trips) {
              const departureTime = firstTrip.times[from];
              const changeTime = firstTrip.times[alight];
              if (!departureTime || !changeTime) continue;
              const departure = minutesOf(departureTime);
              if (departure < earliest) continue;
              const arriveAtChange = minutesOf(changeTime);
              for (const secondTrip of second.trips) {
                const leaveTime = secondTrip.times[board];
                const arrivalTime = secondTrip.times[to];
                if (!leaveTime || !arrivalTime) continue;
                const leaveChange = minutesOf(leaveTime);
                if (
                  leaveChange <
                  arriveAtChange + walkMinutes + MIN_TRANSFER_MINUTES
                )
                  continue;
                const arrival = minutesOf(arrivalTime);
                const fares = [firstFare, secondFare];
                candidates.push({
                  departure,
                  arrival,
                  transfers: 1,
                  walkMinutes,
                  fare: fareTotal(fares),
                  routes: [first.routeCode, second.routeCode],
                  boardStop: fromIndex,
                  trips: [
                    tripKey(first, firstTrip),
                    tripKey(second, secondTrip),
                  ],
                  build: () => {
                    const firstLeg = rideLeg(
                      network,
                      first,
                      firstTrip,
                      from,
                      alight,
                      date,
                    );
                    const secondLeg = rideLeg(
                      network,
                      second,
                      secondTrip,
                      board,
                      to,
                      date,
                    );
                    if (!firstLeg || !secondLeg) return undefined;
                    const legs: unknown[] = [firstLeg];
                    if (!sameStop) {
                      legs.push({
                        kind: "move",
                        move: {
                          from_stop: firstLeg.ride.alight,
                          to_stop: secondLeg.ride.board,
                          estimated_minutes: walkMinutes,
                          distance_meters: Math.round(walk),
                          depart_time: isoAt(date, arriveAtChange),
                          arrive_time: isoAt(date, leaveChange),
                        },
                      });
                    }
                    legs.push(secondLeg);
                    return option({
                      date,
                      legs,
                      departure,
                      arrival,
                      fares,
                      rides: 2,
                    });
                  },
                });
              }
            }
          }
        }
      }
    }
  }

  if (candidates.length === 0 && depth < 2) {
    for (const destination of toCandidates) {
      if (destination === toIndex) continue;
      const retry = planJourney(
        { ...input, toStopId: network.stops[destination]!.id },
        depth + 1,
      );
      if (retry.options.length)
        return {
          ...retry,
          from_stop: topStop(network, fromIndex),
          to_stop: topStop(network, toIndex),
        };
    }
    for (const origin of fromCandidates) {
      if (origin === fromIndex) continue;
      const retry = planJourney(
        { ...input, fromStopId: network.stops[origin]!.id },
        depth + 1,
      );
      if (retry.options.length)
        return {
          ...retry,
          from_stop: topStop(network, fromIndex),
          to_stop: topStop(network, toIndex),
        };
    }
  }

  const selected = selectCandidates(
    candidates,
    input.search ?? { kind: "earliest" },
  );
  const build = (chosen: ReadonlyArray<Planned>) =>
    chosen.flatMap((candidate) => candidate.build() ?? []);
  return {
    from_stop: topStop(network, fromIndex),
    to_stop: topStop(network, toIndex),
    date,
    queried_at: new Date(now).toISOString(),
    is_now: date === today,
    options: build(selected.options),
    fallbacks: build(selected.fallbacks),
    coverage: {
      complete: selected.complete,
      missing_routes: [...(input.missingRoutes ?? [])],
    },
  };
};

export const planDepartures = (input: {
  readonly network: PublicNetwork;
  readonly timetables: ReadonlyMap<string, Timetable>;
  readonly stopIds: ReadonlyArray<string>;
  readonly date: string;
  readonly now: number;
  readonly missingRoutes: ReadonlyArray<string>;
}): S.StopDepartures => {
  const { network, date, now } = input;
  const earliest = date === colomboDay(now) ? colomboMinutes(now) : 0;
  const departures = runsFor(network, input.timetables).flatMap((run) =>
    run.direction.stops.flatMap((index, position) => {
      const stop = network.stops[index];
      const ends = position === run.direction.stops.length - 1;
      if (ends || !stop || !input.stopIds.includes(stop.id)) return [];
      return run.trips.flatMap((trip) => {
        const time = trip.times[position];
        if (!time || minutesOf(time) < earliest) return [];
        const plate = trip.bus?.plate?.trim();
        return [
          {
            stop_id: stop.id,
            stop_position: position,
            route_code: run.routeCode,
            direction_id: run.direction.id,
            end_location: run.direction.end,
            slot_id: trip.slot_id,
            scheduled_time: isoAt(date, minutesOf(time)),
            ...(plate
              ? {
                  bus: {
                    ...(trip.bus?.id ? { id: trip.bus.id } : {}),
                    registration_number: plate,
                  },
                }
              : {}),
          },
        ];
      });
    }),
  );
  return {
    date,
    queried_at: new Date(now).toISOString(),
    missing_routes: [...input.missingRoutes],
    departures: departures.sort(
      (a, b) => Date.parse(a.scheduled_time) - Date.parse(b.scheduled_time),
    ),
  };
};

export const slotTrips = (
  timetable: Timetable,
  slotId: string,
  date: string,
): S.SlotTrips => ({
  date,
  direction_id: timetable.direction_id,
  slot_id: slotId,
  trips: timetable.trips
    .filter((trip) => trip.slot_id === slotId)
    .map((trip) => ({ times: isoTimes(acrossMidnight(trip), date) })),
});
