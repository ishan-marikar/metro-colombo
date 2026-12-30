import { Fragment, useEffect, useMemo, type ReactNode } from "react";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { Link } from "@tanstack/react-router";
import { ArrowRight, ChevronRight } from "lucide-react";
import { useLive, useRoutes, useRouteStops, useStopCatalog } from "./api";
import { DOCS_TITLE, HEADER_LINK } from "./classNames";
import { AppHeader } from "./components/AppHeader";
import { LanguageSwitcher } from "./components/LanguageSwitcher";
import { RouteChip } from "./components/RouteChip";
import { Badge } from "./components/ui/Badge";
import { buttonClass } from "./components/ui/Button";
import { cardClass } from "./components/ui/Card";
import { towards } from "./i18n";
import { useLanguage } from "./lib/language";
import { routeColor } from "./lib/routeColor";
import {
  liveCounts,
  otherNames,
  ROUTES_TITLE,
  routeTitle,
  stopSlug,
} from "./lib/routeLink";
import { placeName, stopName } from "./types";
import type { Route } from "./types";

const NO_ROUTES: Route[] = [];
const MAIN =
  "mx-auto max-w-190 px-6 pt-7 pb-20 max-md:px-4.5 max-md:pt-5 max-md:pb-16";
export const CARD_LINK = `${cardClass()} flex min-h-18 items-center gap-3 px-4 py-3.5 hover-fine:border-line-strong`;
export const TEXT_LINK =
  "font-semibold underline-offset-2 hover-fine:underline";

export function useTitle(title: string | undefined) {
  useEffect(() => {
    if (!title) return;
    const previous = document.title;
    document.title = title;
    return () => {
      document.title = previous;
    };
  }, [title]);
}

export interface Crumb {
  label: ReactNode;
  to?: "/routes" | "/stops";
}

export function Page({
  crumbs,
  children,
}: {
  crumbs?: Crumb[];
  children: ReactNode;
}) {
  const { t } = useLingui();
  return (
    <div className="min-h-dvh bg-paper">
      <AppHeader homeLabel="Metro home">
        <div className="flex items-center gap-4 max-md:gap-2.5">
          <Link className={`${HEADER_LINK} max-md:text-sm`} to="/">
            <Trans>Back to the map</Trans>
          </Link>
          <LanguageSwitcher />
        </div>
      </AppHeader>
      <main className={MAIN}>
        {crumbs && (
          <nav
            aria-label={t`You are here`}
            className="mb-5 flex flex-wrap items-center gap-1.5 text-sm text-muted"
          >
            {crumbs.map((crumb, index) => (
              <Fragment key={index}>
                {index > 0 && <ChevronRight size={14} aria-hidden="true" />}
                {crumb.to ? (
                  <Link className={TEXT_LINK} to={crumb.to}>
                    {crumb.label}
                  </Link>
                ) : (
                  <span aria-current="page">{crumb.label}</span>
                )}
              </Fragment>
            ))}
          </nav>
        )}
        {children}
        <p className="mt-12 border-t border-line pt-5 text-sm text-muted">
          <Trans>
            Not run by Lanka Metro Transit. For planning trips, not for tickets
            or official service information.
          </Trans>
        </p>
      </main>
    </div>
  );
}

const SECTION =
  "flex min-h-11 items-center justify-center rounded-md px-4 text-base font-semibold text-muted hover-fine:bg-tint-50";
const SECTION_ACTIVE =
  "bg-field text-ink shadow-[inset_0_-3px_0_var(--color-stripe)] hover-fine:bg-field";

/** Switches between the list of routes and the list of stops. */
export function Sections() {
  return (
    <nav className="mb-7 grid max-w-80 grid-cols-2 gap-2">
      <Link
        className={SECTION}
        activeProps={{ className: SECTION_ACTIVE }}
        to="/routes"
      >
        <Trans>Bus routes</Trans>
      </Link>
      <Link
        className={SECTION}
        activeProps={{ className: SECTION_ACTIVE }}
        to="/stops"
      >
        <Trans>Bus stops</Trans>
      </Link>
    </nav>
  );
}

function useLiveCounts(routes: Route[]) {
  const buses = useLive().data?.buses;
  return useMemo(() => liveCounts(buses ?? [], routes), [buses, routes]);
}

function LiveBadge({ live }: { live: number }) {
  if (live <= 0) return null;
  return (
    <Badge>
      <span className="mr-1 size-1.5 rounded-full bg-live" aria-hidden="true" />
      <Trans>{live} live</Trans>
    </Badge>
  );
}

export function RoutesIndex() {
  useTitle(ROUTES_TITLE);
  const { language } = useLanguage();
  const routes = useRoutes().data ?? NO_ROUTES;
  const catalog = useStopCatalog(routes);
  const live = useLiveCounts(routes);
  const place = (name: string) => {
    const known = catalog.stops.find(
      (stop) => stop.stop_name_en.trim().toLowerCase() === name.toLowerCase(),
    );
    return known ? stopName(known, language) : placeName(name);
  };
  return (
    <Page>
      <Sections />
      <h1 className={DOCS_TITLE}>
        <Trans>Lanka Metro bus routes</Trans>
      </h1>
      <p className="text-xl text-muted max-md:text-lg">
        <Trans>Every route, its stops and where its buses are now.</Trans>
      </p>
      <ul className="mt-7 flex flex-col gap-2.5">
        {routes.map((route) => {
          const [first] = route.directions;
          const count = catalog.lines.find((line) => line.route === route.code)
            ?.stopIds.length;
          return (
            <li key={route.code}>
              <Link
                className={CARD_LINK}
                to="/routes/$code"
                params={{ code: route.code }}
              >
                <RouteChip code={route.code} color={route.color_hex} />
                <span className="min-w-0 flex-1">
                  <strong className="block text-base leading-snug">
                    {first
                      ? `${place(first.start_location)} ⇄ ${place(first.end_location)}`
                      : placeName(route.name)}
                  </strong>
                  <span className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted">
                    {count !== undefined && (
                      <Plural value={count} one="# stop" other="# stops" />
                    )}
                    <LiveBadge live={live.get(route.code) ?? 0} />
                  </span>
                </span>
                <ChevronRight className="shrink-0 text-faint" size={20} />
              </Link>
            </li>
          );
        })}
      </ul>
    </Page>
  );
}

function DirectionStops({
  route,
  directionId,
}: {
  route: Route;
  directionId: string;
}) {
  const { i18n, t } = useLingui();
  const { language } = useLanguage();
  const stops = useRouteStops(route.code, directionId).data?.stops;
  if (!stops?.length) return null;
  const color = routeColor(route.color_hex);
  const startName = stopName(stops[0], language);
  const last = stops.length - 1;
  const count = stops.length;
  return (
    <section className={`${cardClass()} px-5 pt-4.5 pb-5 max-md:px-4`}>
      <h2 className="text-lg leading-snug font-semibold">
        {towards(i18n, stopName(stops[last], language))}
      </h2>
      <p className="mt-0.5 text-sm text-muted">
        {t`from ${startName}`} ·{" "}
        <Plural value={count} one="# stop" other="# stops" />
      </p>
      <ol className="mt-5">
        {stops.map((stop, index) => {
          const name = stopName(stop, language);
          const others = otherNames(stop, name);
          const end = index === 0 || index === last;
          return (
            <li key={stop.id} className="relative flex gap-3.5 pb-4 last:pb-0">
              {index < last && (
                <span
                  className="absolute top-3 -bottom-3 left-[5px] w-0.5"
                  style={{ background: color }}
                  aria-hidden="true"
                />
              )}
              <span
                className="relative z-10 mt-1.5 size-3 shrink-0 rounded-full border-2 bg-card"
                style={{
                  borderColor: color,
                  background: end ? color : undefined,
                }}
                aria-hidden="true"
              />
              <span className="min-w-0">
                <Link
                  className={`${TEXT_LINK} block leading-snug`}
                  to="/stops/$slug"
                  params={{ slug: stopSlug(stop.stop_name_en) }}
                >
                  {name}
                </Link>
                {others.length > 0 && (
                  <span className="mt-0.5 block text-sm leading-snug text-muted">
                    {others.join(" · ")}
                  </span>
                )}
              </span>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

export function RouteDetail({ code }: { code: string }) {
  const query = useRoutes();
  const routes = query.data ?? NO_ROUTES;
  const route = routes.find(
    (item) => item.code.toLowerCase() === code.toLowerCase(),
  );
  const live = useLiveCounts(routes);
  useTitle(route && routeTitle(route.code, route.name));
  const routesCrumb: Crumb = {
    label: <Trans>Bus routes</Trans>,
    to: "/routes",
  };
  if (!route)
    return (
      <Page crumbs={[routesCrumb, { label: code }]}>
        {query.isSuccess && (
          <h1 className={DOCS_TITLE}>
            <Trans>There's no route {code}</Trans>
          </h1>
        )}
      </Page>
    );
  const line = route.code;
  return (
    <Page crumbs={[routesCrumb, { label: line }]}>
      <div className="flex items-center gap-2.5">
        <RouteChip code={route.code} color={route.color_hex} />
        <LiveBadge live={live.get(route.code) ?? 0} />
      </div>
      <h1 className={DOCS_TITLE}>{placeName(route.name)}</h1>
      <p className="mt-5">
        <Link
          className={buttonClass({ variant: "primary", size: "lg" })}
          to="/"
          search={{ line }}
        >
          <Trans>See {line} buses live on the map</Trans>
          <ArrowRight size={18} aria-hidden="true" />
        </Link>
      </p>
      <div className="mt-8 grid items-start gap-4 md:grid-cols-2">
        {route.directions.map((direction) => (
          <DirectionStops
            key={direction.id}
            route={route}
            directionId={direction.id}
          />
        ))}
      </div>
    </Page>
  );
}
