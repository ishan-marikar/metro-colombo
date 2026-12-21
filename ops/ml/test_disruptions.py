"""Checks for disruptions.py on hand-made fixes. Run: uv run python test_disruptions.py"""

import numpy as np
import pandas as pd

import disruptions as d

DAY_MS = 86_400_000
EIGHT_AM_MS = 8 * 3_600_000 - d.COLOMBO_OFFSET_MS
PATH = {"route_code": "T1", "x": np.array([0.0, 10_000.0]), "y": np.array([0.0, 0.0]), "cum": np.array([0.0, 10_000.0]), "length": 10_000.0}
PATHS = {"dir-a": PATH}


def drive(bus_id, start_ms, crawl=None, detour=None, date="2026-12-14"):
    """Fixes every 10 s for a bus driving the test path at 10 m/s, optionally crawling or leaving the road on a stretch."""
    rows, along, at_ms = [], 0.0, start_ms
    while along <= PATH["length"]:
        off = 400.0 if detour and detour[0] <= along <= detour[1] else 0.0
        rows.append({"bus_id": bus_id, "route_code": "T1", "direction_id": "dir-a", "date": date, "hour": 8,
                     "at_ms": at_ms, "x": along, "y": off, "along": along, "offset": off, "route_offset": off})
        speed = 0.5 if crawl and crawl[0] <= along < crawl[1] else 10.0
        along += speed * 10
        at_ms += 10_000
    return pd.DataFrame(rows)


def test_project():
    along, offset = d.project(PATH, np.array([2500.0, -50.0, 10_200.0]), np.array([30.0, 0.0, -40.0]))
    assert np.allclose(along, [2500.0, 0.0, 10_000.0])
    assert np.allclose(offset, [30.0, 50.0, np.hypot(200.0, 40.0)])


def test_drop_spikes():
    fixes = pd.DataFrame({"bus_id": ["a"] * 4, "at_ms": [0, 10_000, 20_000, 30_000],
                          "x": [0.0, 5_000.0, 100.0, 200.0], "y": [0.0, 0.0, 0.0, 0.0]})
    kept = d.drop_spikes(fixes)
    assert list(kept["x"]) == [0.0, 100.0, 200.0]


def test_cell_passes_times_each_cell():
    passes = d.cell_passes(drive("a", EIGHT_AM_MS), PATHS)
    assert np.allclose(passes["seconds"], 20.0)
    mids = (passes["cell"] + 0.5) * d.CELL_M
    assert mids.min() > d.TERMINAL_MARGIN_M and mids.max() < PATH["length"] - d.TERMINAL_MARGIN_M
    assert set(passes["hour"]) == {8} and set(passes["days"]) == {"weekday"}


def test_cell_passes_split_at_silence():
    fixes = drive("a", EIGHT_AM_MS)
    fixes.loc[fixes["along"] >= 5000, "at_ms"] += 10 * 60_000
    passes = d.cell_passes(fixes, PATHS)
    assert passes["seconds"].max() < 25


def history(days, crawlers_on_last_day, others_gap_ms=3_600_000):
    """Ten buses a day, five minutes apart, the rest of the buses after the first three leaving others_gap_ms later."""
    fixes = []
    for day in range(days):
        for bus in range(10):
            crawl = (4000.0, 4600.0) if day == days - 1 and bus < crawlers_on_last_day else None
            start = (20_436 + day) * DAY_MS + EIGHT_AM_MS + bus * 300_000 + (others_gap_ms if bus >= 3 else 0)
            fixes.append(drive(f"b{day}-{bus}", start, crawl=crawl))
    return d.cell_passes(pd.concat(fixes, ignore_index=True).sort_values(["bus_id", "at_ms"]).reset_index(drop=True), PATHS)


def test_three_slow_buses_make_a_stall():
    passes = d.flag_slow(history(8, crawlers_on_last_day=3))
    assert passes["slow"].sum() == 9
    events = d.stall_events(passes, PATHS, outages=set())
    assert len(events) == 1
    event = events.iloc[0]
    assert event["buses"] == 3 and event["cells"] == 3 and event["routes"] == "T1"
    assert 4000 <= event["x"] <= 4600


def test_slow_buses_among_normal_ones_are_not_a_stall():
    passes = d.flag_slow(history(8, crawlers_on_last_day=3, others_gap_ms=0))
    assert passes["slow"].sum() == 9
    assert d.stall_events(passes, PATHS, outages=set()).empty


def test_one_slow_bus_is_not_a_stall():
    passes = d.flag_slow(history(8, crawlers_on_last_day=1))
    assert passes["slow"].sum() == 3
    assert d.stall_events(passes, PATHS, outages=set()).empty


def test_slow_passes_in_an_outage_are_ignored():
    passes = d.flag_slow(history(8, crawlers_on_last_day=3))
    slow = passes[passes["slow"]]
    minutes = set()
    for enter, seconds in zip(slow["enter_ms"], slow["seconds"]):
        minutes |= set(range(int(enter // 60_000), int((enter + seconds * 1000) // 60_000) + 1))
    assert d.stall_events(passes, PATHS, outages=minutes).empty


def test_new_detour_by_two_buses_is_an_event():
    fixes = pd.concat([drive("a", EIGHT_AM_MS, detour=(4000, 6000)), drive("b", EIGHT_AM_MS + 600_000, detour=(4000, 6000))], ignore_index=True)
    runs = d.detour_runs(fixes, PATHS)
    assert len(runs) == 2
    events = d.detour_events(runs, d.usual_off_path(fixes))
    assert len(events) == 1 and events.iloc[0]["buses"] == 2


def test_usual_detour_is_ignored():
    today = pd.concat([drive("a", EIGHT_AM_MS, detour=(4000, 6000)), drive("b", EIGHT_AM_MS + 600_000, detour=(4000, 6000))], ignore_index=True)
    before = [drive(f"old{n}", EIGHT_AM_MS - (n + 1) * DAY_MS, detour=(4000, 6000), date=f"2026-12-0{n + 1}") for n in range(4)]
    usual = d.usual_off_path(pd.concat([today, *before], ignore_index=True))
    assert d.detour_events(d.detour_runs(today, PATHS), usual).empty


def test_one_bus_detour_is_not_an_event():
    fixes = drive("a", EIGHT_AM_MS, detour=(4000, 6000))
    assert d.detour_events(d.detour_runs(fixes, PATHS), d.usual_off_path(fixes)).empty


def test_feed_outage_minutes():
    rows = []
    for minute in range(240):
        reporting = 3 if 120 <= minute < 125 else 30
        rows += [{"bus_id": f"b{n}", "at_ms": minute * 60_000 + n} for n in range(reporting)]
    assert d.feed_outages(pd.DataFrame(rows)) == set(range(120, 125))


def test_rain_effect_counts_hours_by_rain():
    hours = pd.DataFrame({"date": ["2026-12-14"] * 4 + ["2026-12-15"] * 4, "hour": [6, 7, 8, 9] * 2,
                          "rain_3h_mm": [0, 0, 6, 6, 0, 0, 0, 0], "local_events": [0, 1, 1, 1, 0, 0, 1, 0]})
    table, ratio, _ = d.rain_effect(hours, "local_events", shuffles=20)
    assert table.loc["heavy", "hours"] == 2 and table.loc["heavy", "with_event"] == 2
    assert table.loc["dry", "with_event"] == 2 and abs(ratio - 3.0) < 1e-9


if __name__ == "__main__":
    tests = [(name, test) for name, test in sorted(globals().items()) if name.startswith("test_")]
    for name, test in tests:
        test()
        print(f"ok {name}")
    print(f"{len(tests)} passed")
