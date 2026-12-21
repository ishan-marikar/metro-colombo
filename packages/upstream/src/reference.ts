import { Context, Data, type Effect } from "effect";
import type { Occasion, S } from "@metro/core";

export class UpstreamError extends Data.TaggedError("UpstreamError")<{
  readonly message: string;
  readonly status?: number;
  readonly detail?: string;
}> {}

/** Colombo `HH:MM`, or the day's last journeys. */
export type JourneySearch =
  | { readonly kind: "arriveBy"; readonly time: string }
  | { readonly kind: "last" };

/** One route's timetable for a day as upstream sent it, bus assignments included. */
export type RouteTimetable = {
  readonly route_code: string;
  readonly date: string;
  readonly directions: ReadonlyArray<unknown>;
};

export type ReferenceUpstreamShape = {
  readonly routes: Effect.Effect<ReadonlyArray<S.Route>, UpstreamError>;
  readonly stops: (
    route: S.Route,
    direction: S.Direction,
  ) => Effect.Effect<ReadonlyArray<S.Stop>, UpstreamError>;
  readonly geometry: (
    route: S.Route,
    direction: S.Direction,
  ) => Effect.Effect<unknown, UpstreamError>;
  readonly places: Effect.Effect<ReadonlyArray<S.Place>, UpstreamError>;
  readonly occasions: Effect.Effect<ReadonlyArray<Occasion>, UpstreamError>;
  readonly journey: (
    fromStopId: string,
    toStopId: string,
    date: string,
    search?: JourneySearch,
  ) => Effect.Effect<S.JourneyPlan, UpstreamError>;
  readonly departures: (
    stopIds: ReadonlyArray<string>,
    date: string,
  ) => Effect.Effect<S.StopDepartures, UpstreamError>;
  readonly trips: (
    directionId: string,
    slotId: string,
    date: string,
  ) => Effect.Effect<S.SlotTrips, UpstreamError>;
  readonly timetables?: (
    date: string,
  ) => Effect.Effect<ReadonlyArray<RouteTimetable>, UpstreamError>;
};

export class ReferenceUpstream extends Context.Service<
  ReferenceUpstream,
  ReferenceUpstreamShape
>()("metro/ReferenceUpstream") {}
