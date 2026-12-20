import { useLingui } from "@lingui/react/macro";
import { daysAhead, track } from "../lib/analytics";
import { useEffect, useMemo, useRef, useState } from "react";
import { distanceMeters, useJourneys, type JourneyRequest } from "../api";
import {
  decodeTripRequest,
  encodeTripRequest,
  decodeTrackedRide,
  matchingTrackedRide,
} from "../lib/tracking";
import { useSearchParam } from "../useSearchParam";
import { distanceLabel } from "../i18n";
import { useLanguage } from "../lib/language";
import {
  addRecentTrip,
  clearRecentTrips,
  findStop,
  loadRecentTrips,
  recentStop,
  recentStops,
  saveRecentTrips,
  type RecentTrip,
} from "../lib/recentTrips";
import { shiftClock, type Doors } from "../lib/journeyTimes";
import {
  pickedStop,
  spotAccess,
  stopAt,
  type Spot,
  type StopOption,
} from "../lib/spot";
import { stopPairs, type Line, type StopPair } from "../lib/stopChoice";
import type { PlaceIndex } from "./usePlaceIndex";
import {
  COLOMBO_OFFSET_MS,
  colomboDate,
  nextDay,
  stopName,
  type CatalogStop,
  type JourneyOption,
} from "../types";
import { useSearchFlag } from "../useSearchFlag";

type LocationNote =
  | { kind: "nearest"; stop: CatalogStop; meters: number }
  | { kind: "unsupported" | "failed" }
  | null;

type Position = { latitude: number; longitude: number };

const NEARBY_COUNT = 3;

const stopEntry = (stops: readonly CatalogStop[], stop: CatalogStop) =>
  stops.find((entry) => entry.ids.includes(stop.id)) ?? stop;

/** True only when location is already allowed, so asking won't prompt. */
async function locationGranted(): Promise<boolean> {
  try {
    const status = await navigator.permissions?.query({ name: "geolocation" });
    return status?.state === "granted";
  } catch {
    return false;
  }
}

export type TimeMode = "next" | "arrive" | "last";

const NO_REQUESTS: JourneyRequest[] = [];
const MORNING_ARRIVAL = "08:30";

// Within the next couple of hours today, and a working morning on any other day.
function suggestedArrival(date: string): string {
  const now = Date.now();
  if (date !== colomboDate(now)) return MORNING_ARRIVAL;
  const half = 30 * 60_000;
  const soon = Math.ceil((now + COLOMBO_OFFSET_MS + 2 * half) / half) * half;
  return new Date(soon).toISOString().slice(11, 16);
}

const platformsOf = (stops: readonly CatalogStop[]) =>
  stops.flatMap((stop) => stop.platforms ?? [stop]);

export function useTrip(
  stops: CatalogStop[],
  lines: readonly Line[],
  index: PlaceIndex | null,
) {
  const { t, i18n } = useLingui();
  const { language } = useLanguage();
  const [from, setFrom] = useState<CatalogStop | null>(null);
  const [to, setTo] = useState<CatalogStop | null>(null);
  const [fromSpot, setFromSpot] = useState<Spot | null>(null);
  const [toSpot, setToSpot] = useState<Spot | null>(null);
  // A stop id picked over the suggested ones, empty to compare them all.
  const [fromChoice, setFromPick] = useState<string | null>(null);
  const [toChoice, setToPick] = useState<string | null>(null);
  const [extraPairs, setExtraPairs] = useState<{
    for: string;
    pairs: StopPair[];
  } | null>(null);
  const [timeMode, setTimeMode] = useState<TimeMode>("next");
  const [arriveBy, setArriveBy] = useState("");
  const [date, setDate] = useState(colomboDate);
  const [searchRequest, setSearchRequest] = useSearchParam("journey");
  const [searchRide] = useSearchParam("ride");
  const request = useMemo(
    () => decodeTripRequest(searchRequest),
    [searchRequest],
  );
  const [selectedJourney, setSelectedJourney] = useState<JourneyOption | null>(
    null,
  );
  const [tripOpen, setTripOpen] = useSearchFlag("trip");
  const [locationBusy, setLocationBusy] = useState(false);
  // Kept as data so the message follows a language change.
  const [locationNote, setLocationNote] = useState<LocationNote>(null);
  const [here, setHere] = useState<Position | null>(null);
  const [recentTrips, setRecentTrips] = useState(() => loadRecentTrips());
  const platforms = useMemo(() => platformsOf(stops), [stops]);
  const access = (spot: Spot | null, end: "from" | "to") =>
    spot &&
    spotAccess(
      spot,
      end,
      platforms,
      lines,
      index?.graph ?? null,
      spot.kind === "place"
        ? index?.places.find((place) => place.id === spot.placeId)
        : undefined,
    );
  const fromAccess = useMemo(
    () => access(fromSpot, "from"),
    [fromSpot, platforms, lines, index],
  );
  const toAccess = useMemo(
    () => access(toSpot, "to"),
    [toSpot, platforms, lines, index],
  );
  const fromPick = pickedStop(fromAccess, fromChoice, fromSpot);
  const toPick = pickedStop(toAccess, toChoice, toSpot);
  const doors = useMemo<Doors>(
    () => ({ from: fromAccess?.door, to: toAccess?.door }),
    [fromAccess, toAccess],
  );
  const requests = useMemo(() => {
    if (!request) return NO_REQUESTS;
    const extra =
      extraPairs && extraPairs.for === `${request.from}|${request.to}`
        ? extraPairs.pairs
        : [];
    return [{ from: request.from, to: request.to }, ...extra].map((pair) => {
      const stop = platforms.find((item) => item.id === pair.to);
      const walk = request.by && stop ? doors.to?.minutes(stop) : null;
      return {
        ...request,
        ...pair,
        ...(request.by ? { by: shiftClock(request.by, walk ?? 0) } : {}),
      };
    });
  }, [request, extraPairs, platforms, doors]);
  const journey = useJourneys(requests, doors);
  useEffect(() => {
    if (!request) return;
    setFrom(stopAt(stops, request.from) ?? null);
    setTo(stopAt(stops, request.to) ?? null);
    setDate(request.date);
    setTimeMode(request.by ? "arrive" : request.last ? "last" : "next");
    if (request.by) setArriveBy(request.by);
  }, [request, stops]);
  useEffect(() => {
    const saved = decodeTrackedRide(searchRide);
    if (saved && journey.data)
      setSelectedJourney(
        matchingTrackedRide(journey.data, saved)?.option ?? null,
      );
  }, [searchRide, journey.data]);
  // One results event per search, not per refetch.
  const reported = useRef<string | null>(null);
  useEffect(() => {
    const plan = journey.data;
    if (!plan || !request) return;
    const key = encodeTripRequest(request);
    if (reported.current === key) return;
    reported.current = key;
    track("trip_results", {
      options: plan.options.length,
      days_ahead: daysAhead(request.date, colomboDate()),
    });
  }, [journey.data, request]);
  // Read when a location lookup finishes, after the closure that started it.
  const latest = useRef({ from, stops, request });
  useEffect(() => {
    latest.current = { from, stops, request };
  });

  // Stops that stand for a place or pin, or came from the address, where that isn't known.
  const hiddenStops = useRef(
    new Set<string>(request ? [request.from, request.to] : []),
  );
  const isHidden = (stop: CatalogStop) =>
    stop.ids.some((id) => hiddenStops.current.has(id));
  const pickedOpenly = (stop: CatalogStop | null) => {
    const wasHidden = recentTrips.some((trip) =>
      [trip.from, trip.to].some(
        (recent) => recent.hidden && findStop(stops, recent)?.id === stop?.id,
      ),
    );
    if (!wasHidden) stop?.ids.forEach((id) => hiddenStops.current.delete(id));
  };

  const showResults = tripOpen && request !== null;
  useEffect(() => {
    if (tripOpen && !request) setTripOpen(false);
  }, [tripOpen, request, setTripOpen]);

  const clearJourney = () => {
    void setSearchRequest(null);
    setSelectedJourney(null);
  };
  const changeFrom = (stop: CatalogStop | null, spot: Spot | null = null) => {
    if (!spot) pickedOpenly(stop);
    setFrom(stop);
    setFromSpot(spot);
    setFromPick(null);
    clearJourney();
    setLocationNote(null);
  };
  const changeTo = (stop: CatalogStop | null, spot: Spot | null = null) => {
    if (!spot) pickedOpenly(stop);
    setTo(stop);
    setToSpot(spot);
    setToPick(null);
    clearJourney();
  };
  const changeEnd = (
    end: "from" | "to",
    stop: CatalogStop | null,
    spot: Spot | null = null,
  ) => (end === "from" ? changeFrom : changeTo)(stop, spot);
  // An empty id goes back to comparing the suggested stops.
  const pickStop = (end: "from" | "to", id: string) => {
    const options = (end === "from" ? fromAccess : toAccess)?.options ?? [];
    const stop = stopAt(stops, id || (options[0]?.stop.id ?? ""));
    if (!stop) return;
    if (end === "from") {
      setFrom(stop);
      setFromPick(id);
    } else {
      setTo(stop);
      setToPick(id);
    }
    clearJourney();
  };
  const optionsFor = (spot: Spot, end: "from" | "to") =>
    access(spot, end)?.options ?? [];
  /** The stop to stand for a place or pin until a search compares them. */
  const nearestFor = (spot: Spot, end: "from" | "to") => {
    const nearest = optionsFor(spot, end)[0]?.stop;
    return nearest ? stopAt(stops, nearest.id) : undefined;
  };
  const swap = () => {
    setFrom(to);
    setTo(from);
    setFromSpot(toSpot);
    setToSpot(fromSpot);
    setFromPick(null);
    setToPick(null);
    clearJourney();
    setLocationNote(null);
  };
  const changeDate = (next: string) => {
    setDate(next);
    clearJourney();
  };
  const changeTimeMode = (mode: TimeMode) => {
    setTimeMode(mode);
    if (mode === "arrive" && !arriveBy) setArriveBy(suggestedArrival(date));
    clearJourney();
  };
  const changeArriveBy = (time: string) => {
    setArriveBy(time);
    clearJourney();
  };

  const ends = (
    stop: CatalogStop,
    options: readonly StopOption[] | undefined,
    pick: string | null,
  ) =>
    options?.length && !pick
      ? options.map((option) => ({
          id: option.stop.id,
          meters: option.meters,
        }))
      : pick
        ? [{ id: pick, meters: 0 }]
        : stop.ids.map((id) => ({ id, meters: 0 }));

  const invalidSameStop = !!from && from.id === to?.id;
  const search = async (
    start: CatalogStop | null,
    end: CatalogStop | null,
    source: "form" | "recent" | "return" | "stop" = "form",
  ) => {
    if (journey.isFetching) return;
    if (!start || !end || start.id === end.id) return;
    // A tab left open overnight still holds yesterday's date.
    const day = date < colomboDate() ? colomboDate() : date;
    if (start.id !== from?.id) setLocationNote(null);
    const keepFrom = start === from ? fromSpot : null;
    const keepTo = end === to ? toSpot : null;
    const [first = { from: start.id, to: end.id }, ...others] =
      keepFrom || keepTo
        ? stopPairs(
            ends(
              start,
              keepFrom ? fromAccess?.options : undefined,
              keepFrom && fromPick,
            ),
            ends(end, keepTo ? toAccess?.options : undefined, keepTo && toPick),
            lines,
          )
        : [];
    const place = (stop: CatalogStop, spot: Spot | null, id: string) => {
      if (spot)
        [id, ...stop.ids].forEach((hide) => hiddenStops.current.add(hide));
      return isHidden(stop);
    };
    const hideFrom = place(start, keepFrom, first.from);
    const hideTo = place(end, keepTo, first.to);
    setFrom(start);
    setTo(end);
    setFromSpot(keepFrom);
    setToSpot(keepTo);
    setExtraPairs({ for: `${first.from}|${first.to}`, pairs: others });
    setDate(day);
    setSelectedJourney(null);
    await setSearchRequest(
      encodeTripRequest({
        ...first,
        date: day,
        ...(timeMode === "arrive" && arriveBy ? { by: arriveBy } : {}),
        ...(timeMode === "last" ? { last: true } : {}),
      }),
    );
    setTripOpen(true);
    track("search_trip", {
      from_stop: hideFrom ? "place" : start.stop_code,
      to_stop: hideTo ? "place" : end.stop_code,
      days_ahead: daysAhead(day, colomboDate()),
      source,
    });
    const trips = addRecentTrip(recentTrips, {
      from: recentStop(stopEntry(stops, start), hideFrom),
      to: recentStop(stopEntry(stops, end), hideTo),
    });
    setRecentTrips(trips);
    saveRecentTrips(trips);
  };
  const submit = () => search(from, to);
  const searchFromStop = (start: CatalogStop, end: CatalogStop) =>
    search(start, end, "stop");
  const searchRecent = (trip: RecentTrip, reverse = false) => {
    const start = findStop(stops, reverse ? trip.to : trip.from);
    const end = findStop(stops, reverse ? trip.from : trip.to);
    for (const recent of [trip.from, trip.to])
      if (recent.hidden)
        findStop(stops, recent)?.ids.forEach((id) =>
          hiddenStops.current.add(id),
        );
    search(start ?? null, end ?? null, reverse ? "return" : "recent");
  };
  const clearRecent = () => {
    setRecentTrips([]);
    clearRecentTrips();
  };
  const searchNextDay = () => {
    if (!request) return;
    const next = nextDay(request.date);
    track("search_next_day", { days_ahead: daysAhead(next, colomboDate()) });
    setDate(next);
    void setSearchRequest(encodeTripRequest({ ...request, date: next }));
    setSelectedJourney(null);
  };

  const searchLast = () => {
    if (!request) return;
    const { from: start, to: end, date: day } = request;
    void setSearchRequest(
      encodeTripRequest({ from: start, to: end, date: day, last: true }),
    );
    setSelectedJourney(null);
  };

  const nearestTo = (position: Position, list: CatalogStop[]) =>
    list.reduce<{ stop: CatalogStop; meters: number } | null>((best, stop) => {
      const meters = distanceMeters(position, stop);
      return !best || meters < best.meters ? { stop, meters } : best;
    }, null);

  const locate = () => {
    if (!navigator.geolocation) {
      setLocationNote({ kind: "unsupported" });
      track("use_location", { result: "unsupported" });
      return;
    }
    setLocationBusy(true);
    setLocationNote(null);
    navigator.geolocation.getCurrentPosition(
      (position) => {
        const point = {
          latitude: position.coords.latitude,
          longitude: position.coords.longitude,
        };
        setHere(point);
        const nearest = nearestTo(point, latest.current.stops);
        if (nearest) {
          changeFrom(nearest.stop);
          setLocationNote({ kind: "nearest", ...nearest });
        }
        setLocationBusy(false);
        track("use_location", { result: "found" });
      },
      () => {
        setLocationBusy(false);
        setLocationNote({ kind: "failed" });
        track("use_location", { result: "failed" });
      },
      { timeout: 12000, maximumAge: 60000 },
    );
  };

  // With location already allowed, start from the nearest stop without
  // being asked. Never prompts, and never replaces a stop the user chose.
  const autoLocated = useRef(false);
  const hasStops = stops.length > 0;
  useEffect(() => {
    if (autoLocated.current || !hasStops || !navigator.geolocation) return;
    autoLocated.current = true;
    void locationGranted().then((granted) => {
      if (!granted) return;
      navigator.geolocation.getCurrentPosition(
        (position) => {
          const point = {
            latitude: position.coords.latitude,
            longitude: position.coords.longitude,
          };
          setHere(point);
          if (latest.current.from || latest.current.request) return;
          const nearest = nearestTo(point, latest.current.stops);
          if (!nearest) return;
          setFrom(nearest.stop);
          setLocationNote({ kind: "nearest", ...nearest });
        },
        () => {},
        { timeout: 12000, maximumAge: 60000 },
      );
    });
  }, [hasStops]);

  const nearbyStops = useMemo(
    () =>
      here
        ? stops
            .map((stop) => ({ stop, meters: distanceMeters(here, stop) }))
            .sort((a, b) => a.meters - b.meters)
            .slice(0, NEARBY_COUNT)
            .map(({ stop }) => stop)
        : [],
    [here, stops],
  );
  const recentStopList = useMemo(
    () => recentStops(recentTrips, stops),
    [recentTrips, stops],
  );
  const fromIsNearest =
    locationNote?.kind === "nearest" && locationNote.stop.id === from?.id;

  const nearestName =
    locationNote?.kind === "nearest"
      ? stopName(locationNote.stop, language)
      : "";
  const nearestDistance =
    locationNote?.kind === "nearest"
      ? distanceLabel(i18n, locationNote.meters)
      : "";
  const locationMessages = {
    nearest: t`Closest stop: ${nearestName} · ${nearestDistance} away in a straight line. Check your walking route.`,
    unsupported: t`Your browser cannot find your location. Please choose a stop.`,
    failed: t`Location was not available. You can still type your starting stop.`,
  };
  const locationMessage = locationNote
    ? locationMessages[locationNote.kind]
    : "";

  return {
    from,
    to,
    date,
    request,
    journey,
    selectedJourney,
    selectJourney: setSelectedJourney,
    invalidSameStop,
    tripOpen,
    setTripOpen,
    showResults,
    changeFrom,
    changeTo,
    changeEnd,
    optionsFor,
    fromSpot,
    toSpot,
    fromAccess,
    toAccess,
    fromPick,
    toPick,
    pickStop,
    nearestFor,
    doors,
    timeMode,
    arriveBy,
    changeTimeMode,
    changeArriveBy,
    searchLast,
    swap,
    changeDate,
    submit,
    searchFromStop,
    searchNextDay,
    locationBusy,
    locationMessage,
    locate,
    fromIsNearest,
    nearbyStops,
    recentTrips,
    recentStops: recentStopList,
    searchRecent,
    clearRecent,
  };
}
