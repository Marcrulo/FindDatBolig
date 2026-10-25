"""Precompute how far each listing is from the transport network.

Straight-line distances, not travel times: enough to answer "is this place
within walking distance of an S-train?", which is the question the filters
are for. Computed once at ingest time and stored as plain columns so
filtering stays a simple SQL WHERE.
"""

from __future__ import annotations

import json
import math
import sqlite3
from collections import defaultdict
from pathlib import Path

from .commute import CommuteTable
from .config import COMMUTE_PATH, GEO_DIR, STATIONS_PATH, WORKPLACES
from .flood import RAIN, SEA, FloodGrid
from .noise import GRID_PATH, NoiseGrid

EARTH_RADIUS_M = 6_371_000.0

# Roughly how many metres one degree of latitude covers. Longitude shrinks
# with latitude, which matters at Copenhagen's 55.7N (a degree of longitude is
# only about 56% of a degree of latitude).
M_PER_DEG_LAT = 111_320.0


def haversine(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Great-circle distance in metres."""
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = p2 - p1
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * EARTH_RADIUS_M * math.asin(math.sqrt(a))


def _m_per_deg_lon(lat: float) -> float:
    return M_PER_DEG_LAT * math.cos(math.radians(lat))


def point_segment_distance_m(
    lat: float, lon: float, alat: float, alon: float, blat: float, blon: float
) -> float:
    """Distance from a point to a line segment, in metres.

    Works in a local flat projection around the point, which is accurate to
    well under a metre over the few kilometres we ever measure.
    """
    mx = _m_per_deg_lon(lat)
    px, py = 0.0, 0.0
    ax, ay = (alon - lon) * mx, (alat - lat) * M_PER_DEG_LAT
    bx, by = (blon - lon) * mx, (blat - lat) * M_PER_DEG_LAT

    dx, dy = bx - ax, by - ay
    if dx == 0 and dy == 0:
        return math.hypot(ax, ay)
    # Project the point onto the segment, clamped to its ends.
    t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
    return math.hypot(ax + t * dx, ay + t * dy)


class SegmentIndex:
    """A coarse grid index over line segments, for nearest-segment lookups.

    Without it, every listing would be compared against every motorway
    segment in the region; the grid cuts that to a handful of candidates.
    """

    CELL_DEG = 0.02  # about 2.2 km north-south

    def __init__(self, segments: list[tuple[float, float, float, float]]):
        self.segments = segments
        self.cells: dict[tuple[int, int], list[int]] = defaultdict(list)
        for i, (alat, alon, blat, blon) in enumerate(segments):
            for cell in self._cells_for(alat, alon, blat, blon):
                self.cells[cell].append(i)
        # The occupied extent of the grid, used to work out how far a search
        # has to widen before it has certainly seen every segment.
        if self.cells:
            ys = [y for y, _ in self.cells]
            xs = [x for _, x in self.cells]
            self.bounds = (min(ys), max(ys), min(xs), max(xs))
        else:
            self.bounds = None

    def _cells_for(self, alat, alon, blat, blon):
        lat0, lat1 = sorted((alat, blat))
        lon0, lon1 = sorted((alon, blon))
        for y in range(int(lat0 // self.CELL_DEG), int(lat1 // self.CELL_DEG) + 1):
            for x in range(int(lon0 // self.CELL_DEG), int(lon1 // self.CELL_DEG) + 1):
                yield (y, x)

    def nearest_m(self, lat: float, lon: float, max_rings: int | None = None) -> float | None:
        """Distance to the closest segment, widening the search until found.

        The search widens until it finds something or has covered the whole
        index. Capping it early would return nothing for the most remote
        addresses - and for a "how far from the motorway" filter those are
        exactly the ones that should rank highest, not drop out.
        """
        if self.bounds is None:
            return None
        cy, cx = int(lat // self.CELL_DEG), int(lon // self.CELL_DEG)
        if max_rings is None:
            ymin, ymax, xmin, xmax = self.bounds
            # Enough rings for the square around the query cell to swallow the
            # whole occupied grid, however far away the query point is.
            max_rings = (
                max(abs(cy - ymin), abs(cy - ymax), abs(cx - xmin), abs(cx - xmax))
                + 2
            )
        best: float | None = None
        for ring in range(max_rings):
            candidates: set[int] = set()
            for y in range(cy - ring, cy + ring + 1):
                for x in range(cx - ring, cx + ring + 1):
                    candidates.update(self.cells.get((y, x), ()))
            for i in candidates:
                d = point_segment_distance_m(lat, lon, *self.segments[i])
                if best is None or d < best:
                    best = d
            # One extra ring beyond the first hit, because a segment in a
            # neighbouring cell can still be closer than one in this cell.
            if best is not None and best < ring * self.CELL_DEG * M_PER_DEG_LAT:
                break
        return best


def _load_segments(layer: str) -> list[tuple[float, float, float, float]]:
    path = GEO_DIR / f"{layer}.geojson"
    if not path.exists():
        return []
    data = json.loads(path.read_text(encoding="utf-8"))
    segments = []
    for feature in data["features"]:
        geom = feature["geometry"]
        lines = (
            [geom["coordinates"]]
            if geom["type"] == "LineString"
            else geom["coordinates"]
        )
        for line in lines:
            for (lon1, lat1), (lon2, lat2) in zip(line, line[1:]):
                segments.append((lat1, lon1, lat2, lon2))
    return segments


def nearest_station(
    lat: float, lon: float, stations: list[tuple[str, float, float]]
) -> tuple[str | None, int | None]:
    """Closest station by great-circle distance."""
    best_name, best_dist = None, None
    for name, slat, slon in stations:
        d = haversine(lat, lon, slat, slon)
        if best_dist is None or d < best_dist:
            best_name, best_dist = name, d
    return (best_name, round(best_dist) if best_dist is not None else None)


SYSTEMS = ("s_train", "metro", "letbane", "regional")


def load_stations(path: Path = STATIONS_PATH) -> dict[str, list[tuple[str, float, float]]]:
    """Stations grouped by system, from the file `fdb geo` writes.

    Every system gets a key whether or not it has stations, so callers can
    index without guarding - a missing file just means every distance comes
    back None, which is what `fdb distances` before `fdb geo` should do.
    """
    grouped: dict[str, list[tuple[str, float, float]]] = {s: [] for s in SYSTEMS}
    if not Path(path).exists():
        return grouped
    for s in json.loads(Path(path).read_text(encoding="utf-8")):
        if s["system"] in grouped:
            grouped[s["system"]].append((s["name"], s["lat"], s["lon"]))
    return grouped


def update_all(
    conn: sqlite3.Connection,
    stations_path: Path = STATIONS_PATH,
    noise_path: Path = GRID_PATH,
    rain_path: Path = RAIN.grid_path,
    sea_path: Path = SEA.grid_path,
    commute_path: Path = COMMUTE_PATH,
    workplaces: list[dict] = WORKPLACES,
) -> int:
    """Fill in the transit-proximity, noise, flood and commute columns for
    every listing."""
    systems = load_stations(stations_path)

    motorways = SegmentIndex(_load_segments("motorway"))

    # Built by `fdb noise` and committed. Absent only if that has never been
    # run here, in which case the column keeps whatever it already held rather
    # than being wiped by a rescrape.
    noise = NoiseGrid.load(noise_path) if Path(noise_path).exists() else None
    # The same for the two water maps, built by `fdb flood`.
    floods = [
        (layer, FloodGrid.load(path) if Path(path).exists() else None)
        for layer, path in ((RAIN, rain_path), (SEA, sea_path))
    ]

    # Built by `fdb commute` and committed. Unlike the grids, no table means no
    # times rather than the old ones: the times belong to an address, and the
    # panel names whatever address config holds now.
    commute = CommuteTable.load(commute_path) if Path(commute_path).exists() else None

    rows = conn.execute(
        "SELECT case_id, lat, lon FROM listings WHERE lat IS NOT NULL"
    ).fetchall()

    updates = []
    for row in rows:
        lat, lon = row["lat"], row["lon"]
        values = {}
        for system in SYSTEMS:
            name, dist = nearest_station(lat, lon, systems[system])
            values[system] = (dist, name)
        motorway = motorways.nearest_m(lat, lon) if motorways.segments else None
        trips = [
            commute.journey(lat, lon, w) if commute else None for w in workplaces
        ]
        updates.append(
            (
                values["s_train"][0],
                values["s_train"][1],
                values["metro"][0],
                values["metro"][1],
                values["letbane"][0],
                values["letbane"][1],
                values["regional"][0],
                values["regional"][1],
                round(motorway) if motorway is not None else None,
                noise.db_at(lat, lon) if noise else None,
                *(
                    layer.amount(grid.severity_near(lat, lon)) if grid else None
                    for layer, grid in floods
                ),
                *(
                    None if j is None
                    else math.ceil((j["arrive"] - j["leave"]) / 60)
                    for j in trips
                ),
                *(
                    None if j is None
                    else json.dumps(j, ensure_ascii=False, separators=(",", ":"))
                    for j in trips
                ),
                row["case_id"],
            )
        )

    conn.executemany(
        """UPDATE listings SET
             dist_s_train_m = ?, nearest_s_train = ?,
             dist_metro_m = ?,   nearest_metro = ?,
             dist_letbane_m = ?, nearest_letbane = ?,
             dist_regional_m = ?, nearest_regional = ?,
             dist_motorway_m = ?,
             noise_db = COALESCE(?, noise_db),
             rain_mm = COALESCE(?, rain_mm),
             sea_m = COALESCE(?, sea_m),
             {commute}
           WHERE case_id = ?""".format(
            commute=", ".join(
                [f"{w['column']} = ?" for w in workplaces]
                + [f"{w['journey']} = ?" for w in workplaces]
            )
        ),
        updates,
    )
    conn.commit()
    return len(updates)
