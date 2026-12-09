import { Context, Data, Effect } from "effect";

export class FeedError extends Data.TaggedError("FeedError")<{
  readonly message: string;
}> {}

export type RouteCode = { readonly id: string; readonly code: string };

export type FeedHandlers = {
  readonly onMessage: () => void;
  readonly onBatch: (payload: ReadonlyArray<unknown>) => void;
};

export type LiveFeedShape = {
  readonly run: (handlers: FeedHandlers) => Effect.Effect<void, FeedError>;
  readonly routes: () => Effect.Effect<ReadonlyArray<RouteCode>, FeedError>;
};

export class LiveFeed extends Context.Service<LiveFeed, LiveFeedShape>()(
  "metro/LiveFeed",
) {}
