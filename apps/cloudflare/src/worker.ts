import { ConfigProvider, Effect, Layer } from "effect";
import { FetchHttpClient, HttpRouter, HttpServerResponse } from "effect/http";
import { SiteRoutes, UiIndex } from "@metro/api";
import { EdgeCache, ObjectStore } from "@metro/core";
import {
  type EtaForecast,
  FleetClient,
  type FleetStatus,
  type LiveDocument,
} from "@metro/fleet";
import { ReferenceUpstreamFromConfig } from "@metro/upstream";
import type { Env } from "./env.js";
import { FLEET_NAME, stringVars } from "./fleet-object.js";
import { cacheApiEdgeCache, r2ObjectStore } from "./ports.js";

export { Compactor } from "./compactor.js";
export { FleetObject } from "./fleet-object.js";

const fleetStub = (env: Env) => env.FLEET.get(env.FLEET.idFromName(FLEET_NAME));

const fleetClient = (env: Env) =>
  FleetClient.of({
    status: Effect.promise(
      async () => (await fleetStub(env).status()) as FleetStatus,
    ),
    live: Effect.promise(
      async () => (await fleetStub(env).live()) as LiveDocument,
    ),
    eta: (busId) =>
      Effect.promise(
        async () => (await fleetStub(env).eta(busId)) as EtaForecast | null,
      ),
    restart: Effect.promise(
      async () => (await fleetStub(env).restart()) as boolean,
    ),
  });

const assetsIndex = (env: Env) => {
  const page = Effect.promise(async () => {
    const found = await env.ASSETS.fetch(
      new Request("https://assets.invalid/"),
    );
    return found.ok ? await found.text() : undefined;
  });
  return UiIndex.of({
    html: page,
    response: Effect.map(page, (html) =>
      html === undefined
        ? HttpServerResponse.text("The web app isn't deployed.", {
            status: 404,
            headers: { "cache-control": "no-store" },
          })
        : HttpServerResponse.text(html, { contentType: "text/html" }),
    ),
  });
};

export const siteLayer = (env: Env) =>
  SiteRoutes.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(FleetClient, fleetClient(env)),
        Layer.succeed(UiIndex, assetsIndex(env)),
        Layer.succeed(ObjectStore, r2ObjectStore(env.ARCHIVE)),
        Layer.succeed(EdgeCache, cacheApiEdgeCache()),
        ReferenceUpstreamFromConfig.pipe(
          Layer.provideMerge(FetchHttpClient.layer),
        ),
      ),
    ),
    Layer.provide(
      ConfigProvider.layer(ConfigProvider.fromEnvRecord(stringVars(env))),
    ),
  );

export const makeSite = (env: Env) => HttpRouter.toWebHandler(siteLayer(env));

let site: ReturnType<typeof makeSite> | undefined;

export default {
  fetch(request, env) {
    site ??= makeSite(env);
    return site.handler(request);
  },
} satisfies ExportedHandler<Env>;
