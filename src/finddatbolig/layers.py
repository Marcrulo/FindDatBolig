"""Writing the map layers to disk.

Its own module because both layer builders need it - gtfs.py for the transit
lines and geo.py for the motorways - and geo.py already imports gtfs.py, so
neither is a sensible home for the shared piece.
"""

from __future__ import annotations

import json
from typing import Iterable

from .config import GEO_DIR


def write_geojson(name: str, features: Iterable[dict]) -> None:
    """Write one FeatureCollection to data/geo/<name>.geojson."""
    GEO_DIR.mkdir(parents=True, exist_ok=True)
    (GEO_DIR / f"{name}.geojson").write_text(
        json.dumps({"type": "FeatureCollection", "features": list(features)}),
        encoding="utf-8",
    )
