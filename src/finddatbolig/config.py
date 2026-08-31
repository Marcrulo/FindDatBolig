"""Project-wide configuration: which municipalities to scrape and where data lives."""

from pathlib import Path

DATA_DIR = Path(__file__).resolve().parents[2] / "data"
DB_PATH = DATA_DIR / "boliger.db"

# Built by `fdb geo` and committed, unlike everything in data/. The transport
# network changes about never, and rebuilding it needs a 51 MB GTFS download
# plus an Overpass query that throttles by IP - neither belongs on a weekly
# cron. Committing 1.6 MB once is the cheaper trade.
ASSETS_DIR = Path(__file__).resolve().parents[2] / "assets"
GEO_DIR = ASSETS_DIR / "geo"
STATIONS_PATH = ASSETS_DIR / "stations.json"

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

# What the map shows: south, west, north, east. Homes, stations and lines
# outside it are scraped and measured, but never served - the alternative is a
# screen mostly made of motorways heading off to Jutland, and clusters of homes
# an hour past the last station.
#
# It runs from just south of Koege to just past Helsingoer, and from west of
# Roskilde out into the Oeresund. Widen it here and everything follows: the
# listings, their counts, the station markers and the drawn lines.
VIEW_BBOX = (55.45, 11.95, 56.06, 12.75)
