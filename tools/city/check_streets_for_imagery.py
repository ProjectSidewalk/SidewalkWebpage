"""
Finds streets that lack street-view imagery (Google Street View, Mapillary, Panoramax, or Infra3d) and writes them to a
CSV.

This is a standalone, manually-run utility (it is not invoked by the app). Workflow:

  1. Export a CSV of the ``street_edge`` table with columns ``street_edge_id, region_id, x1, y1, x2, y2, geom`` (geom as
     WKB hex) to ``db/onboarding/<city-id>/street_edge_endpoints.csv`` — every scan file lives in that per-city dir.
  2. Run one of (from anywhere — all data files are resolved relative to the repo root, not your working directory):

         python3 tools/city/check_streets_for_imagery.py --city-id newport-ky --gsv
         python3 tools/city/check_streets_for_imagery.py --city-id newport-ky --mapillary
         python3 tools/city/check_streets_for_imagery.py --city-id newport-ky --infra3d
         python3 tools/city/check_streets_for_imagery.py --city-id newport-ky --panoramax

     ``--panoramax`` needs no credential (the API is public);
     ``--gsv`` needs ``GOOGLE_MAPS_SERVER_KEY`` (else ``GOOGLE_MAPS_API_KEY``);
     ``--mapillary`` needs ``MAPILLARY_ACCESS_TOKEN``; ``--infra3d`` needs
     ``INFRA3D_CLIENT_ID`` and ``INFRA3D_CLIENT_SECRET`` (one city's pair — the same OAuth client-credentials the app
     holds per city as ``INFRA3D_CLIENT_ID_<CITY>``), plus ``--campaign <uid>`` if the city's tenant holds more than
     one campaign. Its libraries need Python >= 3.12, which the web container's ``python3`` is.
  3. It writes streets without imagery to ``streets_with_no_imagery.csv`` and a per-street imagery summary (presence +
     capture-date range) to ``street_imagery_summary.csv``, both in the same dir.
  4. Run ``make hide-streets-without-imagery`` to apply the summary: streets without imagery are marked
     ``no_imagery``, and ``no_imagery`` streets the scan found imagery on are reopened.

Preflight (``--sample N``): the same check on a random sample of streets, kept apart from a full scan's files under
``db/onboarding/<city-id>/preflight/<provider>/``, with every provider sampled so far summarized side by side in
``db/onboarding/<city-id>/preflight_report.md``. ``tools/city/onboard_city.py`` writes the endpoints CSV this reads, so
"does this city have GSV / Mapillary / Panoramax imagery, and how fresh is it?" is answered from the build artifacts in
a few minutes, before the city has a database:

         make check-imagery id=newport-ky args="--sample 150 --gsv"

For each street it checks both endpoints, then walks points along the street (added roughly every 15 m), and asks of
the panos it found the question Explore asks of a labeler's walk: was enough of the street seen? Each pano covers a
window either side of itself plus the stretch back to the previous one when that hop is short, and the street has
imagery once what is left unseen is at most half the street and at most 50 m. The numbers are read from
``conf/street-coverage.json``, the same file the server credits a walk from (``models.audit.StreetCoverage``) and
Explore ends a street by, so a street the scan keeps open is one a labeler can finish (#5669; see ``CoverageWalk``).
The walk stops early once the verdict can no longer change.

Imagery age: the responses we already fetch also carry a capture date, so for no extra API calls we record each
street's imagery capture-date range (oldest/newest) into the summary file — telling us not just whether a street has
imagery but how old it is. GSV and Infra3d each answer with one pano, so their date is simply that pano's. A Mapillary
or Panoramax box query instead returns every picture in the box, and the one whose date we record is the one Explore's
pano viewer would actually display: ``score_pano`` and ``panoramax_pano_info`` port ``MapillaryViewer.#scorePano``
and ``PanoramaxViewer.#scorePano``, sharing their weights through ``conf/pano-scoring.json``, whose Panoramax section
adds that provider's own 12288 px resolution cap and the age an undated picture is scored at. Taking the newest picture
instead would let us record a fresh date for a street whose imagery the viewer never shows, so we would stop flagging
it as outdated while users still saw the old panos (#4411, #5284). The formula matches; the candidate set the formula
runs over does not, in four ways for Mapillary, so treat the recorded date as the viewer's pick at a sampled point
rather than as the pano a user will see:

  * The sequence-continuity term has no offline meaning — there is no current pano when sampling a street cold — so it
    is a uniform 0 here. This one cannot change a ranking, being a constant shift.
  * ``#selectBestPano`` filters out panos the session has already rejected (``excludedPanoIds``,
    ``excludedTimestamps``) before scoring, so the viewer's pick is often the runner-up here.
  * ``#findNearestPrefetch`` reuses a search centred up to 5 m away, so the viewer's box is frequently not centred on
    the target at all.
  * ``#fetchImages`` narrows its radius and retries when Mapillary reports too many images in the box, so a dense
    location's viewer box can be smaller than 25 m.

For Panoramax the first three apply as written (its sequence term keys on the STAC ``collection``), and the fourth
does not: ``PanoramaxViewer.#searchNear`` never shrinks its radius, and it asks for the same newest-first page of 100
that ``PANORAMAX_SEARCH_URL`` does.

Search area: every sampled point is queried at ``SEARCH_RADIUS_KM``, the same 25 m the viewer searches, so the scan
and the tool agree on what counts as imagery at a location. A circle is not quite the right shape for the job — it has
to be generous *along* the street to clear the provider's capture interval, but everything it also reaches *across*
the street can accept a pano belonging to an adjacent carriageway or alley. So a GSV pano is held to two tests. Along
the street, ``within_search_radius`` keeps it only within the radius of the query point or of the street (GSV's
``radius`` is only a hint -- it has answered a 25 m query with a photosphere in another state, #5114). Across it,
``pano_counts`` counts it only within ``--max-cross-track-m`` of the street (``cross_track_m``), except that the answer
to either endpoint query may instead lie within ``INTERSECTION_ZONE_M`` of an endpoint, since the nearest pano to an
intersection is often on the crossing street. Both numbers
were measured on Teaneck and Seattle (see ``DEFAULT_CROSS_TRACK_LIMIT_M``). Every distance is measured from the street's
stored centerline; the resampled copy the walk samples its points from cuts the corners of a bend. Each street records
``max_cross_track_m``, the farthest pano it saw whether or not it counted, and ``--point-log`` writes every visited
point's pano and distances to ``street_points_<provider>.csv``, which is how the numbers were chosen and how another
provider or city would get its own.

Infra3d has no metadata endpoint of its own; the check uses the same nearest-frame query (``framegate``'s
``knn/query``) that the Infra3d viewer SDK issues on every ``setLocation``, authenticated with the same
per-city OAuth token the app fetches in ``PanoDataService.getInfra3dToken``. The query returns the single nearest
frame with no distance cap, so "imagery here" is decided client-side: the nearest 360° frame within the same 25 m
radius GSV bakes into its URL. Flat mono/stereo frames are filtered out server-side, matching the viewer's
``setFilter(['in', 'cameraType', 'calotte', 'cubemap'])`` — an Infra3d street with only flat photos is unusable for
labeling and should count as having no imagery. The viewer also scopes every frame query to its project's campaigns
(the ``project_uid`` hardcoded in ``Infra3dViewer.js``); our M2M credentials can't read a project, so the scan scopes
to the tenant's campaign list instead -- the one campaign a city tenant holds today, or the ``--campaign`` uid(s)
chosen by the operator once there are several -- so it never counts frames Explore can't navigate to.

Resilience (so a long scan survives a flaky network): each request is retried with exponential backoff; a street that
still fails is logged and the scan continues rather than aborting, and the failed set is retried once at the end (any
still-failing streets land in ``failed_streets.csv``, rewritten every run so a fixed key clears it). Progress is
checkpointed per street to ``streets_imagery_checkpoint_<provider>.csv``, so a re-run resumes where it left off and
re-attempts only failed/unprocessed streets — and because every city's files live in its own dir and the checkpoint is
per provider, a scan can never resume another city's, or another provider's, results: switching from ``--gsv`` to
``--mapillary`` starts over and regenerates the output CSVs from the Mapillary checkpoint. The final no-imagery CSV is
derived from the checkpoint, so its schema is unchanged.

The pure functions (``create_bounding_box``, ``redistribute_vertices``, ``gsv_has_imagery``, ``mapillary_has_imagery``,
``infra3d_pano_info``, ``infra3d_campaigns``, ``standardize_capture_date``, ``gsv_capture_date``, ``score_pano``,
``best_pano``, ``mapillary_pano_info``, ``parse_iso_instant_ms``, ``panoramax_pano_info``, ``cross_track_m``,
``endpoint_distance_m``, ``within_search_radius``, ``pano_counts``, ``along_street_m``, ``CoverageWalk``,
``street_has_no_imagery``, ``summarize_dates``) are import-safe and unit-tested in
``test/python/test_check_streets_for_imagery.py``; network and file I/O live in thin wrappers and ``main``.

The paths above are resolved relative to the repo root (this script's parent directory), so the tool works the same no
matter which directory you launch it from.

Design lineage
--------------
The resilience and concurrency here are adapted from Jon Froehlich's GSV Tracker (https://github.com/jonfroehlich/
gsv-tracker) — specifically its retry-with-backoff, fail-soft "log-and-continue", resumable progress, and rate-aware
concurrent fetching. We deliberately differ from it in three ways, because the two tools answer different questions:

  * Sampling: GSV Tracker samples a uniform geographic *grid* (it measures area-wide coverage and temporal patterns).
    We instead follow each street's geometry with early-exit, because our question is per-street ("does this
    ``street_edge`` have usable imagery?"). Street-following is more targeted and makes far fewer API calls than
    gridding a whole city, and it attributes results directly to a ``street_edge`` instead of needing a spatial join.
  * Concurrency: GSV Tracker uses asyncio/aiohttp tuned for maximum throughput (toward Google's ~500 req/s ceiling). We
    use a small thread pool plus a conservative token-bucket QPS cap, deliberately staying well under the limit; at that
    bounded concurrency, threads are simpler and sufficient, and async's scale advantage would be wasted.
  * Providers: we support GSV, Mapillary, *and* Infra3d (Project Sidewalk uses all three); GSV Tracker is GSV-only.
"""

import argparse
import base64
import contextlib
import csv
import json
import logging
import math
import os
import re
import sys
import threading
import time
from collections import namedtuple
from collections.abc import Callable, Collection, Iterable, Iterator
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from urllib.parse import quote

import pandas as pd
import requests
import tenacity
from geopy import Point as GeoPoint
from geopy.distance import geodesic
from shapely import wkb
from shapely.geometry import LineString, Point
from tqdm import tqdm

logger = logging.getLogger(__name__)

# Data files are resolved against the repo root (this script's parent dir), not the current working directory, so the
# tool behaves identically no matter where it's launched from. It previously only worked from the repo root: run from
# scripts/, the CWD-relative db/ dir didn't exist, so the first checkpoint write raised inside a worker thread and
# surfaced as a confusing traceback after the progress bar had already painted 0% (#4359).
REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

# Path templates, filled with --city-id: every scan file lives in the city's own db/onboarding/<city-id>/ dir
# (git-ignored, shared with onboard_city.py's artifacts, and visible to the db container at /opt/onboarding/), so
# scans for different cities can't collide or resume each other's checkpoints.
# Input CSV export of street_edge endpoints + geom (see module docstring).
INPUT_FILE = 'db/onboarding/{}/street_edge_endpoints.csv'
# Streets found to be missing imagery, for a reader; the database is updated from the summary, which has both verdicts.
OUTPUT_FILE = 'db/onboarding/{}/streets_with_no_imagery.csv'
# Per-street imagery summary (presence + capture-date range) for every settled street.
SUMMARY_FILE = 'db/onboarding/{}/street_imagery_summary.csv'
# Per-street progress log; enables crash-safe resume and is the source the other outputs are derived from. Keyed by
# provider as well as city: the outputs above are regenerated from whichever provider's checkpoint the run uses, so a
# --mapillary run after a --gsv one rescans rather than re-deriving GSV results under a Mapillary name.
CHECKPOINT_FILE = 'db/onboarding/{}/streets_imagery_checkpoint_{}.csv'
# Streets that still errored after the end-of-run retry, for follow-up.
FAILED_FILE = 'db/onboarding/{}/failed_streets.csv'
# Per-point measurements, written only with --point-log (see POINT_COLUMNS).
POINT_LOG_FILE = 'db/onboarding/{}/street_points_{}.csv'
# A --sample preflight keeps its files apart from a full scan's, per provider, so sampling several providers never
# touches the checkpoint a full scan resumes from; the report collects every provider sampled so far.
PREFLIGHT_DIR = 'db/onboarding/{}/preflight/{}'
PREFLIGHT_REPORT = 'db/onboarding/{}/preflight_report.md'
# Streets a bare --sample checks: enough for a coverage estimate within ~±8 points at 95%, a few minutes per provider.
DEFAULT_SAMPLE = 150

# Seconds before a single request to Google/Mapillary is abandoned (each attempt; retries are layered on top).
REQUEST_TIMEOUT = 30
# Max attempts per request before a street is marked failed.
MAX_ATTEMPTS = 3

# Concurrency defaults. Streets are checked in parallel, but a global QPS cap keeps total request rate well under the
# provider limit (Google allows ~500 req/s; the metadata endpoint is rate-limited but free). Deliberately conservative.
DEFAULT_WORKERS = 8
DEFAULT_MAX_QPS = 10.0

# Spacing between interpolated vertices along a street, in lat/lng degrees (~15 m). Accuracy here is not critical.
DISTANCE = 0.000135

# Weights and decay scales for ranking the Mapillary or Panoramax panos at a point, shared with both viewers'
# #scorePano so the date we record for a street is the date of the pano Explore would actually show (see the JSON
# file's own comment, and score_pano below). Loaded at import so a malformed file fails once, at startup, rather than
# as a KeyError from inside a worker thread forty minutes into a scan; the browser half gets the same guarantee from
# models.utils.PanoScoring.
PANO_SCORING_FILE = 'conf/pano-scoring.json'
PANO_SCORING_KEYS = ('distanceWeight', 'resolutionWeight', 'recencyWeight', 'distanceDecayMeters', 'recencyDecayYears')


def _load_pano_scoring(provider: str = 'mapillary') -> dict:
    """
    Reads one provider's ranking parameters out of ``conf/pano-scoring.json``.

    Args:
        provider: Key of the file's ``providers`` object.

    Returns:
        The shared weights and decay scales with that provider's own parameters merged over them.

    Raises:
        KeyError: If the file is missing a key this module ranks on.
    """
    with open(os.path.join(REPO_ROOT, PANO_SCORING_FILE), encoding='utf-8') as handle:
        raw = json.load(handle)
    scoring = {**raw, **raw['providers'][provider]}
    missing = [key for key in (*PANO_SCORING_KEYS, 'maxImageWidthPx') if key not in scoring]
    if missing:
        raise KeyError('%s is missing %s for %s' % (PANO_SCORING_FILE, ', '.join(missing), provider))
    return scoring


PANO_SCORING = _load_pano_scoring()
PANORAMAX_SCORING = _load_pano_scoring('panoramax')
# Only Panoramax's section has this (its viewer scores an undated picture as this old); read it at import for the
# same reason the loader checks the shared keys.
PANORAMAX_SCORING['unknownDateAgeYears']

# Must equal util.pano.MS_PER_JULIAN_YEAR, the divisor both viewers' recency term uses.
MS_PER_YEAR = 365.25 * 24 * 3600 * 1000

# The street-coverage rule, shared with Explore and the server (models.audit.StreetCoverage), so a street this scan
# keeps open is one a labeler can finish (#5669). Loaded at import for the same reason the scoring file is.
STREET_COVERAGE_FILE = 'conf/street-coverage.json'
STREET_COVERAGE_KEYS = ('maxUncoveredM', 'minCoveredFrac', 'panoWindowM', 'maxHopM')


def _load_street_coverage() -> dict:
    """
    Reads the coverage rule's numbers out of ``conf/street-coverage.json``.

    Returns:
        ``maxUncoveredM`` (most of a street that may stay unseen), ``minCoveredFrac`` (least share that must have
        been seen), ``panoWindowM`` (how far either side of a pano counts as seen) and ``maxHopM`` (longest step
        between consecutive panos whose in-between stretch counts as seen), as floats.

    Raises:
        KeyError: If the file is missing a key.
    """
    with open(os.path.join(REPO_ROOT, STREET_COVERAGE_FILE), encoding='utf-8') as handle:
        raw = json.load(handle)
    missing = [key for key in STREET_COVERAGE_KEYS if key not in raw]
    if missing:
        raise KeyError('%s is missing %s' % (STREET_COVERAGE_FILE, ', '.join(missing)))
    return {key: float(raw[key]) for key in STREET_COVERAGE_KEYS}


STREET_COVERAGE = _load_street_coverage()
# Names the rule in every checkpoint row, so a resume refuses rows settled under other numbers (see load_processed).
COVERAGE_RULE_ID = 'unseen<=%gm,seen>=%g%%,window%gm,hop%gm' % (
    STREET_COVERAGE['maxUncoveredM'], STREET_COVERAGE['minCoveredFrac'] * 100, STREET_COVERAGE['panoWindowM'],
    STREET_COVERAGE['maxHopM'])

# Search radius, in km, around every point we sample — street endpoints and along-street points alike. 25 m is what
# Explore searches (`PanoViewer.SEARCH_RADIUS_M`), so the scan and the tool agree on what counts as imagery at a
# location and a street we hide is one Explore genuinely cannot serve. It also has to clear the providers' capture
# interval, or the box can straddle a gap and report no imagery where there is some: Mapillary's smart spacing targets
# 20 m on highways, and 12.6% of Budapest's consecutive captures exceed 20 m (#5091 collects the measurements).
SEARCH_RADIUS_KM = 0.025
# How far off a street's centerline (m) a Mapillary position counts as on the street when choosing between its SfM and
# raw positions (walk_position); Explore's Task.ON_STREET_MAX_DISTANCE_M, which is the search radius.
ON_STREET_MAX_DISTANCE_M = SEARCH_RADIUS_KM * 1000
# How far off a street's centerline (cross_track_m), in metres, a GSV pano may sit and still count as imagery of it;
# --max-cross-track-m overrides it. Measured with --point-log on every pano a street's walk visited (#5091). The
# answers to points between a street's endpoints, which the limit governs, sit at p99 6.6 m / p99.9 14.7 m in Teaneck
# (8,435 panos) and p99 5.4 m / p99.9 14.8 m in Seattle (111,804). Arterials reach furthest, since a car in an outer
# lane is metres off the centerline: Seattle's primary streets at p99.9 13.9 m, its secondaries at 13.0 m, Teaneck's
# trunk roads at most 11.8 m. Past 15 m the answers are mostly panos of another roadway -- 0.4-1.7 m from another street
# or on an alley the network leaves out. At 15 m the limit hides 1 more of Teaneck's 2,172 streets and 15 more of
# Seattle's 27,645; 12 m would hide 2 and 20, cutting into arterial lanes, and 18 m 1 and 9.
DEFAULT_CROSS_TRACK_LIMIT_M = 15.0
# The answer to one of a street's two endpoint queries counts whatever its cross-track offset if the pano is within this
# many metres of an endpoint (endpoint_distance_m). An endpoint is an intersection, and the nearest pano to one is often
# up the crossing street: of the endpoint answers more than 15 m off their street, 21 of 21 in Teaneck and 123 of 125 in
# Seattle lay within 25 m of an endpoint, a median 18-19 m out, most of them within 3 m of the crossing street's own
# centerline. Without this allowance, a 15 m limit hides 9 Teaneck streets rather than 1, and 49 Seattle streets rather
# than 15. 25 m is the search radius, the farthest out such a pano can be reported from.
INTERSECTION_ZONE_M = 25.0
# How close, in degrees, a walked coordinate must be to a street endpoint to reuse that endpoint's answer (~1 cm). The
# geom's vertices and the exported x1/y1 come from the same row but not always the same float formatting.
ENDPOINT_MATCH_DEG = 1e-7

# Panoramax's STAC search, 360° only, with PanoramaxViewer.#searchNear's exact sort and limit so the ranking runs over
# the viewer's page of candidates. No key, no documented limit.
PANORAMAX_SEARCH_URL = 'https://api.panoramax.xyz/api/search?filter=field_of_view%3D360&sortby=-ts&limit=100'
# The API is keyless and community-run, so nothing but this says whose scan traffic it is or where to complain.
PANORAMAX_HEADERS = {'User-Agent': 'ProjectSidewalk-check-streets/1.0 (sidewalk@cs.uw.edu)'}

# Infra3d: the token grant mirrors PanoDataService.getInfra3dToken; the framegate route is what the viewer SDK
# calls for setLocation. The route's tenant segment comes from the token's scope, so there is no per-city config.
INFRA3D_TOKEN_URL = 'https://uzh.auth.eu-west-1.amazoncognito.com/oauth2/token'
INFRA3D_API_URL = 'https://api.infra3d.com/framegate'
# The SDK's own API-gateway key, baked into its bundle and sent by every browser session alongside the bearer;
# it identifies the SDK, not us -- the per-city bearer token is what grants access to a tenant's imagery.
INFRA3D_API_KEY = '6zGSQ8u14j3AqL8myGcP54rbXS9aLCpr6lY99B9F'
# 360° frames only, matching Infra3dViewer's setFilter: Explore can't label on Infra3d's flat mono/stereo photos.
INFRA3D_PANO_FILTER = "type in '(calotte, cubemap)'"
# Lists a tenant's campaigns (drives). The viewer restricts frames to its project's campaigns and we can't read the
# project with M2M credentials, so the campaign list is how the scan learns what to restrict to.
INFRA3D_CAMPAIGNS_URL = '%s/campaigns/%s/query'
# Infra3d access tokens live 60 minutes; refresh this many seconds before expiry so a long scan never sends a stale one.
INFRA3D_TOKEN_REFRESH_MARGIN = 300

# Per-street verdicts returned by CoverageWalk.verdict.
NO_IMAGERY = 'no_imagery'
HAS_IMAGERY = 'has_imagery'
# Additional per-street outcome when a street could not be checked (all retries exhausted).
FAILED = 'failed'

# Date formats Google returns in the GSV metadata ``date`` field, most-specific first.
CAPTURE_DATE_FORMATS = ('%Y-%m-%d', '%Y-%m', '%Y')

CHECKPOINT_COLUMNS = ['street_edge_id', 'region_id', 'outcome', 'oldest_capture', 'newest_capture', 'n_panos',
                      'max_cross_track_m', 'search_radius_m', 'cross_track_limit_m', 'coverage_rule']
# Columns of the per-street imagery summary output.
SUMMARY_COLUMNS = ['street_edge_id', 'region_id', 'has_imagery', 'oldest_capture', 'newest_capture', 'n_panos',
                   'max_cross_track_m', 'cross_track_limit_m']

# Outcome of checking one street: its ids, the outcome (NO_IMAGERY / HAS_IMAGERY / FAILED), the imagery capture-date
# range observed (oldest/newest ISO dates and the number of dated panos seen; empty/0 when no dated imagery was found),
# the largest street offset among the panos seen, and the search radius, cross-track limit (0 when none applied) and
# coverage rule the verdict was reached under. Those three ride along in every checkpoint row so a resume can refuse
# to mix two definitions of "has imagery" (see load_processed).
StreetResult = namedtuple('StreetResult', CHECKPOINT_COLUMNS)

# One row per point a street's walk actually visited, endpoints included, for --point-log: where the point was and
# whether it was one of the two endpoint queries, what the provider answered, how far that pano sat from the query point
# and from the street (and, for an endpoint query, from the nearer endpoint), whether it counted toward the verdict,
# and the settings it was counted under. max_cross_track_m can only say how far the farthest pano *seen* sat; this says
# which panos decided.
POINT_COLUMNS = ['street_edge_id', 'lat', 'lng', 'is_endpoint', 'has_imagery', 'pano_lat', 'pano_lng',
                 'point_distance_m', 'cross_track_m', 'endpoint_distance_m', 'counted', 'capture_date',
                 'search_radius_m', 'cross_track_limit_m']
PointRecord = namedtuple('PointRecord', POINT_COLUMNS)

# Imagery seen at one queried location: whether imagery is present, the (standardized) capture date of the pano we
# would show there, and that pano's own position. The position is what `cross_track_m` measures the street offset
# from; it is None whenever no single pano was identified (no imagery, or a response without coordinates).
PanoInfo = namedtuple('PanoInfo', ['has_imagery', 'capture_date', 'pano_lat', 'pano_lng'], defaults=(None, None))

# What an Infra3d scan needs per request: the token holder and the campaign uids every frame query is restricted to.
Infra3dScan = namedtuple('Infra3dScan', ['auth', 'campaign_uids'])


class ImageryApiError(Exception):
    """Raised when an imagery provider returns an unexpected error response that should abort checking a street."""


class CheckpointMismatchError(Exception):
    """Raised when an existing checkpoint can't be resumed into by this run (other columns, or another radius)."""


def _jwt_claims(token: str) -> dict:
    """Decodes a JWT's payload (no signature check -- we only read our own token's scope/expiry)."""
    payload = token.split('.')[1]
    return json.loads(base64.urlsafe_b64decode(payload + '=' * (-len(payload) % 4)))


class Infra3dAuth:
    """
    Holds an Infra3d access token for the scan, refreshing it before it expires.

    The token is minted with the per-city OAuth client credentials (the same grant ``PanoDataService.getInfra3dToken``
    uses), and its ``framegate/<tenant>`` scope names the tenant whose frames we may query. ``headers()`` is safe to
    call from the worker threads; the clock and HTTP ``post`` are injectable for deterministic tests.
    """

    def __init__(self, client_id: str, client_secret: str, post: Callable[..., object] | None = None,
                 now: Callable[[], float] = time.time):
        self._client_id = client_id
        self._client_secret = client_secret
        self._post = post if post is not None else requests.post
        self._now = now
        self._lock = threading.Lock()
        self._token = None
        self._expires_at = 0
        self.tenant = None

    def _refresh(self) -> None:
        body = {'client_id': self._client_id, 'client_secret': self._client_secret, 'grant_type': 'client_credentials'}
        response = self._post(INFRA3D_TOKEN_URL, data=body, headers={'Accept': 'application/json'},
                              timeout=REQUEST_TIMEOUT)
        if response.status_code != 200:
            raise ImageryApiError('Infra3d token request failed with status %d: %s' % (response.status_code,
                                                                                      response.text))
        # Validate everything into locals before touching self: a refresh that fails halfway must not leave a fresh
        # expiry next to a stale tenant, or the next headers() call would skip the refresh and stop raising.
        try:
            token = response.json()['access_token']
            claims = _jwt_claims(token)
            expires_at = claims['exp']
            scope = claims.get('scope', '')
        except (KeyError, IndexError, TypeError, ValueError, AttributeError) as err:
            raise ImageryApiError('unexpected Infra3d token response: %r' % err) from err
        tenants = [s.split('/', 1)[1] for s in scope.split() if s.startswith('framegate/')]
        if len(tenants) != 1:
            raise ImageryApiError('Infra3d token must carry exactly one framegate/<tenant> scope, got: %s' % scope)
        self._token, self._expires_at, self.tenant = token, expires_at, tenants[0]

    def headers(self) -> dict[str, str]:
        """Returns the auth headers for a framegate request, minting/refreshing the token first if needed."""
        with self._lock:
            if self._now() >= self._expires_at - INFRA3D_TOKEN_REFRESH_MARGIN:
                self._refresh()
            return {'Authorization': 'Bearer ' + self._token, 'x-api-key': INFRA3D_API_KEY,
                    'Accept': 'application/json'}


class RateLimiter:
    """
    A thread-safe token-bucket rate limiter shared across worker threads.

    ``acquire()`` blocks until a token is available, capping the global request rate at ``max_per_second`` (allowing
    short bursts up to ``capacity``). Bounding the *rate* — rather than just the worker count — keeps us safely
    under the provider's limit even if responses come back fast. The clock and sleep are injectable for tests.
    """

    def __init__(self, max_per_second: float, capacity: float | None = None,
                 monotonic: Callable[[], float] = time.monotonic, sleep: Callable[[float], None] = time.sleep) -> None:
        self._rate = max_per_second
        self._capacity = capacity if capacity is not None else max_per_second
        self._tokens = self._capacity
        self._updated = monotonic()
        self._monotonic = monotonic
        self._sleep = sleep
        self._lock = threading.Lock()

    def acquire(self) -> None:
        """Block until a token is available, then consume it."""
        while True:
            with self._lock:
                now = self._monotonic()
                self._tokens = min(self._capacity, self._tokens + (now - self._updated) * self._rate)
                self._updated = now
                if self._tokens >= 1:
                    self._tokens -= 1
                    return
                wait = (1 - self._tokens) / self._rate
            self._sleep(wait)  # Sleep outside the lock so other threads can refill/observe progress.


def redistribute_vertices(geom: LineString, distance: float = DISTANCE) -> LineString:
    """
    Returns a copy of a LineString with extra vertices interpolated along it.

    Vertices are spaced roughly ``distance`` apart (in lat/lng degrees), so a long street is sampled at many points.
    Adapted from https://stackoverflow.com/questions/34906124/interpolating-every-x-distance-along-multiline-in-shapely.

    Args:
        geom:     A shapely ``LineString``.
        distance: Target spacing between vertices, in lat/lng degrees.

    Returns:
        A new ``LineString`` with at least two vertices.
    """
    num_vert = int(round(geom.length / distance))
    if num_vert == 0:
        num_vert = 1
    return LineString([geom.interpolate(float(n) / num_vert, normalized=True) for n in range(num_vert + 1)])


def create_bounding_box(lat: float, lng: float, radius_km: float) -> tuple[float, float, float, float]:
    """
    Builds an axis-aligned bounding box around a point.

    Args:
        lat:       Latitude of the center point.
        lng:       Longitude of the center point.
        radius_km: Half-extent of the box, in **kilometers** (e.g. ``0.025`` is 25 m, ``25`` is 25 km).

    Returns:
        A ``(west, south, east, north)`` tuple of longitudes/latitudes.
    """
    center = GeoPoint(lat, lng)
    west = geodesic(kilometers=radius_km).destination(center, bearing=270).longitude
    south = geodesic(kilometers=radius_km).destination(center, bearing=180).latitude
    east = geodesic(kilometers=radius_km).destination(center, bearing=90).longitude
    north = geodesic(kilometers=radius_km).destination(center, bearing=0).latitude
    return (west, south, east, north)


def gsv_has_imagery(response_json: dict) -> bool:
    """
    Interprets a Google Street View metadata response.

    Args:
        response_json: The decoded JSON from the GSV metadata endpoint.

    Returns:
        ``True`` if imagery is present (status ``OK``), ``False`` if there is none (``ZERO_RESULTS`` / ``NOT_FOUND``).

    Raises:
        ImageryApiError: On any other status (``OVER_QUERY_LIMIT``, ``REQUEST_DENIED``, ``INVALID_REQUEST``,
                         ``UNKNOWN_ERROR``). Google returns these with HTTP 200, so treating them as "not
                         ZERO_RESULTS" made a throttled or mis-keyed run report every street as covered, with no
                         capture dates (#5091). The street fails instead and is retried; a run with a bad key ends
                         with every street in ``failed_streets.csv`` rather than a clean-looking 100%.
    """
    status = pd.json_normalize(response_json).status[0]
    if status == 'OK':
        return True
    if status in ('ZERO_RESULTS', 'NOT_FOUND'):
        return False
    raise ImageryApiError('GSV metadata status %s' % status)


def standardize_capture_date(raw: str | float | None) -> str | None:
    """
    Normalizes a GSV capture date to an ISO ``YYYY-MM-DD`` string.

    Google returns the ``date`` field in varying precision (``2019``, ``2019-06``, or ``2019-06-15``); we standardize
    so callers get one comparable format (a year-only value becomes January 1st, a year-month becomes the 1st).

    Args:
        raw: The raw ``date`` value (string, or ``None``/NaN).

    Returns:
        An ISO ``YYYY-MM-DD`` string, or ``None`` if absent/unparseable.
    """
    if raw is None or (isinstance(raw, float) and pd.isna(raw)):
        return None
    for fmt in CAPTURE_DATE_FORMATS:
        try:
            return datetime.strptime(str(raw), fmt).date().isoformat()
        except ValueError:
            continue
    return None


def gsv_capture_date(response_json: dict) -> str | None:
    """
    Extracts the standardized imagery capture date from a GSV metadata response.

    Args:
        response_json: The decoded JSON from the GSV metadata endpoint.

    Returns:
        An ISO ``YYYY-MM-DD`` string, or ``None`` if the response carries no usable ``date``.
    """
    results = pd.json_normalize(response_json)
    if 'date' not in results.columns:
        return None
    return standardize_capture_date(results['date'][0])


def mapillary_has_imagery(response_json: dict) -> bool:
    """
    Interprets a Mapillary images response.

    An empty ``data`` array means no imagery. Error code 100 means "too many images, request a smaller area" — which
    actually implies plenty of imagery, so it counts as present. Any other error is unexpected and aborts the street.

    Args:
        response_json: The decoded JSON from the Mapillary images endpoint.

    Returns:
        ``True`` if imagery is present, ``False`` if ``data`` is empty.

    Raises:
        ImageryApiError: If the response carries an error code other than 100.
    """
    results = pd.json_normalize(response_json)
    if 'error.code' in results.columns and results['error.code'][0] != 100:
        raise ImageryApiError(
            'new error type (code ' + str(results['error.code'][0]) + '): ' + results['error.message'][0])
    no_imagery = 'data' in results.columns and results.data[0] == []
    return not no_imagery


def _score(pano_lat: float, pano_lng: float, width: float, captured_at_ms: float | None,
           lat: float, lng: float, now_ms: float, scoring: dict) -> float:
    """
    The ranking ``MapillaryViewer.#scorePano`` and ``PanoramaxViewer.#scorePano`` share, under one provider's
    parameters from ``conf/pano-scoring.json``.

    Recency is only a quarter of the decision and distance dominates it, so the newest picture at a point is frequently
    *not* the one the viewer shows, which is the whole reason this port exists (#4411, #5284). One term is deliberately
    absent: the viewers add ``sequenceWeight`` for staying in the sequence already on screen, and sampling a street cold
    there is none, so it would be a uniform shift that cannot change which candidate wins. Distance is measured
    geodesically (geopy) rather than by turf.js's haversine; over these tens of meters the two agree to well under a
    percent, far inside the gaps that decide a ranking.

    Args:
        pano_lat:       Latitude of the candidate picture.
        pano_lng:       Longitude of the candidate picture.
        width:          Its width in pixels, 0 when the provider reports none.
        captured_at_ms: Its capture instant as a Unix epoch timestamp in milliseconds, or ``None`` if unknown.
        lat:            Latitude of the sampled point.
        lng:            Longitude of the sampled point.
        now_ms:         Current time as a Unix epoch timestamp in milliseconds, for the recency term.
        scoring:        ``PANO_SCORING`` or ``PANORAMAX_SCORING``.

    Returns:
        A score in ``[0, 1]``, higher being better.
    """
    # Distance to the sampled point (dominant factor). Exponential decay, so at the default 10 m scale:
    # 0 m -> 1.0, 10 m -> 0.37, 25 m -> 0.08.
    distance_m = geodesic((lat, lng), (pano_lat, pano_lng)).meters
    distance_score = math.exp(-distance_m / scoring['distanceDecayMeters'])

    # Resolution: linear in width, capped. Against the default 16384 px cap: 2048 -> 0.13, 8192 -> 0.50, 16384 -> 1.0.
    # A missing width scores 0 rather than dropping the candidate — a real pano with an unknown size still beats none.
    resolution_score = min(width / scoring['maxImageWidthPx'], 1)

    # Recency: exponential decay by age in years, so at the default 5-year scale: fresh -> 1.0, 3 yr -> 0.55. Only
    # Panoramax passes an unknown instant: its viewer scores one as unknownDateAgeYears old rather than as NaN.
    if captured_at_ms is None:
        age_years = scoring['unknownDateAgeYears']
    else:
        age_years = (now_ms - captured_at_ms) / MS_PER_YEAR
    recency_score = math.exp(-age_years / scoring['recencyDecayYears'])

    return (scoring['distanceWeight'] * distance_score
            + scoring['resolutionWeight'] * resolution_score
            + scoring['recencyWeight'] * recency_score)


def score_pano(image: dict, lat: float, lng: float, now_ms: float) -> float | None:
    """
    Scores one candidate Mapillary image for a location, the way Explore's pano viewer does.

    This is a port of ``MapillaryViewer.#scorePano`` (``frontend/js/common/pano-viewer/MapillaryViewer.js``): the
    arithmetic is ``_score`` with Mapillary's parameters; this guard is what differs per provider.

    Args:
        image:  One entry from the response's ``data`` array.
        lat:    Latitude of the sampled point.
        lng:    Longitude of the sampled point.
        now_ms: Current time as a Unix epoch timestamp in milliseconds, for the recency term.

    Returns:
        A score in ``[0, 1]``, higher being better, or ``None`` if the image can't be scored: no position, or a
        ``captured_at`` that is absent or not a number. Both fields are requested via ``fields=``, but Mapillary
        answers with the key present and ``null`` where it has no value, so this is a real path rather than a
        defensive one. The viewer reaches the same outcome by arithmetic rather than by a guard — an unparseable
        ``captured_at`` makes its score ``NaN``, which loses every ``>`` comparison in ``#selectBestPano`` — so a
        dropped candidate here is one the viewer would not have chosen either.
    """
    positions = [coordinates for coordinates in (_coordinates(image, 'computed_geometry'), _coordinates(image, 'geometry'))
                 if coordinates is not None]
    captured_at = image.get('captured_at')
    # bool is a subclass of int, so it would otherwise pass as a timestamp of 0 or 1.
    if not positions or isinstance(captured_at, bool) or not isinstance(captured_at, (int, float)):
        return None
    # Judged by whichever of its two positions is nearer the point, as the viewer does (#6055): every other term is
    # the same for both, so the higher score is the nearer one's. captured_at is a Unix epoch timestamp in ms, UTC.
    return max(_score(position_lat, position_lng, image.get('width') or 0, captured_at, lat, lng, now_ms, PANO_SCORING)
               for position_lng, position_lat in positions)


def _coordinates(image: dict, field: str) -> tuple[float, float] | None:
    """
    Reads one of a Mapillary image's positions as ``(lng, lat)``.

    GeoJSON positions may carry an altitude the viewer's turf.point also ignores, so only the first two ordinates are
    read. Mapillary answers with the key present and ``null`` where it has no value.

    Args:
        image: One entry from a Graph API response.
        field: ``'computed_geometry'`` (the SfM-refined position) or ``'geometry'`` (the raw GPS fix).

    Returns:
        The ``(lng, lat)`` pair, or ``None`` when the image has no such position.
    """
    coordinates = (image.get(field) or {}).get('coordinates') or ()
    return (coordinates[0], coordinates[1]) if len(coordinates) >= 2 else None


def walk_position(image: dict, street_geom: LineString | None) -> tuple[float, float]:
    """
    Where Explore's walk stands on a Mapillary image: a port of ``Task.walkPosition`` (``frontend/js/explore/task/
    Task.js``), so this scan credits a street by the same positions Explore does (#6055).

    The SfM-refined position stands while it is on the street; else the raw GPS fix, if that is; else the refined
    one. "On the street" is ``ON_STREET_MAX_DISTANCE_M`` of its centerline, as in ``Task.ON_STREET_MAX_DISTANCE_M``.

    Args:
        image:       One entry from a Graph API response, with at least one position.
        street_geom: The street's centerline; ``None`` keeps the refined position, as before.

    Returns:
        ``(lat, lng)`` of the position the walk stands at.

    Example:
        >>> street = LineString([(-121.4754, 38.685), (-121.4754, 38.691)])
        >>> walk_position({'computed_geometry': {'coordinates': [-121.4759, 38.688]},
        ...                'geometry': {'coordinates': [-121.4754, 38.688]}}, street)
        (38.688, -121.4754)
    """
    computed = _coordinates(image, 'computed_geometry')
    raw = _coordinates(image, 'geometry')
    refined = computed or raw
    if street_geom is None or raw is None or refined == raw:
        return refined[1], refined[0]
    if cross_track_m(street_geom, refined[1], refined[0]) < ON_STREET_MAX_DISTANCE_M:
        return refined[1], refined[0]
    if cross_track_m(street_geom, raw[1], raw[0]) < ON_STREET_MAX_DISTANCE_M:
        return raw[1], raw[0]
    return refined[1], refined[0]


def best_pano(response_json: dict, lat: float, lng: float, now_ms: float) -> dict | None:
    """
    Picks the image in a Mapillary images response that the viewer would display at the sampled point.

    Args:
        response_json: The decoded JSON from the Mapillary images endpoint.
        lat:           Latitude of the sampled point.
        lng:           Longitude of the sampled point.
        now_ms:        Current time as a Unix epoch timestamp in milliseconds, for the recency term.

    Returns:
        The highest-scoring entry of ``data``, or ``None`` if nothing in the response is scorable (an empty ``data``
        array, or no ``data`` at all — e.g. an error-code-100 response).
    """
    scored = [(score, image) for score, image
              in ((score_pano(image, lat, lng, now_ms), image) for image in response_json.get('data', []))
              if score is not None]
    if not scored:
        return None
    return max(scored, key=lambda pair: pair[0])[1]


def mapillary_pano_info(response_json: dict, lat: float, lng: float, now_ms: float | None = None,
                        street_geom: LineString | None = None) -> PanoInfo:
    """
    Interprets a Mapillary images response for the point it was queried at.

    A bbox query returns many images per sampled point (unlike GSV's one pano per metadata response), so the point is
    reduced to the single image the Explore/Validate viewer would display there — the winner of ``score_pano``, not
    the newest. Recording a newer pano than the one Explore serves would stop us flagging a street as outdated while
    the old imagery is still what users see (#4411).

    Presence is decided by ``mapillary_has_imagery`` rather than by whether a winner emerged, so a response that says
    "too many images" still counts as imagery and an unexpected error still aborts the street.

    Args:
        response_json: The decoded JSON from the Mapillary images endpoint.
        lat:           Latitude of the sampled point.
        lng:           Longitude of the sampled point.
        now_ms:        Current time as a Unix epoch timestamp in milliseconds; defaults to now.
        street_geom:   The street being checked, which decides the winner's position (``walk_position``); ``None``
                       reports its SfM-refined position.

    Returns:
        A ``PanoInfo``: imagery presence, plus the winning image's capture date and position when one was scorable.

    Raises:
        ImageryApiError: If the response carries an error code other than 100.
    """
    if now_ms is None:
        now_ms = datetime.now(tz=timezone.utc).timestamp() * 1000
    has_imagery = mapillary_has_imagery(response_json)
    winner = best_pano(response_json, lat, lng, now_ms)
    if winner is None:
        return PanoInfo(has_imagery, None)
    capture_date = datetime.fromtimestamp(winner['captured_at'] / 1000, tz=timezone.utc).date().isoformat()
    winner_lat, winner_lng = walk_position(winner, street_geom)
    return PanoInfo(has_imagery, capture_date, winner_lat, winner_lng)


def panoramax_has_imagery(response_json: dict) -> bool:
    """
    Interprets a Panoramax STAC search response.

    A search answers with a GeoJSON FeatureCollection; no ``features`` key at all means the API returned an error body.

    Args:
        response_json: The decoded JSON from the Panoramax search endpoint.

    Returns:
        ``True`` if any 360° picture lies in the searched box, ``False`` if ``features`` is empty.

    Raises:
        ImageryApiError: If the response is not a FeatureCollection.
    """
    if 'features' not in response_json:
        raise ImageryApiError('unexpected Panoramax response: ' + str(response_json)[:200])
    return len(response_json['features']) > 0


def parse_iso_instant_ms(raw: object) -> float | None:
    """
    Parses an ISO 8601 date-time, as a STAC ``datetime`` carries it, into epoch milliseconds.

    Accepts a ``+00:00`` or ``Z`` suffix, any other offset, fractional seconds, and a bare date (midnight UTC). A naive
    date-time is read as UTC, the zone STAC specifies; the viewer's ``Date.parse`` would read it as browser-local, a
    sub-day difference a 5-year recency decay cannot feel.

    Args:
        raw: The value of the item's ``datetime`` property, whatever type it arrived as.

    Returns:
        Milliseconds since the Unix epoch, or ``None`` if ``raw`` is not a parseable string. ``None`` rather than an
        exception because the viewer's ``Date.parse`` yields ``NaN`` there and still scores the picture (as
        ``unknownDateAgeYears`` old), so the scan must keep it as a candidate too.
    """
    if not isinstance(raw, str):
        return None
    try:
        parsed = datetime.fromisoformat(raw)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.timestamp() * 1000


def panoramax_pano_info(response_json: dict, lat: float, lng: float, now_ms: float | None = None) -> PanoInfo:
    """
    Interprets a Panoramax STAC search response for the point it was queried at.

    A search returns every 360° picture in the box, so the point is reduced to the one ``PanoramaxViewer.#scorePano``
    would display there, not the newest (#5284, the Panoramax half of #4411). The date and the position describe that
    same picture, so ``max_cross_track_m`` measures the pano whose date is recorded. As in the viewer, a picture with no
    readable ``datetime`` still competes, aged at ``unknownDateAgeYears``, and one with no position is skipped (the
    viewer would throw on ``turf.point(undefined)``). The date is the UTC calendar day of the capture instant, the rule
    ``mapillary_pano_info`` and the app's imagery poller use.

    Args:
        response_json: The decoded JSON from the Panoramax search endpoint (a FeatureCollection).
        lat:           Latitude of the sampled point.
        lng:           Longitude of the sampled point.
        now_ms:        Current time as a Unix epoch timestamp in milliseconds; defaults to now.

    Returns:
        A ``PanoInfo``: imagery presence, plus the winning picture's capture date and position when one was placeable.

    Raises:
        ImageryApiError: If the response is not a FeatureCollection.
    """
    if now_ms is None:
        now_ms = datetime.now(tz=timezone.utc).timestamp() * 1000
    has_imagery = panoramax_has_imagery(response_json)
    best_score, winner = -1.0, None
    for feature in response_json['features']:
        coordinates = (feature.get('geometry') or {}).get('coordinates') or ()
        if len(coordinates) < 2:
            continue
        props = feature.get('properties') or {}
        dims = (props.get('pers:interior_orientation') or {}).get('sensor_array_dimensions') or ()
        # The viewer's `?.[0] || 0`: phone and GoPro captures often carry no sensor block. A non-number (bool is an
        # int subclass) scores 0 too, where JS would coerce a numeric string; the API emits integers.
        width = dims[0] if dims and isinstance(dims[0], (int, float)) and not isinstance(dims[0], bool) else 0
        captured_at_ms = parse_iso_instant_ms(props.get('datetime'))
        score = _score(coordinates[1], coordinates[0], width, captured_at_ms, lat, lng, now_ms, PANORAMAX_SCORING)
        # Strict, as #selectBestPano's `>` is, so equal scores keep the first of the viewer's newest-first page.
        if score > best_score:
            best_score, winner = score, (coordinates[1], coordinates[0], captured_at_ms)
    if winner is None:
        return PanoInfo(has_imagery, None)
    pano_lat, pano_lng, captured_at_ms = winner
    capture_date = None
    if captured_at_ms is not None:
        capture_date = datetime.fromtimestamp(captured_at_ms / 1000, tz=timezone.utc).date().isoformat()
    return PanoInfo(has_imagery, capture_date, pano_lat, pano_lng)


def infra3d_pano_info(response_json: dict, lat: float, lng: float, radius_km: float) -> PanoInfo:
    """
    Interprets an Infra3d nearest-frame (``knn/query``) response for a query point.

    The endpoint returns the nearest frame(s) with no distance cap -- a point 90 km outside the city still gets the
    city's closest frame -- so presence means "the nearest frame is within ``radius_km`` of the point". The frames are
    already filtered to 360° types by the request's ``filter`` param.

    Args:
        response_json: The decoded JSON from the framegate ``knn/query`` endpoint (``{"value": [frame, ...]}``).
        lat:           Latitude of the queried point.
        lng:           Longitude of the queried point.
        radius_km:     Max distance from the point at which a frame counts as imagery for it.

    Returns:
        A ``PanoInfo``: imagery present iff the nearest frame is within the radius, with that frame's capture date.

    Raises:
        ImageryApiError: If the response has no ``value`` list (auth failure, bad request, ...) or a frame is malformed.
    """
    frames = _infra3d_value_list(response_json)
    if not frames:
        return PanoInfo(False, None)
    try:
        nearest = min(frames, key=lambda f: geodesic((lat, lng), (f['latitude'], f['longitude'])).km)
        if geodesic((lat, lng), (nearest['latitude'], nearest['longitude'])).km > radius_km:
            return PanoInfo(False, None)
        return PanoInfo(True, standardize_capture_date((nearest.get('timestamp') or '')[:10]),
                        nearest['latitude'], nearest['longitude'])
    except (KeyError, TypeError, ValueError, AttributeError) as err:
        raise ImageryApiError('malformed Infra3d frame: %r' % err) from err


def infra3d_campaigns(response_json: dict) -> list[tuple[str, str | None]]:
    """
    Interprets an Infra3d campaign-list (``campaigns/{tenant}/query``) response.

    Args:
        response_json: The decoded JSON from the framegate campaigns endpoint (``{"value": [campaign, ...]}``).

    Returns:
        ``(uid, name)`` pairs, one per campaign, in the API's order.

    Raises:
        ImageryApiError: If the response has no ``value`` list or a campaign has no ``uid``.
    """
    try:
        return [(c['uid'], c.get('name')) for c in _infra3d_value_list(response_json)]
    except (KeyError, TypeError, AttributeError) as err:
        raise ImageryApiError('malformed Infra3d campaign: %r' % err) from err


def _infra3d_value_list(response_json: dict) -> list:
    """Returns the ``value`` list of a framegate query response, or raises ``ImageryApiError`` if there isn't one."""
    value = response_json.get('value') if isinstance(response_json, dict) else None
    if not isinstance(value, list):
        raise ImageryApiError('unexpected Infra3d response: ' + json.dumps(response_json)[:200])
    return value


def cross_track_m(street_geom: LineString, pano_lat: float | None, pano_lng: float | None) -> float | None:
    """
    Measures how far off the street a pano sits: its distance to the nearest point of the street centerline.

    This is the number that decides whether a circular search box is the right shape at all. The radius has to clear
    the provider's capture interval *along* the street, but everything it also reaches *across* the street is a chance
    to accept a pano belonging to an adjacent carriageway, alley or frontage road — imagery of a different street
    (#5091). Past either end of the street the nearest point is the endpoint itself, so there this is the distance to
    the endpoint, whichever direction the pano lies in.

    Args:
        street_geom: The street's centerline as stored, in lat/lng degrees -- not the resampled copy the walk samples
                     points from, whose chords cut the corners of a bend.
        pano_lat:    Latitude of the pano, or ``None`` if none was identified.
        pano_lng:    Longitude of the pano.

    Returns:
        Metres from the pano to the centerline, or ``None`` if there is no pano to measure.

    Example:
        >>> street = LineString([(-122.300, 47.60), (-122.299, 47.60)])   # ~75 m due east
        >>> round(cross_track_m(street, 47.60, -122.2985))              # ~37 m past its eastern end, on its line
        38
    """
    if pano_lat is None or pano_lng is None:
        return None
    # The nearest point is found in degree space, where a degree of longitude is shorter than one of latitude, so it
    # can sit slightly off the true nearest point; the distance to it is then measured geodesically. Over the tens of
    # metres in play the placement error is centimetres, which is well inside what this measurement is for.
    nearest = street_geom.interpolate(street_geom.project(Point(pano_lng, pano_lat)))
    return geodesic((pano_lat, pano_lng), (nearest.y, nearest.x)).meters


def endpoint_distance_m(street_geom: LineString, pano_lat: float, pano_lng: float) -> float:
    """
    Measures how far a pano is from the nearer of the street's two endpoints, in any direction.

    The nearer endpoint rather than the one queried, because GSV's ``radius`` is only a hint: an endpoint query can be
    answered with the pano at the street's other end, which is just as much imagery of where the street begins.

    Args:
        street_geom: The street's centerline, in lat/lng degrees.
        pano_lat:    Latitude of the pano.
        pano_lng:    Longitude of the pano.

    Returns:
        Geodesic metres from the pano to the nearer endpoint.
    """
    return min(geodesic((pano_lat, pano_lng), (lat, lng)).meters
               for lng, lat in (street_geom.coords[0], street_geom.coords[-1]))


def pano_counts(info: PanoInfo, offset_m: float | None, limit_m: float | None,
                endpoint_m: float | None = None) -> bool:
    """
    Decides whether a point's pano is imagery *of this street*: present, and either within ``limit_m`` of the
    centerline or, for the answer to one of the street's two endpoint queries, within ``INTERSECTION_ZONE_M`` of an
    endpoint.

    An endpoint is an intersection, and the nearest pano to one is often up the crossing street: imagery of where this
    street begins, which Explore would open there. The allowance is a disc around each endpoint, and only the two
    endpoint queries' answers get it; every point between the endpoints is held to ``limit_m``, so a pano beside the
    street near one of its ends is still rejected when a mid-street point is answered with it.

    Args:
        info:       The ``PanoInfo`` answered for the point.
        offset_m:   The pano's ``cross_track_m`` from the street, or ``None`` if it has no position.
        limit_m:    The cross-track limit in metres, or ``None`` to count any pano the provider answered with.
        endpoint_m: For an endpoint query, the pano's ``endpoint_distance_m``; ``None`` for any other point.

    Returns:
        ``True`` if the point counts as having imagery toward the street's verdict.

    Example:
        >>> pano_counts(PanoInfo(True, None, 47.6, -122.3), 22.0, 15.0)              # mid-street: held to the limit
        False
        >>> pano_counts(PanoInfo(True, None, 47.6, -122.3), 22.0, 15.0, endpoint_m=22.0)  # up the crossing street
        True
    """
    if not info.has_imagery:
        return False
    # A pano without a position can't be measured, so it gets the benefit of the doubt, as within_search_radius gives.
    if limit_m is None or offset_m is None or offset_m <= limit_m:
        return True
    return endpoint_m is not None and endpoint_m <= INTERSECTION_ZONE_M


def street_length_m(street_geom: LineString) -> float:
    """
    Measures a street's length, in geodesic metres, as the server does (``ST_Length(geom::geography)``).

    Args:
        street_geom: The street's centerline, in lat/lng degrees.

    Returns:
        The sum of its segments' geodesic lengths.
    """
    coords = list(street_geom.coords)
    return sum(geodesic((y1, x1), (y2, x2)).meters for (x1, y1), (x2, y2) in zip(coords, coords[1:]))


def along_street_m(street_geom: LineString, length_m: float, lat: float, lng: float) -> float:
    """
    Where a point sits along a street, in metres from the street's first coordinate, as ``Task.recordVisit`` measures
    a pano: the geodesic length of the centerline up to the point's nearest point on it.

    The nearest point is found with longitude scaled by cos(latitude), so a degree east counts the same as a degree
    north; projecting in raw degrees would pull the nearest point sideways on any street that bends.

    Args:
        street_geom: The street's centerline, in lat/lng degrees.
        length_m:    Its geodesic length (``street_length_m``), which the answer never exceeds.
        lat:         Latitude of the point.
        lng:         Longitude of the point.

    Returns:
        Metres along the street, in ``[0, length_m]``.
    """
    coords = list(street_geom.coords)
    scale = math.cos(math.radians(lat))
    scaled = LineString([(x * scale, y) for x, y in coords])
    target = scaled.project(Point(lng * scale, lat))
    walked_scaled = 0.0
    walked_m = 0.0
    for (x1, y1), (x2, y2) in zip(coords, coords[1:]):
        segment_scaled = math.hypot((x2 - x1) * scale, y2 - y1)
        if walked_scaled + segment_scaled >= target:
            frac = (target - walked_scaled) / segment_scaled if segment_scaled else 0.0
            x, y = x1 + frac * (x2 - x1), y1 + frac * (y2 - y1)
            return min(walked_m + geodesic((y1, x1), (y, x)).meters, length_m)
        walked_scaled += segment_scaled
        walked_m += geodesic((y1, x1), (y2, x2)).meters
    return length_m


def merge_ranges(ranges: Iterable[tuple[float, float]], length_m: float) -> list[tuple[float, float]]:
    """
    Unions stretches of a street, as ``StreetCoverage.merge`` does: clipped to the street, sorted, disjoint, to a
    decimetre.

    Args:
        ranges:   ``(start_m, end_m)`` pairs, in any order, possibly overlapping or running past the street.
        length_m: The street's length in metres.

    Returns:
        The merged pairs. Rounded first, then clipped: rounding after could push an end past the street.
    """
    clipped = sorted((min(max(round(start, 1), 0.0), length_m), min(max(round(end, 1), 0.0), length_m))
                     for start, end in ranges)
    merged: list[tuple[float, float]] = []
    for start, end in clipped:
        if end <= start:
            continue
        if merged and start <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(merged[-1][1], end))
        else:
            merged.append((start, end))
    return merged


def covered_enough(merged: Iterable[tuple[float, float]], length_m: float) -> bool:
    """
    Whether a merged list earns the street, as ``StreetCoverage.coveredEnough`` decides it: something seen, at most
    ``maxUncoveredM`` unseen, and at least ``minCoveredFrac`` of the street seen.

    Args:
        merged:   A ``merge_ranges`` result.
        length_m: The street's length in metres.

    Returns:
        ``True`` once what is left unseen is small enough.
    """
    merged = list(merged)
    covered = sum(end - start for start, end in merged)
    return (bool(merged) and max(length_m - covered, 0.0) <= STREET_COVERAGE['maxUncoveredM']
            and covered >= STREET_COVERAGE['minCoveredFrac'] * length_m)


class CoverageWalk:
    """
    Builds a street's coverage from the panos a walk along it finds, in walk order, and says when the verdict is
    settled.

    This is ``Task.recordVisit`` for a scan: a counted pano covers ``panoWindowM`` either side of itself, plus the
    stretch back to the previous counted pano when that hop is at most ``maxHopM``, which is as far as Explore's
    sweep carries a labeler between panos and still counts the ground between as walked. A point without imagery
    adds nothing and breaks nothing: the sweep too just searches on to the next pano, so what decides a gap is the
    distance between the panos either side of it.

    Example:
        >>> walk = CoverageWalk(200.0)
        >>> walk.visit(10.0); walk.visit(40.0); walk.visit(160.0)   # a 120 m hop leaves 100 m unseen
        >>> walk.verdict(remaining_from_m=180.0)                     # 20 m more could be seen, not enough
        'no_imagery'
    """

    def __init__(self, length_m: float, reach_m: float = 0.0):
        """
        ``length_m`` is the street's geodesic length in metres. ``reach_m`` is how far behind a point its pano can sit
        (the search radius), so a stretch a later point could still reach is never counted as lost.
        """
        self.length_m = length_m
        self.reach_m = reach_m
        self._ranges: list[tuple[float, float]] = []
        self._last_along_m: float | None = None

    def visit(self, along_m: float) -> None:
        """Credits a counted pano at ``along_m`` metres from the street's first coordinate."""
        window = STREET_COVERAGE['panoWindowM']
        self._ranges.append((along_m - window, along_m + window))
        if self._last_along_m is not None and abs(along_m - self._last_along_m) <= STREET_COVERAGE['maxHopM']:
            self._ranges.append((min(along_m, self._last_along_m), max(along_m, self._last_along_m)))
        self._last_along_m = along_m

    def merged(self) -> list[tuple[float, float]]:
        """The stretches seen so far, merged."""
        return merge_ranges(self._ranges, self.length_m)

    def verdict(self, remaining_from_m: float | None = None) -> str | None:
        """
        What the panos so far settle.

        Args:
            remaining_from_m: Where along the street the walk has got to, or ``None`` once it is done. Everything
                              from a hop short of there to the street's end may still turn out to have imagery, so
                              the street is only flagged if even that would not be enough.

        Returns:
            ``HAS_IMAGERY`` once enough is seen whatever follows, ``NO_IMAGERY`` once not even the rest of the walk
            could make it enough, otherwise ``None`` (keep walking).
        """
        merged = self.merged()
        if covered_enough(merged, self.length_m):
            return HAS_IMAGERY
        if remaining_from_m is None:
            return NO_IMAGERY
        reach_back_m = remaining_from_m - self.reach_m - STREET_COVERAGE['maxHopM']
        best_case = merge_ranges(merged + [(reach_back_m, self.length_m)], self.length_m)
        return None if covered_enough(best_case, self.length_m) else NO_IMAGERY


def street_has_no_imagery(points: Iterable[tuple[bool, float, float]], length_m: float,
                          reach_m: float = 0.0) -> bool:
    """
    Decides whether a street should be flagged as missing imagery, from the walk's points in order.

    ``points`` may be a lazy iterable (a generator that fetches each point on demand): the walk stops consuming, and
    so fetching, as soon as ``CoverageWalk.verdict`` settles.

    Args:
        points:   Per walked point, in order: whether a pano counted there, where that pano sits along the street
                  (metres from the first coordinate; the point's own position when no pano has one), and where the
                  point itself sits.
        length_m: The street's geodesic length in metres.
        reach_m:  The search radius in metres, within which a point's pano may sit behind it.

    Returns:
        ``True`` if the street should be flagged as missing imagery, else ``False``.
    """
    walk = CoverageWalk(length_m, reach_m)
    for counted, pano_along_m, point_along_m in points:
        if counted:
            walk.visit(pano_along_m)
        verdict = walk.verdict(remaining_from_m=point_along_m)
        if verdict is not None:
            return verdict == NO_IMAGERY
    return walk.verdict() == NO_IMAGERY


class TransientApiError(requests.exceptions.RequestException):
    """
    A provider answer worth asking for again, so ``make_fetch`` retries it like a dropped connection.

    Google answers about one metadata call in a hundred with ``UNKNOWN_ERROR`` and ``OK`` on the next try, at any
    request rate. Without a retry here, one such answer fails the whole street and every point on it is queried again
    on the next pass, which on a long street turned a 1% call failure into a 20% street failure.
    """


def _get_json(url: str, **kwargs) -> dict:
    """
    Requests a URL and returns the decoded JSON (with a bounded per-attempt timeout).

    GET by default; ``kwargs`` (``method``, ``headers``, ...) pass through to ``requests.request`` for providers that
    need more, like Infra3d's POST + bearer token.

    Raises:
        TransientApiError: On GSV's ``UNKNOWN_ERROR``, so the caller's retry asks again instead of failing the street.
    """
    kwargs.setdefault('method', 'GET')
    response_json = requests.request(url=url, timeout=REQUEST_TIMEOUT, **kwargs).json()
    if isinstance(response_json, dict) and response_json.get('status') == 'UNKNOWN_ERROR':
        raise TransientApiError('GSV metadata status UNKNOWN_ERROR')
    return response_json


def make_fetch(max_attempts: int = MAX_ATTEMPTS, sleep: Callable[[float], None] | None = None,
               rate_limiter: RateLimiter | None = None) -> Callable[..., dict]:
    """
    Builds a ``fetch(url, **kwargs) -> json`` that retries transient network errors with exponential backoff + jitter.

    The retry/backoff approach is adapted from GSV Tracker (see the module "Design lineage" note).

    Args:
        max_attempts: Attempts before giving up (then the underlying ``requests`` error is re-raised).
        sleep:        Sleep function between retries; defaults to ``time.sleep`` (injectable so tests run instantly).
        rate_limiter: Optional ``RateLimiter``; if given, a token is acquired before every request (including retries).

    Returns:
        A ``fetch`` callable; any keyword arguments are passed through to ``_get_json``.
    """
    retryer = tenacity.Retrying(
        stop=tenacity.stop_after_attempt(max_attempts),
        wait=tenacity.wait_random_exponential(multiplier=0.5, max=10),
        retry=tenacity.retry_if_exception_type(requests.exceptions.RequestException),
        sleep=sleep if sleep is not None else time.sleep,
        reraise=True,
    )

    def attempt(url: str, **kwargs) -> dict:
        if rate_limiter is not None:
            rate_limiter.acquire()
        return _get_json(url, **kwargs)

    return lambda url, **kwargs: retryer(lambda: attempt(url, **kwargs))


def _mapillary_bbox_url(mapillary_url: str, lat: float, lng: float, radius_km: float) -> str:
    """Appends a ``&bbox=`` query (a box of ``radius_km`` around the point) to the Mapillary base URL."""
    bbox = create_bounding_box(lat, lng, radius_km)
    return mapillary_url + '&bbox=' + ','.join(str(coord) for coord in bbox)


def _panoramax_bbox_url(lat: float, lng: float, radius_km: float) -> str:
    """Appends a ``&bbox=`` query (a box of ``radius_km`` around the point) to the Panoramax search URL."""
    bbox = create_bounding_box(lat, lng, radius_km)
    return PANORAMAX_SEARCH_URL + '&bbox=' + ','.join(str(coord) for coord in bbox)


def _infra3d_frame_filter(campaign_uids: Iterable[str]) -> str:
    """The framegate ``filter`` restricting frames to 360° types within the given campaigns, as the viewer does."""
    return "%s and campaign_uid in '(%s)'" % (INFRA3D_PANO_FILTER, ', '.join(campaign_uids))


def _infra3d_knn_url(tenant: str, lat: float, lng: float, campaign_uids: Iterable[str]) -> str:
    """Builds the framegate nearest-360°-frame query URL for a point, scoped to ``campaign_uids``."""
    return '%s/frames/%s/knn/query?longitude=%s&latitude=%s&filter=%s' % (
        INFRA3D_API_URL, tenant, lng, lat, quote(_infra3d_frame_filter(campaign_uids), safe=''))


def _infra3d_point_pano_info(infra3d: Infra3dScan, lat: float, lng: float, radius_km: float,
                             fetch: Callable[..., dict]) -> PanoInfo:
    """Queries Infra3d for the nearest 360° frame to a point (via ``fetch``) and returns its ``PanoInfo``."""
    headers = infra3d.auth.headers()  # Before the URL: minting the token is what populates auth.tenant.
    url = _infra3d_knn_url(infra3d.auth.tenant, lat, lng, infra3d.campaign_uids)
    return infra3d_pano_info(fetch(url, method='POST', headers=headers), lat, lng, radius_km)


def _infra3d_list_campaigns(auth: Infra3dAuth, fetch: Callable[..., dict]) -> list[tuple[str, str | None]]:
    """Lists the campaigns the token's tenant holds, as ``(uid, name)`` pairs."""
    headers = auth.headers()
    return infra3d_campaigns(fetch(INFRA3D_CAMPAIGNS_URL % (INFRA3D_API_URL, auth.tenant), method='POST',
                                   headers=headers))


def choose_infra3d_campaigns(campaigns: Collection[tuple[str, str | None]],
                             requested: Collection[str]) -> list[str]:
    """
    Picks the campaign uids an Infra3d scan is restricted to.

    Args:
        campaigns: ``(uid, name)`` pairs of every campaign in the tenant.
        requested: Campaign uids named on the command line (may be empty).

    Returns:
        ``requested`` if given, else the tenant's only campaign.

    Raises:
        ValueError: If a requested uid isn't in the tenant, or nothing was requested and the tenant holds zero or
                    several campaigns (the message lists them, so the operator can pick with ``--campaign``).
    """
    known = {uid for uid, _ in campaigns}
    if requested:
        unknown = [uid for uid in requested if uid not in known]
        if unknown:
            raise ValueError('campaign(s) not in this tenant: %s' % ', '.join(unknown))
        return list(requested)
    if len(campaigns) != 1:
        listing = ''.join('\n  %s  %s' % c for c in campaigns) or ' (none)'
        raise ValueError('tenant holds %d campaigns; pick with --campaign <uid>:%s' % (len(campaigns), listing))
    return [campaigns[0][0]]


def _pano_info(api: str, response_json: dict, lat: float, lng: float,
               street_geom: LineString | None = None) -> PanoInfo:
    """
    Builds a ``PanoInfo`` from one provider response.

    GSV's date and position come from the one pano its response holds. Mapillary and Panoramax return every picture in
    the queried box, so the point it was queried at is needed to rank them; see ``mapillary_pano_info`` and
    ``panoramax_pano_info`` for which one wins.
    """
    if api == 'GSV':
        location = response_json.get('location') or {}
        return PanoInfo(gsv_has_imagery(response_json), gsv_capture_date(response_json),
                        location.get('lat'), location.get('lng'))
    if api == 'Panoramax':
        return panoramax_pano_info(response_json, lat, lng)
    return mapillary_pano_info(response_json, lat, lng, street_geom=street_geom)


def within_search_radius(info: PanoInfo, lat: float, lng: float, radius_km: float,
                         street_geom: LineString | None = None) -> PanoInfo:
    """
    Treats a pano returned from beyond the search radius -- of the queried point and of the street -- as no imagery.

    Google's metadata ``radius`` is a search hint, not a bound: a 25 m query has returned a pano 77 m away in Teaneck
    and a user photosphere 3,596 km away, in another state, for a Seattle street (#5114). Counting either as imagery
    marks a street covered on pictures of somewhere else, and choosing a smaller radius does not help -- the Seattle
    15 m scan accepted the same far panos (#5091).

    Distance from the query point alone is the wrong test, though. The radius has to be generous *along* the street to
    clear capture gaps, and a pano more than 25 m further down the same street is still imagery of it -- Explore would
    show it. On Teaneck a point-only check hid six streets whose dropped pano sat at most 18 m off their own
    centerline, alongside two it rightly hid for panos 37 m and 52 m off it. So a pano beyond the radius of the point
    is still kept when it lies within the radius of ``street_geom``, which is what separates those two groups. A pano
    with no reported position is kept, since there is nothing to check it against.

    Args:
        info:        The ``PanoInfo`` built from the provider's response.
        lat:         Latitude of the queried point.
        lng:         Longitude of the queried point.
        radius_km:   The search radius the query asked for, in km.
        street_geom: The centerline of the street being checked; ``None`` checks the query point alone.

    Returns:
        ``info`` unchanged when its pano lies within ``radius_km`` of the point or of the street, or has no position;
        else a no-imagery ``PanoInfo`` carrying neither the far pano's date nor its position.

    Example:
        >>> within_search_radius(PanoInfo(True, '2014-05-01', 43.05, -76.15), 47.61, -122.33, 0.025)
        PanoInfo(has_imagery=False, capture_date=None, pano_lat=None, pano_lng=None)
    """
    if not info.has_imagery or info.pano_lat is None or info.pano_lng is None:
        return info
    if geodesic((lat, lng), (info.pano_lat, info.pano_lng)).km <= radius_km:
        return info
    if street_geom is not None and cross_track_m(street_geom, info.pano_lat, info.pano_lng) <= radius_km * 1000:
        return info
    logger.debug("Rejected pano at (%s, %s) for query (%s, %s): beyond %.0f m of the point and of the street",
                 info.pano_lat, info.pano_lng, lat, lng, radius_km * 1000)
    return PanoInfo(False, None)


def _point_pano_info(api: str, lat: float, lng: float, fetch: Callable[..., dict], gsv_url: str,
                     mapillary_url: str, radius_km: float, infra3d: Infra3dScan | None = None,
                     street_geom: LineString | None = None) -> PanoInfo:
    """
    Queries the configured provider at one point (via ``fetch``) and returns its ``PanoInfo``.

    ``radius_km`` is the Mapillary/Panoramax bbox half-extent / Infra3d max frame distance. GSV bakes its radius into
    ``gsv_url`` but treats it as a hint, so its answer is also held to ``radius_km`` of the point or of ``street_geom``
    here; the bbox providers filter server-side and Infra3d checks its own radius. ``infra3d`` is the ``Infra3dScan``
    (token holder + campaign scope), needed only for that provider.
    """
    if api == 'GSV':
        info = _pano_info(api, fetch(gsv_url + '&location=' + str(lat) + ',' + str(lng)), lat, lng)
        return within_search_radius(info, lat, lng, radius_km, street_geom)
    if api == 'Panoramax':
        return _pano_info(api, fetch(_panoramax_bbox_url(lat, lng, radius_km), headers=PANORAMAX_HEADERS), lat, lng)
    if api == 'Infra3d':
        return _infra3d_point_pano_info(infra3d, lat, lng, radius_km, fetch)
    return _pano_info(api, fetch(_mapillary_bbox_url(mapillary_url, lat, lng, radius_km)), lat, lng, street_geom)


def _check_endpoints(street: pd.Series, api: str, fetch: Callable[..., dict], gsv_url: str, mapillary_url: str,
                     radius_km: float = SEARCH_RADIUS_KM,
                     infra3d: Infra3dScan | None = None) -> tuple[PanoInfo, PanoInfo]:
    """Checks both of a street's endpoints; returns ``(first_pano_info, second_pano_info)``."""
    first = _point_pano_info(api, street.y1, street.x1, fetch, gsv_url, mapillary_url, radius_km, infra3d,
                             street['geom'])
    second = _point_pano_info(api, street.y2, street.x2, fetch, gsv_url, mapillary_url, radius_km, infra3d,
                              street['geom'])
    return first, second


def summarize_dates(dates: Collection[str]) -> tuple[str | None, str | None, int]:
    """
    Summarizes a street's observed imagery capture dates.

    Args:
        dates: ISO ``YYYY-MM-DD`` date strings (lexicographic order equals chronological order).

    Returns:
        ``(oldest, newest, n_panos)`` — oldest/newest ISO dates and the count, or ``(None, None, 0)`` if empty.
    """
    if not dates:
        return None, None, 0
    return min(dates), max(dates), len(dates)


def process_street(street: pd.Series, api: str, fetch: Callable[..., dict], gsv_url: str, mapillary_url: str,
                   radius_km: float = SEARCH_RADIUS_KM, infra3d: Infra3dScan | None = None,
                   cross_track_limit_m: float | None = None, points: list | None = None) -> StreetResult:
    """
    Checks one street for imagery and returns its outcome (pure of any file/checkpoint I/O, so it is pool-safe).

    Walks the endpoints, then along-street points, building the street's coverage as it goes with early-exit (points
    are fetched lazily, so a settled verdict stops further requests). Any network/parse error after retries is caught
    and reported as ``FAILED`` so the overall scan can continue.

    Args:
        street:              A street row (Series) with ``street_edge_id``, ``region_id``, endpoint x/y, ``geom`` (the
                             centerline as stored, which every distance is measured from) and ``sample_geom`` (its
                             ``redistribute_vertices`` copy, which the walk samples points from).
        api:                 ``'GSV'``, ``'Mapillary'``, ``'Panoramax'``, or ``'Infra3d'``.
        fetch:               A ``fetch(url, **kwargs) -> json`` (typically from ``make_fetch``, with retry).
        gsv_url:             GSV metadata base URL with the search radius baked in (GSV only).
        mapillary_url:       Mapillary images base URL (Mapillary only).
        radius_km:           How far from a sampled point a pano still counts as imagery for it.
        infra3d:             An ``Infra3dScan`` (token holder + campaign scope) (Infra3d only).
        cross_track_limit_m: How far off the centerline a pano may sit and still count (see ``pano_counts``), or
                             ``None`` for no limit.
        points:              If given, a ``PointRecord`` is appended for every point the walk visits.

    Returns:
        A ``StreetResult`` with outcome ``NO_IMAGERY`` / ``HAS_IMAGERY`` / ``FAILED`` and, for settled streets, the
        observed imagery capture-date range and the largest street offset among the panos seen. Those come from the
        responses we already fetch, so the early-exit point sampling means no extra API calls are made.
    """
    geom = street['geom']
    radius_m, limit_m = round(radius_km * 1000, 3), cross_track_limit_m or 0.0
    try:
        dates, offsets = [], []
        length_m = street_length_m(geom)

        # Measures one point's answer and records its date and offset as a side effect. The offset is recorded
        # whether or not the pano counts, so max_cross_track_m stays the farthest pano *seen* and a limit can't hide
        # the evidence of what it rejected; a date is only recorded for a pano that counts, since an off-street pano's
        # date says nothing about this street's imagery. Also returns where along the street the pano sits (the
        # point's own position when the pano has none), which is what the coverage walk credits.
        def settle(lat: float, lng: float, info: PanoInfo, at_endpoint: bool) -> tuple[bool, float]:
            offset = cross_track_m(geom, info.pano_lat, info.pano_lng)
            distance = None if offset is None else geodesic((lat, lng), (info.pano_lat, info.pano_lng)).meters
            endpoint = endpoint_distance_m(geom, info.pano_lat, info.pano_lng) if at_endpoint and offset is not None \
                else None
            counted = pano_counts(info, offset, cross_track_limit_m, endpoint)
            if offset is not None:
                offsets.append(offset)
            if counted and info.capture_date:
                dates.append(info.capture_date)
            if points is not None:
                points.append(PointRecord(int(street.street_edge_id), lat, lng, at_endpoint, info.has_imagery,
                                          info.pano_lat, info.pano_lng,
                                          *(None if m is None else round(m, 2) for m in (distance, offset, endpoint)),
                                          counted, info.capture_date, radius_m, limit_m))
            pano_lat, pano_lng = (info.pano_lat, info.pano_lng) if offset is not None else (lat, lng)
            return counted, along_street_m(geom, length_m, pano_lat, pano_lng)

        first, second = _check_endpoints(street, api, fetch, gsv_url, mapillary_url, radius_km, infra3d)
        first_answer = settle(street.y1, street.x1, first, True)
        second_answer = settle(street.y2, street.x2, second, True)
        coords = list(street['sample_geom'].coords)

        # The walk starts and ends on the endpoints, which were just queried at the same radius. Reuse those answers
        # rather than send identical requests, and skip re-recording their date and offset, which are already counted.
        endpoint_answers = [((street.x1, street.y1), first_answer), ((street.x2, street.y2), second_answer)]

        def known_answer(lng: float, lat: float) -> tuple[bool, float] | None:
            return next((answer for (x, y), answer in endpoint_answers
                         if math.isclose(lng, x, abs_tol=ENDPOINT_MATCH_DEG)
                         and math.isclose(lat, y, abs_tol=ENDPOINT_MATCH_DEG)), None)

        # Yield the per-point answers to the decision function in walk order. Because street_has_no_imagery consumes
        # this lazily and stops at the verdict, we only fetch — and only measure — the points actually visited. The
        # radius guard, like every other distance, is measured from the stored centerline.
        def answer_stream() -> Iterator[tuple[bool, float, float]]:
            for coord in coords:  # Shapely coords are (x=lng, y=lat).
                point_along_m = along_street_m(geom, length_m, coord[1], coord[0])
                known = known_answer(coord[0], coord[1])
                if known is None:
                    info = _point_pano_info(api, coord[1], coord[0], fetch, gsv_url, mapillary_url, radius_km,
                                            infra3d, geom)
                    known = settle(coord[1], coord[0], info, False)
                yield (*known, point_along_m)

        no_imagery = street_has_no_imagery(answer_stream(), length_m, reach_m=radius_km * 1000)
        outcome = NO_IMAGERY if no_imagery else HAS_IMAGERY
        oldest, newest, n_panos = summarize_dates(dates)
        # The largest offset, not the mean: the question a threshold answers is whether a street has *any* point whose
        # pano came from off the roadway, so one bad point has to survive being averaged against a well-covered street.
        max_cross_track = round(max(offsets), 2) if offsets else None
    except (requests.exceptions.RequestException, ImageryApiError) as err:
        logger.warning("Could not check street %s after %d attempts: %s", street.street_edge_id, MAX_ATTEMPTS, err)
        outcome, oldest, newest, n_panos, max_cross_track = FAILED, None, None, 0, None
    return StreetResult(int(street.street_edge_id), int(street.region_id), outcome, oldest, newest, n_panos,
                        max_cross_track, radius_m, limit_m, COVERAGE_RULE_ID)


def load_processed(checkpoint_file: str, search_radius_m: float, cross_track_limit_m: float = 0.0) -> set[int]:
    """
    Returns the ``street_edge_id`` values already settled in the checkpoint, so a re-run resumes rather than restarts.

    Failed streets are left out so they get re-attempted. A checkpoint is only resumable when it was written with the
    same columns, at the same search radius, with the same cross-track limit and under the same coverage rule as this
    run: rows reached under other settings carry another definition of "has imagery", and rows with another column
    count would make the appended file unparseable -- ``finalize_outputs`` and every later run would then fail on it
    (#5091).

    Args:
        checkpoint_file:     Path to this city and provider's checkpoint CSV.
        search_radius_m:     The search radius, in metres, this run queries at.
        cross_track_limit_m: The cross-track limit, in metres, this run applies (0 for none).

    Returns:
        The settled (non-failed) street ids, or an empty set when there is no checkpoint yet.

    Raises:
        CheckpointMismatchError: If the checkpoint's columns differ from ``CHECKPOINT_COLUMNS``, or any row was written
                                 at a different radius or limit or under another coverage rule. The message names the
                                 file to move or delete.
    """
    if not os.path.isfile(checkpoint_file):
        return set()
    checkpoint = pd.read_csv(checkpoint_file)
    if list(checkpoint.columns) != CHECKPOINT_COLUMNS:
        raise CheckpointMismatchError(
            '%s was written by an older version of this scan (columns %s), so it cannot be resumed. Move or delete it '
            'to rescan this city.' % (checkpoint_file, ', '.join(checkpoint.columns)))
    for column, label, expected in (('search_radius_m', 'search radius', search_radius_m),
                                    ('cross_track_limit_m', 'cross-track limit', cross_track_limit_m)):
        values = set(checkpoint[column].dropna())
        if any(not math.isclose(value, expected) for value in values) or checkpoint[column].isna().any():
            raise CheckpointMismatchError(
                '%s was written at a %s of %s m, not %s m, so resuming would mix two definitions of "has imagery". '
                'Move or delete it, or give this run its own --city-id.'
                % (checkpoint_file, label, '/'.join('%g' % v for v in sorted(values)) or 'unknown', '%g' % expected))
    rules = set(checkpoint['coverage_rule'].fillna('unknown'))
    if rules != {COVERAGE_RULE_ID}:
        raise CheckpointMismatchError(
            '%s was written under the coverage rule %s, not %s, so resuming would mix two definitions of "has '
            'imagery". Move or delete it, or give this run its own --city-id.'
            % (checkpoint_file, '/'.join(sorted(rules)), COVERAGE_RULE_ID))
    return set(checkpoint[checkpoint['outcome'] != FAILED]['street_edge_id'])


def append_point_log(records: Iterable[PointRecord], point_log_file: str) -> None:
    """Appends one street's visited points to the point log (writing the header on first use)."""
    write_header = not os.path.isfile(point_log_file)
    with open(point_log_file, 'a', newline='') as handle:
        writer = csv.writer(handle)
        if write_header:
            writer.writerow(POINT_COLUMNS)
        writer.writerows(list(record) for record in records)


def prepare_point_log(point_log_file: str, processed: Collection[int], search_radius_m: float,
                      cross_track_limit_m: float) -> None:
    """
    Readies the point log for a run: a fresh scan starts it empty, and a resumed one keeps only the streets its
    checkpoint has settled.

    A log is only worth anything if it holds exactly one walk per settled street, at this run's settings -- replaying
    a limit from it double-counts streets otherwise. A fresh scan therefore removes any log an earlier scan left behind,
    and a resume drops the rows of streets the checkpoint never settled: a street whose rows were written just before a
    crash, and before its checkpoint row, is rescanned and would otherwise be logged twice.

    Args:
        point_log_file:      Path to this city and provider's point log.
        processed:           The settled street ids ``load_processed`` returned for this run.
        search_radius_m:     The search radius, in metres, this run queries at.
        cross_track_limit_m: The cross-track limit, in metres, this run applies (0 for none).

    Raises:
        CheckpointMismatchError: If a resumed run has no log (it was started without ``--point-log``, so the streets
                                 already settled were never logged), the log was written with other columns or
                                 settings, or it lacks rows for a settled street (a resume ran without the flag).
    """
    if not processed:
        with contextlib.suppress(FileNotFoundError):
            os.remove(point_log_file)
        return
    if not os.path.isfile(point_log_file):
        raise CheckpointMismatchError(
            '%s does not exist, so the %d streets this scan has already settled were never logged. --point-log has to '
            'be on from the start of a scan: move the checkpoint aside to rescan, or resume without it.'
            % (point_log_file, len(processed)))
    log = pd.read_csv(point_log_file)
    settings_match = all(log[column].map(lambda v, want=want: math.isclose(v, want)).all() for column, want in
                         (('search_radius_m', search_radius_m), ('cross_track_limit_m', cross_track_limit_m))
                         if column in log.columns)
    if list(log.columns) != POINT_COLUMNS or not settings_match:
        raise CheckpointMismatchError(
            '%s was written by another version of this scan or with other settings, so it cannot be resumed into. '
            'Move it and the checkpoint aside to rescan.' % point_log_file)
    # Every settled street logs at least its two endpoint rows, so a settled street with none was settled by a resume
    # run without --point-log, and the log is missing its evidence.
    unlogged = set(processed) - set(log['street_edge_id'])
    if unlogged:
        raise CheckpointMismatchError(
            '%s has no rows for %d streets this scan has already settled (a resume ran without --point-log), so it is '
            'incomplete. Move it and the checkpoint aside to rescan.' % (point_log_file, len(unlogged)))
    # Written aside and swapped in, so a crash mid-write cannot take the settled streets' rows with it.
    tmp_file = point_log_file + '.tmp'
    log[log['street_edge_id'].isin(processed)].to_csv(tmp_file, index=False)
    os.replace(tmp_file, point_log_file)


def append_checkpoint(result: StreetResult, checkpoint_file: str) -> None:
    """Appends one street's result to the checkpoint (writing the header on first use)."""
    write_header = not os.path.isfile(checkpoint_file)
    with open(checkpoint_file, 'a', newline='') as handle:
        writer = csv.writer(handle)
        if write_header:
            writer.writerow(CHECKPOINT_COLUMNS)
        writer.writerow(list(result))


def _write_ids_csv(rows: pd.DataFrame, output_file: str) -> None:
    """Writes a ``(street_edge_id, region_id)`` frame as CSV with integer ids."""
    df = pd.DataFrame(rows, columns=['street_edge_id', 'region_id'])
    df['street_edge_id'] = df['street_edge_id'].astype('int32')
    df['region_id'] = df['region_id'].astype('int32')
    df.to_csv(output_file, index=False)


def _write_summary_csv(settled: pd.DataFrame, summary_file: str) -> None:
    """Writes the per-street imagery summary (presence, capture-date range, street offset) for the settled streets."""
    summary = pd.DataFrame(settled, columns=CHECKPOINT_COLUMNS).copy()
    summary['has_imagery'] = summary['outcome'] == HAS_IMAGERY
    summary['street_edge_id'] = summary['street_edge_id'].astype('int32')
    summary['region_id'] = summary['region_id'].astype('int32')
    summary['n_panos'] = summary['n_panos'].fillna(0).astype('int32')
    summary[SUMMARY_COLUMNS].to_csv(summary_file, index=False)


def finalize_outputs(checkpoint_file: str, output_file: str, failed_file: str, summary_file: str) -> None:
    """
    Derives the final output files from the checkpoint.

    Writes ``output_file`` (streets with no imagery), ``summary_file`` (every settled street with its imagery
    presence + capture-date range), and ``failed_file`` (streets that errored out — written even when empty, so a
    rerun with a fixed key or quota clears the previous run's list rather than leaving it to be read as current). The
    latest outcome per street wins, so a street that failed then succeeded on retry is counted as succeeded.
    """
    if os.path.isfile(checkpoint_file):
        checkpoint = pd.read_csv(checkpoint_file).drop_duplicates('street_edge_id', keep='last')
    else:
        # Interrupted before any street completed: still emit (empty) output files.
        checkpoint = pd.DataFrame(columns=CHECKPOINT_COLUMNS)
    _write_ids_csv(checkpoint[checkpoint['outcome'] == NO_IMAGERY], output_file)
    _write_summary_csv(checkpoint[checkpoint['outcome'] != FAILED], summary_file)
    _write_ids_csv(checkpoint[checkpoint['outcome'] == FAILED], failed_file)


def preflight_summary(summary: pd.DataFrame, n_failed: int = 0) -> dict:
    """
    Aggregates a preflight sample's per-street summary into the headline figures the report shows.

    Args:
        summary:  A DataFrame in ``SUMMARY_COLUMNS`` shape (the settled streets of one provider's sample).
        n_failed: Streets that errored out of the sample (a mis-keyed provider shows up here, not as coverage).

    Returns:
        A dict: ``n_streets``, ``n_covered``, ``pct_covered``, ``n_failed``, the ``oldest`` / ``median`` / ``newest``
        of the streets' newest capture dates (None without dates), and ``years`` — a ``{year: streets}`` count of the
        newest capture year.
    """
    n_streets = len(summary)
    n_covered = int(summary['has_imagery'].sum()) if n_streets else 0
    newest = summary['newest_capture'].dropna().astype(str).sort_values().tolist() if n_streets else []
    years = {}
    for date in newest:
        years[date[:4]] = years.get(date[:4], 0) + 1
    return {
        'n_streets': n_streets,
        'n_covered': n_covered,
        'pct_covered': 100.0 * n_covered / n_streets if n_streets else 0.0,
        'n_failed': n_failed,
        'oldest': newest[0] if newest else None,
        'median': newest[(len(newest) - 1) // 2] if newest else None,   # Lower-middle for an even count.
        'newest': newest[-1] if newest else None,
        'years': years,
    }


def collect_preflight_summaries(city_dir: str) -> dict[str, dict]:
    """
    Reads every provider's preflight results under ``<city_dir>/preflight/``.

    Args:
        city_dir: The city's ``db/onboarding/<city-id>`` directory.

    Returns:
        ``{provider: preflight_summary(...)}`` for each provider dir holding a summary CSV.
    """
    preflight_root = os.path.join(city_dir, 'preflight')
    summaries = {}
    if not os.path.isdir(preflight_root):
        return summaries
    for provider in sorted(os.listdir(preflight_root)):
        summary_path = os.path.join(preflight_root, provider, os.path.basename(SUMMARY_FILE))
        if not os.path.isfile(summary_path):
            continue
        failed_path = os.path.join(preflight_root, provider, os.path.basename(FAILED_FILE))
        n_failed = len(pd.read_csv(failed_path)) if os.path.isfile(failed_path) else 0
        summaries[provider] = preflight_summary(pd.read_csv(summary_path), n_failed)
    return summaries


def write_preflight_report(path: str, city_id: str, summaries: dict[str, dict]) -> None:
    """
    Writes the per-city preflight comparison: one row per provider sampled so far, so the imagery choice is a table.

    Args:
        path:      Output ``.md`` path.
        city_id:   The city id, for the title.
        summaries: ``{provider: preflight_summary(...)}``.
    """
    lines = [
        '# Imagery preflight — %s' % city_id,
        '',
        '- Updated: %s by `tools/city/check_streets_for_imagery.py --sample`' % datetime.now(timezone.utc).strftime(
            '%Y-%m-%d %H:%M UTC'),
        '- Each row is an independent random sample of the built streets; a street counts as covered when the full',
        "  scan's verdict rules would keep it open. Dates are each covered street's newest capture (Mapillary reports",
        '  no dates). A non-zero `failed` column means requests errored — check the key or quota before reading the',
        '  coverage figure.',
        '',
        '| provider | sample | covered | failed | oldest | median | newest | newest capture by year |',
        '|---|---|---|---|---|---|---|---|',
    ]
    for provider, s in sorted(summaries.items()):
        years = ', '.join('%s: %d' % (year, count) for year, count in sorted(s['years'].items())) or '—'
        lines.append('| %s | %d | %d (%.0f%%) | %d | %s | %s | %s | %s |' % (
            provider, s['n_streets'], s['n_covered'], s['pct_covered'], s['n_failed'], s['oldest'] or '—',
            s['median'] or '—', s['newest'] or '—', years))
    lines += ['', 'Rerun with another `--<provider>` to add a row; `--seed` picks a different sample.', '']
    with open(path, 'w') as handle:
        handle.write('\n'.join(lines))


def valid_city_id(value: str) -> str:
    """
    argparse type for ``--city-id``: the cityparams id shape (same rule as ``onboard_city.py``, kept local so this
    module never imports the geo stack). It is interpolated into every data-file path, so it must be a plain
    kebab-case token.
    """
    if not re.fullmatch(r'[a-z][a-z0-9-]*', value):
        raise argparse.ArgumentTypeError(f'"{value}" — use lowercase kebab-case, e.g. "newport-ky".')
    return value


def checkpoint_ids(checkpoint_file: str) -> set[int]:
    """Every ``street_edge_id`` a checkpoint holds, settled or failed (empty when there is no checkpoint)."""
    if not os.path.isfile(checkpoint_file):
        return set()
    return set(pd.read_csv(checkpoint_file)['street_edge_id'])


def main(argv: list[str] | None = None) -> int:
    """
    Parses arguments and scans every street for imagery, writing those without it to ``OUTPUT_FILE`` — or, with
    ``--sample``, checks a random sample and refreshes the city's ``preflight_report.md``.

    Args:
        argv: Optional argument list (defaults to ``sys.argv``); accepted to make the entrypoint testable.

    Returns:
        Process exit code: 0 on success, 1 on a missing API key, an unusable Infra3d setup, or a user interrupt.
        Panoramax needs no key, so its scan can only fail per street.
    """
    parser = argparse.ArgumentParser(
        description='Loops through streets, outputting any without imagery to a separate file.')
    parser.add_argument('--city-id', required=True, type=valid_city_id,
                        help='The cityparams city id being scanned, e.g. "newport-ky"; every data file lives in '
                             'db/onboarding/<city-id>/.')
    provider = parser.add_mutually_exclusive_group(required=True)
    provider.add_argument('--gsv', action='store_true',
                          help='Check for GSV imagery (needs GOOGLE_MAPS_SERVER_KEY, else GOOGLE_MAPS_API_KEY)')
    provider.add_argument('--mapillary', action='store_true',
                          help='Check for Mapillary imagery (needs MAPILLARY_ACCESS_TOKEN)')
    provider.add_argument('--infra3d', action='store_true',
                          help='Check for Infra3d imagery (needs INFRA3D_CLIENT_ID + INFRA3D_CLIENT_SECRET)')
    provider.add_argument('--panoramax', action='store_true',
                          help='Check for Panoramax 360° imagery (public API, no credential needed)')
    parser.add_argument('--campaign', action='append', default=[], metavar='UID',
                        help='Infra3d campaign to count imagery from (repeatable). Required only when the tenant '
                             'holds more than one campaign; the scan lists them if so.')
    parser.add_argument('--workers', type=int, default=DEFAULT_WORKERS,
                        help='Number of streets to check concurrently (default: %(default)s).')
    parser.add_argument('--max-qps', type=float, default=DEFAULT_MAX_QPS,
                        help='Global cap on requests per second across all workers (default: %(default)s).')
    parser.add_argument('--sample', type=int, nargs='?', const=DEFAULT_SAMPLE, metavar='N',
                        help='Preflight: check a random sample of N streets (%d when bare) and refresh the city\'s '
                             'preflight_report.md instead of running the full scan. Files go to '
                             'db/onboarding/<city-id>/preflight/<provider>/, apart from a full scan\'s.'
                             % DEFAULT_SAMPLE)
    parser.add_argument('--seed', type=int, default=0,
                        help='Random seed for --sample (default: %(default)s, so a rerun checks the same streets).')
    parser.add_argument('--search-radius-m', type=float, default=SEARCH_RADIUS_KM * 1000, metavar='METERS',
                        help='How far from a sampled point a pano still counts as imagery for it (default: '
                             '%(default)s, matching Explore). Changing it changes which streets are reported as '
                             'having imagery, so give a run at a different radius its own output directory.')
    parser.add_argument('--max-cross-track-m', type=float, metavar='METERS',
                        help='GSV only: how far off the street centerline a pano may sit and still count as imagery '
                             'of the street (default: %g, measured in #5091; 0 turns the limit off).'
                             % DEFAULT_CROSS_TRACK_LIMIT_M)
    parser.add_argument('--point-log', action='store_true',
                        help="Also write every visited point's pano position and street offset to "
                             'street_points_<provider>.csv, to measure where the panos that decide a verdict sit.')
    args = parser.parse_args(argv)
    if args.sample is not None and args.sample <= 0:
        parser.error('--sample needs a positive number of streets (bare --sample checks %d).' % DEFAULT_SAMPLE)
    # GSV takes whole metres, so the radius is held to whole metres everywhere; otherwise 12.5 would query Google at
    # 12 m while within_search_radius held its answers to 12.5 m.
    if args.search_radius_m < 1 or args.search_radius_m != int(args.search_radius_m):
        parser.error('--search-radius-m needs a whole number of metres, at least 1.')
    api = 'GSV' if args.gsv else 'Mapillary' if args.mapillary else 'Panoramax' if args.panoramax else 'Infra3d'
    if args.max_cross_track_m is not None:
        if api != 'GSV':
            parser.error('--max-cross-track-m applies to --gsv only (see tools/city/README.md for why).')
        if not math.isfinite(args.max_cross_track_m) or args.max_cross_track_m < 0:
            parser.error('--max-cross-track-m needs a distance of 0 (off) or more.')
    # The limit is GSV's alone. It was measured on Google's car-mounted captures, and GSV answers with the one pano the
    # viewer would open there. Mapillary's and Panoramax's answers are reduced to the viewer's pick: holding that pick
    # to the limit would hide points where an on-street runner-up exists, and filtering candidates before scoring would
    # record a date the viewer never shows (#4411, #5284). Mapillary and Panoramax are also captured on foot and by
    # bike, off the roadway, so a limit measured on cars would reject their sidewalk captures. Infra3d answers with its
    # nearest frame as GSV does, but no Infra3d city has been measured. --point-log records every provider's offsets,
    # so each can be given a limit of its own from its own distribution (#5091).
    if api != 'GSV':
        cross_track_limit_m = None
    else:
        cross_track_limit_m = DEFAULT_CROSS_TRACK_LIMIT_M if args.max_cross_track_m is None else args.max_cross_track_m
        cross_track_limit_m = cross_track_limit_m or None
    # One shared rate limiter caps total request rate across all worker threads.
    fetch = make_fetch(rate_limiter=RateLimiter(args.max_qps))

    api_key = None
    infra3d = None
    if api == 'Infra3d':
        client_id, client_secret = os.getenv('INFRA3D_CLIENT_ID'), os.getenv('INFRA3D_CLIENT_SECRET')
        if client_id is None or client_secret is None:
            print("Couldn't read INFRA3D_CLIENT_ID / INFRA3D_CLIENT_SECRET environment variables.")
            return 1
        auth = Infra3dAuth(client_id, client_secret)
        try:
            # Minting the token and listing campaigns up front makes bad credentials fail fast, not per street.
            campaigns = _infra3d_list_campaigns(auth, fetch)
            campaign_uids = choose_infra3d_campaigns(campaigns, args.campaign)
        except (requests.exceptions.RequestException, ImageryApiError, ValueError) as err:
            print("Couldn't set up the Infra3d scan: %s" % err)
            return 1
        infra3d = Infra3dScan(auth, campaign_uids)
        names = dict(campaigns)
        print('Checking Infra3d tenant %s, campaign(s): %s' % (
            auth.tenant, ', '.join('%s (%s)' % (uid, names[uid]) for uid in campaign_uids)))
    elif api == 'Panoramax':
        print('Checking Panoramax 360° coverage via %s (public API, no credential needed)' % PANORAMAX_SEARCH_URL)
    else:
        if api == 'GSV':
            # These requests carry no Referer, which is all the browser key checks (#5647).
            api_key = os.getenv('GOOGLE_MAPS_SERVER_KEY') or os.getenv('GOOGLE_MAPS_API_KEY')
        else:
            api_key = os.getenv('MAPILLARY_ACCESS_TOKEN')
        if not api_key:
            print("Couldn't read API key environment variable.")
            return 1

    # Resolve every data file against the repo root so the script works regardless of the working directory. A
    # preflight keeps the same file names under its own preflight/<provider>/ dir.
    provider = api.lower()
    input_path = os.path.join(REPO_ROOT, INPUT_FILE.format(args.city_id))
    if args.sample:
        scan_dir = os.path.join(REPO_ROOT, PREFLIGHT_DIR.format(args.city_id, provider))
        os.makedirs(scan_dir, exist_ok=True)
    else:
        scan_dir = os.path.dirname(input_path)
    checkpoint_path, output_path, failed_path, summary_path, point_log_path = (
        os.path.join(scan_dir, os.path.basename(template.format(args.city_id, provider)))
        for template in (CHECKPOINT_FILE, OUTPUT_FILE, FAILED_FILE, SUMMARY_FILE, POINT_LOG_FILE))

    if not os.path.isfile(input_path):
        print(f"Couldn't find {input_path} — export this city's street_edge endpoints there first "
              '(see the module docstring).')
        return 1

    # Read street edge data and interpolate vertices roughly every 15 m so we can sample imagery along each street.
    street_data = pd.read_csv(input_path)
    if args.sample:
        n_all = len(street_data)
        street_data = street_data.sample(n=min(args.sample, n_all), random_state=args.seed)
        print('Preflight: checking a random %d of %d streets for %s imagery (seed %d)'
              % (len(street_data), n_all, api, args.seed))
        # A preflight is one sample, and its report row says so. A checkpoint from a different sample (another
        # --seed or N) would otherwise accumulate into it, and the outputs are derived from the whole checkpoint.
        if checkpoint_ids(checkpoint_path) - set(street_data['street_edge_id']):
            print('A previous %s preflight sampled different streets; starting this sample fresh.' % api)
            for path in (checkpoint_path, output_path, failed_path, summary_path, point_log_path):
                with contextlib.suppress(FileNotFoundError):
                    os.remove(path)
    street_data = street_data.sort_values(by=['region_id', 'street_edge_id'])
    # Distances are measured from the stored centerline; only the sampled points come from the resampled copy, whose
    # straight chords cut across a bend -- a pano on the real corner of an L-shaped street would read metres off it.
    street_data['geom'] = [wkb.loads(g, hex=True) for g in street_data['geom']]
    street_data['sample_geom'] = [redistribute_vertices(g) for g in street_data['geom']]

    gsv_base_url = 'https://maps.googleapis.com/maps/api/streetview/metadata?source=outdoor&key=%s' % api_key
    gsv_url = gsv_base_url + '&radius=%d' % args.search_radius_m
    # fields= is what makes each image carry the attributes score_pano ranks on; a default response holds only `id`.
    # Same request count either way, so the ranking is free. Both geometry fields are requested because the viewer
    # prefers computed_geometry (Mapillary's refined position) and falls back to the raw one.
    mapillary_fields = 'captured_at,geometry,computed_geometry,width'
    mapillary_url = 'https://graph.mapillary.com/images?is_pano=true&fields=%s&access_token=%s' % (mapillary_fields,
                                                                                                  api_key)
    checkpoint_lock = threading.Lock()

    def check_and_record(street: pd.Series) -> StreetResult:
        points = [] if args.point_log else None
        result = process_street(street, api, fetch, gsv_url, mapillary_url, args.search_radius_m / 1000, infra3d,
                                cross_track_limit_m, points)
        with checkpoint_lock:  # process_street does no file I/O; only the file appends need serializing.
            # A failed street is rescanned from scratch, so its partial walk would only be logged twice.
            if points is not None and result.outcome != FAILED:
                append_point_log(points, point_log_path)
            append_checkpoint(result, checkpoint_path)
        return result

    # Resume: skip streets already settled in the checkpoint; failed/unprocessed streets are (re)checked.
    try:
        processed = load_processed(checkpoint_path, args.search_radius_m, cross_track_limit_m or 0.0)
        if args.point_log:
            prepare_point_log(point_log_path, processed, args.search_radius_m, cross_track_limit_m or 0.0)
    except CheckpointMismatchError as err:
        print(err)
        return 1
    todo = street_data[~street_data['street_edge_id'].isin(processed)]
    # Count settled streets via the input set (not len(processed)) so a stale checkpoint with extra ids can't push the
    # bar past 100%. Seeds tqdm's `initial` below so a resumed scan picks up at its prior percentage, not back at 0%.
    already_settled = len(street_data) - len(todo)

    try:
        # Threads (not asyncio) with a global QPS cap: a deliberately conservative take on GSV Tracker's concurrent
        # fetching (see the module "Design lineage" note). Parallelize across streets; each worker keeps the sequential
        # endpoint->points early-exit internally.
        with ThreadPoolExecutor(max_workers=args.workers) as executor:
            futures = {executor.submit(check_and_record, street): street for _, street in todo.iterrows()}
            failed_streets = []
            # total/initial track the whole city so the bar reflects overall progress and resumes at the right percent.
            # disable=None makes tqdm auto-suppress when stderr isn't a TTY, so redirected/CI logs get clean output
            # instead of carriage-return spam.
            progress = tqdm(as_completed(futures), total=len(street_data), initial=already_settled,
                            desc='Checking %s imagery' % api, unit='street', disable=None)
            for future in progress:
                if future.result().outcome == FAILED:
                    failed_streets.append(futures[future])

            # Retry the streets that errored once more, since such failures are usually transient.
            for future in as_completed({executor.submit(check_and_record, s): s for s in failed_streets}):
                future.result()
    except KeyboardInterrupt:
        print("\nInterrupted; progress saved to the checkpoint. Re-run to resume.")
        return 1
    finally:
        # Derive the outputs however the scan ended -- interrupt, or a bug escaping a worker -- so the streets already
        # settled in the checkpoint are never lost to a traceback.
        finalize_outputs(checkpoint_path, output_path, failed_path, summary_path)
        if args.sample:
            city_dir = os.path.join(REPO_ROOT, 'db', 'onboarding', args.city_id)
            summaries = collect_preflight_summaries(city_dir)
            report_path = os.path.join(REPO_ROOT, PREFLIGHT_REPORT.format(args.city_id))
            write_preflight_report(report_path, args.city_id, summaries)
            result = summaries[api.lower()]
            print('%s: %d of %d sampled streets covered (%.0f%%), %d failed; newest captures %s .. %s (median %s). '
                  'Report: %s' % (api, result['n_covered'], result['n_streets'], result['pct_covered'],
                                  result['n_failed'], result['oldest'] or '—', result['newest'] or '—',
                                  result['median'] or '—', report_path))
    return 0


if __name__ == '__main__':
    sys.exit(main())
