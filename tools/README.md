# `tools/`

Everything a person or CI runs. A script lives where its caller is:

| Folder | Who runs it | What's there |
| --- | --- | --- |
| [`lint/`](lint) | CI (`make lint`) | The `check-*.mjs` gates, the route-reachability lint, the ShellCheck runner, our ESLint rules and the JSDoc type-check configs |
| [`dev/`](dev) | A developer working on the dev env | Worktree QA, the sbt runner, the asset watcher, leases on the shared app and test DB, `npm-sync.sh` |
| [`city/`](city/README.md) | A developer setting up or updating a city's data | Onboarding, imagery scans, street gradients, GA and Maps key setup |
| [`snapshot/`](snapshot/README.md) | A maintainer cutting a data release | The builder that downloads every public city from the public API and packs it, and the script that puts it on Zenodo for a DOI |
| [`validation_queue/`](validation_queue) | A developer changing the queue policy | The exports and analyzer behind `docs/validation-queue.md` |
| [`one-off/`](one-off) | A person, deliberately, against a database | Scripts we don't maintain (below) |
| [`experiments/`](experiments) | Nobody, again | Finished experiments: the code, the figures and the report that a decision rests on (below) |

What the running app itself shells out to is in [`scripts/`](../scripts/README.md); what runs inside the DB
container is in [`db/scripts/`](../db/scripts/README.md); a script whose only output is a committed fixture sits
beside that fixture under `test/`.

## `one-off/`

Cheap to add, cheap to ignore. Coverage and lint skip this folder, and nothing keeps a script here working.

- A script goes in only if it **writes to a database**. A read-only script comes along only when a write script's
  header says to run it first. Checks, EXPLAINs and one-time comparisons stay in `scratchpad/` (ignored), and
  outputs never come in.
- Name it `<issue>-<what-it-does>.<ext>`, kebab-case, the same key as the branch.
- The header says which evolution or release it was written against. A rerun starts by checking that.

The SQL playbooks run by hand against the dev DB, or on every city through
`sidewalk-server-tools/run-query-in-every-city.sh`, which sets the `search_path` and passes the city name:

```bash
docker exec -i projectsidewalk-db psql "dbname=sidewalk options=--search_path=sidewalk_chicago,public" \
  -U sidewalk_chicago -v city=chicago -v apply=0 -f - < tools/one-off/3067-merge-duplicate-streets.sql
```

`4181-remove-streets.sql` and `4190-remove-validations.sql` take their inputs by edit (the id list, and 4181's
`search_path`) and run as one transaction that commits at the end, so paste them into psql up to the preview, read
it, and finish with `COMMIT` or `ROLLBACK` yourself. The runner passes no psql variables: to apply the merge across
cities, send it a copy with `\set apply 1` in place of `\set apply 0`. `4717-consolidate-tiny-streets.sql` and
`5953-refile-misfiled-streets.sql` work the same way, and `\set list 1` makes either print one row per street it
would touch (4717's with WKT, for QGIS) instead of the summary row. `4717-undo-rerun.sql` takes back what a pre-fix
second run of it joined, from rows of a nightly backup that the other `4717-undo-*` scripts cut out for it; its
header says in what order.

The runner opens connections read-only, which blocks temp tables too, so a script that needs either starts with
`SET default_transaction_read_only = off;`. `5532-backfill-user-created-at.sql` predates that: add the line to the
copy you send. `5612-delete-visit-only-anon-accounts.sql` and its second round,
`6146-delete-idle-anon-accounts.sql`, must run as a database superuser; their headers say why.
`6196-backfill-user-registration.sql` comes with `6196-backfill-check.sh`, which runs it and its undo script against
fixtures in the local dev DB, and `6196-undo-backfill.sql`, which restores from one of the timestamped CSVs the
backfill writes on each apply that changes something.

## `experiments/`

One folder per experiment, `<issue>-<name>/`, holding the code, the figures and the report as its `README.md`, so
"have we already figured this out?" is answered by a directory listing. A script gets in only with a report. Same
deal as `one-off/`: coverage and lint skip it, the report says which commit it ran at, and nothing keeps it working.
