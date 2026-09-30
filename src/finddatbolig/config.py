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
# Roskilde to just past Dragoer. The east edge stops short of Saltholm and
# Peberholm, which begin at about 12.72: nobody lives on either, and the water
# maps drew Saltholm as one large flood. Widen it here and everything follows:
# the listings, their counts, the station markers and the drawn lines - and,
# once `fdb noise` and `fdb flood` are run again, the grids and washes.
VIEW_BBOX = (55.45, 11.95, 56.06, 12.70)

# What the noise and flood grids cover, which is not the view box on purpose.
# A listing is read off the cell it stands in, and the cells hang off this
# box's corner: move the corner and the whole grid shifts by a fraction of a
# cell, which re-reads every home. Cropping the view by 0.05 degrees did
# exactly that to 946 noise figures, one band each, for nothing. So the grids
# keep this extent, the view's original, and only the pictures drawn from
# them follow VIEW_BBOX. It has to contain VIEW_BBOX.
GRID_BBOX = (55.45, 11.95, 56.06, 12.75)
