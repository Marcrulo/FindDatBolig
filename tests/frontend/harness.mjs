/* Runs the browser code under Node with just enough of a DOM to evaluate.
 *
 * The point is not to simulate a browser - it is to catch the two things that
 * bite hardest and cost a page reload to find: a module that will not evaluate
 * at all (a reference used before it exists), and pure helpers that quietly
 * return the wrong thing at their edges.
 */
import fs from "fs";
import path from "path";

const APP = path.join(process.cwd(), "src/finddatbolig/static/app.js");

/* Every element remembers what was written to it and answers to its own id.
 * Anything else you do to it returns something you can keep doing it to, so a
 * chain of Leaflet-ish calls never throws. Storing writes is what lets a test
 * put a value in one control and read the HTML the app built from it. */
function stubElement() {
  const store = {
    value: "", textContent: "", innerHTML: "", tagName: "",
    hidden: false, type: "text", checked: false,
  };
  return new Proxy(store, {
    get: (t, k) => {
      if (k === "classList") return { add() {}, remove() {}, toggle() {} };
      if (k === "options") return [];
      if (k === "dataset" || k === "style") return {};
      if (Object.hasOwn(t, k)) return t[k];
      return () => stubElement();
    },
    set: (t, k, v) => { t[k] = v; return true; },
  });
}

let registry = {};

/* The element the app sees for `id`, so a test can drive one control and read
   what the app wrote into another. */
export const dom = (id) => (registry[id] ||= stubElement());

export function loadApp(exportNames) {
  registry = {};
  globalThis.document = {
    getElementById: (id) => dom(id),
    querySelector: () => stubElement(),
    querySelectorAll: () => ({ forEach() {} }),
    createElement: () => stubElement(),
    addEventListener() {},
    body: { classList: { add() {}, remove() {}, toggle() {} }, appendChild: n => n },
  };
  globalThis.window = globalThis;
  globalThis.location = { search: "" };
  globalThis.history = { replaceState() {} };
  globalThis.localStorage = { getItem: () => null, setItem() {} };
  globalThis.setTimeout = () => 0;
  globalThis.CSS = { escape: (s) => s };
  // A wide screen, and one that never changes width.
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });
  globalThis.Option = function () {};
  /* Leaflet: anything you do to it returns something you can keep doing it to.
     Arithmetic included - Math.max(map.getZoom(), 15) has to get a number. */
  const leaflet = new Proxy(function () {}, {
    get: (_, key) => (key === Symbol.toPrimitive ? () => 0 : leaflet),
    apply: () => leaflet, construct: () => leaflet,
  });
  globalThis.L = leaflet;

  // init() starts fetching; evaluating the module is what we are testing.
  const code = fs.readFileSync(APP, "utf8").replace(/\ninit\(\);\s*$/, "\n");
  return new Function(`${code}\nreturn {${exportNames.join(",")}};`)();
}
