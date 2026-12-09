import { Context, Data, Effect, Layer, Option, Schema } from "effect";
import { HttpBody, HttpClient } from "effect/http";
import {
  LankaMetroConfig,
  type Relay,
  relayBase,
  relayRequestHeaders,
} from "./config.js";

export class AuthHttpError extends Data.TaggedError("AuthHttpError")<{
  readonly endpoint: string;
  readonly message: string;
  readonly status?: number;
  readonly retryAfterMs?: number;
}> {}

const REQUEST_TIMEOUT = "15 seconds";

export type GuestToken = {
  readonly token: string;
  readonly expiresInSeconds: number;
};

const GuestResponse = Schema.Struct({
  data: Schema.Struct({
    guest_token: Schema.String,
    expires_in: Schema.Number,
  }),
});

const RateLimited = Schema.Struct({
  error: Schema.Struct({
    details: Schema.Struct({ retry_after_seconds: Schema.Number }),
  }),
});

const retryAfterMs = (body: unknown) =>
  Option.match(Schema.decodeUnknownOption(RateLimited)(body), {
    onNone: () => ({}),
    onSome: ({ error }) => ({
      retryAfterMs: error.details.retry_after_seconds * 1000,
    }),
  });

export type AuthClientShape = {
  // Without a relay it goes through the first configured one, or straight to upstream.
  readonly guest: (
    via?: Option.Option<Relay>,
  ) => Effect.Effect<GuestToken, AuthHttpError>;
};

export class AuthClient extends Context.Service<AuthClient, AuthClientShape>()(
  "metro/AuthClient",
) {
  static readonly layer = Layer.effect(
    AuthClient,
    Effect.gen(function* () {
      const { eimskyBase, relay } = yield* LankaMetroConfig;
      const http = yield* HttpClient.HttpClient;

      return AuthClient.of({
        guest: (via = relay) =>
          http
            .post(
              `${relayBase(eimskyBase, via)}/user-service/api/v1/auth/guest-token`,
              {
                headers: {
                  "content-type": "application/json",
                  ...relayRequestHeaders(via),
                },
                body: HttpBody.jsonUnsafe({}),
              },
            )
            .pipe(
              Effect.mapError(
                () =>
                  new AuthHttpError({
                    endpoint: "guest-token",
                    message: "upstream /auth/guest-token failed",
                  }),
              ),
              Effect.flatMap((response) =>
                response.status < 400
                  ? Effect.succeed(response)
                  : response.json.pipe(
                      Effect.orElseSucceed(() => undefined),
                      Effect.flatMap((body) =>
                        Effect.fail(
                          new AuthHttpError({
                            endpoint: "guest-token",
                            message: `upstream /auth/guest-token answered HTTP ${response.status}`,
                            status: response.status,
                            ...retryAfterMs(body),
                          }),
                        ),
                      ),
                    ),
              ),
              Effect.flatMap((response) =>
                response.json.pipe(
                  Effect.flatMap(Schema.decodeUnknownEffect(GuestResponse)),
                  Effect.mapError(
                    () =>
                      new AuthHttpError({
                        endpoint: "guest-token",
                        message: "upstream /auth/guest-token reply unreadable",
                      }),
                  ),
                ),
              ),
              Effect.map(({ data }) => ({
                token: data.guest_token,
                expiresInSeconds: data.expires_in,
              })),
              Effect.timeout(REQUEST_TIMEOUT),
              Effect.catchTag("TimeoutError", () =>
                Effect.fail(
                  new AuthHttpError({
                    endpoint: "guest-token",
                    message: "upstream /auth/guest-token timed out",
                  }),
                ),
              ),
            ),
      });
    }),
  );
}
