"""Checks the place and walking files on a small made-up town. Run: python test_build.py"""

import contextlib
import io
import json
import os
import tempfile

import build

# A road 1-2-3-4 with a bend at 2, a campus outline 10-11-12, and a footpath 3-11 through its gate.
NODES = {
    1: (6.9000, 79.9000), 2: (6.9005, 79.9000), 3: (6.9010, 79.9000), 4: (6.9010, 79.9010),
    10: (6.9020, 79.9000), 11: (6.9015, 79.9000), 12: (6.9020, 79.9010),
}
ROAD = {"highway": "residential"}


def graph(ways, tagged=None):
    return build.walking_graph(NODES, tagged or {}, dict(enumerate(ways)))


def test_only_open_ways_are_walkable():
    open_way = [(1, 2), (2, 3)]
    for tags, expected in [
        (ROAD, open_way),
        ({"highway": "motorway"}, []),
        ({**ROAD, "access": "private"}, []),
        ({**ROAD, "access": "private", "foot": "yes"}, open_way),
        ({**ROAD, "foot": "no"}, []),
    ]:
        assert sorted(graph([(tags, [1, 2, 3])])[0]) == expected, tags


def test_locked_gates_and_walls_stop_a_path():
    for tags, blocks in [
        ({"barrier": "gate"}, False),
        ({"barrier": "gate", "access": "private"}, True),
        ({"barrier": "gate", "locked": "yes"}, True),
        ({"barrier": "wall"}, True),
    ]:
        edges, blocked = graph([(ROAD, [1, 2, 3])], {2: tags})
        assert (edges == {}, blocked == {2}) == (blocks, blocks), tags


def test_one_way_on_foot_keeps_its_direction_and_car_one_way_does_not_matter():
    assert graph([({**ROAD, "oneway:foot": "yes"}, [2, 1])])[0] == {(1, 2): -1}
    assert graph([({**ROAD, "oneway": "yes"}, [2, 1])])[0] == {(1, 2): 0}


def test_simplifying_drops_straight_points_but_not_corners():
    edges = build.simplify(NODES, graph([(ROAD, [1, 2, 3, 4])])[0], set())
    assert sorted(edges) == [(1, 3), (3, 4)]


def test_entrances_prefer_mapped_ones_then_where_a_path_meets_the_edge():
    outline = [10, 11, 12, 10]
    assert build.entrances(outline, NODES, {12: {"entrance": "main", "name": "Gate A"}}, {11}) == ("mapped", [(12, "Gate A")])
    assert build.entrances(outline, NODES, {12: {"entrance": "main", "access": "private"}}, {11}) == ("inferred", [(11, "")])
    assert build.entrances(outline, NODES, {}, set()) == ("none", [])


def found(ways, tagged):
    return build.places(NODES, tagged, ways, [], {}, {11})


def test_a_campus_and_its_label_are_one_place_with_every_name():
    campus = {"amenity": "university", "name": "Town Campus", "alt_name": "TC;Old College"}
    label = {"amenity": "university", "name": "Town Campus", "name:si": "නගර සරසවිය"}
    listed, merged = found({7: (campus, [10, 11, 12, 10])}, {10: label})
    [place] = listed
    assert merged == 1
    assert (place["evidence"], place["names"]["si"], place["aliases"]) == ("inferred", "නගර සරසවිය", ["TC", "Old College"])


def test_unnamed_and_uncategorised_things_are_left_out():
    assert found({}, {1: {"amenity": "school"}, 2: {"name": "Someone's house"}}) == ([], 0)


def publish(out, stamp):
    edges, _ = graph([(ROAD, [1, 2, 3, 4])])
    listed, _ = found({}, {1: {"amenity": "school", "name": "Town School"}})
    return build.write(out, stamp, ["CM01"], NODES, edges, listed, {})


def served(out):
    return json.load(open(f"{out}/manifest.json"))


def test_publishing_keeps_one_version_to_go_back_to():
    with tempfile.TemporaryDirectory() as out:
        for stamp in ("2026-10-01", "2026-11-01", "2026-12-01"):
            publish(out, stamp)
        folders = lambda: sorted(name for name in os.listdir(out) if name.startswith("v"))
        assert folders() == ["v20261101-cm01", "v20261201-cm01"]
        with contextlib.redirect_stdout(io.StringIO()):
            build.rollback(out)
        assert (served(out)["version"], served(out)["previous"]["version"]) == ("v20261101-cm01", "v20261201-cm01")
        for file in served(out)["files"].values():
            assert os.path.getsize(f"{out}/{file['path']}") == file["bytes"]
        publish(out, "2026-11-01")
        assert served(out)["previous"]["version"] == "v20261201-cm01", "publishing the same version again keeps the way back"


def test_the_first_version_has_nothing_to_go_back_to():
    with tempfile.TemporaryDirectory() as out:
        publish(out, "2026-12-01")
        try:
            build.rollback(out)
        except SystemExit as error:
            assert "no previous" in str(error)
        else:
            raise AssertionError("rolled back to nothing")
        assert served(out)["version"] == "v20261201-cm01"


if __name__ == "__main__":
    for name, test in list(globals().items()):
        if name.startswith("test_"):
            test()
            print("ok", name)
