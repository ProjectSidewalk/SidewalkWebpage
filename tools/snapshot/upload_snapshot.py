"""
Uploads a finished snapshot package (#5054) to Zenodo, the archive that gives each snapshot a DOI.

    make snapshot-upload version=2027-Q1 args="--sandbox --first"            # a trial on Zenodo's test site
    make snapshot-upload version=2027-Q1 args="--first"                      # the first snapshot: a new record
    make snapshot-upload version=2027-Q2 args="--new-version-of 1234567"     # every later one: a new version of it
    make snapshot-upload version=2027-Q2 args="--draft 7654321 --publish"    # finish a draft and publish it

A run leaves a draft on Zenodo and prints its address, so a person can look it over first. Only `--publish` publishes,
and a published version can never be changed or deleted. A run that failed is finished with `--draft <id>`, which
skips the files that already arrived whole. A draft that holds another snapshot, or files the package does not, is
never changed, so an id typed wrong does no harm.

What the record says for every snapshot (title, authors, license, links, funding) is in `zenodo-metadata.json` beside
this file. The token is read from `zenodo-tokens.json` in the repo root, which is git-ignored.

Exit status: 0 when the draft holds the whole package (and is published, if asked), 1 on any error.
"""

import argparse
import hashlib
import re
import sys
import time
from pathlib import Path

import requests

from build_snapshot import REPO_ROOT, RETRY_WAITS_S, TIMEOUT_S, USER_AGENT, VERSION, SnapshotError, read_json

SITES = {'sandbox': 'https://sandbox.zenodo.org', 'production': 'https://zenodo.org'}
TOKEN_FILE = REPO_ROOT / 'zenodo-tokens.json'
METADATA_FILE = Path(__file__).with_name('zenodo-metadata.json')
RECORD_ID = re.compile(r'\d+')
# Asked for by name: without it Zenodo answers in the shape of its older API, which has no `pids` or `parent`.
RECORD_JSON = 'application/vnd.inveniordm.v1+json'
PUBLIC = {'record': 'public', 'files': 'public'}
# The file Zenodo shows on the record's page.
PREVIEW = 'README.md'
# The tables whose sizes the record's description gives.
HEADLINE_TABLES = ('labels', 'validations', 'label_clusters', 'streets')


class NotResumable(SnapshotError):
    """A failure that running again with `--draft` would not get past, so the run does not suggest it."""


def answer(response, call):
    """The JSON that came back from a call, or None when nothing did."""
    try:
        return response.json() if response.content else None
    except ValueError:
        raise SnapshotError(f'Zenodo answered {call} with something other than JSON: {response.text[:200]}') from None


def reason(response):
    """What Zenodo said was wrong with a request, as one line."""
    try:
        answer = response.json()
    except ValueError:
        answer = None
    if not isinstance(answer, dict):
        return response.text[:200]
    faults = '; '.join(f'{fault.get("field")}: {", ".join(fault.get("messages", []))}'
                       for fault in answer.get('errors', []))
    return ' '.join(part for part in (answer.get('message'), faults) if part)


class Zenodo:
    """Zenodo's API on one of its sites, with our token on every request."""

    def __init__(self, session, site, token, sleep=time.sleep):
        self.session = session
        self.site = SITES[site]
        self.api = f'{self.site}/api'
        self.headers = {'Authorization': f'Bearer {token}', 'User-Agent': USER_AGENT, 'Accept': RECORD_JSON}
        self.sleep = sleep

    def send_once(self, method, url, body, upload):
        """One request, with `body` as JSON or the file at `upload` as its content."""
        if upload is None:
            return self.session.request(method, url, json=body, headers=self.headers, timeout=TIMEOUT_S)
        with open(upload, 'rb') as file:
            headers = {**self.headers, 'Content-Type': 'application/octet-stream'}
            return self.session.request(method, url, data=file, headers=headers, timeout=TIMEOUT_S)

    def send(self, method, path, expected, body=None, upload=None, absent=None):
        """
        One call; returns the JSON answer, or None when there is none or the status is `absent`. A call Zenodo turned
        away for coming too fast is tried again after a pause. So is one the network or the server failed, unless it
        is a POST: that may have gone through, and a second one would make a second draft.
        """
        url = f'{self.api}/{path}'
        problem = ''
        for wait in (*RETRY_WAITS_S, None):
            try:
                response = self.send_once(method, url, body, upload)
            except requests.RequestException as error:
                problem, again = str(error), method != 'POST'
            else:
                if response.status_code == expected:
                    return answer(response, f'{method} {url}')
                if response.status_code == absent:
                    return None
                problem = f'HTTP {response.status_code} {reason(response)}'.strip()
                again = response.status_code == 429 or (response.status_code >= 500 and method != 'POST')
            if not again:
                break
            if wait is not None:
                self.sleep(wait)
        raise SnapshotError(f'Zenodo did not accept {method} {url}: {problem}')


def read_token(site, path=None):
    """Our token for one of Zenodo's sites."""
    path = path or TOKEN_FILE
    token = read_json(path).get(site) if path.exists() else None
    if not token:
        raise SnapshotError(f'{path} has no token under "{site}". tools/snapshot/README.md says how to make one.')
    return token


def package_files(package):
    """
    The package's files as `{name: MD5}`, each checked against `checksums.sha256` first. Zenodo reports the MD5 of
    what it received, so that is what an upload is compared with.
    """
    listed = package / 'checksums.sha256'
    if not listed.exists():
        raise SnapshotError(f'{package} is not a complete package')
    expected = dict(reversed(line.split('  ', 1)) for line in listed.read_text(encoding='utf-8').splitlines())
    names = sorted(path.name for path in package.iterdir())
    if names != sorted([*expected, listed.name]):
        raise SnapshotError(f'{package} does not hold exactly the files its checksums list')
    files = {}
    for name in names:
        sha256, md5 = hashlib.sha256(), hashlib.md5(usedforsecurity=False)
        with open(package / name, 'rb') as file:
            while chunk := file.read(1 << 20):
                sha256.update(chunk)
                md5.update(chunk)
        if name in expected and expected[name] != sha256.hexdigest():
            raise SnapshotError(f'{name} does not match its checksum; build the package again')
        files[name] = md5.hexdigest()
    return files


def record_metadata(schema, sources, static):
    """The record's metadata: the fixed part in `zenodo-metadata.json`, plus this snapshot's name, date and size."""
    rows = {name: facts['rows'] for name, facts in schema['tables'].items()}
    sizes = ', '.join(f'{rows[name]:,} {name.replace("_", " ")}' for name in HEADLINE_TABLES if name in rows)
    summary = (f'<p>Snapshot {schema["snapshot"]}. Cities covered: {len(sources)}. Rows: {sizes}. '
               f'{PREVIEW}, among the files, describes every table and lists the cities.</p>')
    return {**static, 'description': static['description'] + summary, 'version': schema['snapshot'],
            'publication_date': schema['built_at'][:10]}


def open_draft(zenodo, args, metadata):
    """The id of the draft to fill: a new record's, a new version's, or the one an earlier run left."""
    if args.draft:
        return args.draft
    if args.first:
        body = {'access': PUBLIC, 'files': {'enabled': True}, 'metadata': metadata}
        return zenodo.send('POST', 'records', 201, body=body)['id']
    latest = zenodo.send('GET', f'records/{args.new_version_of}/versions/latest', 200)
    if latest['metadata'].get('version') == metadata['version']:
        raise SnapshotError(f'the record\'s newest version is already snapshot {metadata["version"]}: '
                            f'{latest["links"]["self_html"]}')
    return zenodo.send('POST', f'records/{latest["id"]}/versions', 201)['id']


def check_draft(zenodo, draft_id, version, files):
    """
    Stops the run before it writes anything if the draft is not this snapshot's, and returns the files the draft
    holds. An id typed wrong would otherwise overwrite another draft's details, or publish another snapshot's files.
    """
    held = zenodo.send('GET', f'records/{draft_id}/draft', 200).get('metadata', {}).get('version')
    if held and held != version:
        raise NotResumable(f'draft {draft_id} is for snapshot {held}, not {version}; nothing on it was changed. If it '
                           'is the right draft, empty its Version field on Zenodo and run again.')
    there = {entry['key']: entry for entry in zenodo.send('GET', f'records/{draft_id}/draft/files', 200)['entries']}
    strangers = sorted(set(there) - set(files))
    if strangers:
        raise NotResumable(f'draft {draft_id} holds files the package does not: {", ".join(strangers)}; nothing on it '
                           'was changed. Delete them on Zenodo, or start a new draft.')
    return there


def save_metadata(zenodo, draft_id, metadata, uploaded):
    """
    Writes the draft's metadata and returns the draft. A field Zenodo finds fault with fails the run, so a mistake
    shows before the upload; that the draft has no files yet (`uploaded` is False) is the one fault passed over then.
    """
    draft = zenodo.send('GET', f'records/{draft_id}/draft', 200)
    files = {'enabled': True, **({'default_preview': PREVIEW} if uploaded else {})}
    # The draft's own `pids` goes back with it, so a DOI already reserved for the draft is kept.
    body = {'access': PUBLIC, 'files': files, 'metadata': metadata, 'pids': draft.get('pids', {})}
    saved = zenodo.send('PUT', f'records/{draft_id}/draft', 200, body=body)
    faults = [fault for fault in saved.get('errors', []) if uploaded or fault.get('field') != 'files.enabled']
    if faults:
        told = '; '.join(f'{fault.get("field")}: {", ".join(fault.get("messages", []))}' for fault in faults)
        raise SnapshotError(f'Zenodo finds fault with the metadata: {told}')
    return saved


def upload_files(zenodo, draft_id, package, files, there, log=print):
    """Puts every file of the package into the draft, skipping those in `there` that an earlier run delivered whole."""
    for number, (name, md5) in enumerate(files.items(), 1):
        entry = there.get(name)
        if entry and entry.get('status') == 'completed' and entry.get('checksum') == f'md5:{md5}':
            log(f'[{number}/{len(files)}] {name}: already there')
            continue
        if entry:
            zenodo.send('DELETE', f'records/{draft_id}/draft/files/{name}', 204)
        zenodo.send('POST', f'records/{draft_id}/draft/files', 201, body=[{'key': name}])
        zenodo.send('PUT', f'records/{draft_id}/draft/files/{name}/content', 200, upload=package / name)
        arrived = zenodo.send('POST', f'records/{draft_id}/draft/files/{name}/commit', 200)
        if arrived.get('checksum') != f'md5:{md5}':
            raise SnapshotError(f'{name} did not arrive whole')
        log(f'[{number}/{len(files)}] {name}: uploaded')


def publish(zenodo, draft_id):
    """
    Publishes the draft and returns the record. A call that fails may have published all the same, with the answer
    lost on the way back, so the record is looked up before the run calls it a failure: a person told "not published"
    would publish again, and the second copy could never be deleted.
    """
    try:
        return zenodo.send('POST', f'records/{draft_id}/draft/actions/publish', 202)
    except SnapshotError as error:
        try:
            record = zenodo.send('GET', f'records/{draft_id}', 200, absent=404)
        except SnapshotError:
            raise NotResumable(f'{error}. It may be published all the same: look at {zenodo.site}/records/{draft_id} '
                               'before running anything again.') from None
        if record is None:
            raise
        return record


def parse_args(argv):
    """The command line."""
    parser = argparse.ArgumentParser(description='Upload a built data snapshot to Zenodo.')
    parser.add_argument('--version', required=True, help='the snapshot\'s name, e.g. 2027-Q1')
    parser.add_argument('--out', default=str(REPO_ROOT / 'snapshots'), help='where snapshots are built')
    parser.add_argument('--sandbox', action='store_true', help='use Zenodo\'s test site, sandbox.zenodo.org')
    parser.add_argument('--publish', action='store_true', help='publish the draft; this can never be undone')
    where = parser.add_mutually_exclusive_group(required=True)
    where.add_argument('--first', action='store_true', help='make a new record: the first snapshot')
    where.add_argument('--new-version-of', metavar='ID', help='add a version to the record with this id')
    where.add_argument('--draft', metavar='ID', help='finish the draft with this id, left by an earlier run')
    args = parser.parse_args(argv)
    if not VERSION.fullmatch(args.version):
        parser.error('--version may hold letters, digits, dots, dashes and underscores')
    if any(given and not RECORD_ID.fullmatch(given) for given in (args.new_version_of, args.draft)):
        parser.error('a record or draft id is the number at the end of its address on Zenodo')
    return args


def main(argv=None, session=None, sleep=time.sleep):
    """Uploads one snapshot; returns the exit status."""
    args = parse_args(argv)
    site = 'sandbox' if args.sandbox else 'production'
    package = Path(args.out) / args.version / f'project-sidewalk-data-{args.version}'
    draft_id = None
    try:
        zenodo = Zenodo(session or requests.Session(), site, read_token(site), sleep)
        files = package_files(package)
        metadata = record_metadata(read_json(package / 'schema.json'), read_json(package / 'sources.json'),
                                   read_json(METADATA_FILE))
        draft_id = open_draft(zenodo, args, metadata)
        if not args.draft:
            # Said at once: a run stopped by hand never reaches the message a failed run ends with.
            print(f'Draft {draft_id} is on Zenodo. If this run stops early, finish it with --draft {draft_id}.',
                  flush=True)
        there = check_draft(zenodo, draft_id, metadata['version'], files)
        save_metadata(zenodo, draft_id, metadata, uploaded=False)
        upload_files(zenodo, draft_id, package, files, there)
        record = save_metadata(zenodo, draft_id, metadata, uploaded=True)
        if args.publish:
            record = publish(zenodo, draft_id)
    except SnapshotError as error:
        print(f'ERROR: {error}', file=sys.stderr)
        if draft_id and not isinstance(error, NotResumable):
            print(f'Draft {draft_id} is still on Zenodo. To finish it, run again with --draft {draft_id}.',
                  file=sys.stderr)
        return 1
    if args.publish:
        print(f'Published {record["links"]["self_html"]}')
        print(f'DOI of this snapshot: {record["pids"]["doi"]["identifier"]}')
        print(f'DOI of the series, which always leads to the newest: {record["parent"]["pids"]["doi"]["identifier"]}')
    else:
        print(f'Draft {draft_id} holds the package: {record["links"]["self_html"]}')
        print(f'Look it over there. To publish it, run again with --draft {draft_id} --publish.')
    return 0


if __name__ == '__main__':
    sys.exit(main())
