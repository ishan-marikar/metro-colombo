import {
  useQueries,
  useQuery,
  type UseQueryResult,
} from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import { normalizeBuses } from "./live";
import type {
  BusEta,
  CatalogStop,
  JourneyPlan,
  LiveFeed,
  MapRoute,
  Place,
  Route,
  RouteGeometry,
  RouteStops,
  Stop,
  SlotTrips,
  StopDepartures,
} from "./types";
import { routeColor } from "./lib/routeColor";
import { mergePlans, type Doors } from "./lib/journeyTimes";
import type { Line } from "./lib/stopChoice";
import type { RideHistory } from "./lib/rideHistory";
import type { Occasion } from "./occasions/types";

const base = "/api";
const MINUTE_MS = 60_000;

export class ApiError extends Error {
  constructor(readonly status: number) {
    super(`Transit data unavailable (HTTP ${status})`);
    this.name = "ApiError";
  }
}

async function get<T>(path: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(`${base}${path}`, { signal });
  if (!response.ok) throw new ApiError(response.status);
  return response.json() as Promise<T>;
}

function routePath(
  code: string,
  resource: "stops" | "geometry",
  direction?: string,
): string {
  const path = `/routes/${encodeURIComponent(code)}/${resource}`;
  return direction === undefined
    ? path
    : `${path}?direction=${encodeURIComponent(direction)}`;
}

export function useRoutes() {
  return useQuery({
    queryKey: ["routes"],
    queryFn: async ({ signal }) =>
      (await get<{ routes: Route[] }>("/routes", signal)).routes,
    staleTime: 10 * MINUTE_MS,
  });
}

// The two platforms of one stop can sit on opposite sides of a junction, up
// to 1 km apart in the current data (Hekitta Junction holds the record).
const SAME_STOP_METERS = 1500;
const EARTH_RADIUS_METERS = 6371000;

type LatLng = Pick<Stop, "latitude" | "longitude">;

export function distanceMeters(a: LatLng, b: LatLng): number {
  const radians = Math.PI / 180;
  const lat = (b.latitude - a.latitude) * radians;
  const lng = (b.longitude - a.longitude) * radians;
  const h =
    Math.sin(lat / 2) ** 2 +
    Math.cos(a.latitude * radians) *
      Math.cos(b.latitude * radians) *
      Math.sin(lng / 2) ** 2;
  return EARTH_RADIUS_METERS * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

export function useStopCatalog(routes: Route[]) {
  // Upstream gives each stop a separate id and code per direction; same-named stops are merged only when close together, since plenty of places share a name.
  const combine = useCallback(
    (queries: UseQueryResult<RouteStops[]>[]) => {
      const byName = new Map<string, CatalogStop[]>();
      queries.forEach((query, index) =>
        query.data?.forEach((direction) => {
          const route = routes[index];
          const destination = route.directions.find(
            (item) => item.id === direction.direction_id,
          )?.end_location;
          direction.stops.forEach((stop) => {
            const name = stop.stop_name_en.trim().toLowerCase();
            if (!name) return;
            const sameName = byName.get(name) ?? [];
            const existing = sameName.find(
              (item) => distanceMeters(item, stop) <= SAME_STOP_METERS,
            );
            if (!existing) {
              sameName.push({
                ...stop,
                ids: [stop.id],
                platforms: [stop],
                routes: [route.code],
                towards: destination ? [destination] : [],
                services: [{ route: route.code, towards: destination }],
              });
              byName.set(name, sameName);
              return;
            }
            if (!existing.ids.includes(stop.id)) {
              existing.ids.push(stop.id);
              existing.platforms?.push(stop);
            }
            if (!existing.routes.includes(route.code))
              existing.routes.push(route.code);
            if (destination && !existing.towards?.includes(destination))
              existing.towards?.push(destination);
            if (
              !existing.services?.some(
                (item) =>
                  item.route === route.code && item.towards === destination,
              )
            )
              existing.services?.push({
                route: route.code,
                towards: destination,
              });
          });
        }),
      );
      const failed = queries.filter((query) => query.isError);
      const lines: Line[] = queries.flatMap((query, index) =>
        (query.data ?? []).map((direction) => ({
          route: routes[index].code,
          direction: direction.direction_id,
          towards:
            routes[index].directions.find(
              (item) => item.id === direction.direction_id,
            )?.end_location ?? "",
          stopIds: direction.stops.map((stop) => stop.id),
        })),
      );
      return {
        lines,
        stops: [...byName.values()]
          .flat()
          .sort((a, b) => a.stop_name_en.localeCompare(b.stop_name_en)),
        loading: queries.some((query) => query.isPending),
        errors: failed,
        refetch: () => failed.forEach((query) => void query.refetch()),
      };
    },
    [routes],
  );
  return useQueries({
    queries: routes.map((route) => ({
      queryKey: ["all-route-stops", route.code],
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        const data = await get<RouteStops | { directions: RouteStops[] }>(
          routePath(route.code, "stops"),
          signal,
        );
        return "directions" in data ? data.directions : [data];
      },
      staleTime: 30 * MINUTE_MS,
    })),
    combine,
  });
}

export function usePlaces() {
  return useQuery({
    queryKey: ["places"],
    queryFn: async ({ signal }) =>
      (await get<{ places: Place[] }>("/places", signal)).places,
    staleTime: 60 * MINUTE_MS,
  });
}

export function useOccasions() {
  return useQuery({
    queryKey: ["occasions"],
    queryFn: async ({ signal }) =>
      (await get<{ occasions: Occasion[] }>("/occasions", signal)).occasions,
    staleTime: 60 * MINUTE_MS,
    retry: 1,
  });
}

const DATA_HOST = "https://data.metro.manasa.ai";

export function useRideHistory(wanted: boolean) {
  return useQuery({
    queryKey: ["ride-history"],
    queryFn: async ({ signal }) => {
      const response = await fetch(`${DATA_HOST}/stats/rides.json`, { signal });
      if (!response.ok) throw new Error("No ride history");
      return (await response.json()) as RideHistory;
    },
    enabled: wanted,
    staleTime: 15 * MINUTE_MS,
    retry: false,
  });
}

export function useRouteStops(
  code: string | undefined,
  direction: string | undefined,
) {
  return useQuery({
    queryKey: ["route-stops", code, direction],
    queryFn: ({ signal }) =>
      get<RouteStops>(routePath(code!, "stops", direction!), signal),
    enabled: !!code && !!direction,
    staleTime: 30 * MINUTE_MS,
  });
}

export function useGeometry(
  code: string | undefined,
  direction: string | undefined,
) {
  return useQuery({
    queryKey: ["geometry", code, direction],
    queryFn: ({ signal }) =>
      get<RouteGeometry>(routePath(code!, "geometry", direction!), signal),
    enabled: !!code && !!direction,
    staleTime: 30 * MINUTE_MS,
  });
}

export function useAllRouteGeometries(routes: Route[]) {
  const specs = useMemo(
    () =>
      routes.flatMap((route) =>
        route.directions.map((direction) => ({ route, direction })),
      ),
    [routes],
  );
  return useQueries({
    queries: specs.map(({ route, direction }) => ({
      queryKey: ["geometry", route.code, direction.id],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        get<RouteGeometry>(
          routePath(route.code, "geometry", direction.id),
          signal,
        ),
      staleTime: 30 * MINUTE_MS,
      enabled: Boolean(route.code && direction.id),
    })),
    combine: (queries) => {
      const mapRoutes: MapRoute[] = [];
      specs.forEach((spec, index) => {
        const geometry = queries[index]?.data;
        if (!geometry) return;
        mapRoutes.push({
          code: spec.route.code,
          directionId: spec.direction.id,
          color: routeColor(spec.route.color_hex),
          geometry,
        });
      });
      return { mapRoutes, loading: queries.some((query) => query.isPending) };
    },
  });
}

export interface JourneyRequest {
  from: string;
  to: string;
  date: string;
  /** Colombo `HH:MM` to arrive by. */
  by?: string;
  /** The day's last journeys instead of the next ones. */
  last?: boolean;
}

function journeyPath({ from, to, date, by, last }: JourneyRequest): string {
  return `/journey?${new URLSearchParams({
    from,
    to,
    date,
    ...(by ? { arrive_by: by } : {}),
    ...(last ? { last: "1" } : {}),
  })}`;
}

/** A server from before these searches existed answers with the next buses instead. */
export function answersSearch(
  request: JourneyRequest,
  plan: JourneyPlan,
): JourneyPlan {
  if ((request.by || request.last) && !plan.coverage) throw new ApiError(503);
  return plan;
}

/** Several stop pairs searched side by side and read as one plan. */
export function useJourneys(requests: readonly JourneyRequest[], doors: Doors) {
  const combine = useCallback(
    (queries: UseQueryResult<JourneyPlan>[]) => {
      const plans = queries.flatMap((query) => query.data ?? []);
      const merged = mergePlans(plans, doors);
      const partial = plans.length > 0 && plans.length < queries.length;
      return {
        data:
          merged && partial
            ? {
                ...merged,
                coverage: {
                  missing_routes: merged.coverage?.missing_routes ?? [],
                  complete: false,
                },
              }
            : merged,
        isFetching: queries.some((query) => query.isFetching),
        error: plans.length
          ? null
          : (queries.find((query) => query.error)?.error ?? null),
        refetch: () =>
          Promise.all(queries.map((query) => query.refetch())).then(() => {}),
      };
    },
    [doors],
  );
  return useQueries({
    queries: requests.map((request) => ({
      queryKey: ["journey", request],
      queryFn: async ({ signal }: { signal: AbortSignal }) =>
        answersSearch(
          request,
          await get<JourneyPlan>(journeyPath(request), signal),
        ),
      staleTime: MINUTE_MS,
    })),
    combine,
  });
}

export function useDepartures(stopIds: readonly string[], date: string) {
  const stops = [...stopIds].sort().join(",");
  return useQuery({
    queryKey: ["departures", stops, date],
    queryFn: ({ signal }) =>
      get<StopDepartures>(
        `/departures?${new URLSearchParams({ stops, date })}`,
        signal,
      ),
    enabled: stops !== "",
    staleTime: MINUTE_MS,
    refetchInterval: MINUTE_MS,
    retry: 1,
  });
}

export function useSlotTrips(
  direction: string | undefined,
  slot: string | undefined,
  date: string,
) {
  return useQuery({
    queryKey: ["trips", direction, slot, date],
    queryFn: ({ signal }) =>
      get<SlotTrips>(
        `/trips?${new URLSearchParams({ direction: direction!, slot: slot!, date })}`,
        signal,
      ),
    enabled: !!direction && !!slot,
    staleTime: 5 * MINUTE_MS,
    retry: 1,
  });
}

const ETA_REFRESH_MS = 15_000;

export function useBusEta(busId: string | undefined) {
  return useQuery({
    queryKey: ["eta", busId],
    queryFn: ({ signal }) =>
      get<{ eta: BusEta | null }>(
        `/eta?${new URLSearchParams({ bus: busId! })}`,
        signal,
      ),
    enabled: !!busId,
    refetchInterval: ETA_REFRESH_MS,
    retry: 1,
  });
}

// Upstream sends the whole fleet in one go, roughly every 5 seconds.
const FEED_INTERVAL_MS = 5000;
// Lands the poll just after the update, allowing for network jitter.
const FEED_MARGIN_MS = 400;
const FEED_RETRY_MS = 1000;

export function nextLivePoll(feed: LiveFeed | undefined): number {
  const age = feed?.success ? feed.age_ms : undefined;
  // No timing to align to (old server, disconnected feed): plain interval.
  if (age === undefined || age > 2 * FEED_INTERVAL_MS) return FEED_INTERVAL_MS;
  // The update is a little late: check again shortly.
  if (age >= FEED_INTERVAL_MS) return FEED_RETRY_MS;
  return Math.max(FEED_RETRY_MS, FEED_INTERVAL_MS - age + FEED_MARGIN_MS);
}

export function useLive() {
  const query = useQuery({
    queryKey: ["live"],
    queryFn: ({ signal }) => get<LiveFeed>("/live", signal),
    refetchInterval: (query) => nextLivePoll(query.state.data),
    staleTime: 3000,
  });
  const data = useMemo(
    () =>
      query.data
        ? { ...query.data, buses: normalizeBuses(query.data.buses) }
        : query.data,
    [query.data],
  );
  return { ...query, data };
}
