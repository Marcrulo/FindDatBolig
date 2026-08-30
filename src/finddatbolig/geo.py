"""Build the map layers.

Transit comes from Rejseplanen's GTFS feed (see gtfs.py). Only the roads come
from OpenStreetMap, because no timetable feed contains roads.
"""

from __future__ import annotations

import sqlite3
import time

from . import gtfs
from .config import OSM_BBOX
from .layers import write_geojson
from .overpass import OverpassError, query
from .simplify import simplify

TOLERANCE = 0.00012  # about 10 m
MOTORWAY_COLOUR = "#e07a3f"
RING_COLOUR = "#c98b3e"

# How many times to sweep the tile list before giving up on the stragglers.
ROAD_PASSES = 4


def _motorway_query(bbox: tuple[float, float, float, float]) -> str:
    return f"""
[out:json][timeout:60];
way["highway"~"^(motorway|motorway_link)$"]({",".join(str(v) for v in bbox)});
out geom;
"""


def _ring_query(bbox: tuple[float, float, float, float]) -> str:
    """Copenhagen's ring roads O2, O3 and O4.

    They are ordinary primary roads carrying a ref, not motorways, so they come
    from the ref rather than the highway class - and they stay out of the
    motorway layer, because dist_motorway_m is measured off that file and a
    ring road through Herlev is not a motorway.
    """
    return f"""
[out:json][timeout:60];
way["ref"~"^O[2-4]$"]["highway"]({",".join(str(v) for v in bbox)});
out geom;
"""


def _tiles(bbox, rows: int = 4, cols: int = 4):
    """Split the area into smaller boxes.

    Overpass answers a small query readily and times out on a large one, so
    asking four times for a quarter each is more likely to succeed than asking
    once for the whole region.
    """
    south, west, north, east = bbox
    dlat = (north - south) / rows
    dlon = (east - west) / cols
    for r in range(rows):
        for c in range(cols):
            yield (
                round(south + r * dlat, 4),
                round(west + c * dlon, 4),
                round(south + (r + 1) * dlat, 4),
                round(west + (c + 1) * dlon, 4),
            )


def _fetch_tiled(make_query, what: str) -> dict[int, dict]:
    """Every way matching a query across the whole area, tile by tile."""
    ways: dict[int, dict] = {}
    pending = list(_tiles(OSM_BBOX))
    total = len(pending)

    # One tile failing should not discard the tiles that succeeded. Cached
    # tiles return instantly, so each pass only retries what is still missing.
    for attempt in range(ROAD_PASSES):
        failed = []
        for tile in pending:
            try:
                # A tile can honestly contain no road of this kind - open sea,
                # or countryside north of the network - so an empty answer here
                # is a result, not a failure.
                data = query(make_query(tile), allow_empty=True)
            except OverpassError as exc:
                failed.append(tile)
                print(f"    {what} tile {tile}: {str(exc)[:60]}...", flush=True)
                continue
            for way in data.get("elements", []):
                # Tiles overlap at their edges, so the same way arrives twice.
                ways[way["id"]] = way
            print(
                f"    {total - len(failed) - len(pending) + pending.index(tile) + 1}"
                f"/{total} tiles, {len(ways)} ways",
                flush=True,
            )
            # Overpass bans IPs that hammer it; this keeps us welcome.
            time.sleep(2)

        pending = failed
        if not pending:
            break
        print(f"    {len(pending)} tiles still missing, waiting to retry", flush=True)
        time.sleep(30 * (attempt + 1))

    if pending:
        raise OverpassError(
            f"{len(pending)} of {total} {what} tiles could not be fetched. "
            "The rest are cached - re-run `uv run fdb geo` to pick up only "
            "what is missing."
        )
    return ways


def _road_features(ways: dict[int, dict], layer: str, colour: str) -> list[dict]:
    features = []
    for way in ways.values():
        geom = way.get("geometry")
        if not geom or len(geom) < 2:
            continue
        points = simplify([(p["lon"], p["lat"]) for p in geom], TOLERANCE)
        tags = way.get("tags", {})
        features.append(
            {
                "type": "Feature",
                "properties": {
                    "ref": tags.get("ref"),
                    "layer": layer,
                    "name": tags.get("name"),
                    # Slip roads are drawn thinner, whichever road they leave.
                    "link": (tags.get("highway") or "").endswith("_link"),
                    "colour": colour,
                },
                "geometry": {
                    "type": "LineString",
                    "coordinates": [[x, y] for x, y in points],
                },
            }
        )
    return features


def build_motorways() -> int:
    """Fetch motorways and their ramps as a single layer."""
    ways = _fetch_tiled(_motorway_query, "motorway")
    features = _road_features(ways, "motorway", MOTORWAY_COLOUR)
    write_geojson("motorway", features)
    return len(features)


def build_rings() -> int:
    """Fetch the O2-O4 ring roads as their own layer."""
    ways = _fetch_tiled(_ring_query, "ring")
    features = _road_features(ways, "ring", RING_COLOUR)
    write_geojson("ring", features)
    return len(features)


def run(conn: sqlite3.Connection, skip_motorways: bool = False) -> dict:
    """Build every map layer."""
    print("  transit: reading the Rejseplanen GTFS feed...")
    result = gtfs.build(conn)
    for layer in (*gtfs.LAYERS, "bus"):
        print(f"    {layer:<10} {result[layer]} routes")
    print(f"    stations   {result['stations']}")

    if skip_motorways:
        return result

    # Overpass throttles by IP, so a failure here should not throw away the
    # transit layers that already built cleanly.
    print("  roads: querying OpenStreetMap...")
    for layer, build in (("motorway", build_motorways), ("ring", build_rings)):
        try:
            result[layer] = build()
            print(f"    {layer:<10} {result[layer]} ways")
        except Exception as exc:
            result[layer] = 0
            print(f"    {layer:<10} FAILED: {exc}")
            print("    Everything else is built. Re-run `uv run fdb geo` later.")
    return result
