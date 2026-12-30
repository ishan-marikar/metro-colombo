import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { PageRoutes, placeName, stopSlug, UiIndex } from "@metro/api";
import { REFERENCE } from "./support/fixtures.ts";
import { harness, type HarnessOptions } from "./support/harness.ts";

const SHELL =
  '<!doctype html><head><!--seo--><title>Home</title><!--/seo--></head><body><div id="root"></div></body>';

const ui = (html: string | undefined) =>
  UiIndex.of({
    html: Effect.succeed(html),
    response: Effect.sync(() =>
      HttpServerResponse.text(html ?? "missing", {
        status: html === undefined ? 404 : 200,
        contentType: "text/html",
      }),
    ),
  });

const site = (options: HarnessOptions = {}) =>
  harness(PageRoutes, { ui: ui(SHELL), ...options });

test("a route's page names the route, links to its live map and lists its stops in three languages", async () => {
  const { get } = await site();
  const response = await get("/routes/cm06");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/html");
  assert.equal(response.headers.get("cache-control"), "no-cache");
  const body = await response.text();
  assert.match(
    body,
    /<title>CM06 bus route: Kollupitiya Circular Route, stops and live map<\/title>/,
  );
  assert.match(
    body,
    /<link rel="canonical" href="https:\/\/metro\.manasa\.ai\/routes\/CM06" \/>/,
  );
  assert.match(body, /<h2>Kollupitiya to Bambalapitiya<\/h2>/);
  assert.match(body, /<a href="\/\?line=CM06">/);
  assert.equal(body.match(/<li>/g)?.length, 4);
  assert.doesNotMatch(body, /<title>Home<\/title>/);
});

test("a route's structured data lists its stops as bus stops", async () => {
  const { get } = await site();
  const body = await (await get("/routes/CM06")).text();
  const json = /<script type="application\/ld\+json">(.*?)<\/script>/.exec(
    body,
  )?.[1];
  const graph = JSON.parse(json!)["@graph"];
  assert.equal(graph[0]["@type"], "BreadcrumbList");
  assert.equal(graph[1].itemListElement[0].item["@type"], "BusStop");
  assert.equal(graph[1].itemListElement[0].item.identifier, "KCR100");
});

test("the routes page links to every route", async () => {
  const { get } = await site();
  const body = await (await get("/routes")).text();
  assert.match(
    body,
    /<a href="\/routes\/CM06">CM06: Kollupitiya Circular Route<\/a>/,
  );
  assert.match(body, /<a href="\/routes\/CM01">/);
  assert.match(body, /href="https:\/\/metro\.manasa\.ai\/routes"/);
});

test("an unknown route is the app's page with status 404", async () => {
  const { get } = await site();
  const response = await get("/routes/CM99");
  assert.equal(response.status, 404);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(await response.text(), SHELL);
});

test("with nothing published a route is the app's page with status 503", async () => {
  const { get } = await site({ reference: null });
  const response = await get("/routes/CM06");
  assert.equal(response.status, 503);
  assert.equal(await response.text(), SHELL);
});

test("an app page without the markers is served as it is", async () => {
  const plain = "<!doctype html><title>Metro</title>";
  const { get } = await site({ ui: ui(plain) });
  const response = await get("/routes/CM06");
  assert.equal(response.status, 200);
  assert.equal(await response.text(), plain);
});

test("a missing web app keeps its own answer", async () => {
  const { get } = await site({ ui: ui(undefined) });
  assert.equal((await get("/routes/CM06")).status, 404);
});

test("the site address comes from PUBLIC_SITE_URL", async () => {
  const { get } = await site({
    env: { PUBLIC_SITE_URL: "https://metro.example/" },
  });
  const body = await (await get("/routes/CM06")).text();
  assert.match(body, /href="https:\/\/metro\.example\/routes\/CM06"/);
});

test("the sitemap lists the home page, every route, every stop and the docs", async () => {
  const { get } = await site();
  const response = await get("/sitemap.xml");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/xml");
  const locs = [...(await response.text()).matchAll(/<loc>(.*?)<\/loc>/g)].map(
    (match) => match[1],
  );
  assert.deepEqual(locs, [
    "https://metro.manasa.ai/",
    "https://metro.manasa.ai/routes",
    "https://metro.manasa.ai/routes/CM06",
    "https://metro.manasa.ai/routes/CM01",
    "https://metro.manasa.ai/stops",
    "https://metro.manasa.ai/stops/kcr100",
    "https://metro.manasa.ai/stops/kcr101",
    "https://metro.manasa.ai/stops/mkb100",
    "https://metro.manasa.ai/docs",
    "https://metro.manasa.ai/data",
  ]);
});

test("with nothing published the sitemap is 503", async () => {
  const { get } = await site({ reference: null });
  assert.equal((await get("/sitemap.xml")).status, 503);
});

test("a stop's address is its name in lower case with dashes", () => {
  assert.equal(stopSlug("Borella 02 (YMBA)"), "borella-02-ymba");
  assert.equal(stopSlug("D.S. Senanayaka College"), "d-s-senanayaka-college");
  assert.equal(stopSlug("BambalaPitiya"), "bambalapitiya");
  assert.equal(stopSlug("මාකුඹුර"), "");
});

test("a stop's page lists the routes that leave it, which way they go and the stop after", async () => {
  const { get } = await site();
  const response = await get("/stops/KCR100");
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(
    body,
    /<title>KCR100 bus stop: Lanka Metro routes and next buses<\/title>/,
  );
  assert.match(
    body,
    /<link rel="canonical" href="https:\/\/metro\.manasa\.ai\/stops\/kcr100" \/>/,
  );
  assert.match(
    body,
    /<li><a href="\/routes\/CM06">CM06<\/a> towards Bambalapitiya\. Next stop: <a href="\/stops\/kcr101">KCR101<\/a><\/li>/,
  );
  assert.equal(body.match(/<li>/g)?.length, 1);
  assert.match(body, /<a href="\/\?stop=kcr100">/);
  assert.match(body, /"@type":"BusStop"/);
});

test("a stop where every bus ends its trip says so", async () => {
  const { get } = await site();
  const body = await (await get("/stops/mkb100")).text();
  assert.match(body, /Lanka Metro buses end their trips at MKB100\./);
  assert.doesNotMatch(body, /<li>/);
});

test("the stops page links to every stop", async () => {
  const { get } = await site();
  const body = await (await get("/stops")).text();
  assert.equal(body.match(/<a href="\/stops\//g)?.length, 3);
});

test("a route's stops link to their own pages", async () => {
  const { get } = await site();
  const body = await (await get("/routes/CM06")).text();
  assert.match(body, /<li><a href="\/stops\/kcr100">KCR100<\/a><\/li>/);
});

test("an unknown stop is the app's page with status 404", async () => {
  const { get } = await site();
  assert.equal((await get("/stops/nowhere")).status, 404);
});

test("the sitemap keeps its routes when a route's stops can't be read", async () => {
  const { "stops/CM01": _, ...rest } = REFERENCE;
  const { get } = await site({ reference: rest });
  const body = await (await get("/sitemap.xml")).text();
  assert.match(body, /\/routes\/CM01</);
  assert.doesNotMatch(body, /\/stops/);
});

test("a place name in capitals is put in title case", () => {
  assert.equal(placeName("COLOMBO FORT"), "Colombo Fort");
  assert.equal(placeName("Makumbura"), "Makumbura");
});
