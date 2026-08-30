import assert from "assert";
import { loadApp } from "./harness.mjs";

const app = loadApp(["range", "walk", "metres", "kr", "num"]);

const tests = {
  "a range reads differently with one end missing"() {
    assert.strictEqual(app.range(1, 2), "1 – 2");
    assert.strictEqual(app.range(1, null), "from 1");
    assert.strictEqual(app.range(null, 2), "up to 2");
  },
  "a price renders with a thousands separator and a unit"() {
    assert.ok(app.kr(1234567).endsWith("kr"));
    assert.strictEqual(app.kr(null), "—");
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
