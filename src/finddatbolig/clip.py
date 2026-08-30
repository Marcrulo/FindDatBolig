"""Cutting the map data down to the area the map actually shows.

The scrape reaches wider than the map does - OSM_BBOX is deliberately loose so
that routes are not cut at the source - and OpenStreetMap hands back whole ways
and relations, so one motorway feature runs from Copenhagen halfway across
Denmark. Drawn as they come, the lines leaving the area are most of what is on
screen.

So every geometry is clipped to VIEW_BBOX on the way out: a line that leaves the
box and comes back becomes two lines, and a line that never enters it is
dropped. Areas are kept whole if they touch the box, because half a
neighbourhood outline is a worse drawing than one that overhangs a little.
"""

from __future__ import annotations

from .config import VIEW_BBOX

# Cohen-Sutherland region codes, in GeoJSON's x = lon, y = lat.
LEFT, RIGHT, BELOW, ABOVE = 1, 2, 4, 8


def contains(lat: float, lon: float, box: tuple = VIEW_BBOX) -> bool:
    """Is this point inside the box? Edges count as inside."""
    south, west, north, east = box
    return south <= lat <= north and west <= lon <= east


def _code(x: float, y: float, box: tuple) -> int:
    south, west, north, east = box
    code = 0
    if x < west:
        code |= LEFT
    elif x > east:
        code |= RIGHT
    if y < south:
        code |= BELOW
    elif y > north:
        code |= ABOVE
    return code


def clip_segment(p0: list, p1: list, box: tuple = VIEW_BBOX):
    """The part of one segment that is inside the box, or None if none is.

    Cohen-Sutherland: while either end is outside, replace that end with where
    the segment crosses the edge it is outside of, and look again.
    """
    south, west, north, east = box
    (x0, y0), (x1, y1) = p0[:2], p1[:2]
    code0, code1 = _code(x0, y0, box), _code(x1, y1, box)

    while True:
        if not (code0 | code1):                 # both ends in
            return [x0, y0], [x1, y1]
        if code0 & code1:                       # both ends outside the same edge
            return None

        outside = code0 or code1
        if outside & ABOVE:
            x, y = x0 + (x1 - x0) * (north - y0) / (y1 - y0), north
        elif outside & BELOW:
            x, y = x0 + (x1 - x0) * (south - y0) / (y1 - y0), south
        elif outside & RIGHT:
            x, y = east, y0 + (y1 - y0) * (east - x0) / (x1 - x0)
        else:
            x, y = west, y0 + (y1 - y0) * (west - x0) / (x1 - x0)

        if outside == code0:
            x0, y0, code0 = x, y, _code(x, y, box)
        else:
            x1, y1, code1 = x, y, _code(x, y, box)


def clip_line(coords: list, box: tuple = VIEW_BBOX) -> list[list]:
    """One line in, the pieces of it inside the box out - none, one or many."""
    pieces: list[list] = []
    run: list = []
    for a, b in zip(coords, coords[1:]):
        kept = clip_segment(a, b, box)
        if kept is None:
            if len(run) > 1:
                pieces.append(run)
            run = []
            continue
        start, end = kept
        # The previous segment ended where this one starts only when the shared
        # point was inside; otherwise the line left the box in between.
        if run and run[-1] == start:
            run.append(end)
        else:
            if len(run) > 1:
                pieces.append(run)
            run = [start, end]
    if len(run) > 1:
        pieces.append(run)
    return pieces


def _overlaps(coords, box: tuple) -> bool:
    """Does any part of this nested coordinate list reach into the box?"""
    south, west, north, east = box
    xs, ys = [], []

    def walk(node):
        if node and isinstance(node[0], (int, float)):
            xs.append(node[0])
            ys.append(node[1])
            return
        for child in node:
            walk(child)

    walk(coords)
    if not xs:
        return False
    return min(xs) <= east and max(xs) >= west and min(ys) <= north and max(ys) >= south


def clip_geometry(geometry: dict, box: tuple = VIEW_BBOX) -> dict | None:
    """A geometry with everything outside the box removed, or None if nothing
    of it is left."""
    kind = geometry.get("type")
    coords = geometry.get("coordinates")
    if coords is None:
        return None

    if kind == "Point":
        return geometry if contains(coords[1], coords[0], box) else None

    if kind == "MultiPoint":
        kept = [c for c in coords if contains(c[1], c[0], box)]
        return {"type": "MultiPoint", "coordinates": kept} if kept else None

    if kind in ("LineString", "MultiLineString"):
        lines = [coords] if kind == "LineString" else coords
        pieces = [p for line in lines for p in clip_line(line, box)]
        if not pieces:
            return None
        if len(pieces) == 1:
            return {"type": "LineString", "coordinates": pieces[0]}
        return {"type": "MultiLineString", "coordinates": pieces}

    # Polygons are neighbourhood outlines, small enough to keep whole.
    return geometry if _overlaps(coords, box) else None


def clip_features(features, box: tuple = VIEW_BBOX) -> list[dict]:
    """Every feature that has something inside the box, clipped to it."""
    kept = []
    for feature in features:
        geometry = clip_geometry(feature.get("geometry") or {}, box)
        if geometry is None:
            continue
        kept.append({**feature, "geometry": geometry})
    return kept


def clip_collection(collection: dict, box: tuple = VIEW_BBOX) -> dict:
    """The same FeatureCollection, clipped to the box."""
    return {
        "type": "FeatureCollection",
        "features": clip_features(collection.get("features", []), box),
    }
