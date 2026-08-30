"""Distance maths, checked against places whose separation is known."""

import pytest

from finddatbolig.distances import (
    SegmentIndex,
    haversine,
    nearest_station,
    point_segment_distance_m,
)

KOEBENHAVN_H = (55.67261, 12.56455)
NOERREPORT = (55.68318, 12.57143)


def test_haversine_matches_a_known_distance():
    d = haversine(*KOEBENHAVN_H, *NOERREPORT)
    # Kobenhavn H to Norreport is about 1.2 km apart.
    assert 1150 < d < 1350


def test_a_point_on_the_segment_is_zero_away():
    assert point_segment_distance_m(55.68, 12.57, 55.67, 12.56, 55.69, 12.58) < 1


def test_distance_is_clamped_to_the_segment_ends():
    # The point is far past the end of a very short segment, so the answer is
    # the distance to that end, not to the infinite line through it.
    d = point_segment_distance_m(55.68, 12.60, 55.67, 12.56, 55.6701, 12.5601)
    expected = haversine(55.68, 12.60, 55.6701, 12.5601)
    assert d == pytest.approx(expected, rel=0.02)


def test_nearest_station_picks_the_closest_one():
    stations = [("Noerreport", *NOERREPORT), ("Koebenhavn H", *KOEBENHAVN_H)]
    name, dist = nearest_station(55.6730, 12.5650, stations)
    assert name == "Koebenhavn H"
    assert dist < 100


def test_nearest_station_of_nothing_is_nothing():
    assert nearest_station(55.6, 12.5, []) == (None, None)


def test_segment_index_finds_the_nearest_segment():
    # A line running east-west just north of the query point.
    index = SegmentIndex([(55.70, 12.50, 55.70, 12.60)])
    d = index.nearest_m(55.69, 12.55)
    assert d == pytest.approx(1113, rel=0.05)


def test_segment_index_widens_its_search_beyond_the_first_cell():
    # The only segment is several grid cells away, so a single-cell lookup
    # would miss it entirely.
    index = SegmentIndex([(55.80, 12.50, 55.80, 12.60)])
    assert index.nearest_m(55.70, 12.55) > 10_000


def test_a_far_away_segment_is_still_found():
    # A house in north Zealand is tens of kilometres from the nearest
    # motorway. Returning nothing for it would drop the quietest addresses out
    # of a "far from a motorway" filter - the opposite of what it is for.
    index = SegmentIndex([(55.60, 12.30, 55.60, 12.40)])
    d = index.nearest_m(56.10, 12.30)
    assert d is not None
    assert d == pytest.approx(55_600, rel=0.05)


def test_an_index_with_no_segments_has_no_answer():
    assert SegmentIndex([]).nearest_m(55.7, 12.5) is None
