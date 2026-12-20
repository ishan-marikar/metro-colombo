"""Builds the place search and walking network files the web app serves from web/public/osm.

Reads a Geofabrik extract with DuckDB, so it needs no server and no geocoding account:

    python ops/places/build.py --pbf sri-lanka-YYMMDD.osm.pbf --stamp 2026-12-19 --routes CM01
"""

import argparse
import hashlib
import json
import math
import os
import re
import shutil
import sys
import unicodedata
import urllib.request

import duckdb

CORRIDOR_METERS = 1000
MERGE_METERS = 150

WALKABLE = (
    "trunk", "trunk_link", "primary", "primary_link", "secondary", "secondary_link",
    "tertiary", "tertiary_link", "unclassified", "residential", "living_street", "service",
    "pedestrian", "footway", "path", "steps", "track", "road", "corridor", "crossing",
)
CLOSED = ("no", "private", "customers", "delivery", "military", "permit")
FOOT_OPEN = ("yes", "designated", "permissive")

CATEGORIES = [
    ("hospital", "amenity", ("hospital", "clinic", "doctors")),
    ("school", "amenity", ("school", "college", "university", "kindergarten")),
    ("market", "amenity", ("marketplace",)),
    ("station", "railway", ("station", "halt")),
    ("station", "amenity", ("bus_station",)),
    ("mall", "shop", ("mall", "supermarket", "department_store")),
    ("worship", "amenity", ("place_of_worship",)),
    ("service", "amenity", ("police", "post_office", "townhall", "courthouse", "library", "bank", "embassy",
                            "community_centre", "theatre", "cinema", "public_building", "fire_station")),
    ("office", "office", None),
    ("landmark", "tourism", ("attraction", "museum", "hotel", "gallery", "zoo", "viewpoint")),
    ("landmark", "leisure", ("park", "stadium", "sports_centre")),
    ("landmark", "historic", None),
    ("area", "place", ("suburb", "neighbourhood", "quarter", "town", "village", "city")),
    ("building", "building", None),
]


def meters(a, b):
    lat = math.radians(b[0] - a[0])
    lng = math.radians(b[1] - a[1])
    h = math.sin(lat / 2) ** 2 + math.cos(math.radians(a[0])) * math.cos(math.radians(b[0])) * math.sin(lng / 2) ** 2
    return 6371000 * 2 * math.atan2(math.sqrt(h), math.sqrt(1 - h))


def plain(text):
    folded = unicodedata.normalize("NFKC", text).casefold()
    return re.sub(r"[\s.,'’()\-/&]+", " ", folded).strip()


def category(tags):
    for name, key, values in CATEGORIES:
        value = tags.get(key)
        if value and value != "no" and (values is None or value in values):
            return name
    return None


def names(tags):
    """The display name per language, then every other name worth searching."""
    main = tags.get("name") or tags.get("name:en")
    shown = {"en": tags.get("name:en") or main, "si": tags.get("name:si"), "ta": tags.get("name:ta")}
    aliases = []
    for key in ("name", "alt_name", "alt_name:en", "short_name", "short_name:en", "official_name", "old_name", "loc_name"):
        aliases += [part.strip() for part in tags.get(key, "").split(";") if part.strip()]
    known = {plain(value) for value in shown.values() if value}
    extra = []
    for alias in aliases:
        if plain(alias) not in known:
            known.add(plain(alias))
            extra.append(alias)
    return shown, extra


def open_to_walkers(tags):
    if tags.get("foot") in FOOT_OPEN:
        return True
    return tags.get("foot") not in CLOSED + ("use_sidepath",) and tags.get("access") not in CLOSED


def fetch_stops(api, codes):
    stops = {}
    request = lambda path: json.load(
        urllib.request.urlopen(urllib.request.Request(api + path, headers={"User-Agent": "metro-places"}), timeout=30)
    )
    listed = [route["code"] for route in request("/routes")["routes"]]
    missing = set(codes) - set(listed)
    if missing:
        sys.exit(f"unknown routes: {', '.join(sorted(missing))}")
    for code in codes:
        body = request(f"/routes/{code}/stops")
        for direction in body.get("directions", [body]):
            for stop in direction["stops"]:
                stops[stop["id"]] = (stop["latitude"], stop["longitude"])
    return stops


class Corridor:
    """Whether a point is near enough to a stop, by grid so millions of points stay quick."""

    def __init__(self, stops):
        self.cells = {}
        for lat, lng in stops.values():
            for i in (-1, 0, 1):
                for j in (-1, 0, 1):
                    self.cells.setdefault((math.floor(lat * 100) + i, math.floor(lng * 100) + j), []).append((lat, lng))

    def holds(self, lat, lng):
        near = self.cells.get((math.floor(lat * 100), math.floor(lng * 100)), ())
        return any(meters((lat, lng), stop) <= CORRIDOR_METERS for stop in near)


def load(con, pbf, stops, corridor):
    con.execute("INSTALL spatial; LOAD spatial; SET preserve_insertion_order=false")
    lats = [lat for lat, _ in stops.values()]
    lngs = [lng for _, lng in stops.values()]
    box = (min(lats) - 0.02, max(lats) + 0.02, min(lngs) - 0.02, max(lngs) + 0.02)
    source = f"ST_ReadOSM('{pbf}')"
    con.execute(f"CREATE TABLE n AS SELECT id, lat, lon, tags FROM {source} WHERE kind='node' AND lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?", box)
    nodes, tagged = {}, {}
    for node, lat, lng, tags in con.execute("SELECT * FROM n").fetchall():
        if corridor.holds(lat, lng):
            nodes[node] = (lat, lng)
            if tags:
                tagged[node] = dict(tags)
    con.execute("CREATE TABLE keep AS SELECT unnest(?::BIGINT[]) AS id", [list(nodes)])
    con.execute(
        f"""CREATE TABLE w AS SELECT id, tags, refs FROM {source} WHERE kind='way' AND tags IS NOT NULL"""
    )
    ways = {
        way: (dict(tags), refs)
        for way, tags, refs in con.execute(
            "SELECT id, tags, refs FROM w WHERE id IN (SELECT w.id FROM w, unnest(w.refs) AS r(node) JOIN keep ON keep.id = r.node)"
        ).fetchall()
    }
    relations = con.execute(
        f"""SELECT id, tags, refs, ref_types::VARCHAR[], ref_roles FROM {source}
            WHERE kind='relation' AND tags['type'] IN ('multipolygon','site') AND (tags['name'] IS NOT NULL OR tags['name:en'] IS NOT NULL)"""
    ).fetchall()
    members = sorted({ref for _, _, refs, types, _ in relations for ref, kind in zip(refs, types) if kind == "way"})
    con.execute("CREATE TABLE m AS SELECT unnest(?::BIGINT[]) AS id", [members])
    outlines = dict(con.execute(f"SELECT id, refs FROM {source} WHERE kind='way' AND id IN (SELECT id FROM m)").fetchall())
    return nodes, tagged, ways, relations, outlines


def walking_graph(nodes, tagged, ways):
    blocked = {
        node for node, tags in tagged.items()
        if "barrier" in tags and (not open_to_walkers(tags) or tags.get("locked") == "yes" or tags["barrier"] in ("wall", "fence"))
    }
    edges = {}
    for tags, refs in ways.values():
        if tags.get("highway") not in WALKABLE or not open_to_walkers(tags) or tags.get("area") == "yes":
            continue
        one_way = tags.get("oneway:foot") in ("yes", "1")
        for a, b in zip(refs, refs[1:]):
            if a == b or a not in nodes or b not in nodes or a in blocked or b in blocked:
                continue
            key = (min(a, b), max(a, b))
            direction = 0 if not one_way else (1 if a < b else -1)
            known = edges.get(key)
            edges[key] = direction if known is None or known == direction else 0
    return edges, blocked


def simplify(nodes, edges, keep):
    """Drops nodes that only bend a path by a metre or two."""
    around = {}
    for a, b in edges:
        around.setdefault(a, set()).add(b)
        around.setdefault(b, set()).add(a)
    for node in list(around):
        if node in keep or len(around[node]) != 2:
            continue
        a, b = around[node]
        left, right = edges.get((min(a, node), max(a, node))), edges.get((min(b, node), max(b, node)))
        if left or right or b in around[a]:
            continue
        direct = meters(nodes[a], nodes[b])
        if meters(nodes[a], nodes[node]) + meters(nodes[node], nodes[b]) - direct > 0.5 or direct > 200:
            continue
        del edges[(min(a, node), max(a, node))], edges[(min(b, node), max(b, node))], around[node]
        around[a].discard(node), around[b].discard(node)
        around[a].add(b), around[b].add(a)
        edges[(min(a, b), max(a, b))] = 0
    return edges


def entrances(outline, nodes, tagged, graph_nodes):
    """Mapped entrances first; otherwise where a path meets the boundary."""
    mapped = []
    for node in outline:
        tags = tagged.get(node, {})
        if tags.get("entrance") in (None, "no", "exit", "emergency", "service", "garage") and tags.get("barrier") not in ("gate", "entrance"):
            continue
        if open_to_walkers(tags):
            mapped.append((node, tags.get("name:en") or tags.get("name") or tags.get("ref") or ""))
    if mapped:
        mapped.sort(key=lambda item: (tagged[item[0]].get("entrance") != "main", item[1] == ""))
        return "mapped", mapped[:4]
    met = [node for node in dict.fromkeys(outline) if node in graph_nodes and node in nodes]
    spaced = []
    for node in met:
        if all(meters(nodes[node], nodes[other]) > 40 for other, _ in spaced):
            spaced.append((node, ""))
    return ("inferred", spaced[:4]) if spaced else ("none", [])


def places(nodes, tagged, ways, relations, outlines, graph_nodes):
    found = []

    def add(key, tags, outline):
        kind = category(tags)
        shown, aliases = names(tags)
        if not kind or not shown["en"]:
            return
        points = [nodes[ref] for ref in outline if ref in nodes]
        if not points:
            return
        centre = (sum(p[0] for p in points) / len(points), sum(p[1] for p in points) / len(points))
        if len(outline) == 1:
            evidence, doors = "point", []
        else:
            evidence, doors = entrances(outline, nodes, tagged, graph_nodes)
        found.append({
            "key": key, "kind": kind, "names": shown, "aliases": aliases, "centre": centre, "evidence": evidence,
            "doors": [(nodes[node], label) for node, label in doors],
            "locality": tags.get("addr:suburb") or tags.get("addr:city") or "",
        })

    for node, tags in tagged.items():
        add(f"n{node}", tags, [node])
    for way, (tags, refs) in ways.items():
        if "highway" not in tags:
            add(f"w{way}", tags, refs)
    for relation, tags, refs, types, roles in relations:
        outline = [
            node for ref, kind, role in zip(refs, types, roles)
            if kind == "way" and role != "inner" for node in outlines.get(ref, ())
        ]
        add(f"r{relation}", dict(tags), outline)

    areas = [p for p in found if p["kind"] == "area"]
    for place in found:
        if not place["locality"] and place["kind"] != "area" and areas:
            near = min(areas, key=lambda area: meters(area["centre"], place["centre"]))
            if meters(near["centre"], place["centre"]) < 2000:
                place["locality"] = near["names"]["en"]
    return merge(found)


def merge(found):
    rank = {"mapped": 0, "inferred": 1, "point": 2, "none": 3}
    found.sort(key=lambda p: (rank[p["evidence"]], p["key"]))
    by_name, kept, merged = {}, [], 0
    for place in found:
        same = by_name.setdefault((plain(place["names"]["en"]), place["kind"]), [])
        twin = next((p for p in same if meters(p["centre"], place["centre"]) <= MERGE_METERS), None)
        if twin:
            merged += 1
            for lang, name in place["names"].items():
                twin["names"][lang] = twin["names"][lang] or name
            twin["aliases"] += [a for a in place["aliases"] if a not in twin["aliases"]]
            continue
        same.append(place)
        kept.append(place)
    kept.sort(key=lambda p: p["key"])
    return kept, merged


def e5(value):
    return round(value * 1e5)


def write(out, stamp, routes, nodes, edges, listed, summary):
    version = f"v{stamp.replace('-', '')}-{'-'.join(routes).lower()}"
    folder = os.path.join(out, version)
    os.makedirs(folder, exist_ok=True)
    used = sorted({node for edge in edges for node in edge}, key=lambda node: nodes[node])
    index = {node: i for i, node in enumerate(used)}
    flat, last = [], (0, 0)
    for node in used:
        here = (e5(nodes[node][0]), e5(nodes[node][1]))
        flat += [here[0] - last[0], here[1] - last[1]]
        last = here
    links, last_from = [], 0
    for a, b, way in sorted((index[a], index[b], way) if index[a] < index[b] else (index[b], index[a], -way) for (a, b), way in edges.items()):
        links += [a - last_from, b - a, way]
        last_from = a
    source = {"source": "OpenStreetMap", "licence": "ODbL-1.0", "attribution": "© OpenStreetMap contributors", "extract": stamp}
    search = {**source, "places": [
        [p["key"], p["kind"], p["names"]["en"], p["names"]["si"] or "", p["names"]["ta"] or "", p["aliases"], p["locality"],
         e5(p["centre"][0]), e5(p["centre"][1]), p["evidence"], [[e5(lat), e5(lng), label] for (lat, lng), label in p["doors"]]]
        for p in listed
    ]}
    files = {}
    for name, body in (("search", search), ("walk", {**source, "nodes": flat, "edges": links})):
        data = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode()
        with open(os.path.join(folder, f"{name}.json"), "wb") as file:
            file.write(data)
        files[name] = {"path": f"{version}/{name}.json", "sha256": hashlib.sha256(data).hexdigest(), "bytes": len(data)}
    path = os.path.join(out, "manifest.json")
    previous = None
    if os.path.exists(path):
        with open(path) as file:
            current = json.load(file)
        previous = current if current["version"] != version else current.get("previous")
        if previous:
            previous = {key: value for key, value in previous.items() if key != "previous"}
    manifest = {"schema": 1, "version": version, "routes": routes, **source, "files": files, "counts": summary, "previous": previous}
    with open(path, "w") as file:
        json.dump(manifest, file, indent=2, ensure_ascii=False)
        file.write("\n")
    keep = {version, previous and previous["version"]}
    for old in os.listdir(out):
        if re.fullmatch(r"v\d{8}-[\w-]+", old) and old not in keep:
            shutil.rmtree(os.path.join(out, old))
    return manifest


def rollback(out):
    path = os.path.join(out, "manifest.json")
    with open(path) as file:
        current = json.load(file)
    previous = current.get("previous")
    if not previous:
        sys.exit("no previous version to go back to")
    with open(path, "w") as file:
        json.dump({**previous, "previous": {k: v for k, v in current.items() if k != "previous"}}, file, indent=2, ensure_ascii=False)
        file.write("\n")
    print(f"now serving {previous['version']}")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--pbf")
    parser.add_argument("--stamp", help="the extract's date, YYYY-MM-DD")
    parser.add_argument("--routes", default="CM01", help="comma-separated corridor routes")
    parser.add_argument("--api", default="https://metro.manasa.ai/api")
    parser.add_argument("--out", default=os.path.join(os.path.dirname(__file__), "../../web/public/osm"))
    parser.add_argument("--rollback", action="store_true")
    args = parser.parse_args()
    if args.rollback:
        return rollback(args.out)
    if not args.pbf or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", args.stamp or ""):
        parser.error("--pbf and --stamp YYYY-MM-DD are required")
    routes = args.routes.split(",")
    stops = fetch_stops(args.api, routes)
    nodes, tagged, ways, relations, outlines = load(duckdb.connect(), args.pbf, stops, Corridor(stops))
    edges, blocked = walking_graph(nodes, tagged, ways)
    graph_nodes = {node for edge in edges for node in edge}
    listed, merged = places(nodes, tagged, ways, relations, outlines, graph_nodes)
    edges = simplify(nodes, edges, set())
    summary = {
        "places": len(listed), "merged": merged, "edges": len(edges), "blocked_gates": len(blocked),
        **{f"entrance_{kind}": sum(p["evidence"] == kind for p in listed) for kind in ("mapped", "inferred", "point", "none")},
        "with_sinhala": sum(bool(p["names"]["si"]) for p in listed), "with_tamil": sum(bool(p["names"]["ta"]) for p in listed),
    }
    manifest = write(args.out, args.stamp, routes, nodes, edges, listed, summary)
    print(json.dumps({"version": manifest["version"], "files": manifest["files"], **summary}, indent=2))


if __name__ == "__main__":
    main()
