import type { CatalogStop, Stop } from "../types";
import { distanceMeters } from "../api";

export type SlotName = "home" | "work";
export const SLOTS: readonly SlotName[] = ["home", "work"];

/** The boarding point a saved place uses, with where it was when saved. */
export interface SavedStop {
  id: string;
  code: string;
  name: string;
  latitude: number;
  longitude: number;
}

/** A stop on its own, a public place, or a private pin. Pins never leave the device. */
export type SavedTarget =
  | { kind: "stop"; stop: SavedStop }
  | {
      kind: "place";
      placeId: string;
      name: string;
      latitude: number;
      longitude: number;
      stop: SavedStop;
      stopFor?: "from" | "to";
    }
  | {
      kind: "pin";
      latitude: number;
      longitude: number;
      stop: SavedStop;
      /** Whether the stop was chosen for leaving here or for arriving. */
      stopFor?: "from" | "to";
    };

export interface SavedPlace {
  id: string;
  /** The rider's own name for it, if they gave one. */
  label: string;
  target: SavedTarget;
}

export interface SavedPlaces {
  version: 1;
  places: SavedPlace[];
  home: string | null;
  work: string | null;
  starred: string[];
}

type KeyValueStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export const SAVED_PLACES_KEY = "lmt-go:saved-places:v1";
export const LABEL_LIMIT = 40;
export const EMPTY_SAVED: SavedPlaces = {
  version: 1,
  places: [],
  home: null,
  work: null,
  starred: [],
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;
const isPoint = (value: Record<string, unknown>) =>
  Number.isFinite(value.latitude) && Number.isFinite(value.longitude);

function isSavedStop(value: unknown): value is SavedStop {
  return (
    isObject(value) &&
    typeof value.id === "string" &&
    typeof value.code === "string" &&
    typeof value.name === "string" &&
    isPoint(value)
  );
}

function isSavedPlace(value: unknown): value is SavedPlace {
  if (
    !isObject(value) ||
    typeof value.id !== "string" ||
    typeof value.label !== "string" ||
    !isObject(value.target) ||
    !isSavedStop(value.target.stop)
  )
    return false;
  const { target } = value;
  if (target.kind === "stop") return true;
  if (target.kind === "pin") return isPoint(target);
  return (
    target.kind === "place" &&
    typeof target.placeId === "string" &&
    typeof target.name === "string" &&
    isPoint(target)
  );
}

// localStorage can be missing or throw (private mode, blocked site data).
function defaultStore(): KeyValueStore | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

// A place with no star and no shortcut isn't reachable any more.
function tidy(saved: SavedPlaces): SavedPlaces {
  const known = new Set(saved.places.map((place) => place.id));
  const slot = (id: string | null) =>
    id !== null && known.has(id) ? id : null;
  const home = slot(saved.home);
  const work = slot(saved.work);
  const starred = [...new Set(saved.starred)].filter((id) => known.has(id));
  const used = new Set([home, work, ...starred]);
  return {
    version: 1,
    places: saved.places.filter((place) => used.has(place.id)),
    home,
    work,
    starred,
  };
}

export function loadSavedPlaces(
  store: KeyValueStore | null = defaultStore(),
): SavedPlaces {
  try {
    const parsed: unknown = JSON.parse(store?.getItem(SAVED_PLACES_KEY) ?? "");
    if (!isObject(parsed) || parsed.version !== 1) return EMPTY_SAVED;
    const id = (value: unknown) => (typeof value === "string" ? value : null);
    return tidy({
      version: 1,
      places: Array.isArray(parsed.places)
        ? parsed.places.filter(isSavedPlace)
        : [],
      home: id(parsed.home),
      work: id(parsed.work),
      starred: Array.isArray(parsed.starred)
        ? parsed.starred.filter((item) => typeof item === "string")
        : [],
    });
  } catch {
    return EMPTY_SAVED;
  }
}

/** False when the browser won't keep it, so it only lasts this visit. */
export function storeSavedPlaces(
  saved: SavedPlaces,
  store: KeyValueStore | null = defaultStore(),
): boolean {
  if (!store) return false;
  try {
    if (saved.places.length)
      store.setItem(SAVED_PLACES_KEY, JSON.stringify(saved));
    else store.removeItem(SAVED_PLACES_KEY);
    return true;
  } catch {
    return false;
  }
}

export function savedStop(stop: Stop): SavedStop {
  return {
    id: stop.id,
    code: stop.stop_code,
    name: stop.stop_name_en,
    latitude: stop.latitude,
    longitude: stop.longitude,
  };
}

export function sameTarget(a: SavedTarget, b: SavedTarget): boolean {
  if (a.kind === "stop" && b.kind === "stop") return a.stop.id === b.stop.id;
  if (a.kind === "place" && b.kind === "place") return a.placeId === b.placeId;
  return (
    a.kind === "pin" &&
    b.kind === "pin" &&
    a.latitude === b.latitude &&
    a.longitude === b.longitude
  );
}

export function findSaved(
  saved: SavedPlaces,
  target: SavedTarget,
): SavedPlace | undefined {
  return saved.places.find((place) => sameTarget(place.target, target));
}

function keep(
  saved: SavedPlaces,
  target: SavedTarget,
  label: string,
  newId: () => string,
): { saved: SavedPlaces; id: string } {
  const known = findSaved(saved, target);
  if (known) return { saved, id: known.id };
  const id = newId();
  return {
    saved: {
      ...saved,
      places: [...saved.places, { id, label: cleanLabel(label), target }],
    },
    id,
  };
}

export function cleanLabel(label: string): string {
  return label.trim().slice(0, LABEL_LIMIT);
}

const randomId = () => crypto.randomUUID();

export function addStar(
  saved: SavedPlaces,
  target: SavedTarget,
  label = "",
  newId: () => string = randomId,
): SavedPlaces {
  const kept = keep(saved, target, label, newId);
  return kept.saved.starred.includes(kept.id)
    ? kept.saved
    : { ...kept.saved, starred: [...kept.saved.starred, kept.id] };
}

export function removeStar(saved: SavedPlaces, id: string): SavedPlaces {
  return tidy({
    ...saved,
    starred: saved.starred.filter((item) => item !== id),
  });
}

/** Replacing Home or Work leaves a starred place that was there alone. */
export function fillSlot(
  saved: SavedPlaces,
  slot: SlotName,
  target: SavedTarget,
  newId: () => string = randomId,
): SavedPlaces {
  const kept = keep(saved, target, "", newId);
  return tidy({ ...kept.saved, [slot]: kept.id });
}

export function emptySlot(saved: SavedPlaces, slot: SlotName): SavedPlaces {
  return tidy({ ...saved, [slot]: null });
}

export function renamePlace(
  saved: SavedPlaces,
  id: string,
  label: string,
): SavedPlaces {
  return {
    ...saved,
    places: saved.places.map((place) =>
      place.id === id ? { ...place, label: cleanLabel(label) } : place,
    ),
  };
}

export function movePlace(
  saved: SavedPlaces,
  id: string,
  target: SavedTarget,
): SavedPlaces {
  return {
    ...saved,
    places: saved.places.map((place) =>
      place.id === id ? { ...place, target } : place,
    ),
  };
}

export function shiftStar(
  saved: SavedPlaces,
  id: string,
  step: 1 | -1,
): SavedPlaces {
  const at = saved.starred.indexOf(id);
  const next = at + step;
  if (at < 0 || next < 0 || next >= saved.starred.length) return saved;
  const starred = [...saved.starred];
  [starred[at], starred[next]] = [starred[next], starred[at]];
  return { ...saved, starred };
}

export function slotsUsing(saved: SavedPlaces, id: string): SlotName[] {
  return SLOTS.filter((slot) => saved[slot] === id);
}

export function deletePlace(saved: SavedPlaces, id: string): SavedPlaces {
  return tidy({
    ...saved,
    places: saved.places.filter((place) => place.id !== id),
  });
}

// A stop that has moved further than this may be on another road now.
const MOVED_METERS = 100;

export type ResolvedStop =
  | { status: "ready"; stop: CatalogStop }
  | { status: "review" };

/** The catalogue's entry for a saved stop. Retired or moved stops need the rider to look again. */
export function resolveStop(
  saved: SavedStop,
  stops: readonly CatalogStop[],
): ResolvedStop {
  const entry = stops.find((stop) => stop.ids.includes(saved.id));
  if (!entry) return { status: "review" };
  const platform =
    entry.platforms?.find((stop) => stop.id === saved.id) ?? entry;
  return distanceMeters(saved, platform) > MOVED_METERS
    ? { status: "review" }
    : { status: "ready", stop: { ...entry, ...platform } };
}
