"""Turning Miljoestyrelsen's noise renders into a grid we can filter on."""

import pytest

from finddatbolig import noise
from finddatbolig.config import VIEW_BBOX
from finddatbolig.utm import to_mercator, to_utm32

Image = pytest.importorskip("PIL.Image")


def rgba(pixels):
    """A 1-pixel-tall RGBA image from a list of (r, g, b, a)."""
    img = Image.new("RGBA", (len(pixels), 1))
    img.putdata(pixels)
    return img


def test_the_bands_run_quietest_to_loudest():
    # Blue is the loudest band, not the quietest: a transect across a
    # motorway reads yellow, orange, red, purple and then blue in the middle,
    # over the road itself. Reading it the usual way inverts the whole scale.
    assert noise.BAND_COLOURS == (
        (254, 254, 0), (254, 151, 0), (254, 48, 0), (151, 48, 202), (0, 101, 254)
    )
    assert noise.DB_UPPER == (55, 60, 65, 70, 75, 80)


def test_each_legend_colour_becomes_its_own_band():
    img = rgba([(*c, 179) for c in noise.BAND_COLOURS])
    assert list(noise.classify(img).get_flattened_data()) == [1, 2, 3, 4, 5]


def test_a_transparent_pixel_is_the_quiet_band():
    # Nothing was drawn there, which means below the 55 dB the mapping starts
    # at - band 0 - and not "unknown".
    img = rgba([(0, 0, 0, 0), (254, 254, 0, 0)])
    assert list(noise.classify(img).get_flattened_data()) == [0, 0]


def test_an_antialiased_fringe_takes_the_nearest_band():
    # The renders are flat colour with a one-pixel blend along each boundary.
    img = rgba([(253, 253, 0, 179), (254, 200, 0, 179), (150, 50, 200, 170)])
    assert list(noise.classify(img).get_flattened_data()) == [1, 2, 4]


def test_overlapping_sources_keep_the_loudest():
    # Noise does not average: a home between a motorway and a railway hears
    # the motorway.
    quiet = noise.classify(rgba([(254, 254, 0, 179), (0, 0, 0, 0)]))
    loud = noise.classify(rgba([(254, 48, 0, 179), (254, 254, 0, 179)]))
    assert list(noise.loudest([quiet, loud]).get_flattened_data()) == [3, 1]


# The grid is indexed straight in UTM32, which is the projection the source
# renders in - so nothing a listing is filtered on has been reprojected.
# These corners and points are PROJ's, the same ones tests/test_utm.py pins.
# A fixed box rather than the configured one, so these figures do not move
# when the map is widened or cropped. It was the view box when they were
# worked out, and its corners are the ones tests/test_utm.py pins.
PINNED_BBOX = (55.45, 11.95, 56.06, 12.75)
GRID_ORIGIN = (683669.368, 6219099.266)      # that box's north-west corner
CELL = 20_000.0                              # 20 km, so a 4x4 grid covers it


def a_grid(tmp_path, cells):
    """A 4x4 grid over the view box, from {(col, row): band}."""
    img = Image.new("L", (4, 4))
    img.putdata([cells.get((c, r), 0) for r in range(4) for c in range(4)])
    path = tmp_path / "noise.grid"
    noise.write_grid(path, img, origin=GRID_ORIGIN, resolution=CELL)
    return noise.NoiseGrid.load(path)


def test_a_listing_reads_the_cell_it_stands_in(tmp_path):
    # Copenhagen City Hall is at E=724353, N=6175782, which is column 2 and
    # row 2 of a 20 km grid hung off the north-west corner; Roskilde is at
    # E=693852, N=6170484, one column west of it.
    grid = a_grid(tmp_path, {(2, 2): 5, (0, 2): 2})
    assert grid.band_at(55.6759, 12.5683) == 5
    assert grid.band_at(55.6415, 12.0803) == 2


def test_a_cell_nothing_was_drawn_in_is_the_quiet_band(tmp_path):
    grid = a_grid(tmp_path, {(2, 2): 5})
    assert grid.band_at(55.6415, 12.0803) == 0


def test_a_point_off_the_grid_is_quiet_rather_than_an_error(tmp_path):
    # The grid covers the view box; the scrape reaches wider than that.
    grid = a_grid(tmp_path, {(2, 2): 5})
    assert grid.band_at(48.85, 2.35) == 0


def test_a_band_reads_back_as_the_top_of_its_range(tmp_path):
    grid = a_grid(tmp_path, {(2, 2): 5, (0, 2): 2})
    assert grid.db_at(55.6759, 12.5683) == 80      # over 75
    assert grid.db_at(55.6415, 12.0803) == 65      # 60-65
    assert grid.db_at(48.85, 2.35) == 55           # below 55


def test_the_grid_survives_the_round_trip(tmp_path):
    cells = {(0, 0): 1, (3, 3): 5, (1, 2): 3}
    grid = a_grid(tmp_path, cells)
    assert grid.width == 4 and grid.height == 4
    assert grid.resolution == CELL
    assert [grid.band(c, r) for c in range(4) for r in range(4)] == [
        cells.get((c, r), 0) for c in range(4) for r in range(4)
    ]


# ---------- the picture the map draws ----------

def blocky_grid(resolution=500.0, block=40):
    """A UTM grid of 20 km blocks, each a different band.

    Big blocks on purpose: a point well inside one still reads the same band
    after the resampling, so the test catches a flip, a transpose or a real
    offset without failing on the pixel of slop any resampling has.
    """
    width = int((737129.420 - GRID_ORIGIN[0]) / resolution) + 1
    height = int((GRID_ORIGIN[1] - 6148825.949) / resolution) + 1
    img = Image.new("L", (width, height))
    img.putdata([
        1 + ((c // block) + (r // block)) % 5
        for r in range(height) for c in range(width)
    ])
    return img


def overlay_band(overlay, lat, lon):
    """The band the overlay shows at a point, read the way Leaflet reads it.

    An image overlay is stretched linearly between two corners of the map, and
    the map is web mercator - so this is what the browser will draw there.
    """
    south, west, north, east = VIEW_BBOX
    x0, y0 = to_mercator(south, west)
    x1, y1 = to_mercator(north, east)
    x, y = to_mercator(lat, lon)
    col = int((x - x0) / (x1 - x0) * overlay.width)
    row = int((y1 - y) / (y1 - y0) * overlay.height)
    return overlay.getpixel((col, row))


PLACES = [
    ("Copenhagen City Hall", 55.6759, 12.5683),
    ("Roskilde", 55.6415, 12.0803),
    ("Helsingoer", 56.0361, 12.6118),
    ("Koege", 55.4581, 12.1823),
]


@pytest.mark.parametrize("name,lat,lon", PLACES)
def test_the_overlay_shows_at_a_point_what_the_grid_holds_there(
    tmp_path, name, lat, lon
):
    # The grid is UTM and the map is mercator, and the two are rotated about
    # three degrees apart over Zealand - enough that pasting one into the
    # other unresampled would put the contours in the wrong street.
    bands = blocky_grid()
    noise.write_grid(tmp_path / "noise.grid", bands,
                     origin=GRID_ORIGIN, resolution=500.0)
    grid = noise.NoiseGrid.load(tmp_path / "noise.grid")

    overlay = noise.render_overlay(bands, origin=GRID_ORIGIN, resolution=500.0)

    assert overlay_band(overlay, lat, lon) == grid.band_at(lat, lon)


def test_the_overlay_covers_the_view_box_and_nothing_else():
    overlay = noise.render_overlay(blocky_grid(), origin=GRID_ORIGIN,
                                   resolution=500.0, bbox=PINNED_BBOX)
    assert noise.overlay_bounds(PINNED_BBOX) == [[PINNED_BBOX[0], PINNED_BBOX[1]],
                                                 [PINNED_BBOX[2], PINNED_BBOX[3]]]
    assert noise.overlay_bounds() == [[VIEW_BBOX[0], VIEW_BBOX[1]],
                                      [VIEW_BBOX[2], VIEW_BBOX[3]]]
    # Roughly 20 m on the ground per pixel, which is the grid's own detail.
    assert overlay.width == pytest.approx(2500, rel=0.05)
    assert overlay.height == pytest.approx(3390, rel=0.05)


def block(band, size=25):
    return Image.new("L", (size, size), band)


def test_the_saved_overlay_carries_the_display_palette(tmp_path):
    # Miljoestyrelsen's own yellow-to-blue is not a sequential scale and its
    # yellow is the colour the buses and motorways are already drawn in, so
    # the picture is repainted on the way out. Well inside an area of one
    # band, the colour is that band's exactly - the smoothing below only ever
    # works on the way from one band to the next.
    for band, colour in enumerate(noise.DISPLAY_COLOURS, start=1):
        noise.save_overlay(tmp_path / "noise.png", block(band))
        saved = Image.open(tmp_path / "noise.png").convert("RGBA")
        assert saved.getpixel((12, 12))[:3] == colour


def test_nothing_drawn_stays_see_through(tmp_path):
    bands = block(3)
    bands.putpixel((12, 12), 0)
    noise.save_overlay(tmp_path / "noise.png", bands)
    saved = Image.open(tmp_path / "noise.png").convert("RGBA")
    assert saved.getpixel((12, 12))[3] == 0


def test_the_overlay_fades_between_bands_rather_than_stepping(tmp_path):
    # Twenty-metre squares of flat colour read as a mosaic, not as a map of
    # something that actually varies smoothly across a street.
    bands = Image.new("L", (41, 5))
    bands.paste(Image.new("L", (20, 5), 1), (0, 0))
    bands.paste(Image.new("L", (21, 5), 5), (20, 0))
    noise.save_overlay(tmp_path / "noise.png", bands)

    saved = Image.open(tmp_path / "noise.png").convert("RGBA")
    across = [saved.getpixel((x, 2))[:3] for x in range(41)]
    between = [c for c in across if c not in noise.DISPLAY_COLOURS]
    assert between, "the step between two bands should be graded, not abrupt"
    # And graded in one direction, never doubling back.
    reds = [c[0] for c in across]
    assert reds == sorted(reds, reverse=True)


def test_the_see_through_entry_is_not_black(tmp_path):
    # It is what a browser blends towards wherever the overlay is scaled up,
    # so black would draw a dark halo round every quiet area.
    noise.save_overlay(tmp_path / "noise.png", block(2))
    palette = Image.open(tmp_path / "noise.png").getpalette()[:3]
    assert tuple(palette) != (0, 0, 0)
    assert tuple(palette) == noise.DISPLAY_COLOURS[0]


def test_the_legend_names_every_band_it_draws():
    legend = noise.legend()
    assert [step["db"] for step in legend] == [60, 65, 70, 75, 80]
    assert [step["label"] for step in legend] == [
        "55-60", "60-65", "65-70", "70-75", "over 75"
    ]
    assert len(legend) == len(noise.DISPLAY_COLOURS)
    assert all(step["colour"].startswith("#") for step in legend)


def test_the_grid_is_hung_off_all_four_corners_of_the_view_box():
    # UTM is not aligned with the meridians, so the view box is a quadrilateral
    # in it, not a rectangle: its north-west corner sits nearly 3 km west of
    # its south-west one. Projecting only two opposite corners would cut the
    # top-left of the map off the grid entirely.
    origin, width, height = noise.utm_extent(PINNED_BBOX, noise.RESOLUTION_M)

    assert origin[0] == pytest.approx(683669.368, abs=0.01)   # north-west
    assert origin[1] == pytest.approx(6219099.266, abs=0.01)  # north-east
    assert width == 2674
    assert height == 3514


def test_every_corner_of_the_view_box_lands_inside_the_grid():
    origin, width, height = noise.utm_extent(VIEW_BBOX, noise.RESOLUTION_M)
    south, west, north, east = VIEW_BBOX
    for lat in (south, north):
        for lon in (west, east):
            e, n = to_utm32(lat, lon)
            assert 0 <= (e - origin[0]) / noise.RESOLUTION_M <= width
            assert 0 <= (origin[1] - n) / noise.RESOLUTION_M <= height


# ---------- the holes the source leaves where buildings stand ----------

def grid_from(rows):
    """A band image from rows of digits, '.' for nothing drawn."""
    img = Image.new("L", (len(rows[0]), len(rows)))
    img.putdata([0 if c == "." else int(c) for row in rows for c in row])
    return img


def rows_of(img):
    data = list(img.get_flattened_data())
    return ["".join("." if v == 0 else str(v) for v in data[r * img.width:(r + 1) * img.width])
            for r in range(img.height)]


def test_a_single_cell_hole_is_filled_from_around_it():
    # Miljoestyrelsen computes no noise inside a building, so every house is
    # a hole - and a listing's coordinates are its address point, inside the
    # building. Left alone, a home reads as quiet because it is the hole.
    filled = noise.fill_holes(grid_from([
        "22222",
        "22222",
        "22.22",
        "22222",
        "22222",
    ]))
    assert rows_of(filled)[2] == "22222"


def test_a_quiet_area_larger_than_a_building_is_left_alone():
    # Not every hole is a building: an inner courtyard really is quieter, and
    # the mapping really did compute it. Anything wider than one cell - 20 m,
    # about a house - stays.
    filled = noise.fill_holes(grid_from([
        "3333333",
        "3333333",
        "33...33",
        "33...33",
        "33...33",
        "3333333",
        "3333333",
    ]))
    assert rows_of(filled)[3] == "33...33"


def test_a_measured_cell_is_never_overwritten():
    # A plain closing is extensive, so it would raise the quiet strip between
    # two loud bands to the louder of them - reporting a home as noisier than
    # the source ever calculated. Only cells with nothing in them are filled.
    before = grid_from([
        "44444",
        "11111",
        "44444",
    ])
    assert rows_of(noise.fill_holes(before)) == rows_of(before)


def test_filling_never_makes_anywhere_quieter():
    before = grid_from([
        "13.31",
        "3.5.3",
        "13.31",
    ])
    after = noise.fill_holes(before)
    for was, now in zip(before.get_flattened_data(), after.get_flattened_data()):
        assert now >= was


def test_a_hole_on_a_boundary_takes_the_louder_side():
    # A house standing half in one band and half in the next gets the louder
    # one, which is the convention the Danish limits are written against:
    # a dwelling is assessed at its most exposed facade, not its average one.
    filled = noise.fill_holes(grid_from([
        "11222",
        "11.22",
        "11222",
    ]))
    assert rows_of(filled)[1] == "11222"
