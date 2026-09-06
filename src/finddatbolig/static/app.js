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
  loadFailed: false,  // a data file did not arrive; do not blame the database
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

/* Roads belong under railways, however the toggles happen to be clicked: a
   motorway ribbon is wide, and whichever layer went on last should not decide
   which line you can see. 390 is just below Leaflet's own overlay pane. */
map.createPane("roads");
map.getPane("roads").style.zIndex = 390;
/* The noise wash goes under everything drawn on the map and over the tiles it
   is drawn on: it is the ground the lines run across, not one of the lines. */
map.createPane("noise");
map.getPane("noise").style.zIndex = 350;
// A muted base, so the line colours and markers are the only strong colour on
// screen. Esri's grey canvas needs no API key; CARTO's tiles now do.
const ESRI = "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas";
L.tileLayer(`${ESRI}/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}`, {
  attribution: "Esri, HERE, Garmin &copy; OpenStreetMap | transit: Rejseplanen | listings: Boligsiden | noise: Milj\u00f8styrelsen",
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

const stationLayer = L.layerGroup().addTo(map);
const areaLayer = L.layerGroup();
const noiseLayer = L.layerGroup();

/* The four official lists, least to most severe. One hue, deepening, so the
   ordering reads without a legend. Purple keeps them clear of every transit
   colour already on the map. */
const AREA_STYLE = {
  forebyggelsesomraade: "#b47fd0",
  udsat:                "#9145b8",
  parallelsamfund:      "#6d2196",
  omdannelsesomraade:   "#4a0d6b",
};

/* ---------- filters ---------- */

const chosen = { types: new Set(), energy: new Set() };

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

const TRANSIT_COLUMNS = [
  ["dist_s_train_m", "s_train_max"],
  ["dist_metro_m", "metro_max"],
  ["dist_letbane_m", "letbane_max"],
  ["dist_regional_m", "regional_max"],
];

const BOOLEAN_FILTERS = [["balcony", "has_balcony"], ["elevator", "has_elevator"],
                         ["terrace", "has_terrace"]];

/* Every key the sort accepts. The table's clickable headers are derived from
   this below rather than listed again - two lists that have to agree is the
   thing this whole change is getting rid of. */
const SORTABLE_KEYS = new Set([
  "price", "price_per_area", "housing_area", "lot_area", "rooms", "year_built",
  "days_on_market", "monthly_expense", "dist_s_train_m", "dist_metro_m",
  "dist_letbane_m", "dist_regional_m", "dist_motorway_m", "noise_db",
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

  for (const [key, column] of BOOLEAN_FILTERS) {
    if (p.get(key) === "true" && l[column] !== 1) return false;
  }

  if (p.get("price_drop") === "true" && !(asNumber(l.price_change_pct) < 0)) {
    return false;
  }

  /* The shortlist sends an empty value when nothing is starred. Falling
     through to "no filter" would show the whole region as your favourites. */
  if (p.has("ids") && !p.getAll("ids").includes(l.case_id)) return false;

  const q = (p.get("q") || "").trim().toLowerCase();
  if (q) {
    const haystack = [l.address, l.city, l.title].filter(Boolean).join(" ").toLowerCase();
    if (!haystack.includes(q)) return false;
  }

  return true;
}

/* "ORDER BY col IS NULL, col" - a home with no year built is not a home built
   in year zero, so it sorts last whichever way round the column runs. */
function sortListings(listings, sort, desc) {
  const key = SORTABLE_KEYS.has(sort) ? sort : "price";
  const direction = desc ? -1 : 1;
  return listings.slice().sort((x, y) => {
    const a = asNumber(x[key]), b = asNumber(y[key]);
    if (a == null && b == null) return 0;
    if (a == null) return 1;
    if (b == null) return -1;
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

  /* An unset slider is no limit, not step 0. Step 0 is the strictest setting
     there is, and reading a blank as "55 dB" would hide most of the map on
     the strength of a control nobody had touched. */
  const step = document.getElementById("noise_max").value;
  const noise = step === "" ? 0 : NOISE_DB[+step];
  if (noise) p.set("noise_max", noise);

  for (const id of ["price_drop"]) {
    if (document.getElementById(id).checked) p.set(id, "true");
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

let pending;
function refresh() {
  clearTimeout(pending);
  pending = setTimeout(load, 180);
}

async function load() {
  history.replaceState(null, "", "?" + params());
  renderActiveFilters();

  const count = document.getElementById("count");
  const data = queryListings(state.all, apiParams());

  state.listings = data.listings;
  count.textContent = `${num(data.total)} homes`;

  drawHouses();
  if (!document.getElementById("table-view").hidden) drawTable();

  if (data.total > 0) clearStatus();
  else explainEmptyResult();
}

function setStatus(html) {
  const el = document.getElementById("status");
  el.innerHTML = html;
  el.hidden = false;
}

function clearStatus() { document.getElementById("status").hidden = true; }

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
  { keys: ["noise_max"], label: "Noise", fmt: a => "≤ " + a + " dB" },
  { keys: ["types"], label: "Type", fmt: (...v) => v.map(t => TYPE_NAMES[t] || t).join(", ") },
  { keys: ["energy"], label: "Energy", fmt: (...v) => v.join(", ") },
  { keys: ["price_drop"], label: "Price dropped", fmt: () => "yes" },
  { keys: ["q"], label: "Search", fmt: v => `“${v}”` },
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
    else if (el.type === "range") { el.value = 0; el.dispatchEvent(new Event("input")); }
    else el.value = "";
  }
}

/* The sidebar is long enough that a filter set twenty controls ago is out of
   sight. This keeps every active one visible, and removable, over the map. */
function renderActiveFilters() {
  const bar = document.getElementById("active-filters");
  const active = activeFilters();
  if (!active.length) { bar.hidden = true; bar.innerHTML = ""; return; }

  bar.hidden = false;
  bar.innerHTML = active.map(f =>
    `<button class="active-chip" data-keys="${f.keys.join(",")}" title="Remove this filter">
       <span class="k">${f.label}</span> ${esc(f.text)} <span class="x">&times;</span>
     </button>`
  ).join("") + `<button class="active-chip clear-all">Clear all</button>`;

  bar.querySelectorAll(".active-chip[data-keys]").forEach(b => {
    b.onclick = () => { clearKeys(b.dataset.keys.split(",")); load(); };
  });
  bar.querySelector(".clear-all").onclick = () => document.getElementById("reset").click();
}

/* ---------- houses on the map ---------- */

/* A house, drawn once and reused for every listing: a gable and a body, in a
   single colour. Nothing about a home's price or size is encoded in the mark,
   so nothing about it varies. */
const HOUSE_SVG =
  `<svg class="house-pin" viewBox="0 0 16 16" width="17" height="17" aria-hidden="true">` +
  `<path d="M8 1.2 15 7v.9h-1.9V15H2.9V7.9H1V7z"/></svg>`;

function pinIcon() {
  return L.divIcon({
    className: "house-marker",
    html: HOUSE_SVG,
    iconSize: [17, 17],
    iconAnchor: [8, 15],
  });
}


function drawHouses() {
  houses.clearLayers();
  state.markers = new Map();
  const markers = state.listings.map(l => {
    const m = L.marker([l.lat, l.lon], { icon: pinIcon() });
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
  { id: "motorway", label: "Motorway", colour: "#d9a24e", icon: "road" },
];

/* Glyphs rather than words, so the five sit in one row and read at a glance. */
const SYSTEM_ICONS = {
  train: '<path d="M10 2c3.9 0 6.4.5 6.4 3v6.6a2.6 2.6 0 0 1-2.6 2.6H6.2a2.6 2.6 0 0 1-2.6-2.6V5c0-2.5 2.5-3 6.4-3M6 5.8v3.4h8V5.8zm.9 5.1a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 0 0 0-2.4m6.2 0a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 0 0 0-2.4"/><path d="m6 15-1.7 2.8h2.2L8 15zm8 0 1.7 2.8h-2.2L12 15z"/>',
  metro: '<circle cx="10" cy="10" r="7.3" fill="none" stroke="currentColor" stroke-width="2.4"/><rect x="1.8" y="8.7" width="16.4" height="2.6" rx="0.6"/>',
  tram: '<path d="M10 2.2c3.3 0 5.5.6 5.5 2.8v7.6a2.4 2.4 0 0 1-2.4 2.4H6.9a2.4 2.4 0 0 1-2.4-2.4V5c0-2.2 2.2-2.8 5.5-2.8M6.6 5.6v3.6h6.8V5.6zM7.2 11a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 0 0 0-2.4m5.6 0a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 0 0 0-2.4"/><path d="M9.3 15.4h1.4v3.1H9.3z"/>',
  road: '<path d="M6.6 2.2h6.8l2.7 15.6h-3.8L11.3 8.4H8.7L7.5 17.8H3.7z"/><path d="M9.4 3h1.2v2.1H9.4zm0 4.4h1.2V10H9.4zm0 4.9h1.2v2.7H9.4z" fill="#171d26"/>',
};

/* A road is drawn as one: a dark casing with a paler fill through the middle,
   the way every road atlas draws tarmac. The transit lines are single strokes
   of saturated colour, so the two read apart at a glance without anyone having
   to check the legend - which the old orange stroke, one more line among five,
   did not.

   The ring roads are the same ribbon a size down and a shade deeper, because
   that is what they are: the next grade of road, not a different kind of
   thing. Slip roads are thinner again. */
const ROAD_CASING = "#6b4a1f";
const MOTORWAY_STYLE = { fill: "#d9a24e", width: 5.6, link: 3 };
const RING_STYLE = { fill: "#c98b3e", width: 4, link: 2.6 };

function drawRoads(geo, group, road) {
  const width = f => (f.properties.link ? road.link : road.width);
  const ribbon = (colour, weight, opacity) => L.geoJSON(geo, {
    pane: "roads",
    style: f => ({
      color: colour,
      weight: weight(f),
      opacity,
      lineCap: "round",
      lineJoin: "round",
    }),
  }).addTo(group);

  ribbon(ROAD_CASING, width, 0.55);
  ribbon(road.fill, f => width(f) - 2.4, 0.95);
}

async function loadSystems() {
  const box = document.getElementById("systems");
  if (!box) return;

  for (const system of SYSTEMS) {
    const group = L.layerGroup();
    state.layerGroups[system.id] = group;

    const geo = await fetchJson(`data/geo/${system.id}.geojson`);
    if (geo && geo.features) {
      if (system.id === "motorway") {
        drawRoads(geo, group, MOTORWAY_STYLE);
        // The O2-O4 rings ride along with the motorways: same toggle, because
        // they answer the same question about where the traffic is.
        const rings = await fetchJson("data/geo/ring.geojson");
        if (rings && rings.features) drawRoads(rings, group, RING_STYLE);
      } else {
        L.geoJSON(geo, {
          style: f => ({
            color: f.properties.colour || system.colour,
            weight: 4,
            opacity: 0.9,
          }),
        }).addTo(group);
      }
    }

    const button = document.createElement("button");
    button.className = "system";
    button.style.setProperty("--system-colour", system.colour);
    button.setAttribute("aria-pressed", "false");
    button.title = system.id === "motorway"
      ? "Motorways and the O2-O4 ring roads"
      : system.label;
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

  L.imageOverlay("data/geo/noise.png", meta.bounds, {
    opacity: 0.62,
    pane: "noise",
    className: "noise-overlay",
  }).addTo(noiseLayer);

  /* The slider is given the same colours as the wash, in hard steps: it
     stops on bands, so a gradient would promise positions it does not have.
     The last step is "any", which is not a band and is not coloured.

     The bands are laid out where the thumb actually goes, which is not where
     equal slices of the track would put them. A range input's thumb travels
     from half its own width in to half its width from the far end, so its
     centres sit at 0, 20, 40, 60, 80 and 100 per cent of *that* run - and
     six equal blocks of the track would have their centres at 8.3, 25, 41.7
     and so on. Every notch would sit off its own colour, the ends worst. So
     each boundary is drawn halfway between two thumb centres instead. */
  const steps = NOISE_DB.length;
  const at = i => `calc(var(--noise-thumb) / 2 + (100% - var(--noise-thumb))` +
                  ` * ${((i + 0.5) / (steps - 1)).toFixed(5)})`;
  const track = meta.legend.map((step, i) =>
    `${esc(step.colour)} ${i === 0 ? "0" : at(i - 1)} ${at(i)}`).join(", ");
  document.getElementById("noise_max").style.setProperty(
    "--noise-track", `${track}, transparent ${at(meta.legend.length - 1)} 100%`);

  const legend = document.getElementById("noise-legend");
  const ramp = meta.legend.map(step => esc(step.colour)).join(", ");
  legend.innerHTML =
    `<div class="noise-bar" style="--noise-ramp:${ramp}"></div>` +
    `<div class="noise-scale">` +
    meta.legend.map(step => `<span class="noise-step">${esc(step.label)}</span>`).join("") +
    `</div>`;
}


async function loadStations() {
  const stations = await fetchJson("data/stations.json");
  if (!stations) return;
  for (const s of stations) {
    L.marker([s.lat, s.lon], {
      icon: L.divIcon({
        className: "",
        html: `<div class="station-dot" style="width:9px;height:9px"></div>`,
        iconSize: [9, 9],
      }),
      title: s.name,
    }).bindTooltip(`${esc(s.name)} (${esc(s.system).replace("_", "-")})`).addTo(stationLayer);
  }
}

/* ---------- designated housing areas ---------- */

async function loadHousingAreas() {
  const geo = await fetchJson("data/geo/housing_areas.geojson");
  if (!geo) return;

  L.geoJSON(geo, {
    style: f => ({
      color: AREA_STYLE[f.properties.category] || "#9145b8",
      weight: 2,
      opacity: 0.9,
      fillOpacity: 0.28,
    }),
    // A point means the extent is unknown, so it gets a fixed circle rather
    // than a shape implying a boundary. A "nearby" match is fainter and
    // dashed again, because it is only a feature named after the estate.
    pointToLayer: (f, latlng) => {
      const approximate = f.properties.precision !== "area";
      return L.circleMarker(latlng, {
        radius: approximate ? 9 : 11,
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
          ? (p.shape === "boundary"
              ? "Outline from OpenStreetMap. Approximate - the ministry publishes no boundaries."
              : "Location from OpenStreetMap. Extent not mapped.")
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
  detail.hidden = false;
  detail.innerHTML = `
    <button class="detail-close" id="detail-close">Close</button>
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
        <div><dt>Traffic noise</dt><dd title="dB Lden from the 2022 national mapping: road, rail and Metro/Letbane, whichever is loudest here">${noiseLabel(l.noise_db)}</dd></div>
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

  focusListing(l);
  showBusesNear(l.lat, l.lon);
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
    el.addEventListener("input", refresh);
  }

  for (const id of GROUPED_FIELDS) {
    const input = document.getElementById(id);
    input.addEventListener("input", () => regroup(input));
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
    // The label already says dB, so the value is just the number.
    const input = document.getElementById("noise_max");
    const out = document.getElementById("noise_max_out");
    const sync = () => { out.textContent = NOISE_DB[+input.value] || "any"; };
    input.addEventListener("input", sync);
    sync();
  }

  document.getElementById("reset").onclick = () => {
    document.querySelectorAll("#filters input").forEach(i => {
      if (i.type === "checkbox") i.checked = false;
      else if (i.type === "range") i.value = 0;
      else i.value = "";
    });
    document.getElementById("noise_max").value = NOISE_ANY_STEP;
    Object.values(chosen).forEach(s => s.clear());
    document.querySelectorAll(".chip").forEach(c => c.setAttribute("aria-pressed", "false"));
    document.querySelectorAll(".slider output").forEach(o => { o.textContent = "any"; });
    load();
  };

  document.getElementById("sort").addEventListener("change", load);


  document.getElementById("layer-noise").onchange = e => {
    e.target.checked ? noiseLayer.addTo(map) : map.removeLayer(noiseLayer);
    document.getElementById("noise-legend").hidden = !e.target.checked;
  };
  document.getElementById("layer-areas").onchange = e => {
    e.target.checked ? areaLayer.addTo(map) : map.removeLayer(areaLayer);
  };
  document.getElementById("layer-stations").onchange = e => {
    e.target.checked ? stationLayer.addTo(map) : map.removeLayer(stationLayer);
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

    if (e.key === "Escape") {
      if (!document.getElementById("table-view").hidden) setTableView(false);
      else closeDetail();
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
                     loadNoise()]);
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
