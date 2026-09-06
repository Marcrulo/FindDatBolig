import assert from "assert";
import { loadApp, dom } from "./harness.mjs";

const app = loadApp(["range", "walk", "metres", "kr", "num", "digitsOnly", "grouped",
                     "proximityRows", "energyLabel", "googleMapsUrl", "energyStep",
                     "FILTER_LABELS", "esc", "renderActiveFilters", "chosen"]);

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
  "a number that arrived from the URL as a string still gets separated"() {
    const grouped = (3000000).toLocaleString("da-DK");
    assert.strictEqual(app.kr("3000000"), grouped + " kr");
    assert.strictEqual(app.num("3000000"), grouped);
    // Nothing numeric in it: a dash beats printing "NaN".
    assert.strictEqual(app.num(""), "—");
    assert.strictEqual(app.num("kr"), "—");
  },
  "the price filter tag reads as money, not as digits"() {
    const price = app.FILTER_LABELS.find(f => f.label === "Price");
    const lo = (3000000).toLocaleString("da-DK");
    const hi = (4500000).toLocaleString("da-DK");
    assert.strictEqual(price.fmt("3000000", "4500000"), `${lo} kr – ${hi} kr`);
    assert.strictEqual(price.fmt("3000000", null), `from ${lo} kr`);
    // A year is not money and must not be grouped into "2.005".
    const built = app.FILTER_LABELS.find(f => f.label === "Built");
    assert.strictEqual(built.fmt("2005"), "from 2005");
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
  "a price field groups its digits as it is typed"() {
    assert.strictEqual(app.grouped("1500000"), (1500000).toLocaleString("da-DK"));
    assert.strictEqual(app.grouped(""), "");
  },
  "a grouped price field hands back bare digits"() {
    assert.strictEqual(app.digitsOnly("1.500.000"), "1500000");
    assert.strictEqual(app.digitsOnly(""), "");
    assert.strictEqual(app.digitsOnly(null), "");
  },
  "the nearest transit is listed closest first, whatever system it is"() {
    const html = app.proximityRows({
      nearest_s_train: "Valby", dist_s_train_m: 1200,
      nearest_metro: "Enghave Plads", dist_metro_m: 400,
      nearest_regional: "København H", dist_regional_m: 900,
    });
    const order = [...html.matchAll(/class="badge"[^>]*>(\w+)</g)].map(m => m[1]);
    assert.deepStrictEqual(order, ["M", "R", "S"]);
  },
  "a system with nothing measured is left out, and so is the motorway"() {
    const html = app.proximityRows({
      nearest_metro: "Enghave Plads", dist_metro_m: 400, dist_motorway_m: 250,
    });
    assert.ok(html.includes("Enghave Plads"));
    assert.ok(!html.includes("Motorway"), "the motorway is not transit");
    assert.strictEqual(html.match(/prox-row/g).length, 1);
  },
  "a house with no measured station still renders"() {
    assert.ok(app.proximityRows({}).includes("Nothing measured"));
  },
  "a station too far to walk to is not listed as this house's station"() {
    // Four stations named for a house in Gribskov says it is well connected
    // when the nearest platform is an hour away.
    const html = app.proximityRows({
      nearest_s_train: "Hillerod", dist_s_train_m: 900,
      nearest_metro: "Vanlose", dist_metro_m: 26000,
    });
    assert.ok(html.includes("Hillerod"));
    assert.ok(!html.includes("Vanlose"));
  },
  "a house with every station out of reach says so"() {
    // Different from having no measurement at all: these were measured, and
    // the answer is that none of them is near.
    const html = app.proximityRows({
      nearest_s_train: "Hillerod", dist_s_train_m: 26000,
    });
    assert.ok(html.includes("within"), html);
    assert.ok(!html.includes("Nothing measured"), html);
  },
  "an energy label carries the colour of its own step on the scale"() {
    assert.ok(app.energyLabel("A2020").includes("#14803c"));
    assert.ok(app.energyLabel("G").includes("#e30f31"));
    // Every A step is one green and one letter: A2020 shows as "A".
    for (const a of ["A2020", "A2015", "A2010", "A1", "A"]) {
      assert.ok(app.energyLabel(a).includes(">A<"), `${a} should read as A`);
    }
    // White letters on the dark steps, dark ink on the yellows.
    assert.ok(app.energyLabel("B").includes("#fff"));
    assert.ok(app.energyLabel("D").includes("#16202e"));
    // Unknown or missing labels must not turn into a blank coloured chip.
    assert.strictEqual(app.energyLabel(null), "—");
    assert.strictEqual(app.energyLabel("Z"), "Z");
  },
  "the table shows the same step the filter offers"() {
    assert.strictEqual(app.energyStep("A2015"), "A");
    assert.strictEqual(app.energyStep("C"), "C");
    assert.strictEqual(app.energyStep(null), null);
  },
  "the map link points at the coordinates, not at the street name"() {
    assert.strictEqual(
      app.googleMapsUrl({ lat: 55.6761, lon: 12.5683, address: "Rådhuspladsen 1" }),
      "https://www.google.com/maps/search/?api=1&query=55.6761,12.5683");
  },

  /* This was a real hole, not a hypothetical one. The filter bar printed the
     search term straight into innerHTML, so ?q=<img src=x onerror=...> ran.
     It cost nothing on 127.0.0.1; on marcrulo.github.io every Pages project
     on the account shares one origin, so a crafted link reached the DOM and
     localStorage of every other page hosted there. */
  "a crafted ?q= or ?kw= cannot put live markup in the filter bar"() {
    /* Render the same bar twice and compare the tags. The payload is allowed
       to appear as text - it is the reader's own search term, shown back to
       them - but it must not contribute a single tag. Grepping for "onerror="
       would not do: that substring survives escaping, harmlessly, as text.

       Both boxes are checked. They print through the same formatter, which is
       exactly why the second one is easy to add and cheap to keep: the day
       someone gives the keyword chip its own markup, this fails. */
    /* The two boxes hold their value in different places now - the address
       box in the input, a keyword in the committed tags - so each is set the
       way the app itself would have set it. */
    const render = (which, value) => {
      if (which === "q") dom("q").value = value;
      else app.chosen.kw.add(value);
      try { app.renderActiveFilters(); }
      finally { dom("q").value = ""; app.chosen.kw.clear(); }
      const html = String(dom("active-filters").innerHTML);
      return { html, tags: html.match(/<[^>]*>/g) || [] };
    };

    const payload = `<img src=x onerror=alert(document.domain)>`;
    for (const [id, label] of [["q", "Address"], ["kw", "Keyword"]]) {
      const benign = render(id, "roskilde");
      const hostile = render(id, payload);

      // It has to have rendered at all, or the rest of this proves nothing.
      assert.ok(benign.html.includes(label),
        `the filter bar never rendered ${id}: ${benign.html}`);
      assert.deepStrictEqual(hostile.tags, benign.tags,
        `${id} put markup in the bar: ${hostile.html}`);
      assert.ok(!hostile.html.includes(payload),
        `the raw ${id} payload reached innerHTML: ${hostile.html}`);
      // Escaped, not silently dropped - the reader still sees what they typed.
      assert.ok(hostile.html.includes("&lt;img"),
        `${id} was dropped rather than escaped: ${hostile.html}`);
    }
  },

  "ticking the parking box puts it in the URL and on the filter bar"() {
    /* The boolean filters have always worked from a link; this is the first
       with a control behind it, so the path from the checkbox to the query is
       new and worth one test. */
    dom("parking").checked = true;
    try { app.renderActiveFilters(); } finally { dom("parking").checked = false; }
    const html = String(dom("active-filters").innerHTML);
    assert.ok(html.includes("Garage / carport"),
      `the parking chip never rendered: ${html}`);
  },

  "escaping closes the attribute quotes too, not just the angle brackets"() {
    // href="${...}" and src="${...}" carry scraped strings; a bare quote in
    // one of them would end the attribute and start a new one.
    assert.strictEqual(app.esc(`" onmouseover="x`), "&quot; onmouseover=&quot;x");
    assert.strictEqual(app.esc("' onfocus='x"), "&#39; onfocus=&#39;x");
    assert.strictEqual(app.esc("<b>&</b>"), "&lt;b&gt;&amp;&lt;/b&gt;");
    // Nothing to escape must come back untouched, ampersand rule included.
    assert.strictEqual(app.esc("Rådhuspladsen 1"), "Rådhuspladsen 1");
    // A missing value is an empty string, never the word "null".
    assert.strictEqual(app.esc(null), "");
    assert.strictEqual(app.esc(undefined), "");
  },

  "an energy label that is not on the scale is escaped, not passed through"() {
    // energyLabel returns markup, so it is the one place that must escape its
    // own fallback: off-scale labels come back as the raw scraped string.
    const out = app.energyLabel("<img src=x onerror=alert(1)>");
    assert.ok(!/<img/i.test(out), `raw markup out of energyLabel: ${out}`);
    assert.ok(out.includes("&lt;img"), `label was dropped instead: ${out}`);
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try { fn(); console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message}`); }
}
console.log(`\n${Object.keys(tests).length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
