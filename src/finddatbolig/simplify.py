"""Ramer-Douglas-Peucker line simplification.

Route geometry straight out of OpenStreetMap carries far more points than a
web map needs. Dropping the redundant ones keeps the GeoJSON files small
enough to serve from memory without changing how the lines look.
"""

from __future__ import annotations

Point = tuple[float, float]


def _perpendicular_distance(p: Point, a: Point, b: Point) -> float:
    """Distance from p to the segment a-b - not to the infinite line through
    them. A route that runs to the end of a road and comes back the same way
    has its turning point on that line, and measuring to the line drops it:
    the bus would be drawn turning round short of where it really turns."""
    dx, dy = b[0] - a[0], b[1] - a[1]
    if dx == 0 and dy == 0:
        return ((p[0] - a[0]) ** 2 + (p[1] - a[1]) ** 2) ** 0.5
    t = max(0.0, min(1.0, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy)))
    return ((p[0] - a[0] - t * dx) ** 2 + (p[1] - a[1] - t * dy) ** 2) ** 0.5


def simplify(points: list[Point], tolerance: float) -> list[Point]:
    """Reduce a polyline to its significant vertices."""
    if len(points) < 3:
        return list(points)

    worst_index, worst_dist = 0, 0.0
    for i in range(1, len(points) - 1):
        d = _perpendicular_distance(points[i], points[0], points[-1])
        if d > worst_dist:
            worst_index, worst_dist = i, d

    if worst_dist <= tolerance:
        return [points[0], points[-1]]

    left = simplify(points[: worst_index + 1], tolerance)
    right = simplify(points[worst_index:], tolerance)
    return left[:-1] + right
