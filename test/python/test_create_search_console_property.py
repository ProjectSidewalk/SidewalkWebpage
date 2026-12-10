"""
Unit tests for tools/city/create_search_console_property.py. The live site is faked at `fetch` and Google at the GA
script's `api_call`; cityparams lookups run against a copy of the real file. Stdlib-only.
"""

import re
import shutil
import sys
import urllib.error

import pytest

import create_ga_properties as ga
import create_search_console_property as scp
import setup_new_city as snc
from test_create_ga_properties import REPO_ROOT, _Response

SITE = 'https://sidewalk-testville.cs.washington.edu/'
PUBLIC_HOME = (200, {}, '<head><script src="https://www.googletagmanager.com/gtag/js?id=G-TEST"></script></head>')


@pytest.fixture
def repo_copy(tmp_path, monkeypatch):
    """Copies cityparams.conf, points the scripts at it, and registers testville-wa with a prod GA id."""
    (tmp_path / 'conf').mkdir()
    shutil.copy(REPO_ROOT / 'conf' / 'cityparams.conf', tmp_path / 'conf' / 'cityparams.conf')
    for module in (snc, scp):
        monkeypatch.setattr(module, 'CITYPARAMS', tmp_path / 'conf' / 'cityparams.conf')
    snc.add_cityparams_entries('testville-wa', [
        (['landing-page-url', 'prod'], '"https://sidewalk-testville.cs.washington.edu"'),
        (['google-analytics-4-id', 'prod'], '"G-TEST"'),
    ], dry_run=False)
    snc.add_cityparams_entries('emptyville-wa', [
        (['landing-page-url', 'prod'], '"https://sidewalk-emptyville.cs.washington.edu/"'),
        (['google-analytics-4-id', 'prod'], '""'),
    ], dry_run=False)
    return tmp_path


def _fake_site(monkeypatch, home, sitemap_status=200):
    pages = {SITE: home, SITE + 'sitemap.xml': (sitemap_status, {}, '')}
    monkeypatch.setattr(scp, 'fetch', lambda url: pages[url])


def test_site_url_is_the_prod_address_with_one_trailing_slash(repo_copy):
    lines = scp.CITYPARAMS.read_text().split('\n')
    assert scp.site_url(lines, 'testville-wa') == SITE
    assert scp.site_url(lines, 'emptyville-wa') == 'https://sidewalk-emptyville.cs.washington.edu/'


class _OkResponse(_Response):
    status = 200
    headers = {'X-Robots-Tag': 'all'}

    def __init__(self):
        super().__init__(b'<html>')


def test_fetch_returns_the_status_for_success_http_errors_and_unreachable_hosts(monkeypatch):
    monkeypatch.setattr(scp.urllib.request, 'urlopen', lambda url, timeout: _OkResponse())
    assert scp.fetch(SITE) == (200, {'X-Robots-Tag': 'all'}, '<html>')

    def not_found(url, timeout):
        raise urllib.error.HTTPError(url, 404, 'Not Found', {'X-Robots-Tag': 'noindex'}, None)

    monkeypatch.setattr(scp.urllib.request, 'urlopen', not_found)
    assert scp.fetch(SITE) == (404, {'X-Robots-Tag': 'noindex'}, '')

    def unreachable(url, timeout):
        raise urllib.error.URLError('name not known')

    monkeypatch.setattr(scp.urllib.request, 'urlopen', unreachable)
    assert scp.fetch(SITE) == (None, {}, 'name not known')

    def slow(url, timeout):
        raise TimeoutError('timed out')

    monkeypatch.setattr(scp.urllib.request, 'urlopen', slow)
    assert scp.fetch(SITE) == (None, {}, 'timed out')


def test_public_problems_passes_a_public_city(monkeypatch):
    _fake_site(monkeypatch, PUBLIC_HOME)
    assert scp.public_problems(SITE, 'G-TEST') == []


def test_public_problems_names_every_private_signal_and_a_missing_ga_tag(monkeypatch):
    private_home = (200, {'X-Robots-Tag': 'noindex, nofollow'},
                    '<meta name="robots" content="noindex, nofollow"><script src="gtag/js?id=G-OTHER"></script>')
    _fake_site(monkeypatch, private_home, sitemap_status=404)
    assert scp.public_problems(SITE, 'G-TEST') == [
        'the home page sends "X-Robots-Tag: noindex"',
        'the home page has a noindex robots meta tag',
        'the home page does not load GA tag G-TEST, which verification goes through',
        '/sitemap.xml answered 404 (a private city serves none)',
    ]


def test_public_problems_reports_a_home_page_that_did_not_load(monkeypatch):
    _fake_site(monkeypatch, (503, {}, ''))
    assert scp.public_problems(SITE, 'G-TEST') == ['the home page answered 503']
    _fake_site(monkeypatch, (None, {}, 'name not known'), sitemap_status=None)
    assert scp.public_problems(SITE, 'G-TEST') == ['the home page answered name not known',
                                                   '/sitemap.xml answered None (a private city serves none)']


def _fake_google(monkeypatch):
    """Records every API call; the property read answers that the service account owns the site."""
    calls = []

    def api_call(method, url, token, payload=None):
        calls.append((method, url, payload))
        return {'permissionLevel': 'siteOwner'} if method == 'GET' else {}

    monkeypatch.setattr(ga, 'api_call', api_call)
    return calls


def test_register_site_verifies_through_ga_then_adds_the_site_and_its_sitemap(monkeypatch):
    calls = _fake_google(monkeypatch)
    assert scp.register_site('tok', SITE) == 'siteOwner'
    encoded = 'https%3A%2F%2Fsidewalk-testville.cs.washington.edu%2F'
    assert calls == [
        ('POST', f'{scp.VERIFY_API}/webResource?verificationMethod=ANALYTICS',
         {'site': {'type': 'SITE', 'identifier': SITE}}),
        ('PUT', f'{scp.CONSOLE_API}/sites/{encoded}', None),
        ('PUT', f'{scp.CONSOLE_API}/sites/{encoded}/sitemaps/{encoded}sitemap.xml', None),
        ('GET', f'{scp.CONSOLE_API}/sites/{encoded}', None),
    ]


def test_register_dry_run_checks_the_site_and_stops_before_google(repo_copy, monkeypatch, capsys):
    _fake_site(monkeypatch, PUBLIC_HOME)
    monkeypatch.setattr(ga, 'access_token', lambda scope: pytest.fail('dry run asked for a token'))
    scp.register(['testville-wa'], dry_run=True)
    out = capsys.readouterr().out
    assert f'testville-wa: {SITE}' in out and '[dry-run] all public' in out


def test_register_refuses_every_city_when_one_is_not_ready(repo_copy, monkeypatch, capsys):
    _fake_site(monkeypatch, PUBLIC_HOME, sitemap_status=404)
    monkeypatch.setattr(ga, 'access_token', lambda scope: pytest.fail('a refused run asked for a token'))
    with pytest.raises(SystemExit, match='nothing registered'):
        scp.register(['testville-wa', 'emptyville-wa'])
    out = capsys.readouterr().out
    assert 'not ready: /sitemap.xml answered 404' in out
    assert 'not ready: it has no prod GA id in cityparams.conf' in out


def test_register_verifies_adds_and_prints_the_step_left_by_hand(repo_copy, monkeypatch, capsys):
    _fake_site(monkeypatch, PUBLIC_HOME)
    scopes = []
    monkeypatch.setattr(ga, 'access_token', lambda scope: scopes.append(scope) or 'tok')
    _fake_google(monkeypatch)
    scp.register(['testville-wa'])
    out = capsys.readouterr().out
    assert scopes == [scp.SCOPES]
    assert 'testville-wa: verified through GA, added to Search Console (siteOwner), sitemap submitted' in out
    assert ('search-console/ownership?resource_id=https%3A%2F%2Fsidewalk-testville.cs.washington.edu%2F:\n'
            '    1. "Verify your ownership" (it verifies through Google Analytics by itself)\n'
            f'    2. inspect {SITE}api and click "Request indexing"') in out


def test_resolved_value_follows_a_reference_to_the_entry_it_names(repo_copy):
    lines = scp.CITYPARAMS.read_text().split('\n')
    zurich_ga = scp.cityparams_value(lines, ['google-analytics-4-id', 'prod'], 'zurich')
    assert zurich_ga.startswith('G-')
    assert scp.resolved_value(lines, ['google-analytics-4-id', 'prod'], 'zurich-infra3d') == zurich_ga
    assert scp.resolved_value(lines, ['status'], 'new-taipei-tw') == 'private'
    assert scp.resolved_value(lines, ['status'], 'nowhere') == ''


def test_public_prod_cities_follows_the_apps_indexing_rule(repo_copy):
    lines = scp.CITYPARAMS.read_text().split('\n')
    public = scp.public_prod_cities(lines)
    assert 'seattle-wa' in public and 'zurich' not in public and 'new-taipei-tw' not in public
    start, close = snc.find_block(lines, 'status')
    for i in range(start, close):
        lines[i] = re.sub(r'^(\s*(taipei|staging|zurich|zurich-infra3d) = )"private"$', r'\1"public"', lines[i])
    public = scp.public_prod_cities(lines)
    # Taiwan's cities follow Taipei; staging has no prod server; Infra3D pages all need a sign-in.
    assert 'new-taipei-tw' in public and 'zurich' in public
    assert 'staging' not in public and 'zurich-infra3d' not in public


def test_check_all_lists_cities_with_no_property_or_no_person_verified(repo_copy, monkeypatch, capsys):
    lines = scp.CITYPARAMS.read_text().split('\n')
    city_ids = scp.public_prod_cities(lines)
    sites = [scp.site_url(lines, city_id) for city_id in city_ids]
    monkeypatch.setattr(ga, 'access_token', lambda scope: 'tok')
    robot = 'bot@project.iam.gserviceaccount.com'

    def google(entries, records):
        return lambda method, url, token: {'siteEntry': entries} if url.endswith('/sites') else {'items': records}

    owned = [{'siteUrl': site, 'permissionLevel': 'siteOwner'} for site in sites[1:]]
    verified = [{'site': {'identifier': site}, 'owners': [robot, 'person@x']} for site in sites[2:]]
    monkeypatch.setattr(ga, 'api_call', google(
        owned + [{'siteUrl': sites[0], 'permissionLevel': 'siteUnverifiedUser'}],
        verified + [{'site': {'identifier': sites[1]}, 'owners': [robot]}, {'site': {'identifier': sites[0]}}]))
    assert scp.check_all() == 2
    out = capsys.readouterr().out
    assert f'  {city_ids[0]}: {sites[0]} has no property' in out
    assert f'  {city_ids[1]}: no person has verified {sites[1]}; "Verify your ownership" at ' \
           f'{scp.ownership_link(sites[1])}' in out
    monkeypatch.setattr(ga, 'api_call', google(
        owned + [{'siteUrl': sites[0], 'permissionLevel': 'siteOwner'}],
        [{'site': {'identifier': site}, 'owners': ['person@x']} for site in sites]))
    assert scp.check_all() == 0
    assert 'Every public prod city has a Search Console property a person has verified' in capsys.readouterr().out


def test_main_routes_city_ids_and_check(repo_copy, monkeypatch, capsys):
    seen = []
    monkeypatch.setattr(scp, 'register', lambda *args: seen.append(args))
    monkeypatch.setattr(sys, 'argv', ['x', 'testville-wa', 'emptyville-wa', '--dry-run'])
    scp.main()
    monkeypatch.setattr(sys, 'argv', ['x', 'testville-wa'])
    scp.main()
    assert seen == [(['testville-wa', 'emptyville-wa'], True), (['testville-wa'], False)]
    for argv, message in ((['x'], 'pass either city ids or --check'),
                          (['x', '--check', '--dry-run'], 'drop --dry-run')):
        monkeypatch.setattr(sys, 'argv', argv)
        with pytest.raises(SystemExit) as exit_:
            scp.main()
        assert exit_.value.code == 2 and message in capsys.readouterr().err
    for missing, code in ((2, 1), (0, 0)):
        monkeypatch.setattr(scp, 'check_all', lambda: missing)
        monkeypatch.setattr(sys, 'argv', ['x', '--check'])
        with pytest.raises(SystemExit) as exit_:
            scp.main()
        assert exit_.value.code == code

    def refused(city_ids, dry_run):
        sys.exit('error: nothing registered.')

    monkeypatch.setattr(scp, 'register', refused)
    monkeypatch.setattr(sys, 'argv', ['x', 'testville-wa'])
    with pytest.raises(SystemExit) as exit_:
        scp.main()
    assert exit_.value.code == 2 and 'error: nothing registered.' in capsys.readouterr().err
