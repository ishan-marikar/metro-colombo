import { Config, Option, Redacted } from "effect";

export const LiveFeedConfig = Config.Literals(["guest", "replay"], "LIVE_FEED");

export type Relay = {
  readonly base: string;
  readonly secret: Redacted.Redacted<string>;
};

// Guest-token and snapshot calls can go through relays, for when upstream refuses them from where we run.
// METRO_RELAY_URL lists one or more, comma-separated, sharing METRO_RELAY_SECRET; the first also carries public reference calls.
const RelaysConfig = Config.option(
  Config.all({
    bases: Config.String("METRO_RELAY_URL"),
    secret: Config.Redacted("METRO_RELAY_SECRET"),
  }),
).pipe(
  Config.map((option): ReadonlyArray<Relay> =>
    Option.match(option, {
      onNone: () => [],
      onSome: ({ bases, secret }) =>
        bases
          .split(",")
          .map((base) => base.trim())
          .filter((base) => base !== "")
          .map((base) => ({ base, secret })),
    }),
  ),
);

export const LankaMetroConfig = Config.all({
  eimskyBase: Config.String("EIMSKY_BASE").pipe(
    Config.withDefault("https://metrobusapiprod.eimsky.com"),
  ),
  relays: RelaysConfig,
}).pipe(
  Config.map(({ eimskyBase, relays }) => ({
    eimskyBase,
    relays,
    relay: Option.fromUndefinedOr(relays[0]),
  })),
);

// A relay stands in for upstream when it refuses calls from this network.
export const relayBase = (
  eimskyBase: string,
  relay: Option.Option<Relay>,
): string =>
  Option.match(relay, {
    onNone: () => eimskyBase,
    onSome: (value) => value.base.replace(/\/+$/, ""),
  });

export const relayRequestHeaders = (
  relay: Option.Option<Relay>,
): Readonly<Record<string, string>> =>
  Option.match(relay, {
    onNone: () => ({}),
    onSome: (value) => ({
      "x-relay-secret": Redacted.value(value.secret),
    }),
  });

export const ReplayConfig = Config.all({
  date: Config.String("REPLAY_DATE"),
  speed: Config.Number("REPLAY_SPEED").pipe(Config.withDefault(1)),
});

export const UpstreamKindConfig = Config.Literals(
  ["public", "proxy"],
  "UPSTREAM",
);

export const ProxyConfig = Config.String("UPSTREAM_PROXY_URL");

export const ReferenceConfig = Config.all({
  occasionsIcsUrl: Config.String("OCCASIONS_ICS_URL").pipe(
    Config.withDefault(
      "https://ics.calendarlabs.com/517/c90b2261/Sri_Lanka_Holidays.ics",
    ),
  ),
});
