import { Clock, Effect, Layer } from "effect";
import { HttpClient } from "effect/http";
import { addDays, colomboDay, parseIcs, toOccasions } from "@metro/core";
import {
  LankaMetroConfig,
  ReferenceConfig,
  relayBase,
  relayRequestHeaders,
} from "./config.js";
import { decodeWith, fetchJson, fetchText } from "./http-json.js";
import {
  type JourneySearch,
  ReferenceUpstream,
  type RouteTimetable,
  UpstreamError,
} from "./reference.js";
import {
  directionById,
  fetchPublicNetwork,
  lineGeoJson,
  publicPlaces,
  publicRoutes,
  publicStops,
  type PublicNetwork,
} from "./public-network.js";
import {
  minutesOf,
  planDepartures,
  planJourney,
  slotTrips,
  TimetableResponse,
  type Timetable,
  type TimetableData,
} from "./public-journey.js";

const NETWORK_TTL_MS = 60_000;
const TIMETABLE_TTL_MS = 5 * 60_000;
// Warn this long before the holiday feed runs out, while there's time to find a new one.
const FEED_ENDING_DAYS = 60;
const GCS = "https://storage.googleapis.com/";

const timetableKey = (code: string, date: string) => `${code}\u0000${date}`;

export const PublicReference = Layer.effect(
  ReferenceUpstream,
  Effect.gen(function* () {
    const { eimskyBase, relay } = yield* LankaMetroConfig;
    const { occasionsIcsUrl } = yield* ReferenceConfig;
    const http = yield* HttpClient.HttpClient;
    const clock = yield* Clock.Clock;
    const apiBase = `${relayBase(eimskyBase, relay)}/fare-service/api/v1`;
    const relayHeaders = relayRequestHeaders(relay);

    const timetables = new Map<
      string,
      { readonly at: number; readonly value: TimetableData }
    >();
    let network:
      | { readonly at: number; readonly value: PublicNetwork }
      | undefined;

    const loadNetwork = Effect.suspend(() => {
      const now = clock.currentTimeMillisUnsafe();
      if (network && now - network.at < NETWORK_TTL_MS)
        return Effect.succeed(network.value);
      return fetchPublicNetwork(http, apiBase, relayHeaders).pipe(
        Effect.tap((value) =>
          Effect.sync(() => {
            network = { at: now, value };
          }),
        ),
      );
    });

    const loadTimetable = (code: string, date: string) =>
      Effect.suspend(() => {
        const key = timetableKey(code, date);
        const now = clock.currentTimeMillisUnsafe();
        const cached = timetables.get(key);
        if (cached && now - cached.at < TIMETABLE_TTL_MS)
          return Effect.succeed(cached.value);
        const query = new URLSearchParams({ route: code });
        if (date) query.set("date", date);
        return fetchJson(http, `${apiBase}/public/timetable?${query}`, {
          headers: relayHeaders,
        }).pipe(
          Effect.flatMap(decodeWith(TimetableResponse)),
          Effect.map((body) => body.data),
          Effect.tap((value) =>
            Effect.sync(() => {
              for (const [stored, entry] of timetables)
                if (now - entry.at >= TIMETABLE_TTL_MS)
                  timetables.delete(stored);
              timetables.set(key, { at: now, value });
            }),
          ),
        );
      });

    const occasions = Effect.gen(function* () {
      const events = parseIcs(yield* fetchText(http, occasionsIcsUrl));
      if (events.length === 0)
        return yield* new UpstreamError({ message: "holiday feed is empty" });
      const last = events.reduce(
        (latest, event) => (event.date > latest ? event.date : latest),
        "",
      );
      const today = colomboDay(clock.currentTimeMillisUnsafe());
      if (last < addDays(today, FEED_ENDING_DAYS))
        yield* Effect.logWarning("holiday feed ends soon", { last });
      const years = events.map((event) => Number(event.date.slice(0, 4)));
      return toOccasions(events, Math.min(...years), Math.max(...years) + 1);
    });

    const loadTimetables = (codes: ReadonlyArray<string>, date: string) =>
      Effect.forEach(
        codes,
        (code) =>
          loadTimetable(code, date).pipe(
            Effect.map((value) => ({ code, value })),
            Effect.catch((error) =>
              Effect.as(
                Effect.logWarning("timetable unavailable", code, error.message),
                { code, value: undefined },
              ),
            ),
          ),
        { concurrency: 4 },
      ).pipe(
        Effect.map((loaded) => ({
          byDirection: new Map<string, Timetable>(
            loaded.flatMap(({ value }) =>
              (value?.directions ?? []).map(
                (direction) => [direction.direction_id, direction] as const,
              ),
            ),
          ),
          missingRoutes: loaded.flatMap(({ code, value }) =>
            value ? [] : [code],
          ),
        })),
      );

    const journey = (
      fromStopId: string,
      toStopId: string,
      date: string,
      search?: JourneySearch,
    ) =>
      Effect.gen(function* () {
        const current = yield* loadNetwork;
        const { byDirection, missingRoutes } = yield* loadTimetables(
          [...new Set(current.routes.map((route) => route.code))],
          date,
        );
        if (byDirection.size === 0 && missingRoutes.length)
          return yield* new UpstreamError({
            message: "no timetable for any route",
          });
        return planJourney({
          network: current,
          timetables: byDirection,
          missingRoutes,
          fromStopId,
          toStopId,
          date,
          now: clock.currentTimeMillisUnsafe(),
          ...(search
            ? {
                search:
                  search.kind === "arriveBy"
                    ? {
                        kind: "arriveBy" as const,
                        deadline: minutesOf(search.time),
                      }
                    : search,
              }
            : {}),
        });
      });

    const departures = (stopIds: ReadonlyArray<string>, date: string) =>
      Effect.gen(function* () {
        const current = yield* loadNetwork;
        const wanted = new Set(
          current.stops.flatMap((stop, index) =>
            stopIds.includes(stop.id) ? [index] : [],
          ),
        );
        const codes = current.directions.flatMap((direction) =>
          direction.stops.some((index) => wanted.has(index))
            ? [direction.route_code]
            : [],
        );
        const { byDirection, missingRoutes } = yield* loadTimetables(
          [...new Set(codes)],
          date,
        );
        if (codes.length > 0 && byDirection.size === 0 && missingRoutes.length)
          return yield* new UpstreamError({
            message: "no timetable for any route at this stop",
          });
        return planDepartures({
          network: current,
          timetables: byDirection,
          missingRoutes,
          stopIds,
          date,
          now: clock.currentTimeMillisUnsafe(),
        });
      });

    const trips = (directionId: string, slotId: string, date: string) =>
      Effect.gen(function* () {
        const found = directionById(yield* loadNetwork, directionId);
        if (!found)
          return yield* new UpstreamError({
            message: `unknown direction: ${directionId}`,
            status: 400,
            detail: `unknown direction: ${directionId}`,
          });
        const { byDirection, missingRoutes } = yield* loadTimetables(
          [found.route_code],
          date,
        );
        if (missingRoutes.length)
          return yield* new UpstreamError({
            message: `no timetable for ${found.route_code}`,
          });
        return slotTrips(
          byDirection.get(directionId) ?? {
            direction_id: directionId,
            trips: [],
          },
          slotId,
          date,
        );
      });

    const timetablesFor = (date: string) =>
      Effect.gen(function* () {
        const codes = [
          ...new Set((yield* loadNetwork).routes.map((route) => route.code)),
        ];
        const loaded = yield* Effect.forEach(
          codes,
          (code) =>
            loadTimetable(code, date).pipe(
              Effect.map((value): RouteTimetable[] => [
                { route_code: code, ...value },
              ]),
              Effect.catch((error) =>
                Effect.as(
                  Effect.logWarning(
                    "timetable unavailable",
                    code,
                    error.message,
                  ),
                  [],
                ),
              ),
            ),
          { concurrency: 4 },
        );
        return loaded.flat();
      });

    return ReferenceUpstream.of({
      timetables: timetablesFor,
      routes: Effect.map(loadNetwork, publicRoutes),
      stops: (_route, direction) =>
        Effect.gen(function* () {
          const current = yield* loadNetwork;
          const found = directionById(current, direction.id);
          if (!found)
            return yield* new UpstreamError({
              message: `unknown direction: ${direction.id}`,
            });
          return publicStops(current, found);
        }),
      geometry: (_route, direction) =>
        Effect.gen(function* () {
          const current = yield* loadNetwork;
          const found = directionById(current, direction.id);
          if (!found)
            return yield* new UpstreamError({
              message: `unknown direction: ${direction.id}`,
            });
          if (found.line) return lineGeoJson(found.line);
          if (found.line_url?.startsWith(GCS))
            return yield* fetchJson(http, found.line_url);
          return yield* new UpstreamError({
            message: `no geometry for direction: ${direction.id}`,
          });
        }),
      places: Effect.map(loadNetwork, publicPlaces),
      occasions,
      journey,
      departures,
      trips,
    });
  }),
);
