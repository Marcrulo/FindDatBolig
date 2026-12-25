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

Where the agent wants a login - Estate and Nybolig
--------------------------------------------------
Estate and Nybolig (one Nykredit platform) list the documents only in the
"Hent salgsmateriale" overlay, `/login/user/downloadsalesmaterials`, which
answers a logged-in session alone. The login itself sits behind a Cloudflare
Turnstile CAPTCHA, so the tool never logs in: you log in in your browser and
hand it that session's cookies (`FDB_NYBOLIG_COOKIE`, `FDB_ESTATE_COOKIE`).
It then makes one overlay request per listing, never retries, and stops at a
429 or an expired session. The links it reads are public mindworking ones.

Where the agent wants your details first - home
-----------------------------------------------
home only emails its salgsopstilling after a "Få materiale" form, and does not
put the document link in the page. It is a known provider that says so
(`GatedError`) and points at the listing, rather than failing obscurely -
fetching it would mean giving the agent the contact details you are trying to
avoid. Its document endpoint is public mindworking too, so a link copied from
home's email downloads via the direct-link path below.

Adding an agent is a `_resolve` function returning `Document`s and one line in
`PROVIDERS`.
"""

from __future__ import annotations

import html
import os
import re
from datetime import date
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


class RateLimitedError(MaterialError):
    """The agent answered 429: nothing more should be asked of it for now."""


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
    # The page does not say which blob is which; `fetch` reads each PDF to
    # name it, so nothing is assumed from the order.
    return [Document("dokument", u) for u in seen]


# --------------------------------------------------------------------------
# What a PDF is - read from its contents, not from a link's label or position.
# --------------------------------------------------------------------------


def _plain(text: str) -> str:
    """Lower-case text with hyphenated line breaks joined and whitespace
    collapsed, so `ELINSTALLATIONS-\\nRAPPORT` reads `elinstallationsrapport`."""
    text = re.sub(r"(\w)-\s+(\w)", r"\1\2", text)
    return " ".join(text.split()).lower()


# A report names itself in its title, the first words of page 1. Only there:
# a tilstandsrapport mentions the elinstallationsrapport in its body, and a
# salgsopstilling mentions every report. More specific titles come first.
# Spaced or hyphenated spellings occur too: TÜV SÜD titles its report
# "Visuel Elinstallations Rapport".
_TITLES = tuple((re.compile(pattern), kind) for pattern, kind in (
    (r"visuel tilstands ?rapport", "visuel-tilstandsrapport"),
    (r"visuel el-?installations ?rapport|visuel el-rapport", "visuel-elinstallationsrapport"),
    (r"el-?installations ?rapport", "elinstallationsrapport"),
    (r"tilstands ?rapport", "tilstandsrapport"),
    (r"energimærknings ?rapport", "energimaerke"),
))
_TITLE_SPAN = 80  # characters of page 1 that count as the title
# The agent's brochure for the home, which has no title of its own. EDC's
# comes in several layouts: page 1 opens "<address> - Sagsnr.: <number>", or
# says it is presenting the home and where to see it. Only tried once a
# PDF has proved to be no salgsopstilling, which may open the same way.
_PRAESENTATION_RES = (
    re.compile(r"^[^.]{0,80} - sagsnr\.?: ?\d+"),
    re.compile(r"se boligen på edc\.dk|vi glæder os til at præsentere dig for"),
)
# Raised whenever classify learns a new kind or spelling, or the choice of
# copies changes: a favorite saved by an older version with unnamed or
# repeated documents is then looked up once more.
CLASSIFIER_VERSION = 5
# Every agent's salgsopstilling is the standard form from Dansk Ejendomsmæglerforening
# and says so - not on page 1, so it is searched page by page.
_SALGSOPSTILLING_MARK = "formularens standardtekst"


def classify(pdf: bytes) -> str | None:
    """The kind of sales document `pdf` is, read from its text - one of
    salgsopstilling, tilstandsrapport, visuel-tilstandsrapport,
    elinstallationsrapport, visuel-elinstallationsrapport, energimaerke or
    praesentation (the agent's brochure) - or None if it is none of those,
    is not a readable PDF, or pypdf is not installed.

    Only as much is read as it takes: page 1 for a report's title, then
    further pages until the salgsopstilling's form text turns up.
    """
    try:
        from pypdf import PdfReader
    except ImportError:
        return None
    import io
    import logging

    # A damaged PDF is answered with None; pypdf's own warnings about it
    # would only clutter the command's output.
    logging.getLogger("pypdf").setLevel(logging.ERROR)

    try:
        pages = PdfReader(io.BytesIO(pdf)).pages
        if not pages:
            return None
        first = _plain(pages[0].extract_text() or "")
        title = first[:_TITLE_SPAN]
        for pattern, kind in _TITLES:
            if pattern.search(title):
                return kind
        if _SALGSOPSTILLING_MARK in first:
            return "salgsopstilling"
        for page in list(pages)[1:]:
            if _SALGSOPSTILLING_MARK in _plain(page.extract_text() or ""):
                return "salgsopstilling"
        if any(r.search(first) for r in _PRAESENTATION_RES):
            return "praesentation"
    except Exception:  # a damaged or unusual PDF is "unknown", not a crash
        return None
    return None


_MONTHS = ("januar", "februar", "marts", "april", "maj", "juni", "juli",
           "august", "september", "oktober", "november", "december")
_WORD_DATE = r"(\d{1,2})\.\s*(" + "|".join(_MONTHS) + r")\s+(\d{4})"
_NUM_DATE = r"(\d{1,2})[./-](\d{1,2})[./-](\d{4})"
# The date that makes a report the one it is: an energy label's start of
# validity, else the first date on page 1 (a report's inspection date).
_VALID_FROM_RE = re.compile(r"gyldig fra (?:den )?" + _WORD_DATE)
_DATE_RES = (re.compile(_WORD_DATE), re.compile(_NUM_DATE))
# An address on page 1 is the line above "<postcode> <town>".
_POSTCODE_LINE_RE = re.compile(r"^\d{4} [A-ZÆØÅ]")
_STREET_LINE_RE = re.compile(r"^[A-ZÆØÅ][\w .'-]* \d+[A-Za-z]?\b[\w ,.-]*$")


def _iso(m: re.Match) -> str | None:
    day, month, year = m.groups()
    month = _MONTHS.index(month) + 1 if month in _MONTHS else int(month)
    try:
        return date(int(year), month, int(day)).isoformat()
    except ValueError:
        return None


def describe(pdf: bytes) -> dict:
    """What tells one copy of a document from another, read from page 1:
    `{"address": "Klintemarken 10A" or None, "date": "2020-07-27" or None}`.
    Empty values if the PDF cannot be read."""
    facts = {"address": None, "date": None}
    try:
        from pypdf import PdfReader
        import io

        text = PdfReader(io.BytesIO(pdf)).pages[0].extract_text() or ""
    except Exception:
        return facts
    lines = [line.strip() for line in text.splitlines()]
    for above, line in zip(lines, lines[1:]):
        if _POSTCODE_LINE_RE.match(line) and _STREET_LINE_RE.match(above):
            facts["address"] = above.split(",")[0].strip()
            break
    low = " ".join(text.split()).lower()
    m = _VALID_FROM_RE.search(low)
    candidates = [m] if m else [r.search(low) for r in _DATE_RES]
    for m in candidates:
        if m and _iso(m):
            facts["date"] = _iso(m)
            break
    return facts


def _distinguish(documents: list[dict], facts: list[dict]) -> list[dict]:
    """The documents, with each kind that comes more than once cut down to
    its newest copy - an energy label is replaced, not added to, so an older
    one (or the other half of a semi-detached house's) is out of date. Only
    when every copy is dated: copies that cannot be told apart by date all
    stay, each with a `detail` that names it - the address where they differ,
    else the date - newest first."""
    out = [dict(d) for d in documents]
    by_kind: dict[str, list[int]] = {}
    for i, d in enumerate(out):
        if d["kind"]:
            by_kind.setdefault(d["kind"], []).append(i)
    order = list(range(len(out)))
    dropped: set[int] = set()
    for kind, idx in by_kind.items():
        if len(idx) < 2:
            continue
        dates = [facts[i]["date"] for i in idx]
        if all(dates) and len(set(dates)) == len(dates):
            newest = max(idx, key=lambda i: facts[i]["date"])
            dropped.update(i for i in idx if i != newest)
            continue
        addresses = {facts[i]["address"] for i in idx}
        for n, i in enumerate(idx, 1):
            parts = []
            if len(addresses) > 1 and facts[i]["address"]:
                parts.append(facts[i]["address"])
            if facts[i]["date"] and len(set(dates)) > 1:
                parts.append(facts[i]["date"])
            out[i]["detail"] = ", ".join(parts) or f"nr. {n}"
        for slot, i in zip(idx, sorted(idx, key=lambda i: facts[i]["date"] or "", reverse=True)):
            order[slot] = i
    return [out[i] for i in order if i not in dropped]


# --------------------------------------------------------------------------
# Estate and Nybolig - the overlay, with the cookies of your browser login.
# --------------------------------------------------------------------------

# The listing's "Hent salgsmateriale" button: its overlay type, and the case it
# is for as base64 `ICase:<id>`. Rentals use `downloadLejeMaterials`, which the
# same endpoint serves.
_OVERLAY_BUTTON_RE = re.compile(
    r'data-js-useroverlay-type="(download(?:Sales|Leje)Materials)"'
    r'[^>]*?data-js-useroverlay-parameters="([^"]+)"'
)
# The overlay lists each document as `<a href="<public link>">Name</a>`.
_OVERLAY_DOC_RE = re.compile(
    r'<a[^>]*href="(' + _MINDWORKING_DOC + r')"[^>]*>(.*?)</a>', re.S
)


def parse_cookies(text: str) -> str:
    """A `Cookie` header value from what you copy out of the browser.

    Either a header already (`a=1; b=2`, with or without `Cookie:`), or rows
    copied from DevTools' cookie table, tab-separated as name, value, domain...
    Rows with no value (DevTools lists cleared cookies too) are dropped.
    """
    text = text.strip()
    if text.lower().startswith("cookie:"):
        text = text[len("cookie:"):].strip()
    if "\t" not in text:
        return text
    pairs = []
    for row in text.splitlines():
        cells = row.split("\t")
        if len(cells) >= 2 and cells[0].strip() and cells[1].strip():
            pairs.append(f"{cells[0].strip()}={cells[1].strip()}")
    return "; ".join(pairs)


def session_cookie(env: str) -> str | None:
    """The logged-in session from environment variable `env`: the cookies
    themselves, or the path of a file holding them. None if unset."""
    value = os.environ.get(env, "").strip()
    if not value:
        return None
    path = Path(value).expanduser()
    if len(value) < 4096 and path.is_file():
        value = path.read_text(encoding="utf-8")
    return parse_cookies(value) or None


def _check_rate_limit(resp: httpx.Response, site: str) -> None:
    """Stop at a 429 - a retry would only restart the agent's timer."""
    if resp.status_code == 429:
        wait = resp.headers.get("retry-after")
        raise RateLimitedError(
            f"{site} is rate-limiting this session"
            + (f" (retry after {wait}s)" if wait else "")
            + "; wait before trying again, as each try restarts the timer"
        )


OVERLAY_PATH = "/login/user/downloadsalesmaterials"


def _overlay_request(client: httpx.Client, url: str, site: str) -> httpx.URL:
    """The address of a listing's "Hent salgsmateriale" overlay.

    One anonymous request: the listing page names the case (as base64
    `ICase:<id>`) on its button, and the overlay wants it with the page's own
    path. No session is needed to build the address - only to open it.
    """
    page = client.get(url, follow_redirects=True, timeout=60)
    _check_rate_limit(page, site)
    page.raise_for_status()
    button = _OVERLAY_BUTTON_RE.search(page.text)
    if not button:
        raise MaterialError(
            f"no 'Hent salgsmateriale' on the {site} page "
            "(the listing may be gone or have no material yet)"
        )
    overlay_type, parameters = button[1], button[2]
    return httpx.URL(
        f"https://{page.url.host}{OVERLAY_PATH}",
        params={
            "returnUrl": page.url.path,
            "ctxName": overlay_type[0].upper() + overlay_type[1:],
            "ctxParameters": parameters,
            "ctxUserLoggedIn": "true",
        },
    )


def _overlay_link(site: str) -> Callable[[httpx.Client, str], str]:
    """The overlay's address, for a browser that is logged in to open.

    The agents' script opens this overlay inside the listing page only from
    their own button, never from a link. Opened on its own, though, the
    overlay is a page of the document links - and the browser brings its own
    login, or is sent to log in and back. So this is what the site links to.
    """
    def link(client: httpx.Client, url: str) -> str:
        return str(_overlay_request(client, url, site))

    return link


def _logged_in(site: str, env: str) -> Callable[[httpx.Client, str], list[Document]]:
    """A resolver that reads a listing's documents out of the login-only
    overlay, as the browser session in `env` sees it.

    Two requests to the agent: the listing page (anonymous - it only names the
    case) and the overlay. The cookies go on the overlay request alone, so
    they never reach the document host. Nothing is retried: a 429 or a session
    that has run out stops it, so it cannot get the account rate-limited.
    """
    def resolve(client: httpx.Client, url: str) -> list[Document]:
        if not session_cookie(env):
            raise GatedError(
                f"{site} shows its sales material only to a logged-in user. "
                + _login_help(site, env)
            )
        return _read_overlay(client, _overlay_request(client, url, site), site, env)

    return resolve


def _login_help(site: str, env: str) -> str:
    return (
        f"Log in at {site} in your browser (tick 'Husk mig'), then put the "
        f"cookies for www.{site} in {env} - a Cookie header, the rows copied "
        "from DevTools, or a file holding either."
    )


def _read_overlay(
    client: httpx.Client, overlay_url: httpx.URL | str, site: str, env: str
) -> list[Document]:
    """The documents an overlay lists: one request, with the session in `env`."""
    overlay = client.get(
        overlay_url,
        headers={"Cookie": session_cookie(env) or ""},
        follow_redirects=False,
        timeout=60,
    )
    _check_rate_limit(overlay, site)
    if overlay.is_redirect or overlay.status_code in (401, 403):
        raise GatedError(
            f"the {site} session in {env} has run out. " + _login_help(site, env)
        )
    overlay.raise_for_status()

    docs: dict[str, str] = {}
    for link, label in _OVERLAY_DOC_RE.findall(overlay.text):
        name = html.unescape(re.sub(r"<[^>]+>", "", label)).strip()
        docs.setdefault(link, name or "dokument")
    if not docs:
        raise MaterialError(
            f"the {site} overlay lists no documents "
            "(the listing may have none yet, or the overlay changed)"
        )
    return [Document(name, link) for link, name in docs.items()]


# --------------------------------------------------------------------------
# Gated agents - a form stands between you and the document.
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
    # For an agent that lists its documents only to a logged-in user: the
    # address of that list, for the user's own browser to open (see `links`).
    overlay: Callable[[httpx.Client, str], str] | None = None
    # The environment variable holding a login session for that agent.
    session_env: str | None = None

    def has_session(self) -> bool:
        return bool(self.session_env and session_cookie(self.session_env))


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
    Provider("Estate", ("estate.dk",), _logged_in("estate.dk", "FDB_ESTATE_COOKIE"),
             overlay=_overlay_link("estate.dk"), session_env="FDB_ESTATE_COOKIE"),
    Provider("Nybolig", ("nybolig.dk",), _logged_in("nybolig.dk", "FDB_NYBOLIG_COOKIE"),
             overlay=_overlay_link("nybolig.dk"), session_env="FDB_NYBOLIG_COOKIE"),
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
    # The last long number: a canonical Nybolig/Estate URL has the postcode
    # first and the case number last (/villa/2800/.../n2604100000344).
    runs = re.findall(r"\d{4,}", target)
    return runs[-1] if runs else "sag"


class Downloaded(NamedTuple):
    """A document as it came down: the agent's entry for it, the PDF, the
    filename the server offered, and what the PDF turned out to be."""

    doc: Document
    data: bytes
    server_name: str | None
    kind: str | None

    def facts(self) -> dict:
        return describe(self.data)


def _provider(target: str) -> Provider:
    provider = provider_for(target)
    if provider is None:
        raise MaterialError(
            f"no sales-material provider for {target!r} "
            f"(known: {', '.join(p.name for p in PROVIDERS)})"
        )
    return provider


def _downloaded(client: httpx.Client, docs: list[Document]):
    """Yield each of a listing's documents that exists, read to say what
    it is: the label and the order of an agent's links are not trusted to -
    the PDF itself is."""
    for doc in docs:
        got = _download(client, doc.url)
        if got is not None:
            data, server_name = got
            yield Downloaded(doc, data, server_name, classify(data))


def _as_links(client: httpx.Client, docs: list[Document]) -> dict:
    got = list(_downloaded(client, docs))
    documents = [{"kind": d.kind, "name": d.doc.name, "url": d.doc.url} for d in got]
    return {
        "documents": _distinguish(documents, [d.facts() for d in got]),
        "overlay": None,
        "classifier": CLASSIFIER_VERSION,
    }


def links(
    target: str, client: httpx.Client | None = None, *, session: bool = True
) -> dict:
    """A home's sales material as links, for the site to show.

    `{"documents": [{"kind", "name", "url"}, ...], "overlay": url or None}`.
    The document links are the agents' own public ones, each with the kind
    its PDF turned out to be (None if unknown) and the agent's label; a kind
    that comes more than once keeps only its newest copy, or, if the copies
    cannot be dated, gets a `detail` on each (see `_distinguish`). Estate
    and Nybolig list theirs only to a logged-in user. With a session for them
    in the environment the documents are read from that list like any other
    agent's, and `site` names the agent whose login it took. Without one (or
    with `session=False`) there are no documents but `overlay`: the address of
    the list, for the user's own browser to open with its own login.

    A session that does not yield the documents also gives the `overlay`, plus
    `session_error` saying why and `session_over`: True if the session should
    not be used again now (run out, or rate-limited), and `rate_limited` if
    the agent should not be asked anything more.

    Raises `GatedError` for an agent that gates its material (home) and
    `MaterialError` for an unknown agent or a page that no longer parses.
    """
    provider = _provider(target)
    owns_client = client is None
    client = client or httpx.Client(headers={"User-Agent": USER_AGENT})
    try:
        if provider.overlay is not None:
            overlay = provider.overlay(client, target)
            fallback = {"documents": [], "overlay": overlay}
            if not (session and provider.has_session()):
                return fallback
            try:
                found = _as_links(client, _read_overlay(
                    client, overlay, provider.domains[0], provider.session_env))
            except (MaterialError, httpx.HTTPError) as err:
                return {**fallback, "session_error": str(err),
                        "session_over": isinstance(err, (GatedError, RateLimitedError)),
                        "rate_limited": isinstance(err, RateLimitedError)}
            if not found["documents"]:
                return {**fallback, "session_error": "none of the documents exist",
                        "session_over": False}
            return {**found, "site": provider.name}
        return _as_links(client, provider.resolve(client, target))
    finally:
        if owns_client:
            client.close()


def fetch(
    target: str,
    out_dir: Path,
    types: list[str] | None = None,
    stem: str | None = None,
    client: httpx.Client | None = None,
) -> list[Path]:
    """Download a home's sales material into `out_dir`, one PDF per document.

    `target` is a listing URL or an EDC case number. Each PDF is named after
    what its contents show it to be (`classify`), and only failing that after
    the agent's label for it. `types`, if given, keeps only documents whose
    kind - or, for one of no known kind, label - contains one of them
    (case-insensitive). `stem` prefixes the filenames `<stem>-<name>.pdf`; it
    defaults to the case number. Raises `GatedError` for an agent that gates
    its material, `MaterialError` for an unknown agent or a page that no
    longer parses.
    """
    provider = _provider(target)
    out_dir = Path(out_dir)
    stem = stem or _default_stem(target)
    wanted = [t.lower() for t in types or []]

    owns_client = client is None
    client = client or httpx.Client(headers={"User-Agent": USER_AGENT})
    try:
        out_dir.mkdir(parents=True, exist_ok=True)
        written: list[Path] = []
        used: set[Path] = set()
        for got in _downloaded(client, provider.resolve(client, target)):
            # The label is only consulted for a document its contents do not
            # identify.
            if wanted and not any(
                t in (got.kind or got.doc.name.lower()) for t in wanted
            ):
                continue
            # A pasted document link has no listing to name it from, so take
            # the server's own filename, which is unique to it; a resolved
            # listing names its files <stem>-<kind>.pdf so several homes can
            # share a directory.
            if provider.direct and got.server_name:
                base = slug(got.server_name.rsplit(".", 1)[0])
            else:
                base = f"{stem}-{slug(got.kind or got.doc.name)}"
            path = out_dir / f"{base}.pdf"
            n = 2
            while path in used:  # two documents that slug to the same name
                path = out_dir / f"{base}-{n}.pdf"
                n += 1
            path.write_bytes(got.data)
            used.add(path)
            written.append(path)
        return written
    finally:
        if owns_client:
            client.close()
