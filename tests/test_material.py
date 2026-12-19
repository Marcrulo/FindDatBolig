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
    assert len(docs) == 1 and docs[0].name == "salgsopstilling"


@pytest.mark.parametrize("chain", ["home", "Estate", "Nybolig"])
def test_a_gated_agent_says_so_rather_than_failing(chain, tmp_path):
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
