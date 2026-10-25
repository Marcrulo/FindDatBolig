"""Assemble the static site.

There is no server: every question the front end used to ask over HTTP is
answered here once, at build time, and written to a file. The whole site is
about 1.2 MB gzipped, which is what makes filtering 7,000 homes in the
browser the simpler design rather than the clever one.
"""

from __future__ import annotations

import json
import shutil
import sqlite3
from datetime import UTC, datetime
from pathlib import Path

from . import clip, flood, noise
from .config import (
    COMMUTE_PATH, GEO_DIR, STATIONS_PATH, VIEW_BBOX, WORKPLACES,
)

STATIC_DIR = Path(__file__).parent / "static"

# Nothing outside the map's field of view is written, from any file, so the
# counts, the markers and the lines all describe the same area.
IN_VIEW = "lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?"
IN_VIEW_VALUES = [VIEW_BBOX[0], VIEW_BBOX[2], VIEW_BBOX[1], VIEW_BBOX[3]]

# A listing with no picture is one Boligsiden has taken down - sold or
# withdrawn - and lingering in the database only because ingest upserts. So is
# one the latest scrape did not return at all: a sold home is usually just
# gone from the results, and its old row keeps the picture it had. Both are
# left out of every file, so the totals and the markers agree on what is for
# sale.
#
# "Latest" is per municipality, because `fdb ingest koebenhavn` scrapes one
# and must not hide the other thirty-one. It also means a municipality whose
# scrape came back empty keeps its homes rather than losing them all.
SHOWN = (
    f"{IN_VIEW} AND image_url IS NOT NULL AND image_url <> '' "
    # Uncorrelated, so SQLite works out the latest scrape of each
    # municipality once rather than once per home. COALESCE because IN
    # compares with =, and NULL = NULL is not true.
    "AND (COALESCE(municipality_slug, ''), last_seen_at) IN ("
    "SELECT COALESCE(municipality_slug, ''), MAX(last_seen_at) "
    "FROM listings GROUP BY 1)"
)

# Property types rarer than this are noise in a filter list.
MIN_TYPE_COUNT = 10

# A scrape smaller than this fraction of the last one is a failure, not a
# market crash.
MIN_FRACTION_OF_PREVIOUS = 0.5

# What the front end draws. The motorway, ring-road and bus layers are still
# built and committed - dist_motorway_m is measured off the motorway file, and
# every listing still shows that figure - but nothing draws them any more, so
# they are not shipped. The buses a home is served by now show as part of its
# commute instead.
LAYERS = ["s_train", "metro", "letbane", "regional", "housing_areas"]

# Drawn as a circle round one point each, and measured to from every home, so
# these ship as points and unclipped: an estate just outside the view is still
# near the homes at its edge.
POINT_LAYERS = {"housing_areas"}

# Every column the front end reads - the list view, the table and the detail
# panel together. `raw` and `description` are deliberately absent: `raw` is
# 270 MB across the database and nothing reads it, and the panel has never
# printed a description. The description is not unused, though - it is what
# the keyword box searches, and it ships in search.json instead. Putting it
# back here would triple the payload for everyone; see `keywords` below.
LIST_COLUMNS = [
    "case_id", "address", "zip_code", "city", "municipality",
    "municipality_slug", "lat", "lon", "address_type", "price",
    "price_per_area", "price_change_pct", "monthly_expense", "housing_area",
    "lot_area", "basement_area", "rooms", "floors", "year_built",
    "energy_label", "has_balcony", "has_elevator", "has_terrace",
    "has_garage", "has_carport",
    "days_on_market", "image_url", "realtor",
    "case_url", "first_seen_at",
    "net_mortgage",
    "dist_s_train_m", "nearest_s_train", "dist_metro_m", "nearest_metro",
    "dist_letbane_m", "nearest_letbane", "dist_regional_m", "nearest_regional",
    "dist_motorway_m", "noise_db", "rain_mm", "sea_m",
    "commute_1_min", "commute_2_min",
]


class ScrapeTooSmall(RuntimeError):
    """The fresh scrape is too far below the last one to be believable."""


def listings(conn: sqlite3.Connection) -> list[dict]:
    """Every in-view listing, as the front end will hold it.

    In no particular order: the browser sorts on every query anyway, and
    natural order keeps each municipality's listings adjacent, which is
    worth about 15% of the gzipped payload.
    """
    conn.row_factory = sqlite3.Row
    sql = (
        f"SELECT {', '.join(LIST_COLUMNS)} FROM listings "
        f"WHERE lat IS NOT NULL AND {SHOWN}"
    )
    return [dict(r) for r in conn.execute(sql, IN_VIEW_VALUES)]


def keywords(conn: sqlite3.Connection) -> dict[str, str]:
    """The free text of every in-view home, keyed by case_id.

    Its own file, not a column on listings.json: the descriptions gzip to
    about 2.2 MB against that file's 1.4, so carrying them inline would
    roughly triple the download for everyone to serve the few who type in the
    keyword box. The front end fetches this the first time somebody does,
    the same bargain the bus routes make.

    Headline and description are welded into one string because the box asks
    one question - does this home mention X - and two fields would only ever
    be searched together. Lower-cased here so the browser does not redo it
    for 8,000 homes on every keystroke.
    """
    sql = (
        "SELECT case_id, title, description FROM listings "
        f"WHERE lat IS NOT NULL AND {SHOWN}"
    )
    out = {}
    for case_id, title, description in conn.execute(sql, IN_VIEW_VALUES):
        text = " ".join(filter(None, (title, description))).lower()
        out[case_id] = text
    return out


def journeys(conn: sqlite3.Connection) -> dict[str, list]:
    """Every in-view home's commute journeys, keyed by case_id, one per
    workplace in config order and None where there is none.

    Written as a file per home, not inline and not as one file: a journey
    carries every stop it is drawn through, which across 8,000 homes is
    several times listings.json, and only the panel ever reads one - one home
    at a time. So opening a house costs one fetch of a couple of kilobytes.
    """
    cols = ", ".join(w["journey"] for w in WORKPLACES)
    sql = f"SELECT case_id, {cols} FROM listings WHERE lat IS NOT NULL AND {SHOWN}"
    out = {}
    for case_id, *trips in conn.execute(sql, IN_VIEW_VALUES):
        if any(trips):
            out[case_id] = [json.loads(t) if t else None for t in trips]
    return out


def meta(conn: sqlite3.Connection) -> dict:
    """Everything the front end needs to build its filter controls."""
    conn.row_factory = sqlite3.Row
    types = [
        dict(r)
        for r in conn.execute(
            "SELECT address_type AS value, COUNT(*) AS count FROM listings "
            f"WHERE address_type IS NOT NULL AND {SHOWN} GROUP BY 1 "
            "HAVING COUNT(*) >= ? ORDER BY 2 DESC",
            IN_VIEW_VALUES + [MIN_TYPE_COUNT],
        )
    ]
    munis = [
        dict(r)
        for r in conn.execute(
            "SELECT municipality_slug AS value, municipality AS name, "
            "COUNT(*) AS count FROM listings WHERE municipality IS NOT NULL "
            f"AND {SHOWN} GROUP BY 1, 2 ORDER BY 3 DESC",
            IN_VIEW_VALUES,
        )
    ]
    # One chip per step of the scale, so A1, A2010, A2015 and A2020 arrive as
    # a single A - the official scale draws them in one green.
    energy = sorted({
        "A" if r[0].startswith("A") else r[0]
        for r in conn.execute(
            "SELECT DISTINCT energy_label FROM listings "
            f"WHERE energy_label IS NOT NULL AND {SHOWN}",
            IN_VIEW_VALUES,
        )
    })
    bounds = dict(
        conn.execute(
            "SELECT MIN(price) price_min, MAX(price) price_max, "
            "MIN(housing_area) area_min, MAX(housing_area) area_max, "
            "COUNT(*) total, MAX(last_seen_at) updated_at FROM listings "
            f"WHERE {SHOWN}",
            IN_VIEW_VALUES,
        ).fetchone()
    )
    return {
        "types": types,
        "municipalities": munis,
        "energy": energy,
        "bounds": bounds,
        # south, west, north, east - the map opens on exactly this.
        "view_bbox": list(VIEW_BBOX),
        "commute": commute_meta(),
        # Which build this is. A home's journeys are fetched when its panel
        # opens, not when the page loads, so not even a hard reload refetches
        # them: the browser answers from whatever it kept, and a rebuilt site
        # goes on drawing last build's journeys. Asking for them under this
        # stamp makes every build's files new URLs no cache can answer.
        "build": datetime.now(UTC).strftime("%Y%m%dT%H%M%S"),
    }


def commute_meta() -> dict:
    """The red pins, and what the times in the panel were measured under.

    The time, the window and the date come from the table, not from config: they say
    what the times were measured under, and config may since have moved on
    without `fdb commute` being run again. None if it never was.
    """
    table = (
        json.loads(COMMUTE_PATH.read_text(encoding="utf-8"))
        if COMMUTE_PATH.exists()
        else {}
    )
    return {
        "arrive_by": table.get("arrive_by"),
        "window_min": table.get("window_min"),
        "date": table.get("date"),
        "workplaces": [
            {k: w[k] for k in ("column", "name", "address", "lat", "lon")}
            for w in WORKPLACES
        ],
    }


def _ring_centroid(ring: list) -> tuple[float, float, float]:
    """Area-weighted centre of one ring, and its (signed) area, in degrees.

    Flat degrees are fine at the scale of a housing estate: the error is a
    few metres, against a circle 800 m across."""
    a = cx = cy = 0.0
    for (x0, y0), (x1, y1) in zip(ring, ring[1:]):
        cross = x0 * y1 - x1 * y0
        a += cross
        cx += (x0 + x1) * cross
        cy += (y0 + y1) * cross
    if a == 0:
        xs, ys = [p[0] for p in ring], [p[1] for p in ring]
        return sum(xs) / len(xs), sum(ys) / len(ys), 0.0
    return cx / (3 * a), cy / (3 * a), a / 2


def centres(collection: dict) -> dict:
    """Every feature as a point at its centre. A multipolygon is placed at
    the centre of its largest part, not between its parts."""
    out = []
    for f in collection.get("features", []):
        geom = f.get("geometry") or {}
        if geom.get("type") == "Polygon":
            polygons = [geom["coordinates"]]
        elif geom.get("type") == "MultiPolygon":
            polygons = geom["coordinates"]
        else:
            out.append(f)
            continue
        x, y, _ = max(
            (_ring_centroid(p[0]) for p in polygons), key=lambda c: abs(c[2])
        )
        out.append({**f, "geometry": {"type": "Point", "coordinates": [x, y]}})
    return {**collection, "features": out}


def _previous_count(path: Path | None) -> int | None:
    """How many homes the last deployment had, or None if there was none."""
    if path is None or not Path(path).exists():
        return None
    try:
        return len(json.loads(Path(path).read_text(encoding="utf-8")))
    except (ValueError, OSError):
        return None


def _write(path: Path, payload) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")


def run(
    conn: sqlite3.Connection,
    out: Path,
    guard_against: Path | None = None,
) -> dict:
    """Write the whole site to `out`. Returns what it wrote.

    `guard_against` is the previous deployment's listings.json. A scrape that
    comes back under half of it is a failed scrape, not a market crash, so
    nothing is written and the existing deployment keeps serving.
    """
    out = Path(out)
    homes = listings(conn)

    before = _previous_count(guard_against)
    if before is not None and len(homes) < before * MIN_FRACTION_OF_PREVIOUS:
        raise ScrapeTooSmall(
            f"{len(homes)} homes against {before} last time - refusing to "
            f"deploy. The previous site keeps serving."
        )

    out.mkdir(parents=True, exist_ok=True)
    for name in ("index.html", "app.css", "app.js", "favicon.svg"):
        shutil.copyfile(STATIC_DIR / name, out / name)

    _write(out / "data/listings.json", homes)
    _write(out / "data/meta.json", meta(conn))
    # Written from the same WHERE clause as the listings, in the same run, so
    # the two files always describe the same set of homes.
    text = keywords(conn)
    _write(out / "data/search.json", text)
    # A rebuild must not leave the journeys of homes since sold being served.
    shutil.rmtree(out / "data/journeys", ignore_errors=True)
    trips = journeys(conn)
    for case_id, pair in trips.items():
        _write(out / f"data/journeys/{case_id}.json", pair)

    stations = (
        json.loads(STATIONS_PATH.read_text(encoding="utf-8"))
        if STATIONS_PATH.exists()
        else []
    )
    # Only the in-view stations are written, so only those are counted: a CI
    # log saying 193 having written 191 is the operator's one signal from the
    # run, and it should be true.
    stations_in_view = [s for s in stations if clip.contains(s["lat"], s["lon"])]
    _write(out / "data/stations.json", stations_in_view)

    # Clipping 1,900 motorway segments used to happen per request behind an
    # lru_cache. It happens once here instead.
    written = {}
    for layer in LAYERS:
        source = GEO_DIR / f"{layer}.geojson"
        if not source.exists():
            continue
        collection = json.loads(source.read_text(encoding="utf-8"))
        collection = (
            centres(collection) if layer in POINT_LAYERS
            else clip.clip_collection(collection)
        )
        _write(out / f"data/geo/{layer}.geojson", collection)
        written[layer] = len(collection["features"])

    # The noise overlay is already an image of exactly the view box, so it is
    # copied rather than clipped. Absent if `fdb noise` has never been run in
    # this checkout, which leaves a working site without the wash.
    for source in (noise.OVERLAY_PATH, noise.META_PATH):
        if source.exists():
            (out / "data/geo").mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, out / "data/geo" / source.name)
            written["noise"] = True
    # The two water maps are the same kind of thing, and absent the same way.
    for layer in flood.FLOODS.values():
        for source in (layer.overlay_path, layer.meta_path):
            if source.exists():
                (out / "data/geo").mkdir(parents=True, exist_ok=True)
                shutil.copyfile(source, out / "data/geo" / source.name)
                written[layer.name] = True

    return {
        "listings": len(homes),
        "searchable": sum(1 for t in text.values() if t),
        "stations": len(stations_in_view),
        "layers": written,
    }
