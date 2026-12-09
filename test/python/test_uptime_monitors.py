"""
Unit tests for tools/city/uptime_monitors.py. UptimeRobot is faked at `call` (or at `urllib` for `call` itself);
cityparams and messages lookups run against copies of the real files. Stdlib-only.
"""

import io
import json
import shutil
import sys
import urllib.error

import pytest

import create_ga_properties as ga
import setup_new_city as snc
import uptime_monitors as um
from test_create_ga_properties import REPO_ROOT, _Response

KEY = 'u1-secret'


@pytest.fixture
def repo_copy(tmp_path, monkeypatch):
    """Copies the config files, points the scripts at them, registers testville-wa, and writes two accounts' keys."""
    (tmp_path / 'conf' / 'messages').mkdir(parents=True)
    shutil.copy(REPO_ROOT / 'conf' / 'cityparams.conf', tmp_path / 'conf' / 'cityparams.conf')
    for name in ('messages', 'messages.en'):
        shutil.copy(REPO_ROOT / 'conf' / 'messages' / name, tmp_path / 'conf' / 'messages' / name)
    for module in (snc, ga, um):
        monkeypatch.setattr(module, 'CITYPARAMS', tmp_path / 'conf' / 'cityparams.conf')
    for module in (snc, ga):
        monkeypatch.setattr(module, 'REPO_ROOT', tmp_path)
    monkeypatch.setattr(snc, 'MESSAGES_DIR', tmp_path / 'conf' / 'messages')
    monkeypatch.setattr(um, 'KEY_FILE', tmp_path / 'uptimerobot-api-keys.json')
    snc.add_cityparams_entries('testville-wa', [
        (['state-id'], '"washington"'), (['country-id'], '"usa"'),
        (['landing-page-url', 'prod'], '"https://sidewalk-testville.cs.washington.edu"'),
    ], dry_run=False)
    snc.add_message_line('messages', 'city.name.testville-wa', 'Testville', dry_run=False)
    um.KEY_FILE.write_text(json.dumps({'accounts': [{'label': 'full', 'api_key': 'k-full'},
                                                    {'label': 'roomy', 'api_key': 'k-roomy'}]}))
    return tmp_path


def _lines():
    return um.CITYPARAMS.read_text().split('\n')


def test_load_accounts_needs_a_filled_key_file_of_the_documented_shape(repo_copy):
    assert [account['label'] for account in um.load_accounts()] == ['full', 'roomy']
    for bad in ('not json', '{"keys": []}', '{"accounts": [{"api_key": "k"}]}', '{"accounts": 3}'):
        um.KEY_FILE.write_text(bad)
        with pytest.raises(um.UptimeError, match='must look like'):
            um.load_accounts()
    for unfilled in ([], [{'label': 'a', 'api_key': 'PASTE-MAIN-API-KEY-HERE'}], [{'label': 'a', 'api_key': 7}]):
        um.KEY_FILE.write_text(json.dumps({'accounts': unfilled}))
        with pytest.raises(um.UptimeError, match='no accounts, or still has a placeholder key'):
            um.load_accounts()
    um.KEY_FILE.unlink()
    with pytest.raises(um.UptimeError, match='no uptimerobot-api-keys.json'):
        um.load_accounts()


def test_call_posts_the_key_form_encoded_and_returns_the_reply(monkeypatch):
    seen = {}

    def urlopen(url, data, timeout):
        seen['url'], seen['data'] = url, data
        return _Response(b'{"stat": "ok", "monitors": []}')

    monkeypatch.setattr(um.urllib.request, 'urlopen', urlopen)
    assert um.call('getMonitors', KEY, offset=0) == {'stat': 'ok', 'monitors': []}
    assert seen == {'url': f'{um.API}/getMonitors', 'data': b'api_key=u1-secret&format=json&offset=0'}


def _serve(monkeypatch, replies):
    """Fakes urlopen with ``replies`` in order: an exception is raised, anything else returned."""
    def urlopen(url, data=None, timeout=None):
        reply = replies.pop(0)
        if isinstance(reply, Exception):
            raise reply
        return reply

    monkeypatch.setattr(um.urllib.request, 'urlopen', urlopen)


def _too_many(retry_after=None):
    return urllib.error.HTTPError('u', 429, 'slow down', {'Retry-After': retry_after} if retry_after else {}, None)


def test_call_waits_as_long_as_it_is_told_but_at_least_a_second(monkeypatch):
    monkeypatch.setattr(um, 'RATE_LIMIT_TRIES', 5)
    _serve(monkeypatch, [_too_many('7'), _too_many('0'), _too_many(), _too_many('Wed, 09 Dec 2026 23:00:00 GMT'),
                         _Response(b'{"stat": "ok"}')])
    slept = []
    monkeypatch.setattr(um.time, 'sleep', slept.append)
    assert um.call('getMonitors', KEY) == {'stat': 'ok'}
    assert slept == [7, 1, 60, 60]


def test_call_gives_up_after_a_few_rate_limited_tries(monkeypatch):
    _serve(monkeypatch, [_too_many('1') for _ in range(um.RATE_LIMIT_TRIES)])
    monkeypatch.setattr(um.time, 'sleep', lambda seconds: None)
    with pytest.raises(um.UptimeError, match='getMonitors answered HTTP 429'):
        um.call('getMonitors', KEY)


def test_call_errors_never_show_the_key(monkeypatch):
    _serve(monkeypatch, [_Response(json.dumps({'stat': 'fail', 'error': {'type': 'invalid_parameter',
                                                                         'passed_value': KEY}}).encode())])
    with pytest.raises(um.UptimeError) as err:
        um.call('getMonitors', KEY)
    assert 'invalid_parameter' in str(err.value) and KEY not in str(err.value) and '<key>' in str(err.value)
    for failure, message in ((urllib.error.HTTPError('u', 500, 'oops', {}, io.BytesIO(KEY.encode())), 'HTTP 500'),
                             (urllib.error.URLError('no route'), 'no route'), (TimeoutError('timed out'), 'timed out'),
                             (_Response(b'<html>'), 'could not get an answer')):
        _serve(monkeypatch, [failure])
        with pytest.raises(um.UptimeError, match=message) as err:
            um.call('getMonitors', KEY)
        assert KEY not in str(err.value)


def _fake_uptime(monkeypatch, accounts):
    """
    Serves ``accounts`` (api key -> (monitor limit, monitors)) two a page and records every call; a monitor is a URL,
    or a ``(url, status)`` pair for one that isn't running.
    """
    calls = []
    monkeypatch.setattr(um, 'PAGE_SIZE', 2)

    def call(method, api_key, **params):
        calls.append((method, api_key, params))
        limit, entries = accounts[api_key]
        if method == 'getMonitors':
            page = entries[params['offset']:params['offset'] + params['limit']]
            return {'monitors': [{'url': e, 'status': 2} if isinstance(e, str) else {'url': e[0], 'status': e[1]}
                                 for e in page], 'pagination': {'total': len(entries)}}
        if method == 'getAccountDetails':
            return {'account': {'monitor_limit': limit}}
        return {'monitor': {'id': 1}}

    monkeypatch.setattr(um, 'call', call)
    return calls


def test_monitors_pages_through_the_account_and_stops_on_an_empty_page(monkeypatch):
    calls = _fake_uptime(monkeypatch, {'k': (50, ['https://a/signIn', 'https://b/', 'https://c'])})
    assert [m['url'] for m in um.monitors('k')] == ['https://a/signIn', 'https://b/', 'https://c']
    assert [params['offset'] for _, _, params in calls] == [0, 2]
    # A total that overcounts (a monitor deleted mid-run) must not loop forever.
    monkeypatch.setattr(um, 'call', lambda method, api_key, **params: {'monitors': [], 'pagination': {'total': 9}})
    assert um.monitors('k') == []


def test_host_reads_a_full_url_or_a_bare_host_name():
    assert um.host('https://sidewalk-a.x/signIn') == 'sidewalk-a.x'
    assert um.host('sidewalk-a.x') == 'sidewalk-a.x'


def test_prod_cities_leaves_out_the_cities_with_no_prod_server(repo_copy):
    cities = dict(um.prod_cities(_lines()))
    assert cities['testville-wa'] == 'https://sidewalk-testville.cs.washington.edu'
    assert cities['seattle-wa'] == 'https://sidewalk-sea.cs.washington.edu'
    assert 'crowdstudy' not in cities and 'staging' not in cities


def test_server_answers_only_as_the_city_itself_even_when_its_database_is_down(monkeypatch):
    def health(city_id):
        return json.dumps({'city_id': city_id}).encode()

    cases = [(_Response(health('a')), True), (_Response(health('b')), False),
             (urllib.error.HTTPError('u', 503, 'down', {}, io.BytesIO(health('a'))), True),
             (urllib.error.HTTPError('u', 502, 'proxy', {}, io.BytesIO(b'<html>')), False),
             (urllib.error.URLError('name not known'), False), (_Response(b'[1]'), False)]
    for reply, answers in cases:
        _serve(monkeypatch, [reply])
        assert um.server_answers('a', 'https://sidewalk-a.x') is answers


def test_monitored_hosts_tells_running_monitors_from_paused_ones():
    lists = [[{'url': 'https://a/signIn', 'status': 2}, {'url': 'https://b/signIn', 'status': um.PAUSED}],
             [{'url': 'c', 'status': 9}, {'url': 'https://c/', 'status': um.PAUSED}]]
    assert um.monitored_hosts(lists) == ({'a', 'c'}, {'b'})


def test_add_for_city_uses_the_first_account_with_room(repo_copy, monkeypatch, capsys):
    calls = _fake_uptime(monkeypatch, {'k-full': (2, ['https://x/signIn', 'https://y/signIn']),
                                       'k-roomy': (50, ['https://z/signIn'])})
    monkeypatch.setattr(um, 'server_answers', lambda city_id, url: True)
    um.add_for_city('testville-wa', dry_run=True)
    assert '[dry-run] would add "Testville, WA" -> https://sidewalk-testville.cs.washington.edu/signIn to the ' \
           'roomy account' in capsys.readouterr().out
    assert not any(method == 'newMonitor' for method, _, _ in calls)
    um.add_for_city('testville-wa')
    assert calls[-1] == ('newMonitor', 'k-roomy', {
        'friendly_name': 'Testville, WA', 'url': 'https://sidewalk-testville.cs.washington.edu/signIn',
        'type': um.HTTP_MONITOR, 'interval': um.INTERVAL_SECONDS})
    assert 'Added "Testville, WA"' in capsys.readouterr().out


def test_add_for_city_refuses_what_the_check_would_not_count(repo_copy, monkeypatch, capsys):
    testville = 'https://sidewalk-testville.cs.washington.edu/signIn'
    monkeypatch.setattr(um, 'server_answers', lambda city_id, url: True)
    for city_id, message in (('nowhere', 'nowhere has no prod server'), ('crowdstudy', 'crowdstudy has no prod server'),
                             ('la-piedad-old', 'left unwatched on purpose')):
        with pytest.raises(um.UptimeError, match=message):
            um.add_for_city(city_id)
    _fake_uptime(monkeypatch, {'k-full': (1, ['https://x/signIn']), 'k-roomy': (1, [testville])})
    um.add_for_city('testville-wa')
    assert 'testville-wa already has a monitor' in capsys.readouterr().out
    _fake_uptime(monkeypatch, {'k-full': (1, ['https://x/signIn']), 'k-roomy': (2, [(testville, um.PAUSED)])})
    with pytest.raises(um.UptimeError, match='has a paused monitor; resume it'):
        um.add_for_city('testville-wa')
    _fake_uptime(monkeypatch, {'k-full': (1, ['https://x/signIn']), 'k-roomy': (1, ['https://y/signIn'])})
    with pytest.raises(um.UptimeError, match='every account is at its monitor limit'):
        um.add_for_city('testville-wa')
    monkeypatch.setattr(um, 'server_answers', lambda city_id, url: False)
    with pytest.raises(um.UptimeError, match='does not answer as testville-wa yet'):
        um.add_for_city('testville-wa')


def test_check_all_counts_missing_and_paused_monitors_but_not_servers_that_are_not_up(repo_copy, monkeypatch, capsys):
    cities = [(city_id, url) for city_id, url in um.prod_cities(_lines()) if city_id not in um.NOT_MONITORED]
    (no_monitor, _), (paused_id, paused_url), (not_up, _) = cities[:3]
    monitored = [f'{url}/signIn' for _, url in cities[3:]] + [(f'{paused_url}/signIn', um.PAUSED)]
    _fake_uptime(monkeypatch, {'k-full': (50, monitored), 'k-roomy': (50, [])})
    monkeypatch.setattr(um, 'server_answers', lambda city_id, url: city_id != not_up)
    assert um.check_all() == 2
    out = capsys.readouterr().out
    assert f'  {no_monitor}: ' in out and 'has no monitor' in out
    assert f'  {paused_id}: {paused_url} has only a paused monitor' in out
    assert f'  {not_up}: ' in out and 'does not answer yet' in out
    assert 'la-piedad-old' not in out
    _fake_uptime(monkeypatch, {'k-full': (50, [f'{url}/signIn' for _, url in cities]), 'k-roomy': (50, [])})
    assert um.check_all() == 0
    assert 'Every prod city that is up has a monitor' in capsys.readouterr().out


def test_main_routes_and_exits_by_the_documented_codes(repo_copy, monkeypatch, capsys):
    with pytest.raises(SystemExit) as exit_:
        um.main([])
    assert exit_.value.code == 2 and 'pass either a city id or --check' in capsys.readouterr().err
    with pytest.raises(SystemExit) as exit_:
        um.main(['--check', '--dry-run'])
    assert exit_.value.code == 2 and 'drop --dry-run' in capsys.readouterr().err

    for missing, code in ((3, 1), (0, 0)):
        monkeypatch.setattr(um, 'check_all', lambda: missing)
        with pytest.raises(SystemExit) as exit_:
            um.main(['--check'])
        assert exit_.value.code == code

    added = []
    monkeypatch.setattr(um, 'add_for_city', lambda city_id, dry_run: added.append((city_id, dry_run)))
    um.main(['testville-wa', '--dry-run'])
    assert added == [('testville-wa', True)]

    def broken(city_id, dry_run):
        raise um.UptimeError('getMonitors answered HTTP 500')

    def unnamed(city_id, dry_run):
        sys.exit('error: "state.name.dc" not found in conf/messages/messages.en')

    for failure, message in ((broken, 'error: getMonitors answered HTTP 500.'), (unnamed, 'state.name.dc')):
        monkeypatch.setattr(um, 'add_for_city', failure)
        with pytest.raises(SystemExit) as exit_:
            um.main(['testville-wa'])
        assert exit_.value.code == 2 and message in capsys.readouterr().err
