import assert from "node:assert/strict";
import { test } from "vitest";
import {
  gpsStale,
  liveProgress,
  speedKmh,
  STALE_GPS_S,
} from "../src/lib/liveStatus";
import type { LiveBus, Stop } from "../src/types";

const stop = (id: string): Stop => ({
  id,
  stop_code: id,
  stop_name_en: `Stop ${id}`,
  stop_name_si: `Stop ${id}`,
  stop_name_tm: `Stop ${id}`,
  latitude: 6.9,
  longitude: 79.9,
});
const stops = ["a", "b", "c", "d"].map(stop);
const bus = (fields: Partial<LiveBus> = {}): LiveBus => ({
  lat: 6.9,
  lng: 79.9,
  ...fields,
});

test("the next stop and its place in the direction come from stop_id", () => {
  assert.deepEqual(liveProgress(bus({ stop_id: "c" }), stops), {
    next: stops[2],
    position: 3,
    total: 4,
  });
});

test("a stop_id outside the direction's stops shows no progress rather than a wrong stop", () => {
  assert.equal(liveProgress(bus({ stop_id: "elsewhere" }), stops), null);
});

test("no progress without a stop_id or without the direction's stops", () => {
  assert.equal(liveProgress(bus({ last_stop: 1 }), stops), null);
  assert.equal(liveProgress(bus({ stop_id: "c" }), undefined), null);
  assert.equal(liveProgress(bus({ stop_id: "c" }), []), null);
});

test("speed arrives in metres per second and shows in whole km/h", () => {
  assert.equal(speedKmh(bus({ speed: 3 })), 11);
  assert.equal(speedKmh(bus({ speed: 19 })), 68);
});

test("a missing or zero speed shows nothing rather than claiming the bus is stopped", () => {
  assert.equal(speedKmh(bus()), undefined);
  assert.equal(speedKmh(bus({ speed: 0 })), undefined);
});

test("only a GPS fix well past the fleet's normal age counts as stale", () => {
  assert.equal(gpsStale(bus({ gps_age_s: 48 })), false);
  assert.equal(gpsStale(bus({ gps_age_s: STALE_GPS_S })), false);
  assert.equal(gpsStale(bus({ gps_age_s: STALE_GPS_S + 1 })), true);
  assert.equal(gpsStale(bus()), false);
});
