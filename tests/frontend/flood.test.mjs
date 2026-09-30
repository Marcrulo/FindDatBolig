/* The two water filters and the one-wash-at-a-time map.
 *
 * A home stores the smallest scenario that puts water near it, or 0 if none
 * does - so 0 is the driest value there is, not the lowest, and most of what
 * these check is that nothing treats it as a number like the others.
 */
import assert from "assert";
import { loadApp, dom } from "./harness.mjs";

const app = loadApp(["matchesFilters", "queryListings", "params",
                     "restoreFromUrl", "RAIN_MM", "SEA_M", "SORTABLE_KEYS",
                     "sortListings", "showWash", "paintSteps"]);

const HOMES = [
  { case_id: "dry", rain_mm: 0, sea_m: 0 },
  { case_id: "wet-at-15", rain_mm: 15, sea_m: 6 },
  { case_id: "wet-at-60", rain_mm: 60, sea_m: 1 },
  { case_id: "wet-at-150", rain_mm: 150, sea_m: 0.5 },
  { case_id: "unmeasured", rain_mm: null, sea_m: null },
];

const ids = query => new Set(
  app.queryListings(HOMES, new URLSearchParams(query)).listings.map(l => l.case_id));

const tests = {
  "no water filter keeps every home"() {
    assert.strictEqual(ids("").size, HOMES.length);
  },

  "a floor keeps homes wet only above it, and homes that are never wet"() {
    assert.deepStrictEqual(ids("rain_min=60"), new Set(["dry", "wet-at-150"]));
  },

  "a home wet exactly at the floor is not dry up to it"() {
    assert.ok(!ids("rain_min=60").has("wet-at-60"));
    assert.ok(ids("rain_min=45").has("wet-at-60"));
  },

  "the strictest step keeps only what no scenario reaches"() {
    assert.deepStrictEqual(ids("rain_min=150"), new Set(["dry"]));
  },

  "a home the grid never covered is dropped like any missing value"() {
    assert.ok(!ids("rain_min=15").has("unmeasured"));
    assert.ok(!ids("sea_min=0.5").has("unmeasured"));
  },

  "the two water filters narrow together"() {
    // Rain at 45 keeps dry, 60 and 150; sea at 1 keeps dry and the home
    // wet only at 6 m. Both at once is what they have in common.
    assert.deepStrictEqual(ids("rain_min=45"), new Set(["dry", "wet-at-60", "wet-at-150"]));
    assert.deepStrictEqual(ids("sea_min=1"), new Set(["dry", "wet-at-15"]));
    assert.deepStrictEqual(ids("rain_min=45&sea_min=1"), new Set(["dry"]));
  },

  "the sliders open at any and step through the scenarios"() {
    assert.strictEqual(app.RAIN_MM[0], 0);
    assert.deepStrictEqual(app.RAIN_MM.slice(1), [15, 30, 45, 60, 75, 90, 105, 120, 135, 150]);
    assert.deepStrictEqual(app.SEA_M, [0, 0.5, 1, 1.5, 2, 2.5, 3, 4, 5, 6]);
  },

  "the slider steps and the url carries the amount"() {
    dom("rain_min").value = "4";
    dom("sea_min").value = "3";
    const p = app.params();
    assert.strictEqual(p.get("rain_min"), "60");
    assert.strictEqual(p.get("sea_min"), "1.5");
  },

  "a slider at any sets no filter"() {
    dom("rain_min").value = "0";
    dom("sea_min").value = "";
    const p = app.params();
    assert.strictEqual(p.get("rain_min"), null);
    assert.strictEqual(p.get("sea_min"), null);
  },

  "a shared link comes back as the right slider step"() {
    globalThis.location = { search: "?rain_min=90&sea_min=2.5" };
    app.restoreFromUrl();
    assert.strictEqual(dom("rain_min").value, "6");
    assert.strictEqual(dom("sea_min").value, "5");
  },

  "an amount that is not a scenario falls back to any"() {
    globalThis.location = { search: "?rain_min=50" };
    dom("rain_min").value = "3";
    app.restoreFromUrl();
    assert.strictEqual(dom("rain_min").value, "0");
  },

  "driest first puts the never-wet homes first and the unknown last"() {
    assert.ok(app.SORTABLE_KEYS.has("rain_mm") && app.SORTABLE_KEYS.has("sea_m"));
    const order = app.sortListings(HOMES, "rain_mm", true).map(l => l.case_id);
    assert.deepStrictEqual(order, ["dry", "wet-at-150", "wet-at-60", "wet-at-15", "unmeasured"]);
  },

  "wettest first puts the never-wet homes after every wet one"() {
    const order = app.sortListings(HOMES, "sea_m", false).map(l => l.case_id);
    assert.deepStrictEqual(order, ["wet-at-150", "wet-at-60", "wet-at-15", "dry", "unmeasured"]);
  },

  "switching one wash on switches the others off"() {
    app.showWash("rain");
    assert.deepStrictEqual(
      ["noise", "rain", "sea"].map(n => dom(`layer-${n}`).checked), [false, true, false]);
    assert.deepStrictEqual(
      ["noise", "rain", "sea"].map(n => dom(`${n}-legend`).hidden), [true, false, true]);
    app.showWash("sea");
    assert.deepStrictEqual(
      ["noise", "rain", "sea"].map(n => dom(`layer-${n}`).checked), [false, false, true]);
  },

  "the none radio is chosen exactly when no wash is shown"() {
    app.showWash("rain");
    assert.strictEqual(dom("layer-none").checked, false);
    app.showWash(null);
    assert.strictEqual(dom("layer-none").checked, true);
  },

  "a slider's steps are coloured in order, with any left empty"() {
    const input = { style: { setProperty(k, v) { this[k] = v; } } };
    app.paintSteps(input, [null, "#111111", "#222222"]);
    const track = input.style["--band-track"];
    assert.ok(track.startsWith("transparent 0 "), track);
    assert.ok(track.indexOf("#111111") < track.indexOf("#222222"), track);
    assert.ok(track.endsWith("100%"), track);
  },

  "switching the shown wash off leaves none"() {
    app.showWash("noise");
    app.showWash(null);
    assert.deepStrictEqual(
      ["noise", "rain", "sea"].map(n => dom(`layer-${n}`).checked), [false, false, false]);
    assert.ok(["noise", "rain", "sea"].every(n => dom(`${n}-legend`).hidden));
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try { fn(); console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message}`); }
}
process.exit(failed ? 1 : 0);
