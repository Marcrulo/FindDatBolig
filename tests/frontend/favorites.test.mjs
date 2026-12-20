/* Favorites: starred homes kept in a secret Gist, so they follow the owner
 * from one device to the next.
 *
 * Pages only serves files, so GitHub's API is the backend, and a token pasted
 * in once per device is both the credential and the whitelist. Everything here
 * runs against an in-memory GitHub that answers the four Gist calls the app
 * makes, and checks what ends up in the Gist - which is what another device
 * will read - rather than what the app believes it wrote.
 */
import assert from "assert";
import { loadApp, dom } from "./harness.mjs";

// The name other devices find the Gist by, so it is a contract, not a detail.
const FILE = "finddatbolig-favorites.json";

const HOMES = [
  { case_id: "a", address: "Strandvejen 1", zip_code: "2900", city: "Hellerup",
    address_type: "villa", price: 9500000, housing_area: 180, rooms: 6,
    image_url: "https://img.example/a.jpg", case_url: "https://agent.example/a",
    lat: 55.73, lon: 12.57, noise_db: 60, realtor: "Home" },
  { case_id: "b", address: "Bagvejen 2", zip_code: "2800", city: "Lyngby",
    address_type: "condo", price: 3200000, housing_area: 78, rooms: 3,
    image_url: null, case_url: "https://agent.example/b",
    lat: 55.77, lon: 12.50, noise_db: 55, realtor: "EDC" },
];

const star = (id, extra = {}) => ({
  case_id: id, address: "Old address", price: 1, starred_at: "2026-09-01T10:00:00.000Z",
  ...extra,
});

/* GitHub, as far as the app can see it: a token it accepts, and the Gists
   that token owns. `down` makes every call fail the way a dropped connection
   does, before any answer. */
function fakeGitHub({ token = "good", gists = [], startToken = "start" } = {}) {
  const hub = { gists: new Map(), calls: [], down: false, token, started: [] };
  for (const g of gists) hub.gists.set(g.id, structuredClone(g));
  let made = 0;
  const reply = (status, body) =>
    ({ ok: status >= 200 && status < 300, status, json: async () => body });

  hub.fetch = async (url, options = {}) => {
    const u = new URL(String(url), "https://marcrulo.github.io/FindDatBolig/");
    const method = options.method || "GET";
    // Opening a home also asks the site for its bus routes; there are none.
    if (u.host !== "api.github.com") return reply(200, { type: "FeatureCollection", features: [] });
    hub.calls.push(`${method} ${u.pathname}${u.search}`);
    if (hub.down) throw new TypeError("Failed to fetch");
    const body = options.body ? JSON.parse(options.body) : null;
    // The repository's Actions answer the start token, not the Gist one.
    const actions = u.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/actions\/workflows\/([^/]+)(\/dispatches)?$/);
    if (actions && (options.headers || {}).Authorization !== `Bearer ${startToken}`) {
      return reply(401, { message: "Bad credentials" });
    }
    if (actions && !actions[3] && method === "GET") return reply(200, { path: actions[2] });
    const dispatch = actions && actions[3] ? actions : null;
    if (dispatch && method === "POST") {
      // What the workflow will see when it reads the favorites Gist.
      hub.started.push({ repo: dispatch[1], workflow: dispatch[2], ref: body.ref,
                         favorites: hub.favorites().map(f => f.case_id) });
      return reply(204, null);
    }
    if ((options.headers || {}).Authorization !== `Bearer ${hub.token}`) {
      return reply(401, { message: "Bad credentials" });
    }

    if (u.pathname === "/gists" && method === "GET") {
      const per = +u.searchParams.get("per_page") || 30;
      const page = +u.searchParams.get("page") || 1;
      const all = [...hub.gists.values()];
      return reply(200, all.slice((page - 1) * per, page * per)
        .map(g => ({ id: g.id, files: Object.fromEntries(
          Object.keys(g.files).map(name => [name, { filename: name }])) })));
    }
    if (u.pathname === "/gists" && method === "POST") {
      const id = `made${++made}`;
      hub.gists.set(id, { id, public: body.public, files: body.files });
      return reply(201, hub.gists.get(id));
    }
    const gist = hub.gists.get(u.pathname.replace("/gists/", ""));
    if (!gist) return reply(404, { message: "Not Found" });
    if (method === "GET") return reply(200, structuredClone(gist));
    if (method === "PATCH") {
      Object.assign(gist.files, body.files);
      return reply(200, structuredClone(gist));
    }
    return reply(405, {});
  };
  // What another device would read out of the favorites Gist.
  hub.favorites = () => {
    const ours = [...hub.gists.values()].filter(g => g.files[FILE]);
    assert.strictEqual(ours.length, 1, `expected one favorites Gist, found ${ours.length}`);
    return JSON.parse(ours[0].files[FILE].content);
  };
  hub.apiCalls = () => hub.calls.length;
  return hub;
}

const gistWith = (list, id = "g1", material = null) =>
  ({ id, public: false, files: {
    [FILE]: { content: JSON.stringify(list) },
    // The material workflow's file, beside the list in the same Gist.
    ...(material ? { [MATERIAL]: { content: JSON.stringify(material) } } : {}),
  } });

const MATERIAL = "finddatbolig-material.json";

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: k => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => data.set(k, String(v)),
    removeItem: k => data.delete(k),
  };
}

/* A device with this storage, talking to this GitHub, with these homes on the
   map. Storage and GitHub can be passed in, so a second boot is the same
   device coming back next week. */
function boot({ hub = fakeGitHub(), storage = memoryStorage(), homes = HOMES } = {}) {
  const app = loadApp(["state", "favoriteSnapshot", "startFavorites", "setupFavorites", "setupStartToken",
                       "toggleFavorite", "isFavorite", "turnOffFavorites", "showDetail", "load",
                       "openFavorites", "favoritesHashChanged"]);
  globalThis.fetch = hub.fetch;
  globalThis.localStorage = storage;
  app.state.all = homes.map(h => ({ ...h }));
  return { app, hub, storage };
}

// A device that was set up earlier: it has a token and knows its Gist.
const whitelisted = (extra = {}) =>
  memoryStorage({ "fdb.favorites.token": "good", "fdb.favorites.gist": "g1", ...extra });
// ...and has the optional token that starts the material workflow.
const canStart = (extra = {}) => whitelisted({ "fdb.favorites.start-token": "start", ...extra });

const tests = {
  /* ---------- the whitelist ---------- */

  async "a device with no token shows no star and asks GitHub nothing"() {
    const { app, hub } = boot({ hub: fakeGitHub({ gists: [gistWith([star("a")])] }) });
    await app.startFavorites();
    app.showDetail("a");
    assert.ok(!String(dom("detail").innerHTML).includes("detail-star"),
      "a device that is not whitelisted was offered the star");
    assert.strictEqual(dom("view-favorites").hidden, true, "the Favorites button showed");
    assert.strictEqual(hub.apiCalls(), 0, "asked GitHub without a token");
  },

  async "a whitelisted device gets the star in the panel"() {
    const { app } = boot({ hub: fakeGitHub({ gists: [gistWith([])] }), storage: whitelisted() });
    await app.startFavorites();
    app.showDetail("a");
    assert.ok(String(dom("detail").innerHTML).includes("detail-star"), "no star");
    assert.strictEqual(dom("view-favorites").hidden, false, "no Favorites button");
  },

  async "the star says whether this home is already a favorite"() {
    const { app } = boot({ hub: fakeGitHub({ gists: [gistWith([star("a")])] }),
                           storage: whitelisted() });
    await app.startFavorites();
    app.showDetail("a");
    assert.match(String(dom("detail").innerHTML), /id="detail-star"[^>]*aria-pressed="true"/);
    app.showDetail("b");
    assert.match(String(dom("detail").innerHTML), /id="detail-star"[^>]*aria-pressed="false"/);
  },

  async "opening the page at #favorites-setup shows the setup box"() {
    const { app } = boot();
    dom("fav-setup").hidden = true;
    globalThis.location = { search: "", hash: "#favorites-setup" };
    try { app.favoritesHashChanged(); } finally { globalThis.location = { search: "" }; }
    assert.strictEqual(dom("fav-setup").hidden, false);
  },

  async "any other address leaves the setup box shut"() {
    const { app } = boot();
    dom("fav-setup").hidden = true;
    globalThis.location = { search: "", hash: "#somewhere" };
    try { app.favoritesHashChanged(); } finally { globalThis.location = { search: "" }; }
    assert.strictEqual(dom("fav-setup").hidden, true);
  },

  /* ---------- setting a device up ---------- */

  async "the first device's token makes a secret favorites Gist"() {
    const { app, hub, storage } = boot();
    const result = await app.setupFavorites("good");
    assert.strictEqual(result.ok, true, result.message);
    assert.deepStrictEqual(hub.favorites(), []);
    assert.strictEqual([...hub.gists.values()][0].public, false, "the Gist is public");
    assert.strictEqual(storage.getItem("fdb.favorites.token"), "good");
    assert.strictEqual(dom("view-favorites").hidden, false, "set up, but no Favorites button");
  },

  async "the next device finds that Gist instead of making another"() {
    const hub = fakeGitHub({ gists: [{ id: "other", files: { "notes.md": { content: "x" } } },
                                     gistWith([star("a")])] });
    const { app } = boot({ hub });
    assert.strictEqual((await app.setupFavorites("good")).ok, true);
    assert.strictEqual(hub.gists.size, 2, "made a second favorites Gist");
    assert.strictEqual(app.isFavorite("a"), true, "the other device's favorite is missing");
  },

  async "the Gist is found even when it is not on the first page of Gists"() {
    const others = Array.from({ length: 150 }, (_, i) =>
      ({ id: `n${i}`, files: { [`note${i}.md`]: { content: "x" } } }));
    const hub = fakeGitHub({ gists: [...others, gistWith([star("a")])] });
    const { app } = boot({ hub });
    await app.setupFavorites("good");
    assert.strictEqual(hub.gists.size, 151, "missed the Gist on page two and made another");
  },

  async "a token GitHub refuses is not kept"() {
    const { app, storage } = boot();
    const result = await app.setupFavorites("wrong");
    assert.strictEqual(result.ok, false);
    assert.match(result.message, /token/i);
    assert.strictEqual(storage.getItem("fdb.favorites.token"), null, "kept a bad token");
    assert.strictEqual(app.state.favorites, null, "favorites came on anyway");
  },

  async "a pasted token is trimmed of the whitespace copying brings with it"() {
    const { app, storage } = boot();
    assert.strictEqual((await app.setupFavorites("  good\n")).ok, true);
    assert.strictEqual(storage.getItem("fdb.favorites.token"), "good");
  },

  async "turning favorites off forgets the token on this device"() {
    const { app, storage } = boot({ hub: fakeGitHub({ gists: [gistWith([star("a")])] }),
                                    storage: whitelisted() });
    await app.startFavorites();
    app.turnOffFavorites();
    assert.strictEqual(storage.getItem("fdb.favorites.token"), null);
    assert.strictEqual(app.state.favorites, null);
    assert.strictEqual(dom("view-favorites").hidden, true);
  },

  /* ---------- starring ---------- */

  async "a star saves the home's main data and link to the Gist"() {
    const { app, hub } = boot({ hub: fakeGitHub({ gists: [gistWith([])] }), storage: whitelisted() });
    await app.startFavorites();
    await app.toggleFavorite("a");
    const [saved] = hub.favorites();
    for (const [key, value] of Object.entries({
      case_id: "a", address: "Strandvejen 1", zip_code: "2900", city: "Hellerup",
      price: 9500000, housing_area: 180, rooms: 6,
      case_url: "https://agent.example/a", image_url: "https://img.example/a.jpg",
    })) assert.strictEqual(saved[key], value, `${key} was not saved`);
    assert.ok(!Number.isNaN(Date.parse(saved.starred_at)), "no date it was starred");
  },

  async "starring a favorite again takes it out of the Gist"() {
    const { app, hub } = boot({ hub: fakeGitHub({ gists: [gistWith([star("a"), star("b")])] }),
                                storage: whitelisted() });
    await app.startFavorites();
    await app.toggleFavorite("a");
    assert.deepStrictEqual(hub.favorites().map(f => f.case_id), ["b"]);
    assert.strictEqual(app.isFavorite("a"), false);
  },

  async "two stars in quick succession are both saved"() {
    const { app, hub } = boot({ hub: fakeGitHub({ gists: [gistWith([])] }), storage: whitelisted() });
    await app.startFavorites();
    await Promise.all([app.toggleFavorite("a"), app.toggleFavorite("b")]);
    assert.deepStrictEqual(hub.favorites().map(f => f.case_id).sort(), ["a", "b"]);
  },

  async "a star that could not be saved is saved next time instead of lost"() {
    const hub = fakeGitHub({ gists: [gistWith([])] });
    const storage = whitelisted();
    const first = boot({ hub, storage });
    await first.app.startFavorites();
    hub.down = true;
    // The app says so on the console, which is right, and noise here.
    const warn = console.warn;
    console.warn = () => {};
    try { await first.app.toggleFavorite("a"); } finally { console.warn = warn; }
    assert.deepStrictEqual(hub.favorites(), [], "the fake saved while down");

    hub.down = false;
    const again = boot({ hub, storage });
    await again.app.startFavorites();
    assert.deepStrictEqual(hub.favorites().map(f => f.case_id), ["a"],
      "the star made while GitHub was unreachable never arrived");
  },

  /* ---------- the weekly check ---------- */

  async "a home that is no longer for sale drops out of the favorites"() {
    const hub = fakeGitHub({ gists: [gistWith([star("a"), star("sold")])] });
    const { app } = boot({ hub, storage: whitelisted() });
    await app.startFavorites();
    assert.deepStrictEqual(hub.favorites().map(f => f.case_id), ["a"]);
    assert.deepStrictEqual(app.state.favorites.map(f => f.case_id), ["a"]);
  },

  async "a favorite still for sale takes this week's price, and keeps its star date"() {
    const hub = fakeGitHub({ gists: [gistWith([star("a", { price: 9900000 })])] });
    const { app } = boot({ hub, storage: whitelisted() });
    await app.startFavorites();
    const [saved] = hub.favorites();
    assert.strictEqual(saved.price, 9500000);
    assert.strictEqual(saved.address, "Strandvejen 1");
    assert.strictEqual(saved.starred_at, "2026-09-01T10:00:00.000Z");
  },

  async "if the homes did not load, no favorite is dropped"() {
    // An empty list means the download failed, not that every home sold.
    const hub = fakeGitHub({ gists: [gistWith([star("a"), star("b")])] });
    const { app } = boot({ hub, storage: whitelisted(), homes: [] });
    await app.startFavorites();
    assert.deepStrictEqual(hub.favorites().map(f => f.case_id), ["a", "b"]);
    assert.strictEqual(app.state.favorites.length, 2);
  },

  /* ---------- when GitHub says no ---------- */

  async "a token GitHub stops accepting turns favorites off on this device"() {
    const hub = fakeGitHub({ gists: [gistWith([star("a")])] });
    const { app, storage } = boot({ hub, storage: whitelisted({ "fdb.favorites.token": "revoked" }) });
    await app.startFavorites();
    assert.strictEqual(app.state.favorites, null, "still on with a dead token");
    assert.strictEqual(storage.getItem("fdb.favorites.token"), null, "kept the dead token");
    assert.strictEqual(dom("view-favorites").hidden, true);
  },

  async "a Gist deleted on GitHub is made again rather than failing every visit"() {
    const hub = fakeGitHub({ gists: [] });
    const { app } = boot({ hub, storage: whitelisted() });
    await app.startFavorites();
    await app.toggleFavorite("b");
    assert.deepStrictEqual(hub.favorites().map(f => f.case_id), ["b"]);
  },

  /* ---------- the list ---------- */

  async "the list links each favorite to its listing"() {
    const { app } = boot({ hub: fakeGitHub({ gists: [gistWith([])] }), storage: whitelisted() });
    await app.startFavorites();
    await app.toggleFavorite("a");
    app.openFavorites();
    const html = String(dom("favorites").innerHTML);
    assert.ok(html.includes("Strandvejen 1"), "the address is missing");
    assert.ok(html.includes('href="https://agent.example/a"'), "the link is missing");
  },

  /* The list and a home take the same place on screen, so one replaces the
     other. Stacked, the Favorites button opened a list underneath the home
     and nothing visibly happened. */
  async "opening a home puts the favorites list away"() {
    const { app } = boot({ hub: fakeGitHub({ gists: [gistWith([star("a")])] }),
                           storage: whitelisted() });
    await app.startFavorites();
    app.openFavorites();
    app.showDetail("a");
    assert.strictEqual(dom("detail").hidden, false, "the home did not open");
    assert.strictEqual(dom("favorites").hidden, true, "the list stayed open under the home");
  },

  async "opening the favorites puts the open home away"() {
    const { app } = boot({ hub: fakeGitHub({ gists: [gistWith([star("a")])] }),
                           storage: whitelisted() });
    await app.startFavorites();
    app.showDetail("a");
    app.openFavorites();
    assert.strictEqual(dom("favorites").hidden, false, "the list did not open");
    assert.strictEqual(dom("detail").hidden, true, "the home stayed open over the list");
  },

  /* The 401 path says why favorites went away. It has to survive the query
     that runs right after startup, which ends by clearing the status box -
     otherwise the reader is left with no star, no button and no reason. */
  async "the reason favorites switched off outlives the first query"() {
    const hub = fakeGitHub({ gists: [gistWith([star("a")])] });
    const { app } = boot({ hub, storage: whitelisted({ "fdb.favorites.token": "revoked" }) });
    await app.startFavorites();
    const said = String(dom("status").innerHTML);
    assert.match(said, /token/i, "said nothing about the token");
    await app.load();
    assert.strictEqual(dom("status").hidden, false, "the reason was wiped by the query");
    assert.match(String(dom("status").innerHTML), /token/i, "a different message replaced it");
  },

  /* ---------- a favorite's sales material ---------- */

  async "starring a home starts the material workflow once the star is saved"() {
    const hub = fakeGitHub({ gists: [gistWith([])] });
    const { app } = boot({ hub, storage: canStart() });
    await app.startFavorites();
    app.showDetail("a");
    await app.toggleFavorite("a");
    assert.strictEqual(hub.started.length, 1, "the workflow was not started");
    const run = hub.started[0];
    assert.deepStrictEqual([run.repo, run.workflow, run.ref],
                           ["Marcrulo/FindDatBolig", "material.yml", "master"]);
    assert.deepStrictEqual(run.favorites, ["a"], "started before the star reached the Gist");
    // The open home says the lookup is under way until the links come.
    assert.match(String(dom("detail-material").innerHTML), /Looking up the sales material/);
  },

  async "unstarring starts nothing"() {
    const hub = fakeGitHub({ gists: [gistWith([star("a")])] });
    const { app } = boot({ hub, storage: canStart() });
    await app.startFavorites();
    await app.toggleFavorite("a");
    assert.strictEqual(hub.started.length, 0);
  },

  async "a home that already has its links is not looked up again"() {
    const material = { a: { documents: [], overlay: "https://www.nybolig.dk/login/user/downloadsalesmaterials?x=1" } };
    // Starred before on another device, unstarred here, and starred again.
    const hub = fakeGitHub({ gists: [gistWith([star("a")], "g1", material)] });
    const { app } = boot({ hub, storage: canStart() });
    await app.startFavorites();
    await app.toggleFavorite("a");
    await app.toggleFavorite("a");
    assert.strictEqual(hub.started.length, 0, "started a lookup for a home with links");
  },

  async "without a start token a star asks for no lookup, and the panel says when"() {
    const hub = fakeGitHub({ gists: [gistWith([])] });
    const { app } = boot({ hub, storage: whitelisted() });
    await app.startFavorites();
    app.showDetail("a");
    dom("status").innerHTML = "";
    await app.toggleFavorite("a");
    assert.deepStrictEqual(hub.favorites().map(f => f.case_id), ["a"]);
    assert.ok(!hub.calls.some(c => c.includes("/actions/")), "asked GitHub's Actions anyway");
    assert.strictEqual(String(dom("status").innerHTML), "", "complained about a missing token");
    assert.match(String(dom("detail-material").innerHTML), /every day/);
  },

  async "a start token GitHub refuses still stars, and says so once"() {
    const hub = fakeGitHub({ gists: [gistWith([])] });
    const { app } = boot({ hub, storage: canStart({ "fdb.favorites.start-token": "revoked" }) });
    await app.startFavorites();
    dom("status").innerHTML = "";
    await app.toggleFavorite("a");
    assert.deepStrictEqual(hub.favorites().map(f => f.case_id), ["a"], "the star was lost");
    assert.match(String(dom("status").innerHTML), /start token/);
    dom("status").innerHTML = "";
    await app.toggleFavorite("b");
    assert.strictEqual(String(dom("status").innerHTML), "", "said it again for the next star");
  },

  async "a favorite shows its documents by kind, the salgsopstilling first"() {
    const material = { a: { overlay: null, documents: [
      { kind: "energimaerke", name: "Salgsopstilling", url: "https://x.mindworking.eu/1" },
      { kind: null, name: "Bilag", url: "https://x.mindworking.eu/2" },
      { kind: "salgsopstilling", name: "Tilstandsrapport", url: "https://x.mindworking.eu/3" },
    ] } };
    const hub = fakeGitHub({ gists: [gistWith([star("a")], "g1", material)] });
    const { app } = boot({ hub, storage: whitelisted() });
    await app.startFavorites();
    app.showDetail("a");
    const html = String(dom("detail").innerHTML);
    const names = [...html.matchAll(/class="material-link"[^>]*>([^<]+)</g)].map(m => m[1].trim());
    // Named by what the PDF is, not by the agent's label; unknown keeps its label.
    assert.deepStrictEqual(names, ["Salgsopstilling", "Energimærke", "Bilag"]);
    assert.ok(html.indexOf("mindworking.eu/3") < html.indexOf("mindworking.eu/1"));
  },

  async "an Estate or Nybolig favorite links to the agent's document list"() {
    const overlay = "https://www.nybolig.dk/login/user/downloadsalesmaterials?ctxName=DownloadSalesMaterials&ctxParameters=SUNhc2U6ODA4MTkz";
    const hub = fakeGitHub({ gists: [gistWith([star("a")], "g1", { a: { documents: [], overlay } })] });
    const { app } = boot({ hub, storage: whitelisted() });
    await app.startFavorites();
    app.showDetail("a");
    const html = String(dom("detail").innerHTML);
    assert.ok(html.includes(`href="${overlay.replace(/&/g, "&amp;")}"`), "no link to the list");
    assert.match(html, /your login/);
  },

  async "a home that is not a favorite shows no material"() {
    const material = { b: { overlay: null, documents: [
      { kind: "salgsopstilling", name: "x", url: "https://x.mindworking.eu/1" }] } };
    const hub = fakeGitHub({ gists: [gistWith([star("a")], "g1", material)] });
    const { app } = boot({ hub, storage: whitelisted() });
    await app.startFavorites();
    app.showDetail("b");
    assert.ok(!String(dom("detail").innerHTML).includes("material-link"));
  },

  async "only web addresses from the material file become links"() {
    const material = { a: { overlay: null, documents: [
      { kind: "salgsopstilling", name: "x", url: "javascript:alert(1)" },
      { kind: "tilstandsrapport", name: '<img src=x onerror="alert(1)">', url: "https://x.mindworking.eu/2" },
      { kind: null, name: '<img src=x onerror="alert(1)">', url: "https://x.mindworking.eu/3" },
    ] } };
    const hub = fakeGitHub({ gists: [gistWith([star("a")], "g1", material)] });
    const { app } = boot({ hub, storage: whitelisted() });
    await app.startFavorites();
    app.showDetail("a");
    const html = String(dom("detail").innerHTML);
    assert.ok(!html.includes("javascript:"), "linked a script address");
    assert.ok(!html.includes("<img src=x"), "unescaped markup");
  },

  async "copies of one document show what tells them apart, escaped"() {
    const material = { a: { overlay: null, documents: [
      { kind: "energimaerke", name: "E", url: "https://x.mindworking.eu/1", detail: "Vej 10B, 2026" },
      { kind: "energimaerke", name: "E", url: "https://x.mindworking.eu/2", detail: "<b>10A</b>, 2020" },
    ] } };
    const hub = fakeGitHub({ gists: [gistWith([star("a")], "g1", material)] });
    const { app } = boot({ hub, storage: whitelisted() });
    await app.startFavorites();
    app.showDetail("a");
    const html = String(dom("detail").innerHTML);
    assert.ok(html.indexOf("Vej 10B, 2026") < html.indexOf("2020"), "order changed");
    assert.match(html, /Energimærke <span class="material-detail">\(Vej 10B, 2026\)/);
    assert.ok(!html.includes("<b>10A"), "unescaped markup");
  },

  async "a favorite without links shows why, escaped"() {
    const material = { a: { overlay: null, documents: [],
      reason: 'home only sends it by email <img src=x onerror="alert(1)">' } };
    const hub = fakeGitHub({ gists: [gistWith([star("a")], "g1", material)] });
    const { app } = boot({ hub, storage: whitelisted() });
    await app.startFavorites();
    app.showDetail("a");
    const html = String(dom("detail").innerHTML);
    assert.match(html, /home only sends it by email/);
    assert.match(html, /Looked up again every day/);
    assert.ok(!html.includes("<img src=x"), "unescaped markup");
  },

  async "a material file that does not parse is no links, not a broken page"() {
    const gist = gistWith([star("a")]);
    gist.files[MATERIAL] = { content: "{ not json" };
    const { app } = boot({ hub: fakeGitHub({ gists: [gist] }), storage: whitelisted() });
    await app.startFavorites();
    app.showDetail("a");
    assert.match(String(dom("detail").innerHTML), /No sales material found yet/);
  },

  async "a start token is kept once GitHub shows it the workflow"() {
    const { app, storage } = boot({ hub: fakeGitHub({ gists: [gistWith([])] }),
                                    storage: whitelisted() });
    await app.startFavorites();
    const refused = await app.setupStartToken("wrong");
    assert.strictEqual(refused.ok, false);
    assert.strictEqual(storage.getItem("fdb.favorites.start-token"), null, "kept a bad token");
    assert.strictEqual((await app.setupStartToken(" start ")).ok, true);
    assert.strictEqual(storage.getItem("fdb.favorites.start-token"), "start");
    // An empty box forgets it.
    assert.strictEqual((await app.setupStartToken("")).ok, true);
    assert.strictEqual(storage.getItem("fdb.favorites.start-token"), null);
  },

  async "turning favorites off forgets the start token too"() {
    const { app, storage } = boot({ hub: fakeGitHub({ gists: [gistWith([])] }), storage: canStart() });
    await app.startFavorites();
    app.turnOffFavorites();
    assert.strictEqual(storage.getItem("fdb.favorites.start-token"), null);
  },

  async "the list escapes what came from outside"() {
    // Gist content is only as trustworthy as what Boligsiden sent in the first place.
    const hub = fakeGitHub({ gists: [gistWith([])] });
    const homes = [{ ...HOMES[0], address: '<img src=x onerror="alert(1)">' }];
    const { app } = boot({ hub, storage: whitelisted(), homes });
    await app.startFavorites();
    await app.toggleFavorite("a");
    app.openFavorites();
    assert.ok(!String(dom("favorites").innerHTML).includes("<img src=x"), "unescaped markup");
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try { await fn(); console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message}`); }
}
process.exit(failed ? 1 : 0);
