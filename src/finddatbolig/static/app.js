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

  const count = document.getElementById("count");
  const data = await fetchJson("/api/listings?" + apiParams());
  if (!data) {
    // Keep whatever is already drawn rather than blanking the map.
    count.textContent = "Search failed";
    return;
  }

  state.listings = data.listings;
  count.textContent =
    data.total > data.returned
      ? `${num(data.returned)} of ${num(data.total)}`
      : `${num(data.total)} homes`;
  drawHouses();
  if (!document.getElementById("table-view").hidden) drawTable();
}

/* ---------- houses on the map ---------- */

function pinIcon(listing) {
  // Anything above 60,000 kr/m2 is expensive for the region; worth seeing at
  // a glance without opening anything.
  const dear = listing.price_per_area > 60000;
  return L.divIcon({
    className: "",
    html: `<div class="house-pin${dear ? " dear" : ""}" style="width:13px;height:13px"></div>`,
    iconSize: [13, 13],
    iconAnchor: [7, 13],
  });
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
    <div class="p">${kr(l.price)}</div>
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
    ${l.image_url ? `<img class="detail-img" src="${l.image_url}" alt="">` : ""}
    <div class="detail-body">
      <p class="detail-price">${kr(l.price)}</p>
      <p class="detail-addr">${l.address || ""}, ${l.zip_code || ""} ${l.city || ""}
        &middot; ${TYPE_NAMES[l.address_type] || l.address_type || ""}</p>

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

  document.getElementById("detail-close").onclick = () => {
    detail.hidden = true;
    state.selected = null;
    if (state.highlight) map.removeLayer(state.highlight);
    state.highlight = null;
    clearBuses();
  };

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

function drawTable() {
  const head = COLUMNS.map(c => `<th>${c[1]}</th>`).join("");
  const rows = state.listings.map(l =>
    `<tr data-id="${l.case_id}">` + COLUMNS.map(([key, , isNum, fmt]) =>
      `<td class="${isNum ? "num" : ""}">${fmt ? fmt(l[key]) : (l[key] ?? "—")}</td>`
    ).join("") + "</tr>"
  ).join("");
  const view = document.getElementById("table-view");
  view.innerHTML = `<table><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table>`;
  view.querySelectorAll("tbody tr").forEach(tr => {
    tr.onclick = () => showDetail(tr.dataset.id);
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
    if (e.key !== "Escape") return;
    detail.hidden = true;
    state.selected = null;
    if (state.highlight) map.removeLayer(state.highlight);
    state.highlight = null;
    clearBuses();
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
