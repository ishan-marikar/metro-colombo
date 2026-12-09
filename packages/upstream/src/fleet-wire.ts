export type FleetBus = {
  readonly bus_id: string;
  readonly route_id: string;
  readonly direction_id: string;
  readonly registration_number: string;
  readonly lat: number;
  readonly lng: number;
  readonly heading?: number;
  readonly timestamp?: number;
  readonly speed?: number;
  readonly trip_id?: string;
  readonly gps_age_s?: number;
  readonly accuracy?: number;
  readonly speed_accuracy?: number;
  readonly slot_id?: string;
  readonly last_stop?: number;
  readonly stop_id?: string;
  readonly at_stop?: boolean;
};

type WireValue = number | Uint8Array;
type Field = {
  readonly field: number;
  readonly wire: number;
  readonly value: WireValue;
};

const decoder = new TextDecoder();

const readVarint = (bytes: Uint8Array, start: number) => {
  let value = 0;
  let shift = 0;
  let offset = start;
  while (offset < bytes.length) {
    const byte = bytes[offset++]!;
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return [value, offset] as const;
    shift += 7;
    if (shift > 63) throw new Error("protobuf varint too long");
  }
  throw new Error("protobuf varint truncated");
};

const readFields = (bytes: Uint8Array) => {
  const fields: Field[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    const [key, next] = readVarint(bytes, offset);
    offset = next;
    const field = Math.floor(key / 8);
    const wire = key & 0x7;
    if (field === 0) break;
    if (wire === 0) {
      const [value, end] = readVarint(bytes, offset);
      offset = end;
      fields.push({ field, wire, value });
    } else if (wire === 2) {
      const [length, end] = readVarint(bytes, offset);
      offset = end;
      if (offset + length > bytes.length)
        throw new Error("protobuf field truncated");
      fields.push({
        field,
        wire,
        value: bytes.subarray(offset, offset + length),
      });
      offset += length;
    } else if (wire === 1) {
      if (offset + 8 > bytes.length)
        throw new Error("protobuf field truncated");
      fields.push({ field, wire, value: bytes.subarray(offset, offset + 8) });
      offset += 8;
    } else if (wire === 5) {
      if (offset + 4 > bytes.length)
        throw new Error("protobuf field truncated");
      fields.push({ field, wire, value: bytes.subarray(offset, offset + 4) });
      offset += 4;
    } else {
      throw new Error(`unsupported protobuf wire type ${wire}`);
    }
  }
  return fields;
};

const textOf = (value: WireValue | undefined) =>
  value instanceof Uint8Array ? decoder.decode(value) : undefined;
const numberAt = (value: WireValue | undefined, wire: number) => {
  if (value === undefined) return undefined;
  if (wire === 0 && typeof value === "number") return value;
  if (wire === 1 && value instanceof Uint8Array)
    return new DataView(
      value.buffer,
      value.byteOffset,
      value.byteLength,
    ).getFloat64(0, true);
  if (wire === 5 && value instanceof Uint8Array)
    return new DataView(
      value.buffer,
      value.byteOffset,
      value.byteLength,
    ).getFloat32(0, true);
  return undefined;
};

// LMT-GO 2.1.0 fleet snapshot: envelope field 2 -> FleetUpdate { server_time_ms, buses[] }.
export const decodeFleetSnapshot = (
  input: ArrayBuffer | Uint8Array,
): ReadonlyArray<FleetBus> => {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const envelope = readFields(bytes).find((field) => field.field === 2);
  if (!envelope || !(envelope.value instanceof Uint8Array)) return [];
  const buses: FleetBus[] = [];
  for (const field of readFields(envelope.value)) {
    if (field.field !== 2 || !(field.value instanceof Uint8Array)) continue;
    const values = new Map<number, Field>();
    for (const entry of readFields(field.value)) {
      if (!values.has(entry.field)) values.set(entry.field, entry);
    }
    const fieldOf = (tag: number) => values.get(tag);
    const busId = textOf(fieldOf(1)?.value);
    const routeId = textOf(fieldOf(2)?.value);
    const directionId = textOf(fieldOf(3)?.value);
    const plate = textOf(fieldOf(4)?.value);
    const lat = numberAt(fieldOf(5)?.value, fieldOf(5)?.wire ?? 0);
    const lng = numberAt(fieldOf(6)?.value, fieldOf(6)?.wire ?? 0);
    if (!busId || !routeId || !directionId || !plate) continue;
    if (lat === undefined || lng === undefined) continue;
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    const heading = numberAt(fieldOf(7)?.value, fieldOf(7)?.wire ?? 0);
    const timestamp = numberAt(fieldOf(8)?.value, fieldOf(8)?.wire ?? 0);
    buses.push({
      bus_id: busId,
      route_id: routeId,
      direction_id: directionId,
      registration_number: plate,
      lat,
      lng,
      ...(heading !== undefined && Number.isFinite(heading) ? { heading } : {}),
      ...(timestamp !== undefined ? { timestamp } : {}),
      ...(numberAt(fieldOf(9)?.value, 0) !== undefined
        ? { speed: numberAt(fieldOf(9)?.value, 0)! }
        : {}),
      ...(textOf(fieldOf(10)?.value)
        ? { trip_id: textOf(fieldOf(10)?.value)! }
        : {}),
      ...(numberAt(fieldOf(11)?.value, 0) !== undefined
        ? { gps_age_s: numberAt(fieldOf(11)?.value, 0)! }
        : {}),
      ...(numberAt(fieldOf(12)?.value, 0) !== undefined
        ? { accuracy: numberAt(fieldOf(12)?.value, 0)! }
        : {}),
      ...(numberAt(fieldOf(13)?.value, 0) !== undefined
        ? { speed_accuracy: numberAt(fieldOf(13)?.value, 0)! }
        : {}),
      ...(textOf(fieldOf(14)?.value)
        ? { slot_id: textOf(fieldOf(14)?.value)! }
        : {}),
      ...(numberAt(fieldOf(15)?.value, 0) !== undefined
        ? { last_stop: numberAt(fieldOf(15)?.value, 0)! }
        : {}),
      ...(textOf(fieldOf(16)?.value)
        ? { stop_id: textOf(fieldOf(16)?.value)! }
        : {}),
      ...(numberAt(fieldOf(17)?.value, 0) !== undefined
        ? { at_stop: numberAt(fieldOf(17)?.value, 0) === 1 }
        : {}),
    });
  }
  return buses;
};
