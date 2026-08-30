"""Talking to Overpass: mirror failover, caching, and empty answers."""

import json

import httpx
import pytest

from finddatbolig import overpass


@pytest.fixture(autouse=True)
def no_cache(tmp_path, monkeypatch):
    monkeypatch.setattr(overpass, "CACHE_DIR", tmp_path)
    monkeypatch.setattr(overpass, "_preferred", None)
    return tmp_path


def fake_transport(monkeypatch, responses):
    """Answer each successive POST with the next entry in `responses`."""
    calls = []

    def post(url, **kwargs):
        calls.append(url)
        status, body = responses[min(len(calls) - 1, len(responses) - 1)]
        if isinstance(body, Exception):
            raise body
        return httpx.Response(
            status, content=json.dumps(body), request=httpx.Request("POST", url)
        )

    monkeypatch.setattr(overpass.httpx, "post", post)
    return calls


def test_a_mirror_returning_data_is_used(no_cache, monkeypatch):
    fake_transport(monkeypatch, [(200, {"elements": [{"id": 1}]})])
    assert overpass.query("q")["elements"] == [{"id": 1}]


def test_a_failing_mirror_falls_through_to_the_next(no_cache, monkeypatch):
    calls = fake_transport(
        monkeypatch, [(504, {}), (200, {"elements": [{"id": 2}]})]
    )
    assert overpass.query("q")["elements"] == [{"id": 2}]
    assert len(calls) == 2


def test_an_empty_answer_is_a_failure_by_default(no_cache, monkeypatch):
    # A mirror behind on replication answers 200 with nothing in it.
    fake_transport(monkeypatch, [(200, {"elements": []})])
    with pytest.raises(overpass.OverpassError):
        overpass.query("q", attempts=1)


def test_an_empty_answer_is_accepted_when_it_is_a_valid_result(no_cache, monkeypatch):
    # A map tile with no motorway in it really does come back empty; retrying
    # it until the attempts run out would stall the whole build.
    fake_transport(monkeypatch, [(200, {"elements": []})])
    assert overpass.query("q", allow_empty=True)["elements"] == []


def test_a_successful_answer_is_cached_and_not_refetched(no_cache, monkeypatch):
    calls = fake_transport(monkeypatch, [(200, {"elements": [{"id": 3}]})])
    overpass.query("same query")
    overpass.query("same query")
    assert len(calls) == 1


def test_an_empty_cached_answer_is_still_served_from_cache(no_cache, monkeypatch):
    calls = fake_transport(monkeypatch, [(200, {"elements": []})])
    overpass.query("empty tile", allow_empty=True)
    overpass.query("empty tile", allow_empty=True)
    assert len(calls) == 1


def test_every_mirror_failing_raises(no_cache, monkeypatch):
    fake_transport(monkeypatch, [(504, {})])
    with pytest.raises(overpass.OverpassError, match="all Overpass mirrors failed"):
        overpass.query("q", attempts=1)


def test_the_endpoint_that_worked_is_tried_first_next_time(no_cache, monkeypatch):
    monkeypatch.setattr(overpass, "_preferred", None)
    # The first mirror is dead, the second answers.
    calls = fake_transport(monkeypatch, [(504, {}), (200, {"elements": [{"id": 4}]})])
    overpass.query("first")
    assert calls == [overpass.ENDPOINTS[0], overpass.ENDPOINTS[1]]

    # The second query goes straight to the one that worked, saving a timeout.
    later = fake_transport(monkeypatch, [(200, {"elements": [{"id": 5}]})])
    overpass.query("second")
    assert later == [overpass.ENDPOINTS[1]]
