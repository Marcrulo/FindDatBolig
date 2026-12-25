"""Sales material for the homes starred on the site.

The site keeps its favorites in a secret Gist (see the favorites section of
static/app.js). This reads that list and writes, into a second file of the
same Gist, the links to each favorite's sales material - which the site then
shows on the home. A separate file, so this never rewrites the list the site
is editing, and the site never rewrites what this found.

Only favorites without links are looked up: a home that has them is never
asked about again - unless classify has since learned to name a document it
could not (see `outdated`), or a login session has turned up for an agent
whose documents could only be linked to as a list (see `listable`). One that came back empty - an agent that gates its material,
a listing with none published yet, a page that failed - gets a reason instead,
for the site to show, and is tried again next time. Unstarred homes drop out
of the file.
"""

from __future__ import annotations

import json
import time
from datetime import datetime, timedelta, timezone
from typing import Callable

import httpx

from . import material

# The names the site finds them by, so they are a contract with app.js.
FAVORITES_FILE = "finddatbolig-favorites.json"
MATERIAL_FILE = "finddatbolig-material.json"

GITHUB_API = "https://api.github.com"
# The live site's listings: a favorite's own case_url is a copy from the day
# it was starred, and may be Boligsiden's redirect, which only a browser gets
# through. The listings carry the agent's own address.
LISTINGS_URL = "https://marcrulo.github.io/FindDatBolig/data/listings.json"
# Between two homes, so a run with many new favorites does not hammer an agent
# that several of them share.
PAUSE_SECONDS = 2.0
# How long a list that a working session could not read is left alone. A star
# starts a run, so without this each star would ask the agent again.
RELIST_AFTER = timedelta(hours=20)


class FavoritesError(RuntimeError):
    """The favorites Gist cannot be reached or read."""


def _github(token: str) -> httpx.Client:
    return httpx.Client(
        base_url=GITHUB_API,
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "User-Agent": "FindDatBolig",
        },
        timeout=60,
    )


def _ok(resp: httpx.Response, what: str) -> httpx.Response:
    if resp.status_code in (401, 403):
        raise FavoritesError(
            f"GitHub refused the token while {what} ({resp.status_code}); it "
            "has to be a classic token with the gist scope"
        )
    if resp.is_error:
        raise FavoritesError(f"GitHub answered {resp.status_code} while {what}")
    return resp


def find_gist(gh: httpx.Client) -> str:
    """The favorites Gist's id, found by its file name as the site does."""
    page = 1
    while True:
        gists = _ok(gh.get("/gists", params={"per_page": 100, "page": page}),
                    "listing Gists").json()
        for g in gists:
            if FAVORITES_FILE in (g.get("files") or {}):
                return g["id"]
        if len(gists) < 100:
            raise FavoritesError(
                f"no Gist holds {FAVORITES_FILE}; star a home on the site first"
            )
        page += 1


def _file_json(gh: httpx.Client, gist: dict, name: str, default):
    file = (gist.get("files") or {}).get(name)
    if not file:
        return default
    content = file.get("content") or ""
    # GitHub cuts a file over a megabyte short in the Gist itself.
    if file.get("truncated"):
        content = _ok(gh.get(file["raw_url"]), f"reading {name}").text
    try:
        return json.loads(content or "null") or default
    except json.JSONDecodeError:
        raise FavoritesError(f"{name} in the Gist is not valid JSON")


def current_links(url: str = LISTINGS_URL) -> dict[str, str]:
    """case_id -> the agent link the live site has for it now; empty if the
    site cannot be read, so the favorites' own copies are used instead."""
    try:
        resp = httpx.get(url, timeout=60, follow_redirects=True)
        resp.raise_for_status()
        rows = resp.json()
    except (httpx.HTTPError, ValueError):
        return {}
    if isinstance(rows, dict):
        rows = rows.get("listings") or []
    return {r["case_id"]: r["case_url"] for r in rows
            if isinstance(r, dict) and r.get("case_id") and r.get("case_url")}


def has_links(entry: dict | None) -> bool:
    return bool(entry and (entry.get("documents") or entry.get("overlay")))


def outdated(entry: dict | None) -> bool:
    """Links saved by an older version with a document it could not name, or
    a kind more than once - which the current one may name, or cut down to
    the newest copy: worth one more look, after which the entry carries the
    current version and is left alone."""
    if not entry or (entry.get("classifier") or 1) >= material.CLASSIFIER_VERSION:
        return False
    if entry.get("site") and not _has_session(entry["site"]):
        return False  # only a login could give a better answer
    kinds = [d.get("kind") for d in entry.get("documents") or []]
    return None in kinds or len(set(kinds)) < len(kinds)


def _has_session(name: str) -> bool:
    return any(p.name == name and p.has_session() for p in material.PROVIDERS)


def listable(entry: dict | None) -> bool:
    """Only a link to the agent's login-only list, though there now is a
    session that can read the documents out of it."""
    if not entry or entry.get("documents") or not entry.get("overlay"):
        return False
    provider = material.provider_for(entry["overlay"])
    if not provider or not provider.has_session():
        return False
    tried = entry.get("tried_at")
    return not tried or (
        datetime.now(timezone.utc) - datetime.fromisoformat(tried) >= RELIST_AFTER)


def missing(favorites: list[dict], found: dict) -> list[dict]:
    """The favorites that have no links yet, unnamed documents from an older
    classify, or a list a session can now read, newest star last."""
    def wanted(entry):
        return not has_links(entry) or outdated(entry) or listable(entry)

    return [f for f in favorites if f.get("case_id") and wanted(found.get(f["case_id"]))]


def reason(url: str | None, err: Exception | None = None) -> str:
    """Why a favorite has no links, in a few words for the site's one line."""
    if not url:
        return "No agent link"
    provider = material.provider_for(url)
    if provider is None:
        return "Agent not supported"
    if isinstance(err, material.GatedError) and provider.name == "home":
        return "Email only (home)"
    if isinstance(err, material.GatedError):
        return f"Login only ({provider.name})"
    if isinstance(err, httpx.HTTPStatusError):
        return f"Listing gone? ({provider.name} {err.response.status_code})"
    if isinstance(err, httpx.HTTPError):
        return f"{provider.name} not reachable"
    if err is not None:
        return f"Unreadable page ({provider.name})"
    return "No documents yet"


def update(
    token: str,
    *,
    dry_run: bool = False,
    pause: float = PAUSE_SECONDS,
    lookup: Callable[[str], dict] = material.links,
    links_now: Callable[[], dict[str, str]] = current_links,
    log: Callable[[str], None] = print,
) -> dict:
    """Look up the sales material of every favorite that has none, and save it.

    Returns the material file as it now stands, `{case_id: entry}`. With
    `dry_run`, nothing is written to the Gist.
    """
    with _github(token) as gh:
        gist_id = find_gist(gh)
        gist = _ok(gh.get(f"/gists/{gist_id}"), "reading the favorites Gist").json()
        favorites = _file_json(gh, gist, FAVORITES_FILE, [])
        before = _file_json(gh, gist, MATERIAL_FILE, {})

        starred = {f.get("case_id") for f in favorites}
        found = {cid: entry for cid, entry in before.items() if cid in starred}
        todo = missing(favorites, found)
        log(f"{len(favorites)} favorite(s), "
            f"{sum(has_links(e) for e in found.values())} with links, "
            f"{len(todo)} to look up")

        now = links_now() if todo else {}
        limited: set[str] = set()  # agents that answered 429: not asked again
        over: set[str] = set()     # agents whose session is of no more use
        for i, fav in enumerate(todo):
            if i and pause:
                time.sleep(pause)
            where = f"{fav.get('address') or fav['case_id']}"
            url = now.get(fav["case_id"]) or fav.get("case_url")
            provider = material.provider_for(url) if url else None
            agent = provider.name if provider else None
            had = found.get(fav["case_id"])
            if agent in limited or (agent in over and has_links(had)):
                log(f"  {where}: left for next time")
                continue
            got, err = None, None
            if url:
                try:
                    got = lookup(url, session=False) if agent in over else lookup(url)
                except (material.MaterialError, httpx.HTTPError) as e:
                    err = e
                    if isinstance(e, material.RateLimitedError):
                        limited.add(agent)
            if got and "session_error" in got:
                got = dict(got)
                log(f"  {where}: documents not listed - {got.pop('session_error')}")
                if got.pop("rate_limited", False):
                    limited.add(agent)
                if got.pop("session_over", False):
                    over.add(agent)
                    if has_links(had):
                        continue
                else:
                    got["tried_at"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
            if got and not got["documents"] and (had or {}).get("documents"):
                got = None  # never trade documents for a link to their list
            if got and (got["documents"] or got["overlay"]):
                found[fav["case_id"]] = {
                    **got,
                    "checked_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                }
                kinds = [d["kind"] or d["name"] for d in got["documents"]]
                log(f"  {where}: " + (", ".join(kinds) if kinds else "overlay link"))
                continue
            if has_links(found.get(fav["case_id"])):
                # A second look at links that came to nothing keeps the links.
                log(f"  {where}: kept its links, the new look failed - {err or 'no documents'}")
                continue
            why = reason(url, err)
            log(f"  {where}: none, will try again next time - {why}"
                + (f" ({err})" if err else ""))
            # An unchanged reason keeps its old entry, so a run that learns
            # nothing new writes nothing.
            if (before.get(fav["case_id"]) or {}).get("reason") != why:
                found[fav["case_id"]] = {
                    "documents": [], "overlay": None, "reason": why,
                    "checked_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                }

        if found == before:
            log("nothing new to save")
        elif dry_run:
            log("dry run: the Gist is left as it was")
        else:
            # Only this file goes in the PATCH, so the favorites list - which
            # the site may be saving right now - is left alone.
            _ok(gh.patch(f"/gists/{gist_id}", json={"files": {MATERIAL_FILE: {
                "content": json.dumps(found, indent=2, ensure_ascii=False, sort_keys=True),
            }}}), "saving the material links")
            log(f"saved material for {len(found)} favorite(s)")
        return found
