/* The filter that used to be SQL.
 *
 * These are web.py's tests, carried over: the behaviour did not change, only
 * the language it is written in. The three rules worth reading twice are the
 * transit OR group, the motorway floor, and the energy A step.
 */
import assert from "assert";
import { loadApp } from "./harness.mjs";

const app = loadApp(["matchesFilters", "sortListings", "queryListings",
                     "SORTABLE_KEYS"]);

const HOMES = [
  { case_id: "a", address: "Nær stationen 1", price: 3000000, housing_area: 80,
    rooms: 3, year_built: 1950, energy_label: "C", address_type: "condo",
    municipality_slug: "koebenhavn", dist_s_train_m: 200, dist_metro_m: 9000,
    dist_letbane_m: 9000, dist_regional_m: 9000, dist_motorway_m: 300,
    has_balcony: 1, lat: 55.7, lon: 12.5, price_per_area: 37500 },
  { case_id: "b", address: "Langt ude 2", price: 6000000, housing_area: 140,
    rooms: 5, year_built: 1990, energy_label: "A", address_type: "villa",
    municipality_slug: "gentofte", dist_s_train_m: 4000, dist_metro_m: 9000,
    dist_letbane_m: 9000, dist_regional_m: 9000, dist_motorway_m: 5000,
    has_balcony: 0, lat: 55.7, lon: 12.5, price_per_area: 42857 },
  // Far from an S-train but right by the Metro.
  { case_id: "c", address: "Midt imellem 3", price: 4500000, housing_area: 110,
    rooms: 4, year_built: 2010, energy_label: "B", address_type: "villa",
    municipality_slug: "gentofte", dist_s_train_m: 900, dist_metro_m: 250,
    dist_letbane_m: 9000, dist_regional_m: 9000, dist_motorway_m: 2000,
    has_balcony: 0, lat: 55.7, lon: 12.5, price_per_area: 40909 },
];

const ids = query => new Set(
  app.queryListings(HOMES, new URLSearchParams(query)).listings.map(l => l.case_id));

const tests = {
  "no filters returns everything"() {
    assert.deepStrictEqual(ids(""), new Set(["a", "b", "c"]));
  },
  "a price range is inclusive at both ends"() {
    assert.deepStrictEqual(ids("price_min=3000000&price_max=4500000"),
      new Set(["a", "c"]));
  },
  "a range filter excludes a home with no value for that column"() {
    // SQL compares NULL to nothing, so a home with no recorded lot size
    // never matched a lot-size range either. A missing lot is not a lot of
    // zero, in either direction.
    const homes = HOMES.concat([{ case_id: "no-lot", lot_area: null }]);
    const got = query => new Set(
      app.queryListings(homes, new URLSearchParams(query)).listings.map(l => l.case_id));
    assert.ok(!got("lot_min=100").has("no-lot"));
    assert.ok(!got("lot_max=500").has("no-lot"));
  },
  "the transit sliders are alternatives, not requirements"() {
    // "c" is 900 m from an S-train and 250 m from the Metro. Asking for both
    // within 500 m still matches it on the Metro alone - requiring both at
    // once would only ever match interchanges.
    assert.deepStrictEqual(ids("s_train_max=500&metro_max=500"),
      new Set(["a", "c"]));
  },
  "one slider sets the ceiling for every system"() {
    assert.deepStrictEqual(ids("transit_max=300"), new Set(["a", "c"]));
    assert.deepStrictEqual(ids("transit_max=100"), new Set());
    assert.deepStrictEqual(ids("transit_max=5000"), new Set(["a", "b", "c"]));
  },
  "a link from before the sliders merged still works"() {
    // A per-system limit wins over the general one for its own system.
    assert.deepStrictEqual(ids("transit_max=100&s_train_max=1000"),
      new Set(["a", "c"]));
  },
  "the motorway filter is a floor, not a ceiling"() {
    // Unlike the transit sliders, this one keeps the homes far from a road.
    assert.deepStrictEqual(ids("motorway_min=1000"), new Set(["b", "c"]));
    assert.deepStrictEqual(ids("motorway_min=4000"), new Set(["b"]));
  },
  "the motorway rule still holds across the transit OR group"() {
    assert.deepStrictEqual(ids("s_train_max=500&metro_max=500&motorway_min=1000"),
      new Set(["c"]));
  },
  "different filters combine as AND"() {
    assert.deepStrictEqual(ids("s_train_max=1000&types=villa"), new Set(["c"]));
  },
  "several values for one filter combine as OR"() {
    assert.deepStrictEqual(ids("energy=A&energy=C"), new Set(["a", "b"]));
  },
  "the energy filter takes every A step"() {
    // A2010, A2015, A2020 and the older A1 are one green on the scale and one
    // chip in the filter, so asking for A has to find all of them.
    const homes = HOMES.concat([
      { case_id: "a2020", energy_label: "A2020" },
      { case_id: "a1", energy_label: "A1" },
    ]);
    const got = new Set(app.queryListings(homes, new URLSearchParams("energy=A"))
      .listings.map(l => l.case_id));
    assert.deepStrictEqual(got, new Set(["b", "a2020", "a1"]));
  },
  "a boolean filter is ignored when it is false"() {
    assert.deepStrictEqual(ids("balcony=false"), new Set(["a", "b", "c"]));
    assert.deepStrictEqual(ids("balcony=true"), new Set(["a"]));
  },
  "free text searches the address"() {
    assert.deepStrictEqual(ids("q=stationen"), new Set(["a"]));
    // Case should not matter to someone typing into a search box.
    assert.deepStrictEqual(ids("q=STATIONEN"), new Set(["a"]));
  },
  "the shortlist asks for specific homes by id"() {
    assert.deepStrictEqual(ids("ids=a&ids=c"), new Set(["a", "c"]));
  },
  "an empty shortlist returns nothing rather than everything"() {
    // Falling through to "no filter" would show the whole region as favourites.
    assert.strictEqual(app.queryListings(HOMES, new URLSearchParams("ids=")).total, 0);
  },
  "sorting runs both ways"() {
    const order = q => app.queryListings(HOMES, new URLSearchParams(q))
      .listings.map(l => l.case_id);
    assert.deepStrictEqual(order("sort=price"), ["a", "c", "b"]);
    assert.deepStrictEqual(order("sort=price&desc=true"), ["b", "c", "a"]);
  },
  "sortListings returns a new array rather than reordering its input"() {
    // state.all is sorted on every query - sorting in place would scramble
    // the source data the next filter runs against.
    const input = HOMES.slice();
    const before = input.map(l => l.case_id);
    app.sortListings(input, "price", false);
    assert.deepStrictEqual(input.map(l => l.case_id), before);
  },
  "a home with nothing in the sort column goes last either way"() {
    // "ORDER BY col IS NULL, col" - a missing year is not year zero.
    const homes = HOMES.concat([{ case_id: "z", year_built: null }]);
    const order = desc => app.sortListings(homes, "year_built", desc)
      .map(l => l.case_id);
    assert.strictEqual(order(false).at(-1), "z");
    assert.strictEqual(order(true).at(-1), "z");
  },
  "an unknown sort key falls back rather than scrambling the order"() {
    // The old API answered 400. There is no request to reject now, and a
    // silently unsorted table is worse than the default order.
    assert.ok(!app.SORTABLE_KEYS.has("price;DROP TABLE listings"));
    const order = app.queryListings(
      HOMES, new URLSearchParams("sort=price;DROP TABLE listings")
    ).listings.map(l => l.case_id);
    assert.deepStrictEqual(order, ["a", "c", "b"]);
  },
  "the total counts every match"() {
    assert.strictEqual(app.queryListings(HOMES, new URLSearchParams("")).total, 3);
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try { fn(); console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message}`); }
}
process.exit(failed ? 1 : 0);
