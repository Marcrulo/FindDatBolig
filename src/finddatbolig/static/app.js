/* FindDatBolig - map, filters and the proximal-bus lookup. */

const kr = n => n == null ? "—" : n.toLocaleString("da-DK") + " kr";
const num = n => n == null ? "—" : n.toLocaleString("da-DK");
const metres = m => m == null ? "—" : m >= 1000 ? (m / 1000).toFixed(1) + " km" : m + " m";
// 80 metres a minute is the usual planning figure for walking.
const walk = m => m == null ? "" : Math.max(1, Math.round(m / 80)) + " min walk";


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

const state = {
  lines: {},          // ref -> {layer, colour, on}
  layerGroups: {},    // ref -> L.LayerGroup
  listings: [],
  markers: null,      // case_id -> L.Marker, for selecting from the table
  selected: null,     // the listing whose detail panel is open
  highlight: null,    // ring drawn around the selected house
  busLayer: null,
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

  for (const id of ["s_train_max", "metro_max", "letbane_max", "regional_max", "motorway_min"]) {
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

  drawHouses();
  if (!document.getElementById("table-view").hidden) drawTable();

  if (data.total > 0) clearStatus();
  else await explainEmptyResult();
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
  { keys: ["regional_max"], label: "Regional/IC", fmt: a => "≤ " + metres(a) },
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
    <div class="p">${kr(l.price)}</div>
    <div class="a">${l.address || ""}, ${l.zip_code || ""} ${l.city || ""}</div>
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
  { id: "motorway", label: "Motorway", colour: "#e07a3f", icon: "road" },
];

/* Glyphs rather than words, so the five sit in one row and read at a glance. */
const SYSTEM_ICONS = {
  train: '<path d="M10 2c3.9 0 6.4.5 6.4 3v6.6a2.6 2.6 0 0 1-2.6 2.6H6.2a2.6 2.6 0 0 1-2.6-2.6V5c0-2.5 2.5-3 6.4-3M6 5.8v3.4h8V5.8zm.9 5.1a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 0 0 0-2.4m6.2 0a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 0 0 0-2.4"/><path d="m6 15-1.7 2.8h2.2L8 15zm8 0 1.7 2.8h-2.2L12 15z"/>',
  metro: '<circle cx="10" cy="10" r="7.3" fill="none" stroke="currentColor" stroke-width="2.4"/><rect x="1.8" y="8.7" width="16.4" height="2.6" rx="0.6"/>',
  tram: '<path d="M10 2.2c3.3 0 5.5.6 5.5 2.8v7.6a2.4 2.4 0 0 1-2.4 2.4H6.9a2.4 2.4 0 0 1-2.4-2.4V5c0-2.2 2.2-2.8 5.5-2.8M6.6 5.6v3.6h6.8V5.6zM7.2 11a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 0 0 0-2.4m5.6 0a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 0 0 0-2.4"/><path d="M9.3 15.4h1.4v3.1H9.3z"/>',
  road: '<path d="M6.6 2.2h6.8l2.7 15.6h-3.8L11.3 8.4H8.7L7.5 17.8H3.7z"/><path d="M9.4 3h1.2v2.1H9.4zm0 4.4h1.2V10H9.4zm0 4.9h1.2v2.7H9.4z" fill="#171d26"/>',
};

async function loadSystems() {
  const box = document.getElementById("systems");
  if (!box) return;

  for (const system of SYSTEMS) {
    const group = L.layerGroup();
    state.layerGroups[system.id] = group;

    const geo = await fetchJson(`/api/geo/${system.id}`);
    if (geo && geo.features) {
      L.geoJSON(geo, {
        style: f => ({
          color: f.properties.colour || system.colour,
          weight: system.id === "motorway" ? (f.properties.link ? 1.5 : 3) : 4,
          opacity: system.id === "motorway" ? (f.properties.link ? 0.5 : 0.85) : 0.9,
        }),
      }).addTo(group);
    }

    const button = document.createElement("button");
    button.className = "system";
    button.style.setProperty("--system-colour", system.colour);
    button.setAttribute("aria-pressed", "false");
    button.title = system.label;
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
// Fixed: 500 m is about a six-minute walk, which is the question being asked.
const BUS_RADIUS_M = 500;

async function showBusesNear(lat, lon) {
  const radius = BUS_RADIUS_M;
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
    <span class="badge" style="background:${colour}">${label}</span>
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
        ${proximityRow("R", "#7a1128", l.nearest_regional, l.dist_regional_m)}
        ${proximityRow("MW", "#e07a3f", "Motorway", l.dist_motorway_m, true)}
      </div>
      ${l.title ? `<h2 class="eyebrow" style="margin-top:18px">${l.title}</h2>` : ""}
      <p class="detail-desc">${(l.description || "").slice(0, 900)}</p>
      <p class="detail-desc" style="margin-top:10px">Listed by ${l.realtor || "—"}</p>
      ${l.case_url ? `<a class="detail-link" href="${l.case_url}" target="_blank" rel="noopener">Open at the agent</a>` : ""}
    </div>`;

  document.getElementById("detail-close").onclick = closeDetail;

  const at = state.listings.findIndex(x => x.case_id === l.case_id);
  document.getElementById("detail-pos").textContent =
    at >= 0 ? `${at + 1} of ${num(state.listings.length)}` : "";
  document.getElementById("detail-prev").onclick = () => step(-1);
  document.getElementById("detail-next").onclick = () => step(1);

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
  ["dist_regional_m", "Regional", true, metres],
  ["days_on_market", "Days", true, num],
];

// Columns the API can sort on. The rest stay plain headers rather than
// looking clickable and doing nothing.
const SORTABLE_COLUMNS = new Set([
  "price", "price_per_area", "housing_area", "lot_area", "rooms",
  "year_built", "days_on_market", "dist_s_train_m", "dist_metro_m",
  "dist_letbane_m", "dist_regional_m",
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
  const head = COLUMNS.map(([key, label]) => {
    if (!SORTABLE_COLUMNS.has(key)) return `<th>${label}</th>`;
    const on = current[0] === key;
    const arrow = on ? (current[1] === "desc" ? " ▾" : " ▴") : "";
    return `<th class="sortable${on ? " on" : ""}" data-sort="${key}"
             title="Sort by ${label}">${label}${arrow}</th>`;
  }).join("");
  const rows = state.listings.map(l =>
    `<tr data-id="${l.case_id}">` +
    COLUMNS.map(([key, , isNum, fmt]) =>
      `<td class="${isNum ? "num" : ""}">${fmt ? fmt(l[key]) : (l[key] ?? "—")}</td>`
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

  for (const id of ["s_train_max", "metro_max", "letbane_max", "regional_max", "motorway_min"]) {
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


  document.getElementById("layer-areas").onchange = e => {
    e.target.checked ? areaLayer.addTo(map) : map.removeLayer(areaLayer);
  };
  document.getElementById("layer-stations").onchange = e => {
    e.target.checked ? stationLayer.addTo(map) : map.removeLayer(stationLayer);
  };

  const mapBtn = document.getElementById("view-map");
  const tableBtn = document.getElementById("view-table");
  /* The table is a full-height panel, so the map's floating controls would
     sit on top of it. They belong to the map, so they go away with it. */
  const setTableView = on => {
    document.getElementById("table-view").hidden = !on;
    document.body.classList.toggle("table-open", on);
    tableBtn.classList.toggle("active", on);
    mapBtn.classList.toggle("active", !on);
    if (on) drawTable();
  };
  mapBtn.onclick = () => setTableView(false);
  tableBtn.onclick = () => setTableView(true);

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

  await Promise.all([loadSystems(), loadStations(), loadHousingAreas()]);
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
