# Data snapshots

`build_snapshot.py` builds a **data snapshot** (#5054): a fixed copy of every public city's data, packed into one
folder that can be published under a DOI, so a paper can cite exactly the data it used. `upload_snapshot.py` then
puts that folder on [Zenodo](https://zenodo.org), which gives it the DOI ([below](#putting-it-on-zenodo)). Both run in
the web container with [`requirements-offline-tools.txt`](../../requirements-offline-tools.txt); their tests are
`test_build_snapshot.py` and `test_upload_snapshot.py` in [`test/python/`](../../test/python).

```bash
make snapshot version=2027-Q1 args="--first"                         # every public city
make snapshot version=trial args="--first --city newberg-or"         # a trial with one city (repeat --city for more)
make snapshot version=2027-Q1 args="--first --build-only"            # repack what is already downloaded
make snapshot version=2027-Q1 args="--first --refetch"               # download every city again
# From the second snapshot on, name the one before it, so the changelog says what changed:
make snapshot version=2027-Q2 args="--previous snapshots/2027-Q1/project-sidewalk-data-2027-Q1"
```

Every run takes `--first` or `--previous`, so a rerun can't quietly start the changelog over.

Everything lands in `snapshots/<version>/` (git-ignored) of the checkout the command is run from:

| Folder | What it holds |
| --- | --- |
| `raw/` | The downloads, one folder per city, plus the city list and `columns.json` |
| `project-sidewalk-data-<version>/` | The package to publish |

A run takes about 26 minutes for every city (49 of them in December 2026) and needs about 7 GB of disk. One that fails
halfway picks up where it stopped: a city whose download finished is not fetched again. To fetch one city again,
delete its folder under `raw/`. `--refetch` downloads again every city the run covers, so with `--city` only those;
it can't go with `--build-only`.

The new package is built in `building/` and takes the old one's place only when complete, so a build that fails
leaves the old one as it was.

The package holds the public cities, or only those named with `--city`, and the build fails if one of them is not
downloaded. So `--build-only` after a `--city` run needs the same `--city` again. A downloaded city that has since
gone private stays in `raw/` and out of the package.

## Where the data comes from

The public API is the only source, so a snapshot holds exactly the fields and rows the API serves, and nothing about
them is defined a second time here.

- **Cities:** those `/v3/api/cities` marks `public`.
- **Tables:** `rawLabels`, `validations`, `labelEdits`, `labelClusters`, `streets`, `regions`, `userStats`,
  `labelTypes` and `labelTags` from each city, with no filters, and the city list. Each is downloaded once, as GeoJSON
  or JSON, and both output formats are made from that one download. `rawLabels` is asked with
  `includeTagsConfidence=true`, the one column the API leaves empty by default.
- **Columns:** the API's CSV header for the endpoint, read from the city with the most labels, and read again
  whenever a run downloads a city. That city's CSV also shows which columns hold decimal numbers, which JSON can't
  tell from whole ones. A record whose fields differ from the first one read fails the build, so no field is dropped.
- **Requests** carry `utm_source=team`, so the API's log doesn't count them as outside use.

A city's tables are read about a minute apart, not at one instant.

## What is in the package

- `<table>.parquet` and `<table>.csv.gz` for each table, with the same columns and rows. Every table but `cities`
  starts with `city_id`. The Parquet files are GeoParquet 1.1, one row group per 50,000 rows of a city.
- `README.md` for the people who download it, `schema.json` (columns and types), `sources.json` (per city: download
  times, row counts and its `/v3/api/dataset` summary), `CHANGELOG.md` (cities, tables, columns and versions that
  changed since the snapshot before), `provenance.jsonld` (W3C PROV: each city's API, the build, and the commit of
  this code, which `make snapshot` passes in) and `checksums.sha256`.

`checksums.sha256` is written last, so a package without it is not complete.

## The check

Each city's row counts for labels, validations, label edits, clusters, streets and regions are compared with the
counts its `/v3/api/dataset` reported. That summary is a few minutes old, so a table may hold more rows than it counted
only by the rows made since, give or take five. Streets and regions must match exactly, and a table with no rows
where the API counted some always fails, however few. A failure names the city: delete its folder under `raw/` and
run again. The usual cause is the city's clustering running while its tables were being downloaded.

## Putting it on Zenodo

```bash
make snapshot-upload version=trial args="--sandbox --first"              # a trial on Zenodo's test site
make snapshot-upload version=2027-Q1 args="--first"                      # the first snapshot: a new record
make snapshot-upload version=2027-Q2 args="--new-version-of <id>"        # every later one: a new version of it
make snapshot-upload version=2027-Q2 args="--draft <id> --publish"       # finish a draft and publish it
```

A run checks the package against its own `checksums.sha256`, makes a draft on Zenodo, uploads every file and compares
what arrived with what was sent. It then stops and prints the draft's address, so a person can read the page before
anyone can cite it. `--publish` publishes, and **a published version can never be changed or deleted**; a mistake
found afterwards is fixed with a new version.

- **`--new-version-of`** takes the number at the end of the record's address or of its DOI. Any version's number
  works, and so does the series'.
- **A run that stopped early** leaves its draft on Zenodo, and names it as soon as it is made. `--draft <id>` finishes
  it, skipping the files that already arrived whole. A draft nobody wants is deleted on its Zenodo page.
- **The wrong draft is left as it was.** A run changes nothing on a draft that holds another snapshot, or files the
  package does not. `--new-version-of` stops when the record's newest version is already this snapshot.
- **When publishing fails**, the script looks the record up before it says so: Zenodo may have published and the
  answer got lost. If it cannot tell, it says to look at the record's page before running anything again, because
  a second publish would leave two copies for good.
- **What the record says** for every snapshot (title, authors, license, related works, funding) is in
  [`zenodo-metadata.json`](zenodo-metadata.json), in the shape Zenodo's API takes. The script adds the snapshot's
  name, its date and a line with its size, and writes all of it over what the draft held.
- **The token** is read from `zenodo-tokens.json` in the repo root (git-ignored), under `"sandbox"` or
  `"production"`. Make one under Applications in your Zenodo account settings, with the scopes `deposit:write` and
  `deposit:actions`. The account needs to own the record or have it shared with "can manage".
- **`--sandbox`** uses [sandbox.zenodo.org](https://sandbox.zenodo.org), a separate site with its own accounts,
  tokens and test DOIs. Try a change there first.
