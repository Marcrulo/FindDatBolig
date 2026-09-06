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
import math
import time
import zlib
from dataclasses import dataclass
from pathlib import Path

import httpx

try:
    from PIL import Image, ImageChops, ImageFilter, ImageMath
except ImportError:                                         # pragma: no cover
    Image = ImageChops = ImageFilter = ImageMath = None

from .config import DATA_DIR, GEO_DIR, VIEW_BBOX
from .utm import from_mercator, to_mercator, to_utm32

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
    if Image is None:                                       # pragma: no cover
        raise RuntimeError(
            "building the noise layer needs Pillow: uv sync --extra noise"
        )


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
    """Write a classified image as the sampling grid.

    A JSON line and then the bands, one byte per cell, deflated. Not a PNG:
    the only reader is `distances.py`, which runs on every ingest and must not
    need Pillow to do it, and a byte per cell behind `zlib` is a format the
    standard library already has.
    """
    _require_pillow()
    header = {
        "format": _MAGIC,
        "crs": "EPSG:25832",
        "origin": list(origin),      # the north-west corner, in metres
        "resolution": resolution,
        "width": image.width,
        "height": image.height,
        "db_upper": list(DB_UPPER),
    }
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    Path(path).write_bytes(
        json.dumps(header).encode("utf-8")
        + b"\n"
        + zlib.compress(image.tobytes(), 9)
    )


@dataclass(frozen=True)
class NoiseGrid:
    """Band numbers on a UTM32 grid, and where each one sits.

    Sampling happens in the source's own projection, so the number a listing
    is filtered on has not been through a reprojection. The picture on the map
    has; a wash under the streets can afford it and a filter cannot.
    """

    origin: tuple[float, float]
    resolution: float
    width: int
    height: int
    bands: bytes

    @classmethod
    def load(cls, path) -> "NoiseGrid":
        raw = Path(path).read_bytes()
        head, _, body = raw.partition(b"\n")
        header = json.loads(head)
        if header.get("format") != _MAGIC:
            raise ValueError(f"{path} is not a noise grid")
        return cls(
            origin=tuple(header["origin"]),
            resolution=header["resolution"],
            width=header["width"],
            height=header["height"],
            bands=zlib.decompress(body),
        )

    def band(self, col: int, row: int) -> int:
        """The band in one cell, by grid position."""
        return self.bands[row * self.width + col]

    def band_at(self, lat: float, lon: float) -> int:
        """The band a point stands in, or 0 for a point off the grid.

        Off the grid is quiet rather than an error: the scrape reaches wider
        than the map does, and a home outside the view box is never served
        anyway.
        """
        east, north = to_utm32(lat, lon)
        col = int((east - self.origin[0]) // self.resolution)
        row = int((self.origin[1] - north) // self.resolution)
        if not (0 <= col < self.width and 0 <= row < self.height):
            return 0
        return self.band(col, row)

    def db_at(self, lat: float, lon: float) -> int:
        """The top of the band a point stands in, in dB Lden."""
        return DB_UPPER[self.band_at(lat, lon)]


# ---------- the picture the map draws ----------

# About this many metres on the ground per pixel of the overlay - the grid's
# own detail, and no more. Finer would be upscaling, and it is a wash under
# the streets rather than something anyone measures off.
OVERLAY_GROUND_M = 20.0

# How big a patch of the output shares one straight-line approximation of the
# projection. UTM and web mercator differ by a rotation of about three degrees
# over Zealand and a scale that drifts slowly with latitude; over 64 px - some
# two kilometres - a quad follows both to well inside a pixel.
_QUAD_PX = 64


def overlay_bounds(bbox: tuple = VIEW_BBOX) -> list[list[float]]:
    """The overlay's corners, as Leaflet wants them: [[s, w], [n, e]]."""
    south, west, north, east = bbox
    return [[south, west], [north, east]]


def render_overlay(bands, origin: tuple[float, float], resolution: float,
                   bbox: tuple = VIEW_BBOX):
    """Resample a UTM grid of bands into the projection the map draws in.

    Not a paste: UTM zone 32 and web mercator are rotated about three degrees
    apart over Zealand, so laying one over the other would put the contours in
    the wrong street by the eastern edge of the map. Every output pixel is
    walked back through mercator and into UTM instead - a quad at a time, and
    nearest-neighbour, because these are band numbers and the average of two
    bands is not a band.
    """
    _require_pillow()
    south, west, north, east = bbox
    left, bottom = to_mercator(south, west)
    right, top = to_mercator(north, east)

    # Mercator metres are stretched by 1/cos(latitude); undo that so the
    # resolution asked for is the resolution on the ground.
    step = OVERLAY_GROUND_M / math.cos(math.radians((south + north) / 2))
    width = max(1, round((right - left) / step))
    height = max(1, round((top - bottom) / step))

    def source(px: int, py: int) -> tuple[float, float]:
        lat, lon = from_mercator(
            left + px / width * (right - left),
            top - py / height * (top - bottom),
        )
        east_m, north_m = to_utm32(lat, lon)
        return ((east_m - origin[0]) / resolution,
                (origin[1] - north_m) / resolution)

    mesh = []
    for y0 in range(0, height, _QUAD_PX):
        y1 = min(y0 + _QUAD_PX, height)
        for x0 in range(0, width, _QUAD_PX):
            x1 = min(x0 + _QUAD_PX, width)
            corners = []
            # North-west, south-west, south-east, north-east: the order
            # Image.transform reads a quad in.
            for px, py in ((x0, y0), (x0, y1), (x1, y1), (x1, y0)):
                corners.extend(source(px, py))
            mesh.append(((x0, y0, x1, y1), tuple(corners)))

    return bands.transform(
        (width, height), Image.Transform.MESH, mesh,
        resample=Image.Resampling.NEAREST, fillcolor=0,
    )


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


# The wash is drawn on a ramp rather than in five flat colours. Ten steps
# between one band and the next, so a band still lands on its own colour
# exactly - a home is not shown a colour that is not on the scale - while the
# way from one to the next is graded instead of a wall.
RAMP_PER_BAND = 10
RAMP_STEPS = (len(DISPLAY_COLOURS) - 1) * RAMP_PER_BAND + 1

# How far the grading reaches, in overlay pixels of about 20 m. Enough that
# twenty-metre squares stop reading as a mosaic, little enough that a road
# still looks like a road.
SMOOTH_PX = 1.5


def _ramp() -> list[tuple[int, int, int]]:
    """The display colours, interpolated into RAMP_STEPS of one scale."""
    span = len(DISPLAY_COLOURS) - 1
    steps = []
    for i in range(RAMP_STEPS):
        at = i / (RAMP_STEPS - 1) * span
        low = min(int(at), span - 1)
        f = at - low
        steps.append(tuple(
            round(DISPLAY_COLOURS[low][k]
                  + (DISPLAY_COLOURS[low + 1][k] - DISPLAY_COLOURS[low][k]) * f)
            for k in range(3)
        ))
    return steps


def _graded(overlay):
    """The band overlay as ramp positions, graded across band boundaries.

    The blur is normalised - divided by the same blur of the drawn area -
    because a plain one falls away towards nothing at every edge and would
    draw a pale rim round every region it touched.
    """
    span = len(DISPLAY_COLOURS) - 1
    drawn = overlay.point(lambda band: 255 if band else 0)
    # Spread the bands evenly over the full range, and round rather than
    # truncate: an integer step here would drift a band off its own colour.
    level = overlay.point(lambda band: round(max(0, band - 1) * 255 / span))
    blurred = level.filter(ImageFilter.GaussianBlur(SMOOTH_PX))
    weight = drawn.filter(ImageFilter.GaussianBlur(SMOOTH_PX))
    # +1 keeps the division defined where nothing at all was drawn nearby.
    share = ImageMath.lambda_eval(
        lambda a: a["convert"](
            a["level"] * 255 / a["max"](a["weight"], 1), "L"
        ),
        level=blurred, weight=weight,
    )
    steps = share.point(
        lambda v: 1 + min(RAMP_STEPS - 1, round(v / 255 * (RAMP_STEPS - 1)))
    )
    graded = Image.new("L", overlay.size)          # 0 stays "nothing drawn"
    graded.paste(steps, (0, 0), drawn)
    return graded


def save_overlay(path, overlay) -> None:
    """Write the overlay as a paletted PNG in the display colours.

    A ramp of forty-odd colours over a mostly empty picture still compresses
    to a few hundred kilobytes, and costs a good deal less than the same
    picture in full colour would.
    """
    _require_pillow()
    painted = Image.frombytes("P", overlay.size, _graded(overlay).tobytes())
    # Entry 0 is see-through, but it is also what a browser blends towards
    # wherever it scales the overlay up. Black there would ring every quiet
    # area with a dark halo, so it is the palest colour on the scale.
    entries = [DISPLAY_COLOURS[0], *_ramp()]
    painted.putpalette(
        [v for c in entries for v in c] + [0] * 3 * (256 - len(entries))
    )
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    painted.save(path, optimize=True, transparency=0)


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


def utm_extent(bbox: tuple, resolution: float) -> tuple[tuple[float, float], int, int]:
    """The grid that covers a lat/lon box: its north-west corner and its size.

    All four corners, not two. UTM is not aligned with the meridians, so the
    view box is a quadrilateral in it and its north-west corner sits nearly
    3 km west of its south-west one - project only the opposite pair and the
    top-left of the map falls outside the grid.
    """
    south, west, north, east = bbox
    corners = [to_utm32(lat, lon) for lat in (south, north) for lon in (west, east)]
    eastings = [e for e, _ in corners]
    northings = [n for _, n in corners]
    origin = (min(eastings), max(northings))
    return (
        origin,
        math.ceil((max(eastings) - origin[0]) / resolution),
        math.ceil((origin[1] - min(northings)) / resolution),
    )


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
    overlay = render_overlay(combined, origin, RESOLUTION_M, bbox)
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
