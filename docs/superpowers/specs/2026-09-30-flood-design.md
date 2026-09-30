# Flood risk: extreme rain and sea rise

Boliga shows two water maps next to its noise map, "Ekstremregns-scenarie" and
"Havstigning". This adds both here, the way noise was added: a figure per
listing, a slider that filters on it, and a wash on the map. The three washes
are exclusive - one on the map at a time - but the three filters are
independent and combine like any others.

## Where the data comes from

The Danish hydrological elevation model, from Styrelsen for Dataforsyning og
Infrastruktur, served on Dataforsyningen as two WMTS services:

| Service | Layers | Meaning of one layer |
|---|---|---|
| `dhm_bluespot_ekstremregn` | `bluespot_ekstremregn_0_015` ... `_0_150` | where water collects after that much rain, in mm |
| `dhm_havvandpaaland` | `havvandpaaland_0_5` ... `_6` | land under water at that sea rise, in m |

Found through MiljoeGIS's `miljoegis-klimatilpasningsplaner` profile, the same
way the noise layers were found through its noise profile. Unlike MiljoeGIS's
own tile cache, Dataforsyningen needs a token. It is free and personal, so it
is read from `DATAFORSYNINGEN_TOKEN` or `data/dataforsyningen.token` and never
committed - `data/` is ignored.

What a probe established before anything was built on it:

**WMTS only, and in EPSG:25832.** No WMS, so no asking for an arbitrary grid.
The fixed tile matrix `View1` is in the same UTM zone the noise grid is kept
in, which means the tiles *are* the grid - no reprojection before sampling.

**Level L08, 6.4 m a pixel.** L07 (12.8 m) is generalised: over one square of
Noerrebro the 60 mm layer covers 57% of the ground at L07, 24% at L08 and 21%
at L09. L08 is the coarsest level that is still drawing the pools rather than
blobs round them. It is 1,452 tiles a layer over the view box.

**The scenarios nest exactly.** Every pixel wet at 30 mm is wet at 150 mm, and
every pixel under water at 1 m is under water at 3 m; checked pixel for pixel
on sample tiles. So one grid can hold every scenario at once, and a tile dry
in the largest scenario is dry in all of them and is never asked for again.

**Buildings are holes.** The pools stop at the walls. A listing's coordinates
are its address point, inside its building, so the building's own cell is
never wet - the same problem the noise holes had, but total rather than
partial. See sampling, below.

## Scenarios

Rain: 15, 30, ... 150 mm - ten layers. The `0` layer is left out (it is the
depressions before any rain) and so is `150plus`.

Sea: 0.5, 1, 1.5, 2, 2.5, 3, 4, 5, 6 m - nine layers. The source has sixty-one
in 10 cm steps; a slider does not need them, and it would be four thousand
more requests to a public service. It is a line in `SCENARIOS` to change.

## What gets stored

Each grid cell holds a severity: the number of scenarios it is wet in. For
rain, a cell wet from 15 mm is wet in all ten (severity 10), a cell wet only at
150 mm is severity 1, and a dry cell is 0. Higher is worse, which lets the
grid reuse everything the noise grid does - "loudest wins" becomes "wettest
wins", and the overlay ramp runs the same way.

**Sampling is a quarter of the ground within 20 m of the address point.** The
disc is 29 cells. A home is wet at a scenario when at least a quarter of those
cells are - which, because the scenarios nest, is the highest severity that a
quarter of the disc reaches. That covers the house and the ground straight
round it, which is where water would have to be to matter. It flags a
fourth-floor flat the same as the basement one; the data cannot tell them
apart, and the alternative - reading the address point itself - would call
nearly every house dry. A cell off the edge of the grid counts as dry ground,
so the disc is the same size everywhere.

Two columns, filled by `distances.py` beside `noise_db`:

- `rain_mm` - the smallest rain scenario that puts water within 20 m.
- `sea_m` - the same for sea rise.

`0` means dry in every scenario that was mapped; `NULL` means not computed.

## Amendment: a quarter of the ground, not any of it

Built with "the worst cell within 20 m", the rain filter barely filtered.
At 15 mm the model puts a shallow puddle in the bottom of nearly every hollow
- 10% of the whole map is wet at the first scenario and only 16% at the last -
so 74% of the 7,196 homes in view read "water from 15 mm". The colour of a
tile turned out not to help: it is a colour per scenario, not a depth scale,
so shallow water cannot be told from deep.

Measured over the same homes:

| Rule | Rain: always dry | Rain: wet at 15 mm | Sea: always dry |
|---|---:|---:|---:|
| Any water within 20 m | 20% | 74% | 67% |
| Any water within 10 m | 48% | 41% | 72% |
| A quarter of the ground within 20 m | 61% | 25% | 70% |

The last is what is used, for both layers: a pool round the house rather than
a puddle somewhere in the street. Sea rise hardly moves, because its water
comes in whole districts. Rain is still mostly "a pool near it or not", with a
few hundred homes on each later step; that is the shape of the data.

## The pieces

**`raster.py`.** The parts of `noise.py` that were never about noise: the UTM
extent, the grid file, the reprojection to web mercator and the graded-ramp
PNG. Moved rather than copied, with `noise.py` importing them back, and
checked by re-running `fdb noise` off its cache: the three noise files come
out byte-identical.

**`flood.py`, run as `fdb flood rain|sea`.** Fetches the tiles, largest
scenario first and then only where it found water, caching each one under
`data/flood-cache/`. Writes `rain.grid`, `rain.png`, `rain.json` and the same
for `sea` into `assets/geo/`, committed, and never run in CI. The token is
kept out of every error message, since `httpx` puts the full URL into its own.

**The overlay** draws what a home would read. Every cell of the grid is given
the severity a home standing on it would get under the quarter rule - a box
blur of each scenario's wet cells, over a square of the disc's area, cut at a
quarter - and that is what is reprojected and painted. The first version
drew the grid itself, widened a cell so small pools survived the
resampling, and then smoothed it; at 15 mm that grew every puddle into its
neighbour until the whole inner city was one colour, while the filter said
61% of its homes were dry. Drawing the reading makes the picture smooth for
the same reason the filter ignores puddles, and it cannot disagree with it.

Then it is softened, for the picture only: rain at 20 m with its outline
smoothed by 1.4 px and its shades graded over 2.5; sea at 12.8 m with holes
up to 5 px closed (the large buildings standing in flooded districts, which
fill most of their own disc and so read dry), its outline smoothed by 1 px
and its shades graded over 2. Rain is 1.0 MB and sea 0.9 MB.

Rain is coloured pale blue through blue and violet to a deep red, so water
only in the largest scenario is a tint and water at the first is an alarm; a
single blue ramp had too little between its steps to tell apart. Sea stays a
single teal ramp.

**The front end.**

- Three overlay toggles - noise, rain, sea - that exclude one another: turning
  one on turns the others off, and each brings its own legend.
- Two sliders, "Dry up to at least ... mm of rain" and "... m of sea rise",
  that open at "any" and step through the scenarios. A home passes when its
  value is `0` or above the step. Missing values fail, like every other range.
- A detail row each, a table column each, and a "driest first" sort each,
  where `0` sorts as driest.

Colours: rain in blues, sea in teals, pale for "only in the largest scenario"
to deep for "in the smallest". Both stay clear of the sand-to-red noise ramp
and the purple housing areas.

## Testing

Python: severity from nested layers, the 20 m disc (29 cells, a disc and not a
square, the grid's edge counting as dry) and the quarter rule (eight wet cells
make a home wet, seven do not), the grid round trip, the WMTS tile
arithmetic against the matrix origin, the token never appearing in an error,
the columns filled and left alone when a grid is missing, and noise output
unchanged.

Front end: slider steps and the URL, the filter keeping `0` and values above
the step, dropping nulls, and the sort putting dry first.
