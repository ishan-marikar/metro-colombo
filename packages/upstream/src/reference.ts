import { Context, Data, type Effect } from "effect";
import type { Occasion, S } from "@metro/core";

export class UpstreamError extends Data.TaggedError("UpstreamError")<{
  readonly message: string;
  readonly status?: number;
  readonly detail?: string;
}> {}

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
  ) => Effect.Effect<S.JourneyPlan, UpstreamError>;
};

export class ReferenceUpstream extends Context.Service<
  ReferenceUpstream,
  ReferenceUpstreamShape
>()("metro/ReferenceUpstream") {}
