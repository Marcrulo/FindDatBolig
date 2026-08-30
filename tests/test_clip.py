"""Cutting geometry down to the map's rectangle."""

from finddatbolig import clip

# south, west, north, east - a unit square, so the arithmetic is readable.
BOX = (0.0, 0.0, 10.0, 10.0)


def line(*points):
    return [list(p) for p in points]


def test_a_line_wholly_inside_is_left_alone():
    coords = line((1, 1), (2, 2), (3, 3))
    assert clip.clip_line(coords, BOX) == [coords]


def test_a_line_wholly_outside_is_dropped():
    assert clip.clip_line(line((20, 20), (30, 30)), BOX) == []


def test_a_line_running_past_the_box_is_dropped():
    # Diagonally past the corner: every point is outside, and so is the line.
    assert clip.clip_line(line((11, 0), (20, 9)), BOX) == []


def test_a_line_leaving_the_box_is_cut_at_the_edge():
    [piece] = clip.clip_line(line((5, 5), (5, 20)), BOX)
    assert piece == [[5, 5], [5, 10]]


def test_a_line_crossing_the_box_keeps_only_the_middle():
    [piece] = clip.clip_line(line((-5, 5), (15, 5)), BOX)
    assert piece == [[0, 5], [10, 5]]


def test_a_line_that_leaves_and_comes_back_becomes_two():
    # Out over the top and back in again: one line in, two pieces out.
    pieces = clip.clip_line(line((5, 5), (5, 20), (7, 20), (7, 5)), BOX)
    assert pieces == [[[5, 5], [5, 10]], [[7, 10], [7, 5]]]


def test_a_point_outside_the_box_is_dropped():
    assert clip.clip_geometry({"type": "Point", "coordinates": [50, 50]}, BOX) is None
    inside = {"type": "Point", "coordinates": [5, 5]}
    assert clip.clip_geometry(inside, BOX) == inside


def test_a_split_line_comes_back_as_a_multilinestring():
    geometry = {
        "type": "LineString",
        "coordinates": line((5, 5), (5, 20), (7, 20), (7, 5)),
    }
    assert clip.clip_geometry(geometry, BOX)["type"] == "MultiLineString"


def test_an_area_touching_the_box_is_kept_whole():
    """Half a neighbourhood outline is a worse drawing than one that overhangs."""
    polygon = {
        "type": "Polygon",
        "coordinates": [line((9, 9), (12, 9), (12, 12), (9, 12), (9, 9))],
    }
    assert clip.clip_geometry(polygon, BOX) == polygon
    away = {
        "type": "Polygon",
        "coordinates": [line((90, 90), (92, 90), (92, 92), (90, 90))],
    }
    assert clip.clip_geometry(away, BOX) is None


def test_clipping_a_collection_keeps_the_properties():
    collection = {
        "type": "FeatureCollection",
        "features": [
            {"type": "Feature", "properties": {"ref": "E20"},
             "geometry": {"type": "LineString", "coordinates": line((-5, 5), (15, 5))}},
            {"type": "Feature", "properties": {"ref": "far away"},
             "geometry": {"type": "LineString", "coordinates": line((40, 40), (50, 50))}},
        ],
    }
    kept = clip.clip_collection(collection, BOX)["features"]
    assert [f["properties"]["ref"] for f in kept] == ["E20"]
    assert kept[0]["geometry"]["coordinates"] == [[0, 5], [10, 5]]


def test_the_real_box_is_the_default():
    south, west, north, east = clip.VIEW_BBOX
    assert clip.contains((south + north) / 2, (west + east) / 2)
    assert not clip.contains(north + 1, (west + east) / 2)
