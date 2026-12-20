"""Command line entry point: `uv run fdb <command>`."""

from __future__ import annotations

import argparse
import datetime as dt
import sys
from pathlib import Path

from . import build, commute, distances, favorites, flood, geo, ingest, material, noise
from .config import DATA_DIR, MUNICIPALITIES
from .db import connect


def cmd_ingest(args) -> int:
    conn = connect()
    if args.seed_from:
        carried = ingest.seed_history(conn, args.seed_from)
        print(f"carried {carried} first-seen dates over from the last deploy")
    print(f"Scraping {len(args.municipalities or MUNICIPALITIES)} municipalities...")
    totals = ingest.run(conn, args.municipalities)
    print(f"{totals['new']} new, {totals['updated']} updated, {totals['skipped']} skipped")
    if not args.skip_distances:
        print("Recomputing transit distances...")
        print(f"{distances.update_all(conn)} listings updated")
    conn.close()
    return 0


def cmd_geo(args) -> int:
    conn = connect()
    if args.refresh:
        for f in (DATA_DIR / "overpass-cache").glob("*.json"):
            f.unlink()
    print("Fetching map layers from OpenStreetMap (this takes a few minutes)...")
    geo.run(conn, skip_motorways=args.skip_motorways)
    conn.close()
    return 0


def cmd_noise(args) -> int:
    if args.refresh:
        for f in noise.CACHE_DIR.glob("*.png"):
            f.unlink()
    print("Fetching the noise mapping from MiljoeGIS (this takes a minute)...")
    counts = noise.run()
    labels = ["below 55", "55-60", "60-65", "65-70", "70-75", "over 75"]
    for label, cells in zip(labels, counts["bands"]):
        print(f"    {label:>8} dB  {cells * 100 / counts['cells']:5.1f}% of the map")
    print(f"  {counts['filled']:,} building-shaped gaps filled from around them")
    print(f"  overlay {counts['overlay']} -> {noise.OVERLAY_PATH}")
    return 0


def cmd_flood(args) -> int:
    layer = flood.FLOODS[args.layer]
    if args.refresh:
        for _, name in layer.scenarios:
            for f in (flood.CACHE_DIR / name).rglob("*.png"):
                f.unlink()
    print(f"Fetching {layer.title.lower()} from Dataforsyningen "
          f"(the first run takes a while; later ones read the cache)...")
    try:
        counts = flood.run(layer)
    except RuntimeError as err:
        print(f"fdb flood: {err}", file=sys.stderr)
        return 1
    for amount, cells in counts["wet"]:
        print(f"    {amount:>4g} {layer.unit}  {cells * 100 / counts['cells']:5.1f}% of the map wet")
    print(f"  overlay {counts['overlay']} -> {layer.overlay_path}")
    return 0


def cmd_commute(args) -> int:
    print("Scanning the morning timetable for every workplace "
          "(reads the 56 MB GTFS feed; about a minute)...")
    try:
        counts = commute.run(args.date, refresh=args.refresh)
    except ValueError as err:
        print(f"fdb commute: {err}", file=sys.stderr)
        return 1
    print(f"  {counts['connections']:,} connections on {counts['date']}, "
          f"quickest arriving in the {commute.ARRIVE_WINDOW_MIN} min "
          f"up to {commute.ARRIVE_BY}")
    for w, reached in zip(commute.WORKPLACES, counts["reached"]):
        print(f"    {w['name']:<24} reachable from {reached:,} stops")
    print(f"  {counts['stops']:,} stops, {counts['shapes']:,} route shapes -> {commute.COMMUTE_PATH}")
    print("Run `fdb distances` to put the times on the listings.")
    return 0


def cmd_distances(args) -> int:
    conn = connect()
    print(f"{distances.update_all(conn)} listings updated")
    conn.close()
    return 0


def cmd_buildings(args) -> int:
    """Fill in garage and carport from the scrapes already stored."""
    conn = connect()
    print(f"{ingest.backfill_buildings(conn)} listings updated")
    conn.close()
    return 0


def _home_for_material(conn, target: str):
    """Find the home `target` names in the database, for its agent link.

    `target` is a case id or a scrap of address. Returns the matching row, or
    prints why it could not and returns None: nothing matched, or an address
    that matched several homes without an exact case id to settle it.
    """
    matches = conn.execute(
        "SELECT case_id, address, city, realtor_chain, case_url FROM listings "
        "WHERE case_id = ? OR address LIKE ? ORDER BY address, city LIMIT 11",
        (target, f"%{target}%"),
    ).fetchall()
    exact = [r for r in matches if r["case_id"] == target]
    if exact:
        return exact[0]
    if not matches:
        print(f"fdb material: no home matching {target!r}", file=sys.stderr)
        return None
    if len(matches) == 1:
        return matches[0]
    print(f"fdb material: {target!r} matches several homes - narrow it down:",
          file=sys.stderr)
    for r in matches[:10]:
        print(f"    {r['address']}, {r['city']}  ({r['case_id']})", file=sys.stderr)
    return None


def cmd_material(args) -> int:
    target = args.target
    stem = None
    # A listing URL or a bare EDC case number is handled directly. Anything
    # else is taken as a home in the database - a case id or part of an
    # address - and resolved to the agent link the scraper stored for it.
    if material.provider_for(target) is None:
        conn = connect()
        home = _home_for_material(conn, target)
        conn.close()
        if home is None:
            return 1
        print(f"{home['address']}, {home['city']} - {home['realtor_chain']}")
        target = home["case_url"] or ""
        # A readable filename prefix, so documents from several homes can share
        # one directory without colliding or being unidentifiable.
        stem = material.slug(f"{home['address']} {home['city']}")

    import importlib.util

    if importlib.util.find_spec("pypdf") is None:
        print("fdb material: pypdf is not installed, so documents are named by "
              "the agent's labels rather than read - `uv sync --extra material` "
              "fixes that", file=sys.stderr)
    try:
        written = material.fetch(target, args.out, args.type, stem=stem)
    except material.GatedError as err:
        print(f"fdb material: {err}", file=sys.stderr)
        return 2
    except material.MaterialError as err:
        print(f"fdb material: {err}", file=sys.stderr)
        return 1

    if not written:
        print("no documents on this listing", file=sys.stderr)
        return 1
    for path in written:
        print(f"  {path}")
    print(f"{len(written)} document(s) -> {args.out}")
    return 0


def cmd_favorites_material(args) -> int:
    import os

    token = os.environ.get("FAVORITES_TOKEN", "").strip()
    if not token:
        print("fdb favorites-material: set FAVORITES_TOKEN to the classic GitHub "
              "token (gist scope) the site's favorites use", file=sys.stderr)
        return 2
    try:
        favorites.update(token, dry_run=args.dry_run)
    except favorites.FavoritesError as err:
        print(f"fdb favorites-material: {err}", file=sys.stderr)
        return 1
    return 0


def cmd_serve(args) -> int:
    """Hand over the built site. A preview harness, not an application server.

    Nothing runs at request time here or on Pages - the difference between
    this and production is which process is reading the files off disk.
    """
    import functools
    import http.server

    if not (args.directory / "index.html").exists():
        print(f"nothing built at {args.directory} - run: uv run fdb build",
              file=sys.stderr)
        return 1

    class NoCache(http.server.SimpleHTTPRequestHandler):
        # Without this the browser decides for itself how long a file stays
        # fresh, and after a rebuild goes on showing the old journeys, data
        # and script - the preview disagreeing with the files it serves.
        def end_headers(self):
            self.send_header("Cache-Control", "no-store")
            super().end_headers()

    handler = functools.partial(NoCache, directory=str(args.directory))
    server = http.server.ThreadingHTTPServer((args.host, args.port), handler)
    print(f"http://{args.host}:{args.port}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print()
    return 0


def cmd_status(args) -> int:
    conn = connect()
    total = conn.execute("SELECT COUNT(*) FROM listings").fetchone()[0]
    stations = sum(len(v) for v in distances.load_stations().values())
    updated = conn.execute("SELECT MAX(last_seen_at) FROM listings").fetchone()[0]
    print(f"listings: {total}\nstations: {stations}\nlast scrape: {updated}")
    conn.close()
    return 0


def cmd_build(args) -> int:
    conn = connect()
    try:
        counts = build.run(conn, args.out, args.guard_against)
    except build.ScrapeTooSmall as err:
        print(f"refusing to build: {err}", file=sys.stderr)
        return 1
    finally:
        conn.close()
    print(f"{counts['listings']} homes ({counts['searchable']} with text), "
          f"{counts['stations']} stations, "
          f"{len(counts['layers'])} layers -> {args.out}")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="fdb", description="FindDatBolig")
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("ingest", help="scrape listings from Boligsiden")
    p.add_argument("municipalities", nargs="*", help="slugs; defaults to all configured")
    p.add_argument("--skip-distances", action="store_true")
    p.add_argument(
        "--seed-from",
        type=Path,
        default=None,
        help="the previous deployment's listings.json, so first_seen_at "
             "survives a rebuild that starts from an empty database",
    )
    p.set_defaults(func=cmd_ingest)

    p = sub.add_parser("geo", help="rebuild map layers from OpenStreetMap")
    p.add_argument(
        "--refresh",
        action="store_true",
        help="discard the cached Overpass responses and download again",
    )
    p.add_argument(
        "--skip-motorways",
        action="store_true",
        help="build only the transit layers, skipping the roads, which are the "
             "only layers needing Overpass access",
    )
    p.set_defaults(func=cmd_geo)

    p = sub.add_parser(
        "noise", help="rebuild the noise grid and overlay from MiljoeGIS"
    )
    p.add_argument(
        "--refresh",
        action="store_true",
        help="discard the cached renders and download them again",
    )
    p.set_defaults(func=cmd_noise)

    p = sub.add_parser(
        "flood",
        help="rebuild the extreme rain or sea rise grid and overlay "
             "from Dataforsyningen",
    )
    p.add_argument("layer", choices=sorted(flood.FLOODS))
    p.add_argument(
        "--refresh",
        action="store_true",
        help="discard the cached tiles and download them again",
    )
    p.set_defaults(func=cmd_flood)

    p = sub.add_parser(
        "commute",
        help="rebuild the public transport times to the workplaces "
             "from the GTFS feed",
    )
    p.add_argument(
        "--date",
        type=dt.date.fromisoformat,
        default=None,
        help="the weekday to read the timetable for, YYYY-MM-DD; defaults to "
             "the next Tuesday the feed covers",
    )
    p.add_argument(
        "--refresh",
        action="store_true",
        help="download the GTFS feed again rather than using the cached one",
    )
    p.set_defaults(func=cmd_commute)

    p = sub.add_parser("distances", help="recompute transit proximity only")
    p.set_defaults(func=cmd_distances)

    p = sub.add_parser(
        "buildings",
        help="re-read the stored scrape for garage and carport",
    )
    p.set_defaults(func=cmd_buildings)

    p = sub.add_parser("build", help="write the static site to site/")
    p.add_argument("--out", type=Path, default=Path("site"))
    p.add_argument(
        "--guard-against",
        type=Path,
        default=None,
        help="the previous deployment's listings.json; a scrape under half "
             "its size refuses to build, leaving that deployment serving",
    )
    p.set_defaults(func=cmd_build)

    p = sub.add_parser(
        "material",
        help="download a home's sales material (salgsopstilling etc.) as PDFs",
        description="Fetch sales material from EDC, danbolig, LokalBolig and "
                    "RealMæglerne directly, and from Estate and Nybolig with "
                    "the cookies of your browser login (FDB_ESTATE_COOKIE, "
                    "FDB_NYBOLIG_COOKIE). home emails its material after a "
                    "form and is reported as such. Each PDF is named after "
                    "what its contents show it to be.",
    )
    p.add_argument(
        "target",
        help="a listing URL (edc.dk, danbolig.dk, realmaeglerne.dk, ...), an "
             "EDC case number, or - for a home in the database - its case id "
             "or part of its address",
    )
    p.add_argument(
        "--out",
        type=Path,
        default=Path("material"),
        help="directory to write the PDFs into (default: material/)",
    )
    p.add_argument(
        "--type",
        action="append",
        metavar="NAME",
        help="only documents whose kind or label contains NAME "
             "(case-insensitive); repeatable. Kinds: salgsopstilling, "
             "tilstandsrapport, visuel-tilstandsrapport, "
             "elinstallationsrapport, visuel-elinstallationsrapport, "
             "energimaerke, praesentation",
    )
    p.set_defaults(func=cmd_material)

    p = sub.add_parser(
        "favorites-material",
        help="find the sales material of the homes starred on the site",
        description="Read the favorites Gist and, for each starred home that "
                    "has no links yet, find its sales material and save the "
                    "links in the same Gist for the site to show. Homes that "
                    "already have links are not looked at. Needs "
                    "FAVORITES_TOKEN: the classic token with the gist scope.",
    )
    p.add_argument("--dry-run", action="store_true",
                   help="look the homes up but write nothing to the Gist")
    p.set_defaults(func=cmd_favorites_material)

    p = sub.add_parser("serve", help="preview the built site")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=8000)
    p.add_argument("--directory", type=Path, default=Path("site"))
    p.set_defaults(func=cmd_serve)

    p = sub.add_parser("status", help="what is currently in the database")
    p.set_defaults(func=cmd_status)

    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
