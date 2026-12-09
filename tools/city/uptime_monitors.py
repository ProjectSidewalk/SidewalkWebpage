"""
Adds a city's UptimeRobot monitor, or checks that every prod city has one (#6115).

    python3 tools/city/uptime_monitors.py newport-ky            # add the city's monitor
    python3 tools/city/uptime_monitors.py newport-ky --dry-run  # show what would be added, change nothing
    python3 tools/city/uptime_monitors.py --check               # list every prod city with no monitor

Only prod is monitored, private cities included, from the day the city's prod server is up. A monitor checks the
city's prod `/signIn` every 5 minutes and is named like its GA property ("Chicago, IL"). A free account holds 50
monitors, so ours are spread over several: a city counts as monitored when any account has a monitor on its host, and
a new one goes in the first account with room.

Exit status: 0 on success (for --check, nothing missing), 1 when --check finds a city missing, 2 on an error.

One-time setup: `uptimerobot-api-keys.json` in the repo root (git-ignored) lists each account's Main API key, from
UptimeRobot's Integrations & API page. The keys are never printed, not even in an error.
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
INTERVAL_SECONDS = 300
# Prod deployments we chose not to watch: la-piedad-old is the old copy of La Piedad.
NOT_MONITORED = {'la-piedad-old'}

CITYPARAMS = setup_new_city.CITYPARAMS
KEY_FILE = setup_new_city.REPO_ROOT / 'uptimerobot-api-keys.json'


class UptimeError(Exception):
    """UptimeRobot could not be read or changed; the message says why."""


def load_accounts():
    """The key file's accounts, as ``[{'label': ..., 'api_key': ...}, ...]``."""
    if not KEY_FILE.is_file():
        raise UptimeError(f'no {KEY_FILE.name} in the repo root; see the module docstring')
    accounts = json.loads(KEY_FILE.read_text())['accounts']
    if any('PASTE' in account['api_key'] for account in accounts):
        raise UptimeError(f'{KEY_FILE.name} still has a placeholder key')
    return accounts


def call(method, api_key, **params):
    """
    Sends one v2 API call and returns its reply.

    The free plan allows 10 calls a minute, so a "too many requests" answer waits as long as UptimeRobot says and
    tries again. UptimeRobot can echo a bad key back in its error, so the key is blanked out of any message.
    """
    data = urllib.parse.urlencode({'api_key': api_key, 'format': 'json', **params}).encode()
    while True:
        try:
            with urllib.request.urlopen(f'{API}/{method}', data=data, timeout=30) as resp:
                reply = json.load(resp)
            break
        except urllib.error.HTTPError as err:
            if err.code != 429:
                raise UptimeError(f'{method} answered HTTP {err.code}') from None
            time.sleep(int(err.headers.get('Retry-After') or 60))
        except urllib.error.URLError as err:
            raise UptimeError(f'{method} could not reach UptimeRobot ({err.reason})') from None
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
    return urllib.parse.urlsplit(url).hostname


def prod_cities(lines):
    """``[(city_id, prod_url), ...]`` for every city with a prod server."""
    start, close = setup_new_city.find_block(lines, 'landing-page-url')
    start, close = setup_new_city.find_block(lines, 'prod', start)
    pairs = re.findall(r'^\s*([a-z0-9-]+)\s*=\s*"([^"]+)"', '\n'.join(lines[start + 1:close]), re.M)
    not_deployed = re.findall(r'"([^"]+)"', setup_new_city.cityparams_value(lines, ['not-deployed'], 'prod'))
    return [(city_id, url.rstrip('/')) for city_id, url in pairs if city_id not in not_deployed]


def unmonitored(cities, monitor_lists):
    """The cities whose host no monitor in any account checks."""
    covered = {host(monitor['url']) for monitor_list in monitor_lists for monitor in monitor_list}
    return [(city_id, url) for city_id, url in cities if host(url) not in covered]


def add_for_city(city_id, dry_run=False):
    """Adds the city's monitor to the first account with room, unless some account already has one."""
    lines = CITYPARAMS.read_text().split('\n')
    url = setup_new_city.cityparams_value(lines, ['landing-page-url', 'prod'], city_id).rstrip('/')
    accounts = [(account, monitors(account['api_key'])) for account in load_accounts()]
    if not unmonitored([(city_id, url)], [monitor_list for _, monitor_list in accounts]):
        print(f'  {city_id} already has a monitor.')
        return
    target = next((account for account, monitor_list in accounts
                   if len(monitor_list) < call('getAccountDetails', account['api_key'])['account']['monitor_limit']),
                  None)
    if target is None:
        raise UptimeError(f'every account is at its monitor limit; add another account to {KEY_FILE.name}')
    name = ga.property_display_name(lines, city_id)
    if dry_run:
        print(f'  [dry-run] would add "{name}" -> {url}/signIn to the {target["label"]} account')
        return
    call('newMonitor', target['api_key'], friendly_name=name, url=f'{url}/signIn', type=HTTP_MONITOR,
         interval=INTERVAL_SECONDS)
    print(f'  Added "{name}" -> {url}/signIn, every 5 minutes, to the {target["label"]} account.')


def check_all():
    """
    Prints every prod city no monitor checks, apart from the ones in NOT_MONITORED.

    Returns:
        How many there are.
    """
    lines = CITYPARAMS.read_text().split('\n')
    cities = [(city_id, url) for city_id, url in prod_cities(lines) if city_id not in NOT_MONITORED]
    missing = unmonitored(cities, [monitors(account['api_key']) for account in load_accounts()])
    for city_id, url in missing:
        print(f'  {city_id}: {url}')
    if not missing:
        print('  Every prod city has a monitor.')
    return len(missing)


def main(argv=None):
    parser = argparse.ArgumentParser(description="Add a city's UptimeRobot monitor, or check every prod city has one.")
    parser.add_argument('city_id', nargs='?', help='The cityparams city id, e.g. "newport-ky".')
    parser.add_argument('--dry-run', action='store_true', help='Show what would be added and change nothing.')
    parser.add_argument('--check', action='store_true',
                        help='List every prod city with no monitor, changing nothing; exits 1 if any.')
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


if __name__ == '__main__':
    main()
