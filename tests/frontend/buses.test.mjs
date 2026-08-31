/* The "which buses pass near here" lookup, which used to be buses.py.
 *
 * Drawing all 222 routes at once is unreadable, so the map draws the ones
 * within 500 m of the selected home. That measurement is the whole feature.
 */
import assert from "assert";
import { loadApp } from "./harness.mjs";

const app = loadApp(["pointSegmentDistanceM", "routesNear"]);

// A line running due east along 55.7N, and one a long way north of it.
const ROUTES = {
  type: "FeatureCollection",
  features: [
    { type: "Feature", properties: { ref: "5A" },
      geometry: { type: "MultiLineString",
                  coordinates: [[[12.50, 55.70], [12.60, 55.70]]] } },
    { type: "Feature", properties: { ref: "350S" },
      geometry: { type: "MultiLineString",
                  coordinates: [[[12.50, 55.80], [12.60, 55.80]]] } },
  ],
};

const tests = {
  "a point on the segment is no distance from it"() {
    assert.ok(app.pointSegmentDistanceM(55.70, 12.55, 55.70, 12.50, 55.70, 12.60) < 1);
  },
  "the measurement is to the segment, not to its ends"() {
    // Directly north of the middle of the line: about 111 m per 0.001 degree.
    const d = app.pointSegmentDistanceM(55.701, 12.55, 55.70, 12.50, 55.70, 12.60);
    assert.ok(Math.abs(d - 111) < 5, `expected about 111 m, got ${d}`);
  },
  "past the end of a segment it measures to the end"() {
    // East of where the line stops, so the nearest point is the endpoint.
    const d = app.pointSegmentDistanceM(55.70, 12.61, 55.70, 12.50, 55.70, 12.60);
    assert.ok(d > 500 && d < 700, `expected roughly 630 m, got ${d}`);
  },
  "only the routes within the radius come back"() {
    const near = app.routesNear(ROUTES, 55.7005, 12.55, 500);
    assert.deepStrictEqual(near.features.map(f => f.properties.ref), ["5A"]);
  },
  "routes come back nearest first, carrying their distance"() {
    const near = app.routesNear(ROUTES, 55.7005, 12.55, 20000);
    assert.deepStrictEqual(near.features.map(f => f.properties.ref), ["5A", "350S"]);
    const [first, second] = near.features;
    assert.ok(first.properties.distance_m < second.properties.distance_m);
    assert.strictEqual(typeof first.properties.distance_m, "number");
  },
  "measuring does not scribble on the loaded routes"() {
    // The collection is fetched once and reused for every home clicked after.
    app.routesNear(ROUTES, 55.7005, 12.55, 20000);
    assert.strictEqual(ROUTES.features[0].properties.distance_m, undefined);
  },
  "nothing near anywhere is an empty collection, not a crash"() {
    const near = app.routesNear(ROUTES, 54.0, 10.0, 500);
    assert.strictEqual(near.type, "FeatureCollection");
    assert.deepStrictEqual(near.features, []);
  },
  "a LineString route measures the same as a MultiLineString one"() {
    const flat = { type: "FeatureCollection", features: [
      { type: "Feature", properties: { ref: "1A" },
        geometry: { type: "LineString", coordinates: [[12.50, 55.70], [12.60, 55.70]] } },
    ]};
    assert.strictEqual(app.routesNear(flat, 55.7005, 12.55, 500).features.length, 1);
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try { fn(); console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message}`); }
}
process.exit(failed ? 1 : 0);
