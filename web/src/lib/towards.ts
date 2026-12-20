const same = (a: string, b: string) =>
  a.trim().toLocaleLowerCase() === b.trim().toLocaleLowerCase();

/** Where a stop's buses go, without repeats or the stop itself. */
export function towardsPlaces(places: readonly string[], own = ""): string[] {
  const kept: string[] = [];
  for (const place of places) {
    if (!place.trim() || same(place, own)) continue;
    if (!kept.some((other) => same(other, place))) kept.push(place);
  }
  return kept;
}
