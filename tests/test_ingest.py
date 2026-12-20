"""The scraper's job is to turn one Boligsiden case into one flat row."""

import json
from datetime import UTC, datetime

import pytest

from finddatbolig.ingest import agent_url, backfill_buildings, flatten, seed_history, upsert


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


def test_the_agent_link_is_the_agents_own_when_boligsiden_gives_one(sample_case):
    assert flatten(sample_case)["case_url"] == sample_case["caseUrl"]


def test_without_one_the_agent_link_is_built_from_the_agents_case_number(sample_case):
    # The API stopped sending caseUrl; the agent's own case number is still there.
    del sample_case["caseUrl"]

    assert flatten(sample_case)["case_url"] == "https://www.edc.dk/sag/?sagsnr=28904032"


def test_an_agent_of_no_known_pattern_goes_through_boligsidens_redirect(sample_case):
    del sample_case["caseUrl"]
    sample_case["realtor"]["realtorBranch"]["name"] = "Some Small Agent"

    assert flatten(sample_case)["case_url"] == (
        f"https://www.boligsiden.dk/viderestilling/{sample_case['caseID']}"
    )


@pytest.mark.parametrize("chain, case_number, url", [
    ("danbolig", "0630001612063dan", "https://www.danbolig.dk?propertyid=0630001612&brokerid=063"),
    ("Nybolig", "03850000517260385nyb",
     "https://www.nybolig.dk/services/redirect/case/N260385/N2603850000517"),
    ("Nybolig", "31JE2181_270123", "https://www.nybolig.dk/services/redirect/case/N270123/31JE2181"),
    ("Estate", "01240000532260124est",
     "https://www.estate.dk/services/redirect/case/N260124/N2601240000532"),
    ("LokalBolig", "12-X00023263504lok", "https://www.lokalbolig.dk/?sag=12-X0002326"),
    ("RealMæglerne", "159-8509(159)",
     "https://www.realmaeglerne.dk/301-redirect/?mgl=R159&sagsnr=159-8509"),
    ("RealMæglerne", "374502", "https://www.realmaeglerne.dk/301-redirect/?mgl=R374&sagsnr=374502"),
    ("home", "1120001896112hom", "https://home.dk/sag/1120001896"),
    ("Nybolig", "not a case number", None),
    ("Some Small Agent", "123", None),
])
def test_each_chains_case_number_rebuilds_its_address(chain, case_number, url):
    # Pairs as the API sent them while it still had caseUrl.
    assert agent_url(chain, case_number) == url


def test_a_case_with_no_id_has_no_agent_link():
    assert flatten({})["case_url"] is None


def _with_buildings(case, *names):
    case.setdefault("address", {})["buildings"] = [
        {"buildingName": n, "totalArea": 20} for n in names
    ]
    return case


def test_a_garage_is_read_from_the_building_register(sample_case):
    """Boligsiden ships the BBR buildings at each address, and a garage in a
    register is a garage. The sales text is not evidence of one: four in five
    homes with a registered garage never mention it, and the ones that do
    include "mulighed for garage" and "ingen garage"."""
    row = flatten(_with_buildings(sample_case, "Fritliggende enfamilieshus (parcelhus)", "Garage"))
    assert row["has_garage"] == 1
    assert row["has_carport"] == 0


def test_a_carport_is_not_a_garage(sample_case):
    # The distinction the description cannot make, which is half the point of
    # reading the register instead.
    row = flatten(_with_buildings(sample_case, "Carport"))
    assert row["has_garage"] == 0
    assert row["has_carport"] == 1


def test_a_home_with_no_register_is_unknown_rather_than_bare(sample_case):
    """444 of the listings have no buildings list - mostly flats and plots.
    Storing 0 would state that they have no garage, which nobody checked. The
    filter still passes over them; the database just does not claim it."""
    sample_case.setdefault("address", {}).pop("buildings", None)
    row = flatten(sample_case)
    assert row["has_garage"] is None
    assert row["has_carport"] is None


def test_the_backfill_reads_the_scrape_already_on_disk(conn, sample_case):
    """The register arrived with every scrape and was kept in `raw`. Filling
    the columns in is a pass over what is already stored - no rescrape."""
    row = flatten(_with_buildings(sample_case, "Garage"))
    # Stored the way a database written before these columns existed would be.
    row["has_garage"] = row["has_carport"] = None
    upsert(conn, [row], "2026-09-06T00:00:00+00:00")

    assert backfill_buildings(conn) == 1

    got = conn.execute("SELECT has_garage, has_carport FROM listings").fetchone()
    assert (got["has_garage"], got["has_carport"]) == (1, 0)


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
