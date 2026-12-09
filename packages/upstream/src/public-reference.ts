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
import { ReferenceUpstream, UpstreamError } from "./reference.js";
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
  planJourney,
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
      { readonly at: number; readonly value: PublicNetwork } | undefined;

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

    const journey = (fromStopId: string, toStopId: string, date: string) =>
      Effect.gen(function* () {
        const current = yield* loadNetwork;
        const codes = [...new Set(current.routes.map((route) => route.code))];
        const loaded = yield* Effect.forEach(
          codes,
          (code) =>
            loadTimetable(code, date).pipe(
              Effect.map((value) => [code, value] as const),
              Effect.catch((error) =>
                Effect.as(
                  Effect.logWarning(
                    "timetable unavailable",
                    code,
                    error.message,
                  ),
                  undefined,
                ),
              ),
            ),
          { concurrency: 4 },
        );
        const byDirection = new Map<string, Timetable>();
        for (const entry of loaded) {
          if (!entry) continue;
          for (const direction of entry[1].directions)
            byDirection.set(direction.direction_id, direction);
        }
        return planJourney({
          network: current,
          timetables: byDirection,
          fromStopId,
          toStopId,
          date,
          now: clock.currentTimeMillisUnsafe(),
        });
      });

    return ReferenceUpstream.of({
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
      journey: (fromStopId, toStopId, date) =>
        journey(fromStopId, toStopId, date),
    });
  }),
);
