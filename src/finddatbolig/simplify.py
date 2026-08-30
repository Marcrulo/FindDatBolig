"""Ramer-Douglas-Peucker line simplification.

Route geometry straight out of OpenStreetMap carries far more points than a
web map needs. Dropping the redundant ones keeps the GeoJSON files small
enough to serve from memory without changing how the lines look.
"""

from __future__ import annotations

Point = tuple[float, float]


def _perpendicular_distance(p: Point, a: Point, b: Point) -> float:
    if a == b:
        return ((p[0] - a[0]) ** 2 + (p[1] - a[1]) ** 2) ** 0.5
    dx, dy = b[0] - a[0], b[1] - a[1]
    # Twice the triangle area over the base length is the height.
    num = abs(dy * p[0] - dx * p[1] + b[0] * a[1] - b[1] * a[0])
    return num / ((dx * dx + dy * dy) ** 0.5)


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
