"""Projecting WGS84 into UTM zone 32N, which is the projection Denmark uses.

Its own module with nothing but `math` behind it, because both sides of the
noise feature need it and they may not share a dependency: `noise.py` builds
the grid and needs Pillow to do it, while `distances.py` samples the grid on
every ingest and must keep working with nothing installed beyond the standard
library. Same reason `layers.py` exists.

The series is Krueger's, carried to the sixth order in n. The older Snyder
form is simpler and good to a few millimetres near the central meridian, but
this zone reaches 3.75 degrees out from it at Helsingoer, where that form
starts to drift; a metre of error is enough to move a listing into the wrong
20 m cell of the noise grid.
"""

from __future__ import annotations

import math

# WGS84.
A_AXIS = 6_378_137.0
FLATTENING = 1 / 298.257223563

# UTM, northern hemisphere.
SCALE = 0.9996
FALSE_EASTING = 500_000.0
ZONE_32_MERIDIAN = 9.0

_n = FLATTENING / (2 - FLATTENING)
_A = (A_AXIS / (1 + _n)) * (1 + _n**2 / 4 + _n**4 / 64 + _n**6 / 256)

# Krueger's alpha series, the transverse-mercator expansion in n.
_ALPHA = (
    _n / 2 - 2 * _n**2 / 3 + 5 * _n**3 / 16 + 41 * _n**4 / 180
    - 127 * _n**5 / 288 + 7891 * _n**6 / 37800,
    13 * _n**2 / 48 - 3 * _n**3 / 5 + 557 * _n**4 / 1440
    + 281 * _n**5 / 630 - 1_983_433 * _n**6 / 1_935_360,
    61 * _n**3 / 240 - 103 * _n**4 / 140 + 15061 * _n**5 / 26880
    + 167_603 * _n**6 / 181_440,
    49561 * _n**4 / 161_280 - 179 * _n**5 / 168 + 6_601_661 * _n**6 / 7_257_600,
    34729 * _n**5 / 80640 - 3_418_889 * _n**6 / 1_995_840,
    212_378_941 * _n**6 / 319_334_400,
)

_SQRT_N = 2 * math.sqrt(_n) / (1 + _n)


def to_utm32(lat: float, lon: float) -> tuple[float, float]:
    """One WGS84 point as (easting, northing) in EPSG:25832, in metres."""
    phi = math.radians(lat)
    dlam = math.radians(lon - ZONE_32_MERIDIAN)
    sin_phi = math.sin(phi)

    # Conformal latitude, as the sinh of the isometric latitude corrected for
    # the ellipsoid.
    t = math.sinh(math.atanh(sin_phi) - _SQRT_N * math.atanh(_SQRT_N * sin_phi))
    xi = math.atan2(t, math.cos(dlam))
    eta = math.atanh(math.sin(dlam) / math.hypot(1, t))

    east, north = eta, xi
    for j, alpha in enumerate(_ALPHA, start=1):
        east += alpha * math.cos(2 * j * xi) * math.sinh(2 * j * eta)
        north += alpha * math.sin(2 * j * xi) * math.cosh(2 * j * eta)

    return FALSE_EASTING + SCALE * _A * east, SCALE * _A * north


def to_mercator(lat: float, lon: float) -> tuple[float, float]:
    """One WGS84 point as (x, y) in EPSG:3857, in metres.

    What the map itself draws in, so the noise picture has to be resampled
    into it. A sphere the size of the WGS84 semi-major axis, which is what
    makes web mercator web mercator rather than mercator.
    """
    return (
        A_AXIS * math.radians(lon),
        A_AXIS * math.log(math.tan(math.pi / 4 + math.radians(lat) / 2)),
    )


def from_mercator(x: float, y: float) -> tuple[float, float]:
    """One EPSG:3857 point back as (lat, lon).

    The overlay is resampled by walking backwards from each output pixel to
    the cell it came from, which is the direction that needs this one.
    """
    return (
        math.degrees(2 * math.atan(math.exp(y / A_AXIS)) - math.pi / 2),
        math.degrees(x / A_AXIS),
    )
