"""Grids on UTM32 and the washes drawn from them.

What the noise layer and the two water layers have in common: a raster in the
source's own projection, one byte a cell, that listings are sampled from; and
a picture of it reprojected to web mercator for the map. Each layer decides
what its bytes mean. None of this does.

Pillow is needed to write either file and never to read a grid back, because
reading happens on every ingest and the weekly build does not install it.
"""

from __future__ import annotations

import hashlib
import json
import math
import zlib
from dataclasses import dataclass
from pathlib import Path

try:
    from PIL import Image, ImageFilter, ImageMath
except ImportError:                                         # pragma: no cover
    Image = ImageFilter = ImageMath = None

from .config import VIEW_BBOX
from .utm import from_mercator, to_mercator, to_utm32


def require_pillow(command: str) -> None:
    if Image is None:                                       # pragma: no cover
        raise RuntimeError(
            f"building the {command} layer needs Pillow: uv sync --extra noise"
        )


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


# ---------- the grid, which is what a listing is filtered on ----------

def write_grid(path, image, origin: tuple[float, float], resolution: float,
               magic: str, **extra) -> None:
    """Write a greyscale image as a sampling grid.

    A JSON line and then the cells, one byte each, deflated. Not a PNG: the
    only reader is `distances.py`, which runs on every ingest and must not
    need Pillow to do it, and a byte per cell behind `zlib` is a format the
    standard library already has. `extra` goes into the header after the
    fields every grid has.
    """
    header = {
        "format": magic,
        "crs": "EPSG:25832",
        "origin": list(origin),      # the north-west corner, in metres
        "resolution": resolution,
        "width": image.width,
        "height": image.height,
        **extra,
    }
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    Path(path).write_bytes(
        json.dumps(header).encode("utf-8")
        + b"\n"
        + zlib.compress(image.tobytes(), 9)
    )


@dataclass(frozen=True)
class Grid:
    """Cells on a UTM32 grid, and where each one sits.

    Sampling happens in the source's own projection, so the number a listing
    is filtered on has not been through a reprojection. The picture on the map
    has; a wash under the streets can afford it and a filter cannot.
    """

    origin: tuple[float, float]
    resolution: float
    width: int
    height: int
    bands: bytes

    # Which grid file this class reads. A subclass names its own, so a noise
    # grid cannot be loaded as a rain grid by passing the wrong path.
    MAGIC = None

    @classmethod
    def load(cls, path):
        raw = Path(path).read_bytes()
        head, _, body = raw.partition(b"\n")
        header = json.loads(head)
        if header.get("format") != cls.MAGIC:
            raise ValueError(f"{path} is not a {cls.MAGIC} file")
        return cls(
            origin=tuple(header["origin"]),
            resolution=header["resolution"],
            width=header["width"],
            height=header["height"],
            bands=zlib.decompress(body),
        )

    def band(self, col: int, row: int) -> int:
        """The value in one cell, by grid position."""
        return self.bands[row * self.width + col]

    def cell_at(self, lat: float, lon: float) -> tuple[int, int]:
        """The grid position a point falls in, which may be off the grid."""
        east, north = to_utm32(lat, lon)
        return (int((east - self.origin[0]) // self.resolution),
                int((self.origin[1] - north) // self.resolution))

    def band_at(self, lat: float, lon: float) -> int:
        """The value a point stands in, or 0 for a point off the grid.

        Off the grid is 0 rather than an error: the scrape reaches wider than
        the map does, and a home outside the view box is never served anyway.
        """
        col, row = self.cell_at(lat, lon)
        if not (0 <= col < self.width and 0 <= row < self.height):
            return 0
        return self.band(col, row)

    def cells_near(self, lat: float, lon: float, radius_m: float) -> list[int]:
        """Every cell whose centre is within `radius_m`, as its value.

        Measured from the point to each cell's centre, so a disc and not a
        square: a square reaches 40% further along its diagonals. A cell off
        the edge of the grid is there as 0, so a disc is the same size
        wherever it falls.
        """
        east, north = to_utm32(lat, lon)
        # Fractional grid position, so the distances below are to the point
        # itself rather than to the corner of the cell it happens to be in.
        x = (east - self.origin[0]) / self.resolution
        y = (self.origin[1] - north) / self.resolution
        reach = radius_m / self.resolution
        cells = []
        for row in range(math.floor(y - reach), math.floor(y + reach) + 1):
            for col in range(math.floor(x - reach), math.floor(x + reach) + 1):
                if (col + 0.5 - x) ** 2 + (row + 0.5 - y) ** 2 > reach ** 2:
                    continue
                inside = 0 <= col < self.width and 0 <= row < self.height
                cells.append(self.bands[row * self.width + col] if inside else 0)
        return cells


def fill_gaps(bands, size: int):
    """Close gaps narrower than `size` from what surrounds them, and only those.

    A closing - a dilation and then an erosion - on its own would also raise
    every measured cell next to a higher one. So it is applied only where
    nothing was drawn, and every drawn cell keeps its value.
    """
    closed = (bands.filter(ImageFilter.MaxFilter(size))
                   .filter(ImageFilter.MinFilter(size)))
    # Where anything at all was drawn, keep it.
    measured = bands.point(lambda band: 255 if band else 0)
    filled = closed.copy()
    filled.paste(bands, (0, 0), measured)
    return filled


# ---------- the picture the map draws ----------

# How big a patch of the output shares one straight-line approximation of the
# projection. UTM and web mercator differ by a rotation of about three degrees
# over Zealand and a scale that drifts slowly with latitude; over 64 px - some
# two kilometres - a quad follows both to well inside a pixel.
_QUAD_PX = 64


def image_ref(path) -> str:
    """The overlay's file name with a fingerprint of its contents.

    The description of an overlay says which corners its picture spans, and
    it only holds for that picture. A browser that keeps an old PNG while
    fetching a new description stretches the old picture over the new
    corners - which is what cropping the view did, shifting every wash by up
    to a few kilometres until a hard reload. Naming the exact PNG in the
    description makes the pair travel together.
    """
    digest = hashlib.sha256(Path(path).read_bytes()).hexdigest()[:12]
    return f"{Path(path).name}?v={digest}"


def overlay_bounds(bbox: tuple = VIEW_BBOX) -> list[list[float]]:
    """The overlay's corners, as Leaflet wants them: [[s, w], [n, e]]."""
    south, west, north, east = bbox
    return [[south, west], [north, east]]


def render_overlay(bands, origin: tuple[float, float], resolution: float,
                   bbox: tuple = VIEW_BBOX, ground_m: float = 20.0):
    """Resample a UTM grid into the projection the map draws in.

    Not a paste: UTM zone 32 and web mercator are rotated about three degrees
    apart over Zealand, so laying one over the other would put the contours in
    the wrong street by the eastern edge of the map. Every output pixel is
    walked back through mercator and into UTM instead - a quad at a time, and
    nearest-neighbour, because these are band numbers and the average of two
    bands is not a band. `ground_m` is about how many metres one output pixel
    covers.
    """
    south, west, north, east = bbox
    left, bottom = to_mercator(south, west)
    right, top = to_mercator(north, east)

    # Mercator metres are stretched by 1/cos(latitude); undo that so the
    # resolution asked for is the resolution on the ground.
    step = ground_m / math.cos(math.radians((south + north) / 2))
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


# The wash is drawn on a ramp rather than in flat colours. Ten steps between
# one band and the next, so a band still lands on its own colour exactly - a
# home is not shown a colour that is not on the scale - while the way from one
# to the next is graded instead of a wall.
RAMP_PER_BAND = 10

# How far the grading reaches, in overlay pixels. Enough that the grid's
# squares stop reading as a mosaic, little enough that a road still looks
# like a road.
SMOOTH_PX = 1.5


def ramp(colours, per_band: int = RAMP_PER_BAND) -> list[tuple[int, int, int]]:
    """The colours of a scale, interpolated into one continuous ramp."""
    span = len(colours) - 1
    count = span * per_band + 1
    steps = []
    for i in range(count):
        at = i / (count - 1) * span
        low = min(int(at), span - 1)
        f = at - low
        steps.append(tuple(
            round(colours[low][k] + (colours[low + 1][k] - colours[low][k]) * f)
            for k in range(3)
        ))
    return steps


def graded(overlay, bands: int, per_band: int = RAMP_PER_BAND,
           smooth_px: float = SMOOTH_PX):
    """The band overlay as ramp positions, graded across band boundaries.

    The blur is normalised - divided by the same blur of the drawn area -
    because a plain one falls away towards nothing at every edge and would
    draw a pale rim round every region it touched.
    """
    span = bands - 1
    count = span * per_band + 1
    drawn = overlay.point(lambda band: 255 if band else 0)
    # Spread the bands evenly over the full range, and round rather than
    # truncate: an integer step here would drift a band off its own colour.
    level = overlay.point(lambda band: round(max(0, band - 1) * 255 / span))
    blurred = level.filter(ImageFilter.GaussianBlur(smooth_px))
    weight = drawn.filter(ImageFilter.GaussianBlur(smooth_px))
    # +1 keeps the division defined where nothing at all was drawn nearby.
    share = ImageMath.lambda_eval(
        lambda a: a["convert"](
            a["level"] * 255 / a["max"](a["weight"], 1), "L"
        ),
        level=blurred, weight=weight,
    )
    steps = share.point(
        lambda v: 1 + min(count - 1, round(v / 255 * (count - 1)))
    )
    out = Image.new("L", overlay.size)          # 0 stays "nothing drawn"
    out.paste(steps, (0, 0), drawn)
    return out


def save_overlay(path, overlay, colours, smooth_px: float = SMOOTH_PX) -> None:
    """Write a band overlay as a paletted PNG on a ramp through `colours`.

    `colours` runs from band 1 up. A ramp of forty-odd colours over a mostly
    empty picture still compresses to a few hundred kilobytes, and costs a
    good deal less than the same picture in full colour would.
    """
    painted = Image.frombytes("P", overlay.size,
                              graded(overlay, len(colours),
                                     smooth_px=smooth_px).tobytes())
    # Entry 0 is see-through, but it is also what a browser blends towards
    # wherever it scales the overlay up. Black there would ring every quiet
    # area with a dark halo, so it is the palest colour on the scale.
    entries = [colours[0], *ramp(colours)]
    painted.putpalette(
        [v for c in entries for v in c] + [0] * 3 * (256 - len(entries))
    )
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    painted.save(path, optimize=True, transparency=0)
