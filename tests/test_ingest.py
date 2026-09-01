"""The scraper's job is to turn one Boligsiden case into one flat row."""

import json
from datetime import UTC, datetime

import pytest

from finddatbolig.ingest import flatten, seed_history, upsert


def test_flatten_pulls_out_the_fields_we_filter_on(sample_case):
    row = flatten(sample_case)

    assert row["case_id"] == sample_case["caseID"]
    assert row["lat"] and row["lon"]
    assert row["price"] == sample_case["priceCash"]
    assert row["municipality_slug"] == "dragoer"
    assert row["address"].startswith(sample_case["address"]["road"]["name"])


def test_flatten_survives_a_case_with_nothing_in_it():
    row = flatten({})

    assert row["case_id"] is None
    assert row["price"] is None
    # Booleans still have to be storable integers, not None.
    assert row["has_balcony"] == 0


def test_energy_label_is_normalised_to_upper_case(sample_case):
    sample_case["energyLabel"] = "d"
    assert flatten(sample_case)["energy_label"] == "D"


def test_upsert_inserts_then_updates_without_duplicating(conn, sample_case):
    now = datetime.now(UTC).isoformat()
    row = flatten(sample_case)

    assert upsert(conn, [row], now) == (1, 0)

    row["price"] = 1
    assert upsert(conn, [row], now) == (0, 1)

    stored = conn.execute("SELECT case_id, price FROM listings").fetchall()
    assert len(stored) == 1
    assert stored[0]["price"] == 1


def test_upsert_keeps_the_first_seen_date(conn, sample_case):
    row = flatten(sample_case)
    upsert(conn, [row], "2026-01-01T00:00:00+00:00")
    upsert(conn, [row], "2026-02-01T00:00:00+00:00")

    stored = conn.execute(
        "SELECT first_seen_at, last_seen_at FROM listings"
    ).fetchone()
    assert stored["first_seen_at"].startswith("2026-01-01")
    assert stored["last_seen_at"].startswith("2026-02-01")


def test_a_seeded_first_seen_survives_the_next_scrape(conn, tmp_path):
    """Nothing is committed and no cache is kept, so the live site is the
    only record of when a home first appeared. It has to survive re-ingest."""
    previous = tmp_path / "prev.json"
    previous.write_text(json.dumps([
        {"case_id": "old", "first_seen_at": "2026-01-15T00:00:00+00:00"},
    ]))

    assert seed_history(conn, previous) == 1

    upsert(conn, [{"case_id": "old", "price": 4_000_000},
                  {"case_id": "new", "price": 5_000_000}],
           now="2026-08-31T00:00:00+00:00")

    seen = dict(conn.execute("SELECT case_id, first_seen_at FROM listings"))
    assert seen["old"] == "2026-01-15T00:00:00+00:00"
    assert seen["new"] == "2026-08-31T00:00:00+00:00"


def test_seeding_a_missing_file_is_a_no_op(conn, tmp_path):
    # The very first deployment has nothing to seed from, and that is fine:
    # every home is genuinely first seen today.
    assert seed_history(conn, tmp_path / "absent.json") == 0


def test_a_seed_with_no_dates_in_it_is_ignored(conn, tmp_path):
    previous = tmp_path / "prev.json"
    previous.write_text(json.dumps([{"case_id": "x", "first_seen_at": None}]))
    assert seed_history(conn, previous) == 0


@pytest.mark.parametrize(
    "body",
    ['{"message": "no such object"}', '"<html>503</html>"', "42", "null"],
)
def test_a_seed_that_is_not_a_list_of_homes_is_ignored(conn, tmp_path, body):
    """The seed file is downloaded from the live site, so it can turn out to
    be an error page or an error object that still parses as JSON. That is a
    first run as far as seeding goes - not an AttributeError halfway through
    the job, with some homes seeded and the rest not."""
    previous = tmp_path / "prev.json"
    previous.write_text(body)
    assert seed_history(conn, previous) == 0
