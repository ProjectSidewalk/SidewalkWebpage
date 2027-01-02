# Architecture

A tour of how Project Sidewalk is put together, for contributors getting oriented. For setup see
[`docs/dev-environment.md`](dev-environment.md); for the contribution workflow and coding standards see
[`CONTRIBUTING.md`](../CONTRIBUTING.md). [`CLAUDE.md`](../CLAUDE.md) is the short AI-assistant-facing index of
cross-cutting rules; it points here for the architecture.

## Overview

Project Sidewalk is a web-based crowdsourcing tool for mapping and assessing sidewalk accessibility. Contributors
move through panoramic street imagery and label accessibility features and problems; that data is validated,
aggregated, scored, and served back out through a public API and a set of dashboards.

**Stack:**
- **Backend** — Scala 3.9 + Play Framework 3.0 (Java 21).
- **Database** — Postgres + PostGIS, accessed via Slick (with slick-pg for spatial/JSON types).
- **Frontend** — vanilla JavaScript ES modules, bundled per page by Vite (no transpilation), with no framework:
  native DOM and CSS on the `main.css` design tokens.
- **Dev/runtime** — everything runs in Docker.

## System at a glance

```
Browser (vanilla-JS apps: Explore, Validate, Gallery, Admin, UserDashboard, PSMap)
        │  HTTP
        ▼
Play backend ── routes → Controller → Service → Table (DAO/Slick)
        │                                   │
        │                                   ▼
        │                         Postgres + PostGIS  (one schema per city: sidewalk_<city>;
        │                                              auth in sidewalk_login)
        ▼
External imagery providers (Google Street View / Mapillary / Infra3d / Panoramax / Pannellum)

Out-of-band Python utilities: scripts/label_clustering.py, tools/city/check_streets_for_imagery.py
```

## Backend

### Request flow

The backend follows a consistent layering: **routes → Controller → Service → Table (DAO)**.

- **`conf/routes`** — a single file mapping URLs to controller methods. The public data API lives under
  `/v3/api/...`.
- **`app/controllers/`** — a thin HTTP layer. Controllers parse/validate requests and delegate; they should not
  touch tables directly. Auth-protected actions use **Silhouette** (`app/models/auth/`, `SilhouetteModule`).
  Versioned public-API controllers live in `app/controllers/api/`.
  - **Request bodies.** Play reads and parses a body *before* the action runs, so before any sign-in or key is checked.
    The default limit (`play.http.parser.maxMemoryBuffer`) is 512K. A route that needs more wraps a larger parser so the
    body is read only after that check: `signedInFirst(...)` for a browser route (`/task`, `/validationTask`,
    `/saveImage`, the story and partner-logo uploads), `internalKeyJson(...)` for a server-to-server one
    (`/clusteringResults`, `/ai/submitLabelsOnPano`). `RequestBodyLimitSpec` pins the limits.
  - **Who gets an account.** A public page (`cc.securityService.UserAwareAction`) renders for a visitor with no account
    and makes none (#4643); their first save asks for one (`util.lazyIdentityFetch`, #4442). A page that needs an
    account (`SecuredAction`: Explore, Validate, a public profile) sends such a visitor to the Continue page,
    `GET /anonSignUp`, which makes nothing by being opened: its script sends `POST /anonSignUp` at a person's first
    input (`personInput.js`), so a crawler leaves no account behind (#6145). That input also leaves the
    `sidewalk_person_acted` cookie, on any page, and `GET /anonSignUp` with the cookie makes the account and redirects
    on, so someone already using the site never sees the Continue page. A visitor an anonymous account could not help
    (the page takes a signed-in role, or the city is Infra3D) goes straight to `/signIn`
    (`CustomSecurityService.noAccountHandler`). A fetch with no account gets a 401, never a redirect.
- **`app/service/`** — business logic (e.g. `LabelService`, `ValidationService`, `ExploreService`,
  `AccessScoreService`, `ApiService`). This is where most non-trivial logic belongs.
- **`app/models/`** — Slick table definitions and queries, grouped by domain (`label/`, `validation/`, `mission/`,
  `region/`, `street/`, `route/`, `user/`, `cluster/`, `gallery/`, `api/`, …). Files named `*Table.scala` define
  schema + queries (the DAO pattern).

### Database access

- **`app/models/utils/MyPostgresProfile.scala`** — a custom Slick Postgres profile wiring in PostGIS geometry,
  JSON, and other slick-pg extensions. Spatial query helpers live in `SpatialQueryDefs.scala`.
- **Per-city schemas** — each city is its own schema (`sidewalk_<city>`); they're essentially identical.
  Authentication lives in the shared `sidewalk_login` schema, along with anything that belongs to the account rather
  than to one city: `user_settings` holds choices the user makes (units, service-hours tracking, and project news by
  email, #5864) and `user_account_state` holds what the site records about them (having finished the Explore tutorial,
  and when a password change or Settings' "Sign out of other devices" last signed them out everywhere, #5305). Both
  only get a row once there's something to store (#3720). Per-city stats and privacy flags stay in each city's
  `user_stat` table.
  `sidewalk_user` carries two account dates. `created_at` is the first visit, usually as an anonymous account
  (#5532). `registered_at` is when the account became a real one, with `registered_city_id` the `city-id` of the
  deployment it happened on (#6196). Both stay NULL while it is anonymous. Accounts from before #6196 got these from
  their earliest `SignUp` log row (`tools/one-off/6196-backfill-user-registration.sql`), and stay NULL where there was
  none. A sign-up on the staging deployment records `staging`, while backfilled rows from its schema say `zurich`.
  The schema holds auth to one account per email, one login row per account, and one password per login row
  (#5317), and sign-in, reset, and change-password all reach the password through the account.
- **Validator reliability (#5063)** — `user_stat.validator_reliability` is the weight to give a user's validations,
  refreshed by the nightly user stats job. `UserStatTable.validatorTallies` grades each Agree or Disagree vote against
  the first answer that exists (a training example's, then an admin's vote, then the majority of the other votes) and
  `ValidatorReliability` turns the graded and matched counts into the score. The formula is published on the User
  Stats API docs page, and the admin Data Quality page charts the people's scores from `/adminapi/validatorReliability`.
- **Newsletter email (#5864)** — everyone gets project news unless `user_settings.news_email_opt_out_at` is set, with
  `news_email_opt_out_source` (`NewsEmailOptOutSource`) saying why: Settings, the unsubscribe link, a sign-up box
  turned off or left off, the never-consented backfill, a bounce, or a spam complaint. `news_email_consented_at` is
  when the user ticked the box themselves, the proof of consent EU-style rules ask for; the backfill never overrides
  it. The sign-up box starts checked only in the opt-out-law countries in `news-email-opt-out-countries`, since a
  pre-ticked box isn't consent elsewhere. The unsubscribe link is `/unsubscribe?token=`, the user id signed by
  `NewsEmailTokenService` with the app secret (shared by every city, so a link verifies anywhere); its GET only
  confirms, and its `nocsrf` POST opts out and is what `List-Unsubscribe-Post` points at. Our database is the list of
  record and Amazon SES only sends: Admin → Management exports the send list (`Role.NEWS_EMAIL_ROLES` accounts not
  opted out, each with its unsubscribe link) and imports SES's suppression list afterwards, both through the scripts
  in sidewalk-server-tools (`newsletter.md` there is the runbook). The import writes `bounce` and `complaint` by
  address; a `complaint` replaces any other reason and locks the Settings box, since that address must never be
  mailed again, and a future email-change flow should clear a `bounce`. SES lists an address until someone removes
  it, so every import carries the old bounces again: one older than the user's latest tick of the box is skipped,
  and that user gets mail only once the address is taken off SES's list. Accounts from before the box that first
  signed up in a consent-law country were opted out by `tools/one-off/5864-opt-out-consent-country-signups.sql`,
  stamped at their sign-up time, so ticking the Settings box is their consent. Password resets are never opt-out-able.
- **Newsletter archive (#6083)** — `/newsletter` and `/newsletter/<id>` list the issues in the page shell's sidebar
  with one open beside it. `NewsletterArchiveService` reads them from the newsletter's public S3 bucket
  (`issues/index.json` and `issues/<id>.html`, uploaded by the send script in sidewalk-server-tools), so a new issue
  needs no deploy. Nothing from the bucket is trusted: an issue's HTML is only ever shown in a sandboxed frame
  (`/newsletter/<id>/content`, scripts and forms off; `NewsletterControllerSpec` pins its headers), and each fetch
  has a size cap and a timeout and is cached ten minutes.
- **Which rows count** — never re-type the "deleted / tutorial / excluded user / tutorial street" filters. Slick queries
  start from the named sets (`LabelTable.labels` and its variants, `StreetEdgeTable.streets`, `countedAuditTasks`,
  `completedAuditTasks`, `goodAuditTasks`, `StreetEdgePriorityTable.mappedStreets` and `currentStreets`,
  `LabelValidationTable.votesCast`); raw SQL starts from the matching fragments in
  `app/models/utils/FilteredTables.scala` (#5287), e.g. `FilteredTables.streets()`, or `notTutorialStreet` for a query
  that keeps streets of every status.
- **Headline totals (#6092)** — every page reports the same distance, labels and validations, built from the sets
  above:
  - *Distance* is over open streets minus the tutorial's, always. A street is **mapped** once it has a good audit (a
    high-quality user's, not flagged low-quality, incomplete or stale), which is what `street_edge_priority.priority`
    under 1 records; it is **current** while one of those audits is on today's imagery, so mapped − current is the
    re-audit backlog (`FilteredTables.streetsNeedingReaudit`), on the admin pages and in the regions, streets and
    overallStats APIs alike. Mapped is the distance every page shows, and what "% mapped" and neighborhood completion
    are built on. "Explored" distances (`km_explored`, per-user distance, labeling speed) count effort: any counted
    user's completed audit, once per audit.
  - *Labels* are `labels`: not deleted, not tutorial, not by an excluded user (a user's own pages keep excluded
    users' work).
  - *Validations* are `votesCast` plus `voidedVotesCast`: every vote by a user who counts, including the ones the
    #4842 repair voided, since that work still happened.
  - *AI* — a public label or validation total shows people's work as the number and AI's share beside or under it
    ("+123K by AI"), only when there is one. `common/statAiShare.scala.html` owns that rule, and `statCaption` puts
    it after a caption; `statCaption.js` fills it in on pages whose numbers arrive from the API. The share is
    written short, by `CompactCount` on the server and `compactCount` in JS, which two specs hold to one table. The
    APIs report everything (`total_labels`) plus AI's part (`ai_labels`).
  - One query, `ConfigTable.getCityHeadlineStatsBySchema`, produces a city's totals. The landing page and the
    Leaderboard's city band read one cached copy of it (`ConfigService.getCityHeadlineStats`), and the cross-city
    totals sum it over every city. `HeadlineStatsConsistencySpec` holds the pages and APIs to each other.
- **Cross-city totals** — a number summed over every city (`/v3/api/aggregateStats` and `aggregateStatsByDay`, the
  Leaderboard's community bands, the Admin cross-city contributor count) is complete or it is a failure, never a
  smaller number (#5977). `ConfigService.queryEveryCity` queries two cities at a time; on prod, one city failing fails
  the whole compute (elsewhere, where schemas lag on evolutions, it is skipped with a warning). `SwrCache` then keeps
  serving the last complete value and starts no new compute for five minutes. With nothing cached (a failure, or a
  first compute still running) the API answers `503` with `Retry-After` and the Leaderboard drops its all-cities band.
  The totals refresh hourly, plus a random extra per app so the city apps don't all refresh at once (#5238). A new
  cross-city total goes through `queryEveryCity`; a read that can do without a city (the Admin cross-city pages,
  `/v3/api/cities`) uses `queryEachCity` and recovers per city. The Spotlight's `/cities` scope does the same over its
  own city list, at `CrossCityParallelism` (#6021).
- **Values in raw SQL** — a value from a request goes into a `sql"..."` fragment as `$value`, so Postgres gets it
  separately from the query text; `#$` pastes text in and is only for SQL written in code. Optional filters are
  lists of fragments, combined with `SqlFragments.allOf` or `join` (#2756). `SqlFragments` also holds the bbox tests,
  enum lists (`enumList`), the check a schema name must pass before it's pasted in (`requireSafeIdentifiers`), and
  per-transaction Postgres settings (`withLocalSetting`).
- **Evolutions** — schema changes are Play evolutions: numbered SQL files in `conf/evolutions/default/`, each with
  `# --- !Ups` / `# --- !Downs`, auto-applied at startup to every city schema. Numbers are gapless, a PR's changes go
  in one file, every new table gets `ALTER TABLE <name> OWNER TO sidewalk;` and its full set of constraints, and the
  SQL is written for production scale. The full rules are in [`docs/evolutions.md`](evolutions.md). The dev DB is
  seeded from a dump rather than built up from evolutions; the scripts that do that seeding (and other DB
  lifecycle/maintenance tasks) live in [`db/scripts/`](../db/scripts/README.md).

### Streets, regions, and routes

Regions (neighborhoods) organize the work: a mission is filed under one, the dashboard and LabelMap filter by one,
and `region_completion` reports progress per region. They are **not** a boundary the streets or a route have to stay
inside (#3488). The larger aim behind that, shared with the tiny-segment work (#4717) and the planned mission walks
(#5526), is walks that make sense on the ground: routes that end at intersections rather than at an
arbitrary line, fewer tiny disconnected pieces, and enough of a plan that the tool can show where a walk is going.

- **`street_edge_region` is an assignment, not geometry.** Every street belongs to exactly one region (UNIQUE on
  `street_edge_id`, evolution 338); that is what files a street's missions and credits its completion. Nothing in
  the app relies on the street lying inside the region's polygon, and Explore never reads the polygon at all. The
  assignment does have to agree with the street's status: reveals, hides and the imagery scan find streets by it, so
  anything that refiles a street keeps an open one in a live region and a closed one in a hidden region (#5953).
  Historically the city build cut streets at region borders so the two coincided; the current build heals the short
  pieces those cuts leave (see [`docs/onboarding-a-city.md`](onboarding-a-city.md)), and
  `tools/one-off/4717-consolidate-tiny-streets.sql` applies the same rules to a city built before it, joining the
  short pieces back onto their neighbours. A longer piece cut off at a border is simply two streets. A check
  constraint (evolution 422, #5691) keeps every street that isn't `disabled` at least 1 m long. Disabled streets can
  still be shorter, and queries that read every status (the intersection rebuild, route distances) can meet one, so a
  route must include at least one street that isn't disabled.
- **A street knows every OSM way it lies on, and where (#5741).** `osm_way_street_edge` holds one row per street-way
  pair: the stretch of the street the way covers, the stretch of the way that is (fractions along each line in its own
  direction) and `same_direction`, since OSM's `sidewalk:left` / `:right` follow the way's drawn direction while our
  `street_side` follows our line. `tools/city/osm_lineage.py` matches them by geometry: the street build against the
  ways it fetched, `tools/city/backfill_osm_lineage.py` for a live city against today's OSM (export, match, import, like
  the street gradient). A row with no position still names the way (a city linked before the positions existed, a
  hand-built layer, the Infra3d placeholder `-1`). Readers that need one way per street use the
  `osm_way_street_edge_primary` view: the row flagged `is_primary`, a placed row first, then the one covering most of
  the street, then the lowest id. The flag is stored because ranking on the fly is re-ranked over the whole table under
  a join; statement triggers keep it right under any writer, and `OsmWayStreetEdgeSpec` fails on a flag that disagrees
  with a fresh ranking. Readers that need the way under a point call `osm_way_at_fraction(street_edge_id, fraction)`;
  the Streets and Sidewalk Presence APIs return the whole list. The nightly `osm_way` refresh stores `osm_version` and
  `osm_timestamp`, so a link whose `matched_at` predates the way's last edit is one to re-match (a node move bumps
  neither, so that is a hint, not a guarantee).
- **A route may run through any number of regions.** `route.region_id` is the region the route **starts** in: the
  first street's region, derived by the server on save and re-derived by `RouteTable.updateStats` whenever the
  street list changes, never taken from the client. Listings carry `region_count` beside it, so a route that leaves
  its start region reads "Start region + N more". RouteBuilder's A* runs over the whole city's street graph.
- **A route walk is filed under the start region.** Explore sets the walker's `user_current_region` to it and files
  the walk's mission there, which is also where the walker carries on exploring once the route ends. The streets a
  walk hands out come from the route (`selectTasksInRoute`), not from the region, so no region-scoped query on the
  Explore path applies to a walk: a walk does not ask for the region's live street priorities (the route fixes the
  next street), and `region_completion` is credited street by street, so a border crossing credits both regions.
- **A user's earlier labels are gathered by mission region OR street region.** Explore redraws them on every page
  load (`LabelTable.getLabelsFromUserInRegions`), for the page's region plus every region the current walk runs
  through (`UserRouteTable.getRegionIds`). A label counts when its mission is filed under one of those regions *or*
  its street is: going by the mission alone would hide a route's labels from a later visit to the neighborhood they
  are actually in, and going by the street alone would drop a label placed just across a border from its mission's
  region. It is a UNION of two indexed branches on purpose; an OR across the two joins can't use either index.
- **A street is credited by coverage, not by reaching its end.** Every Explore walk keeps per task the stretches of
  the street its panos covered: 10 m either side of each on-street pano plus the stretch between neighbours under 50 m
  apart (`Task.recordVisit`, on every landing). The server unions each submission into `audit_task.covered_ranges`,
  derives `audited_distance_m` from the total, and completes the task once what is left unseen is at most half the
  street and at most 50 m (`StreetCoverage`, fitted to real walks fleet-wide), never from the client's completed flag.
  The numbers live in `conf/street-coverage.json` because three things must agree on them (#5669): the client ends a
  street by the same rule, the server credits it, and the imagery checker (`tools/city/check_streets_for_imagery.py`)
  keeps a street open only if a walk could finish it. So a regular mission's street ends, credited, once the labeler
  reaches its end having seen enough of it; if the imagery runs out first, it is credited when enough was seen, else
  reported as missing imagery and left unfinished (`StreetProgress`, `StreetSweep`): a hole of more than 50 m is a
  stretch nobody could look at, so the street waits for better imagery. That give-up happens in the forward search,
  which the spacebar and the blue arrow only run where no link leads the route's way. At the end of a street seen too
  little of, a link usually does, back and forth between its last panos, so `StreetProgress` calls that a dead end and
  both take the search there instead (#6096), unless the link a step would take still gets further down the street: the
  search can miss a pano a link reaches. Mid-street they take the search too wherever a link hops further down the
  street than a walked stretch may span (`Task.hopLeavesGap`) and the search can land nearer: Street View links one
  drive's panos straight over another's, and the ground between would go unseen. Every such link is skipped: it has no
  arrow and no minimap crumb, the up key won't take it, and no route stop at or past its pano can be clicked. Walking
  waits until a landing's checks for both have answered (`NavigationService.holdWalkUntil`), so no step is one about to
  be ruled out; the wait ends after a few seconds regardless, so a provider that stops answering strands no one. The
  checker counts no pano further off a street than Explore credits one (`Task.ON_STREET_MAX_DISTANCE_M`; GSV is held
  tighter), so a street it keeps open is one this walk can finish. A report is evidence for the checker, not a verdict
  (#4922); it only stops the neighborhood handing that street back to the labeler who bounced off it
  (`selectANewTaskInARegion`, `reported_no_imagery` on the region task list, #5017), until the street has imagery newer
  than the report. A region down to such streets is skipped by region assignment and sizes no mission
  (`getRegionsWithNothingLeftToPick`, `getUnauditedDistance`), though its progress still reads as unfinished.
  The `?lat&lng` drop-in (#4451) has no route or direction, so there the client credits each pano to whichever
  loaded street it is on, switching tasks as the labeler wanders (`TaskContainer.recordExploreMove`), and the
  server finds the task by user, street and mission, never by the posted id. A street the user already has an
  up-to-date audit of takes no new task, so it is never counted twice; one flagged for re-audit gets one, as in a
  regular mission. Everything downstream reads `audit_task.completed` as usual. `start_offset_m` marks drop-in rows
  and keeps them out of the regular-mission resume paths, though the region task list still returns their coverage
  so a reload redraws a part-walked street. Sessions from before #5733 are credited by a one-off backfill.
- **A street can close on itself (#6112).** A loop ends at the point it starts from, and other streets curl back to
  end beside their start. A pano by that gap is beside both ends, so Explore's walk keeps how far it has got as a
  distance along the street, never as a point to measure again (`Task.getAuditedDistance`). Where the ends are within
  a pano search of each other, a pano has two readings, a whole way round apart. The one the labeler stands on is
  read the short way round from where they last stood (`Task.getDistanceFromStart`). One the walk's search or the
  minimap's route stops find is read from the point searched, and counts only within the search radius of it
  (`Task.placeNear`). The street's end counts only once the walk has come round (`Task.isAtEnd`). Coverage still
  credits the stretch a pano is nearest, so a walk picked up again ignores what the start's pano saw of the end.
- **A neighborhood mission plans its walk on the client (#5526).** Once `/tasks` loads, `TaskContainer` hands the
  region's unwalked streets to `WalkPlanner` (`frontend/js/common/`), stamps each task with its planned position and
  direction, and `nextTask` follows that order the way it follows a route's saved one. It replans when a street is
  given up for lack of imagery and when another labeler's audit changes the priority of a previewed street or which
  streets are in the top priority tier; a replan asked for while a jump is armed waits until the jump lands.
  `WalkPlanLayer` previews the next few streets on the minimap, up to the first jump. The planner is deterministic,
  so a reload resuming the same street replans the same remaining walk. If planning fails, the greedy rule takes over.
  - *Why the client, and what would move it.* The next-street choice was already client-side (the greedy rule), the
    client holds every street with its live priority and gets priority deltas on every task POST, and both consumers
    (the next-street pick and the minimap preview) are on the client, so a server plan would add a table, an
    endpoint and an invalidation story for no consumer. The server's part is the first street of a session and the
    thresholds (`walk-planner.*` in `application.conf`, env-overridable per deployment), which reach the page as its
    `walkPlanner` data. Move the planning itself only for a need a client can't meet: coordinating several labelers
    in one region (reservations, which the planner would consume as excluded streets), a plan that must survive a
    device switch, or a planned route shown outside Explore. `WalkPlanner` has no DOM or map dependency, so such a
    port would be a transcription.

### Media storage

Uploaded media has two homes, chosen by its profile — and neither is the app-local filesystem, which a
multi-instance deployment can't use safely (`sbt clean stage` once deleted production user media that lived under
the app dir, #4925):

- **Small, bounded, admin-curated, globally shared media lives as database rows.** Partner logos (#4516) are the
  model case: re-encoded server-side, hard-capped by a `CHECK (octet_length(...) <= 1048576)` constraint, read by
  every city app from the shared `sidewalk_login` schema, cached in-process and served with immutable cache
  headers. At this size Postgres outperforms a filesystem (the classic crossover is ~256KB — Sears/van Ingen/Gray,
  *To BLOB or Not To BLOB*, 2006), writes are transactional with the owning row, and the bytes ride the existing
  DB backups with no extra provisioning. Full tradeoff record: issue #4516.
- **Unbounded, per-city, user-generated media lives in the persistent media directories** (`MediaDirs`) — story
  photos and audio today. These sit outside the app dir, are validated at boot by `PersistentMediaDirCheck`, and
  need their own provisioning and backup path on every host.

`cropped.image.directory` additionally holds the **label crops** (#4865), cut from the self-hosted panorama store
(`pano.images.directory`, which the nightly panorama-tools scraper fills) by the nightly `CropGenerationActor` via
`CropService`, under `<city-id>/<LabelType>/` (a label whose type is edited has its crop moved to the new type's
directory by `LabelEditService`). They are disposable — delete the store and the next run rebuilds it —
which is why they live beside the app's other derived media rather than in the panorama store, which the app only
reads.

The same directory holds the **basemap** (#5716, #6164), all rebuilt if deleted: each city's tile archives in
`<city-id>/basemap/`, the world archive every city shares in `basemap-world/`, and the `pmtiles` tool in `tools/`.

A pano's `pano_data.width`/`height` never change: Google re-renders pixels, never the frame (measured in
sidewalk-panorama-tools, `reports/2026-08-09-photometa-census.md`). A stored image of another size is a mis-stitched
file, not a resized pano (#5667).

Every label has a `pano_data` row (`label_pano_id_fkey`, #4587), which normally arrives in the label's `pano` block.
Tutorial labels carry no block, because the tutorial's two panos (`tutorial`, `afterWalkTutorial`) are app assets
with fabricated metadata, so their rows (`source = 'tutorial'`) are seeded: by evolution 360 on cities that existed
in August 2026, and by `db/scripts/seed-city-rows.sql` on a city onboarded since (#6036).

Crops are the image Gallery, the landing validation grid and label popups fall back to when live imagery is
unavailable; they are written by the browser's `POST /saveImage` canvas snapshot at labeling time and by the job for
every label that has none (AI submissions, failed uploads, any past city).
`POST /saveImage` stores a snapshot only for the caller's own, existing, non-tutorial label of the declared type,
while that label has no crop, in a city with `config.make_crops` (`CropService.storeExploreSnapshot`). An upload
never replaces a crop: one that needs redoing is deleted, and the job recuts it.
The card surfaces (Gallery, landing grid,
dashboard mistakes, the share preview) fall back one step further for a GSV label with no crop, to a Street View
Static API still requested at 640×427 — Google's 640-px cap at the boxed Explore canvas's aspect — so it is the
boxed labeling frame at a smaller scale and a marker at the label's canvas fraction still lands on the feature (#3095;
asking for 720×480 got a 640×480 still with extra sky and ground). A label placed in immersive mode (#5085) has a frame
of the window's aspect: its snapshot crop keeps that aspect (`CropService.storeExploreSnapshot` normalizes the width
only), and `util.misc.labelMarkerFraction` re-places its marker in the 3:2 still and in the 3:2 box every card
cover-fits its image into. Label popups never use the still: their chain is live pano →
self-hosted backup → crop → "imagery not available". The geometry — `CropSizingRule` (the
swappable, versioned sizing rule) and `CropGeometry` (equirectangular mechanics) — is a port of panorama-tools'
`CropRunner.py`, pinned to it by golden fixtures under `test/resources/crops/`. The two writers put the label in
different places — the snapshot at its canvas fraction, the job's window wherever `CropGeometry.labelPositionInCrop`
says (the centre, unless the window shifted off a pole) — and the files look alike, so **every crop's provenance is a
`label_crop` row** (#2660): which writer, and the label's position as fractions of the image. Each writer records its
row as it writes, the job's reconcile pass classifies any crop found without one (by size, then by the file's age
against the label's, and never on a signal that disagrees with the others), and the six surfaces that draw a marker
on a crop — the Gallery card, the landing validation grid, the dashboard's mistake cards, the popup's crop fallback,
the share preview, the label mini-card (`LabelMiniCard.js`, the AccessScore sheet, photo strip and street panel) — take it from the
row (`crop_marker` in the label payloads), falling back to the canvas fraction only while a crop is unrecorded or the
image on screen is the Street View still. A new crop writer must write that row, and a new surface that marks a crop
must read it. A pano too wide for the viewer's GPU is shown from a downscaled copy, and `/backupImage/:panoId` serves
that in place of the native file without the viewer being able to tell, because it places markers by angle. A backup
is served only when its row holds the pano's dimensions, camera position and heading; camera pitch and roll are
stored but not needed, since the viewer takes the horizon from the image itself (#5174, #5725), and
`PanoDataTable.hasBackupViewerFields` names every copy of that rule. **The viewer decides when one is needed**,
because only it knows the GPU: Pannellum uploads an equirect as two halves, so its limit is `2 x MAX_TEXTURE_SIZE`
and a device advertising 8192 renders a 16384-wide pano — the widest GSV produces — untouched. When a device can't,
it appends `?maxWidth=` and `PanoDisplayCopyService` cuts a copy at that
width on demand, caching it under the crop store (#5256). A phone asks for 8192 whatever its GPU says, because the
native file's decode and textures are more memory than iOS lets a tab have, and it answers by killing the tab (#5561).
For the same reason a requested width is a bound, not a preference: a copy the server can't cut right now (its cut
pool is full, or the cut failed) is a `503` with `Retry-After`, never the native file, and the viewer's own ladder
steps down to a smaller width on that refusal. The ladder stops at once on a WebGL context the browser has lost, which
a GPU driver reset leaves behind and Pannellum reports as a size limit of 0px: no width renders on it, so a smaller
copy would only cost the server a cut. A pano that fails at its last rung, or on a lost context, takes the Pannellum
instance down with it, and the next pano opens a fresh one; a pano whose context died under an instance that was
showing gets that fresh instance itself, once, since the browser may be handing out working contexts again (#5939).
Loads on one viewer run one at a time, and a rung Pannellum never reports on (an image that downloaded but did not
decode) is given up after a watchdog, so one such pano cannot hold the ones behind it. A pool with no room refuses
every width alike, so a foreground load
that meets one gives the label up (`LabelSkipped_NoImagery`, the #4810 path) rather than wait; a prefetch, with
nothing waiting on it, retries once after `Retry-After`. Validate also fetches the backups of the next expired labels into
`PanoImageCache` while the current one is judged, one at a time, and Pannellum loads the held `blob:` URL in place of
the network one, waiting a bounded time for a prefetch still in flight rather than downloading beside it (#5562).

`/backupImage/:panoId/metadata` answers 404 whether the file is missing, the `pano_data` row is missing, or the row
lacks a column Pannellum needs, and the body names which (#5183). The file is checked first, so the common miss costs
no query.

`/backupImage` and `/cropImage` URLs are HMAC-signed for about an hour (`ImageSigningService`), so a page that stays
open longer holds URLs that 403. The client gets a fresh one from the two `/metadata` endpoints: a plain `<img>`
re-signs once after a failed load (`retrySignedImage` in `utilitiesSidewalk.js`), and since Pannellum (Validate, the
popup) retries a failed load itself, its loads re-sign beforehand when the URL is within 10 minutes of its `exp`
(`freshBackupImage`); a client clock running further behind than that still 403s there (#5861).

The app used to precompute that copy for every wide pano nightly, which OOM-killed prod JVMs (#5239) — not because
downscaling is beyond a city stage, but because doing it for a whole store, for copies almost nothing ever displays,
was never worth it. On-demand costs ~105 MB and ~2 s per copy, by letting the JPEG decoder subsample rather than
decoding and rescaling; the trade is pixel-dropping instead of area-averaging, taken deliberately given how rarely
it runs.

Imagery Project Sidewalk shows a copy of — a self-hosted pano or a crop — carries the attribution
`ImageryAttribution` composes (Mapillary contributors are CC BY-SA 4.0), rendered by `PanoAttribution.js` alongside
the source logo `PanoViewerLogo.js` draws: in the label-detail pano box, in Validate's Pannellum fallback, and on
every card that shows a crop — the Gallery card, the landing validation grid, and the dashboard's mistake cards
(`css/components/pano-attribution.css` is the shared look; each host positions the pill). A card that falls back to
the Street View Static API still drops the overlay: Google bakes its own logo and copyright into that image. The
providers' live viewers draw their own pill, and Mapillary's is left inside the SDK's DOM rather than moved into the
control layer, because the SDK patches it in place per image (#5600). That keeps it accurate but, on desktop, under
the transparent control layer, so its links take no pointer clicks (they stay in the tab order); the pano info popover
carries the view-in-Mapillary link. Mobile Validate's control layer is click-through, so taps reach it there. The
image-adjustment filter sits on the mount, so it dims the pill along with the imagery, as it does Google's logo.

If either category outgrows its lane — thousands of files, multi-MB originals, a CDN or on-the-fly transforms in
front — the move is to object storage (S3/MinIO), never the local filesystem.

### Dependency injection & runtime

DI is Guice. The app bootstraps via `app/CustomApplicationLoader.scala`; modules are registered in
`conf/application.conf` and defined in `app/modules/` (`CustomControllerModule`, `ActorModule`, `ExecutorsModule`,
`SilhouetteModule`, and `StartupChecksModule` — the home for boot-time checks that surface deployment-level
misconfiguration, like `PersistentMediaDirCheck`, and for boot-time repairs like `OrphanedJobRunSweep`, which closes
the job runs a previous process died in the middle of, #5236). Custom execution contexts live in `app/executors/`;
background actors in `app/actor/`; HTTP filters in `app/filters/`, registered through `play.filters.enabled`.

**Views** are Twirl templates (`app/views/*.scala.html`).

### Background jobs

Each deployment runs a set of nightly jobs as pekko actors in `app/actor/` — the imagery expiry sweep, the
imagery-age poll and freshness sync, street-priority recalculation, user and funnel stats, the sidewalk presence
rebuild (which re-derives the `sidewalk_presence` table, one verdict per side of each street, from the day's labels,
audits and validator verdicts, #5279/#5285), label clustering (which opens with the intersection rebuild that
re-derives the `intersection` table from the street graph and attributes corner-feature clusters to it, #5095), crop
generation, OSM way refresh, AI validations, and auth-token cleanup. The schedule lives in one place,
`app/actor/ScheduledJobs.scala`: each actor reads its own time from there, staggered across the small hours and
shifted per city by `ConfigService.getOffsetHours` so 50+ deployments don't contend for the same database and
provider quotas.

The imagery-age poll's rotation (`StreetImageryTable.streetsToPoll` and `noImageryStreetsToPoll`) keys on
`street_imagery.polled_at`, which only the poll's `upsertFromPoll` writes (#5403): the labeling harvest bumps
`updated_at` too, so keying on it starved never-polled streets.

Label clustering closes with the **AccessScore Spotlight snapshot** (#5215), which writes `region_access_score`
and `street_access_score` from the clusters that run just built: one row per region per night (kept, so the table is
a score history) and one row per OSM way per region, replaced each run. The landing page and `/cities` read only
those two tables, which is what makes a ranked AccessScore safe to put on a page nobody waits for. Like the
intersection rebuild it records its own run and is recovered rather than propagated, so a clustering success never
stands in for a snapshot nobody wrote. The snapshot's computation is the very value `/v3/api/accessScoreStreets` and
its siblings cache per JVM, so it also seeds that cache (`SwrCache.put`, #5418): on a large city the whole-city
computation takes longer than the reverse proxy allows a request, so a cold cache — after a deploy, or a city nobody
opened in two days — would otherwise cost the first visitor a `502`. When the cache is cold anyway, the full-city
endpoints wait at most 45 s and then answer `503` with `Retry-After: 30` while the computation finishes in the
background; the AccessScore tool retries on that header and says so under its loading icon. `/adminapi/cityScorecards`
does the same for Across Cities (`ConfigService.CrossCityColdWait`, #5432); both pages retry via `FetchWithRetry.js`.

The **basemap refresh** (#5716, #6164) keeps the server's own copies of the maps' OpenStreetMap tiles, so the minimap,
the reports and the full-page maps draw without a map provider. `BasemapService` runs the `pmtiles` tool to copy three
archives (`BasemapArchive`) out of Protomaps' daily world file:

| Archive | Covers | Zooms | Size | Read by |
|---|---|---|---|---|
| City (`basemap-…`) | the regions plus 2 km | all | 3–64 MB | every map |
| Surroundings (`surroundings-…`) | the regions plus 80 km | 7–11 | about 10 MB | full-page maps |
| World (`world-…`) | the whole world | 0–6 | 45 MB, one copy per server | full-page maps |

A full-page map reads all three as one (see `ps-map/` below). The world archive goes in `basemap-world/` beside the
cities' folders: the first city due cuts it, under a `.cutting` marker so cities ticking at the same moment don't each
download it, and the rest find it. A city that can't write there keeps its own copy. No package manager ships the tool,
so the app downloads it itself, pinned to one version and checksum-checked. The nightly tick cuts whichever archive has
not been cut since the latest January, April, July or October 1st, so a failed refresh retries the next night, and a
city missing any archive cuts it within an hour of startup. `BasemapController` serves an archive by range request under
a new name per cut, so browsers can cache it for good. The label fonts and map icons are Protomaps' own, in
`public/vendor/basemap-glyphs/` and `public/vendor/basemap-sprites/`. Admin > Management can rebuild the city's two
archives on demand, say after a region change; the world archive is only rebuilt when due.

The **places refresh** (#5311) keeps the per-city `place` table current from OpenStreetMap: one Overpass query per
run over the city's bounds for every tag in the `PlaceCategory` catalog (schools, health care, libraries, grocery,
transit, parks, community centers, government offices), merged by `PlaceTable.replaceOsmPlaces` so a place keeps its
`place_id` across refreshes, with the containing region and the nearest open street within 250 m computed in SQL as
it lands. It ticks nightly like every job but fetches only when the newest place is more than a week old, or the table
is empty, which is how a city gets its places with nothing done at onboarding; the skipped ticks are recorded too, so
the Health panel can tell "fresh" from "stuck". `/v3/api/places` serves the table (the whole-city read cached with
`SwrCache`, cleared by a refresh), the AccessScore map draws it, and Admin > Management can run the fetch on demand.

Every run is bracketed by `JobRunService.record`, which writes a `background_job_run` row — start, finish, outcome,
and the job's own counts as JSONB (#4928). Without it, a job that silently stops firing is indistinguishable from one
that found nothing to do, since the absence of a log line is not something anyone notices. `/admin/health` renders
the roster, flagging any job that is overdue, failed, interrupted, or has never run. The wrapper is strictly
subordinate to the job: a bookkeeping failure is logged and swallowed, and a job's own failure propagates unchanged.
It also logs each run's outcome and duration, so the log alone can tell a job still working from one that died.

Only the process that opened a run can close it, so a process that dies mid-run (a deploy, a crash) would leave the
row `running` forever; `OrphanedJobRunSweep` closes those at the next boot as `interrupted` (#5236), taking every run
that started before this JVM did. That rule rests on each stage running one process per city schema. A run that hangs
inside a live process is not caught at boot; the Health panel reads it as `abandoned` after 12 hours.

The same page's Fleet table asks every city's public `/health` (#4548), which reports the build's git SHA from
`BuildInfo` and whether the database answers and loads PostGIS, so a release can be watched landing city by city.
Its sibling `/health/memory` (#6022) reports the instance's own memory split: RAM, swap, heap, the non-heap pools,
and the remainder Java can't name. The app reports it itself because nothing else can read it without root.

The two derived tables, `intersection` and `sidewalk_presence`, share one pattern: the derivation is raw SQL held once
in the DAO (`IntersectionTable.derivationSql`, `SidewalkPresenceTable.derivationSql`), the evolution that created the
table — or the latest one to change the derivation, with a real Down that re-derives the old way (388.sql) — carries
a pasted copy for the one-time population of existing cities, the nightly rebuild re-runs the DAO's copy
into a temp table and touches only the rows that changed, and a spec (`IntersectionTableSpec`,
`SidewalkPresenceTableSpec`) runs the evolution's statement and then the rebuild to prove the two copies still agree.

`sidewalk_presence` is read in two places: the public `/v3/api/sidewalkPresence`, and the admin Sidewalks page
(`/admin/sidewalks`, #5724), which maps every face and lists the calls most worth checking. The admin page reads
`/adminapi/sidewalkPresence` instead of the public endpoint, because it also needs per-side curb ramp and
obstacle/surface-problem counts that exist only to flag faces for review and shouldn't become part of the public API.

`street_gradient` (399.sql, #5223; read through `StreetGradientTable`) is per-street too but is not one of these: its
elevations come from rasters the database never sees, so there is no SQL derivation and no nightly rebuild. An offline
script samples a bare-earth elevation model and a db script upserts the CSV, the way the imagery scan feeds
`street_imagery`; new cities get it during onboarding. Staleness is a `geom_md5` comparison the export script makes,
and the one nightly job in this area, `StreetGradientStalenessActor`, only counts it: the served streets with no row
and those sampled on an older geometry, recorded so the Health panel says when a city needs a fill or a top-up
(Admin > Management can recount on demand). See [`street-gradient.md`](street-gradient.md).

A job that both the scheduler and an admin can trigger has exactly one definition of its counts — a `runDetails` on
the job's result type, or next to the actor's `Name` when the result is a bare count — which both call sites pass to
`record`. A details object built from a literal at each call site would let the two shapes drift, and `/admin/health`
charts both triggers as one job (#5044). Jobs with a single call site build theirs inline. `JobRunDetailsSpec` pins
the key names, which readers of `background_job_run.details` are written against.

### The public API (`/v3`)

The `/v3` API is the canonical public surface (handlers in `app/controllers/api/`). Conventions (issue #3871):

- **Query/REST parameters are camelCase** (`minSeverity`, `regionId`, `validationStatus`). `ApiError.parameter`
  names a query param, so it stays camelCase too.
- **All output field names are snake_case** — JSON bodies, GeoJSON `properties`, CSV headers, and
  GeoPackage fields (`label_id`, `region_name`, `city_id`) — one canonical field name across those formats. A
  response DTO declares its fields once, in the `ApiFields` list on its companion (below), and every format is
  built from that list, so a field cannot be named one thing in one format and something else in another. A value
  the JSON nests gets a dotted name (`labels.CurbRamp.count`), which is a nested key in the JSON, a CSV column
  of exactly that name, and a GeoPackage column with each dot turned into an underscore (`labels_CurbRamp_count`),
  since ArcGIS rejects a dot in a column name (#5273).
- **Shapefile is the exception:** its fields stay **camelCase and abbreviated** (`labelId`, `regionName`,
  `neighborhd`, `cameraHdng`). The DBF format hard-truncates field names to 10 chars, so shapefiles can't carry the
  canonical snake_case names regardless of casing; camelCase reclaims the byte the underscore would waste. Shapefile
  is a legacy export being phased out — GeoPackage is the modern GIS export that carries the canonical snake_case names.
- **File downloads** (shapefile, GeoPackage, zipped and single CSVs) are each built in their own folder under
  `api-downloads/` and deleted once streamed; a folder untouched for two hours (its client gave up) is swept on a
  later download (#4133). The folder names are random and the sweep is age-based, so every city started from one
  staged build can share its `api-downloads/` (#5138).
- **One file download per URL at a time.** While a file is being built and streamed, a repeat of the same URL gets a
  429 with `Retry-After`, so an impatient retry can't double minutes of work (#4161). Plain CSV/GeoJSON streams are
  not guarded, since the site's own pages fetch the same URLs in parallel. A `HEAD` request gets the same 429 without
  building anything, which is how the Label Map's download button warns before it starts; the API docs buttons fetch
  the file themselves, so they read the 429 off the download. A built file also carries its uncompressed size in
  `X-File-Size`, for clients showing download progress, since gzip strips `Content-Length`.
- **Streamed downloads** (CSV, GeoJSON, JSON) are sent in blocks of about 64 KB, since gzip compresses each piece
  apart, and start once the first block is ready, so a query the city was too busy to take gets the busy `503`
  (#5238) and not an empty `200`. A `HEAD` runs no query. The in-app map feeds share the same step.
- **Crawlers are kept out by default.** `robots.txt` disallows `/v3/api/`. An endpoint gets an `Allow` line
  (`SeoController.apiAllowLines`) only if a public page turns its answer into text worth finding in a search (#5533).
- v3 is a **preview** surface: breaking changes are made in place rather than minting a new version (precedent: #4223).

**Data structures (DTOs).** The response/filter types live in **`app/models/api/`** (`package models.api`), in
per-domain `*ApiModels.scala` files (`LabelApiModels.scala`, `StreetsApiModels.scala`, …). That is the canonical
home: a `*Table.scala` DAO *produces* its DTOs but never *defines* them (issue #3885). The convention:

- **Naming:** response types are `*ForApi` (`LabelDataForApi`, `UserStatForApi`); parsed query filters are
  `*FiltersForApi` (`RawLabelFiltersForApi`).
- **Streaming:** response DTOs extend `StreamingApiType` (`app/models/api/StreamingApiType.scala`) and implement
  `toJson` / `toCsvRow` inline on the case class, so `BaseApiController`'s `outputJSON`/`outputCSV`/`outputGeoJSON`
  helpers can serialize a stream of them uniformly. Serialization lives *on the DTO*, not as free functions elsewhere.
- **Companion object extends `ApiFields[T]`** and declares `fields`: one ordered list of `field("name")(_.accessor)`
  entries, from which `csvHeader`, `toCsvRow`, and `toJson` are all derived. `csvOnlyFields` adds columns the CSV
  carries but the JSON expresses another way — a geometry the CSV can only summarize as `start_point`/`end_point`,
  say — and `csvFields` can be overridden where the CSV needs an order the JSON doesn't have. `nullWhenEmpty` names
  nested objects the JSON writes as `null` when all their values are null (rawLabels' `ai_label`). A GeoJSON DTO
  puts `toJson(this)` in the Feature's `properties` and passes the geometry separately. A GeoPackage layer
  (`ShapefilesCreatorHelper.GeoPackageLayer`) takes `fields` as its columns, each typed from the field's Scala type
  (`GeoColumnFor`) and holding the field's JSON value.
- **Single-object endpoints** (`overallStats`, `aggregateStats`, `dataset`) return one object rather than a list of
  records, so their CSV lists stats down the page: `ApiModelUtils.toCsvKeyValueRows(toJson)` under `keyValueCsvHeader`,
  keying each row by its dotted path. `BaseApiController.csvDownload` sends any CSV small enough to build in memory.
- **`/v3/api/dataset` describes the city's data as a whole** (#5055): counts, date spans, contributors, clustering,
  license, citation, and the versions in `DatasetVersions`. Each count reads the rows its endpoint serves
  (`apiLabelRows`, `apiStreetRows`, `apiClusterRows`, `apiRegionRows`, the validation and edit queries) and, where the
  endpoint takes a place filter, only those inside the city's map bounds (`MapParams.bounds`): all a request with no
  filter gets. So the two can't drift. `taxonomy` is bumped with any label type or tag change (`DatasetVersionsSpec`
  fails until it is); `labelingProtocol` and `clustering` are checked at each release (`docs/deployment-and-stages.md`).
- **Data snapshots are built from this API, not from the database** (#5054): `tools/snapshot/build_snapshot.py`
  downloads every public city's tables and packs them as GeoParquet and CSV for a DOI, taking its column names from
  the CSV headers and checking its row counts against `/v3/api/dataset`. So a field added to an endpoint reaches the
  next snapshot with no change there. Runbook: [`tools/snapshot/README.md`](../tools/snapshot/README.md).
- **Shared helpers:** reuse `ApiModelUtils` (`escapeCsvField`, `createGeoJsonPointGeometry`, `labelTypeOrdering`,
  `csvCell`, …) rather than re-rolling CSV/GeoJSON logic.
- **Every `/v3` DTO's serialization lives in `models.api`.** There is no shared formats object for API output and no
  API serialization inline in a controller. The `app/formats/json/*Formats.scala` files serve the internal (non-`/v3`)
  endpoints only (issue #3891). They use `Json.reads`/`Json.writes` with snake_case keys, and are hand-written only
  when they do more than rename keys. Add a case to `SnakeCaseReadersSpec`/`SnakeCaseWritersSpec` for each new one.

**Sign-up only converts a guest.** `POST /signUp` creates an account for a signed-out caller, converts a guest session's
account in place, and sends anyone already registered back to their page. `AuthenticationService.transferUser` changes
the role only where it is still `Anonymous`, so a double submit has one winner.

**Requests that change state must be same-origin.** `filters.SameOriginFilter` backs up Play's CSRF token: it refuses
any request other than a GET, HEAD or OPTIONS that the browser marks as started by another origin (`Sec-Fetch-Site`,
else `Origin`). A request with neither header passes (scripts, the auto-labeler, curl), as does any route marked
`+ nocsrf`. So a route that changes state is never a GET, and a page never posts to another city's host.

**Absolute links come from config.** A link that leaves the site (the password-reset email, the unsubscribe links in
the news-email recipients CSV) is built from `ControllerUtils.publicBaseUrl`: the city's
`city-params.landing-page-url.<environment-type>.<city-id>`, or `public-base-url` in local dev. Use it rather than
`absoluteURL()` or `request.host`, which repeat whatever host name the request claimed.

**Internal-key routes need `+ nocsrf`.** Any server-to-server POST authenticated by the internal key
(`ControllerUtils.internalKeyValid`) needs a `+ nocsrf` modifier line above its `conf/routes` entry. Play's CSRF
filter protects every unsafe request carrying an `Authorization` header, and a bearer token is exactly how these
callers authenticate, so without the modifier the request 403s before it reaches the controller. This is invisible in
local testing (a curl without the header 401s the same either way) and cost `/ai/submitLabelsOnPano` a silent outage
(#4806). `internalKeyValid` fails closed on an unset key, so it, not CSRF, is the gate. Existing examples:
`/clusteringResults`, `/ai/submitLabelsOnPano`.

### Neighborhood reports (`/report/neighborhood/:slug`)

A report ties a map, which says where something is, to photos, which show what it is (#3889, #5876): one public,
responsive page per region. Its address is the region's name (`ReportSlug`: lowercased, accents dropped, the id appended
only where two regions share a name), computed from current names rather than stored; an id URL redirects to it. The title, numbers and full street list are server-rendered, so they survive a failed
script; the maps and cards are drawn by `frontend/js/report/`. Its rule is that no number appears without a way to see
the labels it counts, so every count links to those labels through Gallery's `?labelIds=` review list, or to its
filters past that list's cap (`ReportLinks`). It builds no pano, and its maps are MapLibre over the city's PMTiles, so
viewing one costs no billable Google or Mapbox call. A card's image is its crop's thumbnail or a placeholder, never the
Gallery's Street View still.

The report's scores are AccessScore's, and they must agree with what the tool, the Spotlight and the API say about the
same place. `ReportService` reads the city's `getFullCityScores` cache rather than scoring anything itself, and the same
public data backs every figure: the street scores, the label clusters ("locations") and the raw labels, each linked as a
CSV. While that cache is cold after a deploy the page answers 503 with a `Retry-After` rather than an inferred number.
`AccessScoreSpotlight` holds the bars for what gets ranked (`regionQualifies`, `stretchIsRanked`, `stretchScore`), so the
report and the Spotlight can't disagree about them. The page ranks explored street segments, roughly blocks: the unit
AccessScore scores and the map colors, so a section never holds parts its number doesn't describe. Each is named by the
streets at its ends ("between X and Y") and shown beside its whole road's score. Every ranked segment is in the list and
on the map; the lowest `NeighborhoodReport.DetailSize` (10) lead the list, the rest folded, and get a section, and the
fixes take at most one per road.
Important places (#5311) within `ReportPlace.NearMeters` of a segment, by the place's nearest street, are named beside
it, drawn on its maps and on its fix; they change no number, which is #5315's question. Every live map carries its own
"Places" switch in a corner (`ReportPlacesToggle`, #5900) rather than one sidebar switch, since a map of the whole
neighborhood and a map of one block needn't agree; a street section remembers its answer across its map's comings and
goings. A street map carries a second switch, off by default, that lines its labels up along the street (#5888): each
marker moves to the foot of its position on its own edge's centerline, offset a fixed number of screen pixels to the
side `label_point.street_side` (#2886) recorded for it, with markers that would overlap on one side pushed apart along
it. The side is the majority among the cluster's counted labels on that edge (`ReportRules.sideOf`, so the client never
derives it); a location with no side, or at a crossing, stays where it is. It is a way of drawing only (the geometry is
`ReportLabelAlignment`, pure functions; nothing stored or scored changes) and its switch says so, since a line of
markers implies more precision than the data has. A fix's cost is how far the segment's score would rise without that location, computed by re-running `AccessScoreCalculator` over its real inputs;
`ReportEvidence` assigns a location to a block or a crossing exactly as the engine does, including crossing locations
labeled from streets outside the region. The rules live in `models/report/NeighborhoodReport.scala` as pure code.
Reviewers are people: AI votes aren't counted as reviewers, though they do feed the `correct` verdict that leaves a label
out. Photos come from `/cropImage/:type/:id/thumbnail`,
because a page of full-size crops weighs around 100 MB.

`ReportPage` decides when each piece exists, since a region can have fifty streets and a browser about 16 WebGL contexts:
a street's map and cards start as its section nears the viewport, and at most `MAX_LIVE_MAPS` maps live at once, given to
the near sections closest to it. Each `ReportStreetSection` keeps one source of what's lit, whichever side the pointer is
on: hover a Gallery `Card` and its map icon and elevation-profile pin light, with the photo's view wedge drawn, and hover
an icon and its card lights. Under the map sits `AccessScoreElevationProfile`, fed by `stitchProfile`, which joins a
stretch's per-edge `/v3/api/streetGrade` answers end to end. For print, a small SVG sketch stands in for each canvas.
Sidewalk lines are an inference from `/v3/api/sidewalkPresence` and the legend says so.

Below the segment list, a worst-problems map (#5889) puts a dot, in its type's label color, on every location whose
rating (the cluster's median, the one the score uses) is the worst on its type's scale (`ReportRules.worstProblems`).
Unrated types, missing sidewalks above all, have no worst end and stay off it; a note points to the sidebar's sidewalks
switch instead. The per-type counts beside it are its key and its keyboard path, since a canvas dot can't take focus,
and a dot opens its label's Gallery card in a popup. Its places wear the unscored grey disc, since color on that map
means a label type. It prints as the counts alone.

After the fixes, when the region has any, come the community's stories (#4054, #5900): the newest
`ReportService.StoriesListSize` visible stories on labels in the region (`StoryTable.getVisibleForCity` scoped by
region), each as the person chose to be named, with their photo or the label's saved crop (never a Street View still),
leading to the label's card at that story and to the street's section when it has one. They are the human case beside
the engineering one and change no number.

A reader can try their own weights, with the same "Adjust the weights" panel as the AccessScore tool
(`AccessScoreWeightsPanel`, markup in `views/common/accessScoreWeights.scala.html`). Letting go of a slider reloads
the report with the weights in the tool's own `w` and `gs` parameters, and the server scores the whole report under
them: `AccessScoreWeights.reweight` rebuilds every cached street and crossing score from the per-type counts each
row already carries (the same arithmetic as the tool's client-side reweighting, with no database read), and fixes,
card costs and the street order all follow. The page never shows numbers from two weightings at once. Custom weights
must not pass for AccessScore's own, so a stamp stays in the header and in print, and every score links to the tool
under the same weights.

### City reports page (`/reports`)

The city's neighborhood reports in one page (#6041), reached from the Tools menu's Reports item on every device, with
a link back from each report. One row per region in `CityReport` (`models/report/CityReport.scala`, pure code): the
neighborhood report's own score (`NeighborhoodScore.from`, so the row and the report it opens can't disagree), scored
only past AccessScore's completion floor (`AccessScoreSpotlight.MinRegionCompletion`); what lowers it, as each scored
label type's mean signed contribution (`ReportService.contributions`, the report's own), drawn as bars on one scale
for the whole city; and how much to trust it: explored share, reviewed share, latest observation, median imagery year,
labelers and observations per explored distance. The bars show only the types that lower a score, per explored street,
not the score itself: curb ramps, crosswalks and signals raise it and aren't drawn, and slope, which isn't a label type,
lowers some scores without being in them, so the legend says a longer bar doesn't mean a lower score. The scale comes
from the scored rows (`CityReport.barScale`); below the floor the bars are drawn as provisional, from the part explored
so far, shrunk to fit when they pass it, so one barely explored neighborhood can't shrink every scored bar.

`ReportService.cityReport` reads the same `getFullCityScores` cache as the reports. The quality columns come from one
streamed pass over the city's raw labels (`ApiService.getRawLabels`), folded per region into `CoverageTally`, the
same fold `Coverage.from` uses for a single report, and cached stale-while-revalidate (`ReportService.QualityCacheKey`,
fresh an hour, kept twelve). The tally carries the time its pass finished (`CityTallies.countedAt`) and the sidebar
states it, since it can be hours older than the page. Neither pass blocks the page for long: while scores or the tally
are cold, it renders its rows without them and says what it is waiting for, rather than answering 503 as a report
does. A failed tally leaves the quality columns "still counting"; `SwrCache` logs the failure once per attempt.

The header, table and the first neighborhood's profile are server-rendered; `frontend/js/report/` adds the rest. One
`CityReportState` holds the selection, hover, lens, filter and sort, and the map (`CityReportMap`, MapLibre over the
city's PMTiles with the `/regions` polygons, so no billable Google or Mapbox call), the table (`CityReportTable`) and
the profile panel each draw from it. Hovering a shape previews that neighborhood in the panel (a dashed border marks
it, and leaving the map brings the selection back); a click selects it. Only the map previews, so moving down the
table doesn't redraw the panel. The panel never scrolls inside: `pages/reports.js` draws every profile once, hidden,
and holds the panel at the tallest one's height, so a preview never resizes it, and the map stretches to match. On a
desktop screen at least 800px tall, the map and panel stay pinned while the table scrolls under them, so a pick far
down a long table is seen, unless that height would take more than 55% of the window. The table is the keyboard and
screen-reader path to the neighborhoods: each row's name is a button that selects it (a click anywhere else in the row
does too), and an "Open report" pill under it opens its report; on a phone its rows become labeled cards, and its
header row stays as a row of visible sort buttons. What a column, bar or fact means is a short hover on it (the shared
`psTooltip`), not prose on the page. A row's "what lowers the score" sentence is its bar's hover, kept in the cell for a
screen reader and shown under the bar on a phone. The panel answers "compared with what?": each of its bars carries a
tick at the median of the city's scored neighborhoods for that type (`CityReport.typeMedians`, a neighborhood without
the type counting as 0) whose hover says how this one compares, a type common in the city but absent here is drawn at
zero, and the score sits beside the city's median score, which the sidebar's score ramp also marks. The sidebar's
score and explored ramps tick the neighborhood under the pointer (map or table), or else the selected one, and label
each tick where it stands: the neighborhood above the ramp, the median below it. Grade is a cause beside the label
types (`CityReport.GradeKey`, colored `--color-grade-term`): its bar is the mean slope term per explored street, on
the types' scale since it sits in the same pre-sigmoid sum. A hill lowers a score but usually can't be fixed, so both
reports carry an "Include grade" checkbox (where the city has a sampled grade) that reopens the page with `gs=w:0`
(`AccessScoreWeights.NoGrade`), rescoring the published numbers as the neighborhood report's weights already do; a
page without grade says so in a notice, and its links to and from the reports keep it. The city page honors only
that one weight, and points to the AccessScore tool for the rest. The page sits in the same left-sidebar shell as a
neighborhood report (`components/tool-sidebar.css`): the sidebar's head leads with the city (the page's `<h1>`,
`toolHeader`'s `place`) beside the Reports mark, "City Report" as its caption (its `name`), and its body holds the
lens, filter and scoring controls and the map's legend, folding behind the strip's button on a phone. A
neighborhood report's head leads with the neighborhood, echoing its page's `<h1>`, and links back up. Beside the
sidebar, laptop widths (≤1400px) hide the imagery, labelers and density columns, which stay in the panel.
Every sentence, date and distance in a row is written by the server (`CityReportFormat`)
and travels to the client in the page's `#reports-data` JSON, so the panel only lays it out.

### Public label-share surface (`/label/:id`)

A public, account-free share surface (issue #456, `ShareController`) lets a single label be linked externally.
`GET /label/:id` renders a single-label spotlight page — the shared LabelDetail component as the hero plus a
nearby-labels minimap fed by the cheap, bbox-bounded `/v3/api/rawLabels` API (deliberately not LabelMap's
city-wide `/labels/all` layer), beside the card on a desktop and stacked under it at 768px and below — with
server-rendered Open Graph / Twitter Card meta so a pasted link produces a rich preview. `GET /label/:id/image`
serves the preview image — self-hosted, with the label-type marker composited onto the crop (or a Street View still, or
a branded fallback) — cached under `share.image.directory`
(`SIDEWALK_SHARE_IMAGES_DIR`), the same mounted volume as label crops so share links persist across container
recreation; the per-city cache is LRU-bounded so the public, enumerable URL space can't fill the volume. Previews
never expire, so a change to how they are built bumps `ShareImageCache.Generation`: it is in the filename, so a
label's old preview is replaced the next time it is requested (rebuilt, or renamed into place when nothing can be
built any more — an old preview beats the logo), and in the advertised `og:image` URL, so platforms that cache the
card by URL re-fetch. Old files for labels never requested again age out of the LRU cap. To
support the anonymous landing, the `LabelController.getLabelData` read backing the label-detail popup was opened
to anonymous access.

## Frontend

Each major UI is a self-contained app under `frontend/js/`, started from its page's entry in `frontend/js/pages/` and
loaded by the corresponding Twirl view:

- **`explore/`** — the Explore/Audit tool (label accessibility issues on street-view panoramas). The largest app.
  Its immersive mode (#5085, the shared `common/ImmersiveMode.js` + `css/pages/explore/svl-immersive.css`) fills
  the browser window with the pano; the labeling frame it stores with every label, and why, is in
  [`label-latlng-estimation.md`](label-latlng-estimation.md) under "The frame contract". Validate has the same mode
  (#5560, `css/pages/validate/svv-immersive.css`): over the boxed DOM, CSS alone floats the menu column as a dock at
  the bottom-centre and the mission title and progress bar as one pill at the top-centre. Expert Validate stays boxed
  until its edit sections have an immersive placement.
  Explore's URL follows the labeler (#5480, `src/navigation/ExploreUrlSync.js`): on pano and POV changes, at most one
  write per 500 ms with the latest state winning, it is rewritten in place (`replaceState`, never a Back entry) with
  `panoId`, `lat`, `lng`, `heading`, `pitch`, `zoom` and, in immersive mode, `immersive=1` — the same params
  `ExploreController.getSession` reads, so the address bar is always a shareable link to that view. To anyone else the
  URL names a place, not a session: opening it lands in free exploration there (the `?lat&lng` drop-in of #4451),
  never in the sharer's mission or route, so `routeId`, `resumeRoute`, `regionId`, `streetEdgeId` and `placeName`
  are dropped from it once the page is up. To its owner it is still their session: the URL also carries the
  `missionId` it was written from, which the controller honors only when the requesting user owns that mission,
  so a refresh, or one of Explore's own reloads (after an hour idle, on a submit failure), resumes the mission at
  the same pano and view while the id is inert for a recipient. Free exploration writes no id, since the drop-in
  path already resumes the user's own open drop-in mission. Free exploration draws only the provider's link
  arrows, since there is no route to point along, except on a pano with no links at all (providers return some
  reachable panos that way): there `NavArrows` draws a plain arrow each way down the current street, and a click
  searches down the street from where the labeler stands for the next pano that way
  (`StreetSweep.stepAlongStreet`, #5968). It reads the street's whole geometry, not the unwalked remainder the
  mission walk uses, so both directions work wherever the labeler has been. At an end of the street only the arrow
  back down it is drawn, and a viewer that can't search by location gets none. The up and down arrow keys take the
  street arrow nearest the way they step, as they would a link.
  The order in which a neighborhood mission walks its
  streets, the client-side walk planner (#5526), is described under "Streets, regions, and routes" above.
  The Image pill in the chevron menu beside Stuck (#3136, `common/PanoImageAdjustments.js` +
  `PanoImageAdjustmentsPopover.js`) lifts shadows and adjusts brightness/contrast as a CSS `filter` on the pano mount —
  display-only, for the labeler's eyes: the mount is a sibling of every overlay, and crops are cut from the provider's
  raw canvas, so neither the label markers nor the stored imagery carry it. Its panel opens below the pill, clear of
  the pills continuing the row, and to its right in full screen, where the pills form a column. Shadows is a gamma
  curve (an SVG `feComponentTransfer` the model injects on first use) rather than brightness, because the dark
  sidewalks people struggle with sit in otherwise well-exposed scenes and a brightness multiplier clips the sky before
  it opens the shadows. WebKit (Safari and every iOS browser) gets no Shadows row: it drops the whole `filter` when it
  references an SVG filter over a GPU canvas, which would take Brightness and Contrast with it (#5683). Values persist
  in localStorage, shared with Validate, which mounts the same two classes (below).
- **`validate/`** — the Validate tool (confirm/reject others' labels). Which labels it serves, in what order,
  and why: [`docs/validation-queue.md`](validation-queue.md).
  A validator's first missions each carry a training example an admin pinned (#1445), explained by
  `ModalGoldFeedback` when their vote on it isn't Disagree; the queue doc's "Training examples" has the rules,
  and the answer is filed in `gold_example_response`, never as a vote.
  Desktop Validate mounts Explore's image adjustments panel (#5501) from an Image pill in a chevron menu beside the
  hide-label toggle (`validate/panorama/PanoControlMenu.js`), the same arrangement as Explore's beside Stuck.
  The model takes a list of mounts there, `#svv-panorama` and the `#svv-panorama-pannellum` sibling PanoManager
  swaps in when GSV has no imagery, so the filter is already on whichever viewer shows the label. Validate scopes
  the keyboard for the panel in `KeyboardManager`, not through the keyboard lock's `Gate`, and the partial sits outside
  `#svv-application-holder` so the busy state's `pointer-events: none` can't freeze the sliders.
  **A viewer canvas is painted only while it holds the current label's pano at that label's POV**
  (`validate/panorama/PanoManager.js`). The Pannellum fallback is revealed only once its image has loaded (#5206),
  the primary canvas rejoins the layout unpainted after a fallback label (#5453), and on a primary viewer that paints
  during a load (`PanoViewer.PAINTS_DURING_LOAD`: Mapillary, Panoramax) the canvas and marker are hidden for every load
  and revealed by `renderPanoMarker` two animation frames after it sets the label's POV (#5582), capped at 100 ms for
  a background tab, which is also when `LabelContainer` unlocks the tool. The reveal runs even when aiming or drawing
  the marker throws, a marker built while the canvas is hidden is hidden with it, and its pulse starts at the
  reveal. GSV keeps the outgoing pano up during its ~50 ms swap. Mapillary moves
  in Validate and the label popup use `TransitionMode.Instantaneous`; Explore keeps the animated walk.
  **A label whose pano won't load** is passed over by `LabelContainer.#loadPanoForCurrentLabel`, and `setPanorama`'s
  `{panoData, reason}` result says which kind: `'no-imagery'` drops it and asks `/validationTask/moreLabels` for a
  replacement (#4810); `'slow'` (the primary threw `PanoLoadTimeoutError` and there was no usable backup) moves it to
  the end of the queue once, and drops it only if it is slow again (#5581), so the validator waits out at most one
  deadline before seeing another label. After three slow loads in a row with none succeeding, slow labels are dropped
  on their first try and no replacements are requested, so a dead network reaches the imagery modal in minutes
  rather than a quarter of an hour. A failed load during an undo abandons the undo instead (the label is already
  validated, so it must not be deferred or owed): the label undone from is shown again and Back is disabled.
  `PanoManager.create` loads no pano; the first label's `setPanorama` is its only load. A label the payload flags
  `expired` that has a backup skips the primary and goes straight to Pannellum (#5561), trying the primary only if
  the backup fails, so a slow `reason` there comes from that late attempt and a load that never asked the primary is
  `'no-imagery'`. Once a label is on screen, `LabelContainer.#prefetchUpcomingPanos` warms the next two: an expired
  label with a backup has that backup fetched into `PanoImageCache` (#5562), and any other has its pano warmed
  through `PanoViewer.prefetchPano` (Mapillary caches the image's metadata and thumbnail, which is what `moveTo`
  waits on; #5581). Validate and the label popup pass the `linkedPanos: false` pano
  option, so a Mapillary load resolves as soon as the image is set instead of after the linked-pano graph request
  that only Explore's navigation reads. `PanoLoadingStatus` shows "Loading imagery…" over the pano
  (`#svv-pano-loading`, a polite live region in both views, so boxed, immersive and mobile share it): at once when
  the pano area is blank for
  the load (`PanoManager.blanksPanoWhileLoading`, true for a paints-during-load primary or an empty pano area), after
  2 s when the outgoing pano stays up. The screen-reader announcement and the `PanoLoadingStatus_Shown` event always
  wait the 2 s, so neither fires for fast labels. It switches to "Still loading, trying the next label…" when a label
  is deferred. The busy state leaves `aria-busy` off the region that contains that live region, since assistive tech
  may hold a busy subtree's announcements until it clears, and dims the application holder's parts individually so the
  status itself is never under the 60 % opacity; the mission modals are left out of that dim as well, so they keep
  stacking above the status, and the status is not started at all while one of them covers the pano (the next
  mission's first label loads behind "Great job!", whose disabled button is the loading state there). `#svv-panorama-holder` carries the viewer's dark backdrop, so
  the area stays dark while the canvas is hidden for a load.
- **`gallery/`** — browsable, filterable gallery of labels. `?labelIds=1,2,3` puts it in **review-list mode**
  (#5444): the page shows exactly those labels, in that order, as a review queue. The list replaces the filters
  rather than intersecting with them — **no sidebar is rendered at all**, so the grid runs the full width (four
  columns on a desktop, which is why a list page holds 12 cards where the filtered grid holds 9;
  `CardContainer.getCardsPerPage()` is the one place that knows, and `ExpandedView` reads it back rather than
  keeping a copy). What the list has to say about itself sits in one left-aligned line above the grid
  (`.gallery-list-bar`), flush with the first card: a "← Browse all labels" link back to the plain Gallery (a link,
  not a button — it navigates), then the count as a pill ("20 labels in this list", or "18 of 20 labels in this
  list" once some aren't available), then the unavailable-ids disclosure, the over-cap notice and any load error.
  There is deliberately no heading and no review instructions there: the URL is a sharing link as much as a queue.
  `GalleryFilter` is still constructed with `null` for the absent sidebar and reset, because it owns the address
  bar (both `?labelIds=` and the `?labelId=` deep link) and the filter state `CardContainer` reads.
  List mode also skips the quality gates the filtered query applies (contributor quality, the disagree ratio,
  already-loaded ids), since the rater asked for these ids by name. `LabelService.getGalleryLabels` takes the
  branch, `LabelTable.getGalleryLabelsByIdQuery` is the query, and both share the row projection with the filtered
  query. Ids the city doesn't have, or whose imagery is gone with no crop to fall back on, come back in the card
  query's `unavailableLabelIds` and are named on the page, so a short list never reads as a complete one. The list
  is capped at `GalleryController.MaxLabelIds` (500) on both the page request and the card query, and a list that
  hits the cap says on the page how many ids were dropped — a truncated review queue that looked complete would be
  worse than a refused one. A linking page whose list is far over the cap (the Neighborhood Report's pooled items)
  sends only the first 500 ids plus `labelIdsTotal=<n>`, which the notice counts instead, so the URL stays short. The request line for 500 seven-digit ids is ~4 KB, so `application.conf` raises
  `pekko.http.server.parsing.max-uri-length` to 8k (Pekko's 2k default 414'd at about 290 ids). The imagery check
  runs in chunks of `LabelServiceImpl.ImageryCheckChunkSize` so a 500-id list can't open 500 provider lookups at
  once. The page's "labels are sorted randomly" footer is not rendered in list mode: the order is the caller's.
  Admins also get a **"Sort by"** select below the filters (#2705; Random, Newest, Oldest, Most/Least severe, Most
  disputed), carried as `?sort=` and honoured within whatever filters are selected. `GallerySort`
  (`app/models/gallery/`) is the one definition of the options: the view renders the `<select>` from the enum, and
  each value carries both its SQL `ORDER BY` and the same ordering in memory, every one ending on `time_created DESC,
  label_id DESC` (the time so that a tie-broken order really is the "newest first" the page says, since a backfilled
  label can carry an older time than a lower id; the id so that the order is total). A sorted Gallery is a different query
  path from the random one, not a re-ordering of it: the random Gallery runs one query per selected type and shuffles
  the batches together, which cannot produce a global order (the top of each type's ranking, merged, is not the top of
  the union), so `LabelService.getGalleryLabels` runs **one ordered query across every selected type** with no type
  spread and no shuffle. The batch walk (`findValidLabelsForType`) keeps the query's order through the imagery check
  when asked not to randomize (the check hands back crop-backed labels first, and taking the first n of *that* would
  swap a cropped label in for a top-ranked one), and in sorted mode walks past a prefix of dead imagery rather than
  ending on an empty batch, under `LabelServiceImpl.MaxEmptyBatches`, since a fixed order puts the same dead rows at
  the same offsets on every request. Paging works because the client sends the ids it has loaded and the query
  excludes them, so each fetch is the next-ranked unseen labels — and that is only true if what the client holds is
  a prefix of the server's order under the current filters, so `CardContainer` empties its card cache on every sort
  change and on every filter change while sorted (the random Gallery keeps its cache across filter changes, as it
  always has). The client pages by the order cards *arrived* in, never by re-deriving the key from a card's own
  severity or votes: those change under the admin as they vote or edit, and re-sorting on them moved cards between
  pages mid-review. Severity sorts on the raw 1–3 value,
  which is "worst first" for every type since a quality-scale 3 is the worst rating too; unrated and unvalidated
  labels sort last. A sorted order is admin tooling on both the page and the card request (a non-admin's `sort`
  falls back to random; the landing grid's `recent` pool stays open), because in a sorted order the query waives
  the disagree-ratio gate (`disagreeCount < 3 || disagreeCount < agreeCount * 2`) that keeps crowd-rejected labels
  out of the public Gallery: "Most disputed" exists to find exactly those. The contributor-quality gate still
  applies. Filters narrow and the sort orders what is left, so some pairs
  leave the sort nothing to rank (Most disputed over unvalidated labels only; a severity sort over one severity
  level or no rated type); `cardOrder.sortMootReason` names those, and the page keeps the choice but says under the
  select and in the footer that it is showing newest first, rather than greying the option out, which would have to
  snap the sort to Random and rewrite the URL under the admin.
  Sort-by shares the sidebar's marked admin block (`.ps-admin-only`, #6105) with two more admin controls. **"Placed
  by"** (`?source=all|ai|human`, the `LabelSource` enum in `app/models/label/`) narrows the cards to the AI account's
  labels or to people's, by the labeler's role alone, so an AI label a person retyped still counts as the AI's even
  though it loses its AI badge. Anyone's link may carry `source` and is honoured, since it only narrows; only admins
  get the control. **"Include low-quality users"** (`?includeLowQuality=true`) waives the contributor-quality gate
  (`highQuality || correct`), and is honoured for admins only (`GalleryController.honorIncludeLowQuality`), on both
  the page and the card query, since it widens the public Gallery. Both are sent in the `/label/labels` body only when
  non-default, written to the URL only then and never in list mode, left alone by "Clear filters", and a change of
  either empties the card cache and starts over, as a sort change does. Non-default values are logged on the visit
  (`_Source=`, `_LowQuality=true`).
  `?rapidValidation=true` (#6242) is **rapid validation**, in the filtered Gallery and in a review list alike, for
  anyone with the link and with no control of its own: a vote swaps its card for the next one, in the same place, and
  no other card moves. `CardContainer` builds a `RapidValidation` (`gallery/cards/`) only for such a page: the container
  still keeps the cards, the paging and the page render, and the module everything a vote adds. The page then holds only
  labels the viewer can still vote on, as one ordered list (this page, then the cards waiting), and every vote takes
  its card out of it at once; only the drawing waits, for the next image. A
  replacement inherits the voted card's place in the fetch order, because a page turn rebuilds the filtered list from
  that order. With the expanded view open the grid holds still, and closing the view replaces whatever was voted on in
  it. A Disagree or Unsure asks why as usual, and its card stays until the reason is saved or the pop-up dismissed:
  `ValidationMenu.isHeld()` is that one condition, and voting on another card ends it. "Undo last vote" takes back the
  vote cast last, whatever order the server answers in, whether its card has been replaced or is still held; it is off
  until that vote is answered. A card put back, by Undo or by a vote cleared late from the expanded view, gets its place
  from the page as it is then, never from a stored index.
  The voted photo leaves from on top of the card that replaced it (`rapidExits.js`), so nobody waits for it: it flies
  to the count of votes like it, or with `&rapidAnimation=button`, which nothing on the page offers, pours into the
  button pressed. Less motion asked for means neither. `RapidVoteTray` keeps those counts, one per answer, at the
  bottom of the window for as long as the page is open. A vote is counted as its card leaves the list, and shows once
  its photo lands. Pressing a count lists its labels; picking one opens the expanded view on it through
  `ExpandedView.openReviewed()`, which pages through that list instead of the grid's, and a vote changed there moves to
  its new count.
  More labels are fetched, one request at a time, whenever less than a page is waiting, with `votable_only` in the
  `/label/labels` body: the query then leaves out labels the viewer placed or has voted on. A review list doesn't send
  it, and leaves those out in the browser instead, because the server reports every id it doesn't return as unavailable,
  which these are not.
- **`admin-dashboard/`** — the admin dashboard (#4272): one `<PageName>Page.js` per route, started by that page's entry
  in `pages/admin/`. `AdminShell.js` loads on every one of those
  pages (and the user dashboard's) and holds the shared shell behaviors — the "On this page" list and its
  scroll-spy, and keeping a deep link's target in place while sections above it are still loading — plus the shared
  formatting helpers (escaping, numbers, durations, relative times, the standard table markup).
- **`user-dashboard/`** — the user dashboard, settings, leaderboard, and public profiles, plus the admin's view of a user's dashboard (`/admin/user/:username`), whose label popup pages through that user's labels in the order they were added (`ps-map/sequentialLabelNavigator.js`, #6191). Entries in `pages/dashboard/`.
- **`api-docs/`** — the `/api-docs` reference pages: one `<endpoint>Preview.js` per page renders a live sample of
  that endpoint, alongside `apiDocs.js` (shell behavior), `apiTableWrapper.js`, and `apiDocsTheme.js`
  (`ApiDocsTheme.color(token, alpha?)`, the one way preview code reads a CSS color token for Chart.js/Mapbox so
  chart colors follow the design system). Entries in `pages/api-docs/`, one per page plus `layout.js` for the chrome.
- **`access-score/`** — the AccessScore tool (`/accessScore`, #5217): a pure scoring model that re-runs the engine's
  math in the browser (`AccessScoreModel.js`, pinned to the Scala engine through `test/fixtures/accessScoreParity.json`;
  it ingests `/v3/api/accessScoreStreets` and `/v3/api/accessScoreIntersections` and reproduces a street's
  `segment_score`, every intersection's score, and the headline `score` #5095 averages from them — so the map's
  colors are the API's numbers, reweighted live; the one departure is that an unaudited street stays unscored
  rather than borrowing a headline from its crossings),
  the map view (streets and a neighborhood choropleth colored from feature-state, or by grade from the sources' own
  properties (`docs/street-gradient.md`), with a ramp legend beside the zoom buttons, `AccessScoreMapLegend.js`), the
  neighborhood card (`AccessScoreRegionCard.js` over the pure `AccessScoreRegionProfile.js`, #6152: label and value
  pairs rather than model units, with the score's rank, a strip of every scored neighborhood against their median, what
  lowers and raises it most with grade among the drivers, and the share explored; shown on hover and for a ranked row
  under the pointer or keyboard focus, where the neighborhoods not scored yet are listed last), the
  cluster evidence layer
  (`AccessScoreClusterLayer.js`, fed by `/v3/api/labelClusters` — the clusters the engine actually scores, not the
  raw labels), the places layer (`AccessScorePlacesLayer.js`, fed by `/v3/api/places`: one symbol layer per category,
  every category off until a reader ticks it, each marker's disc in the score color of its nearest street — drawn
  per histogram bin, since a symbol's image can't read feature-state, #5311), the street panel
  (`AccessScoreStreetPanel.js`, #5748: what a click on a street or a place opens, a drawer on the map's right that
  says why the street scores what it does in figures, every explanation in words behind an "i" — the block and its
  two crossings drawn in their score colors, the block as its elevation profile where the city has one with the
  problems along it pinned where they are (`AccessScoreElevationProfile` markers), a signed effect bar per label type
  totaled over the block and its scored crossings with grade among them — and backs it with the evidence, one
  `LabelMiniCard` tile per cluster along the block and at each crossing, costliest first, each wearing what that
  cluster costs or earns under the current weights (`AccessScoreModel#clusterTerm`, exact for a per-cluster
  type since the engine scores a cluster from its median rating and tag counts); a row hovered keeps only its type's
  tiles, uncapped, and pressed pins that; a tile lights its dot on the map; a street end with no crossing names the
  street the road continues as, a button that selects it, or says dead end; a crossing's dot, hovered or focused, lights that crossing's clusters and opens the crossing card
  (`AccessScoreCrossingCard.js`: a small inset map of the intersection, built once and recentered, never a Street
  View pano, with the crossing's clusters on it, the corner types' effects and the crops of its costliest clusters as
  pictures only, the votable tiles being just below), and pressed flies the map to the crossing; the street panel is
  a view inside the panel's frame (`AccessScorePanelShell.js`, #6152: showing and hiding, the close button, Escape,
  focus, the `Panel`/`PanelClose` logs, and one view at a time, a new view releasing the old without a close), and
  the frame owns the map's right padding as the drawer owns the left and the dock the bottom, each
  through `ps-map/mapPadding.js`, which keeps the padding the map is heading for so no owner eases to another's
  half-way value or cuts short a fly-to; the
  dock folds to its bar when it opens from closed, and a place's panel is its nearest street's headed by the place; a
  neighborhood's panel (`AccessScoreRegionPanel.js`, #6152) is the frame's other view, filled from
  `AccessScoreRegionProfile.js`: the score with its rank and the median, steps to the neighbors in rank, what drives
  the score with the median neighborhood's effect as a tick on each bar (a type scored once per street, such as
  NoSidewalk, notes the share of explored street length on streets where it was reported, each counted whole, in
  place of a cluster count: `AccessScoreModel.regionConditionShares`, rolled up once at load, #6225), its
  lowest-scoring streets, photos and grade facts; a street there opens the street panel in the streets unit and the
  street panel's neighborhood name comes back, `main.js`'s `select()` being the one entry point, so the views
  replace one another without the frame closing in between), the clusters' shared cache (`AccessScoreClusterFeed.js`:
  a region's `/v3/api/labelClusters` feed and the `/label/id` JSON behind each picture, fetched once for the panel and
  the photo strip), the cluster sheet (`AccessScoreClusterSheet.js`: every label in a clicked cluster at once, as crop
  cards, the sheet as many cards wide as the cluster has up to the window's width, and tied to its dot as LabelMap's
  card is to its label through the shared `ps-map/labelSpotlight.js`: a beacon on the dot, the camera parking it in the
  free gutter beside the sheet, between the drawers, and a tail from sheet to dot, with prev and next arrows that tour
  the clusters on the map through the same `ps-map/nearbyLabelNavigator.js` LabelMap's card uses, nearest unvisited
  next and the trail back), the weights sidebar, URL state, and the insights band along the bottom of the map (`AccessScoreDock.js`
  coordinating four hand-rolled HTML views — the score histogram, which doubles as the legend and takes a
  drag-and-keyboard brush; what's here, a per-type cluster count split by rating and pooled over streets and
  intersections (`AccessScoreWhatsHere.js`); the rank list, which ranks whichever unit is in force — every neighborhood
  above the completion floor, or, in the streets unit, the 20 best-scoring streets with a toggle to the 20 worst
  (`AccessScoreModel#rankedStreets`, #5223) — and which steps out of the band above 1100px, the other three panels
  closing over its column, while a city mapped as one neighborhood is in the neighborhoods unit (#5419); and a photo
  strip of label crops from the scope's neighborhood feed, ranked worst first with confirmed labels ahead of unchecked
  ones (`AccessScorePhotoStrip.js`) — the first three subclasses of `AccessScoreChart.js`;
  the whole city is the population, a brush emphasizes in the overview views, narrows what's here and dims the
  map, and a selection marks the overview views, scopes what's here and the photos, and fades the rest of the
  map). An optional dark basemap (`?dark=1`, or the sidebar toggle, which is a live `map.setStyle` followed by a
  `remount()` of the map view and the cluster layer on `style.load`) reads the ramp in its dark stepping
  (`--color-score-ramp-dark-*`, passed per call as `{ mode: 'dark' }`) with a second chrome palette; the band, the
  panel and the popups stay light and keep the light ramp. The shared score ramp is `common/scoreRamp.js`.
- **`AccessScoreSpotlight.js`** — the AccessScore Spotlight (#5215), a standalone module that the
  landing page and `/cities` both mount: the highest- and lowest-scoring neighborhoods, or streets, as two ranked
  lists whose bars are painted by `common/scoreRamp.js`. It reads one feed, `/v3/api/accessScoreSpotlight`, which
  answers from the nightly snapshot tables; nothing is fetched until the visitor's first interaction, and the
  section hides itself when the city has nothing ranked. A city mapped as one neighborhood has no neighborhood ranking
  to give, so that unit is dropped in favor of its street list — unless no street is ranked either, where the one score
  is still better than an empty section — and the unit switch is only drawn when both units have something to show.
  Hovering or focusing a row lights that neighborhood on the landing choropleth — or that city's circle on `/cities` —
  through the same `hover` feature-state the maps' own pointer handlers use, and the map never moves. The completion
  floor below which a neighborhood is not ranked is the backend's `min_region_completion`, the same number the
  AccessScore tool hatches by.
- **`ps-map/`** — the shared full-page map (`createPSMap`) behind LabelMap, the admin Map tab, Access Score,
  `/label/<id>`, Home, `/cities`, About, the API docs' cities map and the dashboard's contribution map: MapLibre GL on
  our own tiles (#6164), so none costs a Mapbox map load. `BasemapStyle.js` builds the style from Protomaps' own layer
  list (`@protomaps/basemaps`), in grays from the `main.css` tokens so the data is the only color, or in the package's
  dark flavor (darker water) on Access Score, with place names in the UI language. `BasemapArchives.js` lets one source
  read the three archives as one map: a tile comes from the most detailed archive that has it, and one that none has is
  answered as missing, which MapLibre fills by stretching the nearest zoomed-out tile. `/cityMapParams` (`basemap`)
  hands the page the archive URLs; with none yet, the map is a plain background under the data layers. Bounds are plain
  `[[west, south], [east, north]]` arrays (`common/geoBounds.js`), which both libraries take. *Still on Mapbox:* the
  admin maps other than the Map tab, Across Cities, the dashboard's cross-city map, RouteBuilder, the API docs' preview
  maps, Explore's mission-complete map, and LabelMap's place search (Mapbox Search JS, which only needs a map object to
  fly). On the public Label Map and the admin Map tab, admins get a marked `.ps-admin-only` block in the filter sidebar
  (#6105): "Placed by", "Include low-quality users", and, on the admin tab only, "Not validated by an admin" (only that
  tab's feed says whether an admin validated a label). Unlike Gallery, the map filters by source in the browser, on the
  feed's `ai_generated` (the labeler's role): the sidebar's `data-label-source` carries the current `LabelSource`, the
  default, and each value's `aiPlaced`, so the frontend declares no source names. `?source=` is read by the server for
  anyone, logged on `Visit_LabelMap`, and written back by `MapSidebarUrlSync` only when it isn't the default; the
  low-quality toggle never goes in the URL. Downloads can't be narrowed by source, so a non-default source shows the
  download panel's partial-filter caveat, and the low-quality toggle drops `highQualityUserOnly` from the file.
- **The Label Map has two views** (#6150), Labels and Progress, switched in the sidebar and held in `?view=`. The
  backend owns what a view is: `LabelMapView` names them, their default street rows and the zoom those defaults are
  drawn from, and the sidebar carries that to the browser (`data-map-view`, `data-map-views`). It also owns what
  "explored" means: `/regions/completionRates` gives each neighborhood's `needs_exploring` (streets are left, past
  a few meters' tolerance for the stubs every street network has) and `explored_percent` (the whole percent to show:
  100 exactly when nothing is left, at most 99 otherwise), so the list, the card, the tooltip and the map's labels
  cannot disagree about a neighborhood, and no page rounds or decides "done" for itself. The same feed counts a
  second way, by the same rule: `current_imagery_distance_m`, `current_imagery_percent` and
  `needs_current_imagery` leave out the explored streets whose imagery has since been replaced
  (`outdated_distance_m`, a part of `completed_distance_m`), so the browser never subtracts one from the other.
  `ps-map/LabelMapViews.js` coordinates: in Progress it hides the label layers and their filters (the filters keep
  their state, and stay out of the URL while hidden), holds the label feed (`ViewportLabelLoader.setPaused`; a page
  that opens on Progress requests no labels at all), and shades each neighborhood on a continuous ramp, labeled
  with its name over its percent (`ps-map/regionLabels.js`). The label hangs on `label_point`, which
  `/regions/completionRates` sends with each neighborhood: the point inside it furthest from its boundary (PostGIS
  `ST_MaximumInscribedCircle`, cached for a day), since a centroid lands on the edge of a concave neighborhood and
  the label reads as the neighbor's. A bare percent sits under every named label, so a crowded map, or a name too
  long for two lines, falls back to the percent alone; the basemap's own neighborhood and point-of-interest names
  are hidden while the view shows. The sidebar lists the neighborhoods that most need help as buttons, which is the
  keyboard's way to everything a click on a polygon does: those with streets left, least covered first, each a
  name, a bar and a percent. Over the list sits one choice, "Show progress for": two radios, "All explored
  streets" (the default) and "Streets on current imagery" (kept in `?current=1`). The second counts by the second
  measure (`RegionMeasure` in `ps-map/regionProgress.js`: `'explored'` or `'current'`), and `LabelMapViews` hands
  that to the shading, the map's labels, the legend's title, the list's ranking and the tooltip at once, so no
  two of them count differently. The list always follows the choice, with one kind of row: an explored
  neighborhood with streets on older imagery is listed only under the second option. Where every neighborhood is
  explored the first option's list is empty and says so, with a link to the second ("See where newer imagery is
  waiting"). The legend only explains the colors. The words are plain on purpose: a reader is never told a street is "outdated" or needs a "re-audit" here, only
  what each measure means, by an "i" button beside "Explored" and beside "current imagery", each saying how it
  differs from the other (`ps-map/measureInfo.js`, the site's
  `data-ps-tooltip-pinnable` tooltip, so hover, focus, a press and a tap all reach it). The list is sized for a
  city of a hundred
  neighborhoods: five rows, then "Show all" opens the rest in a box about ten rows tall that scrolls, and a city
  with more than fifteen neighborhoods gets a "Find a neighborhood" field that looks any of them up by name, case
  and accents aside, including the ones with nothing left, which the ranked list leaves out. The shading is for
  comparing neighborhoods across the city; zooming in hands the map over to the streets (`HANDOFF_ZOOM` in
  `ps-map/regionProgress.js`): the fill thins to a faint tint, the labels fade out, the outlines stay, and the
  streets carry what is left in the Streets rows' own colors, with the legend thinning in step and saying so. In
  both views a click on an empty part of a neighborhood opens `RegionCard`, and hovering one shows a small tooltip
  after a pause. The card draws two bars on one scale, "Explored" and "On current imagery", each with its percent
  and its distance over the neighborhood's whole length ("26% · 25.4 / 97.6 mi", in the city's units), so the
  two read against the same total. The card is the same whatever "Show progress for" says: it shows both counts,
  so it has nothing to swap. Each bar is followed by what it leaves to do, so the two kinds of work never read
  as one: under "Explored", the length nobody has explored yet ("48.3 km not explored yet"); under "On current
  imagery", a callout on imagery age (`ps-map/regionImageryAge.js`): "**Newer imagery (up to 2026)** is available
  for 43.6 km of explored streets." Its length is the streets needing a re-audit (`streetsNeedingReaudit`, as
  `outdated_distance_m` counts them), so it is exactly what the two bars differ by. It gives a length, not a
  percent, since a third percent beside the bars' would invite subtracting them; and only the latest year of the
  newest imagery, never the years the streets were explored on: streets left off years apart, and any one such
  year or range misleads for some mix of them. The card asks for it when it opens (`/regions/:regionId/imageryAge`,
  `RegionTable.imageryAge`, cached an hour per region), and the backend decides the state: `unexplored` (no
  callout), `current` (green: every explored street is on the newest imagery, by the same tolerance that makes a
  region done), or `behind`. It has two buttons side by side, Explore and "View report", always in that order,
  and what is left to explore says which is filled (`cardActions`): Explore while streets are left, the
  Neighborhood Report once every street is explored. Under them a line says that Explore opens the newest
  imagery, in a city whose imagery source the backend lists as doing so (`PanoSource.exploreOpensNewest`: Google,
  whose nearest-pano search answers with its current pano; the other sources pick by score or distance). Where
  the card offers Explore in such a city and streets are behind, the imagery callout ends "Explore again to see
  what's changed." in place of that line. A phone
  gets a note where Explore would be, and the report as its one button. The report's address comes with the
  neighborhood on `/regions/completionRates` (`report_url`, from `ReportLinks`), so the frontend assembles no
  report URL. Labels and streets are drawn above the neighborhoods and own the pointer wherever they are
  (`layersAtPoint`), which is what keeps the tooltip out of the way of reading labels. Street rows
  start as the view's defaults and are drawn only from the view's zoom up while untouched; the first change to a
  row, or a `streets=` link, is a choice and is drawn at every zoom. In the Progress view `?regionId=` (the selected
  neighborhood) and `?current=1` complete the link; in the Labels view `regionId` keeps its older meaning, a
  neighborhood to frame, and every neighborhood is counted by what is explored.
- **The Explore minimap is its own map, not `ps-map/`** (#5429): MapLibre GL over the city archive (#5716), so a city on
  Mapillary or Panoramax imagery loads no Google JavaScript on Explore, and the minimap talks to no third party. Three
  rules keep it that way. *The library is named in exactly one file*, `explore/navigation/Minimap.js`; the peg, label
  icons, crumbs, flags and `Task`'s street lines reach the map through its methods (`addMarker`, `setStreetLines`,
  `project`, `getZoom`, `getBounds`, `setBasemapVisible`) in plain `{lat, lng}` and DOM elements, and the map object is
  never handed out. *The basemap is code*, `MinimapBasemapStyle.js`: a sparse style (land, water, rivers, parks,
  buildings, roads, and road and water names in the UI language where OSM has one) built from the `main.css` tokens,
  written for the Protomaps schema, and reviewed like any other change. *Missing tiles degrade, never break*:
  `Minimap.create` resolves when the style is ready, not when tiles arrive, so streets, markers and fog draw over a
  blank background, as they do for a city with no archive yet. *No map degrades too*: MapLibre needs WebGL2 and throws
  without it, so `create` never rejects; a minimap that can't be built says so in its place and draws nothing,
  `isAvailable()` turns false for the overlays drawn to its scale, and the rest of Explore starts (`Minimap_Unavailable`
  is logged). What Project Sidewalk itself draws on the map (street-line encodings, fog, cone) is `MinimapStyle.js`. The
  mission-complete map on the same page is still Mapbox, so Explore loads both libraries.
- **`common/`** — modules shared across bundles: `pano-viewer/` (an abstraction over the GSV / Mapillary / Infra3d /
  Panoramax / Pannellum imagery providers), `label-detail/` (label popups), and various utilities. The popup's pano viewer is
  built for the first label shown, never for a visit that opens none: Google bills every `StreetViewPanorama`
  constructed, hidden or not, and most visits to a hosting page never open a label (#5128). Only the free library
  download is scheduled early (`PanoViewer.preloadLibrary`). Deferring the build moves that cost to the first open,
  where the user is watching, so the card covers the wait with `.label-detail__pano-loading` until imagery paints.
  The build also waits for a person's first input on the page (`personInput.js`: a mouse move, a press, a touch or a
  key, never a scroll), so a crawler loading a label's link (`/label/:id`, `?labelId=`) costs nothing (#6161). Until
  then the card shows the label's saved crop, or a "Show imagery" button when it has none (about 1.5% of labels on
  live imagery, 2026-12). A key press counts once the key is back up, so Esc closing the card first builds nothing.
  Each mouse/pen press on the pano holder captures the pointer, so a drag ends wherever it is let go
  (`test/e2e/label-card-drag.spec.js`): Infra3D only hears a release on its own canvas, and a disabled button over
  the imagery would swallow `mouseup` (#5295, #5294).
  The card mounts the same image adjustments panel as Explore and Validate, on the same saved settings (#6248). Its
  filter goes on three elements, `PopupPanoManager.adjustableImagery()`: a mount inside each viewer's canvas, and the
  saved crop. The label markers are children of the canvases, so a filter there would recolor them; and since the
  mounts exist before any viewer does, adjusting never builds one. The panel sits inside the card's markup, because a
  modal `<dialog>` makes everything outside it inert, and opens just below the Image pill, as on Validate, following
  the pill when the card or the page scrolls. While it is open it has the keyboard to itself, so an
  arrow key never pages the card. The Image pill sits beside Hide Label; `LabelDetail` measures the row and moves it to
  the top-right corner, then down to its icon, only where the wording or the "k of N" counter leaves no room.
  Infra3d's access token is minted server-side (`PanoDataService.getInfra3dToken`: an hour-long Cognito token, cached
  until it nears expiry), stamped into the page once, and renewed in place by `Infra3dViewer` through
  `GET /imageryAccessToken` five minutes before it expires, since the SDK has no refresh flow of its own. Failures
  inside a viewer that no return value carries reach the logs through `PanoViewer._fireDiagnostic`
  (`docs/logged-events.md`). A GSV search by location is held to its radius on our side: Google's `radius` is only a
  hint and has answered a 25 m query with a photosphere in another state (#5114), so `GsvViewer` treats a reply
  beyond `PanoViewer.SEARCH_RADIUS_M` exactly like `ZERO_RESULTS`. Mapillary and Panoramax search a square box of
  that half-width, so their corners reach about 35 m; Infra3d checks the radius in `findPanoNear` but not yet in
  `setLocation`.
  A Mapillary pano has two positions: its structure-from-motion one (`computed_geometry`, mapillary-js's `lngLat`) and
  its raw GPS fix (`geometry`, `originalLngLat`). Either can be wrong. On Rio Linda's street 397 the SfM positions
  bowed 50 m off a straight street while the GPS stayed within 5 m. Under tall buildings it is usually the GPS that
  bounces (#6055). `getPosition()`, `pano_data` and so label positions keep the SfM one (the resume point and a feedback
  comment's lat/lng record the walk position, below), and
  `getRawPosition()`, `findPanoNear` and `lookupPanoPosition` also report the raw fix. A search candidate is still
  ranked at its SfM position: ranked by the nearer of the two, a GPS fix lagging along the street won panos the walk
  then stood on tens of meters further on, and three Juneau streets lost their imagery. Explore's walk stands where
  the street says:
  `Task.walkPosition` keeps the SfM position while it is within `Task.ON_STREET_MAX_DISTANCE_M` of the street,
  else uses the raw fix if that is, else keeps the SfM one. `PanoManager.getPosition()` applies it for the street
  being walked, so the sweep, street credit, compass, arrows, peg and minimap all agree. `check_streets_for_imagery.py`
  ports the same rule (`walk_position`). Mapillary's search box filters on the raw fix, so a pano whose fix lands
  outside the box is never found, whatever its SfM position.
  `PanoViewer.setPano` types its rejections, because callers decide from them whether to give up on what needed the
  pano: `NoImageryError` means the provider no longer has it, `PanoLoadTimeoutError` means it didn't load in time or
  the network failed and the provider didn't say it is gone, and anything else is a failure on a pano the provider
  still has. `MapillaryViewer` holds only `moveTo` to its 12 s deadline, gives the linked-pano wait its own 4 s one
  that degrades to no links, and classifies a failure with one Graph API read of the image, capped at 3 s (#5581):
  only a 404 or Graph's "does not exist" error (code 100, subcode 33) makes it `NoImageryError`, since that verdict
  drops a Validate label, and a check that can't be made makes it `PanoLoadTimeoutError` whatever the SDK said, since
  offline or rate-limited the SDK fails fast rather than timing out. A move the SDK cancels for a newer one is
  rethrown unclassified. A viewer whose SDK draws the incoming pano before `setPano` resolves declares
  `static PAINTS_DURING_LOAD = true` (#5582). `setPov` returns nothing to wait on (MapillaryJS 4.1.2's `setCenter` and
  `setFieldOfView` return `undefined`), so a caller that must not show the old heading waits animation frames instead,
  as Validate's reveal does.

### Modules and the build

Every first-party file is an **ES module** (#4467): it `import`s what it needs and `export`s what others use, so
the imports decide load order, not a hand-kept list. No page keeps a shared registry object: each module is handed
what it works with as constructor arguments, wired in the page's `Main.js` (#5648). The page's facts travel as one
frozen config (`ExploreConfig`, `ValidateConfig`) and its elements as one UI object, page data first and collaborators
last. What is built first announces and what is built later subscribes in its own constructor (`Tracker.onFlush`,
`TaskContainer.onCurrentTaskChanged`, `NavigationService.onMoved`, …); `Main` wires only policy that spans modules,
such as what a pop-up stops. Anything that can be switched off is a `common/Gate`, held by name (a modal, the
tutorial, a move in flight) and open only once every holder has let go. Explore's `walking` gate is the exception: it
holds only policy, and a move in flight or just landed is `NavigationService.canWalk()`'s to add (#5765).
Explore's walking is three modules (#5766): `NavigationService` makes moves, `StreetSweep` searches a street for the
next pano (and decides what finding none means), and `StreetProgress` ends streets on each landing (`onLanded`, which
runs before `onMoved`) and makes the jump to the next one.
`window.svl` and `window.svv` are only console and e2e handles, returned by each page's `Main.start()`.
`util` is the object `common/utilities.js` exports; a file
that reads `util.misc`, `util.math`, `util.url` or `util.pano` imports the file that adds it (`utilitiesSidewalk.js`,
`utilitiesMath.js`, `urlQuery.js`, `pano-viewer/panoUtilities.js`). Third-party libraries are npm dependencies a module
`import`s like any other (mapbox-gl through `common/mapboxgl.js` and the full-page maps' maplibre-gl through
`common/maplibregl.js`, each of which sets up its worker), so Vite bundles each page with the libraries it reaches and
tree-shakes what it can (#5734). The imagery viewers `import()` theirs on demand
through `common/pano-viewer/sdk/`, so a city's visitors download only its own provider's SDK.
[`upgrading-libraries.md`](upgrading-libraries.md) says how to bump one and what to watch.

**One entry per page** lives in `frontend/js/pages/` (`pages/explore.js`, `pages/admin/overview.js`, …): it imports
the page's code and runs its start-up. **Vite** (`vite.config.mjs`, Rolldown underneath) builds every file in that
folder to `public/build/js/<same path>.js`, minified, with code that several pages share split into
`public/build/js/chunks/` so a visitor downloads it once; a new page is just a new file there.
A view loads its entry with `<script type="module" src='@assets.path("build/js/<page>.js")'>`, after `pages/main.js`, which
`main.scala.html` loads on every page (shared helpers, app manager, navbar, auth dialog). Because a bundled module can't
be templated and runs only after the page is parsed, a view hands its entry the server's values on that tag as
`data-*` attributes (`id="page-entry"`) or, for the tools' larger sets, in a `<script type="application/json"
id="page-data">` block the entry parses. That block holds session scalars only (user, language, imagery source,
keys, Validate's filters): the mission or task a tool opens on is fetched by the entry (`common/pageSession.js`) from
`POST /validationTask/mission` or `GET /explore/session`, the latter with the page's own query string, so a copy of
the page the browser cached can never show labels the user already judged, and the first mission arrives in the same
shape as the next one (#5650). The tool pages also answer `Cache-Control: no-store` for the same reason.

The sources live in `frontend/`, outside `public/`, because Play serves everything under `public/`: only the bundles
ship (their sourcemaps carry the JS sources for the browser's debugger). **Stylesheets go through the same build**
(#5651): a module `import`s the stylesheet it depends on (`Toast.js` imports `toast.css`, a page's entry imports the
page's own sheet), and Vite writes them to `public/build/css/`, split by chunk, so a component several pages share is
one file they all load. Which files a page needs is only known after the build, so the build writes `manifest.json`
(Vite's [backend integration](https://vite.dev/guide/backend-integration)) and a view emits its tags with
`@ViteAssets.stylesheets("<entry>")` (`app/views/ViteAssets.scala`), which links the imported chunks' sheets before
the page's own, and a shared sheet before a chunk's own, so a page's rules come last. A page inside a layout that
links an entry of its own (the admin and user dashboards, the API docs) names it as `alreadyLinked = "<shell entry>"`,
so nothing is linked twice. A `url()` in a source stylesheet is the file's root-absolute path under `public/`
(`url("/images/icons/x.svg")`), which the build turns into the served `/assets/` URL. No Vite dev server: `npm start`
runs `npm run watch` (`tools/dev/watch-assets.mjs`, `vite build --watch` plus a restart when a page entry is added or
removed), so a save rebuilds into `public/build/` for `sbt run` to serve. Everything under `public/build/` is generated and
git-ignored. The third-party assets served as files rather than bundled are the basemap's glyphs and icons under
`public/vendor/basemap-glyphs/` and `public/vendor/basemap-sprites/`, which MapLibre fetches by URL pattern.

First-party assets split by type: `frontend/js/` is JavaScript-only, `frontend/css/` holds all styles, and media
lives in `public/images/`, `public/audio/`, and `public/videos/`. Within `frontend/css/`, files are organized by what
they are (#5030): `main.css` and `fonts.css` at the root (tokens and `.ps-*` primitives), `css/components/` for
anything more than one page uses (one component per file — the `page-shell.css` sidebar + content + TOC template,
`kpi.css`, `tables.css`, `label-detail.css`, `toast.css`, …), and `css/pages/` for everything page-specific (a single
file per page, or a subdir for a multi-file page family such as `pages/explore/` or `pages/api-docs/`). A page's
stylesheet is imported only by that page's modules, every stylesheet is imported by something, a page's class prefix
(`ud-`, `ac-`, `svl-`, …) is defined only in that page's stylesheet(s), and a view that loads an entry's JS asks for
that entry's styles — `tools/lint/check-css-layout.mjs` (`make lint-css-layout`) enforces all four. Directories and CSS
files are kebab-case; JS files use Airbnb casing (PascalCase for class files, camelCase otherwise). See
[`style-guide.md`](style-guide.md) for the full layout and naming conventions.

**Assets are named by logical path, never by URL** (#4893). A Twirl template asks for one with `assets.path("…")`,
which resolves to the content-fingerprinted copy a staged build serves under a year-long `immutable` cache; a
hardcoded `/assets/…` string gets the one-hour default instead. JS can't call `assets.path`, so the app publishes the
answers: `build.sbt` names the asset families JS draws from (`assetManifestPrefixes`) and generates an inventory of
them, `AssetManifestService` resolves each through `AssetsFinder` at startup, and `main.scala.html` stamps the
resulting `{logical path → md5}` map onto every page as `window.assetDigests` — ahead of `utilities.js`, since the
tool bundles resolve icon URLs in module-level constants at script-eval time. Frontend code then writes
`util.assetPath('images/icons/openhand.cur')`, building the whole path inside one template literal when part of it
varies. Under dev `sbt run` nothing is fingerprinted, so the stamp is empty and every lookup falls back to the plain
`/assets/<path>`. Neither half of a mistake fails at runtime, so `tools/lint/check-asset-paths.mjs`
(`make lint-asset-paths`, a blocking CI step) is the gate: no hardcoded `/assets/` URLs under `frontend/js/`, every
`util.assetPath` argument names a real file in a manifest family, and no code edits an element's resolved `src` as a
string. Full caching contract: [`deployment-and-stages.md`](deployment-and-stages.md) → "Asset caching".

**Styling comes from the design-system tokens in `main.css` `:root`** — color ramps (`--color-*`), composite type
tokens (`--text-*`, complete `font` shorthands that bake in the tool-UI zoom factor `--ui-scale`), spacing, radii,
shadows, motion, and z-index layers — plus the component primitives `.button`, `.ps-input`, `.ps-select`, and
`.ps-table`. They mirror the "Design System Tokens" Figma; the rules for using them are in
[`style-guide.md`](style-guide.md). One coupling worth knowing: **`css/components/page-shell.css` is the shell
(`.page-*` classes) that the API docs, the admin dashboard, the user dashboard, and the labeling guide all build on**
for the sidebar + content + TOC layout and the base type, so a change there reaches all four;
`css/pages/api-docs/api-docs.css` holds only the docs' own components (`.preview-*`, `.map-toolbar`, status messages).

**Mobile detection has exactly one definition:** `ControllerUtils.isMobile`, a server-side User-Agent check that
decides which UI a request is served (mobile visitors get `/mobileLanding`, the mobile Validate page at `/mobile`,
and the shared auth pages; other pages redirect them). The shared layout stamps that verdict on every page as
`<html data-mobile-device>`, and client code reads it back through `util.isMobile()` — never re-sniff the UA in JS,
or client and server can disagree about which UI variant is running. Where the real question is touch-vs-hover
capability rather than "which variant is this page", use a media query (`pointer: coarse`) instead. The device
regex in the funnel-stats SQL classifies *stored* analytics rows by recorded OS name; it is analytics-only, never a
product gate. (The longer-term direction — responsive pages replacing the UA fork entirely — is
[#4875](https://github.com/ProjectSidewalk/SidewalkWebpage/issues/4875).)

## Internationalization

Two separate i18n systems:

1. **Backend** (server-rendered) — Play message files `conf/messages.<lang>`, referenced in Twirl with
   `@Messages("key")`.
2. **Frontend** (client-side) — JSON under `public/locales/<lang>/` (e.g. `common.json`), referenced with
   `i18next.t('key')` or, preferably, `data-i18n="ns:key"` in HTML.

Supported languages: en, es, de, nl, zh-TW, pt-BR, fr, plus regional English variants en-US and en-NZ.

## Configuration & deployment

- `conf/application.conf` is the base; environment overlays are `application.local.conf`, `application.staging.conf`,
  `application.test.conf`. Local dev runs with `application.local.conf`.
- Per-city settings live in `conf/cityparams.conf`, selected via the `SIDEWALK_CITY_ID` env var.
- Every city's app shares one Postgres connection limit, so cities set to `true` under `city-params.low-traffic`
  start with the smaller pool in `db-pool.low-traffic` (`modules.CityDbPool`).
- At most 200 queries wait for a connection (`queueSize`). One more is refused at once (a
  `RejectedExecutionException`), whether it came from a page, a nightly job, or a write made after the reply, so an
  overloaded city stops working through a backlog for visitors the proxy has already timed out. The request behind a
  refused query gets a `503` with `Retry-After` (`CustomErrorHandler`). Explore sends a save again on a `503`: the
  save is one transaction, so none of it was stored.
- Every query is cancelled after 300 s (`connectionInitSql`), so a pile-up of slow queries clears itself. Whole-table
  work in a nightly job or an admin tool, and the streamed API downloads, lift the limit with
  `SqlFragments.withoutTimeLimit`; a page's own query never does.
- Secrets/keys (Mapbox, Google Maps, Gemini, Mapillary, Infra3d, Silhouette signer/crypter, DB credentials) come
  from environment variables; local values live in a `docker-compose.override.yml`.

For how these configs map to hosted **stages** (test / staging / prod), how a branch or tag deploys to each, and the
production runtime shape, see [`docs/deployment-and-stages.md`](deployment-and-stages.md).

## Scripts and tools

A script lives where its caller is: [`scripts/`](../scripts/README.md) holds only what the running app shells out
to (`label_clustering.py`, bundled into the staged package by `build.sbt`), [`tools/`](../tools/README.md) holds
what a person or CI runs, sorted by caller (`lint/`, `dev/`, `city/`, `snapshot/`, `validation_queue/`, and the
unmaintained `one-off/` and `experiments/`), and [`db/scripts/`](../db/scripts/README.md) holds what runs inside
the DB container.

`label_clustering.py` is invoked **in-band** (`ClusterService.runMultiUserClustering` shells out to it per region
during admin-triggered `/runClustering` and the nightly `ClusteringActor` run), so the deployed app must be able to
find and run it: `scripts/` is bundled into the staged package via `Universal / mappings` in `build.sbt`,
`ClusterService` resolves the script against the app root rather than the process working directory (a staged app
runs from the stage dir, not the repo root), and its `requirements.txt` deps must be installed into the `python3.12`
the app invokes (the deploy does that).

Their pure logic is unit-tested under [`test/python/`](../test/python) (`pytest`, coverage gated at 100%, a blocking
CI check). See
[`docs/testing-and-ci.md`](testing-and-ci.md).

## Label types

Every label type (CurbRamp, NoCurbRamp, Obstacle, SurfaceProblem, Crosswalk, Signal, NoSidewalk, Other, …) has a
canonical color and icon set. The source of truth is the **`/v3/api/labelTypes`** endpoint; in frontend code use
`util.misc.getLabelColors(labelType)` rather than hardcoding hex values. See [`CLAUDE.md`](../CLAUDE.md) for the
canonical color table and icon locations.

Each type carries two independent domain facts, both published by that endpoint:

- **access impact** (`AccessImpact`, `access_impact`) — `problem` (a barrier), `feature` (something
  that helps), or `neutral` (Occlusion and Other). This drives framing and copy.
- **rating scale** (`RatingScale`, `rating_scale`) — `quality` (1 is good, 3 is bad), `severity`
  (1 is low, 3 is high), or `unrated` for a type whose labels never carry a 1–3 rating. Anything that *reads* a
  label's severity branches on this.

Neither derives from the other: Other is `neutral` but rated on the severity scale, NoSidewalk is a `problem` that
is unrated, and Signal is a `feature` that is unrated. Source both rather than hand-writing a list of type names —
`util.misc.isPositiveLabelType` is `rating_scale === 'quality'`, not an access-impact check.

`main.scala.html` stamps this whole table onto every page as `window.labelTypes` (like `window.assetDigests`), and
`utilitiesSidewalk.js` builds every frontend label-type list, colour and rating flag from it. The stamp is
required: `utilitiesSidewalk.js` reads it when it loads, so a page without it fails at once.

The canned **validation reasons** ride the same way (#5475). `ValidationReason` (`app/models/validation/`) is the
enum behind the `validation_reason` Postgres type and holds the catalog of which reasons each label type offers for
a Disagree and an Unsure vote, in menu order; `main.scala.html` stamps it as `window.validationReasons`, and
`frontend/js/common/validationReasons.js` is the one frontend reader. Validate's menus, the label detail card and the
Gallery cards all render their reasons from it, with each reason's text and tooltip in the locale files under its id
(`common:validation-reason.<id>`), so the stamp stays language-free. On the label card and the Gallery cards the
question is asked by the reason pop-up (`ReasonPopover.js`, mobile Validate's notched panel generalised): it hangs
off whichever control cast the vote once the server has it, offers the reasons as `ReasonChips` (whose "Other…"
turns into a text field and Save in place, for a typed reason), and leaves on a pick or a save, Escape, its close
control, a click outside (unless "Other…" holds unsaved words), or the next vote, never on mouse-leave. It shows in
the top layer but sits inside the host's `<dialog>` when there is one, since a modal (the LabelMap card) leaves
everything outside it inert. Unsaved words win over a vote landing on another card, which then isn't asked about. They
move with their own vote from Disagree to Unsure and back, still unsaved, return with the question when changing or
clearing it fails, and go once it is an Agree or cleared. There is no separate way back: the next
Disagree or Unsure asks again (clicking the standing vote clears it, so a second click recasts it). The card's comment
box holds still while the pop-up is up, then behaves as it does for an Agree: shut over a saved reason, open with the
vote's prompt after a dismissal.
A pick is stored as the validator's comment on the label with the id in
`validation_task_comment.reason` beside the text; the label card's comment feed carries that id back so a revisit
marks the chosen chip and a canned reason renders in the reader's language rather than the writer's. Ids are
semantic (`driveway`, `not-pedestrian-path`), so a reason offered on two types is one reason, and the enum is what
the backend checks a submitted id against: a reason the user's standing vote on that label doesn't take is refused
on the label-card endpoint (checked on a locked vote row, so a vote change in flight can't slip a reason under the
new vote), and dropped, with the vote and text kept, on the Validate batch. Changing a vote from a card keeps the
validator's typed words, which describe the label rather than the vote, under the new vote, and archives a canned
reason the new vote doesn't offer; clearing a vote, or Validate's redo (an undo and a fresh vote), still takes the
comment with it.

### Label cards

A **label card** explains one label type, one tag, or one Validate reason: a title, a one-line headline, the rule a
labeler applies, links to the standards that rule cites, a drawing, and three example photos (a few cards have none),
each with its credit (#6125). There is one per label type, and one for most tags and reasons; each file lists the ones
without a card. Cards are content, kept as data, not code:

- **Text** lives in `conf/label-cards/<LabelType>.json`, one file per label type, holding the type's own card, its
  tag cards (`tags`), its reason cards (`reasons`), and the tags and reasons it knowingly leaves without a card
  (`tags_without_card`, `reasons_without_card`, so a gap is written down rather than overlooked). The English text
  is kept verbatim, not in `conf/messages`, whose `MessageFormat` drops every apostrophe that isn't doubled. Each
  photo carries its own `credit` line, `short_credit`, `source_url`, and, where the source names them, `author`,
  `license` and `license_url`. `short_credit` is the name a card credits the photo by on its one small credit line:
  the author, shortened to the name they go by (`Oregon DOT`, `Payton Chung`), or `Google Street View` for our own
  crops, which `LabelCardCatalogSpec` holds them to.
- **Images** live under `public/images/label-cards/<LabelType>/<folder>/`: `drawing.svg` and `1.webp` to `3.webp`.
  The folder is `type`, `tag-<slug>` or `reason-<id>`. Paths are derived from label type, kind and key and never
  stored in the JSON, so a card can't point at another card's files.
- **The key** is label type + tag name (the `tag` table's spelling), never `tag_id`, which differs between
  databases. The **slug** rule has one definition, `LabelCardCatalog.slug`: lowercase, every run of anything but a
  letter or digit becomes one `-` (`debris / pooled water` → `debris-pooled-water`). No frontend code builds these
  paths; it gets URLs from the API.

`LabelCardCatalog` (`app/models/label/LabelCard.scala`) parses the nine files on first use, through
`JsonResource` like `PanoScoring`. **`GET /v3/api/labelCards`** serves every label-type card, the card of each tag
the current city offers (`LabelService.getTagsForCurrentCity`, joined on label type + tag name), and every reason
card, as a flat `label_cards` list. Image URLs are the plain `/assets/...` paths, like `icon_url`, so a consumer can
store one across deploys. Each card has a `language`: the text is English today, and the API returns the best text
it has, saying which language it is in, rather than leaving a reader of another language with nothing. A tag card
written before its tag exists is marked `awaiting_tag` and served once an evolution adds the tag. Each card's
`credits_url` is its section of the labeling guide's **Photo Credits** page (`/labelingGuide/photoCredits`, anchor
`LabelCard.creditsAnchor`, e.g. `#CurbRamp-tag-narrow`), which lists every card photo's full credit, source and
license, for every card rather than the city's, so a card's link lands wherever the card was seen.

Three specs hold it together. `LabelCardCatalogSpec` checks every file loads, every reason a type offers in
`ValidationReason.catalog` has a card or is listed without one, every image a card implies exists and no stray file
does, the drawings are plain SVG, and every photo that isn't one of our Street View crops has a row in
[`docs/image-credits.md`](image-credits.md). `LabelCardDbSpec` checks every row in `tag` has a card or is listed
without one, and fails when an `awaiting_tag` card's tag exists. `LabelCardsApiSpec` pins the endpoint's contract.

**Adding or editing a card:** edit the JSON (and the images, at the same paths); a new photo from outside our own Street
View crops also needs its row in `docs/image-credits.md`, with the same credit line. `LabelCardCatalogSpec` pins the
number of cards and a few strings of card text (and `LabelCardsApiSpec` the CurbRamp `narrow` card), so a new card or a
copy edit to one of those updates the spec in the same change. Photos are WebP, quality 80, at most 720 px on the long
edge, never upscaled. An evolution that adds or renames a tag updates these files in the same change.

**On the page** (`frontend/js/common/label-card/`), three pieces any tool can reuse:

- `LabelCardStore` fetches the endpoint once, at idle after the tool has started, and looks a card up by label type,
  tag or reason. A card shows only when its `language` matches the page's on the primary subtag (`en-US` pages show
  `en` cards); the page passes the languages cards exist in (`LabelCardCatalog.Language`, Explore's
  `labelCardLanguages`), so a page in any other language never fetches and every control keeps the hover it had
  before. A failed fetch does the same.
- `labelCardHtml(card, {keyChar, showStandards, size})` builds the card's markup (`css/components/label-card.css`):
  escaped throughout, only http(s) links (and the credits page's site path), every image with its size so the card
  doesn't grow as images arrive. The photo credit is one line in the smallest type at the foot, beside the standards
  (#6148): "Photos: Famartin, Google Street View · Credits", the photos' short credits with Google Street View last,
  and Credits linking to `credits_url`. The card names Google and each photographer beside the
  imagery, without letting the credit outweigh the lesson; the full credits are on the Photo Credits page. `size: 'compact'` is a card about half the area, for a host short on room: title, key,
  drawing, two photos, headline and credit, with a "More" `<details>` that widens the card to full size and adds the
  third photo, the rule and the standards.
- `attachLabelCard(trigger, card, {keyChar, placement, dock, size, delayMs, log})` hands that markup to psTooltip as an
  **interactive** card (`data-ps-tooltip-interactive`: it takes the pointer, Alt+Up moves focus into it, a touch
  long-press opens it; see `psTooltip.js`'s header and [accessibility](accessibility.md#tool-uis-explore-and-validate))
  and turns its open, close and link events into the `LabelCard_*` log rows ([logged events](logged-events.md)).

Explore uses them on the context menu's tag buttons (docked just above the tag list, or below or beside it
where there is no room, so a card doesn't get in the way of the other tags) and on the ribbon's label-type buttons and Other-menu entries. Both get the compact card; the
ribbon's opens after a 700 ms rest (`data-ps-tooltip-delay`) rather than the usual 250 ms: the pointer mostly crosses the ribbon on
its way to a click, and the card opens over the pano about to be labeled (#6148). A tag or type without a card keeps its old hover: the
example screenshot for a tag, the shortcut-key tooltip for a type.

**Translations and country variants** (not read by anything yet): a file beside the base one, such as
`CurbRamp.es.json` or `CurbRamp.new-zealand.json`, overriding text fields per card, keyed the same way. See
[`docs/internationalization.md`](internationalization.md).

## Seasonal logos

During a few windows a year the logo wears a decoration (#6185): a Santa hat Dec 1–25, with a sleigh for a sidewalk
on Dec 24–25 and a purple sidewalk on Dec 3 (International Day of Persons with Disabilities); a party hat Dec 26–Jan 2,
carrying the new year's digits on the loading icon (one file per year) but not in the navbar, where the hat is about
4px wide (one file for every year, #6200); a lantern from Lunar New Year's eve to its third day; a sprout in bloom
Apr 20–22 (Earth Day); the Disability Pride colours Jul 20–26; a witch hat Oct 15–31. `models.utils.SeasonalTheme`
holds the table and picks the season from the server's date, so the page renders already decorated and no client
clock is involved. That date is today in `seasonal-logos.time-zone` (US Pacific by default, where the team is, rather
than the container's UTC), so a city far from that zone, in Europe or Taiwan say, can switch a day early or late; an
invalid value falls back to the default with a logged warning. The Lunar New Year
dates and the party-hat years are listed through 2031 and need extending before then.

- **Where it shows.** The navbar logo (`common/navbar.scala.html`) and the loading icon
  (`common/loadingLogo.scala.html`, the one partial that every full-page loader, pano-loading notice and map loading
  card uses, so no page picks a season itself). The auth pages, error page, favicon, share images and JSON-LD stay
  plain. Cities whose `city-params.logo-img` is not the standard `sidewalk-logo.png` keep their own logo all year (`SeasonalTheme.forLogo`).
- **The art.** `public/images/seasonal/` is generated, not drawn by hand: `Seasonal/src/build_web_assets.py` in the
  SidewalkDesign repo writes it from the locked designs there. Navbar files are the horizontal logo padded by 37 units
  on top for the hats, and 20 on the left and 12 below for the Christmas Eve sleigh runner (#6200). `main.css` undoes
  every pad with a negative margin, so the image's margin box is the plain logo's and the wordmark doesn't move; the
  38px bar leaves 4.5px above the logo, so navbar-size hats are scaled to paint no higher than that. The generator
  never deletes a file it stops writing: remove one by hand (`SeasonalThemeSpec` fails until you do), and
  `seasonal-logo.spec.js` fails if any navbar file paints outside its own viewBox. The loading
  icon is an SVG with CSS keyframes (#6195), translated from the After Effects comp's Lottie export by
  `Seasonal/src/gen_loader.py`: a 1 s loop of the wheel turning, the arm pushing and the sidewalk filling in. There is
  a plain one (`images/loader.svg`) and one per season (`images/seasonal/loader-<id>.svg`) built from the same art as
  that season's navbar logo, colours, hat, sleigh, sprout, Pride fan and lantern included. Each holds still under
  `prefers-reduced-motion` (an SVG shown as an `<img>` still honours the OS setting). Its box leaves room above the
  rider for a hat, so `main.css` draws it at 115.6% of the loader slot and shifts it up and left; text above the icon
  is spaced by that overhang (`--loader-overhang`). Validate's pano-loading notice is near black, so the icon sits on a
  white chip there. The Lunar New Year
  navbar file is the one navbar logo that moves: its lantern sways from the pole, with the same reduced-motion rule.
- **QA and off switch.** `?season=<id>` (`christmas`, `christmas-eve`, `idpd`, `new-year`, `lunar-new-year`,
  `earth-day`, `disability-pride`, `halloween`, or `none`) overrides the date on any page but the landing page, which
  redirects its query string away. `seasonal-logos.enabled = false` in config turns the feature off.

## Where to go next

- [`docs/dev-environment.md`](dev-environment.md) — get it running locally.
- [`docs/deployment-and-stages.md`](deployment-and-stages.md) — hosted stages, branch/tag → stage deploys, prod runtime shape.
- [`CONTRIBUTING.md`](../CONTRIBUTING.md) — workflow, coding standards, i18n, testing.
- [`docs/testing-and-ci.md`](testing-and-ci.md) — testing strategy and CI.
- [`docs/evolutions.md`](evolutions.md) — the rules for writing a schema change.
- [`CLAUDE.md`](../CLAUDE.md) — the short index of cross-cutting rules used as AI-assistant context.
