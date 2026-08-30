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

function stubElement() {
  return new Proxy({}, {
    get: (_, k) => {
      if (k === "classList") return { add() {}, remove() {}, toggle() {} };
      if (k === "options") return [];
      if (k === "dataset" || k === "style") return {};
      if (["value", "textContent", "innerHTML", "tagName"].includes(k)) return "";
      if (k === "hidden") return false;
      return () => stubElement();
    },
    set: () => true,
  });
}

export function loadApp(exportNames) {
  const el = stubElement();
  globalThis.document = {
    getElementById: () => el,
    querySelector: () => el,
    querySelectorAll: () => ({ forEach() {} }),
    createElement: () => el,
    addEventListener() {},
    body: { classList: { add() {}, remove() {}, toggle() {} } },
  };
  globalThis.window = globalThis;
  globalThis.location = { search: "" };
  globalThis.history = { replaceState() {} };
  globalThis.localStorage = { getItem: () => null, setItem() {} };
  globalThis.setTimeout = () => 0;
  globalThis.CSS = { escape: (s) => s };
  globalThis.Option = function () {};
  // Leaflet: anything you do to it returns something you can keep doing it to.
  const leaflet = new Proxy(function () {}, {
    get: () => leaflet, apply: () => leaflet, construct: () => leaflet,
  });
  globalThis.L = leaflet;

  // init() starts fetching; evaluating the module is what we are testing.
  const code = fs.readFileSync(APP, "utf8").replace(/\ninit\(\);\s*$/, "\n");
  return new Function(`${code}\nreturn {${exportNames.join(",")}};`)();
}
