/* The commute filter.
 *
 * Every workplace has to be within the limit, and the slider at rest is
 * still a limit - an hour and a half - but only in the view that shows the
 * commute, and without a key in the URL or a chip to say so.
 */
import assert from "assert";
import { loadApp, dom } from "./harness.mjs";

const app = loadApp(["state", "queryListings", "params", "apiParams",
                     "activeFilters", "clearKeys", "COMMUTE_MAX_MIN"]);

const COMMUTE = {
  date: "2026-10-27",
  workplaces: [{ column: "commute_1_min" }, { column: "commute_2_min" }],
};

const HOMES = [
  { case_id: "close", commute_1_min: 20, commute_2_min: 30 },
  { case_id: "one-far", commute_1_min: 20, commute_2_min: 70 },
  { case_id: "both-far", commute_1_min: 95, commute_2_min: 100 },
  { case_id: "no-way", commute_1_min: 40, commute_2_min: null },
];

const ids = p => new Set(app.queryListings(HOMES, p).listings.map(l => l.case_id));

function reset(view) {
  app.state.commute = COMMUTE;
  app.state.view = view;
  dom("commute_max").type = "range";
  dom("commute_max").value = String(app.COMMUTE_MAX_MIN);
}

const tests = {
  "every workplace has to be within the limit, not just one"() {
    reset("marcus");
    assert.deepStrictEqual(ids(new URLSearchParams("commute_max=60")), new Set(["close"]));
  },

  "a home with no way there by the deadline fails"() {
    reset("marcus");
    assert.ok(!ids(new URLSearchParams("commute_max=90")).has("no-way"));
  },

  "at rest it still asks for an hour and a half at most"() {
    reset("marcus");
    assert.strictEqual(app.apiParams().get("commute_max"), "90");
    assert.deepStrictEqual(ids(app.apiParams()), new Set(["close", "one-far"]));
  },

  "but puts no key in the URL and no chip on the map"() {
    reset("marcus");
    assert.strictEqual(app.params().get("commute_max"), null);
    assert.ok(!app.activeFilters().some(f => f.label === "Commute"));
  },

  "a blank slider is at rest, not 0 minutes"() {
    reset("marcus");
    dom("commute_max").value = "";
    assert.strictEqual(app.apiParams().get("commute_max"), "90");
  },

  "a moved slider is in the URL and gets a chip"() {
    reset("marcus");
    dom("commute_max").value = "45";
    assert.strictEqual(app.params().get("commute_max"), "45");
    const chip = app.activeFilters().find(f => f.label === "Commute");
    assert.strictEqual(chip && chip.text, "≤ 45 min");
  },

  "removing it puts the slider back at an hour and a half"() {
    reset("marcus");
    dom("commute_max").value = "30";
    app.clearKeys(["commute_max"]);
    assert.strictEqual(String(dom("commute_max").value), "90");
  },

  "Dennis's view does not filter on the commute at all"() {
    reset("dennis");
    dom("commute_max").value = "30";
    assert.strictEqual(app.apiParams().get("commute_max"), null);
    assert.strictEqual(ids(app.apiParams()).size, HOMES.length);
  },

  "with no commute table built, the filter stands aside"() {
    reset("marcus");
    app.state.commute = { ...COMMUTE, date: null };
    assert.strictEqual(ids(new URLSearchParams("commute_max=30")).size, HOMES.length);
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try { fn(); console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message}`); }
}
process.exit(failed ? 1 : 0);
