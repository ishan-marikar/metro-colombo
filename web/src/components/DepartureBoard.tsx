import { useEffect, useState, type ReactNode } from "react";
import { Radio } from "lucide-react";
import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { useDepartures } from "../api";
import { timeLabel, towards } from "../i18n";
import {
  departureBoard,
  type Approach,
  type BoardSide,
} from "../lib/departureBoard";
import { usePlaceName } from "../lib/placeNames";
import type { Line } from "../lib/stopChoice";
import { busKey, colomboDate, type CatalogStop, type LiveBus } from "../types";
import { RouteChip } from "./RouteChip";
import { Button } from "./ui/Button";

const CLOCK_TICK_MS = 15_000;
const ROWS_SHOWN = 4;
const NOTE = "mt-2 text-sm leading-normal text-muted";

function Row({
  route,
  color,
  towards: place,
  time,
  approach,
  onFollow,
}: {
  route: string;
  color: string | undefined;
  towards: string;
  time: ReactNode;
  approach: Approach | null;
  onFollow: (bus: LiveBus) => void;
}) {
  const { t, i18n } = useLingui();
  const placeName = usePlaceName();
  const away = approach && {
    text:
      approach.stopsAway === 0
        ? t`This is its next stop`
        : t({
            message: plural(approach.stopsAway, {
              one: "# stop away",
              other: "# stops away",
            }),
          }),
    bus: approach.bus,
  };
  return (
    <li className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2.5 gap-y-1 py-2">
      <RouteChip code={route} color={color} />
      <span className="text-sm leading-snug">
        {towards(i18n, placeName(place))}
      </span>
      <span className="text-md font-semibold tabular-nums">{time}</span>
      {away && (
        <span className="col-span-2 col-start-2 flex items-center justify-between gap-2">
          <span className="flex items-center gap-1 text-xs font-semibold text-live">
            <Radio size={13} aria-hidden="true" className="shrink-0" />
            {away.text}
          </span>
          <Button
            variant="neutral"
            size="sm"
            aria-label={t`Follow this ${route} bus on the map`}
            onClick={() => onFollow(away.bus)}
          >
            {t`Follow`}
          </Button>
        </span>
      )}
    </li>
  );
}

function Side({
  side,
  several,
  timed,
  routeColors,
  onFollow,
}: {
  side: BoardSide;
  several: boolean;
  /** Whether the day's timetable loaded. */
  timed: boolean;
  routeColors: ReadonlyMap<string, string>;
  onFollow: (bus: LiveBus) => void;
}) {
  const { t, i18n } = useLingui();
  const placeName = usePlaceName();
  const [all, setAll] = useState(false);
  const ends = [
    ...new Set(
      [...side.rows, ...side.approaching].map((row) => placeName(row.towards)),
    ),
  ];
  const rows = all ? side.rows : side.rows.slice(0, ROWS_SHOWN);
  return (
    <div className="mt-2">
      {several && (
        <h4 className="text-sm font-semibold">
          {towards(i18n, ends.join(" / "))}
        </h4>
      )}
      <ul className="divide-y divide-line">
        {rows.map((row) => (
          <Row
            key={row.key}
            route={row.route}
            color={routeColors.get(row.route)}
            towards={row.towards}
            time={timeLabel(i18n, new Date(row.scheduled).toISOString())}
            approach={row.approach}
            onFollow={onFollow}
          />
        ))}
      </ul>
      {side.rows.length > ROWS_SHOWN && (
        <Button
          variant="quiet"
          aria-expanded={all}
          onClick={() => setAll(!all)}
        >
          {all ? t`Show fewer` : t`Show the rest of today`}
        </Button>
      )}
      {side.approaching.length > 0 && (
        <>
          <h4 className="mt-2 text-xs font-semibold text-muted">
            {timed ? t`Also on the way, not in the timetable` : t`On the way`}
          </h4>
          <ul className="divide-y divide-line">
            {side.approaching.map((item) => (
              <Row
                key={busKey(item.bus)}
                route={item.route}
                color={routeColors.get(item.route)}
                towards={item.towards}
                time={null}
                approach={item}
                onFollow={onFollow}
              />
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

export function DepartureBoard({
  stop,
  lines,
  buses,
  liveUnavailable,
  routeColors,
  onFollow,
}: {
  stop: CatalogStop;
  lines: readonly Line[];
  buses: readonly LiveBus[];
  liveUnavailable: boolean;
  routeColors: ReadonlyMap<string, string>;
  onFollow: (bus: LiveBus) => void;
}) {
  const { t } = useLingui();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const interval = window.setInterval(
      () => setNow(Date.now()),
      CLOCK_TICK_MS,
    );
    return () => window.clearInterval(interval);
  }, []);
  const query = useDepartures(stop.ids, colomboDate(now));
  const sides = departureBoard(
    stop.ids,
    query.data?.departures ?? [],
    liveUnavailable ? [] : buses,
    lines,
    now,
  );
  const missing = query.data?.missing_routes.join(", ");
  const listed = sides.some((side) => side.rows.length > 0);
  return (
    <section className="mt-5 border-t border-line pt-4">
      <h3 className="text-xs font-semibold text-muted">
        {t`Next buses, scheduled times`}
      </h3>
      {query.isPending && (
        <p className={NOTE} role="status">{t`Loading bus times…`}</p>
      )}
      {query.isError && !query.data && (
        <div className={NOTE} role="status">
          <p>{t`Bus times aren’t available right now.`}</p>
          <Button variant="link" onClick={() => void query.refetch()}>
            {t`Try again`}
          </Button>
        </div>
      )}
      {sides.map((side) => (
        <Side
          key={side.stopId}
          side={side}
          several={sides.length > 1}
          timed={!!query.data}
          routeColors={routeColors}
          onFollow={onFollow}
        />
      ))}
      {query.data && !listed && (
        <p className={NOTE}>
          {missing
            ? t`No times to show.`
            : t`No more buses in today’s timetable.`}
        </p>
      )}
      {missing && (
        <p className={NOTE}>{t`Times for ${missing} are missing right now.`}</p>
      )}
      {liveUnavailable && (
        <p className={NOTE}>
          {t`Live buses aren’t showing right now, so a bus may be early or late.`}
        </p>
      )}
    </section>
  );
}
