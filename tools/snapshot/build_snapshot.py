"""
Builds a data snapshot (#5054): every public city's data, downloaded from the public API and packed into one folder
of files that can be published under a DOI.

    make snapshot version=2027-Q1 args="--first"                       # every public city
    make snapshot version=trial args="--first --city newberg-or"       # a trial run with one city
    make snapshot version=2027-Q1 args="--first --build-only"          # repack what is already downloaded
    make snapshot version=2027-Q2 args="--previous snapshots/2027-Q1/project-sidewalk-data-2027-Q1"

Every run says where its changelog starts: `--first` for the first snapshot, `--previous <package folder>` after it.

Everything lands in `snapshots/<version>/` (git-ignored): `raw/` holds the downloads, one folder per city, and
`project-sidewalk-data-<version>/` is the package. A city whose download finished is not fetched again, so a run that
failed halfway picks up where it stopped; delete a city's folder to fetch it again, or pass `--refetch` to fetch again
every city the run covers. The package is replaced only by a build that finishes.

The API is the only source, so the files hold exactly the fields and rows the API serves. Each table is downloaded once
per city, as GeoJSON or JSON, and both output formats are made from that one download: GeoParquet 1.1 and gzipped CSV.
A city's tables are read about a minute apart, not at one instant.

Exit status: 0 when the package is complete, 1 on any error, including a city that is not downloaded and a table
whose row count disagrees with the city's `/v3/api/dataset`. `checksums.sha256` is written last, so a package without
it is not complete.
"""

import argparse
import csv
import gzip
import hashlib
import io
import json
import re
import shutil
import sys
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.feather as feather
import pyarrow.parquet as pq
import requests
import shapely

REPO_ROOT = Path(__file__).resolve().parents[2]
# Any public city lists every city at /v3/api/cities; this is the one asked.
DEFAULT_API = 'https://sidewalk-sea.cs.washington.edu'
REPOSITORY = 'https://github.com/ProjectSidewalk/SidewalkWebpage'
USER_AGENT = f'ProjectSidewalk-snapshot/1.0 (+{REPOSITORY})'
# Marks a request as ours, so the API's log doesn't count it as outside use (#5533).
OUR_REQUEST = {'utm_source': 'team'}
# (connect, read) seconds. A big city's labels take about half a minute to start arriving.
TIMEOUT_S = (30, 600)
RETRY_WAITS_S = (10, 60)
FETCH_MARKER = 'fetch.json'
# Rows per piece of work, which caps memory however large a city is.
PART_ROWS = 50_000
# The city's dataset summary is a few minutes old, so a table people add to may be this many rows off it.
COUNT_SLACK = 5
TIMESTAMP = pa.timestamp('us', 'UTC')
TIME_LIKE = r'^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}'
# A decimal number as the API's CSV prints one ("2.0", "1.5E-4").
DECIMAL = re.compile(r'-?\d+\.\d+(E-?\d+)?')
VERSION = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]*')
# shapely's geometry type ids, under GeoParquet's names.
GEOMETRY_TYPES = ('Point', 'LineString', 'LinearRing', 'Polygon', 'MultiPoint', 'MultiLineString', 'MultiPolygon',
                  'GeometryCollection')
LICENSE_URL = 'https://creativecommons.org/publicdomain/zero/1.0/'


class SnapshotError(Exception):
    """The snapshot can't be built; the message says why."""


@dataclass(frozen=True)
class Table:
    """
    One file pair of the package, and the API endpoint it is read from.

    count_key: The table's key under `record_counts` in `/v3/api/dataset`, when the API counts it.
    time_column: The column that says when a row was made, for telling which rows are newer than that count.
    count_slack: How many rows the table may be off that count; none for one that only changes when a city is set up.
    options: Query parameters the download needs for every column to come filled in.
    has_csv: False for an endpoint that only serves JSON, whose columns are then the JSON's own keys.
    per_city: False for the city list, which one request returns whole.
    """
    name: str
    endpoint: str
    filetype: str = 'json'
    count_key: str | None = None
    time_column: str | None = None
    count_slack: int = COUNT_SLACK
    options: dict = field(default_factory=dict)
    has_csv: bool = True
    per_city: bool = True

    @property
    def file(self):
        """The download's file name."""
        return f'{self.name}.{self.filetype}'

    @property
    def has_shapes(self):
        """Whether the rows carry a geometry."""
        return self.filetype == 'geojson'


TABLES = (
    # The API leaves the tagger's score for each tag empty unless asked for it.
    Table('labels', 'rawLabels', 'geojson', 'labels', 'time_created', options={'includeTagsConfidence': 'true'}),
    Table('validations', 'validations', 'json', 'validations', 'end_timestamp'),
    Table('label_edits', 'labelEdits', 'json', 'label_edits', 'edit_time'),
    Table('label_clusters', 'labelClusters', 'geojson', 'label_clusters'),
    Table('streets', 'streets', 'geojson', 'streets', count_slack=0),
    Table('regions', 'regions', 'geojson', 'regions', count_slack=0),
    Table('user_stats', 'userStats'),
    Table('label_types', 'labelTypes', has_csv=False),
    Table('label_tags', 'labelTags', has_csv=False),
    Table('cities', 'cities', per_city=False),
)


def utc_now():
    """The current time as the API writes one."""
    return datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def read_json(path):
    """A small JSON file, whole."""
    return json.loads(Path(path).read_text(encoding='utf-8'))


def write_json(path, value):
    """Writes `value` as indented JSON."""
    Path(path).write_text(json.dumps(value, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')


def sha256_of(path):
    """A file's SHA-256, in hex."""
    with open(path, 'rb') as file:
        return hashlib.file_digest(file, 'sha256').hexdigest()


def api_url(base, endpoint):
    """An endpoint's address on one city's site."""
    return f'{base}/v3/api/{endpoint}'


# ---------------------------------------------------------------------------------------------------------------------
# Downloading
# ---------------------------------------------------------------------------------------------------------------------

def new_session():
    """A `requests` session that says who is asking."""
    session = requests.Session()
    session.headers['User-Agent'] = USER_AGENT
    return session


def download_once(session, url, params, dest):
    """Streams one response into `dest`; returns the file's size and SHA-256."""
    with session.get(url, params={**params, **OUR_REQUEST}, stream=True, timeout=TIMEOUT_S) as response:
        if response.status_code >= 500:
            raise requests.HTTPError(f'HTTP {response.status_code}')
        if response.status_code != 200:
            raise SnapshotError(f'{url} answered HTTP {response.status_code}')
        digest, size = hashlib.sha256(), 0
        unfinished = dest.with_name(dest.name + '.part')
        with open(unfinished, 'wb') as out:
            for chunk in response.iter_content(1 << 20):
                out.write(chunk)
                digest.update(chunk)
                size += len(chunk)
    unfinished.replace(dest)
    return {'bytes': size, 'sha256': digest.hexdigest()}


def download(session, url, params, dest, sleep=time.sleep):
    """`download_once`, tried again after a pause when the server or the network fails."""
    problem = ''
    for wait in (*RETRY_WAITS_S, None):
        try:
            return download_once(session, url, params, dest)
        except requests.RequestException as error:
            problem = str(error)
        if wait is not None:
            sleep(wait)
    raise SnapshotError(f'could not download {url}: {problem}')


def public_cities(cities, only):
    """The cities a snapshot covers: the public ones, narrowed to the ids in `only` when it names any."""
    public = [city for city in cities if city['visibility'] == 'public' and city['url']]
    unknown = sorted(set(only) - {city['city_id'] for city in public})
    if unknown:
        raise SnapshotError(f'not a public city: {", ".join(unknown)}')
    return [city for city in public if not only or city['city_id'] in only]


def fetch_city(session, city, raw, sleep=time.sleep, now=utc_now):
    """Downloads one city's dataset summary and tables; returns False when an earlier run already did."""
    folder = raw / city['city_id']
    marker = folder / FETCH_MARKER
    if marker.exists():
        return False
    folder.mkdir(parents=True, exist_ok=True)
    started = now()
    files = {'dataset.json': download(session, api_url(city['url'], 'dataset'), {}, folder / 'dataset.json', sleep)}
    for table in TABLES:
        if table.per_city:
            url = api_url(city['url'], table.endpoint)
            params = {'filetype': table.filetype, **table.options}
            files[table.file] = download(session, url, params, folder / table.file, sleep)
    write_json(marker, {'city_id': city['city_id'], 'url': city['url'], 'started_at': started, 'finished_at': now(),
                        'files': files})
    return True


def csv_columns(path):
    """A CSV's column names, and which of them hold decimal numbers, which JSON can't tell from whole ones."""
    csv.field_size_limit(1 << 30)
    with open(path, newline='', encoding='utf-8') as file:
        reader = csv.reader(file)
        names = next(reader)
        decimal = set()
        for row in reader:
            decimal.update(index for index, cell in enumerate(row) if DECIMAL.fullmatch(cell))
    return {'names': names, 'decimal': [names[index] for index in sorted(decimal)]}


def fetch_columns(session, api, cities, raw, sleep=time.sleep):
    """
    Saves each table's CSV column names to `columns.json`, read from the city with the most labels: the API's CSV
    header is its own list of a table's columns, and the largest city leaves the fewest columns empty.
    """
    largest = max(cities, key=lambda city: read_json(raw / city['city_id'] / 'dataset.json')['record_counts']['labels'])
    columns = {}
    for table in TABLES:
        if table.has_csv:
            path = raw / f'{table.name}.csv'
            base = largest['url'] if table.per_city else api
            download(session, api_url(base, table.endpoint), {'filetype': 'csv'}, path, sleep)
            columns[table.name] = csv_columns(path)
            path.unlink()
    write_json(raw / 'columns.json', columns)


def fetch_all(session, api, raw, only, refetch=False, sleep=time.sleep, now=utc_now, log=print):
    """
    Downloads everything a build needs into `raw`, skipping what an earlier run finished. With `refetch`, each city
    the run covers is downloaded again, and no other city's download is touched.
    """
    raw.mkdir(parents=True, exist_ok=True)
    download(session, api_url(api, 'cities'), {'filetype': 'json'}, raw / 'cities.json', sleep)
    cities = public_cities(read_json(raw / 'cities.json')['cities'], only)
    fetched_any = False
    for number, city in enumerate(cities, 1):
        if refetch:
            shutil.rmtree(raw / city['city_id'], ignore_errors=True)
        fetched = fetch_city(session, city, raw, sleep, now)
        fetched_any = fetched_any or fetched
        log(f'[{number}/{len(cities)}] {city["city_id"]}: {"downloaded" if fetched else "already downloaded"}')
    # A fresh download may carry a column the API has gained since the names were last read.
    if fetched_any or not (raw / 'columns.json').exists():
        fetch_columns(session, api, cities, raw, sleep)


# ---------------------------------------------------------------------------------------------------------------------
# Reading the downloads
# ---------------------------------------------------------------------------------------------------------------------

def iter_records(path, chunk_chars=1 << 20):
    """
    Yields each object of the first JSON array in a file without loading the file whole: the API writes a city's
    labels as one line of several hundred megabytes. A file that ends before its array does raises.
    """
    decoder = json.JSONDecoder()
    with open(path, encoding='utf-8') as file:
        buffer = file.read(chunk_chars)
        position = buffer.find('[') + 1
        if position == 0:
            raise SnapshotError(f'{path} holds no JSON array')
        while True:
            while buffer[position:position + 1] in (',', ' ', '\n'):
                position += 1
            if buffer[position:position + 1] == ']':
                return
            try:
                record, position = decoder.raw_decode(buffer, position)
            except json.JSONDecodeError:
                more = file.read(chunk_chars)
                if not more:
                    raise SnapshotError(f'{path} is cut off or is not valid JSON') from None
                buffer, position = buffer[position:] + more, 0
                continue
            yield record


def resolve_columns(names, fields, has_shapes):
    """
    A table's columns as (name, key) pairs, in the order of the API's CSV header `names`. A tuple key is the path to
    the value in a record, so a nested object's fields are named as the API's CSV names them; an int key is the
    coordinate of a point to take. The header's other columns only summarize a shape, and `geometry` replaces them.
    """
    if names is None:
        return [(name, (name,)) for name in fields]
    unknown = sorted(set(fields) - {name.split('.')[0] for name in names})
    if unknown:
        raise SnapshotError(f'the JSON has fields the CSV header lacks: {", ".join(unknown)}')
    columns = []
    for name in names:
        path = tuple(name.split('.'))
        if path[0] in fields:
            columns.append((name, path))
        elif has_shapes and name.endswith(('longitude', 'latitude')):
            columns.append((name, int(name.endswith('latitude'))))
    return columns


def cell(fields, geometry, key, decimal):
    """One column's value for one record. An object becomes JSON text, since its keys vary from row to row."""
    if isinstance(key, int):
        return float(geometry['coordinates'][key]) if geometry and geometry['type'] == 'Point' else None
    value = fields
    for step in key:
        if not isinstance(value, dict):
            return None
        value = value.get(step)
    if isinstance(value, dict):
        return json.dumps(value, ensure_ascii=False, separators=(',', ':'))
    if decimal and type(value) is int:
        return float(value)
    return value


def csv_cell(value):
    """A value as the API's CSV writes it: empty for null, lowercase booleans, JSON text for a list."""
    if value is None:
        return ''
    if isinstance(value, bool):
        return 'true' if value else 'false'
    if isinstance(value, list):
        return json.dumps(value, ensure_ascii=False, separators=(',', ':'))
    return value


# ---------------------------------------------------------------------------------------------------------------------
# Building a table
# ---------------------------------------------------------------------------------------------------------------------

def write_part(path, city_id, values, geometries, csv_writer):
    """
    Writes one piece of a table: its rows to the CSV, and the same rows as an Arrow file with whatever column types
    these rows show. Returns what the final file needs to know about the piece.
    """
    rows = len(next(iter(values.values())))
    names = list(values)
    arrays = []
    for name, column in values.items():
        try:
            arrays.append(pa.array(column))
        except (pa.ArrowInvalid, pa.ArrowTypeError) as error:
            raise SnapshotError(f'column {name} mixes kinds of value: {error}') from None
    facts = {'path': path, 'city_id': city_id, 'rows': rows, 'bounds': None, 'geometry_types': set()}
    facts['time_like'] = {
        name: pc.all(pc.match_substring_regex(array, TIME_LIKE)).as_py()
        for name, array in zip(names, arrays) if pa.types.is_string(array.type)
    }
    csv_rows = [[csv_cell(value) for value in column] for column in values.values()]
    if city_id is not None:
        names.insert(0, 'city_id')
        arrays.insert(0, pa.array([city_id] * rows, pa.string()))
        csv_rows.insert(0, [city_id] * rows)
    if geometries is not None:
        shapes = shapely.from_geojson(geometries)
        names.append('geometry')
        arrays.append(pa.array(shapely.to_wkb(shapes).tolist(), pa.binary()))
        csv_rows.append([text or '' for text in shapely.to_wkt(shapes, rounding_precision=-1).tolist()])
        facts['geometry_types'] = {GEOMETRY_TYPES[kind] for kind in np.unique(shapely.get_type_id(shapes)) if kind >= 0}
        if facts['geometry_types']:
            facts['bounds'] = shapely.total_bounds(shapes).tolist()
    csv_writer.writerows(zip(*csv_rows))
    table = pa.Table.from_arrays(arrays, names=names)
    feather.write_feather(table, str(path), compression='uncompressed')
    facts['schema'] = table.schema
    return facts


def flatten_table(table, sources, hint, parts_dir, csv_path):
    """
    Reads a table's downloads, one per `(city_id, path, as_of)` in `sources`, and writes its CSV and Arrow parts.

    Returns the parts' facts and, per city, how many rows are newer than the city's dataset summary (`as_of`).
    The first record read decides the columns, so a record with other fields would lose them: it raises instead.
    """
    parts_dir.mkdir(parents=True, exist_ok=True)
    names, decimal = (hint['names'], set(hint['decimal'])) if hint else (None, set())
    columns, expected, parts, newer = None, None, [], {}
    with open(csv_path, 'wb') as raw, gzip.GzipFile(fileobj=raw, mode='wb', mtime=0) as zipped, \
            io.TextIOWrapper(zipped, encoding='utf-8', newline='') as text:
        writer = csv.writer(text)

        def flush(city_id, values, geometries):
            parts.append(write_part(parts_dir / f'{len(parts):05d}.arrow', city_id, values, geometries, writer))

        for city_id, path, as_of in sources:
            values, geometries = {}, [] if table.has_shapes else None
            for record in iter_records(path):
                fields, geometry = (record['properties'], record['geometry']) if table.has_shapes else (record, None)
                if columns is None:
                    columns, expected = resolve_columns(names, fields, table.has_shapes), set(fields)
                    writer.writerow((['city_id'] if city_id is not None else []) + [name for name, _ in columns]
                                    + (['geometry'] if table.has_shapes else []))
                elif fields.keys() != expected:
                    raise SnapshotError(f'{path} has a record whose fields are not the first record\'s: '
                                        f'{", ".join(sorted(expected ^ fields.keys()))}')
                for name, key in columns:
                    values.setdefault(name, []).append(cell(fields, geometry, key, name in decimal))
                if table.has_shapes:
                    geometries.append(json.dumps(geometry) if geometry else None)
                made = values[table.time_column][-1] if as_of else None
                if made and datetime.fromisoformat(made) > as_of:
                    newer[city_id] = newer.get(city_id, 0) + 1
                if len(values[columns[0][0]]) == PART_ROWS:
                    flush(city_id, values, geometries)
                    values, geometries = {}, [] if table.has_shapes else None
            if values:
                flush(city_id, values, geometries)
    return parts, newer


def without_nulls(data_type):
    """The type with text standing in wherever no row anywhere had a value to show what the field holds."""
    if pa.types.is_null(data_type):
        return pa.string()
    if pa.types.is_list(data_type):
        return pa.list_(without_nulls(data_type.value_type))
    if pa.types.is_struct(data_type):
        return pa.struct([(field.name, without_nulls(field.type)) for field in data_type])
    return data_type


def final_schema(parts):
    """
    The one set of column types every part is written with: the widest each column needs across the parts (a whole
    number in one city and a decimal in another is a decimal), with text that is a date and time in every row made a
    real timestamp. A table with shapes carries GeoParquet's `geo` note.
    """
    merged = pa.unify_schemas([part['schema'] for part in parts], promote_options='permissive')
    timed = {name for part in parts for name in part['time_like']}
    timed = {name for name in timed if all(part['time_like'].get(name, True) for part in parts)}
    schema = pa.schema([
        pa.field(field.name, TIMESTAMP if field.name in timed else without_nulls(field.type)) for field in merged
    ])
    if 'geometry' not in schema.names:
        return schema
    column = {'encoding': 'WKB', 'geometry_types': sorted(set().union(*(part['geometry_types'] for part in parts)))}
    bounds = [part['bounds'] for part in parts if part['bounds']]
    if bounds:
        west, south, east, north = zip(*bounds)
        column['bbox'] = [min(west), min(south), max(east), max(north)]
    geo = {'version': '1.1.0', 'primary_column': 'geometry', 'columns': {'geometry': column}}
    return schema.with_metadata({'geo': json.dumps(geo)})


def write_parquet(parts, schema, path):
    """Writes the parts as one Parquet file, a row group each, so a reader can skip the cities it doesn't want."""
    # The 1.0 page layout, by name: pyarrow 27 writes 2.0 unless told, which fastparquet and readers from before 2023
    # can't open, and a published snapshot can't be swapped for a corrected one.
    with pq.ParquetWriter(str(path), schema, compression='zstd', data_page_version='1.0') as writer:
        for part in parts:
            writer.write_table(feather.read_table(str(part['path'])).cast(schema))


# ---------------------------------------------------------------------------------------------------------------------
# Building the package
# ---------------------------------------------------------------------------------------------------------------------

def count_problems(table, rows, newer, datasets):
    """
    Where a table's rows per city disagree with the count the city's `/v3/api/dataset` gave, beyond new rows. A city
    with no rows at all where the API counted some always disagrees, however few it counted.
    """
    problems = []
    for city_id, dataset in datasets.items():
        expected, actual = dataset['record_counts'][table.count_key], rows.get(city_id, 0)
        emptied = expected > 0 and actual == 0
        if emptied or not -table.count_slack <= actual - expected <= newer.get(city_id, 0) + table.count_slack:
            problems.append(f'{city_id} {table.name}: the API counted {expected} rows at {dataset["data_as_of"]}, '
                            f'the download has {actual} ({newer.get(city_id, 0)} newer than that)')
    return problems


def readme(version, built_at, sources, tables):
    """The package's README, in Markdown."""
    datasets = [source['dataset'] for source in sources]
    started = min(source['fetch']['started_at'] for source in sources)
    finished = max(source['fetch']['finished_at'] for source in sources)
    file_rows = '\n'.join(
        f'| `{name}.parquet`, `{name}.csv.gz` | {facts["rows"]:,} | `{facts["endpoint"]}` |'
        for name, facts in tables.items()
    )
    city_rows = '\n'.join(
        f'| {dataset["city_name"]} | `{dataset["city_id"]}` | {dataset["data_as_of"]} '
        f'| {dataset["record_counts"]["labels"]:,} |'
        for dataset in datasets
    )
    return f'''# Project Sidewalk data snapshot {version}

Crowdsourced sidewalk accessibility data: where people marked curb ramps, missing curb ramps, obstacles, surface
problems and missing sidewalks in street-level imagery, how others judged those labels, and the streets and
neighborhoods they cover. Cities covered: {len(sources)}.

It is a fixed copy of what the Project Sidewalk public API served between {started} and {finished} (UTC), built on
{built_at}.

## License and citation

The data is in the public domain under [{datasets[0]["license"]["name"]}]({LICENSE_URL}).

{datasets[0]["citation"]["text"]}

## Files

| Files | Rows | API endpoint |
| --- | ---: | --- |
{file_rows}

- `schema.json`: every table's columns and their types.
- `CHANGELOG.md`: what changed since the snapshot before this one.
- `provenance.jsonld`: where the data came from and what built the package, in W3C PROV.
- `sources.json`: for each city, when its data was downloaded, the row counts, and the city's own summary from
  `/v3/api/dataset` (bounding box, versions of the label taxonomy and clustering, contributors).
- `checksums.sha256`: the SHA-256 of every other file.

## Reading the files

- Each table comes in two formats with the same columns and rows. The Parquet files are
  [GeoParquet 1.1](https://geoparquet.org/); the CSV files are gzipped UTF-8.
- Every table but `cities` starts with `city_id`, which joins to `cities`. Ids such as `label_id` are only unique
  within a city.
- The columns are the public API's, named as its CSV downloads name them. The API documentation at
  {datasets[0]["docs_url"]} says what each one means.
- `geometry` is longitude and latitude in WGS 84: WKB in Parquet, WKT in CSV.
- Dates with times are UTC timestamps in Parquet, and the API's own text in CSV.
- Lists are lists in Parquet and JSON text in CSV. An object whose keys vary by row, such as `tag_counts`, is JSON text
  in both.

## What to know

- A city's tables were downloaded about a minute apart, not at one instant, so a vote cast in that minute can show in
  `labels` and not in `validations`, or the other way round. `sources.json` has each city's times.
- The files hold what the API serves with no filters; `high_quality_user` and the validation counts are there to
  filter labels on. The API never serves a label that was deleted, was placed in the tutorial, or was placed by a
  contributor the project team has excluded. It also leaves out the few labels, clusters and streets that lie
  outside the city's map area.
- A vote in `validations` or an edit in `label_edits` can point to a label that is not in `labels`, because the label
  was left out by one of those rules.
- `user_stats` lists registered contributors only. The `user_id` of an anonymous contributor appears in `labels` and
  `validations` with no row there.
- Only cities that are public on Project Sidewalk are included, and no street-level imagery is.

## Cities

| City | `city_id` | Summary read at (UTC) | Labels |
| --- | --- | --- | ---: |
{city_rows}
'''


def read_previous(folder):
    """The snapshot before this one: its schema, sources and changelog, read from its package folder."""
    folder = Path(folder)
    if not (folder / 'checksums.sha256').exists():
        raise SnapshotError(f'{folder} is not a complete package')
    return {'schema': read_json(folder / 'schema.json'), 'sources': read_json(folder / 'sources.json'),
            'changelog': (folder / 'CHANGELOG.md').read_text(encoding='utf-8')}


def versions(sources):
    """What a snapshot's data was made under: the label taxonomy, the labeling guide and the clustering rule."""
    dataset = sources[0]['dataset']
    clustering = {key: value for key, value in dataset['clustering'].items() if key != 'latest_run'}
    return {'Label taxonomy version': dataset['taxonomy_version'],
            'Labeling protocol version': dataset['labeling_protocol_version'],
            'Clustering': json.dumps(clustering, ensure_ascii=False)}


def changes(previous, sources, tables):
    """What differs from the `previous` snapshot, as Markdown list lines."""
    before_ids = [source['city_id'] for source in previous['sources']]
    after_ids = [source['city_id'] for source in sources]
    found = [('Cities added', [city for city in after_ids if city not in before_ids]),
             ('Cities removed', [city for city in before_ids if city not in after_ids])]
    lines = [f'- {what}: {", ".join(f"`{city}`" for city in cities)}.' for what, cities in found if cities]
    for name in dict.fromkeys([*previous['schema']['tables'], *tables]):
        old, new = previous['schema']['tables'].get(name), tables.get(name)
        if old is None or new is None:
            lines.append(f'- Table `{name}` is {"new" if old is None else "gone"}.')
            continue
        lines.append(f'- `{name}`: {old["rows"]:,} → {new["rows"]:,} rows.')
        before = {column['name']: column['type'] for column in old['columns']}
        after = {column['name']: column['type'] for column in new['columns']}
        found = [('added', [f'`{column}`' for column in after if column not in before]),
                 ('removed', [f'`{column}`' for column in before if column not in after]),
                 ('retyped', [f'`{column}` ({before[column]} → {after[column]})'
                              for column in after if column in before and before[column] != after[column]])]
        lines += [f'  - Columns {what}: {", ".join(columns)}.' for what, columns in found if columns]
    before, after = versions(previous['sources']), versions(sources)
    return lines + [f'- {what}: {before[what]} → {after[what]}.' for what in after if before[what] != after[what]]


def changelog(version, built_at, sources, tables, previous):
    """The package's CHANGELOG: this snapshot's entry, above the entries of the snapshots before it."""
    entry = f'# Changelog\n\n## {version} ({built_at[:10]})\n\n'
    if previous is None:
        return entry + 'First snapshot.\n'
    earlier = previous['changelog'].split('\n', 2)[2]
    return (f'{entry}Compared with {previous["schema"]["snapshot"]}:\n\n'
            + '\n'.join(changes(previous, sources, tables)) + '\n\n' + earlier)


def provenance(version, built_at, sources, commit):
    """Where the package came from, in W3C PROV as JSON-LD: each city's API, the build, and the code that ran it."""
    def time(value):
        return {'@value': value, '@type': 'xsd:dateTime'}

    apis = [{'@id': f'{source["url"]}/v3/api', '@type': 'prov:Entity',
             'dcterms:title': f'Project Sidewalk public API, {source["dataset"]["city_name"]}',
             'prov:generatedAtTime': time(source['fetch']['finished_at'])} for source in sources]
    used = [{'@id': api['@id']} for api in apis]
    return {
        '@context': {'prov': 'http://www.w3.org/ns/prov#', 'dcterms': 'http://purl.org/dc/terms/',
                     'xsd': 'http://www.w3.org/2001/XMLSchema#'},
        '@graph': [
            {'@id': '#snapshot', '@type': 'prov:Entity', 'dcterms:title': f'Project Sidewalk data snapshot {version}',
             'prov:wasGeneratedBy': {'@id': '#build'}, 'prov:wasDerivedFrom': used},
            {'@id': '#build', '@type': 'prov:Activity',
             'prov:startedAtTime': time(min(source['fetch']['started_at'] for source in sources)),
             'prov:endedAtTime': time(built_at), 'prov:used': used, 'prov:wasAssociatedWith': {'@id': '#builder'}},
            {'@id': '#builder', '@type': 'prov:SoftwareAgent', 'dcterms:title': 'tools/snapshot/build_snapshot.py',
             'dcterms:source': REPOSITORY, 'dcterms:hasVersion': commit},
            *apis,
        ],
    }


def build_package(raw, work, version, only=(), previous=None, commit='unknown', now=utc_now, log=print):
    """
    Turns the downloads in `raw` into the package folder; returns its path. The package covers the public cities,
    narrowed to the ids in `only` when it names any, and every one of them must be downloaded. `previous` is the
    package folder of the snapshot before this one, for the changelog; `commit` names the code doing the building.
    """
    earlier = read_previous(previous) if previous else None
    if not (raw / 'cities.json').exists():
        raise SnapshotError(f'nothing is downloaded in {raw}. Run without --build-only.')
    cities = public_cities(read_json(raw / 'cities.json')['cities'], only)
    if not cities:
        raise SnapshotError('the city list has no public city')
    missing = [city['city_id'] for city in cities if not (raw / city['city_id'] / FETCH_MARKER).exists()]
    if missing:
        raise SnapshotError(f'not downloaded: {", ".join(missing)}. Run without --build-only to fetch them, or pass '
                            '--city for each city the package should hold.')
    if not (raw / 'columns.json').exists():
        raise SnapshotError(f'{raw} has no columns.json: the download did not finish. Run without --build-only.')
    hints = read_json(raw / 'columns.json')
    # Built beside the last package and swapped in at the end, so a build that fails leaves that one as it was.
    package = work / 'building'
    parts_root = work / 'parts'
    for folder in (package, parts_root):
        shutil.rmtree(folder, ignore_errors=True)
        folder.mkdir(parents=True)
    datasets = {city['city_id']: read_json(raw / city['city_id'] / 'dataset.json') for city in cities}
    as_of = {city_id: datetime.fromisoformat(dataset['data_as_of']) for city_id, dataset in datasets.items()}
    included = work / 'cities.json'
    write_json(included, cities)

    tables, rows_by_city, problems = {}, {}, []
    for table in TABLES:
        if table.per_city:
            sources = [(city['city_id'], raw / city['city_id'] / table.file,
                        as_of[city['city_id']] if table.time_column else None) for city in cities]
        else:
            sources = [(None, included, None)]
        parts, newer = flatten_table(table, sources, hints.get(table.name), parts_root / table.name,
                                     package / f'{table.name}.csv.gz')
        rows = {}
        for part in parts:
            rows[part['city_id']] = rows.get(part['city_id'], 0) + part['rows']
        if table.count_key:
            problems += count_problems(table, rows, newer, datasets)
        if not parts:
            (package / f'{table.name}.csv.gz').unlink()
            log(f'{table.name}: no rows, left out')
            continue
        schema = final_schema(parts)
        write_parquet(parts, schema, package / f'{table.name}.parquet')
        if table.per_city:
            rows_by_city[table.name] = rows
        tables[table.name] = {
            'endpoint': f'/v3/api/{table.endpoint}',
            'rows': sum(rows.values()),
            'columns': [{'name': field.name, 'type': 'geometry' if field.name == 'geometry' else str(field.type)}
                        for field in schema],
        }
        log(f'{table.name}: {tables[table.name]["rows"]:,} rows')
    if problems:
        raise SnapshotError('row counts disagree with the API (delete these cities\' folders under raw/ and run '
                            'again):\n  ' + '\n  '.join(problems))

    built_at = now()
    sources = [{
        'city_id': city['city_id'],
        'url': city['url'],
        'fetch': {key: read_json(raw / city['city_id'] / FETCH_MARKER)[key] for key in ('started_at', 'finished_at')},
        'rows': {name: rows.get(city['city_id'], 0) for name, rows in rows_by_city.items()},
        'dataset': datasets[city['city_id']],
    } for city in cities]
    write_json(package / 'schema.json', {'snapshot': version, 'built_at': built_at, 'tables': tables})
    write_json(package / 'sources.json', sources)
    write_json(package / 'provenance.jsonld', provenance(version, built_at, sources, commit))
    (package / 'README.md').write_text(readme(version, built_at, sources, tables), encoding='utf-8')
    (package / 'CHANGELOG.md').write_text(changelog(version, built_at, sources, tables, earlier), encoding='utf-8')
    checksums = [f'{sha256_of(path)}  {path.name}\n' for path in sorted(package.iterdir())]
    (package / 'checksums.sha256').write_text(''.join(checksums), encoding='utf-8')
    shutil.rmtree(parts_root)
    included.unlink()
    finished = work / f'project-sidewalk-data-{version}'
    shutil.rmtree(finished, ignore_errors=True)
    package.rename(finished)
    return finished


def parse_args(argv):
    """The command line."""
    parser = argparse.ArgumentParser(description='Build a data snapshot of every public city from the public API.')
    parser.add_argument('--version', required=True, help='the snapshot\'s name, e.g. 2027-Q1')
    parser.add_argument('--out', default=str(REPO_ROOT / 'snapshots'), help='where snapshots are built')
    parser.add_argument('--api', default=DEFAULT_API, help='a public city\'s site, asked for the list of cities')
    parser.add_argument('--city', action='append', default=[], help='only this city id; repeat for more')
    fetching = parser.add_mutually_exclusive_group()
    fetching.add_argument('--build-only', action='store_true', help='download nothing; repack what is there')
    fetching.add_argument('--refetch', action='store_true', help='download again every city this run covers')
    # Required on every run, so a rerun can't quietly start the changelog over.
    start = parser.add_mutually_exclusive_group(required=True)
    start.add_argument('--first', action='store_true', help='this is the first snapshot; its changelog starts here')
    start.add_argument('--previous', help='the package folder of the snapshot before this one, for the changelog')
    parser.add_argument('--commit', default='unknown', help='the git commit of this code, recorded in the package')
    args = parser.parse_args(argv)
    if not VERSION.fullmatch(args.version):
        parser.error('--version may hold letters, digits, dots, dashes and underscores')
    return args


def main(argv=None, session=None, sleep=time.sleep, now=utc_now):
    """Downloads and builds one snapshot; returns the exit status."""
    args = parse_args(argv)
    work = Path(args.out) / args.version
    raw = work / 'raw'
    try:
        if not args.build_only:
            fetch_all(session or new_session(), args.api, raw, args.city, args.refetch, sleep, now)
        package = build_package(raw, work, args.version, args.city, args.previous, args.commit, now)
    except SnapshotError as error:
        print(f'ERROR: {error}', file=sys.stderr)
        return 1
    print(f'Built {package}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
