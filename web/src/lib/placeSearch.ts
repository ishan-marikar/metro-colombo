import type { Language } from "../types";
import { nameLanguage } from "../types";
import { APPROACH_METERS, type Point } from "./walking";

export type EntranceEvidence = "mapped" | "inferred" | "point" | "none";

/** A public place from OpenStreetMap. `id` is its stable type and number, e.g. `w123`. */
export interface PublicPlace {
  id: string;
  kind: string;
  en: string;
  si: string;
  ta: string;
  aliases: string[];
  locality: string;
  latitude: number;
  longitude: number;
  evidence: EntranceEvidence;
  entrances: (Point & { name: string })[];
}

type PlaceRow = [
  id: string,
  kind: string,
  en: string,
  si: string,
  ta: string,
  aliases: string[],
  locality: string,
  lat: number,
  lng: number,
  evidence: EntranceEvidence,
  entrances: [lat: number, lng: number, name: string][],
];

export interface SearchFile {
  places: PlaceRow[];
}

export function decodePlaces(file: SearchFile): PublicPlace[] {
  return file.places.map(
    ([id, kind, en, si, ta, aliases, locality, lat, lng, evidence, doors]) => ({
      id,
      kind,
      en,
      si,
      ta,
      aliases,
      locality,
      latitude: lat / 1e5,
      longitude: lng / 1e5,
      evidence,
      entrances: doors.map(([doorLat, doorLng, name]) => ({
        latitude: doorLat / 1e5,
        longitude: doorLng / 1e5,
        name,
      })),
    }),
  );
}

export function publicPlaceName(place: PublicPlace, language: Language) {
  const key = nameLanguage(language);
  return (key === "en" ? place.en : place[key]) || place.en;
}

// An outline without a known way in only counts when a path passes right by it.
const OUTLINE_APPROACH_METERS = 30;

/** Where a walk to the place ends, and how far that may be from a mapped path. */
export function placeDoors(place: PublicPlace): {
  points: Point[];
  approach: number;
} {
  if (place.entrances.length)
    return { points: place.entrances, approach: APPROACH_METERS };
  return {
    points: [place],
    approach:
      place.evidence === "none" ? OUTLINE_APPROACH_METERS : APPROACH_METERS,
  };
}

export function normalizeQuery(text: string): string {
  return text
    .normalize("NFKC")
    .toLocaleLowerCase()
    .replace(/['’]/g, "")
    .replace(/[\s.,()\-/&]+/g, " ")
    .trim();
}

// Spellings riders mix up when writing Sinhala and Tamil names in English.
const SOUNDS: [RegExp, string][] = [
  [/(.)\1+/g, "$1"],
  [/th/g, "t"],
  [/dh/g, "d"],
  [/w/g, "v"],
  [/ph/g, "f"],
  [/[sc]h/g, "s"],
  [/bh/g, "b"],
  [/kh/g, "k"],
  [/y\b/g, "i"],
  [/(.)\1+/g, "$1"],
];

export function soundKey(text: string): string {
  return SOUNDS.reduce(
    (key, [pattern, replacement]) => key.replace(pattern, replacement),
    normalizeQuery(text),
  );
}

function oneTypo(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let start = 0;
  while (start < a.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  return endA - start <= 1 && endB - start <= 1;
}

const FUZZY_MIN_LENGTH = 5;

/** Lower is better; null doesn't match. */
export function matchRank(
  query: string,
  names: readonly string[],
): number | null {
  const wanted = normalizeQuery(query);
  if (!wanted) return null;
  const sound = soundKey(query);
  let best: number | null = null;
  const offer = (rank: number) => {
    if (best === null || rank < best) best = rank;
  };
  for (const name of names) {
    const known = normalizeQuery(name);
    if (!known) continue;
    if (known === wanted) return 0;
    if (known.startsWith(wanted)) offer(1);
    else if (` ${known}`.includes(` ${wanted}`)) offer(2);
    else {
      if (sound.length >= 3 && soundKey(name).includes(sound)) offer(4);
      else if (
        wanted.length >= FUZZY_MIN_LENGTH &&
        known.split(" ").some((word) => oneTypo(word, wanted))
      )
        offer(5);
    }
  }
  // Words may be spread over a place's names, as when a query mixes scripts.
  const words = wanted.split(" ");
  if ((best === null || best > 3) && words.length > 1) {
    const all = names.map(normalizeQuery).join(" ");
    if (words.every((word) => all.includes(word))) offer(3);
  }
  return best;
}

// Between equally good matches, places people travel to come before buildings.
const KIND_ORDER = [
  "hospital",
  "station",
  "area",
  "school",
  "market",
  "mall",
  "service",
  "landmark",
  "worship",
  "office",
  "building",
];

export function searchPlaces(
  places: readonly PublicPlace[],
  query: string,
  limit = 8,
): PublicPlace[] {
  return places
    .flatMap((place) => {
      const rank = matchRank(query, [
        place.en,
        place.si,
        place.ta,
        ...place.aliases,
      ]);
      return rank === null ? [] : [{ place, rank }];
    })
    .sort(
      (a, b) =>
        a.rank - b.rank ||
        KIND_ORDER.indexOf(a.place.kind) - KIND_ORDER.indexOf(b.place.kind) ||
        a.place.en.length - b.place.en.length ||
        a.place.id.localeCompare(b.place.id),
    )
    .slice(0, limit)
    .map(({ place }) => place);
}
