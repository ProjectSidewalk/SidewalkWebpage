# Browser smoke tests (Playwright)

A thin headless-browser suite (issue #4504) that loads each core page and **fails on any uncaught page
error or non-allowlisted `console.error`**. It exists to catch the class of regression that compile, the
asset build (`npm run build`), and all four linters are blind to: runtime-only JS errors — a stale bundle, a missing global,
an unbound-method `this` bug, a route-ordering 400 breaking a fetch. It asserts *pages initialize cleanly*
plus four pieces of layout geometry — `phone-viewport.spec.js` re-loads the responsive pages at a 390×844
phone viewport and fails on horizontal overflow (#4883), `stat-bands.spec.js` sweeps the `/about` and
community stat bands across widths and fails when one stat runs into the next (#5151), `label-page.spec.js` checks
that `/label/:id` stacks its map and legend under the card on a phone (#6095), and `chrome-ui-scale.spec.js` fails
when the navbar or test-server banner grows with a tool's `--ui-scale` (#6093) — and one accessibility gate:
`a11y.spec.js` runs axe-core over each audited page and fails on any untracked WCAG 2.1 AA or structure violation
(#5060, #6167). It also holds interaction specs, which every new or changed interaction on a pano page needs (see
"Pano pages" below). One spec checks content rather than errors: `api-docs-streets-grade.spec.js` requires the
Streets API docs' field table to list exactly the properties `/v3/api/streets` serves (#5431).

## Running locally

The suite does **not** boot the app — it runs against whatever `BASE_URL` points at (default
`http://localhost:9000`). So bring an app up first (`npm start` inside `make dev`, or `make qa-worktree
wt=<name>` for a branch under QA); that occupies a terminal, so run the suite from a second one. It stops if another
checkout holds `:9000` (`force=1` overrides).

```bash
make test-e2e                                  # the whole suite
make test-e2e args="-g labelMap --no-deps"     # one page (see the --no-deps note below)
make test-e2e wt=<worktree-name>               # a worktree's specs instead of the main checkout's
```

**There is no setup step.** The runner is a container built from [`docker/e2e/Dockerfile`](../../docker/e2e/Dockerfile)
on the official Playwright image, which already carries Chromium and its OS libraries — so the same command and
the same browser build work on Linux, WSL2, and macOS (the image is multi-arch, so Apple Silicon runs Chromium
natively), with no host Node and no `playwright install`. The image builds on first use and rebuilds itself when
`package.json`'s `@playwright/test` or `@axe-core/playwright` pin changes, because `make` derives both the image
tag and the tools installed in it from those pins.

Three details worth knowing when something looks odd:

- The runner joins the **web container's network namespace**, so `localhost:9000` inside it is the dev app.
  `BASE_URL` exists mainly for CI; locally there is little to point it at, because
  `conf/application.local.conf` sets `play.filters.hosts.allowed = ["localhost:9000"]` and Play's host filter
  400s anything else — including `web:9000` and any other port — and because `localhost` now resolves inside
  the web container rather than on your host.
- It inherits the web container's **mounts** (not its image filesystem), so the repo is at `/home` and worktree
  paths resolve unchanged. The one exception is `/home/node_modules` (and a worktree's own `node_modules`, where
  `make qa-worktree` has installed one), deliberately masked with an empty tmpfs so `require('@playwright/test')`
  resolves to the runner in the image instead of the repo's own copy — two copies in one process makes Playwright
  abort with *"did not expect `test()` to be called here"*.
- Reports, traces, and screenshots land in gitignored `test-results/`, written as **your** uid (the runner passes
  `--user`), so you can read and delete them from the host like any other file.

Works against a populated dev DB or CI's small seeded one — specs tolerate both. Google Maps is never contacted:
every context gets the local stub (`fixtures/google-maps-stub.js`, phase 2 below), so `/explore` and `/validate`
run without a key and the dev app's real key is never billed by a test run.

Note that a `-g`-scoped run still executes the `setup` project first (Playwright runs project dependencies
regardless of filters), so every run registers a throwaway `ci-smoke-<timestamp>` user in the dev DB. Add
`--no-deps` to skip it when your filter doesn't include `/dashboard` or `chrome-ui-scale.spec.js`, both of which reuse
that user's saved session: `make test-e2e args="-g labelMap --no-deps"`.

### Watching it run, and debugging a failure

`--headed`, `--ui`, and `show-trace` need a display the container doesn't have, so they run host-side:

```bash
make test-e2e-host args="-g labelMap --headed"
```

That path needs a host toolchain the containerized one doesn't: **Node 26**, `npm ci` at the repo root (the
container's `node_modules` is a Docker volume, so the host copy is a separate install of the same pinned versions),
and `npx playwright install chromium`, plus `sudo npx playwright install-deps` on Linux/WSL. Use it for
interactive debugging; `make test-e2e` is the normal run.

## How a spec works

1. `page.goto(path)` — a public page needs no sign-in: it renders sessionless (#4643), which is itself part of
   what the suite covers, since an init-time fetch that assumes a session `console.error`s and fails the spec. A
   page behind a `SecuredAction` (Explore, Validate) sends a visitor with no account to the Continue page, which
   waits for a person (#6145), so a spec that opens one starts with `test.use({account: 'anonymous'})`;
   `continue-page.spec.js` covers the Continue page itself. Any real input in a context (a `loadAndSettle` mouse
   nudge included) leaves a cookie that tells later pages a person is there, so a spec about a first visit that
   loaded a page beforehand calls `forgetPersonActed(context)`. Registered-user pages (`dashboard.spec.js`,
   `chrome-ui-scale.spec.js`) reuse the storageState saved by `auth.setup.js` (two-step CSRF `POST /signUp`).
   Admin pages call `signInAsAdmin(context)` first. It signs in as an admin that `fixtures/ensure-admin.sh`
   makes (sign up through the app, then set the role in the database) with a random name and password, kept in
   the git-ignored `.admin-account.json`: a dev database's logins are a copy of production's, so a known admin
   password would expose real users. `make test-e2e` and CI run the script before the suite; before a bare
   `npx playwright test`, run it once yourself.
2. Wait for `window.appManager.isReady` (every page's shared init manager), plus the page's own signal
   where one exists (the `#page-loading` overlay hiding).
   **The wait is not the assertion**: AppManager catches init/ready-callback exceptions, `console.error`s
   them, and flips `isReady` anyway — a broken page still "becomes ready".
3. Assert the collected `pageerror` + `console.error` list (the `consoleErrors` fixture) is empty.

Steps 1–2 (plus a stayed-put URL assert and a 1s settle window for late async work) live in the shared
`loadAndSettle()` helper in `fixtures.js`, driven by per-entry flags in each spec's page table — the load
protocol is defined once so the table-driven specs can't drift apart.

### Mapbox stub

Pages that build a Mapbox map at init (`/routeBuilder`, `/dashboard`'s cross-city map, the API docs previews, the
admin maps, Explore's mission-complete map) get `stubMapbox()`: all `api.mapbox.com` traffic is intercepted and the
style request answered with a minimal valid empty style. Without it, CI's dummy `MAPBOX_API_KEY` 401s the style
request and the map's `load` event never fires. The stub runs even against a real local key so behavior is
identical in both environments. `/labelMap` and `/accessScore` get it too, for Mapbox's search box.

The full-page maps built by `createPSMap` (`/`, `/about`, `/cities`, `/labelMap`, `/accessScore`, `/label/<id>`,
the dashboard's contribution map) are MapLibre maps on the city's own tile archives (#6164) and need no stub. CI's
app has no archive, so they draw over a plain background there; a local app draws its real tiles. One spec,
`basemap-tiles.spec.js`, hands `/labelMap` a two-tile archive from `fixtures/basemap/`, so a map drawn from real
tiles is checked in CI too.

### Makeability Lab API stub

`/about` hydrates its team/publications/grants sections from the live ML API, so it gets
`stubMakeabilityLab()`: every `makeabilitylab.cs.washington.edu` request is answered with an empty listing,
keeping each section on its server-rendered fallback. That makes the measured DOM deterministic and keeps an
ML-site outage from failing the run.

### Map base-layer stub

The two `/labelMap` behavior specs (`labelmap-feed-failure.spec.js`, `labelmap-viewport-fetch.spec.js`) add
`stubMapBaseLayers()`, which answers `/regions`, `/regions/completionRates`, and `/contribution/streets/all` with empty
collections. `createPSMap` loads all three before the label feed, and on a seeded schema they run to megabytes (~7.4 MB
in Seattle) that must reach the map before the page promise resolves — long enough to blow the 5s default `expect`
timeout with four workers competing at the start of a run, and hidden in CI, whose seed is a few streets (#5081).
Neither spec reads that data: both assert request and error behavior, so serving none of it makes them behave
identically against a seeded schema and an empty one, in content and in how long they take. The smoke and a11y specs
deliberately do **not** stub it — they are there to load the real page.

### Accessibility gate

`a11y.spec.js` runs axe-core (`@axe-core/playwright`) over every page in `pages.js`, tagged `wcag2a` +
`wcag2aa` + `wcag21aa`, and fails on any violation `a11y-allowlist.js` does not already track — each allowlist
entry citing the issue that will fix it. It is its own Playwright project, so run it alone with
`make test-e2e args="--project=a11y"`. Coverage is **opt-out**: because the page table is shared, a page added for
the smoke tests is gated for accessibility too unless someone writes it into `EXEMPT_PAGES` with a reason. What a
page renders depends on its data: CI's seed (see "The CI test city" below) puts a few gallery cards, leaderboard
rows and api-docs preview features on the page, while a full dev DB puts thousands — so volume-driven violations
are still only visible locally. Policy, the allowlist rules, and the manual checklist
that covers what axe can't see: [`docs/accessibility.md`](../../docs/accessibility.md).

`a11y-api-docs-states.spec.js` belongs to the same project and covers what a page walk structurally can't: the
api-docs previews' *message* renders. It intercepts a preview's endpoint, serves a truncated body or an empty
result, and scans the "failed to load" or "no data" markup the preview shows in place of its chart — one state per
distinct DOM shape, since twelve previews share the same `.message-error` markup. Its allowlist keys carry a
` [state]` suffix, and every case also asserts the injected message carries `role="alert"` (a failure) or
`role="status"` (an ordinary empty result), which is a rule axe does not have.

Both files match the `A11Y_SPECS` pattern in `playwright.config.js`, which is what puts a spec in the gate and
keeps it out of the smoke half — one definition, used for the a11y project's `testMatch` and the smoke project's
`testIgnore`.

### Console-error allowlist

`CONSOLE_ERROR_ALLOWLIST` in `fixtures.js`. Policy: entries are added only for **observed, understood**
noise, each with a comment explaining the cause — never to get a red run green. `pageerror` (an uncaught
exception) is never allowlisted.

## Pano pages

Explore, Validate, and the `label-detail` card bill Google when opened by hand, so their interactions are tested
here. What a spec there can't reach still gets a checklist:

- **Call `serveAnyPano(context)`** in a Validate or label-card spec. Without it, a dev database's live panos don't
  load, the page lands on the no-mission modal, and the spec skips, which looks like a pass.
- **Street View itself never renders** (the stub stands in), so Street View-only behavior isn't covered.
- **A label card opened from a link waits for a person** (`/label/:id`, `?labelId=`, #6161): it builds no pano
  until the first input, so call `actAsPerson(page)` once the page is up. Clicking through to a label counts.
- **Explore lands a new user in the tutorial.** A spec reaches a mission by clicking the intro's skip link, and
  free exploration by a `?lat=&lng=` drop-in. `scriptStreetImagery(context, …)` gives a street imagery of the spec's
  own shape, links and gaps included (`explore-dead-end-walk.spec.js`). To set up a neighborhood, rewrite the
  `/tasks` street list and finish streets through `window.svl` rather than walking them
  (`explore-neighborhood-complete.spec.js`).

## Where it runs in CI

The `e2e-smoke` job in `.github/workflows/ci.yml`, on every PR. It builds the bundles, stages the app
(prod-mode binary against the CI Postgres+PostGIS), seeds the test city from `fixtures/ci-seed.sql`, and runs
this suite in two steps: the **accessibility gate** (`--project=a11y`), then the smoke half
(`--project=chromium`). **Both are blocking** — the smoke half stopped being advisory in #5115, once the seed
gave the pages content to render. Each project writes to its own `test-results/` subdirectory, so the second run
does not clear the first's traces before they are uploaded. On failure of either half it uploads the Playwright
report, traces, and `app.log`. **It never runs
during local development** — your edit / `npm run watch` / reload loop is untouched.

### The CI test city

`fixtures/ci-seed.sql`, applied by this job and by `backend-tests`, and the one definition of what CI's database
holds: one real Teaneck neighbourhood — its four streets, 33 labels, and the panoramas they sit on — pulled from prod
with `fixtures/ci_seed_slice.sql` and rebuilt by `fixtures/gen_ci_seed.py`, plus what the neighborhood report reads
(#5936): the label clusters the app's own clusterer makes of those labels, one place and one story. Real, because a
fixture that invents its own coordinates and panorama ids can only show that the code runs, not that it runs on the
shape of data it will meet. Small on purpose: enough that every page renders real content and every backend spec has
something to read, not a second city dump to maintain. It goes onto a city cloned, dumped and restored the way a
launched city is (`fixtures/build-ci-city.sh`, #6036), so a spec sees only the rows a real city would have. Three
things about it shape this suite:

- **Every panorama it names is expired**, as the rows it was taken from are. That is what keeps the server side
  hermetic: an expired pano is never fetched from a provider, so building a validation mission needs neither live
  imagery nor the `GOOGLE_MAPS_SECRET` CI does not have (#4948). What stands in is on disk — `install-media.sh`,
  run right after the seed, installs the backup panoramas Pannellum renders and the crops Gallery reads.
  The *browser* still tries the primary viewer first, and what happens next is the Google Maps stub's call
  (phase 2, below): by default it answers `ZERO_RESULTS` for a pano it has never seen, the way Google does for an
  expired one, so Validate and the label popups render those backups through Pannellum — the path the seed was
  built for. `install-media.sh` reads `SIDEWALK_CITY_ID` for the directory to write into, the same way the app
  reads it, and fails if it isn't set: put the files under the wrong city and nothing errors, imagery just silently
  falls back to a provider.
- **Label imagery still can't come from Google**, so `stubGoogleMaps` (installed on every context by the
  `googleMapsLeaks` auto-fixture) also answers the static Street View API with a 1×1 pixel for every test: its
  URL is signed with a `GOOGLE_MAPS_SECRET` that is a dummy in CI, and Chromium logs a refused image as a console
  error.
- **The seed sets the city's own map parameters.** The committed template ships someone else's centre and
  bounding box, so every map opened hundreds of miles from the only labels there are, and the specs that open a
  label card near the city centre skipped for want of one. They run now.

## Phase roadmap

- **Phase 1:** load every core anonymous page + `/dashboard`; fail on uncaught errors. ✅
- **Phase 2:** `/explore` + `/validate` (`explore-validate.spec.js`) against a **stubbed Google Maps JS API**
  (`fixtures/google-maps-stub.js`, routed in for every context by `fixtures.js`; #5129). Google bills every
  `StreetViewPanorama` and `Map` instantiation — local tiles or not — and the label-detail popup instantiates a
  panorama on each `/labelMap`, `/gallery`, `/dashboard` and `/stories` load (#5128), so a suite run against the
  real API was ~20 billable events. The stub implements just the surface `frontend/js` uses (grep-verified; the
  file says how) and fires the events the app awaits. Its pano contract is Google's: a location search always
  finds a pano, a lookup by id succeeds only for an id the stub has seen or a registered provider vouches for
  (Explore's tutorial), and any other id is `ZERO_RESULTS` — which is what an expired pano answers in production,
  and what sends the seeded labels down the Pannellum + backup path. A spec can also lay out a street's panos,
  links and imagery-free ground itself (`scriptStreetImagery`). `serveAnyPano(context)`, called before
  navigating, makes every id resolve the way Google keeps serving a panorama our metadata check has retired;
  `explore-validate.spec.js` runs Validate both ways and expects Pannellum both times, because a label the payload
  flags `expired` never asks the provider (#5561). The `googleMapsLeaks`
  auto-fixture aborts and reports any request that still reaches a Google map host, and checks that whatever
  `google.maps` a page ended up with is the stub's, so a page that builds a real map or panorama cannot merge.
  `test/js/googleMapsStub.test.js` pins the stub's own contract. `/explore` asserts the audit tutorial loads: it's
  deterministic for every fresh anonymous user, its panos are custom (`registerPanoProvider`) with local tiles,
  and CI seeds the one region it requires (`fixtures/ci-seed.sql` — with zero regions `/explore` is a server
  error). Explore's minimap is a real MapLibre map; CI's app has no tile archive (the job that cuts one is off in CI),
  so it draws over a plain background. A reload counter
  turns Explore's viewer-failure reload loop into a fast, named failure.
  `/validate` accepts either legitimate terminal state error-free: a mission or the "no new mission" modal.
  CI must take the mission branch (`loadValidate` fails without one there; locally either is fine) — the seed carries
  the ≥ 10 validatable labels of one type a mission needs, and the server resolves their imagery from the committed
  backups rather than a provider (#5115) — and on it asserts
  that a panorama rendered *and which viewer rendered it*: Pannellum, on the default path and under `serveAnyPano`
  alike, since every seeded label is flagged expired. The primary viewer's own path is covered by `/explore`'s
  tutorial. `/mobile`
  runs the same two-terminal-state check under an iPhone descriptor (the server serves that page by UA and
  redirects a desktop one to `/`), in portrait and in landscape, each pinning the layout viewport to the
  device's own width — the #4891 contract. ✅
- **Phase 2b:** make CI exercise `/validate`'s real mission path. ✅ via #5115's seed — ten validatable labels
  on panos with committed backup imagery. The `GOOGLE_MAPS_SECRET` #4948 called for
  turned out not to be needed: the seeded panoramas are expired, so the server-side imagery check reads the
  backup files on disk instead of asking a provider. The mission's interactions (menu, keyboard shortcuts, undo)
  ✅ `validate-interactions.spec.js`, #4948: it calls `serveAnyPano`, so a dev database's live panos load in the
  stub and the spec runs locally too. Gallery's open card ✅ `pano-info.spec.js`. Still open: api-docs preview
  content asserts.
  `/v3/api-docs/labelTags` can't join the page tables until its missing tag example images (ids 43, 76–79)
  are added — each 404 is a console error.
- **Phase 3:** primary-control interactions per page (info button: ✅ `pano-info.spec.js` and
  `validate-interactions.spec.js`; tag menu; mission modal) and a few end-to-end flows (place a label + tag:
  ✅ `explore-tutorial-labeling.spec.js`, #4777; validate a label: ✅ `validate-interactions.spec.js`, #4948); admin
  pages (✅ `admin-pages.spec.js`, #4276, signed in through `signInAsAdmin`, #5946; Expert Validate in
  `validate-interactions.spec.js`). The two Owner-only pages, `/admin/across-cities` and `/admin/health`, are left
  out: the suite's admin is an Administrator, and the health page asks every live city's server how it is.

## File map

| File | Role |
|---|---|
| `../../playwright.config.js` | Config: `testDir`, retries, reporters, the `setup` → `chromium` projects |
| `../../docker/e2e/Dockerfile` | The runner image `make test-e2e` builds and runs (Chromium + the pinned runner) |
| `fixtures.js` | `consoleErrors` + `googleMapsLeaks` fixtures, Mapbox / minimap-basemap / Google Maps / ML-API stubs, `loadAndSettle`, `waitForAppReady`, `loadValidate` and its mission helpers, `signInAsAdmin`, `withoutMissingBackups`, `requireData`, `firstGalleryLabelId`, `serveLabelsAsLive`, `liveLabel`, `labelerWithTwoLabels`, `openStreetSegment`, `horizontalOverflowReport`, allowlist |
| `fixtures/build-ci-city.sh` | Rebuilds the CI city by clone, dump and restore, checks no needed rows were lost and that `db/scripts/login-schema-dependencies.sql` matches the donor (#6229), and drops the donor. Run by both CI jobs before the seed |
| `fixtures/ci-seed.sql` | The CI test city: region, streets, users, labels, missions, panos, clusters, a place, a story. Applied by both CI jobs |
| `fixtures/install-media.sh` | Copies `fixtures/media/` into the app's pano and crop directories |
| `fixtures/media/` | The seeded labels' real imagery, downscaled: backup panoramas and label crops |
| `fixtures/gen_ci_seed.py` | Regenerates `fixtures/ci-seed.sql` from a prod slice; holds the fixture's invariants. Run in the web container |
| `fixtures/ensure-admin.sh` | Makes the admin the admin specs sign in as, with random credentials it keeps in the git-ignored `.admin-account.json`. Run by `make test-e2e` and CI before the suite |
| `fixtures/ci_seed_slice.sql` | The read-only prod query the slice comes from (which rows, and why those) |
| `auth.setup.js` | Registers a throwaway user, saves storageState for registered-user specs |
| `pages.js` | **The** page table: every anonymous page the suite walks, and how each loads. Adding one here opts it into the smoke tests *and* the accessibility gate |
| `pages.spec.js` | Table-driven phase-1 anonymous pages |
| `gallery-sidebar.spec.js` | Gallery's filter column fits a short window and scrolls on its own; stacked on a phone, it doesn't (#5967). Tab reaches a filter's "Only" button (#5999) |
| `admin-only-controls.spec.js` | The marked admin block on Gallery, `/labelMap` and `/admin/label-map` (#6105): who gets it, "Placed by" and "Include low-quality users" reaching the card query, the map's counts and the URL, the "Admin" pill by keyboard, axe on the block, the platform checkbox under forced colors, and Gallery's #5967 fit with the block in. Saves the three blocks' screenshots to `test-results/admin-only-controls/` |
| `skip-link.spec.js` | The navbar's "Skip to content" link, on one page per kind of layout (#4236) |
| `tool-header.spec.js` | The tool logo and name atop the four tools' sidebars, and each page's one `<h1>` (#5958) |
| `phone-viewport.spec.js` | The same pages at a 390×844 phone viewport: no horizontal overflow (#4883) |
| `chrome-ui-scale.spec.js` | The navbar (menus closed and open, signed out and in, inline and hamburger) and the test-server banner keep their size when `--ui-scale` on `<html>` changes, as Explore and Validate set it (#6093) |
| `a11y.spec.js` | The accessibility gate: axe-core over every page in `pages.js`, WCAG 2.1 AA plus page structure (#5060, #6167) |
| `a11y-api-docs-states.spec.js` | The same gate over the api-docs previews' error and empty renders, forced by intercepting their feeds (#5122) |
| `a11y-allowlist.js` | Per-page allowlist of tracked violations, the rules every axe run checks (`AXE_OPTIONS`), and the partition/format helpers |
| `overflow-report.spec.js` | `horizontalOverflowReport`'s exemption rules, pinned against synthetic DOM |
| `stat-bands.spec.js` | The `/about` and `/leaderboard` stat bands across viewport widths, with worst-case values swapped in: no stat's value or caption collides with its neighbour (#5151, #5175) |
| `label-page.spec.js` | `/label/:id` at 390px and 320px: the map and legend stack under the card at full width, the map stays landscape, the legend is one column with its names in their boxes, the card's title wraps to two lines at most, a Dutch call to action stays in its panel, no overflow or console errors; on a desktop, two columns down to 769px (German legend names kept in their boxes there) and stacked at 768px (#6095) |
| `label-pano-after-input.spec.js` | A label opened from a link (`/label/:id`, `?labelId=` on LabelMap and Gallery) shows its crop, or a "Show imagery" button without one, and builds no pano until the first mouse move or key press; a scroll doesn't count, LabelMap's map doesn't wait, and Esc closing the card first builds none (#6161) |
| `dashboard.spec.js` | Registered-user pages |
| `language-menu.spec.js` | The navbar's language menu holds buttons, not links, and picking a language by mouse or keyboard reloads the same page in it; with unsaved settings it asks first (#6163) |
| `admin-pages.spec.js` | Every admin page but the two Owner-only ones, signed in as the admin: no uncaught errors (#4276) |
| `pano-info.spec.js` | The Details (info) button's popover on Explore and on Gallery's open card (#4504, #4464) |
| `explore-validate.spec.js` | Phase-2 Explore/Validate/mobile-Validate specs, against the Google Maps stub |
| `explore-tutorial-labeling.spec.js` | Labels a curb ramp in Explore's tutorial and reads it back (#4777) |
| `account-change.spec.js` | An Explore or Validate page left open while the browser changes accounts: its save names the earlier account's mission and is refused, and the page reloads and saves under the new account |
| `explore-minimap.spec.js` | Explore's minimap draws its streets (MapLibre), fits them on request, and returns to street level on a step |
| `explore-dead-end-walk.spec.js` | The spacebar on a mission street whose link hops across its middle (#6096): over a gap in the imagery it walks to the end, gives the street up and moves on; over another drive's panos it skips the link and walks them |
| `validate-interactions.spec.js` | Votes and undoes on a Validate mission by mouse and keyboard, and reads the votes back (#4948). Also Expert Validate as the admin (#5946), in the same file so its votes can't land between another test's count and its check |
| `label-card-paging.spec.js` | Pages Gallery's open card to the first label; Prev switches off but keeps focus (#5135); axe over the open card and the faded grid (#5917) |
| `label-card-image-adjustments.spec.js` | The label card's image adjustments on Gallery, the admin's view of a user's dashboard and `/label/:id`: only the imagery is filtered, the panel opens just below the Image pill, sliders and Escape don't reach the card, settings survive a reload, the Image pill finds room beside the counter at each width, and no pano is built early or twice (#6248) |
| `validate-marker-click.spec.js` | Hovers, clicks, drags and keys Validate's label marker to open, pin and close its card (#4843) |
| `fixtures/google-maps-stub.js` | The fake `google.maps` every context gets in place of Google's API (#5129); `../js/googleMapsStub.test.js` pins its contract |
| `labelmap-viewport-fetch.spec.js` | `/labelMap`'s viewport-scoped label feed: fetches by bbox, refetches only when the view leaves the fetched area (#5002) |
| `label-card-drag.spec.js` | A drag on the label card's imagery ends when let go off the imagery (#5295) |
| `basemap-tiles.spec.js` | A full-page map draws streets, water and names from a real tile archive, with every font and icon file served and no errors for tiles the archive lacks (#6164) |
| `fixtures/basemap/` | That spec's two-tile archive of Seattle's waterfront, and how it was cut |
| `map-attribution.spec.js` | Map credit links open in a new tab, on a MapLibre map and a Mapbox one (#5856) |
| `labelmap-feed-failure.spec.js` | What `/labelMap` shows when its label feed fails (intercepted, so DB-independent) |
| `access-score.spec.js` | The AccessScore tool's behavior against a stubbed three-street fixture (#5217), the neighborhood panel's included (#6152) |
| `fixtures/accessScoreStubs.js` | That fixture city's feeds, shared with the AccessScore states spec |
| `a11y-access-score-states.spec.js` | The accessibility gate over the AccessScore tool's neighborhood states: scored and unscored panels, a focused row's card, the street panel after a hand-off (#6152) |
| `report.spec.js` | A neighborhood report's behavior (#5876, #5889, #5900): maps, per-map "Places" switch, worst-problems key, weight sliders, card-marker linkage, stories. Region discovered from `/v3/api/regions`; data-dependent checks skip with a reason on a dev database that lacks the data, and fail on CI, whose seed carries it (#5936) |
