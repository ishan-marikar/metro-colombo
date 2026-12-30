import { useMemo, useState } from "react";
import { Trans, useLingui } from "@lingui/react/macro";
import { Link } from "@tanstack/react-router";
import { ArrowRight, ChevronRight, Search } from "lucide-react";
import { useRoutes, useStopCatalog } from "./api";
import { DOCS_TITLE } from "./classNames";
import { RouteChip } from "./components/RouteChip";
import { buttonClass } from "./components/ui/Button";
import { towards } from "./i18n";
import { useLanguage } from "./lib/language";
import {
  departuresFrom,
  otherNames,
  stopMatches,
  stopSlug,
  STOPS_TITLE,
  stopTitle,
} from "./lib/routeLink";
import {
  CARD_LINK,
  type Crumb,
  Page,
  Sections,
  TEXT_LINK,
  useTitle,
} from "./RoutePages";
import { placeName, stopName } from "./types";
import type { CatalogStop, Route } from "./types";

const NO_ROUTES: Route[] = [];

function useStops() {
  const routes = useRoutes().data ?? NO_ROUTES;
  const catalog = useStopCatalog(routes);
  return { routes, ...catalog };
}

export function StopsIndex() {
  useTitle(STOPS_TITLE);
  const { t } = useLingui();
  const { language } = useLanguage();
  const { stops } = useStops();
  const [query, setQuery] = useState("");
  // Platforms far apart share a name and a page, so each name is listed once.
  const groups = useMemo(() => {
    const seen = new Set<string>();
    const byLetter = new Map<string, { stop: CatalogStop; name: string }[]>();
    stops
      .filter((stop) => {
        const slug = stopSlug(stop.stop_name_en);
        if (!slug || seen.has(slug) || !stopMatches(stop, query)) return false;
        seen.add(slug);
        return true;
      })
      .map((stop) => ({ stop, name: stopName(stop, language) }))
      .sort((a, b) => a.name.localeCompare(b.name, language))
      .forEach((entry) => {
        const letter = [...entry.name][0]?.toUpperCase() ?? "";
        byLetter.set(letter, [...(byLetter.get(letter) ?? []), entry]);
      });
    return [...byLetter];
  }, [stops, query, language]);
  return (
    <Page>
      <Sections />
      <h1 className={DOCS_TITLE}>
        <Trans>Lanka Metro bus stops</Trans>
      </h1>
      <p className="text-xl text-muted max-md:text-lg">
        <Trans>Every stop and the routes that call there.</Trans>
      </p>
      <label className="relative mt-7 block">
        <Search
          className="pointer-events-none absolute top-1/2 left-4 -translate-y-1/2 text-muted"
          size={18}
          aria-hidden="true"
        />
        <input
          type="search"
          className="min-h-13 w-full rounded-md border border-line bg-card pr-4 pl-11 text-base placeholder:text-muted"
          placeholder={t`Find a stop`}
          aria-label={t`Find a stop`}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </label>
      {groups.length === 0 && stops.length > 0 && (
        <p className="mt-6 text-muted">
          <Trans>No stop matches that.</Trans>
        </p>
      )}
      {groups.map(([letter, entries]) => (
        <section
          key={letter}
          className="mt-7 grid grid-cols-[2.5rem_1fr] gap-x-2 border-t border-line pt-4"
        >
          <h2 className="text-lg leading-snug font-bold text-muted">
            {letter}
          </h2>
          <ul className="columns-2 gap-8 max-md:columns-1">
            {entries.map(({ stop, name }) => (
              <li key={stop.id} className="mb-2 break-inside-avoid">
                <Link
                  className={TEXT_LINK}
                  to="/stops/$slug"
                  params={{ slug: stopSlug(stop.stop_name_en) }}
                >
                  {name}
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </Page>
  );
}

export function StopDetail({ slug }: { slug: string }) {
  const { i18n, t } = useLingui();
  const { language } = useLanguage();
  const { routes, stops, lines, loading } = useStops();
  const here = useMemo(
    () => stops.filter((stop) => stopSlug(stop.stop_name_en) === slug),
    [stops, slug],
  );
  const departures = useMemo(
    () => departuresFrom(new Set(here.flatMap((stop) => stop.ids)), lines),
    [here, lines],
  );
  const [stop] = here;
  useTitle(stop && stopTitle(stop.stop_name_en));
  const stopsCrumb: Crumb = { label: <Trans>Bus stops</Trans>, to: "/stops" };
  if (!stop)
    return (
      <Page crumbs={[stopsCrumb]}>
        {!loading && routes.length > 0 && (
          <h1 className={DOCS_TITLE}>
            <Trans>There's no stop by that name</Trans>
          </h1>
        )}
      </Page>
    );
  const name = stopName(stop, language);
  const others = otherNames(stop, name);
  const byName = (english: string) =>
    stops.find(
      (item) =>
        item.stop_name_en.trim().toLowerCase() === english.toLowerCase(),
    );
  const place = (english: string) => {
    const known = byName(english);
    return known ? stopName(known, language) : placeName(english);
  };
  return (
    <Page crumbs={[stopsCrumb, { label: name }]}>
      <h1 className={DOCS_TITLE}>
        <Trans>{name} bus stop</Trans>
      </h1>
      {others.length > 0 && (
        <p className="text-xl text-muted max-md:text-lg">
          {others.join(" · ")}
        </p>
      )}
      <p className="mt-5">
        <Link
          className={buttonClass({ variant: "primary", size: "lg" })}
          to="/"
          search={{ stop: slug }}
        >
          <Trans>See the next buses from {name}</Trans>
          <ArrowRight size={18} aria-hidden="true" />
        </Link>
      </p>
      {departures.length > 0 && (
        <>
          <h2 className="mt-9 mb-3 text-lg leading-snug font-semibold">
            <Trans>Buses from here</Trans>
          </h2>
          <ul className="flex flex-col gap-2.5">
            {departures.map((departure) => {
              const next = stops.find((item) =>
                item.ids.includes(departure.next),
              );
              const alight = next && stopName(next, language);
              return (
                <li key={`${departure.route} ${departure.towards}`}>
                  <Link
                    className={CARD_LINK}
                    to="/routes/$code"
                    params={{ code: departure.route }}
                  >
                    <RouteChip
                      code={departure.route}
                      color={
                        routes.find((route) => route.code === departure.route)
                          ?.color_hex
                      }
                    />
                    <span className="min-w-0 flex-1">
                      <strong className="block text-base leading-snug">
                        {towards(i18n, place(departure.towards))}
                      </strong>
                      {alight && (
                        <span className="mt-0.5 block text-sm text-muted">
                          {t`Next stop: ${alight}`}
                        </span>
                      )}
                    </span>
                    <ChevronRight className="shrink-0 text-faint" size={20} />
                  </Link>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </Page>
  );
}
