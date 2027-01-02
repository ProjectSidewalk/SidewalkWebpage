"""
Unit tests for tools/snapshot/build_snapshot.py (#5054): the downloads and their retries, the streaming JSON reader,
how a record becomes columns, the Parquet and CSV writers, the row-count check, and `main` end to end. The API is
faked and every file lives in `tmp_path`.
"""
import csv
import gzip
import json
from datetime import datetime, timezone

import geopandas
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
import requests

import build_snapshot as bs

API = 'https://alpha.example'
NOW = '2026-01-02T00:00:00Z'


class FakeResponse:
    """A streamed response that hands its body over in two chunks."""

    def __init__(self, status_code, body=b''):
        self.status_code = status_code
        self.body = body

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False

    def iter_content(self, _size):
        half = len(self.body) // 2
        yield self.body[:half]
        yield self.body[half:]


class FakeSession:
    """Answers `(url, filetype)` from `routes`; a list is answered one item per request, an exception is raised."""

    def __init__(self, routes):
        self.routes = routes
        self.requests = []

    def get(self, url, params, stream, timeout):
        self.requests.append((url, dict(params)))
        assert stream and timeout == bs.TIMEOUT_S and params['utm_source'] == 'team'
        answer = self.routes[(url, params.get('filetype'))]
        if isinstance(answer, list):
            answer = answer.pop(0)
        if isinstance(answer, Exception):
            raise answer
        if isinstance(answer, int):
            return FakeResponse(answer)
        return FakeResponse(200, answer.encode())


def feature(properties, geometry):
    return {'type': 'Feature', 'geometry': geometry, 'properties': properties}


def point(lng, lat):
    return {'type': 'Point', 'coordinates': [lng, lat]}


def collection(*features):
    return json.dumps({'type': 'FeatureCollection', 'features': list(features)})


def city_row(city_id, visibility='public'):
    url = f'https://{city_id}.example' if visibility == 'public' else ''
    return {'city_id': city_id, 'url': url, 'visibility': visibility, 'bounds': {'north': 2, 'south': 1.5}}


def dataset(city_id, labels):
    return {
        'city_id': city_id, 'city_name': city_id.title(), 'data_as_of': '2026-01-01T12:00:00Z',
        'record_counts': {'labels': labels, 'validations': 1, 'label_edits': 0, 'label_clusters': 1, 'streets': 1,
                          'regions': 1},
        'license': {'name': 'CC0 1.0'}, 'citation': {'text': 'Cite the paper.'},
        'taxonomy_version': '1', 'labeling_protocol_version': '1',
        'clustering': {'code_version': '1', 'thresholds_m': {'CurbRamp': 7.5}, 'latest_run': NOW},
        'docs_url': f'https://{city_id}.example/api',
    }


def label(label_id, made, lng, lat, zoom=2):
    fields = {'label_id': label_id, 'tags': ['narrow'], 'time_created': made, 'zoom': zoom, 'ai_label': None}
    return feature(fields, point(lng, lat))


def city_routes(city_id, labels, dataset_labels):
    """One city's answers: `labels` features, and a dataset summary that counts `dataset_labels` of them."""
    base = f'https://{city_id}.example/v3/api'
    line = {'type': 'LineString', 'coordinates': [[0, 0], [1, 1]]}
    square = {'type': 'Polygon', 'coordinates': [[[0, 0], [0, 1], [1, 1], [0, 0]]]}
    return {
        (f'{base}/dataset', None): json.dumps(dataset(city_id, dataset_labels)),
        (f'{base}/rawLabels', 'geojson'): collection(*labels),
        (f'{base}/validations', 'json'): json.dumps(
            [{'label_validation_id': 1, 'label_id': 1, 'end_timestamp': '2026-01-01T00:00:01-08:00'}]),
        (f'{base}/labelEdits', 'json'): '[]',
        (f'{base}/labelClusters', 'geojson'): collection(
            feature({'label_cluster_id': 1, 'tag_counts': {'narrow': 2}}, point(3, 4))),
        (f'{base}/streets', 'geojson'): collection(
            feature({'street_edge_id': 1, 'osm_ways': [{'osm_way_id': 9}]}, line)),
        (f'{base}/regions', 'geojson'): collection(feature({'region_id': 1, 'name': 'Old Town'}, square)),
        (f'{base}/userStats', 'json'): json.dumps(
            [{'user_id': 'u1', 'stats_by_label_type': {'CurbRamp': {'labels': 3}}}]),
        (f'{base}/labelTypes', 'json'): json.dumps({'status': 'OK', 'label_types': [{'name': 'CurbRamp'}]}),
        (f'{base}/labelTags', 'json'): json.dumps(
            {'status': 'OK', 'label_tags': [{'id': 1, 'tag': 'narrow', 'mutually_exclusive_with': []}]}),
    }


def csv_routes(city_id):
    """The CSV downloads the column names and decimal hints are read from."""
    base = f'https://{city_id}.example/v3/api'
    return {
        (f'{base}/rawLabels', 'csv'): 'label_id,tags,time_created,zoom,ai_label.model_id,latitude,longitude\n'
                                      '1,"[""narrow""]",2026-01-01T00:00:00Z,2.0,,47.5,-122.25\n',
        (f'{base}/validations', 'csv'): 'label_validation_id,label_id,end_timestamp\n',
        (f'{base}/labelEdits', 'csv'): 'label_edit_id\n',
        (f'{base}/labelClusters', 'csv'): 'label_cluster_id,tag_counts,avg_latitude,avg_longitude\n',
        (f'{base}/streets', 'csv'): 'street_edge_id,osm_ways,start_point\n',
        (f'{base}/regions', 'csv'): 'region_id,name,center_point\n',
        (f'{base}/userStats', 'csv'): 'user_id,stats_by_label_type.CurbRamp.labels\n',
    }


def fake_api(beta_dataset_labels=1):
    """Two public cities and a private one. Alpha has two labels, one newer than its summary; beta has the most."""
    cities = {'status': 'OK', 'cities': [city_row('alpha'), city_row('hidden', 'private'), city_row('beta')]}
    alpha = [label(1, '2026-01-01T00:00:00Z', -122.25, 47.5), label(2, '2026-01-01T13:00:00Z', -122.5, 47.75, 1.5)]
    beta = [label(1, '2025-06-01T00:00:00.5Z', -87.5, 41.75)]
    return FakeSession({
        (f'{API}/v3/api/cities', 'json'): json.dumps(cities),
        **city_routes('alpha', alpha, 1),
        **city_routes('beta', beta, beta_dataset_labels),
        **csv_routes('alpha'),
        **csv_routes('beta'),
        (f'{API}/v3/api/cities', 'csv'): 'city_id,url,visibility,bounds.north,bounds.south\na,b,public,2.0,1.5\n',
    })


def read_csv(path):
    with gzip.open(path, 'rt', newline='', encoding='utf-8') as file:
        return list(csv.reader(file))


def run(tmp_path, *args, session=None, version='test'):
    start = [] if '--previous' in args else ['--first']
    return bs.main(['--version', version, '--out', str(tmp_path), '--api', API, *start, *args],
                   session=session or fake_api(), sleep=lambda _: None, now=lambda: NOW)


# ---------------------------------------------------------------------------------------------------------------------
# Downloading
# ---------------------------------------------------------------------------------------------------------------------

def test_utc_now_is_written_like_the_apis_times():
    assert datetime.fromisoformat(bs.utc_now()).tzinfo == timezone.utc and bs.utc_now().endswith('Z')


def test_new_session_says_who_is_asking():
    agent = bs.new_session().headers['User-Agent']
    assert agent.startswith('ProjectSidewalk-snapshot')
    assert 'bot' not in agent.lower()   # The API log files a "bot" under crawlers (#5533).


def test_download_writes_the_file_and_its_checksum(tmp_path):
    session = FakeSession({('https://x/y', 'json'): 'hello'})
    result = bs.download(session, 'https://x/y', {'filetype': 'json'}, tmp_path / 'y.json')
    assert (tmp_path / 'y.json').read_text() == 'hello'
    assert result == {'bytes': 5, 'sha256': bs.sha256_of(tmp_path / 'y.json')}
    assert not (tmp_path / 'y.json.part').exists()
    assert session.requests == [('https://x/y', {'filetype': 'json', 'utm_source': 'team'})]


def test_download_retries_a_server_error_and_a_dropped_connection(tmp_path):
    session = FakeSession({('https://x/y', None): [503, requests.ConnectionError('reset'), 'ok']})
    waits = []
    bs.download(session, 'https://x/y', {}, tmp_path / 'y', sleep=waits.append)
    assert (tmp_path / 'y').read_text() == 'ok'
    assert waits == list(bs.RETRY_WAITS_S)


def test_download_gives_up_after_the_last_wait(tmp_path):
    session = FakeSession({('https://x/y', None): [503, 503, 502]})
    with pytest.raises(bs.SnapshotError, match='could not download https://x/y: HTTP 502'):
        bs.download(session, 'https://x/y', {}, tmp_path / 'y', sleep=lambda _: None)


def test_download_does_not_retry_a_refusal(tmp_path):
    session = FakeSession({('https://x/y', None): [404, 'never asked']})
    with pytest.raises(bs.SnapshotError, match='answered HTTP 404'):
        bs.download(session, 'https://x/y', {}, tmp_path / 'y', sleep=lambda _: None)
    assert len(session.requests) == 1


def test_public_cities_drops_private_ones_and_narrows_to_the_asked():
    cities = [city_row('alpha'), city_row('hidden', 'private'), city_row('beta')]
    assert [city['city_id'] for city in bs.public_cities(cities, [])] == ['alpha', 'beta']
    assert [city['city_id'] for city in bs.public_cities(cities, ['beta'])] == ['beta']
    with pytest.raises(bs.SnapshotError, match='not a public city: hidden, nowhere'):
        bs.public_cities(cities, ['nowhere', 'hidden', 'alpha'])


def test_fetch_city_downloads_once(tmp_path):
    session = fake_api()
    assert bs.fetch_city(session, city_row('alpha'), tmp_path, now=lambda: NOW)
    marker = bs.read_json(tmp_path / 'alpha' / bs.FETCH_MARKER)
    assert marker['started_at'] == marker['finished_at'] == NOW
    assert sorted(marker['files']) == sorted(
        ['dataset.json'] + [table.file for table in bs.TABLES if table.per_city])
    options = {url.rsplit('/', 1)[1]: params for url, params in session.requests}
    assert options['rawLabels'] == {'filetype': 'geojson', 'includeTagsConfidence': 'true', 'utm_source': 'team'}
    assert options['streets'] == {'filetype': 'geojson', 'utm_source': 'team'}
    asked = len(session.requests)
    assert not bs.fetch_city(session, city_row('alpha'), tmp_path)
    assert len(session.requests) == asked


def test_csv_columns_names_the_decimal_ones(tmp_path):
    path = tmp_path / 't.csv'
    path.write_text('id,zoom,grade,note,tiny\n1,2.0,,"a, b",1.5E-4\n2,,-0.25,3,\n')
    assert bs.csv_columns(path) == {'names': ['id', 'zoom', 'grade', 'note', 'tiny'],
                                    'decimal': ['zoom', 'grade', 'tiny']}


def csv_requests(session):
    return [url for url, params in session.requests if params.get('filetype') == 'csv']


def test_fetch_all_reads_the_column_names_from_the_largest_city(tmp_path):
    session = fake_api(beta_dataset_labels=50)
    lines = []
    bs.fetch_all(session, API, tmp_path, [], sleep=lambda _: None, now=lambda: NOW, log=lines.append)
    assert lines == ['[1/2] alpha: downloaded', '[2/2] beta: downloaded']
    assert len(csv_requests(session)) == 8
    assert all(url.startswith('https://beta.example') for url in csv_requests(session) if 'cities' not in url)
    columns = bs.read_json(tmp_path / 'columns.json')
    assert columns['labels']['decimal'] == ['zoom', 'latitude', 'longitude']
    assert 'label_types' not in columns
    assert not list(tmp_path.glob('*.csv'))

    asked = len(session.requests)
    bs.fetch_all(session, API, tmp_path, [], sleep=lambda _: None, now=lambda: NOW, log=lines.append)
    assert lines[2:] == ['[1/2] alpha: already downloaded', '[2/2] beta: already downloaded']
    assert len(session.requests) == asked + 1   # Only the city list is asked for again.


def test_fetch_all_reads_the_column_names_again_with_any_new_download(tmp_path):
    session = fake_api()
    quiet = {'sleep': lambda _: None, 'now': lambda: NOW, 'log': lambda _: None}
    bs.fetch_all(session, API, tmp_path, [], **quiet)
    stale = {'labels': {'names': ['label_id'], 'decimal': []}}
    bs.write_json(tmp_path / 'columns.json', stale)

    bs.shutil.rmtree(tmp_path / 'alpha')
    bs.fetch_all(session, API, tmp_path, [], **quiet)
    assert len(csv_requests(session)) == 16 and bs.read_json(tmp_path / 'columns.json') != stale

    (tmp_path / 'columns.json').unlink()
    bs.fetch_all(session, API, tmp_path, [], **quiet)
    assert len(csv_requests(session)) == 24


# ---------------------------------------------------------------------------------------------------------------------
# Reading the downloads
# ---------------------------------------------------------------------------------------------------------------------

@pytest.mark.parametrize('text', [
    '[{"a":1},{"a":2},{"a":3}]',
    '{"type":"FeatureCollection","features":[{"a":1},{"a":2},{"a":3}]}',
    '{"status":"OK","rows":[{"a":1}, {"a":2},\n{"a":3}]}',
])
def test_iter_records_reads_every_shape_the_api_writes(tmp_path, text):
    (tmp_path / 'rows.json').write_text(text)
    assert list(bs.iter_records(tmp_path / 'rows.json')) == [{'a': 1}, {'a': 2}, {'a': 3}]


@pytest.mark.parametrize('chunk_chars', [1, 2, 7, 9])
def test_iter_records_reads_across_chunk_edges(tmp_path, chunk_chars):
    (tmp_path / 'rows.json').write_text('[{"a":1},{"a":2},{"a":3}]')
    assert list(bs.iter_records(tmp_path / 'rows.json', chunk_chars)) == [{'a': 1}, {'a': 2}, {'a': 3}]


def test_iter_records_reads_an_empty_array(tmp_path):
    (tmp_path / 'rows.json').write_text('[]')
    assert list(bs.iter_records(tmp_path / 'rows.json')) == []


@pytest.mark.parametrize('text, message', [
    ('{"status":"error"}', 'holds no JSON array'),
    ('[{"a":1},{"a":2', 'is cut off'),
    ('[{"a":1},', 'is cut off'),
])
def test_iter_records_refuses_a_broken_download(tmp_path, text, message):
    (tmp_path / 'rows.json').write_text(text)
    with pytest.raises(bs.SnapshotError, match=message):
        list(bs.iter_records(tmp_path / 'rows.json'))


def test_resolve_columns_follows_the_csv_header():
    fields = {'label_id': 1, 'ai_label': None, 'tag_counts': {'narrow': 1}}
    names = ['label_id', 'ai_label.model_id', 'tag_counts', 'start_point', 'latitude', 'avg_longitude']
    assert bs.resolve_columns(names, fields, True) == [
        ('label_id', ('label_id',)), ('ai_label.model_id', ('ai_label', 'model_id')), ('tag_counts', ('tag_counts',)),
        ('latitude', 1), ('avg_longitude', 0),
    ]
    assert [name for name, _ in bs.resolve_columns(names, fields, False)] == [
        'label_id', 'ai_label.model_id', 'tag_counts']


def test_resolve_columns_without_a_header_takes_the_json_keys():
    assert bs.resolve_columns(None, {'name': 'CurbRamp', 'color': '#90C31F'}, False) == [
        ('name', ('name',)), ('color', ('color',))]


def test_resolve_columns_refuses_a_field_the_header_lacks():
    with pytest.raises(bs.SnapshotError, match='fields the CSV header lacks: extra, more'):
        bs.resolve_columns(['label_id'], {'label_id': 1, 'more': 2, 'extra': 3}, False)


def test_cell_reads_a_record():
    fields = {'id': 7, 'ok': True, 'zoom': 2, 'ai': {'model': 'm', 'deep': {'x': 1}}, 'gone': None,
              'counts': {'narrow': 2, 'é': 1}}
    assert bs.cell(fields, None, ('id',), False) == 7
    assert bs.cell(fields, None, ('zoom',), True) == 2.0 and isinstance(bs.cell(fields, None, ('zoom',), True), float)
    assert bs.cell(fields, None, ('ok',), True) is True
    assert bs.cell(fields, None, ('ai', 'model'), False) == 'm'
    assert bs.cell(fields, None, ('gone', 'model'), False) is None
    assert bs.cell(fields, None, ('ai', 'missing'), False) is None
    assert bs.cell(fields, None, ('counts',), False) == '{"narrow":2,"é":1}'
    assert bs.cell(fields, point(-122.5, 47.25), 1, True) == 47.25
    assert bs.cell(fields, point(-122.5, 47.25), 0, True) == -122.5
    assert bs.cell(fields, None, 0, True) is None
    assert bs.cell(fields, {'type': 'LineString', 'coordinates': [[0, 0], [1, 1]]}, 0, True) is None


def test_csv_cell_matches_the_apis_csv():
    assert [bs.csv_cell(value) for value in (None, True, False, ['a', 'é'], [], 'text', 2.0, 3)] == [
        '', 'true', 'false', '["a","é"]', '[]', 'text', 2.0, 3]


# ---------------------------------------------------------------------------------------------------------------------
# Building a table
# ---------------------------------------------------------------------------------------------------------------------

class Rows:
    """Stands in for the CSV writer."""

    def __init__(self):
        self.rows = []

    def writerows(self, rows):
        self.rows += [list(row) for row in rows]


def test_write_part_with_shapes(tmp_path):
    values = {'id': [1, 2, 3], 'made': ['2026-01-01T00:00:00Z', None, '2026-01-02T00:00Z'], 'note': ['x', 'y', None],
              'tags': [['a'], [], ['b', 'c']]}
    geometries = [json.dumps(point(-122.5, 47.25)), None, json.dumps(point(-87.5, 41.75))]
    writer = Rows()
    facts = bs.write_part(tmp_path / 'p.arrow', 'alpha', values, geometries, writer)
    assert facts['rows'] == 3 and facts['city_id'] == 'alpha'
    assert facts['time_like'] == {'made': True, 'note': False}
    assert facts['geometry_types'] == {'Point'}
    assert facts['bounds'] == [-122.5, 41.75, -87.5, 47.25]
    assert facts['schema'].names == ['city_id', 'id', 'made', 'note', 'tags', 'geometry']
    assert writer.rows == [
        ['alpha', 1, '2026-01-01T00:00:00Z', 'x', '["a"]', 'POINT (-122.5 47.25)'],
        ['alpha', 2, '', 'y', '[]', ''],
        ['alpha', 3, '2026-01-02T00:00Z', '', '["b","c"]', 'POINT (-87.5 41.75)'],
    ]
    assert bs.feather.read_table(str(tmp_path / 'p.arrow')).column('geometry').null_count == 1


def test_write_part_without_a_city_or_any_shape(tmp_path):
    writer = Rows()
    facts = bs.write_part(tmp_path / 'p.arrow', None, {'city_id': ['alpha']}, None, writer)
    assert facts['schema'].names == ['city_id'] and writer.rows == [['alpha']]
    assert facts['bounds'] is None and facts['geometry_types'] == set()

    shapeless = bs.write_part(tmp_path / 'q.arrow', 'alpha', {'id': [1]}, [None], writer)
    assert shapeless['bounds'] is None and shapeless['geometry_types'] == set()


def test_write_part_names_a_column_of_mixed_kinds(tmp_path):
    with pytest.raises(bs.SnapshotError, match='column speed mixes kinds of value'):
        bs.write_part(tmp_path / 'p.arrow', 'alpha', {'speed': [25, '25 mph']}, None, Rows())


def test_flatten_table_splits_big_cities_and_counts_newer_rows(tmp_path, monkeypatch):
    monkeypatch.setattr(bs, 'PART_ROWS', 2)
    made = ['2026-01-01T00:00:00Z', None, '2026-01-01T13:00:00Z', '2026-01-01T12:30:00+00:00', '2026-01-01T11:00:00Z']
    (tmp_path / 'alpha.geojson').write_text(collection(*(
        feature({'label_id': number, 'time_created': when}, point(number, number))
        for number, when in enumerate(made, 1))))
    (tmp_path / 'beta.geojson').write_text(collection())
    (tmp_path / 'gamma.geojson').write_text(collection(
        feature({'label_id': 1, 'time_created': '2025-01-01T00:00:00Z'}, point(9, 9)),
        feature({'label_id': 2, 'time_created': '2025-01-01T00:00:00Z'}, point(8, 8))))
    as_of = datetime(2026, 1, 1, 12, tzinfo=timezone.utc)
    sources = [(name, tmp_path / f'{name}.geojson', as_of) for name in ('alpha', 'beta', 'gamma')]
    hint = {'names': ['label_id', 'time_created', 'latitude', 'longitude'], 'decimal': ['latitude', 'longitude']}

    parts, newer = bs.flatten_table(bs.TABLES[0], sources, hint, tmp_path / 'parts', tmp_path / 'labels.csv.gz')

    assert [(part['city_id'], part['rows']) for part in parts] == [
        ('alpha', 2), ('alpha', 2), ('alpha', 1), ('gamma', 2)]
    assert newer == {'alpha': 2}
    rows = read_csv(tmp_path / 'labels.csv.gz')
    assert rows[0] == ['city_id', 'label_id', 'time_created', 'latitude', 'longitude', 'geometry']
    assert rows[1] == ['alpha', '1', '2026-01-01T00:00:00Z', '1.0', '1.0', 'POINT (1 1)']
    assert len(rows) == 8


@pytest.mark.parametrize('later', [{'label_id': 2, 'severity': 3}, {'label_id': 2, 'time_created': None, 'new': 1}])
def test_flatten_table_refuses_a_record_with_other_fields_than_the_first(tmp_path, later):
    first = {'label_id': 1, 'time_created': None, 'severity': None}
    (tmp_path / 'alpha.geojson').write_text(collection(feature(first, point(1, 1))))
    (tmp_path / 'beta.geojson').write_text(collection(feature(later, point(2, 2))))
    sources = [(name, tmp_path / f'{name}.geojson', None) for name in ('alpha', 'beta')]
    hint = {'names': ['label_id', 'time_created', 'severity', 'new'], 'decimal': []}
    with pytest.raises(bs.SnapshotError, match="beta.geojson has a record whose fields are not the first record's"):
        bs.flatten_table(bs.TABLES[0], sources, hint, tmp_path / 'parts', tmp_path / 'labels.csv.gz')


def test_flatten_table_of_plain_records_without_a_city(tmp_path):
    (tmp_path / 'cities.json').write_text(json.dumps([city_row('alpha'), city_row('beta')]))
    hint = {'names': ['city_id', 'url', 'visibility', 'bounds.north', 'bounds.south'],
            'decimal': ['bounds.north', 'bounds.south']}
    parts, newer = bs.flatten_table(bs.TABLES[-1], [(None, tmp_path / 'cities.json', None)], hint, tmp_path / 'parts',
                                    tmp_path / 'cities.csv.gz')
    assert newer == {} and [part['rows'] for part in parts] == [2]
    assert read_csv(tmp_path / 'cities.csv.gz') == [
        ['city_id', 'url', 'visibility', 'bounds.north', 'bounds.south'],
        ['alpha', 'https://alpha.example', 'public', '2.0', '1.5'],
        ['beta', 'https://beta.example', 'public', '2.0', '1.5'],
    ]


def test_without_nulls_fills_in_text():
    nested = pa.list_(pa.struct([('a', pa.null()), ('b', pa.int64())]))
    assert bs.without_nulls(pa.null()) == pa.string()
    assert bs.without_nulls(pa.list_(pa.null())) == pa.list_(pa.string())
    assert bs.without_nulls(nested) == pa.list_(pa.struct([('a', pa.string()), ('b', pa.int64())]))
    assert bs.without_nulls(pa.float64()) == pa.float64()


def part(schema, time_like, bounds=None, geometry_types=()):
    return {'schema': pa.schema(schema), 'time_like': time_like, 'bounds': bounds,
            'geometry_types': set(geometry_types)}


def test_final_schema_takes_the_widest_type_and_finds_timestamps():
    parts = [
        part([('n', pa.int64()), ('made', pa.string()), ('seen', pa.string()), ('note', pa.null()),
              ('tags', pa.list_(pa.null()))], {'made': True, 'seen': True}),
        part([('n', pa.float64()), ('made', pa.null()), ('seen', pa.string()), ('note', pa.null()),
              ('tags', pa.list_(pa.string()))], {'seen': False}),
    ]
    schema = bs.final_schema(parts)
    assert [(field.name, field.type) for field in schema] == [
        ('n', pa.float64()), ('made', bs.TIMESTAMP), ('seen', pa.string()), ('note', pa.string()),
        ('tags', pa.list_(pa.string())),
    ]
    assert schema.metadata is None


def test_final_schema_describes_the_shapes():
    columns = [('id', pa.int64()), ('geometry', pa.binary())]
    parts = [part(columns, {}, [-122.5, 47.25, -122.25, 47.5], ['Point']),
             part(columns, {}, [-87.75, 41.5, -87.5, 41.75], ['Point', 'MultiPolygon']), part(columns, {})]
    geo = json.loads(bs.final_schema(parts).metadata[b'geo'])
    assert geo == {'version': '1.1.0', 'primary_column': 'geometry', 'columns': {'geometry': {
        'encoding': 'WKB', 'geometry_types': ['MultiPolygon', 'Point'], 'bbox': [-122.5, 41.5, -87.5, 47.5]}}}

    shapeless = json.loads(bs.final_schema([part(columns, {})]).metadata[b'geo'])['columns']['geometry']
    assert shapeless == {'encoding': 'WKB', 'geometry_types': []}


def test_count_problems_allows_only_rows_newer_than_the_summary():
    datasets = {name: dataset(name, 100) for name in ('ok', 'newer', 'short', 'long', 'empty')}
    rows = {'ok': 100 - bs.COUNT_SLACK, 'newer': 130, 'short': 100 - bs.COUNT_SLACK - 1, 'long': 100 + 26}
    newer = {'newer': 25, 'long': 20}
    problems = bs.count_problems(bs.TABLES[0], rows, newer, datasets)
    assert problems == [
        'short labels: the API counted 100 rows at 2026-01-01T12:00:00Z, the download has 94 (0 newer than that)',
        'long labels: the API counted 100 rows at 2026-01-01T12:00:00Z, the download has 126 (20 newer than that)',
        'empty labels: the API counted 100 rows at 2026-01-01T12:00:00Z, the download has 0 (0 newer than that)',
    ]


def test_count_problems_never_lets_a_small_table_vanish():
    labels, regions = bs.TABLES[0], next(table for table in bs.TABLES if table.name == 'regions')
    datasets = {name: dataset(name, 3) for name in ('few', 'none')}
    datasets['none']['record_counts'].update(labels=0, regions=0)
    assert bs.count_problems(labels, {'few': 2}, {}, datasets) == []
    assert [line.split(':')[0] for line in bs.count_problems(labels, {}, {}, datasets)] == ['few labels']

    for city in ('few', 'none'):
        datasets[city]['record_counts']['regions'] = 40
    wrong = bs.count_problems(regions, {'few': 39, 'none': 41}, {}, datasets)
    assert [line.split(':')[0] for line in wrong] == ['few regions', 'none regions']
    assert bs.count_problems(regions, {'few': 40, 'none': 40}, {}, datasets) == []


# ---------------------------------------------------------------------------------------------------------------------
# The whole run
# ---------------------------------------------------------------------------------------------------------------------

def first_data_page_type(path):
    """
    The kind of page a Parquet file's first column starts with: 0 in the 1.0 layout, 3 in the 2.0 one, which some
    readers can't open. Read from the file's own bytes, since a test that reads the table back with the pyarrow that
    wrote it passes either way.
    """
    offset = pq.read_metadata(path).row_group(0).column(0).data_page_offset
    with open(path, 'rb') as file:
        file.seek(offset)
        field, page_type = file.read(2)
    assert field == 0x15   # A page header opens with its type: field 1, a 32-bit integer.
    return page_type >> 1  # Integers are stored doubled, so that small negative ones stay short.


def test_main_builds_a_complete_package(tmp_path, capsys):
    assert run(tmp_path, '--commit', 'abc123') == 0
    package = tmp_path / 'test' / 'project-sidewalk-data-test'
    assert f'Built {package}' in capsys.readouterr().out
    names = sorted(path.name for path in package.iterdir())
    tables = [table.name for table in bs.TABLES if table.name != 'label_edits']   # No city has an edit.
    assert names == sorted(['CHANGELOG.md', 'README.md', 'checksums.sha256', 'provenance.jsonld', 'schema.json',
                            'sources.json']
                           + [f'{table}.{kind}' for table in tables for kind in ('parquet', 'csv.gz')])
    assert not (tmp_path / 'test' / 'parts').exists()

    labels = geopandas.read_parquet(package / 'labels.parquet')
    assert labels.crs.to_string() == 'OGC:CRS84'
    assert list(labels.columns) == ['city_id', 'label_id', 'tags', 'time_created', 'zoom', 'ai_label.model_id',
                                    'latitude', 'longitude', 'geometry']
    assert list(labels['city_id']) == ['alpha', 'alpha', 'beta']
    assert list(labels['zoom']) == [2.0, 1.5, 2.0]
    assert labels['time_created'].iloc[2] == datetime(2025, 6, 1, 0, 0, 0, 500000, tzinfo=timezone.utc)
    assert (labels.geometry.x == labels['longitude']).all() and (labels.geometry.y == labels['latitude']).all()
    assert pq.read_metadata(package / 'labels.parquet').num_row_groups == 2
    assert first_data_page_type(package / 'labels.parquet') == 0

    assert read_csv(package / 'labels.csv.gz')[:2] == [
        ['city_id', 'label_id', 'tags', 'time_created', 'zoom', 'ai_label.model_id', 'latitude', 'longitude',
         'geometry'],
        ['alpha', '1', '["narrow"]', '2026-01-01T00:00:00Z', '2.0', '', '47.5', '-122.25', 'POINT (-122.25 47.5)'],
    ]
    assert read_csv(package / 'label_clusters.csv.gz')[1] == ['alpha', '1', '{"narrow":2}', '4.0', '3.0', 'POINT (3 4)']
    assert read_csv(package / 'streets.csv.gz')[:2] == [
        ['city_id', 'street_edge_id', 'osm_ways', 'geometry'],
        ['alpha', '1', '[{"osm_way_id":9}]', 'LINESTRING (0 0, 1 1)']]
    assert read_csv(package / 'user_stats.csv.gz')[1] == ['alpha', 'u1', '3']
    assert read_csv(package / 'cities.csv.gz')[1:] == [
        ['alpha', 'https://alpha.example', 'public', '2.0', '1.5'],
        ['beta', 'https://beta.example', 'public', '2.0', '1.5']]
    validations = pq.read_table(package / 'validations.parquet')
    assert validations['end_timestamp'][0].as_py() == datetime(2026, 1, 1, 8, 0, 1, tzinfo=timezone.utc)
    assert pq.read_table(package / 'label_tags.parquet').schema.field('mutually_exclusive_with').type == pa.list_(
        pa.string())

    schema = bs.read_json(package / 'schema.json')
    assert schema['snapshot'] == 'test' and schema['built_at'] == NOW
    assert schema['tables']['labels']['rows'] == 3
    assert schema['tables']['labels']['endpoint'] == '/v3/api/rawLabels'
    assert {'name': 'geometry', 'type': 'geometry'} in schema['tables']['labels']['columns']
    assert {'name': 'time_created', 'type': 'timestamp[us, tz=UTC]'} in schema['tables']['labels']['columns']

    sources = bs.read_json(package / 'sources.json')
    assert [source['city_id'] for source in sources] == ['alpha', 'beta']
    assert sources[0]['rows']['labels'] == 2 and sources[0]['rows']['label_tags'] == 1
    assert 'cities' not in sources[0]['rows']
    assert sources[0]['fetch'] == {'started_at': NOW, 'finished_at': NOW}
    assert sources[1]['dataset']['city_name'] == 'Beta' and sources[1]['url'] == 'https://beta.example'
    assert (package / 'CHANGELOG.md').read_text() == '# Changelog\n\n## test (2026-01-02)\n\nFirst snapshot.\n'

    graph = {node['@id']: node for node in bs.read_json(package / 'provenance.jsonld')['@graph']}
    assert graph['#builder']['dcterms:hasVersion'] == 'abc123'
    assert graph['#snapshot']['prov:wasDerivedFrom'] == graph['#build']['prov:used'] == [
        {'@id': 'https://alpha.example/v3/api'}, {'@id': 'https://beta.example/v3/api'}]
    assert graph['#build']['prov:endedAtTime'] == {'@value': NOW, '@type': 'xsd:dateTime'}
    assert graph['https://beta.example/v3/api']['dcterms:title'] == 'Project Sidewalk public API, Beta'

    text = (package / 'README.md').read_text()
    assert '# Project Sidewalk data snapshot test' in text and 'Cities covered: 2.' in text
    assert '| `labels.parquet`, `labels.csv.gz` | 3 | `/v3/api/rawLabels` |' in text
    assert '| Alpha | `alpha` | 2026-01-01T12:00:00Z | 1 |' in text
    assert 'Cite the paper.' in text and 'https://alpha.example/api' in text
    assert 'the project team has excluded' in text and 'registered contributors only' in text
    assert "outside the city's map area" in text and 'left out by one of those rules' in text

    checksums = dict(reversed(line.split('  ')) for line in (package / 'checksums.sha256').read_text().splitlines())
    assert sorted(checksums) == [name for name in names if name != 'checksums.sha256']
    assert checksums['README.md'] == bs.sha256_of(package / 'README.md')


def test_main_can_repack_or_start_over(tmp_path):
    session = fake_api()
    assert run(tmp_path, '--city', 'alpha', session=session) == 0
    asked = len(session.requests)
    package = tmp_path / 'test' / 'project-sidewalk-data-test'
    assert bs.read_json(package / 'schema.json')['tables']['labels']['rows'] == 2

    (package / 'stale.txt').write_text('from the last build')
    assert run(tmp_path, '--build-only', '--city', 'alpha', session=session) == 0
    assert len(session.requests) == asked and not (package / 'stale.txt').exists()

    assert run(tmp_path, '--refetch', session=session) == 0
    assert bs.read_json(package / 'schema.json')['tables']['labels']['rows'] == 3


def test_refetch_downloads_again_only_the_cities_the_run_covers(tmp_path):
    session = fake_api()
    assert run(tmp_path, session=session) == 0
    raw = tmp_path / 'test' / 'raw'
    (raw / 'alpha' / 'old.txt').write_text('from the first download')
    (raw / 'beta' / 'old.txt').write_text('from the first download')
    assert run(tmp_path, '--refetch', '--city', 'alpha', session=session) == 0
    assert not (raw / 'alpha' / 'old.txt').exists() and (raw / 'alpha' / bs.FETCH_MARKER).exists()
    assert (raw / 'beta' / 'old.txt').exists()


def test_a_build_that_fails_leaves_the_last_package_as_it_was(tmp_path):
    assert run(tmp_path, '--city', 'alpha') == 0
    package = tmp_path / 'test' / 'project-sidewalk-data-test'
    files = {path.name: path.read_bytes() for path in package.iterdir()}

    assert run(tmp_path, '--build-only') == 1                                   # Beta is not downloaded.
    assert run(tmp_path, session=fake_api(beta_dataset_labels=40)) == 1         # Beta's count is off.
    assert {path.name: path.read_bytes() for path in package.iterdir()} == files


def test_build_only_says_when_the_downloads_are_not_there(tmp_path, capsys):
    assert run(tmp_path, '--build-only') == 1
    assert 'ERROR: nothing is downloaded' in capsys.readouterr().err

    assert run(tmp_path) == 0
    (tmp_path / 'test' / 'raw' / 'columns.json').unlink()
    capsys.readouterr()
    assert run(tmp_path, '--build-only') == 1
    assert 'has no columns.json' in capsys.readouterr().err


def test_refetch_cannot_go_with_build_only(tmp_path):
    assert run(tmp_path) == 0
    with pytest.raises(SystemExit):
        run(tmp_path, '--refetch', '--build-only')
    assert (tmp_path / 'test' / 'raw' / 'alpha' / bs.FETCH_MARKER).exists()


def test_main_packs_only_the_cities_asked_for_and_still_public(tmp_path, capsys):
    session = fake_api()
    assert run(tmp_path, session=session) == 0
    package = tmp_path / 'test' / 'project-sidewalk-data-test'

    assert run(tmp_path, '--build-only', '--city', 'beta', session=session) == 0
    assert [source['city_id'] for source in bs.read_json(package / 'sources.json')] == ['beta']
    assert [row[0] for row in read_csv(package / 'cities.csv.gz')[1:]] == ['beta']

    cities = {'cities': [city_row('alpha'), city_row('beta', 'private')]}
    session.routes[(f'{API}/v3/api/cities', 'json')] = json.dumps(cities)
    assert run(tmp_path, session=session) == 0
    assert [source['city_id'] for source in bs.read_json(package / 'sources.json')] == ['alpha']
    assert (tmp_path / 'test' / 'raw' / 'beta' / bs.FETCH_MARKER).exists()

    capsys.readouterr()
    assert run(tmp_path, '--build-only', '--city', 'beta', session=session) == 1
    assert 'not a public city: beta' in capsys.readouterr().err


def test_main_fails_when_a_city_is_not_downloaded(tmp_path, capsys):
    session = fake_api()
    assert run(tmp_path, '--city', 'alpha', session=session) == 0
    capsys.readouterr()
    assert run(tmp_path, '--build-only', session=session) == 1
    assert 'ERROR: not downloaded: beta. Run without --build-only' in capsys.readouterr().err


def table_facts(rows, **columns):
    return {'rows': rows, 'columns': [{'name': name, 'type': kind} for name, kind in columns.items()]}


def source(city_id, **dataset_changes):
    return {'city_id': city_id, 'dataset': {**dataset(city_id, 1), **dataset_changes}}


def test_changes_lists_what_differs():
    previous = {
        'sources': [source('alpha'), source('gone')],
        'schema': {'tables': {'labels': table_facts(1000, label_id='int64', zoom='int64', old='string'),
                              'regions': table_facts(5, region_id='int64'), 'dropped': table_facts(1, id='int64')}},
    }
    sources = [source('alpha', taxonomy_version='2', clustering={'code_version': '2', 'latest_run': 'later'}),
               source('fresh')]
    tables = {'labels': table_facts(2500, label_id='int64', zoom='double', added='bool'),
              'regions': table_facts(5, region_id='int64'), 'streets': table_facts(9, street_edge_id='int64')}
    assert bs.changes(previous, sources, tables) == [
        '- Cities added: `fresh`.',
        '- Cities removed: `gone`.',
        '- `labels`: 1,000 → 2,500 rows.',
        '  - Columns added: `added`.',
        '  - Columns removed: `old`.',
        '  - Columns retyped: `zoom` (int64 → double).',
        '- `regions`: 5 → 5 rows.',
        '- Table `dropped` is gone.',
        '- Table `streets` is new.',
        '- Label taxonomy version: 1 → 2.',
        '- Clustering: {"code_version": "1", "thresholds_m": {"CurbRamp": 7.5}} → {"code_version": "2"}.',
    ]
    same = {'sources': sources, 'schema': {'tables': tables}}
    assert bs.changes(same, sources, tables) == [
        '- `labels`: 2,500 → 2,500 rows.', '- `regions`: 5 → 5 rows.', '- `streets`: 9 → 9 rows.']


def test_main_writes_the_changelog_against_the_snapshot_before(tmp_path, capsys):
    assert run(tmp_path, '--city', 'alpha') == 0
    first = tmp_path / 'test' / 'project-sidewalk-data-test'
    assert run(tmp_path, '--previous', str(first), version='next') == 0
    text = (tmp_path / 'next' / 'project-sidewalk-data-next' / 'CHANGELOG.md').read_text()
    assert text.startswith('# Changelog\n\n## next (2026-01-02)\n\nCompared with test:\n\n- Cities added: `beta`.\n'
                           '- `labels`: 2 → 3 rows.\n')
    assert text.endswith('- `cities`: 1 → 2 rows.\n\n## test (2026-01-02)\n\nFirst snapshot.\n')

    (first / 'checksums.sha256').unlink()
    capsys.readouterr()
    assert run(tmp_path, '--build-only', '--previous', str(first), version='next') == 1
    assert 'is not a complete package' in capsys.readouterr().err


def test_main_fails_when_a_count_disagrees(tmp_path, capsys):
    assert run(tmp_path, session=fake_api(beta_dataset_labels=40)) == 1
    error = capsys.readouterr().err
    assert 'ERROR: row counts disagree with the API' in error
    assert 'beta labels: the API counted 40 rows' in error and 'alpha' not in error
    assert not (tmp_path / 'test' / 'project-sidewalk-data-test' / 'checksums.sha256').exists()


def test_main_fails_when_a_table_comes_back_empty_everywhere(tmp_path, capsys):
    session = fake_api()
    for city in ('alpha', 'beta'):
        session.routes[(f'https://{city}.example/v3/api/validations', 'json')] = '[]'
    assert run(tmp_path, session=session) == 1
    error = capsys.readouterr().err
    assert 'alpha validations: the API counted 1 rows' in error and 'beta validations' in error


def test_main_fails_without_a_public_city(tmp_path, capsys):
    raw = tmp_path / 'test' / 'raw'
    raw.mkdir(parents=True)
    (raw / 'cities.json').write_text(json.dumps({'cities': [city_row('hidden', 'private')]}))
    assert run(tmp_path, '--build-only') == 1
    assert 'the city list has no public city' in capsys.readouterr().err


def test_version_must_be_a_plain_name():
    with pytest.raises(SystemExit):
        bs.parse_args(['--version', '../elsewhere', '--first'])
    assert bs.parse_args(['--version', '2027-Q1', '--first']).first


@pytest.mark.parametrize('start', [[], ['--first', '--previous', 'snapshots/earlier']])
def test_a_run_must_say_where_its_changelog_starts(start):
    with pytest.raises(SystemExit):
        bs.parse_args(['--version', '2027-Q1', *start])
