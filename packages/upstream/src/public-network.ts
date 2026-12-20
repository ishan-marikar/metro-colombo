import { Effect, Schema } from "effect";
import type { HttpClient } from "effect/http";
import { type S } from "@metro/core";
import { decodeWith, fetchJson } from "./http-json.js";
import type { UpstreamError } from "./reference.js";

const Category = Schema.Struct({ id: Schema.String, name: Schema.String });
const PublicRoute = Schema.Struct({
  id: Schema.String,
  code: Schema.String,
  name: Schema.String,
  colour: Schema.optional(Schema.NullOr(Schema.String)),
  directions: Schema.Array(Schema.String),
});
const PublicStop = Schema.Struct({
  id: Schema.String,
  code: Schema.String,
  name_en: Schema.String,
  name_si: Schema.String,
  name_ta: Schema.String,
  lat: Schema.Number,
  lon: Schema.Number,
  place_key: Schema.optional(Schema.NullOr(Schema.String)),
  place_name: Schema.optional(Schema.NullOr(Schema.String)),
  active: Schema.Boolean,
});
const PublicPlace = Schema.Struct({
  key: Schema.String,
  name: Schema.String,
  name_si: Schema.String,
  name_ta: Schema.String,
  lat: Schema.Number,
  lon: Schema.Number,
  stops: Schema.Array(Schema.Number),
  routes: Schema.Array(Schema.String),
});
const Fare = Schema.Struct({
  category_id: Schema.String,
  priced: Schema.Number,
  // Upstream sends null for a stop pair it hasn't priced.
  full: Schema.Array(Schema.NullOr(Schema.Number)),
  half: Schema.optional(Schema.Array(Schema.NullOr(Schema.Number))),
});
const PublicDirection = Schema.Struct({
  id: Schema.String,
  route_id: Schema.String,
  route_code: Schema.String,
  kind: Schema.String,
  is_return: Schema.Boolean,
  start: Schema.String,
  end: Schema.String,
  stops: Schema.Array(Schema.Number),
  distances_m: Schema.Array(Schema.Number),
  length_m: Schema.Number,
  line: Schema.optional(Schema.NullOr(Schema.String)),
  line_url: Schema.optional(Schema.NullOr(Schema.String)),
  fares: Schema.optional(Schema.Array(Fare)),
});
const Network = Schema.Struct({
  version: Schema.String,
  fare_date: Schema.String,
  categories: Schema.Array(Category),
  routes: Schema.Array(PublicRoute),
  stops: Schema.Array(PublicStop),
  places: Schema.Array(PublicPlace),
  directions: Schema.Array(PublicDirection),
});
export const PublicNetworkResponse = Schema.Struct({ data: Network });
export type PublicNetwork = Schema.Schema.Type<typeof Network>;
export type PublicDirection = Schema.Schema.Type<typeof PublicDirection>;
export type PublicStop = Schema.Schema.Type<typeof PublicStop>;

export const fetchPublicNetwork = (
  http: HttpClient.HttpClient,
  apiBase: string,
  headers: Readonly<Record<string, string>> = {},
) =>
  fetchJson(http, `${apiBase}/public/network`, { headers }).pipe(
    Effect.flatMap(decodeWith(PublicNetworkResponse)),
    Effect.map((body) => body.data),
  );

// Google polyline6: 1e6 for the public API, 1e5 for the older bundled format.
export const decodePolyline = (value: string, precision = 1e6) => {
  const points: Array<[number, number]> = [];
  let index = 0;
  let lat = 0;
  let lng = 0;
  while (index < value.length) {
    for (const axis of [0, 1] as const) {
      let shift = 0;
      let result = 0;
      while (true) {
        const code = value.charCodeAt(index++) - 63;
        if (code < 0) throw new Error("invalid polyline");
        result |= (code & 0x1f) << shift;
        shift += 5;
        if (code < 0x20) break;
      }
      const delta = result & 1 ? ~(result >> 1) : result >> 1;
      if (axis === 0) lat += delta;
      else lng += delta;
    }
    points.push([lng / precision, lat / precision]);
  }
  return points;
};

export const lineGeoJson = (line: string) => ({
  type: "FeatureCollection" as const,
  features: [
    {
      type: "Feature" as const,
      properties: {},
      geometry: {
        type: "LineString" as const,
        coordinates: decodePolyline(line),
      },
    },
  ],
});

const baseDirections = (network: PublicNetwork, routeId: string) => {
  const all = network.directions.filter(
    (direction) => direction.route_id === routeId,
  );
  const base = all.filter((direction) => direction.kind === "base");
  return base.length ? base : all;
};

export const publicRoutes = (network: PublicNetwork): ReadonlyArray<S.Route> =>
  network.routes
    .map((route) => {
      const directions = baseDirections(network, route.id);
      return {
        code: route.code,
        id: route.id,
        name: route.name,
        status: "active",
        is_favorite: false,
        ...(route.colour ? { color_hex: route.colour } : {}),
        directions: directions.map((direction) => ({
          id: direction.id,
          start_location: direction.start,
          end_location: direction.end,
          status: "active",
          geojson_url: direction.line_url ?? "",
        })),
      };
    })
    .filter((route) => route.directions.length > 0);

export const directionById = (
  network: PublicNetwork,
  directionId: string,
): PublicDirection | undefined =>
  network.directions.find((direction) => direction.id === directionId);

export const stopByIndex = (
  network: PublicNetwork,
  index: number,
  sequence: number,
): S.Stop | undefined => {
  const stop = network.stops[index];
  return stop
    ? {
        id: stop.id,
        stop_code: stop.code,
        stop_name_en: stop.name_en.trim(),
        stop_name_si: stop.name_si.trim(),
        stop_name_tm: stop.name_ta.trim(),
        sequence_number: sequence,
        latitude: stop.lat,
        longitude: stop.lon,
        status: stop.active ? "active" : "inactive",
      }
    : undefined;
};

export const publicStops = (
  network: PublicNetwork,
  direction: PublicDirection,
): ReadonlyArray<S.Stop> =>
  direction.stops.flatMap((index, position) => {
    const stop = stopByIndex(network, index, position + 1);
    return stop ? [stop] : [];
  });

const EARTH_RADIUS_METERS = 6_371_000;
const radians = Math.PI / 180;
export const distanceMeters = (
  a: { readonly lat: number; readonly lon: number },
  b: { readonly lat: number; readonly lon: number },
) => {
  const dLat = (b.lat - a.lat) * radians;
  const dLon = (b.lon - a.lon) * radians;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * radians) *
      Math.cos(b.lat * radians) *
      Math.sin(dLon / 2) ** 2;
  return EARTH_RADIUS_METERS * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
};

export const publicPlaces = (network: PublicNetwork): ReadonlyArray<S.Place> =>
  network.places.flatMap((place, index) => {
    const nearest = place.stops
      .map((stopIndex) => network.stops[stopIndex])
      .filter((stop): stop is PublicStop => stop !== undefined)
      .sort(
        (a, b) =>
          distanceMeters(
            { lat: place.lat, lon: place.lon },
            { lat: a.lat, lon: a.lon },
          ) -
          distanceMeters(
            { lat: place.lat, lon: place.lon },
            { lat: b.lat, lon: b.lon },
          ),
      )[0];
    if (!nearest) return [];
    return [
      {
        id: index + 1,
        name: place.name.trim() || place.key,
        name_si: place.name_si,
        name_ta: place.name_ta,
        category: "Place",
        walk_meters: Math.round(
          distanceMeters(
            { lat: place.lat, lon: place.lon },
            { lat: nearest.lat, lon: nearest.lon },
          ),
        ),
        stop_code: nearest.code,
        stop_id: nearest.id,
      },
    ];
  });

export const publicRouteCodes = (network: PublicNetwork) =>
  network.routes.map((route) => ({ id: route.id, code: route.code }));

export const metroBusCategory = (network: PublicNetwork) =>
  network.categories.find((category) => category.name === "Metro Bus")?.id ??
  network.categories[0]?.id;

export const fareBetween = (
  direction: PublicDirection,
  categoryId: string,
  from: number,
  to: number,
): number | undefined => {
  if (from < 0 || to <= from || to >= direction.stops.length) return undefined;
  const n = direction.stops.length;
  const value = direction.fares?.find((fare) => fare.category_id === categoryId)
    ?.full[from * n - (from * (from + 1)) / 2 + (to - from - 1)];
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
};

export type PublicNetworkError = UpstreamError;
