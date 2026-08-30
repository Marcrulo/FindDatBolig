"""The local web app: a filter API over SQLite plus the static front end."""

from __future__ import annotations

import json
from functools import lru_cache
from pathlib import Path

from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import JSONResponse, Response
from fastapi.staticfiles import StaticFiles

from . import buses, clip
from .config import GEO_DIR, VIEW_BBOX
from .db import read_only

STATIC_DIR = Path(__file__).parent / "static"

# Nothing outside the map's field of view is served, from any endpoint, so that
# the counts, the markers and the lines all describe the same area.
IN_VIEW = "lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?"
IN_VIEW_VALUES = [VIEW_BBOX[0], VIEW_BBOX[2], VIEW_BBOX[1], VIEW_BBOX[3]]

# Property types rarer than this are left out of the filter list.
MIN_TYPE_COUNT = 10

app = FastAPI(title="FindDatBolig", docs_url="/api/docs")

# The full listing payload is around 8 MB of JSON and compresses to well under
# a tenth of that. Worth having over wifi.
app.add_middleware(GZipMiddleware, minimum_size=1024)

# Columns the front end is allowed to sort by, so the sort parameter can never
# become SQL injection.
SORTABLE = {
    "price",
    "price_per_area",
    "housing_area",
    "lot_area",
    "rooms",
    "year_built",
    "days_on_market",
    "monthly_expense",
    "dist_s_train_m",
    "dist_metro_m",
    "dist_letbane_m",
    "dist_regional_m",
    "dist_motorway_m",
}

LIST_COLUMNS = """
    case_id, address, zip_code, city, municipality, municipality_slug,
    lat, lon, address_type, price, price_per_area, price_change_pct,
    monthly_expense, housing_area, lot_area, basement_area, rooms, floors,
    year_built, energy_label, has_balcony, has_elevator, has_terrace,
    days_on_market, image_url, realtor, case_url, first_seen_at,
    dist_s_train_m, nearest_s_train, dist_metro_m, nearest_metro,
    dist_letbane_m, nearest_letbane, dist_regional_m, nearest_regional,
    dist_motorway_m
"""


def _filters(params: dict) -> tuple[str, list]:
    """Build a WHERE clause from the query parameters that were supplied."""
    clauses, values = ["lat IS NOT NULL", IN_VIEW], list(IN_VIEW_VALUES)

    ranges = {
        "price": ("price_min", "price_max"),
        "housing_area": ("area_min", "area_max"),
        "lot_area": ("lot_min", "lot_max"),
        "rooms": ("rooms_min", "rooms_max"),
        "year_built": ("year_min", "year_max"),
        "price_per_area": ("ppa_min", "ppa_max"),
        "monthly_expense": ("expense_min", "expense_max"),
        "days_on_market": ("dom_min", "dom_max"),
        # Motorways are a thing to be far from, not near: this is the only
        # distance filter that sets a floor rather than a ceiling, and the
        # only one that is not part of the public-transport group below.
        "dist_motorway_m": ("motorway_min", None),
    }
    for column, (lo, hi) in ranges.items():
        if lo and params.get(lo) is not None:
            clauses.append(f"{column} >= ?")
            values.append(params[lo])
        if hi and params.get(hi) is not None:
            clauses.append(f"{column} <= ?")
            values.append(params[hi])

    # The public transport sliders are alternatives, not requirements: a home
    # 300 m from a Metro station is well connected whether or not it is also
    # near an S-train. Asking for all three at once would only ever match the
    # few interchanges.
    transit = [
        ("dist_s_train_m", params.get("s_train_max")),
        ("dist_metro_m", params.get("metro_max")),
        ("dist_letbane_m", params.get("letbane_max")),
        ("dist_regional_m", params.get("regional_max")),
    ]
    # One slider sets the same ceiling on every system. The per-system
    # parameters below it still work, for links made before it existed.
    if params.get("transit_max") is not None:
        transit = [
            (col, params["transit_max"] if limit is None else limit)
            for col, limit in transit
        ]

    active = [(col, limit) for col, limit in transit if limit is not None]
    if active:
        clauses.append(
            "(" + " OR ".join(f"{col} <= ?" for col, _ in active) + ")"
        )
        values.extend(limit for _, limit in active)

    for column, key in (
        ("address_type", "types"),
        ("municipality_slug", "municipalities"),
    ):
        chosen = params.get(key)
        if chosen:
            clauses.append(f"{column} IN ({','.join('?' * len(chosen))})")
            values.extend(chosen)

    # Energy is filtered by step, not by the exact label: A2010, A2015 and
    # A2020 are one green on the scale and one chip in the filter list, so
    # asking for A has to find all of them - and A1, from before the rewrite.
    energy = params.get("energy")
    if energy:
        rest = [e for e in energy if not e.startswith("A")]
        parts = []
        if len(rest) < len(energy):
            parts.append("energy_label LIKE 'A%'")
        if rest:
            parts.append(f"energy_label IN ({','.join('?' * len(rest))})")
            values.extend(rest)
        clauses.append("(" + " OR ".join(parts) + ")")

    for column, key in (
        ("has_balcony", "balcony"),
        ("has_elevator", "elevator"),
        ("has_terrace", "terrace"),
    ):
        if params.get(key):
            clauses.append(f"{column} = 1")

    if params.get("price_drop"):
        clauses.append("price_change_pct < 0")

    # Used by the shortlist, which asks for specific homes by id.
    if params.get("ids"):
        chosen = params["ids"]
        clauses.append(f"case_id IN ({','.join('?' * len(chosen))})")
        values.extend(chosen)

    if params.get("q"):
        clauses.append("(address LIKE ? OR city LIKE ? OR title LIKE ?)")
        like = f"%{params['q']}%"
        values.extend([like, like, like])

    return " AND ".join(clauses), values


@app.get("/api/listings")
def listings(
    price_min: int | None = None,
    price_max: int | None = None,
    area_min: int | None = None,
    area_max: int | None = None,
    lot_min: int | None = None,
    lot_max: int | None = None,
    rooms_min: float | None = None,
    rooms_max: float | None = None,
    year_min: int | None = None,
    year_max: int | None = None,
    ppa_min: int | None = None,
    ppa_max: int | None = None,
    expense_min: int | None = None,
    expense_max: int | None = None,
    dom_min: int | None = None,
    dom_max: int | None = None,
    transit_max: int | None = None,
    s_train_max: int | None = None,
    metro_max: int | None = None,
    letbane_max: int | None = None,
    regional_max: int | None = None,
    motorway_min: int | None = None,
    types: list[str] | None = Query(None),
    municipalities: list[str] | None = Query(None),
    energy: list[str] | None = Query(None),
    balcony: bool = False,
    elevator: bool = False,
    terrace: bool = False,
    price_drop: bool = False,
    q: str | None = None,
    ids: list[str] | None = Query(None),
    sort: str = "price",
    desc: bool = False,
    # The whole region is around 8,000 homes. Showing a subset by default
    # made the map look complete while quietly hiding most of it.
    limit: int = 20000,
):
    """Filtered listings, as a flat JSON array."""
    if sort not in SORTABLE:
        raise HTTPException(400, f"cannot sort by {sort!r}")

    where, values = _filters(locals())
    order = f"{sort} {'DESC' if desc else 'ASC'}"
    sql = (
        f"SELECT {LIST_COLUMNS} FROM listings WHERE {where} "
        f"ORDER BY {sort} IS NULL, {order} LIMIT ?"
    )
    with read_only() as conn:
        rows = [dict(r) for r in conn.execute(sql, values + [min(limit, 10000)])]
        total = conn.execute(
            f"SELECT COUNT(*) FROM listings WHERE {where}", values
        ).fetchone()[0]
    return {"total": total, "returned": len(rows), "listings": rows}


@app.get("/api/meta")
def meta():
    """Everything the front end needs to build its filter controls."""
    with read_only() as conn:
        # Types with a handful of listings each (pig farm, plant farm...) are
        # noise in a filter list.
        types = [
            dict(r)
            for r in conn.execute(
                "SELECT address_type AS value, COUNT(*) AS count FROM listings "
                f"WHERE address_type IS NOT NULL AND {IN_VIEW} GROUP BY 1 "
                "HAVING COUNT(*) >= ? ORDER BY 2 DESC",
                IN_VIEW_VALUES + [MIN_TYPE_COUNT],
            )
        ]
        munis = [
            dict(r)
            for r in conn.execute(
                "SELECT municipality_slug AS value, municipality AS name, "
                "COUNT(*) AS count FROM listings WHERE municipality IS NOT NULL "
                f"AND {IN_VIEW} GROUP BY 1, 2 ORDER BY 3 DESC",
                IN_VIEW_VALUES,
            )
        ]
        # One chip per step of the scale, so the A steps arrive as a single A.
        energy = sorted({
            "A" if r[0].startswith("A") else r[0]
            for r in conn.execute(
                "SELECT DISTINCT energy_label FROM listings "
                f"WHERE energy_label IS NOT NULL AND {IN_VIEW}",
                IN_VIEW_VALUES,
            )
        })
        bounds = dict(
            conn.execute(
                "SELECT MIN(price) price_min, MAX(price) price_max, "
                "MIN(housing_area) area_min, MAX(housing_area) area_max, "
                "COUNT(*) total, MAX(last_seen_at) updated_at FROM listings "
                f"WHERE {IN_VIEW}",
                IN_VIEW_VALUES,
            ).fetchone()
        )
        layers = sorted(p.stem for p in GEO_DIR.glob("*.geojson"))
    return {
        "types": types,
        "municipalities": munis,
        "energy": energy,
        "bounds": bounds,
        "layers": layers,
        # south, west, north, east - the map opens on exactly this.
        "view_bbox": list(VIEW_BBOX),
    }


@app.get("/api/listing/{case_id}")
def listing(case_id: str):
    """Everything stored about one listing, for the detail panel."""
    with read_only() as conn:
        row = conn.execute(
            "SELECT * FROM listings WHERE case_id = ?", (case_id,)
        ).fetchone()
    if row is None:
        raise HTTPException(404, "no such listing")
    result = dict(row)
    result.pop("raw", None)
    return result


@lru_cache(maxsize=16)
def _clipped_layer(path: Path, stamp: tuple) -> bytes:
    """One layer, cut to the map's area. Clipping 1,900 motorway segments is
    not free, and the file only changes when `fdb geo` rewrites it - which is
    what `stamp` is watching."""
    collection = json.loads(path.read_text(encoding="utf-8"))
    return json.dumps(clip.clip_collection(collection)).encode()


@app.get("/api/geo/{layer}")
def geo_layer(layer: str):
    """Serve one of the prebuilt map layers, clipped to the map's area."""
    path = GEO_DIR / f"{layer}.geojson"
    known = {"s_train", "metro", "letbane", "regional", "motorway", "ring",
             "bus", "housing_areas"}
    if layer not in known:
        raise HTTPException(404, "no such layer")
    if not path.exists():
        raise HTTPException(
            503, f"layer {layer!r} not built yet - run: uv run fdb geo"
        )
    stat = path.stat()
    body = _clipped_layer(path, (stat.st_mtime_ns, stat.st_size))
    return Response(body, media_type="application/geo+json")


@app.get("/api/bus/near")
def bus_near(lat: float, lon: float, radius: int = 500):
    """Bus routes passing within `radius` metres of a point.

    Measured against the whole route, drawn only where the map reaches."""
    found = buses.near(lat, lon, min(radius, 3000))
    return JSONResponse(clip.clip_collection(found))


@app.get("/api/stations")
def stations():
    """All rail stations, for the station markers on the map."""
    with read_only() as conn:
        return [
            dict(r)
            for r in conn.execute(
                f"SELECT system, name, lat, lon FROM stations WHERE {IN_VIEW}",
                IN_VIEW_VALUES,
            )
        ]


app.mount("/", StaticFiles(directory=STATIC_DIR, html=True), name="static")
