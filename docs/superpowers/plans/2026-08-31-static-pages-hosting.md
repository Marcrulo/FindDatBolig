# Static GitHub Pages Hosting Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn FindDatBolig from a local FastAPI app into a static site published to GitHub Pages, rebuilt weekly by a GitHub Action, with no housing data ever entering a git commit.

**Architecture:** The Python becomes purely a data pipeline (`fdb geo`, `fdb ingest`, `fdb build`), the JavaScript becomes purely the app. `fdb build` writes a `site/` directory holding the front end plus every payload as a static JSON file; `app.js` loads those once and does all filtering, sorting and counting in memory over an array of 7,196 listings. Nothing of ours runs at request time.

**Tech Stack:** Python 3.12, `uv`, stdlib `sqlite3` and `http.server`, plain ES5-compatible browser JavaScript (no build step, no bundler), Node for the front-end tests, GitHub Actions with `actions/upload-pages-artifact` and `actions/deploy-pages`.

**Spec:** `docs/superpowers/specs/2026-08-31-static-pages-hosting-design.md`

## Global Constraints

- Python `>=3.12`. Run everything through `uv run`.
- **No new runtime dependencies.** This work *removes* `fastapi` and `uvicorn` and adds nothing. `httpx` stays (the scraper needs it); `pytest` stays in the dev group.
- **No JS build step and no bundler.** `app.js` is one plain script loaded with a `<script>` tag. Do not introduce ES modules, `import`/`export`, or `type="module"` into `app.js` — `tests/frontend/harness.mjs` evaluates the file with `new Function(...)` and that breaks the moment the file contains a top-level `import`.
- **Every function the front-end tests reach must be a top-level `function` or `const` in `app.js`,** because `harness.mjs` extracts them by name via `return {name1,name2}`.
- Danish place names in test fixtures use the ASCII spellings already in the codebase (`koebenhavn`, `hoeje-taastrup`) — these are Boligsiden's own slugs.
- The published site lives at `https://marcrulo.github.io/FindDatBolig/`, so **every URL in the front end must be relative** (`data/meta.json`, never `/data/meta.json`).
- `VIEW_BBOX = (55.45, 11.95, 56.06, 12.75)` — south, west, north, east. Everything the site serves is inside it.
- Commit after every task. Run `uv run pytest` before each commit.

---

### Task 1: Move transit assets into a committed `assets/` directory

`fdb geo` needs a 51 MB GTFS download and an Overpass query that throttles by IP, so it must never run in CI. Its output gets committed instead. This task also retires the `stations` table, which existed only to serve an endpoint that is going away.

**Files:**
- Modify: `src/finddatbolig/config.py`
- Modify: `src/finddatbolig/gtfs.py:190-197`
- Modify: `src/finddatbolig/distances.py:158-170`
- Modify: `src/finddatbolig/db.py` (drop the `stations` table from `SCHEMA`)
- Modify: `.gitignore`
- Test: `tests/test_distances.py`

**Interfaces:**
- Consumes: nothing (first task).
- Produces:
  - `config.ASSETS_DIR: Path` — repo-root `assets/`
  - `config.GEO_DIR: Path` — `assets/geo` (moved from `data/geo`)
  - `config.STATIONS_PATH: Path` — `assets/stations.json`
  - `distances.load_stations(path: Path = STATIONS_PATH) -> dict[str, list[tuple[str, float, float]]]` — system name to a list of `(name, lat, lon)`
  - `distances.update_all(conn, stations_path: Path = STATIONS_PATH) -> int`
  - `assets/stations.json` on disk: `[{"station_id": str, "system": str, "name": str, "lat": float, "lon": float}, ...]`

- [ ] **Step 1: Write the failing test**

Add to `tests/test_distances.py`:

```python
import json

from finddatbolig.distances import load_stations


def test_stations_are_read_from_the_committed_file(tmp_path):
    """The stations table is gone: distances read the file fdb geo writes,
    so a CI run needs no database seeded from a 51 MB GTFS download."""
    path = tmp_path / "stations.json"
    path.write_text(json.dumps([
        {"station_id": "s1", "system": "s_train", "name": "Valby",
         "lat": 55.6633, "lon": 12.5142},
        {"station_id": "m1", "system": "metro", "name": "Enghave Plads",
         "lat": 55.6686, "lon": 12.5433},
    ]), encoding="utf-8")

    stations = load_stations(path)

    assert stations["s_train"] == [("Valby", 55.6633, 12.5142)]
    assert stations["metro"] == [("Enghave Plads", 55.6686, 12.5433)]
    # Every system the distance columns cover has a key, even with no stations.
    assert stations["letbane"] == []
    assert stations["regional"] == []


def test_a_missing_stations_file_is_not_a_crash(tmp_path):
    # `fdb distances` before `fdb geo` has ever run: no distances, no traceback.
    assert load_stations(tmp_path / "nope.json") == {
        "s_train": [], "metro": [], "letbane": [], "regional": [],
    }
```

- [ ] **Step 2: Run test to verify it fails**

Run: `uv run pytest tests/test_distances.py -k stations -v`
Expected: FAIL with `ImportError: cannot import name 'load_stations'`

- [ ] **Step 3: Add the asset paths to config**

In `src/finddatbolig/config.py`, replace the `GEO_DIR` line:

```python
DATA_DIR = Path(__file__).resolve().parents[2] / "data"
DB_PATH = DATA_DIR / "boliger.db"

# Built by `fdb geo` and committed, unlike everything in data/. The transport
# network changes about never, and rebuilding it needs a 51 MB GTFS download
# plus an Overpass query that throttles by IP - neither belongs on a weekly
# cron. Committing 1.6 MB once is the cheaper trade.
ASSETS_DIR = Path(__file__).resolve().parents[2] / "assets"
GEO_DIR = ASSETS_DIR / "geo"
STATIONS_PATH = ASSETS_DIR / "stations.json"
```

- [ ] **Step 4: Write `load_stations` and rewire `update_all`**

In `src/finddatbolig/distances.py`, change the import line to
`from .config import GEO_DIR, STATIONS_PATH`, add `from pathlib import Path`,
and add above `update_all`:

```python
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
```

Then in `update_all`, replace the `systems = {}` loop at the top with:

```python
def update_all(conn: sqlite3.Connection, stations_path: Path = STATIONS_PATH) -> int:
    """Fill in the transit-proximity columns for every listing."""
    systems = load_stations(stations_path)
```

and replace the two `for system in ("s_train", "metro", "letbane", "regional"):`
occurrences further down with `for system in SYSTEMS:`.

- [ ] **Step 5: Run the test to verify it passes**

Run: `uv run pytest tests/test_distances.py -v`
Expected: PASS

- [ ] **Step 6: Make `fdb geo` write the file instead of the table**

In `src/finddatbolig/gtfs.py`, add `import json` and `from .config import STATIONS_PATH` to the imports, then replace lines 192-197 (the `DELETE FROM stations` / `executemany` / `conn.commit()` block) with:

```python
    STATIONS_PATH.parent.mkdir(parents=True, exist_ok=True)
    STATIONS_PATH.write_text(
        json.dumps(
            [
                {"station_id": sid, "system": system, "name": name,
                 "lat": lat, "lon": lon}
                for sid, system, name, lat, lon in stations
            ],
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    counts["stations"] = len(stations)
```

`build(conn)` keeps its `conn` parameter for now — `geo.run(conn, ...)` passes it and Task 7 is not the place to churn signatures. Leave the `conn.execute("DELETE FROM stations")` line deleted along with the rest.

- [ ] **Step 7: Drop the `stations` table from the schema**

In `src/finddatbolig/db.py`, delete these lines from `SCHEMA`:

```sql
-- Stations for every rail system we care about, from OpenStreetMap.
CREATE TABLE IF NOT EXISTS stations (
    station_id  TEXT PRIMARY KEY,
    system      TEXT NOT NULL,   -- s_train | metro | letbane | regional
    name        TEXT,
    lat         REAL,
    lon         REAL
);
CREATE INDEX IF NOT EXISTS idx_stations_system ON stations(system);
```

In `src/finddatbolig/cli.py`, `cmd_status` reads that table. Replace its `stations` line:

```python
    stations = len(distances.load_stations())
```

(`distances` is already imported at the top of `cli.py`.)

- [ ] **Step 8: Move the built files and un-ignore them**

```bash
mkdir -p assets
git mv --force data/geo assets/geo 2>/dev/null || cp -r data/geo assets/geo
uv run fdb geo --skip-motorways   # rewrites assets/stations.json from the GTFS feed
```

If `fdb geo` cannot reach the network, write `assets/stations.json` by hand from the existing database instead:

```bash
uv run python -c "
import json, sqlite3
from finddatbolig.config import STATIONS_PATH
rows = sqlite3.connect('data/boliger.db').execute(
    'SELECT station_id, system, name, lat, lon FROM stations')
STATIONS_PATH.write_text(json.dumps([
    dict(zip(('station_id','system','name','lat','lon'), r)) for r in rows],
    ensure_ascii=False), encoding='utf-8')
"
```

Then in `.gitignore`, leave `data/` ignored and add below it:

```
site/
```

`assets/` is not listed, so it is tracked.

- [ ] **Step 9: Verify the whole suite still passes**

Run: `uv run pytest -v`
Expected: PASS. `tests/test_web.py` still passes here — it never touched `stations` except in `test_stations_outside_the_map_area_are_left_out`, which now fails on the missing table. Delete just that one test; Task 7 deletes the file.

- [ ] **Step 10: Commit**

```bash
git add -A assets .gitignore src tests
git commit -m "Commit the transit layers, and read stations from a file not a table

The layers take a 51 MB GTFS download and an Overpass query that throttles
by IP to rebuild, which is not something a weekly cron should do. They are
1.6 MB and change about never, so they get committed and CI just reads them.

The stations table went with it: it existed to serve /api/stations, and a
JSON file serves that better once there is no server."
```

---

### Task 2: `fdb build` — assemble the static site

**Files:**
- Create: `src/finddatbolig/build.py`
- Modify: `src/finddatbolig/cli.py`
- Test: `tests/test_build.py`

**Interfaces:**
- Consumes: `config.GEO_DIR`, `config.STATIONS_PATH`, `config.VIEW_BBOX`, `clip.clip_collection(collection, box) -> dict`.
- Produces:
  - `build.LIST_COLUMNS: list[str]` — the columns written to `listings.json`
  - `build.listings(conn) -> list[dict]`
  - `build.meta(conn) -> dict` — keys `types`, `municipalities`, `energy`, `bounds`, `view_bbox`
  - `build.run(conn, out: Path, guard_against: Path | None = None) -> dict` — writes the tree, returns counts; raises `build.ScrapeTooSmall` when the guard trips
  - `build.ScrapeTooSmall(RuntimeError)`
  - Output tree: `site/index.html`, `site/app.css`, `site/app.js`, `site/data/listings.json`, `site/data/meta.json`, `site/data/stations.json`, `site/data/geo/*.geojson`

- [ ] **Step 1: Write the failing test**

Create `tests/test_build.py`:

```python
"""`fdb build` writes the whole deployable, and refuses to write a bad one."""

import json

import pytest

from finddatbolig import build

# Two homes inside VIEW_BBOX and one far outside it, in Skagen.
ROWS = [
    ("a", 3_000_000, 80, "condo", "koebenhavn", "C", 55.70, 12.50),
    ("b", 6_000_000, 140, "villa", "gentofte", "A2020", 55.75, 12.55),
    ("far", 2_000_000, 90, "villa", "skagen", "B", 57.70, 10.60),
]


@pytest.fixture
def filled(conn):
    for case_id, price, area, typ, muni, energy, lat, lon in ROWS:
        conn.execute(
            "INSERT INTO listings (case_id, price, housing_area, address_type,"
            " municipality, municipality_slug, energy_label, lat, lon,"
            " price_per_area, first_seen_at, last_seen_at)"
            " VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
            (case_id, price, area, typ, muni.title(), muni, energy, lat, lon,
             price // area, "2026-08-01T00:00:00+00:00", "2026-08-31T00:00:00+00:00"),
        )
    conn.commit()
    return conn


def test_a_home_outside_the_map_area_is_never_written(filled, tmp_path):
    """The map draws one rectangle; a home outside it does not exist as far
    as the site is concerned, not even in the totals."""
    build.run(filled, tmp_path)
    written = json.loads((tmp_path / "data/listings.json").read_text())
    assert {l["case_id"] for l in written} == {"a", "b"}
    meta = json.loads((tmp_path / "data/meta.json").read_text())
    assert meta["bounds"]["total"] == 2
    assert "skagen" not in {m["value"] for m in meta["municipalities"]}


def test_the_build_carries_every_column_the_detail_panel_prints(filled, tmp_path):
    # There is no /api/listing/<id> any more: whatever the panel shows has to
    # be in the one payload, or it cannot be shown at all.
    build.run(filled, tmp_path)
    listing = json.loads((tmp_path / "data/listings.json").read_text())[0]
    for column in ("net_mortgage", "latest_valuation", "council_tax_pct",
                   "first_seen_at", "case_url", "image_url", "realtor"):
        assert column in listing, f"the detail panel prints {column}"


def test_meta_offers_one_chip_for_the_whole_a_step(filled, tmp_path):
    # A2020 and a plain A are one green on the scale and one chip in the list.
    build.run(filled, tmp_path)
    meta = json.loads((tmp_path / "data/meta.json").read_text())
    assert meta["energy"] == ["A", "C"]


def test_the_build_writes_the_front_end_beside_the_data(filled, tmp_path):
    build.run(filled, tmp_path)
    for name in ("index.html", "app.css", "app.js"):
        assert (tmp_path / name).exists(), name
    assert (tmp_path / "data/stations.json").exists()


def test_a_build_that_quietly_dropped_a_layer_fails(filled, tmp_path):
    """A missing layer is invisible on the map - the toggle is just dead.
    This reads the committed assets/, which is what CI will read too."""
    counts = build.run(filled, tmp_path)
    for layer in ("s_train", "metro", "regional", "letbane", "motorway",
                  "ring", "bus", "housing_areas"):
        assert (tmp_path / f"data/geo/{layer}.geojson").exists(), layer
        assert counts["layers"][layer] > 0, f"{layer} clipped away to nothing"


def test_a_scrape_that_half_failed_is_not_deployed(filled, tmp_path):
    """Boligsiden being down must leave last week's site standing, not
    replace it with an empty map."""
    previous = tmp_path / "prev.json"
    previous.write_text(json.dumps([{"case_id": str(i)} for i in range(100)]))

    with pytest.raises(build.ScrapeTooSmall):
        build.run(filled, tmp_path / "site", guard_against=previous)

    assert not (tmp_path / "site/data/listings.json").exists()


def test_the_guard_cannot_trip_on_a_first_run(filled, tmp_path):
    # No previous deployment to compare against: build, do not refuse.
    build.run(filled, tmp_path, guard_against=tmp_path / "absent.json")
    assert (tmp_path / "data/listings.json").exists()
```

- [ ] **Step 2: Run test to verify it fails**

Run: `uv run pytest tests/test_build.py -v`
Expected: FAIL with `ImportError: cannot import name 'build'`

- [ ] **Step 3: Write `build.py`**

Create `src/finddatbolig/build.py`:

```python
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
from pathlib import Path

from . import clip
from .config import GEO_DIR, STATIONS_PATH, VIEW_BBOX

STATIC_DIR = Path(__file__).parent / "static"

# Nothing outside the map's field of view is written, from any file, so the
# counts, the markers and the lines all describe the same area.
IN_VIEW = "lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?"
IN_VIEW_VALUES = [VIEW_BBOX[0], VIEW_BBOX[2], VIEW_BBOX[1], VIEW_BBOX[3]]

# Property types rarer than this are noise in a filter list.
MIN_TYPE_COUNT = 10

# A scrape smaller than this fraction of the last one is a failure, not a
# market crash.
MIN_FRACTION_OF_PREVIOUS = 0.5

LAYERS = ["s_train", "metro", "letbane", "regional", "motorway", "ring",
          "bus", "housing_areas"]

# Every column the front end reads - the list view, the table and the detail
# panel together. `raw` and `description` are deliberately absent: `raw` is
# 270 MB across the database and nothing reads it, and the panel has never
# printed a description.
LIST_COLUMNS = [
    "case_id", "address", "zip_code", "city", "municipality",
    "municipality_slug", "lat", "lon", "address_type", "price",
    "price_per_area", "price_change_pct", "monthly_expense", "housing_area",
    "lot_area", "basement_area", "rooms", "floors", "year_built",
    "energy_label", "has_balcony", "has_elevator", "has_terrace",
    "days_on_market", "image_url", "realtor", "case_url", "first_seen_at",
    "net_mortgage", "latest_valuation", "council_tax_pct",
    "dist_s_train_m", "nearest_s_train", "dist_metro_m", "nearest_metro",
    "dist_letbane_m", "nearest_letbane", "dist_regional_m", "nearest_regional",
    "dist_motorway_m",
]


class ScrapeTooSmall(RuntimeError):
    """The fresh scrape is too far below the last one to be believable."""


def listings(conn: sqlite3.Connection) -> list[dict]:
    """Every in-view listing, as the front end will hold it."""
    conn.row_factory = sqlite3.Row
    sql = (
        f"SELECT {', '.join(LIST_COLUMNS)} FROM listings "
        f"WHERE lat IS NOT NULL AND {IN_VIEW} ORDER BY price"
    )
    return [dict(r) for r in conn.execute(sql, IN_VIEW_VALUES)]


def meta(conn: sqlite3.Connection) -> dict:
    """Everything the front end needs to build its filter controls."""
    conn.row_factory = sqlite3.Row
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
    # One chip per step of the scale, so A1, A2010, A2015 and A2020 arrive as
    # a single A - the official scale draws them in one green.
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
    return {
        "types": types,
        "municipalities": munis,
        "energy": energy,
        "bounds": bounds,
        # south, west, north, east - the map opens on exactly this.
        "view_bbox": list(VIEW_BBOX),
    }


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
    for name in ("index.html", "app.css", "app.js"):
        shutil.copyfile(STATIC_DIR / name, out / name)

    _write(out / "data/listings.json", homes)
    _write(out / "data/meta.json", meta(conn))

    stations = (
        json.loads(STATIONS_PATH.read_text(encoding="utf-8"))
        if STATIONS_PATH.exists()
        else []
    )
    _write(out / "data/stations.json",
           [s for s in stations if clip.contains(s["lat"], s["lon"])])

    # Clipping 1,900 motorway segments used to happen per request behind an
    # lru_cache. It happens once here instead.
    written = {}
    for layer in LAYERS:
        source = GEO_DIR / f"{layer}.geojson"
        if not source.exists():
            continue
        collection = clip.clip_collection(
            json.loads(source.read_text(encoding="utf-8"))
        )
        _write(out / f"data/geo/{layer}.geojson", collection)
        written[layer] = len(collection["features"])

    return {"listings": len(homes), "stations": len(stations), "layers": written}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `uv run pytest tests/test_build.py -v`
Expected: PASS (7 tests)

- [ ] **Step 5: Wire it to the CLI**

In `src/finddatbolig/cli.py`, add `build` to the `from . import ...` line and add this command function above `main`:

```python
def cmd_build(args) -> int:
    conn = connect()
    try:
        counts = build.run(conn, args.out, args.guard_against)
    except build.ScrapeTooSmall as err:
        print(f"refusing to build: {err}", file=sys.stderr)
        return 1
    finally:
        conn.close()
    print(f"{counts['listings']} homes, {counts['stations']} stations, "
          f"{len(counts['layers'])} layers -> {args.out}")
    return 0
```

and register it inside `main`, after the `distances` parser:

```python
    p = sub.add_parser("build", help="write the static site to site/")
    p.add_argument("--out", type=Path, default=Path("site"))
    p.add_argument(
        "--guard-against",
        type=Path,
        default=None,
        help="the previous deployment's listings.json; a scrape under half "
             "its size refuses to build, leaving that deployment serving",
    )
    p.set_defaults(func=cmd_build)
```

Add `from pathlib import Path` to `cli.py`'s imports.

- [ ] **Step 6: Build the real site and check its weight**

```bash
uv run fdb build
du -sh site
gzip -c site/data/listings.json | wc -c
```

Expected: around 7,200 homes, `site/data/listings.json` roughly 7.5 MB raw and **under 1.2 MB gzipped**. If it is materially larger, a column crept into `LIST_COLUMNS` that the front end does not read — most likely `description` or `raw`.

- [ ] **Step 7: Run the whole suite and commit**

```bash
uv run pytest
git add -A src tests
git commit -m "fdb build: write the whole site to a directory

Every question the front end asked over HTTP is answered once here and
written to a file. Clipping the motorways moves out of a per-request
lru_cache and into the build, where it belongs.

The guard is the interesting part: a scrape under half the previous one is
Boligsiden being down, not the market collapsing, so it writes nothing and
lets last week's deployment keep serving."
```

---

### Task 3: `fdb ingest --seed-from`, so `first_seen_at` survives

Nothing is committed and no cache is kept, so the previous deployment is the only memory of when a listing first appeared. The workflow downloads it and hands it back.

**Files:**
- Modify: `src/finddatbolig/ingest.py`
- Modify: `src/finddatbolig/cli.py`
- Test: `tests/test_ingest.py`

**Interfaces:**
- Consumes: `build.LIST_COLUMNS` output shape (a JSON array of listing objects each carrying `case_id` and `first_seen_at`).
- Produces: `ingest.seed_history(conn, path: Path) -> int` — inserts `(case_id, first_seen_at)` stub rows, returns how many; ignores case_ids already present.

- [ ] **Step 1: Write the failing test**

Add to `tests/test_ingest.py`:

```python
import json

from finddatbolig.ingest import seed_history, upsert


def test_a_seeded_first_seen_survives_the_next_scrape(conn, tmp_path):
    """Nothing is committed and no cache is kept, so the live site is the
    only record of when a home first appeared. It has to survive re-ingest."""
    previous = tmp_path / "prev.json"
    previous.write_text(json.dumps([
        {"case_id": "old", "first_seen_at": "2026-01-15T00:00:00+00:00"},
    ]))

    assert seed_history(conn, previous) == 1

    upsert(conn, [{"case_id": "old", "price": 4_000_000},
                  {"case_id": "new", "price": 5_000_000}],
           now="2026-08-31T00:00:00+00:00")

    seen = dict(conn.execute("SELECT case_id, first_seen_at FROM listings"))
    assert seen["old"] == "2026-01-15T00:00:00+00:00"
    assert seen["new"] == "2026-08-31T00:00:00+00:00"


def test_seeding_a_missing_file_is_a_no_op(conn, tmp_path):
    # The very first deployment has nothing to seed from, and that is fine:
    # every home is genuinely first seen today.
    assert seed_history(conn, tmp_path / "absent.json") == 0


def test_a_seed_with_no_dates_in_it_is_ignored(conn, tmp_path):
    previous = tmp_path / "prev.json"
    previous.write_text(json.dumps([{"case_id": "x", "first_seen_at": None}]))
    assert seed_history(conn, previous) == 0
```

Note: `upsert` takes `rows` as dicts keyed by every column in `UPSERT_COLUMNS`; it uses `r.get(c)`, so a partial dict is fine.

- [ ] **Step 2: Run test to verify it fails**

Run: `uv run pytest tests/test_ingest.py -k seed -v`
Expected: FAIL with `ImportError: cannot import name 'seed_history'`

- [ ] **Step 3: Write `seed_history`**

Add to `src/finddatbolig/ingest.py` (it already imports `json` and `sqlite3`; add `from pathlib import Path`):

```python
def seed_history(conn: sqlite3.Connection, path: Path) -> int:
    """Carry `first_seen_at` over from the previous deployment.

    Nothing is committed and no cache is kept, so the live site is the only
    record of when a home first appeared. Stub rows are enough: `upsert`
    leaves `first_seen_at` out of its ON CONFLICT update list, so once the
    row exists the date is preserved for free.
    """
    path = Path(path)
    if not path.exists():
        return 0
    try:
        previous = json.loads(path.read_text(encoding="utf-8"))
    except ValueError:
        return 0

    rows = [
        (l["case_id"], l["first_seen_at"])
        for l in previous
        if l.get("case_id") and l.get("first_seen_at")
    ]
    conn.executemany(
        "INSERT OR IGNORE INTO listings (case_id, first_seen_at) VALUES (?, ?)",
        rows,
    )
    conn.commit()
    return len(rows)
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `uv run pytest tests/test_ingest.py -v`
Expected: PASS

- [ ] **Step 5: Add the flag to `fdb ingest`**

In `src/finddatbolig/cli.py`, at the top of `cmd_ingest`:

```python
def cmd_ingest(args) -> int:
    conn = connect()
    if args.seed_from:
        carried = ingest.seed_history(conn, args.seed_from)
        print(f"carried {carried} first-seen dates over from the last deploy")
    print(f"Scraping {len(args.municipalities or MUNICIPALITIES)} municipalities...")
```

and on its parser:

```python
    p.add_argument(
        "--seed-from",
        type=Path,
        default=None,
        help="the previous deployment's listings.json, so first_seen_at "
             "survives a rebuild that starts from an empty database",
    )
```

- [ ] **Step 6: Run the suite and commit**

```bash
uv run pytest
git add -A src tests
git commit -m "Carry first-seen dates over from the last deployment

CI starts from an empty database every week, so 'new this week' needed
somewhere to live. It lives in the deployed site: the workflow downloads
last week's listings.json and hands it back before scraping. No cache to
expire, no database to commit, and a first run correctly calls everything
new."
```

---

### Task 4: Port the filter to JavaScript

The heart of the change. Three rules in `web.py:_filters` are non-obvious and each gets a test.

**Files:**
- Modify: `src/finddatbolig/static/app.js` (add a filter section; leave `load()` alone until Task 6)
- Create: `tests/frontend/filter.test.mjs`
- Modify: `tests/test_frontend.py:24` (add the suite to the parametrize list)

**Interfaces:**
- Consumes: nothing from earlier tasks at runtime; the payload shape from `build.LIST_COLUMNS`.
- Produces, all as top-level `function`/`const` in `app.js` so `harness.mjs` can extract them:
  - `matchesFilters(listing, p) -> boolean` where `p` is a `URLSearchParams`
  - `sortListings(listings, sort, desc) -> array` (a new array; nulls last in both directions)
  - `queryListings(all, p) -> {total, listings}`
  - `SORTABLE_KEYS: Set<string>`

- [ ] **Step 1: Write the failing test**

Create `tests/frontend/filter.test.mjs`:

```javascript
/* The filter that used to be SQL.
 *
 * These are web.py's tests, carried over: the behaviour did not change, only
 * the language it is written in. The three rules worth reading twice are the
 * transit OR group, the motorway floor, and the energy A step.
 */
import assert from "assert";
import { loadApp } from "./harness.mjs";

const app = loadApp(["matchesFilters", "sortListings", "queryListings",
                     "SORTABLE_KEYS"]);

const HOMES = [
  { case_id: "a", address: "Nær stationen 1", price: 3000000, housing_area: 80,
    rooms: 3, year_built: 1950, energy_label: "C", address_type: "condo",
    municipality_slug: "koebenhavn", dist_s_train_m: 200, dist_metro_m: 9000,
    dist_letbane_m: 9000, dist_regional_m: 9000, dist_motorway_m: 300,
    has_balcony: 1, lat: 55.7, lon: 12.5, price_per_area: 37500 },
  { case_id: "b", address: "Langt ude 2", price: 6000000, housing_area: 140,
    rooms: 5, year_built: 1990, energy_label: "A", address_type: "villa",
    municipality_slug: "gentofte", dist_s_train_m: 4000, dist_metro_m: 9000,
    dist_letbane_m: 9000, dist_regional_m: 9000, dist_motorway_m: 5000,
    has_balcony: 0, lat: 55.7, lon: 12.5, price_per_area: 42857 },
  // Far from an S-train but right by the Metro.
  { case_id: "c", address: "Midt imellem 3", price: 4500000, housing_area: 110,
    rooms: 4, year_built: 2010, energy_label: "B", address_type: "villa",
    municipality_slug: "gentofte", dist_s_train_m: 900, dist_metro_m: 250,
    dist_letbane_m: 9000, dist_regional_m: 9000, dist_motorway_m: 2000,
    has_balcony: 0, lat: 55.7, lon: 12.5, price_per_area: 40909 },
];

const ids = query => new Set(
  app.queryListings(HOMES, new URLSearchParams(query)).listings.map(l => l.case_id));

const tests = {
  "no filters returns everything"() {
    assert.deepStrictEqual(ids(""), new Set(["a", "b", "c"]));
  },
  "a price range is inclusive at both ends"() {
    assert.deepStrictEqual(ids("price_min=3000000&price_max=4500000"),
      new Set(["a", "c"]));
  },
  "the transit sliders are alternatives, not requirements"() {
    // "c" is 900 m from an S-train and 250 m from the Metro. Asking for both
    // within 500 m still matches it on the Metro alone - requiring both at
    // once would only ever match interchanges.
    assert.deepStrictEqual(ids("s_train_max=500&metro_max=500"),
      new Set(["a", "c"]));
  },
  "one slider sets the ceiling for every system"() {
    assert.deepStrictEqual(ids("transit_max=300"), new Set(["a", "c"]));
    assert.deepStrictEqual(ids("transit_max=100"), new Set());
    assert.deepStrictEqual(ids("transit_max=5000"), new Set(["a", "b", "c"]));
  },
  "a link from before the sliders merged still works"() {
    // A per-system limit wins over the general one for its own system.
    assert.deepStrictEqual(ids("transit_max=100&s_train_max=1000"),
      new Set(["a", "c"]));
  },
  "the motorway filter is a floor, not a ceiling"() {
    // Unlike the transit sliders, this one keeps the homes far from a road.
    assert.deepStrictEqual(ids("motorway_min=1000"), new Set(["b", "c"]));
    assert.deepStrictEqual(ids("motorway_min=4000"), new Set(["b"]));
  },
  "the motorway rule still holds across the transit OR group"() {
    assert.deepStrictEqual(ids("s_train_max=500&metro_max=500&motorway_min=1000"),
      new Set(["c"]));
  },
  "different filters combine as AND"() {
    assert.deepStrictEqual(ids("s_train_max=1000&types=villa"), new Set(["c"]));
  },
  "several values for one filter combine as OR"() {
    assert.deepStrictEqual(ids("energy=A&energy=C"), new Set(["a", "b"]));
  },
  "the energy filter takes every A step"() {
    // A2010, A2015, A2020 and the older A1 are one green on the scale and one
    // chip in the filter, so asking for A has to find all of them.
    const homes = HOMES.concat([
      { case_id: "a2020", energy_label: "A2020" },
      { case_id: "a1", energy_label: "A1" },
    ]);
    const got = new Set(app.queryListings(homes, new URLSearchParams("energy=A"))
      .listings.map(l => l.case_id));
    assert.deepStrictEqual(got, new Set(["b", "a2020", "a1"]));
  },
  "a boolean filter is ignored when it is false"() {
    assert.deepStrictEqual(ids("balcony=false"), new Set(["a", "b", "c"]));
    assert.deepStrictEqual(ids("balcony=true"), new Set(["a"]));
  },
  "free text searches the address"() {
    assert.deepStrictEqual(ids("q=stationen"), new Set(["a"]));
    // Case should not matter to someone typing into a search box.
    assert.deepStrictEqual(ids("q=STATIONEN"), new Set(["a"]));
  },
  "the shortlist asks for specific homes by id"() {
    assert.deepStrictEqual(ids("ids=a&ids=c"), new Set(["a", "c"]));
  },
  "an empty shortlist returns nothing rather than everything"() {
    // Falling through to "no filter" would show the whole region as favourites.
    assert.strictEqual(app.queryListings(HOMES, new URLSearchParams("ids=")).total, 0);
  },
  "sorting runs both ways"() {
    const order = q => app.queryListings(HOMES, new URLSearchParams(q))
      .listings.map(l => l.case_id);
    assert.deepStrictEqual(order("sort=price"), ["a", "c", "b"]);
    assert.deepStrictEqual(order("sort=price&desc=true"), ["b", "c", "a"]);
  },
  "a home with nothing in the sort column goes last either way"() {
    // "ORDER BY col IS NULL, col" - a missing year is not year zero.
    const homes = HOMES.concat([{ case_id: "z", year_built: null }]);
    const order = desc => app.sortListings(homes, "year_built", desc)
      .map(l => l.case_id);
    assert.strictEqual(order(false).at(-1), "z");
    assert.strictEqual(order(true).at(-1), "z");
  },
  "an unknown sort key falls back rather than scrambling the order"() {
    // The old API answered 400. There is no request to reject now, and a
    // silently unsorted table is worse than the default order.
    assert.ok(!app.SORTABLE_KEYS.has("price;DROP TABLE listings"));
    const order = app.queryListings(
      HOMES, new URLSearchParams("sort=price;DROP TABLE listings")
    ).listings.map(l => l.case_id);
    assert.deepStrictEqual(order, ["a", "c", "b"]);
  },
  "the total counts every match"() {
    assert.strictEqual(app.queryListings(HOMES, new URLSearchParams("")).total, 3);
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try { fn(); console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message}`); }
}
process.exit(failed ? 1 : 0);
```

- [ ] **Step 2: Register the suite with pytest**

In `tests/test_frontend.py`, change the parametrize line to:

```python
@pytest.mark.parametrize("suite", ["app.test.mjs", "init.test.mjs", "filter.test.mjs"])
```

- [ ] **Step 3: Run test to verify it fails**

Run: `node tests/frontend/filter.test.mjs`
Expected: FAIL — `loadApp` throws because `matchesFilters` is not defined.

- [ ] **Step 4: Write the filter**

Add to `src/finddatbolig/static/app.js`, immediately after the `/* ---------- filters ---------- */` marker's existing content and before `function params()`:

```javascript
/* ---------- the filter, which used to be SQL ---------- */

/* Ranges, as [parameter, column]. A missing high end means the filter only
   sets a floor. */
const RANGE_FILTERS = [
  ["price_min", "price", 1], ["price_max", "price", -1],
  ["area_min", "housing_area", 1], ["area_max", "housing_area", -1],
  ["lot_min", "lot_area", 1], ["lot_max", "lot_area", -1],
  ["rooms_min", "rooms", 1], ["rooms_max", "rooms", -1],
  ["year_min", "year_built", 1], ["year_max", "year_built", -1],
  ["ppa_min", "price_per_area", 1], ["ppa_max", "price_per_area", -1],
  ["expense_min", "monthly_expense", 1], ["expense_max", "monthly_expense", -1],
  ["dom_min", "days_on_market", 1], ["dom_max", "days_on_market", -1],
  /* The motorway slider runs the other way round to everything else: it sets
     a minimum, because a motorway is a thing to be far from. */
  ["motorway_min", "dist_motorway_m", 1],
];

const TRANSIT_COLUMNS = [
  ["dist_s_train_m", "s_train_max"],
  ["dist_metro_m", "metro_max"],
  ["dist_letbane_m", "letbane_max"],
  ["dist_regional_m", "regional_max"],
];

const BOOLEAN_FILTERS = [["balcony", "has_balcony"], ["elevator", "has_elevator"],
                         ["terrace", "has_terrace"]];

/* Every key the sort accepts. The table's clickable headers are derived from
   this below rather than listed again - two lists that have to agree is the
   thing this whole change is getting rid of. */
const SORTABLE_KEYS = new Set([
  "price", "price_per_area", "housing_area", "lot_area", "rooms", "year_built",
  "days_on_market", "monthly_expense", "dist_s_train_m", "dist_metro_m",
  "dist_letbane_m", "dist_regional_m", "dist_motorway_m",
]);

function matchesFilters(l, p) {
  for (const [key, column, sign] of RANGE_FILTERS) {
    const limit = asNumber(p.get(key));
    if (limit == null) continue;
    const value = asNumber(l[column]);
    // SQL compares NULL to nothing, so a home with no value never matched.
    if (value == null) return false;
    if (sign > 0 ? value < limit : value > limit) return false;
  }

  /* The public transport ceilings are alternatives, not requirements: a home
     300 m from a Metro is well connected whether or not it is also near an
     S-train. Requiring all of them at once would only ever match the few
     interchanges. One slider sets the same ceiling on every system; the
     per-system parameters override it, so older links keep their meaning. */
  const general = asNumber(p.get("transit_max"));
  const ceilings = TRANSIT_COLUMNS
    .map(([column, key]) => [column, asNumber(p.get(key)) ?? general])
    .filter(([, limit]) => limit != null);
  if (ceilings.length) {
    const near = ceilings.some(([column, limit]) => {
      const d = asNumber(l[column]);
      return d != null && d <= limit;
    });
    if (!near) return false;
  }

  for (const [key, column] of [["types", "address_type"],
                               ["municipalities", "municipality_slug"]]) {
    const chosen = p.getAll(key).filter(v => v !== "");
    if (chosen.length && !chosen.includes(l[column])) return false;
  }

  /* Energy is filtered by step, not by the exact label: A2010, A2015, A2020
     and the older A1 are one green on the scale and one chip in the list, so
     asking for A has to find all of them. */
  const energy = p.getAll("energy").filter(v => v !== "");
  if (energy.length && !energy.includes(energyStep(l.energy_label))) return false;

  for (const [key, column] of BOOLEAN_FILTERS) {
    if (p.get(key) === "true" && l[column] !== 1) return false;
  }

  if (p.get("price_drop") === "true" && !(asNumber(l.price_change_pct) < 0)) {
    return false;
  }

  /* The shortlist sends an empty value when nothing is starred. Falling
     through to "no filter" would show the whole region as your favourites. */
  if (p.has("ids") && !p.getAll("ids").includes(l.case_id)) return false;

  const q = (p.get("q") || "").trim().toLowerCase();
  if (q) {
    const haystack = [l.address, l.city, l.title].filter(Boolean).join(" ").toLowerCase();
    if (!haystack.includes(q)) return false;
  }

  return true;
}

/* "ORDER BY col IS NULL, col" - a home with no year built is not a home built
   in year zero, so it sorts last whichever way round the column runs. */
function sortListings(listings, sort, desc) {
  const key = SORTABLE_KEYS.has(sort) ? sort : "price";
  const direction = desc ? -1 : 1;
  return listings.slice().sort((x, y) => {
    const a = asNumber(x[key]), b = asNumber(y[key]);
    if (a == null && b == null) return 0;
    if (a == null) return 1;
    if (b == null) return -1;
    return (a - b) * direction;
  });
}

function queryListings(all, p) {
  const matched = all.filter(l => matchesFilters(l, p));
  return {
    total: matched.length,
    listings: sortListings(matched, p.get("sort"), p.get("desc") === "true"),
  };
}
```

`energyStep` and `asNumber` are already defined near the top of the file, above this point — do not redefine them.

- [ ] **Step 5: Fold the table's sortable-column list into the new one**

`app.js:761` already has a `SORTABLE_COLUMNS` set — the same list minus the two
keys that are not table columns. Leaving both is two lists that have to agree.
Replace it, at its existing position:

```javascript
/* Which headers are clickable: the sortable keys that are actually columns.
   The rest stay plain rather than looking clickable and doing nothing. */
const SORTABLE_COLUMNS = new Set(
  COLUMNS.map(c => c[0]).filter(key => SORTABLE_KEYS.has(key))
);
```

This is behaviour-preserving: `COLUMNS` carries no `monthly_expense` or
`dist_motorway_m`, so the intersection is exactly the set being replaced.
`COLUMNS` is declared above it and `SORTABLE_KEYS` far above that, so the
evaluation order holds — which `init.test.mjs` will confirm, since a reference
used before it exists is precisely what that suite catches.

- [ ] **Step 6: Run the test to verify it passes**

Run: `node tests/frontend/filter.test.mjs`
Expected: every line `ok`, exit 0 (18 checks)

- [ ] **Step 7: Run the whole suite and commit**

```bash
uv run pytest
git add -A src tests
git commit -m "Port the filter from SQL to JavaScript

Same predicates, same three rules that need reading twice: transit ceilings
are an OR group, the motorway slider is a floor, and the energy A step
covers A1 through A2020. web.py's tests came across with them - the
behaviour did not change, only the language it is written in.

SQL compared NULL to nothing, so a home with no value never matched a range
filter. Kept, because a home with no lot size is not a home with no lot."
```

---

### Task 5: Port the proximal-bus lookup to JavaScript

**Files:**
- Modify: `src/finddatbolig/static/app.js`
- Create: `tests/frontend/buses.test.mjs`
- Modify: `tests/test_frontend.py` (add the suite)

**Interfaces:**
- Consumes: `data/geo/bus.geojson` from Task 2's build output.
- Produces:
  - `pointSegmentDistanceM(lat, lon, alat, alon, blat, blon) -> number`
  - `routesNear(routes, lat, lon, radiusM) -> {type, features}` where `routes` is a parsed FeatureCollection; features come back nearest-first with `properties.distance_m` set
  - `state.busRoutes` — the lazily fetched collection, `null` until the first lookup

- [ ] **Step 1: Write the failing test**

Create `tests/frontend/buses.test.mjs`:

```javascript
/* The "which buses pass near here" lookup, which used to be buses.py.
 *
 * Drawing all 222 routes at once is unreadable, so the map draws the ones
 * within 500 m of the selected home. That measurement is the whole feature.
 */
import assert from "assert";
import { loadApp } from "./harness.mjs";

const app = loadApp(["pointSegmentDistanceM", "routesNear"]);

// A line running due east along 55.7N, and one a long way north of it.
const ROUTES = {
  type: "FeatureCollection",
  features: [
    { type: "Feature", properties: { ref: "5A" },
      geometry: { type: "MultiLineString",
                  coordinates: [[[12.50, 55.70], [12.60, 55.70]]] } },
    { type: "Feature", properties: { ref: "350S" },
      geometry: { type: "MultiLineString",
                  coordinates: [[[12.50, 55.80], [12.60, 55.80]]] } },
  ],
};

const tests = {
  "a point on the segment is no distance from it"() {
    assert.ok(app.pointSegmentDistanceM(55.70, 12.55, 55.70, 12.50, 55.70, 12.60) < 1);
  },
  "the measurement is to the segment, not to its ends"() {
    // Directly north of the middle of the line: about 111 m per 0.001 degree.
    const d = app.pointSegmentDistanceM(55.701, 12.55, 55.70, 12.50, 55.70, 12.60);
    assert.ok(Math.abs(d - 111) < 5, `expected about 111 m, got ${d}`);
  },
  "past the end of a segment it measures to the end"() {
    // East of where the line stops, so the nearest point is the endpoint.
    const d = app.pointSegmentDistanceM(55.70, 12.61, 55.70, 12.50, 55.70, 12.60);
    assert.ok(d > 500 && d < 700, `expected roughly 630 m, got ${d}`);
  },
  "only the routes within the radius come back"() {
    const near = app.routesNear(ROUTES, 55.7005, 12.55, 500);
    assert.deepStrictEqual(near.features.map(f => f.properties.ref), ["5A"]);
  },
  "routes come back nearest first, carrying their distance"() {
    const near = app.routesNear(ROUTES, 55.7005, 12.55, 20000);
    assert.deepStrictEqual(near.features.map(f => f.properties.ref), ["5A", "350S"]);
    const [first, second] = near.features;
    assert.ok(first.properties.distance_m < second.properties.distance_m);
    assert.strictEqual(typeof first.properties.distance_m, "number");
  },
  "measuring does not scribble on the loaded routes"() {
    // The collection is fetched once and reused for every home clicked after.
    app.routesNear(ROUTES, 55.7005, 12.55, 20000);
    assert.strictEqual(ROUTES.features[0].properties.distance_m, undefined);
  },
  "nothing near anywhere is an empty collection, not a crash"() {
    const near = app.routesNear(ROUTES, 54.0, 10.0, 500);
    assert.strictEqual(near.type, "FeatureCollection");
    assert.deepStrictEqual(near.features, []);
  },
  "a LineString route measures the same as a MultiLineString one"() {
    const flat = { type: "FeatureCollection", features: [
      { type: "Feature", properties: { ref: "1A" },
        geometry: { type: "LineString", coordinates: [[12.50, 55.70], [12.60, 55.70]] } },
    ]};
    assert.strictEqual(app.routesNear(flat, 55.7005, 12.55, 500).features.length, 1);
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try { fn(); console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message}`); }
}
process.exit(failed ? 1 : 0);
```

- [ ] **Step 2: Register the suite**

In `tests/test_frontend.py`:

```python
@pytest.mark.parametrize(
    "suite", ["app.test.mjs", "init.test.mjs", "filter.test.mjs", "buses.test.mjs"]
)
```

- [ ] **Step 3: Run test to verify it fails**

Run: `node tests/frontend/buses.test.mjs`
Expected: FAIL — `pointSegmentDistanceM` is not defined.

- [ ] **Step 4: Write the port**

In `src/finddatbolig/static/app.js`, replace the `/* ---------- proximal bus routes ---------- */` section's `showBusesNear` with the following, keeping `clearBuses` and `BUS_RADIUS_M` as they are:

```javascript
const M_PER_DEG_LAT = 111320.0;

/* Distance from a point to a line segment, in metres. Works in a local flat
   projection around the point, accurate to well under a metre over the few
   kilometres this ever measures. A degree of longitude is only about 56% of a
   degree of latitude at Copenhagen's 55.7N, which is what the cosine is for. */
function pointSegmentDistanceM(lat, lon, alat, alon, blat, blon) {
  const mx = M_PER_DEG_LAT * Math.cos(lat * Math.PI / 180);
  const ax = (alon - lon) * mx, ay = (alat - lat) * M_PER_DEG_LAT;
  const bx = (blon - lon) * mx, by = (blat - lat) * M_PER_DEG_LAT;

  const dx = bx - ax, dy = by - ay;
  if (dx === 0 && dy === 0) return Math.hypot(ax, ay);
  // Project the point onto the segment, clamped to its ends.
  const t = Math.max(0, Math.min(1,
    ((0 - ax) * dx + (0 - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(ax + t * dx, ay + t * dy);
}

function routeSegments(feature) {
  const geom = feature.geometry || {};
  const lines = geom.type === "LineString"
    ? [geom.coordinates]
    : (geom.coordinates || []);
  const segments = [];
  for (const line of lines) {
    for (let i = 0; i + 1 < line.length; i++) {
      segments.push([line[i][1], line[i][0], line[i + 1][1], line[i + 1][0]]);
    }
  }
  return segments;
}

/* Every route with a stretch within `radiusM` of a point, nearest first and
   carrying the measured distance, so the map can label "5A - 120 m away". */
function routesNear(routes, lat, lon, radiusM) {
  // Cheap bounding-box reject before doing the real distance maths.
  const deg = radiusM / M_PER_DEG_LAT * 1.5;
  const hits = [];

  for (const feature of (routes.features || [])) {
    let best = null;
    for (const [alat, alon, blat, blon] of routeSegments(feature)) {
      if (Math.min(alat, blat) - deg > lat || Math.max(alat, blat) + deg < lat
          || Math.min(alon, blon) - deg * 1.8 > lon
          || Math.max(alon, blon) + deg * 1.8 < lon) continue;
      const d = pointSegmentDistanceM(lat, lon, alat, alon, blat, blon);
      if (best === null || d < best) best = d;
    }
    if (best !== null && best <= radiusM) {
      // A copy: the collection is fetched once and reused for every home
      // clicked after this one, so the distance must not stick to it.
      hits.push([best, {
        ...feature,
        properties: { ...feature.properties, distance_m: Math.round(best) },
      }]);
    }
  }

  hits.sort((x, y) => x[0] - y[0]);
  return { type: "FeatureCollection", features: hits.map(h => h[1]) };
}

async function showBusesNear(lat, lon) {
  const radius = BUS_RADIUS_M;
  const box = document.getElementById("bus-result");
  box.hidden = false;
  box.innerHTML = `<div class="bus-row">Looking…</div>`;

  // 112 KB gzipped, fetched on the first bus question and kept for the rest.
  if (!state.busRoutes) state.busRoutes = await fetchJson("data/geo/bus.geojson");
  if (!state.busRoutes) {
    box.innerHTML = `<div class="bus-row">Could not load routes.</div>`;
    return;
  }

  const geo = routesNear(state.busRoutes, lat, lon, radius);

  if (state.busLayer) map.removeLayer(state.busLayer);
  state.busLayer = L.geoJSON(geo, {
    style: { color: BUS_YELLOW, weight: 3.5, opacity: 0.95, lineCap: "round" },
  }).addTo(map);

  if (!geo.features.length) {
    box.innerHTML = `<div class="bus-row">No bus routes within ${metres(radius)}.</div>`;
    return;
  }
  box.innerHTML = geo.features.map(f =>
    `<div class="bus-row"><span class="bus-badge">${f.properties.ref}</span>
     <span>${metres(f.properties.distance_m)}</span></div>`
  ).join("");
}
```

Add `busRoutes: null,` to the `state` object near the top of the file, beside `busLayer: null`.

- [ ] **Step 5: Run the test to verify it passes**

Run: `node tests/frontend/buses.test.mjs`
Expected: every line `ok`, exit 0 (8 checks)

- [ ] **Step 6: Run the suite and commit**

```bash
uv run pytest
git add -A src tests
git commit -m "Port the proximal-bus lookup to the browser

buses.py measured against every route on every click; the browser fetches
the layer once (112 KB gzipped) and every click after that is free.

routesNear copies the feature before attaching distance_m, because the
collection is now kept between clicks rather than reloaded from disk."
```

---

### Task 6: Wire the front end to the static files

**Files:**
- Modify: `src/finddatbolig/static/app.js` (`init`, `load`, `explainEmptyResult`, `showDetail`, `loadSystems`, `loadStations`, `loadHousingAreas`)
- Modify: `tests/frontend/init.test.mjs`

**Interfaces:**
- Consumes: `queryListings` (Task 4), `showBusesNear` (Task 5), the `site/data/*` tree (Task 2).
- Produces: `state.all` — every listing, loaded once at startup.

- [ ] **Step 1: Update the startup test to expect static files**

In `tests/frontend/init.test.mjs`, replace the `globalThis.fetch` stub and the `checks` object:

```javascript
const asked = [];
globalThis.fetch = async (url) => {
  asked.push(String(url).split("?")[0]);
  const u = String(url);
  const body =
    u.includes("data/meta.json")
      ? { types: [], municipalities: [], energy: [], bounds: { total: 0 },
          view_bbox: [55.45, 11.95, 56.06, 12.75] }
      : u.includes("data/listings.json")
      ? [{ case_id: "a", lat: 55.7, lon: 12.5, price: 1 }]
      : u.includes("data/stations.json") ? []
      : u.includes("data/geo") ? { type: "FeatureCollection", features: [] }
      : {};
  return { ok: true, status: 200, json: async () => body };
};
```

```javascript
const checks = {
  "it asks for the homes once, as a file"() {
    assert.ok(asked.includes("data/listings.json"),
      `never fetched data/listings.json; asked for ${JSON.stringify(asked)}`);
  },
  "it asks for nothing under /api"() {
    // There is no server to answer. An absolute path would also 404 on
    // Pages, which serves the site from /FindDatBolig/, not from /.
    const server = asked.filter((u) => u.includes("/api") || u.startsWith("/"));
    assert.deepStrictEqual(server, [],
      `still asking a server for ${JSON.stringify(server)}`);
  },
  "it builds one toggle per transit system"() {
    const buttons = appended.filter((n) => n.tagName === "BUTTON");
    assert.ok(buttons.length >= 5,
      `expected at least 5 system toggles, built ${buttons.length}`);
  },
  "it loads every system layer"() {
    for (const layer of ["s_train", "metro", "regional", "letbane", "motorway"]) {
      assert.ok(asked.includes(`data/geo/${layer}.geojson`), `never fetched ${layer}`);
    }
  },
};
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node tests/frontend/init.test.mjs`
Expected: FAIL — "never fetched data/listings.json" and "still asking a server for [/api/...]".

- [ ] **Step 3: Load everything once at startup**

In `app.js`, add `all: [],` to the `state` object. Then in `init()`, replace the first line:

```javascript
async function init() {
  const meta = await fetchJson("data/meta.json") || { bounds: {}, types: [],
    municipalities: [], energy: [] };
  state.all = await fetchJson("data/listings.json") || [];
```

- [ ] **Step 4: Make `load()` a local query**

Replace the body of `load()` between `document.body.classList.add("busy")` and `drawHouses()`:

```javascript
  const data = queryListings(state.all, apiParams());
  document.body.classList.remove("busy");

  state.listings = data.listings;
  count.textContent = `${num(data.total)} homes`;
```

Delete the `if (!data) { ... }` block — there is no request left to fail. The
`Searching…` text and the `busy` class stay: filtering 7,000 homes is fast but
not instantaneous, and the class is what dims the list while it happens.

- [ ] **Step 5: Make the empty-result diagnosis local**

Replace the `results` computation inside `explainEmptyResult`:

```javascript
  const results = active.map(f => {
    const p = apiParams();
    f.keys.forEach(k => p.delete(k));
    return { filter: f, total: queryListings(state.all, p).total };
  });
```

Drop the `async`/`await` from that function and from its call site in `load()`
(`else explainEmptyResult();`). Also update its no-filters message, which
still tells you to run a command:

```javascript
    setStatus("No homes in the database yet.");
```

- [ ] **Step 6: Serve the detail panel from memory**

Replace the first line of `showDetail`:

```javascript
function showDetail(caseId) {
  const l = state.all.find(x => x.case_id === caseId);
  if (!l) return;
```

Drop the `async` keyword. Its callers (`step`, the marker `onclick`, the table
row `onclick`) do not await it, so nothing else changes.

- [ ] **Step 7: Point the layer loaders at the files**

Three one-line URL changes:

```javascript
const geo = await fetchJson(`data/geo/${system.id}.geojson`);      // loadSystems
const rings = await fetchJson("data/geo/ring.geojson");            // loadSystems
const stations = await fetchJson("data/stations.json");            // loadStations
const geo = await fetchJson("data/geo/housing_areas.geojson");     // loadHousingAreas
```

- [ ] **Step 8: Run the tests to verify they pass**

Run: `uv run pytest tests/test_frontend.py -v`
Expected: PASS — all four suites.

- [ ] **Step 9: Look at the real thing**

```bash
uv run fdb build
uv run python -m http.server 8000 --directory site
```

Open `http://127.0.0.1:8000`. Check by hand: homes draw on the map; a price
filter changes the count; the table sorts; clicking a home opens the panel
with its nearest stations; the bus routes appear under it; the five system
toggles draw their lines; setting an impossible filter offers something to
relax. Nothing in the browser console.

- [ ] **Step 10: Commit**

```bash
git add -A src tests
git commit -m "Read the site from files instead of from a server

Every listing arrives once at startup - 1 MB gzipped - and every filter,
sort and count after that is local. The empty-result diagnosis stops firing
a dozen parallel requests to ask what would happen without each filter and
just runs the predicate a dozen times.

URLs are relative because Pages serves this from /FindDatBolig/, not from /."
```

---

### Task 7: Delete the server

**Files:**
- Delete: `src/finddatbolig/web.py`, `src/finddatbolig/buses.py`, `tests/test_web.py`
- Modify: `src/finddatbolig/cli.py` (`cmd_serve`)
- Modify: `pyproject.toml`
- Modify: `tests/conftest.py`

**Interfaces:**
- Consumes: everything from Tasks 2, 4, 5, 6 — this task only removes what they replaced.
- Produces: `fdb serve --host --port` serving `site/` over stdlib `http.server`.

- [ ] **Step 1: Write the failing test**

Add to `tests/test_build.py`:

```python
def test_serving_needs_no_web_framework():
    """The API is gone; what is left is handing over files. A web framework
    to do that would be a dependency earning nothing."""
    import tomllib
    from pathlib import Path

    root = Path(__file__).resolve().parents[1]
    deps = tomllib.loads(
        (root / "pyproject.toml").read_text(encoding="utf-8")
    )["project"]["dependencies"]

    assert not [d for d in deps if "fastapi" in d or "uvicorn" in d]
```

- [ ] **Step 2: Run test to verify it fails**

Run: `uv run pytest tests/test_build.py -k framework -v`
Expected: FAIL — `fastapi>=0.141.1` and `uvicorn[standard]>=0.52.4` are still listed.

- [ ] **Step 3: Delete the server**

```bash
git rm src/finddatbolig/web.py src/finddatbolig/buses.py tests/test_web.py
```

- [ ] **Step 4: Serve on the standard library**

In `src/finddatbolig/cli.py`, replace `cmd_serve` entirely:

```python
def cmd_serve(args) -> int:
    """Hand over the built site. A preview harness, not an application server.

    Nothing runs at request time here or on Pages - the difference between
    this and production is which process is reading the files off disk.
    """
    import functools
    import http.server

    if not (args.directory / "index.html").exists():
        print(f"nothing built at {args.directory} - run: uv run fdb build",
              file=sys.stderr)
        return 1

    handler = functools.partial(
        http.server.SimpleHTTPRequestHandler, directory=str(args.directory)
    )
    server = http.server.ThreadingHTTPServer((args.host, args.port), handler)
    print(f"http://{args.host}:{args.port}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print()
    return 0
```

and replace its parser (dropping `--reload`, which has nothing left to reload):

```python
    p = sub.add_parser("serve", help="preview the built site")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=8000)
    p.add_argument("--directory", type=Path, default=Path("site"))
    p.set_defaults(func=cmd_serve)
```

- [ ] **Step 5: Drop the dependencies**

In `pyproject.toml`, the `dependencies` list becomes:

```toml
dependencies = [
    "httpx>=0.28.1",
]
```

Leave `[dependency-groups] dev` alone — `httpx` there is harmless duplication and `pytest` is still needed.

Then:

```bash
uv sync
```

- [ ] **Step 6: Tidy the fixture comment**

In `tests/conftest.py`, the `conn` fixture's comment explains a `check_same_thread` argument that existed for the FastAPI test client. Replace those two lines with:

```python
    c = sqlite3.connect(":memory:")
```

- [ ] **Step 7: Run everything and check the app still starts**

```bash
uv run pytest -v
uv run fdb build && uv run fdb serve
```

Expected: all tests pass; the site loads at `http://127.0.0.1:8000`.

- [ ] **Step 8: Commit**

```bash
git add -A
git commit -m "Delete the server

web.py ran SQL over 7,000 rows and shipped the answer to a browser that can
hold all 7,000 in 8 MB of memory. Once the filter moved, what was left was
handing over three files, which the standard library does.

fastapi and uvicorn go with it. buses.py is now routesNear in app.js, and
test_web.py's cases are in tests/frontend/filter.test.mjs."
```

---

### Task 8: The weekly workflow

**Files:**
- Create: `.github/workflows/deploy.yml`

**Interfaces:**
- Consumes: `fdb ingest --seed-from`, `fdb build --guard-against` (Tasks 2 and 3).
- Produces: a deployment at `https://marcrulo.github.io/FindDatBolig/`.

- [ ] **Step 1: Write the workflow**

Create `.github/workflows/deploy.yml`:

```yaml
# Scrape Boligsiden and republish the site.
#
# actions/deploy-pages uploads the build straight to Pages, so no data ever
# enters a commit: a gh-pages branch would have committed a megabyte a week
# forever. The only state that has to survive between runs is first_seen_at,
# and the previous deployment carries it - the site is its own database.
name: Update listings and deploy

on:
  schedule:
    - cron: "0 4 * * 1"   # Mondays, 04:00 UTC
  workflow_dispatch:
  push:
    branches: [master]

permissions:
  contents: read
  pages: write
  id-token: write

# A manual run and the cron must not deploy over each other. Let the running
# one finish: it is a scrape, and cancelling it wastes Boligsiden's bandwidth
# as well as ours.
concurrency:
  group: pages
  cancel-in-progress: false

jobs:
  deploy:
    runs-on: ubuntu-latest
    environment:
      name: github-pages
      url: ${{ steps.deployment.outputs.page_url }}
    steps:
      - uses: actions/checkout@v4

      - uses: astral-sh/setup-uv@v5
        with:
          enable-cache: true

      - run: uv sync --frozen

      # The live site is the only record of when each home first appeared.
      # A 404 is the first deployment, which correctly calls everything new.
      - name: Fetch the previous deployment
        run: |
          curl -fsSL --retry 3 \
            https://marcrulo.github.io/FindDatBolig/data/listings.json \
            -o prev.json || echo "no previous deployment; starting fresh"

      - name: Scrape Boligsiden
        run: uv run fdb ingest --seed-from prev.json

      # Refuses to write if the scrape came back under half the previous one.
      - name: Build the site
        run: uv run fdb build --out site --guard-against prev.json

      - uses: actions/configure-pages@v5
      - uses: actions/upload-pages-artifact@v3
        with:
          path: site
      - uses: actions/deploy-pages@v4
        id: deployment
```

- [ ] **Step 2: Verify the workflow parses**

Run: `uv run python -c "import tomllib" && python3 -c "
import sys, pathlib
try:
    import yaml
except ImportError:
    sys.exit('skip: pyyaml not installed, rely on GitHub to validate')
yaml.safe_load(pathlib.Path('.github/workflows/deploy.yml').read_text())
print('workflow parses')
"`

Expected: `workflow parses`, or the skip message.

- [ ] **Step 3: Commit and enable Pages**

```bash
git add .github
git commit -m "Deploy weekly from a GitHub Action

deploy-pages uploads the build as an artifact rather than committing to a
branch, so git history stays flat however long this runs. The previous
deployment is fetched first: it carries first_seen_at, which is the only
state that has to survive between runs."
git push
```

Then set Pages to build from Actions:

```bash
gh api -X POST repos/Marcrulo/FindDatBolig/pages \
  -f 'build_type=workflow' || \
gh api -X PUT repos/Marcrulo/FindDatBolig/pages -f 'build_type=workflow'
```

(Or in the browser: Settings → Pages → Source → GitHub Actions.)

- [ ] **Step 4: Run it and watch**

```bash
gh workflow run "Update listings and deploy"
gh run watch
```

Expected: the scrape reports roughly 8,000 listings across 32 municipalities and the deploy step prints the page URL.

**If the scrape returns almost nothing or the step fails on HTTP errors,**
Boligsiden is treating GitHub's IP ranges differently from a home connection.
That is the one risk the spec named and cannot be designed around from here:
report it rather than working around it silently. The guard means the site is
not damaged — there simply is no first deployment yet.

- [ ] **Step 5: Check the deployed site**

Open `https://marcrulo.github.io/FindDatBolig/`. Verify the same list as Task 6
Step 9, plus: the browser's network tab shows `listings.json` arriving
gzipped at around 1 MB, and no request 404s.

---

### Task 9: Rewrite the README

The README's first paragraph is now false: "Nothing is hosted, nothing is shared" describes the app this stopped being.

**Files:**
- Modify: `README.md`

- [ ] **Step 1: Replace the opening and the running instructions**

Replace everything from the title down to the end of the "Running it" section with:

````markdown
# FindDatBolig

A map of houses for sale around Copenhagen, with the transit network drawn on
top of it. It is a static site: a scraper fills a SQLite file, a build step
turns that into a directory of JSON, and the browser does the rest.

**[marcrulo.github.io/FindDatBolig](https://marcrulo.github.io/FindDatBolig/)** —
rebuilt every Monday by a GitHub Action.

## Running it

```bash
uv sync

uv run fdb ingest     # scrape listings from Boligsiden (a few minutes)
uv run fdb build      # assemble site/
uv run fdb serve      # then open http://127.0.0.1:8000
```

`fdb ingest` upserts, so it is safe to run as often as you like.

The transit layers in `assets/` are committed, because rebuilding them needs a
51 MB GTFS download and an Overpass query that throttles by IP — neither of
which belongs on a weekly cron. `uv run fdb geo` rebuilds them when the network
itself changes, which is close to never. If the motorway layer fails, Overpass
is rate-limiting you; everything else will have built anyway, and
`fdb geo --skip-motorways` avoids Overpass entirely.

`uv run fdb status` says what is currently in the database.
````

- [ ] **Step 2: Rewrite the Layout table**

Replace the table under "## Layout" with:

```markdown
| Path | What it does |
|------|--------------|
| `src/finddatbolig/ingest.py` | Boligsiden scraper and the case → row mapping |
| `src/finddatbolig/gtfs.py` | Transit layers and stations, from the GTFS feed |
| `src/finddatbolig/geo.py` | The motorway layer, from OpenStreetMap |
| `src/finddatbolig/distances.py` | Transit proximity, precomputed at ingest time |
| `src/finddatbolig/build.py` | Assembles `site/` — every payload as a static file |
| `src/finddatbolig/static/` | The front end, which is the whole application |
| `assets/` | Transit layers and stations, committed because they never change |
| `data/` | SQLite file, git-ignored |
| `site/` | The built site, git-ignored |
```

- [ ] **Step 3: Replace the "A note on use" section**

```markdown
## A note on use

This is a personal, non-commercial tool. It reads a public API at a polite
rate and links back to each agent rather than republishing anything: the site
carries prices and addresses because that is what a map of houses for sale is,
and every home links to the agent's own page for the rest.

The published site is public — GitHub Pages has no access control below an
Enterprise plan — but unlisted.
```

- [ ] **Step 4: Fix the two stale sentences elsewhere**

In the "What you can filter on" section, the sentence beginning "Those drive the
distance sliders" is still true. In "Working through the results", replace
"the app asks the server what the result would be without each filter in turn"
with "the app tries the search again without each filter in turn".

In "Where the data comes from", the Transit bullet's "One 51 MB zip" stays, but
add to the end of that bullet: "Downloaded by `fdb geo` and never in CI; the
built layers are committed instead."

- [ ] **Step 5: Read it through**

Run: `uv run python -c "print(open('README.md').read())" | head -60`

Check that nothing still describes an API, a server, or a purely local tool.

- [ ] **Step 6: Commit**

```bash
git add README.md
git commit -m "The README described the app this stopped being

'Nothing is hosted, nothing is shared' was the first thing it said, and it
is now the opposite of true."
git push
```

---

## Done when

- `uv run pytest` passes, including four Node suites.
- `uv run fdb build && uv run fdb serve` gives a working app at `127.0.0.1:8000`.
- `https://marcrulo.github.io/FindDatBolig/` serves the same app.
- `git log --stat` shows no commit carrying listing data.
- The workflow's next Monday run redeploys without being touched.
