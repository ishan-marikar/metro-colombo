import { type Config, Effect, Layer } from "effect";
import type { HttpClient } from "effect/http";
import type { ObjectStore, StateStore } from "@metro/core";
import { AuthClient } from "./auth.js";
import { LiveFeedConfig, UpstreamKindConfig } from "./config.js";
import { GuestFleetFeed } from "./guest-feed.js";
import { type FeedError, type LiveFeed } from "./live-feed.js";
import { ProxyUpstream } from "./proxy.js";
import { PublicReference } from "./public-reference.js";
import type { ReferenceUpstream } from "./reference.js";
import { ReplayFeed } from "./replay.js";

type FeedLayer = Layer.Layer<
  LiveFeed,
  Config.ConfigError | FeedError,
  ObjectStore | StateStore | HttpClient.HttpClient
>;

export const LiveFeedFromConfig: FeedLayer = Layer.unwrap(
  Effect.gen(function* () {
    const kind = yield* LiveFeedConfig;
    const layer: FeedLayer =
      kind === "replay"
        ? ReplayFeed
        : GuestFleetFeed.pipe(Layer.provide(AuthClient.layer));
    return layer;
  }),
);

type ReferenceLayer = Layer.Layer<
  ReferenceUpstream,
  Config.ConfigError,
  HttpClient.HttpClient
>;

export const ReferenceUpstreamFromConfig: ReferenceLayer = Layer.unwrap(
  Effect.gen(function* () {
    const kind = yield* UpstreamKindConfig;
    return kind === "proxy" ? ProxyUpstream : PublicReference;
  }),
);
