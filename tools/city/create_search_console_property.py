"""
Registers a public prod city in Google Search Console: verifies it through its GA tag, adds the property and submits
the sitemap, all as the GA service account (#6115).

    python3 tools/city/create_search_console_property.py newport-ky            # register one or more cities
    python3 tools/city/create_search_console_property.py newport-ky --dry-run  # only run the public checks
    python3 tools/city/create_search_console_property.py --check               # list cities missing a property

Run it only once the city is public on prod. A private city serves noindex, and a page Google crawls while it says
noindex can stay out of the index for months (#5059), so every host is checked first and the run refuses if any
isn't public. Reruns are safe.

It ends by printing two clicks for the project's Google account: "Verify your ownership", without which that account
can't see the property, and "Request indexing" on `/api`, which no API can do (Google allows about 11 a day).
`--check` lists the public cities with no property or one no person has verified; the release runbook runs it.

One-time setup: enable the Search Console and Site Verification APIs in the GA service account's GCP project.

Exit status: 0 on success (for --check, nothing missing), 1 when --check finds a city missing, 2 on an error.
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
SERVICE_ACCOUNT_DOMAIN = '.gserviceaccount.com'

NOINDEX_META = re.compile(r'<meta\s+name="robots"\s+content="[^"]*noindex', re.IGNORECASE)


def resolved_value(lines, path, city_id):
    """The city's cityparams value ('' if none), following a `${city-params...}` reference like the Taiwan statuses."""
    value = cityparams_value(lines, path, city_id, missing='')
    reference = re.fullmatch(r'\$\{city-params\.([a-z0-9.-]+)\}', value)
    if reference is None:
        return value
    *reference_path, reference_city = reference.group(1).split('.')
    return resolved_value(lines, reference_path, reference_city)


def public_prod_cities(lines):
    """Every prod city Google may index, by the app's rule (SeoUtils.isIndexable): public, deployed, not Infra3D."""
    start, close = setup_new_city.find_block(lines, 'status')
    city_ids = re.findall(r'^\s*([a-z0-9-]+)\s*=', '\n'.join(lines[start + 1:close]), re.M)
    not_deployed = cityparams_value(lines, ['not-deployed'], 'prod')
    return [city_id for city_id in city_ids
            if resolved_value(lines, ['status'], city_id) == 'public' and f'"{city_id}"' not in not_deployed
            and resolved_value(lines, ['pano-viewer-type'], city_id) != 'infra3d']


def site_url(lines, city_id):
    """The city's prod address as a URL-prefix property, which Search Console writes with a trailing slash."""
    return cityparams_value(lines, ['landing-page-url', 'prod'], city_id).rstrip('/') + '/'


def ownership_link(site):
    return f'https://search.google.com/search-console/ownership?resource_id={urllib.parse.quote(site, safe="")}'


def fetch(url):
    """``(status, headers, body)`` of a GET; an HTTP error returns its status, and an unreachable host None."""
    try:
        with urllib.request.urlopen(url, timeout=30) as resp:
            return resp.status, resp.headers, resp.read().decode('utf-8', 'replace')
    except urllib.error.HTTPError as err:
        return err.code, err.headers, ''
    except OSError as err:
        return None, {}, str(getattr(err, 'reason', err))


def public_problems(site, measurement_id):
    """
    Why the live site isn't ready for Google yet; empty when it is. Reads the three signals the app sets from a city's
    status (deployment-and-stages.md, "Search-engine indexing"), plus the GA tag that verification goes through.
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
    """Verifies the site, adds the property and submits its sitemap; returns the service account's permission."""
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
        measurement_id = resolved_value(lines, ['google-analytics-4-id', 'prod'], city_id)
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
        print(f'  left by hand, as the project\'s Google account, at {ownership_link(site)}:')
        print('    1. "Verify your ownership" (it verifies through Google Analytics by itself)')
        print(f'    2. inspect {site}api and click "Request indexing"')


def check_all():
    """Prints every public prod city with no property, or one only the service account verified; returns how many."""
    lines = CITYPARAMS.read_text().split('\n')
    token = ga.access_token(SCOPES)
    owned = {entry['siteUrl'] for entry in ga.api_call('GET', f'{CONSOLE_API}/sites', token).get('siteEntry', [])
             if entry['permissionLevel'] == 'siteOwner'}
    # A person sees a property in Search Console only once they have verified it themselves.
    claimed = {record['site']['identifier'] for record in
               ga.api_call('GET', f'{VERIFY_API}/webResource', token).get('items', [])
               if any(not owner.endswith(SERVICE_ACCOUNT_DOMAIN) for owner in record.get('owners', []))}
    missing = 0
    for city_id in public_prod_cities(lines):
        site = site_url(lines, city_id)
        if site not in owned:
            print(f'  {city_id}: {site} has no property')
        elif site not in claimed:
            print(f'  {city_id}: no person has verified {site}; "Verify your ownership" at {ownership_link(site)}')
        else:
            continue
        missing += 1
    if not missing:
        print('  Every public prod city has a Search Console property a person has verified.')
    return missing


def main():
    parser = argparse.ArgumentParser(description='Register public prod cities in Google Search Console.')
    parser.add_argument('city_ids', nargs='*', metavar='city_id', help='A cityparams city id, e.g. "newport-ky".')
    parser.add_argument('--check', action='store_true',
                        help='List every public prod city with no verified property, changing nothing; exits 1 if any.')
    parser.add_argument('--dry-run', action='store_true',
                        help='Run the public checks and print the plan; stop before auth or API calls.')
    args = parser.parse_args()
    if args.check == bool(args.city_ids):
        parser.error('pass either city ids or --check')
    if args.check and args.dry_run:
        parser.error('--check never changes anything; drop --dry-run')
    try:
        if args.check:
            sys.exit(1 if check_all() else 0)
        register(args.city_ids, args.dry_run)
    except SystemExit as stop:
        # The shared helpers stop with a message, which exits 1 and would read as "a city is missing".
        if not isinstance(stop.code, str):
            raise
        print(stop.code, file=sys.stderr)
        sys.exit(2)


if __name__ == '__main__':
    main()
