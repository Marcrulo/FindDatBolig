# Direct document links for Nybolig and Estate

**Goal:** a starred Nybolig or Estate home links to each of its documents, instead of one *Salgsmateriale* link to the agent's list.

**Status, 2026-12-25:** built on branch `nybolig-documents`; all 315 tests pass. Not yet run against the real sites, and not merged. The live site still shows the single link.

## How it works

The PDFs are public, but only a logged-in user is shown the list of them. With `FDB_NYBOLIG_COOKIE` / `FDB_ESTATE_COOKIE` set, `fdb favorites-material` reads that list and saves the documents. Favorites that only had the list link are updated on the next run. Without cookies, or when they have run out, a new home gets the list link as before; documents already found stay.

Each home takes one listing page and one list request, with no retries. A 429 stops that agent for the rest of the run.

## Remaining steps

- [ ] **1. Make a classic GitHub token** with only the **gist** scope, at https://github.com/settings/tokens/new. It starts with `ghp_`; a `github_pat_` token cannot use Gists.
- [ ] **2. Save the Nybolig cookies.** Log in at nybolig.dk with *Husk mig* ticked, then copy the cookie rows for `https://www.nybolig.dk` from DevTools → Application → Cookies into `~/.config/fdb/nybolig.cookies`. Never commit them.
- [ ] **3. Run it on this branch**, with the home (Tokkekøbvej 1, 3450 Allerød) starred on the site:

  ```
  git switch nybolig-documents
  read -rs FAVORITES_TOKEN && export FAVORITES_TOKEN
  FDB_NYBOLIG_COOKIE=~/.config/fdb/nybolig.cookies uv run --extra material fdb favorites-material
  ```

  This writes to the favorites Gist, which the live site reads, so the links show there without a deploy.
- [ ] **4. Check the result:** the site shows the home's three documents, each with the right name, and they open in a private window (so without a login).
- [ ] **5. Decide where the cookies live.** On your own machine: the login stays there, but the command is run by hand after starring a home. As repository secrets: automatic, but GitHub holds a live login, and it is untested whether the agents accept it from GitHub's servers.
- [ ] **6. Merge to `master`.** This deploys the site.
- [ ] **7. Optional: Estate**, the same way with its own login and `FDB_ESTATE_COOKIE`.

If a run says the session has run out, copy the cookies again. If it says rate-limiting, wait: each try restarts the timer.
