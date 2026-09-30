"""Extreme rain and sea rise, from the national hydrological elevation model.

Two maps Boliga shows beside its noise map, both from Styrelsen for
Dataforsyning og Infrastruktur and both served on Dataforsyningen as WMTS:
where water collects after a given amount of rain ("bluespots"), and which
land is under water at a given sea rise. Each is published as a stack of
scenarios, one layer per amount.

The layer catalogue came out of MiljoeGIS's climate adaptation profile, the
same way the noise catalogue came out of its noise profile:

    GET https://miljoegis.mim.dk/rest/profile/miljoegis-klimatilpasningsplaner/themes/all?publiconly=true

Two facts about the data make this one grid per map rather than one per
scenario. The scenarios nest - a pixel wet at 30 mm is wet at every amount
above it, which was checked pixel for pixel before building on it - so a
cell is fully described by how many scenarios it is wet in. And the tiles are
in EPSG:25832 already, so the tiles are the grid: nothing is reprojected
before a listing is sampled.

Dataforsyningen needs a token. It is free, and personal, so it is read from
the environment or from a file under data/ and never written anywhere else -
including into an error message, which is where httpx would put it.

Run by hand as `fdb flood rain` and `fdb flood sea`, and committed.
"""

from __future__ import annotations

import io
import json
import math
import os
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass

import httpx

try:
    from PIL import Image, ImageChops, ImageFilter
except ImportError:                                         # pragma: no cover
    Image = ImageChops = ImageFilter = None

from . import raster
from .config import DATA_DIR, GEO_DIR, GRID_BBOX, VIEW_BBOX


@dataclass(frozen=True)
class Flood:
    """One of the two water maps: where it is served and what it means."""

    name: str
    title: str
    service: str
    unit: str
    # (amount, layer id), smallest amount first. A cell wet at the first is
    # wet at all of them.
    scenarios: tuple
    # The wash, from "wet only in the largest scenario" to "wet in all".
    anchors: tuple
    caption: str
    # About how many metres of ground one pixel of the overlay covers.
    overlay_ground_m: float
    # How the picture is softened, in overlay pixels and never reaching the
    # grid a home is filtered on: gaps up to `fill_px` across are closed from
    # what surrounds them, the outline is smoothed by `outline_px`, and the
    # shades inside are graded over `grade_px`.
    fill_px: int = 0
    outline_px: float = 0.0
    grade_px: float = raster.SMOOTH_PX

    @property
    def grid_path(self):
        return GEO_DIR / f"{self.name}.grid"

    @property
    def overlay_path(self):
        return GEO_DIR / f"{self.name}.png"

    @property
    def meta_path(self):
        return GEO_DIR / f"{self.name}.json"

    def amount(self, severity: int):
        """The smallest scenario a cell of this severity is wet in, 0 if dry.

        Severity counts the scenarios a cell is wet in, so a cell wet in all
        of them was wet at the first and smallest.
        """
        if not severity:
            return 0
        return self.scenarios[len(self.scenarios) - severity][0]


def _sea_layer(metres: float) -> str:
    # 1 m is havvandpaaland_1 and 1.5 m is havvandpaaland_1_5.
    whole, tenths = divmod(round(metres * 10), 10)
    return f"havvandpaaland_{whole}" + (f"_{tenths}" if tenths else "")


# The 0 mm layer is the hollows before any rain has fallen, and 150plus is
# the ones even 150 mm does not fill. Neither is an amount of rain a home
# can be said to flood at.
RAIN = Flood(
    name="rain",
    title="Extreme rain",
    service="dhm_bluespot_ekstremregn",
    unit="mm",
    scenarios=tuple((mm, f"bluespot_ekstremregn_0_{mm:03d}")
                    for mm in range(15, 151, 15)),
    # Pale blue through blue and violet to a deep red: water only in the
    # largest scenario reads as a tint, water at the first as an alarm. A
    # single blue ramp had too little between its steps to tell them apart.
    anchors=((200, 226, 250), (84, 140, 232), (118, 62, 186), (178, 24, 78)),
    caption="Water collects from … mm of rain",
    # The pools are everywhere and small, and at 12.8 m the picture was
    # 3.6 MB of speckle. At the noise layer's 20 m it is softer and smaller,
    # and the grid a home is filtered on keeps its full 6.4 m.
    overlay_ground_m=20.0,
    # Smoothed hard, on purpose: the picture is for seeing where the water
    # is, not for counting puddles.
    outline_px=1.4,
    grade_px=2.5,
)

# Sixty-one layers exist, in 10 cm steps. A slider does not need them, and
# every one is another 1,452 requests; half a metre up to 3 m, where the
# realistic range is, and a metre at a time beyond.
SEA = Flood(
    name="sea",
    title="Sea rise",
    service="dhm_havvandpaaland",
    unit="m",
    scenarios=tuple((m, _sea_layer(m))
                    for m in (0.5, 1, 1.5, 2, 2.5, 3, 4, 5, 6)),
    anchors=((200, 236, 228), (66, 168, 158), (8, 86, 88)),
    caption="Under water from … m of sea rise",
    # Twice the grid's cell: the water comes in large areas, and the coast
    # line is the detail worth keeping.
    overlay_ground_m=12.8,
    # Lightly: the water comes in whole districts, and the dikes and dry
    # knolls in it are detail worth keeping. What is not is the large
    # buildings standing in it - a warehouse block fills most of the disc
    # round it, so it reads dry and draws as a hole. Holes up to 5 px (about
    # 64 m) are closed in the picture.
    fill_px=5,
    outline_px=1.0,
    grade_px=2.0,
)

FLOODS = {f.name: f for f in (RAIN, SEA)}


# ---------- the tile matrix ----------

# Dataforsyningen's `View1`, as its capabilities describe it: UTM32, one
# origin for every level, 256 px tiles, each level half the last.
MATRIX_ORIGIN = (120_000.0, 6_500_000.0)
TILE_PX = 256

# L07 is 12.8 m and generalised: over one square of Noerrebro the 60 mm layer
# covers 57% of the ground there against 24% at L08 and 21% at L09. L08 is
# the coarsest level still drawing the pools rather than blobs round them.
LEVEL = "L08"
RESOLUTION_M = 6.4
TILE_M = TILE_PX * RESOLUTION_M


def tile_range(bbox: tuple = GRID_BBOX) -> tuple[int, int, int, int]:
    """The first and last tile column and row that cover a lat/lon box."""
    origin, width, height = raster.utm_extent(bbox, 1.0)
    col0 = int((origin[0] - MATRIX_ORIGIN[0]) // TILE_M)
    col1 = int((origin[0] + width - MATRIX_ORIGIN[0]) // TILE_M)
    row0 = int((MATRIX_ORIGIN[1] - origin[1]) // TILE_M)
    row1 = int((MATRIX_ORIGIN[1] - (origin[1] - height)) // TILE_M)
    return col0, col1, row0, row1


def grid_origin(col0: int, row0: int) -> tuple[float, float]:
    """The north-west corner of a tile, in metres."""
    return (MATRIX_ORIGIN[0] + col0 * TILE_M, MATRIX_ORIGIN[1] - row0 * TILE_M)


# ---------- reading a tile ----------

# The tiles at this level are the full render shrunk, so a pixel's alpha is
# how much of it is water, on a scale that tops out at 192. Half of that is
# half the pixel: less, and a sliver along a kerb would count as a pool.
WET_ALPHA = 96


def wet(image) -> "Image.Image":
    """255 where a tile is water, 0 where it is not."""
    return image.getchannel("A").point(lambda a: 255 if a >= WET_ALPHA else 0)


# ---------- the grid ----------

_MAGIC = "finddatbolig-flood-grid-1"

# How far from the address point water still counts. The model leaves every
# building out of its pools, and the address point is inside the building,
# so the point itself is dry for nearly every house. Twenty metres takes in
# the house and the ground straight round it.
SAMPLE_RADIUS_M = 20.0

# How much of that ground has to be under water. Any at all is not enough:
# at 15 mm the model puts a puddle in the bottom of nearly every hollow, and
# with "any water within 20 m" 74% of the homes on the map read as wet at the
# very first scenario. A quarter of the ground is a pool round the house
# rather than one somewhere in the street; it leaves 61% of homes dry in
# every rain scenario, and moves sea rise, whose water comes in whole
# districts, by three points.
WET_SHARE = 0.25


class FloodGrid(raster.Grid):
    """How many scenarios each cell is wet in, on a UTM32 grid."""

    MAGIC = _MAGIC

    def severity_near(self, lat: float, lon: float) -> int:
        """The most scenarios a quarter of the ground round a home is wet in.

        Because the scenarios nest, "wet in at least s scenarios" is the same
        as "wet at the s-th smallest", so the answer is the highest s for
        which enough of the disc qualifies.
        """
        cells = self.cells_near(lat, lon, SAMPLE_RADIUS_M)
        need = WET_SHARE * len(cells)
        for severity in range(max(cells, default=0), 0, -1):
            if sum(1 for v in cells if v >= severity) >= need:
                return severity
        return 0


def write_grid(path, image, origin, flood: Flood) -> None:
    raster.write_grid(path, image, origin, RESOLUTION_M, _MAGIC,
                      layer=flood.name, unit=flood.unit,
                      scenarios=[a for a, _ in flood.scenarios])


# ---------- the picture ----------

def display_colours(flood: Flood) -> list[tuple[int, int, int]]:
    """One colour per severity, palest first, evenly along the anchors."""
    count = len(flood.scenarios)
    span = len(flood.anchors) - 1
    colours = []
    for i in range(count):
        at = i / (count - 1) * span
        low = min(int(at), span - 1)
        f = at - low
        a, b = flood.anchors[low], flood.anchors[low + 1]
        colours.append(tuple(round(a[k] + (b[k] - a[k]) * f) for k in range(3)))
    return colours


def legend(flood: Flood) -> list[dict]:
    """The scenarios, smallest first - which is deepest first."""
    colours = display_colours(flood)
    return [
        {
            "value": amount,
            "label": f"{amount:g}",
            "colour": "#%02x%02x%02x" % colours[len(flood.scenarios) - 1 - i],
        }
        for i, (amount, _) in enumerate(flood.scenarios)
    ]


def reading(severity, levels: int):
    """What a home standing on each cell would read, as a severity.

    The same rule the filter applies - a quarter of the ground round the
    home wet - worked out everywhere at once, so the map cannot say a street
    floods where the filter says its homes are dry. Drawing the raw grid
    did: at 15 mm there is a puddle in nearly every hollow, and widened and
    smoothed enough to look like water they merged into a blanket over the
    whole city.

    The disc round a home becomes a square of the same area, which is what
    a box blur averages over; the difference is its corners.
    """
    side = math.sqrt(math.pi) * SAMPLE_RADIUS_M / RESOLUTION_M
    radius = (side - 1) / 2
    need = round(WET_SHARE * 255)
    out = Image.new("L", severity.size)
    # The scenarios nest, so a cell reads the highest level whose own share
    # is enough; pasting from the lowest up leaves exactly that.
    for level in range(1, levels + 1):
        wet_here = severity.point(lambda v, s=level: 255 if v >= s else 0)
        share = wet_here.filter(ImageFilter.BoxBlur(radius))
        out.paste(level, (0, 0), share.point(lambda v: 255 if v >= need else 0))
    return out


def paint(severity, origin, bbox, flood: Flood, path) -> "Image.Image":
    """Render and save the overlay: the reading, reprojected and softened."""
    overlay = raster.render_overlay(reading(severity, len(flood.scenarios)),
                                    origin, RESOLUTION_M, bbox,
                                    flood.overlay_ground_m)
    if flood.fill_px:
        overlay = raster.fill_gaps(overlay, flood.fill_px)
    if flood.outline_px:
        overlay = smooth_outline(overlay, flood.outline_px)
    raster.save_overlay(path, overlay, display_colours(flood),
                        smooth_px=flood.grade_px)
    return overlay


def smooth_outline(overlay, radius: float):
    """Round off the edge of the drawn area without touching what is inside.

    The drawn area is blurred and cut again at half, which drops specks and
    fills pinholes smaller than the radius. Ground it gains takes the value
    of its wettest neighbour. Only the picture: the grid keeps every puddle.
    """
    drawn = overlay.point(lambda v: 255 if v else 0)
    outline = (drawn.filter(ImageFilter.GaussianBlur(radius))
                    .point(lambda v: 255 if v >= 128 else 0))
    values = overlay.filter(ImageFilter.MaxFilter(3))
    values.paste(overlay, (0, 0), drawn)
    smoothed = Image.new("L", overlay.size)
    smoothed.paste(values, (0, 0), outline)
    return smoothed


# ---------- fetching ----------

TILE_URL = "https://api.dataforsyningen.dk/wmts/{service}/rest/{layer}/default/View1/{level}/{row}/{col}"
TOKEN_ENV = "DATAFORSYNINGEN_TOKEN"
TOKEN_PATH = DATA_DIR / "dataforsyningen.token"
CACHE_DIR = DATA_DIR / "flood-cache"

SOURCE_URL = "https://dataforsyningen.dk/"
ATTRIBUTION = ("flood: Styrelsen for Dataforsyning og Infrastruktur, "
               "hydrological elevation model")

# A public service, and a run is several thousand requests: a few at a
# time, with a breath between each.
PAUSE_S = 0.05
WORKERS = 4

# A refused connection or a 5xx is tried again, after 2, 4 and 8 seconds.
RETRIES = 4
RETRY_S = 2.0


def token() -> str:
    value = os.environ.get(TOKEN_ENV, "").strip()
    if not value and TOKEN_PATH.exists():
        value = TOKEN_PATH.read_text(encoding="utf-8").strip()
    if not value:
        raise RuntimeError(
            f"Dataforsyningen needs a token: set {TOKEN_ENV}, or put it in "
            f"{TOKEN_PATH}. One is free at dataforsyningen.dk."
        )
    return value


def fetch_tile(flood: Flood, layer: str, row: int, col: int, key: str,
               get=httpx.get) -> bytes:
    """One tile, from the cache if it has been fetched before.

    Empty tiles are cached too: most of the view box is dry, and asking again
    would be most of a run.
    """
    cached = CACHE_DIR / layer / LEVEL / f"{row}_{col}.png"
    if cached.exists():
        return cached.read_bytes()

    where = f"{layer} {LEVEL}/{row}/{col}"
    # A run is thousands of requests, and one of them timing out should not
    # throw away the rest. The cache means a failed run loses nothing either,
    # but it is still a run to start again by hand.
    for attempt in range(RETRIES):
        failure = None
        try:
            response = get(
                TILE_URL.format(service=flood.service, layer=layer,
                                level=LEVEL, row=row, col=col),
                params={"token": key, "format": "image/png"},
                timeout=60.0,
            )
        except httpx.TransportError as err:
            # The message and the request both carry the URL, and the URL
            # carries the token. Only the kind of failure is safe to repeat.
            failure = type(err).__name__
        else:
            if response.status_code < 500:
                break
            failure = f"HTTP {response.status_code}"
        if attempt + 1 < RETRIES:
            time.sleep(RETRY_S * 2 ** attempt)
    if failure:
        raise RuntimeError(f"{where}: {failure}")
    if response.status_code != 200:
        raise RuntimeError(f"{where}: HTTP {response.status_code}")
    if not response.content.startswith(b"\x89PNG"):
        raise RuntimeError(f"{where}: not a PNG")
    cached.parent.mkdir(parents=True, exist_ok=True)
    cached.write_bytes(response.content)
    time.sleep(PAUSE_S)
    return response.content


def run(flood: Flood, bbox: tuple = VIEW_BBOX, grid_bbox: tuple = GRID_BBOX,
        fetch=fetch_tile) -> dict:
    """Build one water map's grid, overlay and description."""
    raster.require_pillow(flood.name)
    key = token()
    # The grid over its own fixed extent, the picture over the view.
    col0, col1, row0, row1 = tile_range(grid_bbox)
    origin = grid_origin(col0, row0)
    width = (col1 - col0 + 1) * TILE_PX
    height = (row1 - row0 + 1) * TILE_PX
    severity = Image.new("L", (width, height))

    # Largest scenario first, over every tile. After that only the tiles it
    # found water in are asked about, and each smaller scenario narrows that
    # list again - a tile dry at 150 mm is dry at 15.
    candidates = [(r, c) for r in range(row0, row1 + 1)
                  for c in range(col0, col1 + 1)]
    print(f"  {width} x {height} cells of {RESOLUTION_M:g} m, "
          f"{len(candidates)} tiles, {len(flood.scenarios)} scenarios")
    for index in range(len(flood.scenarios) - 1, -1, -1):
        amount, layer = flood.scenarios[index]
        level = len(flood.scenarios) - index
        still = []
        with ThreadPoolExecutor(WORKERS) as pool:
            tiles = pool.map(lambda rc: fetch(flood, layer, *rc, key), candidates)
            # map() hands the results back in order, so they pair with
            # `candidates`; the drawing below stays on this one thread.
            fetched = list(zip(candidates, tiles))
        for (row, col), raw in fetched:
            tile = Image.open(io.BytesIO(raw))
            mask = wet(tile.convert("RGBA"))
            if not mask.getbbox():
                continue
            still.append((row, col))
            box = ((col - col0) * TILE_PX, (row - row0) * TILE_PX)
            here = severity.crop((*box, box[0] + TILE_PX, box[1] + TILE_PX))
            marked = Image.new("L", here.size)
            marked.paste(level, (0, 0), mask)
            severity.paste(ImageChops.lighter(here, marked), box)
        print(f"    {amount:g} {flood.unit}: water in {len(still)} tiles")
        candidates = still

    GEO_DIR.mkdir(parents=True, exist_ok=True)
    write_grid(flood.grid_path, severity, origin, flood)
    overlay = paint(severity, origin, bbox, flood, flood.overlay_path)
    flood.meta_path.write_text(
        json.dumps({
            "bounds": raster.overlay_bounds(bbox),
            "image": raster.image_ref(flood.overlay_path),
            "title": flood.title,
            "unit": flood.unit,
            "caption": flood.caption,
            "legend": legend(flood),
            "attribution": ATTRIBUTION,
            "source": SOURCE_URL,
            "layers": [layer for _, layer in flood.scenarios],
        }, ensure_ascii=False),
        encoding="utf-8",
    )

    counts = severity.histogram()[:len(flood.scenarios) + 1]
    return {
        "cells": width * height,
        "overlay": f"{overlay.width}x{overlay.height}",
        # Per scenario, smallest first: the share of the map wet in it.
        "wet": [(amount, sum(counts[len(flood.scenarios) - i:]))
                for i, (amount, _) in enumerate(flood.scenarios)],
    }
