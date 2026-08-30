"""The official Danish lists of designated social-housing areas.

Every year on 1 December the Social- og Boligministeriet publishes four lists
under almenboligloven. Until 2021 the harshest of them was officially called
"ghettolisten"; the law renaming them is the Blandede Boligområder act, and
these are the current official terms:

  forebyggelsesområde   prevention area - meets the risk criteria, not yet
                        classed as vulnerable
  udsat boligområde     vulnerable housing area
  parallelsamfund       a vulnerable area that also meets the criteria on
                        residents of non-Western origin
  omdannelsesområde     a parallel society for five consecutive years, which
                        obliges the municipality to make a development plan
                        cutting family housing to 40 pct - so this category in
                        particular can mean demolition or sale nearby

The categories nest: every omdannelsesområde is also a parallelsamfund, and
every parallelsamfund is also an udsat boligområde. Each area is stored under
the most severe category that applies to it.

These lists cover almene boliger - social housing - so they mark specific
estates rather than whole districts.

Source: https://www.sbst.dk/bolig/udsatte-boligomraader-og-parallelsamfund
Lists as at 1 December 2025.
"""

from __future__ import annotations

# Ordered least to most severe; the map colours follow this order.
CATEGORIES = [
    "forebyggelsesomraade",
    "udsat",
    "parallelsamfund",
    "omdannelsesomraade",
]

CATEGORY_LABELS = {
    "forebyggelsesomraade": "Prevention area",
    "udsat": "Vulnerable housing area",
    "parallelsamfund": "Parallel society",
    "omdannelsesomraade": "Transformation area",
}

CATEGORY_DANISH = {
    "forebyggelsesomraade": "Forebyggelsesområde",
    "udsat": "Udsat boligområde",
    "parallelsamfund": "Parallelsamfund",
    "omdannelsesomraade": "Omdannelsesområde",
}

# (name, municipality, category, residents as at 1 Jan 2025)
AREAS: list[tuple[str, str, str, int]] = [
    # --- Omdannelsesområder (5 nationally, all also parallelsamfund) ---
    ("Tåstrupgård", "Høje-Taastrup", "omdannelsesomraade", 1374),
    ("Sundparken", "Horsens", "omdannelsesomraade", 1373),
    ("Bispehaven", "Aarhus", "omdannelsesomraade", 1466),
    ("Gellerupparken/Toveshøj", "Aarhus", "omdannelsesomraade", 4380),
    ("Vollsmose", "Odense", "omdannelsesomraade", 4896),
    # --- Udsatte boligområder not in a harsher category ---
    ("Byparken/Skovparken", "Svendborg", "udsat", 1427),
    ("Gammel Jennumparken", "Randers", "udsat", 1270),
    # --- Forebyggelsesområder (61 nationally) ---
    ("Blågården", "København", "forebyggelsesomraade", 2254),
    ("Frederiksholm", "København", "forebyggelsesomraade", 4271),
    ("Folehaven", "København", "forebyggelsesomraade", 2136),
    ("Sjælør Boulevard", "København", "forebyggelsesomraade", 1269),
    ("Bellahøj", "København", "forebyggelsesomraade", 1991),
    ("Tingbjerg/Utterslevhuse", "København", "forebyggelsesomraade", 6339),
    ("Glumsøparken mv.", "København", "forebyggelsesomraade", 2159),
    ("Bispeparken", "København", "forebyggelsesomraade", 1445),
    ("Bispevænget mv.", "København", "forebyggelsesomraade", 2168),
    ("Hørgården", "København", "forebyggelsesomraade", 1446),
    ("Gullandsgården mv.", "København", "forebyggelsesomraade", 1060),
    ("Abildgården mv.", "København", "forebyggelsesomraade", 1565),
    ("Remisevænget", "København", "forebyggelsesomraade", 3405),
    ("Stjernen", "Frederiksberg", "forebyggelsesomraade", 1254),
    ("Brøndby Nord", "Brøndby", "forebyggelsesomraade", 2703),
    ("Værebroparken", "Gladsaxe", "forebyggelsesomraade", 2840),
    ("Glostrup Vestergård", "Glostrup", "forebyggelsesomraade", 1564),
    ("Hedemarken", "Albertslund", "forebyggelsesomraade", 1515),
    ("Charlotteager", "Høje-Taastrup", "forebyggelsesomraade", 1716),
    ("Gadehavegård", "Høje-Taastrup", "forebyggelsesomraade", 2082),
    ("Bybjerget/Valhøjgården mv.", "Rødovre", "forebyggelsesomraade", 2934),
    ("Kærene", "Rødovre", "forebyggelsesomraade", 2102),
    ("Vildtbanegård I & II", "Ishøj", "forebyggelsesomraade", 2920),
    ("Vejleåparken", "Ishøj", "forebyggelsesomraade", 4604),
    ("Nivåhøj", "Fredensborg", "forebyggelsesomraade", 1582),
    ("Vapnagård", "Helsingør", "forebyggelsesomraade", 3620),
    ("Kongevænget", "Hillerød", "forebyggelsesomraade", 1566),
    ("Askerød", "Greve", "forebyggelsesomraade", 1490),
    ("Ringparken", "Slagelse", "forebyggelsesomraade", 1848),
    ("Motalavej", "Slagelse", "forebyggelsesomraade", 1320),
    ("Vængerne", "Lolland", "forebyggelsesomraade", 1077),
    ("Lindholm", "Guldborgsund", "forebyggelsesomraade", 1077),
    ("Solbakken mv.", "Odense", "forebyggelsesomraade", 1178),
    ("Ejerslykke", "Odense", "forebyggelsesomraade", 1131),
    ("Dianavænget/Heliosvænget", "Odense", "forebyggelsesomraade", 1019),
    ("Kløvermarken/Hvedemarken mv.", "Sønderborg", "forebyggelsesomraade", 1062),
    ("Præstebakken/Syrenparken", "Esbjerg", "forebyggelsesomraade", 1371),
    ("Stengårdsvej", "Esbjerg", "forebyggelsesomraade", 1097),
    ("Korskærparken", "Fredericia", "forebyggelsesomraade", 1826),
    ("Søndermarksvej mv.", "Fredericia", "forebyggelsesomraade", 1411),
    ("Sønderbro", "Horsens", "forebyggelsesomraade", 1416),
    ("Munkebo", "Kolding", "forebyggelsesomraade", 1137),
    ("Skovvejen/Skovparken", "Kolding", "forebyggelsesomraade", 1740),
    ("Finlandsparken", "Vejle", "forebyggelsesomraade", 1455),
    ("Løget By", "Vejle", "forebyggelsesomraade", 1813),
    ("Vestbyen", "Vejle", "forebyggelsesomraade", 1801),
    ("Sønderager/Brændegårdsparken", "Herning", "forebyggelsesomraade", 1109),
    ("Holtbjerg", "Herning", "forebyggelsesomraade", 1381),
    ("Trekanten", "Holstebro", "forebyggelsesomraade", 2758),
    ("Glarbjergvej-området", "Randers", "forebyggelsesomraade", 1406),
    ("Resedavej/Nørrevang II", "Silkeborg", "forebyggelsesomraade", 1755),
    ("Langenæs/Kirkedammen", "Aarhus", "forebyggelsesomraade", 1404),
    ("Rosenhøj mv.", "Aarhus", "forebyggelsesomraade", 4059),
    ("Fuglesangs Allé/Charlottehøj", "Aarhus", "forebyggelsesomraade", 1371),
    ("Vorrevangen", "Aarhus", "forebyggelsesomraade", 2082),
    ("Tousparken/Henrik Hertz Vej", "Aarhus", "forebyggelsesomraade", 1186),
    ("Skovgårdsparken", "Aarhus", "forebyggelsesomraade", 1430),
    ("Langkærparken", "Aarhus", "forebyggelsesomraade", 2053),
    ("Havrevej", "Thisted", "forebyggelsesomraade", 1162),
    ("Houlkærvænget", "Viborg", "forebyggelsesomraade", 1064),
    ("Løvvangen", "Aalborg", "forebyggelsesomraade", 1731),
]


# --------------------------------------------------------------------------
# Locating the areas on a map.
#
# The ministry publishes the lists as tables of names, not as geometry: there
# is no official boundary file. So the areas are located by name against
# OpenStreetMap, which is good enough to show roughly where an estate is and
# nowhere near good enough to say where its boundary runs.
#
# Name matching goes wrong in a specific way worth guarding against: asking
# for "Hedemarken, Albertslund" returns the local library, because that is
# what carries the name in OSM. Marking a library as a listed housing area
# would be worse than not showing it, so only place-like results are accepted
# and everything else is reported as unplaced rather than guessed at.
# --------------------------------------------------------------------------

import json
import time
from typing import Iterable

import httpx

from .config import DATA_DIR
from .layers import write_geojson

NOMINATIM = "https://nominatim.openstreetmap.org/search"
USER_AGENT = "FindDatBolig/0.1 (personal, non-commercial)"

# Two tiers of match, because OSM rarely maps these estates as places.
#
#   area    an actual place or residential-landuse feature: the shape or spot
#           really is the neighbourhood
#   nearby  some feature that merely carries the estate's name - its park, its
#           bus stop, its community centre. The position is about right; the
#           feature is not the area, and the map must not imply otherwise.
#
# Anything that matches neither is left off and reported, rather than guessed.
ACCEPTED = {
    ("place", "quarter"),
    ("place", "neighbourhood"),
    ("place", "suburb"),
    ("place", "city_block"),
    ("place", "locality"),
    ("landuse", "residential"),
    ("boundary", "administrative"),
}


def _query_variants(name: str, municipality: str) -> Iterable[str]:
    """Names to try, most specific first."""
    # Trailing "mv." (med videre) and roman numerals are list bookkeeping, not
    # part of what the place is called.
    base = name.replace(" mv.", "").replace(" I & II", "").strip()
    yield f"{base}, {municipality}"
    if "/" in base:
        for part in base.split("/"):
            yield f"{part.strip()}, {municipality}"


class GeocodeUnavailable(RuntimeError):
    """Nominatim would not answer, so nothing is known either way."""


def _search(q: str, client: httpx.Client) -> list[dict]:
    """One Nominatim search, retried politely rather than given up on.

    A throttled request must never be mistaken for "no such place": that
    would quietly turn an outage into a map that looks complete and is not.
    """
    for attempt in range(4):
        resp = client.get(
            NOMINATIM,
            params={
                "format": "json",
                "limit": 5,
                "countrycodes": "dk",
                "polygon_geojson": 1,
                "q": q,
            },
            timeout=30,
        )
        # Nominatim's usage policy is one request a second, absolute maximum.
        time.sleep(1.2)
        if resp.status_code == 200:
            return resp.json()
        if resp.status_code in (429, 503):
            time.sleep(30 * (attempt + 1))
            continue
        raise GeocodeUnavailable(f"Nominatim returned HTTP {resp.status_code}")
    raise GeocodeUnavailable("Nominatim is rate limiting; try again later")


def _is_named_after(hit: dict, name: str) -> bool:
    """Whether a feature carries the estate's name rather than just sitting
    near something that does."""
    label = hit.get("display_name", "").split(",")[0].casefold()
    base = name.replace(" mv.", "").replace(" I & II", "").strip().casefold()
    for part in [base] + [p.strip() for p in base.split("/")]:
        if part and (label.startswith(part) or part in label):
            return True
    return False


def geocode(name: str, municipality: str, client: httpx.Client) -> dict | None:
    """Locate one listed area, preferring a real place over a namesake.

    Returns None only when Nominatim answered and had nothing suitable.
    Raises GeocodeUnavailable when it would not answer at all.
    """
    fallback = None
    for q in _query_variants(name, municipality):
        for hit in _search(q, client):
            if (hit.get("class"), hit.get("type")) in ACCEPTED:
                hit["_precision"] = "area"
                return hit
            # Keep the first namesake in case no real place turns up, but go
            # on looking - a proper place match always wins.
            if fallback is None and _is_named_after(hit, name):
                hit["_precision"] = "nearby"
                fallback = hit
    return fallback


CACHE = DATA_DIR / "housing-area-geocode.json"


def build() -> dict:
    """Write the housing-area layer, and report what could not be placed.

    Successful lookups are cached, so a run interrupted by rate limiting can
    be repeated without asking Nominatim the same questions again.
    """
    cache = json.loads(CACHE.read_text(encoding="utf-8")) if CACHE.exists() else {}
    features, unplaced, unchecked = [], [], []
    with httpx.Client(headers={"User-Agent": USER_AGENT}) as client:
        for i, (name, municipality, category, residents) in enumerate(AREAS, 1):
            key = f"{name}|{municipality}"
            if key in cache:
                hit = cache[key]
            else:
                try:
                    hit = geocode(name, municipality, client)
                except GeocodeUnavailable as exc:
                    print(f"  {i:>2}/{len(AREAS)} {name[:34]:<34} UNAVAILABLE: {exc}",
                          flush=True)
                    unchecked.append(f"{name} ({municipality})")
                    continue
                cache[key] = hit
                CACHE.write_text(json.dumps(cache), encoding="utf-8")
            print(
                f"  {i:>2}/{len(AREAS)} {name[:34]:<34} "
                f"{'no match' if hit is None else hit.get('class') + '/' + hit.get('type')}",
                flush=True,
            )
            if hit is None:
                unplaced.append(f"{name} ({municipality})")
                continue
            point = {
                "type": "Point",
                "coordinates": [float(hit["lon"]), float(hit["lat"])],
            }
            # Only a real place match may draw a shape. A park or a bus stop
            # named after the estate says where it is, not how far it extends.
            # Nominatim returns a geojson key even for a point, so the test is
            # on the geometry type, not on the key being present.
            osm_geom = hit.get("geojson") or {}
            has_outline = osm_geom.get("type") in ("Polygon", "MultiPolygon")
            geometry = (
                osm_geom if hit.get("_precision") == "area" and has_outline else point
            )
            features.append(
                {
                    "type": "Feature",
                    "properties": {
                        "name": name,
                        "municipality": municipality,
                        "category": category,
                        "category_label": CATEGORY_LABELS[category],
                        "category_danish": CATEGORY_DANISH[category],
                        "residents": residents,
                        # "area" means the shape really is the estate;
                        # "nearby" means it is only something named after it.
                        "precision": hit.get("_precision", "nearby"),
                        "shape": (
                            "boundary"
                            if geometry.get("type") in ("Polygon", "MultiPolygon")
                            else "point"
                        ),
                        "matched": hit.get("display_name", "").split(",")[0],
                        "osm": f"{hit.get('class')}/{hit.get('type')}",
                    },
                    "geometry": geometry,
                }
            )
    # Only overwrite the layer when the run actually saw the whole list;
    # a partial answer would silently shrink the map.
    if not unchecked:
        write_geojson("housing_areas", features)
    return {
        "placed": len(features),
        "unplaced": unplaced,
        "unchecked": unchecked,
        "written": not unchecked,
    }
