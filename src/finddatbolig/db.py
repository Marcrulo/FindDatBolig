"""SQLite schema and connection handling.

One table, `listings`, holding one row per Boligsiden case. The scraper
upserts into it; the web app only ever reads from it.
"""

from __future__ import annotations

import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

from .config import DB_PATH

SCHEMA = """
CREATE TABLE IF NOT EXISTS listings (
    case_id             TEXT PRIMARY KEY,
    -- identity and links
    slug                TEXT,
    case_url            TEXT,
    address             TEXT,
    road_name           TEXT,
    house_number        TEXT,
    zip_code            INTEGER,
    city                TEXT,
    municipality        TEXT,
    municipality_slug   TEXT,
    lat                 REAL,
    lon                 REAL,
    -- headline numbers
    address_type        TEXT,
    price               INTEGER,
    price_per_area      INTEGER,
    price_change_pct    REAL,
    monthly_expense     INTEGER,
    down_payment        INTEGER,
    gross_mortgage      INTEGER,
    net_mortgage        INTEGER,
    latest_valuation    INTEGER,
    -- the property itself
    housing_area        INTEGER,
    lot_area            INTEGER,
    basement_area       INTEGER,
    rooms               REAL,
    floors              REAL,
    year_built          INTEGER,
    energy_label        TEXT,
    has_balcony         INTEGER,
    has_elevator        INTEGER,
    has_terrace         INTEGER,
    -- market
    days_on_market      INTEGER,
    status              TEXT,
    -- tax rates, handy for total cost of ownership
    council_tax_pct     REAL,
    land_value_tax_pml  REAL,
    -- presentation
    title               TEXT,
    description         TEXT,
    image_url           TEXT,
    realtor             TEXT,
    realtor_chain       TEXT,
    -- derived transit proximity, filled in by distances.py
    dist_s_train_m      INTEGER,
    nearest_s_train     TEXT,
    dist_metro_m        INTEGER,
    nearest_metro       TEXT,
    dist_letbane_m      INTEGER,
    nearest_letbane     TEXT,
    dist_regional_m     INTEGER,
    nearest_regional    TEXT,
    dist_motorway_m     INTEGER,
    -- bookkeeping
    first_seen_at       TEXT,
    last_seen_at        TEXT,
    raw                 TEXT
);

CREATE INDEX IF NOT EXISTS idx_listings_price ON listings(price);
CREATE INDEX IF NOT EXISTS idx_listings_area ON listings(housing_area);
CREATE INDEX IF NOT EXISTS idx_listings_muni ON listings(municipality_slug);
CREATE INDEX IF NOT EXISTS idx_listings_type ON listings(address_type);
CREATE INDEX IF NOT EXISTS idx_listings_seen ON listings(last_seen_at);

-- Stations for every rail system we care about, from OpenStreetMap.
CREATE TABLE IF NOT EXISTS stations (
    station_id  TEXT PRIMARY KEY,
    system      TEXT NOT NULL,   -- s_train | metro | letbane | regional
    name        TEXT,
    lat         REAL,
    lon         REAL
);
CREATE INDEX IF NOT EXISTS idx_stations_system ON stations(system);
"""


def connect(path: Path | str = DB_PATH) -> sqlite3.Connection:
    """Open the database, creating it and its schema if needed."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path)
    conn.row_factory = sqlite3.Row
    conn.executescript(SCHEMA)
    return conn


@contextmanager
def read_only() -> Iterator[sqlite3.Connection]:
    """A connection that is closed when the block exits.

    `with sqlite3.connect(...)` only scopes a transaction, not the connection
    itself, so the web app would otherwise leak one handle per request.
    """
    conn = connect()
    try:
        yield conn
    finally:
        conn.close()
