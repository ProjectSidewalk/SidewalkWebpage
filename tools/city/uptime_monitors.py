"""
Adds a city's UptimeRobot monitor, or checks that every prod city has one (#6115).

    python3 tools/city/uptime_monitors.py newport-ky            # add the city's monitor
    python3 tools/city/uptime_monitors.py newport-ky --dry-run  # show what would be added
    python3 tools/city/uptime_monitors.py --check               # list prod cities with no running monitor

Every prod city gets one, private or not, once its server answers. Before that a monitor would email "down" every 5
minutes, so adding one refuses, and `--check` lists the city apart without failing. A monitor checks `/health` every
5 minutes, is named like the city's GA property ("Chicago, IL"), and goes in the first account with room (a free
account holds 50). A paused monitor counts as missing.

Exit status: 0 on success (for --check, nothing missing), 1 when --check finds a city missing, 2 on an error.

One-time setup: `uptimerobot-api-keys.json` in the repo root (git-ignored) holds each account's Main API key, from
UptimeRobot's Integrations & API page. The label only names the account in messages, and keys are never printed:

    {"accounts": [{"label": "first account", "api_key": "u123-..."}, {"label": "second account", "api_key": "..."}]}
"""

import argparse
import json
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

import create_ga_properties as ga
import setup_new_city

API = 'https://api.uptimerobot.com/v2'
PAGE_SIZE = 50
HTTP_MONITOR = 1
PAUSED = 0
INTERVAL_SECONDS = 300
# Answers without a session or a log row, and fails when the database does (#3742).
CHECK_PATH = '/health'
RATE_LIMIT_TRIES = 3
# Prod deployments we chose not to watch: la-piedad-old is the old copy of La Piedad.
NOT_MONITORED = {'la-piedad-old'}

CITYPARAMS = setup_new_city.CITYPARAMS
KEY_FILE = setup_new_city.REPO_ROOT / 'uptimerobot-api-keys.json'
KEY_FILE_SHAPE = '{"accounts": [{"label": ..., "api_key": ...}, ...]}'


class UptimeError(Exception):
    """UptimeRobot failed, or the city can't be monitored; the message says why."""


def load_accounts():
    """The key file's accounts, as ``[{'label': ..., 'api_key': ...}, ...]``."""
    if not KEY_FILE.is_file():
        raise UptimeError(f'no {KEY_FILE.name} in the repo root; see the module docstring')
    try:
        accounts = json.loads(KEY_FILE.read_text())['accounts']
        keys = [(account['label'], account['api_key']) for account in accounts]
    except (ValueError, KeyError, TypeError):
        raise UptimeError(f'{KEY_FILE.name} must look like {KEY_FILE_SHAPE}') from None
    if not keys or any(not isinstance(key, str) or 'PASTE' in key for _, key in keys):
        raise UptimeError(f'{KEY_FILE.name} has no accounts, or still has a placeholder key')
    return accounts


def call(method, api_key, **params):
    """
    Sends one v2 API call and returns its reply. A rate-limited call waits as long as UptimeRobot says (at least a
    second) and retries a few times. The key is blanked out of errors, since UptimeRobot can echo a bad one back.
    """
    data = urllib.parse.urlencode({'api_key': api_key, 'format': 'json', **params}).encode()
    attempt = 1
    while True:
        try:
            with urllib.request.urlopen(f'{API}/{method}', data=data, timeout=30) as resp:
                reply = json.load(resp)
            break
        except urllib.error.HTTPError as err:
            if err.code != 429 or attempt == RATE_LIMIT_TRIES:
                raise UptimeError(f'{method} answered HTTP {err.code}') from None
            retry_after = str(err.headers.get('Retry-After') or '')
            time.sleep(max(int(retry_after), 1) if retry_after.isdigit() else 60)
            attempt += 1
        except (OSError, ValueError) as err:
            raise UptimeError(f'{method} could not get an answer from UptimeRobot ({err})') from None
    if reply.get('stat') != 'ok':
        raise UptimeError(f'{method} failed: {json.dumps(reply.get("error", reply)).replace(api_key, "<key>")}')
    return reply


def monitors(api_key):
    """Every monitor in the account, a page at a time."""
    found = []
    while True:
        reply = call('getMonitors', api_key, offset=len(found), limit=PAGE_SIZE)
        found += reply['monitors']
        if not reply['monitors'] or len(found) >= reply['pagination']['total']:
            return found


def host(url):
    """The URL's host name; a monitor saved as a bare host name has no scheme to split on."""
    return urllib.parse.urlsplit(url if '://' in url else f'https://{url}').hostname


def prod_cities(lines):
    """``[(city_id, prod_url), ...]`` for every city configured with a prod server."""
    start, close = setup_new_city.find_block(lines, 'landing-page-url')
    start, close = setup_new_city.find_block(lines, 'prod', start)
    pairs = re.findall(r'^\s*([a-z0-9-]+)\s*=\s*"([^"]+)"', '\n'.join(lines[start + 1:close]), re.M)
    not_deployed = re.findall(r'"([^"]+)"', setup_new_city.cityparams_value(lines, ['not-deployed'], 'prod'))
    return [(city_id, url.rstrip('/')) for city_id, url in pairs if city_id not in not_deployed]


def server_answers(city_id, url):
    """Whether the city's own app answers at ``url``; its `/health` names the city even with the database down."""
    try:
        with urllib.request.urlopen(f'{url}/health', timeout=30) as resp:
            body = resp.read()
    except urllib.error.HTTPError as err:
        body = err.read()
    except OSError:
        return False
    try:
        return json.loads(body).get('city_id') == city_id
    except (ValueError, AttributeError):
        return False


def monitored_hosts(monitor_lists):
    """``(watching, paused)``: the hosts some running monitor checks, and those only a paused one does."""
    every = [monitor for monitor_list in monitor_lists for monitor in monitor_list]
    watching = {host(monitor['url']) for monitor in every if monitor.get('status') != PAUSED}
    return watching, {host(monitor['url']) for monitor in every} - watching


def add_for_city(city_id, dry_run=False):
    """Adds the city's monitor to the first account with room, unless it has one or can't be monitored yet."""
    lines = CITYPARAMS.read_text().split('\n')
    url = dict(prod_cities(lines)).get(city_id)
    if url is None:
        raise UptimeError(f'{city_id} has no prod server in cityparams.conf')
    if city_id in NOT_MONITORED:
        raise UptimeError(f'{city_id} is in NOT_MONITORED, so it is left unwatched on purpose')
    accounts = [(account, monitors(account['api_key'])) for account in load_accounts()]
    watching, paused = monitored_hosts([monitor_list for _, monitor_list in accounts])
    if host(url) in watching:
        print(f'  {city_id} already has a monitor.')
        return
    if host(url) in paused:
        raise UptimeError(f'{city_id} has a paused monitor; resume it in UptimeRobot instead of adding another')
    if not server_answers(city_id, url):
        raise UptimeError(f'{url} does not answer as {city_id} yet; add its monitor once IT has set the server up')
    target = next((account for account, monitor_list in accounts
                   if len(monitor_list) < call('getAccountDetails', account['api_key'])['account']['monitor_limit']),
                  None)
    if target is None:
        raise UptimeError(f'every account is at its monitor limit; add another account to {KEY_FILE.name}')
    name = ga.property_display_name(lines, city_id)
    if dry_run:
        print(f'  [dry-run] would add "{name}" -> {url}{CHECK_PATH} to the {target["label"]} account')
        return
    call('newMonitor', target['api_key'], friendly_name=name, url=f'{url}{CHECK_PATH}', type=HTTP_MONITOR,
         interval=INTERVAL_SECONDS)
    print(f'  Added "{name}" -> {url}{CHECK_PATH}, every 5 minutes, to the {target["label"]} account.')


def check_all():
    """
    Prints every prod city with no running monitor (NOT_MONITORED aside), and those whose server isn't up yet; returns
    how many are missing a monitor, not counting the latter.
    """
    lines = CITYPARAMS.read_text().split('\n')
    watching, paused = monitored_hosts([monitors(account['api_key']) for account in load_accounts()])
    missing = 0
    for city_id, url in prod_cities(lines):
        if city_id in NOT_MONITORED or host(url) in watching:
            continue
        if host(url) in paused:
            print(f'  {city_id}: {url} has only a paused monitor')
        elif server_answers(city_id, url):
            print(f'  {city_id}: {url} has no monitor')
        else:
            print(f'  {city_id}: {url} does not answer yet, so it needs no monitor until it does')
            continue
        missing += 1
    if not missing:
        print('  Every prod city that is up has a monitor.')
    return missing


def main(argv=None):
    parser = argparse.ArgumentParser(description="Add a city's UptimeRobot monitor, or check every prod city has one.")
    parser.add_argument('city_id', nargs='?', help='The cityparams city id, e.g. "newport-ky".')
    parser.add_argument('--dry-run', action='store_true', help='Show what would be added and change nothing.')
    parser.add_argument('--check', action='store_true',
                        help='List every prod city with no working monitor, changing nothing; exits 1 if any.')
    args = parser.parse_args(argv)
    if args.check == bool(args.city_id):
        parser.error('pass either a city id or --check')
    if args.check and args.dry_run:
        parser.error('--check never changes anything; drop --dry-run')
    try:
        if args.check:
            sys.exit(1 if check_all() else 0)
        add_for_city(args.city_id, args.dry_run)
    except UptimeError as err:
        print(f'error: {err}.', file=sys.stderr)
        sys.exit(2)
    except SystemExit as stop:
        # The shared cityparams helpers stop with a message, which exits 1 and would read as "a city is missing".
        if not isinstance(stop.code, str):
            raise
        print(stop.code, file=sys.stderr)
        sys.exit(2)


if __name__ == '__main__':
    main()
