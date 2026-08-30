import assert from "assert";
import { loadApp } from "./harness.mjs";

const app = loadApp([
  "barPath", "ppaBand", "isNew", "range", "walk", "metres", "kr", "num",
]);

const tests = {
  "a zero-height bar draws nothing rather than a stray path"() {
    assert.strictEqual(app.barPath(0, 50, 8, 0), "");
  },
  "a bar shorter than the corner radius still closes"() {
    assert.ok(app.barPath(0, 48, 8, 2).startsWith("M"));
  },
  "the price band clamps below its domain"() {
    assert.strictEqual(app.ppaBand(0, [100, 200]), 0);
  },
  "the price band clamps above its domain"() {
    assert.strictEqual(app.ppaBand(9999, [100, 200]), 4);
  },
  "a home with no price per m2 gets no band"() {
    assert.strictEqual(app.ppaBand(null, [100, 200]), null);
  },
  "a domain of zero width does not divide by zero"() {
    assert.strictEqual(app.ppaBand(5, [5, 5]), 0);
  },
  "a home first seen today counts as new"() {
    assert.ok(app.isNew({ first_seen_at: new Date().toISOString() }));
  },
  "a home first seen long ago does not"() {
    assert.ok(!app.isNew({ first_seen_at: "2020-01-01T00:00:00Z" }));
  },
  "a home with no first_seen_at does not"() {
    assert.ok(!app.isNew({}));
  },
  "a range reads differently with one end missing"() {
    assert.strictEqual(app.range(1, 2), "1 – 2");
    assert.strictEqual(app.range(1, null), "from 1");
    assert.strictEqual(app.range(null, 2), "up to 2");
  },
  "a very short walk still rounds up to a minute"() {
    assert.strictEqual(app.walk(10), "1 min walk");
  },
  "distances switch to kilometres when they get long"() {
    assert.strictEqual(app.metres(1500), "1.5 km");
    assert.strictEqual(app.metres(400), "400 m");
  },
  "a missing distance reads as a dash, not as zero"() {
    assert.strictEqual(app.metres(null), "—");
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try { fn(); console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message}`); }
}
console.log(`\n${Object.keys(tests).length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
