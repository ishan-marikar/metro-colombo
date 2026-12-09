export type RecordedFix = {
  readonly id: string;
  readonly lat: number;
  readonly lng: number;
  readonly receivedAt: number;
  readonly registration_number?: string;
  readonly route_id?: string;
  readonly route_code?: string;
  readonly direction_id?: string;
  readonly heading?: number;
  readonly current_capacity?: number;
  readonly total_capacity?: number;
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

export type ArchiveRow = {
  readonly bus_id: string;
  readonly registration?: string;
  readonly route_id?: string;
  readonly route_code?: string;
  readonly direction_id?: string;
  readonly lat: number;
  readonly lng: number;
  readonly heading?: number;
  readonly passengers?: number;
  readonly capacity?: number;
  readonly reported_at?: number;
  readonly received_at: number;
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

export const optional = <K extends string, V>(key: K, value: V | undefined) =>
  value === undefined ? {} : ({ [key]: value } as Record<K, V>);

export function toArchiveRow(fix: RecordedFix): ArchiveRow {
  return {
    bus_id: fix.id,
    ...optional("registration", fix.registration_number),
    ...optional("route_id", fix.route_id),
    ...optional("route_code", fix.route_code),
    ...optional("direction_id", fix.direction_id),
    lat: fix.lat,
    lng: fix.lng,
    ...optional("heading", fix.heading),
    ...optional("passengers", fix.current_capacity),
    ...optional("capacity", fix.total_capacity),
    ...optional("reported_at", fix.timestamp),
    received_at: fix.receivedAt,
    ...optional("speed", fix.speed),
    ...optional("trip_id", fix.trip_id),
    ...optional("gps_age_s", fix.gps_age_s),
    ...optional("accuracy", fix.accuracy),
    ...optional("speed_accuracy", fix.speed_accuracy),
    ...optional("slot_id", fix.slot_id),
    ...optional("last_stop", fix.last_stop),
    ...optional("stop_id", fix.stop_id),
    ...optional("at_stop", fix.at_stop),
  };
}

export function dedupe(rows: ReadonlyArray<ArchiveRow>): ArchiveRow[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const key = `${row.bus_id}|${row.reported_at ?? `r${row.received_at}`}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export const COLOMBO_UTC_OFFSET_MS = 5.5 * 3_600_000;

const colombo = (ms: number) =>
  new Date(ms + COLOMBO_UTC_OFFSET_MS).toISOString();

export const colomboDay = (ms: number) => colombo(ms).slice(0, 10);

export const todayPrefix = (ms: number) => `raw/${colomboDay(ms)}/`;

export const hourStartKey = (ms: number) =>
  `${todayPrefix(ms)}${colombo(ms).slice(11, 13)}0000`;

export function chunkKey(ms: number, instance: string): string {
  const time = colombo(ms).slice(11, 19).replaceAll(":", "");
  return `${todayPrefix(ms)}${time}-${instance}.ndjson.gz`;
}
