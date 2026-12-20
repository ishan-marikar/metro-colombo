import { useQuery } from "@tanstack/react-query";
import { decodePlaces, type SearchFile } from "../lib/placeSearch";
import { decodeWalkGraph, type WalkFile } from "../lib/walking";

interface PlaceManifest {
  schema: number;
  files: Record<"search" | "walk", { path: string }>;
}

async function load<T>(path: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(`/osm/${path}`, { signal });
  if (!response.ok) throw new Error(`Place data unavailable: ${path}`);
  return response.json() as Promise<T>;
}

// Searched and walked on the device, so nothing typed or pinned is sent anywhere.
async function loadIndex(signal: AbortSignal) {
  const manifest = await load<PlaceManifest>("manifest.json", signal);
  if (manifest.schema !== 1) throw new Error("Unknown place data version");
  const [search, walk] = await Promise.all([
    load<SearchFile>(manifest.files.search.path, signal),
    load<WalkFile>(manifest.files.walk.path, signal),
  ]);
  return { places: decodePlaces(search), graph: decodeWalkGraph(walk) };
}

export type PlaceIndex = Awaited<ReturnType<typeof loadIndex>>;

export function usePlaceIndex(wanted: boolean): PlaceIndex | null {
  const { data } = useQuery({
    queryKey: ["place-index"],
    queryFn: ({ signal }) => loadIndex(signal),
    enabled: wanted,
    staleTime: Infinity,
    gcTime: Infinity,
    structuralSharing: false,
    retry: 1,
  });
  return data ?? null;
}
