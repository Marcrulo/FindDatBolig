"""Distance maths, checked against places whose separation is known."""

import json

import pytest

from finddatbolig.distances import (
    SegmentIndex,
    haversine,
    load_stations,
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


def test_stations_are_read_from_the_committed_file(tmp_path):
    """The stations table is gone: distances read the file fdb geo writes,
    so a CI run needs no database seeded from a 51 MB GTFS download."""
    path = tmp_path / "stations.json"
    path.write_text(json.dumps([
        {"station_id": "s1", "system": "s_train", "name": "Valby",
         "lat": 55.6633, "lon": 12.5142},
        {"station_id": "m1", "system": "metro", "name": "Enghave Plads",
         "lat": 55.6686, "lon": 12.5433},
    ]), encoding="utf-8")

    stations = load_stations(path)

    assert stations["s_train"] == [("Valby", 55.6633, 12.5142)]
    assert stations["metro"] == [("Enghave Plads", 55.6686, 12.5433)]
    # Every system the distance columns cover has a key, even with no stations.
    assert stations["letbane"] == []
    assert stations["regional"] == []


def test_a_missing_stations_file_is_not_a_crash(tmp_path):
    # `fdb distances` before `fdb geo` has ever run: no distances, no traceback.
    assert load_stations(tmp_path / "nope.json") == {
        "s_train": [], "metro": [], "letbane": [], "regional": [],
    }


def test_a_listing_is_given_the_noise_band_it_stands_in(conn, tmp_path):
    Image = pytest.importorskip("PIL.Image")
    from finddatbolig import distances, noise

    # A 20 km grid hung off the view box's north-west corner, with 65-70 dB
    # in the cell Copenhagen City Hall falls in and nothing anywhere else.
    bands = Image.new("L", (4, 4))
    bands.putdata([0] * 10 + [3] + [0] * 5)      # column 2, row 2
    grid_path = tmp_path / "noise.grid"
    noise.write_grid(grid_path, bands,
                     origin=(683669.368, 6219099.266), resolution=20_000.0)

    conn.executemany(
        "INSERT INTO listings (case_id, lat, lon) VALUES (?, ?, ?)",
        [("city-hall", 55.6759, 12.5683), ("roskilde", 55.6415, 12.0803)],
    )
    distances.update_all(conn, noise_path=grid_path)

    noise_by_id = dict(conn.execute("SELECT case_id, noise_db FROM listings"))
    assert noise_by_id["city-hall"] == 70
    # Nothing drawn is below the 55 dB the mapping starts at, not unknown.
    assert noise_by_id["roskilde"] == 55


def test_the_noise_column_is_left_alone_when_the_grid_is_missing(conn, tmp_path):
    from finddatbolig import distances

    conn.execute(
        "INSERT INTO listings (case_id, lat, lon, noise_db) "
        "VALUES ('a', 55.6759, 12.5683, 70)"
    )
    # `fdb noise` has never been run here, or the asset did not ship. A
    # rescrape should not quietly wipe what is already known.
    distances.update_all(conn, noise_path=tmp_path / "absent.grid")

    assert conn.execute("SELECT noise_db FROM listings").fetchone()[0] == 70


def test_a_listing_is_given_the_first_flood_scenario_near_it(conn, tmp_path):
    Image = pytest.importorskip("PIL.Image")
    from finddatbolig import distances, flood
    from finddatbolig.utm import to_utm32

    # A 7x7 grid of 6.4 m cells centred on City Hall, which covers the 20 m
    # disc round it. The centre cell is the building and dry; everything
    # round it is wet from 45 mm (eight of the ten scenarios).
    east, north = to_utm32(55.6759, 12.5683)
    origin = (east - 3.5 * flood.RESOLUTION_M, north + 3.5 * flood.RESOLUTION_M)
    rain = Image.new("L", (7, 7), 8)
    rain.putpixel((3, 3), 0)
    rain_path = tmp_path / "rain.grid"
    flood.write_grid(rain_path, rain, origin, flood.RAIN)
    sea_path = tmp_path / "sea.grid"
    flood.write_grid(sea_path, Image.new("L", (7, 7)), origin, flood.SEA)

    conn.executemany(
        "INSERT INTO listings (case_id, lat, lon) VALUES (?, ?, ?)",
        [("city-hall", 55.6759, 12.5683), ("roskilde", 55.6415, 12.0803)],
    )
    distances.update_all(conn, noise_path=tmp_path / "absent.grid",
                         rain_path=rain_path, sea_path=sea_path)

    rows = {r["case_id"]: (r["rain_mm"], r["sea_m"])
            for r in conn.execute("SELECT case_id, rain_mm, sea_m FROM listings")}
    assert rows["city-hall"] == (45, 0)
    # Off the grid is dry in every scenario, not unknown.
    assert rows["roskilde"] == (0, 0)


def test_the_flood_columns_are_left_alone_when_the_grids_are_missing(conn, tmp_path):
    from finddatbolig import distances

    conn.execute(
        "INSERT INTO listings (case_id, lat, lon, rain_mm, sea_m) "
        "VALUES ('a', 55.6759, 12.5683, 45, 1.5)"
    )
    distances.update_all(conn, noise_path=tmp_path / "absent.grid",
                         rain_path=tmp_path / "absent-rain.grid",
                         sea_path=tmp_path / "absent-sea.grid")
    assert tuple(conn.execute("SELECT rain_mm, sea_m FROM listings").fetchone()) == (45, 1.5)
