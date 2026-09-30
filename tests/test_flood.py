"""Turning the rain and sea-rise tiles into a grid we can filter on."""

import io

import httpx
import pytest

from finddatbolig import flood, raster
from finddatbolig.config import VIEW_BBOX
from finddatbolig.utm import to_utm32

Image = pytest.importorskip("PIL.Image")


def test_the_scenarios_are_the_layers_dataforsyningen_names():
    assert flood.RAIN.scenarios[0] == (15, "bluespot_ekstremregn_0_015")
    assert flood.RAIN.scenarios[-1] == (150, "bluespot_ekstremregn_0_150")
    layers = dict(flood.SEA.scenarios)
    assert layers[0.5] == "havvandpaaland_0_5"
    assert layers[1] == "havvandpaaland_1"
    assert layers[2.5] == "havvandpaaland_2_5"
    assert layers[6] == "havvandpaaland_6"


def test_severity_reads_back_as_the_smallest_scenario_it_is_wet_in():
    # A cell wet in all ten rain scenarios was wet at the first, 15 mm; wet
    # in only one, it is the largest, 150 mm.
    assert flood.RAIN.amount(10) == 15
    assert flood.RAIN.amount(1) == 150
    assert flood.SEA.amount(9) == 0.5
    assert flood.SEA.amount(1) == 6


def test_dry_everywhere_is_zero_not_missing():
    assert flood.RAIN.amount(0) == 0
    assert flood.SEA.amount(0) == 0


def test_a_pixel_is_water_when_at_least_half_of_it_is():
    # The tiles are the full render shrunk: alpha 192 is a pixel of water,
    # 96 is half of one, and a faint fringe along a kerb is not a pool.
    img = Image.new("RGBA", (4, 1))
    img.putdata([(100, 140, 210, 192), (100, 140, 210, 96),
                 (100, 140, 210, 95), (0, 0, 0, 0)])
    assert list(flood.wet(img).get_flattened_data()) == [255, 255, 0, 0]


def test_the_tiles_cover_the_whole_view_box():
    col0, col1, row0, row1 = flood.tile_range(VIEW_BBOX)
    west, north = flood.grid_origin(col0, row0)
    east, south = flood.grid_origin(col1 + 1, row1 + 1)
    for lat in (VIEW_BBOX[0], VIEW_BBOX[2]):
        for lon in (VIEW_BBOX[1], VIEW_BBOX[3]):
            e, n = to_utm32(lat, lon)
            assert west <= e < east and south < n <= north


def test_the_grid_origin_sits_on_the_tile_matrix():
    # The tiles are pasted in whole, so the grid has to start where a tile
    # does or every listing would be read off the wrong cell.
    west, north = flood.grid_origin(344, 171)
    assert (west - flood.MATRIX_ORIGIN[0]) / flood.TILE_M == pytest.approx(344)
    assert (flood.MATRIX_ORIGIN[1] - north) / flood.TILE_M == pytest.approx(171)
    assert flood.TILE_M == pytest.approx(1638.4)


# ---------- sampling ----------

# A small grid of 6.4 m cells hung off a point in central Copenhagen, with
# the home standing in the middle of cell (10, 10).
ORIGIN = (724_000.0, 6_176_000.0)
HOME = (10.5, 10.5)


def home_latlon():
    """Where the middle of cell (10, 10) is, as a listing would carry it."""
    target = (ORIGIN[0] + HOME[0] * flood.RESOLUTION_M,
              ORIGIN[1] - HOME[1] * flood.RESOLUTION_M)
    # Invert to_utm32 by a few steps of Newton: good to well under a
    # millimetre, which is all a test that counts cells needs.
    lat, lon = 55.68, 12.57
    for _ in range(6):
        e, n = to_utm32(lat, lon)
        de, dn = target[0] - e, target[1] - n
        lat += dn / 111_320
        lon += de / (111_320 * 0.5634)
    return lat, lon


def a_grid(tmp_path, cells):
    img = Image.new("L", (21, 21))
    img.putdata([cells.get((c, r), 0) for r in range(21) for c in range(21)])
    path = tmp_path / "rain.grid"
    flood.write_grid(path, img, ORIGIN, flood.RAIN)
    return flood.FloodGrid.load(path)


# A 20 m disc round the home is 29 cells of 6.4 m; a quarter of it is eight.
# These cells are east of the home and all inside the disc.
EAST_EIGHT = [(c, r) for c in (11, 12) for r in (8, 9, 10, 11)]


def cells(value, where):
    return {cell: value for cell in where}


def test_the_disc_round_a_home_is_29_cells(tmp_path):
    assert len(a_grid(tmp_path, {}).cells_near(*home_latlon(), 20.0)) == 29


def test_a_quarter_of_the_ground_under_water_makes_the_home_wet(tmp_path):
    # The home's own cell is the building, and dry; the yard beside it holds
    # water from 45 mm - wet in eight of the ten scenarios.
    grid = a_grid(tmp_path, cells(8, EAST_EIGHT))
    assert flood.RAIN.amount(grid.severity_near(*home_latlon())) == 45


def test_a_puddle_short_of_a_quarter_does_not(tmp_path):
    grid = a_grid(tmp_path, cells(8, EAST_EIGHT[:7]))
    assert grid.severity_near(*home_latlon()) == 0


def test_a_small_early_puddle_does_not_decide_it_for_the_rest(tmp_path):
    # Five cells wet from 15 mm is not a quarter of the ground; those five
    # and three more wet from 45 mm is, so 45 mm is the answer.
    where = cells(8, EAST_EIGHT)
    where.update(cells(10, EAST_EIGHT[:5]))
    grid = a_grid(tmp_path, where)
    assert flood.RAIN.amount(grid.severity_near(*home_latlon())) == 45


def test_the_reach_is_a_disc_not_a_square(tmp_path):
    # Twelve cells in the corners of the 7x7 square round the home, all
    # more than 20 m away. A square would count them; the disc does not.
    corners = [(10 + dx, 10 + dy) for dx in (-3, -2, 2, 3) for dy in (-3, -2, 2, 3)
               if dx * dx + dy * dy > 9.77]
    assert len(corners) == 12
    assert a_grid(tmp_path, cells(5, corners)).severity_near(*home_latlon()) == 0


def test_the_edge_of_the_grid_counts_as_dry_ground(tmp_path):
    # A grid that starts two cells east of the home and is wet everywhere:
    # six of the disc's 29 cells fall on it. Counted against the whole disc
    # that is short of a quarter; counted against only the cells the grid
    # covers it would be all of them.
    img = Image.new("L", (21, 21), 9)
    path = tmp_path / "edge.grid"
    flood.write_grid(path, img, (ORIGIN[0] + 12 * flood.RESOLUTION_M, ORIGIN[1]),
                     flood.RAIN)
    grid = flood.FloodGrid.load(path)
    lat, lon = home_latlon()
    assert sum(1 for v in grid.cells_near(lat, lon, 20.0) if v) == 6
    assert grid.severity_near(lat, lon) == 0


def test_a_home_off_the_grid_is_dry_rather_than_an_error(tmp_path):
    assert a_grid(tmp_path, {(10, 10): 9}).severity_near(48.85, 2.35) == 0


def test_the_grid_survives_the_round_trip(tmp_path):
    grid = a_grid(tmp_path, {(0, 0): 1, (20, 20): 10})
    assert (grid.width, grid.height, grid.resolution) == (21, 21, 6.4)
    assert grid.band(0, 0) == 1 and grid.band(20, 20) == 10


def test_a_flood_grid_is_not_mistaken_for_a_noise_grid(tmp_path):
    from finddatbolig import noise
    grid_path = tmp_path / "noise.grid"
    noise.write_grid(grid_path, Image.new("L", (2, 2)), ORIGIN, 20.0)
    with pytest.raises(ValueError):
        flood.FloodGrid.load(grid_path)


# ---------- fetching ----------

def png(alpha_rows):
    """A 256 px tile whose first rows have the given alpha, the rest empty."""
    img = Image.new("RGBA", (flood.TILE_PX, flood.TILE_PX))
    for y, a in enumerate(alpha_rows):
        for x in range(flood.TILE_PX):
            img.putpixel((x, y), (100, 140, 210, a))
    buf = io.BytesIO()
    img.save(buf, "PNG")
    return buf.getvalue()


def test_the_scenarios_stack_into_one_grid(tmp_path, monkeypatch):
    # Row 0 is wet from 15 mm, row 1 only at 150 mm, row 2 never.
    monkeypatch.setattr(flood, "GEO_DIR", tmp_path)
    monkeypatch.setattr(flood.Flood, "grid_path",
                        property(lambda f: tmp_path / f"{f.name}.grid"))
    monkeypatch.setattr(flood.Flood, "overlay_path",
                        property(lambda f: tmp_path / f"{f.name}.png"))
    monkeypatch.setattr(flood.Flood, "meta_path",
                        property(lambda f: tmp_path / f"{f.name}.json"))
    monkeypatch.setenv(flood.TOKEN_ENV, "secret")

    asked = []

    def fake_fetch(layer_set, layer, row, col, key):
        asked.append((layer, row, col))
        largest = layer == flood.RAIN.scenarios[-1][1]
        return png([192, 192 if largest else 0])

    # One tile's worth of view box, round City Hall.
    e, n = 724_353, 6_175_782
    col = int((e - flood.MATRIX_ORIGIN[0]) // flood.TILE_M)
    row = int((flood.MATRIX_ORIGIN[1] - n) // flood.TILE_M)
    west, north = flood.grid_origin(col, row)
    bbox = _latlon_box_inside(west, north)

    flood.run(flood.RAIN, bbox, grid_bbox=bbox, fetch=fake_fetch)
    grid = flood.FloodGrid.load(tmp_path / "rain.grid")
    assert grid.band(0, 0) == 10
    assert grid.band(0, 1) == 1
    assert grid.band(0, 2) == 0
    # The largest scenario was asked about the tile first.
    assert asked[0][0] == flood.RAIN.scenarios[-1][1]


def test_a_tile_dry_in_the_largest_scenario_is_not_asked_again(tmp_path, monkeypatch):
    monkeypatch.setattr(flood.Flood, "grid_path",
                        property(lambda f: tmp_path / f"{f.name}.grid"))
    monkeypatch.setattr(flood.Flood, "overlay_path",
                        property(lambda f: tmp_path / f"{f.name}.png"))
    monkeypatch.setattr(flood.Flood, "meta_path",
                        property(lambda f: tmp_path / f"{f.name}.json"))
    monkeypatch.setattr(flood, "GEO_DIR", tmp_path)
    monkeypatch.setenv(flood.TOKEN_ENV, "secret")
    asked = []

    def fake_fetch(layer_set, layer, row, col, key):
        asked.append(layer)
        return png([])

    west, north = flood.grid_origin(386, 197)
    box = _latlon_box_inside(west, north)
    flood.run(flood.SEA, box, grid_bbox=box, fetch=fake_fetch)
    assert asked == [flood.SEA.scenarios[-1][1]]


def _latlon_box_inside(west, north):
    """A lat/lon box well inside the one tile whose corner is given."""
    from finddatbolig.utm import to_utm32 as fwd
    # Walk from a guess to the point 400 m in from the corner, then take a
    # box a few hundred metres across round it.
    lat, lon = 55.68, 12.57
    for _ in range(6):
        e, n = fwd(lat, lon)
        lat += (north - 400 - n) / 111_320
        lon += (west + 400 - e) / (111_320 * 0.5634)
    return (lat - 0.002, lon - 0.003, lat, lon)


def test_the_token_never_reaches_an_error_message(tmp_path, monkeypatch):
    monkeypatch.setattr(flood, "CACHE_DIR", tmp_path)
    monkeypatch.setattr(flood, "RETRY_S", 0)

    def refused(url, params, timeout):
        request = httpx.Request("GET", url, params=params)
        raise httpx.ConnectError(f"cannot reach {request.url}", request=request)

    with pytest.raises(RuntimeError) as err:
        flood.fetch_tile(flood.RAIN, "bluespot_ekstremregn_0_015", 1, 2,
                         "s3cr3t-token", get=refused)
    assert "s3cr3t-token" not in str(err.value)
    # Nor into the traceback, by way of the exception it was raised from.
    assert err.value.__cause__ is None and err.value.__context__ is None


def test_a_refused_tile_names_the_status_and_not_the_url(tmp_path, monkeypatch):
    monkeypatch.setattr(flood, "CACHE_DIR", tmp_path)

    def forbidden(url, params, timeout):
        return httpx.Response(403, text="nope",
                              request=httpx.Request("GET", url, params=params))

    with pytest.raises(RuntimeError, match="HTTP 403") as err:
        flood.fetch_tile(flood.SEA, "havvandpaaland_1", 1, 2, "s3cr3t-token",
                         get=forbidden)
    assert "s3cr3t-token" not in str(err.value)


def test_a_fetched_tile_is_cached_and_not_asked_for_twice(tmp_path, monkeypatch):
    monkeypatch.setattr(flood, "CACHE_DIR", tmp_path)
    monkeypatch.setattr(flood, "PAUSE_S", 0)
    calls = []

    def ok(url, params, timeout):
        calls.append(url)
        return httpx.Response(200, content=png([]))

    for _ in range(2):
        flood.fetch_tile(flood.RAIN, "bluespot_ekstremregn_0_015", 1, 2, "k", get=ok)
    assert len(calls) == 1


def test_a_missing_token_says_where_to_put_one(tmp_path, monkeypatch):
    monkeypatch.delenv(flood.TOKEN_ENV, raising=False)
    monkeypatch.setattr(flood, "TOKEN_PATH", tmp_path / "absent")
    with pytest.raises(RuntimeError, match=flood.TOKEN_ENV):
        flood.token()


# ---------- the picture ----------

def test_the_legend_runs_smallest_scenario_first_and_deepest_first():
    legend = flood.legend(flood.RAIN)
    assert [s["value"] for s in legend] == [mm for mm, _ in flood.RAIN.scenarios]
    lightness = [sum(int(s["colour"][i:i + 2], 16) for i in (1, 3, 5))
                 for s in legend]
    assert lightness == sorted(lightness)


def test_every_severity_has_its_own_colour():
    for layer in flood.FLOODS.values():
        colours = flood.display_colours(layer)
        assert len(colours) == len(layer.scenarios)
        assert len(set(colours)) == len(colours)
        assert colours[0] == layer.anchors[0] and colours[-1] == layer.anchors[-1]


def test_the_map_draws_what_a_home_there_would_read():
    # A pool 8 cells square wet from 15 mm, and a lone wet cell. The pool's
    # middle reads wet, like a home there; the lone cell does not, because a
    # home beside it would not either.
    img = Image.new("L", (40, 40))
    for x in range(5, 13):
        for y in range(5, 13):
            img.putpixel((x, y), 10)
    img.putpixel((30, 30), 10)
    out = flood.reading(img, 10)
    assert out.getpixel((9, 9)) == 10
    assert out.getpixel((30, 30)) == 0
    assert out.getpixel((25, 5)) == 0


def test_the_reading_keeps_the_later_scenario_where_the_early_one_is_too_small():
    # Two cells wet from 15 mm inside a pool wet from 90 mm: the ground round
    # them is mostly 90 mm water, so that is what the map says there.
    img = Image.new("L", (30, 30))
    for x in range(5, 20):
        for y in range(5, 20):
            img.putpixel((x, y), 5)
    img.putpixel((12, 12), 10)
    img.putpixel((13, 12), 10)
    assert flood.reading(img, 10).getpixel((12, 12)) == 5


def test_a_timeout_is_tried_again_before_it_fails_the_run(tmp_path, monkeypatch):
    monkeypatch.setattr(flood, "CACHE_DIR", tmp_path)
    monkeypatch.setattr(flood, "RETRY_S", 0)
    monkeypatch.setattr(flood, "PAUSE_S", 0)
    calls = []

    def flaky(url, params, timeout):
        calls.append(url)
        if len(calls) < 3:
            raise httpx.ConnectTimeout("slow", request=httpx.Request("GET", url))
        return httpx.Response(200, content=png([]))

    flood.fetch_tile(flood.RAIN, "bluespot_ekstremregn_0_015", 1, 2, "k", get=flaky)
    assert len(calls) == 3


def test_a_refusal_is_not_retried(tmp_path, monkeypatch):
    # A 403 is the token, and asking again will not change it.
    monkeypatch.setattr(flood, "CACHE_DIR", tmp_path)
    monkeypatch.setattr(flood, "RETRY_S", 0)
    calls = []

    def forbidden(url, params, timeout):
        calls.append(url)
        return httpx.Response(403)

    with pytest.raises(RuntimeError, match="HTTP 403"):
        flood.fetch_tile(flood.RAIN, "bluespot_ekstremregn_0_015", 1, 2, "k", get=forbidden)
    assert len(calls) == 1


def test_a_smoothed_outline_drops_specks_and_fills_pinholes():
    img = Image.new("L", (20, 20))
    for x in range(4, 16):
        for y in range(4, 16):
            img.putpixel((x, y), 5)
    img.putpixel((9, 9), 0)      # a pinhole in the pool
    img.putpixel((1, 18), 7)     # a speck on its own
    out = flood.smooth_outline(img, 0.8)
    assert out.getpixel((9, 9)) == 5
    assert out.getpixel((1, 18)) == 0
    # Inside the pool nothing changes.
    assert out.getpixel((6, 12)) == 5


def test_rain_is_smoothed_harder_than_sea():
    assert flood.RAIN.outline_px > flood.SEA.outline_px > 0
    assert flood.RAIN.grade_px > flood.SEA.grade_px


def test_gap_filling_leaves_drawn_cells_alone_and_wide_gaps_open():
    img = Image.new("L", (20, 20))
    for x in range(20):
        for y in range(20):
            if not (8 <= x <= 12):          # a dry strip five wide
                img.putpixel((x, y), 3)
    img.putpixel((3, 3), 0)                  # a building
    img.putpixel((15, 15), 9)                # a measured cell louder than around it
    out = raster.fill_gaps(img, 3)
    assert out.getpixel((3, 3)) == 3
    assert out.getpixel((10, 10)) == 0
    assert out.getpixel((15, 15)) == 9


def test_the_grids_cover_the_whole_view():
    # The grids keep a fixed extent so the view can be cropped without
    # re-reading every home; that only works while the view stays inside it.
    from finddatbolig.config import GRID_BBOX
    south, west, north, east = VIEW_BBOX
    assert GRID_BBOX[0] <= south and GRID_BBOX[1] <= west
    assert GRID_BBOX[2] >= north and GRID_BBOX[3] >= east


def test_an_overlay_is_named_with_a_fingerprint_of_its_picture(tmp_path):
    # A browser holding an old picture would stretch it over new bounds;
    # the fingerprint changes with the picture, so the pair cannot split.
    png = tmp_path / "rain.png"
    png.write_bytes(b"one picture")
    first = raster.image_ref(png)
    png.write_bytes(b"another picture")
    assert first.startswith("rain.png?v=")
    assert raster.image_ref(png) != first
