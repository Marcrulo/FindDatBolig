"""`fdb build` writes the whole deployable, and refuses to write a bad one."""

import json

import pytest

from finddatbolig import build
from finddatbolig.config import GEO_DIR

# Two homes inside VIEW_BBOX and one far outside it, in Skagen.
ROWS = [
    ("a", 3_000_000, 80, "condo", "koebenhavn", "C", 55.70, 12.50),
    ("b", 6_000_000, 140, "villa", "gentofte", "A2020", 55.75, 12.55),
    ("far", 2_000_000, 90, "villa", "skagen", "B", 57.70, 10.60),
]


@pytest.fixture
def filled(conn):
    for case_id, price, area, typ, muni, energy, lat, lon in ROWS:
        conn.execute(
            "INSERT INTO listings (case_id, price, housing_area, address_type,"
            " municipality, municipality_slug, energy_label, lat, lon,"
            " price_per_area, image_url, first_seen_at, last_seen_at)"
            " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (case_id, price, area, typ, muni.title(), muni, energy, lat, lon,
             price // area, f"https://img.example/{case_id}.jpg",
             "2026-08-01T00:00:00+00:00", "2026-08-31T00:00:00+00:00"),
        )
    conn.commit()
    return conn


def test_a_home_outside_the_map_area_is_never_written(filled, tmp_path):
    """The map draws one rectangle; a home outside it does not exist as far
    as the site is concerned, not even in the totals."""
    build.run(filled, tmp_path)
    written = json.loads((tmp_path / "data/listings.json").read_text())
    assert {l["case_id"] for l in written} == {"a", "b"}
    meta = json.loads((tmp_path / "data/meta.json").read_text())
    assert meta["bounds"]["total"] == 2
    assert "skagen" not in {m["value"] for m in meta["municipalities"]}


def test_the_build_carries_every_column_the_detail_panel_prints(filled, tmp_path):
    # There is no /api/listing/<id> any more: whatever the panel shows has to
    # be in the one payload, or it cannot be shown at all.
    build.run(filled, tmp_path)
    listing = json.loads((tmp_path / "data/listings.json").read_text())[0]
    for column in ("net_mortgage", "first_seen_at", "case_url", "image_url",
                   "realtor"):
        assert column in listing, f"the detail panel prints {column}"


def test_the_sales_text_is_written_as_its_own_file(filled, tmp_path):
    """The keyword box searches the description, and the description gzips to
    more than the whole of listings.json. It ships separately so that only the
    people who use that box pay for it."""
    filled.execute(
        "UPDATE listings SET title = ?, description = ? WHERE case_id = 'a'",
        ("Skøn villa", "Stor GARAGE og nyt bryggers."),
    )
    filled.commit()
    build.run(filled, tmp_path)

    text = json.loads((tmp_path / "data/search.json").read_text())
    # Lower-cased here so the browser does not redo it on every keystroke.
    assert "garage" in text["a"]
    # The headline is sales text too, and is searched with the description.
    assert "skøn villa" in text["a"]


def test_the_sales_text_covers_the_same_homes_as_the_listings(filled, tmp_path):
    """The index is keyed by case_id and joined to the listings in the
    browser. A home in one file and not the other is a keyword search that
    silently cannot match it."""
    build.run(filled, tmp_path)
    homes = json.loads((tmp_path / "data/listings.json").read_text())
    text = json.loads((tmp_path / "data/search.json").read_text())
    assert set(text) == {l["case_id"] for l in homes}
    assert "far" not in text


def test_the_build_leaves_out_columns_nothing_reads(filled, tmp_path):
    # Every column in here is another number per home over the wire, times
    # seven thousand. One earns its place by something rendering it, and
    # these stopped being rendered when the rows that printed them went.
    build.run(filled, tmp_path)
    listing = json.loads((tmp_path / "data/listings.json").read_text())[0]
    for column in ("latest_valuation", "council_tax_pct", "raw", "description"):
        assert column not in listing, f"nothing reads {column}"


def test_the_headline_travels_with_the_sales_text_it_belongs_to(filled, tmp_path):
    """The headline used to ride in listings.json because the one search box
    matched it. It is sales text, so it moved to the keyword index with the
    description - and having moved, it must not be paid for twice: nothing in
    the listings payload renders a headline."""
    filled.execute(
        "UPDATE listings SET title = ? WHERE case_id = 'a'", ("Skøn villa",)
    )
    filled.commit()
    build.run(filled, tmp_path)

    listing = json.loads((tmp_path / "data/listings.json").read_text())[0]
    assert "title" not in listing, "the headline is shipped twice"
    text = json.loads((tmp_path / "data/search.json").read_text())
    assert "skøn villa" in text["a"]


def test_meta_offers_one_chip_for_the_whole_a_step(filled, tmp_path):
    # A2020 and a plain A are one green on the scale and one chip in the list.
    build.run(filled, tmp_path)
    meta = json.loads((tmp_path / "data/meta.json").read_text())
    assert meta["energy"] == ["A", "C"]


def test_the_build_writes_the_front_end_beside_the_data(filled, tmp_path):
    build.run(filled, tmp_path)
    for name in ("index.html", "app.css", "app.js"):
        assert (tmp_path / name).exists(), name
    assert (tmp_path / "data/stations.json").exists()


def test_the_station_count_reports_what_was_written(filled, tmp_path):
    """`fdb build` prints this count, and it is the operator's only signal
    from a CI run. It used to count the unclipped list and print 193 having
    written 191 - stations outside the map rectangle are never written."""
    counts = build.run(filled, tmp_path)
    written = json.loads((tmp_path / "data/stations.json").read_text())

    assert written, "no stations written at all; the rest proves nothing"
    assert counts["stations"] == len(written)


def test_a_build_that_quietly_dropped_a_layer_fails(filled, tmp_path):
    """A missing layer is invisible on the map - the toggle is just dead.
    This reads the committed assets/, which is what CI will read too."""
    counts = build.run(filled, tmp_path)
    for layer in ("s_train", "metro", "regional", "letbane", "housing_areas"):
        assert (tmp_path / f"data/geo/{layer}.geojson").exists(), layer
        assert counts["layers"][layer] > 0, f"{layer} clipped away to nothing"


def test_the_roads_are_built_but_not_shipped(filled, tmp_path):
    # dist_motorway_m is measured off assets/geo/motorway.geojson and every
    # listing still shows that figure, so the layer is still built. Nothing
    # draws it, so nothing needs it over the wire.
    assert (GEO_DIR / "motorway.geojson").exists(), "still needed for distances"
    build.run(filled, tmp_path)
    for layer in ("motorway", "ring", "bus"):
        assert not (tmp_path / f"data/geo/{layer}.geojson").exists(), layer


def test_a_scrape_that_half_failed_is_not_deployed(filled, tmp_path):
    """Boligsiden being down must leave last week's site standing, not
    replace it with an empty map."""
    previous = tmp_path / "prev.json"
    previous.write_text(json.dumps([{"case_id": str(i)} for i in range(100)]))

    with pytest.raises(build.ScrapeTooSmall):
        build.run(filled, tmp_path / "site", guard_against=previous)

    assert not (tmp_path / "site/data/listings.json").exists()


def test_the_guard_cannot_trip_on_a_first_run(filled, tmp_path):
    # No previous deployment to compare against: build, do not refuse.
    build.run(filled, tmp_path, guard_against=tmp_path / "absent.json")
    assert (tmp_path / "data/listings.json").exists()


def test_serving_needs_no_web_framework():
    """The API is gone; what is left is handing over files. A web framework
    to do that would be a dependency earning nothing."""
    import tomllib
    from pathlib import Path

    root = Path(__file__).resolve().parents[1]
    deps = tomllib.loads(
        (root / "pyproject.toml").read_text(encoding="utf-8")
    )["project"]["dependencies"]

    assert not [d for d in deps if "fastapi" in d or "uvicorn" in d]


def test_the_build_carries_the_noise_band(filled, tmp_path):
    filled.execute("UPDATE listings SET noise_db = 65 WHERE case_id = 'a'")
    build.run(filled, tmp_path)
    written = json.loads((tmp_path / "data/listings.json").read_text())
    assert {l["case_id"]: l["noise_db"] for l in written}["a"] == 65


def test_the_noise_overlay_and_its_legend_are_deployed(filled, tmp_path, monkeypatch):
    from finddatbolig import noise

    source = tmp_path / "assets"
    source.mkdir()
    (source / "noise.png").write_bytes(b"\x89PNG-not-really")
    (source / "noise.json").write_text('{"bounds": []}')
    monkeypatch.setattr(noise, "OVERLAY_PATH", source / "noise.png")
    monkeypatch.setattr(noise, "META_PATH", source / "noise.json")

    out = tmp_path / "site"
    build.run(filled, out)

    assert (out / "data/geo/noise.png").read_bytes() == b"\x89PNG-not-really"
    assert json.loads((out / "data/geo/noise.json").read_text()) == {"bounds": []}


def test_a_build_without_a_noise_layer_still_deploys(filled, tmp_path, monkeypatch):
    # `fdb noise` is a hand-run step like `fdb geo`; a checkout that has not
    # had it run should still produce a working site, minus the overlay.
    from finddatbolig import noise

    monkeypatch.setattr(noise, "OVERLAY_PATH", tmp_path / "absent.png")
    monkeypatch.setattr(noise, "META_PATH", tmp_path / "absent.json")

    out = tmp_path / "site"
    build.run(filled, out)

    assert (out / "data/listings.json").exists()
    assert not (out / "data/geo/noise.png").exists()


def test_the_build_carries_the_flood_scenarios(filled, tmp_path):
    filled.execute("UPDATE listings SET rain_mm = 45, sea_m = 1.5 WHERE case_id = 'a'")
    build.run(filled, tmp_path)
    written = {l["case_id"]: l for l in
               json.loads((tmp_path / "data/listings.json").read_text())}
    assert (written["a"]["rain_mm"], written["a"]["sea_m"]) == (45, 1.5)


def test_the_flood_overlays_are_deployed_and_optional(filled, tmp_path, monkeypatch):
    from finddatbolig import flood

    source = tmp_path / "assets"
    source.mkdir()
    (source / "rain.png").write_bytes(b"\x89PNG-rain")
    (source / "rain.json").write_text('{"bounds": []}')
    # No sea files: `fdb flood sea` has not been run in this checkout.
    monkeypatch.setattr(flood, "GEO_DIR", source)

    out = tmp_path / "site"
    counts = build.run(filled, out)

    assert (out / "data/geo/rain.png").read_bytes() == b"\x89PNG-rain"
    assert (out / "data/geo/rain.json").exists()
    assert not (out / "data/geo/sea.png").exists()
    assert counts["layers"].get("rain") and "sea" not in counts["layers"]


def test_a_home_with_no_picture_is_not_written(filled, tmp_path):
    """Boligsiden drops the pictures of a home it has taken down, and the
    database keeps the row because ingest upserts. It is not for sale, so it
    is not on the map and not in the totals either."""
    filled.execute("UPDATE listings SET image_url = NULL WHERE case_id = 'a'")
    filled.execute("UPDATE listings SET image_url = '' WHERE case_id = 'b'")
    filled.execute(
        "INSERT INTO listings (case_id, price, housing_area, lat, lon, image_url,"
        " first_seen_at, last_seen_at) VALUES ('c', 1, 1, 55.7, 12.5,"
        " 'https://img.example/c.jpg', '2026-08-01', '2026-08-31')"
    )
    build.run(filled, tmp_path)
    written = json.loads((tmp_path / "data/listings.json").read_text())
    assert [l["case_id"] for l in written] == ["c"]
    assert json.loads((tmp_path / "data/meta.json").read_text())["bounds"]["total"] == 1
    assert list(json.loads((tmp_path / "data/search.json").read_text())) == ["c"]


def test_housing_areas_ship_as_centre_points():
    """The map draws a circle round each estate and the filter measures to
    its centre, so an outline becomes the point in the middle of it."""
    square = [[12.0, 55.0], [12.2, 55.0], [12.2, 55.2], [12.0, 55.2], [12.0, 55.0]]
    small = [[13.0, 56.0], [13.01, 56.0], [13.01, 56.01], [13.0, 56.0]]
    out = build.centres({"type": "FeatureCollection", "features": [
        {"type": "Feature", "properties": {"n": 1},
         "geometry": {"type": "Polygon", "coordinates": [square]}},
        {"type": "Feature", "properties": {"n": 2},
         "geometry": {"type": "MultiPolygon", "coordinates": [[small], [square]]}},
        {"type": "Feature", "properties": {"n": 3},
         "geometry": {"type": "Point", "coordinates": [12.5, 55.5]}},
    ]})
    coords = [f["geometry"]["coordinates"] for f in out["features"]]
    assert all(f["geometry"]["type"] == "Point" for f in out["features"])
    assert coords[0] == pytest.approx([12.1, 55.1])
    assert coords[1] == pytest.approx([12.1, 55.1]), "the largest part wins"
    assert coords[2] == [12.5, 55.5]
    assert [f["properties"]["n"] for f in out["features"]] == [1, 2, 3]


def test_the_build_carries_the_commute_and_its_workplaces(filled, tmp_path):
    from finddatbolig.config import WORKPLACES

    build.run(filled, tmp_path)
    listing = json.loads((tmp_path / "data/listings.json").read_text())[0]
    meta = json.loads((tmp_path / "data/meta.json").read_text())
    for w in WORKPLACES:
        assert w["column"] in listing
    assert [w["address"] for w in meta["commute"]["workplaces"]] == [
        w["address"] for w in WORKPLACES
    ]


def test_a_home_the_latest_scrape_did_not_return_is_not_written(filled, tmp_path):
    """A sold home usually just stops coming back from Boligsiden, and its
    row keeps the picture it had. Missing from the latest scrape of its
    municipality means no longer for sale."""
    filled.execute(
        "INSERT INTO listings (case_id, price, housing_area, municipality_slug,"
        " lat, lon, image_url, first_seen_at, last_seen_at) VALUES ('sold', 1, 1,"
        " 'koebenhavn', 55.7, 12.5, 'https://img.example/sold.jpg',"
        " '2026-07-01', '2026-08-01')"
    )
    build.run(filled, tmp_path)
    written = {l["case_id"] for l in json.loads((tmp_path / "data/listings.json").read_text())}
    assert "sold" not in written
    assert json.loads((tmp_path / "data/meta.json").read_text())["bounds"]["total"] == 2


def test_scraping_one_municipality_hides_nothing_elsewhere(filled, tmp_path):
    # `fdb ingest koebenhavn` moved Copenhagen on; Gentofte's last scrape is
    # still its latest, so its home is still for sale.
    filled.execute(
        "UPDATE listings SET last_seen_at = '2026-09-07T00:00:00+00:00'"
        " WHERE municipality_slug = 'koebenhavn'"
    )
    build.run(filled, tmp_path)
    written = {l["case_id"] for l in json.loads((tmp_path / "data/listings.json").read_text())}
    assert written == {"a", "b"}


def test_each_home_s_journeys_are_a_file_of_their_own(filled, tmp_path):
    """Only the panel reads a journey, one home at a time, so opening a house
    fetches that house's and nothing else."""
    trip = {"leave": 1, "arrive": 2, "legs": [["walk", 1, [[55.7, 12.5], [55.71, 12.5]]]]}
    filled.execute(
        "UPDATE listings SET commute_1_journey = ? WHERE case_id = 'a'",
        (json.dumps(trip),),
    )
    stale = tmp_path / "data/journeys/sold-last-week.json"
    stale.parent.mkdir(parents=True)
    stale.write_text("[]")

    build.run(filled, tmp_path)
    written = json.loads((tmp_path / "data/journeys/a.json").read_text())
    assert written[0] == trip and written[1] is None
    # No journey at all, no file; and nothing left over from the last build.
    assert not (tmp_path / "data/journeys/b.json").exists()
    assert not stale.exists()


def test_every_build_is_stamped_so_its_journeys_are_new_urls(filled, tmp_path, monkeypatch):
    """Journeys are fetched long after the page loads, where a hard reload
    does not reach; the stamp in their URL is what keeps a browser from
    drawing the last build's."""
    stamps = iter(["2026-10-25T07:00:00", "2026-10-26T04:00:00"])

    class Clock:
        @staticmethod
        def now(tz):
            from datetime import datetime
            return datetime.fromisoformat(next(stamps))

    monkeypatch.setattr(build, "datetime", Clock)
    build.run(filled, tmp_path / "one")
    build.run(filled, tmp_path / "two")
    first = json.loads((tmp_path / "one/data/meta.json").read_text())["build"]
    second = json.loads((tmp_path / "two/data/meta.json").read_text())["build"]
    assert first and second and first != second
