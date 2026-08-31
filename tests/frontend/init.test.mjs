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

function node(tag = "div") {
  return {
    tagName: tag.toUpperCase(), style: { setProperty() {} }, dataset: {},
    options: [], classList: { add() {}, remove() {}, toggle() {} },
    appendChild(c) { appended.push(c); return c; },
    addEventListener() {}, setAttribute() {}, getAttribute: () => "false",
    querySelectorAll: () => [], querySelector: () => node(),
    insertAdjacentHTML() {}, focus() {}, add() {},
    value: "", textContent: "", innerHTML: "", hidden: false,
    type: "text", checked: false,
  };
}

const registry = {};
globalThis.document = {
  getElementById: (id) => (registry[id] ||= node()),
  querySelector: () => node(),
  querySelectorAll: () => [],
  createElement: (t) => node(t),
  addEventListener() {},
  body: { classList: { add() {}, remove() {}, toggle() {} } },
};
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

const asked = [];
globalThis.fetch = async (url) => {
  asked.push(String(url).split("?")[0]);
  const u = String(url);
  const body =
    u.includes("data/meta.json")
      ? { types: [], municipalities: [], energy: [], bounds: { total: 0 },
          view_bbox: [55.45, 11.95, 56.06, 12.75] }
      : u.includes("data/listings.json")
      ? [{ case_id: "a", lat: 55.7, lon: 12.5, price: 1 }]
      : u.includes("data/stations.json") ? []
      : u.includes("data/geo") ? { type: "FeatureCollection", features: [] }
      : {};
  return { ok: true, status: 200, json: async () => body };
};

const source = fs.readFileSync("src/finddatbolig/static/app.js", "utf8");
let failed = 0;
try {
  await new Function(
    `return (async () => { ${source.replace(/\ninit\(\);\s*$/, "")}\n await init(); })()`
  )();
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
};

for (const [name, fn] of Object.entries(checks)) {
  try { fn(); console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message}`); }
}
process.exit(failed ? 1 : 0);
