import { Fragment, useEffect, useId, useMemo, useState } from "react";
import {
  ArrowDown,
  ArrowRight,
  ArrowRightLeft,
  CalendarPlus,
  BusFront,
  Check,
  ChevronDown,
  Clock3,
  RefreshCw,
  Route,
  TriangleAlert,
  Footprints,
} from "lucide-react";
import { ApiError, useRouteStops } from "../api";
import type { I18n } from "@lingui/core";
import { t } from "@lingui/core/macro";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import {
  countdown,
  countdownLabel,
  distanceLabel,
  minutesLabel,
  timeLabel,
  towards,
} from "../i18n";
import { usePlaceName } from "../lib/placeNames";
import {
  alightTime,
  arrivesAt,
  boardTime,
  BOARDING_MARGIN_MIN,
  canStillStart,
  walkTooLate,
  deadlineAt,
  doorTimes,
  hasLiveEstimate,
  missedFallback,
  ridesOf,
  splitByDeadline,
  stopTime,
  transferBetween,
  worstTransfer,
  type Doors,
  type Fallback,
} from "../lib/journeyTimes";
import { busPosition, stopsUntil } from "../lib/tracking";
import { OccupancyMeter } from "./OccupancyBadge";
import { RouteChip } from "./RouteChip";
import { UsualRideNote } from "./UsualRideNote";
import type { UsualRide } from "../lib/rideHistory";
import { Badge } from "./ui/Badge";
import { Button } from "./ui/Button";
import { cardClass } from "./ui/Card";
import { Notice } from "./ui/Notice";
import { colomboDate, findLiveBus, isOnRide, stopName } from "../types";
import type {
  JourneyOption,
  JourneyPlan,
  Language,
  LiveBus,
  Move,
  Ride,
  Stop,
} from "../types";

interface JourneyResultsProps {
  plan: JourneyPlan | undefined;
  loading: boolean;
  error: Error | null;
  language: Language;
  selected: JourneyOption | null;
  onSelect: (option: JourneyOption | null) => void;
  onRetry: () => void;
  onNextDay: () => void;
  onLastBuses?: () => void;
  /** Colombo `HH:MM` the rider wants to arrive by. */
  arriveBy?: string;
  last?: boolean;
  doors?: Doors;
  routeColors: ReadonlyMap<string, string>;
  liveBuses: readonly LiveBus[];
  onShowBus: (bus: LiveBus) => void;
  onTrack?: (option: JourneyOption, ride: Ride, bus: LiveBus) => void;
  /** What past rides say about this one, if enough is known. */
  usualFor?: UsualFor;
}

const PAGE_SIZE = 5;
const NO_DOORS: Doors = {};
// Rupees with Western digits, as printed on Sri Lankan tickets in every language.
const FARE_FORMAT = new Intl.NumberFormat("en-LK", {
  maximumFractionDigits: 2,
});

// How often the list re-checks which departures have already gone, which also
// keeps the countdowns current.
const CLOCK_TICK_MS = 15_000;

const STATE = "mt-5";
const LEG =
  "relative flex gap-3 pb-5 not-last:after:absolute not-last:after:top-10 not-last:after:bottom-1 not-last:after:left-4 not-last:after:border-l-2 not-last:after:border-dotted not-last:after:border-line-strong";
const LEG_ICON =
  "grid size-8 shrink-0 place-items-center rounded-md bg-tint-100 text-brand";
const LEG_TEXT = "mb-1 text-base leading-relaxed";
const LEG_META = "mb-1 text-sm leading-relaxed text-muted";
const LEG_LIVE = "mb-1 text-sm leading-relaxed font-semibold text-brand";

type UsualFor = (ride: Ride, now: number) => UsualRide | null;

export function journeyKey(option: JourneyOption): string {
  return [
    option.departure_time,
    option.arrival_time,
    ...option.legs.map((leg) =>
      leg.kind === "ride"
        ? `${leg.ride.route.code}:${leg.ride.direction_id}:${leg.ride.slot_id ?? ""}:${leg.ride.bus?.id ?? leg.ride.bus?.registration_number ?? ""}:${leg.ride.board.id}:${leg.ride.alight.id}`
        : `move:${leg.move.from_stop.id}:${leg.move.to_stop.id}`,
    ),
  ].join("|");
}

function scheduledTime(i18n: I18n, value: string | undefined): string {
  return value && Number.isFinite(Date.parse(value))
    ? timeLabel(i18n, value)
    : t(i18n)`Time unavailable`;
}

function knownNumber(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value >= 0;
}

function liveRide(
  option: JourneyOption,
  liveBuses: readonly LiveBus[],
  now: number,
): { ride: Ride; bus: LiveBus } | undefined {
  for (const leg of option.legs) {
    if (leg.kind !== "ride") continue;
    const bus = findLiveBus(liveBuses, leg.ride.bus);
    if (bus && isOnRide(bus, leg.ride, now)) return { ride: leg.ride, bus };
  }
  return undefined;
}

export function stopsAway(
  bus: Pick<LiveBus, "lat" | "lng">,
  stops: readonly Stop[],
  boardId: string,
): number | null {
  const board = stops.findIndex((stop) => stop.id === boardId);
  const position = busPosition(bus, stops);
  if (board < 0 || position === null) return null;
  return stopsUntil(position, board);
}

// A ride without a bus can't be tracked live; "some" is a transfer with only one bus known.
export function busAssignment(option: JourneyOption): "all" | "some" | "none" {
  const rides = option.legs.flatMap((leg) =>
    leg.kind === "ride" ? [leg.ride] : [],
  );
  const assigned = rides.filter(
    (ride) => !!ride.bus?.registration_number?.trim(),
  ).length;
  return assigned === rides.length ? "all" : assigned ? "some" : "none";
}

export function nextBusIndex(
  options: readonly JourneyOption[],
  isToday: boolean,
  now: number,
): number {
  if (!isToday) return -1;
  let soonest = -1;
  options.forEach((option, index) => {
    if (busAssignment(option) !== "all") return;
    const time = boardTime(option);
    if (time >= now && (soonest < 0 || time < boardTime(options[soonest])))
      soonest = index;
  });
  return soonest;
}

function fareLabel(i18n: I18n, totalFare: JourneyOption["total_fare"]): string {
  if (!totalFare.complete || !knownNumber(totalFare.full_amount))
    return t(i18n)`Fare unavailable`;
  const fare = FARE_FORMAT.format(totalFare.full_amount);
  return totalFare.category_assumed
    ? t(i18n)`Fare · Rs. ${fare} (estimate)`
    : t(i18n)`Fare · Rs. ${fare}`;
}

// The planner returns back-to-back rides without a walking leg when the
// change happens at the same stop.
function TransferCheck({
  from,
  to,
  walk,
}: {
  from: Ride;
  to: Ride;
  walk: Move | null;
}) {
  const { t, i18n } = useLingui();
  const { status, windowMinutes, walkMinutes } = transferBetween(
    from,
    to,
    walk,
  );
  const between =
    windowMinutes === null ? "" : minutesLabel(i18n, windowMinutes);
  const walking = walkMinutes === null ? "" : minutesLabel(i18n, walkMinutes);
  const margin = minutesLabel(i18n, BOARDING_MARGIN_MIN);
  if (status === "unknown")
    return <p className={LEG_META}>{t`Transfer time unknown`}</p>;
  return (
    <>
      {status !== "ok" && (
        <p className="mb-1 flex items-center gap-1.5 text-sm font-semibold text-warning">
          <TriangleAlert size={15} className="shrink-0" aria-hidden="true" />
          {status === "missed"
            ? t`Connection may be missed`
            : t`Tight connection`}
        </p>
      )}
      <p className={LEG_META}>
        {walkMinutes
          ? t`${between} between buses, with ${walking} to walk and ${margin} to board`
          : t`${between} between buses, with ${margin} to board`}
      </p>
    </>
  );
}

function ChangeLeg({
  from,
  to,
  language,
}: {
  from: Ride;
  to: Ride;
  language: Language;
}) {
  const arrive = Date.parse(stopTime(from.alight) ?? "");
  const depart = Date.parse(stopTime(to.board) ?? "");
  const wait = (depart - arrive) / 60_000;
  const { t, i18n } = useLingui();
  const changeName = stopName(to.board, language);
  const waitLabel = knownNumber(wait) ? minutesLabel(i18n, wait) : "";
  return (
    <li className={LEG}>
      <span className={LEG_ICON}>
        <ArrowRightLeft size={20} aria-hidden="true" />
      </span>
      <div className="min-w-0 flex-1 [&_strong]:font-semibold">
        <strong>{t`Change bus at ${changeName}`}</strong>
        {knownNumber(wait) && (
          <p className={LEG_META}>{t`Wait about ${waitLabel}`}</p>
        )}
        <TransferCheck from={from} to={to} walk={null} />
      </div>
    </li>
  );
}

function DoorLeg({
  from,
  to,
  minutes,
}: {
  from: string;
  to: string;
  minutes: number | null;
}) {
  const { t, i18n } = useLingui();
  return (
    <li className={LEG}>
      <span className={LEG_ICON}>
        <Footprints size={20} aria-hidden="true" />
      </span>
      <div className="min-w-0 flex-1 [&_strong]:font-semibold">
        <strong>{t`Walk`}</strong>
        <p className={LEG_TEXT}>
          <Trans>From {from}</Trans>
        </p>
        <p className={LEG_TEXT}>
          <Trans>To {to}</Trans>
        </p>
        <p className={LEG_META}>
          {minutes === null
            ? t`We don’t know how long this walk takes.`
            : minutesLabel(i18n, minutes)}
        </p>
      </div>
    </li>
  );
}

function WalkLeg({
  move,
  language,
  from,
  to,
}: {
  move: Move;
  language: Language;
  from?: Ride;
  to?: Ride;
}) {
  const { t, i18n } = useLingui();
  const fromName = stopName(move.from_stop, language);
  const toName = stopName(move.to_stop, language);
  const minutes = move.estimated_minutes;
  const distance = move.distance_meters;
  return (
    <li className={LEG}>
      <span className={LEG_ICON}>
        <Footprints size={20} aria-hidden="true" />
      </span>
      <div className="min-w-0 flex-1 [&_strong]:font-semibold">
        <strong>{t`Walk`}</strong>
        <p className={LEG_TEXT}>
          <Trans>From {fromName}</Trans>
        </p>
        <p className={LEG_TEXT}>
          <Trans>To {toName}</Trans>
        </p>
        {(knownNumber(minutes) || knownNumber(distance)) && (
          <p className={LEG_META}>
            {knownNumber(minutes) && minutesLabel(i18n, minutes)}
            {knownNumber(minutes) && knownNumber(distance) && " · "}
            {knownNumber(distance) && distanceLabel(i18n, distance)}
          </p>
        )}
        {from && to && <TransferCheck from={from} to={to} walk={move} />}
      </div>
    </li>
  );
}

function StopTimeLine({
  stop,
  scheduledLabel,
  liveLabel,
}: {
  stop: Ride["board"];
  scheduledLabel: string;
  liveLabel: string;
}) {
  const { i18n } = useLingui();
  if (hasLiveEstimate(stop)) {
    return (
      <p className={LEG_LIVE}>
        {liveLabel}: {scheduledTime(i18n, stop.estimated_time)}
      </p>
    );
  }
  if (!stop.scheduled_time) return null;
  return (
    <p className={LEG_META}>
      {scheduledLabel}: {scheduledTime(i18n, stop.scheduled_time)}
    </p>
  );
}

function LiveBusButton({
  bus,
  onRide,
  onShowBus,
  onTrack,
}: {
  bus: LiveBus;
  onRide: boolean;
  onShowBus: (bus: LiveBus) => void;
  onTrack?: () => void;
}) {
  const { t } = useLingui();
  if (onRide && onTrack) {
    // Tracking leads; a plain look at the map stays one tap away.
    return (
      <>
        <Button variant="bus" size="xs" pill onClick={onTrack}>
          <span
            className="size-2 shrink-0 animate-follow-pulse rounded-full bg-white"
            aria-hidden="true"
          />
          {t`Track my trip`}
        </Button>
        <Button
          variant="secondary"
          size="xs"
          pill
          onClick={() => onShowBus(bus)}
        >
          {t`Follow on map`}
          <BusFront size={14} aria-hidden="true" />
        </Button>
      </>
    );
  }
  if (onRide) {
    return (
      <Button variant="secondary" size="xs" pill onClick={() => onShowBus(bus)}>
        <span
          className="size-2 shrink-0 animate-follow-pulse rounded-full bg-brand"
          aria-hidden="true"
        />
        {t`Live · follow on map`}
        <BusFront size={14} aria-hidden="true" />
      </Button>
    );
  }
  // Live, but still on another run. Say so, rather than let someone watch it
  // head the other way thinking it's theirs.
  return (
    <Button variant="neutral" size="xs" pill onClick={() => onShowBus(bus)}>
      {t`On another trip · follow on map`}
    </Button>
  );
}

interface RideDisplayProps {
  routeColors: ReadonlyMap<string, string>;
  liveBuses: readonly LiveBus[];
  onShowBus: (bus: LiveBus) => void;
  onTrack?: (ride: Ride, bus: LiveBus) => void;
  usualFor?: UsualFor;
  now: number;
}

function RideLeg({
  ride,
  language,
  routeColors,
  liveBuses,
  onShowBus,
  onTrack,
  usualFor,
  now,
}: { ride: Ride; language: Language } & RideDisplayProps) {
  const { t, i18n } = useLingui();
  const place = usePlaceName();
  const liveBus = findLiveBus(liveBuses, ride.bus);
  const onRide = !!liveBus && isOnRide(liveBus, ride, now);
  const usual = usualFor?.(ride, now);
  const boardName = stopName(ride.board, language);
  const alightName = stopName(ride.alight, language);
  return (
    <li className={LEG}>
      <span className={LEG_ICON}>
        <BusFront size={20} aria-hidden="true" />
      </span>
      <div className="min-w-0 flex-1 [&_strong]:font-semibold">
        <p className="mb-2.5 text-base leading-relaxed">
          <RouteChip
            code={ride.route.code}
            color={routeColors.get(ride.route.code)}
            size="sm"
          />{" "}
          <strong>{towards(i18n, place(ride.end_location))}</strong>
        </p>
        {!ride.bus?.registration_number?.trim() && (
          <p className="mb-2 flex items-center gap-1.5 text-sm leading-relaxed text-muted">
            <BusFront size={15} className="shrink-0" aria-hidden="true" />
            {t`No bus assigned yet, so it can’t be followed live.`}
          </p>
        )}
        {ride.bus?.registration_number && (
          <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <p className="text-sm leading-relaxed text-muted">
              {t`Assigned bus`}:{" "}
              <strong className="text-ink">
                {ride.bus.registration_number}
              </strong>
            </p>
            {liveBus && (
              <LiveBusButton
                bus={liveBus}
                onRide={onRide}
                onShowBus={onShowBus}
                onTrack={onTrack && (() => onTrack(ride, liveBus))}
              />
            )}
          </div>
        )}
        <p className={LEG_TEXT}>
          <Trans>
            <strong>Get on at</strong> {boardName}
          </Trans>
        </p>
        <StopTimeLine
          stop={ride.board}
          scheduledLabel={t`Scheduled departure`}
          liveLabel={t`Live departure estimate`}
        />
        <ArrowDown className="my-1 text-faint" size={16} aria-hidden="true" />
        <p className={LEG_TEXT}>
          <Trans>
            <strong>Get off at</strong> {alightName}
          </Trans>
        </p>
        <StopTimeLine
          stop={ride.alight}
          scheduledLabel={t`Scheduled arrival`}
          liveLabel={t`Live arrival estimate`}
        />
        {knownNumber(ride.travel_minutes) && (
          <p className={LEG_META}>{minutesLabel(i18n, ride.travel_minutes)}</p>
        )}
        {usual && <UsualRideNote usual={usual} language={language} />}
      </div>
    </li>
  );
}

function JourneySteps({
  option,
  language,
  doors,
  ...rideProps
}: {
  option: JourneyOption;
  language: Language;
  doors: Doors;
} & RideDisplayProps) {
  const { t } = useLingui();
  const rides = ridesOf(option);
  const first = rides[0]?.board;
  const last = rides.at(-1)?.alight;
  const { accessMinutes, egressMinutes } = doorTimes(option, doors);
  return (
    <ol className="p-0" aria-label={t`Journey steps`}>
      {doors.from && first && (
        <DoorLeg
          from={doors.from.name}
          to={stopName(first, language)}
          minutes={accessMinutes}
        />
      )}
      {option.legs.flatMap((leg, legIndex) => {
        const previous = option.legs[legIndex - 1];
        const change =
          leg.kind === "ride" && previous?.kind === "ride" ? (
            <ChangeLeg
              from={previous.ride}
              to={leg.ride}
              language={language}
              key={`change-${legIndex}`}
            />
          ) : null;
        const next = option.legs[legIndex + 1];
        return [
          change,
          leg.kind === "move" ? (
            <WalkLeg
              move={leg.move}
              language={language}
              from={previous?.kind === "ride" ? previous.ride : undefined}
              to={next?.kind === "ride" ? next.ride : undefined}
              key={legIndex}
            />
          ) : (
            <RideLeg
              ride={leg.ride}
              language={language}
              {...rideProps}
              key={legIndex}
            />
          ),
        ];
      })}
      {doors.to && last && (
        <DoorLeg
          from={stopName(last, language)}
          to={doors.to.name}
          minutes={egressMinutes}
        />
      )}
    </ol>
  );
}

function TransferBadge({ option }: { option: JourneyOption }) {
  const { t } = useLingui();
  const status = worstTransfer(option);
  if (status === "ok") return null;
  const label = {
    missed: t`Connection may be missed`,
    tight: t`Tight connection`,
    unknown: t`Transfer time unknown`,
  }[status];
  return (
    <span className="inline-flex min-h-5 items-center gap-1 rounded-full bg-warning-50 px-2 text-2xs font-semibold text-warning">
      <TriangleAlert size={12} aria-hidden="true" />
      {label}
    </span>
  );
}

function DoorSummary({
  option,
  doors,
}: {
  option: JourneyOption;
  doors: Doors;
}) {
  const { t, i18n } = useLingui();
  if (!doors.from && !doors.to) return null;
  const { leave, reach } = doorTimes(option, doors);
  const clock = (time: number) => timeLabel(i18n, new Date(time).toISOString());
  const leaveAt = leave === null ? "" : clock(leave);
  const reachAt = reach === null ? "" : clock(reach);
  const fromName = doors.from?.name ?? "";
  const toName = doors.to?.name ?? "";
  return (
    <span className="mt-1.5 flex flex-col gap-0.5 text-md font-semibold">
      {doors.from && (
        <span className={leave === null ? "font-normal text-muted" : ""}>
          {leave === null
            ? t`Walk from ${fromName} not included`
            : t`Leave ${fromName} by ${leaveAt}`}
        </span>
      )}
      {doors.to && (
        <span className={reach === null ? "font-normal text-muted" : ""}>
          {reach === null
            ? t`Walk to ${toName} not included`
            : t`Reach ${toName} at ${reachAt}`}
        </span>
      )}
    </span>
  );
}

function FallbackLine({
  fallback,
  doors,
  deadline,
}: {
  fallback: Fallback;
  doors: Doors;
  deadline: number | null;
}) {
  const { t, i18n } = useLingui();
  const { option, waitMinutes, laterMinutes } = fallback;
  const leaves = timeLabel(i18n, new Date(boardTime(option)).toISOString());
  const wait = minutesLabel(i18n, waitMinutes);
  const gap = minutesLabel(i18n, Math.abs(laterMinutes));
  const late =
    deadline === null
      ? 0
      : Math.ceil((arrivesAt(option, doors) - deadline) / 60_000);
  const lateBy = minutesLabel(i18n, late);
  return (
    <p className="px-4 pb-3 text-sm leading-normal text-muted">
      {laterMinutes > 0
        ? t`If you miss it: next at ${leaves}, ${wait} more to wait. You arrive ${gap} later.`
        : laterMinutes < 0
          ? t`If you miss it: next at ${leaves}, ${wait} more to wait. It overtakes, so you arrive ${gap} sooner.`
          : t`If you miss it: next at ${leaves}, ${wait} more to wait. You arrive at the same time.`}
      {late > 0 && (
        <span className="font-semibold text-warning">
          {" "}
          {t`That’s ${lateBy} past your arrival time.`}
        </span>
      )}
    </p>
  );
}

function LiveStatus({ ride, bus }: { ride: Ride; bus: LiveBus }) {
  const { t } = useLingui();
  const route = useRouteStops(ride.route.code, ride.direction_id);
  const away = route.data
    ? stopsAway(bus, route.data.stops, ride.board.id)
    : null;
  return (
    <span className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
      <span className="inline-flex items-center gap-1.5 font-semibold text-bus">
        <span
          className="size-2 shrink-0 animate-follow-pulse rounded-full bg-bus"
          aria-hidden="true"
        />
        {t`Bus live`}
        {away !== null && away >= 0 && (
          <>
            <span aria-hidden="true">·</span>
            {away === 0 ? (
              t`At your stop`
            ) : (
              <Plural value={away} one="# stop away" other="# stops away" />
            )}
          </>
        )}
      </span>
      <OccupancyMeter bus={bus} />
    </span>
  );
}

function JourneyCard({
  option,
  cardId,
  detailsId,
  isSelected,
  isToday,
  badge,
  fallback,
  doors,
  deadline,
  onToggle,
  language,
  ...rideProps
}: {
  option: JourneyOption;
  cardId: string;
  detailsId: string;
  isSelected: boolean;
  /** Countdowns only make sense for today's departures. */
  isToday: boolean;
  badge: string | null;
  fallback: Fallback | null;
  doors: Doors;
  deadline: number | null;
  onToggle: () => void;
  language: Language;
} & RideDisplayProps) {
  const { t, i18n } = useLingui();
  const { routeColors, liveBuses, now } = rideProps;
  const routes = option.legs.flatMap((leg) =>
    leg.kind === "ride" ? [leg.ride.route.code] : [],
  );
  const live = liveRide(option, liveBuses, now);
  const assignment = busAssignment(option);
  const firstRide = option.legs.find((leg) => leg.kind === "ride");
  const liveEstimate =
    firstRide?.kind === "ride" && hasLiveEstimate(firstRide.ride.board);
  // The countdown and the clock both follow the live estimate when there is
  // one, so they never disagree.
  const departs = boardTime(option);
  const departure = Number.isFinite(departs)
    ? new Date(departs).toISOString()
    : option.departure_time;
  const alights = alightTime(option);
  const arrival = Number.isFinite(alights)
    ? new Date(alights).toISOString()
    : option.arrival_time;
  const lead =
    isToday && Number.isFinite(departs) ? countdown(departs, now) : null;
  const leadText = lead && countdownLabel(i18n, lead);
  const times = (
    <>
      <span>{scheduledTime(i18n, departure)}</span>
      <ArrowRight size={leadText ? 14 : 18} aria-hidden="true" />
      <span>{scheduledTime(i18n, arrival)}</span>
    </>
  );
  const timeSource = liveEstimate ? t`Live estimate` : t`Scheduled`;
  return (
    <li
      className={`overflow-hidden ${cardClass({ selected: isSelected, tentative: assignment !== "all" })}`}
      id={cardId}
    >
      <button
        type="button"
        className="block min-h-11 w-full px-4 pt-3.5 pb-3 text-left"
        aria-expanded={isSelected}
        aria-controls={detailsId}
        onClick={onToggle}
      >
        {badge && (
          <Badge tone="soon" className="mb-1.5">
            {badge}
          </Badge>
        )}
        {leadText ? (
          <span
            className={`block text-2xl font-semibold tracking-tight max-md:text-xl ${lead?.kind === "left" ? "text-muted" : ""}`}
          >
            {leadText}
          </span>
        ) : (
          <span className="flex items-center gap-2 text-2xl font-semibold tracking-tight max-md:text-xl [&>svg]:text-faint">
            {times}
          </span>
        )}
        <span className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-sm text-muted [&>svg]:text-faint">
          {leadText && (
            <>
              {times}
              <span aria-hidden="true">·</span>
            </>
          )}
          <span className={liveEstimate ? "font-semibold text-bus" : ""}>
            {timeSource}
          </span>
        </span>
        <DoorSummary option={option} doors={doors} />
        {isToday && walkTooLate(option, doors, now) && (
          <span className="mt-1 block text-sm font-semibold text-warning">
            {t`You may miss this one if you haven’t set off yet.`}
          </span>
        )}
        {live && <LiveStatus ride={live.ride} bus={live.bus} />}
        <span className="mt-3 flex flex-wrap items-center gap-2">
          <span className="flex flex-wrap gap-1">
            {routes.map((route, routeIndex) => (
              <RouteChip
                key={`${route}-${routeIndex}`}
                code={route}
                color={routeColors.get(route)}
                size="sm"
              />
            ))}
          </span>
          <span className="text-2xs text-muted">
            <Plural
              value={option.transfers}
              _0="Direct · no bus change"
              _1="Change bus once"
              other="Change bus # times"
            />
          </span>
          <TransferBadge option={option} />
          {assignment !== "all" && (
            // Dashed and quiet: the trip is still on, it just can't be
            // followed live until a bus is put on it.
            <span className="inline-flex min-h-5 items-center gap-1 rounded-full border border-dashed border-line-strong px-2 text-2xs font-semibold text-muted">
              <BusFront size={12} aria-hidden="true" />
              {assignment === "none"
                ? t`No bus assigned yet`
                : t`Not every bus assigned yet`}
            </span>
          )}
        </span>
        <span className="mt-2 flex flex-wrap items-center justify-between gap-2 text-sm text-muted">
          <span>
            {fareLabel(i18n, option.total_fare)}
            <span aria-hidden="true"> · </span>
            {knownNumber(option.total_minutes)
              ? minutesLabel(i18n, option.total_minutes)
              : t`Duration unavailable`}
          </span>
          <span className="flex items-center gap-1 text-2xs">
            {isSelected ? (
              <Check size={16} aria-hidden="true" />
            ) : (
              <ChevronDown size={16} aria-hidden="true" />
            )}
            {t`Journey steps`}
          </span>
        </span>
      </button>
      {fallback && (
        <FallbackLine fallback={fallback} doors={doors} deadline={deadline} />
      )}
      <div
        id={detailsId}
        className="border-t border-line bg-tint-50 px-4 pt-4 pb-2"
        hidden={!isSelected}
      >
        {isSelected && (
          <JourneySteps
            option={option}
            language={language}
            doors={doors}
            {...rideProps}
          />
        )}
      </div>
    </li>
  );
}

export default function JourneyResults({
  plan,
  loading,
  error,
  language,
  selected,
  onSelect,
  onRetry,
  onNextDay,
  onLastBuses,
  arriveBy,
  last = false,
  doors = NO_DOORS,
  routeColors,
  liveBuses,
  onShowBus,
  onTrack,
  usualFor,
}: JourneyResultsProps) {
  const id = useId();
  const { t, i18n } = useLingui();
  const [now, setNow] = useState(Date.now);
  const [pagination, setPagination] = useState<{
    plan: JourneyPlan | undefined;
    count: number;
  }>({ plan, count: PAGE_SIZE });
  const [expandedPlan, setExpandedPlan] = useState<JourneyPlan>();
  const expanded = plan !== undefined && expandedPlan === plan;
  const visibleCount = pagination.plan === plan ? pagination.count : PAGE_SIZE;
  const today = colomboDate(now);
  const deadline = plan && arriveBy ? deadlineAt(plan.date, arriveBy) : null;
  const { options, onTimeCount } = useMemo(() => {
    if (!plan) return { options: [], onTimeCount: 0 };
    const upcoming = plan.options.filter(
      (option) => plan.date > today || canStillStart(option, now),
    );
    if (deadline !== null) {
      const { onTime, later } = splitByDeadline(upcoming, deadline, doors);
      return { options: [...onTime, ...later], onTimeCount: onTime.length };
    }
    return {
      options: upcoming.sort((a, b) =>
        last ? boardTime(b) - boardTime(a) : boardTime(a) - boardTime(b),
      ),
      onTimeCount: 0,
    };
  }, [plan, today, now, deadline, last, doors]);
  // Compared before paging, so the last option shown still knows what follows it.
  const pool = useMemo(
    () => [...(plan?.options ?? []), ...(plan?.fallbacks ?? [])],
    [plan],
  );

  useEffect(() => {
    if (
      selected &&
      plan &&
      !options.some((option) => journeyKey(option) === journeyKey(selected))
    )
      onSelect(null);
  }, [selected, plan, options, onSelect]);

  const selectedIndex = selected
    ? options.findIndex((option) => journeyKey(option) === journeyKey(selected))
    : -1;
  useEffect(() => {
    if (selectedIndex < 0) return;
    document
      .getElementById(`${id}-card-${selectedIndex}`)
      ?.scrollIntoView({ block: "nearest" });
  }, [id, selectedIndex]);

  useEffect(() => {
    const updateClock = () => setNow(Date.now());
    updateClock();
    const interval = window.setInterval(updateClock, CLOCK_TICK_MS);
    window.addEventListener("focus", updateClock);
    document.addEventListener("visibilitychange", updateClock);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener("focus", updateClock);
      document.removeEventListener("visibilitychange", updateClock);
    };
  }, [plan]);

  useEffect(() => {
    if (plan?.date !== today || options.length === 0) return;
    const nextDeparture = Math.min(...options.map(boardTime));
    if (!Number.isFinite(nextDeparture)) return;
    const timeout = window.setTimeout(
      () => setNow(Date.now()),
      Math.max(1, nextDeparture - Date.now() + 1),
    );
    return () => window.clearTimeout(timeout);
  }, [plan, today, options]);

  const isToday = plan?.date === today;
  const soonestFirst = deadline === null && !last;
  const nextIndex = soonestFirst ? nextBusIndex(options, isToday, now) : -1;
  const foldedIndexes = new Set(
    options.flatMap((option, index) =>
      isToday &&
      soonestFirst &&
      busAssignment(option) !== "all" &&
      boardTime(option) >= now &&
      boardTime(option) <= now + 30 * 60_000
        ? [index]
        : [],
    ),
  );
  const firstFoldedIndex = foldedIndexes.values().next().value;
  const rows = options.flatMap((_, index) =>
    !foldedIndexes.has(index) || index === firstFoldedIndex ? [index] : [],
  );
  const visibleIndexes = new Set(rows.slice(0, visibleCount));
  const showFold =
    firstFoldedIndex !== undefined && visibleIndexes.has(firstFoldedIndex);
  const remaining = rows.length - visibleCount;

  if (loading) {
    return (
      <Notice
        className={STATE}
        icon={<Clock3 size={26} aria-hidden="true" />}
        title={t`Finding scheduled journeys…`}
      >
        {t`Please wait a moment.`}
      </Notice>
    );
  }
  if (error instanceof ApiError && error.status === 400) {
    return (
      <Notice
        tone="danger"
        role="alert"
        className={STATE}
        icon={<TriangleAlert size={26} aria-hidden="true" />}
        title={t`This trip can’t be planned`}
      >
        {t`Check both stops and choose today or a later date.`}
      </Notice>
    );
  }
  if (error) {
    return (
      <Notice
        tone="danger"
        role="alert"
        className={STATE}
        icon={<TriangleAlert size={26} aria-hidden="true" />}
        title={t`Could not load journeys`}
        action={
          <Button size="sm" onClick={onRetry}>
            <RefreshCw size={18} aria-hidden="true" />
            {t`Try again`}
          </Button>
        }
      >
        {t`We can't reach the Lanka Metro service right now. We're working on it, so please try again in a little while.`}
      </Notice>
    );
  }
  if (!plan) {
    return (
      <Notice
        className={STATE}
        icon={<Route size={26} aria-hidden="true" />}
        title={t`Where would you like to go?`}
      >
        {t`Choose your starting stop and destination to find a journey.`}
      </Notice>
    );
  }
  const missingRoutes = plan.coverage?.missing_routes.join(", ");
  if (missingRoutes && !plan.options.length) {
    return (
      <Notice
        tone="warning"
        role="alert"
        className={STATE}
        icon={<TriangleAlert size={26} aria-hidden="true" />}
        title={t`Could not load journeys`}
        action={
          <Button size="sm" onClick={onRetry}>
            <RefreshCw size={18} aria-hidden="true" />
            {t`Try again`}
          </Button>
        }
      >
        {t`We couldn’t load the timetable for ${missingRoutes}, so some journeys may be missing.`}
      </Notice>
    );
  }
  if (!options.length) {
    const expiredToday = plan.date === today && plan.options.length > 0;
    return (
      <Notice
        className={STATE}
        icon={<Clock3 size={26} aria-hidden="true" />}
        title={
          expiredToday
            ? t`No more scheduled departures today`
            : t`No scheduled journeys found`
        }
        action={
          <Button size="sm" onClick={onNextDay}>
            <CalendarPlus size={18} aria-hidden="true" />
            {expiredToday ? t`Show tomorrow’s buses` : t`Show the next day`}
          </Button>
        }
      >
        {t`Try the next day or different stops.`}
      </Notice>
    );
  }

  const deadlineLabel =
    deadline === null ? "" : timeLabel(i18n, new Date(deadline).toISOString());
  const badgeFor = (index: number) => {
    if (index === nextIndex) return t`Next bus`;
    if (index !== 0) return null;
    if (last) return t`Last option shown`;
    return onTimeCount > 0 ? t`Leaves latest` : null;
  };

  return (
    <section className="mt-6" aria-labelledby={`${id}-heading`}>
      <div className="flex items-center justify-between gap-2.5">
        <h3 id={`${id}-heading`} className="text-xl font-semibold">
          {deadline !== null
            ? t`Arrive by ${deadlineLabel}`
            : last
              ? t`Last buses of the day`
              : t`Buses for your trip`}
        </h3>
        <Badge>
          <Plural value={options.length} one="# option" other="# options" />
        </Badge>
      </div>
      {last && (
        <Notice tone="warning" className="mt-3">
          {t`The latest buses on the timetable often don’t run. Take an earlier one if you can, and have another way home.`}
        </Notice>
      )}
      {missingRoutes && (
        <Notice tone="warning" className="mt-3">
          {t`We couldn’t load the timetable for ${missingRoutes}, so some journeys may be missing.`}
        </Notice>
      )}
      {deadline !== null && onTimeCount === 0 && (
        <Notice className="mt-3">
          {t`No bus we can still show gets there by ${deadlineLabel}. These arrive soonest after.`}
        </Notice>
      )}
      <ol className="mt-4 flex flex-col gap-3">
        {options.map((option, index) => {
          const folded = foldedIndexes.has(index);
          if (folded ? !showFold : !visibleIndexes.has(index)) return null;
          const key = journeyKey(option);
          const isSelected = selected !== null && journeyKey(selected) === key;
          return (
            <Fragment key={key}>
              {onTimeCount > 0 && index === onTimeCount && (
                <li className="mt-2 text-sm font-semibold text-muted">
                  {t`Arriving after ${deadlineLabel}`}
                </li>
              )}
              {index === firstFoldedIndex && (
                <li className="flex items-center justify-between gap-3 rounded-lg border border-dashed border-line-strong px-4 py-2 text-sm text-muted">
                  <span>
                    <Plural
                      value={foldedIndexes.size}
                      one="# departure without a bus yet"
                      other="# departures without a bus yet"
                    />
                  </span>
                  <Button
                    variant="quiet"
                    size="sm"
                    aria-expanded={expanded}
                    onClick={() => setExpandedPlan(expanded ? undefined : plan)}
                  >
                    {expanded ? t`Hide` : t`Show`}
                  </Button>
                </li>
              )}
              {(!folded || expanded) && (
                <JourneyCard
                  option={option}
                  cardId={`${id}-card-${index}`}
                  detailsId={`${id}-steps-${index}`}
                  isSelected={isSelected}
                  isToday={isToday}
                  badge={badgeFor(index)}
                  fallback={missedFallback(option, pool, doors)}
                  doors={doors}
                  deadline={deadline}
                  onToggle={() => onSelect(isSelected ? null : option)}
                  language={language}
                  routeColors={routeColors}
                  liveBuses={liveBuses}
                  onShowBus={onShowBus}
                  usualFor={usualFor}
                  onTrack={
                    onTrack && ((ride, bus) => onTrack(option, ride, bus))
                  }
                  now={now}
                />
              )}
            </Fragment>
          );
        })}
      </ol>
      {remaining > 0 && (
        <Button
          size="sm"
          block
          className="mt-4"
          onClick={() =>
            setPagination({ plan, count: visibleCount + PAGE_SIZE })
          }
        >
          <ChevronDown size={18} aria-hidden="true" />
          {t`Show more journeys (${remaining} more)`}
        </Button>
      )}
      {(last || onLastBuses) && (
        <Button
          variant="quiet"
          block
          className="mt-3"
          onClick={last ? onNextDay : onLastBuses}
        >
          {last ? t`Show the next day` : t`Show the last buses of the day`}
        </Button>
      )}
      <p className="mt-4 text-xs text-muted">{t`All times are Sri Lanka time.`}</p>
    </section>
  );
}
