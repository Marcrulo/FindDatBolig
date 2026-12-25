/* FindDatBolig - map, filters and the commute from each home. */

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
const minutes = m => m == null ? "—" : m < 60 ? m + " min"
  : Math.floor(m / 60) + " h" + (m % 60 ? " " + (m % 60) + " min" : "");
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
  "terraced house": "Townhouse",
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

// The S-tog roundel is red, whatever colour an individual line happens to be.
const S_TRAIN_RED = "#e22226";

const state = {
  lines: {},          // ref -> {layer, colour, on}
  layerGroups: {},    // ref -> L.LayerGroup
  all: [],            // every listing, loaded once at startup
  listings: [],
  markers: null,      // case_id -> L.Marker, for selecting from the table
  selected: null,     // the listing whose detail panel is open
  keywords: false,    // has the sales text been fetched and attached?
  loadFailed: false,  // a data file did not arrive; do not blame the database
  favorites: null,    // starred homes; null on a device that is not whitelisted
  material: {},       // a favorite's sales-material links, by case_id
  commute: null,      // meta.commute: the workplaces and when the times are for
  build: "",          // meta.build: which build the data files belong to
  commuteMode: "transit",   // how the commute is shown: transit, car or bike
  view: "marcus",     // whose view: see VIEWS
};

/* Esri's canvas has no tiles past z16, but a street at z16 is still a street
   seen from too far up to tell which house is which. Two levels of upscaled
   tiles are blurry and worth it. */
const MAX_ZOOM = 18;
const MAX_TILE_ZOOM = 16;

const map = L.map("map", { zoomControl: false, maxZoom: MAX_ZOOM })
  .setView([55.70, 12.45], 11);
// No "Leaflet" badge; only the credits the tiles' terms require are left.
map.attributionControl.setPrefix(false);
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
  attribution: "Esri &copy; OpenStreetMap",
  maxZoom: MAX_ZOOM,
  maxNativeZoom: MAX_TILE_ZOOM,
}).addTo(map);
// Street and place names ride above the route lines so they stay readable.
L.tileLayer(`${ESRI}/World_Light_Gray_Reference/MapServer/tile/{z}/{y}/{x}`, {
  maxZoom: MAX_ZOOM,
  maxNativeZoom: MAX_TILE_ZOOM,
  pane: "shadowPane",
}).addTo(map);

// From this zoom in every home is a pin of its own.
const UNCLUSTERED_ZOOM = 15;

const houses = L.markerClusterGroup({
  maxClusterRadius: 45,
  disableClusteringAtZoom: UNCLUSTERED_ZOOM,
  chunkedLoading: true,
  // The hull drawn around a cluster on hover obscures the streets underneath.
  showCoverageOnHover: false,
  iconCreateFunction(cluster) {
    const n = cluster.getChildCount();
    // Green when any home inside it, however deeply nested, is new.
    const fresh = cluster.getAllChildMarkers().some(m => m.fresh);
    // Grow the disc with the count, but slowly - a cluster of 900 should not
    // swallow the map.
    const size = n < 10 ? 32 : n < 100 ? 38 : n < 1000 ? 46 : 54;
    return L.divIcon({
      html: `<div class="cluster-disc${fresh ? " new" : ""}" style="width:${size}px;height:${size}px">${n}</div>`,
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

   Strictest first and the loudest band, over 75, at the far right, so
   dragging right always loosens. Every home is at or under that band, so it
   sets no limit and puts no key in the URL. */
const NOISE_DB = [55, 60, 65, 70, 75, 80];
const NOISE_TOP_STEP = NOISE_DB.length - 1;

/* The commute ceiling, in minutes. The slider rests here, and unlike the
   noise slider's far end this one does filter: see apiParams. */
const COMMUTE_MAX_MIN = 90;

/* Where each slider rests. 0 for most of them, but noise and the commute
   rest at the far right - so anything that resets a slider asks here rather
   than assuming 0, which on those two is the strictest setting. */
const REST_STEP = { noise_max: NOISE_TOP_STEP, commute_max: COMMUTE_MAX_MIN };
const anyStep = id => REST_STEP[id] ?? 0;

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

  /* The commute has to work to every workplace, not just one of them. A
     home with no way there by the deadline has no time to hold against the
     limit, and fails. Before `fdb commute` has ever been run there are no
     times at all, and the filter stands aside rather than hide everything. */
  {
    const limit = asNumber(p.get("commute_max"));
    const places = (state.commute && state.commute.date && state.commute.workplaces) || [];
    if (limit != null && !places.every(w => {
      const min = asNumber(l[w.column]);
      return min != null && min <= limit;
    })) return false;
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

  {
    // At rest it is not worth a key; apiParams puts the limit back. A blank
    // is at rest too, not 0 minutes, which would hide every home there is.
    const v = document.getElementById("commute_max").value;
    if (v !== "" && +v < COMMUTE_MAX_MIN) p.set("commute_max", +v);
  }

  /* An unset slider is no limit, not step 0. Step 0 is the strictest setting
     there is, and reading a blank as "55 dB" would hide most of the map on
     the strength of a control nobody had touched. */
  const step = document.getElementById("noise_max").value;
  if (step !== "" && +step !== NOISE_TOP_STEP) p.set("noise_max", NOISE_DB[+step]);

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
  const p = forView(params());
  /* The commute slider at rest still asks for an hour and a half at most,
     but says so here rather than in the URL or as a chip that clearing
     would only put back. Not in a view that hides the commute. */
  if (!currentView().hides.includes("commute_max") && !p.has("commute_max")) {
    p.set("commute_max", COMMUTE_MAX_MIN);
  }
  const [sort, dir] = (p.get("order") || "price").split(":");
  p.delete("order");
  p.set("sort", sort);
  if (dir === "desc") p.set("desc", "true");
  return p;
}

/* The sales text of 8,000 homes gzips to more than every other file the site
   serves put together, so it is not in listings.json and is not fetched until
   somebody actually types a keyword - the same bargain the journeys make.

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
  { keys: ["commute_max"], label: "Commute", fmt: a => "≤ " + minutes(asNumber(a)) },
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
  const p = forView(params());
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

/* New: on the market for two days or fewer. */
const NEW_DAYS = 2;
const isNew = l => {
  const d = asNumber(l.days_on_market);
  return d !== null && d <= NEW_DAYS;
};

function pinIcon(favorite = false, fresh = false) {
  return L.divIcon({
    className: "house-marker" + (favorite ? " favorite" : "") + (fresh ? " new" : ""),
    html: HOUSE_SVG,
    iconSize: [17, 17],
    iconAnchor: [8, 15],
  });
}


const favoriteIds = () => new Set((state.favorites || []).map(f => f.case_id));

// Starred homes sit on top of their neighbours, so a pile of pins cannot bury one.
function paintMarker(m, favorite) {
  m.favorite = favorite;
  m.setIcon(pinIcon(favorite, m.fresh));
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
    const fresh = isNew(l);
    const m = L.marker([l.lat, l.lon], { icon: pinIcon(false, fresh) });
    m.fresh = fresh;
    if (ids.has(l.case_id)) paintMarker(m, true);
    else m.favorite = false;
    m.bindPopup(() => popupHtml(l), { closeButton: false });
    m.on("click", () => showDetail(l.case_id));
    state.markers.set(l.case_id, m);
    return m;
  });
  houses.addLayers(markers);
}

/* Put the map on one specific house, close enough that it is a pin of its
   own rather than part of a cluster, and show its popup, so the reader can
   see which of forty pins the panel is talking about.

   Not the cluster plugin's zoomToShowLayer: it leaves a handler on the map
   that only removes itself once the marker appears, and a marker replaced
   by a redraw meanwhile never does - so the handler throws on every map
   move from then on. */
function focusListing(listing) {
  map.setView([listing.lat, listing.lon], Math.max(map.getZoom(), UNCLUSTERED_ZOOM));
  const marker = state.markers && state.markers.get(listing.case_id);
  if (!marker) return;
  const open = () => {
    // Still this house's marker, and drawn: a redraw may have replaced it.
    if (state.markers.get(listing.case_id) === marker && map.hasLayer(marker)) {
      marker.openPopup();
    }
  };
  if (map.hasLayer(marker)) open();
  else map.once("moveend", open);
}

function popupHtml(l) {
  return `<div class="popup">
    ${l.image_url ? `<img src="${esc(l.image_url)}" alt="">` : ""}
    <div class="p">${kr(l.price)}</div>
    <div class="a">${esc(l.address || "")}, ${esc(l.zip_code || "")} ${esc(l.city || "")}</div>
    <div class="a">${num(l.housing_area)} m² &middot; ${num(l.rooms)} rooms &middot; ${num(l.price_per_area)} kr/m²</div>
  </div>`;
}

/* ---------- workplaces on the map ---------- */

/* The places the commute times are measured to. A classic map pin, in red,
   so it reads as "a place" rather than as one more home or station - and it
   stays out of the clusters, since there are only ever two of them. */
const WORK_RED = "#d62839";
const WORK_SVG =
  `<svg class="work-pin" viewBox="0 0 24 32" width="24" height="32" aria-hidden="true">` +
  `<path d="M12 1C6 1 1.5 5.4 1.5 11.2 1.5 19 12 31 12 31s10.5-12 10.5-19.8C22.5 5.4 18 1 12 1z"/>` +
  `<circle cx="12" cy="11" r="4" fill="#fff"/></svg>`;

const workLayer = L.layerGroup();

function drawWorkplaces(commute) {
  workLayer.clearLayers();
  for (const w of (commute && commute.workplaces) || []) {
    L.marker([w.lat, w.lon], {
      icon: L.divIcon({
        className: "work-marker",
        html: WORK_SVG,
        iconSize: [24, 32],
        iconAnchor: [12, 31],
      }),
      zIndexOffset: 2000,
      keyboard: false,
    }).bindTooltip(`Work: ${esc(w.address)}`, { direction: "top", offset: [0, -28] })
      .addTo(workLayer);
  }
}

/* ---------- the two views ---------- */

/* Two people look at this map for different things. Marcus commutes and
   does not care about water or parking; Dennis does not commute. A view
   hides what its person does not look at - the filter keys, the map washes,
   the commute - and a hidden filter stops filtering: a list narrowed by a
   control nobody can see is a list nobody can explain. Its value is kept,
   though, and counts again on switching back. */
const VIEWS = {
  marcus: { label: "Marcus", hides: ["rain_min", "sea_min", "parking",
                                     "rooms_min", "rooms_max", "year_min",
                                     "dom_min", "dom_max"],
            washes: ["rain", "sea"], commute: true },
  dennis: { label: "Dennis", hides: ["commute_max"], washes: [], commute: false },
};
/* Dennis's view is switched off for now: Marcus's is the only one the page
   opens in, there is no switch, and the view is not written to the address.
   Dennis's entry stays in VIEWS so it can be switched back on. A ?view= left
   in an old link is ignored, and dropped the first time the address is
   rewritten. */
const DEFAULT_VIEW = "marcus";
const currentView = () => VIEWS[state.view] || VIEWS[DEFAULT_VIEW];

// The query as the current view asks it: without the filters it hides.
function forView(p) {
  for (const key of currentView().hides) p.delete(key);
  return p;
}

/* Put the page in the current view: what shows, what counts, what is drawn. */
function applyView() {
  const view = currentView();
  for (const id of Object.keys(VIEWS)) {
    document.body.classList.toggle(`view-${id}`, id === state.view);
  }

  // A wash this view hides goes off the map with its radio button.
  if (WASHES.some(([n]) => view.washes.includes(n) && document.getElementById(`layer-${n}`).checked)) {
    showWash(null);
  }
  if (view.commute) workLayer.addTo(map); else map.removeLayer(workLayer);
  // An open house is redrawn with or without its commute.
  if (state.selected && !detail.hidden) showDetail(state.selected.case_id);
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

  /* Each step in the colour of the band it stops at. The first, under 55,
     is one the mapping does not draw, so it is not coloured either. */
  const colourOf = Object.fromEntries(meta.legend.map(step => [step.db, step.colour]));
  paintSteps(document.getElementById("noise_max"),
             NOISE_DB.map(db => colourOf[db] || null));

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

/* Straight-line metres, in a local flat projection - accurate to well under
   a metre at these ranges. A degree of longitude is only about 56% of a
   degree of latitude at Copenhagen's 55.7N, which is what the cosine is for. */
const M_PER_DEG_LAT = 111320.0;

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

/* ---------- the commute on the map ---------- */

/* While a house is open, both of its journeys are on the map: walks dotted,
   a ride to the station by bike in the cycling colour,
   rides in their line's colour on a white casing so a yellow bus still reads
   against the pale map, buses a size thinner than rail, and a chip on each
   leg saying what it is.

   Framing two workplaces takes a zoom at which every other home is a
   cluster, and a hundred teal discs over a route is a route nobody can
   read. So the journeys get a pane above the markers, and while they are up
   the other homes fade back (body.commuting in the stylesheet). */
map.createPane("route");
map.getPane("route").style.zIndex = 640;   // over markers (600), under tooltips (650)
const routeLayer = L.layerGroup().addTo(map);
const ON_ROUTE = { pane: "route" };

const BUS_GLYPH = '<path d="M5 2.5h10a2 2 0 0 1 2 2V15a1 1 0 0 1-1 1h-.6v1.4a1.1 1.1 0 0 1-2.2 0V16H6.8v1.4a1.1 1.1 0 0 1-2.2 0V16H4a1 1 0 0 1-1-1V4.5a2 2 0 0 1 2-2M5 5v5h10V5zm1.2 7.2a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 0 0 0-2.4m7.6 0a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 0 0 0-2.4"/>';
const FERRY_GLYPH = '<path d="M3 12.2h14l-2.4 4.3H5.4zM6.3 7.2h7.4v4H6.3zM9.1 3.5h1.8v3.7H9.1z"/>';

function modeGlyph(mode) {
  const path = {
    s_train: SYSTEM_ICONS.train, train: SYSTEM_ICONS.train,
    metro: SYSTEM_ICONS.metro, letbane: SYSTEM_ICONS.tram,
    bus: BUS_GLYPH, ferry: FERRY_GLYPH,
  }[mode] || BUS_GLYPH;
  return `<svg viewBox="0 0 20 20" width="12" height="12" aria-hidden="true">${path}</svg>`;
}

/* Halfway along a leg by its points, which is where its chip goes. */
function midPoint(path) {
  const n = path.length;
  if (n % 2) return path[(n - 1) / 2];
  const [a, b] = [path[n / 2 - 1], path[n / 2]];
  return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
}

function chip(point, html, style = "") {
  return L.marker(point, {
    icon: L.divIcon({
      className: "route-chip-anchor",
      html: `<span class="route-chip" style="${style}">${html}</span>`,
      iconSize: [0, 0],
    }),
    interactive: false,
    keyboard: false,
    ...ON_ROUTE,
  });
}

// A walk shorter than this gets its dots but no chip: a minute across a
// station forecourt does not need a label.
const WALK_CHIP_S = 180;

/* Routes along real streets, from FOSSGIS's free routers on OpenStreetMap
   (no key needed): on foot for the walks of a journey, whose ends are known
   but not which way the streets go, so a straight line from a house to its
   stop cuts through gardens and across fields; by car and by bike for the
   other two ways to work. The browser asks only for the house being looked
   at - a handful of requests each time - and each route once. */
const ROUTER = "https://routing.openstreetmap.de/routed-";
const ROUTE_TIMEOUT_MS = 6000;
const routeFetches = new Map();

/* The route from a to b by `profile` ("foot", "car" or "bike"): its points
   as [lat, lon], starting and ending at a and b themselves - the router
   begins at the nearest street, and the line should still touch the house
   and the stop - with its length in metres and time in seconds. null if the
   router cannot say. */
function routeVia(profile, a, b) {
  const key = `${profile}:${a[0]},${a[1]};${b[0]},${b[1]}`;
  if (!routeFetches.has(key)) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ROUTE_TIMEOUT_MS);
    const url = `${ROUTER}${profile}/route/v1/driving/${a[1]},${a[0]};${b[1]},${b[0]}`
      + "?overview=full&geometries=geojson";
    routeFetches.set(key, fetch(url, { signal: controller.signal })
      .then(r => (r.ok ? r.json() : null))
      .then(body => {
        const route = body && body.code === "Ok" && body.routes && body.routes[0];
        const coords = route && route.geometry && route.geometry.coordinates;
        if (!coords || coords.length < 2) return null;
        return {
          path: [a, ...coords.map(([lon, lat]) => [lat, lon]), b],
          distance: route.distance,
          duration: route.duration,
        };
      })
      .catch(() => null)
      .then(route => {
        clearTimeout(timer);
        if (!route) routeFetches.delete(key);   // a later look may get through
        return route;
      }));
  }
  return routeFetches.get(key);
}

/* A walk of a journey along the streets. The times stay the journey's own:
   this only changes the line drawn. */
function walkRoute(a, b) {
  return routeVia("foot", a, b).then(r => r && r.path);
}

function clearRoutes() {
  routeLayer.clearLayers();
  document.body.classList.remove("commuting");
}

function drawRoutes(l, trips) {
  clearRoutes();
  if (!(trips || []).some(Boolean)) return;
  document.body.classList.add("commuting");
  for (const j of trips || []) {
    if (!j) continue;
    for (const leg of j.legs) {
      if (leg[0] === "walk") {
        const [, seconds, path] = leg;
        const line = L.polyline(path, {
          color: "#2b3542", weight: 4, dashArray: "0.5 8", lineCap: "round",
          interactive: false, ...ON_ROUTE,
        }).addTo(routeLayer);
        const label = seconds >= WALK_CHIP_S
          ? chip(midPoint(path), `${WALKER_SVG}${duration(seconds)}`).addTo(routeLayer)
          : null;
        // Straight until the streets arrive; nothing if the house was
        // closed, or another opened, in the meantime.
        walkRoute(path[0], path[path.length - 1]).then(streets => {
          if (!streets || !routeLayer.hasLayer(line)) return;
          line.setLatLngs(streets);
          if (label) label.setLatLng(midPoint(streets));
        });
        continue;
      }
      if (leg[0] === "bike") {
        const [, seconds, path] = leg;
        const colour = commuteMode("bike").colour;
        const casing = L.polyline(path, {
          color: "#fff", weight: 8, opacity: 0.95, interactive: false, ...ON_ROUTE,
        }).addTo(routeLayer);
        const line = L.polyline(path, {
          color: colour, weight: 4, interactive: false, ...ON_ROUTE,
        }).addTo(routeLayer);
        const label = chip(midPoint(path), `${glyph(BIKE_GLYPH, 12)}${duration(seconds)}`,
                           `background:${colour};color:#fff;fill:currentColor`).addTo(routeLayer);
        routeVia("bike", path[0], path[path.length - 1]).then(r => {
          if (!r || !routeLayer.hasLayer(line)) return;
          casing.setLatLngs(r.path);
          line.setLatLngs(r.path);
          label.setLatLng(midPoint(r.path));
        });
        continue;
      }
      const [, line, mode, colour, from, to, dep, arr, stops, route] = leg;
      // Along the road or track it runs on; stop to stop only where the
      // feed's shape for it could not be matched to its stops.
      const path = route || stops.map(st => [st[0], st[1]]);
      const bus = mode === "bus";
      L.polyline(path, {
        color: "#fff", weight: bus ? 7 : 9, opacity: 0.95, interactive: false, ...ON_ROUTE,
      }).addTo(routeLayer);
      L.polyline(path, {
        color: colour, weight: bus ? 4 : 6, dashArray: mode === "ferry" ? "8 7" : null,
        ...ON_ROUTE,
      }).bindTooltip(
        `${esc(MODE_NAMES[mode] || "")} ${esc(line)}: ${esc(from)} ${clockTime(dep)} → ${esc(to)} ${clockTime(arr)}`,
        { sticky: true },
      ).addTo(routeLayer);
      /* Every stop it calls at: a dot for the ones ridden through, a ring
         for where you get on and off - each named on hover, so the map says
         which stop to walk to and which to get off at. */
      stops.forEach((st, i) => {
        const end = i === 0 || i === stops.length - 1;
        L.circleMarker([st[0], st[1]], {
          radius: end ? 5 : 2.5, color: end ? colour : "#fff",
          weight: end ? 2.5 : 1, fillColor: end ? "#fff" : colour, fillOpacity: 1,
          ...ON_ROUTE,
        }).bindTooltip(esc(st[2]), { direction: "top" }).addTo(routeLayer);
      });
      chip(midPoint(path), `${modeGlyph(mode)}${esc(line)}`,
           `background:${esc(colour)};color:${inkOn(colour)};fill:currentColor`).addTo(routeLayer);
    }
  }
  drawRouteHome(l);
}

// Where the journeys start, on top of the line leaving it.
function drawRouteHome(l) {
  L.marker([l.lat, l.lon], {
    icon: L.divIcon({ className: "route-home", html: HOUSE_SVG, iconSize: [26, 26] }),
    interactive: false,
    keyboard: false,
    ...ON_ROUTE,
  }).addTo(routeLayer);
}

/* By car or by bike there is one leg, door to door: the road taken, in the
   mode's colour on the same white casing as a ride, and a chip with the
   minutes halfway along it. */
function drawDirectRoutes(l, results, mode) {
  clearRoutes();
  if (!(results || []).some(Boolean)) return;
  document.body.classList.add("commuting");
  for (const r of results) {
    if (!r) continue;
    L.polyline(r.path, {
      color: "#fff", weight: 9, opacity: 0.95, interactive: false, ...ON_ROUTE,
    }).addTo(routeLayer);
    L.polyline(r.path, {
      color: mode.colour, weight: 5, interactive: false, ...ON_ROUTE,
    }).addTo(routeLayer);
    chip(midPoint(r.path), `${glyph(mode.glyph, 12)}${duration(r.duration)}`,
         `background:${mode.colour};color:#fff;fill:currentColor`).addTo(routeLayer);
  }
  drawRouteHome(l);
}

// How far in from the edges of the open map the journeys are kept.
const FRAME_PAD = 50;

/* The part of the map not under the house panel, which floats over its
   right-hand side, less a margin all round: a pin a few pixels inside the
   edge is "on screen" and still not something anyone can see. */
function visibleBounds() {
  const size = map.getSize();
  const covered = detail.hidden ? 0 : detail.offsetWidth || 0;
  return L.latLngBounds(
    map.containerPointToLatLng([FRAME_PAD, size.y - FRAME_PAD]),
    map.containerPointToLatLng([Math.max(size.x - covered - FRAME_PAD, FRAME_PAD + 1), FRAME_PAD]),
  );
}

/* Frame the house and both pins, so the journeys about to be drawn are on
   screen. A view that already shows them, close enough to read, is left
   alone rather than jumping on every click; one that cuts them off, or is
   zoomed so far out that they are a scribble, is reframed. */
function frameCommute(l, commute) {
  const places = (commute && commute.workplaces) || [];
  if (!places.length) return false;
  const bounds = L.latLngBounds([[l.lat, l.lon], ...places.map(w => [w.lat, w.lon])]);
  const covered = detail.offsetWidth || 0;
  const fits = map.getBoundsZoom(bounds, false, L.point(covered + 2 * FRAME_PAD, 2 * FRAME_PAD));
  if (!visibleBounds().contains(bounds) || map.getZoom() < fits - 1) {
    map.fitBounds(bounds, {
      paddingTopLeft: [FRAME_PAD, FRAME_PAD],
      paddingBottomRight: [covered + FRAME_PAD, FRAME_PAD],
      maxZoom: 15,
    });
  }
  return true;
}

/* ---------- detail panel ---------- */

function closeDetail() {
  detail.hidden = true;
  state.selected = null;
  clearRoutes();
}

const detail = document.getElementById("detail");

/* The walk to the nearest rail station of any kind - S-train, Metro, Letbane
   or regional - since buses are not what decides whether a place is
   connected. Null when no system was measured. */
function nearestRailM(l) {
  const ds = [l.dist_s_train_m, l.dist_metro_m, l.dist_letbane_m, l.dist_regional_m]
    .map(asNumber).filter(d => d !== null);
  return ds.length ? Math.min(...ds) : null;
}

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

/* Door-to-door minutes to each workplace: the walk to a stop, the wait, the
   rides and changes, and the walk at the far end. A missing time is said
   differently depending on why it is missing - a table that was never built
   is not the same as a home with no way there by the deadline.

   Under each time sits the journey itself, drawn the way a travel app draws
   one. It arrives later than the rest of the panel - see journeysFor - so
   each row carries an empty slot that fillJourneys writes into. */
function commuteRows(l, commute) {
  const places = (commute && commute.workplaces) || [];
  if (!places.length) return "";
  return places.map((w, i) => {
    const min = asNumber(l[w.column]);
    const time = min != null ? `${min} min`
      : commute.date ? `Not by ${esc(commute.arrive_by)}`
      : "Not measured yet";
    return `<div class="commute">
      <div class="prox-row">
        <span class="badge" style="background:${WORK_RED}">W</span>
        <span>${esc(w.name)}</span>
        <span class="walk">${time}</span>
      </div>
      ${min != null ? `<div class="journey" id="journey-${i}"></div>` : ""}
    </div>`;
  }).join("");
}

const CAR_GLYPH = '<path d="M5.2 4.5h9.6c.7 0 1.3.4 1.6 1.1L17.8 9h.2a1 1 0 0 1 1 1v4.5a1 1 0 0 1-1 1h-.6v1.2a1.3 1.3 0 0 1-2.6 0v-1.2H5.2v1.2a1.3 1.3 0 0 1-2.6 0v-1.2H2a1 1 0 0 1-1-1V10a1 1 0 0 1 1-1h.2l1.4-3.4c.3-.7.9-1.1 1.6-1.1M5.4 6.3 4.3 9h11.4l-1.1-2.7zM4.5 10.8a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 0 0 0-2.4m11 0a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 0 0 0-2.4"/>';
const BIKE_GLYPH = '<g fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="4.6" cy="13.2" r="3.3"/><circle cx="15.4" cy="13.2" r="3.3"/><path d="M4.6 13.2 7.9 7.4h5.5l2 5.8M7.9 7.4l2.7 5.8H4.6M12.4 5.2h2.4"/></g>';

function glyph(path, size) {
  return `<svg viewBox="0 0 20 20" width="${size}" height="${size}" aria-hidden="true">${path}</svg>`;
}

/* Three ways to work, one shown at a time. Public transport is the
   precomputed journey; car and bike are asked of the router for the house
   on screen. The router knows nothing of traffic, so a car time is the
   empty-road time, and says so. */
const COMMUTE_MODES = [
  { id: "transit", label: "Public transport", glyph: SYSTEM_ICONS.train },
  { id: "car", label: "Car", glyph: CAR_GLYPH, profile: "car", colour: "#2f6fdf",
    heading: "by car", note: "On empty roads - rush hour will be slower." },
  { id: "bike", label: "Cycling", glyph: BIKE_GLYPH, profile: "bike", colour: "#1f9d55",
    heading: "by bike" },
];
const commuteMode = id => COMMUTE_MODES.find(m => m.id === id) || COMMUTE_MODES[0];

// Remembered per browser, so the next house opens the way the last was read.
const COMMUTE_MODE_KEY = "fdb.commute.mode";

function storedCommuteMode() {
  try {
    return commuteMode(localStorage.getItem(COMMUTE_MODE_KEY)).id;
  } catch {
    return "transit";
  }
}

/* One row per workplace by car or bike: the time arrives with the router's
   answer, so it starts as a placeholder in a slot fillDirect writes into. */
function directRows(commute) {
  return ((commute && commute.workplaces) || []).map((w, i) => `<div class="commute">
      <div class="prox-row">
        <span class="badge" style="background:${WORK_RED}">W</span>
        <span>${esc(w.name)}</span>
        <span class="walk" id="commute-time-${i}">…</span>
      </div>
      <div class="journey" id="journey-${i}"></div>
    </div>`).join("");
}

function commuteSection(l, commute, modeId = "transit") {
  const mode = commuteMode(modeId);
  const rows = mode.id === "transit" ? commuteRows(l, commute) : directRows(commute);
  if (!rows) return "";
  const toggle = COMMUTE_MODES.map(m => `<button type="button" class="mode${m.id === mode.id ? " on" : ""}"
      data-mode="${m.id}" aria-pressed="${m.id === mode.id}" title="${m.label}" aria-label="${m.label}">${
      glyph(m.glyph, 15)}</button>`).join("");
  return `<div class="commute-head">
        <div class="mode-toggle" role="group" aria-label="Commute by">${toggle}</div>
      </div>
      <div class="proximity">${rows}</div>`;
}

/* The commute block and its routes on the map, for the mode chosen. Its own
   box in the panel, so switching mode redraws this and nothing else. */
function renderCommute(l) {
  const box = currentView().commute && document.getElementById("commute-box");
  if (!box) {
    clearRoutes();
    return;
  }
  box.innerHTML = commuteSection(l, state.commute, state.commuteMode);
  box.querySelectorAll("[data-mode]").forEach(button => {
    button.onclick = () => setCommuteMode(button.dataset.mode, l);
  });
  clearRoutes();
  if (state.commuteMode === "transit") fillJourneys(l, state.commute);
  else fillDirect(l, state.commute, state.commuteMode);
}

function setCommuteMode(id, l) {
  state.commuteMode = commuteMode(id).id;
  try {
    localStorage.setItem(COMMUTE_MODE_KEY, state.commuteMode);
  } catch {
    // Private browsing: the choice holds for this visit, not the next.
  }
  if (state.selected === l) renderCommute(l);
}

/* Door to door by car or bike, asked of the router for each workplace, each
   row filled in as its answer arrives and the map drawn once all are in -
   unless another house or mode has been chosen meanwhile. */
function fillDirect(l, commute, modeId) {
  const mode = commuteMode(modeId);
  const current = () => state.selected === l && state.commuteMode === mode.id;
  const places = (commute && commute.workplaces) || [];
  Promise.all(places.map((w, i) =>
    routeVia(mode.profile, [l.lat, l.lon], [w.lat, w.lon]).then(r => {
      if (!current()) return r;
      const time = document.getElementById(`commute-time-${i}`);
      if (time) time.textContent = r ? duration(r.duration) : "No route";
      const slot = document.getElementById(`journey-${i}`);
      if (slot) slot.innerHTML = directHtml(r, mode);
      return r;
    }))).then(results => {
    if (current()) drawDirectRoutes(l, results, mode);
  });
}

// Metres as kilometres, to one place under 20 km and whole ones above.
const km = m => (m < 20000 ? (m / 1000).toFixed(1) : Math.round(m / 1000)) + " km";

/* A car or bike journey as a bar of one colour - there are no changes to
   draw - saying how far, and for the car on what terms. */
function directHtml(r, mode) {
  if (!r) return "";
  return `<div class="journey-bar"><span class="seg ride direct" style="flex-grow:1;background:${
      mode.colour};color:#fff;fill:currentColor">${glyph(mode.glyph, 13)}${km(r.distance)}</span></div>${
    mode.note ? `<p class="direct-note">${esc(mode.note)}</p>` : ""}`;
}

/* Each home's journeys are a file of their own, fetched when its panel
   opens - a couple of kilobytes, against the megabytes every home's together
   would be. Kept once fetched, so going back to a house is instant. */
const journeyFetches = new Map();

function journeysFor(caseId) {
  if (!journeyFetches.has(caseId)) {
    journeyFetches.set(caseId,
      fetchJson(`data/journeys/${encodeURIComponent(caseId)}.json?build=${
        encodeURIComponent(state.build)}`).then(trips => {
        if (!trips) journeyFetches.delete(caseId);   // let the next open try again
        return trips;
      }));
  }
  return journeyFetches.get(caseId);
}

function fillJourneys(l, commute) {
  const places = (commute && commute.workplaces) || [];
  if (!places.some(w => l[w.column] != null)) return;
  journeysFor(l.case_id).then(trips => {
    // Another house, or another way to work, was chosen meanwhile.
    if (state.selected !== l || state.commuteMode !== "transit") return;
    places.forEach((w, i) => {
      const slot = document.getElementById(`journey-${i}`);
      if (slot) slot.innerHTML = journeyHtml(trips ? trips[i] : null, w);
    });
    drawRoutes(l, trips);
  });
}

// Seconds after midnight, as the timetable keeps them, to a clock face.
const clockTime = s => {
  const m = Math.round(s / 60);
  return `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
};
const duration = s => Math.max(1, Math.round(s / 60)) + " min";

/* White on the dark line colours, dark ink on the light ones - M2 and F
   yellow, the buses, the Bx green - which white would vanish into. */
function inkOn(hex) {
  const n = parseInt(String(hex).replace("#", ""), 16);
  const lum = 0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255);
  return lum > 150 ? "#16202e" : "#fff";
}

/* The legs laid end to end on the clock, with the waits between them made
   explicit: a journey stores when each vehicle leaves, and anything between
   arriving at a stop and that is time spent standing on the platform. */
function timeline(j) {
  const steps = [];
  let t = j.leave;
  for (const leg of j.legs) {
    if (leg[0] === "walk" || leg[0] === "bike") {
      steps.push({ kind: leg[0], start: t, end: t + leg[1] });
      t += leg[1];
    } else {
      const [, line, mode, colour, from, to, dep, arr] = leg;
      if (dep - t >= 60) steps.push({ kind: "wait", start: t, end: dep });
      steps.push({ kind: "ride", start: dep, end: arr, line, mode, colour, from, to });
      t = arr;
    }
  }
  return steps;
}

/* How far a walk or a ride to the station by bike goes, from its minutes at
   the speeds the journey was planned with (commute.py): 80 m a minute on
   foot, 250 by bike after a minute to lock it up. To the nearest 10 m. */
function legMetres(s) {
  const secs = s.end - s.start;
  const m = s.kind === "bike" ? Math.max(0, secs - 60) / 60 * 250 : secs / 60 * 80;
  return Math.round(m / 10) * 10;
}
const legSpan = s => `${duration(s.end - s.start)} / ${metres(legMetres(s))}`;

const MODE_NAMES = {
  s_train: "S-train", metro: "Metro", letbane: "Letbane", train: "Train",
  bus: "Bus", ferry: "Ferry",
};

const WALKER_SVG =
  `<svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true"><circle cx="8.6" cy="2.4" r="1.6"/>` +
  `<path d="M7.3 5.1 5 6.6 4.3 9.4l1.3.3.6-2.2 1-.6-.9 4.2-2 3.4 1.2.7 2.1-3.5.9-1.6 1.5 1.6.7 3.4 1.3-.3-.8-3.9-1.6-1.8.5-2.4.5 1.1 2 .9.5-1.2-1.6-.8-.9-2c-.4-.7-1.3-1-2.2-.6z"/></svg>`;

/* The journey as a bar - each stretch as wide as the time it takes, rides
   in their line's colour - and, folded under it, the stops and times. */
function journeyHtml(j, w) {
  if (!j) return "";
  const steps = timeline(j);
  const rides = steps.filter(s => s.kind === "ride");

  const bar = steps.map(s => {
    const grow = Math.max(s.end - s.start, 30);
    if (s.kind === "ride") {
      return `<span class="seg ride" style="flex-grow:${grow};background:${esc(s.colour)};color:${inkOn(s.colour)}"
        data-tip="${duration(s.end - s.start)}">${esc(s.line)}</span>`;
    }
    if (s.kind === "bike") {
      return `<span class="seg bike" style="flex-grow:${grow}" data-tip="${legSpan(s)}">${glyph(BIKE_GLYPH, 12)}</span>`;
    }
    return s.kind === "walk"
      ? `<span class="seg walk" style="flex-grow:${grow}" data-tip="${legSpan(s)}">${WALKER_SVG}</span>`
      : `<span class="seg wait" style="flex-grow:${grow}" data-tip="${duration(s.end - s.start)}"></span>`;
  }).join("");

  const changes = !rides.length ? (steps.some(s => s.kind === "bike") ? "by bike" : "on foot")
    : rides.length === 1 ? ""
    : rides.length === 2 ? "1 change" : `${rides.length - 1} changes`;

  const list = steps.map((s, i) => {
    if (s.kind === "ride") {
      return `<li class="step"><span class="t">${clockTime(s.start)}</span>
        <span class="line" style="background:${esc(s.colour)};color:${inkOn(s.colour)}">${esc(s.line)}</span>
        <span class="what">${esc(s.from)} → ${esc(s.to)}
          <span class="dim">${esc(MODE_NAMES[s.mode] || "")}, arrives ${clockTime(s.end)}</span></span></li>`;
    }
    if (s.kind === "wait") {
      return `<li class="step quiet"><span class="t"></span><span class="what">Wait ${duration(s.end - s.start)}</span></li>`;
    }
    const next = steps.slice(i + 1).find(n => n.kind === "ride");
    if (s.kind === "bike") {
      return `<li class="step quiet"><span class="t">${i === 0 ? clockTime(s.start) : ""}</span>
        <span class="what">Cycle ${duration(s.end - s.start)} to ${esc(next ? next.from : w.name)}</span></li>`;
    }
    const prev = steps.slice(0, i).reverse().find(n => n.kind === "ride");
    // Getting off at Vanløse St. and walking "to Vanløse St." is a change of
    // platform, and should say so.
    const what = prev && next && prev.to === next.from
      ? `Change at ${esc(next.from)}, ${duration(s.end - s.start)} walk`
      : `Walk ${duration(s.end - s.start)} to ${esc(next ? next.from : w.name)}`;
    return `<li class="step quiet"><span class="t">${i === 0 ? clockTime(s.start) : ""}</span>
      <span class="what">${what}</span></li>`;
  }).join("");

  return `<div class="journey-bar">${bar}</div>
    <details class="journey-steps">
      <summary>Leave ${clockTime(j.leave)} · arrive ${clockTime(j.arrive)}${changes ? ` · ${changes}` : ""}</summary>
      <ol>${list}<li class="step"><span class="t">${clockTime(j.arrive)}</span>
        <span class="what">Arrive at ${esc(w.name)}</span></li></ol>
    </details>`;
}

/* Each stretch of a journey bar says how long it takes: on hover with a
   mouse, on a tap with a finger. One floating label for the whole page,
   since the bar clips anything drawn inside it. */
const segTip = document.createElement("div");
segTip.className = "seg-tip";
segTip.hidden = true;
document.body.appendChild(segTip);
let segTipFor = null;

function showSegTip(seg) {
  segTipFor = seg;
  segTip.textContent = seg.dataset.tip;
  segTip.hidden = false;
  const r = seg.getBoundingClientRect();
  const w = segTip.offsetWidth;
  const x = Math.min(Math.max(r.left + r.width / 2 - w / 2, 4), innerWidth - w - 4);
  segTip.style.left = `${x}px`;
  segTip.style.top = `${r.top - segTip.offsetHeight - 6}px`;
}
function hideSegTip() {
  segTipFor = null;
  segTip.hidden = true;
}

document.addEventListener("pointerover", e => {
  if (e.pointerType !== "mouse") return;
  const seg = e.target.closest(".journey-bar .seg[data-tip]");
  if (seg) showSegTip(seg);
  else if (segTipFor) hideSegTip();
});
document.addEventListener("click", e => {
  const seg = e.target.closest(".journey-bar .seg[data-tip]");
  if (seg && (seg !== segTipFor || e.pointerType === "mouse")) showSegTip(seg);
  else if (segTipFor) hideSegTip();
});
document.addEventListener("scroll", () => segTipFor && hideSegTip(), true);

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

/* Living space and rooms in one cell, "92 m² · 3 rooms": the two halves of
   how big a home is. A missing half is a dash rather than a gap. */
function spaceAndRooms(l) {
  const rooms = asNumber(l.rooms);
  const roomText = rooms == null ? "— rooms" : `${num(rooms)} ${rooms === 1 ? "room" : "rooms"}`;
  return `${num(l.housing_area)} m² · ${roomText}`;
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
    <div class="detail-hero${l.image_url ? "" : " no-img"}">
      ${l.image_url ? `<img class="detail-img" src="${esc(l.image_url)}" alt="">` : ""}
      <div class="detail-links">
        ${l.case_url ? `<a class="detail-link" href="${esc(l.case_url)}" target="_blank" rel="noopener">Open at the agent</a>` : ""}
        ${l.lat != null ? `<a class="detail-link ghost-link" href="${esc(googleMapsUrl(l))}"
             target="_blank" rel="noopener">Google Maps</a>` : ""}
      </div>
    </div>
    <div class="detail-body">
      <p class="detail-price">${kr(l.price)}${isNew(l) ? `<span class="new-tag">New</span>` : ""}</p>
      <p class="detail-addr">${esc(l.address || "")}, ${esc(l.zip_code || "")} ${esc(l.city || "")}
        &middot; <span class="addr-type">${esc(TYPE_NAMES[l.address_type] || l.address_type || "")}${
        l.energy_label ? ` ${energyLabel(l.energy_label)}` : ""}</span></p>
      <div class="material" id="detail-material">${materialSection(l.case_id)}</div>
      <dl class="spec">
        <div><dt>Space</dt><dd>${spaceAndRooms(l)}</dd></div>
        <div><dt>Built</dt><dd>${esc(l.year_built || "—")}</dd></div>
        <div class="split">
          <div><dt>Lot</dt><dd>${num(l.lot_area)} m²</dd></div>
          <div><dt>Basement</dt><dd>${num(l.basement_area)} m²</dd></div>
        </div>
        <div><dt>Price per m²</dt><dd>${num(l.price_per_area)} kr</dd></div>
        <div><dt>Monthly expense</dt><dd>${num(l.monthly_expense)} kr</dd></div>
        <div><dt>Net mortgage</dt><dd>${num(l.net_mortgage)} kr</dd></div>
        <div class="split">
          <div><dt>Days listed</dt><dd>${num(l.days_on_market)}</dd></div>
          <div><dt>Price change</dt><dd>${esc(l.price_change_pct ? l.price_change_pct + " %" : "None")}</dd></div>
        </div>
        <div><dt>Distance to station</dt><dd title="Nearest S-train, Metro, Letbane or regional train station; buses not counted">${metres(nearestRailM(l))}</dd></div>
        <div><dt>To motorway</dt><dd>${metres(l.dist_motorway_m)}</dd></div>
        <div><dt>Traffic noise</dt><dd title="dB Lden from the 2022 national mapping: road, rail and Metro/Letbane, whichever is loudest here">${noiseLabel(l.noise_db)}</dd></div>
      </dl>

      <div data-hide-in="marcus">
        <h2 class="eyebrow">Nearest transit</h2>
        <div class="proximity">${proximityRows(l)}</div>
      </div>
      ${currentView().commute ? `<div id="commute-box"></div>` : ""}
    </div>`;

  document.getElementById("detail-close").onclick = closeDetail;
  if (favoritesOn()) {
    document.getElementById("detail-star").onclick = () => toggleFavorite(l.case_id);
  }

  renderCommute(l);
  /* Framing the journeys says where the house is too; a house with no
     commute to frame gets the old zoom onto its own pin. On a phone the
     house takes the whole screen and the journeys are under it, so framing
     them only moves the map out from under the reader for nothing to see -
     there it is the pin that is focused, as in a view with no commute. */
  const narrow = window.matchMedia("(max-width: 860px)").matches;
  if (!(currentView().commute && !narrow && frameCommute(l, state.commute))) focusListing(l);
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
/* Written by the material workflow (src/finddatbolig/favorites.py), never by
   the site: the links to each favorite's sales material, by case_id. */
const MATERIAL_FILE = "finddatbolig-material.json";
/* Where a new star starts that workflow. */
const REPO = "Marcrulo/FindDatBolig";
const MATERIAL_WORKFLOW = "material.yml";
const GITHUB_API = "https://api.github.com";

/* Namespaced: every Pages project on this account is one origin, and so
   shares one localStorage. */
const FAV_TOKEN = "fdb.favorites.token";
const FAV_GIST = "fdb.favorites.gist";
const FAV_LIST = "fdb.favorites.list";
const FAV_UNSAVED = "fdb.favorites.unsaved";
/* Optional, and a second token on purpose: starting a workflow takes write
   access to the repository, which a classic token only grants for every
   repository at once. A fine-grained one can be held to this repository's
   Actions - but cannot use Gists, so it cannot replace the first. */
const FAV_START_TOKEN = "fdb.favorites.start-token";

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
  // Starting a workflow answers 204, with nothing to read.
  return r.status === 204 ? null : r.json();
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
  // The links the workflow has found come in the same answer.
  state.material = readMaterial(gist);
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
    // Only once the star is in the Gist: that is where the workflow reads it.
    return saveFavorites().then(() => requestMaterial(caseId));
  }
  return saveFavorites();
}

/* ---------- a favorite's sales material ---------- */

/* What the material workflow found, as the site may use it: an object of
   entries, each with documents and an overlay link. Anything else - no file
   yet, a file that does not parse - is no links, not a broken page. */
function readMaterial(gist) {
  const file = gist && gist.files && gist.files[MATERIAL_FILE];
  if (!file) return {};
  try {
    const m = JSON.parse(file.content || "{}");
    return m && typeof m === "object" && !Array.isArray(m) ? m : {};
  } catch {
    return {};
  }
}

/* An entry with no links carries the reason instead, and the home is looked
   up again, so only links count as found. */
const hasMaterial = caseId => {
  const m = state.material[caseId];
  return !!(m && ((m.documents && m.documents.length) || m.overlay));
};

/* Still to hear about: no entry yet, or, while watching, only a reason from
   before the workflow was started - a fresh run may find links after all. */
const awaitingMaterial = caseId => {
  const m = state.material[caseId];
  if (!m) return true;
  return !hasMaterial(caseId) && watchingMaterial()
    && !(Date.parse(m.checked_at) >= materialWatchFrom - 60 * 1000);
};

/* A new star starts the workflow, so its links come in a minute or two
   rather than with the daily run - on a device with a start token. Without
   one nothing is asked: the daily run finds the links, and the panel says
   so. A start token GitHub refuses is reported once. */
let materialStartRefused = false;

async function requestMaterial(caseId) {
  const token = stored(FAV_START_TOKEN);
  if (!token || !favoritesOn() || hasMaterial(caseId)) return;
  try {
    await github(`/repos/${REPO}/actions/workflows/${MATERIAL_WORKFLOW}/dispatches`, token, {
      method: "POST",
      body: JSON.stringify({ ref: "master" }),
    });
  } catch (err) {
    console.warn("material:", err);
    if (!materialStartRefused) {
      materialStartRefused = true;
      setStatus("Starred. Its sales material will be found in the daily run: GitHub "
                + "refused this device's start token. Open the page with "
                + "#favorites-setup to paste a new one.");
    }
    return;
  }
  watchMaterial();
}

/* The workflow writes to the Gist, not to this page, so after a star the page
   looks again every 20 seconds until every favorite has its links - or for
   five minutes, since some never will (home sends its material by email). */
const MATERIAL_POLL_MS = 20 * 1000;
const MATERIAL_WATCH_MS = 5 * 60 * 1000;
let materialWatchUntil = 0;
let materialWatchFrom = 0;
let materialTimer = 0;

const watchingMaterial = () => Date.now() < materialWatchUntil;

function watchMaterial() {
  materialWatchFrom = Date.now();
  materialWatchUntil = materialWatchFrom + MATERIAL_WATCH_MS;
  renderFavorites();
  if (!materialTimer) materialTimer = setTimeout(pollMaterial, MATERIAL_POLL_MS);
}

async function pollMaterial() {
  materialTimer = 0;
  const token = stored(FAV_TOKEN), id = stored(FAV_GIST);
  if (!token || !id || !favoritesOn()) return;
  try {
    state.material = readMaterial(await github(`/gists/${id}`, token));
  } catch (err) {
    console.warn("material:", err);
  }
  const waiting = state.favorites.some(f => awaitingMaterial(f.case_id));
  if (waiting && watchingMaterial()) materialTimer = setTimeout(pollMaterial, MATERIAL_POLL_MS);
  else materialWatchUntil = 0;
  renderFavorites();
}

const KIND_NAMES = {
  salgsopstilling: "Salgsopstilling",
  tilstandsrapport: "Tilstandsrapport",
  "visuel-tilstandsrapport": "Visuel tilstandsrapport",
  elinstallationsrapport: "Elinstallationsrapport",
  "visuel-elinstallationsrapport": "Visuel elinstallationsrapport",
  energimaerke: "Energimærke",
  praesentation: "Boligpræsentation",
};
const KIND_ORDER = Object.keys(KIND_NAMES);
const kindRank = d => {
  const i = KIND_ORDER.indexOf(d.kind);
  return i < 0 ? KIND_ORDER.length : i;
};

// The links come out of a file, so only a web address becomes a link.
const webUrl = u => (/^https:\/\//i.test(String(u || "")) ? String(u) : null);

/* A favorite's material as links: the salgsopstilling first, each named by
   what the PDF turned out to be, and a document that comes more than once by
   what tells its copies apart (the workflow lists those newest first). Estate and Nybolig show theirs only to a
   logged-in user, so for those it is one link to that list, which the
   browser opens with its own login. */
function materialLinks(caseId) {
  if (!isFavorite(caseId)) return "";
  const m = state.material[caseId];
  if (!m || (watchingMaterial() && awaitingMaterial(caseId))) {
    return `<p class="material-none">${watchingMaterial()
      ? "Looking up the sales material…"
      : "No sales material found yet. Favorites are looked up again every day."}</p>`;
  }
  const overlay = webUrl(m.overlay);
  if (!overlay && !(m.documents || []).some(d => webUrl(d.url))) {
    // One line: a few words, and the rest of a longer one on hover.
    const why = m.reason || "No sales material found";
    return `<p class="material-none material-reason" title="${esc(why)}">${esc(why)}</p>`;
  }
  if (overlay) {
    return `<a class="material-link" href="${esc(overlay)}" target="_blank" rel="noopener">Salgsmateriale</a>
      <span class="material-note">opens at the agent, with your login there</span>`;
  }
  return [...(m.documents || [])]
    .map((d, i) => ({ ...d, i }))
    .sort((a, b) => kindRank(a) - kindRank(b) || a.i - b.i)
    .filter(d => webUrl(d.url))
    .map(d => `<a class="material-link" href="${esc(webUrl(d.url))}" target="_blank"
      rel="noopener">${esc(KIND_NAMES[d.kind] || d.name || "Dokument")}${d.detail
        ? ` <span class="material-detail">(${esc(d.detail)})</span>` : ""}</a>`)
    .join("");
}

function materialSection(caseId) {
  const links = materialLinks(caseId);
  return links ? `<h2 class="eyebrow">Sales material</h2><div class="material-links">${links}</div>` : "";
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

/* Checked by reading the workflow it is for: a token GitHub does not know,
   or one that cannot see this repository's Actions, is refused before it is
   kept. Saving an empty box forgets the token. */
async function setupStartToken(raw) {
  const token = String(raw ?? "").trim();
  if (!token) {
    store(FAV_START_TOKEN, null);
    return { ok: true, message: "New favorites get their sales material in the daily run." };
  }
  try {
    await github(`/repos/${REPO}/actions/workflows/${MATERIAL_WORKFLOW}`, token);
  } catch (err) {
    return {
      ok: false,
      message: err.status === 401 ? "GitHub did not accept that token."
        : err.status === 403 || err.status === 404
          ? "That token cannot see the FindDatBolig repository's Actions."
          : "Could not reach GitHub. Try again.",
    };
  }
  store(FAV_START_TOKEN, token);
  materialStartRefused = false;
  return { ok: true, message: "A new favorite's sales material is now looked up straight away." };
}

function turnOffFavorites() {
  stickyStatus = "";
  for (const key of [FAV_TOKEN, FAV_GIST, FAV_LIST, FAV_UNSAVED, FAV_START_TOKEN]) store(key, null);
  state.favorites = null;
  state.material = {};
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

  const material = document.getElementById("detail-material");
  if (material && state.selected) material.innerHTML = materialSection(state.selected.case_id);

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
        <div class="fav-material material-links">${materialLinks(f.case_id)}</div>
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
  document.getElementById("fav-start-token").placeholder = stored(FAV_START_TOKEN)
    ? "A token is saved - paste one to replace it"
    : "github_pat_… (optional)";
  if (!on) document.getElementById("fav-token").focus();
}

function closeFavoritesSetup() {
  document.getElementById("fav-setup").hidden = true;
  document.getElementById("fav-token").value = "";
  document.getElementById("fav-start-token").value = "";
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
    // With favorites on, the one box left to save is the start token.
    if (favoritesOn()) {
      const input = document.getElementById("fav-start-token");
      const result = await setupStartToken(input.value);
      msg.textContent = result.message;
      if (result.ok) input.value = "";
      return;
    }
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

  state.commute = meta.commute || null;
  state.commuteMode = storedCommuteMode();
  state.build = meta.build || "";
  drawWorkplaces(state.commute);
  state.view = DEFAULT_VIEW;
  applyView();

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
  buildChips("energy", meta.energy.map(e => ({
    value: e, label: e, colour: ENERGY_COLOURS[energyStep(e)],
    ink: ENERGY_ON_LIGHT.has(energyStep(e)) ? "#16202e" : "#fff",
  })));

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
    const sync = () => {
      const db = NOISE_DB[+input.value];
      out.textContent = db === 80 ? "over 75" : db;
    };
    input.addEventListener("input", sync);
    sync();
  }

  {
    const input = document.getElementById("commute_max");
    const out = document.getElementById("commute_max_out");
    const sync = () => { out.textContent = "≤ " + minutes(+input.value); };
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
    if (item.colour) {
      b.style.setProperty("--chip-on", item.colour);
      b.style.setProperty("--chip-on-ink", item.ink);
    }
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
    p.set("noise_max", String(step < 0 ? NOISE_TOP_STEP : step));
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
