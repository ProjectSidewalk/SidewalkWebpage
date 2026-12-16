"""
Unit tests for tools/snapshot/upload_snapshot.py (#5054): the package check, the record's metadata, the calls to
Zenodo and their retries, picking up a draft an earlier run left, and `main` end to end. Zenodo is faked in memory and
every file lives in `tmp_path`.
"""
import hashlib
import json

import pytest
import requests

import upload_snapshot as us

API = 'https://sandbox.zenodo.org/api'
SCHEMA = {'snapshot': 'test', 'built_at': '2026-01-02T00:00:00Z',
          'tables': {'labels': {'rows': 1234}, 'streets': {'rows': 56}, 'cities': {'rows': 2}}}


class FakeResponse:
    def __init__(self, status_code, answer=None):
        self.status_code = status_code
        self.content = b'' if answer is None else (answer if isinstance(answer, bytes) else json.dumps(answer).encode())
        self.text = self.content.decode()

    def json(self):
        return json.loads(self.content)


class FakeZenodo:
    """
    Enough of Zenodo to take a package: drafts, their files, new versions and publishing, kept in memory. `planned`
    maps `(method, path)` to answers given before the real one: a `(status, body)` pair, or an exception to raise.
    """

    def __init__(self):
        self.drafts = {}
        self.calls = []
        self.planned = {}
        self.corrupt = set()
        self.bodies = {}
        self.next_id = 100

    def new_draft(self, metadata=None):
        self.next_id += 1
        draft_id = str(self.next_id)
        self.drafts[draft_id] = {'id': draft_id, 'metadata': metadata or {}, 'pids': {}, 'files': {},
                                 'links': {'self_html': f'https://sandbox.zenodo.org/uploads/{draft_id}'}}
        return self.drafts[draft_id]

    def request(self, method, url, json=None, data=None, headers=None, timeout=None):
        assert headers['Authorization'] == 'Bearer secret' and timeout == us.TIMEOUT_S
        assert headers['User-Agent'].startswith('ProjectSidewalk-snapshot') and headers['Accept'] == us.RECORD_JSON
        path = url.removeprefix(f'{API}/')
        self.calls.append((method, path))
        if self.planned.get((method, path)):
            answer = self.planned[(method, path)].pop(0)
            if isinstance(answer, Exception):
                raise answer
            return FakeResponse(*answer)
        parts = path.split('/')
        if (method, path) == ('POST', 'records'):
            return FakeResponse(201, self.new_draft(json['metadata']))
        if parts[2:] == ['versions', 'latest']:
            return FakeResponse(200, {'id': '55'})
        if parts[2:] == ['versions']:
            assert parts[1] == '55'
            return FakeResponse(201, self.new_draft())
        draft = self.drafts[parts[1]]
        public = {key: value for key, value in draft.items() if key != 'files'}
        if parts[2:] == ['draft'] and method == 'GET':
            return FakeResponse(200, public)
        if parts[2:] == ['draft']:
            draft.update(metadata=json['metadata'], preview=json['files'].get('default_preview'), pids=json['pids'])
            faults = [] if json['metadata'].get('title') else [{'field': 'metadata.title', 'messages': ['Missing.']}]
            if not draft['files']:
                faults.append({'field': 'files.enabled', 'messages': ['Missing uploaded files.']})
            return FakeResponse(200, {**public, 'metadata': json['metadata'], 'errors': faults})
        if parts[2:] == ['draft', 'actions', 'publish']:
            parent = {'pids': {'doi': {'identifier': '10.5072/zenodo.100'}}}
            links = {'self_html': f'https://sandbox.zenodo.org/records/{draft["id"]}'}
            pids = {'doi': {'identifier': f'10.5072/zenodo.{draft["id"]}'}}
            draft['published'] = True
            return FakeResponse(202, {'id': draft['id'], 'links': links, 'pids': pids, 'parent': parent})
        files = draft['files']
        if parts[2:] == ['draft', 'files'] and method == 'GET':
            return FakeResponse(200, {'entries': list(files.values())})
        if parts[2:] == ['draft', 'files']:
            files[json[0]['key']] = {'key': json[0]['key'], 'status': 'pending'}
            return FakeResponse(201, {'entries': list(files.values())})
        name = parts[4]
        if method == 'DELETE':
            del files[name]
            return FakeResponse(204)
        if parts[5:] == ['content']:
            assert headers['Content-Type'] == 'application/octet-stream'
            self.bodies[name] = data.read()
            return FakeResponse(200, {'key': name, 'status': 'pending'})
        assert parts[5:] == ['commit']
        body = b'damaged' if name in self.corrupt else self.bodies.pop(name)
        files[name].update(status='completed', checksum=f'md5:{hashlib.md5(body).hexdigest()}')
        return FakeResponse(200, files[name])


def client(session):
    waits = []
    return us.Zenodo(session, 'sandbox', 'secret', waits.append), waits


def make_package(tmp_path, version='test'):
    package = tmp_path / version / f'project-sidewalk-data-{version}'
    package.mkdir(parents=True)
    contents = {'README.md': '# Read me', 'labels.csv.gz': 'label rows', 'schema.json': json.dumps(SCHEMA),
                'sources.json': json.dumps([{'city_id': 'alpha'}, {'city_id': 'beta'}])}
    for name, text in contents.items():
        (package / name).write_text(text)
    (package / 'checksums.sha256').write_text(''.join(
        f'{hashlib.sha256(text.encode()).hexdigest()}  {name}\n' for name, text in sorted(contents.items())))
    return package


@pytest.fixture
def token(tmp_path, monkeypatch):
    path = tmp_path / 'zenodo-tokens.json'
    path.write_text(json.dumps({'sandbox': 'secret', 'production': ''}))
    monkeypatch.setattr(us, 'TOKEN_FILE', path)
    return path


def run(tmp_path, session, *args):
    return us.main(['--version', 'test', '--out', str(tmp_path), '--sandbox', *args], session=session,
                   sleep=lambda _: None)


# ---------------------------------------------------------------------------------------------------------------------
# Talking to Zenodo
# ---------------------------------------------------------------------------------------------------------------------

def test_reason_reads_what_zenodo_said():
    faults = [{'field': 'metadata.title', 'messages': ['Missing.', 'Too short.']}]
    said = FakeResponse(400, {'message': 'A validation error occurred.', 'errors': faults})
    assert us.reason(said) == 'A validation error occurred. metadata.title: Missing., Too short.'
    assert us.reason(FakeResponse(404, {'status': 404})) == ''
    assert us.reason(FakeResponse(502, b'<html>Bad gateway</html>')) == '<html>Bad gateway</html>'
    assert us.reason(FakeResponse(400, ['not', 'an', 'object'])) == '["not", "an", "object"]'


def test_send_returns_the_answer_or_nothing():
    session = FakeZenodo()
    zenodo, _ = client(session)
    draft_id = zenodo.send('POST', 'records', 201, body={'metadata': {'title': 'A'}})['id']
    zenodo.send('POST', f'records/{draft_id}/draft/files', 201, body=[{'key': 'a.txt'}])
    assert zenodo.send('DELETE', f'records/{draft_id}/draft/files/a.txt', 204) is None


def test_send_waits_and_tries_again_when_told_to_slow_down_or_the_server_fails():
    session = FakeZenodo()
    zenodo, waits = client(session)
    draft_id = session.new_draft()['id']
    path = f'records/{draft_id}/draft'
    session.planned[('GET', path)] = [(429, {'message': 'Too many requests.'}), (503, None)]
    assert zenodo.send('GET', path, 200)['id'] == draft_id
    assert waits == list(us.RETRY_WAITS_S)

    session.planned[('GET', path)] = [requests.ConnectionError('reset')] * 3
    with pytest.raises(us.SnapshotError, match=f'did not accept GET {API}/{path}: reset'):
        zenodo.send('GET', path, 200)
    assert len(waits) == 4


def test_send_never_repeats_a_post_that_may_have_gone_through():
    session = FakeZenodo()
    zenodo, waits = client(session)
    session.planned[('POST', 'records')] = [(502, b'Bad gateway'), requests.ConnectionError('reset'),
                                            (429, None), (201, {'id': '7'})]
    with pytest.raises(us.SnapshotError, match='HTTP 502 Bad gateway'):
        zenodo.send('POST', 'records', 201)
    with pytest.raises(us.SnapshotError, match='reset'):
        zenodo.send('POST', 'records', 201)
    assert waits == []
    assert zenodo.send('POST', 'records', 201) == {'id': '7'} and waits == [us.RETRY_WAITS_S[0]]


def test_send_reports_a_refusal_at_once():
    session = FakeZenodo()
    zenodo, waits = client(session)
    session.planned[('GET', 'records/1/draft')] = [(403, {'message': 'Permission denied.'})]
    with pytest.raises(us.SnapshotError, match='HTTP 403 Permission denied.'):
        zenodo.send('GET', 'records/1/draft', 200)
    assert waits == [] and 'secret' not in str(session.calls)


def test_read_token_wants_a_token_for_the_site(tmp_path, token):
    assert us.read_token('sandbox') == 'secret'
    with pytest.raises(us.SnapshotError, match='has no token under "production"'):
        us.read_token('production')
    with pytest.raises(us.SnapshotError, match='has no token under "sandbox"'):
        us.read_token('sandbox', tmp_path / 'absent.json')


# ---------------------------------------------------------------------------------------------------------------------
# The package and its metadata
# ---------------------------------------------------------------------------------------------------------------------

def test_package_files_checks_the_package_and_gives_each_md5(tmp_path):
    package = make_package(tmp_path)
    files = us.package_files(package)
    assert sorted(files) == ['README.md', 'checksums.sha256', 'labels.csv.gz', 'schema.json', 'sources.json']
    assert files['README.md'] == hashlib.md5(b'# Read me').hexdigest()

    (package / 'labels.csv.gz').write_text('other rows')
    with pytest.raises(us.SnapshotError, match='labels.csv.gz does not match its checksum'):
        us.package_files(package)
    (package / 'extra.txt').write_text('not listed')
    with pytest.raises(us.SnapshotError, match='does not hold exactly the files'):
        us.package_files(package)
    (package / 'checksums.sha256').unlink()
    with pytest.raises(us.SnapshotError, match='is not a complete package'):
        us.package_files(package)


def test_record_metadata_adds_this_snapshots_name_date_and_size():
    static = {'title': 'T', 'description': '<p>About.</p>'}
    metadata = us.record_metadata(SCHEMA, [{}, {}], static)
    assert metadata['title'] == 'T' and metadata['version'] == 'test' and metadata['publication_date'] == '2026-01-02'
    assert metadata['description'].startswith('<p>About.</p><p>Snapshot test. Cities covered: 2. '
                                              'Rows: 1,234 labels, 56 streets. README.md')
    assert static['description'] == '<p>About.</p>'


def test_the_metadata_file_has_what_zenodo_needs_to_publish():
    static = us.read_json(us.METADATA_FILE)
    assert static['resource_type'] == {'id': 'dataset'} and static['title'] and static['creators']
    assert static['rights'] == [{'id': 'cc0-1.0'}] and static['publisher']
    assert not {'version', 'publication_date'} & set(static)


# ---------------------------------------------------------------------------------------------------------------------
# main
# ---------------------------------------------------------------------------------------------------------------------

def test_main_leaves_a_draft_of_a_new_record(tmp_path, token, capsys):
    package = make_package(tmp_path)
    session = FakeZenodo()
    assert run(tmp_path, session, '--first') == 0
    draft = session.drafts['101']
    assert sorted(draft['files']) == sorted(path.name for path in package.iterdir())
    assert all(entry['status'] == 'completed' for entry in draft['files'].values())
    assert draft['metadata']['version'] == 'test' and draft['preview'] == 'README.md'
    assert 'published' not in draft
    out = capsys.readouterr().out
    assert '[1/5] README.md: uploaded' in out
    assert 'Draft 101 holds the package: https://sandbox.zenodo.org/uploads/101' in out
    assert '--draft 101 --publish' in out and 'secret' not in out


def test_main_adds_a_version_and_publishes(tmp_path, token, capsys):
    make_package(tmp_path)
    session = FakeZenodo()
    assert run(tmp_path, session, '--new-version-of', '54', '--publish') == 0
    assert ('GET', 'records/54/versions/latest') in session.calls and ('POST', 'records/55/versions') in session.calls
    assert session.drafts['101']['published'] and session.drafts['101']['metadata']['title']
    out = capsys.readouterr().out
    assert 'Published https://sandbox.zenodo.org/records/101' in out
    assert 'DOI of this snapshot: 10.5072/zenodo.101' in out and '10.5072/zenodo.100' in out


def test_main_finishes_a_draft_an_earlier_run_left(tmp_path, token, capsys):
    make_package(tmp_path)
    session = FakeZenodo()
    session.planned[('POST', 'records/101/draft/files/labels.csv.gz/commit')] = [(500, None)]
    assert run(tmp_path, session, '--first') == 1
    err = capsys.readouterr().err
    assert 'ERROR: Zenodo did not accept POST' in err and 'run again with --draft 101' in err
    assert session.drafts['101']['files']['labels.csv.gz']['status'] == 'pending'

    session.calls.clear()
    assert run(tmp_path, session, '--draft', '101') == 0
    out = capsys.readouterr().out
    assert 'README.md: already there' in out and 'labels.csv.gz: uploaded' in out
    assert ('DELETE', 'records/101/draft/files/labels.csv.gz') in session.calls
    assert ('PUT', 'records/101/draft/files/README.md/content') not in session.calls
    assert len(session.drafts) == 1


def test_main_refuses_a_draft_with_other_files_or_a_damaged_upload(tmp_path, token, capsys):
    make_package(tmp_path)
    session = FakeZenodo()
    session.new_draft()['files']['old.csv'] = {'key': 'old.csv', 'status': 'completed', 'checksum': 'md5:0'}
    assert run(tmp_path, session, '--draft', '101') == 1
    assert 'the draft holds files the package does not: old.csv' in capsys.readouterr().err

    session.corrupt.add('README.md')
    assert run(tmp_path, session, '--first') == 1
    assert 'README.md did not arrive whole' in capsys.readouterr().err


def test_main_fails_when_zenodo_faults_the_metadata(tmp_path, token, capsys, monkeypatch):
    make_package(tmp_path)
    blank = tmp_path / 'metadata.json'
    blank.write_text(json.dumps({'title': '', 'description': ''}))
    monkeypatch.setattr(us, 'METADATA_FILE', blank)
    session = FakeZenodo()
    assert run(tmp_path, session, '--first') == 1
    assert 'Zenodo finds fault with the metadata: metadata.title: Missing.\n' in capsys.readouterr().err
    assert not session.drafts['101']['files']


def test_main_stops_before_zenodo_without_a_token_or_a_package(tmp_path, token, capsys):
    session = FakeZenodo()
    assert run(tmp_path, session, '--first') == 1
    err = capsys.readouterr().err
    assert 'is not a complete package' in err and 'To finish it' not in err
    make_package(tmp_path)
    token.write_text('{}')
    assert run(tmp_path, session, '--first') == 1
    assert 'has no token under "sandbox"' in capsys.readouterr().err
    assert session.calls == []


@pytest.mark.parametrize('args', [
    ['--version', '../elsewhere', '--first'],
    ['--version', 'test'],
    ['--version', 'test', '--first', '--draft', '12'],
    ['--version', 'test', '--draft', '12/files'],
    ['--version', 'test', '--new-version-of', 'latest'],
])
def test_the_command_line_refuses_what_it_cannot_use(args):
    with pytest.raises(SystemExit):
        us.parse_args(args)


def test_the_command_line_defaults_to_the_real_zenodo():
    args = us.parse_args(['--version', '2027-Q1', '--new-version-of', '1234567'])
    assert not args.sandbox and not args.publish and args.new_version_of == '1234567'
