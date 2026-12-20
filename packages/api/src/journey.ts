import { Clock, Effect, Layer, Option, Schema } from "effect";
import { HttpRouter, HttpServerRequest } from "effect/http";
import {
  colomboDay,
  EdgeCache,
  isIsoDate,
  isStopUuid,
  parseJson,
  ReferenceName,
  StopIdsFile,
} from "@metro/core";
import {
  type JourneySearch,
  ReferenceUpstream,
  type UpstreamError,
} from "@metro/upstream";
import { type ReferenceMissing, ReferenceReader } from "./reader.js";
import { BadRequest, CACHE, respond } from "./responses.js";

export const JOURNEY_TTL_SECONDS = 60;
export const JOURNEY_STALE_TTL_SECONDS = JOURNEY_TTL_SECONDS + 120;

const JourneyQuery = Schema.Struct({
  from: Schema.NonEmptyString,
  to: Schema.NonEmptyString,
  date: Schema.optional(Schema.String),
  arrive_by: Schema.optional(Schema.String),
  last: Schema.optional(Schema.String),
});

const DeparturesQuery = Schema.Struct({
  stops: Schema.NonEmptyString,
  date: Schema.optional(Schema.String),
});
const TripsQuery = Schema.Struct({
  direction: Schema.NonEmptyString,
  slot: Schema.NonEmptyString,
  date: Schema.optional(Schema.String),
});
// A named stop has at most a few platforms.
const MAX_BOARD_STOPS = 12;
const CLOCK_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export const JourneyRoutes = Layer.unwrap(
  Effect.gen(function* () {
    const reader = yield* ReferenceReader;
    const upstream = yield* ReferenceUpstream;
    const cache = yield* EdgeCache;
    const clock = yield* Clock.Clock;
    const utf8 = new TextEncoder();
    const decoder = new TextDecoder();

    const resolve = (
      ref: string,
      ids: Effect.Effect<Readonly<Record<string, string>>, ReferenceMissing>,
    ) =>
      isStopUuid(ref)
        ? Effect.succeed(ref)
        : Effect.flatMap(ids, (known) =>
            Object.hasOwn(known, ref) && known[ref]
              ? Effect.succeed(known[ref])
              : Effect.fail(
                  new BadRequest({ message: `unknown stop: ${ref}` }),
                ),
          );

    const kept = (at: string) =>
      Effect.map(cache.get(at), (body) =>
        Option.flatMap(body, (bytes) => parseJson(decoder.decode(bytes))),
      );

    const dateOf = (date: string | undefined) => {
      const day = date ?? colomboDay(clock.currentTimeMillisUnsafe());
      return isIsoDate(day)
        ? Effect.succeed(day)
        : Effect.fail(new BadRequest({ message: "`date` must be YYYY-MM-DD" }));
    };

    // Kept briefly, and a little longer to cover a failed search.
    const cachedSearch = <A>(
      key: string,
      search: Effect.Effect<A, UpstreamError>,
      missingRoutes: (plan: A) => ReadonlyArray<string> | undefined,
    ) =>
      Effect.gen(function* () {
        const staleKey = `${key}|stale`;
        const cached = yield* kept(key);
        if (Option.isSome(cached)) return cached.value;
        const searched = yield* search.pipe(
          Effect.map((plan) => ({
            plan: plan as unknown,
            fresh: true,
            whole: !missingRoutes(plan)?.length,
          })),
          Effect.catchIf(
            (error) => error.status === 400 && error.detail !== undefined,
            (error) => Effect.fail(new BadRequest({ message: error.detail! })),
          ),
          Effect.catchTag("UpstreamError", (error) =>
            Effect.flatMap(kept(staleKey), (stale) =>
              Option.isSome(stale)
                ? Effect.succeed({
                    plan: stale.value,
                    fresh: false,
                    whole: false,
                  })
                : Effect.fail(error),
            ),
          ),
        );
        if (searched.fresh) {
          const body = utf8.encode(JSON.stringify(searched.plan));
          yield* cache.put(key, body, JOURNEY_TTL_SECONDS);
          if (searched.whole || Option.isNone(yield* kept(staleKey)))
            yield* cache.put(staleKey, body, JOURNEY_STALE_TTL_SECONDS);
        }
        return searched.plan;
      });

    const journey = Effect.gen(function* () {
      const query = yield* HttpServerRequest.schemaSearchParams(
        JourneyQuery,
      ).pipe(
        Effect.mapError(
          () =>
            new BadRequest({
              message: "`from` and `to` (stop_code or stop uuid) are required",
            }),
        ),
      );
      const date = yield* dateOf(query.date);
      if (query.arrive_by !== undefined && !CLOCK_TIME.test(query.arrive_by))
        return yield* new BadRequest({ message: "`arrive_by` must be HH:MM" });
      const search: JourneySearch | undefined =
        query.arrive_by !== undefined
          ? { kind: "arriveBy", time: query.arrive_by }
          : query.last === "1"
            ? { kind: "last" }
            : undefined;
      const ids = yield* Effect.cached(
        reader.typed(ReferenceName.stopIds, StopIdsFile),
      );
      const from = yield* resolve(query.from, ids);
      const to = yield* resolve(query.to, ids);
      const mode =
        search === undefined
          ? ""
          : search.kind === "arriveBy"
            ? `|by-${search.time}`
            : "|last";
      return yield* cachedSearch(
        `journey/${from}|${to}|${date}${mode}`,
        upstream.journey(from, to, date, search),
        (plan) => plan.coverage?.missing_routes,
      );
    });

    const departures = Effect.gen(function* () {
      const query = yield* HttpServerRequest.schemaSearchParams(
        DeparturesQuery,
      ).pipe(
        Effect.mapError(
          () =>
            new BadRequest({
              message:
                "`stops` (comma-separated stop_code or stop uuid) is required",
            }),
        ),
      );
      const date = yield* dateOf(query.date);
      const refs = [...new Set(query.stops.split(",").filter(Boolean))];
      if (refs.length === 0 || refs.length > MAX_BOARD_STOPS)
        return yield* new BadRequest({
          message: `\`stops\` takes 1 to ${MAX_BOARD_STOPS} stops`,
        });
      const ids = yield* Effect.cached(
        reader.typed(ReferenceName.stopIds, StopIdsFile),
      );
      const stops = (yield* Effect.forEach(refs, (ref) =>
        resolve(ref, ids),
      )).sort();
      return yield* cachedSearch(
        `departures/${stops.join(",")}|${date}`,
        upstream.departures(stops, date),
        (board) => board.missing_routes,
      );
    });

    const trips = Effect.gen(function* () {
      const invalid = new BadRequest({
        message: "`direction` and `slot` (uuids) are required",
      });
      const { direction, slot, ...query } =
        yield* HttpServerRequest.schemaSearchParams(TripsQuery).pipe(
          Effect.mapError(() => invalid),
        );
      if (!isStopUuid(direction) || !isStopUuid(slot)) return yield* invalid;
      const date = yield* dateOf(query.date);
      return yield* cachedSearch(
        `trips/${direction}|${slot}|${date}`,
        upstream.trips(direction, slot, date),
        () => undefined,
      );
    });

    // The default date is today, and today's plans carry live estimates, so browsers don't keep them.
    return HttpRouter.addAll(
      [
        HttpRouter.route("GET", "/journey", respond(journey, CACHE.none)),
        HttpRouter.route("GET", "/departures", respond(departures, CACHE.none)),
        HttpRouter.route("GET", "/trips", respond(trips, CACHE.none)),
      ],
      { prefix: "/api" },
    );
  }),
);
