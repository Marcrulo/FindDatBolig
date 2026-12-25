"""Public transport journeys from every stop to each workplace.

Two destinations do not need a journey planner. One backwards scan of a
morning's timetable per workplace answers the question for every stop at once:
the latest you can leave that stop and still be at work by ARRIVE_BY, and how.
That is a reverse Connection Scan - every timetabled hop between two
consecutive stops of a trip, walked through from the latest departure to the
earliest.

What is committed is that per-stop answer: for each stop, the vehicle to board
there, where to get off it, and which stop to change at next. Following those
from any stop spells out the whole journey. The daily build adds the walk from
each home to the best stop nearby, which is cheap enough to redo for every
listing on every run - so the 56 MB feed never has to be downloaded in CI, the
same bargain the transit layers make.

Walking is straight-line distance with a detour factor, at the 80 m a minute
the rest of the app uses. It is an estimate of door-to-door time, not a
route: the planner on Rejseplanen will differ by a few minutes either way.
"""

from __future__ import annotations

import datetime as dt
import json
import math
import re
import zipfile
from collections import defaultdict
from pathlib import Path
from typing import NamedTuple

from . import gtfs
from .simplify import simplify
from .config import ARRIVE_BY, ARRIVE_WINDOW_MIN, COMMUTE_PATH, OSM_BBOX, WORKPLACES

WALK_M_PER_MIN = 80.0
# Streets do not run as the crow flies. 1.3 is the usual figure for a city grid.
DETOUR = 1.3
# Changing between two vehicles, on top of any walk between their stops.
TRANSFER_S = 120
# How far apart two stops can be and still count as one change.
FOOTPATH_M = 400
# How far you would walk to a stop at either end of the journey: as the crow
# flies at the work end, along the streets (DETOUR) at home, where beyond it
# a station is cycled to instead.
ACCESS_M = 1500
# A rail station or S or E bus further off than this along the streets is
# cycled to rather than walked to - up to BIKE_M. The same goes for work.
WALK_M = 1000
BIKE_M = 5000
# 15 km/h, the usual figure for a commute by bike.
BIKE_M_PER_MIN = 250.0
# Locking the bike up and getting to the platform.
BIKE_PARK_S = 60
# What counts as a station worth cycling to: rail, and the S and E buses
# (400S, 40E), which stop rarely and run far.
RAIL_MODES = {"s_train", "metro", "letbane", "train"}
EXPRESS_BUS = re.compile(r"\d+[SE]")
# Close enough to cycle the whole way rather than cycle to a station and
# change. Nearer than WALK_M, the whole way is walked instead.
BIKE_ONLY_M = 6000
# What a change costs when choosing between journeys - from one vehicle to
# another, or from the bike onto one. A journey with a change is only taken
# if it is this much quicker than one without: when one vehicle runs late
# the connection is gone, and the minutes won with it. Taken from the rank
# only: the times shown are the real ones.
CHANGE_PENALTY_S = 600
# Nothing departing earlier than this before ARRIVE_BY is looked at. A commute
# longer than that has no answer, which is different from a long one.
WINDOW_S = 3 * 3600
# More changes than this is a loop in the table, not a journey anyone takes.
MAX_RIDES = 6
# How far apart the arrival deadlines across the window are. The quickest
# journey found is never more than this slower than the quickest there is.
DEADLINE_STEP_S = 120

# Cells are a fixed size in degrees, so in metres they are narrower east-west
# than north-south; `within` widens its search to allow for it and filters on
# the real distance afterwards.
CELL_DEG = 0.02
M_PER_DEG_LAT = 111_320.0

# What a vehicle is, from its GTFS route type. The feed carries no route
# colours, so lines named in gtfs.COLOURS get their own and the rest get the
# colour of their kind, the same choice the transit layers make.
MODES = {"109": "s_train", "1": "metro", "0": "letbane", "2": "train", "4": "ferry"}
MODE_COLOURS = {
    "s_train": "#e22226", "metro": "#009cd3", "letbane": "#00a0af",
    "train": "#7a1128", "ferry": "#3d6fb6", "bus": gtfs.BUS_COLOUR,
}


def walk_s(metres: float) -> float:
    """Seconds to walk a straight-line distance, with the detour put back."""
    return metres * DETOUR / WALK_M_PER_MIN * 60


def bike_s(metres: float) -> float:
    """Seconds to cycle a straight-line distance and lock up at the end."""
    return metres * DETOUR / BIKE_M_PER_MIN * 60 + BIKE_PARK_S


def distance_m(lat: float, lon: float, lat2: float, lon2: float) -> float:
    """Straight-line metres in a local flat projection - plenty at a few km."""
    mx = M_PER_DEG_LAT * math.cos(math.radians(lat))
    return math.hypot((lon2 - lon) * mx, (lat2 - lat) * M_PER_DEG_LAT)


def clock_s(text: str) -> int:
    """GTFS times run past 24:00 for trips that cross midnight."""
    h, m, *s = (int(x) for x in text.split(":"))
    return h * 3600 + m * 60 + (s[0] if s else 0)


class PointIndex:
    """Points bucketed by a coarse grid, for "everything within r metres"."""

    def __init__(self, points: dict):
        self.points = points
        self.cells: dict[tuple[int, int], list] = defaultdict(list)
        for key, (lat, lon) in points.items():
            self.cells[(int(lat // CELL_DEG), int(lon // CELL_DEG))].append(key)

    def within(self, lat: float, lon: float, radius_m: float):
        """(key, metres) for every point inside the radius."""
        rings = int(radius_m // (CELL_DEG * M_PER_DEG_LAT * 0.55)) + 1
        cy, cx = int(lat // CELL_DEG), int(lon // CELL_DEG)
        for y in range(cy - rings, cy + rings + 1):
            for x in range(cx - rings, cx + rings + 1):
                for key in self.cells.get((y, x), ()):
                    d = distance_m(lat, lon, *self.points[key])
                    if d <= radius_m:
                        yield key, d


# --- reading the feed ---


class Feed(NamedTuple):
    """One morning of the timetable, cut down to the area."""
    stops: dict[str, tuple[float, float]]
    names: dict[str, str]
    connections: list[tuple]
    trip_route: dict[str, str]
    routes: dict[str, tuple[str, str]]   # route_id -> (line, mode)
    # Every stop a trip calls at in the area, in order, and the route shape
    # it runs along: what a ride on it is drawn with on the map.
    trip_stops: dict[str, list[str]]
    trip_shape: dict[str, str]


def _in_bbox(lat: float, lon: float) -> bool:
    south, west, north, east = OSM_BBOX
    return south <= lat <= north and west <= lon <= east


def services_on(zf: zipfile.ZipFile, day: dt.date) -> set[str]:
    """The service ids that run on one date.

    Rejseplanen's calendar.txt has every weekday flag at 0 and lists each
    running day in calendar_dates.txt instead, but a feed that uses the
    weekday flags is read correctly too.
    """
    stamp = day.strftime("%Y%m%d")
    weekday = day.strftime("%A").lower()
    running = set()
    for row in gtfs._rows(zf, "calendar.txt"):
        if row["start_date"] <= stamp <= row["end_date"] and row[weekday] == "1":
            running.add(row["service_id"])
    for row in gtfs._rows(zf, "calendar_dates.txt"):
        if row["date"] != stamp:
            continue
        if row["exception_type"] == "1":
            running.add(row["service_id"])
        elif row["exception_type"] == "2":
            running.discard(row["service_id"])
    return running


def feed_dates(zf: zipfile.ZipFile) -> tuple[dt.date, dt.date]:
    """The first and last day the feed has any service on."""
    days = [r["date"] for r in gtfs._rows(zf, "calendar_dates.txt")]
    for r in gtfs._rows(zf, "calendar.txt"):
        days += [r["start_date"], r["end_date"]]
    parse = lambda s: dt.datetime.strptime(s, "%Y%m%d").date()  # noqa: E731
    return parse(min(days)), parse(max(days))


def typical_weekday(first: dt.date, last: dt.date, today: dt.date) -> dt.date:
    """The next Tuesday the feed covers.

    A Tuesday because Monday mornings carry the odd holiday and Friday
    afternoons a thinner timetable; nothing about 08:30 differs midweek.
    """
    day = max(first, today)
    while day.weekday() != 1:
        day += dt.timedelta(days=1)
    if day > last:
        raise ValueError(f"the feed ends on {last}, before any Tuesday after {today}")
    return day


def stop_name(raw: str) -> str:
    """"Nørreport St. (Metro)" and "Nørreport St. (Nørre Voldgade)" are both
    Nørreport St. to anyone reading a journey, the way gtfs.py names stations."""
    return raw.split("(")[0].strip() or raw


def load(zf: zipfile.ZipFile, day: dt.date, arrive_by_s: int) -> Feed:
    """Stops in the area, and every connection departing in the window.

    A connection is one hop of one trip: (departure, arrival, from stop,
    to stop, trip, can board, can alight).
    """
    stops, names = {}, {}
    for row in gtfs._rows(zf, "stops.txt"):
        lat, lon = float(row["stop_lat"]), float(row["stop_lon"])
        if _in_bbox(lat, lon) and row.get("location_type", "0") in ("", "0"):
            stops[row["stop_id"]] = (lat, lon)
            names[row["stop_id"]] = stop_name(row["stop_name"])

    routes = {
        row["route_id"]: (
            row.get("route_short_name") or row.get("route_long_name") or "",
            MODES.get(row.get("route_type", "3"), "bus"),
        )
        for row in gtfs._rows(zf, "routes.txt")
    }

    running = services_on(zf, day)
    trip_route, trip_shape = {}, {}
    for row in gtfs._rows(zf, "trips.txt"):
        if row["service_id"] in running:
            trip_route[row["trip_id"]] = row["route_id"]
            trip_shape[row["trip_id"]] = row.get("shape_id") or ""

    by_trip: dict[str, list] = defaultdict(list)
    for row in gtfs._rows(zf, "stop_times.txt"):
        if row["trip_id"] in trip_route and row["stop_id"] in stops:
            by_trip[row["trip_id"]].append((
                int(row["stop_sequence"]),
                clock_s(row["arrival_time"]),
                clock_s(row["departure_time"]),
                row["stop_id"],
                row.get("pickup_type", "0") != "1",
                row.get("drop_off_type", "0") != "1",
            ))

    earliest = arrive_by_s - WINDOW_S
    connections = []
    trip_stops = {}
    for trip, calls in by_trip.items():
        calls.sort()
        trip_stops[trip] = [call[3] for call in calls]
        for (_, _, dep, u, board, _), (_, arr, _, v, _, alight) in zip(calls, calls[1:]):
            if earliest <= dep and arr <= arrive_by_s:
                connections.append((dep, arr, u, v, trip, board, alight))
    return Feed(stops, names, connections, trip_route, routes, trip_stops, trip_shape)


# --- the scan ---


class Hop(NamedTuple):
    """How to leave one stop for work: board `trip` at `dep`, get off at
    `exit` at `arr`, then walk to `next` and carry on from there - or, if
    `next` is None, walk to the door, which is reached at `door`."""
    dep: int
    trip: str
    exit: str
    arr: int
    next: str | None
    door: float


def footpaths(stops: dict[str, tuple[float, float]]) -> dict[str, list]:
    """For every stop, the stops a change can be made to, with the seconds it
    takes - itself included, at no walk."""
    index = PointIndex(stops)
    paths = {}
    for stop, (lat, lon) in stops.items():
        paths[stop] = [(other, walk_s(d)) for other, d in index.within(lat, lon, FOOTPATH_M)]
    return paths


def latest_departures(
    stops: dict[str, tuple[float, float]],
    connections: list[tuple],
    paths: dict[str, list],
    target: tuple[float, float],
    arrive_by_s: int,
    onward: dict[str, Hop] | None = None,
) -> dict[str, Hop]:
    """For every stop that can make it, the latest departure from it that
    still reaches `target` by `arrive_by_s`, and the hop it starts with.

    Changes are made only onto `onward`: the hops of a scan allowing one
    ride fewer. With none, every journey found is a single ride. Counting
    rides this way is what lets a direct journey be kept next to a quicker
    one with a change, rather than lost to it.

    A vehicle can often be left at more than one stop and still get you there
    in time: the 40E from Herlev passes Lautrupbjerg on its way to Borupvang,
    and the next 40E back calls at Lautrupbjerg again before 08:30. Both
    work, so the deadline alone cannot choose between them; arriving at the
    door earlier does. So each stop keeps every way of finishing from it -
    `finishes[s]`, as (latest arrival at s, arrival at the door, stop to
    change at or None to walk) - and a trip is left wherever the door is
    reached first.

    Each stop's departure is set once, by the first connection to reach it -
    the scan runs from the latest departure down - so the journey a hop
    points to never changes after it has been pointed to.
    """
    finishes: dict[str, list[tuple[float, float | None, str | None]]] = defaultdict(list)
    to_door: dict[str, float] = {}
    for stop, d in PointIndex(stops).within(*target, ACCESS_M):
        to_door[stop] = walk_s(d)
        # The door time of a walk depends on when you got off, so it is
        # worked out on arrival: None here.
        finishes[stop].append((arrive_by_s - to_door[stop], None, None))
    # Anything arriving near an onward hop's stop in time to walk over and
    # change can take it.
    for u, hop in (onward or {}).items():
        for other, walk in paths.get(u, ()):
            finishes[other].append((hop.dep - walk - TRANSFER_S, hop.door, u))

    def best_finish(v: str, arr: int) -> tuple[float, str | None] | None:
        """The earliest door arrival from getting off at v at `arr`, and
        how. On a tie the walk wins: it is one change fewer."""
        best = None
        for latest, door, after in finishes.get(v, ()):
            if arr > latest:
                continue
            door = arr + to_door[v] if after is None else door
            if best is None or door < best[0]:
                best = (door, after)
        return best

    hops: dict[str, Hop] = {}
    # Where each useful trip is best got off, and the door time that gives.
    exits: dict[str, tuple[str, int, str | None, float]] = {}
    # Latest departure first; among equal departures the later arrival first,
    # so the next hop of a trip that dwells for no time is always seen before
    # the hop that leads into it. Each trip is therefore walked back from its
    # end, and an exit found further back only serves the stops before it.
    for dep, arr, u, v, trip, board, alight in sorted(
        connections, key=lambda c: (c[0], c[1]), reverse=True
    ):
        finish = best_finish(v, arr) if alight else None
        if finish is not None and (trip not in exits or finish[0] < exits[trip][3]):
            exits[trip] = (v, arr, finish[1], finish[0])
        if trip not in exits or not board or u in hops:
            continue
        exit_stop, exit_arr, after, door = exits[trip]
        hops[u] = Hop(dep, trip, exit_stop, exit_arr, after, door)
    return hops


class Journey(NamedTuple):
    """The quickest way from one stop to work: the rides, each as the stop
    it is boarded at and the hop taken from there, and when the door is
    reached."""
    door: float
    rides: list[tuple[str, Hop]]


def fastest(
    stops: dict[str, tuple[float, float]],
    connections: list[tuple],
    paths: dict[str, list],
    target: tuple[float, float],
    arrive_by_s: int,
) -> dict[str, Journey]:
    """For every stop, the best journey from it that reaches `target` in
    the window before `arrive_by_s`: the quickest, counting each change as
    CHANGE_PENALTY_S slower - fewest rides first between equals.

    One latest-departure scan answers "how late can I leave and still be
    there by D"; leaving as late as possible is not the same as getting there
    fastest, since the latest bus can be a slow one, or one that waits an
    hour for a connection. So the scan is run for deadlines across the
    window, and each stop keeps the quickest of the journeys they give it.
    Whatever the quickest journey is, the scan for the first deadline after
    it arrives finds one at most DEADLINE_STEP_S slower.

    Each deadline is scanned once per number of rides allowed, one to
    MAX_RIDES, each round changing onto the one before: the hop a ride
    changes onto comes from the round below it.
    """
    best: dict[str, tuple[tuple, Journey]] = {}
    start = arrive_by_s - ARRIVE_WINDOW_MIN * 60
    for deadline in range(arrive_by_s, start - 1, -DEADLINE_STEP_S):
        rounds: list[dict[str, Hop]] = []
        for _ in range(MAX_RIDES):
            hops = latest_departures(stops, connections, paths, target, deadline,
                                     rounds[-1] if rounds else None)
            if rounds and hops == rounds[-1]:
                break   # one more ride finds nothing new
            rounds.append(hops)
            for stop, hop in hops.items():
                rides, level = [(stop, hop)], len(rounds) - 2
                while rides[-1][1].next is not None:
                    after = rides[-1][1].next
                    rides.append((after, rounds[level][after]))
                    level -= 1
                if hop.door < start:
                    continue
                rank = (hop.door - hop.dep + CHANGE_PENALTY_S * (len(rides) - 1), len(rides))
                if stop not in best or rank < best[stop][0]:
                    best[stop] = (rank, Journey(hop.door, rides))
    return {stop: journey for stop, (_, journey) in best.items()}


def run(day: dt.date | None = None, refresh: bool = False) -> dict:
    """Write the per-stop journey table for every workplace."""
    arrive_by_s = clock_s(ARRIVE_BY)
    with zipfile.ZipFile(gtfs.download(force=refresh)) as zf:
        if day is None:
            day = typical_weekday(*feed_dates(zf), dt.date.today())
        feed = load(zf, day, arrive_by_s)

    paths = footpaths(feed.stops)
    tables = [
        fastest(feed.stops, feed.connections, paths, (w["lat"], w["lon"]), arrive_by_s)
        for w in WORKPLACES
    ]

    ridden = {feed.trip_shape[hop.trip] for t in tables
              for j in t.values() for _, hop in j.rides}
    with zipfile.ZipFile(gtfs.download()) as zf:
        shapes = load_shapes(zf, ridden)

    rows = table_rows(feed, tables, shapes)
    write(COMMUTE_PATH, day, *rows)
    return {
        "date": day.isoformat(),
        "connections": len(feed.connections),
        "shapes": len(rows[2]),
        "stops": len(rows[3]),
        "reached": [len(t) for t in tables],
    }


def load_shapes(zf: zipfile.ZipFile, wanted: set[str]) -> dict[str, list]:
    """The route shapes of the trips some journey rides, as (lat, lon) lists.

    shapes.txt is over 100 MB, so it is streamed once, keeping only these.
    """
    points: dict[str, list] = defaultdict(list)
    for row in gtfs._rows(zf, "shapes.txt"):
        if row["shape_id"] in wanted:
            points[row["shape_id"]].append((
                int(row["shape_pt_sequence"]),
                float(row["shape_pt_lat"]),
                float(row["shape_pt_lon"]),
            ))
    return {sid: [(lat, lon) for _, lat, lon in sorted(pts)] for sid, pts in points.items()}


# A stop further than this from every point of its trip's shape means the
# shape is not of this trip, and the ride is drawn stop to stop instead.
SHAPE_MISS_M = 300


def cut_shape(shape: list, calls: list) -> tuple[list, list] | None:
    """The part of a shape a trip runs along, simplified, and where on it
    each of the trip's stops is - or None if the stops do not lie on it.

    The feed does not say how far along its shape each stop is, so each is
    matched to the nearest point after the previous stop's. "After" matters:
    a route out and back along one road passes every stop twice, and the
    nearest point overall is as likely to be on the way back. The search
    gives up on a stop once it is a kilometre past a close match.
    """
    if len(shape) < 2:
        return None
    lat0 = shape[0][0]
    mx = M_PER_DEG_LAT * math.cos(math.radians(lat0))
    xy = [(lon * mx, lat * M_PER_DEG_LAT) for lat, lon in shape]

    cuts, start = [], 0
    for lat, lon in calls:
        px, py = lon * mx, lat * M_PER_DEG_LAT
        best, at = math.inf, start
        for i in range(start, len(xy)):
            d = math.hypot(xy[i][0] - px, xy[i][1] - py)
            if d < best:
                best, at = d, i
            elif best < SHAPE_MISS_M and d > best + 1000:
                break
        if best > SHAPE_MISS_M:
            return None
        cuts.append(at)
        start = at

    # Simplified a stretch at a time, so every stop keeps its own vertex.
    points, kept = [shape[cuts[0]]], [0]
    for a, b in zip(cuts, cuts[1:]):
        if b > a:
            points.extend(simplify(shape[a:b + 1], gtfs.TOLERANCE)[1:])
        kept.append(len(points) - 1)
    return [_point(p) for p in points], kept


def table_rows(
    feed: Feed, tables: list[dict[str, Journey]], shapes: dict[str, list] | None = None,
) -> tuple[list, list, list, list]:
    """The lines ridden, the trips ridden on, their shapes and the stops
    used, in the compact form committed.

    Only what some journey rides is kept: the rest can never appear in one.
    Trips that run the same stops along the same shape - every 40E of the
    morning, say - share one pattern: [shape or -1, the stops it calls at,
    where on the shape each one is]. A stop's journey is [door, rides], and
    a ride [departure, line, boarding stop, exit stop, arrival, pattern].
    Lines, stops, shapes and patterns are positions in their lists, so the
    file is numbers rather than repeated names and coordinates.
    """
    shapes = shapes or {}
    ridden = sorted({hop.trip for table in tables
                     for j in table.values() for _, hop in j.rides})
    used = {stop for trip in ridden for stop in feed.trip_stops[trip]}
    order = sorted(used)
    position = {stop: i for i, stop in enumerate(order)}

    patterns: list = []
    shape_rows: list = []
    pattern_index: dict[tuple, int] = {}
    trip_pattern: dict[str, int] = {}
    for trip in ridden:
        calls = feed.trip_stops[trip]
        key = (feed.trip_shape.get(trip, ""), tuple(calls))
        if key not in pattern_index:
            cut = None
            if key[0] in shapes:
                cut = cut_shape(shapes[key[0]], [feed.stops[c] for c in calls])
            if cut is None:
                patterns.append([-1, [position[c] for c in calls], []])
            else:
                shape_rows.append(cut[0])
                patterns.append([len(shape_rows) - 1, [position[c] for c in calls], cut[1]])
            pattern_index[key] = len(patterns) - 1
        trip_pattern[trip] = pattern_index[key]

    lines: list = []
    line_index: dict[str, int] = {}

    def line_of(trip: str) -> int:
        route = feed.trip_route[trip]
        if route not in line_index:
            name, mode = feed.routes.get(route, ("", "bus"))
            colour = gtfs.COLOURS.get(name, MODE_COLOURS[mode])
            line_index[route] = len(lines)
            lines.append([name, mode, colour])
        return line_index[route]

    stops = []
    for stop in order:
        lat, lon = feed.stops[stop]
        journeys = []
        for table in tables:
            j = table.get(stop)
            journeys.append(None if j is None else [round(j.door), [
                [hop.dep, line_of(hop.trip), position[board], position[hop.exit],
                 hop.arr, trip_pattern[hop.trip]]
                for board, hop in j.rides
            ]])
        stops.append([round(lat, 6), round(lon, 6), feed.names[stop], *journeys])
    return lines, patterns, shape_rows, stops


def write(
    path: Path, day: dt.date, lines: list, patterns: list, shapes: list, stops: list,
) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "arrive_by": ARRIVE_BY,
        "window_min": ARRIVE_WINDOW_MIN,
        "date": day.isoformat(),
        # Recorded so a table built for one address is never read as another's.
        "workplaces": [
            {"name": w["name"], "lat": w["lat"], "lon": w["lon"]} for w in WORKPLACES
        ],
        "lines": lines,
        "patterns": patterns,
        "shapes": shapes,
        "stops": stops,
    }
    path.write_text(
        json.dumps(payload, ensure_ascii=False, separators=(",", ":")),
        encoding="utf-8",
    )


# --- from a stop table to a home ---


class CommuteTable:
    """The committed table, ready to answer for one home at a time."""

    def __init__(self, payload: dict):
        self.arrive_by_s = clock_s(payload["arrive_by"])
        self.workplaces = payload["workplaces"]
        self.lines = payload["lines"]
        self.patterns = payload["patterns"]
        self.shapes = payload["shapes"]
        self.stops = payload["stops"]
        # Only the stops a journey can start at go in the index.
        self.index = PointIndex({
            i: (s[0], s[1]) for i, s in enumerate(self.stops)
            if any(h is not None for h in s[3:])
        })

    @classmethod
    def load(cls, path: Path) -> "CommuteTable":
        return cls(json.loads(Path(path).read_text(encoding="utf-8")))

    def slot(self, workplace: dict) -> int | None:
        """Which column of the table belongs to this workplace, if any.

        Matched on position, not name: moving a workplace without rebuilding
        the table must give no answer rather than the old address's.
        """
        for i, w in enumerate(self.workplaces):
            if distance_m(w["lat"], w["lon"], workplace["lat"], workplace["lon"]) < 25:
                return i
        return None

    def journey(self, lat: float, lon: float, workplace: dict) -> dict | None:
        """The quickest journey from a home that arrives in the window, or
        None if there is none - fewest rides first between equals, and
        walking the whole way counting as none.

        A rail station or an S or E bus stop within WALK_M along the streets
        is walked to, and further off, up to BIKE_M, cycled to. Any other
        stop is walked to, up to ACCESS_M along the streets: it has nowhere
        to leave a bike. Each change, the bike onto a vehicle among
        them, counts CHANGE_PENALTY_S slower in the choice, so a journey with
        one more change wins only when it saves real time. Within WALK_M
        of work walking the whole way is a journey too, and further out,
        within BIKE_ONLY_M, cycling the whole way.

        Times are seconds after midnight. Legs are ["walk", seconds, path],
        ["bike", seconds, path] (to a stop, or all the way) or
        ["ride", line, mode, colour, from, to, departure, arrival, stops,
        route]. A walk's path is its two ends as [lat, lon]; a ride's stops
        are every stop it calls at, as [lat, lon, name], and its route the
        [lat, lon] points of the road or track between the first and the
        last - or None where the feed's shape for it could not be used, and
        the map joins the stops instead. Any gap between one leg's end and
        the next one's start is waiting.
        """
        slot = self.slot(workplace)
        if slot is None:
            return None
        w = (workplace["lat"], workplace["lon"])

        best_rank, best_stop, by_bike = (math.inf, 0), None, False
        direct = distance_m(lat, lon, *w)
        if direct * DETOUR <= WALK_M:
            best_rank = (walk_s(direct), 0)
        elif direct <= BIKE_ONLY_M:
            best_rank, by_bike = (bike_s(direct), 0), True
        for stop, d in self.index.within(lat, lon, BIKE_M):
            j = self.stops[stop][3 + slot]
            if j is None:
                continue
            door, rides = j
            first_line, first_mode = self.lines[rides[0][1]][:2]
            cyclable = first_mode in RAIL_MODES or (
                first_mode == "bus" and EXPRESS_BUS.fullmatch(first_line))
            streets = d * DETOUR
            if cyclable and streets > WALK_M:
                bike, access = True, bike_s(d)
            elif streets <= ACCESS_M:
                bike, access = False, walk_s(d)
            else:
                continue
            changes = len(rides) - 1 + bike
            rank = (door - rides[0][0] + access + CHANGE_PENALTY_S * changes, len(rides))
            if rank < best_rank:
                best_rank, best_stop, by_bike = rank, stop, bike

        if best_rank[0] == math.inf:
            return None
        if best_stop is None:
            leg = (_bike if by_bike else _walk)((lat, lon), w)
            return {"leave": self.arrive_by_s - leg[1], "arrive": self.arrive_by_s,
                    "legs": [leg]}

        legs = []
        here = (lat, lon)
        for dep, line, board, exit_stop, arr, pattern in self.stops[best_stop][3 + slot][1]:
            s = self.stops[board]
            legs.append((_bike if by_bike and not legs else _walk)(here, (s[0], s[1])))
            name, mode, colour = self.lines[line]
            e = self.stops[exit_stop]
            legs.append(["ride", name, mode, colour, s[2], e[2], dep, arr,
                         *self._ride_path(pattern, board, exit_stop)])
            here = (e[0], e[1])
        legs.append(_walk(here, w))

        # A walk of no distance is a change on the spot, not a leg.
        legs = stay_on([leg for leg in legs if not (leg[0] == "walk" and leg[1] < 30)])
        first_dep = next(leg[6] for leg in legs if leg[0] == "ride")
        lead_walk = legs[0][1] if legs[0][0] in ("walk", "bike") else 0
        tail_walk = legs[-1][1] if legs[-1][0] == "walk" else 0
        return {"leave": first_dep - lead_walk, "arrive": arr + tail_walk, "legs": legs}

    def _ride_path(self, pattern: int, board: int, exit: int) -> tuple[list, list | None]:
        """The stops a ride calls at, from where it is boarded to where it is
        left, and the stretch of route between them. A trip that calls at a
        stop twice - a loop - is cut at the first boarding and the first
        exit after it."""
        shape, calls, cuts = self.patterns[pattern]
        named = lambda i: [*_point(self.stops[i]), self.stops[i][2]]  # noqa: E731
        try:
            start = calls.index(board)
            end = calls.index(exit, start + 1)
        except ValueError:
            # Boarded on the trip's second pass of a loop: draw it straight.
            return [named(board), named(exit)], None
        stops = [named(i) for i in calls[start:end + 1]]
        if shape < 0:
            return stops, None
        return stops, self.shapes[shape][cuts[start]:cuts[end] + 1]

    def minutes(self, lat: float, lon: float, workplace: dict) -> int | None:
        """Door-to-door minutes, leaving home to arriving at work."""
        j = self.journey(lat, lon, workplace)
        return None if j is None else math.ceil((j["arrive"] - j["leave"]) / 60)


def stay_on(legs: list) -> list:
    """Two rides of one line in a row, the second leaving the stop the first
    arrived at, as the single ride they are.

    The feed often ends a trip at a stop and starts the next one of the same
    line there a few minutes later - the same bus running on, which nobody
    gets off. Ridden as one, the minutes between are spent sitting on it.
    """
    out: list = []
    for leg in legs:
        prev = out[-1] if out else None
        if (leg[0] == "ride" and prev is not None and prev[0] == "ride"
                and prev[1] == leg[1] and prev[5] == leg[4]):
            route = prev[9] + leg[9][1:] if prev[9] and leg[9] else None
            out[-1] = [*prev[:5], leg[5], prev[6], leg[7], prev[8] + leg[8][1:], route]
        else:
            out.append(leg)
    return out


def _point(p) -> list[float]:
    # Five places is a metre: as fine as a line on a map is ever drawn.
    return [round(p[0], 5), round(p[1], 5)]


def _bike(a, b) -> list:
    return ["bike", round(bike_s(distance_m(*a[:2], *b[:2]))), [_point(a), _point(b)]]


def _walk(a, b) -> list:
    return ["walk", round(walk_s(distance_m(*a[:2], *b[:2]))), [_point(a), _point(b)]]
