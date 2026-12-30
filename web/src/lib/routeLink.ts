const CODE = /^[A-Za-z0-9]{2,8}$/;

/** A route code from an address, in the capitals the route list uses. */
export function decodeLine(value: unknown): string | undefined {
  return typeof value === "string" && CODE.test(value)
    ? value.toUpperCase()
    : undefined;
}

export const routeTitle = (code: string, name: string) =>
  `${code} bus route: ${name}, stops and live map`;

export const ROUTES_TITLE =
  "Lanka Metro bus routes in Colombo: every route and its stops";

/** A stop's name as it appears in its address; the server builds the same one. */
export const stopSlug = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

const SLUG = /^[a-z0-9-]{1,80}$/;

export function decodeStopSlug(value: unknown): string | undefined {
  return typeof value === "string" && SLUG.test(value) ? value : undefined;
}

export const stopTitle = (name: string) =>
  `${name} bus stop: Lanka Metro routes and next buses`;

export const STOPS_TITLE =
  "Lanka Metro bus stops in Colombo: every stop and its routes";

type Names = {
  stop_name_en: string;
  stop_name_si: string;
  stop_name_tm: string;
};

/** A stop's names in the other languages, without repeats of the one shown. */
export function otherNames(stop: Names, shown: string): string[] {
  const seen = new Set([shown.trim().toLowerCase()]);
  return [stop.stop_name_en, stop.stop_name_si, stop.stop_name_tm]
    .map((name) => name?.trim() ?? "")
    .filter((name) => {
      const key = name.toLowerCase();
      if (!name || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

/** Whether a stop matches what was typed, in any of its three names. */
export function stopMatches(stop: Names, query: string): boolean {
  const wanted = query.trim().toLowerCase();
  return (
    !wanted ||
    [stop.stop_name_en, stop.stop_name_si, stop.stop_name_tm].some((name) =>
      name?.toLowerCase().includes(wanted),
    )
  );
}

/** How many buses are reporting on each route, by route code. */
export function liveCounts(
  buses: readonly { route_code?: string; route_id?: string }[],
  routes: readonly { code: string; id: string }[],
): Map<string, number> {
  const codeById = new Map(routes.map((route) => [route.id, route.code]));
  const counts = new Map<string, number>();
  for (const bus of buses) {
    const code = bus.route_code ?? codeById.get(bus.route_id ?? "");
    if (code) counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  return counts;
}

export type Departure = { route: string; towards: string; next: string };

/** The buses that leave a stop: which way each goes and the stop it reaches next. */
export function departuresFrom(
  ids: ReadonlySet<string>,
  lines: readonly { route: string; towards: string; stopIds: string[] }[],
): Departure[] {
  const found: Departure[] = [];
  for (const line of lines) {
    const at = line.stopIds.findIndex((id) => ids.has(id));
    const next = at < 0 ? undefined : line.stopIds[at + 1];
    if (
      next !== undefined &&
      !found.some(
        (item) => item.route === line.route && item.towards === line.towards,
      )
    )
      found.push({ route: line.route, towards: line.towards, next });
  }
  return found;
}
