/* The Marcus and Dennis views.
 *
 * A view hides what its person does not look at, and a hidden filter stops
 * filtering - but keeps its value, so switching back brings it back.
 */
import assert from "assert";
import { loadApp, dom } from "./harness.mjs";

const app = loadApp(["state", "apiParams", "activeFilters", "applyView",
                     "viewFromUrl", "urlParams", "VIEWS"]);

// The rain, sea and parking controls as somebody left them.
function setHiddenFilters() {
  dom("rain_min").value = "4";      // 60 mm
  dom("sea_min").value = "3";       // 1.5 m
  dom("parking").checked = true;
  dom("transit_max").value = "800";
  dom("rooms_min").value = "3";
  dom("rooms_max").value = "5";
  dom("year_min").value = "1990";
  dom("dom_max").value = "30";
}

const tests = {
  "Marcus's view asks nothing of rain, sea rise or parking"() {
    setHiddenFilters();
    app.state.view = "marcus";
    const p = app.apiParams();
    for (const key of ["rain_min", "sea_min", "parking", "rooms_min", "rooms_max",
                       "year_min", "dom_max"]) {
      assert.strictEqual(p.get(key), null, key);
    }
  },

  "and shows no chip for them either"() {
    setHiddenFilters();
    app.state.view = "marcus";
    const labels = app.activeFilters().map(f => f.label);
    assert.ok(!labels.includes("Rain") && !labels.includes("Sea rise")
              && !labels.includes("Garage / carport"), labels.join(", "));
  },

  "Dennis's view filters on all three, from the values left set"() {
    setHiddenFilters();
    app.state.view = "dennis";
    const p = app.apiParams();
    assert.strictEqual(p.get("rain_min"), "60");
    assert.strictEqual(p.get("sea_min"), "1.5");
    assert.strictEqual(p.get("parking"), "true");
    assert.strictEqual(p.get("transit_max"), "800");
    assert.strictEqual(p.get("rooms_min"), "3");
    assert.strictEqual(p.get("rooms_max"), "5");
    assert.strictEqual(p.get("year_min"), "1990");
    assert.strictEqual(p.get("dom_max"), "30");
  },

  "a filter both views show counts in both"() {
    dom("price_max").value = "4000000";
    dom("transit_max").value = "800";
    for (const view of ["marcus", "dennis"]) {
      app.state.view = view;
      assert.ok(app.apiParams().get("price_max"), view);
      assert.strictEqual(app.apiParams().get("transit_max"), "800", view);
    }
    dom("price_max").value = "";
  },

  "the page is marked with the view, which is what the stylesheet hides by"() {
    const on = new Set();
    globalThis.document.body.classList = {
      toggle: (name, force) => (force ? on.add(name) : on.delete(name)),
      add() {}, remove() {},
    };
    app.state.view = "dennis";
    app.applyView();
    assert.ok(on.has("view-dennis") && !on.has("view-marcus"));
    app.state.view = "marcus";
    app.applyView();
    assert.ok(on.has("view-marcus") && !on.has("view-dennis"));
  },

  "the address says Marcus's view, and a plain one means Dennis's"() {
    assert.strictEqual(app.viewFromUrl(""), "dennis");
    assert.strictEqual(app.viewFromUrl("?price_max=4000000"), "dennis");
    assert.strictEqual(app.viewFromUrl("?view=marcus&price_max=4000000"), "marcus");
    assert.strictEqual(app.viewFromUrl("?view=dennis"), "dennis");
    assert.strictEqual(app.viewFromUrl("?view=somebody"), "dennis");
  },

  "only Marcus's view is written into the address"() {
    app.state.view = "marcus";
    assert.strictEqual(app.urlParams().get("view"), "marcus");
    app.state.view = "dennis";
    assert.strictEqual(app.urlParams().get("view"), null);
  },

  "only Marcus's view has the commute"() {
    assert.strictEqual(app.VIEWS.marcus.commute, true);
    assert.strictEqual(app.VIEWS.dennis.commute, false);
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try { fn(); console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message}`); }
}
process.exit(failed ? 1 : 0);
