import { Context, type Effect } from "effect";
import type { HttpServerResponse } from "effect/http";

export type UiIndexShape = {
  readonly response: Effect.Effect<HttpServerResponse.HttpServerResponse>;
  /** The app's page as text, or undefined when the web app isn't there. */
  readonly html: Effect.Effect<string | undefined>;
};

export class UiIndex extends Context.Service<UiIndex, UiIndexShape>()(
  "metro/UiIndex",
) {}
