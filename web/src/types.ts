import type { FeatureCollection, Geometry } from "geojson";
import type { ReactNode } from "react";

export const LANGUAGES = [
  "en",
  "si",
  "ta",
  "hi",
  "ru",
  "zh",
  "de",
  "fr",
  "ja",
  "la",
] as const;
export type Language = (typeof LANGUAGES)[number];

export function isLanguage(value: string): value is Language {
  return (LANGUAGES as readonly string[]).includes(value);
}

export type NameLanguage = "en" | "si" | "ta";

export function nameLanguage(language: Language): NameLanguage {
  return language === "si" || language === "ta" ? language : "en";
}

export interface Direction {
  id: string;
  start_location: string;
  end_location: string;
  geojson_url: string;
}
export interface Route {
  id: string;
  code: string;
  name: string;
  color_hex?: string;
  directions: Direction[];
}
export interface Stop {
  id: string;
  stop_code: string;
  stop_name_en: string;
  stop_name_si: string;
  stop_name_tm: string;
  latitude: number;
  longitude: number;
  sequence_number?: number;
}
export interface StopService {
  route: string;
  towards?: string;
}
export interface CatalogStop extends Stop {
  ids: string[];
  routes: string[];
  towards?: string[];
  services?: StopService[];
  /** Each direction's own stop, where its buses really pull in. */
  platforms?: Stop[];
}
export interface Place {
  id: number;
  name: string;
  name_si: string;
  name_ta: string;
  category: string;
  walk_meters: number;
  stop_code: string;
  stop_id: string;
}
export function placeTitle(place: Place, language: Language): string {
  return (
    (nameLanguage(language) === "si"
      ? place.name_si
      : nameLanguage(language) === "ta"
        ? place.name_ta
        : place.name
    ).trim() || place.name
  );
}
export interface RouteStops {
  route_code: string;
  direction_id: string;
  direction_label: string;
  stops: Stop[];
}
/** The arrival-time model's estimate for a bus's next stops; times are epoch ms. */
export interface BusEta {
  bus_id: string;
  direction_id: string;
  from_order: number;
  reached_at: number;
  stops: {
    stop_id: string;
    stop_order: number;
    early: number;
    expected: number;
    late: number;
  }[];
}
export interface LiveBus {
  id?: string;
  lat: number;
  lng: number;
  route_code?: string;
  route_id?: string;
  direction_id?: string;
  registration_number?: string;
  heading?: number;
  current_capacity?: number;
  total_capacity?: number;
  timestamp?: number;
  speed?: number;
  trip_id?: string;
  gps_age_s?: number;
  accuracy?: number;
  speed_accuracy?: number;
  slot_id?: string;
  last_stop?: number;
  stop_id?: string;
  at_stop?: boolean;
}

export function busKey(bus: LiveBus): string {
  return bus.id ?? bus.registration_number ?? "";
}

const plate = (value: string) => value.replace(/[^\da-z]/gi, "").toUpperCase();

export function findLiveBus(
  buses: readonly LiveBus[],
  assigned: { id?: string; registration_number: string } | undefined,
): LiveBus | undefined {
  if (!assigned) return undefined;
  const wanted = plate(assigned.registration_number);
  return buses.find(
    (bus) =>
      (assigned.id && bus.id === assigned.id) ||
      (wanted !== "" &&
        bus.registration_number !== undefined &&
        plate(bus.registration_number) === wanted),
  );
}

// How soon before boarding a bus on the route counts as running this trip.
// Any earlier and it's most likely still finishing the previous run.
const ON_TRIP_LEAD_MS = 60 * 60_000;

// Any estimate at all beats the timetable here, live or not.
function bestKnownTime(stop: JourneyStop): number {
  return Date.parse(stop.estimated_time ?? stop.scheduled_time ?? "");
}

// A bus is assigned to a whole day of departures, so reporting live alone may mean it is on another route, heading the other way, or on an earlier run.
export function isOnRide(bus: LiveBus, ride: Ride, now: number): boolean {
  if (bus.route_code && bus.route_code !== ride.route.code) return false;
  if (bus.direction_id && bus.direction_id !== ride.direction_id) return false;
  const board = bestKnownTime(ride.board);
  const alight = bestKnownTime(ride.alight);
  if (Number.isFinite(board) && board - now > ON_TRIP_LEAD_MS) return false;
  if (Number.isFinite(alight) && now > alight) return false;
  return true;
}

export type Crowding = "roomy" | "filling" | "crowded";

interface Occupancy {
  current: number;
  total: number;
  percent: number;
  crowding: Crowding;
}

export function occupancy(bus: LiveBus): Occupancy | null {
  const current = bus.current_capacity;
  const total = bus.total_capacity;
  if (
    typeof current !== "number" ||
    typeof total !== "number" ||
    !Number.isFinite(current) ||
    !Number.isFinite(total) ||
    total <= 0
  )
    return null;
  const percent = Math.min(1, Math.max(0, current / total));
  // Total capacity counts standing room, so "filling up" starts around when
  // the seats run out.
  const crowding =
    percent >= 0.85 ? "crowded" : percent >= 0.55 ? "filling" : "roomy";
  return { current, total, percent, crowding };
}
export interface LiveFeed {
  success: boolean;
  timestamp: number;
  /** Milliseconds since the server received `timestamp`'s update. */
  age_ms?: number;
  buses: LiveBus[];
}
export type JourneyStop = Stop & {
  scheduled_time?: string;
  estimated_time?: string;
  time_status?: string;
};
export interface Ride {
  route: { code: string; name: string };
  direction_id: string;
  slot_id?: string;
  schedule_id?: string;
  end_location: string;
  bus?: { id?: string; registration_number: string };
  board: JourneyStop;
  alight: JourneyStop;
  stops?: JourneyStop[];
  travel_minutes?: number;
  trip_times?: (string | null)[];
}
export interface Move {
  from_stop: Stop;
  to_stop: Stop;
  estimated_minutes: number;
  distance_meters: number;
  depart_time: string;
  arrive_time: string;
}
export type Leg = { kind: "ride"; ride: Ride } | { kind: "move"; move: Move };
export interface JourneyOption {
  departure_time: string;
  arrival_time: string;
  total_minutes: number;
  rides: number;
  transfers: number;
  total_fare: {
    full_amount: number;
    half_amount: number;
    complete: boolean;
    category_assumed?: boolean;
  };
  legs: Leg[];
}
export interface JourneyPlan {
  from_stop: Stop;
  to_stop: Stop;
  date: string;
  queried_at: string;
  is_now: boolean;
  options: JourneyOption[];
  /** Later buses to take after missing an option, when not already in `options`. */
  fallbacks?: JourneyOption[];
  coverage?: { complete: boolean; missing_routes: string[] };
}
export interface StopDeparture {
  stop_id: string;
  stop_position: number;
  route_code: string;
  direction_id: string;
  end_location: string;
  slot_id: string;
  scheduled_time: string;
  bus?: { id?: string; registration_number: string };
}
export interface StopDepartures {
  date: string;
  queried_at: string;
  missing_routes: string[];
  departures: StopDeparture[];
}
export interface SlotTrips {
  date: string;
  direction_id: string;
  slot_id: string;
  trips: { times: (string | null)[] }[];
}
export type RouteGeometry = FeatureCollection<Geometry>;
export interface MapRoute {
  code: string;
  directionId?: string;
  color: string;
  geometry: RouteGeometry;
}
export function busDirection(
  route: Route | undefined,
  raw?: string,
): Direction | undefined {
  const directions = route?.directions ?? [];
  if (!raw) return undefined;
  const match = directions.find((item) => item.id === raw);
  if (match) return match;
  if (raw.toLowerCase() === "forward") return directions[0];
  if (raw.toLowerCase() === "reverse") return directions[1];
  const index = Number(raw);
  return Number.isInteger(index) ? directions[index] : undefined;
}

export function resolveBusDirectionId(
  route: Route | undefined,
  raw?: string,
): string | undefined {
  return (busDirection(route, raw) ?? route?.directions[0])?.id;
}
export interface RouteRef {
  routeCode: string;
  directionId?: string;
}
export interface MapViewProps {
  routes: MapRoute[];
  routeCatalog: Route[];
  routeLock?: RouteRef | null;
  emphasizeRoutes?: RouteRef[];
  stops: Stop[];
  buses: LiveBus[];
  from: Stop | null;
  to: Stop | null;
  selectedStop: Stop | null;
  selectedJourney: JourneyOption | null;
  selectedBus: LiveBus | null;
  followBus: boolean;
  language: Language;
  onStopSelect: (stop: Stop | null) => void;
  onBusSelect: (bus: LiveBus | null) => void;
  onFollowChange: (follow: boolean) => void;
  showLive: boolean;
  onShowLiveChange: (show: boolean) => void;
  insets?: { top: number; bottom: number };
  busOverlay?: ReactNode;
}

export function stopName(stop: Stop, language: Language): string {
  return (
    (nameLanguage(language) === "si"
      ? stop.stop_name_si
      : nameLanguage(language) === "ta"
        ? stop.stop_name_tm
        : stop.stop_name_en
    )?.trim() || stop.stop_name_en
  );
}
/** Upstream place names are sometimes all capitals ("COLOMBO FORT"). */
export function placeName(name: string): string {
  return name === name.toUpperCase()
    ? name.toLowerCase().replace(/\b\p{L}/gu, (letter) => letter.toUpperCase())
    : name;
}
export function nextDay(date: string): string {
  const day = new Date(`${date}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + 1);
  return day.toISOString().slice(0, 10);
}
export const COLOMBO_OFFSET_MS = 5.5 * 3600000;

export function colomboDate(now: number = Date.now()): string {
  return new Date(now + COLOMBO_OFFSET_MS).toISOString().slice(0, 10);
}
