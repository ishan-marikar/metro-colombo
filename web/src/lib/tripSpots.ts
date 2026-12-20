import type { Spot } from "./spot";

export interface TripSpots {
  from: Spot | null;
  to: Spot | null;
}

type KeyValueStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type Trip = { from: string; to: string };

const KEY = "lmt-go:trip-places:v1";

// The link only carries bus stops, so the places behind them wait here for a reload.
function tabStore(): KeyValueStore | null {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
}

const tripKey = ({ from, to }: Trip) => `${from}|${to}`;

function isSpot(value: unknown): value is Spot {
  if (typeof value !== "object" || value === null) return false;
  const spot = value as Record<string, unknown>;
  return (
    typeof spot.name === "string" &&
    Number.isFinite(spot.latitude) &&
    Number.isFinite(spot.longitude) &&
    (spot.kind === "pin" ||
      (spot.kind === "place" && typeof spot.placeId === "string"))
  );
}

export function clearTripSpots(store: KeyValueStore | null = tabStore()) {
  try {
    store?.removeItem(KEY);
  } catch {
    // Nothing was kept.
  }
}

export function storeTripSpots(
  trip: Trip,
  spots: TripSpots,
  store: KeyValueStore | null = tabStore(),
) {
  if (!spots.from && !spots.to) return clearTripSpots(store);
  try {
    store?.setItem(KEY, JSON.stringify({ trip: tripKey(trip), ...spots }));
  } catch {
    // The trip still works until the page is reloaded.
  }
}

export function loadTripSpots(
  trip: Trip | null,
  store: KeyValueStore | null = tabStore(),
): TripSpots | null {
  if (!trip) return null;
  try {
    const kept = JSON.parse(store?.getItem(KEY) ?? "null") as
      | (Partial<TripSpots> & { trip?: string })
      | null;
    if (kept?.trip !== tripKey(trip)) return null;
    const from = isSpot(kept.from) ? kept.from : null;
    const to = isSpot(kept.to) ? kept.to : null;
    return from || to ? { from, to } : null;
  } catch {
    return null;
  }
}
