import { COLOMBO_UTC_OFFSET_MS } from "@metro/core";
import { evaluate, type Tree } from "./trees.js";

export type DayKind = "weekday" | "saturday" | "sunday";

export type EtaDirection = {
  readonly route: string;
  readonly first_order: number;
  readonly stops: ReadonlyArray<string>;
  readonly cum_m: ReadonlyArray<number>;
  /** Usual seconds from each stop to the next, by kind of day, then hour. */
  readonly usual_s: Readonly<
    Record<DayKind, ReadonlyArray<ReadonlyArray<number | null>>>
  >;
};

export type EtaModel = {
  readonly features: ReadonlyArray<string>;
  readonly categories: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly band_scale: number;
  readonly max_ahead: number;
  readonly trained_on: ReadonlyArray<string>;
  readonly trees: Readonly<Record<"p10" | "p50" | "p90", ReadonlyArray<Tree>>>;
  readonly directions: Readonly<Record<string, EtaDirection>>;
};

export type EtaStop = {
  readonly stop_id: string;
  readonly stop_order: number;
  /** Epoch ms: the early end of the band, the most likely time and the late end. */
  readonly early: number;
  readonly expected: number;
  readonly late: number;
};

export type EtaForecast = {
  readonly bus_id: string;
  readonly route_code: string;
  readonly direction_id: string;
  /** The stop the bus last reached, and when. */
  readonly from_order: number;
  readonly reached_at: number;
  readonly stops: ReadonlyArray<EtaStop>;
};

export type EtaFix = {
  readonly id: string;
  readonly direction_id?: string;
  readonly last_stop?: number;
  readonly timestamp?: number;
  readonly receivedAt: number;
};

// The same limits the model was trained with in ops/ml/eta.py and ops/archive/segments.py.
const MAX_STEP_MS = 60_000;
const MAX_SILENCE_MS = 120_000;
const RECENT_MS = 20 * 60_000;
const NEAR_MS = 30 * 60_000;
const OWN_SEGMENTS = 3;
const NEAR_SEGMENTS = 5;
const FORGET_BUS_MS = 15 * 60_000;

type Reach = { readonly order: number; readonly at: number };

type Hop = {
  readonly bus: string;
  readonly fromOrder: number;
  readonly endAt: number;
  readonly seconds: number;
  readonly usual: number;
};

type Track = {
  direction: string;
  lastStop: number;
  at: number;
  reaches: Reach[];
  hops: Hop[];
};

const colombo = (ms: number) => new Date(ms + COLOMBO_UTC_OFFSET_MS);

// The model has seen no public holiday yet, so holidays count as Sundays.
export const dayKind = (ms: number): DayKind => {
  const weekday = colombo(ms).getUTCDay();
  return weekday === 0 ? "sunday" : weekday === 6 ? "saturday" : "weekday";
};

const localHour = (ms: number) => {
  const local = colombo(ms);
  return local.getUTCHours() + local.getUTCMinutes() / 60;
};

const ratio = (hops: ReadonlyArray<Hop>) => {
  let seconds = 0;
  let usual = 0;
  for (const hop of hops) {
    seconds += hop.seconds;
    usual += hop.usual;
  }
  return hops.length ? seconds / usual : null;
};

export function makeEtaTracker(model: EtaModel) {
  const tracks = new Map<string, Track>();
  const recent = new Map<string, Hop[]>();

  const usualSeconds = (
    direction: EtaDirection,
    fromOrder: number,
    at: number,
  ) => {
    const hour = Math.floor(localHour(at));
    const value =
      direction.usual_s[dayKind(at)][hour]?.[fromOrder - direction.first_order];
    return value ?? null;
  };

  const observe = (fix: EtaFix) => {
    const at = fix.timestamp ?? fix.receivedAt;
    const directionId = fix.direction_id;
    const lastStop = fix.last_stop;
    if (directionId === undefined || lastStop === undefined) return;
    const track = tracks.get(fix.id);
    if (track && at <= track.at) return;
    if (
      !track ||
      track.direction !== directionId ||
      lastStop < track.lastStop ||
      at - track.at > MAX_SILENCE_MS
    ) {
      tracks.set(fix.id, {
        direction: directionId,
        lastStop,
        at,
        reaches: [],
        hops: [],
      });
      return;
    }
    if (lastStop === track.lastStop + 1 && at - track.at <= MAX_STEP_MS) {
      const reach = {
        order: lastStop + 1,
        at: Math.floor((track.at + at) / 2),
      };
      const before = track.reaches.at(-1);
      track.reaches.push(reach);
      const direction = model.directions[directionId];
      if (before?.order === reach.order - 1 && direction) {
        const usual = usualSeconds(direction, before.order, before.at);
        if (usual && usual > 0) {
          const hop = {
            bus: fix.id,
            fromOrder: before.order,
            endAt: reach.at,
            seconds: (reach.at - before.at) / 1000,
            usual,
          };
          track.hops.push(hop);
          const list = recent.get(directionId) ?? [];
          list.push(hop);
          recent.set(directionId, list);
        }
      }
    }
    track.lastStop = lastStop;
    track.at = at;
  };

  const forget = (now: number) => {
    for (const [id, track] of tracks)
      if (now - track.at > FORGET_BUS_MS) tracks.delete(id);
    for (const [direction, list] of recent) {
      const kept = list.filter((hop) => now - hop.endAt <= NEAR_MS);
      if (kept.length) recent.set(direction, kept);
      else recent.delete(direction);
    }
  };

  const forecast = (busId: string, now: number): EtaForecast | null => {
    const track = tracks.get(busId);
    const reach = track?.reaches.at(-1);
    const direction = track && model.directions[track.direction];
    if (!track || !reach || !direction) return null;
    const t0 = reach.at;
    const others = (recent.get(track.direction) ?? []).filter(
      (hop) => hop.bus !== busId && hop.endAt <= t0,
    );
    const own = track.hops.filter(
      (hop) => hop.endAt <= t0 && hop.fromOrder >= reach.order - OWN_SEGMENTS,
    );
    const route = others.filter((hop) => t0 - hop.endAt <= RECENT_MS);
    const near = others.filter(
      (hop) =>
        t0 - hop.endAt <= NEAR_MS &&
        hop.fromOrder >= reach.order &&
        hop.fromOrder <= reach.order + NEAR_SEGMENTS - 1,
    );
    const hour = localHour(t0);
    const kind = dayKind(t0);
    const shared: Record<string, number | null> = {
      route: model.categories.route.indexOf(direction.route),
      direction: model.categories.direction.indexOf(track.direction),
      days: model.categories.days.indexOf(kind),
      from_order: reach.order,
      hour,
      own_ratio: ratio(own),
      own_runs: own.length,
      route_ratio: ratio(route),
      route_runs: route.length,
      near_ratio: ratio(near),
      near_runs: near.length,
    };
    const start = reach.order - direction.first_order;
    const stops: EtaStop[] = [];
    let baseline = 0;
    for (let ahead = 1; ahead <= model.max_ahead; ahead++) {
      const to = start + ahead;
      if (to >= direction.stops.length) break;
      const usual = direction.usual_s[kind][Math.floor(hour)]?.[to - 1];
      if (usual === null || usual === undefined) break;
      baseline += usual;
      const values: Record<string, number | null> = {
        ...shared,
        ahead,
        baseline_s: baseline,
        straight_m: direction.cum_m[to] - direction.cum_m[start],
      };
      const x = model.features.map((name) => values[name] ?? null);
      const middle = evaluate(model.trees.p50, x);
      const low = Math.min(
        middle,
        middle - (middle - evaluate(model.trees.p10, x)) * model.band_scale,
      );
      const high = Math.max(
        middle,
        middle + (evaluate(model.trees.p90, x) - middle) * model.band_scale,
      );
      const at = (log: number) =>
        Math.max(now, Math.round(t0 + baseline * Math.exp(log) * 1000));
      stops.push({
        stop_id: direction.stops[to],
        stop_order: reach.order + ahead,
        early: at(low),
        expected: at(middle),
        late: at(high),
      });
    }
    return {
      bus_id: busId,
      route_code: direction.route,
      direction_id: track.direction,
      from_order: reach.order,
      reached_at: t0,
      stops,
    };
  };

  return { observe, forget, forecast };
}

export type EtaTracker = ReturnType<typeof makeEtaTracker>;
