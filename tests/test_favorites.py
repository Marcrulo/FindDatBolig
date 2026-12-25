"""The favorites' sales material: looked up once, kept in the favorites Gist."""

import json

import httpx
import pytest

from finddatbolig import favorites, material

FAV = favorites.FAVORITES_FILE
MAT = favorites.MATERIAL_FILE


def star(case_id, url=None):
    return {"case_id": case_id, "address": f"Vej {case_id}",
            "case_url": url if url is not None else f"https://www.edc.dk/sag/?sagsnr={case_id}"}


class FakeGitHub:
    """The Gist API as far as `update` uses it, holding one favorites Gist
    among others."""

    def __init__(self, favs, found=None, token="good"):
        self.token = token
        files = {FAV: {"content": json.dumps(favs)}}
        if found is not None:
            files[MAT] = {"content": json.dumps(found)}
        self.gists = {"other": {"id": "other", "files": {"notes.md": {"content": "x"}}},
                      "g1": {"id": "g1", "files": files}}
        self.patches = []

    def handler(self, request):
        if request.headers.get("authorization") != f"Bearer {self.token}":
            return httpx.Response(401, json={"message": "Bad credentials"})
        path = request.url.path
        if path == "/gists" and request.method == "GET":
            return httpx.Response(200, json=[
                {"id": g["id"], "files": {n: {"filename": n} for n in g["files"]}}
                for g in self.gists.values()])
        gist = self.gists[path.removeprefix("/gists/")]
        if request.method == "PATCH":
            body = json.loads(request.content)
            self.patches.append(body)
            gist["files"].update(body["files"])
        return httpx.Response(200, json=gist)

    def material(self):
        return json.loads(self.gists["g1"]["files"][MAT]["content"])


@pytest.fixture
def github(monkeypatch):
    def make(*args, **kwargs):
        hub = FakeGitHub(*args, **kwargs)
        monkeypatch.setattr(favorites, "_github", lambda token: httpx.Client(
            base_url=favorites.GITHUB_API, transport=httpx.MockTransport(hub.handler),
            headers={"Authorization": f"Bearer {token}"}))
        return hub
    return make


DOCS = {"documents": [{"kind": "salgsopstilling", "name": "Salgsopstilling",
                       "url": "https://x.mindworking.eu/1"}], "overlay": None}


def run(lookup, links_now=dict, **kwargs):
    return favorites.update("good", lookup=lookup, links_now=links_now, pause=0,
                            log=lambda m: None, **kwargs)


def test_only_favorites_without_links_are_looked_up(github):
    had = {**DOCS, "checked_at": "2026-12-01T00:00:00+00:00"}
    hub = github([star("1"), star("2")], found={"1": had})
    asked = []
    run(lambda url: asked.append(url) or DOCS)
    assert asked == ["https://www.edc.dk/sag/?sagsnr=2"]
    saved = hub.material()
    assert saved["1"] == had, "a home that had links was changed"
    assert saved["2"]["documents"] == DOCS["documents"]
    assert saved["2"]["checked_at"]


def test_only_the_material_file_is_written(github):
    hub = github([star("1")])
    run(lambda url: DOCS)
    assert len(hub.patches) == 1
    # The favorites list - which the site may be saving at the same moment -
    # is not in the write.
    assert list(hub.patches[0]["files"]) == [MAT]


def test_nothing_new_writes_nothing(github):
    hub = github([star("1")], found={"1": {**DOCS, "checked_at": "x"}})
    asked = []
    run(lambda url: asked.append(url) or DOCS)
    assert asked == [] and hub.patches == []


def test_an_unstarred_home_drops_out(github):
    hub = github([star("1")], found={"1": {**DOCS, "checked_at": "x"},
                                     "gone": {**DOCS, "checked_at": "x"}})
    run(lambda url: DOCS)
    assert list(hub.material()) == ["1"]


@pytest.mark.parametrize("outcome, why", [
    (material.GatedError("home emails it"), "Email only (home)"),
    (material.MaterialError("page moved"), "Unreadable page"),
    (httpx.ConnectError("down"), "not reachable"),
    ({"documents": [], "overlay": None}, "No documents yet"),
])
def test_a_home_without_links_gets_a_reason_and_is_tried_again(github, outcome, why):
    url1 = "https://home.dk/sag/1" if isinstance(outcome, material.GatedError) else None
    hub = github([star("1", url=url1), star("2")])

    def lookup(url):
        if url.endswith("1"):
            if isinstance(outcome, Exception):
                raise outcome
            return outcome
        return DOCS

    run(lookup)
    # The failure costs nothing but that home: the other is saved, and the
    # first gets why, without links, so the next run asks again.
    saved = hub.material()
    assert saved["2"]["documents"] == DOCS["documents"]
    assert why in saved["1"]["reason"]
    assert saved["1"]["documents"] == [] and saved["1"]["overlay"] is None
    asked = []
    run(lambda url: asked.append(url) or DOCS)
    assert len(asked) == 1 and "reason" not in hub.material()["1"]


def test_an_unchanged_reason_writes_nothing(github):
    hub = github([star("1")])
    run(lambda url: {"documents": [], "overlay": None})
    run(lambda url: {"documents": [], "overlay": None})
    assert len(hub.patches) == 1


def test_an_unsupported_agent_says_so(github):
    hub = github([star("1", url="https://www.boligsiden.dk/viderestilling/x")])
    # The real lookup: it turns an unknown agent down before any request.
    run(material.links)
    assert "Agent not supported" in hub.material()["1"]["reason"]


def test_a_dry_run_writes_nothing(github):
    hub = github([star("1")])
    found = run(lambda url: DOCS, dry_run=True)
    assert "1" in found and hub.patches == []


def test_a_favorite_without_an_agent_link_is_not_asked_about(github):
    hub = github([star("1", url="")])
    asked = []
    run(lambda url: asked.append(url) or DOCS)
    assert asked == []
    assert hub.material()["1"]["reason"] == "No agent link"


def test_a_refused_token_says_what_it_needs(github):
    github([star("1")], token="other")
    with pytest.raises(favorites.FavoritesError, match="gist scope"):
        run(lambda url: DOCS)


def test_no_favorites_gist_is_an_error_not_a_new_gist(github):
    hub = github([])
    del hub.gists["g1"]
    with pytest.raises(favorites.FavoritesError, match="star a home"):
        run(lambda url: DOCS)


# --- what a lookup returns ----------------------------------------------------

def test_nybolig_gives_the_overlay_address_without_a_login(monkeypatch):
    from test_material import CANONICAL, LISTING, LISTING_PAGE

    monkeypatch.delenv("FDB_NYBOLIG_COOKIE", raising=False)
    seen = []

    def handler(request):
        seen.append(request)
        if str(request.url) == LISTING:
            return httpx.Response(301, headers={"location": CANONICAL})
        return httpx.Response(200, text=LISTING_PAGE)

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        got = material.links(LISTING, client=client)
    assert got["documents"] == []
    overlay = httpx.URL(got["overlay"])
    assert overlay.host == "www.nybolig.dk"
    assert overlay.path == material.OVERLAY_PATH
    assert overlay.params["ctxParameters"] == "SUNhc2U6ODA4MTkz"
    assert overlay.params["returnUrl"] == "/villa/2800/enighedsvej/n260410/n2604100000344"
    # Only the listing page was asked for, and without any session.
    assert all("downloadsalesmaterials" not in str(r.url) for r in seen)
    assert all("cookie" not in r.headers for r in seen)


def test_an_open_agent_gives_its_links_named_by_contents():
    from test_material import ENERGIMAERKE, SALGSOPSTILLING

    page = (
        "{'url':'https://danbolig.mindworking.eu/api/Public/Documents/"
        "ea74f24d-ae3c-4ff5-844b-4952240aea91','name':'Salgsopstilling'} "
        "{'url':'https://danbolig.mindworking.eu/api/Public/Documents/"
        "1de35466-94f0-4a58-a8ac-05230fb1aa32','name':'Energimærke'}"
    )
    # The labels are swapped: the kinds must come from the PDFs.
    pdfs = {"ea74f24d-ae3c-4ff5-844b-4952240aea91": ENERGIMAERKE,
            "1de35466-94f0-4a58-a8ac-05230fb1aa32": SALGSOPSTILLING}

    def handler(request):
        if "mindworking.eu" in request.url.host:
            return httpx.Response(200, content=pdfs[request.url.path.rsplit("/", 1)[1]])
        return httpx.Response(200, text=page)

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        got = material.links("https://www.danbolig.dk?propertyid=1", client=client)
    assert got["overlay"] is None
    assert [(d["kind"], d["name"]) for d in got["documents"]] == [
        ("energimaerke", "Salgsopstilling"), ("salgsopstilling", "Energimærke")]


def test_the_agent_link_comes_from_the_live_listings(github):
    # Starred while the site linked through Boligsiden's redirect, which
    # Cloudflare keeps scripts out of; the listings now have the agent's own.
    github([star("1", url="https://www.boligsiden.dk/viderestilling/abc")])
    asked = []
    run(lambda url: asked.append(url) or DOCS,
        links_now=lambda: {"1": "https://www.edc.dk/sag/?sagsnr=1"})
    assert asked == ["https://www.edc.dk/sag/?sagsnr=1"]


def test_without_the_live_listings_the_favorites_own_link_is_used(github):
    github([star("1")])
    asked = []
    run(lambda url: asked.append(url) or DOCS)
    assert asked == ["https://www.edc.dk/sag/?sagsnr=1"]


# --- a second look when classify has learned more --------------------------------

UNNAMED = {"documents": [{"kind": None, "name": "dokument", "url": "https://x.mindworking.eu/9"}],
           "overlay": None, "checked_at": "x"}


def test_unnamed_documents_from_an_older_classify_are_looked_up_once_more(github):
    hub = github([star("1")], found={"1": UNNAMED})
    run(lambda url: {**DOCS, "classifier": material.CLASSIFIER_VERSION})
    saved = hub.material()["1"]
    assert saved["documents"] == DOCS["documents"]
    # Named by the current classify, or not: it is not asked about again.
    again = []
    run(lambda url: again.append(url) or DOCS)
    assert again == []


def test_unnamed_documents_from_the_current_classify_are_left_alone(github):
    hub = github([star("1")], found={"1": {**UNNAMED, "classifier": material.CLASSIFIER_VERSION}})
    asked = []
    run(lambda url: asked.append(url) or DOCS)
    assert asked == [] and hub.patches == []


def test_repeated_kinds_from_an_older_version_are_looked_up_once_more(github):
    twice = {"documents": DOCS["documents"] * 2, "overlay": None, "checked_at": "x",
             "classifier": material.CLASSIFIER_VERSION - 1}
    hub = github([star("1")], found={"1": twice})
    run(lambda url: {**DOCS, "classifier": material.CLASSIFIER_VERSION})
    assert hub.material()["1"]["documents"] == DOCS["documents"]


def test_a_second_look_that_fails_keeps_the_links(github):
    hub = github([star("1")], found={"1": UNNAMED})

    def lookup(url):
        raise material.MaterialError("page moved")

    run(lookup)
    assert hub.patches == []


# --- Nybolig and Estate: documents with a session, the list without --------------

NYBOLIG = "https://www.nybolig.dk/villa/1"
LIST = {"documents": [], "overlay": "https://www.nybolig.dk/login/user/downloadsalesmaterials?x=1"}


def _nybolig_links(monkeypatch, overlay_response):
    from test_material import COOKIE, LISTING, SALGSOPSTILLING, _nybolig

    monkeypatch.setenv("FDB_NYBOLIG_COOKIE", COOKIE)
    seen = []
    site = _nybolig(overlay_response, seen)._transport.handler

    def handler(request):
        if "mindworking.eu" in request.url.host:
            assert "cookie" not in request.headers
            return httpx.Response(200, content=SALGSOPSTILLING)
        return site(request)

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        return material.links(LISTING, client=client), seen


def test_nybolig_gives_its_documents_with_a_session(monkeypatch):
    from test_material import OVERLAY

    got, _ = _nybolig_links(monkeypatch, httpx.Response(200, text=OVERLAY))
    assert got["overlay"] is None and got["site"] == "Nybolig"
    assert got["documents"][0]["kind"] == "salgsopstilling"
    assert "mindworking.eu" in got["documents"][0]["url"]


@pytest.mark.parametrize("response, over", [
    (httpx.Response(302, headers={"location": "/login"}), True),
    (httpx.Response(429), True),
    (httpx.Response(200, text="<p>none</p>"), False),
])
def test_a_session_that_does_not_work_falls_back_to_the_list(monkeypatch, response, over):
    got, seen = _nybolig_links(monkeypatch, response)
    assert got["documents"] == [] and material.OVERLAY_PATH in got["overlay"]
    assert got["session_over"] is over and got["session_error"]
    assert sum(material.OVERLAY_PATH in str(r.url) for r in seen) == 1


def test_a_list_link_becomes_documents_once_there_is_a_session(github, monkeypatch):
    monkeypatch.delenv("FDB_NYBOLIG_COOKIE", raising=False)
    hub = github([star("1", url=NYBOLIG)], found={"1": LIST})
    asked = []
    run(lambda url: asked.append(url) or DOCS)
    assert asked == []
    monkeypatch.setenv("FDB_NYBOLIG_COOKIE", "a=1")
    run(lambda url: asked.append(url) or DOCS)
    assert asked == [NYBOLIG]
    assert hub.material()["1"]["documents"] == DOCS["documents"]


def test_a_session_that_has_run_out_is_used_once_per_run(github, monkeypatch):
    monkeypatch.setenv("FDB_NYBOLIG_COOKIE", "a=1")
    hub = github([star("1", url=NYBOLIG), star("2", url=NYBOLIG), star("3", url=NYBOLIG)],
                 found={"1": LIST, "2": LIST})
    calls = []

    def lookup(url, session=True):
        calls.append(session)
        return {**LIST, "session_error": "run out", "session_over": True} if session else LIST

    run(lookup)
    # 1 finds out; 2 keeps its link unasked; 3, new, gets its link without it.
    assert calls == [True, False]
    saved = hub.material()
    assert saved["1"] == LIST and saved["2"] == LIST
    assert saved["3"]["overlay"] and "session_error" not in saved["3"]


def test_a_rate_limited_agent_is_not_asked_again_in_the_run(github, monkeypatch):
    monkeypatch.setenv("FDB_NYBOLIG_COOKIE", "a=1")
    github([star("1", url=NYBOLIG), star("2", url=NYBOLIG), star("3")])
    asked = []

    def lookup(url):
        asked.append(url)
        if url == NYBOLIG:
            raise material.RateLimitedError("429")
        return DOCS

    run(lookup)
    assert asked == [NYBOLIG, "https://www.edc.dk/sag/?sagsnr=3"]


def test_an_empty_list_is_not_read_again_at_every_star(github, monkeypatch):
    monkeypatch.setenv("FDB_NYBOLIG_COOKIE", "a=1")
    github([star("1", url=NYBOLIG)])
    asked = []
    for _ in range(2):
        run(lambda url: asked.append(url) or
            {**LIST, "session_error": "none", "session_over": False})
    assert len(asked) == 1


def test_documents_are_never_traded_for_the_list(github, monkeypatch):
    had = {**UNNAMED, "site": "Nybolig"}
    hub = github([star("1", url=NYBOLIG)], found={"1": had})
    monkeypatch.delenv("FDB_NYBOLIG_COOKIE", raising=False)
    run(lambda url: pytest.fail("asked without a session"))
    monkeypatch.setenv("FDB_NYBOLIG_COOKIE", "a=1")
    run(lambda url: LIST)
    assert hub.patches == []


def test_a_rate_limit_on_the_list_stops_that_agent_too(github, monkeypatch):
    monkeypatch.setenv("FDB_NYBOLIG_COOKIE", "a=1")
    hub = github([star("1", url=NYBOLIG), star("2", url=NYBOLIG)])
    asked = []
    run(lambda url: asked.append(url) or {**LIST, "session_error": "429",
                                          "session_over": True, "rate_limited": True})
    assert asked == [NYBOLIG]
    assert set(hub.material()["1"]) == {"documents", "overlay", "checked_at"}
