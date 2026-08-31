# Static hosting on GitHub Pages, with a weekly data refresh

*2026-08-31*

## The problem

FindDatBolig is a local FastAPI app reading a 281 MB SQLite file. It should
instead be a static site on GitHub Pages, rebuilt weekly by a GitHub Action,
without the housing data ever entering a git commit.

## What the data actually weighs

The 281 MB is misleading. `listings.raw` — the full Boligsiden JSON blob kept
per case — is 270 MB of it, and nothing outside `ingest.py` reads it.
`description` is another 7 MB, and the detail panel never renders it either.

What the front end needs, for the 7,196 listings inside `VIEW_BBOX`:

| Payload | Raw | Gzipped |
|---|---|---|
| listings, all 37 served columns | 7.5 MB | 1.0 MB |
| geo layers, clipped | 1.3 MB | 0.18 MB |
| stations, meta | negligible | negligible |

Around 1.2 MB gzipped for the whole site. Encoding listings as arrays of
values rather than objects saves 3.7 MB raw but only 0.08 MB gzipped, so it is
not worth the loss of readability.

The large-data problem is therefore not a hosting problem. It is a problem of
never having measured which columns the app uses.

## Architecture

The Python becomes purely a data pipeline. The JavaScript becomes purely the
app. Nothing of ours runs at request time, hosted or locally.

### Build output

`fdb build` writes `site/`, the complete deployable:

```
site/
  index.html  app.css  app.js     copied from src/finddatbolig/static/
  data/listings.json              every in-view listing, all served columns
  data/meta.json                  filter vocabulary, bounds, updated_at
  data/stations.json              rail station markers
  data/geo/*.geojson              8 layers, clipped to VIEW_BBOX
```

`site/` is gitignored and regenerated, like `data/`.

Clipping moves from request time to build time. `_clipped_layer` and its
`lru_cache` — which existed only because clipping 1,900 motorway segments per
request was too slow — are deleted.

### Committed transit assets

`fdb geo` needs a 51 MB GTFS download and an Overpass query that throttles by
IP. It must not run in CI. Its output is committed instead:

```
assets/geo/*.geojson    1.6 MB, unclipped
assets/stations.json    193 stations
```

`GEO_DIR` moves to `assets/geo`. `fdb geo` is run by hand when the transport
network changes, which is close to never.

The `stations` table is dropped from the schema. `distances.py` reads
`assets/stations.json` directly, and `fdb build` copies that same file into
`site/data/`. The table existed only to serve `/api/stations`, an endpoint
that is going away.

### The workflow

`.github/workflows/deploy.yml` — cron Mondays 04:00 UTC, plus
`workflow_dispatch` and push to `master`. Every run scrapes: one code path,
with no branch asking whether the data is stale.

```
checkout
setup-uv, uv sync
curl the live site's data/listings.json into prev.json   (tolerating 404)
fdb ingest --seed-from prev.json
fdb build
actions/upload-pages-artifact, actions/deploy-pages
```

Needs `permissions: {pages: write, id-token: write}` and a concurrency group so
a manual run cannot race the cron.

`actions/deploy-pages` uploads the build as a Pages artifact. There is no
`gh-pages` branch and no commit, so git history stays flat however long this
runs. The `gh-pages` alternative would have committed roughly 1 MB a week
forever.

### Continuity of `first_seen_at`

`first_seen_at` is the only state that must survive between runs, and the
previous deployment already carries it. The workflow fetches the live
`listings.json` and `fdb ingest --seed-from` inserts `case_id, first_seen_at`
stub rows into the fresh database before scraping.

`upsert`'s `ON CONFLICT DO UPDATE` already excludes `first_seen_at` from its
update list, so once the stub rows exist the dates are preserved with no
further change. A missing or 404 seed means every listing is first seen today,
which is correct for a first run.

No Actions cache (evicted after 7 days, which a weekly cron sits exactly on)
and no committed database.

### Not shipping an empty map

`fdb build --guard-against prev.json` compares the number of in-view listings
it is about to write against the number in the previous deployment. Below half,
it exits non-zero and writes nothing, so `deploy-pages` never runs and Pages
keeps serving the previous build. Without the flag, or when `prev.json` is
absent, there is no guard — so a first run cannot trip it.

`build` owns the guard rather than `ingest` because it is the step that knows
the in-view count, and because a scrape that half-failed is still worth having
in the local database.

### Filtering in the browser

`app.js` gains the JavaScript twin of `web.py`'s `_filters`, preserving its
three non-obvious rules:

- The public-transport ceilings are alternatives, OR-ed together — a home 300 m
  from a Metro is well connected whether or not it is also near an S-train.
  `transit_max` sets the same ceiling on every system; the per-system
  parameters still override it, so old links keep their meaning.
- `motorway_min` is a floor, not a ceiling. It is the only distance filter
  that runs that way, because a motorway is a thing to be far from.
- Energy is filtered by step. Asking for `A` must match A1, A2010, A2015 and
  A2020, which the SQL did with a `LIKE 'A%'`.

`query(params) -> {total, listings}` returns the shape the endpoint returned,
so `load()` changes only in where it gets its data.

Two things improve rather than merely port:

- `explainEmptyResult()` stops firing a dozen parallel HTTP requests to ask
  what the result would be without each filter, and runs the predicate a dozen
  times over an array instead.
- `buses.near` becomes a JavaScript function over a lazily fetched
  `bus.geojson`. The first bus click costs 112 KB gzipped; every one after it
  is free. It needs a port of `point_segment_distance_m` and the bounding-box
  reject that precedes it.

Every `/api/...` URL becomes a relative `data/...` one. This is required
regardless: Pages serves the site at `/FindDatBolig/`, not at `/`.

### Deletions

- `web.py` entirely. With the API routes gone, what is left is static file
  serving, which moves into `cli.py`'s `cmd_serve` as a stdlib `http.server`
  rooted at `site/`. It keeps `--host` and `--port`; `--reload` goes, having
  nothing left to reload.
- `fastapi` and `uvicorn` leave `pyproject.toml`.
- `buses.py`, ported to JavaScript.
- The `stations` table.
- `tests/test_web.py`.

`clip.py` stays — it now runs at build time. `distances.py` stays; only its
station source changes.

### Testing

`tests/frontend/` already evaluates `app.js` under Node with a stub DOM and
runs as part of `pytest`. The ported filter gets a `filter.test.mjs` there,
carrying over the cases from `tests/test_web.py` that describe behaviour rather
than HTTP: the transit OR, the motorway floor, the energy-step folding, the
municipality and type sets, and sort with nulls last.

`fdb build` gets a test that runs it against a small fixture database and
asserts the output tree, so a build that silently omits a layer fails.

## Risks

**Boligsiden may treat GitHub's IP ranges differently from a home connection.**
The 50% guard turns that into a loud failure rather than a blank map, but the
only fixes are a self-hosted runner or a proxy, both outside "GitHub only".
Unknown until the first CI run.

**The site is public.** Pages from a private repo is allowed on the Pro plan,
but access-controlled Pages needs Enterprise. The URL is unlisted, not
protected. The README's "Nothing is hosted, nothing is shared" becomes false
and is rewritten as part of this work.

Boligsiden's image CDN was checked and serves with a `github.io` referer, so
hotlinked thumbnails are not a risk.

## The condition that would undo this

Filtering in the browser trades SQLite's indexes and query planner for a linear
scan. At 7,196 rows that is microseconds. If the scrape ever widened to all of
Denmark — a few hundred thousand listings — the payload and the scan would both
stop being free, and the server would start earning its place again. That, and
not the size of `data/boliger.db`, is the number to watch.
