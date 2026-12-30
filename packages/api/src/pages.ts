import { Effect, Layer } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { ReferenceName, RoutesFile, type S, StopsFile } from "@metro/core";
import { ApiConfig } from "./config.js";
import { ReferenceReader } from "./reader.js";
import { CACHE } from "./responses.js";
import { UiIndex } from "./ui.js";

export type Page = {
  readonly path: string;
  readonly title: string;
  readonly description: string;
  /** Shown until the app starts, and all that a reader without JavaScript gets. */
  readonly body: string;
  readonly structuredData?: unknown;
};

export const escapeHtml = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

const HEAD = /<!--seo-->[\s\S]*?<!--\/seo-->/;
const ROOT = '<div id="root"></div>';
const BODY_STYLE = "max-width:46rem;margin:0 auto;padding:24px;line-height:1.5";

const headTags = (page: Page, siteUrl: string) => {
  const url = `${siteUrl}${page.path}`;
  const title = escapeHtml(page.title);
  const description = escapeHtml(page.description);
  const tags = [
    `<title>${title}</title>`,
    `<meta name="description" content="${description}" />`,
    `<link rel="canonical" href="${url}" />`,
    `<meta property="og:type" content="website" />`,
    `<meta property="og:site_name" content="Metro Colombo" />`,
    `<meta property="og:url" content="${url}" />`,
    `<meta property="og:title" content="${title}" />`,
    `<meta property="og:description" content="${description}" />`,
    `<meta property="og:image" content="${siteUrl}/og.jpg" />`,
    `<meta property="og:image:width" content="1200" />`,
    `<meta property="og:image:height" content="630" />`,
    `<meta name="twitter:card" content="summary_large_image" />`,
  ];
  if (page.structuredData !== undefined)
    tags.push(
      `<script type="application/ld+json">${JSON.stringify(page.structuredData).replaceAll("<", "\\u003c")}</script>`,
    );
  return tags.join("\n    ");
};

/** The app's page with a page's own head and readable content, or undefined when the app's page has no place for them. */
export const renderPage = (shell: string, page: Page, siteUrl: string) =>
  HEAD.test(shell) && shell.includes(ROOT)
    ? shell
        .replace(HEAD, () => `<!--seo-->${headTags(page, siteUrl)}<!--/seo-->`)
        .replace(
          ROOT,
          () =>
            `<div id="root"><main style="${BODY_STYLE}">${page.body}</main></div>`,
        )
    : undefined;

/** Route ends sometimes come in capitals ("COLOMBO FORT"). */
export const placeName = (name: string) =>
  name === name.toUpperCase()
    ? name.toLowerCase().replace(/\b\p{L}/gu, (letter) => letter.toUpperCase())
    : name;

const between = (route: S.Route) => {
  const [first] = route.directions;
  return first
    ? `${placeName(first.start_location)} and ${placeName(first.end_location)}`
    : route.name;
};

const stopNames = (stop: S.Stop) =>
  [stop.stop_name_en, stop.stop_name_si, stop.stop_name_tm]
    .filter((name, index, all) => name && all.indexOf(name) === index)
    .map(escapeHtml)
    .join(" · ");

/** A stop's name as it appears in its address; the web app builds the same one. */
export const stopSlug = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

export type StopService = {
  readonly route: string;
  readonly towards: string;
  readonly next: string | undefined;
};

/** Every platform that shares a name, as the one place riders know it as. */
export type StopGroup = {
  readonly slug: string;
  readonly stop: S.Stop;
  readonly codes: readonly string[];
  readonly services: readonly StopService[];
};

export const groupStops = (
  routes: readonly S.Route[],
  files: readonly (readonly S.RouteStops[])[],
): readonly StopGroup[] => {
  const groups = new Map<
    string,
    { stop: S.Stop; codes: string[]; services: StopService[] }
  >();
  routes.forEach((route, index) => {
    for (const direction of route.directions) {
      const stops =
        files[index]?.find((entry) => entry.direction_id === direction.id)
          ?.stops ?? [];
      stops.forEach((stop, position) => {
        const slug = stopSlug(stop.stop_name_en);
        if (!slug) return;
        const group = groups.get(slug) ?? { stop, codes: [], services: [] };
        groups.set(slug, group);
        if (!group.codes.includes(stop.stop_code))
          group.codes.push(stop.stop_code);
        // The last stop of a direction is where its buses end, not somewhere they leave from.
        const next = stops[position + 1]?.stop_name_en;
        if (
          next !== undefined &&
          !group.services.some(
            (service) =>
              service.route === route.code &&
              service.towards === placeName(direction.end_location),
          )
        )
          group.services.push({
            route: route.code,
            towards: placeName(direction.end_location),
            next,
          });
      });
    }
  });
  return [...groups]
    .map(([slug, group]) => ({ slug, ...group }))
    .sort((a, b) => a.stop.stop_name_en.localeCompare(b.stop.stop_name_en));
};

export const stopsPage = (groups: readonly StopGroup[]): Page => ({
  path: "/stops",
  title: "Lanka Metro bus stops in Colombo: every stop and its routes",
  description: `All ${groups.length} Lanka Metro Transit bus stops in Colombo, in English, Sinhala and Tamil, with the routes that call at each and the next buses. Free, unofficial.`,
  body: [
    "<h1>Lanka Metro bus stops in Colombo</h1>",
    "<p>Every Lanka Metro Transit stop and the routes that call there.</p>",
    "<ul>",
    ...groups.map(
      (group) =>
        `<li><a href="/stops/${group.slug}">${stopNames(group.stop)}</a></li>`,
    ),
    "</ul>",
    '<p><a href="/routes">All Lanka Metro bus routes</a></p>',
  ].join(""),
});

export const stopPage = (group: StopGroup): Page => {
  const name = group.stop.stop_name_en;
  const codes = [...new Set(group.services.map((service) => service.route))];
  const served =
    codes.length > 0
      ? `Lanka Metro ${codes.length === 1 ? "route" : "routes"} ${codes.join(", ")} ${codes.length === 1 ? "stops" : "stop"} at ${name}.`
      : `Lanka Metro buses end their trips at ${name}.`;
  return {
    path: `/stops/${group.slug}`,
    title: `${name} bus stop: Lanka Metro routes and next buses`,
    description: `${served} See which way each bus goes, the stop that comes next and the next buses from ${name}. Free, unofficial.`,
    body: [
      `<h1>${escapeHtml(name)} bus stop</h1>`,
      `<p>${stopNames(group.stop)}</p>`,
      `<p>${escapeHtml(served)}</p>`,
      `<p><a href="/?stop=${group.slug}">See the next buses from ${escapeHtml(name)}</a></p>`,
      "<ul>",
      ...group.services.map(
        (service) =>
          `<li><a href="/routes/${encodeURIComponent(service.route)}">${escapeHtml(service.route)}</a> towards ${escapeHtml(service.towards)}${
            service.next === undefined
              ? ""
              : `. Next stop: <a href="/stops/${stopSlug(service.next)}">${escapeHtml(service.next)}</a>`
          }</li>`,
      ),
      "</ul>",
      '<p><a href="/stops">All Lanka Metro bus stops</a></p>',
    ].join(""),
    structuredData: {
      "@context": "https://schema.org",
      "@type": "BusStop",
      name,
      alternateName: [group.stop.stop_name_si, group.stop.stop_name_tm].filter(
        (other) => other && other !== name,
      ),
      identifier: group.codes,
      geo: {
        "@type": "GeoCoordinates",
        latitude: group.stop.latitude,
        longitude: group.stop.longitude,
      },
    },
  };
};

export const routesPage = (routes: readonly S.Route[]): Page => ({
  path: "/routes",
  title: "Lanka Metro bus routes in Colombo: every route and its stops",
  description: `All ${routes.length} Lanka Metro Transit bus routes in Colombo, with every stop in English, Sinhala and Tamil and the buses on each route live. Free, unofficial.`,
  body: [
    "<h1>Lanka Metro bus routes in Colombo</h1>",
    "<p>Every Lanka Metro Transit route, its stops and where its buses are now.</p>",
    "<ul>",
    ...routes.map(
      (route) =>
        `<li><a href="/routes/${encodeURIComponent(route.code)}">${escapeHtml(route.code)}: ${escapeHtml(route.name)}</a></li>`,
    ),
    "</ul>",
    '<p><a href="/stops">All Lanka Metro bus stops</a></p>',
    '<p><a href="/">Plan a trip or see the live map</a></p>',
  ].join(""),
});

export const routePage = (
  route: S.Route,
  directions: readonly S.RouteStops[],
  siteUrl: string,
): Page => {
  const path = `/routes/${encodeURIComponent(route.code)}`;
  const longest = Math.max(0, ...directions.map((d) => d.stops.length));
  const sections = route.directions.flatMap((direction) => {
    const found = directions.find((d) => d.direction_id === direction.id);
    return found
      ? [
          `<h2>${escapeHtml(placeName(direction.start_location))} to ${escapeHtml(placeName(direction.end_location))}</h2>`,
          "<ol>",
          ...found.stops.map(
            (stop) =>
              `<li><a href="/stops/${stopSlug(stop.stop_name_en)}">${stopNames(stop)}</a></li>`,
          ),
          "</ol>",
        ]
      : [];
  });
  return {
    path,
    title: `${route.code} bus route: ${route.name}, stops and live map`,
    description: `Lanka Metro route ${route.code} runs between ${between(route)}. See all ${longest} stops in English, Sinhala and Tamil and where its buses are right now. Free, unofficial.`,
    body: [
      `<h1>${escapeHtml(route.code)} bus route: ${escapeHtml(route.name)}</h1>`,
      `<p>Lanka Metro Transit route ${escapeHtml(route.code)} runs between ${escapeHtml(between(route))}.</p>`,
      `<p><a href="/?line=${encodeURIComponent(route.code)}">See ${escapeHtml(route.code)} buses live on the map</a></p>`,
      ...sections,
      '<p><a href="/routes">All Lanka Metro bus routes</a></p>',
    ].join(""),
    structuredData: {
      "@context": "https://schema.org",
      "@graph": [
        {
          "@type": "BreadcrumbList",
          itemListElement: [
            ["Metro Colombo", "/"],
            ["Bus routes", "/routes"],
            [route.code, path],
          ].map(([name, item], index) => ({
            "@type": "ListItem",
            position: index + 1,
            name,
            item: `${siteUrl}${item}`,
          })),
        },
        ...directions.map((direction) => ({
          "@type": "ItemList",
          name: `${route.code} stops, ${direction.direction_label}`,
          itemListElement: direction.stops.map((stop, index) => ({
            "@type": "ListItem",
            position: index + 1,
            item: {
              "@type": "BusStop",
              name: stop.stop_name_en,
              identifier: stop.stop_code,
              geo: {
                "@type": "GeoCoordinates",
                latitude: stop.latitude,
                longitude: stop.longitude,
              },
            },
          })),
        })),
      ],
    },
  };
};

export const sitemap = (
  routes: readonly S.Route[],
  stops: readonly StopGroup[],
  siteUrl: string,
) =>
  [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...[
      "/",
      "/routes",
      ...routes.map((route) => `/routes/${encodeURIComponent(route.code)}`),
      ...(stops.length > 0 ? ["/stops"] : []),
      ...stops.map((group) => `/stops/${group.slug}`),
      "/docs",
      "/data",
    ].map((path) => `  <url><loc>${escapeHtml(siteUrl + path)}</loc></url>`),
    "</urlset>",
    "",
  ].join("\n");

const html = (body: string, status: number, cacheControl: string) =>
  HttpServerResponse.text(body, {
    status,
    contentType: "text/html",
    headers: { "cache-control": cacheControl },
  });

export const PageRoutes = Layer.unwrap(
  Effect.gen(function* () {
    const reader = yield* ReferenceReader;
    const ui = yield* UiIndex;
    const siteUrl = (yield* ApiConfig).siteUrl.replace(/\/+$/, "");
    const routes = reader.typed(ReferenceName.routes, RoutesFile);

    // The app's own page still works out what to show when there is nothing to add to it.
    const plain = (status: number) =>
      Effect.flatMap(ui.html, (shell) =>
        shell === undefined
          ? ui.response
          : Effect.succeed(html(shell, status, CACHE.none)),
      );

    const page = <R>(build: Effect.Effect<Page | undefined, unknown, R>) =>
      Effect.gen(function* () {
        const shell = yield* ui.html;
        if (shell === undefined) return yield* ui.response;
        const built = yield* build;
        if (built === undefined) return yield* plain(404);
        const rendered = renderPage(shell, built, siteUrl);
        // Not kept: a new deploy changes the files the page loads.
        return html(rendered ?? shell, 200, "no-cache");
      }).pipe(
        Effect.catch((error) =>
          Effect.andThen(
            Effect.logWarning("page data unavailable", error),
            plain(503),
          ),
        ),
      );

    const route = Effect.gen(function* () {
      const { code = "" } = yield* HttpRouter.params;
      const found = (yield* routes).find(
        (candidate) => candidate.code.toLowerCase() === code.toLowerCase(),
      );
      if (!found) return undefined;
      const stops = yield* reader.typed(
        ReferenceName.stops(found.code),
        StopsFile,
      );
      return routePage(found, stops, siteUrl);
    });

    const stops = Effect.gen(function* () {
      const list = yield* routes;
      const files = yield* Effect.forEach(list, (item) =>
        reader.typed(ReferenceName.stops(item.code), StopsFile),
      );
      return groupStops(list, files);
    });

    const stop = Effect.gen(function* () {
      const { slug = "" } = yield* HttpRouter.params;
      const found = (yield* stops).find(
        (group) => group.slug === slug.toLowerCase(),
      );
      return found && stopPage(found);
    });

    // A route whose stops can't be read leaves the stops out, not the whole sitemap.
    const listed = Effect.all([
      routes,
      Effect.catch(stops, () => Effect.succeed<readonly StopGroup[]>([])),
    ]);

    const map = listed.pipe(
      Effect.map(([list, groups]) =>
        HttpServerResponse.text(sitemap(list, groups, siteUrl), {
          contentType: "application/xml",
          headers: { "cache-control": CACHE.reference },
        }),
      ),
      Effect.catch((error) =>
        Effect.as(
          Effect.logWarning("sitemap unavailable", error.message),
          HttpServerResponse.text("", {
            status: 503,
            headers: { "cache-control": CACHE.none },
          }),
        ),
      ),
    );

    return HttpRouter.addAll([
      HttpRouter.route("GET", "/routes", page(Effect.map(routes, routesPage))),
      HttpRouter.route("GET", "/routes/:code", page(route)),
      HttpRouter.route("GET", "/stops", page(Effect.map(stops, stopsPage))),
      HttpRouter.route("GET", "/stops/:slug", page(stop)),
      HttpRouter.route("GET", "/sitemap.xml", map),
    ]);
  }),
);
