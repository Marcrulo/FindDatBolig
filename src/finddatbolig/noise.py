"""Traffic noise, from Miljoestyrelsen's national mapping.

The layer catalogue behind Danmarks stoejkort is not documented anywhere
public. It comes out of the map's own profile:

    GET https://miljoegis.mim.dk/rest/profile/noise/themes/all?publiconly=true
        Session-id: <the id embedded in /spatialmap?profile=noise>

which is where the layer names below were read off. What is served is a
rendered image and nothing else - the polygons sit in a database behind the
cache, there is no WFS, GetFeatureInfo is refused - so this reads the picture
back into numbers. That works because the render is five flat colours at a
fixed alpha, so a colour is a band; only the one-pixel blend along each
boundary needs a nearest-colour decision, and either neighbour is a defensible
answer there.

Run by hand as `fdb noise` and committed, like the transit layers. The weekly
build never touches the network for this.
"""

from __future__ import annotations

import functools
import io
import json
import time

import httpx

try:
    from PIL import Image, ImageChops, ImageFilter
except ImportError:                                         # pragma: no cover
    Image = ImageChops = ImageFilter = None

from . import raster
from .config import DATA_DIR, GEO_DIR, VIEW_BBOX
# Re-exported: they were written here first, and the noise layer is still the
# reference for how they are used.
from .raster import overlay_bounds, render_overlay, utm_extent  # noqa: F401

# Ascending, and not in the order anyone would guess. A transect across a
# motorway ribbon reads yellow, orange, red, purple - and then blue in the
# middle, over the road itself. Blue is over 75 dB, not under 55.
BAND_COLOURS = (
    (254, 254, 0),      # 55-60
    (254, 151, 0),      # 60-65
    (254, 48, 0),       # 65-70
    (151, 48, 202),     # 70-75
    (0, 101, 254),      # over 75
)

# The dB at the top of each band, indexed by band, with band 0 - nothing drawn
# - as 55. Upper bounds rather than lower ones are what make the filter read
# correctly: "at most 60 dB" is `noise_db <= 60`, which is below-55 and 55-60
# and nothing else. Lower bounds would put 60-65 inside "at most 60".
DB_UPPER = (55, 60, 65, 70, 75, 80)

# Below this the render is either nothing or the outer edge of the blend, and
# the colour underneath it is not the band's own.
ALPHA_FLOOR = 100

# Stands in for "nothing drawn here" while matching colours. Black is far from
# every band and from every blend of two of them.
_UNDRAWN = (0, 0, 0)


def _require_pillow():
    raster.require_pillow("noise")


@functools.cache
def _match_palette():
    """A palette image of the five band colours, for nearest-colour matching.

    Every entry past the bands repeats the undrawn colour, so whichever
    duplicate the matcher happens to pick still means band 0.
    """
    palette = Image.new("P", (1, 1))
    entries = [_UNDRAWN, *BAND_COLOURS]
    palette.putpalette(
        [v for c in entries for v in c]
        + list(_UNDRAWN) * (256 - len(entries))
    )
    return palette


# Anything the matcher returned from the padding is band 0.
_TO_BAND = [i if i <= len(BAND_COLOURS) else 0 for i in range(256)]


def classify(image) -> "Image.Image":
    """One rendered layer as a greyscale image of band numbers, 0-5."""
    _require_pillow()
    drawn = image.getchannel("A").point(
        lambda v: 255 if v >= ALPHA_FLOOR else 0
    )
    flat = Image.new("RGB", image.size, _UNDRAWN)
    flat.paste(image.convert("RGB"), mask=drawn)
    matched = flat.quantize(palette=_match_palette(), dither=Image.Dither.NONE)
    return Image.frombytes("L", image.size, matched.tobytes()).point(_TO_BAND)


# How wide a gap counts as a building rather than a quiet place. One cell is
# 20 m, about the width of a house; a courtyard or a scrap of park is two or
# more, and those are quiet for real - the model computed them that way.
HOLE_FILL_PX = 3


def fill_holes(bands, size: int = HOLE_FILL_PX):
    """Fill the gaps the source leaves where buildings stand.

    Miljoestyrelsen computes no noise inside a building footprint, so every
    house is a hole in the render - and a listing's coordinates are its
    address point, which is inside the building. Left as they come, homes
    read as quiet because the home is the hole: across the well-mapped
    neighbourhoods a listing stands on one nearly twice as often as its share
    of the ground would predict.

    So the gaps are closed from what surrounds them - but only the gaps. The
    closing itself is the usual one, a dilation followed by an erosion, and it
    is extensive: it can only make things louder. Run over the whole grid it
    would also raise the thin quiet strip between two loud bands to the louder
    of the two, which is a home reported as noisier than anyone calculated.
    Half the cells such a closing touches here are cells the source did
    compute. So it is applied only where the source drew nothing, and every
    measured cell keeps the value it was given.
    """
    _require_pillow()
    closed = (bands.filter(ImageFilter.MaxFilter(size))
                   .filter(ImageFilter.MinFilter(size)))
    # Where anything at all was drawn, keep it.
    measured = bands.point(lambda band: 255 if band else 0)
    filled = closed.copy()
    filled.paste(bands, (0, 0), measured)
    return filled


def loudest(bands: list) -> "Image.Image":
    """Combine classified layers by keeping the loudest at every point.

    Noise does not average. A home between a motorway and a railway hears the
    motorway, and adding the two would invent a number nobody measured.
    """
    _require_pillow()
    return functools.reduce(ImageChops.lighter, bands)


# ---------- the grid, which is what a listing is filtered on ----------

# The rendered layers are 20 m; anything finer is upscaling and anything
# coarser starts to matter at the width of a plot.
RESOLUTION_M = 20.0

_MAGIC = "finddatbolig-noise-grid-1"

# What `fdb noise` writes and everything else reads.
GRID_PATH = GEO_DIR / "noise.grid"
OVERLAY_PATH = GEO_DIR / "noise.png"
META_PATH = GEO_DIR / "noise.json"


def write_grid(path, image, origin: tuple[float, float], resolution: float) -> None:
    """Write a classified image as the sampling grid, with the dB scale."""
    _require_pillow()
    raster.write_grid(path, image, origin, resolution, _MAGIC,
                      db_upper=list(DB_UPPER))


class NoiseGrid(raster.Grid):
    """Noise bands on a UTM32 grid."""

    MAGIC = _MAGIC

    def db_at(self, lat: float, lon: float) -> int:
        """The top of the band a point stands in, in dB Lden."""
        return DB_UPPER[self.band_at(lat, lon)]


# ---------- the picture the map draws ----------

# About this many metres on the ground per pixel of the overlay - the grid's
# own detail, and no more. Finer would be upscaling, and it is a wash under
# the streets rather than something anyone measures off.
OVERLAY_GROUND_M = 20.0


# What the map paints the bands in: sand through to a dark red, which is what
# a noise map is expected to look like and reads as a scale without anyone
# checking the legend. Not the source's own yellow-to-blue, which is not
# sequential at all - it runs yellow, orange, red, purple, blue - and so has
# to be looked up every time.
#
# Violet would have been the obvious way to stay clear of the roads, but the
# designated housing areas are already drawn in a purple ramp and two purple
# ramps on one map is one too many. This ramp only ever meets a line, and a
# line here is a narrow ribbon with a dark casing, which stays legible over a
# wash in a way a second area layer would not.
DISPLAY_COLOURS = (
    (243, 217, 192),    # 55-60
    (232, 171, 126),    # 60-65
    (217, 116, 72),     # 65-70
    (184, 65, 42),      # 70-75
    (125, 29, 24),      # over 75
)


def legend() -> list[dict]:
    """The bands as the front end lists them, quietest first."""
    return [
        {
            "db": DB_UPPER[band + 1],
            "label": f"{DB_UPPER[band]}-{DB_UPPER[band + 1]}"
                     if band + 1 < len(BAND_COLOURS) else f"over {DB_UPPER[band]}",
            "colour": "#%02x%02x%02x" % colour,
        }
        for band, colour in enumerate(DISPLAY_COLOURS)
    ]


def save_overlay(path, overlay) -> None:
    """Write the overlay as a paletted PNG in the display colours."""
    _require_pillow()
    raster.save_overlay(path, overlay, DISPLAY_COLOURS)


# ---------- fetching, which is the part that touches the network ----------

# Miljoestyrelsen's tile cache. The ten hosts are one service behind a
# round-robin; asking them in turn is how their own map spreads a screenful.
TILE_HOSTS = 10
TILE_URL = "https://{host}.tilecache2-miljoegis.mim.dk/gwc/service/wms"

# The 2022 round, all of it the Danish Nord2000 mapping at 1.5 m. The EU 4 m
# variants sit alongside these and are for European reporting: their numbers
# are not the ones the Danish limit values are written against, and mixing the
# two would put two different measurements on one scale.
#
# Airports are missing on purpose. Kastrup is loud and real, but the 2022
# airport mapping exists only in the EU 4 m form, and one source measured
# differently from the other five is worse than one source absent.
LAYERS = (
    "theme-dk_noise2022_stoerre_veje_1_5m",     # major roads
    "theme-dk_noise2022_vej_1_5m",              # roads in the agglomerations
    "theme-dk_noise2022_jernbane_1_5m",         # railways
    "theme-dk_noise2022_mll_bane_1_5m",         # Metro, Letbane, local rail
    "theme-dk_noise2022_sogb_veje_1_5m",        # Sund & Baelt roads
    "theme-dk_noise2022_sogb_bane_1_5m",        # Sund & Baelt railways
)

SOURCE_URL = "https://miljoegis.mim.dk/spatialmap?profile=noise"
ATTRIBUTION = "noise: Miljøstyrelsen, national noise mapping 2022 (Nord2000)"

# How big a single GetMap asks for. The cache proxies anything it has not got
# through to the renderer behind it, so this is chosen for politeness rather
# than to line up with a tile grid.
TILE_PX = 1024

CACHE_DIR = DATA_DIR / "noise-cache"

# The renderer is a shared public service and this is 72 requests of a
# megapixel each.
PAUSE_S = 0.2


def _tile_boxes(width: int, height: int):
    """The grid of GetMap requests that covers the whole raster."""
    for top in range(0, height, TILE_PX):
        for left in range(0, width, TILE_PX):
            yield left, top, min(left + TILE_PX, width), min(top + TILE_PX, height)


def _fetch_tile(layer: str, bbox: tuple, size: tuple, host: int) -> bytes:
    """One rendered tile, from the cache if we have already asked for it.

    Cached the way Overpass responses are, and for the same reason: this is
    somebody else's public renderer, and re-running the build to change a
    colour should not send it seventy more requests.
    """
    key = f"{layer}-{bbox[0]:.0f}-{bbox[3]:.0f}-{size[0]}x{size[1]}.png"
    cached = CACHE_DIR / key
    if cached.exists():
        return cached.read_bytes()

    response = httpx.get(
        TILE_URL.format(host=host % TILE_HOSTS),
        params={
            "service": "WMS", "version": "1.1.1", "request": "GetMap",
            "layers": layer, "srs": "EPSG:25832",
            "bbox": ",".join(f"{v:.2f}" for v in bbox),
            "width": size[0], "height": size[1],
            "format": "image/png", "transparent": "true",
        },
        timeout=120.0,
        follow_redirects=True,
    )
    response.raise_for_status()
    if not response.content.startswith(b"\x89PNG"):
        # The service answers errors with 200 and an XML body.
        raise RuntimeError(
            f"{layer}: {response.content[:200].decode('utf-8', 'replace')}"
        )
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    cached.write_bytes(response.content)
    time.sleep(PAUSE_S)
    return response.content


def fetch_layer(layer: str, origin: tuple, width: int, height: int,
                resolution: float):
    """One whole layer, fetched tile by tile and classified into bands."""
    _require_pillow()
    canvas = Image.new("L", (width, height))
    for index, (left, top, right, bottom) in enumerate(_tile_boxes(width, height)):
        size = (right - left, bottom - top)
        bbox = (
            origin[0] + left * resolution,
            origin[1] - bottom * resolution,
            origin[0] + right * resolution,
            origin[1] - top * resolution,
        )
        raw = _fetch_tile(layer, bbox, size, index)
        canvas.paste(classify(Image.open(io.BytesIO(raw)).convert("RGBA")),
                     (left, top))
    return canvas


def run(bbox: tuple = VIEW_BBOX) -> dict:
    """Build the noise grid, the overlay and its description."""
    _require_pillow()
    origin, width, height = utm_extent(bbox, RESOLUTION_M)
    print(f"  {width} x {height} cells of {RESOLUTION_M:.0f} m, "
          f"{len(LAYERS)} layers")

    combined = Image.new("L", (width, height))
    for layer in LAYERS:
        combined = loudest(
            [combined, fetch_layer(layer, origin, width, height, RESOLUTION_M)]
        )
        print(f"    {layer}")

    # Before anything is written, so the grid a listing is filtered on and the
    # picture drawn over the streets are the same reading of the same data.
    gaps = combined.histogram()[0]
    combined = fill_holes(combined)
    filled = gaps - combined.histogram()[0]

    GEO_DIR.mkdir(parents=True, exist_ok=True)
    write_grid(GRID_PATH, combined, origin, RESOLUTION_M)
    overlay = render_overlay(combined, origin, RESOLUTION_M, bbox,
                             OVERLAY_GROUND_M)
    save_overlay(OVERLAY_PATH, overlay)
    META_PATH.write_text(
        json.dumps({
            "bounds": overlay_bounds(bbox),
            "legend": legend(),
            "attribution": ATTRIBUTION,
            "source": SOURCE_URL,
            "layers": list(LAYERS),
        }, ensure_ascii=False),
        encoding="utf-8",
    )

    return {
        "cells": width * height,
        "overlay": f"{overlay.width}x{overlay.height}",
        "bands": combined.histogram()[:len(DB_UPPER)],
        "filled": filled,
    }
