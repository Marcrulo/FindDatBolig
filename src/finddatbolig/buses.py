"""Find the bus routes that pass close to a point.

The full bus layer is unreadable when drawn all at once, so instead of a
global on/off toggle the map shows only the routes near wherever you are
looking: click a house (or the map) and you get its bus routes.
"""

from __future__ import annotations

import json
from functools import lru_cache

from .config import GEO_DIR
from .distances import point_segment_distance_m


@lru_cache(maxsize=1)
def _routes() -> list[dict]:
    """Load the bus layer once, keeping each route's segments for measuring."""
    path = GEO_DIR / "bus.geojson"
    if not path.exists():
        return []
    data = json.loads(path.read_text(encoding="utf-8"))
    routes = []
    for feature in data["features"]:
        segments = []
        for line in feature["geometry"]["coordinates"]:
            for (lon1, lat1), (lon2, lat2) in zip(line, line[1:]):
                segments.append((lat1, lon1, lat2, lon2))
        if segments:
            routes.append({"feature": feature, "segments": segments})
    return routes


def near(lat: float, lon: float, radius_m: float) -> dict:
    """GeoJSON of every bus route with a stretch within `radius_m` of a point.

    Routes are returned nearest-first with the measured distance attached, so
    the map can label "5A - 120 m away".
    """
    # Cheap bounding-box reject before doing the real distance maths.
    deg = radius_m / 111_320.0 * 1.5
    hits = []
    for route in _routes():
        best = None
        for seg in route["segments"]:
            if (
                min(seg[0], seg[2]) - deg > lat
                or max(seg[0], seg[2]) + deg < lat
                or min(seg[1], seg[3]) - deg * 1.8 > lon
                or max(seg[1], seg[3]) + deg * 1.8 < lon
            ):
                continue
            d = point_segment_distance_m(lat, lon, *seg)
            if best is None or d < best:
                best = d
        if best is not None and best <= radius_m:
            feature = json.loads(json.dumps(route["feature"]))
            feature["properties"]["distance_m"] = round(best)
            hits.append((best, feature))

    hits.sort(key=lambda h: h[0])
    return {"type": "FeatureCollection", "features": [f for _, f in hits]}
