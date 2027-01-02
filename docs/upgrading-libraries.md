# Upgrading libraries

How to upgrade what Project Sidewalk depends on, and what to watch when you do. **The version numbers live in the
manifests the bots bump**: [`build.sbt`](../build.sbt) and `project/` for Scala, [`package.json`](../package.json) for
JavaScript, the `requirements*.txt` files for Python. Scala Steward and Dependabot open the monthly bumps, and patch and
minor ones merge on their own once CI is green (#4395), so a version written down here would be stale within the month.
Other docs mention only stable *major* versions (Scala 3.9, Play 3.0, Java 21).

What this page carries instead is the part a bot can't know: a library gets an entry below only when a bump needs a
human to know something (a hold and why, a private API we reach into, a file to edit alongside, a check to run after).
Those notes are institutional knowledge: update them rather than dropping them, and add one when you learn something
the hard way. The platform section is the exception: runtimes, images and the database server are upgraded by hand, so
their versions are tabled there.

## Platform (runtimes, base images, database server)

What the app runs *on*, as opposed to what it links against. **Prod isn't containerized** — it's bare-metal Rocky
Linux 9.8 on makelab1 ([#4398](https://github.com/ProjectSidewalk/SidewalkWebpage/issues/4398)) — so dev and prod are
listed separately and are *expected* to differ; the goal is skew that's written down, not a parity we can't reach.
**The "latest" and EOL columns were checked on 2026-09-09** — re-check and re-date them rather than trusting them.

### Runtimes and base images

| | Ours | Latest | Upstream EOL | Set in |
|---|---|---|---|---|
| Java (JDK) | Temurin **21** | 25 LTS | Sep 2029 | web base image, `build.sbt`, `ci.yml`; prod's `java_sdk_21` in sidewalk-tools |
| Node (+ npm) | **26.x** (npm ≥ 11) | 26.x (checked 2026-10-30) | Apr 2029 | `Dockerfile`, `package.json` `engines`, `ci.yml` |
| Python | **3.12** (noble's `python3`; prod's `python3.12`) | 3.14.7 | Oct 2028 | web base image ([details](#interpreter)), `ci.yml` |
| web image | **`eclipse-temurin:21-jdk-noble`** | noble | Apr 2029 (Ubuntu 24.04) | `Dockerfile` |
| db image | **`postgres:18-trixie`** + PGDG `postgresql-18-postgis-3` (the `postgis/postgis` images are amd64-only, #5789) | 18 / PostGIS 3.7 | ~Aug 2028 (Debian 13) | `db/Dockerfile` |
| ShellCheck image | **`koalaman/shellcheck:v0.12.0`** | 0.12.0 | — | `docker/shellcheck/Dockerfile` (never built; the pin `make shellcheck` and CI run, kept where Dependabot looks) |

- **The base image's Ubuntu release picks the Python.** Noble's `python3` is 3.12, chosen to match the `python3.12`
  prod's app shells out to ([#4396](https://github.com/ProjectSidewalk/SidewalkWebpage/issues/4396)); a later Ubuntu
  would move it, so the two change together. Noble's glibc (2.39) also lets sbt's native client run in the container
  (#5268).
- **The db image updates by rebuilding** (`docker compose build --pull --no-cache db`). Postgres and PostGIS come from
  PGDG, prod's source too (#5970). PostGIS is pinned to prod's minor (`POSTGIS_MINOR` in `db/Dockerfile`).
- **Java 21** everywhere, prod included (`sidewalk-tools/conf/server.conf` pins `java_sdk_21`, Rocky's
  `java-21-openjdk-devel`). A Java move changes there, in the base image, `build.sbt` and `ci.yml` together, and
  prod has to have the JDK first ([#4396](https://github.com/ProjectSidewalk/SidewalkWebpage/issues/4396)).
  Dependabot deliberately ignores major `eclipse-temurin` bumps. **Node 26** became LTS on 2026-10-28 and is supported
  until Apr 2029; 27 takes over as LTS on 2027-10-20.

### Database server

Prod is the target dev tracks. Read on 2026-11-12 (dev: a fresh build); re-check with
`SELECT version();` and `SELECT PostGIS_Full_Version();` (in dev, `docker exec projectsidewalk-db psql -U
readonly_user -d sidewalk`).

| | dev (`projectsidewalk-db`) | test (makelab1) | prod (makelab1) | Latest |
|---|---|---|---|---|
| OS | Debian 13 trixie | Rocky Linux 9.8 (EOL May 2032) | Rocky Linux 9.8 | — |
| Postgres | **18.7** | **18.6** | **18.6** | 18.7 |
| PostGIS | **3.6.4** | **3.6.4** | **3.6.4** | 3.7.0 |
| GEOS | **3.15.0** | **3.15.0** | **3.15.0** | 3.15.0 |
| PROJ | **9.9.0** | **9.8.1** | **9.8.1** | 9.9.0 |
| GDAL | **3.10.3** (`libgdal36`) | not collected | not collected | 3.13.3 |

- **Dev matches prod's Postgres major and PostGIS minor.** JIT is off in `docker-compose.yml`, matching prod
  ([#4376](https://github.com/ProjectSidewalk/SidewalkWebpage/issues/4376)).
- **Name time zones as Area/City** (`America/Los_Angeles`, not `US/Pacific`). Debian 13 dropped the old names, so
  dev's Postgres rejects them; Rocky's still accepts them.
- **Prod server settings dev lacks** (set by CSE IT in its `postgresql.conf` after
  [#4545](https://github.com/ProjectSidewalk/SidewalkWebpage/issues/4545)):
  `idle_in_transaction_session_timeout = 2min` and `log_lock_waits = on`.
- **Dumps only load into the same or a newer Postgres** (otherwise: `unsupported version (1.16) in file header`), and
  an older `pg_dump` refuses a newer server. So dev must be at least as new as the server its dumps come from.
- **makelab1's `psql` on the PATH is 13.23.** It can query both servers, but its `pg_dump` refuses them: use
  `/usr/pgsql-<version>/bin/pg_dump` (sidewalk-server-tools#8 makes the scripts do this).
- **When CSE IT updates a server's PostGIS library**, its SQL functions lag behind (`PostGIS_Full_Version()` ends in
  `need upgrade`). Run `ALTER EXTENSION postgis UPDATE` in each database, then hand any new functions to `sidewalk`.
  On a new prod minor, bump `POSTGIS_MINOR`.
  Avoid `postgis_extensions_upgrade()` until `tools/one-off/3955-drop-raster-leftovers.sql` has cleared that
  database's old raster functions. **GDAL** isn't reported there (no raster support); dev's comes from its package.

## Scala / sbt / Play

Versions are in [`build.sbt`](../build.sbt), [`project/build.properties`](../project/build.properties) and
[`project/plugins.sbt`](../project/plugins.sbt); look one up at [mvnrepository.com](https://mvnrepository.com/). After
changing any of them, rerun `npm start` so the new versions download and the build re-resolves (a running sbt, which
`make compile` reuses, ignores the change until it reloads). Scala Steward opens the bumps
([`.scala-steward.conf`](../.scala-steward.conf)); a hold goes in its `updates.pin` list, where Scala and Play already
are, since a 3.10 or 3.1 would otherwise merge as a "minor".

- **Scala** — the 3.9 LTS line; the next LTS is a deliberate bump (#5605). Edit `scalaVersion` in `build.sbt` and
  `runner.dialect` in `.scalafmt.conf` (once scalafmt knows the new minor; #5609). Our libraries are published for 3.3,
  which a newer compiler reads fine. A bump mostly surfaces new warnings, and the compiler can fix many itself, but only
  with `-Werror` off (a failed compile writes no fixes):
  `set scalacOptions := scalacOptions.value.filterNot(_ == "-Werror") ++ Seq("-rewrite", "-source", "3.7-migration")`
  then `compile; Test/compile`, once per minor that changed the language (3.3 → 3.9 needed `3.7-migration`, for
  `using`). Once the compiler has [scala/scala3#27127](https://github.com/scala/scala3/pull/27127) (3.10.1 does, 3.9.0
  doesn't), `backend-tests` can save its cache from PR runs again (#6047).
- **sbt** — set in `project/build.properties`. The `Dockerfile` pins the apt `sbt` launcher to the same version, so
  also `docker compose build web` after a bump (Compose won't rebuild on its own). sbt **2.x** is gated on Play: its
  `sbt-plugin` has no sbt 2 build outside the 3.1.0 milestones, and sbt 2 build definitions are Scala 3, so it's a
  tracked migration rather than a bump.
- **Play** — the `sbt-plugin` version in `project/plugins.sbt`. The Play libraries in `build.sbt` that share its version
  (`play-guice`, `play-cache`, `play-ws`, `play-caffeine-cache`) read it through `PlayVersion.current`, so they follow
  on their own. play-mailer, play-json, play-slick and play-silhouette are versioned separately and each publishes a
  table of which of its versions goes with which Play:
  [play-mailer](https://github.com/playframework/play-mailer?tab=readme-ov-file#versioning),
  [play-slick](https://github.com/playframework/play-slick?tab=readme-ov-file#all-releases),
  [play-silhouette](https://github.com/playframework/play-silhouette?tab=readme-ov-file#version-compatibility-matrix).
  Play WS takes its TLS settings from `ssl-config-core`, whose 0.6 defaults stop at TLS 1.2, so `application.conf` sets
  `play.ws.ssl.protocol` and `play.ws.ssl.enabledProtocols` itself (#6033). Drop both lines once a Play bump brings
  `ssl-config-core` 0.7 or later, which has the same values as its defaults.
- **scala-guice** — **stay on 6.** 7.0.0 is 6.0.0 with `javax` swapped for `jakarta`
  ([Guice 7 transition](https://github.com/google/guice/wiki/Guice700#jee-jakarta-transition)), which Play hasn't done,
  so 7 breaks core Play functionality until Play migrates (watch the
  [Play changelog](https://www.playframework.com/changelog)).
- **GeoTools (`gt-shapefile`, `gt-epsg-hsql`, `gt-geopkg`)** — Shapefile/GeoPackage generation, served by the OSGeo
  resolver in `build.sbt`, not Maven Central. Needs Java ≥ 17. We use a tiny corner of the API, so bumps are usually
  mechanical; check both exports afterward (#4393). The GeoPackage writer relies on gt-geopkg handing back a
  `JDBCDataStore` and on it leaving the `gpkg_contents` bounds to us (#5275), so after a bump confirm
  `ogrinfo -so <file>.gpkg <layer>` shows a real Extent, not (0, 0) - (0, 0).
  [Upgrade notes](https://docs.geotools.org/latest/userguide/welcome/upgrade.html)
- **scalafmt** — pinned in [`.scalafmt.conf`](../.scalafmt.conf), which the **sbt-scalafmt** plugin
  (`project/plugins.sbt`) fetches; `scalafmtCheckAll` and `scalafmtSbtCheck` are blocking CI gates, so a bump that
  changes formatting comes with the reformat.
- **sbt-digest** — the sbt-web plugins moved from `com.typesafe.sbt` to `com.github.sbt`, and only the latter supports
  Play 3.

## JavaScript

Versions are in [`package.json`](../package.json), each an exact pin (`"mapbox-gl": "3.24.1"`, no `^`); look one up at
[npmjs.com](https://www.npmjs.com/). Every library is `import`ed by the module that uses it, stylesheet included
(`import 'mapbox-gl/dist/mapbox-gl.css'`), and `npm ci` installs them from `package-lock.json` in the Dockerfile, CI
and the deploy. Vite then bundles each page with the libraries it reaches and, for a tree-shakeable one like turf,
only the functions it calls (#5734; [`architecture.md`](architecture.md) → "Modules and the build"). The four imagery
viewers `import()` their SDK on demand, through the small modules in `frontend/js/common/pano-viewer/sdk/`, so a
Mapillary city's visitors never download Infra3d's 9 MB and vice versa. **Nothing under `node_modules/` is ever
edited.**

**To upgrade by hand:** `docker exec projectsidewalk-web bash -c 'cd /home && npm install --save-exact <pkg>@<ver>'`,
then `bash tools/dev/npm-sync.sh --write-stamp` so the next `make dev` doesn't redo `npm ci`. Dependabot
([`.github/dependabot.yml`](../.github/dependabot.yml)) opens the monthly bumps; majors wait for a person, and so does
anything in its `npm-imagery` groups (the viewer SDKs, MapLibre, pmtiles, `@protomaps/basemaps`, proj4), since CI drives
no pano viewer and draws one map from two tiles (`basemap-tiles.spec.js`): try those in a city that uses each one. **A
version hold needs an `ignore` entry there**, or Dependabot bumps straight past it; mapbox-gl has one.

- **basemap-glyphs** and **basemap-sprites** (`public/vendor/`, from protomaps/basemaps-assets at `028c18f`) — the
  third-party assets served as files, each with its license: the Noto Sans Regular, Medium, Italic and Devanagari
  glyphs for the maps' labels (#5716, #6164, #6180), and the light and dark icon sheets (road shields, town dots) for the full-page
  maps. MapLibre requests them by URL pattern, so they're served from `/basemap/glyphs/` and `/basemap/sprites/`, not
  `assets.path`. To upgrade, copy the font folders and the `sprites/v4/{light,dark}*` files from a newer commit of the
  [repo](https://github.com/protomaps/basemaps-assets) and update the commit here.
- **@protomaps/basemaps** — the full-page maps' layer list (#6164), which `ps-map/BasemapStyle.js` colors. It is
  written for one version of the tiles' schema, so its major version moves together with
  `BasemapService.SchemaMajorVersion` and the minimap's `MinimapBasemapStyle.js`. A bump can also ask for a font or
  an icon we don't serve: `test/js/basemapStyle.test.js` fails on a new font, and a missing icon only logs a warning,
  so open LabelMap and Access Score's dark map after one. We serve Regular and Medium (#6180; Medium is 3.4 MB in
  the repo, and a browser fetches only the 256-character ranges a label uses), no Bold: the basemap's own layers ask
  for Regular, and a page's own text layers pick `BasemapStyle.TEXT_FONT` or `TEXT_FONT_MEDIUM`.
- **chart.js** — the API docs' preview charts. Chart.js is modular, and `frontend/js/api-docs/apiDocsChart.js`
  registers only the chart types, scales and plugins the previews use, so a new kind of chart means adding its pieces
  there, or it fails at draw time.
- **htmlhint** — its latest release still asks for glob 13, which has a security advisory and no fixed 13.x, so the
  `overrides` entry in `package.json` gives it glob 14 (#6058). **Keep the override on 14:** glob 15 removes
  `globStream`, which htmlhint's command line calls. Drop the entry once htmlhint asks for a fixed glob itself. Two
  glob advisories about skipped `ignore` patterns (GHSA-ph72-6qx5-m2gq, GHSA-w4g8-mp59-hhc3) are fixed only in 15,
  so their alerts stay open until then. The only pattern in play is htmlhint's own `**/node_modules/**`, and the
  worst a bypass does is lint a file it meant to skip.
- **i18next** and **i18next-http-backend** — `test/js/i18nextLocales.test.js` runs both over our real locale files in
  every language, so `make test-js args=i18nextLocales` is the check after a bump of either. Two i18next defaults we
  lean on: an empty string counts as missing and falls back to `en` (`returnEmptyString`), and a plural form a
  language's file leaves out reads that language's own `_other`.
- **@inovitas/infra3dapi** (with **proj4**, loaded through `sdk/infra3d.js`) — `Infra3dViewer.js` reaches past the
  documented API into `_sdk_viewer` (`moveToKey`, `movePosition`, `setFilter`, `resize`, the component toggles, the
  `nodechanged` event, the navigator's `imagesByKNN$`, `graphService._graph$`, the scene engine's `requestTexture`)
  and each node's `spatialEdges$` stream, none of which the
  [changelog](https://developers.infra3d.com/javascript-api/reference/index.html#md:changelog) covers, so after a bump
  grep the package's `infra3dapi.js` for each name. That page needs a login; the same changelog is the `README.md`
  inside the npm package, and the package's `infra3dapi.js.map` holds the SDK's source unminified. Read each
  release's notes for new keyboard shortcuts too: the SDK listens on the whole page even with its toolbars hidden
  (Alt+P saves a screenshot of the pano), and `Infra3dViewer` stops each one by name. The riskiest bump here, which
  is why the `npm-imagery` groups wait for a person.
- **maplibre-gl** — draws the Explore minimap (#5429), the report maps, and the full-page maps built by `createPSMap`
  (#6164). It looks for its Web Worker beside its own file, which in the bundle is the page's chunk, so `Minimap.js`,
  `ReportMap.js` and `common/maplibregl.js` import the worker through Vite's `?worker&url` and hand the URL to
  `setWorkerUrl`. The full-page maps lean on two things a major bump could change (`ps-map/BasemapArchives.js`): a
  `sparse` source stretches the nearest zoomed-out tile over a missing one, and only an `AJAXError` with status 404
  counts as missing. `basemap-tiles.spec.js` draws a real archive in CI; still zoom into a place outside the city on
  LabelMap after one. `common/maplibregl.js` also opens the map credits in a new tab by their `.maplibregl-ctrl-attrib`
  class (`map-attribution.spec.js`). A bump that renames `dist/maplibre-gl-worker.mjs` fails the build at that import; a
  worker that builds but won't start leaves a blank map. The minimap logs that as `Minimap_Error` or
  `Minimap_Unavailable` (#5810) and fails `explore-minimap.spec.js`; a report map logs nothing, so open one.
- **mapbox-gl** — imported through `frontend/js/common/mapboxgl.js`, which takes the CSP build and hands it the worker
  Vite builds from `dist/mapbox-gl-csp-worker.js` (the comment there says why the regular build can't be bundled).
  **Held below 3.25 on purpose**, by the `ignore` entry in `.github/dependabot.yml`: from 3.25.0 a symbol layer that
  shares a source with feature-state paint (Route Builder's region labels, AccessScore's) crashes the map with
  `Cannot read properties of undefined (reading 'paint')` once that state changes
  ([mapbox-gl-js#13714](https://github.com/mapbox/mapbox-gl-js/issues/13714)). Take 3.25+ (and drop the entry) once the
  fix ([#13721](https://github.com/mapbox/mapbox-gl-js/pull/13721)) ships, or give every such symbol layer a
  feature-state paint expression first. The same file opens the map credits in a new tab by their
  `.mapboxgl-ctrl-attrib` class (#5856), which mapbox-gl doesn't promise to keep; `test/e2e/map-attribution.spec.js`
  fails if a bump renames it.
- **mapillary-js** (loaded through `sdk/mapillary.js`) — Explore and Validate leave the
  SDK's `.mapillary-attribution-container` where it renders it and override its position from `svl.css` and
  `svv-panorama.css` (#5600), keyed on that class, and Explore's `PanoManager.#liftAboveMapillaryAttribution` finds the
  node by it once and relies on the SDK creating the container once and patching it in place (not replacing it on the
  compact flip); on upgrade, re-check both.
- **pannellum** (loaded through `sdk/pannellum.js`) — the viewer for self-hosted panos. A classic script with no exports
  that puts itself on `window`; that module reads it back.
- **@photo-sphere-viewer/core + equirectangular-tiles-adapter** (loaded through `sdk/photoSphereViewer.js`) — the
  renderer behind the Panoramax imagery provider (#5185). The two packages move together. three.js comes in as PSV's
  own dependency. Never add it to `package.json`: the tiles adapter imports `three` without listing it, so it would
  load our copy while PSV's core loads its own (#5811). `test/js/photoSphereViewerThreeCopy.test.js` fails any
  install that splits them.
  [PSV docs](https://photo-sphere-viewer.js.org/guide/)
- **pmtiles** — lets MapLibre read our tile archives (#5716, #6164). The server's `pmtiles` command-line tool is
  separate, pinned in `BasemapService` (`CliVersion` and each release file's SHA-256): change those to upgrade it.
  [CLI releases](https://github.com/protomaps/go-pmtiles/releases)
- **prismjs** — syntax highlighting for the API docs' code blocks. `pages/api-docs/layout.js` imports the core plus
  only the language components the docs use (`json`, `csv`), so a new `language-*` class in a docs page means importing
  that component too. **No stock theme:** the `.token.*` colors are ours, in `css/pages/api-docs/api-docs.css`, so the
  blocks stay on the design-system tokens. **1.x is the line to track:** v1 is in maintenance while the repo's default
  branch develops **v2**, an unreleased breaking rewrite (ESM, `src/languages/`, a different dist layout), so 2.x will
  be a migration rather than a bump.
- **@stylistic/eslint-plugin** — from 6 its preset enforces `list-style` (a list all on one line or one item per
  line), which would rewrite about 150 files against how we wrap, so `eslint.config.js` turns it off and keeps
  `object-curly-spacing` and `array-bracket-spacing`, the two rules it replaced. Those print a deprecation notice on
  every run and will be gone in 7, so that bump means choosing between `list-style` and no brace-spacing check.
- **stylelint** — a new major means moving stylelint-config-standard and @stylistic/stylelint-plugin with it (we
  run 18, 41 and 6), after `stylelint-plugin-use-baseline` accepts it. npm can't re-resolve the four in place
  (`ERESOLVE`): `npm uninstall` them, then `npm install --save-dev` all four in one command.
- **tom-select** — the tag picker on Validate. We import the `tom-select/base` build, which has no plugins, plus the
  unthemed `tom-select.css`; the picker's look comes from `svv-validation-menu.css`.
- **vega, vega-lite, vega-embed** — the coverage charts on the admin dashboard. We write Vega-Lite specs and hand them
  to `vegaEmbed`, which pulls in Vega itself as the renderer, so all three move together. When bumping vega-lite's
  major, also bump the `$schema` URL in the specs under `frontend/js/admin-dashboard/`. Each of Vega's thirty or so
  packages has to be installed once: a second copy of one draws empty charts with a clean console, and npm adds one when
  vega and vega-lite are bumped apart and ask for different versions. `test/js/vegaSingleCopy.test.js` fails that
  install, and `admin-pages.spec.js` checks the Coverage chart has bars. vega-embed puts its `vega-embed` class on the
  chart's own container and adds its styles as an adopted stylesheet, which comes after every page stylesheet, so a rule
  of ours beats one of its rules only by being more specific, never by coming later.

## Python

Only the standalone utilities in [`scripts/`](../scripts) and [`tools/`](../tools) are Python; the app itself is Scala.
Versions are pinned in the `requirements*.txt` files at the repo root (look one up at [pypi.org](https://pypi.org/))
and installed by the [`Dockerfile`](../Dockerfile). After a bump, rebuild the web image (`docker compose build web`) and
run `make test-python`.

### Interpreter

One, **Python 3.12** ([#4396](https://github.com/ProjectSidewalk/SidewalkWebpage/issues/4396)): the web image's
`python3` is noble's own, and prod's app shells out to `/usr/bin/python3.12`, Rocky 9's add-on package beside its
system 3.9. The same minor on both means a library that installs in the container installs on the server. Which file a
package goes in is decided by **where it has to be installed**, not which Python runs it.

### Packages

- **`requirements.txt`** (the in-band `label_clustering.py`: pandas, scipy, haversine, requests) — the one file the
  deploy installs on the server (`sidewalk-tools/lib/build.sh`, into `python3.12`), so only what that script needs.
- **`requirements-offline-tools.txt`** (`check_streets_for_imagery.py`, `onboard_city.py`, `street_gradient.py`, the
  OSM lineage pair; shapely, geopy, tenacity, tqdm, the onboarding geo stack of osmnx, geopandas and pyogrio, and the
  street-gradient raster stack of rasterio, whose wheel bundles GDAL so nothing comes from the OS, and pyproj; and
  pyarrow, which writes the data snapshot's Parquet files in `tools/snapshot/`) — layers
  on `requirements.txt` with `-r`, and is installed only in the container. **Requires Python ≥ 3.12**, set by scipy,
  rasterio, pyproj and osmnx: re-check that floor when bumping any of them, and update the docs that quote it.
- **osmnx** — resends some Overpass refusals itself, with no limit, and which ones changes between releases (2.2
  added the 502), so `tools/city/overpass.py` raises every refusal before osmnx sees it. `test_overpass.py` runs the
  real osmnx against scripted refusals, so `make test-python` is the check after a bump.
- **pyarrow** — a major can change what its Parquet writer does unless told: 27 moved the default data page layout
  to 2.0, which fastparquet and readers from before 2023 can't open. `build_snapshot.py` names the 1.0 layout and
  `test_build_snapshot.py` reads it back from the file, but read a major's notes for other changed writer defaults.
- **`requirements-dev.txt`** (pytest, pytest-cov).
