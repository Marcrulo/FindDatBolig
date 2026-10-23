/* FindDatBolig - map, filters and the proximal-bus lookup. */

/* Half of these numbers arrive from the database as numbers and half from the
   URL as strings, and a string does not know how to group itself -
   "3000000".toLocaleString() is "3000000", which is how a price range ended up
   in the filter tags unseparated. */
const asNumber = n => {
  const v = typeof n === "string" ? (n.trim() === "" ? NaN : Number(n)) : n;
  return typeof v === "number" && Number.isFinite(v) ? v : null;
};

const kr = n => asNumber(n) == null ? "—" : asNumber(n).toLocaleString("da-DK") + " kr";
const num = n => asNumber(n) == null ? "—" : asNumber(n).toLocaleString("da-DK");
const metres = m => m == null ? "—" : m >= 1000 ? (m / 1000).toFixed(1) + " km" : m + " m";
/* noise_db holds the top of a band, so 65 means the 60-65 one. The two ends
   of the scale are open: the national mapping draws nothing below 55 dB and
   stops naming bands above 75. */
const noiseBand = db =>
  db == null ? "—" : db === 55 ? "under 55" : db === 80 ? "over 75" : (db - 5) + "–" + db;
const noiseLabel = db => db == null ? "—" : noiseBand(db) + " dB";
/* rain_mm and sea_m hold the smallest mapped scenario that puts water within
   20 m of the home, and 0 where none of them does - which is "dry as far as
   the mapping goes", not "unknown". */
const floodShort = unit => v => v == null ? "—" : v === 0 ? "dry" : v + " " + unit;
const rainShort = floodShort("mm");
const seaShort = floodShort("m");
const rainLabel = v => v == null ? "—" : v === 0 ? "Dry up to 150 mm" : `Water from ${v} mm`;
const seaLabel = v => v == null ? "—" : v === 0 ? "Dry up to 6 m" : `Water from ${v} m`;
// 80 metres a minute is the usual planning figure for walking.
const walk = m => m == null ? "" : Math.max(1, Math.round(m / 80)) + " min walk";

/* Anything that came from a URL or from Boligsiden goes through here before it
   is interpolated into innerHTML. On 127.0.0.1 this did not matter; on a shared
   github.io origin a crafted ?q= would run script against every other page the
   owner hosts there - one account's Pages projects are all one origin. Markup
   this file writes itself is not escaped; values that arrived from outside are. */
const esc = s => String(s ?? "").replace(/[&<>"']/g, c =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));


// Boligsiden's own type names, in English and short enough for a chip.
/* Which types get a chip, and what each chip stands for. The rest still show
   their proper name wherever one turns up in a listing - this is about what
   is worth offering as a filter, not about what exists.

   A villalejlighed is a flat in a converted house: an apartment to anyone
   shopping for one, so it answers to that chip rather than standing as a
   category of its own. The listing still says "Villa flat", the way an A2020
   home still says A2020 to its own energy label - the folding is in what you
   can ask for, not in what you are told.

   Each chip keeps the slug it always had, so older links still mean what they
   meant. */
const TYPE_GROUPS = [
  { value: "villa", covers: ["villa"] },
  { value: "condo", covers: ["condo", "villa apartment"] },
  { value: "terraced house", covers: ["terraced house"] },
];

/* Every type one chip stands for. An unknown value stands for itself, so a
   link naming a type that is no longer offered still filters on exactly it. */
function typeCovers(value) {
  const group = TYPE_GROUPS.find(g => g.value === value);
  return group ? group.covers : [value];
}

const TYPE_NAMES = {
  villa: "House",
  condo: "Apartment",
  "terraced house": "Terraced",
  "villa apartment": "Villa flat",
  cooperative: "Co-op",
  farm: "Farm",
  "hobby farm": "Hobby farm",
  "pig farm": "Pig farm",
  "plant farm": "Plant farm",
  "holiday house": "Summer house",
  "holiday plot": "Holiday plot",
  "full year plot": "Building plot",
  allotment: "Allotment",
  special: "Other",
};

/* A layer the build never wrote answers 404; the map should still come up,
   just without that layer. */
async function fetchJson(url) {
  try {
    const r = await fetch(url);
    if (!r.ok) {
      console.warn(url, "unavailable:", r.status);
      return null;
    }
    return await r.json();
  } catch (err) {
    console.warn(url, "failed:", err);
    return null;
  }
}

// Movia's own yellow, the colour the buses actually are.
const BUS_YELLOW = "#f5c400";
// The S-tog roundel is red, whatever colour an individual line happens to be.
const S_TRAIN_RED = "#e22226";

const state = {
  lines: {},          // ref -> {layer, colour, on}
  layerGroups: {},    // ref -> L.LayerGroup
  all: [],            // every listing, loaded once at startup
  listings: [],
  markers: null,      // case_id -> L.Marker, for selecting from the table
  selected: null,     // the listing whose detail panel is open
  busLayer: null,
  busRoutes: null,
  keywords: false,    // has the sales text been fetched and attached?
  loadFailed: false,  // a data file did not arrive; do not blame the database
  favorites: null,    // starred homes; null on a device that is not whitelisted
};

/* Esri's canvas has no tiles past z16, but a street at z16 is still a street
   seen from too far up to tell which house is which. Two levels of upscaled
   tiles are blurry and worth it. */
const MAX_ZOOM = 18;
const MAX_TILE_ZOOM = 16;

const map = L.map("map", { zoomControl: false, maxZoom: MAX_ZOOM })
  .setView([55.70, 12.45], 11);
L.control.zoom({ position: "bottomright" }).addTo(map);
// Distances on this map are the point of it, so it says how long a kilometre is.
L.control.scale({ position: "bottomleft", imperial: false, maxWidth: 140 }).addTo(map);

/* The washes - noise, rain, sea - go under everything drawn on the map and
   over the tiles they are drawn on: they are the ground the lines run across,
   not one of the lines. */
map.createPane("wash");
map.getPane("wash").style.zIndex = 350;
// A muted base, so the line colours and markers are the only strong colour on
// screen. Esri's grey canvas needs no API key; CARTO's tiles now do.
const ESRI = "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas";
L.tileLayer(`${ESRI}/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}`, {
  attribution: "Esri, HERE, Garmin &copy; OpenStreetMap | transit: Rejseplanen | listings: Boligsiden | noise: Milj\u00f8styrelsen | flood: SDFI",
  maxZoom: MAX_ZOOM,
  maxNativeZoom: MAX_TILE_ZOOM,
}).addTo(map);
// Street and place names ride above the route lines so they stay readable.
L.tileLayer(`${ESRI}/World_Light_Gray_Reference/MapServer/tile/{z}/{y}/{x}`, {
  maxZoom: MAX_ZOOM,
  maxNativeZoom: MAX_TILE_ZOOM,
  pane: "shadowPane",
}).addTo(map);

const houses = L.markerClusterGroup({
  maxClusterRadius: 45,
  disableClusteringAtZoom: 15,
  chunkedLoading: true,
  // The hull drawn around a cluster on hover obscures the streets underneath.
  showCoverageOnHover: false,
  iconCreateFunction(cluster) {
    const n = cluster.getChildCount();
    // Grow the disc with the count, but slowly - a cluster of 900 should not
    // swallow the map.
    const size = n < 10 ? 32 : n < 100 ? 38 : n < 1000 ? 46 : 54;
    return L.divIcon({
      html: `<div class="cluster-disc" style="width:${size}px;height:${size}px">${n}</div>`,
      className: "cluster",
      iconSize: L.point(size, size),
    });
  },
});
map.addLayer(houses);

const areaLayer = L.layerGroup();
const noiseLayer = L.layerGroup();
const rainLayer = L.layerGroup();
const seaLayer = L.layerGroup();

/* The three washes cover the same ground, and two of them on top of one
   another is a colour nobody can read. So one at a time - but only on the
   map: their filters are independent, and all three can narrow at once. */
const WASHES = [["noise", noiseLayer], ["rain", rainLayer], ["sea", seaLayer]];

function showWash(name) {
  document.getElementById("layer-none").checked = !name;
  for (const [n, layer] of WASHES) {
    const on = n === name;
    document.getElementById(`layer-${n}`).checked = on;
    document.getElementById(`${n}-legend`).hidden = !on;
    if (on) layer.addTo(map); else map.removeLayer(layer);
  }
}

/* The four official lists, least to most severe. One hue, deepening, so the
   ordering reads without a legend. Purple keeps them clear of every transit
   colour already on the map. */
const AREA_STYLE = {
  forebyggelsesomraade: "#b47fd0",
  udsat:                "#9145b8",
  parallelsamfund:      "#6d2196",
  omdannelsesomraade:   "#4a0d6b",
};

/* Every estate is drawn as the same circle round its centre. The ministry
   publishes no boundaries, and the outlines OSM had for two of them made
   those two look more certain than the rest. The distance filter measures
   from the edge of the circle, not its centre: 0 is right at the edge, and a
   home inside a circle is never shown. */
const AREA_RADIUS_M = 400;

/* ---------- filters ---------- */

/* Multi-value filters. Each becomes repeated parameters of its own name, and
   `kw` rides along with the rest: a keyword tag is a chosen value like a type
   or an energy label, it is just typed rather than picked off a list. */
const chosen = { types: new Set(), energy: new Set(), kw: new Set() };

/* 1500000 and 150000 look alike at a glance, and a number input cannot show a
   thousands separator. So the money fields are text, grouped as you type in
   the same Danish form the prices are printed in, and read back as digits. */
const GROUPED_FIELDS = ["price_min", "price_max"];

const digitsOnly = v => String(v ?? "").replace(/\D/g, "");
const grouped = digits => digits === "" ? "" : Number(digits).toLocaleString("da-DK");

const fieldValue = id => {
  const v = document.getElementById(id).value;
  return GROUPED_FIELDS.includes(id) ? digitsOnly(v) : v;
};

/* Regrouping rewrites the whole value, which would throw the caret to the end
   in the middle of a number. The digits before the caret do not move, so
   counting them puts it back where the typist left it. */
function regroup(input) {
  const caret = input.selectionStart;
  const before = caret == null ? null : digitsOnly(input.value.slice(0, caret)).length;
  input.value = grouped(digitsOnly(input.value));
  if (before == null || !input.setSelectionRange) return;

  let seen = 0, pos = 0;
  while (pos < input.value.length && seen < before) {
    if (/\d/.test(input.value[pos])) seen++;
    pos++;
  }
  input.setSelectionRange(pos, pos);
}

/* ---------- the filter, which used to be SQL ---------- */

/* Ranges, as [parameter, column]. A missing high end means the filter only
   sets a floor. */
const RANGE_FILTERS = [
  ["price_min", "price", 1], ["price_max", "price", -1],
  ["area_min", "housing_area", 1], ["area_max", "housing_area", -1],
  ["rooms_min", "rooms", 1], ["rooms_max", "rooms", -1],
  ["year_min", "year_built", 1],
  ["dom_min", "days_on_market", 1], ["dom_max", "days_on_market", -1],
  /* noise_db holds the top of the band a home stands in, so "at most 60" is
     the below-55 group and the 55-60 group and nothing else; holding the
     bottom of the band would let 60-65 through. */
  ["noise_max", "noise_db", -1],
];

/* The national mapping draws five bands and no more, so the slider steps
   through them rather than through dB: every position it can stop at is one
   the data can answer, and there is no dead stretch to drag across. The URL
   still carries dB, because that is what a shared link should say.

   Strictest first and "any" at the far right, so dragging right always
   loosens. The other way round put the loosest setting at the left end and
   the strictest one notch in from it, which reads backwards on a scale that
   is otherwise quiet-to-loud. */
const NOISE_DB = [55, 60, 65, 70, 75, 0];
const NOISE_ANY_STEP = NOISE_DB.length - 1;

/* Where each slider sets no limit. 0 for all of them but noise, whose "any"
   is at the far right - so anything that resets a slider asks here rather
   than assuming 0, which on the noise slider is the strictest setting. */
const ANY_STEP = { noise_max: NOISE_ANY_STEP };
const anyStep = id => ANY_STEP[id] ?? 0;

/* The water sliders are floors - "dry through at least this much" - so they
   open at "any" on the left like the other floors, and each step to the
   right is one mapped scenario more. The URL carries the amount. */
const RAIN_MM = [0, 15, 30, 45, 60, 75, 90, 105, 120, 135, 150];
const SEA_M = [0, 0.5, 1, 1.5, 2, 2.5, 3, 4, 5, 6];
const FLOOD_FILTERS = [
  ["rain_min", "rain_mm", RAIN_MM],
  ["sea_min", "sea_m", SEA_M],
];

const TRANSIT_COLUMNS = [
  ["dist_s_train_m", "s_train_max"],
  ["dist_metro_m", "metro_max"],
  ["dist_letbane_m", "letbane_max"],
  ["dist_regional_m", "regional_max"],
];

/* URL key -> the columns that can answer it, any one of which will do.

   `parking` is the reason for the plural: the question is whether there is
   somewhere to put the car, and whether the building register happened to
   record that somewhere as a garage or as a carport is not something a buyer
   asked about. It reads the register rather than the sales text, where a
   garage is as often "mulighed for garage" or the one next door.

   It is also the only one of these with a control. The other three have
   always been reachable from a link and nothing else, and still are. */
const BOOLEAN_FILTERS = [
  ["balcony", ["has_balcony"]],
  ["elevator", ["has_elevator"]],
  ["terrace", ["has_terrace"]],
  ["parking", ["has_garage", "has_carport"]],
];

/* Every key the sort accepts. The table's clickable headers are derived from
   this below rather than listed again - two lists that have to agree is the
   thing this whole change is getting rid of. */
const SORTABLE_KEYS = new Set([
  "price", "price_per_area", "housing_area", "lot_area", "rooms", "year_built",
  "days_on_market", "monthly_expense", "dist_s_train_m", "dist_metro_m",
  "dist_letbane_m", "dist_regional_m", "dist_motorway_m", "noise_db",
  "rain_mm", "sea_m",
]);

function matchesFilters(l, p) {
  for (const [key, column, sign] of RANGE_FILTERS) {
    const limit = asNumber(p.get(key));
    if (limit == null) continue;
    const value = asNumber(l[column]);
    // SQL compares NULL to nothing, so a home with no value never matched.
    if (value == null) return false;
    if (sign > 0 ? value < limit : value > limit) return false;
  }

  /* A home passes when the first scenario that wets it is above the floor,
     or when none of them does. A home the grid never covered fails, as it
     would any other range. */
  for (const [key, column] of FLOOD_FILTERS) {
    const floor = asNumber(p.get(key));
    if (floor == null || floor <= 0) continue;
    const value = asNumber(l[column]);
    if (value == null) return false;
    if (value !== 0 && value <= floor) return false;
  }

  /* The public transport ceilings are alternatives, not requirements: a home
     300 m from a Metro is well connected whether or not it is also near an
     S-train. Requiring all of them at once would only ever match the few
     interchanges. One slider sets the same ceiling on every system; the
     per-system parameters override it, so older links keep their meaning. */
  const general = asNumber(p.get("transit_max"));
  const ceilings = TRANSIT_COLUMNS
    .map(([column, key]) => [column, asNumber(p.get(key)) ?? general])
    .filter(([, limit]) => limit != null);
  if (ceilings.length) {
    const near = ceilings.some(([column, limit]) => {
      const d = asNumber(l[column]);
      return d != null && d <= limit;
    });
    if (!near) return false;
  }

  /* A floor on the distance to the edge of the nearest circle, never below
     0 - whatever a link asks for, a home inside a circle stays hidden. A
     home with no distance is one measured against nothing - the layer did not
     arrive - and hiding every home over a missing file would be the wrong
     answer to a filter that is always on. */
  {
    const floor = Math.max(asNumber(p.get("ghetto_min")) ?? 0, 0);
    const d = asNumber(l.dist_ghetto_m);
    if (d != null && d < floor) return false;
  }

  {
    // An empty value here just means the chip list is unset - nothing was
    // deliberately chosen, so it matches everything. That is not the same
    // statement as an empty "ids" below, which is a real, deliberate filter
    // for nothing at all - do not "fix" the two to agree.
    const types = p.getAll("types").filter(v => v !== "");
    if (types.length
        && !types.some(t => typeCovers(t).includes(l.address_type))) return false;
  }

  /* Energy is filtered by step, not by the exact label: A2010, A2015, A2020
     and the older A1 are one green on the scale and one chip in the list, so
     asking for A has to find all of them. */
  const energy = p.getAll("energy").filter(v => v !== "");
  if (energy.length && !energy.includes(energyStep(l.energy_label))) return false;

  for (const [key, columns] of BOOLEAN_FILTERS) {
    if (p.get(key) !== "true") continue;
    // A column the register never answered is null, which is not a yes.
    if (!columns.some(column => l[column] === 1)) return false;
  }

  /* The shortlist sends an empty value when nothing is starred. Falling
     through to "no filter" would show the whole region as your favourites. */
  if (p.has("ids") && !p.getAll("ids").includes(l.case_id)) return false;

  /* Two boxes, because they ask different questions of different text. The
     address box matches one phrase: "Øresunds Alle" is a place, not two
     words that both have to appear somewhere. */
  const q = (p.get("q") || "").trim().toLowerCase();
  if (q) {
    const haystack = [l.address, l.city].filter(Boolean).join(" ").toLowerCase();
    if (!haystack.includes(q)) return false;
  }

  /* Each tag is one phrase to find in the sales text, and every tag has to
     be found: adding one narrows the result, like every other filter here.
     A space inside a tag is part of the phrase - "stor terrasse" is a thing
     somebody is looking for, not two separate requirements.

     Substrings, not words. Danish welds its nouns together, so "kælder" has
     to find a vinkælder, and "swimmingpool" is a single word that splitting
     on spaces would never match.

     l.keywords is attached when search.json arrives; load() will not call in
     here before then. A listing the file has no entry for genuinely has no
     text, and matching it would be inventing one. */
  const tags = p.getAll("kw").map(t => t.trim().toLowerCase()).filter(Boolean);
  if (tags.length) {
    const text = l.keywords || "";
    if (!tags.every(tag => text.includes(tag))) return false;
  }

  return true;
}

/* "ORDER BY col IS NULL, col" - a home with no year built is not a home built
   in year zero, so it sorts last whichever way round the column runs. */
/* Dry in every scenario is stored as 0, and is the driest a home can be. */
const SORT_VALUE = {
  rain_mm: v => v === 0 ? Infinity : v,
  sea_m: v => v === 0 ? Infinity : v,
};

function sortListings(listings, sort, desc) {
  const key = SORTABLE_KEYS.has(sort) ? sort : "price";
  const direction = desc ? -1 : 1;
  const value = l => {
    const v = asNumber(l[key]);
    return v != null && SORT_VALUE[key] ? SORT_VALUE[key](v) : v;
  };
  return listings.slice().sort((x, y) => {
    const a = value(x), b = value(y);
    if (a == null && b == null) return 0;
    if (a == null) return 1;
    if (b == null) return -1;
    if (a === b) return 0;
    return (a - b) * direction;
  });
}

function queryListings(all, p) {
  const matched = all.filter(l => matchesFilters(l, p));
  return {
    total: matched.length,
    listings: sortListings(matched, p.get("sort"), p.get("desc") === "true"),
  };
}

function params() {
  const p = new URLSearchParams();
  const put = (k, v) => { if (v !== "" && v != null) p.set(k, v); };

  for (const id of [
    "price_min", "price_max", "area_min", "area_max",
    "rooms_min", "rooms_max", "year_min", "dom_min", "dom_max", "q",
  ]) put(id, fieldValue(id));

  {
    const v = +document.getElementById("transit_max").value;
    if (v > 0) p.set("transit_max", v);   // 0 on the slider means "no limit"
  }

  {
    // At 0 the slider is where it rests, which is not worth a key.
    const v = +document.getElementById("ghetto_min").value;
    if (v > 0) p.set("ghetto_min", v);
  }

  /* An unset slider is no limit, not step 0. Step 0 is the strictest setting
     there is, and reading a blank as "55 dB" would hide most of the map on
     the strength of a control nobody had touched. */
  const step = document.getElementById("noise_max").value;
  const noise = step === "" ? 0 : NOISE_DB[+step];
  if (noise) p.set("noise_max", noise);

  for (const [key, , steps] of FLOOD_FILTERS) {
    const floor = steps[+document.getElementById(key).value] || 0;
    if (floor) p.set(key, floor);
  }

  /* Guarded, because most of these are link-only: a key with no control is
     not a bug here, it is a filter you can reach by URL and not by clicking. */
  for (const [key] of BOOLEAN_FILTERS) {
    const el = document.getElementById(key);
    if (el && el.checked) p.set(key, "true");
  }

  for (const [key, set] of Object.entries(chosen)) {
    for (const v of set) p.append(key, v);
  }

  p.set("order", document.getElementById("sort").value);
  return p;
}

/* queryListings takes sort and desc as separate parameters. */
function apiParams() {
  const p = params();
  const [sort, dir] = (p.get("order") || "price").split(":");
  p.delete("order");
  p.set("sort", sort);
  if (dir === "desc") p.set("desc", "true");
  return p;
}

/* The sales text of 8,000 homes gzips to more than every other file the site
   serves put together, so it is not in listings.json and is not fetched until
   somebody actually types a keyword - the same bargain the bus routes make.

   What arrives is attached to the listings themselves, which keeps
   matchesFilters a plain synchronous function of a listing and a query
   rather than something that has to await a download mid-filter.

   The promise is what is cached, not the result: two keystrokes 40 ms apart
   must not start two downloads of the same 2 MB. A failure is not cached at
   all, so the next keystroke tries again. */
let keywordFetch;
function ensureKeywords() {
  if (!keywordFetch) {
    keywordFetch = fetchJson("data/search.json").then(text => {
      if (!text) {
        keywordFetch = null;
        return false;
      }
      for (const l of state.all) l.keywords = text[l.case_id] || "";
      state.keywords = true;
      return true;
    });
  }
  return keywordFetch;
}

/* ---------- the keyword box ---------- */

/* Enter and a comma are the two ways people already finish an item in a list
   like this. Tab joins them because it is what the hand does when a word is
   done - but only when there is a word to finish; see keywordKeydown. */
const KEYWORD_COMMIT_KEYS = ["Enter", ",", "Tab"];

/* Lower-cased to match the text it will be searched against, which is
   lower-cased at build time. Trimmed at the ends but not in the middle: the
   space in "stor terrasse" is part of what is being looked for. */
function addKeyword(raw) {
  const tag = String(raw ?? "").trim().toLowerCase();
  if (!tag || chosen.kw.has(tag)) return false;
  chosen.kw.add(tag);
  return true;
}

/* Every way of finishing a keyword ends up here, so a tag made by tapping is
   a tag made by Enter is a tag made by a comma. */
function commitKeyword(raw) {
  const added = addKeyword(raw);
  document.getElementById("kw").value = "";
  renderKeywordTags();
  renderKeywordPending();
  // A duplicate changes nothing, so nothing needs re-filtering.
  if (added) refresh();
  return added;
}

function keywordKeydown(e) {
  const input = document.getElementById("kw");

  if (KEYWORD_COMMIT_KEYS.includes(e.key)) {
    /* Nothing half-typed means there is no tag to make, so the key keeps its
       ordinary job. That matters most for Tab: swallowing it on an empty box
       would leave somebody navigating by keyboard unable to leave the field
       at all. */
    if (!input.value.trim()) return;
    e.preventDefault();
    commitKeyword(input.value);
    return;
  }

  /* Backspace on an already-empty box reaches back for the last tag, the
     usual bargain in a box like this one. With something still typed it is
     an ordinary backspace editing that word. */
  if (e.key === "Backspace" && input.value === "" && chosen.kw.size) {
    e.preventDefault();
    chosen.kw.delete([...chosen.kw].pop());
    renderKeywordTags();
    renderKeywordPending();
    refresh();
  }
}

/* A phone has no Tab, and its keyboard may never report the comma, so the way
   to finish a word cannot be a key at all: it is on the screen, under the box,
   for as long as there is a word to finish. This is what a tag box with
   nothing to autocomplete against usually offers - "Add <the word you typed>"
   - and it doubles on a desktop as a hint that Enter does the same thing. */
function renderKeywordPending() {
  const input = document.getElementById("kw");
  const add = document.getElementById("kw-add");
  const tag = input.value.trim().toLowerCase();

  // Nothing typed, or typed but already a tag: an offer that would do nothing
  // when tapped is worse than no offer at all.
  const offer = tag && !chosen.kw.has(tag);
  add.hidden = !offer;
  if (!offer) { add.innerHTML = ""; return; }

  add.innerHTML =
    `<span class="plus" aria-hidden="true">+</span> Add “${esc(tag)}”`;
  add.onclick = () => {
    commitKeyword(input.value);
    /* Straight back to the box: tapping the offer moved focus out of it, and
       on a phone that closes the keyboard - which is the wrong answer to
       somebody who has just said they want another keyword. */
    input.focus();
  };
}

/* Android's soft keyboards do not say which key was pressed: a keydown while
   the IME is composing reports "Unidentified", so a typed comma cannot be
   caught on the way in the way a hardware one can. It is caught on the way
   out instead - whatever lands in the box, anything before a comma is a
   finished keyword. Enter and Tab still come through keydown, and a phone
   has no Tab at all, which leaves the comma carrying the weight down there.

   Pasting "garage, sauna" goes through this same door, on every platform. */
function keywordInput() {
  const input = document.getElementById("kw");
  if (!input.value.includes(",")) { renderKeywordPending(); return; }

  const parts = input.value.split(",");
  // Whatever follows the last comma has not been finished yet.
  input.value = parts.pop();
  let added = false;
  for (const part of parts) added = addKeyword(part) || added;
  renderKeywordTags();
  renderKeywordPending();
  if (added) refresh();
}

/* The committed tags, under the box they were typed into. The whole chip is
   the remove button: a × on its own is a small target on a phone, and there
   is nothing else a tag could usefully do when clicked. */
function renderKeywordTags() {
  const box = document.getElementById("kw-tags");
  const tags = [...chosen.kw];
  box.hidden = !tags.length;
  box.innerHTML = tags.map(tag =>
    `<button class="tag" data-value="${esc(tag)}"` +
    ` aria-label="Remove keyword ${esc(tag)}" title="Remove this keyword">` +
    `${esc(tag)}<span class="x" aria-hidden="true">&times;</span></button>`
  ).join("");
  box.querySelectorAll(".tag").forEach(b => {
    b.onclick = () => {
      chosen.kw.delete(b.dataset.value);
      renderKeywordTags();
      refresh();
    };
  });
}

let pending;
function refresh() {
  clearTimeout(pending);
  pending = setTimeout(load, 180);
}

async function load() {
  history.replaceState(null, "", "?" + params());
  renderKeywordTags();
  renderKeywordPending();

  const count = document.getElementById("count");

  /* Nothing can be matched against text that has not arrived yet. Filtering
     now would answer "no homes" to a question nobody has been able to ask
     yet, so wait for the file - and say that is what the wait is. */
  if (chosen.kw.size && !state.keywords) {
    count.textContent = "Reading descriptions…";
    if (!await ensureKeywords()) {
      /* Return rather than fall through to explainEmptyResult: it would
         offer to relax the filters, and no filter is what is wrong here. */
      count.textContent = "0 homes";
      state.listings = [];
      drawHouses();
      setStatus("Could not load the descriptions, so keyword search is "
                + "unavailable. Reload the page to try again.");
      return;
    }
  }

  const data = queryListings(state.all, apiParams());

  state.listings = data.listings;
  count.textContent = `${num(data.total)} homes`;

  drawHouses();
  if (!document.getElementById("table-view").hidden) drawTable();

  if (data.total > 0) clearStatus();
  else explainEmptyResult();
}

/* A message that has to outlive the next query. The favorites token being
   refused is the one case: it lands while the first query of the visit is
   still running, and that query ends by clearing the box - which left the
   reader with no star, no button, and no reason for either. */
let stickyStatus = "";

function setStatus(html, { sticky = false } = {}) {
  if (sticky) stickyStatus = html;
  const el = document.getElementById("status");
  el.innerHTML = html;
  el.hidden = false;
}

function clearStatus() {
  if (stickyStatus) return setStatus(stickyStatus);
  document.getElementById("status").hidden = true;
}

/* When nothing matches, work out which single filter is doing the damage by
   asking what the result would be without each one in turn. "No results" on
   its own leaves you to guess which of a dozen controls to loosen. */
function explainEmptyResult() {
  // A failed download already left a truer message on screen than anything
  // this function can work out from an empty array.
  if (state.loadFailed) return;

  const active = activeFilters();
  if (!active.length) {
    setStatus("No homes in the database yet.");
    return;
  }
  setStatus("No homes match. Working out which filter to relax…");

  const results = active.map(f => {
    const p = apiParams();
    f.keys.forEach(k => p.delete(k));
    return { filter: f, total: queryListings(state.all, p).total };
  });

  const helpful = results.filter(r => r.total > 0).sort((a, b) => b.total - a.total);
  if (!helpful.length) {
    setStatus("No homes match, and no single filter explains it — try clearing a few.");
    return;
  }
  setStatus(
    "No homes match. Dropping " +
    helpful.slice(0, 3).map(r =>
      `<button class="relax" data-keys="${r.filter.keys.join(",")}">${r.filter.label}</button>` +
      ` <span class="muted">${num(r.total)}</span>`
    ).join(" · ")
  );
  document.querySelectorAll(".relax").forEach(b => {
    b.onclick = () => { clearKeys(b.dataset.keys.split(",")); load(); };
  });
}

/* ---------- what is currently narrowing the results ---------- */

/* Every filter control, described once, so the summary bar, the empty-state
   diagnosis and the clear buttons all agree on what a filter is called. */
const FILTER_LABELS = [
  { keys: ["price_min", "price_max"], label: "Price", fmt: (a, b) => range(a, b, kr) },
  { keys: ["area_min", "area_max"], label: "Size", fmt: (a, b) => range(a, b, v => num(v) + " m²") },
  { keys: ["rooms_min", "rooms_max"], label: "Rooms", fmt: range },
  { keys: ["year_min"], label: "Built", fmt: a => "from " + a },
  { keys: ["dom_min", "dom_max"], label: "Days listed", fmt: range },
  { keys: ["transit_max"], label: "Public transport", fmt: a => "≤ " + metres(a) },
  { keys: ["ghetto_min"], label: "Ghettos", fmt: a => "≥ " + metres(asNumber(a)) },
  { keys: ["noise_max"], label: "Noise", fmt: a => "≤ " + a + " dB" },
  { keys: ["rain_min"], label: "Rain", fmt: a => "dry to " + a + " mm" },
  { keys: ["sea_min"], label: "Sea rise", fmt: a => "dry to " + a + " m" },
  { keys: ["types"], label: "Type", fmt: (...v) => v.map(t => TYPE_NAMES[t] || t).join(", ") },
  { keys: ["energy"], label: "Energy", fmt: (...v) => v.join(", ") },
  { keys: ["parking"], label: "Garage / carport", fmt: () => "yes" },
  { keys: ["q"], label: "Address", fmt: v => `“${v}”` },
  { keys: ["kw"], label: "Keyword", fmt: (...v) => v.join(", ") },
];

function range(a, b, fmt = String) {
  if (a && b) return `${fmt(a)} – ${fmt(b)}`;
  if (a) return `from ${fmt(a)}`;
  return `up to ${fmt(b)}`;
}

function activeFilters() {
  const p = params();
  return FILTER_LABELS
    .map(f => {
      const values = f.keys.flatMap(k => p.getAll(k));
      if (!values.length) return null;
      const args = f.keys.length > 1 ? f.keys.map(k => p.get(k)) : values;
      return { ...f, text: f.fmt(...args) };
    })
    .filter(Boolean);
}

function clearKeys(keys) {
  for (const key of keys) {
    if (chosen[key]) {
      chosen[key].clear();
      document.querySelectorAll(`#${key} .chip`).forEach(c =>
        c.setAttribute("aria-pressed", "false"));
      continue;
    }
    const el = document.getElementById(key);
    if (!el) continue;
    if (el.type === "checkbox") el.checked = false;
    else if (el.type === "range") { el.value = anyStep(key); el.dispatchEvent(new Event("input")); }
    else el.value = "";
  }
}

/* ---------- houses on the map ---------- */

/* A house, drawn once and reused for every listing: a gable and a body, in a
   single colour. Nothing about a home's price or size is encoded in the mark;
   the one thing that varies it is whether you starred it. */
const HOUSE_SVG =
  `<svg class="house-pin" viewBox="0 0 16 16" width="17" height="17" aria-hidden="true">` +
  `<path d="M8 1.2 15 7v.9h-1.9V15H2.9V7.9H1V7z"/></svg>`;

function pinIcon(favorite = false) {
  return L.divIcon({
    className: favorite ? "house-marker favorite" : "house-marker",
    html: HOUSE_SVG,
    iconSize: [17, 17],
    iconAnchor: [8, 15],
  });
}


const favoriteIds = () => new Set((state.favorites || []).map(f => f.case_id));

// Starred homes sit on top of their neighbours, so a pile of pins cannot bury one.
function paintMarker(m, favorite) {
  m.favorite = favorite;
  m.setIcon(pinIcon(favorite));
  m.setZIndexOffset(favorite ? 1000 : 0);
}

/* Only the markers whose star changed are touched: re-icon eight thousand
   for one click is work you can feel on a phone. */
function paintFavoriteMarkers() {
  if (!state.markers) return;
  const ids = favoriteIds();
  for (const [caseId, m] of state.markers) {
    const on = ids.has(caseId);
    if (m.favorite !== on) paintMarker(m, on);
  }
}

function drawHouses() {
  houses.clearLayers();
  state.markers = new Map();
  const ids = favoriteIds();
  const markers = state.listings.map(l => {
    const m = L.marker([l.lat, l.lon], { icon: pinIcon() });
    if (ids.has(l.case_id)) paintMarker(m, true);
    else m.favorite = false;
    m.bindPopup(() => popupHtml(l), { closeButton: false });
    m.on("click", () => showDetail(l.case_id));
    state.markers.set(l.case_id, m);
    return m;
  });
  houses.addLayers(markers);
}

/* Put the map on one specific house: open its cluster and show its popup, so
   the reader can see which of forty pins the panel is talking about. */
function focusListing(listing) {
  const marker = state.markers && state.markers.get(listing.case_id);
  if (marker && houses.hasLayer(marker)) {
    // Expands whatever cluster is hiding the marker, then opens its popup.
    houses.zoomToShowLayer(marker, () => marker.openPopup());
  } else {
    map.setView([listing.lat, listing.lon], Math.max(map.getZoom(), 15));
  }
}

function popupHtml(l) {
  return `<div class="popup">
    ${l.image_url ? `<img src="${esc(l.image_url)}" alt="">` : ""}
    <div class="p">${kr(l.price)}</div>
    <div class="a">${esc(l.address || "")}, ${esc(l.zip_code || "")} ${esc(l.city || "")}</div>
    <div class="a">${num(l.housing_area)} m² &middot; ${num(l.rooms)} rooms &middot; ${num(l.price_per_area)} kr/m²</div>
  </div>`;
}

/* ---------- systems on the map ---------- */

/* One control per system rather than one per line. Seven S-tog bullets was a
   choice nobody wanted to make: you either want the S-tog network on the map
   or you do not. The lines keep their own colours once drawn - that is what
   the colours are for - but they arrive and leave together. */
const SYSTEMS = [
  { id: "s_train",  label: "S-train",  colour: "#e22226", icon: "train" },
  { id: "metro",    label: "Metro",    colour: "#009cd3", icon: "metro" },
  { id: "regional", label: "Regional", colour: "#7a1128", icon: "train" },
  { id: "letbane",  label: "Letbane",  colour: "#00a0af", icon: "tram" },
];

/* Each system's lines and its station markers share one layer group, so they
   arrive and leave together: a row of dots for a network whose lines are off
   says a station is there without saying what stops at it. */
for (const system of SYSTEMS) state.layerGroups[system.id] = L.layerGroup();

/* Glyphs rather than words, so the four sit in one row and read at a glance. */
const SYSTEM_ICONS = {
  train: '<path d="M10 2c3.9 0 6.4.5 6.4 3v6.6a2.6 2.6 0 0 1-2.6 2.6H6.2a2.6 2.6 0 0 1-2.6-2.6V5c0-2.5 2.5-3 6.4-3M6 5.8v3.4h8V5.8zm.9 5.1a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 0 0 0-2.4m6.2 0a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 0 0 0-2.4"/><path d="m6 15-1.7 2.8h2.2L8 15zm8 0 1.7 2.8h-2.2L12 15z"/>',
  metro: '<circle cx="10" cy="10" r="7.3" fill="none" stroke="currentColor" stroke-width="2.4"/><rect x="1.8" y="8.7" width="16.4" height="2.6" rx="0.6"/>',
  tram: '<path d="M10 2.2c3.3 0 5.5.6 5.5 2.8v7.6a2.4 2.4 0 0 1-2.4 2.4H6.9a2.4 2.4 0 0 1-2.4-2.4V5c0-2.2 2.2-2.8 5.5-2.8M6.6 5.6v3.6h6.8V5.6zM7.2 11a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 0 0 0-2.4m5.6 0a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 0 0 0-2.4"/><path d="M9.3 15.4h1.4v3.1H9.3z"/>',
};

async function loadSystems() {
  const box = document.getElementById("systems");
  if (!box) return;

  for (const system of SYSTEMS) {
    const group = state.layerGroups[system.id];

    const geo = await fetchJson(`data/geo/${system.id}.geojson`);
    if (geo && geo.features) {
      L.geoJSON(geo, {
        style: f => ({
          color: f.properties.colour || system.colour,
          weight: 4,
          opacity: 0.9,
        }),
      }).addTo(group);
    }

    const button = document.createElement("button");
    button.className = "system";
    button.style.setProperty("--system-colour", system.colour);
    button.setAttribute("aria-pressed", "false");
    button.title = `${system.label} lines and stations`;
    button.innerHTML =
      `<svg viewBox="0 0 20 20" aria-hidden="true">${SYSTEM_ICONS[system.icon]}</svg>` +
      `<span>${system.label}</span>`;
    button.addEventListener("click", () => {
      const on = button.getAttribute("aria-pressed") === "true";
      button.setAttribute("aria-pressed", String(!on));
      if (on) map.removeLayer(group); else group.addTo(map);
    });
    box.appendChild(button);
  }
}


/* Miljoestyrelsen's national mapping, as one image of exactly the view box.
   An image rather than polygons because that is all the source will part
   with - and because five flat bands over a whole region compress to less
   than the outlines of them would. */
async function loadNoise() {
  const meta = await fetchJson("data/geo/noise.json");
  if (!meta || !meta.bounds) return;

  // meta.image carries a fingerprint of the picture, so a cached one cannot
  // be stretched over bounds that were written for another.
  L.imageOverlay(`data/geo/${meta.image || "noise.png"}`, meta.bounds, {
    opacity: 0.62,
    pane: "wash",
    className: "wash-overlay",
  }).addTo(noiseLayer);

  // The last step is "any", which is not a band and is not coloured.
  paintSteps(document.getElementById("noise_max"),
             [...meta.legend.map(step => step.colour), null]);

  document.getElementById("noise-legend").innerHTML = washLegend(meta.legend);
}

/* A slider is given the same colours as its wash, in hard steps: it stops on
   bands, so a gradient would promise positions it does not have. `colours`
   has one entry per step; null leaves that step empty, which is how "any"
   is drawn.

   The bands are laid out where the thumb actually goes, which is not where
   equal slices of the track would put them. A range input's thumb travels
   from half its own width in to half its width from the far end, so on the
   noise slider its centres sit at 0, 20, 40, 60, 80 and 100 per cent of
   *that* run - and six equal blocks of the track would have their centres
   at 8.3, 25, 41.7 and so on. Every notch would sit off its own colour, the
   ends worst. So each boundary is drawn halfway between two thumb centres
   instead. */
function paintSteps(input, colours) {
  const steps = colours.length;
  const at = i => `calc(var(--band-thumb) / 2 + (100% - var(--band-thumb))` +
                  ` * ${((i + 0.5) / (steps - 1)).toFixed(5)})`;
  const track = colours.map((colour, i) =>
    `${colour ? esc(colour) : "transparent"} ${i === 0 ? "0" : at(i - 1)} ` +
    `${i === steps - 1 ? "100%" : at(i)}`).join(", ");
  input.style.setProperty("--band-track", track);
}

function washLegend(steps, caption) {
  const ramp = steps.map(step => esc(step.colour)).join(", ");
  return (caption ? `<p class="wash-caption">${esc(caption)}</p>` : "") +
    `<div class="wash-bar" style="--wash-ramp:${ramp}"></div>` +
    `<div class="wash-scale">` +
    /* Ten three-digit labels do not fit the panel's width, so a long scale
       names every other step. The bar still shows all of them. */
    steps.map((step, i) => `<span class="wash-step">${
      steps.length > 9 && i % 2 ? "" : esc(step.label)}</span>`).join("") +
    `</div>`;
}

/* The two water maps, one image each of exactly the view box, like the noise.
   Deepest where water comes first: the smallest rain or sea rise that
   reaches a place is what the colour says. */
async function loadFlood(name, layer) {
  const meta = await fetchJson(`data/geo/${name}.json`);
  if (!meta || !meta.bounds) return;
  L.imageOverlay(`data/geo/${meta.image || name + ".png"}`, meta.bounds, {
    opacity: 0.75,
    pane: "wash",
    className: "wash-overlay",
  }).addTo(layer);
  document.getElementById(`${name}-legend`).innerHTML =
    washLegend(meta.legend, meta.caption);

  /* "any" first and uncoloured, then each scenario in its own colour: the
     step asking for a home dry through 15 mm wears the 15 mm colour. */
  const [key, , steps] = FLOOD_FILTERS.find(([k]) => k === `${name}_min`);
  const colour = new Map(meta.legend.map(step => [step.value, step.colour]));
  paintSteps(document.getElementById(key),
             steps.map(amount => amount ? colour.get(amount) ?? null : null));
}


/* No toggle of their own: a station belongs to a network, and the question
   "is this network on the map" already has a control. Marking the platforms
   of a system whose lines are hidden says something is there without saying
   what stops at it. */
async function loadStations() {
  const stations = await fetchJson("data/stations.json");
  if (!stations) return;
  for (const s of stations) {
    const group = state.layerGroups[s.system];
    if (!group) continue;   // a system with no toggle has nowhere to draw it
    L.marker([s.lat, s.lon], {
      icon: L.divIcon({
        className: "",
        html: `<div class="station-dot" style="width:9px;height:9px"></div>`,
        iconSize: [9, 9],
      }),
      title: s.name,
    }).bindTooltip(`${esc(s.name)} (${esc(s.system).replace("_", "-")})`).addTo(group);
  }
}

/* ---------- designated housing areas ---------- */

/* Straight-line metres, in the same local flat projection as the bus
   distances - accurate to well under a metre at these ranges. */
function distanceM(lat, lon, lat2, lon2) {
  const mx = M_PER_DEG_LAT * Math.cos(lat * Math.PI / 180);
  return Math.hypot((lon2 - lon) * mx, (lat2 - lat) * M_PER_DEG_LAT);
}

/* Each home's distance to the edge of the nearest circle - negative inside
   one - attached to the listing like the keywords are, so matchesFilters
   stays a plain function of a listing. */
function measureAreaDistances(listings, centres) {
  for (const l of listings) {
    let best = null;
    for (const [lat, lon] of centres) {
      const d = distanceM(l.lat, l.lon, lat, lon);
      if (best === null || d < best) best = d;
    }
    l.dist_ghetto_m = best === null ? null : Math.round(best - AREA_RADIUS_M);
  }
}

async function loadHousingAreas() {
  const geo = await fetchJson("data/geo/housing_areas.geojson");
  if (!geo) return;

  const centres = (geo.features || [])
    .filter(f => f.geometry && f.geometry.type === "Point")
    .map(f => [f.geometry.coordinates[1], f.geometry.coordinates[0]]);
  measureAreaDistances(state.all, centres);

  L.geoJSON(geo, {
    // A "nearby" match is fainter and dashed, because it is only a feature
    // named after the estate.
    pointToLayer: (f, latlng) => {
      const approximate = f.properties.precision !== "area";
      return L.circle(latlng, {
        radius: AREA_RADIUS_M,
        color: AREA_STYLE[f.properties.category] || "#9145b8",
        weight: 2,
        opacity: approximate ? 0.75 : 0.95,
        fillOpacity: approximate ? 0.12 : 0.28,
        dashArray: approximate ? "2 4" : null,
      });
    },
    onEachFeature: (f, layer) => {
      const p = f.properties;
      layer.bindPopup(`<div class="popup">
        <div class="area-tag" style="background:${AREA_STYLE[p.category]}">${esc(p.category_label)}</div>
        <div class="p" style="font-size:17px">${esc(p.name)}</div>
        <div class="a">${esc(p.municipality)} &middot; ${num(p.residents)} residents</div>
        <div class="a">${esc(p.category_danish)}, official list of 1 Dec 2025</div>
        <div class="a">${p.precision === "area"
          ? `Location from OpenStreetMap; the circle is ${AREA_RADIUS_M} m round it. The ministry publishes no boundaries.`
          : `Approximate location, taken from &ldquo;${esc(p.matched)}&rdquo; &mdash; a feature named after the estate, not the estate itself.`}</div>
      </div>`);
    },
  }).addTo(areaLayer);
}

/* ---------- proximal bus routes ---------- */

function clearBuses() {
  if (state.busLayer) map.removeLayer(state.busLayer);
  state.busLayer = null;
  const box = document.getElementById("bus-result");
  box.hidden = true;
  box.innerHTML = "";
}

/* Bus routes are shown for the selected house only. Drawing all 222 at once
   is unreadable, and a bare click on the map answers a question nobody asked. */
// Fixed: 500 m is about a six-minute walk, which is the question being asked.
const BUS_RADIUS_M = 500;

const M_PER_DEG_LAT = 111320.0;

/* Distance from a point to a line segment, in metres. Works in a local flat
   projection around the point, accurate to well under a metre over the few
   kilometres this ever measures. A degree of longitude is only about 56% of a
   degree of latitude at Copenhagen's 55.7N, which is what the cosine is for. */
function pointSegmentDistanceM(lat, lon, alat, alon, blat, blon) {
  const mx = M_PER_DEG_LAT * Math.cos(lat * Math.PI / 180);
  const ax = (alon - lon) * mx, ay = (alat - lat) * M_PER_DEG_LAT;
  const bx = (blon - lon) * mx, by = (blat - lat) * M_PER_DEG_LAT;

  const dx = bx - ax, dy = by - ay;
  if (dx === 0 && dy === 0) return Math.hypot(ax, ay);
  // Project the point onto the segment, clamped to its ends.
  const t = Math.max(0, Math.min(1,
    ((0 - ax) * dx + (0 - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(ax + t * dx, ay + t * dy);
}

function routeSegments(feature) {
  const geom = feature.geometry || {};
  const lines = geom.type === "LineString"
    ? [geom.coordinates]
    : (geom.coordinates || []);
  const segments = [];
  for (const line of lines) {
    for (let i = 0; i + 1 < line.length; i++) {
      segments.push([line[i][1], line[i][0], line[i + 1][1], line[i + 1][0]]);
    }
  }
  return segments;
}

/* Every route with a stretch within `radiusM` of a point, nearest first and
   carrying the measured distance, so the map can label "5A - 120 m away". */
function routesNear(routes, lat, lon, radiusM) {
  // Cheap bounding-box reject before doing the real distance maths.
  const deg = radiusM / M_PER_DEG_LAT * 1.5;
  const hits = [];

  for (const feature of (routes.features || [])) {
    let best = null;
    for (const [alat, alon, blat, blon] of routeSegments(feature)) {
      if (Math.min(alat, blat) - deg > lat || Math.max(alat, blat) + deg < lat
          || Math.min(alon, blon) - deg * 1.8 > lon
          || Math.max(alon, blon) + deg * 1.8 < lon) continue;
      const d = pointSegmentDistanceM(lat, lon, alat, alon, blat, blon);
      if (best === null || d < best) best = d;
    }
    if (best !== null && best <= radiusM) {
      // A copy: the collection is fetched once and reused for every home
      // clicked after this one, so the distance must not stick to it.
      hits.push([best, {
        ...feature,
        properties: { ...feature.properties, distance_m: Math.round(best) },
      }]);
    }
  }

  hits.sort((x, y) => x[0] - y[0]);
  return { type: "FeatureCollection", features: hits.map(h => h[1]) };
}

async function showBusesNear(lat, lon) {
  const radius = BUS_RADIUS_M;
  const box = document.getElementById("bus-result");
  box.hidden = false;
  box.innerHTML = `<div class="bus-row">Looking…</div>`;

  // 112 KB gzipped, fetched on the first bus question and kept for the rest.
  if (!state.busRoutes) state.busRoutes = await fetchJson("data/geo/bus.geojson");
  if (!state.busRoutes) {
    box.innerHTML = `<div class="bus-row">Could not load routes.</div>`;
    return;
  }

  const geo = routesNear(state.busRoutes, lat, lon, radius);

  if (state.busLayer) map.removeLayer(state.busLayer);
  state.busLayer = L.geoJSON(geo, {
    style: { color: BUS_YELLOW, weight: 3.5, opacity: 0.95, lineCap: "round" },
  }).addTo(map);

  if (!geo.features.length) {
    box.innerHTML = `<div class="bus-row">No bus routes within ${metres(radius)}.</div>`;
    return;
  }
  box.innerHTML = geo.features.map(f =>
    `<div class="bus-row"><span class="bus-badge">${esc(f.properties.ref)}</span>
     <span>${metres(f.properties.distance_m)}</span></div>`
  ).join("");
}

/* ---------- detail panel ---------- */

function closeDetail() {
  detail.hidden = true;
  state.selected = null;
  clearBuses();
}

const detail = document.getElementById("detail");

/* How far away a station stops being worth naming. Past this it is not a
   station you would use from this house, and printing four of them says the
   home is well connected when it is not. */
const TRANSIT_REACH_M = 5000;

/* Which station you would actually walk to is a question about distance, not
   about which company runs it - so they are listed closest first, and the
   motorway, which is not somewhere you can go, is not among them. */
function proximityRows(l) {
  const rows = [
    { badge: "S", colour: S_TRAIN_RED, name: l.nearest_s_train, dist: l.dist_s_train_m },
    { badge: "M", colour: "#009cd3", name: l.nearest_metro, dist: l.dist_metro_m },
    { badge: "L", colour: "#00a0af", name: l.nearest_letbane, dist: l.dist_letbane_m },
    { badge: "R", colour: "#7a1128", name: l.nearest_regional, dist: l.dist_regional_m },
  ].filter(r => r.dist != null).sort((a, b) => a.dist - b.dist);

  const near = rows.filter(r => r.dist <= TRANSIT_REACH_M);

  if (!near.length) {
    // Measured and far is a different answer from never measured, and the
    // panel should not report the second when it knows the first.
    const why = rows.length
      ? `No station within ${metres(TRANSIT_REACH_M)}.`
      : "Nothing measured yet.";
    return `<div class="prox-row"><span>${why}</span></div>`;
  }

  return near.map(r => `<div class="prox-row">
    <span class="badge" style="background:${r.colour}">${r.badge}</span>
    <span>${esc(r.name || "—")}</span>
    <span class="walk">${metres(r.dist)} &middot; ${walk(r.dist)}</span>
  </div>`).join("");
}

/* The Danish energy scale in its own colours, off Energistyrelsen's own house
   marks: dark green at the top, then green, lime, yellow, gold, orange, red.
   The letter means nothing to anyone who has not memorised the scale; the
   colour is the scale. */
const ENERGY_COLOURS = {
  A: "#14803c", B: "#28b014", C: "#b7ce1b",
  D: "#fbe212", E: "#fdc70d", F: "#f79213", G: "#e30f31",
};
/* The official label prints white letters the whole way down, which works at
   poster size and not at 13px: the three light steps take dark ink instead. */
const ENERGY_ON_LIGHT = new Set(["C", "D", "E"]);

/* A2010, A2015, A2020 and the older A1 are all one step as far as this app is
   concerned - the scale draws them in a single green, and three chips of the
   same colour in a filter list is a distinction without a difference. */
const energyStep = label => (label && label[0] === "A" ? "A" : label);

function energyLabel(label) {
  const step = energyStep(label);
  const colour = ENERGY_COLOURS[step];
  // Off the scale, so there is no chip to draw: what comes back is the raw
  // scraped label, and every caller puts it straight into innerHTML.
  if (!colour) return esc(label || "—");
  const ink = ENERGY_ON_LIGHT.has(step) ? "#16202e" : "#fff";
  return `<span class="energy" style="background:${colour};color:${ink}">${esc(step)}</span>`;
}

// A pin dropped on the exact coordinates, not a search for the street name.
const googleMapsUrl = l =>
  `https://www.google.com/maps/search/?api=1&query=${l.lat},${l.lon}`;

function showDetail(caseId) {
  const l = state.all.find(x => x.case_id === caseId);
  if (!l) return;
  state.selected = l;
  closeFavorites();
  detail.hidden = false;
  detail.innerHTML = `
    <div class="detail-actions">
      ${starButton(l.case_id)}
      <button class="detail-close" id="detail-close">Close</button>
    </div>
    ${l.image_url ? `<img class="detail-img" src="${esc(l.image_url)}" alt="">` : ""}
    <div class="detail-body">
      <p class="detail-price">${kr(l.price)}</p>
      <p class="detail-addr">${esc(l.address || "")}, ${esc(l.zip_code || "")} ${esc(l.city || "")}
        &middot; ${esc(TYPE_NAMES[l.address_type] || l.address_type || "")}</p>
      <dl class="spec">
        <div><dt>Living space</dt><dd>${num(l.housing_area)} m²</dd></div>
        <div><dt>Price per m²</dt><dd>${num(l.price_per_area)} kr</dd></div>
        <div><dt>Lot</dt><dd>${num(l.lot_area)} m²</dd></div>
        <div><dt>Basement</dt><dd>${num(l.basement_area)} m²</dd></div>
        <div><dt>Rooms</dt><dd>${num(l.rooms)}</dd></div>
        <div><dt>Floors</dt><dd>${num(l.floors)}</dd></div>
        <div><dt>Built</dt><dd>${esc(l.year_built || "—")}</dd></div>
        <div><dt>Energy</dt><dd>${energyLabel(l.energy_label)}</dd></div>
        <div><dt>Monthly expense</dt><dd>${num(l.monthly_expense)} kr</dd></div>
        <div><dt>Net mortgage</dt><dd>${num(l.net_mortgage)} kr</dd></div>
        <div><dt>Days listed</dt><dd>${num(l.days_on_market)}</dd></div>
        <div><dt>Price change</dt><dd>${esc(l.price_change_pct ? l.price_change_pct + " %" : "None")}</dd></div>
        <div><dt>To motorway</dt><dd>${metres(l.dist_motorway_m)}</dd></div>
        <div><dt>To nearest ghetto</dt><dd>${l.dist_ghetto_m < 0 ? "Inside" : metres(l.dist_ghetto_m)}</dd></div>
        <div><dt>Traffic noise</dt><dd title="dB Lden from the 2022 national mapping: road, rail and Metro/Letbane, whichever is loudest here">${noiseLabel(l.noise_db)}</dd></div>
        <div><dt>Extreme rain</dt><dd title="The smallest rain scenario, 15 to 150 mm, that puts water within 20 m of the home, in SDFI's hydrological elevation model">${rainLabel(l.rain_mm)}</dd></div>
        <div><dt>Sea rise</dt><dd title="The smallest sea rise, 0.5 to 6 m, that puts water within 20 m of the home, in SDFI's hydrological elevation model">${seaLabel(l.sea_m)}</dd></div>
      </dl>

      <h2 class="eyebrow">Nearest transit</h2>
      <div class="proximity">${proximityRows(l)}</div>
      <p class="detail-desc">Listed by ${esc(l.realtor || "—")}</p>
      <div class="detail-links">
        ${l.case_url ? `<a class="detail-link" href="${esc(l.case_url)}" target="_blank" rel="noopener">Open at the agent</a>` : ""}
        ${l.lat != null ? `<a class="detail-link ghost-link" href="${esc(googleMapsUrl(l))}"
             target="_blank" rel="noopener">Google Maps</a>` : ""}
      </div>
    </div>`;

  document.getElementById("detail-close").onclick = closeDetail;
  if (favoritesOn()) {
    document.getElementById("detail-star").onclick = () => toggleFavorite(l.case_id);
  }

  focusListing(l);
  showBusesNear(l.lat, l.lon);
}

/* ---------- favorites ---------- */

/* Starred homes live in a secret Gist on the owner's GitHub account, so the
   list follows them from the desktop to the phone. Pages cannot store
   anything - it only serves files - so GitHub's API is the backend, called
   from the browser with a token pasted in once per device.

   Having that token is what whitelists a device. Without one there is no star
   and no list, and GitHub is never asked anything. Hiding the star is only
   manners; the token is the lock, since the Gist cannot be read or written
   without it. */

const FAVORITES_FILE = "finddatbolig-favorites.json";
const GITHUB_API = "https://api.github.com";

/* Namespaced: every Pages project on this account is one origin, and so
   shares one localStorage. */
const FAV_TOKEN = "fdb.favorites.token";
const FAV_GIST = "fdb.favorites.gist";
const FAV_LIST = "fdb.favorites.list";
const FAV_UNSAVED = "fdb.favorites.unsaved";

/* Enough to recognise a home in the list and get back to its listing, without
   copying all forty columns into a file meant to be read. */
const FAVORITE_FIELDS = [
  "case_id", "address", "zip_code", "city", "address_type", "price",
  "housing_area", "rooms", "image_url", "case_url", "lat", "lon",
];

function favoriteSnapshot(l, starredAt = new Date().toISOString()) {
  const snapshot = Object.fromEntries(FAVORITE_FIELDS.map(k => [k, l[k] ?? null]));
  snapshot.starred_at = starredAt;
  return snapshot;
}

// Storage can throw outright (private modes, blocked site data).
const stored = key => { try { return localStorage.getItem(key); } catch { return null; } };
const store = (key, value) => {
  try { value == null ? localStorage.removeItem(key) : localStorage.setItem(key, value); }
  catch {}
};

const favoritesOn = () => state.favorites != null;
const isFavorite = caseId =>
  favoritesOn() && state.favorites.some(f => f.case_id === caseId);

async function github(path, token, options = {}) {
  const r = await fetch(GITHUB_API + path, {
    ...options,
    /* GitHub marks its answers cacheable for a minute, which would show this
       device a list another device has already changed. */
    cache: "no-store",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" },
  });
  if (!r.ok) {
    const err = new Error(`GitHub answered ${r.status} for ${path}`);
    err.status = r.status;
    throw err;
  }
  return r.json();
}

/* The Gist is found by its file name rather than handed over by id, so a new
   device needs the token and nothing else. The first device makes it. */
async function findFavoritesGist(token) {
  const PER_PAGE = 100;
  for (let page = 1; ; page++) {
    const gists = await github(`/gists?per_page=${PER_PAGE}&page=${page}`, token);
    const ours = gists.find(g => g.files && g.files[FAVORITES_FILE]);
    if (ours) return ours.id;
    if (gists.length < PER_PAGE) break;
  }
  const made = await github("/gists", token, {
    method: "POST",
    body: JSON.stringify({
      description: "FindDatBolig favorites",
      public: false,
      files: { [FAVORITES_FILE]: { content: "[]" } },
    }),
  });
  return made.id;
}

async function readFavoritesGist(token, id) {
  const gist = await github(`/gists/${id}`, token);
  const file = gist.files && gist.files[FAVORITES_FILE];
  const list = file ? JSON.parse(file.content || "[]") : [];
  return Array.isArray(list) ? list : [];
}

function writeFavoritesGist(token, id, list) {
  return github(`/gists/${id}`, token, {
    method: "PATCH",
    body: JSON.stringify({
      files: { [FAVORITES_FILE]: { content: JSON.stringify(list, null, 2) } },
    }),
  });
}

/* The weekly check. The listings are rebuilt every Monday, so a favorite that
   is no longer among them has been sold or withdrawn, and goes. One that is
   still there takes this week's figures and keeps the day it was starred.

   Only against homes that actually arrived: an empty list means the download
   failed, and pruning against it would throw away every favorite at once. */
function pruneFavorites(list, all) {
  if (!all.length) return list;
  const byId = new Map(all.map(l => [l.case_id, l]));
  return list
    .filter(f => byId.has(f.case_id))
    .map(f => favoriteSnapshot(byId.get(f.case_id), f.starred_at));
}

function keepFavorites(list) {
  state.favorites = list;
  store(FAV_LIST, JSON.stringify(list));
  renderFavorites();
}

/* Called once at startup. The copy this device kept goes on screen straight
   away, and GitHub's answer replaces it when it comes. */
async function startFavorites() {
  const token = stored(FAV_TOKEN);
  if (!token) {
    renderFavorites();
    return;
  }
  let local = [];
  try { local = JSON.parse(stored(FAV_LIST) || "[]"); } catch {}
  keepFavorites(Array.isArray(local) ? local : []);
  try {
    await syncFavorites(token);
  } catch (err) {
    favoritesFailed(err);
  }
}

async function syncFavorites(token) {
  let id = stored(FAV_GIST) || await findFavoritesGist(token);
  let remote;
  try {
    remote = await readFavoritesGist(token, id);
  } catch (err) {
    if (err.status !== 404) throw err;
    // Deleted on GitHub. Find or make another rather than fail on this id forever.
    id = await findFavoritesGist(token);
    remote = await readFavoritesGist(token, id);
  }
  store(FAV_GIST, id);

  /* A change this device could not save last time is newer than anything
     GitHub has. Otherwise GitHub is the list, since another device may have
     changed it since. */
  const unsaved = Boolean(stored(FAV_UNSAVED));
  const list = pruneFavorites(unsaved ? state.favorites : remote, state.all);
  keepFavorites(list);
  if (unsaved || JSON.stringify(list) !== JSON.stringify(remote)) await saveFavorites();
}

/* Saves run one after another, and each writes whatever the list is by the
   time it runs - so a save that a newer one has overtaken has nothing left to
   do. The unsaved mark is set before the write and cleared only by the save
   that wrote the newest list, so closing the page mid-save still leaves a
   mark for next time. */
let favoritesSaving = Promise.resolve();
let favoritesVersion = 0;

function saveFavorites() {
  const version = ++favoritesVersion;
  store(FAV_UNSAVED, "1");
  favoritesSaving = favoritesSaving.then(async () => {
    if (version !== favoritesVersion) return;
    const token = stored(FAV_TOKEN), id = stored(FAV_GIST);
    if (!token || !id || !favoritesOn()) return;
    try {
      await writeFavoritesGist(token, id, state.favorites);
      if (version === favoritesVersion) store(FAV_UNSAVED, null);
    } catch (err) {
      favoritesFailed(err, "Could not save your favorites to GitHub. This device "
                           + "kept them and will save them next time.");
    }
  });
  return favoritesSaving;
}

function favoritesFailed(err, message) {
  if (err.status === 401) {
    // Revoked or expired: this device is no longer on the list.
    turnOffFavorites();
    setStatus("GitHub no longer accepts this device's token, so favorites are "
              + "off here. Open the page with #favorites-setup and paste a new "
              + "classic token with the gist scope.", { sticky: true });
    return;
  }
  console.warn("favorites:", err);
  if (message) setStatus(message);
}

function toggleFavorite(caseId) {
  if (!favoritesOn()) return Promise.resolve();
  if (isFavorite(caseId)) {
    keepFavorites(state.favorites.filter(f => f.case_id !== caseId));
  } else {
    const l = state.all.find(x => x.case_id === caseId);
    if (!l) return Promise.resolve();
    keepFavorites([...state.favorites, favoriteSnapshot(l)]);
  }
  return saveFavorites();
}

/* Checks the token by using it: finding or making the Gist is the first thing
   it has to be able to do, so a token that cannot is refused before it is
   kept. */
async function setupFavorites(raw) {
  const token = String(raw ?? "").trim();
  if (!token) return { ok: false, message: "Paste a token first." };
  let id;
  try {
    id = await findFavoritesGist(token);
  } catch (err) {
    return {
      ok: false,
      message: err.status === 401 || err.status === 403 || err.status === 404
        ? "GitHub did not accept that token for Gists. It has to be a classic "
          + "token with the gist scope; a fine-grained token cannot use Gists."
        : "Could not reach GitHub. Try again.",
    };
  }
  store(FAV_TOKEN, token);
  store(FAV_GIST, id);
  stickyStatus = "";
  clearStatus();
  await startFavorites();
  return { ok: true, message: "Open a home and press the star to save it." };
}

function turnOffFavorites() {
  stickyStatus = "";
  for (const key of [FAV_TOKEN, FAV_GIST, FAV_LIST, FAV_UNSAVED]) store(key, null);
  state.favorites = null;
  closeFavorites();
  renderFavorites();
}

const STAR_SVG =
  `<svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true">` +
  `<path d="M12 2.8l2.8 5.9 6.4.8-4.7 4.4 1.2 6.4L12 17.2l-5.7 3.1 1.2-6.4-4.7-4.4 6.4-.8z"/></svg>`;

function starButton(caseId) {
  if (!favoritesOn()) return "";
  const on = isFavorite(caseId);
  return `<button class="detail-star" id="detail-star" aria-pressed="${on}"
            title="${on ? "Remove from favorites" : "Save to favorites"}"
            aria-label="Favorite">${STAR_SVG}</button>`;
}

/* Everything that shows the list follows it from here: the button with its
   count, the star of the home that is open, and the list if it is open. */
function renderFavorites() {
  const on = favoritesOn();
  const button = document.getElementById("view-favorites");
  button.hidden = !on;
  if (on) {
    const n = state.favorites.length;
    button.innerHTML = `Favorites${n ? ` <span class="n">${n}</span>` : ""}`;
  }

  const star = document.getElementById("detail-star");
  if (star && state.selected) {
    const pressed = isFavorite(state.selected.case_id);
    star.setAttribute("aria-pressed", String(pressed));
    star.title = pressed ? "Remove from favorites" : "Save to favorites";
  }

  paintFavoriteMarkers();
  if (!document.getElementById("favorites").hidden) renderFavoritesList();
}

function renderFavoritesList() {
  const panel = document.getElementById("favorites");
  // Newest first: the one just starred is the one being looked for.
  const items = [...(state.favorites || [])].reverse().map(f => `
    <li class="fav" data-id="${esc(f.case_id)}">
      ${f.image_url ? `<img class="fav-img" src="${esc(f.image_url)}" alt="">`
                    : `<div class="fav-img"></div>`}
      <div>
        <p class="fav-price">${kr(f.price)}</p>
        <p class="fav-addr">${esc(f.address || "")}, ${esc(f.zip_code || "")} ${esc(f.city || "")}</p>
        <p class="fav-addr">${num(f.housing_area)} m² &middot; ${num(f.rooms)} rooms</p>
        <div class="fav-actions">
          ${f.case_url ? `<a href="${esc(f.case_url)}" target="_blank" rel="noopener">Open at the agent</a>` : ""}
          <button class="fav-remove" data-id="${esc(f.case_id)}">Remove</button>
        </div>
      </div>
    </li>`).join("");

  panel.innerHTML = `
    <div class="detail-actions">
      <button class="detail-close" id="favorites-close">Close</button>
    </div>
    <div class="detail-body">
      <h2 class="eyebrow fav-title">Favorites</h2>
      ${items ? `<ul class="fav-list">${items}</ul>`
              : `<p class="fav-empty">Nothing starred yet. Open a home and press the star to keep it here.</p>`}
    </div>`;

  document.getElementById("favorites-close").onclick = closeFavorites;
  panel.querySelectorAll(".fav").forEach(li => {
    li.onclick = e => {
      // The link and the remove button do their own thing, not open the home.
      if (e.target.closest("a, button")) return;
      showDetail(li.dataset.id);
    };
  });
  panel.querySelectorAll(".fav-remove").forEach(b => {
    b.onclick = () => toggleFavorite(b.dataset.id);
  });
}

/* The list takes the place a home's panel does, so one replaces the other.
   Stacked, pressing Favorites with a home open opened the list underneath it,
   and nothing visibly happened. */
function openFavorites() {
  if (!favoritesOn()) return;
  if (!detail.hidden) closeDetail();
  document.getElementById("favorites").hidden = false;
  document.getElementById("view-favorites").classList.add("active");
  renderFavoritesList();
}

function closeFavorites() {
  document.getElementById("favorites").hidden = true;
  document.getElementById("view-favorites").classList.remove("active");
}

function openFavoritesSetup() {
  const on = favoritesOn();
  document.getElementById("fav-setup").hidden = false;
  document.getElementById("fav-setup-off").hidden = on;
  document.getElementById("fav-setup-on").hidden = !on;
  document.getElementById("fav-setup-msg").textContent = "";
  if (!on) document.getElementById("fav-token").focus();
}

function closeFavoritesSetup() {
  document.getElementById("fav-setup").hidden = true;
  document.getElementById("fav-token").value = "";
}

/* The only way in: nothing on the page links here, so a visitor never sees a
   box asking for a token they could not have. */
function favoritesHashChanged() {
  if (location.hash === "#favorites-setup") openFavoritesSetup();
}

function wireFavorites() {
  document.getElementById("view-favorites").onclick = () =>
    document.getElementById("favorites").hidden ? openFavorites() : closeFavorites();

  const msg = document.getElementById("fav-setup-msg");
  document.getElementById("fav-setup-form").onsubmit = async e => {
    e.preventDefault();
    msg.textContent = "Checking with GitHub…";
    const result = await setupFavorites(document.getElementById("fav-token").value);
    msg.textContent = result.message;
    if (result.ok) {
      document.getElementById("fav-token").value = "";
      document.getElementById("fav-setup-off").hidden = true;
      document.getElementById("fav-setup-on").hidden = false;
    }
  };
  document.getElementById("fav-turn-off").onclick = () => {
    turnOffFavorites();
    openFavoritesSetup();
    msg.textContent = "Favorites are off for this device. The Gist is still on GitHub.";
  };
  document.getElementById("fav-setup-close").onclick = closeFavoritesSetup;
  // A click on the dimmed page around the box, not on the box.
  document.getElementById("fav-setup").onclick = e => {
    if (e.target.id === "fav-setup") closeFavoritesSetup();
  };

  window.addEventListener("hashchange", favoritesHashChanged);
  favoritesHashChanged();
}

/* ---------- table view ---------- */

const COLUMNS = [
  ["address", "Address", false],
  ["city", "Town", false],
  ["price", "Price", true, kr],
  ["price_per_area", "kr/m²", true, num],
  ["housing_area", "m²", true, num],
  ["lot_area", "Lot", true, num],
  ["rooms", "Rooms", true, num],
  ["year_built", "Built", true, v => v || "—"],
  ["energy_label", "Energy", false, energyStep],
  ["dist_s_train_m", "S-train", true, metres],
  ["dist_metro_m", "Metro", true, metres],
  ["dist_letbane_m", "Letbane", true, metres],
  ["dist_regional_m", "Regional", true, metres],
  ["noise_db", "Noise", true, noiseBand],
  ["rain_mm", "Rain", true, rainShort],
  ["sea_m", "Sea", true, seaShort],
  ["days_on_market", "Days", true, num],
];

/* Which headers are clickable: the sortable keys that are actually columns.
   The rest stay plain rather than looking clickable and doing nothing. */
const SORTABLE_COLUMNS = new Set(
  COLUMNS.map(c => c[0]).filter(key => SORTABLE_KEYS.has(key))
);

/* Clicking a header sorts by it, and clicking again reverses. The sort runs
   over every match, so it orders the whole result set and not just
   the rows already drawn - and the dropdown follows along, because two
   controls disagreeing about the sort is worse than one. */
function sortByColumn(key) {
  const select = document.getElementById("sort");
  const asc = key, desc = key + ":desc";
  const has = v => [...select.options].some(o => o.value === v);
  let next;
  if (select.value === asc && has(desc)) next = desc;
  else if (select.value === desc && has(asc)) next = asc;
  else next = has(asc) ? asc : desc;

  if (!has(next)) {
    // Not every column has an option; add one so the dropdown stays honest.
    const label = COLUMNS.find(c => c[0] === key)[1];
    select.add(new Option(label + (next.endsWith(":desc") ? ", high to low" : ", low to high"), next));
  }
  select.value = next;
  load();
}

function drawTable() {
  const current = document.getElementById("sort").value.split(":");
  const head = COLUMNS.map(([key, label]) => {
    if (!SORTABLE_COLUMNS.has(key)) return `<th>${label}</th>`;
    const on = current[0] === key;
    const arrow = on ? (current[1] === "desc" ? " ▾" : " ▴") : "";
    return `<th class="sortable${on ? " on" : ""}" data-sort="${key}"
             title="Sort by ${label}">${label}${arrow}</th>`;
  }).join("");
  const rows = state.listings.map(l =>
    `<tr data-id="${esc(l.case_id)}">` +
    /* Every formatter in COLUMNS returns text and never markup - the energy
       column uses energyStep, not energyLabel - so the whole cell is data. */
    COLUMNS.map(([key, , isNum, fmt]) =>
      `<td class="${isNum ? "num" : ""}">${esc(fmt ? fmt(l[key]) : (l[key] ?? "—"))}</td>`
    ).join("") + "</tr>"
  ).join("");
  const view = document.getElementById("table-view");
  view.innerHTML = `<table><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table>`;

  view.querySelectorAll("tbody tr").forEach(tr => {
    tr.onclick = () => showDetail(tr.dataset.id);
  });
  view.querySelectorAll("th.sortable").forEach(th => {
    th.onclick = () => sortByColumn(th.dataset.sort);
  });
}

/* ---------- wiring ---------- */

async function init() {
  const loaded = await fetchJson("data/meta.json");
  const homes = await fetchJson("data/listings.json");
  state.all = homes || [];
  const meta = loaded || { bounds: {}, types: [], energy: [] };

  /* An empty page after a failed download looks exactly like an empty
     database, and saying the database is empty would be a lie about 7,000
     homes. Say which file did not arrive instead. */
  if (!homes || !loaded) {
    state.loadFailed = true;
    setStatus(!homes
      ? "Could not load the homes. Reload the page to try again."
      : "Could not load the filters. Reload the page to try again.");
  }

  /* Not awaited: GitHub answering slowly is no reason to hold up the map. It
     runs after the homes arrive because the weekly check is made against
     them. */
  wireFavorites();
  startFavorites();

  /* The build writes one rectangle of the country and nothing outside it, so
     the map opens on that rectangle: no panning out to a coastline with no
     homes on it, no lines running off to Jutland. */
  if (meta.view_bbox) {
    const [south, west, north, east] = meta.view_bbox;
    map.fitBounds([[south, west], [north, east]]);
  }

  document.getElementById("brand-sub").textContent =
    `${num(meta.bounds.total)} homes · scraped ${(meta.bounds.updated_at || "").slice(0, 10)}`;

  /* One chip per group, counting every type it stands for - an Apartment
     chip that left the villa flats out of its own total would be counting
     something other than what it selects. */
  const typeCounts = Object.fromEntries(meta.types.map(t => [t.value, t.count]));
  buildChips("types", TYPE_GROUPS
    .map(g => ({
      value: g.value,
      label: TYPE_NAMES[g.value] || g.value,
      count: g.covers.reduce((n, t) => n + (typeCounts[t] || 0), 0),
    }))
    .filter(chip => chip.count > 0));
  buildChips("energy", meta.energy.map(e => ({ value: e, label: e })));

  for (const el of document.querySelectorAll("#filters input, #filters select")) {
    /* The keyword box refreshes when a tag is finished, not on every
       keystroke: half a typed word changes no filter, so re-running the
       query and redrawing seven thousand markers to arrive at the same list
       is work for nothing - and on a phone it is work you can feel. */
    if (el.id !== "kw") el.addEventListener("input", refresh);
  }

  for (const id of GROUPED_FIELDS) {
    const input = document.getElementById(id);
    input.addEventListener("input", () => regroup(input));
  }

  {
    const kw = document.getElementById("kw");
    kw.addEventListener("keydown", keywordKeydown);
    kw.addEventListener("input", keywordInput);
  }

  {
    const input = document.getElementById("transit_max");
    const out = document.getElementById("transit_max_out");
    const sync = () => {
      out.textContent = +input.value === 0 ? "any" : "≤ " + metres(+input.value);
    };
    input.addEventListener("input", sync);
    sync();
  }

  {
    const input = document.getElementById("ghetto_min");
    const out = document.getElementById("ghetto_min_out");
    const sync = () => { out.textContent = "≥ " + metres(+input.value); };
    input.addEventListener("input", sync);
    sync();
  }

  {
    // The label already says dB, so the value is just the number.
    const input = document.getElementById("noise_max");
    const out = document.getElementById("noise_max_out");
    const sync = () => { out.textContent = NOISE_DB[+input.value] || "any"; };
    input.addEventListener("input", sync);
    sync();
  }

  for (const [key, , steps] of FLOOD_FILTERS) {
    const input = document.getElementById(key);
    const out = document.getElementById(`${key}_out`);
    const sync = () => { out.textContent = steps[+input.value] || "any"; };
    input.addEventListener("input", sync);
    sync();
  }

  document.getElementById("reset").onclick = () => {
    document.querySelectorAll("#filters input").forEach(i => {
      if (i.type === "checkbox") i.checked = false;
      else if (i.type === "range") i.value = anyStep(i.id);
      else i.value = "";
    });
    Object.values(chosen).forEach(s => s.clear());
    document.querySelectorAll(".chip").forEach(c => c.setAttribute("aria-pressed", "false"));
    // Each slider names its own resting place; not every one of them is "any".
    document.querySelectorAll(".slider input").forEach(i => i.dispatchEvent(new Event("input")));
    load();
  };

  document.getElementById("sort").addEventListener("change", load);


  // Radios: only the one being chosen fires, so it says which.
  for (const [name] of WASHES) {
    document.getElementById(`layer-${name}`).onchange = () => showWash(name);
  }
  document.getElementById("layer-none").onchange = () => showWash(null);
  document.getElementById("layer-areas").onchange = e => {
    e.target.checked ? areaLayer.addTo(map) : map.removeLayer(areaLayer);
  };

  /* Below this width the table is gone and the filters are a sheet over the
     map rather than a column beside it. Two controls have to know that, and
     asking the same query in both keeps them from drifting apart from the
     stylesheet - and from each other. */
  const narrow = window.matchMedia("(max-width: 860px)");

  const tableBtn = document.getElementById("view-table");
  const backdrop = document.getElementById("table-backdrop");
  const closeBtn = document.getElementById("table-close");
  /* The table is a panel laid over the map rather than a second view of the
     site: the map stays where it was, showing round the edges, and clicking
     that margin is one of the two ways back to it. The map's own floating
     controls would sit on top of the panel, so they go away while it is up. */
  const setTableView = on => {
    for (const id of ["table-view", "table-backdrop", "table-close", "sort"]) {
      document.getElementById(id).hidden = !on;
    }
    document.body.classList.toggle("table-open", on);
    tableBtn.classList.toggle("active", on);
    if (on) drawTable();
  };
  tableBtn.onclick = () => setTableView(true);
  closeBtn.onclick = () => setTableView(false);
  backdrop.onclick = () => setTableView(false);
  /* Rotating a phone, or dragging a window narrow, takes both of those
     buttons off the screen. Leaving the table up would leave nothing to
     press, so the map comes back with them. */
  narrow.addEventListener("change", e => { if (e.matches) setTableView(false); });

  document.addEventListener("keydown", e => {
    // Never steal a key from someone typing in a filter box.
    const typing = /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName);

    // One thing at a time, from whatever is on top.
    if (e.key === "Escape") {
      if (!document.getElementById("fav-setup").hidden) closeFavoritesSetup();
      else if (!document.getElementById("table-view").hidden) setTableView(false);
      else if (!detail.hidden) closeDetail();
      else closeFavorites();
      return;
    }
    if (typing || e.metaKey || e.ctrlKey || e.altKey) return;

    if (e.key === "/") {
      e.preventDefault();
      document.getElementById("q").focus();
    }
  });

  /* Wide, the layer panel is simply on screen and this button is not, so
     nothing here ever runs. Narrow, the panel is too wide to share the top of
     the map with the filter chips, so it waits behind the button instead. */
  const layers = document.getElementById("layers");
  const layersToggle = document.getElementById("layers-toggle");
  const setLayersOpen = on => {
    layers.classList.toggle("open", on);
    document.body.classList.toggle("layers-open", on);
    layersToggle.setAttribute("aria-expanded", String(on));
  };
  layersToggle.onclick = () => setLayersOpen(!layers.classList.contains("open"));

  /* Open, it covers the top of the map - so the map is the thing you are
     trying to get back to, and tapping it should be the way out. Clicks on
     the panel's own controls and on the button that opened it are not
     "somewhere else"; the button already toggles, and closing here too would
     immediately reopen it. Wide, `.open` is never set and this does nothing. */
  document.addEventListener("click", e => {
    if (!layers.classList.contains("open")) return;
    if (layers.contains(e.target) || layersToggle.contains(e.target)) return;
    setLayersOpen(false);
  });

  const filters = document.getElementById("filters");
  document.getElementById("filters-toggle").onclick = () => {
    filters.classList.toggle("open");
    /* The sheet covers the whole screen, popover included. Leaving it open
       underneath means closing the sheet uncovers a dropdown nobody asked for. */
    setLayersOpen(false);
  };

  const collapse = document.getElementById("collapse");
  const reopen = document.getElementById("reopen");
  const setCollapsed = on => {
    document.body.classList.toggle("filters-collapsed", on);
    collapse.setAttribute("aria-expanded", String(!on));
    reopen.hidden = !on;
    try { localStorage.setItem("filtersCollapsed", on ? "1" : ""); } catch {}
    // Leaflet sizes its canvas to the container, which just changed width.
    setTimeout(() => map.invalidateSize(), 220);
  };
  /* The same button closes the filters on both layouts, but they close
     differently: a sheet slides away, while a column collapses its grid track
     and hands its space to the map. Collapsing the track on a narrow screen
     would also reveal the "Filters" button that belongs to that layout, on
     top of the one the narrow layout already has. */
  collapse.onclick = () =>
    narrow.matches ? filters.classList.remove("open") : setCollapsed(true);
  reopen.onclick = () => setCollapsed(false);
  try {
    /* Collapsing is the wide layout's idea - it hands a grid track back to
       the map, and leaves "reopen" as the way in. The narrow layout has no
       track to hand over and no reopen button, and its sheet already starts
       closed, so restoring the collapse there would hide the filters for
       good. */
    if (!narrow.matches && localStorage.getItem("filtersCollapsed")) setCollapsed(true);
  } catch {}

  await Promise.all([loadSystems(), loadStations(), loadHousingAreas(),
                     loadNoise(), loadFlood("rain", rainLayer),
                     loadFlood("sea", seaLayer)]);
  restoreFromUrl();
  load();
}

function buildChips(containerId, items) {
  const box = document.getElementById(containerId);
  for (const item of items) {
    const b = document.createElement("button");
    b.className = "chip";
    b.setAttribute("aria-pressed", "false");
    b.innerHTML = `${esc(item.label)}${item.count ? `<span class="n">${esc(item.count)}</span>` : ""}`;
    b.onclick = () => {
      const on = b.getAttribute("aria-pressed") === "true";
      b.setAttribute("aria-pressed", String(!on));
      const set = chosen[containerId];
      on ? set.delete(item.value) : set.add(item.value);
      refresh();
    };
    b.dataset.value = item.value;
    box.appendChild(b);
  }
}

/* Links made before the four transit sliders became one still name a system
   apiece. The loosest of them is what the single slider would have asked for,
   so that is what it is set to. */
const LEGACY_TRANSIT = ["s_train_max", "metro_max", "letbane_max", "regional_max"];

function restoreFromUrl() {
  const p = new URLSearchParams(location.search);

  if (!p.has("transit_max")) {
    const old = LEGACY_TRANSIT.map(k => +p.get(k)).filter(v => v > 0);
    if (old.length) p.set("transit_max", Math.max(...old));
  }
  LEGACY_TRANSIT.forEach(k => p.delete(k));

  /* The link carries dB and the control counts bands, so the one has to be
     turned back into the other before the generic restore below sets it. A
     figure that is not a band falls back to no limit: step 0 is the
     strictest setting there is, and a parameter nobody can read should not
     quietly apply it. */
  if (p.has("noise_max")) {
    const step = NOISE_DB.indexOf(+p.get("noise_max"));
    p.set("noise_max", String(step < 0 ? NOISE_ANY_STEP : step));
  }

  /* The same for the water floors, which the link carries as an amount. */
  for (const [key, , steps] of FLOOD_FILTERS) {
    if (!p.has(key)) continue;
    const step = steps.indexOf(+p.get(key));
    p.set(key, String(step < 0 ? 0 : step));
  }

  /* Tags arrive as repeated parameters and go in through the same door a
     typed one does, so a hand-edited ?kw=GARAGE cannot seed a tag that is
     displayed differently from the way it is matched. */
  for (const value of p.getAll("kw")) addKeyword(value);
  p.delete("kw");

  const sortSelect = document.getElementById("sort");
  // `sort` and `desc` are the older, split form of the same thing, still
  // sitting in any bookmark or history entry made before the change.
  const order =
    p.get("order") ||
    (p.get("sort") ? p.get("sort") + (p.get("desc") ? ":desc" : "") : null);
  // Only accept an order the select actually offers; anything else would
  // leave it blank and the next query would sort by nothing.
  if (order && [...sortSelect.options].some(o => o.value === order)) {
    sortSelect.value = order;
  }

  for (const [key, value] of p) {
    if (key === "order" || key === "sort" || key === "desc") continue;
    if (chosen[key]) {
      chosen[key].add(value);
      const chip = document.querySelector(`#${key} .chip[data-value="${CSS.escape(value)}"]`);
      if (chip) chip.setAttribute("aria-pressed", "true");
      continue;
    }
    const el = document.getElementById(key);
    if (!el) continue;
    if (el.type === "checkbox") el.checked = value === "true";
    else el.value = value;
    el.dispatchEvent(new Event("input"));
  }
}

init();
