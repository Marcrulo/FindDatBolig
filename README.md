# FindDatBolig

A map of houses for sale around Copenhagen, with the transit network drawn on
top of it. It is a static site: a scraper fills a SQLite file, a build step
turns that into a directory of JSON, and the browser does the rest.

**[marcrulo.github.io/FindDatBolig](https://marcrulo.github.io/FindDatBolig/)** —
rebuilt every Monday by a GitHub Action.

GitHub disables a scheduled workflow in a *public* repository after 60 days
with no repository activity. This one commits nothing by design — the build is
uploaded straight to Pages — so its own runs do not reset that clock. The
repository is private, where the rule does not apply; if it is ever made
public, a push to `master` starts the 60 days again.

## Running it

```bash
uv sync

uv run fdb ingest     # scrape listings from Boligsiden (a few minutes)
uv run fdb build      # assemble site/
uv run fdb serve      # then open http://127.0.0.1:8000
```

`fdb ingest` upserts, so it is safe to run as often as you like.

The transit layers in `assets/` are committed, because rebuilding them needs a
51 MB GTFS download and an Overpass query that throttles by IP — neither of
which belongs on a weekly cron. `uv run fdb geo` rebuilds them when the network
itself changes, which is close to never. If the motorway layer fails, Overpass
is rate-limiting you; everything else will have built anyway, and
`fdb geo --skip-motorways` avoids Overpass entirely.

`uv run fdb status` says what is currently in the database.

## Two views

The button beside the title switches between Marcus's view and Dennis's. Each
one hides what its person does not look at. Marcus's has no extreme-rain or
sea-rise filters or map washes, no garage/carport, rooms or built-and-listed
filters, and no "Nearest
transit" in the house panel, since the commute answers that question for
him; the distance-to-public-transport filter stays. Dennis's has
no commute: no times in the house panel, no routes, no red pins, and no
commute-time filter. A
filter that is set but hidden stops filtering, so nothing narrows the list
out of sight, but it keeps its value and counts again on switching back.
The site opens in Dennis's view; Marcus's adds `?view=marcus` to the
address, so a bookmark or a shared link opens in the view it was made in,
and a plain link to the site stays plain. Starred homes are
one list, shared by both views.

## What you can filter on

Price, living area, rooms, year built, energy label, days on market, price
drops, property type, traffic noise, flood risk from extreme rain and from sea
rise, distance from the nearest officially listed housing area ("ghetto",
measured from the edge of the 400 m circle the map draws round each one, so a
home inside a circle is never shown), and free text over address and headline.

A listing with no picture is left out of the build altogether: Boligsiden
drops the pictures of a home it has taken down, so it is no longer for sale.
So is one the latest scrape of its municipality did not return. The cron
starts from an empty database and never sees those, but a local database
keeps every home it has ever scraped, and without this a long-lived checkout
shows thousands of sold homes.

The list is deliberately shorter than the data is. A filter earns its place by
being one somebody narrows on, not by being a column that exists: price per m²,
lot size, monthly expense and the rest are still shown on every home and still
sort the table, they just do not each get a box of their own.

On top of that, every listing carries a precomputed straight-line distance to
the nearest S-train, Metro, Letbane and regional/IC station, and to the nearest
motorway. The first four drive the distance slider, so "villas within 800 m of
an S-train" is a single query; the motorway is a figure on the listing rather
than a filter, because how loud a place is now has a better answer than how far
it is from tarmac.

Public transport is one slider, not four. A home 300 m from a Metro is well
connected whether or not it is also near an S-train, so the slider asks about
the closest station of any system — S-train, Metro, Letbane or Regional/IC.
The per-system parameters (`s_train_max` and friends) still work, so older
links keep their meaning; the app folds them into the single slider on load.

## Noise

Distance to a motorway is a guess at how loud a place is. The noise slider is
the measurement: every home carries the dB Lden band it stands in, from
Miljøstyrelsen's 2022 national mapping - road, rail and Metro/Letbane
together, whichever is loudest where the house is.

It says things the motorway distance cannot. The loudest homes on the map are
in Bredgade and Store Kongensgade, both nearly four kilometres from the
nearest motorway and both over 75 dB, because what is outside the window is
inner-city traffic. About 46% of the homes on the map are at 55 dB or above.

The same data draws as a heat wash under the streets, on its own toggle beside
the line layers, with a key that appears with it. The wash is graded rather
than banded - ten steps between one band and the next, so a band still lands
on its own colour exactly while the way from one to the next is a gradient
instead of a wall. Twenty-metre cells of flat colour read as a mosaic, which
is a worse lie about a quantity that really does vary smoothly across a
street. The numbers are not smoothed: the grid a home is filtered on keeps
its edges, and only the picture is graded. The overlay is only fetched when
the layer is switched on.

Three things to know about reading it. The mapping starts at 55 dB, so a home
with no contour over it is *below* 55, not unmeasured - and the slider's
quietest step is exactly that group. The coverage is not uniform: major roads
and railways are mapped over the whole country, but ordinary streets only
inside the larger towns. Around Roskilde, Hillerød or Helsingør a quiet
reading means quiet from the roads and railways that were measured, which is
less than it means in Brøndby.

And one number in six is inferred rather than measured. Miljøstyrelsen
computes no noise *inside* a building, so every house is a hole in the data -
and a listing's coordinates are its address point, which is inside the
building. Left as they came, homes read as quiet because the home was the
hole: across the well-mapped neighbourhoods a listing stood on one nearly
twice as often as its share of the ground would predict. Gaps a single cell
wide - 20 m, about a house - are filled in from what surrounds them, which
moves 463 homes, 6% of the map, out of "below 55". Anything wider is left
alone, because a courtyard really is quieter and the model really did
calculate it that way.

`uv run fdb noise` rebuilds it. Like `fdb geo` it is a hand-run step whose
output is committed, and never runs in CI: the responses are cached under
`data/noise-cache/`, so changing a colour re-renders without asking
Miljøstyrelsen's servers for anything. It is the one step needing a dependency
outside the standard library beyond httpx - `uv sync --extra noise` for
Pillow, to read the PNGs the service sends back.

## Extreme rain and sea rise

The two water maps Boliga shows next to its noise map, from the same source:
SDFI's hydrological elevation model. One is where water collects after
15 to 150 mm of rain, the other which land is under water at 0.5 to 6 m of
sea rise. Each home carries the smallest scenario that puts water within
20 m of it - the model leaves buildings out of its pools, so the address
point itself is almost always dry - or "dry" if none of them does. The
sliders ask for a home that stays dry through at least a chosen amount.

The three washes on the map - noise, rain, sea - are shown one at a time;
their filters are independent.

`uv run fdb flood rain` and `uv run fdb flood sea` rebuild them, by hand and
committed, like `fdb noise`. Dataforsyningen needs a free personal token: put
it in `DATAFORSYNINGEN_TOKEN` or in `data/dataforsyningen.token`, which git
ignores. Tiles are cached under `data/flood-cache/`; a first run of both is a
few thousand requests.

## Commute

Two red pins mark the workplaces in `WORKPLACES` in `config.py`, and every
home's panel says how long public transport takes to each: door to door, on
the quickest journey that has you at work in the hour up to `ARRIVE_BY`
(`ARRIVE_WINDOW_MIN`) on a weekday morning, with fewer changes winning
between journeys that take as long - what a travel planner would offer you.
Under each time the journey is drawn the way a travel
app draws one - a bar of walks, waits and rides in their line colours, and
the stops and times folded beneath it.

The "Public transport to work" slider keeps the homes whose commute to
*every* workplace is within the limit, from 0 to an hour and a half. A home
with no way there by the deadline fails it. It rests at an hour and a half,
which still filters: a home further out than that from either workplace is
not shown, though the limit at rest puts no key in the URL and no chip on
the map.

While a house is open, both journeys are also on the map, framed beside the
panel. Rides are drawn in their line's colour along the road or track they
run on, from the feed's route shapes, with a dot at every stop they call at
and a ring where you get on and off, each named on hover; buses are a size
thinner than rail. Walks are dotted, and a chip on each leg says what it is -
a walker and the minutes, or the mode's glyph and the line. The other homes
fade back until the panel is closed. Each home's journeys are a file of
their own, `data/journeys/<case_id>.json`, a few kilobytes fetched when its
panel opens.

Where a bus or train reaches work in time from more than one stop, the
journey gets off at whichever reaches the door first - not, say, riding the
40E on to Borupvang to catch the next one back. A bus the feed splits into
two trips at a stop (the same vehicle running on under the same number) is
shown as the one ride it is.

The walk at either end is straight-line distance times 1.3, at 80 m a
minute, so treat it as an estimate within a few minutes of what Rejseplanen
would say. On the map, walks follow the streets: the browser asks FOSSGIS's
free OpenStreetMap router for each walk of the house on screen. That changes
the line drawn, not the times.

A toggle at the right of the Commute heading switches between public
transport, car and cycling, and the browser remembers the choice. Car and
bike times and routes come from the same router, asked for when a house is
opened in that mode, so they need no build step. The router knows nothing of
traffic: a car time is the empty-road time, and the panel says so.

It comes from the same Rejseplanen GTFS feed as the transit layers, with no
API and no key. `uv run fdb commute` scans one Tuesday morning of the
timetable backwards from each workplace. One scan gives every stop in the
area the latest it can be left and still be at work by a deadline; leaving
latest is not arriving fastest - the last bus can be a slow one, or one that
waits an hour for its connection - so it is run for a deadline every two
minutes across the window, and each stop keeps the quickest journey any of
them gives it. That table, journeys and route shapes included, is committed
as `assets/commute.json` (about 30 seconds to build). The daily build adds
the walk from each home to the best stop near it. Moving a workplace or
changing `ARRIVE_BY` or the window means running `fdb commute` and then
`fdb distances` again. Until you do, those homes show no time, not the old
address's. It is also worth rerunning after the timetable changes in December.

## Working through the results

Every filter you have set appears as a chip over the map, and clicking one
removes it. When nothing matches, the app tries the search again without each
filter in turn and offers you the one that helps most, rather than leaving you
to guess which of a dozen controls is to blame.

The table opens over the map rather than instead of it: the map stays where it
was, showing round the edges, and clicking that margin closes the table again -
as does the close button, or `Escape`.

Keyboard: `/` jumps to the search box, `Escape` closes whatever is open.

## Sales material

`uv run fdb material <home>` downloads a home's sales material
(salgsopstilling, tilstandsrapport, energimærke and so on) as PDFs. `<home>` is
a listing URL, an EDC case number, or - for a home already scraped - its case
id or a scrap of its address:

```
uv run fdb material "Åløkkevej 25"     # match a home in the database
uv run fdb material 27204883           # or an EDC case number
uv run fdb material "https://www.danbolig.dk?propertyid=1170000936&brokerid=117"
```

The PDFs land in `material/`, one per document the listing has, named after the
home so several can share one directory. `--out` picks another directory and
`--type NAME` keeps only documents of that kind (e.g. `--type salgsop`).

Each file is named after **what the PDF turns out to be**, read from its text -
not from the agent's link label or the order of the links, which differ between
agents and listings. A report names itself in its title on page 1
(tilstandsrapport, visuel tilstandsrapport, elinstallationsrapport,
energimærke); a salgsopstilling is the standard DE form and says so a page or
two in. A PDF of no known kind keeps the agent's label. Reading PDFs needs
pypdf: `uv sync --extra material` (the command warns if it is missing).

Each agent serves its documents differently, so each is a small provider in
[`material.py`](src/finddatbolig/material.py), matched by the listing's domain.
Four can be fetched straight, without a form or being contacted:

| Agent | How |
|-------|-----|
| **EDC** | one open endpoint keyed by a `caseGuid` in the page - see `EDC-material.md` |
| **danbolig** | public document links printed into the page (mindworking platform) |
| **LokalBolig** | the same, as a documents array in the page (mindworking platform) |
| **RealMæglerne** | a public document link embedded in the page (realequity platform) |

### Estate and Nybolig: with your browser login

Estate and Nybolig (one Nykredit platform) list the documents only in the "Hent
salgsmateriale" overlay, which answers a logged-in user alone. The login is
behind a CAPTCHA, so the tool never logs in itself - you log in in your browser
and give it that session's cookies:

1. Log in at nybolig.dk (or estate.dk) and tick *Husk mig*.
2. In DevTools → Application → Cookies → `https://www.nybolig.dk`, select the
   rows and copy them - or copy the `Cookie` request header from the Network tab.
3. Save that to a file **outside the repo** and point the variable at it:

```
FDB_NYBOLIG_COOKIE=~/.config/fdb/nybolig.cookies uv run fdb material "https://www.nybolig.dk/villa/..."
FDB_ESTATE_COOKIE=~/.config/fdb/estate.cookies   uv run fdb material "https://www.estate.dk/..."
```

The variable may also hold the cookies themselves. They are a live login:
anyone holding them is you on that site until the session ends. They go only
to the agent's overlay request, never to the document host.

The agents rate-limit tightly, and a limit hits your account in the browser
too. So the tool makes two requests per listing (the page and the overlay),
never retries, and stops at the first `429` or expired session with a message
saying which. When the session has run out, log in again and copy the cookies
anew.

**home** emails its material after a "Få materiale" form and does not put the
link in the page, so for home the command says so and points at the listing,
rather than handing the agent the contact details you were avoiding.

You can also hand `material` a **document link directly** - a mindworking
`…/Public/Documents/<guid>`, a realequity blob, or an EDC file stream. These
endpoints are public, so a link copied out of a listing or out of home's email
downloads with no form, saved under the filename the server gives it:

```
uv run fdb material "https://home.mindworking.eu/api/Public/Documents/<guid>"
```

Adding an agent is a `_resolve` function returning documents and one line in
`PROVIDERS`.

## Favorites

On a whitelisted device, a home's panel has a star next to its close button,
and a Favorites button beside Table lists everything starred - photo, price,
address, size and a link to the agent. A home that drops out of the listings
has been sold or withdrawn, and is dropped from the favorites the first time
the site is opened after the Monday rebuild.

Pages only serves files, so the favorites cannot live on the site. They live
in a secret Gist on your GitHub account, `finddatbolig-favorites.json`, which
the browser reads and writes through GitHub's API. That is also what makes
them the same on every device.

The whitelist is a GitHub token. A device without one shows no star and no
Favorites button, and never talks to GitHub. To add a device:

1. On GitHub: Settings → Developer settings → Personal access tokens →
   **Tokens (classic)** → Generate new token (classic). Name it
   (`FindDatBolig favorites`), and tick one scope: **gist**.

   It has to be a classic token. The Gists API is one of the features
   fine-grained tokens do not cover - gists are not in their permission list
   at all - so a fine-grained token is refused however it is scoped. The
   setup box says so if you paste one.
2. On the device, open
   [marcrulo.github.io/FindDatBolig/#favorites-setup](https://marcrulo.github.io/FindDatBolig/#favorites-setup)
   and paste the token. The first device creates the Gist; every later one
   finds it by its file name.

One token per device makes GitHub's token page the list of whitelisted
devices: deleting a token takes that device off, and nothing else. A token
that expires or is deleted turns favorites off on its device the next time
the page opens.

The token is kept in the browser's localStorage, which every Pages site
under `marcrulo.github.io` shares. That is why it gets the Gists permission
and nothing more.

### A favorite's sales material

A starred home's panel, and its entry in the Favorites list, link to its sales
material - salgsopstilling first, each document named by what the PDF turned
out to be. Estate and Nybolig show their list of documents to a logged-in user
only. With a login session (below) their documents are linked like the rest;
without one, or once it has run out, a new favorite gets a single link,
*Salgsmateriale*, to the agent's own list, which opens with your login in the
browser. Documents already found stay: their links are public. home emails its material, so a home favorite gets none.

The links are found by `fdb favorites-material`, run by the
[`material.yml`](.github/workflows/material.yml) workflow. It reads the
favorites Gist, looks up only the favorites that have **no links yet** - a home
that has them is never asked about again - and writes the links to a second
file in the same Gist, `finddatbolig-material.json`, which the site reads
along with the list. A home that comes back with nothing (none published yet,
a failed page) is tried again next time.

It runs two ways:

- **Every day**, as a job of the deploy workflow, for whatever is missing.
- **When you star a home**, on a device that has a *start token*: the site
  starts the workflow and checks the Gist every 20 seconds for a few minutes,
  so the links appear a minute or two after the star. Without a start token,
  the links come with the next daily run.

To set it up:

1. **Repository secret** (once): Settings → Secrets and variables → Actions →
   New repository secret `FAVORITES_TOKEN`, holding a classic token with the
   **gist** scope - a device token works, or make one just for this.
2. **Start token** (per device, optional): Personal access tokens →
   **Fine-grained tokens** → Generate new token. Repository access: *Only
   select repositories* → FindDatBolig. Permissions: **Actions → Read and
   write**, nothing else. Paste it in the setup box under *Favorites are on*.

3. **Nybolig and Estate sessions** (optional): the cookies described under
   [Estate and Nybolig](#estate-and-nybolig-with-your-browser-login), as
   `FDB_NYBOLIG_COOKIE` and `FDB_ESTATE_COOKIE` - either set when running
   `fdb favorites-material` on your own machine, which keeps the login there,
   or as repository secrets, which makes it automatic but leaves a live login
   with GitHub. Favorites that only had the *Salgsmateriale* link get their
   documents on the next run. Renew the cookies when the run's log says the
   session has run out.

The start token is a second token on purpose. Starting a workflow takes write
access to the repository, and a classic token can only be given that for every
repository you have; a fine-grained one can be held to this repository's
Actions alone. It cannot replace the first token, as fine-grained tokens
cannot use Gists.

Locally: `FAVORITES_TOKEN=... uv run fdb favorites-material --dry-run` looks
the missing ones up and prints them without writing to the Gist.

Open a home and its nearest stations are listed closest first, whichever system
they belong to — that, and not the operator, is what decides which one you
would actually walk to. Only stations within 5 km are named: four of them
listed for a house in Gribskov reads as well connected when the nearest
platform is an hour away, so past that the panel says so instead. The distance
to a motorway sits with the other figures, because a motorway is not somewhere
you can go. The energy label wears
its own step on the Danish scale, dark green through to red, and a Google Maps
link drops a pin on the exact coordinates rather than searching for the street.

A2010, A2015, A2020 and the older A1 are one step here, shown and filtered as
plain A: the official scale draws them in a single green, so four chips of the
same colour would be a distinction without a difference.

Villa flats answer to the Apartment chip for the same reason — a
villalejlighed is a flat in a converted house, which is an apartment to anyone
shopping for one. The listing still calls it a villa flat; the folding is in
what you can ask for, not in what you are told.

## The map

The map covers one rectangle — roughly Koege to Helsingoer, and Roskilde out
into the Oeresund. The scrape reaches wider than that on purpose, so routes are
not cut at the source, but nothing outside the rectangle is ever served: homes,
station markers, lines and the counts beside the filters all describe the same
area. A line that runs out of it is cut at the edge rather than drawn off
towards Jutland. The rectangle is `VIEW_BBOX` in `config.py`; widen it and
everything follows.

Four systems — S-train, Metro, Regional/IC and Letbane — each have one icon
toggle. The individual lines keep their own colours once drawn, but they
arrive and leave together: you either want the S-tog network on the map or you
do not. Station markers arrive with them, and have no switch of their own: a
station belongs to a network, and whether that network is on the map is a
question already asked. A row of dots for a system whose lines are hidden says
something is there without saying what stops at it.

Motorways are no longer drawn. They were, as roads rather than as a coloured
line, with the ring roads along for the ride — but the question they were
answering was where the traffic is, and the noise layer answers that better
and from measurements. The layers are still built and committed, because
`dist_motorway_m` is measured off `assets/geo/motorway.geojson` and every
listing still shows that figure; they are simply not shipped to the site.
`assets/geo/ring.geojson` now has no reader at all and could go the next time
`fdb geo` is touched.

The map zooms two levels past the tiles: Esri's canvas stops at z16, so the
last two are upscaled and blurry, which still beats not being able to see which
house is which. A scale bar sits in the bottom-left corner, in metres.

Buses are not drawn as a network: 300-odd routes at once are unreadable.
The ones that matter for a house are the ones on its commute, and those are
drawn with it (see Commute). `assets/geo/bus.geojson` is still built by
`fdb geo` but no longer shipped.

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
  Downloaded by `fdb geo` and never in CI; the built layers are committed
  instead.
- **Motorways**: OpenStreetMap via Overpass (ODbL). This is the one fragile
  call — Overpass throttles by IP — so responses are cached to disk and a
  failure here leaves the transit layers intact.
- **Noise**: Miljøstyrelsen's national noise mapping for 2022, computed with
  the Danish Nord2000 method at 1.5 m — the same source behind the noise
  overlay on Boliga's property pages, and the variant whose numbers can be
  held against the Danish limit values rather than the 4 m one used for EU
  reporting. Served as WMS tiles from MiljøGIS; the layer catalogue is
  undocumented and is read out of the map's own profile API, which
  `noise.py` records. Airport noise is left out, because for 2022 it exists
  only in the 4 m form.
- **Extreme rain and sea rise**: Styrelsen for Dataforsyning og Infrastruktur's
  hydrological elevation model (the `dhm_bluespot_ekstremregn` and
  `dhm_havvandpaaland` WMTS services on Dataforsyningen), at 6.4 m.

## Layout

| Path | What it does |
|------|--------------|
| `src/finddatbolig/ingest.py` | Boligsiden scraper and the case → row mapping |
| `src/finddatbolig/gtfs.py` | Transit layers and stations, from the GTFS feed |
| `src/finddatbolig/geo.py` | The motorway layer, from OpenStreetMap |
| `src/finddatbolig/noise.py` | The noise grid and overlay, from MiljøGIS |
| `src/finddatbolig/flood.py` | The rain and sea-rise grids and overlays, from Dataforsyningen |
| `src/finddatbolig/raster.py` | What those grids and the noise grid share |
| `src/finddatbolig/utm.py` | WGS84 to UTM32 and web mercator, for the grids |
| `src/finddatbolig/distances.py` | Transit proximity, precomputed at ingest time |
| `src/finddatbolig/build.py` | Assembles `site/` — every payload as a static file |
| `src/finddatbolig/static/` | The front end, which is the whole application |
| `assets/` | Transit layers and stations, committed because they never change |
| `data/` | SQLite file, git-ignored |
| `site/` | The built site, git-ignored |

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

This is a personal, non-commercial tool. It reads a public API at a polite
rate and links back to each agent rather than republishing anything: the site
carries prices and addresses because that is what a map of houses for sale is,
and every home links to the agent's own page for the rest.

The published site is public — GitHub Pages has no access control below an
Enterprise plan — but unlisted.
