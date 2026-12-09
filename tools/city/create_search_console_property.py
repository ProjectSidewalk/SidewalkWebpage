"""
Registers a public prod city in Google Search Console: adds its URL-prefix property, verifies it through the city's
Google Analytics tag, and submits its sitemap (#6115).

Run it once the city is public on prod, that is after the release that sets its `status` to "public" is live, and
never earlier: a private city serves noindex and no sitemap, and a page Google crawls while it says noindex can stay
out of the index for many months (#5059). So it first checks each host really is public, and refuses otherwise:

    python3 tools/city/create_search_console_property.py newport-ky

Several city ids may be given, and all are checked before any is registered. Reruns are safe: verifying, adding the
site and submitting the sitemap again change nothing. `--check` lists every public prod city the service account
doesn't own a property for, and exits 1 if there is one; the release runbook runs it, so a city that went public
without this step gets caught at the next release.

All of that is done as the service account, so two steps are left for the project's Google account (the one that
owns the other cities' properties), and the script prints the link for both. "Verify your ownership", without which
that account can't see the property; it verifies through Google Analytics in one click. Then "Request indexing" on the
city's `/api` page, which no API can do (Google allows about 11 a day per account).

One-time setup, on top of create_ga_properties.py's (same key file, same service account): in the service account's
GCP project, enable the "Google Search Console API" and the "Site Verification API". Verifying through the GA tag
needs edit rights on the city's GA property, which the service account's Editor role on the GA accounts gives.

`--dry-run` runs the public checks and prints the plan, then stops before any auth or API call.
"""

import argparse
import re
import sys
import urllib.error
import urllib.parse
import urllib.request

import create_ga_properties as ga
import setup_new_city

SCOPES = 'https://www.googleapis.com/auth/siteverification https://www.googleapis.com/auth/webmasters'
VERIFY_API = 'https://www.googleapis.com/siteVerification/v1'
CONSOLE_API = 'https://www.googleapis.com/webmasters/v3'

CITYPARAMS = setup_new_city.CITYPARAMS
cityparams_value = setup_new_city.cityparams_value

NOINDEX_META = re.compile(r'<meta\s+name="robots"\s+content="[^"]*noindex', re.IGNORECASE)


def public_prod_cities(lines):
    """Every city whose cityparams status is "public" and that has a prod server."""
    start, close = setup_new_city.find_block(lines, 'status')
    statuses = dict(re.findall(r'^\s*([a-z0-9-]+)\s*=\s*(\S+)', '\n'.join(lines[start + 1:close]), re.M))
    # The Taiwan cities borrow Taipei's status by reference, so follow one.
    resolved = {city_id: statuses.get(value[len('${city-params.status.'):-1], value) if value.startswith('${')
                else value for city_id, value in statuses.items()}
    not_deployed = setup_new_city.cityparams_value(lines, ['not-deployed'], 'prod')
    return [city_id for city_id, value in resolved.items()
            if value == '"public"' and f'"{city_id}"' not in not_deployed]


def site_url(lines, city_id):
    """The city's prod address as a URL-prefix property, which Search Console writes with a trailing slash."""
    return cityparams_value(lines, ['landing-page-url', 'prod'], city_id).rstrip('/') + '/'


def fetch(url):
    """``(status, headers, body)`` for a plain GET; an HTTP error status comes back the same way rather than raising."""
    try:
        with urllib.request.urlopen(url, timeout=30) as resp:
            return resp.status, resp.headers, resp.read().decode('utf-8', 'replace')
    except urllib.error.HTTPError as err:
        return err.code, err.headers, ''
    except urllib.error.URLError as err:
        return None, {}, str(err.reason)


def public_problems(site, measurement_id):
    """
    Why the live site isn't ready for Google yet, as a list; empty when it is.

    It reads the same three signals the app sets from a city's status (deployment-and-stages.md, "Search-engine
    indexing"), so a city whose public release isn't on prod yet fails here instead of being crawled while it says
    noindex. The GA tag is checked too, because verification goes through it.
    """
    problems = []
    status, headers, body = fetch(site)
    if status != 200:
        problems.append(f'the home page answered {status or body}')
    else:
        if 'noindex' in (headers.get('X-Robots-Tag') or '').lower():
            problems.append('the home page sends "X-Robots-Tag: noindex"')
        if NOINDEX_META.search(body):
            problems.append('the home page has a noindex robots meta tag')
        if f'gtag/js?id={measurement_id}' not in body:
            problems.append(f'the home page does not load GA tag {measurement_id}, which verification goes through')
    status, _, _ = fetch(site + 'sitemap.xml')
    if status != 200:
        problems.append(f'/sitemap.xml answered {status} (a private city serves none)')
    return problems


def register_site(token, site):
    """
    Verifies the site through its GA tag, adds the property and submits its sitemap, all as the service account.

    Returns the service account's permission level on the property.
    """
    ga.api_call('POST', f'{VERIFY_API}/webResource?verificationMethod=ANALYTICS', token,
                {'site': {'type': 'SITE', 'identifier': site}})
    encoded = urllib.parse.quote(site, safe='')
    ga.api_call('PUT', f'{CONSOLE_API}/sites/{encoded}', token)
    sitemap = urllib.parse.quote(site + 'sitemap.xml', safe='')
    ga.api_call('PUT', f'{CONSOLE_API}/sites/{encoded}/sitemaps/{sitemap}', token)
    return ga.api_call('GET', f'{CONSOLE_API}/sites/{encoded}', token).get('permissionLevel')


def register(city_ids, dry_run=False):
    """Checks every city is public, then registers each; stops before Google if any city fails its check."""
    lines = CITYPARAMS.read_text().split('\n')
    sites = {}
    refused = False
    for city_id in city_ids:
        site = site_url(lines, city_id)
        measurement_id = cityparams_value(lines, ['google-analytics-4-id', 'prod'], city_id)
        problems = public_problems(site, measurement_id) if measurement_id else \
            ['it has no prod GA id in cityparams.conf; run create_ga_properties.py first']
        print(f'{city_id}: {site}')
        for problem in problems:
            print(f'  not ready: {problem}')
        refused = refused or bool(problems)
        sites[city_id] = site
    if refused:
        sys.exit('error: nothing registered. Register a city only once its public release is on prod.')
    if dry_run:
        print('[dry-run] all public; stopping before auth and API calls.')
        return

    token = ga.access_token(SCOPES)
    for city_id, site in sites.items():
        print(f'{city_id}: verified through GA, added to Search Console ({register_site(token, site)}), sitemap '
              'submitted')
        print(f'  left by hand, as the project\'s Google account, at https://search.google.com/search-console/'
              f'ownership?resource_id={urllib.parse.quote(site, safe="")}:')
        print('    1. "Verify your ownership" (it verifies through Google Analytics by itself)')
        print(f'    2. inspect {site}api and click "Request indexing"')


def check_all():
    """
    Prints every public prod city whose property the service account doesn't own.

    Returns:
        How many there are.
    """
    lines = CITYPARAMS.read_text().split('\n')
    token = ga.access_token(SCOPES)
    owned = {entry['siteUrl'] for entry in ga.api_call('GET', f'{CONSOLE_API}/sites', token).get('siteEntry', [])
             if entry['permissionLevel'] == 'siteOwner'}
    missing = [(city_id, site_url(lines, city_id)) for city_id in public_prod_cities(lines)]
    missing = [(city_id, site) for city_id, site in missing if site not in owned]
    for city_id, site in missing:
        print(f'  {city_id}: {site}')
    if not missing:
        print('  Every public prod city has a Search Console property.')
    return len(missing)


def main():
    parser = argparse.ArgumentParser(description='Register public prod cities in Google Search Console.')
    parser.add_argument('city_ids', nargs='*', metavar='city_id', help='A cityparams city id, e.g. "newport-ky".')
    parser.add_argument('--check', action='store_true',
                        help='List every public prod city with no property, changing nothing; exits 1 if any.')
    parser.add_argument('--dry-run', action='store_true',
                        help='Run the public checks and print the plan; stop before auth or API calls.')
    args = parser.parse_args()
    if args.check == bool(args.city_ids):
        parser.error('pass either city ids or --check')
    if args.check and args.dry_run:
        parser.error('--check never changes anything; drop --dry-run')
    if args.check:
        sys.exit(1 if check_all() else 0)
    register(args.city_ids, args.dry_run)


if __name__ == '__main__':
    main()
