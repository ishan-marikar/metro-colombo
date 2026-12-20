export type Candidate = {
  readonly departure: number;
  readonly arrival: number;
  readonly transfers: number;
  readonly walkMinutes: number;
  readonly fare: number;
  readonly routes: ReadonlyArray<string>;
  readonly boardStop: number;
  /** One id per vehicle run, in riding order. */
  readonly trips: ReadonlyArray<string>;
};

export type Search =
  | { readonly kind: "earliest" }
  | { readonly kind: "arriveBy"; readonly deadline: number }
  | { readonly kind: "last" };

const MAX_OPTIONS = 8;
const MAX_LATER_OPTIONS = 3;

const keyOf = (candidate: Candidate) =>
  `${candidate.departure}|${candidate.arrival}|${candidate.routes.join("+")}`;

const unique = <C extends Candidate>(candidates: ReadonlyArray<C>) => {
  const seen = new Map<string, C>();
  for (const candidate of candidates) {
    const key = keyOf(candidate);
    if (!seen.has(key)) seen.set(key, candidate);
  }
  return [...seen.values()];
};

const byArrival = (a: Candidate, b: Candidate) =>
  a.arrival - b.arrival ||
  a.transfers - b.transfers ||
  a.walkMinutes - b.walkMinutes ||
  a.departure - b.departure;

const byLatestStart = (a: Candidate, b: Candidate) =>
  b.departure - a.departure ||
  a.transfers - b.transfers ||
  a.walkMinutes - b.walkMinutes ||
  a.arrival - b.arrival;

const bestPerFirstTrip = <C extends Candidate>(
  candidates: ReadonlyArray<C>,
) => {
  const best = new Map<string, C>();
  for (const candidate of candidates) {
    const first = candidate.trips[0] ?? "";
    const known = best.get(first);
    if (!known || byArrival(candidate, known) < 0) best.set(first, candidate);
  }
  return [...best.values()];
};

// Another change on the missed bus doesn't help, so only other runs from the same stop count.
export const afterMissing = <C extends Candidate>(
  missed: C,
  candidates: ReadonlyArray<C>,
): C | undefined =>
  candidates
    .filter(
      (candidate) =>
        candidate.boardStop === missed.boardStop &&
        candidate.departure > missed.departure &&
        !candidate.trips.includes(missed.trips[0] ?? ""),
    )
    .sort(byArrival)[0];

export const selectCandidates = <C extends Candidate>(
  candidates: ReadonlyArray<C>,
  search: Search,
) => {
  const all = unique(candidates);
  let options: ReadonlyArray<C>;
  let complete: boolean;
  if (search.kind === "arriveBy") {
    const onTime = bestPerFirstTrip(
      all.filter((candidate) => candidate.arrival <= search.deadline),
    ).sort(byLatestStart);
    const started = new Set(onTime.map((candidate) => candidate.trips[0]));
    const later = bestPerFirstTrip(
      all.filter(
        (candidate) =>
          candidate.arrival > search.deadline &&
          !started.has(candidate.trips[0]),
      ),
    ).sort(byArrival);
    options = [
      ...onTime.slice(0, MAX_OPTIONS - MAX_LATER_OPTIONS),
      ...later.slice(0, MAX_LATER_OPTIONS),
    ];
    complete = options.length === onTime.length + later.length;
  } else if (search.kind === "last") {
    const latest = bestPerFirstTrip(all).sort(byLatestStart);
    options = latest.slice(0, MAX_OPTIONS);
    complete = options.length === latest.length;
  } else {
    options = [...all]
      .sort((a, b) => a.arrival - b.arrival || a.fare - b.fare)
      .slice(0, MAX_OPTIONS);
    complete = options.length === all.length;
  }
  const shown = new Set(options.map(keyOf));
  const fallbacks = options.flatMap((option) => {
    const next = afterMissing(option, candidates);
    return next && !shown.has(keyOf(next)) ? [next] : [];
  });
  return { options, fallbacks: unique(fallbacks), complete };
};
