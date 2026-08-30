# FindDatBolig

A local, private map of houses for sale around Copenhagen, with the transit
network drawn on top of it. Nothing is hosted, nothing is shared: a scraper
fills a SQLite file on your machine and a small web app reads from it.

## Running it

```bash
uv sync

uv run fdb geo        # build the map layers (a few minutes, run once)
uv run fdb ingest     # scrape listings from Boligsiden (a few minutes)
uv run fdb serve      # then open http://127.0.0.1:8000
```

`fdb geo` only needs re-running when the network itself changes. `fdb ingest`
is the one to re-run for fresh listings; it upserts, so it is safe to run as
often as you like.

If the motorway layer fails, Overpass is rate-limiting you — everything else
will have built anyway, and re-running later picks up just the missing piece.
`fdb geo --skip-motorways` avoids Overpass entirely.

`uv run fdb status` says what is currently in the database.

## What you can filter on

Price, price per m², living area, lot size, rooms, year built, energy label,
monthly expense, days on market, price drops, property type, municipality,
balcony / lift / terrace, and free text over address and headline.

On top of that, every listing carries a precomputed straight-line distance to
the nearest S-train, Metro, Letbane and regional/IC station, and to the nearest
motorway. Those drive the distance sliders, so "villas within 800 m of an
S-train" is a single query.

The four public-transport sliders are alternatives, combined with **or**: a home
300 m from a Metro is well connected whether or not it is also near an S-train,
and requiring all of them at once would only ever match interchanges.

The motorway slider runs the other way round to the rest: it sets a *minimum*
distance, because a motorway is something to be far from. The measurement is
to the road itself, not to a junction, so it tracks noise rather than access.

## Working through the results

Every filter you have set appears as a chip over the map, and clicking one
removes it. When nothing matches, the app asks the server what the result
would be without each filter in turn and offers you the one that helps most,
rather than leaving you to guess which of a dozen controls is to blame.

Star homes to build a shortlist; it lives in the browser and survives a
reload. `★` in the toolbar shows only starred homes, ignoring the filters.

Keyboard: `j` and `k` walk through the results in their current sort order,
`s` stars the open home, `/` jumps to the search box, `Escape` closes the
panel.

## The map

Five systems — S-train, Metro, Regional/IC, Letbane and motorways — each have
one icon toggle. The individual lines keep their own colours once drawn, but
they arrive and leave together: you either want the S-tog network on the map or
you do not.

Bus routes work differently. Drawing all 300-odd of them at once is unreadable,
so instead you click a spot on the map (or press "Show bus routes near this
home" in a listing) and get just the routes passing within 500 m, listed
nearest-first.

## Where the data comes from

- **Listings**: `api.boligsiden.dk`, which aggregates Nybolig, EDC, home,
  Danbolig and most other agents. Undocumented but open, no key needed. The
  scraper is deliberately gentle — one municipality at a time with a pause
  between pages.
- **Transit**: Rejseplanen's GTFS feed (CC BY 4.0) — S-tog, Metro, Letbane,
  the DSB regional and intercity services, and Movia's buses. The same data
  behind Google Maps in Denmark. One 51 MB zip, no key, no rate limit, and
  authoritative about which stations exist. The feed carries no line colours,
  so those are hard-coded from the official DSB, Metro and Letbane palettes.
- **Motorways**: OpenStreetMap via Overpass (ODbL). This is the one fragile
  call — Overpass throttles by IP — so responses are cached to disk and a
  failure here leaves the transit layers intact.

## Layout

| Path | What it does |
|------|--------------|
| `src/finddatbolig/ingest.py` | Boligsiden scraper and the case → row mapping |
| `src/finddatbolig/gtfs.py` | Transit layers and stations, from the GTFS feed |
| `src/finddatbolig/geo.py` | The motorway layer, from OpenStreetMap |
| `src/finddatbolig/distances.py` | Transit proximity, precomputed at ingest time |
| `src/finddatbolig/buses.py` | The "which buses pass near here" lookup |
| `src/finddatbolig/web.py` | Filter API and static file serving |
| `src/finddatbolig/static/` | The front end |
| `data/` | SQLite file and GeoJSON layers, git-ignored |

## Tests

```bash
uv run pytest
```

The scraper tests run against a recorded API response in `tests/fixtures/`, so
they neither hit the network nor break when the market moves.

The browser code is tested too, without a browser: `tests/frontend/` evaluates
`app.js` under Node with a stub DOM, which catches a module that will not load
at all, and then exercises the pure helpers at their edges. Those run as part
of `pytest` and are skipped if node is missing.

## A note on use

This is a personal, non-commercial tool. It reads public listing pages at a
polite rate and links back to each agent rather than republishing anything.
