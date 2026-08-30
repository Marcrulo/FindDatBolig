"""Thin Overpass API client with mirror fallback.

The main overpass-api.de endpoint frequently returns 504 under load, so we
try a couple of mirrors before giving up.
"""

from __future__ import annotations

import hashlib
import json
import time

import httpx

from .config import DATA_DIR

CACHE_DIR = DATA_DIR / "overpass-cache"

# Full-planet instances only. Regional mirrors such as overpass.osm.ch answer
# happily but hold no Danish data, which looks like an empty result rather
# than a wrong endpoint.
ENDPOINTS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
    # Last resort. It serves the same public OpenStreetMap data and is often
    # up when the others are throttling, but it is third-party infrastructure
    # we have no relationship with - only read-only geometry queries go here.
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
]


class OverpassError(RuntimeError):
    pass


# Which endpoint answered last. Mirrors go up and down independently, and when
# one is unreachable it costs a full timeout to discover that - so once we find
# a working one, ask it first for the rest of the run.
_preferred: str | None = None


def _ordered_endpoints() -> list[str]:
    if _preferred is None:
        return list(ENDPOINTS)
    return [_preferred] + [u for u in ENDPOINTS if u != _preferred]


def query(
    ql: str,
    timeout: float = 45.0,
    attempts: int = 4,
    cache: bool = True,
    allow_empty: bool = False,
) -> dict:
    """Run an Overpass QL query, trying each mirror in turn.

    The per-request timeout is deliberately short. A loaded Overpass instance
    holds the connection open and then fails anyway, so waiting minutes on the
    first mirror is worse than moving on to the next one quickly.

    By default a mirror answering HTTP 200 with zero elements is treated as a
    failure rather than an empty result, because mirrors running behind on
    replication do exactly this. Pass allow_empty for a query whose answer may
    legitimately be nothing - a map tile with no motorway in it, say - or it
    will be retried until the attempts run out and then reported as an error.
    """
    cached = CACHE_DIR / (hashlib.sha256(ql.encode()).hexdigest()[:16] + ".json")
    if cache and cached.exists():
        return json.loads(cached.read_text(encoding="utf-8"))

    global _preferred

    last: Exception | None = None
    for attempt in range(attempts):
        for url in _ordered_endpoints():
            try:
                resp = httpx.post(
                    url,
                    content=ql.encode("utf-8"),
                    headers={"Content-Type": "text/plain; charset=utf-8"},
                    timeout=timeout,
                )
                if resp.status_code != 200:
                    last = OverpassError(f"{url} returned HTTP {resp.status_code}")
                    continue
                payload = resp.json()
                if not payload.get("elements") and not allow_empty:
                    last = OverpassError(f"{url} returned no elements")
                    continue
                if cache:
                    # Overpass rate-limits hard. Keeping the raw response means
                    # a later step failing does not cost us the earlier ones.
                    CACHE_DIR.mkdir(parents=True, exist_ok=True)
                    cached.write_text(resp.text, encoding="utf-8")
                _preferred = url
                return payload
            except (httpx.HTTPError, ValueError) as exc:
                last = exc
                continue
        if attempt + 1 < attempts:
            # Overpass rejects with a dispatcher timeout when it is busy; that
            # clears on its own, so back off rather than give up.
            time.sleep(15 * (attempt + 1))
    raise OverpassError(
        f"all Overpass mirrors failed: {last}. Overpass rate-limits by IP; "
        "wait a few minutes and run `uv run fdb geo` again - anything that "
        "already downloaded is cached and will not be refetched."
    )
