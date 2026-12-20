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
  /* Attributes are kept for the same reason as classes: aria-expanded is a
     real part of what a toggle does, not decoration on top of it. */
  const attrs = {};
  return {
    tagName: tag.toUpperCase(), style: { setProperty() {} }, dataset: {},
    options: [], classList: classList(), attrs,
    appendChild(c) { appended.push(c); return c; },
    addEventListener() {},
    /* No children are tracked, so this answers the only question the app
       asks of it: is the thing that was clicked this element itself? */
    contains(other) { return other === this; },
    // Nor are parents, so no click lands inside anything a selector names.
    closest: () => null,
    setAttribute(k, v) { attrs[k] = String(v); },
    getAttribute: (k) => (k in attrs ? attrs[k] : "false"),
    querySelectorAll: () => [], querySelector: () => node(),
    insertAdjacentHTML() {}, focus() {}, add() {},
    value: "", textContent: "", innerHTML: "", hidden: false,
    type: "text", checked: false,
  };
}

const registry = {};
const body = node("body");
/* Listeners the app puts on the document, kept so a test can say "someone
   clicked over there" - which is how the layer popover is meant to close. */
const docListeners = {};
globalThis.document = {
  getElementById: (id) => (registry[id] ||= node()),
  querySelector: () => node(),
  querySelectorAll: () => [],
  createElement: (t) => node(t),
  addEventListener(type, fn) { (docListeners[type] ||= []).push(fn); },
  body,
};
const clickOn = (target) => (docListeners.click || []).forEach((fn) => fn({ target }));

/* One media query object the app holds on to and the test can flip, plus the
   listeners it registered, so a test can say "the window just got narrow". */
const media = { matches: false, addEventListener(_type, fn) { media.fired.push(fn); },
                removeEventListener() {}, fired: [] };
globalThis.matchMedia = () => media;
globalThis.window = globalThis;
globalThis.addEventListener = () => {};
/* Opened the way a device is whitelisted, so startup is what has to notice
   and show the setup box - nothing else on the page leads to it. */
globalThis.location = { search: "", hash: "#favorites-setup" };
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
    : u.includes("data/search.json") ? { a: "lys villa med garage" }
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
/* The bindings the checks below need to read. Everything else about the app
   is exercised by running it, not by reaching into it. */
const run = () =>
  new Function(
    `return (async () => { ${source.replace(/\ninit\(\);\s*$/, "")}` +
    `\n await init(); return { SYSTEMS, load, state, chosen, keywordKeydown,` +
    ` keywordInput }; })()`
  )();

let exported = { SYSTEMS: [], load: async () => {}, state: { all: [] },
                 chosen: { kw: new Set() }, keywordKeydown() {},
                 keywordInput() {} };

let failed = 0;
function report(name, fn) {
  try { fn(); console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message}`); }
}

// Shut, the way index.html has it, so only startup can open it.
registry["fav-setup"] = Object.assign(node(), { hidden: true });

try {
  exported = await run();
  console.log("ok   init() runs to completion");
} catch (e) {
  failed++;
  console.log(`FAIL init() threw: ${e.constructor.name}: ${e.message}`);
}

/* Startup is over. Type a keyword and let the app do the whole thing: fetch
   the text it has not got yet, attach it, and filter on it. This is as close
   to a browser as these tests get, and it is the only place the box is
   exercised end to end rather than a piece at a time. */
const askedAtBoot = [...asked];
/* Type the word and press Enter, the way a reader does: the keyword only
   counts once it has locked into a tag, so going through the real keystroke
   is what makes this a test of the whole path rather than of the filter. */
const search = async (term) => {
  exported.chosen.kw.clear();
  document.getElementById("kw").value = term;
  exported.keywordKeydown({ key: "Enter", preventDefault() {} });
  await exported.load();
  return document.getElementById("count").textContent;
};

let hit = "", miss = "", pendingOnly = "", tapped = "", offered = false;
let searchError = null;
try {
  hit = await search("garage");
  miss = await search("sauna");

  // Typed, but no Enter: the box holds a word and the filter holds nothing.
  exported.chosen.kw.clear();
  document.getElementById("kw").value = "sauna";
  await exported.load();
  pendingOnly = document.getElementById("count").textContent;
  document.getElementById("kw").value = "";

  /* The way a phone finishes a keyword: type it, then tap the offer that
     appears - no Enter, no Tab, no comma. Everything from the keystroke to
     the filtered count, through the app as it was actually booted. */
  exported.chosen.kw.clear();
  document.getElementById("kw").value = "garage";
  exported.keywordInput();
  offered = document.getElementById("kw-add").hidden === false;
  document.getElementById("kw-add").onclick();
  await exported.load();
  tapped = document.getElementById("count").textContent;
  // Put the page back the way startup left it: the checks below this one
  // read the count, and "0 homes" from a search nobody made would fail them
  // for the wrong reason.
  exported.chosen.kw.clear();
  await exported.load();
} catch (e) {
  searchError = e;
}

const checks = {
  "the sales text is not fetched until somebody searches for one"() {
    // The whole reason it is a second file. Fetching it at startup would put
    // 2.2 MB on every visit to serve the few that use the box.
    assert.ok(!askedAtBoot.includes("data/search.json"),
      "the keyword text was downloaded before anyone asked for it");
  },
  "typing a keyword fetches the text and filters on it"() {
    assert.strictEqual(searchError, null, `the search threw: ${searchError}`);
    assert.ok(asked.includes("data/search.json"),
      `never fetched the text; asked for ${JSON.stringify(asked)}`);
    // The one home in the stub payload says "garage" and does not say "sauna".
    assert.strictEqual(hit, "1 homes", "the home with a garage was not found");
    assert.strictEqual(miss, "0 homes", "a home without a sauna was returned");
  },
  "a keyword that was typed but never finished filters nothing"() {
    // Half a word in the box is not a filter yet. It becomes one when it
    // locks into a tag, and not a keystroke before.
    assert.strictEqual(pendingOnly, "1 homes",
      "an uncommitted keyword filtered the list");
  },
  "a keyword can be finished by tapping, with no keyboard at all"() {
    // The path a phone takes: no Tab key, and a soft keyboard that may never
    // report the comma. If this breaks, the box is unusable on mobile while
    // still passing every desktop test.
    assert.ok(offered, "nothing was offered to tap after typing");
    assert.strictEqual(tapped, "1 homes", "tapping the offer did not filter");
  },
  "the text is fetched once, not once per search"() {
    const times = asked.filter((u) => u === "data/search.json").length;
    assert.strictEqual(times, 1, `fetched the text ${times} times`);
  },
  "a device with no token asks GitHub nothing at startup"() {
    // No token is what keeps a visitor off the whitelist, and off GitHub's API.
    const github = asked.filter((u) => u.includes("api.github.com"));
    assert.deepStrictEqual(github, [], `asked GitHub for ${JSON.stringify(github)}`);
    assert.strictEqual(registry["view-favorites"].hidden, true,
      "offered Favorites to a device with no token");
  },
  "opening the page at #favorites-setup shows the setup box"() {
    assert.strictEqual(registry["fav-setup"].hidden, false,
      "the setup address was ignored at startup");
  },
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
    assert.ok(buttons.length >= 4,
      `expected at least 4 system toggles, built ${buttons.length}`);
  },
  "it loads every system layer"() {
    for (const layer of ["s_train", "metro", "regional", "letbane"]) {
      assert.ok(asked.includes(`data/geo/${layer}.geojson`), `never fetched ${layer}`);
    }
  },
  "the roads are not among the map filters"() {
    // Where the traffic is has a better answer than a motorway ribbon now,
    // and nothing else asked for these files.
    for (const gone of ["data/geo/motorway.geojson", "data/geo/ring.geojson"]) {
      assert.ok(!asked.includes(gone), `still fetching ${gone}`);
    }
  },
  "every station has a system it can ride onto the map with"() {
    // Station markers arrive with the lines of their own system now, so a
    // station whose system has no toggle would never be drawn at all.
    const stations = JSON.parse(fs.readFileSync("assets/stations.json", "utf8"));
    const systems = new Set(exported.SYSTEMS.map((s) => s.id));
    const orphans = [...new Set(stations.map((s) => s.system))]
      .filter((s) => !systems.has(s));
    assert.deepStrictEqual(orphans, [], `no toggle for ${orphans}`);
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

  /* Narrow, the layer panel is too wide to sit over the map next to anything
     else, so it hides behind a button and the filter chips get the width
     back. The button has to say which state it is in. */
  "the lines button opens and closes the layer panel"() {
    const layers = registry.layers;
    const toggle = registry["layers-toggle"];

    assert.ok(!layers.classList.contains("open"), "the layer panel starts open");

    toggle.onclick();
    assert.ok(layers.classList.contains("open"), "pressing Lines opened nothing");
    assert.strictEqual(toggle.attrs["aria-expanded"], "true",
      "the panel opened but the button still reads collapsed");

    toggle.onclick();
    assert.ok(!layers.classList.contains("open"), "pressing Lines again left it open");
    assert.strictEqual(toggle.attrs["aria-expanded"], "false",
      "the panel closed but the button still reads expanded");
  },

  /* It covers the top of the map, so the map is what you are trying to get
     back to. Tapping it should be the way out, not a hunt for the button. */
  "clicking the map closes the layer panel"() {
    const toggle = registry["layers-toggle"];
    toggle.onclick();
    assert.ok(registry.layers.classList.contains("open"),
      "the panel never opened, so this proves nothing about closing it");

    clickOn(node());

    assert.ok(!registry.layers.classList.contains("open"),
      "clicking away from the panel left it open");
    assert.strictEqual(toggle.attrs["aria-expanded"], "false",
      "the panel closed but the button still reads expanded");
  },

  /* Ticking "Station markers" is a click too, and it must not dismiss the
     panel out from under the person ticking it. */
  "clicking inside the layer panel keeps it open"() {
    registry["layers-toggle"].onclick();
    clickOn(registry.layers);
    assert.ok(registry.layers.classList.contains("open"),
      "using a control inside the panel closed the panel");
    registry["layers-toggle"].onclick();
  },

  /* The filter sheet covers the whole screen, the popover included. Leaving
     it open underneath means closing the sheet uncovers a dropdown nobody
     asked for. */
  "opening the filters puts the layer panel away"() {
    registry["layers-toggle"].onclick();
    assert.ok(registry.layers.classList.contains("open"),
      "the panel never opened, so this proves nothing about closing it");

    registry["filters-toggle"].onclick();

    assert.ok(!registry.layers.classList.contains("open"),
      "the layer popover survived under the filter sheet");
    registry.filters.classList.remove("open");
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
