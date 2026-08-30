"""The filter API, against a small hand-built database."""

from contextlib import contextmanager

import pytest
from fastapi.testclient import TestClient

from finddatbolig import web

ROWS = [
    # case_id, address, price, area, rooms, year, energy, type, muni,
    # metres to the S-train, to the Metro, to a motorway, balcony
    ("a", "Nær stationen 1", 3_000_000, 80, 3, 1950, "C", "condo", "koebenhavn", 200, 9000, 300, 1),
    ("b", "Langt ude 2", 6_000_000, 140, 5, 1990, "A", "villa", "gentofte", 4000, 9000, 5000, 0),
    # Far from an S-train but right by the Metro.
    ("c", "Midt imellem 3", 4_500_000, 110, 4, 2010, "B", "villa", "gentofte", 900, 250, 2000, 0),
]


@pytest.fixture
def client(conn, monkeypatch):
    for (case_id, address, price, area, rooms, year, energy, typ, muni,
         s, metro, mw, balcony) in ROWS:
        conn.execute(
            """INSERT INTO listings
               (case_id, address, price, housing_area, rooms, year_built,
                energy_label, address_type, municipality, municipality_slug,
                dist_s_train_m, dist_metro_m, dist_motorway_m, has_balcony,
                lat, lon, price_per_area)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            (case_id, address, price, area, rooms, year, energy, typ, muni.title(),
             muni, s, metro, mw, balcony, 55.7, 12.5, price // area),
        )
    conn.commit()

    @contextmanager
    def fake():
        yield conn

    monkeypatch.setattr(web, "read_only", fake)
    return TestClient(web.app)


def ids(response):
    return {l["case_id"] for l in response.json()["listings"]}


def test_no_filters_returns_everything(client):
    assert ids(client.get("/api/listings")) == {"a", "b", "c"}


def test_price_range_is_inclusive(client):
    assert ids(client.get("/api/listings?price_min=3000000&price_max=4500000")) == {"a", "c"}


def test_distance_filter_keeps_only_the_close_ones(client):
    assert ids(client.get("/api/listings?s_train_max=1000")) == {"a", "c"}


def test_transit_sliders_are_alternatives_not_requirements(client):
    # "c" is 900 m from an S-train and 250 m from the Metro. Asking for both
    # within 500 m should still match it on the Metro alone - requiring both
    # at once would only ever match interchanges.
    assert ids(client.get("/api/listings?s_train_max=500&metro_max=500")) == {"a", "c"}


def test_one_slider_sets_the_ceiling_for_every_system(client):
    """The four sliders became one: it asks for the closest station of any
    system, which is the question the four were being used to ask."""
    # a is 200 m from an S-train, c is 250 m from a Metro, b is far from both.
    assert ids(client.get("/api/listings?transit_max=300")) == {"a", "c"}
    assert ids(client.get("/api/listings?transit_max=100")) == set()
    assert ids(client.get("/api/listings?transit_max=5000")) == {"a", "b", "c"}


def test_a_link_from_before_the_sliders_merged_still_works(client):
    assert ids(client.get("/api/listings?s_train_max=1000")) == {"a", "c"}
    # A per-system limit wins over the general one for its own system.
    assert ids(client.get("/api/listings?transit_max=100&s_train_max=1000")) == {"a", "c"}


def test_one_transit_slider_on_its_own_still_narrows(client):
    assert ids(client.get("/api/listings?s_train_max=500")) == {"a"}
    assert ids(client.get("/api/listings?metro_max=500")) == {"c"}


def test_the_motorway_filter_is_combined_with_transit_by_and(client):
    # Transit is an OR group, but the motorway rule still has to hold.
    assert ids(client.get("/api/listings?s_train_max=500&metro_max=500")) == {"a", "c"}
    assert ids(
        client.get("/api/listings?s_train_max=500&metro_max=500&motorway_min=1000")
    ) == {"c"}


def test_the_motorway_filter_keeps_the_homes_far_from_one(client):
    # Unlike the transit sliders, this one is a floor: motorways are noise.
    assert ids(client.get("/api/listings?motorway_min=1000")) == {"b", "c"}
    assert ids(client.get("/api/listings?motorway_min=4000")) == {"b"}


def test_filters_combine_as_and_not_or(client):
    r = client.get("/api/listings?s_train_max=1000&types=villa")
    assert ids(r) == {"c"}


def test_multiple_values_for_one_filter_combine_as_or(client):
    assert ids(client.get("/api/listings?energy=A&energy=C")) == {"a", "b"}


def test_boolean_filter_is_ignored_when_false(client):
    assert ids(client.get("/api/listings?balcony=false")) == {"a", "b", "c"}
    assert ids(client.get("/api/listings?balcony=true")) == {"a"}


def test_free_text_searches_the_address(client):
    assert ids(client.get("/api/listings?q=stationen")) == {"a"}


def test_sorting_is_applied(client):
    order = [l["case_id"] for l in client.get("/api/listings?sort=price").json()["listings"]]
    assert order == ["a", "c", "b"]
    order = [
        l["case_id"]
        for l in client.get("/api/listings?sort=price&desc=true").json()["listings"]
    ]
    assert order == ["b", "c", "a"]


def test_an_unknown_sort_column_is_refused(client):
    # The sort value goes into the SQL string, so it must be allow-listed.
    assert client.get("/api/listings?sort=price;DROP TABLE listings").status_code == 400


def test_total_counts_all_matches_even_when_the_page_is_smaller(client):
    body = client.get("/api/listings?limit=1").json()
    assert body["total"] == 3
    assert body["returned"] == 1


def test_meta_leaves_out_property_types_with_almost_no_listings(client, monkeypatch):
    # With the threshold at its real value none of the three test rows qualify.
    body = client.get("/api/meta").json()
    assert body["types"] == []

    monkeypatch.setattr(web, "MIN_TYPE_COUNT", 1)
    body = client.get("/api/meta").json()
    assert {t["value"] for t in body["types"]} == {"villa", "condo"}
    assert body["bounds"]["total"] == 3


def test_a_missing_listing_is_a_404(client):
    assert client.get("/api/listing/nope").status_code == 404


def test_an_unknown_map_layer_is_a_404(client):
    assert client.get("/api/geo/subway").status_code == 404


def test_the_shortlist_asks_for_specific_homes_by_id(client):
    assert ids(client.get("/api/listings?ids=a&ids=c")) == {"a", "c"}


def test_an_empty_shortlist_returns_nothing_rather_than_everything(client):
    # The shortlist sends an empty value when nothing is starred. Falling
    # through to "no filter" would show the whole region as your favourites.
    body = client.get("/api/listings?ids=").json()
    assert body["total"] == 0


def test_listings_carry_when_they_were_first_seen(client):
    # Drives the "New" badge, so it has to survive into the payload.
    listing = client.get("/api/listings?limit=1").json()["listings"][0]
    assert "first_seen_at" in listing


def test_the_default_limit_covers_the_whole_region(client):
    # A lower default silently hid most of the map.
    body = client.get("/api/listings").json()
    assert body["returned"] == body["total"]


def test_regional_trains_join_the_transit_or_group(client, conn):
    # "b" is far from every other system but close to a regional station.
    conn.execute("UPDATE listings SET dist_regional_m = 9000")
    conn.execute("UPDATE listings SET dist_regional_m = 250 WHERE case_id = 'b'")
    conn.commit()

    assert ids(client.get("/api/listings?regional_max=500")) == {"b"}
    # And it widens the OR group rather than narrowing it.
    assert ids(client.get("/api/listings?s_train_max=500&regional_max=500")) == {"a", "b"}


def test_the_energy_filter_takes_every_a_step(client, conn):
    """A2010, A2015 and A2020 are one green on the scale and one chip in the
    filter, so asking for A has to find all of them."""
    conn.execute(
        "INSERT INTO listings (case_id, energy_label, price, lat, lon) "
        "VALUES ('a2020', 'A2020', 1000000, 55.7, 12.5), "
        "       ('a1', 'A1', 1000000, 55.7, 12.5)"
    )
    conn.commit()
    # "b" is the plain A in the fixture rows.
    assert ids(client.get("/api/listings?energy=A")) == {"b", "a2020", "a1"}
    assert ids(client.get("/api/listings?energy=A&energy=C")) == {"a", "b", "a2020", "a1"}
    assert ids(client.get("/api/listings?energy=C")) == {"a"}


def test_meta_offers_one_chip_for_the_whole_a_step(client, conn):
    conn.execute(
        "INSERT INTO listings (case_id, energy_label, price, lat, lon) "
        "VALUES ('a2020', 'A2020', 1000000, 55.7, 12.5)"
    )
    conn.commit()
    assert client.get("/api/meta").json()["energy"] == ["A", "B", "C"]


def test_a_home_outside_the_map_area_is_never_served(client, conn):
    """The map draws one rectangle of the country; a home outside it does not
    exist as far as the app is concerned, not even in the totals."""
    conn.execute(
        "INSERT INTO listings (case_id, address, price, lat, lon) "
        "VALUES ('far', 'Skagen 1', 2000000, 57.7, 10.6)"
    )
    conn.commit()
    body = client.get("/api/listings").json()
    assert {l["case_id"] for l in body["listings"]} == {"a", "b", "c"}
    assert body["total"] == 3


def test_the_counts_in_meta_describe_the_same_area(client, conn):
    conn.execute(
        "INSERT INTO listings (case_id, municipality, municipality_slug, "
        "address_type, price, lat, lon) "
        "VALUES ('far', 'Skagen', 'skagen', 'villa', 2000000, 57.7, 10.6)"
    )
    conn.commit()
    meta = client.get("/api/meta").json()
    assert "skagen" not in {m["value"] for m in meta["municipalities"]}
    assert meta["bounds"]["total"] == 3


def test_meta_tells_the_front_end_which_area_to_open_on(client):
    assert client.get("/api/meta").json()["view_bbox"] == list(web.VIEW_BBOX)


def test_stations_outside_the_map_area_are_left_out(client, conn):
    conn.execute(
        "INSERT INTO stations (system, name, lat, lon) "
        "VALUES ('s_train', 'Inside', 55.7, 12.5), "
        "       ('s_train', 'Skagen', 57.7, 10.6)"
    )
    conn.commit()
    assert [s["name"] for s in client.get("/api/stations").json()] == ["Inside"]


def test_the_ring_roads_are_a_map_layer_of_their_own(client, tmp_path, monkeypatch):
    """O2-O4 are drawn with the motorways but stored apart, because
    dist_motorway_m is measured off the motorway file."""
    monkeypatch.setattr(web, "GEO_DIR", tmp_path)
    (tmp_path / "ring.geojson").write_text(
        '{"type":"FeatureCollection","features":[{"type":"Feature",'
        '"properties":{"ref":"O3"},"geometry":{"type":"LineString",'
        '"coordinates":[[12.4,55.7],[12.5,55.7]]}}]}'
    )
    body = client.get("/api/geo/ring").json()
    assert [f["properties"]["ref"] for f in body["features"]] == ["O3"]


def test_the_regional_layer_is_a_known_map_layer(client):
    # Unknown layers 404; a real one that is simply not built yet says 503.
    assert client.get("/api/geo/regional").status_code in (200, 503)
    assert client.get("/api/geo/nonsense").status_code == 404
