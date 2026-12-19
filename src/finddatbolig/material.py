"""Download a home's sales material (salgsopstilling and the rest) as PDFs.

One command, several estate agents. Each agent serves its documents its own
way, so each is a small provider that turns a listing into a list of document
URLs; a shared downloader fetches them. A provider is matched by the listing
URL's domain (and, for EDC, a bare case number).

Where it works without a form
-----------------------------
* **EDC** - one open endpoint keyed by the listing's `caseGuid`, a fixed GUID
  per document type and a global subscription key (see EDC-material.md). The
  GUID is the only per-home input, and it is in the listing page.
* **danbolig** and **LokalBolig** - both run on the mindworking platform and
  print their documents, as public `.../api/Public/Documents/<guid>` links,
  straight into the page (one shared resolver reads them).
* **RealMæglerne** - runs on the realequity platform; the salgsopstilling is a
  public `api.prod.realequity.dk/.../blobs/...` link, embedded in the page
  behind a form that only hides it client-side.

Where the agent wants your details first
-----------------------------------------
home, Estate and Nybolig only hand the salgsopstilling over after a form or a
login, and do not put the document link in the page. These are known providers
that say so (`GatedError`) and point at the listing, rather than failing
obscurely - fetching them would mean giving the agent the contact details you
are trying to avoid. They are on mindworking too, and their document endpoint
is public, so a link copied from home's email or Estate's/Nybolig's logged-in
popup downloads via the direct-link path below; only the document GUID is kept
behind the gate.

Adding an agent is a `_resolve` function returning `Document`s and one line in
`PROVIDERS`.
"""

from __future__ import annotations

import html
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, NamedTuple

import httpx

# A normal browser User-Agent is all any of these endpoints asks for.
USER_AGENT = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/120 Safari/537.36 "
    "FindDatBolig/0.1 (personal, non-commercial)"
)


class Document(NamedTuple):
    """One downloadable document: a human label and the URL it lives at."""

    name: str
    url: str


class MaterialError(RuntimeError):
    """The sales material cannot be reached - unknown agent, dead listing, or
    a page whose layout has moved on from what a provider expects."""


class GatedError(MaterialError):
    """The agent only releases its material behind a form or a login, so it
    cannot be fetched without handing over the contact details the whole point
    was to avoid."""


# --------------------------------------------------------------------------
# EDC - its own open document endpoint.
# --------------------------------------------------------------------------

EDC_SUBSCRIPTION_KEY = "aa117bfeb51e4c4193d251075f11f24c"
EDC_DOCUMENT_ENDPOINT = (
    "https://api-prod.edc.dk/prod/documentmanagerazure"
    "/api/documents/downloads/GetAsFileStream"
)
# `?sagsnr=<n>` 301-redirects to the canonical address URL and serves the same
# HTML; it is the one form we can always build from a case number alone.
EDC_SAG_URL = "https://www.edc.dk/sag/?sagsnr={}"

# documentType -> documentTypeId. A fixed GUID per type, the same on every
# listing. A listing carries only some of them; asking for one it lacks
# answers 400, which the downloader treats as "not present" and skips.
EDC_DOCUMENT_TYPES: dict[str, str] = {
    "CasePresentation": "4df613ec-2105-4930-9c09-fedd903c4d39",
    "CaseSOP": "a4b16da0-4f04-41c4-836b-6608ba70bfc0",
    "CaseConditionReport": "db75c4f5-0201-4518-9b0a-18cf827d583b",
    "CaseElectricityCheck": "23010695-ec78-4eb2-b7f1-649374cdc4fe",
    "CaseEnergyReport": "13217ac7-61fa-4ccf-8bbd-32201209d0f0",
    "AppartmentInsuranceProductInfo": "dd7e7048-8d70-4609-a87e-2689e7cbf436",
}

# The view-model embeds its case as `"id":"<guid>","caseId":<n>`. The page
# ships that JSON twice, once plain and once with every quote backslash-escaped
# inside a larger string, so each `"` may be preceded by a `\`. Anchoring on
# the `caseId` that follows tells this `id` apart from every other on the page.
_EDC_GUID_RE = re.compile(
    r'\\?"id\\?"\s*:\s*\\?"'
    r'([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}'
    r'-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})'
    r'\\?"\s*,\s*\\?"caseId\\?"'
)


def edc_sagsnr(target: str) -> str | None:
    """The EDC case number in `target`: a bare number, a `?sagsnr=` link, or a
    canonical `/alle-boliger/.../<n>/` URL. None if there is none."""
    target = target.strip()
    if target.isdigit():
        return target
    if "edc.dk" not in target:
        return None
    from urllib.parse import parse_qs, urlparse

    parsed = urlparse(target if "//" in target else "https://" + target)
    sagsnr = parse_qs(parsed.query).get("sagsnr", [None])[0]
    if sagsnr and sagsnr.isdigit():
        return sagsnr
    for segment in reversed(parsed.path.strip("/").split("/")):
        if segment.isdigit():
            return segment
    return None


def extract_case_guid(page: str) -> str | None:
    """The listing's `caseGuid`, read from the EDC page's view-model."""
    match = _EDC_GUID_RE.search(page)
    return match[1] if match else None


def document_url(case_guid: str, document_type: str) -> str:
    """The EDC download URL for one document type of one case."""
    try:
        type_id = EDC_DOCUMENT_TYPES[document_type]
    except KeyError:
        raise MaterialError(
            f"unknown EDC document type {document_type!r}; "
            f"known: {', '.join(EDC_DOCUMENT_TYPES)}"
        )
    return (
        f"{EDC_DOCUMENT_ENDPOINT}"
        f"?caseGuid={case_guid}"
        f"&documentTypeId={type_id}"
        f"&subscription-key={EDC_SUBSCRIPTION_KEY}"
    )


def resolve_case_guid(client: httpx.Client, target: str) -> str:
    """Fetch the EDC listing page once and read its `caseGuid` out."""
    sagsnr = edc_sagsnr(target)
    if not sagsnr:
        raise MaterialError(f"not an EDC case number or edc.dk link: {target!r}")
    resp = client.get(EDC_SAG_URL.format(sagsnr), follow_redirects=True, timeout=60)
    resp.raise_for_status()
    guid = extract_case_guid(resp.text)
    if not guid:
        raise MaterialError(
            f"no case GUID in the EDC page for {sagsnr} "
            "(the listing may be gone, or the page layout changed)"
        )
    return guid


def _resolve_edc(client: httpx.Client, target: str) -> list[Document]:
    guid = resolve_case_guid(client, target)
    # Every known type; the ones this listing lacks 400 and are skipped.
    return [Document(t, document_url(guid, t)) for t in EDC_DOCUMENT_TYPES]


def documents(
    client: httpx.Client, case_guid: str, types: list[str] | None = None
):
    """Yield `(document_type, pdf_bytes)` for each requested EDC type present.

    Kept as a small EDC-only helper; `fetch` is the general entry point. A
    type the listing lacks answers 400 and is skipped.
    """
    for document_type in types or list(EDC_DOCUMENT_TYPES):
        got = _download(client, document_url(case_guid, document_type))
        if got is not None:
            yield document_type, got[0]


# --------------------------------------------------------------------------
# mindworking page (danbolig, LokalBolig) - public document links printed into
# the page as a documents array.
# --------------------------------------------------------------------------

_MINDWORKING_DOC = (
    r"https?://[a-z0-9.\-]*mindworking\.eu/api/Public/Documents/"
    r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
)
# Each document is a JSON object carrying a Public/Documents url and a name -
# keyed `name`/`visibleName` (danbolig) or `title` (LokalBolig), and either may
# come before or after the url. So match the whole object (no nested braces in
# these), then pull the url and the name out of it in any order. Quotes may be
# ', " or backslash-escaped, hence the tolerant delimiter classes.
_DOC_OBJECT_RE = re.compile(r"\{[^{}]*?Public/Documents/[^{}]*?\}")
_DOC_URL_RE = re.compile(_MINDWORKING_DOC)
# The delimiter runs are `*` not `?`: escaped JSON writes `\":\"`, i.e. two
# quote/backslash characters around the colon, not one.
_DOC_NAME_RE = re.compile(
    r"""["'\\]*(?:visibleName|title|name)["'\\]*\s*[:=]\s*["'\\]*([^"'\\,}]+)"""
)


def _resolve_mindworking_page(client: httpx.Client, url: str) -> list[Document]:
    page = html.unescape(_get_text(client, url))
    docs: dict[str, str] = {}
    for obj in _DOC_OBJECT_RE.findall(page):
        link = _DOC_URL_RE.search(obj)
        if not link:
            continue
        name = _DOC_NAME_RE.search(obj)
        docs.setdefault(link[0], name[1].strip() if name else "dokument")
    # Fall back to the bare links if the objects could not be paired up.
    if not docs:
        for u in _DOC_URL_RE.findall(page):
            docs.setdefault(u, "dokument")
    if not docs:
        raise MaterialError(
            "no documents found on the page "
            "(the listing may have none, be gone, or the layout changed)"
        )
    return [Document(name, u) for u, name in docs.items()]


# --------------------------------------------------------------------------
# realequity (RealMæglerne) - public blob link embedded in the page.
# --------------------------------------------------------------------------

_REALEQUITY_BLOB = (
    r"https?://api\.prod\.realequity\.dk/api/blobs/v2/datanodes/"
    r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
)


def _resolve_realmaeglerne(client: httpx.Client, url: str) -> list[Document]:
    page = html.unescape(_get_text(client, url))
    seen: list[str] = []
    for u in re.findall(_REALEQUITY_BLOB, page):
        if u not in seen:
            seen.append(u)
    if not seen:
        raise MaterialError(
            "no document link on the RealMæglerne page "
            "(the listing may be gone, or the page layout changed)"
        )
    # The first blob is the salgsopstilling; any others are extra documents.
    return [
        Document("salgsopstilling" if i == 0 else f"dokument-{i + 1}", u)
        for i, u in enumerate(seen)
    ]


# --------------------------------------------------------------------------
# Gated agents - a form or login stands between you and the document.
# --------------------------------------------------------------------------


def _gate(note: str) -> Callable[[httpx.Client, str], list[Document]]:
    def resolve(client: httpx.Client, url: str) -> list[Document]:
        where = f" Open {url} to request it." if url else ""
        raise GatedError(note + where)

    return resolve


# --------------------------------------------------------------------------
# A direct document link - paste one (e.g. out of a home email) and fetch it.
# --------------------------------------------------------------------------

# The document endpoints themselves, as opposed to a listing page. All public:
# a mindworking Documents link, a realequity blob, or an EDC file stream opens
# with nothing but a User-Agent.
_DIRECT_SIGNATURES = (
    "mindworking.eu/api/public/documents/",
    "api.prod.realequity.dk/api/blobs/",
    "/documentmanagerazure/api/documents/downloads/",
)


def _resolve_direct(client: httpx.Client, url: str) -> list[Document]:
    # The name is unused: these endpoints send the real filename back in
    # Content-Disposition, which `fetch` uses.
    return [Document("dokument", url.strip())]


# --------------------------------------------------------------------------
# The registry and the shared downloader.
# --------------------------------------------------------------------------


@dataclass(frozen=True)
class Provider:
    name: str
    domains: tuple[str, ...]
    resolve: Callable[[httpx.Client, str], list[Document]]
    gated: bool = False
    # Whether the target is a document URL, so the server's own filename is
    # used rather than a `<stem>-<name>` built from a listing.
    direct: bool = False


DIRECT_PROVIDER = Provider("direct link", (), _resolve_direct, direct=True)

PROVIDERS: list[Provider] = [
    Provider("EDC", ("edc.dk",), _resolve_edc),
    Provider("danbolig", ("danbolig.dk",), _resolve_mindworking_page),
    Provider("RealMæglerne", ("realmaeglerne.dk",), _resolve_realmaeglerne),
    Provider("LokalBolig", ("lokalbolig.dk",), _resolve_mindworking_page),
    Provider(
        "home", ("home.dk",),
        _gate("home emails its sales material after a 'Få materiale' form; "
              "its mindworking.eu document links are public, so once an email "
              "arrives, pass a link from it to `fdb material`."),
        gated=True,
    ),
    Provider(
        "Estate", ("estate.dk",),
        _gate("Estate shows its sales material only after a Mit Estate login "
              "(behind a CAPTCHA); its mindworking.eu document links are "
              "public, so once the popup shows one, pass it to `fdb material`."),
        gated=True,
    ),
    Provider(
        "Nybolig", ("nybolig.dk",),
        _gate("Nybolig shows its sales material only after a login (behind a "
              "CAPTCHA); its mindworking.eu document links are public, so once "
              "the popup shows one, pass it to `fdb material`."),
        gated=True,
    ),
]


def provider_for(target: str) -> Provider | None:
    """The provider that handles `target`.

    `target` is a listing URL, a bare EDC case number, or a direct document
    link. Direct links are matched first: an EDC file-stream URL also contains
    "edc.dk", so it must not fall to the EDC listing provider.
    """
    low = target.strip().lower()
    if any(sig in low for sig in _DIRECT_SIGNATURES):
        return DIRECT_PROVIDER
    for provider in PROVIDERS:
        if any(domain in low for domain in provider.domains):
            return provider
    if low.isdigit():  # a bare case number is EDC's
        return PROVIDERS[0]
    return None


def _get_text(client: httpx.Client, url: str) -> str:
    resp = client.get(url, follow_redirects=True, timeout=60)
    resp.raise_for_status()
    return resp.text


def _download(client: httpx.Client, url: str) -> tuple[bytes, str | None] | None:
    """`(bytes, server_filename)`, or None if the listing does not have it.

    400 and 404 are "not present" - an EDC listing is asked for every known
    type and has only some. Any other error status is raised. The filename is
    the one the server offers in Content-Disposition, if any.
    """
    resp = client.get(url, follow_redirects=True, timeout=120)
    if resp.status_code in (400, 404):
        return None
    resp.raise_for_status()
    return resp.content, _server_filename(resp)


def _server_filename(resp: httpx.Response) -> str | None:
    """The filename from a response's Content-Disposition header, if present."""
    from urllib.parse import unquote

    cd = resp.headers.get("content-disposition", "")
    # Prefer the RFC 5987 `filename*=utf-8''...` form, then a plain filename=.
    m = re.search(r"filename\*=(?:utf-8'')?([^;]+)", cd, re.I) or re.search(
        r'filename="?([^";]+)', cd, re.I
    )
    return unquote(m[1]).strip() if m else None


# Transliterate the Danish letters so filenames stay readable rather than
# losing them to the a-z slug (Åløkkevej -> aaloekkevej, Energimærke ->
# energimaerke), matching how the agents spell them in their own URLs.
_TRANSLIT = str.maketrans({"æ": "ae", "ø": "oe", "å": "aa"})


def slug(text: str) -> str:
    text = text.lower().translate(_TRANSLIT)
    return re.sub(r"[^a-z0-9]+", "-", text).strip("-") or "dokument"


_slug = slug  # internal alias


def _default_stem(target: str) -> str:
    sagsnr = edc_sagsnr(target)
    if sagsnr:
        return sagsnr
    runs = re.findall(r"\d{4,}", target)
    return runs[0] if runs else "sag"


def fetch(
    target: str,
    out_dir: Path,
    types: list[str] | None = None,
    stem: str | None = None,
    client: httpx.Client | None = None,
) -> list[Path]:
    """Download a home's sales material into `out_dir`, one PDF per document.

    `target` is a listing URL or an EDC case number. `types`, if given, keeps
    only documents whose name contains one of them (case-insensitive). `stem`
    prefixes the filenames `<stem>-<name>.pdf`; it defaults to the case number.
    Raises `GatedError` for an agent that gates its material, `MaterialError`
    for an unknown agent or a page that no longer parses.
    """
    provider = provider_for(target)
    if provider is None:
        raise MaterialError(
            f"no sales-material provider for {target!r} "
            f"(known: {', '.join(p.name for p in PROVIDERS)})"
        )

    out_dir = Path(out_dir)
    stem = stem or _default_stem(target)

    owns_client = client is None
    client = client or httpx.Client(headers={"User-Agent": USER_AGENT})
    try:
        docs = provider.resolve(client, target)
        if types:
            wanted = [t.lower() for t in types]
            docs = [d for d in docs if any(t in d.name.lower() for t in wanted)]

        out_dir.mkdir(parents=True, exist_ok=True)
        written: list[Path] = []
        used: set[Path] = set()
        for doc in docs:
            got = _download(client, doc.url)
            if got is None:
                continue
            data, server_name = got
            # A pasted document link has no listing to name it from, so take
            # the server's own filename; a resolved listing names its files
            # <stem>-<document>.pdf so several homes can share a directory.
            if provider.direct and server_name:
                base = slug(server_name.rsplit(".", 1)[0])
            else:
                base = f"{stem}-{slug(doc.name)}"
            path = out_dir / f"{base}.pdf"
            n = 2
            while path in used:  # two documents that slug to the same name
                path = out_dir / f"{base}-{n}.pdf"
                n += 1
            path.write_bytes(data)
            used.add(path)
            written.append(path)
        return written
    finally:
        if owns_client:
            client.close()
