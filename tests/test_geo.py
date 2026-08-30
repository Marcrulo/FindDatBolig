"""Turning OpenStreetMap relations into map layers."""

import json

import pytest

from finddatbolig import buses, gtfs
from finddatbolig.simplify import simplify


def test_every_line_we_draw_has_its_own_colour():
    # The GTFS feed carries no colours, so a line missing from the table would
    # silently render in the grey bus colour.
    for ref in ("A", "B", "Bx", "C", "E", "F", "H", "M1", "M2", "M3", "M4", "L"):
        assert ref in gtfs.COLOURS


def test_a_shape_retracing_known_track_is_dropped():
    seen = {(round(55.70 / 0.002), round(12.50 / 0.002))}
    assert not gtfs._covers_new_ground([(55.70, 12.50)] * 5, seen)


def test_a_shape_reaching_somewhere_new_is_kept():
    seen = {(round(55.70 / 0.002), round(12.50 / 0.002))}
    branch = [(55.70 + i * 0.01, 12.50) for i in range(10)]
    assert gtfs._covers_new_ground(branch, seen)


def test_bbox_test_excludes_the_rest_of_the_country():
    assert gtfs._in_bbox(55.68, 12.57)      # Copenhagen
    assert not gtfs._in_bbox(56.15, 10.20)  # Aarhus


def test_simplify_drops_points_that_sit_on_the_line():
    straight = [(0, 0), (1, 0), (2, 0), (3, 0)]
    assert simplify(straight, 0.01) == [(0, 0), (3, 0)]


def test_simplify_keeps_a_real_corner():
    corner = [(0, 0), (1, 0), (1, 1)]
    assert simplify(corner, 0.01) == corner


def test_simplify_leaves_short_lines_alone():
    assert simplify([(0, 0), (5, 5)], 100) == [(0, 0), (5, 5)]


@pytest.fixture
def bus_layer(tmp_path, monkeypatch):
    """Two routes: one running past the test point, one far away."""
    layer = {
        "type": "FeatureCollection",
        "features": [
            {
                "type": "Feature",
                "properties": {"ref": "5C"},
                # About 110 m north of (55.700, 12.500).
                "geometry": {
                    "type": "MultiLineString",
                    "coordinates": [[[12.49, 55.701], [12.51, 55.701]]],
                },
            },
            {
                "type": "Feature",
                "properties": {"ref": "350S"},
                "geometry": {
                    "type": "MultiLineString",
                    "coordinates": [[[12.49, 55.760], [12.51, 55.760]]],
                },
            },
        ],
    }
    monkeypatch.setattr(buses, "GEO_DIR", tmp_path)
    (tmp_path / "bus.geojson").write_text(json.dumps(layer), encoding="utf-8")
    buses._routes.cache_clear()
    yield
    buses._routes.cache_clear()


def test_only_routes_inside_the_radius_come_back(bus_layer):
    result = buses.near(55.700, 12.500, 300)
    assert [f["properties"]["ref"] for f in result["features"]] == ["5C"]


def test_a_wider_radius_picks_up_more_routes(bus_layer):
    result = buses.near(55.700, 12.500, 10_000)
    assert [f["properties"]["ref"] for f in result["features"]] == ["5C", "350S"]


def test_each_route_reports_how_far_away_it_is(bus_layer):
    hit = buses.near(55.700, 12.500, 300)["features"][0]
    assert 90 < hit["properties"]["distance_m"] < 130


def test_no_routes_nearby_is_an_empty_collection(bus_layer):
    assert buses.near(54.0, 10.0, 500)["features"] == []


# --- geocoding the official housing-area lists ---


def test_a_rate_limited_lookup_is_not_reported_as_no_such_place(monkeypatch):
    """The distinction the map depends on: "Nominatim said no" versus
    "Nominatim would not answer". Conflating them turns an outage into a map
    that looks complete and is missing places."""
    from finddatbolig import housing_areas as ha

    class Throttled:
        status_code = 429

    monkeypatch.setattr(ha.time, "sleep", lambda *_: None)
    client = type("C", (), {"get": lambda self, *a, **k: Throttled()})()

    with pytest.raises(ha.GeocodeUnavailable):
        ha.geocode("Somewhere", "København", client)


def test_an_answered_lookup_with_nothing_suitable_is_no_match(monkeypatch):
    from finddatbolig import housing_areas as ha

    class Answered:
        status_code = 200
        # A library carrying the estate's name is the classic wrong match.
        @staticmethod
        def json():
            return [{"class": "amenity", "type": "library", "lat": "1", "lon": "1"}]

    monkeypatch.setattr(ha.time, "sleep", lambda *_: None)
    client = type("C", (), {"get": lambda self, *a, **k: Answered()})()

    assert ha.geocode("Hedemarken", "Albertslund", client) is None


def test_a_place_like_result_is_accepted(monkeypatch):
    from finddatbolig import housing_areas as ha

    class Answered:
        status_code = 200
        @staticmethod
        def json():
            return [
                {"class": "amenity", "type": "library"},
                {"class": "place", "type": "quarter", "lat": "55.7", "lon": "12.5"},
            ]

    monkeypatch.setattr(ha.time, "sleep", lambda *_: None)
    client = type("C", (), {"get": lambda self, *a, **k: Answered()})()

    hit = ha.geocode("Tingbjerg", "København", client)
    assert hit["type"] == "quarter"


def test_every_listed_area_has_a_known_category():
    from finddatbolig import housing_areas as ha

    assert len(ha.AREAS) == 68
    for _, _, category, _ in ha.AREAS:
        assert category in ha.CATEGORIES
        assert category in ha.CATEGORY_LABELS
