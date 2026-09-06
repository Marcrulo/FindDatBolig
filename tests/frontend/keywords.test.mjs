/* The lazily fetched sales text behind the keyword box.
 *
 * The text is its own download - 2.2 MB gzipped against listings.json's 1.4 -
 * so it is fetched the first time somebody types a keyword and not before.
 * Three things about that are worth a test: it happens once however fast the
 * typing is, what arrives lands on the right homes, and a download that fails
 * is not remembered as an answer.
 */
import assert from "assert";
import { loadApp, dom } from "./harness.mjs";

const HOMES = [
  { case_id: "a", address: "Strandvejen 1" },
  { case_id: "b", address: "Bagvejen 2" },
  // In the listings but not in the text file: a home with no description.
  { case_id: "silent", address: "Tavshedsvej 3" },
];

const TEXT = { a: "villa med garage", b: "hus med sauna" };

/* A fresh module per test, so one test's cached download is not another's
   starting state. `served` is what the next fetch answers with. */
function boot({ ok = true } = {}) {
  const app = loadApp(["ensureKeywords", "state", "chosen", "keywordKeydown",
                       "addKeyword", "restoreFromUrl", "renderKeywordTags",
                       "keywordInput", "renderKeywordPending", "commitKeyword"]);
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(url);
    if (!ok) return { ok: false, status: 404 };
    return { ok: true, json: async () => TEXT };
  };
  app.state.all = HOMES.map(h => ({ ...h }));
  return { app, calls };
}

/* One keystroke into the keyword box: whatever is half-typed, then the key.
   The returned event remembers whether the app claimed it, which is the
   difference between Tab making a tag and Tab leaving the field. */
function type(app, pending, key) {
  dom("kw").value = pending;
  const e = { key, defaulted: false, preventDefault() { e.defaulted = true; } };
  app.keywordKeydown(e);
  return e;
}

const tests = {
  async "the text is fetched once, however many keystrokes ask for it"() {
    const { app, calls } = boot();
    // Three keystrokes in the same tick, before any of them has resolved.
    const [x, y, z] = await Promise.all(
      [app.ensureKeywords(), app.ensureKeywords(), app.ensureKeywords()]);
    assert.deepStrictEqual([x, y, z], [true, true, true]);
    assert.strictEqual(calls.length, 1, `fetched ${calls.length} times`);
    assert.strictEqual(calls[0], "data/search.json");
  },

  async "what arrives is attached to the home it describes"() {
    const { app } = boot();
    await app.ensureKeywords();
    const by = id => app.state.all.find(l => l.case_id === id);
    assert.strictEqual(by("a").keywords, "villa med garage");
    assert.strictEqual(by("b").keywords, "hus med sauna");
    assert.strictEqual(app.state.keywords, true);
  },

  async "a home the file says nothing about gets no text, not another's"() {
    const { app } = boot();
    await app.ensureKeywords();
    const silent = app.state.all.find(l => l.case_id === "silent");
    assert.strictEqual(silent.keywords, "");
  },

  async "a download that failed is not remembered as an answer"() {
    // Caching the failure would leave the box permanently broken for the rest
    // of the session over one dropped request. The next keystroke retries.
    const { app, calls } = boot({ ok: false });
    assert.strictEqual(await app.ensureKeywords(), false);
    assert.strictEqual(await app.ensureKeywords(), false);
    assert.strictEqual(calls.length, 2, "the retry never happened");
    assert.strictEqual(app.state.keywords, false);
  },

  /* ---------- typing turns into tags ---------- */

  async "a finished keyword locks into a tag and clears the box"() {
    const { app } = boot();
    type(app, "garage", "Enter");
    assert.deepStrictEqual([...app.chosen.kw], ["garage"]);
    assert.strictEqual(dom("kw").value, "", "the box kept the committed text");
  },

  async "Enter, a comma and Tab all finish a keyword"() {
    for (const key of ["Enter", ",", "Tab"]) {
      const { app } = boot();
      const e = type(app, "garage", key);
      assert.deepStrictEqual([...app.chosen.kw], ["garage"], `${key} did not commit`);
      // The key did its tag job instead of its browser job: no comma in the
      // box, no newline, and focus stays put for the next keyword.
      assert.strictEqual(e.defaulted, true, `${key} was not intercepted`);
    }
  },

  async "Tab on an empty box still moves on, rather than trapping the cursor"() {
    // Intercepting Tab with nothing to commit would leave a keyboard user
    // unable to leave the field at all.
    const { app } = boot();
    const e = type(app, "", "Tab");
    assert.strictEqual(e.defaulted, false, "Tab was swallowed with nothing to commit");
    assert.strictEqual(app.chosen.kw.size, 0);
  },

  async "more keywords can be added after the first"() {
    const { app } = boot();
    type(app, "garage", "Enter");
    type(app, "brændeovn", ",");
    type(app, "sauna", "Tab");
    assert.deepStrictEqual([...app.chosen.kw], ["garage", "brændeovn", "sauna"]);
  },

  async "the same keyword twice is still one tag"() {
    const { app } = boot();
    type(app, "garage", "Enter");
    type(app, "  GARAGE  ", "Enter");
    assert.deepStrictEqual([...app.chosen.kw], ["garage"]);
  },

  async "a tag keeps the spaces inside it but not the ones around it"() {
    const { app } = boot();
    type(app, "  stor terrasse  ", "Enter");
    assert.deepStrictEqual([...app.chosen.kw], ["stor terrasse"]);
  },

  async "an empty keyword never becomes a tag"() {
    const { app } = boot();
    type(app, "   ", "Enter");
    assert.strictEqual(app.chosen.kw.size, 0);
  },

  async "backspace in an empty box takes back the last tag"() {
    const { app } = boot();
    type(app, "garage", "Enter");
    type(app, "sauna", "Enter");
    type(app, "", "Backspace");
    assert.deepStrictEqual([...app.chosen.kw], ["garage"]);
  },

  async "backspace with something still typed edits that, not the tags"() {
    const { app } = boot();
    type(app, "garage", "Enter");
    const e = type(app, "saun", "Backspace");
    assert.deepStrictEqual([...app.chosen.kw], ["garage"], "a tag was eaten mid-word");
    assert.strictEqual(e.defaulted, false, "the character was not deleted");
  },

  /* ---------- finishing a keyword by tapping it ---------- */

  async "a word being typed offers a way to finish it"() {
    /* No Tab on a phone, and a soft keyboard may never report the comma. So
       the offer to finish the word is on screen, which is how a tag box with
       nothing to autocomplete against usually does it. */
    const { app } = boot();
    dom("kw").value = "garage";
    app.renderKeywordPending();
    assert.strictEqual(dom("kw-add").hidden, false, "nothing offered to tap");
    assert.ok(String(dom("kw-add").innerHTML).includes("garage"),
      "the offer does not name the word it would add");
  },

  async "an empty box offers nothing to finish"() {
    const { app } = boot();
    dom("kw").value = "   ";
    app.renderKeywordPending();
    assert.strictEqual(dom("kw-add").hidden, true);
  },

  async "a word that is already a tag is not offered again"() {
    const { app } = boot();
    app.addKeyword("garage");
    dom("kw").value = "GARAGE";
    app.renderKeywordPending();
    assert.strictEqual(dom("kw-add").hidden, true, "offered a tag that exists");
  },

  async "tapping the offer makes the tag and takes the offer away"() {
    const { app } = boot();
    dom("kw").value = "garage";
    app.renderKeywordPending();
    dom("kw-add").onclick();
    assert.deepStrictEqual([...app.chosen.kw], ["garage"]);
    assert.strictEqual(dom("kw").value, "");
    assert.strictEqual(dom("kw-add").hidden, true);
  },

  async "the offer goes away once the keyword is finished by key"() {
    const { app } = boot();
    dom("kw").value = "garage";
    app.renderKeywordPending();
    type(app, "garage", "Enter");
    assert.strictEqual(dom("kw-add").hidden, true, "the offer outlived its word");
  },

  /* ---------- soft keyboards, which do not report their keys ---------- */

  async "a comma finishes a keyword even when the key was never reported"() {
    /* Android reports "Unidentified" for keydown while its IME is composing,
       so on a phone the comma never arrives as a key at all - it just turns
       up in the value. A phone has no Tab either, which leaves this path
       carrying most of the weight down there. */
    const { app } = boot();
    dom("kw").value = "garage,";
    app.keywordInput();
    assert.deepStrictEqual([...app.chosen.kw], ["garage"]);
    assert.strictEqual(dom("kw").value, "");
  },

  async "what follows the last comma is still being typed"() {
    const { app } = boot();
    dom("kw").value = "garage,sau";
    app.keywordInput();
    assert.deepStrictEqual([...app.chosen.kw], ["garage"]);
    assert.strictEqual(dom("kw").value, "sau", "a half-typed word was eaten");
  },

  async "a pasted list becomes one tag per item"() {
    const { app } = boot();
    dom("kw").value = "garage, sauna, stor have";
    app.keywordInput();
    assert.deepStrictEqual([...app.chosen.kw], ["garage", "sauna"]);
    // No trailing comma, so the last item is left in the box to finish.
    assert.strictEqual(dom("kw").value, " stor have");
  },

  async "typing an ordinary word touches nothing until it is finished"() {
    const { app } = boot();
    dom("kw").value = "gara";
    app.keywordInput();
    assert.strictEqual(app.chosen.kw.size, 0);
    assert.strictEqual(dom("kw").value, "gara");
  },

  async "a comma on its own makes no tag"() {
    const { app } = boot();
    dom("kw").value = ",";
    app.keywordInput();
    assert.strictEqual(app.chosen.kw.size, 0);
    assert.strictEqual(dom("kw").value, "");
  },

  async "a keyword cannot put live markup in the tag row"() {
    /* The tag row is a new innerHTML sink fed by text a reader typed - or by
       text a crafted ?kw= put there for them. The filter bar had exactly this
       hole once; a second place that prints the same string is a second
       chance at it. */
    const { app } = boot();
    const payload = `<img src=x onerror=alert(document.domain)>`;

    app.addKeyword("garage");
    app.renderKeywordTags();
    const benign = String(dom("kw-tags").innerHTML);

    app.chosen.kw.clear();
    app.addKeyword(payload);
    app.renderKeywordTags();
    const hostile = String(dom("kw-tags").innerHTML);

    assert.ok(benign.includes("garage"), `the tag row never rendered: ${benign}`);
    /* Compare the elements, not the whole tags: the keyword is printed into
       an attribute as well as the text, so the attribute values differ
       between these two by design. What must not differ is how many elements
       the row ended up with, and which. */
    const elements = html => html.match(/<\/?[a-z]+/gi);
    assert.deepStrictEqual(elements(hostile), elements(benign),
      `the keyword put an element in the tag row: ${hostile}`);
    assert.ok(!hostile.includes(payload), `the raw payload reached innerHTML: ${hostile}`);
    // Escaped, not dropped - the reader still sees the tag they made.
    assert.ok(hostile.includes("&lt;img"), `the tag was dropped instead: ${hostile}`);
  },

  async "the tag row is out of the way when there are no tags"() {
    const { app } = boot();
    app.renderKeywordTags();
    assert.strictEqual(dom("kw-tags").hidden, true);
    app.addKeyword("garage");
    app.renderKeywordTags();
    assert.strictEqual(dom("kw-tags").hidden, false);
  },

  async "a shared link brings its tags back, tidied the same way"() {
    // Repeated parameters, like the type and energy chips use. A link edited
    // by hand can carry anything, so what comes out of one has to be put
    // through the same tidying a typed keyword gets.
    const { app } = boot();
    globalThis.location = { search: "?kw=garage&kw=%20STOR%20HAVE%20&kw=garage" };
    try { app.restoreFromUrl(); } finally { globalThis.location = { search: "" }; }
    assert.deepStrictEqual([...app.chosen.kw], ["garage", "stor have"]);
  },

  async "nothing is fetched until something asks"() {
    // The whole point of the second file: loading the page must not pay for
    // text that most visitors never search.
    const { calls } = boot();
    assert.strictEqual(calls.length, 0);
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try { await fn(); console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message}`); }
}
process.exit(failed ? 1 : 0);
