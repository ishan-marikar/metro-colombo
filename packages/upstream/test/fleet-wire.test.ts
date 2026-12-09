import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeFleetSnapshot } from "@metro/upstream";

const varint = (value: number) => {
  const bytes: number[] = [];
  let rest = value;
  while (rest > 0x7f) {
    bytes.push((rest & 0x7f) | 0x80);
    rest = Math.floor(rest / 128);
  }
  bytes.push(rest);
  return Buffer.from(bytes);
};
const key = (field: number, wire: number) => varint(field * 8 + wire);
const bytes = (field: number, text: string) =>
  Buffer.concat([
    key(field, 2),
    varint(Buffer.byteLength(text)),
    Buffer.from(text),
  ]);
const number = (field: number, value: number) =>
  Buffer.concat([key(field, 0), varint(value)]);
const double = (field: number, value: number) => {
  const body = Buffer.alloc(8);
  body.writeDoubleLE(value);
  return Buffer.concat([key(field, 1), body]);
};
const float = (field: number, value: number) => {
  const body = Buffer.alloc(4);
  body.writeFloatLE(value);
  return Buffer.concat([key(field, 5), body]);
};

const bus = Buffer.concat([
  bytes(1, "bus-1"),
  bytes(2, "route-1"),
  bytes(3, "direction-1"),
  bytes(4, "WP-NE-6571"),
  double(5, 6.84606417),
  double(6, 79.86615917),
  float(7, 354.8),
  number(8, 1_796_796_788_070),
  number(9, 12),
  number(11, 7),
  number(12, 70),
  number(13, 3),
  bytes(14, "slot-1"),
  number(15, 11),
  bytes(16, "stop-1"),
  number(17, 1),
]);
const inner = Buffer.concat([
  number(1, 1_796_796_788_532),
  Buffer.concat([key(2, 2), varint(bus.length), bus]),
]);
const snapshot = Buffer.concat([key(2, 2), varint(inner.length), inner]);

test("decodes the fleet envelope and every bus field", () => {
  assert.deepEqual(decodeFleetSnapshot(snapshot), [
    {
      bus_id: "bus-1",
      route_id: "route-1",
      direction_id: "direction-1",
      registration_number: "WP-NE-6571",
      lat: 6.84606417,
      lng: 79.86615917,
      heading: 354.79998779296875,
      timestamp: 1_796_796_788_070,
      speed: 12,
      gps_age_s: 7,
      accuracy: 70,
      speed_accuracy: 3,
      slot_id: "slot-1",
      last_stop: 11,
      stop_id: "stop-1",
      at_stop: true,
    },
  ]);
});

test("skips a bus without an id or coordinates", () => {
  const broken = Buffer.concat([bytes(1, "bus-2"), bytes(2, "route-1")]);
  const payload = Buffer.concat([
    number(1, 1),
    Buffer.concat([key(2, 2), varint(broken.length), broken]),
  ]);
  const frame = Buffer.concat([key(2, 2), varint(payload.length), payload]);
  assert.deepEqual(decodeFleetSnapshot(frame), []);
});

test("a frame with no envelope yields no buses", () => {
  assert.deepEqual(decodeFleetSnapshot(Buffer.from([0x08, 0x01])), []);
});
