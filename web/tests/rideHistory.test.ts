import { describe, expect, test } from "vitest";
import {
  dayKind,
  usualRide,
  type RideHistory,
  type UsualHour,
} from "../src/lib/rideHistory";
import type { JourneyStop, Ride } from "../src/types";

const at = (time: string, date = "2026-12-21") =>
  Date.parse(`${date}T${time}:00+05:30`);
const stop = (id: string, time?: string): JourneyStop => ({
  id,
  stop_code: id,
  stop_name_en: id,
  stop_name_si: "",
  stop_name_tm: "",
  latitude: 6.9,
  longitude: 79.9,
  ...(time ? { scheduled_time: new Date(at(time)).toISOString() } : {}),
});
const ride = (more: Partial<Ride> = {}): Ride => ({
  route: { code: "CM01", name: "" },
  direction_id: "out",
  end_location: "Fort",
  board: stop("kottawa", "08:20"),
  stops: [stop("a"), stop("mid"), stop("b")],
  alight: stop("fort", "09:30"),
  ...more,
});
const hour = (value: number, median: number): UsualHour => ({
  days: "weekday",
  hour: value,
  from: value - 1,
  to: value + 2,
  dates: 7,
  rides: 52,
  left_out: 1,
  median,
  p10: 43,
  p90: 59,
  steady: 46,
  gap_median: 27,
  gap_p90: 32,
});
const now = at("08:00");
const history = (more: Partial<RideHistory> = {}): RideHistory => ({
  schema: 1,
  since: "2026-12-10",
  through: "2026-12-20",
  today: { date: "2026-12-21", days: "weekday", heard_at: at("07:59") },
  pairs: [
    {
      route_code: "CM01",
      direction_id: "out",
      from: { stop_id: "a", stop_code: "a", name: "a" },
      to: { stop_id: "b", stop_code: "b", name: "b" },
      usual: [hour(6, 36), hour(7, 47), hour(8, 50)],
      recent: [
        { left_at: at("06:10"), minutes: 60 },
        { left_at: at("06:30"), minutes: 62 },
        { left_at: at("06:50"), minutes: 64 },
      ],
    },
  ],
  ...more,
});
const find = (
  data: RideHistory | undefined,
  item = ride(),
  when = now,
  occasions: Parameters<typeof usualRide>[1] = [],
) => usualRide(data, occasions, item, when);

describe("usual ride times", () => {
  test("uses the hour the bus leaves and compares each recent ride to its own", () => {
    const found = find(history());
    expect(found?.usual.median).toBe(50);
    expect([found?.from.id, found?.to.id]).toEqual(["a", "b"]);
    expect(found?.today).toEqual({
      minutes: 62,
      over: 26,
      rides: 3,
      ago: 6,
      pace: "slower",
    });
  });

  test("today only stands out beyond what nine rides in ten take", () => {
    const pace = (minutes: number[]) => {
      const { pairs } = history();
      const recent = minutes.map((took, index) => ({
        left_at: at("06:40") + index * 60_000,
        minutes: took,
      }));
      return find(history({ pairs: [{ ...pairs[0], recent }] }))?.today?.pace;
    };
    expect(pace([44, 46, 48])).toBe("normal");
    expect(pace([57, 59, 58])).toBe("normal");
    expect(pace([61, 62, 64])).toBe("slower");
    expect(pace([40, 41, 42])).toBe("quicker");
    expect(pace([64, 65])).toBeUndefined();
  });

  test.each([
    ["nothing published", undefined, ride()],
    ["an unknown format", history({ schema: 2 }), ride()],
    ["no baseline yet", history({ since: null, through: null }), ride()],
    ["an archive that stopped", history({ through: "2026-12-16" }), ride()],
    ["another direction", history(), ride({ direction_id: "back" })],
    [
      "a ride that covers only part",
      history(),
      ride({ alight: stop("mid"), stops: [stop("a")] }),
    ],
    [
      "an hour without enough rides",
      history(),
      ride({ board: stop("kottawa", "13:00") }),
    ],
  ])("says nothing for %s", (_, data, item) => {
    expect(find(data, item)).toBeNull();
  });

  test("a holiday isn't compared with weekdays, and unknown holidays say nothing", () => {
    const poya = [{ date: "2026-12-21", kind: "poya", title: "" }] as const;
    expect(find(history(), ride(), now, poya)).toBeNull();
    expect(usualRide(history(), undefined, ride(), now)).toBeNull();
    expect(
      dayKind("2026-12-31", [
        { date: "2026-12-31", kind: "newYearsEve", title: "" },
      ]),
    ).toBe("weekday");
    expect([dayKind("2026-12-19", []), dayKind("2026-12-20", [])]).toEqual([
      "saturday",
      "sunday",
    ]);
  });

  test("today is left out when reports stopped, rides are old or too few", () => {
    const { pairs, today } = history();
    const recent = (items: { left_at: number; minutes: number }[]) =>
      find(history({ pairs: [{ ...pairs[0], recent: items }] }))?.today;
    expect(
      find(history({ today: { ...today, heard_at: at("06:20") } }))?.today,
    ).toBeNull();
    expect(recent([{ left_at: at("07:00"), minutes: 57 }])).toBeNull();
    expect(
      recent([
        { left_at: at("05:00"), minutes: 40 },
        { left_at: at("05:10"), minutes: 40 },
      ]),
    ).toBeNull();
    expect(
      find(history(), ride({ board: stop("kottawa", "08:20") }), at("06:50"))
        ?.today ?? null,
    ).toBeNull();
  });
});
