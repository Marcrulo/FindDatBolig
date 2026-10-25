/* The noise filter.
 *
 * Only five bands exist, so the slider steps through bands while the URL
 * carries dB - which means the two representations have to agree, and that is
 * most of what these check.
 */
import assert from "assert";
import { loadApp, dom } from "./harness.mjs";

const app = loadApp(["matchesFilters", "queryListings", "params",
                     "restoreFromUrl", "NOISE_DB", "NOISE_TOP_STEP",
                     "SORTABLE_KEYS", "clearKeys"]);

/* One home per band, plus one the grid never covered. */
const HOMES = [
  { case_id: "quiet", noise_db: 55 },
  { case_id: "55-60", noise_db: 60 },
  { case_id: "60-65", noise_db: 65 },
  { case_id: "65-70", noise_db: 70 },
  { case_id: "70-75", noise_db: 75 },
  { case_id: "loud", noise_db: 80 },
  { case_id: "unmeasured", noise_db: null },
];

const ids = query => new Set(
  app.queryListings(HOMES, new URLSearchParams(query)).listings.map(l => l.case_id));

const tests = {
  "no noise filter keeps every home"() {
    assert.strictEqual(ids("").size, HOMES.length);
  },

  "a ceiling keeps the bands at or under it"() {
    // noise_db is the top of the band, so "at most 60" is below-55 and 55-60
    // and nothing else. Lower bounds would have let 60-65 through here.
    assert.deepStrictEqual(ids("noise_max=60"), new Set(["quiet", "55-60"]));
  },

  "the quietest step keeps only what the mapping never drew"() {
    assert.deepStrictEqual(ids("noise_max=55"), new Set(["quiet"]));
  },

  "the loudest step keeps everything that has a value"() {
    assert.deepStrictEqual(
      ids("noise_max=75"),
      new Set(["quiet", "55-60", "60-65", "65-70", "70-75"]));
  },

  "a home with no noise value is dropped like any other missing column"() {
    // The same rule the lot-size and price filters follow: a missing value
    // matches no range. Every home inside the view box has one.
    assert.ok(!ids("noise_max=75").has("unmeasured"));
  },

  "the slider runs strictest first and ends at the loudest band"() {
    // Left to right is quiet to loud, so dragging right always loosens. The
    // last step is over 75 dB, which every home is at or under.
    assert.deepStrictEqual(app.NOISE_DB, [55, 60, 65, 70, 75, 80]);
    assert.strictEqual(app.NOISE_DB[app.NOISE_TOP_STEP], 80);
  },

  "the slider steps through bands and the url carries dB"() {
    dom("noise_max").value = "1";
    assert.strictEqual(app.params().get("noise_max"), "60");
  },

  "a slider that has never been touched sets no filter"() {
    // Now that no limit is the last step rather than the first, an empty or
    // unreadable value can no longer be treated as step 0 - that is the
    // strictest setting there is, and it would silently hide most of the map.
    dom("noise_max").value = "";
    assert.strictEqual(app.params().get("noise_max"), null);
  },

  "the slider at rest sets no filter at all"() {
    // Over 75 dB lets every home through, the loudest and the unmeasured
    // alike, so the far end is no limit and needs no key.
    dom("noise_max").value = String(app.NOISE_TOP_STEP);
    assert.strictEqual(app.params().get("noise_max"), null);
  },

  "a shared link in dB comes back as the right slider step"() {
    globalThis.location = { search: "?noise_max=70" };
    dom("noise_max").value = "0";
    app.restoreFromUrl();
    assert.strictEqual(dom("noise_max").value, "3");
    assert.strictEqual(app.NOISE_DB[3], 70);
  },

  "a link carrying a dB that is not a band falls back to no limit"() {
    // Falling back to step 0 would silently apply the strictest filter there
    // is, which is the opposite of what a broken parameter should do.
    globalThis.location = { search: "?noise_max=63" };
    dom("noise_max").value = "1";
    app.restoreFromUrl();
    assert.strictEqual(dom("noise_max").value, String(app.NOISE_TOP_STEP));
  },

  "removing the noise filter clears it rather than tightening it"() {
    // The chip over the map and the empty-state suggestion both clear a
    // filter by its keys. Step 0 is no limit on most other sliders, but here it
    // is the strictest setting, so resetting to 0 turned "remove the noise
    // filter" into "at most 55 dB".
    dom("noise_max").type = "range";
    dom("noise_max").value = "2";
    app.clearKeys(["noise_max"]);
    // A real input hands its value back as a string; the stub keeps what it
    // was given.
    assert.strictEqual(String(dom("noise_max").value), String(app.NOISE_TOP_STEP));
    assert.strictEqual(app.params().get("noise_max"), null);
  },

  "noise is sortable"() {
    assert.ok(app.SORTABLE_KEYS.has("noise_db"));
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try { fn(); console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message}`); }
}
process.exit(failed ? 1 : 0);
