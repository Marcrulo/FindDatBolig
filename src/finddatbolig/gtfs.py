"""Build the transit layers from Rejseplanen's GTFS feed.

Rejseplanen publishes the whole Danish timetable, shapes included, under
CC BY 4.0 as a single zip with no key and no rate limit. That makes it a
better source for the rail and bus geometry than Overpass, which throttles
hard and holds route data of varying quality. Only the motorways still come
from OpenStreetMap.
"""

from __future__ import annotations

import csv
import io
import json
import sqlite3
import zipfile
from collections import defaultdict
from pathlib import Path

import httpx

from .config import DATA_DIR, OSM_BBOX, STATIONS_PATH
from .layers import write_geojson
from .simplify import simplify

FEED_URL = "https://www.rejseplanen.info/labs/GTFS.zip"
FEED_PATH = DATA_DIR / "rejseplanen-gtfs.zip"

# GTFS agency ids in the Rejseplanen feed.
DSB = "203"
DSB_S_TOG = "318"
METROSELSKABET = "319"
HOVEDSTADENS_LETBANE = "481"
MOVIA = "221"

# GTFS route types: 1 is subway, 109 is suburban rail, 0 is tram, 3 and 700
# are ordinary and express bus.
LAYERS = {
    "s_train": {"agency": DSB_S_TOG, "types": {"109"}},
    # Regional and long-distance: RE, IC, ICL and the international services.
    # Type 2 is ordinary rail, as against 109 for the suburban S-tog.
    "regional": {"agency": DSB, "types": {"2"}},
    "metro": {"agency": METROSELSKABET, "types": {"1"}},
    "letbane": {"agency": HOVEDSTADENS_LETBANE, "types": {"0"}},
}
BUS_TYPES = {"3", "700"}

# The feed carries no route colours, so these are the official line colours,
# matching what OpenStreetMap records for the same lines.
COLOURS = {
    "A": "#00a4eb", "B": "#50ae30", "Bx": "#adce6d", "C": "#f68b1f",
    "E": "#7670b3", "F": "#fcc019", "H": "#e63511",
    "M1": "#007d58", "M2": "#ffc600", "M3": "#ff0a0a", "M4": "#009cd3",
    "L": "#00a0af",
    # Regional and intercity share one maroon: unlike the S-tog and Metro
    # lines these carry no colour in public use, and a made-up palette would
    # imply distinctions that riders do not make.
    "RE": "#7a1128", "IC": "#7a1128", "ICL": "#7a1128",
    "RJ": "#7a1128", "ECE": "#7a1128",
}
BUS_COLOUR = "#f5c400"  # Movia yellow

TOLERANCE = 0.00012  # about 10 m


def download(force: bool = False) -> Path:
    """Fetch the feed, keeping it on disk so a rebuild does not redownload."""
    if FEED_PATH.exists() and not force:
        return FEED_PATH
    FEED_PATH.parent.mkdir(parents=True, exist_ok=True)
    with httpx.stream("GET", FEED_URL, timeout=300, follow_redirects=True) as r:
        r.raise_for_status()
        with open(FEED_PATH, "wb") as fh:
            for chunk in r.iter_bytes(1 << 20):
                fh.write(chunk)
    return FEED_PATH


def _rows(zf: zipfile.ZipFile, name: str):
    """Stream one GTFS table without holding the whole file in memory."""
    with zf.open(name) as raw:
        yield from csv.DictReader(io.TextIOWrapper(raw, encoding="utf-8-sig"))


def _in_bbox(lat: float, lon: float) -> bool:
    south, west, north, east = OSM_BBOX
    return south <= lat <= north and west <= lon <= east


def _covers_new_ground(points, seen: set, cell: float = 0.002) -> bool:
    """Whether a shape adds geography the route does not already have.

    A route has dozens of shapes - one per service pattern - that mostly
    retrace the same track. Keeping the ones that reach somewhere new gives
    the main line plus its branches, without stacking twenty copies of the
    trunk on top of each other.
    """
    cells = {(round(lat / cell), round(lon / cell)) for lat, lon in points}
    return len(cells - seen) > max(3, 0.1 * len(cells))


def build(conn: sqlite3.Connection) -> dict:
    """Write the transit GeoJSON layers and the stations file.

    Takes `conn` for now because `geo.run(conn, ...)` passes it; unused here.
    """
    path = download()
    counts: dict[str, int] = {}

    with zipfile.ZipFile(path) as zf:
        # Which routes belong to which layer.
        route_layer: dict[str, str] = {}
        route_name: dict[str, str] = {}
        for r in _rows(zf, "routes.txt"):
            for layer, spec in LAYERS.items():
                if r["agency_id"] == spec["agency"] and r["route_type"] in spec["types"]:
                    route_layer[r["route_id"]] = layer
                    route_name[r["route_id"]] = r["route_short_name"]
            if r["agency_id"] == MOVIA and r["route_type"] in BUS_TYPES:
                route_layer[r["route_id"]] = "bus"
                route_name[r["route_id"]] = r["route_short_name"]

        # Which shapes and trips belong to those routes.
        shape_route: dict[str, str] = {}
        rail_trips: set[str] = set()
        for t in _rows(zf, "trips.txt"):
            layer = route_layer.get(t["route_id"])
            if layer is None:
                continue
            if t["shape_id"]:
                shape_route[t["shape_id"]] = t["route_id"]
            if layer != "bus":
                rail_trips.add(t["trip_id"])

        # The geometry itself. shapes.txt is over 100 MB, so it is read once,
        # in order, keeping only the shapes we asked for.
        shape_points: dict[str, list] = defaultdict(list)
        for row in _rows(zf, "shapes.txt"):
            if row["shape_id"] in shape_route:
                shape_points[row["shape_id"]].append(
                    (
                        int(row["shape_pt_sequence"]),
                        float(row["shape_pt_lat"]),
                        float(row["shape_pt_lon"]),
                    )
                )

        stations = _rail_stations(zf, rail_trips)

    # Group shapes by route, longest first, keeping the ones that add reach.
    by_route: dict[str, list] = defaultdict(list)
    for shape_id, points in shape_points.items():
        points.sort()
        by_route[shape_route[shape_id]].append([(lat, lon) for _, lat, lon in points])

    features: dict[str, list] = defaultdict(list)
    for route_id, shapes in by_route.items():
        layer = route_layer[route_id]
        ref = route_name[route_id] or route_id

        if layer == "bus" and not any(
            _in_bbox(lat, lon) for shape in shapes for lat, lon in shape[::20]
        ):
            continue

        seen: set = set()
        lines = []
        for shape in sorted(shapes, key=len, reverse=True):
            if not _covers_new_ground(shape, seen):
                continue
            seen.update((round(la / 0.002), round(lo / 0.002)) for la, lo in shape)
            lines.append([[lon, lat] for lat, lon in simplify(shape, TOLERANCE)])
        if not lines:
            continue

        features[layer].append(
            {
                "type": "Feature",
                "properties": {
                    "ref": ref,
                    "layer": layer,
                    "name": ref,
                    "colour": COLOURS.get(ref, BUS_COLOUR),
                },
                "geometry": {"type": "MultiLineString", "coordinates": lines},
            }
        )

    # Derived from LAYERS so adding a system cannot leave its file unwritten.
    for layer in (*LAYERS, "bus"):
        write_geojson(layer, features.get(layer, []))
        counts[layer] = len(features.get(layer, []))

    STATIONS_PATH.parent.mkdir(parents=True, exist_ok=True)
    STATIONS_PATH.write_text(
        json.dumps(
            [
                {"station_id": sid, "system": system, "name": name,
                 "lat": lat, "lon": lon}
                for sid, system, name, lat, lon in stations
            ],
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    counts["stations"] = len(stations)
    return counts


def _rail_stations(zf: zipfile.ZipFile, rail_trips: set[str]) -> list[tuple]:
    """The stops served by the rail lines, one row per station per system.

    stop_times.txt is the largest table in the feed by some way, so it is
    streamed once and only the stop ids of rail trips are kept.
    """
    trip_route = {}
    for t in _rows(zf, "trips.txt"):
        if t["trip_id"] in rail_trips:
            trip_route[t["trip_id"]] = t["route_id"]

    route_layer = {}
    for r in _rows(zf, "routes.txt"):
        for layer, spec in LAYERS.items():
            if r["agency_id"] == spec["agency"] and r["route_type"] in spec["types"]:
                route_layer[r["route_id"]] = layer

    stop_layers: dict[str, set] = defaultdict(set)
    for st in _rows(zf, "stop_times.txt"):
        route = trip_route.get(st["trip_id"])
        if route is None:
            continue
        layer = route_layer.get(route)
        if layer:
            stop_layers[st["stop_id"]].add(layer)

    rows = {}
    for stop in _rows(zf, "stops.txt"):
        layers = stop_layers.get(stop["stop_id"])
        if not layers:
            continue
        lat, lon = float(stop["stop_lat"]), float(stop["stop_lon"])
        if not _in_bbox(lat, lon):
            continue
        # Platforms of the same station share a name; one marker each is enough.
        name = stop["stop_name"].split("(")[0].strip()
        for layer in layers:
            rows.setdefault(f"{layer}:{name}", (f"{layer}:{name}", layer, name, lat, lon))
    return list(rows.values())
