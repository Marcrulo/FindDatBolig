"""Project-wide configuration: which municipalities to scrape and where data lives."""

from pathlib import Path

DATA_DIR = Path(__file__).resolve().parents[2] / "data"
DB_PATH = DATA_DIR / "boliger.db"
GEO_DIR = DATA_DIR / "geo"

# Greater Copenhagen: Region Hovedstaden (minus the islands) plus the
# Sjaelland municipalities inside S-train / Letbane reach.
# Slugs are Boligsiden's own; see `uv run fdb municipalities` for the full list.
MUNICIPALITIES = [
    # Region Hovedstaden
    "koebenhavn",
    "frederiksberg",
    "albertslund",
    "alleroed",
    "ballerup",
    "broendby",
    "dragoer",
    "egedal",
    "fredensborg",
    "frederikssund",
    "furesoe",
    "gentofte",
    "gladsaxe",
    "glostrup",
    "gribskov",
    "halsnaes",
    "helsingoer",
    "herlev",
    "hilleroed",
    "hvidovre",
    "hoeje-taastrup",
    "hoersholm",
    "ishoej",
    "lyngby-taarbaek",
    "rudersdal",
    "roedovre",
    "taarnby",
    "vallensbaek",
    # Region Sjaelland, still commuter belt
    "greve",
    "koege",
    "roskilde",
    "solroed",
]

# Bounding box used for the OpenStreetMap queries: south, west, north, east.
# Deliberately a little wider than MUNICIPALITIES so routes are not clipped
# mid-line at the edge of the area.
OSM_BBOX = (55.35, 11.90, 56.15, 12.80)
