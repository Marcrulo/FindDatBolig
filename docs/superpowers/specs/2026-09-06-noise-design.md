# Traffic noise: a filter and a heatmap

Every home on this map already carries a distance to the nearest motorway,
which is a proxy for noise and not a very good one. It knows nothing about the
Ring 2 traffic outside a Noerrebro flat, nothing about the S-train embankment
behind a garden in Hvidovre, and it counts a house 300 m from a motorway that
runs in a cutting the same as one 300 m from a viaduct.

Denmark measures the real thing. This adds it: a dB figure per listing, a
slider that filters on it, and the contours drawn on the map.

## Where the data comes from

Miljoestyrelsen's national noise mapping - the same source behind the noise
overlay on Boliga's property pages - published through MiljoeGIS. The layer
catalogue is not documented anywhere public; it comes out of the noise
profile's own REST API:

    GET https://miljoegis.mim.dk/rest/profile/noise/themes/all?publiconly=true
        Session-id: <the id embedded in /spatialmap?profile=noise>

Six layers from the 2022 round are used, all of them the Danish `Nord2000`
mapping at 1.5 m listener height, which is the variant whose numbers can be
held against the Danish limit values. The EU 4 m variants exist alongside them
and are for European reporting; mixing the two would put two different
measurements on one scale.

| Layer | Source of the noise |
|---|---|
| `theme-dk_noise2022_stoerre_veje_1_5m` | major roads |
| `theme-dk_noise2022_vej_1_5m` | roads inside the mapped agglomerations |
| `theme-dk_noise2022_jernbane_1_5m` | railways |
| `theme-dk_noise2022_mll_bane_1_5m` | Metro, Letbane, local railways |
| `theme-dk_noise2022_sogb_veje_1_5m` | Sund & Baelt roads |
| `theme-dk_noise2022_sogb_bane_1_5m` | Sund & Baelt railways |

Airport noise is deliberately left out. Kastrup dominates Amager, so leaving it
out loses something real - but the 2022 airport mapping exists only in the EU
4 m variant, and one source measured differently from the other five is a
worse answer than one source missing. It is a single entry in `LAYERS` away
if that trade ever looks wrong.

Served as WMS tiles from `https://{0-9}.tilecache2-miljoegis.mim.dk/gwc/service/wms`.
Un-aligned bounding boxes and arbitrary image sizes work - the cache proxies
through to the origin - so the fetch can ask for whatever grid it wants.

## Three things about this data that the design turns on

**The legend runs the opposite way to intuition.** Blue is not the quiet end.
A transect across a motorway ribbon reads yellow, orange, red, purple, and
then *blue in the middle*, where the road is. Ascending:

| Colour | dB Lden |
|---|---|
| `(254,254,0)` yellow | 55-60 |
| `(254,151,0)` orange | 60-65 |
| `(254,48,0)` red | 65-70 |
| `(151,48,202)` purple | 70-75 |
| `(0,101,254)` blue | over 75 |

Reading it the conventional way inverts the entire scale, and the result looks
perfectly plausible on a map. The transect is the check; a test pins the order.

**It is raster, and only raster.** The polygons sit in a PostGIS database
behind the cache. There is no WFS, `GetFeatureInfo` is refused, and the
GeoWebCache REST configuration is behind auth. Pixels are the only way in.
That is workable because the render is five flat colours at a fixed alpha, so
colour to band is an exact lookup rather than a guess - only the antialiased
fringe between two bands needs a nearest-colour decision.

**Absence is not silence, and it is not ignorance either.** The mapping covers
major roads and railways everywhere, plus every street inside the designated
agglomerations. Sampled against the current database, 100% of Broendby's
listings are above 55 dB and 0% of Gribskov's are - Gribskov is not quiet, it
is outside the agglomeration, so only its major roads were measured. So a
blank always means "below 55 dB from the sources that were mapped here", and
which sources those are changes across the map. The interface says so where a
reader would otherwise draw the wrong conclusion.

## What gets stored

One column, `noise_db`, holding the **upper** bound of the band the listing
falls in: 55 for below-55, then 60, 65, 70, 75, 80. Upper bounds are what make
the slider read correctly - "at most 60 dB" keeps everything with
`noise_db <= 60`, which is the below-55 group and the 55-60 group, and nothing
else. Storing lower bounds would put 60-65 inside "at most 60".

Where several sources overlap, the loudest wins. Noise does not average.

Measured over the 7,196 listings currently in view:

| Band | Listings | Share |
|---|---:|---:|
| below 55 | 4,346 | 60.4% |
| 55-60 | 1,127 | 15.7% |
| 60-65 | 968 | 13.5% |
| 65-70 | 378 | 5.3% |
| 70-75 | 244 | 3.4% |
| over 75 | 133 | 1.8% |

Which is the thing distance to a motorway could not tell you: the loudest
homes on the map are Bredgade and Store Kongensgade, both nearly four
kilometres from the nearest motorway.

## The pieces

**`noise.py`, run as `fdb noise`.** Fetches the six layers over `VIEW_BBOX` in
EPSG:25832 at 20 m, in 1024 px tiles, caching each response under
`data/noise-cache/` the way `fdb geo` caches Overpass. Classifies each tile to
a band index by quantising against the five legend colours, combines the
layers by taking the loudest, and writes three files to `assets/geo/`:

- `noise.grid` - the band index per 20 m cell in UTM32, zlib-compressed after
  a one-line JSON header. This is what gets sampled per listing, in the
  source's own projection, so no reprojection error enters the number a
  listing is filtered on.
- `noise.png` - the same grid reprojected to web mercator and painted in the
  display palette, ready for the browser.
- `noise.json` - the PNG's corner coordinates, the legend, and where the data
  came from.

Committed, like the transit layers, and never run in CI: the network is not
in the weekly build's path. Because the fetch is cached, changing the palette
re-renders without touching the network.

This is the only step that needs Pillow, which goes in an optional dependency
group. Nothing else in the project reads a PNG - `build` copies one and
`distances` reads the grid, which is bytes behind `zlib`.

**`utm.py`.** Forward WGS84 to UTM zone 32N, the Krueger series, about fifty
lines. Both `noise.py` and `distances.py` need it and neither may depend on
the optional group, so it is its own module with no imports beyond `math` -
the same reason `layers.py` exists. Tested against known coordinates.

**`distances.py`.** Fills `noise_db` alongside the transit distances it
already computes, by projecting each listing and indexing the grid.

**`db.py`.** Adds the column, and gains a small migration that adds columns
missing from an existing database - `CREATE TABLE IF NOT EXISTS` does not, and
the alternative is asking anyone with a database to rescrape it.

**`build.py`.** Carries `noise_db` in `LIST_COLUMNS` and copies `noise.png`
and `noise.json` into `site/data/geo/`.

**The front end.** A sixth layer toggle draws the PNG as an image overlay on
its own pane beneath the roads, with a legend that appears with it. A slider
filters on `noise_db`; because only five bands exist, it steps through the
bands rather than through dB, so every position it can stop at is one the data
can answer. The URL still carries dB, which is what a shared link should say.
The detail panel gains a noise row, the table a column and the sort an
option.

The coverage caveat lives with the legend rather than on each listing,
because nothing in the data says which side of an agglomeration boundary a
given home is on: what the mapping draws is where noise exceeds 55 dB, not
where it was measured, and a street with no contour looks the same either
way. The honest statement is about the layer, so it sits under the layer's
own key: major roads and railways everywhere, ordinary streets only inside
the larger towns.

The display palette is sand through to a dark red rather than
Miljoestyrelsen's own, which runs yellow, orange, red, purple, blue and so has
to be looked up every time instead of being read as a scale. Violet would have
kept it furthest from the roads, but the designated housing areas are already
a purple ramp and two purple ramps on one map is one too many. A heat ramp
only ever has to coexist with lines, and a line here is a narrow ribbon with a
dark casing, which survives being drawn over a wash in a way a second area
layer would not.

## Testing

Python: the band ordering, colour classification including a fringe pixel,
loudest-wins combination, the grid format round-tripping, sampling a known
cell, and UTM against reference coordinates. The fetch itself is not tested
against the network - it is the one part that cannot be, the same as Overpass.

Front end: the slider steps to the right dB, the filter keeps and drops the
right bands, a listing with no value behaves as the other range filters make
it behave, and the module still evaluates.

## Amendment: the holes where the buildings are

Built and looked at, the wash turned out to be full of small white speckles,
and they are building-shaped. Miljoestyrelsen computes no noise inside a
building footprint, so every house is a hole - and a listing's coordinates are
its address point, inside the building. Homes therefore fall in the holes
systematically: across the well-mapped neighbourhoods a listing stands on one
11.1% of the time against 6.4% of the ground, 1.75 times what chance would
give. 463 homes were reading "below 55" because the home was the hole.

So gaps one cell wide are closed from what surrounds them. Three decisions in
that sentence:

**Only the gaps.** A morphological closing is extensive - it can only raise a
value. Run over the whole grid at 3x3 it changes 103,302 cells, and 50,688 of
them are cells the source did compute, raised to a louder band; the thin quiet
strip between two loud ones is exactly what it eats. So the closing is applied
only where nothing was drawn, and every measured cell keeps its value.

**One cell, not more.** Not every hole is a building. An inner courtyard
really is quieter and the model really did calculate it. At 20 m a house is
one cell and a courtyard is two or more, so 3x3 separates them; 5x5 would fill
another 48,647 cells and start taking the real ones.

**The louder side at a boundary.** A house standing half in one band and half
in the next comes out in the louder, which is what the closing does anyway and
also the convention these limits are written against: a dwelling is assessed
at its most exposed facade.

52,614 cells filled, 0.56% of the grid. 463 listings gain a band and none
lose one - which is guaranteed by the operation rather than observed.

The cost is that one figure in sixteen is now inferred from its surroundings
rather than measured. The alternative was a figure that is confidently wrong
for 6% of the homes.

## Amendment: the wash is graded, not banded

Five flat colours on a 20 m grid read as a mosaic of hard squares, which is a
worse lie about traffic noise than a gradient is: the quantity really does
vary smoothly across a street, and the squares are an artefact of where the
sampling happened to fall.

So the overlay is painted on a ramp of forty-one steps - ten between each pair
of band colours - with the band values blurred by about a cell and a half
before they are looked up. A band still lands on its own colour exactly, so
nothing on the map is a colour that is not on the scale; only the way from one
band to the next is graded. The blur is normalised, divided by the same blur
of the drawn area, because a plain one falls off towards nothing at every edge
and would ring each region with a pale rim.

Three things had to change with it:

**The transparent palette entry is no longer black.** It is what a browser
blends towards wherever it scales the overlay, so black would have haloed
every quiet area in dark. It is the palest colour on the scale instead.

**`image-rendering: pixelated` is gone.** It was in the stylesheet on the
argument that blockiness was honest about a 20 m grid. With a graded ramp the
argument runs the other way: the browser's own interpolation finishes the job,
and pinning it to `pixelated` was what turned the cells into a mosaic at every
zoom past the one the overlay was built for.

**The legend is a gradient bar** rather than five swatches, because that is
now what the map draws.

The cost is 565 KB against 272 KB. Full colour would have been 2.6 MB, which
is why the ramp is a palette; the file is only fetched when the layer is
switched on.

Feathering the edges of the quiet pockets as well was tried and dropped. It
does soften them, but it dims genuinely quiet places - a Copenhagen courtyard
is quieter than its street for real, and the model says so - and at the radius
that actually smooths the edge it is also the radius that eats the pocket.
Crisp there is the honest rendering.
