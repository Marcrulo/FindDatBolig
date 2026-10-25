"""SQLite schema and connection handling.

One table, `listings`, holding one row per Boligsiden case. The scraper
upserts into it; the web app only ever reads from it.
"""

from __future__ import annotations

import re
import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

from .config import DB_PATH

TABLE = """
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
    -- From the BBR building register that rides along with every scrape, not
    -- from the sales text. NULL where the register listed no buildings at
    -- all, which is not the same claim as "no garage".
    has_garage          INTEGER,
    has_carport         INTEGER,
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
    -- derived noise exposure, filled in by distances.py from the noise grid:
    -- the top of the dB Lden band the home stands in, 55 for below the 55 dB
    -- the national mapping starts at
    noise_db            INTEGER,
    -- derived flood exposure, filled in by distances.py from the flood grids:
    -- the smallest scenario that puts water within 20 m of the home, in mm of
    -- rain and in metres of sea rise. 0 means dry in every mapped scenario;
    -- NULL means the grid was never built here
    rain_mm             INTEGER,
    sea_m               REAL,
    -- derived commute, filled in by distances.py from the table `fdb commute`
    -- builds: door-to-door minutes by public transport to the workplaces in
    -- config.WORKPLACES, arriving by ARRIVE_BY, and the journey itself as JSON
    -- (see commute.CommuteTable.journey). NULL means no way there in the
    -- window, or no table built for that address
    commute_1_min       INTEGER,
    commute_2_min       INTEGER,
    commute_1_journey   TEXT,
    commute_2_journey   TEXT,
    -- bookkeeping
    first_seen_at       TEXT,
    last_seen_at        TEXT,
    raw                 TEXT
);
"""

# Separate from the table because an existing database has to grow its columns
# before an index can be built over one of them.
INDEXES = """
CREATE INDEX IF NOT EXISTS idx_listings_price ON listings(price);
CREATE INDEX IF NOT EXISTS idx_listings_area ON listings(housing_area);
CREATE INDEX IF NOT EXISTS idx_listings_muni ON listings(municipality_slug);
CREATE INDEX IF NOT EXISTS idx_listings_type ON listings(address_type);
CREATE INDEX IF NOT EXISTS idx_listings_seen ON listings(last_seen_at);
"""

# What a database built from scratch gets in one go.
SCHEMA = TABLE + INDEXES


def _add_missing_columns(conn: sqlite3.Connection) -> None:
    """Bring an existing `listings` up to the schema above.

    `CREATE TABLE IF NOT EXISTS` leaves a table that already exists alone, so
    a column added here would otherwise only reach a database built from
    scratch - and rescraping seven thousand listings to gain one derived
    number is not a migration strategy. Columns are only ever added, never
    dropped or retyped, which is the whole of what ALTER TABLE promises.
    """
    have = {row[1] for row in conn.execute("PRAGMA table_info(listings)")}
    for line in TABLE.splitlines():
        # Only the column definitions: an indented name and a type, which is
        # neither the CREATE line, nor a comment, nor the closing bracket.
        match = re.match(r"\s+([a-z0-9_]+)\s+(TEXT|INTEGER|REAL)\b", line)
        if match and match[1] not in have:
            conn.execute(
                f"ALTER TABLE listings ADD COLUMN {match[1]} {match[2]}"
            )


def connect(path: Path | str = DB_PATH) -> sqlite3.Connection:
    """Open the database, creating it and its schema if needed."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path)
    conn.row_factory = sqlite3.Row
    conn.executescript(TABLE)
    _add_missing_columns(conn)
    conn.executescript(INDEXES)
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
