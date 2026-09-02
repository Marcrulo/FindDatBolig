/* Does the page actually start up?
 *
 * This exists because it did not, once, and nothing told me. A regex meant to
 * delete one function took 277 lines with it, including the one that draws the
 * markers. The file still parsed, so a syntax check passed; every unit test
 * passed, because they only touch pure helpers. The page loaded, and was
 * empty.
 *
 * init() awaits everything in one Promise.all, so a single missing function
 * rejects the lot and the listings are never drawn. That is the failure this
 * catches: run init() against stub fetches and assert it finished, built its
 * controls, and asked for the homes.
 */
import assert from "assert";
import fs from "fs";

const appended = [];

/* Classes are remembered rather than discarded: which classes an element ends
   up carrying is the whole answer to "did the narrow-screen branch run?". */
function classList() {
  const on = new Set();
  return {
    add: (c) => on.add(c),
    remove: (c) => on.delete(c),
    toggle: (c, force) => {
      const next = force === undefined ? !on.has(c) : force;
      next ? on.add(c) : on.delete(c);
      return next;
    },
    contains: (c) => on.has(c),
  };
}

function node(tag = "div") {
  return {
    tagName: tag.toUpperCase(), style: { setProperty() {} }, dataset: {},
    options: [], classList: classList(),
    appendChild(c) { appended.push(c); return c; },
    addEventListener() {}, setAttribute() {}, getAttribute: () => "false",
    querySelectorAll: () => [], querySelector: () => node(),
    insertAdjacentHTML() {}, focus() {}, add() {},
    value: "", textContent: "", innerHTML: "", hidden: false,
    type: "text", checked: false,
  };
}

const registry = {};
const body = node("body");
globalThis.document = {
  getElementById: (id) => (registry[id] ||= node()),
  querySelector: () => node(),
  querySelectorAll: () => [],
  createElement: (t) => node(t),
  addEventListener() {},
  body,
};

/* One media query object the app holds on to and the test can flip, plus the
   listeners it registered, so a test can say "the window just got narrow". */
const media = { matches: false, addEventListener(_type, fn) { media.fired.push(fn); },
                removeEventListener() {}, fired: [] };
globalThis.matchMedia = () => media;
globalThis.window = globalThis;
globalThis.location = { search: "" };
globalThis.history = { replaceState() {} };
globalThis.localStorage = { getItem: () => null, setItem() {} };
globalThis.setTimeout = (fn) => { if (fn) fn(); return 0; };
globalThis.CSS = { escape: (s) => s };
globalThis.Option = function () {};
const leaflet = new Proxy(function () {}, {
  get: () => leaflet, apply: () => leaflet, construct: () => leaflet,
});
globalThis.L = leaflet;

/* One set of bodies, two runs: the happy path, then a run where the host does
   not have the homes file. */
const bodyFor = (u) =>
  u.includes("data/meta.json")
    ? { types: [], municipalities: [], energy: [], bounds: { total: 0 },
        view_bbox: [55.45, 11.95, 56.06, 12.75] }
    : u.includes("data/listings.json")
    ? [{ case_id: "a", lat: 55.7, lon: 12.5, price: 1 }]
    : u.includes("data/stations.json") ? []
    : u.includes("data/geo") ? { type: "FeatureCollection", features: [] }
    : {};

const asked = [];
const stubFetch = (missing) => async (url) => {
  const u = String(url);
  asked.push(u.split("?")[0]);
  if (missing && u.includes(missing)) {
    return { ok: false, status: 404, json: async () => ({}) };
  }
  return { ok: true, status: 200, json: async () => bodyFor(u) };
};
globalThis.fetch = stubFetch(null);

const source = fs.readFileSync("src/finddatbolig/static/app.js", "utf8");
const run = () =>
  new Function(
    `return (async () => { ${source.replace(/\ninit\(\);\s*$/, "")}\n await init(); })()`
  )();

let failed = 0;
function report(name, fn) {
  try { fn(); console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message}`); }
}

try {
  await run();
  console.log("ok   init() runs to completion");
} catch (e) {
  failed++;
  console.log(`FAIL init() threw: ${e.constructor.name}: ${e.message}`);
}

const checks = {
  "it asks for the homes once, as a file"() {
    assert.ok(asked.includes("data/listings.json"),
      `never fetched data/listings.json; asked for ${JSON.stringify(asked)}`);
  },
  "it asks for nothing under /api"() {
    // There is no server to answer. An absolute path would also 404 on
    // Pages, which serves the site from /FindDatBolig/, not from /.
    const server = asked.filter((u) => u.includes("/api") || u.startsWith("/"));
    assert.deepStrictEqual(server, [],
      `still asking a server for ${JSON.stringify(server)}`);
  },
  "it keeps the homes it fetched"() {
    // The count is the only place the payload becomes visible: one listing in
    // means "1 homes" out. Fetching the file and dropping it reads "0 homes",
    // which is what every other check here would happily accept.
    assert.strictEqual(document.getElementById("count").textContent, "1 homes",
      "the fetched listings never reached state.all");
  },
  "it builds one toggle per transit system"() {
    const buttons = appended.filter((n) => n.tagName === "BUTTON");
    assert.ok(buttons.length >= 5,
      `expected at least 5 system toggles, built ${buttons.length}`);
  },
  "it loads every system layer"() {
    for (const layer of ["s_train", "metro", "regional", "letbane", "motorway"]) {
      assert.ok(asked.includes(`data/geo/${layer}.geojson`), `never fetched ${layer}`);
    }
  },

  /* Below 860px the table's own buttons are gone, so a window that becomes
     narrow while the table is open would leave you inside it with nothing to
     press. */
  "a window turning narrow puts the table away"() {
    registry["view-table"].onclick();
    assert.strictEqual(registry["table-view"].hidden, false,
      "the table never opened, so this proves nothing about closing it");

    assert.ok(media.fired.length, "nothing is watching for the window to get narrow");
    media.matches = true;
    media.fired.forEach((fn) => fn({ matches: true }));

    assert.strictEqual(registry["table-view"].hidden, true,
      "went narrow with the table open and stayed in the table");
    media.matches = false;
  },

  /* On a narrow screen the filters are a sheet over the map, so its close
     button has to slide the sheet away - not engage the desktop collapse,
     which hides the column and reveals a "Filters" button of its own. */
  "the close button dismisses the filter sheet on a narrow screen"() {
    registry["filters-toggle"].onclick();
    assert.ok(registry.filters.classList.contains("open"),
      "the sheet never opened, so this proves nothing about closing it");

    media.matches = true;
    registry.collapse.onclick();

    assert.ok(!registry.filters.classList.contains("open"),
      "the close button left the filter sheet open");
    assert.ok(!body.classList.contains("filters-collapsed"),
      "closing the sheet collapsed the desktop column instead");
    media.matches = false;
  },
};

for (const [name, fn] of Object.entries(checks)) report(name, fn);

/* Second run: the homes file is not there. Every listing lives in one file
   now, so losing it empties the page - and an empty page is indistinguishable
   from an empty database unless the page says which happened. It must not
   claim the database is empty, because it is not. */
for (const key of Object.keys(registry)) delete registry[key];
appended.length = 0;
globalThis.fetch = stubFetch("data/listings.json");

let threw = null;
try { await run(); } catch (e) { threw = e; }

report("a missing homes file does not claim the database is empty", () => {
  assert.strictEqual(threw, null, `init() threw: ${threw && threw.message}`);
  const status = registry.status ? String(registry.status.innerHTML) : "";
  assert.ok(!/database/i.test(status),
    `blamed the database for a failed download: ${JSON.stringify(status)}`);
  assert.match(status, /could not load/i,
    `said nothing about the failed download; status was ${JSON.stringify(status)}`);
});

/* Third run: a narrow screen, opened by someone who collapsed the filters on
   a wide one. Collapsing hides the column outright and leaves the "reopen"
   button to bring it back - a button the narrow layout does not show, because
   its own "Filters" toggle does that job. Restoring the collapse here would
   hide the filters with nothing left that can reach them. */
for (const key of Object.keys(registry)) delete registry[key];
appended.length = 0;
media.matches = true;
globalThis.fetch = stubFetch(null);
globalThis.localStorage = { getItem: () => "1", setItem() {} };

let narrowThrew = null;
try { await run(); } catch (e) { narrowThrew = e; }

report("a narrow screen does not restore the wide layout's collapsed column", () => {
  assert.strictEqual(narrowThrew, null,
    `init() threw: ${narrowThrew && narrowThrew.message}`);
  assert.ok(!body.classList.contains("filters-collapsed"),
    "collapsed the filters away on a phone, where nothing can bring them back");
});

process.exit(failed ? 1 : 0);
