"""Fetch for-sale listings from Boligsiden into the local database.

Boligsiden's search API is undocumented but open: no key, no auth. We page
through it one municipality at a time (the `municipalities` parameter only
accepts one slug per occurrence) and upsert every case we see.
"""

from __future__ import annotations

import json
import re
import sqlite3
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Iterator

import httpx

from .config import MUNICIPALITIES

API = "https://api.boligsiden.dk/search/cases"
PAGE_SIZE = 500
USER_AGENT = "FindDatBolig/0.1 (personal, non-commercial)"
# Boligsiden's "go to the agent" link, which forwards to the agent's own page.
# The search API stopped carrying caseUrl in November 2026, so this is how a
# home reaches its agent now.
AGENT_REDIRECT = "https://www.boligsiden.dk/viderestilling/{}"


def _get(obj: Any, *path: str, default: Any = None) -> Any:
    """Walk a chain of dict keys, returning `default` at the first miss."""
    for key in path:
        if not isinstance(obj, dict):
            return default
        obj = obj.get(key)
        if obj is None:
            return default
    return obj


def _first_image(case: dict) -> str | None:
    sources = _get(case, "defaultImage", "imageSources", default=[]) or []
    # The API returns several sizes; the middle one is a reasonable thumbnail.
    urls = [s.get("url") for s in sources if s.get("url")]
    if not urls:
        return None
    return urls[len(urls) // 2]


# What the building register calls the two things people park in. BBR names
# are a fixed vocabulary, so these are exact matches rather than a search:
# "Fritliggende overdækning" is a canopy and not either of them.
BBR_GARAGE = "Garage"
BBR_CARPORT = "Carport"


def _registered(case: dict, name: str) -> int | None:
    """Whether the building register lists a `name` at this address.

    None where there is no register to read - a fifth of the flats and most
    of the bare plots. Storing 0 there would be a claim that somebody checked
    and found nothing, and the difference matters: the register is the whole
    reason to prefer this to reading the sales text, so it should not answer
    where it has nothing to say.
    """
    buildings = _get(case, "address", "buildings")
    if not buildings:
        return None
    return int(any((b.get("buildingName") or "") == name for b in buildings))


def _agent_redirect(case_id: str | None) -> str | None:
    return AGENT_REDIRECT.format(case_id) if case_id else None


# The agent's own listing address, built from its case number at the agent
# (`providerCaseID`) - the address the API's caseUrl used to give. Each chain
# writes that number its own way; checked against 6,900 homes scraped while
# the API still had caseUrl, these rebuild all but a handful. Boligsiden's
# redirect is no substitute for scripts: Cloudflare stops anything but a
# browser at it. Several patterns per chain, tried in order.
AGENT_URLS: list[tuple[str, re.Pattern, str]] = [
    (chain, re.compile(pattern), url)
    for chain, pattern, url in [
        ("EDC", r"(\d+)", "https://www.edc.dk/sag/?sagsnr={0}"),
        ("danbolig", r"(\d{10})(\d{3})dan",
         "https://www.danbolig.dk?propertyid={0}&brokerid={1}"),
        # <office minus its first two digits><case, 7><office, 6>nyb
        ("Nybolig", r"\d{4}(\d{7})(\d{6})nyb",
         "https://www.nybolig.dk/services/redirect/case/N{1}/N{1}{0}"),
        ("Nybolig", r"([^_]+)_(\d{6})",
         "https://www.nybolig.dk/services/redirect/case/N{1}/{0}"),
        ("Estate", r"\d{4}(\d{7})(\d{6})est",
         "https://www.estate.dk/services/redirect/case/N{1}/N{1}{0}"),
        ("LokalBolig", r"(\d{2}-X\d{7})\d+lok", "https://www.lokalbolig.dk/?sag={0}"),
        # <sagsnr>(<office>), or a bare sagsnr whose first three digits are the office
        ("RealMæglerne", r"([^()]+)\((\d+)\)",
         "https://www.realmaeglerne.dk/301-redirect/?mgl=R{1}&sagsnr={0}"),
        ("RealMæglerne", r"((\d{3})[\w-]*)",
         "https://www.realmaeglerne.dk/301-redirect/?mgl=R{1}&sagsnr={0}"),
        ("home", r"(\d{10})\d*(?:hom)?", "https://home.dk/sag/{0}"),
    ]
]


def agent_url(chain: str | None, provider_case_id: str | None) -> str | None:
    """The agent's own address for a case, or None for a chain or a case
    number of no known shape."""
    if not chain or not provider_case_id:
        return None
    for name, pattern, url in AGENT_URLS:
        if name == chain:
            m = pattern.fullmatch(provider_case_id)
            if m:
                return url.format(*m.groups())
    return None


def flatten(case: dict) -> dict:
    """Turn one Boligsiden case into a flat row matching the listings table."""
    addr = case.get("address") or {}
    road = _get(addr, "road", "name") or addr.get("roadName")
    number = addr.get("houseNumber")
    full_address = " ".join(p for p in (road, number) if p)

    return {
        "case_id": case.get("caseID"),
        "slug": case.get("slug"),
        "case_url": case.get("caseUrl")
        or agent_url(_get(case, "realtor", "realtorBranch", "name"),
                     case.get("providerCaseID"))
        or _agent_redirect(case.get("caseID")),
        "address": full_address or None,
        "road_name": road,
        "house_number": number,
        "zip_code": addr.get("zipCode"),
        "city": addr.get("cityName") or _get(addr, "city", "name"),
        "municipality": _get(addr, "municipality", "name"),
        "municipality_slug": _get(addr, "municipality", "slug"),
        "lat": _get(case, "coordinates", "lat") or _get(addr, "coordinates", "lat"),
        "lon": _get(case, "coordinates", "lon") or _get(addr, "coordinates", "lon"),
        "address_type": case.get("addressType"),
        "price": case.get("priceCash") or case.get("casePrice"),
        "price_per_area": case.get("perAreaPrice"),
        "price_change_pct": case.get("priceChangePercentage"),
        "monthly_expense": case.get("monthlyExpense"),
        "down_payment": _get(case, "realEstate", "downPayment"),
        "gross_mortgage": _get(case, "realEstate", "grossMortgage"),
        "net_mortgage": _get(case, "realEstate", "netMortgage"),
        "latest_valuation": addr.get("latestValuation"),
        "housing_area": case.get("housingArea"),
        "lot_area": case.get("lotArea"),
        "basement_area": case.get("basementArea"),
        "rooms": case.get("numberOfRooms"),
        "floors": case.get("numberOfFloors"),
        "year_built": case.get("yearBuilt"),
        "energy_label": (case.get("energyLabel") or "").upper() or None,
        "has_balcony": int(bool(case.get("hasBalcony"))),
        "has_elevator": int(bool(case.get("hasElevator"))),
        "has_terrace": int(bool(case.get("hasTerrace"))),
        "has_garage": _registered(case, BBR_GARAGE),
        "has_carport": _registered(case, BBR_CARPORT),
        "days_on_market": case.get("daysOnMarket") or _get(case, "daysListed", "days"),
        "status": case.get("status"),
        "council_tax_pct": _get(addr, "municipality", "councilTaxPercentage"),
        "land_value_tax_pml": _get(addr, "municipality", "landValueTaxLevelPerThousand"),
        "title": case.get("descriptionTitle"),
        "description": case.get("descriptionBody"),
        "image_url": _first_image(case),
        "realtor": _get(case, "realtor", "name"),
        "realtor_chain": _get(case, "realtor", "realtorBranch", "name"),
        "raw": json.dumps(case, ensure_ascii=False),
    }


def fetch_municipality(
    client: httpx.Client, slug: str, delay: float = 0.5
) -> Iterator[dict]:
    """Yield every open case in one municipality, following pagination."""
    page = 1
    seen = 0
    while True:
        resp = client.get(
            API,
            params={"municipalities": slug, "per_page": PAGE_SIZE, "page": page},
            timeout=60,
        )
        resp.raise_for_status()
        payload = resp.json()
        cases = payload.get("cases") or []
        total = payload.get("totalHits", 0)
        if not cases:
            return
        yield from cases
        seen += len(cases)
        if seen >= total:
            return
        page += 1
        time.sleep(delay)


UPSERT_COLUMNS = [
    c
    for c in flatten({}).keys()
]


def backfill_buildings(conn: sqlite3.Connection) -> int:
    """Fill in has_garage / has_carport from the scrape already in `raw`.

    The register has arrived with every case since the first scrape and was
    kept, unread, in `raw`. So there is nothing to fetch: a database written
    before these columns existed can be brought up to date by re-reading what
    it already stores. Returns how many rows were written.
    """
    updates = []
    for case_id, raw in conn.execute(
        "SELECT case_id, raw FROM listings WHERE raw IS NOT NULL"
    ):
        try:
            case = json.loads(raw)
        except ValueError:
            continue
        garage = _registered(case, BBR_GARAGE)
        carport = _registered(case, BBR_CARPORT)
        if garage is None and carport is None:
            continue
        updates.append((garage, carport, case_id))

    conn.executemany(
        "UPDATE listings SET has_garage = ?, has_carport = ? WHERE case_id = ?",
        updates,
    )
    conn.commit()
    return len(updates)


def upsert(conn: sqlite3.Connection, rows: list[dict], now: str) -> tuple[int, int]:
    """Insert or update rows. Returns (new, updated) counts."""
    if not rows:
        return (0, 0)
    ids = [r["case_id"] for r in rows]
    existing = {
        r[0]
        for r in conn.execute(
            f"SELECT case_id FROM listings WHERE case_id IN ({','.join('?' * len(ids))})",
            ids,
        )
    }
    cols = UPSERT_COLUMNS + ["first_seen_at", "last_seen_at"]
    placeholders = ",".join("?" * len(cols))
    updates = ",".join(f"{c}=excluded.{c}" for c in UPSERT_COLUMNS + ["last_seen_at"])
    sql = (
        f"INSERT INTO listings ({','.join(cols)}) VALUES ({placeholders}) "
        f"ON CONFLICT(case_id) DO UPDATE SET {updates}"
    )
    conn.executemany(
        sql,
        [[r.get(c) for c in UPSERT_COLUMNS] + [now, now] for r in rows],
    )
    conn.commit()
    new = len([i for i in ids if i not in existing])
    return (new, len(rows) - new)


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
    except (ValueError, OSError):
        return 0

    # An error page or a JSON object parses fine and is not a list of homes.
    # Seeding nothing is the same answer as a missing file: every home is new.
    # Iterating it instead would raise AttributeError halfway through the job.
    if not isinstance(previous, list):
        return 0

    rows = [
        (l["case_id"], l["first_seen_at"])
        for l in previous
        if isinstance(l, dict) and l.get("case_id") and l.get("first_seen_at")
    ]
    conn.executemany(
        "INSERT OR IGNORE INTO listings (case_id, first_seen_at) VALUES (?, ?)",
        rows,
    )
    conn.commit()
    return len(rows)


def run(conn: sqlite3.Connection, municipalities: list[str] | None = None) -> dict:
    """Scrape every configured municipality into the database."""
    municipalities = municipalities or MUNICIPALITIES
    now = datetime.now(UTC).isoformat(timespec="seconds")
    totals = {"new": 0, "updated": 0, "skipped": 0}

    with httpx.Client(headers={"User-Agent": USER_AGENT}) as client:
        for slug in municipalities:
            rows = []
            for case in fetch_municipality(client, slug):
                row = flatten(case)
                # A listing with no coordinates cannot go on the map, which is
                # the whole point of this tool.
                if not row["case_id"] or row["lat"] is None or row["lon"] is None:
                    totals["skipped"] += 1
                    continue
                rows.append(row)
            new, updated = upsert(conn, rows, now)
            totals["new"] += new
            totals["updated"] += updated
            print(f"  {slug:<20} {len(rows):>5} listings ({new} new)")
    return totals
