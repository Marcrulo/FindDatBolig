"""Projecting WGS84 into UTM zone 32N, which is what the noise grid is in."""

import pytest

from finddatbolig.utm import to_utm32

# Reference eastings and northings from PROJ (EPSG:4326 -> EPSG:25832).
REFERENCE = [
    ("Copenhagen City Hall", 55.6759, 12.5683, 724353.074, 6175781.780),
    ("Roskilde", 55.6415, 12.0803, 693852.240, 6170484.079),
    ("Helsingoer", 56.0361, 12.6118, 724994.054, 6215982.277),
    ("Koege", 55.4581, 12.1823, 701204.292, 6150374.786),
    ("view bbox SW", 55.45, 11.95, 686559.941, 6148825.949),
    ("view bbox NE", 56.06, 12.75, 733454.059, 6219099.266),
    ("view bbox NW", 56.06, 11.95, 683669.368, 6216681.584),
    ("view bbox SE", 55.45, 12.75, 737129.420, 6151264.010),
]


@pytest.mark.parametrize("name,lat,lon,easting,northing", REFERENCE)
def test_matches_proj_to_the_millimetre(name, lat, lon, easting, northing):
    # A metre of error moves a listing across a 20 m cell often enough to
    # change which noise band it is filtered into.
    east, north = to_utm32(lat, lon)
    assert east == pytest.approx(easting, abs=0.01)
    assert north == pytest.approx(northing, abs=0.01)


def test_the_central_meridian_sits_at_the_false_easting():
    east, _ = to_utm32(55.7, 9.0)
    assert east == pytest.approx(500_000.0, abs=0.01)


def test_east_and_north_increase_with_longitude_and_latitude():
    east, north = to_utm32(55.7, 12.5)
    assert to_utm32(55.7, 12.6)[0] > east
    assert to_utm32(55.8, 12.5)[1] > north


# The map draws in web mercator, so the picture has to be reprojected into it
# even though the sampling grid stays in UTM. Reference values from PROJ
# (EPSG:4326 -> EPSG:3857).
MERCATOR = [
    ("Copenhagen City Hall", 55.6759, 12.5683, 1399096.756, 7494165.207),
    ("Roskilde", 55.6415, 12.0803, 1344772.845, 7487376.968),
    ("view bbox SW", 55.45, 11.95, 1330267.915, 7449696.349),
    ("view bbox NE", 56.06, 12.75, 1419323.508, 7570369.243),
    ("null island", 0.0, 0.0, 0.0, 0.0),
]


@pytest.mark.parametrize("name,lat,lon,x,y", MERCATOR)
def test_web_mercator_matches_proj(name, lat, lon, x, y):
    from finddatbolig.utm import to_mercator

    east, north = to_mercator(lat, lon)
    assert east == pytest.approx(x, abs=0.01)
    assert north == pytest.approx(y, abs=0.01)


@pytest.mark.parametrize("name,lat,lon,x,y", MERCATOR)
def test_web_mercator_comes_back(name, lat, lon, x, y):
    # The overlay is resampled by walking backwards from each output pixel,
    # so the inverse is on the path of every noise render.
    from finddatbolig.utm import from_mercator

    back_lat, back_lon = from_mercator(x, y)
    # The reference coordinates are rounded to the millimetre, which is about
    # a hundredth of a microdegree of slop before this even runs.
    assert back_lat == pytest.approx(lat, abs=1e-7)
    assert back_lon == pytest.approx(lon, abs=1e-7)
