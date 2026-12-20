"""Checks passage finding and ride times on made-up traces. Run: python test_history.py"""

import datetime
import json
import math
import os
import tempfile

import duckdb

import compact
import history

PAIR = history.PAIRS[0]
COLOMBO = datetime.timezone(datetime.timedelta(hours=5, minutes=30))


def clock(day, hour, minute=0):
    return datetime.datetime.fromisoformat(f"{day}T00:00:00").replace(tzinfo=COLOMBO).timestamp() + hour * 3600 + minute * 60


def spot(point, along, aside=0):
    """Metres along the road and to its right, as a position."""
    bearing = math.radians(point.bearing)
    north = along * math.cos(bearing) - aside * math.sin(bearing)
    east = along * math.sin(bearing) + aside * math.cos(bearing)
    return (point.lat + north / 111195, point.lng + east / (111195 * math.cos(math.radians(point.lat))))


def past(point, when, speed=8, reach=350, step=7, aside=0):
    """Reports from a bus crossing the line at `when`."""
    count = int(reach / speed / step)
    return [(when + i * step, *spot(point, i * step * speed, aside)) for i in range(-count, count + 1)]


def between(left, reached, step=60):
    """Reports on the road between the two lines, well clear of both."""
    first, last = left + 120, reached - 120
    count = int((last - first) / step)
    return [(first + i * step, 6.88 + i * 1e-5, 79.91) for i in range(count + 1)]


def ride(left, minutes):
    reached = left + minutes * 60
    return past(PAIR.start, left) + between(left, reached) + past(PAIR.end, reached)


def rides(*buses, direction=PAIR.direction_id):
    con = duckdb.connect()
    con.execute("CREATE TABLE fixes (bus_id VARCHAR, direction_id VARCHAR, lat DOUBLE, lng DOUBLE, reported_at BIGINT)")
    for index, trace in enumerate(buses):
        con.executemany("INSERT INTO fixes VALUES (?, ?, ?, ?, ?)",
                        [(f"b{index}", direction, lat, lng, round(seen * 1000)) for seen, lat, lng in trace])
    history.load_reports(con, "fixes")
    return history.find_rides(con, PAIR)


NOON = clock("2026-12-14", 12)


def test_times_a_ride_between_the_two_lines():
    [(left, took, outcome)] = rides(ride(NOON + 3, 45))
    assert outcome == "ride"
    assert abs(left - NOON - 3) < 1 and abs(took - 45 * 60) < 1, (left - NOON, took)


def test_waiting_at_the_first_line_is_not_part_of_the_ride():
    waiting = [(NOON - 600 + i * 10, *spot(PAIR.start, -4 + 8 * (i % 2))) for i in range(60)]
    trace = [(seen - 600, *rest) for seen, *rest in past(PAIR.start, NOON) if seen < NOON - 10]
    trace += waiting + [item for item in ride(NOON, 45) if item[0] >= NOON]
    [(left, took, _)] = rides(trace)
    assert abs(left - NOON) <= 20 and abs(took - 45 * 60) <= 20, (left - NOON, took)


def test_what_does_not_count_as_a_pass():
    backwards = [(2 * NOON - seen, lat, lng) for seen, lat, lng in past(PAIR.start, NOON)]
    next_street = past(PAIR.start, NOON, aside=90)
    turned_back = [item for item in past(PAIR.start, NOON) if item[0] <= NOON + 8]
    silent_at_line = [item for item in past(PAIR.start, NOON) if abs(item[0] - NOON) > 32]
    stuck = [item if item[0] < NOON - 10 else (item[0], *spot(PAIR.start, -80))
             for item in past(PAIR.start, NOON) if item[0] < NOON + 30] + [(NOON + 90, *spot(PAIR.start, 300))]
    for name, trace in {"backwards": backwards, "next street": next_street, "turned back": turned_back,
                        "silent": silent_at_line, "stuck": stuck}.items():
        assert rides(trace) == [], name
    assert rides(past(PAIR.start, NOON), direction="another route") == []


def test_rides_that_cannot_be_trusted_say_why():
    silent = past(PAIR.start, NOON) + past(PAIR.end, NOON + 45 * 60)
    assert [row[2] for row in rides(silent)] == ["silent"]
    assert [row[2] for row in rides(past(PAIR.start, NOON))] == ["unfinished"]
    again = past(PAIR.start, NOON) + ride(NOON + 3600, 40)
    assert [row[2] for row in rides(again)] == ["unfinished", "ride"]


def day_of(minutes, start=9 * 3600, gap=300):
    base = clock("2026-12-14", 0) + start
    return {"whole": True, "rides": [(base + i * gap, m and m * 60, "ride" if m else "unfinished") for i, m in enumerate(minutes)]}


WEEKDAYS = ["2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18"]


def test_usual_times_match_sums_done_by_hand():
    [hour] = [row for row in history.summarise({day: day_of([40, 42, 44, 46, 48, 70, None]) for day in WEEKDAYS}, set())
              if row["hour"] == 9]
    # Sorted: 5 each of 40, 42, 44, 46, 48, 70. Middle of 30 is between 44 and 46; place 26.1 is in the 70s.
    assert (hour["median"], hour["p10"], hour["p90"]) == (45, 40, 70), hour
    assert (hour["dates"], hour["rides"], hour["left_out"], hour["steady"]) == (5, 30, 5, 25), hour
    assert (hour["from"], hour["to"], hour["gap_median"]) == (9, 10, 5), hour


def test_too_little_to_go_on_says_nothing():
    six = [40] * 6
    assert history.summarise({day: day_of(six) for day in WEEKDAYS[:4]}, set()) == []
    assert history.summarise({day: day_of([40] * 5) for day in WEEKDAYS}, set()) == []
    partial = {day: day_of(six) | {"whole": day != WEEKDAYS[0]} for day in WEEKDAYS}
    assert history.summarise(partial, set()) == []
    assert history.summarise({day: day_of(six) for day in WEEKDAYS}, {WEEKDAYS[2]}) == [], "a holiday isn't a weekday"
    assert history.summarise({}, set()) == []


def test_an_hour_short_of_rides_borrows_its_neighbours_and_says_so():
    days = {day: {"whole": True, "rides": day_of([40] * 3)["rides"] + day_of([50] * 3, start=10 * 3600)["rides"]} for day in WEEKDAYS}
    by_hour = {row["hour"]: row for row in history.summarise(days, set())}
    assert (by_hour[9]["from"], by_hour[9]["to"], by_hour[9]["rides"]) == (8, 11, 30)


def test_day_classes():
    assert history.day_class("2026-12-18", {"2026-12-25"}) == "weekday"
    assert history.day_class("2026-12-25", {"2026-12-25"}) == "holiday"
    assert history.day_class("2026-12-19", set()) == "saturday"
    assert history.day_class("2026-12-20", set()) == "sunday"


def write_fixes(root, path, traces, received_late=False):
    rows = [(f"secret-bus-{i}", PAIR.direction_id, lat, lng, round(seen * 1000)) for i, trace in enumerate(traces) for seen, lat, lng in trace]
    if received_late:
        rows.reverse()
    os.makedirs(os.path.dirname(f"{root}/{path}"), exist_ok=True)
    con = duckdb.connect()
    con.execute("CREATE TABLE f (bus_id VARCHAR, direction_id VARCHAR, lat DOUBLE, lng DOUBLE, reported_at BIGINT)")
    con.executemany("INSERT INTO f VALUES (?, ?, ?, ?, ?)", rows)
    con.execute(f"COPY f TO '{root}/{path}' (FORMAT parquet)")


def publish(root, done, today="2026-12-21", today_file=None):
    history.update(duckdb.connect(), root, set(done), today, today_file, compact.files,
                   lambda key, body: compact.upload(root, key, body.encode(), "application/json"))
    path = f"{root}/stats/rides.json"
    return json.load(open(path)) if os.path.exists(path) else None


def reference(root, occasions):
    os.makedirs(f"{root}/reference")
    json.dump({"files": {"occasions": "reference/occasions.1.json"}}, open(f"{root}/reference/manifest.json", "w"))
    json.dump(occasions, open(f"{root}/reference/occasions.1.json", "w"))


def test_publishes_a_summary_without_naming_vehicles():
    with tempfile.TemporaryDirectory() as root:
        beacon = lambda day: [(clock(day, 5) + i * 120, 6.8 + i * 1e-5, 79.8) for i in range(480)]
        for day in WEEKDAYS:
            write_fixes(root, f"fixes/date={day}/fixes.parquet",
                        [beacon(day)] + [ride(clock(day, 9, 5 + i * 9), 45) for i in range(6)], received_late=True)
        assert publish(root, WEEKDAYS) is None, "nothing without the holiday list"
        reference(root, [{"date": "2026-12-25", "kind": "christmas"}, {"date": "2026-12-31", "kind": "newYearsEve"}])
        write_fixes(root, "today.parquet", [ride(clock("2026-12-21", 9), 61)])
        summary = publish(root, WEEKDAYS, today_file=f"{root}/today.parquet")
        assert (summary["since"], summary["through"], summary["today"]["days"]) == (WEEKDAYS[0], WEEKDAYS[-1], "weekday")
        [pair] = summary["pairs"]
        [usual] = [row for row in pair["usual"] if row["hour"] == 9]
        assert (usual["median"], usual["rides"]) == (45, 30), usual
        assert [row["minutes"] for row in pair["recent"]] == [61], pair["recent"]
        for folder, _, names in os.walk(f"{root}/stats"):
            for name in names:
                assert "secret" not in open(os.path.join(folder, name)).read()


def test_a_day_with_the_archive_down_is_not_a_whole_day():
    con = duckdb.connect()
    day = "2026-12-14"
    for hours, whole in (([(5, 20)], True), ([(5, 12), (13, 20)], False), ([(14, 20)], False), ([], False)):
        con.execute("CREATE OR REPLACE TABLE fixes (bus_id VARCHAR, direction_id VARCHAR, lat DOUBLE, lng DOUBLE, reported_at BIGINT)")
        for start, end in hours:
            con.executemany("INSERT INTO fixes VALUES ('b', 'd', ?, 79.9, ?)",
                            [(6.8 + i * 1e-5, round((clock(day, start) + i * 120) * 1000)) for i in range((end - start) * 30)])
        history.load_reports(con, "fixes")
        assert history.whole_day(con) is whole, hours


if __name__ == "__main__":
    for name, test in list(globals().items()):
        if name.startswith("test_"):
            test()
            print("ok", name)
