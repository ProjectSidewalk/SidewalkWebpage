# Deployment & Stages

How Project Sidewalk's hosted instances are organized in production — the deployment **stages**, how code reaches
each one, and the runtime shape of the servers. This is the production counterpart to the dev setup in
[`docs/dev-environment.md`](dev-environment.md) and the app-internal tour in [`docs/architecture.md`](architecture.md).

> **Source & scope.** This document was written from an analysis (2026-07-01) of the **internal server-deployment
> tooling maintained by UW CSE IT** — the private ops repo
> [`lab/sidewalk-tools`](https://gitlab.cs.washington.edu/lab/sidewalk-tools) (UW CSE credentials), not part of this
> codebase. **Last verified against that repo: 2026-12-09.** It drifted within two months of the first snapshot, so
> re-check and re-date this line whenever you read it against the ops repo. That repo remains the source of truth for
> how the servers are actually run; this is a contributor-facing summary of the parts that affect how you develop and
> ship. **Operational specifics that could aid an attacker are deliberately
> omitted** — hostnames, port numbers, absolute server paths, internal DNS/auth tooling, and the operator control
> panel. If you need those, ask UW CSE IT. Treat this file as explanatory, not as runbook.

---

## Stages

Project Sidewalk runs in three deployment stages. Each is an independent environment with its own database and its
own set of running city instances:

| Stage | Purpose | App config file used |
|-------|---------|----------------------|
| **test** | Integration/QA — where new work lands first and cities are stood up for review. | `conf/application.test.conf` |
| **staging** (a.k.a. *proto*) | Pre-release verification of a release candidate. | `conf/application.staging.conf` |
| **prod** | The public production sites. | `conf/application.conf` (base) |

The stage also drives the `ENV_TYPE` environment variable, which the app reads as `environment-type` in
`conf/application.conf`. Play loads the base `application.conf` and the stage overlay layers on top (the same
mechanism as `application.local.conf` in local dev). For example, the Silhouette auth cookie name is
`prod-authenticator` in the base config and is overridden in the test/local overlays, so sessions don't collide
across environments.

**Emailed links use the city's configured address.** Password-reset and unsubscribe links are built from the
city's `city-params.landing-page-url.<ENV_TYPE>.<SIDEWALK_CITY_ID>` entry in `conf/cityparams.conf`, so that entry
must be the host the city is really served from.

A request other than a GET, HEAD or OPTIONS that a browser marks as coming from another origin gets a 403 from
`SameOriginFilter`, logged as `Refused cross-origin <method> <path> (Sec-Fetch-Site=…, Origin=…)`.

### Search-engine indexing

The app decides whether a deployment may be indexed, from static config only. `SeoUtils.isIndexable` requires all
three of: `environment-type = "prod"`, `city-params.status.<cityId> = "public"`, and a pano source that isn't
Infra3D (whose imagery licence puts every page behind a sign-in, so a cookie-less crawler can reach nothing). That
one predicate drives every indexing signal:

| Signal | Where | On a non-indexable deployment |
|---|---|---|
| `<meta name="robots">` | `views/common/seoHead.scala.html` | `noindex, nofollow`, and no `rel=canonical` |
| `X-Robots-Tag` header | `filters/SeoRobotsFilter` | `noindex, nofollow` on responses a `<meta>` tag can't reach — static assets, API bodies, redirects, routed 4xx |
| `sitemap.xml` | `SeoController.hasSitemap` | 404, and no `Sitemap:` line in robots.txt |

`robots.txt` is the deliberate exception: a **private prod** city still serves the permissive body (its usual
`Disallow` lines only), because a URL blocked by robots.txt is never fetched, so the crawler never sees the
`noindex` and can still list the bare URL from an inbound link. Only non-prod stages get `Disallow: /`.

`robots.txt` has two groups (#6170): the default one, which link-preview fetchers read, and one for the crawlers in
`SeoController.namedCrawlers`, which also keeps them off the addresses that never run out (`/label/<id>`,
`/gallery?labelIds=`, …). A new crawler goes in that list. A preview fetcher never does, or shared links lose their
cards.

Some crawlers ignore robots.txt, so an action offered on every page is a button that posts a form, never a link. The
navbar's language menu posts to `/changeLanguage`: as one link per language, it had a crawler asking for every page
once per language (#6163).

`SearchIndexingCheck` (a `StartupChecksModule` check) logs each instance's verdict at boot, so the rollout below is
verifiable from the deploy log rather than by curling every host:

```
INFO m.SearchIndexingCheck - Search indexing: seattle-wa is INDEXABLE (environment-type=prod, status=public,
pano-viewer-type=gsv); 41 of 60 configured cities are public. A vhost X-Robots-Tag header can still override this.
```

`OrphanedJobRunSweep` (the same module) closes the `background_job_run` rows the previous process left open (#5236):
a deploy or crash that kills a job mid-run leaves its row `running`, and nothing else would ever close it. Every run
that started before this JVM did is marked `interrupted` (one WARN line each), which is safe because a stage runs
exactly one process per city schema. Expect one of:

```
INFO m.OrphanedJobRunSweep - Orphaned job runs: none.
WARN m.OrphanedJobRunSweep - Orphaned job run: #1234 crop-generation-actor (scheduled) started
2026-09-05T06:00:01-07:00 was still open when this process started at 2026-09-07T17:09:12.345-07:00; marked
interrupted.
```

A WARN on a boot that followed a deploy names the jobs that deploy cut off. Each job's own outcome is logged by
`JobRunService` as `<job> (<trigger>) run succeeded in Ns.` or `<job> (<trigger>) run failed after Ns: <error>`.

It also sweeps every city's `status` and logs an error for any value that isn't `public` or `private`. Nothing there
is fatal: an unrecognised value reads as private, which costs a launched city its search traffic silently, but
refusing to boot over it would take the city offline instead. The public/total count is a tripwire for a bulk flip —
the Taiwan deployments all read `${city-params.status.taipei}`, so editing one entry moves six.

`SeoRobotsFilter` is prepended to `play.filters.enabled` so it is the outermost filter — Play composes that list
outermost-first, so appending it would leave CSRF and AllowedHosts rejections uncovered. `SameOriginFilter` comes
right after it (see `docs/architecture.md`, "Requests that change state must be same-origin").

The app is the only source of these signals: the vhosts `lab/sidewalk-tools` provisions add no `X-Robots-Tag` of
their own (#5120). A vhost that set one would apply it *after* the app and mask it, which is why the boot log line above
warns about it. One gap: a 500 raised by an exception escaping the filter chain is recovered outside the filters and
carries no header. Google does not index 5xx, so this costs nothing in practice.

## How code reaches each stage

Deployment is driven by what you push to the [`SidewalkWebpage`](https://github.com/ProjectSidewalk/SidewalkWebpage)
git history. [`.github/workflows/deploy.yml`](../.github/workflows/deploy.yml) runs on a self-hosted runner on the
deploy server and passes only the stage and commit to the ops tooling's deploy script, which checks again that the
commit belongs to that stage before building:

| You push… | …and it deploys to |
|-----------|--------------------|
| the **`develop`** branch, once CI passes on it | **test** |
| the **`staging`** branch | **staging** / proto |
| a **semver release tag** (`vX.Y.Z`) | **prod** |

Practical implications for contributors:

- Merging a PR into `develop` is not just a merge — once CI passes, it triggers a **build and redeploy of the test
  sites**. A change that fails CI never reaches test, but one that passes CI and still fails there (say, an evolution
  that breaks on real data) breaks test for everyone until fixed.
- Production releases are cut by **tagging**, not by pushing a branch. Only properly formatted version tags go to
  prod.
- A redeploy re-runs the full build (below) and restarts the affected city instances, so it is not instantaneous and
  briefly interrupts the sites on that stage.

## Cutting a release (runbook)

Production is deployed by **creating a GitHub Release with a `vX.Y.Z` tag on `main`** — per the table above, only a
semver tag deploys to prod. A release is more than the tag, though: the version the site *displays* comes from the
database, and code reaches `main` only by way of `develop`.

Releases are cut by a maintainer (**@jonfroehlich**, **@misaugstad**). Start from a `develop` that is green in CI, and
remember that everything already merged there ships with this release — `develop` *is* the release contents. Do the
steps below in order.

### 1. Pick the version number

Adapted from [semver](https://semver.org/), versions are **X.Y.Z** = **Major.Minor.Patch**:

| Bump | When | Example |
|------|------|---------|
| **Patch (Z)** | Bug fixes only. | `11.6.0` → `11.6.1`, which only fixed the leaderboard failing to load. |
| **Minor (Y)** | Backward-compatible change — new features, enhancements, redesigns of existing pages. | `11.6.1` → `11.7.0`, which added Lived Experience Stories and redesigned the navbar and label card. |
| **Major (X)** | Backward-incompatible change, or a release that revamps the product rather than adding to it. | `v9.0.0`, `v10.0.0`, `v11.0.0` — roughly one every six to twelve months. |

Most scheduled releases are a **minor** bump; most hotfixes are a **patch**. Note that a minor bump is not capped by
size — several 11.x minors carried 60–90 merged PRs including whole-page redesigns. **When in doubt, ask the team**
before choosing: the number is public and permanent.

### 2. Create a prep branch off `develop`

```bash
git fetch origin
git switch -c prep-v<X.Y.Z>-release origin/develop
git merge origin/main
```

Merging `main` in here keeps the release PR a fast-forward-able diff: hotfixes tagged straight off `main`, and
the merge commits GitHub writes when closing a release PR, otherwise show up as phantom conflicts in step 6.

### 3. Bump the app version

Edit `version := "X.Y.Z"` in [`build.sbt`](../build.sbt).

Then check the two data versions nothing bumps for you (`app/models/api/DatasetVersions.scala`). See what changed in
the clustering code, the tutorial and the labeling guide since the last release:

```bash
git diff --stat v<last X.Y.Z>..HEAD -- scripts/label_clustering.py app/views/labelingGuide \
  frontend/js/explore/onboarding 'public/locales/en/audit*.json'
git diff v<last X.Y.Z>..HEAD -- conf/messages/messages.en | grep '^[+-]labeling\.guide'
```

- Labels are grouped into clusters differently: bump `clustering`, and once the release is on prod re-cluster every city
  (`POST /runClustering?allRegions=true`), since a region with unchanged labels keeps its old clusters.
- The tutorial or guide asks people to label differently, beyond a rewording: bump `labelingProtocol`.

`taxonomy` needs no check: a spec fails when a label type or tag changes without a bump.

### 4. Add a version-table evolution

Create the next-numbered `conf/evolutions/default/NNN.sql` recording the release in the `version` table. This row is
what the site footer / `commonData.versionId` displays — the app shows the row with the latest `version_start_time`,
so `now()` is correct and no manual date is needed:

```sql
# --- !Ups
INSERT INTO version VALUES ('X.Y.Z', now(), 'One-line, user-facing summary of the release.');

# --- !Downs
DELETE FROM version WHERE version_id = 'X.Y.Z';
```

Take **exactly one higher than the highest-numbered file on `develop`**. Do not skip a number to dodge one an open PR
already claims: whichever PR merges second renumbers, and a collision is cheap to fix while a gap is not. In practice
the question rarely comes up here, since a release is cut once `develop` has settled.

**Why a gap is the dangerous mistake.** Play pairs the applied rows in `play_evolutions` against the evolution files
*positionally*, highest revision first, and takes the first pair whose hashes differ as the point where the database
diverged. An evolution that lands later in a skipped slot shifts every pair below it by one, so nothing matches and
Play concludes the whole history diverged: it emits a `Down` for every applied evolution and re-applies all of them.
We set `autoApplyDowns=true` (`conf/application.conf`), so it does that on startup without asking.

`make lint-evolutions` runs the static checks CI enforces.

### 5. Open the prep PR into `develop`

Commit message: `<old-version> - <new-version>` (e.g. `11.7.0 - 11.8.0`). PR title: **`Prep for v<X.Y.Z> release`**.

Merging it redeploys the **test** stage automatically, within roughly 15 minutes. **Verify the new version number
appears in the site footer on test** before going further — that confirms both the build and the evolution applied.

### 6. Open the release PR: `develop` → `main`

Title it exactly **`v<X.Y.Z>`** (e.g. `v11.7.0`). The body is the release notes — see
[Writing the release notes](#writing-the-release-notes) below. Then merge it into `main`.

### 7. Create the GitHub Release

Create a [new release](https://github.com/ProjectSidewalk/SidewalkWebpage/releases/new):

- **Tag:** `v<X.Y.Z>` — match the existing format exactly (`v11.6.0`, `v11.5.1`, …).
- **Target branch:** `main`.
- **Title:** `v<X.Y.Z>`.
- **Description:** the same release notes you put in the PR body.

Publishing this is what triggers the **prod** build and the rolling per-city restart.

### 8. Verify prod

The build isn't instant and city instances come up one-by-one, so confirm the *new code* is live in each city, not
just that the server responds. The **Fleet** table on any prod city's `/admin/health` (Owner-only) does this for
the whole fleet: it asks every city's `/health` and flags each row that is unreachable, reports a database error, or
runs an older build than the most recently restarted instance. When every row is green and the build column shows
the new tag, the new code is live everywhere. That proves the binary, not the pages: also load a page the release
changed and check it behaves as the new code should (the #4545 hotfix would have passed every health check while
`/leaderboard` crashed). Cities with no instance on a stage (`crowdstudy` on prod, `validation-study` on
test, `staging` on both) are listed as absent, not down, from `city-params.not-deployed` in `cityparams.conf`;
`sidewalk-server-tools` keeps the same list as `cities_excluded_prod` / `cities_excluded_test`.

The same data is available per instance from **`GET /health`** (public, no session, JSON, never cached):

```bash
curl -s https://sidewalk-sea.cs.washington.edu/health
# {"status":"ok","git_sha":"<full sha>","git_describe":"v11.20.0","git_dirty":false,"version":"11.20.0",
#  "version_released_at":"...","city_id":"seattle-wa","environment":"prod","app_started_at":"..."}
```

`git_sha` is the commit the running binary was built from (baked in by `build.sbt`), so compare it to the tag's commit:
`git rev-parse v<X.Y.Z>`. Until it matches, that city is still on the old build. `status` is `"error"` with a 503 when
the instance is up but its database doesn't answer or can't load PostGIS. `version` is what the footer shows and comes
from the `version` table, so it reflects step 4's evolution, not the deployed code; the two agree only when both steps
were done.

Last, check that no city missed a launch step that is easy to forget. Each check lists the cities it finds, and the
fix is the same script given the city id. Run them from the main checkout, which holds their git-ignored key files:

```bash
python3 tools/city/uptime_monitors.py --check                  # every prod city that is up has a running monitor
python3 tools/city/create_search_console_property.py --check   # every public city has a property a person verified
```

**Two independent gotchas, both learned from #4545:**
- Merging to `main` alone does **not** deploy to prod — the **tag** (step 7) does.
- Bumping `build.sbt` alone does **not** change the version the site shows — the **evolution** (step 4) does.
A hotfix that changes no schema *still* needs step 4 for the displayed version to update.

> **Design note:** routing release-versioning through schema evolutions couples two unrelated concerns and duplicates
> the version string across `build.sbt`, an evolution, and the git tag. Whether to keep the `version` table at all now
> that `/health` reports the build's git metadata is **#4552**.

### Rolling back a release

Deploying an older tag rolls the **schema** back too: `autoApplyDowns=true` (`conf/application.conf`, no stage
override) means each city instance runs the `Downs` of every evolution above the target version at startup,
unattended. CI runs the Downs of every evolution newer than the last release before it ships (#5839,
[`evolutions.md`](evolutions.md) → "Downs have to work"), but on test data, so it can't rule out a conflict with
real data. A Down that cannot apply leaves that instance **down until a human intervenes** — which is deliberate for
evolutions that refuse to destroy data silently, so check those for conflicts *before* rolling back rather than
discovering them one crashed city at a time.

The canonical example is evolution **355** (#4842): its Down re-inserts archived voided votes with deliberately no
`ON CONFLICT`. If any validator re-voted on a repaired label after the evolution applied, their new vote holds the
`(user_id, label_id)` unique slot, the re-insert fails on `label_validation_user_id_label_id_unique`, and the instance
won't start. That is the designed outcome — an archived verdict must never be discarded silently; a human decides
which of the two votes survives. Before rolling back past 355, run this per city schema and resolve any rows it
returns (delete whichever vote loses, then roll back):

```sql
-- Re-votes that will collide with the Downs' archive restore: same validator, same label, one live + one archived.
SELECT voided_label_validation.label_validation_id AS archived_vote,
       label_validation.label_validation_id        AS live_re_vote,
       voided_label_validation.user_id,
       voided_label_validation.label_id
FROM voided_label_validation
INNER JOIN label_validation
    ON  label_validation.user_id  = voided_label_validation.user_id
    AND label_validation.label_id = voided_label_validation.label_id;
```

### Adding a table that cross-schema queries read

`ConfigTable`'s fan-out queries read *other* cities' schemas, and each city instance applies its own evolutions when it
restarts — so mid-rollout an already-updated instance can query a schema that hasn't applied the new evolution yet. The
missing relation fails that city's whole query, and the service layer's `.recover` then drops the city from the
aggregate surfaces silently. Two ways to handle it: ship the evolution one release ahead of the code that reads it, or
guard the read with a `to_regclass` probe **plus a tracking issue to delete the probe once the release has reached
every server** — without the issue, the temporary guard becomes permanent.

What the probe does depends on the change. For an *added* table, probe for its presence and omit its arm where it is
absent — an unmigrated schema's contribution is genuinely zero (evolution 355 was handled this way, and the guard came
out in #4878 once the release was everywhere). For a change that *reshapes* an existing read, there is no arm to omit:
the probe has to pick between two spellings, so it keys on whichever side of the change is detectable. Evolution 373
drops the `label_type` lookup table in the same transaction that types the columns, so `schemaHasLabelTypeEnum` treats
the lookup table's **absence** as the signal and `LabelTypeSql` carries a fragment per shape (removal tracked in
#5118).

### Writing the release notes

The notes are written **for non-technical users** — contributors, city partners, and researchers read them. Same text
serves the `develop` → `main` PR body and the GitHub Release description.

Conventions, from past releases (a good model: [PR #4188](https://github.com/ProjectSidewalk/SidewalkWebpage/pull/4188),
[PR #4614](https://github.com/ProjectSidewalk/SidewalkWebpage/pull/4614)):

- One bullet per user-visible change, in **decreasing order of importance to end users** — not chronological order.
- **Bold the one or two biggest headlines**, leave the rest plain.
- Describe the change in plain language, from the user's point of view ("Fixes neighborhood names with `/` rendering
  incorrectly in the mission complete screen"), not the implementation ("escapes HTML entities in `MissionTable`").
- Cite **both the issue number and the PR number** — `#4054 (PR #4593)` — so a future reader can get back to the
  discussion *and* the diff.
- Group or omit pure-infra churn (CI config, lint fixes, dependency bumps, docs). One catch-all line is plenty; these
  bullets are not a changelog of every merge.

**Finding what's in the release.** Enumerate PRs by *commit reachability* from the previous tag rather than by merge
date — a date filter both misses stragglers and picks up PRs that merged after the last tag was cut:

```bash
git fetch origin --tags
PREV=v11.7.0   # the previous release tag
git log $PREV..origin/develop --merges --format='%s' \
  | grep -oP 'Merge pull request #\K[0-9]+' | sort -n -u > /tmp/prs.txt

# titles
while read n; do gh pr view "$n" --json number,title --jq '"* \(.title) (PR #\(.number))"'; done < /tmp/prs.txt

# the issues each PR closes, so you can cite both numbers
while read n; do
  gh api graphql -f query="query{repository(owner:\"ProjectSidewalk\",name:\"SidewalkWebpage\")
    {pullRequest(number:$n){closingIssuesReferences(first:10){nodes{number}}}}}" \
    --jq "\"$n|\" + ([.data.repository.pullRequest.closingIssuesReferences.nodes[].number]|join(\",\"))"
done < /tmp/prs.txt
```

That list is the raw material, not the notes — expect to merge related PRs into a single bullet, drop internal-only
work, and rewrite every title into user-facing language.

### Hotfixes

A production bug that can't wait for the next scheduled release follows the same path — there is no way to reach prod
that skips `develop` and `main`. Branch the fix off `develop`, merge it, then run the full runbook with a **patch**
bump. The release notes can be a single bullet.

## Runtime shape

Each stage hosts **many cities at once**, and each city runs as its **own independent instance of this app** —
a separate built Play process, reverse-proxied behind a web server so each city gets its own public URL. Instances
are supervised per stage, so cities can be started, stopped, and restarted individually without touching the others.

Data isolation matches the per-city model described in [`docs/architecture.md`](architecture.md):

- **One database per stage** (a test database, a prod database, etc.).
- **One schema per city** within that database (`sidewalk_<city>`), plus shared authentication in `sidewalk_login`.
- Each city connects as its own database role whose search path resolves to its schema, the login schema, and the
  shared/public schema — so the identical codebase serves different cities purely by connection configuration. This
  is the production analogue of switching `DATABASE_USER` + `SIDEWALK_CITY_ID` locally (see
  [`docs/dev-environment.md`](dev-environment.md)).

### Build performed on deploy

A deploy builds the app essentially the same way you do locally, in this order:

1. Install Python deps (`requirements.txt`) — needed by `label_clustering.py`, which the running app invokes
   **in-band** during clustering. These must land in the `/usr/bin/python3.12` the app shells out to
   (`ClusterService`), or clustering fails at import time (e.g. `ModuleNotFoundError: No module named 'haversine'`).
   That is Rocky 9's add-on `python3.12` package, installed beside the system Python, which stays untouched (#4396).
   The out-of-band utilities are **not** deployed: `requirements-offline-tools.txt` is only installed in the web
   container.
2. `npm ci`, then `npm run build` (**Vite**): every page's JS bundle (minified, with a sourcemap beside it that
   carries the sources, since `frontend/js/` itself is not served), the stylesheets (`frontend/css/` is not served
   either), and the manifest `views.ViteAssets` reads to link them.
3. **sbt** `clean stage` to compile the Scala/Play backend into a runnable package. This also bundles the `scripts/`
   directory into the staged app (via `Universal / mappings` in `build.sbt`) so the in-band `label_clustering.py` is
   present at runtime — the staged app runs from the stage dir, not the repo root, so an unbundled script can't be found.
   Staging also runs the **asset pipeline**, which content-fingerprints assets so browsers can cache them for a year
   (see [Asset caching](#asset-caching)). Fingerprints are computed from the built bundles, so step 2 must run first.

The compile step also stamps git metadata (commit SHA, `git describe`, dirty flag) into the binary via a source
generator in `build.sbt` (`models.utils.BuildInfo`), which the admin pages' deployment-info strip displays. The values
require the build to run from a git clone with history and tags — true for the per-stage clones on the deploy server
and for local dev — and degrade gracefully to "unknown" elsewhere (e.g. CI's shallow checkouts) rather than failing
the build.

Because the build is identical in spirit to local dev, **a change that fails to compile or bundle locally will fail
the deploy.** The backend is built with `-Werror`, so warnings block the build too. See
[`docs/testing-and-ci.md`](testing-and-ci.md) and [`docs/dev-environment.md`](dev-environment.md).

### Directories that must survive a deploy

Note the `clean` in step 3: **the deploy deletes the entire `target/` build tree and rebuilds it**, and the staged
app then runs from inside it (`target/universal/stage`). So any file the app writes to a path that resolves *within*
that tree is destroyed by the next release — silently, because the database rows that point at it survive. That
includes paths that merely climb out of the stage directory: `../media` lands in `target/universal/`, which
`sbt clean` deletes just the same.

**Every city of a stage can run from that one staged directory** (#5138): the app writes no pidfile
(`play.server.pidfile.path` is `/dev/null`), its file log goes to `SIDEWALK_LOG_DIR`, and all it writes under its
working directory is `api-downloads/`, where every download (single CSVs included) gets a randomly named folder that is
swept only once nothing has written to it for two hours, so cities sharing it can't collide. Keeping a city from
starting twice is the deployment daemon's job, not the pidfile's: the tooling deleted `RUNNING_PID` before every start
anyway, and a second instance fails on its port. A per-city copy of the build existed only to hold that city's
`RUNNING_PID` and `logs/`, and cost a host reboot one full copy per city, all at once.

Everything users upload or that cannot be recreated therefore lives on storage the deploy never touches. The relative
defaults in `application.conf` are for local dev only; **every deployed stage must point each of these at a path
outside the build tree** via its environment variable (a variable that is set but blank is rejected too):

| Config key | Env var | Holds | Missing on a deployed stage |
|---|---|---|---|
| `story.media.directory` | `SIDEWALK_STORY_MEDIA_DIR` | User-uploaded story photos (**irreplaceable**) | **App refuses to start** |
| `pano.images.directory` | `SIDEWALK_PANO_DIR` | Self-hosted pano store — the only copies of GSV imagery Google has expired (**irreplaceable**) | **App refuses to start** |
| `cropped.image.directory` | `SIDEWALK_IMAGES_DIR` | Label crops (re-cut from pano imagery) | Error logged at boot |
| `share.image.directory` | `SIDEWALK_SHARE_IMAGES_DIR` | Cached social-share previews and crop thumbnails (regenerable) | Error logged at boot |

`PersistentMediaDirCheck` enforces this at boot in **prod mode** — what every staged binary runs in — so it covers
every deployed stage *and* a staged binary run by hand (export the four variables to `/tmp` paths for that; CI's
`e2e-smoke` job does exactly this). It deliberately does not key on `ENV_TYPE`: that variable arrives through the
same env file as the media paths, so the incomplete-env-file mistake behind #4925 would disarm the guard exactly when
it is needed. Dev and test runs (`sbt run`, the test suites) skip the check.

`SIDEWALK_IMAGES_DIR` is the one the app writes on its own schedule — the nightly crop job cuts the crops — so it has to
be local and writable by the app's user. It also needs a filesystem with hard links (any local Linux one has them; some
network mounts don't), which `POST /saveImage` uses to put a crop in place; without them every upload is a 500 with
`Could not store the snapshot crop` in the log. The same job also records each crop's provenance in `label_crop`
(#2660), and its first run after that table lands walks every crop the city has to classify it (a header read and a stat
per file); to have that done before the next night, trigger the job from the Management page or
`POST /adminapi/generateCrops`. The pano store they are cut *from* is read-only to that user, which is right for a store
nothing in the app writes. The downscaled display copies of panos too wide for a WebGL texture are cut on demand into
`SIDEWALK_IMAGES_DIR` instead, under `pano-display/` beside the crops (#5256), so the pano store holds nothing derived
and anything copying it can take the directory whole.

The basemap job writes there too (#5716, #6164): two tile archives in each city's `basemap/` folder (the city, and its
surroundings at low detail), one 45 MB world archive for every city in `basemap-world/`, and one shared `pmtiles` tool
in `tools/`. A city that can't write to a shared folder keeps its own copy. All are rebuilt if deleted; until then the
maps draw their data over a plain background. The job needs outbound HTTPS to `build-metadata.protomaps.dev` and
`build.protomaps.com`, and to `github.com` and `release-assets.githubusercontent.com` for the tool download.

`pano-display/` is derived, disposable and deliberately unpruned. Deleting it, whole or in part, costs a ~2 s re-cut
the next time a device asks for one. Nothing sweeps it because ordinary use cannot grow it: a copy is cut only for a
pano too wide for the requesting device, only at one of three allowed widths, and only for the small minority of
hardware that cannot texture the native file. Those conditions rarely coincide, and an individual pano is seldom
looked at more than once. The ceiling is three files per wide pano the app can serve locally, reachable only by
walking every one of them on purpose through a two-thread cut pool over days. If that ever shows up as disk
pressure, deleting the directory is the entire remedy.

**Moving a crop store is a decision about `label_crop` too.** Where a crop's size cannot say which writer produced
it, the reconcile pass falls back to the file's mtime against the label's own timestamp (`CropService`'s
`ExploreUploadWindow`). A store restored from backup, `cp`'d, or `rsync`'d without `-t`/`-a` carries the copy's time
on every file, so every browser snapshot then reads as job-cut and gets its marker moved to the window's centre —
wrongly, and the row it writes stops the pass looking again. Preserve mtimes when you move one; if that is not
possible, reconcile the store *before* the move (or `DELETE FROM label_crop` after it, so the pass starts over
against files it can still date).

The fatal tier is deliberate for irreplaceable content: accepting a photo we already know the next release will
delete is worse than not starting, and since `develop` redeploys **test** while prod waits for a release tag, a
forgotten variable surfaces on test long before it can reach prod.

**Adding another?** Resolve it through `MediaDirs` (never a hand-rolled path concat — the check's verdict is only
meaningful while it models the exact resolution the write paths use), add it to `persistentDirs` in
`PersistentMediaDirCheck`, decide whether its contents are irreplaceable (fatal) or derived (logged), and have the
deployment tooling export its variable. Losing a story photo this way (#4925) took three weeks to notice, so the
check — not a comment in `application.conf` — is what holds the contract.

### Asset caching

**sbt-digest** content-fingerprints every asset at stage time, writing an `<md5>-<name>` copy beside the original.
`assets.path("css/main.css")` resolves to that URL (`/assets/css/91f6…-main.css`), and since `conf/routes` serves
assets through `controllers.Assets.versioned`, Play answers with `max-age=31536000, immutable` rather than the
`max-age=3600` default. Changed content always arrives under a new URL, so there is no staleness risk.

The one asset family that doesn't go through `assets.path` is Vite's shared JS chunks (`public/build/js/chunks/`): a
page's bundle imports them by relative path, so they are served at their plain URL. Their file names carry a content
hash, so `play.assets.cache` in `application.conf` gives that folder the same year-long `immutable` answer. The
stylesheet a lazily loaded chunk brings in (`public/build/css/`) is fetched the same way but keeps the hourly default:
the stage rewrites the icon URLs inside it after Vite has hashed its name, so a deploy can change what that URL serves.

**What the plain path costs.** `max-age=3600` means a browser re-asks about every asset it holds once an hour, so a
returning visitor to Explore or Validate spends a conditional GET per icon, cursor, badge and tutorial frame — well
over a hundred round trips that a fingerprinted URL makes zero of for a year. And because a plain URL doesn't change
when its file does, a deploy that swaps an asset's bytes reaches a cached client only when that hour is up: for up to
an hour the browser has fresh HTML (never cached, see below) pointing at stale bytes, which reads as a half-applied
deploy.

**What it does *not* cost is permanent staleness**, despite what the shape of Play's fallback ETag suggests. That
fallback is derived from an asset's path and last-modified date — and sbt's `packageTimestamp` freezes every jar entry
at `2010-01-01` for reproducible builds, so both inputs really are constant across deploys. But it is only a
*fallback*: `AssetInfo`'s ETag is the asset's digest when one exists, and sbt-digest writes a `<name>.md5` sidecar
beside every file it fingerprints. Since `pipelineStages` covers all of `public/`, every asset has one, so **the plain
path is served the content md5 as its ETag too** — verified on a staged binary, where `/assets/images/icons/openhand.cur`
and its `<md5>-openhand.cur` twin returned the same ETag, equal to the file's md5. A byte change therefore does
propagate; it just waits out the hour. (Don't try to improve on this by unfreezing `packageTimestamp`: it would cost
reproducible builds *and* invalidate every asset on every deploy.)

Costs ~291MB of duplicate files per staged instance and ~25s of stage time. Boot time is unaffected — Play resolves
fingerprints lazily per asset, not at startup.

The one-hour default applies only to the `Assets` controller, so **HTML isn't cached at all** — Play's Twirl responses
carry no `Cache-Control`, `ETag`, or `Last-Modified`. That is what makes fingerprinting both safe and immediate: a
browser refetches the page on every navigation, so a deploy's new asset URLs are picked up on the very next load,
nobody is left holding stale HTML that points at a fingerprinted file the new build no longer contains, and there is
no window in which current markup references an outdated cached asset.

Originals stay in place too, so a hardcoded `/assets/...` path keeps resolving — but only `assets.path(...)` yields the
long-lived URL, which is why it's preferred everywhere.

**Frontend JS gets there through a stamped manifest** (#4893). A `.js` file can't call `assets.path(...)`, so the app
publishes the answers instead: `build.sbt` generates `models.utils.AssetInventory` — every file under the
`assetManifestPrefixes` families JS draws from — `AssetManifestService` maps each through `AssetsFinder` at startup and
keeps the ones that resolved to a fingerprint, and `main.scala.html` stamps that `{logical path → md5}` map onto every
page as `window.assetDigests`, ahead of `utilities.js`. JS then names an asset by its logical path and lets
`util.assetPath('images/icons/openhand.cur')` build the URL. The stamp is empty under dev `sbt run` (no digests exist),
and a missing entry falls back to the plain `/assets/<path>`, so dev, jsdom, and any asset the pipeline skipped behave
as they would with the path written out by hand. `make lint-asset-paths` (a blocking CI step) keeps hardcoded
`/assets/...` URLs out of `frontend/js/` and checks every `util.assetPath` argument: a literal one has to name a real
file in a manifest family, and an interpolated one has to open with a literal family directory that is in the manifest
(which is also why a path is built inside one template literal rather than concatenated). It also rejects string
surgery on an element's resolved `src`: that URL carries *its own* file's digest, so editing the filename inside it
fingerprints the wrong file. All necessary because neither half of a mistake raises anything at runtime.

**CSS gets there by rewriting the stylesheet** (#5094). A stylesheet offers no interpolation point for either
mechanism above, so the `fingerprintCssAssetUrls` pipeline stage
([`project/CssAssetUrls.scala`](../project/CssAssetUrls.scala)) rewrites its `url(...)` targets to the `<md5>-<name>`
form at stage time, deriving the name from the file's bytes as sbt-digest does. Absolute stays absolute and relative
stays relative (the digested copy sits in the original's directory), and a query string or fragment rides along.
**A new reference needs nothing registered**: unlike
`util.assetPath` and its `assetManifestPrefixes`, the stage resolves each `url()` against the file itself. Just name a
file that exists. In a source stylesheet (`frontend/css/`) that is the file's root-absolute path under `public/`
(`url("/images/icons/x.svg")`): Vite rewrites it to `/assets/…` (`renderBuiltUrl` in `vite.config.mjs`) in
`public/build/css/`, which is what the stage then sees, so `make lint-asset-paths` (rule 6) rejects a relative path
or an `/assets/` prefix there, and a library's stylesheet goes through the same build because a module imports it.

Two things about that stage are load-bearing:

- **It runs before `digest`** (`pipelineStages := Seq(fingerprintCssAssetUrls, digest)`), which folds each referenced
  asset's digest into the referring stylesheet's own, so a change to either gives the stylesheet a new URL. Reversed, a
  stylesheet's fingerprint covers only its pre-rewrite text, so swapping a font leaves the CSS naming it at an
  unchanged, year-cached URL pointing at a path the new build lacks.
- **An unresolvable `url()` fails the build**, like the asset-manifest generator: passing it through means a broken
  reference or an asset silently left on the one-hour cache, neither of which shows up at runtime.
  `make lint-asset-paths` applies the same rule to `frontend/css/` (rule 5 in
  [`tools/lint/check-asset-paths.mjs`](../tools/lint/check-asset-paths.mjs)), so in practice this fails a fast CI step instead.
  Bundles under `public/build/` are left to the stage, which sees them on disk.

Stage/dist only: local `sbt run` serves plain paths and `no-cache` as before, so exercising the real behavior means
staging the app and running the binary directly rather than `npm start`. That depends on `pipelineStages` in
`build.sbt` staying **unscoped** — the `Assets /`-scoped form of the same setting runs the digest on every dev request
instead, which fingerprints for no benefit and roughly triples `target/web`.

### Liveness convention

The liveness probe should be **`GET /health`**: 200 when the instance is up and its database answers (PostGIS included),
503 when it is up but the database doesn't, and no response at all when the instance is down. It is a plain action, so a
probe creates no user, session, or activity row, and it is never rate-limited. The body also names the build
(`git_sha`), which is how a deploy is verified (step 8 of the release runbook above). Each prod city's UptimeRobot
monitor (`tools/city/uptime_monitors.py`) checks it every 5 minutes. Restart policy is the ops side's
call, with one thing to get right: a 503 from every city at once is the shared database, and restarting the instances
won't help, so restart on no answer and alert on 503.

The ops dashboard's Status column reads this endpoint (`full-dashboard.pl` in the ops repo): it shows `ok`, `error`,
or the web server's own status code when the instance gives no health answer.

## Logs

Each running city instance writes a **rolling file log** (configured in [`conf/logback.xml`](../conf/logback.xml)):

- **File name:** `application-<SIDEWALK_CITY_ID>.log` — e.g. `application-newberg-or.log` — in `SIDEWALK_LOG_DIR`, **one
  directory for every city of a stage**, outside the build and next to that stage's `container-<city>.log` files. It
  must be an absolute path: logback takes a blank value as set and writes to the filesystem root, so a prod-mode start
  logs an error for a blank, relative or in-build value (`PersistentMediaDirCheck`), and the e2e job checks that the log
  lands there and nowhere under the build. Unset (local dev), it falls back to `logs/` under the app directory. The app
  also mirrors every line to stdout.
- **Rotation:** daily (`application-<city>-YYYY-MM-DD.log`), 90-day history, 3 GB cap per city, so a stage's app logs
  are bounded by 3 GB × cities and in practice far smaller (the busiest city writes a couple of MB a day). On each
  rebuild the deploy tooling copies every `*.log` in that directory into `archives/` and empties it, app and container
  logs alike, so the rolling files hold the history since the last deploy and the archives the rest. A `logs/` under the
  app directory (dev) is deleted with the build instead.
- **Levels:** root is `INFO`, and **successful requests are not access-logged** — a working page produces *no* log
  line. Only warnings and errors appear (client 4xx via the error handler, server-side exceptions, etc.).

Finding them on a server without hardcoding paths:

```bash
# the log dir is the process's SIDEWALK_LOG_DIR; the city id is on its command line
pgrep -af 'java .*ProdServerStart'
tr '\0' '\n' < /proc/<pid>/environ | grep SIDEWALK_LOG_DIR
# or locate the files directly
find / -name 'application-*.log' 2>/dev/null
```

**Access:** instances run under a dedicated service account, so the log files are owned by that account. Reading them
may require membership in that account's group; if you're locked out, ask UW CSE IT. (Absolute on-server paths,
hostnames, and ports are omitted here for the same reason as the rest of this doc — see the note at the top.)

**Request body sizes.** The app reads at most 512K of a request body unless the route sets its own limit (listed in
`docs/architecture.md` → "Request flow"). The largest body a browser sends is a story with its photo, 26 MiB, so a body
limit on the reverse proxy (`LimitRequestBody`) must stay at or above that. A `413` on `/task` in the app log means a
labeler's work was too large to save, so act on it.

**A `502` with nothing in the app log — where to look.** Successful requests aren't access-logged and a reverse-proxy
`502` can originate at the proxy itself, so a failing page may leave **no** trace in the application log. Apache's
`ProxyTimeout` is **60 s**: a request the app takes longer than that to answer is a `502` at the client no matter
what the JVM does next, which is why the full-city AccessScore endpoints give up waiting at 45 s and answer `503` +
`Retry-After` instead (`AccessScoreService.FullCityColdWait`, #5418), as do `/adminapi/cityScorecards` (#5432) and
the Google Analytics traffic endpoints `/adminapi/cityTraffic` and `/adminapi/traffic`, which can wait 60 s on
Google for one report (#6204; all three use `ConfigService.CrossCityColdWait`); lower the proxy's timeout and both
constants have to follow. That `Retry-After` reaches the browser only if the vhost does not rewrite proxied error
responses (`ProxyErrorOverride`), which is worth checking whenever the Apache config changes; without it the pages
fall back to their own backoff and still converge, just more slowly. Two checks:

- **Reproduce against the backend directly, bypassing the proxy** — but carry a session cookie and follow redirects
  (`curl -c jar -X POST …/anonSignUp`, then `-b jar`): a request with no account gets a fast `303` to the Continue
  page (`/anonSignUp?url=…`) and never runs the real page. Send the proxy's `Host` / `X-Forwarded-Proto` headers too if
  the app also canonicalizes the host. A fast success on the *followed* request points at the proxy layer; a hang or
  error points at the app/DB.
- **If the request dies inside the database** (e.g. a PostGIS/JIT segfault,
  [#4376](https://github.com/ProjectSidewalk/SidewalkWebpage/issues/4376)), the app only sees a dropped connection — the
  real crash (`server process … was terminated by signal 11`) is written to the **Postgres server log**, not the
  application log. That log lives on the database host under the standard PostgreSQL data-directory layout; ask a running
  server for its exact location with `psql -c 'SHOW log_directory;'` (relative to `SHOW data_directory;`) rather than
  hardcoding a path. Members of the project's UW CSE group have command-line read access to it.

**A `503` the app sent itself.** `Too busy to serve <method> <path>` in the app log, one warning per request, means
the city's query queue was full (`queueSize`) and that request was turned away before it started. During an incident
that is the queue doing its job. Any on an ordinary day mean the limit is too low for that city's busiest moments.

## Backups

UW CSE IT backs up the production database every night. The backups alternate between a full copy of the database's
files (the fastest way to restore everything) and a SQL dump (which can restore a single city or table, and still
works after a Postgres upgrade). Copies are also kept in a different building and periodically archived off site. The
test database is not backed up, and the [persistent media directories](#directories-that-must-survive-a-deploy) are
covered separately.

The details are in the **Backups** section of the README in the private ops repo
([`lab/sidewalk-tools`](https://gitlab.cs.washington.edu/lab/sidewalk-tools)). To restore from a backup, contact UW
CSE IT.

The **Database backups** panel on `/admin/health` is the ongoing check that the nightly job is still running. Point
`SIDEWALK_BACKUP_DIR` (config key `backups.dir`) at the directory the job writes to, on the host that holds it, and
the panel reports the newest file of each kind (SQL dump, file-level copy) by modification time, with its age and size;
it goes yellow or red when either kind stops landing, when a newest file is far smaller than the largest other of its
kind or under 1 GB, or when the directory itself disappears or stops answering. The app only lists that one directory,
so it needs read and search access (`r-x`) to it and nothing more. Left unset, which is right everywhere but
production, the panel says "not configured" rather than raising an alarm.

Size is all it knows about a dump's contents, so it can be wrong both ways. After a switch to a much better compressor
it reads "possibly truncated" until the last larger file is pruned. Failed dumps of over 1 GB read "fresh" once every
good one of their kind has been pruned, after about a week of yellow.

## Runtime configuration contract

At runtime the app is configured almost entirely through **environment variables** (values are injected by the
deployment tooling and, locally, by your `docker-compose.override.yml`). The variable **names** below are already part
of this repo's own config files; the **values** are secrets and live only on the servers / in maintainer-held override
files. Every optional substitution in `conf/` (a `${?…}` reference) is a requirement on the deployment side, which only
learns about one from this table: a new secret has to be plumbed through both this app's config *and* the deployment
tooling, or it will be missing in production. `tools/lint/check-env-contract.mjs` (`make lint`, a blocking CI step)
fails when the names here and the references in `conf/` differ in either direction (every `${?…}`, plus every env var
`conf/logback.xml` reads, since logback has no optional marker), so adding a variable means adding its row.

"Unset" says what the app does when the deployment doesn't pass the variable. "Required" means a prod instance can't
run without it, whether or not it fails fast. The clustering script's own environment (`INTERNAL_API_KEY`,
`SIDEWALK_HTTP_PORT`) is set by the app when it launches the script, so the deployment passes neither.

**Database and identity**

| Variable | Purpose | Unset |
|----------|---------|-------|
| `DATABASE_URL` | JDBC URL of the city's Postgres database | Required; falls back to the dev container's address |
| `DATABASE_USER` | The city's database role, whose default `search_path` selects its schema | Required; falls back to the dev role |
| `DATABASE_PASSWORD` | That role's password | Required; falls back to the dev password |
| `SIDEWALK_CITY_ID` | Which `cityparams.conf` entry this instance is | Required; the app refuses to start |
| `SIDEWALK_LOG_DIR` | Absolute directory for the rolling file log, shared by every city of the stage ([Logs](#logs)) | `logs/` under the app directory, which the next deploy deletes |
| `SIDEWALK_BACKUP_DIR` | Directory the nightly database backups land in, which the Health page checks ([Backups](#backups)) | The Health page's backups panel shows "not configured" |
| `ENV_TYPE` | Stage: `prod`, `test`, or `local`; picks per-stage city params | Required on a deployed stage: `local` silently tells search engines not to index, sends analytics to the test property, and turns off the prod-only AI validation hand-off and SciStarter reporting |

**App secrets**

| Variable | Purpose | Unset |
|----------|---------|-------|
| `SIDEWALK_APPLICATION_SECRET` | Play's application secret (session signing, CSRF tokens) | Required; Play refuses to start in prod mode |
| `SILHOUETTE_SIGNER_KEY` | Signs the authenticator cookie | Required; the app refuses to start |
| `SILHOUETTE_CRYPTER_KEY` | Encrypts the authenticator cookie | Required; the app refuses to start |
| `IMAGE_SIGNING_SECRET` | Signs time-limited image URLs (`/backupImage`, `/cropImage`) | Falls back to the application secret; set it in prod so the two can be rotated independently |
| `INTERNAL_API_KEY` | Bearer token for server-to-server calls (clustering, the AI server's callbacks) | Required; clustering fails and every internal call is refused |
| `SIDEWALK_AI_API_KEY` | Password the AI server checks on each request | Every AI validation and tag suggestion fails |

**Media directories** (the [persistent-directories](#directories-that-must-survive-a-deploy) section says what each holds)

| Variable | Purpose | Unset |
|----------|---------|-------|
| `SIDEWALK_PANO_DIR` | Self-hosted pano store | Required; the app refuses to start in prod mode |
| `SIDEWALK_STORY_MEDIA_DIR` | User-uploaded story media | Required; the app refuses to start in prod mode |
| `SIDEWALK_IMAGES_DIR` | Label crops | Error logged at boot; crops written under the app directory |
| `SIDEWALK_SHARE_IMAGES_DIR` | Cached social-share previews | Error logged at boot; previews written under the app directory |

**Imagery and maps**

| Variable | Purpose | Unset |
|----------|---------|-------|
| `GOOGLE_MAPS_API_KEY` | Browser-side Google Maps key | Required; the app fails when the pano service starts |
| `GOOGLE_MAPS_SERVER_KEY` | Key for the server's own Google requests, which send no Referer (#5647) | Unset or blank falls back to the browser key |
| `GOOGLE_MAPS_SECRET` | URL-signing secret for Street View Static requests | Required; the app fails when the pano service starts |
| `MAPBOX_API_KEY` | The maps still on Mapbox (admin, Across Cities, RouteBuilder, API docs previews, mission-complete) and place search | Required; every page fails to render (it's in the common page data) |
| `MAPILLARY_ACCESS_TOKEN` | Mapillary Graph API token | On a Mapillary city every page fails to render (the common page data builds the imagery token); elsewhere imagery-age polling skips Mapillary |
| `INFRA3D_CLIENT_ID_ZURICH`, `INFRA3D_CLIENT_SECRET_ZURICH` | Zurich's Infra3d OAuth client | Every Zurich page fails to render (the common page data builds the imagery token) |
| `INFRA3D_CLIENT_ID_WINTERTHUR`, `INFRA3D_CLIENT_SECRET_WINTERTHUR` | Winterthur's Infra3d OAuth client | Every Winterthur page fails to render (same) |

**Other integrations**

| Variable | Purpose | Unset |
|----------|---------|-------|
| `GEMINI_API_KEY` | Gemini vision, which analyzes canvas screenshots for the AI controller | Those requests fail |
| `SCISTARTER_API_KEY` | Reports contributions to SciStarter | On prod, every Validate submission by a SciStarter user fails (the key is read before the request is sent) |
| `GA_SERVICE_ACCOUNT_KEY` | Service-account JSON for the Google Analytics reader | Disables the admin traffic reporting |

**Tunables** (defaults in `conf/application.conf`; the deployment passes none of these today)

| Variable | Purpose | Unset |
|----------|---------|-------|
| `RATE_LIMIT_ENABLED` | `false` turns off every rate limit that lacks its own `enabled` flag (sign-in, sign-up, password, anon sign-up, speed limit, crop upload, activity log, …) | On |
| `STREET_IMAGERY_POLL_BATCH_SIZE` | Streets the nightly imagery-age poll checks | 500 |
| `STREET_IMAGERY_POLL_NO_IMAGERY_BATCH_SIZE` | Extra `no_imagery` streets it re-checks for regained imagery | 25 |
| `WALK_PLANNER_PRIORITY_TOLERANCE` | How far below the top priority a neighboring street may be and still be walked next | 0.15 |
| `WALK_PLANNER_TINY_STREET_M` | Streets shorter than this (m) are walked as soon as they're adjacent | 20 |

> The authoritative sources are `conf/application.conf` (+ the stage overlays) in this repo and the deployment
> tooling in the IT ops repo. The ops repo still exports a few names nothing here reads any more; they're harmless.

## What this document intentionally does not cover

To avoid publishing anything that could put the running servers at risk, the following are omitted here and kept in
UW CSE IT's private ops repo: server hostnames and network topology, port assignments, absolute on-server paths, the
internal DNS/Kerberos/authentication tooling, the operator control panel, and the exact new-city provisioning steps.
Maintainers who need those should consult the ops repo or contact UW CSE IT (**sidewalk@cs.uw.edu**).

---

*Provenance: derived from a maintainer's reading of UW CSE IT's internal Project Sidewalk deployment tooling, last
verified on the date at the top of this document. The ops repo is the source of truth and may have changed since;
update this summary and that date if you notice drift.*
