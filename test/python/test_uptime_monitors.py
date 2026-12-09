"""
Unit tests for tools/city/uptime_monitors.py, which adds a city's UptimeRobot monitor or checks every prod city has one.

The cityparams/messages lookups run against copies of the real files with a test city registered through
setup_new_city; UptimeRobot is faked at `call` (or at `urllib` for `call` itself). Stdlib-only.
"""

import io
import json
import shutil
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


def test_load_accounts_needs_a_filled_key_file(repo_copy):
    assert [account['label'] for account in um.load_accounts()] == ['full', 'roomy']
    um.KEY_FILE.write_text(json.dumps({'accounts': [{'label': 'a', 'api_key': 'PASTE-MAIN-API-KEY-HERE'}]}))
    with pytest.raises(um.UptimeError, match='still has a placeholder key'):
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


def test_call_waits_out_the_rate_limit_and_tries_again(monkeypatch):
    replies = [urllib.error.HTTPError('u', 429, 'slow down', {'Retry-After': '7'}, None),
               urllib.error.HTTPError('u', 429, 'slow down', {}, None), _Response(b'{"stat": "ok"}')]
    slept = []

    def urlopen(url, data, timeout):
        reply = replies.pop(0)
        if isinstance(reply, Exception):
            raise reply
        return reply

    monkeypatch.setattr(um.urllib.request, 'urlopen', urlopen)
    monkeypatch.setattr(um.time, 'sleep', slept.append)
    assert um.call('getMonitors', KEY) == {'stat': 'ok'}
    assert slept == [7, 60]


def test_call_errors_never_show_the_key(monkeypatch):
    def fail_reply(url, data, timeout):
        return _Response(json.dumps({'stat': 'fail', 'error': {'type': 'invalid_parameter',
                                                                'passed_value': KEY}}).encode())

    monkeypatch.setattr(um.urllib.request, 'urlopen', fail_reply)
    with pytest.raises(um.UptimeError) as err:
        um.call('getMonitors', KEY)
    assert 'invalid_parameter' in str(err.value) and KEY not in str(err.value) and '<key>' in str(err.value)

    def server_error(url, data, timeout):
        raise urllib.error.HTTPError(url, 500, 'oops', {}, io.BytesIO(KEY.encode()))

    monkeypatch.setattr(um.urllib.request, 'urlopen', server_error)
    with pytest.raises(um.UptimeError, match='getMonitors answered HTTP 500'):
        um.call('getMonitors', KEY)

    def unreachable(url, data, timeout):
        raise urllib.error.URLError('no route')

    monkeypatch.setattr(um.urllib.request, 'urlopen', unreachable)
    with pytest.raises(um.UptimeError, match=r'could not reach UptimeRobot \(no route\)'):
        um.call('getMonitors', KEY)


def _fake_uptime(monkeypatch, accounts):
    """Serves ``accounts`` (api key -> (monitor limit, monitor urls)) two a page, and records every call."""
    calls = []
    monkeypatch.setattr(um, 'PAGE_SIZE', 2)

    def call(method, api_key, **params):
        calls.append((method, api_key, params))
        limit, urls = accounts[api_key]
        if method == 'getMonitors':
            page = urls[params['offset']:params['offset'] + params['limit']]
            return {'monitors': [{'url': url} for url in page], 'pagination': {'total': len(urls)}}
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


def test_prod_cities_leaves_out_the_cities_with_no_prod_server(repo_copy):
    cities = dict(um.prod_cities(_lines()))
    assert cities['testville-wa'] == 'https://sidewalk-testville.cs.washington.edu'
    assert cities['seattle-wa'] == 'https://sidewalk-sea.cs.washington.edu'
    assert 'crowdstudy' not in cities and 'staging' not in cities


def test_unmonitored_matches_on_the_host_whatever_the_path():
    cities = [('a', 'https://sidewalk-a.x'), ('b', 'https://sidewalk-b.x'), ('c', 'https://sidewalk-c.x')]
    monitor_lists = [[{'url': 'https://sidewalk-a.x/signIn'}], [{'url': 'http://sidewalk-c.x'}]]
    assert um.unmonitored(cities, monitor_lists) == [('b', 'https://sidewalk-b.x')]


def test_add_for_city_uses_the_first_account_with_room(repo_copy, monkeypatch, capsys):
    calls = _fake_uptime(monkeypatch, {'k-full': (2, ['https://x/signIn', 'https://y/signIn']),
                                       'k-roomy': (50, ['https://z/signIn'])})
    um.add_for_city('testville-wa', dry_run=True)
    assert '[dry-run] would add "Testville, WA" -> https://sidewalk-testville.cs.washington.edu/signIn to the ' \
           'roomy account' in capsys.readouterr().out
    assert not any(method == 'newMonitor' for method, _, _ in calls)
    um.add_for_city('testville-wa')
    assert calls[-1] == ('newMonitor', 'k-roomy', {
        'friendly_name': 'Testville, WA', 'url': 'https://sidewalk-testville.cs.washington.edu/signIn',
        'type': um.HTTP_MONITOR, 'interval': um.INTERVAL_SECONDS})
    assert 'Added "Testville, WA"' in capsys.readouterr().out


def test_add_for_city_skips_a_monitored_city_and_stops_when_every_account_is_full(repo_copy, monkeypatch, capsys):
    _fake_uptime(monkeypatch, {'k-full': (1, ['https://x/signIn']),
                               'k-roomy': (1, ['https://sidewalk-testville.cs.washington.edu/signIn'])})
    um.add_for_city('testville-wa')
    assert 'testville-wa already has a monitor' in capsys.readouterr().out
    _fake_uptime(monkeypatch, {'k-full': (1, ['https://x/signIn']), 'k-roomy': (1, ['https://y/signIn'])})
    with pytest.raises(um.UptimeError, match='every account is at its monitor limit'):
        um.add_for_city('testville-wa')


def test_check_all_lists_the_unmonitored_prod_cities(repo_copy, monkeypatch, capsys):
    every_city = [f'{url}/signIn' for _, url in um.prod_cities(_lines())]
    _fake_uptime(monkeypatch, {'k-full': (50, every_city[:3]), 'k-roomy': (50, every_city[4:])})
    assert um.check_all() == 1
    city_id, url = um.prod_cities(_lines())[3]
    assert f'  {city_id}: {url}' in capsys.readouterr().out
    skipped = [f'{url}/signIn' for city_id, url in um.prod_cities(_lines()) if city_id in um.NOT_MONITORED]
    assert skipped
    _fake_uptime(monkeypatch, {'k-full': (50, [url for url in every_city if url not in skipped]), 'k-roomy': (50, [])})
    assert um.check_all() == 0
    assert 'Every prod city has a monitor' in capsys.readouterr().out


def test_main_routes_and_exits_by_the_documented_codes(repo_copy, monkeypatch, capsys):
    with pytest.raises(SystemExit) as exit_:
        um.main([])
    assert exit_.value.code == 2 and 'pass either a city id or --check' in capsys.readouterr().err
    with pytest.raises(SystemExit) as exit_:
        um.main(['--check', '--dry-run'])
    assert exit_.value.code == 2 and 'drop --dry-run' in capsys.readouterr().err

    monkeypatch.setattr(um, 'check_all', lambda: 3)
    with pytest.raises(SystemExit) as exit_:
        um.main(['--check'])
    assert exit_.value.code == 1
    monkeypatch.setattr(um, 'check_all', lambda: 0)
    with pytest.raises(SystemExit) as exit_:
        um.main(['--check'])
    assert exit_.value.code == 0

    added = []
    monkeypatch.setattr(um, 'add_for_city', lambda city_id, dry_run: added.append((city_id, dry_run)))
    um.main(['testville-wa', '--dry-run'])
    assert added == [('testville-wa', True)]

    def broken(city_id, dry_run):
        raise um.UptimeError('getMonitors answered HTTP 500')

    monkeypatch.setattr(um, 'add_for_city', broken)
    with pytest.raises(SystemExit) as exit_:
        um.main(['testville-wa'])
    assert exit_.value.code == 2 and 'error: getMonitors answered HTTP 500.' in capsys.readouterr().err
