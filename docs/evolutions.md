# Database evolutions

Schema changes are **Play evolutions**: numbered SQL files in `conf/evolutions/default/`, each with a `# --- !Ups`
and a `# --- !Downs` section. They apply automatically when the app next starts or serves a page (`autoApply` and
`autoApplyDowns` are both on), to every city schema in turn. This page is the full set of rules for writing one;
[`docs/architecture.md`](architecture.md) has the one-paragraph summary and
[`docs/deployment-and-stages.md`](deployment-and-stages.md) covers what happens to evolutions on deploy and rollback.

Run `make lint-evolutions` before pushing. It is the static check CI enforces: a semicolon inside a `--` comment
(Play splits statements on every `;`, comments included, and then executes the orphaned text) and missing
`!Ups`/`!Downs` markers.

## Numbering

**Numbers must be gapless.** Play's evolutions reader walks 1, 2, 3, … and stops at the first missing file, so a file
that skips ahead of a number an in-flight PR "owns" is silently never read: the app boots fine and the evolution just
doesn't apply. Always take exactly `highest-on-your-branch + 1` and resolve a collision with another in-flight PR at
merge time.

**One evolution file per PR.** All of a PR's schema changes go in a single file, even when they land in separate
commits or feel like separate concerns. Until the PR merges nothing has shipped, so fold later changes into the
existing file rather than minting the next number, which also collides faster with other in-flight PRs.

**Renumbering after a merge from `develop`.** In-flight PRs claim numbers concurrently, so a merge routinely lands
someone else's file on the number yours is using. Renumber yours (never theirs; theirs has shipped):

1. `git mv conf/evolutions/default/<old>.sql conf/evolutions/default/<new>.sql`, where `<new>` is one past the highest
   number now in the directory. Grep the repo for the old number and update every reference: evolution comments, the
   PR description, planning docs, and the branch's own commit messages if you're rewriting them.
2. Load any page. The local DB needs no manual cleanup: Play stores each applied evolution's `revert_script` in
   `<schema>.play_evolutions`, so when develop's file lands on the id yours was applied under, the hash mismatch makes
   it run *your* saved downs and then develop's ups, followed by your new number's ups. This is silent, and it means
   **your Down has to actually work**: a broken one fails here and leaves the row in `applying_down`, which is the
   state behind Play's "inconsistent state" error and does need hand-fixing.

## Downs have to work: CI rolls them back

Rolling back a release deploys an older tag, and every city then runs the Downs of each newer evolution on its own
(see [deployment-and-stages.md](deployment-and-stages.md) → "Rolling back a release"). So `backend-tests` checks every
evolution newer than the last release tag (`EvolutionsRoundTripSpec`, #5839), on the seeded test city plus a copy of
it, so each Down and Up also runs where `sidewalk_login` has already moved, as in cities 2 to 54. It fails when:

- a Down or an Up errors, in either city, one evolution at a time or all of them in one batch;
- Downs then Ups don't come back to the same schema and data (sequence ids and dates/times aside, since a re-run Up
  rewrites them);
- Ups then Downs don't come back to the same schema and data (only sequence ids aside);
- a Down changes nothing at all.

A Down that deliberately doesn't undo everything — keeps an enum value Postgres can't drop (413), leaves `NOT NULL`
off rather than lock a big table (411), is empty on purpose (410) — says so with a comment in its Downs,
`-- partial-downs: <why>`. That evolution is then checked on schema only, after Downs then Ups. A Down that drops a
column the suite's own requests fill (438) needs the marker too, since the check runs after the suite.

The check has blind spots. It sees only the seed's data and what the suite wrote, which rarely fills a column an
unreleased evolution just added. And it starts the Ups-then-Downs check from what the Down left, so a Down that undoes
only part of its Ups can still pass.

**Never edit a released evolution.** Play hashes each one's text, so even a comment edit makes every city run the
Downs back to it and re-apply everything after it on the next deploy. The `evolutions-lint` job fails on an edit to
any file at or below the last release tag's highest.

## Every `CREATE TABLE` needs `ALTER TABLE <name> OWNER TO sidewalk;`

Put it in the same evolution (see 309.sql for the pattern). On the prod server, evolutions run as an admin role, so a
new table would otherwise be owned by that role and the `sidewalk` app role would lack permissions on it. This is
easy to forget, and a missed one has to be patched by a later evolution (321.sql fixed 314.sql; 329.sql fixed
326.sql and 327.sql). It applies to **tables only**:

- **SERIAL / identity sequences** are covered automatically. `ALTER TABLE … OWNER TO` recursively reassigns any
  sequence a column owns.
- **Enum types, views, and standalone sequences in a city schema do not get an owner change.** The app only needs
  default `USAGE`/`SELECT` on those, which it already has, and they're never altered at runtime.
- **An object in the shared `sidewalk_login` schema does**, including an enum type. `CREATE TYPE` assigns ownership
  to `current_user`, which in prod is whichever *city* role ran the evolution first, and city roles are members of
  `sidewalk` but never of each other. Without `ALTER TYPE … OWNER TO sidewalk`, no other city can ever
  `ALTER TYPE … ADD VALUE` or drop it — it fails with `must be owner of type`. Dev and CI miss this because they run
  every city as one role.

## Give every table its full set of constraints

Don't lean on the app to enforce integrity. When you `CREATE TABLE` (or `ALTER` one), add every constraint the data
model implies: `NOT NULL` on any column the app never writes null to, `UNIQUE` on a natural key or one-to-one
relationship (or make it the `PRIMARY KEY`), a `FOREIGN KEY` for every reference to another table, and a `CHECK`
for a bounded domain (a severity `1`–`3`, a non-negative count, a `0`–`1` fraction, a valid lat/lng). A missing
constraint silently rots into bad data; backfilling ones that should have been there from the start has cost whole
PRs (#3574 for FKs, #3944 for NOT NULL/UNIQUE/PK/CHECK).

A table-level `CONSTRAINT ... CHECK` that spans several columns (383.sql pins a derived table's verdict to its counts
this way) needs a name that says what it asserts, e.g. `sidewalk_presence_basis_matches_count_check`. Postgres names
an inline column `CHECK` `<table>_<column>_check` on its own, so a table-level constraint named after one of those
columns collides with it and the whole evolution fails with `check constraint ... already exists`.

**Mirror each in the Slick model** so schema and code agree: a non-`Option` `column[T]` means `NOT NULL`,
`def pk = primaryKey(...)` declares a composite PK (single-column PKs use `O.PrimaryKey` inline),
`index(..., unique = true)` a UNIQUE, and `foreignKey(...)` an FK. A column `DEFAULT` is mirrored with
`O.Default(...)`; it's DDL-only in Slick and we never generate DDL, so it's documentation, but a `*Table.scala`
should say what the schema does. Two things `O.Default` can't express, because it holds a *value* rather than an
expression: a **volatile default** (`now()`, `CURRENT_TIMESTAMP`), where `O.Default(OffsetDateTime.now)` would
freeze an arbitrary instant into the model, so write `// DEFAULT now() in the DB` instead; and a **CHECK
constraint**, which has no Slick DSL, so leave a comment noting the invariant.

## Closed value sets: enum types or CHECKs, not lookup tables or bare text

When a column can only hold a fixed set of values, pick between two tools (#4103):

- A **Postgres enum type** when the column is on a high-row-count table, is written at runtime, or is mirrored by a
  Scala enum. It makes the DB self-describing (readable raw SQL and dumps, no join to a lookup table, no
  hand-maintained Scala id map that nothing validates) and fails loudly on drift. Wire it up like the existing ones
  (`pano_source`, `validation_option`, `street_edge_status`, `mission_type`, `way_type`, `role`, `label_type`): a Scala
  `enum` extending `NamedEnum` whose `name` values match the enum labels, with a companion object extending
  `PgEnumCompanion("<type name>")`. Raw SQL then takes a value as-is (`$status`), with no `::type` cast. Growing a set
  later is fine; `ALTER TYPE ... ADD VALUE` has prod precedent (331/332/339).
- A plain **`CHECK (col IN (...))`** for tiny script-seeded config/cache tables (e.g. `config.open_status`,
  `funnel_stat.funnel_type`), where the enum's join/space/mapping benefits are nil.

Two gotchas: tables and types share a namespace, so when an enum replaces a lookup table of the same name,
`DROP TABLE` must precede `CREATE TYPE`; and enum values are compared as enum literals in SQL, so a raw-SQL filter
built from user input must validate values first (an invalid literal is a Postgres error, not an empty result).

**A label added with `ADD VALUE` can't be used as an enum literal by a later evolution.** Play applies every
pending evolution in one transaction, and Postgres refuses a new enum label until the transaction that added it has
committed (`SQLSTATE 55P04`, "unsafe use of new value"). Prod is usually past the `ADD VALUE` by the time the later
evolution ships, so it passes there and fails everywhere that applies both in one batch: the CI seed dump, which sits
at whatever number it was last regenerated at, and any dev schema that is behind. 390.sql hit this against 375's
`'panoramax'`. Compare through text instead, `WHERE source::text = 'panoramax'`, which never converts the literal
to the enum.

**An enum in the shared `sidewalk_login` schema needs a plpgsql guard.** Evolutions run once per city schema, so
anything touching `sidewalk_login` has to be a no-op on runs 2..N. `IF NOT EXISTS` covers tables, columns and
indexes, but `CREATE TYPE` has no such form, so that half of the evolution goes in a `DO $$ ... $$` block guarded on
`pg_type` (372.sql). Play splits a script on every single `;`, so **every semicolon inside the block must be doubled**
— its splitter is `sql.split("(?<!;);(?!;)")` followed by `replace(";;", ";")`, which is also why a dollar-quoted body
survives intact (276.sql shipped one to prod). Dropping such a lookup table also means dropping the FKs every *other*
city schema still has pointing at it; those cities keep working on their int column, unenforced, until their own run
converts it.

**It also breaks replay for every schema still behind.** An evolution that drops or renames something in
`sidewalk_login` removes it for *all* schemas the moment the first city runs, so any earlier evolution that reads it
can never run again. 372.sql could not ship until every schema was past 355, because 270, 295 and 355 all read
`sidewalk_login.role` and 295 also writes `user_role.role_id`. Editing those old files is not the escape hatch: Play
keys applied evolutions by hash, so changing one makes every schema that already applied it revert back down to that
number and re-apply. The workable order is to bring every deployment past the last reader first, regenerate the
committed template dump, and only then merge.

## Renaming a table or column renames nothing else

Postgres keeps a constraint's or index's original name when you rename the table or column it belongs to, so the
old name sticks and silently drifts from what it enforces. An evolution that renames a column (or table) must also
`ALTER TABLE … RENAME CONSTRAINT` / `ALTER INDEX … RENAME` every constraint and index whose name embeds the old
identifier, back to the `<table>_<column>_{fkey,key,pkey,check}` convention, and update the matching name string in
the Slick model (`foreignKey`/`index`/`primaryKey`). Skipping this forces a later evolution to patch the fossils:
337.sql had to rename three, e.g. `user_org_org_id_fkey` → `user_team_team_id_fkey`, left over from an old
`user_org` → `user_team` rename.

## Adding or renaming a tag updates the label cards

Cards are keyed on label type + tag name, so an evolution that adds or renames a `tag` row also updates
`conf/label-cards/<LabelType>.json` in the same change: a card for the new tag (dropping its `awaiting_tag` flag if
the card was written ahead of the tag), or a name under `tags_without_card`. `LabelCardDbSpec` fails until it does.

## Write for production scale, and finish with an efficiency pass

The dev DB is small enough that any SQL looks fast; prod tables are not (`label`, `label_validation`,
`label_history` run to hundreds of thousands of rows per schema, `user_stat` to ~1M), and an evolution applies to
**every** city schema in sequence on deploy, so a slow statement multiplies by 54. Concretely:

- **A plpgsql statement keeps the plan it got the first time it ran in the session.** A trigger function reading
  transition tables is planned for however many rows the first firing carried, and a plan made for an empty
  statement (a nested loop) is then reused on a 300k-row bulk write, quadratically (424.sql: the lineage import's
  re-rank took 5 hours on Chicago). Run such a join through `EXECUTE`, which plans every time.
- **Prefer joins to correlated subqueries.** A scalar subquery in a SELECT list or a per-row `IN (SELECT …)` /
  `NOT IN (SELECT …)` re-executes per outer row; the same lookup as a `JOIN`/`LEFT JOIN` (or `EXISTS`/`NOT EXISTS`,
  which the planner turns into semi/anti-joins) lets the planner pick a hash join and stays fast when the outer set
  is large. `NOT IN` also has the NULL trap: one NULL in the subquery result silently empties the whole result set.
- **A join can keep a scalar subquery's fail-loudly property.** If a scalar subquery is doing double duty as a
  one-to-one assert ("more than one row returned"), a `LEFT JOIN` that fans out into a PRIMARY KEY/UNIQUE violation
  on the receiving table fails just as loudly with a better plan.
- **Before an evolution is done, walk every statement and name its access path** on the big tables: which index
  serves each join/filter column (check with `\d`; don't assume), and what the driving row count is at prod scale.
  A statement with no index behind it on a large table needs a rewrite or a justification comment.
- City schemas differ by ~1000x in size, so `EXPLAIN` against the largest local schema, not the smallest.
- **The app's 300 s query time limit covers evolutions too** (`connectionInitSql` in `application.conf`). A statement
  that can outrun it on the largest city needs `SET LOCAL statement_timeout = 0;` as the first line of its Ups and
  Downs. A city's pending evolutions share one transaction, so that lasts until they are all applied.
- **A backfill that reads an `_interaction` table is a one-off script, not an evolution.** Evolutions run while the
  app starts, so every city's server waits on them. `audit_task_interaction` and `validation_task_interaction` hold
  hundreds of millions of rows in the big cities, indexed only by task id and action, and even a well-planned pass
  over them takes minutes per city. Keep the evolution to the cheap part (add the column, nullable) and put the
  backfill in a `scratchpad/*.sql` for `run-query-in-every-city.sh` (in the `sidewalk-server-tools` repo), run by a
  maintainer after the deploy. The dev DB omits these tables in most schemas, so it can't tell you the
  cost either way.

## Cached distance columns

Distances are measured geodesically (`ST_Length(geom::geography)`; see [`style-guide.md`](style-guide.md)). Cached
distance columns (`user_stat.meters_audited`, `labels_per_meter` and the `high_quality` flag derived from it,
`region_completion`, `route.distance_meters`, and `label_point.centerline_offset_m`) must equal what their runtime
recompute would produce, so changing a distance query means recomputing its caches in the same evolution, and the
nightly refresh that maintains them has to reach every row a full recompute would touch (#4774).
`GeodesicDistanceSpec` checks both (for `meters_audited` and `high_quality` it compares evolution 347's backfill SQL
with the runtime recompute, since the two must stay one formula). It needs a *seeded* database, since its
cache-freshness tests cancel on empty tables. `centerline_offset_m` is the odd one out: nothing refreshes it nightly, so
an evolution that moves `label_point.geom`, changes `label.street_edge_id`, or edits `street_edge.geom` must recompute
it in the same statement with `label_centerline_offset_m(label_point.geom, street_edge.geom)` (377.sql's backfill is the
template); `StreetSideSpec` fails if a stored value differs from a fresh call by over a millimetre (the slack a PROJ or
PostGIS upgrade needs). The `street_edge.geom` case is the easiest to miss and the worst to get wrong: a street
re-import that **reverses** an edge's digitization flips the sign of every offset on it, so labels silently swap sides
while every value still looks plausible.

`osm_way_street_edge.is_primary` (#5741) is the one cache a trigger maintains: the table has several writers and no
nightly refresh, so statement triggers re-rank the streets each insert, delete or position change touches, and
`OsmWayStreetEdgeSpec` fails on a flag that disagrees with a fresh ranking.

## A new table that cross-schema queries read

`ConfigTable`'s fan-out queries read other cities' schemas, and each city instance applies its own evolutions when it
restarts, so mid-rollout an updated instance can query a schema that hasn't applied the new evolution yet. See
[`docs/deployment-and-stages.md`](deployment-and-stages.md) → "Adding a table that cross-schema queries read" for
the two ways to handle it.

## Anything in a city schema that depends on `sidewalk_login`

A new city's structure is cloned from a dev database's copy of a city, and a dev database loses what a city schema
holds on to in `sidewalk_login` (replacing the login schema drops it from every city). So
[`db/scripts/login-schema-dependencies.sql`](../db/scripts/login-schema-dependencies.sql) lists every foreign key to
a login table, every column of a login type and every view that reads a login table, and onboarding puts the keys
back from that list (#6229). An evolution that adds, drops or renames one of these changes the file's lists in the
same PR. CI compares them with a schema built from the template and every evolution, and names what differs.

## Style

2-space indent (don't copy the 4-space style of old files), no table aliases, comments start with a capital letter
and end with a period. A `--` comment must not contain a semicolon.
