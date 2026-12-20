"""Fetching a home's sales material: read the GUID, then the PDFs."""

import httpx
import pytest

from finddatbolig import material

# The view-model, as EDC embeds it in the page - once plain, once with every
# quote backslash-escaped inside a larger JSON string. Both forms carry the
# same `id`, which is the caseGuid.
PAGE = (
    '<script>{"vm":{"id":"24cc4581-aa73-44f6-85bd-c54bcb99f89b",'
    '"caseId":2498197,"caseNumber":"27204883"}}</script>'
    '<script>{\\"vm\\":{\\"id\\":\\"24cc4581-aa73-44f6-85bd-c54bcb99f89b\\",'
    '\\"caseId\\":2498197,\\"caseNumber\\":\\"27204883\\"}}</script>'
)
GUID = "24cc4581-aa73-44f6-85bd-c54bcb99f89b"


def test_a_bare_case_number_is_its_own_sagsnr():
    assert material.edc_sagsnr("27204883") == "27204883"


def test_the_sagsnr_is_read_from_the_stored_agent_link():
    # What the scraper keeps in case_url for an EDC home.
    assert material.edc_sagsnr("https://www.edc.dk/sag/?sagsnr=27204883") == "27204883"


def test_the_sagsnr_is_read_from_a_canonical_edc_url():
    url = "https://www.edc.dk/alle-boliger/ejerlejlighed/2720-vanloese/aaloekkevej-29-2-th/27204883/"
    assert material.edc_sagsnr(url) == "27204883"


def test_a_non_edc_link_has_no_sagsnr():
    assert material.edc_sagsnr("https://www.nybolig.dk/bolig/123") is None


def test_the_case_guid_is_read_from_either_json_form():
    assert material.extract_case_guid(PAGE) == GUID


def test_a_page_without_a_view_model_has_no_guid():
    assert material.extract_case_guid("<html>gone</html>") is None


def test_the_download_url_carries_the_guid_type_and_key():
    url = material.document_url(GUID, "CaseEnergyReport")
    assert f"caseGuid={GUID}" in url
    assert f"documentTypeId={material.EDC_DOCUMENT_TYPES['CaseEnergyReport']}" in url
    assert f"subscription-key={material.EDC_SUBSCRIPTION_KEY}" in url


def test_an_unknown_document_type_is_rejected():
    with pytest.raises(material.MaterialError):
        material.document_url(GUID, "NotADocument")


def _client(handler) -> httpx.Client:
    return httpx.Client(transport=httpx.MockTransport(handler))


def test_resolving_fetches_the_page_and_reads_the_guid():
    def handler(request):
        assert "sagsnr=27204883" in str(request.url)
        return httpx.Response(200, text=PAGE)

    with _client(handler) as client:
        assert material.resolve_case_guid(client, "27204883") == GUID


def test_resolving_a_non_edc_target_is_an_error():
    with _client(lambda r: httpx.Response(200)) as client:
        with pytest.raises(material.MaterialError):
            material.resolve_case_guid(client, "https://www.home.dk/bolig/x")


def test_a_page_with_no_guid_is_an_error():
    with _client(lambda r: httpx.Response(200, text="<html></html>")) as client:
        with pytest.raises(material.MaterialError):
            material.resolve_case_guid(client, "27204883")


def test_only_the_documents_that_exist_come_back():
    # EDC answers 400 "not found on case" for a type this listing lacks; that
    # is expected, not an error - a listing has only some of the types.
    present = {"CasePresentation", "CaseSOP"}

    def handler(request):
        is_present = any(
            material.EDC_DOCUMENT_TYPES[t] in str(request.url) for t in present
        )
        if is_present:
            return httpx.Response(200, content=b"%PDF-1.4 ...")
        return httpx.Response(400, json={"message": "Document not found on case"})

    with _client(handler) as client:
        got = dict(material.documents(client, GUID))
    assert set(got) == present
    assert all(pdf.startswith(b"%PDF") for pdf in got.values())


def test_a_server_error_while_downloading_is_not_swallowed():
    with _client(lambda r: httpx.Response(500)) as client:
        with pytest.raises(httpx.HTTPStatusError):
            list(material.documents(client, GUID, ["CasePresentation"]))


def test_fetch_writes_one_named_pdf_per_document(tmp_path):
    def handler(request):
        if "sagsnr" in str(request.url):
            return httpx.Response(200, text=PAGE)
        if material.EDC_DOCUMENT_TYPES["CasePresentation"] in str(request.url):
            return httpx.Response(200, content=b"%PDF-1.4 presentation")
        return httpx.Response(400, json={"message": "not found"})

    with _client(handler) as client:
        written = material.fetch(
            "27204883", tmp_path, ["CasePresentation"], client=client
        )

    assert written == [tmp_path / "27204883-casepresentation.pdf"]
    assert written[0].read_bytes().startswith(b"%PDF")


def test_fetch_leaves_the_caller_client_open(tmp_path):
    # fetch owns a client only when it makes its own; a passed-in one is the
    # caller's to close.
    client = _client(lambda r: httpx.Response(200, text=PAGE))
    material.fetch("27204883", tmp_path, ["none-match"], client=client)
    assert not client.is_closed
    client.close()


# --- provider dispatch and the other agents --------------------------------

def test_each_agent_url_finds_its_provider():
    cases = {
        "27204883": "EDC",
        "https://www.edc.dk/sag/?sagsnr=1": "EDC",
        "https://www.danbolig.dk?propertyid=1&brokerid=1": "danbolig",
        "https://www.realmaeglerne.dk/301-redirect/?sagsnr=1": "RealMæglerne",
        "https://home.dk/sag/1": "home",
        "https://www.estate.dk/services/redirect/case/a/b": "Estate",
        "https://www.nybolig.dk/services/redirect/case/a/b": "Nybolig",
        "https://www.lokalbolig.dk/?sag=1": "LokalBolig",
    }
    for target, name in cases.items():
        got = material.provider_for(target)
        assert got is not None and got.name == name, target


def test_an_unknown_agent_has_no_provider():
    assert material.provider_for("https://www.some-broker.dk/x") is None


def test_danbolig_reads_the_public_links_from_the_page():
    # danbolig: name after the url.
    page = (
        "junk {'url':'https://danbolig.mindworking.eu/api/Public/Documents/"
        "ea74f24d-ae3c-4ff5-844b-4952240aea91','name':'Salgsopstilling'} more "
        "{'url':'https://danbolig.mindworking.eu/api/Public/Documents/"
        "1de35466-94f0-4a58-a8ac-05230fb1aa32','name':'Energimærke'}"
    )
    with _client(lambda r: httpx.Response(200, text=page)) as client:
        docs = material._resolve_mindworking_page(client, "https://www.danbolig.dk?propertyid=1")
    assert [d.name for d in docs] == ["Salgsopstilling", "Energimærke"]
    assert all("mindworking.eu/api/Public/Documents/" in d.url for d in docs)


def test_lokalbolig_reads_the_public_links_from_the_page():
    # LokalBolig: same platform, but a `title` key that comes before the url.
    page = (
        '\\"documents\\":[{\\"title\\":\\"Energimærke\\",\\"url\\":'
        '\\"https://lokalbolig.mindworking.eu/api/Public/Documents/'
        'e3326f95-7a32-4a9c-b13e-028c7bd6c30c\\",\\"gtmTrackingClass\\":\\"x\\"},'
        '{\\"title\\":\\"Tilstandsrapport\\",\\"url\\":'
        '\\"https://lokalbolig.mindworking.eu/api/Public/Documents/'
        '6a399e09-d65f-4baa-a630-c0480ef58a80\\"}]'
    )
    with _client(lambda r: httpx.Response(200, text=page)) as client:
        docs = material._resolve_mindworking_page(client, "https://www.lokalbolig.dk/bolig/x")
    assert [d.name for d in docs] == ["Energimærke", "Tilstandsrapport"]


def test_realmaeglerne_reads_the_blob_link_from_the_page():
    page = (
        '<a href="https://api.prod.realequity.dk/api/blobs/v2/datanodes/'
        '782c6b63-65ce-4bcd-acdf-44b4ac2a3cb0">Hent</a>'
    )
    with _client(lambda r: httpx.Response(200, text=page)) as client:
        docs = material._resolve_realmaeglerne(client, "https://www.realmaeglerne.dk/x")
    # Which blob is which is left to the PDF's contents, not the order.
    assert [d.name for d in docs] == ["dokument"]


@pytest.mark.parametrize("chain", ["home", "Estate", "Nybolig"])
def test_a_gated_agent_says_so_rather_than_failing(chain, tmp_path, monkeypatch):
    # Without the browser session's cookies, Estate and Nybolig are gated too.
    monkeypatch.delenv("FDB_ESTATE_COOKIE", raising=False)
    monkeypatch.delenv("FDB_NYBOLIG_COOKIE", raising=False)
    url = {
        "home": "https://home.dk/sag/1",
        "Estate": "https://www.estate.dk/services/redirect/case/a/b",
        "Nybolig": "https://www.nybolig.dk/services/redirect/case/a/b",
    }[chain]
    with _client(lambda r: httpx.Response(200)) as client:
        with pytest.raises(material.GatedError):
            material.fetch(url, tmp_path, client=client)


def test_two_documents_with_the_same_name_do_not_overwrite(tmp_path):
    # danbolig lists two Tilstandsrapport documents; both must be kept.
    page = (
        "{'url':'https://danbolig.mindworking.eu/api/Public/Documents/"
        "11111111-1111-1111-1111-111111111111','name':'Tilstandsrapport'}"
        "{'url':'https://danbolig.mindworking.eu/api/Public/Documents/"
        "22222222-2222-2222-2222-222222222222','name':'Tilstandsrapport'}"
    )

    def handler(request):
        if "danbolig.dk" in str(request.url):
            return httpx.Response(200, text=page)
        return httpx.Response(200, content=b"%PDF-1.4")

    with _client(handler) as client:
        written = material.fetch(
            "https://www.danbolig.dk?propertyid=1", tmp_path,
            stem="aaloekkevej-25", client=client,
        )
    assert {p.name for p in written} == {
        "aaloekkevej-25-tilstandsrapport.pdf",
        "aaloekkevej-25-tilstandsrapport-2.pdf",
    }


def test_the_slug_keeps_danish_letters_readable():
    assert material.slug("Åløkkevej 25, Vanløse") == "aaloekkevej-25-vanloese"
    assert material.slug("Energimærke") == "energimaerke"


# --- a pasted document link (e.g. out of a home email) ---------------------

def test_a_direct_document_link_is_recognised():
    for url in [
        "https://home.mindworking.eu/api/Public/Documents/"
        "7e5f4a88-1361-42fd-b8b8-c15b40f5d1bf",
        "https://api.prod.realequity.dk/api/blobs/v2/datanodes/"
        "782c6b63-65ce-4bcd-acdf-44b4ac2a3cb0",
        material.document_url(GUID, "CasePresentation"),
    ]:
        p = material.provider_for(url)
        assert p is not None and p.direct, url


def test_a_direct_link_is_saved_under_the_servers_filename(tmp_path):
    def handler(request):
        return httpx.Response(
            200, content=b"%PDF-1.4",
            headers={"content-disposition":
                     "inline; filename*=utf-8''Salgsopstilling_ejerlejlighed_25.pdf"},
        )

    url = ("https://home.mindworking.eu/api/Public/Documents/"
           "7e5f4a88-1361-42fd-b8b8-c15b40f5d1bf")
    with _client(handler) as client:
        written = material.fetch(url, tmp_path, client=client)
    assert written == [tmp_path / "salgsopstilling-ejerlejlighed-25.pdf"]


# --- what a PDF is, read from its contents ----------------------------------

def _pdf(*pages: str) -> bytes:
    """A minimal PDF with one page per string, each line drawn as text."""
    def esc(line: str) -> str:
        return line.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")

    objs = [
        "<< /Type /Catalog /Pages 2 0 R >>",
        "",  # the page tree, filled in once the pages are numbered
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica "
        "/Encoding /WinAnsiEncoding >>",
    ]
    kids = []
    for text in pages:
        lines = "".join(f"({esc(l)}) Tj 0 -14 Td " for l in text.split("\n"))
        stream = f"BT /F1 12 Tf 40 800 Td {lines}ET"
        objs.append(f"<< /Length {len(stream.encode('latin-1'))} >>\n"
                    f"stream\n{stream}\nendstream")
        objs.append(f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] "
                    f"/Resources << /Font << /F1 3 0 R >> >> "
                    f"/Contents {len(objs)} 0 R >>")
        kids.append(f"{len(objs)} 0 R")
    objs[1] = f"<< /Type /Pages /Kids [{' '.join(kids)}] /Count {len(kids)} >>"
    out, offsets = b"%PDF-1.4\n", []
    for i, body in enumerate(objs, 1):
        offsets.append(len(out))
        out += f"{i} 0 obj\n{body}\nendobj\n".encode("latin-1")
    xref = len(out)
    out += f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode()
    out += "".join(f"{o:010d} 00000 n \n" for o in offsets).encode()
    out += (f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\n"
            f"startxref\n{xref}\n%%EOF\n").encode()
    return out


# Page 1 as the real documents open (seen on Nybolig, danbolig, EDC and
# RealMæglerne). The salgsopstilling names the reports but has no title; the
# DE form text that marks it comes on a later page.
SALGSOPSTILLING = _pdf(
    "Enighedsvej 15 2800 Kongens Lyngby Villa 11.995.000 kr.\n"
    "Kontantpris Udbetaling Ejerudgifter pr. md.\n"
    "Der foreligger tilstandsrapport og elinstallationsrapport.",
    "Salgsopstilling\nFormularens standardtekst er udarbejdet af DE i "
    "samarbejde med Forbrugerrådet Tænk.",
)
TILSTANDSRAPPORT = _pdf(
    "TILSTANDSRAPPORT Enighedsvej 15 - 2800 Kongens Lyngby\n"
    "Se også elinstallationsrapporten og ejerskifteforsikring.",
)
ELRAPPORT = _pdf("ELINSTALLATIONS-\nRAPPORT\nEnighedsvej 15 - 2800 Kongens Lyngby")
ENERGIMAERKE = _pdf("DIN BOLIG HAR ENERGIMÆRKE D\nENERGIMÆRKNINGSRAPPORT\nEnighedsvej 15")
VISUEL = _pdf("Visuel Tilstandsrapport Enighedsvej 15, 2800 Kongens Lyngby")


@pytest.mark.parametrize("pdf, kind", [
    (SALGSOPSTILLING, "salgsopstilling"),
    (TILSTANDSRAPPORT, "tilstandsrapport"),
    (ELRAPPORT, "elinstallationsrapport"),  # hyphenated over a line break
    (ENERGIMAERKE, "energimaerke"),
    (VISUEL, "visuel-tilstandsrapport"),  # not taken for a tilstandsrapport
])
def test_a_pdf_is_known_by_its_contents(pdf, kind):
    assert material.classify(pdf) == kind


def test_a_pdf_of_no_known_kind_or_no_pdf_at_all_is_unknown():
    assert material.classify(_pdf("Lorem ipsum", "dolor sit amet")) is None
    assert material.classify(b"<html>not a pdf</html>") is None


def test_files_are_named_by_contents_not_by_label_or_order(tmp_path):
    # The labels are wrong and the order is not the usual one: the names must
    # come from the PDFs. An unknown document keeps its label.
    blobs = {"a": ENERGIMAERKE, "b": SALGSOPSTILLING, "c": _pdf("Lorem ipsum")}
    docs = [material.Document("Salgsopstilling", "https://x/a"),
            material.Document("Tilstandsrapport", "https://x/b"),
            material.Document("Bilag", "https://x/c")]
    provider = material.Provider("test", ("test.example",), lambda c, u: docs)

    def handler(request):
        return httpx.Response(200, content=blobs[request.url.path.strip("/")])

    material.PROVIDERS.insert(0, provider)
    try:
        with _client(handler) as client:
            written = material.fetch("https://test.example/1", tmp_path,
                                     stem="vej-1", client=client)
            kept = material.fetch("https://test.example/1", tmp_path / "s",
                                  types=["salgsop"], stem="vej-1", client=client)
    finally:
        material.PROVIDERS.remove(provider)
    assert [p.name for p in written] == [
        "vej-1-energimaerke.pdf", "vej-1-salgsopstilling.pdf", "vej-1-bilag.pdf"]
    # --type matches the kind read from the PDF, not the wrong label.
    assert [p.name for p in kept] == ["vej-1-salgsopstilling.pdf"]


# --- Estate and Nybolig: the overlay, with the browser login's cookies ------

COOKIE = ".AspNet.Cookies=abc; ARRAffinity=def"
LISTING_PAGE = (
    '<button data-js-useroverlay-opener="" '
    'data-js-useroverlay-type="downloadSalesMaterials" '
    'data-js-useroverlay-parameters="SUNhc2U6ODA4MTkz">Hent salgsmateriale</button>'
)
OVERLAY = (
    '<ul class="mu-property__list"><li><a href="https://nybolig.mindworking.eu/'
    'api/Public/Documents/733794d2-1cde-4377-825e-68f8f205b9fe" target="_blank">'
    ' Tilstandsrapport </a></li><li><a href="https://nybolig.mindworking.eu/api/'
    'Public/Documents/738df49c-5d44-47b1-a506-f22b9b4dc617" target="_blank"> '
    'Energim&#230;rke </a></li></ul>'
)
LISTING = "https://www.nybolig.dk/services/redirect/case/N260410/N2604100000344"
CANONICAL = "https://www.nybolig.dk/villa/2800/enighedsvej/n260410/n2604100000344"


def _nybolig(overlay_response, seen):
    """A Nybolig whose redirect, page and overlay answer as the real one."""
    def handler(request):
        seen.append(request)
        url = str(request.url)
        if url == LISTING:
            return httpx.Response(301, headers={"location": CANONICAL})
        if url == CANONICAL:
            return httpx.Response(200, text=LISTING_PAGE)
        if "/login/user/downloadsalesmaterials" in url:
            return overlay_response
        return httpx.Response(200, content=b"%PDF-1.4")
    return _client(handler)


def test_the_overlay_is_read_with_the_session_cookies(monkeypatch):
    monkeypatch.setenv("FDB_NYBOLIG_COOKIE", COOKIE)
    seen = []
    with _nybolig(httpx.Response(200, text=OVERLAY), seen) as client:
        docs = material.provider_for(LISTING).resolve(client, LISTING)
    assert [d.name for d in docs] == ["Tilstandsrapport", "Energimærke"]
    overlay = seen[-1]
    params = overlay.url.params
    assert params["returnUrl"] == "/villa/2800/enighedsvej/n260410/n2604100000344"
    assert params["ctxName"] == "DownloadSalesMaterials"
    assert params["ctxParameters"] == "SUNhc2U6ODA4MTkz"
    assert overlay.headers["cookie"] == COOKIE
    # The listing page is fetched without the session.
    assert all("cookie" not in r.headers for r in seen[:-1])


def test_the_session_cookies_never_reach_the_document_host(tmp_path, monkeypatch):
    monkeypatch.setenv("FDB_NYBOLIG_COOKIE", COOKIE)
    seen = []
    with _nybolig(httpx.Response(200, text=OVERLAY), seen) as client:
        written = material.fetch(LISTING, tmp_path, client=client)
    assert len(written) == 2
    downloads = [r for r in seen if "mindworking.eu" in str(r.url)]
    assert len(downloads) == 2
    assert all("abc" not in r.headers.get("cookie", "") for r in downloads)


def test_without_cookies_nothing_is_asked_of_the_agent(monkeypatch):
    monkeypatch.delenv("FDB_NYBOLIG_COOKIE", raising=False)
    seen = []
    with _nybolig(httpx.Response(200, text=OVERLAY), seen) as client:
        with pytest.raises(material.GatedError, match="FDB_NYBOLIG_COOKIE"):
            material.provider_for(LISTING).resolve(client, LISTING)
    assert seen == []


def test_an_expired_session_says_to_log_in_again(monkeypatch):
    monkeypatch.setenv("FDB_NYBOLIG_COOKIE", COOKIE)
    expired = httpx.Response(302, headers={"location": "/login?reason=unauthorized"})
    with _nybolig(expired, []) as client:
        with pytest.raises(material.GatedError, match="run out"):
            material.provider_for(LISTING).resolve(client, LISTING)


def test_a_rate_limit_stops_at_once_without_retrying(monkeypatch):
    monkeypatch.setenv("FDB_NYBOLIG_COOKIE", COOKIE)
    seen = []
    limited = httpx.Response(429, headers={"retry-after": "600"})
    with _nybolig(limited, seen) as client:
        with pytest.raises(material.MaterialError, match="rate-limiting.*600"):
            material.provider_for(LISTING).resolve(client, LISTING)
    assert sum("downloadsalesmaterials" in str(r.url) for r in seen) == 1


def test_estate_uses_the_same_overlay_with_its_own_cookies(monkeypatch):
    monkeypatch.setenv("FDB_ESTATE_COOKIE", "estate=1")
    monkeypatch.setenv("FDB_NYBOLIG_COOKIE", COOKIE)
    seen = []

    def handler(request):
        seen.append(request)
        if "downloadsalesmaterials" in str(request.url):
            return httpx.Response(200, text=OVERLAY)
        return httpx.Response(200, text=LISTING_PAGE)

    url = "https://www.estate.dk/ejerlejlighed/2300/vej/n260124/n2601240000532"
    with _client(handler) as client:
        docs = material.provider_for(url).resolve(client, url)
    assert len(docs) == 2
    assert seen[-1].url.host == "www.estate.dk"
    assert seen[-1].headers["cookie"] == "estate=1"


def test_cookies_are_taken_as_a_header_or_as_devtools_rows():
    assert material.parse_cookies("Cookie: a=1; b=2") == "a=1; b=2"
    rows = (".AspNet.Cookies\tabc\twww.nybolig.dk\t/\tSession\n"
            ".ASPXAUTH\t\twww.nybolig.dk\t/\t2026-12-19\n"  # cleared: no value
            "ARRAffinity\tdef\t.www.nybolig.dk\t/\tSession\n")
    assert material.parse_cookies(rows) == ".AspNet.Cookies=abc; ARRAffinity=def"


def test_the_cookies_may_live_in_a_file(tmp_path, monkeypatch):
    path = tmp_path / "nybolig.cookies"
    path.write_text("a=1; b=2\n")
    monkeypatch.setenv("FDB_NYBOLIG_COOKIE", str(path))
    assert material.session_cookie("FDB_NYBOLIG_COOKIE") == "a=1; b=2"


# --- telling copies of one document apart ---------------------------------------

def _label(address, valid_from):
    return _pdf("ENERGIMÆRKNINGSRAPPORT\n" + address + "\n2860 Søborg\n"
                f"Gyldig fra {valid_from} til den 1. januar 2040")


def test_describe_reads_the_address_and_the_start_of_validity():
    facts = material.describe(_label("Klintemarken 10A", "27. juli 2020"))
    assert facts == {"address": "Klintemarken 10A", "date": "2020-07-27"}


def test_describe_of_a_broken_pdf_is_empty():
    assert material.describe(b"not a pdf") == {"address": None, "date": None}


def test_only_the_newest_of_dated_copies_is_kept():
    pdfs = [_label("Klintemarken 10B", "14. april 2023"),
            _label("Klintemarken 10A", "27. juli 2020"),
            _label("Klintemarken 10B", "19. oktober 2026")]
    docs = [{"kind": "salgsopstilling", "name": "S", "url": "s"}] + [
        {"kind": "energimaerke", "name": "Energimærke", "url": str(i)} for i in range(3)]
    facts = [{"address": None, "date": None}] + [material.describe(p) for p in pdfs]
    got = material._distinguish(docs, facts)
    assert [d["url"] for d in got] == ["s", "2"]
    assert all("detail" not in d for d in got)


def test_copies_not_all_dated_all_stay_newest_first():
    docs = [{"kind": "energimaerke", "name": "E", "url": str(i)} for i in range(3)]
    facts = [{"address": "Vej 1B", "date": "2023-04-14"},
             {"address": "Vej 1A", "date": None},
             {"address": "Vej 1B", "date": "2026-10-19"}]
    got = material._distinguish(docs, facts)
    assert [(d["url"], d["detail"]) for d in got] == [
        ("2", "Vej 1B, 2026-10-19"), ("0", "Vej 1B, 2023-04-14"), ("1", "Vej 1A")]


def test_copies_with_nothing_to_tell_them_apart_are_numbered():
    docs = [{"kind": "energimaerke", "name": "E", "url": str(i)} for i in range(2)]
    none = {"address": None, "date": None}
    got = material._distinguish(docs, [none, none])
    assert [d["detail"] for d in got] == ["nr. 1", "nr. 2"]


def test_a_spaced_visuel_elinstallations_rapport_is_named():
    pdf = _pdf("Dit produkt er klar\nVisuel Elinstallations Rapport for\nPlatanhaven 80,")
    assert material.classify(pdf) == "visuel-elinstallationsrapport"


def test_a_plain_elinstallations_rapport_is_still_the_report():
    assert material.classify(_pdf("EL-INSTALLATIONS RAPPORT\nVej 1")) == "elinstallationsrapport"


def test_the_agents_brochure_is_a_praesentation():
    pdf = _pdf("Charmerende enderækkehus\nEDC Allerød | Vi glæder os til at præsentere dig for:\n"
               "SJÆLSØPARKEN 46")
    assert material.classify(pdf) == "praesentation"


def test_edcs_other_brochure_layout_is_a_praesentation():
    pdf = _pdf("Skyttehusene 87, 2620 Albertslund - Sagsnr.: 25604363\nVelholdt\n"
               "rækkehus med\nskøn\nbeliggenhed\nSe boligen på edc.dk")
    assert material.classify(pdf) == "praesentation"


def test_edcs_third_brochure_layout_is_a_praesentation():
    pdf = _pdf("Havlykkevej 18A, 2730 Herlev - Sagsnr.: 27403047\nBolig med flere muligheder\n"
               "Mail: 274@edc.dk")
    assert material.classify(pdf) == "praesentation"


def test_a_salgsopstilling_that_opens_like_a_brochure_is_a_salgsopstilling():
    pdf = _pdf("Havlykkevej 18A, 2730 Herlev - Sagsnr.: 27403047\nSalgsopstilling",
               "Formularens standardtekst er udarbejdet af Dansk Ejendomsmæglerforening")
    assert material.classify(pdf) == "salgsopstilling"
