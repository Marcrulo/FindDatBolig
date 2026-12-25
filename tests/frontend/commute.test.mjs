/* The commute block in the house panel.
 *
 * A home with no time has one of two stories - the table was never built, or
 * there is no way there by the deadline - and the panel has to tell them
 * apart rather than print a dash for both.
 */
import assert from "assert";
import { loadApp } from "./harness.mjs";

const app = loadApp(["commuteRows", "commuteSection", "drawWorkplaces",
                     "journeyHtml", "timeline", "inkOn", "midPoint",
                     "drawRoutes", "modeGlyph", "walkRoute", "routeVia",
                     "directRows", "directHtml", "commuteMode", "km"]);

// No test reaches the real walking router: drawing routes asks it for every
// walk, and Node has a fetch of its own that would go and ask.
globalThis.fetch = async () => { throw new Error("no network in tests"); };

const T = hm => { const [h, m] = hm.split(":").map(Number); return h * 3600 + m * 60; };

// Five minutes' walk to the Metro, a change at Nørreport with a wait, the A
// train to Lyngby and a walk to the door.
const JOURNEY = {
  leave: T("07:55"), arrive: T("08:29"),
  legs: [
    ["walk", 300],
    ["ride", "M2", "metro", "#ffc600", "Forum St.", "Nørreport St.", T("08:00"), T("08:01")],
    ["walk", 60],
    ["ride", "A", "s_train", "#00a4eb", "Nørreport St.", "Lyngby St.", T("08:06"), T("08:21")],
    ["walk", 480],
  ],
};

const COMMUTE = {
  arrive_by: "08:30",
  window_min: 60,
  date: "2026-10-27",
  workplaces: [
    { column: "commute_1_min", name: "Lautrupbjerg 7", address: "Lautrupbjerg 7, 2750 Ballerup", lat: 55.74, lon: 12.39 },
    { column: "commute_2_min", name: "Lyngby Hovedgade 102", address: "Lyngby Hovedgade 102, 2800 Kongens Lyngby", lat: 55.76, lon: 12.51 },
  ],
};

const tests = {
  "each workplace gets its own row with its minutes"() {
    const html = app.commuteRows({ commute_1_min: 34, commute_2_min: 21 }, COMMUTE);
    assert.ok(html.indexOf("Lautrupbjerg 7") < html.indexOf("Lyngby Hovedgade 102"));
    assert.ok(html.includes("34 min") && html.includes("21 min"), html);
  },

  "no way there by the deadline is said, not dashed"() {
    const html = app.commuteRows({ commute_1_min: null, commute_2_min: 21 }, COMMUTE);
    assert.ok(html.includes("Not by 08:30"), html);
  },

  "a table that was never built is not a home with no connection"() {
    const html = app.commuteRows({}, { ...COMMUTE, date: null, arrive_by: null });
    assert.ok(html.includes("Not measured yet"), html);
    assert.ok(!html.includes("Not by"), html);
  },

  "the section has no heading, no hover box, and says nothing without workplaces"() {
    const html = app.commuteSection({ commute_1_min: 5 }, COMMUTE);
    assert.ok(!html.includes("Commute ·"), html);
    // The mode buttons keep their labels; nothing else hovers a box.
    const rest = html.replace(/title="(Public transport|Car|Cycling)"/g, "");
    assert.ok(!rest.includes("title="), rest);
    assert.strictEqual(app.commuteSection({}, { ...COMMUTE, workplaces: [] }), "");
    assert.strictEqual(app.commuteSection({}, null), "");
  },

  "the journey is laid out on the clock with its waits made explicit"() {
    const steps = app.timeline(JOURNEY);
    assert.deepStrictEqual(steps.map(s => s.kind), ["walk", "ride", "walk", "wait", "ride", "walk"]);
    // Off the Metro at 08:01, a minute's walk, four minutes on the platform.
    assert.strictEqual(steps[3].end - steps[3].start, 240);
    assert.strictEqual(steps.at(-1).end, JOURNEY.arrive);
  },

  "the bar and the steps name every line and stop in order"() {
    const html = app.journeyHtml(JOURNEY, COMMUTE.workplaces[1]);
    assert.ok(html.indexOf(">M2<") < html.indexOf(">A<"), html);
    assert.ok(html.includes("Forum St. → Nørreport St."), html);
    assert.ok(html.includes("Leave 07:55 · arrive 08:29 · 1 change"), html);
    assert.ok(html.includes("Arrive at Lyngby Hovedgade 102"), html);
    // Off at Nørreport and on again at Nørreport is a change, not a walk to it.
    assert.ok(html.includes("Change at Nørreport St., 1 min walk"), html);
    assert.ok(html.includes("Walk 5 min to Forum St."), html);
  },

  "a home within walking distance is on foot, not zero changes"() {
    const html = app.journeyHtml({ leave: T("08:10"), arrive: T("08:30"), legs: [["walk", 1200]] },
                                 COMMUTE.workplaces[0]);
    assert.ok(html.includes("· on foot"), html);
    assert.ok(html.includes("Walk 20 min to Lautrupbjerg 7"), html);
  },

  "a ride to the station by bike is its own stretch, bar and steps"() {
    const j = {
      leave: T("07:50"), arrive: T("08:29"),
      legs: [["bike", 600], ...JOURNEY.legs.slice(3)],
    };
    assert.deepStrictEqual(app.timeline(j).map(s => s.kind), ["bike", "wait", "ride", "walk"]);
    const html = app.journeyHtml(j, COMMUTE.workplaces[1]);
    assert.ok(html.includes('class="seg bike"'), html);
    assert.ok(html.includes("Cycle 10 min to Nørreport St."), html);
    // Tapping a walk or bike stretch of the bar says how far, too.
    assert.ok(html.includes('data-tip="10 min / 2.3 km"'), html);
    assert.ok(html.includes('data-tip="8 min / 640 m"'), html);
    app.drawRoutes({ lat: 55.68, lon: 12.55 }, [{
      ...j, legs: [["bike", 600, [[55.66, 12.53], [55.68, 12.57]]]],
    }]);
  },

  "a journey with no change says nothing of changes"() {
    const html = app.journeyHtml({ ...JOURNEY, legs: JOURNEY.legs.slice(2) }, COMMUTE.workplaces[1]);
    assert.ok(html.includes("arrive 08:29</summary>"), html);
    assert.ok(!html.includes("direct"), html);
  },

  "a home within cycling distance is by bike, not on foot"() {
    const html = app.journeyHtml({ leave: T("08:10"), arrive: T("08:30"), legs: [["bike", 1200]] },
                                 COMMUTE.workplaces[0]);
    assert.ok(html.includes("· by bike"), html);
    assert.ok(html.includes("Cycle 20 min to Lautrupbjerg 7"), html);
  },

  "no journey draws nothing"() {
    assert.strictEqual(app.journeyHtml(null, COMMUTE.workplaces[0]), "");
  },

  "line labels stay legible on yellow and on red"() {
    assert.strictEqual(app.inkOn("#ffc600"), "#16202e");
    assert.strictEqual(app.inkOn("#e22226"), "#fff");
  },

  "a home with a time gets a slot for its journey, one without does not"() {
    const html = app.commuteRows({ commute_1_min: 34, commute_2_min: null }, COMMUTE);
    assert.ok(html.includes('id="journey-0"') && !html.includes('id="journey-1"'), html);
  },

  "a leg's chip sits halfway along it, between points when it has to"() {
    assert.deepStrictEqual(app.midPoint([[0, 0], [1, 1], [2, 2]]), [1, 1]);
    assert.deepStrictEqual(app.midPoint([[0, 0], [2, 4]]), [1, 2]);
  },

  "every mode has a glyph, and an unknown one falls back to the bus"() {
    for (const mode of ["s_train", "metro", "letbane", "train", "bus", "ferry", "hovercraft"]) {
      assert.ok(/<(path|circle|rect)/.test(app.modeGlyph(mode)), mode);
    }
  },

  "drawing the routes takes journeys with paths, and missing ones"() {
    const withPaths = {
      ...JOURNEY,
      legs: JOURNEY.legs.map(leg => leg[0] === "walk"
        ? [...leg, [[55.68, 12.55], [55.681, 12.55]]]
        : [...leg, [[55.68, 12.55, "Forum St."], [55.70, 12.57, "Nørreport St."]],
           [[55.68, 12.55], [55.69, 12.56], [55.70, 12.57]]]),
    };
    // A ride whose shape could not be matched is drawn stop to stop.
    const noRoute = { ...withPaths, legs: withPaths.legs.map(leg =>
      leg[0] === "ride" ? [...leg.slice(0, 9), null] : leg) };
    app.drawRoutes({ lat: 55.68, lon: 12.55 }, [withPaths, noRoute]);
    app.drawRoutes({ lat: 55.68, lon: 12.55 }, null);
  },

  "the heading carries a toggle of the three ways to work, the chosen one pressed"() {
    const html = app.commuteSection({ commute_1_min: 5 }, COMMUTE, "car");
    for (const label of ["Public transport", "Car", "Cycling"]) {
      assert.ok(html.includes(`aria-label="${label}"`), label);
    }
    assert.ok(/data-mode="car" aria-pressed="true"/.test(html), html);
    assert.ok(/data-mode="transit" aria-pressed="false"/.test(html), html);
  },

  "an unknown way to work falls back to public transport"() {
    // Something unknown in storage falls back to public transport.
    assert.strictEqual(app.commuteMode("hovercraft").id, "transit");
  },

  "by car or bike each workplace waits for its time in a slot of its own"() {
    const html = app.directRows(COMMUTE);
    assert.ok(html.includes('id="commute-time-0"') && html.includes('id="commute-time-1"'), html);
    assert.ok(html.includes('id="journey-1"') && html.includes("…"), html);
  },

  "a car journey is one bar with its distance, and owns up to ignoring traffic"() {
    const html = app.directHtml({ distance: 14700, duration: 1200, path: [] }, app.commuteMode("car"));
    assert.ok(html.includes("14.7 km"), html);
    assert.ok(html.includes("empty roads"), html);
    // The bike makes no claim about traffic, so carries no note.
    assert.ok(!app.directHtml({ distance: 14000, duration: 3180, path: [] }, app.commuteMode("bike"))
      .includes("direct-note"));
    assert.strictEqual(app.directHtml(null, app.commuteMode("car")), "");
    assert.strictEqual(app.km(23400), "23 km");
  },

  "drawing the pins survives a build with no commute at all"() {
    app.drawWorkplaces(null);
    app.drawWorkplaces(COMMUTE);
  },
};

/* The walking router, against a stand-in for the network: what it is asked
   and what is made of the answer. Async, so these run after the rest. */
const asyncTests = {
  async "a walk asks for lon,lat and is drawn from the house to the stop"() {
    let asked;
    globalThis.fetch = async url => {
      asked = url;
      return { ok: true, json: async () => ({ code: "Ok", routes: [{ geometry: {
        coordinates: [[12.4001, 55.7001], [12.4005, 55.7003], [12.401, 55.701]] } }] }) };
    };
    const route = await app.walkRoute([55.7, 12.4], [55.7012, 12.4011]);
    assert.ok(asked.includes("/12.4,55.7;12.4011,55.7012?"), asked);
    assert.deepStrictEqual(route[0], [55.7, 12.4]);
    assert.deepStrictEqual(route[1], [55.7001, 12.4001]);
    assert.deepStrictEqual(route.at(-1), [55.7012, 12.4011]);
  },

  async "the same walk is asked for once"() {
    let calls = 0;
    globalThis.fetch = async () => { calls++; return { ok: true, json: async () => ({
      code: "Ok", routes: [{ geometry: { coordinates: [[12.5, 55.6], [12.51, 55.61]] } }] }) }; };
    await app.walkRoute([55.6, 12.5], [55.61, 12.51]);
    await app.walkRoute([55.6, 12.5], [55.61, 12.51]);
    assert.strictEqual(calls, 1);
  },

  async "a car route comes back with its length and time, asked of the car router"() {
    let asked;
    globalThis.fetch = async url => {
      asked = url;
      return { ok: true, json: async () => ({ code: "Ok", routes: [{ distance: 14700, duration: 1200,
        geometry: { coordinates: [[12.55, 55.68], [12.39, 55.74]] } }] }) };
    };
    const r = await app.routeVia("car", [55.684, 12.553], [55.739, 12.387]);
    assert.ok(asked.includes("/routed-car/route/v1/driving/12.553,55.684;12.387,55.739?"), asked);
    assert.strictEqual(r.distance, 14700);
    assert.strictEqual(r.duration, 1200);
    assert.deepStrictEqual(r.path.at(-1), [55.739, 12.387]);
  },

  async "the same two points by car and by bike are two routes, not one"() {
    let calls = 0;
    globalThis.fetch = async () => { calls++; return { ok: true, json: async () => ({
      code: "Ok", routes: [{ distance: 1, duration: 1, geometry: { coordinates: [[12.3, 55.3], [12.31, 55.31]] } }] }) }; };
    await app.routeVia("car", [55.3, 12.3], [55.31, 12.31]);
    await app.routeVia("bike", [55.3, 12.3], [55.31, 12.31]);
    assert.strictEqual(calls, 2);
  },

  async "a router that fails or finds nothing leaves the straight line, and is asked again later"() {
    let calls = 0;
    globalThis.fetch = async () => { calls++; throw new Error("offline"); };
    assert.strictEqual(await app.walkRoute([55.5, 12.5], [55.51, 12.5]), null);
    assert.strictEqual(await app.walkRoute([55.5, 12.5], [55.51, 12.5]), null);
    assert.strictEqual(calls, 2);
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ code: "NoRoute" }) });
    assert.strictEqual(await app.walkRoute([55.4, 12.5], [55.41, 12.5]), null);
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try { fn(); console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message}`); }
}
for (const [name, fn] of Object.entries(asyncTests)) {
  try { await fn(); console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message}`); }
}
process.exit(failed ? 1 : 0);
