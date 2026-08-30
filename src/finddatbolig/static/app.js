/* FindDatBolig - map, filters and the proximal-bus lookup. */

const kr = n => n == null ? "—" : n.toLocaleString("da-DK") + " kr";
const num = n => n == null ? "—" : n.toLocaleString("da-DK");
const metres = m => m == null ? "—" : m >= 1000 ? (m / 1000).toFixed(1) + " km" : m + " m";
// 80 metres a minute is the usual planning figure for walking.
const walk = m => m == null ? "" : Math.max(1, Math.round(m / 80)) + " min walk";

/* The scraper records when it first saw each home, so "new" means new to you
   since you started running this - not the agent's own listing date. */
function isNew(listing) {
  if (!listing.first_seen_at) return false;
  return Date.now() - Date.parse(listing.first_seen_at) < 7 * 24 * 3600 * 1000;
}

// Boligsiden's own type names, in English and short enough for a chip.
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

/* A layer that has not been built yet answers 503; the map should still come
   up, just without that layer. */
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

/* Homes you have starred. Kept in the browser: it is a personal shortlist,
   and there is no account to attach it to. */
const shortlist = {
  ids: new Set(),
  load() {
    try {
      this.ids = new Set(JSON.parse(localStorage.getItem("shortlist") || "[]"));
    } catch { this.ids = new Set(); }
  },
  save() {
    try { localStorage.setItem("shortlist", JSON.stringify([...this.ids])); } catch {}
  },
  toggle(id) {
    this.ids.has(id) ? this.ids.delete(id) : this.ids.add(id);
    this.save();
    document.getElementById("shortlist-count").textContent = this.ids.size;
    return this.ids.has(id);
  },
  has(id) { return this.ids.has(id); },
};

const state = {
  lines: {},          // ref -> {layer, colour, on}
  layerGroups: {},    // ref -> L.LayerGroup
  listings: [],
  markers: null,      // case_id -> L.Marker, for selecting from the table
  selected: null,     // the listing whose detail panel is open
  highlight: null,    // ring drawn around the selected house
  busLayer: null,
  showingShortlist: false,
  ppaScale: null,    // [min, max] price per m2 across the current results
};

const map = L.map("map", { zoomControl: false }).setView([55.70, 12.45], 11);
L.control.zoom({ position: "bottomright" }).addTo(map);
// A muted base, so the line colours and markers are the only strong colour on
// screen. Esri's grey canvas needs no API key; CARTO's tiles now do.
const ESRI = "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas";
L.tileLayer(`${ESRI}/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}`, {
  attribution: "Esri, HERE, Garmin &copy; OpenStreetMap | transit: Rejseplanen | listings: Boligsiden",
  maxZoom: 16,
}).addTo(map);
// Street and place names ride above the route lines so they stay readable.
L.tileLayer(`${ESRI}/World_Light_Gray_Reference/MapServer/tile/{z}/{y}/{x}`, {
  maxZoom: 16,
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
const motorwayLayer = L.layerGroup();
const areaLayer = L.layerGroup();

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

const chosen = { types: new Set(), energy: new Set(), municipalities: new Set() };

function params() {
  const p = new URLSearchParams();
  const put = (k, v) => { if (v !== "" && v != null) p.set(k, v); };

  for (const id of [
    "price_min", "price_max", "area_min", "area_max", "lot_min", "lot_max",
    "rooms_min", "rooms_max", "year_min", "year_max", "ppa_min", "ppa_max",
    "expense_min", "expense_max", "dom_min", "dom_max", "q",
  ]) put(id, document.getElementById(id).value);

  for (const id of ["s_train_max", "metro_max", "letbane_max", "motorway_min"]) {
    const v = +document.getElementById(id).value;
    if (v > 0) p.set(id, v);           // 0 on the slider means "no limit"
  }

  for (const id of ["balcony", "elevator", "terrace", "price_drop"]) {
    if (document.getElementById(id).checked) p.set(id, "true");
  }

  for (const [key, set] of Object.entries(chosen)) {
    for (const v of set) p.append(key, v);
  }

  p.set("order", document.getElementById("sort").value);
  return p;
}

/* The API takes sort and desc as separate parameters. */
function apiParams() {
  if (state.showingShortlist) {
    const p = new URLSearchParams();
    // An empty shortlist must not fall through to "no filters, show all".
    p.append("ids", "");
    for (const id of shortlist.ids) p.append("ids", id);
    p.set("sort", "price");
    return p;
  }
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
  count.textContent = "Searching…";
  document.body.classList.add("busy");

  const data = await fetchJson("/api/listings?" + apiParams());
  document.body.classList.remove("busy");

  if (!data) {
    // Keep whatever is already drawn rather than blanking the map.
    count.textContent = "Search failed";
    setStatus("Could not reach the server. The map still shows the last results.");
    return;
  }

  state.listings = data.listings;
  count.textContent =
    data.total > data.returned
      ? `${num(data.returned)} of ${num(data.total)}`
      : `${num(data.total)} homes`;

  updatePpaScale(data.listings);
  drawHouses();
  if (!document.getElementById("table-view").hidden) drawTable();

  if (data.total > 0) clearStatus();
  else if (state.showingShortlist) {
    setStatus("Nothing starred yet. Open a home and press <code>s</code>, or click ☆ in the table.");
  } else {
    await explainEmptyResult();
  }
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
async function explainEmptyResult() {
  const active = activeFilters();
  if (!active.length) {
    setStatus("No homes in the database yet. Run <code>fdb ingest</code>.");
    return;
  }
  setStatus("No homes match. Working out which filter to relax…");

  const results = await Promise.all(active.map(async f => {
    const p = apiParams();
    f.keys.forEach(k => p.delete(k));
    const r = await fetchJson("/api/listings?" + p + "&limit=1");
    return { filter: f, total: r ? r.total : 0 };
  }));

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
  { keys: ["ppa_min", "ppa_max"], label: "kr/m²", fmt: (a, b) => range(a, b, num) },
  { keys: ["area_min", "area_max"], label: "Size", fmt: (a, b) => range(a, b, v => v + " m²") },
  { keys: ["lot_min", "lot_max"], label: "Lot", fmt: (a, b) => range(a, b, v => v + " m²") },
  { keys: ["rooms_min", "rooms_max"], label: "Rooms", fmt: range },
  { keys: ["year_min", "year_max"], label: "Built", fmt: range },
  { keys: ["expense_min", "expense_max"], label: "Expense", fmt: (a, b) => range(a, b, kr) },
  { keys: ["dom_min", "dom_max"], label: "Days listed", fmt: range },
  { keys: ["s_train_max"], label: "S-train", fmt: a => "≤ " + metres(a) },
  { keys: ["metro_max"], label: "Metro", fmt: a => "≤ " + metres(a) },
  { keys: ["letbane_max"], label: "Letbane", fmt: a => "≤ " + metres(a) },
  { keys: ["motorway_min"], label: "From motorway", fmt: a => "≥ " + metres(a) },
  { keys: ["types"], label: "Type", fmt: (...v) => v.map(t => TYPE_NAMES[t] || t).join(", ") },
  { keys: ["energy"], label: "Energy", fmt: (...v) => v.join(", ") },
  { keys: ["municipalities"], label: "Area", fmt: (...v) => v.length + " selected" },
  { keys: ["balcony"], label: "Balcony", fmt: () => "yes" },
  { keys: ["elevator"], label: "Lift", fmt: () => "yes" },
  { keys: ["terrace"], label: "Terrace", fmt: () => "yes" },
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
  // The shortlist deliberately ignores the filters, so showing them here
  // would claim they are narrowing a list they have no part in.
  if (state.showingShortlist) {
    bar.hidden = false;
    bar.innerHTML = `<span class="active-chip static">★ Shortlist &mdash; filters not applied</span>`;
    return;
  }
  const active = activeFilters();
  if (!active.length) { bar.hidden = true; bar.innerHTML = ""; return; }

  bar.hidden = false;
  bar.innerHTML = active.map(f =>
    `<button class="active-chip" data-keys="${f.keys.join(",")}" title="Remove this filter">
       <span class="k">${f.label}</span> ${f.text} <span class="x">&times;</span>
     </button>`
  ).join("") + `<button class="active-chip clear-all">Clear all</button>`;

  bar.querySelectorAll(".active-chip[data-keys]").forEach(b => {
    b.onclick = () => { clearKeys(b.dataset.keys.split(",")); load(); };
  });
  bar.querySelector(".clear-all").onclick = () => document.getElementById("reset").click();
}

/* ---------- houses on the map ---------- */

/* Five steps from cheap to dear, by price per m2. A fixed threshold told you
   almost nothing: what counts as expensive depends on what you are looking
   at, so the scale follows the current results and the legend says what the
   ends mean. */
/* One hue, light to dark, so the steps read as an order rather than as five
   unrelated colours - and magenta because every other hue on this map already
   belongs to a line. Two sets of steps from the same hue: the markers sit on
   a pale grey basemap, the histogram on the dark sidebar, and a ramp that
   clears one surface disappears into the other. Both were checked against
   their own background rather than eyeballed. */
const PPA_COLOURS = ["#c25f97", "#9c3c72", "#71234e", "#4e1436", "#2c0a1e"];
const PPA_COLOURS_DARK = ["#f7c9e0", "#ea9cc4", "#d873a5", "#c25f97", "#9c3c72"];

function ppaBand(value, scale) {
  if (!scale || value == null) return null;
  const [lo, hi] = scale;
  const t = hi > lo ? (value - lo) / (hi - lo) : 0;
  return Math.min(4, Math.max(0, Math.floor(t * 5)));
}

function ppaColour(listing) {
  const band = ppaBand(listing.price_per_area, state.ppaScale);
  return band == null ? "#7a869a" : PPA_COLOURS[band];
}

function pinIcon(listing) {
  const starred = shortlist.has(listing.case_id);
  return L.divIcon({
    className: "",
    html: `<div class="house-pin${starred ? " starred" : ""}" style="width:13px;height:13px;background:${ppaColour(listing)}"></div>`,
    iconSize: [13, 13],
    iconAnchor: [7, 13],
  });
}

/* The colour scale is set from the 5th to 95th percentile so a handful of
   outliers cannot flatten everything else into one colour. */
function updatePpaScale(listings) {
  const values = listings.map(l => l.price_per_area).filter(v => v != null).sort((a, b) => a - b);
  if (!values.length) { state.ppaScale = null; return; }
  const at = q => values[Math.floor(q * (values.length - 1))];
  state.ppaScale = [at(0.05), at(0.95)];
  document.getElementById("legend-lo").textContent = num(at(0.05));
  document.getElementById("legend-hi").textContent = num(at(0.95));
  drawDistribution(values);
}

/* ---------- price-per-m2 distribution ---------- */

const DIST = { w: 260, h: 62, floor: 50, bins: 26, gap: 2 };

/* A histogram of what the current filters actually returned. The filters say
   what you asked for; this says what is out there - whether 45,000 kr/m2 is
   ordinary or the cheap end depends entirely on which homes you are looking
   at, and no fixed threshold can tell you that. */
function drawDistribution(values) {
  const fig = document.getElementById("dist");
  const svg = document.getElementById("dist-svg");
  if (values.length < 20) { fig.hidden = true; return; }
  fig.hidden = false;

  const at = q => values[Math.floor(q * (values.length - 1))];
  // Clamped to the 1st-99th percentile: a handful of extreme homes would
  // otherwise squash everything else into the first bin.
  const lo = at(0.01), hi = at(0.99);
  const counts = new Array(DIST.bins).fill(0);
  for (const v of values) {
    const t = hi > lo ? (v - lo) / (hi - lo) : 0;
    counts[Math.min(DIST.bins - 1, Math.max(0, Math.floor(t * DIST.bins)))]++;
  }
  const peak = Math.max(...counts);
  const bw = DIST.w / DIST.bins;

  state.dist = { lo, hi, counts, values };

  svg.innerHTML = counts.map((n, i) => {
    const height = peak ? (n / peak) * DIST.floor : 0;
    const x = i * bw;
    const mid = lo + ((i + 0.5) / DIST.bins) * (hi - lo);
    const band = ppaBand(mid, state.ppaScale) ?? 0;
    // 4px rounded top on the data end, square where it meets the baseline.
    const from = Math.round(lo + (i / DIST.bins) * (hi - lo));
    const to = Math.round(lo + ((i + 1) / DIST.bins) * (hi - lo));
    // The end bins also hold everything clamped in from beyond the domain,
    // so they should not claim to be an ordinary slice of it.
    const label = i === 0 ? `under ${num(to)}`
      : i === DIST.bins - 1 ? `${num(from)} and above`
      : `${num(from)}–${num(to)}`;
    return `<path d="${barPath(x, DIST.floor - height, bw - DIST.gap, height)}"
              fill="${PPA_COLOURS_DARK[band]}"><title>${label} kr/m² · ${n} home${n === 1 ? "" : "s"}</title></path>`;
  }).join("") + `<line x1="0" y1="${DIST.floor}" x2="${DIST.w}" y2="${DIST.floor}"
                   stroke="#2c3644" stroke-width="1"/>`;

  document.getElementById("dist-lo").textContent = num(Math.round(lo));
  document.getElementById("dist-hi").textContent = num(Math.round(hi)) + " kr/m²";
  markDistribution(state.selected);
}

/* A rounded-top bar: square where it meets the baseline, 4px radius on the
   data end, and never a radius taller than the bar itself. */
function barPath(x, y, w, h) {
  const r = Math.min(4, h, w / 2);
  if (h <= 0) return "";
  return `M${x},${y + h} V${y + r} Q${x},${y} ${x + r},${y} H${x + w - r} `
       + `Q${x + w},${y} ${x + w},${y + r} V${y + h} Z`;
}

/* Where the open home sits in that distribution, as a line and a percentile.
   The percentile is the part that answers the question. */
function markDistribution(listing) {
  const svg = document.getElementById("dist-svg");
  const note = document.getElementById("dist-note");
  svg.querySelectorAll(".dist-marker").forEach(el => el.remove());
  if (!listing || !state.dist || listing.price_per_area == null) {
    note.textContent = "";
    return;
  }

  const { lo, hi, values } = state.dist;
  const v = listing.price_per_area;
  const x = Math.max(1, Math.min(DIST.w - 1,
    ((v - lo) / (hi - lo)) * DIST.w));
  const below = values.filter(o => o < v).length;
  const pct = Math.round((below / values.length) * 100);

  svg.insertAdjacentHTML("beforeend",
    `<line class="dist-marker" x1="${x}" y1="0" x2="${x}" y2="${DIST.floor + 4}"
       stroke="#00a0af" stroke-width="2" stroke-linecap="round"/>`);
  note.innerHTML = `This home: <b>${num(v)} kr/m²</b> — ` +
    (pct <= 50
      ? `cheaper than ${100 - pct}% of these results`
      : `dearer than ${pct}% of these results`);
}

function drawHouses() {
  houses.clearLayers();
  state.markers = new Map();
  const markers = state.listings.map(l => {
    const m = L.marker([l.lat, l.lon], { icon: pinIcon(l) });
    m.bindPopup(() => popupHtml(l), { closeButton: false });
    m.on("click", () => showDetail(l.case_id));
    state.markers.set(l.case_id, m);
    return m;
  });
  houses.addLayers(markers);
}

/* Put the map on one specific house: open its cluster, ring it, and show its
   popup. Panning to the neighbourhood and leaving the reader to guess which
   of forty pins they clicked is not the same thing. */
function focusListing(listing) {
  if (state.highlight) map.removeLayer(state.highlight);
  state.highlight = L.circleMarker([listing.lat, listing.lon], {
    radius: 15,
    color: "#00a0af",
    weight: 3,
    opacity: 0.95,
    fill: false,
    className: "selected-ring",
    interactive: false,
  }).addTo(map);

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
    ${l.image_url ? `<img src="${l.image_url}" alt="">` : ""}
    <div class="p">${kr(l.price)}${isNew(l) ? ` <span class="new-badge">New</span>` : ""}</div>
    <div class="a">${l.address || ""}, ${l.zip_code || ""} ${l.city || ""}</div>
    <div class="a">${num(l.housing_area)} m² &middot; ${num(l.rooms)} rooms &middot; ${num(l.price_per_area)} kr/m²</div>
  </div>`;
}

/* ---------- line bullets and route layers ---------- */

async function loadLines() {
  const bullets = document.getElementById("line-bullets");
  for (const layer of ["s_train", "metro", "letbane"]) {
    const geo = await fetchJson(`/api/geo/${layer}`);
    if (!geo || !geo.features) continue;

    for (const f of geo.features.sort((a, b) => a.properties.ref.localeCompare(b.properties.ref))) {
      const { ref, colour } = f.properties;
      const group = L.geoJSON(f, {
        style: { color: colour, weight: layer === "letbane" ? 5 : 4, opacity: 0.9 },
      });
      state.layerGroups[layer + ":" + ref] = group;

      const b = document.createElement("button");
      b.className = "bullet" + (layer === "letbane" ? " letbane" : "");
      b.style.background = colour;
      b.textContent = layer === "letbane" ? "L" : ref;
      b.title = f.properties.name || ref;
      b.setAttribute("aria-pressed", "false");
      b.addEventListener("click", () => {
        const on = b.getAttribute("aria-pressed") === "true";
        b.setAttribute("aria-pressed", String(!on));
        if (on) map.removeLayer(group); else group.addTo(map);
      });
      bullets.appendChild(b);
    }
  }
}

async function loadStations() {
  const stations = await fetchJson("/api/stations");
  if (!stations) return;
  for (const s of stations) {
    L.marker([s.lat, s.lon], {
      icon: L.divIcon({
        className: "",
        html: `<div class="station-dot" style="width:9px;height:9px"></div>`,
        iconSize: [9, 9],
      }),
      title: s.name,
    }).bindTooltip(`${s.name} (${s.system.replace("_", "-")})`).addTo(stationLayer);
  }
}

async function loadMotorways() {
  const geo = await fetchJson("/api/geo/motorway");
  if (!geo) return;
  L.geoJSON(geo, {
    style: f => ({
      color: f.properties.colour,
      weight: f.properties.link ? 1.5 : 3,
      opacity: f.properties.link ? 0.5 : 0.85,
    }),
  }).addTo(motorwayLayer);
}

/* ---------- designated housing areas ---------- */

async function loadHousingAreas() {
  const geo = await fetchJson("/api/geo/housing_areas");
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
        <div class="area-tag" style="background:${AREA_STYLE[p.category]}">${p.category_label}</div>
        <div class="p" style="font-size:17px">${p.name}</div>
        <div class="a">${p.municipality} &middot; ${num(p.residents)} residents</div>
        <div class="a">${p.category_danish}, official list of 1 Dec 2025</div>
        <div class="a">${p.precision === "area"
          ? (p.shape === "boundary"
              ? "Outline from OpenStreetMap. Approximate - the ministry publishes no boundaries."
              : "Location from OpenStreetMap. Extent not mapped.")
          : `Approximate location, taken from &ldquo;${p.matched}&rdquo; &mdash; a feature named after the estate, not the estate itself.`}</div>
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
async function showBusesNear(lat, lon) {
  const radius = +document.getElementById("bus-radius").value;
  const box = document.getElementById("bus-result");
  box.hidden = false;
  box.innerHTML = `<div class="bus-row">Looking…</div>`;

  const geo = await fetchJson(`/api/bus/near?lat=${lat}&lon=${lon}&radius=${radius}`);
  if (!geo) { box.innerHTML = `<div class="bus-row">Could not load routes.</div>`; return; }

  if (state.busLayer) map.removeLayer(state.busLayer);

  state.busLayer = L.geoJSON(geo, {
    style: { color: BUS_YELLOW, weight: 3.5, opacity: 0.95, lineCap: "round" },
  }).addTo(map);

  if (!geo.features.length) {
    box.innerHTML = `<div class="bus-row">No bus routes within ${metres(radius)}.</div>`;
    return;
  }
  box.innerHTML = geo.features.map(f =>
    `<div class="bus-row"><span class="bus-badge">${f.properties.ref}</span>
     <span>${metres(f.properties.distance_m)}</span></div>`
  ).join("");
}

/* ---------- detail panel ---------- */

function closeDetail() {
  detail.hidden = true;
  state.selected = null;
  markDistribution(null);
  if (state.highlight) map.removeLayer(state.highlight);
  state.highlight = null;
  clearBuses();
}

/* Walk the current results in the order they are sorted, so j and k move
   through "cheapest first" or "closest to an S-train" as displayed. */
function step(delta) {
  if (!state.listings.length) return;
  const current = state.selected
    ? state.listings.findIndex(l => l.case_id === state.selected.case_id)
    : -1;
  const next = current < 0
    ? (delta > 0 ? 0 : state.listings.length - 1)
    : (current + delta + state.listings.length) % state.listings.length;
  showDetail(state.listings[next].case_id);
}

const detail = document.getElementById("detail");

function proximityRow(label, colour, name, dist, square) {
  if (dist == null) return "";
  return `<div class="prox-row">
    <span class="bullet${square ? " letbane" : ""}" style="background:${colour}">${label}</span>
    <span>${name || "—"}</span>
    <span class="walk">${metres(dist)} &middot; ${walk(dist)}</span>
  </div>`;
}

async function showDetail(caseId) {
  const l = await fetchJson("/api/listing/" + caseId);
  if (!l) return;
  state.selected = l;
  detail.hidden = false;
  detail.innerHTML = `
    <button class="detail-close" id="detail-close">Close</button>
    <button class="detail-star${shortlist.has(l.case_id) ? " on" : ""}" id="detail-star"
            title="Star this home (s)">${shortlist.has(l.case_id) ? "★" : "☆"}</button>
    ${l.image_url ? `<img class="detail-img" src="${l.image_url}" alt="">` : ""}
    <div class="detail-body">
      <p class="detail-price">${kr(l.price)}</p>
      <p class="detail-addr">${l.address || ""}, ${l.zip_code || ""} ${l.city || ""}
        &middot; ${TYPE_NAMES[l.address_type] || l.address_type || ""}</p>
      <div class="detail-nav">
        <button id="detail-prev" title="Previous result (k)">&#8249; Prev</button>
        <span class="muted" id="detail-pos"></span>
        <button id="detail-next" title="Next result (j)">Next &#8250;</button>
      </div>

      <dl class="spec">
        <div><dt>Living space</dt><dd>${num(l.housing_area)} m²</dd></div>
        <div><dt>Price per m²</dt><dd>${num(l.price_per_area)} kr</dd></div>
        <div><dt>Lot</dt><dd>${num(l.lot_area)} m²</dd></div>
        <div><dt>Basement</dt><dd>${num(l.basement_area)} m²</dd></div>
        <div><dt>Rooms</dt><dd>${num(l.rooms)}</dd></div>
        <div><dt>Floors</dt><dd>${num(l.floors)}</dd></div>
        <div><dt>Built</dt><dd>${l.year_built || "—"}</dd></div>
        <div><dt>Energy</dt><dd>${l.energy_label || "—"}</dd></div>
        <div><dt>Monthly expense</dt><dd>${num(l.monthly_expense)} kr</dd></div>
        <div><dt>Net mortgage</dt><dd>${num(l.net_mortgage)} kr</dd></div>
        <div><dt>Days listed</dt><dd>${num(l.days_on_market)}</dd></div>
        <div><dt>Price change</dt><dd>${l.price_change_pct ? l.price_change_pct + " %" : "None"}</dd></div>
        <div><dt>Public valuation</dt><dd>${num(l.latest_valuation)} kr</dd></div>
        <div><dt>Council tax</dt><dd>${l.council_tax_pct ?? "—"} %</dd></div>
      </dl>

      <h2 class="eyebrow">Nearest transit</h2>
      <div class="proximity">
        ${proximityRow("S", S_TRAIN_RED, l.nearest_s_train, l.dist_s_train_m)}
        ${proximityRow("M", "#009cd3", l.nearest_metro, l.dist_metro_m)}
        ${proximityRow("L", "#00a0af", l.nearest_letbane, l.dist_letbane_m, true)}
        ${proximityRow("MW", "#e07a3f", "Motorway", l.dist_motorway_m, true)}
      </div>
      ${l.title ? `<h2 class="eyebrow" style="margin-top:18px">${l.title}</h2>` : ""}
      <p class="detail-desc">${(l.description || "").slice(0, 900)}</p>
      <p class="detail-desc" style="margin-top:10px">Listed by ${l.realtor || "—"}</p>
      ${l.case_url ? `<a class="detail-link" href="${l.case_url}" target="_blank" rel="noopener">Open at the agent</a>` : ""}
    </div>`;

  document.getElementById("detail-star").onclick = e => {
    const on = shortlist.toggle(l.case_id);
    e.currentTarget.textContent = on ? "★" : "☆";
    e.currentTarget.classList.toggle("on", on);
    const marker = state.markers && state.markers.get(l.case_id);
    if (marker) marker.setIcon(pinIcon(l));
    if (state.showingShortlist) load();
  };

  document.getElementById("detail-close").onclick = closeDetail;

  const at = state.listings.findIndex(x => x.case_id === l.case_id);
  document.getElementById("detail-pos").textContent =
    at >= 0 ? `${at + 1} of ${num(state.listings.length)}` : "";
  document.getElementById("detail-prev").onclick = () => step(-1);
  document.getElementById("detail-next").onclick = () => step(1);

  markDistribution(l);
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
  ["energy_label", "Energy", false],
  ["dist_s_train_m", "S-train", true, metres],
  ["dist_metro_m", "Metro", true, metres],
  ["dist_letbane_m", "Letbane", true, metres],
  ["days_on_market", "Days", true, num],
];

// Columns the API can sort on. The rest stay plain headers rather than
// looking clickable and doing nothing.
const SORTABLE_COLUMNS = new Set([
  "price", "price_per_area", "housing_area", "lot_area", "rooms",
  "year_built", "days_on_market", "dist_s_train_m", "dist_metro_m",
  "dist_letbane_m",
]);

/* Clicking a header sorts by it, and clicking again reverses. The sort is
   the one the API applies, so it orders the whole result set and not just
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
  const head = `<th class="star-col"></th>` + COLUMNS.map(([key, label]) => {
    if (!SORTABLE_COLUMNS.has(key)) return `<th>${label}</th>`;
    const on = current[0] === key;
    const arrow = on ? (current[1] === "desc" ? " ▾" : " ▴") : "";
    return `<th class="sortable${on ? " on" : ""}" data-sort="${key}"
             title="Sort by ${label}">${label}${arrow}</th>`;
  }).join("");
  const rows = state.listings.map(l =>
    `<tr data-id="${l.case_id}">` +
    `<td class="star-col"><button class="row-star${shortlist.has(l.case_id) ? " on" : ""}"
       data-id="${l.case_id}" title="Star">${shortlist.has(l.case_id) ? "★" : "☆"}</button></td>` +
    COLUMNS.map(([key, , isNum, fmt]) => {
      const value = fmt ? fmt(l[key]) : (l[key] ?? "—");
      const badge = key === "address" && isNew(l) ? ` <span class="new-badge">New</span>` : "";
      return `<td class="${isNum ? "num" : ""}">${value}${badge}</td>`;
    }).join("") + "</tr>"
  ).join("");
  const view = document.getElementById("table-view");
  view.innerHTML = `<table><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table>`;

  view.querySelectorAll("tbody tr").forEach(tr => {
    tr.onclick = e => {
      if (e.target.closest(".row-star")) return;
      showDetail(tr.dataset.id);
    };
  });
  view.querySelectorAll("th.sortable").forEach(th => {
    th.onclick = () => sortByColumn(th.dataset.sort);
  });
  view.querySelectorAll(".row-star").forEach(b => {
    b.onclick = () => {
      const on = shortlist.toggle(b.dataset.id);
      b.textContent = on ? "★" : "☆";
      b.classList.toggle("on", on);
      const listing = state.listings.find(l => l.case_id === b.dataset.id);
      const marker = state.markers && state.markers.get(b.dataset.id);
      if (marker && listing) marker.setIcon(pinIcon(listing));
      if (state.showingShortlist) load();
    };
  });
}

/* ---------- wiring ---------- */

async function init() {
  shortlist.load();
  const meta = await (await fetch("/api/meta")).json();
  document.getElementById("brand-sub").textContent =
    `${num(meta.bounds.total)} homes · scraped ${(meta.bounds.updated_at || "").slice(0, 10)}`;

  buildChips("types", meta.types.map(t => ({
    value: t.value, label: TYPE_NAMES[t.value] || t.value, count: t.count,
  })));
  buildChips("energy", meta.energy.map(e => ({ value: e, label: e })));
  buildChips("municipalities", meta.municipalities.map(m => ({
    value: m.value, label: m.name, count: m.count,
  })));

  for (const el of document.querySelectorAll("#filters input, #filters select")) {
    el.addEventListener("input", refresh);
  }

  for (const id of ["s_train_max", "metro_max", "letbane_max", "motorway_min"]) {
    const input = document.getElementById(id);
    const out = document.getElementById(id + "_out");
    // The motorway slider reads the other way round - a minimum distance.
    const sign = id.endsWith("_min") ? "≥ " : "≤ ";
    const sync = () => { out.textContent = +input.value === 0 ? "any" : sign + metres(+input.value); };
    input.addEventListener("input", sync);
    sync();
  }

  document.getElementById("reset").onclick = () => {
    document.querySelectorAll("#filters input").forEach(i => {
      if (i.type === "checkbox") i.checked = false;
      else if (i.type === "range") i.value = 0;
      else i.value = "";
    });
    Object.values(chosen).forEach(s => s.clear());
    document.querySelectorAll(".chip").forEach(c => c.setAttribute("aria-pressed", "false"));
    document.querySelectorAll(".slider output").forEach(o => { o.textContent = "any"; });
    load();
  };

  document.getElementById("sort").addEventListener("change", load);

  document.getElementById("bus-radius").addEventListener("change", () => {
    if (state.selected) showBusesNear(state.selected.lat, state.selected.lon);
  });

  document.getElementById("layer-motorway").onchange = e => {
    e.target.checked ? motorwayLayer.addTo(map) : map.removeLayer(motorwayLayer);
  };
  document.getElementById("layer-areas").onchange = e => {
    e.target.checked ? areaLayer.addTo(map) : map.removeLayer(areaLayer);
  };
  document.getElementById("layer-stations").onchange = e => {
    e.target.checked ? stationLayer.addTo(map) : map.removeLayer(stationLayer);
  };

  document.getElementById("shortlist-count").textContent = shortlist.ids.size;
  document.getElementById("view-shortlist").onclick = e => {
    state.showingShortlist = !state.showingShortlist;
    e.currentTarget.classList.toggle("active", state.showingShortlist);
    load();
  };

  const mapBtn = document.getElementById("view-map");
  const tableBtn = document.getElementById("view-table");
  mapBtn.onclick = () => {
    document.getElementById("table-view").hidden = true;
    mapBtn.classList.add("active"); tableBtn.classList.remove("active");
  };
  tableBtn.onclick = () => {
    document.getElementById("table-view").hidden = false;
    tableBtn.classList.add("active"); mapBtn.classList.remove("active");
    drawTable();
  };

  document.addEventListener("keydown", e => {
    // Never steal a key from someone typing in a filter box.
    const typing = /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName);

    if (e.key === "Escape") {
      closeDetail();
      return;
    }
    if (typing || e.metaKey || e.ctrlKey || e.altKey) return;

    if (e.key === "j" || e.key === "k") {
      e.preventDefault();
      step(e.key === "j" ? 1 : -1);
    } else if (e.key === "s" && state.selected) {
      e.preventDefault();
      document.getElementById("detail-star").click();
    } else if (e.key === "/") {
      e.preventDefault();
      document.getElementById("q").focus();
    }
  });

  document.getElementById("filters-toggle").onclick = () =>
    document.getElementById("filters").classList.toggle("open");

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
  collapse.onclick = () => setCollapsed(true);
  reopen.onclick = () => setCollapsed(false);
  try {
    if (localStorage.getItem("filtersCollapsed")) setCollapsed(true);
  } catch {}

  await Promise.all([loadLines(), loadStations(), loadMotorways(), loadHousingAreas()]);
  restoreFromUrl();
  load();
}

function buildChips(containerId, items) {
  const box = document.getElementById(containerId);
  for (const item of items) {
    const b = document.createElement("button");
    b.className = "chip";
    b.setAttribute("aria-pressed", "false");
    b.innerHTML = `${item.label}${item.count ? `<span class="n">${item.count}</span>` : ""}`;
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

function restoreFromUrl() {
  const p = new URLSearchParams(location.search);

  const sortSelect = document.getElementById("sort");
  // `sort` and `desc` are the older, split form of the same thing, still
  // sitting in any bookmark or history entry made before the change.
  const order =
    p.get("order") ||
    (p.get("sort") ? p.get("sort") + (p.get("desc") ? ":desc" : "") : null);
  // Only accept an order the select actually offers; anything else would
  // leave it blank and the next request would ask the API to sort by nothing.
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
